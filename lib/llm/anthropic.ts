import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat, betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import {
  addUsage,
  ConfigurationError,
  emptyUsage,
  type Effort,
  type LlmProvider,
  type LlmResult,
  type StructuredOptions,
  type SystemPrompt,
  type TextOptions,
  type ToolLoopOptions,
  type Usage,
} from "./types";

/**
 * Anthropic backend. The SDK tool runner drives tool loops; structured outputs
 * can constrain the final message even when tools are in play; web search and
 * fetch are server-side tools, surfaced as stream events.
 */
export class AnthropicProvider implements LlmProvider {
  readonly name = "anthropic" as const;
  private client: Anthropic | null = null;

  private get api(): Anthropic {
    if (this.client) return this.client;
    try {
      this.client = new Anthropic();
      return this.client;
    } catch (err) {
      throw new ConfigurationError("ANTHROPIC_API_KEY is not configured. Set it in the environment (or in Vercel project settings).", { cause: err });
    }
  }

  async structured<T>(o: StructuredOptions<T>): Promise<{ output: T; usage: Usage }> {
    try {
      const message = await this.api.beta.messages.parse(
        {
          model: o.model,
          max_tokens: o.maxTokens,
          system: systemBlocks(o.system),
          messages: [{ role: "user", content: o.user }],
          thinking: { type: "adaptive" },
          output_config: { effort: o.effort, format: betaZodOutputFormat(o.schema) },
        },
        { signal: o.signal },
      );
      if (message.stop_reason === "refusal") throw new Error(`${o.label}: the model declined this request`);
      if (!message.parsed_output) throw new Error(`${o.label}: structured output did not parse`);
      return { output: message.parsed_output, usage: usageOf(message.usage) };
    } catch (err) {
      throw mapError(err);
    }
  }

