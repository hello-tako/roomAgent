import { assertSafeDodoRedirectUrl } from "./billing";
import { ApiError, makeIdempotencyKey, requestJson } from "./kumiro";

export type UsageMetricKey =
  | "agent_messages"
  | "tasks_completed"
  | "runner_minutes"
  | "storage_bytes"
  | "packs_installed"
  | "integrations_active";

export const USAGE_METRIC_KEYS: readonly UsageMetricKey[] = [
  "agent_messages",
  "tasks_completed",
  "runner_minutes",
  "storage_bytes",
  "packs_installed",
  "integrations_active",
];

export type OverageBilledStatus = "disabled_off" | "recorded_preview" | "invoiced";

export interface UsageMeterSnapshot {
  period_ym: string;
  meters: Record<UsageMetricKey, number>;
  quotas: Partial<Record<UsageMetricKey, number | null>>;
  overage_status: OverageBilledStatus;
  overage_enabled: boolean;
}

export type BillingV2PlanCode = "free" | "pro" | "team" | "business" | "enterprise";
export type BillingV2Interval = "monthly" | "yearly";
export type BillingV2Status =
  "free" | "trialing" | "active" | "past_due" | "dunning" | "cancelled" | "refunded";

export interface BillingV2Subscription {
  org_id: string;
  dodo_subscription_id?: string | null;
  plan_code: BillingV2PlanCode;
  billing_interval: BillingV2Interval;
  seat_quantity: number;
  status: BillingV2Status;
  trial_started_at?: string | null;
  trial_ends_at?: string | null;
  paid_started_at?: string | null;
  refundable_until?: string | null;
  current_period_start?: string | null;
  current_period_end?: string | null;
  dunning_attempt: number;
  next_retry_at?: string | null;
  cancel_at_period_end: boolean;
  updated_at?: string | null;
}

export interface BillingV2Invoice {
  id: string;
  org_id: string;
  dodo_invoice_id: string;
  plan_code: string;
  billing_interval: BillingV2Interval;
  seat_quantity: number;
  amount_cents: number;
  currency: string;
  status: "trialing" | "paid" | "payment_failed" | "dunning" | "refunded" | "cancelled";
  reason: string;
  refunded_cents: number;
  created_at: string;
  updated_at?: string;
}

export interface BillingV2ExtendedPlan {
  code: string;
  name: string;
  monthly_usd?: number | null;
  yearly_usd?: number | null;
  price_label?: string | null;
}

export interface BillingV2Summary {
  subscription: BillingV2Subscription;
  invoices: BillingV2Invoice[];
  extended_plans: BillingV2ExtendedPlan[];
  latest_invoice?: BillingV2Invoice | null;
  checkout_url?: string | null;
  status?: string;
}

export type RbacRole = "owner" | "admin" | "member" | "guest" | "billing";
export const RBAC_ROLES: readonly RbacRole[] = ["owner", "admin", "member", "guest", "billing"];

export interface RoleBindingRecord {
  id: string;
  org_id: string;
  user_id: string;
  display_name?: string;
  role: RbacRole;
  room_scope: string[];
  granted_by: string;
  status: "active" | "suspended" | "removed" | "revoked";
  created_at: string;
  updated_at: string;
}

export interface OrgGroupRecord {
  id: string;
  org_id: string;
  name: string;
  slug: string;
  description: string;
  members: string[];
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface OwnershipTransferRecord {
  id: string;
  org_id: string;
  from_user_id: string;
  to_user_id: string;
  status: "pending" | "completed" | "cancelled" | "expired";
  expires_at: string;
  created_at: string;
  completed_at?: string | null;
}

export type SsoProtocol = "oidc" | "saml";
export interface SsoConfigRecord {
  id?: string;
  org_id: string;
  protocol: SsoProtocol;
  issuer: string;
  domain_allowlist: string[];
  enabled: boolean;
  updated_at?: string;
}

export interface ScimTokenRecord {
  id: string;
  org_id: string;
  name: string;
  token_hint: string;
  status: "active" | "revoked";
  created_by: string;
  created_at: string;
  last_used_at?: string | null;
}

export type AuditExportCadence = "daily" | "weekly" | "monthly";
export type AuditExportFormat = "csv" | "jsonl";

export interface ScheduledAuditExportRecord {
  id: string;
  org_id: string;
  cadence: AuditExportCadence;
  format: AuditExportFormat;
  destination_ref: string;
  status: "active" | "paused";
  last_exported_at?: string | null;
  last_row_count: number;
  created_at: string;
}

export type DataResidencyRegion = "auto" | "apac" | "eu" | "us_east" | "us_west";
export const DATA_RESIDENCY_REGIONS: readonly DataResidencyRegion[] = [
  "auto",
  "apac",
  "eu",
  "us_east",
  "us_west",
];

export interface DataResidencyRecord {
  org_id: string;
  region: DataResidencyRegion;
  do_location_hint: string;
  r2_prefix: string;
  updated_at?: string;
}

export interface ReferralCodeRecord {
  code: string;
  owner_org_id: string;
  owner_user_id: string;
  kind: "referral" | "affiliate";
  status: "active" | "paused";
  created_at: string;
}

export interface ReferralAttributionRecord {
  id: string;
  code: string;
  referred_org_id: string;
  stage: "signed_up" | "activated" | "paid";
  reward_note: string;
  payout_status: "recorded_only";
  created_at: string;
  updated_at: string;
}

export function isW7FeatureDisabledError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.code === "FEATURE_DISABLED";
}

