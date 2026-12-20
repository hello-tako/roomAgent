import {
  PLANS,
  clampSeats,
  normalizePlanTier,
  resolveEffectiveLimits,
  type BillingInterval,
  type EffectivePlanLimits,
  type PlanTier,
} from "../../../../packages/domain/src/plans";
import { ApiError, makeIdempotencyKey, requestJson } from "./kumiro";
import { getUsageMeters, type UsageMeterSnapshot } from "./w7";

export type { BillingInterval, EffectivePlanLimits, PlanTier, UsageMeterSnapshot };

export type UnifiedSubscriptionStatus =
  | "free"
  | "pending"
  | "trialing"
  | "active"
  | "past_due"
  | "grace"
  | "canceled"
  | "refunded"
  | "disputed"
  | (string & {});

export interface PendingPlanChange {
  plan_code?: string | null;
  plan_tier?: string | null;
  billing_interval?: string | null;
  seats?: number | null;
  effective_at?: string | null;
  is_upgrade?: boolean | null;
  requested_at?: string | null;
}

export interface UnifiedSubscription {
  org_id: string;
  dodo_subscription_id: string | null;
  dodo_customer_id: string | null;
  plan_code: string;
  plan_tier: string;
  billing_interval: BillingInterval;
  seats: number;
  status: UnifiedSubscriptionStatus;
  provider_status: string | null;
  entitlement_status: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  trial_ends_at: string | null;
  trial_used_at: string | null;
  first_paid_at: string | null;
  refundable_until: string | null;
  grace_until: string | null;
  dunning_attempt: number;
  next_retry_at: string | null;
  cancel_at_period_end: boolean;
  dodo_cancel_pending: boolean;
  pending_plan_change: PendingPlanChange | null;
  refund_status: string;
  dispute_status: string;
  updated_at: string | null;
}

export interface UnifiedBillingUsage {
  tool_calls: number;
  tool_calls_limit: number;
  reset_at: string | null;
  rooms: number;
  rooms_limit: number;
  agents: number;
  agents_limit: number;
  repos: number;
  repos_limit: number | null;
  storage_bytes: number;
  storage_bytes_limit: number;
  seats_used: number;
  seats_limit: number;
  active_members: number;
  pending_invites: number;
}

export interface UnifiedInvoicesSummary {
  count: number;
  paid_count: number;
  total_paid_cents: number;
  total_refunded_cents: number;
  currency: string;
  latest_invoice_at: string | null;
}

export interface UnifiedBillingSummary {
  billing_enabled: boolean;
  billing_disabled_explicit: boolean;
  can_manage: boolean;
  is_owner: boolean;
  status: UnifiedSubscriptionStatus;
  trial_eligible: boolean;
  trial_ends_at: string | null;
  cancel_at_period_end: boolean;
  grace_until: string | null;
  portal_available: boolean;
  refund_eligible: boolean;
  plan: {
    code: string;
    tier: PlanTier;
    raw_tier: string;
    status: UnifiedSubscriptionStatus;
    interval: BillingInterval | "none";
    seats: number;
    grace_until: string | null;
    trial_ends_at: string | null;
    cancel_at_period_end: boolean;
    current_period_start: string | null;
    current_period_end: string | null;
  };
  subscription: UnifiedSubscription | null;
  entitlements: {
    tier: string;
    plan_code: string;
    seats: number;
    status: UnifiedSubscriptionStatus;
    grace_active: boolean;
    limits: EffectivePlanLimits;
  };
  usage: UnifiedBillingUsage;
  invoices_summary: UnifiedInvoicesSummary;
}

export interface UnifiedBillingInvoice {
  id: string;
  org_id: string;
  dodo_invoice_id: string | null;
  dodo_payment_id: string | null;
  plan_code: string;
  billing_interval: string;
  seat_quantity: number;
  amount_cents: number;
  subtotal_cents: number;
  tax_cents: number;
  total_cents: number;
  currency: string;
  status: string;
  reason: string | null;
  receipt_url: string | null;
  invoice_pdf_url: string | null;
  refunded_cents: number;
  refund_status: string;
  dispute_status: string;
  trial_ends_at: string | null;
  refundable_until: string | null;
  created_at: string;
  updated_at: string | null;
}

