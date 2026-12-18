import type { z } from "zod";
import { AnthropicProvider } from "./anthropic";
import { GroqProvider } from "./groq";
import { addUsage, ConfigurationError, InputTooLargeError, type LlmProvider, type ProviderName, type ToolLoopOptions, type Usage } from "./types";

export * from "./types";
export { estimateCostUsd } from "./pricing";

/**
 * Provider selection: LLM_PROVIDER wins; otherwise whichever key is configured
 * (Groq first, since that is the deployed default).
 */
export function providerName(): ProviderName {
  const forced = process.env.LLM_PROVIDER;
  if (forced === "groq" || forced === "anthropic") return forced;
  if (process.env.GROQ_API_KEY) return "groq";
  if (process.env.ANTHROPIC_API_KEY) return "anthropic";
  return "groq";
}

let instance: LlmProvider | null = null;
export function getProvider(): LlmProvider {
  if (instance) return instance;
  instance = providerName() === "anthropic" ? new AnthropicProvider() : new GroqProvider();
  return instance;
}

/** How many agents may call the model at once; the Groq free tier is paced per minute, so keep it low there. */
export function maxConcurrency(): number {
  const n = Number(process.env.LLM_MAX_CONCURRENCY);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return providerName() === "groq" ? 2 : 5;
}

/** Errors that no retry or sibling agent can fix; the run should stop and say why. */
export function asFatalError(err: unknown): Error | null {
  if (err instanceof ConfigurationError || err instanceof InputTooLargeError) return err;
  return null;
}

export type StructuredWithToolsOptions<T> = Omit<ToolLoopOptions, "format"> & { schema: z.ZodType<T>; schemaName: string };

/**
 * The common agent shape: a tool loop whose final message must be a JSON object.
 * Providers that can constrain the final message do; otherwise the text is parsed,
 * and if it does not fit the schema a strict formatter call repairs it without
 * being allowed to add content.
 */
export async function runStructuredWithTools<T>(o: StructuredWithToolsOptions<T>): Promise<{ output: T; usage: Usage; turns: number; repaired: boolean }> {
  const provider = getProvider();
  const { schema, schemaName, ...loop } = o;
  const result = await provider.toolLoop({ ...loop, format: { schema, name: schemaName } });
  const direct = tryParse(result.text, schema);
  if (direct.success) return { output: direct.data, usage: result.usage, turns: result.turns, repaired: false };

  const fixed = await provider.structured({
    label: `${o.label} (formatter)`,
    model: o.model,
    effort: "low",
    system: { shared: "You convert notes into a JSON object that matches the required schema. Keep every item and detail from the notes; add nothing that is not in them.", role: "" },
    user: `Notes:\n\n${result.text.slice(0, 60_000)}`,
    schema,
    schemaName,
    maxTokens: o.maxTokens,
    signal: o.signal,
  });
  return { output: fixed.output, usage: addUsage(result.usage, fixed.usage), turns: result.turns + 1, repaired: true };
}

export function tryParse<T>(text: string, schema: z.ZodType<T>): { success: true; data: T } | { success: false; error: string } {
  const candidates = [text, stripFences(text), extractJsonObject(text)].filter((c): c is string => typeof c === "string" && c.length > 0);
  let lastError = "empty response";
  for (const candidate of candidates) {
    try {
      const result = schema.safeParse(JSON.parse(candidate));
      if (result.success) return { success: true, data: result.data };
      lastError = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { success: false, error: lastError };
}

function stripFences(text: string): string {
  return text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
}

function extractJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && end > start ? text.slice(start, end + 1) : null;
}
