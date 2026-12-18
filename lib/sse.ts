/**
 * Server-Sent Events helper for long-running agent runs on Vercel.
 *
 * The run function receives an `emit` callback; every call becomes one SSE event.
 * A heartbeat comment is written every 10s so proxies don't close an idle connection
 * while agents are thinking, and the client's abort signal cancels the run.
 */

export type Emit = (event: string, data: unknown) => void;

type RunFn = (emit: Emit, signal: AbortSignal) => Promise<void>;

export function sseResponse(request: Request, run: RunFn): Response {
  const encoder = new TextEncoder();
  const controller = new AbortController();
  request.signal.addEventListener("abort", () => controller.abort(), { once: true });

  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      let closed = false;
      const write = (chunk: string) => {
        if (closed) return;
        try {
          ctrl.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const emit: Emit = (event, data) => {
        write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const heartbeat = setInterval(() => write(`: ping ${Date.now()}\n\n`), 10_000);

      const finish = () => {
        clearInterval(heartbeat);
        if (!closed) {
          closed = true;
          try {
            ctrl.close();
          } catch {
            /* already closed */
          }
        }
      };

      run(emit, controller.signal)
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          emit("error", { message });
        })
        .finally(finish);
    },
    cancel() {
      controller.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

/**
 * Client-side parser for the SSE stream above (works with fetch + ReadableStream,
 * which EventSource can't do for POST requests).
 */
export async function* readSse(
  response: Response,
): AsyncGenerator<{ event: string; data: unknown }> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (frame.startsWith(":")) continue;
      let event = "message";
      let data = "";
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (!data) continue;
      try {
        yield { event, data: JSON.parse(data) };
      } catch {
        yield { event, data };
      }
    }
  }
}
