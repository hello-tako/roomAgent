import type { Context, Hono } from "hono";
import { isId } from "@ai-company/domain";
import { resolveHttpPrincipal } from "./http-principal";
import { configuredOrigin } from "./http-guard";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { invalidateW7LiveAggregateCache } from "./w7-metering-billing";
import {
  PLAN_LIMITS,
  TEAM_MAX_SEATS,
  TEAM_MIN_SEATS,
  flagOn,
  isPaidPlan,
  isPlanCode,
  parseLimits,
  planForProduct,
  productForPlan,
  type PaidPlanCode,
} from "./billing-plans";
import {
  effectiveLimit,
  graceUntil,
  resolveEntitlement,
  usageFor,
  type Entitlement,
} from "./entitlements";

type BillingEnv = Env & {
  ENV?: string;
  BILLING_ENABLED?: string;
  PRICING_PUBLIC?: string;
  DODO_API_BASE?: string;
  DODO_PAYMENTS_API_KEY?: string;
  DODO_PAYMENTS_WEBHOOK_KEY?: string;
  WEB_ORIGIN?: string;
};
type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type App = Hono<EnvVars>;
type Ctx = Context<EnvVars>;
type Status = 200 | 201 | 202 | 400 | 401 | 402 | 403 | 404 | 409 | 413 | 422 | 500 | 502 | 503;

const MAX_BODY = 128_000;
const WEBHOOK_TOLERANCE_SECONDS = 300;
export const DODO_API_BASES = {
  test: "https://test.dodopayments.com",
  live: "https://live.dodopayments.com",
} as const;

// Explicit allowlist (A6). Subscription events change entitlement; the rest are acknowledged.
export const SUBSCRIPTION_EVENTS = new Set([
  "subscription.active",
  "subscription.renewed",
  "subscription.updated",
  "subscription.plan_changed",
  "subscription.on_hold",
  "subscription.failed",
  "subscription.cancelled",
  "subscription.expired",
]);
const ACKNOWLEDGED_PREFIXES = ["payment.", "refund.", "dispute.", "license_key."];

export function registerBillingRoutes(app: App): void {
  app.get("/billing/plans", (c) => plans(c));
  app.post("/billing/checkout", (c) => checkout(c));
  app.post("/billing/webhook", (c) => webhook(c));
  app.get("/orgs/:orgId/billing", (c) => summary(c));
  app.post("/orgs/:orgId/billing/portal", (c) => portal(c));
  app.post("/orgs/:orgId/billing/seats", (c) => seats(c));
}

function env(c: Ctx): BillingEnv {
  return c.env as BillingEnv;
}

/** A7: only Dodo's two documented API hosts; default follows the deployment. */
export function dodoApiBase(e: BillingEnv): string | null {
  const fallback = e.ENV === "prod-kumiro" ? DODO_API_BASES.live : DODO_API_BASES.test;
  const value = (e.DODO_API_BASE || fallback).trim().replace(/\/+$/, "");
  return value === DODO_API_BASES.test || value === DODO_API_BASES.live ? value : null;
}

function dodoKey(e: BillingEnv, base: string): string | null {
  const key = e.DODO_PAYMENTS_API_KEY?.trim();
  if (!key) return null;
  // Tagged keys must match the host mode; untagged legacy keys are accepted on either host.
  if (key.startsWith("dodo_test_") && base !== DODO_API_BASES.test) return null;
  if (key.startsWith("dodo_live_") && base !== DODO_API_BASES.live) return null;
  return key;
}

function isDodoHostedUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      (url.hostname === "dodopayments.com" || url.hostname.endsWith(".dodopayments.com"))
    );
  } catch {
    return false;
  }
}

async function plans(c: Ctx): Promise<Response> {
  const e = env(c);
  const rows = await c.env.DB.prepare(
    `SELECT code, tier, billing_interval, seat_based, min_seats, max_seats, price_cents, currency,
            trial_days, limits_json, active
     FROM billing_plans ORDER BY price_cents, code`,
  ).all<{
    code: string;
    tier: string;
    billing_interval: string;
    seat_based: number;
    min_seats: number;
    max_seats: number;
    price_cents: number;
    currency: string;
    trial_days: number;
    limits_json: string;
    active: number;
  }>();
  const billing = flagOn(e.BILLING_ENABLED);
  const pricing = flagOn(e.PRICING_PUBLIC);
  return c.json({
    billing_enabled: billing,
    pricing_public: pricing,
    plans: (rows.results ?? [])
      .filter((row) => isPlanCode(row.code) && row.active === 1)
      .map((row) => {
        const code = row.code as keyof typeof PLAN_LIMITS;
        return {
          code,
          tier: row.tier,
          interval: row.billing_interval,
          seat_based: row.seat_based === 1,
          min_seats: row.min_seats,
          max_seats: row.max_seats,
          trial_days: row.trial_days,
          limits: parseLimits(row.limits_json, PLAN_LIMITS[code]),
          available: code === "free" || (billing && isPaidPlan(code) && !!productForPlan(e, code)),
          price: pricing
            ? { amount_cents: row.price_cents, currency: row.currency, tax_inclusive: false }
            : null,
        };
      }),
  });
}

