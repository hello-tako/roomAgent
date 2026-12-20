import { isId, redactSecrets } from "@ai-company/domain";
import type { Context, Hono, Next } from "hono";
import {
  isValidAgentActivityData,
  isValidElicitationOptions,
  type AgentActivityKind,
  type AgentActivityStatus,
  type ElicitationOption,
  type RoomAgentActivityData,
} from "../../../packages/domain/src/agent-protocol";
import { applyD1BookmarkHeader, openReadDbSession } from "./d1-session";
import { resolveHttpPrincipal } from "./http-principal";
import { limitedBody } from "./platform-control";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import * as w7TeamEnterpriseGrowth from "./w7-team-enterprise-growth";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;
type GlassBoxErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 500;
type RoomScalarData = Record<string, string | number | boolean | null>;

const ACTIVITY_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;
const ELICITATION_ID_RE = /^elc_[0-9a-f]{32}$/;
const READONLY_SCOPES = new Set(["room.read", "task.read", "artifact.read"]);
const MAX_JSON_BODY_BYTES = 32_768;
const MAX_PENDING_ELICITATIONS_PER_AGENT = 10;

export interface V9AgentElicitationRow {
  id: string;
  org_id: string;
  room_id: string;
  employee_id: string;
  task_id: string | null;
  question: string;
  options_json: string;
  allow_free_text: number;
  status: "pending" | "answered" | "cancelled" | "expired";
  request_seq: number;
  response_seq: number | null;
  selected_option_id: string | null;
  response_text: string | null;
  responded_by_user_id: string | null;
  created_at: string;
  responded_at: string | null;
  expires_at: string;
}

export interface SerializedAgentElicitation {
  id: string;
  elicitation_id: string;
  org_id: string;
  room_id: string;
  employee_id: string;
  task_id: string | null;
  question: string;
  options: ElicitationOption[];
  allow_free_text: boolean;
  status: "pending" | "answered" | "cancelled" | "expired";
  request_seq: number;
  response_seq: number | null;
  selected_option_id: string | null;
  response_text: string | null;
  responded_by_user_id: string | null;
  created_at: string;
  responded_at: string | null;
  expires_at: string;
}

interface GlassBoxRoomActor {
  orgId: string;
  roomId: string;
  actorType: "human" | "employee";
  actorId: string;
  role: string;
}

