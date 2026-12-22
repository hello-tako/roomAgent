// Unified entitlement resolver & enforcement (T018 / 02_COMMERCIAL_AND_BILLING_SPEC.md section 5).
// Reads `billing_subscriptions` + canonical `packages/domain/src/plans.ts` (`PLANS`, `resolveEffectiveLimits`).
// Unknown plans, refunded/lost-dispute subscriptions, revoked subscriptions, and expired grace windows
// fail closed to Free. `status: "trialing"` is preserved (never collapsed to `"active"`).
// Limits are enforced only while `BILLING_ENABLED="1"` or `W7_ENTITLEMENTS_V2_ENABLED="1"`.
import {
  PLANS,
  clampSeats,
  flagOn,
  formatStorageBytes,
  normalizePlanTier,
  resolveEffectiveLimits,
  type PlanTier,
} from "@ai-company/domain";
import {
  GRACE_DAYS,
  PLAN_LIMITS,
  PLAN_TIER,
  isPlanCode,
  type Feature,
  type PlanCode,
  type PlanLimits,
  type Tier,
} from "./billing-plans";
import { isUltraFlagEnabled } from "./ultra-flags";

export type EntitlementStatus = "free" | "trialing" | "active" | "grace";

export type Entitlement = {
  plan_code: PlanCode;
  tier: Tier;
  status: EntitlementStatus;
  seats: number;
  limits: PlanLimits;
  trial_ends_at: string | null;
  grace_until: string | null;
  current_period_end: string | null;
  subscription_id: string | null;
};

export type PlanLimitDetails = {
  resource: string;
  current: number;
  limit: number | null;
  current_plan: PlanTier;
  recommended_plan: PlanCode;
  upgrade_url: string;
  reset_at?: string;
};

export type LimitDenial = {
  code: "PLAN_LIMIT_REACHED" | "FEATURE_NOT_IN_PLAN";
  resource: string;
  plan_code: PlanCode;
  limit: number | null;
  used: number;
  current_plan?: PlanTier;
  recommended_plan?: PlanCode;
  upgrade_url?: string;
  reset_at?: string;
  message?: string;
};

export type EffectiveLimitResource =
  | "rooms"
  | "agents"
  | "repos"
  | "workspaces"
  | "seats"
  | "tool_calls"
  | "storage_bytes"
  | "byok_runs_per_month"
  | "starter_agent_turns_per_month"
  | "email_to_room_addresses"
  | "packs"
  | "integrations";

export type EntitlementCheck =
  | { kind: "rooms" }
  | { kind: "repos" }
  | { kind: "agents"; excludeEmployeeId?: string }
  | { kind: "seats"; excludeInviteId?: string; targetUserId?: string }
  | { kind: "storage_bytes"; bytes?: number }
  | { kind: "tool_calls"; consume?: boolean; now?: Date }
  | { kind: "feature"; feature: Feature };

export type EntitlementAssertion =
  | {
      ok: true;
      enforced: boolean;
      entitlement: Entitlement | null;
      used?: number | null;
      limit?: number | null;
    }
  | {
      ok: false;
      status: 402;
      denial: LimitDenial;
      entitlement: Entitlement;
    };

type Db = {
  DB: D1Database;
  BILLING_ENABLED?: string;
  W7_ENTITLEMENTS_V2_ENABLED?: string;
  COMMERCIAL_BILLING_ENABLED?: string;
  BILLING_OVERAGE_ENABLED?: string;
};

type RequestIdContext = {
  get(key: "requestId"): string | undefined;
};

const WEBHOOK_LAG_MS = 48 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

export function enforcementEnabled(env: unknown): boolean {
  if (!env || typeof env !== "object") return false;
  const e = env as {
    BILLING_ENABLED?: unknown;
    W7_ENTITLEMENTS_V2_ENABLED?: unknown;
    COMMERCIAL_BILLING_ENABLED?: unknown;
  };
  if (flagOn(e.BILLING_ENABLED) || flagOn(e.W7_ENTITLEMENTS_V2_ENABLED)) return true;
  if (e.BILLING_ENABLED !== undefined || e.W7_ENTITLEMENTS_V2_ENABLED !== undefined) return false;
  return isUltraFlagEnabled(e, "W7_ENTITLEMENTS_V2_ENABLED");
}

