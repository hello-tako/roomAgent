import { isId, redactSecrets } from "@ai-company/domain";
import type { Context, MiddlewareHandler } from "hono";
import { randomHex } from "./gateway-auth";
import { limitedBody } from "./platform-control";
import type { ApiApp } from "./room-access";
import { isUltraFlagEnabled } from "./ultra-flags";
import { isV7GatewayEnabled } from "./v7-flag";
import { requireRoomManager, SAFE_V11_ID_RE } from "./v11-knock-pair";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500;

export type EmployeeModerationMode = "auto" | "approve_before_post" | "read_only";

const MAX_APPROVE_BODY_BYTES = 32_768;
const MAX_MESSAGE_BODY_CHARS = 16_000;
const MAX_PENDING_MESSAGES_PER_EMPLOYEE_ROOM = 50;
const THREAD_ID_RE = /^thr_[0-9a-f]{32}$/;

interface PendingMessageRow {
  id: string;
  org_id: string;
  room_id: string;
  employee_id: string;
  body: string;
  thread_id: string | null;
  metadata_json: string;
  status: "pending" | "approved" | "rejected";
  reviewed_by_user_id: string | null;
  reviewed_at: string | null;
  published_seq: number | null;
  created_at: string;
}

interface PendingMessageListRow extends PendingMessageRow {
  employee_name: string;
}

function jsonErr(c: Ctx, status: ErrorStatus, code: string, message: string): Response {
  c.header("cache-control", "no-store");
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function hasDisallowedBodyControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x7f) return true;
    if (code <= 0x1f && code !== 9 && code !== 10 && code !== 13) return true;
  }
  return false;
}

function normalizeNewlines(value: string): string {
  return value.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function safeParseObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed metadata JSON.
  }
  return {};
}

function mapPostDenyStatus(reason: string): ErrorStatus {
  if (reason === "INVALID_INPUT") return 400;
  if (reason === "TENANT_BOUNDARY") return 404;
  if (reason === "RATE_LIMITED") return 429;
  if (reason === "ROOM_PAUSED" || reason === "TURN_CAP" || reason === "IDEMPOTENCY_MISMATCH") {
    return 409;
  }
  return 403;
}

/** Returns the configured moderation mode for an employee, defaulting to `"auto"`. */
export async function getEmployeeModerationMode(
  db: D1Database,
  orgId: string,
  employeeId: string,
): Promise<EmployeeModerationMode> {
  if (!isId(orgId, "org") || !isId(employeeId, "emp")) {
    return "auto";
  }
  const row = await db
    .prepare(`SELECT moderation_mode FROM employees WHERE org_id = ? AND id = ? LIMIT 1`)
    .bind(orgId, employeeId)
    .first<{ moderation_mode: string | null }>();
  if (row?.moderation_mode === "approve_before_post" || row?.moderation_mode === "read_only") {
    return row.moderation_mode;
  }
  return "auto";
}

export interface EnqueuePendingAgentMessageInput {
  orgId: string;
  roomId: string;
  employeeId: string;
  employeeName?: string;
  body: string;
  threadId?: string | null;
  createsTask?: boolean;
  /** Forces approval queueing (e.g. channel-level `approve_before_post`), while still respecting stricter `read_only`. */
  requireApproval?: boolean;
  metadata?: Record<string, unknown>;
}

export type ModerateEmployeeMessageResult =
  | { action: "allow" }
  | {
      action: "queued";
      id: string;
      threadId: string | null;
      status: "pending_approval";
      created_at: string;
    }
  | {
      action: "deny";
      status: 400 | 403 | 409 | 429;
      code:
        | "ROOM_PAUSED"
        | "AGENT_MUTED"
        | "AGENT_READ_ONLY"
        | "NOT_MEMBER"
        | "RATE_LIMITED"
        | "INVALID_INPUT";
      message: string;
    };

