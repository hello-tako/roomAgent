import { isId, redactSecrets } from "@ai-company/domain";
import type { Context } from "hono";
import { historyCutoffIso } from "./entitlements";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { limitedBody } from "./platform-control";
import type { ApiApp } from "./room-access";
import { isUltraFlagEnabled } from "./ultra-flags";
import { resolveW7HistoryDays } from "./w7-metering-billing";
import { enforceW7RoomRbacIfEnabled, resolveW7HumanRole } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413;

interface VerifiedPrincipal {
  orgId: string;
  actorType: "human" | "employee";
  actorId: string;
}

interface VerifiedRoomActor extends VerifiedPrincipal {
  roomId: string;
  roomRole: string | null;
}

const READONLY_SCOPES = new Set(["room.read", "task.read", "artifact.read"]);
const COMMENT_ID_RE = /^tcmt_[0-9a-f]{32}$/;
const POSITIVE_INT_RE = /^[1-9]\d{0,9}$/;
const NON_NEG_INT_RE = /^\d{1,12}$/;
const BATCH_IN_CHUNK = 80;
const MAX_SMALL_BODY_BYTES = 4_096;
const MAX_COMMENT_BODY_BYTES = 16_384;
const MAX_COMMENT_CHARS = 4_000;
const MAX_SEARCH_QUERY_CHARS = 200;
const MAX_REACTION_SEQS = 200;
const MAX_REACTION_ROWS = 4_000;
const MAX_DISTINCT_EMOJIS_PER_MESSAGE = 20;
const MAX_REACTIONS_PER_ACTOR_PER_MESSAGE = 12;
const MAX_ARTIFACTS_PER_TASK = 50;
const GUEST_SCOPE_PAIR_CHUNK = 40;
const EMOJI_RE =
  /^(?:\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:\p{Emoji_Modifier})?)*|[0-9#*]\uFE0F?\u20E3|\p{Regional_Indicator}{2})$/u;

function jsonErr(c: Ctx, status: ErrorStatus, code: string, message: string): Response {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function cookieContext(c: Ctx) {
  return {
    cookieHeader: c.req.header("cookie"),
    method: c.req.method,
    csrfHeader: c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf"),
    origin: c.req.header("origin"),
    referer: c.req.header("referer"),
    request: c.req.raw,
  };
}

function mapPrincipalFailure(c: Ctx, reason: string, notFoundMessage: string): Response {
  if (reason === "TENANT_BOUNDARY") {
    return jsonErr(c, 404, "NOT_FOUND", notFoundMessage);
  }
  const forbidden =
    reason === "CSRF_INVALID" ||
    reason === "NO_SCOPE" ||
    reason === "NO_PERMISSION" ||
    reason === "SUSPENDED_AGENT_DENY" ||
    reason === "TOKEN_ROOM_SCOPE_MISMATCH" ||
    reason === "SCOPE_ATTENUATED_DENIED";
  return jsonErr(
    c,
    forbidden ? 403 : 401,
    reason || "SESSION_INVALID",
    forbidden
      ? "Request was rejected."
      : reason === "TOTP_REQUIRED"
        ? "Two-factor authentication is required."
        : "Session is not valid.",
  );
}

async function resolvePrincipal(
  c: Ctx,
  orgId: string,
  scope: string,
  notFoundMessage = "Organization was not found.",
): Promise<Response | VerifiedPrincipal> {
  if (!isId(orgId, "org")) {
    return jsonErr(c, 404, "NOT_FOUND", notFoundMessage);
  }
  const auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    scope,
    cookieContext(c),
  );
  if (auth.decision !== "ALLOW" || !auth.actorType || !auth.actorId) {
    return mapPrincipalFailure(c, auth.reason, notFoundMessage);
  }
  return { orgId, actorType: auth.actorType, actorId: auth.actorId };
}

async function authorizeRoomMember(
  c: Ctx,
  principal: VerifiedPrincipal,
  roomId: string,
  scope: string,
): Promise<Response | VerifiedRoomActor> {
  if (!isId(roomId, "room")) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }
  const row = await c.env.DB.prepare(
    `SELECT rr.role AS room_role,
            EXISTS(
              SELECT 1 FROM room_memberships m
              WHERE m.org_id = r.org_id AND m.room_id = r.id
                AND m.employee_id = ? AND m.status = 'active'
            ) AS joined,
            (
              SELECT e.moderation_mode FROM employees e
              WHERE e.org_id = r.org_id AND e.id = ? LIMIT 1
            ) AS moderation_mode
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     LEFT JOIN room_roles rr
       ON rr.org_id = r.org_id AND rr.room_id = r.id
      AND rr.actor_type = ? AND rr.actor_id = ?
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'`,
  )
    .bind(
      principal.actorId,
      principal.actorId,
      principal.actorType,
      principal.actorId,
      principal.orgId,
      roomId,
    )
    .first<{ room_role: string | null; joined: number; moderation_mode: string | null }>();
  if (!row) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }
  if (principal.actorType === "employee") {
    if (!row.joined) {
      return jsonErr(c, 403, "NOT_MEMBER", "Actor is not an active member of this room.");
    }
    if (row.room_role === "agent_readonly" && !READONLY_SCOPES.has(scope)) {
      return jsonErr(c, 403, "FORBIDDEN", "Read-only agents cannot perform mutations.");
    }
    if (row.moderation_mode === "read_only" && !READONLY_SCOPES.has(scope)) {
      return jsonErr(c, 403, "AGENT_READ_ONLY", "Read-only agents cannot perform mutations.");
    }
  } else {
    const w7Rbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      principal.orgId,
      principal.actorId,
      roomId,
      scope,
    );
    if (!w7Rbac.allow) {
      return jsonErr(c, 403, w7Rbac.reason, "Room access was rejected.");
    }
  }
  const decision = await c.env.ORGANIZATION.getByName(`org:${principal.orgId}`).authorize({
    orgId: principal.orgId,
    actorType: principal.actorType,
    actorId: principal.actorId,
    action: scope,
    resourceType: "room",
    resourceId: roomId,
  });
  if (decision.decision !== "ALLOW") {
    return jsonErr(
      c,
      decision.reason === "TENANT_BOUNDARY" ? 404 : 403,
      decision.reason,
      "Permission denied.",
    );
  }
  return { ...principal, roomId, roomRole: row.room_role };
}

