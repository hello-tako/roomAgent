/**
 * Single source of truth for Kumiro commercial plans, seats, limits, and feature entitlements.
 *
 * Canonical values align with `02_COMMERCIAL_AND_BILLING_SPEC.md` section 2.
 * Both API billing/entitlement code (`apps/api/src/billing-plans.ts`) and public/console web
 * surfaces (`apps/web/src/shared/constants.ts`, `PricingPage`, `HomeBelowFold`) derive from here.
 */

export const BILLING_CURRENCY = "USD" as const;
export type BillingCurrency = typeof BILLING_CURRENCY;

export const PLAN_TIERS = ["free", "pro", "team"] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];

export const BILLING_INTERVALS = ["monthly", "yearly"] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

export const PLAN_FEATURE_CODES = ["approve_merge", "room_memory", "roles", "audit_log"] as const;
export type PlanFeatureCode = (typeof PLAN_FEATURE_CODES)[number];

export interface PlanPerSeatFlags {
  readonly maxActiveRooms: boolean;
  readonly maxActiveAgents: boolean;
  readonly maxToolCallsPerMonth: boolean;
  readonly maxStorageBytes: boolean;
  readonly maxByokRunsPerMonth: boolean;
  readonly maxStarterAgentTurnsPerMonth: boolean;
  readonly emailToRoomAddresses: boolean;
}

export interface PlanFeatures {
  readonly roomMemory: boolean;
  readonly approveMerge: boolean;
  readonly auditLog: boolean;
  readonly roles: boolean;
  readonly emailToRoomAddresses: number;
  readonly packs: number | null;
  readonly integrations: number | null;
}

export interface PlanDefinition {
  readonly tier: PlanTier;
  readonly name: string;
  readonly currency: BillingCurrency;
  readonly seatBased: boolean;
  readonly monthlyPriceUsd: number;
  readonly yearlyPriceUsd: number;
  readonly trialDays: number;
  readonly refundDays: number;
  readonly minSeats: number;
  readonly maxSeats: number;
  readonly maxWorkspacesPerUser: number;
  readonly maxActiveRooms: number;
  readonly maxActiveAgents: number;
  readonly maxRepos: number | null;
  readonly historyDays: number;
  readonly maxToolCallsPerMonth: number;
  readonly maxStorageBytes: number;
  readonly maxByokRunsPerMonth: number;
  readonly maxStarterAgentTurnsPerMonth: number;
  readonly perSeat: PlanPerSeatFlags;
  readonly features: PlanFeatures;
}

export interface EffectivePlanLimits {
  readonly tier: PlanTier;
  readonly seats: number;
  readonly maxWorkspacesPerUser: number;
  readonly maxActiveRooms: number;
  readonly maxActiveAgents: number;
  readonly maxRepos: number | null;
  readonly historyDays: number;
  readonly maxToolCallsPerMonth: number;
  readonly maxStorageBytes: number;
  readonly maxByokRunsPerMonth: number;
  readonly maxStarterAgentTurnsPerMonth: number;
  readonly emailToRoomAddresses: number;
  readonly packs: number | null;
  readonly integrations: number | null;
  readonly features: Readonly<{
    roomMemory: boolean;
    approveMerge: boolean;
    auditLog: boolean;
    roles: boolean;
  }>;
}

export interface PublicPlanLimits {
  workspaces: number;
  rooms: number;
  rooms_per_seat: boolean;
  agents: number;
  agents_per_seat: boolean;
  repos: number | null;
  history_days: number;
  tool_calls: number;
  tool_calls_period: "month";
  tool_calls_per_seat: boolean;
  storage_bytes: number;
  storage_bytes_per_seat: boolean;
  byok_runs_per_month: number;
  byok_runs_per_seat: boolean;
  starter_agent_turns_per_month: number;
  starter_agent_turns_per_seat: boolean;
  email_to_room_addresses: number;
  email_to_room_addresses_per_seat: boolean;
  packs: number | null;
  integrations: number | null;
  features: PlanFeatureCode[];
}