/**
 * Enforces `employees.moderation_mode` before publishing an employee room message.
 * `read_only` denies; `approve_before_post` validates active membership & queue cap then enqueues.
 */
export async function moderateEmployeeMessageIfNeeded(
  env: Env,
  input: EnqueuePendingAgentMessageInput,
): Promise<ModerateEmployeeMessageResult> {
  const normalizedBody = normalizeNewlines(input.body).trim();
  if (
    normalizedBody.length === 0 ||
    normalizedBody.length > MAX_MESSAGE_BODY_CHARS ||
    hasDisallowedBodyControlChars(normalizedBody)
  ) {
    return {
      action: "deny",
      status: 400,
      code: "INVALID_INPUT",
      message: "Message body is invalid.",
    };
  }
  const mode = await getEmployeeModerationMode(env.DB, input.orgId, input.employeeId);
  if (mode === "read_only") {
    return {
      action: "deny",
      status: 403,
      code: "AGENT_READ_ONLY",
      message: "Agent is configured as read-only.",
    };
  }
  if (mode !== "approve_before_post" && !input.requireApproval) {
    return { action: "allow" };
  }
  // ponytail: TaskDO creation cannot join the approval transaction. Link an existing task until delayed creation is supported.
  if (input.createsTask) {
    return {
      action: "deny",
      status: 400,
      code: "INVALID_INPUT",
      message: "Moderated replies can link an existing task but cannot create one.",
    };
  }
  const { orgId, roomId, employeeId } = input;
  const check = await env.ROOM.getByName(`room:${orgId}:${roomId}`).moderationPreflight({
    orgId,
    roomId,
    employeeId,
  });
  if (!check.ok) {
    return {
      action: "deny",
      status: check.reason === "ROOM_PAUSED" ? 409 : 403,
      code: check.reason === "TENANT_BOUNDARY" ? "NOT_MEMBER" : check.reason,
      message: "Message was rejected.",
    };
  }
  const member = await env.DB.prepare(
    `SELECT e.display_name,
            EXISTS(
              SELECT 1 FROM room_roles rr
              WHERE rr.org_id = m.org_id AND rr.room_id = m.room_id
                AND rr.actor_type = 'employee' AND rr.actor_id = m.employee_id
                AND rr.role = 'agent_readonly'
            ) AS is_readonly_role
     FROM room_memberships m
     JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id AND r.status = 'active'
     JOIN organizations o ON o.id = m.org_id AND o.status = 'active'
     JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id
      AND e.status = 'active' AND e.display_name != '[deleted]'
     WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ? AND m.status = 'active'
     LIMIT 1`,
  )
    .bind(input.orgId, input.roomId, input.employeeId)
    .first<{ display_name: string; is_readonly_role: number }>();
  if (!member) {
    return {
      action: "deny",
      status: 403,
      code: "NOT_MEMBER",
      message: "Message was rejected.",
    };
  }
  if (member.is_readonly_role) {
    return {
      action: "deny",
      status: 403,
      code: "AGENT_READ_ONLY",
      message: "Agent is configured as read-only.",
    };
  }
  const id = `pmsg_${randomHex(16)}`;
  const createdAt = new Date().toISOString();
  const sanitizedBody = redactSecrets(normalizedBody);
  const threadId = input.threadId ?? null;
  const metadataJson = input.metadata ? redactSecrets(JSON.stringify(input.metadata)) : "{}";
  const idempotencyKey =
    typeof input.metadata?.idempotency_key === "string" ? input.metadata.idempotency_key : null;
  const pendingInsert = env.DB.prepare(
    `INSERT INTO v11_pending_agent_messages (
       id, org_id, room_id, employee_id, body, thread_id, metadata_json,
       status, reviewed_by_user_id, reviewed_at, published_seq, created_at
     )
     SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?
     WHERE (
       SELECT COUNT(*)
       FROM v11_pending_agent_messages
       WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'pending'
     ) < ?
       AND NOT EXISTS (
         SELECT 1 FROM v11_pending_agent_messages
         WHERE org_id = ? AND room_id = ? AND employee_id = ?
           AND status = 'pending'
           AND json_extract(metadata_json, '$.idempotency_key') = ?
       )`,
  ).bind(
    id,
    input.orgId,
    input.roomId,
    input.employeeId,
    sanitizedBody,
    threadId,
    metadataJson,
    createdAt,
    input.orgId,
    input.roomId,
    input.employeeId,
    MAX_PENDING_MESSAGES_PER_EMPLOYEE_ROOM,
    input.orgId,
    input.roomId,
    input.employeeId,
    idempotencyKey,
  );
  // Only a newly inserted draft reserves a thread. Both rows commit before notification.
  const threadDraft =
    input.metadata?.source === "w3_thread_create" ? safeParseObject(metadataJson) : null;
  const inserted = threadDraft
    ? (
        await env.DB.batch([
          pendingInsert,
          env.DB.prepare(
            `INSERT INTO w3_message_threads (
             id, org_id, room_id, root_event_seq, title, linked_task_id,
             created_by_type, created_by_id, created_at, updated_at
           )
           SELECT thread_id, org_id, room_id, json_extract(metadata_json, '$.root_event_seq'),
                  json_extract(metadata_json, '$.thread_title'), json_extract(metadata_json, '$.task_id'),
                  'employee', employee_id, created_at, created_at
           FROM v11_pending_agent_messages WHERE id = ? AND status = 'pending'`,
          ).bind(id),
        ])
      )[0]!
    : await pendingInsert.run();
  if (!(inserted.meta.changes > 0)) {
    if (idempotencyKey) {
      const existing = await env.DB.prepare(
        `SELECT id, created_at, thread_id, body, metadata_json
         FROM v11_pending_agent_messages
         WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'pending'
           AND json_extract(metadata_json, '$.idempotency_key') = ?
         ORDER BY created_at ASC, rowid ASC
         LIMIT 1`,
      )
        .bind(input.orgId, input.roomId, input.employeeId, idempotencyKey)
        .first<
          Pick<PendingMessageRow, "id" | "created_at" | "thread_id" | "body" | "metadata_json">
        >();
      if (existing) {
        if (
          existing.body !== sanitizedBody ||
          existing.metadata_json !== metadataJson ||
          (input.metadata?.source !== "w3_thread_create" && existing.thread_id !== threadId)
        ) {
          return {
            action: "deny",
            status: 409,
            code: "INVALID_INPUT",
            message: "Idempotency key already used for a different message.",
          };
        }
        return {
          threadId: existing.thread_id,
          action: "queued",
          id: existing.id,
          status: "pending_approval",
          created_at: existing.created_at,
        };
      }
    }
    return {
      action: "deny",
      status: 429,
      code: "RATE_LIMITED",
      message: "Pending moderation queue limit reached for this room.",
    };
  }
  const employeeName = input.employeeName?.trim() || member.display_name || "Agent";
  try {
    await env.ROOM.getByName(`room:${input.orgId}:${input.roomId}`).broadcastManagerEvent({
      orgId: input.orgId,
      roomId: input.roomId,
      type: "message.pending_approval",
      data: {
        id,
        employee_id: input.employeeId,
        actor_id: input.employeeId,
        employee_name: employeeName,
        actor_name: employeeName,
        display_name: employeeName,
        body: sanitizedBody,
        thread_id: threadId,
        ...(threadDraft
          ? { thread_title: threadDraft.thread_title, title_only: threadDraft.title_only === true }
          : {}),
        created_at: createdAt,
        status: "pending_approval",
      },
    });
  } catch {
    // Best-effort realtime notification; the pending row is already persisted in D1.
  }
  return { action: "queued", id, threadId, status: "pending_approval", created_at: createdAt };
}

