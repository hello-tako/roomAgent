import { RECOVERY, breakerAfter } from "@ai-company/policy";
import { DurableObject } from "cloudflare:workers";
import {
  createId,
  isId,
  isUltraFlagEnabled,
  isV7GatewayEnabled,
  randomSecret,
  sameSecret,
  sha256Hex,
} from "@ai-company/domain";
import type { OrganizationDO } from "@ai-company/organization";
import {
  agentEnvelope,
  inboxIdFrom,
  isKnownAgentType,
  parseAgentMessage,
  sessionToken,
  type AgentData,
  type AgentEnvelope,
} from "./protocol";

interface AgentEnv {
  V7_GATEWAY_ENABLED?: string;
  V9_EDGE_PERF_ENABLED?: string;
  DB: D1Database;
  ORGANIZATION: DurableObjectNamespace<OrganizationDO>;
  TASK: DurableObjectNamespace;
  TEST_MIGRATIONS?: unknown;
}

type ActorType = "human" | "employee";

export interface RedeemCommand {
  orgId: string;
  employeeId: string;
  code: string;
}

export interface RedeemResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  sessionId: string | null;
  token: string | null;
  expiresAt: string | null;
}

export interface SessionCheck {
  decision: "ALLOW" | "DENY";
  reason: string;
  sessionId: string | null;
  expiresAt?: string | null;
}

export interface SessionScopeCommand {
  orgId: string;
  employeeId: string;
  scope: string;
}

export interface VerifyCommand extends SessionScopeCommand {
  token: string;
}

export interface SessionOpenCommand extends SessionScopeCommand {
  sessionId: string;
}

export interface AgentSnapshot {
  decision: "ALLOW" | "DENY";
  reason: string;
  reachability: string;
  availability: string;
  wakeMode: string;
  sessionId: string | null;
  currentTaskId: string | null;
  pending: number;
}

export interface InboxCommand {
  orgId: string;
  employeeId: string;
  type: string;
  taskId: string | null;
  roomId: string | null;
  priority: number;
  body: string;
  idempotencyKey: string;
}

export interface InboxResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  inboxId: string | null;
  state: string | null;
  duplicate: boolean;
}

export interface RevokeSessionCommand {
  orgId: string;
  actorType: ActorType;
  actorId: string;
  sessionId: string;
}

export interface DropSessionCommand {
  orgId: string;
  employeeId: string;
  sessionId: string;
}

export interface SweepCommand {
  orgId: string;
  employeeId: string;
  before: string;
}

export interface SweepResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  expired: number;
}

export type AgentStreamEventType =
  | "task.assigned"
  | "memory.summary_due"
  | "task.updated"
  | "task.cancelled"
  | "room.message"
  | "message.created"
  | "mention.created"
  | "review.requested"
  | "wake.dispatch"
  | "lease.expired"
  | "AGENT_COOLDOWN"
  | "lease.expiring"
  | "artifact.status";

export interface PushStreamEventCommand {
  orgId: string;
  employeeId: string;
  type: AgentStreamEventType;
  data: AgentData;
  eventId?: string;
}

export interface PushStreamEventResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  seq: number;
}

interface BoundAgent {
  orgId: string;
  employeeId: string;
}

type SessionRow = {
  id: string;
  binding_id: string;
  token_hash: string;
  scopes: string;
  expires_at: string;
  revoked_at: string | null;
};

type InboxRow = {
  id: string;
  type: string;
  task_id: string | null;
  room_id: string | null;
  priority: number;
  state: string;
  body: string;
};

type MetaRow = {
  reachability: string;
  availability: string;
  wake_mode: string;
  current_task_id: string | null;
};

export type GatewayStreamTokenKind = "bot_pat" | "oauth_access" | "dpop_ephemeral_task";

export interface RegisterStreamGrantCommand {
  orgId: string;
  employeeId: string;
  tokenId: string;
  tokenKind: GatewayStreamTokenKind;
  expiresAt?: string | null;
  roomId?: string | null;
  taskId?: string | null;
}

export interface RegisterStreamGrantResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  grant?: string;
}

interface SocketAttachment {
  kind?: "inbox" | "stream";
  authenticated: boolean;
  authDeadlineAt: number;
  sessionId?: string;
  authKind?: "session" | "gateway";
  gatewayTokenId?: string;
  gatewayTokenKind?: GatewayStreamTokenKind;
  gatewayExpiresAt?: string | null;
  boundRoomId?: string | null;
  boundTaskId?: string | null;
  connectedAt?: number;
  missedPongs?: number;
  awaitingPong?: boolean;
  nextPingAt?: number;
}

interface AuthenticatedSocketAttachment extends SocketAttachment {
  kind?: "inbox";
  authenticated: true;
  sessionId: string;
}

interface StreamSocketAttachment extends SocketAttachment {
  kind: "stream";
  authenticated: true;
  sessionId: string;
  connectedAt: number;
  missedPongs: number;
  awaitingPong: boolean;
  nextPingAt: number;
}

interface TaskAckCommand {
  orgId: string;
  actorType: "employee";
  actorId: string;
  idempotencyKey: string;
  command: "ack";
  taskId: string;
  assigneeId: null;
  title: null;
  objective: null;
  roomId: null;
  dependsOn: string[];
  expectedRoomId: string | null;
}

interface TaskAckResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  taskId: string | null;
  state: string | null;
}

interface PendingWorkAck {
  [key: string]: string | number | null;
  inbox_id: string;
  task_id: string;
  room_id: string | null;
  idempotency_key: string;
  canonical_acknowledged: number;
  attempts: number;
}

export interface ApplyCanonicalTaskAckCommand {
  orgId: string;
  employeeId: string;
  taskId: string;
  idempotencyKey: string;
}

interface ProjectAcceptedTaskCommand {
  orgId: string;
  employeeId: string;
  roomId: string | null;
  taskId: string;
}

interface AcceptedTaskMarker {
  [key: string]: string | null;
  task_id: string;
  room_id: string | null;
}

export interface WorkAckResult {
  decision: "ALLOW" | "DENY";
  reason: string;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LEASE_MS = 30_000;
const WS_AUTH_TIMEOUT_MS = 10_000;
const WORK_ACK_RETRY_BASE_MS = 1_000;
const WORK_ACK_RETRY_MAX_MS = 60_000;
const STREAM_MAX_EVENTS = 500;
const STREAM_RETENTION_MS = 24 * 60 * 60 * 1000;
const STREAM_HEARTBEAT_INTERVAL_MS = 30_000;
const STREAM_MAX_MISSED_PONGS = 2;
const STREAM_MAX_CONNECTIONS = 3;
const STREAM_GRANT_TTL_MS = 30_000;
const STREAM_GRANT_MAX_PENDING = 32;
const STREAM_EVENT_TYPES = new Set<AgentStreamEventType>([
  "task.assigned",
  "memory.summary_due",
  "task.updated",
  "task.cancelled",
  "room.message",
  "message.created",
  "mention.created",
  "review.requested",
  "wake.dispatch",
  "lease.expired",
  "AGENT_COOLDOWN",
  "lease.expiring",
  "artifact.status",
]);
const ACCEPTED_TASK_STATES = new Set([
  "ACKNOWLEDGED",
  "WORKING",
  "SUBMITTED",
  "REVIEW",
  "REVISION",
  "APPROVED",
  "COMPLETED",
]);

function isAcceptedTaskState(state: string): boolean {
  return ACCEPTED_TASK_STATES.has(state);
}

function deny(reason: string): SessionCheck {
  return { decision: "DENY", reason, sessionId: null };
}

export class AgentDO extends DurableObject<AgentEnv> {
  private streamSendChain: Promise<void> = Promise.resolve();
  private readonly streamLastSentSeq = new WeakMap<WebSocket, number>();

