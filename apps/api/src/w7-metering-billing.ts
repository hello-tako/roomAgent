import { isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { TEAM_MAX_SEATS, isPaidPlan, planForProduct, productForPlan } from "./billing-plans";
import { DODO_API_BASES, dodoApiBase, verifyStandardWebhook } from "./billing-route";
import { applyD1BookmarkHeader, openReadDbSession } from "./d1-session";
import { graceUntil, resolveEntitlement } from "./entitlements";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { verifyPlatformAdmin } from "./platform-admin";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { resolveW7HumanRole } from "./w7-team-enterprise-growth";
import { fetchWithTimeout } from "./webhooks-route";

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
  dodo_invoice_id: string | null;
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
const GIB_BYTES = 1_073_741_824;
const DODO_HTTP_TIMEOUT_MS = 5_000;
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

class DodoUpstreamError extends Error {
  readonly status: number;

  constructor(statusOrMessage: number | string, maybeMessage?: string) {
    const status = typeof statusOrMessage === "number" ? statusOrMessage : 502;
    const message =
      typeof statusOrMessage === "number"
        ? (maybeMessage ?? "Dodo upstream request failed.")
        : statusOrMessage;
    super(message);
    this.name = "DodoUpstreamError";
    this.status = status;
  }
}

async function dodoFetch(fetcher: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchWithTimeout(
      fetcher,
      url,
      { ...init, redirect: "manual" },
      DODO_HTTP_TIMEOUT_MS,
    );
  } catch (err) {
    if (err instanceof DodoUpstreamError) {
      throw err;
    }
    throw new DodoUpstreamError(502, "Dodo upstream request failed.");
  }
}

