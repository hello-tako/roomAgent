import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerBillingRoutes } from "../src/billing-route";
import {
  WEBHOOK_LAG_MS,
  getLatestOrgCustomerId,
  isRowCurrentlyEntitled,
  isSyntheticSubId,
  normalizeRowSeats,
  type BillingEnv,
  type BillingSubscriptionRow,
} from "../src/billing-service";
import { resolveEntitlement } from "../src/entitlements";
import { evaluateCloudWorktreeEntitlement } from "../src/v9-starter-agent";
import { executeOrgDeletion } from "../src/w1-privacy";
import { registerW7MeteringBillingRoutes } from "../src/w7-metering-billing";
import { createStudio, organizationStub } from "./helpers";

const RAW_WH_BYTES = new Uint8Array(32).map((_, i) => (i * 19 + 11) % 256);
const TEST_WH_KEY = ["whsec", btoa(String.fromCharCode(...RAW_WH_BYTES))].join("_");
const TEST_API_KEY_VALUE = ["dodo", "test", "gatee.local"].join("_");
const WEB_ORIGIN = "https://console.example.test";

const TEST_PRODUCTS = {
  DODO_PRODUCT_PRO_MONTHLY: "pdt_gateEProMonthly1",
  DODO_PRODUCT_PRO_YEARLY: "pdt_gateEProYearly01",
  DODO_PRODUCT_TEAM_MONTHLY: "pdt_gateETeamMonthly",
  DODO_PRODUCT_TEAM_YEARLY: "pdt_gateETeamYearly1",
};

type QueueCapture = { messages: Array<Record<string, unknown>>; queue: Queue };

