// Kumiro plan model derived directly from the canonical single source of truth in
// `packages/domain/src/plans.ts` (`02_COMMERCIAL_AND_BILLING_SPEC.md` section 2).
// Dodo product ids come from `DODO_PRODUCT_<CODE>` env vars; public prices are emitted by
// `GET /billing/plans` only when `PRICING_PUBLIC="1"`.
import {
  BILLING_CURRENCY,
  PLANS,
  toPublicPlanSummary,
  type PlanFeatureCode,
  type PlanTier,
} from "@ai-company/domain";

export const PLAN_CODES = [
  "free",
  "pro_monthly",
  "pro_yearly",
  "team_monthly",
  "team_yearly",
] as const;
export type PlanCode = (typeof PLAN_CODES)[number];
export type PaidPlanCode = Exclude<PlanCode, "free">;
export type Tier = PlanTier;
export type Feature = PlanFeatureCode;

export type PlanLimits = {
  workspaces: number | null;
  rooms: number | null;
  rooms_per_seat?: boolean;
  agents: number | null;
  agents_per_seat: boolean;
  repos: number | null;
  history_days: number;
  tool_calls: number;
  tool_calls_period: "day" | "month";
  tool_calls_per_seat: boolean;
  storage_bytes?: number;
  storage_bytes_per_seat?: boolean;
  byok_runs_per_month?: number;
  byok_runs_per_seat?: boolean;
  starter_agent_turns_per_month?: number;
  starter_agent_turns_per_seat?: boolean;
  email_to_room_addresses?: number;
  email_to_room_addresses_per_seat?: boolean;
  packs?: number | null;
  integrations?: number | null;
  features: Feature[];
};

function limitsForTier(tier: Tier): PlanLimits {
  const { limits } = toPublicPlanSummary(tier);
  return {
    workspaces: limits.workspaces,
    rooms: limits.rooms,
    rooms_per_seat: limits.rooms_per_seat,
    agents: limits.agents,
    agents_per_seat: limits.agents_per_seat,
    repos: limits.repos,
    history_days: limits.history_days,
    tool_calls: limits.tool_calls,
    tool_calls_period: limits.tool_calls_period,
    tool_calls_per_seat: limits.tool_calls_per_seat,
    storage_bytes: limits.storage_bytes,
    storage_bytes_per_seat: limits.storage_bytes_per_seat,
    byok_runs_per_month: limits.byok_runs_per_month,
    byok_runs_per_seat: limits.byok_runs_per_seat,
    starter_agent_turns_per_month: limits.starter_agent_turns_per_month,
    starter_agent_turns_per_seat: limits.starter_agent_turns_per_seat,
    email_to_room_addresses: limits.email_to_room_addresses,
    email_to_room_addresses_per_seat: limits.email_to_room_addresses_per_seat,
    packs: limits.packs,
    integrations: limits.integrations,
    features: [...limits.features],
  };
}

function seatBoundsForTier(tier: Tier): {
  seat_based: boolean;
  min_seats: number;
  max_seats: number;
} {
  const plan = PLANS[tier];
  return {
    seat_based: plan.seatBased,
    min_seats: plan.minSeats,
    max_seats: plan.maxSeats,
  };
}

const FREE: PlanLimits = limitsForTier("free");
const PRO: PlanLimits = limitsForTier("pro");
const TEAM: PlanLimits = limitsForTier("team");

export const PLAN_LIMITS: Record<PlanCode, PlanLimits> = {
  free: FREE,
  pro_monthly: PRO,
  pro_yearly: PRO,
  team_monthly: TEAM,
  team_yearly: TEAM,
};

export const PLAN_TIER: Record<PlanCode, Tier> = {
  free: "free",
  pro_monthly: "pro",
  pro_yearly: "pro",
  team_monthly: "team",
  team_yearly: "team",
};

export const PLAN_CURRENCY = BILLING_CURRENCY;

/** Unit price in integer USD cents (per seat for seat-based tiers). */
export const PLAN_PRICES_CENTS: Record<PlanCode, number> = {
  free: Math.round(PLANS.free.monthlyPriceUsd * 100),
  pro_monthly: Math.round(PLANS.pro.monthlyPriceUsd * 100),
  pro_yearly: Math.round(PLANS.pro.yearlyPriceUsd * 100),
  team_monthly: Math.round(PLANS.team.monthlyPriceUsd * 100),
  team_yearly: Math.round(PLANS.team.yearlyPriceUsd * 100),
};