function orgPath(orgId: string, suffix: string): string {
  return `/orgs/${encodeURIComponent(orgId)}${suffix}`;
}

function asNumber(val: unknown, fallback = 0): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === "string");
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === "string")
        : [];
    } catch {
      return [];
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// 1. Usage Metering & Billing V2
// ---------------------------------------------------------------------------

export async function getUsageMeters(orgId: string): Promise<UsageMeterSnapshot> {
  const res = await requestJson<Record<string, unknown>>(orgPath(orgId, "/metering"));
  const rawMeters =
    typeof res.usage === "object" && res.usage !== null
      ? (res.usage as Record<string, unknown>)
      : typeof res.meters === "object" && res.meters !== null
        ? (res.meters as Record<string, unknown>)
        : res;
  const rawQuotas =
    typeof res.quotas === "object" && res.quotas !== null
      ? (res.quotas as Record<string, unknown>)
      : {};
  const rawOverage =
    typeof res.overage === "object" && res.overage !== null
      ? (res.overage as Record<string, unknown>)
      : {};
  const meters: Record<UsageMetricKey, number> = {
    agent_messages: asNumber(rawMeters.agent_messages),
    tasks_completed: asNumber(rawMeters.tasks_completed),
    runner_minutes: asNumber(rawMeters.runner_minutes),
    storage_bytes: asNumber(rawMeters.storage_bytes),
    packs_installed: asNumber(rawMeters.packs_installed),
    integrations_active: asNumber(rawMeters.integrations_active),
  };
  const quotas: Partial<Record<UsageMetricKey, number | null>> = {};
  for (const key of USAGE_METRIC_KEYS) {
    const q = rawQuotas[key];
    if (typeof q === "number" && Number.isFinite(q)) quotas[key] = q;
    else if (q === null) quotas[key] = null;
  }
  const rawBilled = rawOverage.billed_status ?? res.overage_status;
  const overageStatus: OverageBilledStatus =
    rawBilled === "recorded_preview" || rawBilled === "invoiced" ? rawBilled : "disabled_off";
  return {
    period_ym: typeof res.period_ym === "string" ? res.period_ym : "",
    meters,
    quotas,
    overage_status: overageStatus,
    overage_enabled: Boolean(rawOverage.overage_enabled ?? res.overage_enabled),
  };
}

function normalizeV2PlanCode(raw: unknown): BillingV2PlanCode {
  if (typeof raw !== "string") return "free";
  const value = raw.trim().toLowerCase();
  if (value === "business" || value.startsWith("business_")) return "business";
  if (value === "enterprise" || value.startsWith("enterprise_")) return "enterprise";
  if (value === "team" || value.startsWith("team_")) return "team";
  if (value === "pro" || value.startsWith("pro_")) return "pro";
  return "free";
}

function normalizeV2Status(raw: unknown): BillingV2Status {
  if (raw === "canceled") return "cancelled";
  if (
    raw === "trialing" ||
    raw === "active" ||
    raw === "past_due" ||
    raw === "dunning" ||
    raw === "cancelled" ||
    raw === "refunded"
  ) {
    return raw;
  }
  return "free";
}

function normalizeSubscription(
  orgId: string,
  raw: Record<string, unknown> | undefined,
): BillingV2Subscription {
  const r = raw ?? {};
  const intervalRaw = r.billing_interval ?? r.interval;
  const planRaw = r.plan_tier ?? r.tier ?? r.plan_code ?? r.code;
  const seatsRaw = r.seat_quantity ?? r.seats;
  return {
    org_id: typeof r.org_id === "string" ? r.org_id : orgId,
    dodo_subscription_id:
      typeof r.dodo_subscription_id === "string" ? r.dodo_subscription_id : null,
    plan_code: normalizeV2PlanCode(planRaw),
    billing_interval: intervalRaw === "yearly" || intervalRaw === "year" ? "yearly" : "monthly",
    seat_quantity: Math.max(1, asNumber(seatsRaw, 1)),
    status: normalizeV2Status(r.status),
    trial_started_at: typeof r.trial_started_at === "string" ? r.trial_started_at : null,
    trial_ends_at: typeof r.trial_ends_at === "string" ? r.trial_ends_at : null,
    paid_started_at:
      typeof r.paid_started_at === "string"
        ? r.paid_started_at
        : typeof r.first_paid_at === "string"
          ? r.first_paid_at
          : null,
    refundable_until: typeof r.refundable_until === "string" ? r.refundable_until : null,
    current_period_start:
      typeof r.current_period_start === "string" ? r.current_period_start : null,
    current_period_end: typeof r.current_period_end === "string" ? r.current_period_end : null,
    dunning_attempt: asNumber(r.dunning_attempt, 0),
    next_retry_at: typeof r.next_retry_at === "string" ? r.next_retry_at : null,
    cancel_at_period_end: Boolean(r.cancel_at_period_end),
    updated_at: typeof r.updated_at === "string" ? r.updated_at : null,
  };
}

function formatUsdFromCents(cents: number): string {
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

function extractExtendedPlans(res: Record<string, unknown>): BillingV2ExtendedPlan[] {
  if (Array.isArray(res.extended_plans)) {
    return res.extended_plans as BillingV2ExtendedPlan[];
  }
  if (Array.isArray(res.available_plans)) {
    return (res.available_plans as Array<Record<string, unknown>>)
      .map((p) => ({
        raw: p,
        code:
          typeof p.plan_code === "string" ? p.plan_code : typeof p.code === "string" ? p.code : "",
      }))
      .filter(({ code }) => code === "business" || code === "enterprise")
      .map(({ raw: p, code }) => {
        const monthlyCents =
          typeof p.monthly_cents === "number" && Number.isFinite(p.monthly_cents)
            ? p.monthly_cents
            : null;
        const yearlyCents =
          typeof p.yearly_cents === "number" && Number.isFinite(p.yearly_cents)
            ? p.yearly_cents
            : null;
        const monthlyUsd = monthlyCents !== null ? Number((monthlyCents / 100).toFixed(2)) : null;
        const yearlyUsd = yearlyCents !== null ? Number((yearlyCents / 100).toFixed(2)) : null;
        return {
          code,
          name:
            typeof p.name === "string" ? p.name : code === "business" ? "Business" : "Enterprise",
          monthly_usd: monthlyUsd,
          yearly_usd: yearlyUsd,
          price_label:
            typeof p.price_label === "string"
              ? p.price_label
              : monthlyCents !== null && monthlyCents > 0
                ? `$${formatUsdFromCents(monthlyCents)}/seat/mo`
                : yearlyCents !== null && yearlyCents > 0
                  ? `$${formatUsdFromCents(yearlyCents)}/seat/yr`
                  : "Custom",
        };
      });
  }
  return [];
}

export async function getBillingV2Summary(orgId: string): Promise<BillingV2Summary> {
  const res = await requestJson<Record<string, unknown>>(orgPath(orgId, "/billing"));
  const subRaw =
    res.subscription && typeof res.subscription === "object"
      ? (res.subscription as Record<string, unknown>)
      : res.plan && typeof res.plan === "object"
        ? (res.plan as Record<string, unknown>)
        : undefined;
  let invoices: BillingV2Invoice[] = Array.isArray(res.invoices)
    ? (res.invoices as BillingV2Invoice[])
    : [];
  if (!Array.isArray(res.invoices)) {
    const invSummary =
      res.invoices_summary && typeof res.invoices_summary === "object"
        ? (res.invoices_summary as Record<string, unknown>)
        : null;
    if (asNumber(invSummary?.count, 0) > 0) {
      try {
        const invRes = await requestJson<{ invoices?: BillingV2Invoice[] }>(
          orgPath(orgId, "/billing/invoices"),
        );
        if (Array.isArray(invRes.invoices)) invoices = invRes.invoices;
      } catch {
        invoices = [];
      }
    }
  }
  return {
    subscription: normalizeSubscription(orgId, subRaw),
    invoices,
    extended_plans: extractExtendedPlans(res),
  };
}

export async function startBillingV2Trial(
  orgId: string,
  input: {
    plan_code: BillingV2PlanCode;
    billing_interval: BillingV2Interval;
    seat_quantity: number;
  },
): Promise<BillingV2Summary> {
  const planCode = input.plan_code === "free" ? "pro" : input.plan_code;
  const seatQuantity = planCode === "pro" ? 1 : Math.max(1, input.seat_quantity);
  const res = await requestJson<{
    status?: string;
    checkout_url?: string | null;
    subscription?: Record<string, unknown>;
    invoices?: BillingV2Invoice[];
    invoice?: BillingV2Invoice | null;
    extended_plans?: BillingV2ExtendedPlan[];
  }>(orgPath(orgId, "/billing/checkout"), {
    method: "POST",
    body: {
      plan_code: planCode,
      interval: input.billing_interval,
      seats: seatQuantity,
    },
    idempotencyKey: makeIdempotencyKey("w7trial"),
    idempotencyHeader: "idempotency-key",
  });
  const rawCheckoutUrl = typeof res.checkout_url === "string" ? res.checkout_url.trim() : "";
  const checkoutUrl = rawCheckoutUrl ? assertSafeDodoRedirectUrl(rawCheckoutUrl) : null;
  return {
    subscription: normalizeSubscription(orgId, res.subscription),
    invoices: Array.isArray(res.invoices) ? res.invoices : res.invoice ? [res.invoice] : [],
    extended_plans: Array.isArray(res.extended_plans) ? res.extended_plans : [],
    latest_invoice: res.invoice ?? null,
    checkout_url: checkoutUrl,
    status: typeof res.status === "string" ? res.status : undefined,
  };
}

export async function changeBillingV2Plan(
  orgId: string,
  input: {
    plan_code: BillingV2PlanCode;
    billing_interval: BillingV2Interval;
    seat_quantity: number;
    action?: "activate" | "change_plan";
  },
): Promise<BillingV2Summary> {
  const seatQuantity =
    input.plan_code === "free" || input.plan_code === "pro" ? 1 : Math.max(1, input.seat_quantity);
  const res = await requestJson<{
    status?: string;
    subscription?: Record<string, unknown>;
    invoices?: BillingV2Invoice[];
    invoice?: BillingV2Invoice | null;
    extended_plans?: BillingV2ExtendedPlan[];
  }>(orgPath(orgId, "/billing/change-plan"), {
    method: "POST",
    body: {
      plan_code: input.plan_code,
      interval: input.billing_interval,
      seats: seatQuantity,
      action: input.action ?? "change_plan",
    },
    idempotencyKey: makeIdempotencyKey("w7plan"),
    idempotencyHeader: "idempotency-key",
  });
  return {
    subscription: normalizeSubscription(orgId, res.subscription),
    invoices: Array.isArray(res.invoices) ? res.invoices : res.invoice ? [res.invoice] : [],
    extended_plans: Array.isArray(res.extended_plans) ? res.extended_plans : [],
    latest_invoice: res.invoice ?? null,
    status: typeof res.status === "string" ? res.status : undefined,
  };
}

export async function cancelBillingV2(
  orgId: string,
  cancelAtPeriodEnd = true,
): Promise<BillingV2Subscription> {
  const res = await requestJson<{ subscription?: Record<string, unknown> }>(
    orgPath(orgId, "/billing/cancel"),
    {
      method: "POST",
      body: { cancel_at_period_end: cancelAtPeriodEnd },
      idempotencyKey: makeIdempotencyKey("w7cancel"),
      idempotencyHeader: "idempotency-key",
    },
  );
  return normalizeSubscription(orgId, res.subscription);
}

export async function refundBillingV2(
  orgId: string,
  input: { reason?: string; invoice_id?: string } = {},
): Promise<{ subscription: BillingV2Subscription; invoice?: BillingV2Invoice | null }> {
  const res = await requestJson<{
    subscription?: Record<string, unknown>;
    invoice?: BillingV2Invoice | null;
  }>(orgPath(orgId, "/billing/refund"), {
    method: "POST",
    body: input,
    idempotencyKey: makeIdempotencyKey("w7refund"),
    idempotencyHeader: "idempotency-key",
  });
  return {
    subscription: normalizeSubscription(orgId, res.subscription),
    invoice: res.invoice ?? null,
  };
}

// ---------------------------------------------------------------------------
// 2. Team & RBAC V2
// ---------------------------------------------------------------------------

function normalizeGroup(orgId: string, r: Record<string, unknown>): OrgGroupRecord {
  const rawMembers = Array.isArray(r.member_user_ids)
    ? r.member_user_ids
    : Array.isArray(r.members)
      ? (r.members as unknown[]).map((m) =>
          typeof m === "string"
            ? m
            : typeof m === "object" && m !== null && "user_id" in m
              ? String((m as { user_id: unknown }).user_id)
              : "",
        )
      : [];
  return {
    id: String(r.id ?? ""),
    org_id: String(r.org_id ?? orgId),
    name: String(r.name ?? ""),
    slug: String(r.slug ?? ""),
    description: String(r.description ?? ""),
    members: rawMembers.filter((m): m is string => typeof m === "string" && m.length > 0),
    created_by: String(r.created_by ?? ""),
    created_at: String(r.created_at ?? ""),
    updated_at: String(r.updated_at ?? ""),
  };
}

function normalizeBindingStatus(raw: unknown): RoleBindingRecord["status"] {
  if (raw === "suspended" || raw === "removed" || raw === "revoked") {
    return raw;
  }
  return "active";
}

export async function getTeamV2Snapshot(orgId: string): Promise<{
  bindings: RoleBindingRecord[];
  groups: OrgGroupRecord[];
  transfers: OwnershipTransferRecord[];
}> {
  const res = await requestJson<{
    members?: Array<Record<string, unknown>>;
    bindings?: Array<Record<string, unknown>>;
    groups?: Array<Record<string, unknown>>;
    pending_ownership_transfers?: OwnershipTransferRecord[];
    transfers?: OwnershipTransferRecord[];
  }>(orgPath(orgId, "/team/v2"));
  const memberRows = res.members ?? res.bindings ?? [];
  const bindings: RoleBindingRecord[] = memberRows.map((r) => ({
    id: String(r.id ?? r.user_id ?? ""),
    org_id: String(r.org_id ?? orgId),
    user_id: String(r.user_id ?? ""),
    display_name: typeof r.display_name === "string" ? r.display_name : undefined,
    role:
      r.role === "owner" ||
      r.role === "admin" ||
      r.role === "member" ||
      r.role === "guest" ||
      r.role === "billing"
        ? r.role
        : "member",
    room_scope: parseJsonStringArray(r.room_scope ?? r.room_scope_json),
    granted_by: String(r.granted_by ?? ""),
    status: normalizeBindingStatus(r.status),
    created_at: String(r.created_at ?? ""),
    updated_at: String(r.updated_at ?? ""),
  }));
  const groups = (res.groups ?? []).map((g) => normalizeGroup(orgId, g));
  const transfers = res.pending_ownership_transfers ?? res.transfers ?? [];
  return { bindings, groups, transfers };
}

export async function assignRbacRole(
  orgId: string,
  input: { user_id: string; role: RbacRole; room_scope?: string[] },
): Promise<RoleBindingRecord> {
  const res = await requestJson<Record<string, unknown>>(
    orgPath(orgId, `/team/v2/roles/${encodeURIComponent(input.user_id)}`),
    {
      method: "PUT",
      body: { role: input.role, room_scope: input.room_scope ?? [] },
      idempotencyKey: makeIdempotencyKey("w7rbac"),
    },
  );
  const r =
    typeof res.binding === "object" && res.binding !== null
      ? (res.binding as Record<string, unknown>)
      : res;
  return {
    id: String(r.id ?? input.user_id),
    org_id: String(r.org_id ?? orgId),
    user_id: String(r.user_id ?? input.user_id),
    role: input.role,
    room_scope: parseJsonStringArray(r.room_scope ?? r.room_scope_json ?? input.room_scope),
    granted_by: String(r.granted_by ?? ""),
    status: normalizeBindingStatus(r.status),
    created_at: String(r.created_at ?? ""),
    updated_at: String(r.updated_at ?? ""),
  };
}

export async function createOrgGroup(
  orgId: string,
  input: { name: string; slug?: string; description?: string },
): Promise<OrgGroupRecord> {
  const res = await requestJson<{ group: Record<string, unknown> }>(
    orgPath(orgId, "/team/v2/groups"),
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w7grp"),
    },
  );
  return normalizeGroup(orgId, res.group);
}

export async function addOrgGroupMember(
  orgId: string,
  groupId: string,
  userId: string,
): Promise<OrgGroupRecord | null> {
  const res = await requestJson<{ group?: Record<string, unknown> }>(
    orgPath(orgId, `/team/v2/groups/${encodeURIComponent(groupId)}/members`),
    {
      method: "POST",
      body: { user_id: userId },
      idempotencyKey: makeIdempotencyKey("w7grpm"),
    },
  );
  return res.group ? normalizeGroup(orgId, res.group) : null;
}

export async function removeGroupMember(
  orgId: string,
  groupId: string,
  userId: string,
): Promise<{ ok: boolean; group_id: string; user_id: string; removed: boolean }> {
  const res = await requestJson<{
    ok?: boolean;
    group_id?: string;
    user_id?: string;
    removed?: boolean;
  } | null>(
    orgPath(
      orgId,
      `/team/v2/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}`,
    ),
    {
      method: "DELETE",
      idempotencyKey: makeIdempotencyKey("w7grprm"),
    },
  );
  return {
    ok: res?.ok ?? true,
    group_id: res?.group_id ?? groupId,
    user_id: res?.user_id ?? userId,
    removed: res?.removed ?? true,
  };
}

export async function initiateOwnershipTransfer(
  orgId: string,
  toUserId: string,
): Promise<{ transfer: OwnershipTransferRecord; token?: string }> {
  const res = await requestJson<Record<string, unknown>>(
    orgPath(orgId, "/team/v2/ownership-transfer"),
    {
      method: "POST",
      body: { to_user_id: toUserId },
      idempotencyKey: makeIdempotencyKey("w7xfer"),
    },
  );
  const transfer: OwnershipTransferRecord =
    typeof res.transfer === "object" && res.transfer !== null
      ? (res.transfer as OwnershipTransferRecord)
      : {
          id: String(res.transfer_id ?? ""),
          org_id: String(res.org_id ?? orgId),
          from_user_id: String(res.from_user_id ?? ""),
          to_user_id: String(res.to_user_id ?? toUserId),
          status: "pending",
          expires_at: String(res.expires_at ?? ""),
          created_at: new Date().toISOString(),
        };
  const token =
    typeof res.transfer_token === "string"
      ? res.transfer_token
      : typeof res.token === "string"
        ? res.token
        : undefined;
  return { transfer, token };
}

export async function acceptOwnershipTransfer(
  orgId: string,
  transferToken: string,
): Promise<{ transfer_id?: string; status?: string; transfer?: OwnershipTransferRecord }> {
  return requestJson<{ transfer_id?: string; status?: string; transfer?: OwnershipTransferRecord }>(
    orgPath(orgId, "/team/v2/ownership-transfer/accept"),
    {
      method: "POST",
      body: { transfer_token: transferToken },
      idempotencyKey: makeIdempotencyKey("w7xacc"),
    },
  );
}

export async function cancelOwnershipTransfer(
  orgId: string,
  transferId: string,
): Promise<{ transfer_id?: string; status?: string; transfer?: OwnershipTransferRecord }> {
  return requestJson<{ transfer_id?: string; status?: string; transfer?: OwnershipTransferRecord }>(
    orgPath(orgId, `/team/v2/ownership-transfer/${encodeURIComponent(transferId)}/cancel`),
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("w7xcnl"),
    },
  );
}

