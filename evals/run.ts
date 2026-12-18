/**
 * Eval harness: council vs. single-agent baseline on diffs with planted defects.
 *
 *   npm run eval                 # all cases, both reviewers
 *   npm run eval -- --only auth-session --council-only
 *   npm run eval -- --quick      # council in quick mode
 *
 * Scoring. A planted defect counts as found when a reported finding names the same
 * file and category and sits within 4 lines of one of the defect's lines. Recall is
 * found / planted. "Unplanted" counts findings that match no planted defect; they
 * are not necessarily false positives (the planted list is not exhaustive), so they
 * are reported, not penalised. Council findings the lead dismissed are excluded.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCouncil } from "../lib/council/orchestrate";
import { runSolo } from "../lib/council/solo";
import type { Finding } from "../lib/council/schemas";

const here = path.dirname(fileURLToPath(import.meta.url));
loadDotEnv(path.join(here, "..", ".env.local"));

type Expected = { label: string; file: string; lines: number[]; category: Finding["category"]; keywords?: string[] };
type Case = { id: string; title: string; description: string; diff: string; expected: Expected[] };

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const only = args[args.indexOf("--only") + 1 && args.indexOf("--only") >= 0 ? args.indexOf("--only") + 1 : -1];
const quick = flag("quick");
const runCouncilFlag = !flag("solo-only");
const runSoloFlag = !flag("council-only");

const cases: Case[] = JSON.parse(fs.readFileSync(path.join(here, "cases.json"), "utf8"));
const selected = only ? cases.filter((c) => c.id === only) : cases;
if (selected.length === 0) {
  console.error(`No case named ${only}. Known: ${cases.map((c) => c.id).join(", ")}`);
  process.exit(1);
}

type Score = { found: number; planted: number; unplanted: number; missed: string[]; costUsd: number; durationMs: number };

const LINE_WINDOW = 3;

/**
 * Each planted defect can be claimed once, by the nearest reported finding of the
 * same file and category whose title or explanation mentions one of the defect's
 * keywords (when keywords are given). Adjacent-line coincidences do not count.
 */
function score(findings: Finding[], expected: Expected[]): Omit<Score, "costUsd" | "durationMs"> {
  const matched = new Set<number>();
  let unplanted = 0;
  for (const f of findings) {
    const start = f.line_start ?? -1;
    const end = f.line_end ?? start;
    const text = `${f.title} ${f.explanation} ${f.evidence}`.toLowerCase();
    let best: { index: number; distance: number } | null = null;
    expected.forEach((e, i) => {
      if (matched.has(i) || e.file !== f.file || e.category !== f.category) return;
      if (e.keywords && !e.keywords.some((k) => text.includes(k.toLowerCase()))) return;
      const distance = Math.min(...e.lines.map((l) => (l < start ? start - l : l > end ? l - end : 0)));
      if (distance <= LINE_WINDOW && (!best || distance < best.distance)) best = { index: i, distance };
    });
    if (best) matched.add((best as { index: number }).index);
    else unplanted++;
  }
  return {
    found: matched.size,
    planted: expected.length,
    unplanted,
    missed: expected.filter((_, i) => !matched.has(i)).map((e) => e.label),
  };
}

type Row = { id: string; council?: Score; solo?: Score };

