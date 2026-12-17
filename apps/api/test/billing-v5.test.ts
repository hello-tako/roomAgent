import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dodoApiBase,
  entitlementForStatus,
  registerBillingRoutes,
  verifyStandardWebhook,
  webhookKeyBytes,
} from "../src/billing-route";
import { PLAN_CODES, PLAN_LIMITS, planForProduct, productForPlan } from "../src/billing-plans";
import {
  checkFeature,
  checkResourceLimit,
  meterToolCall,
  resolveEntitlement,
  usagePeriod,
} from "../src/entitlements";
import { createStudio, organizationStub } from "./helpers";
const DODO_FIXTURE = ["dodo", "test", "fixture.local"].join("_");

// Synthetic, test-only values. No provider is contacted: fetch is mocked per test.
const RAW_KEY = new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256);
const WHSEC = "whsec_" + btoa(String.fromCharCode(...RAW_KEY));
const PRODUCTS = {
  DODO_PRODUCT_PRO_MONTHLY: "pdt_testProMonthly01",
  DODO_PRODUCT_PRO_YEARLY: "pdt_testProYearly001",
  DODO_PRODUCT_TEAM_MONTHLY: "pdt_testTeamMonthly1",
  DODO_PRODUCT_TEAM_YEARLY: "pdt_testTeamYearly01",
};
const WEB = "https://console.example.test";
const settings = {
  ...env,
  DB: env.DB,
  ORGANIZATION: env.ORGANIZATION,
  BILLING_ENABLED: "1",
  DODO_PAYMENTS_WEBHOOK_KEY: WHSEC,
  DODO_PAYMENTS_API_KEY: DODO_FIXTURE,
  WEB_ORIGIN: WEB,
  ...PRODUCTS,
};
const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
registerBillingRoutes(app);
afterEach(() => vi.restoreAllMocks());