function createQueueCapture(): QueueCapture {
  const messages: Array<Record<string, unknown>> = [];
  const queue = {
    async send(body: unknown) {
      messages.push(body as Record<string, unknown>);
    },
    async sendBatch(items: Iterable<{ body: unknown }>) {
      for (const item of items) messages.push(item.body as Record<string, unknown>);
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
    ENV: "test",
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

let seq = 0;
function uid(prefix: string): string {
  return `${prefix}_${++seq}_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
}

async function sendWebhook(
  testEnv: BillingEnv,
  payload: Record<string, unknown>,
  opts: { id?: string; path?: "/billing/webhook" | "/billing/v2/webhook"; ts?: number } = {},
) {
  const id = opts.id ?? uid("evt_ge");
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
    headers["Idempotency-Key"] = `test-gate-e-${crypto.randomUUID()}`;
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

async function insertSub(opts: {
  id: string;
  orgId: string;
  userId: string;
  planCode?: string;
  planTier?: string;
  status: string;
  providerStatus?: string;
  entitlementStatus: "active" | "grace" | "revoked";
  seats?: number;
  customerId?: string | null;
  firstPaidAt?: string | null;
  trialEndsAt?: string | null;
  currentPeriodEnd?: string | null;
  graceUntil?: string | null;
  lastEventAt?: string | null;
  refundStatus?: string;
  disputeStatus?: string;
}) {
  const nowIso = new Date().toISOString();
  const seats = opts.seats ?? (opts.planTier === "team" ? 2 : 1);
  await env.DB.prepare(
    `INSERT INTO billing_subscriptions (
       dodo_subscription_id, user_id, org_id, plan_code, plan_tier, billing_interval,
       provider_status, entitlement_status, status, seats, seat_quantity,
       dodo_customer_id, first_paid_at, trial_ends_at, current_period_end,
       grace_until, last_event_at, refund_status, dispute_status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'monthly', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      opts.id,
      opts.userId,
      opts.orgId,
      opts.planCode ?? (opts.planTier === "team" ? "team_monthly" : "pro_monthly"),
      opts.planTier ?? "pro",
      opts.providerStatus ?? opts.status,
      opts.entitlementStatus,
      opts.status,
      seats,
      seats,
      opts.customerId ?? null,
      opts.firstPaidAt ?? null,
      opts.trialEndsAt ?? null,
      opts.currentPeriodEnd ?? new Date(Date.now() + 30 * 86_400_000).toISOString(),
      opts.graceUntil ?? null,
      opts.lastEventAt ?? null,
      opts.refundStatus ?? "none",
      opts.disputeStatus ?? "none",
      nowIso,
      nowIso,
    )
    .run();
}

describe("v12 M1 Gate E billing regressions", () => {
  it("BE-C2: payment.failed only moves ever-paid/active/trialing/past_due subs to past_due and stamps last_event_at", async () => {
    const { testEnv, queue } = makeEnv();
    const t0 = new Date(Date.now() - 60_000).toISOString();
    const t1 = new Date().toISOString();

    for (const [status, ent] of [
      ["free", "revoked"],
      ["pending", "revoked"],
      ["canceled", "revoked"],
      ["refunded", "revoked"],
      ["disputed", "active"],
    ] as const) {
      const { org } = await createStudio(`GateE C2 ${status}`);
      await addVerifiedEmail(org.createdByUserId, `c2-${status}-${uid("u")}@example.test`);
      const subId = uid("sub_gec2");
      await insertSub({
        id: subId,
        orgId: org.id,
        userId: org.createdByUserId,
        status,
        entitlementStatus: ent,
        firstPaidAt: status === "canceled" || status === "refunded" ? t0 : null,
        lastEventAt: t0,
        disputeStatus: status === "disputed" ? "opened" : "none",
      });
      const res = await sendWebhook(testEnv, {
        type: "payment.failed",
        timestamp: t1,
        data: {
          subscription_id: subId,
          payment_id: uid("pay_c2"),
          total_amount: 800,
          metadata: { org_id: org.id },
        },
      });
      expect(res.status).toBe(200);
      const row = await env.DB.prepare(
        `SELECT status, entitlement_status, grace_until, last_event_at FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(subId)
        .first();
      expect(row).toEqual({
        status,
        entitlement_status: ent,
        grace_until: null,
        last_event_at: t0,
      });
    }
    expect(queue.messages.filter((m) => m.template_code === "payment_failed_dunning")).toHaveLength(
      0,
    );

    const { org: activeOrg } = await createStudio("GateE C2 active");
    await addVerifiedEmail(activeOrg.createdByUserId, `c2-active-${uid("u")}@example.test`);
    const activeSub = uid("sub_gec2a");
    await insertSub({
      id: activeSub,
      orgId: activeOrg.id,
      userId: activeOrg.createdByUserId,
      status: "active",
      entitlementStatus: "active",
      firstPaidAt: t0,
      lastEventAt: t0,
    });
    const okRes = await sendWebhook(testEnv, {
      type: "payment.failed",
      timestamp: t1,
      data: {
        subscription_id: activeSub,
        payment_id: uid("pay_c2a"),
        total_amount: 800,
        metadata: { org_id: activeOrg.id },
      },
    });
    expect(okRes.status).toBe(200);
    const activeRow = await env.DB.prepare(
      `SELECT status, entitlement_status, grace_until, last_event_at FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(activeSub)
      .first<{
        status: string;
        entitlement_status: string;
        grace_until: string | null;
        last_event_at: string;
      }>();
    expect(activeRow?.status).toBe("past_due");
    expect(activeRow?.entitlement_status).toBe("grace");
    expect(activeRow?.grace_until).toBeTruthy();
    expect(activeRow?.last_event_at).toBe(t1);
  });

  it("BE-H1: getLatestOrgCustomerId and portal never fall back to another org via billing_customers", async () => {
    const { testEnv } = makeEnv();
    const { store, org: orgA } = await createStudio("GateE H1 OrgA");
    const orgB = await store.createOrganization({
      name: "GateE H1 OrgB",
      createdByUserId: orgA.createdByUserId,
    });
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT OR REPLACE INTO billing_customers (user_id, dodo_customer_id, created_at, updated_at)
       VALUES (?, 'cus_gatee_orga_001', ?, ?)`,
    )
      .bind(orgA.createdByUserId, nowIso, nowIso)
      .run();
    await insertSub({
      id: uid("sub_geh1"),
      orgId: orgA.id,
      userId: orgA.createdByUserId,
      status: "active",
      entitlementStatus: "active",
      customerId: "cus_gatee_orga_001",
    });

    expect(await getLatestOrgCustomerId(env.DB, orgA.id)).toBe("cus_gatee_orga_001");
    expect(await getLatestOrgCustomerId(env.DB, orgB.id)).toBeNull();

    const bearerB = await issueBearer(orgB.id, orgA.createdByUserId);
    const summaryB = await apiReq(testEnv, "GET", `/orgs/${orgB.id}/billing`, bearerB);
    expect(summaryB.status).toBe(200);
    expect(summaryB.body.portal_available).toBe(false);

    const portalB = await apiReq(testEnv, "POST", `/orgs/${orgB.id}/billing/portal`, bearerB, {});
    expect(portalB.status).toBe(400);
    expect(portalB.body).toMatchObject({ error: { code: "NO_BILLING_CUSTOMER" } });
  });

  it("BE-H3: equal-timestamp tie-breaker allows pending -> active/trialing and past_due -> active, rejects active -> pending and canceled -> active", async () => {
    const { testEnv } = makeEnv();
    const sameTs = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();

    const { org } = await createStudio("GateE H3");
    const sub1 = uid("sub_geh3_1");
    const created = await sendWebhook(testEnv, {
      type: "subscription.created",
      timestamp: sameTs,
      data: {
        subscription_id: sub1,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        metadata: { org_id: org.id },
      },
    });
    expect(created.body.status).toBe("pending");

    const activated = await sendWebhook(testEnv, {
      type: "subscription.active",
      timestamp: sameTs,
      data: {
        subscription_id: sub1,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        status: "active",
        metadata: { org_id: org.id },
      },
    });
    expect(activated.body.stale).toBeUndefined();
    expect(activated.body.status).toBe("active");

    const lateCreated = await sendWebhook(testEnv, {
      type: "subscription.created",
      timestamp: sameTs,
      data: {
        subscription_id: sub1,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        metadata: { org_id: org.id },
      },
    });
    expect(lateCreated.body.stale).toBe(true);

    // on_hold -> active recovery on equal timestamp
    await sendWebhook(testEnv, {
      type: "subscription.on_hold",
      timestamp: sameTs,
      data: { subscription_id: sub1, metadata: { org_id: org.id } },
    });
    const recovered = await sendWebhook(testEnv, {
      type: "subscription.active",
      timestamp: sameTs,
      data: {
        subscription_id: sub1,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        status: "active",
        metadata: { org_id: org.id },
      },
    });
    expect(recovered.body.stale).toBeUndefined();
    expect(recovered.body.status).toBe("active");

    // immediate cancel -> active on equal timestamp stays canceled
    await sendWebhook(testEnv, {
      type: "subscription.cancelled",
      timestamp: sameTs,
      data: { subscription_id: sub1, immediate: true, metadata: { org_id: org.id } },
    });
    const revive = await sendWebhook(testEnv, {
      type: "subscription.active",
      timestamp: sameTs,
      data: {
        subscription_id: sub1,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        status: "active",
        metadata: { org_id: org.id },
      },
    });
    expect(revive.body.stale).toBe(true);
    const row = await env.DB.prepare(
      `SELECT status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(sub1)
      .first<{ status: string }>();
    expect(row?.status).toBe("canceled");
  });

  it("BE-H4: rejects stale payment transitions, shields paid invoices from downgrade, and keeps trialing on $0 invoice", async () => {
    const { testEnv, queue } = makeEnv();
    const { org } = await createStudio("GateE H4");
    await addVerifiedEmail(org.createdByUserId, `h4-${uid("u")}@example.test`);
    const subId = uid("sub_geh4");
    const t1 = new Date(Date.now() - 120_000).toISOString();
    const t2 = new Date(Date.now() - 60_000).toISOString();
    const t3 = new Date().toISOString();

    await insertSub({
      id: subId,
      orgId: org.id,
      userId: org.createdByUserId,
      status: "past_due",
      entitlementStatus: "grace",
      graceUntil: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      firstPaidAt: t1,
      lastEventAt: t2,
    });

    // Stale payment.succeeded (t1 < t2) must NOT flip past_due -> active
    const stalePay = await sendWebhook(testEnv, {
      type: "payment.succeeded",
      timestamp: t1,
      data: {
        subscription_id: subId,
        payment_id: "pay_geh4_stale_1",
        total_amount: 800,
        metadata: { org_id: org.id },
      },
    });
    expect(stalePay.status).toBe(200);
    expect(stalePay.body.stale).toBe(true);
    expect(
      await env.DB.prepare(
        `SELECT status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(subId)
        .first(),
    ).toEqual({ status: "past_due" });

    // Paid invoice is shielded from out-of-order processing/failed/cancelled
    for (const evType of ["payment.processing", "payment.failed", "payment.cancelled"] as const) {
      await sendWebhook(testEnv, {
        type: evType,
        timestamp: t3,
        data: {
          subscription_id: subId,
          payment_id: "pay_geh4_stale_1",
          total_amount: 800,
          metadata: { org_id: org.id },
        },
      });
    }
    expect(
      await env.DB.prepare(
        `SELECT status FROM w7_billing_invoices WHERE dodo_payment_id = 'pay_geh4_stale_1'`,
      ).first(),
    ).toEqual({ status: "paid" });

    // Recover at t3, then delayed payment.failed at t1 must NOT flip back or queue dunning
    await sendWebhook(testEnv, {
      type: "payment.succeeded",
      timestamp: t3,
      data: {
        subscription_id: subId,
        payment_id: uid("pay_geh4_rec"),
        total_amount: 800,
        metadata: { org_id: org.id },
      },
    });
    const dunningBefore = queue.messages.filter(
      (m) => m.template_code === "payment_failed_dunning",
    ).length;
    const staleFail = await sendWebhook(testEnv, {
      type: "payment.failed",
      timestamp: t1,
      data: {
        subscription_id: subId,
        payment_id: uid("pay_geh4_sf"),
        total_amount: 800,
        metadata: { org_id: org.id },
      },
    });
    expect(staleFail.body.stale).toBe(true);
    expect(
      await env.DB.prepare(
        `SELECT status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(subId)
        .first(),
    ).toEqual({ status: "active" });
    expect(queue.messages.filter((m) => m.template_code === "payment_failed_dunning").length).toBe(
      dunningBefore,
    );

    // $0 trial authorization keeps trialing and does NOT stamp first_paid_at
    const { org: trialOrg } = await createStudio("GateE H4 Trial0");
    const trialSub = uid("sub_geh4_t");
    await insertSub({
      id: trialSub,
      orgId: trialOrg.id,
      userId: trialOrg.createdByUserId,
      status: "trialing",
      entitlementStatus: "active",
      trialEndsAt: new Date(Date.now() + 14 * 86_400_000).toISOString(),
      firstPaidAt: null,
      lastEventAt: t1,
    });
    await sendWebhook(testEnv, {
      type: "payment.succeeded",
      timestamp: t2,
      data: {
        subscription_id: trialSub,
        payment_id: uid("pay_geh4_zero"),
        total_amount: 0,
        metadata: { org_id: trialOrg.id },
      },
    });
    expect(
      await env.DB.prepare(
        `SELECT status, first_paid_at FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(trialSub)
        .first(),
    ).toEqual({ status: "trialing", first_paid_at: null });
  });

  it("BE-H5: skips resolveAndVerifyOrgUser on lifecycle updates to existing bound subscription", async () => {
    const { testEnv } = makeEnv();
    const { org } = await createStudio("GateE H5");
    const { org: other } = await createStudio("GateE H5 Outsider");
    const subId = uid("sub_geh5");
    const t1 = new Date(Date.now() - 10_000).toISOString();
    const t2 = new Date().toISOString();

    // New sub with unauthorized user -> 422 ORG_OWNER_MISMATCH
    const rejectedNew = await sendWebhook(testEnv, {
      type: "subscription.active",
      timestamp: t1,
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        metadata: { org_id: org.id, user_id: other.createdByUserId },
      },
    });
    expect(rejectedNew.status).toBe(422);
    expect(rejectedNew.body).toMatchObject({ error: { code: "ORG_OWNER_MISMATCH" } });

    // Bind sub with valid owner, then simulate departed admin user_id on renewal
    await insertSub({
      id: subId,
      orgId: org.id,
      userId: org.createdByUserId,
      status: "active",
      entitlementStatus: "active",
      lastEventAt: t1,
    });
    const renewed = await sendWebhook(testEnv, {
      type: "subscription.renewed",
      timestamp: t2,
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        metadata: { org_id: org.id, user_id: other.createdByUserId },
      },
    });
    expect(renewed.status).toBe(200);
    expect(renewed.body.ok).toBe(true);
  });

  it("BE-H6 & BE-M1: executeOrgDeletion fails closed without API key and flags only real failing sub IDs", async () => {
    const nowMs = Date.now();
    const pastIso = new Date(nowMs - 60_000).toISOString();

    const { org: orgMissing } = await createStudio("GateE H6 Missing");
    const realSub1 = uid("sub_geh6_1");
    const adminTrial1 = `admin_trial:${orgMissing.id}`;
    await env.DB.prepare(
      `INSERT INTO org_privacy_policies (org_id, message_retention_days, audit_retention_days, deletion_requested_at, deletion_scheduled_for, requested_by_user_id, updated_at)
       VALUES (?, 90, 365, ?, ?, ?, ?)`,
    )
      .bind(orgMissing.id, pastIso, pastIso, orgMissing.createdByUserId, pastIso)
      .run();
    await insertSub({
      id: realSub1,
      orgId: orgMissing.id,
      userId: orgMissing.createdByUserId,
      status: "active",
      entitlementStatus: "active",
    });
    await insertSub({
      id: adminTrial1,
      orgId: orgMissing.id,
      userId: orgMissing.createdByUserId,
      status: "trialing",
      entitlementStatus: "active",
    });

    const { testEnv: missingKeyEnv } = makeEnv({
      ENV: "test",
      BILLING_ENABLED: "1",
      DODO_PAYMENTS_API_KEY: "   ",
    });
    const resMissing = await executeOrgDeletion(env.DB, orgMissing.id, nowMs, missingKeyEnv);
    expect(resMissing.ok).toBe(false);
    if (!resMissing.ok) {
      expect(resMissing.status).toBe(503);
      expect(resMissing.code).toBe("DODO_CANCEL_FAILED");
    }
    expect(
      await env.DB.prepare(
        `SELECT dodo_subscription_id, dodo_cancel_pending FROM billing_subscriptions WHERE org_id = ? ORDER BY dodo_subscription_id`,
      )
        .bind(orgMissing.id)
        .all(),
    ).toMatchObject({
      results: [
        { dodo_subscription_id: adminTrial1, dodo_cancel_pending: 0 },
        { dodo_subscription_id: realSub1, dodo_cancel_pending: 1 },
      ],
    });

    // HTTP 500 on one real sub only flags that real sub (never admin_override or already-canceled)
    const { org: orgHttpFail } = await createStudio("GateE M1 HttpFail");
    const realSubFail = uid("sub_gem1_fail");
    const adminOverride = `admin_override:${orgHttpFail.id}`;
    const canceledSub = uid("sub_gem1_can");
    await env.DB.prepare(
      `INSERT INTO org_privacy_policies (org_id, message_retention_days, audit_retention_days, deletion_requested_at, deletion_scheduled_for, requested_by_user_id, updated_at)
       VALUES (?, 90, 365, ?, ?, ?, ?)`,
    )
      .bind(orgHttpFail.id, pastIso, pastIso, orgHttpFail.createdByUserId, pastIso)
      .run();
    await insertSub({
      id: realSubFail,
      orgId: orgHttpFail.id,
      userId: orgHttpFail.createdByUserId,
      status: "active",
      entitlementStatus: "active",
    });
    await insertSub({
      id: adminOverride,
      orgId: orgHttpFail.id,
      userId: orgHttpFail.createdByUserId,
      status: "active",
      entitlementStatus: "active",
    });
    await insertSub({
      id: canceledSub,
      orgId: orgHttpFail.id,
      userId: orgHttpFail.createdByUserId,
      status: "canceled",
      entitlementStatus: "revoked",
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ error: "fail" }, { status: 500 }),
    );
    const { testEnv: keyEnv } = makeEnv();
    const resFail = await executeOrgDeletion(env.DB, orgHttpFail.id, nowMs, keyEnv);
    expect(resFail.ok).toBe(false);
    const pendingRows = await env.DB.prepare(
      `SELECT dodo_subscription_id FROM billing_subscriptions WHERE org_id = ? AND dodo_cancel_pending = 1`,
    )
      .bind(orgHttpFail.id)
      .all<{ dodo_subscription_id: string }>();
    expect(pendingRows.results.map((r) => r.dodo_subscription_id)).toEqual([realSubFail]);
  });

  it("BE-H7: synthetic admin_trial/admin_override subs do not block checkout and are superseded on real activation", async () => {
    expect(isSyntheticSubId("admin_trial:org_1")).toBe(true);
    expect(isSyntheticSubId("admin_override:org_1")).toBe(true);
    expect(isSyntheticSubId("legacy_v2:org_1")).toBe(true);
    expect(isSyntheticSubId("sub_local_1234")).toBe(true);
    expect(isSyntheticSubId("sub_real_12345")).toBe(false);

    const { testEnv } = makeEnv();
    const { org } = await createStudio("GateE H7");
    const bearer = await issueBearer(org.id, org.createdByUserId);
    const adminTrial = `admin_trial:${org.id}`;
    const adminOverride = `admin_override:${org.id}`;
    await insertSub({
      id: adminTrial,
      orgId: org.id,
      userId: org.createdByUserId,
      status: "trialing",
      entitlementStatus: "active",
    });
    await insertSub({
      id: adminOverride,
      orgId: org.id,
      userId: org.createdByUserId,
      status: "active",
      entitlementStatus: "active",
    });

    const calledUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      calledUrls.push(input instanceof Request ? input.url : String(input));
      return Response.json({
        session_id: "cks_geh7_1",
        checkout_url: "https://test.checkout.dodopayments.com/session/cks_geh7_1",
      });
    });

    const checkout = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/checkout`, bearer, {
      plan: "pro",
      interval: "monthly",
    });
    expect(checkout.status).toBe(200);
    expect(calledUrls[0]).toBe("https://test.dodopayments.com/checkouts");

    // Activating a real upstream sub succeeds (no 422 ORG_SUBSCRIPTION_MISMATCH) and supersedes both admin rows
    const realSub = uid("sub_geh7_real");
    const act = await sendWebhook(testEnv, {
      type: "subscription.active",
      timestamp: new Date().toISOString(),
      data: {
        subscription_id: realSub,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        status: "active",
        metadata: { org_id: org.id },
      },
    });
    expect(act.status).toBe(200);
    const adminRows = await env.DB.prepare(
      `SELECT dodo_subscription_id, status, provider_status, entitlement_status
       FROM billing_subscriptions
       WHERE dodo_subscription_id IN (?, ?)
       ORDER BY dodo_subscription_id`,
    )
      .bind(adminOverride, adminTrial)
      .all();
    expect(adminRows.results).toEqual([
      {
        dodo_subscription_id: adminOverride,
        status: "canceled",
        provider_status: "superseded",
        entitlement_status: "revoked",
      },
      {
        dodo_subscription_id: adminTrial,
        status: "canceled",
        provider_status: "superseded",
        entitlement_status: "revoked",
      },
    ]);
  });

  it("BE-H8 & BE-M14: emits formatted email vars, billing_url, and persists ISO-4217 currencies", async () => {
    const { testEnv, queue } = makeEnv();
    const { org } = await createStudio("GateE H8");
    await addVerifiedEmail(org.createdByUserId, `h8-${uid("u")}@example.test`);
    const subId = uid("sub_geh8");
    const t1 = "2026-12-17T10:00:00.000Z";
    const t2 = "2026-12-17T11:00:00.000Z";
    await insertSub({
      id: subId,
      orgId: org.id,
      userId: org.createdByUserId,
      planTier: "pro",
      status: "active",
      entitlementStatus: "active",
      lastEventAt: t1,
    });

    const eurPay = uid("pay_geh8_eur");
    const okRes = await sendWebhook(testEnv, {
      type: "payment.succeeded",
      timestamp: t1,
      data: {
        subscription_id: subId,
        payment_id: eurPay,
        total_amount: 1250,
        tax: 250,
        subtotal: 1000,
        currency: "eur",
        receipt_url: "https://test.dodopayments.com/receipts/eur1",
        metadata: { org_id: org.id },
      },
    });
    expect(okRes.status).toBe(200);
    expect(
      await env.DB.prepare(`SELECT currency FROM w7_billing_invoices WHERE dodo_payment_id = ?`)
        .bind(eurPay)
        .first(),
    ).toEqual({ currency: "EUR" });

    const receiptMsg = queue.messages.find(
      (m) =>
        m.template_code === "invoice_receipt" &&
        (m.vars as Record<string, unknown>)?.payment_id === eurPay,
    );
    expect(receiptMsg?.vars).toMatchObject({
      total_cents: 1250,
      tax_cents: 250,
      subtotal_cents: 1000,
      currency: "EUR",
      amount_display: "€12.50",
      tax_display: "€2.50",
      subtotal_display: "€10.00",
      invoice_date: "2026-12-17",
      plan_name: "Pro",
      receipt_url: "https://test.dodopayments.com/receipts/eur1",
    });

    // Invalid currency defaults to USD
    const badCurrPay = uid("pay_geh8_bad");
    await sendWebhook(testEnv, {
      type: "payment.succeeded",
      timestamp: t1,
      data: {
        subscription_id: subId,
        payment_id: badCurrPay,
        total_amount: 800,
        currency: "EURO",
        metadata: { org_id: org.id },
      },
    });
    expect(
      await env.DB.prepare(`SELECT currency FROM w7_billing_invoices WHERE dodo_payment_id = ?`)
        .bind(badCurrPay)
        .first(),
    ).toEqual({ currency: "USD" });

    // payment.failed emits attempt + billing_url
    await sendWebhook(testEnv, {
      type: "payment.failed",
      timestamp: t2,
      data: {
        subscription_id: subId,
        payment_id: uid("pay_geh8_f"),
        total_amount: 800,
        currency: "USD",
        metadata: { org_id: org.id },
      },
    });
    const dunningMsg = queue.messages.find((m) => m.template_code === "payment_failed_dunning");
    expect(dunningMsg?.vars).toMatchObject({
      attempt: 1,
      dunning_attempt: 1,
      billing_url: `${WEB_ORIGIN}/app/billing`,
    });
    expect((dunningMsg?.vars as Record<string, unknown>)?.grace_until).toBeTruthy();
  });

  it("BE-H14: accumulates partial refunds, only revokes on full refund, removes latest-sub fallback, guards refund.failed, and allows retry after failed", async () => {
    const { testEnv } = makeEnv();
    const { org } = await createStudio("GateE H14");
    const subId = uid("sub_geh14");
    const payId = uid("pay_geh14");
    const nowIso = new Date().toISOString();
    await insertSub({
      id: subId,
      orgId: org.id,
      userId: org.createdByUserId,
      status: "active",
      entitlementStatus: "active",
      firstPaidAt: nowIso,
      lastEventAt: nowIso,
    });
    await sendWebhook(testEnv, {
      type: "payment.succeeded",
      timestamp: nowIso,
      data: {
        subscription_id: subId,
        payment_id: payId,
        total_amount: 800,
        metadata: { org_id: org.id },
      },
    });

    // Two partial refunds of 300 accumulate to 600 (NOT Math.max=300) and keep subscription active
    await sendWebhook(testEnv, {
      type: "refund.succeeded",
      timestamp: nowIso,
      data: { payment_id: payId, amount: 300, subscription_id: subId },
    });
    await sendWebhook(testEnv, {
      type: "refund.succeeded",
      timestamp: nowIso,
      data: { payment_id: payId, amount: 300, subscription_id: subId },
    });
    expect(
      await env.DB.prepare(
        `SELECT status, refunded_cents FROM w7_billing_invoices WHERE dodo_payment_id = ?`,
      )
        .bind(payId)
        .first(),
    ).toEqual({ status: "partially_refunded", refunded_cents: 600 });
    expect(
      await env.DB.prepare(
        `SELECT status, entitlement_status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(subId)
        .first(),
    ).toEqual({ status: "active", entitlement_status: "active" });

    // Full refund WITHOUT subscription_id does NOT touch billing_subscriptions (no LIMIT 1 fallback)
    await sendWebhook(testEnv, {
      type: "refund.succeeded",
      timestamp: nowIso,
      data: { payment_id: payId, amount: 200 },
    });
    expect(
      await env.DB.prepare(
        `SELECT status, refunded_cents, refund_status FROM w7_billing_invoices WHERE dodo_payment_id = ?`,
      )
        .bind(payId)
        .first(),
    ).toEqual({ status: "refunded", refunded_cents: 800, refund_status: "succeeded" });
    expect(
      await env.DB.prepare(
        `SELECT status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(subId)
        .first(),
    ).toEqual({ status: "active" });

    // refund.failed does NOT overwrite refund_status = 'succeeded'
    await env.DB.prepare(
      `UPDATE billing_subscriptions SET refund_status = 'succeeded' WHERE dodo_subscription_id = ?`,
    )
      .bind(subId)
      .run();
    await sendWebhook(testEnv, {
      type: "refund.failed",
      timestamp: nowIso,
      data: { payment_id: payId, subscription_id: subId },
    });
    expect(
      await env.DB.prepare(
        `SELECT refund_status FROM w7_billing_invoices WHERE dodo_payment_id = ?`,
      )
        .bind(payId)
        .first(),
    ).toEqual({ refund_status: "succeeded" });
    expect(
      await env.DB.prepare(
        `SELECT refund_status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(subId)
        .first(),
    ).toEqual({ refund_status: "succeeded" });

    // POST /billing/refund allows retrying when refund_status = 'failed'
    const { org: retryOrg } = await createStudio("GateE H14 Retry");
    const retryBearer = await issueBearer(retryOrg.id, retryOrg.createdByUserId);
    const retrySub = uid("sub_geh14_r");
    const retryPay = uid("pay_geh14_r");
    await insertSub({
      id: retrySub,
      orgId: retryOrg.id,
      userId: retryOrg.createdByUserId,
      status: "active",
      entitlementStatus: "active",
      firstPaidAt: nowIso,
      refundStatus: "failed",
    });
    await env.DB.prepare(
      `INSERT INTO w7_billing_invoices (
         id, org_id, dodo_invoice_id, dodo_payment_id, plan_code, billing_interval, seat_quantity,
         amount_cents, subtotal_cents, tax_cents, total_cents, currency, status, reason,
         refunded_cents, refund_status, dispute_status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'pro', 'monthly', 1, 800, 800, 0, 800, 'USD', 'paid', 'payment_succeeded', 0, 'failed', 'none', ?, ?)`,
    )
      .bind(uid("inv_r"), retryOrg.id, retryPay, retryPay, nowIso, nowIso)
      .run();

    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ refund_id: "ref_retry_1" }));
    const retryRes = await apiReq(
      testEnv,
      "POST",
      `/orgs/${retryOrg.id}/billing/refund`,
      retryBearer,
      {},
    );
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.refunded).toBe(true);

    // Still rejects pending/requested refund_status and 404 on unknown invoice
    const missingInv = await sendWebhook(testEnv, {
      type: "refund.succeeded",
      timestamp: nowIso,
      data: { payment_id: "pay_nonexistent_gatee_404", amount: 800 },
    });
    expect(missingInv.status).toBe(404);
  });

  it("BE-M3: dispute.opened keeps entitlement & blocks checkout/refund, dispute.lost/refunded block webhook resurrection, and refund sets dodo_cancel_pending inside initial batch", async () => {
    const { testEnv } = makeEnv();
    const { org } = await createStudio("GateE M3");
    const bearer = await issueBearer(org.id, org.createdByUserId);
    const subId = uid("sub_gem3");
    const payId = uid("pay_gem3");
    const t1 = new Date(Date.now() - 30_000).toISOString();
    const t2 = new Date(Date.now() - 10_000).toISOString();
    const t3 = new Date().toISOString();

    await sendWebhook(testEnv, {
      type: "subscription.active",
      timestamp: t1,
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        status: "active",
        next_billing_date: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        metadata: { org_id: org.id },
      },
    });
    await sendWebhook(testEnv, {
      type: "payment.succeeded",
      timestamp: t1,
      data: {
        subscription_id: subId,
        payment_id: payId,
        total_amount: 800,
        metadata: { org_id: org.id },
      },
    });
    await sendWebhook(testEnv, {
      type: "dispute.opened",
      timestamp: t2,
      data: { subscription_id: subId, payment_id: payId },
    });

    // Entitlement stays active while dispute is opened
    const entOpen = await resolveEntitlement(testEnv, org.id);
    expect(entOpen.tier).toBe("pro");
    expect(entOpen.status).toBe("active");

    // Second checkout blocked during open dispute
    const dupCheckout = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/checkout`, bearer, {
      plan: "pro",
      interval: "monthly",
    });
    expect(dupCheckout.status).toBe(409);
    expect(dupCheckout.body).toMatchObject({ error: { code: "USE_CHANGE_PLAN" } });

    // Refund blocked with 409 DISPUTE_ACTIVE
    const blockedRefund = await apiReq(
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/refund`,
      bearer,
      {},
    );
    expect(blockedRefund.status).toBe(409);
    expect(blockedRefund.body).toMatchObject({ error: { code: "DISPUTE_ACTIVE" } });

    // dispute.lost revokes to Free and blocks later subscription.active resurrection
    await sendWebhook(testEnv, {
      type: "dispute.lost",
      timestamp: t2,
      data: { subscription_id: subId, payment_id: payId },
    });
    expect((await resolveEntitlement(testEnv, org.id)).tier).toBe("free");

    const reviveAfterLost = await sendWebhook(testEnv, {
      type: "subscription.active",
      timestamp: t3,
      data: {
        subscription_id: subId,
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        status: "active",
        metadata: { org_id: org.id },
      },
    });
    expect(reviveAfterLost.body.stale).toBe(true);
    expect((await resolveEntitlement(testEnv, org.id)).tier).toBe("free");

    // refund sets dodo_cancel_pending = 1 BEFORE PATCH /subscriptions/{id}, clears to 0 after,
    // and later subscription.cancelled cannot overwrite status = 'refunded'
    const { org: refOrg } = await createStudio("GateE M3 Refund");
    const refBearer = await issueBearer(refOrg.id, refOrg.createdByUserId);
    const refSub = uid("sub_gem3_r");
    const refPay = uid("pay_gem3_r");
    await insertSub({
      id: refSub,
      orgId: refOrg.id,
      userId: refOrg.createdByUserId,
      status: "active",
      entitlementStatus: "active",
      firstPaidAt: t1,
      lastEventAt: t1,
    });
    await env.DB.prepare(
      `INSERT INTO w7_billing_invoices (
         id, org_id, dodo_invoice_id, dodo_payment_id, plan_code, billing_interval, seat_quantity,
         amount_cents, subtotal_cents, tax_cents, total_cents, currency, status, reason,
         refunded_cents, refund_status, dispute_status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'pro', 'monthly', 1, 800, 800, 0, 800, 'USD', 'paid', 'payment_succeeded', 0, 'none', 'none', ?, ?)`,
    )
      .bind(uid("inv_m3"), refOrg.id, refPay, refPay, t1, t1)
      .run();

    let pendingDuringPatch: number | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/refunds")) {
        return Response.json({ refund_id: "ref_m3_1" });
      }
      const row = await env.DB.prepare(
        `SELECT dodo_cancel_pending FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(refSub)
        .first<{ dodo_cancel_pending: number }>();
      pendingDuringPatch = row?.dodo_cancel_pending ?? null;
      return Response.json({ status: "cancelled" });
    });

    const refRes = await apiReq(
      testEnv,
      "POST",
      `/orgs/${refOrg.id}/billing/refund`,
      refBearer,
      {},
    );
    expect(refRes.status).toBe(200);
    expect(pendingDuringPatch).toBe(1);
    expect(
      await env.DB.prepare(
        `SELECT dodo_cancel_pending, status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(refSub)
        .first(),
    ).toEqual({ dodo_cancel_pending: 0, status: "refunded" });

    const cancelEcho = await sendWebhook(testEnv, {
      type: "subscription.cancelled",
      timestamp: new Date(Date.now() + 60_000).toISOString(),
      data: { subscription_id: refSub, immediate: true, metadata: { org_id: refOrg.id } },
    });
    expect(cancelEcho.body.stale).toBe(true);
    expect(
      await env.DB.prepare(
        `SELECT status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(refSub)
        .first(),
    ).toEqual({ status: "refunded" });
  });

  it("BE-M5: reclaims stale received webhook claim older than 5 minutes but keeps fresh claims deduplicated", async () => {
    const { testEnv } = makeEnv();
    const { org } = await createStudio("GateE M5");
    const freshId = uid("evt_m5_fresh");
    const staleId = uid("evt_m5_stale");
    const freshAt = new Date(Date.now() - 60_000).toISOString();
    const staleAt = new Date(Date.now() - 6 * 60_000).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO billing_webhook_events (dodo_event_id, event_type, payload_sha256, received_at, status)
         VALUES (?, 'unknown', 'a', ?, 'received')`,
      ).bind(freshId, freshAt),
      env.DB.prepare(
        `INSERT INTO billing_webhook_events (dodo_event_id, event_type, payload_sha256, received_at, status)
         VALUES (?, 'unknown', 'b', ?, 'received')`,
      ).bind(staleId, staleAt),
    ]);

    const payload = {
      type: "subscription.active",
      timestamp: new Date().toISOString(),
      data: {
        subscription_id: uid("sub_gem5"),
        product_id: TEST_PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        status: "active",
        metadata: { org_id: org.id },
      },
    };
    const freshRes = await sendWebhook(testEnv, payload, { id: freshId });
    expect(freshRes.body).toEqual({ ok: true, duplicate: true });

    const staleRes = await sendWebhook(testEnv, payload, { id: staleId });
    expect(staleRes.status).toBe(200);
    expect(staleRes.body.duplicate).toBeUndefined();
    expect(staleRes.body.status).toBe("active");
    expect(
      await env.DB.prepare(`SELECT status FROM billing_webhook_events WHERE dodo_event_id = ?`)
        .bind(staleId)
        .first(),
    ).toEqual({ status: "processed" });
  });

  it("BE-M6: returns 413 PAYLOAD_TOO_LARGE on oversized webhook and billing JSON bodies", async () => {
    const { testEnv } = makeEnv();
    const { org } = await createStudio("GateE M6");
    const bearer = await issueBearer(org.id, org.createdByUserId);

    const bigJson = JSON.stringify({ plan: "pro", pad: "x".repeat(33 * 1024) });
    const resJson = await app.request(
      `/orgs/${org.id}/billing/checkout`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: bigJson,
      },
      testEnv,
    );
    expect(resJson.status).toBe(413);

    const bigWebhook = JSON.stringify({ pad: "y".repeat(257 * 1024) });
    const resWh = await app.request(
      "/billing/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: bigWebhook,
      },
      testEnv,
    );
    expect(resWh.status).toBe(413);
  });

  it("BE-M9: evaluateCloudWorktreeEntitlement reads unified billing_subscriptions instead of legacy v2", async () => {
    const { org } = await createStudio("GateE M9");
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 14 * 86_400_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO w7_billing_subscriptions_v2 (
         org_id, dodo_subscription_id, plan_code, billing_interval, seat_quantity,
         status, current_period_start, current_period_end, updated_at
       ) VALUES (?, ?, 'pro', 'monthly', 1, 'active', ?, ?, ?)`,
    )
      .bind(org.id, uid("sub_m9_v2"), nowIso, futureIso, nowIso)
      .run();

    expect((await evaluateCloudWorktreeEntitlement(env.DB, org.id)).allowed).toBe(false);

    await insertSub({
      id: uid("sub_m9_v1"),
      orgId: org.id,
      userId: org.createdByUserId,
      status: "active",
      entitlementStatus: "active",
    });
    const ent = await evaluateCloudWorktreeEntitlement(env.DB, org.id);
    expect(ent.allowed).toBe(true);
    expect(ent.planTier).toBe("pro");
  });

  it("BE-M10: blocks Team -> Pro downgrade with 409 SEATS_IN_USE and blocks updateSubscriptionSeats when abuse-locked", async () => {
    const { testEnv } = makeEnv();
    const { org } = await createStudio("GateE M10");
    const bearer = await issueBearer(org.id, org.createdByUserId);
    const subId = uid("sub_gem10");
    await insertSub({
      id: subId,
      orgId: org.id,
      userId: org.createdByUserId,
      planTier: "team",
      status: "active",
      entitlementStatus: "active",
      seats: 3,
    });
    const nowIso = new Date().toISOString();
    const inviteId = uid("inv_m10");
    await env.DB.prepare(
      `INSERT INTO organization_human_invites (id, org_id, email_hash, role, status, invited_by_user_id, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, 'member', 'pending', ?, ?, ?, ?)`,
    )
      .bind(
        inviteId,
        org.id,
        uid("ehash_m10"),
        org.createdByUserId,
        uid("thash_m10"),
        new Date(Date.now() + 86_400_000).toISOString(),
        nowIso,
      )
      .run();

    // 1 owner + 1 pending invite = 2 occupied > Pro maxSeats (1)
    const downgradeBlocked = await apiReq(
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/change-plan`,
      bearer,
      { plan: "pro", interval: "monthly" },
    );
    expect(downgradeBlocked.status).toBe(409);
    expect(downgradeBlocked.body).toMatchObject({ error: { code: "SEATS_IN_USE" } });

    // Abuse lock blocks POST /seats
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at) VALUES (?, 1, 'test', 'admin', ?)`,
    )
      .bind(org.id, nowIso)
      .run();
    const seatsLocked = await apiReq(testEnv, "POST", `/orgs/${org.id}/billing/seats`, bearer, {
      seats: 4,
    });
    expect(seatsLocked.status).toBe(403);
    expect(seatsLocked.body).toMatchObject({ error: { code: "ORG_ABUSE_LOCKED" } });
  });

  it("BE-M12: rejects unkeyed checkout before calling the provider or creating a request row", async () => {
    const { testEnv } = makeEnv();
    const { org } = await createStudio("GateE M12");
    const bearer = await issueBearer(org.id, org.createdByUserId);
    const providerFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        session_id: "cks_gem12_1",
        checkout_url: "https://test.checkout.dodopayments.com/session/cks_gem12_1",
      }),
    );

    const res = await apiReq(
      testEnv,
      "POST",
      `/orgs/${org.id}/billing/checkout`,
      bearer,
      { plan: "pro", interval: "monthly" },
      { "Idempotency-Key": "" },
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: "INVALID_IDEMPOTENCY_KEY" } });
    expect(providerFetch).not.toHaveBeenCalled();
    const row = await env.DB.prepare(
      `SELECT idempotency_key, status, provider_checkout_id FROM billing_checkout_requests WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ idempotency_key: string; status: string; provider_checkout_id: string }>();
    expect(row).toBeNull();
  });

  it("BE-L3: aligns trialing WEBHOOK_LAG_MS, past_due null grace_until fail-closed, and Team minSeats clamp", () => {
    const now = new Date("2026-12-17T12:00:00.000Z");
    const base: BillingSubscriptionRow = {
      dodo_subscription_id: "sub_gel3_1",
      user_id: "usr_1",
      org_id: "org_1",
      plan_code: "team_monthly",
      provider_status: "trialing",
      entitlement_status: "active",
      current_period_start: null,
      current_period_end: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
      seats: 1,
      seat_quantity: 1,
      product_id: null,
      dodo_customer_id: null,
      last_event_at: null,
      grace_until: null,
      cancel_at_period_end: 0,
      status: "trialing",
      plan_tier: "team",
      billing_interval: "monthly",
      trial_ends_at: new Date(now.getTime() - (WEBHOOK_LAG_MS - 60_000)).toISOString(),
      trial_used_at: null,
      first_paid_at: null,
      dunning_attempt: 0,
      next_retry_at: null,
      pending_plan_change_json: null,
      referred_by_code: null,
      dodo_cancel_pending: 0,
      refund_status: "none",
      dispute_status: "none",
    };
    expect(WEBHOOK_LAG_MS).toBe(48 * 3_600_000);
    expect(normalizeRowSeats(base)).toBe(2);
    expect(isRowCurrentlyEntitled(base, now)).toBe(true);
    expect(
      isRowCurrentlyEntitled(
        { ...base, trial_ends_at: new Date(now.getTime() - WEBHOOK_LAG_MS - 1_000).toISOString() },
        now,
      ),
    ).toBe(false);
    expect(
      isRowCurrentlyEntitled(
        {
          ...base,
          status: "past_due",
          provider_status: "past_due",
          entitlement_status: "grace",
          grace_until: null,
          current_period_end: new Date(now.getTime() + 86_400_000).toISOString(),
        },
        now,
      ),
    ).toBe(false);
  });

  it("LOW-3: dispute.opened followed by dispute.won never reactivates a previously canceled subscription", async () => {
    const { testEnv } = makeEnv();
    const { org } = await createStudio("GateE Dispute Canceled");
    const subId = uid("sub_disp_canc");
    await insertSub({
      id: subId,
      orgId: org.id,
      userId: org.createdByUserId,
      status: "canceled",
      entitlementStatus: "revoked",
    });

    const opened = await sendWebhook(testEnv, {
      type: "dispute.opened",
      timestamp: new Date().toISOString(),
      data: {
        subscription_id: subId,
        dispute_id: uid("dp"),
        metadata: { org_id: org.id },
      },
    });
    expect(opened.status).toBe(200);
    const afterOpen = await env.DB.prepare(
      `SELECT status, entitlement_status, dispute_status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(subId)
      .first<{ status: string; entitlement_status: string; dispute_status: string }>();
    expect(afterOpen).toEqual({
      status: "canceled",
      entitlement_status: "revoked",
      dispute_status: "opened",
    });

    const won = await sendWebhook(testEnv, {
      type: "dispute.won",
      timestamp: new Date(Date.now() + 1_000).toISOString(),
      data: {
        subscription_id: subId,
        dispute_id: uid("dp"),
        metadata: { org_id: org.id },
      },
    });
    expect(won.status).toBe(200);
    const afterWon = await env.DB.prepare(
      `SELECT status, entitlement_status, dispute_status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(subId)
      .first<{ status: string; entitlement_status: string; dispute_status: string }>();
    expect(afterWon).toEqual({
      status: "canceled",
      entitlement_status: "revoked",
      dispute_status: "won",
    });
  });
});