async function main() {
  const rows: Row[] = [];
  for (const c of selected) {
    const diff = fs.readFileSync(path.join(here, "cases", c.diff), "utf8");
    const row: Row = { id: c.id };
    console.log(`\n== ${c.id}: ${c.title}`);

    if (runCouncilFlag) {
      const t0 = Date.now();
      const result = await runCouncil(
        { kind: "diff", diff, title: c.title, description: c.description },
        {
          quick,
          budgetMs: 290_000,
          onEvent: (e) => {
            if (e.type === "specialist_done") console.log(`   ${e.id}: ${e.report.findings.length} findings in ${Math.round(e.durationMs / 1000)}s`);
            if (e.type === "specialist_failed") console.log(`   ${e.id}: failed (${e.error})`);
            if (e.type === "lead_done") console.log(`   lead: ${e.review.findings.length} findings, verdict ${e.review.verdict}${e.degraded ? " (degraded)" : ""}`);
          },
        },
      );
      const kept = result.review.findings.filter((f) => f.status !== "dismissed");
      row.council = { ...score(kept, c.expected), costUsd: result.costUsd, durationMs: Date.now() - t0 };
      report("council", row.council);
      saveDetail(c.id, "council", {
        verdict: result.review.verdict,
        summary: result.review.summary,
        findings: result.review.findings.map((f) => ({ id: f.id, status: f.status, severity: f.severity, category: f.category, file: f.file, line_start: f.line_start, line_end: f.line_end, title: f.title, note: f.verification_note })),
        specialists: Object.fromEntries(Object.entries(result.specialists).map(([k, v]) => [k, v.status === "done" ? v.report.findings.map((f) => `${f.severity} ${f.file}:${f.line_start ?? "?"} ${f.title}`) : `failed: ${v.error}`])),
        markdown: result.markdown,
      });
    }

    if (runSoloFlag) {
      const t0 = Date.now();
      const result = await runSolo({ diff, title: c.title, description: c.description });
      row.solo = { ...score(result.review.findings, c.expected), costUsd: result.costUsd, durationMs: Date.now() - t0 };
      report("solo   ", row.solo);
      saveDetail(c.id, "solo", { findings: result.review.findings.map((f) => `${f.severity} ${f.category} ${f.file}:${f.line_start ?? "?"} ${f.title}`), summary: result.review.summary });
    }
    rows.push(row);
  }

  console.log("\n== Summary");
  console.log(pad("case", 16) + pad("council recall", 16) + pad("unplanted", 11) + pad("cost", 8) + pad("time", 7) + pad("solo recall", 13) + pad("unplanted", 11) + pad("cost", 8) + "time");
  const totals = { council: { found: 0, planted: 0, unplanted: 0, cost: 0, ms: 0 }, solo: { found: 0, planted: 0, unplanted: 0, cost: 0, ms: 0 } };
  for (const r of rows) {
    const c = r.council;
    const s = r.solo;
    if (c) {
      totals.council.found += c.found;
      totals.council.planted += c.planted;
      totals.council.unplanted += c.unplanted;
      totals.council.cost += c.costUsd;
      totals.council.ms += c.durationMs;
    }
    if (s) {
      totals.solo.found += s.found;
      totals.solo.planted += s.planted;
      totals.solo.unplanted += s.unplanted;
      totals.solo.cost += s.costUsd;
      totals.solo.ms += s.durationMs;
    }
    console.log(
      pad(r.id, 16) +
        pad(c ? `${c.found}/${c.planted}` : "-", 16) +
        pad(c ? String(c.unplanted) : "-", 11) +
        pad(c ? `$${c.costUsd.toFixed(2)}` : "-", 8) +
        pad(c ? `${Math.round(c.durationMs / 1000)}s` : "-", 7) +
        pad(s ? `${s.found}/${s.planted}` : "-", 13) +
        pad(s ? String(s.unplanted) : "-", 11) +
        pad(s ? `$${s.costUsd.toFixed(2)}` : "-", 8) +
        (s ? `${Math.round(s.durationMs / 1000)}s` : "-"),
    );
  }
  const pct = (f: number, p: number) => (p ? `${Math.round((100 * f) / p)}%` : "-");
  console.log(
    pad("total", 16) +
      pad(`${totals.council.found}/${totals.council.planted} (${pct(totals.council.found, totals.council.planted)})`, 16) +
      pad(String(totals.council.unplanted), 11) +
      pad(`$${totals.council.cost.toFixed(2)}`, 8) +
      pad(`${Math.round(totals.council.ms / 1000)}s`, 7) +
      pad(`${totals.solo.found}/${totals.solo.planted} (${pct(totals.solo.found, totals.solo.planted)})`, 13) +
      pad(String(totals.solo.unplanted), 11) +
      pad(`$${totals.solo.cost.toFixed(2)}`, 8) +
      `${Math.round(totals.solo.ms / 1000)}s`,
  );

  const outDir = path.join(here, "results");
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const payload = { ranAt: new Date().toISOString(), quick, rows, totals };
  fs.writeFileSync(path.join(outDir, `${stamp}.json`), JSON.stringify(payload, null, 2));
  fs.writeFileSync(path.join(outDir, "latest.json"), JSON.stringify(payload, null, 2));
  console.log(`\nSaved evals/results/${stamp}.json`);
}

function saveDetail(caseId: string, kind: "council" | "solo", detail: unknown) {
  const dir = path.join(here, "results", "details");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${caseId}.${kind}.json`), JSON.stringify(detail, null, 2));
}

function report(label: string, s: Score) {
  console.log(`   ${label}: ${s.found}/${s.planted} planted found, ${s.unplanted} unplanted, $${s.costUsd.toFixed(2)}, ${Math.round(s.durationMs / 1000)}s${s.missed.length ? `\n      missed: ${s.missed.join("; ")}` : ""}`);
}

function pad(s: string, n: number): string {
  return s.length >= n ? s + " " : s + " ".repeat(n - s.length);
}

function loadDotEnv(file: string) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]]) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
