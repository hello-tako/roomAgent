import { describe, expect, it } from "vitest";
import { correlationIdFrom, tenantIdFromPath } from "../src/telemetry";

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
});
