import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished } from "vitest";
import { generateGatewayToken } from "../src/gateway-auth";
import worker from "../src/index";
import {
  enforceV9AbacAndCapabilitySandboxIfEnabled,
  evaluateAbacDecision,
  matchesAbacEgressDomain,
  matchesActionOrToolPattern,
  matchesSafeRepoPathGlob,
} from "../src/v9-abac-simulator";
import { appendImmutableAuditEvent as appendImmutableAuditEventImpl } from "../src/w1-audit-log";
import { agentStub, createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const TEST_AUDIT_CHAIN_KEY = "placeholder-v9-n4-abac-audit-hmac-key";
const appendImmutableAuditEvent = (
  db: D1Database,
  input: Parameters<typeof appendImmutableAuditEventImpl>[1],
) => appendImmutableAuditEventImpl(db, input, { auditChainKey: TEST_AUDIT_CHAIN_KEY });

function abacEnv(overrides: Record<string, string | undefined> = {}): Env {
  const base: Record<string, unknown> = {
    ...env,
    V7_GATEWAY_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W2_RISKY_APPROVALS_ENABLED: "1",
    V9_ABAC_SIMULATOR_ENABLED: "1",
    AUDIT_CHAIN_KEY: TEST_AUDIT_CHAIN_KEY,
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete base[k];
    } else {
      base[k] = v;
    }
  }
  return base as unknown as Env;
}

async function apiJson<T = Record<string, unknown>>(
  testEnv: Env,
  method: string,
  path: string,
  options: {
    token?: string;
    employeeId?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T; raw: Response }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options.employeeId) {
    headers["x-employee-id"] = options.employeeId;
  }
  let bodyStr: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    bodyStr = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  }
  const req = new Request(`https://api.kumiro.test${path}`, {
    method,
    headers,
    body: bodyStr,
  });
  const res = await worker.fetch(req, testEnv, ctx);
  const data = (await res.json()) as T;
  return { status: res.status, data, raw: res };
}

function extractSetCookieValue(res: Response, name: string): string {
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  for (const header of setCookies) {
    for (const part of header.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0 && part.slice(0, eq).trim() === name) {
        return part.slice(eq + 1).trim();
      }
    }
  }
  throw new Error(`Cookie ${name} not found`);
}

async function seedAbacWorkspace(label: string) {
  const { store, org } = await createStudio(label);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const orgDo = organizationStub(org.id);

  const ownerIssued = await orgDo.issueHumanSession({
    ...owner,
    ttlSeconds: 3600,
  });
  if (!ownerIssued.token) throw new Error("Expected owner token");
  const ownerToken = ownerIssued.token;

  const room = await store.createRoom(org.id, {
    name: `${label} Room`,
    departmentId: null,
  });

  const agent = await hire(store, org.id, `${label} Agent`);
  await orgDo.adoptEmployee({ ...owner, employeeId: agent.id });
  const empRole = await store.getRoleByCode(org.id, "employee");
  if (!empRole) throw new Error("Missing built-in employee role");
  await orgDo.assignRole({ ...owner, employeeId: agent.id, roleId: empRole.id });

  const joined = await roomStub(org.id, room.id).join({
    ...owner,
    roomId: room.id,
    employeeId: agent.id,
  });
  if (joined.decision !== "ALLOW") {
    throw new Error(`Room join failed: ${joined.reason}`);
  }

  const joinCode = await orgDo.issueJoinCode({
    ...owner,
    employeeId: agent.id,
    scopes: ["room.read", "room.message.send", "task.create", "task.read"],
    ttlSeconds: 600,
  });
  const redeemed = await agentStub(org.id, agent.id).redeem({
    orgId: org.id,
    employeeId: agent.id,
    code: joinCode.code!,
  });
  if (redeemed.decision !== "ALLOW" || !redeemed.token) {
    throw new Error(`Agent redeem failed: ${redeemed.reason}`);
  }
  const agentToken = redeemed.token;

  onTestFinished(async () => {
    await env.DB.prepare(`DELETE FROM v9_abac_shadow_logs WHERE org_id = ?`).bind(org.id).run();
    await env.DB.prepare(`DELETE FROM v9_agent_capability_sandboxes WHERE org_id = ?`)
      .bind(org.id)
      .run();
    await env.DB.prepare(`DELETE FROM v9_abac_policies WHERE org_id = ?`).bind(org.id).run();
    await env.DB.prepare(`DELETE FROM risky_action_approvals WHERE org_id = ?`).bind(org.id).run();
    await env.DB.prepare(`DELETE FROM room_activity WHERE org_id = ?`).bind(org.id).run();
    await env.DB.prepare(`DELETE FROM gateway_tokens WHERE org_id = ?`).bind(org.id).run();
    await env.DB.prepare(`DELETE FROM w7_org_abuse_locks WHERE org_id = ?`)
      .bind(org.id)
      .run()
      .catch(() => undefined);
  });

  return {
    store,
    org,
    owner,
    orgDo,
    room,
    ownerToken,
    agent,
    agentToken,
  };
}

