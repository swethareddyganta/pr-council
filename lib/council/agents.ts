import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import { addUsage, emptyUsage, type Usage } from "./models";
import type { createRepoTools } from "./tools";

let client: Anthropic | null = null;

/** Lazily constructs the client so a missing key fails the request, not the import. */
export function getClient(): Anthropic {
  if (client) return client;
  try {
    client = new Anthropic();
    return client;
  } catch (err) {
    throw new Error(
      "Anthropic API key is not configured. Set ANTHROPIC_API_KEY in the environment (or in Vercel project settings).",
      { cause: err },
    );
  }
}

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** Thrown for problems that will fail every agent the same way (credentials, permissions). */
export class ConfigurationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConfigurationError";
  }
}

/** Maps SDK failures that no retry or other agent can fix onto a ConfigurationError. */
export function asConfigurationError(err: unknown): ConfigurationError | null {
  if (err instanceof ConfigurationError) return err;
  if (err instanceof Anthropic.AuthenticationError) {
    return new ConfigurationError("The Anthropic API key was rejected. Check ANTHROPIC_API_KEY.", { cause: err });
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return new ConfigurationError("The Anthropic API key does not have access to the configured models.", { cause: err });
  }
  if (err instanceof Anthropic.NotFoundError) {
    return new ConfigurationError(`A configured model was not found: ${err.message}`, { cause: err });
  }
  // The SDK raises a plain error (not an APIError) when it cannot find any credential source.
  if (err instanceof Error && !(err instanceof Anthropic.APIError) && /authentication method/i.test(err.message)) {
    return new ConfigurationError(
      "Anthropic API key is not configured. Set ANTHROPIC_API_KEY in the environment (or in Vercel project settings).",
      { cause: err },
    );
  }
  return null;
}

export type AgentRunOptions<T> = {
  label: string;
  model: string;
  effort: Effort;
  /** Ordered system blocks: the shared (cached) context first, then the role brief. */
  system: Anthropic.Beta.BetaTextBlockParam[];
  user: string;
  tools: ReturnType<typeof createRepoTools>;
  schema: z.ZodType<T>;
  maxIterations: number;
  maxTokens: number;
  signal: AbortSignal;
  onTurn?: (info: { turn: number; toolCalls: string[]; note: string | null }) => void;
};

export type AgentRunResult<T> = {
  output: T;
  usage: Usage;
  turns: number;
  /** True when the final text did not parse and a formatter pass was needed. */
  repaired: boolean;
};

/**
 * Runs one agent to completion with the SDK tool runner and returns its structured
 * output. Structured outputs (`output_config.format`) shape the final message; a
 * cheap formatter pass repairs the rare case where tool use ends with prose instead.
 */
export async function runStructuredAgent<T>(opts: AgentRunOptions<T>): Promise<AgentRunResult<T>> {
  const anthropic = getClient();
  const format = betaZodOutputFormat(opts.schema);

  const runner = anthropic.beta.messages.toolRunner(
    {
      model: opts.model,
      max_tokens: opts.maxTokens,
      system: opts.system,
      messages: [{ role: "user", content: opts.user }],
      tools: opts.tools,
      thinking: { type: "adaptive" },
      output_config: { effort: opts.effort, format },
      // Server-side refusal fallback: a safety decline re-runs on a fallback model
      // inside the same call instead of ending the review.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      max_iterations: opts.maxIterations,
      thread: false,
    },
    { signal: opts.signal },
  );

  let usage = emptyUsage();
  let last: Anthropic.Beta.BetaMessage | null = null;
  let turns = 0;

  for await (const message of runner) {
    turns++;
    usage = addUsage(usage, message.usage);
    last = message;
    const toolCalls = message.content
      .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use")
      .map((b) => b.name);
    const note =
      toolCalls.length > 0
        ? message.content
            .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
            .map((b) => b.text.trim())
            .filter(Boolean)
            .join(" ")
            .slice(0, 240) || null
        : null;
    opts.onTurn?.({ turn: turns, toolCalls, note });
    if (message.stop_reason === "refusal") break;
  }

  if (!last) throw new Error(`${opts.label}: the model returned no response`);
  if (last.stop_reason === "refusal") {
    const why = last.stop_details?.type === "refusal" ? last.stop_details.explanation : null;
    throw new Error(`${opts.label}: the model declined to review this content${why ? ` (${why})` : ""}`);
  }
  if (last.stop_reason === "max_tokens") {
    throw new Error(`${opts.label}: output exceeded ${opts.maxTokens} tokens; the change may be too large for one pass`);
  }

  const text = last.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();

  const direct = tryParse(text, opts.schema);
  if (direct.success) {
    return { output: direct.data, usage, turns, repaired: false };
  }

  // Formatter pass: same schema, no tools, so the only job is to produce valid JSON.
  const fixed = await anthropic.beta.messages.parse(
    {
      model: opts.model,
      max_tokens: opts.maxTokens,
      messages: [
        {
          role: "user",
          content: `Convert these review notes into the required JSON object. Keep every finding and detail; do not add new findings.\n\n${text}`,
        },
      ],
      output_config: { format, effort: "low" },
    },
    { signal: opts.signal },
  );
  usage = addUsage(usage, fixed.usage);
  if (!fixed.parsed_output) {
    throw new Error(`${opts.label}: could not produce structured output (${direct.error})`);
  }
  return { output: fixed.parsed_output, usage, turns: turns + 1, repaired: true };
}

function tryParse<T>(
  text: string,
  schema: z.ZodType<T>,
): { success: true; data: T } | { success: false; error: string } {
  const candidates = [text, stripFences(text), extractJsonObject(text)].filter(
    (c): c is string => typeof c === "string" && c.length > 0,
  );
  let lastError = "empty response";
  for (const candidate of candidates) {
    try {
      const value: unknown = JSON.parse(candidate);
      const result = schema.safeParse(value);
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
