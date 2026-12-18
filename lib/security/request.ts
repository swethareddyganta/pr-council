import { createHash, timingSafeEqual } from "node:crypto";

/** Best-effort client address: Vercel sets x-real-ip; otherwise the first forwarded hop. */
export function clientAddress(request: Request): string {
  const real = request.headers.get("x-real-ip");
  if (real) return real.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return "unknown";
}

/** Salted, truncated hash so logs can correlate a client without storing its address. */
export function clientHash(request: Request): string {
  const salt = process.env.LOG_SALT ?? "pr-council";
  return createHash("sha256").update(`${salt}:${clientAddress(request)}`).digest("hex").slice(0, 16);
}

/** Constant-time comparison for shared-secret bearer tokens. */
export function tokenMatches(presented: string | undefined, expected: string | undefined): boolean {
  if (!presented || !expected) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Error text that is safe to send to a client. Our own error types carry messages
 * written for users; anything else is replaced with a generic line and logged.
 */
export function publicErrorMessage(err: unknown, context: string): string {
  if (err instanceof Error) {
    if (SAFE_ERROR_NAMES.has(err.name)) return err.message;
    // Model-provider errors: keep the status, drop the body.
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number") {
      console.error(JSON.stringify({ event: "error", context, name: err.name, status, message: err.message }));
      if (status === 429) return "The model provider is rate limiting requests right now. Try again in a minute.";
      if (status === 529 || status >= 500) return "The model provider is temporarily unavailable. Try again shortly.";
      return `The model provider rejected the request (HTTP ${status}).`;
    }
    console.error(JSON.stringify({ event: "error", context, name: err.name, message: err.message, stack: err.stack }));
    return "The review hit an unexpected error. It has been logged.";
  }
  console.error(JSON.stringify({ event: "error", context, value: String(err) }));
  return "The review hit an unexpected error. It has been logged.";
}

const SAFE_ERROR_NAMES = new Set(["GitHubError", "ConfigurationError", "ReviewInputError", "InputTooLargeError", "RateLimitedError"]);

export class ReviewInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewInputError";
  }
}