export const PLAN_TRIAL_DAYS: Record<PlanCode, number> = {
  free: PLANS.free.trialDays,
  pro_monthly: PLANS.pro.trialDays,
  pro_yearly: PLANS.pro.trialDays,
  team_monthly: PLANS.team.trialDays,
  team_yearly: PLANS.team.trialDays,
};

export const PLAN_REFUND_DAYS: Record<PlanCode, number> = {
  free: PLANS.free.refundDays,
  pro_monthly: PLANS.pro.refundDays,
  pro_yearly: PLANS.pro.refundDays,
  team_monthly: PLANS.team.refundDays,
  team_yearly: PLANS.team.refundDays,
};

export const PLAN_SEATS: Record<
  PlanCode,
  { seat_based: boolean; min_seats: number; max_seats: number }
> = {
  free: seatBoundsForTier("free"),
  pro_monthly: seatBoundsForTier("pro"),
  pro_yearly: seatBoundsForTier("pro"),
  team_monthly: seatBoundsForTier("team"),
  team_yearly: seatBoundsForTier("team"),
};

export const TEAM_MIN_SEATS = PLANS.team.minSeats;
export const TEAM_MAX_SEATS = PLANS.team.maxSeats;
export const GRACE_DAYS = 7;

export const PRODUCT_ENV: Record<PaidPlanCode, string> = {
  pro_monthly: "DODO_PRODUCT_PRO_MONTHLY",
  pro_yearly: "DODO_PRODUCT_PRO_YEARLY",
  team_monthly: "DODO_PRODUCT_TEAM_MONTHLY",
  team_yearly: "DODO_PRODUCT_TEAM_YEARLY",
};

export function isPlanCode(value: unknown): value is PlanCode {
  return typeof value === "string" && (PLAN_CODES as readonly string[]).includes(value);
}

export function isPaidPlan(value: unknown): value is PaidPlanCode {
  return isPlanCode(value) && value !== "free";
}

const PRODUCT_ID = /^pdt_[A-Za-z0-9]{8,64}$/;

/** Checkout must use a product that maps back to the same plan on webhook delivery. */
export function productForPlan(env: unknown, plan: PaidPlanCode): string | null {
  if (!env || typeof env !== "object") return null;
  const value = (env as Record<string, unknown>)[PRODUCT_ENV[plan]];
  if (typeof value !== "string") return null;
  const productId = value.trim();
  return uniqueDodoProductAssignment(env, productId)?.planCode === plan ? productId : null;
}

/** Unknown or ambiguous products grant no entitlement. */
export function planForProduct(env: unknown, productId: unknown): PaidPlanCode | null {
  if (typeof productId !== "string" || !PRODUCT_ID.test(productId)) return null;
  const assignment = uniqueDodoProductAssignment(env, productId);
  return assignment && (assignment.tier === "pro" || assignment.tier === "team")
    ? (assignment.planCode as PaidPlanCode)
    : null;
}

export type DodoProductAssignment = {
  productId: string;
  planCode: string;
  tier: "pro" | "team" | "business" | "enterprise";
  interval: "monthly" | "yearly";
};

const STANDARD_PRODUCT_CODES = [
  "pro_monthly",
  "pro_yearly",
  "team_monthly",
  "team_yearly",
] as const satisfies readonly PaidPlanCode[];

const EXTENDED_PRODUCT_SPECS = [
  {
    tier: "business",
    interval: "monthly",
    planCode: "business_monthly",
    envKey: "DODO_PRODUCT_BUSINESS_MONTHLY",
  },
  {
    tier: "business",
    interval: "yearly",
    planCode: "business_yearly",
    envKey: "DODO_PRODUCT_BUSINESS_YEARLY",
  },
  {
    tier: "enterprise",
    interval: "monthly",
    planCode: "enterprise_monthly",
    envKey: "DODO_PRODUCT_ENTERPRISE_MONTHLY",
  },
  {
    tier: "enterprise",
    interval: "yearly",
    planCode: "enterprise_yearly",
    envKey: "DODO_PRODUCT_ENTERPRISE_YEARLY",
  },
] as const;

const EXTENDED_PRODUCT_ID = /^pdt_[A-Za-z0-9_-]{8,64}$/;

function configuredProductId(env: unknown, envKey: string, pattern: RegExp): string | null {
  if (!env || typeof env !== "object") return null;
  const raw = (env as Record<string, unknown>)[envKey];
  if (typeof raw !== "string") return null;
  const productId = raw.trim();
  return pattern.test(productId) ? productId : null;
}

