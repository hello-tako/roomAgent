import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  allowInFlightWorkCompletion,
  evaluateW7ResourceCreation,
  registerW7MeteringBillingRoutes,
  resolveW7HistoryDays,
  type AppEnv,
  type W7DodoClient,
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

function createDefaultMockDodoClient(): W7DodoClient {
  return {
    async syncSubscription({ action, dodoSubscriptionId }) {
      const id =
        dodoSubscriptionId ?? `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      return {
        dodo_subscription_id: id,
        dodo_invoice_id: `dinv_${action}_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`,
      };
    },
    async cancelSubscription() {},
    async refundPayment() {
      return { dodo_refund_id: `dref_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}` };
    },
  };
}

function createW7TestApp(
  dodoClient?: W7DodoClient,
  extra: { fetcher?: typeof fetch; disableDefaultClient?: boolean } = {},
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
  const effectiveClient = extra.disableDefaultClient
    ? dodoClient
    : (dodoClient ?? createDefaultMockDodoClient());
  registerW7MeteringBillingRoutes(app, {
    ...(effectiveClient ? { dodoClient: effectiveClient } : {}),
    ...(extra.fetcher ? { fetcher: extra.fetcher } : {}),
  });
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

    // 1. Runtime increments meters atomically while BILLING_OVERAGE_ENABLED = "0"
    const offOverageEnv = w7Env({ BILLING_OVERAGE_ENABLED: "0" });
    const rec1 = await apiJson<{
      meters: { agent_messages: number; runner_minutes: number };
      overage_enabled: boolean;
      estimated_cents: number;
      billed_status: string;
    }>(
      app,
      offOverageEnv,
      "POST",
      `/orgs/${org.id}/metering/record`,
      runtime.token,
      { period_ym: periodYm, agent_messages: 1200, runner_minutes: 75 },
      { "x-employee-id": emp.id },
    );
    expect(rec1.status).toBe(200);
    expect(rec1.data.meters.agent_messages).toBe(1200);
    expect(rec1.data.meters.runner_minutes).toBe(75);
    expect(rec1.data.overage_enabled).toBe(false);
    expect(rec1.data.estimated_cents).toBe(0);
    expect(rec1.data.billed_status).toBe("disabled_off");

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
    const rec2 = await apiJson<{
      meters: { agent_messages: number; runner_minutes: number };
      overage_enabled: boolean;
      estimated_cents: number;
      billed_status: string;
      recorded_ledger: Array<{
        metric: string;
        overage_units: number;
        estimated_cents: number;
        billed_status: string;
      }>;
    }>(app, onOverageEnv, "POST", `/orgs/${org.id}/metering/record`, ownerToken, {
      period_ym: periodYm,
      agent_messages: 50,
      runner_minutes: 5,
    });
    expect(rec2.status).toBe(200);
    expect(rec2.data.meters.agent_messages).toBe(1250); // 250 overage * 2c = 500c
    expect(rec2.data.meters.runner_minutes).toBe(80); // 20 overage * 10c = 200c
    expect(rec2.data.overage_enabled).toBe(true);
    expect(rec2.data.billed_status).toBe("recorded_preview");
    expect(rec2.data.estimated_cents).toBe(700);
    expect(rec2.data.recorded_ledger.length).toBe(2);
  });

  it("W7-2 E2E: trial -> paid Team monthly (2 seats $40) -> yearly -> +1 seat ($600) -> payment.failed dunning -> replay ignored -> payment.succeeded -> cancel -> 14d 100% refund", async () => {
    const { org } = await createStudio("W7 Lifecycle E2E Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const dodoCalls: string[] = [];
    const app = createW7TestApp({
      syncSubscription: async (input) => {
        dodoCalls.push(
          `sync:${input.action}:${input.planCode}:${input.billingInterval}:${input.seatQuantity}:${input.amountCents}`,
        );
        return { dodo_subscription_id: `sub_sim_${org.id.slice(-8)}` };
      },
      cancelSubscription: async (input) => {
        dodoCalls.push(`cancel:${input.immediate}`);
      },
      refundPayment: async (input) => {
        dodoCalls.push(`refund:${input.amountCents}`);
        return { dodo_refund_id: "ref_sim_001" };
      },
    });
    const testEnv = w7Env();

    // 0. Public plan catalog keeps standard pricing only
    const initialGet = await apiJson<{
      available_plans: Array<{ plan_code: string; monthly_cents: number; yearly_cents: number }>;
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
    expect(initialGet.data.available_plans.find((p) => p.plan_code === "pro")?.monthly_cents).toBe(
      800,
    );
    expect(initialGet.data.available_plans.find((p) => p.plan_code === "team")?.monthly_cents).toBe(
      2000,
    );

    // 1. Start 14-day trial
    const trialRes = await apiJson<{
      subscription: {
        status: string;
        plan_code: string;
        trial_started_at: string;
        trial_ends_at: string;
      };
      invoice: { amount_cents: number; status: string; currency: string };
    }>(app, testEnv, "POST", `/orgs/${org.id}/billing/v2/trial`, ownerToken, {
      plan_code: "team",
      billing_interval: "monthly",
      seat_quantity: 2,
    });
    expect(trialRes.status).toBe(201);
    expect(trialRes.data.subscription.status).toBe("trialing");
    expect(trialRes.data.invoice.amount_cents).toBe(0);
    expect(trialRes.data.invoice.currency).toBe("USD");
    const trialDurationDays = Math.round(
      (Date.parse(trialRes.data.subscription.trial_ends_at) -
        Date.parse(trialRes.data.subscription.trial_started_at)) /
        86_400_000,
    );
    expect(trialDurationDays).toBe(14);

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

    // 2. Convert trial -> paid Team monthly * 2 seats ($20/seat/mo * 2 = 4000 cents)
    const subActivate = await apiJson<{
      subscription: {
        status: string;
        plan_code: string;
        seat_quantity: number;
        refundable_until: string;
      };
      invoice: { amount_cents: number; status: string };
      amount_cents: number;
    }>(app, testEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerToken, {
      plan_code: "team",
      billing_interval: "monthly",
      seat_quantity: 2,
      action: "activate",
    });
    expect(subActivate.status).toBe(200);
    expect(subActivate.data.subscription.status).toBe("active");
    expect(subActivate.data.amount_cents).toBe(4000);
    expect(subActivate.data.invoice.amount_cents).toBe(4000);
    expect(subActivate.data.invoice.status).toBe("paid");

    // 3. Switch interval to yearly ($200/seat/yr * 2 = 40000 cents)
    const switchYearly = await apiJson<{
      subscription: { billing_interval: string; seat_quantity: number };
      amount_cents: number;
    }>(app, testEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerToken, {
      plan_code: "team",
      billing_interval: "yearly",
      action: "change_interval",
    });
    expect(switchYearly.status).toBe(200);
    expect(switchYearly.data.subscription.billing_interval).toBe("yearly");
    expect(switchYearly.data.amount_cents).toBe(40000);

    // 4. Add seat (+1 seat => 3 seats * $200/yr = 60000 cents)
    const addSeat = await apiJson<{
      subscription: { seat_quantity: number };
      amount_cents: number;
      invoice: { id: string; amount_cents: number };
    }>(app, testEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerToken, {
      plan_code: "team",
      billing_interval: "yearly",
      seat_quantity: 3,
      action: "update_seats",
    });
    expect(addSeat.status).toBe(200);
    expect(addSeat.data.subscription.seat_quantity).toBe(3);
    expect(addSeat.data.amount_cents).toBe(60000);

    // 5. Failed payment webhook -> dunning (grace preserves team entitlement!)
    const failEvent = await deliverV2Webhook(
      app,
      testEnv,
      {
        type: "payment.failed",
        data: {
          subscription_id: `sub_sim_${org.id.slice(-8)}`,
          metadata: { org_id: org.id },
        },
      },
      { id: "evt_w7_fail_001" },
    );
    expect(failEvent.status).toBe(200);
    expect(failEvent.data.status).toBe("dunning");
    expect(failEvent.data.dunning_attempt).toBe(1);

    // Verify grace window preserves team limits during dunning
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
          subscription_id: `sub_sim_${org.id.slice(-8)}`,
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
    expect(afterReplay.data.subscription.status).toBe("dunning");

    // 7. Payment succeeded webhook -> recovers from dunning back to active
    const recoverEvent = await deliverV2Webhook(
      app,
      testEnv,
      {
        type: "payment.succeeded",
        data: {
          subscription_id: `sub_sim_${org.id.slice(-8)}`,
          amount_cents: 60000,
          metadata: { org_id: org.id },
        },
      },
      { id: "evt_w7_ok_002" },
    );
    expect(recoverEvent.status).toBe(200);
    expect(recoverEvent.data.status).toBe("active");
    expect(recoverEvent.data.recovered_from_dunning).toBe(true);

    // 8. Cancel subscription -> falls back to free limits
    const cancelRes = await apiJson<{ subscription: { status: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/cancel`,
      ownerToken,
      { immediate: true, reason: "Testing 14-day refund flow" },
    );
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.data.subscription.status).toBe("cancelled");

    // 9. 14-day 100% refund -> refunds 100% of 60000c paid invoice
    const refundRes = await apiJson<{
      refunded: boolean;
      refunded_cents: number;
      subscription: { status: string };
      invoice: { status: string; refunded_cents: number; amount_cents: number };
    }>(app, testEnv, "POST", `/orgs/${org.id}/billing/v2/refund`, ownerToken, {
      invoice_id: addSeat.data.invoice.id,
      reason: "Within 14 day guarantee",
    });
    expect(refundRes.status).toBe(200);
    expect(refundRes.data.refunded).toBe(true);
    expect(refundRes.data.refunded_cents).toBe(60000);
    expect(refundRes.data.subscription.status).toBe("refunded");
    expect(refundRes.data.invoice.status).toBe("refunded");
    expect(refundRes.data.invoice.refunded_cents).toBe(60000);

    expect(dodoCalls).toEqual([
      "sync:trial_start:team:monthly:2:0",
      "sync:activate:team:monthly:2:4000",
      "sync:change_interval:team:yearly:2:40000",
      "sync:update_seats:team:yearly:3:60000",
      "cancel:true",
      "refund:60000",
    ]);
  });

  it("W7-2 edge: rejects refund after 14-day window with 409 REFUND_WINDOW_EXPIRED & rejects forged webhooks", async () => {
    const { org } = await createStudio("W7 Refund Window Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const app = createW7TestApp();
    const testEnv = w7Env();

    // Activate Pro monthly ($8 = 800c)
    const subRes = await apiJson<{ amount_cents: number }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      ownerToken,
      { plan_code: "pro", billing_interval: "monthly" },
    );
    expect(subRes.status).toBe(200);
    expect(subRes.data.amount_cents).toBe(800);

    // Backdate paid_started_at & refundable_until by 15 days
    const past15d = new Date(Date.now() - 15 * 86_400_000).toISOString();
    const expired1d = new Date(Date.now() - 1 * 86_400_000).toISOString();
    await env.DB.prepare(
      `UPDATE w7_billing_subscriptions_v2 SET paid_started_at = ?, refundable_until = ? WHERE org_id = ?`,
    )
      .bind(past15d, expired1d, org.id)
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

    // Extended plans enabled -> billing role activates configurable business plan
    const extEnv = w7Env({
      BILLING_EXTENDED_PLANS_ENABLED: "1",
      BILLING_BUSINESS_MONTHLY_CENTS: "5500",
    });
    const extOk = await apiJson<{ amount_cents: number; subscription: { plan_code: string } }>(
      app,
      extEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      billingToken,
      { plan_code: "business", billing_interval: "monthly", seat_quantity: 2 },
    );
    expect(extOk.status).toBe(200);
    expect(extOk.data.subscription.plan_code).toBe("business");
    expect(extOk.data.amount_cents).toBe(11000);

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

    // Free plan limits: 2 rooms / 3 agents / 7d history / 2 packs / 1 integration
    const r1 = await store.createRoom(org.id, { name: "Room 1", departmentId: null });
    const r2 = await store.createRoom(org.id, { name: "Room 2", departmentId: null });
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
      rooms: 2,
      agents: 3,
      history_days: 7,
      packs: 2,
      integrations: 1,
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
      ["rooms", 2],
      ["agents", 3],
      ["packs", 2],
      ["integrations", 1],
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

    // Upgrade to Pro unlocks room creation (10 rooms / 10 agents / 90d / 8 packs / 5 integrations)
    const upgradePro = await apiJson(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      ownerToken,
      { plan_code: "pro", billing_interval: "monthly" },
    );
    expect(upgradePro.status).toBe(200);

    const roomAfterUpgrade = await evaluateW7ResourceCreation(testEnv, org.id, "rooms");
    expect(roomAfterUpgrade.allow).toBe(true);
    if (roomAfterUpgrade.allow) {
      expect(roomAfterUpgrade.current_plan).toBe("pro");
      expect(roomAfterUpgrade.limit).toBe(10);
    }

    // Upgrade to Team with 2 seats -> 50 agents (25 * 2), unlimited rooms/packs/integrations
    const upgradeTeam = await apiJson(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/subscription`,
      ownerToken,
      { plan_code: "team", billing_interval: "monthly", seat_quantity: 2 },
    );
    expect(upgradeTeam.status).toBe(200);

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
      rooms: null,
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

    // 1. Fail closed 503 DODO_PROVIDER_UNCONFIGURED when no dodoClient and no API key configured
    const unconfiguredApp = createW7TestApp(undefined, { disableDefaultClient: true });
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
    expect(noProviderRes.data.error.code).toBe("DODO_PROVIDER_UNCONFIGURED");

    // 2. Real Dodo HTTP adapter uses fetcher + product env, prevents caller dodo_subscription_id spoofing, rolls back failed refund, and deduplicates double refund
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
          subscription_id: `sub_http_verified_${subSeq}`,
          invoice_id: `dinv_http_${subSeq}`,
        }),
        { status: 200 },
      );
    };
    const httpApp = createW7TestApp(undefined, {
      disableDefaultClient: true,
      fetcher: mockFetcher,
    });
    const httpEnv = w7Env({
      DODO_PRODUCT_PRO_MONTHLY: "pdt_placeholderProMonthly1",
    });

    const httpSub = await apiJson<{
      subscription: { dodo_subscription_id: string };
      invoice: { id: string };
    }>(httpApp, httpEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerToken, {
      plan_code: "pro",
      billing_interval: "monthly",
      dodo_subscription_id: "sub_caller_spoofed",
    });
    expect(httpSub.status).toBe(200);
    expect(httpSub.data.subscription.dodo_subscription_id).toBe("sub_http_verified_1");
    expect(httpCalls[0]?.url).toBe("https://test.dodopayments.com/subscriptions");

    // Upstream refund failure rolls back invoice status to 'paid' so a subsequent retry succeeds cleanly
    failNextRefund = true;
    const failedRefund = await apiJson<{ error: { code: string } }>(
      httpApp,
      httpEnv,
      "POST",
      `/orgs/${org.id}/billing/v2/refund`,
      ownerToken,
      { invoice_id: httpSub.data.invoice.id },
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
        { invoice_id: httpSub.data.invoice.id },
      ),
      apiJson<{ refunded?: boolean; error?: { code: string } }>(
        httpApp,
        httpEnv,
        "POST",
        `/orgs/${org.id}/billing/v2/refund`,
        ownerToken,
        { invoice_id: httpSub.data.invoice.id },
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

    // Product ID mismatch rejected 422
    const productMismatchWh = await deliverV2Webhook(httpApp, httpEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_http_verified_1",
        product_id: "pdt_placeholderWrongProd1",
        metadata: { org_id: org.id, plan_code: "pro" },
      },
    });
    expect(productMismatchWh.status).toBe(422);
    expect(productMismatchWh.data).toMatchObject({ error: { code: "PLAN_PRODUCT_MISMATCH" } });

    // 4. Atomic trial concurrency prevents double trial activation / duplicate trialing invoice
    const [t1, t2] = await Promise.all([
      apiJson(httpApp, httpEnv, "POST", `/orgs/${otherOrg.id}/billing/v2/trial`, otherOwnerToken, {
        plan_code: "pro",
      }),
      apiJson(httpApp, httpEnv, "POST", `/orgs/${otherOrg.id}/billing/v2/trial`, otherOwnerToken, {
        plan_code: "pro",
      }),
    ]);
    expect([t1.status, t2.status].sort((a, b) => a - b)).toEqual([201, 409]);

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

  it("HIGH #2: createHttpDodoClient first-time POST /subscriptions without fake sub_*, omitted subscription_id 502, 5s timeout 502, offline trial NULL sub_id, and webhook sub replacement after trial/cancel/refund/free", async () => {
    const { org } = await createStudio("W7 Dodo HTTP Audit Org");
    const { org: offlineOrg } = await createStudio("W7 Offline Trial Org");
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const offlineOwnerAuth = await issueHumanToken(offlineOrg.id, offlineOrg.createdByUserId);

    const seenCalls: Array<{ url: string; method: string; redirect?: RequestInit["redirect"] }> =
      [];
    let mode: "ok_create" | "ok_change" | "omit_sub_id" | "hang" | "resub" = "ok_create";

    const auditFetcher: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      const method = init?.method ?? "GET";
      seenCalls.push({ url, method, redirect: init?.redirect });

      if (mode === "hang") {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      }
      if (method === "PATCH") {
        return new Response(JSON.stringify({ status: "cancelled" }), { status: 200 });
      }
      if (url.endsWith("/refunds")) {
        return new Response(JSON.stringify({ refund_id: "dref_audit_1" }), { status: 200 });
      }
      if (mode === "omit_sub_id") {
        return new Response(JSON.stringify({ invoice_id: "dinv_missing_sub" }), { status: 200 });
      }
      if (mode === "ok_change") {
        return new Response(
          JSON.stringify({ subscription_id: "sub_real_dodo_001", invoice_id: "dinv_change_001" }),
          { status: 200 },
        );
      }
      if (mode === "resub") {
        return new Response(
          JSON.stringify({ subscription_id: "sub_real_dodo_002", invoice_id: "dinv_resub_002" }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ subscription_id: "sub_real_dodo_001", invoice_id: "dinv_create_001" }),
        { status: 200 },
      );
    };

    const httpApp = createW7TestApp(undefined, {
      disableDefaultClient: true,
      fetcher: auditFetcher,
    });
    const httpEnv = w7Env({
      DODO_PRODUCT_PRO_MONTHLY: "pdt_placeholderProMonthlyA",
      DODO_PRODUCT_TEAM_MONTHLY: "pdt_placeholderTeamMonthlyA",
    });

    // 1. Offline trial (no Dodo API key and no injected dodoClient) writes dodo_subscription_id = NULL, never fake sub_<hex>
    const offlineEnv = w7Env({ DODO_PAYMENTS_API_KEY: undefined });
    const offlineTrial = await apiJson<{
      subscription: { status: string; dodo_subscription_id: string | null };
    }>(httpApp, offlineEnv, "POST", `/orgs/${offlineOrg.id}/billing/v2/trial`, offlineOwnerAuth, {
      plan_code: "pro",
    });
    expect(offlineTrial.status).toBe(201);
    expect(offlineTrial.data.subscription.status).toBe("trialing");
    expect(offlineTrial.data.subscription.dodo_subscription_id).toBeNull();

    // Future paid webhook after trial replaces NULL dodo_subscription_id cleanly
    const trialConvertWh = await deliverV2Webhook(httpApp, httpEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_after_trial_wh_1",
        product_id: "pdt_placeholderProMonthlyA",
        metadata: { org_id: offlineOrg.id, plan_code: "pro", billing_interval: "monthly" },
      },
    });
    expect(trialConvertWh.status).toBe(200);
    const afterTrialWhGet = await apiJson<{
      subscription: { status: string; dodo_subscription_id: string | null };
    }>(httpApp, httpEnv, "GET", `/orgs/${offlineOrg.id}/billing/v2`, offlineOwnerAuth);
    expect(afterTrialWhGet.data.subscription.status).toBe("active");
    expect(afterTrialWhGet.data.subscription.dodo_subscription_id).toBe("sub_after_trial_wh_1");

    // 2. First-time upgrade from free WITH action="change_plan" (web UI pattern) hits POST /subscriptions (NOT /change-plan!)
    const firstUpgrade = await apiJson<{
      subscription: { status: string; dodo_subscription_id: string | null };
    }>(httpApp, httpEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerAuth, {
      plan_code: "pro",
      billing_interval: "monthly",
      action: "change_plan",
    });
    expect(firstUpgrade.status).toBe(200);
    expect(firstUpgrade.data.subscription.dodo_subscription_id).toBe("sub_real_dodo_001");
    expect(seenCalls[0]).toEqual({
      url: "https://test.dodopayments.com/subscriptions",
      method: "POST",
      redirect: "manual",
    });

    // 3. Plan change on active upstream subscription hits POST /subscriptions/sub_real_dodo_001/change-plan
    mode = "ok_change";
    const secondChange = await apiJson<{
      subscription: { plan_code: string; dodo_subscription_id: string };
    }>(httpApp, httpEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerAuth, {
      plan_code: "team",
      billing_interval: "monthly",
      seat_quantity: 2,
      action: "change_plan",
    });
    expect(secondChange.status).toBe(200);
    expect(secondChange.data.subscription.plan_code).toBe("team");
    expect(seenCalls[1]?.url).toBe(
      "https://test.dodopayments.com/subscriptions/sub_real_dodo_001/change-plan",
    );

    // 4. Omitted subscription_id in Dodo JSON response NEVER falls back to dodoSubscriptionId -> 502 DODO_UPSTREAM_ERROR
    mode = "omit_sub_id";
    const omittedSubRes = await apiJson<{ error: { code: string; message: string } }>(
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
    expect(omittedSubRes.status).toBe(502);
    expect(omittedSubRes.data.error.code).toBe("DODO_UPSTREAM_ERROR");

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

    // 6. Downgrade to free cancels active upstream subscription and clears dodo_subscription_id = NULL
    mode = "ok_create";
    const downgradeFree = await apiJson<{
      subscription: { status: string; plan_code: string; dodo_subscription_id: string | null };
    }>(httpApp, httpEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerAuth, {
      plan_code: "free",
      action: "change_plan",
    });
    expect(downgradeFree.status).toBe(200);
    expect(downgradeFree.data.subscription.status).toBe("free");
    expect(downgradeFree.data.subscription.dodo_subscription_id).toBeNull();
    expect(
      seenCalls.some(
        (c) =>
          c.method === "PATCH" &&
          c.url === "https://test.dodopayments.com/subscriptions/sub_real_dodo_001",
      ),
    ).toBe(true);

    // Re-subscribe after free downgrade hits POST /subscriptions (not /change-plan)
    mode = "resub";
    const countBeforeResub = seenCalls.length;
    const resubAfterFree = await apiJson<{
      subscription: { status: string; dodo_subscription_id: string | null };
    }>(httpApp, httpEnv, "POST", `/orgs/${org.id}/billing/v2/subscription`, ownerAuth, {
      plan_code: "pro",
      billing_interval: "monthly",
      action: "change_plan",
    });
    expect(resubAfterFree.status).toBe(200);
    expect(resubAfterFree.data.subscription.dodo_subscription_id).toBe("sub_real_dodo_002");
    expect(seenCalls[countBeforeResub]?.url).toBe("https://test.dodopayments.com/subscriptions");

    // Cancel -> webhook with new subscription_id replaces cancelled dodo_subscription_id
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

    // 7. Hung upstream Dodo call times out at 5s and maps to 502 DODO_UPSTREAM_ERROR instead of 500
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
  }, 20_000);

  it("HIGH #3 & LOW #18.2: refund calls cancelSubscription(immediate:true), refunds multi-invoice mid-window upgrades, blocks second 14-day refund window on re-subscribe, and locks dunning grace anchor against /cancel refresh", async () => {
    const { org: multiOrg } = await createStudio("W7 Multi Invoice Refund Org");
    const { org: splitOrg } = await createStudio("W7 Explicit Split Refund Org");
    const { org: dunningOrg } = await createStudio("W7 Immutable Dunning Grace Org");
    const multiOwner = await issueHumanToken(multiOrg.id, multiOrg.createdByUserId);
    const splitOwner = await issueHumanToken(splitOrg.id, splitOrg.createdByUserId);
    const dunningOwner = await issueHumanToken(dunningOrg.id, dunningOrg.createdByUserId);

    const calls: string[] = [];
    let seq = 0;
    const app = createW7TestApp({
      syncSubscription: async ({ action, planCode }) => {
        seq += 1;
        calls.push(`sync:${action}:${planCode}`);
        return {
          dodo_subscription_id: `sub_ref_audit_${seq}`,
          dodo_invoice_id: `dinv_ref_audit_${seq}`,
        };
      },
      cancelSubscription: async ({ dodoSubscriptionId, immediate }) => {
        calls.push(`cancel:${dodoSubscriptionId}:${immediate}`);
      },
      refundPayment: async ({ dodoInvoiceId, amountCents }) => {
        calls.push(`refund:${dodoInvoiceId}:${amountCents}`);
        return { dodo_refund_id: `dref_${dodoInvoiceId}` };
      },
    });
    const testEnv = w7Env();

    // Trial alone (0 paid invoices) must report refund_window.eligible = false
    await apiJson(app, testEnv, "POST", `/orgs/${multiOrg.id}/billing/v2/trial`, multiOwner, {
      plan_code: "pro",
    });
    const duringTrial = await apiJson<{ refund_window: { eligible: boolean } }>(
      app,
      testEnv,
      "GET",
      `/orgs/${multiOrg.id}/billing/v2`,
      multiOwner,
    );
    expect(duringTrial.data.refund_window.eligible).toBe(false);

    // 1. Mid-window upgrade creates 2 paid invoices ($8 Pro + $40 Team = 4800c) within the single 14-day window
    const actPro = await apiJson<{
      subscription: {
        paid_started_at: string;
        refundable_until: string;
        dodo_subscription_id: string;
      };
    }>(app, testEnv, "POST", `/orgs/${multiOrg.id}/billing/v2/subscription`, multiOwner, {
      plan_code: "pro",
      billing_interval: "monthly",
      action: "activate",
    });
    expect(actPro.status).toBe(200);
    const firstPaidStartedAt = actPro.data.subscription.paid_started_at;
    const firstRefundableUntil = actPro.data.subscription.refundable_until;

    const upgTeam = await apiJson<{
      subscription: {
        paid_started_at: string;
        refundable_until: string;
        dodo_subscription_id: string;
      };
    }>(app, testEnv, "POST", `/orgs/${multiOrg.id}/billing/v2/subscription`, multiOwner, {
      plan_code: "team",
      billing_interval: "monthly",
      seat_quantity: 2,
      action: "change_plan",
    });
    expect(upgTeam.status).toBe(200);
    expect(upgTeam.data.subscription.paid_started_at).toBe(firstPaidStartedAt);
    expect(upgTeam.data.subscription.refundable_until).toBe(firstRefundableUntil);

    // Schedule cancel_at_period_end = true first; refund must STILL call cancelSubscription(immediate: true) & reset cancel_at_period_end = 0
    await apiJson(app, testEnv, "POST", `/orgs/${multiOrg.id}/billing/v2/cancel`, multiOwner, {
      cancel_at_period_end: true,
    });
    calls.length = 0;

    // Calling /refund WITHOUT invoice_id refunds ALL unrefunded paid invoices (4000 + 800 = 4800c) and cancels upstream immediately!
    const multiRefund = await apiJson<{
      refunded: boolean;
      refunded_cents: number;
      subscription: { status: string; cancel_at_period_end: number };
      invoices: Array<{ status: string; refunded_cents: number }>;
    }>(app, testEnv, "POST", `/orgs/${multiOrg.id}/billing/v2/refund`, multiOwner, {});
    expect(multiRefund.status).toBe(200);
    expect(multiRefund.data.refunded).toBe(true);
    expect(multiRefund.data.refunded_cents).toBe(4800);
    expect(multiRefund.data.invoices.length).toBe(2);
    expect(multiRefund.data.subscription.status).toBe("refunded");
    expect(multiRefund.data.subscription.cancel_at_period_end).toBe(0);
    expect(
      calls.some((c) => c === `cancel:${upgTeam.data.subscription.dodo_subscription_id}:true`),
    ).toBe(true);
    expect(calls.filter((c) => c.startsWith("refund:")).length).toBe(2);

    // After refunding all paid invoices, refund_window.eligible is false
    const afterRefundGet = await apiJson<{ refund_window: { eligible: boolean } }>(
      app,
      testEnv,
      "GET",
      `/orgs/${multiOrg.id}/billing/v2`,
      multiOwner,
    );
    expect(afterRefundGet.data.refund_window.eligible).toBe(false);

    // 2. Re-subscribing after a refund NEVER grants a second 14-day refund window!
    const resubAfterRefund = await apiJson<{
      subscription: {
        status: string;
        paid_started_at: string;
        refundable_until: string | null;
      };
      invoice: { id: string; refundable_until: string | null };
    }>(app, testEnv, "POST", `/orgs/${multiOrg.id}/billing/v2/subscription`, multiOwner, {
      plan_code: "pro",
      billing_interval: "monthly",
      action: "activate",
    });
    expect(resubAfterRefund.status).toBe(200);
    expect(resubAfterRefund.data.subscription.status).toBe("active");
    expect(resubAfterRefund.data.subscription.paid_started_at).toBe(firstPaidStartedAt);
    expect(resubAfterRefund.data.subscription.refundable_until).toBeNull();
    expect(resubAfterRefund.data.invoice.refundable_until).toBeNull();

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

    // 3. Explicit invoice_id refund of invoice #2 still allows refunding remaining unrefunded invoice #1 within the same window
    const s1 = await apiJson<{ invoice: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${splitOrg.id}/billing/v2/subscription`,
      splitOwner,
      { plan_code: "pro", billing_interval: "monthly" },
    );
    const s2 = await apiJson<{ invoice: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${splitOrg.id}/billing/v2/subscription`,
      splitOwner,
      { plan_code: "team", billing_interval: "monthly", seat_quantity: 2, action: "change_plan" },
    );
    const r2 = await apiJson<{ refunded_cents: number; subscription: { status: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${splitOrg.id}/billing/v2/refund`,
      splitOwner,
      { invoice_id: s2.data.invoice.id },
    );
    expect(r2.status).toBe(200);
    expect(r2.data.refunded_cents).toBe(4000);
    expect(r2.data.subscription.status).toBe("refunded");

    const midSplitGet = await apiJson<{ refund_window: { eligible: boolean } }>(
      app,
      testEnv,
      "GET",
      `/orgs/${splitOrg.id}/billing/v2`,
      splitOwner,
    );
    expect(midSplitGet.data.refund_window.eligible).toBe(true);

    const r1 = await apiJson<{ refunded_cents: number }>(
      app,
      testEnv,
      "POST",
      `/orgs/${splitOrg.id}/billing/v2/refund`,
      splitOwner,
      { invoice_id: s1.data.invoice.id },
    );
    expect(r1.status).toBe(200);
    expect(r1.data.refunded_cents).toBe(800);

    // 4. Immutable dunning grace anchor: /cancel (cancel_at_period_end: true) refreshing updated_at CANNOT extend grace past current_period_end + 7d
    const dunningSub = await apiJson<{ subscription: { dodo_subscription_id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${dunningOrg.id}/billing/v2/subscription`,
      dunningOwner,
      { plan_code: "team", billing_interval: "monthly", seat_quantity: 2 },
    );
    expect(dunningSub.status).toBe(200);

    // Simulate null current_period_end before payment.failed -> webhook populates current_period_end
    await env.DB.prepare(
      `UPDATE w7_billing_subscriptions_v2 SET current_period_end = NULL WHERE org_id = ?`,
    )
      .bind(dunningOrg.id)
      .run();

    const failWh = await deliverV2Webhook(app, testEnv, {
      type: "payment.failed",
      data: {
        subscription_id: dunningSub.data.subscription.dodo_subscription_id,
        metadata: { org_id: dunningOrg.id },
      },
    });
    expect(failWh.status).toBe(200);

    const populatedSub = await env.DB.prepare(
      `SELECT current_period_end FROM w7_billing_subscriptions_v2 WHERE org_id = ?`,
    )
      .bind(dunningOrg.id)
      .first<{ current_period_end: string | null }>();
    expect(populatedSub?.current_period_end).not.toBeNull();

    // Backdate current_period_end by 8 days (> 7d grace), then call /cancel (cancel_at_period_end: true) to refresh updated_at to NOW
    const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000).toISOString();
    await env.DB.prepare(
      `UPDATE w7_billing_subscriptions_v2 SET current_period_end = ? WHERE org_id = ?`,
    )
      .bind(eightDaysAgo, dunningOrg.id)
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
    expect(await resolveW7HistoryDays(w7Env(), org.id)).toBe(7);

    // 2. MED #9: 0 ledger rows when BILLING_OVERAGE_ENABLED="0"
    const offEnv = w7Env({ BILLING_OVERAGE_ENABLED: "0" });
    await apiJson(app, offEnv, "POST", `/orgs/${org.id}/metering/record`, ownerAuth, {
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
    const stepA = await apiJson<{
      recorded_ledger: Array<{ metric: string; overage_units: number; estimated_cents: number }>;
    }>(app, onEnv, "POST", `/orgs/${org.id}/metering/record`, ownerAuth, {
      period_ym: periodYm,
      agent_messages: 900,
    });
    expect(stepA.data.recorded_ledger.length).toBe(0);

    // Crosses 1000 -> 1050 => deltaOverage = 50 * 2c = 100c
    const stepB = await apiJson<{
      recorded_ledger: Array<{ metric: string; overage_units: number; estimated_cents: number }>;
    }>(app, onEnv, "POST", `/orgs/${org.id}/metering/record`, ownerAuth, {
      period_ym: periodYm,
      agent_messages: 150,
    });
    expect(stepB.data.recorded_ledger).toMatchObject([
      { metric: "agent_messages", overage_units: 50, estimated_cents: 100 },
    ]);

    // Adds +30 (1050 -> 1080) => incremental deltaOverage = 30 * 2c = 60c (not cumulative 80!)
    const stepC = await apiJson<{
      estimated_cents: number;
      recorded_ledger: Array<{ metric: string; overage_units: number; estimated_cents: number }>;
    }>(app, onEnv, "POST", `/orgs/${org.id}/metering/record`, ownerAuth, {
      period_ym: periodYm,
      agent_messages: 30,
    });
    expect(stepC.data.estimated_cents).toBe(160);
    expect(stepC.data.recorded_ledger).toMatchObject([
      { metric: "agent_messages", overage_units: 30, estimated_cents: 60 },
    ]);

    // Recording storage_bytes: 100 MiB included + 0.5 GiB overage @ 40c/GiB => 20c (and does NOT re-insert agent_messages!)
    const halfGib = 512 * 1024 * 1024;
    const hundredMib = 100 * 1024 * 1024;
    const stepStorage = await apiJson<{
      recorded_ledger: Array<{
        metric: string;
        overage_units: number;
        unit_rate_cents: number;
        estimated_cents: number;
      }>;
    }>(app, onEnv, "POST", `/orgs/${org.id}/metering/record`, ownerAuth, {
      period_ym: periodYm,
      storage_bytes: hundredMib + halfGib,
    });
    expect(stepStorage.data.recorded_ledger).toMatchObject([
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
    expect(monthlyForYearlyWh.data).toMatchObject({ error: { code: "PRODUCT_PLAN_MISMATCH" } });

    const freePaidWh = await deliverV2Webhook(app, rbacEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_wh_free_invalid_1",
        metadata: { org_id: org.id, plan_code: "free" },
      },
    });
    expect(freePaidWh.status).toBe(422);
    expect(freePaidWh.data).toMatchObject({ error: { code: "INVALID_PAID_PLAN" } });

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
    expect(afterStaleGet.data.subscription.status).toBe("cancelled");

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
});
