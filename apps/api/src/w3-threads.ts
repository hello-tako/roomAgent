import { isId, redactSecrets } from "@ai-company/domain";
import type { Context } from "hono";
import { randomHex } from "./gateway-auth";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";
import { moderateEmployeeMessageIfNeeded } from "./v11-moderation";
import { w2RoomAccess } from "./w2-room-access";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const THREAD_ID_RE = /^thr_[0-9a-f]{32}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,80}$/;

function resolveIdempotencyKey(raw: string | undefined, prefix: string): string {
  const trimmed = raw?.trim();
  return trimmed && IDEMPOTENCY_KEY_RE.test(trimmed) ? trimmed : `${prefix}_${randomHex(12)}`;
}
const TASK_MENTION_RE = /\btask_[0-9a-f]{32}\b/g;
const VISIBLE_THREADS = `SELECT * FROM w3_message_threads t
  WHERE t.org_id = ? AND t.room_id = ?
    AND NOT EXISTS (
      SELECT 1 FROM v11_pending_agent_messages p
      WHERE p.org_id = t.org_id AND p.room_id = t.room_id AND p.thread_id = t.id
        AND p.published_seq IS NULL
        AND json_extract(p.metadata_json, '$.source') = 'w3_thread_create'
    )`;
const MAX_TITLE_LEN = 200;
const MAX_BODY_LEN = 16_000;
const MAX_TASK_TITLE_LEN = 120;
const MAX_TASK_OBJECTIVE_LEN = 2000;

interface ThreadRow {
  id: string;
  org_id: string;
  room_id: string;
  root_event_seq: number | null;
  title: string;
  linked_task_id: string | null;
  summary_text: string | null;
  summarized_at: string | null;
  message_count: number;
  created_by_type: "human" | "employee";
  created_by_id: string;
  created_at: string;
  updated_at: string;
}

export interface ThreadMessageRow {
  id: string;
  thread_id: string;
  org_id: string;
  room_id: string;
  author_type: "human" | "employee";
  author_id: string;
  body: string;
  linked_task_id: string | null;
  created_at: string;
}

export interface ThreadSummaryResult {
  summary_text: string;
  participants: string[];
  linked_task_ids: string[];
  decisions: string[];
  action_items: string[];
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 429,
  code: string,
  message: string,
): Response {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function makeThreadId(): string {
  return `thr_${randomHex(16)}`;
}

function makeThreadMessageId(): string {
  return `tmsg_${randomHex(16)}`;
}

function isSingleLineTaskTitle(value: string): boolean {
  if (value.length < 1 || value.length > MAX_TASK_TITLE_LEN) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32) return false;
  }
  return true;
}

function isValidTaskObjective(value: string): boolean {
  if (value.length < 1 || value.length > MAX_TASK_OBJECTIVE_LEN) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 && code !== 9 && code !== 10) return false;
  }
  return true;
}

function sanitizeObjectiveFallback(raw: string, titleFallback: string): string {
  const normalized = raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  let filtered = "";
  for (const char of normalized) {
    const code = char.charCodeAt(0);
    if (code >= 32 || code === 9 || code === 10) {
      if (code !== 127) {
        filtered += char;
      }
    } else {
      filtered += " ";
    }
  }
  const cleaned = filtered.trim().slice(0, MAX_TASK_OBJECTIVE_LEN);
  return cleaned.length > 0 ? cleaned : titleFallback;
}

