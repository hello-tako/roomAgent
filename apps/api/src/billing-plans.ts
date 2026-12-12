// Kumiro plan model v1 (owner-approved 2026-12-12). The single source of limit constants:
// migration 0028 seeds billing_plans.limits_json with exactly these values (a test keeps
// them equal) and the entitlement middleware reads the DB row first, these as fallback.
// Prices are never read from here; they live in billing_plans (DB) and are published only
// when PRICING_PUBLIC="1". Dodo product ids come from DODO_PRODUCT_<CODE> env vars.

export const PLAN_CODES = [
  "free",
  "pro_monthly",
  "pro_yearly",
  "team_monthly",
  "team_yearly",
] as const;
export type PlanCode = (typeof PLAN_CODES)[number];
export type PaidPlanCode = Exclude<PlanCode, "free">;
export type Tier = "free" | "pro" | "team";
export type Feature = "approve_merge" | "room_memory" | "roles" | "audit_log";

export type PlanLimits = {
  workspaces: number | null;
  rooms: number | null;
  agents: number | null;
  agents_per_seat: boolean;
  repos: number | null;
  history_days: number;
  tool_calls: number;
  tool_calls_period: "day" | "month";
  tool_calls_per_seat: boolean;
  features: Feature[];
};

const FREE: PlanLimits = {
  workspaces: 1,
  rooms: 2,
  agents: 3,
  agents_per_seat: false,
  repos: 1,
  history_days: 7,
  tool_calls: 1000,
  tool_calls_period: "day",
  tool_calls_per_seat: false,
  features: [],
};
const PRO: PlanLimits = {
  workspaces: 1,
  rooms: 10,
  agents: 10,
  agents_per_seat: false,
  repos: 5,
  history_days: 90,
  tool_calls: 30000,
  tool_calls_period: "month",
  tool_calls_per_seat: false,
  features: ["approve_merge", "room_memory"],
};
const TEAM: PlanLimits = {
  workspaces: 1,
  rooms: null,
  agents: 25,
  agents_per_seat: true,
  repos: null,
  history_days: 365,
  tool_calls: 100000,
  tool_calls_period: "month",
  tool_calls_per_seat: true,
  features: ["approve_merge", "room_memory", "roles", "audit_log"],
};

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

export const TEAM_MIN_SEATS = 2;
export const TEAM_MAX_SEATS = 100;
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

/** Product id configured for a paid plan, or null when the env var is unset or malformed. */
export function productForPlan(env: unknown, plan: PaidPlanCode): string | null {
  const value = (env as Record<string, unknown>)[PRODUCT_ENV[plan]];
  return typeof value === "string" && PRODUCT_ID.test(value.trim()) ? value.trim() : null;
}

/** Reverse mapping used by the webhook: unknown products map to no plan (no entitlement). */
export function planForProduct(env: unknown, productId: unknown): PaidPlanCode | null {
  if (typeof productId !== "string" || !productId) return null;
  for (const plan of Object.keys(PRODUCT_ENV) as PaidPlanCode[]) {
    if (productForPlan(env, plan) === productId) return plan;
  }
  return null;
}

export function flagOn(value: unknown): boolean {
  return value === "1";
}

export function parseLimits(raw: unknown, fallback: PlanLimits): PlanLimits {
  if (typeof raw !== "string") return fallback;
  try {
    const value = JSON.parse(raw) as Partial<PlanLimits>;
    const num = (v: unknown, d: number | null) =>
      v === null ? null : typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d;
    return {
      workspaces: num(value.workspaces, fallback.workspaces),
      rooms: num(value.rooms, fallback.rooms),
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
      features: Array.isArray(value.features)
        ? (value.features.filter((f) => typeof f === "string") as Feature[])
        : fallback.features,
    };
  } catch {
    return fallback;
  }
}
