import { isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { isPaidPlan, planForProduct, productForPlan } from "./billing-plans";
import { DODO_API_BASES, dodoApiBase, verifyStandardWebhook } from "./billing-route";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";

export type AppEnv = {
  Bindings: Env;
  Variables: { requestId: string };
};

type ApiApp = Hono<AppEnv>;
type Ctx = Context<AppEnv>;

export type W7PlanCode = "free" | "pro" | "team" | "business" | "enterprise";
export type W7BillingInterval = "monthly" | "yearly";
export type W7SubscriptionStatus =
  "free" | "trialing" | "active" | "past_due" | "dunning" | "cancelled" | "refunded";
export type W7OverageMetric =
  "agent_messages" | "tasks_completed" | "runner_minutes" | "storage_bytes";
export type W7BilledStatus = "disabled_off" | "recorded_preview" | "invoiced";
export type W7EntitlementResource =
  | "rooms"
  | "room"
  | "agents"
  | "agent"
  | "packs"
  | "pack"
  | "integrations"
  | "integration"
  | "history_days"
  | "task"
  | "task_step";

export interface W7DodoClient {
  syncSubscription?(input: {
    orgId: string;
    planCode: W7PlanCode;
    billingInterval: W7BillingInterval;
    seatQuantity: number;
    amountCents: number;
    action: string;
    dodoSubscriptionId?: string | null;
  }): Promise<{ dodo_subscription_id?: string; dodo_invoice_id?: string }>;
  refundPayment?(input: {
    orgId: string;
    dodoSubscriptionId: string | null;
    dodoInvoiceId: string;
    amountCents: number;
  }): Promise<{ dodo_refund_id?: string }>;
  cancelSubscription?(input: {
    orgId: string;
    dodoSubscriptionId: string | null;
    immediate: boolean;
  }): Promise<void>;
}

export interface W7MeteringBillingOptions {
  dodoClient?: W7DodoClient;
  fetcher?: typeof fetch;
}

type W7Env = Env & {
  ENV?: string;
  DODO_API_BASE?: string;
  DODO_PAYMENTS_API_KEY?: string;
  DODO_PAYMENTS_WEBHOOK_KEY?: string;
  W7_METERING_V2_ENABLED?: string;
  BILLING_OVERAGE_ENABLED?: string;
  W7_DODO_LIFECYCLE_ENABLED?: string;
  W7_ENTITLEMENTS_V2_ENABLED?: string;
  BILLING_EXTENDED_PLANS_ENABLED?: string;
  BILLING_BUSINESS_MONTHLY_CENTS?: string;
  BILLING_BUSINESS_YEARLY_CENTS?: string;
  BILLING_ENTERPRISE_MONTHLY_CENTS?: string;
  BILLING_ENTERPRISE_YEARLY_CENTS?: string;
  OVERAGE_RATE_AGENT_MESSAGE_CENTS?: string;
  OVERAGE_RATE_TASK_COMPLETED_CENTS?: string;
  OVERAGE_RATE_TASKS_COMPLETED_CENTS?: string;
  OVERAGE_RATE_RUNNER_MINUTE_CENTS?: string;
  OVERAGE_RATE_RUNNER_MINUTES_CENTS?: string;
  OVERAGE_RATE_STORAGE_BYTE_CENTS?: string;
  OVERAGE_RATE_STORAGE_BYTES_CENTS?: string;
};

interface SubscriptionV2Row {
  org_id: string;
  dodo_subscription_id: string | null;
  plan_code: W7PlanCode;
  billing_interval: W7BillingInterval;
  seat_quantity: number;
  status: W7SubscriptionStatus;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  paid_started_at: string | null;
  refundable_until: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  dunning_attempt: number;
  next_retry_at: string | null;
  cancel_at_period_end: number;
  updated_at: string;
}

interface InvoiceRow {
  id: string;
  org_id: string;
  dodo_invoice_id: string;
  plan_code: string;
  billing_interval: W7BillingInterval;
  seat_quantity: number;
  amount_cents: number;
  currency: string;
  status: "trialing" | "paid" | "payment_failed" | "dunning" | "refunded" | "cancelled";
  reason: string;
  trial_ends_at: string | null;
  refundable_until: string | null;
  refunded_cents: number;
  created_at: string;
  updated_at: string;
}

interface UsageMeterRow {
  org_id: string;
  period_ym: string;
  agent_messages: number;
  tasks_completed: number;
  runner_minutes: number;
  storage_bytes: number;
  packs_installed: number;
  integrations_active: number;
  updated_at: string;
}

interface OverageLedgerRow {
  id: string;
  org_id: string;
  period_ym: string;
  metric: W7OverageMetric;
  included_units: number;
  used_units: number;
  overage_units: number;
  unit_rate_cents: number;
  estimated_cents: number;
  billed_status: W7BilledStatus;
  created_at: string;
}

export interface W7PlanSpec {
  plan_code: W7PlanCode;
  monthly_cents: number;
  yearly_cents: number;
  currency: "USD";
  seat_based: boolean;
  min_seats: number;
  max_seats: number;
  trial_days: number;
  refund_days: number;
  extended: boolean;
  limits: {
    rooms: number | null;
    agents_base: number | null;
    agents_per_seat: boolean;
    history_days: number;
    packs: number | null;
    integrations: number | null;
  };
  quotas: {
    agent_messages: number;
    agent_messages_per_seat: boolean;
    tasks_completed: number;
    tasks_completed_per_seat: boolean;
    runner_minutes: number;
    runner_minutes_per_seat: boolean;
    storage_bytes: number;
    storage_bytes_per_seat: boolean;
    packs_installed: number | null;
    integrations_active: number | null;
  };
}

const DAY_MS = 86_400_000;
const TRIAL_DAYS = 14;
const REFUND_DAYS = 14;
const GRACE_DAYS = 7;
const MAX_WEBHOOK_BODY = 128_000;
const WEBHOOK_TOLERANCE_SECONDS = 300;
const PERIOD_YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const EXTENDED_PLANS = new Set<W7PlanCode>(["business", "enterprise"]);
const OVERAGE_METRICS: readonly W7OverageMetric[] = [
  "agent_messages",
  "tasks_completed",
  "runner_minutes",
  "storage_bytes",
];
const ACTIVE_TASK_STATES = new Set([
  "CREATED",
  "QUEUED",
  "DELIVERED",
  "ACKNOWLEDGED",
  "WORKING",
  "SUBMITTED",
  "REVIEW",
  "REVISION",
  "APPROVED",
  "PAUSED",
  "BLOCKED",
]);

const recordMeterSchema = z
  .object({
    period_ym: z.string().regex(PERIOD_YM_RE, "period_ym must be YYYY-MM").optional(),
    agent_messages: z.number().int().min(0).max(10_000_000).optional().default(0),
    tasks_completed: z.number().int().min(0).max(10_000_000).optional().default(0),
    runner_minutes: z.number().finite().min(0).max(10_000_000).optional().default(0),
    storage_bytes: z.number().int().min(0).max(10_000_000_000_000).optional().default(0),
    packs_installed: z.number().int().min(0).max(100_000).optional().default(0),
    integrations_active: z.number().int().min(0).max(100_000).optional().default(0),
  })
  .refine(
    (v) =>
      v.agent_messages > 0 ||
      v.tasks_completed > 0 ||
      v.runner_minutes > 0 ||
      v.storage_bytes > 0 ||
      v.packs_installed > 0 ||
      v.integrations_active > 0,
    { message: "At least one positive usage delta is required." },
  );

const trialSchema = z.object({
  plan_code: z.enum(["pro", "team", "business", "enterprise"]).optional().default("pro"),
  billing_interval: z.enum(["monthly", "yearly"]).optional().default("monthly"),
  seat_quantity: z.number().int().min(1).max(1000).optional(),
});

const subscriptionSchema = z.object({
  plan_code: z.enum(["free", "pro", "team", "business", "enterprise"]),
  billing_interval: z.enum(["monthly", "yearly"]).optional(),
  seat_quantity: z.number().int().min(1).max(1000).optional(),
  action: z
    .enum(["activate", "change_plan", "change_interval", "update_seats"])
    .optional()
    .default("activate"),
});

class DodoUpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DodoUpstreamError";
  }
}

function resolveDodoApiKey(env: W7Env, base: string | null): string | null {
  if (!base) return null;
  const key = env.DODO_PAYMENTS_API_KEY?.trim();
  if (!key) return null;
  if (key.startsWith("dodo_test_") && base !== DODO_API_BASES.test) return null;
  if (key.startsWith("dodo_live_") && base !== DODO_API_BASES.live) return null;
  return key;
}

