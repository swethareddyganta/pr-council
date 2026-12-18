import Groq from "groq-sdk";
import type { ChatCompletionCreateParamsNonStreaming } from "groq-sdk/resources/chat/completions";
import type { z } from "zod";
import { toStrictJsonSchema } from "./schema";
import {
  addUsage,
  ConfigurationError,
  emptyUsage,
  InputTooLargeError,
  RateLimitedError,
  type Effort,
  type LlmProvider,
  type LlmResult,
  type StructuredOptions,
  type SystemPrompt,
  type TextOptions,
  type ToolLoopOptions,
  type Usage,
} from "./types";

type Message = Groq.Chat.Completions.ChatCompletionMessageParam;
type Completion = Groq.Chat.Completions.ChatCompletion;
type CreateParams = ChatCompletionCreateParamsNonStreaming;

/** gpt-oss at "high" reasoning routinely spends the whole completion budget before answering; medium is the ceiling here. */
const REASONING: Record<Effort, "low" | "medium" | "high"> = { low: "low", medium: "medium", high: "medium" };

/** Per-model view of the account's rate limits, learned from response headers. */
type Bucket = { limitTokens: number; remainingTokens: number; tokensResetAt: number; remainingRequests: number; requestsResetAt: number };
const buckets = new Map<string, Bucket>();
/** Per-model caps on max_completion_tokens, learned from "output tokens per minute" rejections. */
const outputCaps = new Map<string, number>();

/**
 * Groq backend. The OpenAI-style API means tool loops are explicit here, and
 * structured outputs cannot share a request with tools, so JSON comes from a
 * separate strict-schema call. Rate limits are enforced per model per minute;
 * the request path paces itself from the headers and retries on 429.
 */
export class GroqProvider implements LlmProvider {
  readonly name = "groq" as const;
  private client: Groq | null = null;

  private get api(): Groq {
    if (this.client) return this.client;
    if (!process.env.GROQ_API_KEY) {
      throw new ConfigurationError("GROQ_API_KEY is not configured. Set it in the environment (or in Vercel project settings).");
    }
    this.client = new Groq({ maxRetries: 0 });
    return this.client;
  }

  async structured<T>(o: StructuredOptions<T>): Promise<{ output: T; usage: Usage }> {
    const messages: Message[] = [{ role: "system", content: systemText(o.system) }, { role: "user", content: o.user }];
    let completion: Completion;
    for (let attempt = 0; ; attempt++) {
      try {
        completion = await this.request(
          {
            model: o.model,
            messages,
            response_format: { type: "json_schema", json_schema: { name: o.schemaName, strict: true, schema: toStrictJsonSchema(o.schema) } },
            reasoning_effort: REASONING[o.effort],
            reasoning_format: "hidden",
            max_completion_tokens: o.maxTokens,
          },
          o.signal,
          o.label,
        );
        break;
      } catch (err) {
        // The model may try to call a tool it remembers from earlier context; there are none here.
        if (isToolUseFailure(err) && attempt < 2) {
          messages.push({ role: "user", content: "No tools are available in this step. Respond with the JSON object only." });
          continue;
        }
        throw err;
      }
    }
    if (completion.choices[0]?.finish_reason === "length") throw new Error(`${o.label}: structured output was cut off at ${o.maxTokens} tokens`);
    const text = completion.choices[0]?.message.content ?? "";
    const parsed = parseJson(text, o.schema);
    if (!parsed.success) throw new Error(`${o.label}: structured output did not match the schema (${parsed.error})`);
    return { output: parsed.data, usage: usageOf(completion) };
  }