// ---------------------------------------------------------------------------
// 3. Enterprise Suite (Flag-Gated)
// ---------------------------------------------------------------------------

export async function getSsoConfig(orgId: string): Promise<SsoConfigRecord | null> {
  const res = await requestJson<{ sso?: Record<string, unknown> | null }>(
    orgPath(orgId, "/enterprise/sso"),
  );
  if (!res.sso) return null;
  const s = res.sso;
  return {
    id: typeof s.id === "string" ? s.id : undefined,
    org_id: String(s.org_id ?? orgId),
    protocol: s.protocol === "saml" ? "saml" : "oidc",
    issuer: String(s.issuer ?? ""),
    domain_allowlist: parseJsonStringArray(s.domain_allowlist ?? s.domain_allowlist_json),
    enabled: Boolean(s.enabled),
    updated_at: typeof s.updated_at === "string" ? s.updated_at : undefined,
  };
}

export async function saveSsoConfig(
  orgId: string,
  input: {
    protocol: SsoProtocol;
    issuer: string;
    domain_allowlist: string[];
    enabled: boolean;
  },
): Promise<SsoConfigRecord> {
  const res = await requestJson<{ sso: Record<string, unknown> }>(
    orgPath(orgId, "/enterprise/sso"),
    {
      method: "PUT",
      body: input,
      idempotencyKey: makeIdempotencyKey("w7sso"),
    },
  );
  const s = res.sso;
  return {
    id: typeof s.id === "string" ? s.id : undefined,
    org_id: String(s.org_id ?? orgId),
    protocol: s.protocol === "saml" ? "saml" : "oidc",
    issuer: String(s.issuer ?? input.issuer),
    domain_allowlist: parseJsonStringArray(
      s.domain_allowlist ?? s.domain_allowlist_json ?? input.domain_allowlist,
    ),
    enabled: Boolean(s.enabled ?? input.enabled),
    updated_at: typeof s.updated_at === "string" ? s.updated_at : undefined,
  };
}

