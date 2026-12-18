import type { z } from "zod";

/**
 * Provider-agnostic agent primitives. Orchestrators only ever see these types;
 * `groq.ts` and `anthropic.ts` implement them for their SDKs.
 */

export type ProviderName = "groq" | "anthropic";

export type Effort = "low" | "medium" | "high";

export type Usage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  web_search_requests: number;
};

/** A client-side tool: the model calls it, we run it, the result goes back as text. */
export type FunctionTool<T = unknown> = {
  name: string;
  description: string;
  inputSchema: z.ZodType<T>;
  run: (input: T) => Promise<string>;
};

/** A tool list holds tools with different input types; `any` is the honest element type here. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyFunctionTool = FunctionTool<any>;

export type ToolActivity = { tool: string; input: unknown };

/** Built-in search activity (Groq browser_search / Anthropic web_search) surfaced to the UI. */
export type SearchActivity =
  | { kind: "search"; query: string }
  | { kind: "search_results"; count: number; results: { title: string; url: string }[] }
  | { kind: "fetch"; url: string };

/** The system prompt is split so the shared half can be cached across agents. */
export type SystemPrompt = { shared: string; role: string };

export type StructuredOptions<T> = {
  label: string;
  model: string;
  effort: Effort;
  system: SystemPrompt;
  user: string;
  schema: z.ZodType<T>;
  schemaName: string;
  maxTokens: number;
  signal: AbortSignal;
};

export type ToolLoopOptions = {
  label: string;
  model: string;
  effort: Effort;
  system: SystemPrompt;
  user: string;
  tools: AnyFunctionTool[];
  /** Enable the provider's built-in web search (and fetch, where the provider has one). */
  search?: { maxSearches: number; maxFetches: number };
  /** If the provider can constrain the final message to a schema, do so; Groq cannot combine it with tools. */
  format?: { schema: z.ZodType<unknown>; name: string };
  maxTurns: number;
  maxTokens: number;
  signal: AbortSignal;
  onToolCall?: (activity: ToolActivity) => void;
  onSearch?: (activity: SearchActivity) => void;
  onTurn?: (info: { turn: number; toolCalls: string[]; note: string | null }) => void;
};

export type TextOptions = {
  label: string;
  model: string;
  effort: Effort;
  system: SystemPrompt;
  user: string;
  maxTokens: number;
  signal: AbortSignal;
  onText?: (delta: string) => void;
};

export type LlmResult = { text: string; usage: Usage; turns: number };

export interface LlmProvider {
  readonly name: ProviderName;
  structured<T>(options: StructuredOptions<T>): Promise<{ output: T; usage: Usage }>;
  toolLoop(options: ToolLoopOptions): Promise<LlmResult>;
  text(options: TextOptions): Promise<LlmResult>;
}

/** Problems that will fail every agent the same way (credentials, missing models). */
export class ConfigurationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConfigurationError";
  }
}

/** The request cannot fit the account's per-minute token limit, so waiting would not help. */
export class InputTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputTooLargeError";
  }
}

/** The provider's rate limit kept us waiting until the step's time budget ran out. */
export class RateLimitedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitedError";
  }
}

export const emptyUsage = (): Usage => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  web_search_requests: 0,
});

export function addUsage(total: Usage, part: Partial<Usage> | null | undefined): Usage {
  if (!part) return total;
  return {
    input_tokens: total.input_tokens + (part.input_tokens ?? 0),
    output_tokens: total.output_tokens + (part.output_tokens ?? 0),
    cache_read_input_tokens: total.cache_read_input_tokens + (part.cache_read_input_tokens ?? 0),
    cache_creation_input_tokens: total.cache_creation_input_tokens + (part.cache_creation_input_tokens ?? 0),
    web_search_requests: total.web_search_requests + (part.web_search_requests ?? 0),
  };
}
