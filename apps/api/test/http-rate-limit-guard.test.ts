import { describe, expect, it } from "vitest";
import { guardRateLimit, kvRateLimitStore, type RateLimitKv } from "../src/http-rate-limit-guard";

function kv(): RateLimitKv {
  const m = new Map<string, string>();
  return {
    async get(k) {
      return m.get(k) ?? null;
    },
    async put(k, v) {
      m.set(k, v);
    },
  };
}
const o = { scope: "gh", subject: "r1", limit: 1, windowSeconds: 60, nowMs: 120_000 };

describe("http-rate-limit-guard", () => {
  it("flag off passes through", async () => {
    expect(await guardRateLimit({}, null, o)).toBeNull();
  });
  it("429 with retry-after past limit", async () => {
    const s = kvRateLimitStore(kv());
    const env = { KUMIRO_V14_RATE_LIMIT: "1" };
    expect(await guardRateLimit(env, s, o)).toBeNull();
    const r = await guardRateLimit(env, s, o);
    expect(r?.status).toBe(429);
    expect(r?.headers.get("retry-after")).toBe("60");
  });
  it("fails closed 503 when store missing or throws", async () => {
    const env = { KUMIRO_V14_RATE_LIMIT: "1" };
    expect((await guardRateLimit(env, null, o))?.status).toBe(503);
    const bad = {
      incr: async () => {
        throw new Error("x");
      },
    };
    expect((await guardRateLimit(env, bad, o))?.status).toBe(503);
  });
});
