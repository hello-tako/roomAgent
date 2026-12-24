import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerBillingRoutes } from "../src/billing-route";
import {
  cancelDodoSubscriptionForRetry,
  dodoApiBase,
  type BillingEnv,
} from "../src/billing-service";
import { executeOrgDeletion } from "../src/w1-privacy";
import { registerW7MeteringBillingRoutes } from "../src/w7-metering-billing";
import { createStudio, organizationStub } from "./helpers";

const RAW_WH_BYTES = new Uint8Array(32).map((_, i) => (i * 13 + 7) % 256);
const TEST_WH_KEY = ["whsec", btoa(String.fromCharCode(...RAW_WH_BYTES))].join("_");
const TEST_API_KEY_VALUE = ["dodo", "test", "fixture.local"].join("_");
const WEB_ORIGIN = "https://console.example.test";

const TEST_PRODUCTS = {
  DODO_PRODUCT_PRO_MONTHLY: "pdt_v12ProMonthly001",
  DODO_PRODUCT_PRO_YEARLY: "pdt_v12ProYearly0001",
  DODO_PRODUCT_TEAM_MONTHLY: "pdt_v12TeamMonthly01",
  DODO_PRODUCT_TEAM_YEARLY: "pdt_v12TeamYearly001",
};

type QueueCapture = {
  messages: unknown[];
  queue: Queue;
};

function createQueueCapture(): QueueCapture {
  const messages: unknown[] = [];
  const queue = {
    async send(body: unknown) {
      messages.push(body);
    },
    async sendBatch(items: Iterable<{ body: unknown }>) {
      for (const item of items) messages.push(item.body);
    },
  } as unknown as Queue;
  return { messages, queue };
}

function makeEnv(overrides: Record<string, unknown> = {}): {
  testEnv: BillingEnv;
  queue: QueueCapture;
} {
  const queue = createQueueCapture();
  const base: Record<string, unknown> = {
    ...env,
    BILLING_ENABLED: "1",
    PRICING_PUBLIC: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W7_DODO_LIFECYCLE_ENABLED: "1",
    W7_ENTITLEMENTS_V2_ENABLED: "1",
    W7_METERING_V2_ENABLED: "1",
    WEB_ORIGIN,
    DODO_PAYMENTS_API_KEY: TEST_API_KEY_VALUE,
    DODO_PAYMENTS_WEBHOOK_KEY: TEST_WH_KEY,
    DOMAIN_EVENTS: queue.queue,
    ...TEST_PRODUCTS,
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete base[k];
    else base[k] = v;
  }
  return { testEnv: base as unknown as BillingEnv, queue };
}

function createApp() {
  const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
  app.use("*", async (c, next) => {
    c.set("requestId", `req_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`);
    await next();
  });
  registerBillingRoutes(app);
  registerW7MeteringBillingRoutes(app);
  return app;
}

const app = createApp();
afterEach(() => vi.restoreAllMocks());

async function issueBearer(orgId: string, userId: string): Promise<string> {
  const res = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!res.token) throw new Error(`Failed to issue session: ${res.reason}`);
  return res.token;
}