export async function listScimTokens(orgId: string): Promise<ScimTokenRecord[]> {
  const res = await requestJson<{ tokens?: ScimTokenRecord[]; items?: ScimTokenRecord[] }>(
    orgPath(orgId, "/enterprise/scim/tokens"),
  );
  return res.tokens ?? res.items ?? [];
}

export async function issueScimToken(
  orgId: string,
  name: string,
): Promise<{ token: ScimTokenRecord; plain_token: string }> {
  const res = await requestJson<{
    token: ScimTokenRecord;
    scim_token?: string;
    plain_token?: string;
  }>(orgPath(orgId, "/enterprise/scim/tokens"), {
    method: "POST",
    body: { name },
    idempotencyKey: makeIdempotencyKey("w7scim"),
  });
  return {
    token: res.token,
    plain_token: res.scim_token ?? res.plain_token ?? "",
  };
}

export async function revokeScimToken(
  orgId: string,
  tokenId: string,
): Promise<{ ok: boolean; id: string; status: "revoked" }> {
  const res = await requestJson<{ ok?: boolean; id?: string; status?: string } | null>(
    orgPath(orgId, `/enterprise/scim/tokens/${encodeURIComponent(tokenId)}`),
    {
      method: "DELETE",
      idempotencyKey: makeIdempotencyKey("w7scimrev"),
    },
  );
  return {
    ok: res?.ok ?? true,
    id: res?.id ?? tokenId,
    status: "revoked",
  };
}

