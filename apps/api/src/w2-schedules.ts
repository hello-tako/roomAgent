import { isId, redactSecrets } from "@ai-company/domain";
import type { Context } from "hono";
import { resolveHttpPrincipal } from "./http-principal";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp, type RoomActor } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { checkAndRecordTaskCost } from "./w2-cost-guard";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const SCHEDULE_ID_RE = /^[a-z]+_[0-9a-f]{32}$/;
const ACTION_KINDS = new Set(["daily_summary", "weekly_report", "custom_prompt"]);

interface RoomScheduleRow {
  id: string;
  org_id: string;
  room_id: string;
  name: string;
  cron_expr: string;
  action_kind: "daily_summary" | "weekly_report" | "custom_prompt";
  prompt: string;
  max_cost_cents: number;
  enabled: number;
  last_run_at: string | null;
  next_run_at: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface RoomScheduleRunRow {
  id: string;
  schedule_id: string;
  org_id: string;
  room_id: string;
  status: "completed" | "skipped_budget" | "failed";
  cost_cents: number;
  summary: string;
  ran_at: string;
}

interface ParsedCronField {
  wildcard: boolean;
  values: Set<number>;
}

export interface ParsedCronExpression {
  minute: ParsedCronField;
  hour: ParsedCronField;
  dom: ParsedCronField;
  month: ParsedCronField;
  dow: ParsedCronField;
}

function makeScheduleId(prefix: "sch" | "srun"): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

function jsonErr(c: Ctx, status: 400 | 401 | 403 | 404 | 409, code: string, message: string) {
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
      return jsonErr(c, 401, "SESSION_INVALID", "Authentication failed.");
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

function parseStrictInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function parseCronField(raw: string, min: number, max: number): ParsedCronField | null {
  if (!raw || raw.length > 100) return null;
  const trimmed = raw.trim();
  if (trimmed === "*") {
    const all = new Set<number>();
    for (let v = min; v <= max; v += 1) all.add(v);
    return { wildcard: true, values: all };
  }

  const values = new Set<number>();
  const parts = trimmed.split(",");
  for (const part of parts) {
    if (!part) return null;
    if (part === "*") {
      for (let v = min; v <= max; v += 1) values.add(v);
      continue;
    }

    const slashParts = part.split("/");
    if (slashParts.length > 2) return null;
    const base = slashParts[0]!;
    const step = slashParts.length === 2 ? parseStrictInt(slashParts[1]!) : 1;
    if (step === null || step < 1 || step > max - min + 1) return null;

    if (base === "*") {
      for (let v = min; v <= max; v += step) values.add(v);
      continue;
    }

    const dashParts = base.split("-");
    if (dashParts.length === 1) {
      if (slashParts.length === 2) return null;
      const single = parseStrictInt(dashParts[0]!);
      if (single === null || single < min || single > max) return null;
      values.add(single);
      continue;
    }
    if (dashParts.length === 2) {
      const start = parseStrictInt(dashParts[0]!);
      const end = parseStrictInt(dashParts[1]!);
      if (start === null || end === null || start < min || end > max || start > end) {
        return null;
      }
      for (let v = start; v <= end; v += step) values.add(v);
      continue;
    }
    return null;
  }

  if (values.size === 0) return null;
  return { wildcard: false, values };
}

/** Parses and strictly validates a 5-field UTC cron expression (min, hour, dom, month, dow). */
export function parseCronExpression(expr: string): ParsedCronExpression | null {
  if (typeof expr !== "string") return null;
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;

  const minute = parseCronField(fields[0]!, 0, 59);
  const hour = parseCronField(fields[1]!, 0, 23);
  const dom = parseCronField(fields[2]!, 1, 31);
  const month = parseCronField(fields[3]!, 1, 12);
  const dow = parseCronField(fields[4]!, 0, 6);
  if (!minute || !hour || !dom || !month || !dow) {
    return null;
  }
  return { minute, hour, dom, month, dow };
}

function dateMatchesCron(date: Date, cron: ParsedCronExpression): boolean {
  if (!cron.month.values.has(date.getUTCMonth() + 1)) return false;
  const domMatch = cron.dom.values.has(date.getUTCDate());
  const dowMatch = cron.dow.values.has(date.getUTCDay());
  if (!cron.dom.wildcard && !cron.dow.wildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

/** Computes the next UTC ISO timestamp strictly after `afterMs` matching a 5-field cron expression. */
export function computeNextCronRunIso(expr: string, afterMs: number): string {
  const cron = parseCronExpression(expr);
  if (!cron) {
    throw new Error("INVALID_CRON_EXPRESSION");
  }

  const startMs = (Math.floor(afterMs / 60_000) + 1) * 60_000;
  const maxMs = startMs + 4 * 366 * 86_400_000;
  let cursorMs = startMs;

  while (cursorMs <= maxMs) {
    const d = new Date(cursorMs);
    if (!dateMatchesCron(d, cron)) {
      const nextDayMs = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth(),
        d.getUTCDate() + 1,
        0,
        0,
        0,
        0,
      );
      cursorMs = nextDayMs;
      continue;
    }
    if (!cron.hour.values.has(d.getUTCHours())) {
      const nextHourMs = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth(),
        d.getUTCDate(),
        d.getUTCHours() + 1,
        0,
        0,
        0,
      );
      cursorMs = nextHourMs;
      continue;
    }
    if (cron.minute.values.has(d.getUTCMinutes())) {
      return d.toISOString();
    }
    cursorMs += 60_000;
  }

  throw new Error("INVALID_CRON_EXPRESSION");
}

function serializeSchedule(row: RoomScheduleRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    name: row.name,
    cron_expr: row.cron_expr,
    action_kind: row.action_kind,
    prompt: row.prompt,
    max_cost_cents: row.max_cost_cents,
    enabled: row.enabled === 1,
    last_run_at: row.last_run_at,
    next_run_at: row.next_run_at,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Executes up to 25 due enabled room schedules, enforcing cost budgets and logging runs/digests. */
export async function runDueRoomSchedules(
  env: Env,
  nowMs: number = Date.now(),
): Promise<{ checked: number; completed: number; skipped_budget: number; failed: number }> {
  if (!isUltraFlagEnabled(env, "W2_SCHEDULES_ENABLED") || !env?.DB) {
    return { checked: 0, completed: 0, skipped_budget: 0, failed: 0 };
  }

  const nowIso = new Date(nowMs).toISOString();
  const dueRes = await env.DB.prepare(
    `SELECT s.*
     FROM room_schedules s
     JOIN rooms r ON r.org_id = s.org_id AND r.id = s.room_id AND r.status = 'active'
     JOIN organizations o ON o.id = s.org_id AND o.status = 'active'
     WHERE s.enabled = 1 AND s.next_run_at <= ?
     ORDER BY s.next_run_at ASC
     LIMIT 25`,
  )
    .bind(nowIso)
    .all<RoomScheduleRow>();

  const schedules = dueRes.results ?? [];
  let completed = 0;
  let skippedBudget = 0;
  let failed = 0;

  for (const s of schedules) {
    let nextRunAt: string;
    try {
      nextRunAt = computeNextCronRunIso(s.cron_expr, nowMs);
    } catch {
      failed += 1;
      await env.DB.prepare(
        `INSERT INTO room_schedule_runs (id, schedule_id, org_id, room_id, status, cost_cents, summary, ran_at)
         VALUES (?, ?, ?, ?, 'failed', 0, 'Invalid cron expression.', ?)`,
      )
        .bind(makeScheduleId("srun"), s.id, s.org_id, s.room_id, nowIso)
        .run();
      continue;
    }

    const claimed = await env.DB.prepare(
      `UPDATE room_schedules
       SET next_run_at = ?, updated_at = ?
       WHERE id = ? AND enabled = 1 AND next_run_at = ?`,
    )
      .bind(nextRunAt, nowIso, s.id, s.next_run_at)
      .run();
    if (!claimed.meta.changes) {
      continue;
    }

    const runCostCents = s.action_kind === "weekly_report" ? 10 : 5;
    if (runCostCents > s.max_cost_cents) {
      skippedBudget += 1;
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO room_schedule_runs (id, schedule_id, org_id, room_id, status, cost_cents, summary, ran_at)
           VALUES (?, ?, ?, ?, 'skipped_budget', 0, ?, ?)`,
        ).bind(
          makeScheduleId("srun"),
          s.id,
          s.org_id,
          s.room_id,
          `Skipped: estimated cost ${runCostCents}c exceeds schedule max_cost_cents (${s.max_cost_cents}c).`,
          nowIso,
        ),
        env.DB.prepare(`UPDATE room_schedules SET last_run_at = ? WHERE id = ?`).bind(nowIso, s.id),
      ]);
      continue;
    }

    if (isUltraFlagEnabled(env, "W2_COST_GUARD_ENABLED")) {
      const costCheck = await checkAndRecordTaskCost(env, {
        orgId: s.org_id,
        roomId: s.room_id,
        employeeId: "*",
        provider: "default",
        model: "default",
        actualCents: runCostCents,
        nowMs,
      });
      if (!costCheck.allowed) {
        skippedBudget += 1;
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO room_schedule_runs (id, schedule_id, org_id, room_id, status, cost_cents, summary, ran_at)
             VALUES (?, ?, ?, ?, 'skipped_budget', 0, ?, ?)`,
          ).bind(
            makeScheduleId("srun"),
            s.id,
            s.org_id,
            s.room_id,
            `Skipped: ${costCheck.reason}`,
            nowIso,
          ),
          env.DB.prepare(`UPDATE room_schedules SET last_run_at = ? WHERE id = ?`).bind(
            nowIso,
            s.id,
          ),
        ]);
        continue;
      }
    }