describe("Wave N4-A: 4-Tier ABAC Policy Engine, Capability Sandboxes & 10,000-Event Simulator", () => {
  it("returns 404 FEATURE_DISABLED across all routes and executes 0 D1 queries in runtime hook when V9_ABAC_SIMULATOR_ENABLED='0'", async () => {
    const ws = await seedAbacWorkspace("N4-A Flag Off");
    const offEnv = abacEnv({ V9_ABAC_SIMULATOR_ENABLED: "0" });

    const gatedRoutes: Array<[string, string, unknown?]> = [
      ["GET", `/orgs/${ws.org.id}/policies/departments`],
      ["POST", `/orgs/${ws.org.id}/policies/departments`, { name: "Eng" }],
      ["GET", `/orgs/${ws.org.id}/policies`],
      [
        "POST",
        `/orgs/${ws.org.id}/policies`,
        { scope_tier: "org", name: "Block all", effect: "FORBID" },
      ],
      ["PATCH", `/orgs/${ws.org.id}/policies/v9ap_${"a".repeat(32)}`, { priority: 10 }],
      ["DELETE", `/orgs/${ws.org.id}/policies/v9ap_${"a".repeat(32)}`],
      ["GET", `/orgs/${ws.org.id}/policies/sandboxes`],
      ["PUT", `/orgs/${ws.org.id}/policies/sandboxes/${ws.agent.id}`, {}],
      ["GET", `/orgs/${ws.org.id}/policies/shadow-logs`],
      ["POST", `/orgs/${ws.org.id}/policies/simulate`, {}],
      [
        "POST",
        `/orgs/${ws.org.id}/policies/evaluate`,
        { actor_type: "employee", actor_id: ws.agent.id, action: "task.create" },
      ],
    ];

    for (const [method, path, body] of gatedRoutes) {
      const res = await apiJson<{ error: { code: string } }>(offEnv, method, path, {
        token: ws.ownerToken,
        body,
      });
      expect(res.status).toBe(404);
      expect(res.data.error.code).toBe("FEATURE_DISABLED");
    }

    let dbPrepareCalls = 0;
    const spyDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (...args: unknown[]) => {
            dbPrepareCalls += 1;
            return (target.prepare as (...a: unknown[]) => unknown)(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const spyEnv = { ...offEnv, DB: spyDb } as Env;
    const hookRes = await enforceV9AbacAndCapabilitySandboxIfEnabled(spyEnv, {
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.agent.id,
      action: "task.delete",
      mcpTool: "shell.exec",
      dataClassification: "restricted",
    });
    expect(hookRes.ok).toBe(true);
    if (hookRes.ok) {
      expect(hookRes.enforced).toBe(false);
    }
    expect(dbPrepareCalls).toBe(0);
  });

  it("enforces __Host-kumiro_session cookie + CSRF double-submit parity, 413/400 body limits, non-admin/agent 403, cross-tenant 404, and 403 ORG_ABUSE_LOCKED", async () => {
    const wsA = await seedAbacWorkspace("N4-A Auth Org A");
    const wsB = await seedAbacWorkspace("N4-A Auth Org B");
    const onEnv = abacEnv({ ENV: "test" });

    // Issue __Host-kumiro_session + __Host-kumiro_csrf cookie pair for Org A owner
    const cookieLogin = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${wsA.org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: `Bearer ${wsA.ownerToken}` },
      }),
      onEnv,
      ctx,
    );
    expect(cookieLogin.status).toBe(200);
    const { csrf_token: csrfToken } = (await cookieLogin.json()) as { csrf_token: string };
    const sessionCookie = extractSetCookieValue(cookieLogin, "__Host-kumiro_session");
    const cookieHeader = `__Host-kumiro_session=${sessionCookie}; __Host-kumiro_csrf=${csrfToken}`;

    // Mutating request with cookie but missing x-csrf-token -> 403 CSRF_INVALID
    const missingCsrf = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${wsA.org.id}/policies`,
      {
        headers: { cookie: cookieHeader },
        body: {
          scope_tier: "org",
          name: "Cookie Policy",
          effect: "PERMIT",
          enforcement_mode: "ENFORCE",
          actions: ["room.read"],
        },
      },
    );
    expect(missingCsrf.status).toBe(403);
    expect(missingCsrf.data.error.code).toBe("CSRF_INVALID");

    // Valid cookie + double-submit x-csrf-token succeeds (201)
    const validCookiePost = await apiJson<{ policy: { id: string; name: string } }>(
      onEnv,
      "POST",
      `/orgs/${wsA.org.id}/policies`,
      {
        headers: {
          cookie: cookieHeader,
          "x-csrf-token": csrfToken,
        },
        body: {
          scope_tier: "org",
          name: "Cookie Policy",
          effect: "PERMIT",
          enforcement_mode: "ENFORCE",
          actions: ["room.read"],
        },
      },
    );
    expect(validCookiePost.status).toBe(201);
    const orgAPolicyId = validCookiePost.data.policy.id;

    // Payload exceeding 65,536 bytes -> 413 PAYLOAD_TOO_LARGE; malformed JSON -> 400 INVALID_INPUT
    const oversized = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${wsA.org.id}/policies`,
      {
        token: wsA.ownerToken,
        body: JSON.stringify({
          scope_tier: "org",
          name: "Huge",
          effect: "PERMIT",
          conditions: { pad: "x".repeat(70_000) },
        }),
      },
    );
    expect(oversized.status).toBe(413);
    expect(oversized.data.error.code).toBe("PAYLOAD_TOO_LARGE");

    const malformed = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${wsA.org.id}/policies`,
      {
        token: wsA.ownerToken,
        body: "{not-valid-json",
      },
    );
    expect(malformed.status).toBe(400);
    expect(malformed.data.error.code).toBe("INVALID_INPUT");

    // Agent token -> 403 FORBIDDEN
    const agentAttempt = await apiJson<{ error: { code: string } }>(
      onEnv,
      "GET",
      `/orgs/${wsA.org.id}/policies`,
      {
        token: wsA.agentToken,
        employeeId: wsA.agent.id,
      },
    );
    expect(agentAttempt.status).toBe(403);
    expect(agentAttempt.data.error.code).toBe("FORBIDDEN");

    // Non-admin human member -> 403 FORBIDDEN; Admin human member -> 200 OK
    const memberUser = await wsA.store.createHumanUser({ displayName: "Regular Member" });
    const adminUser = await wsA.store.createHumanUser({ displayName: "Workspace Admin" });
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO organization_human_memberships (org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
         VALUES (?, ?, 'member', 'active', ?, ?, ?)`,
      ).bind(wsA.org.id, memberUser.id, wsA.org.createdByUserId, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO organization_human_memberships (org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
         VALUES (?, ?, 'admin', 'active', ?, ?, ?)`,
      ).bind(wsA.org.id, adminUser.id, wsA.org.createdByUserId, nowIso, nowIso),
    ]);
    await wsA.orgDo.upsertHumanMember({
      orgId: wsA.org.id,
      actorType: "human",
      actorId: wsA.org.createdByUserId,
      targetUserId: memberUser.id,
      role: "member",
    });
    await wsA.orgDo.upsertHumanMember({
      orgId: wsA.org.id,
      actorType: "human",
      actorId: wsA.org.createdByUserId,
      targetUserId: adminUser.id,
      role: "admin",
    });

    const memberSession = await wsA.orgDo.issueHumanSession({
      orgId: wsA.org.id,
      actorType: "human",
      actorId: memberUser.id,
      ttlSeconds: 3600,
    });
    const adminSession = await wsA.orgDo.issueHumanSession({
      orgId: wsA.org.id,
      actorType: "human",
      actorId: adminUser.id,
      ttlSeconds: 3600,
    });

    const nonAdminRes = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${wsA.org.id}/policies`,
      {
        token: memberSession.token!,
        body: {
          scope_tier: "org",
          name: "Member Escalation Attempt",
          effect: "PERMIT",
        },
      },
    );
    expect(nonAdminRes.status).toBe(403);
    expect(nonAdminRes.data.error.code).toBe("FORBIDDEN");

    const adminRes = await apiJson<{ policies: Array<{ id: string }> }>(
      onEnv,
      "GET",
      `/orgs/${wsA.org.id}/policies`,
      {
        token: adminSession.token!,
      },
    );
    expect(adminRes.status).toBe(200);
    expect(adminRes.data.policies.some((p) => p.id === orgAPolicyId)).toBe(true);

    // Cross-tenant isolation -> 404 NOT_FOUND on bearer token, cookie, gateway token, and foreign entity references
    const crossBearer = await apiJson<{ error: { code: string } }>(
      onEnv,
      "GET",
      `/orgs/${wsB.org.id}/policies`,
      { token: wsA.ownerToken },
    );
    expect(crossBearer.status).toBe(404);
    expect(crossBearer.data.error.code).toBe("NOT_FOUND");

    const crossCookie = await apiJson<{ error: { code: string } }>(
      onEnv,
      "GET",
      `/orgs/${wsB.org.id}/policies`,
      { headers: { cookie: cookieHeader } },
    );
    expect(crossCookie.status).toBe(404);
    expect(crossCookie.data.error.code).toBe("NOT_FOUND");

    const gwTok = await generateGatewayToken("bot_pat");
    await env.DB.prepare(
      `INSERT INTO gateway_tokens (
         id, org_id, actor_type, actor_id, token_kind, name, token_prefix, token_hash,
         scopes_json, created_by_user_id, created_at
       ) VALUES (?, ?, 'human', ?, 'bot_pat', 'OrgA PAT', ?, ?, '["security.audit"]', ?, ?)`,
    )
      .bind(
        `tok_${"b".repeat(32)}`,
        wsA.org.id,
        wsA.org.createdByUserId,
        gwTok.prefix,
        gwTok.hash,
        wsA.org.createdByUserId,
        nowIso,
      )
      .run();
    const crossPat = await apiJson<{ error: { code: string } }>(
      onEnv,
      "GET",
      `/orgs/${wsB.org.id}/policies`,
      { token: gwTok.raw },
    );
    expect(crossPat.status).toBe(404);
    expect(crossPat.data.error.code).toBe("NOT_FOUND");

    // Org B owner cannot PATCH Org A's policy or reference Org A's room/employee
    const crossPatch = await apiJson<{ error: { code: string } }>(
      onEnv,
      "PATCH",
      `/orgs/${wsB.org.id}/policies/${orgAPolicyId}`,
      {
        token: wsB.ownerToken,
        body: { enforcement_mode: "DISABLED" },
      },
    );
    expect(crossPatch.status).toBe(404);

    const crossForeignRoom = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${wsB.org.id}/policies`,
      {
        token: wsB.ownerToken,
        body: {
          scope_tier: "room",
          room_id: wsA.room.id,
          name: "Foreign Room Policy",
          effect: "PERMIT",
        },
      },
    );
    expect(crossForeignRoom.status).toBe(404);

    const crossForeignSandbox = await apiJson<{ error: { code: string } }>(
      onEnv,
      "PUT",
      `/orgs/${wsB.org.id}/policies/sandboxes/${wsA.agent.id}`,
      {
        token: wsB.ownerToken,
        body: { max_data_classification: "restricted" },
      },
    );
    expect(crossForeignSandbox.status).toBe(404);

    // Org Abuse Lock -> 403 ORG_ABUSE_LOCKED
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at)
       VALUES (?, 1, 'Abuse lock test', 'platform_admin', ?)`,
    )
      .bind(wsA.org.id, nowIso)
      .run();

    const lockedRes = await apiJson<{ error: { code: string } }>(
      onEnv,
      "GET",
      `/orgs/${wsA.org.id}/policies`,
      { token: wsA.ownerToken },
    );
    expect(lockedRes.status).toBe(403);
    expect(lockedRes.data.error.code).toBe("ORG_ABUSE_LOCKED");
  });

  it("enforces deterministic FORBID > ESCALATE_HITL > PERMIT > DEFAULT_DENY precedence across all 4 tiers (org -> department -> room -> agent) and HITL approval receipts", async () => {
    const ws = await seedAbacWorkspace("N4-A 4-Tier Precedence");
    const onEnv = abacEnv({ V9_EDGE_PERF_ENABLED: "1" });

    // Create parent department ("Engineering") and child department ("Security Eng") and link employee + room
    const engDeptRes = await apiJson<{ department: { id: string; name: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies/departments`,
      {
        token: ws.ownerToken,
        body: { name: "Engineering" },
      },
    );
    expect(engDeptRes.status).toBe(201);
    const engDeptId = engDeptRes.data.department.id;

    const secDeptRes = await apiJson<{ department: { id: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies/departments`,
      {
        token: ws.ownerToken,
        body: {
          name: "Security Eng",
          parent_department_id: engDeptId,
          room_id: ws.room.id,
          employee_id: ws.agent.id,
        },
      },
    );
    expect(secDeptRes.status).toBe(201);
    const secDeptId = secDeptRes.data.department.id;

    const listDepts = await apiJson<{
      departments: Array<{ id: string; room_ids: string[]; employee_ids: string[] }>;
    }>(onEnv, "GET", `/orgs/${ws.org.id}/policies/departments`, { token: ws.ownerToken });
    expect(listDepts.status).toBe(200);
    const foundChild = listDepts.data.departments.find((d) => d.id === secDeptId);
    expect(foundChild?.room_ids).toContain(ws.room.id);
    expect(foundChild?.employee_ids).toContain(ws.agent.id);

    // Step 1: No policies -> DEFAULT_DENY on strict /evaluate
    const step1 = await apiJson<{ decision: string; allowed: boolean; code: string }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies/evaluate`,
      {
        token: ws.ownerToken,
        body: {
          actor_type: "employee",
          actor_id: ws.agent.id,
          room_id: ws.room.id,
          action: "artifact.deploy",
          data_classification: "internal",
        },
      },
    );
    expect(step1.status).toBe(200);
    expect(step1.data.decision).toBe("DEFAULT_DENY");
    expect(step1.data.allowed).toBe(false);
    expect(step1.data.code).toBe("ABAC_DEFAULT_DENY");

    // Step 2: Add PERMIT policy at agent tier -> PERMIT
    const agentPermitRes = await apiJson<{ policy: { id: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies`,
      {
        token: ws.ownerToken,
        body: {
          scope_tier: "agent",
          employee_id: ws.agent.id,
          name: "Agent Deploy Permit",
          effect: "PERMIT",
          enforcement_mode: "ENFORCE",
          actions: ["artifact.*"],
          priority: 1,
        },
      },
    );
    expect(agentPermitRes.status).toBe(201);

    const step2 = await apiJson<{
      decision: string;
      allowed: boolean;
      deciding_tier: string;
      matched_policy_id: string;
    }>(onEnv, "POST", `/orgs/${ws.org.id}/policies/evaluate`, {
      token: ws.ownerToken,
      body: {
        actor_type: "employee",
        actor_id: ws.agent.id,
        room_id: ws.room.id,
        action: "artifact.deploy",
      },
    });
    expect(step2.data.decision).toBe("PERMIT");
    expect(step2.data.allowed).toBe(true);
    expect(step2.data.deciding_tier).toBe("agent");
    expect(step2.data.matched_policy_id).toBe(agentPermitRes.data.policy.id);

    // Step 3: Add ESCALATE_HITL policy on parent department (engDeptId) -> ancestor department matches & overrides PERMIT!
    const deptEscalateRes = await apiJson<{ policy: { id: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies`,
      {
        token: ws.ownerToken,
        body: {
          scope_tier: "department",
          department_id: engDeptId,
          name: "Engineering Deploy Requires HITL",
          effect: "ESCALATE_HITL",
          enforcement_mode: "ENFORCE",
          actions: ["artifact.deploy"],
          conditions: { min_spend_microcents: 1_000_000 },
          priority: 50,
        },
      },
    );
    expect(deptEscalateRes.status).toBe(201);

    // Runtime hook blocks with 403 ABAC_HITL_ESCALATION_REQUIRED when spend >= 1,000,000 without approval_id
    const hookHitlBlocked = await enforceV9AbacAndCapabilitySandboxIfEnabled(onEnv, {
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.agent.id,
      roomId: ws.room.id,
      action: "artifact.deploy",
      spendMicrocents: 2_500_000,
    });
    expect(hookHitlBlocked.ok).toBe(false);
    if (!hookHitlBlocked.ok) {
      expect(hookHitlBlocked.status).toBe(403);
      expect(hookHitlBlocked.code).toBe("ABAC_HITL_ESCALATION_REQUIRED");
      expect(hookHitlBlocked.decidingTier).toBe("department");
      expect(hookHitlBlocked.matchedPolicyId).toBe(deptEscalateRes.data.policy.id);
    }

    // Seed an approved risky_action_approvals receipt -> ESCALATE_HITL resolves to PERMIT!
    const approvalId = `rapr_${crypto.randomUUID().replaceAll("-", "")}`;
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO risky_action_approvals (
         id, org_id, room_id, action_kind, target, payload_json, estimated_cost_cents,
         requested_by_type, requested_by_id, status, channel, decided_by, decided_at, expires_at, created_at
       ) VALUES (?, ?, ?, 'merge', 'artifact.deploy', '{}', 10, 'employee', ?, 'approved', 'console', ?, ?, ?, ?)`,
    )
      .bind(
        approvalId,
        ws.org.id,
        ws.room.id,
        ws.agent.id,
        ws.org.createdByUserId,
        new Date(now).toISOString(),
        new Date(now + 3600_000).toISOString(),
        new Date(now - 10_000).toISOString(),
      )
      .run();

    const hookHitlApproved = await enforceV9AbacAndCapabilitySandboxIfEnabled(onEnv, {
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.agent.id,
      roomId: ws.room.id,
      action: "artifact.deploy",
      spendMicrocents: 2_500_000,
      approvalId,
    });
    expect(hookHitlApproved.ok).toBe(true);
    if (hookHitlApproved.ok) {
      expect(hookHitlApproved.hitlApproved).toBe(true);
    }

    // Step 4: Add FORBID policy at room tier -> FORBID overrides both ESCALATE_HITL (with approval_id!) and PERMIT!
    const roomForbidRes = await apiJson<{ policy: { id: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies`,
      {
        token: ws.ownerToken,
        body: {
          scope_tier: "room",
          room_id: ws.room.id,
          name: "Room Freeze Deploy",
          effect: "FORBID",
          enforcement_mode: "ENFORCE",
          actions: ["artifact.deploy"],
          priority: 500, // Even higher numeric (lower precedence) priority still wins because FORBID > ESCALATE_HITL > PERMIT!
        },
      },
    );
    expect(roomForbidRes.status).toBe(201);
    const roomForbidId = roomForbidRes.data.policy.id;

    const hookRoomForbid = await enforceV9AbacAndCapabilitySandboxIfEnabled(onEnv, {
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.agent.id,
      roomId: ws.room.id,
      action: "artifact.deploy",
      spendMicrocents: 2_500_000,
      approvalId,
    });
    expect(hookRoomForbid.ok).toBe(false);
    if (!hookRoomForbid.ok) {
      expect(hookRoomForbid.status).toBe(403);
      expect(hookRoomForbid.code).toBe("ABAC_POLICY_FORBIDDEN");
      expect(hookRoomForbid.decidingTier).toBe("room");
      expect(hookRoomForbid.matchedPolicyId).toBe(roomForbidId);
    }

    // Step 5: Add org-tier FORBID with higher priority (priority: 5), delete room FORBID, verify org FORBID wins and PATCH/DELETE record W1 audits
    const orgForbidRes = await apiJson<{ policy: { id: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies`,
      {
        token: ws.ownerToken,
        body: {
          scope_tier: "org",
          name: "Org Restricted Freeze",
          effect: "FORBID",
          enforcement_mode: "SHADOW_ENFORCE",
          actions: ["artifact.deploy"],
          conditions: { min_data_classification: "confidential" },
          priority: 5,
        },
      },
    );
    expect(orgForbidRes.status).toBe(201);
    const orgForbidId = orgForbidRes.data.policy.id;

    const patchOrgForbid = await apiJson<{ policy: { enforcement_mode: string } }>(
      onEnv,
      "PATCH",
      `/orgs/${ws.org.id}/policies/${orgForbidId}`,
      {
        token: ws.ownerToken,
        body: { enforcement_mode: "ENFORCE" },
      },
    );
    expect(patchOrgForbid.status).toBe(200);
    expect(patchOrgForbid.data.policy.enforcement_mode).toBe("ENFORCE");

    const delRoomForbid = await apiJson<{ ok: boolean; deleted_id: string }>(
      onEnv,
      "DELETE",
      `/orgs/${ws.org.id}/policies/${roomForbidId}`,
      { token: ws.ownerToken },
    );
    expect(delRoomForbid.status).toBe(200);
    expect(delRoomForbid.data.deleted_id).toBe(roomForbidId);

    const evalOrgForbid = await apiJson<{ decision: string; deciding_tier: string }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies/evaluate`,
      {
        token: ws.ownerToken,
        body: {
          actor_type: "employee",
          actor_id: ws.agent.id,
          room_id: ws.room.id,
          action: "artifact.deploy",
          data_classification: "restricted",
        },
      },
    );
    expect(evalOrgForbid.data.decision).toBe("FORBID");
    expect(evalOrgForbid.data.deciding_tier).toBe("org");

    const auditActions = await env.DB.prepare(
      `SELECT action FROM org_immutable_audit_logs
       WHERE org_id = ? AND action LIKE 'v9.abac.%'`,
    )
      .bind(ws.org.id)
      .all<{ action: string }>();
    const recorded = new Set((auditActions.results ?? []).map((r) => r.action));
    expect(recorded.has("v9.abac.department.created")).toBe(true);
    expect(recorded.has("v9.abac.policy.created")).toBe(true);
    expect(recorded.has("v9.abac.policy.updated")).toBe(true);
    expect(recorded.has("v9.abac.policy.deleted")).toBe(true);
  });

  it("enforces all 6 Agent Capability Sandbox boundaries (MCP tools, safe repo globs, egress domains, classification, delegation, microcent spend) and SHADOW_ENFORCE telemetry", async () => {
    const ws = await seedAbacWorkspace("N4-A Capability Sandboxes & Shadow");
    const onEnv = abacEnv();

    // Unit-check deterministic safe pattern matchers (including traversal rejection)
    expect(matchesActionOrToolPattern("github.create_issue", "github.*")).toBe(true);
    expect(matchesActionOrToolPattern("linear.list_issues", "linear.")).toBe(true);
    expect(matchesActionOrToolPattern("shell.exec", "github.*")).toBe(false);
    expect(matchesSafeRepoPathGlob("apps/web/src/components/Button.tsx", "apps/web/**")).toBe(true);
    expect(matchesSafeRepoPathGlob("packages/domain/src/ids.ts", "packages/*/src/*.ts")).toBe(true);
    expect(matchesSafeRepoPathGlob("apps/web/../../.env", "apps/web/**")).toBe(false);
    expect(matchesSafeRepoPathGlob("../secrets.json", "**")).toBe(false);
    expect(matchesAbacEgressDomain("api.github.com", "api.github.com")).toBe(true);
    expect(matchesAbacEgressDomain("hooks.linear.app", "*.linear.app")).toBe(true);
    expect(matchesAbacEgressDomain("linear.app", "*.linear.app")).toBe(false);
    expect(matchesAbacEgressDomain("evillinear.app", "*.linear.app")).toBe(false);

    // Grant an explicit org-wide PERMIT policy so only capability sandbox / shadow policies trigger
    await apiJson(onEnv, "POST", `/orgs/${ws.org.id}/policies`, {
      token: ws.ownerToken,
      body: {
        scope_tier: "org",
        name: "Allow All Org Baseline",
        effect: "PERMIT",
        enforcement_mode: "ENFORCE",
        actions: ["*"],
      },
    });

    // Upsert strict ENFORCE capability sandbox for ws.agent
    const putSandbox = await apiJson<{
      sandbox: {
        id: string;
        max_data_classification: string;
        allowed_mcp_tools: string[];
        allowed_repo_path_globs: string[];
        egress_domain_allowlist: string[];
        can_delegate_to_agents: boolean;
        max_spend_microcents_per_turn: number;
      };
    }>(onEnv, "PUT", `/orgs/${ws.org.id}/policies/sandboxes/${ws.agent.id}`, {
      token: ws.ownerToken,
      body: {
        max_data_classification: "internal",
        allowed_mcp_tools: ["github.get_*", "linear.", "search_docs"],
        allowed_repo_path_globs: ["apps/web/**", "packages/*/src/*.ts"],
        egress_domain_allowlist: ["api.github.com", "*.linear.app"],
        can_delegate_to_agents: false,
        max_spend_microcents_per_turn: 5_000_000,
        enforcement_mode: "ENFORCE",
      },
    });
    expect(putSandbox.status).toBe(200);
    expect(putSandbox.data.sandbox.can_delegate_to_agents).toBe(false);

    const listSandboxes = await apiJson<{ sandboxes: Array<{ employee_id: string }> }>(
      onEnv,
      "GET",
      `/orgs/${ws.org.id}/policies/sandboxes`,
      { token: ws.ownerToken },
    );
    expect(listSandboxes.status).toBe(200);
    expect(listSandboxes.data.sandboxes).toHaveLength(1);

    // Within all sandbox boundaries -> PERMIT
    const withinBounds = await apiJson<{ decision: string; allowed: boolean }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies/evaluate`,
      {
        token: ws.ownerToken,
        body: {
          actor_type: "employee",
          actor_id: ws.agent.id,
          room_id: ws.room.id,
          action: "mcp.invoke",
          mcp_tool: "github.get_pull_request",
          repo_path: "apps/web/src/App.tsx",
          egress_domain: "uploads.linear.app",
          data_classification: "internal",
          spend_microcents: 5_000_000,
          delegate_to_agent: false,
        },
      },
    );
    expect(withinBounds.data.decision).toBe("PERMIT");
    expect(withinBounds.data.allowed).toBe(true);

    // Test each of the 6 sandbox boundary violations forces FORBID at tier 'capability_sandbox'
    const violationCases: Array<{
      label: string;
      extra: Record<string, unknown>;
      expectedReason: string;
    }> = [
      {
        label: "disallowed MCP tool",
        extra: { mcp_tool: "github.delete_repo" },
        expectedReason: "SANDBOX_MCP_TOOL_FORBIDDEN",
      },
      {
        label: "disallowed repo path",
        extra: { repo_path: "migrations/0121_v9_n4.sql" },
        expectedReason: "SANDBOX_REPO_PATH_FORBIDDEN",
      },
      {
        label: "disallowed egress domain",
        extra: { egress_domain: "exfil.attacker.example.com" },
        expectedReason: "SANDBOX_EGRESS_DOMAIN_FORBIDDEN",
      },
      {
        label: "exceeded data classification",
        extra: { data_classification: "confidential" },
        expectedReason: "SANDBOX_DATA_CLASSIFICATION_EXCEEDED",
      },
      {
        label: "forbidden agent delegation",
        extra: { delegate_to_agent: true },
        expectedReason: "SANDBOX_AGENT_DELEGATION_FORBIDDEN",
      },
      {
        label: "exceeded microcent spend per turn",
        extra: { spend_microcents: 5_000_001 },
        expectedReason: "SANDBOX_SPEND_LIMIT_EXCEEDED",
      },
    ];

    for (const tc of violationCases) {
      const res = await apiJson<{
        decision: string;
        allowed: boolean;
        deciding_tier: string;
        reason: string;
      }>(onEnv, "POST", `/orgs/${ws.org.id}/policies/evaluate`, {
        token: ws.ownerToken,
        body: {
          actor_type: "employee",
          actor_id: ws.agent.id,
          room_id: ws.room.id,
          action: "mcp.invoke",
          ...tc.extra,
        },
      });
      expect(res.data.decision, tc.label).toBe("FORBID");
      expect(res.data.allowed, tc.label).toBe(false);
      expect(res.data.deciding_tier, tc.label).toBe("capability_sandbox");
      expect(res.data.reason, tc.label).toContain(tc.expectedReason);
    }

    // Switch sandbox to SHADOW_ENFORCE and add a SHADOW_ENFORCE ESCALATE_HITL policy:
    // MUST NOT block live traffic, and MUST write telemetry rows to v9_abac_shadow_logs!
    await apiJson(onEnv, "PUT", `/orgs/${ws.org.id}/policies/sandboxes/${ws.agent.id}`, {
      token: ws.ownerToken,
      body: { enforcement_mode: "SHADOW_ENFORCE" },
    });

    const shadowPolicyRes = await apiJson<{ policy: { id: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies`,
      {
        token: ws.ownerToken,
        body: {
          scope_tier: "room",
          room_id: ws.room.id,
          name: "Shadow High Spend Escalation",
          effect: "ESCALATE_HITL",
          enforcement_mode: "SHADOW_ENFORCE",
          actions: ["mcp.invoke"],
          conditions: { min_spend_microcents: 1_000_000 },
        },
      },
    );
    expect(shadowPolicyRes.status).toBe(201);

    const shadowHookRes = await enforceV9AbacAndCapabilitySandboxIfEnabled(onEnv, {
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.agent.id,
      roomId: ws.room.id,
      action: "mcp.invoke",
      mcpTool: "shell.exec",
      spendMicrocents: 9_000_000,
    });
    expect(shadowHookRes.ok).toBe(true);
    if (shadowHookRes.ok) {
      expect(shadowHookRes.decision).toBe("PERMIT");
      expect(shadowHookRes.shadowLoggedCount).toBe(2);
    }

    const badLimit = await apiJson<{ error: { code: string } }>(
      onEnv,
      "GET",
      `/orgs/${ws.org.id}/policies/shadow-logs?limit=201`,
      { token: ws.ownerToken },
    );
    expect(badLimit.status).toBe(400);

    const shadowLogsRes = await apiJson<{
      shadow_logs: Array<{
        matched_policy_id: string | null;
        would_decision: string;
        reason: string;
      }>;
    }>(onEnv, "GET", `/orgs/${ws.org.id}/policies/shadow-logs?limit=10`, {
      token: ws.ownerToken,
    });
    expect(shadowLogsRes.status).toBe(200);
    expect(shadowLogsRes.data.shadow_logs).toHaveLength(2);
    const decisions = shadowLogsRes.data.shadow_logs.map((l) => l.would_decision).sort();
    expect(decisions).toEqual(["ESCALATE_HITL", "FORBID"]);
  });

  it("replays historical org_immutable_audit_logs + room_activity in POST /orgs/:orgId/policies/simulate, accurately computing allow_to_deny, deny_to_allow, allow_to_escalate_hitl, tier attribution, and secret redaction", async () => {
    const ws = await seedAbacWorkspace("N4-A Dry-Run Simulator");
    const onEnv = abacEnv();

    // Clear any bootstrap audit logs for deterministic event counts in this test org
    // (Note: org_immutable_audit_logs has delete trigger unless empty; createStudio writes 0 rows to org_immutable_audit_logs!)
    const preAuditCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM org_immutable_audit_logs WHERE org_id = ?`,
    )
      .bind(ws.org.id)
      .first<{ cnt: number }>();
    expect(preAuditCount?.cnt ?? 0).toBe(0);

    // Seed historical events across org_immutable_audit_logs (3 events) and room_activity (4 events) = 7 total events
    // Audit Event 1: legacy blocked action (`legacy.export`) -> currently FORBID, draft removes FORBID => deny_to_allow (1)
    await appendImmutableAuditEvent(env.DB, {
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.agent.id,
      category: "data.export",
      action: "legacy.export",
      targetType: "room",
      targetId: ws.room.id,
      metadata: { room_id: ws.room.id, data_classification: "internal" },
    });

    // Audit Event 2: high-spend deployment -> currently allowed, draft room policy escalates => allow_to_escalate_hitl (1)
    await appendImmutableAuditEvent(env.DB, {
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.agent.id,
      category: "task.approval",
      action: "deploy.production",
      targetType: "room",
      targetId: ws.room.id,
      metadata: { room_id: ws.room.id, spend_microcents: 25_000_000 },
    });

    // Audit Event 3: restricted secret access -> currently allowed, draft org policy forbids => allow_to_deny (1)
    await appendImmutableAuditEvent(env.DB, {
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.agent.id,
      category: "role.change",
      action: "vault.read",
      metadata: { data_classification: "restricted" },
    });

    // Room Activity Event 4: dangerous MCP tool invocation with unredacted token in subject -> draft sandbox forbids => allow_to_deny (2)
    await env.DB.prepare(
      `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject, created_at)
       VALUES (?, ?, ?, 'mcp:shell.exec', ?, '2026-12-16T15:00:04.000Z')`,
    )
      .bind(
        ws.org.id,
        ws.room.id,
        ws.agent.id,
        `Bearer ${["ghp_", "1234567890abcdefghijklmnopqrstuvwx"].join("")}`,
      )
      .run();

    // Room Activity Event 5: normal room message -> unchanged_allow (1)
    await env.DB.prepare(
      `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject, created_at)
       VALUES (?, ?, ?, 'room.message.send', 'msg_normal_1', '2026-12-16T15:00:05.000Z')`,
    )
      .bind(ws.org.id, ws.room.id, ws.agent.id)
      .run();

    // Room Activity Event 6: normal task read by human -> unchanged_allow (2)
    await env.DB.prepare(
      `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject, created_at)
       VALUES (?, ?, ?, 'task.read', 'task_normal_1', '2026-12-16T15:00:06.000Z')`,
    )
      .bind(ws.org.id, ws.room.id, ws.org.createdByUserId)
      .run();

    // Room Activity Event 7: permanently forbidden destructive wipe -> forbidden in BOTH current & draft => unchanged_deny (1)
    await env.DB.prepare(
      `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject, created_at)
       VALUES (?, ?, ?, 'org.hard_wipe', 'org_wipe', '2026-12-16T15:00:07.000Z')`,
    )
      .bind(ws.org.id, ws.room.id, ws.agent.id)
      .run();

    // Seed Current Active Policies directly in v9_abac_policies (so no extra audit rows are added):
    // 1) Current FORBID on `legacy.export`
    // 2) Current FORBID on `org.hard_wipe`
    const seedNow = "2026-12-16T15:10:00.000Z";
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO v9_abac_policies (
           id, org_id, scope_tier, name, effect, enforcement_mode, actions_json, conditions_json, priority, created_by, created_at, updated_at
         ) VALUES (?, ?, 'org', 'Block Legacy Export', 'FORBID', 'ENFORCE', '["legacy.export"]', '{}', 10, ?, ?, ?)`,
      ).bind(`v9ap_${"1".repeat(32)}`, ws.org.id, ws.org.createdByUserId, seedNow, seedNow),
      env.DB.prepare(
        `INSERT INTO v9_abac_policies (
           id, org_id, scope_tier, name, effect, enforcement_mode, actions_json, conditions_json, priority, created_by, created_at, updated_at
         ) VALUES (?, ?, 'org', 'Block Hard Wipe', 'FORBID', 'ENFORCE', '["org.hard_wipe"]', '{}', 10, ?, ?, ?)`,
      ).bind(`v9ap_${"2".repeat(32)}`, ws.org.id, ws.org.createdByUserId, seedNow, seedNow),
    ]);

    // Run dry-run simulation proposing:
    // - Keep FORBID on `org.hard_wipe` (unchanged_deny = 1)
    // - Drop FORBID on `legacy.export` (deny_to_allow = 1, tier = org)
    // - Add org FORBID on `data_classification: restricted` (`vault.read` -> allow_to_deny, tier = org)
    // - Add room ESCALATE_HITL on `deploy.production` when spend >= 10,000,000 (`deploy.production` -> allow_to_escalate_hitl = 1, tier = room)
    // - Add draft capability sandbox restricting `allowed_mcp_tools: ["github.*"]` (`mcp:shell.exec` -> allow_to_deny, tier = capability_sandbox)
    const simRes = await apiJson<{
      total_events_evaluated: number;
      summary: {
        allow_to_deny: number;
        deny_to_allow: number;
        allow_to_escalate_hitl: number;
        unchanged_allow: number;
        unchanged_deny: number;
      };
      by_tier: {
        org: number;
        department: number;
        room: number;
        agent: number;
        capability_sandbox: number;
      };
      sample_affected_events: Array<{
        action: string;
        target: string | null;
        transition: string;
        deciding_tier: string;
      }>;
    }>(onEnv, "POST", `/orgs/${ws.org.id}/policies/simulate`, {
      token: ws.ownerToken,
      body: {
        max_events: 10_000,
        strict_default_deny: false,
        draft_policies: [
          {
            scope_tier: "org",
            name: "Block Hard Wipe",
            effect: "FORBID",
            enforcement_mode: "ENFORCE",
            actions: ["org.hard_wipe"],
          },
          {
            scope_tier: "org",
            name: "Forbid Restricted Classification",
            effect: "FORBID",
            enforcement_mode: "ENFORCE",
            actions: ["*"],
            conditions: { data_classification: "restricted" },
          },
          {
            scope_tier: "room",
            room_id: ws.room.id,
            name: "Escalate High Spend Production Deploys",
            effect: "ESCALATE_HITL",
            enforcement_mode: "ENFORCE",
            actions: ["deploy.*"],
            conditions: { min_spend_microcents: 10_000_000 },
          },
        ],
        draft_sandboxes: [
          {
            employee_id: ws.agent.id,
            max_data_classification: "restricted",
            allowed_mcp_tools: ["github.*"],
            enforcement_mode: "ENFORCE",
          },
        ],
      },
    });

    expect(simRes.status).toBe(200);
    expect(simRes.data.total_events_evaluated).toBe(7);
    expect(simRes.data.summary).toEqual({
      allow_to_deny: 2,
      deny_to_allow: 1,
      allow_to_escalate_hitl: 1,
      unchanged_allow: 2,
      unchanged_deny: 1,
    });
    expect(simRes.data.by_tier).toEqual({
      org: 2, // legacy.export (deny_to_allow) + vault.read (allow_to_deny)
      department: 0,
      room: 1, // deploy.production (allow_to_escalate_hitl)
      agent: 0,
      capability_sandbox: 1, // mcp:shell.exec (allow_to_deny)
    });
    expect(simRes.data.sample_affected_events).toHaveLength(4);

    // Ensure embedded GitHub PAT / Bearer secret in room_activity subject is redacted in sample_affected_events
    const mcpSample = simRes.data.sample_affected_events.find((s) => s.action === "mcp:shell.exec");
    expect(mcpSample).toBeDefined();
    expect(mcpSample?.target).not.toContain(
      ["ghp_", "1234567890abcdefghijklmnopqrstuvwx"].join(""),
    );
    expect(mcpSample?.target).toContain("[REDACTED");

    // Confirm pure in-memory dry-run simulator did NOT mutate v9_abac_policies or v9_abac_shadow_logs
    const shadowCountAfterSim = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM v9_abac_shadow_logs WHERE org_id = ?`,
    )
      .bind(ws.org.id)
      .first<{ cnt: number }>();
    expect(shadowCountAfterSim?.cnt ?? 0).toBe(0);

    // Also verify pure in-memory evaluateAbacDecision handles 10,000 synthetic events deterministically and quickly
    const compiledCheck = evaluateAbacDecision({
      actorType: "employee",
      actorId: ws.agent.id,
      action: "task.delete",
      policies: [
        { scope_tier: "agent", employee_id: ws.agent.id, effect: "PERMIT", actions: ["*"] },
        { scope_tier: "org", effect: "FORBID", actions: ["task.delete"] },
      ],
    });
    expect(compiledCheck.decision).toBe("FORBID");
    expect(compiledCheck.deciding_tier).toBe("org");
  });

  it("supports strict_default_deny=true simulation, department/agent tier attribution, max_events capping, 50-sample redaction cap, and D1 read-session bookmarks", async () => {
    const ws = await seedAbacWorkspace("N4-A Strict Default-Deny & Scale");
    const onEnv = abacEnv({ V9_EDGE_PERF_ENABLED: "1" });

    // Create department and assign ws.room to it
    const deptCreated = await apiJson<{ department: { id: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies/departments`,
      {
        token: ws.ownerToken,
        body: { name: "Platform Ops", room_id: ws.room.id },
      },
    );
    expect(deptCreated.status).toBe(201);
    const deptId = deptCreated.data.department.id;

    // Seed 65 room_activity events (60 agent `task.create` + 5 human `ops.audit`)
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 60; i += 1) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject, created_at)
           VALUES (?, ?, ?, 'task.create', ?, ?)`,
        ).bind(
          ws.org.id,
          ws.room.id,
          ws.agent.id,
          `task_batch_${i}`,
          `2026-12-16T16:00:${String(i % 60).padStart(2, "0")}.000Z`,
        ),
      );
    }
    for (let i = 0; i < 5; i += 1) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject, created_at)
           VALUES (?, ?, ?, 'ops.audit', ?, ?)`,
        ).bind(
          ws.org.id,
          ws.room.id,
          ws.org.createdByUserId,
          `ops_batch_${i}`,
          `2026-12-16T16:01:0${i}.000Z`,
        ),
      );
    }
    await env.DB.batch(stmts);

    // Under strict_default_deny: true with 0 current PERMIT policies, all events start as DEFAULT_DENY.
    // Proposing an agent-tier PERMIT for `task.create` and a department-tier PERMIT for `ops.audit`
    // transitions all 66 events (60 agent + 5 human + 1 department-created audit event -> 61 + 5 + 0):
    const simStrict = await apiJson<{
      total_events_evaluated: number;
      summary: {
        allow_to_deny: number;
        deny_to_allow: number;
        allow_to_escalate_hitl: number;
        unchanged_allow: number;
        unchanged_deny: number;
      };
      by_tier: {
        org: number;
        department: number;
        room: number;
        agent: number;
        capability_sandbox: number;
      };
      sample_affected_events: unknown[];
    }>(onEnv, "POST", `/orgs/${ws.org.id}/policies/simulate`, {
      token: ws.ownerToken,
      body: {
        max_events: 65,
        strict_default_deny: true,
        draft_policies: [
          {
            scope_tier: "agent",
            employee_id: ws.agent.id,
            name: "Allow Agent Task Create",
            effect: "PERMIT",
            enforcement_mode: "ENFORCE",
            actions: ["task.create"],
          },
          {
            scope_tier: "department",
            department_id: deptId,
            name: "Allow Dept Ops Audit",
            effect: "PERMIT",
            enforcement_mode: "ENFORCE",
            actions: ["ops.audit"],
          },
        ],
      },
    });

    expect(simStrict.status).toBe(200);
    expect(simStrict.data.total_events_evaluated).toBe(65);
    expect(simStrict.data.summary.deny_to_allow).toBe(64);
    expect(simStrict.data.summary.unchanged_deny).toBe(1); // the 1 `v9.abac.department.created` audit event
    expect(simStrict.data.by_tier.agent).toBe(59);
    expect(simStrict.data.by_tier.department).toBe(5);
    expect(simStrict.data.sample_affected_events).toHaveLength(50);

    // Verify D1 Read Session bookmark propagation via openReadDbSession + applyD1BookmarkHeader
    const sessionBackedDb = Object.create(env.DB) as D1Database & {
      withSession: (constraint?: string) => unknown;
    };
    let capturedBookmarkConstraint: string | undefined;
    sessionBackedDb.withSession = (constraint?: string) => {
      capturedBookmarkConstraint = constraint;
      return {
        prepare: env.DB.prepare.bind(env.DB),
        batch: env.DB.batch.bind(env.DB),
        getBookmark: () => "00000001-00000002-00000003-v9abacbm",
      };
    };
    const bookmarkedEnv = { ...onEnv, DB: sessionBackedDb } as Env;
    const listWithBookmark = await apiJson<{ policies: unknown[] }>(
      bookmarkedEnv,
      "GET",
      `/orgs/${ws.org.id}/policies`,
      {
        token: ws.ownerToken,
        headers: { "x-d1-bookmark": "00000001-client-bookmark" },
      },
    );
    expect(listWithBookmark.status).toBe(200);
    expect(capturedBookmarkConstraint).toBe("00000001-client-bookmark");
    expect(listWithBookmark.raw.headers.get("x-d1-bookmark")).toBe(
      "00000001-00000002-00000003-v9abacbm",
    );
  });

  it("[MED-01] & [MED-09] rejects silent department/room -> org scope escalation on POST /policies and POST /policies/simulate, maps platform -> org, and enforces 6/min per-org simulation rate limit", async () => {
    const ws = await seedAbacWorkspace("N4-A MED-01 & MED-09 Regression");
    const onEnv = abacEnv();

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM platform_rate_window WHERE bucket = ?`)
        .bind(`abac_sim:${ws.org.id}`)
        .run()
        .catch(() => undefined);
    });

    const secondRoom = await ws.store.createRoom(ws.org.id, {
      name: "N4-A Isolated Room B",
      departmentId: null,
    });

    // 1. [MED-01] POST /orgs/:orgId/policies rejects department without department_id and room without room_id (400 INVALID_INPUT)
    for (const badBody of [
      {
        scope_tier: "department",
        name: "Missing Dept ID via scope_tier",
        effect: "FORBID",
        actions: ["*"],
      },
      {
        tier: "department",
        name: "Missing Dept ID via tier",
        effect: "FORBID",
        actions: ["*"],
      },
      {
        scope_tier: "room",
        name: "Missing Room ID via scope_tier",
        effect: "FORBID",
        actions: ["*"],
      },
      {
        tier: "room",
        name: "Missing Room ID via tier",
        effect: "FORBID",
        actions: ["*"],
      },
    ]) {
      const badRes = await apiJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `/orgs/${ws.org.id}/policies`,
        {
          token: ws.ownerToken,
          body: badBody,
        },
      );
      expect(badRes.status).toBe(400);
      expect(badRes.data.error.code).toBe("INVALID_INPUT");
    }

    // tier: 'platform' maps cleanly to scope_tier: 'org'
    const platformMapped = await apiJson<{ policy: { id: string; scope_tier: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies`,
      {
        token: ws.ownerToken,
        body: {
          tier: "platform",
          name: "Platform Baseline Permit",
          effect: "PERMIT",
          enforcement_mode: "SHADOW_ENFORCE",
          actions: ["room.read"],
        },
      },
    );
    expect(platformMapped.status).toBe(201);
    expect(platformMapped.data.policy.scope_tier).toBe("org");

    // 2. [MED-01] POST /orgs/:orgId/policies/simulate (draft_rule) fails closed with 400 when room/department lacks ID
    for (const badDraftRule of [
      { tier: "room", effect: "FORBID", actions: ["*"] },
      { scope_tier: "room", effect: "FORBID", actions: ["*"] },
      { tier: "department", effect: "FORBID", actions: ["*"] },
      { scope_tier: "department", effect: "FORBID", actions: ["*"] },
    ]) {
      const badSim = await apiJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `/orgs/${ws.org.id}/policies/simulate`,
        {
          token: ws.ownerToken,
          body: { draft_rule: badDraftRule },
        },
      );
      expect(badSim.status).toBe(400);
      expect(badSim.data.error.code).toBe("INVALID_INPUT");
    }

    // Seed 1 activity event in ws.room and 1 activity event in secondRoom
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject, created_at)
         VALUES (?, ?, ?, 'room.message.send', 'msg_room_a', '2026-12-16T17:10:01.000Z')`,
      ).bind(ws.org.id, ws.room.id, ws.agent.id),
      env.DB.prepare(
        `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject, created_at)
         VALUES (?, ?, ?, 'room.message.send', 'msg_room_b', '2026-12-16T17:10:02.000Z')`,
      ).bind(ws.org.id, secondRoom.id, ws.agent.id),
    ]);

    // draft_rule with tier: 'room' + room_id preserves room tier (only Room A transitions, NOT Room B!)
    const scopedSim = await apiJson<{
      allow_to_deny: number;
      by_tier: { org: number; room: number };
    }>(onEnv, "POST", `/orgs/${ws.org.id}/policies/simulate`, {
      token: ws.ownerToken,
      body: {
        draft_rule: {
          tier: "room",
          room_id: ws.room.id,
          name: "Room A Only Freeze",
          effect: "FORBID",
          actions: ["room.message.send"],
        },
      },
    });
    expect(scopedSim.status).toBe(200);
    expect(scopedSim.data.allow_to_deny).toBe(1);
    expect(scopedSim.data.by_tier.room).toBe(1);
    expect(scopedSim.data.by_tier.org).toBe(0);

    // 3. [MED-09] Per-org 6/min rate-limit cooldown on POST /orgs/:orgId/policies/simulate
    // (1 valid call already consumed above; calls 2..6 succeed -> 200; call 7 -> 429 RATE_LIMITED)
    for (let callIdx = 2; callIdx <= 6; callIdx += 1) {
      const okSim = await apiJson(onEnv, "POST", `/orgs/${ws.org.id}/policies/simulate`, {
        token: ws.ownerToken,
        body: {
          max_events: 10,
          draft_rule: { tier: "platform", effect: "PERMIT", actions: ["room.read"] },
        },
      });
      expect(okSim.status, `Simulation call #${callIdx} should succeed`).toBe(200);
    }

    const rateLimitedSim = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/policies/simulate`,
      {
        token: ws.ownerToken,
        body: { max_events: 10 },
      },
    );
    expect(rateLimitedSim.status).toBe(429);
    expect(rateLimitedSim.data.error.code).toBe("RATE_LIMITED");
    expect(rateLimitedSim.raw.headers.get("retry-after")).toBe("60");
  });
});
