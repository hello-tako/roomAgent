import type { Context, Hono } from "hono";
import { isId } from "@ai-company/domain";
import {
  authenticateBillingActor,
  billingErrorBody,
  buildPublicPlansResponse,
  cancelSubscription,
  changeSubscriptionPlan,
  createCheckoutSession,
  createPortalSession,
  getOrgBillingSummary,
  listOrgInvoices,
  reactivateSubscription,
  refundSubscription,
  updateSubscriptionSeats,
  type BillingEnv,
} from "./billing-service";
import { handleDodoWebhook } from "./billing-webhook";
import { isUltraFlagEnabled } from "./ultra-flags";

export { DODO_API_BASES, dodoApiBase } from "./billing-service";
export {
  SUBSCRIPTION_EVENTS,
  entitlementForStatus,
  verifyStandardWebhook,
  webhookKeyBytes,
} from "./billing-webhook";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type App = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

const BILLING_MANAGERS = ["owner", "admin", "billing"] as const;

export function registerBillingRoutes(app: App): void {
  app.get("/billing/plans", (c) => plans(c));
  app.post("/billing/checkout", (c) => checkout(c, false));
  app.post("/billing/webhook", (c) => handleDodoWebhook(c, { requireBillingEnabled: true }));

  app.get("/orgs/:orgId/billing", (c) => summary(c));
  app.post("/orgs/:orgId/billing/checkout", (c) => checkout(c, true));
  app.post("/orgs/:orgId/billing/change-plan", (c) => changePlan(c));
  app.post("/orgs/:orgId/billing/seats", (c) => seats(c));
  app.post("/orgs/:orgId/billing/cancel", (c) => cancel(c));
  app.post("/orgs/:orgId/billing/reactivate", (c) => reactivate(c));
  app.post("/orgs/:orgId/billing/refund", (c) => refund(c));
  app.post("/orgs/:orgId/billing/portal", (c) => portal(c));
  app.get("/orgs/:orgId/billing/invoices", (c) => invoices(c));
}

function reqId(c: Ctx): string {
  return c.get("requestId") ?? "req_billing";
}

function reqAuth(c: Ctx) {
  return {
    authorization: c.req.header("authorization"),
    cookieHeader: c.req.header("cookie"),
    method: c.req.method,
    csrfHeader: c.req.header("x-csrf-token"),
    raw: c.req.raw,
  };
}

