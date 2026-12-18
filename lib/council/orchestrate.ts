import { GitHubClient, parsePullRequestRef, pullRequestUrl } from "@/lib/github";
import { buildDiffBundle, parseUnifiedDiff, type DiffBundle } from "@/lib/diff";
import { maxConcurrency, providerName } from "@/lib/llm";
import { publicErrorMessage, ReviewInputError } from "@/lib/security/request";
import { asFatalError, runStructuredAgent } from "./agents";
import type { CouncilEvent, CouncilSummary, SpecialistOutcome } from "./events";
import { renderReviewMarkdown } from "./markdown";
import { addUsage, agentMaxTokens, emptyUsage, estimateCostUsd, LEAD_MODEL, leadEffort, reviewMaxDiffChars, SPECIALIST_MODEL, SPECIALIST_MODELS, specialistModel, type Usage } from "./models";
import { buildLeadInstructions, buildSharedContext, buildSpecialistInstructions, SPECIALISTS, type ReviewTarget, type SpecialistSpec } from "./prompts";
import { LeadReview, SEVERITY_ORDER, SpecialistReport, type Category, type Finding, type VerifiedFinding } from "./schemas";
import { createRepoTools, type ToolActivity } from "./tools";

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

/** Head start for the first specialist: its request writes the prompt-cache entry for the shared prefix. */
const CACHE_WARMUP_MS = 2500;
const SPECIALIST_USER_PROMPT =
  "Review the change described in your instructions. Work through every file in the diff, use the tools when a judgment depends on code outside the diff, then respond with the JSON report only.";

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

  const shared = buildSharedContext(target, bundle);

  // 2. Specialists, through a small pool. The first starts alone for a moment so
  //    its request writes the cache entry for the shared prefix (and surfaces a
  //    configuration problem before the fan-out); the rest follow.
  const specialistBudget = Math.min(160_000, Math.floor(budgetMs * 0.55));
  const runSpecialist = async (spec: SpecialistSpec, index: number): Promise<SpecialistOutcome> => {
    const t0 = Date.now();
    const timeout = AbortSignal.timeout(specialistBudget);
    emit({ type: "specialist_started", id: spec.id, at: at() });
    try {
      const result = await runStructuredAgent({
        label: spec.name,
        model: specialistModel(index),
        effort: quick ? "low" : "medium",
        system: { shared, role: buildSpecialistInstructions(spec, bundle, index) },
        user: SPECIALIST_USER_PROMPT,
        tools: makeTools((a) => emit({ type: "specialist_activity", id: spec.id, tool: a.tool, detail: a.detail, at: at() })),
        schema: SpecialistReport,
        schemaName: "specialist_report",
        maxTurns: quick ? 3 : 6,
        maxTokens: agentMaxTokens("specialist"),
        signal: AbortSignal.any([signal, timeout]),
        onTurn: ({ turn, note }) => emit({ type: "specialist_turn", id: spec.id, turn, note, at: at() }),
      });
      const report = normaliseReport(result.output, spec.id, bundle.files.map((f) => f.path));
      const outcome: SpecialistOutcome = { status: "done", report, usage: result.usage, durationMs: Date.now() - t0, repaired: result.repaired };
      emit({ type: "specialist_done", id: spec.id, report, usage: result.usage, durationMs: outcome.durationMs, repaired: result.repaired, at: at() });
      return outcome;
    } catch (err) {
      const fatal = asFatalError(err);
      if (fatal) throw fatal;
      const error = describeError(err, timeout, specialistBudget);
      const outcome: SpecialistOutcome = { status: "failed", error, durationMs: Date.now() - t0 };
      emit({ type: "specialist_failed", id: spec.id, error, durationMs: outcome.durationMs, at: at() });
      return outcome;
    }
  };

  const first = runSpecialist(SPECIALISTS[0], 0);
  await Promise.race([first, sleep(CACHE_WARMUP_MS, signal)]);
  const rest = await runPool(
    SPECIALISTS.slice(1).map((spec, i) => () => runSpecialist(spec, i + 1)),
    Math.max(1, maxConcurrency() - 1),
  );
  const outcomesList = [await first, ...rest];
  const outcomes = Object.fromEntries(SPECIALISTS.map((s, i) => [s.id, outcomesList[i]])) as Record<Category, SpecialistOutcome>;

  const specialistUsage = outcomesList.reduce((acc, o) => (o.status === "done" ? addUsage(acc, o.usage) : acc), emptyUsage());
  if (!outcomesList.some((o) => o.status === "done")) {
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
        effort: leadEffort(quick),
        system: { shared, role: buildLeadInstructions() },
        user: buildLeadUserMessage(outcomes),
        tools: makeTools((a) => emit({ type: "lead_activity", tool: a.tool, detail: a.detail, at: at() })),
        schema: LeadReview,
        schemaName: "lead_review",
        maxTurns: quick ? 3 : 8,
        maxTokens: agentMaxTokens("lead"),
        signal: AbortSignal.any([signal, timeout]),
        onTurn: ({ turn, note }) => emit({ type: "lead_turn", turn, note, at: at() }),
      });
      review = normaliseLeadReview(result.output);
      leadUsage = result.usage;
    } catch (err) {
      if (signal.aborted) throw err;
      const fatal = asFatalError(err);
      // A request the account cannot fit is not fatal here: the specialists' work still stands.
      if (fatal && fatal.name !== "InputTooLargeError") throw fatal;
      degraded = true;
      review = fallbackMerge(outcomes, fatal ? fatal.message : describeError(err, timeout, remaining - 5_000));
    }
  } else {
    degraded = true;
    review = fallbackMerge(outcomes, "not enough time left in the run budget for the lead reviewer");
  }
  emit({ type: "lead_done", review, usage: leadUsage, durationMs: Date.now() - leadStart, degraded, at: at() });

  // 4. Totals.
  const total = addUsage(specialistUsage, leadUsage);
  const costUsd =
    outcomesList.reduce((sum, o, i) => (o.status === "done" ? sum + estimateCostUsd(specialistModel(i), o.usage) : sum), 0) + estimateCostUsd(LEAD_MODEL, leadUsage);
  void SPECIALIST_MODELS;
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
  const limits = { totalCharLimit: reviewMaxDiffChars() };
  if (input.kind === "pr") {
    const ref = parsePullRequestRef(input.url);
    if (!ref) throw new ReviewInputError("That is not a GitHub pull request URL. Expected https://github.com/owner/repo/pull/123.");
    const github = new GitHubClient();
    const pr = await github.getPullRequest(ref, signal);
    const bundle = buildDiffBundle(
      pr.files.map((f) => ({ path: f.filename, previousPath: f.previous_filename, status: f.status, additions: f.additions, deletions: f.deletions, patch: f.patch })),
      limits,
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
  if (files.length === 0) throw new ReviewInputError("No file changes found. Paste a unified diff (the output of `git diff`).");
  const bundle = buildDiffBundle(files, limits);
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

const LEAD_FINDINGS_PER_SPECIALIST = 10;

/** Specialist reports in a compact form: the lead needs the substance, not the JSON. */
function buildLeadUserMessage(outcomes: Record<Category, SpecialistOutcome>): string {
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
  const sections = SPECIALISTS.map((spec) => {
    const o = outcomes[spec.id];
    if (o.status === "failed") {
      return `### ${spec.name} (${spec.id})\nDid not complete: ${o.error}. Treat this concern as unreviewed and say so in the summary if it matters for this change.`;
    }
    const shown = o.report.findings.slice(0, LEAD_FINDINGS_PER_SPECIALIST);
    const findings = shown.length
      ? shown
          .map((f) => {
            const where = `${f.file}${f.line_start ? `:${f.line_start}${f.line_end && f.line_end !== f.line_start ? `-${f.line_end}` : ""}` : ""}`;
            return [
              `- ${f.severity} · ${where} · confidence ${f.confidence.toFixed(2)}`,
              `  ${clip(f.title, 120)}`,
              `  evidence: ${clip(f.evidence.replace(/\s+/g, " "), 160)}`,
              `  why: ${clip(f.explanation.replace(/\s+/g, " "), 280)}`,
              `  fix: ${clip(f.suggestion.replace(/\s+/g, " "), 200)}`,
            ].join("\n");
          })
          .join("\n")
      : "(no findings)";
    const more = o.report.findings.length > shown.length ? `\n(${o.report.findings.length - shown.length} lower-ranked findings omitted)` : "";
    return `### ${spec.name} (${spec.id})\nSummary: ${clip(o.report.summary, 400)}\nFiles read: ${o.report.files_read.slice(0, 8).join(", ") || "none"}\nFindings:\n${findings}${more}`;
  });
  return `Specialist reports follow. Verify, merge, and write the review. Respond with the JSON object only.\n\n${sections.join("\n\n")}`;
}

/** Keeps specialist findings inside their mandate and within sane bounds. */
function normaliseReport(report: SpecialistReport, category: Category, knownFiles: string[]): SpecialistReport {
  const resolveFile = (file: string): string => {
    const trimmed = file.trim();
    if (knownFiles.includes(trimmed)) return trimmed;
    const bySuffix = knownFiles.filter((k) => trimmed && (k.endsWith(`/${trimmed}`) || trimmed.endsWith(`/${k}`)));
    if (bySuffix.length === 1) return bySuffix[0];
    // A placeholder like "<unknown>" on a one-file change can only mean that file.
    if (knownFiles.length === 1) return knownFiles[0];
    return trimmed || "(unspecified)";
  };
  return {
    ...report,
    findings: report.findings.slice(0, 25).map((f) => ({
      ...f,
      category,
      file: resolveFile(f.file),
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
      seen.set(key, { ...f, id: "", status: "confirmed", verification_note: `Not independently verified: ${reason}.`, reported_by: [f.category] });
    }
  }
  const findings = [...seen.values()]
    .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || b.confidence - a.confidence)
    .map((f, i) => ({ ...f, id: `F${i + 1}` }));
  const worst = findings[0]?.severity;
  const verdict: LeadReview["verdict"] = worst === "critical" || worst === "high" ? "request_changes" : worst === "medium" || worst === "low" ? "comment" : "approve";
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

async function runPool<T>(tasks: (() => Promise<T>)[], concurrency: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  });
  await Promise.all(lanes);
  return results;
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

export const activeProvider = providerName;
export type { Finding };