function w7DodoProductId(
  env: W7Env,
  planCode: W7PlanCode,
  interval: W7BillingInterval,
): string | null {
  if (planCode === "pro" || planCode === "team") {
    const code = `${planCode}_${interval}`;
    if (isPaidPlan(code)) {
      return productForPlan(env, code);
    }
  }
  const extKey = `DODO_PRODUCT_${planCode.toUpperCase()}_${interval.toUpperCase()}`;
  const raw = (env as unknown as Record<string, unknown>)[extKey];
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function createHttpDodoClient(env: W7Env, fetcher: typeof fetch): W7DodoClient | null {
  const base = dodoApiBase(env);
  const key = resolveDodoApiKey(env, base);
  if (!base || !key) return null;

  return {
    async syncSubscription({
      orgId,
      planCode,
      billingInterval,
      seatQuantity,
      action,
      dodoSubscriptionId,
    }) {
      const productId = w7DodoProductId(env, planCode, billingInterval);
      if (!productId) {
        throw new DodoUpstreamError(
          `Dodo product id is not configured for ${planCode}_${billingInterval}.`,
        );
      }
      const url =
        action !== "activate" &&
        dodoSubscriptionId &&
        /^sub_[A-Za-z0-9_-]+$/.test(dodoSubscriptionId)
          ? `${base}/subscriptions/${encodeURIComponent(dodoSubscriptionId)}/change-plan`
          : `${base}/subscriptions`;
      const res = await fetcher(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          product_id: productId,
          quantity: seatQuantity,
          billing_currency: "USD",
          metadata: { org_id: orgId, plan_code: planCode, billing_interval: billingInterval },
        }),
      });
      if (!res.ok) {
        throw new DodoUpstreamError(`Dodo subscription sync returned HTTP ${res.status}.`);
      }
      const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const subId =
        typeof payload?.subscription_id === "string" && payload.subscription_id.trim()
          ? payload.subscription_id.trim()
          : (dodoSubscriptionId ?? undefined);
      if (!subId) {
        throw new DodoUpstreamError("Dodo response omitted subscription_id.");
      }
      const invId =
        typeof payload?.invoice_id === "string" && payload.invoice_id.trim()
          ? payload.invoice_id.trim()
          : typeof payload?.payment_id === "string" && payload.payment_id.trim()
            ? payload.payment_id.trim()
            : undefined;
      return { dodo_subscription_id: subId, dodo_invoice_id: invId };
    },
    async refundPayment({ orgId, dodoSubscriptionId, dodoInvoiceId, amountCents }) {
      const res = await fetcher(`${base}/refunds`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          payment_id: dodoInvoiceId,
          amount: amountCents,
          reason: "customer_requested",
          metadata: { org_id: orgId, dodo_subscription_id: dodoSubscriptionId ?? "" },
        }),
      });
      if (!res.ok) {
        throw new DodoUpstreamError(`Dodo refund returned HTTP ${res.status}.`);
      }
      const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      return {
        dodo_refund_id: typeof payload?.refund_id === "string" ? payload.refund_id : undefined,
      };
    },
    async cancelSubscription({ dodoSubscriptionId, immediate }) {
      if (!dodoSubscriptionId || !/^sub_[A-Za-z0-9_-]+$/.test(dodoSubscriptionId)) {
        return;
      }
      const res = await fetcher(`${base}/subscriptions/${encodeURIComponent(dodoSubscriptionId)}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(
          immediate ? { status: "cancelled" } : { cancel_at_next_billing_date: true },
        ),
      });
      if (!res.ok) {
        throw new DodoUpstreamError(`Dodo subscription cancel returned HTTP ${res.status}.`);
      }
    },
  };
}

const cancelSchema = z.object({
  immediate: z.boolean().optional(),
  cancel_at_period_end: z.boolean().optional().default(false),
  reason: z.string().trim().max(300).optional(),
});

const refundSchema = z.object({
  invoice_id: z.string().trim().min(1).max(120).optional(),
  reason: z.string().trim().max(300).optional(),
});

const entitlementCheckSchema = z.object({
  resource: z.enum([
    "rooms",
    "room",
    "agents",
    "agent",
    "packs",
    "pack",
    "integrations",
    "integration",
    "history_days",
    "task",
    "task_step",
  ]),
  in_flight: z.boolean().optional().default(false),
  task_id: z.string().trim().min(1).max(120).optional(),
});

function envInt(raw: unknown, fallback: number): number {
  if (typeof raw !== "string" && typeof raw !== "number") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function getPlanSpec(env: W7Env, plan: W7PlanCode): W7PlanSpec {
  switch (plan) {
    case "free":
      return {
        plan_code: "free",
        monthly_cents: 0,
        yearly_cents: 0,
        currency: "USD",
        seat_based: false,
        min_seats: 1,
        max_seats: 1,
        trial_days: 0,
        refund_days: 0,
        extended: false,
        limits: {
          rooms: 2,
          agents_base: 3,
          agents_per_seat: false,
          history_days: 7,
          packs: 2,
          integrations: 1,
        },
        quotas: {
          agent_messages: 1000,
          agent_messages_per_seat: false,
          tasks_completed: 100,
          tasks_completed_per_seat: false,
          runner_minutes: 60,
          runner_minutes_per_seat: false,
          storage_bytes: 100 * 1024 * 1024,
          storage_bytes_per_seat: false,
          packs_installed: 2,
          integrations_active: 1,
        },
      };
    case "pro":
      return {
        plan_code: "pro",
        monthly_cents: 800,
        yearly_cents: 8000,
        currency: "USD",
        seat_based: false,
        min_seats: 1,
        max_seats: 1,
        trial_days: TRIAL_DAYS,
        refund_days: REFUND_DAYS,
        extended: false,
        limits: {
          rooms: 10,
          agents_base: 10,
          agents_per_seat: false,
          history_days: 90,
          packs: 8,
          integrations: 5,
        },
        quotas: {
          agent_messages: 30000,
          agent_messages_per_seat: false,
          tasks_completed: 2000,
          tasks_completed_per_seat: false,
          runner_minutes: 600,
          runner_minutes_per_seat: false,
          storage_bytes: 5 * 1024 * 1024 * 1024,
          storage_bytes_per_seat: false,
          packs_installed: 8,
          integrations_active: 5,
        },
      };
    case "team":
      return {
        plan_code: "team",
        monthly_cents: 2000,
        yearly_cents: 20000,
        currency: "USD",
        seat_based: true,
        min_seats: 1,
        max_seats: 1000,
        trial_days: TRIAL_DAYS,
        refund_days: REFUND_DAYS,
        extended: false,
        limits: {
          rooms: null,
          agents_base: 25,
          agents_per_seat: true,
          history_days: 365,
          packs: null,
          integrations: null,
        },
        quotas: {
          agent_messages: 100000,
          agent_messages_per_seat: true,
          tasks_completed: 10000,
          tasks_completed_per_seat: true,
          runner_minutes: 2000,
          runner_minutes_per_seat: true,
          storage_bytes: 25 * 1024 * 1024 * 1024,
          storage_bytes_per_seat: true,
          packs_installed: null,
          integrations_active: null,
        },
      };
    case "business":
      return {
        plan_code: "business",
        monthly_cents: envInt(env.BILLING_BUSINESS_MONTHLY_CENTS, 4900),
        yearly_cents: envInt(env.BILLING_BUSINESS_YEARLY_CENTS, 49000),
        currency: "USD",
        seat_based: true,
        min_seats: 1,
        max_seats: 1000,
        trial_days: TRIAL_DAYS,
        refund_days: REFUND_DAYS,
        extended: true,
        limits: {
          rooms: null,
          agents_base: null,
          agents_per_seat: false,
          history_days: 365,
          packs: null,
          integrations: null,
        },
        quotas: {
          agent_messages: 500000,
          agent_messages_per_seat: true,
          tasks_completed: 50000,
          tasks_completed_per_seat: true,
          runner_minutes: 10000,
          runner_minutes_per_seat: true,
          storage_bytes: 100 * 1024 * 1024 * 1024,
          storage_bytes_per_seat: true,
          packs_installed: null,
          integrations_active: null,
        },
      };
    case "enterprise":
      return {
        plan_code: "enterprise",
        monthly_cents: envInt(env.BILLING_ENTERPRISE_MONTHLY_CENTS, 9900),
        yearly_cents: envInt(env.BILLING_ENTERPRISE_YEARLY_CENTS, 99000),
        currency: "USD",
        seat_based: true,
        min_seats: 1,
        max_seats: 1000,
        trial_days: TRIAL_DAYS,
        refund_days: REFUND_DAYS,
        extended: true,
        limits: {
          rooms: null,
          agents_base: null,
          agents_per_seat: false,
          history_days: 730,
          packs: null,
          integrations: null,
        },
        quotas: {
          agent_messages: 2000000,
          agent_messages_per_seat: true,
          tasks_completed: 200000,
          tasks_completed_per_seat: true,
          runner_minutes: 50000,
          runner_minutes_per_seat: true,
          storage_bytes: 500 * 1024 * 1024 * 1024,
          storage_bytes_per_seat: true,
          packs_installed: null,
          integrations_active: null,
        },
      };
  }
}

function isExtendedPlansEnabled(env: Env): boolean {
  return isUltraFlagEnabled(env, "BILLING_EXTENDED_PLANS_ENABLED");
}

function isOverageEnabled(env: Env): boolean {
  return isUltraFlagEnabled(env, "BILLING_OVERAGE_ENABLED");
}

function computePlanAmountCents(
  env: W7Env,
  planCode: W7PlanCode,
  interval: W7BillingInterval,
  seatQuantity: number,
): number {
  const spec = getPlanSpec(env, planCode);
  const unitCents = interval === "yearly" ? spec.yearly_cents : spec.monthly_cents;
  return spec.seat_based ? unitCents * seatQuantity : unitCents;
}

function overageRateCentsFor(env: W7Env, metric: W7OverageMetric): number {
  if (!isOverageEnabled(env)) return 0;
  switch (metric) {
    case "agent_messages":
      return envInt(env.OVERAGE_RATE_AGENT_MESSAGE_CENTS, 1);
    case "tasks_completed":
      return envInt(
        env.OVERAGE_RATE_TASK_COMPLETED_CENTS ?? env.OVERAGE_RATE_TASKS_COMPLETED_CENTS,
        5,
      );
    case "runner_minutes":
      return envInt(
        env.OVERAGE_RATE_RUNNER_MINUTE_CENTS ?? env.OVERAGE_RATE_RUNNER_MINUTES_CENTS,
        2,
      );
    case "storage_bytes":
      return envInt(env.OVERAGE_RATE_STORAGE_BYTE_CENTS ?? env.OVERAGE_RATE_STORAGE_BYTES_CENTS, 0);
  }
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 502 | 503,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  return c.json(
    {
      ...extra,
      error: {
        code,
        message,
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}

async function readJsonBody(c: Ctx): Promise<Record<string, unknown> | null> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  if (raw.length > 65_536) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

type ResolvedW7Actor = {
  orgId: string;
  actorType: "human" | "employee";
  actorId: string;
  role: string;
};

async function resolveW7Actor(
  c: Ctx,
  options: {
    requireHuman?: boolean;
    allowedHumanRoles?: readonly string[];
    employeeScopes?: readonly string[];
  } = {},
): Promise<ResolvedW7Actor | Response> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
  }
  const org = await c.env.DB.prepare(
    `SELECT created_by_user_id, status FROM organizations WHERE id = ? LIMIT 1`,
  )
    .bind(orgId)
    .first<{ created_by_user_id: string; status: string }>();
  if (!org || org.status !== "active") {
    return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
  }

  const scopes = options.employeeScopes?.length ? options.employeeScopes : ["room.read"];
  const cookieCtx = {
    cookieHeader: c.req.header("cookie"),
    method: c.req.method,
    csrfHeader: c.req.header("x-csrf-token"),
  };
  let auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    scopes[0]!,
    cookieCtx,
  );
  if (auth.decision !== "ALLOW" && auth.reason === "NO_SCOPE" && scopes.length > 1) {
    for (let i = 1; i < scopes.length; i += 1) {
      const next = await resolveHttpPrincipal(
        c.env,
        orgId,
        c.req.header("authorization"),
        c.req.header("x-employee-id"),
        scopes[i]!,
        cookieCtx,
      );
      if (next.decision === "ALLOW") {
        auth = next;
        break;
      }
    }
  }

  if (auth.decision !== "ALLOW" || !auth.actorType || !auth.actorId) {
    if (auth.reason === "TENANT_BOUNDARY") {
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    if (auth.reason === "CSRF_INVALID") {
      return jsonErr(c, 403, "CSRF_INVALID", "CSRF verification failed.");
    }
    if (auth.reason === "SESSION_INVALID" || auth.reason === "SESSION_EXPIRED") {
      return jsonErr(c, 401, "SESSION_INVALID", "Authentication failed.");
    }
    return jsonErr(c, 403, "FORBIDDEN", "Permission denied.");
  }

  if (options.requireHuman && auth.actorType !== "human") {
    return jsonErr(c, 403, "FORBIDDEN", "Human authentication is required.");
  }

  if (auth.actorType === "employee") {
    const emp = await c.env.DB.prepare(
      `SELECT status FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(orgId, auth.actorId)
      .first<{ status: string }>();
    if (!emp || emp.status !== "active") {
      return jsonErr(c, 403, "FORBIDDEN", "Employee is inactive.");
    }
    return { orgId, actorType: "employee", actorId: auth.actorId, role: "employee" };
  }

  const [w7RoleRow, membershipRow] = await Promise.all([
    c.env.DB.prepare(
      `SELECT role, status FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(orgId, auth.actorId)
      .first<{ role: string; status: string }>(),
    c.env.DB.prepare(
      `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(orgId, auth.actorId)
      .first<{ role: string; status: string }>(),
  ]);

  let role: string | null = null;
  if (w7RoleRow) {
    if (w7RoleRow.status !== "active") {
      return jsonErr(c, 403, "FORBIDDEN", "Organization role binding is revoked.");
    }
    role = w7RoleRow.role;
  } else if (org.created_by_user_id === auth.actorId) {
    role = "owner";
  } else if (membershipRow) {
    if (membershipRow.status !== "active") {
      return jsonErr(c, 403, "FORBIDDEN", "Organization membership is inactive.");
    }
    role = membershipRow.role;
  } else {
    const perm = await c.env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
      orgId,
      actorType: "human",
      actorId: auth.actorId,
    });
    if (perm.decision === "ALLOW" && perm.roles[0]) {
      role = perm.roles[0];
    }
  }

  if (!role) {
    return jsonErr(c, 403, "FORBIDDEN", "Actor is not an active member of this organization.");
  }

  if (options.allowedHumanRoles && !options.allowedHumanRoles.includes(role)) {
    return jsonErr(c, 403, "FORBIDDEN", "Insufficient role for this operation.");
  }

  return { orgId, actorType: "human", actorId: auth.actorId, role };
}