export async function listAuditExports(orgId: string): Promise<ScheduledAuditExportRecord[]> {
  const res = await requestJson<{
    schedules?: ScheduledAuditExportRecord[];
    exports?: ScheduledAuditExportRecord[];
    items?: ScheduledAuditExportRecord[];
  }>(orgPath(orgId, "/enterprise/audit-exports"));
  return res.schedules ?? res.exports ?? res.items ?? [];
}

export async function createAuditExport(
  orgId: string,
  input: { cadence: AuditExportCadence; format: AuditExportFormat; destination_ref: string },
): Promise<ScheduledAuditExportRecord> {
  const res = await requestJson<{
    schedule?: ScheduledAuditExportRecord;
    export_schedule?: ScheduledAuditExportRecord;
  }>(orgPath(orgId, "/enterprise/audit-exports"), {
    method: "POST",
    body: input,
    idempotencyKey: makeIdempotencyKey("w7aud"),
  });
  return (res.schedule ?? res.export_schedule)!;
}

export async function runAuditExport(
  orgId: string,
  exportId: string,
): Promise<{ id: string; last_row_count: number; last_exported_at: string | null }> {
  const res = await requestJson<{
    export_schedule?: ScheduledAuditExportRecord;
    export_id?: string;
    row_count?: number;
    last_exported_at?: string | null;
  }>(orgPath(orgId, `/enterprise/audit-exports/${encodeURIComponent(exportId)}/run`), {
    method: "POST",
    body: {},
    idempotencyKey: makeIdempotencyKey("w7audrun"),
  });
  if (res.export_schedule) {
    return {
      id: res.export_schedule.id,
      last_row_count: res.export_schedule.last_row_count,
      last_exported_at: res.export_schedule.last_exported_at ?? null,
    };
  }
  return {
    id: res.export_id ?? exportId,
    last_row_count: typeof res.row_count === "number" ? res.row_count : 0,
    last_exported_at: res.last_exported_at ?? null,
  };
}

