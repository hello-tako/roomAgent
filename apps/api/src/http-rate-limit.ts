export type RateLimitStore = {
  incr(key: string, windowSeconds: number): Promise<number>;
};

export type RateLimitDecision =
  | { allowed: true; remaining: number }
  | { allowed: false; reason: "limit" | "store_error"; retryAfterSeconds: number };

export function rateLimitEnabled(env: unknown): boolean {
  return (env as { KUMIRO_V14_RATE_LIMIT?: unknown } | null)?.KUMIRO_V14_RATE_LIMIT === "1";
}

export function rateLimitKey(scope: string, subject: string, nowMs: number, windowSeconds: number) {
  const bucket = Math.floor(nowMs / 1000 / windowSeconds);
  return `rl:${scope}:${subject}:${bucket}`;
}

/** Fixed-window limiter. Fails closed: a store error denies the request. */
export async function checkRateLimit(
  store: RateLimitStore,
  opts: { scope: string; subject: string; limit: number; windowSeconds: number; nowMs: number },
): Promise<RateLimitDecision> {
  const { scope, subject, limit, windowSeconds, nowMs } = opts;
  const retryAfterSeconds = windowSeconds - (Math.floor(nowMs / 1000) % windowSeconds);
  if (!(limit > 0) || !(windowSeconds > 0)) {
    return { allowed: false, reason: "limit", retryAfterSeconds: 1 };
  }
  let count: number;
  try {
    count = await store.incr(rateLimitKey(scope, subject, nowMs, windowSeconds), windowSeconds);
  } catch {
    return { allowed: false, reason: "store_error", retryAfterSeconds };
  }
  if (!Number.isFinite(count) || count > limit) {
    return { allowed: false, reason: "limit", retryAfterSeconds };
  }
  return { allowed: true, remaining: limit - count };
}
