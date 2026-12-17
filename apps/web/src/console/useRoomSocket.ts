import { useEffect, useRef, useState } from "react";
import {
  ApiError,
  issueRoomSocketTicket,
  listRoomEvents,
  normalizeRoomEvent,
  roomSocketUrl,
  type RoomEvent,
} from "../api/kumiro";
import { getHuman, notifyUnauthorized } from "../api/session";

export type RoomSocketStatus = "connecting" | "live" | "reconnecting" | "fallback";

export interface RoomSocketEnvelope {
  v?: number;
  type: string;
  event_id?: string;
  seq?: number;
  ts?: string;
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

export function parseRoomSocketFrame(
  raw: string,
  roomId: string,
): {
  kind: "ready" | "pong" | "revoked" | "error" | "event" | "ignore";
  event?: RoomEvent;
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
}

export function useRoomSocket({
  orgId,
  roomId,
  enabled,
  lastSeq,
  onEvents,
  onStateChangeHint,
}: UseRoomSocketOptions): { status: RoomSocketStatus; reconnectNow: () => void } {
  const [status, setStatus] = useState<RoomSocketStatus>("connecting");
  const [attemptEpoch, setAttemptEpoch] = useState(0);

  const lastSeqRef = useRef(lastSeq);
  lastSeqRef.current = Math.max(lastSeqRef.current, lastSeq);

  const onEventsRef = useRef(onEvents);
  onEventsRef.current = onEvents;

  const onHintRef = useRef(onStateChangeHint);
  onHintRef.current = onStateChangeHint;

  useEffect(() => {
    lastSeqRef.current = 0;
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
            setStatus("fallback");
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
          setStatus("fallback");
          notifyUnauthorized();
          return;
        }
      });

      ws.addEventListener("close", () => {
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
      if (
        socket &&
        (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
      ) {
        socket.close(1000, "unmount");
      }
    };
  }, [attemptEpoch, enabled, orgId, roomId]);

  return {
    status,
    reconnectNow: () => setAttemptEpoch((n) => n + 1),
  };
}
