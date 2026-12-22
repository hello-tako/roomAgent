/**
 * UnifiedBudgetService (V14-014):
 * Single authoritative atomic reservation, settlement, refund, and summary layer consolidating
 * `room_budgets`, `room_cost_budgets`, `hosted_runner_runs`, and `v14_budget_reservations`.
 */
import { estimateModelCostCents, isId, type HostedRunnerProviderKind } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { makeG2Id } from "./push-queue";
import { roomAccess } from "./room-access";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export type BudgetSourceKind =
  "hosted_runner" | "agent_turn" | "starter_agent" | "sandbox" | "web_search";

export interface ReserveBudgetInput {
  orgId: string;
  roomId: string;
  employeeId: string;
  sourceKind: BudgetSourceKind;
  sourceRefId: string;
  provider: HostedRunnerProviderKind | string;
  model: string;
  estimatedPromptTokens?: number;
  estimatedCompletionTokens?: number;
  explicitEstimatedCents?: number;
  maxOrgMonthlyBudgetCents?: number | null;
  maxEmployeeMonthlyBudgetCents?: number | null;
  periodKey?: string;
}

export type ReserveBudgetOutcome =
  | {
      ok: true;
      reservationId: string;
      reservedCents: number;
      pricingUnknown: boolean;
      periodKey: string;
    }
  | {
      ok: false;
      code: "BUDGET_EXCEEDED" | "DUPLICATE_RESERVATION" | "INVALID_INPUT";
      message: string;
      reservedCents: number;
      pricingUnknown: boolean;
    };

export interface SettleBudgetInput {
  orgId: string;
  reservationId: string;
  promptTokens: number;
  completionTokens: number;
  actualCents?: number;
}

export interface UnifiedRoomBudgetSummary {
  org_id: string;
  room_id: string;
  period_key: string;
  monthly_budget_cents: number | null;
  approval_threshold_cents: number | null;
  daily_limit_cents: number | null;
  cost_guard_monthly_limit_cents: number | null;
  hosted_runner_cents: number;
  task_cost_ledger_cents: number;
  reserved_cents: number;
  settled_cents: number;
  total_committed_cents: number;
  remaining_cents: number | null;
  pricing_unknown_runs: number;
  by_source: Array<{
    source_kind: string;
    runs: number;
    reserved_cents: number;
    settled_cents: number;
  }>;
  by_employee: Array<{
    employee_id: string;
    runs: number;
    committed_cents: number;
  }>;
}

function toProviderKind(provider: string): HostedRunnerProviderKind {
  if (provider === "openai" || provider === "anthropic" || provider === "gemini") {
    return provider;
  }
  return "openai_compatible";
}

function roundCents(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Number(value.toFixed(4));
}