function jsonErr(c: Ctx, status: GlassBoxErrorStatus, code: string, message: string): Response {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

export async function isGlassBoxOrgAbuseLocked(
  db: Pick<D1Database, "prepare">,
  orgId: string,
): Promise<boolean> {
  const exportedFn = (
    w7TeamEnterpriseGrowth as {
      isOrgAbuseLocked?: (
        database: Pick<D1Database, "prepare">,
        organizationId: string,
      ) => Promise<boolean>;
    }
  ).isOrgAbuseLocked;
  if (typeof exportedFn === "function") {
    return exportedFn(db, orgId);
  }
  const row = await db
    .prepare(`SELECT locked FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
    .bind(orgId)
    .first<{ locked: number }>()
    .catch(() => null);
  return row?.locked === 1;
}

function parseStoredOptions(optionsJson: string): ElicitationOption[] {
  try {
    const parsed: unknown = JSON.parse(optionsJson);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is ElicitationOption =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as ElicitationOption).id === "string" &&
          typeof (item as ElicitationOption).label === "string",
      );
    }
  } catch {
    // Ignore malformed JSON fallback.
  }
  return [];
}

function serializeElicitation(
  row: V9AgentElicitationRow,
  nowIso = new Date().toISOString(),
): SerializedAgentElicitation {
  const effectiveStatus =
    row.status === "pending" && row.expires_at <= nowIso ? "expired" : row.status;
  return {
    id: row.id,
    elicitation_id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    employee_id: row.employee_id,
    task_id: row.task_id,
    question: row.question,
    options: parseStoredOptions(row.options_json),
    allow_free_text: row.allow_free_text === 1,
    status: effectiveStatus,
    request_seq: row.request_seq,
    response_seq: row.response_seq,
    selected_option_id: row.selected_option_id,
    response_text: row.response_text,
    responded_by_user_id: row.responded_by_user_id,
    created_at: row.created_at,
    responded_at: row.responded_at,
    expires_at: row.expires_at,
  };
}

async function readBoundedJson(
  c: Ctx,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, maxBytes);
  } catch {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Invalid request body.") };
  }
  if (raw === null) {
    return {
      ok: false,
      response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds size limit."),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "JSON body is required.") };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "JSON object body is required."),
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

async function authorizeGlassBoxRoom(
  c: Ctx,
  scope: string,
  readDb?: Pick<D1Database, "prepare">,
): Promise<GlassBoxRoomActor | Response> {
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
      request: c.req.raw,
    },
  );
  if (auth.decision !== "ALLOW" || !auth.actorType || !auth.actorId) {
    if (auth.reason === "TENANT_BOUNDARY") {
      return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
    }
    if (auth.reason === "CSRF_INVALID") {
      return jsonErr(c, 403, "CSRF_INVALID", "CSRF verification failed.");
    }
    if (auth.reason === "SESSION_INVALID" || auth.reason === "SESSION_EXPIRED") {
      return jsonErr(c, 401, auth.reason, "Authentication failed.");
    }
    return jsonErr(c, 403, "FORBIDDEN", "Permission denied.");
  }

  const db = readDb ?? c.env.DB;
  if (await isGlassBoxOrgAbuseLocked(db, orgId)) {
    return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
  }

  const row = await db
    .prepare(
      `SELECT o.created_by_user_id AS owner,
              rr.role AS room_role,
              EXISTS(
                SELECT 1 FROM room_memberships m
                JOIN employees e ON e.org_id=m.org_id AND e.id=m.employee_id AND e.status='active'
                WHERE m.org_id=r.org_id AND m.room_id=r.id AND m.employee_id=? AND m.status='active'
              ) AS emp_joined,
              EXISTS(SELECT 1 FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active') AS hum_active,
              (SELECT h.role FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active' LIMIT 1) AS org_role
       FROM rooms r
       JOIN organizations o ON o.id=r.org_id AND o.status='active'
       LEFT JOIN room_roles rr ON rr.org_id=r.org_id AND rr.room_id=r.id AND rr.actor_type=? AND rr.actor_id=?
       WHERE r.org_id=? AND r.id=? AND r.status='active'`,
    )
    .bind(auth.actorId, auth.actorId, auth.actorId, auth.actorType, auth.actorId, orgId, roomId)
    .first<{
      owner: string;
      room_role: string | null;
      emp_joined: number;
      hum_active: number;
      org_role: string | null;
    }>();

  if (!row) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }

  const isOwner =
    auth.actorType === "human" && (auth.actorId === row.owner || row.org_role === "owner");
  if (auth.actorType === "employee") {
    if (row.emp_joined !== 1) {
      return jsonErr(c, 403, "FORBIDDEN", "Employee is not an active member of this room.");
    }
  } else if (!isOwner && !(row.hum_active === 1 && Boolean(row.room_role))) {
    return jsonErr(c, 403, "FORBIDDEN", "Actor does not have access to this room.");
  }

  const role = isOwner ? "owner" : (row.room_role ?? "member");
  if (role === "agent_readonly" && !READONLY_SCOPES.has(scope)) {
    return jsonErr(c, 403, "FORBIDDEN", "Read-only agents cannot perform mutations.");
  }

  if (auth.actorType === "human") {
    const w7Rbac = await enforceW7RoomRbacIfEnabled(c.env, orgId, auth.actorId, roomId, scope);
    if (!w7Rbac.allow) {
      return jsonErr(c, 403, "FORBIDDEN", "W7 role policy forbids access to this room.");
    }
  }

  const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    action: scope,
    resourceType: "room",
    resourceId: roomId,
  });
  if (permission.decision !== "ALLOW") {
    return jsonErr(
      c,
      permission.reason === "TENANT_BOUNDARY" ? 404 : 403,
      permission.reason === "TENANT_BOUNDARY" ? "NOT_FOUND" : "FORBIDDEN",
      "Permission denied.",
    );
  }

  return { orgId, roomId, actorType: auth.actorType, actorId: auth.actorId, role };
}

/** Verifies active, non-readonly room membership and abuse lock status for MCP employee tool calls. */
export async function verifyMcpGlassBoxEmployeeRoom(
  env: Env,
  orgId: string,
  roomId: string,
  employeeId: string,
): Promise<
  { ok: true } | { ok: false; code: "FORBIDDEN" | "NOT_FOUND" | "AGENT_READ_ONLY"; message: string }
> {
  if (await isGlassBoxOrgAbuseLocked(env.DB, orgId)) {
    return {
      ok: false,
      code: "FORBIDDEN",
      message: "Organization billing is locked for abuse.",
    };
  }
  const row = await env.DB.prepare(
    `SELECT rr.role AS room_role, e.moderation_mode
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     JOIN room_memberships m ON m.org_id = r.org_id AND m.room_id = r.id AND m.status = 'active'
     JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id AND e.status = 'active' AND e.display_name != '[deleted]'
     LEFT JOIN room_roles rr ON rr.org_id = r.org_id AND rr.room_id = r.id AND rr.actor_type = 'employee' AND rr.actor_id = e.id
     WHERE e.id = ? AND r.org_id = ? AND r.id = ? AND r.status = 'active'
     LIMIT 1`,
  )
    .bind(employeeId, orgId, roomId)
    .first<{ room_role: string | null; moderation_mode: string }>();
  if (!row) {
    return { ok: false, code: "FORBIDDEN", message: "Access to this room is forbidden." };
  }
  if (row.room_role === "agent_readonly" || row.moderation_mode === "read_only") {
    return { ok: false, code: "AGENT_READ_ONLY", message: "Agent is configured as read-only." };
  }
  // ponytail: Only chat messages support approval. Block live frames until they can be reviewed.
  if (row.moderation_mode !== "auto") {
    return { ok: false, code: "FORBIDDEN", message: "Send a message for approval instead." };
  }
  return { ok: true };
}

export async function emitGlassBoxAgentActivity(
  env: Env,
  actor: { orgId: string; roomId: string; employeeId: string },
  body: Record<string, unknown>,
): Promise<
  | {
      ok: true;
      result: {
        ok: true;
        room_id: string;
        activity_id: string;
        employee_id: string;
        kind: AgentActivityKind;
        status: AgentActivityStatus;
        tool_name?: string;
        duration_ms?: number;
        task_id?: string;
      };
    }
  | { ok: false; status: 400 | 403 | 404 | 409 | 429; code: string; message: string }
> {
  const check = await verifyMcpGlassBoxEmployeeRoom(
    env,
    actor.orgId,
    actor.roomId,
    actor.employeeId,
  );
  if (!check.ok) return { ...check, status: 403 };
  const kind = body.kind;
  if (kind !== "thought" && kind !== "tool_call") {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "kind must be 'thought' or 'tool_call'.",
    };
  }
  const rawSummary = body.summary;
  if (
    typeof rawSummary !== "string" ||
    rawSummary.trim().length < 1 ||
    rawSummary.length > 4_096 ||
    rawSummary.includes("\0")
  ) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "summary must be between 1 and 4096 characters.",
    };
  }
  const activityId =
    body.activity_id === undefined
      ? `act_${crypto.randomUUID().replaceAll("-", "")}`
      : body.activity_id;
  if (typeof activityId !== "string" || !ACTIVITY_ID_RE.test(activityId)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "activity_id must match ^[A-Za-z0-9_:-]{1,128}$.",
    };
  }

  let toolName: string | undefined;
  if (body.tool_name !== undefined && body.tool_name !== null) {
    if (
      typeof body.tool_name !== "string" ||
      body.tool_name.trim().length < 1 ||
      body.tool_name.length > 128 ||
      body.tool_name.includes("\0")
    ) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "tool_name must be between 1 and 128 characters.",
      };
    }
    toolName = body.tool_name.trim();
  }

  const rawStatus = body.status === undefined ? "running" : body.status;
  if (rawStatus !== "running" && rawStatus !== "completed" && rawStatus !== "failed") {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "status must be 'running', 'completed', or 'failed'.",
    };
  }

  let durationMs: number | undefined;
  if (body.duration_ms !== undefined && body.duration_ms !== null) {
    if (
      typeof body.duration_ms !== "number" ||
      !Number.isSafeInteger(body.duration_ms) ||
      body.duration_ms < 0 ||
      body.duration_ms > 3_600_000
    ) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "duration_ms must be an integer between 0 and 3600000.",
      };
    }
    durationMs = body.duration_ms;
  }

  let taskId: string | undefined;
  if (body.task_id !== undefined && body.task_id !== null) {
    if (typeof body.task_id !== "string" || !isId(body.task_id, "task")) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "task_id is not a valid task identifier.",
      };
    }
    const taskRow = await env.DB.prepare(
      `SELECT 1 AS ok FROM tasks WHERE org_id = ? AND room_id = ? AND id = ? LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, body.task_id)
      .first<{ ok: number }>();
    if (!taskRow?.ok) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Task was not found in this room.",
      };
    }
    taskId = body.task_id;
  }

  const candidate: RoomAgentActivityData = {
    room_id: actor.roomId,
    activity_id: activityId,
    actor_type: "employee",
    actor_id: actor.employeeId,
    kind,
    summary: redactSecrets(rawSummary.trim()),
    ...(toolName !== undefined ? { tool_name: redactSecrets(toolName) } : {}),
    status: rawStatus,
    ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
    ...(taskId !== undefined ? { task_id: taskId } : {}),
  };
  if (!isValidAgentActivityData(candidate)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "Invalid agent activity payload.",
    };
  }

  const streamed = (await env.ROOM.getByName(
    `room:${actor.orgId}:${actor.roomId}`,
  ).streamAgentActivity({
    orgId: actor.orgId,
    roomId: actor.roomId,
    activityId,
    employeeId: actor.employeeId,
    kind,
    summary: rawSummary.trim(),
    ...(toolName !== undefined ? { toolName } : {}),
    status: rawStatus,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
  })) as { ok: boolean; reason?: string };
  if (!streamed.ok) {
    if (streamed.reason === "ROOM_PAUSED") {
      return {
        ok: false,
        status: 409,
        code: "ROOM_PAUSED",
        message: "Room is paused.",
      };
    }
    if (streamed.reason === "AGENT_MUTED") {
      return {
        ok: false,
        status: 403,
        code: "AGENT_MUTED",
        message: "Agent is muted in this room.",
      };
    }
    if (streamed.reason === "RATE_LIMITED") {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        message: "Agent activity stream rate limit exceeded.",
      };
    }
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "Agent is not permitted to stream activity in this room.",
    };
  }

  return {
    ok: true,
    result: {
      ok: true,
      room_id: actor.roomId,
      activity_id: activityId,
      employee_id: actor.employeeId,
      kind,
      status: rawStatus,
      ...(candidate.tool_name !== undefined ? { tool_name: candidate.tool_name } : {}),
      ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      ...(taskId !== undefined ? { task_id: taskId } : {}),
    },
  };
}

