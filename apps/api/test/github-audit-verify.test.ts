import { describe, expect, it } from "vitest";
import { handleAuditVerify } from "../src/github-audit-verify";

describe("handleAuditVerify", () => {
  it("is 404 when flag off", async () => {
    expect((await handleAuditVerify({}, "c1")).status).toBe(404);
    expect((await handleAuditVerify({ KUMIRO_V14_AUDIT_CHAIN: "0" }, "c1")).status).toBe(404);
  });
  it("rejects bad chain id", async () => {
    expect((await handleAuditVerify({ KUMIRO_V14_AUDIT_CHAIN: "1" }, "a b/../")).status).toBe(400);
  });
  it("503 when no DB bound", async () => {
    expect((await handleAuditVerify({ KUMIRO_V14_AUDIT_CHAIN: "1" }, "c1")).status).toBe(503);
  });
});
