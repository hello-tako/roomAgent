import { isId } from "@ai-company/domain";
import type { Context } from "hono";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";
import { registerV9FinopsKmsV2Routes } from "./v9-finops-kms-v2";
import { makeW7MonetaryEventId, prepareW7MonetaryEventInsert } from "./w7-monetary-ledger";
import { w2RoomAccess } from "./w2-room-access";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

export interface ModelPriceRate {
  inputPer1MCents: number;
  outputPer1MCents: number;
}

export const MODEL_PRICE_RATES: Readonly<Record<string, ModelPriceRate>> = {
  "anthropic/claude-sonnet": { inputPer1MCents: 300, outputPer1MCents: 1500 },
  "openai/gpt-5": { inputPer1MCents: 250, outputPer1MCents: 1000 },
  "google/gemini-2.5-flash": { inputPer1MCents: 15, outputPer1MCents: 60 },
  "google/gemini-2.5-pro": { inputPer1MCents: 125, outputPer1MCents: 1000 },
  "groq/llama": { inputPer1MCents: 10, outputPer1MCents: 20 },
  default: { inputPer1MCents: 100, outputPer1MCents: 400 },
};

export interface CostBudgetRow {
  id: string;
  org_id: string;
  room_id: string;
  employee_id: string;
  monthly_limit_cents: number;
  daily_limit_cents: number;
  per_task_limit_cents: number;
  spent_month_cents: number;
  spent_day_cents: number;
  month_key: string;
  day_key: string;
  updated_by: string;
  updated_at: string;
}

export interface TaskCostLedgerRow {
  id: string;
  org_id: string;
  room_id: string;
  task_id: string | null;
  employee_id: string;
  provider: string;
  model: string;
  estimated_cents: number;
  actual_cents: number;
  input_tokens: number;
  output_tokens: number;
  created_at: string;
  idempotency_key: string | null;
}

export interface CheckAndRecordTaskCostInput {
  orgId: string;
  roomId: string;
  taskId?: string | null;
  employeeId: string;
  provider: string;
  model: string;
  idempotencyKey: string;
  inputTokens?: number;
  outputTokens?: number;
  actualCents?: number;
  enforceFloorEstimated?: boolean;
  nowMs?: number;
}

export type CheckAndRecordTaskCostResult =
  | {
      allowed: true;
      estimated_cents: number;
      actual_cents: number;
      ledger_entry: TaskCostLedgerRow;
    }
  | {
      allowed: false;
      code:
        | "BUDGET_CAP_REACHED"
        | "PRICING_REVIEW_REQUIRED"
        | "IDEMPOTENCY_REQUIRED"
        | "IDEMPOTENCY_CONFLICT";
      reason: string;
      estimated_cents: number;
      actual_cents: number;
    };

function makeCostId(prefix: "bgt"): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

function jsonErr(c: Ctx, status: 400 | 402 | 403 | 404 | 409, code: string, message: string) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function resolvePriceRate(
  provider: string,
  model: string,
): { rate: ModelPriceRate; pricingUnknown: boolean } {
  const p = provider.trim().toLowerCase();
  if (!p || p === "default") {
    return { rate: MODEL_PRICE_RATES.default!, pricingUnknown: true };
  }
  let m = model.trim().toLowerCase();
  if (m.startsWith(`${p}/`)) {
    m = m.slice(p.length + 1);
  }
  const combined = `${p}/${m}`;
  if (MODEL_PRICE_RATES[combined]) {
    return { rate: MODEL_PRICE_RATES[combined]!, pricingUnknown: false };
  }
  for (const [key, rate] of Object.entries(MODEL_PRICE_RATES)) {
    if (key === "default") continue;
    const slashIdx = key.indexOf("/");
    if (slashIdx <= 0) continue;
    const keyProvider = key.slice(0, slashIdx);
    const keyModelPrefix = key.slice(slashIdx + 1);
    if (keyProvider === p && m.startsWith(keyModelPrefix)) {
      return { rate, pricingUnknown: false };
    }
  }
  return { rate: MODEL_PRICE_RATES.default!, pricingUnknown: true };
}