  async toolLoop(o: ToolLoopOptions): Promise<LlmResult> {
    const messages: Message[] = [
      { role: "system", content: systemText(o.system) },
      { role: "user", content: o.user },
    ];
    const tools: Groq.Chat.Completions.ChatCompletionTool[] = o.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: toStrictJsonSchema(t.inputSchema) },
    }));
    if (o.search) tools.push({ type: "browser_search" });

    let usage = emptyUsage();
    let searches = 0;
    let nudges = 0;
    let budgetNoticeSent = false;
    let maxTokens = o.maxTokens;
    for (let turn = 1; turn <= o.maxTurns; turn++) {
      let completion: Completion;
      try {
        completion = await this.request(
          {
            model: o.model,
            messages,
            tools: tools.length ? tools : undefined,
            tool_choice: tools.length ? "auto" : undefined,
            reasoning_effort: REASONING[o.effort],
            reasoning_format: "hidden",
            max_completion_tokens: maxTokens,
          },
          o.signal,
          o.label,
        );
      } catch (err) {
        // gpt-oss sometimes invents a tool when none is offered, or emits a malformed
        // call; the API rejects the generation with tool_use_failed. Nudge and retry.
        if (isToolUseFailure(err) && nudges++ < 3) {
          const names = tools.map((t) => (t.type === "function" && t.function ? t.function.name : t.type === "browser_search" ? "the built-in web search" : t.type)).join(", ");
          messages.push({ role: "user", content: tools.length ? `That tool call was invalid. The only tools are: ${names}. Call them with their exact names and arguments, or give your final answer now.` : "No tools are available. Do not call any tool; give your final answer now." });
          continue;
        }
        throw err;
      }
      usage = addUsage(usage, usageOf(completion));
      const choice = completion.choices[0];
      const message = choice?.message;
      if (!message) throw new Error(`${o.label}: empty response`);
      if (choice.finish_reason === "length" && !(message.tool_calls?.length)) {
        // Hidden reasoning counts against the completion budget; give the final answer more room once.
        if (maxTokens < 24_000) {
          maxTokens = Math.min(24_000, maxTokens * 2);
          messages.push({ role: "user", content: "Your previous answer was cut off. Give the complete final answer, concisely." });
          continue;
        }
        throw new Error(`${o.label}: output exceeded ${maxTokens} tokens`);
      }

      // Built-in search activity, for the UI and for usage accounting.
      for (const executed of message.executed_tools ?? []) {
        if (!/search/.test(executed.type)) continue;
        searches++;
        usage = addUsage(usage, { web_search_requests: 1 });
        let query = "";
        try {
          query = String((JSON.parse(executed.arguments || "{}") as { query?: string }).query ?? "");
        } catch {
          /* arguments not JSON */
        }
        if (query) o.onSearch?.({ kind: "search", query });
        const results = (executed.search_results?.results ?? []).filter((r) => r.url).map((r) => ({ title: r.title ?? r.url ?? "", url: r.url ?? "" }));
        o.onSearch?.({ kind: "search_results", count: results.length, results: results.slice(0, 5) });
      }

      const calls = message.tool_calls ?? [];
      const note = (message.content ?? "").replace(CITATION_MARKERS, "").trim().slice(0, 240) || null;
      o.onTurn?.({ turn, toolCalls: calls.map((c) => c.function.name), note: calls.length ? note : null });

      if (calls.length === 0 || choice.finish_reason === "stop") {
        if (calls.length === 0) {
          const text = (message.content ?? "").replace(CITATION_MARKERS, "").trim();
          return { text, usage, turns: turn };
        }
      }

      messages.push({ role: "assistant", content: message.content ?? "", tool_calls: calls });
      for (const call of calls) {
        const tool = o.tools.find((t) => t.name === call.function.name);
        let result: string;
        if (!tool) {
          result = `Error: unknown tool ${call.function.name}`;
        } else {
          let input: unknown;
          try {
            input = JSON.parse(call.function.arguments || "{}");
          } catch {
            input = undefined;
          }
          const parsed = tool.inputSchema.safeParse(input);
          if (!parsed.success) {
            result = `Error: invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`;
          } else {
            o.onToolCall?.({ tool: tool.name, input: parsed.data });
            if (tool.name === "fetch_page" && typeof (parsed.data as { url?: string })?.url === "string") {
              o.onSearch?.({ kind: "fetch", url: (parsed.data as { url: string }).url });
            }
            try {
              result = await tool.run(parsed.data);
            } catch (err) {
              result = `Error: ${err instanceof Error ? err.message : String(err)}`;
            }
          }
        }
        messages.push({ role: "tool", tool_call_id: call.id, content: result });
      }
      if (o.search && searches >= o.search.maxSearches && !budgetNoticeSent) {
        // Removing the built-in tool makes the model improvise a function call instead;
        // telling it the budget is spent works, and keeps the tool list stable.
        budgetNoticeSent = true;
        messages.push({ role: "user", content: `Your search budget (${o.search.maxSearches}) is spent. Do not search again; use fetch_page if you still need exact wording, then give your final answer.` });
      }
    }
    // Out of turns: ask for the final answer without tools.
    messages.push({ role: "user", content: "Stop using tools now and give your final answer in the required format." });
    const completion = await this.request(
      { model: o.model, messages, reasoning_effort: REASONING[o.effort], reasoning_format: "hidden", max_completion_tokens: o.maxTokens },
      o.signal,
      o.label,
    );
    usage = addUsage(usage, usageOf(completion));
    return { text: (completion.choices[0]?.message.content ?? "").replace(CITATION_MARKERS, "").trim(), usage, turns: o.maxTurns + 1 };
  }

  async text(o: TextOptions): Promise<LlmResult> {
    const messages = [{ role: "system" as const, content: systemText(o.system) }, { role: "user" as const, content: o.user }];
    let maxTokens = o.maxTokens;
    let attempt = 0;
    let usage = emptyUsage();
    for (;;) {
      const params = { model: o.model, messages, reasoning_effort: REASONING[o.effort], reasoning_format: "hidden" as const, max_completion_tokens: maxTokens, stream: true as const };
      await this.pace(o.model, estimateTokens(params.messages, maxTokens), o.signal);
      try {
        const stream = await this.api.chat.completions.create(params, { signal: o.signal });
        let text = "";
        let finish: string | null = null;
        for await (const chunk of stream) {
          const choice = chunk.choices[0];
          const delta = choice?.delta?.content;
          if (delta) {
            text += delta;
            o.onText?.(delta);
          }
          if (choice?.finish_reason) finish = choice.finish_reason;
          const u = (chunk as { x_groq?: { usage?: Completion["usage"] } }).x_groq?.usage;
          if (u) usage = addUsage(usage, usageFromRaw(u));
        }
        text = text.trim();
        // Hidden reasoning shares the completion budget; an empty or cut-off answer gets one more try with more room.
        if ((finish === "length" || text.length === 0) && maxTokens < 24_000) {
          maxTokens = Math.min(24_000, maxTokens * 2);
          continue;
        }
        if (text.length === 0) throw new Error(`${o.label}: the model returned no text`);
        return { text, usage, turns: 1 };
      } catch (err) {
        if (await this.shouldRetry(err, ++attempt, o.model, o.signal, o.label)) continue;
        throw mapError(err);
      }
    }
  }

  /** One non-streaming request with pacing, retries and header bookkeeping. */
  private async request(params: CreateParams, signal: AbortSignal, label: string): Promise<Completion> {
    const estimate = estimateTokens(params.messages, params.max_completion_tokens ?? 1024);
    await this.pace(params.model, estimate, signal);
    let attempt = 0;
    for (;;) {
      const cap = outputCaps.get(params.model);
      const sendParams = cap && params.max_completion_tokens && params.max_completion_tokens > cap ? { ...params, max_completion_tokens: cap } : params;
      try {
        const { data, response } = await this.api.chat.completions.create(sendParams, { signal }).withResponse();
        remember(params.model, response.headers);
        return data;
      } catch (err) {
        if (await this.shouldRetry(err, ++attempt, params.model, signal, label)) continue;
        throw mapError(err);
      }
    }
  }

  private async pace(model: string, estimate: number, signal: AbortSignal): Promise<void> {
    const b = buckets.get(model);
    if (!b) return;
    if (b.limitTokens && estimate > b.limitTokens) {
      throw new InputTooLargeError(
        `This request needs about ${estimate.toLocaleString()} tokens but the account allows ${b.limitTokens.toLocaleString()} tokens per minute for ${model}. Shorten the input or raise the limit (Groq Developer plan).`,
      );
    }
    const now = Date.now();
    if (b.remainingTokens < estimate && b.tokensResetAt > now) {
      await waitForLimit(Math.min(b.tokensResetAt - now + 200, 65_000), signal, model);
    } else if (b.remainingRequests <= 0 && b.requestsResetAt > now) {
      await waitForLimit(Math.min(b.requestsResetAt - now + 200, 65_000), signal, model);
    }
  }

  private async shouldRetry(err: unknown, attempt: number, model: string, signal: AbortSignal, label: string): Promise<boolean> {
    if (signal.aborted) return false;
    if (err instanceof Groq.RateLimitError) {
      const detail = err.error as { message?: string; error?: { message?: string } } | undefined;
      const message = String(detail?.message ?? detail?.error?.message ?? err.message);
      // "output tokens per minute ... Limit N": the plan caps completion size for this model. Learn the cap and retry smaller.
      const otpm = /output tokens per minute[^]*?Limit (\d+)/i.exec(message);
      if (otpm) {
        const cap = Math.max(256, Number(otpm[1]) - 64);
        const previous = outputCaps.get(model);
        if (previous !== undefined && previous <= cap) throw new InputTooLargeError(`${label}: ${message}`);
        outputCaps.set(model, cap);
        return attempt <= 3;
      }
      if (/too large/i.test(message)) throw new InputTooLargeError(`${label}: ${message}`);
      if (attempt > 6) return false;
      const retryAfter = Number(err.headers?.get("retry-after"));
      const resetTokens = parseDuration(err.headers?.get("x-ratelimit-reset-tokens"));
      const resetRequests = parseDuration(err.headers?.get("x-ratelimit-reset-requests"));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : (resetTokens ?? resetRequests ?? 5_000);
      if (err.headers) remember(model, err.headers);
      await waitForLimit(Math.min(wait + 300, 90_000), signal, model);
      return true;
    }
    if (err instanceof Groq.APIConnectionError || (err instanceof Groq.APIError && typeof err.status === "number" && err.status >= 500)) {
      if (attempt > 2) return false;
      await sleep(1_500 * attempt, signal);
      return true;
    }
    // The model produced output the provider could not parse (seen with built-in tools); a re-roll usually fixes it.
    if (isGenerationGlitch(err)) {
      if (attempt > 2) return false;
      await sleep(1_000, signal);
      return true;
    }
    return false;
  }
}

