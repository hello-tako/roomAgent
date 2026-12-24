import {
  PLANS,
  PLAN_LIST,
  clampSeats,
  computePlanTotalCents,
  flagOn,
  isId,
  normalizePlanTier,
  resolveEffectiveLimits,
  toPublicPlanSummary,
  type BillingInterval,
  type PlanTier,
} from "@ai-company/domain";
import {
  PLAN_CODES,
  PLAN_LIMITS,
  TEAM_MAX_SEATS,
  TEAM_MIN_SEATS,
  configuredDodoProductAssignments,
  isPaidPlan,
  productForPlan,
  uniqueDodoProductAssignment,
  type DodoProductAssignment,
  type PaidPlanCode,
  type PlanCode,
} from "./billing-plans";
import { resolveEntitlement, usageFor } from "./entitlements";
import { configuredOrigin } from "./http-guard";
import { resolveHttpPrincipal, type HttpCookieContext } from "./http-principal";
import { isUltraFlagEnabled } from "./ultra-flags";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { resolveW7HumanRole } from "./w7-team-enterprise-growth";

export const DODO_API_BASES = {
  test: "https://test.dodopayments.com",
  live: "https://live.dodopayments.com",
} as const;

export const DODO_HTTP_TIMEOUT_MS = 10_000;
export const DODO_CUSTOMER_ID_RE = /^cus_[A-Za-z0-9_-]{4,128}$/;
export const DODO_SUBSCRIPTION_ID_RE = /^sub_[A-Za-z0-9_-]{4,128}$/;
export const DAY_MS = 86_400_000;
export const WEBHOOK_LAG_MS = 48 * 3_600_000;
export const REFUND_WINDOW_DAYS = 14;
export const GRACE_WINDOW_DAYS = 7;

export const NULL_PROVIDER_INVOICE_PREFIX = "__null_provider_payment__:";

export type BillingHttpStatus =
  200 | 201 | 202 | 400 | 401 | 402 | 403 | 404 | 409 | 413 | 422 | 500 | 502 | 503;

export type BillingEnv = Env & {
  ENV?: string;
  BILLING_ENABLED?: string;
  PRICING_PUBLIC?: string;
  BILLING_EXTENDED_PLANS_ENABLED?: string;
  BILLING_BUSINESS_MONTHLY_CENTS?: string;
  BILLING_BUSINESS_YEARLY_CENTS?: string;
  BILLING_ENTERPRISE_MONTHLY_CENTS?: string;
  BILLING_ENTERPRISE_YEARLY_CENTS?: string;
  W7_TEAM_RBAC_V2_ENABLED?: string;
  DODO_API_BASE?: string;
  DODO_PAYMENTS_API_BASE?: string;
  DODO_PAYMENTS_API_KEY?: string;
  DODO_PAYMENTS_WEBHOOK_KEY?: string;
  WEB_ORIGIN?: string;
};

export type ExtendedPlanTier = PlanTier | "business" | "enterprise";

export type UnifiedSubscriptionStatus =
  "free" | "pending" | "trialing" | "active" | "past_due" | "canceled" | "refunded" | "disputed";

export interface BillingSubscriptionRow {
  dodo_subscription_id: string;
  user_id: string;
  org_id: string | null;
  plan_code: string;
  provider_status: string;
  entitlement_status: "active" | "grace" | "revoked";
  current_period_start: string | null;
  current_period_end: string | null;
  created_at: string;
  updated_at: string;
  seats: number;
  seat_quantity: number;
  product_id: string | null;
  dodo_customer_id: string | null;
  last_event_at: string | null;
  grace_until: string | null;
  cancel_at_period_end: number;
  status: string;
  plan_tier: string | null;
  billing_interval: string;
  trial_ends_at: string | null;
  trial_used_at: string | null;
  first_paid_at: string | null;
  dunning_attempt: number;
  next_retry_at: string | null;
  pending_plan_change_json: string | null;
  referred_by_code: string | null;
  dodo_cancel_pending: number;
  refund_status: string;
  dispute_status: string;
}

export interface BillingInvoiceRow {
  id: string;
  org_id: string;
  dodo_invoice_id: string | null;
  dodo_payment_id: string | null;
  plan_code: string;
  billing_interval: BillingInterval;
  seat_quantity: number;
  amount_cents: number;
  subtotal_cents: number | null;
  tax_cents: number | null;
  total_cents: number | null;
  currency: string;
  status: string;
  reason: string;
  trial_ends_at: string | null;
  refundable_until: string | null;
  refunded_cents: number;
  refund_status: string;
  dispute_status: string;
  receipt_url: string | null;
  invoice_pdf_url: string | null;
  line_items_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface V12SystemEmailMessage {
  kind: "v12_system_email";
  org_id: string;
  template_code: string;
  to_email: string;
  locale: "en" | "vi" | "ja";
  idempotency_key: string;
  vars: Record<string, string | number | boolean | null>;
}

export interface V12DodoCancelRetryMessage {
  kind: "v12_dodo_cancel_retry";
  org_id: string;
  dodo_subscription_id: string;
}

export type ServiceOutcome = {
  status: BillingHttpStatus;
  body: Record<string, unknown>;
};

const BILLING_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,80}$/;

export function requireBillingIdempotencyKey(
  requestId: string,
  raw: string | undefined,
): { ok: true; key: string } | { ok: false; outcome: ServiceOutcome } {
  const key = raw?.trim() ?? "";
  if (!BILLING_IDEMPOTENCY_KEY_RE.test(key)) {
    return {
      ok: false,
      outcome: {
        status: 400,
        body: billingErrorBody(
          requestId,
          "INVALID_IDEMPOTENCY_KEY",
          "A stable Idempotency-Key header is required for billing mutations.",
        ),
      },
    };
  }
  return { ok: true, key };
}

export interface BillingActor {
  userId: string;
  role: string;
  isOwner: boolean;
}

export interface DodoCallOptions {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  idempotencyKey: string;
  parseJson?: boolean;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}

export type DodoCallResult =
  | { ok: true; status: number; data: Record<string, unknown> }
  | { ok: false; status: number; unconfigured?: boolean; networkError?: boolean };

const TIER_RANK: Record<ExtendedPlanTier, number> = {
  free: 0,
  pro: 1,
  team: 2,
  business: 3,
  enterprise: 4,
};

const cacheInvalidators = new Set<(db: D1Database, orgId?: string) => void>();

/** Registers a module-level cache invalidator without creating a circular import. */
export function registerBillingCacheInvalidator(
  fn: (db: D1Database, orgId?: string) => void,
): void {
  cacheInvalidators.add(fn);
}

/** Notifies registered caches (such as W7 live aggregates) when billing state changes. */
export function notifyBillingStateMutated(db: D1Database, orgId: string): void {
  for (const fn of cacheInvalidators) {
    try {
      fn(db, orgId);
    } catch {
      // Cache invalidation is strictly best-effort.
    }
  }
}

export function billingErrorBody(
  requestId: string,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...extra,
    error: {
      code,
      message,
      request_id: requestId,
      ...extra,
    },
  };
}

/** Enqueues a v12 domain queue payload without ever throwing over a committed D1 write. */
export async function enqueueDomainQueueMessage(
  env: Partial<Pick<Env, "DOMAIN_EVENTS">> | undefined,
  payload: V12SystemEmailMessage | V12DodoCancelRetryMessage,
): Promise<void> {
  const queue = env?.DOMAIN_EVENTS;
  if (!queue || typeof queue.send !== "function") return;
  await Promise.resolve(queue.send(payload)).catch((err) => {
    console.warn(
      JSON.stringify({
        event: "billing.queue_send_failed",
        kind: payload.kind,
        org_id: payload.org_id,
        message: err instanceof Error ? err.message.slice(0, 160) : "error",
      }),
    );
  });
}

/** Enforces the `https://*.dodopayments.com` host allowlist for outbound Dodo API calls. */
export function dodoApiBase(
  e: Pick<BillingEnv, "ENV" | "DODO_API_BASE" | "DODO_PAYMENTS_API_BASE"> | undefined,
): string | null {
  const fallback = e?.ENV === "prod-kumiro" ? DODO_API_BASES.live : DODO_API_BASES.test;
  const configured = e?.DODO_PAYMENTS_API_BASE?.trim() || e?.DODO_API_BASE?.trim() || fallback;
  const stripped = configured.replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(stripped);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.pathname !== "/"
  ) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith(".dodopayments.com") || host.length <= ".dodopayments.com".length) {
    return null;
  }
  return parsed.origin;
}

/** Resolves the Dodo API key and ensures mode-tagged keys match the target host. */
export function dodoApiKey(
  e: Pick<BillingEnv, "DODO_PAYMENTS_API_KEY"> | undefined,
  base: string,
): string | null {
  const key = e?.DODO_PAYMENTS_API_KEY?.trim();
  if (!key) return null;
  if (key.startsWith("dodo_test_") && base !== DODO_API_BASES.test) return null;
  if (key.startsWith("dodo_live_") && base !== DODO_API_BASES.live) return null;
  return key;
}

export function requireDodoConfig(
  e:
    | Pick<BillingEnv, "ENV" | "DODO_API_BASE" | "DODO_PAYMENTS_API_BASE" | "DODO_PAYMENTS_API_KEY">
    | undefined,
): { base: string; key: string } | null {
  const base = dodoApiBase(e);
  const key = base ? dodoApiKey(e, base) : null;
  return base && key ? { base, key } : null;
}

export function isDodoHostedUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return (
      url.protocol === "https:" &&
      (host === "dodopayments.com" || host.endsWith(".dodopayments.com"))
    );
  } catch {
    return false;
  }
}

export function sanitizeExternalHttpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

const SYNTHETIC_SUB_ID_PREFIXES = [
  "admin_trial:",
  "admin_override:",
  "legacy_v2:",
  "sub_local_",
] as const;

export function isSyntheticSubId(value: string | null | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  return SYNTHETIC_SUB_ID_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function isRealUpstreamDodoSubId(value: string | null | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (isSyntheticSubId(trimmed)) return false;
  return DODO_SUBSCRIPTION_ID_RE.test(trimmed);
}

async function cancelBodySafely(res: Response | null | undefined): Promise<void> {
  if (!res?.body || res.bodyUsed) return;
  await res.body.cancel().catch(() => {});
}

/**
 * Performs an outbound Dodo Payments request enforcing:
 * - `https://*.dodopayments.com` host allowlist
 * - `Idempotency-Key` header on every call
 * - `AbortSignal.timeout(10_000)`
 * - `redirect: "manual"`
 * - Cancellation of any discarded `res.body`
 */
export async function dodoRequest(
  env:
    | Pick<BillingEnv, "ENV" | "DODO_API_BASE" | "DODO_PAYMENTS_API_BASE" | "DODO_PAYMENTS_API_KEY">
    | undefined,
  opts: DodoCallOptions,
): Promise<DodoCallResult> {
  const cfg = requireDodoConfig(env);
  if (!cfg) {
    return { ok: false, status: 503, unconfigured: true };
  }
  const url = `${cfg.base}${opts.path.startsWith("/") ? opts.path : `/${opts.path}`}`;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { ok: false, status: 503, unconfigured: true };
  }
  if (
    parsedUrl.protocol !== "https:" ||
    !parsedUrl.hostname.toLowerCase().endsWith(".dodopayments.com")
  ) {
    return { ok: false, status: 503, unconfigured: true };
  }

  const headers: Record<string, string> = {
    authorization: `Bearer ${cfg.key}`,
    "idempotency-key": opts.idempotencyKey,
  };
  let bodyStr: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    bodyStr = JSON.stringify(opts.body);
  }

  const runFetch = opts.fetcher ?? globalThis.fetch;
  let response: Response;
  try {
    response = await runFetch(url, {
      method: opts.method,
      headers,
      body: bodyStr,
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs ?? DODO_HTTP_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, status: 502, networkError: true };
  }

  if (!response.ok) {
    await cancelBodySafely(response);
    return { ok: false, status: response.status };
  }

  if (opts.parseJson === false || response.status === 204) {
    await cancelBodySafely(response);
    return { ok: true, status: response.status, data: {} };
  }

  let text: string;
  try {
    text = await response.text();
  } catch {
    await cancelBodySafely(response);
    return { ok: true, status: response.status, data: {} };
  }
  if (!text.trim()) {
    return { ok: true, status: response.status, data: {} };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const data =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    return { ok: true, status: response.status, data };
  } catch {
    return { ok: true, status: response.status, data: {} };
  }
}

export function isExtendedTier(tier: ExtendedPlanTier): tier is "business" | "enterprise" {
  return tier === "business" || tier === "enterprise";
}

type ProductAssignment = {
  productId: DodoProductAssignment["productId"];
  planCode: DodoProductAssignment["planCode"];
  tier: ExtendedPlanTier;
  interval: BillingInterval;
  dbPlanCode: PaidPlanCode;
};

function uniqueProductAssignment(env: BillingEnv, productId: string): ProductAssignment | null {
  const assignment = uniqueDodoProductAssignment(env, productId);
  if (!assignment) return null;
  const tier = assignment.tier as ExtendedPlanTier;
  const interval = assignment.interval as BillingInterval;
  return {
    ...assignment,
    tier,
    interval,
    dbPlanCode:
      tier === "pro" || tier === "team"
        ? (assignment.planCode as PaidPlanCode)
        : (toDbPlanCode(tier, interval) as PaidPlanCode),
  };
}

