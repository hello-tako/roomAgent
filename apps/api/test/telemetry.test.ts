import { describe, expect, it } from "vitest";
import { redactSecrets } from "@ai-company/domain";
import { correlationIdFrom, sanitizeTelemetryPath, tenantIdFromPath } from "../src/telemetry";

describe("request telemetry boundaries", () => {
  it("accepts a bounded correlation id and falls back for unsafe input", () => {
    expect(correlationIdFrom("corr_1234567", "req_fallback")).toBe("corr_1234567");
    expect(correlationIdFrom("Bearer secret-token", "req_fallback")).toBe("req_fallback");
    expect(correlationIdFrom(undefined, "req_fallback")).toBe("req_fallback");
  });

  it("extracts only canonical organization ids from the path", () => {
    expect(tenantIdFromPath("/orgs/org_0123456789abcdef0123456789abcdef/tasks")).toBe(
      "org_0123456789abcdef0123456789abcdef",
    );
    expect(tenantIdFromPath("/orgs/org_invalid/tasks")).toBeUndefined();
    expect(
      tenantIdFromPath("/orgs/org_0123456789abcdef0123456789abcdef?token=secret"),
    ).toBeUndefined();
  });

  it("sanitizes org ids and capability tokens from logged paths", () => {
    expect(
      sanitizeTelemetryPath("/orgs/org_0123456789abcdef0123456789abcdef/downloads/cap_secret_123"),
    ).toBe("/orgs/:orgId/downloads/:token");
    expect(
      sanitizeTelemetryPath("/orgs/org_0123456789abcdef0123456789abcdef/uploads/up_secret_123"),
    ).toBe("/orgs/:orgId/uploads/:token");
    expect(sanitizeTelemetryPath("/j/join_secret_code")).toBe("/j/:token");
  });

  it("redacts JWTs, provider keys, webhooks, AWS keys, and URI credentials", () => {
    const fakeJwt = [
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    ].join(".");
    const fakeWhsec = ["whsec", "abc1234567890abcd"].join("_");
    const fakeDodo = ["dodo", "live", "secret", "12345"].join("_");
    const fakeAws = ["AKIA", "1234567890ABCDEF"].join("");
    const fakeSkLive = ["sk", "live", "51Habcdef1234567890"].join("_");
    const fakePkLive = ["pk", "live", "51Habcdef1234567890"].join("_");
    const fakeAnthropic = ["sk", "ant", "api03", "abcdef1234567890abcdef"].join("-");
    const fakeGoogle = ["AIzaSy", "DummyGoogleApiKey1234567890123456"].join("");
    const fakeUri = ["https://user", "supersecret@example.com/hook"].join(":");
    const sample = [
      `jwt=${fakeJwt}`,
      fakeWhsec,
      fakeDodo,
      fakeAws,
      fakeSkLive,
      fakePkLive,
      fakeAnthropic,
      fakeGoogle,
      fakeUri,
    ].join(" ");
    const redacted = redactSecrets(sample);
    expect(redacted).not.toContain("dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U");
    expect(redacted).not.toContain(fakeWhsec);
    expect(redacted).not.toContain(fakeDodo);
    expect(redacted).not.toContain(fakeAws);
    expect(redacted).not.toContain(fakeSkLive);
    expect(redacted).not.toContain(fakePkLive);
    expect(redacted).not.toContain(fakeAnthropic);
    expect(redacted).not.toContain(fakeGoogle);
    expect(redacted).not.toContain("supersecret");
  });
});