async function signWebhook(id: string, ts: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    RAW_WH_BYTES,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`)),
  );
  return "v1," + btoa(String.fromCharCode(...sig));
}

let eventCounter = 0;
async function sendWebhook(
  testEnv: BillingEnv,
  payload: Record<string, unknown>,
  opts: { id?: string; path?: "/billing/webhook" | "/billing/v2/webhook"; ts?: number } = {},
) {
  const id = opts.id ?? `evt_v12_${++eventCounter}_${crypto.randomUUID().slice(0, 8)}`;
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const raw = JSON.stringify(payload);
  const res = await app.request(
    opts.path ?? "/billing/webhook",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": ts,
        "webhook-signature": await signWebhook(id, ts, raw),
      },
      body: raw,
    },
    testEnv,
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, id };
}

async function apiReq(
  testEnv: BillingEnv,
  method: string,
  path: string,
  bearer: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${bearer}`,
    ...extraHeaders,
  };
  const hasIdempotencyKey = Object.keys(headers).some(
    (header) => header.toLowerCase() === "idempotency-key",
  );
  if (method.toUpperCase() !== "GET" && !hasIdempotencyKey) {
    headers["Idempotency-Key"] = `test-v12-${crypto.randomUUID()}`;
  }
  let bodyStr: string | undefined;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    bodyStr = JSON.stringify(body);
  }
  const res = await app.request(path, { method, headers, body: bodyStr }, testEnv);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function addVerifiedEmail(userId: string, email: string) {
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO email_verified_identities (email, user_id, verified_at, last_login_at)
     VALUES (?, ?, ?, ?)`,
  )
    .bind(email, userId, nowIso, nowIso)
    .run();
}

describe("v12 M1 T014-T016: unified billing checkout, 15 webhooks, lifecycle, and org deletion", () => {
  it("T014 checkout calls /checkouts only, enforces host allowlist, blocks free/active/unconfigured, and omits trial when used", async () => {
    expect(dodoApiBase({ DODO_PAYMENTS_API_BASE: "https://sandbox.dodopayments.com" })).toBe(
      "https://sandbox.dodopayments.com",
    );
    expect(dodoApiBase({ DODO_PAYMENTS_API_BASE: "http://test.dodopayments.com" })).toBeNull();
    expect(
      dodoApiBase({ DODO_PAYMENTS_API_BASE: "https://dodopayments.com.evil.test" }),
    ).toBeNull();
    expect(dodoApiBase({ DODO_PAYMENTS_API_BASE: "https://evil-dodopayments.com" })).toBeNull();

    const { org } = await createStudio("V12 Checkout Org");
    const bearer = await issueBearer(org.id, org.createdByUserId);
    await addVerifiedEmail(org.createdByUserId, "owner-checkout@example.test");
    await env.DB.prepare(`UPDATE organizations SET referred_by_code = 'PARTNER42' WHERE id = ?`)
      .bind(org.id)
      .run();

    // Missing API key -> 503 BILLING_PROVIDER_UNCONFIGURED (never creates local trial row)
    const { testEnv: unconfiguredEnv } = makeEnv({ DODO_PAYMENTS_API_KEY: undefined });
    const unconfRes = await apiReq(
      unconfiguredEnv,
      "POST",
      `/orgs/${org.id}/billing/checkout`,
      bearer,
      { plan: "pro", interval: "monthly" },
    );
    expect(unconfRes.status).toBe(503);
    expect(unconfRes.body).toMatchObject({ error: { code: "BILLING_PROVIDER_UNCONFIGURED" } });
    const subCountAfterUnconf = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM billing_subscriptions WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ n: number }>();
    expect(Number(subCountAfterUnconf?.n ?? 0)).toBe(0);

    const { testEnv } = makeEnv();
    // Free plan blocked 400; out-of-range seats blocked 400
    expect(
      (await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/checkout`, bearer, { plan: "free" }))
        .status,
    ).toBe(400);
    expect(
      (
        await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/checkout`, bearer, {
          plan: "team",
          interval: "monthly",
          seats: 1,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/checkout`, bearer, {
          plan: "team",
          interval: "monthly",
          seats: 201,
        })
      ).status,
    ).toBe(400);

    // Eligible checkout hits POST /checkouts with Idempotency-Key, AbortSignal, trial_period_days=14
    const captured: Array<{
      url: string;
      method?: string;
      idemKey?: string;
      hasSignal: boolean;
      body: Record<string, unknown>;
    }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const headers = new Headers(init?.headers);
      captured.push({
        url,
        method: init?.method,
        idemKey: headers.get("idempotency-key") ?? undefined,
        hasSignal: Boolean(init?.signal),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return Response.json({
        session_id: `cks_v12_${captured.length}`,
        checkout_url: `https://test.checkout.dodopayments.com/session/cks_v12_${captured.length}`,
      });
    });

    const first = await apiReq(
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/checkout`,
      bearer,
      { plan: "team", interval: "yearly", seats: 3 },
      { "idempotency-key": "v12-chk-key-0001" },
    );
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      checkout_url: "https://test.checkout.dodopayments.com/session/cks_v12_1",
      session_id: "cks_v12_1",
      trial_eligible: true,
    });
    expect(captured[0]!.url).toBe("https://test.dodopayments.com/checkouts");
    expect(captured[0]!.url).not.toContain("/subscriptions");
    expect(captured[0]!.idemKey).toBe("v12-chk-key-0001");
    expect(captured[0]!.hasSignal).toBe(true);
    expect(captured[0]!.body).toMatchObject({
      product_cart: [{ product_id: TEST_PRODUCTS.DODO_PRODUCT_TEAM_YEARLY, quantity: 3 }],
      subscription_data: { trial_period_days: 14 },
      customer: { email: "owner-checkout@example.test" },
      return_url: `${WEB_ORIGIN}/app/billing?checkout=complete&org=${org.id}`,
      metadata: {
        org_id: org.id,
        user_id: org.createdByUserId,
        plan_tier: "team",
        interval: "yearly",
        seats: "3",
        ref_code: "PARTNER42",
      },
    });

    // When owner already used trial on another org (human_users.trial_used_at), omit subscription_data
    const nowIso = new Date().toISOString();
    await env.DB.prepare(`UPDATE human_users SET trial_used_at = ? WHERE id = ?`)
      .bind(nowIso, org.createdByUserId)
      .run();
    const second = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/checkout`, bearer, {
      plan: "pro",
      interval: "monthly",
    });
    expect(second.status).toBe(200);
    expect(second.body.trial_eligible).toBe(false);
    expect(captured[1]!.body.subscription_data).toBeUndefined();

    // Activate subscription -> checkout must now return 409 USE_CHANGE_PLAN with redirect
    await sendWebhook(testEnv, {
      type: "subscription.active",
      data: {
        subscription_id: "sub_v12_active_chk",
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        status: "trialing",
        trial_end: new Date(Date.now() + 14 * 86_400_000).toISOString(),
        customer: { customer_id: "cus_v12-chk_01" },
        metadata: { org_id: org.id, user_id: org.createdByUserId },
      },
    });
    const blocked = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/checkout`, bearer, {
      plan: "team",
      interval: "monthly",
      seats: 2,
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({
      redirect: "/app/billing",
      error: { code: "USE_CHANGE_PLAN" },
    });

    // GET /orgs/:orgId/billing MUST preserve status: "trialing" (never collapse to "active")
    const summary = await apiReq(testEnv, "GET", `/orgs/${org.id}/billing`, bearer);
    expect(summary.status).toBe(200);
    expect(summary.body).toMatchObject({
      status: "trialing",
      trial_eligible: false,
      portal_available: true,
      refund_eligible: false,
      cancel_at_period_end: false,
      plan: { status: "trialing", tier: "pro" },
    });
    expect(summary.body.trial_ends_at).toBeTruthy();

    // GET /billing/plans derives from canonical plans.ts
    const plansRes = await app.request("/billing/plans", {}, testEnv);
    expect(plansRes.status).toBe(200);
    const plansBody = (await plansRes.json()) as {
      plans: Array<{
        code: string;
        min_seats: number;
        max_seats: number;
        limits: Record<string, unknown>;
      }>;
    };
    const free = plansBody.plans.find((p) => p.code === "free")!;
    const pro = plansBody.plans.find((p) => p.code === "pro_monthly")!;
    const team = plansBody.plans.find((p) => p.code === "team_monthly")!;
    expect(free.limits).toMatchObject({ rooms: 3, history_days: 14, tool_calls_period: "month" });
    expect(pro.limits).toMatchObject({ packs: 4, integrations: 10, tool_calls: 25000 });
    expect(team.min_seats).toBe(2);
    expect(team.max_seats).toBe(200);
    expect(team.limits).toMatchObject({ rooms: 50, rooms_per_seat: true });
  });

  it("T015 handles all 15 Dodo webhook events across v1/v2 routes, out-of-order payment, strict refund match, 422 unknown product, and rollback on D1 failure", async () => {
    const { org } = await createStudio("V12 Webhook Org");
    const { org: neverPaidOrg } = await createStudio("V12 Never Paid Org");
    const { org: referrerOrg } = await createStudio("V12 Referrer Org");
    const bearer = await issueBearer(org.id, org.createdByUserId);
    await addVerifiedEmail(org.createdByUserId, "buyer-wh@example.test");
    const nowIso = new Date().toISOString();

    // Seed referral attribution so payment.succeeded promotes stage -> 'paid'
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO w7_referral_codes (code, owner_org_id, owner_user_id, kind, status, created_at)
         VALUES ('REFV12OK', ?, ?, 'referral', 'active', ?)`,
      ).bind(referrerOrg.id, referrerOrg.createdByUserId, nowIso),
      env.DB.prepare(
        `INSERT INTO w7_referral_attributions (id, code, referred_org_id, stage, reward_note, payout_status, created_at, updated_at)
         VALUES (?, 'REFV12OK', ?, 'signed_up', '', 'recorded_only', ?, ?)`,
      ).bind(
        `refa_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
        org.id,
        nowIso,
        nowIso,
      ),
    ]);

    const { testEnv, queue } = makeEnv();
    const subId = "sub_v12_all15_001";
    const relaxedCusId = "cus_v12-customer_with_underscores_99";
    let tMs = Date.now() - 60_000;
    const nextAt = () => new Date((tMs += 1000)).toISOString();

    // Unknown product_id -> 422 UNKNOWN_PRODUCT_ID AND releases idempotency claim
    const unk = await sendWebhook(
      testEnv,
      {
        type: "subscription.active",
        timestamp: nextAt(),
        data: {
          subscription_id: subId,
          product_id: "pdt_unconfiguredUnknown99",
          metadata: { org_id: org.id },
        },
      },
      { id: "evt_v12_unknown_prod", path: "/billing/v2/webhook" },
    );
    expect(unk.status).toBe(422);
    expect(unk.body).toMatchObject({ error: { code: "UNKNOWN_PRODUCT_ID" } });
    const claimAfter422 = await env.DB.prepare(
      `SELECT dodo_event_id FROM billing_webhook_events WHERE dodo_event_id = 'evt_v12_unknown_prod'`,
    ).first();
    expect(claimAfter422).toBeNull();

    // D1 error rollback deletes billing_webhook_events claim so Dodo can retry
    let failOnce = true;
    const flakyDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return (stmts: D1PreparedStatement[]) => {
            if (failOnce) {
              failOnce = false;
              throw new Error("simulated D1 outage");
            }
            return target.batch(stmts);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as D1Database;
    const errRes = await sendWebhook(
      { ...testEnv, DB: flakyDb } as BillingEnv,
      {
        type: "subscription.created",
        timestamp: nextAt(),
        data: {
          subscription_id: subId,
          product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
          customer: { customer_id: relaxedCusId },
          metadata: { org_id: org.id, user_id: org.createdByUserId },
        },
      },
      { id: "evt_v12_flaky_1" },
    );
    expect(errRes.status).toBe(500);
    const claimAfter500 = await env.DB.prepare(
      `SELECT dodo_event_id FROM billing_webhook_events WHERE dodo_event_id = 'evt_v12_flaky_1'`,
    ).first();
    expect(claimAfter500).toBeNull();

    // (10a) Out-of-order payment.succeeded BEFORE subscription.active -> 200 (never 422!)
    const oooPay = await sendWebhook(
      testEnv,
      {
        type: "payment.succeeded",
        timestamp: nextAt(),
        data: {
          payment_id: "pay_v12_ooo_1",
          invoice_id: "dinv_v12_ooo_1",
          total_amount: 880,
          tax: 80,
          currency: "USD",
          invoice_url: "https://test.dodopayments.com/invoices/dinv_v12_ooo_1.pdf",
          receipt_url: "https://test.dodopayments.com/receipts/pay_v12_ooo_1",
          metadata: { org_id: org.id, plan_tier: "pro", interval: "monthly", seats: "1" },
        },
      },
      { path: "/billing/v2/webhook" },
    );
    expect(oooPay.status).toBe(200);
    const refAfterPay = await env.DB.prepare(
      `SELECT stage FROM w7_referral_attributions WHERE referred_org_id = ?`,
    )
      .bind(org.id)
      .first<{ stage: string }>();
    expect(refAfterPay?.stage).toBe("paid");
    expect(
      queue.messages.some(
        (m) =>
          (m as Record<string, unknown>).kind === "v12_system_email" &&
          (m as Record<string, unknown>).template_code === "invoice_receipt",
      ),
    ).toBe(true);

    // (1) subscription.created (trialing) on /billing/webhook, deduped on /billing/v2/webhook
    const { org: trialOrg } = await createStudio("V12 Trial Webhook Org");
    const trialEndFuture = new Date(Date.now() + 14 * 86_400_000).toISOString();
    const createdTrial = await sendWebhook(
      testEnv,
      {
        type: "subscription.created",
        timestamp: nextAt(),
        data: {
          subscription_id: "sub_v12_trial_1",
          product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
          trial_end: trialEndFuture,
          customer: { customer_id: relaxedCusId },
          metadata: { org_id: trialOrg.id },
        },
      },
      { id: "evt_v12_shared_dedupe", path: "/billing/webhook" },
    );
    expect(createdTrial.status).toBe(200);
    expect(createdTrial.body.status).toBe("trialing");
    const dupAcrossRoutes = await sendWebhook(
      testEnv,
      {
        type: "subscription.created",
        timestamp: nextAt(),
        data: {
          subscription_id: "sub_v12_trial_1",
          product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
          trial_end: trialEndFuture,
          metadata: { org_id: trialOrg.id },
        },
      },
      { id: "evt_v12_shared_dedupe", path: "/billing/v2/webhook" },
    );
    expect(dupAcrossRoutes.body).toMatchObject({ duplicate: true });

    // (1b) subscription.created (pending, no trial_end) on main org
    const createdPending = await sendWebhook(testEnv, {
      type: "subscription.created",
      timestamp: nextAt(),
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        customer: { customer_id: relaxedCusId },
        metadata: { org_id: org.id },
      },
    });
    expect(createdPending.status).toBe(200);
    expect(createdPending.body.status).toBe("pending");

    // (2) subscription.active (trialing on trialOrg marks trial_used_at on sub/org/owner)
    const activeTrial = await sendWebhook(testEnv, {
      type: "subscription.active",
      timestamp: nextAt(),
      data: {
        subscription_id: "sub_v12_trial_1",
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        status: "trialing",
        trial_end: trialEndFuture,
        metadata: { org_id: trialOrg.id },
      },
    });
    expect(activeTrial.status).toBe(200);
    expect(activeTrial.body.status).toBe("trialing");
    const trialOrgRow = await env.DB.prepare(`SELECT trial_used_at FROM organizations WHERE id = ?`)
      .bind(trialOrg.id)
      .first<{ trial_used_at: string | null }>();
    const trialUserRow = await env.DB.prepare(`SELECT trial_used_at FROM human_users WHERE id = ?`)
      .bind(trialOrg.createdByUserId)
      .first<{ trial_used_at: string | null }>();
    expect(trialOrgRow?.trial_used_at).toBeTruthy();
    expect(trialUserRow?.trial_used_at).toBeTruthy();

    // (2b) subscription.active on main org (already has out-of-order paid invoice -> active)
    const periodEnd = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const activeMain = await sendWebhook(testEnv, {
      type: "subscription.active",
      timestamp: nextAt(),
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        status: "active",
        next_billing_date: periodEnd,
        customer: { customer_id: relaxedCusId },
        metadata: { org_id: org.id },
      },
    });
    expect(activeMain.status).toBe(200);
    expect(activeMain.body.status).toBe("active");

    // (3) subscription.renewed updates period without duplicating invoice
    const countBeforeRenew = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM w7_billing_invoices WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ n: number }>();
    const renewed = await sendWebhook(testEnv, {
      type: "subscription.renewed",
      timestamp: nextAt(),
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        next_billing_date: new Date(Date.now() + 60 * 86_400_000).toISOString(),
        metadata: { org_id: org.id },
      },
    });
    expect(renewed.status).toBe(200);
    const countAfterRenew = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM w7_billing_invoices WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ n: number }>();
    expect(countAfterRenew?.n).toBe(countBeforeRenew?.n);

    // (4) subscription.updated syncs quantity, cancel_at_next_billing_date, dodo_customer_id
    const updated = await sendWebhook(testEnv, {
      type: "subscription.updated",
      timestamp: nextAt(),
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_TEAM_MONTHLY,
        status: "active",
        quantity: 4,
        cancel_at_next_billing_date: true,
        next_billing_date: periodEnd,
        customer: { customer_id: relaxedCusId },
        metadata: { org_id: org.id },
      },
    });
    expect(updated.status).toBe(200);
    const afterUpdate = await env.DB.prepare(
      `SELECT seats, seat_quantity, cancel_at_period_end, dodo_customer_id FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(subId)
      .first<{
        seats: number;
        seat_quantity: number;
        cancel_at_period_end: number;
        dodo_customer_id: string;
      }>();
    expect(afterUpdate).toEqual({
      seats: 4,
      seat_quantity: 4,
      cancel_at_period_end: 1,
      dodo_customer_id: relaxedCusId,
    });

    // (5) subscription.plan_changed syncs plan & clears pending_plan_change_json
    await env.DB.prepare(
      `UPDATE billing_subscriptions SET pending_plan_change_json = '{"plan_tier":"team"}' WHERE dodo_subscription_id = ?`,
    )
      .bind(subId)
      .run();
    const planChanged = await sendWebhook(testEnv, {
      type: "subscription.plan_changed",
      timestamp: nextAt(),
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_TEAM_YEARLY,
        quantity: 5,
        cancel_at_next_billing_date: false,
        next_billing_date: new Date(Date.now() + 365 * 86_400_000).toISOString(),
        metadata: { org_id: org.id },
      },
    });
    expect(planChanged.status).toBe(200);
    const afterPlanChange = await env.DB.prepare(
      `SELECT plan_tier, plan_code, billing_interval, seat_quantity, pending_plan_change_json FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(subId)
      .first();
    expect(afterPlanChange).toEqual({
      plan_tier: "team",
      plan_code: "team_yearly",
      billing_interval: "yearly",
      seat_quantity: 5,
      pending_plan_change_json: null,
    });

    // (6) subscription.on_hold -> past_due + grace_until
    const onHold = await sendWebhook(testEnv, {
      type: "subscription.on_hold",
      timestamp: nextAt(),
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_TEAM_YEARLY,
        metadata: { org_id: org.id },
      },
    });
    expect(onHold.status).toBe(200);
    expect(onHold.body.status).toBe("past_due");

    // (10b) payment.succeeded recovers past_due -> active
    const payRecover = await sendWebhook(testEnv, {
      type: "payment.succeeded",
      timestamp: nextAt(),
      data: {
        subscription_id: subId,
        payment_id: "pay_v12_second_2",
        total_amount: 100000,
        tax: 5000,
        currency: "USD",
        metadata: { org_id: org.id },
      },
    });
    expect(payRecover.status).toBe(200);
    expect(payRecover.body).toMatchObject({ status: "active", recovered_from_dunning: true });

    // (7) subscription.failed: never paid -> free; previously paid -> past_due
    const neverPaidFail = await sendWebhook(testEnv, {
      type: "subscription.failed",
      timestamp: nextAt(),
      data: {
        subscription_id: "sub_v12_never_paid",
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        metadata: { org_id: neverPaidOrg.id },
      },
    });
    expect(neverPaidFail.status).toBe(200);
    expect(neverPaidFail.body.status).toBe("free");

    const paidFail = await sendWebhook(testEnv, {
      type: "subscription.failed",
      timestamp: nextAt(),
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_TEAM_YEARLY,
        metadata: { org_id: org.id },
      },
    });
    expect(paidFail.status).toBe(200);
    expect(paidFail.body.status).toBe("past_due");

    // (11) payment.failed -> invoice payment_failed, increments dunning_attempt, enqueues dunning email
    const payFail = await sendWebhook(testEnv, {
      type: "payment.failed",
      timestamp: nextAt(),
      data: {
        subscription_id: subId,
        payment_id: "pay_v12_fail_3",
        total_amount: 100000,
        metadata: { org_id: org.id },
      },
    });
    expect(payFail.status).toBe(200);
    expect(payFail.body).toMatchObject({ status: "past_due", dunning_attempt: 1 });
    expect(
      queue.messages.some(
        (m) =>
          (m as Record<string, unknown>).kind === "v12_system_email" &&
          (m as Record<string, unknown>).template_code === "payment_failed_dunning",
      ),
    ).toBe(true);

    // (12) payment.processing & (13) payment.cancelled
    const proc = await sendWebhook(testEnv, {
      type: "payment.processing",
      timestamp: nextAt(),
      data: { payment_id: "pay_v12_proc_4", total_amount: 800, metadata: { org_id: org.id } },
    });
    expect(proc.status).toBe(200);
    expect(proc.body.status).toBe("processing");
    const payCancel = await sendWebhook(testEnv, {
      type: "payment.cancelled",
      timestamp: nextAt(),
      data: { payment_id: "pay_v12_proc_4", total_amount: 800, metadata: { org_id: org.id } },
    });
    expect(payCancel.status).toBe(200);
    expect(payCancel.body.status).toBe("cancelled");

    // (14a) refund.succeeded strict dodo_payment_id match: missing -> 404 (never touches another invoice!)
    const refundMissing = await sendWebhook(
      testEnv,
      {
        type: "refund.succeeded",
        timestamp: nextAt(),
        data: { payment_id: "pay_does_not_exist_999", metadata: { org_id: org.id } },
      },
      { id: "evt_v12_ref_404" },
    );
    expect(refundMissing.status).toBe(404);
    const inv2StillPaid = await env.DB.prepare(
      `SELECT status, refunded_cents FROM w7_billing_invoices WHERE dodo_payment_id = 'pay_v12_second_2'`,
    ).first();
    expect(inv2StillPaid).toEqual({ status: "paid", refunded_cents: 0 });
    expect(
      await env.DB.prepare(
        `SELECT dodo_event_id FROM billing_webhook_events WHERE dodo_event_id = 'evt_v12_ref_404'`,
      ).first(),
    ).toBeNull();

    // (14b) refund.failed sets refund_status = 'failed'
    const refundFailed = await sendWebhook(testEnv, {
      type: "refund.failed",
      timestamp: nextAt(),
      data: { payment_id: "pay_v12_second_2", metadata: { org_id: org.id } },
    });
    expect(refundFailed.status).toBe(200);
    expect(
      await env.DB.prepare(
        `SELECT refund_status FROM w7_billing_invoices WHERE dodo_payment_id = 'pay_v12_second_2'`,
      ).first(),
    ).toEqual({ refund_status: "failed" });

    // (14c) refund.succeeded updates ONLY matching invoice pay_v12_ooo_1, leaving pay_v12_second_2 paid
    const refundOk = await sendWebhook(testEnv, {
      type: "refund.succeeded",
      timestamp: nextAt(),
      data: { payment_id: "pay_v12_ooo_1", amount: 880, subscription_id: subId },
    });
    expect(refundOk.status).toBe(200);
    expect(
      await env.DB.prepare(
        `SELECT status, refunded_cents, refund_status FROM w7_billing_invoices WHERE dodo_payment_id = 'pay_v12_ooo_1'`,
      ).first(),
    ).toEqual({ status: "refunded", refunded_cents: 880, refund_status: "succeeded" });
    expect(
      await env.DB.prepare(
        `SELECT status FROM w7_billing_invoices WHERE dodo_payment_id = 'pay_v12_second_2'`,
      ).first(),
    ).toEqual({ status: "paid" });

    // (8) subscription.cancelled: future period_end & !immediate -> cancel_at_period_end = 1; immediate -> canceled/revoked
    const { org: cancelOrg } = await createStudio("V12 Cancel Webhook Org");
    const cancelSubId = "sub_v12_cancel_wh";
    await sendWebhook(testEnv, {
      type: "subscription.active",
      timestamp: nextAt(),
      data: {
        subscription_id: cancelSubId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        next_billing_date: new Date(Date.now() + 20 * 86_400_000).toISOString(),
        metadata: { org_id: cancelOrg.id },
      },
    });
    const cancelEop = await sendWebhook(testEnv, {
      type: "subscription.cancelled",
      timestamp: nextAt(),
      data: {
        subscription_id: cancelSubId,
        current_period_end: new Date(Date.now() + 20 * 86_400_000).toISOString(),
        metadata: { org_id: cancelOrg.id },
      },
    });
    expect(cancelEop.status).toBe(200);
    expect(
      await env.DB.prepare(
        `SELECT status, entitlement_status, cancel_at_period_end FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(cancelSubId)
        .first(),
    ).toEqual({ status: "active", entitlement_status: "active", cancel_at_period_end: 1 });

    const cancelNow = await sendWebhook(testEnv, {
      type: "subscription.cancelled",
      timestamp: nextAt(),
      data: {
        subscription_id: cancelSubId,
        immediate: true,
        metadata: { org_id: cancelOrg.id },
      },
    });
    expect(cancelNow.status).toBe(200);
    expect(
      await env.DB.prepare(
        `SELECT status, entitlement_status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(cancelSubId)
        .first(),
    ).toEqual({ status: "canceled", entitlement_status: "revoked" });

    // (9) subscription.expired -> canceled + revoked
    const expired = await sendWebhook(testEnv, {
      type: "subscription.expired",
      timestamp: nextAt(),
      data: { subscription_id: "sub_v12_trial_1", metadata: { org_id: trialOrg.id } },
    });
    expect(expired.status).toBe(200);
    expect(
      await env.DB.prepare(
        `SELECT status, entitlement_status FROM billing_subscriptions WHERE dodo_subscription_id = 'sub_v12_trial_1'`,
      ).first(),
    ).toEqual({ status: "canceled", entitlement_status: "revoked" });

    // (15) dispute.opened -> dispute.won -> dispute.opened -> dispute.lost (revokes entitlements + writes audit log)
    const { org: dispOrg } = await createStudio("V12 Dispute Org");
    const dispSub = "sub_v12_disp_1";
    await sendWebhook(testEnv, {
      type: "subscription.active",
      timestamp: nextAt(),
      data: {
        subscription_id: dispSub,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        metadata: { org_id: dispOrg.id },
      },
    });
    await sendWebhook(testEnv, {
      type: "payment.succeeded",
      timestamp: nextAt(),
      data: {
        subscription_id: dispSub,
        payment_id: "pay_v12_disp_1",
        total_amount: 800,
        metadata: { org_id: dispOrg.id },
      },
    });
    await sendWebhook(testEnv, {
      type: "dispute.opened",
      timestamp: nextAt(),
      data: { payment_id: "pay_v12_disp_1", subscription_id: dispSub },
    });
    expect(
      await env.DB.prepare(
        `SELECT status, dispute_status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(dispSub)
        .first(),
    ).toEqual({ status: "disputed", dispute_status: "opened" });

    await sendWebhook(testEnv, {
      type: "dispute.won",
      timestamp: nextAt(),
      data: { payment_id: "pay_v12_disp_1", subscription_id: dispSub },
    });
    expect(
      await env.DB.prepare(
        `SELECT status, dispute_status, entitlement_status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(dispSub)
        .first(),
    ).toEqual({ status: "active", dispute_status: "won", entitlement_status: "active" });

    await sendWebhook(testEnv, {
      type: "dispute.lost",
      timestamp: nextAt(),
      data: { payment_id: "pay_v12_disp_1", subscription_id: dispSub },
    });
    expect(
      await env.DB.prepare(
        `SELECT status, dispute_status, entitlement_status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(dispSub)
        .first(),
    ).toEqual({ status: "canceled", dispute_status: "lost", entitlement_status: "revoked" });

    const dispAudit = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM org_immutable_audit_logs WHERE org_id = ? AND action = 'dispute.lost'`,
    )
      .bind(dispOrg.id)
      .first<{ n: number }>();
    expect(Number(dispAudit?.n ?? 0)).toBe(1);

    // GET /orgs/:orgId/billing/invoices exposes normalized tax/receipt/refund/dispute fields
    const invList = await apiReq(testEnv, "GET", `/orgs/${org.id}/billing/invoices`, bearer);
    expect(invList.status).toBe(200);
    const invoices = invList.body.invoices as Array<Record<string, unknown>>;
    const oooInv = invoices.find((i) => i.dodo_payment_id === "pay_v12_ooo_1");
    expect(oooInv).toMatchObject({
      total_cents: 880,
      tax_cents: 80,
      subtotal_cents: 800,
      currency: "USD",
      refund_status: "succeeded",
      receipt_url: "https://test.dodopayments.com/receipts/pay_v12_ooo_1",
      invoice_pdf_url: "https://test.dodopayments.com/invoices/dinv_v12_ooo_1.pdf",
    });
  });

  it("T016 lifecycle: change-plan (202 pending_webhook), downgrade-to-free, seats 409 SEATS_IN_USE, cancel+reactivate, refund partial-failure, retry helper, and portal", async () => {
    const { store, org } = await createStudio("V12 Lifecycle Org");
    const bearer = await issueBearer(org.id, org.createdByUserId);
    const billingUser = await store.createHumanUser({ displayName: "Billing Ops" });
    const memberUser = await store.createHumanUser({ displayName: "Team Member" });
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
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO w7_org_role_bindings (id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at)
         VALUES (?, ?, ?, 'billing', '[]', ?, 'active', ?, ?)`,
      ).bind(
        `rb_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        billingUser.id,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO organization_human_invites (id, org_id, email_hash, role, invited_by_user_id, token_hash, status, expires_at, created_at)
         VALUES (?, ?, 'hash_inv_1', 'member', ?, ?, 'pending', ?, ?)`,
      ).bind(
        `invt_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        org.createdByUserId,
        `tok_${crypto.randomUUID().replaceAll("-", "")}`,
        new Date(Date.now() + 7 * 86_400_000).toISOString(),
        nowIso,
      ),
    ]);
    const billingBearer = await issueBearer(org.id, billingUser.id);
    const { testEnv, queue } = makeEnv();

    // Portal returns 400 when no dodo_customer_id
    const noCusPortal = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/portal`, bearer);
    expect(noCusPortal.status).toBe(400);

    // Seed active Pro monthly subscription + payment
    const subId = "sub_v12_life_001";
    const relaxedCus = "cus_life-portal_12345";
    const futureEnd = new Date(Date.now() + 25 * 86_400_000).toISOString();
    await sendWebhook(testEnv, {
      type: "subscription.active",
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        next_billing_date: futureEnd,
        customer: { customer_id: relaxedCus },
        metadata: { org_id: org.id },
      },
    });
    await sendWebhook(testEnv, {
      type: "payment.succeeded",
      data: {
        subscription_id: subId,
        payment_id: "pay_v12_life_1",
        total_amount: 800,
        metadata: { org_id: org.id },
      },
    });

    const dodoLog: Array<{
      url: string;
      method: string;
      idemKey: string | null;
      body: Record<string, unknown> | null;
    }> = [];
    let failCancelPatch = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      dodoLog.push({ url, method, idemKey: headers.get("idempotency-key"), body });

      if (url.endsWith("/customer-portal/session")) {
        return Response.json({ link: "https://test.dodopayments.com/portal/sess_1" });
      }
      if (url.endsWith("/change-plan")) {
        // Dodo omits subscription_id and returns 202 empty body
        return new Response(null, { status: 202 });
      }
      if (url.endsWith("/refunds")) {
        return Response.json({ refund_id: "ref_v12_life_1" });
      }
      if (method === "PATCH") {
        if (failCancelPatch) {
          return Response.json({ error: "downstream error" }, { status: 500 });
        }
        return Response.json({ ok: true });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    });

    // Portal allowed for billing role with relaxed cus_ ID
    const portalRes = await apiReq(
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/portal`,
      billingBearer,
    );
    expect(portalRes.status).toBe(200);
    expect(portalRes.body).toMatchObject({ url: "https://test.dodopayments.com/portal/sess_1" });

    // change-plan upgrade Pro -> Team (5 seats) accepts 202 empty body, returns pending_webhook
    const chg = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/change-plan`, bearer, {
      plan: "team",
      interval: "monthly",
      seats: 5,
    });
    expect(chg.status).toBe(202);
    expect(chg.body).toMatchObject({
      status: "pending_webhook",
      proration_billing_mode: "prorated_immediately",
      dodo_subscription_id: subId,
    });
    const pendingRow = await env.DB.prepare(
      `SELECT pending_plan_change_json FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(subId)
      .first<{ pending_plan_change_json: string | null }>();
    expect(pendingRow?.pending_plan_change_json).toContain('"team"');

    // Simulate webhook completing plan change to Team 5 seats
    await sendWebhook(testEnv, {
      type: "subscription.plan_changed",
      timestamp: new Date(Date.now() + 2000).toISOString(),
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_TEAM_MONTHLY,
        quantity: 5,
        next_billing_date: futureEnd,
        metadata: { org_id: org.id },
      },
    });

    // Seats: 3 active members (owner + billing + member) + 1 pending invite = 4 in use
    const seatsBlocked = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/seats`, bearer, {
      seats: 3,
    });
    expect(seatsBlocked.status).toBe(409);
    expect(seatsBlocked.body).toMatchObject({
      active_members: 3,
      pending_invites: 1,
      min_seats: 2,
      error: { code: "SEATS_IN_USE" },
    });

    const seatsDown = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/seats`, bearer, {
      seats: 4,
    });
    expect(seatsDown.status).toBe(202);
    expect(seatsDown.body.effective_at).toBe("next_billing_date");

    const seatsUp = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/seats`, bearer, {
      seats: 6,
    });
    expect(seatsUp.status).toBe(202);
    expect(seatsUp.body.effective_at).toBe("immediately");

    // Downgrade to free schedules cancel_at_period_end (keeps active entitlements!)
    const downFree = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/change-plan`, bearer, {
      plan: "free",
    });
    expect(downFree.status).toBe(200);
    expect(downFree.body.cancel_at_period_end).toBe(true);
    expect(
      await env.DB.prepare(
        `SELECT status, entitlement_status, cancel_at_period_end FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(subId)
        .first(),
    ).toEqual({ status: "active", entitlement_status: "active", cancel_at_period_end: 1 });

    // Reactivate clears cancel_at_period_end
    const react = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/reactivate`, bearer);
    expect(react.status).toBe(200);
    expect(react.body.cancel_at_period_end).toBe(false);

    // Cancel defaults to cancel_at_period_end: true
    const cancelDef = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/cancel`, bearer, {});
    expect(cancelDef.status).toBe(200);
    expect(cancelDef.body).toMatchObject({ cancel_at_period_end: true, status: "active" });

    // Refund is owner-only (billing role -> 403)
    const nonOwnerRefund = await apiReq(
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/refund`,
      billingBearer,
      {},
    );
    expect(nonOwnerRefund.status).toBe(403);

    // Refund 14d partial failure: POST /refunds succeeds, PATCH cancel returns 500 ->
    // status MUST be 'refunded' (NOT 'active'), entitlement revoked, dodo_cancel_pending = 1, retry enqueued!
    failCancelPatch = true;
    const refundRes = await apiReq(
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/refund`,
      bearer,
      {},
      { "idempotency-key": `refund:${org.id}:pay_v12_life_1` },
    );
    expect(refundRes.status).toBe(200);
    expect(refundRes.body).toMatchObject({
      refunded: true,
      status: "refunded",
      dodo_cancel_pending: true,
    });
    const refundCall = dodoLog.find((c) => c.url.endsWith("/refunds"));
    expect(refundCall?.idemKey).toBe(`refund:${org.id}:pay_v12_life_1`);

    const subAfterPartial = await env.DB.prepare(
      `SELECT status, entitlement_status, refund_status, dodo_cancel_pending FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(subId)
      .first();
    expect(subAfterPartial).toEqual({
      status: "refunded",
      entitlement_status: "revoked",
      refund_status: "succeeded",
      dodo_cancel_pending: 1,
    });
    expect(queue.messages).toContainEqual({
      kind: "v12_dodo_cancel_retry",
      org_id: org.id,
      dodo_subscription_id: subId,
    });

    // cancelDodoSubscriptionForRetry clears dodo_cancel_pending once Dodo recovers
    failCancelPatch = false;
    const retryRes = await cancelDodoSubscriptionForRetry(testEnv, org.id, subId);
    expect(retryRes.ok).toBe(true);
    const subAfterRetry = await env.DB.prepare(
      `SELECT dodo_cancel_pending, status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(subId)
      .first();
    expect(subAfterRetry).toEqual({ dodo_cancel_pending: 0, status: "refunded" });
  });

  it("T016 executeOrgDeletion cancels Dodo sub on 200; on Dodo 500 aborts deletion and marks deletion_retry_pending", async () => {
    const { org: failOrg } = await createStudio("V12 Delete Fail Org");
    const { org: okOrg } = await createStudio("V12 Delete Ok Org");
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const pastIso = new Date(nowMs - 60_000).toISOString();

    for (const [targetOrg, subId] of [
      [failOrg, "sub_v12_del_fail"],
      [okOrg, "sub_v12_del_ok"],
    ] as const) {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO org_privacy_policies
             (org_id, message_retention_days, audit_retention_days, deletion_requested_at, deletion_scheduled_for, requested_by_user_id, updated_at)
           VALUES (?, 90, 365, ?, ?, ?, ?)`,
        ).bind(targetOrg.id, pastIso, pastIso, targetOrg.createdByUserId, nowIso),
        env.DB.prepare(
          `INSERT INTO billing_subscriptions
             (dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
              status, plan_tier, billing_interval, seats, seat_quantity, created_at, updated_at)
           VALUES (?, ?, ?, 'pro_monthly', 'active', 'active', 'active', 'pro', 'monthly', 1, 1, ?, ?)`,
        ).bind(subId, targetOrg.createdByUserId, targetOrg.id, nowIso, nowIso),
      ]);
    }

    const cancelHeaders: Record<string, string | null> = {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      cancelHeaders[url] = new Headers(init?.headers).get("idempotency-key");
      if (url.includes("sub_v12_del_fail")) {
        return Response.json({ error: "boom" }, { status: 500 });
      }
      return Response.json({ status: "cancelled" }, { status: 200 });
    });

    const { testEnv: failEnv, queue: failQueue } = makeEnv();
    const failedDel = await executeOrgDeletion(env.DB, failOrg.id, nowMs, failEnv);
    expect(failedDel.ok).toBe(false);
    if (!failedDel.ok) {
      expect(failedDel.status).toBe(503);
      expect(failedDel.code).toBe("DODO_CANCEL_FAILED");
    }
    expect(
      await env.DB.prepare(`SELECT status, name, deletion_status FROM organizations WHERE id = ?`)
        .bind(failOrg.id)
        .first(),
    ).toEqual({
      status: "active",
      name: "V12 Delete Fail Org",
      deletion_status: "deletion_retry_pending",
    });
    expect(
      await env.DB.prepare(
        `SELECT dodo_cancel_pending FROM billing_subscriptions WHERE dodo_subscription_id = 'sub_v12_del_fail'`,
      ).first(),
    ).toEqual({ dodo_cancel_pending: 1 });
    expect(failQueue.messages).toContainEqual({
      kind: "v12_dodo_cancel_retry",
      org_id: failOrg.id,
      dodo_subscription_id: "sub_v12_del_fail",
    });
    expect(cancelHeaders["https://test.dodopayments.com/subscriptions/sub_v12_del_fail"]).toBe(
      `org-delete-cancel:${failOrg.id}:sub_v12_del_fail`,
    );

    const { testEnv: okEnv } = makeEnv();
    const okDel = await executeOrgDeletion(env.DB, okOrg.id, nowMs, okEnv);
    expect(okDel.ok).toBe(true);
    expect(
      await env.DB.prepare(`SELECT status, name, deletion_status FROM organizations WHERE id = ?`)
        .bind(okOrg.id)
        .first(),
    ).toEqual({ status: "suspended", name: "[deleted]", deletion_status: "deleted" });
    expect(cancelHeaders["https://test.dodopayments.com/subscriptions/sub_v12_del_ok"]).toBe(
      `org-delete-cancel:${okOrg.id}:sub_v12_del_ok`,
    );
  });
});
