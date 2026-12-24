import { PLANS, isId } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { TEAM_MAX_SEATS } from "./billing-plans";
import {
  DAY_MS,
  DODO_API_BASES,
  GRACE_WINDOW_DAYS,
  REFUND_WINDOW_DAYS,
  cancelSubscription,
  changeSubscriptionPlan,
  checkTrialEligibility,
  computeExtendedPlanAmountCents,
  createCheckoutSession,
  dodoApiBase,
  getBlockingPaidSubscription,
  getOrgBillingHistory,
  getPrimarySubscriptionRow,
  isRealUpstreamDodoSubId,
  isSyntheticSubId,
  normalizeInvoiceForApi,
  normalizeRowInterval,
  normalizeRowSeats,
  normalizeRowTier,
  normalizeUnifiedStatus,
  registerBillingCacheInvalidator,
  requireDodoConfig,
  refundSubscription,
  type BillingEnv,
  type BillingInvoiceRow,
  type BillingSubscriptionRow,
} from "./billing-service";
import { handleDodoWebhook } from "./billing-webhook";
import { applyD1BookmarkHeader, openReadDbSession } from "./d1-session";
import { resolveEntitlement } from "./entitlements";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { verifyPlatformAdmin } from "./platform-admin";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { resolveW7HumanRole } from "./w7-team-enterprise-growth";

export type AppEnv = {
  Bindings: Env;
  Variables: { requestId: string };
};

type ApiApp = Hono<AppEnv>;
type Ctx = Context<AppEnv>;

export type W7PlanCode = "free" | "pro" | "team" | "business" | "enterprise";
export type W7BillingInterval = "monthly" | "yearly";
export type W7SubscriptionStatus =
  | "free"
  | "pending"
  | "trialing"
  | "active"
  | "past_due"
  | "dunning"
  | "canceled"
  | "cancelled"
  | "refunded"
  | "disputed";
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
  | "tasks"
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
  }): Promise<{
    dodo_subscription_id?: string;
    dodo_invoice_id?: string;
    checkout_url?: string;
  }>;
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
  DODO_PAYMENTS_API_BASE?: string;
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
  OVERAGE_RATE_STORAGE_GB_CENTS?: string;
  OVERAGE_RATE_STORAGE_GIB_CENTS?: string;
  OVERAGE_RATE_STORAGE_BYTE_CENTS?: string;
  OVERAGE_RATE_STORAGE_BYTES_CENTS?: string;
};

interface SubscriptionV2Row {
  org_id: string;
  dodo_subscription_id: string | null;
  dodo_customer_id?: string | null;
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
  grace_until?: string | null;
  dunning_attempt: number;
  next_retry_at: string | null;
  cancel_at_period_end: number;
  dodo_cancel_pending?: number;
  refund_status?: string;
  dispute_status?: string;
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
  source_event_id?: string;
}

interface UsageEventRow {
  event_id: string;
  org_id: string;
  period_ym: string;
  created_at: string;
  status: "pending" | "metered" | "completed";
  payload_json: string;
  previous_meter_json: string;
  live_snapshot_json: string;
  quota_snapshot_json: string;
  rate_snapshot_json: string;
  overage_enabled: number;
  completed_at: string | null;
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
    rooms_per_seat: boolean;
    agents_base: number | null;
    agents_per_seat: boolean;
    history_days: number;
    packs: number | null;
    integrations: number | null;
  };
  quotas: {
    agent_messages: number;
    agent_messages_per_seat: boolean;
    tool_calls: number;
    tool_calls_per_seat: boolean;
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

const TRIAL_DAYS = REFUND_WINDOW_DAYS;
const REFUND_DAYS = REFUND_WINDOW_DAYS;
const GRACE_DAYS = GRACE_WINDOW_DAYS;
const GIB_BYTES = 1_073_741_824;
const PERIOD_YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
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
    event_id: z
      .string()
      .trim()
      .min(8)
      .max(160)
      .regex(/^[A-Za-z0-9_.:-]+$/)
      .optional(),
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
  seat_quantity: z.number().int().min(1).max(TEAM_MAX_SEATS).optional(),
});

const subscriptionSchema = z.object({
  plan_code: z.enum(["free", "pro", "team", "business", "enterprise"]),
  billing_interval: z.enum(["monthly", "yearly"]).optional(),
  seat_quantity: z.number().int().min(1).max(TEAM_MAX_SEATS).optional(),
  action: z
    .enum(["activate", "change_plan", "change_interval", "update_seats"])
    .optional()
    .default("activate"),
});