type Owner = { ok: true; userId: string } | { ok: false; response: Response };

async function requireOwner(c: Ctx, orgId: string, scope: string): Promise<Owner> {
  const requestId = c.get("requestId");
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    undefined,
    scope,
  );
  if (principal.decision !== "ALLOW" || principal.actorType !== "human" || !principal.actorId) {
    return {
      ok: false,
      response: c.json(
        errorBody(requestId, "SESSION_INVALID", "An owner session is required."),
        401,
      ),
    };
  }
  const owner = await c.env.DB.prepare(
    "SELECT 1 AS ok FROM organizations WHERE id=? AND created_by_user_id=? AND status='active'",
  )
    .bind(orgId, principal.actorId)
    .first();
  if (!owner)
    return {
      ok: false,
      response: c.json(
        errorBody(requestId, "OWNER_REQUIRED", "Only the workspace owner can manage billing."),
        403,
      ),
    };
  return { ok: true, userId: principal.actorId };
}

function disabled(c: Ctx): Response | null {
  return flagOn(env(c).BILLING_ENABLED)
    ? null
    : c.json(errorBody(c.get("requestId"), "BILLING_DISABLED", "Billing is not enabled."), 503);
}

type CheckoutRow = {
  org_id: string;
  plan_code: string;
  seats: number;
  status: string;
  checkout_url: string | null;
  provider_checkout_id: string | null;
};