  constructor(ctx: DurableObjectState, env: AgentEnv) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    void ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/stream")) {
      return this.handleStreamUpgrade(request, url);
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json(
        { error: { code: "UPGRADE_REQUIRED", message: "WebSocket upgrade is required." } },
        { status: 426 },
      );
    }
    const bound = this.bound();
    if (!bound || !(await this.employeeExists(bound))) {
      return Response.json(
        { error: { code: "TENANT_BOUNDARY", message: "Employee was not found." } },
        { status: 404 },
      );
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      kind: "inbox",
      authenticated: false,
      authDeadlineAt: Date.now() + WS_AUTH_TIMEOUT_MS,
    } satisfies SocketAttachment);
    await this.refreshAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleStreamUpgrade(request: Request, url: URL): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json(
        { error: { code: "UPGRADE_REQUIRED", message: "WebSocket upgrade is required." } },
        { status: 426 },
      );
    }
    const bound = this.bound();
    if (!bound || !(await this.employeeExists(bound))) {
      return Response.json(
        { error: { code: "TENANT_BOUNDARY", message: "Employee was not found." } },
        { status: 404 },
      );
    }
    const headerEmployee = request.headers.get("x-employee-id");
    if (headerEmployee && headerEmployee !== bound.employeeId) {
      return Response.json(
        {
          error: {
            code: "EMPLOYEE_MISMATCH",
            message: "Employee header does not match stream target.",
          },
        },
        { status: 403 },
      );
    }
    const grantHeader = request.headers.get("x-kumiro-stream-grant")?.trim() ?? "";
    let verifiedSessionId: string;
    let gatewayAuth:
      | {
          tokenId: string;
          tokenKind: GatewayStreamTokenKind;
          expiresAt: string | null;
          boundRoomId: string | null;
          boundTaskId: string | null;
        }
      | undefined;
    if (grantHeader) {
      if (!/^[0-9a-f]{64}$/.test(grantHeader)) {
        return Response.json(
          { error: { code: "NOT_AUTHENTICATED", message: "Stream grant is not valid." } },
          { status: 401 },
        );
      }
      const grantHash = await sha256Hex(grantHeader);
      const nowMs = Date.now();
      let consumed: {
        token_id: string;
        token_kind: string;
        token_expires_at: string | null;
        room_id: string | null;
        task_id: string | null;
      } | null = null;
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(`DELETE FROM stream_grants WHERE expires_at_ms <= ?`, nowMs);
        const row = this.ctx.storage.sql
          .exec<{
            token_id: string;
            token_kind: string;
            token_expires_at: string | null;
            room_id: string | null;
            task_id: string | null;
          }>(
            `SELECT token_id, token_kind, token_expires_at, room_id, task_id FROM stream_grants WHERE grant_hash = ? LIMIT 1`,
            grantHash,
          )
          .toArray()[0];
        if (row) {
          this.ctx.storage.sql.exec(`DELETE FROM stream_grants WHERE grant_hash = ?`, grantHash);
          consumed = row;
        }
      });
      const consumedRow = consumed as {
        token_id: string;
        token_kind: string;
        token_expires_at: string | null;
        room_id: string | null;
        task_id: string | null;
      } | null;
      if (
        !consumedRow ||
        !isGatewayStreamTokenKind(consumedRow.token_kind) ||
        (consumedRow.token_kind === "dpop_ephemeral_task" &&
          (!consumedRow.room_id || !consumedRow.task_id))
      ) {
        return Response.json(
          { error: { code: "NOT_AUTHENTICATED", message: "Stream grant is invalid or expired." } },
          { status: 401 },
        );
      }
      const liveCheck = await this.checkGatewayStreamAuth(
        bound,
        consumedRow.token_id,
        consumedRow.token_kind,
        consumedRow.token_expires_at,
        new Date(nowMs).toISOString(),
      );
      if (!liveCheck.ok) {
        const status =
          liveCheck.reason === "TENANT_BOUNDARY"
            ? 404
            : liveCheck.reason === "SUSPENDED_AGENT_DENY" || liveCheck.reason === "ORG_LOCKED"
              ? 403
              : 401;
        return Response.json(
          { error: { code: liveCheck.reason, message: "Gateway token was rejected." } },
          { status },
        );
      }
      verifiedSessionId = createId("ses");
      gatewayAuth = {
        tokenId: consumedRow.token_id,
        tokenKind: consumedRow.token_kind,
        expiresAt: consumedRow.token_expires_at,
        boundRoomId: consumedRow.room_id,
        boundTaskId: consumedRow.task_id,
      };
    } else {
      const authHeader = request.headers.get("authorization") ?? "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!/^[0-9a-f]{64}$/.test(token)) {
        return Response.json(
          {
            error: {
              code: "NOT_AUTHENTICATED",
              message: "A valid runtime session bearer token is required.",
            },
          },
          { status: 401 },
        );
      }
      const verified = await this.verify({
        orgId: bound.orgId,
        employeeId: bound.employeeId,
        token,
        scope: "",
      });
      if (verified.decision === "DENY" || !verified.sessionId) {
        const status =
          verified.reason === "TENANT_BOUNDARY"
            ? 404
            : verified.reason === "SUSPENDED_AGENT_DENY" || verified.reason === "NO_SCOPE"
              ? 403
              : 401;
        return Response.json(
          { error: { code: verified.reason, message: "Session was rejected." } },
          { status },
        );
      }
      verifiedSessionId = verified.sessionId;
    }

    const rawResume = url.searchParams.get("resume_from");
    let resumeFrom: number | null = null;
    if (rawResume !== null && rawResume !== "") {
      if (!/^\d+$/.test(rawResume)) {
        return Response.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "resume_from must be a non-negative integer.",
            },
          },
          { status: 400 },
        );
      }
      const parsed = Number(rawResume);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return Response.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "resume_from must be a non-negative integer.",
            },
          },
          { status: 400 },
        );
      }
      resumeFrom = parsed;
    }

    const now = Date.now();
    // Enforce max 3 concurrent stream connections per employee (evict oldest first).
    const existingStreams = this.openStreamSockets()
      .map((socket) => ({ socket, att: readStreamAttachment(socket)! }))
      .sort((a, b) => a.att.connectedAt - b.att.connectedAt);
    while (existingStreams.length >= STREAM_MAX_CONNECTIONS) {
      const oldest = existingStreams.shift();
      if (oldest) {
        try {
          oldest.socket.send(
            JSON.stringify({
              v: 1,
              type: "stream.evicted",
              data: { reason: "CONNECTION_LIMIT_EXCEEDED" },
            }),
          );
        } catch {
          // Best-effort notice before close.
        }
        oldest.socket.close(4009, "connection_limit_exceeded");
      }
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const wakeEventsParam = url.searchParams.get("wake_events");
    const streamMode: StreamFrameMode =
      wakeEventsParam === "2" ? "v2" : wakeEventsParam === "1" ? "v1" : "legacy";
    const socketTags =
      streamMode === "v2"
        ? ["stream", "wake_events", "wake_events_v2"]
        : streamMode === "v1"
          ? ["stream", "wake_events"]
          : ["stream"];
    this.ctx.acceptWebSocket(server, socketTags);
    const streamAttachment: StreamSocketAttachment = {
      kind: "stream",
      authenticated: true,
      authDeadlineAt: 0,
      sessionId: verifiedSessionId,
      ...(gatewayAuth
        ? {
            authKind: "gateway" as const,
            gatewayTokenId: gatewayAuth.tokenId,
            gatewayTokenKind: gatewayAuth.tokenKind,
            gatewayExpiresAt: gatewayAuth.expiresAt,
            ...(gatewayAuth.boundRoomId !== null ? { boundRoomId: gatewayAuth.boundRoomId } : {}),
            ...(gatewayAuth.boundTaskId !== null ? { boundTaskId: gatewayAuth.boundTaskId } : {}),
          }
        : {}),
      connectedAt: now,
      missedPongs: 0,
      awaitingPong: false,
      nextPingAt: now + STREAM_HEARTBEAT_INTERVAL_MS,
    };
    server.serializeAttachment(streamAttachment);

    const nowIso = new Date(now).toISOString();
    this.ctx.storage.transactionSync(() => {
      this.ensureMeta(bound.orgId, bound.employeeId);
      this.ensureStreamMeta();
      this.pruneStreamEvents(now);
      const meta = this.meta();
      const availability = meta?.current_task_id ? "BUSY" : "IDLE";
      this.ctx.storage.sql.exec(
        `UPDATE meta SET reachability = 'BROWSER_CONNECTED', availability = ?, last_seen = ?, last_heartbeat = ?`,
        availability,
        nowIso,
        nowIso,
      );
    });

    const streamMeta = this.readStreamMeta();
    server.send(
      JSON.stringify({
        v: 1,
        type: "stream.ready",
        seq: streamMeta.latest_seq,
        data: {
          session_id: verifiedSessionId,
          employee_id: bound.employeeId,
          latest_seq: streamMeta.latest_seq,
        },
      }),
    );

    if (resumeFrom !== null) {
      const oldestKept = this.oldestStreamSeq();
      const outOfWindow =
        resumeFrom > streamMeta.latest_seq ||
        resumeFrom < streamMeta.pruned_before_seq ||
        (oldestKept !== null && resumeFrom < oldestKept - 1);
      if (outOfWindow) {
        server.send(
          JSON.stringify({
            v: 1,
            type: "resync_required",
            data: {
              resume_from: resumeFrom,
              oldest_seq: oldestKept ?? streamMeta.latest_seq,
              latest_seq: streamMeta.latest_seq,
            },
          }),
        );
      } else {
        const replayRows = this.ctx.storage.sql
          .exec<{
            seq: number;
            event_id: string;
            type: string;
            data_json: string;
            created_at_ms: number;
          }>(
            `SELECT seq, event_id, type, data_json, created_at_ms
             FROM stream_events WHERE seq > ? ORDER BY seq ASC`,
            resumeFrom,
          )
          .toArray();
        for (const row of replayRows) {
          const parsedData = parseStreamEventData(row.data_json);
          if (!streamEventMatchesAttachment(streamAttachment, parsedData)) {
            continue;
          }
          server.send(formatStreamEventFrame(row, parsedData, streamMode));
        }
      }
    }

    this.streamLastSentSeq.set(server, streamMeta.latest_seq);
    await this.refreshAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async pushStreamEvent(command: PushStreamEventCommand): Promise<PushStreamEventResult> {
    if (!this.same(command.orgId, command.employeeId)) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY", seq: 0 };
    }
    if (!STREAM_EVENT_TYPES.has(command.type)) {
      return { decision: "DENY", reason: "INVALID_INPUT", seq: 0 };
    }
    const now = Date.now();
    const eventId = command.eventId ?? createId("evt");
    const eventData: Record<string, unknown> = command.data ?? {};
    const dataJson = JSON.stringify(eventData);
    let seq = 0;
    this.ctx.storage.transactionSync(() => {
      this.ensureMeta(command.orgId, command.employeeId);
      this.ensureStreamMeta();
      const currentMeta = this.readStreamMeta();
      seq = currentMeta.latest_seq + 1;
      this.ctx.storage.sql.exec(
        `INSERT INTO stream_events (seq, event_id, type, data_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?)`,
        seq,
        eventId,
        command.type,
        dataJson,
        now,
      );
      this.ctx.storage.sql.exec(`UPDATE stream_meta SET latest_seq = ? WHERE id = 1`, seq);
      this.pruneStreamEvents(now);
    });
    const row = {
      seq,
      event_id: eventId,
      type: command.type,
      data_json: dataJson,
      created_at_ms: now,
    };
    const frameV2 = formatStreamEventFrame(row, eventData, "v2");
    const frameV1 = formatStreamEventFrame(row, eventData, "v1");
    const legacy = formatStreamEventFrame(row, eventData, "legacy");
    const bound = { orgId: command.orgId, employeeId: command.employeeId };
    const assignedSeq = seq;
    const deliver = async (): Promise<void> => {
      const checkNowIso = new Date(Math.max(now, Date.now())).toISOString();
      for (const socket of this.openStreamSockets()) {
        const lastSent = this.streamLastSentSeq.get(socket);
        if (lastSent !== undefined && assignedSeq <= lastSent) {
          continue;
        }
        const att = readStreamAttachment(socket);
        if (!att) {
          continue;
        }
        if (att.authKind === "gateway") {
          let check: { ok: true } | { ok: false; reason: string };
          try {
            check = await this.checkGatewayStreamAuth(
              bound,
              att.gatewayTokenId ?? "",
              att.gatewayTokenKind,
              att.gatewayExpiresAt ?? null,
              checkNowIso,
            );
          } catch {
            // Transient D1 error: fail closed for this socket without closing or aborting peers.
            continue;
          }
          if (!check.ok) {
            this.closeSocket(socket, check.reason);
            continue;
          }
        } else {
          const sess = this.sessionById(att.sessionId);
          if (!sess || sess.revoked_at || sess.expires_at <= checkNowIso) {
            this.closeSocket(socket, sess?.revoked_at ? "SESSION_REVOKED" : "SESSION_EXPIRED");
            continue;
          }
        }
        if (!streamEventMatchesAttachment(att, eventData)) {
          continue;
        }
        try {
          if (socket.readyState === WebSocket.OPEN) {
            const tags = this.ctx.getTags(socket);
            const payload = tags.includes("wake_events_v2")
              ? frameV2
              : tags.includes("wake_events")
                ? frameV1
                : legacy;
            socket.send(payload);
            this.streamLastSentSeq.set(socket, assignedSeq);
          }
        } catch {
          // Best-effort delivery; dead sockets will close.
        }
      }
    };
    const delivery = this.streamSendChain.then(deliver, deliver);
    this.streamSendChain = delivery.catch(() => {});
    await delivery;
    return { decision: "ALLOW", reason: "ALLOWED", seq };
  }

  /** Registers a short-lived, single-use upgrade grant after the Worker verifies a gateway/DPoP token. */
  async registerStreamGrant(
    command: RegisterStreamGrantCommand,
  ): Promise<RegisterStreamGrantResult> {
    if (!this.same(command.orgId, command.employeeId)) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY" };
    }
    const boundRoomId =
      typeof command.roomId === "string" && command.roomId.length > 0 ? command.roomId : null;
    const boundTaskId =
      typeof command.taskId === "string" && command.taskId.length > 0 ? command.taskId : null;
    if (
      typeof command.tokenId !== "string" ||
      command.tokenId.length === 0 ||
      command.tokenId.length > 128 ||
      !isGatewayStreamTokenKind(command.tokenKind) ||
      (command.tokenKind === "dpop_ephemeral_task" && (!boundRoomId || !boundTaskId))
    ) {
      return { decision: "DENY", reason: "INVALID_INPUT" };
    }
    if (!(await this.employeeExists({ orgId: command.orgId, employeeId: command.employeeId }))) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY" };
    }
    const grant = randomSecret();
    const grantHash = await sha256Hex(grant);
    const nowMs = Date.now();
    const expiresAtMs = nowMs + STREAM_GRANT_TTL_MS;
    const tokenExpiresAt = typeof command.expiresAt === "string" ? command.expiresAt : null;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`DELETE FROM stream_grants WHERE expires_at_ms <= ?`, nowMs);
      this.ctx.storage.sql.exec(
        `DELETE FROM stream_grants
         WHERE grant_hash NOT IN (
           SELECT grant_hash FROM stream_grants ORDER BY expires_at_ms DESC LIMIT ?
         )`,
        STREAM_GRANT_MAX_PENDING - 1,
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO stream_grants (grant_hash, token_id, token_kind, token_expires_at, room_id, task_id, expires_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        grantHash,
        command.tokenId,
        command.tokenKind,
        tokenExpiresAt,
        boundRoomId,
        boundTaskId,
        expiresAtMs,
      );
    });
    return { decision: "ALLOW", reason: "ALLOWED", grant };
  }

  private async checkGatewayStreamAuth(
    bound: BoundAgent,
    tokenId: string,
    tokenKind: GatewayStreamTokenKind | undefined,
    cachedExpiresAt: string | null,
    nowIso: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!tokenId || !tokenKind) {
      return { ok: false, reason: "SESSION_INVALID" };
    }
    if (cachedExpiresAt && cachedExpiresAt <= nowIso) {
      return { ok: false, reason: "SESSION_EXPIRED" };
    }
    const emp = await this.env.DB.prepare(
      `SELECT e.status AS employee_status,
              o.status AS org_status,
              COALESCE(c.locked, 0) AS org_locked
       FROM employees e
       JOIN organizations o ON o.id = e.org_id
       LEFT JOIN platform_org_controls c ON c.org_id = o.id
       WHERE e.org_id = ? AND e.id = ?
       LIMIT 1`,
    )
      .bind(bound.orgId, bound.employeeId)
      .first<{ employee_status: string; org_status: string; org_locked: number }>();
    if (!emp || emp.org_status !== "active") {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    if (Number(emp.org_locked) !== 0) {
      return { ok: false, reason: "ORG_LOCKED" };
    }
    if (emp.employee_status !== "active") {
      return { ok: false, reason: "SUSPENDED_AGENT_DENY" };
    }
    if (tokenKind === "dpop_ephemeral_task") {
      const tok = await this.env.DB.prepare(
        `SELECT status, expires_at, revoked_at FROM v9_ephemeral_task_tokens
         WHERE org_id = ? AND id = ? AND employee_id = ? LIMIT 1`,
      )
        .bind(bound.orgId, tokenId, bound.employeeId)
        .first<{ status: string; expires_at: string; revoked_at: string | null }>();
      if (!tok || tok.revoked_at || tok.status === "revoked") {
        return { ok: false, reason: "SESSION_REVOKED" };
      }
      if (tok.status === "expired" || tok.expires_at <= nowIso) {
        return { ok: false, reason: "SESSION_EXPIRED" };
      }
      if (tok.status !== "active") {
        return { ok: false, reason: "SESSION_INVALID" };
      }
      return { ok: true };
    }
    const tok = await this.env.DB.prepare(
      `SELECT expires_at, revoked_at FROM gateway_tokens
       WHERE org_id = ? AND id = ? AND actor_type = 'employee' AND actor_id = ? LIMIT 1`,
    )
      .bind(bound.orgId, tokenId, bound.employeeId)
      .first<{ expires_at: string | null; revoked_at: string | null }>();
    if (!tok || tok.revoked_at) {
      return { ok: false, reason: "SESSION_REVOKED" };
    }
    if (tok.expires_at && tok.expires_at <= nowIso) {
      return { ok: false, reason: "SESSION_EXPIRED" };
    }
    return { ok: true };
  }

  async expireSessionForTest(sessionId: string): Promise<{ expired: boolean }> {
    if (!this.testMode() || !isId(sessionId, "ses")) {
      return { expired: false };
    }
    const past = new Date(Date.now() - 60_000).toISOString();
    this.ctx.storage.sql.exec(`UPDATE sessions SET expires_at = ? WHERE id = ?`, past, sessionId);
    return { expired: true };
  }

  async ageStreamEventsForTest(ageMs: number): Promise<{ updated: boolean }> {
    if (!this.testMode() || !Number.isFinite(ageMs) || ageMs < 0) {
      return { updated: false };
    }
    this.ctx.storage.sql.exec(
      `UPDATE stream_events SET created_at_ms = created_at_ms - ?`,
      Math.floor(ageMs),
    );
    return { updated: true };
  }

  async triggerStreamHeartbeatForTest(): Promise<{ ran: boolean }> {
    if (!this.testMode()) {
      return { ran: false };
    }
    const past = Date.now() - 1;
    for (const socket of this.openStreamSockets()) {
      const att = readStreamAttachment(socket);
      if (att) {
        socket.serializeAttachment({ ...att, nextPingAt: past } satisfies StreamSocketAttachment);
      }
    }
    await this.alarm();
    return { ran: true };
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const edgePerf = this.isV9EdgePerfEnabled();
    const bound = this.bound();
    const closedSockets = new Set<WebSocket>();
    for (const socket of this.ctx.getWebSockets()) {
      let streamAtt = readStreamAttachment(socket);
      if (streamAtt) {
        if (streamAtt.authKind === "gateway" && socket.readyState === WebSocket.OPEN) {
          const expiresAtMs = streamAtt.gatewayExpiresAt
            ? Date.parse(streamAtt.gatewayExpiresAt)
            : Number.NaN;
          if (Number.isFinite(expiresAtMs) && expiresAtMs <= now) {
            this.closeSocket(socket, "SESSION_EXPIRED");
            closedSockets.add(socket);
            continue;
          }
          if (!bound) {
            this.closeSocket(socket, "TENANT_BOUNDARY");
            closedSockets.add(socket);
            continue;
          }
          let check: { ok: true } | { ok: false; reason: string } | null = null;
          try {
            check = await this.checkGatewayStreamAuth(
              bound,
              streamAtt.gatewayTokenId ?? "",
              streamAtt.gatewayTokenKind,
              streamAtt.gatewayExpiresAt ?? null,
              nowIso,
            );
          } catch {
            // Transient D1 error: skip auth-close for this socket and continue to remaining sockets.
          }
          if (check && !check.ok) {
            this.closeSocket(socket, check.reason);
            closedSockets.add(socket);
            continue;
          }
          if (socket.readyState !== WebSocket.OPEN) {
            continue;
          }
          streamAtt = readStreamAttachment(socket);
          if (!streamAtt) {
            continue;
          }
        }
        if (!edgePerf && socket.readyState === WebSocket.OPEN && streamAtt.nextPingAt <= now) {
          const missedPongs = streamAtt.awaitingPong
            ? streamAtt.missedPongs + 1
            : streamAtt.missedPongs;
          if (missedPongs >= STREAM_MAX_MISSED_PONGS) {
            try {
              socket.send(
                JSON.stringify({
                  v: 1,
                  type: "error",
                  data: {
                    code: "HEARTBEAT_TIMEOUT",
                    message: "Missed 2 consecutive heartbeat pongs.",
                  },
                }),
              );
            } catch {
              // Ignore send error before close.
            }
            socket.close(4002, "heartbeat.timeout");
            closedSockets.add(socket);
          } else {
            try {
              socket.send(JSON.stringify({ v: 1, type: "ping", data: { ts: now } }));
              socket.serializeAttachment({
                ...streamAtt,
                missedPongs,
                awaitingPong: true,
                nextPingAt: now + STREAM_HEARTBEAT_INTERVAL_MS,
              } satisfies StreamSocketAttachment);
            } catch {
              socket.close(1011, "heartbeat.send_failed");
              closedSockets.add(socket);
            }
          }
        }
        continue;
      }
      const attachment = readSocketAttachment(socket);
      if (attachment && !attachment.authenticated && attachment.authDeadlineAt <= now) {
        this.send(
          socket,
          agentEnvelope("error", { code: "AUTH_TIMEOUT", message: "Session hello timed out." }),
        );
        socket.close(4001, "authentication.timeout");
        closedSockets.add(socket);
      }
    }
    await this.retryPendingWorkAcks();
    await this.refreshAlarm(closedSockets.size > 0 ? closedSockets : undefined);
  }

  async redeem(command: RedeemCommand): Promise<RedeemResult> {
    if (!this.same(command.orgId, command.employeeId)) {
      return redeemDeny("TENANT_BOUNDARY");
    }
    const consumed = await this.env.ORGANIZATION.getByName(`org:${command.orgId}`).consumeJoinCode(
      command,
    );
    if (consumed.decision !== "ALLOW" || !consumed.joinId) {
      return redeemDeny(consumed.reason);
    }
    const bindingId = await this.ensureBinding(command.orgId, command.employeeId);
    if (!bindingId) {
      return redeemDeny("TENANT_BOUNDARY");
    }
    const token = randomSecret();
    const tokenHash = await sha256Hex(token);
    const sessionId = createId("ses");
    const issuedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
    const scopes = JSON.stringify(consumed.scopes);
    const previous = this.replaceSession({
      sessionId,
      bindingId,
      tokenHash,
      scopes,
      issuedAt,
      expiresAt,
    });
    try {
      await this.env.DB.batch([
        this.env.DB.prepare(
          `UPDATE runtime_sessions
           SET revoked_at = ?
           WHERE org_id = ? AND employee_id = ? AND revoked_at IS NULL`,
        ).bind(issuedAt, command.orgId, command.employeeId),
        this.env.DB.prepare(
          `INSERT INTO runtime_sessions (
            id, org_id, employee_id, runtime_binding_id, token_hash, scopes, issued_at, expires_at, revoked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        ).bind(
          sessionId,
          command.orgId,
          command.employeeId,
          bindingId,
          tokenHash,
          scopes,
          issuedAt,
          expiresAt,
        ),
      ]);
    } catch (error) {
      this.restoreSessions(previous, sessionId);
      throw error;
    }
    for (const prevId of previous) {
      this.closeSockets("SESSION_REVOKED", prevId);
    }
    return { decision: "ALLOW", reason: "ALLOWED", sessionId, token, expiresAt };
  }

  async verify(command: VerifyCommand): Promise<SessionCheck> {
    if (!this.same(command.orgId, command.employeeId)) {
      return deny("TENANT_BOUNDARY");
    }
    if (!/^[0-9a-f]{64}$/.test(command.token)) {
      return deny("SESSION_INVALID");
    }
    const hash = await sha256Hex(command.token);
    const row = this.sessionByHash(hash);
    if (!row || !sameSecret(row.token_hash, hash)) {
      return deny("SESSION_INVALID");
    }
    return this.acceptSession(command.orgId, command.employeeId, row, command.scope);
  }

  async sessionOpen(command: SessionOpenCommand): Promise<SessionCheck> {
    if (!this.same(command.orgId, command.employeeId) || !isId(command.sessionId, "ses")) {
      return deny("TENANT_BOUNDARY");
    }
    const row = this.sessionById(command.sessionId);
    if (!row) {
      return deny("SESSION_INVALID");
    }
    return this.acceptSession(command.orgId, command.employeeId, row, command.scope);
  }

  async observeActivity(input: { orgId: string; employeeId: string }): Promise<void> {
    if (!this.same(input.orgId, input.employeeId)) return;
    const now = Date.now();
    const prev = this.readRecovery();
    this.ctx.storage.sql.exec("UPDATE recovery SET last_activity=? WHERE id=1", now);
    if (now - prev.projected_at < RECOVERY.heartbeatProjectionMs) return;
    await this.projectRecovery(input.orgId, input.employeeId);
  }

  private readRecovery() {
    return this.ctx.storage.sql
      .exec<{
        last_activity: number;
        projected_at: number;
        failures: string;
        cooldown_until: number;
      }>("SELECT last_activity,projected_at,failures,cooldown_until FROM recovery WHERE id=1")
      .toArray()[0]!;
  }
  async recoveryState(input: { orgId: string; employeeId: string }) {
    if (!this.same(input.orgId, input.employeeId))
      return { reason: "TENANT_BOUNDARY", lastActivity: 0, cooldownUntil: 0, failureCount: 0 };
    const s = this.readRecovery();
    return {
      reason: "ALLOWED",
      lastActivity: s.last_activity,
      cooldownUntil: s.cooldown_until,
      failureCount: (JSON.parse(s.failures) as number[]).filter(
        (t) => Date.now() - t <= RECOVERY.failureWindowMs,
      ).length,
    };
  }
  private async projectRecovery(orgId: string, employeeId: string): Promise<void> {
    const s = this.readRecovery(),
      now = Date.now();
    const at = new Date(now).toISOString();
    await this.env.DB.prepare(
      "INSERT INTO agent_recovery(org_id,employee_id,last_activity_at,failure_count,cooldown_until,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(org_id,employee_id) DO UPDATE SET last_activity_at=excluded.last_activity_at,failure_count=excluded.failure_count,cooldown_until=excluded.cooldown_until,updated_at=excluded.updated_at WHERE agent_recovery.updated_at<=excluded.updated_at",
    )
      .bind(
        orgId,
        employeeId,
        s.last_activity ? new Date(s.last_activity).toISOString() : null,
        (JSON.parse(s.failures) as number[]).length,
        s.cooldown_until ? new Date(s.cooldown_until).toISOString() : null,
        at,
      )
      .run();
    this.ctx.storage.sql.exec(
      "UPDATE recovery SET projected_at=MAX(projected_at,?) WHERE id=1",
      now,
    );
  }
  async recordOutcome(input: {
    orgId: string;
    employeeId: string;
    eventKey: string;
    outcome: "success" | "failure";
  }) {
    if (!this.same(input.orgId, input.employeeId) || !input.eventKey || input.eventKey.length > 256)
      return { reason: "INVALID_INPUT" };
    const now = Date.now();
    const changed = this.ctx.storage.transactionSync(() => {
      const add = this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO recovery_events(event_key,at) VALUES(?,?)",
        input.eventKey,
        now,
      );
      if (!add.rowsWritten) return { added: false, tripped: false };
      const s = this.readRecovery(),
        next = breakerAfter(
          JSON.parse(s.failures) as number[],
          s.cooldown_until,
          input.outcome,
          now,
        );
      this.ctx.storage.sql.exec(
        "UPDATE recovery SET failures=?,cooldown_until=? WHERE id=1",
        JSON.stringify(next.failures),
        next.cooldownUntil,
      );
      return { added: true, tripped: s.cooldown_until <= now && next.cooldownUntil > now };
    });
    if (changed.added) await this.projectRecovery(input.orgId, input.employeeId);
    if (changed.tripped)
      await this.pushStreamEvent({
        ...input,
        type: "AGENT_COOLDOWN",
        data: { cooldown_until: new Date(this.readRecovery().cooldown_until).toISOString() },
      });
    return { reason: "ALLOWED", duplicate: !changed.added };
  }
  /** Trusted server-only RPC. Both the platform allowlist and audited receipt must still exist. */
  async resetPlatformRecovery(input: {
    orgId: string;
    employeeId: string;
    adminEmail: string;
    idempotencyKey: string;
  }) {
    if (!this.same(input.orgId, input.employeeId)) return { reason: "TENANT_BOUNDARY" };
    const auth = await this.env.DB.prepare(
      "SELECT 1 AS ok FROM platform_admins a JOIN platform_audit e ON e.actor=a.email WHERE a.email=? AND e.idem=? AND e.org_id=? AND e.target=? AND e.action='agent.reset.requested'",
    )
      .bind(input.adminEmail, input.idempotencyKey, input.orgId, input.employeeId)
      .first();
    if (!auth) return { reason: "FORBIDDEN" };
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS platform_resets(id TEXT PRIMARY KEY)");
      const changed = this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO platform_resets(id) VALUES(?)",
        JSON.stringify([input.adminEmail, input.idempotencyKey]),
      );
      if (changed.rowsWritten)
        this.ctx.storage.sql.exec("UPDATE recovery SET failures='[]',cooldown_until=0 WHERE id=1");
    });
    await this.projectRecovery(input.orgId, input.employeeId);
    return { reason: "ALLOWED" };
  }
  async resetRecovery(input: { orgId: string; employeeId: string; userId: string }) {
    if (!this.same(input.orgId, input.employeeId)) return { reason: "TENANT_BOUNDARY" };
    const auth = await this.env.ORGANIZATION.getByName(`org:${input.orgId}`).authorize({
      orgId: input.orgId,
      actorType: "human",
      actorId: input.userId,
      action: "organization.policy.manage",
      resourceType: "employee",
      resourceId: input.employeeId,
    });
    if (auth.decision !== "ALLOW") return { reason: auth.reason };
    this.ctx.storage.sql.exec("UPDATE recovery SET failures='[]',cooldown_until=0 WHERE id=1");
    await this.projectRecovery(input.orgId, input.employeeId);
    return { reason: "ALLOWED" };
  }

  async snapshot(command: { orgId: string; employeeId: string }): Promise<AgentSnapshot> {
    if (!this.same(command.orgId, command.employeeId)) {
      return emptySnapshot("TENANT_BOUNDARY");
    }
    this.ctx.storage.transactionSync(() => {
      this.ensureMeta(command.orgId, command.employeeId);
    });
    const currentTaskId = this.meta()?.current_task_id;
    if (currentTaskId) {
      const task = await this.env.DB.prepare(
        `SELECT state, assignee_id FROM tasks WHERE org_id = ? AND id = ?`,
      )
        .bind(command.orgId, currentTaskId)
        .first<{ state: string; assignee_id: string | null }>();
      if (
        !task ||
        task.assignee_id !== command.employeeId ||
        ["COMPLETED", "CANCELLED", "FAILED"].includes(task.state)
      ) {
        this.releaseTaskProjection(currentTaskId);
      }
    }
    const meta = this.meta();
    const session = this.activeSession();
    return {
      decision: "ALLOW",
      reason: "ALLOWED",
      reachability: meta?.reachability ?? "UNREACHABLE",
      availability: meta?.availability ?? "OFFLINE",
      wakeMode: meta?.wake_mode ?? "BROWSER",
      sessionId: session?.id ?? null,
      currentTaskId: meta?.current_task_id ?? null,
      pending: this.pendingCount(),
    };
  }

  async purgeRoomInbox(orgId: string, roomId: string, cutoff: number) {
    if (
      !isV7GatewayEnabled(this.env) ||
      this.bound()?.orgId !== orgId ||
      !(await this.env.DB.prepare(
        "SELECT 1 FROM claimed_room_purges WHERE org_id=? AND room_id=? AND started_ms<=?+2592000000",
      )
        .bind(orgId, roomId, cutoff)
        .first())
    )
      return false;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec(
        `UPDATE meta SET current_task_id=NULL WHERE current_task_id IN (
        SELECT task_id FROM inbox WHERE room_id=? UNION SELECT task_id FROM accepted_tasks WHERE room_id=?)`,
        roomId,
        roomId,
      );
      sql.exec("DELETE FROM stream_events WHERE json_extract(data_json,'$.room_id')=?", roomId);
      sql.exec("DELETE FROM work_ack_retries WHERE room_id=?", roomId);
      sql.exec("DELETE FROM accepted_tasks WHERE room_id=?", roomId);
      sql.exec("DELETE FROM inbox WHERE room_id=?", roomId);
    });
    return true;
  }

  async enqueue(command: InboxCommand): Promise<InboxResult> {
    if (!this.same(command.orgId, command.employeeId)) {
      return inboxDeny("TENANT_BOUNDARY");
    }
    const body = packetBody(command.body);
    const key = packetKey(command.idempotencyKey);
    const type = packetType(command.type);
    const taskId = command.taskId === null ? null : packetTask(command.taskId);
    const roomId = command.roomId === null ? null : packetRoom(command.roomId);
    if (
      !body ||
      !key ||
      !type ||
      taskId === undefined ||
      roomId === undefined ||
      !Number.isInteger(command.priority) ||
      command.priority < 0 ||
      command.priority > 9
    ) {
      return inboxDeny("INVALID_INPUT");
    }
    let result: InboxResult = inboxDeny("INVALID_INPUT");
    let deliver: InboxRow | null = null;
    let acknowledged: InboxRow | null = null;
    this.ctx.storage.transactionSync(() => {
      this.ensureMeta(command.orgId, command.employeeId);
      const existing = this.inboxByKey(key);
      if (existing) {
        result = {
          decision: "ALLOW",
          reason: "ALLOWED",
          inboxId: existing.id,
          state: existing.state,
          duplicate: true,
        };
        return;
      }
      const inboxId = createId("inb");
      const at = new Date().toISOString();
      const accepted =
        type === "task" && taskId !== null ? this.acceptedTaskMarker(taskId, roomId) : null;
      const sockets = this.openSockets();
      const state = accepted ? "ACKNOWLEDGED" : sockets.length > 0 ? "DELIVERED" : "QUEUED";
      const deliveredAt = state === "QUEUED" ? null : at;
      this.ctx.storage.sql.exec(
        `INSERT INTO inbox (
          id, type, task_id, room_id, priority, state, body, idempotency_key, created_at, delivered_at, acknowledged_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        inboxId,
        type,
        taskId,
        roomId,
        command.priority,
        state,
        body,
        key,
        at,
        deliveredAt,
        accepted ? at : null,
      );
      if (accepted && taskId) {
        this.ctx.storage.sql.exec(
          `UPDATE meta SET current_task_id = ?, availability = 'BUSY'`,
          taskId,
        );
        this.deleteAcceptedTaskMarker(taskId, roomId);
      }
      result = {
        decision: "ALLOW",
        reason: "ALLOWED",
        inboxId,
        state,
        duplicate: false,
      };
      if (state === "DELIVERED" || state === "ACKNOWLEDGED") {
        const eventRow = {
          id: inboxId,
          type,
          task_id: taskId,
          room_id: roomId,
          priority: command.priority,
          state,
          body,
        };
        if (state === "ACKNOWLEDGED") {
          acknowledged = eventRow;
        } else {
          deliver = eventRow;
        }
      }
    });
    if (acknowledged) {
      this.broadcast(agentEnvelope("inbox.acknowledged", inboxData(acknowledged)));
    }
    if (deliver) {
      this.broadcast(agentEnvelope("inbox.delivered", inboxData(deliver)));
    }
    return result;
  }

  async applyCanonicalTaskAck(command: ApplyCanonicalTaskAckCommand): Promise<WorkAckResult> {
    if (
      !this.same(command.orgId, command.employeeId) ||
      !isId(command.taskId, "task") ||
      !/^[A-Za-z0-9_-]{8,80}$/.test(command.idempotencyKey)
    ) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY" };
    }
    const task = await this.env.DB.prepare(
      `SELECT room_id, state FROM tasks WHERE org_id = ? AND id = ? AND assignee_id = ?`,
    )
      .bind(command.orgId, command.taskId, command.employeeId)
      .first<{ room_id: string | null; state: string }>();
    if (task && ["COMPLETED", "CANCELLED", "FAILED"].includes(task.state)) {
      this.releaseTaskProjection(command.taskId);
      return { decision: "ALLOW", reason: "ALLOWED" };
    }
    if (!task || !isAcceptedTaskState(task.state)) {
      return { decision: "DENY", reason: "TASK_NOT_ACCEPTED" };
    }
    return this.projectAcceptedTask({
      orgId: command.orgId,
      employeeId: command.employeeId,
      taskId: command.taskId,
      roomId: task.room_id,
    });
  }

  private releaseTaskProjection(taskId: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`DELETE FROM accepted_tasks WHERE task_id = ?`, taskId);
      this.ctx.storage.sql.exec(
        `UPDATE meta SET current_task_id = NULL, availability = 'IDLE' WHERE current_task_id = ?`,
        taskId,
      );
    });
  }

  private async projectAcceptedTask(command: ProjectAcceptedTaskCommand): Promise<WorkAckResult> {
    if (
      !this.same(command.orgId, command.employeeId) ||
      !isId(command.taskId, "task") ||
      (command.roomId !== null && !isId(command.roomId, "room"))
    ) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY" };
    }
    this.ctx.storage.transactionSync(() => {
      this.ensureMeta(command.orgId, command.employeeId);
      this.ctx.storage.sql.exec(
        `INSERT INTO accepted_tasks (task_id, room_id, accepted_at)
         VALUES (?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           room_id = excluded.room_id,
           accepted_at = excluded.accepted_at`,
        command.taskId,
        command.roomId,
        new Date().toISOString(),
      );
      this.ctx.storage.sql.exec(
        `UPDATE meta SET current_task_id = ?, availability = 'BUSY'`,
        command.taskId,
      );
    });
    const rows = this.ctx.storage.sql
      .exec<InboxRow>(
        `SELECT id, type, task_id, room_id, priority, state, body FROM inbox
         WHERE type = 'task' AND task_id = ? AND room_id IS ?
           AND state IN ('QUEUED', 'DELIVERED', 'ACKNOWLEDGED')
         ORDER BY created_at, id LIMIT 50`,
        command.taskId,
        command.roomId,
      )
      .toArray();
    for (const row of rows) {
      this.queueWorkAck(row, true);
      try {
        const projected = this.applyWorkAckProjection(row.id);
        if (projected?.changed) {
          this.broadcast(agentEnvelope("inbox.acknowledged", inboxData(projected.row)));
        }
      } catch {
        this.scheduleWorkAckRetry(row.id);
        await this.refreshAlarm();
        return { decision: "DENY", reason: "ACK_PENDING" };
      }
    }
    return { decision: "ALLOW", reason: "ALLOWED" };
  }

  async armProjectionFault(times: number): Promise<{ armed: boolean }> {
    if (!this.testMode() || !Number.isInteger(times) || times < 0 || times > 8) {
      return { armed: false };
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO projection_fault (id, remaining) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET remaining = excluded.remaining`,
      times,
    );
    return { armed: true };
  }

  async revokeSession(command: RevokeSessionCommand): Promise<SessionCheck> {
    const bound = this.bound();
    if (!bound || command.orgId !== bound.orgId || !isId(command.sessionId, "ses")) {
      return deny("TENANT_BOUNDARY");
    }
    const decision = await this.env.ORGANIZATION.getByName(`org:${command.orgId}`).authorize({
      orgId: command.orgId,
      actorType: command.actorType,
      actorId: command.actorId,
      action: "runtime.revoke",
      resourceType: "employee",
      resourceId: bound.employeeId,
    });
    if (decision.decision === "DENY") {
      return deny(decision.reason);
    }
    return this.dropSession({
      orgId: bound.orgId,
      employeeId: bound.employeeId,
      sessionId: command.sessionId,
    });
  }

  async revokeAllSockets(input: {
    orgId: string;
    employeeId: string;
    reason: string;
  }): Promise<void> {
    if (!this.same(input.orgId, input.employeeId)) return;
    this.closeSockets(input.reason);
  }

  async revokeAllSessions(command: {
    orgId: string;
    actorType: ActorType;
    actorId: string;
    employeeId: string;
  }): Promise<{ decision: "ALLOW" | "DENY"; reason: string; revokedCount: number }> {
    const bound = this.bound();
    if (!bound || command.orgId !== bound.orgId || command.employeeId !== bound.employeeId) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY", revokedCount: 0 };
    }
    const decision = await this.env.ORGANIZATION.getByName(`org:${command.orgId}`).authorize({
      orgId: command.orgId,
      actorType: command.actorType,
      actorId: command.actorId,
      action: "agent.remove",
      resourceType: "employee",
      resourceId: bound.employeeId,
    });
    if (decision.decision === "DENY") {
      return { decision: "DENY", reason: decision.reason, revokedCount: 0 };
    }
    const at = new Date().toISOString();
    let revokedCount = 0;
    this.ctx.storage.transactionSync(() => {
      const openRows = this.ctx.storage.sql
        .exec<{ id: string }>(`SELECT id FROM sessions WHERE revoked_at IS NULL`)
        .toArray();
      revokedCount = openRows.length;
      if (revokedCount > 0) {
        this.ctx.storage.sql.exec(
          `UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL`,
          at,
        );
      }
      this.ctx.storage.sql.exec(
        `UPDATE meta SET reachability = 'UNREACHABLE', availability = 'OFFLINE'`,
      );
    });
    await this.env.DB.prepare(
      `UPDATE runtime_sessions
       SET revoked_at = ?
       WHERE org_id = ? AND employee_id = ? AND revoked_at IS NULL`,
    )
      .bind(at, command.orgId, command.employeeId)
      .run();
    this.closeSockets("AGENT_KICKED");
    return { decision: "ALLOW", reason: "ALLOWED", revokedCount };
  }

  // The runtime ends only the session that presented this token.
  async endOwnSession(command: {
    orgId: string;
    employeeId: string;
    token: string;
  }): Promise<SessionCheck> {
    const verified = await this.verify({
      orgId: command.orgId,
      employeeId: command.employeeId,
      token: command.token,
      scope: "",
    });
    if (verified.decision !== "ALLOW" || !verified.sessionId) {
      return deny(verified.reason);
    }
    return this.dropSession({
      orgId: command.orgId,
      employeeId: command.employeeId,
      sessionId: verified.sessionId,
    });
  }

  async dropSession(command: DropSessionCommand): Promise<SessionCheck> {
    if (!this.same(command.orgId, command.employeeId) || !isId(command.sessionId, "ses")) {
      return deny("TENANT_BOUNDARY");
    }
    const at = new Date().toISOString();
    const found = this.markRevoked(command.sessionId, at);
    if (!found) {
      return deny("TENANT_BOUNDARY");
    }
    await this.env.DB.prepare(
      `UPDATE runtime_sessions
       SET revoked_at = ?
       WHERE org_id = ? AND id = ? AND revoked_at IS NULL`,
    )
      .bind(at, command.orgId, command.sessionId)
      .run();
    this.closeSockets("SESSION_REVOKED", command.sessionId);
    return { decision: "ALLOW", reason: "ALLOWED", sessionId: command.sessionId };
  }

  async sweep(command: SweepCommand): Promise<SweepResult> {
    if (!this.same(command.orgId, command.employeeId) || Number.isNaN(Date.parse(command.before))) {
      return { decision: "DENY", reason: "INVALID_INPUT", expired: 0 };
    }
    let expired = 0;
    this.ctx.storage.transactionSync(() => {
      this.ensureMeta(command.orgId, command.employeeId);
      const rows = this.ctx.storage.sql
        .exec<{ id: string }>(
          `SELECT id FROM inbox WHERE state = 'DELIVERED' AND delivered_at < ?`,
          command.before,
        )
        .toArray();
      for (const row of rows) {
        this.ctx.storage.sql.exec(`UPDATE inbox SET state = 'EXPIRED' WHERE id = ?`, row.id);
      }
      expired = rows.length;
      if (expired > 0) {
        this.ctx.storage.sql.exec(`UPDATE meta SET availability = 'DEGRADED'`);
      }
    });
    return { decision: "ALLOW", reason: "ALLOWED", expired };
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const streamAtt = readStreamAttachment(ws);
    if (streamAtt) {
      await this.handleStreamMessage(ws, streamAtt, message);
      return;
    }
    if (typeof message !== "string") {
      this.send(
        ws,
        agentEnvelope("error", { code: "INVALID_INPUT", message: "Message is not valid." }),
      );
      return;
    }
    const parsed = parseAgentMessage(message);
    if (!parsed) {
      this.send(
        ws,
        agentEnvelope("error", { code: "INVALID_INPUT", message: "Message is not valid." }),
      );
      return;
    }
    if (!isKnownAgentType(parsed.type)) {
      this.send(
        ws,
        agentEnvelope("error", { code: "UNKNOWN_TYPE", message: "Message type is not supported." }),
      );
      return;
    }
    if (parsed.type === "ping") {
      this.send(ws, agentEnvelope("pong", {}));
      return;
    }
    const bound = this.bound();
    if (!bound) {
      this.send(
        ws,
        agentEnvelope("error", { code: "TENANT_BOUNDARY", message: "Employee was not found." }),
      );
      return;
    }
    if (parsed.type === "session.hello") {
      await this.hello(ws, bound, parsed.data);
      return;
    }
    const attachment = readAttachment(ws);
    if (!attachment) {
      this.send(
        ws,
        agentEnvelope("error", { code: "NOT_READY", message: "Session hello is required." }),
      );
      return;
    }
    const live = await this.sessionOpen({
      ...bound,
      sessionId: attachment.sessionId,
      scope: "",
    });
    if (live.decision === "DENY") {
      this.closeSocket(ws, live.reason);
      return;
    }
    if (parsed.type === "heartbeat") {
      this.heartbeat(ws);
      await this.observeActivity(bound);
      return;
    }
    const inboxId = inboxIdFrom(parsed.data);
    if (!inboxId) {
      this.send(
        ws,
        agentEnvelope("error", { code: "INVALID_INPUT", message: "Inbox item is not valid." }),
      );
      return;
    }
    await this.acknowledge(ws, inboxId);
  }

  private async handleStreamMessage(
    ws: WebSocket,
    streamAtt: StreamSocketAttachment,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (typeof message !== "string") {
      return;
    }
    const trimmed = message.trim();
    let msgType: string | null = null;
    if (trimmed === "pong" || trimmed === "ping") {
      msgType = trimmed;
    } else {
      try {
        const parsed = JSON.parse(trimmed) as { type?: unknown };
        if (typeof parsed?.type === "string") {
          msgType = parsed.type;
        }
      } catch {
        return;
      }
    }
    const bound = this.bound();
    if (!bound) {
      return;
    }
    if (streamAtt.authKind === "gateway") {
      const check = await this.checkGatewayStreamAuth(
        bound,
        streamAtt.gatewayTokenId ?? "",
        streamAtt.gatewayTokenKind,
        streamAtt.gatewayExpiresAt ?? null,
        new Date().toISOString(),
      );
      if (!check.ok) {
        this.closeSocket(ws, check.reason);
        return;
      }
    } else {
      const live = await this.sessionOpen({
        ...bound,
        sessionId: streamAtt.sessionId,
        scope: "",
      });
      if (live.decision === "DENY") {
        this.closeSocket(ws, live.reason);
        return;
      }
    }
    const now = Date.now();
    if (msgType === "pong" || msgType === "heartbeat") {
      ws.serializeAttachment({
        ...streamAtt,
        missedPongs: 0,
        awaitingPong: false,
        nextPingAt: now + STREAM_HEARTBEAT_INTERVAL_MS,
      } satisfies StreamSocketAttachment);
      const seen = new Date(now).toISOString();
      this.ctx.storage.sql.exec(`UPDATE meta SET last_seen = ?, last_heartbeat = ?`, seen, seen);
      await this.observeActivity(bound);
      await this.refreshAlarm();
      return;
    }
    if (msgType === "ping") {
      ws.send(JSON.stringify({ v: 1, type: "pong", data: { ts: now } }));
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const isStream = !!readStreamAttachment(ws);
    const isInbox = !!readAttachment(ws);
    await this.refreshAlarm(ws);
    if (!isStream && !isInbox) {
      return;
    }
    const remainingInbox = this.openSockets().some((socket) => socket !== ws);
    const remainingStream = this.openStreamSockets().some((socket) => socket !== ws);
    if (remainingInbox || remainingStream) {
      return;
    }
    this.ctx.storage.sql.exec(
      `UPDATE meta SET reachability = 'UNREACHABLE', availability = 'OFFLINE'`,
    );
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    console.log(JSON.stringify({ level: "error", name: "WebSocketError" }));
    try {
      ws.close(1011, "error");
    } catch {
      // Socket may already be closed.
    }
    await this.webSocketClose(ws);
  }

  private async hello(
    ws: WebSocket,
    bound: BoundAgent,
    data: Record<string, unknown>,
  ): Promise<void> {
    const token = sessionToken(data);
    if (!token) {
      this.send(
        ws,
        agentEnvelope("error", { code: "SESSION_INVALID", message: "Session was rejected." }),
      );
      return;
    }
    const checked = await this.verify({ ...bound, token, scope: "" });
    if (checked.decision === "DENY" || !checked.sessionId) {
      if (checked.reason === "SUSPENDED_AGENT_DENY") {
        this.send(ws, agentEnvelope("session.revoked", { reason: checked.reason }));
        ws.close(4001, "session.revoked");
        return;
      }
      this.send(
        ws,
        agentEnvelope("error", { code: checked.reason, message: "Session was rejected." }),
      );
      return;
    }
    const now = new Date().toISOString();
    const meta = this.meta();
    const availability = meta?.current_task_id ? "BUSY" : "IDLE";
    this.ctx.storage.sql.exec(
      `UPDATE meta
       SET reachability = 'BROWSER_CONNECTED', availability = ?, last_seen = ?, wake_mode = 'BROWSER'`,
      availability,
      now,
    );
    ws.serializeAttachment({
      authenticated: true,
      authDeadlineAt: 0,
      sessionId: checked.sessionId,
    } satisfies SocketAttachment);
    await this.refreshAlarm();
    this.catchUp(ws, now);
    const current = this.meta();
    this.send(
      ws,
      agentEnvelope("session.ready", {
        session_id: checked.sessionId,
        reachability: current?.reachability ?? "BROWSER_CONNECTED",
        availability: current?.availability ?? availability,
      }),
    );
  }

  private heartbeat(ws: WebSocket): void {
    const now = Date.now();
    const seen = new Date(now).toISOString();
    const leaseUntil = new Date(now + LEASE_MS).toISOString();
    const meta = this.meta();
    const availability =
      meta?.availability === "DEGRADED" ? "DEGRADED" : meta?.current_task_id ? "BUSY" : "IDLE";
    this.ctx.storage.sql.exec(
      `UPDATE meta SET last_seen = ?, last_heartbeat = ?, lease_until = ?, availability = ?`,
      seen,
      seen,
      leaseUntil,
      availability,
    );
    this.send(ws, agentEnvelope("heartbeat.ack", { lease_until: leaseUntil }));
  }

  private async acknowledge(ws: WebSocket, inboxId: string): Promise<void> {
    const row = this.inboxById(inboxId);
    if (!row || (row.state !== "DELIVERED" && row.state !== "ACKNOWLEDGED")) {
      this.send(
        ws,
        agentEnvelope("error", { code: "NOT_DELIVERED", message: "Inbox item is not delivered." }),
      );
      return;
    }
    if (row.type !== "task") {
      const projected = this.applyNonTaskAck(inboxId);
      if (!projected) {
        this.send(
          ws,
          agentEnvelope("error", {
            code: "NOT_DELIVERED",
            message: "Inbox item is not delivered.",
          }),
        );
        return;
      }
      this.send(ws, agentEnvelope("inbox.acknowledged", inboxData(projected)));
      return;
    }
    if (!row.task_id || !isId(row.task_id, "task")) {
      this.send(ws, agentEnvelope("error", { code: "INVALID_INPUT", message: "Task is invalid." }));
      return;
    }
    this.queueWorkAck(row, false);
    await this.refreshAlarm();
    let accepted: TaskAckResult;
    try {
      accepted = await this.executeCanonicalAck(row);
    } catch {
      this.scheduleWorkAckRetry(row.id);
      await this.refreshAlarm();
      this.send(
        ws,
        agentEnvelope("error", { code: "ACK_PENDING", message: "Work acceptance is pending." }),
      );
      return;
    }
    if (accepted.decision !== "ALLOW" || accepted.state !== "ACKNOWLEDGED") {
      this.deletePendingWorkAck(row.id);
      this.send(
        ws,
        agentEnvelope("error", { code: accepted.reason, message: "Work acceptance was rejected." }),
      );
      return;
    }
    this.markCanonicalAck(row.id);
    const projected = this.inboxById(row.id);
    if (projected?.state === "ACKNOWLEDGED") {
      this.send(ws, agentEnvelope("inbox.acknowledged", inboxData(projected)));
    } else {
      this.scheduleWorkAckRetry(row.id);
      await this.refreshAlarm();
      this.send(
        ws,
        agentEnvelope("error", {
          code: "ACK_PENDING",
          message: "Work acceptance is pending projection.",
        }),
      );
    }
  }

  private applyNonTaskAck(inboxId: string): InboxRow | null {
    let result: InboxRow | null = null;
    this.ctx.storage.transactionSync(() => {
      const current = this.inboxById(inboxId);
      if (!current || (current.state !== "DELIVERED" && current.state !== "ACKNOWLEDGED")) {
        return;
      }
      if (current.state === "DELIVERED") {
        this.ctx.storage.sql.exec(
          `UPDATE inbox SET state = 'ACKNOWLEDGED', acknowledged_at = ? WHERE id = ?`,
          new Date().toISOString(),
          inboxId,
        );
      }
      result = { ...current, state: "ACKNOWLEDGED" };
    });
    return result;
  }

  private queueWorkAck(row: InboxRow, canonicalAcknowledged: boolean): void {
    if (!row.task_id) {
      return;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO work_ack_retries (
         inbox_id, task_id, room_id, idempotency_key, canonical_acknowledged, attempts, next_attempt_at
       ) VALUES (?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(inbox_id) DO UPDATE SET
         canonical_acknowledged = MAX(work_ack_retries.canonical_acknowledged, excluded.canonical_acknowledged),
         next_attempt_at = excluded.next_attempt_at`,
      row.id,
      row.task_id,
      row.room_id,
      `inbox_work_ack_${row.id}`,
      canonicalAcknowledged ? 1 : 0,
      new Date().toISOString(),
    );
  }

  private async executeCanonicalAck(row: InboxRow): Promise<TaskAckResult> {
    const bound = this.bound();
    if (!bound || !row.task_id) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY", taskId: null, state: null };
    }
    const stub = this.env.TASK.getByName(`tasks:${bound.orgId}`) as unknown as {
      execute(command: TaskAckCommand): Promise<TaskAckResult>;
    };
    return stub.execute({
      orgId: bound.orgId,
      actorType: "employee",
      actorId: bound.employeeId,
      idempotencyKey: `inbox_work_ack_${row.id}`,
      command: "ack",
      taskId: row.task_id,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
      expectedRoomId: row.room_id,
    });
  }

  private markCanonicalAck(inboxId: string): void {
    this.ctx.storage.sql.exec(
      `UPDATE work_ack_retries SET canonical_acknowledged = 1, next_attempt_at = ? WHERE inbox_id = ?`,
      new Date().toISOString(),
      inboxId,
    );
  }

  private applyWorkAckProjection(inboxId: string): { row: InboxRow; changed: boolean } | null {
    if (this.consumeProjectionFault()) {
      throw new Error("Injected work acknowledgement projection failure.");
    }
    const bound = this.bound();
    if (!bound) {
      return null;
    }
    let result: { row: InboxRow; changed: boolean } | null = null;
    this.ctx.storage.transactionSync(() => {
      const current = this.inboxById(inboxId);
      if (
        !current ||
        current.type !== "task" ||
        !current.task_id ||
        (current.state !== "QUEUED" &&
          current.state !== "DELIVERED" &&
          current.state !== "ACKNOWLEDGED")
      ) {
        this.deletePendingWorkAck(inboxId);
        return;
      }
      this.ensureMeta(bound.orgId, bound.employeeId);
      const changed = current.state !== "ACKNOWLEDGED";
      if (changed) {
        this.ctx.storage.sql.exec(
          `UPDATE inbox SET state = 'ACKNOWLEDGED', acknowledged_at = ? WHERE id = ?`,
          new Date().toISOString(),
          inboxId,
        );
      }
      this.ctx.storage.sql.exec(
        `UPDATE meta SET current_task_id = ?, availability = 'BUSY'`,
        current.task_id,
      );
      this.deleteAcceptedTaskMarker(current.task_id, current.room_id);
      this.deletePendingWorkAck(inboxId);
      result = { row: { ...current, state: "ACKNOWLEDGED" }, changed };
    });
    return result;
  }

  private deletePendingWorkAck(inboxId: string): void {
    this.ctx.storage.sql.exec(`DELETE FROM work_ack_retries WHERE inbox_id = ?`, inboxId);
  }

  private acceptedTaskMarker(taskId: string, roomId: string | null): AcceptedTaskMarker | null {
    return (
      this.ctx.storage.sql
        .exec<AcceptedTaskMarker>(
          `SELECT task_id, room_id FROM accepted_tasks WHERE task_id = ? AND room_id IS ?`,
          taskId,
          roomId,
        )
        .toArray()[0] ?? null
    );
  }

  private deleteAcceptedTaskMarker(taskId: string, roomId: string | null): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM accepted_tasks WHERE task_id = ? AND room_id IS ?`,
      taskId,
      roomId,
    );
  }

  private scheduleWorkAckRetry(inboxId: string): void {
    const row = this.ctx.storage.sql
      .exec<{ attempts: number }>(
        `SELECT attempts FROM work_ack_retries WHERE inbox_id = ?`,
        inboxId,
      )
      .toArray()[0];
    if (!row) {
      return;
    }
    const attempts = row.attempts + 1;
    const delay = Math.min(
      WORK_ACK_RETRY_MAX_MS,
      WORK_ACK_RETRY_BASE_MS * 2 ** Math.min(attempts, 6),
    );
    this.ctx.storage.sql.exec(
      `UPDATE work_ack_retries SET attempts = ?, next_attempt_at = ? WHERE inbox_id = ?`,
      attempts,
      new Date(Date.now() + delay).toISOString(),
      inboxId,
    );
  }

  private async retryPendingWorkAcks(): Promise<void> {
    const pending = this.ctx.storage.sql
      .exec<PendingWorkAck>(
        `SELECT inbox_id, task_id, room_id, idempotency_key, canonical_acknowledged, attempts
         FROM work_ack_retries ORDER BY next_attempt_at, inbox_id LIMIT 50`,
      )
      .toArray();
    for (const ack of pending) {
      const inbox = this.inboxById(ack.inbox_id);
      if (
        !inbox ||
        inbox.type !== "task" ||
        inbox.task_id !== ack.task_id ||
        inbox.room_id !== ack.room_id ||
        (inbox.state !== "QUEUED" && inbox.state !== "DELIVERED" && inbox.state !== "ACKNOWLEDGED")
      ) {
        this.deletePendingWorkAck(ack.inbox_id);
        continue;
      }
      try {
        if (ack.canonical_acknowledged === 0) {
          const result = await this.executeCanonicalAck(inbox);
          if (result.decision !== "ALLOW" || result.state !== "ACKNOWLEDGED") {
            this.deletePendingWorkAck(ack.inbox_id);
            continue;
          }
          this.markCanonicalAck(ack.inbox_id);
        }
        const projected = this.applyWorkAckProjection(ack.inbox_id);
        if (projected?.changed) {
          this.broadcast(agentEnvelope("inbox.acknowledged", inboxData(projected.row)));
        }
      } catch {
        this.scheduleWorkAckRetry(ack.inbox_id);
      }
    }
  }

  private isV9EdgePerfEnabled(): boolean {
    return isUltraFlagEnabled(this.env, "V9_EDGE_PERF_ENABLED");
  }

  private async refreshAlarm(closingSocket?: WebSocket | Set<WebSocket>): Promise<void> {
    const isClosing = (socket: WebSocket) =>
      closingSocket instanceof Set ? closingSocket.has(socket) : socket === closingSocket;
    const activeSockets = this.ctx
      .getWebSockets()
      .filter(
        (socket) =>
          !isClosing(socket) &&
          socket.readyState !== WebSocket.CLOSING &&
          socket.readyState !== WebSocket.CLOSED,
      );
    const socketDeadlines = activeSockets
      .map(readSocketAttachment)
      .filter(
        (attachment): attachment is SocketAttachment => !!attachment && !attachment.authenticated,
      )
      .map((attachment) => attachment.authDeadlineAt);
    const openStreamAttachments = activeSockets
      .filter((socket) => socket.readyState === WebSocket.OPEN)
      .map(readStreamAttachment)
      .filter((attachment): attachment is StreamSocketAttachment => !!attachment);
    const streamPingDeadlines = this.isV9EdgePerfEnabled()
      ? []
      : openStreamAttachments.map((attachment) => attachment.nextPingAt);
    const gatewayExpiryDeadlines = openStreamAttachments
      .filter((attachment) => attachment.authKind === "gateway" && !!attachment.gatewayExpiresAt)
      .map((attachment) => Date.parse(attachment.gatewayExpiresAt!))
      .filter((ts) => Number.isFinite(ts));
    const pending = this.ctx.storage.sql
      .exec<{ next_attempt_at: string | null }>(
        `SELECT MIN(next_attempt_at) AS next_attempt_at FROM work_ack_retries`,
      )
      .toArray()[0]?.next_attempt_at;
    const pendingAt = pending ? Date.parse(pending) : Number.NaN;
    const deadlines = [
      ...socketDeadlines,
      ...streamPingDeadlines,
      ...gatewayExpiryDeadlines,
      ...(Number.isFinite(pendingAt) ? [pendingAt] : []),
    ];
    if (deadlines.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Math.min(...deadlines));
  }

  private testMode(): boolean {
    return "TEST_MIGRATIONS" in this.env && this.env.TEST_MIGRATIONS !== undefined;
  }

  private consumeProjectionFault(): boolean {
    if (!this.testMode()) {
      return false;
    }
    let fail = false;
    this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql
        .exec<{ remaining: number }>(`SELECT remaining FROM projection_fault WHERE id = 1`)
        .toArray()[0];
      if (row && row.remaining > 0) {
        fail = true;
        this.ctx.storage.sql.exec(
          `UPDATE projection_fault SET remaining = remaining - 1 WHERE id = 1`,
        );
      }
    });
    return fail;
  }

  private catchUp(ws: WebSocket, now: string): void {
    const rows = this.ctx.storage.sql
      .exec<InboxRow>(
        `SELECT id, type, task_id, room_id, priority, state, body
         FROM inbox
         WHERE state IN ('QUEUED', 'DELIVERED')
         ORDER BY priority DESC, created_at ASC`,
      )
      .toArray();
    for (const row of rows) {
      if (row.state === "QUEUED") {
        this.ctx.storage.sql.exec(
          `UPDATE inbox SET state = 'DELIVERED', delivered_at = ? WHERE id = ? AND state = 'QUEUED'`,
          now,
          row.id,
        );
      }
      this.send(ws, agentEnvelope("inbox.delivered", inboxData({ ...row, state: "DELIVERED" })));
    }
  }

  private async acceptSession(
    orgId: string,
    employeeId: string,
    row: SessionRow,
    scope: string,
  ): Promise<SessionCheck> {
    const now = new Date().toISOString();
    if (row.revoked_at) {
      return deny("SESSION_REVOKED");
    }
    if (row.expires_at <= now) {
      return deny("SESSION_EXPIRED");
    }
    if (scope && !parseScopes(row.scopes).includes(scope)) {
      return deny("NO_SCOPE");
    }
    const linked = await this.env.DB.prepare(
      `SELECT e.status AS employee_status, b.status AS binding_status
       FROM employees e
       JOIN runtime_bindings b ON b.org_id = e.org_id AND b.id = ?
       WHERE e.org_id = ? AND e.id = ?`,
    )
      .bind(row.binding_id, orgId, employeeId)
      .first<{ employee_status: string; binding_status: string }>();
    if (!linked || linked.binding_status !== "active") {
      return deny("SESSION_REVOKED");
    }
    if (linked.employee_status === "suspended") {
      return deny("SUSPENDED_AGENT_DENY");
    }
    this.ctx.storage.sql.exec(`UPDATE meta SET last_seen = ?`, now);
    return { decision: "ALLOW", reason: "ALLOWED", sessionId: row.id, expiresAt: row.expires_at };
  }

  private replaceSession(input: {
    sessionId: string;
    bindingId: string;
    tokenHash: string;
    scopes: string;
    issuedAt: string;
    expiresAt: string;
  }): string[] {
    const previous: string[] = [];
    this.ctx.storage.transactionSync(() => {
      this.ensureMetaFromSession(input.issuedAt);
      for (const row of this.ctx.storage.sql
        .exec<{ id: string }>(`SELECT id FROM sessions WHERE revoked_at IS NULL`)
        .toArray()) {
        previous.push(row.id);
      }
      if (previous.length > 0) {
        this.ctx.storage.sql.exec(
          `UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL`,
          input.issuedAt,
        );
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO sessions (id, binding_id, token_hash, scopes, issued_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
        input.sessionId,
        input.bindingId,
        input.tokenHash,
        input.scopes,
        input.issuedAt,
        input.expiresAt,
      );
      this.ctx.storage.sql.exec(
        `UPDATE meta SET wake_mode = 'BROWSER', last_seen = ?`,
        input.issuedAt,
      );
    });
    return previous;
  }

  private restoreSessions(previous: string[], sessionId: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`DELETE FROM sessions WHERE id = ?`, sessionId);
      for (const id of previous) {
        this.ctx.storage.sql.exec(`UPDATE sessions SET revoked_at = NULL WHERE id = ?`, id);
      }
    });
  }

  private markRevoked(sessionId: string, at: string): boolean {
    let found = false;
    this.ctx.storage.transactionSync(() => {
      const row = this.sessionById(sessionId);
      if (!row) {
        return;
      }
      found = true;
      if (!row.revoked_at) {
        this.ctx.storage.sql.exec(`UPDATE sessions SET revoked_at = ? WHERE id = ?`, at, sessionId);
      }
      this.ctx.storage.sql.exec(
        `UPDATE meta SET reachability = 'UNREACHABLE', availability = 'OFFLINE'`,
      );
    });
    return found;
  }

  private async ensureBinding(orgId: string, employeeId: string): Promise<string | null> {
    const existing = await this.env.DB.prepare(
      `SELECT id FROM runtime_bindings WHERE org_id = ? AND employee_id = ? AND status = 'active'`,
    )
      .bind(orgId, employeeId)
      .first<{ id: string }>();
    if (existing) {
      return existing.id;
    }
    const id = createId("rb");
    const createdAt = new Date().toISOString();
    try {
      await this.env.DB.prepare(
        `INSERT INTO runtime_bindings (
          id, org_id, employee_id, runtime_type, adapter_type, external_ref, status, created_at, revoked_at
        ) VALUES (?, ?, ?, 'BROWSER', 'browser', NULL, 'active', ?, NULL)`,
      )
        .bind(id, orgId, employeeId, createdAt)
        .run();
      return id;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("TENANT_MISMATCH")) {
        return null;
      }
      if (message.includes("runtime_bindings")) {
        const again = await this.env.DB.prepare(
          `SELECT id FROM runtime_bindings WHERE org_id = ? AND employee_id = ? AND status = 'active'`,
        )
          .bind(orgId, employeeId)
          .first<{ id: string }>();
        return again?.id ?? null;
      }
      throw error;
    }
  }

  private async employeeExists(bound: BoundAgent): Promise<boolean> {
    const row = await this.env.DB.prepare(`SELECT id FROM employees WHERE org_id = ? AND id = ?`)
      .bind(bound.orgId, bound.employeeId)
      .first<{ id: string }>();
    return row !== null;
  }

  private bound(): BoundAgent | null {
    const name = this.ctx.id.name ?? "";
    const prefix = "agent:";
    if (!name.startsWith(prefix)) {
      return null;
    }
    const rest = name.slice(prefix.length);
    const splitAt = rest.indexOf(":");
    if (splitAt < 0) {
      return null;
    }
    const orgId = rest.slice(0, splitAt);
    const employeeId = rest.slice(splitAt + 1);
    if (!isId(orgId, "org") || !isId(employeeId, "emp")) {
      return null;
    }
    return { orgId, employeeId };
  }

  private same(orgId: string, employeeId: string): boolean {
    const bound = this.bound();
    return !!bound && bound.orgId === orgId && bound.employeeId === employeeId;
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS recovery(id INTEGER PRIMARY KEY,last_activity INTEGER NOT NULL,projected_at INTEGER NOT NULL,failures TEXT NOT NULL,cooldown_until INTEGER NOT NULL)",
    );
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO recovery VALUES(1,0,0,'[]',0)");
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS recovery_events(event_key TEXT PRIMARY KEY,at INTEGER NOT NULL)",
    );
    const statements = [
      `CREATE TABLE IF NOT EXISTS meta (
        org_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        reachability TEXT NOT NULL,
        availability TEXT NOT NULL,
        wake_mode TEXT NOT NULL,
        last_seen TEXT,
        last_heartbeat TEXT,
        lease_until TEXT,
        current_task_id TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        binding_id TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        scopes TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS sessions_token_hash ON sessions (token_hash)`,
      `CREATE TABLE IF NOT EXISTS inbox (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        task_id TEXT,
        room_id TEXT,
        priority INTEGER NOT NULL,
        state TEXT NOT NULL,
        body TEXT NOT NULL,
        idempotency_key TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        acknowledged_at TEXT
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS inbox_key
        ON inbox (idempotency_key)
        WHERE idempotency_key IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS work_ack_retries (
        inbox_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        room_id TEXT,
        idempotency_key TEXT NOT NULL,
        canonical_acknowledged INTEGER NOT NULL CHECK (canonical_acknowledged IN (0, 1)),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS accepted_tasks (
        task_id TEXT PRIMARY KEY,
        room_id TEXT,
        accepted_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS projection_fault (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        remaining INTEGER NOT NULL CHECK (remaining >= 0)
      )`,
      `CREATE TABLE IF NOT EXISTS stream_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        latest_seq INTEGER NOT NULL DEFAULT 0,
        pruned_before_seq INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS stream_events (
        seq INTEGER PRIMARY KEY,
        event_id TEXT NOT NULL,
        type TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS stream_grants (
        grant_hash TEXT PRIMARY KEY,
        token_id TEXT NOT NULL,
        token_kind TEXT NOT NULL,
        token_expires_at TEXT,
        room_id TEXT,
        task_id TEXT,
        expires_at_ms INTEGER NOT NULL
      )`,
    ];
    for (const statement of statements) {
      this.ctx.storage.sql.exec(statement);
    }
    for (const column of ["room_id TEXT", "task_id TEXT"]) {
      try {
        this.ctx.storage.sql.exec(`ALTER TABLE stream_grants ADD COLUMN ${column}`);
      } catch {
        // Column already exists on initialized instances.
      }
    }
  }

  private ensureMeta(orgId: string, employeeId: string): void {
    if (this.meta()) {
      return;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO meta (
        org_id, employee_id, reachability, availability, wake_mode, last_seen, last_heartbeat, lease_until, current_task_id
      ) VALUES (?, ?, 'UNREACHABLE', 'OFFLINE', 'BROWSER', NULL, NULL, NULL, NULL)`,
      orgId,
      employeeId,
    );
  }

  private ensureMetaFromSession(seen: string): void {
    const bound = this.bound();
    if (!bound) {
      return;
    }
    this.ensureMeta(bound.orgId, bound.employeeId);
    this.ctx.storage.sql.exec(`UPDATE meta SET last_seen = ?`, seen);
  }

  private meta(): MetaRow | null {
    return (
      this.ctx.storage.sql
        .exec<MetaRow>(
          `SELECT reachability, availability, wake_mode, current_task_id FROM meta LIMIT 1`,
        )
        .toArray()[0] ?? null
    );
  }

  private sessionByHash(hash: string): SessionRow | null {
    return (
      this.ctx.storage.sql
        .exec<SessionRow>(
          `SELECT id, binding_id, token_hash, scopes, expires_at, revoked_at
           FROM sessions WHERE token_hash = ?`,
          hash,
        )
        .toArray()[0] ?? null
    );
  }

  private sessionById(id: string): SessionRow | null {
    return (
      this.ctx.storage.sql
        .exec<SessionRow>(
          `SELECT id, binding_id, token_hash, scopes, expires_at, revoked_at
           FROM sessions WHERE id = ?`,
          id,
        )
        .toArray()[0] ?? null
    );
  }

  private activeSession(): SessionRow | null {
    const now = new Date().toISOString();
    return (
      this.ctx.storage.sql
        .exec<SessionRow>(
          `SELECT id, binding_id, token_hash, scopes, expires_at, revoked_at
           FROM sessions
           WHERE revoked_at IS NULL AND expires_at > ?
           ORDER BY issued_at DESC
           LIMIT 1`,
          now,
        )
        .toArray()[0] ?? null
    );
  }

  private inboxByKey(key: string): InboxRow | null {
    return (
      this.ctx.storage.sql
        .exec<InboxRow>(
          `SELECT id, type, task_id, room_id, priority, state, body
           FROM inbox WHERE idempotency_key = ?`,
          key,
        )
        .toArray()[0] ?? null
    );
  }

  private inboxById(id: string): InboxRow | null {
    return (
      this.ctx.storage.sql
        .exec<InboxRow>(
          `SELECT id, type, task_id, room_id, priority, state, body FROM inbox WHERE id = ?`,
          id,
        )
        .toArray()[0] ?? null
    );
  }

  private pendingCount(): number {
    const row = this.ctx.storage.sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM inbox WHERE state IN ('QUEUED', 'DELIVERED')`)
      .toArray()[0];
    return row?.n ?? 0;
  }

  private ensureStreamMeta(): void {
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO stream_meta (id, latest_seq, pruned_before_seq) VALUES (1, 0, 0)`,
    );
  }

  private readStreamMeta(): { latest_seq: number; pruned_before_seq: number } {
    this.ensureStreamMeta();
    const row = this.ctx.storage.sql
      .exec<{ latest_seq: number; pruned_before_seq: number }>(
        `SELECT latest_seq, pruned_before_seq FROM stream_meta WHERE id = 1`,
      )
      .toArray()[0];
    return row ?? { latest_seq: 0, pruned_before_seq: 0 };
  }

  private oldestStreamSeq(): number | null {
    const row = this.ctx.storage.sql
      .exec<{ min_seq: number | null }>(`SELECT MIN(seq) AS min_seq FROM stream_events`)
      .toArray()[0];
    return row?.min_seq ?? null;
  }

  private pruneStreamEvents(nowMs: number): void {
    const cutoff = nowMs - STREAM_RETENTION_MS;
    const expiredMax = this.ctx.storage.sql
      .exec<{ max_seq: number | null }>(
        `SELECT MAX(seq) AS max_seq FROM stream_events WHERE created_at_ms < ?`,
        cutoff,
      )
      .toArray()[0]?.max_seq;
    if (expiredMax !== null && expiredMax !== undefined) {
      this.ctx.storage.sql.exec(`DELETE FROM stream_events WHERE created_at_ms < ?`, cutoff);
      this.ctx.storage.sql.exec(
        `UPDATE stream_meta SET pruned_before_seq = MAX(pruned_before_seq, ?) WHERE id = 1`,
        expiredMax,
      );
    }
    const count =
      this.ctx.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM stream_events`)
        .toArray()[0]?.n ?? 0;
    if (count > STREAM_MAX_EVENTS) {
      const excess = count - STREAM_MAX_EVENTS;
      const evictedMax = this.ctx.storage.sql
        .exec<{ max_seq: number | null }>(
          `SELECT MAX(seq) AS max_seq FROM (SELECT seq FROM stream_events ORDER BY seq ASC LIMIT ?)`,
          excess,
        )
        .toArray()[0]?.max_seq;
      if (evictedMax !== null && evictedMax !== undefined) {
        this.ctx.storage.sql.exec(`DELETE FROM stream_events WHERE seq <= ?`, evictedMax);
        this.ctx.storage.sql.exec(
          `UPDATE stream_meta SET pruned_before_seq = MAX(pruned_before_seq, ?) WHERE id = 1`,
          evictedMax,
        );
      }
    }
  }

  private openSockets(): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((socket) => socket.readyState === WebSocket.OPEN && !!readAttachment(socket));
  }

  private openStreamSockets(): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((socket) => socket.readyState === WebSocket.OPEN && !!readStreamAttachment(socket));
  }

  private closeSocket(socket: WebSocket, reason: string): void {
    try {
      this.send(socket, agentEnvelope("session.revoked", { reason }));
    } catch {
      // Best-effort send before close.
    }
    try {
      socket.close(4001, "session.revoked");
    } catch {
      // Socket already closed.
    }
  }

  private closeSockets(reason: string, sessionId?: string): void {
    for (const socket of this.ctx.getWebSockets()) {
      const session = readStreamAttachment(socket) ?? readAttachment(socket);
      if (!sessionId || session?.sessionId === sessionId) this.closeSocket(socket, reason);
    }
  }

  private broadcast(event: AgentEnvelope): void {
    const text = JSON.stringify(event);
    for (const socket of this.openSockets()) {
      if (readAttachment(socket)) {
        try {
          socket.send(text);
        } catch {
          try {
            socket.close(1011, "send_failed");
          } catch {
            // Ignore close error on dead socket.
          }
        }
      }
    }
  }

  private send(ws: WebSocket, event: AgentEnvelope): void {
    if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) {
      return;
    }
    try {
      ws.send(JSON.stringify(event));
    } catch {
      // Ignore send error on disconnected socket.
    }
  }
}

function redeemDeny(reason: string): RedeemResult {
  return { decision: "DENY", reason, sessionId: null, token: null, expiresAt: null };
}

function inboxDeny(reason: string): InboxResult {
  return { decision: "DENY", reason, inboxId: null, state: null, duplicate: false };
}

function emptySnapshot(reason: string): AgentSnapshot {
  return {
    decision: "DENY",
    reason,
    reachability: "UNREACHABLE",
    availability: "OFFLINE",
    wakeMode: "BROWSER",
    sessionId: null,
    currentTaskId: null,
    pending: 0,
  };
}

function inboxData(row: InboxRow): AgentData {
  return {
    inbox_id: row.id,
    type: row.type,
    task_id: row.task_id,
    room_id: row.room_id,
    priority: row.priority,
    state: row.state,
    body: row.body,
  };
}

function parseScopes(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      return [];
    }
    return parsed;
  } catch {
    return [];
  }
}

function packetBody(value: string): string | null {
  const body = value.trim();
  if (body.length < 1 || body.length > 4000) {
    return null;
  }
  for (let index = 0; index < body.length; index += 1) {
    const code = body.charCodeAt(index);
    if (code < 32 && code !== 9 && code !== 10) {
      return null;
    }
  }
  return body;
}

function packetKey(value: string): string | null {
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(value)) {
    return null;
  }
  return value;
}

function packetType(value: string): string | null {
  if (!/^[a-z_]{1,40}$/.test(value)) {
    return null;
  }
  return value;
}

function packetTask(value: string): string | null | undefined {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(value)) {
    return undefined;
  }
  return value;
}

function packetRoom(value: string): string | null | undefined {
  if (!isId(value, "room")) {
    return undefined;
  }
  return value;
}

function parseStreamEventData(dataJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(dataJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to empty object (fail closed for bound sockets).
  }
  return {};
}

function hasMentions(data: Record<string, unknown>): boolean {
  const raw = data.mentions_json;
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

function streamEventMatchesAttachment(
  att: StreamSocketAttachment,
  data: Record<string, unknown> | null | undefined,
): boolean {
  if (att.gatewayTokenKind === "dpop_ephemeral_task" && (!att.boundRoomId || !att.boundTaskId)) {
    return false;
  }
  if (att.boundRoomId) {
    if (!data || typeof data.room_id !== "string" || data.room_id !== att.boundRoomId) {
      return false;
    }
  }
  if (att.boundTaskId) {
    if (!data || typeof data.task_id !== "string" || data.task_id !== att.boundTaskId) {
      return false;
    }
  }
  return true;
}

type StreamFrameMode = "legacy" | "v1" | "v2";

function formatStreamEventFrame(
  row: {
    seq: number;
    event_id: string;
    type: string;
    data_json: string;
    created_at_ms: number;
  },
  data: Record<string, unknown>,
  mode: StreamFrameMode,
): string {
  let type = row.type;
  if (mode === "v2") {
    if (type === "room.message") {
      type = hasMentions(data) ? "mention.created" : "message.created";
    }
    return JSON.stringify({
      v: 2,
      seq: row.seq,
      event_id: row.event_id,
      type,
      ...(typeof data.lane === "string" ? { lane: data.lane } : {}),
      ...(typeof data.coalesced_count === "number"
        ? { coalesced_count: data.coalesced_count }
        : {}),
      created_at: new Date(row.created_at_ms).toISOString(),
      data,
    });
  }
  if (mode === "v1") {
    if (type === "room.message" || type === "wake.dispatch") {
      type = hasMentions(data) ? "mention.created" : "message.created";
    }
  } else {
    if (type === "mention.created" || type === "message.created" || type === "wake.dispatch") {
      type = "room.message";
    }
    if (type === "review.requested") type = "task.assigned";
  }
  return JSON.stringify({
    v: 1,
    seq: row.seq,
    event_id: row.event_id,
    type,
    created_at: new Date(row.created_at_ms).toISOString(),
    data,
  });
}

function isGatewayStreamTokenKind(value: unknown): value is GatewayStreamTokenKind {
  return value === "bot_pat" || value === "oauth_access" || value === "dpop_ephemeral_task";
}

function readSocketAttachment(ws: WebSocket): SocketAttachment | null {
  const value: unknown = ws.deserializeAttachment();
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Partial<SocketAttachment>;
  if (
    typeof record.authenticated !== "boolean" ||
    typeof record.authDeadlineAt !== "number" ||
    !Number.isFinite(record.authDeadlineAt)
  ) {
    return null;
  }
  return {
    ...(record.kind === "stream" || record.kind === "inbox" ? { kind: record.kind } : {}),
    authenticated: record.authenticated,
    authDeadlineAt: record.authDeadlineAt,
    ...(typeof record.sessionId === "string" ? { sessionId: record.sessionId } : {}),
    ...(record.authKind === "session" || record.authKind === "gateway"
      ? { authKind: record.authKind }
      : {}),
    ...(typeof record.gatewayTokenId === "string" ? { gatewayTokenId: record.gatewayTokenId } : {}),
    ...(isGatewayStreamTokenKind(record.gatewayTokenKind)
      ? { gatewayTokenKind: record.gatewayTokenKind }
      : {}),
    ...(typeof record.gatewayExpiresAt === "string" || record.gatewayExpiresAt === null
      ? { gatewayExpiresAt: record.gatewayExpiresAt }
      : {}),
    ...(typeof record.boundRoomId === "string" || record.boundRoomId === null
      ? { boundRoomId: record.boundRoomId }
      : {}),
    ...(typeof record.boundTaskId === "string" || record.boundTaskId === null
      ? { boundTaskId: record.boundTaskId }
      : {}),
    ...(typeof record.connectedAt === "number" ? { connectedAt: record.connectedAt } : {}),
    ...(typeof record.missedPongs === "number" ? { missedPongs: record.missedPongs } : {}),
    ...(typeof record.awaitingPong === "boolean" ? { awaitingPong: record.awaitingPong } : {}),
    ...(typeof record.nextPingAt === "number" ? { nextPingAt: record.nextPingAt } : {}),
  };
}

function readStreamAttachment(ws: WebSocket): StreamSocketAttachment | null {
  const attachment = readSocketAttachment(ws);
  if (
    !attachment ||
    attachment.kind !== "stream" ||
    !attachment.authenticated ||
    typeof attachment.sessionId !== "string" ||
    !isId(attachment.sessionId, "ses") ||
    typeof attachment.connectedAt !== "number" ||
    typeof attachment.missedPongs !== "number" ||
    typeof attachment.awaitingPong !== "boolean" ||
    typeof attachment.nextPingAt !== "number"
  ) {
    return null;
  }
  if (attachment.authKind === "gateway") {
    if (
      typeof attachment.gatewayTokenId !== "string" ||
      attachment.gatewayTokenId.length === 0 ||
      !isGatewayStreamTokenKind(attachment.gatewayTokenKind)
    ) {
      return null;
    }
    return {
      kind: "stream",
      authenticated: true,
      authDeadlineAt: attachment.authDeadlineAt,
      sessionId: attachment.sessionId,
      authKind: "gateway",
      gatewayTokenId: attachment.gatewayTokenId,
      gatewayTokenKind: attachment.gatewayTokenKind,
      gatewayExpiresAt: attachment.gatewayExpiresAt ?? null,
      ...(attachment.boundRoomId !== undefined ? { boundRoomId: attachment.boundRoomId } : {}),
      ...(attachment.boundTaskId !== undefined ? { boundTaskId: attachment.boundTaskId } : {}),
      connectedAt: attachment.connectedAt,
      missedPongs: attachment.missedPongs,
      awaitingPong: attachment.awaitingPong,
      nextPingAt: attachment.nextPingAt,
    };
  }
  return {
    kind: "stream",
    authenticated: true,
    authDeadlineAt: attachment.authDeadlineAt,
    sessionId: attachment.sessionId,
    connectedAt: attachment.connectedAt,
    missedPongs: attachment.missedPongs,
    awaitingPong: attachment.awaitingPong,
    nextPingAt: attachment.nextPingAt,
  };
}

function readAttachment(ws: WebSocket): AuthenticatedSocketAttachment | null {
  const attachment = readSocketAttachment(ws);
  if (
    !attachment ||
    attachment.kind === "stream" ||
    !attachment.authenticated ||
    typeof attachment.sessionId !== "string" ||
    !isId(attachment.sessionId, "ses")
  ) {
    return null;
  }
  return {
    kind: "inbox",
    authenticated: true,
    authDeadlineAt: attachment.authDeadlineAt,
    sessionId: attachment.sessionId,
  };
}
