import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  registerW7TeamEnterpriseGrowthRoutes,
  type ApiApp,
} from "../src/w7-team-enterprise-growth";
import { createStudio, organizationStub } from "./helpers";

type AppEnv = { Bindings: Env; Variables: { requestId: string } };
type InjectedFailure = { kind: "phase" | "sql"; value: string };

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function createTestApp(): ApiApp {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", `req_${crypto.randomUUID().replaceAll("-", "")}`);
    await next();
  });
  registerW7TeamEnterpriseGrowthRoutes(app);
  return app;
}

function testEnv(): Env {
  return {
    ...env,
    V7_GATEWAY_ENABLED: "0",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W7_TEAM_RBAC_V2_ENABLED: "1",
    W7_ENTERPRISE_ENABLED: "1",
    DATA_RESIDENCY_ENABLED: "1",
    W7_ADMIN_OPS_ENABLED: "1",
    W7_PRIVACY_ANALYTICS_ENABLED: "1",
    W7_REFERRALS_ENABLED: "1",
  } as unknown as Env;
}

function withInjectedFailures(
  base: Env,
  failures: InjectedFailure[],
): {
  env: Env;
  pending: InjectedFailure[];
} {
  const remaining = [...failures];
  const matches = (sql: string, bindings: unknown[]) => {
    const phaseFailure = remaining.findIndex(
      (failure) =>
        failure.kind === "phase" &&
        sql.includes("UPDATE w7_scim_recovery_operations") &&
        bindings[0] === failure.value,
    );
    if (phaseFailure >= 0) return phaseFailure;
    return remaining.findIndex((failure) => failure.kind === "sql" && sql.includes(failure.value));
  };

  const wrapStatement = (
    statement: D1PreparedStatement,
    sql: string,
    bindings: unknown[] = [],
  ): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, property) {
        if (property === "bind") {
          return (...values: unknown[]) => wrapStatement(target.bind(...values), sql, values);
        }
        if (property === "run") {
          return async () => {
            const index = matches(sql, bindings);
            if (index >= 0) {
              const [failure] = remaining.splice(index, 1);
              throw new Error(`INJECTED_SCIM_FAILURE:${failure?.kind}:${failure?.value}`);
            }
            return target.run();
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const db = new Proxy(base.DB, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) => wrapStatement(target.prepare(sql), sql);
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return { env: { ...base, DB: db } as Env, pending: remaining };
}

async function setup() {
  const app = createTestApp();
  const activeEnv = testEnv();
  const { org } = await createStudio(`SCIM Fault ${crypto.randomUUID()}`);
  const issued = await organizationStub(org.id).issueHumanSession({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    ttlSeconds: 3600,
  });
  if (!issued.token) throw new Error(`Failed to issue owner session: ${issued.reason}`);
  const ownerToken = issued.token;

  const tokenResponse = await app.fetch(
    new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/scim/tokens`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Fault Injection Test" }),
    }),
    activeEnv,
    ctx,
  );
  expect(tokenResponse.status).toBe(201);
  const tokenBody = (await tokenResponse.json()) as { token: { id: string }; scim_token: string };
  return { app, activeEnv, org, ownerToken, scimToken: tokenBody.scim_token };
}

async function createScimUser(
  app: ApiApp,
  activeEnv: Env,
  _orgId: string,
  token: string,
  userName: string,
  active: boolean,
  requestEnv: Env = activeEnv,
): Promise<{ response: Response; userId: string | null }> {
  const response = await app.fetch(
    new Request("https://placeholder-api.test/v1/scim/v2/Users", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": `create-${userName}`,
      },
      body: JSON.stringify({
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
        userName,
        displayName: userName,
        active,
      }),
    }),
    requestEnv,
    ctx,
  );
  if (!response.ok) return { response, userId: null };
  const body = (await response.json()) as { id: string };
  return { response, userId: body.id };
}

async function latestScimOperation(
  activeEnv: Env,
  orgId: string,
  operation: "create" | "update" | "delete",
  userId?: string,
): Promise<{
  operation_id: string;
  user_id: string;
  phase: string;
  status: string;
  claim_expires_at: string | null;
}> {
  const row = await activeEnv.DB.prepare(
    `SELECT operation_id, user_id, phase, status, claim_expires_at
     FROM w7_scim_recovery_operations
     WHERE org_id = ? AND operation = ? AND (? IS NULL OR user_id = ?)
     ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(orgId, operation, userId ?? null, userId ?? null)
    .first<{
      operation_id: string;
      user_id: string;
      phase: string;
      status: string;
      claim_expires_at: string | null;
    }>();
  if (!row) throw new Error(`Missing ${operation} recovery journal.`);
  return row;
}

async function reconcile(
  app: ApiApp,
  activeEnv: Env,
  orgId: string,
  ownerToken: string,
  operationId: string,
): Promise<Response> {
  return app.fetch(
    new Request(
      `https://placeholder-api.test/orgs/${orgId}/enterprise/scim/recovery/${operationId}/reconcile`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ dry_run: false }),
      },
    ),
    activeEnv,
    ctx,
  );
}

