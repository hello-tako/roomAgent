// Entitlement middleware (A11/B2/B3/B4). Reads billing_subscriptions + billing_plans; an
// unknown plan, a revoked subscription or an expired grace window resolves to Free.
// Limits are enforced only while BILLING_ENABLED="1"; with billing dark every workspace
// keeps today's unlimited behaviour, so staging/prod stay unchanged until the flag flips.
import {
  GRACE_DAYS,
  PLAN_LIMITS,
  PLAN_TIER,
  flagOn,
  isPlanCode,
  parseLimits,
  type Feature,
  type PlanCode,
  type PlanLimits,
  type Tier,
} from "./billing-plans";

export type Entitlement = {
  plan_code: PlanCode;
  tier: Tier;
  status: "free" | "active" | "grace";
  seats: number;
  limits: PlanLimits;
  grace_until: string | null;
  current_period_end: string | null;
  subscription_id: string | null;
};

export type LimitDenial = {
  code: "PLAN_LIMIT_REACHED" | "FEATURE_NOT_IN_PLAN";
  resource: string;
  plan_code: PlanCode;
  limit: number | null;
  used: number;
};

type Db = { DB: D1Database; BILLING_ENABLED?: string };

export function enforcementEnabled(env: unknown): boolean {
  return flagOn((env as { BILLING_ENABLED?: unknown }).BILLING_ENABLED);
}

const TIER_RANK: Record<Tier, number> = { free: 0, pro: 1, team: 2 };

export async function resolveEntitlement(
  env: Db,
  orgId: string,
  now = new Date(),
): Promise<Entitlement> {
  const rows = await env.DB.prepare(
    `SELECT s.dodo_subscription_id, s.plan_code, s.entitlement_status, s.seats, s.grace_until,
            s.current_period_end, p.limits_json
     FROM billing_subscriptions s LEFT JOIN billing_plans p ON p.code = s.plan_code
     WHERE s.org_id = ? AND s.entitlement_status IN ('active','grace')`,
  )
    .bind(orgId)
    .all<{
      dodo_subscription_id: string;
      plan_code: string;
      entitlement_status: "active" | "grace";
      seats: number | null;
      grace_until: string | null;
      current_period_end: string | null;
      limits_json: string | null;
    }>();
  let best: Entitlement | null = null;
  for (const row of rows.results ?? []) {
    if (!isPlanCode(row.plan_code) || row.plan_code === "free") continue;
    if (
      row.entitlement_status === "grace" &&
      (!row.grace_until || row.grace_until <= now.toISOString())
    )
      continue;
    if (
      row.entitlement_status === "active" &&
      row.current_period_end &&
      Number.isFinite(Date.parse(row.current_period_end)) &&
      Date.parse(row.current_period_end) + 48 * 60 * 60 * 1000 < now.getTime()
    )
      continue;
    const tier = PLAN_TIER[row.plan_code];
    const candidate: Entitlement = {
      plan_code: row.plan_code,
      tier,
      status: row.entitlement_status,
      seats: tier === "team" ? Math.max(1, Number(row.seats) || 1) : 1,
      limits: parseLimits(row.limits_json, PLAN_LIMITS[row.plan_code]),
      grace_until: row.grace_until,
      current_period_end: row.current_period_end,
      subscription_id: row.dodo_subscription_id,
    };
    if (!best || TIER_RANK[tier] > TIER_RANK[best.tier]) best = candidate;
  }
  if (best) return best;
  const free = await env.DB.prepare("SELECT limits_json FROM billing_plans WHERE code='free'")
    .first<{ limits_json: string }>()
    .catch(() => null);
  return {
    plan_code: "free",
    tier: "free",
    status: "free",
    seats: 1,
    limits: parseLimits(free?.limits_json, PLAN_LIMITS.free),
    grace_until: null,
    current_period_end: null,
    subscription_id: null,
  };
}

export function effectiveLimit(
  e: Entitlement,
  resource: "rooms" | "agents" | "repos" | "workspaces",
): number | null {
  const base = e.limits[resource];
  if (base === null) return null;
  if (resource === "agents" && e.limits.agents_per_seat) return base * e.seats;
  return base;
}

export function toolCallLimit(e: Entitlement): number {
  return e.limits.tool_calls_per_seat ? e.limits.tool_calls * e.seats : e.limits.tool_calls;
}

