/**
 * UnifiedBudgetService (V14-014):
 * Single authoritative atomic reservation, settlement, refund, and summary layer consolidating
 * `room_budgets`, `room_cost_budgets`, `hosted_runner_runs`, and `v14_budget_reservations`.
 */
import { estimateModelCostCents, isId, type HostedRunnerProviderKind } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { roomAccess } from "./room-access";
import { makeW7MonetaryEventId, prepareW7MonetaryEventInsert } from "./w7-monetary-ledger";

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
  taskId?: string | null;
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
      code:
        "BUDGET_EXCEEDED" | "DUPLICATE_RESERVATION" | "INVALID_INPUT" | "PRICING_REVIEW_REQUIRED";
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

/**
 * Automatic release is disabled: no stale-reservation timeout or release policy was approved.
 * Keep this compatibility hook so callers cannot accidentally reintroduce an auto-refund.
 */
export async function reapStaleBudgetReservations(
  ...args: [env: Env, orgId: string, roomId: string, maxAgeMs?: number]
): Promise<number> {
  void args;
  return 0;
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
    !input.sourceRefId.trim() ||
    input.sourceRefId.length > 512
  ) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "Invalid budget reservation identifiers.",
      reservedCents: 0,
      pricingUnknown: false,
    };
  }

  // Preserve unresolved reservations until an operator reviews them; never auto-release by age.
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
  const pricingUnknown = input.sourceKind === "starter_agent" ? false : estimate.pricingUnknown;
  if (pricingUnknown) {
    const review = prepareW7MonetaryEventInsert(
      env.DB,
      {
        orgId: input.orgId,
        sourceKind: input.sourceKind,
        sourceRefId: input.sourceRefId,
        periodYm: periodKey,
        createdAt: nowIso,
        roomId: input.roomId,
        employeeId: input.employeeId,
        taskId: input.taskId,
        provider: input.provider,
        model: input.model,
        moneyStatus: "manual_review_required",
        estimatedCents: 0,
        reservedCents: 0,
        pricingUnknown: true,
        reasonCode: "MODEL_PRICING_UNKNOWN",
      },
      "EXISTS (SELECT 1 FROM rooms r JOIN organizations o ON o.id = r.org_id WHERE r.id = ? AND r.org_id = ? AND r.status = 'active' AND o.status = 'active')",
      [input.roomId, input.orgId],
      true,
    );
    await review.statement.run();
    return {
      ok: false,
      code: "PRICING_REVIEW_REQUIRED",
      message: "Verified model pricing is required; operator review is required before execution.",
      reservedCents: 0,
      pricingUnknown: true,
    };
  }
  const reservedCents =
    input.explicitEstimatedCents !== undefined
      ? roundCents(input.explicitEstimatedCents)
      : input.sourceKind === "starter_agent"
        ? 0
        : estimate.costCents;
  const reservationId = makeW7MonetaryEventId(input.orgId, input.sourceKind, input.sourceRefId);

  // Check for duplicate reservation first to give an unambiguous error code.
  const existing = await env.DB.prepare(
    `SELECT id, status FROM v14_budget_reservations
     WHERE org_id = ? AND source_kind = ? AND source_ref_id = ?
     UNION ALL
     SELECT event_id AS id, money_status AS status FROM w7_usage_events
     WHERE org_id = ? AND event_kind = 'monetary' AND source_kind = ? AND source_ref_id = ?
     LIMIT 1`,
  )
    .bind(
      input.orgId,
      input.sourceKind,
      input.sourceRefId,
      input.orgId,
      input.sourceKind,
      input.sourceRefId,
    )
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

  const legacyInsertStmt = env.DB.prepare(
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
       SELECT 1 FROM w7_budget_reservations_compat ex
       WHERE ex.org_id = ? AND ex.source_kind = ? AND ex.source_ref_id = ?
     )
     AND NOT EXISTS (
       SELECT 1 FROM room_budgets rb
       WHERE rb.org_id = ? AND rb.room_id = ?
         AND rb.monthly_budget_cents < ROUND(
           ? +
           (SELECT COALESCE(SUM(CASE WHEN status = 'settled' THEN settled_cents ELSE reserved_cents END), 0)
            FROM w7_budget_reservations_compat u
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
              FROM w7_budget_reservations_compat u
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
              FROM w7_budget_reservations_compat u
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
       FROM w7_budget_reservations_compat u
       WHERE u.org_id = ? AND u.period_key = ? AND u.status IN ('reserved', 'settled')
     ) + (
       SELECT COALESCE(SUM(estimated_cost_cents), 0)
       FROM hosted_runner_runs h
       WHERE h.org_id = ? AND h.period_key = ? AND h.status IN ('running', 'completed', 'failed')
         AND h.provider != 'kumiro_starter'
     ) + ? <= ?)
     AND (? IS NULL OR (
       SELECT COALESCE(SUM(CASE WHEN status = 'settled' THEN settled_cents ELSE reserved_cents END), 0)
       FROM w7_budget_reservations_compat u
       WHERE u.org_id = ? AND u.employee_id = ? AND u.period_key = ? AND u.status IN ('reserved', 'settled')
     ) + (
       SELECT COALESCE(SUM(estimated_cost_cents), 0)
       FROM hosted_runner_runs h
       WHERE h.org_id = ? AND h.employee_id = ? AND h.period_key = ? AND h.status IN ('running', 'completed', 'failed')
         AND h.provider != 'kumiro_starter'
     ) + ? <= ?)`,
  ).bind(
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
  );
  const canonicalInsert = prepareW7MonetaryEventInsert(
    env.DB,
    {
      orgId: input.orgId,
      sourceKind: input.sourceKind,
      sourceRefId: input.sourceRefId,
      periodYm: periodKey,
      createdAt: nowIso,
      roomId: input.roomId,
      employeeId: input.employeeId,
      taskId: input.taskId,
      provider: input.provider,
      model: input.model,
      moneyStatus: "reserved",
      estimatedCents: reservedCents,
      reservedCents,
      pricingUnknown,
    },
    "EXISTS (SELECT 1 FROM v14_budget_reservations WHERE id = ? AND org_id = ? AND status = 'reserved')",
    [reservationId, input.orgId],
  );
  let batchResults;
  try {
    batchResults = await env.DB.batch([legacyInsertStmt, canonicalInsert.statement]);
  } catch (error) {
    const duplicate = await env.DB.prepare(
      `SELECT id FROM v14_budget_reservations
       WHERE org_id = ? AND source_kind = ? AND source_ref_id = ?
       UNION ALL
       SELECT event_id AS id FROM w7_usage_events
       WHERE org_id = ? AND event_kind = 'monetary' AND source_kind = ? AND source_ref_id = ?
       LIMIT 1`,
    )
      .bind(
        input.orgId,
        input.sourceKind,
        input.sourceRefId,
        input.orgId,
        input.sourceKind,
        input.sourceRefId,
      )
      .first<{ id: string }>();
    if (duplicate) {
      return {
        ok: false,
        code: "DUPLICATE_RESERVATION",
        message: "Budget reservation already exists for this run.",
        reservedCents,
        pricingUnknown,
      };
    }
    throw error;
  }
  const [insertRes, canonicalInsertRes] = batchResults;

  if (!insertRes) throw new Error("W7_RESERVATION_BATCH_RESULT_MISSING");
  if (!insertRes.meta.changes) {
    // The duplicate predicate is part of the same conditional INSERT. A concurrent
    // reservation can win between the preflight read and this write; re-read the key so
    // callers get the stable idempotency result instead of a false cap error.
    const duplicate = await env.DB.prepare(
      `SELECT id FROM v14_budget_reservations
       WHERE org_id = ? AND source_kind = ? AND source_ref_id = ?
       UNION ALL
       SELECT event_id AS id FROM w7_usage_events
       WHERE org_id = ? AND event_kind = 'monetary' AND source_kind = ? AND source_ref_id = ?
       LIMIT 1`,
    )
      .bind(
        input.orgId,
        input.sourceKind,
        input.sourceRefId,
        input.orgId,
        input.sourceKind,
        input.sourceRefId,
      )
      .first<{ id: string }>();
    if (duplicate) {
      return {
        ok: false,
        code: "DUPLICATE_RESERVATION",
        message: "Budget reservation already exists for this run.",
        reservedCents,
        pricingUnknown,
      };
    }
    return {
      ok: false,
      code: "BUDGET_EXCEEDED",
      message: "Room, agent, or organization monthly budget cap would be exceeded.",
      reservedCents,
      pricingUnknown,
    };
  }

  if (!canonicalInsertRes?.meta.changes) {
    throw new Error("W7_CANONICAL_RESERVATION_WRITE_FAILED");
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
): Promise<{ ok: boolean; settledCents: number; pricingUnknown: boolean; overage: boolean }> {
  const canonicalRow = await env.DB.prepare(
    `SELECT event_id AS id, provider, model, source_kind, source_ref_id,
            reserved_cents, COALESCE(accepted_cents, 0) AS settled_cents,
            requested_cents, COALESCE(prompt_tokens, 0) AS prompt_tokens,
            COALESCE(completion_tokens, 0) AS completion_tokens, pricing_unknown,
            CASE WHEN money_status = 'settlement_review_required' THEN 'settled' ELSE money_status END AS status,
            room_id, employee_id, period_ym AS period_key
     FROM w7_usage_events
     WHERE event_id = ? AND org_id = ? AND event_kind = 'monetary'
     LIMIT 1`,
  )
    .bind(input.reservationId, input.orgId)
    .first<{
      id: string;
      provider: string;
      model: string;
      source_kind: BudgetSourceKind;
      source_ref_id: string;
      reserved_cents: number;
      settled_cents: number;
      requested_cents: number | null;
      prompt_tokens: number;
      completion_tokens: number;
      pricing_unknown: number;
      status: string;
      room_id: string;
      employee_id: string;
      period_key: string;
    }>();
  const row =
    canonicalRow ??
    (await env.DB.prepare(
      `SELECT id, provider, model, source_kind, source_ref_id, reserved_cents, settled_cents,
              prompt_tokens, completion_tokens, pricing_unknown, status,
              room_id, employee_id, period_key, NULL AS requested_cents
       FROM v14_budget_reservations
       WHERE id = ? AND org_id = ?
       LIMIT 1`,
    )
      .bind(input.reservationId, input.orgId)
      .first<{
        id: string;
        provider: string;
        model: string;
        source_kind: BudgetSourceKind;
        source_ref_id: string;
        reserved_cents: number;
        settled_cents: number;
        requested_cents: number | null;
        prompt_tokens: number;
        completion_tokens: number;
        pricing_unknown: number;
        status: string;
        room_id: string;
        employee_id: string;
        period_key: string;
      }>());
  if (!row) {
    return { ok: false, settledCents: 0, pricingUnknown: false, overage: false };
  }

  const pt = safeNonNegInt(input.promptTokens);
  const ct = safeNonNegInt(input.completionTokens);
  const est = estimateModelCostCents(toProviderKind(row.provider), row.model, pt, ct);
  const requestedCents =
    input.actualCents !== undefined
      ? roundCents(input.actualCents)
      : row.source_kind === "starter_agent"
        ? 0
        : est.costCents;
  if (row.status === "settled") {
    const settledCents = Math.max(0, Number(row.settled_cents) || 0);
    const sameUsage = pt === row.prompt_tokens && ct === row.completion_tokens;
    if (!sameUsage) {
      return {
        ok: false,
        settledCents,
        pricingUnknown: Boolean(row.pricing_unknown),
        overage: false,
      };
    }
    return {
      ok: true,
      settledCents,
      pricingUnknown: Boolean(row.pricing_unknown),
      overage: (row.requested_cents ?? requestedCents) > settledCents,
    };
  }
  if (row.status !== "reserved") {
    return { ok: false, settledCents: 0, pricingUnknown: false, overage: false };
  }
  // A caller may not turn a reservation into an unbounded charge. Reconcile against the
  // reservation and current guardrails; excess is retained as an explicit overage state for
  // audit/retry handling instead of silently charging it or pretending it was settled.
  const [roomCap, costCaps, employeeCap, committed] = await Promise.all([
    env.DB.prepare(
      `SELECT monthly_budget_cents FROM room_budgets WHERE org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(input.orgId, row.room_id)
      .first<{ monthly_budget_cents: number }>(),
    env.DB.prepare(
      `SELECT employee_id, monthly_limit_cents, month_key, spent_month_cents
       FROM room_cost_budgets
       WHERE org_id = ? AND room_id = ? AND employee_id IN ('*', ?)`,
    )
      .bind(input.orgId, row.room_id, row.employee_id)
      .all<{
        employee_id: string;
        monthly_limit_cents: number;
        month_key: string;
        spent_month_cents: number;
      }>(),
    env.DB.prepare(
      `SELECT monthly_budget_cents FROM hosted_agent_runners
       WHERE org_id = ? AND employee_id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(input.orgId, row.employee_id)
      .first<{ monthly_budget_cents: number }>(),
    env.DB.prepare(
      `SELECT
         COALESCE((SELECT SUM(CASE WHEN status = 'settled' THEN settled_cents ELSE reserved_cents END)
           FROM w7_budget_reservations_compat
           WHERE org_id = ? AND room_id = ? AND period_key = ? AND id != ?
             AND status IN ('reserved', 'settled')), 0) AS room_committed,
         COALESCE((SELECT SUM(CASE WHEN status = 'settled' THEN settled_cents ELSE reserved_cents END)
           FROM w7_budget_reservations_compat
           WHERE org_id = ? AND employee_id = ? AND period_key = ? AND id != ?
             AND status IN ('reserved', 'settled')), 0) AS employee_committed`,
    )
      .bind(
        input.orgId,
        row.room_id,
        row.period_key,
        input.reservationId,
        input.orgId,
        row.employee_id,
        row.period_key,
        input.reservationId,
      )
      .first<{ room_committed: number; employee_committed: number }>(),
  ]);
  const roomRemaining =
    roomCap && roomCap.monthly_budget_cents > 0
      ? Math.max(0, roomCap.monthly_budget_cents - Number(committed?.room_committed ?? 0))
      : Number.POSITIVE_INFINITY;
  const employeeRemaining =
    employeeCap && employeeCap.monthly_budget_cents > 0
      ? Math.max(0, employeeCap.monthly_budget_cents - Number(committed?.employee_committed ?? 0))
      : Number.POSITIVE_INFINITY;
  const costGuardRemaining =
    (costCaps.results ?? []).filter(
      (c) =>
        c.month_key === row.period_key &&
        typeof c.monthly_limit_cents === "number" &&
        Number.isFinite(c.monthly_limit_cents) &&
        c.monthly_limit_cents > 0,
    ).length > 0
      ? Math.min(
          ...(costCaps.results ?? [])
            .filter(
              (c) =>
                c.month_key === row.period_key &&
                typeof c.monthly_limit_cents === "number" &&
                Number.isFinite(c.monthly_limit_cents) &&
                c.monthly_limit_cents > 0,
            )
            .map((c) =>
              Math.max(
                0,
                c.monthly_limit_cents -
                  Number(
                    c.employee_id === "*"
                      ? committed?.room_committed
                      : committed?.employee_committed,
                  ),
              ),
            ),
        )
      : Number.POSITIVE_INFINITY;
  const settledCents = Math.min(
    requestedCents,
    Math.max(0, Number(row.reserved_cents) || 0),
    roomRemaining,
    employeeRemaining,
    costGuardRemaining,
  );
  const overage = requestedCents > settledCents;
  const nowIso = new Date().toISOString();
  const pricingUnknown =
    row.source_kind === "starter_agent"
      ? false
      : Boolean(row.pricing_unknown) || est.pricingUnknown;
  const moneyStatus = overage ? "settlement_review_required" : "settled";
  const legacyUpdateStmt = env.DB.prepare(
    `UPDATE v14_budget_reservations
     SET status = 'settled', settled_cents = ?, prompt_tokens = ?, completion_tokens = ?,
         pricing_unknown = ?, updated_at = ?
     WHERE id = ? AND org_id = ? AND status = 'reserved'`,
  ).bind(settledCents, pt, ct, pricingUnknown ? 1 : 0, nowIso, input.reservationId, input.orgId);
  let settlementChanges: number;
  if (canonicalRow) {
    const canonicalUpdateStmt = env.DB.prepare(
      `UPDATE w7_usage_events
       SET money_status = ?, requested_cents = ?, accepted_cents = ?, overage_cents = ?,
           prompt_tokens = ?, completion_tokens = ?, pricing_unknown = ?,
           reason_code = ?, money_updated_at = ?
       WHERE event_id = ? AND org_id = ? AND event_kind = 'monetary' AND money_status = 'reserved'`,
    ).bind(
      moneyStatus,
      requestedCents,
      settledCents,
      Math.max(0, requestedCents - settledCents),
      pt,
      ct,
      pricingUnknown ? 1 : 0,
      overage ? "BUDGET_OVERAGE_REVIEW_REQUIRED" : null,
      nowIso,
      canonicalRow.id,
      input.orgId,
    );
    const [canonicalResult, legacyResult] = await env.DB.batch([
      canonicalUpdateStmt,
      legacyUpdateStmt,
    ]);
    settlementChanges = Number(canonicalResult?.meta.changes ?? 0);
    if (settlementChanges && !legacyResult?.meta.changes) {
      // A canonical-only source is valid; older reservation mirrors may already be absent.
      settlementChanges = 1;
    }
  } else {
    if (row.source_ref_id.length > 512) {
      return { ok: false, settledCents, pricingUnknown, overage: true };
    }
    const canonicalInsert = prepareW7MonetaryEventInsert(
      env.DB,
      {
        orgId: input.orgId,
        sourceKind: row.source_kind,
        sourceRefId: row.source_ref_id,
        periodYm: row.period_key,
        createdAt: nowIso,
        roomId: row.room_id,
        employeeId: row.employee_id,
        provider: row.provider,
        model: row.model,
        moneyStatus,
        estimatedCents: Number(row.reserved_cents) || 0,
        reservedCents: Number(row.reserved_cents) || 0,
        requestedCents,
        acceptedCents: settledCents,
        overageCents: Math.max(0, requestedCents - settledCents),
        promptTokens: pt,
        completionTokens: ct,
        pricingUnknown,
        reasonCode: overage ? "BUDGET_OVERAGE_REVIEW_REQUIRED" : null,
        moneyUpdatedAt: nowIso,
      },
      "EXISTS (SELECT 1 FROM v14_budget_reservations WHERE id = ? AND org_id = ? AND status = 'settled')",
      [input.reservationId, input.orgId],
    );
    const [legacyResult, canonicalResult] = await env.DB.batch([
      legacyUpdateStmt,
      canonicalInsert.statement,
    ]);
    settlementChanges =
      Number(legacyResult?.meta.changes ?? 0) && Number(canonicalResult?.meta.changes ?? 0) ? 1 : 0;
  }

  return {
    ok: Boolean(settlementChanges),
    settledCents,
    pricingUnknown,
    overage,
  };
}

/** Releases an unused budget reservation back to the pool if execution aborted before billing. */
export async function refundUnifiedBudget(
  env: Env,
  orgId: string,
  reservationId: string,
): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const canonical = await env.DB.prepare(
    `SELECT source_kind, source_ref_id, money_status
     FROM w7_usage_events
     WHERE event_id = ? AND org_id = ? AND event_kind = 'monetary'
     LIMIT 1`,
  )
    .bind(reservationId, orgId)
    .first<{ source_kind: BudgetSourceKind; source_ref_id: string; money_status: string }>();
  if (canonical) {
    if (canonical.money_status === "refunded") {
      await env.DB.prepare(
        `UPDATE v14_budget_reservations SET status = 'refunded', settled_cents = 0, updated_at = ?
         WHERE id = ? AND org_id = ? AND status = 'reserved'`,
      )
        .bind(nowIso, reservationId, orgId)
        .run();
      return true;
    }
    if (canonical.money_status !== "reserved") return false;
    const [canonicalResult] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE w7_usage_events
         SET money_status = 'refunded', requested_cents = 0, accepted_cents = 0,
             overage_cents = 0, prompt_tokens = 0, completion_tokens = 0,
             reason_code = 'RESERVATION_REFUNDED', money_updated_at = ?
         WHERE event_id = ? AND org_id = ? AND event_kind = 'monetary' AND money_status = 'reserved'`,
      ).bind(nowIso, reservationId, orgId),
      env.DB.prepare(
        `UPDATE v14_budget_reservations SET status = 'refunded', settled_cents = 0, updated_at = ?
         WHERE id = ? AND org_id = ? AND status = 'reserved'`,
      ).bind(nowIso, reservationId, orgId),
    ]);
    return Boolean(canonicalResult?.meta.changes);
  }

  const legacy = await env.DB.prepare(
    `SELECT org_id, room_id, employee_id, source_kind, source_ref_id, period_key,
            provider, model, pricing_unknown, reserved_cents, status
     FROM v14_budget_reservations WHERE id = ? AND org_id = ? LIMIT 1`,
  )
    .bind(reservationId, orgId)
    .first<{
      org_id: string;
      room_id: string;
      employee_id: string;
      source_kind: BudgetSourceKind;
      source_ref_id: string;
      period_key: string;
      provider: string;
      model: string;
      pricing_unknown: number;
      reserved_cents: number;
      status: string;
    }>();
  if (!legacy) return false;
  if (legacy.status === "refunded") return true;
  if (legacy.status !== "reserved" || legacy.source_ref_id.length > 512) return false;
  const canonicalInsert = prepareW7MonetaryEventInsert(
    env.DB,
    {
      orgId,
      sourceKind: legacy.source_kind,
      sourceRefId: legacy.source_ref_id,
      periodYm: legacy.period_key,
      createdAt: nowIso,
      roomId: legacy.room_id,
      employeeId: legacy.employee_id,
      provider: legacy.provider,
      model: legacy.model,
      moneyStatus: "refunded",
      estimatedCents: Number(legacy.reserved_cents) || 0,
      reservedCents: Number(legacy.reserved_cents) || 0,
      pricingUnknown: Boolean(legacy.pricing_unknown),
      reasonCode: "RESERVATION_REFUNDED",
      moneyUpdatedAt: nowIso,
    },
    "EXISTS (SELECT 1 FROM v14_budget_reservations WHERE id = ? AND org_id = ? AND status = 'refunded')",
    [reservationId, orgId],
  );
  const [legacyResult, canonicalResult] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE v14_budget_reservations SET status = 'refunded', settled_cents = 0, updated_at = ?
       WHERE id = ? AND org_id = ? AND status = 'reserved'`,
    ).bind(nowIso, reservationId, orgId),
    canonicalInsert.statement,
  ]);
  return Boolean(legacyResult?.meta.changes && canonicalResult?.meta.changes);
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
        `SELECT COALESCE(SUM(actual_cents), 0) AS cents
         FROM w7_task_cost_ledger_compat
         WHERE org_id = ? AND room_id = ? AND substr(created_at, 1, 7) = ?`,
      )
        .bind(orgId, roomId, periodKey)
        .first<{ cents: number }>(),
      env.DB.prepare(
        `SELECT source_kind,
                COUNT(*) AS runs,
                ROUND(COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_cents ELSE 0 END), 0), 4) AS reserved_cents,
                ROUND(COALESCE(SUM(CASE WHEN status = 'settled' THEN settled_cents ELSE 0 END), 0), 4) AS settled_cents
         FROM w7_budget_reservations_compat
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
         FROM w7_budget_reservations_compat
         WHERE org_id = ? AND room_id = ? AND period_key = ? AND status IN ('reserved', 'settled')
         GROUP BY employee_id`,
      )
        .bind(orgId, roomId, periodKey)
        .all<{ employee_id: string; runs: number; committed_cents: number }>(),
      env.DB.prepare(
        `SELECT COUNT(*) AS cnt
         FROM w7_budget_reservations_compat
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