function clipText(value: string, maxLen = 180): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 3)}...`;
}

function pushUnique(target: string[], item: string): void {
  if (item && !target.includes(item)) {
    target.push(item);
  }
}

/**
 * Deterministically summarizes a message thread without any external or paid LLM calls.
 * Extracts participants, linked task IDs, decisions, action items, and key message points.
 */
export function buildDeterministicThreadSummary(input: {
  title: string;
  linkedTaskId: string | null;
  messages: ReadonlyArray<
    Pick<ThreadMessageRow, "author_type" | "author_id" | "body" | "linked_task_id" | "created_at">
  >;
}): ThreadSummaryResult {
  const participants: string[] = [];
  const linkedTaskIds: string[] = [];
  const decisions: string[] = [];
  const actionItems: string[] = [];
  const keyPoints: string[] = [];

  if (input.linkedTaskId) {
    pushUnique(linkedTaskIds, input.linkedTaskId);
  }

  for (let i = 0; i < input.messages.length; i += 1) {
    const msg = input.messages[i]!;
    const actorLabel = `${msg.author_type}:${msg.author_id}`;
    pushUnique(participants, actorLabel);

    if (msg.linked_task_id) {
      pushUnique(linkedTaskIds, msg.linked_task_id);
    }

    const bodyMentions = msg.body.match(TASK_MENTION_RE) ?? [];
    for (const mentionedTaskId of bodyMentions) {
      pushUnique(linkedTaskIds, mentionedTaskId);
    }

    const lines = msg.body
      .split(/\r?\n|(?<=[.!?])\s+/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (i === 0 || i === input.messages.length - 1) {
      pushUnique(keyPoints, `[${actorLabel}] ${clipText(msg.body, 180)}`);
    }

    for (const line of lines) {
      const lower = line.toLowerCase();
      if (
        /\b(decid\w*|agreed?|approved?|resolved?|ship(?:ped|ping)?|confirm(?:ed)?)\b/.test(lower)
      ) {
        pushUnique(decisions, `[${actorLabel}] ${clipText(line, 180)}`);
      }
      if (
        /\b(todo|action|next|follow[- ]?up|need(?:s)? to|must|should|assign(?:ed)?|fix|block(?:ed|er)?)\b/.test(
          lower,
        ) ||
        line.includes("@")
      ) {
        pushUnique(actionItems, `[${actorLabel}] ${clipText(line, 180)}`);
      }
    }
  }

  const lines: string[] = [
    `# Thread Summary: ${input.title}`,
    `Messages: ${input.messages.length}`,
    `Participants (${participants.length}): ${participants.length > 0 ? participants.join(", ") : "none"}`,
    `Linked Tasks (${linkedTaskIds.length}): ${linkedTaskIds.length > 0 ? linkedTaskIds.join(", ") : "none"}`,
  ];

  if (keyPoints.length > 0) {
    lines.push("", "Key Points:");
    for (const point of keyPoints.slice(0, 6)) {
      lines.push(`- ${point}`);
    }
  }

  const recentDecisions = decisions.slice(-6);
  const recentActionItems = actionItems.slice(-6);

  if (recentDecisions.length > 0) {
    lines.push("", "Decisions:");
    for (const decision of recentDecisions) {
      lines.push(`- ${decision}`);
    }
  }

  if (recentActionItems.length > 0) {
    lines.push("", "Action Items:");
    for (const action of recentActionItems) {
      lines.push(`- ${action}`);
    }
  }

  return {
    summary_text: lines.join("\n"),
    participants,
    linked_task_ids: linkedTaskIds,
    decisions: recentDecisions,
    action_items: recentActionItems,
  };
}

function mapTaskErrorStatus(reason: string): 400 | 403 | 404 {
  if (reason === "TENANT_BOUNDARY" || reason === "ROOM_MISMATCH") return 404;
  if (reason === "INVALID_INPUT" || reason === "INVALID_TRANSITION") return 400;
  return 403;
}

