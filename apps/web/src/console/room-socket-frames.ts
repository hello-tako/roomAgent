import { normalizeRoomEvent, type RoomEvent } from "../api/kumiro";
import type { TaskComment } from "../api/room-chat";

export type RoomEphemeralEvent =
  | {
      type: "typing";
      room_id: string;
      actor_id: string;
      actor_type: string;
      is_typing: boolean;
      expires_at?: string;
      event_id?: string;
      ts?: string;
    }
  | {
      type: "reaction.updated";
      room_id: string;
      seq: number;
      emoji: string;
      actor_id: string;
      actor_type: string;
      action: "add" | "remove";
      event_id?: string;
      ts?: string;
    }
  | {
      type: "read_receipt.updated";
      room_id: string;
      user_id: string;
      last_read_seq: number;
      updated_at?: string;
      event_id?: string;
      ts?: string;
    }
  | {
      type: "task.comment.created";
      room_id: string;
      task_id: string;
      comment: TaskComment;
      event_id?: string;
      ts?: string;
    }
  | {
      type: "thread.reply.created";
      room_id: string;
      thread_id: string;
      parent_seq: number | null;
      root_event_seq: number | null;
      message: Record<string, unknown>;
      message_count: number;
      event_id?: string;
      ts?: string;
    }
  | {
      type: "pair.knock";
      room_id: string;
      data: Record<string, unknown>;
      event_id?: string;
      ts?: string;
    }
  | {
      type: "message.pending_approval";
      room_id: string;
      data: Record<string, unknown>;
      event_id?: string;
      ts?: string;
    }
  | {
      type: "message.pending_approval.resolved";
      room_id: string;
      id: string;
      event_id?: string;
      ts?: string;
    };

export interface RoomSocketEnvelope {
  v?: number;
  type: string;
  event_id?: string;
  seq?: number;
  ts?: string;
  room_id?: string;
  data?: Record<string, unknown>;
}

export function buildHumanHelloFrame(token: string, lastSeenSeq: number): string {
  return JSON.stringify({
    v: 1,
    type: "session.hello",
    last_seen_seq: Math.max(0, Math.floor(lastSeenSeq)),
    data: {
      actor_type: "human",
      token,
    },
  });
}

export function buildPingFrame(): string {
  return "ping";
}