async function getSubscriptionRow(
  db: D1Database,
  orgId: string,
): Promise<SubscriptionV2Row | null> {
  return db
    .prepare(`SELECT * FROM w7_billing_subscriptions_v2 WHERE org_id = ? LIMIT 1`)
    .bind(orgId)
    .first<SubscriptionV2Row>();
}

function defaultFreeSubscription(orgId: string, nowIso: string): SubscriptionV2Row {
  return {
    org_id: orgId,
    dodo_subscription_id: null,
    plan_code: "free",
    billing_interval: "monthly",
    seat_quantity: 1,
    status: "free",
    trial_started_at: null,
    trial_ends_at: null,
    paid_started_at: null,
    refundable_until: null,
    current_period_start: null,
    current_period_end: null,
    dunning_attempt: 0,
    next_retry_at: null,
    cancel_at_period_end: 0,
    updated_at: nowIso,
  };
}

function resolveEffectivePlanState(
  sub: SubscriptionV2Row | null,
  now = new Date(),
): {
  planCode: W7PlanCode;
  status: W7SubscriptionStatus;
  seatQuantity: number;
  graceActive: boolean;
} {
  if (!sub) {
    return { planCode: "free", status: "free", seatQuantity: 1, graceActive: false };
  }
  const nowIso = now.toISOString();
  const seats = Math.max(1, Number(sub.seat_quantity) || 1);
  if (sub.status === "active") {
    if (sub.current_period_end) {
      const periodEndMs = Date.parse(sub.current_period_end);
      if (Number.isFinite(periodEndMs)) {
        if (sub.cancel_at_period_end === 1 && now.getTime() > periodEndMs) {
          return { planCode: "free", status: "cancelled", seatQuantity: 1, graceActive: false };
        }
        if (now.getTime() > periodEndMs + GRACE_DAYS * DAY_MS) {
          return { planCode: "free", status: "past_due", seatQuantity: 1, graceActive: false };
        }
      }
    }
    return { planCode: sub.plan_code, status: sub.status, seatQuantity: seats, graceActive: false };
  }
  if (sub.status === "trialing") {
    if (!sub.trial_ends_at || sub.trial_ends_at > nowIso) {
      return {
        planCode: sub.plan_code,
        status: "trialing",
        seatQuantity: seats,
        graceActive: false,
      };
    }
    return { planCode: "free", status: "trialing", seatQuantity: 1, graceActive: false };
  }
  if (sub.status === "dunning" || sub.status === "past_due") {
    const updatedMs = Date.parse(sub.updated_at);
    const graceExpired =
      Number.isFinite(updatedMs) && now.getTime() - updatedMs > GRACE_DAYS * DAY_MS;
    if (!graceExpired) {
      return {
        planCode: sub.plan_code,
        status: sub.status,
        seatQuantity: seats,
        graceActive: true,
      };
    }
    return { planCode: "free", status: sub.status, seatQuantity: 1, graceActive: false };
  }
  return { planCode: "free", status: sub.status, seatQuantity: 1, graceActive: false };
}

function effectiveQuotas(env: W7Env, planCode: W7PlanCode, seats: number) {
  const spec = getPlanSpec(env, planCode);
  return {
    agent_messages: spec.quotas.agent_messages_per_seat
      ? spec.quotas.agent_messages * seats
      : spec.quotas.agent_messages,
    tasks_completed: spec.quotas.tasks_completed_per_seat
      ? spec.quotas.tasks_completed * seats
      : spec.quotas.tasks_completed,
    runner_minutes: spec.quotas.runner_minutes_per_seat
      ? spec.quotas.runner_minutes * seats
      : spec.quotas.runner_minutes,
    storage_bytes: spec.quotas.storage_bytes_per_seat
      ? spec.quotas.storage_bytes * seats
      : spec.quotas.storage_bytes,
    packs_installed: spec.quotas.packs_installed,
    integrations_active: spec.quotas.integrations_active,
    rooms: spec.limits.rooms,
    agents:
      spec.limits.agents_base === null
        ? null
        : spec.limits.agents_per_seat
          ? spec.limits.agents_base * seats
          : spec.limits.agents_base,
    history_days: spec.limits.history_days,
  };
}

async function computeLiveAggregates(db: D1Database, orgId: string, periodYm: string) {
  const nowIso = new Date().toISOString();
  const [roomsRow, tasksRow, packsRow, chatRow, toolRow, employeesRow, sessionsRow, storageRow] =
    await Promise.all([
      db
        .prepare(`SELECT COUNT(*) AS n FROM rooms WHERE org_id = ? AND status = 'active'`)
        .bind(orgId)
        .first<{ n: number }>(),
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM tasks WHERE org_id = ? AND state = 'COMPLETED' AND substr(updated_at, 1, 7) = ?`,
        )
        .bind(orgId, periodYm)
        .first<{ n: number }>(),
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM w4_pack_installations WHERE org_id = ? AND status = 'active'`,
        )
        .bind(orgId)
        .first<{ n: number }>(),
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM w5_chat_connectors WHERE org_id = ? AND status = 'active'`,
        )
        .bind(orgId)
        .first<{ n: number }>(),
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM w5_tool_connectors WHERE org_id = ? AND status = 'active'`,
        )
        .bind(orgId)
        .first<{ n: number }>(),
      db
        .prepare(`SELECT COUNT(*) AS n FROM employees WHERE org_id = ? AND status = 'active'`)
        .bind(orgId)
        .first<{ n: number }>(),
      db
        .prepare(
          `SELECT COUNT(DISTINCT employee_id) AS n FROM runtime_sessions WHERE org_id = ? AND revoked_at IS NULL AND expires_at > ?`,
        )
        .bind(orgId, nowIso)
        .first<{ n: number }>(),
      db
        .prepare(`SELECT COALESCE(SUM(size), 0) AS bytes FROM artifact_versions WHERE org_id = ?`)
        .bind(orgId)
        .first<{ bytes: number }>(),
    ]);

  const chatConnectors = Number(chatRow?.n ?? 0);
  const toolConnectors = Number(toolRow?.n ?? 0);
  return {
    rooms_active: Number(roomsRow?.n ?? 0),
    agents_active: Math.max(Number(employeesRow?.n ?? 0), Number(sessionsRow?.n ?? 0)),
    tasks_completed: Number(tasksRow?.n ?? 0),
    packs_installed: Number(packsRow?.n ?? 0),
    integrations_active: chatConnectors + toolConnectors,
    chat_connectors_active: chatConnectors,
    tool_connectors_active: toolConnectors,
    storage_bytes: Number(storageRow?.bytes ?? 0),
  };
}

function utilizationPct(used: number, limit: number | null): number | null {
  if (limit === null) return null;
  if (limit <= 0) return used > 0 ? 100 : 0;
  return Math.round((used / limit) * 10000) / 100;
}

function computeOveragePreview(
  env: W7Env,
  usage: Record<W7OverageMetric, number>,
  quotas: ReturnType<typeof effectiveQuotas>,
) {
  const enabled = isOverageEnabled(env);
  const billedStatus: W7BilledStatus = enabled ? "recorded_preview" : "disabled_off";
  const items = OVERAGE_METRICS.map((metric) => {
    const included = quotas[metric];
    const used = usage[metric];
    const overageUnits = Math.max(0, used - included);
    const unitRateCents = enabled ? overageRateCentsFor(env, metric) : 0;
    const estimatedCents = enabled ? Math.round(overageUnits * unitRateCents) : 0;
    return {
      metric,
      included_units: included,
      used_units: used,
      overage_units: overageUnits,
      unit_rate_cents: unitRateCents,
      estimated_cents: estimatedCents,
      billed_status: billedStatus,
    };
  });
  const totalEstimatedCents = enabled
    ? items.reduce((sum, item) => sum + item.estimated_cents, 0)
    : 0;
  return {
    overage_enabled: enabled,
    estimated_cents: totalEstimatedCents,
    billed_status: billedStatus,
    items,
  };
}

function normalizeResource(
  resource: W7EntitlementResource,
): "rooms" | "agents" | "packs" | "integrations" | "history_days" | "task" {
  switch (resource) {
    case "room":
    case "rooms":
      return "rooms";
    case "agent":
    case "agents":
      return "agents";
    case "pack":
    case "packs":
      return "packs";
    case "integration":
    case "integrations":
      return "integrations";
    case "history_days":
      return "history_days";
    case "task":
    case "task_step":
      return "task";
  }
}

function recommendedUpgradePlan(
  env: W7Env,
  currentPlan: W7PlanCode,
  resource: "rooms" | "agents" | "packs" | "integrations",
  currentUsage: number,
): W7PlanCode {
  if (currentPlan === "free") {
    const pro = getPlanSpec(env, "pro");
    const proLimit =
      resource === "rooms"
        ? pro.limits.rooms
        : resource === "agents"
          ? pro.limits.agents_base
          : resource === "packs"
            ? pro.limits.packs
            : pro.limits.integrations;
    if (proLimit !== null && currentUsage >= proLimit) return "team";
    return "pro";
  }
  if (currentPlan === "pro") return "team";
  if (currentPlan === "team" && isExtendedPlansEnabled(env)) return "business";
  return "team";
}

export async function allowInFlightWorkCompletion(
  env: Env,
  orgId: string,
  taskId: string,
): Promise<
  | { allow: true; in_flight: true; task_id: string; grace_reason: "IN_FLIGHT_WORK_EXEMPT" }
  | { allow: false; reason: "NOT_FOUND" | "INVALID_INPUT" }
> {
  if (!isId(orgId, "org") || !taskId.trim()) {
    return { allow: false, reason: "INVALID_INPUT" };
  }
  const taskRow = await env.DB.prepare(`SELECT org_id, state FROM tasks WHERE id = ? LIMIT 1`)
    .bind(taskId)
    .first<{ org_id: string; state: string }>();
  if (taskRow) {
    if (taskRow.org_id === orgId && ACTIVE_TASK_STATES.has(taskRow.state)) {
      return {
        allow: true,
        in_flight: true,
        task_id: taskId,
        grace_reason: "IN_FLIGHT_WORK_EXEMPT",
      };
    }
    return { allow: false, reason: "NOT_FOUND" };
  }
  const stepRow = await env.DB.prepare(
    `SELECT org_id, status FROM w4_pack_step_runs WHERE id = ? LIMIT 1`,
  )
    .bind(taskId)
    .first<{ org_id: string; status: string }>();
  if (
    stepRow &&
    stepRow.org_id === orgId &&
    (stepRow.status === "running" || stepRow.status === "pending_approval")
  ) {
    return { allow: true, in_flight: true, task_id: taskId, grace_reason: "IN_FLIGHT_WORK_EXEMPT" };
  }
  return { allow: false, reason: "NOT_FOUND" };
}

export type W7EntitlementEvaluation =
  | {
      allow: true;
      enforced: boolean;
      current_plan: W7PlanCode;
      resource: string;
      limit: number | null;
      current_usage: number;
      grace_reason?: "IN_FLIGHT_WORK_EXEMPT";
    }
  | {
      allow: false;
      code: "UPGRADE_REQUIRED" | "ORG_ABUSE_LOCKED";
      current_plan: W7PlanCode;
      recommended_plan: W7PlanCode;
      resource: string;
      limit: number;
      current_usage: number;
      upgrade_url: "/app/commercial";
    };