const cancelSchema = z.object({
  immediate: z.boolean().optional(),
  cancel_at_period_end: z.boolean().optional().default(true),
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
    "tasks",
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
  if (plan === "free" || plan === "pro" || plan === "team") {
    const canonical = PLANS[plan];
    const tasksQuota = plan === "free" ? 100 : plan === "pro" ? 2000 : 10000;
    const runnerQuota = plan === "free" ? 60 : plan === "pro" ? 600 : 2000;
    return {
      plan_code: canonical.tier,
      monthly_cents: Math.round(canonical.monthlyPriceUsd * 100),
      yearly_cents: Math.round(canonical.yearlyPriceUsd * 100),
      currency: "USD",
      seat_based: canonical.seatBased,
      min_seats: canonical.minSeats,
      max_seats: canonical.maxSeats,
      trial_days: canonical.trialDays,
      refund_days: canonical.refundDays,
      extended: false,
      limits: {
        rooms: canonical.maxActiveRooms,
        rooms_per_seat: canonical.perSeat.maxActiveRooms,
        agents_base: canonical.maxActiveAgents,
        agents_per_seat: canonical.perSeat.maxActiveAgents,
        history_days: canonical.historyDays,
        packs: canonical.features.packs,
        integrations: canonical.features.integrations,
      },
      quotas: {
        agent_messages: canonical.maxToolCallsPerMonth,
        agent_messages_per_seat: canonical.perSeat.maxToolCallsPerMonth,
        tool_calls: canonical.maxToolCallsPerMonth,
        tool_calls_per_seat: canonical.perSeat.maxToolCallsPerMonth,
        tasks_completed: tasksQuota,
        tasks_completed_per_seat: canonical.seatBased,
        runner_minutes: runnerQuota,
        runner_minutes_per_seat: canonical.seatBased,
        storage_bytes: canonical.maxStorageBytes,
        storage_bytes_per_seat: canonical.perSeat.maxStorageBytes,
        packs_installed: canonical.features.packs,
        integrations_active: canonical.features.integrations,
      },
    };
  }
  switch (plan) {
    case "business":
      return {
        plan_code: "business",
        monthly_cents: envInt(env.BILLING_BUSINESS_MONTHLY_CENTS, 4900),
        yearly_cents: envInt(env.BILLING_BUSINESS_YEARLY_CENTS, 49000),
        currency: "USD",
        seat_based: true,
        min_seats: 1,
        max_seats: TEAM_MAX_SEATS,
        trial_days: TRIAL_DAYS,
        refund_days: REFUND_DAYS,
        extended: true,
        limits: {
          rooms: null,
          rooms_per_seat: false,
          agents_base: null,
          agents_per_seat: false,
          history_days: 365,
          packs: null,
          integrations: null,
        },
        quotas: {
          agent_messages: 500000,
          agent_messages_per_seat: true,
          tool_calls: 500000,
          tool_calls_per_seat: true,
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
        max_seats: TEAM_MAX_SEATS,
        trial_days: TRIAL_DAYS,
        refund_days: REFUND_DAYS,
        extended: true,
        limits: {
          rooms: null,
          rooms_per_seat: false,
          agents_base: null,
          agents_per_seat: false,
          history_days: 730,
          packs: null,
          integrations: null,
        },
        quotas: {
          agent_messages: 2000000,
          agent_messages_per_seat: true,
          tool_calls: 2000000,
          tool_calls_per_seat: true,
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
    case "storage_bytes": {
      const gbRaw = env.OVERAGE_RATE_STORAGE_GB_CENTS ?? env.OVERAGE_RATE_STORAGE_GIB_CENTS;
      if (gbRaw !== undefined) {
        return envInt(gbRaw, 25);
      }
      const byteRaw = env.OVERAGE_RATE_STORAGE_BYTE_CENTS ?? env.OVERAGE_RATE_STORAGE_BYTES_CENTS;
      if (byteRaw !== undefined) {
        const parsed = Number(byteRaw);
        if (Number.isFinite(parsed) && parsed >= 0) {
          return parsed > 0 && parsed < 1
            ? Math.max(1, Math.round(parsed * GIB_BYTES))
            : Math.round(parsed);
        }
      }
      return 25;
    }
  }
}

function estimateOverageMetricCents(
  env: W7Env,
  metric: W7OverageMetric,
  overageUnits: number,
): number {
  if (!isOverageEnabled(env) || overageUnits <= 0) return 0;
  if (metric === "storage_bytes") {
    const gbRaw = env.OVERAGE_RATE_STORAGE_GB_CENTS ?? env.OVERAGE_RATE_STORAGE_GIB_CENTS;
    const byteRaw = env.OVERAGE_RATE_STORAGE_BYTE_CENTS ?? env.OVERAGE_RATE_STORAGE_BYTES_CENTS;
    if (gbRaw === undefined && byteRaw !== undefined) {
      const parsed = Number(byteRaw);
      return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(overageUnits * parsed) : 0;
    }
    const ratePerGbCents = envInt(gbRaw, 25);
    return ratePerGbCents > 0 ? Math.ceil((overageUnits / GIB_BYTES) * ratePerGbCents) : 0;
  }
  return Math.round(overageUnits * overageRateCentsFor(env, metric));
}

function estimateOveragePerUnitCents(env: W7Env, metric: W7OverageMetric): number {
  if (!isOverageEnabled(env)) return 0;
  if (metric !== "storage_bytes") return overageRateCentsFor(env, metric);
  const gbRaw = env.OVERAGE_RATE_STORAGE_GB_CENTS ?? env.OVERAGE_RATE_STORAGE_GIB_CENTS;
  if (gbRaw !== undefined) {
    const ratePerGbCents = envInt(gbRaw, 25);
    return ratePerGbCents > 0 ? ratePerGbCents / GIB_BYTES : 0;
  }
  const byteRaw = env.OVERAGE_RATE_STORAGE_BYTE_CENTS ?? env.OVERAGE_RATE_STORAGE_BYTES_CENTS;
  if (byteRaw !== undefined) {
    const parsed = Number(byteRaw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 25 / GIB_BYTES;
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
    request: c.req.raw,
  };
  let auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    scopes[0]!,
    cookieCtx,
    c.req.raw,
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
        c.req.raw,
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

  const resolved = await resolveW7HumanRole(c.env, orgId, auth.actorId);
  if (!resolved.active || !resolved.role) {
    return jsonErr(c, 403, "FORBIDDEN", "Actor is not an active member of this organization.");
  }

  const role = resolved.role;
  if (options.allowedHumanRoles && !options.allowedHumanRoles.includes(role)) {
    return jsonErr(c, 403, "FORBIDDEN", "Insufficient role for this operation.");
  }

  return { orgId, actorType: "human", actorId: auth.actorId, role };
}

function mapUnifiedRowToV2Shape(
  orgId: string,
  row: BillingSubscriptionRow,
  history: { firstPaidAt: string | null; trialUsedAt: string | null; hasPriorRefund: boolean },
): SubscriptionV2Row {
  const tier = normalizeRowTier(row);
  const interval = normalizeRowInterval(row);
  const seats = normalizeRowSeats(row);
  const status = normalizeUnifiedStatus(row);
  const firstPaidAt = history.firstPaidAt ?? row.first_paid_at ?? null;
  const trialStartedAt = history.trialUsedAt ?? row.trial_used_at ?? null;
  const refundableUntil =
    firstPaidAt && !history.hasPriorRefund && Number.isFinite(Date.parse(firstPaidAt))
      ? new Date(Date.parse(firstPaidAt) + REFUND_DAYS * DAY_MS).toISOString()
      : null;
  return {
    org_id: row.org_id ?? orgId,
    dodo_subscription_id: isRealUpstreamDodoSubId(row.dodo_subscription_id)
      ? row.dodo_subscription_id
      : null,
    dodo_customer_id: row.dodo_customer_id ?? null,
    plan_code: tier,
    billing_interval: interval,
    seat_quantity: seats,
    status,
    trial_started_at: trialStartedAt,
    trial_ends_at: row.trial_ends_at ?? null,
    paid_started_at: firstPaidAt,
    refundable_until: refundableUntil,
    current_period_start: row.current_period_start ?? null,
    current_period_end: row.current_period_end ?? null,
    grace_until: row.grace_until ?? null,
    dunning_attempt: Number(row.dunning_attempt ?? 0),
    next_retry_at: row.next_retry_at ?? null,
    cancel_at_period_end: row.cancel_at_period_end === 1 ? 1 : 0,
    dodo_cancel_pending: row.dodo_cancel_pending === 1 ? 1 : 0,
    refund_status: row.refund_status || "none",
    dispute_status: row.dispute_status || "none",
    updated_at: row.updated_at,
  };
}

/** Reads the single unified `billing_subscriptions` source of truth (never `w7_billing_subscriptions_v2`). */
async function getSubscriptionRow(
  db: D1Database,
  orgId: string,
  now = new Date(),
): Promise<SubscriptionV2Row | null> {
  const row = await getPrimarySubscriptionRow(db, orgId, now);
  if (!row) return null;
  const history = await getOrgBillingHistory(db, orgId);
  return mapUnifiedRowToV2Shape(orgId, row, history);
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
  if (
    sub.status === "active" ||
    (sub.status === "disputed" && (sub.dispute_status || "none").toLowerCase() !== "lost")
  ) {
    if (sub.current_period_end) {
      const periodEndMs = Date.parse(sub.current_period_end);
      if (Number.isFinite(periodEndMs)) {
        if (sub.cancel_at_period_end === 1 && now.getTime() > periodEndMs) {
          return { planCode: "free", status: "canceled", seatQuantity: 1, graceActive: false };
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
    let graceActive: boolean;
    if (sub.grace_until) {
      const graceMs = Date.parse(sub.grace_until);
      graceActive = Number.isFinite(graceMs) && graceMs > now.getTime();
    } else {
      const graceAnchorRaw = sub.current_period_end ?? sub.trial_ends_at;
      const anchorMs = graceAnchorRaw ? Date.parse(graceAnchorRaw) : Number.NaN;
      graceActive = Number.isFinite(anchorMs) && now.getTime() <= anchorMs + GRACE_DAYS * DAY_MS;
    }
    if (graceActive) {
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
    tool_calls: spec.quotas.tool_calls_per_seat
      ? spec.quotas.tool_calls * seats
      : spec.quotas.tool_calls,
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
    rooms:
      spec.limits.rooms === null
        ? null
        : spec.limits.rooms_per_seat
          ? spec.limits.rooms * seats
          : spec.limits.rooms,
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

type W7LiveAggregates = Awaited<ReturnType<typeof computeLiveAggregates>>;

interface W7LiveAggregateCacheEntry {
  expiresAt: number;
  periodYm: string;
  subRow: SubscriptionV2Row | null;
  live: W7LiveAggregates;
}

const W7_LIVE_AGGREGATE_CACHE_TTL_MS = 30_000;
const W7_LIVE_AGGREGATE_CACHE_MAX_ORGS = 500;
const w7LiveAggregateCache = new WeakMap<D1Database, Map<string, W7LiveAggregateCacheEntry>>();

/** Invalidates the bounded 30s W7 subscription + live aggregate cache for a DB (or single orgId). */
export function invalidateW7LiveAggregateCache(db: D1Database, orgId?: string): void {
  const orgMap = w7LiveAggregateCache.get(db);
  if (!orgMap) return;
  if (orgId !== undefined) {
    orgMap.delete(orgId);
    return;
  }
  orgMap.clear();
}

registerBillingCacheInvalidator(invalidateW7LiveAggregateCache);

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
    const estimatedCents = enabled ? estimateOverageMetricCents(env, metric, overageUnits) : 0;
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
    case "tasks":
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
    `SELECT org_id, status FROM w4_pack_step_runs WHERE id = ? AND status = 'pending_approval' LIMIT 1`,
  )
    .bind(taskId)
    .first<{ org_id: string; status: string }>();
  if (stepRow && stepRow.org_id === orgId && stepRow.status === "pending_approval") {
    return { allow: true, in_flight: true, task_id: taskId, grace_reason: "IN_FLIGHT_WORK_EXEMPT" };
  }
  return { allow: false, reason: "NOT_FOUND" };
}

export async function resolveW7HistoryDays(env: Env, orgId: string): Promise<number | null> {
  if (!isUltraFlagEnabled(env, "W7_ENTITLEMENTS_V2_ENABLED")) {
    return null;
  }
  const w7Env = env as W7Env;
  const sub = isId(orgId, "org") ? await getSubscriptionRow(env.DB, orgId) : null;
  const effective = resolveEffectivePlanState(sub, new Date());
  const quotas = effectiveQuotas(w7Env, effective.planCode, effective.seatQuantity);
  return typeof quotas.history_days === "number" && quotas.history_days >= 1
    ? quotas.history_days
    : null;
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
  const evalNow = options.now ?? new Date();
  const flagEnabled = isUltraFlagEnabled(env, "W7_ENTITLEMENTS_V2_ENABLED");

  if (options.in_flight && normalized === "task" && options.task_id) {
    const flight = await allowInFlightWorkCompletion(env, orgId, options.task_id);
    if (flight.allow) {
      const currentPlan: W7PlanCode = flagEnabled
        ? resolveEffectivePlanState(await getSubscriptionRow(env.DB, orgId, evalNow), evalNow)
            .planCode
        : (await resolveEntitlement(env, orgId, evalNow)).tier;
      return {
        allow: true,
        enforced: flagEnabled,
        current_plan: currentPlan,
        resource: normalized,
        limit: null,
        current_usage: 0,
        grace_reason: "IN_FLIGHT_WORK_EXEMPT",
      };
    }
  }

  if (!flagEnabled) {
    const v1 = await resolveEntitlement(env, orgId, evalNow);
    return {
      allow: true,
      enforced: false,
      current_plan: v1.tier,
      resource: normalized,
      limit: null,
      current_usage: 0,
    };
  }

  const sub = await getSubscriptionRow(env.DB, orgId, evalNow);
  const effective = resolveEffectivePlanState(sub, evalNow);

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

export async function recordServerUsageMeters(
  env: Env,
  orgId: string,
  rawDelta: {
    event_id?: string;
    period_ym?: string;
    agent_messages?: number;
    tasks_completed?: number;
    runner_minutes?: number;
    storage_bytes?: number;
    packs_installed?: number;
    integrations_active?: number;
  },
): Promise<{
  org_id: string;
  period_ym: string;
  meters: UsageMeterRow;
  overage_enabled: boolean;
  estimated_cents: number;
  billed_status: W7BilledStatus;
  overage_items: ReturnType<typeof computeOveragePreview>["items"];
  recorded_ledger: OverageLedgerRow[];
} | null> {
  if (!isId(orgId, "org")) return null;
  const parsed = recordMeterSchema.safeParse(rawDelta);
  if (!parsed.success) return null;
  const input = parsed.data;
  const nowIso = new Date().toISOString();
  const periodYm = input.period_ym ?? nowIso.slice(0, 7);

  // Schema is migration-owned. Request paths must never execute DDL. Legacy callers without
  // an event id receive a unique id, while retriable producers must pass their stable id.
  const eventId = input.event_id?.trim() || `legacy:${orgId}:${periodYm}:${randomHex(16)}`;
  const storageEventId = `${orgId}:${eventId}`;
  const eventPayload = {
    agent_messages: input.agent_messages,
    tasks_completed: input.tasks_completed,
    runner_minutes: input.runner_minutes,
    storage_bytes: input.storage_bytes,
    packs_installed: input.packs_installed,
    integrations_active: input.integrations_active,
  };
  const payloadJson = JSON.stringify(eventPayload);

  const w7Env = env as W7Env;
  const useEdgeCache = isUltraFlagEnabled(env, "V9_EDGE_PERF_ENABLED");
  const mutatesResourceCounts =
    eventPayload.packs_installed !== 0 ||
    eventPayload.integrations_active !== 0 ||
    eventPayload.storage_bytes !== 0 ||
    eventPayload.tasks_completed !== 0;

  let subRow: SubscriptionV2Row | null;
  let live: W7LiveAggregates;

  if (useEdgeCache) {
    if (mutatesResourceCounts) {
      invalidateW7LiveAggregateCache(env.DB, orgId);
    }
    const nowMs = Date.now();
    let orgMap = w7LiveAggregateCache.get(env.DB);
    const cached = !mutatesResourceCounts ? orgMap?.get(orgId) : undefined;
    if (cached && cached.expiresAt > nowMs && cached.periodYm === periodYm) {
      subRow = cached.subRow;
      live = cached.live;
    } else {
      if (cached && orgMap) orgMap.delete(orgId);
      [subRow, live] = await Promise.all([
        getSubscriptionRow(env.DB, orgId),
        computeLiveAggregates(env.DB, orgId, periodYm),
      ]);
      if (!mutatesResourceCounts) {
        if (!orgMap) {
          orgMap = new Map<string, W7LiveAggregateCacheEntry>();
          w7LiveAggregateCache.set(env.DB, orgMap);
        }
        if (orgMap.size >= W7_LIVE_AGGREGATE_CACHE_MAX_ORGS && !orgMap.has(orgId)) {
          const oldestKey = orgMap.keys().next().value;
          if (oldestKey !== undefined) orgMap.delete(oldestKey);
        }
        orgMap.set(orgId, {
          expiresAt: Date.now() + W7_LIVE_AGGREGATE_CACHE_TTL_MS,
          periodYm,
          subRow,
          live,
        });
      }
    }
  } else {
    [subRow, live] = await Promise.all([
      getSubscriptionRow(env.DB, orgId),
      computeLiveAggregates(env.DB, orgId, periodYm),
    ]);
  }

  const effective = resolveEffectivePlanState(subRow);
  const quotas = effectiveQuotas(w7Env, effective.planCode, effective.seatQuantity);
  const quotaSnapshot = Object.fromEntries(
    OVERAGE_METRICS.map((metric) => [metric, quotas[metric]]),
  ) as Record<W7OverageMetric, number>;
  const overageEnabledAtEvent = isOverageEnabled(w7Env);
  const rateSnapshot = Object.fromEntries(
    OVERAGE_METRICS.map((metric) => [
      metric,
      {
        unit_rate_cents: overageEnabledAtEvent ? overageRateCentsFor(w7Env, metric) : 0,
        estimate_per_unit_cents: overageEnabledAtEvent
          ? estimateOveragePerUnitCents(w7Env, metric)
          : 0,
      },
    ]),
  ) as Record<W7OverageMetric, { unit_rate_cents: number; estimate_per_unit_cents: number }>;
  const liveSnapshot = {
    tasks_completed: live.tasks_completed,
    storage_bytes: live.storage_bytes,
  };

  // The AFTER INSERT trigger snapshots the previous meter and applies the delta in the same
  // SQLite transaction. If either write fails, the event claim also rolls back.
  await env.DB.prepare(
    `INSERT OR IGNORE INTO w7_usage_events (
       event_id, org_id, period_ym, created_at, payload_json,
       live_snapshot_json, quota_snapshot_json, rate_snapshot_json, overage_enabled
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      storageEventId,
      orgId,
      periodYm,
      nowIso,
      payloadJson,
      JSON.stringify(liveSnapshot),
      JSON.stringify(quotaSnapshot),
      JSON.stringify(rateSnapshot),
      overageEnabledAtEvent ? 1 : 0,
    )
    .run();

  const event = await env.DB.prepare(
    `SELECT event_id, org_id, period_ym, created_at, status, payload_json,
            previous_meter_json, live_snapshot_json, quota_snapshot_json,
            rate_snapshot_json, overage_enabled, completed_at
       FROM w7_usage_events
      WHERE event_id = ? AND org_id = ?`,
  )
    .bind(storageEventId, orgId)
    .first<UsageEventRow>();
  if (
    !event ||
    event.period_ym !== periodYm ||
    event.payload_json !== payloadJson ||
    (event.status !== "metered" && event.status !== "completed")
  ) {
    return null;
  }

  let previousMeter: typeof eventPayload;
  let eventLive: typeof liveSnapshot;
  let eventQuotas: Record<W7OverageMetric, number>;
  let eventRates: Record<
    W7OverageMetric,
    { unit_rate_cents: number; estimate_per_unit_cents: number }
  >;
  try {
    previousMeter = JSON.parse(event.previous_meter_json) as typeof eventPayload;
    eventLive = JSON.parse(event.live_snapshot_json) as typeof liveSnapshot;
    eventQuotas = JSON.parse(event.quota_snapshot_json) as Record<W7OverageMetric, number>;
    eventRates = JSON.parse(event.rate_snapshot_json) as Record<
      W7OverageMetric,
      { unit_rate_cents: number; estimate_per_unit_cents: number }
    >;
  } catch {
    return null;
  }
  if (
    !Object.values(previousMeter).every(Number.isFinite) ||
    !Object.values(eventLive).every(Number.isFinite) ||
    !OVERAGE_METRICS.every(
      (metric) =>
        Number.isFinite(eventQuotas[metric]) &&
        Number.isFinite(eventRates[metric]?.unit_rate_cents) &&
        Number.isFinite(eventRates[metric]?.estimate_per_unit_cents),
    )
  ) {
    return null;
  }

  const updated = await env.DB.prepare(
    `SELECT * FROM w7_usage_meters WHERE org_id = ? AND period_ym = ?`,
  )
    .bind(orgId, periodYm)
    .first<UsageMeterRow>();
  if (!updated) return null;

  const previousUsage: Record<W7OverageMetric, number> = {
    agent_messages: previousMeter.agent_messages,
    tasks_completed: Math.max(previousMeter.tasks_completed, eventLive.tasks_completed),
    runner_minutes: previousMeter.runner_minutes,
    storage_bytes: Math.max(previousMeter.storage_bytes, eventLive.storage_bytes),
  };
  const eventNextUsage: Record<W7OverageMetric, number> = {
    agent_messages: previousMeter.agent_messages + eventPayload.agent_messages,
    tasks_completed: Math.max(
      previousMeter.tasks_completed + eventPayload.tasks_completed,
      eventLive.tasks_completed,
    ),
    runner_minutes: previousMeter.runner_minutes + eventPayload.runner_minutes,
    storage_bytes: Math.max(
      previousMeter.storage_bytes + eventPayload.storage_bytes,
      eventLive.storage_bytes,
    ),
  };
  const currentUsage: Record<W7OverageMetric, number> = {
    agent_messages: Number(updated.agent_messages),
    tasks_completed: Math.max(Number(updated.tasks_completed), live.tasks_completed),
    runner_minutes: Number(updated.runner_minutes),
    storage_bytes: Math.max(Number(updated.storage_bytes), live.storage_bytes),
  };
  const overage = computeOveragePreview(w7Env, currentUsage, quotas);

  const ledgerCandidates: OverageLedgerRow[] = [];
  if (event.overage_enabled === 1) {
    for (const metric of OVERAGE_METRICS) {
      const includedUnits = eventQuotas[metric];
      const nextTotal = eventNextUsage[metric];
      const deltaOverage = Math.max(0, nextTotal - Math.max(includedUnits, previousUsage[metric]));
      if (deltaOverage <= 0) continue;
      const rates = eventRates[metric];
      const estimatedCents =
        metric === "storage_bytes"
          ? Math.ceil(deltaOverage * rates.estimate_per_unit_cents)
          : Math.round(deltaOverage * rates.estimate_per_unit_cents);
      ledgerCandidates.push({
        id: `ovg_${randomHex(12)}`,
        org_id: orgId,
        period_ym: periodYm,
        metric,
        included_units: includedUnits,
        used_units: nextTotal,
        overage_units: deltaOverage,
        unit_rate_cents: rates.unit_rate_cents,
        estimated_cents: estimatedCents,
        billed_status: "recorded_preview",
        created_at: event.created_at,
        source_event_id: storageEventId,
      });
    }
  }

  // Ledger rows and completion state commit together. A failed ledger insert leaves the event
  // in "metered" so a replay can reconstruct the exact original ledger from stored snapshots.
  const completionStatements = ledgerCandidates.map((row) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO w7_overage_ledger (
         id, org_id, period_ym, metric, included_units, used_units,
         overage_units, unit_rate_cents, estimated_cents, billed_status, created_at, source_event_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      row.id,
      row.org_id,
      row.period_ym,
      row.metric,
      row.included_units,
      row.used_units,
      row.overage_units,
      row.unit_rate_cents,
      row.estimated_cents,
      row.billed_status,
      row.created_at,
      storageEventId,
    ),
  );
  completionStatements.push(
    env.DB.prepare(
      `UPDATE w7_usage_events
          SET status = 'completed', completed_at = COALESCE(completed_at, ?)
        WHERE event_id = ? AND org_id = ? AND status IN ('metered', 'completed')`,
    ).bind(nowIso, storageEventId, orgId),
  );
  await env.DB.batch(completionStatements);

  const ledgerResult = await env.DB.prepare(
    `SELECT * FROM w7_overage_ledger
      WHERE org_id = ? AND period_ym = ? AND source_event_id = ?
      ORDER BY metric`,
  )
    .bind(orgId, periodYm, storageEventId)
    .all<OverageLedgerRow>();

  return {
    org_id: orgId,
    period_ym: periodYm,
    meters: updated,
    overage_enabled: overage.overage_enabled,
    estimated_cents: overage.estimated_cents,
    billed_status: overage.billed_status,
    overage_items: overage.items,
    recorded_ledger: ledgerResult.results ?? [],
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
      allowedHumanRoles: ["owner", "admin", "billing"],
    });
    if (actor instanceof Response) return actor;

    const periodYm = c.req.query("period_ym") ?? new Date().toISOString().slice(0, 7);
    if (!PERIOD_YM_RE.test(periodYm)) {
      return jsonErr(c, 400, "INVALID_PERIOD", "period_ym must be YYYY-MM.");
    }

    const w7Env = c.env as W7Env;
    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const readDb = readSession.db as D1Database;
    const [meterRow, subRow, live, ledgerRows] = await Promise.all([
      readDb
        .prepare(`SELECT * FROM w7_usage_meters WHERE org_id = ? AND period_ym = ? LIMIT 1`)
        .bind(actor.orgId, periodYm)
        .first<UsageMeterRow>(),
      getSubscriptionRow(readDb, actor.orgId),
      computeLiveAggregates(readDb, actor.orgId, periodYm),
      readDb
        .prepare(
          `SELECT * FROM w7_overage_ledger WHERE org_id = ? AND period_ym = ? ORDER BY created_at DESC LIMIT 50`,
        )
        .bind(actor.orgId, periodYm)
        .all<OverageLedgerRow>(),
    ]);
    applyD1BookmarkHeader(c, readSession);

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
    const admin = await verifyPlatformAdmin(c);
    if (!admin) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Metering writes are restricted to internal platform administrators.",
      );
    }
    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    const orgRow = await c.env.DB.prepare(
      `SELECT id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId)
      .first<{ id: string }>();
    if (!orgRow) {
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const rawBody = await readJsonBody(c);
    if (!rawBody) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    }
    const parsed = recordMeterSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonErr(c, 400, "INVALID_INPUT", parsed.error.issues[0]?.message ?? "Invalid input.");
    }

    const eventId = c.req.header("idempotency-key") ?? (rawBody.event_id as string | undefined);
    if (!eventId) {
      return jsonErr(c, 400, "INVALID_IDEMPOTENCY_KEY", "A stable usage event id is required.");
    }
    const recorded = await recordServerUsageMeters(c.env, orgId, {
      ...parsed.data,
      event_id: eventId,
    });
    if (!recorded) {
      return jsonErr(c, 500, "METERING_WRITE_FAILED", "Could not update usage meters.");
    }

    return c.json(recorded);
  });

  // ------------------------------------------------------------------ W7-2 Billing Lifecycle v2
  // Thin alias routes delegating to the unified billing-service.ts & billing-webhook.ts
  // (single source of truth: billing_subscriptions + w7_billing_invoices; no POST /subscriptions).
  app.use("/orgs/:orgId/billing/v2", requireUltraFlag("W7_DODO_LIFECYCLE_ENABLED"));
  app.use("/orgs/:orgId/billing/v2/*", requireUltraFlag("W7_DODO_LIFECYCLE_ENABLED"));
  app.use("/billing/v2/*", requireUltraFlag("W7_DODO_LIFECYCLE_ENABLED"));

  app.get("/orgs/:orgId/billing/v2", async (c) => {
    const rbacV2 = isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED");
    const actor = await resolveW7Actor(c, {
      requireHuman: true,
      allowedHumanRoles: rbacV2
        ? ["owner", "admin", "billing"]
        : ["owner", "admin", "member", "billing", "guest", "viewer"],
    });
    if (actor instanceof Response) return actor;

    const w7Env = c.env as W7Env;
    const now = new Date();
    const nowIso = now.toISOString();
    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const readDb = readSession.db as D1Database;
    const [subRow, invoicesRes, lockRow, orgRow] = await Promise.all([
      getSubscriptionRow(readDb, actor.orgId, now),
      readDb
        .prepare(
          `SELECT * FROM w7_billing_invoices WHERE org_id = ? ORDER BY created_at DESC LIMIT 100`,
        )
        .bind(actor.orgId)
        .all<BillingInvoiceRow>(),
      readDb
        .prepare(`SELECT locked, reason FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
        .bind(actor.orgId)
        .first<{ locked: number; reason: string }>(),
      readDb
        .prepare(`SELECT created_by_user_id FROM organizations WHERE id = ? LIMIT 1`)
        .bind(actor.orgId)
        .first<{ created_by_user_id: string }>(),
    ]);
    const trialCheck = orgRow
      ? await checkTrialEligibility(readDb, actor.orgId, orgRow.created_by_user_id)
      : { eligible: true, trialUsedAt: null };
    applyD1BookmarkHeader(c, readSession);

    const subscription = subRow ?? defaultFreeSubscription(actor.orgId, nowIso);
    const rawInvoices = invoicesRes.results ?? [];
    const invoices = rawInvoices.map(normalizeInvoiceForApi);
    const effective = resolveEffectivePlanState(subRow, now);
    const activeSpec = getPlanSpec(w7Env, effective.planCode);
    const extendedEnabled = isExtendedPlansEnabled(c.env);
    const visiblePlanCodes: W7PlanCode[] = extendedEnabled
      ? ["free", "pro", "team", "business", "enterprise"]
      : ["free", "pro", "team"];

    const refundDeadlineMs = effectiveRefundDeadlineMs(subscription);
    const hasUnrefundedPaidInvoice = rawInvoices.some((inv) => {
      const total = Number(inv.total_cents ?? inv.amount_cents);
      const invRefund = (inv.refund_status || "none").toLowerCase();
      const invDispute = (inv.dispute_status || "none").toLowerCase();
      return (
        inv.status === "paid" &&
        total > Number(inv.refunded_cents ?? 0) &&
        Boolean(inv.dodo_payment_id) &&
        (invRefund === "none" || invRefund === "failed") &&
        invDispute !== "opened" &&
        invDispute !== "lost"
      );
    });
    const subRefundStatus = (subscription.refund_status || "none").toLowerCase();
    const subDisputeStatus = (subscription.dispute_status || "none").toLowerCase();
    const refundEligible =
      refundDeadlineMs !== null &&
      now.getTime() <= refundDeadlineMs &&
      Boolean(subscription.paid_started_at) &&
      (subRefundStatus === "none" || subRefundStatus === "failed") &&
      subscription.status !== "refunded" &&
      subscription.status !== "disputed" &&
      subDisputeStatus !== "opened" &&
      subDisputeStatus !== "lost" &&
      hasUnrefundedPaidInvoice;

    const dodoHost = dodoApiBase(w7Env) ?? DODO_API_BASES.test;

    return c.json({
      org_id: actor.orgId,
      can_manage: ["owner", "admin", "billing"].includes(actor.role),
      abuse_locked: lockRow?.locked === 1,
      subscription,
      effective_plan: effective.planCode,
      plan: activeSpec,
      available_plans: visiblePlanCodes.map((code) => getPlanSpec(w7Env, code)),
      invoices,
      trial: {
        eligible: trialCheck.eligible,
        used: !trialCheck.eligible,
        active:
          subscription.status === "trialing" &&
          Boolean(!subscription.trial_ends_at || subscription.trial_ends_at > nowIso),
        trial_started_at: trialCheck.trialUsedAt ?? subscription.trial_started_at,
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

    const rawBody = await readJsonBody(c);
    if (!rawBody) return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    const parsed = trialSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonErr(c, 400, "INVALID_INPUT", parsed.error.issues[0]?.message ?? "Invalid input.");
    }

    const { plan_code: planCode, billing_interval: interval } = parsed.data;
    const seatQuantity =
      planCode === "pro"
        ? (parsed.data.seat_quantity ?? 1)
        : (parsed.data.seat_quantity ?? getPlanSpec(c.env as W7Env, planCode).min_seats);

    if (!requireDodoConfig(c.env as BillingEnv)) {
      return jsonErr(
        c,
        503,
        "BILLING_PROVIDER_UNCONFIGURED",
        "Billing provider is not configured.",
      );
    }

    const orgRow = await c.env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? LIMIT 1`,
    )
      .bind(actor.orgId)
      .first<{ created_by_user_id: string }>();
    if (!orgRow) return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");

    const outcome = await createCheckoutSession(c.env, c.get("requestId"), {
      orgId: actor.orgId,
      actorUserId: actor.actorId,
      ownerUserId: orgRow.created_by_user_id,
      rawPlan: planCode,
      rawInterval: interval,
      rawSeats: seatQuantity,
      callerIdempotencyKey: c.req.header("idempotency-key"),
      requireBillingEnabled: false,
      allowExtendedPlans: true,
      forceTrialOnly: true,
      fetcher: options.fetcher,
    });
    if (outcome.status !== 200) {
      return c.json(outcome.body, outcome.status);
    }
    const subscription =
      (await getSubscriptionRow(c.env.DB, actor.orgId)) ??
      defaultFreeSubscription(actor.orgId, new Date().toISOString());
    return c.json(
      {
        status: "pending",
        checkout_url: outcome.body.checkout_url ?? null,
        session_id: outcome.body.session_id ?? null,
        subscription,
        invoice: null,
        trial_days: TRIAL_DAYS,
      },
      202,
    );
  });

  app.post("/orgs/:orgId/billing/v2/subscription", async (c) => {
    const actor = await resolveW7Actor(c, {
      requireHuman: true,
      allowedHumanRoles: ["owner", "admin", "billing"],
    });
    if (actor instanceof Response) return actor;

    const rawBody = await readJsonBody(c);
    if (!rawBody) return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    const parsed = subscriptionSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonErr(c, 400, "INVALID_INPUT", parsed.error.issues[0]?.message ?? "Invalid input.");
    }

    const { plan_code: planCode } = parsed.data;
    const w7Env = c.env as W7Env;
    const now = new Date();
    const nowIso = now.toISOString();
    const existingBlocking = await getBlockingPaidSubscription(c.env.DB, actor.orgId, now);
    const existingV2 = await getSubscriptionRow(c.env.DB, actor.orgId, now);
    const interval: W7BillingInterval =
      parsed.data.billing_interval ?? existingV2?.billing_interval ?? "monthly";
    const dodoHost = dodoApiBase(w7Env) ?? DODO_API_BASES.test;

    if (planCode === "free") {
      if (
        !existingBlocking ||
        isSyntheticSubId(existingBlocking.dodo_subscription_id) ||
        !isRealUpstreamDodoSubId(existingBlocking.dodo_subscription_id)
      ) {
        return c.json({
          status: "free",
          checkout_url: null,
          subscription: existingV2 ?? defaultFreeSubscription(actor.orgId, nowIso),
          invoice: null,
          amount_cents: 0,
          currency: "USD",
          dodo_host: dodoHost,
        });
      }
      const outcome = await changeSubscriptionPlan(c.env, c.get("requestId"), {
        orgId: actor.orgId,
        actorUserId: actor.actorId,
        rawPlan: "free",
        callerIdempotencyKey: c.req.header("idempotency-key"),
        requireBillingEnabled: false,
        allowExtendedPlans: true,
        fetcher: options.fetcher,
      });
      if (outcome.status >= 400) return c.json(outcome.body, outcome.status);
      const subscription =
        (await getSubscriptionRow(c.env.DB, actor.orgId)) ??
        defaultFreeSubscription(actor.orgId, nowIso);
      return c.json({
        status: "cancel_scheduled",
        cancel_at_period_end: true,
        current_period_end: subscription.current_period_end,
        checkout_url: null,
        subscription,
        invoice: null,
        amount_cents: 0,
        currency: "USD",
        dodo_host: dodoHost,
      });
    }

    const spec = getPlanSpec(w7Env, planCode);
    const seatQuantity =
      planCode === "pro"
        ? (parsed.data.seat_quantity ?? 1)
        : (parsed.data.seat_quantity ?? existingV2?.seat_quantity ?? spec.min_seats);

    const hasActiveUpstream = Boolean(
      existingBlocking &&
      !isSyntheticSubId(existingBlocking.dodo_subscription_id) &&
      isRealUpstreamDodoSubId(existingBlocking.dodo_subscription_id),
    );
    if (hasActiveUpstream) {
      const outcome = await changeSubscriptionPlan(c.env, c.get("requestId"), {
        orgId: actor.orgId,
        actorUserId: actor.actorId,
        rawPlan: planCode,
        rawInterval: interval,
        rawSeats: seatQuantity,
        callerIdempotencyKey: c.req.header("idempotency-key"),
        requireBillingEnabled: false,
        allowExtendedPlans: true,
        fetcher: options.fetcher,
      });
      if (outcome.status >= 400) {
        if (outcome.status === 502) {
          return jsonErr(
            c,
            502,
            "DODO_UPSTREAM_ERROR",
            String(
              (outcome.body.error as { message?: string } | undefined)?.message ??
                "Dodo upstream error.",
            ),
          );
        }
        return c.json(outcome.body, outcome.status);
      }
      const subscription =
        (await getSubscriptionRow(c.env.DB, actor.orgId)) ??
        defaultFreeSubscription(actor.orgId, nowIso);
      const amountCents = computeExtendedPlanAmountCents(
        w7Env as BillingEnv,
        planCode,
        interval,
        seatQuantity,
      );
      return c.json(
        {
          status: "pending_webhook",
          checkout_url: null,
          dodo_subscription_id:
            outcome.body.dodo_subscription_id ?? existingBlocking!.dodo_subscription_id,
          pending_plan_code: planCode,
          pending_billing_interval: interval,
          pending_seat_quantity: seatQuantity,
          subscription,
          invoice: null,
          amount_cents: amountCents,
          currency: "USD",
          dodo_host: dodoHost,
        },
        202,
      );
    }

    const orgRow = await c.env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? LIMIT 1`,
    )
      .bind(actor.orgId)
      .first<{ created_by_user_id: string }>();
    if (!orgRow) return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");

    const outcome = await createCheckoutSession(c.env, c.get("requestId"), {
      orgId: actor.orgId,
      actorUserId: actor.actorId,
      ownerUserId: orgRow.created_by_user_id,
      rawPlan: planCode,
      rawInterval: interval,
      rawSeats: seatQuantity,
      callerIdempotencyKey: c.req.header("idempotency-key"),
      requireBillingEnabled: false,
      allowExtendedPlans: true,
      fetcher: options.fetcher,
    });
    if (outcome.status >= 400) {
      if (outcome.status === 502) {
        return jsonErr(
          c,
          502,
          "DODO_UPSTREAM_ERROR",
          String(
            (outcome.body.error as { message?: string } | undefined)?.message ??
              "Dodo upstream error.",
          ),
        );
      }
      return c.json(outcome.body, outcome.status);
    }

    const subscription =
      (await getSubscriptionRow(c.env.DB, actor.orgId)) ??
      defaultFreeSubscription(actor.orgId, nowIso);
    const amountCents = computeExtendedPlanAmountCents(
      w7Env as BillingEnv,
      planCode,
      interval,
      seatQuantity,
    );
    return c.json(
      {
        status: "pending",
        checkout_url: outcome.body.checkout_url ?? null,
        session_id: outcome.body.session_id ?? null,
        dodo_subscription_id: subscription.dodo_subscription_id,
        pending_plan_code: planCode,
        pending_billing_interval: interval,
        pending_seat_quantity: seatQuantity,
        subscription,
        invoice: null,
        amount_cents: amountCents,
        currency: "USD",
        dodo_host: dodoHost,
      },
      202,
    );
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

    const outcome = await cancelSubscription(c.env, c.get("requestId"), {
      orgId: actor.orgId,
      actorUserId: actor.actorId,
      cancelAtPeriodEnd: parsed.data.cancel_at_period_end,
      immediate: parsed.data.immediate === true,
      reason: parsed.data.reason,
      callerIdempotencyKey: c.req.header("idempotency-key"),
      requireBillingEnabled: false,
      fetcher: options.fetcher,
    });
    if (outcome.status >= 400) return c.json(outcome.body, outcome.status);
    const subscription = await getSubscriptionRow(c.env.DB, actor.orgId);
    return c.json({ ok: true, subscription }, 200);
  });

  app.post("/orgs/:orgId/billing/v2/refund", async (c) => {
    const actor = await resolveW7Actor(c, {
      requireHuman: true,
      allowedHumanRoles: ["owner"],
    });
    if (actor instanceof Response) return actor;

    const rawBody = await readJsonBody(c);
    if (!rawBody) return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    const parsed = refundSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonErr(c, 400, "INVALID_INPUT", parsed.error.issues[0]?.message ?? "Invalid input.");
    }

    const outcome = await refundSubscription(c.env, c.get("requestId"), {
      orgId: actor.orgId,
      actorUserId: actor.actorId,
      invoiceId: parsed.data.invoice_id,
      reason: parsed.data.reason,
      callerIdempotencyKey: c.req.header("idempotency-key"),
      requireBillingEnabled: false,
      fetcher: options.fetcher,
    });
    if (outcome.status >= 400) return c.json(outcome.body, outcome.status);
    const subscription = await getSubscriptionRow(c.env.DB, actor.orgId);
    return c.json({ ...outcome.body, subscription }, 200);
  });

  app.post("/billing/v2/webhook", (c) => handleDodoWebhook(c, { requireBillingEnabled: false }));

  // ------------------------------------------------------------------ W7-3 Entitlements v2
  app.use("/orgs/:orgId/entitlements/v2", requireUltraFlag("W7_ENTITLEMENTS_V2_ENABLED"));
  app.use("/orgs/:orgId/entitlements/v2/*", requireUltraFlag("W7_ENTITLEMENTS_V2_ENABLED"));

  app.get("/orgs/:orgId/entitlements/v2", async (c) => {
    const actor = await resolveW7Actor(c, {
      requireHuman: true,
      allowedHumanRoles: ["owner", "admin", "billing"],
    });
    if (actor instanceof Response) return actor;

    const w7Env = c.env as W7Env;
    const now = new Date();
    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const readDb = readSession.db as D1Database;
    const [sub, live, abuseLocked] = await Promise.all([
      getSubscriptionRow(readDb, actor.orgId),
      computeLiveAggregates(readDb, actor.orgId, now.toISOString().slice(0, 7)),
      isOrgAbuseLocked(readDb, actor.orgId),
    ]);
    applyD1BookmarkHeader(c, readSession);
    const effective = resolveEffectivePlanState(sub, now);
    const quotas = effectiveQuotas(w7Env, effective.planCode, effective.seatQuantity);

    return c.json({
      org_id: actor.orgId,
      abuse_locked: abuseLocked,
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
        rooms: !abuseLocked && (quotas.rooms === null || live.rooms_active < quotas.rooms),
        agents: !abuseLocked && (quotas.agents === null || live.agents_active < quotas.agents),
        packs:
          !abuseLocked &&
          (quotas.packs_installed === null || live.packs_installed < quotas.packs_installed),
        integrations:
          !abuseLocked &&
          (quotas.integrations_active === null ||
            live.integrations_active < quotas.integrations_active),
      },
      in_flight_work_exempt: true,
      upgrade_url: "/app/commercial",
    });
  });

  app.post("/orgs/:orgId/entitlements/v2/check", async (c) => {
    const actor = await resolveW7Actor(c, {
      requireHuman: true,
      allowedHumanRoles: ["owner", "admin", "billing"],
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

function effectiveRefundDeadlineMs(sub: SubscriptionV2Row): number | null {
  if (sub.refundable_until === null) {
    return null;
  }
  const candidates: number[] = [];
  if (sub.paid_started_at) {
    const ms = Date.parse(sub.paid_started_at);
    if (Number.isFinite(ms)) candidates.push(ms + REFUND_DAYS * DAY_MS);
  }
  if (sub.refundable_until) {
    const ms = Date.parse(sub.refundable_until);
    if (Number.isFinite(ms)) candidates.push(ms);
  }
  return candidates.length > 0 ? Math.min(...candidates) : null;
}