const TIER_RANK: Record<Tier, number> = { free: 0, pro: 1, team: 2 };

type SubscriptionRow = {
  dodo_subscription_id: string;
  plan_code: string;
  plan_tier: string | null;
  billing_interval: string | null;
  provider_status: string | null;
  entitlement_status: string | null;
  status: string | null;
  seats: number | null;
  seat_quantity: number | null;
  grace_until: string | null;
  trial_ends_at: string | null;
  current_period_end: string | null;
  cancel_at_period_end: number | null;
  refund_status: string | null;
  dispute_status: string | null;
};

function resolvePlanCode(row: SubscriptionRow): PlanCode | null {
  if (isPlanCode(row.plan_code)) return row.plan_code;
  if (row.plan_tier) {
    const tier = normalizePlanTier(row.plan_tier);
    const yearly = row.billing_interval === "yearly";
    if (tier === "pro") return yearly ? "pro_yearly" : "pro_monthly";
    if (tier === "team") return yearly ? "team_yearly" : "team_monthly";
    return "free";
  }
  return null;
}

function resolveSeats(tier: Tier, row: SubscriptionRow): number {
  const plan = PLANS[tier];
  if (!plan.seatBased) return plan.minSeats;
  const qty = Number(row.seat_quantity);
  const legacy = Number(row.seats);
  // Prefer unified `seat_quantity` when populated for a seat-based tier (>= minSeats),
  // falling back to legacy `seats` for callers/tests that only populate `seats` (leaving
  // `seat_quantity` at its column default of 1).
  if (Number.isFinite(qty) && qty >= plan.minSeats) return clampSeats(tier, qty);
  if (Number.isFinite(legacy) && legacy >= plan.minSeats) return clampSeats(tier, legacy);
  return clampSeats(tier, Number.isFinite(qty) ? qty : legacy);
}

function resolveRowStatus(row: SubscriptionRow, now: Date): EntitlementStatus | null {
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const unified = (row.status ?? "").trim().toLowerCase();
  const provider = (row.provider_status ?? "").trim().toLowerCase();
  const legacy = (row.entitlement_status ?? "").trim().toLowerCase();
  const refund = (row.refund_status ?? "none").trim().toLowerCase();
  const dispute = (row.dispute_status ?? "none").trim().toLowerCase();

  if (refund === "succeeded" || unified === "refunded" || dispute === "lost") {
    return null;
  }
  if (
    legacy === "revoked" &&
    (provider === "cancelled" || provider === "canceled" || provider === "expired") &&
    row.cancel_at_period_end !== 1
  ) {
    return null;
  }

  let effective: EntitlementStatus | null;
  if (unified === "trialing") {
    effective = "trialing";
  } else if (unified === "active") {
    effective = provider === "trialing" ? "trialing" : "active";
  } else if (unified === "past_due" || unified === "dunning") {
    effective = "grace";
  } else if (unified === "disputed") {
    // 02_COMMERCIAL_AND_BILLING_SPEC.md:128: dispute.opened keeps entitlements active until dispute.lost.
    if (legacy === "revoked") return null;
    effective = legacy === "grace" ? "grace" : provider === "trialing" ? "trialing" : "active";
  } else if (unified === "canceled" || unified === "cancelled" || unified === "pending") {
    if (
      (unified === "canceled" || unified === "cancelled") &&
      row.cancel_at_period_end === 1 &&
      legacy !== "revoked" &&
      row.current_period_end &&
      row.current_period_end > nowIso
    ) {
      effective = "active";
    } else {
      return null;
    }
  } else if (legacy === "active") {
    // Legacy-only write where unified `status` remained at its schema default ('free').
    effective = provider === "trialing" ? "trialing" : "active";
  } else if (legacy === "grace") {
    effective = "grace";
  } else {
    return null;
  }

  if (effective === "grace" && (!row.grace_until || row.grace_until <= nowIso)) {
    return null;
  }
  if (effective === "trialing") {
    const trialAnchor = row.trial_ends_at ?? row.current_period_end;
    if (
      trialAnchor &&
      Number.isFinite(Date.parse(trialAnchor)) &&
      Date.parse(trialAnchor) + WEBHOOK_LAG_MS < nowMs
    ) {
      return null;
    }
  }
  if (
    effective === "active" &&
    row.current_period_end &&
    Number.isFinite(Date.parse(row.current_period_end)) &&
    Date.parse(row.current_period_end) + WEBHOOK_LAG_MS < nowMs
  ) {
    return null;
  }
  return effective;
}