async function expireLease(activeEnv: Env, operationId: string): Promise<void> {
  await activeEnv.DB.prepare(
    `UPDATE w7_scim_recovery_operations SET claim_expires_at = ? WHERE operation_id = ?`,
  )
    .bind(new Date(Date.now() - 1000).toISOString(), operationId)
    .run();
}

async function actionAuditCount(activeEnv: Env, orgId: string, action: string, userId: string) {
  const row = await activeEnv.DB.prepare(
    `SELECT COUNT(*) AS n FROM org_immutable_audit_logs
     WHERE org_id = ? AND action = ? AND target_id = ?`,
  )
    .bind(orgId, action, userId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

describe("SCIM recovery fault injection and restart convergence", () => {
  it.each([
    ["human identity insert", "INSERT OR IGNORE INTO human_users"],
    ["membership insert", "INSERT INTO organization_human_memberships"],
    ["role binding insert", "INSERT INTO w7_org_role_bindings"],
  ])("recovers live create after a D1 %s failure", async (_name, sqlPattern) => {
    const { app, activeEnv, org, scimToken, ownerToken } = await setup();
    const userName = `fault-${crypto.randomUUID()}@kumiro.example`;
    const injected = withInjectedFailures(activeEnv, [{ kind: "sql", value: sqlPattern }]);
    const failed = await createScimUser(
      app,
      activeEnv,
      org.id,
      scimToken,
      userName,
      true,
      injected.env,
    );
    expect(failed.response.status).toBe(502);
    expect(injected.pending).toEqual([]);

    const journal = await latestScimOperation(activeEnv, org.id, "create");
    expect(journal.status).toBe("recovery_required");
    const recovered = await reconcile(app, activeEnv, org.id, ownerToken, journal.operation_id);
    expect(recovered.status).toBe(200);

    const state = await activeEnv.DB.prepare(
      `SELECT m.status, b.status AS binding_status
       FROM organization_human_memberships m
       LEFT JOIN w7_org_role_bindings b ON b.org_id = m.org_id AND b.user_id = m.user_id
       WHERE m.org_id = ? AND m.user_id = ? LIMIT 1`,
    )
      .bind(org.id, journal.user_id)
      .first<{ status: string; binding_status: string | null }>();
    expect(state).toEqual({ status: "active", binding_status: "active" });
    expect(
      await organizationStub(org.id).authorize({
        orgId: org.id,
        actorType: "human",
        actorId: journal.user_id,
        action: "room.read",
        resourceType: "organization",
        resourceId: org.id,
      }),
    ).toMatchObject({ decision: "ALLOW" });
    expect(await actionAuditCount(activeEnv, org.id, "w7.scim.user.create", journal.user_id)).toBe(
      1,
    );
  });

  it("replays an active create after Organization DO committed but both journal writes fail, then lease expires", async () => {
    const { app, activeEnv, org, scimToken, ownerToken } = await setup();
    const userName = `do-commit-${crypto.randomUUID()}@kumiro.example`;
    const injected = withInjectedFailures(activeEnv, [
      { kind: "phase", value: "organization_membership_written" },
      { kind: "phase", value: "live_operation_interrupted" },
    ]);
    const failed = await createScimUser(
      app,
      activeEnv,
      org.id,
      scimToken,
      userName,
      true,
      injected.env,
    );
    expect(failed.response.status).toBe(503);
    expect(injected.pending).toEqual([]);

    const journal = await latestScimOperation(activeEnv, org.id, "create");
    expect(journal).toMatchObject({
      phase: "organization_membership_write_intent",
      status: "pending",
    });
    expect(journal.claim_expires_at).toBeTruthy();
    expect(
      await organizationStub(org.id).authorize({
        orgId: org.id,
        actorType: "human",
        actorId: journal.user_id,
        action: "room.read",
        resourceType: "organization",
        resourceId: org.id,
      }),
    ).toMatchObject({ decision: "ALLOW" });

    await expireLease(activeEnv, journal.operation_id);
    const recovered = await reconcile(app, activeEnv, org.id, ownerToken, journal.operation_id);
    expect(recovered.status).toBe(200);
    expect(await actionAuditCount(activeEnv, org.id, "w7.scim.user.create", journal.user_id)).toBe(
      1,
    );
    const duplicateMemberships = await activeEnv.DB.prepare(
      `SELECT COUNT(*) AS n FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
    )
      .bind(org.id, journal.user_id)
      .first<{ n: number }>();
    expect(Number(duplicateMemberships?.n)).toBe(1);
  });

  it("recovers a create whose action-audit insert failed and writes exactly one action event", async () => {
    const { app, activeEnv, org, scimToken, ownerToken } = await setup();
    const userName = `audit-fault-${crypto.randomUUID()}@kumiro.example`;
    const injected = withInjectedFailures(activeEnv, [
      { kind: "sql", value: "INSERT INTO org_immutable_audit_logs" },
    ]);
    const failed = await createScimUser(
      app,
      activeEnv,
      org.id,
      scimToken,
      userName,
      true,
      injected.env,
    );
    expect(failed.response.status).toBe(502);
    expect(injected.pending).toEqual([]);

    const journal = await latestScimOperation(activeEnv, org.id, "create");
    expect(journal.status).toBe("recovery_required");
    expect(await actionAuditCount(activeEnv, org.id, "w7.scim.user.create", journal.user_id)).toBe(
      0,
    );
    const recovered = await reconcile(app, activeEnv, org.id, ownerToken, journal.operation_id);
    expect(recovered.status).toBe(200);
    expect(await actionAuditCount(activeEnv, org.id, "w7.scim.user.create", journal.user_id)).toBe(
      1,
    );
  });

  it("retries PATCH after its D1 state batch committed but its journal phase write failed", async () => {
    const { app, activeEnv, org, ownerToken, scimToken } = await setup();
    const created = await createScimUser(
      app,
      activeEnv,
      org.id,
      scimToken,
      `patch-replay-${crypto.randomUUID()}@kumiro.example`,
      false,
    );
    expect(created.response.status).toBe(201);
    if (!created.userId) throw new Error("Missing fixture SCIM user ID.");

    const injected = withInjectedFailures(activeEnv, [
      { kind: "phase", value: "local_state_committed" },
    ]);
    const patch = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users/${created.userId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${scimToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
          Operations: [{ op: "replace", path: "active", value: true }],
        }),
      }),
      injected.env,
      ctx,
    );
    expect(patch.status).toBe(502);
    const journal = await latestScimOperation(activeEnv, org.id, "update", created.userId);
    expect(journal.status).toBe("recovery_required");
    const committed = await activeEnv.DB.prepare(
      `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
    )
      .bind(org.id, created.userId)
      .first<{ status: string }>();
    expect(committed?.status).toBe("active");

    expect((await reconcile(app, activeEnv, org.id, ownerToken, journal.operation_id)).status).toBe(
      200,
    );
    expect(await actionAuditCount(activeEnv, org.id, "w7.scim.user.update", created.userId)).toBe(
      1,
    );
  });

  it("retries DELETE after local revocation committed but journal phase write failed", async () => {
    const { app, activeEnv, org, ownerToken, scimToken } = await setup();
    const created = await createScimUser(
      app,
      activeEnv,
      org.id,
      scimToken,
      `delete-replay-${crypto.randomUUID()}@kumiro.example`,
      true,
    );
    expect(created.response.status).toBe(201);
    if (!created.userId) throw new Error("Missing fixture SCIM user ID.");

    const injected = withInjectedFailures(activeEnv, [
      { kind: "phase", value: "local_state_committed" },
    ]);
    const deletion = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users/${created.userId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${scimToken}` },
      }),
      injected.env,
      ctx,
    );
    expect(deletion.status).toBe(502);
    const journal = await latestScimOperation(activeEnv, org.id, "delete", created.userId);
    expect(journal.status).toBe("recovery_required");
    const committed = await activeEnv.DB.prepare(
      `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
    )
      .bind(org.id, created.userId)
      .first<{ status: string }>();
    expect(committed?.status).toBe("removed");

    expect((await reconcile(app, activeEnv, org.id, ownerToken, journal.operation_id)).status).toBe(
      200,
    );
    expect(await actionAuditCount(activeEnv, org.id, "w7.scim.user.delete", created.userId)).toBe(
      1,
    );
  });

  it("atomically reserves the last available seat for concurrent SCIM reactivations", async () => {
    const { app, activeEnv, org, scimToken } = await setup();
    const users = await Promise.all(
      ["seat-a", "seat-b"].map((suffix) =>
        createScimUser(
          app,
          activeEnv,
          org.id,
          scimToken,
          `${suffix}-${crypto.randomUUID()}@kumiro.example`,
          false,
        ),
      ),
    );
    expect(users.map((item) => item.response.status)).toEqual([201, 201]);
    const userIds = users.map((item) => item.userId);
    if (userIds.some((id) => !id)) throw new Error("Missing fixture SCIM user ID.");

    const responses = await Promise.all(
      userIds.map((userId) =>
        app.fetch(
          new Request(`https://placeholder-api.test/v1/scim/v2/Users/${userId}`, {
            method: "PATCH",
            headers: { authorization: `Bearer ${scimToken}`, "content-type": "application/json" },
            body: JSON.stringify({
              schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
              Operations: [{ op: "replace", path: "active", value: true }],
            }),
          }),
          activeEnv,
          ctx,
        ),
      ),
    );
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);

    const activeRows = await activeEnv.DB.prepare(
      `SELECT user_id FROM organization_human_memberships WHERE org_id = ? AND status = 'active'`,
    )
      .bind(org.id)
      .all<{ user_id: string }>();
    expect(activeRows.results).toHaveLength(1);
    for (const userId of userIds as string[]) {
      const membership = activeRows.results?.some((row) => row.user_id === userId) ?? false;
      const authority = await organizationStub(org.id).authorize({
        orgId: org.id,
        actorType: "human",
        actorId: userId,
        action: "room.read",
        resourceType: "organization",
        resourceId: org.id,
      });
      expect(authority.decision).toBe(membership ? "ALLOW" : "DENY");
    }
  });
});