function isRealUpstreamDodoSubId(value: string | null | undefined): value is string {
  return Boolean(value && !value.startsWith("sub_local_") && /^sub_[A-Za-z0-9_-]+$/.test(value));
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

function w7PlanIntervalForProduct(
  env: W7Env,
  productId: string,
): { code: string; planCode: W7PlanCode; interval: W7BillingInterval } | null {
  const trimmed = productId.trim();
  if (!trimmed) return null;
  const std = planForProduct(env, trimmed);
  if (std) {
    const planCode: W7PlanCode = std.startsWith("team_") ? "team" : "pro";
    const interval: W7BillingInterval = std.endsWith("_yearly") ? "yearly" : "monthly";
    return { code: std, planCode, interval };
  }
  for (const planCode of ["business", "enterprise"] as const) {
    for (const interval of ["monthly", "yearly"] as const) {
      if (w7DodoProductId(env, planCode, interval) === trimmed) {
        return { code: `${planCode}_${interval}`, planCode, interval };
      }
    }
  }
  return null;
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
          502,
          `Dodo product id is not configured for ${planCode}_${billingInterval}.`,
        );
      }
      const isChangeOnExisting =
        isRealUpstreamDodoSubId(dodoSubscriptionId) &&
        (action === "change_plan" || action === "change_interval" || action === "update_seats");
      const url = isChangeOnExisting
        ? `${base}/subscriptions/${encodeURIComponent(dodoSubscriptionId)}/change-plan`
        : `${base}/subscriptions`;
      const res = await dodoFetch(fetcher, url, {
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
        throw new DodoUpstreamError(502, `Dodo subscription sync returned HTTP ${res.status}.`);
      }
      const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const subId =
        typeof payload?.subscription_id === "string" && payload.subscription_id.trim()
          ? payload.subscription_id.trim()
          : undefined;
      if (!subId) {
        throw new DodoUpstreamError(502, "Dodo response omitted subscription_id.");
      }
      const invId =
        typeof payload?.payment_id === "string" && payload.payment_id.trim()
          ? payload.payment_id.trim()
          : typeof payload?.invoice_id === "string" && payload.invoice_id.trim()
            ? payload.invoice_id.trim()
            : undefined;
      const checkoutUrl =
        typeof payload?.checkout_url === "string" && payload.checkout_url.trim()
          ? payload.checkout_url.trim()
          : typeof payload?.payment_link === "string" && payload.payment_link.trim()
            ? payload.payment_link.trim()
            : undefined;
      return {
        dodo_subscription_id: subId,
        dodo_invoice_id: invId,
        ...(checkoutUrl ? { checkout_url: checkoutUrl } : {}),
      };
    },
    async refundPayment({ orgId, dodoSubscriptionId, dodoInvoiceId, amountCents }) {
      const res = await dodoFetch(fetcher, `${base}/refunds`, {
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
        throw new DodoUpstreamError(502, `Dodo refund returned HTTP ${res.status}.`);
      }
      const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      return {
        dodo_refund_id: typeof payload?.refund_id === "string" ? payload.refund_id : undefined,
      };
    },
    async cancelSubscription({ dodoSubscriptionId, immediate }) {
      if (!isRealUpstreamDodoSubId(dodoSubscriptionId)) {
        return;
      }
      const res = await dodoFetch(
        fetcher,
        `${base}/subscriptions/${encodeURIComponent(dodoSubscriptionId)}`,
        {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(
            immediate ? { status: "cancelled" } : { cancel_at_next_billing_date: true },
          ),
        },
      );
      if (!res.ok) {
        throw new DodoUpstreamError(502, `Dodo subscription cancel returned HTTP ${res.status}.`);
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
        max_seats: TEAM_MAX_SEATS,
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
        max_seats: TEAM_MAX_SEATS,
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
        max_seats: TEAM_MAX_SEATS,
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

const W7_PLAN_RANK: Record<W7PlanCode, number> = {
  free: 0,
  pro: 1,
  team: 2,
  business: 3,
  enterprise: 4,
};

const NULL_PROVIDER_INVOICE_PREFIX = "__null_provider_payment__:";

function normalizeInvoiceRow(row: InvoiceRow): InvoiceRow {
  if (!row.dodo_invoice_id || row.dodo_invoice_id.startsWith(NULL_PROVIDER_INVOICE_PREFIX)) {
    return { ...row, dodo_invoice_id: null };
  }
  return row;
}

function extractUpstreamPaymentOrInvoiceId(data: Record<string, unknown>): string | null {
  if (typeof data.payment_id === "string" && data.payment_id.trim()) {
    return data.payment_id.trim();
  }
  if (typeof data.invoice_id === "string" && data.invoice_id.trim()) {
    return data.invoice_id.trim();
  }
  return null;
}

async function insertW7BillingInvoice(
  db: D1Database,
  row: {
    id: string;
    org_id: string;
    dodo_invoice_id: string | null;
    plan_code: string;
    billing_interval: W7BillingInterval;
    seat_quantity: number;
    amount_cents: number;
    status: InvoiceRow["status"];
    reason: string;
    trial_ends_at: string | null;
    refundable_until: string | null;
    created_at: string;
    updated_at: string;
  },
  conflictMode: "none" | "do_nothing" | "update_status" = "none",
): Promise<void> {
  const conflictSql =
    conflictMode === "do_nothing"
      ? " ON CONFLICT(dodo_invoice_id) DO NOTHING"
      : conflictMode === "update_status"
        ? " ON CONFLICT(dodo_invoice_id) DO UPDATE SET status = excluded.status, reason = excluded.reason, updated_at = excluded.updated_at"
        : "";
  const sql = `INSERT INTO w7_billing_invoices (
      id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity,
      amount_cents, currency, status, reason, trial_ends_at, refundable_until,
      refunded_cents, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, 0, ?, ?)${conflictSql}`;

  try {
    await db
      .prepare(sql)
      .bind(
        row.id,
        row.org_id,
        row.dodo_invoice_id,
        row.plan_code,
        row.billing_interval,
        row.seat_quantity,
        row.amount_cents,
        row.status,
        row.reason,
        row.trial_ends_at,
        row.refundable_until,
        row.created_at,
        row.updated_at,
      )
      .run();
  } catch (err) {
    if (row.dodo_invoice_id === null && String(err).includes("NOT NULL")) {
      await db
        .prepare(sql)
        .bind(
          row.id,
          row.org_id,
          `${NULL_PROVIDER_INVOICE_PREFIX}${row.id}`,
          row.plan_code,
          row.billing_interval,
          row.seat_quantity,
          row.amount_cents,
          row.status,
          row.reason,
          row.trial_ends_at,
          row.refundable_until,
          row.created_at,
          row.updated_at,
        )
        .run();
      return;
    }
    throw err;
  }
}

async function syncV1BillingSubscriptionFromV2(
  db: D1Database,
  input: {
    orgId: string;
    dodoSubscriptionId: string | null;
    planCode: W7PlanCode;
    interval: W7BillingInterval;
    seatQuantity: number;
    v2Status: W7SubscriptionStatus;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: number;
    productId?: string | null;
    metadataUserId?: string | null;
    eventAt: string;
    now: Date;
  },
): Promise<void> {
  invalidateW7LiveAggregateCache(db, input.orgId);
  const nowIso = input.now.toISOString();
  const entitlementStatus: "active" | "grace" | "revoked" =
    input.v2Status === "active" || input.v2Status === "trialing"
      ? "active"
      : input.v2Status === "dunning" || input.v2Status === "past_due"
        ? "grace"
        : "revoked";
  const providerStatus =
    input.v2Status === "dunning"
      ? "past_due"
      : input.v2Status === "free"
        ? "cancelled"
        : input.v2Status;

  const computedGraceUntil =
    entitlementStatus === "grace"
      ? input.currentPeriodEnd && Number.isFinite(Date.parse(input.currentPeriodEnd))
        ? new Date(Date.parse(input.currentPeriodEnd) + GRACE_DAYS * DAY_MS).toISOString()
        : graceUntil(input.now)
      : null;

  if (!input.dodoSubscriptionId || input.planCode === "free") {
    await db
      .prepare(
        `UPDATE billing_subscriptions
         SET provider_status = ?, entitlement_status = ?, cancel_at_period_end = ?,
             grace_until = ?, updated_at = ?
         WHERE org_id = ?`,
      )
      .bind(
        providerStatus,
        entitlementStatus,
        input.cancelAtPeriodEnd,
        computedGraceUntil,
        nowIso,
        input.orgId,
      )
      .run()
      .catch(() => {});
    return;
  }

  let userId: string | null = null;
  if (input.metadataUserId && isId(input.metadataUserId, "usr")) {
    const u = await db
      .prepare(`SELECT id FROM human_users WHERE id = ? LIMIT 1`)
      .bind(input.metadataUserId)
      .first<{ id: string }>();
    userId = u?.id ?? null;
  }
  if (!userId) {
    const orgRow = await db
      .prepare(`SELECT created_by_user_id FROM organizations WHERE id = ? LIMIT 1`)
      .bind(input.orgId)
      .first<{ created_by_user_id: string }>();
    userId = orgRow?.created_by_user_id ?? null;
  }
  if (!userId) return;

  const v1Tier = input.planCode === "pro" ? "pro" : "team";
  const v1PlanCode = `${v1Tier}_${input.interval}`;
  const seatCount =
    v1Tier === "team" ? Math.min(Math.max(1, input.seatQuantity), TEAM_MAX_SEATS) : 1;

  await db
    .prepare(
      `INSERT INTO billing_subscriptions (
         dodo_subscription_id, user_id, org_id, plan_code, provider_status,
         entitlement_status, current_period_end, created_at, updated_at,
         seats, product_id, last_event_at, grace_until, cancel_at_period_end
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(dodo_subscription_id) DO UPDATE SET
         user_id = excluded.user_id,
         org_id = excluded.org_id,
         plan_code = excluded.plan_code,
         provider_status = excluded.provider_status,
         entitlement_status = excluded.entitlement_status,
         current_period_end = COALESCE(excluded.current_period_end, billing_subscriptions.current_period_end),
         updated_at = excluded.updated_at,
         seats = excluded.seats,
         product_id = COALESCE(excluded.product_id, billing_subscriptions.product_id),
         last_event_at = excluded.last_event_at,
         grace_until = CASE WHEN excluded.entitlement_status = 'grace'
           THEN COALESCE(excluded.grace_until, billing_subscriptions.grace_until) ELSE NULL END,
         cancel_at_period_end = excluded.cancel_at_period_end`,
    )
    .bind(
      input.dodoSubscriptionId,
      userId,
      input.orgId,
      v1PlanCode,
      providerStatus,
      entitlementStatus,
      input.currentPeriodEnd,
      nowIso,
      nowIso,
      seatCount,
      input.productId ?? null,
      input.eventAt,
      computedGraceUntil,
      input.cancelAtPeriodEnd,
    )
    .run()
    .catch(() => {});
}

async function getRawV2SubscriptionRow(
  db: D1Database,
  orgId: string,
): Promise<SubscriptionV2Row | null> {
  return db
    .prepare(`SELECT * FROM w7_billing_subscriptions_v2 WHERE org_id = ? LIMIT 1`)
    .bind(orgId)
    .first<SubscriptionV2Row>();
}

async function getSubscriptionRow(
  db: D1Database,
  orgId: string,
  now = new Date(),
): Promise<SubscriptionV2Row | null> {
  const [v2Row, v1Ent] = await Promise.all([
    getRawV2SubscriptionRow(db, orgId),
    resolveEntitlement({ DB: db }, orgId, now).catch(() => null),
  ]);
  if (!v1Ent || v1Ent.tier === "free" || v1Ent.status === "free") {
    return v2Row;
  }
  if (
    v2Row &&
    v2Row.status !== "free" &&
    v2Row.dodo_subscription_id &&
    v1Ent.subscription_id === v2Row.dodo_subscription_id
  ) {
    return v2Row;
  }
  const v2Eff = resolveEffectivePlanState(v2Row, now);
  const v1PlanCode: W7PlanCode = v1Ent.tier;
  const v1Rank = W7_PLAN_RANK[v1PlanCode];
  const v2Rank = W7_PLAN_RANK[v2Eff.planCode];

  if (
    v1Rank > v2Rank ||
    (v1Rank === v2Rank &&
      (v1Ent.seats > v2Eff.seatQuantity || (v2Eff.graceActive && v1Ent.status === "active")))
  ) {
    const v1Interval: W7BillingInterval = v1Ent.plan_code.endsWith("_yearly")
      ? "yearly"
      : "monthly";
    const graceAnchorPeriodEnd =
      v1Ent.status === "grace" && v1Ent.grace_until
        ? new Date(Date.parse(v1Ent.grace_until) - GRACE_DAYS * DAY_MS).toISOString()
        : (v1Ent.current_period_end ?? v2Row?.current_period_end ?? null);
    return {
      org_id: orgId,
      dodo_subscription_id: v1Ent.subscription_id ?? v2Row?.dodo_subscription_id ?? null,
      plan_code: v1PlanCode,
      billing_interval: v1Interval,
      seat_quantity: v1Ent.seats,
      status: v1Ent.status === "grace" ? "past_due" : "active",
      trial_started_at: v2Row?.trial_started_at ?? null,
      trial_ends_at: v2Row?.trial_ends_at ?? null,
      paid_started_at: v2Row?.paid_started_at ?? null,
      refundable_until: v2Row?.refundable_until ?? null,
      current_period_start: v2Row?.current_period_start ?? null,
      current_period_end: graceAnchorPeriodEnd,
      dunning_attempt: v1Ent.status === "grace" ? Math.max(1, v2Row?.dunning_attempt ?? 1) : 0,
      next_retry_at: v2Row?.next_retry_at ?? null,
      cancel_at_period_end: v2Row?.cancel_at_period_end ?? 0,
      updated_at: v2Row?.updated_at ?? now.toISOString(),
    };
  }
  return v2Row;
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
    const graceAnchorRaw = sub.current_period_end ?? sub.trial_ends_at ?? sub.updated_at;
    const anchorMs = Date.parse(graceAnchorRaw);
    const graceExpired =
      !Number.isFinite(anchorMs) || now.getTime() > anchorMs + GRACE_DAYS * DAY_MS;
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

  const updated = await env.DB.prepare(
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
      orgId,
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

  if (!updated) return null;

  const w7Env = env as W7Env;
  const useEdgeCache = isUltraFlagEnabled(env, "V9_EDGE_PERF_ENABLED");
  const mutatesResourceCounts =
    input.packs_installed !== 0 ||
    input.integrations_active !== 0 ||
    input.storage_bytes !== 0 ||
    input.tasks_completed !== 0;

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
      if (cached && orgMap) {
        orgMap.delete(orgId);
      }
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
          if (oldestKey !== undefined) {
            orgMap.delete(oldestKey);
          }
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

  const prevMeter = {
    agent_messages: Math.max(0, Number(updated.agent_messages) - input.agent_messages),
    tasks_completed: Math.max(0, Number(updated.tasks_completed) - input.tasks_completed),
    runner_minutes: Math.max(0, Number(updated.runner_minutes) - input.runner_minutes),
    storage_bytes: Math.max(0, Number(updated.storage_bytes) - input.storage_bytes),
    packs_installed: Math.max(0, Number(updated.packs_installed) - input.packs_installed),
    integrations_active: Math.max(
      0,
      Number(updated.integrations_active) - input.integrations_active,
    ),
  };

  const prevUsage: Record<W7OverageMetric, number> = {
    agent_messages: prevMeter.agent_messages,
    tasks_completed: Math.max(prevMeter.tasks_completed, live.tasks_completed),
    runner_minutes: prevMeter.runner_minutes,
    storage_bytes: Math.max(prevMeter.storage_bytes, live.storage_bytes),
  };

  const nextUsage: Record<W7OverageMetric, number> = {
    agent_messages: Number(updated.agent_messages),
    tasks_completed: Math.max(Number(updated.tasks_completed), live.tasks_completed),
    runner_minutes: Number(updated.runner_minutes),
    storage_bytes: Math.max(Number(updated.storage_bytes), live.storage_bytes),
  };

  const overage = computeOveragePreview(w7Env, nextUsage, quotas);

  const recordedLedger: OverageLedgerRow[] = [];
  if (isOverageEnabled(w7Env)) {
    for (const metric of OVERAGE_METRICS) {
      const includedUnits = quotas[metric];
      const prevTotal = prevUsage[metric];
      const nextTotal = nextUsage[metric];
      const deltaOverage = Math.max(0, nextTotal - Math.max(includedUnits, prevTotal));
      if (deltaOverage > 0) {
        const unitRateCents = overageRateCentsFor(w7Env, metric);
        const estimatedCents = estimateOverageMetricCents(w7Env, metric, deltaOverage);
        const ledgerRow: OverageLedgerRow = {
          id: `ovg_${randomHex(12)}`,
          org_id: orgId,
          period_ym: periodYm,
          metric,
          included_units: includedUnits,
          used_units: nextTotal,
          overage_units: deltaOverage,
          unit_rate_cents: unitRateCents,
          estimated_cents: estimatedCents,
          billed_status: "recorded_preview",
          created_at: nowIso,
        };
        await env.DB.prepare(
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
  }

  return {
    org_id: orgId,
    period_ym: periodYm,
    meters: updated,
    overage_enabled: overage.overage_enabled,
    estimated_cents: overage.estimated_cents,
    billed_status: overage.billed_status,
    overage_items: overage.items,
    recorded_ledger: recordedLedger,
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

    const recorded = await recordServerUsageMeters(c.env, orgId, parsed.data);
    if (!recorded) {
      return jsonErr(c, 500, "METERING_WRITE_FAILED", "Could not update usage meters.");
    }

    return c.json(recorded);
  });

  // ------------------------------------------------------------------ W7-2 Billing Lifecycle v2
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
    const [subRow, invoicesRes, lockRow] = await Promise.all([
      getSubscriptionRow(readDb, actor.orgId),
      readDb
        .prepare(
          `SELECT * FROM w7_billing_invoices WHERE org_id = ? ORDER BY created_at DESC LIMIT 100`,
        )
        .bind(actor.orgId)
        .all<InvoiceRow>(),
      readDb
        .prepare(`SELECT locked, reason FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
        .bind(actor.orgId)
        .first<{ locked: number; reason: string }>(),
    ]);
    applyD1BookmarkHeader(c, readSession);

    const subscription = subRow ?? defaultFreeSubscription(actor.orgId, nowIso);
    const invoices = (invoicesRes.results ?? []).map(normalizeInvoiceRow);
    const effective = resolveEffectivePlanState(subRow, now);
    const activeSpec = getPlanSpec(w7Env, effective.planCode);
    const extendedEnabled = isExtendedPlansEnabled(c.env);
    const visiblePlanCodes: W7PlanCode[] = extendedEnabled
      ? ["free", "pro", "team", "business", "enterprise"]
      : ["free", "pro", "team"];

    const refundDeadlineMs = effectiveRefundDeadlineMs(subscription);
    const hasUnrefundedPaidInvoice = invoices.some((inv) => {
      if (inv.status !== "paid" || inv.amount_cents <= inv.refunded_cents || !inv.dodo_invoice_id) {
        return false;
      }
      const invDeadlineMs = effectiveRefundDeadlineMs(subscription, inv);
      return invDeadlineMs !== null && now.getTime() <= invDeadlineMs;
    });
    const refundEligible =
      refundDeadlineMs !== null &&
      now.getTime() <= refundDeadlineMs &&
      Boolean(subscription.paid_started_at) &&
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

    const [existing, priorInv, priorV1] = await Promise.all([
      getRawV2SubscriptionRow(c.env.DB, actor.orgId),
      c.env.DB.prepare(
        `SELECT id FROM w7_billing_invoices
         WHERE org_id = ? AND (status IN ('trialing', 'paid', 'refunded') OR refunded_cents > 0)
         LIMIT 1`,
      )
        .bind(actor.orgId)
        .first<{ id: string }>(),
      c.env.DB.prepare(`SELECT 1 AS ok FROM billing_subscriptions WHERE org_id = ? LIMIT 1`)
        .bind(actor.orgId)
        .first<{ ok: number }>(),
    ]);
    if (
      existing?.trial_started_at ||
      existing?.status === "trialing" ||
      existing?.paid_started_at ||
      priorInv ||
      priorV1
    ) {
      return jsonErr(c, 409, "TRIAL_ALREADY_USED", "Free trial has already been used.");
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const trialEndsAt = new Date(now.getTime() + TRIAL_DAYS * DAY_MS).toISOString();
    const w7Env = c.env as W7Env;
    const activeDodoClient =
      options.dodoClient ?? createHttpDodoClient(w7Env, options.fetcher ?? fetch);

    const claimedTrial = await c.env.DB.prepare(
      `INSERT INTO w7_billing_subscriptions_v2 (
         org_id, dodo_subscription_id, plan_code, billing_interval, seat_quantity, status,
         trial_started_at, trial_ends_at, paid_started_at, refundable_until,
         current_period_start, current_period_end, dunning_attempt, next_retry_at,
         cancel_at_period_end, updated_at
       ) VALUES (?, NULL, ?, ?, ?, 'trialing', ?, ?, NULL, NULL, ?, ?, 0, NULL, 0, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         dodo_subscription_id = NULL,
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
    invalidateW7LiveAggregateCache(c.env.DB, actor.orgId);

    const rollbackClaimedTrial = async () => {
      if (!existing) {
        await c.env.DB.prepare(
          `DELETE FROM w7_billing_subscriptions_v2 WHERE org_id = ? AND status = 'trialing'`,
        )
          .bind(actor.orgId)
          .run()
          .catch(() => {});
      } else {
        await c.env.DB.prepare(
          `UPDATE w7_billing_subscriptions_v2
           SET dodo_subscription_id = ?, plan_code = ?, billing_interval = ?, seat_quantity = ?,
               status = ?, trial_started_at = NULL, trial_ends_at = NULL,
               current_period_start = ?, current_period_end = ?, updated_at = ?
           WHERE org_id = ?`,
        )
          .bind(
            existing.dodo_subscription_id,
            existing.plan_code,
            existing.billing_interval,
            existing.seat_quantity,
            existing.status,
            existing.current_period_start,
            existing.current_period_end,
            existing.updated_at,
            actor.orgId,
          )
          .run()
          .catch(() => {});
      }
      invalidateW7LiveAggregateCache(c.env.DB, actor.orgId);
    };

    let synced:
      | { dodo_subscription_id?: string; dodo_invoice_id?: string; checkout_url?: string }
      | undefined;
    if (activeDodoClient?.syncSubscription) {
      try {
        synced = await activeDodoClient.syncSubscription({
          orgId: actor.orgId,
          planCode,
          billingInterval: interval,
          seatQuantity,
          amountCents: 0,
          action: "trial_start",
          dodoSubscriptionId: null,
        });
        if (synced?.dodo_subscription_id) {
          const conflict = await c.env.DB.prepare(
            `SELECT org_id FROM w7_billing_subscriptions_v2 WHERE dodo_subscription_id = ? AND org_id != ? LIMIT 1`,
          )
            .bind(synced.dodo_subscription_id, actor.orgId)
            .first<{ org_id: string }>();
          if (conflict) {
            throw new DodoUpstreamError(502, "Dodo returned a conflicting subscription_id.");
          }
          await c.env.DB.prepare(
            `UPDATE w7_billing_subscriptions_v2 SET dodo_subscription_id = ? WHERE org_id = ?`,
          )
            .bind(synced.dodo_subscription_id, actor.orgId)
            .run();
        }
      } catch (err) {
        await rollbackClaimedTrial();
        if (err instanceof DodoUpstreamError) {
          return jsonErr(c, 502, "DODO_UPSTREAM_ERROR", err.message);
        }
        throw err;
      }
    }

    const finalSubId: string | null = synced?.dodo_subscription_id ?? null;
    const invoiceId = `inv_${randomHex(12)}`;
    const dodoInvoiceId =
      synced?.dodo_invoice_id && !synced.dodo_invoice_id.startsWith("dinv_")
        ? synced.dodo_invoice_id
        : null;

    await insertW7BillingInvoice(c.env.DB, {
      id: invoiceId,
      org_id: actor.orgId,
      dodo_invoice_id: dodoInvoiceId,
      plan_code: planCode,
      billing_interval: interval,
      seat_quantity: seatQuantity,
      amount_cents: 0,
      status: "trialing",
      reason: "trial_started",
      trial_ends_at: trialEndsAt,
      refundable_until: null,
      created_at: nowIso,
      updated_at: nowIso,
    });

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "billing.event",
      action: "billing.v2.trial_started",
      targetType: "subscription",
      targetId: finalSubId ?? actor.orgId,
      metadata: { plan_code: planCode, billing_interval: interval, seat_quantity: seatQuantity },
    });

    const [subscription, rawInvoice] = await Promise.all([
      getRawV2SubscriptionRow(c.env.DB, actor.orgId),
      c.env.DB.prepare(`SELECT * FROM w7_billing_invoices WHERE id = ?`)
        .bind(invoiceId)
        .first<InvoiceRow>(),
    ]);

    return c.json(
      {
        subscription,
        invoice: rawInvoice ? normalizeInvoiceRow(rawInvoice) : null,
        trial_ends_at: trialEndsAt,
      },
      201,
    );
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
    const existing = await getRawV2SubscriptionRow(c.env.DB, actor.orgId);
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
    const dodoHost = dodoApiBase(w7Env) ?? DODO_API_BASES.test;

    const hasActiveUpstreamSub = Boolean(
      isRealUpstreamDodoSubId(existing?.dodo_subscription_id) &&
      (existing?.status === "active" ||
        existing?.status === "dunning" ||
        existing?.status === "past_due"),
    );
    const upstreamSubId = hasActiveUpstreamSub ? existing!.dodo_subscription_id : null;
    const activeDodoClient =
      options.dodoClient ?? createHttpDodoClient(w7Env, options.fetcher ?? fetch);

    if (planCode === "free") {
      if (
        isRealUpstreamDodoSubId(existing?.dodo_subscription_id) &&
        existing?.status !== "cancelled" &&
        existing?.status !== "refunded" &&
        existing?.status !== "free" &&
        activeDodoClient?.cancelSubscription
      ) {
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

      const hasPriorRefund =
        existing?.status === "refunded" || (await hasOrgPriorRefund(c.env.DB, actor.orgId));
      const refundableUntil = hasPriorRefund ? null : (existing?.refundable_until ?? null);

      await c.env.DB.prepare(
        `INSERT INTO w7_billing_subscriptions_v2 (
           org_id, dodo_subscription_id, plan_code, billing_interval, seat_quantity, status,
           trial_started_at, trial_ends_at, paid_started_at, refundable_until,
           current_period_start, current_period_end, dunning_attempt, next_retry_at,
           cancel_at_period_end, updated_at
         ) VALUES (?, NULL, 'free', ?, 1, 'free', ?, ?, ?, ?, NULL, NULL, 0, NULL, 0, ?)
         ON CONFLICT(org_id) DO UPDATE SET
           dodo_subscription_id = NULL,
           plan_code = 'free',
           billing_interval = excluded.billing_interval,
           seat_quantity = 1,
           status = 'free',
           refundable_until = excluded.refundable_until,
           current_period_start = NULL,
           current_period_end = NULL,
           dunning_attempt = 0,
           next_retry_at = NULL,
           cancel_at_period_end = 0,
           updated_at = excluded.updated_at`,
      )
        .bind(
          actor.orgId,
          interval,
          existing?.trial_started_at ?? null,
          existing?.trial_ends_at ?? null,
          existing?.paid_started_at ?? null,
          refundableUntil,
          nowIso,
        )
        .run();

      await syncV1BillingSubscriptionFromV2(c.env.DB, {
        orgId: actor.orgId,
        dodoSubscriptionId: null,
        planCode: "free",
        interval,
        seatQuantity: 1,
        v2Status: "free",
        currentPeriodEnd: null,
        cancelAtPeriodEnd: 0,
        eventAt: nowIso,
        now,
      });

      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: actor.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        category: "billing.event",
        action: `billing.v2.${action}`,
        targetType: "subscription",
        targetId: actor.orgId,
        metadata: {
          plan_code: "free",
          billing_interval: interval,
          seat_quantity: 1,
          amount_cents: 0,
        },
      });

      const subscription = await getRawV2SubscriptionRow(c.env.DB, actor.orgId);
      return c.json({
        status: "free",
        checkout_url: null,
        subscription: subscription ?? defaultFreeSubscription(actor.orgId, nowIso),
        invoice: null,
        amount_cents: 0,
        currency: "USD",
        dodo_host: dodoHost,
      });
    }

    if (!activeDodoClient?.syncSubscription) {
      return jsonErr(
        c,
        503,
        "DODO_PROVIDER_UNCONFIGURED",
        "Paid subscription provider is not configured.",
      );
    }

    let synced:
      | { dodo_subscription_id?: string; dodo_invoice_id?: string; checkout_url?: string }
      | undefined;
    try {
      synced = await activeDodoClient.syncSubscription({
        orgId: actor.orgId,
        planCode,
        billingInterval: interval,
        seatQuantity,
        amountCents,
        action,
        dodoSubscriptionId: upstreamSubId,
      });
      if (synced?.dodo_subscription_id) {
        const [conflictV2, conflictV1] = await Promise.all([
          c.env.DB.prepare(
            `SELECT org_id FROM w7_billing_subscriptions_v2 WHERE dodo_subscription_id = ? AND org_id != ? LIMIT 1`,
          )
            .bind(synced.dodo_subscription_id, actor.orgId)
            .first<{ org_id: string }>(),
          c.env.DB.prepare(
            `SELECT org_id FROM billing_subscriptions WHERE dodo_subscription_id = ? AND org_id IS NOT NULL AND org_id != ? LIMIT 1`,
          )
            .bind(synced.dodo_subscription_id, actor.orgId)
            .first<{ org_id: string }>(),
        ]);
        if (conflictV2 || conflictV1) {
          throw new DodoUpstreamError(502, "Dodo returned a conflicting subscription_id.");
        }
      }
    } catch (err) {
      if (err instanceof DodoUpstreamError) {
        return jsonErr(c, 502, "DODO_UPSTREAM_ERROR", err.message);
      }
      throw err;
    }

    const pendingSubId: string | null = synced?.dodo_subscription_id ?? upstreamSubId ?? null;
    const isTerminalPriorState =
      existing?.status === "cancelled" || existing?.status === "refunded";
    if (!hasActiveUpstreamSub && !isTerminalPriorState && pendingSubId) {
      await c.env.DB.prepare(
        `INSERT INTO w7_billing_subscriptions_v2 (
           org_id, dodo_subscription_id, plan_code, billing_interval, seat_quantity, status,
           trial_started_at, trial_ends_at, paid_started_at, refundable_until,
           current_period_start, current_period_end, dunning_attempt, next_retry_at,
           cancel_at_period_end, updated_at
         ) VALUES (?, ?, 'free', ?, 1, 'free', NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, 0, ?)
         ON CONFLICT(org_id) DO UPDATE SET
           dodo_subscription_id = excluded.dodo_subscription_id`,
      )
        .bind(actor.orgId, pendingSubId, interval, nowIso)
        .run();
      invalidateW7LiveAggregateCache(c.env.DB, actor.orgId);
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "billing.event",
      action: `billing.v2.${action}.pending`,
      targetType: "subscription",
      targetId: pendingSubId ?? actor.orgId,
      metadata: {
        pending_plan_code: planCode,
        pending_billing_interval: interval,
        pending_seat_quantity: seatQuantity,
        amount_cents: amountCents,
      },
    });

    const subscription =
      (await getRawV2SubscriptionRow(c.env.DB, actor.orgId)) ??
      defaultFreeSubscription(actor.orgId, nowIso);

    return c.json(
      {
        status: "pending",
        checkout_url: synced?.checkout_url ?? null,
        dodo_subscription_id: pendingSubId,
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

    const rawExisting = await getRawV2SubscriptionRow(c.env.DB, actor.orgId);
    const existing =
      rawExisting && rawExisting.status !== "free"
        ? rawExisting
        : await getSubscriptionRow(c.env.DB, actor.orgId);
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
      `INSERT INTO w7_billing_subscriptions_v2 (
         org_id, dodo_subscription_id, plan_code, billing_interval, seat_quantity, status,
         trial_started_at, trial_ends_at, paid_started_at, refundable_until,
         current_period_start, current_period_end, dunning_attempt, next_retry_at,
         cancel_at_period_end, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         status = excluded.status,
         cancel_at_period_end = excluded.cancel_at_period_end,
         updated_at = excluded.updated_at`,
    )
      .bind(
        actor.orgId,
        existing.dodo_subscription_id,
        existing.plan_code,
        existing.billing_interval,
        existing.seat_quantity,
        cancelAtEnd ? existing.status : "cancelled",
        existing.trial_started_at,
        existing.trial_ends_at,
        existing.paid_started_at,
        existing.refundable_until,
        existing.current_period_start,
        existing.current_period_end,
        existing.dunning_attempt,
        existing.next_retry_at,
        cancelAtEnd ? 1 : 0,
        nowIso,
      )
      .run();

    await syncV1BillingSubscriptionFromV2(c.env.DB, {
      orgId: actor.orgId,
      dodoSubscriptionId: null,
      planCode: existing.plan_code,
      interval: existing.billing_interval,
      seatQuantity: existing.seat_quantity,
      v2Status: cancelAtEnd ? existing.status : "cancelled",
      currentPeriodEnd: existing.current_period_end,
      cancelAtPeriodEnd: cancelAtEnd ? 1 : 0,
      eventAt: nowIso,
      now: new Date(nowIso),
    });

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

    const subscription = await getRawV2SubscriptionRow(c.env.DB, actor.orgId);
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

    const subscription = await getRawV2SubscriptionRow(c.env.DB, actor.orgId);
    if (!subscription) {
      return jsonErr(c, 404, "NO_REFUNDABLE_INVOICE", "No subscription found.");
    }

    const now = new Date();
    let targetInvoices: InvoiceRow[];

    if (parsed.data.invoice_id) {
      const rawInvoice = await c.env.DB.prepare(
        `SELECT * FROM w7_billing_invoices WHERE id = ? AND org_id = ? LIMIT 1`,
      )
        .bind(parsed.data.invoice_id, actor.orgId)
        .first<InvoiceRow>();
      const invoice = rawInvoice ? normalizeInvoiceRow(rawInvoice) : null;
      if (!invoice) {
        return jsonErr(c, 404, "NO_REFUNDABLE_INVOICE", "No paid invoice eligible for refund.");
      }
      if (
        invoice.status === "refunded" ||
        (invoice.amount_cents > 0 && invoice.refunded_cents >= invoice.amount_cents)
      ) {
        return jsonErr(c, 409, "ALREADY_REFUNDED", "Invoice has already been refunded.");
      }
      if (invoice.status !== "paid" || invoice.amount_cents <= 0) {
        return jsonErr(c, 404, "NO_REFUNDABLE_INVOICE", "No paid invoice eligible for refund.");
      }
      const deadlineMs = effectiveRefundDeadlineMs(subscription, invoice);
      if (deadlineMs === null || now.getTime() > deadlineMs) {
        return jsonErr(
          c,
          409,
          "REFUND_WINDOW_EXPIRED",
          "The 14-day 100% refund window has expired.",
        );
      }
      if (!invoice.dodo_invoice_id) {
        return jsonErr(
          c,
          409,
          "MISSING_PROVIDER_PAYMENT_ID",
          "Invoice cannot be refunded automatically because upstream payment ID is missing.",
        );
      }
      targetInvoices = [invoice];
    } else {
      const paidRes = await c.env.DB.prepare(
        `SELECT * FROM w7_billing_invoices
         WHERE org_id = ? AND status = 'paid' AND amount_cents > refunded_cents
         ORDER BY created_at DESC`,
      )
        .bind(actor.orgId)
        .all<InvoiceRow>();
      const paidInvoices = (paidRes.results ?? []).map(normalizeInvoiceRow);
      if (paidInvoices.length === 0) {
        if (subscription.status === "refunded") {
          return jsonErr(c, 409, "ALREADY_REFUNDED", "Subscription has already been refunded.");
        }
        return jsonErr(c, 404, "NO_REFUNDABLE_INVOICE", "No paid invoice eligible for refund.");
      }
      const withinWindow = paidInvoices.filter((inv) => {
        const deadlineMs = effectiveRefundDeadlineMs(subscription, inv);
        return deadlineMs !== null && now.getTime() <= deadlineMs;
      });
      if (withinWindow.length === 0) {
        return jsonErr(
          c,
          409,
          "REFUND_WINDOW_EXPIRED",
          "The 14-day 100% refund window has expired.",
        );
      }
      const refundableWithinWindow = withinWindow.filter((inv) => Boolean(inv.dodo_invoice_id));
      if (refundableWithinWindow.length === 0) {
        return jsonErr(
          c,
          409,
          "MISSING_PROVIDER_PAYMENT_ID",
          "Invoice cannot be refunded automatically because upstream payment ID is missing.",
        );
      }
      targetInvoices = refundableWithinWindow;
    }

    const w7Env = c.env as W7Env;
    const activeDodoClient =
      options.dodoClient ?? createHttpDodoClient(w7Env, options.fetcher ?? fetch);
    if (!activeDodoClient?.refundPayment) {
      return jsonErr(c, 503, "DODO_PROVIDER_UNCONFIGURED", "Refund provider is not configured.");
    }

    const nowIso = now.toISOString();
    const refundReason = parsed.data.reason ?? "14_day_refund";
    const claimedInvoices: InvoiceRow[] = [];

    for (const inv of targetInvoices) {
      const claimed = await c.env.DB.prepare(
        `UPDATE w7_billing_invoices
         SET status = 'refunded', refunded_cents = amount_cents, reason = ?, updated_at = ?
         WHERE id = ? AND org_id = ? AND status = 'paid' AND amount_cents > refunded_cents`,
      )
        .bind(refundReason, nowIso, inv.id, actor.orgId)
        .run();
      if ((claimed.meta.changes ?? 0) === 1) {
        claimedInvoices.push(inv);
      }
    }

    if (claimedInvoices.length === 0) {
      return jsonErr(c, 409, "ALREADY_REFUNDED", "Invoice has already been refunded.");
    }

    let totalRefundedCents = 0;
    const completedIds = new Set<string>();
    try {
      for (const inv of claimedInvoices) {
        const amountToRefund = inv.amount_cents - inv.refunded_cents;
        await activeDodoClient.refundPayment({
          orgId: actor.orgId,
          dodoSubscriptionId: subscription.dodo_subscription_id,
          dodoInvoiceId: inv.dodo_invoice_id!,
          amountCents: amountToRefund,
        });
        completedIds.add(inv.id);
        totalRefundedCents += amountToRefund;
      }
    } catch (err) {
      for (const inv of claimedInvoices) {
        if (!completedIds.has(inv.id)) {
          await c.env.DB.prepare(
            `UPDATE w7_billing_invoices
             SET status = 'paid', refunded_cents = ?, reason = ?, updated_at = ?
             WHERE id = ? AND org_id = ?`,
          )
            .bind(inv.refunded_cents, inv.reason, inv.updated_at, inv.id, actor.orgId)
            .run()
            .catch(() => {});
        }
      }
      if (err instanceof DodoUpstreamError) {
        return jsonErr(c, 502, "DODO_UPSTREAM_ERROR", err.message);
      }
      throw err;
    }

    const shouldCancelUpstream =
      isRealUpstreamDodoSubId(subscription.dodo_subscription_id) &&
      ((subscription.status !== "cancelled" && subscription.status !== "refunded") ||
        subscription.cancel_at_period_end === 1);
    if (shouldCancelUpstream && activeDodoClient.cancelSubscription) {
      try {
        await activeDodoClient.cancelSubscription({
          orgId: actor.orgId,
          dodoSubscriptionId: subscription.dodo_subscription_id,
          immediate: true,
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
       SET status = 'refunded', cancel_at_period_end = 0, updated_at = ?
       WHERE org_id = ?`,
    )
      .bind(nowIso, actor.orgId)
      .run();

    await syncV1BillingSubscriptionFromV2(c.env.DB, {
      orgId: actor.orgId,
      dodoSubscriptionId: null,
      planCode: subscription.plan_code,
      interval: subscription.billing_interval,
      seatQuantity: subscription.seat_quantity,
      v2Status: "refunded",
      currentPeriodEnd: subscription.current_period_end,
      cancelAtPeriodEnd: 0,
      eventAt: nowIso,
      now,
    });

    const primaryInvoice = claimedInvoices[0]!;
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "billing.event",
      action: "billing.v2.refunded",
      targetType: "invoice",
      targetId: primaryInvoice.id,
      metadata: {
        refunded_cents: totalRefundedCents,
        currency: primaryInvoice.currency,
        dodo_invoice_id: primaryInvoice.dodo_invoice_id,
        refunded_invoice_ids: claimedInvoices.map((i) => i.id),
      },
    });

    const updatedSub = await getRawV2SubscriptionRow(c.env.DB, actor.orgId);
    const updatedInvoices: InvoiceRow[] = [];
    for (const inv of claimedInvoices) {
      const row = await c.env.DB.prepare(`SELECT * FROM w7_billing_invoices WHERE id = ?`)
        .bind(inv.id)
        .first<InvoiceRow>();
      if (row) updatedInvoices.push(normalizeInvoiceRow(row));
    }

    return c.json({
      refunded: true,
      refunded_cents: totalRefundedCents,
      currency: "USD",
      subscription: updatedSub,
      invoice: updatedInvoices[0] ?? null,
      invoices: updatedInvoices,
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
      const [subByDodoV2, subByDodoV1] = await Promise.all([
        c.env.DB.prepare(
          `SELECT org_id FROM w7_billing_subscriptions_v2 WHERE dodo_subscription_id = ? LIMIT 1`,
        )
          .bind(dodoSubId)
          .first<{ org_id: string }>(),
        c.env.DB.prepare(
          `SELECT org_id FROM billing_subscriptions WHERE dodo_subscription_id = ? AND org_id IS NOT NULL LIMIT 1`,
        )
          .bind(dodoSubId)
          .first<{ org_id: string }>(),
      ]);
      const subByDodo = subByDodoV2 ?? subByDodoV1;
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
      `INSERT INTO billing_webhook_events (dodo_event_id, event_type, payload_sha256, received_at, status)
       VALUES (?, ?, ?, ?, 'received')
       ON CONFLICT(dodo_event_id) DO UPDATE SET
         event_type = excluded.event_type,
         payload_sha256 = excluded.payload_sha256,
         received_at = excluded.received_at,
         status = 'received',
         error_code = NULL
       WHERE billing_webhook_events.status = 'failed'`,
    )
      .bind(eventId, eventType, payloadHash, nowIso)
      .run();

    if ((claimed.meta.changes ?? 0) === 0) {
      return c.json({ ok: true, duplicate: true });
    }

    const recordSharedWebhookStatus = async (
      status: "processed" | "failed",
      errorCode: string | null,
    ) => {
      const settledAt = new Date().toISOString();
      await c.env.DB.prepare(
        `UPDATE billing_webhook_events
         SET event_type = ?, payload_sha256 = ?, processed_at = ?, status = ?, error_code = ?
         WHERE dodo_event_id = ?`,
      )
        .bind(
          eventType,
          payloadHash,
          status === "processed" ? settledAt : null,
          status,
          errorCode,
          eventId,
        )
        .run()
        .catch(() => {});
    };

    try {
      const outcome = await processW7WebhookEvent(
        c.env,
        w7Env,
        orgId,
        eventType,
        eventId,
        event,
        data,
        metadata,
        dodoSubId,
        timestamp,
        now,
      );
      if (outcome.rejected) {
        await recordSharedWebhookStatus("failed", outcome.code);
        return jsonErr(c, outcome.status, outcome.code, outcome.message);
      }
      await Promise.all([
        recordSharedWebhookStatus("processed", null),
        c.env.DB.prepare(
          `INSERT INTO w7_dodo_webhook_events (event_id, org_id, event_type, payload_hash, processed_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(event_id) DO NOTHING`,
        )
          .bind(eventId, orgId, eventType, payloadHash, nowIso)
          .run()
          .catch(() => {}),
      ]);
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
      await recordSharedWebhookStatus("failed", "PROCESSING_ERROR");
      throw error;
    }
  });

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

async function hasOrgPriorRefund(db: D1Database, orgId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM w7_billing_invoices
       WHERE org_id = ? AND (status = 'refunded' OR refunded_cents > 0)
       LIMIT 1`,
    )
    .bind(orgId)
    .first<{ ok: number }>();
  return Boolean(row);
}

function effectiveRefundDeadlineMs(
  sub: SubscriptionV2Row,
  invoice?: InvoiceRow | null,
): number | null {
  if (invoice && invoice.refundable_until === null) {
    return null;
  }
  if (!invoice && sub.refundable_until === null) {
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
  if (invoice?.refundable_until) {
    const ms = Date.parse(invoice.refundable_until);
    if (Number.isFinite(ms)) candidates.push(ms);
  }
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

function isWebhookStaleAgainstTerminalState(
  existing: SubscriptionV2Row,
  dodoSubId: string | null,
  event: Record<string, unknown>,
  data: Record<string, unknown>,
  headerTimestamp: string,
): boolean {
  if (existing.status !== "cancelled" && existing.status !== "refunded") {
    return false;
  }
  if (dodoSubId && existing.dodo_subscription_id && dodoSubId !== existing.dodo_subscription_id) {
    return false;
  }
  const existingMs = Date.parse(existing.updated_at);
  if (!Number.isFinite(existingMs)) {
    return false;
  }
  const payloadTs = event.timestamp ?? event.created_at ?? data.timestamp ?? data.created_at;
  if (typeof payloadTs === "string" && payloadTs.trim()) {
    const trimmed = payloadTs.trim();
    if (/^\d{1,12}$/.test(trimmed)) {
      return Number(trimmed) < Math.floor(existingMs / 1000);
    }
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs)) {
      return parsedMs < existingMs;
    }
  } else if (typeof payloadTs === "number" && Number.isFinite(payloadTs)) {
    if (payloadTs >= 1e12) {
      return payloadTs < existingMs;
    }
    return payloadTs < Math.floor(existingMs / 1000);
  }

  if (/^\d{1,12}$/.test(headerTimestamp)) {
    return Number(headerTimestamp) < Math.floor(existingMs / 1000);
  }
  return false;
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
  event: Record<string, unknown>,
  data: Record<string, unknown>,
  metadata: Record<string, unknown>,
  dodoSubId: string | null,
  headerTimestamp: string,
  now: Date,
): Promise<
  | { rejected: true; status: 403 | 422; code: string; message: string }
  | { rejected: false; body: Record<string, unknown>; audit: Record<string, unknown> }
> {
  const existing = await getRawV2SubscriptionRow(env.DB, orgId);
  const nowIso = now.toISOString();
  const eventAt =
    typeof event.timestamp === "string" && Number.isFinite(Date.parse(event.timestamp))
      ? new Date(Date.parse(event.timestamp)).toISOString()
      : /^\d{1,12}$/.test(headerTimestamp)
        ? new Date(Number(headerTimestamp) * 1000).toISOString()
        : nowIso;
  const metadataUserId = typeof metadata.user_id === "string" ? metadata.user_id : null;

  const hasLockedUpstreamSub =
    existing?.status === "active" ||
    existing?.status === "past_due" ||
    existing?.status === "dunning";
  if (
    existing?.dodo_subscription_id &&
    dodoSubId &&
    existing.dodo_subscription_id !== dodoSubId &&
    hasLockedUpstreamSub
  ) {
    return {
      rejected: true,
      status: 422,
      code: "ORG_SUBSCRIPTION_MISMATCH",
      message: "Webhook subscription_id does not match this organization's subscription.",
    };
  }

  const canResurrectActiveOrDunning =
    eventType === "subscription.active" ||
    eventType === "subscription.renewed" ||
    eventType === "subscription.plan_changed" ||
    eventType === "payment.succeeded" ||
    eventType === "payment.failed";

  if (
    existing &&
    canResurrectActiveOrDunning &&
    isWebhookStaleAgainstTerminalState(existing, dodoSubId, event, data, headerTimestamp)
  ) {
    return {
      rejected: false,
      body: { stale: true, ignored: true, status: existing.status },
      audit: { stale: true, preserved_status: existing.status },
    };
  }

  if (
    eventType === "subscription.active" ||
    eventType === "subscription.renewed" ||
    eventType === "subscription.plan_changed"
  ) {
    const incomingProductId =
      typeof data.product_id === "string" && data.product_id.trim() ? data.product_id.trim() : null;
    const mappedProduct = incomingProductId
      ? w7PlanIntervalForProduct(w7Env, incomingProductId)
      : null;

    if (!mappedProduct) {
      console.warn(
        JSON.stringify({
          event: "billing.v2.webhook_unmapped_product",
          org_id: orgId,
          event_id: eventId,
          event_type: eventType,
          product_id: incomingProductId,
        }),
      );
      return {
        rejected: false,
        body: { ignored: true, reason: "UNMAPPED_PRODUCT" },
        audit: { ignored: true, reason: "UNMAPPED_PRODUCT", product_id: incomingProductId },
      };
    }

    const rawClaimedPlan = metadata.plan_code ?? data.plan_code;
    const rawClaimedInterval = metadata.billing_interval ?? data.billing_interval;
    const claimedPlanCode = parsePlanCode(rawClaimedPlan);
    const claimedInterval = parseInterval(rawClaimedPlan, rawClaimedInterval);

    const isExistingSubscriptionDrift = Boolean(
      eventType === "subscription.plan_changed" ||
      (dodoSubId && existing?.dodo_subscription_id === dodoSubId && hasLockedUpstreamSub),
    );
    if (
      !isExistingSubscriptionDrift &&
      ((claimedPlanCode !== null && claimedPlanCode !== mappedProduct.planCode) ||
        (claimedInterval !== null && claimedInterval !== mappedProduct.interval))
    ) {
      return {
        rejected: true,
        status: 422,
        code: "PRODUCT_PLAN_MISMATCH",
        message: "Webhook product_id conflicts with payload plan_code or billing_interval.",
      };
    }

    const planCode = mappedProduct.planCode;
    const interval = mappedProduct.interval;
    if (mappedProduct.code !== `${planCode}_${interval}`) {
      return {
        rejected: true,
        status: 422,
        code: "PRODUCT_PLAN_MISMATCH",
        message: "Webhook product_id does not match plan and billing interval.",
      };
    }

    if (EXTENDED_PLANS.has(planCode) && !isExtendedPlansEnabled(env)) {
      return {
        rejected: true,
        status: 403,
        code: "EXTENDED_PLANS_DISABLED",
        message: "Extended plans are disabled.",
      };
    }

    const rawQty = Number(data.quantity ?? existing?.seat_quantity ?? 1);
    const seatQuantity =
      planCode === "pro"
        ? 1
        : Number.isInteger(rawQty) && rawQty >= 1
          ? Math.min(rawQty, TEAM_MAX_SEATS)
          : Math.min(Math.max(1, existing?.seat_quantity ?? 1), TEAM_MAX_SEATS);

    const periodStart =
      typeof data.current_period_start === "string" ? data.current_period_start : nowIso;
    const periodEnd =
      typeof data.next_billing_date === "string"
        ? data.next_billing_date
        : typeof data.current_period_end === "string"
          ? data.current_period_end
          : new Date(now.getTime() + (interval === "yearly" ? 365 : 30) * DAY_MS).toISOString();

    const hasPriorRefund =
      existing?.status === "refunded" || (await hasOrgPriorRefund(env.DB, orgId));
    const isFirstEverPaidConversion = !existing?.paid_started_at && !hasPriorRefund;
    const paidStartedAt = existing?.paid_started_at ?? nowIso;
    const refundableUntil = hasPriorRefund
      ? null
      : isFirstEverPaidConversion
        ? new Date(now.getTime() + REFUND_DAYS * DAY_MS).toISOString()
        : (existing?.refundable_until ?? null);
    const finalSubId = dodoSubId ?? existing?.dodo_subscription_id ?? null;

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
         paid_started_at = excluded.paid_started_at,
         refundable_until = excluded.refundable_until,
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

    await syncV1BillingSubscriptionFromV2(env.DB, {
      orgId,
      dodoSubscriptionId: finalSubId,
      planCode,
      interval,
      seatQuantity,
      v2Status: "active",
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd: 0,
      productId: incomingProductId,
      metadataUserId,
      eventAt,
      now,
    });

    const invoiceRef = extractUpstreamPaymentOrInvoiceId(data);
    const amountCents =
      typeof data.amount_cents === "number" &&
      Number.isInteger(data.amount_cents) &&
      data.amount_cents >= 0
        ? data.amount_cents
        : computePlanAmountCents(w7Env, planCode, interval, seatQuantity);
    await insertW7BillingInvoice(
      env.DB,
      {
        id: `inv_${randomHex(12)}`,
        org_id: orgId,
        dodo_invoice_id: invoiceRef,
        plan_code: planCode,
        billing_interval: interval,
        seat_quantity: seatQuantity,
        amount_cents: amountCents,
        status: "paid",
        reason: eventType,
        trial_ends_at: existing?.trial_ends_at ?? null,
        refundable_until: refundableUntil,
        created_at: nowIso,
        updated_at: nowIso,
      },
      invoiceRef ? "update_status" : "none",
    );

    return {
      rejected: false,
      body: {
        status: "active",
        plan_code: planCode,
        billing_interval: interval,
        seat_quantity: seatQuantity,
      },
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
    const fallbackPeriodEnd =
      existing.current_period_end ??
      (typeof data.current_period_end === "string" && data.current_period_end.trim()
        ? data.current_period_end.trim()
        : (existing.trial_ends_at ?? nowIso));
    const dodoInvId = extractUpstreamPaymentOrInvoiceId(data);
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

    await env.DB.prepare(
      `UPDATE w7_billing_subscriptions_v2
       SET status = 'dunning',
           dunning_attempt = ?,
           next_retry_at = ?,
           current_period_end = COALESCE(current_period_end, ?),
           updated_at = ?
       WHERE org_id = ?`,
    )
      .bind(nextAttempt, nextRetryAt, fallbackPeriodEnd, nowIso, orgId)
      .run();

    await insertW7BillingInvoice(
      env.DB,
      {
        id: `inv_${randomHex(12)}`,
        org_id: orgId,
        dodo_invoice_id: dodoInvId,
        plan_code: existing.plan_code,
        billing_interval: existing.billing_interval,
        seat_quantity: existing.seat_quantity,
        amount_cents: amountCents,
        status: "payment_failed",
        reason: "payment_failed",
        trial_ends_at: existing.trial_ends_at,
        refundable_until: existing.refundable_until,
        created_at: nowIso,
        updated_at: nowIso,
      },
      dodoInvId ? "update_status" : "none",
    );

    await syncV1BillingSubscriptionFromV2(env.DB, {
      orgId,
      dodoSubscriptionId: dodoSubId ?? existing.dodo_subscription_id,
      planCode: existing.plan_code,
      interval: existing.billing_interval,
      seatQuantity: existing.seat_quantity,
      v2Status: "dunning",
      currentPeriodEnd: fallbackPeriodEnd,
      cancelAtPeriodEnd: existing.cancel_at_period_end,
      metadataUserId,
      eventAt,
      now,
    });

    return {
      rejected: false,
      body: { status: "dunning", dunning_attempt: nextAttempt, next_retry_at: nextRetryAt },
      audit: { dunning_attempt: nextAttempt, next_retry_at: nextRetryAt },
    };
  }

  if (eventType === "payment.succeeded") {
    if (!existing || existing.plan_code === "free") {
      return {
        rejected: true,
        status: 422,
        code: "SUBSCRIPTION_NOT_FOUND",
        message: "No active paid subscription exists for payment succeeded event.",
      };
    }
    const hasPriorRefund =
      existing.status === "refunded" || (await hasOrgPriorRefund(env.DB, orgId));
    const isFirstEverPaidConversion = !existing.paid_started_at && !hasPriorRefund;
    const paidStartedAt = existing.paid_started_at ?? nowIso;
    const refundableUntil = hasPriorRefund
      ? null
      : isFirstEverPaidConversion
        ? new Date(now.getTime() + REFUND_DAYS * DAY_MS).toISOString()
        : (existing.refundable_until ?? null);
    const dodoInvId = extractUpstreamPaymentOrInvoiceId(data);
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
    const nextPeriodEnd =
      typeof data.next_billing_date === "string"
        ? data.next_billing_date
        : typeof data.current_period_end === "string"
          ? data.current_period_end
          : (existing.current_period_end ??
            new Date(
              now.getTime() + (existing.billing_interval === "yearly" ? 365 : 30) * DAY_MS,
            ).toISOString());

    await env.DB.prepare(
      `UPDATE w7_billing_subscriptions_v2
       SET dodo_subscription_id = COALESCE(?, dodo_subscription_id),
           status = 'active',
           dunning_attempt = 0,
           next_retry_at = NULL,
           paid_started_at = ?,
           refundable_until = ?,
           current_period_end = ?,
           updated_at = ?
       WHERE org_id = ?`,
    )
      .bind(dodoSubId, paidStartedAt, refundableUntil, nextPeriodEnd, nowIso, orgId)
      .run();

    await insertW7BillingInvoice(
      env.DB,
      {
        id: `inv_${randomHex(12)}`,
        org_id: orgId,
        dodo_invoice_id: dodoInvId,
        plan_code: existing.plan_code,
        billing_interval: existing.billing_interval,
        seat_quantity: existing.seat_quantity,
        amount_cents: amountCents,
        status: "paid",
        reason: "payment_succeeded",
        trial_ends_at: existing.trial_ends_at,
        refundable_until: refundableUntil,
        created_at: nowIso,
        updated_at: nowIso,
      },
      dodoInvId ? "update_status" : "none",
    );

    await syncV1BillingSubscriptionFromV2(env.DB, {
      orgId,
      dodoSubscriptionId: dodoSubId ?? existing.dodo_subscription_id,
      planCode: existing.plan_code,
      interval: existing.billing_interval,
      seatQuantity: existing.seat_quantity,
      v2Status: "active",
      currentPeriodEnd: nextPeriodEnd,
      cancelAtPeriodEnd: existing.cancel_at_period_end,
      metadataUserId,
      eventAt,
      now,
    });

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
    await syncV1BillingSubscriptionFromV2(env.DB, {
      orgId,
      dodoSubscriptionId: null,
      planCode: existing?.plan_code ?? "free",
      interval: existing?.billing_interval ?? "monthly",
      seatQuantity: existing?.seat_quantity ?? 1,
      v2Status: "cancelled",
      currentPeriodEnd: existing?.current_period_end ?? null,
      cancelAtPeriodEnd: 0,
      metadataUserId,
      eventAt,
      now,
    });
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
    await syncV1BillingSubscriptionFromV2(env.DB, {
      orgId,
      dodoSubscriptionId: null,
      planCode: existing?.plan_code ?? "free",
      interval: existing?.billing_interval ?? "monthly",
      seatQuantity: existing?.seat_quantity ?? 1,
      v2Status: "refunded",
      currentPeriodEnd: existing?.current_period_end ?? null,
      cancelAtPeriodEnd: 0,
      metadataUserId,
      eventAt,
      now,
    });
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