export function buildTypingFrame(isTyping: boolean): string {
  return JSON.stringify({
    v: 1,
    type: "typing",
    is_typing: isTyping,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseEphemeralFrame(env: RoomSocketEnvelope, roomId: string): RoomEphemeralEvent | null {
  const data = isRecord(env.data) ? env.data : {};
  const envelopeRoomId = typeof env.room_id === "string" && env.room_id ? env.room_id : null;
  const dataRoomId = typeof data.room_id === "string" && data.room_id ? data.room_id : null;
  if (envelopeRoomId && envelopeRoomId !== roomId) return null;
  if (dataRoomId && dataRoomId !== roomId) return null;
  const targetRoomId = envelopeRoomId ?? dataRoomId ?? roomId;
  const meta = {
    ...(typeof env.event_id === "string" && env.event_id ? { event_id: env.event_id } : {}),
    ...(typeof env.ts === "string" && env.ts ? { ts: env.ts } : {}),
  };

  switch (env.type) {
    case "typing": {
      if (typeof data.actor_id !== "string" || !data.actor_id) return null;
      if (typeof data.is_typing !== "boolean") return null;
      return {
        type: "typing",
        room_id: targetRoomId,
        actor_id: data.actor_id,
        actor_type: typeof data.actor_type === "string" ? data.actor_type : "human",
        is_typing: data.is_typing,
        ...(typeof data.expires_at === "string" ? { expires_at: data.expires_at } : {}),
        ...meta,
      };
    }
    case "reaction.updated": {
      if (typeof data.seq !== "number" || !Number.isFinite(data.seq)) return null;
      if (typeof data.emoji !== "string" || !data.emoji) return null;
      if (typeof data.actor_id !== "string" || !data.actor_id) return null;
      if (data.action !== "add" && data.action !== "remove") return null;
      return {
        type: "reaction.updated",
        room_id: targetRoomId,
        seq: data.seq,
        emoji: data.emoji,
        actor_id: data.actor_id,
        actor_type: typeof data.actor_type === "string" ? data.actor_type : "human",
        action: data.action,
        ...meta,
      };
    }
    case "read_receipt.updated": {
      if (typeof data.user_id !== "string" || !data.user_id) return null;
      if (typeof data.last_read_seq !== "number" || !Number.isFinite(data.last_read_seq)) {
        return null;
      }
      return {
        type: "read_receipt.updated",
        room_id: targetRoomId,
        user_id: data.user_id,
        last_read_seq: data.last_read_seq,
        ...(typeof data.updated_at === "string" ? { updated_at: data.updated_at } : {}),
        ...meta,
      };
    }
    case "task.comment.created": {
      if (typeof data.task_id !== "string" || !data.task_id) return null;
      if (!isRecord(data.comment)) return null;
      const comment = data.comment;
      if (typeof comment.id !== "string" || !comment.id) return null;
      if (typeof comment.body !== "string") return null;
      return {
        type: "task.comment.created",
        room_id: targetRoomId,
        task_id: data.task_id,
        comment: comment as unknown as TaskComment,
        ...meta,
      };
    }
    case "thread.reply.created": {
      if (typeof data.thread_id !== "string" || !data.thread_id) return null;
      if (!isRecord(data.message)) return null;
      const parentSeq =
        typeof data.parent_seq === "number" && Number.isFinite(data.parent_seq)
          ? data.parent_seq
          : null;
      const rootSeq =
        typeof data.root_event_seq === "number" && Number.isFinite(data.root_event_seq)
          ? data.root_event_seq
          : parentSeq;
      const messageCount =
        typeof data.message_count === "number" && Number.isFinite(data.message_count)
          ? data.message_count
          : 0;
      return {
        type: "thread.reply.created",
        room_id: targetRoomId,
        thread_id: data.thread_id,
        parent_seq: parentSeq,
        root_event_seq: rootSeq,
        message: data.message,
        message_count: messageCount,
        ...meta,
      };
    }
    case "pair.knock":
      return { type: "pair.knock", room_id: targetRoomId, data, ...meta };
    case "message.pending_approval":
      return { type: "message.pending_approval", room_id: targetRoomId, data, ...meta };
    case "message.pending_approval.resolved":
      if (typeof data.id !== "string" || !data.id) return null;
      return { type: env.type, room_id: targetRoomId, id: data.id, ...meta };
    default:
      return null;
  }
}

const EPHEMERAL_FRAME_TYPES = new Set([
  "typing",
  "reaction.updated",
  "read_receipt.updated",
  "task.comment.created",
  "thread.reply.created",
  "pair.knock",
  "message.pending_approval",
  "message.pending_approval.resolved",
]);

export function parseRoomSocketFrame(
  raw: string,
  roomId: string,
): {
  kind: "ready" | "pong" | "revoked" | "error" | "event" | "ephemeral" | "ignore";
  event?: RoomEvent;
  ephemeral?: RoomEphemeralEvent;
  reason?: string;
} {
  if (raw === "pong") {
    return { kind: "pong" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "ignore" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "ignore" };
  }
  const env = parsed as RoomSocketEnvelope;
  if (typeof env.type !== "string") return { kind: "ignore" };
  if (typeof env.room_id === "string" && env.room_id && env.room_id !== roomId) {
    return { kind: "ignore" };
  }

  if (env.type === "pong") return { kind: "pong" };
  if (env.type === "session.ready" || env.type === "snapshot.full") {
    return { kind: "ready" };
  }
  if (env.type === "session.revoked") {
    return {
      kind: "revoked",
      reason: typeof env.data?.reason === "string" ? env.data.reason : "SESSION_REVOKED",
    };
  }
  if (env.type === "error") {
    return {
      kind: "error",
      reason: typeof env.data?.code === "string" ? env.data.code : "SOCKET_ERROR",
    };
  }
  if (EPHEMERAL_FRAME_TYPES.has(env.type)) {
    const ephemeral = parseEphemeralFrame(env, roomId);
    return ephemeral ? { kind: "ephemeral", ephemeral } : { kind: "ignore" };
  }
  if (env.type === "message.delta") {
    const seq =
      typeof env.seq === "number" && Number.isFinite(env.seq) && env.seq > 0 ? env.seq : 0;
    const data =
      env.data && typeof env.data === "object" && !Array.isArray(env.data) ? env.data : {};
    const streamId =
      typeof data.stream_id === "string" && data.stream_id.length > 0 ? data.stream_id : "delta";
    const chunkIndex =
      typeof data.chunk_index === "number" && Number.isFinite(data.chunk_index)
        ? data.chunk_index
        : 0;
    const eventId =
      typeof env.event_id === "string" && env.event_id.length > 0
        ? env.event_id
        : `evt_delta_${streamId}_${chunkIndex}`;
    const rawEvent: Parameters<typeof normalizeRoomEvent>[0] = {
      event_id: eventId,
      seq,
      type: env.type,
      ...(typeof env.ts === "string" ? { created_at: env.ts } : {}),
      data: data as Record<string, string | number | boolean | null>,
    };
    return { kind: "event", event: normalizeRoomEvent(rawEvent, roomId) };
  }
  if (env.type === "agent.activity.thought" || env.type === "agent.activity.tool_call") {
    const data =
      env.data && typeof env.data === "object" && !Array.isArray(env.data) ? env.data : {};
    const activityId =
      typeof data.activity_id === "string" && data.activity_id.length > 0
        ? data.activity_id
        : "activity";
    const status =
      typeof data.status === "string" && data.status.length > 0 ? data.status : "running";
    const eventId =
      typeof env.event_id === "string" && env.event_id.length > 0
        ? env.event_id
        : `evt_activity_${activityId}_${status}`;
    const rawEvent: Parameters<typeof normalizeRoomEvent>[0] = {
      event_id: eventId,
      seq: 0,
      type: env.type,
      data: {
        ...data,
        ...(typeof env.ts === "string" && typeof data.created_at !== "string"
          ? { created_at: env.ts }
          : {}),
      } as Record<string, string | number | boolean | null>,
    };
    return { kind: "event", event: normalizeRoomEvent(rawEvent, roomId) };
  }
  if (typeof env.seq === "number" && env.seq > 0) {
    const eventId = typeof env.event_id === "string" ? env.event_id : `evt_${env.seq}`;
    const rawEvent: Parameters<typeof normalizeRoomEvent>[0] = {
      event_id: eventId,
      seq: env.seq,
      type: env.type,
      ...(typeof env.ts === "string" ? { created_at: env.ts } : {}),
      data: (env.data ?? {}) as Record<string, string | number | boolean | null>,
    };
    return { kind: "event", event: normalizeRoomEvent(rawEvent, roomId) };
  }
  return { kind: "ignore" };
}