function normalizeBudgetRow(
  row: CostBudgetRow,
  nowIso: string = new Date().toISOString(),
): CostBudgetRow {
  const currentMonthKey = nowIso.slice(0, 7);
  const currentDayKey = nowIso.slice(0, 10);
  return {
    ...row,
    spent_month_cents: row.month_key === currentMonthKey ? row.spent_month_cents : 0,
    spent_day_cents: row.day_key === currentDayKey ? row.spent_day_cents : 0,
  };
}

/** Deterministic cost estimate plus an explicit catalog-coverage signal. */
export function estimateTaskCostDetails(input: {
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
}): { costCents: number; pricingUnknown: boolean } {
  const inTokens =
    typeof input.input_tokens === "number" && Number.isFinite(input.input_tokens)
      ? Math.max(0, Math.floor(input.input_tokens))
      : 0;
  const outTokens =
    typeof input.output_tokens === "number" && Number.isFinite(input.output_tokens)
      ? Math.max(0, Math.floor(input.output_tokens))
      : 0;
  if (inTokens === 0 && outTokens === 0) {
    return { costCents: 0, pricingUnknown: false };
  }
  const { rate, pricingUnknown } = resolvePriceRate(input.provider, input.model);
  const rawCents =
    (inTokens * rate.inputPer1MCents + outTokens * rate.outputPer1MCents) / 1_000_000;
  return { costCents: Math.max(1, Math.ceil(rawCents)), pricingUnknown };
}

/** Deterministically estimates task LLM cost in integer cents from provider, model, and token counts. */
export function estimateTaskCostCents(input: {
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
}): number {
  return estimateTaskCostDetails(input).costCents;
}

function evaluateBudgetBreachReason(
  budgets: CostBudgetRow[],
  cents: number,
  dayKey: string,
  monthKey: string,
): string | null {
  for (const b of budgets) {
    if (cents > b.per_task_limit_cents) {
      return `PER_TASK_LIMIT_EXCEEDED (${b.employee_id})`;
    }
    const effectiveDay = b.day_key === dayKey ? b.spent_day_cents : 0;
    if (effectiveDay + cents > b.daily_limit_cents) {
      return `DAILY_LIMIT_EXCEEDED (${b.employee_id})`;
    }
    const effectiveMonth = b.month_key === monthKey ? b.spent_month_cents : 0;
    if (effectiveMonth + cents > b.monthly_limit_cents) {
      return `MONTHLY_LIMIT_EXCEEDED (${b.employee_id})`;
    }
  }
  return null;
}

async function resolveTaskCostReplay(
  env: Env,
  input: CheckAndRecordTaskCostInput,
  idempotencyKey: string,
  estimatedCents: number,
  actualCents: number,
  inputTokens: number,
  outputTokens: number,
): Promise<CheckAndRecordTaskCostResult | null> {
  const existing = await env.DB.prepare(
    `SELECT * FROM w7_task_cost_ledger_compat WHERE org_id = ? AND idempotency_key = ? LIMIT 1`,
  )
    .bind(input.orgId, idempotencyKey)
    .first<TaskCostLedgerRow>();
  if (existing) {
    const sameCharge =
      existing.room_id === input.roomId &&
      existing.task_id === (input.taskId ?? null) &&
      existing.employee_id === input.employeeId &&
      existing.provider === (input.provider.trim() || "default") &&
      existing.model === (input.model.trim() || "default") &&
      existing.estimated_cents === estimatedCents &&
      existing.actual_cents === actualCents &&
      existing.input_tokens === inputTokens &&
      existing.output_tokens === outputTokens;
    return sameCharge
      ? {
          allowed: true,
          estimated_cents: existing.estimated_cents,
          actual_cents: existing.actual_cents,
          ledger_entry: existing,
        }
      : {
          allowed: false,
          code: "IDEMPOTENCY_CONFLICT",
          reason: "Idempotency key is already bound to a different task-cost charge.",
          estimated_cents: estimatedCents,
          actual_cents: actualCents,
        };
  }

  const existingEvent = await env.DB.prepare(
    `SELECT money_status, room_id, employee_id, task_id, provider, model
     FROM w7_usage_events
     WHERE org_id = ? AND event_kind = 'monetary' AND source_kind = 'task_cost'
       AND source_ref_id = ? LIMIT 1`,
  )
    .bind(input.orgId, idempotencyKey)
    .first<{
      money_status: string;
      room_id: string;
      employee_id: string;
      task_id: string | null;
      provider: string;
      model: string;
    }>();
  if (!existingEvent) return null;
  const sameIdentity =
    existingEvent.room_id === input.roomId &&
    existingEvent.employee_id === input.employeeId &&
    existingEvent.task_id === (input.taskId ?? null) &&
    existingEvent.provider === (input.provider.trim() || "default") &&
    existingEvent.model === (input.model.trim() || "default");
  if (sameIdentity && existingEvent.money_status === "manual_review_required") {
    return {
      allowed: false,
      code: "PRICING_REVIEW_REQUIRED",
      reason: "Verified model pricing is required; operator review is required before charging.",
      estimated_cents: estimatedCents,
      actual_cents: 0,
    };
  }
  return {
    allowed: false,
    code: "IDEMPOTENCY_CONFLICT",
    reason: "Idempotency key is already bound to another monetary event.",
    estimated_cents: estimatedCents,
    actual_cents: actualCents,
  };
}

