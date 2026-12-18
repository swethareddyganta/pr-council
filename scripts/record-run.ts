/**
 * Records a real council run as a replayable event log.
 *
 *   npm run record -- https://github.com/owner/repo/pull/123
 *   npm run record -- evals/cases/auth-session.diff "Title for the diff"
 *
 * Output: public/demo/run.json, which the web app can replay without an API key.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCouncil, type CouncilInput } from "../lib/council/orchestrate";

const here = path.dirname(fileURLToPath(import.meta.url));
loadDotEnv(path.join(here, "..", ".env.local"));

const [target, title] = process.argv.slice(2);
if (!target) {
  console.error("usage: npm run record -- <pr-url | diff-file> [title]");
  process.exit(1);
}

const input: CouncilInput = /^https?:\/\//.test(target)
  ? { kind: "pr", url: target }
  : { kind: "diff", diff: fs.readFileSync(target, "utf8"), title: title ?? path.basename(target) };

const started = Date.now();
const events: { t: number; event: unknown }[] = [];

runCouncil(input, {
  budgetMs: 290_000,
  onEvent: (event) => {
    events.push({ t: Date.now() - started, event });
    if (event.type === "specialist_done") console.log(`${event.id}: ${event.report.findings.length} findings`);
    if (event.type === "lead_done") console.log(`lead: ${event.review.verdict}, ${event.review.findings.length} findings${event.degraded ? " (degraded)" : ""}`);
  },
})
  .then((result) => {
    const out = path.join(here, "..", "public", "demo", "run.json");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ recordedAt: new Date().toISOString(), source: result.target.source, events }));
    console.log(`recorded ${events.length} events over ${Math.round(result.durationMs / 1000)}s → public/demo/run.json (cost ~$${result.costUsd.toFixed(3)})`);
  })
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });

function loadDotEnv(file: string) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]]) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
