import type Anthropic from "@anthropic-ai/sdk";
import { GitHubClient, parsePullRequestRef, pullRequestUrl } from "@/lib/github";
import { buildDiffBundle, parseUnifiedDiff, type DiffBundle } from "@/lib/diff";
import { asConfigurationError, runStructuredAgent } from "./agents";
import type { CouncilEvent, CouncilSummary, SpecialistOutcome } from "./events";
import { renderReviewMarkdown } from "./markdown";
import { addUsage, emptyUsage, estimateCostUsd, LEAD_MODEL, SPECIALIST_MODEL, type Usage } from "./models";
import {
  buildLeadInstructions,
  buildSharedContext,
  buildSpecialistInstructions,
  SPECIALISTS,
  type ReviewTarget,
  type SpecialistSpec,
} from "./prompts";
import { LeadReview, SEVERITY_ORDER, SpecialistReport, type Category, type Finding, type VerifiedFinding } from "./schemas";
import { createRepoTools, type ToolActivity } from "./tools";
import { publicErrorMessage, ReviewInputError } from "@/lib/security/request";

export type CouncilInput =
  | { kind: "pr"; url: string }
  | { kind: "diff"; diff: string; title?: string; description?: string };

export type CouncilOptions = {
  /** Lower effort and fewer tool turns; for MCP clients with short tool timeouts. */
  quick?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: CouncilEvent) => void;
  /** Wall-clock budget for the whole run. Vercel Hobby functions stop at 300s. */
  budgetMs?: number;
};

/** Head start for the first specialist; see the fan-out comment in runCouncil. */
const CACHE_WARMUP_MS = 2500;
const SPECIALIST_USER_PROMPT =
  "Review the change described in your instructions. Work through every file in the diff, use the tools when a judgment depends on code outside the diff, then return the JSON report.";

