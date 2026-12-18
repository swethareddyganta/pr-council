/**
 * Model selection and cost accounting.
 *
 * The lead reviewer runs on the most capable model; specialists are sub-agents and
 * default to the current Sonnet. Both are overridable with environment variables so
 * a deployment can trade cost for depth without a code change.
 */

export const LEAD_MODEL = process.env.COUNCIL_LEAD_MODEL ?? "claude-opus-5-5";
export const SPECIALIST_MODEL = process.env.COUNCIL_SPECIALIST_MODEL ?? "claude-sonnet-5-5";
export const SOLO_MODEL = process.env.COUNCIL_SOLO_MODEL ?? LEAD_MODEL;

/** USD per million tokens. Cache writes are 1.25x input; cache reads are 10% of input (5% on Opus 5.5). */
const PRICES: Record<string, { input: number; output: number; cacheWrite: number; cacheRead: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  "claude-opus-5": { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  "claude-sonnet-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
};

export type Usage = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
};

export const emptyUsage = (): Usage => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
});

type UsageLike = { [K in keyof Usage]?: number | null };

export function addUsage(total: Usage, part: UsageLike | null | undefined): Usage {
  if (!part) return total;
  return {
    input_tokens: total.input_tokens + (part.input_tokens ?? 0),
    output_tokens: total.output_tokens + (part.output_tokens ?? 0),
    cache_creation_input_tokens:
      total.cache_creation_input_tokens + (part.cache_creation_input_tokens ?? 0),
    cache_read_input_tokens: total.cache_read_input_tokens + (part.cache_read_input_tokens ?? 0),
  };
}

export function estimateCostUsd(model: string, usage: Usage): number {
  const price = PRICES[model] ?? PRICES["claude-sonnet-5-5"];
  return (
    (usage.input_tokens * price.input +
      usage.output_tokens * price.output +
      usage.cache_creation_input_tokens * price.cacheWrite +
      usage.cache_read_input_tokens * price.cacheRead) /
    1_000_000
  );
}
