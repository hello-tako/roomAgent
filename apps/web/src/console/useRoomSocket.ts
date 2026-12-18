import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  issueRoomSocketTicket,
  listRoomEvents,
  normalizeRoomEvent,
  roomSocketUrl,
  type RoomEvent,
} from "../api/kumiro";
import type { TaskComment } from "../api/room-chat";
import { getHuman, notifyUnauthorized } from "../api/session";

export type RoomSocketStatus = "connecting" | "live" | "reconnecting" | "fallback" | "offline";

const TYPING_SEND_MIN_INTERVAL_MS = 700;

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
  const targetRoomId = envelopeRoomId ?? dataRoomId ?? roomId;
  if (targetRoomId !== roomId) return null;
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

interface UseRoomSocketOptions {
  orgId: string;
  roomId: string;
  enabled: boolean;
  lastSeq: number;
  onEvents: (incoming: RoomEvent[]) => void;
  onStateChangeHint?: (eventType: string) => void;
  onEphemeralEvent?: (event: RoomEphemeralEvent) => void;
}

export function useRoomSocket({
  orgId,
  roomId,
  enabled,
  lastSeq,
  onEvents,
  onStateChangeHint,
  onEphemeralEvent,
}: UseRoomSocketOptions): {
  status: RoomSocketStatus;
  reconnectNow: () => void;
  sendTyping: (isTyping: boolean) => void;
} {
  const [status, setStatus] = useState<RoomSocketStatus>("connecting");
  const [attemptEpoch, setAttemptEpoch] = useState(0);

  const socketRef = useRef<WebSocket | null>(null);
  const lastTypingTrueSentAtRef = useRef(0);

  const lastSeqRef = useRef(lastSeq);
  lastSeqRef.current = Math.max(lastSeqRef.current, lastSeq);

  const onEventsRef = useRef(onEvents);
  onEventsRef.current = onEvents;

  const onHintRef = useRef(onStateChangeHint);
  onHintRef.current = onStateChangeHint;

  const onEphemeralRef = useRef(onEphemeralEvent);
  onEphemeralRef.current = onEphemeralEvent;

  useEffect(() => {
    // Preserve the caller's latest sequence on the first hello after a room mount.
    // Resetting to zero here causes avoidable replay storms when reconnecting with a cursor.
    lastSeqRef.current = Math.max(0, lastSeq);
    lastTypingTrueSentAtRef.current = 0;
  }, [orgId, roomId]);

  useEffect(() => {
    if (!enabled || !orgId || !roomId) return;
    if (typeof WebSocket === "undefined") {
      setStatus("fallback");
      return;
    }

    let closed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let fallbackTimer: number | null = null;
    let backoffMs = 1000;
    let consecutiveFailures = 0;

    const clearTimers = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (pingTimer !== null) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
    };

    const startFallbackPoll = () => {
      if (fallbackTimer !== null) return;
      fallbackTimer = window.setInterval(() => {
        if (closed || document.hidden) return;
        void listRoomEvents(orgId, roomId, lastSeqRef.current)
          .then((res) => {
            if (closed || res.events.length === 0) return;
            const maxSeq = res.events[res.events.length - 1]?.seq ?? lastSeqRef.current;
            lastSeqRef.current = Math.max(lastSeqRef.current, maxSeq);
            onEventsRef.current(res.events);
          })
          .catch(() => undefined);
      }, 15_000);
    };

    const stopFallbackPoll = () => {
      if (fallbackTimer !== null) {
        window.clearInterval(fallbackTimer);
        fallbackTimer = null;
      }
    };

    const handleDisconnect = () => {
      if (closed) return;
      clearTimers();
      consecutiveFailures += 1;
      if (consecutiveFailures >= 3) {
        setStatus("fallback");
        startFallbackPoll();
      } else {
        setStatus("reconnecting");
      }
      const delay = backoffMs;
      backoffMs = Math.min(backoffMs * 2, 15_000);
      reconnectTimer = window.setTimeout(() => {
        void connect();
      }, delay);
    };

    const connect = async () => {
      if (closed) return;
      const human = getHuman();
      if (!human || human.orgId !== orgId) {
        setStatus("fallback");
        startFallbackPoll();
        return;
      }

      setStatus(consecutiveFailures > 0 ? "reconnecting" : "connecting");
      let helloToken = human.token;
      if (!helloToken) {
        try {
          helloToken = await issueRoomSocketTicket(orgId, roomId);
        } catch (err: unknown) {
          if (closed) return;
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            closed = true;
            clearTimers();
            stopFallbackPoll();
            setStatus("offline");
            return;
          }
          handleDisconnect();
          return;
        }
        if (closed) return;
        if (!helloToken) {
          handleDisconnect();
          return;
        }
      }

      let ws: WebSocket;
      try {
        ws = new WebSocket(roomSocketUrl(orgId, roomId));
      } catch {
        setStatus("fallback");
        startFallbackPoll();
        return;
      }
      socket = ws;
      socketRef.current = ws;

      ws.addEventListener("open", () => {
        if (closed) {
          ws.close();
          return;
        }
        ws.send(buildHumanHelloFrame(helloToken, lastSeqRef.current));
      });

      ws.addEventListener("message", (ev) => {
        if (closed || typeof ev.data !== "string") return;
        const parsed = parseRoomSocketFrame(ev.data, roomId);
        if (parsed.kind === "ready") {
          backoffMs = 1000;
          consecutiveFailures = 0;
          stopFallbackPoll();
          setStatus("live");
          if (pingTimer === null) {
            pingTimer = window.setInterval(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(buildPingFrame());
              }
            }, 25_000);
          }
          return;
        }
        if (parsed.kind === "ephemeral" && parsed.ephemeral) {
          if (
            parsed.ephemeral.type === "pair.knock" &&
            typeof window !== "undefined" &&
            typeof window.dispatchEvent === "function" &&
            typeof CustomEvent !== "undefined"
          ) {
            window.dispatchEvent(
              new CustomEvent("kumiro:pair-knock", {
                detail: { roomId: parsed.ephemeral.room_id, data: parsed.ephemeral.data },
              }),
            );
          }
          onEphemeralRef.current?.(parsed.ephemeral);
          return;
        }
        if (parsed.kind === "event" && parsed.event) {
          if (typeof parsed.event.seq === "number" && parsed.event.seq > lastSeqRef.current) {
            lastSeqRef.current = parsed.event.seq;
          }
          onEventsRef.current([parsed.event]);
          if (
            parsed.event.type.startsWith("task.") ||
            parsed.event.type.startsWith("lease.") ||
            parsed.event.type.startsWith("room.paused") ||
            parsed.event.type.startsWith("room.resumed") ||
            parsed.event.type.startsWith("presence.") ||
            parsed.event.type.startsWith("delivery.") ||
            parsed.event.type.startsWith("deliveries.")
          ) {
            onHintRef.current?.(parsed.event.type);
          }
          return;
        }
        if (parsed.kind === "revoked") {
          closed = true;
          clearTimers();
          stopFallbackPoll();
          ws.close();
          setStatus("offline");
          notifyUnauthorized();
          return;
        }
      });

      ws.addEventListener("close", () => {
        if (socketRef.current === ws) {
          socketRef.current = null;
        }
        if (socket === ws) {
          handleDisconnect();
        }
      });
      ws.addEventListener("error", () => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      });
    };

    void connect();

    return () => {
      closed = true;
      clearTimers();
      stopFallbackPoll();
      if (socketRef.current === socket) {
        socketRef.current = null;
      }
      if (
        socket &&
        (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
      ) {
        socket.close(1000, "unmount");
      }
    };
  }, [attemptEpoch, enabled, orgId, roomId]);

  const sendTyping = useCallback((isTyping: boolean) => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (isTyping) {
      const now = Date.now();
      if (now - lastTypingTrueSentAtRef.current < TYPING_SEND_MIN_INTERVAL_MS) {
        return;
      }
      lastTypingTrueSentAtRef.current = now;
    }
    try {
      ws.send(buildTypingFrame(isTyping));
    } catch {
      // Best-effort ephemeral typing indicator.
    }
  }, []);

  return {
    status,
    reconnectNow: () => setAttemptEpoch((n) => n + 1),
    sendTyping,
  };
}