async function checkout(c: Ctx): Promise<Response> {
  const requestId = c.get("requestId");
  const off = disabled(c);
  if (off) return off;
  const e = env(c);
  const key = c.req.header("idempotency-key") ?? "";
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(key)) {
    return c.json(
      errorBody(requestId, "INVALID_IDEMPOTENCY_KEY", "A valid idempotency key is required."),
      400,
    );
  }
  const body = await readJson(c);
  if (!body) return c.json(errorBody(requestId, "INVALID_INPUT", "Checkout body is invalid."), 400);
  const orgId = typeof body.org_id === "string" ? body.org_id : "";
  const planCode = body.plan_code;
  if (!isId(orgId, "org") || !isPaidPlan(planCode)) {
    return c.json(errorBody(requestId, "INVALID_INPUT", "Workspace and plan are required."), 400);
  }
  const team = planCode.startsWith("team_");
  const requested = body.seats === undefined ? (team ? TEAM_MIN_SEATS : 1) : body.seats;
  if (
    typeof requested !== "number" ||
    !Number.isInteger(requested) ||
    (team ? requested < TEAM_MIN_SEATS || requested > TEAM_MAX_SEATS : requested !== 1)
  ) {
    return c.json(
      errorBody(
        requestId,
        "INVALID_SEATS",
        team
          ? `Team needs between ${TEAM_MIN_SEATS} and ${TEAM_MAX_SEATS} seats.`
          : "This plan has one seat.",
      ),
      400,
    );
  }
  const seatCount = requested;
  const owner = await requireOwner(c, orgId, "billing.manage");
  if (!owner.ok) return owner.response;
  const plan = await c.env.DB.prepare("SELECT code FROM billing_plans WHERE code=? AND active=1")
    .bind(planCode)
    .first<{ code: string }>();
  const productId = productForPlan(e, planCode);
  if (!plan || !productId)
    return c.json(errorBody(requestId, "PLAN_UNAVAILABLE", "Plan is unavailable."), 400);

  const select =
    "SELECT org_id,plan_code,seats,status,checkout_url,provider_checkout_id FROM billing_checkout_requests WHERE user_id=? AND idempotency_key=?";
  const replay = (row: CheckoutRow): Response => {
    if (row.org_id !== orgId || row.plan_code !== planCode || Number(row.seats) !== seatCount)
      return c.json(
        errorBody(
          requestId,
          "IDEMPOTENCY_CONFLICT",
          "The idempotency key was already used for another checkout.",
        ),
        409,
      );
    if (row.status !== "created")
      return c.json(
        errorBody(requestId, "CHECKOUT_IN_PROGRESS", "This checkout is still being created."),
        409,
      );
    return c.json({
      status: row.status,
      checkout_url: row.checkout_url,
      checkout_id: row.provider_checkout_id,
    });
  };
  const existing = await c.env.DB.prepare(select).bind(owner.userId, key).first<CheckoutRow>();
  if (existing && existing.status === "failed") {
    // Pre-0028 rows recorded failures; a failed attempt never locks the key (A4).
    await deleteCheckout(c, owner.userId, key);
  } else if (existing) {
    return replay(existing);
  }

  const current = await resolveEntitlement(c.env, orgId);
  if (current.tier !== "free" && (current.status === "active" || current.status === "grace")) {
    return c.json(
      errorBody(
        requestId,
        "ALREADY_SUBSCRIBED",
        "This workspace already has a plan. Use the billing portal or seat change instead.",
      ),
      409,
    );
  }

  const now = new Date().toISOString();
  try {
    await c.env.DB.prepare(
      "INSERT INTO billing_checkout_requests (user_id,org_id,idempotency_key,plan_code,seats,status,created_at,updated_at) VALUES (?,?,?,?,?,'pending',?,?)",
    )
      .bind(owner.userId, orgId, key, planCode, seatCount, now, now)
      .run();
  } catch {
    const winner = await c.env.DB.prepare(select).bind(owner.userId, key).first<CheckoutRow>();
    if (!winner) throw new Error("billing idempotency insert failed");
    return replay(winner);
  }

  const base = dodoApiBase(e);
  const secret = base ? dodoKey(e, base) : null;
  if (!base || !secret) {
    await deleteCheckout(c, owner.userId, key);
    return c.json(
      errorBody(requestId, "DODO_NOT_CONFIGURED", "Billing provider is not configured."),
      503,
    );
  }
  const origin = configuredOrigin(c.env);
  let response: Response;
  try {
    response = await fetch(`${base}/checkouts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: JSON.stringify({
        product_cart: [{ product_id: productId, quantity: seatCount }],
        metadata: { org_id: orgId, user_id: owner.userId, plan_code: planCode },
        ...(origin
          ? {
              return_url: `${origin}/billing?checkout=complete&org=${orgId}`,
              cancel_url: `${origin}/billing?checkout=cancelled&org=${orgId}`,
            }
          : {}),
      }),
    });
  } catch {
    await deleteCheckout(c, owner.userId, key);
    return c.json(
      errorBody(requestId, "DODO_UNREACHABLE", "Billing provider is unavailable."),
      502,
    );
  }
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const url = payload.checkout_url;
  const checkoutId =
    typeof payload.session_id === "string"
      ? payload.session_id
      : typeof payload.checkout_id === "string"
        ? payload.checkout_id
        : null;
  if (!response.ok || !isDodoHostedUrl(url)) {
    await deleteCheckout(c, owner.userId, key);
    console.warn(
      JSON.stringify({
        event: "billing.checkout_failed",
        request_id: requestId,
        status: response.status,
      }),
    );
    return c.json(
      errorBody(requestId, "DODO_CHECKOUT_FAILED", "Hosted checkout could not be created."),
      502,
    );
  }
  await c.env.DB.prepare(
    "UPDATE billing_checkout_requests SET status='created',checkout_url=?,provider_checkout_id=?,error_code=NULL,updated_at=? WHERE user_id=? AND idempotency_key=?",
  )
    .bind(url, checkoutId, new Date().toISOString(), owner.userId, key)
    .run();
  return c.json({ status: "created", checkout_url: url, checkout_id: checkoutId });
}

async function deleteCheckout(c: Ctx, userId: string, key: string) {
  await c.env.DB.prepare(
    "DELETE FROM billing_checkout_requests WHERE user_id=? AND idempotency_key=? AND status!='created'",
  )
    .bind(userId, key)
    .run();
}

async function summary(c: Ctx): Promise<Response> {
  const requestId = c.get("requestId");
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org"))
    return c.json(errorBody(requestId, "NOT_FOUND", "Workspace was not found."), 404);
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    undefined,
    "billing.read",
  );
  if (principal.decision !== "ALLOW" || principal.actorType !== "human" || !principal.actorId)
    return c.json(errorBody(requestId, "SESSION_INVALID", "A valid session is required."), 401);
  const org = await c.env.DB.prepare(
    "SELECT created_by_user_id FROM organizations WHERE id=? AND status='active'",
  )
    .bind(orgId)
    .first<{ created_by_user_id: string }>();
  if (!org) return c.json(errorBody(requestId, "NOT_FOUND", "Workspace was not found."), 404);
  const ent = await resolveEntitlement(c.env, orgId);
  const usage = await usageFor(c.env, orgId, ent);
  const counts = await c.env.DB.batch([
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM rooms WHERE org_id=? AND status='active'").bind(
      orgId,
    ),
    c.env.DB.prepare(
      "SELECT COUNT(DISTINCT employee_id) AS n FROM runtime_sessions WHERE org_id=? AND revoked_at IS NULL AND expires_at > ?",
    ).bind(orgId, new Date().toISOString()),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM org_repos WHERE org_id=?").bind(orgId),
  ]);
  const n = (i: number) => Number((counts[i]?.results?.[0] as { n?: number } | undefined)?.n ?? 0);
  return c.json({
    billing_enabled: flagOn(env(c).BILLING_ENABLED),
    can_manage: org.created_by_user_id === principal.actorId,
    plan: planView(ent),
    usage: {
      tool_calls: usage.tool_calls,
      tool_calls_limit: usage.limit,
      period: usage.period,
      reset_at: usage.reset_at,
      rooms: n(0),
      rooms_limit: effectiveLimit(ent, "rooms"),
      agents: n(1),
      agents_limit: effectiveLimit(ent, "agents"),
      repos: n(2),
      repos_limit: effectiveLimit(ent, "repos"),
    },
  });
}

function planView(ent: Entitlement) {
  return {
    code: ent.plan_code,
    tier: ent.tier,
    status: ent.status,
    seats: ent.seats,
    grace_until: ent.grace_until,
    current_period_end: ent.current_period_end,
    limits: ent.limits,
  };
}

async function latestCustomer(
  c: Ctx,
  orgId: string,
): Promise<{ sub: string; customer: string | null; plan_code: string; seats: number } | null> {
  return c.env.DB.prepare(
    `SELECT dodo_subscription_id AS sub, dodo_customer_id AS customer, plan_code, seats
     FROM billing_subscriptions WHERE org_id=? ORDER BY updated_at DESC LIMIT 1`,
  )
    .bind(orgId)
    .first<{ sub: string; customer: string | null; plan_code: string; seats: number }>();
}

async function portal(c: Ctx): Promise<Response> {
  const requestId = c.get("requestId");
  const off = disabled(c);
  if (off) return off;
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org"))
    return c.json(errorBody(requestId, "NOT_FOUND", "Workspace was not found."), 404);
  const owner = await requireOwner(c, orgId, "billing.manage");
  if (!owner.ok) return owner.response;
  const row = await latestCustomer(c, orgId);
  if (!row?.customer || !/^cus_[A-Za-z0-9]{4,64}$/.test(row.customer))
    return c.json(errorBody(requestId, "NO_SUBSCRIPTION", "No billing account yet."), 404);
  const base = dodoApiBase(env(c));
  const secret = base ? dodoKey(env(c), base) : null;
  if (!base || !secret)
    return c.json(
      errorBody(requestId, "DODO_NOT_CONFIGURED", "Billing provider is not configured."),
      503,
    );
  const response = await fetch(`${base}/customers/${row.customer}/customer-portal/session`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}` },
  }).catch(() => null);
  const payload = response
    ? ((await response.json().catch(() => ({}))) as Record<string, unknown>)
    : {};
  if (!response?.ok || !isDodoHostedUrl(payload.link))
    return c.json(
      errorBody(requestId, "DODO_PORTAL_FAILED", "Billing portal is unavailable."),
      502,
    );
  return c.json({ url: payload.link });
}