const CITATION_MARKERS = /【[^】]*】/g;

function isGenerationGlitch(err: unknown): boolean {
  if (!(err instanceof Groq.APIError) || err.status !== 400) return false;
  const detail = err.error as { code?: string; error?: { code?: string } } | undefined;
  const code = detail?.code ?? detail?.error?.code;
  return code === "output_parse_failed" || /output_parse_failed/.test(err.message);
}

function isToolUseFailure(err: unknown): boolean {
  if (!(err instanceof Groq.APIError) || err.status !== 400) return false;
  // groq-sdk exposes the response's `error` object directly on `err.error`.
  const detail = err.error as { code?: string; error?: { code?: string } } | undefined;
  const code = detail?.code ?? detail?.error?.code;
  return code === "tool_use_failed" || /tool_use_failed|called a tool|not in request\.tools/i.test(err.message);
}

function systemText(system: SystemPrompt): string {
  return system.role ? `${system.shared}\n\n${system.role}` : system.shared;
}

function usageOf(c: Completion): Usage {
  return usageFromRaw(c.usage);
}

function usageFromRaw(u: Completion["usage"] | undefined): Usage {
  if (!u) return emptyUsage();
  const details = (u as { prompt_tokens_details?: { cached_tokens?: number } }).prompt_tokens_details;
  const cached = details?.cached_tokens ?? 0;
  return {
    input_tokens: Math.max(0, (u.prompt_tokens ?? 0) - cached),
    output_tokens: u.completion_tokens ?? 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
    web_search_requests: 0,
  };
}