export async function evaluateW7ResourceCreation(
  env: Env,
  orgId: string,
  resource: W7EntitlementResource,
  options: { in_flight?: boolean; task_id?: string; now?: Date } = {},
): Promise<W7EntitlementEvaluation> {
  const normalized = normalizeResource(resource);
  const w7Env = env as W7Env;
  const sub = await getSubscriptionRow(env.DB, orgId);
  const effective = resolveEffectivePlanState(sub, options.now ?? new Date());

  if (options.in_flight && normalized === "task" && options.task_id) {
    const flight = await allowInFlightWorkCompletion(env, orgId, options.task_id);
    if (flight.allow) {
      return {
        allow: true,
        enforced: isUltraFlagEnabled(env, "W7_ENTITLEMENTS_V2_ENABLED"),
        current_plan: effective.planCode,
        resource: normalized,
        limit: null,
        current_usage: 0,
        grace_reason: "IN_FLIGHT_WORK_EXEMPT",
      };
    }
  }

  if (!isUltraFlagEnabled(env, "W7_ENTITLEMENTS_V2_ENABLED")) {
    return {
      allow: true,
      enforced: false,
      current_plan: effective.planCode,
      resource: normalized,
      limit: null,
      current_usage: 0,
    };
  }

  if (await isOrgAbuseLocked(env.DB, orgId)) {
    return {
      allow: false,
      code: "ORG_ABUSE_LOCKED",
      current_plan: effective.planCode,
      recommended_plan: effective.planCode,
      resource: normalized,
      limit: 0,
      current_usage: 0,
      upgrade_url: "/app/commercial",
    };
  }

  if (normalized === "task") {
    return {
      allow: true,
      enforced: true,
      current_plan: effective.planCode,
      resource: normalized,
      limit: null,
      current_usage: 0,
    };
  }

  const quotas = effectiveQuotas(w7Env, effective.planCode, effective.seatQuantity);

  if (normalized === "history_days") {
    return {
      allow: true,
      enforced: true,
      current_plan: effective.planCode,
      resource: normalized,
      limit: quotas.history_days,
      current_usage: 0,
    };
  }

  const periodYm = (options.now ?? new Date()).toISOString().slice(0, 7);
  const live = await computeLiveAggregates(env.DB, orgId, periodYm);

  const usageMap: Record<"rooms" | "agents" | "packs" | "integrations", number> = {
    rooms: live.rooms_active,
    agents: live.agents_active,
    packs: live.packs_installed,
    integrations: live.integrations_active,
  };
  const limitMap: Record<"rooms" | "agents" | "packs" | "integrations", number | null> = {
    rooms: quotas.rooms,
    agents: quotas.agents,
    packs: quotas.packs_installed,
    integrations: quotas.integrations_active,
  };

  const currentUsage = usageMap[normalized];
  const limit = limitMap[normalized];

  if (limit === null || currentUsage < limit) {
    return {
      allow: true,
      enforced: true,
      current_plan: effective.planCode,
      resource: normalized,
      limit,
      current_usage: currentUsage,
    };
  }

  return {
    allow: false,
    code: "UPGRADE_REQUIRED",
    current_plan: effective.planCode,
    recommended_plan: recommendedUpgradePlan(w7Env, effective.planCode, normalized, currentUsage),
    resource: normalized,
    limit,
    current_usage: currentUsage,
    upgrade_url: "/app/commercial",
  };
}

