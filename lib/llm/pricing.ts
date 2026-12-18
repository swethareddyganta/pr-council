import type { Usage } from "./types";

/** USD per million tokens. Groq built-in search is priced per request on top. */
const PRICES: Record<string, { input: number; output: number; cacheWrite: number; cacheRead: number }> = {
  // Groq (list prices, Dec 2026)
  "openai/gpt-oss-120b": { input: 0.33, output: 0.71, cacheWrite: 0.33, cacheRead: 0.165 },
  "openai/gpt-oss-20b": { input: 0.17, output: 0.36, cacheWrite: 0.17, cacheRead: 0.085 },
  "qwen/qwen3.8-27b": { input: 0.8, output: 4, cacheWrite: 0.8, cacheRead: 0.4 },
  // Anthropic
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
};
const WEB_SEARCH_USD_PER_REQUEST = 0.01;

export function estimateCostUsd(model: string, usage: Usage): number {
  const price = PRICES[model] ?? { input: 0.5, output: 1.5, cacheWrite: 0.5, cacheRead: 0.25 };
  return (
    (usage.input_tokens * price.input +
      usage.output_tokens * price.output +
      usage.cache_creation_input_tokens * price.cacheWrite +
      usage.cache_read_input_tokens * price.cacheRead) /
      1_000_000 +
    usage.web_search_requests * WEB_SEARCH_USD_PER_REQUEST
  );
}