async function seats(c: Ctx): Promise<Response> {
  const requestId = c.get("requestId");
  const off = disabled(c);
  if (off) return off;
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org"))
    return c.json(errorBody(requestId, "NOT_FOUND", "Workspace was not found."), 404);
  const body = await readJson(c);
  const wanted = body?.seats;
  if (
    typeof wanted !== "number" ||
    !Number.isInteger(wanted) ||
    wanted < TEAM_MIN_SEATS ||
    wanted > TEAM_MAX_SEATS
  )
    return c.json(
      errorBody(
        requestId,
        "INVALID_SEATS",
        `Team needs between ${TEAM_MIN_SEATS} and ${TEAM_MAX_SEATS} seats.`,
      ),
      400,
    );
  const owner = await requireOwner(c, orgId, "billing.manage");
  if (!owner.ok) return owner.response;
  const ent = await resolveEntitlement(c.env, orgId);
  if (ent.tier !== "team" || !ent.subscription_id || !isPaidPlan(ent.plan_code))
    return c.json(errorBody(requestId, "TEAM_PLAN_REQUIRED", "Seats apply to Team plans."), 409);
  if (wanted === ent.seats) return c.json({ status: "unchanged", seats: ent.seats });
  const productId = productForPlan(env(c), ent.plan_code as PaidPlanCode);
  const base = dodoApiBase(env(c));
  const secret = base ? dodoKey(env(c), base) : null;
  if (!productId || !base || !secret)
    return c.json(
      errorBody(requestId, "DODO_NOT_CONFIGURED", "Billing provider is not configured."),
      503,
    );
  const increase = wanted > ent.seats;
  const response = await fetch(`${base}/subscriptions/${ent.subscription_id}/change-plan`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({
      product_id: productId,
      quantity: wanted,
      // Increase: prorated now. Decrease: next period, nothing billed now.
      proration_billing_mode: "prorated_immediately",
      effective_at: increase ? "immediately" : "next_billing_date",
    }),
  }).catch(() => null);
  if (!response?.ok)
    return c.json(errorBody(requestId, "DODO_SEATS_FAILED", "Seat change was not accepted."), 502);
  // Stored seats change only when the provider webhook reports the new quantity.
  return c.json(
    {
      status: "requested",
      seats: wanted,
      effective: increase ? "immediately" : "next_billing_date",
    },
    202,
  );
}