export async function resolveEntitlement(
  env: Db,
  orgId: string,
  now = new Date(),
): Promise<Entitlement> {
  const rows = await env.DB.prepare(
    `SELECT dodo_subscription_id, plan_code, plan_tier, billing_interval,
            provider_status, entitlement_status, status, seats, seat_quantity,
            grace_until, trial_ends_at, current_period_end, cancel_at_period_end,
            refund_status, dispute_status
     FROM billing_subscriptions
     WHERE org_id = ?
       AND (
         entitlement_status IN ('active', 'grace')
         OR status IN ('trialing', 'active', 'past_due', 'dunning', 'disputed')
         OR (status IN ('canceled', 'cancelled') AND cancel_at_period_end = 1)
       )`,
  )
    .bind(orgId)
    .all<SubscriptionRow>();

  let best: Entitlement | null = null;
  for (const row of rows.results ?? []) {
    const planCode = resolvePlanCode(row);
    if (!planCode || planCode === "free") continue;
    const status = resolveRowStatus(row, now);
    if (!status) continue;
    const tier = PLAN_TIER[planCode];
    const seats = resolveSeats(tier, row);
    const candidate: Entitlement = {
      plan_code: planCode,
      tier,
      status,
      seats,
      limits: PLAN_LIMITS[planCode],
      trial_ends_at: row.trial_ends_at ?? null,
      grace_until: row.grace_until ?? null,
      current_period_end: row.current_period_end ?? null,
      subscription_id: row.dodo_subscription_id,
    };
    if (
      !best ||
      TIER_RANK[tier] > TIER_RANK[best.tier] ||
      (TIER_RANK[tier] === TIER_RANK[best.tier] && candidate.seats > best.seats)
    ) {
      best = candidate;
    }
  }
  if (best) return best;

  return {
    plan_code: "free",
    tier: "free",
    status: "free",
    seats: PLANS.free.minSeats,
    limits: PLAN_LIMITS.free,
    trial_ends_at: null,
    grace_until: null,
    current_period_end: null,
    subscription_id: null,
  };
}

/**
 * Resolves the effective workspace limit for a resource, scaling all per-seat limits
 * (`rooms`, `agents`, `tool_calls`, `storage_bytes`, `byok_runs_per_month`,
 * `starter_agent_turns_per_month`, `email_to_room_addresses`) by `seats` when enabled.
 */
export function effectiveLimit(e: Entitlement, resource: EffectiveLimitResource): number | null {
  const plan = PLANS[e.tier];
  const resolved = resolveEffectiveLimits(e.tier, e.seats);
  const seats = resolved.seats;
  const scale = (
    base: number | null | undefined,
    perSeatFlag: boolean | undefined,
    fallbackPerSeat: boolean,
  ): number | null => {
    if (base === null || base === undefined) return null;
    return (perSeatFlag ?? fallbackPerSeat) ? base * seats : base;
  };
  switch (resource) {
    case "workspaces":
      return e.limits.workspaces === undefined
        ? resolved.maxWorkspacesPerUser
        : e.limits.workspaces;
    case "seats":
      return plan.seatBased ? seats : plan.maxSeats;
    case "rooms":
      return scale(e.limits.rooms, e.limits.rooms_per_seat, plan.perSeat.maxActiveRooms);
    case "agents":
      return scale(e.limits.agents, e.limits.agents_per_seat, plan.perSeat.maxActiveAgents);
    case "repos":
      return e.limits.repos;
    case "tool_calls":
      return scale(
        e.limits.tool_calls,
        e.limits.tool_calls_per_seat,
        plan.perSeat.maxToolCallsPerMonth,
      );
    case "storage_bytes":
      return scale(
        e.limits.storage_bytes ?? plan.maxStorageBytes,
        e.limits.storage_bytes_per_seat,
        plan.perSeat.maxStorageBytes,
      );
    case "byok_runs_per_month":
      return scale(
        e.limits.byok_runs_per_month ?? plan.maxByokRunsPerMonth,
        e.limits.byok_runs_per_seat,
        plan.perSeat.maxByokRunsPerMonth,
      );
    case "starter_agent_turns_per_month":
      return scale(
        e.limits.starter_agent_turns_per_month ?? plan.maxStarterAgentTurnsPerMonth,
        e.limits.starter_agent_turns_per_seat,
        plan.perSeat.maxStarterAgentTurnsPerMonth,
      );
    case "email_to_room_addresses":
      return scale(
        e.limits.email_to_room_addresses ?? plan.features.emailToRoomAddresses,
        e.limits.email_to_room_addresses_per_seat,
        plan.perSeat.emailToRoomAddresses,
      );
    case "packs":
      return e.limits.packs === undefined ? resolved.packs : e.limits.packs;
    case "integrations":
      return e.limits.integrations === undefined ? resolved.integrations : e.limits.integrations;
  }
}

