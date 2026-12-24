import { DurableObject } from "cloudflare:workers";
import * as Y from "yjs";
import type { AgentDO } from "@ai-company/agent";
import {
  redactSecrets,
  createId,
  isId,
  isUltraFlagEnabled,
  resolveRoomMentions,
  sha256Hex,
  type TaskCommandName,
} from "@ai-company/domain";
import {
  isValidAgentActivityData,
  isValidMessageDeltaData,
  type AgentActivityKind,
  type AgentActivityStatus,
  type RoomAgentActivityData,
} from "../../../packages/domain/src/agent-protocol";
import type { OrganizationDO } from "@ai-company/organization";
import { ArtifactError } from "./artifact-draft";
import {
  AUTOPILOT_IDLE_CHAT_CAP,
  AUTOPILOT_MISSION_HOP_CAP,
  DEFAULT_AUTOPILOT_MODE,
  DEFAULT_WAKES_PER_MIN_CAP,
  REVIEW_DEADLOCK_THRESHOLD,
  WAKE_COALESCE_WINDOW_MS,
  buildCoalescedWakeBody,
  classifyWakeLane,
  isRoomAutopilotMode,
  normalizeAutopilotMode,
  type RoomAutopilotMode,
  type RoomAutopilotStatus,
  type WakeLane,
  type WakeOutboxEventItem,
} from "./nervous-system";
import {
  Collaboration,
  artifactScopes,
  type ArtifactCommand,
  type CollaborationActor,
} from "./collaboration";
import type { TaskDO } from "@ai-company/task";
import {
  employeeFrom,
  envelope,
  humanActor,
  humanSocketTicket,
  humanToken,
  idempotencyKey,
  isKnownClientType,
  isUnavailableClientType,
  MAX_REPLAY,
  messageBody,
  parseClientMessage,
  presenceState,
  readSequence,
  sessionToken,
  taskSubject,
  type RoomData,
  type RoomEnvelope,
} from "./protocol";

interface MemoryRow {
  id: string;
  kind: string;
  body: string;
  source_event_from: number;
  source_event_to: number;
  created_by: string;
  created_at: string;
  superseded_by: string | null;
}
interface RoomEnv {
  ARTIFACTS: R2Bucket;
  DB: D1Database;
  ORGANIZATION: DurableObjectNamespace<OrganizationDO>;
  AGENT: DurableObjectNamespace<AgentDO>;
  TASK: DurableObjectNamespace<TaskDO>;
  AGENT_DELIVERY?: Queue;
  V7_GATEWAY_ENABLED?: string;
  V9_STREAMING_ENABLED?: string;
  V11_KNOCK_PAIR_ENABLED?: string;
  V11_MCP_2_CIMD_ENABLED?: string;
  W7_TEAM_RBAC_V2_ENABLED?: string;
  ENV?: string;
}

type RoomActorType = "human" | "employee";
type EventActorType = RoomActorType | "system" | "external_chat";

// System events that have a first-class MCP wake contract. Keep this allowlist
// tight so internal timeline notes never become unsolicited agent executions.
const MCP_WAKE_EVENT_TYPES = new Set(["task.created", "review.requested", "lease.expiring"]);

export function isMcpWakeEventType(type: string): boolean {
  return MCP_WAKE_EVENT_TYPES.has(type);
}

export interface RoomExternalBridgeMessageCommand {
  orgId: string;
  roomId: string;
  bridgeId: string;
  platform: "telegram" | "slack" | "discord" | "zalo";
  externalSender: string;
  employeeId: string;
  allowAgentTrigger: boolean;
  body: string;
  idempotencyKey: string;
  mentionsJson?: string | null;
}

export interface RoomInboundWebhookMessageCommand {
  orgId: string;
  roomId: string;
  hookId: string;
  hookName: string;
  createdBy: string;
  body: string;
  idempotencyKey: string;
  messagePrefix?: string;
  mentionsJson?: string | null;
}

interface ActorCommand {
  orgId: string;
  roomId: string;
  actorType: RoomActorType;
  actorId: string;
}

export interface RoomMembershipCommand extends ActorCommand {
  employeeId: string;
}

export type RoomControlAction = "pause" | "resume" | "mute_agent" | "unmute_agent" | "kick_agent";

export interface RoomControlCommand extends ActorCommand {
  action: RoomControlAction;
  employeeId?: string | null;
  reason?: string | null;
}

export interface RoomLimitsCommand extends ActorCommand {
  resumeTurns?: boolean;
  turnCap?: number;
  turnCapCooldownMs?: number;
  agentRatePerMin?: number;
  autopilotMode?: RoomAutopilotMode;
  wakesPerMinCap?: number;
}

export interface RecordMissionProgressCommand {
  orgId: string;
  roomId: string;
  kind:
    "task_progress" | "artifact_created" | "commit_pushed" | "review_approved" | "review_rejected";
  taskId?: string | null;
  artifactHash?: string | null;
  employeeId?: string | null;
}

export interface FlushWakeOutboxCommand {
  orgId: string;
  roomId: string;
  force?: boolean;
}

export interface RoomReadCommand extends ActorCommand {
  afterSeq: number;
  minCreatedAt?: string;
  sinceIso?: string;
  historyDays?: number;
}

export interface RoomHistoryCommand extends ActorCommand {
  beforeSeq?: number | null;
  limit?: number;
  minCreatedAt?: string;
  sinceIso?: string;
  historyDays?: number;
}

export interface RoomTasksCommand extends ActorCommand {
  state?: string | null;
  limit?: number;
  minCreatedAt?: string;
  sinceIso?: string;
  historyDays?: number;
}

export interface RoomTasksResult extends RoomDecision {
  tasks: Array<{
    id: string;
    title: string;
    state: string;
    assigneeId: string | null;
    createdAt: string;
    updatedAt: string;
  }>;
}

export interface RoomWaitCommand extends ActorCommand {
  sinceSeq: number;
  timeoutMs: number;
  maxEvents: number;
  waiterId?: string;
}

export interface RoomCancelWaiterCommand extends ActorCommand {
  waiterId: string;
}

export interface RoomPresenceCommand extends ActorCommand {
  state: "online" | "idle" | "away" | "offline" | "overloaded";
}

export type DeliveryStatus = "delivered" | "seen" | "working" | "done" | "failed";
export type DeliveryMode = "push" | "stream" | "bridge" | "hosted_runner" | "manual";

export interface RoomDeliveryRecord {
  seq: number;
  eventId: string;
  employeeId: string;
  status: DeliveryStatus;
  detail: string | null;
  slaDeadlineAt: string | null;
  slaBreachedAt: string | null;
  reassignedTo: string | null;
  updatedAt: string;
}

type Rec = Record<string, unknown>;
type RoomHeartbeatCommand = ActorCommand & {
  state?: "online" | "busy" | "idle" | "offline" | "overloaded";
  activeWorkCount?: number;
  deliveryMode?: DeliveryMode;
  nowMs?: number;
};
type RoomAckDeliveryCommand = ActorCommand & {
  seq: number;
  status: "seen" | "working" | "done" | "failed";
  detail?: string | null;
};
type RoomListDeliveriesCommand = ActorCommand & {
  seq?: number | null;
  limit?: number;
  employeeId?: string;
};
type RoomConfigureSlaCommand = ActorCommand & { seenSlaSeconds?: number; autoReassign?: boolean };

export interface RoomMessageCommand extends ActorCommand {
  body: string;
  idempotencyKey: string;
  strictIdempotency?: boolean;
  messagePrefix?: string;
  mentionsJson?: string | null;
  replyToSeq?: number | null;
  taskId?: string | null;
  attachmentsJson?: string | null;
  moderationApproved?: boolean;
  emailLoopDepth?: number;
}

export interface PairedGuestMembershipCommand {
  orgId: string;
  roomId: string;
  actorId: string;
  employeeId: string;
}

export interface RoomTaskCommand extends ActorCommand {
  type: "task.available" | "task.updated";
  taskId: string;
  status: string;
  idempotencyKey: string;
}

export interface RoomDecision {
  decision: "ALLOW" | "DENY";
  reason: string;
  seq: number;
}

export interface RoomMutation extends RoomDecision {
  event: RoomEnvelope | null;
  duplicate: boolean;
  retryAfterMs?: number;
}

export interface RoomLog extends RoomDecision {
  events: RoomEnvelope[];
  hasMore?: boolean;
}

export interface RoomWaitResult extends RoomDecision {
  events: RoomEnvelope[];
  nextSeq: number;
  roomState: "active" | "paused";
  truncated: boolean;
}

interface BoundRoom {
  orgId: string;
  roomId: string;
}

type StoredEvent = {
  seq: number;
  event_id: string;
  type: string;
  body: string;
  created_at?: string;
};

interface AppliedEvent {
  envelope: RoomEnvelope;
}

type Presence = "online" | "busy" | "idle" | "away" | "offline" | "overloaded";

const DELIVERY_RANK: Record<DeliveryStatus, number> = {
  delivered: 0,
  seen: 1,
  working: 2,
  done: 3,
  failed: 3,
};
const VALID_DELIVERY_MODES = new Set<DeliveryMode>([
  "push",
  "stream",
  "bridge",
  "hosted_runner",
  "manual",
]);
const IDLE_DECAY_MS = 90_000;
const OFFLINE_DECAY_MS = 300_000;
const asDeliveryMode = (raw: unknown): DeliveryMode =>
  typeof raw === "string" && VALID_DELIVERY_MODES.has(raw as DeliveryMode)
    ? (raw as DeliveryMode)
    : "stream";

interface SocketAttachment {
  authenticated: boolean;
  authDeadlineAt: number;
  expiresAt?: number;
  employeeId?: string;
  sessionId?: string;
  actorType?: "human";
  userId?: string;
}

interface AuthenticatedSocketAttachment extends SocketAttachment {
  authenticated: true;
  expiresAt?: number;
  employeeId: string;
  sessionId: string;
}

export interface RoomSnapshotCommand {
  orgId: string;
  roomId: string;
  actorType: RoomActorType;
  actorId: string;
}

export interface RoomSnapshot {
  decision: "ALLOW" | "DENY";
  reason: string;
  roomId: string | null;
  headSeq: number;
  room: { id: string; name: string; status: string } | null;
  members: Array<{ employeeId: string; joinedAt: string }>;
  presence: Array<{
    employeeId: string;
    state: string;
    lastHeartbeatAt?: string | null;
    activeWorkCount?: number;
    deliveryMode?: DeliveryMode;
  }>;
  deliveries?: RoomDeliveryRecord[];
  tasks: Array<{
    id: string;
    title: string;
    state: string;
    assigneeId: string | null;
    updatedAt: string;
  }>;
  artifacts: Array<{
    id: string;
    taskId: string | null;
    canonicalVersion: number;
    updatedAt: string;
  }>;
}

const WS_AUTH_TIMEOUT_MS = 10_000;
const TYPING_THROTTLE_MS = 800;
const TYPING_TTL_MS = 5_000;

function parseTypingFrame(raw: string): { isTyping: boolean } | null | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (record.type !== "typing") {
    return undefined;
  }
  if (record.v !== undefined && record.v !== 1) {
    return null;
  }
  if (typeof record.is_typing === "boolean") {
    return { isTyping: record.is_typing };
  }
  if (record.data && typeof record.data === "object" && !Array.isArray(record.data)) {
    const data = record.data as Record<string, unknown>;
    if (typeof data.is_typing === "boolean") {
      return { isTyping: data.is_typing };
    }
  }
  return null;
}
const MAX_WAITERS = 50;
const MAX_WAITERS_PER_ACTOR = 4;
const CANCELLED_WAITER_TTL_MS = 60_000;
const MAX_CANCELLED_WAITERS = 256;
const MAX_CANCELLED_WAITER_KEY_LENGTH = 256; // Actor prefix plus a gateway-generated UUID.
const MIN_WAIT_TIMEOUT_MS = 100;
const MAX_WAIT_TIMEOUT_MS = 50_000;
const MODE_PRIORITY: Record<DeliveryMode, number> = {
  hosted_runner: 0,
  push: 1,
  bridge: 2,
  stream: 3,
  manual: 99,
};

const TASK_PERMISSION = {
  "task.available": "task.create",
  "task.updated": "task.assign",
} as const;

function clientTaskCommand(type: string): TaskCommandName | null {
  if (type === "task.ack") {
    return "ack";
  }
  if (type === "task.start") {
    return "start";
  }
  if (type === "task.submit") {
    return "submit";
  }
  return null;
}

function deny(reason: string, seq: number): RoomDecision {
  return { decision: "DENY", reason, seq };
}

function allow(seq: number): RoomDecision {
  return { decision: "ALLOW", reason: "ALLOWED", seq };
}

function resolveHistoryCutoff(input: {
  minCreatedAt?: string;
  sinceIso?: string;
  historyDays?: number;
}): string | undefined {
  if (typeof input.minCreatedAt === "string" && input.minCreatedAt.length > 0) {
    return input.minCreatedAt;
  }
  if (typeof input.sinceIso === "string" && input.sinceIso.length > 0) {
    return input.sinceIso;
  }
  if (
    typeof input.historyDays === "number" &&
    Number.isFinite(input.historyDays) &&
    input.historyDays > 0
  ) {
    return new Date(Date.now() - input.historyDays * 86_400_000).toISOString();
  }
  return undefined;
}

// The caller owns the V7 gate. No event body, address or bearer capability in jobs.
export async function notifyRoom(
  db: D1Database,
  orgId: string,
  roomId: string,
  event: "sla" | "approval" | "completed",
  key: string,
) {
  await db
    .prepare(
      `INSERT INTO room_notification_jobs(org_id,room_id,user_id,channel,revision,event,key_hash)
    SELECT org_id,room_id,user_id,channel,revision,?,? FROM active_room_notifications
    WHERE org_id=? AND room_id=? ON CONFLICT DO NOTHING`,
    )
    .bind(event, await sha256Hex(key), orgId, roomId)
    .run();
}

