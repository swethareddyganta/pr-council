import type { CouncilSummary } from "./events";
import { SPECIALISTS } from "./prompts";
import type { VerifiedFinding } from "./schemas";

const VERDICT_LABEL = {
  approve: "Approve",
  comment: "Comment",
  request_changes: "Request changes",
} as const;

/** Renders a council result as GitHub-flavored markdown, ready to paste into a PR. */
export function renderReviewMarkdown(s: Omit<CouncilSummary, "markdown">): string {
  const { review } = s;
  const confirmed = review.findings.filter((f) => f.status === "confirmed");
  const downgraded = review.findings.filter((f) => f.status === "downgraded");
  const dismissed = review.findings.filter((f) => f.status === "dismissed");
  const active = [...confirmed, ...downgraded];

  const lines: string[] = [];
  lines.push(`## PR Council review: ${s.target.title}`);
  if (s.target.url) lines.push(`${s.target.url}`);
  lines.push("");
  lines.push(
    `**Verdict:** ${VERDICT_LABEL[review.verdict]} · **Risk:** ${review.risk} · ${active.length} finding${active.length === 1 ? "" : "s"} (${confirmed.length} confirmed, ${downgraded.length} downgraded, ${dismissed.length} dismissed)${s.degraded ? " · lead reviewer unavailable, findings unverified" : ""}`,
  );
  lines.push("");
  lines.push(review.summary.trim());
  lines.push("");

  if (active.length > 0) {
    lines.push("### Findings");
    lines.push("");
    for (const f of active) lines.push(renderFinding(f), "");
  } else {
    lines.push("### Findings", "", "No findings survived verification.", "");
  }

  if (dismissed.length > 0) {
    lines.push("<details>");
    lines.push(`<summary>${dismissed.length} finding${dismissed.length === 1 ? "" : "s"} dismissed by the lead reviewer</summary>`);
    lines.push("");
    for (const f of dismissed) {
      lines.push(`- **${f.title}** (${f.category}, raised as ${f.severity}) — ${f.verification_note}`);
    }
    lines.push("", "</details>", "");
  }

  if (review.strengths.length > 0) {
    lines.push("### What's good", "");
    for (const st of review.strengths) lines.push(`- ${st}`);
    lines.push("");
  }

  if (review.suggested_tests.length > 0) {
    lines.push("### Tests to add before merging", "");
    for (const t of review.suggested_tests) lines.push(`- ${t}`);
    lines.push("");
  }

  const specialistLine = SPECIALISTS.map((spec) => {
    const o = s.specialists[spec.id];
    return o.status === "done"
      ? `${spec.id} ${o.report.findings.length}`
      : `${spec.id} failed`;
  }).join(", ");
  lines.push("---");
  lines.push(
    `<sub>Reviewed by PR Council · lead ${s.models.lead} · specialists ${s.models.specialist} (${specialistLine}) · ${formatTokens(s.usage.total.input_tokens + s.usage.total.cache_read_input_tokens + s.usage.total.cache_creation_input_tokens)} in / ${formatTokens(s.usage.total.output_tokens)} out · ~$${s.costUsd.toFixed(2)} · ${Math.round(s.durationMs / 1000)}s</sub>`,
  );
  return lines.join("\n");
}

function renderFinding(f: VerifiedFinding): string {
  const loc = f.line_start
    ? `\`${f.file}:${f.line_start}${f.line_end && f.line_end !== f.line_start ? `-${f.line_end}` : ""}\``
    : `\`${f.file}\``;
  const status = f.status === "downgraded" ? " (downgraded by lead)" : "";
  const raised = f.reported_by.length > 1 ? `Raised independently by ${f.reported_by.join(", ")}. ` : "";
  const evidence = f.evidence.trim() ? `\n\n\`\`\`\n${f.evidence.trim()}\n\`\`\`` : "";
  return [
    `#### ${f.id} · ${f.severity} · ${f.category} — ${f.title}${status}`,
    "",
    `${loc}${evidence}`,
    "",
    f.explanation.trim(),
    "",
    `**Fix:** ${f.suggestion.trim()}`,
    "",
    `<sub>${raised}Verification: ${f.verification_note.trim()} · confidence ${Math.round(f.confidence * 100)}%</sub>`,
  ].join("\n");
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
