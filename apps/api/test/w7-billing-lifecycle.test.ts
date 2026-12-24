import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { registerBillingRoutes } from "../src/billing-route";
import { generateGatewayToken } from "../src/gateway-auth";
import { registerV1RestRoutes } from "../src/v1-rest-route";
import {
  allowInFlightWorkCompletion,
  evaluateW7ResourceCreation,
  recordServerUsageMeters,
  registerW7MeteringBillingRoutes,
  resolveW7HistoryDays,
  type AppEnv,
} from "../src/w7-metering-billing";
import { createStudio, hire, openBrowserSession, organizationStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const RAW_WEBHOOK_KEY = new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256);
const PLACEHOLDER_WEBHOOK_SECRET = ["whsec", btoa(String.fromCharCode(...RAW_WEBHOOK_KEY))].join(
  "_",
);

const ALL_W7_FLAGS_ON: Record<string, string> = {
  W1_IMMUTABLE_AUDIT_ENABLED: "1",
  W7_METERING_V2_ENABLED: "1",
  W7_DODO_LIFECYCLE_ENABLED: "1",
  W7_ENTITLEMENTS_V2_ENABLED: "1",
  BILLING_OVERAGE_ENABLED: "0",
  BILLING_EXTENDED_PLANS_ENABLED: "0",
  DODO_API_BASE: "https://test.dodopayments.com",
  DODO_PAYMENTS_API_KEY: "placeholder_dodo_test_api_key_0001",
  DODO_PAYMENTS_WEBHOOK_KEY: PLACEHOLDER_WEBHOOK_SECRET,
  WEB_ORIGIN: "https://console.example.test",
  DODO_PRODUCT_PRO_MONTHLY: "pdt_placeholderW7ProMonthly",
  DODO_PRODUCT_PRO_YEARLY: "pdt_placeholderW7ProYearly",
  DODO_PRODUCT_TEAM_MONTHLY: "pdt_placeholderW7TeamMonthly",
  DODO_PRODUCT_TEAM_YEARLY: "pdt_placeholderW7TeamYearly",
  DODO_PRODUCT_BUSINESS_MONTHLY: "pdt_placeholderW7BusinessMonthly",
};

function w7Env(overrides: Record<string, string | undefined> = {}): Env {
  const base: Record<string, unknown> = {
    ...env,
    ...ALL_W7_FLAGS_ON,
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

function createDefaultMockDodoFetcher(
  onCall?: (info: { url: string; method: string; body: Record<string, unknown> | null }) => void,
): typeof fetch {
  let seq = 0;
  return async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    onCall?.({ url, method, body });
    if (url.endsWith("/checkouts")) {
      seq += 1;
      const sid = `cks_w7_mock_${seq}`;
      return new Response(
        JSON.stringify({
          session_id: sid,
          checkout_url: `https://test.checkout.dodopayments.com/session/${sid}`,
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/change-plan")) {
      return new Response(JSON.stringify({ status: "accepted" }), { status: 202 });
    }
    if (url.endsWith("/refunds")) {
      seq += 1;
      return new Response(JSON.stringify({ refund_id: `dref_w7_mock_${seq}` }), { status: 200 });
    }
    if (method === "PATCH") {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "unexpected_dodo_path" }), { status: 404 });
  };
}

function createW7TestApp(
  extra: { fetcher?: typeof fetch; disableDefaultFetcher?: boolean } = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const header = c.req.header("x-request-id");
    const requestId =
      header && /^[A-Za-z0-9_-]{8,80}$/.test(header)
        ? header
        : `req_${crypto.randomUUID().replaceAll("-", "")}`;
    c.set("requestId", requestId);
    await next();
  });
  const fetcher = extra.disableDefaultFetcher
    ? extra.fetcher
    : (extra.fetcher ?? createDefaultMockDodoFetcher());
  registerW7MeteringBillingRoutes(app, fetcher ? { fetcher } : {});
  return app;
}

async function issueHumanToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) throw new Error(`Missing human token: ${issued.reason}`);
  return issued.token;
}

async function apiJson<T = Record<string, unknown>>(
  app: Hono<AppEnv>,
  testEnv: Env,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...extraHeaders };
  const hasIdempotencyKey = Object.keys(headers).some(
    (header) => header.toLowerCase() === "idempotency-key",
  );
  if (method.toUpperCase() !== "GET" && !hasIdempotencyKey) {
    headers["Idempotency-Key"] = `test-w7-${crypto.randomUUID()}`;
  }
  if (token) headers.authorization = `Bearer ${token}`;
  let bodyStr: string | undefined;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    bodyStr = JSON.stringify(body);
  }
  const req = new Request(`https://api.kumiro.example${path}`, {
    method,
    headers,
    body: bodyStr,
  });
  const res = await app.fetch(req, testEnv, ctx);
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function signWebhook(
  id: string,
  ts: string,
  body: string,
  key: Uint8Array<ArrayBuffer> = RAW_WEBHOOK_KEY,
): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(`${id}.${ts}.${body}`)),
  );
  return "v1," + btoa(String.fromCharCode(...mac));
}