export function toolCallLimit(e: Entitlement): number {
  return effectiveLimit(e, "tool_calls") ?? e.limits.tool_calls;
}

export function recommendedPlanFor(tier: Tier, resource: string): PlanCode {
  if (resource === "seats" || resource === "audit_log" || resource === "roles") {
    return "team_yearly";
  }
  return tier === "free" ? "pro_yearly" : "team_yearly";
}

export function upgradeUrlFor(recommendedPlan: PlanCode, resource: string): string {
  return `/app/billing?upgrade=${encodeURIComponent(recommendedPlan)}&reason=${encodeURIComponent(resource)}`;
}

function buildDenial(
  e: Entitlement,
  code: "PLAN_LIMIT_REACHED" | "FEATURE_NOT_IN_PLAN",
  resource: string,
  used: number,
  limit: number | null,
  resetAt?: string,
): LimitDenial {
  const recommended = recommendedPlanFor(e.tier, resource);
  return {
    code,
    resource,
    plan_code: e.plan_code,
    limit,
    used,
    current_plan: e.tier,
    recommended_plan: recommended,
    upgrade_url: upgradeUrlFor(recommended, resource),
    ...(resetAt ? { reset_at: resetAt } : {}),
  };
}

async function isActiveHumanMember(env: Db, orgId: string, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM (
       SELECT created_by_user_id AS user_id FROM organizations
       WHERE id = ? AND status = 'active' AND created_by_user_id = ?
       UNION ALL
       SELECT user_id FROM organization_human_memberships
       WHERE org_id = ? AND user_id = ? AND status = 'active'
     ) LIMIT 1`,
  )
    .bind(orgId, userId, orgId, userId)
    .first<{ ok: number }>();
  return row?.ok === 1;
}

/** Counts deduplicated active human members (including primary owner) plus unexpired pending invites. */
export async function countSeatsUsed(
  env: Db,
  orgId: string,
  options: { excludeInviteId?: string; now?: Date } = {},
): Promise<{ activeMembers: number; pendingInvites: number; total: number }> {
  const nowIso = (options.now ?? new Date()).toISOString();
  const [memberRow, inviteRow] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM (
         SELECT created_by_user_id AS user_id FROM organizations
         WHERE id = ? AND status = 'active'
         UNION
         SELECT user_id FROM organization_human_memberships
         WHERE org_id = ? AND status = 'active'
       )`,
    )
      .bind(orgId, orgId)
      .first<{ n: number }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM organization_human_invites
       WHERE org_id = ? AND status = 'pending' AND expires_at > ? AND id != ?`,
    )
      .bind(orgId, nowIso, options.excludeInviteId ?? "")
      .first<{ n: number }>(),
  ]);
  const activeMembers = Number(memberRow?.n ?? 0);
  const pendingInvites = Number(inviteRow?.n ?? 0);
  return { activeMembers, pendingInvites, total: activeMembers + pendingInvites };
}

/** Sums stored artifact bytes across both `artifact_versions` and `w3_rich_artifacts`. */
export async function countStorageBytes(env: Db, orgId: string): Promise<number> {
  const [artifactRow, richRow] = await Promise.all([
    env.DB.prepare("SELECT COALESCE(SUM(size), 0) AS bytes FROM artifact_versions WHERE org_id = ?")
      .bind(orgId)
      .first<{ bytes: number }>(),
    env.DB.prepare(
      "SELECT COALESCE(SUM(COALESCE(byte_size, 0)), 0) AS bytes FROM w3_rich_artifacts WHERE org_id = ?",
    )
      .bind(orgId)
      .first<{ bytes: number }>(),
  ]);
  return Number(artifactRow?.bytes ?? 0) + Number(richRow?.bytes ?? 0);
}

async function countFor(
  env: Db,
  orgId: string,
  resource: "rooms" | "agents" | "repos",
  excludeEmployeeId?: string,
): Promise<number> {
  if (resource === "rooms") {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM rooms WHERE org_id = ? AND status = 'active'",
    )
      .bind(orgId)
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  }
  if (resource === "repos") {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM org_repos WHERE org_id = ?")
      .bind(orgId)
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  }
  const nowIso = new Date().toISOString();
  const excluded = excludeEmployeeId ?? "";
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM (
       SELECT id AS employee_id FROM employees
       WHERE org_id = ? AND status = 'active' AND id != ?
       UNION
       SELECT employee_id FROM runtime_sessions
       WHERE org_id = ? AND revoked_at IS NULL AND expires_at > ? AND employee_id != ?
     )`,
  )
    .bind(orgId, excluded, orgId, nowIso, excluded)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/**
 * Single entitlement guard for workspace resources, features, and metered tool calls.
 * Never interrupts in-flight tasks; callers invoke it only before adding/creating new resources.
 */
