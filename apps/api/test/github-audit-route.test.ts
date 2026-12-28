import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { registerGithubAuditRoutes } from "../src/github-audit-route";

function mk() {
  const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
  registerGithubAuditRoutes(app);
  return app;
}

describe("audit chain verify route", () => {
  it("404 when flag off", async () => {
    const res = await mk().request("/orgs/org_1/audit-chain/org_1:c/verify", {}, {} as Env);
    expect(res.status).toBe(404);
  });
  it("403 without a principal when flag on", async () => {
    const res = await mk().request("/orgs/org_1/audit-chain/org_1:c/verify", {}, {
      KUMIRO_V14_AUDIT_CHAIN: "1",
    } as unknown as Env);
    expect(res.status).toBe(403);
  });
});
