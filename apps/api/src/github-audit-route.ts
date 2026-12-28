import type { Hono } from "hono";
import { handleAuditVerify } from "./github-audit-verify";
import { resolveHttpPrincipal } from "./http-principal";

type ApiApp = Hono<{ Bindings: Env; Variables: { requestId: string } }>;

/**
 * V14 F6: GET /orgs/:orgId/audit-chain/:chainId/verify (flag KUMIRO_V14_AUDIT_CHAIN, default off -> 404).
 * Needs an active human principal with scope security.audit. A chain id must be prefixed with
 * "<orgId>:" so one tenant cannot probe another tenant's chain.
 */
export function registerGithubAuditRoutes(app: ApiApp): void {
  app.get("/orgs/:orgId/audit-chain/:chainId/verify", async (c) => {
    const flagged = (c.env as { KUMIRO_V14_AUDIT_CHAIN?: string }).KUMIRO_V14_AUDIT_CHAIN;
    if (flagged !== "1") return c.json({ error: "not_found" }, 404);
    const orgId = c.req.param("orgId");
    const chainId = c.req.param("chainId");
    const principal = await resolveHttpPrincipal(
      c.env,
      orgId,
      c.req.header("authorization"),
      c.req.header("x-employee-id"),
      "security.audit",
      {
        cookieHeader: c.req.header("cookie"),
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token"),
        request: c.req.raw,
      },
    );
    if (principal.decision !== "ALLOW" || principal.actorType !== "human") {
      return c.json({ error: "forbidden" }, 403);
    }
    if (!chainId.startsWith(`${orgId}:`)) return c.json({ error: "not_found" }, 404);
    const r = await handleAuditVerify(c.env as { KUMIRO_V14_AUDIT_CHAIN?: string }, chainId);
    return c.json(r.body, r.status);
  });
}