export function registerW7MeteringBillingRoutes(
  app: ApiApp,
  options: W7MeteringBillingOptions = {},
): void {
  // ------------------------------------------------------------------ W7-1 Metering
  app.use("/orgs/:orgId/metering", requireUltraFlag("W7_METERING_V2_ENABLED"));
  app.use("/orgs/:orgId/metering/*", requireUltraFlag("W7_METERING_V2_ENABLED"));

  app.get("/orgs/:orgId/metering", async (c) => {
    const actor = await resolveW7Actor(c, {
      requireHuman: true,
      allowedHumanRoles: ["owner", "admin", "member", "billing", "viewer"],
    });
    if (actor instanceof Response) return actor;

    const periodYm = c.req.query("period_ym") ?? new Date().toISOString().slice(0, 7);
    if (!PERIOD_YM_RE.test(periodYm)) {
      return jsonErr(c, 400, "INVALID_PERIOD", "period_ym must be YYYY-MM.");
    }

    const w7Env = c.env as W7Env;
    const [meterRow, subRow, live, ledgerRows] = await Promise.all([
      c.env.DB.prepare(`SELECT * FROM w7_usage_meters WHERE org_id = ? AND period_ym = ? LIMIT 1`)
        .bind(actor.orgId, periodYm)
        .first<UsageMeterRow>(),
      getSubscriptionRow(c.env.DB, actor.orgId),
      computeLiveAggregates(c.env.DB, actor.orgId, periodYm),
      c.env.DB.prepare(
        `SELECT * FROM w7_overage_ledger WHERE org_id = ? AND period_ym = ? ORDER BY created_at DESC LIMIT 50`,
      )
        .bind(actor.orgId, periodYm)
        .all<OverageLedgerRow>(),
    ]);

    const effective = resolveEffectivePlanState(subRow);
    const quotas = effectiveQuotas(w7Env, effective.planCode, effective.seatQuantity);

    const mergedUsage = {
      agent_messages: Number(meterRow?.agent_messages ?? 0),
      tasks_completed: Math.max(Number(meterRow?.tasks_completed ?? 0), live.tasks_completed),
      runner_minutes: Number(meterRow?.runner_minutes ?? 0),
      storage_bytes: Math.max(Number(meterRow?.storage_bytes ?? 0), live.storage_bytes),
      packs_installed: Math.max(Number(meterRow?.packs_installed ?? 0), live.packs_installed),
      integrations_active: Math.max(
        Number(meterRow?.integrations_active ?? 0),
        live.integrations_active,
      ),
      rooms_active: live.rooms_active,
      agents_active: live.agents_active,
    };

    const overage = computeOveragePreview(w7Env, mergedUsage, quotas);

    return c.json({
      org_id: actor.orgId,
      period_ym: periodYm,
      plan_code: effective.planCode,
      plan_status: effective.status,
      seat_quantity: effective.seatQuantity,
      usage: mergedUsage,
      meters: meterRow ?? {
        org_id: actor.orgId,
        period_ym: periodYm,
        agent_messages: 0,
        tasks_completed: 0,
        runner_minutes: 0,
        storage_bytes: 0,
        packs_installed: 0,
        integrations_active: 0,
        updated_at: null,
      },
      live_aggregates: live,
      quotas,
      utilization_pct: {
        agent_messages: utilizationPct(mergedUsage.agent_messages, quotas.agent_messages),
        tasks_completed: utilizationPct(mergedUsage.tasks_completed, quotas.tasks_completed),
        runner_minutes: utilizationPct(mergedUsage.runner_minutes, quotas.runner_minutes),
        storage_bytes: utilizationPct(mergedUsage.storage_bytes, quotas.storage_bytes),
        packs_installed: utilizationPct(mergedUsage.packs_installed, quotas.packs_installed),
        integrations_active: utilizationPct(
          mergedUsage.integrations_active,
          quotas.integrations_active,
        ),
        rooms: utilizationPct(live.rooms_active, quotas.rooms),
        agents: utilizationPct(live.agents_active, quotas.agents),
      },
      overage: {
        ...overage,
        ledger: ledgerRows.results ?? [],
      },
    });
  });

  app.post("/orgs/:orgId/metering/record", async (c) => {
    const actor = await resolveW7Actor(c, {
      allowedHumanRoles: ["owner", "admin"],
      employeeScopes: ["room.message.send", "task.create"],
    });
    if (actor instanceof Response) return actor;

    const rawBody = await readJsonBody(c);
    if (!rawBody) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    }
    const parsed = recordMeterSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonErr(c, 400, "INVALID_INPUT", parsed.error.issues[0]?.message ?? "Invalid input.");
    }

    const input = parsed.data;
    const nowIso = new Date().toISOString();
    const periodYm = input.period_ym ?? nowIso.slice(0, 7);

    const updated = await c.env.DB.prepare(
      `INSERT INTO w7_usage_meters (
         org_id, period_ym, agent_messages, tasks_completed, runner_minutes,
         storage_bytes, packs_installed, integrations_active, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id, period_ym) DO UPDATE SET
         agent_messages = w7_usage_meters.agent_messages + excluded.agent_messages,
         tasks_completed = w7_usage_meters.tasks_completed + excluded.tasks_completed,
         runner_minutes = w7_usage_meters.runner_minutes + excluded.runner_minutes,
         storage_bytes = w7_usage_meters.storage_bytes + excluded.storage_bytes,
         packs_installed = w7_usage_meters.packs_installed + excluded.packs_installed,
         integrations_active = w7_usage_meters.integrations_active + excluded.integrations_active,
         updated_at = excluded.updated_at
       RETURNING *`,
    )
      .bind(
        actor.orgId,
        periodYm,
        input.agent_messages,
        input.tasks_completed,
        input.runner_minutes,
        input.storage_bytes,
        input.packs_installed,
        input.integrations_active,
        nowIso,
      )
      .first<UsageMeterRow>();

    if (!updated) {
      return jsonErr(c, 500, "METERING_WRITE_FAILED", "Could not update usage meters.");
    }

    const w7Env = c.env as W7Env;
    const subRow = await getSubscriptionRow(c.env.DB, actor.orgId);
    const effective = resolveEffectivePlanState(subRow);
    const quotas = effectiveQuotas(w7Env, effective.planCode, effective.seatQuantity);
    const overage = computeOveragePreview(w7Env, updated, quotas);

    const recordedLedger: OverageLedgerRow[] = [];
    for (const item of overage.items) {
      const deltaForMetric = input[item.metric];
      if (deltaForMetric > 0 && item.overage_units > 0) {
        const ledgerRow: OverageLedgerRow = {
          id: `ovg_${randomHex(12)}`,
          org_id: actor.orgId,
          period_ym: periodYm,
          metric: item.metric,
          included_units: item.included_units,
          used_units: item.used_units,
          overage_units: item.overage_units,
          unit_rate_cents: item.unit_rate_cents,
          estimated_cents: item.estimated_cents,
          billed_status: item.billed_status,
          created_at: nowIso,
        };
        await c.env.DB.prepare(
          `INSERT INTO w7_overage_ledger (
             id, org_id, period_ym, metric, included_units, used_units,
             overage_units, unit_rate_cents, estimated_cents, billed_status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
          .bind(
            ledgerRow.id,
            ledgerRow.org_id,
            ledgerRow.period_ym,
            ledgerRow.metric,
            ledgerRow.included_units,
            ledgerRow.used_units,
            ledgerRow.overage_units,
            ledgerRow.unit_rate_cents,
            ledgerRow.estimated_cents,
            ledgerRow.billed_status,
            ledgerRow.created_at,
          )
          .run();
        recordedLedger.push(ledgerRow);
      }
    }

    return c.json({
      org_id: actor.orgId,
      period_ym: periodYm,
      meters: updated,
      overage_enabled: overage.overage_enabled,
      estimated_cents: overage.estimated_cents,
      billed_status: overage.billed_status,
      overage_items: overage.items,
      recorded_ledger: recordedLedger,
    });
  });

  // ------------------------------------------------------------------ W7-2 Billing Lifecycle v2
  app.use("/orgs/:orgId/billing/v2", requireUltraFlag("W7_DODO_LIFECYCLE_ENABLED"));
  app.use("/orgs/:orgId/billing/v2/*", requireUltraFlag("W7_DODO_LIFECYCLE_ENABLED"));
  app.use("/billing/v2/*", requireUltraFlag("W7_DODO_LIFECYCLE_ENABLED"));

  app.get("/orgs/:orgId/billing/v2", async (c) => {
    const actor = await resolveW7Actor(c, {
      requireHuman: true,
      allowedHumanRoles: ["owner", "admin", "member", "billing", "viewer"],
    });
    if (actor instanceof Response) return actor;

    const w7Env = c.env as W7Env;
    const now = new Date();
    const nowIso = now.toISOString();
    const [subRow, invoicesRes, lockRow] = await Promise.all([
      getSubscriptionRow(c.env.DB, actor.orgId),
      c.env.DB.prepare(
        `SELECT * FROM w7_billing_invoices WHERE org_id = ? ORDER BY created_at DESC LIMIT 100`,
      )
        .bind(actor.orgId)
        .all<InvoiceRow>(),
      c.env.DB.prepare(`SELECT locked, reason FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
        .bind(actor.orgId)
        .first<{ locked: number; reason: string }>(),
    ]);

    const subscription = subRow ?? defaultFreeSubscription(actor.orgId, nowIso);
    const effective = resolveEffectivePlanState(subRow, now);
    const activeSpec = getPlanSpec(w7Env, effective.planCode);
    const extendedEnabled = isExtendedPlansEnabled(c.env);
    const visiblePlanCodes: W7PlanCode[] = extendedEnabled
      ? ["free", "pro", "team", "business", "enterprise"]
      : ["free", "pro", "team"];

    const refundDeadlineMs = effectiveRefundDeadlineMs(subscription);
    const refundEligible =
      refundDeadlineMs !== null &&
      now.getTime() <= refundDeadlineMs &&
      subscription.status !== "refunded" &&
      Boolean(subscription.paid_started_at);

    const dodoHost = dodoApiBase(w7Env) ?? DODO_API_BASES.test;

    return c.json({
      org_id: actor.orgId,
      can_manage: ["owner", "admin", "billing"].includes(actor.role),
      abuse_locked: lockRow?.locked === 1,
      subscription,
      effective_plan: effective.planCode,
      plan: activeSpec,
      available_plans: visiblePlanCodes.map((code) => getPlanSpec(w7Env, code)),
      invoices: invoicesRes.results ?? [],
      trial: {
        used: Boolean(subscription.trial_started_at || subscription.paid_started_at),
        active:
          subscription.status === "trialing" &&
          Boolean(subscription.trial_ends_at && subscription.trial_ends_at > nowIso),
        trial_started_at: subscription.trial_started_at,
        trial_ends_at: subscription.trial_ends_at,
        trial_days: TRIAL_DAYS,
      },
      refund_window: {
        eligible: refundEligible,
        paid_started_at: subscription.paid_started_at,
        refundable_until: subscription.refundable_until,
        refund_days: REFUND_DAYS,
        policy: "100% 14-day refund",
      },
      dodo: {
        host: dodoHost,
        mode: dodoHost === DODO_API_BASES.live ? "live" : "test",
        webhook_configured: Boolean(w7Env.DODO_PAYMENTS_WEBHOOK_KEY?.trim()),
      },
    });
  });

  app.post("/orgs/:orgId/billing/v2/trial", async (c) => {
    const actor = await resolveW7Actor(c, {
      requireHuman: true,
      allowedHumanRoles: ["owner", "admin", "billing"],
    });
    if (actor instanceof Response) return actor;

    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const rawBody = await readJsonBody(c);
    if (!rawBody) return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    const parsed = trialSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonErr(c, 400, "INVALID_INPUT", parsed.error.issues[0]?.message ?? "Invalid input.");
    }

    const { plan_code: planCode, billing_interval: interval } = parsed.data;
    if (EXTENDED_PLANS.has(planCode) && !isExtendedPlansEnabled(c.env)) {
      return jsonErr(c, 403, "EXTENDED_PLANS_DISABLED", "Extended plans are disabled.");
    }

    const seatQuantity = planCode === "pro" ? 1 : (parsed.data.seat_quantity ?? 2);
    if (planCode === "pro" && parsed.data.seat_quantity && parsed.data.seat_quantity !== 1) {
      return jsonErr(c, 400, "INVALID_SEATS", "Pro plan supports 1 seat.");
    }

    const existing = await getSubscriptionRow(c.env.DB, actor.orgId);
    const trialInv = await c.env.DB.prepare(
      `SELECT id FROM w7_billing_invoices WHERE org_id = ? AND status = 'trialing' LIMIT 1`,
    )
      .bind(actor.orgId)
      .first<{ id: string }>();
    if (
      existing?.trial_started_at ||
      existing?.status === "trialing" ||
      existing?.paid_started_at ||
      trialInv
    ) {
      return jsonErr(c, 409, "TRIAL_ALREADY_USED", "Free trial has already been used.");
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const trialEndsAt = new Date(now.getTime() + TRIAL_DAYS * DAY_MS).toISOString();
    const dodoSubId = existing?.dodo_subscription_id ?? `sub_${randomHex(12)}`;

    const synced = await options.dodoClient?.syncSubscription?.({
      orgId: actor.orgId,
      planCode,
      billingInterval: interval,
      seatQuantity,
      amountCents: 0,
      action: "trial_start",
      dodoSubscriptionId: dodoSubId,
    });
    const finalSubId = synced?.dodo_subscription_id ?? dodoSubId;
    const invoiceId = `inv_${randomHex(12)}`;
    const dodoInvoiceId = synced?.dodo_invoice_id ?? `dinv_${randomHex(12)}`;

    const claimedTrial = await c.env.DB.prepare(
      `INSERT INTO w7_billing_subscriptions_v2 (
         org_id, dodo_subscription_id, plan_code, billing_interval, seat_quantity, status,
         trial_started_at, trial_ends_at, paid_started_at, refundable_until,
         current_period_start, current_period_end, dunning_attempt, next_retry_at,
         cancel_at_period_end, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'trialing', ?, ?, NULL, NULL, ?, ?, 0, NULL, 0, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         dodo_subscription_id = excluded.dodo_subscription_id,
         plan_code = excluded.plan_code,
         billing_interval = excluded.billing_interval,
         seat_quantity = excluded.seat_quantity,
         status = 'trialing',
         trial_started_at = excluded.trial_started_at,
         trial_ends_at = excluded.trial_ends_at,
         current_period_start = excluded.current_period_start,
         current_period_end = excluded.current_period_end,
         dunning_attempt = 0,
         next_retry_at = NULL,
         cancel_at_period_end = 0,
         updated_at = excluded.updated_at
       WHERE w7_billing_subscriptions_v2.trial_started_at IS NULL
         AND w7_billing_subscriptions_v2.paid_started_at IS NULL
         AND w7_billing_subscriptions_v2.status NOT IN ('trialing', 'active')`,
    )
      .bind(
        actor.orgId,
        finalSubId,
        planCode,
        interval,
        seatQuantity,
        nowIso,
        trialEndsAt,
        nowIso,
        trialEndsAt,
        nowIso,
      )
      .run();

    if ((claimedTrial.meta.changes ?? 0) !== 1) {
      return jsonErr(c, 409, "TRIAL_ALREADY_USED", "Free trial has already been used.");
    }

    await c.env.DB.prepare(
      `INSERT INTO w7_billing_invoices (
         id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity,
         amount_cents, currency, status, reason, trial_ends_at, refundable_until,
         refunded_cents, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 0, 'USD', 'trialing', 'trial_started', ?, NULL, 0, ?, ?)`,
    )
      .bind(
        invoiceId,
        actor.orgId,
        dodoInvoiceId,
        planCode,
        interval,
        seatQuantity,
        trialEndsAt,
        nowIso,
        nowIso,
      )
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "billing.event",
      action: "billing.v2.trial_started",
      targetType: "subscription",
      targetId: finalSubId,
      metadata: { plan_code: planCode, billing_interval: interval, seat_quantity: seatQuantity },
    });

    const [subscription, invoice] = await Promise.all([
      getSubscriptionRow(c.env.DB, actor.orgId),
      c.env.DB.prepare(`SELECT * FROM w7_billing_invoices WHERE id = ?`)
        .bind(invoiceId)
        .first<InvoiceRow>(),
    ]);

    return c.json({ subscription, invoice, trial_ends_at: trialEndsAt }, 201);
  });

  app.post("/orgs/:orgId/billing/v2/subscription", async (c) => {
    const actor = await resolveW7Actor(c, {
      requireHuman: true,
      allowedHumanRoles: ["owner", "admin", "billing"],
    });
    if (actor instanceof Response) return actor;

    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const rawBody = await readJsonBody(c);
    if (!rawBody) return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    const parsed = subscriptionSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonErr(c, 400, "INVALID_INPUT", parsed.error.issues[0]?.message ?? "Invalid input.");
    }

    const { plan_code: planCode, action } = parsed.data;
    if (EXTENDED_PLANS.has(planCode) && !isExtendedPlansEnabled(c.env)) {
      return jsonErr(c, 403, "EXTENDED_PLANS_DISABLED", "Extended plans are disabled.");
    }

    const w7Env = c.env as W7Env;
    const existing = await getSubscriptionRow(c.env.DB, actor.orgId);
    const interval: W7BillingInterval =
      parsed.data.billing_interval ?? existing?.billing_interval ?? "monthly";

    if (
      (planCode === "free" || planCode === "pro") &&
      parsed.data.seat_quantity &&
      parsed.data.seat_quantity > 1
    ) {
      return jsonErr(c, 400, "INVALID_SEATS", `${planCode} plan supports exactly 1 seat.`);
    }
    const seatQuantity =
      planCode === "free" || planCode === "pro"
        ? 1
        : (parsed.data.seat_quantity ?? existing?.seat_quantity ?? 1);

    const amountCents = computePlanAmountCents(w7Env, planCode, interval, seatQuantity);
    const now = new Date();
    const nowIso = now.toISOString();
    const periodEnd = new Date(
      now.getTime() + (interval === "yearly" ? 365 : 30) * DAY_MS,
    ).toISOString();

    const isFreshPaidActivation =
      amountCents > 0 &&
      (!existing?.paid_started_at ||
        existing.status === "cancelled" ||
        existing.status === "refunded" ||
        existing.status === "free" ||
        existing.status === "trialing");

    const paidStartedAt =
      amountCents > 0
        ? isFreshPaidActivation
          ? nowIso
          : (existing?.paid_started_at ?? nowIso)
        : (existing?.paid_started_at ?? null);
    const refundableUntil =
      amountCents > 0
        ? isFreshPaidActivation
          ? new Date(now.getTime() + REFUND_DAYS * DAY_MS).toISOString()
          : (existing?.refundable_until ??
            new Date(now.getTime() + REFUND_DAYS * DAY_MS).toISOString())
        : (existing?.refundable_until ?? null);

    const nextStatus: W7SubscriptionStatus = planCode === "free" ? "free" : "active";
    const dodoSubId = existing?.dodo_subscription_id ?? `sub_${randomHex(12)}`;
    const activeDodoClient =
      options.dodoClient ?? createHttpDodoClient(w7Env, options.fetcher ?? fetch);

    let synced: { dodo_subscription_id?: string; dodo_invoice_id?: string } | undefined;
    if (amountCents > 0) {
      if (!activeDodoClient?.syncSubscription) {
        return jsonErr(
          c,
          503,
          "DODO_PROVIDER_UNCONFIGURED",
          "Paid subscription provider is not configured.",
        );
      }
      try {
        synced = await activeDodoClient.syncSubscription({
          orgId: actor.orgId,
          planCode,
          billingInterval: interval,
          seatQuantity,
          amountCents,
          action,
          dodoSubscriptionId: existing?.dodo_subscription_id ?? dodoSubId,
        });
      } catch (err) {
        if (err instanceof DodoUpstreamError) {
          return jsonErr(c, 502, "DODO_UPSTREAM_ERROR", err.message);
        }
        throw err;
      }
    } else if (existing?.dodo_subscription_id && activeDodoClient?.cancelSubscription) {
      try {
        await activeDodoClient.cancelSubscription({
          orgId: actor.orgId,
          dodoSubscriptionId: existing.dodo_subscription_id,
          immediate: true,
        });
      } catch (err) {
        if (err instanceof DodoUpstreamError) {
          return jsonErr(c, 502, "DODO_UPSTREAM_ERROR", err.message);
        }
        throw err;
      }
    }
    const finalSubId = synced?.dodo_subscription_id ?? dodoSubId;
    const invoiceId = `inv_${randomHex(12)}`;
    const dodoInvoiceId = synced?.dodo_invoice_id ?? `dinv_${randomHex(12)}`;

    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO w7_billing_subscriptions_v2 (
           org_id, dodo_subscription_id, plan_code, billing_interval, seat_quantity, status,
           trial_started_at, trial_ends_at, paid_started_at, refundable_until,
           current_period_start, current_period_end, dunning_attempt, next_retry_at,
           cancel_at_period_end, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, ?)
         ON CONFLICT(org_id) DO UPDATE SET
           dodo_subscription_id = excluded.dodo_subscription_id,
           plan_code = excluded.plan_code,
           billing_interval = excluded.billing_interval,
           seat_quantity = excluded.seat_quantity,
           status = excluded.status,
           paid_started_at = excluded.paid_started_at,
           refundable_until = excluded.refundable_until,
           current_period_start = excluded.current_period_start,
           current_period_end = excluded.current_period_end,
           dunning_attempt = 0,
           next_retry_at = NULL,
           cancel_at_period_end = 0,
           updated_at = excluded.updated_at`,
      ).bind(
        actor.orgId,
        finalSubId,
        planCode,
        interval,
        seatQuantity,
        nextStatus,
        existing?.trial_started_at ?? null,
        existing?.trial_ends_at ?? null,
        paidStartedAt,
        refundableUntil,
        nowIso,
        periodEnd,
        nowIso,
      ),
      c.env.DB.prepare(
        `INSERT INTO w7_billing_invoices (
           id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity,
           amount_cents, currency, status, reason, trial_ends_at, refundable_until,
           refunded_cents, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, 0, ?, ?)`,
      ).bind(
        invoiceId,
        actor.orgId,
        dodoInvoiceId,
        planCode,
        interval,
        seatQuantity,
        amountCents,
        planCode === "free" ? "cancelled" : "paid",
        action,
        existing?.trial_ends_at ?? null,
        refundableUntil,
        nowIso,
        nowIso,
      ),
    ];

    await c.env.DB.batch(stmts);

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "billing.event",
      action: `billing.v2.${action}`,
      targetType: "subscription",
      targetId: finalSubId,
      metadata: {
        plan_code: planCode,
        billing_interval: interval,
        seat_quantity: seatQuantity,
        amount_cents: amountCents,
      },
    });

    const [subscription, invoice] = await Promise.all([
      getSubscriptionRow(c.env.DB, actor.orgId),
      c.env.DB.prepare(`SELECT * FROM w7_billing_invoices WHERE id = ?`)
        .bind(invoiceId)
        .first<InvoiceRow>(),
    ]);

    return c.json({
      subscription,
      invoice,
      amount_cents: amountCents,
      currency: "USD",
      dodo_host: dodoApiBase(w7Env) ?? DODO_API_BASES.test,
    });
  });

  app.post("/orgs/:orgId/billing/v2/cancel", async (c) => {
    const actor = await resolveW7Actor(c, {
      requireHuman: true,
      allowedHumanRoles: ["owner", "admin", "billing"],
    });
    if (actor instanceof Response) return actor;

    const rawBody = await readJsonBody(c);
    if (!rawBody) return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    const parsed = cancelSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonErr(c, 400, "INVALID_INPUT", parsed.error.issues[0]?.message ?? "Invalid input.");
    }

    const existing = await getSubscriptionRow(c.env.DB, actor.orgId);
    if (!existing || existing.status === "free") {
      return jsonErr(c, 404, "NO_SUBSCRIPTION", "No active subscription to cancel.");
    }
    if (existing.status === "refunded") {
      return jsonErr(c, 409, "ALREADY_REFUNDED", "Subscription was already refunded.");
    }

    const cancelAtEnd = parsed.data.cancel_at_period_end && parsed.data.immediate !== true;
    const nowIso = new Date().toISOString();
    const w7Env = c.env as W7Env;
    const activeDodoClient =
      options.dodoClient ?? createHttpDodoClient(w7Env, options.fetcher ?? fetch);

    if (
      existing.plan_code !== "free" &&
      existing.status !== "cancelled" &&
      existing.dodo_subscription_id
    ) {
      if (!activeDodoClient?.cancelSubscription) {
        return jsonErr(
          c,
          503,
          "DODO_PROVIDER_UNCONFIGURED",
          "Subscription cancellation provider is not configured.",
        );
      }
      try {
        await activeDodoClient.cancelSubscription({
          orgId: actor.orgId,
          dodoSubscriptionId: existing.dodo_subscription_id,
          immediate: !cancelAtEnd,
        });
      } catch (err) {
        if (err instanceof DodoUpstreamError) {
          return jsonErr(c, 502, "DODO_UPSTREAM_ERROR", err.message);
        }
        throw err;
      }
    }

    await c.env.DB.prepare(
      `UPDATE w7_billing_subscriptions_v2
       SET status = ?, cancel_at_period_end = ?, updated_at = ?
       WHERE org_id = ?`,
    )
      .bind(cancelAtEnd ? existing.status : "cancelled", cancelAtEnd ? 1 : 0, nowIso, actor.orgId)
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "billing.event",
      action: cancelAtEnd ? "billing.v2.cancel_at_period_end" : "billing.v2.cancelled",
      targetType: "subscription",
      targetId: existing.dodo_subscription_id ?? actor.orgId,
      metadata: { reason: parsed.data.reason ?? null },
    });

    const subscription = await getSubscriptionRow(c.env.DB, actor.orgId);
    return c.json({ ok: true, subscription });
  });

  app.post("/orgs/:orgId/billing/v2/refund", async (c) => {
    const actor = await resolveW7Actor(c, {
      requireHuman: true,
      allowedHumanRoles: ["owner", "admin", "billing"],
    });
    if (actor instanceof Response) return actor;

    const rawBody = await readJsonBody(c);
    if (!rawBody) return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    const parsed = refundSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonErr(c, 400, "INVALID_INPUT", parsed.error.issues[0]?.message ?? "Invalid input.");
    }

    const subscription = await getSubscriptionRow(c.env.DB, actor.orgId);
    if (!subscription) {
      return jsonErr(c, 404, "NO_REFUNDABLE_INVOICE", "No subscription found.");
    }
    if (subscription.status === "refunded") {
      return jsonErr(c, 409, "ALREADY_REFUNDED", "Subscription has already been refunded.");
    }

    const invoice = parsed.data.invoice_id
      ? await c.env.DB.prepare(
          `SELECT * FROM w7_billing_invoices WHERE id = ? AND org_id = ? LIMIT 1`,
        )
          .bind(parsed.data.invoice_id, actor.orgId)
          .first<InvoiceRow>()
      : await c.env.DB.prepare(
          `SELECT * FROM w7_billing_invoices
           WHERE org_id = ? AND status = 'paid' AND amount_cents > 0
           ORDER BY created_at DESC LIMIT 1`,
        )
          .bind(actor.orgId)
          .first<InvoiceRow>();

    if (!invoice || invoice.status !== "paid" || invoice.amount_cents <= 0) {
      return jsonErr(c, 404, "NO_REFUNDABLE_INVOICE", "No paid invoice eligible for refund.");
    }

    const now = new Date();
    const deadlineMs = effectiveRefundDeadlineMs(subscription, invoice);
    if (deadlineMs === null || now.getTime() > deadlineMs) {
      return jsonErr(c, 409, "REFUND_WINDOW_EXPIRED", "The 14-day 100% refund window has expired.");
    }

    const w7Env = c.env as W7Env;
    const activeDodoClient =
      options.dodoClient ?? createHttpDodoClient(w7Env, options.fetcher ?? fetch);
    if (!activeDodoClient?.refundPayment) {
      return jsonErr(c, 503, "DODO_PROVIDER_UNCONFIGURED", "Refund provider is not configured.");
    }

    const nowIso = now.toISOString();
    const claimedRefund = await c.env.DB.prepare(
      `UPDATE w7_billing_invoices
       SET status = 'refunded', refunded_cents = amount_cents, reason = ?, updated_at = ?
       WHERE id = ? AND org_id = ? AND status = 'paid'`,
    )
      .bind(parsed.data.reason ?? "14_day_refund", nowIso, invoice.id, actor.orgId)
      .run();
    if ((claimedRefund.meta.changes ?? 0) !== 1) {
      return jsonErr(c, 409, "ALREADY_REFUNDED", "Invoice has already been refunded.");
    }

    try {
      await activeDodoClient.refundPayment({
        orgId: actor.orgId,
        dodoSubscriptionId: subscription.dodo_subscription_id,
        dodoInvoiceId: invoice.dodo_invoice_id,
        amountCents: invoice.amount_cents,
      });
    } catch (err) {
      await c.env.DB.prepare(
        `UPDATE w7_billing_invoices
         SET status = 'paid', refunded_cents = 0, reason = ?, updated_at = ?
         WHERE id = ? AND org_id = ?`,
      )
        .bind(invoice.reason, invoice.updated_at, invoice.id, actor.orgId)
        .run()
        .catch(() => {});
      if (err instanceof DodoUpstreamError) {
        return jsonErr(c, 502, "DODO_UPSTREAM_ERROR", err.message);
      }
      throw err;
    }

    await c.env.DB.prepare(
      `UPDATE w7_billing_subscriptions_v2
       SET status = 'refunded', cancel_at_period_end = 0, updated_at = ?
       WHERE org_id = ?`,
    )
      .bind(nowIso, actor.orgId)
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "billing.event",
      action: "billing.v2.refunded",
      targetType: "invoice",
      targetId: invoice.id,
      metadata: {
        refunded_cents: invoice.amount_cents,
        currency: invoice.currency,
        dodo_invoice_id: invoice.dodo_invoice_id,
      },
    });

    const [updatedSub, updatedInv] = await Promise.all([
      getSubscriptionRow(c.env.DB, actor.orgId),
      c.env.DB.prepare(`SELECT * FROM w7_billing_invoices WHERE id = ?`)
        .bind(invoice.id)
        .first<InvoiceRow>(),
    ]);

    return c.json({
      refunded: true,
      refunded_cents: invoice.amount_cents,
      currency: "USD",
      subscription: updatedSub,
      invoice: updatedInv,
    });
  });

  app.post("/billing/v2/webhook", async (c) => {
    const raw = await c.req.text();
    if (raw.length > MAX_WEBHOOK_BODY) {
      return jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Webhook payload is too large.");
    }

    const eventId = c.req.header("webhook-id") ?? "";
    const signature = c.req.header("webhook-signature") ?? "";
    const timestamp = c.req.header("webhook-timestamp") ?? "";
    const w7Env = c.env as W7Env;

    if (
      !/^[A-Za-z0-9_.:-]{1,128}$/.test(eventId) ||
      !signature ||
      !validWebhookTimestamp(timestamp) ||
      !(await verifyStandardWebhook(
        raw,
        eventId,
        timestamp,
        signature,
        w7Env.DODO_PAYMENTS_WEBHOOK_KEY,
      ))
    ) {
      return jsonErr(c, 401, "WEBHOOK_UNAUTHORIZED", "Webhook signature was rejected.");
    }

    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonErr(c, 400, "MALFORMED_PAYLOAD", "Webhook payload must be a JSON object.");
      }
      event = parsed as Record<string, unknown>;
    } catch {
      return jsonErr(c, 400, "MALFORMED_PAYLOAD", "Webhook payload is invalid JSON.");
    }

    const eventType = typeof event.type === "string" ? event.type.slice(0, 64) : "unknown";
    const data = (event.data && typeof event.data === "object" ? event.data : {}) as Record<
      string,
      unknown
    >;
    const metadata = (
      data.metadata && typeof data.metadata === "object" ? data.metadata : {}
    ) as Record<string, unknown>;

    const dodoSubId =
      typeof data.subscription_id === "string" && data.subscription_id.trim()
        ? data.subscription_id.trim()
        : null;

    let orgId =
      typeof metadata.org_id === "string" && isId(metadata.org_id, "org")
        ? metadata.org_id
        : typeof event.org_id === "string" && isId(event.org_id, "org")
          ? event.org_id
          : null;

    if (dodoSubId) {
      const subByDodo = await c.env.DB.prepare(
        `SELECT org_id FROM w7_billing_subscriptions_v2 WHERE dodo_subscription_id = ? LIMIT 1`,
      )
        .bind(dodoSubId)
        .first<{ org_id: string }>();
      if (subByDodo) {
        if (orgId && subByDodo.org_id !== orgId) {
          return jsonErr(
            c,
            422,
            "ORG_SUBSCRIPTION_MISMATCH",
            "Webhook subscription_id belongs to a different organization.",
          );
        }
        if (!orgId) orgId = subByDodo.org_id;
      }
    }

    if (!orgId) {
      return jsonErr(c, 422, "MISSING_ORG_METADATA", "Webhook is missing organization metadata.");
    }
    const orgRow = await c.env.DB.prepare(
      `SELECT id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId)
      .first<{ id: string }>();
    if (!orgRow) {
      return jsonErr(c, 422, "UNKNOWN_ORG", "Organization was not found.");
    }

    const payloadHash = await sha256Hex(raw);
    const now = new Date();
    const nowIso = now.toISOString();

    const claimed = await c.env.DB.prepare(
      `INSERT INTO w7_dodo_webhook_events (event_id, org_id, event_type, payload_hash, processed_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(event_id) DO NOTHING`,
    )
      .bind(eventId, orgId, eventType, payloadHash, nowIso)
      .run();

    if ((claimed.meta.changes ?? 0) === 0) {
      return c.json({ ok: true, duplicate: true });
    }

    try {
      const outcome = await processW7WebhookEvent(
        c.env,
        w7Env,
        orgId,
        eventType,
        eventId,
        data,
        metadata,
        dodoSubId,
        now,
      );
      if (outcome.rejected) {
        await c.env.DB.prepare(`DELETE FROM w7_dodo_webhook_events WHERE event_id = ?`)
          .bind(eventId)
          .run()
          .catch(() => {});
        return jsonErr(c, outcome.status, outcome.code, outcome.message);
      }
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId,
        actorType: "system",
        actorId: "dodo_webhook_v2",
        category: "billing.event",
        action: eventType,
        targetType: "subscription",
        targetId: dodoSubId ?? orgId,
        metadata: { event_id: eventId, ...outcome.audit },
      });
      return c.json({ ok: true, event_type: eventType, ...outcome.body });
    } catch (error) {
      await c.env.DB.prepare(`DELETE FROM w7_dodo_webhook_events WHERE event_id = ?`)
        .bind(eventId)
        .run()
        .catch(() => {});
      throw error;
    }
  });

  // ------------------------------------------------------------------ W7-3 Entitlements v2
  app.use("/orgs/:orgId/entitlements/v2", requireUltraFlag("W7_ENTITLEMENTS_V2_ENABLED"));
  app.use("/orgs/:orgId/entitlements/v2/*", requireUltraFlag("W7_ENTITLEMENTS_V2_ENABLED"));

  app.get("/orgs/:orgId/entitlements/v2", async (c) => {
    const actor = await resolveW7Actor(c, {
      requireHuman: true,
      allowedHumanRoles: ["owner", "admin", "member", "billing", "viewer"],
    });
    if (actor instanceof Response) return actor;

    const w7Env = c.env as W7Env;
    const now = new Date();
    const sub = await getSubscriptionRow(c.env.DB, actor.orgId);
    const effective = resolveEffectivePlanState(sub, now);
    const quotas = effectiveQuotas(w7Env, effective.planCode, effective.seatQuantity);
    const live = await computeLiveAggregates(c.env.DB, actor.orgId, now.toISOString().slice(0, 7));

    return c.json({
      org_id: actor.orgId,
      effective_plan: effective.planCode,
      subscription_status: effective.status,
      seat_quantity: effective.seatQuantity,
      grace_active: effective.graceActive,
      limits: {
        rooms: quotas.rooms,
        agents: quotas.agents,
        history_days: quotas.history_days,
        packs: quotas.packs_installed,
        integrations: quotas.integrations_active,
      },
      usage: {
        rooms: live.rooms_active,
        agents: live.agents_active,
        packs: live.packs_installed,
        integrations: live.integrations_active,
      },
      can_create: {
        rooms: quotas.rooms === null || live.rooms_active < quotas.rooms,
        agents: quotas.agents === null || live.agents_active < quotas.agents,
        packs: quotas.packs_installed === null || live.packs_installed < quotas.packs_installed,
        integrations:
          quotas.integrations_active === null ||
          live.integrations_active < quotas.integrations_active,
      },
      in_flight_work_exempt: true,
      upgrade_url: "/app/commercial",
    });
  });

  app.post("/orgs/:orgId/entitlements/v2/check", async (c) => {
    const actor = await resolveW7Actor(c, {
      allowedHumanRoles: ["owner", "admin", "member", "billing", "viewer"],
      employeeScopes: ["task.create", "room.message.send", "room.read"],
    });
    if (actor instanceof Response) return actor;

    const rawBody = await readJsonBody(c);
    if (!rawBody) return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    const parsed = entitlementCheckSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonErr(c, 400, "INVALID_INPUT", parsed.error.issues[0]?.message ?? "Invalid input.");
    }

    const { resource, in_flight: inFlight, task_id: taskId } = parsed.data;
    if (inFlight) {
      if ((resource !== "task" && resource !== "task_step") || !taskId) {
        return jsonErr(
          c,
          400,
          "INVALID_IN_FLIGHT_CHECK",
          "In-flight exemption is valid only for task or task_step with a valid task_id.",
        );
      }
      const flight = await allowInFlightWorkCompletion(c.env, actor.orgId, taskId);
      if (!flight.allow) {
        return jsonErr(
          c,
          404,
          "NOT_FOUND",
          "Active task or step was not found in this organization.",
        );
      }
      return c.json({
        allow: true,
        in_flight: true,
        grace_reason: "IN_FLIGHT_WORK_EXEMPT",
        resource,
        task_id: taskId,
      });
    }

    const evaluation = await evaluateW7ResourceCreation(c.env, actor.orgId, resource);
    if (!evaluation.allow) {
      const status = evaluation.code === "ORG_ABUSE_LOCKED" ? 403 : 402;
      return c.json(
        {
          allow: false,
          code: evaluation.code,
          current_plan: evaluation.current_plan,
          recommended_plan: evaluation.recommended_plan,
          resource: evaluation.resource,
          limit: evaluation.limit,
          current_usage: evaluation.current_usage,
          upgrade_url: evaluation.upgrade_url,
          error: {
            code: evaluation.code,
            message:
              evaluation.code === "ORG_ABUSE_LOCKED"
                ? "Organization billing is locked for abuse."
                : `Plan limit reached for ${evaluation.resource}. Upgrade required.`,
            request_id: c.get("requestId"),
          },
        },
        status,
      );
    }

    return c.json(evaluation);
  });
}