async function roomChatAccess(c: Ctx, scope: string): Promise<Response | VerifiedRoomActor> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }
  const principal = await resolvePrincipal(c, orgId, scope, "Room was not found.");
  if (principal instanceof Response) return principal;
  return authorizeRoomMember(c, principal, roomId, scope);
}

async function isHumanOrgAdmin(env: Env, orgId: string, userId: string): Promise<boolean> {
  if (isUltraFlagEnabled(env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const resolved = await resolveW7HumanRole(env, orgId, userId);
    if (!resolved.active || (resolved.role !== "owner" && resolved.role !== "admin")) {
      return false;
    }
  }
  const row = await env.DB.prepare(
    `SELECT o.created_by_user_id AS owner_id,
            (SELECT m.role FROM organization_human_memberships m
             WHERE m.org_id = o.id AND m.user_id = ? AND m.status = 'active' LIMIT 1) AS member_role
     FROM organizations o
     WHERE o.id = ? AND o.status = 'active'`,
  )
    .bind(userId, orgId)
    .first<{ owner_id: string; member_role: string | null }>();
  if (!row) return false;
  return row.owner_id === userId || row.member_role === "owner" || row.member_role === "admin";
}

async function readBoundedJsonObject(
  c: Ctx,
  maxBytes: number,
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
      response: jsonErr(
        c,
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds ${Math.floor(maxBytes / 1024)} KiB limit.`,
      ),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Expected valid JSON body.") };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Expected JSON object.") };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function chunkValues<T>(items: readonly T[], size = BATCH_IN_CHUNK): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function isValidEmoji(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 32) return false;
  if ([...value].length > 16) return false;
  return EMOJI_RE.test(value);
}

function parsePositiveSeq(raw: string | undefined): number | null {
  if (!raw || !POSITIVE_INT_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function parseClampedLimit(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) return null;
  return Math.min(max, Math.max(min, n));
}

function escapeLikePattern(term: string): string {
  return term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function buildSnippet(body: string, query: string, maxLen = 160): string {
  const normalized = body.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  const idx = normalized.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return `${normalized.slice(0, maxLen - 1)}…`;
  const half = Math.floor((maxLen - query.length) / 2);
  const start = Math.max(0, idx - Math.max(16, half));
  const end = Math.min(normalized.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  return `${prefix}${normalized.slice(start, end).trim()}${suffix}`;
}

function hasDisallowedCommentControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x7f) return true;
    if (code <= 0x1f && code !== 9 && code !== 10) return true;
  }
  return false;
}

async function resolveRoomHistoryCutoff(env: Env, orgId: string): Promise<string | undefined> {
  if (isUltraFlagEnabled(env, "W7_ENTITLEMENTS_V2_ENABLED")) {
    const historyDays = await resolveW7HistoryDays(env, orgId);
    if (historyDays !== null) {
      return new Date(Date.now() - historyDays * 86_400_000).toISOString();
    }
    return undefined;
  }
  return historyCutoffIso(env, orgId);
}

async function broadcastBestEffort(
  env: Env,
  orgId: string,
  roomId: string,
  type: string,
  data: Record<string, unknown>,
): Promise<void> {
  try {
    await env.ROOM.getByName(`room:${orgId}:${roomId}`).broadcastRoomEvent({
      orgId,
      roomId,
      type,
      data,
    });
  } catch {
    // Best-effort realtime notification after durable D1 write.
  }
}

async function resolveTaskCommentAccess(
  c: Ctx,
  scope: "room.read" | "room.message.send",
): Promise<Response | { actor: VerifiedRoomActor; taskId: string; roomId: string }> {
  const orgId = c.req.param("orgId");
  const taskId = c.req.param("taskId");
  if (!isId(orgId, "org") || !isId(taskId, "task")) {
    return jsonErr(c, 404, "NOT_FOUND", "Task was not found.");
  }
  const principal = await resolvePrincipal(c, orgId, "task.read", "Task was not found.");
  if (principal instanceof Response) return principal;
  const taskDecision = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: principal.actorType,
    actorId: principal.actorId,
    action: "task.read",
    resourceType: "task",
    resourceId: taskId,
  });
  if (taskDecision.decision !== "ALLOW") {
    return jsonErr(
      c,
      taskDecision.reason === "TENANT_BOUNDARY" ? 404 : 403,
      taskDecision.reason,
      "Permission denied.",
    );
  }
  const taskRow = await c.env.DB.prepare(
    `SELECT id, room_id FROM tasks WHERE org_id = ? AND id = ?`,
  )
    .bind(orgId, taskId)
    .first<{ id: string; room_id: string | null }>();
  if (!taskRow) {
    return jsonErr(c, 404, "NOT_FOUND", "Task was not found.");
  }
  if (!taskRow.room_id) {
    return jsonErr(c, 400, "INVALID_INPUT", "Task is not attached to a room.");
  }
  if (scope === "room.message.send") {
    const writePrincipal = await resolvePrincipal(c, orgId, scope, "Task was not found.");
    if (writePrincipal instanceof Response) return writePrincipal;
  }
  const roomActor = await authorizeRoomMember(c, principal, taskRow.room_id, scope);
  if (roomActor instanceof Response) return roomActor;
  return { actor: roomActor, taskId: taskRow.id, roomId: taskRow.room_id };
}

/** Registers M2 room chat UX routes (search, pagination, reactions, read receipts, typing, task comments, PR list). */
export function registerRoomChatRoutes(app: ApiApp): void {
  // 1. In-room message search (FTS5 trigram for >= 3 code points, escaped LIKE for < 3)
  app.get("/orgs/:orgId/rooms/:roomId/messages/search", async (c) => {
    const actor = await roomChatAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const rawQuery = c.req.query("q");
    const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
    if (query.length < 1 || query.length > MAX_SEARCH_QUERY_CHARS || query.includes("\0")) {
      return jsonErr(c, 400, "INVALID_INPUT", "Query must be 1..200 characters.");
    }
    const limit = parseClampedLimit(c.req.query("limit"), 20, 1, 50);
    if (limit === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be a valid integer.");
    }

    const cutoffIso = await resolveRoomHistoryCutoff(c.env, actor.orgId);
    let minSeq: number | null = null;
    if (cutoffIso) {
      const seqRes = await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`).minSeqSince({
        orgId: actor.orgId,
        roomId: actor.roomId,
        minCreatedAt: cutoffIso,
      });
      if (seqRes.minSeq === null) {
        return c.json({ items: [], query });
      }
      minSeq = seqRes.minSeq;
    }

    const useFts = [...query].length >= 3;
    const minSeqSql = minSeq !== null ? "AND CAST(seq AS INTEGER) >= ?" : "";
    const minSeqBinds = minSeq !== null ? [minSeq] : [];

    const rows = useFts
      ? await c.env.DB.prepare(
          `SELECT seq, body
           FROM room_message_search_index
           WHERE room_message_search_index MATCH ?
             AND org_id = ?
             AND room_id = ?
             ${minSeqSql}
           ORDER BY CAST(seq AS INTEGER) DESC, rowid DESC
           LIMIT ?`,
        )
          .bind(
            `"${query.replaceAll('"', '""')}"`,
            actor.orgId,
            actor.roomId,
            ...minSeqBinds,
            limit,
          )
          .all<{ seq: number | string; body: string }>()
      : await c.env.DB.prepare(
          `SELECT seq, body
           FROM room_message_search_index
           WHERE org_id = ?
             AND room_id = ?
             AND body LIKE ? ESCAPE '\\'
             ${minSeqSql}
           ORDER BY CAST(seq AS INTEGER) DESC, rowid DESC
           LIMIT ?`,
        )
          .bind(actor.orgId, actor.roomId, `%${escapeLikePattern(query)}%`, ...minSeqBinds, limit)
          .all<{ seq: number | string; body: string }>();

    return c.json({
      items: (rows.results ?? []).map((row) => ({
        seq: Number(row.seq),
        body: row.body,
        snippet: buildSnippet(row.body, query),
      })),
      query,
    });
  });

  // 2. Room message history / backward (before) & forward (since_seq) pagination
  app.get("/orgs/:orgId/rooms/:roomId/messages", async (c) => {
    const actor = await roomChatAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const rawBefore = c.req.query("before");
    const rawSince = c.req.query("since_seq") ?? c.req.query("after");
    if (rawBefore !== undefined && rawSince !== undefined) {
      return jsonErr(c, 400, "INVALID_INPUT", "Provide either before or since_seq, not both.");
    }
    const limit = parseClampedLimit(c.req.query("limit"), 50, 1, 100);
    if (limit === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be a valid integer.");
    }
    const minCreatedAt = await resolveRoomHistoryCutoff(c.env, actor.orgId);
    const stub = c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`);

    if (rawSince !== undefined) {
      if (!NON_NEG_INT_RE.test(rawSince) || !Number.isSafeInteger(Number(rawSince))) {
        return jsonErr(c, 400, "INVALID_INPUT", "since_seq must be a non-negative integer.");
      }
      const afterSeq = Number(rawSince);
      const log = await stub.eventsSince({
        orgId: actor.orgId,
        roomId: actor.roomId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        afterSeq,
        ...(minCreatedAt ? { minCreatedAt } : {}),
      });
      if (log.decision !== "ALLOW") {
        if (log.reason === "INVALID_SEQUENCE" && afterSeq > log.seq) {
          return c.json({ room_id: actor.roomId, head_seq: log.seq, events: [], has_more: false });
        }
        const status: ErrorStatus =
          log.reason === "RESYNC_REQUIRED" ? 409 : log.reason === "TENANT_BOUNDARY" ? 404 : 403;
        return jsonErr(c, status, log.reason, "Room messages were rejected.");
      }
      return c.json({
        room_id: actor.roomId,
        head_seq: log.seq,
        events: log.events.slice(0, limit),
        has_more: log.events.length > limit,
      });
    }

    let beforeSeq: number | null = null;
    if (rawBefore !== undefined) {
      if (!NON_NEG_INT_RE.test(rawBefore) || !Number.isSafeInteger(Number(rawBefore))) {
        return jsonErr(c, 400, "INVALID_INPUT", "before must be a non-negative integer.");
      }
      beforeSeq = Number(rawBefore);
    }
    const log = await stub.history({
      orgId: actor.orgId,
      roomId: actor.roomId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      beforeSeq,
      limit,
      ...(minCreatedAt ? { minCreatedAt } : {}),
    });
    if (log.decision !== "ALLOW") {
      const status: ErrorStatus =
        log.reason === "INVALID_SEQUENCE" || log.reason === "INVALID_INPUT"
          ? 400
          : log.reason === "TENANT_BOUNDARY"
            ? 404
            : 403;
      return jsonErr(c, status, log.reason, "Room messages were rejected.");
    }
    return c.json({
      room_id: actor.roomId,
      head_seq: log.seq,
      events: log.events,
      has_more: Boolean(log.hasMore),
    });
  });

  // 3. Message reactions
  app.get("/orgs/:orgId/rooms/:roomId/reactions", async (c) => {
    const actor = await roomChatAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const rawSeqs = c.req.query("seqs");
    let parsedSeqs: number[] | null = null;
    let sinceSeq = 0;
    let sinceLimit = 200;

    if (rawSeqs !== undefined) {
      if (rawSeqs.trim() === "") {
        return c.json({ items: [] });
      }
      const parts = rawSeqs.split(",");
      if (parts.length > MAX_REACTION_SEQS) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `At most ${MAX_REACTION_SEQS} sequence numbers may be queried.`,
        );
      }
      const seqSet = new Set<number>();
      for (const part of parts) {
        const parsed = parsePositiveSeq(part.trim());
        if (parsed === null) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "seqs must be comma-separated positive integers.",
          );
        }
        seqSet.add(parsed);
      }
      parsedSeqs = [...seqSet];
    } else {
      const rawSince = c.req.query("since_seq");
      if (rawSince !== undefined) {
        if (!NON_NEG_INT_RE.test(rawSince) || !Number.isSafeInteger(Number(rawSince))) {
          return jsonErr(c, 400, "INVALID_INPUT", "since_seq must be a non-negative integer.");
        }
        sinceSeq = Number(rawSince);
      }
      const limit = parseClampedLimit(c.req.query("limit"), 200, 1, 500);
      if (limit === null) {
        return jsonErr(c, 400, "INVALID_INPUT", "limit must be a valid integer.");
      }
      sinceLimit = limit;
    }

    const cutoffIso = await resolveRoomHistoryCutoff(c.env, actor.orgId);
    let minSeq: number | null = null;
    if (cutoffIso) {
      const seqRes = await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`).minSeqSince({
        orgId: actor.orgId,
        roomId: actor.roomId,
        minCreatedAt: cutoffIso,
      });
      if (seqRes.minSeq === null) {
        return c.json({ items: [] });
      }
      minSeq = seqRes.minSeq;
    }

    let reactionRows: Array<{ seq: number; emoji: string; actor_id: string }>;
    if (parsedSeqs !== null) {
      const eligibleSeqs = minSeq !== null ? parsedSeqs.filter((s) => s >= minSeq) : parsedSeqs;
      if (eligibleSeqs.length === 0) {
        return c.json({ items: [] });
      }
      const minSeqSql = minSeq !== null ? "AND seq >= ?" : "";
      const minSeqBinds = minSeq !== null ? [minSeq] : [];
      const chunks = await Promise.all(
        chunkValues(eligibleSeqs).map((chunk) => {
          const ph = chunk.map(() => "?").join(", ");
          return c.env.DB.prepare(
            `SELECT seq, emoji, actor_id
             FROM room_message_reactions
             WHERE org_id = ? AND room_id = ? AND seq IN (${ph}) ${minSeqSql}
             ORDER BY seq ASC, created_at ASC, emoji ASC, actor_id ASC
             LIMIT ?`,
          )
            .bind(actor.orgId, actor.roomId, ...chunk, ...minSeqBinds, MAX_REACTION_ROWS)
            .all<{ seq: number; emoji: string; actor_id: string }>();
        }),
      );
      reactionRows = chunks.flatMap((res) => res.results ?? []);
      reactionRows.sort((a, b) => a.seq - b.seq || a.emoji.localeCompare(b.emoji));
      if (reactionRows.length > MAX_REACTION_ROWS) {
        reactionRows = reactionRows.slice(0, MAX_REACTION_ROWS);
      }
    } else {
      const effectiveSince = minSeq !== null ? Math.max(sinceSeq, minSeq) : sinceSeq;
      const res = await c.env.DB.prepare(
        `SELECT seq, emoji, actor_id
         FROM room_message_reactions
         WHERE org_id = ? AND room_id = ? AND seq >= ?
         ORDER BY seq ASC, created_at ASC, emoji ASC, actor_id ASC
         LIMIT ?`,
      )
        .bind(actor.orgId, actor.roomId, effectiveSince, sinceLimit)
        .all<{ seq: number; emoji: string; actor_id: string }>();
      reactionRows = res.results ?? [];
    }

    const grouped = new Map<
      string,
      { seq: number; emoji: string; count: number; actor_ids: string[]; reacted: boolean }
    >();
    for (const row of reactionRows) {
      const seq = Number(row.seq);
      const key = `${seq}\0${row.emoji}`;
      let entry = grouped.get(key);
      if (!entry) {
        entry = { seq, emoji: row.emoji, count: 0, actor_ids: [], reacted: false };
        grouped.set(key, entry);
      }
      entry.count += 1;
      entry.actor_ids.push(row.actor_id);
      if (row.actor_id === actor.actorId) entry.reacted = true;
    }
    return c.json({ items: [...grouped.values()] });
  });

  app.post("/orgs/:orgId/rooms/:roomId/messages/:seq/reactions", async (c) => {
    const actor = await roomChatAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const seq = parsePositiveSeq(c.req.param("seq"));
    if (seq === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "seq must be a positive integer.");
    }
    const body = await readBoundedJsonObject(c, MAX_SMALL_BODY_BYTES);
    if (!body.ok) return body.response;
    const emoji = body.value.emoji;
    if (!isValidEmoji(emoji)) {
      return jsonErr(c, 400, "INVALID_INPUT", "emoji must be a valid emoji sequence.");
    }
    const stub = c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`);
    const cutoffIso = await resolveRoomHistoryCutoff(c.env, actor.orgId);
    let headSeq: number;
    if (cutoffIso) {
      const seqRes = await stub.minSeqSince({
        orgId: actor.orgId,
        roomId: actor.roomId,
        minCreatedAt: cutoffIso,
      });
      headSeq = seqRes.headSeq;
      if (seqRes.minSeq === null || seq < seqRes.minSeq) {
        return jsonErr(c, 404, "NOT_FOUND", "Message sequence was not found.");
      }
    } else {
      headSeq = (await stub.getHeadSeq({ orgId: actor.orgId, roomId: actor.roomId })).headSeq;
    }
    if (seq > headSeq) {
      return jsonErr(c, 404, "NOT_FOUND", "Message sequence was not found.");
    }
    const nowIso = new Date().toISOString();
    const res = await c.env.DB.prepare(
      `INSERT OR IGNORE INTO room_message_reactions
         (org_id, room_id, seq, actor_id, emoji, created_at)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE (
         EXISTS (
           SELECT 1 FROM room_message_reactions
           WHERE org_id = ? AND room_id = ? AND seq = ? AND emoji = ?
         )
         OR (
           SELECT COUNT(DISTINCT emoji) FROM room_message_reactions
           WHERE org_id = ? AND room_id = ? AND seq = ?
         ) < ?
       )
       AND (
         SELECT COUNT(*) FROM room_message_reactions
         WHERE org_id = ? AND room_id = ? AND seq = ? AND actor_id = ?
       ) < ?`,
    )
      .bind(
        actor.orgId,
        actor.roomId,
        seq,
        actor.actorId,
        emoji,
        nowIso,
        actor.orgId,
        actor.roomId,
        seq,
        emoji,
        actor.orgId,
        actor.roomId,
        seq,
        MAX_DISTINCT_EMOJIS_PER_MESSAGE,
        actor.orgId,
        actor.roomId,
        seq,
        actor.actorId,
        MAX_REACTIONS_PER_ACTOR_PER_MESSAGE,
      )
      .run();
    if ((res.meta.changes ?? 0) > 0) {
      await broadcastBestEffort(c.env, actor.orgId, actor.roomId, "reaction.updated", {
        room_id: actor.roomId,
        seq,
        emoji,
        actor_id: actor.actorId,
        actor_type: actor.actorType,
        action: "add",
      });
    } else {
      const existing = await c.env.DB.prepare(
        `SELECT 1 AS ok FROM room_message_reactions
         WHERE org_id = ? AND room_id = ? AND seq = ? AND actor_id = ? AND emoji = ?
         LIMIT 1`,
      )
        .bind(actor.orgId, actor.roomId, seq, actor.actorId, emoji)
        .first<{ ok: number }>();
      if (!existing) {
        return jsonErr(
          c,
          409,
          "REACTION_LIMIT_REACHED",
          "Reaction limit reached for this message.",
        );
      }
    }
    return c.json({ ok: true, seq, emoji });
  });

  app.delete("/orgs/:orgId/rooms/:roomId/messages/:seq/reactions/:emoji", async (c) => {
    const actor = await roomChatAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const seq = parsePositiveSeq(c.req.param("seq"));
    if (seq === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "seq must be a positive integer.");
    }
    const emoji = c.req.param("emoji");
    if (!isValidEmoji(emoji)) {
      return jsonErr(c, 400, "INVALID_INPUT", "emoji is not valid.");
    }
    const res = await c.env.DB.prepare(
      `DELETE FROM room_message_reactions
       WHERE org_id = ? AND room_id = ? AND seq = ? AND actor_id = ? AND emoji = ?`,
    )
      .bind(actor.orgId, actor.roomId, seq, actor.actorId, emoji)
      .run();
    if ((res.meta.changes ?? 0) > 0) {
      await broadcastBestEffort(c.env, actor.orgId, actor.roomId, "reaction.updated", {
        room_id: actor.roomId,
        seq,
        emoji,
        actor_id: actor.actorId,
        actor_type: actor.actorType,
        action: "remove",
      });
    }
    return c.json({ ok: true, seq, emoji });
  });

  // 4. Human read receipts
  app.put("/orgs/:orgId/rooms/:roomId/read-receipt", async (c) => {
    const actor = await roomChatAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    if (actor.actorType !== "human") {
      return jsonErr(c, 403, "FORBIDDEN", "Read receipts are restricted to human users.");
    }
    const body = await readBoundedJsonObject(c, MAX_SMALL_BODY_BYTES);
    if (!body.ok) return body.response;
    const rawSeq = body.value.last_read_seq;
    if (typeof rawSeq !== "number" || !Number.isSafeInteger(rawSeq) || rawSeq < 0) {
      return jsonErr(c, 400, "INVALID_INPUT", "last_read_seq must be a non-negative integer.");
    }
    const { headSeq } = await c.env.ROOM.getByName(
      `room:${actor.orgId}:${actor.roomId}`,
    ).getHeadSeq({
      orgId: actor.orgId,
      roomId: actor.roomId,
    });
    const clampedSeq = Math.min(rawSeq, headSeq);
    const nowIso = new Date().toISOString();
    const upsertRes = await c.env.DB.prepare(
      `INSERT INTO room_human_read_receipts (room_id, user_id, last_read_seq, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(room_id, user_id) DO UPDATE SET
         last_read_seq = excluded.last_read_seq,
         updated_at = excluded.updated_at
       WHERE excluded.last_read_seq > room_human_read_receipts.last_read_seq`,
    )
      .bind(actor.roomId, actor.actorId, clampedSeq, nowIso)
      .run();
    let effectiveSeq = clampedSeq;
    if ((upsertRes.meta.changes ?? 0) > 0) {
      await broadcastBestEffort(c.env, actor.orgId, actor.roomId, "read_receipt.updated", {
        room_id: actor.roomId,
        user_id: actor.actorId,
        last_read_seq: effectiveSeq,
        updated_at: nowIso,
      });
    } else {
      const existing = await c.env.DB.prepare(
        `SELECT last_read_seq FROM room_human_read_receipts WHERE room_id = ? AND user_id = ?`,
      )
        .bind(actor.roomId, actor.actorId)
        .first<{ last_read_seq: number }>();
      effectiveSeq = Number(existing?.last_read_seq ?? clampedSeq);
    }
    return c.json({
      ok: true,
      room_id: actor.roomId,
      user_id: actor.actorId,
      last_read_seq: effectiveSeq,
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/read-receipts", async (c) => {
    const actor = await roomChatAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const rows = await c.env.DB.prepare(
      `SELECT r.user_id, u.display_name, r.last_read_seq, r.updated_at
       FROM room_human_read_receipts r
       LEFT JOIN human_users u ON u.id = r.user_id
       WHERE r.room_id = ?
       ORDER BY r.updated_at DESC, r.user_id ASC
       LIMIT 200`,
    )
      .bind(actor.roomId)
      .all<{
        user_id: string;
        display_name: string | null;
        last_read_seq: number;
        updated_at: string;
      }>();
    return c.json({
      items: (rows.results ?? []).map((row) => ({
        user_id: row.user_id,
        display_name: row.display_name ?? null,
        last_read_seq: Number(row.last_read_seq),
        updated_at: row.updated_at,
      })),
    });
  });

  // 5. Ephemeral typing trigger (HTTP mirror of RoomDO WS typing frame)
  app.post("/orgs/:orgId/rooms/:roomId/typing", async (c) => {
    const actor = await roomChatAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const body = await readBoundedJsonObject(c, 1_024);
    if (!body.ok) return body.response;
    if (typeof body.value.is_typing !== "boolean") {
      return jsonErr(c, 400, "INVALID_INPUT", "is_typing must be a boolean.");
    }
    const res = await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`).emitTyping({
      orgId: actor.orgId,
      roomId: actor.roomId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      isTyping: body.value.is_typing,
    });
    return c.json({ ok: res.ok, throttled: res.throttled });
  });

  // 6. Task comments
  app.get("/orgs/:orgId/tasks/:taskId/comments", async (c) => {
    const access = await resolveTaskCommentAccess(c, "room.read");
    if (access instanceof Response) return access;
    const { actor, taskId } = access;

    const limit = parseClampedLimit(c.req.query("limit"), 50, 1, 100);
    if (limit === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be a valid integer.");
    }
    const cursor = c.req.query("cursor");
    let cursorCreatedAt: string | null = null;
    if (cursor !== undefined) {
      if (!COMMENT_ID_RE.test(cursor)) {
        return jsonErr(c, 400, "INVALID_INPUT", "cursor is not valid.");
      }
      const cursorRow = await c.env.DB.prepare(
        `SELECT created_at FROM task_comments WHERE org_id = ? AND task_id = ? AND id = ?`,
      )
        .bind(actor.orgId, taskId, cursor)
        .first<{ created_at: string }>();
      if (!cursorRow) {
        return jsonErr(c, 400, "INVALID_INPUT", "cursor was not found.");
      }
      cursorCreatedAt = cursorRow.created_at;
    }

    const cursorSql = cursorCreatedAt
      ? "AND (tc.created_at > ? OR (tc.created_at = ? AND tc.id > ?))"
      : "";
    const cursorBinds = cursorCreatedAt && cursor ? [cursorCreatedAt, cursorCreatedAt, cursor] : [];
    const rows = await c.env.DB.prepare(
      `SELECT tc.id, tc.org_id, tc.room_id, tc.task_id, tc.actor_type, tc.actor_id, tc.body, tc.created_at,
              CASE
                WHEN tc.actor_type = 'human' THEN u.display_name
                WHEN tc.actor_type = 'agent' THEN e.display_name
                ELSE 'System'
              END AS actor_name
       FROM task_comments tc
       LEFT JOIN human_users u ON tc.actor_type = 'human' AND u.id = tc.actor_id
       LEFT JOIN employees e ON tc.actor_type = 'agent' AND e.org_id = tc.org_id AND e.id = tc.actor_id
       WHERE tc.org_id = ? AND tc.task_id = ? ${cursorSql}
       ORDER BY tc.created_at ASC, tc.id ASC
       LIMIT ?`,
    )
      .bind(actor.orgId, taskId, ...cursorBinds, limit + 1)
      .all<{
        id: string;
        org_id: string;
        room_id: string;
        task_id: string;
        actor_type: "human" | "agent" | "system";
        actor_id: string;
        actor_name: string | null;
        body: string;
        created_at: string;
      }>();

    const list = rows.results ?? [];
    const page = list.slice(0, limit).map((row) => ({
      ...row,
      actor_name: row.actor_name ?? null,
    }));
    const last = page[page.length - 1];
    return c.json({
      items: page,
      next_cursor: list.length > limit && last ? last.id : null,
    });
  });

  app.post("/orgs/:orgId/tasks/:taskId/comments", async (c) => {
    const access = await resolveTaskCommentAccess(c, "room.message.send");
    if (access instanceof Response) return access;
    const { actor, taskId, roomId } = access;

    const body = await readBoundedJsonObject(c, MAX_COMMENT_BODY_BYTES);
    if (!body.ok) return body.response;
    if (typeof body.value.body !== "string") {
      return jsonErr(c, 400, "INVALID_INPUT", "body must be a string.");
    }
    const normalized = body.value.body.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
    if (
      normalized.length < 1 ||
      normalized.length > MAX_COMMENT_CHARS ||
      hasDisallowedCommentControlChars(normalized)
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `Comment body must be 1..${MAX_COMMENT_CHARS} valid characters.`,
      );
    }
    const sanitized = redactSecrets(normalized);
    const storedActorType: "human" | "agent" = actor.actorType === "employee" ? "agent" : "human";
    const commentId = `tcmt_${randomHex(16)}`;
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO task_comments (id, org_id, room_id, task_id, actor_type, actor_id, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        commentId,
        actor.orgId,
        roomId,
        taskId,
        storedActorType,
        actor.actorId,
        sanitized,
        nowIso,
      )
      .run();

    const nameRow =
      storedActorType === "human"
        ? await c.env.DB.prepare(`SELECT display_name FROM human_users WHERE id = ?`)
            .bind(actor.actorId)
            .first<{ display_name: string }>()
        : await c.env.DB.prepare(`SELECT display_name FROM employees WHERE org_id = ? AND id = ?`)
            .bind(actor.orgId, actor.actorId)
            .first<{ display_name: string }>();

    const comment = {
      id: commentId,
      org_id: actor.orgId,
      room_id: roomId,
      task_id: taskId,
      actor_type: storedActorType,
      actor_id: actor.actorId,
      actor_name: nameRow?.display_name ?? null,
      body: sanitized,
      created_at: nowIso,
    };

    await broadcastBestEffort(c.env, actor.orgId, roomId, "task.comment.created", {
      room_id: roomId,
      task_id: taskId,
      comment,
    });
    return c.json({ comment }, 201);
  });

  app.delete("/orgs/:orgId/tasks/:taskId/comments/:commentId", async (c) => {
    const commentId = c.req.param("commentId");
    if (!COMMENT_ID_RE.test(commentId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Comment was not found.");
    }
    const access = await resolveTaskCommentAccess(c, "room.message.send");
    if (access instanceof Response) return access;
    const { actor, taskId } = access;

    if (actor.actorType === "employee" && actor.roomRole === "agent_readonly") {
      return jsonErr(c, 403, "FORBIDDEN", "Read-only agents cannot delete comments.");
    }
    const existing = await c.env.DB.prepare(
      `SELECT id, actor_type, actor_id FROM task_comments WHERE org_id = ? AND task_id = ? AND id = ?`,
    )
      .bind(actor.orgId, taskId, commentId)
      .first<{ id: string; actor_type: string; actor_id: string }>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Comment was not found.");
    }
    const expectedActorType = actor.actorType === "employee" ? "agent" : "human";
    const isAuthor =
      existing.actor_type === expectedActorType && existing.actor_id === actor.actorId;
    const canDelete =
      isAuthor ||
      (actor.actorType === "human" && (await isHumanOrgAdmin(c.env, actor.orgId, actor.actorId)));
    if (!canDelete) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only the author or an org admin can delete this comment.",
      );
    }
    const deleted = await c.env.DB.prepare(
      `DELETE FROM task_comments WHERE org_id = ? AND task_id = ? AND id = ?`,
    )
      .bind(actor.orgId, taskId, commentId)
      .run();
    if ((deleted.meta.changes ?? 0) !== 1) {
      return jsonErr(c, 404, "NOT_FOUND", "Comment was not found.");
    }
    return c.json({ ok: true, id: commentId });
  });

  // 7. Batched GitHub pull-request list (eliminates N+1 getTask loop)
  app.get("/orgs/:orgId/pull-requests", async (c) => {
    const orgId = c.req.param("orgId");
    const principal = await resolvePrincipal(c, orgId, "task.read");
    if (principal instanceof Response) return principal;
    if (principal.actorType !== "human") {
      return jsonErr(c, 403, "NO_PERMISSION", "Pull request list is restricted to human sessions.");
    }

    const limit = parseClampedLimit(c.req.query("limit"), 25, 1, 50);
    if (limit === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "Page size is not valid.");
    }
    const after = c.req.query("after");
    if (after !== undefined && !isId(after, "art")) {
      return jsonErr(c, 400, "INVALID_INPUT", "Page cursor is not valid.");
    }
    const roomId = c.req.query("room_id");
    if (roomId !== undefined && !isId(roomId, "room")) {
      return jsonErr(c, 400, "INVALID_INPUT", "Room is not valid.");
    }
    const rawInclude = c.req.query("include");
    let includeArtifacts = false;
    if (rawInclude !== undefined && rawInclude.trim().length > 0) {
      for (const part of rawInclude.split(",")) {
        const token = part.trim();
        if (token === "artifacts") {
          includeArtifacts = true;
        } else {
          return jsonErr(c, 400, "INVALID_INPUT", "Include parameter is not valid.");
        }
      }
    }

    let guestRoomScope: string[] | null = null;
    if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
      const w7Role = await resolveW7HumanRole(c.env, orgId, principal.actorId);
      if (!w7Role.active || !w7Role.role || w7Role.role === "billing") {
        return jsonErr(c, 403, "NO_PERMISSION", "Request was rejected.");
      }
      if (w7Role.role === "guest") {
        guestRoomScope = [...new Set(w7Role.roomScope ?? [])];
        if (guestRoomScope.length === 0 || (roomId && !guestRoomScope.includes(roomId))) {
          return c.json({ items: [], next_cursor: null });
        }
      }
    }
    if (guestRoomScope === null) {
      const orgStub = c.env.ORGANIZATION.getByName(`org:${orgId}`);
      const [taskAuth, artAuth] = await Promise.all([
        orgStub.authorize({
          orgId,
          actorType: "human",
          actorId: principal.actorId,
          action: "task.read",
          resourceType: "organization",
          resourceId: orgId,
        }),
        orgStub.authorize({
          orgId,
          actorType: "human",
          actorId: principal.actorId,
          action: "artifact.read",
          resourceType: "organization",
          resourceId: orgId,
        }),
      ]);
      const denied =
        taskAuth.decision !== "ALLOW" ? taskAuth : artAuth.decision !== "ALLOW" ? artAuth : null;
      if (denied) {
        return jsonErr(
          c,
          denied.reason === "TENANT_BOUNDARY" ? 404 : 403,
          denied.reason,
          "Request was rejected.",
        );
      }
    }

    const historyCutoff = (await resolveRoomHistoryCutoff(c.env, orgId)) ?? null;
    const historySql = historyCutoff
      ? "AND ((t.id IS NULL AND a.updated_at >= ?) OR t.created_at >= ? OR t.state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED', 'EXPIRED'))"
      : "";
    const historyBinds = historyCutoff ? [historyCutoff, historyCutoff] : [];
    const prSelectFrom = `SELECT a.id AS artifact_id, a.room_id AS artifact_room_id, a.task_id AS artifact_task_id,
              a.canonical_version, a.creator_type AS artifact_creator_type, a.creator_id AS artifact_creator_id,
              a.updated_at AS artifact_updated_at,
              v.sha256, v.media_type, v.size, v.filename,
              g.repo_full_name AS github_repo_full_name, g.pr_number AS github_pr_number,
              g.head_sha AS github_head_sha, g.ci_state AS github_ci_state,
              g.review_state AS github_review_state, g.mergeable AS github_mergeable,
              g.lease_check AS github_lease_check, g.violation_paths_json AS github_violation_paths_json,
              t.id AS task_id, t.title AS task_title, t.objective AS task_objective,
              t.state AS task_state, t.creator_type AS task_creator_type, t.creator_id AS task_creator_id,
              t.assignee_id AS task_assignee_id, t.room_id AS task_room_id,
              t.completion_policy AS task_completion_policy, t.handoff_count AS task_handoff_count,
              t.human_review_required AS task_human_review_required, t.pause_reason AS task_pause_reason,
              t.created_at AS task_created_at, t.updated_at AS task_updated_at
       FROM artifacts a
       JOIN artifact_versions v
         ON v.org_id = a.org_id AND v.artifact_id = a.id AND v.version = a.canonical_version
       JOIN artifact_github_state g
         ON g.artifact_id = a.id AND (g.org_id IS NULL OR g.org_id = a.org_id)
       LEFT JOIN tasks t ON t.org_id = a.org_id AND t.id = a.task_id`;

    let list: Array<Record<string, string | number | null>>;
    if (guestRoomScope && !roomId) {
      const prChunks = await Promise.all(
        chunkValues(guestRoomScope).map((chunk) => {
          const ph = chunk.map(() => "?").join(", ");
          return c.env.DB.prepare(
            `${prSelectFrom}
             WHERE a.org_id = ? AND (? IS NULL OR a.id > ?) AND a.room_id IN (${ph}) ${historySql}
             ORDER BY a.id ASC
             LIMIT ?`,
          )
            .bind(orgId, after ?? null, after ?? null, ...chunk, ...historyBinds, limit + 1)
            .all<Record<string, string | number | null>>();
        }),
      );
      list = prChunks.flatMap((res) => res.results ?? []);
      list.sort((a, b) => {
        const sa = String(a.artifact_id);
        const sb = String(b.artifact_id);
        return sa < sb ? -1 : sa > sb ? 1 : 0;
      });
    } else {
      const roomFilterSql = roomId ? "AND a.room_id = ?" : "";
      const roomFilterBinds = roomId ? [roomId] : [];
      const rows = await c.env.DB.prepare(
        `${prSelectFrom}
         WHERE a.org_id = ? AND (? IS NULL OR a.id > ?) ${roomFilterSql} ${historySql}
         ORDER BY a.id ASC
         LIMIT ?`,
      )
        .bind(orgId, after ?? null, after ?? null, ...roomFilterBinds, ...historyBinds, limit + 1)
        .all<Record<string, string | number | null>>();
      list = rows.results ?? [];
    }
    const sliced = list.slice(0, limit);
    const nextCursor =
      list.length > limit && sliced.length > 0
        ? String(sliced[sliced.length - 1]!.artifact_id)
        : null;

    const taskArtifactsMap = new Map<string, Array<Record<string, string | number | null>>>();
    if (includeArtifacts && sliced.length > 0) {
      const taskIds = [
        ...new Set(
          sliced
            .map((r) => (typeof r.artifact_task_id === "string" ? r.artifact_task_id : null))
            .filter((id): id is string => id !== null),
        ),
      ];
      if (taskIds.length > 0) {
        const effectiveScope = guestRoomScope ? (roomId ? [roomId] : guestRoomScope) : null;
        const scopeChunks: Array<string[] | null> = effectiveScope
          ? chunkValues(effectiveScope, GUEST_SCOPE_PAIR_CHUNK)
          : [null];
        const taskChunks = chunkValues(
          taskIds,
          effectiveScope ? GUEST_SCOPE_PAIR_CHUNK : BATCH_IN_CHUNK,
        );
        const queries: Array<Promise<D1Result<Record<string, string | number | null>>>> = [];
        for (const taskChunk of taskChunks) {
          const taskPh = taskChunk.map(() => "?").join(", ");
          for (const scopeChunk of scopeChunks) {
            const scopeSql = scopeChunk
              ? `AND a.room_id IN (${scopeChunk.map(() => "?").join(", ")})`
              : "";
            const scopeBinds = scopeChunk ?? [];
            queries.push(
              c.env.DB.prepare(
                `WITH ranked AS (
                   SELECT a.id, a.task_id, a.canonical_version, a.creator_type, a.creator_id,
                          a.updated_at AS _sort_updated_at,
                          v.sha256, v.media_type, v.size, v.filename,
                          g.repo_full_name AS github_repo_full_name, g.pr_number AS github_pr_number,
                          g.head_sha AS github_head_sha, g.ci_state AS github_ci_state,
                          g.review_state AS github_review_state, g.mergeable AS github_mergeable,
                          g.lease_check AS github_lease_check, g.violation_paths_json AS github_violation_paths_json,
                          ROW_NUMBER() OVER (PARTITION BY a.task_id ORDER BY a.updated_at DESC, a.id ASC) AS _rn
                   FROM artifacts a
                   JOIN artifact_versions v
                     ON v.org_id = a.org_id AND v.artifact_id = a.id AND v.version = a.canonical_version
                   LEFT JOIN artifact_github_state g
                     ON g.artifact_id = a.id AND (g.org_id IS NULL OR g.org_id = a.org_id)
                   WHERE a.org_id = ? AND a.task_id IN (${taskPh}) ${scopeSql}
                 )
                 SELECT id, task_id, canonical_version, creator_type, creator_id, _sort_updated_at,
                        sha256, media_type, size, filename,
                        github_repo_full_name, github_pr_number, github_head_sha,
                        github_ci_state, github_review_state, github_mergeable,
                        github_lease_check, github_violation_paths_json
                 FROM ranked
                 WHERE _rn <= ?
                 ORDER BY _sort_updated_at DESC, id ASC`,
              )
                .bind(orgId, ...taskChunk, ...scopeBinds, MAX_ARTIFACTS_PER_TASK)
                .all<Record<string, string | number | null>>(),
            );
          }
        }
        const chunks = await Promise.all(queries);
        for (const res of chunks) {
          for (const row of res.results ?? []) {
            const tid = typeof row.task_id === "string" ? row.task_id : null;
            if (!tid) continue;
            let arr = taskArtifactsMap.get(tid);
            if (!arr) {
              arr = [];
              taskArtifactsMap.set(tid, arr);
            }
            arr.push(row);
          }
        }
        for (const [tid, arr] of taskArtifactsMap) {
          if (scopeChunks.length > 1) {
            arr.sort((a, b) => {
              const ua = String(a._sort_updated_at ?? "");
              const ub = String(b._sort_updated_at ?? "");
              if (ua !== ub) return ub < ua ? -1 : 1;
              const ia = String(a.id ?? "");
              const ib = String(b.id ?? "");
              return ia < ib ? -1 : ia > ib ? 1 : 0;
            });
          }
          taskArtifactsMap.set(
            tid,
            arr.slice(0, MAX_ARTIFACTS_PER_TASK).map((row) => {
              const clean = { ...row };
              delete clean._sort_updated_at;
              return clean;
            }),
          );
        }
      }
    }

    return c.json({
      items: sliced.map((r) => {
        const tid = typeof r.artifact_task_id === "string" ? r.artifact_task_id : null;
        return {
          artifact: {
            id: r.artifact_id,
            room_id: r.artifact_room_id,
            task_id: tid,
            canonical_version: r.canonical_version,
            creator_type: r.artifact_creator_type,
            creator_id: r.artifact_creator_id,
            updated_at: r.artifact_updated_at,
            sha256: r.sha256,
            media_type: r.media_type,
            size: r.size,
            filename: r.filename,
            github_repo_full_name: r.github_repo_full_name,
            github_pr_number: r.github_pr_number,
            github_head_sha: r.github_head_sha,
            github_ci_state: r.github_ci_state,
            github_review_state: r.github_review_state,
            github_mergeable: r.github_mergeable,
            github_lease_check: r.github_lease_check,
            github_violation_paths_json: r.github_violation_paths_json,
          },
          task:
            typeof r.task_id === "string"
              ? {
                  id: r.task_id,
                  title: r.task_title,
                  objective: r.task_objective,
                  state: r.task_state,
                  creator_type: r.task_creator_type,
                  creator_id: r.task_creator_id,
                  assignee_id: r.task_assignee_id,
                  room_id: r.task_room_id,
                  completion_policy: r.task_completion_policy,
                  handoff_count: r.task_handoff_count,
                  human_review_required: r.task_human_review_required,
                  pause_reason: r.task_pause_reason,
                  created_at: r.task_created_at,
                  updated_at: r.task_updated_at,
                }
              : null,
          ...(includeArtifacts
            ? { task_artifacts: tid ? (taskArtifactsMap.get(tid) ?? []) : [] }
            : {}),
        };
      }),
      next_cursor: nextCursor,
    });
  });
}
