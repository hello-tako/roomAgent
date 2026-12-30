import {
  checkRateLimit,
  rateLimitEnabled,
  type RateLimitDecision,
  type RateLimitStore,
} from "./http-rate-limit";

/** Minimal KV surface (Cloudflare KVNamespace subset). */
export interface RateLimitKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

/** Best-effort counter on KV. Not atomic; adequate as a coarse abuse brake. */
export function kvRateLimitStore(kv: RateLimitKv): RateLimitStore {
  return {
    async incr(key, windowSeconds) {
      const cur = Number((await kv.get(key)) ?? "0");
      const next = (Number.isFinite(cur) ? cur : 0) + 1;
      await kv.put(key, String(next), { expirationTtl: Math.max(60, windowSeconds * 2) });
      return next;
    },
  };
}

export function rateLimitResponse(decision: Extract<RateLimitDecision, { allowed: false }>) {
  const status = decision.reason === "store_error" ? 503 : 429;
  return new Response(
    JSON.stringify({
      error: decision.reason === "store_error" ? "rate_limit_unavailable" : "rate_limited",
    }),
    {
      status,
      headers: {
        "content-type": "application/json",
        "retry-after": String(Math.max(1, decision.retryAfterSeconds)),
      },
    },
  );
}

/** Returns a denial Response, or null to continue. Flag off => always null. */
export async function guardRateLimit(
  env: unknown,
  store: RateLimitStore | null,
  opts: { scope: string; subject: string; limit: number; windowSeconds: number; nowMs: number },
): Promise<Response | null> {
  if (!rateLimitEnabled(env)) return null;
  if (!store)
    return rateLimitResponse({
      allowed: false,
      reason: "store_error",
      retryAfterSeconds: opts.windowSeconds,
    });
  const d = await checkRateLimit(store, opts);
  return d.allowed ? null : rateLimitResponse(d);
}
