"use client";

import Link from "next/link";
import { useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import type { CouncilEvent, CouncilSummary } from "@/lib/council/events";
import { readSse } from "@/lib/sse";

const noopSubscribe = () => () => {};
/** The page's own origin, without a hydration mismatch: the server snapshot is the canonical host. */
function useOrigin(): string {
  return useSyncExternalStore(
    noopSubscribe,
    () => window.location.origin,
    () => "https://pr-council.vercel.app",
  );
}
import { CouncilMark, GitHubMark } from "./brand";
import { CouncilBoard, fmtSec, type AgentTrack } from "./council-board";
import { ReviewDocument } from "./review-document";

const EXAMPLES: { label: string; url: string }[] = (process.env.NEXT_PUBLIC_EXAMPLE_PRS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((entry) => {
    const [label, url] = entry.split("|");
    return url ? { label: label.trim(), url: url.trim() } : { label: entry, url: entry };
  });

type Phase = "idle" | "connecting" | "running" | "done" | "error";

type Target = { title: string; source: string; url: string | null; author: string | null; headSha: string | null };

type State = {
  phase: Phase;
  target: Target | null;
  files: { path: string; status: string; additions: number; deletions: number }[];
  skipped: { path: string; reason: string }[];
  truncated: boolean;
  tracks: AgentTrack[];
  result: CouncilSummary | null;
  error: string | null;
  models: { lead: string; specialist: string } | null;
  lastAt: number;
};

const initialState: State = {
  phase: "idle",
  target: null,
  files: [],
  skipped: [],
  truncated: false,
  tracks: [],
  result: null,
  error: null,
  models: null,
  lastAt: 0,
};

type Action = { type: "reset" } | { type: "connecting" } | { type: "event"; event: CouncilEvent } | { type: "fail"; message: string };

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "reset":
      return initialState;
    case "connecting":
      return { ...initialState, phase: "connecting" };
    case "fail":
      return { ...state, phase: "error", error: action.message };
    case "event":
      return applyEvent(state, action.event);
  }
}

function track(state: State, id: AgentTrack["id"], patch: (t: AgentTrack) => AgentTrack): State {
  return { ...state, tracks: state.tracks.map((t) => (t.id === id ? patch(t) : t)) };
}

function push(list: string[], item: string): string[] {
  return [...list, item].slice(-6);
}

function applyEvent(state: State, e: CouncilEvent): State {
  const at = "at" in e ? e.at : state.lastAt;
  const next = { ...state, lastAt: Math.max(state.lastAt, at) };
  switch (e.type) {
    case "run_started":
      return {
        ...next,
        phase: "running",
        target: e.target,
        files: e.files,
        skipped: e.skipped,
        truncated: e.truncated,
        models: e.models,
        tracks: [
          ...e.specialists.map<AgentTrack>((s) => ({ ...s, status: "queued", startedAt: null, endedAt: null, ticks: [], activity: [], findings: null, error: null })),
          { id: "lead", name: "Lead reviewer", mandate: "Merges, verifies against the code, writes the review.", status: "queued", startedAt: null, endedAt: null, ticks: [], activity: [], findings: null, error: null },
        ],
      };
    case "specialist_started":
      return track(next, e.id, (t) => ({ ...t, status: "running", startedAt: e.at, activity: push(t.activity, "reading the diff") }));
    case "specialist_activity":
      return track(next, e.id, (t) => ({ ...t, ticks: [...t.ticks, e.at], activity: push(t.activity, `${e.tool === "read_file" ? "reading" : "listing"} ${e.detail}`) }));
    case "specialist_turn":
      return e.note ? track(next, e.id, (t) => ({ ...t, activity: push(t.activity, e.note!) })) : next;
    case "specialist_done":
      return track(next, e.id, (t) => ({ ...t, status: "done", endedAt: e.at, findings: e.report.findings.length, activity: push(t.activity, e.report.summary) }));
    case "specialist_failed":
      return track(next, e.id, (t) => ({ ...t, status: "failed", endedAt: e.at, error: e.error }));
    case "lead_started":
      return track(next, "lead", (t) => ({ ...t, status: "running", startedAt: e.at, activity: push(t.activity, "merging and verifying findings") }));
    case "lead_activity":
      return track(next, "lead", (t) => ({ ...t, ticks: [...t.ticks, e.at], activity: push(t.activity, `${e.tool === "read_file" ? "reading" : "listing"} ${e.detail}`) }));
    case "lead_turn":
      return e.note ? track(next, "lead", (t) => ({ ...t, activity: push(t.activity, e.note!) })) : next;
    case "lead_done":
      return track(next, "lead", (t) => ({ ...t, status: "done", endedAt: e.at, degraded: e.degraded, activity: push(t.activity, e.degraded ? "could not run; findings merged without verification" : "review written") }));
    case "done":
      return { ...next, phase: "done", result: e.result };
    case "error":
      return { ...next, phase: "error", error: e.message };
  }
}

