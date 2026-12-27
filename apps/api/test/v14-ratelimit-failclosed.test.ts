import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { rateLimitedByIp } from "../src/index";

describe("v14 rateLimitedByIp fail-closed", () => {
  it("shares one bucket when a deployed request lacks cf-connecting-ip", async () => {
    const prefix = `v14fc${Date.now()}`;
    let limited = false;
    for (let n = 0; n < 4; n++) {
      limited = await rateLimitedByIp(env.DB, undefined, prefix, 2, true);
    }
    expect(limited).toBe(true);
  });
  it("stays open without an IP only in local/test environments", async () => {
    for (let n = 0; n < 4; n++) {
      expect(await rateLimitedByIp(env.DB, undefined, "v14fc-local", 2, false)).toBe(false);
    }
  });
});