export async function assertEntitlement(
  env: Db,
  orgId: string,
  check: EntitlementCheck,
): Promise<EntitlementAssertion> {
  if (!enforcementEnabled(env)) {
    return { ok: true, enforced: false, entitlement: null };
  }
  const now = check.kind === "tool_calls" ? (check.now ?? new Date()) : new Date();
  const e = await resolveEntitlement(env, orgId, now);

  if (check.kind === "feature") {
    if (e.limits.features.includes(check.feature)) {
      return { ok: true, enforced: true, entitlement: e };
    }
    return {
      ok: false,
      status: 402,
      entitlement: e,
      denial: buildDenial(e, "FEATURE_NOT_IN_PLAN", check.feature, 0, 0),
    };
  }

  if (check.kind === "seats") {
    if (check.targetUserId && (await isActiveHumanMember(env, orgId, check.targetUserId))) {
      return { ok: true, enforced: true, entitlement: e };
    }
    const limit = effectiveLimit(e, "seats");
    if (limit === null) return { ok: true, enforced: true, entitlement: e, limit: null };
    const { total } = await countSeatsUsed(env, orgId, {
      excludeInviteId: check.excludeInviteId,
      now,
    });
    if (total >= limit) {
      return {
        ok: false,
        status: 402,
        entitlement: e,
        denial: buildDenial(e, "PLAN_LIMIT_REACHED", "seats", total, limit),
      };
    }
    return { ok: true, enforced: true, entitlement: e, used: total, limit };
  }

  if (check.kind === "storage_bytes") {
    const limit = effectiveLimit(e, "storage_bytes");
    if (limit === null) return { ok: true, enforced: true, entitlement: e, limit: null };
    const used = await countStorageBytes(env, orgId);
    const incoming =
      typeof check.bytes === "number" && Number.isFinite(check.bytes) && check.bytes > 0
        ? Math.floor(check.bytes)
        : 0;
    if (used >= limit || used + incoming > limit) {
      return {
        ok: false,
        status: 402,
        entitlement: e,
        denial: buildDenial(e, "PLAN_LIMIT_REACHED", "storage_bytes", used, limit),
      };
    }
    return { ok: true, enforced: true, entitlement: e, used, limit };
  }

  if (check.kind === "tool_calls") {
    const limit = toolCallLimit(e);
    if (check.consume === false) {
      const current = await usageFor(env, orgId, e, now);
      if (current.tool_calls >= limit) {
        return {
          ok: false,
          status: 402,
          entitlement: e,
          denial: buildDenial(
            e,
            "PLAN_LIMIT_REACHED",
            "tool_calls",
            current.tool_calls,
            limit,
            current.reset_at,
          ),
        };
      }
      return { ok: true, enforced: true, entitlement: e, used: current.tool_calls, limit };
    }
    const metered = await meterToolCallForEntitlement(env, orgId, e, now);
    if (!metered.ok) {
      return {
        ok: false,
        status: 402,
        entitlement: e,
        denial: buildDenial(
          e,
          "PLAN_LIMIT_REACHED",
          "tool_calls",
          metered.used,
          metered.limit,
          metered.reset_at,
        ),
      };
    }
    return { ok: true, enforced: true, entitlement: e, used: metered.used, limit };
  }

  const limit = effectiveLimit(e, check.kind);
  if (limit === null) return { ok: true, enforced: true, entitlement: e, limit: null };
  const used = await countFor(
    env,
    orgId,
    check.kind,
    check.kind === "agents" ? check.excludeEmployeeId : undefined,
  );
  if (used >= limit) {
    return {
      ok: false,
      status: 402,
      entitlement: e,
      denial: buildDenial(e, "PLAN_LIMIT_REACHED", check.kind, used, limit),
    };
  }
  return { ok: true, enforced: true, entitlement: e, used, limit };
}