export interface PublicPlanSummary {
  code: PlanTier;
  tier: PlanTier;
  name: string;
  currency: BillingCurrency;
  seat_based: boolean;
  min_seats: number;
  max_seats: number;
  monthly_price_cents: number;
  yearly_price_cents: number;
  monthly_price_usd: number;
  yearly_price_usd: number;
  tax_inclusive: false;
  trial_days: number;
  refund_days: number;
  limits: PublicPlanLimits;
  features: {
    room_memory: boolean;
    approve_merge: boolean;
    audit_log: boolean;
    roles: boolean;
    email_to_room_addresses: number;
    packs: number | null;
    integrations: number | null;
  };
}

const KIB = 1024;
const MIB = KIB * 1024;
const GIB = MIB * 1024;
const TIB = GIB * 1024;

const NO_PER_SEAT: PlanPerSeatFlags = Object.freeze({
  maxActiveRooms: false,
  maxActiveAgents: false,
  maxToolCallsPerMonth: false,
  maxStorageBytes: false,
  maxByokRunsPerMonth: false,
  maxStarterAgentTurnsPerMonth: false,
  emailToRoomAddresses: false,
});

const TEAM_PER_SEAT: PlanPerSeatFlags = Object.freeze({
  maxActiveRooms: true,
  maxActiveAgents: true,
  maxToolCallsPerMonth: true,
  maxStorageBytes: true,
  maxByokRunsPerMonth: true,
  maxStarterAgentTurnsPerMonth: true,
  emailToRoomAddresses: true,
});

const FREE_PLAN: PlanDefinition = Object.freeze({
  tier: "free",
  name: "Free",
  currency: BILLING_CURRENCY,
  seatBased: false,
  monthlyPriceUsd: 0,
  yearlyPriceUsd: 0,
  trialDays: 0,
  refundDays: 0,
  minSeats: 1,
  maxSeats: 1,
  maxWorkspacesPerUser: 1,
  maxActiveRooms: 3,
  maxActiveAgents: 3,
  maxRepos: 1,
  historyDays: 14,
  maxToolCallsPerMonth: 1000,
  maxStorageBytes: 100 * MIB,
  maxByokRunsPerMonth: 300,
  maxStarterAgentTurnsPerMonth: 30,
  perSeat: NO_PER_SEAT,
  features: Object.freeze({
    roomMemory: true,
    approveMerge: false,
    auditLog: false,
    roles: false,
    emailToRoomAddresses: 1,
    packs: 2,
    integrations: 2,
  }),
});

const PRO_PLAN: PlanDefinition = Object.freeze({
  tier: "pro",
  name: "Pro",
  currency: BILLING_CURRENCY,
  seatBased: false,
  monthlyPriceUsd: 8,
  yearlyPriceUsd: 80,
  trialDays: 14,
  refundDays: 14,
  minSeats: 1,
  maxSeats: 1,
  maxWorkspacesPerUser: 3,
  maxActiveRooms: 10,
  maxActiveAgents: 10,
  maxRepos: 5,
  historyDays: 90,
  maxToolCallsPerMonth: 25000,
  maxStorageBytes: 5 * GIB,
  maxByokRunsPerMonth: 5000,
  maxStarterAgentTurnsPerMonth: 100,
  perSeat: NO_PER_SEAT,
  features: Object.freeze({
    roomMemory: true,
    approveMerge: true,
    auditLog: false,
    roles: false,
    emailToRoomAddresses: 5,
    packs: 4,
    integrations: 10,
  }),
});

const TEAM_PLAN: PlanDefinition = Object.freeze({
  tier: "team",
  name: "Team",
  currency: BILLING_CURRENCY,
  seatBased: true,
  monthlyPriceUsd: 20,
  yearlyPriceUsd: 200,
  trialDays: 14,
  refundDays: 14,
  minSeats: 2,
  maxSeats: 200,
  maxWorkspacesPerUser: 10,
  maxActiveRooms: 50,
  maxActiveAgents: 25,
  maxRepos: null,
  historyDays: 365,
  maxToolCallsPerMonth: 100000,
  maxStorageBytes: 25 * GIB,
  maxByokRunsPerMonth: 25000,
  maxStarterAgentTurnsPerMonth: 200,
  perSeat: TEAM_PER_SEAT,
  features: Object.freeze({
    roomMemory: true,
    approveMerge: true,
    auditLog: true,
    roles: true,
    emailToRoomAddresses: 25,
    packs: null,
    integrations: null,
  }),
});