export async function updateAuditExport(
  orgId: string,
  exportId: string,
  input: { status: "active" | "paused"; cadence?: AuditExportCadence },
): Promise<{ id: string; status: "active" | "paused"; schedule?: ScheduledAuditExportRecord }> {
  const res = await requestJson<{
    schedule?: ScheduledAuditExportRecord;
    export_schedule?: ScheduledAuditExportRecord;
    id?: string;
    status?: string;
  } | null>(orgPath(orgId, `/enterprise/audit-exports/${encodeURIComponent(exportId)}`), {
    method: "PATCH",
    body: input,
    idempotencyKey: makeIdempotencyKey("w7audupd"),
  });
  const sched = res?.schedule ?? res?.export_schedule;
  return {
    id: sched?.id ?? res?.id ?? exportId,
    status:
      sched?.status === "paused" || res?.status === "paused"
        ? "paused"
        : sched?.status === "active" || res?.status === "active"
          ? "active"
          : input.status,
    schedule: sched,
  };
}

export async function deleteAuditExport(
  orgId: string,
  exportId: string,
): Promise<{ ok: boolean; id: string }> {
  const res = await requestJson<{ ok?: boolean; id?: string } | null>(
    orgPath(orgId, `/enterprise/audit-exports/${encodeURIComponent(exportId)}`),
    {
      method: "DELETE",
      idempotencyKey: makeIdempotencyKey("w7auddel"),
    },
  );
  return {
    ok: res?.ok ?? true,
    id: res?.id ?? exportId,
  };
}

