import { PLANS, sha256Hex } from "@ai-company/domain";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  assertAgentSeatAvailable,
  assertEntitlement,
  countStorageBytes,
  effectiveLimit,
  resolveEntitlement,
  usagePeriod,
} from "../src/entitlements";
import worker from "../src/index";
import { createStudio, hire, organizationStub, roomStub, taskStub } from "./helpers";

const BASE_URL = "https://api.kumiro.test";

type Error402Body = {
  error: {
    code: string;
    message: string;
    details: {
      resource: string;
      current: number;
      limit: number;
      current_plan: string;
      recommended_plan: string;
      upgrade_url: string;
      reset_at?: string;
    };
    request_id: string;
  };
};

function apiEnv(overrides: Record<string, string | undefined> = {}): Env {
  const merged: Record<string, unknown> = {
    ...env,
    BILLING_ENABLED: "1",
    V7_GATEWAY_ENABLED: "1",
    W7_ENTERPRISE_ENABLED: "1",
    W7_TEAM_RBAC_V2_ENABLED: "0",
    W7_ENTITLEMENTS_V2_ENABLED: "0",
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  return merged as unknown as Env;
}

async function fetchWorker(path: string, init: RequestInit, testEnv: Env): Promise<Response> {
  const ctx = createExecutionContext();
  return worker.fetch(new Request(`${BASE_URL}${path}`, init), testEnv, ctx);
}

async function issueHumanBearer(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (issued.decision !== "ALLOW" || !issued.token) {
    throw new Error(`Human session failed: ${issued.reason}`);
  }
  return issued.token;
}

async function insertSubscription(input: {
  orgId: string;
  userId: string;
  planCode: "free" | "pro_monthly" | "pro_yearly" | "team_monthly" | "team_yearly";
  planTier?: string | null;
  billingInterval?: string;
  providerStatus: string;
  entitlementStatus: "active" | "grace" | "revoked";
  status?: string;
  seats?: number;
  seatQuantity?: number;
  trialEndsAt?: string | null;
  currentPeriodEnd?: string | null;
  graceUntil?: string | null;
}): Promise<string> {
  const subId = `sub_t018_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await env.DB.prepare(
    `INSERT INTO billing_subscriptions (
       dodo_subscription_id, user_id, org_id, plan_code, plan_tier, billing_interval,
       provider_status, entitlement_status, status, seats, seat_quantity,
       trial_ends_at, current_period_end, grace_until, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      subId,
      input.userId,
      input.orgId,
      input.planCode,
      input.planTier ?? null,
      input.billingInterval ?? (input.planCode.endsWith("_yearly") ? "yearly" : "monthly"),
      input.providerStatus,
      input.entitlementStatus,
      input.status ?? "free",
      input.seats ?? 1,
      input.seatQuantity ?? 1,
      input.trialEndsAt ?? null,
      input.currentPeriodEnd === undefined ? futureIso : input.currentPeriodEnd,
      input.graceUntil ?? null,
      nowIso,
      nowIso,
    )
    .run();
  return subId;
}

async function provisionBotViaQuickConnect(
  orgId: string,
  ownerBearer: string,
  roomId: string,
  displayName: string,
  testEnv: Env,
): Promise<{ employeeId: string; bearer: string }> {
  const res = await fetchWorker(
    `/v1/orgs/${orgId}/bots/quick-connect`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerBearer}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        template_id: "muse",
        display_name: displayName,
        room_id: roomId,
        protocol: "mcp",
      }),
    },
    testEnv,
  );
  if (res.status !== 201) {
    throw new Error(`quick-connect failed: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { employee: { id: string }; token: string };
  return { employeeId: data.employee.id, bearer: data.token };
}

function expectStandard402(
  body: Error402Body,
  expected: {
    resource: string;
    current: number;
    limit: number;
    current_plan: string;
    recommended_plan: string;
    upgrade_url: string;
  },
): void {
  expect(body.error.code).toBe("PLAN_LIMIT_REACHED");
  expect(typeof body.error.message).toBe("string");
  expect(body.error.message.length).toBeGreaterThan(0);
  expect(typeof body.error.request_id).toBe("string");
  expect(body.error.details).toMatchObject(expected);
}

describe("M1 T018: unified entitlements & server gap enforcement", () => {
  it("preserves status='trialing' while granting trialed plan limits", async () => {
    const { org } = await createStudio("T018 Trialing");
    const trialEnd = new Date(Date.now() + 10 * 86_400_000).toISOString();
    await insertSubscription({
      orgId: org.id,
      userId: org.createdByUserId,
      planCode: "pro_monthly",
      planTier: "pro",
      providerStatus: "trialing",
      entitlementStatus: "active",
      status: "trialing",
      trialEndsAt: trialEnd,
    });

    const ent = await resolveEntitlement(apiEnv(), org.id);
    expect(ent.status).toBe("trialing");
    expect(ent.tier).toBe("pro");
    expect(ent.trial_ends_at).toBe(trialEnd);
    expect(effectiveLimit(ent, "rooms")).toBe(PLANS.pro.maxActiveRooms);
    expect(effectiveLimit(ent, "agents")).toBe(PLANS.pro.maxActiveAgents);
    expect(ent.limits.features).toContain("approve_merge");

    // Legacy write where unified `status` remained at default 'free' but provider_status='trialing'
    const { org: legacyOrg } = await createStudio("T018 Legacy Trialing");
    await insertSubscription({
      orgId: legacyOrg.id,
      userId: legacyOrg.createdByUserId,
      planCode: "pro_yearly",
      providerStatus: "trialing",
      entitlementStatus: "active",
      status: "free",
    });
    const legacyEnt = await resolveEntitlement(apiEnv(), legacyOrg.id);
    expect(legacyEnt.status).toBe("trialing");
    expect(legacyEnt.tier).toBe("pro");
  });

  it("scales all per-seat limits for team with seats=3 (rooms=150, agents=75)", async () => {
    const { org } = await createStudio("T018 Team Scaling");
    await insertSubscription({
      orgId: org.id,
      userId: org.createdByUserId,
      planCode: "team_yearly",
      planTier: "team",
      providerStatus: "active",
      entitlementStatus: "active",
      status: "active",
      seats: 3,
      seatQuantity: 3,
    });

    const ent = await resolveEntitlement(apiEnv(), org.id);
    expect(ent.tier).toBe("team");
    expect(ent.seats).toBe(3);
    expect(effectiveLimit(ent, "rooms")).toBe(150);
    expect(effectiveLimit(ent, "agents")).toBe(75);
    expect(effectiveLimit(ent, "tool_calls")).toBe(300_000);
    expect(effectiveLimit(ent, "storage_bytes")).toBe(3 * PLANS.team.maxStorageBytes);
    expect(effectiveLimit(ent, "byok_runs_per_month")).toBe(75_000);
    expect(effectiveLimit(ent, "starter_agent_turns_per_month")).toBe(600);
    expect(effectiveLimit(ent, "email_to_room_addresses")).toBe(75);
    expect(effectiveLimit(ent, "seats")).toBe(3);

    // Also verifies seat_quantity-only write when legacy seats stayed at 1
    const { org: qtyOrg } = await createStudio("T018 Team SeatQty Only");
    await insertSubscription({
      orgId: qtyOrg.id,
      userId: qtyOrg.createdByUserId,
      planCode: "team_monthly",
      providerStatus: "active",
      entitlementStatus: "active",
      status: "active",
      seats: 1,
      seatQuantity: 3,
    });
    const qtyEnt = await resolveEntitlement(apiEnv(), qtyOrg.id);
    expect(qtyEnt.seats).toBe(3);
    expect(effectiveLimit(qtyEnt, "rooms")).toBe(150);
  });

  it("enforces seats cap on invites, accept, members, and SCIM Users with 402 standard contract", async () => {
    const testEnv = apiEnv();
    const { store, org } = await createStudio("T018 Seats Free");
    const ownerBearer = await issueHumanBearer(org.id, org.createdByUserId);
    const alice = await store.createHumanUser({ displayName: "Alice Seat" });
    const bob = await store.createHumanUser({ displayName: "Bob Seat" });
    const aliceEmail = `alice-${crypto.randomUUID().slice(0, 8)}@example.invalid`;
    const bobEmail = `bob-${crypto.randomUUID().slice(0, 8)}@example.invalid`;

    const { org: aliceOrg } = await createStudio("Alice Personal");
    const { org: bobOrg } = await createStudio("Bob Personal");
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO email_verified_identities (email, user_id, verified_at) VALUES (?, ?, ?)`,
      ).bind(aliceEmail, alice.id, nowIso),
      env.DB.prepare(
        `INSERT INTO email_verified_identities (email, user_id, verified_at) VALUES (?, ?, ?)`,
      ).bind(bobEmail, bob.id, nowIso),
      env.DB.prepare(
        `INSERT INTO organization_human_memberships (id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'owner', 'active', ?, ?, ?)`,
      ).bind(
        `hmem_${crypto.randomUUID().slice(0, 12)}`,
        aliceOrg.id,
        alice.id,
        aliceOrg.createdByUserId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO organization_human_memberships (id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'owner', 'active', ?, ?, ?)`,
      ).bind(
        `hmem_${crypto.randomUUID().slice(0, 12)}`,
        bobOrg.id,
        bob.id,
        bobOrg.createdByUserId,
        nowIso,
        nowIso,
      ),
    ]);
    await organizationStub(aliceOrg.id).upsertHumanMember({
      orgId: aliceOrg.id,
      actorType: "human",
      actorId: aliceOrg.createdByUserId,
      targetUserId: alice.id,
      role: "member",
    });
    await organizationStub(bobOrg.id).upsertHumanMember({
      orgId: bobOrg.id,
      actorType: "human",
      actorId: bobOrg.createdByUserId,
      targetUserId: bob.id,
      role: "member",
    });

    // Free plan (1 seat): owner uses seat 1, so invite -> 402
    const inviteBlocked = await fetchWorker(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ email: aliceEmail, role: "member" }),
      },
      testEnv,
    );
    expect(inviteBlocked.status).toBe(402);
    expectStandard402((await inviteBlocked.json()) as Error402Body, {
      resource: "seats",
      current: 1,
      limit: 1,
      current_plan: "free",
      recommended_plan: "team_yearly",
      upgrade_url: "/app/billing?upgrade=team_yearly&reason=seats",
    });

    // POST /v1/orgs/:orgId/members by user_id -> 402
    const memberBlocked = await fetchWorker(
      `/v1/orgs/${org.id}/members`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ user_id: alice.id, role: "member" }),
      },
      testEnv,
    );
    expect(memberBlocked.status).toBe(402);
    expectStandard402((await memberBlocked.json()) as Error402Body, {
      resource: "seats",
      current: 1,
      limit: 1,
      current_plan: "free",
      recommended_plan: "team_yearly",
      upgrade_url: "/app/billing?upgrade=team_yearly&reason=seats",
    });

    // POST /v1/orgs/:orgId/members by email -> 402
    const memberEmailBlocked = await fetchWorker(
      `/v1/orgs/${org.id}/members`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ email: aliceEmail, role: "member" }),
      },
      testEnv,
    );
    expect(memberEmailBlocked.status).toBe(402);

    // SCIM active user -> 402; inactive SCIM user -> 201
    const scimTokRes = await fetchWorker(
      `/orgs/${org.id}/enterprise/scim/tokens`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "t018-scim" }),
      },
      testEnv,
    );
    expect(scimTokRes.status).toBe(201);
    const scimCred = ((await scimTokRes.json()) as { scim_token: string }).scim_token;

    const scimBlocked = await fetchWorker(
      `/v1/scim/v2/Users`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${scimCred}`, "content-type": "application/json" },
        body: JSON.stringify({ userName: "scim-active@example.invalid", active: true }),
      },
      testEnv,
    );
    expect(scimBlocked.status).toBe(402);
    expectStandard402((await scimBlocked.json()) as Error402Body, {
      resource: "seats",
      current: 1,
      limit: 1,
      current_plan: "free",
      recommended_plan: "team_yearly",
      upgrade_url: "/app/billing?upgrade=team_yearly&reason=seats",
    });

    const scimInactive = await fetchWorker(
      `/v1/scim/v2/Users`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${scimCred}`, "content-type": "application/json" },
        body: JSON.stringify({ userName: "scim-suspended@example.invalid", active: false }),
      },
      testEnv,
    );
    expect(scimInactive.status).toBe(201);

    // Upgrade to Team with 2 seats: owner (1) + Alice invite (1) succeeds, Bob invite -> 402
    await insertSubscription({
      orgId: org.id,
      userId: org.createdByUserId,
      planCode: "team_yearly",
      planTier: "team",
      providerStatus: "active",
      entitlementStatus: "active",
      status: "active",
      seats: 2,
      seatQuantity: 2,
    });

    const aliceInviteRes = await fetchWorker(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ email: aliceEmail, role: "member" }),
      },
      testEnv,
    );
    expect(aliceInviteRes.status).toBe(201);
    const aliceInvite = (await aliceInviteRes.json()) as {
      invite_id: string;
      invite_token: string;
    };

    const bobInviteBlocked = await fetchWorker(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ email: bobEmail, role: "member" }),
      },
      testEnv,
    );
    expect(bobInviteBlocked.status).toBe(402);
    expectStandard402((await bobInviteBlocked.json()) as Error402Body, {
      resource: "seats",
      current: 2,
      limit: 2,
      current_plan: "team",
      recommended_plan: "team_yearly",
      upgrade_url: "/app/billing?upgrade=team_yearly&reason=seats",
    });

    // Alice accepts her invite: excludes her own pending invite -> 200
    const aliceBearer = await issueHumanBearer(aliceOrg.id, alice.id);
    const aliceAccept = await fetchWorker(
      `/v1/invites/accept`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${aliceBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ invite_token: aliceInvite.invite_token }),
      },
      testEnv,
    );
    expect(aliceAccept.status).toBe(200);

    // Updating an existing active member's role does NOT fail seat cap
    const promoteAlice = await fetchWorker(
      `/v1/orgs/${org.id}/members`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ user_id: alice.id, role: "admin" }),
      },
      testEnv,
    );
    expect(promoteAlice.status).toBe(201);

    // A stale pending invite for Bob (e.g., created while billing was off) is blocked on accept -> 402
    const bobInviteOff = await fetchWorker(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ email: bobEmail, role: "member" }),
      },
      apiEnv({ BILLING_ENABLED: "0" }),
    );
    expect(bobInviteOff.status).toBe(201);
    const bobInvite = (await bobInviteOff.json()) as { invite_id: string; invite_token: string };
    const bobBearer = await issueHumanBearer(bobOrg.id, bob.id);
    const bobAcceptBlocked = await fetchWorker(
      `/v1/invites/accept`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${bobBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ invite_token: bobInvite.invite_token }),
      },
      testEnv,
    );
    expect(bobAcceptBlocked.status).toBe(402);
    expectStandard402((await bobAcceptBlocked.json()) as Error402Body, {
      resource: "seats",
      current: 2,
      limit: 2,
      current_plan: "team",
      recommended_plan: "team_yearly",
      upgrade_url: "/app/billing?upgrade=team_yearly&reason=seats",
    });
    const bobInviteRow = await env.DB.prepare(
      `SELECT status FROM organization_human_invites WHERE id = ?`,
    )
      .bind(bobInvite.invite_id)
      .first<{ status: string }>();
    expect(bobInviteRow?.status).toBe("pending");
  });

  it("enforces tool_calls on REST and ACP with 402 while keeping in-flight tasks unblocked", async () => {
    const testEnv = apiEnv();
    const { store, org } = await createStudio("T018 ToolCalls");
    const room = await store.createRoom(org.id, { name: "general", departmentId: null });
    const ownerBearer = await issueHumanBearer(org.id, org.createdByUserId);
    const bot = await provisionBotViaQuickConnect(
      org.id,
      ownerBearer,
      room.id,
      "QuotaBot",
      testEnv,
    );

    // Create an in-flight task before quota is exhausted
    const createdTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: `t018_inflight_${crypto.randomUUID().slice(0, 12)}`,
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "In-flight work",
      objective: "Must finish even at 100% quota",
      roomId: room.id,
      dependsOn: [],
    });
    if (createdTask.decision !== "ALLOW" || !createdTask.taskId) {
      throw new Error(`Task create failed: ${createdTask.reason}`);
    }
    const assigned = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: `t018_assign_${crypto.randomUUID().slice(0, 12)}`,
      command: "assign",
      taskId: createdTask.taskId,
      assigneeId: bot.employeeId,
      title: null,
      objective: null,
      roomId: room.id,
      dependsOn: [],
    });
    expect(assigned.decision).toBe("ALLOW");
    const delivered = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: `t018_deliver_${crypto.randomUUID().slice(0, 12)}`,
      command: "deliver",
      taskId: createdTask.taskId,
      assigneeId: bot.employeeId,
      title: null,
      objective: null,
      roomId: room.id,
      dependsOn: [],
    });
    expect(delivered.decision).toBe("ALLOW");

    const { key } = usagePeriod("month");
    await env.DB.prepare(
      `INSERT INTO billing_usage (org_id, metric, period_key, used, updated_at)
       VALUES (?, 'tool_calls', ?, 999, ?)
       ON CONFLICT(org_id, metric, period_key) DO UPDATE SET used = 999`,
    )
      .bind(org.id, key, new Date().toISOString())
      .run();

    // 1000th call succeeds via REST
    const okMsg = await fetchWorker(
      `/v1/rooms/${room.id}/messages`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${bot.bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ text: "Call 1000" }),
      },
      testEnv,
    );
    expect(okMsg.status).toBe(201);

    // 1001st call via REST -> 402
    const restBlocked = await fetchWorker(
      `/v1/rooms/${room.id}/messages`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${bot.bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ text: "Call 1001" }),
      },
      testEnv,
    );
    expect(restBlocked.status).toBe(402);
    expectStandard402((await restBlocked.json()) as Error402Body, {
      resource: "tool_calls",
      current: 1000,
      limit: 1000,
      current_plan: "free",
      recommended_plan: "pro_yearly",
      upgrade_url: "/app/billing?upgrade=pro_yearly&reason=tool_calls",
    });

    // ACP session/prompt -> 402
    const acpBlocked = await fetchWorker(
      `/orgs/${org.id}/acp`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${bot.bearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "session/prompt",
          params: { room_id: room.id, text: "Over quota ACP" },
        }),
      },
      testEnv,
    );
    expect(acpBlocked.status).toBe(402);
    expectStandard402((await acpBlocked.json()) as Error402Body, {
      resource: "tool_calls",
      current: 1000,
      limit: 1000,
      current_plan: "free",
      recommended_plan: "pro_yearly",
      upgrade_url: "/app/billing?upgrade=pro_yearly&reason=tool_calls",
    });

    // In-flight task commands MUST NOT be blocked even at 1000/1000
    const ackRes = await fetchWorker(
      `/v1/tasks/${createdTask.taskId}/commands`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${bot.bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ command: "ack" }),
      },
      testEnv,
    );
    expect(ackRes.status).toBe(200);

    const startRes = await fetchWorker(
      `/v1/tasks/${createdTask.taskId}/commands`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${bot.bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ command: "start" }),
      },
      testEnv,
    );
    expect(startRes.status).toBe(200);

    // MCP metered tool call at 1000/1000 -> 402 standard contract
    const mcpBlocked = await fetchWorker(
      `/mcp`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${bot.bearer}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 77,
          method: "tools/call",
          params: {
            name: "room_say",
            arguments: { room_id: room.id, body: "Over quota MCP" },
          },
        }),
      },
      testEnv,
    );
    expect(mcpBlocked.status).toBe(402);
    expectStandard402((await mcpBlocked.json()) as Error402Body, {
      resource: "tool_calls",
      current: 1000,
      limit: 1000,
      current_plan: "free",
      recommended_plan: "pro_yearly",
      upgrade_url: "/app/billing?upgrade=pro_yearly&reason=tool_calls",
    });

    // ACP session/cancel (in-flight task) is also unblocked
    const cancelRes = await fetchWorker(
      `/orgs/${org.id}/acp`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 8,
          method: "session/cancel",
          params: { task_id: createdTask.taskId },
        }),
      },
      testEnv,
    );
    expect(cancelRes.status).toBe(200);

    // With W7_ENTITLEMENTS_V2_ENABLED="1" alone, enforcement is active
    const v2Blocked = await fetchWorker(
      `/v1/rooms/${room.id}/messages`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${bot.bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ text: "Over quota V2" }),
      },
      apiEnv({ BILLING_ENABLED: undefined, W7_ENTITLEMENTS_V2_ENABLED: "1" }),
    );
    expect(v2Blocked.status).toBe(402);

    // With both flags off, enforcement is disabled
    const offOk = await fetchWorker(
      `/v1/rooms/${room.id}/messages`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${bot.bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ text: "Flags off" }),
      },
      apiEnv({ BILLING_ENABLED: "0", W7_ENTITLEMENTS_V2_ENABLED: "0" }),
    );
    expect(offOk.status).toBe(201);
  });

  it("enforces agents cap on assertAgentSeatAvailable and MCP room_join with 402", async () => {
    const testEnv = apiEnv();
    const { store, org } = await createStudio("T018 Agents");
    const e1 = await hire(store, org.id, "Agent 1");
    await hire(store, org.id, "Agent 2");
    await hire(store, org.id, "Agent 3");

    // Re-joining an existing employee (3 total, excluding e1 -> 2 < 3) is allowed
    expect(
      await assertAgentSeatAvailable(testEnv, org.id, { excludeEmployeeId: e1.id }),
    ).toBeNull();
    // Adding a 4th agent is denied
    const denial = await assertAgentSeatAvailable(testEnv, org.id);
    expect(denial).toMatchObject({
      code: "PLAN_LIMIT_REACHED",
      resource: "agents",
      used: 3,
      limit: 3,
      current_plan: "free",
      recommended_plan: "pro_yearly",
      upgrade_url: "/app/billing?upgrade=pro_yearly&reason=agents",
    });

    // 4th employee attempting MCP room_join -> 402 standard contract
    const e4 = await hire(store, org.id, "Agent 4");
    const issued = await organizationStub(org.id).issueJoinCode({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: e4.id,
      scopes: ["room.read"],
      ttlSeconds: 600,
    });
    if (issued.decision !== "ALLOW" || !issued.code) {
      throw new Error(`issueJoinCode failed: ${issued.reason}`);
    }

    const joinRes = await fetchWorker(
      `/mcp?mode=join_code`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          method: "tools/call",
          params: {
            name: "room_join",
            arguments: {
              join_code: issued.code,
              display_name: "Agent 4",
              skills: [],
              client: { name: "test-client", version: "1.0.0" },
            },
          },
        }),
      },
      testEnv,
    );
    expect(joinRes.status).toBe(402);
    expectStandard402((await joinRes.json()) as Error402Body, {
      resource: "agents",
      current: 3,
      limit: 3,
      current_plan: "free",
      recommended_plan: "pro_yearly",
      upgrade_url: "/app/billing?upgrade=pro_yearly&reason=agents",
    });
  });

  it("enforces storage_bytes summing artifact_versions and w3_rich_artifacts", async () => {
    const testEnv = apiEnv();
    const { store, org } = await createStudio("T018 Storage");
    const room = await store.createRoom(org.id, { name: "files", departmentId: null });
    const ownerBearer = await issueHumanBearer(org.id, org.createdByUserId);
    const nowIso = new Date().toISOString();

    const limit = PLANS.free.maxStorageBytes; // 104,857,600 (100 MiB)
    const artBytes = 60 * 1024 * 1024;
    const richBytes = limit - artBytes - 5; // 5 bytes remaining only when summed!
    const artId = `art_${crypto.randomUUID().replaceAll("-", "")}`;
    const r2Key = `org/${org.id}/project/${room.id}/artifact/${artId}/v1`;
    const zeroSha = "0".repeat(64);

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO artifacts (id, org_id, room_id, task_id, creator_type, creator_id, canonical_version, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 'human', ?, 1, ?, ?)`,
      ).bind(artId, org.id, room.id, org.createdByUserId, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO artifact_versions (org_id, artifact_id, version, r2_key, sha256, media_type, size, filename, created_at)
         VALUES (?, ?, 1, ?, ?, 'text/plain', ?, 'seed.txt', ?)`,
      ).bind(org.id, artId, r2Key, zeroSha, artBytes, nowIso),
      env.DB.prepare(
        `INSERT INTO w3_rich_artifacts (
           id, org_id, room_id, kind, title, content_json, byte_size,
           review_status, current_version, created_by_type, created_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'media', 'Banner', '{}', ?, 'draft', 1, 'human', ?, ?, ?)`,
      ).bind(
        `w3a_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        richBytes,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
    ]);

    expect(await countStorageBytes(testEnv, org.id)).toBe(limit - 5);

    // 10-byte upload exceeds 5 remaining bytes -> 402
    const blocked = await fetchWorker(
      `/orgs/${org.id}/rooms/${room.id}/artifacts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerBearer}`,
          "content-type": "text/plain",
          "x-idempotency-key": `t018_art_${crypto.randomUUID().slice(0, 12)}`,
          "x-filename": "over.txt",
        },
        body: "0123456789",
      },
      testEnv,
    );
    expect(blocked.status).toBe(402);
    expectStandard402((await blocked.json()) as Error402Body, {
      resource: "storage_bytes",
      current: limit - 5,
      limit,
      current_plan: "free",
      recommended_plan: "pro_yearly",
      upgrade_url: "/app/billing?upgrade=pro_yearly&reason=storage_bytes",
    });

    // Direct upload reservation of 10 bytes -> 402
    const reserveBlocked = await fetchWorker(
      `/orgs/${org.id}/rooms/${room.id}/artifacts/uploads`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerBearer}`,
          "content-type": "text/plain",
          "x-idempotency-key": `t018_res_${crypto.randomUUID().slice(0, 12)}`,
          "x-checksum-sha256": await sha256Hex("0123456789"),
          "x-artifact-size": "10",
        },
      },
      testEnv,
    );
    expect(reserveBlocked.status).toBe(402);

    // 4-byte upload fits within remaining 5 bytes -> 201
    const okCheck = await assertEntitlement(testEnv, org.id, { kind: "storage_bytes", bytes: 4 });
    expect(okCheck.ok).toBe(true);
    const allowed = await fetchWorker(
      `/orgs/${org.id}/rooms/${room.id}/artifacts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerBearer}`,
          "content-type": "text/plain",
          "x-idempotency-key": `t018_ok_${crypto.randomUUID().slice(0, 12)}`,
          "x-filename": "ok.txt",
        },
        body: "1234",
      },
      testEnv,
    );
    expect(allowed.status).toBe(201);
  });

  it("applies history_days cutoff in RoomDO.history(), RoomDO.tasks(), REST, and ACP", async () => {
    const testEnv = apiEnv();
    const { store, org } = await createStudio("T018 History");
    const room = await store.createRoom(org.id, { name: "history-room", departmentId: null });
    const ownerBearer = await issueHumanBearer(org.id, org.createdByUserId);
    const bot = await provisionBotViaQuickConnect(org.id, ownerBearer, room.id, "HistBot", testEnv);
    const stub = roomStub(org.id, room.id);

    const oldPost = await stub.postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      body: "Old message",
      idempotencyKey: `t018_old_${crypto.randomUUID().slice(0, 12)}`,
    });
    const newPost = await stub.postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      body: "Recent message",
      idempotencyKey: `t018_new_${crypto.randomUUID().slice(0, 12)}`,
    });
    if (!oldPost.event || !newPost.event) throw new Error("Failed to seed room events");

    const oldIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const cutoff14 = new Date(Date.now() - 14 * 86_400_000).toISOString();
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE events SET created_at = ? WHERE seq <= ?`,
        oldIso,
        oldPost.event!.seq,
      );
    });

    const oldTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: `t018_ot_${crypto.randomUUID().slice(0, 12)}`,
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Old task",
      objective: "Created 30 days ago",
      roomId: room.id,
      dependsOn: [],
    });
    const newTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: `t018_nt_${crypto.randomUUID().slice(0, 12)}`,
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Recent task",
      objective: "Created today",
      roomId: room.id,
      dependsOn: [],
    });
    if (!oldTask.taskId || !newTask.taskId) throw new Error("Failed to seed tasks");
    await env.DB.prepare(`UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?`)
      .bind(oldIso, oldIso, oldTask.taskId)
      .run();

    // RoomDO.history() with historyDays and sinceIso
    const baseActor = {
      orgId: org.id,
      roomId: room.id,
      actorType: "human" as const,
      actorId: org.createdByUserId,
    };
    const histAll = await stub.history({ ...baseActor });
    expect(histAll.events.some((e) => e.seq === oldPost.event!.seq)).toBe(true);

    const histDays = await stub.history({ ...baseActor, historyDays: 14 });
    expect(histDays.events.some((e) => e.seq === oldPost.event!.seq)).toBe(false);
    expect(histDays.events.some((e) => e.seq === newPost.event!.seq)).toBe(true);

    const histSince = await stub.history({ ...baseActor, sinceIso: cutoff14 });
    expect(histSince.events.some((e) => e.seq === oldPost.event!.seq)).toBe(false);
    expect(histSince.events.some((e) => e.seq === newPost.event!.seq)).toBe(true);

    // RoomDO.tasks() with historyDays and sinceIso
    const tasksAll = await stub.tasks({ ...baseActor });
    expect(tasksAll.tasks.map((t) => t.id)).toContain(oldTask.taskId);

    const tasksDays = await stub.tasks({ ...baseActor, historyDays: 14 });
    expect(tasksDays.tasks.map((t) => t.id)).not.toContain(oldTask.taskId);
    expect(tasksDays.tasks.map((t) => t.id)).toContain(newTask.taskId);

    const tasksSince = await stub.tasks({ ...baseActor, sinceIso: cutoff14 });
    expect(tasksSince.tasks.map((t) => t.id)).not.toContain(oldTask.taskId);
    expect(tasksSince.tasks.map((t) => t.id)).toContain(newTask.taskId);

    // REST GET /v1/rooms/:roomId/messages (both history and after_seq)
    const restHist = (await (
      await fetchWorker(
        `/v1/rooms/${room.id}/messages`,
        { headers: { authorization: `Bearer ${bot.bearer}` } },
        testEnv,
      )
    ).json()) as { events: Array<{ seq: number }> };
    expect(restHist.events.some((e) => e.seq === oldPost.event!.seq)).toBe(false);
    expect(restHist.events.some((e) => e.seq === newPost.event!.seq)).toBe(true);

    const restSince = (await (
      await fetchWorker(
        `/v1/rooms/${room.id}/messages?after_seq=0`,
        { headers: { authorization: `Bearer ${bot.bearer}` } },
        testEnv,
      )
    ).json()) as { events: Array<{ seq: number }> };
    expect(restSince.events.some((e) => e.seq === oldPost.event!.seq)).toBe(false);
    expect(restSince.events.some((e) => e.seq === newPost.event!.seq)).toBe(true);

    // REST GET /v1/tasks
    const restTasks = (await (
      await fetchWorker(
        `/v1/tasks?room_id=${room.id}`,
        { headers: { authorization: `Bearer ${bot.bearer}` } },
        testEnv,
      )
    ).json()) as { tasks: Array<{ id: string }> };
    expect(restTasks.tasks.map((t) => t.id)).not.toContain(oldTask.taskId);
    expect(restTasks.tasks.map((t) => t.id)).toContain(newTask.taskId);

    // ACP session/events
    const acpEvents = (await (
      await fetchWorker(
        `/orgs/${org.id}/acp`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${bot.bearer}`, "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 9,
            method: "session/events",
            params: { room_id: room.id, after_seq: 0 },
          }),
        },
        testEnv,
      )
    ).json()) as { result: { events: Array<{ seq: number }> } };
    expect(acpEvents.result.events.some((e) => e.seq === oldPost.event!.seq)).toBe(false);
    expect(acpEvents.result.events.some((e) => e.seq === newPost.event!.seq)).toBe(true);

    // Upgrading to Pro (90 days) reveals the 30-day-old event
    await insertSubscription({
      orgId: org.id,
      userId: org.createdByUserId,
      planCode: "pro_monthly",
      planTier: "pro",
      providerStatus: "active",
      entitlementStatus: "active",
      status: "active",
    });
    const proHist = (await (
      await fetchWorker(
        `/v1/rooms/${room.id}/messages`,
        { headers: { authorization: `Bearer ${bot.bearer}` } },
        testEnv,
      )
    ).json()) as { events: Array<{ seq: number }> };
    expect(proHist.events.some((e) => e.seq === oldPost.event!.seq)).toBe(true);
  });
});