function safeNonNegInt(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

const DEFAULT_STALE_RESERVATION_MS = 10 * 60_000;

/**
 * Refunds stale `'reserved'` rows older than `maxAgeMs` so Worker crashes or killed turns
 * never permanently lock a room's spending budget.
 */
export async function reapStaleBudgetReservations(
  env: Env,
  orgId: string,
  roomId: string,
  maxAgeMs = DEFAULT_STALE_RESERVATION_MS,
): Promise<number> {
  const safeAgeMs =
    Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : DEFAULT_STALE_RESERVATION_MS;
  const nowIso = new Date().toISOString();
  const cutoffIso = new Date(Date.now() - safeAgeMs).toISOString();
  const res = await env.DB.prepare(
    `UPDATE v14_budget_reservations
     SET status = 'refunded', settled_cents = 0, updated_at = ?
     WHERE org_id = ? AND room_id = ? AND status = 'reserved' AND created_at <= ?`,
  )
    .bind(nowIso, orgId, roomId, cutoffIso)
    .run();
  return Number(res.meta.changes ?? 0);
}

/**
 * Atomically reserves budget against room (`room_budgets` + `room_cost_budgets`), org,
 * and per-employee caps using a single conditional D1 write so concurrent executions
 * cannot race past spending limits.
 */
export async function reserveUnifiedBudget(
  env: Env,
  input: ReserveBudgetInput,
): Promise<ReserveBudgetOutcome> {
  if (
    !isId(input.orgId, "org") ||
    !isId(input.roomId, "room") ||
    !isId(input.employeeId, "emp") ||
    !input.sourceRefId.trim()
  ) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "Invalid budget reservation identifiers.",
      reservedCents: 0,
      pricingUnknown: false,
    };
  }

  // Reap any orphaned reservations older than 10 minutes before evaluating caps.
  await reapStaleBudgetReservations(env, input.orgId, input.roomId).catch(() => 0);

  const nowIso = new Date().toISOString();
  const periodKey = input.periodKey ?? nowIso.slice(0, 7);
  const dayKey = nowIso.slice(0, 10);
  const estimate = estimateModelCostCents(
    toProviderKind(input.provider),
    input.model,
    safeNonNegInt(input.estimatedPromptTokens),
    safeNonNegInt(input.estimatedCompletionTokens),
  );
  if (
    input.explicitEstimatedCents !== undefined &&
    (!Number.isFinite(input.explicitEstimatedCents) || input.explicitEstimatedCents < 0)
  ) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "explicitEstimatedCents must be a finite non-negative number.",
      reservedCents: 0,
      pricingUnknown: false,
    };
  }
  const reservedCents =
    input.explicitEstimatedCents !== undefined
      ? roundCents(input.explicitEstimatedCents)
      : input.sourceKind === "starter_agent"
        ? 0
        : estimate.costCents;
  const pricingUnknown = input.sourceKind === "starter_agent" ? false : estimate.pricingUnknown;
  const reservationId = makeG2Id("bres");

  // Check for duplicate reservation first to give an unambiguous error code.
  const existing = await env.DB.prepare(
    `SELECT id, status FROM v14_budget_reservations
     WHERE org_id = ? AND source_kind = ? AND source_ref_id = ?
     LIMIT 1`,
  )
    .bind(input.orgId, input.sourceKind, input.sourceRefId)
    .first<{ id: string; status: string }>();
  if (existing) {
    return {
      ok: false,
      code: "DUPLICATE_RESERVATION",
      message: "Budget reservation already exists for this run.",
      reservedCents,
      pricingUnknown,
    };
  }

  const orgCap =
    typeof input.maxOrgMonthlyBudgetCents === "number" &&
    Number.isFinite(input.maxOrgMonthlyBudgetCents)
      ? Math.max(0, input.maxOrgMonthlyBudgetCents)
      : null;
  const empCap =
    typeof input.maxEmployeeMonthlyBudgetCents === "number" &&
    Number.isFinite(input.maxEmployeeMonthlyBudgetCents)
      ? Math.max(0, input.maxEmployeeMonthlyBudgetCents)
      : null;

  const insertRes = await env.DB.prepare(
    `INSERT INTO v14_budget_reservations (
       id, org_id, room_id, employee_id, source_kind, source_ref_id,
       period_key, provider, model, pricing_unknown,
       reserved_cents, settled_cents, prompt_tokens, completion_tokens,
       status, created_at, updated_at
     )
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 'reserved', ?, ?
     WHERE EXISTS (
       SELECT 1 FROM rooms r
       JOIN organizations o ON o.id = r.org_id
       WHERE r.org_id = ? AND r.id = ? AND r.status = 'active' AND o.status = 'active'
     )
     AND NOT EXISTS (
       SELECT 1 FROM v14_budget_reservations ex
       WHERE ex.org_id = ? AND ex.source_kind = ? AND ex.source_ref_id = ?
     )
     AND NOT EXISTS (
       SELECT 1 FROM room_budgets rb
       WHERE rb.org_id = ? AND rb.room_id = ?
         AND rb.monthly_budget_cents < ROUND(
           ? +
           (SELECT COALESCE(SUM(CASE WHEN status = 'settled' THEN settled_cents ELSE reserved_cents END), 0)
            FROM v14_budget_reservations u
            WHERE u.org_id = rb.org_id AND u.room_id = rb.room_id
              AND u.period_key = ? AND u.status IN ('reserved', 'settled')) +
           (SELECT COALESCE(SUM(estimated_cost_cents), 0)
            FROM hosted_runner_runs h
            WHERE h.org_id = rb.org_id AND h.room_id = rb.room_id
              AND h.period_key = ? AND h.status IN ('running', 'completed', 'failed')
              AND h.provider != 'kumiro_starter'),
           4
         )
     )
     AND NOT EXISTS (
       SELECT 1 FROM room_cost_budgets cb
       WHERE cb.org_id = ? AND cb.room_id = ? AND cb.employee_id IN ('*', ?)
         AND (
           (cb.per_task_limit_cents > 0 AND cb.per_task_limit_cents < ?)
           OR (cb.daily_limit_cents > 0 AND cb.daily_limit_cents < ROUND(
             ? +
             (CASE WHEN cb.day_key = ? THEN cb.spent_day_cents ELSE 0 END) +
             (SELECT COALESCE(SUM(CASE WHEN status = 'settled' THEN settled_cents ELSE reserved_cents END), 0)
              FROM v14_budget_reservations u
              WHERE u.org_id = cb.org_id AND u.room_id = cb.room_id
                AND (cb.employee_id = '*' OR u.employee_id = cb.employee_id)
                AND substr(u.created_at, 1, 10) = ? AND u.status IN ('reserved', 'settled')) +
             (SELECT COALESCE(SUM(estimated_cost_cents), 0)
              FROM hosted_runner_runs h
              WHERE h.org_id = cb.org_id AND h.room_id = cb.room_id
                AND (cb.employee_id = '*' OR h.employee_id = cb.employee_id)
                AND substr(h.created_at, 1, 10) = ? AND h.status IN ('running', 'completed', 'failed')
                AND h.provider != 'kumiro_starter'),
             4
           ))
           OR (cb.monthly_limit_cents > 0 AND cb.monthly_limit_cents < ROUND(
             ? +
             (CASE WHEN cb.month_key = ? THEN cb.spent_month_cents ELSE 0 END) +
             (SELECT COALESCE(SUM(CASE WHEN status = 'settled' THEN settled_cents ELSE reserved_cents END), 0)
              FROM v14_budget_reservations u
              WHERE u.org_id = cb.org_id AND u.room_id = cb.room_id
                AND (cb.employee_id = '*' OR u.employee_id = cb.employee_id)
                AND u.period_key = ? AND u.status IN ('reserved', 'settled')) +
             (SELECT COALESCE(SUM(estimated_cost_cents), 0)
              FROM hosted_runner_runs h
              WHERE h.org_id = cb.org_id AND h.room_id = cb.room_id
                AND (cb.employee_id = '*' OR h.employee_id = cb.employee_id)
                AND h.period_key = ? AND h.status IN ('running', 'completed', 'failed')
                AND h.provider != 'kumiro_starter'),
             4
           ))
         )
     )
     AND (? IS NULL OR (
       SELECT COALESCE(SUM(CASE WHEN status = 'settled' THEN settled_cents ELSE reserved_cents END), 0)
       FROM v14_budget_reservations u
       WHERE u.org_id = ? AND u.period_key = ? AND u.status IN ('reserved', 'settled')
     ) + (
       SELECT COALESCE(SUM(estimated_cost_cents), 0)
       FROM hosted_runner_runs h
       WHERE h.org_id = ? AND h.period_key = ? AND h.status IN ('running', 'completed', 'failed')
         AND h.provider != 'kumiro_starter'
     ) + ? <= ?)
     AND (? IS NULL OR (
       SELECT COALESCE(SUM(CASE WHEN status = 'settled' THEN settled_cents ELSE reserved_cents END), 0)
       FROM v14_budget_reservations u
       WHERE u.org_id = ? AND u.employee_id = ? AND u.period_key = ? AND u.status IN ('reserved', 'settled')
     ) + (
       SELECT COALESCE(SUM(estimated_cost_cents), 0)
       FROM hosted_runner_runs h
       WHERE h.org_id = ? AND h.employee_id = ? AND h.period_key = ? AND h.status IN ('running', 'completed', 'failed')
         AND h.provider != 'kumiro_starter'
     ) + ? <= ?)`,
  )
    .bind(
      reservationId,
      input.orgId,
      input.roomId,
      input.employeeId,
      input.sourceKind,
      input.sourceRefId,
      periodKey,
      input.provider,
      input.model,
      pricingUnknown ? 1 : 0,
      reservedCents,
      nowIso,
      nowIso,
      // room/org active check
      input.orgId,
      input.roomId,
      // duplicate check
      input.orgId,
      input.sourceKind,
      input.sourceRefId,
      // room_budgets check
      input.orgId,
      input.roomId,
      reservedCents,
      periodKey,
      periodKey,
      // room_cost_budgets check (per_task, daily, monthly)
      input.orgId,
      input.roomId,
      input.employeeId,
      reservedCents,
      reservedCents,
      dayKey,
      dayKey,
      dayKey,
      reservedCents,
      periodKey,
      periodKey,
      periodKey,
      // org cap check
      orgCap,
      input.orgId,
      periodKey,
      input.orgId,
      periodKey,
      reservedCents,
      orgCap ?? 0,
      // employee cap check
      empCap,
      input.orgId,
      input.employeeId,
      periodKey,
      input.orgId,
      input.employeeId,
      periodKey,
      reservedCents,
      empCap ?? 0,
    )
    .run();

  if (!insertRes.meta.changes) {
    return {
      ok: false,
      code: "BUDGET_EXCEEDED",
      message: "Room, agent, or organization monthly budget cap would be exceeded.",
      reservedCents,
      pricingUnknown,
    };
  }

  return {
    ok: true,
    reservationId,
    reservedCents,
    pricingUnknown,
    periodKey,
  };
}