export function parseExtendedTier(raw: unknown): ExtendedPlanTier | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (s === "free") return "free";
  if (s === "pro" || s.startsWith("pro_") || s.startsWith("pro-")) return "pro";
  if (s === "team" || s.startsWith("team_") || s.startsWith("team-")) return "team";
  if (s === "business" || s.startsWith("business_") || s.startsWith("business-")) return "business";
  if (s === "enterprise" || s.startsWith("enterprise_") || s.startsWith("enterprise-")) {
    return "enterprise";
  }
  return null;
}

export function parseBillingInterval(
  rawPlan: unknown,
  rawInterval: unknown,
): BillingInterval | null {
  if (typeof rawInterval === "string") {
    const norm = rawInterval.trim().toLowerCase();
    if (norm === "monthly" || norm === "month") return "monthly";
    if (norm === "yearly" || norm === "year" || norm === "annual") return "yearly";
  }
  if (typeof rawPlan === "string") {
    const norm = rawPlan.trim().toLowerCase();
    if (norm.endsWith("_yearly") || norm.endsWith("-yearly") || norm.endsWith("_year")) {
      return "yearly";
    }
    if (norm.endsWith("_monthly") || norm.endsWith("-monthly") || norm.endsWith("_month")) {
      return "monthly";
    }
  }
  return null;
}

/** Maps an extended tier + interval to a `billing_plans.code` FK-valid value. */
export function toDbPlanCode(tier: ExtendedPlanTier, interval: BillingInterval): PlanCode {
  if (tier === "free") return "free";
  if (tier === "pro") return interval === "yearly" ? "pro_yearly" : "pro_monthly";
  return interval === "yearly" ? "team_yearly" : "team_monthly";
}

export function resolveProductIdForTier(
  env: BillingEnv,
  tier: ExtendedPlanTier,
  interval: BillingInterval,
): string | null {
  const planCode = `${tier}_${interval}`;
  const assignment = configuredDodoProductAssignments(env).find(
    (candidate) => candidate.planCode === planCode,
  );
  if (!assignment || uniqueProductAssignment(env, assignment.productId) === null) return null;
  return assignment.productId;
}

export function resolvePlanForProductId(
  env: BillingEnv,
  productId: unknown,
  options: { allowExtended?: boolean } = {},
): {
  dbPlanCode: PaidPlanCode;
  planCode: string;
  tier: ExtendedPlanTier;
  interval: BillingInterval;
} | null {
  if (typeof productId !== "string") return null;
  const trimmed = productId.trim();
  if (!trimmed) return null;
  const assignment = uniqueProductAssignment(env, trimmed);
  if (!assignment) return null;
  if (
    isExtendedTier(assignment.tier) &&
    (options.allowExtended === false || !isUltraFlagEnabled(env, "BILLING_EXTENDED_PLANS_ENABLED"))
  ) {
    return null;
  }
  return assignment;
}