export async function getDataResidency(orgId: string): Promise<DataResidencyRecord> {
  const res = await requestJson<Record<string, unknown>>(orgPath(orgId, "/enterprise/residency"));
  const r =
    typeof res.residency === "object" && res.residency !== null
      ? (res.residency as Record<string, unknown>)
      : res;
  const region =
    r.region === "apac" || r.region === "eu" || r.region === "us_east" || r.region === "us_west"
      ? r.region
      : "auto";
  return {
    org_id: String(r.org_id ?? orgId),
    region,
    do_location_hint: String(r.do_location_hint ?? "auto"),
    r2_prefix: String(r.r2_prefix ?? `org-${orgId}/${region}/`),
    updated_at: typeof r.updated_at === "string" ? r.updated_at : undefined,
  };
}

export async function updateDataResidency(
  orgId: string,
  region: DataResidencyRegion,
): Promise<DataResidencyRecord> {
  const res = await requestJson<Record<string, unknown>>(orgPath(orgId, "/enterprise/residency"), {
    method: "PUT",
    body: { region },
    idempotencyKey: makeIdempotencyKey("w7res"),
  });
  const r =
    typeof res.residency === "object" && res.residency !== null
      ? (res.residency as Record<string, unknown>)
      : res;
  return {
    org_id: String(r.org_id ?? orgId),
    region,
    do_location_hint: String(r.do_location_hint ?? "auto"),
    r2_prefix: String(r.r2_prefix ?? `org-${orgId}/${region}/`),
    updated_at: typeof r.updated_at === "string" ? r.updated_at : undefined,
  };
}