async function isOrgAbuseLocked(db: D1Database, orgId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT locked FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
    .bind(orgId)
    .first<{ locked: number }>();
  return row?.locked === 1;
}

function effectiveRefundDeadlineMs(
  sub: SubscriptionV2Row,
  invoice?: InvoiceRow | null,
): number | null {
  const candidates: number[] = [];
  if (sub.paid_started_at) {
    const ms = Date.parse(sub.paid_started_at);
    if (Number.isFinite(ms)) candidates.push(ms + REFUND_DAYS * DAY_MS);
  }
  if (sub.refundable_until) {
    const ms = Date.parse(sub.refundable_until);
    if (Number.isFinite(ms)) candidates.push(ms);
  }
  if (invoice?.refundable_until) {
    const ms = Date.parse(invoice.refundable_until);
    if (Number.isFinite(ms)) candidates.push(ms);
  }
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

function validWebhookTimestamp(value: string): boolean {
  if (!/^\d{1,12}$/.test(value)) return false;
  return Math.abs(Date.now() / 1000 - Number(value)) <= WEBHOOK_TOLERANCE_SECONDS;
}

function parsePlanCode(raw: unknown): W7PlanCode | null {
  if (
    raw === "free" ||
    raw === "pro" ||
    raw === "team" ||
    raw === "business" ||
    raw === "enterprise"
  ) {
    return raw;
  }
  if (typeof raw === "string") {
    if (raw.startsWith("pro_")) return "pro";
    if (raw.startsWith("team_")) return "team";
  }
  return null;
}

function parseInterval(rawPlan: unknown, rawInterval: unknown): W7BillingInterval | null {
  if (rawInterval === "monthly" || rawInterval === "yearly") return rawInterval;
  if (typeof rawPlan === "string") {
    if (rawPlan.endsWith("_yearly")) return "yearly";
    if (rawPlan.endsWith("_monthly")) return "monthly";
  }
  return null;
}

async function processW7WebhookEvent(
  env: Env,
  w7Env: W7Env,
  orgId: string,
  eventType: string,
  eventId: string,
  data: Record<string, unknown>,
  metadata: Record<string, unknown>,
  dodoSubId: string | null,
  now: Date,
): Promise<
  | { rejected: true; status: 403 | 422; code: string; message: string }
  | { rejected: false; body: Record<string, unknown>; audit: Record<string, unknown> }
> {
  const existing = await getSubscriptionRow(env.DB, orgId);
  const nowIso = now.toISOString();

  if (existing?.dodo_subscription_id && dodoSubId && existing.dodo_subscription_id !== dodoSubId) {
    return {
      rejected: true,
      status: 422,
      code: "ORG_SUBSCRIPTION_MISMATCH",
      message: "Webhook subscription_id does not match this organization's subscription.",
    };
  }

  if (
    eventType === "subscription.active" ||
    eventType === "subscription.renewed" ||
    eventType === "subscription.plan_changed"
  ) {
    const planCode =
      parsePlanCode(metadata.plan_code ?? data.plan_code) ?? existing?.plan_code ?? "pro";
    if (EXTENDED_PLANS.has(planCode) && !isExtendedPlansEnabled(env)) {
      return {
        rejected: true,
        status: 403,
        code: "EXTENDED_PLANS_DISABLED",
        message: "Extended plans are disabled.",
      };
    }
    const interval =
      parseInterval(
        metadata.plan_code ?? data.plan_code,
        metadata.billing_interval ?? data.billing_interval,
      ) ??
      existing?.billing_interval ??
      "monthly";
    const incomingProductId =
      typeof data.product_id === "string" && data.product_id.trim() ? data.product_id.trim() : null;
    if (incomingProductId) {
      const expectedStd =
        planCode === "pro" || planCode === "team"
          ? w7DodoProductId(w7Env, planCode, interval)
          : w7DodoProductId(w7Env, planCode, interval);
      const mappedStd = planForProduct(w7Env, incomingProductId);
      if (
        (expectedStd && incomingProductId !== expectedStd) ||
        (mappedStd && !mappedStd.startsWith(planCode))
      ) {
        return {
          rejected: true,
          status: 422,
          code: "PLAN_PRODUCT_MISMATCH",
          message: "Webhook product_id does not match the claimed plan.",
        };
      }
    }
    const rawQty = Number(data.quantity ?? metadata.seat_quantity ?? existing?.seat_quantity ?? 1);
    const seatQuantity =
      planCode === "free" || planCode === "pro"
        ? 1
        : Number.isInteger(rawQty) && rawQty >= 1
          ? Math.min(rawQty, 1000)
          : (existing?.seat_quantity ?? 1);

    const periodStart =
      typeof data.current_period_start === "string" ? data.current_period_start : nowIso;
    const periodEnd =
      typeof data.next_billing_date === "string"
        ? data.next_billing_date
        : typeof data.current_period_end === "string"
          ? data.current_period_end
          : new Date(now.getTime() + (interval === "yearly" ? 365 : 30) * DAY_MS).toISOString();
    const paidStartedAt = existing?.paid_started_at ?? nowIso;
    const refundableUntil =
      existing?.refundable_until ?? new Date(now.getTime() + REFUND_DAYS * DAY_MS).toISOString();
    const finalSubId = dodoSubId ?? existing?.dodo_subscription_id ?? `sub_${randomHex(12)}`;

    await env.DB.prepare(
      `INSERT INTO w7_billing_subscriptions_v2 (
         org_id, dodo_subscription_id, plan_code, billing_interval, seat_quantity, status,
         trial_started_at, trial_ends_at, paid_started_at, refundable_until,
         current_period_start, current_period_end, dunning_attempt, next_retry_at,
         cancel_at_period_end, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, 0, NULL, 0, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         dodo_subscription_id = COALESCE(excluded.dodo_subscription_id, w7_billing_subscriptions_v2.dodo_subscription_id),
         plan_code = excluded.plan_code,
         billing_interval = excluded.billing_interval,
         seat_quantity = excluded.seat_quantity,
         status = 'active',
         paid_started_at = COALESCE(w7_billing_subscriptions_v2.paid_started_at, excluded.paid_started_at),
         refundable_until = COALESCE(w7_billing_subscriptions_v2.refundable_until, excluded.refundable_until),
         current_period_start = excluded.current_period_start,
         current_period_end = excluded.current_period_end,
         dunning_attempt = 0,
         next_retry_at = NULL,
         cancel_at_period_end = 0,
         updated_at = excluded.updated_at`,
    )
      .bind(
        orgId,
        finalSubId,
        planCode,
        interval,
        seatQuantity,
        existing?.trial_started_at ?? null,
        existing?.trial_ends_at ?? null,
        paidStartedAt,
        refundableUntil,
        periodStart,
        periodEnd,
        nowIso,
      )
      .run();

    const invoiceRef =
      typeof data.invoice_id === "string" && data.invoice_id.trim() ? data.invoice_id.trim() : null;
    if (invoiceRef || eventType === "subscription.renewed") {
      const amountCents =
        typeof data.amount_cents === "number" &&
        Number.isInteger(data.amount_cents) &&
        data.amount_cents >= 0
          ? data.amount_cents
          : computePlanAmountCents(w7Env, planCode, interval, seatQuantity);
      await env.DB.prepare(
        `INSERT INTO w7_billing_invoices (
           id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity,
           amount_cents, currency, status, reason, trial_ends_at, refundable_until,
           refunded_cents, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'USD', 'paid', ?, ?, ?, 0, ?, ?)
         ON CONFLICT(dodo_invoice_id) DO NOTHING`,
      )
        .bind(
          `inv_${randomHex(12)}`,
          orgId,
          invoiceRef ?? `dinv_wh_${eventId}`,
          planCode,
          interval,
          seatQuantity,
          amountCents,
          eventType,
          existing?.trial_ends_at ?? null,
          refundableUntil,
          nowIso,
          nowIso,
        )
        .run();
    }

    return {
      rejected: false,
      body: { status: "active", plan_code: planCode, seat_quantity: seatQuantity },
      audit: { plan_code: planCode, billing_interval: interval, seat_quantity: seatQuantity },
    };
  }

  if (eventType === "payment.failed") {
    if (!existing) {
      return {
        rejected: true,
        status: 422,
        code: "SUBSCRIPTION_NOT_FOUND",
        message: "No subscription exists for failed payment event.",
      };
    }
    const nextAttempt = (existing.dunning_attempt ?? 0) + 1;
    const retryHours = Math.min(72, 24 * nextAttempt);
    const nextRetryAt =
      typeof data.next_retry_at === "string"
        ? data.next_retry_at
        : new Date(now.getTime() + retryHours * 3_600_000).toISOString();
    const dodoInvId =
      typeof data.invoice_id === "string" && data.invoice_id.trim()
        ? data.invoice_id.trim()
        : `dinv_fail_${eventId}`;
    const amountCents =
      typeof data.amount_cents === "number" &&
      Number.isInteger(data.amount_cents) &&
      data.amount_cents >= 0
        ? data.amount_cents
        : computePlanAmountCents(
            w7Env,
            existing.plan_code,
            existing.billing_interval,
            existing.seat_quantity,
          );

    await env.DB.batch([
      env.DB.prepare(
        `UPDATE w7_billing_subscriptions_v2
         SET status = 'dunning', dunning_attempt = ?, next_retry_at = ?, updated_at = ?
         WHERE org_id = ?`,
      ).bind(nextAttempt, nextRetryAt, nowIso, orgId),
      env.DB.prepare(
        `INSERT INTO w7_billing_invoices (
           id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity,
           amount_cents, currency, status, reason, trial_ends_at, refundable_until,
           refunded_cents, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'USD', 'payment_failed', 'payment_failed', ?, ?, 0, ?, ?)
         ON CONFLICT(dodo_invoice_id) DO UPDATE SET status = 'payment_failed', updated_at = excluded.updated_at`,
      ).bind(
        `inv_${randomHex(12)}`,
        orgId,
        dodoInvId,
        existing.plan_code,
        existing.billing_interval,
        existing.seat_quantity,
        amountCents,
        existing.trial_ends_at,
        existing.refundable_until,
        nowIso,
        nowIso,
      ),
    ]);

    return {
      rejected: false,
      body: { status: "dunning", dunning_attempt: nextAttempt, next_retry_at: nextRetryAt },
      audit: { dunning_attempt: nextAttempt, next_retry_at: nextRetryAt },
    };
  }

  if (eventType === "payment.succeeded") {
    if (!existing) {
      return {
        rejected: true,
        status: 422,
        code: "SUBSCRIPTION_NOT_FOUND",
        message: "No subscription exists for payment succeeded event.",
      };
    }
    const paidStartedAt = existing.paid_started_at ?? nowIso;
    const refundableUntil =
      existing.refundable_until ?? new Date(now.getTime() + REFUND_DAYS * DAY_MS).toISOString();
    const dodoInvId =
      typeof data.invoice_id === "string" && data.invoice_id.trim()
        ? data.invoice_id.trim()
        : `dinv_ok_${eventId}`;
    const amountCents =
      typeof data.amount_cents === "number" &&
      Number.isInteger(data.amount_cents) &&
      data.amount_cents >= 0
        ? data.amount_cents
        : computePlanAmountCents(
            w7Env,
            existing.plan_code,
            existing.billing_interval,
            existing.seat_quantity,
          );

    await env.DB.batch([
      env.DB.prepare(
        `UPDATE w7_billing_subscriptions_v2
         SET status = 'active',
             dunning_attempt = 0,
             next_retry_at = NULL,
             paid_started_at = COALESCE(paid_started_at, ?),
             refundable_until = COALESCE(refundable_until, ?),
             updated_at = ?
         WHERE org_id = ?`,
      ).bind(paidStartedAt, refundableUntil, nowIso, orgId),
      env.DB.prepare(
        `INSERT INTO w7_billing_invoices (
           id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity,
           amount_cents, currency, status, reason, trial_ends_at, refundable_until,
           refunded_cents, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'USD', 'paid', 'payment_succeeded', ?, ?, 0, ?, ?)
         ON CONFLICT(dodo_invoice_id) DO UPDATE SET status = 'paid', reason = 'payment_succeeded', updated_at = excluded.updated_at`,
      ).bind(
        `inv_${randomHex(12)}`,
        orgId,
        dodoInvId,
        existing.plan_code,
        existing.billing_interval,
        existing.seat_quantity,
        amountCents,
        existing.trial_ends_at,
        refundableUntil,
        nowIso,
        nowIso,
      ),
    ]);

    return {
      rejected: false,
      body: { status: "active", recovered_from_dunning: existing.status === "dunning" },
      audit: { recovered_from_dunning: existing.status === "dunning", amount_cents: amountCents },
    };
  }

  if (eventType === "subscription.cancelled") {
    if (existing) {
      await env.DB.prepare(
        `UPDATE w7_billing_subscriptions_v2
         SET status = 'cancelled', cancel_at_period_end = 0, updated_at = ?
         WHERE org_id = ?`,
      )
        .bind(nowIso, orgId)
        .run();
    }
    return {
      rejected: false,
      body: { status: "cancelled" },
      audit: { status: "cancelled" },
    };
  }

  if (eventType === "refund.succeeded") {
    if (existing) {
      await env.DB.prepare(
        `UPDATE w7_billing_subscriptions_v2
         SET status = 'refunded', cancel_at_period_end = 0, updated_at = ?
         WHERE org_id = ?`,
      )
        .bind(nowIso, orgId)
        .run();
    }
    const targetInvoiceId =
      typeof data.invoice_id === "string" && data.invoice_id.trim() ? data.invoice_id.trim() : null;
    if (targetInvoiceId) {
      await env.DB.prepare(
        `UPDATE w7_billing_invoices
         SET status = 'refunded', refunded_cents = amount_cents, updated_at = ?
         WHERE org_id = ? AND (id = ? OR dodo_invoice_id = ?)`,
      )
        .bind(nowIso, orgId, targetInvoiceId, targetInvoiceId)
        .run();
    } else {
      await env.DB.prepare(
        `UPDATE w7_billing_invoices
         SET status = 'refunded', refunded_cents = amount_cents, updated_at = ?
         WHERE id = (
           SELECT id FROM w7_billing_invoices
           WHERE org_id = ? AND status = 'paid'
           ORDER BY created_at DESC LIMIT 1
         )`,
      )
        .bind(nowIso, orgId)
        .run();
    }
    return {
      rejected: false,
      body: { status: "refunded" },
      audit: { status: "refunded" },
    };
  }

  return {
    rejected: false,
    body: { ignored: true },
    audit: { ignored: true },
  };
}
