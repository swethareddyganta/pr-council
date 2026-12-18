"use client";

import { useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { CouncilSummary } from "@/lib/council/events";
import type { VerifiedFinding } from "@/lib/council/schemas";

type Props = {
  phase: "connecting" | "running" | "done";
  result: CouncilSummary | null;
  leadRunning: boolean;
  /** Head commit of the PR when known: enables deep links to the exact lines. */
  blobBase: string | null;
};

const VERDICT = {
  approve: { label: "Approve", color: "var(--verdict-approve)" },
  comment: { label: "Comment", color: "var(--verdict-comment)" },
  request_changes: { label: "Request changes", color: "var(--verdict-changes)" },
} as const;

export function ReviewDocument({ phase, result, leadRunning, blobBase }: Props) {
  const [copied, setCopied] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);

  const byFile = useMemo(() => {
    const map = new Map<string, number>();
    for (const f of result?.review.findings ?? []) {
      if (f.status === "dismissed") continue;
      map.set(f.file, (map.get(f.file) ?? 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }, [result]);

  if (!result) {
    return (
      <section className="flex min-h-[320px] items-center justify-center rounded-md border border-dashed border-line-strong p-6 text-center text-sm text-muted" aria-live="polite">
        {phase === "connecting" && "Connecting…"}
        {phase === "running" && !leadRunning && "The review appears here when the lead reviewer finishes. Specialists usually take one to two minutes."}
        {phase === "running" && leadRunning && "Specialists are done. The lead reviewer is verifying their findings against the code."}
      </section>
    );
  }

  const { review } = result;
  const active = review.findings.filter((f) => f.status !== "dismissed");
  const shown = filter ? active.filter((f) => f.file === filter) : active;
  const dismissed = review.findings.filter((f) => f.status === "dismissed");
  const verdict = VERDICT[review.verdict];

  const copy = async () => {
    await navigator.clipboard.writeText(result.markdown);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const download = () => {
    const blob = new Blob([result.markdown], { type: "text/markdown" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `pr-council-review.md`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <article className="settle rounded-md border border-line bg-surface">
      <header className="border-b border-line px-6 py-5" style={{ boxShadow: `inset 4px 0 0 ${verdict.color}` }}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <span className="text-xl font-semibold tracking-tight" style={{ color: verdict.color }}>
              {verdict.label}
            </span>
            <span className="text-sm text-muted">
              risk {review.risk} · {active.length} finding{active.length === 1 ? "" : "s"}
              {dismissed.length > 0 && `, ${dismissed.length} dismissed`}
            </span>
            {result.degraded && <span className="text-sm text-sev-high">lead reviewer unavailable, findings unverified</span>}
          </div>
          <div className="flex gap-2">
            <button type="button" onClick={copy} className="h-9 rounded border border-line-strong bg-surface px-3 text-sm font-medium hover:bg-surface-2">
              {copied ? "Copied" : "Copy markdown"}
            </button>
            <button type="button" onClick={download} className="h-9 rounded border border-line-strong bg-surface px-3 text-sm font-medium hover:bg-surface-2">
              Download
            </button>
          </div>
        </div>
        <p className="mt-4 max-w-[72ch] text-[15px] leading-relaxed">{review.summary}</p>
      </header>

      {byFile.length > 1 && (
        <nav className="flex flex-wrap items-center gap-2 border-b border-line px-6 py-3 text-xs" aria-label="Findings by file">
          <button type="button" onClick={() => setFilter(null)} className={`rounded-sm border px-2 py-0.5 font-mono ${filter === null ? "border-accent text-accent" : "border-line text-muted hover:border-line-strong"}`}>
            all files
          </button>
          {byFile.map(([file, n]) => (
            <button key={file} type="button" onClick={() => setFilter(filter === file ? null : file)} className={`max-w-full truncate rounded-sm border px-2 py-0.5 font-mono ${filter === file ? "border-accent text-accent" : "border-line text-muted hover:border-line-strong"}`} title={file}>
              {shortPath(file)} <span className="text-ink">{n}</span>
            </button>
          ))}
        </nav>
      )}

      <section className="px-6 py-5">
        {shown.length === 0 ? (
          <p className="text-sm text-muted">{active.length === 0 ? "No findings survived verification." : "No findings in this file."}</p>
        ) : (
          <ol className="divide-y divide-line">
            {shown.map((f) => (
              <FindingItem key={f.id} f={f} blobBase={blobBase} />
            ))}
          </ol>
        )}
      </section>

      {dismissed.length > 0 && (
        <details className="group border-t border-line px-6 py-4">
          <summary className="cursor-pointer select-none text-sm font-medium text-muted hover:text-ink">
            {dismissed.length} finding{dismissed.length === 1 ? "" : "s"} dismissed by the lead reviewer
          </summary>
          <ul className="mt-3 space-y-3 text-sm">
            {dismissed.map((f) => (
              <li key={f.id} className="grid gap-0.5">
                <span>
                  <span className="font-medium">{f.title}</span> <span className="text-muted">· {f.category}, raised as {f.severity}</span>
                </span>
                <span className="max-w-[72ch] text-muted">{f.verification_note}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {(review.strengths.length > 0 || review.suggested_tests.length > 0) && (
        <section className="grid gap-6 border-t border-line px-6 py-5 sm:grid-cols-2">
          {review.strengths.length > 0 && (
            <div>
              <h2 className="text-sm font-semibold">What&apos;s good</h2>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed">
                {review.strengths.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ul>
            </div>
          )}
          {review.suggested_tests.length > 0 && (
            <div>
              <h2 className="text-sm font-semibold">Tests to add before merging</h2>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed">
                {review.suggested_tests.map((t, i) => (
                  <li key={i}>{t}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      <footer className="flex flex-wrap gap-x-5 gap-y-1 border-t border-line px-6 py-3 font-mono text-[11px] text-muted">
        <span>{fmtTokens(result.usage.total.input_tokens + result.usage.total.cache_read_input_tokens + result.usage.total.cache_creation_input_tokens)} tokens in</span>
        <span>{fmtTokens(result.usage.total.output_tokens)} out</span>
        <span>{fmtTokens(result.usage.total.cache_read_input_tokens)} served from cache</span>
        <span>~${result.costUsd.toFixed(2)}</span>
        <span>{Math.round(result.durationMs / 1000)}s</span>
      </footer>
    </article>
  );
}

function FindingItem({ f, blobBase }: { f: VerifiedFinding; blobBase: string | null }) {
  const sevVar = `var(--sev-${f.severity})`;
  const range = f.line_start ? `${f.line_start}${f.line_end && f.line_end !== f.line_start ? `-${f.line_end}` : ""}` : null;
  const href = blobBase && f.line_start ? `${blobBase}/${f.file}#L${f.line_start}${f.line_end && f.line_end !== f.line_start ? `-L${f.line_end}` : ""}` : null;

  return (
    <li id={f.id} className="grid gap-2 py-5 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-mono text-[11px] text-muted">{f.id}</span>
        <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: sevVar }}>
          {f.severity}
        </span>
        <span className="text-xs text-muted">{f.category}</span>
        {f.status === "downgraded" && <span className="text-xs text-muted">· downgraded by lead</span>}
        {f.reported_by.length > 1 && <span className="text-xs text-muted">· raised by {f.reported_by.length} specialists</span>}
      </div>
      <h3 className="text-[15px] font-medium leading-snug">{f.title}</h3>
      {href ? (
        <a href={href} target="_blank" rel="noreferrer" className="w-fit max-w-full truncate rounded-sm border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-xs text-accent hover:border-line-strong" title="Open on GitHub">
          {f.file}
          {range && `:${range}`}
        </a>
      ) : (
        <code className="w-fit max-w-full truncate rounded-sm border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-xs">
          {f.file}
          {range && `:${range}`}
        </code>
      )}
      {f.evidence.trim() && (
        <pre className="overflow-x-auto rounded border border-line bg-surface-2 p-3 font-mono text-xs leading-relaxed" style={{ boxShadow: `inset 3px 0 0 ${sevVar}` }}>
          <code>{f.evidence.trim()}</code>
        </pre>
      )}
      <div className="prose-finding max-w-[72ch] text-sm leading-relaxed">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{f.explanation}</ReactMarkdown>
      </div>
      <div className="prose-finding max-w-[72ch] text-sm leading-relaxed">
        <span className="font-medium">Fix: </span>
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{f.suggestion}</ReactMarkdown>
      </div>
      <p className="text-xs leading-relaxed text-muted">
        Verification: {f.verification_note} · confidence {Math.round(f.confidence * 100)}%
      </p>
    </li>
  );
}

function shortPath(p: string): string {
  const parts = p.split("/");
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : p;
}

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