// ---------------------------------------------------------------- webhook

type WebhookOutcome = { status: Status; body: Record<string, unknown>; error?: string };

async function webhook(c: Ctx): Promise<Response> {
  const requestId = c.get("requestId");
  const off = disabled(c);
  if (off) return off;
  const raw = await c.req.text();
  if (raw.length > MAX_BODY)
    return c.json(errorBody(requestId, "PAYLOAD_TOO_LARGE", "Webhook payload is too large."), 413);
  const eventId = c.req.header("webhook-id") ?? "";
  const signature = c.req.header("webhook-signature") ?? "";
  const timestamp = c.req.header("webhook-timestamp") ?? "";
  if (
    !/^[A-Za-z0-9_.:-]{1,128}$/.test(eventId) ||
    !signature ||
    !validTimestamp(timestamp) ||
    !(await verifyStandardWebhook(
      raw,
      eventId,
      timestamp,
      signature,
      env(c).DODO_PAYMENTS_WEBHOOK_KEY,
    ))
  ) {
    return c.json(
      errorBody(requestId, "WEBHOOK_UNAUTHORIZED", "Webhook signature was rejected."),
      401,
    );
  }
  const digest = await sha256(raw);
  const claimed = await c.env.DB.prepare(
    `INSERT INTO billing_webhook_events (dodo_event_id,event_type,payload_sha256,received_at,status)
     VALUES (?,?,?,?,'received')
     ON CONFLICT(dodo_event_id) DO UPDATE SET
       payload_sha256=excluded.payload_sha256, received_at=excluded.received_at,
       status='received', error_code=NULL
     WHERE billing_webhook_events.status = 'failed'`,
  )
    .bind(eventId, "unknown", digest, new Date().toISOString())
    .run();
  if ((claimed.meta.changes ?? 0) === 0) return c.json({ ok: true, duplicate: true });
  let outcome: WebhookOutcome;
  let type = "unknown";
  try {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      event = {};
      outcome = {
        status: 400,
        body: errorBody(requestId, "MALFORMED_PAYLOAD", "Webhook payload is invalid."),
        error: "MALFORMED_PAYLOAD",
      };
      await recordEvent(c, eventId, type, digest, "failed", outcome.error ?? null);
      return c.json(outcome.body, outcome.status);
    }
    type = typeof event.type === "string" ? event.type.slice(0, 64) : "unknown";
    outcome = await processEvent(c, event, type, eventId, digest, timestamp);
  } catch (error) {
    // H3: nothing is marked processed, so the provider's retry processes the event again.
    console.error(
      JSON.stringify({
        event: "billing.webhook_error",
        request_id: requestId,
        type,
        message: error instanceof Error ? error.message.slice(0, 200) : "error",
      }),
    );
    await recordEvent(c, eventId, type, digest, "failed", "PROCESSING_ERROR").catch(() => {});
    return c.json(
      errorBody(requestId, "WEBHOOK_PROCESSING_FAILED", "Webhook will be retried."),
      500,
    );
  }
  if (outcome.error) {
    console.warn(
      JSON.stringify({
        event: "billing.webhook_rejected",
        request_id: requestId,
        type,
        code: outcome.error,
      }),
    );
  }
  return c.json(outcome.body, outcome.status);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null;
}

