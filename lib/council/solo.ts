import type Anthropic from "@anthropic-ai/sdk";
import { buildDiffBundle, parseUnifiedDiff } from "@/lib/diff";
import { runStructuredAgent } from "./agents";
import { estimateCostUsd, SOLO_MODEL, type Usage } from "./models";
import { buildSharedContext, buildSoloInstructions } from "./prompts";
import { SoloReview } from "./schemas";

/**
 * Single-agent baseline: one model, one pass, all five concerns. The eval harness
 * runs this next to the council on the same diffs to measure whether the extra
 * agents earn their cost.
 */
export async function runSolo(
  input: { diff: string; title?: string; description?: string },
  options: { signal?: AbortSignal; effort?: "medium" | "high" } = {},
): Promise<{ review: SoloReview; usage: Usage; costUsd: number; durationMs: number }> {
  const started = Date.now();
  const files = parseUnifiedDiff(input.diff);
  const bundle = buildDiffBundle(files);
  const shared: Anthropic.Beta.BetaTextBlockParam = {
    type: "text",
    text: buildSharedContext(
      {
        title: input.title ?? "Pasted diff",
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
    ),
  };

  const result = await runStructuredAgent({
    label: "Solo reviewer",
    model: SOLO_MODEL,
    effort: options.effort ?? "high",
    system: [shared, { type: "text", text: buildSoloInstructions() }],
    user: "Review the change and return the JSON report.",
    tools: [],
    schema: SoloReview,
    maxIterations: 2,
    maxTokens: 16_000,
    signal: options.signal ?? new AbortController().signal,
  });

  return {
    review: result.output,
    usage: result.usage,
    costUsd: estimateCostUsd(SOLO_MODEL, result.usage),
    durationMs: Date.now() - started,
  };
}