/**
 * Atomically verifies per-task, daily, and monthly cost limits (with UTC day/month rollover)
 * for both employee-specific and wildcard room budgets, updates accumulators, and logs ledger entry.
 */
export async function checkAndRecordTaskCost(
  env: Env,
  input: CheckAndRecordTaskCostInput,
): Promise<CheckAndRecordTaskCostResult> {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const monthKey = nowIso.slice(0, 7);
  const dayKey = nowIso.slice(0, 10);
  const idempotencyKey =
    typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  if (!idempotencyKey || idempotencyKey.length > 512) {
    return {
      allowed: false,
      code: "IDEMPOTENCY_REQUIRED",
      reason: "A stable caller-supplied idempotency key is required for every W2 charge.",
      estimated_cents: 0,
      actual_cents: 0,
    };
  }

  const inputTokens = Math.max(0, Math.floor(input.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.floor(input.outputTokens ?? 0));
  const estimate = estimateTaskCostDetails({
    provider: input.provider,
    model: input.model,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
  });
  const estimatedCents = estimate.costCents;
  const hasProvidedActual =
    input.actualCents !== undefined &&
    Number.isSafeInteger(input.actualCents) &&
    input.actualCents >= 0;
  const actualCents = input.enforceFloorEstimated
    ? Math.max(estimatedCents, hasProvidedActual ? input.actualCents! : estimatedCents)
    : hasProvidedActual
      ? input.actualCents!
      : estimatedCents;

  const replay = await resolveTaskCostReplay(
    env,
    input,
    idempotencyKey,
    estimatedCents,
    actualCents,
    inputTokens,
    outputTokens,
  );
  if (replay) return replay;

  if (estimate.pricingUnknown) {
    const review = prepareW7MonetaryEventInsert(
      env.DB,
      {
        orgId: input.orgId,
        sourceKind: "task_cost",
        sourceRefId: idempotencyKey,
        periodYm: monthKey,
        createdAt: nowIso,
        roomId: input.roomId,
        employeeId: input.employeeId,
        taskId: input.taskId,
        provider: input.provider.trim() || "default",
        model: input.model.trim() || "default",
        moneyStatus: "manual_review_required",
        estimatedCents,
        reservedCents: 0,
        pricingUnknown: true,
        reasonCode: "MODEL_PRICING_UNKNOWN",
      },
      `EXISTS (
         SELECT 1 FROM rooms r JOIN organizations o ON o.id = r.org_id
         WHERE r.org_id = ? AND r.id = ? AND r.status = 'active' AND o.status = 'active'
       )`,
      [input.orgId, input.roomId],
      true,
    );
    await review.statement.run();
    return {
      allowed: false,
      code: "PRICING_REVIEW_REQUIRED",
      reason: "Verified model pricing is required; operator review is required before charging.",
      estimated_cents: estimatedCents,
      actual_cents: 0,
    };
  }

  const targetKeys = input.employeeId === "*" ? ["*"] : [input.employeeId, "*"];
  const placeholders = targetKeys.map(() => "?").join(", ");

  const entry: TaskCostLedgerRow = {
    id: makeW7MonetaryEventId(input.orgId, "task_cost", idempotencyKey),
    org_id: input.orgId,
    room_id: input.roomId,
    task_id: input.taskId ?? null,
    employee_id: input.employeeId,
    provider: input.provider.trim() || "default",
    model: input.model.trim() || "default",
    estimated_cents: estimatedCents,
    actual_cents: actualCents,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    created_at: nowIso,
    idempotency_key: idempotencyKey,
  };
  const canonicalInsert = prepareW7MonetaryEventInsert(
    env.DB,
    {
      orgId: input.orgId,
      sourceKind: "task_cost",
      sourceRefId: idempotencyKey,
      periodYm: monthKey,
      createdAt: nowIso,
      roomId: input.roomId,
      employeeId: input.employeeId,
      taskId: input.taskId,
      provider: entry.provider,
      model: entry.model,
      moneyStatus: "settled",
      estimatedCents,
      reservedCents: 0,
      requestedCents: actualCents,
      acceptedCents: actualCents,
      overageCents: 0,
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      pricingUnknown: false,
      moneyUpdatedAt: nowIso,
    },
    `EXISTS (
       SELECT 1 FROM task_cost_ledger
       WHERE org_id = ? AND idempotency_key = ?
     )`,
    [input.orgId, idempotencyKey],
  );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existing = await env.DB.prepare(
      `SELECT * FROM room_cost_budgets
       WHERE org_id = ? AND room_id = ? AND employee_id IN (${placeholders})`,
    )
      .bind(input.orgId, input.roomId, ...targetKeys)
      .all<CostBudgetRow>();
    const budgets = existing.results ?? [];

    if (budgets.length > 0) {
      const insertLedgerStmt = env.DB.prepare(
        `INSERT INTO task_cost_ledger (
           id, org_id, room_id, task_id, employee_id, provider, model,
           estimated_cents, actual_cents, input_tokens, output_tokens, created_at, idempotency_key
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM room_cost_budgets b0
           WHERE b0.org_id = ? AND b0.room_id = ? AND b0.employee_id IN (${placeholders})
         )
         AND NOT EXISTS (
           SELECT 1 FROM room_cost_budgets b
           WHERE b.org_id = ?
             AND b.room_id = ?
             AND b.employee_id IN (${placeholders})
             AND (
               ? > b.per_task_limit_cents
               OR (CASE WHEN b.day_key = ? THEN b.spent_day_cents ELSE 0 END) + ? > b.daily_limit_cents
               OR (CASE WHEN b.month_key = ? THEN b.spent_month_cents ELSE 0 END) + ? > b.monthly_limit_cents
             )
         )`,
      ).bind(
        entry.id,
        entry.org_id,
        entry.room_id,
        entry.task_id,
        entry.employee_id,
        entry.provider,
        entry.model,
        entry.estimated_cents,
        entry.actual_cents,
        entry.input_tokens,
        entry.output_tokens,
        entry.created_at,
        entry.idempotency_key,
        input.orgId,
        input.roomId,
        ...targetKeys,
        input.orgId,
        input.roomId,
        ...targetKeys,
        actualCents,
        dayKey,
        actualCents,
        monthKey,
        actualCents,
      );

      const updateBudgetsStmt = env.DB.prepare(
        `UPDATE room_cost_budgets
         SET spent_month_cents = (CASE WHEN month_key = ? THEN spent_month_cents ELSE 0 END) + ?,
             spent_day_cents = (CASE WHEN day_key = ? THEN spent_day_cents ELSE 0 END) + ?,
             month_key = ?,
             day_key = ?,
             updated_at = ?
         WHERE org_id = ?
           AND room_id = ?
           AND employee_id IN (${placeholders})
           AND NOT EXISTS (
             SELECT 1 FROM room_cost_budgets b
             WHERE b.org_id = ?
               AND b.room_id = ?
               AND b.employee_id IN (${placeholders})
               AND (
                 ? > b.per_task_limit_cents
                 OR (CASE WHEN b.day_key = ? THEN b.spent_day_cents ELSE 0 END) + ? > b.daily_limit_cents
                 OR (CASE WHEN b.month_key = ? THEN b.spent_month_cents ELSE 0 END) + ? > b.monthly_limit_cents
               )
           )`,
      ).bind(
        monthKey,
        actualCents,
        dayKey,
        actualCents,
        monthKey,
        dayKey,
        nowIso,
        input.orgId,
        input.roomId,
        ...targetKeys,
        input.orgId,
        input.roomId,
        ...targetKeys,
        actualCents,
        dayKey,
        actualCents,
        monthKey,
        actualCents,
      );

      let batchResults;
      try {
        batchResults = await env.DB.batch([
          insertLedgerStmt,
          updateBudgetsStmt,
          canonicalInsert.statement,
        ]);
      } catch (error) {
        const replayAfterConflict = await resolveTaskCostReplay(
          env,
          input,
          idempotencyKey,
          estimatedCents,
          actualCents,
          inputTokens,
          outputTokens,
        );
        if (replayAfterConflict) return replayAfterConflict;
        throw error;
      }
      const [insertRes, updateRes, canonicalResult] = batchResults;

      if ((updateRes?.meta.changes ?? 0) === 0) {
        if ((insertRes?.meta.changes ?? 0) > 0) {
          await env.DB.batch([
            env.DB.prepare(
              `DELETE FROM w7_usage_events
               WHERE org_id = ? AND event_kind = 'monetary' AND source_kind = 'task_cost'
                 AND source_ref_id = ? AND money_status = 'settled'`,
            ).bind(entry.org_id, idempotencyKey),
            env.DB.prepare(`DELETE FROM task_cost_ledger WHERE id = ? AND org_id = ?`).bind(
              entry.id,
              entry.org_id,
            ),
          ]);
        }
        let reason = evaluateBudgetBreachReason(budgets, actualCents, dayKey, monthKey);
        if (!reason) {
          const fresh = await env.DB.prepare(
            `SELECT * FROM room_cost_budgets
             WHERE org_id = ? AND room_id = ? AND employee_id IN (${placeholders})`,
          )
            .bind(input.orgId, input.roomId, ...targetKeys)
            .all<CostBudgetRow>();
          const freshBudgets = fresh.results ?? [];
          if (freshBudgets.length === 0) {
            continue;
          }
          reason =
            evaluateBudgetBreachReason(freshBudgets, actualCents, dayKey, monthKey) ??
            "BUDGET_CAP_REACHED";
        }
        return {
          allowed: false,
          code: "BUDGET_CAP_REACHED",
          reason,
          estimated_cents: estimatedCents,
          actual_cents: actualCents,
        };
      }

      if (!canonicalResult?.meta.changes) {
        throw new Error("W7_CANONICAL_TASK_COST_WRITE_FAILED");
      }

      return {
        allowed: true,
        estimated_cents: estimatedCents,
        actual_cents: actualCents,
        ledger_entry: entry,
      };
    }

    const insertNoBudgetStmt = env.DB.prepare(
      `INSERT INTO task_cost_ledger (
         id, org_id, room_id, task_id, employee_id, provider, model,
         estimated_cents, actual_cents, input_tokens, output_tokens, created_at, idempotency_key
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM room_cost_budgets b
         WHERE b.org_id = ? AND b.room_id = ? AND b.employee_id IN (${placeholders})
       )`,
    ).bind(
      entry.id,
      entry.org_id,
      entry.room_id,
      entry.task_id,
      entry.employee_id,
      entry.provider,
      entry.model,
      entry.estimated_cents,
      entry.actual_cents,
      entry.input_tokens,
      entry.output_tokens,
      entry.created_at,
      entry.idempotency_key,
      input.orgId,
      input.roomId,
      ...targetKeys,
    );

    let noBudgetResults;
    try {
      noBudgetResults = await env.DB.batch([insertNoBudgetStmt, canonicalInsert.statement]);
    } catch (error) {
      const replayAfterConflict = await resolveTaskCostReplay(
        env,
        input,
        idempotencyKey,
        estimatedCents,
        actualCents,
        inputTokens,
        outputTokens,
      );
      if (replayAfterConflict) return replayAfterConflict;
      throw error;
    }
    const [insertedNoBudget, canonicalResult] = noBudgetResults;

    if (!insertedNoBudget || !canonicalResult) {
      throw new Error("W2_COST_BATCH_RESULT_MISSING");
    }
    if ((insertedNoBudget.meta.changes ?? 0) > 0) {
      if (!canonicalResult.meta.changes) {
        throw new Error("W7_CANONICAL_TASK_COST_WRITE_FAILED");
      }
      return {
        allowed: true,
        estimated_cents: estimatedCents,
        actual_cents: actualCents,
        ledger_entry: entry,
      };
    }
  }

  return {
    allowed: false,
    code: "BUDGET_CAP_REACHED",
    reason: "BUDGET_CAP_REACHED",
    estimated_cents: estimatedCents,
    actual_cents: actualCents,
  };
}