export function entitlementForStatus(
  type: string,
  status: string | null,
): "active" | "grace" | "revoked" {
  const s = (status ?? "").toLowerCase();
  if (s === "active" || s === "trialing") return "active";
  if (s === "on_hold" || s === "failed" || s === "past_due") return "grace";
  if (s === "cancelled" || s === "canceled" || s === "expired" || s === "pending") return "revoked";
  // No status: derive from the allowlisted event type only.
  if (type === "subscription.active" || type === "subscription.renewed") return "active";
  if (type === "subscription.on_hold" || type === "subscription.failed") return "grace";
  return "revoked";
}

async function processEvent(
  c: Ctx,
  event: Record<string, unknown>,
  type: string,
  eventId: string,
  digest: string,
  headerTimestamp: string,
): Promise<WebhookOutcome> {
  const requestId = c.get("requestId");
  const reject = async (code: string, status: Status = 422): Promise<WebhookOutcome> => {
    await recordEvent(c, eventId, type, digest, "failed", code);
    return { status, body: errorBody(requestId, code, "Webhook event was rejected."), error: code };
  };
  if (!SUBSCRIPTION_EVENTS.has(type)) {
    const known = ACKNOWLEDGED_PREFIXES.some((p) => type.startsWith(p));
    await recordEvent(
      c,
      eventId,
      type,
      digest,
      "processed",
      known ? "ACKNOWLEDGED" : "IGNORED_EVENT_TYPE",
    );
    return { status: 200, body: { ok: true, ignored: true } };
  }
  const data = (event.data && typeof event.data === "object" ? event.data : {}) as Record<
    string,
    unknown
  >;
  const metadata = (
    data.metadata && typeof data.metadata === "object" ? data.metadata : {}
  ) as Record<string, unknown>;
  const subId = str(data.subscription_id);
  const userId = str(metadata.user_id);
  const orgId = str(metadata.org_id);
  const metaPlan = metadata.plan_code;
  const productPlan = planForProduct(c.env, data.product_id);
  if (!subId || !/^sub_[A-Za-z0-9]{4,64}$/.test(subId)) return reject("MISSING_SUBSCRIPTION");
  if (!userId || !isId(userId, "usr") || !orgId || !isId(orgId, "org"))
    return reject("MISSING_SUBSCRIPTION_METADATA");
  if (!productPlan) return reject("UNKNOWN_PRODUCT");
  // B7: product decides; metadata must agree on initial creation, except provider-side plan
  // changes or lifecycle updates for an already-recorded subscription whose plan changed.
  let planCode: PaidPlanCode = productPlan;
  if (metaPlan !== productPlan) {
    const existingSub = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM billing_subscriptions
       WHERE dodo_subscription_id = ? AND org_id = ? AND user_id = ?`,
    )
      .bind(subId, orgId, userId)
      .first<{ ok: number }>();
    const allowedPlanDrift =
      isPaidPlan(metaPlan) && (type === "subscription.plan_changed" || !!existingSub);
    if (!allowedPlanDrift) return reject("PLAN_PRODUCT_MISMATCH");
    planCode = productPlan;
  }
  const owner = await c.env.DB.prepare(
    "SELECT 1 AS ok FROM organizations WHERE id=? AND created_by_user_id=?",
  )
    .bind(orgId, userId)
    .first();
  if (!owner) return reject("ORG_OWNER_MISMATCH");

  const status = str(data.status);
  const entitlement = entitlementForStatus(type, status);
  const quantity = Number(data.quantity);
  const seatCount = planCode.startsWith("team_")
    ? Number.isInteger(quantity) && quantity >= 1
      ? Math.min(quantity, TEAM_MAX_SEATS)
      : TEAM_MIN_SEATS
    : 1;
  const eventAt = eventTime(event.timestamp, headerTimestamp);
  const periodEnd = str(data.next_billing_date) ?? str(data.current_period_end);
  const customer = data.customer && typeof data.customer === "object" ? data.customer : {};
  const customerId =
    str((customer as Record<string, unknown>).customer_id) ?? str(data.customer_id);
  const cancelAtEnd = data.cancel_at_next_billing_date === true ? 1 : 0;
  const now = new Date();
  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO billing_subscriptions
         (dodo_subscription_id,user_id,org_id,plan_code,provider_status,entitlement_status,current_period_end,
          created_at,updated_at,seats,product_id,dodo_customer_id,last_event_at,grace_until,cancel_at_period_end)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(dodo_subscription_id) DO UPDATE SET
         plan_code=excluded.plan_code, provider_status=excluded.provider_status,
         entitlement_status=excluded.entitlement_status, current_period_end=excluded.current_period_end,
         updated_at=excluded.updated_at, seats=excluded.seats, product_id=excluded.product_id,
         dodo_customer_id=COALESCE(excluded.dodo_customer_id, billing_subscriptions.dodo_customer_id),
         last_event_at=excluded.last_event_at,
         grace_until=CASE WHEN excluded.entitlement_status='grace'
           THEN COALESCE(billing_subscriptions.grace_until, excluded.grace_until) ELSE NULL END,
         cancel_at_period_end=excluded.cancel_at_period_end
       WHERE billing_subscriptions.user_id = excluded.user_id
         AND billing_subscriptions.org_id IS excluded.org_id
         AND (billing_subscriptions.last_event_at IS NULL
              OR excluded.last_event_at > billing_subscriptions.last_event_at
              OR (excluded.last_event_at = billing_subscriptions.last_event_at
                  AND (CASE excluded.entitlement_status WHEN 'revoked' THEN 3 WHEN 'grace' THEN 2 ELSE 1 END)
                    >= (CASE billing_subscriptions.entitlement_status WHEN 'revoked' THEN 3 WHEN 'grace' THEN 2 ELSE 1 END)))`,
    ).bind(
      subId,
      userId,
      orgId,
      planCode,
      status ?? type,
      entitlement,
      periodEnd,
      now.toISOString(),
      now.toISOString(),
      seatCount,
      str(data.product_id),
      customerId,
      eventAt,
      entitlement === "grace" ? graceUntil(now) : null,
      cancelAtEnd,
    ),
    eventStatement(c, eventId, type, digest, "processed", null),
  ]);
  if ((results[0]?.meta?.changes ?? 0) === 0) {
    // H4: an older (or foreign) event never overwrites newer subscription state.
    await recordEvent(c, eventId, type, digest, "processed", "STALE_EVENT");
    return { status: 200, body: { ok: true, stale: true } };
  }
  if (orgId) {
    invalidateW7LiveAggregateCache(c.env.DB, orgId);
    const v2PlanCode = planCode.startsWith("team_") ? "team" : "pro";
    const v2Interval = planCode.endsWith("_yearly") ? "yearly" : "monthly";
    const v2Status =
      entitlement === "active"
        ? (status ?? "").toLowerCase() === "trialing"
          ? "trialing"
          : "active"
        : entitlement === "grace"
          ? "dunning"
          : "cancelled";
    const nowIso = now.toISOString();
    const trialEndsIso =
      v2Status === "trialing"
        ? (periodEnd ?? new Date(now.getTime() + 14 * 86_400_000).toISOString())
        : null;
    const refundableUntilIso =
      v2Status === "active" ? new Date(now.getTime() + 14 * 86_400_000).toISOString() : null;
    try {
      await c.env.DB.prepare(
        `INSERT INTO w7_billing_subscriptions_v2 (
           org_id, dodo_subscription_id, plan_code, billing_interval, seat_quantity, status,
           trial_started_at, trial_ends_at, paid_started_at, refundable_until,
           current_period_start, current_period_end, dunning_attempt, next_retry_at,
           cancel_at_period_end, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(org_id) DO UPDATE SET
           dodo_subscription_id = excluded.dodo_subscription_id,
           plan_code = excluded.plan_code,
           billing_interval = excluded.billing_interval,
           seat_quantity = excluded.seat_quantity,
           status = excluded.status,
           trial_started_at = COALESCE(w7_billing_subscriptions_v2.trial_started_at, excluded.trial_started_at),
           trial_ends_at = COALESCE(excluded.trial_ends_at, w7_billing_subscriptions_v2.trial_ends_at),
           paid_started_at = COALESCE(w7_billing_subscriptions_v2.paid_started_at, excluded.paid_started_at),
           refundable_until = COALESCE(w7_billing_subscriptions_v2.refundable_until, excluded.refundable_until),
           current_period_start = COALESCE(w7_billing_subscriptions_v2.current_period_start, excluded.current_period_start),
           current_period_end = COALESCE(excluded.current_period_end, w7_billing_subscriptions_v2.current_period_end),
           dunning_attempt = CASE WHEN excluded.status = 'dunning' THEN MAX(1, w7_billing_subscriptions_v2.dunning_attempt) ELSE 0 END,
           cancel_at_period_end = excluded.cancel_at_period_end,
           updated_at = excluded.updated_at`,
      )
        .bind(
          orgId,
          subId,
          v2PlanCode,
          v2Interval,
          seatCount,
          v2Status,
          v2Status === "trialing" ? nowIso : null,
          trialEndsIso,
          v2Status === "active" ? nowIso : null,
          refundableUntilIso,
          nowIso,
          periodEnd,
          v2Status === "dunning" ? 1 : 0,
          cancelAtEnd,
          nowIso,
        )
        .run();
    } catch {
      // w7_billing_subscriptions_v2 absent only on pre-0101 isolated schemas.
    }
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId,
      actorType: "system",
      actorId: "dodo_webhook",
      category: "billing.event",
      action: type,
      targetType: "subscription",
      targetId: subId,
      metadata: { plan_code: planCode, entitlement, seats: seatCount },
    });
  }
  return { status: 200, body: { ok: true } };
}

