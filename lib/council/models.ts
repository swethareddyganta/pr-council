import { providerName } from "@/lib/llm";

export { addUsage, emptyUsage, estimateCostUsd, type Usage } from "@/lib/llm";

/**
 * Model roles. Defaults depend on the provider in use; every one can be
 * overridden with an environment variable.
 *
 * Groq: gpt-oss-120b for both roles (strongest open model available on the
 * account). On the free tier each model has its own per-minute token bucket, so
 * COUNCIL_SPECIALIST_MODEL=openai/gpt-oss-20b spreads a review across two
 * buckets at some cost in depth.
 */
const DEFAULTS = {
  groq: { lead: "openai/gpt-oss-120b", specialist: "openai/gpt-oss-120b" },
  anthropic: { lead: "claude-opus-5-5", specialist: "claude-sonnet-5-5" },
} as const;

const d = DEFAULTS[providerName()];
export const LEAD_MODEL = process.env.COUNCIL_LEAD_MODEL ?? d.lead;

/**
 * Specialists draw from a pool, round-robin by specialist index. One model is the
 * normal case; a comma-separated list spreads the five reviewers across models,
 * which on Groq's free tier means across separate per-model rate-limit buckets.
 */
export const SPECIALIST_MODELS: string[] = (process.env.COUNCIL_SPECIALIST_MODELS ?? process.env.COUNCIL_SPECIALIST_MODEL ?? d.specialist)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
export const SPECIALIST_MODEL = SPECIALIST_MODELS.join(" + ");
export const SOLO_MODEL = process.env.COUNCIL_SOLO_MODEL ?? LEAD_MODEL;

export function specialistModel(index: number): string {
  return SPECIALIST_MODELS[index % SPECIALIST_MODELS.length];
}

/**
 * Reasoning effort per role. gpt-oss spends hidden reasoning tokens from the same
 * budget as the answer, and "high" can run to thousands of tokens on a long diff,
 * so the lead stays at medium on Groq; Claude's adaptive thinking handles high.
 */
export function leadEffort(quick: boolean): "low" | "medium" | "high" {
  if (quick) return "low";
  return providerName() === "groq" ? "medium" : "high";
}

export function agentMaxTokens(role: "specialist" | "lead"): number {
  const groq = providerName() === "groq";
  return role === "lead" ? (groq ? 12_000 : 8_000) : groq ? 8_000 : 4_000;
}

/**
 * How much annotated diff one review may carry. Groq's free tier allows 8k
 * tokens per minute per model, and every specialist re-sends the diff, so the
 * default there is deliberately small; raise it on the Developer plan.
 */
export function reviewMaxDiffChars(): number {
  const n = Number(process.env.REVIEW_MAX_DIFF_CHARS);
  if (Number.isFinite(n) && n > 1000) return Math.floor(n);
  return providerName() === "groq" ? 9_000 : 160_000;
}