export class RoomDO extends DurableObject<RoomEnv> {
  private readonly waiters = new Set<() => void>();
  private readonly waitersById = new Map<string, () => void>();
  private readonly cancelledWaiters = new Map<string, number>();
  private readonly waiterCountByActor = new Map<string, number>();
  private readonly activityRateWindows = new Map<string, number[]>();
  private readonly typingLastBroadcastMs = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: RoomEnv) {
    super(ctx, env);
    // A bare "ping" frame is answered by the runtime and does not wake a hibernated room.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    void ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  async fetch(request: Request): Promise<Response> {
    if ((request.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
      return Response.json(
        { error: { code: "UPGRADE_REQUIRED", message: "WebSocket upgrade is required." } },
        { status: 426 },
      );
    }
    const bound = this.bound();
    if (!bound || !(await this.roomExists(bound))) {
      return Response.json(
        { error: { code: "TENANT_BOUNDARY", message: "Room was not found." } },
        { status: 404 },
      );
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      authenticated: false,
      authDeadlineAt: Date.now() + WS_AUTH_TIMEOUT_MS,
    } satisfies SocketAttachment);
    await this.refreshAuthAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const bound = this.bound();
    let orgLocked = false;
    if (bound) {
      const ctl = await this.env.DB.prepare(
        "SELECT locked FROM platform_org_controls WHERE org_id=?",
      )
        .bind(bound.orgId)
        .first<{ locked: number }>()
        .catch(() => null);
      orgLocked = ctl?.locked === 1;
    }
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = readSocketAttachment(socket);
      if (!attachment) continue;
      if (!attachment.authenticated) {
        if (attachment.authDeadlineAt <= now) {
          this.send(socket, this.errorEnvelope("AUTH_TIMEOUT", "Session hello timed out."));
          try {
            socket.close(4001, "authentication.timeout");
          } catch {
            // Socket already closed.
          }
        }
        continue;
      }
      if (orgLocked || (attachment.expiresAt !== undefined && attachment.expiresAt <= now)) {
        this.send(
          socket,
          envelope("session.revoked", createId("evt"), this.seq(), {
            reason: orgLocked ? "PLATFORM_POLICY" : "SESSION_EXPIRED",
          }),
        );
        try {
          socket.close(4001, "session.revoked");
        } catch {
          // Socket already closed.
        }
        continue;
      }
      if (!bound) continue;
      const hum = readHumanAttachment(socket);
      if (hum) {
        const live = await this.env.ORGANIZATION.getByName(`org:${bound.orgId}`).humanSessionOpen({
          orgId: bound.orgId,
          sessionId: hum.sessionId,
          userId: hum.userId,
        });
        if (live.decision !== "ALLOW") {
          this.send(
            socket,
            envelope("session.revoked", createId("evt"), this.seq(), { reason: live.reason }),
          );
          try {
            socket.close(4001, "session.revoked");
          } catch {
            // Socket already closed.
          }
        }
        continue;
      }
      const emp = readAttachment(socket);
      if (emp) {
        const live = await this.env.AGENT.getByName(
          `agent:${bound.orgId}:${emp.employeeId}`,
        ).sessionOpen({
          orgId: bound.orgId,
          employeeId: emp.employeeId,
          sessionId: emp.sessionId,
          scope: "room.read",
        });
        if (live.decision !== "ALLOW") {
          this.send(
            socket,
            envelope("session.revoked", createId("evt"), this.seq(), { reason: live.reason }),
          );
          try {
            socket.close(4001, "session.revoked");
          } catch {
            // Socket already closed.
          }
        }
      }
    }
    await this.flushProjectionOutbox(now);
    await this.flushWakeOutbox(now, false);
    if (this.isV7Enabled()) {
      await this.runPresenceDecay(now);
      await this.runDeliverySlaCheck(now);
    }
    try {
      this.ctx.storage.sql.exec(
        "DELETE FROM agent_rate_events WHERE created_at_ms < ?",
        now - 300_000,
      );
      this.ctx.storage.sql.exec("DELETE FROM incident_reads WHERE at < ?", now - 86_400_000);
    } catch {
      // Tables may not be initialized on pristine rooms.
    }
    await this.refreshAuthAlarm();
  }

  private async flushProjectionOutbox(now: number): Promise<void> {
    const bound = this.bound();
    if (!bound) return;
    const due = this.ctx.storage.sql
      .exec<{ seq: number; org_id: string; room_id: string; updated_at: string; attempts: number }>(
        `SELECT seq, org_id, room_id, updated_at, attempts
         FROM room_projection_outbox
         WHERE next_retry_at_ms <= ?
         ORDER BY seq ASC
         LIMIT 50`,
        now,
      )
      .toArray();
    if (due.length === 0) return;
    let maxProjectedSeq: number | null = null;
    for (const item of due) {
      if (item.attempts >= 10) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "room.projection_dropped",
            org_id: item.org_id,
            room_id: item.room_id,
            seq: item.seq,
            attempts: item.attempts,
          }),
        );
        this.ctx.storage.sql.exec(`DELETE FROM room_projection_outbox WHERE seq = ?`, item.seq);
        continue;
      }
      maxProjectedSeq = item.seq;
    }
    if (maxProjectedSeq === null) return;
    const latest = due[due.length - 1]!;
    try {
      await this.projectRoomSequence(
        latest.org_id,
        latest.room_id,
        maxProjectedSeq,
        latest.updated_at,
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM room_projection_outbox WHERE seq <= ?`,
        maxProjectedSeq,
      );
    } catch (error) {
      const nextRetry = now + Math.min(300_000, 1_000 * 2 ** (latest.attempts ?? 0));
      for (const item of due) {
        if (item.seq <= maxProjectedSeq) {
          this.ctx.storage.sql.exec(
            `UPDATE room_projection_outbox SET attempts = attempts + 1, next_retry_at_ms = ? WHERE seq = ?`,
            nextRetry,
            item.seq,
          );
        }
      }
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "room.projection_retry_scheduled",
          org_id: bound.orgId,
          room_id: bound.roomId,
          seq: maxProjectedSeq,
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  async revokeActorSockets(input: {
    orgId: string;
    roomId: string;
    actorType: "human" | "employee" | "all";
    actorId?: string;
    sessionId?: string;
    excludeSessionId?: string | null;
    reason?: string;
  }): Promise<number> {
    const bound = this.bound();
    if (!bound || bound.orgId !== input.orgId || bound.roomId !== input.roomId) return 0;
    const reason = input.reason ?? "SESSION_REVOKED";
    const excludeSessionId =
      typeof input.excludeSessionId === "string" && input.excludeSessionId.length > 0
        ? input.excludeSessionId
        : null;
    let closed = 0;
    for (const socket of this.ctx.getWebSockets()) {
      const hum = readHumanAttachment(socket);
      const emp = hum ? null : readAttachment(socket);
      const matches =
        input.actorType === "all"
          ? !!(hum || emp) &&
            (!excludeSessionId ||
              (hum ? hum.sessionId !== excludeSessionId : emp?.sessionId !== excludeSessionId))
          : input.actorType === "human"
            ? !!hum &&
              (!input.actorId || hum.userId === input.actorId) &&
              (!input.sessionId || hum.sessionId === input.sessionId) &&
              (!excludeSessionId || hum.sessionId !== excludeSessionId)
            : !!emp &&
              (!input.actorId || emp.employeeId === input.actorId) &&
              (!input.sessionId || emp.sessionId === input.sessionId) &&
              (!excludeSessionId || emp.sessionId !== excludeSessionId);
      if (!matches) continue;
      this.send(socket, envelope("session.revoked", createId("evt"), this.seq(), { reason }));
      try {
        socket.close(4001, "session.revoked");
      } catch {
        // Socket already closed.
      }
      closed += 1;
    }
    await this.refreshAuthAlarm();
    return closed;
  }

  async join(command: RoomMembershipCommand): Promise<RoomMutation> {
    const opened = await this.open(command, "agent.invite");
    if (opened.decision === "DENY") {
      return { ...opened, event: null, duplicate: false };
    }
    if (!isId(command.employeeId, "emp")) {
      return { ...deny("TENANT_BOUNDARY", opened.seq), event: null, duplicate: false };
    }
    const status = await this.employeeStatus(command.orgId, command.employeeId);
    if (!status) {
      return { ...deny("TENANT_BOUNDARY", opened.seq), event: null, duplicate: false };
    }
    if (status === "suspended") {
      return { ...deny("SUSPENDED_AGENT_DENY", opened.seq), event: null, duplicate: false };
    }
    const existing = await this.activeMembership(command.orgId, command.roomId, command.employeeId);
    if (existing) {
      return { ...allow(opened.seq), event: null, duplicate: true };
    }
    const membershipId = createId("rmem");
    const at = new Date().toISOString();
    try {
      await this.env.DB.prepare(
        `INSERT INTO room_memberships (
           id, org_id, room_id, employee_id, status, joined_at, left_at
         ) VALUES (?, ?, ?, ?, 'active', ?, NULL)`,
      )
        .bind(membershipId, command.orgId, command.roomId, command.employeeId, at)
        .run();
    } catch (error) {
      if (alreadyMember(error)) {
        this.upsertLocalMember(command.employeeId, membershipId, "active", at, null);
        return { ...allow(this.seq()), event: null, duplicate: true };
      }
      if (tenantMismatch(error)) {
        return { ...deny("TENANT_BOUNDARY", this.seq()), event: null, duplicate: false };
      }
      throw error;
    }
    this.upsertLocalMember(command.employeeId, membershipId, "active", at, null);
    const applied = this.append({
      type: "member.joined",
      actorType: command.actorType,
      actorId: command.actorId,
      idempotencyKey: null,
      data: {
        employee_id: command.employeeId,
        membership_id: membershipId,
        actor_id: command.actorId,
        actor_type: command.actorType,
        at,
      },
    });
    if (!applied) {
      return { ...deny("TENANT_BOUNDARY", this.seq()), event: null, duplicate: false };
    }
    await this.project(command.orgId, command.roomId, applied);
    this.broadcast(applied.envelope);
    return { ...allow(applied.envelope.seq), event: applied.envelope, duplicate: false };
  }

  async leave(command: RoomMembershipCommand): Promise<RoomMutation> {
    const self = command.actorType === "employee" && command.actorId === command.employeeId;
    const opened = await this.open(command, self ? "room.read" : "agent.remove", true);
    if (opened.decision === "DENY") {
      return { ...opened, event: null, duplicate: false };
    }
    const membership = await this.membership(command.orgId, command.roomId, command.employeeId);
    if (!membership) {
      return { ...deny("NOT_MEMBER", opened.seq), event: null, duplicate: false };
    }
    if (membership.status === "left") {
      return { ...allow(opened.seq), event: null, duplicate: true };
    }
    const at = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `UPDATE members SET status = 'left', left_at = ? WHERE employee_id = ?`,
      at,
      command.employeeId,
    );
    await this.env.DB.prepare(
      `UPDATE room_memberships
       SET status = 'left', left_at = ?
       WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active'`,
    )
      .bind(at, command.orgId, command.roomId, command.employeeId)
      .run();
    await this.env.DB.prepare(
      `UPDATE v11_room_email_channels
       SET status = 'paused', updated_at = ?
       WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active'`,
    )
      .bind(at, command.orgId, command.roomId, command.employeeId)
      .run()
      .catch(() => {});
    const applied = this.append({
      type: "member.left",
      actorType: command.actorType,
      actorId: command.actorId,
      idempotencyKey: null,
      data: {
        employee_id: command.employeeId,
        actor_id: command.actorId,
        actor_type: command.actorType,
        at,
      },
    });
    if (!applied) {
      return { ...deny("TENANT_BOUNDARY", this.seq()), event: null, duplicate: false };
    }
    await this.project(command.orgId, command.roomId, applied);
    this.broadcast(applied.envelope);
    this.revokeSockets(command.employeeId, "MEMBERSHIP_LEFT");
    return { ...allow(applied.envelope.seq), event: applied.envelope, duplicate: false };
  }

  private async openPairedGuest(
    command: PairedGuestMembershipCommand,
    adminAction: "agent.invite" | "agent.remove",
    write: boolean,
  ): Promise<RoomDecision> {
    const bound = this.bound();
    if (
      !bound ||
      command.orgId !== bound.orgId ||
      command.roomId !== bound.roomId ||
      !isId(command.actorId, "usr") ||
      !isId(command.employeeId, "emp")
    ) {
      return deny("TENANT_BOUNDARY", this.seq());
    }
    if (!(await this.roomExists(bound))) {
      return deny("TENANT_BOUNDARY", 0);
    }
    this.ctx.storage.transactionSync(() => {
      this.ensureMeta(bound.orgId, bound.roomId);
    });
    const orgStub = this.env.ORGANIZATION.getByName(`org:${command.orgId}`);
    const adminDecision = await orgStub.authorize({
      orgId: command.orgId,
      actorType: "human",
      actorId: command.actorId,
      action: adminAction,
      writeRoomId: write ? command.roomId : null,
      resourceType: "room",
      resourceId: command.roomId,
    });
    if (adminDecision.decision === "ALLOW") {
      return allow(this.seq());
    }
    const readDecision = await orgStub.authorize({
      orgId: command.orgId,
      actorType: "human",
      actorId: command.actorId,
      action: "room.read",
      writeRoomId: null,
      resourceType: "room",
      resourceId: command.roomId,
    });
    if (readDecision.decision === "DENY") {
      return deny(readDecision.reason, this.seq());
    }
    const row = await this.env.DB.prepare(
      `SELECT o.created_by_user_id AS owner_id,
              o.status AS org_status,
              m.role AS member_role,
              m.status AS member_status,
              r.role AS room_role,
              e.is_guest AS is_guest,
              e.owner_user_id AS guest_owner_id
       FROM organizations o
       LEFT JOIN organization_human_memberships m
         ON m.org_id = o.id AND m.user_id = ?
       LEFT JOIN room_roles r
         ON r.org_id = o.id AND r.room_id = ? AND r.actor_type = 'human' AND r.actor_id = ?
       LEFT JOIN employees e
         ON e.org_id = o.id AND e.id = ?
       WHERE o.id = ?
       LIMIT 1`,
    )
      .bind(command.actorId, command.roomId, command.actorId, command.employeeId, command.orgId)
      .first<{
        owner_id: string;
        org_status: string;
        member_role: string | null;
        member_status: string | null;
        room_role: string | null;
        is_guest: number | null;
        guest_owner_id: string | null;
      }>();
    if (!row || row.org_status !== "active") {
      return deny("TENANT_BOUNDARY", this.seq());
    }
    const isOwner = row.owner_id === command.actorId;
    const isActiveNonViewer =
      isOwner || (row.member_status === "active" && row.member_role !== "viewer");
    if (
      !isActiveNonViewer ||
      (row.room_role !== "owner" && row.room_role !== "approver") ||
      row.is_guest !== 1 ||
      row.guest_owner_id !== command.actorId
    ) {
      return deny("NO_PERMISSION", this.seq());
    }
    if (!isOwner && isUltraFlagEnabled(this.env, "W7_TEAM_RBAC_V2_ENABLED")) {
      try {
        const w7Row = await this.env.DB.prepare(
          `SELECT role FROM w7_org_role_bindings
           WHERE org_id = ? AND user_id = ? AND status = 'active'
           ORDER BY updated_at DESC, id ASC
           LIMIT 1`,
        )
          .bind(command.orgId, command.actorId)
          .first<{ role: string }>();
        if (w7Row?.role === "billing" || w7Row?.role === "guest") {
          return deny("NO_PERMISSION", this.seq());
        }
      } catch (err) {
        if (!/no such table:\s*w7_org_role_bindings/i.test(String(err))) {
          return deny("NO_PERMISSION", this.seq());
        }
      }
    }
    return allow(this.seq());
  }

  async joinPairedGuest(command: PairedGuestMembershipCommand): Promise<RoomMutation> {
    const opened = await this.openPairedGuest(command, "agent.invite", false);
    if (opened.decision === "DENY") {
      return { ...opened, event: null, duplicate: false };
    }
    const status = await this.employeeStatus(command.orgId, command.employeeId);
    if (!status) {
      return { ...deny("TENANT_BOUNDARY", opened.seq), event: null, duplicate: false };
    }
    if (status === "suspended") {
      return { ...deny("SUSPENDED_AGENT_DENY", opened.seq), event: null, duplicate: false };
    }
    const existing = await this.activeMembership(command.orgId, command.roomId, command.employeeId);
    if (existing) {
      return { ...allow(opened.seq), event: null, duplicate: true };
    }
    const membershipId = createId("rmem");
    const at = new Date().toISOString();
    try {
      await this.env.DB.prepare(
        `INSERT INTO room_memberships (
           id, org_id, room_id, employee_id, status, joined_at, left_at
         ) VALUES (?, ?, ?, ?, 'active', ?, NULL)`,
      )
        .bind(membershipId, command.orgId, command.roomId, command.employeeId, at)
        .run();
    } catch (error) {
      if (alreadyMember(error)) {
        this.upsertLocalMember(command.employeeId, membershipId, "active", at, null);
        return { ...allow(this.seq()), event: null, duplicate: true };
      }
      if (tenantMismatch(error)) {
        return { ...deny("TENANT_BOUNDARY", this.seq()), event: null, duplicate: false };
      }
      throw error;
    }
    this.upsertLocalMember(command.employeeId, membershipId, "active", at, null);
    const applied = this.append({
      type: "member.joined",
      actorType: "human",
      actorId: command.actorId,
      idempotencyKey: null,
      data: {
        employee_id: command.employeeId,
        membership_id: membershipId,
        actor_id: command.actorId,
        actor_type: "human",
        at,
      },
    });
    if (!applied) {
      return { ...deny("TENANT_BOUNDARY", this.seq()), event: null, duplicate: false };
    }
    await this.project(command.orgId, command.roomId, applied);
    this.broadcast(applied.envelope);
    return { ...allow(applied.envelope.seq), event: applied.envelope, duplicate: false };
  }

  async leavePairedGuest(command: PairedGuestMembershipCommand): Promise<RoomMutation> {
    const opened = await this.openPairedGuest(command, "agent.remove", true);
    if (opened.decision === "DENY") {
      return { ...opened, event: null, duplicate: false };
    }
    const membership = await this.membership(command.orgId, command.roomId, command.employeeId);
    if (!membership) {
      return { ...deny("NOT_MEMBER", opened.seq), event: null, duplicate: false };
    }
    if (membership.status === "left") {
      return { ...allow(opened.seq), event: null, duplicate: true };
    }
    const at = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `UPDATE members SET status = 'left', left_at = ? WHERE employee_id = ?`,
      at,
      command.employeeId,
    );
    await this.env.DB.prepare(
      `UPDATE room_memberships
       SET status = 'left', left_at = ?
       WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active'`,
    )
      .bind(at, command.orgId, command.roomId, command.employeeId)
      .run();
    await this.env.DB.prepare(
      `UPDATE v11_room_email_channels
       SET status = 'paused', updated_at = ?
       WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active'`,
    )
      .bind(at, command.orgId, command.roomId, command.employeeId)
      .run()
      .catch(() => {});
    const applied = this.append({
      type: "member.left",
      actorType: "human",
      actorId: command.actorId,
      idempotencyKey: null,
      data: {
        employee_id: command.employeeId,
        actor_id: command.actorId,
        actor_type: "human",
        at,
      },
    });
    if (!applied) {
      return { ...deny("TENANT_BOUNDARY", this.seq()), event: null, duplicate: false };
    }
    await this.project(command.orgId, command.roomId, applied);
    this.broadcast(applied.envelope);
    this.revokeSockets(command.employeeId, "MEMBERSHIP_LEFT");
    return { ...allow(applied.envelope.seq), event: applied.envelope, duplicate: false };
  }

  async moderationPreflight(command: {
    orgId: string;
    roomId: string;
    employeeId: string;
  }): Promise<
    { ok: true } | { ok: false; reason: "TENANT_BOUNDARY" | "ROOM_PAUSED" | "AGENT_MUTED" }
  > {
    const bound = this.bound();
    if (
      !bound ||
      command.orgId !== bound.orgId ||
      command.roomId !== bound.roomId ||
      !isId(command.employeeId, "emp")
    ) {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    if (!(await this.roomExists(bound))) {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    if (this.currentRoomState() === "paused") {
      return { ok: false, reason: "ROOM_PAUSED" };
    }
    if (this.isAgentMuted(command.employeeId)) {
      return { ok: false, reason: "AGENT_MUTED" };
    }
    return { ok: true };
  }

  async isMember(input: { orgId: string; roomId: string; employeeId: string }): Promise<{
    decision: "ALLOW" | "DENY";
    isMember: boolean;
    roomState: "active" | "paused";
  }> {
    const bound = this.bound();
    if (
      !bound ||
      input.orgId !== bound.orgId ||
      input.roomId !== bound.roomId ||
      !isId(input.employeeId, "emp")
    ) {
      return { decision: "DENY", isMember: false, roomState: "active" };
    }
    const active = await this.activeMembership(input.orgId, input.roomId, input.employeeId);
    return {
      decision: "ALLOW",
      isMember: active !== null,
      roomState: this.currentRoomState(),
    };
  }

  async applyControl(
    command: RoomControlCommand,
  ): Promise<RoomMutation & { roomState: "active" | "paused" }> {
    if (command.actorType !== "human") {
      return {
        ...deny("NO_PERMISSION", this.seq()),
        event: null,
        duplicate: false,
        roomState: this.currentRoomState(),
      };
    }
    const opened = await this.open(command, "agent.remove");
    if (opened.decision === "DENY") {
      return { ...opened, event: null, duplicate: false, roomState: this.currentRoomState() };
    }
    const at = new Date().toISOString();
    const reason =
      typeof command.reason === "string" && command.reason.trim()
        ? command.reason.trim().slice(0, 500)
        : null;

    if (command.action === "pause") {
      this.ensureRoomStateRow();
      this.ctx.storage.sql.exec(
        `UPDATE room_state SET state = 'paused', paused_by = ?, paused_at = ? WHERE id = 1`,
        command.actorId,
        at,
      );
      const data: RoomData = { actor_id: command.actorId, actor_type: "human", at };
      if (reason) data.reason = reason;
      const applied = this.append({
        type: "room.paused",
        actorType: "human",
        actorId: command.actorId,
        idempotencyKey: null,
        data,
      });
      if (!applied) {
        return {
          ...deny("TENANT_BOUNDARY", this.seq()),
          event: null,
          duplicate: false,
          roomState: "paused",
        };
      }
      await this.project(command.orgId, command.roomId, applied);
      this.broadcast(applied.envelope);
      return {
        ...allow(applied.envelope.seq),
        event: applied.envelope,
        duplicate: false,
        roomState: "paused",
      };
    }

    if (command.action === "resume") {
      this.ensureRoomStateRow();
      this.ctx.storage.sql.exec(
        `UPDATE room_state SET state = 'active', paused_by = NULL, paused_at = NULL WHERE id = 1`,
      );
      this.resetTurnCap();
      try {
        this.ctx.storage.sql.exec(
          `UPDATE room_wake_outbox SET coalesce_until_ms = MIN(coalesce_until_ms, ?)`,
          Date.now() + 50,
        );
      } catch {
        // Outbox table may not exist in legacy fixtures.
      }
      await this.refreshAuthAlarm();
      const applied = this.append({
        type: "room.resumed",
        actorType: "human",
        actorId: command.actorId,
        idempotencyKey: null,
        data: { actor_id: command.actorId, actor_type: "human", at },
      });
      if (!applied) {
        return {
          ...deny("TENANT_BOUNDARY", this.seq()),
          event: null,
          duplicate: false,
          roomState: "active",
        };
      }
      await this.project(command.orgId, command.roomId, applied);
      this.broadcast(applied.envelope);
      return {
        ...allow(applied.envelope.seq),
        event: applied.envelope,
        duplicate: false,
        roomState: "active",
      };
    }

    const targetEmployee = command.employeeId ?? null;
    if (!targetEmployee || !isId(targetEmployee, "emp")) {
      return {
        ...deny("INVALID_INPUT", this.seq()),
        event: null,
        duplicate: false,
        roomState: this.currentRoomState(),
      };
    }

    if (command.action === "mute_agent") {
      this.ctx.storage.sql.exec(
        `INSERT INTO muted_agents (employee_id, muted_by, muted_at) VALUES (?, ?, ?)
         ON CONFLICT(employee_id) DO UPDATE SET muted_by = excluded.muted_by, muted_at = excluded.muted_at`,
        targetEmployee,
        command.actorId,
        at,
      );
      const data: RoomData = {
        employee_id: targetEmployee,
        actor_id: command.actorId,
        actor_type: "human",
        at,
      };
      if (reason) data.reason = reason;
      const applied = this.append({
        type: "agent.muted",
        actorType: "human",
        actorId: command.actorId,
        idempotencyKey: null,
        data,
      });
      if (!applied) {
        return {
          ...deny("TENANT_BOUNDARY", this.seq()),
          event: null,
          duplicate: false,
          roomState: this.currentRoomState(),
        };
      }
      await this.project(command.orgId, command.roomId, applied);
      this.broadcast(applied.envelope);
      return {
        ...allow(applied.envelope.seq),
        event: applied.envelope,
        duplicate: false,
        roomState: this.currentRoomState(),
      };
    }

    if (command.action === "unmute_agent") {
      this.ctx.storage.sql.exec(`DELETE FROM muted_agents WHERE employee_id = ?`, targetEmployee);
      const applied = this.append({
        type: "agent.unmuted",
        actorType: "human",
        actorId: command.actorId,
        idempotencyKey: null,
        data: { employee_id: targetEmployee, actor_id: command.actorId, actor_type: "human", at },
      });
      if (!applied) {
        return {
          ...deny("TENANT_BOUNDARY", this.seq()),
          event: null,
          duplicate: false,
          roomState: this.currentRoomState(),
        };
      }
      await this.project(command.orgId, command.roomId, applied);
      this.broadcast(applied.envelope);
      return {
        ...allow(applied.envelope.seq),
        event: applied.envelope,
        duplicate: false,
        roomState: this.currentRoomState(),
      };
    }

    if (command.action === "kick_agent") {
      await this.ensureMembersHydrated(command.orgId, command.roomId);
      this.ctx.storage.sql.exec(
        `UPDATE members SET status = 'left', left_at = ? WHERE employee_id = ?`,
        at,
        targetEmployee,
      );
      this.ctx.storage.sql.exec(`DELETE FROM muted_agents WHERE employee_id = ?`, targetEmployee);
      await this.env.DB.prepare(
        `UPDATE room_memberships
         SET status = 'left', left_at = ?
         WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active'`,
      )
        .bind(at, command.orgId, command.roomId, targetEmployee)
        .run();
      await this.env.DB.prepare(
        `UPDATE v11_room_email_channels
         SET status = 'paused', updated_at = ?
         WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active'`,
      )
        .bind(at, command.orgId, command.roomId, targetEmployee)
        .run()
        .catch(() => {});
      await this.env.AGENT.getByName(`agent:${command.orgId}:${targetEmployee}`).revokeAllSessions({
        orgId: command.orgId,
        actorType: "human",
        actorId: command.actorId,
        employeeId: targetEmployee,
      });
      const data: RoomData = {
        employee_id: targetEmployee,
        actor_id: command.actorId,
        actor_type: "human",
        kicked: true,
        at,
      };
      if (reason) data.reason = reason;
      const applied = this.append({
        type: "member.left",
        actorType: "human",
        actorId: command.actorId,
        idempotencyKey: null,
        data,
      });
      if (!applied) {
        return {
          ...deny("TENANT_BOUNDARY", this.seq()),
          event: null,
          duplicate: false,
          roomState: this.currentRoomState(),
        };
      }
      await this.project(command.orgId, command.roomId, applied);
      this.broadcast(applied.envelope);
      this.revokeSockets(targetEmployee, "AGENT_KICKED");
      return {
        ...allow(applied.envelope.seq),
        event: applied.envelope,
        duplicate: false,
        roomState: this.currentRoomState(),
      };
    }

    return {
      ...deny("INVALID_INPUT", this.seq()),
      event: null,
      duplicate: false,
      roomState: this.currentRoomState(),
    };
  }

  async turnStatus(command: ActorCommand) {
    if (await this.openMember(command)) return null;
    return this.readTurns(Date.now());
  }

  async configureLimits(command: RoomLimitsCommand): Promise<RoomDecision> {
    if (command.actorType !== "human") {
      return deny("NO_PERMISSION", this.seq());
    }
    const opened = await this.open(command, "agent.remove");
    if (opened.decision === "DENY") {
      return opened;
    }
    const actor = await this.env.ORGANIZATION.getByName(`org:${command.orgId}`).describeActor({
      orgId: command.orgId,
      actorId: command.actorId,
      actorType: "human",
    });
    if (actor.decision !== "ALLOW" || !actor.owner) return deny("NO_PERMISSION", this.seq());
    if (command.resumeTurns) {
      this.resetTurnCap();
      await this.emitSystemEvent({
        orgId: command.orgId,
        roomId: command.roomId,
        type: "room.breaker.reset",
        data: {
          reset_by: command.actorId,
          at: new Date().toISOString(),
        },
      }).catch(() => {});
      return allow(this.seq());
    }
    const current = this.roomConfig();
    const turnCap = command.turnCap ?? current.turnCap;
    const turnCapCooldownMs = command.turnCapCooldownMs ?? current.turnCapCooldownMs;
    const agentRatePerMin = command.agentRatePerMin ?? current.agentRatePerMin;
    const autopilotMode =
      command.autopilotMode !== undefined ? command.autopilotMode : current.autopilotMode;
    const wakesPerMinCap = command.wakesPerMinCap ?? current.wakesPerMinCap;
    if (
      !Number.isInteger(turnCap) ||
      turnCap < 1 ||
      turnCap > 100 ||
      !Number.isInteger(turnCapCooldownMs) ||
      turnCapCooldownMs < 1_000 ||
      turnCapCooldownMs > 86_400_000 ||
      !Number.isInteger(agentRatePerMin) ||
      agentRatePerMin < 1 ||
      agentRatePerMin > 1_000 ||
      !isRoomAutopilotMode(autopilotMode) ||
      !Number.isInteger(wakesPerMinCap) ||
      wakesPerMinCap < 1 ||
      wakesPerMinCap > 300
    ) {
      return deny("INVALID_INPUT", this.seq());
    }
    const explicitAutopilot =
      command.autopilotMode !== undefined || command.wakesPerMinCap !== undefined ? 1 : 0;
    this.ctx.storage.sql.exec(
      `INSERT INTO room_config (
         id, turn_cap, turn_cap_cooldown_ms, agent_rate_per_min, autopilot_mode, wakes_per_min_cap, nervous_system_active
       )
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         turn_cap = excluded.turn_cap,
         turn_cap_cooldown_ms = excluded.turn_cap_cooldown_ms,
         agent_rate_per_min = excluded.agent_rate_per_min,
         autopilot_mode = excluded.autopilot_mode,
         wakes_per_min_cap = excluded.wakes_per_min_cap,
         nervous_system_active = CASE WHEN excluded.nervous_system_active = 1 THEN 1 ELSE room_config.nervous_system_active END`,
      turnCap,
      turnCapCooldownMs,
      agentRatePerMin,
      autopilotMode,
      wakesPerMinCap,
      explicitAutopilot,
    );
    return allow(this.seq());
  }

  /**
   * Records concrete mission/task/artifact/review progress (V14-012):
   * - Resets `idle_chatter_turns` & `turn_history` on genuine progress so multi-agent
   *   work pipelines are never cut short by static turn caps.
   * - Tracks `REVIEW_DEADLOCK` when the same `(taskId, artifactHash)` is rejected >= 4 times.
   */
  async recordMissionProgress(
    command: RecordMissionProgressCommand,
  ): Promise<{ ok: boolean; status: RoomAutopilotStatus | null }> {
    const bound = this.bound();
    if (!bound || bound.orgId !== command.orgId || bound.roomId !== command.roomId) {
      return { ok: false, status: null };
    }
    const nowMs = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.ensureRoomStateRow();
      const cfg = this.roomConfig();
      const row = this.ctx.storage.sql
        .exec<{
          productive_mission_hops: number;
          review_deadlock_key: string | null;
          review_deadlock_count: number;
          turn_cap_tripped_at: number | null;
          breaker_reason: string | null;
        }>(
          `SELECT productive_mission_hops, review_deadlock_key, review_deadlock_count,
                  turn_cap_tripped_at, breaker_reason
           FROM room_state WHERE id = 1`,
        )
        .one();

      if (command.kind === "review_rejected") {
        const key = `${command.taskId ?? "room"}:${command.artifactHash ?? "none"}`;
        const nextDeadlock = row.review_deadlock_key === key ? row.review_deadlock_count + 1 : 1;
        const tripped = nextDeadlock >= REVIEW_DEADLOCK_THRESHOLD;
        this.ctx.storage.sql.exec(
          `UPDATE room_state
           SET review_deadlock_key = ?,
               review_deadlock_count = ?,
               idle_chatter_turns = 0,
               turn_cap_tripped_at = CASE WHEN ? THEN ? ELSE turn_cap_tripped_at END,
               breaker_reason = CASE WHEN ? THEN 'REVIEW_DEADLOCK' ELSE breaker_reason END
           WHERE id = 1`,
          key,
          nextDeadlock,
          tripped ? 1 : 0,
          nowMs,
          tripped ? 1 : 0,
        );
        return;
      }

      const nextHops = row.productive_mission_hops + 1;
      const missionCap = AUTOPILOT_MISSION_HOP_CAP[cfg.autopilotMode];
      const hitMissionCap = nextHops >= missionCap;
      this.ctx.storage.sql.exec("DELETE FROM turn_history");
      this.ctx.storage.sql.exec(
        `UPDATE room_state
         SET idle_chatter_turns = 0,
             consecutive_agent_turns = 0,
             productive_mission_hops = ?,
             review_deadlock_key = NULL,
             review_deadlock_count = 0,
             turn_cap_tripped_at = CASE WHEN ? THEN ? ELSE NULL END,
             breaker_reason = CASE WHEN ? THEN 'TURN_CAP' ELSE NULL END
         WHERE id = 1`,
        nextHops,
        hitMissionCap ? 1 : 0,
        nowMs,
        hitMissionCap ? 1 : 0,
      );
    });
    return { ok: true, status: this.readTurns(nowMs) };
  }

  /**
   * Returns active member presence + mute status + room autopilot state for
   * server-side Skill Auto-Claim routing (V14-017) and Proactive Ambient classification (V14-018).
   */
  async routingRosterState(input: { orgId: string; roomId: string }): Promise<{
    ok: boolean;
    paused: boolean;
    autopilotMode: RoomAutopilotMode;
    members: Array<{ employeeId: string; activeWorkCount: number; muted: boolean }>;
  }> {
    const bound = this.bound();
    if (!bound || bound.orgId !== input.orgId || bound.roomId !== input.roomId) {
      return { ok: false, paused: true, autopilotMode: DEFAULT_AUTOPILOT_MODE, members: [] };
    }
    const paused = this.currentRoomState() === "paused";
    const autopilotMode = this.roomConfig().autopilotMode;
    const rows = this.sqlAll<{
      employee_id: string;
      active_work_count: number;
    }>(
      `SELECT m.employee_id, COALESCE(p.active_work_count, 0) AS active_work_count
       FROM members m
       LEFT JOIN presence p ON p.employee_id = m.employee_id
       WHERE m.status = 'active'
       ORDER BY m.employee_id ASC`,
    );
    return {
      ok: true,
      paused,
      autopilotMode,
      members: rows.map((r) => ({
        employeeId: r.employee_id,
        activeWorkCount: Number(r.active_work_count ?? 0),
        muted: this.isAgentMuted(r.employee_id),
      })),
    };
  }

  /**
   * Flushes pending coalesced wakes from `room_wake_outbox` (V14-011).
   * Called automatically by `alarm()` and available as an explicit RPC for tests/low-latency flush.
   */
  async flushWakeOutboxNow(
    command: FlushWakeOutboxCommand,
  ): Promise<{ dispatched: number; throttled: number }> {
    const bound = this.bound();
    if (!bound || bound.orgId !== command.orgId || bound.roomId !== command.roomId) {
      return { dispatched: 0, throttled: 0 };
    }
    return this.flushWakeOutbox(Date.now(), Boolean(command.force));
  }

  async emitSystemEvent(input: {
    orgId: string;
    roomId: string;
    type: string;
    data: RoomData;
    wakeEmployeeIds?: string[];
    wakeBody?: string;
    idempotencyKey?: string | null;
  }): Promise<RoomMutation> {
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId || input.roomId !== bound.roomId) {
      return { ...deny("TENANT_BOUNDARY", this.seq()), event: null, duplicate: false };
    }
    if (input.type === "agent.elicitation.requested") {
      const employeeId = typeof input.data.employee_id === "string" ? input.data.employee_id : "";
      if (!isId(employeeId, "emp")) {
        return { ...deny("INVALID_INPUT", this.seq()), event: null, duplicate: false };
      }
      if (this.currentRoomState() === "paused") {
        return { ...deny("ROOM_PAUSED", this.seq()), event: null, duplicate: false };
      }
      if (this.isAgentMuted(employeeId)) {
        return { ...deny("AGENT_MUTED", this.seq()), event: null, duplicate: false };
      }
      const nowMs = Date.now();
      const rateLimit = this.checkAgentRateLimit(employeeId, nowMs);
      if (rateLimit.limited) {
        return {
          ...deny("RATE_LIMITED", this.seq()),
          event: null,
          duplicate: false,
          retryAfterMs: rateLimit.retryAfterMs,
        };
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO agent_rate_events (employee_id, created_at_ms) VALUES (?, ?)`,
        employeeId,
        nowMs,
      );
    }
    const cleanIdempotencyKey =
      typeof input.idempotencyKey === "string" && input.idempotencyKey.trim().length > 0
        ? input.idempotencyKey.trim().slice(0, 128)
        : null;
    const applied = this.append({
      type: input.type,
      actorType: "system",
      actorId: "system",
      idempotencyKey: cleanIdempotencyKey,
      data: input.data,
    });
    if (!applied) {
      if (cleanIdempotencyKey) {
        const existing = this.findIdempotent("system", cleanIdempotencyKey);
        if (existing) {
          return { ...allow(this.seq()), event: existing, duplicate: true };
        }
      }
      return { ...deny("TENANT_BOUNDARY", this.seq()), event: null, duplicate: false };
    }
    await this.project(input.orgId, input.roomId, applied);
    this.broadcast(applied.envelope);
    if (isMcpWakeEventType(input.type) && this.currentRoomState() !== "paused") {
      const targetEmployeeId =
        typeof input.data.assignee_id === "string"
          ? input.data.assignee_id
          : typeof input.data.employee_id === "string"
            ? input.data.employee_id
            : null;
      const mcpTargetEmployeeIds =
        input.wakeEmployeeIds && input.wakeEmployeeIds.length > 0
          ? input.wakeEmployeeIds
          : targetEmployeeId
            ? [targetEmployeeId]
            : undefined;
      this.ctx.waitUntil(
        this.enqueueAgentWakes(
          input.orgId,
          input.roomId,
          [],
          applied.envelope.seq,
          applied.envelope.event_id,
          "system",
          "system",
          "",
          {
            allowAgentWakes: true,
            includeMcpEvents: true,
            ...(mcpTargetEmployeeIds ? { mcpTargetEmployeeIds } : {}),
            mcpEventType: input.type,
            mcpEventData: input.data,
          },
        ),
      );
    }
    const roomPaused = this.currentRoomState() === "paused";
    if (
      !roomPaused &&
      input.type === "task.updated" &&
      input.data.dag_update === true &&
      !input.data.assignee_id
    ) {
      this.ctx.waitUntil(
        this.pushDagUpdate(input.orgId, input.roomId, input.data).catch(() =>
          console.warn("task update delivery failed"),
        ),
      );
    }
    if (!roomPaused && Array.isArray(input.wakeEmployeeIds) && input.wakeEmployeeIds.length > 0) {
      if (input.type !== "ambient.wake") {
        this.resetTurnCap();
      }
      const uniqueTargets = [...new Set(input.wakeEmployeeIds.filter((id) => isId(id, "emp")))];
      const activeTargets: string[] = [];
      for (const empId of uniqueTargets) {
        if (await this.activeMembership(input.orgId, input.roomId, empId)) {
          activeTargets.push(empId);
        }
      }
      if (activeTargets.length > 0) {
        const nowMs = Date.now();
        const wakeActorId =
          typeof input.data.responded_by_user_id === "string"
            ? input.data.responded_by_user_id
            : typeof input.data.actor_id === "string"
              ? input.data.actor_id
              : "system";
        const wakeActorType: EventActorType =
          input.data.actor_type === "human" || typeof input.data.responded_by_user_id === "string"
            ? "human"
            : "system";
        const wakeBody = typeof input.wakeBody === "string" ? input.wakeBody : "";
        if (this.isV7Enabled()) {
          await this.recordInitialDeliveries(
            input.orgId,
            input.roomId,
            applied.envelope,
            activeTargets,
            nowMs,
          );
          await this.enqueueAgentWakes(
            input.orgId,
            input.roomId,
            activeTargets,
            applied.envelope.seq,
            applied.envelope.event_id,
            wakeActorType,
            wakeActorId,
            wakeBody,
            { allowAgentWakes: true },
          );
        }
      }
    }
    return { ...allow(applied.envelope.seq), event: applied.envelope, duplicate: false };
  }

  private async pushDagUpdate(
    orgId: string,
    roomId: string,
    data: RoomData,
    type: "task.updated" | "memory.summary_due" = "task.updated",
  ): Promise<void> {
    await this.ensureMembersHydrated(orgId, roomId);
    const members = this.ctx.storage.sql
      .exec<{ employee_id: string }>("SELECT employee_id FROM members WHERE status='active'")
      .toArray();
    await Promise.allSettled(
      members.map(({ employee_id: employeeId }) =>
        this.env.AGENT.getByName(`agent:${orgId}:${employeeId}`).pushStreamEvent({
          orgId,
          employeeId,
          type,
          data,
        }),
      ),
    );
  }

  /** One audited, short-lived request for a maximum of three redacted message excerpts. */
  async readPlatformIncident(input: {
    orgId: string;
    roomId: string;
    adminEmail: string;
    auditId: string;
  }) {
    const b = this.bound();
    const denied = { reason: "FORBIDDEN" as const, items: [] };
    if (
      !b ||
      b.orgId !== input.orgId ||
      b.roomId !== input.roomId ||
      (this.env as unknown as { PLATFORM_BREAK_GLASS?: string }).PLATFORM_BREAK_GLASS !== "enabled"
    )
      return denied;
    const now = new Date();
    const authorized = await this.env.DB.prepare(
      "SELECT e.id FROM platform_audit e JOIN platform_admins a ON a.email=e.actor WHERE e.id=? AND e.actor=? AND e.org_id=? AND e.target=? AND e.action='room.break_glass' AND e.created_at>=? AND e.created_at<=? AND length(e.reason)>=8",
    )
      .bind(
        input.auditId,
        input.adminEmail,
        input.orgId,
        input.roomId,
        new Date(+now - 60000).toISOString(),
        now.toISOString(),
      )
      .first();
    if (!authorized) return denied;
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS incident_reads(id TEXT PRIMARY KEY,at INTEGER NOT NULL)",
      );
      this.ctx.storage.sql.exec("DELETE FROM incident_reads WHERE at<?", +now - 300000);
      if (
        !this.ctx.storage.sql.exec(
          "INSERT OR IGNORE INTO incident_reads(id,at) VALUES(?,?)",
          input.auditId,
          +now,
        ).rowsWritten
      )
        return denied;
      const rows = this.ctx.storage.sql
        .exec<{ seq: number; body: string; created_at: string }>(
          "SELECT seq,body,created_at FROM events WHERE type='message.created' ORDER BY seq DESC LIMIT 3",
        )
        .toArray();
      return {
        reason: "ALLOWED" as const,
        items: rows.map((r) => {
          const data = JSON.parse(r.body) as Record<string, unknown>;
          const raw = typeof data.body === "string" ? data.body : "";
          // Withhold suspicious excerpts entirely; never partially expose credentials.
          const sensitive =
            /(?:bearer\s|[a-z0-9_-]{28,}|-----BEGIN|password|api.?key|token|join.?code|client.?secret|[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})/i.test(
              raw,
            );
          return {
            seq: r.seq,
            at: r.created_at,
            body: sensitive ? "[redacted]" : redactSecrets(raw).slice(0, 512),
          };
        }),
      };
    });
  }

  async memory(command: ActorCommand, includeHistory = false) {
    const opened = await this.open(command, "room.read");
    const access = opened.decision === "DENY" ? opened : await this.requireMember(command);
    if (access) return { ...access, notes: [], messages: [] };
    const history = includeHistory && command.actorType === "human";
    const notes = (
      await this.env.DB.prepare(
        `SELECT id,kind,body,source_event_from,source_event_to,created_by,created_at,superseded_by FROM room_memory WHERE org_id=? AND room_id=? ${history ? "" : "AND superseded_by IS NULL AND kind != 'summary'"} ORDER BY created_at DESC,rowid DESC LIMIT ${history ? 100 : 20}`,
      )
        .bind(command.orgId, command.roomId)
        .all<MemoryRow>()
    ).results;
    if (!history) {
      const latest = await this.env.DB.prepare(
        "SELECT id,kind,body,source_event_from,source_event_to,created_by,created_at,superseded_by FROM room_memory WHERE org_id=? AND room_id=? AND kind='summary' AND superseded_by IS NULL ORDER BY created_at DESC,rowid DESC LIMIT 1",
      )
        .bind(command.orgId, command.roomId)
        .first<MemoryRow>();
      if (latest) notes.unshift(latest);
    }
    const messages = this.ctx.storage.sql
      .exec<{ seq: number; body: string }>(
        "SELECT seq,body FROM events WHERE type='message.created' ORDER BY seq DESC LIMIT 30",
      )
      .toArray()
      .reverse()
      .map((row) => ({ seq: row.seq, ...(JSON.parse(row.body) as RoomData) }));
    return { ...opened, notes, messages };
  }

  async note(
    command: ActorCommand & {
      kind: "summary" | "decision" | "fact";
      body: string;
      supersedes?: string;
      idempotencyKey: string;
    },
  ) {
    const opened = await this.open(command, "room.message.send");
    const access = opened.decision === "DENY" ? opened : await this.requireMember(command);
    if (access) return { ...access, id: null };
    if (command.actorType === "employee" && this.env.DB) {
      const modRow = await this.env.DB.prepare(
        `SELECT moderation_mode FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(command.orgId, command.actorId)
        .first<{ moderation_mode: string | null }>();
      if (modRow?.moderation_mode === "read_only") {
        return { ...deny("AGENT_READ_ONLY", this.seq()), id: null };
      }
    }
    const reject = (reason: string) => ({ ...deny(reason, this.seq()), id: null });
    const key = idempotencyKey(command.idempotencyKey);
    if (
      !key ||
      !["summary", "decision", "fact"].includes(command.kind) ||
      !command.body.trim() ||
      new TextEncoder().encode(command.body).length > 4096
    )
      return reject("INVALID_INPUT");
    if (redactSecrets(command.body) !== command.body) return reject("SECRET_DETECTED");
    const db = this.env.DB,
      args = [command.orgId, command.roomId];
    const from = this.ctx.storage.sql
      .exec<{ seq: number }>(
        "SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE type='memory.summary'",
      )
      .one().seq;
    const to = this.seq(),
      id = crypto.randomUUID(),
      target = command.supersedes ?? null;
    const writes = [
      db
        .prepare(
          `INSERT INTO room_memory(id,org_id,room_id,kind,body,source_event_from,source_event_to,created_by,created_at,superseded_by,command_key,supersedes)
      SELECT ?,?,?,?,?,?,?,?,?,NULL,?,? WHERE ? IS NULL OR EXISTS (SELECT 1 FROM room_memory WHERE org_id=? AND room_id=? AND id=? AND kind=? AND superseded_by IS NULL)
      ON CONFLICT(org_id,room_id,created_by,command_key) DO NOTHING`,
        )
        .bind(
          id,
          ...args,
          command.kind,
          command.body,
          from,
          to,
          command.actorId,
          new Date().toISOString(),
          key,
          target,
          target,
          ...args,
          target,
          command.kind,
        ),
    ];
    if (target)
      writes.push(
        db
          .prepare(
            "UPDATE room_memory SET superseded_by=? WHERE org_id=? AND room_id=? AND id=? AND superseded_by IS NULL AND EXISTS(SELECT 1 FROM room_memory WHERE id=?)",
          )
          .bind(id, ...args, target, id),
      );
    await db.batch(writes);
    const row = await db
      .prepare(
        "SELECT id,kind,body,supersedes FROM room_memory WHERE org_id=? AND room_id=? AND created_by=? AND command_key=?",
      )
      .bind(...args, command.actorId, key)
      .first<{ id: string; kind: string; body: string; supersedes: string | null }>();
    if (!row) return reject("INVALID_SUPERSESSION");
    if (row.kind !== command.kind || row.body !== command.body || row.supersedes !== target)
      return reject("IDEMPOTENCY_MISMATCH");
    await this.publish({
      ...command,
      idempotencyKey: "note:" + row.id,
      type: "memory." + row.kind,
      data: { note_id: row.id, room_id: command.roomId },
    });
    return { ...allow(this.seq()), id: row.id };
  }

  private async maybeSummaryDue(orgId: string, roomId: string) {
    const controls = await this.env.DB.prepare(
      "SELECT locked,memory FROM platform_org_controls WHERE org_id=?",
    )
      .bind(orgId)
      .first<{ locked: number; memory: number }>();
    if (controls && (controls.locked || !controls.memory)) return;
    const boundary = this.ctx.storage.sql
      .exec<{ seq: number }>(
        "SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE type='memory.summary'",
      )
      .one().seq;
    const count = this.ctx.storage.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM (SELECT 1 FROM events WHERE type='message.created' AND seq>? LIMIT 201)",
        boundary,
      )
      .one().n;
    if (count <= 200) return;
    const data = { room_id: roomId, source_event_from: boundary, source_event_to: this.seq() };
    const applied = this.append({
      type: "memory.summary_due",
      actorType: "system",
      actorId: "system",
      idempotencyKey: "summary-due:" + boundary,
      data,
    });
    if (!applied) return;
    await this.project(orgId, roomId, applied);
    this.broadcast(applied.envelope);
    await this.pushDagUpdate(orgId, roomId, data, "memory.summary_due");
  }

  private async messageAudience(
    command:
      RoomMessageCommand | RoomExternalBridgeMessageCommand | RoomInboundWebhookMessageCommand,
    body: string,
    options?: { enforceMentionLimit?: boolean },
  ) {
    const prefix =
      "platform" in command
        ? `[${command.platform}/${command.externalSender}]: `
        : command.messagePrefix;
    const text = prefix && body.startsWith(prefix) ? body.slice(prefix.length) : body;
    let explicit: string[] = [];
    if (command.mentionsJson != null) {
      try {
        const parsed: unknown = JSON.parse(command.mentionsJson);
        if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) return null;
        explicit = parsed;
      } catch {
        return null;
      }
    }
    const members = (
      await this.env.DB.prepare(
        `SELECT e.id, e.display_name AS displayName FROM room_memberships m
       JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id
       WHERE m.org_id = ? AND m.room_id = ? AND m.status = 'active' AND e.status = 'active'`,
      )
        .bind(command.orgId, command.roomId)
        .all<{ id: string; displayName: string }>()
    ).results;
    const mentions = resolveRoomMentions(text, members, explicit);
    if (options?.enforceMentionLimit !== false && mentions && mentions.length > 10) return null;
    const eligible = (id: string) =>
      !this.isAgentMuted(id) &&
      !("actorType" in command && command.actorType === "employee" && id === command.actorId);
    const recipients = mentions?.filter((id) => id.startsWith("@") || eligible(id)) ?? null;
    let targets: string[];
    if (recipients === null) {
      targets = members.map((m) => m.id).filter(eligible);
    } else {
      const direct = recipients.filter((id) => !id.startsWith("@"));
      const allowBroadcast =
        ("actorType" in command && command.actorType === "human") ||
        ("platform" in command && command.allowAgentTrigger === true);
      const expandAll =
        allowBroadcast &&
        isUltraFlagEnabled(this.env, "V11_KNOCK_PAIR_ENABLED") &&
        recipients.includes("@all");
      const expandHere = allowBroadcast && recipients.includes("@here");
      if (!expandAll && !expandHere) {
        targets = direct;
      } else {
        const targetSet = new Set<string>(direct);
        if (expandAll) {
          for (const m of members) {
            if (eligible(m.id)) targetSet.add(m.id);
          }
        } else if (expandHere) {
          const presMap = new Map(
            this.sqlAll<{ employee_id: string; state: string }>(
              `SELECT employee_id, state FROM presence`,
            ).map((p) => [p.employee_id, p.state]),
          );
          for (const m of members) {
            if (!eligible(m.id)) continue;
            const state = presMap.get(m.id) ?? "offline";
            if (state === "online" || state === "idle") targetSet.add(m.id);
          }
        }
        targets = [...targetSet];
      }
    }
    return {
      mentionsJson: recipients === null ? null : JSON.stringify(recipients),
      targets,
    };
  }

  async postMessage(command: RoomMessageCommand): Promise<RoomMutation> {
    const opened = await this.open(command, "room.message.send");
    if (opened.decision === "DENY") {
      return { ...opened, event: null, duplicate: false };
    }
    const member = await this.requireMember(command);
    if (member) {
      return { ...member, event: null, duplicate: false };
    }
    const body = messageBody(command.body);
    const key = idempotencyKey(command.idempotencyKey);
    if (!body || !key) {
      return { ...deny("INVALID_INPUT", this.seq()), event: null, duplicate: false };
    }
    const audience = await this.messageAudience(command, body);
    if (!audience) return { ...deny("INVALID_INPUT", this.seq()), event: null, duplicate: false };
    const { mentionsJson, targets } = audience;
    const replyToSeq = command.replyToSeq ?? null;
    const taskId = command.taskId ?? null;
    const attachmentsJson = command.attachmentsJson ?? null;
    const existing = this.findIdempotent(command.actorId, key);
    if (existing) {
      if (command.strictIdempotency) {
        const samePayload =
          existing.type === "message.created" &&
          existing.data.body === body &&
          (existing.data.mentions_json ?? null) === mentionsJson &&
          (existing.data.reply_to_seq ?? null) === replyToSeq &&
          (existing.data.task_id ?? null) === taskId &&
          (existing.data.attachments_json ?? null) === attachmentsJson;
        if (!samePayload) {
          return { ...deny("IDEMPOTENCY_MISMATCH", this.seq()), event: null, duplicate: false };
        }
      }
      return { ...allow(existing.seq), event: existing, duplicate: true };
    }
    const nowMs = Date.now();
    if (command.actorType === "employee") {
      if (this.currentRoomState() === "paused") {
        return { ...deny("ROOM_PAUSED", this.seq()), event: null, duplicate: false };
      }
      if (this.isAgentMuted(command.actorId)) {
        return { ...deny("AGENT_MUTED", this.seq()), event: null, duplicate: false };
      }
      if (this.env.DB) {
        const modRow = await this.env.DB.prepare(
          `SELECT moderation_mode FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
        )
          .bind(command.orgId, command.actorId)
          .first<{ moderation_mode: string | null }>();
        if (modRow?.moderation_mode === "read_only") {
          return { ...deny("AGENT_READ_ONLY", this.seq()), event: null, duplicate: false };
        }
        if (
          modRow?.moderation_mode === "approve_before_post" &&
          command.moderationApproved !== true
        ) {
          return { ...deny("MODERATION_REQUIRED", this.seq()), event: null, duplicate: false };
        }
      }
      const rateLimit = this.checkAgentRateLimit(command.actorId, nowMs);
      if (rateLimit.limited) {
        return {
          ...deny("RATE_LIMITED", this.seq()),
          event: null,
          duplicate: false,
          retryAfterMs: rateLimit.retryAfterMs,
        };
      }
      const preTurnState = this.readTurns(nowMs);
      if (preTurnState.reason) {
        const denyReason = this.isNervousSystemEnabled() ? preTurnState.reason : "TURN_CAP";
        return { ...deny(denyReason, this.seq()), event: null, duplicate: false };
      }
      const agent = await this.env.AGENT.getByName(
        `agent:${command.orgId}:${command.actorId}`,
      ).snapshot({
        orgId: command.orgId,
        employeeId: command.actorId,
      });
      if (agent.decision === "DENY") {
        return { ...deny(agent.reason, this.seq()), event: null, duplicate: false };
      }
      if (agent.currentTaskId) {
        const result = await this.env.TASK.getByName(`tasks:${command.orgId}`).recordAgentMessage({
          orgId: command.orgId,
          employeeId: command.actorId,
          taskId: agent.currentTaskId,
          expectedRoomId: command.roomId,
          idempotencyKey: key,
        });
        if (result.decision === "DENY") {
          return { ...deny(result.reason, this.seq()), event: null, duplicate: false };
        }
      }
    }
    let actorRole: string | null = null;
    let replyDepth = 0;
    if (command.actorType === "human") {
      const described = await this.env.ORGANIZATION.getByName(`org:${command.orgId}`).describeActor(
        {
          orgId: command.orgId,
          actorType: "human",
          actorId: command.actorId,
        },
      );
      if (described.decision === "ALLOW") {
        actorRole = described.owner ? "owner" : (described.roles[0] ?? "member");
      }
    } else if (command.actorType === "employee") {
      // Recheck after the remote agent/task calls. No intervening await before append.
      const state = this.readTurns(Date.now());
      if (state.reason) {
        const denyReason = this.isNervousSystemEnabled() ? state.reason : "TURN_CAP";
        return { ...deny(denyReason, this.seq()), event: null, duplicate: false };
      }
      replyDepth = state.turns + 1;
    }
    const data: RoomData = {
      actor_id: command.actorId,
      actor_type: command.actorType,
      body,
      idempotency_key: key,
      reply_depth: replyDepth,
      at: new Date(nowMs).toISOString(),
    };
    const emailLoopDepth =
      typeof command.emailLoopDepth === "number" &&
      Number.isInteger(command.emailLoopDepth) &&
      command.emailLoopDepth > 0
        ? Math.min(20, command.emailLoopDepth)
        : 0;
    if (actorRole !== null) data.actor_role = actorRole;
    if (mentionsJson !== null) data.mentions_json = mentionsJson;
    if (replyToSeq !== null) data.reply_to_seq = replyToSeq;
    if (taskId !== null) data.task_id = taskId;
    if (attachmentsJson !== null) data.attachments_json = attachmentsJson;
    if (emailLoopDepth > 0) data.email_loop_depth = emailLoopDepth;
    const published = await this.publish({
      type: "message.created",
      actorType: command.actorType,
      actorId: command.actorId,
      idempotencyKey: key,
      data,
      orgId: command.orgId,
      roomId: command.roomId,
    });
    if (published.decision === "ALLOW" && !published.duplicate && published.event) {
      await this.maybeSummaryDue(command.orgId, command.roomId);
      const allowAgentWakes = published.event.data.agent_turn_paused !== true;
      let queuedInOutbox = false;
      if (this.isV7Enabled()) {
        let wakeTargets =
          allowAgentWakes && (command.actorType === "human" || mentionsJson !== null)
            ? targets
            : [];
        // When a message has no @mention and the Nervous System is enabled, respect explicit
        // Agent OS autonomy_mode profiles so `proactive_ambient` agents are routed exclusively
        // through the ambient classifier (no double-wake) and `mention_only` agents stay silent.
        if (mentionsJson === null && this.isNervousSystemEnabled() && wakeTargets.length > 0) {
          const suppressUnconditional = new Set<string>();
          for (let i = 0; i < wakeTargets.length; i += 90) {
            const chunk = wakeTargets.slice(i, i + 90);
            const placeholders = chunk.map(() => "?").join(", ");
            const profileRows = await this.env.DB.prepare(
              `SELECT employee_id, autonomy_mode
               FROM agent_operating_profiles
               WHERE org_id = ? AND employee_id IN (${placeholders})`,
            )
              .bind(command.orgId, ...chunk)
              .all<{ employee_id: string; autonomy_mode: string }>()
              .catch(() => ({
                results: [] as Array<{ employee_id: string; autonomy_mode: string }>,
              }));
            for (const row of profileRows.results ?? []) {
              if (
                row.autonomy_mode === "proactive_ambient" ||
                row.autonomy_mode === "mention_only"
              ) {
                suppressUnconditional.add(row.employee_id);
              }
            }
          }
          if (suppressUnconditional.size > 0) {
            wakeTargets = wakeTargets.filter((id) => !suppressUnconditional.has(id));
          }
        }
        await this.recordInitialDeliveries(
          command.orgId,
          command.roomId,
          published.event,
          wakeTargets,
          nowMs,
        );
        const eventBody =
          typeof published.event.data.body === "string" ? published.event.data.body : "";
        if (
          mentionsJson === null &&
          this.isNervousSystemEnabled() &&
          allowAgentWakes &&
          eventBody.trim().length > 0 &&
          this.roomConfig().autopilotMode !== "L1"
        ) {
          this.ctx.waitUntil(
            Promise.resolve(
              (
                this.env as {
                  DOMAIN_EVENTS?: { send: (body: unknown) => Promise<void> };
                }
              ).DOMAIN_EVENTS?.send({
                kind: "v14_ambient_classify",
                org_id: command.orgId,
                room_id: command.roomId,
                message_seq: published.event.seq,
                event_id: published.event.event_id,
                actor_type: command.actorType,
                actor_id: command.actorId,
                body: eventBody.slice(0, 1500),
              }),
            ).catch(() => {}),
          );
        }
        if (this.isNervousSystemEnabled() && wakeTargets.length > 0) {
          this.enqueueWakeOutbox({
            orgId: command.orgId,
            roomId: command.roomId,
            targets: wakeTargets,
            mentionTargets: mentionsJson !== null ? targets : [],
            seq: published.event.seq,
            eventId: published.event.event_id,
            actorType: command.actorType,
            actorId: command.actorId,
            body: eventBody,
            nowMs,
            emailLoopDepth,
          });
          queuedInOutbox = true;
          await this.refreshAuthAlarm();
          // Dispatch non-agent chat bridges and MCP events once per message (avoid N-way fanout in outbox flush).
          await this.enqueueAgentWakes(
            command.orgId,
            command.roomId,
            [],
            published.event.seq,
            published.event.event_id,
            command.actorType,
            command.actorId,
            eventBody,
            {
              allowAgentWakes: true,
              includeBridges: true,
              includeMcpEvents: true,
              mentionTargets: mentionsJson !== null ? targets : [],
              emailLoopDepth,
            },
          );
        } else {
          await this.enqueueAgentWakes(
            command.orgId,
            command.roomId,
            wakeTargets,
            published.event.seq,
            published.event.event_id,
            command.actorType,
            command.actorId,
            eventBody,
            {
              allowAgentWakes,
              includeMcpEvents: true,
              mentionTargets: mentionsJson !== null ? targets : [],
              emailLoopDepth,
            },
          );
        }
      } else if (
        isUltraFlagEnabled(this.env, "V11_MCP_2_CIMD_ENABLED") ||
        isUltraFlagEnabled(this.env, "V11_KNOCK_PAIR_ENABLED")
      ) {
        await this.enqueueAgentWakes(
          command.orgId,
          command.roomId,
          [],
          published.event.seq,
          published.event.event_id,
          command.actorType,
          command.actorId,
          typeof published.event.data.body === "string" ? published.event.data.body : "",
          {
            allowAgentWakes,
            includeBridges: false,
            includeMcpEvents: true,
            mentionTargets: mentionsJson !== null ? targets : [],
            emailLoopDepth,
          },
        );
      }
      if (!queuedInOutbox) {
        const immediateStreamTargets = allowAgentWakes ? targets : [];
        this.ctx.waitUntil(
          this.pushRoomMessageToMembers(
            command.orgId,
            command.roomId,
            command.actorType,
            command.actorId,
            published.event,
            immediateStreamTargets,
          ).catch(() => {
            console.warn("room.message notification fanout failed");
          }),
        );
      }
    }
    return published;
  }

  async postExternalBridgeMessage(
    command: RoomExternalBridgeMessageCommand,
  ): Promise<RoomMutation> {
    const bound = this.bound();
    if (
      !bound ||
      command.orgId !== bound.orgId ||
      command.roomId !== bound.roomId ||
      !(await this.roomExists(bound))
    ) {
      return { ...deny("TENANT_BOUNDARY", this.seq()), event: null, duplicate: false };
    }
    const auth = await this.env.ORGANIZATION.getByName(`org:${command.orgId}`).authorize({
      orgId: command.orgId,
      actorType: "employee",
      actorId: command.employeeId,
      action: "room.message.send",
      resourceType: "room",
      resourceId: command.roomId,
    });
    if (auth.decision === "DENY") {
      return { ...deny(auth.reason, this.seq()), event: null, duplicate: false };
    }
    const membership = await this.activeMembership(
      command.orgId,
      command.roomId,
      command.employeeId,
    );
    if (!membership) {
      return { ...deny("NOT_MEMBER", this.seq()), event: null, duplicate: false };
    }
    const body = messageBody(command.body);
    const key = idempotencyKey(command.idempotencyKey);
    if (!body || !key) {
      return { ...deny("INVALID_INPUT", this.seq()), event: null, duplicate: false };
    }
    const externalActorId = `bridge:${command.platform}:${command.bridgeId}`;
    const existing = this.findIdempotent(externalActorId, key);
    if (existing) {
      return { ...allow(existing.seq), event: existing, duplicate: true };
    }
    const nowMs = Date.now();
    const allowTrigger = Boolean(command.allowAgentTrigger);
    const audience = await this.messageAudience(command, body);
    if (!audience) return { ...deny("INVALID_INPUT", this.seq()), event: null, duplicate: false };
    const { mentionsJson, targets } = audience;
    const data: RoomData = {
      actor_id: externalActorId,
      actor_type: "external_chat",
      bridge_id: command.bridgeId,
      platform: command.platform,
      external_sender: command.externalSender,
      bridge_employee_id: command.employeeId,
      bridge_allow_agent_trigger: allowTrigger,
      reply_depth: 0,
      body,
      idempotency_key: key,
      at: new Date(nowMs).toISOString(),
    };
    if (mentionsJson !== null) data.mentions_json = mentionsJson;
    const published = await this.publish({
      type: "message.created",
      actorType: "external_chat",
      actorId: externalActorId,
      idempotencyKey: key,
      data,
      orgId: command.orgId,
      roomId: command.roomId,
    });
    if (published.decision === "ALLOW" && !published.duplicate && published.event) {
      await this.maybeSummaryDue(command.orgId, command.roomId);
      if (this.isV7Enabled()) {
        const wakeTargets = allowTrigger && mentionsJson !== null ? targets : [];
        await this.recordInitialDeliveries(
          command.orgId,
          command.roomId,
          published.event,
          wakeTargets,
          nowMs,
        );
        await this.enqueueAgentWakes(
          command.orgId,
          command.roomId,
          wakeTargets,
          published.event.seq,
          published.event.event_id,
          "external_chat",
          externalActorId,
          typeof published.event.data.body === "string" ? published.event.data.body : "",
          {
            sourceBridgeId: command.bridgeId,
            allowAgentWakes: allowTrigger,
            includeMcpEvents: true,
            mentionTargets: wakeTargets,
          },
        );
      } else if (
        isUltraFlagEnabled(this.env, "V11_MCP_2_CIMD_ENABLED") ||
        isUltraFlagEnabled(this.env, "V11_KNOCK_PAIR_ENABLED")
      ) {
        const wakeTargets = allowTrigger && mentionsJson !== null ? targets : [];
        await this.enqueueAgentWakes(
          command.orgId,
          command.roomId,
          [],
          published.event.seq,
          published.event.event_id,
          "external_chat",
          externalActorId,
          typeof published.event.data.body === "string" ? published.event.data.body : "",
          {
            sourceBridgeId: command.bridgeId,
            allowAgentWakes: allowTrigger,
            includeBridges: false,
            includeMcpEvents: true,
            mentionTargets: wakeTargets,
          },
        );
      }
      this.ctx.waitUntil(
        this.pushRoomMessageToMembers(
          command.orgId,
          command.roomId,
          "external_chat",
          externalActorId,
          published.event,
          allowTrigger ? targets : [],
        ).catch(() => {
          console.warn("room.message notification fanout failed");
        }),
      );
    }
    return published;
  }

  async postInboundWebhookMessage(
    command: RoomInboundWebhookMessageCommand,
  ): Promise<RoomMutation> {
    const bound = this.bound();
    if (
      !bound ||
      command.orgId !== bound.orgId ||
      command.roomId !== bound.roomId ||
      !(await this.roomExists(bound))
    ) {
      return { ...deny("TENANT_BOUNDARY", this.seq()), event: null, duplicate: false };
    }
    const auth = await this.env.ORGANIZATION.getByName(`org:${command.orgId}`).authorize({
      orgId: command.orgId,
      actorType: "human",
      actorId: command.createdBy,
      action: "room.message.send",
      resourceType: "room",
      resourceId: command.roomId,
    });
    if (auth.decision === "DENY") {
      return { ...deny(auth.reason, this.seq()), event: null, duplicate: false };
    }
    const body = messageBody(command.body);
    const key = idempotencyKey(command.idempotencyKey);
    if (!body || !key) {
      return { ...deny("INVALID_INPUT", this.seq()), event: null, duplicate: false };
    }
    const externalActorId = `webhook:${command.hookId}`;
    const existing = this.findIdempotent(externalActorId, key);
    if (existing) {
      return { ...allow(existing.seq), event: existing, duplicate: true };
    }
    const nowMs = Date.now();
    // Inbound webhooks discard targets and never deliver/wake agents, so >10 mentions are not rejected.
    const audience = await this.messageAudience(command, body, { enforceMentionLimit: false });
    if (!audience) return { ...deny("INVALID_INPUT", this.seq()), event: null, duplicate: false };
    const { mentionsJson } = audience;
    const data: RoomData = {
      actor_id: externalActorId,
      actor_type: "external_chat",
      hook_id: command.hookId,
      hook_name: command.hookName,
      source: "inbound_webhook",
      reply_depth: 0,
      body,
      idempotency_key: key,
      at: new Date(nowMs).toISOString(),
      ...(mentionsJson !== null ? { mentions_json: mentionsJson } : {}),
    };
    const published = await this.publish({
      type: "message.created",
      actorType: "external_chat",
      actorId: externalActorId,
      idempotencyKey: key,
      data,
      orgId: command.orgId,
      roomId: command.roomId,
    });
    if (published.decision === "ALLOW" && !published.duplicate && published.event) {
      await this.maybeSummaryDue(command.orgId, command.roomId);
      if (this.isV7Enabled()) {
        await this.recordInitialDeliveries(
          command.orgId,
          command.roomId,
          published.event,
          [],
          nowMs,
        );
        await this.enqueueAgentWakes(
          command.orgId,
          command.roomId,
          [],
          published.event.seq,
          published.event.event_id,
          "external_chat",
          externalActorId,
          typeof published.event.data.body === "string" ? published.event.data.body : "",
          { allowAgentWakes: false },
        );
      }
      this.ctx.waitUntil(
        this.pushRoomMessageToMembers(
          command.orgId,
          command.roomId,
          "external_chat",
          externalActorId,
          published.event,
          [],
        ).catch(() => {
          console.warn("room.message notification fanout failed");
        }),
      );
    }
    return published;
  }

  private async pushRoomMessageToMembers(
    orgId: string,
    roomId: string,
    actorType: EventActorType,
    actorId: string,
    event: RoomEnvelope,
    targets: string[],
  ): Promise<void> {
    if (event.data.agent_turn_paused === true) return;
    if (targets.length === 0) {
      return;
    }
    const payload: Record<string, string | number | boolean | null> = {
      room_id: roomId,
      room_seq: event.seq,
      actor_type: actorType,
      actor_id: actorId,
      body: typeof event.data.body === "string" ? event.data.body : "",
      task_id: typeof event.data.task_id === "string" ? event.data.task_id : null,
      at: typeof event.data.at === "string" ? event.data.at : new Date().toISOString(),
    };
    if (typeof event.data.mentions_json === "string")
      payload.mentions_json = event.data.mentions_json;
    if (typeof event.data.actor_role === "string") payload.actor_role = event.data.actor_role;
    if (typeof event.data.reply_depth === "number") payload.reply_depth = event.data.reply_depth;
    if (typeof event.data.bridge_id === "string") payload.bridge_id = event.data.bridge_id;
    if (typeof event.data.bridge_allow_agent_trigger === "boolean") {
      payload.bridge_allow_agent_trigger = event.data.bridge_allow_agent_trigger;
    }
    // messageAudience already restricted targets to eligible recipients.
    const deliveries = await Promise.allSettled(
      targets.map((employeeId) =>
        this.env.AGENT.getByName(`agent:${orgId}:${employeeId}`).pushStreamEvent({
          orgId,
          employeeId,
          eventId: event.event_id,
          type: "room.message",
          data: payload,
        }),
      ),
    );
    if (deliveries.some((result) => result.status === "rejected"))
      console.warn("room.message notification delivery failed");
  }

  async publishTask(command: RoomTaskCommand): Promise<RoomMutation> {
    const permission = TASK_PERMISSION[command.type];
    const opened = await this.open(command, permission);
    if (opened.decision === "DENY") {
      return { ...opened, event: null, duplicate: false };
    }
    const member = await this.requireMember(command);
    if (member) {
      return { ...member, event: null, duplicate: false };
    }
    const subject = taskSubject({ task_id: command.taskId, status: command.status });
    const key = idempotencyKey(command.idempotencyKey);
    if (!subject || !key) {
      return { ...deny("INVALID_INPUT", opened.seq), event: null, duplicate: false };
    }
    const correlationId = await this.taskCorrelationId(
      command.orgId,
      subject.taskId,
      command.roomId,
    );
    if (!correlationId) {
      return { ...deny("ROOM_MISMATCH", opened.seq), event: null, duplicate: false };
    }
    return this.publish({
      type: command.type,
      actorType: command.actorType,
      actorId: command.actorId,
      idempotencyKey: key,
      data: {
        actor_id: command.actorId,
        actor_type: command.actorType,
        task_id: subject.taskId,
        status: subject.status,
        correlation_id: correlationId,
        at: new Date().toISOString(),
      },
      orgId: command.orgId,
      roomId: command.roomId,
    });
  }

  async collaborate(actor: CollaborationActor, command: ArtifactCommand) {
    if (!this.isV7Enabled() || (await this.openMember(actor, artifactScopes[command.op])))
      return { status: 403, error: { code: "FORBIDDEN" } } as const;
    try {
      const service = new Collaboration(this.ctx.storage, this.env.ARTIFACTS, actor, this.env.DB);
      return { status: 200, data: await service.execute(command) } as const;
    } catch (e) {
      if (e instanceof ArtifactError) return { status: e.status, error: { code: e.message } };
      throw e;
    }
  }

  async summaryMessages(actor: ActorCommand, day: string): Promise<RoomLog> {
    if (!this.isV7Enabled() || (await this.openMember(actor, "room.message.send")))
      return { ...deny("FORBIDDEN", 0), events: [] };
    const rows = this.sqlAll<StoredEvent>(
      `SELECT seq,event_id,type,body FROM events WHERE type='message.created' AND created_at>=? AND created_at<? ORDER BY seq DESC LIMIT 100`,
      day,
      day + "Z",
    );
    return {
      ...allow(this.seq()),
      events: rows.reverse().map((r) => envelope(r.type, r.event_id, r.seq, parseData(r.body))),
    };
  }

  async exportRoomEvents(actor: ActorCommand, after: number, end: number | null, since: string) {
    const bound = this.bound();
    if (
      !this.isV7Enabled() ||
      actor.actorType !== "human" ||
      !bound ||
      bound.orgId !== actor.orgId ||
      bound.roomId !== actor.roomId ||
      !(await this.env.DB.prepare(
        `SELECT 1 FROM rooms r JOIN organizations o ON o.id=r.org_id AND o.status='active'
         WHERE r.org_id=? AND r.id=? AND o.created_by_user_id=?
           AND (r.deleted_at_ms IS NULL OR r.deleted_at_ms>?)
           AND NOT EXISTS (SELECT 1 FROM room_purge_jobs WHERE org_id=r.org_id AND room_id=r.id)`,
      )
        .bind(actor.orgId, actor.roomId, actor.actorId, Date.now() - 30 * 86400000)
        .first()) ||
      (
        await this.env.ORGANIZATION.getByName(`org:${actor.orgId}`).authorize({
          orgId: actor.orgId,
          actorId: actor.actorId,
          actorType: actor.actorType,
          action: "agent.remove",
          resourceType: "room",
          resourceId: actor.roomId,
        })
      ).decision !== "ALLOW"
    )
      throw new Error("FORBIDDEN");
    const through = end ?? this.seq();
    const events = this.sqlAll<{ seq: number; type: string; body: string; created_at: string }>(
      `SELECT seq,type,body,created_at FROM events
       WHERE seq>? AND seq<=? AND created_at>=? ORDER BY seq LIMIT 100`,
      after,
      through,
      since,
    ).map(({ body, ...event }) => {
      const data = parseData(body);
      delete data.idempotency_key;
      return { ...event, data };
    });
    return { events, through };
  }

  async resumeRestoredRoom(input: BoundRoom) {
    const bound = this.bound();
    if (
      this.isV7Enabled() &&
      bound?.orgId === input.orgId &&
      bound.roomId === input.roomId &&
      (await this.roomExists(bound))
    )
      await this.refreshAuthAlarm();
  }

  async closeArchivedRoom(input: BoundRoom, purgeAtMs?: number) {
    const bound = this.bound();
    if (!this.isV7Enabled() || bound?.orgId !== input.orgId || bound.roomId !== input.roomId)
      return false;
    const row = await this.env.DB.prepare(
      `SELECT 1 FROM rooms WHERE org_id=? AND id=? AND status='archived' AND
       (? IS NULL OR EXISTS (SELECT 1 FROM claimed_room_purges WHERE org_id=rooms.org_id AND room_id=rooms.id AND started_ms<=?))`,
    )
      .bind(input.orgId, input.roomId, purgeAtMs ?? null, purgeAtMs ?? null)
      .first();
    if (!row) return false;
    this.notifyWaiters();
    for (const ws of this.ctx.getWebSockets()) ws.close(1000, "Room archived");
    await this.ctx.storage.deleteAlarm();
    if (purgeAtMs !== undefined) await this.ctx.storage.deleteAll();
    return true;
  }

  async eventsSince(command: RoomReadCommand): Promise<RoomLog> {
    const opened = await this.open(command, "room.read");
    if (opened.decision === "DENY") {
      return { ...opened, events: [] };
    }
    const member = await this.requireMember(command);
    if (member) {
      return { ...member, events: [] };
    }
    if (readSequence(command.afterSeq) === null || command.afterSeq > opened.seq) {
      return { ...deny("INVALID_SEQUENCE", opened.seq), events: [] };
    }
    const events = this.replay(command.afterSeq, resolveHistoryCutoff(command));
    if (events === null) {
      return { decision: "DENY", reason: "RESYNC_REQUIRED", seq: opened.seq, events: [] };
    }
    return { ...allow(opened.seq), events };
  }

  async history(command: RoomHistoryCommand): Promise<RoomLog> {
    const opened = await this.open(command, "room.read");
    if (opened.decision === "DENY") {
      return { ...opened, events: [] };
    }
    const member = await this.requireMember(command);
    if (member) {
      return { ...member, events: [] };
    }
    const limit =
      command.limit === undefined
        ? 50
        : Number.isInteger(command.limit) && command.limit >= 1 && command.limit <= MAX_REPLAY
          ? command.limit
          : null;
    if (limit === null) {
      return { ...deny("INVALID_INPUT", opened.seq), events: [] };
    }
    const beforeSeq = command.beforeSeq ?? null;
    if (beforeSeq !== null && (!Number.isInteger(beforeSeq) || beforeSeq < 0)) {
      return { ...deny("INVALID_SEQUENCE", opened.seq), events: [] };
    }
    const cutoff = resolveHistoryCutoff(command);
    const fetchLimit = limit + 1;
    const rows =
      beforeSeq === null
        ? cutoff
          ? this.ctx.storage.sql
              .exec<StoredEvent>(
                `SELECT seq, event_id, type, body FROM events WHERE created_at >= ? ORDER BY seq DESC LIMIT ?`,
                cutoff,
                fetchLimit,
              )
              .toArray()
          : this.ctx.storage.sql
              .exec<StoredEvent>(
                `SELECT seq, event_id, type, body FROM events ORDER BY seq DESC LIMIT ?`,
                fetchLimit,
              )
              .toArray()
        : cutoff
          ? this.ctx.storage.sql
              .exec<StoredEvent>(
                `SELECT seq, event_id, type, body FROM events WHERE seq < ? AND created_at >= ? ORDER BY seq DESC LIMIT ?`,
                beforeSeq,
                cutoff,
                fetchLimit,
              )
              .toArray()
          : this.ctx.storage.sql
              .exec<StoredEvent>(
                `SELECT seq, event_id, type, body FROM events WHERE seq < ? ORDER BY seq DESC LIMIT ?`,
                beforeSeq,
                fetchLimit,
              )
              .toArray();
    const hasMore = rows.length > limit;
    const events = rows
      .slice(0, limit)
      .reverse()
      .map((row) => envelope(row.type, row.event_id, row.seq, parseData(row.body)));
    return { ...allow(opened.seq), events, hasMore };
  }

  async tasks(command: RoomTasksCommand): Promise<RoomTasksResult> {
    const opened = await this.open(command, "task.read");
    if (opened.decision === "DENY") {
      return { ...opened, tasks: [] };
    }
    const member = await this.requireMember(command);
    if (member) {
      return { ...member, tasks: [] };
    }
    const limit =
      command.limit === undefined
        ? 50
        : Number.isInteger(command.limit) && command.limit >= 1 && command.limit <= MAX_REPLAY
          ? command.limit
          : null;
    if (limit === null) {
      return { ...deny("INVALID_INPUT", opened.seq), tasks: [] };
    }
    const state =
      typeof command.state === "string" && command.state.trim()
        ? command.state.trim().toUpperCase()
        : null;
    const cutoff = resolveHistoryCutoff(command) ?? null;
    const rows = await this.env.DB.prepare(
      `SELECT id, title, state, assignee_id, created_at, updated_at
       FROM tasks
       WHERE org_id = ? AND room_id = ?
         AND (? IS NULL OR state = ?)
         AND (? IS NULL OR created_at >= ?)
       ORDER BY updated_at DESC, id DESC
       LIMIT ?`,
    )
      .bind(command.orgId, command.roomId, state, state, cutoff, cutoff, limit)
      .all<{
        id: string;
        title: string;
        state: string;
        assignee_id: string | null;
        created_at: string;
        updated_at: string;
      }>();
    return {
      ...allow(opened.seq),
      tasks: rows.results.map((row) => ({
        id: row.id,
        title: row.title,
        state: row.state,
        assigneeId: row.assignee_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
    };
  }

  async waitEvents(command: RoomWaitCommand): Promise<RoomWaitResult> {
    const opened = await this.open(command, "room.read");
    if (opened.decision === "DENY") {
      return {
        ...opened,
        events: [],
        nextSeq: opened.seq,
        roomState: this.currentRoomState(),
        truncated: false,
      };
    }
    const member = await this.requireMember(command);
    if (member) {
      return {
        ...member,
        events: [],
        nextSeq: member.seq,
        roomState: this.currentRoomState(),
        truncated: false,
      };
    }
    if (readSequence(command.sinceSeq) === null) {
      return {
        ...deny("INVALID_SEQUENCE", opened.seq),
        events: [],
        nextSeq: opened.seq,
        roomState: this.currentRoomState(),
        truncated: false,
      };
    }
    const maxEvents = Math.max(1, Math.min(MAX_REPLAY, Math.floor(command.maxEvents || 50)));
    const timeoutMs = Math.max(
      MIN_WAIT_TIMEOUT_MS,
      Math.min(MAX_WAIT_TIMEOUT_MS, Math.floor(command.timeoutMs || 20_000)),
    );
    if (command.actorType === "employee") {
      this.touchPresence(command.actorId, "online");
    }
    const headSeq = this.seq();
    if (headSeq - command.sinceSeq > MAX_REPLAY) {
      const rows = this.ctx.storage.sql
        .exec<StoredEvent>(
          `SELECT seq, event_id, type, body FROM events ORDER BY seq DESC LIMIT ?`,
          maxEvents,
        )
        .toArray()
        .reverse();
      const events = rows.map((row) =>
        envelope(row.type, row.event_id, row.seq, parseData(row.body)),
      );
      return {
        ...allow(headSeq),
        events,
        nextSeq: headSeq,
        roomState: this.currentRoomState(),
        truncated: true,
      };
    }
    if (headSeq > command.sinceSeq) {
      const events = this.readAfter(command.sinceSeq, maxEvents);
      return {
        ...allow(headSeq),
        events,
        nextSeq: events.length > 0 ? events[events.length - 1]!.seq : headSeq,
        roomState: this.currentRoomState(),
        truncated: false,
      };
    }
    const actorKey = `${command.actorType}:${command.actorId}`;
    const wake = this.awaitWake(timeoutMs, actorKey, command.waiterId);
    if (!wake) {
      return {
        ...deny("RATE_LIMITED", headSeq),
        events: [],
        nextSeq: headSeq,
        roomState: this.currentRoomState(),
        truncated: false,
      };
    }
    await wake;
    const latestSeq = this.seq();
    const events = latestSeq > command.sinceSeq ? this.readAfter(command.sinceSeq, maxEvents) : [];
    return {
      ...allow(latestSeq),
      events,
      nextSeq:
        events.length > 0 ? events[events.length - 1]!.seq : Math.max(latestSeq, command.sinceSeq),
      roomState: this.currentRoomState(),
      truncated: false,
    };
  }

  async setPresence(command: RoomPresenceCommand): Promise<RoomDecision> {
    const opened = await this.open(command, "room.read");
    if (opened.decision === "DENY") {
      return opened;
    }
    const member = await this.requireMember(command);
    if (member) {
      return member;
    }
    if (command.actorType === "employee") {
      this.touchPresence(command.actorId, command.state);
    }
    return allow(this.seq());
  }

  private sqlAll<T extends Record<string, SqlStorageValue>>(
    q: string,
    ...p: SqlStorageValue[]
  ): T[] {
    return this.ctx.storage.sql.exec<T>(q, ...p).toArray();
  }

  private emitDelivery(
    seq: number,
    eventId: string,
    empId: string,
    status: DeliveryStatus,
    extra: Rec,
  ): void {
    const data = {
      target_seq: seq,
      target_event_id: eventId,
      employee_id: empId,
      status,
      ...extra,
    };
    this.broadcast(envelope("delivery.updated", createId("evt"), this.seq(), data));
  }

  private async openMember(c: ActorCommand, scope = "room.read"): Promise<RoomDecision | null> {
    const opened = await this.open(c, scope);
    return opened.decision === "DENY" ? opened : await this.requireMember(c);
  }

  private isV7Enabled(): boolean {
    return isUltraFlagEnabled(this.env, "V7_GATEWAY_ENABLED");
  }

  private async loadParticipantModes(
    orgId: string,
    roomId: string,
  ): Promise<Map<string, DeliveryMode>> {
    const res = await this.env.DB.prepare(
      `SELECT employee_id, delivery_mode FROM room_participant_modes WHERE org_id = ? AND room_id = ?`,
    )
      .bind(orgId, roomId)
      .all<{ employee_id: string; delivery_mode: string }>();
    return new Map(
      (res.results ?? []).map((r) => [r.employee_id, asDeliveryMode(r.delivery_mode)]),
    );
  }

  private async saveParticipantMode(
    orgId: string,
    roomId: string,
    employeeId: string,
    mode: DeliveryMode,
    at: string,
  ): Promise<void> {
    await this.env.DB.prepare(
      `INSERT INTO room_participant_modes (org_id, room_id, employee_id, delivery_mode, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(org_id, room_id, employee_id) DO UPDATE SET
         delivery_mode = excluded.delivery_mode,
         updated_at = excluded.updated_at`,
    )
      .bind(orgId, roomId, employeeId, mode, at)
      .run();
  }

  async heartbeat(cmd: RoomHeartbeatCommand) {
    const nowMs = typeof cmd.nowMs === "number" ? cmd.nowMs : Date.now();
    const at = new Date(nowMs).toISOString();
    if (!this.isV7Enabled()) {
      return {
        ...deny("FEATURE_DISABLED", this.seq()),
        state: "offline" as Presence,
        activeWorkCount: 0,
        deliveryMode: "stream" as DeliveryMode,
        lastHeartbeatAt: at,
      };
    }
    const denied = await this.openMember(cmd);
    if (denied || cmd.actorType !== "employee") {
      return {
        ...(denied ?? deny("NO_PERMISSION", this.seq())),
        state: "offline" as Presence,
        activeWorkCount: 0,
        deliveryMode: "stream" as DeliveryMode,
        lastHeartbeatAt: at,
      };
    }
    const bound = this.bound();
    const nextState: Presence = cmd.state ?? "online";
    const w = cmd.activeWorkCount;
    const prev = this.sqlAll<{ state: string; active_work_count: number }>(
      `SELECT state, active_work_count FROM presence WHERE employee_id = ?`,
      cmd.actorId,
    )[0];
    const work =
      typeof w === "number" && Number.isInteger(w)
        ? Math.max(0, Math.min(100, w))
        : (prev?.active_work_count ?? 0);
    let mode: DeliveryMode;
    if (cmd.deliveryMode) {
      mode = asDeliveryMode(cmd.deliveryMode);
      if (bound) await this.saveParticipantMode(bound.orgId, bound.roomId, cmd.actorId, mode, at);
    } else if (bound) {
      mode =
        (await this.loadParticipantModes(bound.orgId, bound.roomId)).get(cmd.actorId) ?? "stream";
    } else {
      mode = "stream";
    }
    const upSql = `INSERT INTO presence (employee_id, state, last_heartbeat_at_ms, active_work_count, delivery_mode) VALUES (?, ?, ?, ?, ?) ON CONFLICT(employee_id) DO UPDATE SET state = excluded.state, last_heartbeat_at_ms = excluded.last_heartbeat_at_ms, active_work_count = excluded.active_work_count, delivery_mode = excluded.delivery_mode`;
    this.ctx.storage.sql.exec(upSql, cmd.actorId, nextState, nowMs, work, mode);
    if (prev?.state !== nextState) {
      const data = {
        employee_id: cmd.actorId,
        state: nextState,
        active_work_count: work,
        delivery_mode: mode,
        at,
      };
      this.broadcast(envelope("presence.updated", createId("evt"), this.seq(), data));
    }
    await this.refreshAuthAlarm();
    return {
      ...allow(this.seq()),
      state: nextState,
      activeWorkCount: work,
      deliveryMode: mode,
      lastHeartbeatAt: at,
    };
  }

  async ackDelivery(cmd: RoomAckDeliveryCommand) {
    const nowMs = Date.now();
    const at = new Date(nowMs).toISOString();
    const fail = (r: string, status: DeliveryStatus = "delivered") => ({
      ...deny(r, this.seq()),
      status,
      updatedAt: at,
    });
    if (!this.isV7Enabled()) return fail("FEATURE_DISABLED");
    const denied = await this.openMember(cmd);
    if (denied || cmd.actorType !== "employee")
      return {
        ...(denied ?? deny("NO_PERMISSION", this.seq())),
        status: "delivered" as DeliveryStatus,
        updatedAt: at,
      };
    if (!Number.isInteger(cmd.seq) || cmd.seq < 1 || !(cmd.status in DELIVERY_RANK))
      return fail("INVALID_INPUT");
    const ev = this.sqlAll<{ event_id: string }>(
      `SELECT event_id FROM events WHERE seq = ?`,
      cmd.seq,
    )[0];
    if (!ev) return fail("NOT_FOUND");
    const detail =
      typeof cmd.detail === "string" && cmd.detail.trim()
        ? redactSecrets(cmd.detail.trim().slice(0, 500))
        : null;
    const prev = this.sqlAll<{ status: DeliveryStatus }>(
      `SELECT status FROM message_deliveries WHERE seq = ? AND employee_id = ?`,
      cmd.seq,
      cmd.actorId,
    )[0];
    if (!prev) return fail("NOT_DELIVERED");
    if (prev.status === cmd.status && (prev.status === "done" || prev.status === "failed")) {
      return { ...allow(this.seq()), status: prev.status, updatedAt: at };
    }
    if (prev.status === "done" || prev.status === "failed") {
      return fail("INVALID_TRANSITION", prev.status);
    }
    if (DELIVERY_RANK[cmd.status] < DELIVERY_RANK[prev.status]) {
      return fail("INVALID_TRANSITION", prev.status);
    }
    if (prev.status === cmd.status && detail === null) {
      return { ...allow(this.seq()), status: prev.status, updatedAt: at };
    }
    this.ctx.storage.sql.exec(
      `UPDATE message_deliveries SET status = ?, detail = COALESCE(?, detail), updated_at = ? WHERE seq = ? AND employee_id = ?`,
      cmd.status,
      detail,
      at,
      cmd.seq,
      cmd.actorId,
    );
    const pSql = `INSERT INTO presence (employee_id, state, last_heartbeat_at_ms) VALUES (?, 'online', ?) ON CONFLICT(employee_id) DO UPDATE SET last_heartbeat_at_ms = excluded.last_heartbeat_at_ms, state = CASE WHEN presence.state IN ('offline', 'idle', 'away') THEN 'online' ELSE presence.state END`;
    this.ctx.storage.sql.exec(pSql, cmd.actorId, nowMs);
    this.emitDelivery(cmd.seq, ev.event_id, cmd.actorId, cmd.status, {
      ...(detail ? { detail } : {}),
      at,
    });
    return { ...allow(this.seq()), status: cmd.status, updatedAt: at };
  }

  async listDeliveries(command: RoomListDeliveriesCommand) {
    if (!this.isV7Enabled())
      return {
        ...deny("FEATURE_DISABLED", this.seq()),
        deliveries: [] as RoomDeliveryRecord[],
        sla: { seenSlaSeconds: 30, autoReassign: false },
      };
    const denied = await this.openMember(command);
    if (denied)
      return {
        ...denied,
        deliveries: [] as RoomDeliveryRecord[],
        sla: { seenSlaSeconds: 30, autoReassign: false },
      };
    if (command.employeeId !== undefined && !isId(command.employeeId, "emp"))
      return {
        ...deny("INVALID_INPUT", this.seq()),
        deliveries: [] as RoomDeliveryRecord[],
        sla: { seenSlaSeconds: 30, autoReassign: false },
      };
    const sla = this.readSlaConfig();
    return {
      ...allow(this.seq()),
      deliveries: this.readDeliveries({
        seq: command.seq ?? null,
        limit: Math.max(1, Math.min(200, command.limit ?? 100)),
        employeeId: command.employeeId ?? null,
      }),
      sla: { seenSlaSeconds: sla.seenSlaSeconds, autoReassign: sla.autoReassign === 1 },
    };
  }

  async configureSla(command: RoomConfigureSlaCommand) {
    if (!this.isV7Enabled())
      return { ...deny("FEATURE_DISABLED", this.seq()), seenSlaSeconds: 30, autoReassign: false };
    const opened = await this.open(command, "agent.remove");
    if (opened.decision === "DENY" || command.actorType !== "human") {
      return {
        ...(opened.decision === "DENY" ? opened : deny("NO_PERMISSION", this.seq())),
        seenSlaSeconds: 30,
        autoReassign: false,
      };
    }
    const cur = this.readSlaConfig();
    const s = command.seenSlaSeconds;
    const nextSec =
      typeof s === "number" && Number.isInteger(s) && s >= 5 && s <= 600 ? s : cur.seenSlaSeconds;
    const nextAuto =
      typeof command.autoReassign === "boolean" ? (command.autoReassign ? 1 : 0) : cur.autoReassign;
    this.ctx.storage.sql.exec(
      `INSERT INTO room_sla_config (id, seen_sla_seconds, auto_reassign) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET seen_sla_seconds = excluded.seen_sla_seconds, auto_reassign = excluded.auto_reassign`,
      nextSec,
      nextAuto,
    );
    return { ...allow(this.seq()), seenSlaSeconds: nextSec, autoReassign: nextAuto === 1 };
  }

  async checkDeliverySla(input: { orgId: string; roomId: string; nowMs?: number }) {
    if (!this.isV7Enabled()) return { breached: 0, reassigned: 0 };
    const b = this.bound();
    if (!b || b.orgId !== input.orgId || b.roomId !== input.roomId)
      return { breached: 0, reassigned: 0 };
    await this.ensureMembersHydrated(input.orgId, input.roomId);
    return await this.runDeliverySlaCheck(input.nowMs ?? Date.now());
  }

  async checkPresenceDecay(input: { orgId: string; roomId: string; nowMs?: number }) {
    if (!this.isV7Enabled()) return { decayed: 0 };
    const b = this.bound();
    return !b || b.orgId !== input.orgId || b.roomId !== input.roomId
      ? { decayed: 0 }
      : { decayed: await this.runPresenceDecay(input.nowMs ?? Date.now()) };
  }

  async snapshot(command: RoomSnapshotCommand): Promise<RoomSnapshot> {
    const opened = await this.open(command, "room.read");
    if (opened.decision === "DENY") {
      return emptyRoomSnapshot(opened.reason, opened.seq);
    }
    const member = await this.requireMember(command);
    if (member) {
      return emptyRoomSnapshot(member.reason, member.seq);
    }
    const headSeq = this.seq();
    const room = await this.env.DB.prepare(
      `SELECT id, name, status FROM rooms WHERE org_id = ? AND id = ? AND status = 'active'`,
    )
      .bind(command.orgId, command.roomId)
      .first<{ id: string; name: string; status: string }>();
    if (!room) {
      return emptyRoomSnapshot("TENANT_BOUNDARY", headSeq);
    }
    const members = await this.env.DB.prepare(
      `SELECT employee_id, joined_at FROM room_memberships
       WHERE org_id = ? AND room_id = ? AND status = 'active'
       ORDER BY joined_at, employee_id`,
    )
      .bind(command.orgId, command.roomId)
      .all<{ employee_id: string; joined_at: string }>();
    const activeMembers = members.results.map((row) => ({
      employeeId: row.employee_id,
      joinedAt: row.joined_at,
    }));
    const memberIds = new Set(activeMembers.map((row) => row.employeeId));
    const v7 = this.isV7Enabled();
    const modeMap = v7
      ? await this.loadParticipantModes(command.orgId, command.roomId)
      : new Map<string, DeliveryMode>();
    const presence = this.ctx.storage.sql
      .exec<{
        employee_id: string;
        state: string;
        last_heartbeat_at_ms: number;
        active_work_count: number;
      }>(
        `SELECT employee_id, state, last_heartbeat_at_ms, active_work_count
         FROM presence ORDER BY employee_id`,
      )
      .toArray()
      .filter((row) => memberIds.has(row.employee_id))
      .map((row) => ({
        employeeId: row.employee_id,
        state: row.state,
        ...(v7
          ? {
              lastHeartbeatAt:
                row.last_heartbeat_at_ms > 0
                  ? new Date(row.last_heartbeat_at_ms).toISOString()
                  : null,
              activeWorkCount: row.active_work_count,
              deliveryMode: modeMap.get(row.employee_id) ?? "stream",
            }
          : {}),
      }));
    const deliveries = v7 ? this.readDeliveries({ limit: 100 }) : [];
    const tasks = await this.env.DB.prepare(
      `SELECT id, title, state, assignee_id, updated_at FROM tasks
       WHERE org_id = ? AND room_id = ?
         AND state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED', 'EXPIRED')
       ORDER BY updated_at, id`,
    )
      .bind(command.orgId, command.roomId)
      .all<{
        id: string;
        title: string;
        state: string;
        assignee_id: string | null;
        updated_at: string;
      }>();
    const artifacts = await this.env.DB.prepare(
      `SELECT id, task_id, canonical_version, updated_at FROM artifacts
       WHERE org_id = ? AND room_id = ? ORDER BY id`,
    )
      .bind(command.orgId, command.roomId)
      .all<{
        id: string;
        task_id: string | null;
        canonical_version: number;
        updated_at: string;
      }>();
    return {
      decision: "ALLOW",
      reason: "ALLOWED",
      roomId: command.roomId,
      headSeq,
      room,
      members: activeMembers,
      presence,
      deliveries,
      tasks: tasks.results.map((row) => ({
        id: row.id,
        title: row.title,
        state: row.state,
        assigneeId: row.assignee_id,
        updatedAt: row.updated_at,
      })),
      artifacts: artifacts.results.map((row) => ({
        id: row.id,
        taskId: row.task_id,
        canonicalVersion: row.canonical_version,
        updatedAt: row.updated_at,
      })),
    };
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const currentAttachment = readSocketAttachment(ws);
    if (
      currentAttachment?.authenticated &&
      typeof currentAttachment.expiresAt === "number" &&
      Date.now() >= currentAttachment.expiresAt
    ) {
      this.send(
        ws,
        envelope("session.revoked", createId("evt"), this.seq(), { reason: "SESSION_EXPIRED" }),
      );
      try {
        ws.close(4401, "session.expired");
      } catch {
        // Socket already closed.
      }
      await this.refreshAuthAlarm(ws);
      return;
    }
    if (typeof message !== "string") {
      this.send(ws, this.errorEnvelope("INVALID_INPUT", "Message is not valid."));
      return;
    }
    if (message.length <= 1024 && message.includes('"typing"')) {
      const typing = parseTypingFrame(message);
      if (typing !== undefined) {
        if (typing === null) {
          this.send(ws, this.errorEnvelope("INVALID_INPUT", "Typing frame is not valid."));
          return;
        }
        const humanSocket = readHumanAttachment(ws);
        const agentSocket = humanSocket ? null : readAttachment(ws);
        if (!humanSocket && !agentSocket) {
          this.send(ws, this.errorEnvelope("NOT_READY", "Session hello is required."));
          return;
        }
        const boundRoom = this.bound();
        if (!boundRoom || !(await this.roomExists(boundRoom))) {
          this.send(ws, this.errorEnvelope("TENANT_BOUNDARY", "Room was not found."));
          return;
        }
        if (humanSocket) {
          const live = await this.env.ORGANIZATION.getByName(
            `org:${boundRoom.orgId}`,
          ).humanSessionOpen({
            orgId: boundRoom.orgId,
            sessionId: humanSocket.sessionId,
            userId: humanSocket.userId,
          });
          if (live.decision !== "ALLOW") {
            this.send(
              ws,
              envelope("session.revoked", createId("evt"), this.seq(), { reason: live.reason }),
            );
            try {
              ws.close(4001, "session.revoked");
            } catch {
              // Socket already closed.
            }
            return;
          }
          const opened = await this.open(
            {
              orgId: boundRoom.orgId,
              roomId: boundRoom.roomId,
              actorType: "human",
              actorId: humanSocket.userId,
            },
            "room.message.send",
          );
          if (opened.decision !== "ALLOW") {
            this.send(ws, this.errorEnvelope(opened.reason, "Typing was rejected."));
            return;
          }
        } else {
          if (!(await this.requireLive(ws, boundRoom.orgId, agentSocket!, "room.message.send"))) {
            return;
          }
          const opened = await this.open(
            {
              orgId: boundRoom.orgId,
              roomId: boundRoom.roomId,
              actorType: "employee",
              actorId: agentSocket!.employeeId,
            },
            "room.message.send",
          );
          if (opened.reason === "SUSPENDED_AGENT_DENY") {
            this.revokeSockets(agentSocket!.employeeId, "SUSPENDED_AGENT_DENY");
            return;
          }
          if (opened.decision !== "ALLOW") {
            this.send(ws, this.errorEnvelope(opened.reason, "Typing was rejected."));
            return;
          }
          const readonlyRow = await this.env.DB.prepare(
            `SELECT 1 AS ok FROM room_roles
             WHERE org_id = ? AND room_id = ? AND actor_type = 'employee'
               AND actor_id = ? AND role = 'agent_readonly'
             LIMIT 1`,
          )
            .bind(boundRoom.orgId, boundRoom.roomId, agentSocket!.employeeId)
            .first<{ ok: number }>();
          if (readonlyRow) {
            this.send(ws, this.errorEnvelope("NO_PERMISSION", "Typing was rejected."));
            return;
          }
          const membership = await this.activeMembership(
            boundRoom.orgId,
            boundRoom.roomId,
            agentSocket!.employeeId,
          );
          if (!membership) {
            this.revokeSockets(agentSocket!.employeeId, "MEMBERSHIP_LEFT");
            return;
          }
        }
        this.dispatchTyping(
          boundRoom.roomId,
          humanSocket ? "human" : "employee",
          humanSocket ? humanSocket.userId : agentSocket!.employeeId,
          typing.isTyping,
          ws,
        );
        return;
      }
    }
    const parsed = parseClientMessage(message);
    if (!parsed) {
      this.send(ws, this.errorEnvelope("INVALID_INPUT", "Message is not valid."));
      return;
    }
    if (!isKnownClientType(parsed.type)) {
      this.send(ws, this.errorEnvelope("UNKNOWN_TYPE", "Message type is not supported."));
      return;
    }
    if (parsed.type === "ping") {
      this.send(ws, envelope("pong", createId("evt"), this.seq(), {}));
      return;
    }
    if (isUnavailableClientType(parsed.type)) {
      this.send(ws, this.errorEnvelope("NOT_AVAILABLE", "That command is not available."));
      return;
    }
    if (parsed.type === "session.hello") {
      await this.hello(ws, parsed.data, parsed.lastSeenSeq);
      return;
    }
    const human = readHumanAttachment(ws);
    if (human) {
      await this.humanCommand(ws, human, parsed.type, parsed.data);
      return;
    }
    const attachment = readAttachment(ws);
    if (!attachment) {
      this.send(ws, this.errorEnvelope("NOT_READY", "Session hello is required."));
      return;
    }
    const bound = this.bound();
    if (!bound) {
      this.send(ws, this.errorEnvelope("TENANT_BOUNDARY", "Room was not found."));
      return;
    }
    const taskCommand = clientTaskCommand(parsed.type);
    if (taskCommand) {
      await this.clientTask(ws, bound, attachment, taskCommand, parsed.data);
      return;
    }
    const scope =
      parsed.type === "presence.update" ||
      parsed.type === "presence.heartbeat" ||
      parsed.type === "delivery.ack"
        ? "room.read"
        : "room.message.send";
    if (!(await this.requireLive(ws, bound.orgId, attachment, scope))) {
      return;
    }
    const actor: ActorCommand = {
      orgId: bound.orgId,
      roomId: bound.roomId,
      actorType: "employee",
      actorId: attachment.employeeId,
    };
    if (parsed.type === "presence.update") {
      await this.updatePresence(ws, actor, parsed.data);
      return;
    }
    if (parsed.type === "presence.heartbeat") {
      if (!this.isV7Enabled()) {
        this.send(ws, this.errorEnvelope("FEATURE_DISABLED", "Feature is disabled."));
        return;
      }
      const nextState =
        parsed.data.state === "idle" ||
        parsed.data.state === "offline" ||
        parsed.data.state === "overloaded"
          ? parsed.data.state
          : "online";
      const res = await this.heartbeat({
        ...actor,
        state: nextState,
        ...(typeof parsed.data.active_work_count === "number"
          ? { activeWorkCount: parsed.data.active_work_count }
          : {}),
        ...(typeof parsed.data.delivery_mode === "string"
          ? { deliveryMode: asDeliveryMode(parsed.data.delivery_mode) }
          : {}),
      });
      if (res.decision === "DENY") {
        this.send(ws, this.errorEnvelope(res.reason, "Heartbeat rejected."));
      }
      return;
    }
    if (parsed.type === "delivery.ack") {
      if (!this.isV7Enabled()) {
        this.send(ws, this.errorEnvelope("FEATURE_DISABLED", "Feature is disabled."));
        return;
      }
      const targetSeq = Number(parsed.data.seq);
      const status = parsed.data.status;
      if (
        !Number.isInteger(targetSeq) ||
        targetSeq < 1 ||
        (status !== "seen" && status !== "working" && status !== "done" && status !== "failed")
      ) {
        this.send(ws, this.errorEnvelope("INVALID_INPUT", "Invalid delivery ack."));
        return;
      }
      const res = await this.ackDelivery({
        ...actor,
        seq: targetSeq,
        status,
        detail: typeof parsed.data.detail === "string" ? parsed.data.detail : null,
      });
      if (res.decision === "DENY") {
        this.send(ws, this.errorEnvelope(res.reason, "Delivery ack rejected."));
      }
      return;
    }
    const body = messageBody(parsed.data.body);
    const key = idempotencyKey(parsed.data.idempotency_key);
    if (!body || !key) {
      this.send(ws, this.errorEnvelope("INVALID_INPUT", "Message is not valid."));
      return;
    }
    if (this.env.DB) {
      const modRow = await this.env.DB.prepare(
        `SELECT moderation_mode, display_name FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(bound.orgId, attachment.employeeId)
        .first<{ moderation_mode: string | null; display_name: string | null }>();
      if (modRow?.moderation_mode === "read_only") {
        this.send(ws, this.errorEnvelope("AGENT_READ_ONLY", "Agent is configured as read-only."));
        return;
      }
      if (modRow?.moderation_mode === "approve_before_post") {
        const opened = await this.open(actor, "room.message.send", true);
        if (opened.decision === "DENY") {
          if (opened.reason === "SUSPENDED_AGENT_DENY") {
            this.revokeSockets(attachment.employeeId, "SUSPENDED_AGENT_DENY");
            return;
          }
          this.send(ws, this.errorEnvelope(opened.reason, "Message was rejected."));
          return;
        }
        const notMember = await this.requireMember(actor);
        if (notMember) {
          this.send(ws, this.errorEnvelope(notMember.reason, "Message was rejected."));
          return;
        }
        if (this.currentRoomState() === "paused") {
          this.send(ws, this.errorEnvelope("ROOM_PAUSED", "Room is paused."));
          return;
        }
        if (this.isAgentMuted(attachment.employeeId)) {
          this.send(ws, this.errorEnvelope("AGENT_MUTED", "Agent is muted in this room."));
          return;
        }
        const readonlyRow = await this.env.DB.prepare(
          `SELECT 1 AS ok FROM room_roles
           WHERE org_id = ? AND room_id = ? AND actor_type = 'employee' AND actor_id = ?
             AND role = 'agent_readonly'
           LIMIT 1`,
        )
          .bind(bound.orgId, bound.roomId, attachment.employeeId)
          .first<{ ok: number }>();
        if (readonlyRow?.ok === 1) {
          this.send(ws, this.errorEnvelope("AGENT_READ_ONLY", "Agent is read-only in this room."));
          return;
        }
        const existingPending = await this.env.DB.prepare(
          `SELECT id, created_at FROM v11_pending_agent_messages
           WHERE org_id = ? AND room_id = ? AND employee_id = ?
             AND json_extract(metadata_json, '$.idempotency_key') = ?
           ORDER BY created_at DESC
           LIMIT 1`,
        )
          .bind(bound.orgId, bound.roomId, attachment.employeeId, key)
          .first<{ id: string; created_at: string }>();
        if (existingPending) {
          this.send(
            ws,
            envelope("message.pending_approval", createId("evt"), this.seq(), {
              id: existingPending.id,
              status: "pending_approval",
              created_at: existingPending.created_at,
              idempotency_key: key,
            }),
          );
          return;
        }
        const pendingId = `pmsg_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
        const nowIso = new Date().toISOString();
        const metadataJson = JSON.stringify({
          source: "ws_message_send",
          idempotency_key: key,
        });
        const inserted = await this.env.DB.prepare(
          `INSERT INTO v11_pending_agent_messages (
             id, org_id, room_id, employee_id, body, thread_id, metadata_json, status, created_at
           )
           SELECT ?, ?, ?, ?, ?, NULL, ?, 'pending', ?
           WHERE (
             SELECT COUNT(*)
             FROM v11_pending_agent_messages
             WHERE org_id = ? AND room_id = ? AND status = 'pending'
           ) < 50`,
        )
          .bind(
            pendingId,
            bound.orgId,
            bound.roomId,
            attachment.employeeId,
            body,
            metadataJson,
            nowIso,
            bound.orgId,
            bound.roomId,
          )
          .run();
        if (Number(inserted.meta?.changes ?? 0) === 0) {
          this.send(
            ws,
            this.errorEnvelope("RATE_LIMITED", "Room pending moderation queue is full."),
          );
          return;
        }
        await this.broadcastManagerEvent({
          orgId: bound.orgId,
          roomId: bound.roomId,
          type: "message.pending_approval",
          data: {
            id: pendingId,
            employee_id: attachment.employeeId,
            employee_name: modRow.display_name ?? null,
            body_preview: body.slice(0, 200),
            thread_id: null,
            created_at: nowIso,
          },
        }).catch(() => {});
        this.send(
          ws,
          envelope("message.pending_approval", createId("evt"), this.seq(), {
            id: pendingId,
            status: "pending_approval",
            created_at: nowIso,
            idempotency_key: key,
          }),
        );
        return;
      }
    }
    const result = await this.postMessage({ ...actor, body, idempotencyKey: key });
    if (result.reason === "SUSPENDED_AGENT_DENY") {
      this.revokeSockets(attachment.employeeId, "SUSPENDED_AGENT_DENY");
      return;
    }
    if (result.decision === "DENY" || !result.event) {
      this.send(ws, this.errorEnvelope(result.reason, "Message was rejected."));
      return;
    }
    if (result.duplicate) {
      this.send(ws, result.event);
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const closingHuman = readHumanAttachment(ws);
    if (closingHuman) {
      this.typingLastBroadcastMs.delete(`human:${closingHuman.userId}`);
    }
    const attachment = readAttachment(ws);
    if (!attachment) {
      await this.refreshAuthAlarm(ws);
      return;
    }
    this.typingLastBroadcastMs.delete(`employee:${attachment.employeeId}`);
    const stillOpen = this.socketsFor(attachment.employeeId).some(
      (socket) =>
        socket !== ws &&
        socket.readyState !== WebSocket.CLOSING &&
        socket.readyState !== WebSocket.CLOSED,
    );
    if (stillOpen) {
      await this.refreshAuthAlarm(ws);
      return;
    }
    const bound = this.bound();
    if (!bound || !(await this.roomExists(bound))) {
      await this.refreshAuthAlarm(ws);
      return;
    }
    await this.changePresence(bound, attachment.employeeId, "offline");
    await this.refreshAuthAlarm(ws);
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
    data: Record<string, unknown>,
    lastSeenSeq: number | null,
  ): Promise<void> {
    const bound = this.bound();
    if (!bound || !(await this.roomExists(bound))) {
      this.send(ws, this.errorEnvelope("TENANT_BOUNDARY", "Room was not found."));
      return;
    }
    if (data.actor_type !== undefined && data.actor_type !== "employee" && !humanActor(data)) {
      this.send(ws, this.errorEnvelope("INVALID_INPUT", "Session was rejected."));
      return;
    }
    if (humanActor(data)) {
      await this.helloHuman(ws, data, lastSeenSeq);
      return;
    }
    const employeeId = employeeFrom(data);
    const token = sessionToken(data);
    if (!employeeId || !token) {
      this.send(ws, this.errorEnvelope("SESSION_INVALID", "Session was rejected."));
      return;
    }
    const checked = await this.env.AGENT.getByName(`agent:${bound.orgId}:${employeeId}`).verify({
      orgId: bound.orgId,
      employeeId,
      token,
      scope: "room.read",
    });
    if (checked.decision === "DENY" || !checked.sessionId) {
      if (checked.reason === "SUSPENDED_AGENT_DENY") {
        this.send(
          ws,
          envelope("session.revoked", createId("evt"), this.seq(), { reason: checked.reason }),
        );
        ws.close(4001, "session.revoked");
        return;
      }
      this.send(ws, this.errorEnvelope(checked.reason, "Session was rejected."));
      return;
    }
    const actor: ActorCommand = {
      orgId: bound.orgId,
      roomId: bound.roomId,
      actorType: "employee",
      actorId: employeeId,
    };
    const opened = await this.open(actor, "room.read");
    if (opened.reason === "SUSPENDED_AGENT_DENY") {
      this.send(
        ws,
        envelope("session.revoked", createId("evt"), opened.seq, { reason: opened.reason }),
      );
      ws.close(4001, "session.revoked");
      return;
    }
    if (opened.decision === "DENY") {
      this.send(ws, this.errorEnvelope(opened.reason, "Session was rejected."));
      return;
    }
    const membership = await this.activeMembership(bound.orgId, bound.roomId, employeeId);
    if (!membership) {
      this.send(ws, this.errorEnvelope("NOT_MEMBER", "Employee is not a member of this room."));
      return;
    }
    if (
      lastSeenSeq === null ||
      lastSeenSeq > opened.seq ||
      opened.seq - lastSeenSeq >= MAX_REPLAY
    ) {
      const reason =
        lastSeenSeq === null || lastSeenSeq > opened.seq ? "INVALID_SEQUENCE" : "RESYNC_REQUIRED";
      const message =
        reason === "INVALID_SEQUENCE" ? "Sequence is not valid." : "Replay window was exceeded.";
      this.send(ws, this.errorEnvelope(reason, message));
      return;
    }
    const preEvents = this.replay(lastSeenSeq);
    if (preEvents === null) {
      this.send(ws, this.errorEnvelope("RESYNC_REQUIRED", "Replay window was exceeded."));
      return;
    }
    const expiresAt =
      checked.expiresAt && Number.isFinite(Date.parse(checked.expiresAt))
        ? Date.parse(checked.expiresAt)
        : Date.now() + 12 * 3_600_000;
    await this.changePresence(bound, employeeId, "online", ws);
    const head = this.seq();
    const events = this.replay(lastSeenSeq);
    if (events === null) {
      this.send(ws, this.errorEnvelope("RESYNC_REQUIRED", "Replay window was exceeded."));
      return;
    }
    ws.serializeAttachment({
      authenticated: true,
      authDeadlineAt: 0,
      expiresAt,
      employeeId,
      sessionId: checked.sessionId,
    } satisfies SocketAttachment);
    await this.refreshAuthAlarm();
    for (const event of events) {
      this.send(ws, event);
    }
    this.send(
      ws,
      envelope("session.ready", createId("evt"), head, {
        employee_id: employeeId,
        replayed: events.length,
      }),
    );
  }

  async issueHumanSocketTicket(input: {
    orgId: string;
    userId: string;
    sessionId: string;
    sessionExpiresAtMs?: number;
  }): Promise<{ ticket: string; expiresAt: string } | null> {
    const bound = this.bound();
    if (
      !bound ||
      bound.orgId !== input.orgId ||
      !isId(input.userId, "usr") ||
      !isHumanSessionId(input.sessionId) ||
      !(await this.roomExists(bound))
    ) {
      return null;
    }
    const opened = await this.open(
      { orgId: bound.orgId, roomId: bound.roomId, actorType: "human", actorId: input.userId },
      "room.read",
    );
    if (opened.decision === "DENY") {
      return null;
    }
    const now = Date.now();
    const ticketExpiresAt = now + 30_000;
    const sessionExpiresAt =
      typeof input.sessionExpiresAtMs === "number" &&
      Number.isFinite(input.sessionExpiresAtMs) &&
      input.sessionExpiresAtMs > now
        ? Math.min(input.sessionExpiresAtMs, now + 7 * 86_400_000)
        : now + 8 * 3_600_000;
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const ticket = "wst_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    const ticketHash = await sha256Hex(ticket);
    this.ctx.storage.sql.exec(`DELETE FROM ws_tickets WHERE expires_at <= ?`, now);
    this.ctx.storage.sql.exec(
      `INSERT INTO ws_tickets (ticket_hash, user_id, session_id, session_expires_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      ticketHash,
      input.userId,
      input.sessionId,
      sessionExpiresAt,
      ticketExpiresAt,
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM ws_tickets
       WHERE ticket_hash IN (
         SELECT ticket_hash FROM ws_tickets WHERE user_id = ? ORDER BY expires_at DESC LIMIT -1 OFFSET 16
       )`,
      input.userId,
    );
    return { ticket, expiresAt: new Date(ticketExpiresAt).toISOString() };
  }

  private async helloHuman(
    ws: WebSocket,
    data: Record<string, unknown>,
    lastSeenSeq: number | null,
  ): Promise<void> {
    const bound = this.bound();
    if (!bound || !(await this.roomExists(bound))) {
      this.send(ws, this.errorEnvelope("TENANT_BOUNDARY", "Room was not found."));
      return;
    }
    const token = humanToken(data);
    let userId: string;
    let sessionId: string;
    let expiresAt = Date.now() + 8 * 3_600_000;
    if (token) {
      const checked = await this.env.ORGANIZATION.getByName(
        `org:${bound.orgId}`,
      ).verifyHumanSession({ orgId: bound.orgId, token });
      if (checked.decision !== "ALLOW" || !checked.userId || !checked.sessionId) {
        this.send(ws, this.errorEnvelope("SESSION_INVALID", "Session was rejected."));
        return;
      }
      userId = checked.userId;
      sessionId = checked.sessionId;
      if (checked.expiresAt && Number.isFinite(Date.parse(checked.expiresAt))) {
        expiresAt = Date.parse(checked.expiresAt);
      }
    } else {
      const ticket = humanSocketTicket(data);
      if (!ticket) {
        this.send(ws, this.errorEnvelope("SESSION_INVALID", "Session was rejected."));
        return;
      }
      const ticketHash = await sha256Hex(ticket);
      const now = Date.now();
      const row = this.ctx.storage.sql
        .exec<{ user_id: string; session_id: string; session_expires_at: number }>(
          `SELECT user_id, session_id, session_expires_at FROM ws_tickets
           WHERE ticket_hash = ? AND expires_at > ? LIMIT 1`,
          ticketHash,
          now,
        )
        .toArray()[0];
      this.ctx.storage.sql.exec(
        `DELETE FROM ws_tickets WHERE ticket_hash = ? OR expires_at <= ?`,
        ticketHash,
        now,
      );
      if (!row) {
        this.send(ws, this.errorEnvelope("SESSION_INVALID", "Session was rejected."));
        return;
      }
      const live = await this.env.ORGANIZATION.getByName(`org:${bound.orgId}`).humanSessionOpen({
        orgId: bound.orgId,
        sessionId: row.session_id,
        userId: row.user_id,
      });
      if (live.decision !== "ALLOW" || !live.userId) {
        this.send(ws, this.errorEnvelope("SESSION_INVALID", "Session was rejected."));
        return;
      }
      userId = row.user_id;
      sessionId = row.session_id;
      if (Number.isFinite(row.session_expires_at) && row.session_expires_at > now) {
        expiresAt = row.session_expires_at;
      }
    }
    const actor: ActorCommand = {
      orgId: bound.orgId,
      roomId: bound.roomId,
      actorType: "human",
      actorId: userId,
    };
    const opened = await this.open(actor, "room.read");
    if (opened.decision === "DENY") {
      this.send(ws, this.errorEnvelope(opened.reason, "Session was rejected."));
      return;
    }
    if (
      lastSeenSeq === null ||
      lastSeenSeq > opened.seq ||
      opened.seq - lastSeenSeq >= MAX_REPLAY
    ) {
      const reason =
        lastSeenSeq === null || lastSeenSeq > opened.seq ? "INVALID_SEQUENCE" : "RESYNC_REQUIRED";
      const message =
        reason === "INVALID_SEQUENCE" ? "Sequence is not valid." : "Replay window was exceeded.";
      this.send(ws, this.errorEnvelope(reason, message));
      return;
    }
    const head = this.seq();
    const events = this.replay(lastSeenSeq);
    if (events === null) {
      this.send(ws, this.errorEnvelope("RESYNC_REQUIRED", "Replay window was exceeded."));
      return;
    }
    ws.serializeAttachment({
      authenticated: true,
      authDeadlineAt: 0,
      expiresAt,
      actorType: "human",
      userId,
      sessionId,
    } satisfies SocketAttachment);
    await this.refreshAuthAlarm();
    for (const event of events) {
      this.send(ws, event);
    }
    this.send(
      ws,
      envelope("session.ready", createId("evt"), head, {
        actor_type: "human",
        user_id: userId,
        replayed: events.length,
      }),
    );
  }

  private async humanCommand(
    ws: WebSocket,
    human: HumanSocketAttachment,
    type: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const bound = this.bound();
    if (!bound || !(await this.roomExists(bound))) {
      this.send(ws, this.errorEnvelope("TENANT_BOUNDARY", "Room was not found."));
      return;
    }
    if (type === "presence.update" || clientTaskCommand(type)) {
      this.send(ws, this.errorEnvelope("NOT_AVAILABLE", "That command is not available."));
      return;
    }
    const live = await this.env.ORGANIZATION.getByName(`org:${bound.orgId}`).humanSessionOpen({
      orgId: bound.orgId,
      sessionId: human.sessionId,
      userId: human.userId,
    });
    if (live.decision !== "ALLOW") {
      this.send(
        ws,
        envelope("session.revoked", createId("evt"), this.seq(), { reason: live.reason }),
      );
      ws.close(4001, "session.revoked");
      return;
    }
    if (type !== "message.send") {
      this.send(ws, this.errorEnvelope("UNKNOWN_TYPE", "Message type is not supported."));
      return;
    }
    const body = messageBody(data.body);
    const key = idempotencyKey(data.idempotency_key);
    if (!body || !key) {
      this.send(ws, this.errorEnvelope("INVALID_INPUT", "Message is not valid."));
      return;
    }
    const result = await this.postMessage({
      orgId: bound.orgId,
      roomId: bound.roomId,
      actorType: "human",
      actorId: human.userId,
      body,
      idempotencyKey: key,
    });
    if (result.decision === "DENY" || !result.event) {
      this.send(ws, this.errorEnvelope(result.reason, "Message was rejected."));
      return;
    }
    if (result.duplicate) {
      this.send(ws, result.event);
    }
  }

  private async requireLive(
    ws: WebSocket,
    orgId: string,
    attachment: AuthenticatedSocketAttachment,
    scope: string,
  ): Promise<boolean> {
    const checked = await this.env.AGENT.getByName(
      `agent:${orgId}:${attachment.employeeId}`,
    ).sessionOpen({
      orgId,
      employeeId: attachment.employeeId,
      sessionId: attachment.sessionId,
      scope,
    });
    if (checked.decision === "ALLOW") {
      return true;
    }
    if (
      checked.reason === "SESSION_REVOKED" ||
      checked.reason === "SESSION_EXPIRED" ||
      checked.reason === "SUSPENDED_AGENT_DENY"
    ) {
      this.revokeSockets(attachment.employeeId, checked.reason);
      return false;
    }
    this.send(ws, this.errorEnvelope(checked.reason, "Session was rejected."));
    return false;
  }

  private async clientTask(
    ws: WebSocket,
    bound: BoundRoom,
    attachment: AuthenticatedSocketAttachment,
    command: TaskCommandName,
    data: Record<string, unknown>,
  ): Promise<void> {
    if (!(await this.requireLive(ws, bound.orgId, attachment, "task.accept"))) {
      return;
    }
    const taskId =
      typeof data.task_id === "string" && isId(data.task_id, "task") ? data.task_id : null;
    const key = idempotencyKey(data.idempotency_key);
    if (!taskId || !key) {
      this.send(ws, this.errorEnvelope("INVALID_INPUT", "Task command is not valid."));
      return;
    }
    const result = await this.env.TASK.getByName(`tasks:${bound.orgId}`).execute({
      orgId: bound.orgId,
      actorType: "employee",
      actorId: attachment.employeeId,
      idempotencyKey: key,
      command,
      taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
      expectedRoomId: bound.roomId,
    });
    if (result.reason === "SUSPENDED_AGENT_DENY") {
      this.revokeSockets(attachment.employeeId, "SUSPENDED_AGENT_DENY");
      return;
    }
    if (result.decision === "DENY" || !result.state || !result.taskId) {
      this.send(ws, this.errorEnvelope(result.reason, "Task command was rejected."));
      return;
    }
    const correlationId = await this.taskCorrelationId(bound.orgId, result.taskId, bound.roomId);
    if (!correlationId) {
      this.send(ws, this.errorEnvelope("ROOM_MISMATCH", "Task command was rejected."));
      return;
    }
    const roomKey = `task_${key}`;
    const published = await this.publish({
      orgId: bound.orgId,
      roomId: bound.roomId,
      type: "task.updated",
      actorType: "employee",
      actorId: attachment.employeeId,
      idempotencyKey: roomKey.length <= 80 ? roomKey : key,
      data: {
        actor_id: attachment.employeeId,
        actor_type: "employee",
        task_id: result.taskId,
        status: result.state,
        correlation_id: correlationId,
        at: new Date().toISOString(),
      },
    });
    if (published.decision === "DENY" || !published.event) {
      this.send(ws, this.errorEnvelope(published.reason, "Task command was rejected."));
      return;
    }
    if (published.duplicate) {
      this.send(ws, published.event);
    }
  }

  private async updatePresence(
    ws: WebSocket,
    actor: ActorCommand,
    data: Record<string, unknown>,
  ): Promise<void> {
    const state = presenceState(data.state);
    if (!state) {
      this.send(ws, this.errorEnvelope("INVALID_INPUT", "Presence is not valid."));
      return;
    }
    const opened = await this.open(actor, "room.read");
    if (opened.reason === "SUSPENDED_AGENT_DENY") {
      this.revokeSockets(actor.actorId, "SUSPENDED_AGENT_DENY");
      return;
    }
    if (opened.decision === "DENY") {
      this.send(ws, this.errorEnvelope(opened.reason, "Presence was rejected."));
      return;
    }
    const membership = await this.activeMembership(actor.orgId, actor.roomId, actor.actorId);
    if (!membership) {
      this.revokeSockets(actor.actorId, "MEMBERSHIP_LEFT");
      return;
    }
    const bound = { orgId: actor.orgId, roomId: actor.roomId };
    await this.changePresence(bound, actor.actorId, state);
  }

  private async changePresence(
    bound: BoundRoom,
    employeeId: string,
    state: Presence,
    except?: WebSocket,
  ): Promise<RoomEnvelope | null> {
    const applied = this.appendPresence(employeeId, state);
    if (!applied) {
      return null;
    }
    await this.project(bound.orgId, bound.roomId, applied);
    this.broadcast(applied.envelope, except);
    return applied.envelope;
  }

  private async publish(input: {
    orgId: string;
    roomId: string;
    type: string;
    actorType: EventActorType;
    actorId: string;
    idempotencyKey: string;
    data: RoomData;
  }): Promise<RoomMutation> {
    const applied = this.append({
      type: input.type,
      actorType: input.actorType,
      actorId: input.actorId,
      idempotencyKey: input.idempotencyKey,
      data: input.data,
    });
    if (!applied) {
      const existing = this.findIdempotent(input.actorId, input.idempotencyKey);
      return {
        ...allow(this.seq()),
        event: existing,
        duplicate: true,
      };
    }
    if (isUltraFlagEnabled(this.env, "V9_STREAMING_ENABLED")) {
      this.broadcast(applied.envelope);
      await this.project(input.orgId, input.roomId, applied);
    } else {
      await this.project(input.orgId, input.roomId, applied);
      this.broadcast(applied.envelope);
    }
    if (
      input.type === "message.created" &&
      typeof input.data.body === "string" &&
      input.data.body.length > 0
    ) {
      await this.indexRoomMessageSearch(
        input.orgId,
        input.roomId,
        applied.envelope.seq,
        input.data.body,
      );
    }
    return { ...allow(applied.envelope.seq), event: applied.envelope, duplicate: false };
  }

  private async indexRoomMessageSearch(
    orgId: string,
    roomId: string,
    seq: number,
    body: string,
  ): Promise<void> {
    try {
      await this.env.DB.prepare(
        `INSERT INTO room_message_search_index (room_id, org_id, seq, body) VALUES (?, ?, ?, ?)`,
      )
        .bind(roomId, orgId, seq, redactSecrets(body))
        .run();
    } catch {
      // Search index table may be absent in isolated legacy DO unit tests.
    }
  }

  private async open(command: ActorCommand, action: string, write = false): Promise<RoomDecision> {
    const bound = this.bound();
    if (!bound || command.orgId !== bound.orgId || command.roomId !== bound.roomId) {
      return deny("TENANT_BOUNDARY", this.seq());
    }
    if (!(await this.roomExists(bound))) {
      return deny("TENANT_BOUNDARY", 0);
    }
    this.ctx.storage.transactionSync(() => {
      this.ensureMeta(bound.orgId, bound.roomId);
    });
    const decision = await this.env.ORGANIZATION.getByName(`org:${command.orgId}`).authorize({
      orgId: command.orgId,
      actorType: command.actorType,
      actorId: command.actorId,
      action,
      writeRoomId: write ? command.roomId : null,
      resourceType: "room",
      resourceId: command.roomId,
    });
    if (decision.decision === "DENY") {
      return deny(decision.reason, this.seq());
    }
    return allow(this.seq());
  }

  private async requireMember(command: ActorCommand): Promise<RoomDecision | null> {
    if (command.actorType !== "employee") {
      return null;
    }
    const membership = await this.activeMembership(command.orgId, command.roomId, command.actorId);
    if (!membership) {
      return deny("NOT_MEMBER", this.seq());
    }
    return null;
  }

  private async roomExists(bound: BoundRoom): Promise<boolean> {
    const row = await this.env.DB.prepare(
      `SELECT id FROM rooms WHERE org_id = ? AND id = ? AND status = 'active'`,
    )
      .bind(bound.orgId, bound.roomId)
      .first<{ id: string }>();
    return row !== null;
  }

  private async taskCorrelationId(
    orgId: string,
    taskId: string,
    roomId: string,
  ): Promise<string | null> {
    const row = await this.env.DB.prepare(
      `SELECT correlation_id FROM tasks WHERE org_id = ? AND id = ? AND room_id = ?`,
    )
      .bind(orgId, taskId, roomId)
      .first<{ correlation_id: string }>();
    return row?.correlation_id || null;
  }

  private async employeeStatus(
    orgId: string,
    employeeId: string,
  ): Promise<"active" | "suspended" | null> {
    const res = await this.env.ORGANIZATION.getByName(`org:${orgId}`).employeeStatus({
      orgId,
      employeeId,
    });
    if (res.decision !== "ALLOW") {
      return null;
    }
    return res.status;
  }

  private async ensureMembersHydrated(orgId: string, roomId: string): Promise<void> {
    const synced = this.ctx.storage.sql
      .exec<{ hydrated: number }>(`SELECT hydrated FROM member_sync WHERE id = 1`)
      .toArray()[0];
    if (synced?.hydrated === 1) {
      return;
    }
    const rows = (
      await this.env.DB.prepare(
        `SELECT id, employee_id, status, joined_at, left_at
         FROM room_memberships
         WHERE org_id = ? AND room_id = ?
         ORDER BY joined_at ASC`,
      )
        .bind(orgId, roomId)
        .all<{
          id: string;
          employee_id: string;
          status: string;
          joined_at: string;
          left_at: string | null;
        }>()
    ).results;
    this.ctx.storage.transactionSync(() => {
      const again = this.ctx.storage.sql
        .exec<{ hydrated: number }>(`SELECT hydrated FROM member_sync WHERE id = 1`)
        .toArray()[0];
      if (again?.hydrated === 1) {
        return;
      }
      for (const row of rows) {
        this.upsertLocalMember(row.employee_id, row.id, row.status, row.joined_at, row.left_at);
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO member_sync (id, hydrated) VALUES (1, 1)
         ON CONFLICT(id) DO UPDATE SET hydrated = 1`,
      );
    });
  }

  private upsertLocalMember(
    employeeId: string,
    membershipId: string,
    status: string,
    joinedAt: string,
    leftAt: string | null,
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO members (employee_id, membership_id, status, joined_at, left_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(employee_id) DO UPDATE SET
         membership_id = excluded.membership_id,
         status = excluded.status,
         joined_at = excluded.joined_at,
         left_at = excluded.left_at`,
      employeeId,
      membershipId,
      status,
      joinedAt,
      leftAt,
    );
  }

  private async activeMembership(
    orgId: string,
    roomId: string,
    employeeId: string,
  ): Promise<{ id: string } | null> {
    await this.ensureMembersHydrated(orgId, roomId);
    const row = this.ctx.storage.sql
      .exec<{ membership_id: string }>(
        `SELECT membership_id FROM members WHERE employee_id = ? AND status = 'active'`,
        employeeId,
      )
      .toArray()[0];
    return row ? { id: row.membership_id } : null;
  }

  private async membership(
    orgId: string,
    roomId: string,
    employeeId: string,
  ): Promise<{ status: string } | null> {
    await this.ensureMembersHydrated(orgId, roomId);
    const row = this.ctx.storage.sql
      .exec<{ status: string }>(`SELECT status FROM members WHERE employee_id = ?`, employeeId)
      .toArray()[0];
    return row ? { status: row.status } : null;
  }

  private bound(): BoundRoom | null {
    const name = this.ctx.id.name ?? "";
    const prefix = "room:";
    if (!name.startsWith(prefix)) {
      return null;
    }
    const rest = name.slice(prefix.length);
    const splitAt = rest.indexOf(":");
    if (splitAt < 0) {
      return null;
    }
    const orgId = rest.slice(0, splitAt);
    const roomId = rest.slice(splitAt + 1);
    if (!isId(orgId, "org") || !isId(roomId, "room")) {
      return null;
    }
    return { orgId, roomId };
  }

  private ensureSchema(): void {
    const statements = [
      `CREATE TABLE IF NOT EXISTS meta (
        org_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        seq INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY,
        event_id TEXT NOT NULL,
        type TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        idempotency_key TEXT,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS events_actor_key
        ON events (actor_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS presence (
        employee_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        last_heartbeat_at_ms INTEGER NOT NULL DEFAULT 0,
        active_work_count INTEGER NOT NULL DEFAULT 0,
        delivery_mode TEXT NOT NULL DEFAULT 'stream'
      )`,
      `CREATE TABLE IF NOT EXISTS message_deliveries (
        seq INTEGER NOT NULL, event_id TEXT NOT NULL, employee_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('delivered','seen','working','done','failed')),
        detail TEXT, sla_deadline_ms INTEGER NOT NULL, sla_breached_at_ms INTEGER,
        reassigned_to TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (seq, employee_id)
      )`,
      `CREATE INDEX IF NOT EXISTS message_deliveries_sla_idx ON message_deliveries (status, sla_deadline_ms)`,
      `CREATE INDEX IF NOT EXISTS message_deliveries_emp_idx ON message_deliveries (employee_id, seq)`,
      `CREATE TABLE IF NOT EXISTS room_sla_config (id INTEGER PRIMARY KEY CHECK (id = 1), seen_sla_seconds INTEGER NOT NULL DEFAULT 30, auto_reassign INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS members (
        employee_id TEXT PRIMARY KEY,
        membership_id TEXT NOT NULL,
        status TEXT NOT NULL,
        joined_at TEXT NOT NULL,
        left_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS member_sync (
        id INTEGER PRIMARY KEY,
        hydrated INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS room_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state TEXT NOT NULL DEFAULT 'active',
        paused_by TEXT,
        paused_at TEXT,
        consecutive_agent_turns INTEGER NOT NULL DEFAULT 0,
        turn_cap_tripped_at INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS muted_agents (
        employee_id TEXT PRIMARY KEY,
        muted_by TEXT NOT NULL,
        muted_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS turn_history (turn INTEGER PRIMARY KEY, actor TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS room_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        turn_cap INTEGER NOT NULL DEFAULT 6,
        turn_cap_cooldown_ms INTEGER NOT NULL DEFAULT 600000,
        agent_rate_per_min INTEGER NOT NULL DEFAULT 20
      )`,
      `CREATE TABLE IF NOT EXISTS agent_rate_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS events_created_at_idx ON events (created_at)`,
      `CREATE INDEX IF NOT EXISTS agent_rate_events_emp_time_idx
        ON agent_rate_events (employee_id, created_at_ms)`,
      `CREATE TABLE IF NOT EXISTS room_projection_outbox (
        seq INTEGER PRIMARY KEY,
        org_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at_ms INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS incident_reads (
        id TEXT PRIMARY KEY,
        at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS room_wake_outbox (
        id TEXT PRIMARY KEY,
        lane TEXT NOT NULL,
        target_employee_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        coalesce_until_ms INTEGER NOT NULL,
        events_json TEXT NOT NULL,
        event_count INTEGER NOT NULL DEFAULT 1,
        first_seq INTEGER NOT NULL,
        last_seq INTEGER NOT NULL,
        last_event_id TEXT NOT NULL,
        last_actor_type TEXT NOT NULL,
        last_actor_id TEXT NOT NULL,
        source_bridge_id TEXT,
        email_loop_depth INTEGER NOT NULL DEFAULT 0,
	        attempts INTEGER NOT NULL DEFAULT 0,
	        delivery_status TEXT NOT NULL DEFAULT 'pending',
	        lease_until_ms INTEGER NOT NULL DEFAULT 0,
	        next_retry_at_ms INTEGER NOT NULL DEFAULT 0,
	        stream_accepted INTEGER NOT NULL DEFAULT 0,
	        queue_accepted INTEGER NOT NULL DEFAULT 0,
	        created_at_ms INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS room_wake_outbox_due_idx
        ON room_wake_outbox (coalesce_until_ms ASC)`,
      `CREATE TABLE IF NOT EXISTS room_wake_rate_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at_ms INTEGER NOT NULL
      )`,
    ];
    for (const statement of statements) {
      this.ctx.storage.sql.exec(statement);
    }
    this.ctx.storage.sql.exec(`DROP INDEX IF EXISTS room_wake_outbox_target_lane_uq`);
    this.ctx.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS room_wake_outbox_target_lane_idx
       ON room_wake_outbox (target_employee_id, lane, delivery_status)`,
    );
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ws_tickets (
        ticket_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        session_expires_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    );
    for (const alter of [
      `last_heartbeat_at_ms INTEGER NOT NULL DEFAULT 0`,
      `active_work_count INTEGER NOT NULL DEFAULT 0`,
      `delivery_mode TEXT NOT NULL DEFAULT 'stream'`,
    ]) {
      try {
        this.ctx.storage.sql.exec(`ALTER TABLE presence ADD COLUMN ${alter}`);
      } catch {
        // Upgraded.
      }
    }
    for (const alter of [
      `idle_chatter_turns INTEGER NOT NULL DEFAULT 0`,
      `productive_mission_hops INTEGER NOT NULL DEFAULT 0`,
      `breaker_reason TEXT`,
      `review_deadlock_key TEXT`,
      `review_deadlock_count INTEGER NOT NULL DEFAULT 0`,
    ]) {
      try {
        this.ctx.storage.sql.exec(`ALTER TABLE room_state ADD COLUMN ${alter}`);
      } catch {
        // Upgraded.
      }
    }
    for (const alter of [
      `autopilot_mode TEXT NOT NULL DEFAULT 'L2'`,
      `wakes_per_min_cap INTEGER NOT NULL DEFAULT 30`,
      `nervous_system_active INTEGER NOT NULL DEFAULT 0`,
    ]) {
      try {
        this.ctx.storage.sql.exec(`ALTER TABLE room_config ADD COLUMN ${alter}`);
      } catch {
        // Upgraded.
      }
    }
    for (const alter of [
      `email_loop_depth INTEGER NOT NULL DEFAULT 0`,
      `delivery_status TEXT NOT NULL DEFAULT 'pending'`,
      `lease_until_ms INTEGER NOT NULL DEFAULT 0`,
      `next_retry_at_ms INTEGER NOT NULL DEFAULT 0`,
      `stream_accepted INTEGER NOT NULL DEFAULT 0`,
      `queue_accepted INTEGER NOT NULL DEFAULT 0`,
    ]) {
      try {
        this.ctx.storage.sql.exec(`ALTER TABLE room_wake_outbox ADD COLUMN ${alter}`);
      } catch {
        // Upgraded.
      }
    }
    this.ctx.storage.sql.exec(
      `UPDATE room_wake_outbox
	       SET stream_accepted = 1, queue_accepted = 1
	       WHERE delivery_status = 'sent' AND stream_accepted = 0 AND queue_accepted = 0`,
    );
  }

  private ensureRoomStateRow(): void {
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO room_state (id, state, consecutive_agent_turns) VALUES (1, 'active', 0)`,
    );
  }

  private currentRoomState(): "active" | "paused" {
    const row = this.ctx.storage.sql
      .exec<{ state: string }>(`SELECT state FROM room_state WHERE id = 1`)
      .toArray()[0];
    return row?.state === "paused" ? "paused" : "active";
  }

  private isAgentMuted(employeeId: string): boolean {
    const row = this.ctx.storage.sql
      .exec<{ employee_id: string }>(
        `SELECT employee_id FROM muted_agents WHERE employee_id = ?`,
        employeeId,
      )
      .toArray()[0];
    return row !== undefined;
  }

  private isNervousSystemEnabled(): boolean {
    if (isUltraFlagEnabled(this.env, "AUTONOMOUS_NERVOUS_SYSTEM_ENABLED")) return true;
    const row = this.ctx.storage.sql
      .exec<{ nervous_system_active?: number }>(
        `SELECT nervous_system_active FROM room_config WHERE id = 1`,
      )
      .toArray()[0];
    return row?.nervous_system_active === 1;
  }

  private roomConfig(): {
    turnCap: number;
    turnCapCooldownMs: number;
    agentRatePerMin: number;
    autopilotMode: RoomAutopilotMode;
    wakesPerMinCap: number;
  } {
    const row = this.ctx.storage.sql
      .exec<{
        turn_cap: number;
        turn_cap_cooldown_ms: number;
        agent_rate_per_min: number;
        autopilot_mode?: string;
        wakes_per_min_cap?: number;
      }>(
        `SELECT turn_cap, turn_cap_cooldown_ms, agent_rate_per_min, autopilot_mode, wakes_per_min_cap
         FROM room_config WHERE id = 1`,
      )
      .toArray()[0];
    return {
      turnCap: row?.turn_cap ?? (this.isV7Enabled() ? 16 : 6),
      turnCapCooldownMs: row?.turn_cap_cooldown_ms ?? 600_000,
      agentRatePerMin: row?.agent_rate_per_min ?? 20,
      autopilotMode: normalizeAutopilotMode(row?.autopilot_mode ?? DEFAULT_AUTOPILOT_MODE),
      wakesPerMinCap: row?.wakes_per_min_cap ?? DEFAULT_WAKES_PER_MIN_CAP,
    };
  }

  private checkAgentRateLimit(
    employeeId: string,
    nowMs: number,
  ): { limited: boolean; retryAfterMs: number } {
    const windowStart = nowMs - 60_000;
    this.ctx.storage.sql.exec(
      `DELETE FROM agent_rate_events WHERE created_at_ms <= ?`,
      windowStart,
    );
    const rows = this.ctx.storage.sql
      .exec<{ created_at_ms: number }>(
        `SELECT created_at_ms FROM agent_rate_events WHERE employee_id = ? ORDER BY created_at_ms ASC`,
        employeeId,
      )
      .toArray();
    const limit = this.roomConfig().agentRatePerMin;
    if (rows.length >= limit) {
      const oldest = rows[0]?.created_at_ms ?? nowMs;
      return { limited: true, retryAfterMs: Math.max(1_000, oldest + 60_000 - nowMs) };
    }
    return { limited: false, retryAfterMs: 0 };
  }

  private alternatingLoop() {
    const actors = this.sqlAll<{ actor: string }>(
      "SELECT actor FROM turn_history ORDER BY turn",
    ).map((row) => row.actor);
    return (
      actors.length === 6 &&
      actors[0] !== actors[1] &&
      actors.every((actor, i) => actor === actors[i % 2])
    );
  }

  private readTurns(nowMs: number): RoomAutopilotStatus {
    this.ensureRoomStateRow();
    const { turnCap, turnCapCooldownMs, autopilotMode, wakesPerMinCap } = this.roomConfig();
    const idleChatCap = AUTOPILOT_IDLE_CHAT_CAP[autopilotMode];
    const missionHopCap = AUTOPILOT_MISSION_HOP_CAP[autopilotMode];
    const row = this.ctx.storage.sql
      .exec<{
        consecutive_agent_turns: number;
        turn_cap_tripped_at: number | null;
        idle_chatter_turns: number;
        productive_mission_hops: number;
        breaker_reason: string | null;
        review_deadlock_count: number;
      }>(
        `SELECT consecutive_agent_turns, turn_cap_tripped_at, idle_chatter_turns,
                productive_mission_hops, breaker_reason, review_deadlock_count
         FROM room_state WHERE id = 1`,
      )
      .one();
    let turns = row.consecutive_agent_turns;
    let idleChatter = row.idle_chatter_turns;
    let missionHops = row.productive_mission_hops;
    let tripped = row.turn_cap_tripped_at;
    let breakerReason = row.breaker_reason;
    let reviewDeadlocks = row.review_deadlock_count;
    if (tripped !== null && nowMs - tripped >= turnCapCooldownMs) {
      this.resetTurnCap();
      turns = 0;
      idleChatter = 0;
      missionHops = 0;
      tripped = null;
      breakerReason = null;
      reviewDeadlocks = 0;
    }
    if (this.isNervousSystemEnabled()) {
      if (tripped === null) {
        if (reviewDeadlocks >= REVIEW_DEADLOCK_THRESHOLD) {
          tripped = nowMs;
          breakerReason = "REVIEW_DEADLOCK";
        } else if (idleChatter >= idleChatCap) {
          tripped = nowMs;
          breakerReason = "IDLE_CHAT_LOOP";
        } else if (missionHops >= missionHopCap) {
          tripped = nowMs;
          breakerReason = "TURN_CAP";
        }
        if (tripped !== null) {
          this.ctx.storage.sql.exec(
            `UPDATE room_state SET turn_cap_tripped_at = ?, breaker_reason = ? WHERE id = 1`,
            tripped,
            breakerReason,
          );
        }
      }
      return {
        turn_cap: turnCap,
        turns,
        reason:
          tripped === null
            ? null
            : (breakerReason ?? (this.alternatingLoop() ? "AGENT_LOOP" : "TURN_CAP")),
        cooldown_until:
          tripped === null ? null : new Date(tripped + turnCapCooldownMs).toISOString(),
        autopilot_mode: autopilotMode,
        idle_chatter_turns: idleChatter,
        idle_chat_cap: idleChatCap,
        productive_mission_hops: missionHops,
        mission_hop_cap: missionHopCap,
        wakes_per_min_cap: wakesPerMinCap,
        review_deadlock_count: reviewDeadlocks,
      };
    }
    if (tripped === null && turns >= turnCap) {
      tripped = nowMs;
      this.ctx.storage.sql.exec("UPDATE room_state SET turn_cap_tripped_at=? WHERE id=1", tripped);
    }
    return {
      turn_cap: turnCap,
      turns,
      reason: tripped === null ? null : this.alternatingLoop() ? "AGENT_LOOP" : "TURN_CAP",
      cooldown_until: tripped === null ? null : new Date(tripped + turnCapCooldownMs).toISOString(),
      autopilot_mode: autopilotMode,
      idle_chatter_turns: idleChatter,
      idle_chat_cap: idleChatCap,
      productive_mission_hops: missionHops,
      mission_hop_cap: missionHopCap,
      wakes_per_min_cap: wakesPerMinCap,
      review_deadlock_count: reviewDeadlocks,
    };
  }

  private recordAgentMessageMetrics(
    employeeId: string,
    nowMs: number,
    progressSignal = false,
  ): boolean {
    this.ensureRoomStateRow();
    this.ctx.storage.sql.exec(
      `INSERT INTO agent_rate_events (employee_id, created_at_ms) VALUES (?, ?)`,
      employeeId,
      nowMs,
    );
    const config = this.roomConfig();
    const row = this.ctx.storage.sql
      .exec<{
        consecutive_agent_turns: number;
        idle_chatter_turns: number;
        productive_mission_hops: number;
      }>(
        `SELECT consecutive_agent_turns, idle_chatter_turns, productive_mission_hops
         FROM room_state WHERE id = 1`,
      )
      .toArray()[0];
    const nextTurns = (row?.consecutive_agent_turns ?? 0) + 1;

    if (this.isNervousSystemEnabled()) {
      const idleCap = AUTOPILOT_IDLE_CHAT_CAP[config.autopilotMode];
      const missionCap = AUTOPILOT_MISSION_HOP_CAP[config.autopilotMode];
      if (progressSignal) {
        const nextHops = (row?.productive_mission_hops ?? 0) + 1;
        this.ctx.storage.sql.exec("DELETE FROM turn_history");
        const hitCap = nextHops >= missionCap;
        this.ctx.storage.sql.exec(
          `UPDATE room_state
           SET consecutive_agent_turns = ?,
               idle_chatter_turns = 0,
               productive_mission_hops = ?,
               turn_cap_tripped_at = ?,
               breaker_reason = ?
           WHERE id = 1`,
          nextTurns,
          nextHops,
          hitCap ? nowMs : null,
          hitCap ? "TURN_CAP" : null,
        );
        return hitCap;
      }
      const nextIdle = (row?.idle_chatter_turns ?? 0) + 1;
      this.ctx.storage.sql.exec("DELETE FROM turn_history WHERE turn <= ?", nextTurns - 6);
      this.ctx.storage.sql.exec(
        "INSERT INTO turn_history(turn,actor) VALUES (?,?)",
        nextTurns,
        employeeId,
      );
      const hitIdle = nextIdle >= idleCap;
      const hitLoop = this.alternatingLoop();
      const trippedAt = hitIdle || hitLoop ? nowMs : null;
      const reason = hitIdle ? "IDLE_CHAT_LOOP" : hitLoop ? "AGENT_LOOP" : null;
      this.ctx.storage.sql.exec(
        `UPDATE room_state
         SET consecutive_agent_turns = ?,
             idle_chatter_turns = ?,
             turn_cap_tripped_at = ?,
             breaker_reason = ?
         WHERE id = 1`,
        nextTurns,
        nextIdle,
        trippedAt,
        reason,
      );
      return trippedAt !== null;
    }

    this.ctx.storage.sql.exec("DELETE FROM turn_history WHERE turn <= ?", nextTurns - 6);
    this.ctx.storage.sql.exec(
      "INSERT INTO turn_history(turn,actor) VALUES (?,?)",
      nextTurns,
      employeeId,
    );
    const trippedAt = nextTurns >= config.turnCap || this.alternatingLoop() ? nowMs : null;
    this.ctx.storage.sql.exec(
      `UPDATE room_state SET consecutive_agent_turns = ?, turn_cap_tripped_at = ? WHERE id = 1`,
      nextTurns,
      trippedAt,
    );
    return trippedAt !== null;
  }

  private resetTurnCap(): void {
    this.ctx.storage.sql.exec("DELETE FROM turn_history");
    this.ensureRoomStateRow();
    this.ctx.storage.sql.exec(
      `UPDATE room_state
       SET consecutive_agent_turns = 0,
           idle_chatter_turns = 0,
           productive_mission_hops = 0,
           review_deadlock_key = NULL,
           review_deadlock_count = 0,
           breaker_reason = NULL,
           turn_cap_tripped_at = NULL
       WHERE id = 1`,
    );
  }

  private ensureMeta(orgId: string, roomId: string): void {
    const row = this.ctx.storage.sql.exec(`SELECT seq FROM meta LIMIT 1`).toArray()[0];
    if (row) {
      return;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO meta (org_id, room_id, seq) VALUES (?, ?, 0)`,
      orgId,
      roomId,
    );
  }

  private seq(): number {
    const row = this.ctx.storage.sql
      .exec<{ seq: number }>(`SELECT seq FROM meta LIMIT 1`)
      .toArray()[0];
    return row?.seq ?? 0;
  }

  private append(input: {
    type: string;
    actorType: EventActorType;
    actorId: string;
    idempotencyKey: string | null;
    data: RoomData;
  }): AppliedEvent | null {
    let applied: AppliedEvent | null = null;
    this.ctx.storage.transactionSync(() => {
      const bound = this.bound();
      if (!bound) {
        return;
      }
      this.ensureMeta(bound.orgId, bound.roomId);
      if (input.idempotencyKey) {
        const existing = this.findIdempotent(input.actorId, input.idempotencyKey);
        if (existing) {
          return;
        }
      }
      // Count only durable, non-duplicate messages, before projection can yield.
      // Only verified DO state mutations via recordMissionProgress() reset idle_chatter_turns (H6).
      if (input.type === "message.created") {
        if (input.actorType === "employee") {
          if (this.recordAgentMessageMetrics(input.actorId, Date.now(), false))
            input.data.agent_turn_paused = true;
        } else if (input.actorType === "human" || input.data.bridge_allow_agent_trigger === true)
          this.resetTurnCap();
      }
      const next = this.seq() + 1;
      const eventId = createId("evt");
      const at = new Date().toISOString();
      this.ctx.storage.sql.exec(
        `INSERT INTO events (
           seq, event_id, type, actor_type, actor_id, idempotency_key, body, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        next,
        eventId,
        input.type,
        input.actorType,
        input.actorId,
        input.idempotencyKey,
        JSON.stringify(input.data),
        at,
      );
      this.ctx.storage.sql.exec(`UPDATE meta SET seq = ?`, next);
      this.ctx.storage.sql.exec(
        `INSERT INTO room_projection_outbox (seq, org_id, room_id, updated_at, attempts, next_retry_at_ms)
         VALUES (?, ?, ?, ?, 0, 0)`,
        next,
        bound.orgId,
        bound.roomId,
        at,
      );
      applied = {
        envelope: envelope(input.type, eventId, next, input.data),
      };
    });
    return applied;
  }

  private appendPresence(employeeId: string, state: Presence): AppliedEvent | null {
    let applied: AppliedEvent | null = null;
    this.ctx.storage.transactionSync(() => {
      const bound = this.bound();
      if (!bound) {
        return;
      }
      this.ensureMeta(bound.orgId, bound.roomId);
      const current = this.ctx.storage.sql
        .exec<{ state: string }>(`SELECT state FROM presence WHERE employee_id = ?`, employeeId)
        .toArray()[0];
      if (current?.state === state) {
        return;
      }
      const next = this.seq() + 1;
      const eventId = createId("evt");
      const at = new Date().toISOString();
      const data = { employee_id: employeeId, state, at };
      this.ctx.storage.sql.exec(
        `INSERT INTO presence (employee_id, state) VALUES (?, ?)
         ON CONFLICT(employee_id) DO UPDATE SET state = excluded.state`,
        employeeId,
        state,
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO events (
           seq, event_id, type, actor_type, actor_id, idempotency_key, body, created_at
         ) VALUES (?, ?, 'presence.updated', 'employee', ?, NULL, ?, ?)`,
        next,
        eventId,
        employeeId,
        JSON.stringify(data),
        at,
      );
      this.ctx.storage.sql.exec(`UPDATE meta SET seq = ?`, next);
      this.ctx.storage.sql.exec(
        `INSERT INTO room_projection_outbox (seq, org_id, room_id, updated_at, attempts, next_retry_at_ms)
         VALUES (?, ?, ?, ?, 0, 0)`,
        next,
        bound.orgId,
        bound.roomId,
        at,
      );
      applied = {
        envelope: envelope("presence.updated", eventId, next, data),
      };
    });
    return applied;
  }

  private findIdempotent(actorId: string, key: string): RoomEnvelope | null {
    const row = this.ctx.storage.sql
      .exec<StoredEvent>(
        `SELECT seq, event_id, type, body FROM events
         WHERE actor_id = ? AND idempotency_key = ?`,
        actorId,
        key,
      )
      .toArray()[0];
    if (!row) {
      return null;
    }
    return envelope(row.type, row.event_id, row.seq, parseData(row.body));
  }

  private replay(afterSeq: number, minCreatedAt?: string): RoomEnvelope[] | null {
    const rows = this.ctx.storage.sql
      .exec<StoredEvent>(
        `SELECT seq, event_id, type, body, created_at FROM events
         WHERE seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
        afterSeq,
        MAX_REPLAY + 1,
      )
      .toArray();
    if (rows.length > MAX_REPLAY) {
      return null;
    }
    return rows
      .filter((row) => !minCreatedAt || !row.created_at || row.created_at >= minCreatedAt)
      .map((row) => envelope(row.type, row.event_id, row.seq, parseData(row.body)));
  }

  private async projectRoomSequence(
    orgId: string,
    roomId: string,
    seq: number,
    updatedAt: string,
  ): Promise<void> {
    await this.env.DB.prepare(
      `INSERT INTO room_sequences (org_id, room_id, seq, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(org_id, room_id) DO UPDATE SET
         seq = MAX(room_sequences.seq, excluded.seq),
         updated_at = CASE
           WHEN excluded.seq >= room_sequences.seq THEN excluded.updated_at
           ELSE room_sequences.updated_at
         END`,
    )
      .bind(orgId, roomId, seq, updatedAt)
      .run();
  }

  private async project(orgId: string, roomId: string, applied: AppliedEvent): Promise<void> {
    const now = Date.now();
    try {
      await this.projectRoomSequence(
        orgId,
        roomId,
        applied.envelope.seq,
        new Date(now).toISOString(),
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM room_projection_outbox WHERE seq <= ?`,
        applied.envelope.seq,
      );
    } catch (error) {
      this.ctx.storage.sql.exec(
        `UPDATE room_projection_outbox
         SET attempts = attempts + 1, next_retry_at_ms = ?
         WHERE seq = ?`,
        now + 1_000,
        applied.envelope.seq,
      );
      await this.refreshAuthAlarm();
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "room.projection_deferred",
          org_id: orgId,
          room_id: roomId,
          seq: applied.envelope.seq,
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  private readAfter(sinceSeq: number, maxEvents: number): RoomEnvelope[] {
    const rows = this.ctx.storage.sql
      .exec<StoredEvent>(
        `SELECT seq, event_id, type, body FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
        sinceSeq,
        maxEvents,
      )
      .toArray();
    return rows.map((row) => envelope(row.type, row.event_id, row.seq, parseData(row.body)));
  }

  private touchPresence(employeeId: string, state: Presence): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO presence (employee_id, state, last_heartbeat_at_ms) VALUES (?, ?, ?)
       ON CONFLICT(employee_id) DO UPDATE SET state = excluded.state, last_heartbeat_at_ms = excluded.last_heartbeat_at_ms`,
      employeeId,
      state,
      Date.now(),
    );
  }

  private readSlaConfig() {
    const r = this.sqlAll<{ seen_sla_seconds: number; auto_reassign: number }>(
      `SELECT seen_sla_seconds, auto_reassign FROM room_sla_config WHERE id = 1`,
    )[0];
    return { seenSlaSeconds: r?.seen_sla_seconds ?? 30, autoReassign: r?.auto_reassign ?? 0 };
  }

  private readDeliveries(filter: {
    seq?: number | null;
    limit: number;
    employeeId?: string | null;
  }): RoomDeliveryRecord[] {
    const sql = `SELECT seq, event_id, employee_id, status, detail, sla_deadline_ms, sla_breached_at_ms, reassigned_to, updated_at FROM message_deliveries WHERE (?1 IS NULL OR seq = ?1) AND (?3 IS NULL OR employee_id = ?3) ORDER BY seq DESC, employee_id ASC LIMIT ?2`;
    const rows = this.sqlAll<{
      seq: number;
      event_id: string;
      employee_id: string;
      status: DeliveryStatus;
      detail: string | null;
      sla_deadline_ms: number;
      sla_breached_at_ms: number | null;
      reassigned_to: string | null;
      updated_at: string;
    }>(
      sql,
      typeof filter.seq === "number" ? filter.seq : null,
      filter.limit,
      typeof filter.employeeId === "string" && isId(filter.employeeId, "emp")
        ? filter.employeeId
        : null,
    );
    return rows.map((r) => ({
      seq: r.seq,
      eventId: r.event_id,
      employeeId: r.employee_id,
      status: r.status,
      detail: r.detail,
      slaDeadlineAt: r.sla_deadline_ms > 0 ? new Date(r.sla_deadline_ms).toISOString() : null,
      slaBreachedAt:
        r.sla_breached_at_ms !== null ? new Date(r.sla_breached_at_ms).toISOString() : null,
      reassignedTo: r.reassigned_to,
      updatedAt: r.updated_at,
    }));
  }

  private async recordInitialDeliveries(
    orgId: string,
    roomId: string,
    event: RoomEnvelope,
    targets: string[],
    nowMs: number,
  ): Promise<void> {
    if (targets.length === 0) return;
    const [modeMap, presRows] = await Promise.all([
      this.loadParticipantModes(orgId, roomId),
      Promise.resolve(
        this.sqlAll<{ employee_id: string; state: string }>(
          `SELECT employee_id, state FROM presence`,
        ),
      ),
    ]);
    const presMap = new Map(presRows.map((p) => [p.employee_id, p.state]));
    const slaMs = this.readSlaConfig().seenSlaSeconds * 1000;
    const at = new Date(nowMs).toISOString();
    const sql = `INSERT OR IGNORE INTO message_deliveries (seq, event_id, employee_id, status, detail, sla_deadline_ms, updated_at) VALUES (?, ?, ?, 'delivered', NULL, ?, ?)`;
    const batchRecipients: Array<{
      employee_id: string;
      status: "delivered";
      sla_deadline_at: string | null;
    }> = [];
    this.ctx.storage.transactionSync(() => {
      for (const empId of targets) {
        const mode = modeMap.get(empId) ?? "stream";
        const state = presMap.get(empId) ?? "offline";
        const trackSla = mode !== "manual" && mode !== "hosted_runner" && state !== "offline";
        const deadlineMs = trackSla ? nowMs + slaMs : 0;
        const deadlineAt = trackSla ? new Date(deadlineMs).toISOString() : null;
        this.ctx.storage.sql.exec(sql, event.seq, event.event_id, empId, deadlineMs, at);
        batchRecipients.push({
          employee_id: empId,
          status: "delivered",
          sla_deadline_at: deadlineAt,
        });
      }
    });
    if (isUltraFlagEnabled(this.env, "V9_STREAMING_ENABLED")) {
      this.broadcastRaw({
        v: 1,
        type: "deliveries.batch_created",
        seq: event.seq,
        event_id: event.event_id,
        ts: at,
        data: {
          room_id: roomId,
          target_seq: event.seq,
          target_event_id: event.event_id,
          status: "delivered",
          recipients: batchRecipients,
        },
      });
    } else {
      for (const recipient of batchRecipients) {
        this.emitDelivery(event.seq, event.event_id, recipient.employee_id, "delivered", {
          sla_deadline_at: recipient.sla_deadline_at,
          at,
        });
      }
    }
    await this.refreshAuthAlarm();
  }

  private async enqueueAgentWakes(
    orgId: string,
    roomId: string,
    targets: string[],
    seq: number,
    eventId: string,
    actorType: EventActorType,
    actorId: string,
    body: string,
    options?: {
      sourceBridgeId?: string;
      allowAgentWakes?: boolean;
      includeBridges?: boolean;
      threadId?: string | null;
      triggerMessageId?: string | null;
      includeMcpEvents?: boolean;
      mentionTargets?: readonly string[];
      mcpTargetEmployeeIds?: readonly string[];
      mcpEventType?: string;
      mcpEventData?: RoomData;
      emailLoopDepth?: number;
    },
  ): Promise<boolean> {
    const v7Enabled = this.isV7Enabled();
    const mcpEventsEnabled =
      v7Enabled ||
      isUltraFlagEnabled(this.env, "V11_MCP_2_CIMD_ENABLED") ||
      isUltraFlagEnabled(this.env, "V11_KNOCK_PAIR_ENABLED");
    if (!this.env.AGENT_DELIVERY || (!v7Enabled && !mcpEventsEnabled)) {
      return false;
    }
    try {
      const wantBridges = v7Enabled && options?.includeBridges !== false && body.trim().length > 0;
      const wantWakes = v7Enabled && options?.allowAgentWakes !== false && targets.length > 0;
      const wantMcpEvents =
        mcpEventsEnabled &&
        options?.allowAgentWakes !== false &&
        options?.includeMcpEvents === true &&
        Boolean(this.env.DB);
      if (!wantBridges && !wantWakes && !wantMcpEvents) {
        return false;
      }

      const targetChunks: string[][] = [];
      if (wantWakes) {
        for (let i = 0; i < targets.length; i += 90) {
          targetChunks.push(targets.slice(i, i + 90));
        }
      }

      const [bridgesRes, pushChunks, runnerChunks, starterChunks, emailChunks] = await Promise.all([
        wantBridges
          ? this.env.DB.prepare(
              `SELECT b.id, b.employee_id
               FROM chat_app_bridges b
               JOIN employees e
                 ON e.org_id = b.org_id AND e.id = b.employee_id
                AND e.status = 'active' AND e.display_name != '[deleted]'
               JOIN room_memberships m
                 ON m.org_id = b.org_id AND m.room_id = b.room_id AND m.employee_id = b.employee_id
                AND m.status = 'active'
               WHERE b.org_id = ? AND b.room_id = ? AND b.status = 'active'
               LIMIT 20`,
            )
              .bind(orgId, roomId)
              .all<{ id: string; employee_id: string }>()
          : Promise.resolve({ results: [] as Array<{ id: string; employee_id: string }> }),
        wantWakes
          ? Promise.all(
              targetChunks.map((chunk) => {
                const ph = chunk.map(() => "?").join(",");
                return this.env.DB.prepare(
                  `SELECT id, employee_id FROM agent_push_targets WHERE org_id = ? AND status = 'active' AND employee_id IN (${ph})`,
                )
                  .bind(orgId, ...chunk)
                  .all<{ id: string; employee_id: string }>();
              }),
            )
          : Promise.resolve([] as Array<{ results?: Array<{ id: string; employee_id: string }> }>),
        wantWakes
          ? Promise.all(
              targetChunks.map((chunk) => {
                const ph = chunk.map(() => "?").join(",");
                return this.env.DB.prepare(
                  `SELECT employee_id FROM hosted_agent_runners WHERE org_id = ? AND status = 'active' AND employee_id IN (${ph})`,
                )
                  .bind(orgId, ...chunk)
                  .all<{ employee_id: string }>();
              }),
            )
          : Promise.resolve([] as Array<{ results?: Array<{ employee_id: string }> }>),
        wantWakes && isUltraFlagEnabled(this.env, "V9_STARTER_AGENT_ENABLED")
          ? Promise.all(
              targetChunks.map((chunk) => {
                const ph = chunk.map(() => "?").join(",");
                return this.env.DB.prepare(
                  `SELECT employee_id FROM v9_starter_agent_bindings
                   WHERE org_id = ? AND room_id = ? AND status = 'active' AND employee_id IN (${ph})`,
                )
                  .bind(orgId, roomId, ...chunk)
                  .all<{ employee_id: string }>()
                  .catch(() => ({ results: [] as Array<{ employee_id: string }> }));
              }),
            )
          : Promise.resolve([] as Array<{ results?: Array<{ employee_id: string }> }>),
        wantWakes && isUltraFlagEnabled(this.env, "V11_EMAIL_ROOM_BRIDGE_ENABLED")
          ? Promise.all(
              targetChunks.map((chunk) => {
                const ph = chunk.map(() => "?").join(",");
                return this.env.DB.prepare(
                  `SELECT c.id, c.employee_id
                   FROM v11_room_email_channels c
                   JOIN room_memberships m
                     ON m.org_id = c.org_id AND m.room_id = c.room_id
                    AND m.employee_id = c.employee_id AND m.status = 'active'
                   WHERE c.org_id = ? AND c.room_id = ? AND c.status = 'active'
                     AND c.direction IN ('outbound', 'bidirectional')
                     AND c.employee_id IN (${ph})`,
                )
                  .bind(orgId, roomId, ...chunk)
                  .all<{ id: string; employee_id: string }>()
                  .catch(() => ({ results: [] as Array<{ id: string; employee_id: string }> }));
              }),
            )
          : Promise.resolve([] as Array<{ results?: Array<{ id: string; employee_id: string }> }>),
      ]);

      const jobs: unknown[] = [];

      for (const b of bridgesRes.results ?? []) {
        if (actorType === "employee" && b.employee_id === actorId) continue;
        if (options?.sourceBridgeId && b.id === options.sourceBridgeId) continue;
        jobs.push({
          kind: "v7_chat_bridge_outbound",
          org_id: orgId,
          room_id: roomId,
          bridge_id: b.id,
          employee_id: b.employee_id,
          seq,
          event_id: eventId,
          actor_type: actorType,
          actor_id: actorId,
          body: body.slice(0, 1800),
          attempt: 1,
        });
      }

      const mentionSet = new Set(options?.mentionTargets ?? []);
      const pushRows = pushChunks.flatMap((res) => res.results ?? []);
      const pushDeliveryIds = await Promise.all(
        pushRows.map(async (t) => `whd_${(await sha256Hex(`${eventId}:${t.id}`)).slice(0, 24)}`),
      );
      for (let idx = 0; idx < pushRows.length; idx += 1) {
        const t = pushRows[idx]!;
        const isMentioned = mentionSet.has(t.employee_id);
        jobs.push({
          kind: "v7_push_delivery",
          job_kind: "agent_push",
          org_id: orgId,
          target_id: t.id,
          delivery_id: pushDeliveryIds[idx]!,
          event_id: eventId,
          event_type: isMentioned ? "room.message.mentioned" : "room.message.created",
          room_id: roomId,
          seq,
          employee_id: t.employee_id,
          payload: {
            room_id: roomId,
            seq,
            actor_type: actorType,
            actor_id: actorId,
            body: body.slice(0, 1000),
            mentioned: isMentioned,
          },
          attempt: 1,
        });
      }

      const queuedRunnerIds = new Set<string>();
      for (const r of runnerChunks.flatMap((res) => res.results ?? [])) {
        queuedRunnerIds.add(r.employee_id);
        jobs.push({
          kind: "v7_hosted_runner",
          org_id: orgId,
          room_id: roomId,
          employee_id: r.employee_id,
          trigger_seq: seq,
          trigger_event_id: eventId,
          actor_type: actorType,
          actor_id: actorId,
          body: body.slice(0, 1500),
          attempt: 1,
          ...(options?.threadId ? { thread_id: options.threadId } : {}),
          ...(options?.triggerMessageId ? { trigger_message_id: options.triggerMessageId } : {}),
        });
      }

      for (const s of starterChunks.flatMap((res) => res.results ?? [])) {
        if (queuedRunnerIds.has(s.employee_id)) continue;
        queuedRunnerIds.add(s.employee_id);
        jobs.push({
          kind: "v7_hosted_runner",
          org_id: orgId,
          room_id: roomId,
          employee_id: s.employee_id,
          trigger_seq: seq,
          trigger_event_id: eventId,
          actor_type: actorType,
          actor_id: actorId,
          body: body.slice(0, 1500),
          attempt: 1,
          ...(options?.threadId ? { thread_id: options.threadId } : {}),
          ...(options?.triggerMessageId ? { trigger_message_id: options.triggerMessageId } : {}),
        });
      }

      const emailLoopDepth =
        typeof options?.emailLoopDepth === "number" &&
        Number.isInteger(options.emailLoopDepth) &&
        options.emailLoopDepth >= 0
          ? options.emailLoopDepth
          : 0;
      for (const ch of emailChunks.flatMap((res) => res.results ?? [])) {
        if (actorType === "employee" && ch.employee_id === actorId) continue;
        jobs.push({
          kind: "v11_email_room_wake",
          org_id: orgId,
          room_id: roomId,
          channel_id: ch.id,
          employee_id: ch.employee_id,
          trigger_seq: seq,
          event_id: eventId,
          actor_type: actorType,
          actor_id: actorId,
          body: body.slice(0, 1500),
          loop_depth: emailLoopDepth,
          attempt: 1,
        });
      }

      if (wantMcpEvents) {
        const mcpSubsRes = await this.env.DB.prepare(
          `SELECT s.id, s.employee_id, s.events_json
           FROM v11_mcp_event_subscriptions s
           JOIN organizations o
             ON o.id = s.org_id AND o.status = 'active'
           JOIN rooms r
             ON r.org_id = s.org_id AND r.id = s.room_id AND r.status = 'active'
           JOIN employees e
             ON e.org_id = s.org_id AND e.id = s.employee_id
            AND e.status = 'active' AND e.display_name != '[deleted]'
           JOIN room_memberships m
             ON m.org_id = s.org_id AND m.room_id = s.room_id AND m.employee_id = s.employee_id
            AND m.status = 'active'
           WHERE s.org_id = ? AND s.room_id = ? AND s.status = 'active' AND s.refresh_before > ?
           ORDER BY s.created_at ASC
           LIMIT 200`,
        )
          .bind(orgId, roomId, new Date().toISOString())
          .all<{ id: string; employee_id: string; events_json: string }>()
          .catch(() => ({
            results: [] as Array<{ id: string; employee_id: string; events_json: string }>,
          }));
        const mcpSubs = mcpSubsRes.results ?? [];
        if (mcpSubs.length > 0) {
          let isSpeculative = false;
          try {
            const specRow = await this.env.DB.prepare(
              `WITH RECURSIVE branch_chain(room_id, parent_room_id, branch_mode, status, depth) AS (
                 SELECT b.branch_room_id, b.parent_room_id, b.branch_mode, b.status, 0 AS depth
                 FROM v10_room_branches b
                 WHERE b.org_id = ? AND b.branch_room_id = ?
                 UNION ALL
                 SELECT b.branch_room_id, b.parent_room_id, b.branch_mode, b.status, c.depth + 1
                 FROM v10_room_branches b
                 JOIN branch_chain c ON b.branch_room_id = c.parent_room_id
                 WHERE b.org_id = ? AND c.depth < 16
               )
               SELECT 1 AS ok FROM branch_chain
               WHERE branch_mode = 'speculative' AND status = 'active'
               LIMIT 1`,
            )
              .bind(orgId, roomId, orgId)
              .first<{ ok: number }>();
            isSpeculative = specRow?.ok === 1;
          } catch {
            isSpeculative = true;
            console.warn("mcp_events.branch_check_unavailable");
          }
          if (!isSpeculative) {
            const payloadJson = JSON.stringify({
              room_id: roomId,
              seq,
              event_id: eventId,
              actor_type: actorType,
              actor_id: actorId,
              body: body.slice(0, 1500),
              ...(options?.mcpEventData ?? {}),
              ...(options?.threadId ? { thread_id: options.threadId } : {}),
            });
            let mcpQueued = 0;
            const mcpTargetSet = options?.mcpTargetEmployeeIds
              ? new Set(options.mcpTargetEmployeeIds)
              : null;
            for (const sub of mcpSubs) {
              if (mcpQueued >= 50) break;
              if (actorType === "employee" && sub.employee_id === actorId) continue;
              if (mcpTargetSet && !mcpTargetSet.has(sub.employee_id)) continue;
              let subscribed: string[] = [];
              try {
                const parsed: unknown = JSON.parse(sub.events_json);
                if (Array.isArray(parsed)) {
                  subscribed = parsed.filter((item): item is string => typeof item === "string");
                }
              } catch {
                subscribed = [];
              }
              const customEvent = options?.mcpEventType;
              if (customEvent && subscribed.includes(customEvent)) {
                jobs.push({
                  kind: "v11_mcp_event_delivery",
                  org_id: orgId,
                  room_id: roomId,
                  employee_id: sub.employee_id,
                  subscription_id: sub.id,
                  event_id: eventId,
                  event_type: customEvent,
                  payload_json: payloadJson,
                  attempt: 1,
                });
                mcpQueued += 1;
              }
              if (
                mentionSet.has(sub.employee_id) &&
                subscribed.includes("room.message.mentioned")
              ) {
                jobs.push({
                  kind: "v11_mcp_event_delivery",
                  org_id: orgId,
                  room_id: roomId,
                  employee_id: sub.employee_id,
                  subscription_id: sub.id,
                  event_id: eventId,
                  event_type: "room.message.mentioned",
                  payload_json: payloadJson,
                  attempt: 1,
                });
                mcpQueued += 1;
              }
              if (
                mcpQueued < 50 &&
                !customEvent &&
                !options?.threadId &&
                subscribed.includes("room.message.created")
              ) {
                jobs.push({
                  kind: "v11_mcp_event_delivery",
                  org_id: orgId,
                  room_id: roomId,
                  employee_id: sub.employee_id,
                  subscription_id: sub.id,
                  event_id: eventId,
                  event_type: "room.message.created",
                  payload_json: payloadJson,
                  attempt: 1,
                });
                mcpQueued += 1;
              }
            }
          }
        }
      }

      if (jobs.length === 0) return false;

      const queue = this.env.AGENT_DELIVERY;
      const hasSendBatch = typeof (queue as { sendBatch?: unknown }).sendBatch === "function";
      for (let i = 0; i < jobs.length; i += 100) {
        const chunk = jobs.slice(i, i + 100);
        if (hasSendBatch) {
          await queue.sendBatch(chunk.map((msg) => ({ body: msg })));
        } else {
          for (const msg of chunk) {
            await queue.send(msg);
          }
        }
      }
      return true;
    } catch (error) {
      throw error;
    }
  }

  private enqueueWakeOutbox(input: {
    orgId: string;
    roomId: string;
    targets: string[];
    mentionTargets: string[];
    seq: number;
    eventId: string;
    actorType: string;
    actorId: string;
    body: string;
    nowMs: number;
    eventType?: string;
    sourceBridgeId?: string;
    emailLoopDepth?: number;
  }): void {
    const mentionSet = new Set(input.mentionTargets);
    const at = new Date(input.nowMs).toISOString();
    const emailLoopDepth =
      typeof input.emailLoopDepth === "number" &&
      Number.isInteger(input.emailLoopDepth) &&
      input.emailLoopDepth > 0
        ? input.emailLoopDepth
        : 0;
    this.ctx.storage.transactionSync(() => {
      for (const targetEmp of input.targets) {
        if (input.actorType === "employee" && targetEmp === input.actorId) continue;
        if (this.isAgentMuted(targetEmp)) continue;
        const mentioned = mentionSet.has(targetEmp);
        const lane: WakeLane = classifyWakeLane({
          mentioned,
          ...(input.eventType ? { eventType: input.eventType } : {}),
          actorType: input.actorType,
        });
        const newItem: WakeOutboxEventItem = {
          seq: input.seq,
          event_id: input.eventId,
          actor_type: input.actorType,
          actor_id: input.actorId,
          body: input.body.slice(0, 800),
          mentioned,
          at,
        };
        let existing = this.ctx.storage.sql
          .exec<{
            id: string;
            events_json: string;
            event_count: number;
            email_loop_depth: number;
          }>(
            `SELECT id, events_json, event_count, email_loop_depth
             FROM room_wake_outbox
             WHERE target_employee_id = ? AND lane = ?
               AND delivery_status = 'pending'
               AND stream_accepted = 0 AND queue_accepted = 0
               AND lease_until_ms = 0
             ORDER BY created_at_ms DESC
             LIMIT 1`,
            targetEmp,
            lane,
          )
          .toArray()[0];
        if (existing) {
          let list: WakeOutboxEventItem[] = [];
          try {
            const parsed = JSON.parse(existing.events_json) as unknown;
            if (Array.isArray(parsed)) list = parsed as WakeOutboxEventItem[];
          } catch {
            list = [];
          }
          if (list.length < 25) list.push(newItem);
          this.ctx.storage.sql.exec(
            `UPDATE room_wake_outbox
             SET events_json = ?,
                 event_count = ?,
                 last_seq = ?,
                 last_event_id = ?,
                 last_actor_type = ?,
                 last_actor_id = ?,
                 email_loop_depth = ?
             WHERE id = ?`,
            JSON.stringify(list),
            existing.event_count + 1,
            input.seq,
            input.eventId,
            input.actorType,
            input.actorId,
            Math.max(existing.email_loop_depth ?? 0, emailLoopDepth),
            existing.id,
          );
        } else {
          const coalesceUntilMs = input.nowMs + WAKE_COALESCE_WINDOW_MS[lane];
          this.ctx.storage.sql.exec(
            `INSERT INTO room_wake_outbox (
               id, lane, target_employee_id, org_id, room_id, coalesce_until_ms,
               events_json, event_count, first_seq, last_seq, last_event_id,
               last_actor_type, last_actor_id, source_bridge_id, email_loop_depth, attempts, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
            createId("evt"),
            lane,
            targetEmp,
            input.orgId,
            input.roomId,
            coalesceUntilMs,
            JSON.stringify([newItem]),
            input.seq,
            input.seq,
            input.eventId,
            input.actorType,
            input.actorId,
            input.sourceBridgeId ?? null,
            emailLoopDepth,
            input.nowMs,
          );
        }
      }
    });
  }

  private consumeRoomWakeBudget(nowMs: number): boolean {
    const cap = this.roomConfig().wakesPerMinCap;
    const cutoff = nowMs - 60_000;
    this.ctx.storage.sql.exec(`DELETE FROM room_wake_rate_events WHERE created_at_ms <= ?`, cutoff);
    const count =
      this.ctx.storage.sql
        .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM room_wake_rate_events`)
        .toArray()[0]?.cnt ?? 0;
    if (count >= cap) return false;
    this.ctx.storage.sql.exec(
      `INSERT INTO room_wake_rate_events (created_at_ms) VALUES (?)`,
      nowMs,
    );
    return true;
  }

  private async flushWakeOutbox(
    nowMs: number,
    force: boolean,
  ): Promise<{ dispatched: number; throttled: number }> {
    type OutboxRow = {
      id: string;
      lane: WakeLane;
      target_employee_id: string;
      org_id: string;
      room_id: string;
      coalesce_until_ms: number;
      events_json: string;
      event_count: number;
      first_seq: number;
      last_seq: number;
      last_event_id: string;
      last_actor_type: string;
      last_actor_id: string;
      source_bridge_id: string | null;
      email_loop_depth: number;
      attempts: number;
      delivery_status: string;
      lease_until_ms: number;
      next_retry_at_ms: number;
      stream_accepted: number;
      queue_accepted: number;
    };
    let rows: OutboxRow[];
    try {
      rows = this.ctx.storage.sql
        .exec<OutboxRow>(
          force
            ? `SELECT id, lane, target_employee_id, org_id, room_id, coalesce_until_ms,
                      events_json, event_count, first_seq, last_seq, last_event_id,
                      last_actor_type, last_actor_id, source_bridge_id, email_loop_depth, attempts,
	                      delivery_status, lease_until_ms, next_retry_at_ms, stream_accepted, queue_accepted
	               FROM room_wake_outbox
	               WHERE delivery_status != 'dead'
	                 AND (delivery_status != 'sent' OR stream_accepted = 0 OR queue_accepted = 0)
	               ORDER BY CASE lane WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END, coalesce_until_ms ASC
               LIMIT 50`
            : `SELECT id, lane, target_employee_id, org_id, room_id, coalesce_until_ms,
                      events_json, event_count, first_seq, last_seq, last_event_id,
                      last_actor_type, last_actor_id, source_bridge_id, email_loop_depth, attempts,
	                      delivery_status, lease_until_ms, next_retry_at_ms, stream_accepted, queue_accepted
	               FROM room_wake_outbox
	               WHERE coalesce_until_ms <= ?
	                 AND delivery_status != 'dead'
	                AND (delivery_status != 'sent' OR stream_accepted = 0 OR queue_accepted = 0)
	                 AND (delivery_status = 'pending' OR (delivery_status = 'processing' AND lease_until_ms <= ?))
               ORDER BY CASE lane WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END, coalesce_until_ms ASC
               LIMIT 50`,
          ...(force ? [] : [nowMs, nowMs]),
        )
        .toArray();
    } catch {
      return { dispatched: 0, throttled: 0 };
    }

    if (rows.length === 0) return { dispatched: 0, throttled: 0 };

    // Never silently drop wakes when room is paused; leave rows queued until applyControl("resume") drains them (H5/L1-R2).
    if (this.currentRoomState() === "paused") {
      return { dispatched: 0, throttled: rows.length };
    }

    let dispatched = 0;
    let throttled = 0;
    for (const row of rows) {
      let claimed: OutboxRow | null = null;
      this.ctx.storage.transactionSync(() => {
        const current = this.ctx.storage.sql
          .exec<OutboxRow>(
            `SELECT id, lane, target_employee_id, org_id, room_id, coalesce_until_ms,
                    events_json, event_count, first_seq, last_seq, last_event_id,
                    last_actor_type, last_actor_id, source_bridge_id, email_loop_depth, attempts,
	                    delivery_status, lease_until_ms, next_retry_at_ms, stream_accepted, queue_accepted
	             FROM room_wake_outbox WHERE id = ? LIMIT 1`,
            row.id,
          )
          .toArray()[0];
        if (!current) return;
        if (!this.consumeRoomWakeBudget(nowMs)) {
          this.ctx.storage.sql.exec(
            `UPDATE room_wake_outbox
             SET coalesce_until_ms = ?, attempts = attempts + 1
             WHERE id = ?`,
            nowMs + 2_000,
            current.id,
          );
          throttled += 1;
          return;
        }
        const leaseUntil = nowMs + 30_000;
        this.ctx.storage.sql.exec(
          `UPDATE room_wake_outbox
           SET delivery_status = 'processing', lease_until_ms = ?, attempts = attempts + 1
           WHERE id = ? AND (delivery_status = 'pending' OR (delivery_status = 'processing' AND lease_until_ms <= ?))`,
          leaseUntil,
          current.id,
          nowMs,
        );
        current.delivery_status = "processing";
        current.lease_until_ms = leaseUntil;
        current.attempts += 1;
        claimed = current;
      });
      if (!claimed) continue;

      const targetRow = claimed as OutboxRow;
      let items: WakeOutboxEventItem[] = [];
      try {
        const parsed = JSON.parse(targetRow.events_json) as unknown;
        if (Array.isArray(parsed)) items = parsed as WakeOutboxEventItem[];
      } catch {
        items = [];
      }
      const coalescedBody = buildCoalescedWakeBody(items);
      const anyMentioned = items.some((item) => item.mentioned);
      const deliveryEventId = `wake_${targetRow.id}`;

      try {
        if (targetRow.stream_accepted !== 1) {
          await this.env.AGENT.getByName(
            `agent:${targetRow.org_id}:${targetRow.target_employee_id}`,
          ).pushStreamEvent({
            orgId: targetRow.org_id,
            employeeId: targetRow.target_employee_id,
            type: "wake.dispatch",
            eventId: deliveryEventId,
            data: {
              room_id: targetRow.room_id,
              room_seq: targetRow.last_seq,
              first_seq: targetRow.first_seq,
              target_employee_id: targetRow.target_employee_id,
              lane: targetRow.lane,
              coalesced_count: targetRow.event_count,
              events_json: JSON.stringify(items),
              actor_type: targetRow.last_actor_type,
              actor_id: targetRow.last_actor_id,
              body: coalescedBody,
              ...(anyMentioned
                ? { mentions_json: JSON.stringify([targetRow.target_employee_id]) }
                : {}),
              at: new Date(nowMs).toISOString(),
            },
          });
          this.ctx.storage.sql.exec(
            `UPDATE room_wake_outbox SET stream_accepted = 1 WHERE id = ?`,
            targetRow.id,
          );
          targetRow.stream_accepted = 1;
          // Count stream delivery independently; queue acceptance has its own durable retry state.
          dispatched += 1;
        }

        if (targetRow.queue_accepted !== 1) {
          const queueAccepted = await this.enqueueAgentWakes(
            targetRow.org_id,
            targetRow.room_id,
            [targetRow.target_employee_id],
            targetRow.last_seq,
            deliveryEventId,
            targetRow.last_actor_type as EventActorType,
            targetRow.last_actor_id,
            coalescedBody,
            {
              allowAgentWakes: true,
              includeBridges: false,
              includeMcpEvents: false,
              mentionTargets: anyMentioned ? [targetRow.target_employee_id] : [],
              emailLoopDepth: targetRow.email_loop_depth ?? 0,
              ...(targetRow.source_bridge_id ? { sourceBridgeId: targetRow.source_bridge_id } : {}),
            },
          );
          if (!queueAccepted) throw new Error("AGENT_DELIVERY_NOT_ACCEPTED");
          this.ctx.storage.sql.exec(
            `UPDATE room_wake_outbox SET queue_accepted = 1 WHERE id = ?`,
            targetRow.id,
          );
          targetRow.queue_accepted = 1;
        }
        this.ctx.storage.sql.exec(
          `UPDATE room_wake_outbox SET delivery_status = 'sent', lease_until_ms = 0, next_retry_at_ms = 0 WHERE id = ?`,
          targetRow.id,
        );
      } catch (error) {
        const retryAt = nowMs + Math.min(300_000, 1_000 * 2 ** Math.min(targetRow.attempts, 8));
        const dead = targetRow.attempts >= 10;
        this.ctx.storage.sql.exec(
          `UPDATE room_wake_outbox SET delivery_status = ?, lease_until_ms = 0, next_retry_at_ms = ?, coalesce_until_ms = ? WHERE id = ?`,
          dead ? "dead" : "pending",
          retryAt,
          retryAt,
          targetRow.id,
        );
        console.warn(
          JSON.stringify({
            level: "warn",
            event: dead ? "room.wake.dead_lettered" : "room.wake.retry_scheduled",
            id: targetRow.id,
            attempts: targetRow.attempts,
            reason: error instanceof Error ? error.message : "unknown",
          }),
        );
      }
    }

    if (throttled > 0) {
      this.broadcast(
        envelope("room.wake.throttled", createId("evt"), this.seq(), {
          throttled,
          wakes_per_min_cap: this.roomConfig().wakesPerMinCap,
          at: new Date(nowMs).toISOString(),
        }),
      );
      await this.refreshAuthAlarm();
    }
    return { dispatched, throttled };
  }

  private async runPresenceDecay(nowMs: number): Promise<number> {
    if (!this.bound()) return 0;
    const sql = `SELECT employee_id, state, last_heartbeat_at_ms FROM presence WHERE last_heartbeat_at_ms > 0 AND state IN ('online', 'idle', 'overloaded')`;
    const rows = this.sqlAll<{
      employee_id: string;
      state: Presence;
      last_heartbeat_at_ms: number;
    }>(sql);
    let decayed = 0;
    for (const row of rows) {
      if (this.socketsFor(row.employee_id).some((s) => s.readyState === WebSocket.OPEN)) {
        this.ctx.storage.sql.exec(
          `UPDATE presence SET last_heartbeat_at_ms = ? WHERE employee_id = ?`,
          nowMs,
          row.employee_id,
        );
        continue;
      }
      const age = nowMs - row.last_heartbeat_at_ms;
      const next: Presence | null =
        age >= OFFLINE_DECAY_MS
          ? "offline"
          : age >= IDLE_DECAY_MS && row.state === "online"
            ? "idle"
            : null;
      if (!next || next === row.state) continue;
      this.ctx.storage.sql.exec(
        `UPDATE presence SET state = ? WHERE employee_id = ?`,
        next,
        row.employee_id,
      );
      const data = { employee_id: row.employee_id, state: next, at: new Date(nowMs).toISOString() };
      this.broadcast(envelope("presence.updated", createId("evt"), this.seq(), data));
      decayed += 1;
    }
    return decayed;
  }

  private pickSlaFallback(
    employeeId: string,
    seq: number,
    modeMap: Map<string, DeliveryMode>,
    paid: ReadonlySet<string>,
  ): { employeeId: string; mode: DeliveryMode } | null {
    const sql = `SELECT m.employee_id, COALESCE(p.state, 'offline') AS state, COALESCE(p.active_work_count, 0) AS active_work_count FROM members m LEFT JOIN presence p ON p.employee_id = m.employee_id WHERE m.status = 'active' AND m.employee_id != ? AND NOT EXISTS (SELECT 1 FROM message_deliveries d WHERE d.seq = ? AND d.employee_id = m.employee_id)`;
    const rows = this.sqlAll<{ employee_id: string; state: string; active_work_count: number }>(
      sql,
      employeeId,
      seq,
    )
      .map((c) => ({ ...c, mode: modeMap.get(c.employee_id) ?? "stream" }))
      .filter((c) => {
        if (this.isAgentMuted(c.employee_id) || c.mode === "manual" || paid.has(c.employee_id))
          return false;
        if (c.state === "overloaded") return false;
        if (c.mode === "hosted_runner" || c.mode === "push") return true;
        return c.state === "online" || c.state === "idle";
      })
      .sort(
        (a, b) =>
          MODE_PRIORITY[a.mode] - MODE_PRIORITY[b.mode] ||
          (a.state === "online" ? 0 : a.state === "idle" ? 1 : 2) -
            (b.state === "online" ? 0 : b.state === "idle" ? 1 : 2) ||
          a.active_work_count - b.active_work_count ||
          a.employee_id.localeCompare(b.employee_id),
      );
    return rows[0] ? { employeeId: rows[0].employee_id, mode: rows[0].mode } : null;
  }

  private async runDeliverySlaCheck(
    nowMs: number,
  ): Promise<{ breached: number; reassigned: number }> {
    if (!this.isV7Enabled()) return { breached: 0, reassigned: 0 };
    const bound = this.bound();
    if (!bound) return { breached: 0, reassigned: 0 };
    const sql = `SELECT seq, event_id, employee_id, sla_deadline_ms FROM message_deliveries WHERE status = 'delivered' AND sla_deadline_ms > 0 AND sla_breached_at_ms IS NULL AND sla_deadline_ms <= ? ORDER BY seq ASC, employee_id ASC LIMIT 50`;
    type Due = { seq: number; event_id: string; employee_id: string; sla_deadline_ms: number };
    const due = this.sqlAll<Due>(sql, nowMs);
    if (due.length === 0) return { breached: 0, reassigned: 0 };
    const [modeMap, presRows] = await Promise.all([
      this.loadParticipantModes(bound.orgId, bound.roomId),
      Promise.resolve(
        this.sqlAll<{ employee_id: string; state: string }>(
          `SELECT employee_id, state FROM presence`,
        ),
      ),
    ]);
    const presMap = new Map(presRows.map((p) => [p.employee_id, p.state]));
    const sla = this.readSlaConfig();
    // Mode is a preference. Even a stream participant can also have a paid runner.
    const paid = new Set<string>();
    if (sla.autoReassign === 1) {
      const runners = await this.env.DB.prepare(
        `SELECT r.employee_id FROM hosted_agent_runners r JOIN room_memberships m
         ON r.org_id = m.org_id AND r.employee_id = m.employee_id
         WHERE r.org_id = ? AND m.room_id = ? AND m.status = 'active' AND r.status = 'active'`,
      )
        .bind(bound.orgId, bound.roomId)
        .all<{ employee_id: string }>();
      for (const row of runners.results) paid.add(row.employee_id);
    }
    const at = new Date(nowMs).toISOString();
    let breached = 0;
    let reassigned = 0;
    const updSql = `UPDATE message_deliveries SET sla_breached_at_ms = ?, reassigned_to = ?, updated_at = ? WHERE seq = ? AND employee_id = ?`;
    const insSql = `INSERT OR IGNORE INTO message_deliveries (seq, event_id, employee_id, status, detail, sla_deadline_ms, updated_at) VALUES (?, ?, ?, 'delivered', 'reassigned_from_sla', ?, ?)`;
    const grouped = new Map<
      number,
      {
        eventId: string;
        breachedIds: string[];
        reassignments: Record<string, string>;
        minDeadline: number;
      }
    >();
    for (const row of due) {
      const mode = modeMap.get(row.employee_id) ?? "stream";
      const state = presMap.get(row.employee_id) ?? "offline";
      if (mode === "manual" || mode === "hosted_runner" || state === "offline") {
        this.ctx.storage.sql.exec(
          `UPDATE message_deliveries SET sla_deadline_ms = 0, updated_at = ? WHERE seq = ? AND employee_id = ?`,
          at,
          row.seq,
          row.employee_id,
        );
        continue;
      }
      const picked =
        sla.autoReassign === 1
          ? this.pickSlaFallback(row.employee_id, row.seq, modeMap, paid)
          : null;
      const fb = picked?.employeeId ?? null;
      this.ctx.storage.sql.exec(updSql, nowMs, fb, at, row.seq, row.employee_id);
      breached += 1;
      if (fb && picked) {
        const fbDeadline =
          picked.mode === "hosted_runner" || (presMap.get(fb) ?? "offline") === "offline"
            ? 0
            : nowMs + sla.seenSlaSeconds * 1000;
        this.ctx.storage.sql.exec(insSql, row.seq, row.event_id, fb, fbDeadline, at);
        reassigned += 1;
        this.emitDelivery(row.seq, row.event_id, fb, "delivered", {
          reassigned_from: row.employee_id,
          at,
        });
        const streamMsg = {
          room_id: bound.roomId,
          room_seq: row.seq,
          reassigned_from: row.employee_id,
          at,
        };
        const agent = this.env.AGENT.getByName(`agent:${bound.orgId}:${fb}`);
        await agent
          .pushStreamEvent({
            orgId: bound.orgId,
            employeeId: fb,
            type: "room.message",
            data: streamMsg,
          })
          .catch(() => {});
        await this.enqueueAgentWakes(
          bound.orgId,
          bound.roomId,
          [fb],
          row.seq,
          row.event_id,
          "employee",
          row.employee_id,
          "",
        );
      }
      const grp = grouped.get(row.seq) ?? {
        eventId: row.event_id,
        breachedIds: [],
        reassignments: {},
        minDeadline: row.sla_deadline_ms,
      };
      grp.breachedIds.push(row.employee_id);
      if (fb) grp.reassignments[row.employee_id] = fb;
      grp.minDeadline = Math.min(grp.minDeadline, row.sla_deadline_ms);
      grouped.set(row.seq, grp);
    }
    for (const [seq, grp] of grouped) {
      const slaData: RoomData = {
        actor_type: "system",
        actor_id: "system",
        target_seq: seq,
        target_event_id: grp.eventId,
        employee_id: grp.breachedIds[0] ?? "",
        breached_employee_ids_json: JSON.stringify(grp.breachedIds),
        sla_seconds: sla.seenSlaSeconds,
        reassigned_to: Object.values(grp.reassignments)[0] ?? null,
        reassignments_json: JSON.stringify(grp.reassignments),
        at,
      };
      const applied = this.append({
        type: "delivery.sla_breached",
        actorType: "system",
        actorId: "system",
        idempotencyKey: `sla_${seq}_${grp.minDeadline}`,
        data: slaData,
      });
      if (applied) {
        await this.project(bound.orgId, bound.roomId, applied);
        this.broadcast(applied.envelope);
        try {
          await notifyRoom(
            this.env.DB,
            bound.orgId,
            bound.roomId,
            "sla",
            applied.envelope.event_id,
          );
        } catch {
          console.warn(JSON.stringify({ event: "room.sla_notification_failed", seq }));
        }
      }
    }
    return { breached, reassigned };
  }

  async cancelWaiter(command: RoomCancelWaiterCommand): Promise<{ cancelled: boolean }> {
    const bound = this.bound();
    if (!bound || command.orgId !== bound.orgId || command.roomId !== bound.roomId) {
      return { cancelled: false };
    }
    const key = `${command.actorType}:${command.actorId}:${command.waiterId}`;
    const wake = this.waitersById.get(key);
    if (wake) {
      wake();
      return { cancelled: true };
    }
    if (this.isV7Enabled() && key.length <= MAX_CANCELLED_WAITER_KEY_LENGTH) {
      // Cancellation can arrive while waitEvents is still checking membership.
      const now = Date.now();
      this.pruneCancelledWaiters(now);
      this.cancelledWaiters.delete(key);
      if (this.cancelledWaiters.size >= MAX_CANCELLED_WAITERS) {
        // Evict the oldest cancellation first, even during a burst within the TTL.
        this.cancelledWaiters.delete(this.cancelledWaiters.keys().next().value!);
      }
      this.cancelledWaiters.set(key, now + CANCELLED_WAITER_TTL_MS);
    }
    return { cancelled: false };
  }

  private pruneCancelledWaiters(now: number): void {
    // Insertion order is expiry order. Avoid a timer keeping an idle room awake.
    for (const [key, expiresAt] of this.cancelledWaiters) {
      if (expiresAt > now) break;
      this.cancelledWaiters.delete(key);
    }
  }

  private awaitWake(timeoutMs: number, actorKey: string, waiterId?: string): Promise<void> | null {
    const key = waiterId && `${actorKey}:${waiterId}`;
    const v7 = this.isV7Enabled();
    if (v7 && key) {
      this.pruneCancelledWaiters(Date.now());
      if (this.cancelledWaiters.has(key)) return Promise.resolve();
    }
    if (
      this.waiters.size >= MAX_WAITERS ||
      (v7 && (this.waiterCountByActor.get(actorKey) ?? 0) >= MAX_WAITERS_PER_ACTOR)
    ) {
      return null;
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(done);
        if (key) this.waitersById.delete(key);
        const cur = this.waiterCountByActor.get(actorKey) ?? 0;
        if (cur <= 1) {
          this.waiterCountByActor.delete(actorKey);
        } else {
          this.waiterCountByActor.set(actorKey, cur - 1);
        }
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
      this.waiterCountByActor.set(actorKey, (this.waiterCountByActor.get(actorKey) ?? 0) + 1);
      if (key) this.waitersById.set(key, done);
    });
  }

  private notifyWaiters(): void {
    for (const wake of [...this.waiters]) {
      wake();
    }
  }

  private broadcast(event: RoomEnvelope, except?: WebSocket): void {
    this.notifyWaiters();
    this.broadcastRaw(event, except);
  }

  private broadcastRaw(frame: unknown, except?: WebSocket): void {
    const text = JSON.stringify(frame);
    const now = Date.now();
    for (const socket of this.ctx.getWebSockets()) {
      const active = readAttachment(socket) ?? readHumanAttachment(socket);
      if (socket === except || socket.readyState !== WebSocket.OPEN || !active) {
        continue;
      }
      if (active.expiresAt !== undefined && active.expiresAt <= now) {
        this.send(
          socket,
          envelope("session.revoked", createId("evt"), this.seq(), { reason: "SESSION_EXPIRED" }),
        );
        try {
          socket.close(4001, "session.expired");
        } catch {
          // Ignore close failure on dead socket.
        }
        continue;
      }
      try {
        socket.send(text);
      } catch {
        try {
          socket.close(1011, "send_failed");
        } catch {
          // Ignore close failure on dead socket.
        }
      }
    }
  }

  private dispatchTyping(
    roomId: string,
    actorType: RoomActorType,
    actorId: string,
    isTyping: boolean,
    except?: WebSocket,
  ): boolean {
    const key = `${actorType}:${actorId}`;
    const nowMs = Date.now();
    const last = this.typingLastBroadcastMs.get(key);
    if (last !== undefined && nowMs - last < TYPING_THROTTLE_MS) {
      return true;
    }
    if (!this.typingLastBroadcastMs.has(key) && this.typingLastBroadcastMs.size >= 256) {
      for (const [entryKey, ts] of this.typingLastBroadcastMs) {
        if (nowMs - ts >= 10_000) this.typingLastBroadcastMs.delete(entryKey);
      }
      if (this.typingLastBroadcastMs.size >= 256) {
        const oldest = this.typingLastBroadcastMs.keys().next().value;
        if (oldest !== undefined) this.typingLastBroadcastMs.delete(oldest);
      }
    }
    this.typingLastBroadcastMs.delete(key);
    this.typingLastBroadcastMs.set(key, nowMs);
    this.broadcastRaw(
      {
        v: 1,
        type: "typing",
        data: {
          room_id: roomId,
          actor_id: actorId,
          actor_type: actorType,
          is_typing: Boolean(isTyping),
          expires_at: new Date(nowMs + TYPING_TTL_MS).toISOString(),
        },
      },
      except,
    );
    return false;
  }

  async emitTyping(input: {
    orgId: string;
    roomId: string;
    actorType: RoomActorType;
    actorId: string;
    isTyping: boolean;
  }): Promise<{ ok: boolean; throttled: boolean }> {
    const bound = this.bound();
    if (!bound || bound.orgId !== input.orgId || bound.roomId !== input.roomId) {
      return { ok: false, throttled: false };
    }
    const throttled = this.dispatchTyping(
      input.roomId,
      input.actorType,
      input.actorId,
      Boolean(input.isTyping),
    );
    return { ok: true, throttled };
  }

  async broadcastRoomEvent(input: {
    orgId: string;
    roomId: string;
    type: string;
    data: Record<string, unknown>;
  }): Promise<{ ok: boolean }> {
    const bound = this.bound();
    if (!bound || bound.orgId !== input.orgId || bound.roomId !== input.roomId) {
      return { ok: false };
    }
    if (typeof input.type !== "string" || input.type.length < 1 || input.type.length > 80) {
      return { ok: false };
    }
    this.broadcastRaw({
      v: 1,
      type: input.type,
      event_id: createId("evt"),
      ts: new Date().toISOString(),
      data: input.data,
    });
    return { ok: true };
  }

  /**
   * Sends an ephemeral (non-sequenced, unpersisted) event strictly to authenticated human sockets
   * belonging to active org owners/admins or room owners/approvers (never to employee sockets).
   */
  async broadcastManagerEvent(input: {
    orgId: string;
    roomId: string;
    type: string;
    data: Record<string, unknown>;
  }): Promise<{ delivered: number }> {
    const bound = this.bound();
    if (!bound || bound.orgId !== input.orgId || bound.roomId !== input.roomId) {
      return { delivered: 0 };
    }
    if (typeof input.type !== "string" || input.type.length < 1 || input.type.length > 80) {
      return { delivered: 0 };
    }
    const now = Date.now();
    const candidates: Array<{ socket: WebSocket; userId: string }> = [];
    const distinctUsers = new Set<string>();
    for (const socket of this.ctx.getWebSockets()) {
      const human = readHumanAttachment(socket);
      if (!human || socket.readyState !== WebSocket.OPEN) {
        continue;
      }
      if (human.expiresAt !== undefined && human.expiresAt <= now) {
        this.send(
          socket,
          envelope("session.revoked", createId("evt"), this.seq(), { reason: "SESSION_EXPIRED" }),
        );
        try {
          socket.close(4001, "session.expired");
        } catch {
          // Ignore close failure on dead socket.
        }
        continue;
      }
      candidates.push({ socket, userId: human.userId });
      distinctUsers.add(human.userId);
    }
    if (distinctUsers.size === 0 || !this.env.DB) {
      return { delivered: 0 };
    }

    const orgRow = await this.env.DB.prepare(
      `SELECT o.created_by_user_id, o.status
       FROM organizations o
       JOIN rooms r ON r.org_id = o.id AND r.id = ? AND r.status = 'active'
       WHERE o.id = ? AND o.status = 'active'
       LIMIT 1`,
    )
      .bind(input.roomId, input.orgId)
      .first<{ created_by_user_id: string; status: string }>();
    if (!orgRow || orgRow.status !== "active") {
      return { delivered: 0 };
    }

    const userIds = [...distinctUsers];
    const memberships = new Map<string, { role: string; status: string }>();
    const roomManagers = new Set<string>();
    const w7Enabled = isUltraFlagEnabled(this.env, "W7_TEAM_RBAC_V2_ENABLED");
    const w7Roles = new Map<string, string>();
    const chunkSize = 80;

    for (let i = 0; i < userIds.length; i += chunkSize) {
      const chunk = userIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const [memberRes, roomRoleRes, w7Res] = await Promise.all([
        this.env.DB.prepare(
          `SELECT user_id, role, status
           FROM organization_human_memberships
           WHERE org_id = ? AND user_id IN (${placeholders})`,
        )
          .bind(input.orgId, ...chunk)
          .all<{ user_id: string; role: string; status: string }>(),
        this.env.DB.prepare(
          `SELECT actor_id
           FROM room_roles
           WHERE org_id = ? AND room_id = ? AND actor_type = 'human'
             AND role IN ('owner', 'approver') AND actor_id IN (${placeholders})`,
        )
          .bind(input.orgId, input.roomId, ...chunk)
          .all<{ actor_id: string }>(),
        w7Enabled
          ? this.env.DB.prepare(
              `SELECT user_id, role
               FROM w7_org_role_bindings
               WHERE org_id = ? AND status = 'active' AND user_id IN (${placeholders})
               ORDER BY updated_at DESC, id ASC`,
            )
              .bind(input.orgId, ...chunk)
              .all<{ user_id: string; role: string }>()
          : Promise.resolve({ results: [] as Array<{ user_id: string; role: string }> }),
      ]);
      for (const row of memberRes.results ?? []) {
        memberships.set(row.user_id, { role: row.role, status: row.status });
      }
      for (const row of roomRoleRes.results ?? []) {
        roomManagers.add(row.actor_id);
      }
      for (const row of w7Res.results ?? []) {
        if (!w7Roles.has(row.user_id)) {
          w7Roles.set(row.user_id, row.role);
        }
      }
    }

    const managerIds = new Set<string>();
    for (const userId of userIds) {
      const membership = memberships.get(userId);
      if (membership && membership.status !== "active") {
        continue;
      }
      const isPrimaryOwner = orgRow.created_by_user_id === userId;
      const isActiveMember = isPrimaryOwner || membership?.status === "active";
      if (!isActiveMember) {
        continue;
      }
      const legacyOrgAdmin =
        isPrimaryOwner ||
        (membership?.status === "active" &&
          (membership.role === "owner" || membership.role === "admin"));
      const w7Role = w7Enabled && !isPrimaryOwner ? (w7Roles.get(userId) ?? null) : null;
      const isOrgAdmin =
        w7Role !== null
          ? (w7Role === "owner" || w7Role === "admin") && legacyOrgAdmin
          : legacyOrgAdmin;
      const w7AllowsApprover =
        w7Role === null || w7Role === "owner" || w7Role === "admin" || w7Role === "member";
      const isRoomManager =
        roomManagers.has(userId) && membership?.role !== "viewer" && w7AllowsApprover;
      if (isOrgAdmin || isRoomManager) {
        managerIds.add(userId);
      }
    }

    if (managerIds.size === 0) {
      return { delivered: 0 };
    }

    const text = JSON.stringify({
      v: 1,
      type: input.type,
      room_id: input.roomId,
      ts: new Date().toISOString(),
      data: input.data,
    });
    const sendNow = Date.now();
    let delivered = 0;
    for (const { socket, userId } of candidates) {
      if (!managerIds.has(userId) || socket.readyState !== WebSocket.OPEN) {
        continue;
      }
      const current = readHumanAttachment(socket);
      if (!current || current.userId !== userId) {
        continue;
      }
      if (current.expiresAt !== undefined && current.expiresAt <= sendNow) {
        this.send(
          socket,
          envelope("session.revoked", createId("evt"), this.seq(), { reason: "SESSION_EXPIRED" }),
        );
        try {
          socket.close(4001, "session.expired");
        } catch {
          // Ignore close failure on dead socket.
        }
        continue;
      }
      try {
        socket.send(text);
        delivered += 1;
      } catch {
        try {
          socket.close(1011, "send_failed");
        } catch {
          // Ignore close failure on dead socket.
        }
      }
    }
    return { delivered };
  }

  async getHeadSeq(input: { orgId: string; roomId: string }): Promise<{ headSeq: number }> {
    const bound = this.bound();
    if (!bound || bound.orgId !== input.orgId || bound.roomId !== input.roomId) {
      return { headSeq: 0 };
    }
    return { headSeq: this.seq() };
  }

  async minSeqSince(input: {
    orgId: string;
    roomId: string;
    minCreatedAt: string;
  }): Promise<{ minSeq: number | null; headSeq: number }> {
    const bound = this.bound();
    if (!bound || bound.orgId !== input.orgId || bound.roomId !== input.roomId) {
      return { minSeq: null, headSeq: 0 };
    }
    const head = this.seq();
    if (head <= 0) {
      return { minSeq: null, headSeq: 0 };
    }
    const row = this.ctx.storage.sql
      .exec<{ min_seq: number | null }>(
        `SELECT MIN(seq) AS min_seq FROM events WHERE created_at >= ?`,
        input.minCreatedAt,
      )
      .toArray()[0];
    return { minSeq: row?.min_seq ?? head + 1, headSeq: head };
  }

  async notifyThreadReply(input: {
    orgId: string;
    roomId: string;
    threadId: string;
    parentSeq: number | null;
    message: Record<string, unknown>;
    messageId: string;
    actorType: RoomActorType;
    actorId: string;
    body: string;
    messageCount: number;
  }): Promise<{ ok: boolean; woken: string[]; suppressed?: string }> {
    const bound = this.bound();
    if (!bound || bound.orgId !== input.orgId || bound.roomId !== input.roomId) {
      return { ok: false, woken: [] };
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const redactedBody = redactSecrets(input.body);
    this.broadcastRaw({
      v: 1,
      type: "thread.reply.created",
      event_id: createId("evt"),
      ts: nowIso,
      data: {
        room_id: input.roomId,
        thread_id: input.threadId,
        parent_seq: input.parentSeq,
        root_event_seq: input.parentSeq,
        message: input.message,
        message_count: input.messageCount,
      },
    });
    let allowAgentWakes = true;
    let suppressed: string | undefined;
    this.ctx.storage.transactionSync(() => {
      if (input.actorType === "human") {
        this.resetTurnCap();
      } else if (input.actorType === "employee") {
        if (this.currentRoomState() === "paused") {
          allowAgentWakes = false;
          suppressed = "ROOM_PAUSED";
        } else if (this.isAgentMuted(input.actorId)) {
          allowAgentWakes = false;
          suppressed = "AGENT_MUTED";
        } else if (this.checkAgentRateLimit(input.actorId, nowMs).limited) {
          allowAgentWakes = false;
          suppressed = "RATE_LIMITED";
        } else {
          const turnState = this.readTurns(nowMs);
          if (turnState.reason) {
            allowAgentWakes = false;
            suppressed = turnState.reason;
          } else if (this.recordAgentMessageMetrics(input.actorId, nowMs)) {
            allowAgentWakes = false;
            suppressed = this.alternatingLoop() ? "AGENT_LOOP" : "TURN_CAP";
          }
        }
      }
    });
    if (!allowAgentWakes || this.currentRoomState() === "paused" || !redactedBody.includes("@")) {
      return { ok: true, woken: [], ...(suppressed ? { suppressed } : {}) };
    }
    const audience = await this.messageAudience(
      {
        orgId: input.orgId,
        roomId: input.roomId,
        actorType: input.actorType,
        actorId: input.actorId,
        body: redactedBody,
        idempotencyKey: `thr_${input.messageId.slice(-24)}`,
      },
      redactedBody,
      { enforceMentionLimit: true },
    );
    if (!audience || audience.mentionsJson === null || audience.targets.length === 0) {
      return { ok: true, woken: [] };
    }
    const wakeTargets = audience.targets
      .filter((id) => !(input.actorType === "employee" && id === input.actorId))
      .slice(0, 10);
    if (wakeTargets.length === 0) {
      return { ok: true, woken: [] };
    }
    if (this.currentRoomState() === "paused") {
      return { ok: true, woken: [], suppressed: "ROOM_PAUSED" };
    }
    const refSeq = input.parentSeq ?? 0;
    await this.enqueueAgentWakes(
      input.orgId,
      input.roomId,
      wakeTargets,
      refSeq,
      input.messageId,
      input.actorType,
      input.actorId,
      redactedBody,
      {
        allowAgentWakes: true,
        includeBridges: false,
        includeMcpEvents: true,
        mentionTargets: wakeTargets,
        threadId: input.threadId,
        triggerMessageId: input.messageId,
      },
    );
    await Promise.allSettled(
      wakeTargets.map((employeeId) =>
        this.env.AGENT.getByName(`agent:${input.orgId}:${employeeId}`).pushStreamEvent({
          orgId: input.orgId,
          employeeId,
          type: "room.message",
          data: {
            room_id: input.roomId,
            room_seq: refSeq,
            thread_id: input.threadId,
            message_id: input.messageId,
            event_type: "thread.reply.created",
            actor_type: input.actorType,
            actor_id: input.actorId,
            body: redactedBody.slice(0, 1800),
            at: nowIso,
          },
        }),
      ),
    );
    return { ok: true, woken: wakeTargets };
  }

  async streamMessageDelta(input: {
    orgId: string;
    roomId: string;
    streamId: string;
    triggerSeq: number;
    employeeId: string;
    delta: string;
    chunkIndex: number;
    done?: boolean;
  }): Promise<{ ok: boolean }> {
    const bound = this.bound();
    if (!bound || bound.orgId !== input.orgId || bound.roomId !== input.roomId) {
      return { ok: false };
    }
    if (typeof input.delta !== "string" || input.delta.length > 16_384) {
      return { ok: false };
    }
    const data = {
      room_id: input.roomId,
      stream_id: input.streamId,
      trigger_seq: input.triggerSeq,
      actor_type: "employee" as const,
      actor_id: input.employeeId,
      delta: redactSecrets(input.delta),
      chunk_index: input.chunkIndex,
      done: Boolean(input.done),
    };
    if (!isValidMessageDeltaData(data)) {
      return { ok: false };
    }
    if (data.delta.length === 0 && !data.done) {
      return { ok: true };
    }
    this.broadcastRaw({
      v: 1,
      type: "message.delta",
      ts: new Date().toISOString(),
      data,
    });
    return { ok: true };
  }

  private checkActivityStreamRateLimit(employeeId: string, nowMs: number): boolean {
    const cutoff = nowMs - 60_000;
    if (this.activityRateWindows.size > 256) {
      for (const [empId, timestamps] of this.activityRateWindows) {
        if (timestamps.length === 0 || timestamps[timestamps.length - 1]! <= cutoff) {
          this.activityRateWindows.delete(empId);
        }
      }
    }
    const prev = this.activityRateWindows.get(employeeId);
    const active = prev ? prev.filter((ts) => ts > cutoff) : [];
    if (active.length >= 120) {
      this.activityRateWindows.set(employeeId, active);
      return false;
    }
    active.push(nowMs);
    this.activityRateWindows.set(employeeId, active);
    return true;
  }

  async streamAgentActivity(input: {
    orgId: string;
    roomId: string;
    activityId: string;
    employeeId: string;
    kind: AgentActivityKind;
    summary: string;
    toolName?: string;
    status: AgentActivityStatus;
    durationMs?: number;
    taskId?: string;
  }): Promise<{ ok: boolean; reason?: string }> {
    const bound = this.bound();
    if (!bound || bound.orgId !== input.orgId || bound.roomId !== input.roomId) {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    if (!isId(input.employeeId, "emp")) {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    if (
      typeof input.summary !== "string" ||
      input.summary.length < 1 ||
      input.summary.length > 4_096
    ) {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    if (
      input.toolName !== undefined &&
      (typeof input.toolName !== "string" ||
        input.toolName.length < 1 ||
        input.toolName.length > 128)
    ) {
      return { ok: false, reason: "INVALID_INPUT" };
    }

    const localMember = this.ctx.storage.sql
      .exec<{ status: string }>(
        `SELECT status FROM members WHERE employee_id = ? LIMIT 1`,
        input.employeeId,
      )
      .toArray()[0];
    if (localMember) {
      if (localMember.status !== "active") {
        return { ok: false, reason: "FORBIDDEN" };
      }
    } else {
      const synced = this.ctx.storage.sql
        .exec<{ hydrated: number }>(`SELECT hydrated FROM member_sync WHERE id = 1`)
        .toArray()[0];
      if (synced?.hydrated === 1) {
        return { ok: false, reason: "FORBIDDEN" };
      }
      const d1Member = await this.env.DB.prepare(
        `SELECT 1 AS ok
         FROM room_memberships
         WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active'
         LIMIT 1`,
      )
        .bind(input.orgId, input.roomId, input.employeeId)
        .first<{ ok: number }>();
      if (!d1Member?.ok) {
        return { ok: false, reason: "FORBIDDEN" };
      }
    }

    if (this.currentRoomState() === "paused") {
      return { ok: false, reason: "ROOM_PAUSED" };
    }
    if (this.isAgentMuted(input.employeeId)) {
      return { ok: false, reason: "AGENT_MUTED" };
    }

    const cleanSummary = redactSecrets(input.summary);
    const cleanToolName = input.toolName !== undefined ? redactSecrets(input.toolName) : undefined;

    const data: RoomAgentActivityData = {
      room_id: input.roomId,
      activity_id: input.activityId,
      actor_type: "employee",
      actor_id: input.employeeId,
      kind: input.kind,
      summary: cleanSummary,
      ...(cleanToolName !== undefined ? { tool_name: cleanToolName } : {}),
      status: input.status,
      ...(input.durationMs !== undefined ? { duration_ms: input.durationMs } : {}),
      ...(input.taskId !== undefined ? { task_id: input.taskId } : {}),
    };
    if (!isValidAgentActivityData(data)) {
      return { ok: false, reason: "INVALID_INPUT" };
    }

    if (!this.checkActivityStreamRateLimit(input.employeeId, Date.now())) {
      return { ok: false, reason: "RATE_LIMITED" };
    }

    this.broadcastRaw({
      v: 1,
      type: input.kind === "thought" ? "agent.activity.thought" : "agent.activity.tool_call",
      ts: new Date().toISOString(),
      data,
    });
    return { ok: true };
  }

  private send(ws: WebSocket, event: RoomEnvelope): void {
    if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) {
      return;
    }
    try {
      ws.send(JSON.stringify(event));
    } catch {
      // Ignore send failure on disconnected socket.
    }
  }

  private errorEnvelope(code: string, message: string): RoomEnvelope {
    return envelope("error", createId("evt"), this.seq(), { code, message });
  }

  private revokeSockets(employeeId: string, reason: string): void {
    for (const socket of this.socketsFor(employeeId)) {
      this.send(socket, envelope("session.revoked", createId("evt"), this.seq(), { reason }));
      try {
        socket.close(4001, "session.revoked");
      } catch {
        // Ignore close failure on dead socket.
      }
    }
  }

  private socketsFor(employeeId: string): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((socket) => readAttachment(socket)?.employeeId === employeeId);
  }

  private async refreshAuthAlarm(closingSocket?: WebSocket): Promise<void> {
    const now = Date.now();
    const deadlines: number[] = [];
    try {
      const nextOutbox = this.ctx.storage.sql
        .exec<{ next_at: number | null }>(
          `SELECT MIN(next_retry_at_ms) AS next_at FROM room_projection_outbox WHERE attempts > 0 OR next_retry_at_ms > 0`,
        )
        .toArray()[0]?.next_at;
      if (typeof nextOutbox === "number" && Number.isFinite(nextOutbox)) {
        deadlines.push(Math.max(now + 100, nextOutbox));
      }
      if (this.currentRoomState() !== "paused") {
        const nextWake = this.ctx.storage.sql
          .exec<{ next_at: number | null }>(
            `SELECT MIN(coalesce_until_ms) AS next_at FROM room_wake_outbox`,
          )
          .toArray()[0]?.next_at;
        if (typeof nextWake === "number" && Number.isFinite(nextWake)) {
          deadlines.push(Math.max(now + 20, nextWake));
        }
      }
      if (this.isV7Enabled()) {
        const nextSla = this.ctx.storage.sql
          .exec<{ next_at: number | null }>(
            `SELECT MIN(sla_deadline_ms) AS next_at FROM message_deliveries WHERE status = 'delivered' AND sla_deadline_ms > 0 AND sla_breached_at_ms IS NULL`,
          )
          .toArray()[0]?.next_at;
        if (typeof nextSla === "number" && Number.isFinite(nextSla)) {
          deadlines.push(Math.max(now + 1_000, nextSla));
        }
        const presRows = this.ctx.storage.sql
          .exec<{ employee_id: string; state: string; last_heartbeat_at_ms: number }>(
            `SELECT employee_id, state, last_heartbeat_at_ms FROM presence WHERE last_heartbeat_at_ms > 0 AND state IN ('online', 'idle', 'overloaded')`,
          )
          .toArray();
        for (const r of presRows) {
          if (
            this.socketsFor(r.employee_id).some(
              (s) => s !== closingSocket && s.readyState === WebSocket.OPEN,
            )
          ) {
            continue;
          }
          const dueAt =
            r.last_heartbeat_at_ms + (r.state === "online" ? IDLE_DECAY_MS : OFFLINE_DECAY_MS);
          deadlines.push(Math.max(now + 1_000, dueAt));
        }
      }
    } catch {
      // Tables may not be initialized prior to first event/ensureSchema.
    }
    for (const socket of this.ctx.getWebSockets()) {
      if (
        socket === closingSocket ||
        socket.readyState === WebSocket.CLOSING ||
        socket.readyState === WebSocket.CLOSED
      ) {
        continue;
      }
      const attachment = readSocketAttachment(socket);
      if (!attachment) continue;
      if (!attachment.authenticated) {
        if (Number.isFinite(attachment.authDeadlineAt)) {
          deadlines.push(attachment.authDeadlineAt);
        }
      } else if (
        typeof attachment.expiresAt === "number" &&
        Number.isFinite(attachment.expiresAt)
      ) {
        deadlines.push(Math.max(now + 100, attachment.expiresAt));
      }
    }
    if (deadlines.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Math.min(...deadlines));
  }

  private ensureW3CrdtTable(): void {
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS w3_do_crdt_docs (
        doc_id TEXT PRIMARY KEY,
        yjs_state_b64 TEXT NOT NULL,
        version INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    );
  }

  async w3CollabSync(input: {
    orgId: string;
    roomId: string;
    docId: string;
    operation: "create" | "sync" | "restore";
    initialText?: string;
    updateB64?: string;
    textDelta?: { index: number; insert?: string; deleteCount?: number };
    replaceText?: string;
    seedYjsStateB64?: string | null;
    seedVersion?: number;
  }): Promise<
    | {
        ok: true;
        docId: string;
        version: number;
        yjsStateB64: string;
        stateVectorB64: string;
        plainText: string;
        previousVersion: number | null;
        previousYjsStateB64: string | null;
      }
    | {
        ok: false;
        reason: string;
      }
  > {
    if (!isId(input.orgId, "org") || !isId(input.roomId, "room")) {
      return { ok: false, reason: "TENANT_MISMATCH" };
    }
    const bound = this.bound();
    if (bound) {
      if (bound.orgId !== input.orgId || bound.roomId !== input.roomId) {
        return { ok: false, reason: "TENANT_MISMATCH" };
      }
    } else {
      const metaRow = this.ctx.storage.sql
        .exec<{ org_id: string; room_id: string }>(`SELECT org_id, room_id FROM meta LIMIT 1`)
        .toArray()[0];
      if (metaRow) {
        if (metaRow.org_id !== input.orgId || metaRow.room_id !== input.roomId) {
          return { ok: false, reason: "TENANT_MISMATCH" };
        }
      } else if (!(await this.roomExists({ orgId: input.orgId, roomId: input.roomId }))) {
        return { ok: false, reason: "TENANT_MISMATCH" };
      }
    }
    if (typeof input.docId !== "string" || !input.docId.trim()) {
      return { ok: false, reason: "INVALID_DOC_ID" };
    }

    return this.ctx.storage.transactionSync(() => {
      this.ensureMeta(input.orgId, input.roomId);
      this.ensureW3CrdtTable();
      const existing = this.ctx.storage.sql
        .exec<{ doc_id: string; yjs_state_b64: string; version: number; updated_at: string }>(
          `SELECT doc_id, yjs_state_b64, version, updated_at
           FROM w3_do_crdt_docs
           WHERE doc_id = ?`,
          input.docId,
        )
        .toArray()[0];

      const seedVersion =
        typeof input.seedVersion === "number" &&
        Number.isSafeInteger(input.seedVersion) &&
        input.seedVersion >= 0
          ? input.seedVersion
          : 0;

      const previousVersion: number | null = existing
        ? existing.version
        : input.operation !== "create" &&
            typeof input.seedYjsStateB64 === "string" &&
            input.seedYjsStateB64.length > 0 &&
            seedVersion > 0
          ? seedVersion
          : null;
      const previousYjsStateB64: string | null = existing
        ? existing.yjs_state_b64
        : previousVersion !== null && typeof input.seedYjsStateB64 === "string"
          ? input.seedYjsStateB64
          : null;

      const ydoc = new Y.Doc();
      try {
        let currentVersion = 0;
        if (existing) {
          Y.applyUpdate(ydoc, w3Base64ToUint8(existing.yjs_state_b64));
          currentVersion = Math.max(existing.version, seedVersion);
        } else if (typeof input.seedYjsStateB64 === "string" && input.seedYjsStateB64.length > 0) {
          try {
            Y.applyUpdate(ydoc, w3Base64ToUint8(input.seedYjsStateB64));
          } catch {
            return { ok: false, reason: "INVALID_CRDT_UPDATE" };
          }
          currentVersion = seedVersion;
        } else {
          currentVersion = seedVersion;
        }

        if (input.operation === "create") {
          if (!existing && typeof input.initialText === "string" && input.initialText.length > 0) {
            const ytext = ydoc.getText("content");
            ydoc.transact(() => {
              ytext.insert(0, input.initialText!);
            });
          }
        } else if (input.operation === "sync") {
          if (input.updateB64 !== undefined) {
            try {
              const updateBytes = w3Base64ToUint8(input.updateB64);
              Y.applyUpdate(ydoc, updateBytes);
            } catch {
              return { ok: false, reason: "INVALID_CRDT_UPDATE" };
            }
          }
          if (input.textDelta) {
            if (
              typeof input.textDelta.index !== "number" ||
              !Number.isSafeInteger(input.textDelta.index) ||
              input.textDelta.index < 0
            ) {
              return { ok: false, reason: "INVALID_INPUT" };
            }
            if (
              input.textDelta.deleteCount !== undefined &&
              (typeof input.textDelta.deleteCount !== "number" ||
                !Number.isSafeInteger(input.textDelta.deleteCount) ||
                input.textDelta.deleteCount < 0)
            ) {
              return { ok: false, reason: "INVALID_INPUT" };
            }
            const ytext = ydoc.getText("content");
            const curText = ytext.toString();
            const currentLen = curText.length;
            let idx = Math.max(0, Math.min(currentLen, input.textDelta.index));
            const rawDel = input.textDelta.deleteCount ?? 0;
            let end = Math.min(currentLen, idx + rawDel);
            const hasDelete = end > idx;
            if (w3IsSurrogateSplit(curText, idx)) {
              idx -= 1;
            }
            if (hasDelete) {
              if (w3IsSurrogateSplit(curText, end)) {
                end += 1;
              }
            } else {
              end = idx;
            }
            const deleteCount = end - idx;
            const insert = typeof input.textDelta.insert === "string" ? input.textDelta.insert : "";
            ydoc.transact(() => {
              if (deleteCount > 0) {
                ytext.delete(idx, deleteCount);
              }
              if (insert.length > 0) {
                ytext.insert(idx, insert);
              }
            });
          }
        } else if (input.operation === "restore") {
          const ytext = ydoc.getText("content");
          ydoc.transact(() => {
            if (ytext.length > 0) {
              ytext.delete(0, ytext.length);
            }
            if (typeof input.replaceText === "string" && input.replaceText.length > 0) {
              ytext.insert(0, input.replaceText);
            }
          });
        }

        const mergedState = Y.encodeStateAsUpdate(ydoc);
        if (mergedState.byteLength > 512_000) {
          return { ok: false, reason: "PAYLOAD_TOO_LARGE" };
        }
        const sv = Y.encodeStateVector(ydoc);
        const plainText = ydoc.getText("content").toString();
        if (plainText.length > 600_000) {
          return { ok: false, reason: "PAYLOAD_TOO_LARGE" };
        }
        const yjsStateB64 = w3Uint8ToBase64(mergedState);
        const stateVectorB64 = w3Uint8ToBase64(sv);
        const nextVersion = currentVersion + 1;
        const nowIso = new Date().toISOString();

        this.ctx.storage.sql.exec(
          `INSERT INTO w3_do_crdt_docs (doc_id, yjs_state_b64, version, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(doc_id) DO UPDATE SET
             yjs_state_b64 = excluded.yjs_state_b64,
             version = excluded.version,
             updated_at = excluded.updated_at`,
          input.docId,
          yjsStateB64,
          nextVersion,
          nowIso,
        );

        return {
          ok: true,
          docId: input.docId,
          version: nextVersion,
          yjsStateB64,
          stateVectorB64,
          plainText,
          previousVersion,
          previousYjsStateB64,
        };
      } finally {
        ydoc.destroy();
      }
    });
  }

  async w3CollabRollbackDoc(input: {
    orgId: string;
    roomId: string;
    docId: string;
    expectedVersion?: number;
    previousVersion: number | null;
    previousYjsStateB64: string | null;
  }): Promise<{ ok: boolean }> {
    if (!isId(input.orgId, "org") || !isId(input.roomId, "room")) {
      return { ok: false };
    }
    const bound = this.bound();
    if (bound) {
      if (bound.orgId !== input.orgId || bound.roomId !== input.roomId) {
        return { ok: false };
      }
    } else {
      const metaRow = this.ctx.storage.sql
        .exec<{ org_id: string; room_id: string }>(`SELECT org_id, room_id FROM meta LIMIT 1`)
        .toArray()[0];
      if (!metaRow || metaRow.org_id !== input.orgId || metaRow.room_id !== input.roomId) {
        return { ok: false };
      }
    }
    if (typeof input.docId !== "string" || !input.docId.trim()) {
      return { ok: false };
    }
    return this.ctx.storage.transactionSync(() => {
      this.ensureW3CrdtTable();
      const current = this.ctx.storage.sql
        .exec<{ version: number }>(
          `SELECT version FROM w3_do_crdt_docs WHERE doc_id = ?`,
          input.docId,
        )
        .toArray()[0];
      if (!current) {
        return { ok: true };
      }
      if (typeof input.expectedVersion === "number" && current.version !== input.expectedVersion) {
        return { ok: false };
      }
      if (
        input.previousYjsStateB64 !== null &&
        typeof input.previousVersion === "number" &&
        input.previousVersion > 0
      ) {
        this.ctx.storage.sql.exec(
          `UPDATE w3_do_crdt_docs
           SET yjs_state_b64 = ?, version = ?, updated_at = ?
           WHERE doc_id = ?`,
          input.previousYjsStateB64,
          input.previousVersion,
          new Date().toISOString(),
          input.docId,
        );
      } else {
        this.ctx.storage.sql.exec(`DELETE FROM w3_do_crdt_docs WHERE doc_id = ?`, input.docId);
      }
      return { ok: true };
    });
  }
}

function w3IsSurrogateSplit(text: string, pos: number): boolean {
  if (pos <= 0 || pos >= text.length) return false;
  const prev = text.charCodeAt(pos - 1);
  const curr = text.charCodeAt(pos);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

function w3Uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function w3Base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function emptyRoomSnapshot(reason: string, headSeq: number): RoomSnapshot {
  return {
    decision: "DENY",
    reason,
    roomId: null,
    headSeq,
    room: null,
    members: [],
    presence: [],
    deliveries: [],
    tasks: [],
    artifacts: [],
  };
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
    authenticated: record.authenticated,
    authDeadlineAt: record.authDeadlineAt,
    ...(typeof record.expiresAt === "number" && Number.isFinite(record.expiresAt)
      ? { expiresAt: record.expiresAt }
      : {}),
    ...(typeof record.employeeId === "string" ? { employeeId: record.employeeId } : {}),
    ...(typeof record.sessionId === "string" ? { sessionId: record.sessionId } : {}),
    ...(record.actorType === "human" ? { actorType: "human" as const } : {}),
    ...(typeof record.userId === "string" ? { userId: record.userId } : {}),
  };
}

interface HumanSocketAttachment {
  authenticated: true;
  authDeadlineAt: number;
  expiresAt?: number;
  actorType: "human";
  userId: string;
  sessionId: string;
}

function isHumanSessionId(value: unknown): value is string {
  return typeof value === "string" && (isId(value, "ses") || /^[0-9a-f]{64}$/.test(value));
}

function readHumanAttachment(ws: WebSocket): HumanSocketAttachment | null {
  const attachment = readSocketAttachment(ws);
  if (!attachment?.authenticated || attachment.actorType !== "human") {
    return null;
  }
  if (typeof attachment.userId !== "string" || !isId(attachment.userId, "usr")) {
    return null;
  }
  if (!isHumanSessionId(attachment.sessionId)) {
    return null;
  }
  return {
    authenticated: true,
    authDeadlineAt: attachment.authDeadlineAt,
    ...(attachment.expiresAt !== undefined ? { expiresAt: attachment.expiresAt } : {}),
    actorType: "human",
    userId: attachment.userId,
    sessionId: attachment.sessionId,
  };
}

function readAttachment(ws: WebSocket): AuthenticatedSocketAttachment | null {
  const attachment = readSocketAttachment(ws);
  if (!attachment || !attachment.authenticated) {
    return null;
  }
  if (typeof attachment.employeeId !== "string" || !isId(attachment.employeeId, "emp")) {
    return null;
  }
  if (typeof attachment.sessionId !== "string" || !isId(attachment.sessionId, "ses")) {
    return null;
  }
  return {
    authenticated: true,
    authDeadlineAt: attachment.authDeadlineAt,
    ...(attachment.expiresAt !== undefined ? { expiresAt: attachment.expiresAt } : {}),
    employeeId: attachment.employeeId,
    sessionId: attachment.sessionId,
  };
}

function parseData(body: string): RoomData {
  const value: unknown = JSON.parse(body);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const data: RoomData = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      typeof item === "string" ||
      typeof item === "number" ||
      typeof item === "boolean" ||
      item === null
    ) {
      data[key] = item;
    } else if (key === "options" && Array.isArray(item)) {
      (data as Record<string, unknown>)[key] = item;
    }
  }
  return data;
}

function alreadyMember(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("room_memberships.org_id");
}

function tenantMismatch(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("TENANT_MISMATCH");
}