async function indexAndNotifyThreadMessage(
  env: Env,
  actor: { orgId: string; roomId: string; actorType: "human" | "employee"; actorId: string },
  input: {
    threadId: string;
    parentSeq: number | null;
    message: ThreadMessageRow;
    messageCount: number;
  },
): Promise<void> {
  if (input.parentSeq !== null && input.parentSeq > 0) {
    await env.DB.prepare(
      `INSERT INTO room_message_search_index (room_id, org_id, seq, body) VALUES (?, ?, ?, ?)`,
    )
      .bind(actor.roomId, actor.orgId, input.parentSeq, input.message.body)
      .run()
      .catch(() => {});
  }
  try {
    // RoomDO enforces pause/mute/rate-limit/turn-cap before waking mentioned agents and omits bridges.
    await env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`).notifyThreadReply({
      orgId: actor.orgId,
      roomId: actor.roomId,
      threadId: input.threadId,
      parentSeq: input.parentSeq,
      message: { ...input.message },
      messageId: input.message.id,
      actorType: actor.actorType,
      actorId: actor.actorId,
      body: input.message.body,
      messageCount: input.messageCount,
    });
  } catch {
    // Best-effort realtime broadcast and @mention wake after durable D1 insert.
  }
}

/** Registers Wave W3 message thread, task-linking, and deterministic summarizer routes. */
export function registerW3ThreadRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("W3_THREADS_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/threads", flag);
  app.use("/orgs/:orgId/rooms/:roomId/threads/*", flag);

  app.post("/orgs/:orgId/rooms/:roomId/threads", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
    }

    const rawTitle = typeof body.title === "string" ? body.title.trim() : "";
    if (!rawTitle || rawTitle.length > MAX_TITLE_LEN) {
      return jsonErr(c, 400, "INVALID_INPUT", "Thread title must be 1..200 characters.");
    }
    const title = redactSecrets(rawTitle);

    let rootEventSeq: number | null = null;
    if (body.root_event_seq !== undefined && body.root_event_seq !== null) {
      if (
        typeof body.root_event_seq !== "number" ||
        !Number.isSafeInteger(body.root_event_seq) ||
        body.root_event_seq < 0
      ) {
        return jsonErr(c, 400, "INVALID_INPUT", "root_event_seq must be a non-negative integer.");
      }
      rootEventSeq = body.root_event_seq;
      if (rootEventSeq > 0) {
        const { headSeq } = await c.env.ROOM.getByName(
          `room:${actor.orgId}:${actor.roomId}`,
        ).getHeadSeq({
          orgId: actor.orgId,
          roomId: actor.roomId,
        });
        if (rootEventSeq > headSeq) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "root_event_seq must not exceed the room head sequence.",
          );
        }
      }
    }

    let linkedTaskId: string | null = null;
    if (body.linked_task_id !== undefined && body.linked_task_id !== null) {
      if (typeof body.linked_task_id !== "string" || !isId(body.linked_task_id, "task")) {
        return jsonErr(c, 400, "INVALID_INPUT", "linked_task_id must be a valid task ID.");
      }
      const taskRow = await c.env.DB.prepare(
        `SELECT id FROM tasks WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(actor.orgId, actor.roomId, body.linked_task_id)
        .first<{ id: string }>();
      if (!taskRow) {
        return jsonErr(c, 404, "NOT_FOUND", "Linked task was not found in this room.");
      }
      linkedTaskId = taskRow.id;
    }

    let initialBody: string | null = null;
    if (body.body !== undefined && body.body !== null) {
      if (typeof body.body !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "body must be a string.");
      }
      const trimmedBody = body.body.trim();
      if (trimmedBody.length > MAX_BODY_LEN) {
        return jsonErr(c, 400, "INVALID_INPUT", "body exceeds maximum length.");
      }
      if (trimmedBody.length > 0) {
        initialBody = redactSecrets(trimmedBody);
      }
    }

    const threadId = makeThreadId();
    const nowIso = new Date().toISOString();
    const messageCount = initialBody !== null ? 1 : 0;

    const thread: ThreadRow = {
      id: threadId,
      org_id: actor.orgId,
      room_id: actor.roomId,
      root_event_seq: rootEventSeq,
      title,
      linked_task_id: linkedTaskId,
      summary_text: null,
      summarized_at: null,
      message_count: messageCount,
      created_by_type: actor.actorType,
      created_by_id: actor.actorId,
      created_at: nowIso,
      updated_at: nowIso,
    };

    if (actor.actorType === "employee") {
      const threadIdemKey = resolveIdempotencyKey(c.req.header("x-idempotency-key"), "w3_thread");
      const moderation = await moderateEmployeeMessageIfNeeded(c.env, {
        orgId: actor.orgId,
        roomId: actor.roomId,
        employeeId: actor.actorId,
        body: initialBody ?? title,
        threadId,
        metadata: {
          source: "w3_thread_create",
          idempotency_key: threadIdemKey,
          thread_title: title,
          title_only: initialBody === null,
          root_event_seq: rootEventSeq,
          task_id: linkedTaskId,
        },
      });
      if (moderation.action === "deny") {
        return jsonErr(c, moderation.status, moderation.code, moderation.message);
      }
      if (moderation.action === "queued") {
        const pendingThread = await c.env.DB.prepare(
          `SELECT * FROM w3_message_threads WHERE org_id = ? AND room_id = ? AND id = ?`,
        )
          .bind(actor.orgId, actor.roomId, moderation.threadId)
          .first<ThreadRow>();
        if (!pendingThread) {
          return jsonErr(c, 409, "THREAD_NOT_FOUND", "Thread is no longer awaiting approval.");
        }
        if (pendingThread.id === threadId) {
          await recordRoomActivity(c.env.DB, actor, "thread.create.pending", pendingThread.id);
        }
        return c.json(
          {
            status: moderation.status,
            pending_message_id: moderation.id,
            created_at: moderation.created_at,
            thread_id: pendingThread.id,
            thread: pendingThread,
            messages: [],
          },
          202,
        );
      }
    }

    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO w3_message_threads (
           id, org_id, room_id, root_event_seq, title, linked_task_id,
           summary_text, summarized_at, message_count,
           created_by_type, created_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
      ).bind(
        thread.id,
        thread.org_id,
        thread.room_id,
        thread.root_event_seq,
        thread.title,
        thread.linked_task_id,
        thread.message_count,
        thread.created_by_type,
        thread.created_by_id,
        thread.created_at,
        thread.updated_at,
      ),
    ];

    let initialMessage: ThreadMessageRow | null = null;
    if (initialBody !== null) {
      initialMessage = {
        id: makeThreadMessageId(),
        thread_id: threadId,
        org_id: actor.orgId,
        room_id: actor.roomId,
        author_type: actor.actorType,
        author_id: actor.actorId,
        body: initialBody,
        linked_task_id: linkedTaskId,
        created_at: nowIso,
      };
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO w3_thread_messages (
             id, thread_id, org_id, room_id, author_type, author_id, body, linked_task_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          initialMessage.id,
          initialMessage.thread_id,
          initialMessage.org_id,
          initialMessage.room_id,
          initialMessage.author_type,
          initialMessage.author_id,
          initialMessage.body,
          initialMessage.linked_task_id,
          initialMessage.created_at,
        ),
      );
    }

    await c.env.DB.batch(statements);
    await recordRoomActivity(c.env.DB, actor, "thread.create", threadId);

    if (initialMessage !== null) {
      await indexAndNotifyThreadMessage(c.env, actor, {
        threadId,
        parentSeq: rootEventSeq,
        message: initialMessage,
        messageCount,
      });
    }

    return c.json(
      {
        thread,
        messages: initialMessage ? [initialMessage] : [],
      },
      201,
    );
  });

  app.get("/orgs/:orgId/rooms/:roomId/threads", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const rawLimit = c.req.query("limit");
    let limit = 50;
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
        return jsonErr(c, 400, "INVALID_INPUT", "limit must be an integer between 1 and 100.");
      }
      limit = parsed;
    }

    const rawSeq = c.req.query("root_event_seq");
    if (rawSeq !== undefined) {
      const seq = Number(rawSeq);
      if (!Number.isSafeInteger(seq) || seq < 0) {
        return jsonErr(c, 400, "INVALID_INPUT", "root_event_seq must be a non-negative integer.");
      }
      const rows = await c.env.DB.prepare(
        `${VISIBLE_THREADS} AND root_event_seq = ? ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`,
      )
        .bind(actor.orgId, actor.roomId, seq, limit)
        .all<ThreadRow>();
      return c.json({ threads: rows.results ?? [] });
    }

    const rows = await c.env.DB.prepare(
      `${VISIBLE_THREADS} ORDER BY updated_at DESC, rowid DESC
       LIMIT ?`,
    )
      .bind(actor.orgId, actor.roomId, limit)
      .all<ThreadRow>();

    return c.json({ threads: rows.results ?? [] });
  });

  app.get("/orgs/:orgId/rooms/:roomId/threads/:threadId", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const threadId = c.req.param("threadId");
    if (!THREAD_ID_RE.test(threadId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Thread was not found.");
    }

    const thread = await c.env.DB.prepare(`${VISIBLE_THREADS} AND id = ?`)
      .bind(actor.orgId, actor.roomId, threadId)
      .first<ThreadRow>();
    if (!thread) {
      return jsonErr(c, 404, "NOT_FOUND", "Thread was not found.");
    }

    const msgRows = await c.env.DB.prepare(
      `SELECT * FROM w3_thread_messages
       WHERE org_id = ? AND room_id = ? AND thread_id = ?
       ORDER BY created_at ASC, rowid ASC
       LIMIT 500`,
    )
      .bind(actor.orgId, actor.roomId, threadId)
      .all<ThreadMessageRow>();

    return c.json({
      thread,
      messages: msgRows.results ?? [],
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/threads/:threadId/replies", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const threadId = c.req.param("threadId");
    if (!THREAD_ID_RE.test(threadId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Thread was not found.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
    }

    const rawBody = typeof body.body === "string" ? body.body.trim() : "";
    if (!rawBody || rawBody.length > MAX_BODY_LEN) {
      return jsonErr(c, 400, "INVALID_INPUT", "Reply body must be 1..16000 characters.");
    }
    const sanitizedBody = redactSecrets(rawBody);

    const hasLinkedTaskId = body.linked_task_id !== undefined && body.linked_task_id !== null;
    const hasCreateTask = body.create_task !== undefined && body.create_task !== null;
    if (hasLinkedTaskId && hasCreateTask) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Provide either linked_task_id or create_task, not both.",
      );
    }

    const existingThread = await c.env.DB.prepare(`${VISIBLE_THREADS} AND id = ?`)
      .bind(actor.orgId, actor.roomId, threadId)
      .first<ThreadRow>();
    if (!existingThread) {
      return jsonErr(c, 404, "NOT_FOUND", "Thread was not found.");
    }

    let resolvedTaskId: string | null = null;
    let createdTask: { task_id: string; state: string | null; assignee_id: string | null } | null =
      null;

    if (hasLinkedTaskId) {
      if (typeof body.linked_task_id !== "string" || !isId(body.linked_task_id, "task")) {
        return jsonErr(c, 400, "INVALID_INPUT", "linked_task_id must be a valid task ID.");
      }
      const taskRow = await c.env.DB.prepare(
        `SELECT id FROM tasks WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(actor.orgId, actor.roomId, body.linked_task_id)
        .first<{ id: string }>();
      if (!taskRow) {
        return jsonErr(c, 404, "NOT_FOUND", "Linked task was not found in this room.");
      }
      resolvedTaskId = taskRow.id;
    }

    if (actor.actorType === "employee") {
      const idempotencyKey = resolveIdempotencyKey(c.req.header("x-idempotency-key"), "w3_reply");
      const moderation = await moderateEmployeeMessageIfNeeded(c.env, {
        orgId: actor.orgId,
        roomId: actor.roomId,
        employeeId: actor.actorId,
        body: sanitizedBody,
        threadId,
        createsTask: hasCreateTask,
        metadata: {
          source: "w3_thread_reply",
          task_id: resolvedTaskId,
          idempotency_key: idempotencyKey,
        },
      });
      if (moderation.action === "deny") {
        return jsonErr(c, moderation.status, moderation.code, moderation.message);
      }
      if (moderation.action === "queued") {
        return c.json(
          {
            status: moderation.status,
            pending_message_id: moderation.id,
            created_at: moderation.created_at,
          },
          202,
        );
      }
    }

    if (hasCreateTask) {
      const taskAccess = await w2RoomAccess(c, "task.create");
      if (taskAccess instanceof Response) return taskAccess;

      const rawCreate = body.create_task;
      if (!rawCreate || typeof rawCreate !== "object" || Array.isArray(rawCreate)) {
        return jsonErr(c, 400, "INVALID_INPUT", "create_task must be a JSON object.");
      }
      const spec = rawCreate as Record<string, unknown>;
      const taskTitle = typeof spec.title === "string" ? redactSecrets(spec.title.trim()) : "";
      if (!isSingleLineTaskTitle(taskTitle)) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "create_task.title must be a single-line string (1..120 chars).",
        );
      }

      let taskObjective: string;
      if (spec.objective !== undefined && spec.objective !== null) {
        if (typeof spec.objective !== "string") {
          return jsonErr(c, 400, "INVALID_INPUT", "create_task.objective must be a string.");
        }
        const trimmedObj = redactSecrets(spec.objective.trim());
        if (!isValidTaskObjective(trimmedObj)) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "create_task.objective must be 1..2000 valid characters.",
          );
        }
        taskObjective = trimmedObj;
      } else {
        taskObjective = sanitizeObjectiveFallback(sanitizedBody, taskTitle);
      }

      let assigneeId: string | null = null;
      if (spec.assignee_id !== undefined && spec.assignee_id !== null) {
        const assignAccess = await w2RoomAccess(c, "task.assign");
        if (assignAccess instanceof Response) return assignAccess;

        if (typeof spec.assignee_id !== "string" || !isId(spec.assignee_id, "emp")) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "create_task.assignee_id must be a valid employee ID.",
          );
        }
        const eligibleAssignee = await c.env.DB.prepare(
          `SELECT rr.role AS room_role
           FROM room_memberships rm
           JOIN employees e
             ON e.org_id = rm.org_id
            AND e.id = rm.employee_id
            AND e.status = 'active'
           LEFT JOIN room_roles rr
             ON rr.org_id = rm.org_id
            AND rr.room_id = rm.room_id
            AND rr.actor_type = 'employee'
            AND rr.actor_id = rm.employee_id
           WHERE rm.org_id = ?
             AND rm.room_id = ?
             AND rm.employee_id = ?
             AND rm.status = 'active'`,
        )
          .bind(actor.orgId, actor.roomId, spec.assignee_id)
          .first<{ room_role: string | null }>();
        if (!eligibleAssignee) {
          return jsonErr(
            c,
            404,
            "NOT_FOUND",
            "Task assignee is not an active employee member of this room.",
          );
        }
        if (eligibleAssignee.room_role === "agent_readonly") {
          return jsonErr(c, 403, "FORBIDDEN", "Read-only room agents cannot be assigned tasks.");
        }
        assigneeId = spec.assignee_id;
      }

      const idempotencyKey = resolveIdempotencyKey(c.req.header("x-idempotency-key"), "w3_thr");

      const taskStub = c.env.TASK.getByName(`tasks:${actor.orgId}`);
      const created = await taskStub.execute({
        orgId: actor.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        idempotencyKey,
        command: "create",
        taskId: null,
        assigneeId: null,
        title: taskTitle,
        objective: taskObjective,
        roomId: actor.roomId,
        dependsOn: [],
        expectedRoomId: actor.roomId,
      });

      if (created.decision !== "ALLOW" || !created.taskId) {
        return jsonErr(
          c,
          mapTaskErrorStatus(created.reason),
          created.reason,
          "Failed to create linked task.",
        );
      }

      resolvedTaskId = created.taskId;
      await c.env.DB.prepare(
        `INSERT INTO room_board (org_id, room_id, task_id)
         VALUES (?, ?, ?)
         ON CONFLICT DO NOTHING`,
      )
        .bind(actor.orgId, actor.roomId, created.taskId)
        .run();

      let finalState = created.state;
      let finalAssigneeId: string | null = null;

      if (assigneeId) {
        const assigned = await taskStub.execute({
          orgId: actor.orgId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          idempotencyKey: `w3_thrasg_${randomHex(10)}`,
          command: "assign",
          taskId: created.taskId,
          assigneeId,
          title: null,
          objective: null,
          roomId: actor.roomId,
          dependsOn: [],
          expectedRoomId: actor.roomId,
        });
        if (assigned.decision !== "ALLOW") {
          return jsonErr(
            c,
            mapTaskErrorStatus(assigned.reason),
            assigned.reason,
            "Task was created but assignment failed.",
          );
        }
        finalState = assigned.state;
        finalAssigneeId = assigneeId;
      }

      createdTask = {
        task_id: created.taskId,
        state: finalState,
        assignee_id: finalAssigneeId,
      };
    }

    const nowIso = new Date().toISOString();
    const message: ThreadMessageRow = {
      id: makeThreadMessageId(),
      thread_id: threadId,
      org_id: actor.orgId,
      room_id: actor.roomId,
      author_type: actor.actorType,
      author_id: actor.actorId,
      body: sanitizedBody,
      linked_task_id: resolvedTaskId,
      created_at: nowIso,
    };

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO w3_thread_messages (
           id, thread_id, org_id, room_id, author_type, author_id, body, linked_task_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        message.id,
        message.thread_id,
        message.org_id,
        message.room_id,
        message.author_type,
        message.author_id,
        message.body,
        message.linked_task_id,
        message.created_at,
      ),
      c.env.DB.prepare(
        `UPDATE w3_message_threads
         SET message_count = message_count + 1,
             updated_at = ?,
             linked_task_id = COALESCE(linked_task_id, ?)
         WHERE org_id = ? AND room_id = ? AND id = ?`,
      ).bind(nowIso, resolvedTaskId, actor.orgId, actor.roomId, threadId),
    ]);

    const updatedThread = await c.env.DB.prepare(
      `SELECT * FROM w3_message_threads WHERE org_id = ? AND room_id = ? AND id = ?`,
    )
      .bind(actor.orgId, actor.roomId, threadId)
      .first<ThreadRow>();

    await recordRoomActivity(c.env.DB, actor, "thread.reply", message.id);

    const responseThread = updatedThread ?? {
      ...existingThread,
      message_count: existingThread.message_count + 1,
      updated_at: nowIso,
      linked_task_id: existingThread.linked_task_id ?? resolvedTaskId,
    };

    await indexAndNotifyThreadMessage(c.env, actor, {
      threadId,
      parentSeq: existingThread.root_event_seq,
      message,
      messageCount: responseThread.message_count,
    });

    return c.json(
      {
        message,
        thread: responseThread,
        ...(createdTask ? { created_task: createdTask } : {}),
      },
      201,
    );
  });

  app.post("/orgs/:orgId/rooms/:roomId/threads/:threadId/summarize", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const threadId = c.req.param("threadId");
    if (!THREAD_ID_RE.test(threadId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Thread was not found.");
    }

    const thread = await c.env.DB.prepare(`${VISIBLE_THREADS} AND id = ?`)
      .bind(actor.orgId, actor.roomId, threadId)
      .first<ThreadRow>();
    if (!thread) {
      return jsonErr(c, 404, "NOT_FOUND", "Thread was not found.");
    }

    const msgRows = await c.env.DB.prepare(
      `SELECT * FROM w3_thread_messages
       WHERE org_id = ? AND room_id = ? AND thread_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 500`,
    )
      .bind(actor.orgId, actor.roomId, threadId)
      .all<ThreadMessageRow>();

    const messages = [...(msgRows.results ?? [])].reverse();
    if (messages.length === 0) {
      return jsonErr(c, 400, "EMPTY_THREAD", "Cannot summarize a thread with no messages.");
    }

    const summary = buildDeterministicThreadSummary({
      title: thread.title,
      linkedTaskId: thread.linked_task_id,
      messages,
    });

    const summarizedAt = new Date().toISOString();
    const updatedThread = await c.env.DB.prepare(
      `UPDATE w3_message_threads
       SET summary_text = ?, summarized_at = ?, updated_at = ?
       WHERE org_id = ? AND room_id = ? AND id = ?
       RETURNING *`,
    )
      .bind(summary.summary_text, summarizedAt, summarizedAt, actor.orgId, actor.roomId, threadId)
      .first<ThreadRow>();

    await recordRoomActivity(c.env.DB, actor, "thread.summarize", threadId);

    return c.json({
      ...(updatedThread ? { thread: updatedThread } : {}),
      thread_id: threadId,
      summary_text: summary.summary_text,
      summarized_at: summarizedAt,
      message_count: messages.length,
      total_message_count: thread.message_count,
      participants: summary.participants,
      linked_task_ids: summary.linked_task_ids,
    });
  });
}