/** Registers Wave W2 cost guard routes under /orgs/:orgId/rooms/:roomId/cost/*. */
export function registerW2CostGuardRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("W2_COST_GUARD_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/cost/*", flag);

  app.post("/orgs/:orgId/rooms/:roomId/cost/estimate", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const body = await readJsonObj(c);
    const provider = typeof body?.provider === "string" ? body.provider.trim() : "";
    const model = typeof body?.model === "string" ? body.model.trim() : "";
    const inputTokens = body?.input_tokens;
    const outputTokens = body?.output_tokens;
    const employeeIdRaw =
      body?.employee_id === undefined
        ? actor.actorType === "employee"
          ? actor.actorId
          : "*"
        : body.employee_id;

    if (
      !provider ||
      !model ||
      typeof inputTokens !== "number" ||
      !Number.isSafeInteger(inputTokens) ||
      inputTokens < 0 ||
      typeof outputTokens !== "number" ||
      !Number.isSafeInteger(outputTokens) ||
      outputTokens < 0 ||
      typeof employeeIdRaw !== "string" ||
      (employeeIdRaw !== "*" && !isId(employeeIdRaw, "emp"))
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid cost estimate input.");
    }

    const estimate = estimateTaskCostDetails({
      provider,
      model,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
    });
    const estimatedCents = estimate.costCents;

    const nowIso = new Date().toISOString();
    const monthKey = nowIso.slice(0, 7);
    const dayKey = nowIso.slice(0, 10);
    const keys = employeeIdRaw === "*" ? ["*"] : [employeeIdRaw, "*"];
    const placeholders = keys.map(() => "?").join(", ");

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM room_cost_budgets
       WHERE org_id = ? AND room_id = ? AND employee_id IN (${placeholders})`,
    )
      .bind(actor.orgId, actor.roomId, ...keys)
      .all<CostBudgetRow>();

    const budgets = results ?? [];
    const breach = estimate.pricingUnknown
      ? "PRICING_REVIEW_REQUIRED"
      : evaluateBudgetBreachReason(budgets, estimatedCents, dayKey, monthKey);

    return c.json({
      estimated_cents: estimatedCents,
      allowed: breach === null,
      reason: breach ?? "ALLOWED",
      pricing_unknown: estimate.pricingUnknown,
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/cost/budgets", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM room_cost_budgets
       WHERE org_id = ? AND room_id = ?
       ORDER BY employee_id ASC`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<CostBudgetRow>();

    const nowIso = new Date().toISOString();
    return c.json({ budgets: (results ?? []).map((row) => normalizeBudgetRow(row, nowIso)) });
  });

  app.put("/orgs/:orgId/rooms/:roomId/cost/budgets", async (c) => {
    let actor = await w2RoomAccess(c, "organization.policy.manage");
    if (actor instanceof Response && actor.status === 403) {
      actor = await w2RoomAccess(c, "agent.invite");
    }
    if (actor instanceof Response) return actor;
    if (actor.actorType !== "human" || (actor.role !== "owner" && actor.role !== "approver")) {
      return jsonErr(c, 403, "FORBIDDEN", "Owner or approver role is required to manage budgets.");
    }

    const body = await readJsonObj(c);
    const employeeId = body?.employee_id === undefined ? "*" : body.employee_id;
    const monthlyLimit = body?.monthly_limit_cents;
    const dailyLimit = body?.daily_limit_cents;
    const perTaskLimit = body?.per_task_limit_cents;

    if (
      typeof employeeId !== "string" ||
      (employeeId !== "*" && !isId(employeeId, "emp")) ||
      typeof monthlyLimit !== "number" ||
      !Number.isSafeInteger(monthlyLimit) ||
      monthlyLimit < 0 ||
      typeof dailyLimit !== "number" ||
      !Number.isSafeInteger(dailyLimit) ||
      dailyLimit < 0 ||
      typeof perTaskLimit !== "number" ||
      !Number.isSafeInteger(perTaskLimit) ||
      perTaskLimit < 0
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid cost budget parameters.");
    }

    if (employeeId !== "*") {
      const emp = await c.env.DB.prepare(
        `SELECT 1 FROM employees WHERE org_id = ? AND id = ? AND status = 'active'`,
      )
        .bind(actor.orgId, employeeId)
        .first();
      if (!emp) {
        return jsonErr(c, 404, "NOT_FOUND", "Employee was not found in this organization.");
      }
    }

    const nowIso = new Date().toISOString();
    const monthKey = nowIso.slice(0, 7);
    const dayKey = nowIso.slice(0, 10);

    const budget = await c.env.DB.prepare(
      `INSERT INTO room_cost_budgets (
         id, org_id, room_id, employee_id, monthly_limit_cents, daily_limit_cents,
         per_task_limit_cents, spent_month_cents, spent_day_cents, month_key, day_key,
         updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
       ON CONFLICT(org_id, room_id, employee_id) DO UPDATE SET
         monthly_limit_cents = excluded.monthly_limit_cents,
         daily_limit_cents = excluded.daily_limit_cents,
         per_task_limit_cents = excluded.per_task_limit_cents,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at
       RETURNING *`,
    )
      .bind(
        makeCostId("bgt"),
        actor.orgId,
        actor.roomId,
        employeeId,
        monthlyLimit,
        dailyLimit,
        perTaskLimit,
        monthKey,
        dayKey,
        actor.actorId,
        nowIso,
      )
      .first<CostBudgetRow>();

    await recordRoomActivity(c.env.DB, actor, "cost_budget.updated", employeeId);
    return c.json({ budget: budget ? normalizeBudgetRow(budget, nowIso) : null });
  });

  app.post("/orgs/:orgId/rooms/:roomId/cost/charge", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await readJsonObj(c);
    const provider = typeof body?.provider === "string" ? body.provider.trim() : "";
    const model = typeof body?.model === "string" ? body.model.trim() : "";
    const idempotencyKey =
      typeof body?.idempotency_key === "string" ? body.idempotency_key.trim() : "";
    const taskId = body?.task_id ?? null;
    const inputTokens = body?.input_tokens ?? 0;
    const outputTokens = body?.output_tokens ?? 0;
    const actualCentsRaw = body?.actual_cents;
    const employeeId =
      body?.employee_id === undefined
        ? actor.actorType === "employee"
          ? actor.actorId
          : "*"
        : body.employee_id;

    if (!idempotencyKey || idempotencyKey.length > 512) {
      return jsonErr(
        c,
        400,
        "IDEMPOTENCY_REQUIRED",
        "A stable idempotency_key is required for every cost charge.",
      );
    }

    if (
      !provider ||
      !model ||
      (taskId !== null && (typeof taskId !== "string" || !isId(taskId, "task"))) ||
      typeof employeeId !== "string" ||
      (employeeId !== "*" && !isId(employeeId, "emp")) ||
      typeof inputTokens !== "number" ||
      !Number.isSafeInteger(inputTokens) ||
      inputTokens < 0 ||
      typeof outputTokens !== "number" ||
      !Number.isSafeInteger(outputTokens) ||
      outputTokens < 0 ||
      (actualCentsRaw !== undefined &&
        (typeof actualCentsRaw !== "number" ||
          !Number.isSafeInteger(actualCentsRaw) ||
          actualCentsRaw < 0))
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid cost charge payload.");
    }

    if (actor.actorType === "employee" && employeeId !== actor.actorId) {
      return jsonErr(c, 403, "FORBIDDEN", "Agents can only charge cost to their own identity.");
    }

    if (employeeId !== "*") {
      const emp = await c.env.DB.prepare(`SELECT 1 FROM employees WHERE org_id = ? AND id = ?`)
        .bind(actor.orgId, employeeId)
        .first();
      if (!emp) {
        return jsonErr(c, 404, "NOT_FOUND", "Employee was not found in this organization.");
      }
    }

    if (taskId) {
      const task = await c.env.DB.prepare(
        `SELECT 1 FROM tasks WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(actor.orgId, actor.roomId, taskId)
        .first();
      if (!task) {
        return jsonErr(c, 404, "NOT_FOUND", "Task was not found in this room.");
      }
    }

    const result = await checkAndRecordTaskCost(c.env, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      taskId,
      idempotencyKey,
      employeeId,
      provider,
      model,
      inputTokens,
      outputTokens,
      enforceFloorEstimated: true,
      ...(actualCentsRaw !== undefined ? { actualCents: actualCentsRaw } : {}),
    });

    if (!result.allowed) {
      const status = result.code === "IDEMPOTENCY_CONFLICT" ? 409 : 402;
      const message =
        result.code === "PRICING_REVIEW_REQUIRED"
          ? result.reason
          : result.code === "IDEMPOTENCY_CONFLICT"
            ? result.reason
            : `Budget cap reached: ${result.reason}`;
      return jsonErr(c, status, result.code, message);
    }

    return c.json(
      {
        estimated_cents: result.estimated_cents,
        actual_cents: result.actual_cents,
        ledger_entry: result.ledger_entry,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/rooms/:roomId/cost/report", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const [totals, byTask, byProvider, entries] = await Promise.all([
      c.env.DB.prepare(
        `SELECT COUNT(*) AS runs,
                COALESCE(SUM(estimated_cents), 0) AS total_estimated_cents,
                COALESCE(SUM(actual_cents), 0) AS total_actual_cents,
                COALESCE(SUM(input_tokens), 0) AS total_input_tokens,
                COALESCE(SUM(output_tokens), 0) AS total_output_tokens
         FROM w7_task_cost_ledger_compat
         WHERE org_id = ? AND room_id = ?`,
      )
        .bind(actor.orgId, actor.roomId)
        .first(),
      c.env.DB.prepare(
        `SELECT task_id,
                COUNT(*) AS runs,
                COALESCE(SUM(estimated_cents), 0) AS estimated_cents,
                COALESCE(SUM(actual_cents), 0) AS actual_cents,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens
         FROM w7_task_cost_ledger_compat
         WHERE org_id = ? AND room_id = ?
         GROUP BY task_id
         ORDER BY actual_cents DESC`,
      )
        .bind(actor.orgId, actor.roomId)
        .all(),
      c.env.DB.prepare(
        `SELECT provider,
                model,
                COUNT(*) AS runs,
                COALESCE(SUM(estimated_cents), 0) AS estimated_cents,
                COALESCE(SUM(actual_cents), 0) AS actual_cents,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens
         FROM w7_task_cost_ledger_compat
         WHERE org_id = ? AND room_id = ?
         GROUP BY provider, model
         ORDER BY actual_cents DESC`,
      )
        .bind(actor.orgId, actor.roomId)
        .all(),
      c.env.DB.prepare(
        `SELECT * FROM w7_task_cost_ledger_compat
         WHERE org_id = ? AND room_id = ?
         ORDER BY created_at DESC
         LIMIT 100`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<TaskCostLedgerRow>(),
    ]);

    return c.json({
      total: totals ?? {
        runs: 0,
        total_estimated_cents: 0,
        total_actual_cents: 0,
        total_input_tokens: 0,
        total_output_tokens: 0,
      },
      by_task: byTask.results ?? [],
      by_provider: byProvider.results ?? [],
      entries: entries.results ?? [],
    });
  });

  registerV9FinopsKmsV2Routes(app);
}