function eventTime(value: unknown, headerTimestamp: string): string {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(Number(headerTimestamp) * 1000).toISOString();
}

function eventStatement(
  c: Ctx,
  eventId: string,
  type: string,
  digest: string,
  status: "processed" | "failed",
  errorCode: string | null,
) {
  const now = new Date().toISOString();
  return c.env.DB.prepare(
    `INSERT INTO billing_webhook_events (dodo_event_id,event_type,payload_sha256,received_at,processed_at,status,error_code)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(dodo_event_id) DO UPDATE SET event_type=excluded.event_type, payload_sha256=excluded.payload_sha256,
       processed_at=excluded.processed_at, status=excluded.status, error_code=excluded.error_code`,
  ).bind(eventId, type, digest, now, status === "processed" ? now : null, status, errorCode);
}

async function recordEvent(
  c: Ctx,
  eventId: string,
  type: string,
  digest: string,
  status: "processed" | "failed",
  errorCode: string | null,
) {
  await eventStatement(c, eventId, type, digest, status, errorCode).run();
}

async function readJson(c: Ctx): Promise<Record<string, unknown> | null> {
  const length = c.req.header("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > 4096)) return null;
  try {
    const value = await c.req.json();
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function validTimestamp(value: string): boolean {
  if (!/^\d{1,12}$/.test(value)) return false;
  return Math.abs(Date.now() / 1000 - Number(value)) <= WEBHOOK_TOLERANCE_SECONDS;
}

/**
 * Standard Webhooks (Dodo): HMAC-SHA256 over `${id}.${timestamp}.${body}` keyed with the
 * base64-decoded part of `whsec_<base64>` (H2). Header: space-separated `v1,<base64>`.
 */
export async function verifyStandardWebhook(
  raw: string,
  id: string,
  timestamp: string,
  header: string,
  secret?: string,
): Promise<boolean> {
  const key = webhookKeyBytes(secret);
  if (!key) return false;
  const expected = await hmac(key, `${id}.${timestamp}.${raw}`);
  let matched = false;
  for (const part of header.trim().split(/\s+/)) {
    const comma = part.indexOf(",");
    if (comma <= 0 || part.slice(0, comma) !== "v1") continue;
    try {
      if (timingSafeEqual(expected, fromBase64(part.slice(comma + 1)))) matched = true;
    } catch {
      // ignore malformed candidates
    }
  }
  return matched;
}

export function webhookKeyBytes(secret?: string): Uint8Array | null {
  const value = secret?.trim();
  if (!value) return null;
  if (value.startsWith("whsec_")) {
    try {
      const bytes = fromBase64(value.slice("whsec_".length));
      return bytes.length >= 16 ? bytes : null;
    } catch {
      return null;
    }
  }
  return new TextEncoder().encode(value);
}

async function hmac(secret: Uint8Array, value: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}
function fromBase64(value: string): Uint8Array {
  const text = atob(value);
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}
async function sha256(value: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return [...digest].map((part) => part.toString(16).padStart(2, "0")).join("");
}
function errorBody(requestId: string, code: string, message: string) {
  return { error: { code, message, request_id: requestId } };
}
