"use client";

import type { Category } from "@/lib/council/schemas";

export type AgentTrack = {
  id: Category | "lead";
  name: string;
  mandate: string;
  status: "queued" | "running" | "done" | "failed";
  startedAt: number | null;
  endedAt: number | null;
  /** Timestamps (ms since run start) of tool calls, for the ticks on the bar. */
  ticks: number[];
  activity: string[];
  findings: number | null;
  error: string | null;
  degraded?: boolean;
};

type Props = {
  tracks: AgentTrack[];
  /** Milliseconds since the run started; drives the time axis while running. */
  nowMs: number;
  finished: boolean;
};

/**
 * A timeline of the run. Every agent is a row; its bar spans the time it was
 * working, ticks mark tool calls, and the label at the end is what it produced.
 * Parallelism and the hand-off to the lead are visible rather than described.
 */
export function CouncilBoard({ tracks, nowMs, finished }: Props) {
  const ends = tracks.map((t) => t.endedAt ?? (t.startedAt !== null ? nowMs : 0));
  const axisEnd = Math.max(1000, nowMs, ...ends);
  const pct = (ms: number) => `${Math.min(100, Math.max(0, (ms / axisEnd) * 100)).toFixed(2)}%`;
  const specialists = tracks.filter((t) => t.id !== "lead");
  const lead = tracks.find((t) => t.id === "lead");

  return (
    <div className="text-sm">
      <ol className="space-y-3">
        {specialists.map((t) => (
          <Row key={t.id} t={t} pct={pct} nowMs={nowMs} />
        ))}
      </ol>
      {lead && (
        <ol className="mt-3 border-t border-line pt-3">
          <Row t={lead} pct={pct} nowMs={nowMs} />
        </ol>
      )}
      <div className="mt-3 flex justify-between font-mono text-[11px] text-muted">
        <span>0s</span>
        <span>{finished ? "finished" : "now"} · {fmtSec(axisEnd)}</span>
      </div>
    </div>
  );
}

function Row({ t, pct, nowMs }: { t: AgentTrack; pct: (ms: number) => string; nowMs: number }) {
  const start = t.startedAt ?? 0;
  const end = t.endedAt ?? nowMs;
  const barColor =
    t.status === "failed" ? "bg-sev-critical" : t.status === "done" ? (t.degraded ? "bg-line-strong" : "bg-accent-fill") : "bg-accent-fill";
  const trailing =
    t.status === "done"
      ? t.id === "lead"
        ? t.degraded
          ? "skipped"
          : "review written"
        : `${t.findings ?? 0} finding${t.findings === 1 ? "" : "s"}`
      : t.status === "failed"
        ? "failed"
        : t.status === "running"
          ? fmtSec(end - start)
          : "waiting";

  return (
    <li className="grid grid-cols-[12px_minmax(0,1fr)] gap-x-3">
      <StatusDot status={t.status} />
      <div className="min-w-0">
        <div className="flex items-baseline justify-between gap-3">
          <span className="truncate font-medium">{t.name}</span>
          <span className="shrink-0 font-mono text-[11px] text-muted">{trailing}</span>
        </div>
        <div className="relative mt-1.5 h-2 w-full overflow-hidden rounded-sm bg-track" aria-hidden>
          {t.startedAt !== null && (
            <div
              className={`bar absolute inset-y-0 rounded-sm ${barColor} ${t.status === "running" ? "opacity-90" : "opacity-70"}`}
              style={{ left: pct(start), width: `calc(${pct(end)} - ${pct(start)})` }}
            />
          )}
          {t.ticks.map((tick, i) => (
            <span key={i} className="absolute inset-y-0 w-px bg-surface" style={{ left: pct(tick) }} />
          ))}
        </div>
        <div className="mt-1 truncate text-xs leading-relaxed text-muted" title={t.activity.at(-1) ?? t.mandate}>
          {t.status === "failed" ? t.error : (t.activity.at(-1) ?? t.mandate)}
        </div>
      </div>
    </li>
  );
}

function StatusDot({ status }: { status: AgentTrack["status"] }) {
  const cls =
    status === "running"
      ? "bg-accent-fill dot-live"
      : status === "done"
        ? "bg-verdict-approve"
        : status === "failed"
          ? "bg-sev-critical"
          : "bg-line-strong";
  return <span aria-hidden className={`mt-1.5 inline-block h-2.5 w-2.5 rounded-full ${cls}`} />;
}

export function fmtSec(ms: number | null): string {
  if (ms === null) return "";
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}
