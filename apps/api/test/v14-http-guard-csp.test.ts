import { describe, expect, it } from "vitest";
import { buildSurfaceCsp, requestHostname, strictSurfaceSecurityHeaders } from "../src/http-guard";

describe("v14 http-guard requestHostname", () => {
  it("strips ports and handles ipv6 and empty input", () => {
    expect(requestHostname(undefined)).toBe("");
    expect(requestHostname("example.test:8787")).toBe("example.test");
    expect(requestHostname("example.test")).toBe("example.test");
    expect(requestHostname("[::1]:8787")).toBe("::1");
    expect(requestHostname("[]")).toBe("");
  });
});

describe("v14 http-guard surface CSP", () => {
  it("never allows unsafe inline scripts or framing on any surface", () => {
    for (const surface of ["landing", "console", "admin"] as const) {
      const csp = buildSurfaceCsp(surface);
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toMatch(/script-src 'self'(?: https:\/\/static\.cloudflareinsights\.com)?(;|$)/);
      expect(csp).not.toMatch(/script-src[^;]*unsafe/);
    }
  });
  it("only landing may load analytics", () => {
    expect(buildSurfaceCsp("landing")).toContain("cloudflareinsights.com");
    expect(buildSurfaceCsp("console")).not.toContain("cloudflareinsights");
    expect(buildSurfaceCsp("admin")).not.toContain("cloudflareinsights");
  });
  it("returns the full strict header set", () => {
    const h = strictSurfaceSecurityHeaders("admin");
    expect(h["x-frame-options"]).toBe("DENY");
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["referrer-policy"]).toBe("no-referrer");
    expect(h["content-security-policy"]).toBe(buildSurfaceCsp("admin"));
  });
});
