/**
 * Abuse controls for endpoints that spend model tokens.
 *
 * Two limits: a per-client sliding window (runs per period) and a per-instance cap
 * on concurrent runs. State is in memory, so on serverless it is per instance; that
 * still bounds a single abusive client to a few runs per instance per window, and
 * it is honest about being a first line of defence rather than a billing guarantee.
 * Put a stricter limit in front (Vercel WAF, a token on the MCP route) for public use.
 */

const WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS ?? 10 * 60 * 1000);
const MAX_PER_WINDOW = Number(process.env.RATE_LIMIT_RUNS_PER_WINDOW ?? 4);
const MAX_CONCURRENT = Number(process.env.RATE_LIMIT_CONCURRENT_RUNS ?? 3);

const windows = new Map<string, number[]>();
let inFlight = 0;

export type RateDecision = { ok: true; release: () => void } | { ok: false; retryAfterSec: number; reason: string };

export function acquireRunSlot(clientKey: string): RateDecision {
  const now = Date.now();
  const recent = (windows.get(clientKey) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_PER_WINDOW) {
    const retryAfterSec = Math.max(1, Math.ceil((recent[0] + WINDOW_MS - now) / 1000));
    windows.set(clientKey, recent);
    return {
      ok: false,
      retryAfterSec,
      reason: `Limit of ${MAX_PER_WINDOW} reviews per ${Math.round(WINDOW_MS / 60000)} minutes reached. Try again in ${retryAfterSec}s.`,
    };
  }
  if (inFlight >= MAX_CONCURRENT) {
    return { ok: false, retryAfterSec: 30, reason: "The council is busy with other reviews. Try again in about a minute." };
  }
  recent.push(now);
  windows.set(clientKey, recent);
  inFlight++;
  let released = false;
  // Opportunistic cleanup so the map does not grow without bound.
  if (windows.size > 5000) {
    for (const [key, times] of windows) {
      if (times.every((t) => now - t >= WINDOW_MS)) windows.delete(key);
    }
  }
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      inFlight = Math.max(0, inFlight - 1);
    },
  };
}