/** Rough prompt size for pacing. Output is not counted: Groq's limits are charged on tokens actually generated. */
function estimateTokens(messages: readonly Message[], maxOut: number): number {
  const chars = messages.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length), 0);
  return Math.ceil(chars / 3.6) + Math.min(1_500, Math.ceil(maxOut * 0.25));
}

function remember(model: string, headers: Headers): void {
  const limit = Number(headers.get("x-ratelimit-limit-tokens"));
  const remainingTokens = Number(headers.get("x-ratelimit-remaining-tokens"));
  const remainingRequests = Number(headers.get("x-ratelimit-remaining-requests"));
  const now = Date.now();
  buckets.set(model, {
    limitTokens: Number.isFinite(limit) ? limit : 0,
    remainingTokens: Number.isFinite(remainingTokens) ? remainingTokens : Infinity,
    tokensResetAt: now + (parseDuration(headers.get("x-ratelimit-reset-tokens")) ?? 0),
    remainingRequests: Number.isFinite(remainingRequests) ? remainingRequests : Infinity,
    requestsResetAt: now + (parseDuration(headers.get("x-ratelimit-reset-requests")) ?? 0),
  });
}

/** Parses Groq's reset strings: "14m24s", "735ms", "2.37s", "1h2m". */
export function parseDuration(value: string | null | undefined): number | null {
  if (!value) return null;
  let ms = 0;
  let matched = false;
  for (const [, num, unit] of value.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    matched = true;
    const n = Number(num);
    ms += unit === "h" ? n * 3_600_000 : unit === "m" ? n * 60_000 : unit === "s" ? n * 1000 : n;
  }
  return matched ? Math.round(ms) : null;
}

function parseJson<T>(text: string, schema: z.ZodType<T>): { success: true; data: T } | { success: false; error: string } {
  try {
    const result = schema.safeParse(JSON.parse(text));
    if (result.success) return { success: true, data: result.data };
    return { success: false, error: result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function mapError(err: unknown): Error {
  if (err instanceof Groq.AuthenticationError) return new ConfigurationError("The Groq API key was rejected. Check GROQ_API_KEY.", { cause: err });
  if (err instanceof Groq.PermissionDeniedError) return new ConfigurationError("The Groq API key does not have access to the configured model.", { cause: err });
  if (err instanceof Groq.NotFoundError) return new ConfigurationError(`A configured Groq model was not found: ${err.message}`, { cause: err });
  if (err instanceof Groq.APIError && err.status === 413) return new InputTooLargeError(`The request is too large for the account's limits: ${err.message}`);
  return err instanceof Error ? err : new Error(String(err));
}

/** A rate-limit wait that ends because the step ran out of time is reported as such, not as "aborted". */
async function waitForLimit(ms: number, signal: AbortSignal, model: string): Promise<void> {
  try {
    await sleep(ms, signal);
  } catch {
    throw new RateLimitedError(
      `The provider's rate limit for ${model} left no time for this step (waited ${Math.round(ms / 1000)}s). Try again in a minute or two, or raise the account's limits (Groq Developer plan).`,
    );
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
}