export async function submitEnterpriseContactSales(input: {
  org_id?: string;
  company_name: string;
  email: string;
  requested_seats: number;
  region_preference: DataResidencyRegion;
  notes: string;
}): Promise<{ lead_id: string }> {
  return requestJson<{ lead_id: string }>("/v1/enterprise/contact-sales", {
    method: "POST",
    body: input,
    idempotencyKey: makeIdempotencyKey("w7lead"),
  });
}

// ---------------------------------------------------------------------------
// 4. Referrals & Affiliates
// ---------------------------------------------------------------------------

export async function listReferrals(orgId: string): Promise<{
  codes: ReferralCodeRecord[];
  attributions: ReferralAttributionRecord[];
  referred_by?: ReferralAttributionRecord | null;
}> {
  const res = await requestJson<{
    codes?: ReferralCodeRecord[];
    attributions?: ReferralAttributionRecord[];
    referred_by?: ReferralAttributionRecord | null;
  }>(orgPath(orgId, "/referrals"));
  return {
    codes: res.codes ?? [],
    attributions: res.attributions ?? [],
    referred_by: res.referred_by ?? null,
  };
}

export async function createReferralCode(
  orgId: string,
  kind: "referral" | "affiliate",
): Promise<ReferralCodeRecord> {
  const res = await requestJson<{ code: ReferralCodeRecord }>(orgPath(orgId, "/referrals/code"), {
    method: "POST",
    body: { kind },
    idempotencyKey: makeIdempotencyKey("w7ref"),
  });
  return res.code;
}

export async function attributeReferralCode(
  orgId: string,
  code: string,
): Promise<ReferralAttributionRecord> {
  const normalized = code.trim().toUpperCase();
  const res = await requestJson<
    { attribution?: ReferralAttributionRecord } & Partial<ReferralAttributionRecord>
  >(orgPath(orgId, "/referrals/attribute"), {
    method: "POST",
    body: { code: normalized },
    idempotencyKey: makeIdempotencyKey("w7refattr"),
  });
  if (res.attribution) return res.attribution;
  return {
    id: String(res.id ?? ""),
    code: String(res.code ?? normalized),
    referred_org_id: String(res.referred_org_id ?? orgId),
    stage: res.stage === "paid" || res.stage === "activated" ? res.stage : "signed_up",
    reward_note: String(res.reward_note ?? ""),
    payout_status: "recorded_only",
    created_at: String(res.created_at ?? new Date().toISOString()),
    updated_at: String(res.updated_at ?? new Date().toISOString()),
  };
}
