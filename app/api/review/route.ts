import { z } from "zod";
import { audit, newRunId } from "@/lib/audit";
import { runCouncil, type CouncilInput } from "@/lib/council/orchestrate";
import { acquireRunSlot } from "@/lib/security/rate-limit";
import { clientHash, publicErrorMessage } from "@/lib/security/request";
import { sseResponse } from "@/lib/sse";

// A full council run takes one to four minutes; Vercel Hobby allows up to 300s.
export const maxDuration = 300;

const MAX_DIFF_BYTES = 400_000;

const Body = z.union([
  z.object({ kind: z.literal("pr"), url: z.string().min(1).max(500), quick: z.boolean().optional() }),
  z.object({
    kind: z.literal("diff"),
    diff: z.string().min(1).max(MAX_DIFF_BYTES),
    title: z.string().max(300).optional(),
    description: z.string().max(10_000).optional(),
    quick: z.boolean().optional(),
  }),
]);

export async function POST(request: Request) {
  let parsed: z.infer<typeof Body>;
  try {
    parsed = Body.parse(await request.json());
  } catch {
    return Response.json(
      { error: "Send { kind: 'pr', url } or { kind: 'diff', diff, title?, description? }. Diffs are limited to 400 KB." },
      { status: 400 },
    );
  }

  const client = clientHash(request);
  const slot = acquireRunSlot(client);
  if (!slot.ok) {
    audit("review.rate_limited", { client, reason: slot.reason });
    return Response.json({ error: slot.reason }, { status: 429, headers: { "Retry-After": String(slot.retryAfterSec) } });
  }

  const input: CouncilInput =
    parsed.kind === "pr"
      ? { kind: "pr", url: parsed.url }
      : { kind: "diff", diff: parsed.diff, title: parsed.title, description: parsed.description };
  const runId = newRunId();
  const started = Date.now();
  audit("review.started", { runId, client, kind: input.kind, quick: parsed.quick ?? false, source: input.kind === "pr" ? input.url : `diff:${parsed.kind === "diff" ? parsed.diff.length : 0}b` });

  return sseResponse(request, async (emit, signal) => {
    try {
      const result = await runCouncil(input, {
        quick: parsed.quick,
        signal,
        budgetMs: 285_000,
        onEvent: (event) => emit(event.type, event),
      });
      audit("review.completed", {
        runId,
        client,
        source: result.target.source,
        verdict: result.review.verdict,
        findings: result.review.findings.length,
        degraded: result.degraded,
        durationMs: result.durationMs,
        costUsd: Number(result.costUsd.toFixed(4)),
        tokens: result.usage.total,
      });
    } catch (err) {
      const message = publicErrorMessage(err, `review ${runId}`);
      audit("review.failed", { runId, client, durationMs: Date.now() - started, aborted: signal.aborted, message });
      emit("error", { message });
    } finally {
      slot.release();
    }
  });
}