async function readJson(c: Ctx, allowEmpty = false): Promise<Record<string, unknown> | null> {
  const length = c.req.header("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > 16_384)) return null;
  const raw = await c.req.text();
  if (!raw.trim()) return allowEmpty ? {} : null;
  if (raw.length > 16_384) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function plans(c: Ctx): Promise<Response> {
  return c.json(buildPublicPlansResponse(c.env as BillingEnv), 200);
}

async function checkout(c: Ctx, orgScoped: boolean): Promise<Response> {
  const requestId = reqId(c);
  const body = await readJson(c);
  if (!body) {
    return c.json(billingErrorBody(requestId, "INVALID_INPUT", "Checkout body is invalid."), 400);
  }
  const orgId = orgScoped
    ? (c.req.param("orgId") ?? "")
    : typeof body.org_id === "string"
      ? body.org_id
      : "";
  if (!isId(orgId, "org")) {
    return c.json(
      billingErrorBody(
        requestId,
        orgScoped ? "NOT_FOUND" : "INVALID_INPUT",
        "Workspace is required.",
      ),
      orgScoped ? 404 : 400,
    );
  }

  const auth = await authenticateBillingActor(
    c.env,
    requestId,
    orgId,
    reqAuth(c),
    "billing.manage",
    { allowedRoles: BILLING_MANAGERS },
  );
  if (!auth.ok) return c.json(auth.outcome.body, auth.outcome.status);

  const outcome = await createCheckoutSession(c.env, requestId, {
    orgId,
    actorUserId: auth.actor.userId,
    ownerUserId: auth.ownerUserId,
    rawPlan: body.plan_code ?? body.plan ?? body.plan_tier,
    rawInterval: body.interval ?? body.billing_interval,
    rawSeats: body.seats ?? body.seat_quantity,
    rawRefCode: body.ref_code,
    callerIdempotencyKey: c.req.header("idempotency-key"),
    requireIdempotencyKey: !orgScoped,
    requireBillingEnabled: true,
    allowExtendedPlans: false,
  });
  return c.json(outcome.body, outcome.status);
}

async function summary(c: Ctx): Promise<Response> {
  const requestId = reqId(c);
  const orgId = c.req.param("orgId") ?? "";
  const auth = await authenticateBillingActor(c.env, requestId, orgId, reqAuth(c), "billing.read");
  if (!auth.ok) return c.json(auth.outcome.body, auth.outcome.status);
  const outcome = await getOrgBillingSummary(c.env, requestId, orgId, auth.actor, auth.ownerUserId);
  return c.json(outcome.body, outcome.status);
}

async function changePlan(c: Ctx): Promise<Response> {
  const requestId = reqId(c);
  const orgId = c.req.param("orgId") ?? "";
  const auth = await authenticateBillingActor(
    c.env,
    requestId,
    orgId,
    reqAuth(c),
    "billing.manage",
    { allowedRoles: BILLING_MANAGERS },
  );
  if (!auth.ok) return c.json(auth.outcome.body, auth.outcome.status);

  const body = await readJson(c);
  if (!body) {
    return c.json(billingErrorBody(requestId, "INVALID_INPUT", "Invalid JSON body."), 400);
  }
  const outcome = await changeSubscriptionPlan(c.env, requestId, {
    orgId,
    actorUserId: auth.actor.userId,
    rawPlan: body.plan_code ?? body.plan ?? body.plan_tier,
    rawInterval: body.interval ?? body.billing_interval,
    rawSeats: body.seats ?? body.seat_quantity,
    callerIdempotencyKey: c.req.header("idempotency-key"),
    requireBillingEnabled: true,
    allowExtendedPlans: false,
  });
  return c.json(outcome.body, outcome.status);
}

async function seats(c: Ctx): Promise<Response> {
  const requestId = reqId(c);
  const orgId = c.req.param("orgId") ?? "";
  const auth = await authenticateBillingActor(
    c.env,
    requestId,
    orgId,
    reqAuth(c),
    "billing.manage",
    { allowedRoles: BILLING_MANAGERS },
  );
  if (!auth.ok) return c.json(auth.outcome.body, auth.outcome.status);

  const body = await readJson(c);
  if (!body) {
    return c.json(billingErrorBody(requestId, "INVALID_INPUT", "Invalid JSON body."), 400);
  }
  const outcome = await updateSubscriptionSeats(c.env, requestId, {
    orgId,
    actorUserId: auth.actor.userId,
    rawSeats: body.seats ?? body.seat_quantity,
    callerIdempotencyKey: c.req.header("idempotency-key"),
    requireBillingEnabled: true,
  });
  return c.json(outcome.body, outcome.status);
}

async function cancel(c: Ctx): Promise<Response> {
  const requestId = reqId(c);
  const orgId = c.req.param("orgId") ?? "";
  const auth = await authenticateBillingActor(
    c.env,
    requestId,
    orgId,
    reqAuth(c),
    "billing.manage",
    { allowedRoles: BILLING_MANAGERS },
  );
  if (!auth.ok) return c.json(auth.outcome.body, auth.outcome.status);

  const body = await readJson(c, true);
  if (!body) {
    return c.json(billingErrorBody(requestId, "INVALID_INPUT", "Invalid JSON body."), 400);
  }
  const outcome = await cancelSubscription(c.env, requestId, {
    orgId,
    actorUserId: auth.actor.userId,
    cancelAtPeriodEnd:
      typeof body.cancel_at_period_end === "boolean" ? body.cancel_at_period_end : true,
    immediate: body.immediate === true,
    reason: typeof body.reason === "string" ? body.reason.slice(0, 300) : undefined,
    callerIdempotencyKey: c.req.header("idempotency-key"),
    requireBillingEnabled: true,
  });
  return c.json(outcome.body, outcome.status);
}

async function reactivate(c: Ctx): Promise<Response> {
  const requestId = reqId(c);
  const orgId = c.req.param("orgId") ?? "";
  const auth = await authenticateBillingActor(
    c.env,
    requestId,
    orgId,
    reqAuth(c),
    "billing.manage",
    { allowedRoles: BILLING_MANAGERS },
  );
  if (!auth.ok) return c.json(auth.outcome.body, auth.outcome.status);

  const outcome = await reactivateSubscription(c.env, requestId, {
    orgId,
    actorUserId: auth.actor.userId,
    callerIdempotencyKey: c.req.header("idempotency-key"),
    requireBillingEnabled: true,
  });
  return c.json(outcome.body, outcome.status);
}

async function refund(c: Ctx): Promise<Response> {
  const requestId = reqId(c);
  const orgId = c.req.param("orgId") ?? "";
  const auth = await authenticateBillingActor(
    c.env,
    requestId,
    orgId,
    reqAuth(c),
    "billing.manage",
    { ownerOnly: true },
  );
  if (!auth.ok) return c.json(auth.outcome.body, auth.outcome.status);

  const body = await readJson(c, true);
  if (!body) {
    return c.json(billingErrorBody(requestId, "INVALID_INPUT", "Invalid JSON body."), 400);
  }
  const outcome = await refundSubscription(c.env, requestId, {
    orgId,
    actorUserId: auth.actor.userId,
    invoiceId:
      typeof body.invoice_id === "string" ? body.invoice_id.trim().slice(0, 120) : undefined,
    reason: typeof body.reason === "string" ? body.reason.slice(0, 300) : undefined,
    requireBillingEnabled: true,
  });
  return c.json(outcome.body, outcome.status);
}

async function portal(c: Ctx): Promise<Response> {
  const requestId = reqId(c);
  const orgId = c.req.param("orgId") ?? "";
  const auth = await authenticateBillingActor(
    c.env,
    requestId,
    orgId,
    reqAuth(c),
    "billing.manage",
    { allowedRoles: BILLING_MANAGERS },
  );
  if (!auth.ok) return c.json(auth.outcome.body, auth.outcome.status);

  const outcome = await createPortalSession(c.env, requestId, {
    orgId,
    callerIdempotencyKey: c.req.header("idempotency-key"),
    requireBillingEnabled: true,
  });
  return c.json(outcome.body, outcome.status);
}

async function invoices(c: Ctx): Promise<Response> {
  const requestId = reqId(c);
  const orgId = c.req.param("orgId") ?? "";
  const rbacV2 = isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED");
  const auth = await authenticateBillingActor(
    c.env,
    requestId,
    orgId,
    reqAuth(c),
    "billing.read",
    rbacV2 ? { allowedRoles: BILLING_MANAGERS } : {},
  );
  if (!auth.ok) return c.json(auth.outcome.body, auth.outcome.status);

  const outcome = await listOrgInvoices(c.env, requestId, orgId);
  return c.json(outcome.body, outcome.status);
}
