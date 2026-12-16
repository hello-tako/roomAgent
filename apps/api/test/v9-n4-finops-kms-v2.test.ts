import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished } from "vitest";
import worker from "../src/index";
import { COOKIE_SESSION_NAME, CSRF_COOKIE_NAME } from "../src/http-principal";
import {
  calculateModelCostMicrocents,
  decryptOrgEnvelopeV2,
  encryptOrgEnvelopeV2,
  KmsEnvelopeError,
  type NormalizedV9DepartmentBudget,
  type SerializedV9CircuitBreakerTrip,
  type V9FinopsMicrocentLedgerRow,
  type V9ModelPricingCatalogEntry,
} from "../src/v9-finops-kms-v2";
import { verifyImmutableAuditChain } from "../src/w1-audit-log";
import { protectSigningSecret } from "../src/webhooks-route";
import { agentStub, createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const TEST_MASTER_KEK = "placeholder-v9-n4-kms-master-kek-32chars!";
const TEST_WEBHOOK_KEY = "placeholder-v9-n4-webhook-enc-key-32chars";

function n4FinopsKmsEnv(overrides: Record<string, unknown> = {}): Env {
  const base: Record<string, unknown> = {
    ...env,
    V7_GATEWAY_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W2_COST_GUARD_ENABLED: "1",
    V9_EDGE_PERF_ENABLED: "1",
    V9_FINOPS_ROUTER_KMS_V2_ENABLED: "1",
    AUDIT_CHAIN_KEY: "placeholder-v9-n4-audit-chain-hmac-key-32",
    KMS_MASTER_KEK: TEST_MASTER_KEK,
    WEBHOOK_ENCRYPTION_KEY: TEST_WEBHOOK_KEY,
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

async function seedFinopsWorkspace(label: string) {
  const { store, org } = await createStudio(label);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const orgDo = organizationStub(org.id);

  const ownerIssued = await orgDo.issueHumanSession({
    ...owner,
    ttlSeconds: 3600,
  });
  const ownerToken = ownerIssued.token!;

  const department = await store.createDepartment(org.id, {
    name: `${label} Engineering`,
    parentDepartmentId: null,
  });

  const room = await store.createRoom(org.id, {
    name: `${label} FinOps Room`,
    departmentId: department.id,
  });

  const empRole = await store.getRoleByCode(org.id, "employee");
  if (!empRole) throw new Error("Missing built-in employee role");

  const provisionAgent = async (name: string) => {
    const agent = await hire(store, org.id, name);
    await orgDo.adoptEmployee({ ...owner, employeeId: agent.id });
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
      scopes: ["room.read", "room.message.send", "task.create", "task.read", "task.accept"],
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
    return { agent, token: redeemed.token };
  };

  const agentA = await provisionAgent(`${label} Agent A`);
  const agentB = await provisionAgent(`${label} Agent B`);

  onTestFinished(async () => {
    await env.DB.prepare(`DELETE FROM v9_circuit_breaker_trips WHERE org_id = ?`)
      .bind(org.id)
      .run();
    await env.DB.prepare(`DELETE FROM v9_finops_microcent_ledger WHERE org_id = ?`)
      .bind(org.id)
      .run();
    await env.DB.prepare(`DELETE FROM v9_department_budgets WHERE org_id = ?`).bind(org.id).run();
    await env.DB.prepare(`DELETE FROM v9_org_kms_deks WHERE org_id = ?`).bind(org.id).run();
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
    ownerToken,
    department,
    room,
    agentA: agentA.agent,
    agentAToken: agentA.token,
    agentB: agentB.agent,
    agentBToken: agentB.token,
  };
}

describe("Wave N4-B: FinOps Microcent Ledger, Real-Time Model Router, Circuit-Breaker & 2-Tier KMS v2", () => {
  it("returns 404 FEATURE_DISABLED across all FinOps & KMS v2 endpoints when V9_FINOPS_ROUTER_KMS_V2_ENABLED='0' while keeping W2 cost guard intact", async () => {
    const ws = await seedFinopsWorkspace("N4B Flag Off");
    const offEnv = n4FinopsKmsEnv({ V9_FINOPS_ROUTER_KMS_V2_ENABLED: "0" });

    const gatedRoutes: Array<[string, string, unknown?]> = [
      ["GET", `/orgs/${ws.org.id}/finops/summary`],
      [
        "PUT",
        `/orgs/${ws.org.id}/finops/catalog/custom-model`,
        {
          provider: "anthropic",
          tier: "economy",
          input_microcents_per_1m: 10_000_000,
          output_microcents_per_1m: 40_000_000,
        },
      ],
      [
        "PUT",
        `/orgs/${ws.org.id}/finops/department-budgets/${ws.department.id}`,
        {
          monthly_limit_microcents: 100_000_000,
          daily_limit_microcents: 20_000_000,
        },
      ],
      [
        "POST",
        `/orgs/${ws.org.id}/finops/route`,
        {
          room_id: ws.room.id,
          employee_id: ws.agentA.id,
          requested_model: "claude-sonnet-4-6",
        },
      ],
      ["POST", `/orgs/${ws.org.id}/finops/circuit-breaker/cbt_${"0".repeat(32)}/reset`, {}],
      ["GET", `/orgs/${ws.org.id}/security/kms`],
      ["POST", `/orgs/${ws.org.id}/security/kms/rotate`, {}],
      [
        "POST",
        `/orgs/${ws.org.id}/security/kms/shred`,
        { confirm_org_id: ws.org.id, reason: "test off" },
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

    // Existing W2 cost guard routes remain operational when V9_FINOPS_ROUTER_KMS_V2_ENABLED="0".
    const w2Res = await apiJson<{ estimated_cents: number; allowed: boolean }>(
      offEnv,
      "POST",
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/cost/estimate`,
      {
        token: ws.ownerToken,
        body: {
          provider: "anthropic",
          model: "claude-sonnet",
          input_tokens: 1000,
          output_tokens: 500,
        },
      },
    );
    expect(w2Res.status).toBe(200);
    expect(w2Res.data.allowed).toBe(true);
  });

  it("enforces __Host-kumiro_session cookie + CSRF parity, 403 ORG_ABUSE_LOCKED, 413 PAYLOAD_TOO_LARGE, and D1 read session bookmarks", async () => {
    const ws = await seedFinopsWorkspace("N4B Cookie CSRF Abuse");
    const onEnv = n4FinopsKmsEnv();

    const cookieLogin = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${ws.org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: `Bearer ${ws.ownerToken}` },
      }),
      onEnv,
      ctx,
    );
    expect(cookieLogin.status).toBe(200);
    const sessionCookie = extractSetCookieValue(cookieLogin, COOKIE_SESSION_NAME);
    const csrfCookie = extractSetCookieValue(cookieLogin, CSRF_COOKIE_NAME);
    const cookieHeader = `${COOKIE_SESSION_NAME}=${sessionCookie}; ${CSRF_COOKIE_NAME}=${csrfCookie}`;

    // Cookie GET without CSRF token succeeds.
    const summaryCookieGet = await apiJson<{ catalog: V9ModelPricingCatalogEntry[] }>(
      onEnv,
      "GET",
      `/orgs/${ws.org.id}/finops/summary`,
      { headers: { cookie: cookieHeader } },
    );
    expect(summaryCookieGet.status).toBe(200);
    expect(summaryCookieGet.data.catalog.length).toBeGreaterThanOrEqual(7);

    // Cookie PUT without x-csrf-token is rejected with 403 CSRF_INVALID.
    const missingCsrf = await apiJson<{ error: { code: string } }>(
      onEnv,
      "PUT",
      `/orgs/${ws.org.id}/finops/department-budgets/${ws.department.id}`,
      {
        headers: { cookie: cookieHeader },
        body: {
          monthly_limit_microcents: 50_000_000,
          daily_limit_microcents: 10_000_000,
        },
      },
    );
    expect(missingCsrf.status).toBe(403);
    expect(missingCsrf.data.error.code).toBe("CSRF_INVALID");

    // Cookie PUT with matching double-submit x-csrf-token succeeds.
    const validCsrf = await apiJson<{ department_budget: NormalizedV9DepartmentBudget }>(
      onEnv,
      "PUT",
      `/orgs/${ws.org.id}/finops/department-budgets/${ws.department.id}`,
      {
        headers: { cookie: cookieHeader, "x-csrf-token": csrfCookie },
        body: {
          monthly_limit_microcents: 50_000_000,
          daily_limit_microcents: 10_000_000,
          soft_downgrade_pct: 70,
          hard_stop_pct: 100,
        },
      },
    );
    expect(validCsrf.status).toBe(200);
    expect(validCsrf.data.department_budget.monthly_limit_microcents).toBe(50_000_000);

    // Oversized body (> 65_536 bytes) fails closed with 413 PAYLOAD_TOO_LARGE.
    const oversized = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/finops/route`,
      {
        token: ws.ownerToken,
        body: JSON.stringify({
          room_id: ws.room.id,
          employee_id: ws.agentA.id,
          requested_model: "claude-sonnet-4-6",
          padding: "x".repeat(70_000),
        }),
      },
    );
    expect(oversized.status).toBe(413);
    expect(oversized.data.error.code).toBe("PAYLOAD_TOO_LARGE");

    // Verify D1 read replication session bookmark propagation on GET /finops/summary and GET /security/kms.
    const dbWithSession = Object.create(env.DB) as D1Database & {
      withSession: (bookmark?: string) => {
        prepare: D1Database["prepare"];
        batch: D1Database["batch"];
        getBookmark: () => string;
      };
    };
    let capturedBookmarkArg: string | undefined;
    dbWithSession.withSession = (bookmark?: string) => {
      capturedBookmarkArg = bookmark;
      return {
        prepare: env.DB.prepare.bind(env.DB),
        batch: env.DB.batch.bind(env.DB),
        getBookmark: () => "v9-n4-finops-bmk-0001",
      };
    };
    const sessionEnv = n4FinopsKmsEnv({ DB: dbWithSession });
    const summaryBmk = await apiJson(sessionEnv, "GET", `/orgs/${ws.org.id}/finops/summary`, {
      token: ws.ownerToken,
      headers: { "x-d1-bookmark": "client-bmk-1234" },
    });
    expect(summaryBmk.status).toBe(200);
    expect(capturedBookmarkArg).toBe("client-bmk-1234");
    expect(summaryBmk.raw.headers.get("x-d1-bookmark")).toBe("v9-n4-finops-bmk-0001");

    // Enforce 403 ORG_ABUSE_LOCKED across FinOps and KMS routes when org is abuse-locked.
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at)
       VALUES (?, 1, 'Automated FinOps abuse test', 'ops@kumiro.test', ?)
       ON CONFLICT(org_id) DO UPDATE SET locked = 1`,
    )
      .bind(ws.org.id, new Date().toISOString())
      .run();

    const lockedSummary = await apiJson<{ error: { code: string } }>(
      onEnv,
      "GET",
      `/orgs/${ws.org.id}/finops/summary`,
      { token: ws.ownerToken },
    );
    expect(lockedSummary.status).toBe(403);
    expect(lockedSummary.data.error.code).toBe("ORG_ABUSE_LOCKED");

    const lockedKms = await apiJson<{ error: { code: string } }>(
      onEnv,
      "GET",
      `/orgs/${ws.org.id}/security/kms`,
      { token: ws.ownerToken },
    );
    expect(lockedKms.status).toBe(403);
    expect(lockedKms.data.error.code).toBe("ORG_ABUSE_LOCKED");
  });

  it("calculates exact microcent ledger entries, distinguishes gateway_verified vs self_reported_byok, and fails closed on unknown models", async () => {
    const ws = await seedFinopsWorkspace("N4B Microcent Accuracy");
    const onEnv = n4FinopsKmsEnv();
    const customModelId = `kumiro-n4-custom-${crypto.randomUUID().slice(0, 8)}`;
    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM v9_model_pricing_catalog WHERE model_id = ?`)
        .bind(customModelId)
        .run();
    });

    // Direct helper check: $3.00 / 1M = 300,000,000 microcents, $15.00 / 1M = 1,500,000,000 microcents.
    expect(
      calculateModelCostMicrocents(
        {
          input_microcents_per_1m: 300_000_000,
          output_microcents_per_1m: 1_500_000_000,
        },
        12_500,
        4_000,
      ),
    ).toBe(9_750_000); // 12500*300 + 4000*1500 = 3,750,000 + 6,000,000 = 9,750,000 microcents (9.75 cents)

    // Unknown model fails closed with 400 UNKNOWN_MODEL_PRICING.
    const unknownRes = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/finops/route`,
      {
        token: ws.agentAToken,
        employeeId: ws.agentA.id,
        body: {
          room_id: ws.room.id,
          employee_id: ws.agentA.id,
          requested_model: customModelId,
          input_tokens: 1_000,
          output_tokens: 500,
        },
      },
    );
    expect(unknownRes.status).toBe(400);
    expect(unknownRes.data.error.code).toBe("UNKNOWN_MODEL_PRICING");

    // Register custom model in v9_model_pricing_catalog.
    const registerCatalog = await apiJson<{ model: V9ModelPricingCatalogEntry }>(
      onEnv,
      "PUT",
      `/orgs/${ws.org.id}/finops/catalog/${customModelId}`,
      {
        token: ws.ownerToken,
        body: {
          provider: "openai",
          tier: "balanced",
          input_microcents_per_1m: 50_000_000, // $0.50 / 1M -> 50 microcents/tok
          output_microcents_per_1m: 200_000_000, // $2.00 / 1M -> 200 microcents/tok
          downgrade_model_id: "gpt-5.4-mini",
        },
      },
    );
    expect(registerCatalog.status).toBe(200);
    expect(registerCatalog.data.model.is_override).toBe(true);

    // 1. gateway_verified turn on claude-sonnet-4-6: 10,000 in (3,000,000) + 2,000 out (3,000,000) = 6,000,000 microcents.
    const gwTurn = await apiJson<{
      routed_model: string;
      downgraded: boolean;
      cost_microcents: number;
      attestation_kind: string;
      ledger_entry: V9FinopsMicrocentLedgerRow;
    }>(onEnv, "POST", `/orgs/${ws.org.id}/finops/route`, {
      token: ws.ownerToken,
      body: {
        room_id: ws.room.id,
        employee_id: ws.agentA.id,
        requested_model: "claude-sonnet-4-6",
        input_tokens: 10_000,
        output_tokens: 2_000,
        attestation_kind: "gateway_verified",
        commit: true,
      },
    });
    expect(gwTurn.status).toBe(200);
    expect(gwTurn.data.routed_model).toBe("claude-sonnet-4-6");
    expect(gwTurn.data.downgraded).toBe(false);
    expect(gwTurn.data.cost_microcents).toBe(6_000_000);
    expect(gwTurn.data.attestation_kind).toBe("gateway_verified");
    expect(gwTurn.data.ledger_entry.attestation_kind).toBe("gateway_verified");

    // 2. self_reported_byok turn on custom registered model: 4,000 in (200,000) + 1,500 out (300,000) = 500,000 microcents.
    const byokTurn = await apiJson<{
      routed_model: string;
      cost_microcents: number;
      attestation_kind: string;
      ledger_entry: V9FinopsMicrocentLedgerRow;
    }>(onEnv, "POST", `/orgs/${ws.org.id}/finops/route`, {
      token: ws.agentAToken,
      employeeId: ws.agentA.id,
      body: {
        room_id: ws.room.id,
        employee_id: ws.agentA.id,
        requested_model: customModelId,
        input_tokens: 4_000,
        output_tokens: 1_500,
        attestation_kind: "self_reported_byok",
        commit: true,
      },
    });
    expect(byokTurn.status).toBe(200);
    expect(byokTurn.data.routed_model).toBe(customModelId);
    expect(byokTurn.data.cost_microcents).toBe(500_000);
    expect(byokTurn.data.attestation_kind).toBe("self_reported_byok");
    expect(byokTurn.data.ledger_entry.attestation_kind).toBe("self_reported_byok");

    // Summary distinguishes gateway_verified vs self_reported_byok totals cleanly.
    const summary = await apiJson<{
      recent_ledger: V9FinopsMicrocentLedgerRow[];
      totals: {
        total_turns: number;
        total_spent_microcents: number;
        gateway_verified_microcents: number;
        self_reported_byok_microcents: number;
      };
    }>(onEnv, "GET", `/orgs/${ws.org.id}/finops/summary`, {
      token: ws.ownerToken,
    });
    expect(summary.status).toBe(200);
    expect(summary.data.recent_ledger).toHaveLength(2);
    expect(summary.data.totals.total_turns).toBe(2);
    expect(summary.data.totals.gateway_verified_microcents).toBe(6_000_000);
    expect(summary.data.totals.self_reported_byok_microcents).toBe(500_000);
    expect(summary.data.totals.total_spent_microcents).toBe(6_500_000);
  });

  it("automatically downgrades flagship models at 70% department budget utilization, blocks with 402 DEPARTMENT_BUDGET_EXCEEDED at 100%, and resets on UTC day/month rollover", async () => {
    const ws = await seedFinopsWorkspace("N4B Dept Budget Downgrade");
    const otherWs = await seedFinopsWorkspace("N4B Other Tenant Dept");
    const onEnv = n4FinopsKmsEnv();

    // Cross-tenant departmentId is rejected with 404 NOT_FOUND.
    const crossDept = await apiJson<{ error: { code: string } }>(
      onEnv,
      "PUT",
      `/orgs/${ws.org.id}/finops/department-budgets/${otherWs.department.id}`,
      {
        token: ws.ownerToken,
        body: {
          monthly_limit_microcents: 10_000_000,
          daily_limit_microcents: 100_000_000,
        },
      },
    );
    expect(crossDept.status).toBe(404);
    expect(crossDept.data.error.code).toBe("NOT_FOUND");

    // Configure monthly budget = 10,000,000 microcents (10 cents), daily budget = 500,000,000 microcents
    // (large daily budget so EWMA 50%-of-daily check stays well clear while testing monthly 70% / 100% thresholds).
    const cfgBudget = await apiJson<{ department_budget: NormalizedV9DepartmentBudget }>(
      onEnv,
      "PUT",
      `/orgs/${ws.org.id}/finops/department-budgets/${ws.department.id}`,
      {
        token: ws.ownerToken,
        body: {
          monthly_limit_microcents: 10_000_000,
          daily_limit_microcents: 500_000_000,
          soft_downgrade_pct: 70,
          hard_stop_pct: 100,
        },
      },
    );
    expect(cfgBudget.status).toBe(200);

    // Turn 1 (0% utilization < 70%): claude-opus-4-6 ($15/$75 -> 1500 / 7500 microcents per token).
    // 5,000 input tokens = 7,500,000 microcents (brings monthly spend to 75%).
    // Because pre-turn utilization is 0% (< 70%), Turn 1 is NOT downgraded.
    const turn1 = await apiJson<{
      requested_model: string;
      routed_model: string;
      downgraded: boolean;
      cost_microcents: number;
      utilization_pct: number;
    }>(onEnv, "POST", `/orgs/${ws.org.id}/finops/route`, {
      token: ws.agentAToken,
      employeeId: ws.agentA.id,
      body: {
        room_id: ws.room.id,
        employee_id: ws.agentA.id,
        requested_model: "claude-opus-4-6",
        input_tokens: 5_000,
        output_tokens: 0,
        commit: true,
      },
    });
    expect(turn1.status).toBe(200);
    expect(turn1.data.downgraded).toBe(false);
    expect(turn1.data.routed_model).toBe("claude-opus-4-6");
    expect(turn1.data.cost_microcents).toBe(7_500_000);
    expect(turn1.data.utilization_pct).toBe(75);

    // Turn 2 (75% utilization >= 70% soft_downgrade_pct):
    // Requesting claude-opus-4-6 automatically downgrades to claude-sonnet-4-6 (300 microcents/in token)!
    // 5,000 input tokens on sonnet costs only 1,500,000 microcents (instead of 7,500,000 on opus!),
    // bringing spend to 9,000,000 (90%).
    const turn2 = await apiJson<{
      requested_model: string;
      routed_model: string;
      downgraded: boolean;
      reason: string;
      cost_microcents: number;
      utilization_pct: number;
    }>(onEnv, "POST", `/orgs/${ws.org.id}/finops/route`, {
      token: ws.agentAToken,
      employeeId: ws.agentA.id,
      body: {
        room_id: ws.room.id,
        employee_id: ws.agentA.id,
        requested_model: "claude-opus-4-6",
        input_tokens: 5_000,
        output_tokens: 0,
        commit: true,
      },
    });
    expect(turn2.status).toBe(200);
    expect(turn2.data.requested_model).toBe("claude-opus-4-6");
    expect(turn2.data.routed_model).toBe("claude-sonnet-4-6");
    expect(turn2.data.downgraded).toBe(true);
    expect(turn2.data.reason).toBe("soft_budget_threshold");
    expect(turn2.data.cost_microcents).toBe(1_500_000);
    expect(turn2.data.utilization_pct).toBe(90);

    // Also verify gpt-5.4 -> gpt-5.4-mini and gemini-2.5-pro -> gemini-2.5-flash dry-run downgrades at 90%,
    // and claude-opus-4-6 -> claude-haiku-4-5 full-chain walk in the critical 85%..99% soft zone!
    const gptDryRun = await apiJson<{ routed_model: string; downgraded: boolean; reason: string }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/finops/route`,
      {
        token: ws.agentAToken,
        employeeId: ws.agentA.id,
        body: {
          room_id: ws.room.id,
          employee_id: ws.agentA.id,
          requested_model: "gpt-5.4",
          commit: false,
        },
      },
    );
    expect(gptDryRun.status).toBe(200);
    expect(gptDryRun.data.routed_model).toBe("gpt-5.4-mini");
    expect(gptDryRun.data.downgraded).toBe(true);
    expect(gptDryRun.data.reason).toBe("soft_budget_threshold");

    const opusCritical = await apiJson<{ routed_model: string; downgraded: boolean }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/finops/route`,
      {
        token: ws.agentAToken,
        employeeId: ws.agentA.id,
        body: {
          room_id: ws.room.id,
          employee_id: ws.agentA.id,
          requested_model: "claude-opus-4-6",
          input_tokens: 12_500, // On haiku (80/tok) = 1,000,000 microcents -> brings spend to exact 10,000,000 (100%)
          output_tokens: 0,
          commit: true,
        },
      },
    );
    expect(opusCritical.status).toBe(200);
    expect(opusCritical.data.routed_model).toBe("claude-haiku-4-5");
    expect(opusCritical.data.downgraded).toBe(true);

    // Turn 4 (now at 100% >= hard_stop_pct): hard blocks with 402 DEPARTMENT_BUDGET_EXCEEDED!
    const hardBlocked = await apiJson<{
      trip_reason: string;
      error: { code: string };
    }>(onEnv, "POST", `/orgs/${ws.org.id}/finops/route`, {
      token: ws.agentAToken,
      employeeId: ws.agentA.id,
      body: {
        room_id: ws.room.id,
        employee_id: ws.agentA.id,
        requested_model: "claude-haiku-4-5",
        input_tokens: 100,
        output_tokens: 0,
        commit: true,
      },
    });
    expect(hardBlocked.status).toBe(402);
    expect(hardBlocked.data.error.code).toBe("DEPARTMENT_BUDGET_EXCEEDED");
    expect(hardBlocked.data.trip_reason).toBe("budget_hard_cap");

    // Simulate UTC month & day rollover on v9_department_budgets -> spend resets cleanly to 0!
    await env.DB.prepare(
      `UPDATE v9_department_budgets SET month_key = '2025-01', day_key = '2025-01-31' WHERE org_id = ? AND department_id = ?`,
    )
      .bind(ws.org.id, ws.department.id)
      .run();
    await env.DB.prepare(
      `UPDATE v9_circuit_breaker_trips SET status = 'reset', reset_by = ?, reset_at = ? WHERE org_id = ? AND room_id = ?`,
    )
      .bind(ws.owner.actorId, new Date().toISOString(), ws.org.id, ws.room.id)
      .run();

    const afterRollover = await apiJson<{
      routed_model: string;
      downgraded: boolean;
      department_budget: NormalizedV9DepartmentBudget;
    }>(onEnv, "POST", `/orgs/${ws.org.id}/finops/route`, {
      token: ws.agentAToken,
      employeeId: ws.agentA.id,
      body: {
        room_id: ws.room.id,
        employee_id: ws.agentA.id,
        requested_model: "claude-opus-4-6",
        input_tokens: 100,
        output_tokens: 0,
        commit: true,
      },
    });
    expect(afterRollover.status).toBe(200);
    expect(afterRollover.data.downgraded).toBe(false);
    expect(afterRollover.data.routed_model).toBe("claude-opus-4-6");
    expect(afterRollover.data.department_budget.spent_month_microcents).toBe(150_000);
  });

  it("trips 429 FINOPS_CIRCUIT_BREAKER_TRIPPED on A2A 6-turn ping-pong loops and EWMA spend velocity spikes, and supports human 1-click reset with W1 immutable audit", async () => {
    const ws = await seedFinopsWorkspace("N4B Circuit Breakers");
    const onEnv = n4FinopsKmsEnv();

    // Configure department budget: daily = 10,000,000 microcents (50% = 5,000,000), monthly = 100,000,000.
    const budgetSetup = await apiJson(
      onEnv,
      "PUT",
      `/orgs/${ws.org.id}/finops/department-budgets/${ws.department.id}`,
      {
        token: ws.ownerToken,
        body: {
          monthly_limit_microcents: 100_000_000,
          daily_limit_microcents: 10_000_000,
          soft_downgrade_pct: 80,
          hard_stop_pct: 100,
        },
      },
    );
    expect(budgetSetup.status).toBe(200);

    // --- Part A: A2A 6-Turn Ping-Pong Loop Detector ---
    // Run 6 rapid tiny back-and-forth turns between Agent A and Agent B (each costs 15 microcents << 50% daily).
    for (let turn = 0; turn < 6; turn += 1) {
      const isA = turn % 2 === 0;
      const res = await apiJson(onEnv, "POST", `/orgs/${ws.org.id}/finops/route`, {
        token: isA ? ws.agentAToken : ws.agentBToken,
        employeeId: isA ? ws.agentA.id : ws.agentB.id,
        body: {
          room_id: ws.room.id,
          employee_id: isA ? ws.agentA.id : ws.agentB.id,
          requested_model: "gpt-5.4-mini",
          input_tokens: 1,
          output_tokens: 0,
          commit: true,
        },
      });
      expect(res.status).toBe(200);
    }

    // 7th rapid turn without intervening human activity trips a2a_ping_pong_6turn!
    const loopTripped = await apiJson<{
      trip_id: string;
      trip_reason: string;
      trip: SerializedV9CircuitBreakerTrip;
      error: { code: string };
    }>(onEnv, "POST", `/orgs/${ws.org.id}/finops/route`, {
      token: ws.agentAToken,
      employeeId: ws.agentA.id,
      body: {
        room_id: ws.room.id,
        employee_id: ws.agentA.id,
        requested_model: "gpt-5.4-mini",
        input_tokens: 1,
        output_tokens: 0,
        commit: true,
      },
    });
    expect(loopTripped.status).toBe(429);
    expect(loopTripped.data.error.code).toBe("FINOPS_CIRCUIT_BREAKER_TRIPPED");
    expect(loopTripped.data.trip_reason).toBe("a2a_ping_pong_6turn");
    const loopTripId = loopTripped.data.trip_id;
    expect(loopTripId).toMatch(/^cbt_[0-9a-f]{32}$/);

    // Subsequent agent turns remain blocked while tripped.
    const stillBlocked = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/finops/route`,
      {
        token: ws.agentBToken,
        employeeId: ws.agentB.id,
        body: {
          room_id: ws.room.id,
          employee_id: ws.agentB.id,
          requested_model: "gpt-5.4-mini",
        },
      },
    );
    expect(stillBlocked.status).toBe(429);
    expect(stillBlocked.data.error.code).toBe("FINOPS_CIRCUIT_BREAKER_TRIPPED");

    // Agent cannot self-reset the circuit breaker (403 FORBIDDEN).
    const agentResetAttempt = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/finops/circuit-breaker/${loopTripId}/reset`,
      {
        token: ws.agentAToken,
        employeeId: ws.agentA.id,
        body: { reason: "trying to bypass human approval" },
      },
    );
    expect(agentResetAttempt.status).toBe(403);
    expect(agentResetAttempt.data.error.code).toBe("FORBIDDEN");

    // Human Org Owner performs 1-click reset.
    const humanReset1 = await apiJson<{
      ok: boolean;
      trip: SerializedV9CircuitBreakerTrip;
    }>(onEnv, "POST", `/orgs/${ws.org.id}/finops/circuit-breaker/${loopTripId}/reset`, {
      token: ws.ownerToken,
      body: { reason: "Verified benign A2A brainstorm" },
    });
    expect(humanReset1.status).toBe(200);
    expect(humanReset1.data.trip.status).toBe("reset");
    expect(humanReset1.data.trip.reset_by).toBe(ws.owner.actorId);

    // --- Part B: EWMA Spend Velocity Spike Breaker (>= 50% of daily budget in 60s across >= 3 turns) ---
    // Daily budget = 10,000,000 -> 50% = 5,000,000 microcents.
    // claude-sonnet-4-6 input = 300 microcents/tok -> 7,000 input tokens = 2,100,000 microcents per turn.
    // Turn 1 (2.1M, 1 turn) -> 200 OK.
    const ewmaT1 = await apiJson(onEnv, "POST", `/orgs/${ws.org.id}/finops/route`, {
      token: ws.agentAToken,
      employeeId: ws.agentA.id,
      body: {
        room_id: ws.room.id,
        employee_id: ws.agentA.id,
        requested_model: "claude-sonnet-4-6",
        input_tokens: 7_000,
        output_tokens: 0,
        commit: true,
      },
    });
    expect(ewmaT1.status).toBe(200);

    // Turn 2 (2.1M -> 4.2M total, 2 turns) -> 200 OK.
    const ewmaT2 = await apiJson(onEnv, "POST", `/orgs/${ws.org.id}/finops/route`, {
      token: ws.agentBToken,
      employeeId: ws.agentB.id,
      body: {
        room_id: ws.room.id,
        employee_id: ws.agentB.id,
        requested_model: "claude-sonnet-4-6",
        input_tokens: 7_000,
        output_tokens: 0,
        commit: true,
      },
    });
    expect(ewmaT2.status).toBe(200);

    // Turn 3 (2.1M -> 6.3M >= 5.0M [50% of daily budget] across 3 turns inside 60s) -> trips ewma_velocity_spike!
    const ewmaT3 = await apiJson<{
      trip_id: string;
      trip_reason: string;
      trip: SerializedV9CircuitBreakerTrip;
      error: { code: string };
    }>(onEnv, "POST", `/orgs/${ws.org.id}/finops/route`, {
      token: ws.agentAToken,
      employeeId: ws.agentA.id,
      body: {
        room_id: ws.room.id,
        employee_id: ws.agentA.id,
        requested_model: "claude-sonnet-4-6",
        input_tokens: 7_000,
        output_tokens: 0,
        commit: true,
      },
    });
    expect(ewmaT3.status).toBe(429);
    expect(ewmaT3.data.error.code).toBe("FINOPS_CIRCUIT_BREAKER_TRIPPED");
    expect(ewmaT3.data.trip_reason).toBe("ewma_velocity_spike");
    expect(Number(ewmaT3.data.trip.details.turns_in_60s)).toBeGreaterThanOrEqual(3);

    // Active trip appears in GET /orgs/:orgId/finops/summary.
    const summaryWhileTripped = await apiJson<{ active_trips: SerializedV9CircuitBreakerTrip[] }>(
      onEnv,
      "GET",
      `/orgs/${ws.org.id}/finops/summary`,
      { token: ws.ownerToken },
    );
    expect(summaryWhileTripped.status).toBe(200);
    expect(summaryWhileTripped.data.active_trips.map((t) => t.id)).toContain(ewmaT3.data.trip_id);

    // Human 1-click reset clears EWMA spike trip and appends intact W1 hash-chained immutable audit entry.
    const humanReset2 = await apiJson<{ trip: SerializedV9CircuitBreakerTrip }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/finops/circuit-breaker/${ewmaT3.data.trip_id}/reset`,
      { token: ws.ownerToken },
    );
    expect(humanReset2.status).toBe(200);
    expect(humanReset2.data.trip.status).toBe("reset");

    const auditVerify = await verifyImmutableAuditChain(env.DB, ws.org.id, {
      auditChainKey: "placeholder-v9-n4-audit-chain-hmac-key-32",
    });
    expect(auditVerify.valid).toBe(true);
    expect(auditVerify.count).toBeGreaterThanOrEqual(3);

    // --- Part C: Room Approver vs plain Room Member RBAC + caller-reported consecutive_agent_turns: 6 ---
    const callerLoop = await apiJson<{ trip_id: string; trip_reason: string }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/finops/route`,
      {
        token: ws.agentAToken,
        employeeId: ws.agentA.id,
        body: {
          room_id: ws.room.id,
          employee_id: ws.agentA.id,
          requested_model: "gpt-5.4-mini",
          consecutive_agent_turns: 6,
        },
      },
    );
    expect(callerLoop.status).toBe(429);
    expect(callerLoop.data.trip_reason).toBe("a2a_ping_pong_6turn");

    const plainMember = await ws.store.createHumanUser({ displayName: "Room Plain Member" });
    const roomApprover = await ws.store.createHumanUser({ displayName: "Room Approver" });

    for (const [usr, roomRole] of [
      [plainMember, "member"],
      [roomApprover, "approver"],
    ] as const) {
      await ws.orgDo.upsertHumanMember({
        ...ws.owner,
        targetUserId: usr.id,
        role: "member",
      });
      await env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'human', ?, ?)`,
      )
        .bind(ws.org.id, ws.room.id, usr.id, roomRole)
        .run();
    }

    const plainMemberSession = await ws.orgDo.issueHumanSession({
      orgId: ws.org.id,
      actorType: "human",
      actorId: plainMember.id,
      ttlSeconds: 3600,
    });
    const approverSession = await ws.orgDo.issueHumanSession({
      orgId: ws.org.id,
      actorType: "human",
      actorId: roomApprover.id,
      ttlSeconds: 3600,
    });

    // Plain room member cannot reset circuit breaker (403 FORBIDDEN).
    const plainMemberReset = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/finops/circuit-breaker/${callerLoop.data.trip_id}/reset`,
      { token: plainMemberSession.token! },
    );
    expect(plainMemberReset.status).toBe(403);
    expect(plainMemberReset.data.error.code).toBe("FORBIDDEN");

    // Human Room Approver (non-org-owner/admin) resets circuit breaker cleanly.
    const approverReset = await apiJson<{ trip: SerializedV9CircuitBreakerTrip }>(
      onEnv,
      "POST",
      `/orgs/${ws.org.id}/finops/circuit-breaker/${callerLoop.data.trip_id}/reset`,
      { token: approverSession.token! },
    );
    expect(approverReset.status).toBe(200);
    expect(approverReset.data.trip.status).toBe("reset");
    expect(approverReset.data.trip.reset_by).toBe(roomApprover.id);
  });

  it("implements 2-Tier KMS Envelope Encryption v2 (enc:v2:), 90-day DEK rotation with retiring + enc:v1: backward compatibility, cross-tenant rejection, and Instant Crypto-Shredding", async () => {
    const wsA = await seedFinopsWorkspace("N4B KMS Org A");
    const wsB = await seedFinopsWorkspace("N4B KMS Org B");
    const onEnv = n4FinopsKmsEnv();

    // 1. Fail-closed 503 KMS_KEK_UNCONFIGURED when master KEK & webhook fallback are < 16 chars.
    const missingKekEnv = n4FinopsKmsEnv({
      KMS_MASTER_KEK: "short",
      WEBHOOK_ENCRYPTION_KEY: "",
    });
    await expect(encryptOrgEnvelopeV2(missingKekEnv, wsA.org.id, "secret")).rejects.toMatchObject({
      code: "KMS_KEK_UNCONFIGURED",
      httpStatus: 503,
    });
    const rotateNoKek = await apiJson<{ error: { code: string } }>(
      missingKekEnv,
      "POST",
      `/orgs/${wsA.org.id}/security/kms/rotate`,
      { token: wsA.ownerToken },
    );
    expect(rotateNoKek.status).toBe(503);
    expect(rotateNoKek.data.error.code).toBe("KMS_KEK_UNCONFIGURED");

    // 2. KMS enc:v2: round-trip encryption & metadata inspection (zero key material leaked).
    const secretV1Plain = "sk-live-kumiro-orgA-v1-secret-998877";
    const cipherV1 = await encryptOrgEnvelopeV2(onEnv, wsA.org.id, secretV1Plain);
    expect(cipherV1.startsWith(`enc:v2:${wsA.org.id}:1:`)).toBe(true);
    expect(cipherV1.split(":")).toHaveLength(6);
    expect(await decryptOrgEnvelopeV2(onEnv, wsA.org.id, cipherV1)).toBe(secretV1Plain);

    // Legacy enc:v1: secret backward compatibility via revealSigningSecret fallback.
    const legacyPlain = "whsec_legacy_v1_signing_secret_abc123";
    const legacyCipher = await protectSigningSecret(onEnv, legacyPlain);
    expect(legacyCipher.startsWith("enc:v1:")).toBe(true);
    expect(await decryptOrgEnvelopeV2(onEnv, wsA.org.id, legacyCipher)).toBe(legacyPlain);

    const kmsMeta1 = await apiJson<{
      active_version: number;
      retiring_versions: number[];
      shredded: boolean;
      rotate_due_at: string;
      versions: Array<Record<string, unknown>>;
    }>(onEnv, "GET", `/orgs/${wsA.org.id}/security/kms`, {
      token: wsA.ownerToken,
    });
    expect(kmsMeta1.status).toBe(200);
    expect(kmsMeta1.data.active_version).toBe(1);
    expect(kmsMeta1.data.retiring_versions).toEqual([]);
    expect(kmsMeta1.data.shredded).toBe(false);
    const dueDeltaDays = (Date.parse(kmsMeta1.data.rotate_due_at) - Date.now()) / (86_400 * 1000);
    expect(dueDeltaDays).toBeGreaterThan(89);
    expect(dueDeltaDays).toBeLessThanOrEqual(90.1);
    // Guarantee raw and wrapped key material are NEVER returned in KMS metadata responses.
    const serializedMeta = JSON.stringify(kmsMeta1.data);
    expect(serializedMeta).not.toContain("wrapped_dek_b64");
    expect(serializedMeta).not.toContain("wrap_iv_b64");

    // Non-owner admin cannot rotate or shred KMS keys (403 FORBIDDEN).
    const adminUser = await wsA.store.createHumanUser({ displayName: "Org A Non-Owner Admin" });
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO organization_human_memberships (id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'admin', 'active', ?, ?, ?)`,
    )
      .bind(
        `ohm_${crypto.randomUUID().replaceAll("-", "")}`,
        wsA.org.id,
        adminUser.id,
        wsA.owner.actorId,
        nowIso,
        nowIso,
      )
      .run();
    const adminSession = await wsA.orgDo.issueHumanSession({
      orgId: wsA.org.id,
      actorType: "human",
      actorId: adminUser.id,
      ttlSeconds: 3600,
    });
    const adminGetKms = await apiJson(onEnv, "GET", `/orgs/${wsA.org.id}/security/kms`, {
      token: adminSession.token!,
    });
    expect(adminGetKms.status).toBe(200);

    const adminRotate = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${wsA.org.id}/security/kms/rotate`,
      { token: adminSession.token! },
    );
    expect(adminRotate.status).toBe(403);
    expect(adminRotate.data.error.code).toBe("FORBIDDEN");

    const adminShred = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${wsA.org.id}/security/kms/shred`,
      {
        token: adminSession.token!,
        body: { confirm_org_id: wsA.org.id, reason: "Unauthorized admin shred attempt" },
      },
    );
    expect(adminShred.status).toBe(403);
    expect(adminShred.data.error.code).toBe("FORBIDDEN");

    // 3. Seed a tool connector secret in w5_tool_connectors and rotate Org A's DEK (v1 -> retiring, v2 -> active).
    const connectorId = `tcn_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO w5_tool_connectors (
         id, org_id, room_id, provider, mode, target_ref, secret_enc, secret_hint,
         config_json, status, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, 'github', 'read_only', 'hello-tako/roomAgent', ?, '****123', '{}', 'active', ?, ?, ?)`,
    )
      .bind(connectorId, wsA.org.id, wsA.room.id, legacyCipher, wsA.owner.actorId, nowIso, nowIso)
      .run();
    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM w5_tool_connectors WHERE id = ?`).bind(connectorId).run();
    });

    // Rotate 1 (without rewrap_connectors): v1 becomes retiring, v2 becomes active.
    const rotate1 = await apiJson<{
      active_version: number;
      retiring_versions: number[];
      rotate_due_at: string;
    }>(onEnv, "POST", `/orgs/${wsA.org.id}/security/kms/rotate`, {
      token: wsA.ownerToken,
      body: { rewrap_connectors: false },
    });
    expect(rotate1.status).toBe(200);
    expect(rotate1.data.active_version).toBe(2);
    expect(rotate1.data.retiring_versions).toEqual([1]);

    // Retiring v1 ciphertext AND legacy enc:v1: secret STILL decrypt cleanly while new writes use v2!
    expect(await decryptOrgEnvelopeV2(onEnv, wsA.org.id, cipherV1)).toBe(secretV1Plain);
    expect(await decryptOrgEnvelopeV2(onEnv, wsA.org.id, legacyCipher)).toBe(legacyPlain);

    const secretV2Plain = "sk-live-kumiro-orgA-v2-secret-445566";
    const cipherV2 = await encryptOrgEnvelopeV2(onEnv, wsA.org.id, secretV2Plain);
    expect(cipherV2.startsWith(`enc:v2:${wsA.org.id}:2:`)).toBe(true);
    expect(await decryptOrgEnvelopeV2(onEnv, wsA.org.id, cipherV2)).toBe(secretV2Plain);

    // Rotate 2 (with rewrap_connectors: true): upgrades stored connector secret from enc:v1: to enc:v2:<orgA>:3:!
    const rotate2 = await apiJson<{
      active_version: number;
      retiring_versions: number[];
      rewrapped: { tool_connectors: number; webhooks: number };
    }>(onEnv, "POST", `/orgs/${wsA.org.id}/security/kms/rotate`, {
      token: wsA.ownerToken,
      body: { rewrap_connectors: true },
    });
    expect(rotate2.status).toBe(200);
    expect(rotate2.data.active_version).toBe(3);
    expect(rotate2.data.retiring_versions).toEqual([2, 1]);
    expect(rotate2.data.rewrapped.tool_connectors).toBe(1);

    const rewrappedConn = await env.DB.prepare(
      `SELECT secret_enc FROM w5_tool_connectors WHERE id = ?`,
    )
      .bind(connectorId)
      .first<{ secret_enc: string }>();
    expect(rewrappedConn?.secret_enc.startsWith(`enc:v2:${wsA.org.id}:3:`)).toBe(true);
    expect(await decryptOrgEnvelopeV2(onEnv, wsA.org.id, rewrappedConn!.secret_enc)).toBe(
      legacyPlain,
    );

    // 4. Cross-tenant isolation & AAD tamper rejection.
    await expect(decryptOrgEnvelopeV2(onEnv, wsB.org.id, cipherV2)).rejects.toThrow(
      KmsEnvelopeError,
    );
    await expect(decryptOrgEnvelopeV2(onEnv, wsB.org.id, cipherV2)).rejects.toMatchObject({
      code: "KMS_TENANT_MISMATCH",
    });

    // Provision Org B's DEK v2 and attempt header-swapped ciphertext (enc:v2:<orgB>:2:<orgA_iv>:<orgA_ct>) -> AAD/DEK mismatch!
    await encryptOrgEnvelopeV2(onEnv, wsB.org.id, "init orgB v1");
    await apiJson(onEnv, "POST", `/orgs/${wsB.org.id}/security/kms/rotate`, {
      token: wsB.ownerToken,
    });
    const forgedParts = cipherV2.split(":");
    forgedParts[2] = wsB.org.id;
    const forgedCrossTenantCipher = forgedParts.join(":");
    await expect(
      decryptOrgEnvelopeV2(onEnv, wsB.org.id, forgedCrossTenantCipher),
    ).rejects.toMatchObject({
      code: "KMS_DECRYPT_FAILED",
    });

    // 5. Instant Crypto-Shredding permanently destroys wrapped_dek_b64 & wrap_iv_b64!
    const badConfirm = await apiJson<{ error: { code: string } }>(
      onEnv,
      "POST",
      `/orgs/${wsA.org.id}/security/kms/shred`,
      {
        token: wsA.ownerToken,
        body: { confirm_org_id: wsB.org.id, reason: "Wrong confirmation ID" },
      },
    );
    expect(badConfirm.status).toBe(400);
    expect(badConfirm.data.error.code).toBe("INVALID_CONFIRMATION");

    const shredRes = await apiJson<{
      ok: boolean;
      shredded: boolean;
      destroyed_dek_versions: number[];
      shred_receipt_sha256: string;
    }>(onEnv, "POST", `/orgs/${wsA.org.id}/security/kms/shred`, {
      token: wsA.ownerToken,
      body: {
        confirm_org_id: wsA.org.id,
        reason: "Enterprise offboarding GDPR crypto-erasure request",
      },
    });
    expect(shredRes.status).toBe(200);
    expect(shredRes.data.shredded).toBe(true);
    expect(shredRes.data.destroyed_dek_versions).toEqual([1, 2, 3]);
    expect(shredRes.data.shred_receipt_sha256).toMatch(/^[0-9a-f]{64}$/);

    // Verify D1 row key material is physically NULLed across every version!
    const rawDeksAfterShred = await env.DB.prepare(
      `SELECT dek_version, wrapped_dek_b64, wrap_iv_b64, status, shred_receipt_sha256
       FROM v9_org_kms_deks
       WHERE org_id = ?
       ORDER BY dek_version ASC`,
    )
      .bind(wsA.org.id)
      .all<{
        dek_version: number;
        wrapped_dek_b64: string | null;
        wrap_iv_b64: string | null;
        status: string;
        shred_receipt_sha256: string | null;
      }>();
    expect(rawDeksAfterShred.results).toHaveLength(3);
    for (const row of rawDeksAfterShred.results ?? []) {
      expect(row.wrapped_dek_b64).toBeNull();
      expect(row.wrap_iv_b64).toBeNull();
      expect(row.status).toBe("shredded");
      expect(row.shred_receipt_sha256).toBe(shredRes.data.shred_receipt_sha256);
    }

    // All enc:v2: ciphertexts across every version immediately fail closed with KMS_ORG_CRYPTO_SHREDDED!
    for (const ct of [cipherV1, cipherV2, rewrappedConn!.secret_enc]) {
      await expect(decryptOrgEnvelopeV2(onEnv, wsA.org.id, ct)).rejects.toMatchObject({
        code: "KMS_ORG_CRYPTO_SHREDDED",
        httpStatus: 410,
      });
    }
    await expect(encryptOrgEnvelopeV2(onEnv, wsA.org.id, "post-shred write")).rejects.toMatchObject(
      {
        code: "KMS_ORG_CRYPTO_SHREDDED",
      },
    );

    // Org B's secrets remain unaffected and decrypt normally!
    const orgBSecret = await encryptOrgEnvelopeV2(onEnv, wsB.org.id, "orgB unaffected secret");
    expect(await decryptOrgEnvelopeV2(onEnv, wsB.org.id, orgBSecret)).toBe(
      "orgB unaffected secret",
    );

    const auditVerify = await verifyImmutableAuditChain(env.DB, wsA.org.id, {
      auditChainKey: "placeholder-v9-n4-audit-chain-hmac-key-32",
    });
    expect(auditVerify.valid).toBe(true);
  });
});