/** Reconciles an active budget reservation with exact prompt/completion token spend. */
export async function settleUnifiedBudget(
  env: Env,
  input: SettleBudgetInput,
): Promise<{ ok: boolean; settledCents: number; pricingUnknown: boolean }> {
  const row = await env.DB.prepare(
    `SELECT provider, model, source_kind, reserved_cents
     FROM v14_budget_reservations
     WHERE id = ? AND org_id = ? AND status = 'reserved'
     LIMIT 1`,
  )
    .bind(input.reservationId, input.orgId)
    .first<{
      provider: string;
      model: string;
      source_kind: BudgetSourceKind;
      reserved_cents: number;
    }>();
  if (!row) {
    return { ok: false, settledCents: 0, pricingUnknown: false };
  }

  const pt = safeNonNegInt(input.promptTokens);
  const ct = safeNonNegInt(input.completionTokens);
  const est = estimateModelCostCents(toProviderKind(row.provider), row.model, pt, ct);
  const settledCents =
    input.actualCents !== undefined
      ? roundCents(input.actualCents)
      : row.source_kind === "starter_agent"
        ? 0
        : est.costCents;
  const nowIso = new Date().toISOString();

  const res = await env.DB.prepare(
    `UPDATE v14_budget_reservations
     SET status = 'settled',
         settled_cents = ?,
         prompt_tokens = ?,
         completion_tokens = ?,
         pricing_unknown = ?,
         updated_at = ?
     WHERE id = ? AND org_id = ? AND status = 'reserved'`,
  )
    .bind(
      settledCents,
      pt,
      ct,
      row.source_kind === "starter_agent" ? 0 : est.pricingUnknown ? 1 : 0,
      nowIso,
      input.reservationId,
      input.orgId,
    )
    .run();

  return {
    ok: Boolean(res.meta.changes),
    settledCents,
    pricingUnknown: row.source_kind === "starter_agent" ? false : est.pricingUnknown,
  };
}