async function sign(id: string, ts: string, body: string, key: Uint8Array<ArrayBuffer> = RAW_KEY) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${id}.${ts}.${body}`)),
  );
  return "v1," + btoa(String.fromCharCode(...mac));
}

let seq = 0;
async function deliver(
  payload: Record<string, unknown>,
  options: { id?: string; ctx?: object; ts?: number } = {},
) {
  const id = options.id ?? `evt_fixture_${++seq}`;
  const ts = String(options.ts ?? Math.floor(Date.now() / 1000));
  const body = JSON.stringify(payload);
  return app.request(
    "/billing/webhook",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": ts,
        "webhook-signature": await sign(id, ts, body),
      },
      body,
    },
    options.ctx ?? settings,
  );
}

function subscriptionEvent(
  type: string,
  o: {
    sub: string;
    org: string;
    user: string;
    plan?: string;
    product?: string;
    status?: string;
    quantity?: number;
    at: string;
  },
) {
  return {
    business_id: "bus_fixture",
    type,
    timestamp: o.at,
    data: {
      payload_type: "Subscription",
      subscription_id: o.sub,
      product_id: o.product ?? PRODUCTS.DODO_PRODUCT_TEAM_MONTHLY,
      quantity: o.quantity ?? 3,
      status: o.status ?? "active",
      next_billing_date: "2027-01-12T00:00:00Z",
      customer: { customer_id: "cus_fixture0001" },
      metadata: { org_id: o.org, user_id: o.user, plan_code: o.plan ?? "team_monthly" },
    },
  };
}

async function subRow(sub: string) {
  return env.DB.prepare(
    "SELECT plan_code, entitlement_status, seats, grace_until, provider_status FROM billing_subscriptions WHERE dodo_subscription_id=?",
  )
    .bind(sub)
    .first<{
      plan_code: string;
      entitlement_status: string;
      seats: number;
      grace_until: string | null;
      provider_status: string;
    }>();
}

describe("B1/B2 plan seed", () => {
  it("migration 0028 seeds exactly the five plans with the constant limits", async () => {
    const rows = await env.DB.prepare(
      "SELECT code, limits_json, tier, billing_interval, seat_based, min_seats, max_seats, trial_days, dodo_product_id FROM billing_plans ORDER BY code",
    ).all<Record<string, unknown>>();
    expect(rows.results.map((r) => r.code).sort()).toEqual([...PLAN_CODES].sort());
    for (const row of rows.results) {
      const code = row.code as (typeof PLAN_CODES)[number];
      expect(JSON.parse(row.limits_json as string)).toEqual(PLAN_LIMITS[code]);
      expect(String(row.dodo_product_id)).toBe(`env:${code}`);
    }
    const team = rows.results.find((r) => r.code === "team_monthly")!;
    expect([team.seat_based, team.min_seats, team.max_seats, team.trial_days]).toEqual([
      1, 2, 200, 14,
    ]);
  });

  it("B7 maps products only through env", () => {
    expect(productForPlan(settings, "pro_monthly")).toBe(PRODUCTS.DODO_PRODUCT_PRO_MONTHLY);
    expect(productForPlan({}, "pro_monthly")).toBeNull();
    expect(planForProduct(settings, PRODUCTS.DODO_PRODUCT_TEAM_YEARLY)).toBe("team_yearly");
    expect(planForProduct(settings, "pdt_unknownProduct1")).toBeNull();
  });

  it("publishes prices only with PRICING_PUBLIC=1", async () => {
    const hidden = (await (await app.request("/billing/plans", {}, settings)).json()) as {
      plans: { code: string; price: unknown; available: boolean }[];
    };
    expect(hidden.plans).toHaveLength(5);
    expect(hidden.plans.every((p) => p.price === null)).toBe(true);
    expect(hidden.plans.find((p) => p.code === "pro_monthly")?.available).toBe(true);
    const shown = (await (
      await app.request("/billing/plans", {}, { ...settings, PRICING_PUBLIC: "1" })
    ).json()) as { plans: { code: string; price: { amount_cents: number } | null }[] };
    expect(shown.plans.find((p) => p.code === "pro_monthly")?.price?.amount_cents).toBe(800);
    expect(shown.plans.find((p) => p.code === "team_yearly")?.price?.amount_cents).toBe(20000);
  });
});

describe("A3/H2 Standard Webhooks signature", () => {
  it("decodes whsec_ base64 keys and rejects raw-text HMAC", async () => {
    expect(webhookKeyBytes(WHSEC)).toEqual(RAW_KEY);
    const body = '{"a":1}';
    const good = await sign("evt_1", "1700000000", body);
    expect(await verifyStandardWebhook(body, "evt_1", "1700000000", good, WHSEC)).toBe(true);
    const rawText = await sign(
      "evt_1",
      "1700000000",
      body,
      new Uint8Array(new TextEncoder().encode(WHSEC)),
    );
    expect(await verifyStandardWebhook(body, "evt_1", "1700000000", rawText, WHSEC)).toBe(false);
    expect(await verifyStandardWebhook(body, "evt_1", "1700000000", `v1,AAAA ${good}`, WHSEC)).toBe(
      true,
    );
    expect(await verifyStandardWebhook(body, "evt_1", "1700000000", good, undefined)).toBe(false);
  });

  it("rejects bad signatures, stale timestamps and disabled billing", async () => {
    const res = await app.request(
      "/billing/webhook",
      {
        method: "POST",
        headers: {
          "webhook-id": "evt_x",
          "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
          "webhook-signature": "v1,AAAA",
        },
        body: "{}",
      },
      settings,
    );
    expect(res.status).toBe(401);
    expect((await deliver({ type: "payment.succeeded" }, { ts: 1_000_000 })).status).toBe(401);
    expect(
      (await deliver({ type: "payment.succeeded" }, { ctx: { ...settings, BILLING_ENABLED: "0" } }))
        .status,
    ).toBe(503);
  });
});

describe("webhook processing", () => {
  it("activates a Team subscription with seats from quantity and dedupes", async () => {
    const { org } = await createStudio("Billing Team");
    const ev = subscriptionEvent("subscription.active", {
      sub: "sub_fixtureTeam01",
      org: org.id,
      user: org.createdByUserId,
      quantity: 3,
      at: "2026-12-12T10:00:00Z",
    });
    const first = await deliver(ev, { id: "evt_dup_1" });
    expect(first.status).toBe(200);
    const row = await subRow("sub_fixtureTeam01");
    expect(row).toMatchObject({
      plan_code: "team_monthly",
      entitlement_status: "active",
      seats: 3,
    });
    const dup = await deliver(ev, { id: "evt_dup_1" });
    expect(await dup.json()).toMatchObject({ duplicate: true });
    const ent = await resolveEntitlement(settings, org.id);
    expect(ent.tier).toBe("team");
    expect(ent.seats).toBe(3);
  });

  it("H4 ignores an older event after a newer cancellation", async () => {
    const { org } = await createStudio("Billing Order");
    const base = { sub: "sub_fixtureOrder1", org: org.id, user: org.createdByUserId };
    await deliver(
      subscriptionEvent("subscription.cancelled", {
        ...base,
        status: "cancelled",
        at: "2026-12-12T12:00:00Z",
      }),
    );
    const late = await deliver(
      subscriptionEvent("subscription.active", { ...base, at: "2026-12-12T11:00:00Z" }),
    );
    expect(await late.json()).toMatchObject({ stale: true });
    expect((await subRow("sub_fixtureOrder1"))?.entitlement_status).toBe("revoked");
    expect((await resolveEntitlement(settings, org.id)).plan_code).toBe("free");
  });

  it("H3 a failed processing attempt is retried, not lost", async () => {
    const { org } = await createStudio("Billing Retry");
    let failures = 1;
    const flaky = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: (statements: D1PreparedStatement[]) => {
        if (failures-- > 0) throw new Error("transient D1 failure");
        return env.DB.batch(statements);
      },
    };
    const ev = subscriptionEvent("subscription.active", {
      sub: "sub_fixtureRetry1",
      org: org.id,
      user: org.createdByUserId,
      at: "2026-12-12T10:00:00Z",
    });
    const first = await deliver(ev, { id: "evt_retry_1", ctx: { ...settings, DB: flaky } });
    expect(first.status).toBe(500);
    expect(await subRow("sub_fixtureRetry1")).toBeNull();
    const retry = await deliver(ev, { id: "evt_retry_1", ctx: { ...settings, DB: flaky } });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ ok: true });
    expect((await subRow("sub_fixtureRetry1"))?.entitlement_status).toBe("active");
  });

  it("A6/B7 rejects mismatched product, unknown product, foreign org; ignores unknown types", async () => {
    const { org } = await createStudio("Billing Reject");
    const { org: other } = await createStudio("Billing Other");
    const base = { org: org.id, user: org.createdByUserId, at: "2026-12-12T10:00:00Z" };
    const mismatch = await deliver(
      subscriptionEvent("subscription.active", {
        ...base,
        sub: "sub_fixtureRej001",
        plan: "pro_monthly",
        product: PRODUCTS.DODO_PRODUCT_TEAM_MONTHLY,
      }),
    );
    expect(mismatch.status).toBe(422);
    expect(((await mismatch.json()) as { error: { code: string } }).error.code).toBe(
      "PLAN_PRODUCT_MISMATCH",
    );
    const unknown = await deliver(
      subscriptionEvent("subscription.active", {
        ...base,
        sub: "sub_fixtureRej002",
        product: "pdt_notConfigured01",
      }),
    );
    expect(unknown.status).toBe(422);
    const foreign = await deliver(
      subscriptionEvent("subscription.active", {
        ...base,
        sub: "sub_fixtureRej003",
        org: other.id,
      }),
    );
    expect(foreign.status).toBe(422);
    const ignored = await deliver({ type: "subscription.mystery", data: {} });
    expect(await ignored.json()).toMatchObject({ ignored: true });
    const ack = await deliver({ type: "license_key.created", data: {} });
    expect(await ack.json()).toMatchObject({ ignored: true });
    const badPayment = await deliver({ type: "payment.succeeded", data: {} });
    expect(badPayment.status).toBe(422);
    expect(await subRow("sub_fixtureRej001")).toBeNull();
    expect(await subRow("sub_fixtureRej003")).toBeNull();
  });

  it("B4 on_hold keeps access for a 7-day grace, then falls back to Free", async () => {
    const { org } = await createStudio("Billing Grace");
    const base = {
      sub: "sub_fixtureGrace1",
      org: org.id,
      user: org.createdByUserId,
      plan: "pro_monthly",
      product: PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
      quantity: 1,
    };
    await deliver(
      subscriptionEvent("subscription.active", { ...base, at: "2026-12-12T10:00:00Z" }),
    );
    await deliver(
      subscriptionEvent("subscription.on_hold", {
        ...base,
        status: "on_hold",
        at: "2026-12-12T11:00:00Z",
      }),
    );
    const row = await subRow("sub_fixtureGrace1");
    expect(row?.entitlement_status).toBe("grace");
    const days = (Date.parse(row!.grace_until!) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7.01);
    expect((await resolveEntitlement(settings, org.id)).status).toBe("grace");
    const later = new Date(Date.now() + 8 * 86_400_000);
    expect((await resolveEntitlement(settings, org.id, later)).plan_code).toBe("free");
    await deliver(
      subscriptionEvent("subscription.renewed", { ...base, at: "2026-12-12T12:00:00Z" }),
    );
    expect(await subRow("sub_fixtureGrace1")).toMatchObject({
      entitlement_status: "active",
      grace_until: null,
    });
  });

  it("maps statuses: trialing counts as paid, unknown is revoked", () => {
    expect(entitlementForStatus("subscription.active", "trialing")).toBe("active");
    expect(entitlementForStatus("subscription.failed", "failed")).toBe("grace");
    expect(entitlementForStatus("subscription.updated", "weird")).toBe("revoked");
    expect(entitlementForStatus("subscription.expired", null)).toBe("revoked");
  });
});

async function ownerToken(orgId: string, userId: string) {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 600,
  });
  return issued.token ?? "";
}

describe("B5 checkout", () => {
  it("passes Team seats as quantity, validates seats, replays the key, and never locks it on failure", async () => {
    const { org } = await createStudio("Billing Checkout");
    const token = await ownerToken(org.id, org.createdByUserId);
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    let fail = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
      if (fail) {
        fail = false;
        return Response.json({ message: "boom" }, { status: 500 });
      }
      return Response.json({
        session_id: "cks_fixture01",
        checkout_url: "https://test.checkout.dodopayments.com/session/cks_fixture01",
      });
    });
    const post = (body: object, key = "fixture-key-0001") =>
      app.request(
        "/billing/checkout",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify(body),
        },
        settings,
      );
    expect((await post({ org_id: org.id, plan_code: "team_monthly", seats: 1 })).status).toBe(400);
    expect((await post({ org_id: org.id, plan_code: "team_monthly", seats: 201 })).status).toBe(
      400,
    );
    expect((await post({ org_id: org.id, plan_code: "pro_monthly", seats: 2 })).status).toBe(400);
    expect((await post({ org_id: org.id, plan_code: "enterprise" })).status).toBe(400);
    const failed = await post({ org_id: org.id, plan_code: "team_monthly", seats: 4 });
    expect(failed.status).toBe(502);
    const ok = await post({ org_id: org.id, plan_code: "team_monthly", seats: 4 });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: "created", checkout_id: "cks_fixture01" });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toBe("https://test.dodopayments.com/checkouts");
    expect(calls[1]!.body).toMatchObject({
      product_cart: [{ product_id: PRODUCTS.DODO_PRODUCT_TEAM_MONTHLY, quantity: 4 }],
      metadata: { org_id: org.id, user_id: org.createdByUserId, plan_code: "team_monthly" },
    });
    const replay = await post({ org_id: org.id, plan_code: "team_monthly", seats: 4 });
    expect(await replay.json()).toMatchObject({ checkout_id: "cks_fixture01" });
    expect(calls).toHaveLength(2);
    const conflict = await post({ org_id: org.id, plan_code: "team_monthly", seats: 5 });
    expect(conflict.status).toBe(409);
  });

  it("A7 only allows Dodo test/live API hosts and matching key modes", async () => {
    expect(dodoApiBase({} as never)).toBe("https://test.dodopayments.com");
    expect(dodoApiBase({ ENV: "prod-kumiro" } as never)).toBe("https://live.dodopayments.com");
    expect(dodoApiBase({ DODO_API_BASE: "https://evil.example.test" } as never)).toBeNull();
    const { org } = await createStudio("Billing Host");
    const token = await ownerToken(org.id, org.createdByUserId);
    const spy = vi.spyOn(globalThis, "fetch");
    for (const ctx of [
      { ...settings, DODO_API_BASE: "https://evil.example.test" },
      { ...settings, DODO_API_BASE: "https://live.dodopayments.com" },
    ]) {
      const res = await app.request(
        "/billing/checkout",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "idempotency-key": crypto.randomUUID(),
          },
          body: JSON.stringify({ org_id: org.id, plan_code: "pro_monthly" }),
        },
        ctx,
      );
      expect(res.status).toBe(503);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("reports plan, usage and owner rights", async () => {
    const { org } = await createStudio("Billing Summary");
    const token = await ownerToken(org.id, org.createdByUserId);
    const res = await app.request(
      `/orgs/${org.id}/billing`,
      { headers: { authorization: `Bearer ${token}` } },
      settings,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      can_manage: true,
      plan: { code: "free", tier: "free" },
      usage: { rooms_limit: 3, agents_limit: 3, repos_limit: 1, tool_calls_limit: 1000 },
    });
    expect((await app.request(`/orgs/${org.id}/billing`, {}, settings)).status).toBe(401);
  });
});

describe("A11/B3 entitlement enforcement", () => {
  it("enforces room limits only while billing is enabled", async () => {
    const { store, org } = await createStudio("Limits Rooms");
    await store.createRoom(org.id, { name: "One", departmentId: null });
    expect(await checkResourceLimit(settings, org.id, "rooms")).toBeNull();
    await store.createRoom(org.id, { name: "Two", departmentId: null });
    expect(await checkResourceLimit(settings, org.id, "rooms")).toBeNull();
    await store.createRoom(org.id, { name: "Three", departmentId: null });
    expect(await checkResourceLimit(settings, org.id, "rooms")).toMatchObject({
      code: "PLAN_LIMIT_REACHED",
      plan_code: "free",
      limit: 3,
      used: 3,
    });
    expect(
      await checkResourceLimit({ ...settings, BILLING_ENABLED: "0" }, org.id, "rooms"),
    ).toBeNull();
    expect(await checkFeature(settings, org.id, "approve_merge")).toMatchObject({
      code: "FEATURE_NOT_IN_PLAN",
    });
  });

  it("blocks Free at the monthly quota with plan and reset time", async () => {
    const { org } = await createStudio("Limits Quota");
    const now = new Date("2026-12-12T10:00:00Z");
    const { key } = usagePeriod("month", now);
    await env.DB.prepare(
      "INSERT INTO billing_usage (org_id, metric, period_key, used, updated_at) VALUES (?, 'tool_calls', ?, 999, ?)",
    )
      .bind(org.id, key, now.toISOString())
      .run();
    expect(await meterToolCall(settings, org.id, now)).toEqual({ ok: true, used: 1000 });
    expect(await meterToolCall(settings, org.id, now)).toEqual({
      ok: false,
      plan_code: "free",
      limit: 1000,
      used: 1000,
      reset_at: "2027-01-01T00:00:00.000Z",
    });
    expect(await meterToolCall({ ...settings, BILLING_ENABLED: "0" }, org.id, now)).toEqual({
      ok: true,
      used: null,
    });
  });

  it("Team quota and agents scale with stored seats; Pro overage needs the flag", async () => {
    const { org } = await createStudio("Limits Team");
    await deliver(
      subscriptionEvent("subscription.active", {
        sub: "sub_fixtureSeats1",
        org: org.id,
        user: org.createdByUserId,
        quantity: 2,
        at: "2026-12-12T10:00:00Z",
      }),
    );
    const ent = await resolveEntitlement(settings, org.id);
    expect(ent.seats).toBe(2);
    const now = new Date("2026-12-20T10:00:00Z");
    const { key } = usagePeriod("month", now);
    await env.DB.prepare(
      "INSERT INTO billing_usage (org_id, metric, period_key, used, updated_at) VALUES (?, 'tool_calls', ?, 200000, ?)",
    )
      .bind(org.id, key, now.toISOString())
      .run();
    const blocked = await meterToolCall(settings, org.id, now);
    expect(blocked).toMatchObject({
      ok: false,
      limit: 200000,
      reset_at: "2027-01-01T00:00:00.000Z",
    });
    const overage = await meterToolCall({ ...settings, BILLING_OVERAGE_ENABLED: "1" }, org.id, now);
    expect(overage).toEqual({ ok: true, used: 200001 });
  });
});