export async function createGlassBoxElicitation(
  env: Env,
  actor: { orgId: string; roomId: string; employeeId: string },
  body: Record<string, unknown>,
): Promise<
  | { ok: true; elicitation: SerializedAgentElicitation }
  | { ok: false; status: 400 | 403 | 404 | 409 | 429 | 500; code: string; message: string }
> {
  const check = await verifyMcpGlassBoxEmployeeRoom(
    env,
    actor.orgId,
    actor.roomId,
    actor.employeeId,
  );
  if (!check.ok) return { ...check, status: 403 };
  const rawQuestion = body.question;
  if (
    typeof rawQuestion !== "string" ||
    rawQuestion.trim().length < 1 ||
    rawQuestion.length > 1_000 ||
    rawQuestion.includes("\0")
  ) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "question must be between 1 and 1000 characters.",
    };
  }

  if (!isValidElicitationOptions(body.options)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message:
        "options must contain 1 to 5 items with unique safe IDs (^[A-Za-z0-9_-]{1,32}$) and labels (1..120 chars).",
    };
  }

  const allowFreeTextRaw = body.allow_free_text === undefined ? true : body.allow_free_text;
  if (typeof allowFreeTextRaw !== "boolean") {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "allow_free_text must be a boolean.",
    };
  }

  let taskId: string | null = null;
  if (body.task_id !== undefined && body.task_id !== null) {
    if (typeof body.task_id !== "string" || !isId(body.task_id, "task")) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "task_id is not a valid task identifier.",
      };
    }
    const taskRow = await env.DB.prepare(
      `SELECT 1 AS ok FROM tasks WHERE org_id = ? AND room_id = ? AND id = ? LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, body.task_id)
      .first<{ ok: number }>();
    if (!taskRow?.ok) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Task was not found in this room.",
      };
    }
    taskId = body.task_id;
  }

  const ttlSecondsRaw = body.ttl_seconds === undefined ? 3_600 : body.ttl_seconds;
  if (
    typeof ttlSecondsRaw !== "number" ||
    !Number.isSafeInteger(ttlSecondsRaw) ||
    ttlSecondsRaw < 60 ||
    ttlSecondsRaw > 86_400
  ) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "ttl_seconds must be an integer between 60 and 86400.",
    };
  }

  const cleanQuestion = redactSecrets(rawQuestion.trim()).slice(0, 1_000);
  const sanitizedOptions: ElicitationOption[] = body.options.map((opt) => ({
    id: opt.id,
    label: redactSecrets(opt.label.trim()).slice(0, 120),
    ...(opt.description !== undefined && opt.description.trim().length > 0
      ? { description: redactSecrets(opt.description.trim()).slice(0, 300) }
      : {}),
  }));
  const optionsJson = JSON.stringify(sanitizedOptions);
  const elicitationId = `elc_${crypto.randomUUID().replaceAll("-", "")}`;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ttlSecondsRaw * 1_000).toISOString();

  const pendingCountRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt
     FROM v9_agent_elicitations
     WHERE org_id = ? AND room_id = ? AND employee_id = ?
       AND status = 'pending' AND expires_at > ?`,
  )
    .bind(actor.orgId, actor.roomId, actor.employeeId, nowIso)
    .first<{ cnt: number }>();
  if ((pendingCountRow?.cnt ?? 0) >= MAX_PENDING_ELICITATIONS_PER_AGENT) {
    return {
      ok: false,
      status: 429,
      code: "ELICITATION_LIMIT_EXCEEDED",
      message: `Maximum of ${MAX_PENDING_ELICITATIONS_PER_AGENT} concurrent pending elicitations per agent in a room exceeded.`,
    };
  }

  const roomStub = env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`);
  const emitted = await roomStub.emitSystemEvent({
    orgId: actor.orgId,
    roomId: actor.roomId,
    type: "agent.elicitation.requested",
    data: {
      elicitation_id: elicitationId,
      employee_id: actor.employeeId,
      actor_type: "employee",
      actor_id: actor.employeeId,
      task_id: taskId,
      question: cleanQuestion,
      options: sanitizedOptions as unknown as string,
      options_json: optionsJson,
      allow_free_text: allowFreeTextRaw,
      expires_at: expiresAt,
      created_at: nowIso,
    } as unknown as RoomScalarData,
  });

  if (emitted.decision !== "ALLOW" || !emitted.event) {
    if (emitted.reason === "ROOM_PAUSED") {
      return {
        ok: false,
        status: 409,
        code: "ROOM_PAUSED",
        message: "Room is paused.",
      };
    }
    if (emitted.reason === "AGENT_MUTED") {
      return {
        ok: false,
        status: 403,
        code: "AGENT_MUTED",
        message: "Agent is muted in this room.",
      };
    }
    if (emitted.reason === "RATE_LIMITED") {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        message: "Rate limit exceeded for this room.",
      };
    }
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "Could not emit elicitation event into room.",
    };
  }

  const emittedSeq = emitted.event.seq;
  await env.DB.prepare(
    `INSERT INTO v9_agent_elicitations (
       id, org_id, room_id, employee_id, task_id, question, options_json,
       allow_free_text, status, request_seq, response_seq,
       selected_option_id, response_text, responded_by_user_id,
       created_at, responded_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, NULL, ?, NULL, ?)`,
  )
    .bind(
      elicitationId,
      actor.orgId,
      actor.roomId,
      actor.employeeId,
      taskId,
      cleanQuestion,
      optionsJson,
      allowFreeTextRaw ? 1 : 0,
      emittedSeq,
      nowIso,
      expiresAt,
    )
    .run();

  const createdRow: V9AgentElicitationRow = {
    id: elicitationId,
    org_id: actor.orgId,
    room_id: actor.roomId,
    employee_id: actor.employeeId,
    task_id: taskId,
    question: cleanQuestion,
    options_json: optionsJson,
    allow_free_text: allowFreeTextRaw ? 1 : 0,
    status: "pending",
    request_seq: emittedSeq,
    response_seq: null,
    selected_option_id: null,
    response_text: null,
    responded_by_user_id: null,
    created_at: nowIso,
    responded_at: null,
    expires_at: expiresAt,
  };

  return { ok: true, elicitation: serializeElicitation(createdRow, nowIso) };
}

/** Registers Wave N2 Glass-Box agent thought/tool-call streaming & 1-tap human elicitation routes. */
export function registerV9GlassBoxRoutes(app: ApiApp): void {
  const strictFlag = requireUltraFlag("V9_GLASSBOX_STREAM_ENABLED");

  // Delegate to W2 legacy elicitation routes ONLY when V9 Glass-Box is off and W2 modern MCP is on.
  const sharedElicitationGate = async (c: Ctx, next: Next): Promise<Response | void> => {
    if (!isUltraFlagEnabled(c.env, "V9_GLASSBOX_STREAM_ENABLED")) {
      if (isUltraFlagEnabled(c.env, "W2_MCP_MODERN_ENABLED")) {
        await next();
        return;
      }
      return strictFlag(c, next);
    }
    await next();
  };

  app.post("/orgs/:orgId/rooms/:roomId/activity", strictFlag, async (c) => {
    const actor = await authorizeGlassBoxRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;
    if (actor.actorType !== "employee") {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only active room agents may emit Glass-Box activity frames.",
      );
    }

    const parsed = await readBoundedJson(c);
    if (!parsed.ok) return parsed.response;

    const emitted = await emitGlassBoxAgentActivity(
      c.env,
      { orgId: actor.orgId, roomId: actor.roomId, employeeId: actor.actorId },
      parsed.value,
    );
    if (!emitted.ok) {
      return jsonErr(c, emitted.status, emitted.code, emitted.message);
    }
    return c.json(emitted.result, 200);
  });

  app.post("/orgs/:orgId/rooms/:roomId/elicitations", strictFlag, async (c) => {
    const actor = await authorizeGlassBoxRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;
    if (actor.actorType !== "employee") {
      return jsonErr(c, 403, "FORBIDDEN", "Only active room agents may create elicitations.");
    }

    const parsed = await readBoundedJson(c);
    if (!parsed.ok) return parsed.response;

    const created = await createGlassBoxElicitation(
      c.env,
      { orgId: actor.orgId, roomId: actor.roomId, employeeId: actor.actorId },
      parsed.value,
    );
    if (!created.ok) {
      return jsonErr(c, created.status, created.code, created.message);
    }
    return c.json(
      {
        elicitation_id: created.elicitation.id,
        elicitation: created.elicitation,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/rooms/:roomId/elicitations", sharedElicitationGate, async (c, next) => {
    if (!isUltraFlagEnabled(c.env, "V9_GLASSBOX_STREAM_ENABLED")) {
      await next();
      return;
    }

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const actor = await authorizeGlassBoxRoom(c, "room.read", readSession.db);
    if (actor instanceof Response) return actor;

    const statusParam = c.req.query("status")?.trim() ?? "";
    if (
      statusParam &&
      statusParam !== "pending" &&
      statusParam !== "answered" &&
      statusParam !== "cancelled" &&
      statusParam !== "expired"
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "status must be pending, answered, cancelled, or expired.",
      );
    }

    const nowIso = new Date().toISOString();
    let rowsResult: { results?: V9AgentElicitationRow[] };
    if (statusParam === "pending") {
      rowsResult = await readSession.db
        .prepare(
          `SELECT * FROM v9_agent_elicitations
           WHERE org_id = ? AND room_id = ? AND status = 'pending' AND expires_at > ?
           ORDER BY created_at DESC LIMIT 100`,
        )
        .bind(actor.orgId, actor.roomId, nowIso)
        .all<V9AgentElicitationRow>();
    } else if (statusParam === "expired") {
      rowsResult = await readSession.db
        .prepare(
          `SELECT * FROM v9_agent_elicitations
           WHERE org_id = ? AND room_id = ?
             AND (status = 'expired' OR (status = 'pending' AND expires_at <= ?))
           ORDER BY created_at DESC LIMIT 100`,
        )
        .bind(actor.orgId, actor.roomId, nowIso)
        .all<V9AgentElicitationRow>();
    } else if (statusParam) {
      rowsResult = await readSession.db
        .prepare(
          `SELECT * FROM v9_agent_elicitations
           WHERE org_id = ? AND room_id = ? AND status = ?
           ORDER BY created_at DESC LIMIT 100`,
        )
        .bind(actor.orgId, actor.roomId, statusParam)
        .all<V9AgentElicitationRow>();
    } else {
      rowsResult = await readSession.db
        .prepare(
          `SELECT * FROM v9_agent_elicitations
           WHERE org_id = ? AND room_id = ?
           ORDER BY created_at DESC LIMIT 100`,
        )
        .bind(actor.orgId, actor.roomId)
        .all<V9AgentElicitationRow>();
    }

    applyD1BookmarkHeader(c, readSession);
    return c.json({
      elicitations: (rowsResult.results ?? []).map((row) => serializeElicitation(row, nowIso)),
    });
  });

  app.post(
    "/orgs/:orgId/rooms/:roomId/elicitations/:elicitationId/respond",
    sharedElicitationGate,
    async (c, next) => {
      if (!isUltraFlagEnabled(c.env, "V9_GLASSBOX_STREAM_ENABLED")) {
        await next();
        return;
      }

      const elicitationId = c.req.param("elicitationId");
      if (elicitationId.startsWith("elic_") && isUltraFlagEnabled(c.env, "W2_MCP_MODERN_ENABLED")) {
        await next();
        return;
      }

      const actor = await authorizeGlassBoxRoom(c, "room.message.send");
      if (actor instanceof Response) return actor;

      if (actor.actorType !== "human") {
        return jsonErr(
          c,
          403,
          "FORBIDDEN",
          "Only human room members may respond to agent elicitations.",
        );
      }

      if (!ELICITATION_ID_RE.test(elicitationId)) {
        return jsonErr(c, 404, "NOT_FOUND", "Elicitation was not found.");
      }

      const parsed = await readBoundedJson(c);
      if (!parsed.ok) return parsed.response;
      const body = parsed.value;

      const existing = await c.env.DB.prepare(
        `SELECT * FROM v9_agent_elicitations
         WHERE id = ? AND org_id = ? AND room_id = ?
         LIMIT 1`,
      )
        .bind(elicitationId, actor.orgId, actor.roomId)
        .first<V9AgentElicitationRow>();
      if (!existing) {
        return jsonErr(c, 404, "NOT_FOUND", "Elicitation was not found.");
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      if (existing.status === "answered" || existing.status === "cancelled") {
        return jsonErr(
          c,
          409,
          "ELICITATION_ALREADY_ANSWERED",
          "Elicitation has already been answered.",
        );
      }

      const expiresMs = Date.parse(existing.expires_at);
      if (
        existing.status === "expired" ||
        (Number.isFinite(expiresMs) ? expiresMs <= nowMs : existing.expires_at <= nowIso)
      ) {
        if (existing.status === "pending") {
          await c.env.DB.prepare(
            `UPDATE v9_agent_elicitations
             SET status = 'expired'
             WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending'`,
          )
            .bind(elicitationId, actor.orgId, actor.roomId)
            .run();
        }
        return jsonErr(c, 410, "ELICITATION_EXPIRED", "Elicitation has expired.");
      }

      const storedOptions = parseStoredOptions(existing.options_json);
      let selectedOptionId: string | null = null;
      let selectedOptionLabel: string | null = null;
      if (body.selected_option_id !== undefined && body.selected_option_id !== null) {
        if (typeof body.selected_option_id !== "string" || body.selected_option_id.length === 0) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "selected_option_id must be a non-empty option ID.",
          );
        }
        const matched = storedOptions.find((opt) => opt.id === body.selected_option_id);
        if (!matched) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "selected_option_id does not match any option on this elicitation.",
          );
        }
        selectedOptionId = matched.id;
        selectedOptionLabel = matched.label;
      }

      let responseText: string | null = null;
      if (body.response_text !== undefined && body.response_text !== null) {
        if (
          typeof body.response_text !== "string" ||
          body.response_text.length > 2_000 ||
          body.response_text.includes("\0")
        ) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "response_text must be a string up to 2000 characters.",
          );
        }
        const trimmed = body.response_text.trim();
        if (trimmed.length > 0) {
          if (existing.allow_free_text !== 1) {
            return jsonErr(
              c,
              400,
              "INVALID_INPUT",
              "Free-text responses are not enabled for this elicitation.",
            );
          }
          responseText = redactSecrets(trimmed).slice(0, 2_000);
        }
      }

      if (selectedOptionId === null && responseText === null) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "Provide a valid selected_option_id or non-empty response_text.",
        );
      }

      const updateRes = await c.env.DB.prepare(
        `UPDATE v9_agent_elicitations
         SET status = 'answered',
             selected_option_id = ?,
             response_text = ?,
             responded_by_user_id = ?,
             responded_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending' AND expires_at > ?`,
      )
        .bind(
          selectedOptionId,
          responseText,
          actor.actorId,
          nowIso,
          elicitationId,
          actor.orgId,
          actor.roomId,
          nowIso,
        )
        .run();

      if ((updateRes.meta?.changes ?? 0) === 0) {
        const latest = await c.env.DB.prepare(
          `SELECT status, expires_at
           FROM v9_agent_elicitations
           WHERE id = ? AND org_id = ? AND room_id = ?
           LIMIT 1`,
        )
          .bind(elicitationId, actor.orgId, actor.roomId)
          .first<{ status: string; expires_at: string }>();
        if (
          latest &&
          (latest.status === "expired" ||
            (latest.status === "pending" && latest.expires_at <= nowIso))
        ) {
          await c.env.DB.prepare(
            `UPDATE v9_agent_elicitations
             SET status = 'expired'
             WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending'`,
          )
            .bind(elicitationId, actor.orgId, actor.roomId)
            .run();
          return jsonErr(c, 410, "ELICITATION_EXPIRED", "Elicitation has expired.");
        }
        return jsonErr(
          c,
          409,
          "ELICITATION_ALREADY_ANSWERED",
          "Elicitation has already been answered.",
        );
      }

      const wakeAnswerSummary = [
        selectedOptionLabel ? `Choice: ${selectedOptionLabel} (${selectedOptionId})` : null,
        responseText ? `Note: ${responseText}` : null,
      ]
        .filter(Boolean)
        .join(" — ");
      const wakeBody = `Elicitation answered (${elicitationId}) for "${existing.question}": ${wakeAnswerSummary}`;

      let responseSeq: number | null = null;
      const emitted = await c.env.ROOM.getByName(
        `room:${actor.orgId}:${actor.roomId}`,
      ).emitSystemEvent({
        orgId: actor.orgId,
        roomId: actor.roomId,
        type: "agent.elicitation.responded",
        data: {
          elicitation_id: elicitationId,
          employee_id: existing.employee_id,
          task_id: existing.task_id,
          question: existing.question,
          selected_option_id: selectedOptionId,
          selected_option_label: selectedOptionLabel,
          response_text: responseText,
          responded_by_user_id: actor.actorId,
          actor_type: "human",
          actor_id: actor.actorId,
          status: "answered",
          responded_at: nowIso,
        },
        wakeEmployeeIds: [existing.employee_id],
        wakeBody,
      });

      if (emitted.decision === "ALLOW" && emitted.event) {
        responseSeq = emitted.event.seq;
        await c.env.DB.prepare(
          `UPDATE v9_agent_elicitations
           SET response_seq = ?
           WHERE id = ? AND org_id = ? AND room_id = ?`,
        )
          .bind(responseSeq, elicitationId, actor.orgId, actor.roomId)
          .run();
      }

      const updatedRow = await c.env.DB.prepare(
        `SELECT * FROM v9_agent_elicitations
         WHERE id = ? AND org_id = ? AND room_id = ?
         LIMIT 1`,
      )
        .bind(elicitationId, actor.orgId, actor.roomId)
        .first<V9AgentElicitationRow>();

      const serialized = updatedRow
        ? serializeElicitation(updatedRow, nowIso)
        : serializeElicitation(
            {
              ...existing,
              status: "answered",
              response_seq: responseSeq,
              selected_option_id: selectedOptionId,
              response_text: responseText,
              responded_by_user_id: actor.actorId,
              responded_at: nowIso,
            },
            nowIso,
          );

      return c.json({
        elicitation_id: serialized.id,
        elicitation: serialized,
      });
    },
  );
}