function envNonNegInt(raw: unknown, fallback: number): number {
  if (typeof raw !== "string" && typeof raw !== "number") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export function computeExtendedPlanAmountCents(
  env: BillingEnv,
  tier: ExtendedPlanTier,
  interval: BillingInterval,
  seats: number,
): number {
  if (tier === "free" || tier === "pro" || tier === "team") {
    return computePlanTotalCents(tier, interval, seats);
  }
  const unit =
    tier === "business"
      ? interval === "yearly"
        ? envNonNegInt(env.BILLING_BUSINESS_YEARLY_CENTS, 49_000)
        : envNonNegInt(env.BILLING_BUSINESS_MONTHLY_CENTS, 4_900)
      : interval === "yearly"
        ? envNonNegInt(env.BILLING_ENTERPRISE_YEARLY_CENTS, 99_000)
        : envNonNegInt(env.BILLING_ENTERPRISE_MONTHLY_CENTS, 9_900);
  return unit * Math.max(1, Math.min(TEAM_MAX_SEATS, Math.floor(seats) || 1));
}

export function seatBoundsForTier(tier: ExtendedPlanTier): {
  seatBased: boolean;
  minSeats: number;
  maxSeats: number;
} {
  if (tier === "free" || tier === "pro" || tier === "team") {
    const plan = PLANS[tier];
    return { seatBased: plan.seatBased, minSeats: plan.minSeats, maxSeats: plan.maxSeats };
  }
  return { seatBased: true, minSeats: 1, maxSeats: TEAM_MAX_SEATS };
}

/**
 * Normalizes a `billing_subscriptions` row's status across unified 0131 rows and legacy rows
 * that only updated `entitlement_status`/`provider_status`. Never collapses `trialing` -> `active`.
 */
export function normalizeUnifiedStatus(
  row: Pick<BillingSubscriptionRow, "status" | "entitlement_status" | "provider_status">,
): UnifiedSubscriptionStatus {
  const status = (row.status ?? "").trim().toLowerCase();
  const provider = (row.provider_status ?? "").trim().toLowerCase();

  if (status === "disputed") {
    return "disputed";
  }
  if (row.entitlement_status === "active") {
    if (status === "trialing" || provider === "trialing") return "trialing";
    return "active";
  }
  if (row.entitlement_status === "grace") {
    return "past_due";
  }
  if (status === "pending") return "pending";
  if (status === "refunded" || provider === "refunded") return "refunded";
  if (status === "disputed") return "disputed";
  if (status === "free") return "free";
  if (status === "canceled" || status === "cancelled") return "canceled";
  if (provider === "cancelled" || provider === "canceled" || provider === "expired") {
    return "canceled";
  }
  return "canceled";
}

export function normalizeRowTier(
  row: Pick<BillingSubscriptionRow, "plan_tier" | "plan_code">,
): ExtendedPlanTier {
  const parsed = parseExtendedTier(row.plan_tier);
  if (parsed) return parsed;
  return normalizePlanTier(row.plan_code);
}

export function normalizeRowInterval(
  row: Pick<BillingSubscriptionRow, "billing_interval" | "plan_code">,
): BillingInterval {
  if (row.plan_code.endsWith("_yearly")) return "yearly";
  if (row.plan_code.endsWith("_monthly")) return "monthly";
  return row.billing_interval === "yearly" ? "yearly" : "monthly";
}

export function normalizeRowSeats(
  row: Pick<BillingSubscriptionRow, "seats" | "seat_quantity"> &
    Partial<Pick<BillingSubscriptionRow, "plan_tier" | "plan_code">>,
): number {
  const tier =
    row.plan_tier || row.plan_code
      ? normalizeRowTier({ plan_tier: row.plan_tier ?? null, plan_code: row.plan_code ?? "free" })
      : null;
  if (tier === "free" || tier === "pro" || tier === "team") {
    const plan = PLANS[tier];
    if (!plan.seatBased) return plan.minSeats;
    const qty = Number(row.seat_quantity);
    const legacy = Number(row.seats);
    if (Number.isInteger(qty) && qty >= plan.minSeats) return clampSeats(tier, qty);
    if (Number.isInteger(legacy) && legacy >= plan.minSeats) return clampSeats(tier, legacy);
    const fallback =
      Number.isInteger(qty) && qty >= 1
        ? qty
        : Number.isInteger(legacy) && legacy >= 1
          ? legacy
          : plan.minSeats;
    return clampSeats(tier, fallback);
  }
  const sq = Number(row.seat_quantity);
  const s = Number(row.seats);
  const validSq = Number.isInteger(sq) && sq >= 1 ? sq : 1;
  const validS = Number.isInteger(s) && s >= 1 ? s : 1;
  if (validSq === 1 && validS > 1) return validS;
  return validSq;
}

const SUB_SELECT_COLS = `
  dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
  current_period_start, current_period_end, created_at, updated_at, seats, seat_quantity,
  product_id, dodo_customer_id, last_event_at, grace_until, cancel_at_period_end,
  status, plan_tier, billing_interval, trial_ends_at, trial_used_at, first_paid_at,
  dunning_attempt, next_retry_at, pending_plan_change_json, referred_by_code,
  dodo_cancel_pending, refund_status, dispute_status
`;

export async function getSubscriptionByDodoId(
  db: D1Database,
  dodoSubId: string,
): Promise<BillingSubscriptionRow | null> {
  return db
    .prepare(
      `SELECT ${SUB_SELECT_COLS} FROM billing_subscriptions WHERE dodo_subscription_id = ? LIMIT 1`,
    )
    .bind(dodoSubId)
    .first<BillingSubscriptionRow>();
}

export async function listOrgSubscriptions(
  db: D1Database,
  orgId: string,
): Promise<BillingSubscriptionRow[]> {
  const res = await db
    .prepare(
      `SELECT ${SUB_SELECT_COLS} FROM billing_subscriptions WHERE org_id = ? ORDER BY updated_at DESC LIMIT 20`,
    )
    .bind(orgId)
    .all<BillingSubscriptionRow>();
  return res.results ?? [];
}

export function isRowCurrentlyEntitled(row: BillingSubscriptionRow, now = new Date()): boolean {
  const status = normalizeUnifiedStatus(row);
  const tier = normalizeRowTier(row);
  if (tier === "free") return false;
  const refund = (row.refund_status ?? "none").trim().toLowerCase();
  const dispute = (row.dispute_status ?? "none").trim().toLowerCase();
  if (refund === "succeeded" || status === "refunded" || dispute === "lost") {
    return false;
  }
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  if (status === "trialing") {
    const trialAnchor = row.trial_ends_at ?? row.current_period_end;
    if (trialAnchor) {
      const endMs = Date.parse(trialAnchor);
      if (Number.isFinite(endMs) && endMs + WEBHOOK_LAG_MS < nowMs) return false;
    }
    return true;
  }
  if (status === "active" || (status === "disputed" && row.entitlement_status === "active")) {
    if (row.current_period_end) {
      const endMs = Date.parse(row.current_period_end);
      if (Number.isFinite(endMs)) {
        if (row.cancel_at_period_end === 1 && nowMs > endMs) return false;
        if (nowMs > endMs + WEBHOOK_LAG_MS) return false;
      }
    }
    return true;
  }
  if (status === "past_due" || (status === "disputed" && row.entitlement_status === "grace")) {
    if (!row.grace_until) return false;
    const graceMs = Date.parse(row.grace_until);
    return Number.isFinite(graceMs) ? graceMs > nowMs : row.grace_until > nowIso;
  }
  return false;
}

/**
 * Selects the authoritative subscription row for an org from `billing_subscriptions`:
 * highest-ranked currently entitled row first, then `pending`, then most recently updated row.
 */
export async function getPrimarySubscriptionRow(
  db: D1Database,
  orgId: string,
  now = new Date(),
): Promise<BillingSubscriptionRow | null> {
  const rows = await listOrgSubscriptions(db, orgId);
  if (rows.length === 0) return null;

  let bestEntitled: BillingSubscriptionRow | null = null;
  let bestScore = -1;
  for (const row of rows) {
    if (!isRowCurrentlyEntitled(row, now)) continue;
    const status = normalizeUnifiedStatus(row);
    const tier = normalizeRowTier(row);
    const statusWeight =
      status === "active" ||
      status === "trialing" ||
      (status === "disputed" && row.entitlement_status === "active")
        ? 100
        : 50;
    const score = statusWeight + TIER_RANK[tier] * 10 + (normalizeRowSeats(row) > 1 ? 1 : 0);
    if (!bestEntitled || score > bestScore) {
      bestEntitled = row;
      bestScore = score;
    }
  }
  if (bestEntitled) return bestEntitled;

  const pending = rows.find((r) => normalizeUnifiedStatus(r) === "pending");
  if (pending) return pending;

  return rows[0] ?? null;
}

/** Returns an existing real upstream active/trialing/past_due/disputed paid subscription blocking new checkout. */
export async function getBlockingPaidSubscription(
  db: D1Database,
  orgId: string,
  now = new Date(),
): Promise<BillingSubscriptionRow | null> {
  const rows = await listOrgSubscriptions(db, orgId);
  for (const row of rows) {
    if (isSyntheticSubId(row.dodo_subscription_id)) continue;
    if (!isRealUpstreamDodoSubId(row.dodo_subscription_id)) continue;
    const status = normalizeUnifiedStatus(row);
    const dispute = (row.dispute_status ?? "none").trim().toLowerCase();
    if (
      status !== "trialing" &&
      status !== "active" &&
      status !== "past_due" &&
      status !== "disputed"
    ) {
      continue;
    }
    if (normalizeRowTier(row) === "free") continue;
    if (status === "disputed" && dispute === "opened") return row;
    if (isRowCurrentlyEntitled(row, now)) return row;
  }
  return null;
}

export async function getLatestOrgCustomerId(
  db: D1Database,
  orgId: string,
): Promise<string | null> {
  const subRow = await db
    .prepare(
      `SELECT dodo_customer_id
       FROM billing_subscriptions
       WHERE org_id = ? AND dodo_customer_id IS NOT NULL
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .bind(orgId)
    .first<{ dodo_customer_id: string | null }>();
  if (subRow?.dodo_customer_id && DODO_CUSTOMER_ID_RE.test(subRow.dodo_customer_id.trim())) {
    return subRow.dodo_customer_id.trim();
  }
  return null;
}

export async function getOrgBillingHistory(
  db: D1Database,
  orgId: string,
): Promise<{
  firstPaidAt: string | null;
  trialUsedAt: string | null;
  hasPriorRefund: boolean;
}> {
  const [subAgg, refundInv] = await Promise.all([
    db
      .prepare(
        `SELECT MIN(first_paid_at) AS first_paid_at,
                MIN(trial_used_at) AS trial_used_at,
                MAX(CASE WHEN status = 'refunded' OR refund_status = 'succeeded' THEN 1 ELSE 0 END) AS sub_refunded
         FROM billing_subscriptions
         WHERE org_id = ?`,
      )
      .bind(orgId)
      .first<{
        first_paid_at: string | null;
        trial_used_at: string | null;
        sub_refunded: number | null;
      }>(),
    db
      .prepare(
        `SELECT 1 AS ok FROM w7_billing_invoices
         WHERE org_id = ? AND (status IN ('refunded', 'partially_refunded') OR refund_status = 'succeeded' OR refunded_cents > 0)
         LIMIT 1`,
      )
      .bind(orgId)
      .first<{ ok: number }>(),
  ]);
  return {
    firstPaidAt: subAgg?.first_paid_at ?? null,
    trialUsedAt: subAgg?.trial_used_at ?? null,
    hasPriorRefund: Boolean(subAgg?.sub_refunded === 1 || refundInv),
  };
}

/**
 * Checks trial eligibility across `organizations.trial_used_at`, `human_users.trial_used_at`,
 * and `billing_subscriptions.trial_used_at` (plus any prior `first_paid_at`).
 */
export async function checkTrialEligibility(
  db: D1Database,
  orgId: string,
  ownerUserId: string,
): Promise<{ eligible: boolean; trialUsedAt: string | null }> {
  const [orgRow, userRow, subRow] = await Promise.all([
    db
      .prepare(`SELECT trial_used_at FROM organizations WHERE id = ? LIMIT 1`)
      .bind(orgId)
      .first<{ trial_used_at: string | null }>(),
    db
      .prepare(`SELECT trial_used_at FROM human_users WHERE id = ? LIMIT 1`)
      .bind(ownerUserId)
      .first<{ trial_used_at: string | null }>(),
    db
      .prepare(
        `SELECT MIN(trial_used_at) AS trial_used_at, MIN(first_paid_at) AS first_paid_at
         FROM billing_subscriptions
         WHERE org_id = ?`,
      )
      .bind(orgId)
      .first<{ trial_used_at: string | null; first_paid_at: string | null }>(),
  ]);
  const usedAt =
    orgRow?.trial_used_at ??
    userRow?.trial_used_at ??
    subRow?.trial_used_at ??
    subRow?.first_paid_at ??
    null;
  return { eligible: !usedAt, trialUsedAt: usedAt };
}

export async function resolveUserContact(
  db: D1Database,
  userId: string,
): Promise<{ email: string | null; name: string | null }> {
  const [userRow, emailRow] = await Promise.all([
    db
      .prepare(`SELECT display_name FROM human_users WHERE id = ? LIMIT 1`)
      .bind(userId)
      .first<{ display_name: string | null }>(),
    db
      .prepare(
        `SELECT email FROM email_verified_identities WHERE user_id = ? AND email IS NOT NULL
         UNION ALL
         SELECT email FROM oauth_identities WHERE user_id = ? AND email IS NOT NULL
         UNION ALL
         SELECT email FROM human_identities WHERE user_id = ? AND status = 'active' AND email IS NOT NULL
         LIMIT 1`,
      )
      .bind(userId, userId, userId)
      .first<{ email: string | null }>()
      .catch(() => null),
  ]);
  const email =
    typeof emailRow?.email === "string" && emailRow.email.trim().length > 0
      ? emailRow.email.trim().toLowerCase()
      : null;
  const name =
    typeof userRow?.display_name === "string" && userRow.display_name.trim().length > 0
      ? userRow.display_name.trim()
      : null;
  return { email, name };
}

export async function resolveOrgOwnerContact(
  db: D1Database,
  orgId: string,
): Promise<{
  ownerUserId: string | null;
  email: string | null;
  name: string | null;
  referredByCode: string | null;
}> {
  const org = await db
    .prepare(`SELECT created_by_user_id, referred_by_code FROM organizations WHERE id = ? LIMIT 1`)
    .bind(orgId)
    .first<{ created_by_user_id: string; referred_by_code: string | null }>();
  if (!org) {
    return { ownerUserId: null, email: null, name: null, referredByCode: null };
  }
  const contact = await resolveUserContact(db, org.created_by_user_id);
  return {
    ownerUserId: org.created_by_user_id,
    email: contact.email,
    name: contact.name,
    referredByCode: org.referred_by_code ?? null,
  };
}

export async function countOrgSeatsInUse(
  db: D1Database,
  orgId: string,
  now = new Date(),
): Promise<{ activeMembers: number; pendingInvites: number }> {
  const nowIso = now.toISOString();
  const [membersRow, ownerMemberRow, invitesRow] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM organization_human_memberships WHERE org_id = ? AND status = 'active'`,
      )
      .bind(orgId)
      .first<{ n: number }>(),
    db
      .prepare(
        `SELECT m.status AS status
         FROM organizations o
         LEFT JOIN organization_human_memberships m
           ON m.org_id = o.id AND m.user_id = o.created_by_user_id
         WHERE o.id = ?
         LIMIT 1`,
      )
      .bind(orgId)
      .first<{ status: string | null }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n
         FROM organization_human_invites
         WHERE org_id = ? AND status = 'pending' AND expires_at > ?`,
      )
      .bind(orgId, nowIso)
      .first<{ n: number }>(),
  ]);
  const memberCount = Number(membersRow?.n ?? 0);
  const ownerImplicit = ownerMemberRow && ownerMemberRow.status === null ? 1 : 0;
  return {
    activeMembers: memberCount + ownerImplicit,
    pendingInvites: Number(invitesRow?.n ?? 0),
  };
}

export async function isOrgAbuseLocked(db: D1Database, orgId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT locked FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
    .bind(orgId)
    .first<{ locked: number }>();
  return row?.locked === 1;
}

export function normalizeInvoiceForApi(row: BillingInvoiceRow): Record<string, unknown> {
  const cleanDodoInvoiceId =
    row.dodo_invoice_id && !row.dodo_invoice_id.startsWith(NULL_PROVIDER_INVOICE_PREFIX)
      ? row.dodo_invoice_id
      : null;
  let lineItems: unknown = null;
  if (row.line_items_json) {
    try {
      lineItems = JSON.parse(row.line_items_json);
    } catch {
      lineItems = null;
    }
  }
  const totalCents = row.total_cents ?? row.amount_cents;
  const taxCents = row.tax_cents ?? 0;
  const subtotalCents = row.subtotal_cents ?? Math.max(0, totalCents - taxCents);
  return {
    id: row.id,
    org_id: row.org_id,
    dodo_invoice_id: cleanDodoInvoiceId,
    dodo_payment_id: row.dodo_payment_id ?? null,
    plan_code: row.plan_code,
    billing_interval: row.billing_interval,
    seat_quantity: Number(row.seat_quantity),
    amount_cents: Number(row.amount_cents),
    subtotal_cents: Number(subtotalCents),
    tax_cents: Number(taxCents),
    total_cents: Number(totalCents),
    currency: row.currency || "USD",
    status: row.status,
    reason: row.reason,
    receipt_url: row.receipt_url ?? null,
    invoice_pdf_url: row.invoice_pdf_url ?? null,
    line_items: lineItems,
    line_items_json: row.line_items_json ?? null,
    refunded_cents: Number(row.refunded_cents ?? 0),
    refund_status: row.refund_status || "none",
    dispute_status: row.dispute_status || "none",
    trial_ends_at: row.trial_ends_at ?? null,
    refundable_until: row.refundable_until ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function serializeUnifiedSubscription(
  row: BillingSubscriptionRow,
  history?: { firstPaidAt: string | null; trialUsedAt: string | null; hasPriorRefund: boolean },
): Record<string, unknown> {
  const status = normalizeUnifiedStatus(row);
  const tier = normalizeRowTier(row);
  const interval = normalizeRowInterval(row);
  const seats = normalizeRowSeats(row);
  const firstPaidAt = history?.firstPaidAt ?? row.first_paid_at ?? null;
  const trialUsedAt = history?.trialUsedAt ?? row.trial_used_at ?? null;
  const refundableUntil =
    firstPaidAt && !history?.hasPriorRefund && Number.isFinite(Date.parse(firstPaidAt))
      ? new Date(Date.parse(firstPaidAt) + REFUND_WINDOW_DAYS * DAY_MS).toISOString()
      : null;
  let pendingPlanChange: unknown = null;
  if (row.pending_plan_change_json) {
    try {
      pendingPlanChange = JSON.parse(row.pending_plan_change_json);
    } catch {
      pendingPlanChange = null;
    }
  }
  return {
    org_id: row.org_id,
    dodo_subscription_id: isRealUpstreamDodoSubId(row.dodo_subscription_id)
      ? row.dodo_subscription_id
      : null,
    dodo_customer_id: row.dodo_customer_id ?? null,
    plan_code: row.plan_code,
    plan_tier: tier,
    billing_interval: interval,
    seats,
    seat_quantity: seats,
    status,
    provider_status: row.provider_status,
    entitlement_status: row.entitlement_status,
    product_id: row.product_id ?? null,
    current_period_start: row.current_period_start ?? null,
    current_period_end: row.current_period_end ?? null,
    trial_ends_at: row.trial_ends_at ?? null,
    trial_used_at: trialUsedAt,
    first_paid_at: firstPaidAt,
    refundable_until: refundableUntil,
    grace_until: row.grace_until ?? null,
    dunning_attempt: Number(row.dunning_attempt ?? 0),
    next_retry_at: row.next_retry_at ?? null,
    cancel_at_period_end: row.cancel_at_period_end === 1,
    dodo_cancel_pending: row.dodo_cancel_pending === 1,
    pending_plan_change: pendingPlanChange,
    refund_status: row.refund_status || "none",
    dispute_status: row.dispute_status || "none",
    referred_by_code: row.referred_by_code ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Authenticates a human caller for an active org and checks allowed roles. */
export async function authenticateBillingActor(
  env: Env,
  requestId: string,
  orgId: string,
  req: {
    authorization?: string;
    cookieHeader?: string;
    method: string;
    csrfHeader?: string;
    raw?: Request;
  },
  scope: string,
  options: { ownerOnly?: boolean; allowedRoles?: readonly string[] } = {},
): Promise<
  { ok: true; actor: BillingActor; ownerUserId: string } | { ok: false; outcome: ServiceOutcome }
> {
  if (!isId(orgId, "org")) {
    return {
      ok: false,
      outcome: {
        status: 404,
        body: billingErrorBody(requestId, "NOT_FOUND", "Workspace was not found."),
      },
    };
  }
  const cookieCtx: HttpCookieContext = {
    cookieHeader: req.cookieHeader,
    method: req.method,
    csrfHeader: req.csrfHeader,
    request: req.raw,
  };
  const principal = await resolveHttpPrincipal(
    env,
    orgId,
    req.authorization,
    undefined,
    scope,
    cookieCtx,
    req.raw,
  );
  if (principal.decision !== "ALLOW" || principal.actorType !== "human" || !principal.actorId) {
    if (principal.reason === "CSRF_INVALID") {
      return {
        ok: false,
        outcome: {
          status: 403,
          body: billingErrorBody(requestId, "CSRF_INVALID", "CSRF verification failed."),
        },
      };
    }
    if (principal.reason === "TENANT_BOUNDARY") {
      return {
        ok: false,
        outcome: {
          status: 404,
          body: billingErrorBody(requestId, "NOT_FOUND", "Workspace was not found."),
        },
      };
    }
    return {
      ok: false,
      outcome: {
        status: 401,
        body: billingErrorBody(requestId, "SESSION_INVALID", "A valid session is required."),
      },
    };
  }

  const org = await env.DB.prepare(
    `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
  )
    .bind(orgId)
    .first<{ created_by_user_id: string }>();
  if (!org) {
    return {
      ok: false,
      outcome: {
        status: 404,
        body: billingErrorBody(requestId, "NOT_FOUND", "Workspace was not found."),
      },
    };
  }

  const isPrimaryOwner = org.created_by_user_id === principal.actorId;
  const resolved = await resolveW7HumanRole(env, orgId, principal.actorId).catch(() => ({
    active: isPrimaryOwner,
    role: isPrimaryOwner ? "owner" : null,
    roomScope: [],
    isPrimaryOwner,
    source: isPrimaryOwner ? ("primary_owner" as const) : null,
  }));

  if (!resolved.active || !resolved.role) {
    return {
      ok: false,
      outcome: {
        status: 403,
        body: billingErrorBody(
          requestId,
          "FORBIDDEN",
          "You are not an active member of this workspace.",
        ),
      },
    };
  }

  const isOwner = isPrimaryOwner || resolved.role === "owner";
  if (options.ownerOnly && !isOwner) {
    return {
      ok: false,
      outcome: {
        status: 403,
        body: billingErrorBody(
          requestId,
          "OWNER_REQUIRED",
          "Only the workspace owner can perform this billing action.",
        ),
      },
    };
  }
  if (options.allowedRoles && !options.allowedRoles.includes(resolved.role)) {
    return {
      ok: false,
      outcome: {
        status: 403,
        body: billingErrorBody(
          requestId,
          "OWNER_REQUIRED",
          "Insufficient role to manage workspace billing.",
        ),
      },
    };
  }

  return {
    ok: true,
    actor: { userId: principal.actorId, role: resolved.role, isOwner },
    ownerUserId: org.created_by_user_id,
  };
}

