import { isId } from "@ai-company/domain";
import type { Context } from "hono";
import { resolveHttpPrincipal } from "./http-principal";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp, type RoomActor } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";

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
}

export interface CheckAndRecordTaskCostInput {
  orgId: string;
  roomId: string;
  taskId?: string | null;
  employeeId: string;
  provider: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  actualCents?: number;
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
      code: "BUDGET_CAP_REACHED";
      reason: string;
      estimated_cents: number;
      actual_cents: number;
    };

function makeCostId(prefix: "bgt" | "led"): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

function jsonErr(c: Ctx, status: 400 | 402 | 403 | 404, code: string, message: string) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

async function w2RoomAccess(c: Ctx, scope = "room.read"): Promise<Response | RoomActor> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }
  const auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    scope,
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
    },
  );
  const { actorType, actorId } = auth;
  if (auth.decision !== "ALLOW" || !actorType || !actorId) {
    if (auth.reason === "TENANT_BOUNDARY") {
      return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
    }
    if (auth.reason === "SESSION_INVALID") {
      return c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Authentication failed.",
            request_id: c.get("requestId"),
          },
        },
        401,
      );
    }
    return jsonErr(c, 403, "FORBIDDEN", "Permission denied.");
  }

  const row = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner, rr.role,
       EXISTS(SELECT 1 FROM room_memberships m WHERE m.org_id=r.org_id AND m.room_id=r.id AND m.employee_id=? AND m.status='active') AS joined,
       EXISTS(SELECT 1 FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active') AS active,
       (SELECT h.role FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active' LIMIT 1) AS org_role
     FROM rooms r
     JOIN organizations o ON o.id=r.org_id AND o.status='active'
     LEFT JOIN room_roles rr ON rr.org_id=r.org_id AND rr.room_id=r.id AND rr.actor_type=? AND rr.actor_id=?
     WHERE r.org_id=? AND r.id=? AND r.status='active'`,
  )
    .bind(actorId, actorId, actorId, actorType, actorId, orgId, roomId)
    .first<{
      owner: string;
      role: RoomActor["role"] | null;
      joined: number;
      active: number;
      org_role: string | null;
    }>();

  if (!row) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }
  const isOwner = actorType === "human" && (actorId === row.owner || row.org_role === "owner");
  if (actorType === "employee" ? !row.joined : !isOwner && !(row.active && row.role)) {
    return jsonErr(c, 403, "FORBIDDEN", "Actor does not have access to this room.");
  }
  const role: RoomActor["role"] = isOwner ? "owner" : (row.role ?? "member");
  if (role === "agent_readonly" && !["room.read", "task.read", "artifact.read"].includes(scope)) {
    return jsonErr(c, 403, "FORBIDDEN", "Read-only agents cannot perform mutations.");
  }
  const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType,
    actorId,
    action: scope,
    resourceType: "room",
    resourceId: roomId,
  });
  if (permission.decision !== "ALLOW") {
    return jsonErr(c, 403, "FORBIDDEN", "Permission denied.");
  }
  return { orgId, roomId, actorType, actorId, role };
}

function resolvePriceRate(provider: string, model: string): ModelPriceRate {
  const p = provider.trim().toLowerCase();
  const m = model.trim().toLowerCase();
  const combined = `${p}/${m}`;
  if (MODEL_PRICE_RATES[combined]) {
    return MODEL_PRICE_RATES[combined];
  }
  for (const [key, rate] of Object.entries(MODEL_PRICE_RATES)) {
    if (key === "default") continue;
    if (combined.startsWith(key) || m.startsWith(key.split("/")[1] ?? key)) {
      return rate;
    }
  }
  return MODEL_PRICE_RATES.default!;
}

/** Deterministically estimates task LLM cost in integer cents from provider, model, and token counts. */
export function estimateTaskCostCents(input: {
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
}): number {
  const inTokens =
    typeof input.input_tokens === "number" && Number.isFinite(input.input_tokens)
      ? Math.max(0, Math.floor(input.input_tokens))
      : 0;
  const outTokens =
    typeof input.output_tokens === "number" && Number.isFinite(input.output_tokens)
      ? Math.max(0, Math.floor(input.output_tokens))
      : 0;
  if (inTokens === 0 && outTokens === 0) {
    return 0;
  }
  const rate = resolvePriceRate(input.provider, input.model);
  const rawCents =
    (inTokens * rate.inputPer1MCents + outTokens * rate.outputPer1MCents) / 1_000_000;
  return Math.max(1, Math.ceil(rawCents));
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

  const inputTokens = Math.max(0, Math.floor(input.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.floor(input.outputTokens ?? 0));
  const estimatedCents = estimateTaskCostCents({
    provider: input.provider,
    model: input.model,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
  });
  const actualCents =
    input.actualCents !== undefined &&
    Number.isSafeInteger(input.actualCents) &&
    input.actualCents >= 0
      ? input.actualCents
      : estimatedCents;

  const targetKeys = input.employeeId === "*" ? ["*"] : [input.employeeId, "*"];
  const placeholders = targetKeys.map(() => "?").join(", ");

  const existing = await env.DB.prepare(
    `SELECT * FROM room_cost_budgets
     WHERE org_id = ? AND room_id = ? AND employee_id IN (${placeholders})`,
  )
    .bind(input.orgId, input.roomId, ...targetKeys)
    .all<CostBudgetRow>();
  const budgets = existing.results ?? [];

  if (budgets.length > 0) {
    const updated = await env.DB.prepare(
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
         )
       RETURNING employee_id`,
    )
      .bind(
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
      )
      .all<{ employee_id: string }>();

    if ((updated.results ?? []).length === 0) {
      const reason =
        evaluateBudgetBreachReason(budgets, actualCents, dayKey, monthKey) ?? "BUDGET_CAP_REACHED";
      return {
        allowed: false,
        code: "BUDGET_CAP_REACHED",
        reason,
        estimated_cents: estimatedCents,
        actual_cents: actualCents,
      };
    }
  }

  const entry: TaskCostLedgerRow = {
    id: makeCostId("led"),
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
  };

  await env.DB.prepare(
    `INSERT INTO task_cost_ledger (
       id, org_id, room_id, task_id, employee_id, provider, model,
       estimated_cents, actual_cents, input_tokens, output_tokens, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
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
    )
    .run();

  return {
    allowed: true,
    estimated_cents: estimatedCents,
    actual_cents: actualCents,
    ledger_entry: entry,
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

    const estimatedCents = estimateTaskCostCents({
      provider,
      model,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
    });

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
    const breach = evaluateBudgetBreachReason(budgets, estimatedCents, dayKey, monthKey);

    return c.json({
      estimated_cents: estimatedCents,
      allowed: breach === null,
      reason: breach ?? "ALLOWED",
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

    return c.json({ budgets: results ?? [] });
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
    return c.json({ budget });
  });

  app.post("/orgs/:orgId/rooms/:roomId/cost/charge", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await readJsonObj(c);
    const provider = typeof body?.provider === "string" ? body.provider.trim() : "";
    const model = typeof body?.model === "string" ? body.model.trim() : "";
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
      employeeId,
      provider,
      model,
      inputTokens,
      outputTokens,
      ...(actualCentsRaw !== undefined ? { actualCents: actualCentsRaw } : {}),
    });

    if (!result.allowed) {
      return jsonErr(c, 402, result.code, `Budget cap reached: ${result.reason}`);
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
         FROM task_cost_ledger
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
         FROM task_cost_ledger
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
         FROM task_cost_ledger
         WHERE org_id = ? AND room_id = ?
         GROUP BY provider, model
         ORDER BY actual_cents DESC`,
      )
        .bind(actor.orgId, actor.roomId)
        .all(),
      c.env.DB.prepare(
        `SELECT * FROM task_cost_ledger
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
}