export const PLANS: Readonly<Record<PlanTier, PlanDefinition>> = Object.freeze({
  free: FREE_PLAN,
  pro: PRO_PLAN,
  team: TEAM_PLAN,
});

export const PLAN_LIST: readonly PlanDefinition[] = Object.freeze([
  PLANS.free,
  PLANS.pro,
  PLANS.team,
]);

/** Normalizes a tier or plan code (e.g. `pro_yearly`) into a canonical tier, failing closed to `free`. */
export function normalizePlanTier(input: unknown): PlanTier {
  if (typeof input !== "string") return "free";
  const normalized = input.trim().toLowerCase();
  if (normalized === "team" || normalized.startsWith("team_") || normalized.startsWith("team-")) {
    return "team";
  }
  if (normalized === "pro" || normalized.startsWith("pro_") || normalized.startsWith("pro-")) {
    return "pro";
  }
  return "free";
}

/** Clamps a requested seat count to the tier's `[minSeats, maxSeats]` integer range. */
export function clampSeats(tier: PlanTier, seats: number): number {
  const plan = PLANS[tier];
  if (!Number.isFinite(seats)) return plan.minSeats;
  const whole = Math.floor(seats);
  return Math.min(plan.maxSeats, Math.max(plan.minSeats, whole));
}

function scaleNullable(base: number | null, perSeat: boolean, seats: number): number | null {
  if (base === null) return null;
  return perSeat ? base * seats : base;
}

/** Resolves effective workspace limits for a tier and seat count, scaling all per-seat limits. */
export function resolveEffectiveLimits(
  tier: PlanTier,
  seats: number = PLANS[tier].minSeats,
): EffectivePlanLimits {
  const plan = PLANS[tier];
  const effectiveSeats = clampSeats(tier, seats);
  return {
    tier: plan.tier,
    seats: effectiveSeats,
    maxWorkspacesPerUser: plan.maxWorkspacesPerUser,
    maxActiveRooms: plan.perSeat.maxActiveRooms
      ? plan.maxActiveRooms * effectiveSeats
      : plan.maxActiveRooms,
    maxActiveAgents: plan.perSeat.maxActiveAgents
      ? plan.maxActiveAgents * effectiveSeats
      : plan.maxActiveAgents,
    maxRepos: scaleNullable(plan.maxRepos, false, effectiveSeats),
    historyDays: plan.historyDays,
    maxToolCallsPerMonth: plan.perSeat.maxToolCallsPerMonth
      ? plan.maxToolCallsPerMonth * effectiveSeats
      : plan.maxToolCallsPerMonth,
    maxStorageBytes: plan.perSeat.maxStorageBytes
      ? plan.maxStorageBytes * effectiveSeats
      : plan.maxStorageBytes,
    maxByokRunsPerMonth: plan.perSeat.maxByokRunsPerMonth
      ? plan.maxByokRunsPerMonth * effectiveSeats
      : plan.maxByokRunsPerMonth,
    maxStarterAgentTurnsPerMonth: plan.perSeat.maxStarterAgentTurnsPerMonth
      ? plan.maxStarterAgentTurnsPerMonth * effectiveSeats
      : plan.maxStarterAgentTurnsPerMonth,
    emailToRoomAddresses: plan.perSeat.emailToRoomAddresses
      ? plan.features.emailToRoomAddresses * effectiveSeats
      : plan.features.emailToRoomAddresses,
    packs: scaleNullable(plan.features.packs, false, effectiveSeats),
    integrations: scaleNullable(plan.features.integrations, false, effectiveSeats),
    features: {
      roomMemory: plan.features.roomMemory,
      approveMerge: plan.features.approveMerge,
      auditLog: plan.features.auditLog,
      roles: plan.features.roles,
    },
  };
}

/** Convenience alias accepting either a `PlanTier` or `PlanDefinition`. */
export function effectiveLimit(
  plan: PlanTier | PlanDefinition,
  seats?: number,
): EffectivePlanLimits {
  const tier = typeof plan === "string" ? plan : plan.tier;
  return resolveEffectiveLimits(tier, seats);
}