/** All configured standard and extended product assignments, including collisions. */
export function configuredDodoProductAssignments(env: unknown): DodoProductAssignment[] {
  const assignments: DodoProductAssignment[] = [];
  for (const planCode of STANDARD_PRODUCT_CODES) {
    const productId = configuredProductId(env, PRODUCT_ENV[planCode], PRODUCT_ID);
    if (!productId) continue;
    assignments.push({
      productId,
      planCode,
      tier: planCode.startsWith("team_") ? "team" : "pro",
      interval: planCode.endsWith("_yearly") ? "yearly" : "monthly",
    });
  }
  for (const spec of EXTENDED_PRODUCT_SPECS) {
    const productId = configuredProductId(env, spec.envKey, EXTENDED_PRODUCT_ID);
    if (!productId) continue;
    assignments.push({
      productId,
      planCode: spec.planCode,
      tier: spec.tier,
      interval: spec.interval,
    });
  }
  return assignments;
}

/** Returns a product assignment only when its ID is unique across all plan tiers. */
export function uniqueDodoProductAssignment(
  env: unknown,
  productId: string,
): DodoProductAssignment | null {
  const matches = configuredDodoProductAssignments(env).filter(
    (assignment) => assignment.productId === productId,
  );
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

export {
  BILLING_CURRENCY,
  PLAN_LIST,
  PLANS,
  clampSeats,
  computePlanTotalCents,
  flagOn,
  normalizePlanTier,
  resolveEffectiveLimits,
  toPublicPlanSummary,
} from "@ai-company/domain";

export function parseLimits(raw: unknown, fallback: PlanLimits): PlanLimits {
  if (typeof raw !== "string") return fallback;
  try {
    const value = JSON.parse(raw) as Partial<PlanLimits>;
    const num = (v: unknown, d: number | null) =>
      v === null ? null : typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d;
    const optNum = (v: unknown, d: number | undefined): number | undefined =>
      typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d;
    const optNullableNum = (v: unknown, d: number | null | undefined): number | null | undefined =>
      v === null ? null : typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d;
    const optBool = (v: unknown, d: boolean | undefined): boolean | undefined =>
      typeof v === "boolean" ? v : d;
    return {
      workspaces: num(value.workspaces, fallback.workspaces),
      rooms: num(value.rooms, fallback.rooms),
      rooms_per_seat: optBool(value.rooms_per_seat, fallback.rooms_per_seat),
      agents: num(value.agents, fallback.agents),
      agents_per_seat:
        typeof value.agents_per_seat === "boolean"
          ? value.agents_per_seat
          : fallback.agents_per_seat,
      repos: num(value.repos, fallback.repos),
      history_days: num(value.history_days, fallback.history_days) ?? fallback.history_days,
      tool_calls: num(value.tool_calls, fallback.tool_calls) ?? fallback.tool_calls,
      tool_calls_period:
        value.tool_calls_period === "day" || value.tool_calls_period === "month"
          ? value.tool_calls_period
          : fallback.tool_calls_period,
      tool_calls_per_seat:
        typeof value.tool_calls_per_seat === "boolean"
          ? value.tool_calls_per_seat
          : fallback.tool_calls_per_seat,
      storage_bytes: optNum(value.storage_bytes, fallback.storage_bytes),
      storage_bytes_per_seat: optBool(
        value.storage_bytes_per_seat,
        fallback.storage_bytes_per_seat,
      ),
      byok_runs_per_month: optNum(value.byok_runs_per_month, fallback.byok_runs_per_month),
      byok_runs_per_seat: optBool(value.byok_runs_per_seat, fallback.byok_runs_per_seat),
      starter_agent_turns_per_month: optNum(
        value.starter_agent_turns_per_month,
        fallback.starter_agent_turns_per_month,
      ),
      starter_agent_turns_per_seat: optBool(
        value.starter_agent_turns_per_seat,
        fallback.starter_agent_turns_per_seat,
      ),
      email_to_room_addresses: optNum(
        value.email_to_room_addresses,
        fallback.email_to_room_addresses,
      ),
      email_to_room_addresses_per_seat: optBool(
        value.email_to_room_addresses_per_seat,
        fallback.email_to_room_addresses_per_seat,
      ),
      packs: optNullableNum(value.packs, fallback.packs),
      integrations: optNullableNum(value.integrations, fallback.integrations),
      features: Array.isArray(value.features)
        ? (value.features.filter((f) => typeof f === "string") as Feature[])
        : fallback.features,
    };
  } catch {
    return fallback;
  }
}