/** `GET /billing/plans` derived directly from `packages/domain/src/plans.ts`. */
export function buildPublicPlansResponse(e: BillingEnv): Record<string, unknown> {
  const billing = isUltraFlagEnabled(e, "BILLING_ENABLED");
  const pricing = flagOn(e.PRICING_PUBLIC);

  const plans = PLAN_CODES.map((code) => {
    const tier: PlanTier = code === "free" ? "free" : code.startsWith("team_") ? "team" : "pro";
    const summary = toPublicPlanSummary(tier);
    const interval = code === "free" ? "none" : code.endsWith("_yearly") ? "year" : "month";
    const billingInterval =
      code === "free" ? "none" : code.endsWith("_yearly") ? "yearly" : "monthly";
    const amountCents =
      interval === "year" ? summary.yearly_price_cents : summary.monthly_price_cents;
    return {
      code,
      tier: summary.tier,
      name: summary.name,
      currency: summary.currency,
      interval,
      billing_interval: billingInterval,
      seat_based: summary.seat_based,
      min_seats: summary.min_seats,
      max_seats: summary.max_seats,
      tax_inclusive: summary.tax_inclusive,
      trial_days: summary.trial_days,
      refund_days: summary.refund_days,
      limits: { ...PLAN_LIMITS[code], ...summary.limits },
      features: summary.features,
      available: code === "free" || (billing && isPaidPlan(code) && !!productForPlan(e, code)),
      price: pricing
        ? { amount_cents: amountCents, currency: summary.currency, tax_inclusive: false }
        : null,
      ...(pricing
        ? {
            monthly_price_cents: summary.monthly_price_cents,
            yearly_price_cents: summary.yearly_price_cents,
            monthly_price_usd: summary.monthly_price_usd,
            yearly_price_usd: summary.yearly_price_usd,
          }
        : {}),
    };
  });

  const tiers = PLAN_LIST.map((p) => {
    const summary = toPublicPlanSummary(p.tier);
    if (pricing) return summary;
    return {
      ...summary,
      monthly_price_cents: null,
      yearly_price_cents: null,
      monthly_price_usd: null,
      yearly_price_usd: null,
    };
  });

  return {
    billing_enabled: billing,
    pricing_public: pricing,
    plans,
    tiers,
  };
}

/** `GET /orgs/:orgId/billing` — unified billing readout preserving `status: "trialing"`. */
export async function getOrgBillingSummary(
  env: Env,
  requestId: string,
  orgId: string,
  actor: BillingActor,
  ownerUserId: string,
  now = new Date(),
): Promise<ServiceOutcome> {
  void requestId;
  const e = env as BillingEnv;
  const nowIso = now.toISOString();

  const [sub, history, trial, customerId, ent, counts, invSummary, refundableInv, seatsInUse] =
    await Promise.all([
      getPrimarySubscriptionRow(env.DB, orgId, now),
      getOrgBillingHistory(env.DB, orgId),
      checkTrialEligibility(env.DB, orgId, ownerUserId),
      getLatestOrgCustomerId(env.DB, orgId),
      resolveEntitlement(env, orgId, now),
      env.DB.batch([
        env.DB.prepare(
          `SELECT COUNT(*) AS n FROM rooms WHERE org_id = ? AND status = 'active'`,
        ).bind(orgId),
        env.DB.prepare(
          `SELECT COUNT(*) AS n FROM (
             SELECT id AS employee_id FROM employees
             WHERE org_id = ? AND status = 'active'
             UNION
             SELECT employee_id FROM runtime_sessions
             WHERE org_id = ? AND revoked_at IS NULL AND expires_at > ?
           )`,
        ).bind(orgId, orgId, nowIso),
        env.DB.prepare(`SELECT COUNT(*) AS n FROM org_repos WHERE org_id = ?`).bind(orgId),
        env.DB.prepare(
          `SELECT COALESCE(SUM(size), 0) AS bytes FROM artifact_versions WHERE org_id = ?`,
        ).bind(orgId),
        env.DB.prepare(
          `SELECT COALESCE(SUM(COALESCE(byte_size, 0)), 0) AS bytes FROM w3_rich_artifacts WHERE org_id = ?`,
        ).bind(orgId),
      ]),
      env.DB.prepare(
        `SELECT COUNT(*) AS count,
                SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid_count,
                COALESCE(SUM(CASE WHEN status IN ('paid', 'partially_refunded', 'disputed') THEN COALESCE(total_cents, amount_cents) ELSE 0 END), 0) AS total_paid_cents,
                COALESCE(SUM(refunded_cents), 0) AS total_refunded_cents,
                MAX(created_at) AS latest_invoice_at
         FROM w7_billing_invoices
         WHERE org_id = ?`,
      )
        .bind(orgId)
        .first<{
          count: number | null;
          paid_count: number | null;
          total_paid_cents: number | null;
          total_refunded_cents: number | null;
          latest_invoice_at: string | null;
        }>(),
      env.DB.prepare(
        `SELECT id FROM w7_billing_invoices
         WHERE org_id = ? AND status = 'paid' AND dodo_payment_id IS NOT NULL
           AND refund_status IN ('none', 'failed')
           AND dispute_status NOT IN ('opened', 'lost')
           AND COALESCE(total_cents, amount_cents) > refunded_cents
         ORDER BY created_at ASC
         LIMIT 1`,
      )
        .bind(orgId)
        .first<{ id: string }>(),
      countOrgSeatsInUse(env.DB, orgId, now),
    ]);

  const usage = await usageFor(env, orgId, ent, now);
  const readN = (idx: number, field = "n") =>
    Number((counts[idx]?.results?.[0] as Record<string, unknown> | undefined)?.[field] ?? 0);

  const rawStatus: UnifiedSubscriptionStatus = sub ? normalizeUnifiedStatus(sub) : "free";
  const entitled = sub ? isRowCurrentlyEntitled(sub, now) : false;
  const rawTier: ExtendedPlanTier = sub ? normalizeRowTier(sub) : "free";
  const effectiveExtTier: ExtendedPlanTier = entitled ? rawTier : "free";
  const effectiveDomainTier: PlanTier =
    effectiveExtTier === "free" ? "free" : effectiveExtTier === "pro" ? "pro" : "team";
  const effectiveInterval: BillingInterval =
    sub && entitled ? normalizeRowInterval(sub) : "monthly";
  const effectiveSeats =
    sub && entitled
      ? effectiveExtTier === "team"
        ? Math.max(PLANS.team.minSeats, normalizeRowSeats(sub))
        : effectiveDomainTier === "team"
          ? normalizeRowSeats(sub)
          : 1
      : 1;
  const effectivePlanCode: PlanCode = entitled
    ? toDbPlanCode(effectiveExtTier, effectiveInterval)
    : "free";
  const effectiveLimits = resolveEffectiveLimits(effectiveDomainTier, effectiveSeats);
  const publicSummary = toPublicPlanSummary(effectiveDomainTier);

  const firstPaidMs = history.firstPaidAt ? Date.parse(history.firstPaidAt) : Number.NaN;
  const withinRefundWindow =
    Number.isFinite(firstPaidMs) && now.getTime() - firstPaidMs <= REFUND_WINDOW_DAYS * DAY_MS;
  const subRefundStatus = (sub?.refund_status || "none").toLowerCase();
  const subDisputeStatus = (sub?.dispute_status || "none").toLowerCase();
  const refundEligible = Boolean(
    withinRefundWindow &&
    !history.hasPriorRefund &&
    (subRefundStatus === "none" || subRefundStatus === "failed") &&
    rawStatus !== "disputed" &&
    subDisputeStatus !== "opened" &&
    subDisputeStatus !== "lost" &&
    refundableInv,
  );
  const portalAvailable = Boolean(customerId && DODO_CUSTOMER_ID_RE.test(customerId));
  const cancelAtPeriodEnd = sub?.cancel_at_period_end === 1;
  const trialActive =
    rawStatus === "trialing" && Boolean(!sub?.trial_ends_at || sub.trial_ends_at > nowIso);
  const graceActive =
    rawStatus === "past_due" && Boolean(sub?.grace_until && sub.grace_until > nowIso);
  const canManage = actor.isOwner || actor.role === "admin" || actor.role === "billing";

  return {
    status: 200,
    body: {
      billing_enabled: isUltraFlagEnabled(e, "BILLING_ENABLED"),
      can_manage: canManage,
      is_owner: actor.isOwner,
      status: rawStatus,
      trial_eligible: trial.eligible,
      trial_ends_at: sub?.trial_ends_at ?? null,
      cancel_at_period_end: cancelAtPeriodEnd,
      grace_until: sub?.grace_until ?? null,
      portal_available: portalAvailable,
      refund_eligible: refundEligible,
      plan: {
        code: effectivePlanCode,
        tier: effectiveExtTier,
        status: rawStatus,
        interval: effectiveExtTier === "free" ? "none" : effectiveInterval,
        seats: effectiveSeats,
        grace_until: sub?.grace_until ?? null,
        trial_ends_at: sub?.trial_ends_at ?? null,
        cancel_at_period_end: cancelAtPeriodEnd,
        current_period_start: sub?.current_period_start ?? null,
        current_period_end: sub?.current_period_end ?? null,
        limits: publicSummary.limits,
      },
      subscription: sub ? serializeUnifiedSubscription(sub, history) : null,
      trial: {
        eligible: trial.eligible,
        used: !trial.eligible,
        active: trialActive,
        trial_used_at: trial.trialUsedAt,
        trial_ends_at: sub?.trial_ends_at ?? null,
        trial_days: PLANS[effectiveDomainTier === "free" ? "pro" : effectiveDomainTier].trialDays,
      },
      entitlements: {
        tier: effectiveExtTier,
        plan_code: effectivePlanCode,
        seats: effectiveSeats,
        status: rawStatus,
        grace_active: graceActive,
        limits: effectiveLimits,
      },
      usage: {
        tool_calls: usage.tool_calls,
        tool_calls_limit: effectiveLimits.maxToolCallsPerMonth,
        period: "month" as const,
        reset_at: usage.reset_at,
        rooms: readN(0),
        rooms_limit: effectiveLimits.maxActiveRooms,
        agents: readN(1),
        agents_limit: effectiveLimits.maxActiveAgents,
        repos: readN(2),
        repos_limit: effectiveLimits.maxRepos,
        storage_bytes: readN(3, "bytes") + readN(4, "bytes"),
        storage_bytes_limit: effectiveLimits.maxStorageBytes,
        seats_used: seatsInUse.activeMembers + seatsInUse.pendingInvites,
        seats_limit: effectiveSeats,
        active_members: seatsInUse.activeMembers,
        pending_invites: seatsInUse.pendingInvites,
      },
      invoices_summary: {
        count: Number(invSummary?.count ?? 0),
        paid_count: Number(invSummary?.paid_count ?? 0),
        total_paid_cents: Number(invSummary?.total_paid_cents ?? 0),
        total_refunded_cents: Number(invSummary?.total_refunded_cents ?? 0),
        currency: "USD",
        latest_invoice_at: invSummary?.latest_invoice_at ?? null,
      },
    },
  };
}

type CheckoutRequestRow = {
  org_id: string;
  plan_code: string;
  seats: number;
  status: string;
  checkout_url: string | null;
  provider_checkout_id: string | null;
};

async function deletePendingCheckout(db: D1Database, userId: string, key: string): Promise<void> {
  await db
    .prepare(
      `DELETE FROM billing_checkout_requests
       WHERE user_id = ? AND idempotency_key = ? AND status != 'created'`,
    )
    .bind(userId, key)
    .run()
    .catch(() => {});
}

export interface CreateCheckoutInput {
  orgId: string;
  actorUserId: string;
  ownerUserId: string;
  rawPlan: unknown;
  rawInterval?: unknown;
  rawSeats?: unknown;
  rawRefCode?: unknown;
  callerIdempotencyKey?: string;
  requireIdempotencyKey?: boolean;
  requireBillingEnabled?: boolean;
  allowExtendedPlans?: boolean;
  forceTrialOnly?: boolean;
  fetcher?: typeof fetch;
}

/**
 * Unified checkout creator (`POST /orgs/:orgId/billing/checkout` & `POST /billing/checkout`).
 * ONLY calls `POST ${DODO_BASE}/checkouts` — never the deprecated `POST /subscriptions`.
 */