/** Computes total USD price in integer cents for a tier, billing interval, and clamped seat count. */
export function computePlanTotalCents(
  tier: PlanTier,
  interval: BillingInterval,
  seats: number = PLANS[tier].minSeats,
): number {
  const plan = PLANS[tier];
  const effectiveSeats = clampSeats(tier, seats);
  const unitUsd = interval === "yearly" ? plan.yearlyPriceUsd : plan.monthlyPriceUsd;
  return Math.round(unitUsd * 100) * (plan.seatBased ? effectiveSeats : 1);
}

/** Formats a USD amount cleanly (e.g. `8` -> `"$8"`, `1200` -> `"$1,200"`, `8.5` -> `"$8.50"`). */
export function formatUsd(amount: number): string {
  const sign = amount < 0 ? "-" : "";
  const abs = Math.abs(amount);
  const formatted = Number.isInteger(abs)
    ? abs.toLocaleString("en-US")
    : abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${sign}$${formatted}`;
}

function formatCompactDecimal(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, "");
}

/** Formats a binary byte count into a human-readable storage label (e.g. `"100 MB"`, `"25 GB"`). */
export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= TIB) return `${formatCompactDecimal(bytes / TIB)} TB`;
  if (bytes >= GIB) return `${formatCompactDecimal(bytes / GIB)} GB`;
  if (bytes >= MIB) return `${formatCompactDecimal(bytes / MIB)} MB`;
  if (bytes >= KIB) return `${formatCompactDecimal(bytes / KIB)} KB`;
  return `${Math.round(bytes)} B`;
}

/** Returns the ordered snake_case feature entitlement flags enabled on a plan. */
export function planFeatureCodes(tier: PlanTier): PlanFeatureCode[] {
  const { features } = PLANS[tier];
  const out: PlanFeatureCode[] = [];
  if (features.approveMerge) out.push("approve_merge");
  if (features.roomMemory) out.push("room_memory");
  if (features.roles) out.push("roles");
  if (features.auditLog) out.push("audit_log");
  return out;
}

/** Returns clean snake_case JSON matching `GET /billing/plans` conventions for a plan tier. */
export function toPublicPlanSummary(tier: PlanTier): PublicPlanSummary {
  const plan = PLANS[tier];
  return {
    code: plan.tier,
    tier: plan.tier,
    name: plan.name,
    currency: plan.currency,
    seat_based: plan.seatBased,
    min_seats: plan.minSeats,
    max_seats: plan.maxSeats,
    monthly_price_cents: Math.round(plan.monthlyPriceUsd * 100),
    yearly_price_cents: Math.round(plan.yearlyPriceUsd * 100),
    monthly_price_usd: plan.monthlyPriceUsd,
    yearly_price_usd: plan.yearlyPriceUsd,
    tax_inclusive: false,
    trial_days: plan.trialDays,
    refund_days: plan.refundDays,
    limits: {
      workspaces: plan.maxWorkspacesPerUser,
      rooms: plan.maxActiveRooms,
      rooms_per_seat: plan.perSeat.maxActiveRooms,
      agents: plan.maxActiveAgents,
      agents_per_seat: plan.perSeat.maxActiveAgents,
      repos: plan.maxRepos,
      history_days: plan.historyDays,
      tool_calls: plan.maxToolCallsPerMonth,
      tool_calls_period: "month",
      tool_calls_per_seat: plan.perSeat.maxToolCallsPerMonth,
      storage_bytes: plan.maxStorageBytes,
      storage_bytes_per_seat: plan.perSeat.maxStorageBytes,
      byok_runs_per_month: plan.maxByokRunsPerMonth,
      byok_runs_per_seat: plan.perSeat.maxByokRunsPerMonth,
      starter_agent_turns_per_month: plan.maxStarterAgentTurnsPerMonth,
      starter_agent_turns_per_seat: plan.perSeat.maxStarterAgentTurnsPerMonth,
      email_to_room_addresses: plan.features.emailToRoomAddresses,
      email_to_room_addresses_per_seat: plan.perSeat.emailToRoomAddresses,
      packs: plan.features.packs,
      integrations: plan.features.integrations,
      features: planFeatureCodes(tier),
    },
    features: {
      room_memory: plan.features.roomMemory,
      approve_merge: plan.features.approveMerge,
      audit_log: plan.features.auditLog,
      roles: plan.features.roles,
      email_to_room_addresses: plan.features.emailToRoomAddresses,
      packs: plan.features.packs,
      integrations: plan.features.integrations,
    },
  };
}