export async function runCouncil(input: CouncilInput, options: CouncilOptions = {}): Promise<CouncilSummary> {
  const started = Date.now();
  const at = () => Date.now() - started;
  const emit = options.onEvent ?? (() => {});
  const quick = options.quick ?? false;
  const budgetMs = options.budgetMs ?? 280_000;
  const signal = options.signal ?? new AbortController().signal;

  // 1. Load the change and build the review bundle.
  const loaded = await loadTarget(input, signal);
  const { target, bundle, url, headSha, makeTools } = loaded;
  if (bundle.files.length === 0) {
    const reasons = [...new Set(bundle.skipped.map((s) => s.reason))].join(", ");
    throw new ReviewInputError(`Nothing to review: every changed file was excluded (${reasons || "no patches"}).`);
  }

  emit({
    type: "run_started",
    target: { title: target.title, source: target.source, url, author: target.author ?? null, headSha },
    files: bundle.files.map((f) => ({ path: f.path, status: f.status, additions: f.additions, deletions: f.deletions })),
    skipped: bundle.skipped,
    truncated: bundle.truncated,
    specialists: SPECIALISTS.map((s) => ({ id: s.id, name: s.name, mandate: s.mandate })),
    models: { lead: LEAD_MODEL, specialist: SPECIALIST_MODEL },
    quick,
  });

  const shared: Anthropic.Beta.BetaTextBlockParam = {
    type: "text",
    text: buildSharedContext(target, bundle),
    cache_control: { type: "ephemeral" },
  };

  // 2. Specialists in parallel, with a head start for the first one.
  const specialistBudget = Math.min(160_000, Math.floor(budgetMs * 0.55));
  const runSpecialist = async (spec: SpecialistSpec, index: number): Promise<SpecialistOutcome> => {
    const t0 = Date.now();
    const timeout = AbortSignal.timeout(specialistBudget);
    emit({ type: "specialist_started", id: spec.id, at: at() });
    try {
      const result = await runStructuredAgent({
        label: spec.name,
        model: SPECIALIST_MODEL,
        effort: quick ? "low" : "medium",
        system: [shared, { type: "text", text: buildSpecialistInstructions(spec, bundle, index) }],
        user: SPECIALIST_USER_PROMPT,
        tools: makeTools((a) => emit({ type: "specialist_activity", id: spec.id, tool: a.tool, detail: a.detail, at: at() })),
        schema: SpecialistReport,
        maxIterations: quick ? 3 : 6,
        maxTokens: 16_000,
        signal: AbortSignal.any([signal, timeout]),
        onTurn: ({ turn, note }) => emit({ type: "specialist_turn", id: spec.id, turn, note, at: at() }),
      });
      const report = normaliseReport(result.output, spec.id);
      const outcome: SpecialistOutcome = {
        status: "done",
        report,
        usage: result.usage,
        durationMs: Date.now() - t0,
        repaired: result.repaired,
      };
      emit({ type: "specialist_done", id: spec.id, report, usage: result.usage, durationMs: outcome.durationMs, repaired: result.repaired, at: at() });
      return outcome;
    } catch (err) {
      const fatal = asConfigurationError(err);
      if (fatal) throw fatal;
      const error = describeError(err, timeout, specialistBudget);
      const outcome: SpecialistOutcome = { status: "failed", error, durationMs: Date.now() - t0 };
      emit({ type: "specialist_failed", id: spec.id, error, durationMs: outcome.durationMs, at: at() });
      return outcome;
    }
  };

  // The first specialist gets a short head start: enough for its request to write the
  // prompt-cache entry for the shared prefix, and enough for a configuration failure
  // (bad key, unknown model) to abort the run before four more requests go out.
  const first = runSpecialist(SPECIALISTS[0], 0);
  await Promise.race([first, sleep(CACHE_WARMUP_MS, signal)]);
  const rest = SPECIALISTS.slice(1).map((spec, i) => runSpecialist(spec, i + 1));
  const outcomesList = await Promise.all([first, ...rest]);
  const outcomes = Object.fromEntries(SPECIALISTS.map((s, i) => [s.id, outcomesList[i]])) as Record<Category, SpecialistOutcome>;

  const specialistUsage = outcomesList.reduce(
    (acc, o) => (o.status === "done" ? addUsage(acc, o.usage) : acc),
    emptyUsage(),
  );
  const anyReport = outcomesList.some((o) => o.status === "done");
  if (!anyReport) {
    const firstFailure = outcomesList.find((o) => o.status === "failed");
    throw new ReviewInputError(`No specialist completed. First failure: ${firstFailure?.status === "failed" ? firstFailure.error : "unknown"}`);
  }

  // 3. Lead reviewer verifies and merges, inside whatever time is left.
  const remaining = budgetMs - at();
  let review: LeadReview;
  let leadUsage: Usage = emptyUsage();
  let degraded = false;
  const leadStart = Date.now();
  emit({ type: "lead_started", at: at() });

  if (remaining > 25_000) {
    const timeout = AbortSignal.timeout(remaining - 5_000);
    try {
      const result = await runStructuredAgent({
        label: "Lead reviewer",
        model: LEAD_MODEL,
        effort: quick ? "medium" : "high",
        system: [shared, { type: "text", text: buildLeadInstructions() }],
        user: buildLeadUserMessage(outcomes),
        tools: makeTools((a) => emit({ type: "lead_activity", tool: a.tool, detail: a.detail, at: at() })),
        schema: LeadReview,
        maxIterations: quick ? 3 : 8,
        maxTokens: 24_000,
        signal: AbortSignal.any([signal, timeout]),
        onTurn: ({ turn, note }) => emit({ type: "lead_turn", turn, note, at: at() }),
      });
      review = normaliseLeadReview(result.output);
      leadUsage = result.usage;
    } catch (err) {
      if (signal.aborted) throw err;
      degraded = true;
      review = fallbackMerge(outcomes, describeError(err, timeout, remaining - 5_000));
    }
  } else {
    degraded = true;
    review = fallbackMerge(outcomes, "not enough time left in the run budget for the lead reviewer");
  }
  emit({ type: "lead_done", review, usage: leadUsage, durationMs: Date.now() - leadStart, degraded, at: at() });

  // 4. Totals.
  const total = addUsage(specialistUsage, leadUsage);
  const costUsd = estimateCostUsd(SPECIALIST_MODEL, specialistUsage) + estimateCostUsd(LEAD_MODEL, leadUsage);
  const base: Omit<CouncilSummary, "markdown"> = {
    target: { title: target.title, source: target.source, url },
    review,
    degraded,
    specialists: outcomes,
    usage: { specialists: specialistUsage, lead: leadUsage, total },
    costUsd,
    durationMs: at(),
    models: { lead: LEAD_MODEL, specialist: SPECIALIST_MODEL },
  };
  const summary: CouncilSummary = { ...base, markdown: renderReviewMarkdown(base) };
  emit({ type: "done", result: summary, at: at() });
  return summary;
}

type Loaded = {
  target: ReviewTarget;
  bundle: DiffBundle;
  url: string | null;
  headSha: string | null;
  makeTools: (onActivity: (a: ToolActivity) => void) => ReturnType<typeof createRepoTools>;
};

async function loadTarget(input: CouncilInput, signal: AbortSignal): Promise<Loaded> {
  if (input.kind === "pr") {
    const ref = parsePullRequestRef(input.url);
    if (!ref) {
      throw new ReviewInputError("That is not a GitHub pull request URL. Expected https://github.com/owner/repo/pull/123.");
    }
    const github = new GitHubClient();
    const pr = await github.getPullRequest(ref, signal);
    const bundle = buildDiffBundle(
      pr.files.map((f) => ({
        path: f.filename,
        previousPath: f.previous_filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        patch: f.patch,
      })),
    );
    return {
      target: {
        title: pr.title,
        description: pr.body,
        source: `${ref.owner}/${ref.repo}#${ref.number}`,
        author: pr.author,
        baseRef: pr.baseRef,
        headRef: pr.headRef,
        stats: { additions: pr.additions, deletions: pr.deletions, files: pr.changedFiles },
        toolsAvailable: true,
      },
      bundle,
      url: pullRequestUrl(ref),
      headSha: pr.headSha,
      makeTools: (onActivity) => createRepoTools({ github, ref, headSha: pr.headSha, onActivity, signal }),
    };
  }

  const files = parseUnifiedDiff(input.diff);
  if (files.length === 0) {
    throw new ReviewInputError("No file changes found. Paste a unified diff (the output of `git diff`).");
  }
  const bundle = buildDiffBundle(files);
  return {
    target: {
      title: input.title?.trim() || "Pasted diff",
      description: input.description ?? "",
      source: "pasted diff",
      stats: {
        additions: files.reduce((n, f) => n + f.additions, 0),
        deletions: files.reduce((n, f) => n + f.deletions, 0),
        files: files.length,
      },
      toolsAvailable: false,
    },
    bundle,
    url: null,
    headSha: null,
    makeTools: () => [],
  };
}