async function notifyResolution(
  env: Env,
  { orgId, roomId }: { orgId: string; roomId: string },
  id: string,
  status: "approved" | "rejected",
) {
  try {
    await env.ROOM.getByName(`room:${orgId}:${roomId}`).broadcastManagerEvent({
      orgId,
      roomId,
      type: "message.pending_approval.resolved",
      data: { id, status },
    });
  } catch {
    // Reconnecting managers reload the durable queue.
  }
}

/** Registers room manager routes to list, approve, and reject queued agent messages. */
export function registerV11ModerationRoutes(app: ApiApp): void {
  const requireModerationEnabled: MiddlewareHandler<EnvVars> = async (c, next) => {
    if (!isV7GatewayEnabled(c.env) && !isUltraFlagEnabled(c.env, "V11_KNOCK_PAIR_ENABLED")) {
      return jsonErr(c, 404, "FEATURE_DISABLED", "Feature is disabled.");
    }
    await next();
  };

  app.use("/orgs/:orgId/rooms/:roomId/pending-messages", requireModerationEnabled);
  app.use("/orgs/:orgId/rooms/:roomId/pending-messages/*", requireModerationEnabled);

  app.get("/orgs/:orgId/rooms/:roomId/pending-messages", async (c) => {
    c.header("cache-control", "no-store");
    const manager = await requireRoomManager(c, "room.read");
    if (manager instanceof Response) return manager;

    const rows = await c.env.DB.prepare(
      `SELECT p.id, p.org_id, p.room_id, p.employee_id,
              COALESCE(e.display_name, p.employee_id) AS employee_name,
              p.body, p.thread_id, p.metadata_json, p.status, p.created_at
       FROM v11_pending_agent_messages p
       LEFT JOIN employees e ON e.org_id = p.org_id AND e.id = p.employee_id
       WHERE p.org_id = ? AND p.room_id = ? AND p.status = 'pending'
       ORDER BY p.created_at ASC, p.rowid ASC
       LIMIT 100`,
    )
      .bind(manager.orgId, manager.roomId)
      .all<PendingMessageListRow>();

    return c.json({
      items: (rows.results ?? []).map((row) => ({
        id: row.id,
        org_id: row.org_id,
        room_id: row.room_id,
        employee_id: row.employee_id,
        actor_id: row.employee_id,
        employee_name: row.employee_name,
        actor_name: row.employee_name,
        body: row.body,
        thread_id: row.thread_id,
        metadata: safeParseObject(row.metadata_json),
        status: row.status,
        created_at: row.created_at,
      })),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/pending-messages/:id/approve", async (c) => {
    c.header("cache-control", "no-store");
    const manager = await requireRoomManager(c, "agent.invite");
    if (manager instanceof Response) return manager;

    const pendingId = c.req.param("id");
    if (!SAFE_V11_ID_RE.test(pendingId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Pending message was not found.");
    }

    let rawBody: string | null;
    try {
      rawBody = await limitedBody(c.req.raw, MAX_APPROVE_BODY_BYTES);
    } catch {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid request body.");
    }
    if (rawBody === null) {
      return jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 32 KiB limit.");
    }

    let editedBody: string | null = null;
    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return jsonErr(c, 400, "INVALID_INPUT", "Expected valid JSON body.");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonErr(c, 400, "INVALID_INPUT", "Expected JSON object.");
      }
      const rec = parsed as Record<string, unknown>;
      if (rec.body !== undefined) {
        if (typeof rec.body !== "string") {
          return jsonErr(c, 400, "INVALID_INPUT", "body must be a string.");
        }
        if (hasDisallowedBodyControlChars(rec.body)) {
          return jsonErr(c, 400, "INVALID_INPUT", "body contains disallowed control characters.");
        }
        const trimmed = normalizeNewlines(rec.body).trim();
        if (trimmed.length < 1 || trimmed.length > MAX_MESSAGE_BODY_CHARS) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            `body must be 1..${MAX_MESSAGE_BODY_CHARS} characters.`,
          );
        }
        editedBody = redactSecrets(trimmed);
      }
    }

    const reviewedAt = new Date().toISOString();
    // Reserve the row atomically without overwriting body until RoomDO accepts publication.
    const row = await c.env.DB.prepare(
      `UPDATE v11_pending_agent_messages
       SET status = 'approved',
           reviewed_by_user_id = ?,
           reviewed_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending'
         AND (reviewed_at IS NULL OR ? IS NULL OR body = ?)
       RETURNING *`,
    )
      .bind(
        manager.actorId,
        reviewedAt,
        pendingId,
        manager.orgId,
        manager.roomId,
        editedBody,
        editedBody,
      )
      .first<PendingMessageRow>();

    if (!row) {
      // A retry after the response was lost must return the original receipt, without posting again.
      const published = await c.env.DB.prepare(
        `SELECT id, status, employee_id, room_id, body, thread_id, published_seq, reviewed_by_user_id, reviewed_at
         FROM v11_pending_agent_messages
         WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'approved' AND published_seq IS NOT NULL`,
      )
        .bind(pendingId, manager.orgId, manager.roomId)
        .first();
      if (!published) return jsonErr(c, 404, "NOT_FOUND", "Pending message was not found.");
      if (editedBody !== null && published.body !== editedBody) {
        return jsonErr(c, 409, "INVALID_INPUT", "Approved message cannot be edited again.");
      }
      return c.json(published);
    }

    const finalBody = editedBody ?? normalizeNewlines(row.body);
    const stub = c.env.ROOM.getByName(`room:${manager.orgId}:${manager.roomId}`);
    const idempotencyKey = `pend_app_${row.id}`.slice(0, 80);
    const metadata = safeParseObject(row.metadata_json);
    const mentions = Array.isArray(metadata.mentions) ? metadata.mentions : null;
    const attachments = Array.isArray(metadata.attachments) ? metadata.attachments : null;
    const replyToSeq =
      typeof metadata.reply_to_seq === "number" && Number.isInteger(metadata.reply_to_seq)
        ? metadata.reply_to_seq
        : null;
    const taskId =
      typeof metadata.task_id === "string" && isId(metadata.task_id, "task")
        ? metadata.task_id
        : null;
    const resetApproval = () =>
      c.env.DB.prepare(
        `UPDATE v11_pending_agent_messages
         SET status = 'pending', reviewed_by_user_id = NULL, reviewed_at = NULL, published_seq = NULL
         WHERE id = ? AND status = 'approved' AND published_seq IS NULL`,
      )
        .bind(row.id)
        .run()
        .catch(() => {});

    if (
      metadata.source === "w3_thread_create" &&
      metadata.title_only === true &&
      finalBody.length > 200
    ) {
      await resetApproval();
      return jsonErr(c, 400, "INVALID_INPUT", "Thread title must be 1..200 characters.");
    }
    let thread: { root_event_seq: number | null } | null = null;
    let posted: Awaited<ReturnType<typeof stub.postMessage>>;
    try {
      if (row.thread_id !== null) {
        if (THREAD_ID_RE.test(row.thread_id)) {
          thread = await c.env.DB.prepare(
            `SELECT t.root_event_seq FROM w3_message_threads t
             WHERE t.org_id = ? AND t.room_id = ? AND t.id = ?
               AND (
                 ? = 0
                 OR EXISTS (
                   SELECT 1 FROM w3_thread_messages m
                   WHERE m.thread_id = t.id AND m.id = ?
                 )
                 OR (
                   t.created_by_type = 'employee' AND t.created_by_id = ? AND t.message_count = 0
                   AND NOT EXISTS (SELECT 1 FROM w3_thread_messages m WHERE m.thread_id = t.id)
                 )
               )
               AND NOT EXISTS (
                 SELECT 1 FROM v11_pending_agent_messages p WHERE p.thread_id = t.id
                   AND p.org_id = t.org_id AND p.room_id = t.room_id AND p.id <> ?
                   AND p.published_seq IS NULL AND json_extract(p.metadata_json, '$.source') = 'w3_thread_create'
               )`,
          )
            .bind(
              manager.orgId,
              manager.roomId,
              row.thread_id,
              Number(metadata.source === "w3_thread_create"),
              `tmsg_${row.id.slice(5)}`,
              row.employee_id,
              row.id,
            )
            .first<{ root_event_seq: number | null }>();
        }
        if (!thread) {
          await resetApproval();
          return jsonErr(c, 409, "THREAD_NOT_FOUND", "The target thread is no longer valid.");
        }
      }
      const emailLoopDepth =
        typeof metadata.loop_depth === "number" &&
        Number.isInteger(metadata.loop_depth) &&
        metadata.loop_depth > 0
          ? metadata.loop_depth
          : undefined;
      posted = await stub.postMessage({
        orgId: manager.orgId,
        roomId: manager.roomId,
        actorType: "employee",
        actorId: row.employee_id,
        body: finalBody,
        idempotencyKey,
        strictIdempotency: true,
        mentionsJson: mentions ? JSON.stringify(mentions) : null,
        replyToSeq,
        taskId,
        attachmentsJson: attachments ? JSON.stringify(attachments) : null,
        moderationApproved: true,
        ...(emailLoopDepth !== undefined ? { emailLoopDepth } : {}),
      });
    } catch (error) {
      await resetApproval();
      throw error;
    }

    if (posted.decision !== "ALLOW" || !posted.event) {
      await resetApproval();
      return jsonErr(
        c,
        mapPostDenyStatus(posted.reason),
        posted.reason || "POST_REJECTED",
        "Approved message could not be published.",
      );
    }

    const publishedSeq = posted.event.seq;
    const publishedBody =
      typeof posted.event.data.body === "string" ? posted.event.data.body : finalBody;

    const finalize = c.env.DB.prepare(
      `UPDATE v11_pending_agent_messages
       SET published_seq = ?, body = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'approved'`,
    ).bind(publishedSeq, publishedBody, row.id, manager.orgId, manager.roomId);
    try {
      if (thread && row.thread_id) {
        const msgId = `tmsg_${row.id.slice(5)}`;
        const msgCreatedAt = new Date().toISOString();
        const [, updated] = await c.env.DB.batch<{ message_count: number }>([
          c.env.DB.prepare(
            `INSERT OR IGNORE INTO w3_thread_messages (
               id, thread_id, org_id, room_id, author_type, author_id, body, linked_task_id, created_at
             ) VALUES (?, ?, ?, ?, 'employee', ?, ?, ?, ?)`,
          ).bind(
            msgId,
            row.thread_id,
            manager.orgId,
            manager.roomId,
            row.employee_id,
            publishedBody,
            taskId,
            msgCreatedAt,
          ),
          c.env.DB.prepare(
            `UPDATE w3_message_threads
             SET message_count = (SELECT COUNT(*) FROM w3_thread_messages WHERE thread_id = ?), updated_at = ?,
                 linked_task_id = COALESCE(linked_task_id, ?),
                 title = COALESCE(?, title)
             WHERE org_id = ? AND room_id = ? AND id = ?
             RETURNING message_count`,
          ).bind(
            row.thread_id,
            msgCreatedAt,
            taskId,
            metadata.source === "w3_thread_create" && metadata.title_only === true
              ? publishedBody
              : null,
            manager.orgId,
            manager.roomId,
            row.thread_id,
          ),
          finalize,
        ]);
        try {
          await stub.notifyThreadReply({
            orgId: manager.orgId,
            roomId: manager.roomId,
            threadId: row.thread_id,
            parentSeq: thread.root_event_seq,
            message: {
              id: msgId,
              thread_id: row.thread_id,
              org_id: manager.orgId,
              room_id: manager.roomId,
              author_type: "employee",
              author_id: row.employee_id,
              body: publishedBody,
              linked_task_id: taskId,
              created_at: msgCreatedAt,
            },
            messageId: msgId,
            actorType: "employee",
            actorId: row.employee_id,
            body: publishedBody,
            messageCount: updated!.results[0]!.message_count,
          });
        } catch {
          // Best-effort realtime thread notification after durable insert.
        }
      } else {
        await finalize.run();
      }
    } catch {
      // RoomDO accepted the body. Retry its strict idempotency key with that same body.
      await c.env.DB.prepare(
        `UPDATE v11_pending_agent_messages SET status = 'pending', body = ?
         WHERE id = ? AND status = 'approved' AND published_seq IS NULL`,
      )
        .bind(publishedBody, row.id)
        .run();
      return jsonErr(c, 500, "PENDING_MESSAGE_NOT_PERSISTED", "Approved message must be retried.");
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: manager.orgId,
      actorType: "human",
      actorId: manager.actorId,
      category: "task.approval",
      action: "pending_message.approve",
      targetType: "pending_message",
      targetId: row.id,
      metadata: {
        room_id: manager.roomId,
        employee_id: row.employee_id,
        published_seq: publishedSeq,
        edited: editedBody !== null,
        thread_id: row.thread_id,
      },
    });

    await notifyResolution(c.env, manager, row.id, "approved");

    return c.json({
      id: row.id,
      status: "approved",
      employee_id: row.employee_id,
      room_id: manager.roomId,
      body: publishedBody,
      thread_id: row.thread_id,
      published_seq: publishedSeq,
      reviewed_by_user_id: manager.actorId,
      reviewed_at: reviewedAt,
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/pending-messages/:id/reject", async (c) => {
    c.header("cache-control", "no-store");
    const manager = await requireRoomManager(c, "agent.invite");
    if (manager instanceof Response) return manager;

    const pendingId = c.req.param("id");
    if (!SAFE_V11_ID_RE.test(pendingId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Pending message was not found.");
    }

    const reviewedAt = new Date().toISOString();
    const [, rejected] = await c.env.DB.batch([
      c.env.DB.prepare(
        `DELETE FROM w3_message_threads
         WHERE org_id = ? AND room_id = ? AND message_count = 0
           AND created_by_type = 'employee'
           AND NOT EXISTS (SELECT 1 FROM w3_thread_messages m WHERE m.thread_id = w3_message_threads.id)
           AND id = (
             SELECT thread_id FROM v11_pending_agent_messages
             WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending'
               AND reviewed_at IS NULL AND employee_id = w3_message_threads.created_by_id
               AND json_extract(metadata_json, '$.source') = 'w3_thread_create'
           )`,
      ).bind(manager.orgId, manager.roomId, pendingId, manager.orgId, manager.roomId),
      c.env.DB.prepare(
        `UPDATE v11_pending_agent_messages
         SET status = 'rejected', reviewed_by_user_id = ?, reviewed_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending' AND reviewed_at IS NULL`,
      ).bind(manager.actorId, reviewedAt, pendingId, manager.orgId, manager.roomId),
    ]);
    if (rejected?.meta.changes !== 1) {
      return jsonErr(c, 404, "NOT_FOUND", "Pending message was not found.");
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: manager.orgId,
      actorType: "human",
      actorId: manager.actorId,
      category: "task.approval",
      action: "pending_message.reject",
      targetType: "pending_message",
      targetId: pendingId,
      metadata: { room_id: manager.roomId },
    });

    await notifyResolution(c.env, manager, pendingId, "rejected");

    return c.json({
      id: pendingId,
      status: "rejected",
      reviewed_by_user_id: manager.actorId,
      reviewed_at: reviewedAt,
    });
  });
}