export interface PublicBillingPlanRow {
  code: string;
  tier: PlanTier;
  name: string;
  currency: string;
  interval: BillingInterval | "none";
  seat_based: boolean;
  min_seats: number;
  max_seats: number;
  trial_days: number;
  refund_days: number;
  available: boolean;
}

export interface UnifiedPublicPlansResponse {
  billing_enabled: boolean;
  pricing_public: boolean;
  plans: PublicBillingPlanRow[];
}

export interface CreateCheckoutInput {
  plan_code?: string;
  plan_tier?: Exclude<PlanTier, "free">;
  interval?: BillingInterval;
  seats?: number;
  ref_code?: string;
}

export interface CreateCheckoutResponse {
  status: string;
  checkout_url: string;
  session_id: string | null;
  trial_eligible: boolean;
  plan_tier: string | null;
  interval: BillingInterval | null;
  seats: number | null;
  amount_cents: number | null;
  currency: string;
}

export interface ChangePlanInput {
  plan_code: PlanTier | `${Exclude<PlanTier, "free">}_${BillingInterval}`;
  interval?: BillingInterval;
  seats?: number;
}

export interface ChangePlanResponse {
  status: "pending_webhook" | "cancel_scheduled" | "unchanged" | (string & {});
  dodo_subscription_id?: string | null;
  pending_plan_code?: string | null;
  pending_plan_tier?: PlanTier | null;
  pending_billing_interval?: BillingInterval | null;
  pending_seat_quantity?: number | null;
  is_upgrade?: boolean;
  cancel_at_period_end?: boolean;
  current_period_end?: string | null;
  effective_at?: string | null;
  amount_cents?: number | null;
  currency?: string;
}

export interface UpdateSeatsResponse {
  status: "requested" | "unchanged" | "updated" | (string & {});
  seats: number;
  effective_at: "immediately" | "next_billing_date" | (string & {});
}

export interface CancelSubscriptionResponse {
  ok: boolean;
  cancel_at_period_end: boolean;
  status: string;
}

export interface ReactivateSubscriptionResponse {
  ok: boolean;
  cancel_at_period_end: boolean;
  status: string;
}

export interface RefundSubscriptionResponse {
  refunded: boolean;
  status: string;
  refund_status: string;
  refunded_cents: number;
  currency: string;
  dodo_cancel_pending: boolean;
  dodo_refund_id: string | null;
}

export interface PortalSessionResponse {
  url: string;
}

const BLOCKING_PAID_STATUSES = new Set(["active", "trialing", "on_trial", "past_due", "grace"]);

function obj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseInterval(raw: unknown, code: string, tier: PlanTier): BillingInterval | "none" {
  if (raw === "yearly" || raw === "year") return "yearly";
  if (raw === "monthly" || raw === "month") return "monthly";
  if (tier === "free") return "none";
  return code.toLowerCase().includes("year") ? "yearly" : "monthly";
}

function billingPath(orgId: string, suffix = ""): string {
  return `/orgs/${encodeURIComponent(orgId)}/billing${suffix}`;
}

/**
 * Returns `true` only for `https:` URLs hosted on `dodopayments.com`, `*.dodopayments.com`,
 * or the current page's own HTTPS origin (without embedded credentials).
 */