/** Releases an unused budget reservation back to the pool if execution aborted before billing. */
export async function refundUnifiedBudget(
  env: Env,
  orgId: string,
  reservationId: string,
): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const res = await env.DB.prepare(
    `UPDATE v14_budget_reservations
     SET status = 'refunded', settled_cents = 0, updated_at = ?
     WHERE id = ? AND org_id = ? AND status = 'reserved'`,
  )
    .bind(nowIso, reservationId, orgId)
    .run();
  return Boolean(res.meta.changes);
}

/** Returns a single unified cost/budget snapshot across all legacy + V14 spend sources for a room. */
export async function getUnifiedRoomBudgetSummary(
  env: Env,
  orgId: string,
  roomId: string,
  periodKey = new Date().toISOString().slice(0, 7),
): Promise<UnifiedRoomBudgetSummary> {
  await reapStaleBudgetReservations(env, orgId, roomId).catch(() => 0);

  const [roomBudget, costGuard, hostedAgg, ledgerAgg, resSources, resEmployees, unknownCount] =
    await Promise.all([
      env.DB.prepare(
        `SELECT monthly_budget_cents, approval_threshold_cents
         FROM room_budgets
         WHERE org_id = ? AND room_id = ?
         LIMIT 1`,
      )
        .bind(orgId, roomId)
        .first<{ monthly_budget_cents: number; approval_threshold_cents: number | null }>(),
      env.DB.prepare(
        `SELECT daily_limit_cents, monthly_limit_cents, month_key, spent_month_cents
         FROM room_cost_budgets
         WHERE org_id = ? AND room_id = ? AND employee_id = '*'
         LIMIT 1`,
      )
        .bind(orgId, roomId)
        .first<{
          daily_limit_cents: number;
          monthly_limit_cents: number;
          month_key: string;
          spent_month_cents: number;
        }>(),
      env.DB.prepare(
        `SELECT COALESCE(SUM(estimated_cost_cents), 0) AS cents
         FROM hosted_runner_runs
         WHERE org_id = ? AND room_id = ? AND period_key = ?
           AND status IN ('running', 'completed', 'failed')
           AND provider != 'kumiro_starter'`,
      )
        .bind(orgId, roomId, periodKey)
        .first<{ cents: number }>(),
      env.DB.prepare(
        `SELECT COALESCE(SUM(cost_cents), 0) AS cents
         FROM task_cost_ledger
         WHERE org_id = ? AND room_id = ? AND substr(created_at, 1, 7) = ?`,
      )
        .bind(orgId, roomId, periodKey)
        .first<{ cents: number }>()
        .catch(() => ({ cents: 0 })),
      env.DB.prepare(
        `SELECT source_kind,
                COUNT(*) AS runs,
                ROUND(COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_cents ELSE 0 END), 0), 4) AS reserved_cents,
                ROUND(COALESCE(SUM(CASE WHEN status = 'settled' THEN settled_cents ELSE 0 END), 0), 4) AS settled_cents
         FROM v14_budget_reservations
         WHERE org_id = ? AND room_id = ? AND period_key = ? AND status IN ('reserved', 'settled')
         GROUP BY source_kind`,
      )
        .bind(orgId, roomId, periodKey)
        .all<{
          source_kind: string;
          runs: number;
          reserved_cents: number;
          settled_cents: number;
        }>(),
      env.DB.prepare(
        `SELECT employee_id,
                COUNT(*) AS runs,
                ROUND(COALESCE(SUM(CASE WHEN status = 'settled' THEN settled_cents ELSE reserved_cents END), 0), 4) AS committed_cents
         FROM v14_budget_reservations
         WHERE org_id = ? AND room_id = ? AND period_key = ? AND status IN ('reserved', 'settled')
         GROUP BY employee_id`,
      )
        .bind(orgId, roomId, periodKey)
        .all<{ employee_id: string; runs: number; committed_cents: number }>(),
      env.DB.prepare(
        `SELECT COUNT(*) AS cnt
         FROM v14_budget_reservations
         WHERE org_id = ? AND room_id = ? AND period_key = ?
           AND status IN ('reserved', 'settled') AND pricing_unknown = 1`,
      )
        .bind(orgId, roomId, periodKey)
        .first<{ cnt: number }>(),
    ]);

  const bySource = resSources.results ?? [];
  const reservedCents = roundCents(bySource.reduce((acc, s) => acc + Number(s.reserved_cents), 0));
  const settledCents = roundCents(bySource.reduce((acc, s) => acc + Number(s.settled_cents), 0));
  const hostedRunnerCents = roundCents(Number(hostedAgg?.cents ?? 0));
  const taskCostLedgerCents = roundCents(Number(ledgerAgg?.cents ?? 0));
  const costGuardMonthSpent =
    costGuard && costGuard.month_key === periodKey
      ? roundCents(Number(costGuard.spent_month_cents ?? 0))
      : 0;
  const effectiveTaskSpend = Math.max(taskCostLedgerCents, costGuardMonthSpent);
  const totalCommitted = roundCents(
    hostedRunnerCents + effectiveTaskSpend + reservedCents + settledCents,
  );
  const rbCap =
    roomBudget && typeof roomBudget.monthly_budget_cents === "number"
      ? roomBudget.monthly_budget_cents
      : null;
  const cgCap =
    costGuard &&
    typeof costGuard.monthly_limit_cents === "number" &&
    costGuard.monthly_limit_cents > 0
      ? costGuard.monthly_limit_cents
      : null;
  const monthlyCap = rbCap !== null && cgCap !== null ? Math.min(rbCap, cgCap) : (rbCap ?? cgCap);

  return {
    org_id: orgId,
    room_id: roomId,
    period_key: periodKey,
    monthly_budget_cents: monthlyCap,
    approval_threshold_cents: roomBudget?.approval_threshold_cents ?? null,
    daily_limit_cents:
      costGuard && costGuard.daily_limit_cents > 0 ? costGuard.daily_limit_cents : null,
    cost_guard_monthly_limit_cents: cgCap,
    hosted_runner_cents: hostedRunnerCents,
    task_cost_ledger_cents: effectiveTaskSpend,
    reserved_cents: reservedCents,
    settled_cents: settledCents,
    total_committed_cents: totalCommitted,
    remaining_cents:
      monthlyCap === null ? null : roundCents(Math.max(0, monthlyCap - totalCommitted)),
    pricing_unknown_runs: Number(unknownCount?.cnt ?? 0),
    by_source: bySource.map((s) => ({
      source_kind: s.source_kind,
      runs: Number(s.runs),
      reserved_cents: roundCents(Number(s.reserved_cents)),
      settled_cents: roundCents(Number(s.settled_cents)),
    })),
    by_employee: (resEmployees.results ?? []).map((e) => ({
      employee_id: e.employee_id,
      runs: Number(e.runs),
      committed_cents: roundCents(Number(e.committed_cents)),
    })),
  };
}

/** Registers unified budget summary route (`GET /orgs/:orgId/rooms/:roomId/budget/unified`). */
export function registerUnifiedBudgetRoutes(app: ApiApp): void {
  app.get("/orgs/:orgId/rooms/:roomId/budget/unified", async (c: Ctx) => {
    const actor = await roomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const periodKey = c.req.query("period_key") ?? new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[012])$/.test(periodKey)) {
      return c.json({ error: { code: "INVALID_INPUT", message: "Invalid period_key." } }, 400);
    }
    const summary = await getUnifiedRoomBudgetSummary(c.env, actor.orgId, actor.roomId, periodKey);
    return c.json(summary);
  });
}