async function countFor(
  env: Db,
  orgId: string,
  resource: "rooms" | "agents" | "repos",
  excludeEmployeeId?: string,
): Promise<number> {
  const now = new Date().toISOString();
  const sql =
    resource === "rooms"
      ? "SELECT COUNT(*) AS n FROM rooms WHERE org_id = ? AND status = 'active'"
      : resource === "repos"
        ? "SELECT COUNT(*) AS n FROM org_repos WHERE org_id = ?"
        : `SELECT COUNT(DISTINCT employee_id) AS n FROM runtime_sessions
           WHERE org_id = ? AND revoked_at IS NULL AND expires_at > ? AND employee_id != ?`;
  const stmt = env.DB.prepare(sql);
  const row = await (
    resource === "agents" ? stmt.bind(orgId, now, excludeEmployeeId ?? "") : stmt.bind(orgId)
  ).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** Null when the action is within plan; otherwise a denial the route returns as 402. */
export async function checkResourceLimit(
  env: Db,
  orgId: string,
  resource: "rooms" | "agents" | "repos",
  options: { excludeEmployeeId?: string } = {},
): Promise<LimitDenial | null> {
  if (!enforcementEnabled(env)) return null;
  const e = await resolveEntitlement(env, orgId);
  const limit = effectiveLimit(e, resource);
  if (limit === null) return null;
  const used = await countFor(env, orgId, resource, options.excludeEmployeeId);
  return used >= limit
    ? { code: "PLAN_LIMIT_REACHED", resource, plan_code: e.plan_code, limit, used }
    : null;
}

export async function checkFeature(
  env: Db,
  orgId: string,
  feature: Feature,
): Promise<LimitDenial | null> {
  if (!enforcementEnabled(env)) return null;
  const e = await resolveEntitlement(env, orgId);
  return e.limits.features.includes(feature)
    ? null
    : { code: "FEATURE_NOT_IN_PLAN", resource: feature, plan_code: e.plan_code, limit: 0, used: 0 };
}

export function usagePeriod(
  period: "day" | "month",
  now = new Date(),
): { key: string; resetAt: string } {
  const y = now.getUTCFullYear(),
    m = now.getUTCMonth(),
    d = now.getUTCDate();
  if (period === "day") {
    return {
      key: `d:${now.toISOString().slice(0, 10)}`,
      resetAt: new Date(Date.UTC(y, m, d + 1)).toISOString(),
    };
  }
  return {
    key: `m:${now.toISOString().slice(0, 7)}`,
    resetAt: new Date(Date.UTC(y, m + 1, 1)).toISOString(),
  };
}

export type MeterResult =
  | { ok: true; used: number | null }
  | {
      ok: false;
      plan_code: PlanCode;
      limit: number;
      used: number;
      reset_at: string;
    };

/**
 * Counts one MCP tool call for the workspace. Free blocks at the limit; Pro/Team pass the
 * limit only while BILLING_OVERAGE_ENABLED="1" (usage keeps counting for overage billing).
 */
export async function meterToolCall(
  env: Db & { BILLING_OVERAGE_ENABLED?: string },
  orgId: string,
  now = new Date(),
): Promise<MeterResult> {
  if (!enforcementEnabled(env)) return { ok: true, used: null };
  const e = await resolveEntitlement(env, orgId, now);
  const limit = toolCallLimit(e);
  const { key, resetAt } = usagePeriod(e.limits.tool_calls_period, now);
  const overage = e.tier !== "free" && flagOn(env.BILLING_OVERAGE_ENABLED);
  const cap = overage ? Number.MAX_SAFE_INTEGER : limit;
  const row = await env.DB.prepare(
    `INSERT INTO billing_usage (org_id, metric, period_key, used, updated_at)
     VALUES (?, 'tool_calls', ?, 1, ?)
     ON CONFLICT(org_id, metric, period_key) DO UPDATE SET used = used + 1, updated_at = excluded.updated_at
     WHERE billing_usage.used < ?
     RETURNING used`,
  )
    .bind(orgId, key, now.toISOString(), cap)
    .first<{ used: number }>();
  if (row) return { ok: true, used: row.used };
  return { ok: false, plan_code: e.plan_code, limit, used: limit, reset_at: resetAt };
}

export async function usageFor(
  env: Db,
  orgId: string,
  e: Entitlement,
  now = new Date(),
): Promise<{ tool_calls: number; limit: number; period: "day" | "month"; reset_at: string }> {
  const { key, resetAt } = usagePeriod(e.limits.tool_calls_period, now);
  const row = await env.DB.prepare(
    "SELECT used FROM billing_usage WHERE org_id=? AND metric='tool_calls' AND period_key=?",
  )
    .bind(orgId, key)
    .first<{ used: number }>();
  return {
    tool_calls: Number(row?.used ?? 0),
    limit: toolCallLimit(e),
    period: e.limits.tool_calls_period,
    reset_at: resetAt,
  };
}

export function graceUntil(now = new Date()): string {
  return new Date(now.getTime() + GRACE_DAYS * 86_400_000).toISOString();
}

export function denialBody(requestId: string, denial: LimitDenial) {
  return {
    error: {
      code: denial.code,
      message:
        denial.code === "FEATURE_NOT_IN_PLAN"
          ? "This feature is not included in the workspace plan."
          : "The workspace plan limit was reached.",
      request_id: requestId,
      resource: denial.resource,
      plan_code: denial.plan_code,
      limit: denial.limit,
      used: denial.used,
    },
  };
}