function buildLeadUserMessage(outcomes: Record<Category, SpecialistOutcome>): string {
  const sections = SPECIALISTS.map((spec) => {
    const o = outcomes[spec.id];
    if (o.status === "failed") {
      return `### ${spec.name} (${spec.id})\nDid not complete: ${o.error}. Treat this concern as unreviewed and say so in the summary if it matters for this change.`;
    }
    const findings = o.report.findings.length > 0 ? JSON.stringify(o.report.findings, null, 1) : "(no findings)";
    return `### ${spec.name} (${spec.id})\nSummary: ${o.report.summary}\nFiles read: ${o.report.files_read.join(", ") || "none"}\nFindings:\n${findings}`;
  });
  return `Specialist reports follow. Verify, merge, and write the review.\n\n${sections.join("\n\n")}`;
}

/** Keeps specialist findings inside their mandate and within sane bounds. */
function normaliseReport(report: SpecialistReport, category: Category): SpecialistReport {
  return {
    ...report,
    findings: report.findings.slice(0, 25).map((f) => ({
      ...f,
      category,
      confidence: clamp01(f.confidence),
      line_start: f.line_start && f.line_start > 0 ? Math.floor(f.line_start) : null,
      line_end: f.line_end && f.line_end > 0 ? Math.floor(f.line_end) : null,
    })),
  };
}

function normaliseLeadReview(review: LeadReview): LeadReview {
  const sorted = review.findings
    .map((f) => ({ ...f, confidence: clamp01(f.confidence) }))
    .sort((a, b) => statusRank(a.status) - statusRank(b.status) || SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || b.confidence - a.confidence);
  return { ...review, findings: sorted.map((f, i) => ({ ...f, id: `F${i + 1}` })) };
}

function statusRank(status: VerifiedFinding["status"]): number {
  return status === "confirmed" ? 0 : status === "downgraded" ? 1 : 2;
}

/** Deterministic merge used when the lead reviewer cannot run. */
function fallbackMerge(outcomes: Record<Category, SpecialistOutcome>, reason: string): LeadReview {
  const seen = new Map<string, VerifiedFinding>();
  for (const spec of SPECIALISTS) {
    const o = outcomes[spec.id];
    if (o.status !== "done") continue;
    for (const f of o.report.findings) {
      const key = `${f.file}:${f.line_start ?? "?"}:${f.title.toLowerCase().slice(0, 40)}`;
      const existing = seen.get(key);
      if (existing) {
        if (!existing.reported_by.includes(f.category)) existing.reported_by.push(f.category);
        continue;
      }
      seen.set(key, {
        ...f,
        id: "",
        status: "confirmed",
        verification_note: `Not independently verified: ${reason}.`,
        reported_by: [f.category],
      });
    }
  }
  const findings = [...seen.values()]
    .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || b.confidence - a.confidence)
    .map((f, i) => ({ ...f, id: `F${i + 1}` }));
  const worst = findings[0]?.severity;
  const verdict: LeadReview["verdict"] =
    worst === "critical" || worst === "high" ? "request_changes" : worst === "medium" || worst === "low" ? "comment" : "approve";
  const failed = SPECIALISTS.filter((s) => outcomes[s.id].status === "failed").map((s) => s.name);
  return {
    verdict,
    risk: verdict === "request_changes" ? "high" : verdict === "comment" ? "moderate" : "low",
    summary: `This review is a direct merge of the specialists' findings because the lead reviewer could not run (${reason}). ${findings.length} finding${findings.length === 1 ? "" : "s"} were raised and none have been independently verified, so weigh each by its stated confidence.${failed.length ? ` Specialists that did not complete: ${failed.join(", ")}.` : ""}`,
    findings,
    strengths: [],
    suggested_tests: [],
  };
}

/** Client-safe description of an agent failure (timeouts named, provider errors sanitised and logged). */
function describeError(err: unknown, timeout: AbortSignal, budgetMs: number): string {
  if (timeout.aborted) return `timed out after ${Math.round(budgetMs / 1000)}s`;
  return publicErrorMessage(err, "agent");
}

function clamp01(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

export type { Finding };