/** Convenience helper for `index.ts` join-redemption and agent-activation routes. */
export async function assertAgentSeatAvailable(
  env: Db,
  orgId: string,
  options: { excludeEmployeeId?: string } = {},
): Promise<LimitDenial | null> {
  const res = await assertEntitlement(env, orgId, {
    kind: "agents",
    excludeEmployeeId: options.excludeEmployeeId,
  });
  return res.ok ? null : res.denial;
}

/** Returns the inclusive ISO cutoff timestamp for `history_days` when enforcement is enabled. */
export async function historyCutoffIso(
  env: Db,
  orgId: string,
  now = new Date(),
): Promise<string | undefined> {
  if (!enforcementEnabled(env)) return undefined;
  const e = await resolveEntitlement(env, orgId, now);
  const days = e.limits.history_days;
  if (!Number.isFinite(days) || days <= 0) return undefined;
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/** Null when the action is within plan; otherwise a denial the route returns as 402. */
export async function checkResourceLimit(
  env: Db,
  orgId: string,
  resource: "rooms" | "agents" | "repos",
  options: { excludeEmployeeId?: string } = {},
): Promise<LimitDenial | null> {
  const res = await assertEntitlement(
    env,
    orgId,
    resource === "agents"
      ? { kind: "agents", excludeEmployeeId: options.excludeEmployeeId }
      : { kind: resource },
  );
  return res.ok ? null : res.denial;
}

export async function checkFeature(
  env: Db,
  orgId: string,
  feature: Feature,
): Promise<LimitDenial | null> {
  const res = await assertEntitlement(env, orgId, { kind: "feature", feature });
  return res.ok ? null : res.denial;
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

async function meterToolCallForEntitlement(
  env: Db,
  orgId: string,
  e: Entitlement,
  now: Date,
): Promise<MeterResult> {
  const limit = toolCallLimit(e);
  const { key, resetAt } = usagePeriod(e.limits.tool_calls_period, now);
  const overage = e.tier !== "free" && flagOn(env.BILLING_OVERAGE_ENABLED);
  const cap = overage ? Number.MAX_SAFE_INTEGER : limit;
  if (cap <= 0) {
    return { ok: false, plan_code: e.plan_code, limit, used: 0, reset_at: resetAt };
  }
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

/**
 * Counts one tool call (MCP, REST, or ACP) for the workspace. Free blocks at the limit;
 * Pro/Team pass the limit only while BILLING_OVERAGE_ENABLED="1".
 */
export async function meterToolCall(
  env: Db & { BILLING_OVERAGE_ENABLED?: string },
  orgId: string,
  now = new Date(),
): Promise<MeterResult> {
  if (!enforcementEnabled(env)) return { ok: true, used: null };
  const e = await resolveEntitlement(env, orgId, now);
  return meterToolCallForEntitlement(env, orgId, e, now);
}

export const consumeToolCall = meterToolCall;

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
  return new Date(now.getTime() + GRACE_DAYS * DAY_MS).toISOString();
}

function defaultDenialMessage(
  code: "PLAN_LIMIT_REACHED" | "FEATURE_NOT_IN_PLAN",
  tier: PlanTier,
  resource: string,
  limit: number | null,
): string {
  const planName = PLANS[tier].name;
  if (code === "FEATURE_NOT_IN_PLAN") {
    return `Your ${planName} plan does not include ${resource.replaceAll("_", " ")}.`;
  }
  if (limit === null) {
    return `The ${planName} plan limit for ${resource.replaceAll("_", " ")} was reached.`;
  }
  switch (resource) {
    case "rooms":
      return `Your ${planName} plan allows up to ${limit} active ${limit === 1 ? "room" : "rooms"}.`;
    case "agents":
      return `Your ${planName} plan allows up to ${limit} active ${limit === 1 ? "agent" : "agents"}.`;
    case "seats":
      return `Your ${planName} plan allows up to ${limit} ${limit === 1 ? "seat" : "seats"}.`;
    case "repos":
      return `Your ${planName} plan allows up to ${limit} ${limit === 1 ? "repository" : "repositories"}.`;
    case "workspaces":
      return `Your ${planName} plan allows up to ${limit} ${limit === 1 ? "workspace" : "workspaces"}.`;
    case "tool_calls":
      return `Your ${planName} plan allows up to ${limit.toLocaleString("en-US")} tool calls per month.`;
    case "storage_bytes":
      return `Your ${planName} plan allows up to ${formatStorageBytes(limit)} of storage.`;
    default:
      return `Your ${planName} plan allows up to ${limit} ${resource.replaceAll("_", " ")}.`;
  }
}

function normalizeDenialInput(
  input: LimitDenial | PlanLimitDetails,
  code: "PLAN_LIMIT_REACHED" | "FEATURE_NOT_IN_PLAN",
  message?: string,
): LimitDenial {
  if ("plan_code" in input) {
    return {
      ...input,
      code,
      ...(message ? { message } : {}),
    };
  }
  const planCode: PlanCode =
    input.current_plan === "pro"
      ? "pro_monthly"
      : input.current_plan === "team"
        ? "team_monthly"
        : "free";
  return {
    code,
    resource: input.resource,
    plan_code: planCode,
    used: input.current,
    limit: input.limit,
    current_plan: input.current_plan,
    recommended_plan: input.recommended_plan,
    upgrade_url: input.upgrade_url,
    ...(input.reset_at ? { reset_at: input.reset_at } : {}),
    ...(message ? { message } : {}),
  };
}

export function denialBody(requestId: string, denial: LimitDenial) {
  const currentPlan: PlanTier =
    denial.current_plan ?? PLAN_TIER[denial.plan_code] ?? normalizePlanTier(denial.plan_code);
  const recommendedPlan: PlanCode =
    denial.recommended_plan ?? recommendedPlanFor(currentPlan, denial.resource);
  const upgradeUrl = denial.upgrade_url ?? upgradeUrlFor(recommendedPlan, denial.resource);
  const details: PlanLimitDetails = {
    resource: denial.resource,
    current: denial.used,
    limit: denial.limit,
    current_plan: currentPlan,
    recommended_plan: recommendedPlan,
    upgrade_url: upgradeUrl,
    ...(denial.reset_at ? { reset_at: denial.reset_at } : {}),
  };
  return {
    error: {
      code: denial.code,
      message:
        denial.message ??
        defaultDenialMessage(denial.code, currentPlan, denial.resource, denial.limit),
      details,
      request_id: requestId,
      // Backwards-compatible flat fields for existing callers/tests.
      resource: denial.resource,
      plan_code: denial.plan_code,
      limit: denial.limit,
      used: denial.used,
    },
  };
}

function json402(c: RequestIdContext, denial: LimitDenial): Response {
  const requestId = c.get("requestId") ?? "";
  return new Response(JSON.stringify(denialBody(requestId, denial)), {
    status: 402,
    headers: {
      "content-type": "application/json; charset=UTF-8",
      "cache-control": "no-store",
    },
  });
}

export function planLimitResponse(
  c: RequestIdContext,
  details: LimitDenial | PlanLimitDetails,
  message?: string,
): Response {
  return json402(c, normalizeDenialInput(details, "PLAN_LIMIT_REACHED", message));
}

export function featureNotInPlanResponse(
  c: RequestIdContext,
  details: LimitDenial | PlanLimitDetails,
  message?: string,
): Response {
  return json402(c, normalizeDenialInput(details, "FEATURE_NOT_IN_PLAN", message));
}