export function CouncilApp() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [mode, setMode] = useState<"pr" | "diff">("pr");
  const [url, setUrl] = useState("");
  const [diff, setDiff] = useState("");
  const [diffTitle, setDiffTitle] = useState("");
  const [quick, setQuick] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [recording, setRecording] = useState<{ source: string } | null>(null);
  const [replaying, setReplaying] = useState(false);
  const origin = useOrigin();
  const abortRef = useRef<AbortController | null>(null);
  const startRef = useRef<number>(0);

  const running = state.phase === "connecting" || state.phase === "running";
  const leadTrack = state.tracks.find((t) => t.id === "lead");

  // A recorded run (public/demo/run.json) makes the demo usable without spending model quota.
  useEffect(() => {
    let cancelled = false;
    fetch("/demo/run.json", { method: "HEAD" })
      .then((res) => {
        if (!cancelled && res.ok) setRecording({ source: res.headers.get("x-demo-source") ?? "recorded run" });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setElapsed(Date.now() - startRef.current), 500);
    return () => clearInterval(t);
  }, [running]);

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const convene = useCallback(
    async (overrideUrl?: string) => {
      const prUrl = overrideUrl ?? url;
      const body = mode === "pr" || overrideUrl ? { kind: "pr", url: prUrl, quick } : { kind: "diff", diff, title: diffTitle, quick };
      if (body.kind === "pr" && !prUrl.trim()) return;
      if (body.kind === "diff" && !diff.trim()) return;

      stop();
      const controller = new AbortController();
      abortRef.current = controller;
      startRef.current = Date.now();
      setElapsed(0);
      dispatch({ type: "connecting" });

      try {
        const res = await fetch("/api/review", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!res.ok) {
          const text = await res.text();
          let message = text;
          try {
            message = (JSON.parse(text) as { error?: string }).error ?? text;
          } catch {
            /* plain text */
          }
          dispatch({ type: "fail", message: message || `Request failed (${res.status})` });
          return;
        }
        for await (const { event, data } of readSse(res)) {
          if (event === "error") {
            dispatch({ type: "fail", message: (data as { message?: string }).message ?? "The review failed." });
            return;
          }
          dispatch({ type: "event", event: data as CouncilEvent });
        }
      } catch (err) {
        if (controller.signal.aborted) {
          dispatch({ type: "fail", message: "Review stopped." });
        } else {
          dispatch({ type: "fail", message: err instanceof Error ? err.message : "Connection lost." });
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [mode, url, diff, diffTitle, quick, stop],
  );

  const runExample = (exampleUrl: string) => {
    setMode("pr");
    setUrl(exampleUrl);
    void convene(exampleUrl);
  };

  /** Plays a recorded event log at up to 8x, capping long pauses, through the same reducer as a live run. */
  const replay = async () => {
    stop();
    const controller = new AbortController();
    abortRef.current = controller;
    setReplaying(true);
    startRef.current = Date.now();
    setElapsed(0);
    dispatch({ type: "connecting" });
    try {
      const res = await fetch("/demo/run.json", { signal: controller.signal });
      if (!res.ok) throw new Error("No recording is available.");
      const data = (await res.json()) as { events: { t: number; event: CouncilEvent }[] };
      let last = 0;
      for (const { t, event } of data.events) {
        if (controller.signal.aborted) return;
        const gap = Math.min(1_500, Math.max(0, (t - last) / 8));
        last = t;
        await new Promise((r) => setTimeout(r, gap));
        if (controller.signal.aborted) return;
        if (event.type === "run_started") setUrl(event.target.url ?? "");
        dispatch({ type: "event", event });
      }
    } catch (err) {
      if (!controller.signal.aborted) dispatch({ type: "fail", message: err instanceof Error ? err.message : "Replay failed." });
    } finally {
      setReplaying(false);
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const nowMs = state.result ? state.result.durationMs : Math.max(elapsed, state.lastAt);
  const blobBase = state.target?.url && state.target.headSha ? `${state.target.url.replace(/\/pull\/\d+.*$/, "")}/blob/${state.target.headSha}` : null;
  const additions = state.files.reduce((n, f) => n + f.additions, 0);
  const deletions = state.files.reduce((n, f) => n + f.deletions, 0);

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-[1240px] flex-col px-4 pb-20 pt-5 sm:px-6 lg:px-8">
      <header className="flex items-center justify-between gap-6 border-b border-line pb-4">
        <Link href="/" className="flex items-center gap-2.5 text-accent">
          <CouncilMark size={24} />
          <span className="text-[15px] font-semibold tracking-tight text-ink">PR Council</span>
        </Link>
        <nav className="flex items-center gap-5 text-sm text-muted">
          <a className="hover:text-ink" href="#mcp">
            MCP server
          </a>
          <a className="inline-flex items-center gap-1.5 hover:text-ink" href="https://github.com/swethareddyganta/pr-council" target="_blank" rel="noreferrer">
            <GitHubMark /> Source
          </a>
        </nav>
      </header>

      <section className="mt-10 max-w-[46rem]">
        <h1 className="text-[1.75rem] font-medium leading-[1.2] tracking-[-0.01em] sm:text-[2.1rem]">
          Five specialist reviewers read a pull request in parallel. A lead reviewer checks their work.
        </h1>
        <p className="mt-4 max-w-[62ch] text-[15px] leading-relaxed text-muted">
          Security, correctness, performance, tests and maintainability each get a reviewer with a narrow brief and
          read access to the repository. The lead merges what they found, verifies every claim against the code, and
          writes the review. Dismissed findings stay visible, with the reason.
        </p>
      </section>

      <form
        className="mt-7"
        onSubmit={(e) => {
          e.preventDefault();
          void convene();
        }}
      >
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
          <label className="flex items-center gap-2">
            <input type="radio" name="mode" checked={mode === "pr"} onChange={() => setMode("pr")} className="accent-accent-fill" />
            GitHub pull request
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="mode" checked={mode === "diff"} onChange={() => setMode("diff")} className="accent-accent-fill" />
            Paste a diff
          </label>
          <label className="flex items-center gap-2 text-muted sm:ml-auto">
            <input type="checkbox" checked={quick} onChange={(e) => setQuick(e.target.checked)} className="accent-accent-fill" />
            Quick pass
            <span className="hidden sm:inline">· lower effort, about a minute</span>
          </label>
        </div>

        <div className="mt-3 flex flex-col gap-2">
          {mode === "pr" ? (
            <div className="flex flex-col gap-2 sm:flex-row">
              <label className="relative flex-1">
                <span className="sr-only">Pull request URL</span>
                <GitHubMark className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
                <input
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://github.com/owner/repo/pull/123"
                  className="h-11 w-full rounded-md border border-line-strong bg-surface pl-9 pr-3 font-mono text-sm placeholder:text-muted/70"
                  disabled={running}
                  required
                />
              </label>
              <PrimaryButtons running={running} onStop={stop} />
            </div>
          ) : (
            <>
              <input
                type="text"
                value={diffTitle}
                onChange={(e) => setDiffTitle(e.target.value)}
                placeholder="What the change is meant to do (optional)"
                className="h-11 rounded-md border border-line-strong bg-surface px-3 text-sm placeholder:text-muted/70"
                disabled={running}
              />
              <textarea
                value={diff}
                onChange={(e) => setDiff(e.target.value)}
                placeholder={"diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,4 +1,5 @@"}
                className="min-h-[200px] rounded-md border border-line-strong bg-surface p-3 font-mono text-xs leading-relaxed placeholder:text-muted/70"
                disabled={running}
                required
              />
              <div>
                <PrimaryButtons running={running} onStop={stop} />
              </div>
            </>
          )}
          {mode === "pr" && !running && (EXAMPLES.length > 0 || recording) && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
              {EXAMPLES.length > 0 && <span>Try one:</span>}
              {EXAMPLES.map((ex) => (
                <button key={ex.url} type="button" onClick={() => runExample(ex.url)} className="rounded-sm border border-line bg-surface px-2 py-1 font-mono text-[11px] text-ink hover:border-line-strong">
                  {ex.label}
                </button>
              ))}
              {recording && (
                <button type="button" onClick={() => void replay()} className="rounded-sm border border-dashed border-line-strong bg-surface px-2 py-1 text-[11px] text-ink hover:border-accent">
                  Watch a recorded run (no model calls)
                </button>
              )}
            </div>
          )}
        </div>
      </form>

      {state.phase === "error" && (
        <div role="alert" className="mt-6 rounded-md border border-line bg-surface px-4 py-3 text-sm" style={{ boxShadow: "inset 4px 0 0 var(--sev-critical)" }}>
          <span className="font-medium">The review did not complete.</span> {state.error}
        </div>
      )}

      {state.phase !== "idle" && state.phase !== "error" && (
        <div className="mt-8 grid gap-8 lg:grid-cols-[320px_minmax(0,1fr)]">
          <aside className="text-sm">
            {state.target ? (
              <div className="border-b border-line pb-4">
                <div className="text-xs text-muted">
                  {state.target.source}
                  {state.target.author ? ` · ${state.target.author}` : ""}
                  {replaying && <span className="ml-2 rounded-sm border border-line-strong px-1.5 py-0.5 text-[10px] uppercase tracking-wide">replay</span>}
                </div>
                <div className="mt-1 font-medium leading-snug">
                  {state.target.url ? (
                    <a href={state.target.url} target="_blank" rel="noreferrer" className="underline-offset-4 hover:underline">
                      {state.target.title}
                    </a>
                  ) : (
                    state.target.title
                  )}
                </div>
                <div className="mt-2 font-mono text-xs text-muted">
                  {state.files.length} file{state.files.length === 1 ? "" : "s"} · <span className="text-verdict-approve">+{additions}</span> <span className="text-verdict-changes">−{deletions}</span>
                  {state.skipped.length > 0 && ` · ${state.skipped.length} skipped`}
                  {state.truncated && " · truncated"}
                </div>
              </div>
            ) : (
              <div className="border-b border-line pb-4 text-muted">Fetching the pull request…</div>
            )}

            <div className="mt-4">
              <CouncilBoard tracks={state.tracks} nowMs={nowMs} finished={state.phase === "done"} />
            </div>

            <dl className="mt-5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 border-t border-line pt-4 font-mono text-[11px] text-muted">
              <dt>elapsed</dt>
              <dd className="text-ink">{fmtSec(nowMs)}</dd>
              <dt>cost</dt>
              <dd className="text-ink">{state.result ? `$${state.result.costUsd.toFixed(2)}` : "—"}</dd>
              {state.models && (
                <>
                  <dt>lead</dt>
                  <dd className="truncate text-ink">{state.models.lead}</dd>
                  <dt>specialists</dt>
                  <dd className="truncate text-ink">{state.models.specialist}</dd>
                </>
              )}
            </dl>

            {state.files.length > 0 && (
              <details className="mt-4 text-xs text-muted">
                <summary className="cursor-pointer select-none hover:text-ink">
                  Files reviewed ({state.files.length}){state.skipped.length > 0 && `, skipped (${state.skipped.length})`}
                </summary>
                <ul className="mt-2 space-y-1 font-mono">
                  {state.files.map((f) => (
                    <li key={f.path} className="flex justify-between gap-2">
                      <span className="truncate">{f.path}</span>
                      <span className="shrink-0">
                        <span className="text-verdict-approve">+{f.additions}</span> <span className="text-verdict-changes">−{f.deletions}</span>
                      </span>
                    </li>
                  ))}
                  {state.skipped.map((s) => (
                    <li key={s.path} className="truncate opacity-70">
                      {s.path} <span className="font-sans">· {s.reason}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </aside>

          <ReviewDocument phase={state.phase === "done" ? "done" : state.phase === "connecting" ? "connecting" : "running"} result={state.result} leadRunning={leadTrack?.status === "running"} blobBase={blobBase} />
        </div>
      )}

      {state.phase === "idle" && (
        <section className="mt-12 grid gap-8 border-t border-line pt-8 text-sm sm:grid-cols-3">
          <Step n="1" title="Specialists read in parallel">
            Each one has a narrow brief and can open any file at the PR&apos;s head commit to check how changed code is actually used.
          </Step>
          <Step n="2" title="The lead verifies">
            Duplicates are merged, every claim is checked against the code, and false positives are dismissed with a reason you can read.
          </Step>
          <Step n="3" title="You get a review">
            A verdict, findings ordered by severity with links to the exact lines, tests to add, and what the run cost. Copy it into the PR.
          </Step>
        </section>
      )}

      <section id="mcp" className="mt-14 border-t border-line pt-6 text-sm">
        <h2 className="font-semibold">Use it from a coding agent</h2>
        <p className="mt-1 max-w-[62ch] leading-relaxed text-muted">
          The council is also a remote MCP server, so Claude Code, Cursor or any MCP client can request a review mid-task. Tools:
          <code className="mx-1 rounded-sm border border-line bg-surface-2 px-1 font-mono text-xs">review_pull_request</code>
          <code className="mx-1 rounded-sm border border-line bg-surface-2 px-1 font-mono text-xs">review_diff</code>
          <code className="mx-1 rounded-sm border border-line bg-surface-2 px-1 font-mono text-xs">list_specialists</code>
        </p>
        <pre className="mt-3 max-w-[62rem] overflow-x-auto rounded-md border border-line bg-surface-2 p-3 font-mono text-xs leading-relaxed">{`claude mcp add --transport http pr-council ${origin}/api/mcp`}</pre>
      </section>

      <footer className="mt-12 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-5 text-xs text-muted">
        <span>
          Built by{" "}
          <a href="https://swethareddyganta.com" className="text-ink underline-offset-4 hover:underline" target="_blank" rel="noreferrer">
            Swetha Reddy Ganta
          </a>{" "}
          with open models on Groq (Claude is one setting away), Next.js and the Model Context Protocol.
        </span>
        <span>Reviews are not stored. Runs are rate limited.</span>
      </footer>
    </div>
  );
}

function PrimaryButtons({ running, onStop }: { running: boolean; onStop: () => void }) {
  return running ? (
    <button type="button" onClick={onStop} className="h-11 rounded-md border border-line-strong bg-surface px-5 text-sm font-medium hover:bg-surface-2">
      Stop
    </button>
  ) : (
    <button type="submit" className="h-11 rounded-md bg-accent-fill px-5 text-sm font-medium text-accent-ink hover:brightness-110">
      Convene the council
    </button>
  );
}

function Step({ n, title, children }: { n: string; title: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[1.75rem_1fr] gap-x-2">
      <span className="font-mono text-xs text-muted">{n}</span>
      <div>
        <h2 className="font-medium">{title}</h2>
        <p className="mt-1 max-w-[40ch] leading-relaxed text-muted">{children}</p>
      </div>
    </div>
  );
}
