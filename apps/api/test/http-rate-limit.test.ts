import { describe, expect, it } from "vitest";
import { checkRateLimit, rateLimitEnabled, type RateLimitStore } from "../src/http-rate-limit";

function memStore(): RateLimitStore {
  const m = new Map<string, number>();
  return {
    async incr(k) {
      const n = (m.get(k) ?? 0) + 1;
      m.set(k, n);
      return n;
    },
  };
}
const base = { scope: "gh", subject: "a", limit: 2, windowSeconds: 60, nowMs: 120_000 };

describe("http-rate-limit", () => {
  it("flag is off unless exactly 1", () => {
    expect(rateLimitEnabled({})).toBe(false);
    expect(rateLimitEnabled({ KUMIRO_V14_RATE_LIMIT: "true" })).toBe(false);
    expect(rateLimitEnabled({ KUMIRO_V14_RATE_LIMIT: "1" })).toBe(true);
  });
  it("allows up to limit then denies", async () => {
    const s = memStore();
    expect((await checkRateLimit(s, base)).allowed).toBe(true);
    expect(await checkRateLimit(s, base)).toEqual({ allowed: true, remaining: 0 });
    const d = await checkRateLimit(s, base);
    expect(d).toEqual({ allowed: false, reason: "limit", retryAfterSeconds: 60 });
  });
  it("new window resets", async () => {
    const s = memStore();
    for (let i = 0; i < 3; i++) await checkRateLimit(s, base);
    expect((await checkRateLimit(s, { ...base, nowMs: 181_000 })).allowed).toBe(true);
  });
  it("fails closed on store error", async () => {
    const s: RateLimitStore = {
      incr: async () => {
        throw new Error("down");
      },
    };
    const d = await checkRateLimit(s, base);
    expect(d).toMatchObject({ allowed: false, reason: "store_error" });
  });
  it("fails closed on NaN count and bad config", async () => {
    const s: RateLimitStore = { incr: async () => NaN };
    expect((await checkRateLimit(s, base)).allowed).toBe(false);
    expect((await checkRateLimit(memStore(), { ...base, limit: 0 })).allowed).toBe(false);
  });
});