async function deliverV2Webhook(
  app: Hono<AppEnv>,
  testEnv: Env,
  payload: Record<string, unknown>,
  options: { id?: string; ts?: number; signature?: string } = {},
) {
  const id = options.id ?? `wh_evt_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const ts = String(options.ts ?? Math.floor(Date.now() / 1000));
  const raw = JSON.stringify(payload);
  const sig = options.signature ?? (await signWebhook(id, ts, raw));
  const res = await app.fetch(
    new Request("https://api.kumiro.example/billing/v2/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": ts,
        "webhook-signature": sig,
      },
      body: raw,
    }),
    testEnv,
    ctx,
  );
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data, eventId: id };
}

describe("Wave W7-1 / W7-2 / W7-3: Metering, Dodo Billing Lifecycle, and Entitlements", () => {
  it("fails closed with 404 FEATURE_DISABLED when W7 flags are off", async () => {
    const { org } = await createStudio("W7 Flags Off Org");
    const token = await issueHumanToken(org.id, org.createdByUserId);
    const app = createW7TestApp();
    const offEnv = w7Env({
      W7_METERING_V2_ENABLED: "0",
      W7_DODO_LIFECYCLE_ENABLED: "0",
      W7_ENTITLEMENTS_V2_ENABLED: "0",
    });

    const checks: Array<[string, string, unknown?]> = [
      ["GET", `/orgs/${org.id}/metering`],
      ["POST", `/orgs/${org.id}/metering/record`, { agent_messages: 1 }],
      ["GET", `/orgs/${org.id}/billing/v2`],
      ["POST", `/orgs/${org.id}/billing/v2/trial`, {}],
      ["POST", `/orgs/${org.id}/billing/v2/subscription`, { plan_code: "pro" }],
      ["POST", `/orgs/${org.id}/billing/v2/cancel`, {}],
      ["POST", `/orgs/${org.id}/billing/v2/refund`, {}],
      ["POST", `/billing/v2/webhook`, { type: "payment.succeeded" }],
      ["GET", `/orgs/${org.id}/entitlements/v2`],
      ["POST", `/orgs/${org.id}/entitlements/v2/check`, { resource: "rooms" }],
    ];

    for (const [method, path, body] of checks) {
      const res = await apiJson<{ error: { code: string } }>(
        app,
        offEnv,
        method,
        path,
        token,
        body,
      );
      expect(res.status).toBe(404);
      expect(res.data.error.code).toBe("FEATURE_DISABLED");
    }
  });

  it("W7-1: computes live aggregates + atomic meter increments + respects BILLING_OVERAGE_ENABLED", async () => {
    const { store, org } = await createStudio("W7 Metering Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const app = createW7TestApp();
    const nowIso = new Date().toISOString();
    const periodYm = nowIso.slice(0, 7);

    // Seed live rooms, tasks, pack installation, chat connector, and runtime actor
    const room = await store.createRoom(org.id, { name: "Meter Room 1", departmentId: null });
    const emp = await hire(store, org.id, "Meter Bot");
    const stub = organizationStub(org.id);
    await stub.adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
    });
    const empRole = await store.getRoleByCode(org.id, "employee");
    if (!empRole) throw new Error("Missing employee role");
    await stub.assignRole({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
      roleId: empRole.id,
    });
    const runtime = await openBrowserSession(org, emp.id, ["room.read", "room.message.send"]);

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO tasks (
           id, org_id, title, objective, state, creator_type, creator_id, room_id,
           handoff_count, human_review_required, version, created_at, updated_at
         ) VALUES (?, ?, 'Completed Task', 'Done', 'COMPLETED', 'human', ?, ?, 0, 0, 1, ?, ?)`,
      ).bind(
        `task_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        org.createdByUserId,
        room.id,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO w4_pack_installations (
           id, org_id, room_id, pack_id, pack_version, pack_source, manifest_json,
           installed_by, status, installed_at, updated_at
         ) VALUES (?, ?, ?, 'pack-ops', '1.0.0', 'builtin', '{}', ?, 'active', ?, ?)`,
      ).bind(
        `inst_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO w5_chat_connectors (
           id, org_id, room_id, employee_id, channel, external_target_id, secret_enc,
           secret_hint, wake_policy, sender_allowlist_json, status, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'slack', 'C01234', 'enc_placeholder', '...1234', 'allowlist', '[]', 'active', ?, ?, ?)`,
      ).bind(
        `conn_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        emp.id,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
    ]);

    // 1. Server-side metering increments meters atomically while BILLING_OVERAGE_ENABLED = "0"
    const offOverageEnv = w7Env({ BILLING_OVERAGE_ENABLED: "0" });
    const clientDenied = await apiJson(
      app,
      offOverageEnv,
      "POST",
      `/orgs/${org.id}/metering/record`,
      runtime.token,
      { period_ym: periodYm, agent_messages: 1200, runner_minutes: 75 },
      { "x-employee-id": emp.id },
    );
    expect(clientDenied.status).toBe(403);

    const rec1 = await recordServerUsageMeters(offOverageEnv, org.id, {
      period_ym: periodYm,
      agent_messages: 1200,
      runner_minutes: 75,
    });
    expect(rec1).not.toBeNull();
    expect(rec1!.meters.agent_messages).toBe(1200);
    expect(rec1!.meters.runner_minutes).toBe(75);
    expect(rec1!.overage_enabled).toBe(false);
    expect(rec1!.estimated_cents).toBe(0);
    expect(rec1!.billed_status).toBe("disabled_off");

    const getOff = await apiJson<{
      usage: Record<string, number>;
      live_aggregates: Record<string, number>;
      utilization_pct: Record<string, number | null>;
      overage: { overage_enabled: boolean; estimated_cents: number; billed_status: string };
    }>(app, offOverageEnv, "GET", `/orgs/${org.id}/metering?period_ym=${periodYm}`, ownerToken);
    expect(getOff.status).toBe(200);
    expect(getOff.data.live_aggregates.rooms_active).toBe(1);
    expect(getOff.data.live_aggregates.tasks_completed).toBe(1);
    expect(getOff.data.live_aggregates.packs_installed).toBe(1);
    expect(getOff.data.live_aggregates.integrations_active).toBe(1);
    expect(getOff.data.usage.agent_messages).toBe(1200);
    expect(getOff.data.utilization_pct.agent_messages).toBe(120);
    expect(getOff.data.overage.overage_enabled).toBe(false);
    expect(getOff.data.overage.estimated_cents).toBe(0);
    expect(getOff.data.overage.billed_status).toBe("disabled_off");

    // 2. Flip BILLING_OVERAGE_ENABLED = "1" with configurable rates -> computes exact preview cents
    const onOverageEnv = w7Env({
      BILLING_OVERAGE_ENABLED: "1",
      OVERAGE_RATE_AGENT_MESSAGE_CENTS: "2",
      OVERAGE_RATE_RUNNER_MINUTE_CENTS: "10",
    });
    const rec2 = await recordServerUsageMeters(onOverageEnv, org.id, {
      period_ym: periodYm,
      agent_messages: 50,
      runner_minutes: 5,
    });
    expect(rec2).not.toBeNull();
    expect(rec2!.meters.agent_messages).toBe(1250); // 250 overage * 2c = 500c
    expect(rec2!.meters.runner_minutes).toBe(80); // 20 overage * 10c = 200c
    expect(rec2!.overage_enabled).toBe(true);
    expect(rec2!.billed_status).toBe("recorded_preview");
    expect(rec2!.estimated_cents).toBe(700);
    expect(rec2!.recorded_ledger.length).toBe(2);

    // The same producer id is idempotent within a tenant, but independent across tenants.
    const { org: secondOrg } = await createStudio("W7 Metering Tenant Boundary Org");
    const eventId = "meter-operation-cross-tenant-001";
    const firstTenant = await recordServerUsageMeters(onOverageEnv, org.id, {
      period_ym: periodYm,
      event_id: eventId,
      agent_messages: 3,
    });
    const replay = await recordServerUsageMeters(onOverageEnv, org.id, {
      period_ym: periodYm,
      event_id: eventId,
      agent_messages: 3,
    });
    const secondTenant = await recordServerUsageMeters(onOverageEnv, secondOrg.id, {
      period_ym: periodYm,
      event_id: eventId,
      agent_messages: 3,
    });
    expect(firstTenant!.meters.agent_messages).toBe(1253);
    expect(replay!.meters.agent_messages).toBe(1253);
    expect(secondTenant!.meters.agent_messages).toBe(3);
  });

  it("W7 metering journal recovers a failed ledger write and fences concurrent duplicate replays", async () => {
    const { org } = await createStudio("W7 Metering Fault Recovery Org");
    const envWithOverage = w7Env({
      BILLING_OVERAGE_ENABLED: "1",
      OVERAGE_RATE_AGENT_MESSAGE_CENTS: "2",
    });
    const periodYm = new Date().toISOString().slice(0, 7);
    const eventId = "meter-fault-recovery-20261224-001";
    const storageEventId = `${org.id}:${eventId}`;
    const nowIso = new Date().toISOString();

    await envWithOverage.DB.prepare(
      `INSERT INTO w7_usage_meters (
         org_id, period_ym, agent_messages, tasks_completed, runner_minutes,
         storage_bytes, packs_installed, integrations_active, updated_at
       ) VALUES (?, ?, 999, 0, 0, 0, 0, 0, ?)`,
    )
      .bind(org.id, periodYm, nowIso)
      .run();
    await envWithOverage.DB.prepare(
      `CREATE TRIGGER injected_ledger_failure
       BEFORE INSERT ON w7_overage_ledger
       BEGIN
         SELECT RAISE(ABORT, 'injected_ledger_failure');
       END`,
    ).run();

    const recordEvent = () =>
      recordServerUsageMeters(envWithOverage, org.id, {
        period_ym: periodYm,
        event_id: eventId,
        agent_messages: 2,
      });
    await expect(recordEvent()).rejects.toThrow();

    const afterInjectedFailure = await envWithOverage.DB.prepare(
      `SELECT agent_messages FROM w7_usage_meters WHERE org_id = ? AND period_ym = ?`,
    )
      .bind(org.id, periodYm)
      .first<{ agent_messages: number }>();
    const journalAfterFailure = await envWithOverage.DB.prepare(
      `SELECT status, previous_meter_json FROM w7_usage_events WHERE event_id = ?`,
    )
      .bind(storageEventId)
      .first<{ status: string; previous_meter_json: string }>();
    const ledgerAfterFailure = await envWithOverage.DB.prepare(
      `SELECT COUNT(*) AS count FROM w7_overage_ledger WHERE source_event_id = ?`,
    )
      .bind(storageEventId)
      .first<{ count: number }>();
    expect(afterInjectedFailure?.agent_messages).toBe(1001);
    expect(journalAfterFailure?.status).toBe("metered");
    expect(JSON.parse(journalAfterFailure!.previous_meter_json).agent_messages).toBe(999);
    expect(ledgerAfterFailure?.count).toBe(0);

    await envWithOverage.DB.prepare("DROP TRIGGER injected_ledger_failure").run();
    const [replayA, replayB] = await Promise.all([recordEvent(), recordEvent()]);
    expect(replayA?.meters.agent_messages).toBe(1001);
    expect(replayB?.meters.agent_messages).toBe(1001);

    const recoveredLedger = await envWithOverage.DB.prepare(
      `SELECT metric, overage_units, estimated_cents, source_event_id
         FROM w7_overage_ledger WHERE source_event_id = ?`,
    )
      .bind(storageEventId)
      .all<{
        metric: string;
        overage_units: number;
        estimated_cents: number;
        source_event_id: string;
      }>();
    const journalAfterRecovery = await envWithOverage.DB.prepare(
      `SELECT status FROM w7_usage_events WHERE event_id = ?`,
    )
      .bind(storageEventId)
      .first<{ status: string }>();
    expect(recoveredLedger.results).toHaveLength(1);
    expect(recoveredLedger.results?.[0]).toMatchObject({
      metric: "agent_messages",
      overage_units: 1,
      estimated_cents: 2,
      source_event_id: storageEventId,
    });
    expect(journalAfterRecovery?.status).toBe("completed");

    const mismatchedReplay = await recordServerUsageMeters(envWithOverage, org.id, {
      period_ym: periodYm,
      event_id: eventId,
      agent_messages: 3,
    });
    expect(mismatchedReplay).toBeNull();
    const finalMeter = await envWithOverage.DB.prepare(
      `SELECT agent_messages FROM w7_usage_meters WHERE org_id = ? AND period_ym = ?`,
    )
      .bind(org.id, periodYm)
      .first<{ agent_messages: number }>();
    expect(finalMeter?.agent_messages).toBe(1001);
  });

  it("W7-2 E2E: trial -> paid Team monthly (2 seats $40) -> yearly -> +1 seat ($600) -> payment.failed past_due -> replay ignored -> payment.succeeded -> cancel -> 14d 100% refund", async () => {
    const { org } = await createStudio("W7 Lifecycle E2E Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const dodoCalls: string[] = [];
    const app = createW7TestApp({
      fetcher: createDefaultMockDodoFetcher(({ url, method, body }) => {
        const path = new URL(url).pathname;
        dodoCalls.push(
          `${method} ${path}${body?.cancel_at_next_billing_date === true ? ":eop" : ""}`,
        );
      }),
    });
    const testEnv = w7Env();

    // 0. Public plan catalog derives from canonical packages/domain/src/plans.ts
    const initialGet = await apiJson<{
      available_plans: Array<{
        plan_code: string;
        monthly_cents: number;
        yearly_cents: number;
        min_seats: number;
        max_seats: number;
        limits: {
          rooms: number | null;
          rooms_per_seat: boolean;
          packs: number | null;
          integrations: number | null;
        };
      }>;
      dodo: { host: string; mode: string };
      subscription: { status: string; plan_code: string };
    }>(app, testEnv, "GET", `/orgs/${org.id}/billing/v2`, ownerToken);
    expect(initialGet.status).toBe(200);
    expect(initialGet.data.subscription.plan_code).toBe("free");
    expect(initialGet.data.dodo.host).toBe("https://test.dodopayments.com");
    expect(initialGet.data.available_plans.map((p) => p.plan_code)).toEqual([
      "free",
      "pro",
      "team",
    ]);
    const proPlan = initialGet.data.available_plans.find((p) => p.plan_code === "pro")!;
    const teamPlan = initialGet.data.available_plans.find((p) => p.plan_code === "team")!;
    expect(proPlan.monthly_cents).toBe(800);
    expect(proPlan.limits.packs).toBe(4);
    expect(proPlan.limits.integrations).toBe(10);
    expect(teamPlan.monthly_cents).toBe(2000);
    expect(teamPlan.min_seats).toBe(2);
    expect(teamPlan.max_seats).toBe(200);
    expect(teamPlan.limits.rooms).toBe(50);
    expect(teamPlan.limits.rooms_per_seat).toBe(true);

    // 1. Start 14-day trial via unified POST /checkouts + signed webhook (never local NULL trial)
    const trialRes = await apiJson<{
      status: string;
      checkout_url: string | null;
      session_id: string | null;
      invoice: null;
    }>(app, testEnv, "POST", `/orgs/${org.id}/billing/v2/trial`, ownerToken, {
      plan_code: "team",
      billing_interval: "monthly",
      seat_quantity: 2,
    });
    expect(trialRes.status).toBe(202);
    expect(trialRes.data.checkout_url).toContain("dodopayments.com");
    expect(trialRes.data.invoice).toBeNull();

    const simSubId = `sub_sim_${org.id.slice(-8)}`;
    const trialEndIso = new Date(Date.now() + 14 * 86_400_000).toISOString();
    const trialWh = await deliverV2Webhook(app, testEnv, {
      type: "subscription.active",
      data: {
        subscription_id: simSubId,
        product_id: "pdt_placeholderW7TeamMonthly",
        status: "trialing",
        quantity: 2,
        trial_end: trialEndIso,
        next_billing_date: trialEndIso,
        customer: { customer_id: "cus_w7_e2e_01" },
        metadata: { org_id: org.id },
      },
    });
    expect(trialWh.status).toBe(200);
    expect(trialWh.data.status).toBe("trialing");

    // Second trial must fail with 409 TRIAL_ALREADY_USED
    const trialDup = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/trial`,
      ownerToken,
      {},
    );
    expect(trialDup.status).toBe(409);
    expect(trialDup.data.error.code).toBe("TRIAL_ALREADY_USED");

    // 2. Payment succeeds -> converts trialing -> active and records invoice ($40)
    const pay1Wh = await deliverV2Webhook(app, testEnv, {
      type: "payment.succeeded",
      data: {
        subscription_id: simSubId,
        payment_id: "pay_w7_e2e_1",
        total_amount: 4000,
        tax: 0,
        currency: "USD",
        metadata: { org_id: org.id },
      },
    });
    expect(pay1Wh.status).toBe(200);
    expect(pay1Wh.data.status).toBe("active");

    // 3. Switch interval to yearly ($200/seat/yr * 2 = 40000 cents)
    const switchYearly = await apiJson<{
      status: string;
      amount_cents: number;
    }>(app, testEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerToken, {
      plan_code: "team",
      billing_interval: "yearly",
      seat_quantity: 2,
      action: "change_interval",
    });
    expect(switchYearly.status).toBe(202);
    expect(switchYearly.data.amount_cents).toBe(40000);

    const yearlyWh = await deliverV2Webhook(app, testEnv, {
      type: "subscription.plan_changed",
      data: {
        subscription_id: simSubId,
        product_id: "pdt_placeholderW7TeamYearly",
        quantity: 2,
        metadata: { org_id: org.id },
      },
    });
    expect(yearlyWh.status).toBe(200);

    // 4. Add seat (+1 seat => 3 seats * $200/yr = 60000 cents)
    const addSeat = await apiJson<{
      status: string;
      amount_cents: number;
    }>(app, testEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerToken, {
      plan_code: "team",
      billing_interval: "yearly",
      seat_quantity: 3,
      action: "update_seats",
    });
    expect(addSeat.status).toBe(202);
    expect(addSeat.data.amount_cents).toBe(60000);

    const seatWh = await deliverV2Webhook(app, testEnv, {
      type: "subscription.plan_changed",
      data: {
        subscription_id: simSubId,
        product_id: "pdt_placeholderW7TeamYearly",
        quantity: 3,
        metadata: { org_id: org.id },
      },
    });
    expect(seatWh.status).toBe(200);

    const pay3Wh = await deliverV2Webhook(app, testEnv, {
      type: "payment.succeeded",
      data: {
        subscription_id: simSubId,
        payment_id: "pay_w7_e2e_3",
        total_amount: 60000,
        currency: "USD",
        metadata: { org_id: org.id },
      },
    });
    expect(pay3Wh.status).toBe(200);

    const seatBilling = await apiJson<{
      invoices: Array<{ id: string; dodo_invoice_id: string | null; amount_cents: number }>;
    }>(app, testEnv, "GET", `/orgs/${org.id}/billing/v2`, ownerToken);
    const addSeatInvoice = seatBilling.data.invoices.find(
      (i) => i.dodo_invoice_id === "pay_w7_e2e_3",
    );
    expect(addSeatInvoice?.amount_cents).toBe(60000);

    // 5. Failed payment webhook -> past_due (grace preserves team entitlement!)
    const failEvent = await deliverV2Webhook(
      app,
      testEnv,
      {
        type: "payment.failed",
        data: {
          subscription_id: simSubId,
          payment_id: "pay_w7_e2e_fail_1",
          metadata: { org_id: org.id },
        },
      },
      { id: "evt_w7_fail_001" },
    );
    expect(failEvent.status).toBe(200);
    expect(failEvent.data.status).toBe("past_due");
    expect(failEvent.data.dunning_attempt).toBe(1);

    const dunningEnt = await evaluateW7ResourceCreation(testEnv, org.id, "rooms");
    expect(dunningEnt.allow).toBe(true);
    expect(dunningEnt.current_plan).toBe("team");

    // 6. Duplicate webhook replay is ignored idempotently
    const replayFail = await deliverV2Webhook(
      app,
      testEnv,
      {
        type: "payment.failed",
        data: {
          subscription_id: simSubId,
          payment_id: "pay_w7_e2e_fail_1",
          metadata: { org_id: org.id },
        },
      },
      { id: "evt_w7_fail_001" },
    );
    expect(replayFail.status).toBe(200);
    expect(replayFail.data.duplicate).toBe(true);
    const afterReplay = await apiJson<{
      subscription: { dunning_attempt: number; status: string };
    }>(app, testEnv, "GET", `/orgs/${org.id}/billing/v2`, ownerToken);
    expect(afterReplay.data.subscription.dunning_attempt).toBe(1);
    expect(afterReplay.data.subscription.status).toBe("past_due");

    // 7. Payment succeeded webhook -> recovers from past_due back to active
    const recoverEvent = await deliverV2Webhook(
      app,
      testEnv,
      {
        type: "payment.succeeded",
        data: {
          subscription_id: simSubId,
          payment_id: "pay_w7_e2e_3",
          total_amount: 60000,
          metadata: { org_id: org.id },
        },
      },
      { id: "evt_w7_ok_002" },
    );
    expect(recoverEvent.status).toBe(200);
    expect(recoverEvent.data.status).toBe("active");
    expect(recoverEvent.data.recovered_from_dunning).toBe(true);

    // 8. Immediate cancel subscription -> status 'canceled'
    const cancelRes = await apiJson<{ subscription: { status: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/cancel`,
      ownerToken,
      { immediate: true, reason: "Testing 14-day refund flow" },
    );
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.data.subscription.status).toBe("canceled");

    // 9. 14-day 100% refund -> refunds 100% of 60000c paid invoice
    const refundRes = await apiJson<{
      refunded: boolean;
      refunded_cents: number;
      subscription: { status: string };
      invoice: { status: string; refunded_cents: number; amount_cents: number };
    }>(app, testEnv, "POST", `/orgs/${org.id}/billing/v2/refund`, ownerToken, {
      invoice_id: addSeatInvoice!.id,
      reason: "Within 14 day guarantee",
    });
    expect(refundRes.status).toBe(200);
    expect(refundRes.data.refunded).toBe(true);
    expect(refundRes.data.refunded_cents).toBe(60000);
    expect(refundRes.data.subscription.status).toBe("refunded");
    expect(refundRes.data.invoice.status).toBe("refunded");
    expect(refundRes.data.invoice.refunded_cents).toBe(60000);

    expect(dodoCalls).toEqual([
      "POST /checkouts",
      `POST /subscriptions/${simSubId}/change-plan`,
      `POST /subscriptions/${simSubId}/change-plan`,
      `PATCH /subscriptions/${simSubId}`,
      "POST /refunds",
    ]);
  });

  it("W7-2 edge: rejects refund after 14-day window with 409 REFUND_WINDOW_EXPIRED & rejects forged webhooks", async () => {
    const { org } = await createStudio("W7 Refund Window Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const app = createW7TestApp();
    const testEnv = w7Env();
    const subId = `sub_w7_edge_${org.id.slice(-8)}`;

    const subRes = await apiJson<{ amount_cents: number; checkout_url: string | null }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      ownerToken,
      { plan_code: "pro", billing_interval: "monthly" },
    );
    expect(subRes.status).toBe(202);
    expect(subRes.data.amount_cents).toBe(800);
    expect(subRes.data.checkout_url).toContain("dodopayments.com");

    await deliverV2Webhook(app, testEnv, {
      type: "subscription.active",
      data: {
        subscription_id: subId,
        product_id: "pdt_placeholderW7ProMonthly",
        metadata: { org_id: org.id },
      },
    });
    await deliverV2Webhook(app, testEnv, {
      type: "payment.succeeded",
      data: {
        subscription_id: subId,
        payment_id: "pay_w7_edge_1",
        total_amount: 800,
        metadata: { org_id: org.id },
      },
    });

    // Backdate first_paid_at by 15 days on unified billing_subscriptions
    const past15d = new Date(Date.now() - 15 * 86_400_000).toISOString();
    await env.DB.prepare(`UPDATE billing_subscriptions SET first_paid_at = ? WHERE org_id = ?`)
      .bind(past15d, org.id)
      .run();

    const refundExpired = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/refund`,
      ownerToken,
      {},
    );
    expect(refundExpired.status).toBe(409);
    expect(refundExpired.data.error.code).toBe("REFUND_WINDOW_EXPIRED");

    // Forged webhook signature must return 401 WEBHOOK_UNAUTHORIZED
    const forged = await deliverV2Webhook(
      app,
      testEnv,
      {
        type: "subscription.cancelled",
        data: { metadata: { org_id: org.id } },
      },
      { signature: "v1,aW52YWxpZF9zaWduYXR1cmU=" },
    );
    expect(forged.status).toBe(401);
    expect(forged.data).toMatchObject({ error: { code: "WEBHOOK_UNAUTHORIZED" } });
  });

  it("W7-2 guardrails: RBAC billing role, BILLING_EXTENDED_PLANS_ENABLED, and abuse lock", async () => {
    const { store, org } = await createStudio("W7 Guardrails Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const billingUser = await store.createHumanUser({ displayName: "Billing Specialist" });
    const memberUser = await store.createHumanUser({ displayName: "Regular Member" });
    const nowIso = new Date().toISOString();

    const stub = organizationStub(org.id);
    await stub.upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: billingUser.id,
      role: "member",
    });
    await stub.upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: memberUser.id,
      role: "member",
    });
    await env.DB.prepare(
      `INSERT INTO w7_org_role_bindings (id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at)
       VALUES (?, ?, ?, 'billing', '[]', ?, 'active', ?, ?)`,
    )
      .bind(
        `rb_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        billingUser.id,
        org.createdByUserId,
        nowIso,
        nowIso,
      )
      .run();

    const billingToken = await issueHumanToken(org.id, billingUser.id);
    const memberToken = await issueHumanToken(org.id, memberUser.id);
    const app = createW7TestApp();
    const defaultEnv = w7Env({ BILLING_EXTENDED_PLANS_ENABLED: "0" });

    // Member can READ billing v2, cannot mutate
    const memberRead = await apiJson<{ can_manage: boolean }>(
      app,
      defaultEnv,
      "GET",
      `/orgs/${org.id}/billing/v2`,
      memberToken,
    );
    expect(memberRead.status).toBe(200);
    expect(memberRead.data.can_manage).toBe(false);

    const memberMutate = await apiJson<{ error: { code: string } }>(
      app,
      defaultEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      memberToken,
      { plan_code: "pro" },
    );
    expect(memberMutate.status).toBe(403);
    expect(memberMutate.data.error.code).toBe("FORBIDDEN");

    // Part D1: business/enterprise blocked when BILLING_EXTENDED_PLANS_ENABLED = "0"
    for (const extPlan of ["business", "enterprise"] as const) {
      const blocked = await apiJson<{ error: { code: string } }>(
        app,
        defaultEnv,
        "POST",
        `/orgs/${org.id}/billing/v2/subscription`,
        billingToken,
        { plan_code: extPlan, billing_interval: "monthly", seat_quantity: 2 },
      );
      expect(blocked.status).toBe(403);
      expect(blocked.data.error.code).toBe("EXTENDED_PLANS_DISABLED");
    }

    // Extended plans enabled -> billing role requests configurable business plan (pending until signed webhook)
    const extEnv = w7Env({
      BILLING_EXTENDED_PLANS_ENABLED: "1",
      BILLING_BUSINESS_MONTHLY_CENTS: "5500",
    });
    const extOk = await apiJson<{
      status: string;
      amount_cents: number;
      pending_plan_code: string;
      dodo_subscription_id: string;
    }>(app, extEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, billingToken, {
      plan_code: "business",
      billing_interval: "monthly",
      seat_quantity: 2,
    });
    expect(extOk.status).toBe(202);
    expect(extOk.data.status).toBe("pending");
    expect(extOk.data.pending_plan_code).toBe("business");
    expect(extOk.data.amount_cents).toBe(11000);

    const extWh = await deliverV2Webhook(app, extEnv, {
      type: "subscription.active",
      data: {
        subscription_id: `sub_ext_biz_${org.id.slice(-8)}`,
        product_id: "pdt_placeholderW7BusinessMonthly",
        quantity: 2,
        metadata: { org_id: org.id },
      },
    });
    expect(extWh.status).toBe(200);
    expect(extWh.data.plan_code).toBe("business");

    // Abuse lock fails closed with 403 ORG_ABUSE_LOCKED
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at)
       VALUES (?, 1, 'chargeback_risk', 'admin@kumiro.example', ?)`,
    )
      .bind(org.id, nowIso)
      .run();

    const lockedSub = await apiJson<{ error: { code: string } }>(
      app,
      defaultEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      ownerToken,
      { plan_code: "pro" },
    );
    expect(lockedSub.status).toBe(403);
    expect(lockedSub.data.error.code).toBe("ORG_ABUSE_LOCKED");
  });

  it("W7-3: enforces UPGRADE_REQUIRED for new resources over quota while NEVER blocking in-flight work completion", async () => {
    const { store, org } = await createStudio("W7 Entitlements Org");
    const { org: otherOrg } = await createStudio("W7 Other Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const app = createW7TestApp();
    const testEnv = w7Env();
    const nowIso = new Date().toISOString();

    // Free plan limits (canonical plans.ts): 3 rooms / 3 agents / 14d history / 2 packs / 2 integrations
    const r1 = await store.createRoom(org.id, { name: "Room 1", departmentId: null });
    const r2 = await store.createRoom(org.id, { name: "Room 2", departmentId: null });
    await store.createRoom(org.id, { name: "Room 3", departmentId: null });
    await hire(store, org.id, "Agent 1");
    await hire(store, org.id, "Agent 2");
    await hire(store, org.id, "Agent 3");

    const taskId = `task_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO w4_pack_installations (
           id, org_id, room_id, pack_id, pack_version, pack_source, manifest_json,
           installed_by, status, installed_at, updated_at
         ) VALUES (?, ?, ?, 'pack-a', '1.0.0', 'builtin', '{}', ?, 'active', ?, ?)`,
      ).bind(
        `inst_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        r1.id,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO w4_pack_installations (
           id, org_id, room_id, pack_id, pack_version, pack_source, manifest_json,
           installed_by, status, installed_at, updated_at
         ) VALUES (?, ?, ?, 'pack-b', '1.0.0', 'builtin', '{}', ?, 'active', ?, ?)`,
      ).bind(
        `inst_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        r2.id,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO w5_tool_connectors (
           id, org_id, room_id, provider, mode, target_ref, secret_enc, secret_hint,
           config_json, status, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'github', 'read_only', 'kumiro/repo', 'enc_placeholder', '...9999', '{}', 'active', ?, ?, ?)`,
      ).bind(
        `tcon_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        r1.id,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO w5_tool_connectors (
           id, org_id, room_id, provider, mode, target_ref, secret_enc, secret_hint,
           config_json, status, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'figma', 'read_only', 'kumiro/file', 'enc_placeholder', '...8888', '{}', 'active', ?, ?, ?)`,
      ).bind(
        `tcon_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        r2.id,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO tasks (
           id, org_id, title, objective, state, creator_type, creator_id, room_id,
           handoff_count, human_review_required, version, created_at, updated_at
         ) VALUES (?, ?, 'In-Flight Task', 'Must finish even over quota', 'WORKING', 'human', ?, ?, 0, 0, 1, ?, ?)`,
      ).bind(taskId, org.id, org.createdByUserId, r1.id, nowIso, nowIso),
    ]);

    // GET entitlements summary
    const summary = await apiJson<{
      effective_plan: string;
      limits: {
        rooms: number;
        agents: number;
        history_days: number;
        packs: number;
        integrations: number;
      };
      can_create: { rooms: boolean; agents: boolean; packs: boolean; integrations: boolean };
      in_flight_work_exempt: boolean;
    }>(app, testEnv, "GET", `/orgs/${org.id}/entitlements/v2`, ownerToken);
    expect(summary.status).toBe(200);
    expect(summary.data.effective_plan).toBe("free");
    expect(summary.data.limits).toEqual({
      rooms: 3,
      agents: 3,
      history_days: 14,
      packs: 2,
      integrations: 2,
    });
    expect(summary.data.can_create).toEqual({
      rooms: false,
      agents: false,
      packs: false,
      integrations: false,
    });
    expect(summary.data.in_flight_work_exempt).toBe(true);

    // Every new resource creation at quota returns 402 UPGRADE_REQUIRED
    for (const [resource, expectedLimit] of [
      ["rooms", 3],
      ["agents", 3],
      ["packs", 2],
      ["integrations", 2],
    ] as const) {
      const checkRes = await apiJson<{
        code: string;
        current_plan: string;
        recommended_plan: string;
        resource: string;
        limit: number;
        current_usage: number;
        upgrade_url: string;
      }>(app, testEnv, "POST", `/orgs/${org.id}/entitlements/v2/check`, ownerToken, {
        resource,
      });
      expect(checkRes.status).toBe(402);
      expect(checkRes.data.code).toBe("UPGRADE_REQUIRED");
      expect(checkRes.data.current_plan).toBe("free");
      expect(checkRes.data.recommended_plan).toBe("pro");
      expect(checkRes.data.resource).toBe(resource);
      expect(checkRes.data.limit).toBe(expectedLimit);
      expect(checkRes.data.current_usage).toBe(expectedLimit);
      expect(checkRes.data.upgrade_url).toBe("/app/commercial");
    }

    // CRITICAL GUARANTEE: In-flight task/step MUST be allowed to complete even while org is at/over quota
    const inFlightCheck = await apiJson<{
      allow: boolean;
      in_flight: boolean;
      grace_reason: string;
      task_id: string;
    }>(app, testEnv, "POST", `/orgs/${org.id}/entitlements/v2/check`, ownerToken, {
      resource: "task",
      in_flight: true,
      task_id: taskId,
    });
    expect(inFlightCheck.status).toBe(200);
    expect(inFlightCheck.data.allow).toBe(true);
    expect(inFlightCheck.data.in_flight).toBe(true);
    expect(inFlightCheck.data.grace_reason).toBe("IN_FLIGHT_WORK_EXEMPT");

    const helperInFlight = await allowInFlightWorkCompletion(testEnv, org.id, taskId);
    expect(helperInFlight).toEqual({
      allow: true,
      in_flight: true,
      task_id: taskId,
      grace_reason: "IN_FLIGHT_WORK_EXEMPT",
    });

    // Cross-tenant task_id must fail closed
    const crossTenant = await allowInFlightWorkCompletion(testEnv, otherOrg.id, taskId);
    expect(crossTenant).toEqual({ allow: false, reason: "NOT_FOUND" });

    // Upgrade to Pro unlocks room creation (10 rooms / 10 agents / 90d / 8 packs / 5 integrations) once webhook activates
    const w73SubId = `sub_w73_${org.id.slice(-8)}`;
    const upgradePro = await apiJson<{ checkout_url: string | null }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      ownerToken,
      { plan_code: "pro", billing_interval: "monthly" },
    );
    expect(upgradePro.status).toBe(202);
    await deliverV2Webhook(app, testEnv, {
      type: "subscription.active",
      data: {
        subscription_id: w73SubId,
        product_id: "pdt_placeholderW7ProMonthly",
        metadata: { org_id: org.id },
      },
    });

    const roomAfterUpgrade = await evaluateW7ResourceCreation(testEnv, org.id, "rooms");
    expect(roomAfterUpgrade.allow).toBe(true);
    if (roomAfterUpgrade.allow) {
      expect(roomAfterUpgrade.current_plan).toBe("pro");
      expect(roomAfterUpgrade.limit).toBe(10);
    }

    // Upgrade to Team with 2 seats -> 50 agents (25 * 2), 100 rooms (50 * 2), unlimited packs/integrations
    const upgradeTeam = await apiJson<{ dodo_subscription_id: string }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      ownerToken,
      { plan_code: "team", billing_interval: "monthly", seat_quantity: 2 },
    );
    expect(upgradeTeam.status).toBe(202);
    await deliverV2Webhook(app, testEnv, {
      type: "subscription.plan_changed",
      data: {
        subscription_id: w73SubId,
        product_id: "pdt_placeholderW7TeamMonthly",
        quantity: 2,
        metadata: { org_id: org.id },
      },
    });

    const teamSummary = await apiJson<{
      effective_plan: string;
      limits: {
        rooms: number | null;
        agents: number;
        history_days: number;
        packs: number | null;
        integrations: number | null;
      };
    }>(app, testEnv, "GET", `/orgs/${org.id}/entitlements/v2`, ownerToken);
    expect(teamSummary.status).toBe(200);
    expect(teamSummary.data.effective_plan).toBe("team");
    expect(teamSummary.data.limits).toEqual({
      rooms: 100,
      agents: 50,
      history_days: 365,
      packs: null,
      integrations: null,
    });
  });

  it("W7 reviewer regression: fails closed without Dodo provider, enforces atomic refund & webhook binding, hardens in-flight/metering/membership checks", async () => {
    const { store, org } = await createStudio("W7 Hardening Billing Org");
    const { org: otherOrg } = await createStudio("W7 Hardening Other Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const otherOwnerToken = await issueHumanToken(otherOrg.id, otherOrg.createdByUserId);
    const memberUser = await store.createHumanUser({ displayName: "Hardening Member" });
    await organizationStub(org.id).upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: memberUser.id,
      role: "member",
    });
    const memberToken = await issueHumanToken(org.id, memberUser.id);

    // 1. Fail closed 503 BILLING_PROVIDER_UNCONFIGURED when API key is missing
    const unconfiguredApp = createW7TestApp({ disableDefaultFetcher: true });
    const unconfiguredEnv = w7Env({ DODO_PAYMENTS_API_KEY: undefined });
    const noProviderRes = await apiJson<{ error: { code: string } }>(
      unconfiguredApp,
      unconfiguredEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      ownerToken,
      { plan_code: "pro", billing_interval: "monthly" },
    );
    expect(noProviderRes.status).toBe(503);
    expect(noProviderRes.data.error.code).toBe("BILLING_PROVIDER_UNCONFIGURED");

    // 2. Unified checkout uses POST /checkouts (never POST /subscriptions), prevents caller spoofing, rolls back failed refund, and deduplicates double refund
    const httpCalls: Array<{ url: string; method?: string; body: unknown }> = [];
    let failNextRefund = false;
    let subSeq = 0;
    const mockFetcher: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      httpCalls.push({ url, method: init?.method, body });
      if (url.endsWith("/refunds")) {
        if (failNextRefund) {
          return new Response(JSON.stringify({ error: "upstream timeout" }), { status: 502 });
        }
        return new Response(JSON.stringify({ refund_id: "dref_http_1" }), { status: 200 });
      }
      if (init?.method === "PATCH") {
        return new Response(JSON.stringify({ status: "cancelled" }), { status: 200 });
      }
      subSeq += 1;
      return new Response(
        JSON.stringify({
          session_id: `cks_http_${subSeq}`,
          checkout_url: `https://test.checkout.dodopayments.com/session/cks_http_${subSeq}`,
        }),
        { status: 200 },
      );
    };
    const httpApp = createW7TestApp({
      disableDefaultFetcher: true,
      fetcher: mockFetcher,
    });
    const httpEnv = w7Env({
      DODO_PRODUCT_PRO_MONTHLY: "pdt_placeholderProMonthly1",
    });

    const httpSub = await apiJson<{
      status: string;
      checkout_url: string | null;
      subscription: { dodo_subscription_id: string | null };
      invoice: null;
    }>(httpApp, httpEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerToken, {
      plan_code: "pro",
      billing_interval: "monthly",
      dodo_subscription_id: "sub_caller_spoofed",
    });
    expect(httpSub.status).toBe(202);
    expect(httpSub.data.subscription.dodo_subscription_id).toBeNull();
    expect(httpSub.data.checkout_url).toBe(
      "https://test.checkout.dodopayments.com/session/cks_http_1",
    );
    expect(httpCalls[0]?.url).toBe("https://test.dodopayments.com/checkouts");

    // Activate via signed webhooks so paid invoice with dodo_payment_id exists for refund testing
    const httpActWh = await deliverV2Webhook(httpApp, httpEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_http_verified_1",
        product_id: "pdt_placeholderProMonthly1",
        metadata: { org_id: org.id },
      },
    });
    expect(httpActWh.status).toBe(200);
    const httpPayWh = await deliverV2Webhook(httpApp, httpEnv, {
      type: "payment.succeeded",
      data: {
        subscription_id: "sub_http_verified_1",
        payment_id: "pay_http_1",
        total_amount: 800,
        metadata: { org_id: org.id },
      },
    });
    expect(httpPayWh.status).toBe(200);
    const httpBilling = await apiJson<{ invoices: Array<{ id: string }> }>(
      httpApp,
      httpEnv,
      "GET",
      `/orgs/${org.id}/billing/v2`,
      ownerToken,
    );
    const httpPaidInvoiceId = httpBilling.data.invoices[0]!.id;

    // Upstream refund failure rolls back invoice status to 'paid' so a subsequent retry succeeds cleanly
    failNextRefund = true;
    const failedRefund = await apiJson<{ error: { code: string } }>(
      httpApp,
      httpEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/refund`,
      ownerToken,
      { invoice_id: httpPaidInvoiceId },
    );
    expect(failedRefund.status).toBe(502);
    expect(failedRefund.data.error.code).toBe("DODO_UPSTREAM_ERROR");

    failNextRefund = false;
    const [refundA, refundB] = await Promise.all([
      apiJson<{ refunded?: boolean; error?: { code: string } }>(
        httpApp,
        httpEnv,
        "POST",
        `/orgs/${org.id}/billing/v2/refund`,
        ownerToken,
        { invoice_id: httpPaidInvoiceId },
      ),
      apiJson<{ refunded?: boolean; error?: { code: string } }>(
        httpApp,
        httpEnv,
        "POST",
        `/orgs/${org.id}/billing/v2/refund`,
        ownerToken,
        { invoice_id: httpPaidInvoiceId },
      ),
    ]);
    const refundStatuses = [refundA.status, refundB.status].sort((a, b) => a - b);
    expect(refundStatuses).toEqual([200, 409]);

    // 3. Webhook cross-org subscription_id mismatch is rejected 422 ORG_SUBSCRIPTION_MISMATCH
    const mismatchWh = await deliverV2Webhook(httpApp, httpEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_http_verified_1",
        product_id: "pdt_placeholderProMonthly1",
        metadata: { org_id: otherOrg.id, plan_code: "pro" },
      },
    });
    expect(mismatchWh.status).toBe(422);
    expect(mismatchWh.data).toMatchObject({ error: { code: "ORG_SUBSCRIPTION_MISMATCH" } });

    // Unmapped product_id is rejected 422 UNKNOWN_PRODUCT_ID without changing plan (never swallowed 200)
    const productMismatchWh = await deliverV2Webhook(httpApp, httpEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_http_verified_1",
        product_id: "pdt_placeholderWrongProd1",
        metadata: { org_id: org.id, plan_code: "pro" },
      },
    });
    expect(productMismatchWh.status).toBe(422);
    expect(productMismatchWh.data).toMatchObject({ error: { code: "UNKNOWN_PRODUCT_ID" } });

    // 4. Trial checkout creates hosted checkout sessions; once webhook marks trial_used_at, second trial returns 409
    const t1 = await apiJson<{ checkout_url: string }>(
      httpApp,
      httpEnv,
      "POST",
      `/orgs/${otherOrg.id}/billing/v2/trial`,
      otherOwnerToken,
      { plan_code: "pro" },
    );
    expect(t1.status).toBe(202);
    expect(t1.data.checkout_url).toContain("dodopayments.com");
    await deliverV2Webhook(httpApp, httpEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_other_trial_1",
        product_id: "pdt_placeholderProMonthly1",
        status: "trialing",
        trial_end: new Date(Date.now() + 14 * 86_400_000).toISOString(),
        metadata: { org_id: otherOrg.id },
      },
    });
    const t2 = await apiJson(
      httpApp,
      httpEnv,
      "POST",
      `/orgs/${otherOrg.id}/billing/v2/trial`,
      otherOwnerToken,
      { plan_code: "pro" },
    );
    expect(t2.status).toBe(409);

    // 5. allowInFlightWorkCompletion returns NOT_FOUND for non-existent & completed tasks; /check rejects non-task in_flight
    const missingTask = await allowInFlightWorkCompletion(
      httpEnv,
      org.id,
      "task_does_not_exist_123456",
    );
    expect(missingTask).toEqual({ allow: false, reason: "NOT_FOUND" });

    const room = await store.createRoom(org.id, { name: "Terminal Task Room", departmentId: null });
    const doneTaskId = `task_${crypto.randomUUID().replaceAll("-", "")}`;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO tasks (
         id, org_id, title, objective, state, creator_type, creator_id, room_id,
         handoff_count, human_review_required, version, created_at, updated_at
       ) VALUES (?, ?, 'Completed Task', 'Already done', 'COMPLETED', 'human', ?, ?, 0, 0, 1, ?, ?)`,
    )
      .bind(doneTaskId, org.id, org.createdByUserId, room.id, nowIso, nowIso)
      .run();
    const completedCheck = await allowInFlightWorkCompletion(httpEnv, org.id, doneTaskId);
    expect(completedCheck).toEqual({ allow: false, reason: "NOT_FOUND" });

    const badInFlight = await apiJson<{ error: { code: string } }>(
      httpApp,
      httpEnv,
      "POST",
      `/orgs/${org.id}/entitlements/v2/check`,
      ownerToken,
      { resource: "rooms", in_flight: true },
    );
    expect(badInFlight.status).toBe(400);
    expect(badInFlight.data.error.code).toBe("INVALID_IN_FLIGHT_CHECK");

    // 6. Metering record rejects regular member & non-active membership falls fail closed in resolveW7Actor
    const memberMeter = await apiJson<{ error: { code: string } }>(
      httpApp,
      httpEnv,
      "POST",
      `/orgs/${org.id}/metering/record`,
      memberToken,
      { agent_messages: 500 },
    );
    expect(memberMeter.status).toBe(403);

    await env.DB.prepare(
      `UPDATE organization_human_memberships SET status = 'removed' WHERE org_id = ? AND user_id = ?`,
    )
      .bind(org.id, memberUser.id)
      .run();
    const removedMemberRead = await apiJson<{ error: { code: string } }>(
      httpApp,
      httpEnv,
      "GET",
      `/orgs/${org.id}/billing/v2`,
      memberToken,
    );
    expect([401, 403]).toContain(removedMemberRead.status);

    // 7. Abuse lock blocks evaluateW7ResourceCreation
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at)
       VALUES (?, 1, 'abuse_check', 'admin@kumiro.example', ?)`,
    )
      .bind(org.id, nowIso)
      .run();
    const lockedEval = await evaluateW7ResourceCreation(httpEnv, org.id, "rooms");
    expect(lockedEval.allow).toBe(false);
    if (!lockedEval.allow) {
      expect(lockedEval.code).toBe("ORG_ABUSE_LOCKED");
    }
  });

  it("HIGH #2: first-time checkout hits POST /checkouts (never /subscriptions), omitted subscription_id on change-plan returns 202, missing API key blocks offline trial 503, downgrade-to-free schedules period end, and timeout returns 502", async () => {
    const { org } = await createStudio("W7 Dodo HTTP Audit Org");
    const { org: offlineOrg } = await createStudio("W7 Offline Trial Org");
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const offlineOwnerAuth = await issueHumanToken(offlineOrg.id, offlineOrg.createdByUserId);

    const seenCalls: Array<{
      url: string;
      method: string;
      redirect?: RequestInit["redirect"];
      body?: Record<string, unknown> | null;
    }> = [];
    let mode: "ok" | "omit_sub_id" | "hang" = "ok";
    let cksSeq = 0;

    const auditFetcher: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      seenCalls.push({ url, method, redirect: init?.redirect, body });

      if (mode === "hang") {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      }
      if (method === "PATCH") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/refunds")) {
        return new Response(JSON.stringify({ refund_id: "dref_audit_1" }), { status: 200 });
      }
      if (url.endsWith("/change-plan")) {
        if (mode === "omit_sub_id") {
          return new Response(JSON.stringify({ invoice_id: "dinv_missing_sub" }), { status: 202 });
        }
        return new Response(JSON.stringify({ subscription_id: "sub_real_dodo_001" }), {
          status: 200,
        });
      }
      cksSeq += 1;
      return new Response(
        JSON.stringify({
          session_id: `cks_audit_${cksSeq}`,
          checkout_url: `https://test.checkout.dodopayments.com/session/cks_audit_${cksSeq}`,
        }),
        { status: 200 },
      );
    };

    const httpApp = createW7TestApp({
      disableDefaultFetcher: true,
      fetcher: auditFetcher,
    });
    const httpEnv = w7Env({
      DODO_PRODUCT_PRO_MONTHLY: "pdt_placeholderProMonthlyA",
      DODO_PRODUCT_TEAM_MONTHLY: "pdt_placeholderTeamMonthlyA",
    });

    // 1. Missing API key fails closed 503 BILLING_PROVIDER_UNCONFIGURED (never fake local trial)
    const offlineEnv = w7Env({ DODO_PAYMENTS_API_KEY: undefined });
    const offlineTrial = await apiJson<{ error: { code: string } }>(
      httpApp,
      offlineEnv,
      "POST",
      `/orgs/${offlineOrg.id}/billing/v2/trial`,
      offlineOwnerAuth,
      { plan_code: "pro" },
    );
    expect(offlineTrial.status).toBe(503);
    expect(offlineTrial.data.error.code).toBe("BILLING_PROVIDER_UNCONFIGURED");

    // 2. First-time upgrade from free hits POST /checkouts (NOT /subscriptions!)
    const firstUpgrade = await apiJson<{
      checkout_url: string | null;
      subscription: { status: string; dodo_subscription_id: string | null };
    }>(httpApp, httpEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerAuth, {
      plan_code: "pro",
      billing_interval: "monthly",
      action: "change_plan",
    });
    expect(firstUpgrade.status).toBe(202);
    expect(firstUpgrade.data.checkout_url).toContain("dodopayments.com");
    expect(seenCalls[0]).toMatchObject({
      url: "https://test.dodopayments.com/checkouts",
      method: "POST",
      redirect: "manual",
    });

    const periodEnd = new Date(Date.now() + 30 * 86_400_000).toISOString();
    await deliverV2Webhook(httpApp, httpEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_real_dodo_001",
        product_id: "pdt_placeholderProMonthlyA",
        next_billing_date: periodEnd,
        metadata: { org_id: org.id },
      },
    });

    // 3. Plan change on active upstream subscription hits POST /subscriptions/sub_real_dodo_001/change-plan
    const secondChange = await apiJson<{
      pending_plan_code: string;
      status: string;
    }>(httpApp, httpEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerAuth, {
      plan_code: "team",
      billing_interval: "monthly",
      seat_quantity: 2,
      action: "change_plan",
    });
    expect(secondChange.status).toBe(202);
    expect(secondChange.data.status).toBe("pending_webhook");
    expect(secondChange.data.pending_plan_code).toBe("team");
    expect(seenCalls[1]?.url).toBe(
      "https://test.dodopayments.com/subscriptions/sub_real_dodo_001/change-plan",
    );

    await deliverV2Webhook(httpApp, httpEnv, {
      type: "subscription.plan_changed",
      data: {
        subscription_id: "sub_real_dodo_001",
        product_id: "pdt_placeholderTeamMonthlyA",
        quantity: 2,
        next_billing_date: periodEnd,
        metadata: { org_id: org.id },
      },
    });

    // 4. Omitted subscription_id in Dodo 202 response on change-plan is accepted (202 pending_webhook)
    mode = "omit_sub_id";
    const omittedSubRes = await apiJson<{ status: string }>(
      httpApp,
      httpEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      ownerAuth,
      {
        plan_code: "pro",
        billing_interval: "monthly",
        action: "change_plan",
      },
    );
    expect(omittedSubRes.status).toBe(202);
    expect(omittedSubRes.data.status).toBe("pending_webhook");

    // 5. While status is 'active', a webhook with a different subscription_id for the same org is rejected 422
    const activeMismatchWh = await deliverV2Webhook(httpApp, httpEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_unexpected_active_override",
        product_id: "pdt_placeholderProMonthlyA",
        metadata: { org_id: org.id, plan_code: "pro", billing_interval: "monthly" },
      },
    });
    expect(activeMismatchWh.status).toBe(422);
    expect(activeMismatchWh.data).toMatchObject({ error: { code: "ORG_SUBSCRIPTION_MISMATCH" } });

    // 6. Downgrade to free schedules cancel_at_period_end (keeps entitlements until current_period_end)
    mode = "ok";
    const downgradeFree = await apiJson<{
      status: string;
      cancel_at_period_end: boolean;
      subscription: {
        status: string;
        cancel_at_period_end: number;
        dodo_subscription_id: string | null;
      };
    }>(httpApp, httpEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerAuth, {
      plan_code: "free",
      action: "change_plan",
    });
    expect(downgradeFree.status).toBe(200);
    expect(downgradeFree.data.cancel_at_period_end).toBe(true);
    expect(downgradeFree.data.subscription.status).toBe("active");
    expect(downgradeFree.data.subscription.cancel_at_period_end).toBe(1);
    expect(
      seenCalls.some(
        (c) =>
          c.method === "PATCH" &&
          c.url === "https://test.dodopayments.com/subscriptions/sub_real_dodo_001" &&
          c.body?.cancel_at_next_billing_date === true,
      ),
    ).toBe(true);

    // Immediate cancel -> webhook with new subscription_id replaces canceled subscription
    const cancelRes = await apiJson(
      httpApp,
      httpEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/cancel`,
      ownerAuth,
      { immediate: true },
    );
    expect(cancelRes.status).toBe(200);

    const futureIso = new Date(Date.now() + 2_000).toISOString();
    const postCancelWh = await deliverV2Webhook(httpApp, httpEnv, {
      type: "subscription.active",
      timestamp: futureIso,
      data: {
        subscription_id: "sub_after_cancel_wh_3",
        product_id: "pdt_placeholderProMonthlyA",
        metadata: { org_id: org.id, plan_code: "pro", billing_interval: "monthly" },
      },
    });
    expect(postCancelWh.status).toBe(200);
    const afterCancelWh = await apiJson<{
      subscription: { status: string; dodo_subscription_id: string | null };
    }>(httpApp, httpEnv, "GET", `/orgs/${org.id}/billing/v2`, ownerAuth);
    expect(afterCancelWh.data.subscription.status).toBe("active");
    expect(afterCancelWh.data.subscription.dodo_subscription_id).toBe("sub_after_cancel_wh_3");

    // 7. Hung upstream Dodo call times out at 10s (AbortSignal.timeout) and maps to 502 DODO_UPSTREAM_ERROR
    mode = "hang";
    const timeoutRes = await apiJson<{ error: { code: string } }>(
      httpApp,
      httpEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      ownerAuth,
      {
        plan_code: "team",
        billing_interval: "monthly",
        seat_quantity: 2,
        action: "change_plan",
      },
    );
    expect(timeoutRes.status).toBe(502);
    expect(timeoutRes.data.error.code).toBe("DODO_UPSTREAM_ERROR");
  }, 25_000);

  it("HIGH #3 & LOW #18.2: refund calls immediate cancel, blocks second 14-day refund window on re-subscribe, and locks grace_until against /cancel refresh", async () => {
    const { org: multiOrg } = await createStudio("W7 Refund Audit Org");
    const { org: dunningOrg } = await createStudio("W7 Immutable Dunning Grace Org");
    const multiOwner = await issueHumanToken(multiOrg.id, multiOrg.createdByUserId);
    const dunningOwner = await issueHumanToken(dunningOrg.id, dunningOrg.createdByUserId);

    const calls: string[] = [];
    const app = createW7TestApp({
      fetcher: createDefaultMockDodoFetcher(({ url, method, body }) => {
        calls.push(
          `${method} ${new URL(url).pathname}${body?.status === "cancelled" ? ":now" : ""}`,
        );
      }),
    });
    const testEnv = w7Env();
    const multiSubId = `sub_ref_audit_${multiOrg.id.slice(-8)}`;

    // Trial alone (0 paid invoices) must report refund_window.eligible = false
    await deliverV2Webhook(app, testEnv, {
      type: "subscription.active",
      data: {
        subscription_id: multiSubId,
        product_id: "pdt_placeholderW7ProMonthly",
        status: "trialing",
        trial_end: new Date(Date.now() + 14 * 86_400_000).toISOString(),
        metadata: { org_id: multiOrg.id },
      },
    });
    const duringTrial = await apiJson<{ refund_window: { eligible: boolean } }>(
      app,
      testEnv,
      "GET",
      `/orgs/${multiOrg.id}/billing/v2`,
      multiOwner,
    );
    expect(duringTrial.data.refund_window.eligible).toBe(false);

    // 1. First payment succeeds ($8 Pro = 800c)
    await deliverV2Webhook(app, testEnv, {
      type: "payment.succeeded",
      data: {
        subscription_id: multiSubId,
        payment_id: "pay_multi_pro_1",
        total_amount: 800,
        metadata: { org_id: multiOrg.id },
      },
    });
    const actPro = await apiJson<{
      subscription: {
        paid_started_at: string;
        refundable_until: string;
        dodo_subscription_id: string;
      };
    }>(app, testEnv, "GET", `/orgs/${multiOrg.id}/billing/v2`, multiOwner);
    const firstPaidStartedAt = actPro.data.subscription.paid_started_at;
    expect(firstPaidStartedAt).toBeTruthy();

    // Schedule cancel_at_period_end = true first; refund must STILL cancel upstream immediately & reset cancel_at_period_end = 0
    await apiJson(app, testEnv, "POST", `/orgs/${multiOrg.id}/billing/v2/cancel`, multiOwner, {
      cancel_at_period_end: true,
    });
    calls.length = 0;

    const refundRes = await apiJson<{
      refunded: boolean;
      refunded_cents: number;
      subscription: { status: string; cancel_at_period_end: number };
    }>(app, testEnv, "POST", `/orgs/${multiOrg.id}/billing/v2/refund`, multiOwner, {});
    expect(refundRes.status).toBe(200);
    expect(refundRes.data.refunded).toBe(true);
    expect(refundRes.data.refunded_cents).toBe(800);
    expect(refundRes.data.subscription.status).toBe("refunded");
    expect(refundRes.data.subscription.cancel_at_period_end).toBe(0);
    expect(calls).toEqual(["POST /refunds", `PATCH /subscriptions/${multiSubId}:now`]);

    // 2. Re-subscribing after a refund NEVER grants a second 14-day refund window!
    const resubSubId = `sub_ref_resub_${multiOrg.id.slice(-8)}`;
    await deliverV2Webhook(app, testEnv, {
      type: "subscription.active",
      timestamp: new Date(Date.now() + 2_000).toISOString(),
      data: {
        subscription_id: resubSubId,
        product_id: "pdt_placeholderW7ProMonthly",
        metadata: { org_id: multiOrg.id },
      },
    });
    await deliverV2Webhook(app, testEnv, {
      type: "payment.succeeded",
      timestamp: new Date(Date.now() + 3_000).toISOString(),
      data: {
        subscription_id: resubSubId,
        payment_id: "pay_multi_resub_3",
        total_amount: 800,
        metadata: { org_id: multiOrg.id },
      },
    });
    const resubBillingGet = await apiJson<{ refund_window: { eligible: boolean } }>(
      app,
      testEnv,
      "GET",
      `/orgs/${multiOrg.id}/billing/v2`,
      multiOwner,
    );
    expect(resubBillingGet.data.refund_window.eligible).toBe(false);

    const blockedSecondRefund = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${multiOrg.id}/billing/v2/refund`,
      multiOwner,
      {},
    );
    expect(blockedSecondRefund.status).toBe(409);
    expect(blockedSecondRefund.data.error.code).toBe("REFUND_WINDOW_EXPIRED");

    // 3. Immutable dunning grace anchor on billing_subscriptions: /cancel cannot extend grace_until
    const dunningSubId = `sub_dunning_${dunningOrg.id.slice(-8)}`;
    await deliverV2Webhook(app, testEnv, {
      type: "subscription.active",
      data: {
        subscription_id: dunningSubId,
        product_id: "pdt_placeholderW7TeamMonthly",
        quantity: 2,
        metadata: { org_id: dunningOrg.id },
      },
    });

    const failWh = await deliverV2Webhook(app, testEnv, {
      type: "payment.failed",
      data: {
        subscription_id: dunningSubId,
        payment_id: "pay_dunning_fail_1",
        metadata: { org_id: dunningOrg.id },
      },
    });
    expect(failWh.status).toBe(200);

    const populatedSub = await env.DB.prepare(
      `SELECT grace_until FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(dunningSubId)
      .first<{ grace_until: string | null }>();
    expect(populatedSub?.grace_until).not.toBeNull();

    // Expire grace_until in billing_subscriptions, then call /cancel (cancel_at_period_end: true)
    const expiredGrace = new Date(Date.now() - 86_400_000).toISOString();
    await env.DB.prepare(
      `UPDATE billing_subscriptions SET grace_until = ? WHERE dodo_subscription_id = ?`,
    )
      .bind(expiredGrace, dunningSubId)
      .run();

    const cancelAtEndInDunning = await apiJson<{ subscription: { updated_at: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${dunningOrg.id}/billing/v2/cancel`,
      dunningOwner,
      { cancel_at_period_end: true },
    );
    expect(cancelAtEndInDunning.status).toBe(200);

    const postExpiryEnt = await apiJson<{ effective_plan: string; grace_active: boolean }>(
      app,
      testEnv,
      "GET",
      `/orgs/${dunningOrg.id}/entitlements/v2`,
      dunningOwner,
    );
    expect(postExpiryEnt.status).toBe(200);
    expect(postExpiryEnt.data.effective_plan).toBe("free");
    expect(postExpiryEnt.data.grace_active).toBe(false);
  });

  it("HIGH #4.4, MED #9, MED #10, MED #14, LOW #18.1 & resolveW7HistoryDays: overage delta & GiB pricing, RBAC billing privacy, webhook interval/stale guards, step status, and abuse_locked entitlements", async () => {
    const { store, org } = await createStudio("W7 Deep Audit Combined Org");
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const app = createW7TestApp();
    const nowIso = new Date().toISOString();
    const periodYm = "2026-11";

    // 1. resolveW7HistoryDays contract
    expect(
      await resolveW7HistoryDays(w7Env({ W7_ENTITLEMENTS_V2_ENABLED: "0" }), org.id),
    ).toBeNull();
    expect(await resolveW7HistoryDays(w7Env(), org.id)).toBe(14);

    // 2. MED #9: 0 ledger rows when BILLING_OVERAGE_ENABLED="0"
    const offEnv = w7Env({ BILLING_OVERAGE_ENABLED: "0" });
    await recordServerUsageMeters(offEnv, org.id, {
      period_ym: "2026-10",
      agent_messages: 2500,
    });
    const offLedgerCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM w7_overage_ledger WHERE org_id = ? AND period_ym = '2026-10'`,
    )
      .bind(org.id)
      .first<{ n: number }>();
    expect(Number(offLedgerCount?.n ?? 0)).toBe(0);

    // Incremental overage delta + GiB storage pricing when BILLING_OVERAGE_ENABLED="1"
    const onEnv = w7Env({
      BILLING_OVERAGE_ENABLED: "1",
      OVERAGE_RATE_AGENT_MESSAGE_CENTS: "2",
      OVERAGE_RATE_STORAGE_GB_CENTS: "40",
    });
    // Free quota: 1000 agent_messages, 100 MiB storage_bytes
    const stepA = await recordServerUsageMeters(onEnv, org.id, {
      period_ym: periodYm,
      agent_messages: 900,
    });
    expect(stepA!.recorded_ledger.length).toBe(0);

    // Crosses 1000 -> 1050 => deltaOverage = 50 * 2c = 100c
    const stepB = await recordServerUsageMeters(onEnv, org.id, {
      period_ym: periodYm,
      agent_messages: 150,
    });
    expect(stepB!.recorded_ledger).toMatchObject([
      { metric: "agent_messages", overage_units: 50, estimated_cents: 100 },
    ]);

    // Adds +30 (1050 -> 1080) => incremental deltaOverage = 30 * 2c = 60c (not cumulative 80!)
    const stepC = await recordServerUsageMeters(onEnv, org.id, {
      period_ym: periodYm,
      agent_messages: 30,
    });
    expect(stepC!.estimated_cents).toBe(160);
    expect(stepC!.recorded_ledger).toMatchObject([
      { metric: "agent_messages", overage_units: 30, estimated_cents: 60 },
    ]);

    // Recording storage_bytes: 100 MiB included + 0.5 GiB overage @ 40c/GiB => 20c (and does NOT re-insert agent_messages!)
    const halfGib = 512 * 1024 * 1024;
    const hundredMib = 100 * 1024 * 1024;
    const stepStorage = await recordServerUsageMeters(onEnv, org.id, {
      period_ym: periodYm,
      storage_bytes: hundredMib + halfGib,
    });
    expect(stepStorage!.recorded_ledger).toMatchObject([
      {
        metric: "storage_bytes",
        overage_units: halfGib,
        unit_rate_cents: 40,
        estimated_cents: 20,
      },
    ]);

    // 3. HIGH #4.4: allowInFlightWorkCompletion queries w4_pack_step_runs status = 'pending_approval' only
    const room = await store.createRoom(org.id, { name: "Audit Step Room", departmentId: null });
    const emp = await hire(store, org.id, "Audit Step Agent");
    const instId = `inst_${crypto.randomUUID().replaceAll("-", "")}`;
    const pendingStepId = `step_pending_${crypto.randomUUID().replaceAll("-", "")}`;
    const blockedStepId = `step_blocked_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO w4_pack_installations (
           id, org_id, room_id, pack_id, pack_version, pack_source, manifest_json,
           installed_by, status, installed_at, updated_at
         ) VALUES (?, ?, ?, 'pack-audit', '1.0.0', 'builtin', '{}', ?, 'active', ?, ?)`,
      ).bind(instId, org.id, room.id, org.createdByUserId, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO w4_pack_step_runs (
           id, org_id, room_id, installation_id, step_id, agent_id, status, input_json, output_json, created_at
         ) VALUES (?, ?, ?, ?, 's1', ?, 'pending_approval', '{}', '{}', ?)`,
      ).bind(pendingStepId, org.id, room.id, instId, emp.id, nowIso),
      env.DB.prepare(
        `INSERT INTO w4_pack_step_runs (
           id, org_id, room_id, installation_id, step_id, agent_id, status, input_json, output_json, created_at
         ) VALUES (?, ?, ?, ?, 's2', ?, 'blocked', '{}', '{}', ?)`,
      ).bind(blockedStepId, org.id, room.id, instId, emp.id, nowIso),
    ]);
    expect((await allowInFlightWorkCompletion(onEnv, org.id, pendingStepId)).allow).toBe(true);
    expect(await allowInFlightWorkCompletion(onEnv, org.id, blockedStepId)).toEqual({
      allow: false,
      reason: "NOT_FOUND",
    });

    // 4. MED #10: W7_TEAM_RBAC_V2_ENABLED="1" denies member/guest on GET /billing/v2 and denies suspended member with stale w7_org_role_bindings
    const billingMember = await store.createHumanUser({
      displayName: "Stale Billing Binding User",
    });
    const normalMember = await store.createHumanUser({ displayName: "RBAC V2 Member" });
    const guestMember = await store.createHumanUser({ displayName: "RBAC V2 Guest" });
    const stub = organizationStub(org.id);
    for (const [u, r] of [
      [billingMember, "member"],
      [normalMember, "member"],
      [guestMember, "viewer"],
    ] as const) {
      await stub.upsertHumanMember({
        orgId: org.id,
        actorType: "human",
        actorId: org.createdByUserId,
        targetUserId: u.id,
        role: r,
      });
    }
    await env.DB.prepare(
      `INSERT INTO w7_org_role_bindings (id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at)
       VALUES (?, ?, ?, 'billing', '[]', ?, 'active', ?, ?)`,
    )
      .bind(
        `rb_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        billingMember.id,
        org.createdByUserId,
        nowIso,
        nowIso,
      )
      .run();

    const billingAuth = await issueHumanToken(org.id, billingMember.id);
    const memberAuth = await issueHumanToken(org.id, normalMember.id);
    const guestAuth = await issueHumanToken(org.id, guestMember.id);
    const rbacEnv = w7Env({
      W7_TEAM_RBAC_V2_ENABLED: "1",
      DODO_PRODUCT_PRO_MONTHLY: "pdt_placeholderProMonthRbac",
      DODO_PRODUCT_TEAM_YEARLY: "pdt_placeholderTeamYearRbac",
    });

    expect(
      (await apiJson(app, rbacEnv, "GET", `/orgs/${org.id}/billing/v2`, billingAuth)).status,
    ).toBe(200);
    expect(
      (await apiJson(app, rbacEnv, "GET", `/orgs/${org.id}/billing/v2`, memberAuth)).status,
    ).toBe(403);
    expect(
      (await apiJson(app, rbacEnv, "GET", `/orgs/${org.id}/billing/v2`, guestAuth)).status,
    ).toBe(403);

    // Suspend billingMember in organization_human_memberships while leaving w7_org_role_bindings active -> immediately denied 403!
    await env.DB.prepare(
      `UPDATE organization_human_memberships SET status = 'suspended' WHERE org_id = ? AND user_id = ?`,
    )
      .bind(org.id, billingMember.id)
      .run();
    const suspendedWithStaleBinding = await apiJson(
      app,
      rbacEnv,
      "GET",
      `/orgs/${org.id}/billing/v2`,
      billingAuth,
    );
    expect([401, 403]).toContain(suspendedWithStaleBinding.status);

    // 5. MED #14: Webhook product-interval strict match, INVALID_PAID_PLAN for free, and stale out-of-order timestamp guard
    const monthlyForYearlyWh = await deliverV2Webhook(app, rbacEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_wh_interval_check_1",
        product_id: "pdt_placeholderProMonthRbac",
        metadata: { org_id: org.id, plan_code: "pro", billing_interval: "yearly" },
      },
    });
    expect(monthlyForYearlyWh.status).toBe(422);
    expect(monthlyForYearlyWh.data).toMatchObject({ error: { code: "PLAN_PRODUCT_MISMATCH" } });

    const freePaidWh = await deliverV2Webhook(app, rbacEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_wh_free_invalid_1",
        metadata: { org_id: org.id, plan_code: "free" },
      },
    });
    expect(freePaidWh.status).toBe(422);
    expect(freePaidWh.data).toMatchObject({ error: { code: "UNKNOWN_PRODUCT_ID" } });

    // Valid Team Yearly product derives plan_code="team" & billing_interval="yearly" directly from mappedProduct
    const validTeamYearlyWh = await deliverV2Webhook(app, rbacEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_wh_team_yearly_1",
        product_id: "pdt_placeholderTeamYearRbac",
        quantity: 3,
        metadata: { org_id: org.id },
      },
    });
    expect(validTeamYearlyWh.status).toBe(200);
    expect(await resolveW7HistoryDays(rbacEnv, org.id)).toBe(365);

    // Cancel subscription, then deliver an out-of-order stale subscription.active webhook from 30 seconds earlier -> MUST NOT resurrect 'active'!
    await apiJson(app, rbacEnv, "POST", `/orgs/${org.id}/billing/v2/cancel`, ownerAuth, {
      immediate: true,
    });
    const staleSeconds = Math.floor(Date.now() / 1000) - 30;
    const staleWh = await deliverV2Webhook(
      app,
      rbacEnv,
      {
        type: "subscription.active",
        created_at: new Date(staleSeconds * 1000).toISOString(),
        data: {
          subscription_id: "sub_wh_team_yearly_1",
          product_id: "pdt_placeholderTeamYearRbac",
          metadata: { org_id: org.id },
        },
      },
      { ts: staleSeconds },
    );
    expect(staleWh.status).toBe(200);
    expect(staleWh.data.stale).toBe(true);

    const afterStaleGet = await apiJson<{ subscription: { status: string } }>(
      app,
      rbacEnv,
      "GET",
      `/orgs/${org.id}/billing/v2`,
      ownerAuth,
    );
    expect(afterStaleGet.data.subscription.status).toBe("canceled");

    // 6. LOW #18.1: Abuse lock sets abuse_locked: true and all can_create booleans to false on GET /entitlements/v2
    await apiJson(app, rbacEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerAuth, {
      plan_code: "team",
      billing_interval: "monthly",
      seat_quantity: 3,
    });
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at)
       VALUES (?, 1, 'fraud_hold', 'ops@kumiro.example', ?)`,
    )
      .bind(org.id, nowIso)
      .run();

    const lockedSummary = await apiJson<{
      abuse_locked: boolean;
      can_create: { rooms: boolean; agents: boolean; packs: boolean; integrations: boolean };
    }>(app, rbacEnv, "GET", `/orgs/${org.id}/entitlements/v2`, ownerAuth);
    expect(lockedSummary.status).toBe(200);
    expect(lockedSummary.data.abuse_locked).toBe(true);
    expect(lockedSummary.data.can_create).toEqual({
      rooms: false,
      agents: false,
      packs: false,
      integrations: false,
    });
  });

  it("R14-1 POST /orgs/:orgId/billing/v2/subscription keeps subscription pending/unactivated until a signed webhook arrives", async () => {
    const { org } = await createStudio("R14-1 Pending Checkout Org");
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const app = createW7TestApp();
    const testEnv = w7Env({
      DODO_PRODUCT_PRO_MONTHLY: "pdt_placeholderR14ProMonth",
    });

    const subRes = await apiJson<{
      status?: string;
      checkout_url?: string | null;
      subscription: { status: string; plan_code: string };
      invoice: { status: string } | null;
    }>(app, testEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerAuth, {
      plan_code: "pro",
      billing_interval: "monthly",
    });
    expect([200, 202]).toContain(subRes.status);
    expect(subRes.data.status).toBe("pending");
    expect(subRes.data.subscription.status).not.toBe("active");
    expect(subRes.data.invoice).toBeNull();

    const paidCountBefore = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM w7_billing_invoices WHERE org_id = ? AND status = 'paid'`,
    )
      .bind(org.id)
      .first<{ n: number }>();
    expect(paidCountBefore?.n ?? 0).toBe(0);

    const whRes = await deliverV2Webhook(app, testEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_r14_1_verified",
        product_id: "pdt_placeholderR14ProMonth",
        payment_id: "pay_r14_1_real",
        metadata: { org_id: org.id },
      },
    });
    expect(whRes.status).toBe(200);

    const afterWh = await apiJson<{
      subscription: { status: string; plan_code: string };
    }>(app, testEnv, "GET", `/orgs/${org.id}/billing/v2`, ownerAuth);
    expect(afterWh.data.subscription.status).toBe("active");
    expect(afterWh.data.subscription.plan_code).toBe("pro");
  });

  it("R14-2 Entitlements v2 reads legacy v1 billing_subscriptions and picks highest active plan without UPGRADE_REQUIRED", async () => {
    const { store, org } = await createStudio("R14-2 V1 Entitlements Bridge Org");
    await store.createRoom(org.id, { name: "R14-2 Room 1", departmentId: null });
    await store.createRoom(org.id, { name: "R14-2 Room 2", departmentId: null });
    await store.createRoom(org.id, { name: "R14-2 Room 3", departmentId: null });
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);

    const nowIso = new Date().toISOString();
    const periodEnd = new Date(Date.now() + 30 * 86_400_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO billing_subscriptions (
         dodo_subscription_id, user_id, org_id, plan_code, provider_status,
         entitlement_status, current_period_end, seats, created_at, updated_at
       ) VALUES (?, ?, ?, 'pro_monthly', 'active', 'active', ?, 1, ?, ?)`,
    )
      .bind(
        `sub_v1_only_${org.id.slice(-8)}`,
        org.createdByUserId,
        org.id,
        periodEnd,
        nowIso,
        nowIso,
      )
      .run();

    const app = createW7TestApp();
    const testEnv = w7Env({ W7_ENTITLEMENTS_V2_ENABLED: "1" });

    const evalRooms = await evaluateW7ResourceCreation(testEnv, org.id, "rooms");
    expect(evalRooms.allow).toBe(true);
    expect(evalRooms.current_plan).toBe("pro");

    const checkRes = await apiJson<{ allow: boolean; current_plan: string }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/entitlements/v2/check`,
      ownerAuth,
      { resource: "rooms" },
    );
    expect(checkRes.status).toBe(200);
    expect(checkRes.data.allow).toBe(true);
    expect(checkRes.data.current_plan).toBe("pro");

    // Team v1-only row (with 12 rooms > Pro's 10-room limit) also resolves to Team without UPGRADE_REQUIRED
    const { store: teamStore, org: teamOrg } = await createStudio("R14-2 V1 Team Bridge Org");
    for (let i = 1; i <= 12; i += 1) {
      await teamStore.createRoom(teamOrg.id, { name: `R14-2 Team Room ${i}`, departmentId: null });
    }
    await env.DB.prepare(
      `INSERT INTO billing_subscriptions (
         dodo_subscription_id, user_id, org_id, plan_code, provider_status,
         entitlement_status, current_period_end, seats, created_at, updated_at
       ) VALUES (?, ?, ?, 'team_monthly', 'active', 'active', ?, 4, ?, ?)`,
    )
      .bind(
        `sub_v1_team_${teamOrg.id.slice(-8)}`,
        teamOrg.createdByUserId,
        teamOrg.id,
        periodEnd,
        nowIso,
        nowIso,
      )
      .run();

    const evalTeamRooms = await evaluateW7ResourceCreation(testEnv, teamOrg.id, "rooms");
    expect(evalTeamRooms.allow).toBe(true);
    expect(evalTeamRooms.current_plan).toBe("team");

    // Pending free v2 placeholder row with the SAME dodo_subscription_id never shadows an active v1 plan
    await env.DB.prepare(
      `INSERT INTO w7_billing_subscriptions_v2 (
         org_id, dodo_subscription_id, plan_code, billing_interval, seat_quantity, status,
         dunning_attempt, cancel_at_period_end, updated_at
       ) VALUES (?, ?, 'free', 'monthly', 1, 'free', 0, 0, ?)`,
    )
      .bind(teamOrg.id, `sub_v1_team_${teamOrg.id.slice(-8)}`, nowIso)
      .run();
    const evalWithPendingV2 = await evaluateW7ResourceCreation(testEnv, teamOrg.id, "rooms");
    expect(evalWithPendingV2.allow).toBe(true);
    expect(evalWithPendingV2.current_plan).toBe("team");
  });

  it("R14-13 evaluateW7ResourceCreation does not query w7_billing_subscriptions_v2 when W7_ENTITLEMENTS_V2_ENABLED is disabled", async () => {
    const { org } = await createStudio("R14-13 Flag Off No V2 Query Org");
    let v2Queries = 0;
    const realPrepare = env.DB.prepare.bind(env.DB);
    const wrappedDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("w7_billing_subscriptions_v2")) {
              v2Queries += 1;
            }
            return realPrepare(sql);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const offEnv = {
      ...w7Env({ W7_ENTITLEMENTS_V2_ENABLED: "0" }),
      DB: wrappedDb,
    } as unknown as Env;

    const res = await evaluateW7ResourceCreation(offEnv, org.id, "rooms");
    expect(res.allow).toBe(true);
    if (res.allow) {
      expect(res.enforced).toBe(false);
    }
    expect(v2Queries).toBe(0);
  });

  it("R14-3 unifies /billing/webhook (v1) and /billing/v2/webhook (v2) onto single state and shared webhook-id idempotency", async () => {
    const { org: orgA } = await createStudio("R14-3 Unified Webhook Org A");
    const { org: orgB } = await createStudio("R14-3 Unified Webhook Org B");
    const app = createW7TestApp();
    registerBillingRoutes(app);
    const testEnv = w7Env({
      BILLING_ENABLED: "1",
      DODO_PRODUCT_PRO_MONTHLY: "pdt_placeholderR14SharedPro",
    });

    // 1. Send event to v1 /billing/webhook -> updates v1 AND v2, and v2 deduplicates same webhook-id
    const evt1 = `evt_r14_shared_v1_${crypto.randomUUID().slice(0, 8)}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const body1 = JSON.stringify({
      type: "subscription.active",
      timestamp: new Date().toISOString(),
      data: {
        subscription_id: "sub_r143v1shared01",
        product_id: "pdt_placeholderR14SharedPro",
        status: "active",
        metadata: {
          org_id: orgA.id,
          user_id: orgA.createdByUserId,
          plan_code: "pro_monthly",
        },
      },
    });
    const sig1 = await signWebhook(evt1, ts, body1);

    const v1First = await app.fetch(
      new Request("https://api.kumiro.example/billing/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": evt1,
          "webhook-timestamp": ts,
          "webhook-signature": sig1,
        },
        body: body1,
      }),
      testEnv,
      ctx,
    );
    expect(v1First.status).toBe(200);

    const unifiedRow = await env.DB.prepare(
      `SELECT plan_tier, status FROM billing_subscriptions WHERE org_id = ?`,
    )
      .bind(orgA.id)
      .first<{ plan_tier: string; status: string }>();
    expect(unifiedRow).toEqual({ plan_tier: "pro", status: "active" });

    const v2ReplaySameId = await app.fetch(
      new Request("https://api.kumiro.example/billing/v2/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": evt1,
          "webhook-timestamp": ts,
          "webhook-signature": sig1,
        },
        body: body1,
      }),
      testEnv,
      ctx,
    );
    expect(v2ReplaySameId.status).toBe(200);
    expect(((await v2ReplaySameId.json()) as { duplicate?: boolean }).duplicate).toBe(true);

    // 2. Send event to v2 /billing/v2/webhook -> updates v2 AND v1, and v1 deduplicates same webhook-id
    const evt2 = `evt_r14_shared_v2_${crypto.randomUUID().slice(0, 8)}`;
    const body2 = JSON.stringify({
      type: "subscription.active",
      timestamp: new Date().toISOString(),
      data: {
        subscription_id: "sub_r143v2shared02",
        product_id: "pdt_placeholderR14SharedPro",
        status: "active",
        metadata: {
          org_id: orgB.id,
          user_id: orgB.createdByUserId,
        },
      },
    });
    const sig2 = await signWebhook(evt2, ts, body2);

    const v2First = await app.fetch(
      new Request("https://api.kumiro.example/billing/v2/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": evt2,
          "webhook-timestamp": ts,
          "webhook-signature": sig2,
        },
        body: body2,
      }),
      testEnv,
      ctx,
    );
    expect(v2First.status).toBe(200);

    const v1MirrorRow = await env.DB.prepare(
      `SELECT plan_code, entitlement_status FROM billing_subscriptions WHERE org_id = ?`,
    )
      .bind(orgB.id)
      .first<{ plan_code: string; entitlement_status: string }>();
    expect(v1MirrorRow).toEqual({ plan_code: "pro_monthly", entitlement_status: "active" });

    const v1ReplaySameId = await app.fetch(
      new Request("https://api.kumiro.example/billing/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": evt2,
          "webhook-timestamp": ts,
          "webhook-signature": sig2,
        },
        body: body2,
      }),
      testEnv,
      ctx,
    );
    expect(v1ReplaySameId.status).toBe(200);
    expect(((await v1ReplaySameId.json()) as { duplicate?: boolean }).duplicate).toBe(true);
  });

  it("R14-4 /billing/v2/webhook returns 422 UNKNOWN_PRODUCT_ID (and releases idempotency lock) when product_id is missing or unmapped", async () => {
    const { org } = await createStudio("R14-4 Unmapped Product Org");
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const app = createW7TestApp();
    const testEnv = w7Env({
      DODO_PRODUCT_PRO_MONTHLY: "pdt_placeholderKnownProOnly",
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const unmappedWh = await deliverV2Webhook(app, testEnv, {
        type: "subscription.active",
        data: {
          subscription_id: "sub_r14_unmapped_1",
          product_id: "pdt_unknown_evil_metadata_attempt",
          metadata: {
            org_id: org.id,
            plan_code: "team",
            billing_interval: "yearly",
            seat_quantity: 25,
          },
        },
      });
      expect(unmappedWh.status).toBe(422);
      expect(unmappedWh.data).toMatchObject({ error: { code: "UNKNOWN_PRODUCT_ID" } });
      expect(warnSpy).toHaveBeenCalled();

      const missingProdWh = await deliverV2Webhook(app, testEnv, {
        type: "subscription.active",
        data: {
          subscription_id: "sub_r14_missing_prod_2",
          metadata: {
            org_id: org.id,
            plan_code: "pro",
            billing_interval: "monthly",
          },
        },
      });
      expect(missingProdWh.status).toBe(422);
      expect(missingProdWh.data).toMatchObject({ error: { code: "UNKNOWN_PRODUCT_ID" } });

      const billingState = await apiJson<{
        subscription: { plan_code: string; status: string };
      }>(app, testEnv, "GET", `/orgs/${org.id}/billing/v2`, ownerAuth);
      expect(billingState.data.subscription.plan_code).toBe("free");
      expect(billingState.data.subscription.status).toBe("free");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("R14-5 blocks org clients and agents from POST /orgs/:orgId/metering/record while server-side events increment meters", async () => {
    const { store, org } = await createStudio("R14-5 Server Metering Only Org");
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const emp = await hire(store, org.id, "R14-5 Agent");
    const stub = organizationStub(org.id);
    await stub.adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
    });
    const empRole = await store.getRoleByCode(org.id, "employee");
    if (!empRole) throw new Error("Missing employee role");
    await stub.assignRole({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
      roleId: empRole.id,
    });
    const runtime = await openBrowserSession(org, emp.id, ["room.read", "room.message.send"]);
    const app = createW7TestApp();
    registerV1RestRoutes(app);
    const testEnv = w7Env({ V7_GATEWAY_ENABLED: "1" });

    const ownerAttempt = await apiJson(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/metering/record`,
      ownerAuth,
      { agent_messages: 10 },
    );
    expect(ownerAttempt.status).toBe(403);

    const agentAttempt = await apiJson(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/metering/record`,
      runtime.token,
      { agent_messages: 10 },
      { "x-employee-id": emp.id },
    );
    expect([401, 403]).toContain(agentAttempt.status);

    // Server-side agent message event via /v1/rooms/:roomId/messages increments agent_messages automatically
    const pat = await generateGatewayToken("bot_pat");
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO gateway_tokens (
         id, org_id, actor_type, actor_id, token_kind, name, token_prefix, token_hash,
         scopes_json, created_by_user_id, created_at
       ) VALUES (?, ?, 'employee', ?, 'bot_pat', 'R14-5 PAT', ?, ?, '["room.read","room.message.send"]', ?, ?)`,
    )
      .bind(
        `gtok_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        emp.id,
        pat.prefix,
        pat.hash,
        org.createdByUserId,
        nowIso,
      )
      .run();
    const room = await store.createRoom(org.id, { name: "R14-5 Meter Room", departmentId: null });
    const joined = await env.ROOM.getByName(`room:${org.id}:${room.id}`).join({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
    });
    expect(joined.decision).toBe("ALLOW");
    const postRes = await apiJson(app, testEnv, "POST", `/v1/rooms/${room.id}/messages`, pat.raw, {
      text: "Hello from server-metered agent",
    });
    expect(postRes.status).toBe(201);

    const getMeters = await apiJson<{ meters: { agent_messages: number } }>(
      app,
      testEnv,
      "GET",
      `/orgs/${org.id}/metering`,
      ownerAuth,
    );
    expect(getMeters.status).toBe(200);
    expect(getMeters.data.meters.agent_messages).toBe(1);
  });

  it("R14-6 enforces TEAM_MAX_SEATS (200) across trial, subscription, and v2 webhook", async () => {
    const { org } = await createStudio("R14-6 Max Seats 200 Org");
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const app = createW7TestApp();
    const testEnv = w7Env({
      DODO_PRODUCT_TEAM_MONTHLY: "pdt_placeholderR146TeamMonth",
    });

    const trialOver = await apiJson(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/trial`,
      ownerAuth,
      { plan_code: "team", seat_quantity: 201 },
    );
    expect(trialOver.status).toBe(400);

    const subOver = await apiJson(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      ownerAuth,
      { plan_code: "team", seat_quantity: 201 },
    );
    expect(subOver.status).toBe(400);

    const whCap = await deliverV2Webhook(app, testEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_r14_6_seats_cap",
        product_id: "pdt_placeholderR146TeamMonth",
        quantity: 250,
        metadata: { org_id: org.id },
      },
    });
    expect(whCap.status).toBe(200);

    const state = await apiJson<{ subscription: { seat_quantity: number } }>(
      app,
      testEnv,
      "GET",
      `/orgs/${org.id}/billing/v2`,
      ownerAuth,
    );
    expect(state.data.subscription.seat_quantity).toBe(200);
  });

  it("R14-10 subscription.renewed does not create duplicate invoice and blocks Dodo refund when dodo_payment_id is absent", async () => {
    const { org } = await createStudio("R14-10 Null Provider Invoice Org");
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    let refundCalled = false;
    const app = createW7TestApp({
      fetcher: createDefaultMockDodoFetcher(({ url }) => {
        if (url.endsWith("/refunds")) refundCalled = true;
      }),
    });
    const testEnv = w7Env({
      DODO_PRODUCT_PRO_MONTHLY: "pdt_placeholderR1410ProMonth",
    });

    const whNoPaymentId = await deliverV2Webhook(app, testEnv, {
      type: "subscription.renewed",
      data: {
        subscription_id: "sub_r14_10_renew",
        product_id: "pdt_placeholderR1410ProMonth",
        metadata: { org_id: org.id },
      },
    });
    expect(whNoPaymentId.status).toBe(200);

    const stateAfterRenew = await apiJson<{ invoices: Array<{ id: string }> }>(
      app,
      testEnv,
      "GET",
      `/orgs/${org.id}/billing/v2`,
      ownerAuth,
    );
    expect(stateAfterRenew.data.invoices).toHaveLength(0);

    // payment.succeeded without payment_id never fabricates dinv_* and cannot be auto-refunded
    await deliverV2Webhook(app, testEnv, {
      type: "payment.succeeded",
      data: {
        subscription_id: "sub_r14_10_renew",
        total_amount: 800,
        metadata: { org_id: org.id },
      },
    });

    const state = await apiJson<{
      invoices: Array<{
        id: string;
        dodo_invoice_id: string | null;
        dodo_payment_id: string | null;
      }>;
    }>(app, testEnv, "GET", `/orgs/${org.id}/billing/v2`, ownerAuth);
    expect(state.data.invoices).toHaveLength(1);
    const paidInv = state.data.invoices[0]!;
    expect(paidInv.dodo_invoice_id).toBeNull();
    expect(paidInv.dodo_payment_id).toBeNull();

    const refundRes = await apiJson<{ error?: { code?: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/refund`,
      ownerAuth,
      { invoice_id: paidInv.id },
    );
    expect(refundRes.status).toBe(409);
    expect(refundCalled).toBe(false);
  });

  it("R14-11 restricts GET /metering, GET /entitlements/v2, and POST /entitlements/v2/check to owner, admin, and billing roles", async () => {
    const { org } = await createStudio("R14-11 Metering Entitlements RBAC Org");
    const nowIso = new Date().toISOString();
    const memberId = `usr_${crypto.randomUUID().replaceAll("-", "")}`;
    const billingId = `usr_${crypto.randomUUID().replaceAll("-", "")}`;

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO human_users (id, display_name, created_at) VALUES (?, 'Member', ?)`,
      ).bind(memberId, nowIso),
      env.DB.prepare(
        `INSERT INTO human_users (id, display_name, created_at) VALUES (?, 'Billing', ?)`,
      ).bind(billingId, nowIso),
      env.DB.prepare(
        `INSERT INTO organization_human_memberships (id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'member', 'active', ?, ?, ?)`,
      ).bind(
        `hmem_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        memberId,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO organization_human_memberships (id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'viewer', 'active', ?, ?, ?)`,
      ).bind(
        `hmem_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        billingId,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO w7_org_role_bindings (id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at)
         VALUES (?, ?, ?, 'billing', '[]', ?, 'active', ?, ?)`,
      ).bind(
        `w7rb_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        billingId,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
    ]);

    const memberToken = await issueHumanToken(org.id, memberId);
    const billingToken = await issueHumanToken(org.id, billingId);
    const app = createW7TestApp();
    const testEnv = w7Env({ W7_TEAM_RBAC_V2_ENABLED: "1" });

    for (const [method, path, body] of [
      ["GET", `/orgs/${org.id}/metering`, undefined],
      ["GET", `/orgs/${org.id}/entitlements/v2`, undefined],
      ["POST", `/orgs/${org.id}/entitlements/v2/check`, { resource: "rooms" }],
    ] as const) {
      const denied = await apiJson(app, testEnv, method, path, memberToken, body);
      expect(denied.status).toBe(403);

      const allowed = await apiJson(app, testEnv, method, path, billingToken, body);
      expect(allowed.status).toBe(200);
    }
  });
});