export function isSafeDodoRedirectUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "dodopayments.com" || host.endsWith(".dodopayments.com")) {
      return true;
    }
    if (typeof window !== "undefined" && window.location) {
      const locProto = window.location.protocol;
      const locHost = (window.location.hostname ?? "").toLowerCase();
      const locPort = window.location.port ?? "";
      if (locProto === "https:" && locHost && host === locHost && parsed.port === locPort) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Validates and normalizes a Dodo checkout or billing portal redirect URL. */
export function assertSafeDodoRedirectUrl(raw: unknown): string {
  if (!isSafeDodoRedirectUrl(raw)) {
    throw new ApiError(502, "BILLING_URL_INVALID", "Billing returned an untrusted redirect URL.");
  }
  return new URL(raw.trim()).href;
}

/** Returns a normalized `https:` URL for external receipt/PDF links, or `null` when unsafe. */
export function sanitizeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** Returns `true` when the workspace currently holds a paid subscription blocking new checkout. */
export function hasBlockingPaidSubscription(summary: UnifiedBillingSummary | null): boolean {
  if (!summary) return false;
  const normalizedStatus = summary.status.trim().toLowerCase();
  return summary.plan.tier !== "free" && BLOCKING_PAID_STATUSES.has(normalizedStatus);
}

/** Formats an integer minor-unit amount (e.g. `800`, `"USD"`) for display. */
export function formatMoneyCents(cents: number, currency = "USD"): string {
  const safeCents = Number.isFinite(cents) ? cents : 0;
  const code = (currency || "USD").toUpperCase();
  const amount = safeCents / 100;
  try {
    const formatted = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
    return `${formatted} ${code}`;
  } catch {
    return `$${amount.toFixed(2)} ${code}`;
  }
}

function normalizePendingPlanChange(raw: unknown): PendingPlanChange | null {
  const r = obj(raw);
  if (!r) return null;
  return {
    plan_code: str(r.plan_code),
    plan_tier: str(r.plan_tier),
    billing_interval: str(r.billing_interval),
    seats: num(r.seats),
    effective_at: str(r.effective_at),
    is_upgrade: typeof r.is_upgrade === "boolean" ? r.is_upgrade : null,
    requested_at: str(r.requested_at),
  };
}

function normalizeSubscription(
  orgId: string,
  raw: Record<string, unknown> | null,
): UnifiedSubscription | null {
  if (!raw) return null;
  const code = str(raw.plan_code) ?? "free";
  const tier = str(raw.plan_tier) ?? normalizePlanTier(code);
  const parsedInterval = parseInterval(raw.billing_interval, code, normalizePlanTier(tier));
  const seats = Math.max(1, num(raw.seats) ?? num(raw.seat_quantity) ?? 1);
  return {
    org_id: str(raw.org_id) ?? orgId,
    dodo_subscription_id: str(raw.dodo_subscription_id),
    dodo_customer_id: str(raw.dodo_customer_id),
    plan_code: code,
    plan_tier: tier,
    billing_interval: parsedInterval === "yearly" ? "yearly" : "monthly",
    seats,
    status: str(raw.status) ?? "free",
    provider_status: str(raw.provider_status),
    entitlement_status: str(raw.entitlement_status),
    current_period_start: str(raw.current_period_start),
    current_period_end: str(raw.current_period_end),
    trial_ends_at: str(raw.trial_ends_at),
    trial_used_at: str(raw.trial_used_at),
    first_paid_at: str(raw.first_paid_at),
    refundable_until: str(raw.refundable_until),
    grace_until: str(raw.grace_until),
    dunning_attempt: num(raw.dunning_attempt) ?? 0,
    next_retry_at: str(raw.next_retry_at),
    cancel_at_period_end: raw.cancel_at_period_end === true,
    dodo_cancel_pending: raw.dodo_cancel_pending === true,
    pending_plan_change: normalizePendingPlanChange(raw.pending_plan_change),
    refund_status: str(raw.refund_status) ?? "none",
    dispute_status: str(raw.dispute_status) ?? "none",
    updated_at: str(raw.updated_at),
  };
}

export function normalizeUnifiedBillingSummary(
  orgId: string,
  res: Record<string, unknown>,
): UnifiedBillingSummary {
  const plan = obj(res.plan) ?? {};
  const subRaw = obj(res.subscription);
  const subscription = normalizeSubscription(orgId, subRaw);
  const trialObj = obj(res.trial);
  const entObj = obj(res.entitlements);
  const entLimitsRaw = obj(entObj?.limits);
  const usageObj = obj(res.usage) ?? {};
  const invSummaryObj = obj(res.invoices_summary) ?? {};

  const code = str(plan.code) ?? subscription?.plan_code ?? "free";
  const rawTier = str(plan.tier) ?? subscription?.plan_tier ?? normalizePlanTier(code);
  const tier = normalizePlanTier(rawTier);
  const status = str(res.status) ?? str(plan.status) ?? subscription?.status ?? "free";
  const interval = parseInterval(plan.interval ?? subscription?.billing_interval, code, tier);
  const rawSeats =
    num(plan.seats) ?? subscription?.seats ?? (tier === "team" ? PLANS.team.minSeats : 1);
  const seats = tier === "team" ? clampSeats("team", rawSeats) : Math.max(1, Math.floor(rawSeats));

  const canonicalLimits = resolveEffectiveLimits(tier, seats);
  const limits: EffectivePlanLimits = {
    ...canonicalLimits,
    maxActiveRooms: num(entLimitsRaw?.maxActiveRooms) ?? canonicalLimits.maxActiveRooms,
    maxActiveAgents: num(entLimitsRaw?.maxActiveAgents) ?? canonicalLimits.maxActiveAgents,
    maxToolCallsPerMonth:
      num(entLimitsRaw?.maxToolCallsPerMonth) ?? canonicalLimits.maxToolCallsPerMonth,
    maxStorageBytes: num(entLimitsRaw?.maxStorageBytes) ?? canonicalLimits.maxStorageBytes,
    maxRepos:
      entLimitsRaw && "maxRepos" in entLimitsRaw
        ? entLimitsRaw.maxRepos === null
          ? null
          : (num(entLimitsRaw.maxRepos) ?? canonicalLimits.maxRepos)
        : canonicalLimits.maxRepos,
  };

  const trialEligible =
    typeof res.trial_eligible === "boolean"
      ? res.trial_eligible
      : typeof trialObj?.eligible === "boolean"
        ? trialObj.eligible
        : false;
  const trialEndsAt =
    str(res.trial_ends_at) ??
    str(plan.trial_ends_at) ??
    str(trialObj?.trial_ends_at) ??
    subscription?.trial_ends_at ??
    null;
  const graceUntil =
    str(res.grace_until) ?? str(plan.grace_until) ?? subscription?.grace_until ?? null;
  const cancelAtPeriodEnd =
    res.cancel_at_period_end === true ||
    plan.cancel_at_period_end === true ||
    subscription?.cancel_at_period_end === true;
  const canManage = res.can_manage === true;
  const isOwner = typeof res.is_owner === "boolean" ? res.is_owner : canManage;

  return {
    billing_enabled: res.billing_enabled === true,
    billing_disabled_explicit: res.billing_enabled === false,
    can_manage: canManage,
    is_owner: isOwner,
    status,
    trial_eligible: trialEligible,
    trial_ends_at: trialEndsAt,
    cancel_at_period_end: cancelAtPeriodEnd,
    grace_until: graceUntil,
    portal_available: res.portal_available === true,
    refund_eligible: res.refund_eligible === true,
    plan: {
      code,
      tier,
      raw_tier: rawTier,
      status,
      interval,
      seats,
      grace_until: graceUntil,
      trial_ends_at: trialEndsAt,
      cancel_at_period_end: cancelAtPeriodEnd,
      current_period_start:
        str(plan.current_period_start) ?? subscription?.current_period_start ?? null,
      current_period_end: str(plan.current_period_end) ?? subscription?.current_period_end ?? null,
    },
    subscription,
    entitlements: {
      tier: str(entObj?.tier) ?? rawTier,
      plan_code: str(entObj?.plan_code) ?? code,
      seats: num(entObj?.seats) ?? seats,
      status: str(entObj?.status) ?? status,
      grace_active: entObj?.grace_active === true,
      limits,
    },
    usage: {
      tool_calls: num(usageObj.tool_calls) ?? 0,
      tool_calls_limit: num(usageObj.tool_calls_limit) ?? limits.maxToolCallsPerMonth,
      reset_at: str(usageObj.reset_at),
      rooms: num(usageObj.rooms) ?? 0,
      rooms_limit: num(usageObj.rooms_limit) ?? limits.maxActiveRooms,
      agents: num(usageObj.agents) ?? 0,
      agents_limit: num(usageObj.agents_limit) ?? limits.maxActiveAgents,
      repos: num(usageObj.repos) ?? 0,
      repos_limit:
        "repos_limit" in usageObj
          ? usageObj.repos_limit === null
            ? null
            : (num(usageObj.repos_limit) ?? limits.maxRepos)
          : limits.maxRepos,
      storage_bytes: num(usageObj.storage_bytes) ?? 0,
      storage_bytes_limit: num(usageObj.storage_bytes_limit) ?? limits.maxStorageBytes,
      seats_used: num(usageObj.seats_used) ?? 0,
      seats_limit: num(usageObj.seats_limit) ?? seats,
      active_members: num(usageObj.active_members) ?? 0,
      pending_invites: num(usageObj.pending_invites) ?? 0,
    },
    invoices_summary: {
      count: num(invSummaryObj.count) ?? 0,
      paid_count: num(invSummaryObj.paid_count) ?? 0,
      total_paid_cents: num(invSummaryObj.total_paid_cents) ?? 0,
      total_refunded_cents: num(invSummaryObj.total_refunded_cents) ?? 0,
      currency: str(invSummaryObj.currency) ?? "USD",
      latest_invoice_at: str(invSummaryObj.latest_invoice_at),
    },
  };
}

export function normalizeUnifiedInvoice(orgId: string, raw: unknown): UnifiedBillingInvoice | null {
  const r = obj(raw);
  if (!r) return null;
  const id = str(r.id) ?? str(r.dodo_invoice_id);
  if (!id) return null;
  const amountCents = num(r.amount_cents) ?? num(r.total_cents) ?? 0;
  const totalCents = num(r.total_cents) ?? amountCents;
  const taxCents = num(r.tax_cents) ?? 0;
  const subtotalCents = num(r.subtotal_cents) ?? Math.max(0, totalCents - taxCents);
  return {
    id,
    org_id: str(r.org_id) ?? orgId,
    dodo_invoice_id: str(r.dodo_invoice_id),
    dodo_payment_id: str(r.dodo_payment_id),
    plan_code: str(r.plan_code) ?? "free",
    billing_interval: str(r.billing_interval) ?? "monthly",
    seat_quantity: Math.max(1, num(r.seat_quantity) ?? 1),
    amount_cents: amountCents,
    subtotal_cents: subtotalCents,
    tax_cents: taxCents,
    total_cents: totalCents,
    currency: (str(r.currency) ?? "USD").toUpperCase(),
    status: str(r.status) ?? "pending",
    reason: str(r.reason),
    receipt_url: sanitizeHttpsUrl(r.receipt_url),
    invoice_pdf_url: sanitizeHttpsUrl(r.invoice_pdf_url),
    refunded_cents: num(r.refunded_cents) ?? 0,
    refund_status: str(r.refund_status) ?? "none",
    dispute_status: str(r.dispute_status) ?? "none",
    trial_ends_at: str(r.trial_ends_at),
    refundable_until: str(r.refundable_until),
    created_at: str(r.created_at) ?? "",
    updated_at: str(r.updated_at),
  };
}

/** `GET /billing/plans` */
export async function listUnifiedBillingPlans(): Promise<UnifiedPublicPlansResponse> {
  const res = await requestJson<Record<string, unknown>>("/billing/plans", { auth: false });
  const rawList = Array.isArray(res?.plans) ? res.plans : [];
  const plans: PublicBillingPlanRow[] = [];
  for (const item of rawList) {
    const r = obj(item);
    if (!r) continue;
    const code = str(r.code) ?? str(r.plan_code);
    if (!code) continue;
    const tier = normalizePlanTier(str(r.tier) ?? code);
    const def = PLANS[tier];
    plans.push({
      code,
      tier,
      name: str(r.name) ?? def.name,
      currency: str(r.currency) ?? def.currency,
      interval: parseInterval(r.billing_interval ?? r.interval, code, tier),
      seat_based: typeof r.seat_based === "boolean" ? r.seat_based : def.seatBased,
      min_seats: num(r.min_seats) ?? def.minSeats,
      max_seats: num(r.max_seats) ?? def.maxSeats,
      trial_days: num(r.trial_days) ?? def.trialDays,
      refund_days: num(r.refund_days) ?? def.refundDays,
      available: r.available !== false,
    });
  }
  return {
    billing_enabled: res?.billing_enabled === true,
    pricing_public: res?.pricing_public === true,
    plans,
  };
}

/** `GET /orgs/:orgId/billing` */
export async function getUnifiedBilling(orgId: string): Promise<UnifiedBillingSummary> {
  const res = await requestJson<Record<string, unknown>>(billingPath(orgId));
  return normalizeUnifiedBillingSummary(orgId, obj(res) ?? {});
}

/** `POST /orgs/:orgId/billing/checkout` */
export async function createUnifiedCheckout(
  orgId: string,
  input: CreateCheckoutInput,
): Promise<CreateCheckoutResponse> {
  const body: Record<string, unknown> = {};
  if (input.plan_code) body.plan_code = input.plan_code;
  if (input.plan_tier) body.plan_tier = input.plan_tier;
  if (input.interval) body.interval = input.interval;
  if (typeof input.seats === "number") body.seats = input.seats;
  if (input.ref_code) body.ref_code = input.ref_code;

  const res = await requestJson<Record<string, unknown>>(billingPath(orgId, "/checkout"), {
    method: "POST",
    body,
    idempotencyKey: makeIdempotencyKey("checkout"),
    idempotencyHeader: "idempotency-key",
  });
  const r = obj(res) ?? {};
  const checkoutUrl = assertSafeDodoRedirectUrl(r.checkout_url);
  return {
    status: str(r.status) ?? "created",
    checkout_url: checkoutUrl,
    session_id: str(r.session_id) ?? str(r.checkout_id),
    trial_eligible: r.trial_eligible === true,
    plan_tier: str(r.plan_tier),
    interval: r.interval === "yearly" ? "yearly" : r.interval === "monthly" ? "monthly" : null,
    seats: num(r.seats),
    amount_cents: num(r.amount_cents),
    currency: str(r.currency) ?? "USD",
  };
}

/** `POST /orgs/:orgId/billing/change-plan` */
export async function changeUnifiedPlan(
  orgId: string,
  input: ChangePlanInput,
): Promise<ChangePlanResponse> {
  const body: Record<string, unknown> = { plan_code: input.plan_code };
  if (input.interval) body.interval = input.interval;
  if (typeof input.seats === "number") body.seats = input.seats;

  const res = await requestJson<Record<string, unknown>>(billingPath(orgId, "/change-plan"), {
    method: "POST",
    body,
    idempotencyKey: makeIdempotencyKey("chplan"),
    idempotencyHeader: "idempotency-key",
  });
  const r = obj(res) ?? {};
  const pendingTierRaw = str(r.pending_plan_tier);
  return {
    status: str(r.status) ?? "pending_webhook",
    dodo_subscription_id: str(r.dodo_subscription_id),
    pending_plan_code: str(r.pending_plan_code),
    pending_plan_tier: pendingTierRaw ? normalizePlanTier(pendingTierRaw) : null,
    pending_billing_interval:
      r.pending_billing_interval === "yearly"
        ? "yearly"
        : r.pending_billing_interval === "monthly"
          ? "monthly"
          : null,
    pending_seat_quantity: num(r.pending_seat_quantity),
    is_upgrade: typeof r.is_upgrade === "boolean" ? r.is_upgrade : undefined,
    cancel_at_period_end: r.cancel_at_period_end === true,
    current_period_end: str(r.current_period_end),
    effective_at: str(r.effective_at),
    amount_cents: num(r.amount_cents),
    currency: str(r.currency) ?? "USD",
  };
}

/** `POST /orgs/:orgId/billing/seats` */
export async function updateUnifiedSeats(
  orgId: string,
  seats: number,
): Promise<UpdateSeatsResponse> {
  const clamped = clampSeats("team", seats);
  const res = await requestJson<Record<string, unknown>>(billingPath(orgId, "/seats"), {
    method: "POST",
    body: { seats: clamped },
    idempotencyKey: makeIdempotencyKey("seats"),
    idempotencyHeader: "idempotency-key",
  });
  const r = obj(res) ?? {};
  return {
    status: str(r.status) ?? "updated",
    seats: num(r.seats) ?? clamped,
    effective_at: str(r.effective_at) ?? str(r.effective) ?? "immediately",
  };
}

/** `POST /orgs/:orgId/billing/cancel` */
export async function cancelUnifiedSubscription(
  orgId: string,
  input: { cancel_at_period_end?: boolean; reason?: string } = {},
): Promise<CancelSubscriptionResponse> {
  const res = await requestJson<Record<string, unknown>>(billingPath(orgId, "/cancel"), {
    method: "POST",
    body: {
      cancel_at_period_end: input.cancel_at_period_end ?? true,
      ...(input.reason ? { reason: input.reason } : {}),
    },
    idempotencyKey: makeIdempotencyKey("cancel"),
    idempotencyHeader: "idempotency-key",
  });
  const r = obj(res) ?? {};
  return {
    ok: r.ok !== false,
    cancel_at_period_end: r.cancel_at_period_end !== false,
    status: str(r.status) ?? "active",
  };
}

/** `POST /orgs/:orgId/billing/reactivate` */
export async function reactivateUnifiedSubscription(
  orgId: string,
): Promise<ReactivateSubscriptionResponse> {
  const res = await requestJson<Record<string, unknown>>(billingPath(orgId, "/reactivate"), {
    method: "POST",
    idempotencyKey: makeIdempotencyKey("react"),
    idempotencyHeader: "idempotency-key",
  });
  const r = obj(res) ?? {};
  return {
    ok: r.ok !== false,
    cancel_at_period_end: r.cancel_at_period_end === true,
    status: str(r.status) ?? "active",
  };
}

/** `POST /orgs/:orgId/billing/refund` */
export async function refundUnifiedSubscription(
  orgId: string,
  input: { invoice_id?: string; reason?: string } = {},
): Promise<RefundSubscriptionResponse> {
  const res = await requestJson<Record<string, unknown>>(billingPath(orgId, "/refund"), {
    method: "POST",
    body: input,
    idempotencyKey: makeIdempotencyKey("refund"),
    idempotencyHeader: "idempotency-key",
  });
  const r = obj(res) ?? {};
  return {
    refunded: r.refunded !== false,
    status: str(r.status) ?? "refunded",
    refund_status: str(r.refund_status) ?? "succeeded",
    refunded_cents: num(r.refunded_cents) ?? 0,
    currency: str(r.currency) ?? "USD",
    dodo_cancel_pending: r.dodo_cancel_pending === true,
    dodo_refund_id: str(r.dodo_refund_id),
  };
}

/** `POST /orgs/:orgId/billing/portal` */
export async function createUnifiedPortalSession(orgId: string): Promise<PortalSessionResponse> {
  const res = await requestJson<Record<string, unknown>>(billingPath(orgId, "/portal"), {
    method: "POST",
    idempotencyKey: makeIdempotencyKey("portal"),
    idempotencyHeader: "idempotency-key",
  });
  const r = obj(res) ?? {};
  const url = assertSafeDodoRedirectUrl(r.url ?? r.portal_url);
  return { url };
}

/** `GET /orgs/:orgId/billing/invoices` */
export async function listUnifiedInvoices(orgId: string): Promise<UnifiedBillingInvoice[]> {
  const res = await requestJson<Record<string, unknown>>(billingPath(orgId, "/invoices"));
  const rawList = Array.isArray(res?.invoices) ? res.invoices : [];
  return rawList
    .map((item) => normalizeUnifiedInvoice(orgId, item))
    .filter((inv): inv is UnifiedBillingInvoice => inv !== null);
}

/** `GET /orgs/:orgId/metering` */
export function getUnifiedMetering(orgId: string): Promise<UsageMeterSnapshot> {
  return getUsageMeters(orgId);
}