export async function createCheckoutSession(
  env: Env,
  requestId: string,
  input: CreateCheckoutInput,
): Promise<ServiceOutcome> {
  const e = env as BillingEnv;
  if (input.requireBillingEnabled !== false && !isUltraFlagEnabled(e, "BILLING_ENABLED")) {
    return {
      status: 503,
      body: billingErrorBody(requestId, "BILLING_DISABLED", "Billing is not enabled."),
    };
  }

  const idempotencyKey = (input.callerIdempotencyKey ?? "").trim();
  const hasCallerKey = idempotencyKey.length > 0;
  if (hasCallerKey && !/^[A-Za-z0-9_.:-]{8,80}$/.test(idempotencyKey)) {
    return {
      status: 400,
      body: billingErrorBody(
        requestId,
        "INVALID_IDEMPOTENCY_KEY",
        "A valid idempotency key is required.",
      ),
    };
  }
  if (!hasCallerKey) {
    return {
      status: 400,
      body: billingErrorBody(
        requestId,
        "INVALID_IDEMPOTENCY_KEY",
        "A stable Idempotency-Key header is required for billing mutations.",
      ),
    };
  }

  const tier = parseExtendedTier(input.rawPlan);
  if (!tier) {
    return {
      status: 400,
      body: billingErrorBody(requestId, "INVALID_INPUT", "A valid plan is required."),
    };
  }
  if (tier === "free") {
    return {
      status: 400,
      body: billingErrorBody(requestId, "INVALID_PLAN", "Free plan does not require checkout."),
    };
  }
  if (isExtendedTier(tier)) {
    if (!input.allowExtendedPlans) {
      return {
        status: 400,
        body: billingErrorBody(requestId, "INVALID_INPUT", "Selected plan is not available."),
      };
    }
    if (!isUltraFlagEnabled(env, "BILLING_EXTENDED_PLANS_ENABLED")) {
      return {
        status: 403,
        body: billingErrorBody(
          requestId,
          "EXTENDED_PLANS_DISABLED",
          "Extended plans are disabled.",
        ),
      };
    }
  }

  const interval = parseBillingInterval(input.rawPlan, input.rawInterval) ?? "monthly";
  const dbPlanCode = toDbPlanCode(tier, interval);
  const fullPlanCode = `${tier}_${interval}`;
  const bounds = seatBoundsForTier(tier);
  const requestedSeats = input.rawSeats === undefined ? bounds.minSeats : input.rawSeats;
  if (
    typeof requestedSeats !== "number" ||
    !Number.isInteger(requestedSeats) ||
    requestedSeats < bounds.minSeats ||
    requestedSeats > bounds.maxSeats
  ) {
    return {
      status: 400,
      body: billingErrorBody(
        requestId,
        "INVALID_SEATS",
        bounds.seatBased
          ? `This plan requires between ${bounds.minSeats} and ${bounds.maxSeats} seats.`
          : "This plan has one seat.",
      ),
    };
  }
  const seatCount =
    tier === "pro" || tier === "team" ? clampSeats(tier, requestedSeats) : requestedSeats;

  if (await isOrgAbuseLocked(env.DB, input.orgId)) {
    return {
      status: 403,
      body: billingErrorBody(
        requestId,
        "ORG_ABUSE_LOCKED",
        "Organization billing is locked for abuse.",
      ),
    };
  }

  const selectSql = `SELECT org_id, plan_code, seats, status, checkout_url, provider_checkout_id
                     FROM billing_checkout_requests
                     WHERE user_id = ? AND idempotency_key = ?`;
  const buildReplay = (row: CheckoutRequestRow): ServiceOutcome => {
    if (
      row.org_id !== input.orgId ||
      row.plan_code !== dbPlanCode ||
      Number(row.seats) !== seatCount
    ) {
      return {
        status: 409,
        body: billingErrorBody(
          requestId,
          "IDEMPOTENCY_CONFLICT",
          "The idempotency key was already used for another checkout.",
        ),
      };
    }
    if (row.status !== "created") {
      return {
        status: 409,
        body: billingErrorBody(
          requestId,
          "CHECKOUT_IN_PROGRESS",
          "This checkout is still being created.",
        ),
      };
    }
    return {
      status: 200,
      body: {
        status: "created",
        checkout_url: row.checkout_url,
        session_id: row.provider_checkout_id,
        checkout_id: row.provider_checkout_id,
      },
    };
  };

  if (hasCallerKey) {
    const existingReq = await env.DB.prepare(selectSql)
      .bind(input.actorUserId, idempotencyKey)
      .first<CheckoutRequestRow>();
    if (existingReq && existingReq.status === "failed") {
      await deletePendingCheckout(env.DB, input.actorUserId, idempotencyKey);
    } else if (existingReq) {
      return buildReplay(existingReq);
    }
  }

  const now = new Date();
  const trial = await checkTrialEligibility(env.DB, input.orgId, input.ownerUserId);
  if (input.forceTrialOnly && !trial.eligible) {
    return {
      status: 409,
      body: billingErrorBody(requestId, "TRIAL_ALREADY_USED", "Free trial has already been used."),
    };
  }

  const blockingSub = await getBlockingPaidSubscription(env.DB, input.orgId, now);
  if (blockingSub) {
    return {
      status: 409,
      body: billingErrorBody(
        requestId,
        "USE_CHANGE_PLAN",
        "This workspace already has a subscription. Use change-plan or seats instead.",
        { redirect: "/app/billing" },
      ),
    };
  }

  const dodoCfg = requireDodoConfig(e);
  if (!dodoCfg) {
    return {
      status: 503,
      body: billingErrorBody(
        requestId,
        "BILLING_PROVIDER_UNCONFIGURED",
        "Billing provider is not configured.",
      ),
    };
  }

  const productId = resolveProductIdForTier(e, tier, interval);
  if (!productId) {
    return {
      status: 400,
      body: billingErrorBody(requestId, "PLAN_UNAVAILABLE", "Plan is unavailable."),
    };
  }

  const nowIso = now.toISOString();
  try {
    await env.DB.prepare(
      `INSERT INTO billing_checkout_requests
         (user_id, org_id, idempotency_key, plan_code, seats, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
      .bind(input.actorUserId, input.orgId, idempotencyKey, dbPlanCode, seatCount, nowIso, nowIso)
      .run();
  } catch {
    const winner = hasCallerKey
      ? await env.DB.prepare(selectSql)
          .bind(input.actorUserId, idempotencyKey)
          .first<CheckoutRequestRow>()
      : null;
    if (!winner) throw new Error("billing idempotency insert failed");
    return buildReplay(winner);
  }

  const ownerContact = await resolveOrgOwnerContact(env.DB, input.orgId);
  const rawRef =
    typeof input.rawRefCode === "string" && /^[A-Za-z0-9_-]{2,64}$/.test(input.rawRefCode.trim())
      ? input.rawRefCode.trim()
      : ownerContact.referredByCode;
  const origin = configuredOrigin(env);
  const trialDays = trial.eligible ? (isExtendedTier(tier) ? 14 : PLANS[tier].trialDays) : 0;

  const customerPayload: Record<string, string> = {};
  if (ownerContact.email) customerPayload.email = ownerContact.email;
  if (ownerContact.name) customerPayload.name = ownerContact.name;

  const metadata: Record<string, string> = {
    org_id: input.orgId,
    user_id: input.actorUserId,
    plan_code: fullPlanCode,
    plan_tier: tier,
    interval,
    seats: String(seatCount),
  };
  if (rawRef) metadata.ref_code = rawRef;

  const dodoRes = await dodoRequest(e, {
    method: "POST",
    path: "/checkouts",
    idempotencyKey,
    fetcher: input.fetcher,
    body: {
      product_cart: [{ product_id: productId, quantity: seatCount }],
      ...(trialDays > 0 ? { subscription_data: { trial_period_days: trialDays } } : {}),
      customer: customerPayload,
      ...(origin
        ? {
            return_url: `${origin}/app/billing?checkout=complete&org=${encodeURIComponent(input.orgId)}`,
          }
        : {}),
      metadata,
    },
  });

  if (!dodoRes.ok) {
    await deletePendingCheckout(env.DB, input.actorUserId, idempotencyKey);
    if (dodoRes.unconfigured) {
      return {
        status: 503,
        body: billingErrorBody(
          requestId,
          "BILLING_PROVIDER_UNCONFIGURED",
          "Billing provider is not configured.",
        ),
      };
    }
    console.warn(
      JSON.stringify({
        event: "billing.checkout_failed",
        request_id: requestId,
        status: dodoRes.status,
      }),
    );
    return {
      status: 502,
      body: billingErrorBody(
        requestId,
        dodoRes.networkError ? "DODO_UNREACHABLE" : "DODO_CHECKOUT_FAILED",
        "Hosted checkout could not be created.",
      ),
    };
  }

  const checkoutUrl = dodoRes.data.checkout_url;
  const sessionId =
    typeof dodoRes.data.session_id === "string" && dodoRes.data.session_id.trim()
      ? dodoRes.data.session_id.trim()
      : typeof dodoRes.data.checkout_id === "string" && dodoRes.data.checkout_id.trim()
        ? dodoRes.data.checkout_id.trim()
        : null;

  if (!isDodoHostedUrl(checkoutUrl)) {
    await deletePendingCheckout(env.DB, input.actorUserId, idempotencyKey);
    console.warn(
      JSON.stringify({
        event: "billing.checkout_invalid_url",
        request_id: requestId,
      }),
    );
    return {
      status: 502,
      body: billingErrorBody(requestId, "DODO_CHECKOUT_FAILED", "Hosted checkout URL is invalid."),
    };
  }

  await env.DB.prepare(
    `UPDATE billing_checkout_requests
     SET status = 'created', checkout_url = ?, provider_checkout_id = ?, error_code = NULL, updated_at = ?
     WHERE user_id = ? AND idempotency_key = ?`,
  )
    .bind(checkoutUrl, sessionId, new Date().toISOString(), input.actorUserId, idempotencyKey)
    .run();

  await recordSensitiveAuditIfEnabled(env, {
    orgId: input.orgId,
    actorType: "human",
    actorId: input.actorUserId,
    category: "billing.event",
    action: "billing.checkout.created",
    targetType: "checkout",
    targetId: sessionId ?? idempotencyKey,
    metadata: {
      plan_tier: tier,
      interval,
      seats: seatCount,
      trial_eligible: trial.eligible,
    },
  });

  return {
    status: 200,
    body: {
      status: "created",
      checkout_url: checkoutUrl,
      session_id: sessionId,
      checkout_id: sessionId,
      trial_eligible: trial.eligible,
      plan_tier: tier,
      interval,
      seats: seatCount,
      amount_cents: computeExtendedPlanAmountCents(e, tier, interval, seatCount),
      currency: "USD",
    },
  };
}

export interface ChangePlanInput {
  orgId: string;
  actorUserId: string;
  rawPlan: unknown;
  rawInterval?: unknown;
  rawSeats?: unknown;
  callerIdempotencyKey?: string;
  requireBillingEnabled?: boolean;
  allowExtendedPlans?: boolean;
  fetcher?: typeof fetch;
}

/**
 * `POST /orgs/:orgId/billing/change-plan`.
 * - Paid -> paid: `POST /subscriptions/{id}/change-plan`, accepts 200/202 even when `subscription_id`
 *   is omitted, stores `pending_plan_change_json`, returns `202 { status: "pending_webhook" }`.
 * - Paid -> free: `PATCH /subscriptions/{id}` `{ cancel_at_next_billing_date: true }`, keeping
 *   access until `current_period_end` (never cancels immediately).
 */
export async function changeSubscriptionPlan(
  env: Env,
  requestId: string,
  input: ChangePlanInput,
): Promise<ServiceOutcome> {
  const e = env as BillingEnv;
  const stableKey = requireBillingIdempotencyKey(requestId, input.callerIdempotencyKey);
  if (!stableKey.ok) return stableKey.outcome;
  if (input.requireBillingEnabled !== false && !isUltraFlagEnabled(e, "BILLING_ENABLED")) {
    return {
      status: 503,
      body: billingErrorBody(requestId, "BILLING_DISABLED", "Billing is not enabled."),
    };
  }
  if (await isOrgAbuseLocked(env.DB, input.orgId)) {
    return {
      status: 403,
      body: billingErrorBody(
        requestId,
        "ORG_ABUSE_LOCKED",
        "Organization billing is locked for abuse.",
      ),
    };
  }

  const targetTier = parseExtendedTier(input.rawPlan);
  if (!targetTier) {
    return {
      status: 400,
      body: billingErrorBody(requestId, "INVALID_INPUT", "A valid target plan is required."),
    };
  }
  if (isExtendedTier(targetTier)) {
    if (!input.allowExtendedPlans) {
      return {
        status: 400,
        body: billingErrorBody(requestId, "INVALID_INPUT", "Selected plan is not available."),
      };
    }
    if (!isUltraFlagEnabled(env, "BILLING_EXTENDED_PLANS_ENABLED")) {
      return {
        status: 403,
        body: billingErrorBody(
          requestId,
          "EXTENDED_PLANS_DISABLED",
          "Extended plans are disabled.",
        ),
      };
    }
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const sub = await getBlockingPaidSubscription(env.DB, input.orgId, now);
  if (!sub || !isRealUpstreamDodoSubId(sub.dodo_subscription_id)) {
    return {
      status: 404,
      body: billingErrorBody(
        requestId,
        "NO_SUBSCRIPTION",
        "No active subscription found to modify.",
      ),
    };
  }

  const currentTier = normalizeRowTier(sub);
  const currentInterval = normalizeRowInterval(sub);
  const currentSeats = normalizeRowSeats(sub);

  if (targetTier === "free") {
    const idempotencyKey = stableKey.key;
    const dodoRes = await dodoRequest(e, {
      method: "PATCH",
      path: `/subscriptions/${encodeURIComponent(sub.dodo_subscription_id)}`,
      idempotencyKey,
      fetcher: input.fetcher,
      body: { cancel_at_next_billing_date: true },
    });
    if (!dodoRes.ok) {
      return {
        status: dodoRes.unconfigured ? 503 : 502,
        body: billingErrorBody(
          requestId,
          dodoRes.unconfigured ? "BILLING_PROVIDER_UNCONFIGURED" : "DODO_CHANGE_PLAN_FAILED",
          dodoRes.unconfigured
            ? "Billing provider is not configured."
            : "Could not schedule downgrade to Free.",
        ),
      };
    }

    const pendingJson = JSON.stringify({
      plan_tier: "free",
      plan_code: "free",
      requested_at: nowIso,
      effective_at: sub.current_period_end ?? "next_billing_date",
    });
    await env.DB.prepare(
      `UPDATE billing_subscriptions
       SET cancel_at_period_end = 1,
           pending_plan_change_json = ?,
           updated_at = ?
       WHERE dodo_subscription_id = ? AND org_id = ?`,
    )
      .bind(pendingJson, nowIso, sub.dodo_subscription_id, input.orgId)
      .run();
    notifyBillingStateMutated(env.DB, input.orgId);

    const updated = await getSubscriptionByDodoId(env.DB, sub.dodo_subscription_id);
    const history = await getOrgBillingHistory(env.DB, input.orgId);
    await recordSensitiveAuditIfEnabled(env, {
      orgId: input.orgId,
      actorType: "human",
      actorId: input.actorUserId,
      category: "billing.event",
      action: "billing.downgrade_to_free.scheduled",
      targetType: "subscription",
      targetId: sub.dodo_subscription_id,
      metadata: { effective_at: sub.current_period_end ?? "next_billing_date" },
    });

    return {
      status: 200,
      body: {
        status: "cancel_scheduled",
        cancel_at_period_end: true,
        current_period_end: sub.current_period_end,
        effective_at: sub.current_period_end ?? "next_billing_date",
        subscription: updated ? serializeUnifiedSubscription(updated, history) : null,
      },
    };
  }

  const targetInterval = parseBillingInterval(input.rawPlan, input.rawInterval) ?? currentInterval;
  const bounds = seatBoundsForTier(targetTier);
  const requestedSeats =
    input.rawSeats === undefined
      ? bounds.seatBased
        ? Math.max(bounds.minSeats, currentSeats)
        : 1
      : input.rawSeats;
  if (
    typeof requestedSeats !== "number" ||
    !Number.isInteger(requestedSeats) ||
    requestedSeats < bounds.minSeats ||
    requestedSeats > bounds.maxSeats
  ) {
    return {
      status: 400,
      body: billingErrorBody(
        requestId,
        "INVALID_SEATS",
        bounds.seatBased
          ? `This plan requires between ${bounds.minSeats} and ${bounds.maxSeats} seats.`
          : "This plan has one seat.",
      ),
    };
  }
  const seatCount =
    targetTier === "pro" || targetTier === "team"
      ? clampSeats(targetTier, requestedSeats)
      : requestedSeats;

  const targetSeatCap = bounds.seatBased ? seatCount : bounds.maxSeats;
  const seatsInUse = await countOrgSeatsInUse(env.DB, input.orgId, now);
  const occupiedSeats = seatsInUse.activeMembers + seatsInUse.pendingInvites;
  const minRequired = Math.max(bounds.minSeats, occupiedSeats);
  if (targetSeatCap < minRequired) {
    return {
      status: 409,
      body: billingErrorBody(
        requestId,
        "SEATS_IN_USE",
        `Cannot set seats below ${minRequired} while ${occupiedSeats} members or pending invites occupy them.`,
        {
          active_members: seatsInUse.activeMembers,
          pending_invites: seatsInUse.pendingInvites,
          min_seats: bounds.minSeats,
          max_seats: bounds.maxSeats,
        },
      ),
    };
  }

  if (!requireDodoConfig(e)) {
    return {
      status: 503,
      body: billingErrorBody(
        requestId,
        "BILLING_PROVIDER_UNCONFIGURED",
        "Billing provider is not configured.",
      ),
    };
  }
  const productId = resolveProductIdForTier(e, targetTier, targetInterval);
  if (!productId) {
    return {
      status: 400,
      body: billingErrorBody(requestId, "PLAN_UNAVAILABLE", "Target plan is unavailable."),
    };
  }

  const isUpgrade =
    TIER_RANK[targetTier] > TIER_RANK[currentTier] ||
    (TIER_RANK[targetTier] === TIER_RANK[currentTier] &&
      currentInterval === "monthly" &&
      targetInterval === "yearly") ||
    (TIER_RANK[targetTier] === TIER_RANK[currentTier] &&
      currentInterval === targetInterval &&
      seatCount > currentSeats);
  const prorationBillingMode = isUpgrade ? "prorated_immediately" : "difference_immediately";
  const idempotencyKey = stableKey.key;

  const dodoRes = await dodoRequest(e, {
    method: "POST",
    path: `/subscriptions/${encodeURIComponent(sub.dodo_subscription_id)}/change-plan`,
    idempotencyKey,
    fetcher: input.fetcher,
    body: {
      product_id: productId,
      quantity: seatCount,
      proration_billing_mode: prorationBillingMode,
    },
  });

  if (!dodoRes.ok || (dodoRes.status !== 200 && dodoRes.status !== 202)) {
    return {
      status: dodoRes.ok ? 502 : dodoRes.unconfigured ? 503 : 502,
      body: billingErrorBody(
        requestId,
        !dodoRes.ok && dodoRes.unconfigured
          ? "BILLING_PROVIDER_UNCONFIGURED"
          : "DODO_CHANGE_PLAN_FAILED",
        !dodoRes.ok && dodoRes.unconfigured
          ? "Billing provider is not configured."
          : "Plan change was not accepted by billing provider.",
      ),
    };
  }

  const returnedSubId =
    typeof dodoRes.data.subscription_id === "string" && dodoRes.data.subscription_id.trim()
      ? dodoRes.data.subscription_id.trim()
      : sub.dodo_subscription_id;
  const targetDbPlanCode = toDbPlanCode(targetTier, targetInterval);
  const pendingJson = JSON.stringify({
    plan_code: targetDbPlanCode,
    plan_tier: targetTier,
    billing_interval: targetInterval,
    seats: seatCount,
    product_id: productId,
    is_upgrade: isUpgrade,
    proration_billing_mode: prorationBillingMode,
    requested_at: nowIso,
  });

  await env.DB.prepare(
    `UPDATE billing_subscriptions
     SET pending_plan_change_json = ?, updated_at = ?
     WHERE dodo_subscription_id = ? AND org_id = ?`,
  )
    .bind(pendingJson, nowIso, sub.dodo_subscription_id, input.orgId)
    .run();
  notifyBillingStateMutated(env.DB, input.orgId);

  const amountCents = computeExtendedPlanAmountCents(e, targetTier, targetInterval, seatCount);
  await recordSensitiveAuditIfEnabled(env, {
    orgId: input.orgId,
    actorType: "human",
    actorId: input.actorUserId,
    category: "billing.event",
    action: "billing.change_plan.requested",
    targetType: "subscription",
    targetId: sub.dodo_subscription_id,
    metadata: {
      plan_tier: targetTier,
      interval: targetInterval,
      seats: seatCount,
      is_upgrade: isUpgrade,
      proration_billing_mode: prorationBillingMode,
    },
  });

  return {
    status: 202,
    body: {
      status: "pending_webhook",
      dodo_subscription_id: returnedSubId,
      pending_plan_code: targetDbPlanCode,
      pending_plan_tier: targetTier,
      pending_billing_interval: targetInterval,
      pending_seat_quantity: seatCount,
      is_upgrade: isUpgrade,
      proration_billing_mode: prorationBillingMode,
      amount_cents: amountCents,
      currency: "USD",
    },
  };
}

/** `POST /orgs/:orgId/billing/seats` — Team seat adjustment with `409 SEATS_IN_USE` protection. */
export async function updateSubscriptionSeats(
  env: Env,
  requestId: string,
  input: {
    orgId: string;
    actorUserId: string;
    rawSeats: unknown;
    callerIdempotencyKey?: string;
    requireBillingEnabled?: boolean;
    fetcher?: typeof fetch;
  },
): Promise<ServiceOutcome> {
  const e = env as BillingEnv;
  const stableKey = requireBillingIdempotencyKey(requestId, input.callerIdempotencyKey);
  if (!stableKey.ok) return stableKey.outcome;
  if (input.requireBillingEnabled !== false && !isUltraFlagEnabled(e, "BILLING_ENABLED")) {
    return {
      status: 503,
      body: billingErrorBody(requestId, "BILLING_DISABLED", "Billing is not enabled."),
    };
  }
  if (await isOrgAbuseLocked(env.DB, input.orgId)) {
    return {
      status: 403,
      body: billingErrorBody(
        requestId,
        "ORG_ABUSE_LOCKED",
        "Organization billing is locked for abuse.",
      ),
    };
  }

  const wanted = input.rawSeats;
  if (
    typeof wanted !== "number" ||
    !Number.isInteger(wanted) ||
    wanted < 1 ||
    wanted > PLANS.team.maxSeats
  ) {
    return {
      status: 400,
      body: billingErrorBody(
        requestId,
        "INVALID_SEATS",
        `Team needs between ${PLANS.team.minSeats} and ${PLANS.team.maxSeats} seats.`,
      ),
    };
  }

  const now = new Date();
  const sub = await getBlockingPaidSubscription(env.DB, input.orgId, now);
  if (
    !sub ||
    normalizeRowTier(sub) !== "team" ||
    !isRealUpstreamDodoSubId(sub.dodo_subscription_id)
  ) {
    return {
      status: 409,
      body: billingErrorBody(requestId, "TEAM_PLAN_REQUIRED", "Seats apply to Team plans."),
    };
  }

  const seatsInUse = await countOrgSeatsInUse(env.DB, input.orgId, now);
  const minRequired = Math.max(
    PLANS.team.minSeats,
    seatsInUse.activeMembers + seatsInUse.pendingInvites,
  );
  if (wanted < minRequired) {
    return {
      status: 409,
      body: billingErrorBody(
        requestId,
        "SEATS_IN_USE",
        `Cannot reduce seats below ${minRequired} (${seatsInUse.activeMembers} active members, ${seatsInUse.pendingInvites} pending invites, min ${PLANS.team.minSeats}).`,
        {
          active_members: seatsInUse.activeMembers,
          pending_invites: seatsInUse.pendingInvites,
          min_seats: PLANS.team.minSeats,
        },
      ),
    };
  }

  const currentSeats = normalizeRowSeats(sub);
  if (wanted === currentSeats) {
    return { status: 200, body: { status: "unchanged", seats: currentSeats } };
  }

  if (!requireDodoConfig(e)) {
    return {
      status: 503,
      body: billingErrorBody(
        requestId,
        "BILLING_PROVIDER_UNCONFIGURED",
        "Billing provider is not configured.",
      ),
    };
  }
  const interval = normalizeRowInterval(sub);
  const productId = resolveProductIdForTier(e, "team", interval);
  if (!productId) {
    return {
      status: 400,
      body: billingErrorBody(requestId, "PLAN_UNAVAILABLE", "Team plan product is unavailable."),
    };
  }

  const increase = wanted > currentSeats;
  const effectiveAt = increase ? "immediately" : "next_billing_date";
  const idempotencyKey = stableKey.key;

  const dodoRes = await dodoRequest(e, {
    method: "POST",
    path: `/subscriptions/${encodeURIComponent(sub.dodo_subscription_id)}/change-plan`,
    idempotencyKey,
    fetcher: input.fetcher,
    body: {
      product_id: productId,
      quantity: wanted,
      proration_billing_mode: increase ? "prorated_immediately" : "difference_immediately",
      effective_at: effectiveAt,
    },
  });

  if (!dodoRes.ok) {
    return {
      status: dodoRes.unconfigured ? 503 : 502,
      body: billingErrorBody(
        requestId,
        dodoRes.unconfigured ? "BILLING_PROVIDER_UNCONFIGURED" : "DODO_SEATS_FAILED",
        dodoRes.unconfigured
          ? "Billing provider is not configured."
          : "Seat change was not accepted.",
      ),
    };
  }

  const nowIso = now.toISOString();
  await env.DB.prepare(
    `UPDATE billing_subscriptions
     SET pending_plan_change_json = ?, updated_at = ?
     WHERE dodo_subscription_id = ? AND org_id = ?`,
  )
    .bind(
      JSON.stringify({
        plan_tier: "team",
        billing_interval: interval,
        seats: wanted,
        effective_at: effectiveAt,
        requested_at: nowIso,
      }),
      nowIso,
      sub.dodo_subscription_id,
      input.orgId,
    )
    .run();
  notifyBillingStateMutated(env.DB, input.orgId);

  return {
    status: 202,
    body: {
      status: "requested",
      seats: wanted,
      effective: effectiveAt,
      effective_at: effectiveAt,
    },
  };
}

/** `POST /orgs/:orgId/billing/cancel` — defaults to `cancel_at_period_end: true`. */
export async function cancelSubscription(
  env: Env,
  requestId: string,
  input: {
    orgId: string;
    actorUserId: string;
    cancelAtPeriodEnd?: boolean;
    immediate?: boolean;
    reason?: string;
    callerIdempotencyKey?: string;
    requireBillingEnabled?: boolean;
    fetcher?: typeof fetch;
  },
): Promise<ServiceOutcome> {
  const e = env as BillingEnv;
  const stableKey = requireBillingIdempotencyKey(requestId, input.callerIdempotencyKey);
  if (!stableKey.ok) return stableKey.outcome;
  if (input.requireBillingEnabled !== false && !isUltraFlagEnabled(e, "BILLING_ENABLED")) {
    return {
      status: 503,
      body: billingErrorBody(requestId, "BILLING_DISABLED", "Billing is not enabled."),
    };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const sub = await getPrimarySubscriptionRow(env.DB, input.orgId, now);
  const currentStatus = sub ? normalizeUnifiedStatus(sub) : "free";
  if (!sub || currentStatus === "free") {
    return {
      status: 404,
      body: billingErrorBody(requestId, "NO_SUBSCRIPTION", "No active subscription to cancel."),
    };
  }
  if (currentStatus === "refunded") {
    return {
      status: 409,
      body: billingErrorBody(requestId, "ALREADY_REFUNDED", "Subscription was already refunded."),
    };
  }

  const cancelAtPeriodEnd = input.immediate === true ? false : input.cancelAtPeriodEnd !== false;

  if (isRealUpstreamDodoSubId(sub.dodo_subscription_id) && currentStatus !== "canceled") {
    const idempotencyKey = stableKey.key;
    const dodoRes = await dodoRequest(e, {
      method: "PATCH",
      path: `/subscriptions/${encodeURIComponent(sub.dodo_subscription_id)}`,
      idempotencyKey,
      fetcher: input.fetcher,
      body: cancelAtPeriodEnd ? { cancel_at_next_billing_date: true } : { status: "cancelled" },
    });
    if (!dodoRes.ok && !(dodoRes.status === 404 && !cancelAtPeriodEnd)) {
      return {
        status: dodoRes.unconfigured ? 503 : 502,
        body: billingErrorBody(
          requestId,
          dodoRes.unconfigured ? "BILLING_PROVIDER_UNCONFIGURED" : "DODO_CANCEL_FAILED",
          dodoRes.unconfigured
            ? "Billing provider is not configured."
            : "Subscription cancellation failed.",
        ),
      };
    }
  }

  if (cancelAtPeriodEnd) {
    await env.DB.prepare(
      `UPDATE billing_subscriptions
       SET cancel_at_period_end = 1, updated_at = ?
       WHERE dodo_subscription_id = ? AND org_id = ?`,
    )
      .bind(nowIso, sub.dodo_subscription_id, input.orgId)
      .run();
  } else {
    await env.DB.prepare(
      `UPDATE billing_subscriptions
       SET status = 'canceled',
           provider_status = 'cancelled',
           entitlement_status = 'revoked',
           cancel_at_period_end = 0,
           grace_until = NULL,
           pending_plan_change_json = NULL,
           last_event_at = ?,
           updated_at = ?
       WHERE dodo_subscription_id = ? AND org_id = ?`,
    )
      .bind(nowIso, nowIso, sub.dodo_subscription_id, input.orgId)
      .run();
  }
  notifyBillingStateMutated(env.DB, input.orgId);

  await recordSensitiveAuditIfEnabled(env, {
    orgId: input.orgId,
    actorType: "human",
    actorId: input.actorUserId,
    category: "billing.event",
    action: cancelAtPeriodEnd ? "billing.cancel_at_period_end" : "billing.canceled",
    targetType: "subscription",
    targetId: sub.dodo_subscription_id,
    metadata: { reason: input.reason ?? null },
  });

  const [updated, history] = await Promise.all([
    getSubscriptionByDodoId(env.DB, sub.dodo_subscription_id),
    getOrgBillingHistory(env.DB, input.orgId),
  ]);
  return {
    status: 200,
    body: {
      ok: true,
      cancel_at_period_end: cancelAtPeriodEnd,
      status: cancelAtPeriodEnd ? currentStatus : "canceled",
      subscription: updated ? serializeUnifiedSubscription(updated, history) : null,
    },
  };
}

/** `POST /orgs/:orgId/billing/reactivate` — clears `cancel_at_period_end` before period ends. */
export async function reactivateSubscription(
  env: Env,
  requestId: string,
  input: {
    orgId: string;
    actorUserId: string;
    callerIdempotencyKey?: string;
    requireBillingEnabled?: boolean;
    fetcher?: typeof fetch;
  },
): Promise<ServiceOutcome> {
  const e = env as BillingEnv;
  const stableKey = requireBillingIdempotencyKey(requestId, input.callerIdempotencyKey);
  if (!stableKey.ok) return stableKey.outcome;
  if (input.requireBillingEnabled !== false && !isUltraFlagEnabled(e, "BILLING_ENABLED")) {
    return {
      status: 503,
      body: billingErrorBody(requestId, "BILLING_DISABLED", "Billing is not enabled."),
    };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const sub = await getPrimarySubscriptionRow(env.DB, input.orgId, now);
  if (!sub) {
    return {
      status: 404,
      body: billingErrorBody(requestId, "NO_SUBSCRIPTION", "No subscription found."),
    };
  }
  const status = normalizeUnifiedStatus(sub);
  const periodEndMs = sub.current_period_end ? Date.parse(sub.current_period_end) : Number.NaN;
  if (
    sub.cancel_at_period_end !== 1 ||
    !Number.isFinite(periodEndMs) ||
    periodEndMs <= now.getTime() ||
    status === "canceled" ||
    status === "refunded" ||
    status === "free"
  ) {
    return {
      status: 409,
      body: billingErrorBody(
        requestId,
        "CANNOT_REACTIVATE",
        "Subscription can only be reactivated while scheduled to cancel before period end.",
      ),
    };
  }

  if (isRealUpstreamDodoSubId(sub.dodo_subscription_id)) {
    const idempotencyKey = stableKey.key;
    const dodoRes = await dodoRequest(e, {
      method: "PATCH",
      path: `/subscriptions/${encodeURIComponent(sub.dodo_subscription_id)}`,
      idempotencyKey,
      fetcher: input.fetcher,
      body: { cancel_at_next_billing_date: false },
    });
    if (!dodoRes.ok) {
      return {
        status: dodoRes.unconfigured ? 503 : 502,
        body: billingErrorBody(
          requestId,
          dodoRes.unconfigured ? "BILLING_PROVIDER_UNCONFIGURED" : "DODO_REACTIVATE_FAILED",
          dodoRes.unconfigured
            ? "Billing provider is not configured."
            : "Subscription reactivation failed.",
        ),
      };
    }
  }

  await env.DB.prepare(
    `UPDATE billing_subscriptions
     SET cancel_at_period_end = 0, pending_plan_change_json = NULL, updated_at = ?
     WHERE dodo_subscription_id = ? AND org_id = ?`,
  )
    .bind(nowIso, sub.dodo_subscription_id, input.orgId)
    .run();
  notifyBillingStateMutated(env.DB, input.orgId);

  await recordSensitiveAuditIfEnabled(env, {
    orgId: input.orgId,
    actorType: "human",
    actorId: input.actorUserId,
    category: "billing.event",
    action: "billing.reactivated",
    targetType: "subscription",
    targetId: sub.dodo_subscription_id,
    metadata: {},
  });

  const [updated, history] = await Promise.all([
    getSubscriptionByDodoId(env.DB, sub.dodo_subscription_id),
    getOrgBillingHistory(env.DB, input.orgId),
  ]);
  return {
    status: 200,
    body: {
      ok: true,
      cancel_at_period_end: false,
      status: updated ? normalizeUnifiedStatus(updated) : status,
      subscription: updated ? serializeUnifiedSubscription(updated, history) : null,
    },
  };
}

/** Immediately cancels a Dodo subscription via `PATCH /subscriptions/{id}` `{ status: "cancelled" }`. */
export async function cancelDodoSubscriptionImmediate(
  env:
    | Pick<BillingEnv, "ENV" | "DODO_API_BASE" | "DODO_PAYMENTS_API_BASE" | "DODO_PAYMENTS_API_KEY">
    | undefined,
  orgId: string,
  dodoSubId: string,
  idempotencyKey?: string,
  fetcher?: typeof fetch,
): Promise<{ ok: boolean; status: number; unconfigured?: boolean }> {
  if (!isRealUpstreamDodoSubId(dodoSubId)) {
    return { ok: true, status: 200 };
  }
  const res = await dodoRequest(env, {
    method: "PATCH",
    path: `/subscriptions/${encodeURIComponent(dodoSubId)}`,
    idempotencyKey: idempotencyKey ?? `cancel-immediate:${orgId}:${dodoSubId}`,
    parseJson: false,
    fetcher,
    body: { status: "cancelled" },
  });
  if (res.ok || res.status === 404) {
    return { ok: true, status: res.status };
  }
  return { ok: false, status: res.status, unconfigured: res.unconfigured };
}

/**
 * Retries a pending Dodo subscription cancellation (for `DOMAIN_EVENTS` `v12_dodo_cancel_retry`
 * consumer and cron sweeps in T021). Clears `dodo_cancel_pending` on success.
 */
export async function cancelDodoSubscriptionForRetry(
  env: BillingEnv,
  orgId: string,
  dodoSubId: string,
  fetcher?: typeof fetch,
): Promise<{ ok: boolean; org_id: string; dodo_subscription_id: string; status: number }> {
  const res = await cancelDodoSubscriptionImmediate(
    env,
    orgId,
    dodoSubId,
    `retry-cancel:${orgId}:${dodoSubId}`,
    fetcher,
  );
  if (!res.ok) {
    return { ok: false, org_id: orgId, dodo_subscription_id: dodoSubId, status: res.status };
  }
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE billing_subscriptions
     SET dodo_cancel_pending = 0,
         entitlement_status = 'revoked',
         status = CASE WHEN status IN ('refunded', 'disputed') THEN status ELSE 'canceled' END,
         provider_status = CASE WHEN status = 'refunded' THEN 'refunded' ELSE 'cancelled' END,
         cancel_at_period_end = 0,
         grace_until = NULL,
         updated_at = ?
     WHERE org_id = ? AND dodo_subscription_id = ?`,
  )
    .bind(nowIso, orgId, dodoSubId)
    .run();
  notifyBillingStateMutated(env.DB, orgId);
  return { ok: true, org_id: orgId, dodo_subscription_id: dodoSubId, status: res.status };
}

/**
 * `POST /orgs/:orgId/billing/refund` (owner only).
 * - Checks `now - first_paid_at <= 14d` and `refund_status === 'none'`.
 * - Finds the first paid invoice with non-null `dodo_payment_id` (or requested `invoice_id`).
 * - Sends `Idempotency-Key: refund:${orgId}:${paymentId}` to `POST /refunds`.
 * - Persists `refund_status = 'succeeded'`, `status = 'refunded'`, `entitlement_status = 'revoked'`
 *   in D1 immediately BEFORE cancelling the Dodo subscription.
 * - If the subsequent Dodo cancel fails, sets `dodo_cancel_pending = 1` and enqueues
 *   `{ kind: "v12_dodo_cancel_retry", org_id, dodo_subscription_id }`.
 */
export async function refundSubscription(
  env: Env,
  requestId: string,
  input: {
    orgId: string;
    actorUserId: string;
    invoiceId?: string;
    reason?: string;
    callerIdempotencyKey?: string;
    requireBillingEnabled?: boolean;
    fetcher?: typeof fetch;
  },
): Promise<ServiceOutcome> {
  const e = env as BillingEnv;
  const stableKey = requireBillingIdempotencyKey(requestId, input.callerIdempotencyKey);
  if (!stableKey.ok) return stableKey.outcome;
  if (input.requireBillingEnabled !== false && !isUltraFlagEnabled(e, "BILLING_ENABLED")) {
    return {
      status: 503,
      body: billingErrorBody(requestId, "BILLING_DISABLED", "Billing is not enabled."),
    };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const [sub, history] = await Promise.all([
    getPrimarySubscriptionRow(env.DB, input.orgId, now),
    getOrgBillingHistory(env.DB, input.orgId),
  ]);
  if (!sub) {
    return {
      status: 404,
      body: billingErrorBody(requestId, "NO_REFUNDABLE_INVOICE", "No subscription found."),
    };
  }

  const subStatus = normalizeUnifiedStatus(sub);
  const subRefundStatus = (sub.refund_status || "none").toLowerCase();
  const subDisputeStatus = (sub.dispute_status || "none").toLowerCase();
  if (subStatus === "disputed" || subDisputeStatus === "opened" || subDisputeStatus === "lost") {
    return {
      status: 409,
      body: billingErrorBody(
        requestId,
        "DISPUTE_ACTIVE",
        "Refund cannot be initiated while a dispute is open or lost.",
      ),
    };
  }
  if (subStatus === "refunded" || subRefundStatus === "succeeded") {
    return {
      status: 409,
      body: billingErrorBody(requestId, "ALREADY_REFUNDED", "Subscription was already refunded."),
    };
  }
  if (subRefundStatus !== "none" && subRefundStatus !== "failed") {
    return {
      status: 409,
      body: billingErrorBody(
        requestId,
        "REFUND_IN_PROGRESS",
        `Refund cannot be initiated while refund_status is '${subRefundStatus}'.`,
      ),
    };
  }
  if (history.hasPriorRefund) {
    return {
      status: 409,
      body: billingErrorBody(
        requestId,
        "REFUND_WINDOW_EXPIRED",
        "The 14-day 100% refund guarantee applies only once per workspace.",
      ),
    };
  }

  const firstPaidAt = history.firstPaidAt ?? sub.first_paid_at;
  if (!firstPaidAt || !Number.isFinite(Date.parse(firstPaidAt))) {
    return {
      status: 404,
      body: billingErrorBody(
        requestId,
        "NO_REFUNDABLE_INVOICE",
        "No paid invoice eligible for refund.",
      ),
    };
  }
  if (now.getTime() - Date.parse(firstPaidAt) > REFUND_WINDOW_DAYS * DAY_MS) {
    return {
      status: 409,
      body: billingErrorBody(
        requestId,
        "REFUND_WINDOW_EXPIRED",
        "The 14-day 100% refund window has expired.",
      ),
    };
  }

  let targetInvoice: BillingInvoiceRow | null;
  if (input.invoiceId) {
    targetInvoice = await env.DB.prepare(
      `SELECT * FROM w7_billing_invoices WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(input.invoiceId, input.orgId)
      .first<BillingInvoiceRow>();
    if (!targetInvoice) {
      return {
        status: 404,
        body: billingErrorBody(
          requestId,
          "NO_REFUNDABLE_INVOICE",
          "No paid invoice eligible for refund.",
        ),
      };
    }
    const invDisputeStatus = (targetInvoice.dispute_status || "none").toLowerCase();
    if (
      targetInvoice.status === "disputed" ||
      invDisputeStatus === "opened" ||
      invDisputeStatus === "lost"
    ) {
      return {
        status: 409,
        body: billingErrorBody(
          requestId,
          "DISPUTE_ACTIVE",
          "Refund cannot be initiated while a dispute is open or lost.",
        ),
      };
    }
    const invRefundStatus = (targetInvoice.refund_status || "none").toLowerCase();
    if (
      invRefundStatus !== "none" &&
      invRefundStatus !== "failed" &&
      invRefundStatus !== "succeeded"
    ) {
      return {
        status: 409,
        body: billingErrorBody(
          requestId,
          "REFUND_IN_PROGRESS",
          `Refund cannot be initiated while invoice refund_status is '${invRefundStatus}'.`,
        ),
      };
    }
    if (
      targetInvoice.status === "refunded" ||
      invRefundStatus === "succeeded" ||
      Number(targetInvoice.refunded_cents) >=
        Number(targetInvoice.total_cents ?? targetInvoice.amount_cents)
    ) {
      return {
        status: 409,
        body: billingErrorBody(requestId, "ALREADY_REFUNDED", "Invoice has already been refunded."),
      };
    }
    if (targetInvoice.status !== "paid") {
      return {
        status: 404,
        body: billingErrorBody(
          requestId,
          "NO_REFUNDABLE_INVOICE",
          "No paid invoice eligible for refund.",
        ),
      };
    }
    if (!targetInvoice.dodo_payment_id) {
      return {
        status: 409,
        body: billingErrorBody(
          requestId,
          "MISSING_PROVIDER_PAYMENT_ID",
          "Invoice cannot be refunded automatically because upstream payment ID is missing.",
        ),
      };
    }
  } else {
    const disputedInv = await env.DB.prepare(
      `SELECT id FROM w7_billing_invoices
       WHERE org_id = ? AND (status = 'disputed' OR dispute_status IN ('opened', 'lost'))
       LIMIT 1`,
    )
      .bind(input.orgId)
      .first<{ id: string }>();
    if (disputedInv) {
      return {
        status: 409,
        body: billingErrorBody(
          requestId,
          "DISPUTE_ACTIVE",
          "Refund cannot be initiated while a dispute is open or lost.",
        ),
      };
    }
    targetInvoice = await env.DB.prepare(
      `SELECT * FROM w7_billing_invoices
       WHERE org_id = ? AND status = 'paid' AND dodo_payment_id IS NOT NULL
         AND refund_status IN ('none', 'failed')
         AND dispute_status NOT IN ('opened', 'lost')
         AND COALESCE(total_cents, amount_cents) > refunded_cents
       ORDER BY created_at ASC
       LIMIT 1`,
    )
      .bind(input.orgId)
      .first<BillingInvoiceRow>();
    if (!targetInvoice) {
      const paidWithoutPaymentId = await env.DB.prepare(
        `SELECT id FROM w7_billing_invoices
         WHERE org_id = ? AND status = 'paid' AND dodo_payment_id IS NULL
           AND COALESCE(total_cents, amount_cents) > refunded_cents
         LIMIT 1`,
      )
        .bind(input.orgId)
        .first<{ id: string }>();
      if (paidWithoutPaymentId) {
        return {
          status: 409,
          body: billingErrorBody(
            requestId,
            "MISSING_PROVIDER_PAYMENT_ID",
            "Invoice cannot be refunded automatically because upstream payment ID is missing.",
          ),
        };
      }
      return {
        status: 404,
        body: billingErrorBody(
          requestId,
          "NO_REFUNDABLE_INVOICE",
          "No paid invoice eligible for refund.",
        ),
      };
    }
  }

  if (!requireDodoConfig(e)) {
    return {
      status: 503,
      body: billingErrorBody(
        requestId,
        "BILLING_PROVIDER_UNCONFIGURED",
        "Refund provider is not configured.",
      ),
    };
  }

  const paymentId = targetInvoice.dodo_payment_id!;
  const invoiceTotal = Number(targetInvoice.total_cents ?? targetInvoice.amount_cents);
  const refundAmountCents = Math.max(0, invoiceTotal - Number(targetInvoice.refunded_cents ?? 0));
  if (refundAmountCents <= 0) {
    return {
      status: 409,
      body: billingErrorBody(requestId, "ALREADY_REFUNDED", "Invoice has already been refunded."),
    };
  }

  const previousInvoiceRefundStatus = (targetInvoice.refund_status || "none").toLowerCase();
  const claimed = await env.DB.prepare(
    `UPDATE w7_billing_invoices
     SET refund_status = 'pending', updated_at = ?
     WHERE id = ? AND org_id = ? AND status = 'paid'
       AND refund_status IN ('none', 'failed')
       AND dispute_status NOT IN ('opened', 'lost')
       AND COALESCE(total_cents, amount_cents) > refunded_cents`,
  )
    .bind(nowIso, targetInvoice.id, input.orgId)
    .run();
  if ((claimed.meta.changes ?? 0) !== 1) {
    return {
      status: 409,
      body: billingErrorBody(requestId, "ALREADY_REFUNDED", "Invoice refund is already processed."),
    };
  }

  const refundIdempotencyKey = stableKey.key;
  const dodoRefund = await dodoRequest(e, {
    method: "POST",
    path: "/refunds",
    idempotencyKey: refundIdempotencyKey,
    fetcher: input.fetcher,
    body: {
      payment_id: paymentId,
      amount: refundAmountCents,
      reason: "customer_requested",
      metadata: {
        org_id: input.orgId,
        dodo_subscription_id: isRealUpstreamDodoSubId(sub.dodo_subscription_id)
          ? sub.dodo_subscription_id
          : "",
      },
    },
  });

  if (!dodoRefund.ok) {
    await env.DB.prepare(
      `UPDATE w7_billing_invoices
       SET refund_status = ?, updated_at = ?
       WHERE id = ? AND org_id = ? AND refund_status = 'pending'`,
    )
      .bind(
        previousInvoiceRefundStatus === "failed" ? "failed" : "none",
        new Date().toISOString(),
        targetInvoice.id,
        input.orgId,
      )
      .run()
      .catch(() => {});
    return {
      status: dodoRefund.unconfigured ? 503 : 502,
      body: billingErrorBody(
        requestId,
        dodoRefund.unconfigured ? "BILLING_PROVIDER_UNCONFIGURED" : "DODO_UPSTREAM_ERROR",
        dodoRefund.unconfigured
          ? "Refund provider is not configured."
          : `Dodo refund returned HTTP ${dodoRefund.status}.`,
      ),
    };
  }

  const settledIso = new Date().toISOString();
  const refundReason = input.reason?.trim() || "14_day_refund";

  const shouldCancelUpstream =
    isRealUpstreamDodoSubId(sub.dodo_subscription_id) &&
    (subStatus !== "canceled" || sub.cancel_at_period_end === 1);

  // Persist refunded state AND dodo_cancel_pending = 1 atomically BEFORE calling cancel on Dodo
  // so an isolate crash or cancel failure never leaves a refunded customer active or uncancelled.
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE w7_billing_invoices
       SET status = 'refunded',
           refund_status = 'succeeded',
           refunded_cents = ?,
           reason = ?,
           updated_at = ?
       WHERE id = ? AND org_id = ?`,
    ).bind(invoiceTotal, refundReason, settledIso, targetInvoice.id, input.orgId),
    env.DB.prepare(
      `UPDATE billing_subscriptions
       SET status = 'refunded',
           provider_status = 'refunded',
           entitlement_status = 'revoked',
           refund_status = 'succeeded',
           dodo_cancel_pending = ?,
           cancel_at_period_end = 0,
           grace_until = NULL,
           pending_plan_change_json = NULL,
           last_event_at = ?,
           updated_at = ?
       WHERE dodo_subscription_id = ? AND org_id = ?`,
    ).bind(
      shouldCancelUpstream ? 1 : 0,
      settledIso,
      settledIso,
      sub.dodo_subscription_id,
      input.orgId,
    ),
  ]);
  notifyBillingStateMutated(env.DB, input.orgId);

  let dodoCancelPending = shouldCancelUpstream;
  if (shouldCancelUpstream) {
    const cancelRes = await cancelDodoSubscriptionImmediate(
      e,
      input.orgId,
      sub.dodo_subscription_id,
      `refund-cancel:${input.orgId}:${sub.dodo_subscription_id}`,
      input.fetcher,
    );
    if (!cancelRes.ok) {
      dodoCancelPending = true;
      await enqueueDomainQueueMessage(env, {
        kind: "v12_dodo_cancel_retry",
        org_id: input.orgId,
        dodo_subscription_id: sub.dodo_subscription_id,
      });
      console.warn(
        JSON.stringify({
          event: "billing.refund_cancel_pending",
          request_id: requestId,
          org_id: input.orgId,
          dodo_subscription_id: sub.dodo_subscription_id,
          status: cancelRes.status,
        }),
      );
    } else {
      dodoCancelPending = false;
      await env.DB.prepare(
        `UPDATE billing_subscriptions
         SET dodo_cancel_pending = 0, updated_at = ?
         WHERE dodo_subscription_id = ? AND org_id = ? AND dodo_cancel_pending != 0`,
      )
        .bind(new Date().toISOString(), sub.dodo_subscription_id, input.orgId)
        .run();
    }
  }

  await recordSensitiveAuditIfEnabled(env, {
    orgId: input.orgId,
    actorType: "human",
    actorId: input.actorUserId,
    category: "billing.event",
    action: dodoCancelPending ? "billing.refund.cancel_pending" : "billing.refunded",
    targetType: "invoice",
    targetId: targetInvoice.id,
    metadata: {
      refunded_cents: refundAmountCents,
      currency: "USD",
      dodo_payment_id: paymentId,
      dodo_cancel_pending: dodoCancelPending,
    },
  });

  const [updatedSub, updatedInv, updatedHistory] = await Promise.all([
    getSubscriptionByDodoId(env.DB, sub.dodo_subscription_id),
    env.DB.prepare(`SELECT * FROM w7_billing_invoices WHERE id = ? LIMIT 1`)
      .bind(targetInvoice.id)
      .first<BillingInvoiceRow>(),
    getOrgBillingHistory(env.DB, input.orgId),
  ]);
  const serializedInv = updatedInv ? normalizeInvoiceForApi(updatedInv) : null;

  return {
    status: 200,
    body: {
      refunded: true,
      status: "refunded",
      refund_status: "succeeded",
      refunded_cents: refundAmountCents,
      currency: "USD",
      dodo_cancel_pending: dodoCancelPending,
      dodo_refund_id:
        typeof dodoRefund.data.refund_id === "string" ? dodoRefund.data.refund_id : null,
      subscription: updatedSub ? serializeUnifiedSubscription(updatedSub, updatedHistory) : null,
      invoice: serializedInv,
      invoices: serializedInv ? [serializedInv] : [],
    },
  };
}

/** `POST /orgs/:orgId/billing/portal` — owner, `admin`, or `billing` role. */
export async function createPortalSession(
  env: Env,
  requestId: string,
  input: {
    orgId: string;
    callerIdempotencyKey?: string;
    requireBillingEnabled?: boolean;
    fetcher?: typeof fetch;
  },
): Promise<ServiceOutcome> {
  const e = env as BillingEnv;
  const stableKey = requireBillingIdempotencyKey(requestId, input.callerIdempotencyKey);
  if (!stableKey.ok) return stableKey.outcome;
  if (input.requireBillingEnabled !== false && !isUltraFlagEnabled(e, "BILLING_ENABLED")) {
    return {
      status: 503,
      body: billingErrorBody(requestId, "BILLING_DISABLED", "Billing is not enabled."),
    };
  }

  const customerId = await getLatestOrgCustomerId(env.DB, input.orgId);
  if (!customerId || !DODO_CUSTOMER_ID_RE.test(customerId)) {
    return {
      status: 400,
      body: billingErrorBody(
        requestId,
        "NO_BILLING_CUSTOMER",
        "No billing customer account is linked to this workspace yet.",
      ),
    };
  }

  const idempotencyKey = stableKey.key;
  const dodoRes = await dodoRequest(e, {
    method: "POST",
    path: `/customers/${encodeURIComponent(customerId)}/customer-portal/session`,
    idempotencyKey,
    fetcher: input.fetcher,
  });

  if (!dodoRes.ok) {
    return {
      status: dodoRes.unconfigured ? 503 : 502,
      body: billingErrorBody(
        requestId,
        dodoRes.unconfigured ? "BILLING_PROVIDER_UNCONFIGURED" : "DODO_PORTAL_FAILED",
        dodoRes.unconfigured
          ? "Billing provider is not configured."
          : "Billing portal is unavailable.",
      ),
    };
  }

  if (!isDodoHostedUrl(dodoRes.data.link)) {
    return {
      status: 502,
      body: billingErrorBody(requestId, "DODO_PORTAL_FAILED", "Billing portal is unavailable."),
    };
  }

  return {
    status: 200,
    body: {
      url: dodoRes.data.link,
      portal_url: dodoRes.data.link,
    },
  };
}

/** `GET /orgs/:orgId/billing/invoices` — lists real `w7_billing_invoices` rows for the org. */
export async function listOrgInvoices(
  env: Env,
  requestId: string,
  orgId: string,
): Promise<ServiceOutcome> {
  void requestId;
  const res = await env.DB.prepare(
    `SELECT * FROM w7_billing_invoices WHERE org_id = ? ORDER BY created_at DESC LIMIT 100`,
  )
    .bind(orgId)
    .all<BillingInvoiceRow>();
  return {
    status: 200,
    body: {
      invoices: (res.results ?? []).map(normalizeInvoiceForApi),
    },
  };
}

export { TEAM_MAX_SEATS, TEAM_MIN_SEATS };