    try {
      const [taskStats, activityStats] = await Promise.all([
        env.DB.prepare(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN state = 'COMPLETED' THEN 1 ELSE 0 END) AS completed,
                  SUM(CASE WHEN state IN ('QUEUED', 'WORKING', 'REVIEW', 'BLOCKED') THEN 1 ELSE 0 END) AS open_tasks
           FROM tasks WHERE org_id = ? AND room_id = ?`,
        )
          .bind(s.org_id, s.room_id)
          .first<{ total: number; completed: number | null; open_tasks: number | null }>(),
        env.DB.prepare(
          `SELECT COUNT(*) AS recent_events
           FROM room_activity WHERE org_id = ? AND room_id = ?`,
        )
          .bind(s.org_id, s.room_id)
          .first<{ recent_events: number }>(),
      ]);

      const digestBody = redactSecrets(
        `[${s.action_kind}] ${s.name}: ${taskStats?.completed ?? 0}/${taskStats?.total ?? 0} tasks completed (${taskStats?.open_tasks ?? 0} active), ${activityStats?.recent_events ?? 0} room activity events.${s.prompt ? ` Note: ${s.prompt}` : ""}`,
      ).slice(0, 3800);

      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO room_memory (id, org_id, room_id, kind, body, created_by, created_at, command_key)
           VALUES (?, ?, ?, 'summary', ?, ?, ?, ?)`,
        ).bind(
          crypto.randomUUID(),
          s.org_id,
          s.room_id,
          digestBody,
          s.created_by,
          nowIso,
          `w2_sch_${s.id}_${nowMs}`,
        ),
        env.DB.prepare(
          `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(s.org_id, s.room_id, s.created_by, `schedule.${s.action_kind}`, s.id),
        env.DB.prepare(
          `INSERT INTO room_schedule_runs (id, schedule_id, org_id, room_id, status, cost_cents, summary, ran_at)
           VALUES (?, ?, ?, ?, 'completed', ?, ?, ?)`,
        ).bind(
          makeScheduleId("srun"),
          s.id,
          s.org_id,
          s.room_id,
          runCostCents,
          digestBody.slice(0, 500),
          nowIso,
        ),
        env.DB.prepare(`UPDATE room_schedules SET last_run_at = ? WHERE id = ?`).bind(nowIso, s.id),
      ]);
      completed += 1;
    } catch {
      failed += 1;
      await env.DB.prepare(
        `INSERT INTO room_schedule_runs (id, schedule_id, org_id, room_id, status, cost_cents, summary, ran_at)
         VALUES (?, ?, ?, ?, 'failed', 0, 'Schedule execution failed.', ?)`,
      )
        .bind(makeScheduleId("srun"), s.id, s.org_id, s.room_id, nowIso)
        .run();
    }
  }

  return {
    checked: schedules.length,
    completed,
    skipped_budget: skippedBudget,
    failed,
  };
}

/** Registers Wave W2 room schedule CRUD and run-history routes. */
export function registerW2ScheduleRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("W2_SCHEDULES_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/schedules", flag);
  app.use("/orgs/:orgId/rooms/:roomId/schedules/*", flag);

  app.get("/orgs/:orgId/rooms/:roomId/schedules", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM room_schedules
       WHERE org_id = ? AND room_id = ?
       ORDER BY created_at DESC LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<RoomScheduleRow>();

    return c.json({ schedules: (results ?? []).map(serializeSchedule) });
  });

  app.post("/orgs/:orgId/rooms/:roomId/schedules", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await readJsonObj(c);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const cronExpr = typeof body?.cron_expr === "string" ? body.cron_expr.trim() : "";
    const actionKind = typeof body?.action_kind === "string" ? body.action_kind.trim() : "";
    const prompt =
      body?.prompt === undefined ? "" : typeof body.prompt === "string" ? body.prompt.trim() : null;
    const maxCostCents = body?.max_cost_cents ?? 50;
    const enabled = body?.enabled === undefined ? true : body.enabled;

    if (
      !name ||
      name.length > 120 ||
      !ACTION_KINDS.has(actionKind) ||
      prompt === null ||
      prompt.length > 2000 ||
      typeof maxCostCents !== "number" ||
      !Number.isSafeInteger(maxCostCents) ||
      maxCostCents < 0 ||
      typeof enabled !== "boolean"
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid schedule payload.");
    }

    let nextRunAt: string;
    try {
      nextRunAt = computeNextCronRunIso(cronExpr, Date.now());
    } catch {
      return jsonErr(
        c,
        400,
        "INVALID_CRON",
        "cron_expr must be a valid 5-field UTC cron expression (min hour dom month dow).",
      );
    }

    const scheduleId = makeScheduleId("sch");
    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO room_schedules (
         id, org_id, room_id, name, cron_expr, action_kind, prompt,
         max_cost_cents, enabled, last_run_at, next_run_at, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    )
      .bind(
        scheduleId,
        actor.orgId,
        actor.roomId,
        name,
        cronExpr,
        actionKind,
        redactSecrets(prompt),
        maxCostCents,
        enabled ? 1 : 0,
        nextRunAt,
        actor.actorId,
        nowIso,
        nowIso,
      )
      .run();

    await recordRoomActivity(c.env.DB, actor, "schedule.created", scheduleId);

    const row = await c.env.DB.prepare(
      `SELECT * FROM room_schedules WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(scheduleId, actor.orgId, actor.roomId)
      .first<RoomScheduleRow>();

    return c.json({ schedule: row ? serializeSchedule(row) : null }, 201);
  });

  app.patch("/orgs/:orgId/rooms/:roomId/schedules/:scheduleId", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const scheduleId = c.req.param("scheduleId");
    if (!SCHEDULE_ID_RE.test(scheduleId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Schedule was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM room_schedules WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(scheduleId, actor.orgId, actor.roomId)
      .first<RoomScheduleRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Schedule was not found.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
    }

    const nextName =
      body.name === undefined
        ? existing.name
        : typeof body.name === "string"
          ? body.name.trim()
          : "";
    const nextCron =
      body.cron_expr === undefined
        ? existing.cron_expr
        : typeof body.cron_expr === "string"
          ? body.cron_expr.trim()
          : "";
    const nextAction =
      body.action_kind === undefined
        ? existing.action_kind
        : typeof body.action_kind === "string"
          ? body.action_kind.trim()
          : "";
    const nextPrompt =
      body.prompt === undefined
        ? existing.prompt
        : typeof body.prompt === "string"
          ? redactSecrets(body.prompt.trim())
          : null;
    const nextMaxCost =
      body.max_cost_cents === undefined ? existing.max_cost_cents : body.max_cost_cents;
    const nextEnabled = body.enabled === undefined ? existing.enabled === 1 : body.enabled;

    if (
      !nextName ||
      nextName.length > 120 ||
      !ACTION_KINDS.has(nextAction) ||
      nextPrompt === null ||
      nextPrompt.length > 2000 ||
      typeof nextMaxCost !== "number" ||
      !Number.isSafeInteger(nextMaxCost) ||
      nextMaxCost < 0 ||
      typeof nextEnabled !== "boolean"
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid schedule update fields.");
    }

    let nextRunAt = existing.next_run_at;
    if (body.cron_expr !== undefined || (nextEnabled && existing.enabled === 0)) {
      try {
        nextRunAt = computeNextCronRunIso(nextCron, Date.now());
      } catch {
        return jsonErr(
          c,
          400,
          "INVALID_CRON",
          "cron_expr must be a valid 5-field UTC cron expression (min hour dom month dow).",
        );
      }
    }

    const nowIso = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE room_schedules
       SET name = ?,
           cron_expr = ?,
           action_kind = ?,
           prompt = ?,
           max_cost_cents = ?,
           enabled = ?,
           next_run_at = ?,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ?
       RETURNING *`,
    )
      .bind(
        nextName,
        nextCron,
        nextAction,
        nextPrompt,
        nextMaxCost,
        nextEnabled ? 1 : 0,
        nextRunAt,
        nowIso,
        scheduleId,
        actor.orgId,
        actor.roomId,
      )
      .first<RoomScheduleRow>();

    await recordRoomActivity(c.env.DB, actor, "schedule.updated", scheduleId);
    return c.json({ schedule: updated ? serializeSchedule(updated) : null });
  });

  app.delete("/orgs/:orgId/rooms/:roomId/schedules/:scheduleId", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const scheduleId = c.req.param("scheduleId");
    if (!SCHEDULE_ID_RE.test(scheduleId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Schedule was not found.");
    }

    const deleted = await c.env.DB.prepare(
      `DELETE FROM room_schedules WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(scheduleId, actor.orgId, actor.roomId)
      .run();

    if (!deleted.meta.changes) {
      return jsonErr(c, 404, "NOT_FOUND", "Schedule was not found.");
    }

    await recordRoomActivity(c.env.DB, actor, "schedule.deleted", scheduleId);
    return c.json({ deleted: true, id: scheduleId });
  });

  app.get("/orgs/:orgId/rooms/:roomId/schedules/:scheduleId/runs", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const scheduleId = c.req.param("scheduleId");
    if (!SCHEDULE_ID_RE.test(scheduleId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Schedule was not found.");
    }

    const schedule = await c.env.DB.prepare(
      `SELECT 1 FROM room_schedules WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(scheduleId, actor.orgId, actor.roomId)
      .first();
    if (!schedule) {
      return jsonErr(c, 404, "NOT_FOUND", "Schedule was not found.");
    }

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM room_schedule_runs
       WHERE schedule_id = ? AND org_id = ? AND room_id = ?
       ORDER BY ran_at DESC LIMIT 100`,
    )
      .bind(scheduleId, actor.orgId, actor.roomId)
      .all<RoomScheduleRunRow>();

    return c.json({ runs: results ?? [] });
  });
}
