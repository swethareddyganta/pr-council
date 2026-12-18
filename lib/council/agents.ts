import type { z } from "zod";
import { runStructuredWithTools, type AnyFunctionTool, type Effort, type SystemPrompt, type Usage } from "@/lib/llm";

export { asFatalError } from "@/lib/llm";
export type { Effort };

export type AgentRunOptions<T> = {
  label: string;
  model: string;
  effort: Effort;
  system: SystemPrompt;
  user: string;
  tools: AnyFunctionTool[];
  schema: z.ZodType<T>;
  schemaName: string;
  maxTurns: number;
  maxTokens: number;
  signal: AbortSignal;
  onTurn?: (info: { turn: number; toolCalls: string[]; note: string | null }) => void;
};

export type AgentRunResult<T> = { output: T; usage: Usage; turns: number; repaired: boolean };

/** One council agent: a tool loop over the repository that ends in a structured report. */
export function runStructuredAgent<T>(opts: AgentRunOptions<T>): Promise<AgentRunResult<T>> {
  return runStructuredWithTools(opts);
}
