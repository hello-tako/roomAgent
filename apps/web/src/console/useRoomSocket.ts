import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ApiError,
  issueRoomSocketTicket,
  listRoomEvents,
  roomSocketUrl,
  type RoomEvent,
} from "../api/kumiro";
import { getHuman, notifyUnauthorized } from "../api/session";

export type RoomSocketStatus = "connecting" | "live" | "reconnecting" | "fallback" | "offline";

const TYPING_SEND_MIN_INTERVAL_MS = 700;

import {
  buildHumanHelloFrame,
  buildPingFrame,
  buildTypingFrame,
  parseRoomSocketFrame,
  type RoomEphemeralEvent,
} from "./room-socket-frames";

export { buildHumanHelloFrame, buildPingFrame, buildTypingFrame, parseRoomSocketFrame };
export type { RoomEphemeralEvent, RoomSocketEnvelope } from "./room-socket-frames";

interface UseRoomSocketOptions {
  orgId: string;
  roomId: string;
  enabled: boolean;
  lastSeq: number;
  onEvents: (incoming: RoomEvent[]) => void;
  onSyncPending?: () => void;
  onStateChangeHint?: (eventType: string) => void;
  onEphemeralEvent?: (event: RoomEphemeralEvent) => void;
}

export function useRoomSocket({
  orgId,
  roomId,
  enabled,
  lastSeq,
  onEvents,
  onSyncPending,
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
  const roomKey = enabled ? `${orgId}:${roomId}` : null;
  const roomKeyRef = useRef<string | null>(null);
  const lastSeqRef = useRef(0);

  // Invalidate the old socket at commit, before its passive cleanup runs.
  useLayoutEffect(() => {
    if (roomKeyRef.current !== roomKey) {
      roomKeyRef.current = roomKey;
      lastSeqRef.current = 0;
      lastTypingTrueSentAtRef.current = 0;
      socketRef.current = null;
    }
    if (enabled) lastSeqRef.current = Math.max(lastSeqRef.current, lastSeq);
  }, [enabled, roomKey, lastSeq]);

  const onSyncPendingRef = useRef(onSyncPending);
  onSyncPendingRef.current = onSyncPending;

  const onEventsRef = useRef(onEvents);
  onEventsRef.current = onEvents;

  const onHintRef = useRef(onStateChangeHint);
  onHintRef.current = onStateChangeHint;

  const onEphemeralRef = useRef(onEphemeralEvent);
  onEphemeralRef.current = onEphemeralEvent;

  useEffect(() => {
    if (!enabled || !orgId || !roomId) return;

    let closed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let fallbackTimer: number | null = null;
    let backoffMs = 1000;
    let consecutiveFailures = 0;
    const isCurrentRoom = () => !closed && roomKeyRef.current === roomKey;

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
        if (!isCurrentRoom() || document.hidden) return;
        onSyncPendingRef.current?.();
        void listRoomEvents(orgId, roomId, lastSeqRef.current)
          .then((res) => {
            if (!isCurrentRoom() || res.events.length === 0) return;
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
      if (!isCurrentRoom()) return;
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
      if (!isCurrentRoom()) return;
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
          if (!isCurrentRoom()) return;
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
        if (!isCurrentRoom()) return;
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
        if (!isCurrentRoom()) {
          ws.close();
          return;
        }
        ws.send(buildHumanHelloFrame(helloToken, lastSeqRef.current));
      });

      ws.addEventListener("message", (ev) => {
        if (!isCurrentRoom() || typeof ev.data !== "string") return;
        const parsed = parseRoomSocketFrame(ev.data, roomId);
        if (parsed.kind === "ready") {
          backoffMs = 1000;
          consecutiveFailures = 0;
          stopFallbackPoll();
          setStatus("live");
          if (pingTimer === null) {
            onSyncPendingRef.current?.();
            pingTimer = window.setInterval(() => {
              if (isCurrentRoom() && ws.readyState === WebSocket.OPEN) {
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

    if (typeof WebSocket === "undefined") {
      setStatus("fallback");
      startFallbackPoll();
    } else void connect();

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
  }, [attemptEpoch, enabled, orgId, roomId, roomKey]);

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