  async toolLoop(o: ToolLoopOptions): Promise<LlmResult> {
    const tools: Array<ReturnType<typeof betaZodTool> | { type: string; name: string; max_uses: number; max_content_tokens?: number }> = o.tools.map((tool) => {
      return betaZodTool({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        run: async (input) => {
          o.onToolCall?.({ tool: tool.name, input });
          if (tool.name === "fetch_page" && typeof (input as { url?: string })?.url === "string") o.onSearch?.({ kind: "fetch", url: (input as { url: string }).url });
          try {
            return await tool.run(input);
          } catch (err) {
            return `Error: ${err instanceof Error ? err.message : String(err)}`;
          }
        },
      });
    });
    if (o.search) {
      tools.push({ type: "web_search_20260209", name: "web_search", max_uses: o.search.maxSearches });
      tools.push({ type: "web_fetch_20260209", name: "web_fetch", max_uses: o.search.maxFetches, max_content_tokens: 25_000 });
    }

    try {
      const runner = this.api.beta.messages.toolRunner(
        {
          model: o.model,
          max_tokens: o.maxTokens,
          system: systemBlocks(o.system),
          messages: [{ role: "user", content: o.user }],
          tools: tools as Parameters<Anthropic["beta"]["messages"]["toolRunner"]>[0]["tools"],
          thinking: { type: "adaptive" },
          output_config: { effort: o.effort, ...(o.format ? { format: betaZodOutputFormat(o.format.schema) } : {}) },
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          max_iterations: o.maxTurns,
          stream: true,
          thread: false,
        },
        { signal: o.signal },
      );

      let usage = emptyUsage();
      let last: Anthropic.Beta.BetaMessage | null = null;
      let turns = 0;
      for await (const messageStream of runner) {
        turns++;
        let pending: { index: number; name: string; json: string } | null = null;
        for await (const event of messageStream) {
          if (event.type === "content_block_start") {
            const block = event.content_block;
            if (block.type === "server_tool_use") pending = { index: event.index, name: block.name, json: "" };
            else if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
              usage = addUsage(usage, { web_search_requests: 1 });
              const results = block.content.filter((r) => r.type === "web_search_result").map((r) => ({ title: r.title, url: r.url }));
              o.onSearch?.({ kind: "search_results", count: results.length, results: results.slice(0, 5) });
            }
          } else if (event.type === "content_block_delta" && pending && event.index === pending.index && event.delta.type === "input_json_delta") {
            pending.json += event.delta.partial_json;
          } else if (event.type === "content_block_stop" && pending && event.index === pending.index) {
            try {
              const input = JSON.parse(pending.json || "{}") as { query?: string; url?: string };
              if (pending.name === "web_search" && input.query) o.onSearch?.({ kind: "search", query: input.query });
              if (pending.name === "web_fetch" && input.url) o.onSearch?.({ kind: "fetch", url: input.url });
            } catch {
              /* partial */
            }
            pending = null;
          }
        }
        const message = await messageStream.finalMessage();
        usage = addUsage(usage, usageOf(message.usage));
        last = message;
        const toolCalls = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use").map((b) => b.name);
        const note = toolCalls.length
          ? message.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text.trim()).filter(Boolean).join(" ").slice(0, 240) || null
          : null;
        o.onTurn?.({ turn: turns, toolCalls, note });
        if (message.stop_reason === "refusal") break;
      }
      if (!last) throw new Error(`${o.label}: the model returned no response`);
      if (last.stop_reason === "refusal") throw new Error(`${o.label}: the model declined this request`);
      if (last.stop_reason === "max_tokens") throw new Error(`${o.label}: output exceeded ${o.maxTokens} tokens`);
      const text = last.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("\n").trim();
      return { text, usage, turns };
    } catch (err) {
      throw mapError(err);
    }
  }

  async text(o: TextOptions): Promise<LlmResult> {
    try {
      const stream = this.api.beta.messages.stream(
        {
          model: o.model,
          max_tokens: o.maxTokens,
          system: systemBlocks(o.system),
          messages: [{ role: "user", content: o.user }],
          thinking: { type: "adaptive" },
          output_config: { effort: o.effort },
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { signal: o.signal },
      );
      stream.on("text", (delta) => o.onText?.(delta));
      const message = await stream.finalMessage();
      if (message.stop_reason === "refusal") throw new Error(`${o.label}: the model declined this request`);
      const text = message.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("").trim();
      return { text, usage: usageOf(message.usage), turns: 1 };
    } catch (err) {
      throw mapError(err);
    }
  }
}

function systemBlocks(system: SystemPrompt): Anthropic.Beta.BetaTextBlockParam[] {
  const blocks: Anthropic.Beta.BetaTextBlockParam[] = [{ type: "text", text: system.shared, cache_control: { type: "ephemeral" } }];
  if (system.role) blocks.push({ type: "text", text: system.role });
  return blocks;
}

function usageOf(u: Anthropic.Beta.BetaUsage | null | undefined): Usage {
  if (!u) return emptyUsage();
  return {
    input_tokens: u.input_tokens ?? 0,
    output_tokens: u.output_tokens ?? 0,
    cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
    web_search_requests: u.server_tool_use?.web_search_requests ?? 0,
  };
}

function mapError(err: unknown): Error {
  if (err instanceof ConfigurationError) return err;
  if (err instanceof Anthropic.AuthenticationError) return new ConfigurationError("The Anthropic API key was rejected. Check ANTHROPIC_API_KEY.", { cause: err });
  if (err instanceof Anthropic.PermissionDeniedError) return new ConfigurationError("The Anthropic API key does not have access to the configured models.", { cause: err });
  if (err instanceof Anthropic.NotFoundError) return new ConfigurationError(`A configured model was not found: ${err.message}`, { cause: err });
  if (err instanceof Error && !(err instanceof Anthropic.APIError) && /authentication method/i.test(err.message)) {
    return new ConfigurationError("ANTHROPIC_API_KEY is not configured. Set it in the environment (or in Vercel project settings).", { cause: err });
  }
  return err instanceof Error ? err : new Error(String(err));
}

export type { Effort };
