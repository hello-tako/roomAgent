import { setTimeout as sleep } from "node:timers/promises";
import { normalizeWake, type RoomWakeState, type WakeEvent } from "@ai-company/wake-core";
import type { McpClient } from "./mcp-client.js";
import { pollRoom } from "./poller.js";
import type { WakeStore } from "./store.js";

export interface WakeStreamSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code?: number; reason?: string }) => void,
  ): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export type WakeStreamSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => WakeStreamSocket;

export type AgentTransportMode = "ws" | "poll_fallback" | "reconnecting" | "stopped";

export interface AgentStreamOptions {
  client: McpClient;
  store: WakeStore;
  orgId?: string;
  employeeId: string;
  rooms: readonly string[];
  signal?: AbortSignal;
  transport?: "ws_first" | "poll_only";
  wsFactory?: WakeStreamSocketFactory;
  pollFallbackAfterFailures?: number;
  pollFallbackWindowMs?: number;
  pingIntervalMs?: number;
  onRoomEvents: (
    roomId: string,
    events: WakeEvent[],
    state: RoomWakeState,
    nextSeq: number,
  ) => void;
  onStateChange?: (mode: AgentTransportMode) => void;
}

export const WS_RECONNECT_MIN_MS = 1_000;
export const WS_RECONNECT_MAX_MS = 30_000;

export function wsReconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const safe = Math.max(1, Math.floor(attempt));
  const base = Math.min(WS_RECONNECT_MAX_MS, WS_RECONNECT_MIN_MS * 2 ** (safe - 1));
  const jitter = 0.8 + Math.max(0, Math.min(1, random())) * 0.4;
  return Math.max(WS_RECONNECT_MIN_MS, Math.min(WS_RECONNECT_MAX_MS, Math.round(base * jitter)));
}

export function buildAgentWakeStreamUrl(
  mcpUrl: string,
  orgId: string,
  employeeId: string,
  resumeFrom?: number,
): string {
  const u = new URL(mcpUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = `/orgs/${encodeURIComponent(orgId)}/agents/${encodeURIComponent(employeeId)}/stream`;
  u.search = "?wake_events=2";
  if (typeof resumeFrom === "number" && Number.isInteger(resumeFrom) && resumeFrom > 0) {
    u.searchParams.set("resume_from", String(resumeFrom));
  }
  return u.toString();
}

export interface ParsedWakeFrame {
  kind: "ping" | "pong" | "events" | "control" | "ignore";
  roomId?: string;
  events: WakeEvent[];
  nextSeq?: number;
  roomState?: RoomWakeState;
  streamSeq?: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseWakeStreamFrame(raw: unknown, targetEmployeeId?: string): ParsedWakeFrame {
  if (typeof raw !== "string") return { kind: "ignore", events: [] };
  const trimmed = raw.trim();
  if (trimmed === "ping") return { kind: "ping", events: [] };
  if (trimmed === "pong") return { kind: "pong", events: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: "ignore", events: [] };
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") {
    return { kind: "ignore", events: [] };
  }

  const type = parsed.type;
  if (type === "ping") return { kind: "ping", events: [] };
  if (type === "pong") return { kind: "pong", events: [] };
  if (type === "stream.ready" || type === "stream.evicted" || type === "auth.ok") {
    return { kind: "control", events: [] };
  }

  const data = isRecord(parsed.data) ? parsed.data : {};
  const streamSeq =
    typeof parsed.seq === "number" && Number.isSafeInteger(parsed.seq) && parsed.seq >= 0
      ? parsed.seq
      : undefined;

  // V14 v:2 coalesced wake batch frame: { v: 2, type: "wake.batch", data: { room_id, events: [...] } }
  if (type === "wake.batch" && Array.isArray(data.events)) {
    const roomId = typeof data.room_id === "string" ? data.room_id : undefined;
    const normalized: WakeEvent[] = [];
    let maxSeq = 0;
    for (const item of data.events) {
      if (!isRecord(item)) continue;
      const itemRoom = typeof item.room_id === "string" ? item.room_id : (roomId ?? "");
      const itemSeq =
        typeof item.seq === "number" && Number.isSafeInteger(item.seq) && item.seq > 0
          ? item.seq
          : 0;
      if (!itemRoom || !itemSeq) continue;
      const itemData = isRecord(item.data) ? item.data : {};
      normalized.push(
        normalizeWake({
          room_id: itemRoom,
          seq: itemSeq,
          type: typeof item.type === "string" ? item.type : "message.created",
          data: itemData,
        }),
      );
      if (itemSeq > maxSeq) maxSeq = itemSeq;
    }
    normalized.sort((a, b) => a.seq - b.seq);
    return {
      kind: normalized.length > 0 ? "events" : "ignore",
      roomId: roomId ?? normalized[0]?.room_id,
      events: normalized,
      nextSeq: maxSeq > 0 ? maxSeq : undefined,
      roomState:
        typeof data.room_state === "string" ? { paused: data.room_state === "paused" } : undefined,
      streamSeq,
    };
  }

  const roomId =
    typeof data.room_id === "string"
      ? data.room_id
      : typeof parsed.room_id === "string"
        ? parsed.room_id
        : undefined;
  const roomSeq =
    typeof data.room_seq === "number" && Number.isSafeInteger(data.room_seq) && data.room_seq > 0
      ? data.room_seq
      : typeof data.seq === "number" && Number.isSafeInteger(data.seq) && data.seq > 0
        ? data.seq
        : typeof parsed.seq === "number" && Number.isSafeInteger(parsed.seq) && parsed.seq > 0
          ? parsed.seq
          : 0;
  if (!roomId || !roomSeq) {
    return { kind: "ignore", events: [], streamSeq };
  }

  // Real AgentDO v2 `wake.dispatch` frame from RoomDO.flushWakeOutbox:
  // { type: "wake.dispatch", data: { room_id, room_seq, events_json, mentions_json?, actor_type, actor_id, body } }
  if (type === "wake.dispatch") {
    let items: Array<Record<string, unknown>> = [];
    if (Array.isArray(data.events)) {
      items = data.events.filter(isRecord);
    } else if (typeof data.events_json === "string" && data.events_json.trim().length > 0) {
      try {
        const parsedEvents = JSON.parse(data.events_json) as unknown;
        if (Array.isArray(parsedEvents)) items = parsedEvents.filter(isRecord);
      } catch {
        items = [];
      }
    }
    const hasMentionsField =
      data.mentions_json !== undefined ||
      data.mentions !== undefined ||
      targetEmployeeId !== undefined;
    const normalized: WakeEvent[] = [];
    let maxSeq = 0;
    if (items.length > 0) {
      for (const item of items) {
        const itemSeq =
          typeof item.seq === "number" && Number.isSafeInteger(item.seq) && item.seq > 0
            ? item.seq
            : roomSeq;
        const itemData: Record<string, unknown> = {
          ...item,
          room_id: roomId,
          room_seq: itemSeq,
          actor_type: item.actor_type ?? data.actor_type,
          actor_id: item.actor_id ?? data.actor_id,
          body: item.body ?? data.body,
          ...(targetEmployeeId ? { target_employee_id: targetEmployeeId } : {}),
        };
        const itemMentioned =
          item.mentioned === true || data.mentions_json !== undefined || Boolean(targetEmployeeId);
        if (itemMentioned && hasMentionsField && targetEmployeeId) {
          itemData.mentions = [targetEmployeeId];
        }
        normalized.push(
          normalizeWake({
            room_id: roomId,
            seq: itemSeq,
            type: "message.created",
            data: itemData,
          }),
        );
        if (itemSeq > maxSeq) maxSeq = itemSeq;
      }
    } else {
      const synthData: Record<string, unknown> = {
        ...data,
        room_id: roomId,
        room_seq: roomSeq,
        ...(targetEmployeeId
          ? { target_employee_id: targetEmployeeId, mentions: [targetEmployeeId] }
          : {}),
      };
      normalized.push(
        normalizeWake({
          room_id: roomId,
          seq: roomSeq,
          type: "message.created",
          data: synthData,
        }),
      );
      maxSeq = roomSeq;
    }
    normalized.sort((a, b) => a.seq - b.seq);
    return {
      kind: normalized.length > 0 ? "events" : "ignore",
      roomId,
      events: normalized,
      nextSeq: Math.max(maxSeq, roomSeq),
      roomState:
        typeof data.room_state === "string" ? { paused: data.room_state === "paused" } : undefined,
      streamSeq,
    };
  }

  // Real AgentDO v2 frames: `mention.created`, `message.created`, `room.message`, `ambient.wake`, `task.ready`
  const eventData: Record<string, unknown> = { ...data };
  let normalizedType = type;
  if (type === "mention.created" || type === "message.created" || type === "room.message") {
    const evtType = typeof data.event_type === "string" ? data.event_type : "";
    if (evtType === "ambient.wake" || evtType === "task.ready") {
      normalizedType = "message.created";
      const inferred =
        typeof data.target_employee_id === "string"
          ? data.target_employee_id
          : typeof data.assignee_id === "string"
            ? data.assignee_id
            : targetEmployeeId;
      if (inferred && eventData.mentions === undefined && eventData.mentions_json === undefined) {
        eventData.mentions = [inferred];
      }
    } else if (type === "mention.created") {
      normalizedType = "message.created";
      if (eventData.mentions === undefined && eventData.mentions_json === undefined) {
        const inferred =
          typeof data.target_employee_id === "string" ? data.target_employee_id : targetEmployeeId;
        if (inferred) eventData.mentions = [inferred];
      }
    }
  } else if (type === "ambient.wake" || type === "task.ready") {
    normalizedType = "message.created";
    const inferred =
      typeof data.target_employee_id === "string"
        ? data.target_employee_id
        : typeof data.assignee_id === "string"
          ? data.assignee_id
          : targetEmployeeId;
    if (inferred && eventData.mentions === undefined && eventData.mentions_json === undefined) {
      eventData.mentions = [inferred];
    }
  }
  if (targetEmployeeId && eventData.target_employee_id === undefined) {
    eventData.target_employee_id = targetEmployeeId;
  }

  const event = normalizeWake({
    room_id: roomId,
    seq: roomSeq,
    type: normalizedType,
    data: eventData,
  });
  return {
    kind: "events",
    roomId,
    events: [event],
    nextSeq: roomSeq,
    roomState:
      typeof data.room_state === "string" ? { paused: data.room_state === "paused" } : undefined,
    streamSeq,
  };
}

export function defaultWakeSocketFactory(
  url: string,
  headers: Record<string, string>,
): WakeStreamSocket {
  const WsCtor = (
    globalThis as unknown as {
      WebSocket?: new (
        url: string,
        options?: { headers?: Record<string, string> },
      ) => WakeStreamSocket;
    }
  ).WebSocket;
  if (!WsCtor) {
    throw new Error("WEBSOCKET_UNAVAILABLE");
  }
  return new WsCtor(url, { headers });
}

const MAX_CATCHUP_PAGES = 50;

async function catchUpRoomAllPages(
  client: McpClient,
  store: WakeStore,
  roomId: string,
  employeeId: string,
  onRoomEvents: AgentStreamOptions["onRoomEvents"],
  signal?: AbortSignal,
): Promise<boolean> {
  let since = store.cursor(roomId, employeeId);
  let completed = false;
  for (let pageIdx = 0; pageIdx < MAX_CATCHUP_PAGES; pageIdx += 1) {
    if (signal?.aborted) return false;
    const page = await client.roomWait(roomId, since, 1_000);
    if (page.truncated) {
      await client.roomContext(roomId).catch(() => {});
    }
    const events = (page.events ?? [])
      .filter(
        (e): e is Record<string, unknown> & { seq: number; type: string } =>
          typeof e.seq === "number" &&
          Number.isSafeInteger(e.seq) &&
          e.seq > since &&
          typeof e.type === "string",
      )
      .sort((a, b) => a.seq - b.seq)
      .map((e) =>
        normalizeWake({
          room_id: roomId,
          seq: e.seq,
          type: e.type,
          data: isRecord(e.data) ? e.data : {},
        }),
      );
    const contiguous: typeof events = [];
    let expected = since + 1;
    for (const event of events) {
      if (event.seq !== expected) break;
      contiguous.push(event);
      expected += 1;
    }
    const nextSeq = contiguous.at(-1)?.seq ?? since;
    if (contiguous.length > 0) {
      onRoomEvents(roomId, contiguous, { paused: page.room_state === "paused" }, nextSeq);
    }
    if (contiguous.length < events.length) return false;
    if (contiguous.length === 0 || nextSeq <= since) {
      completed = (page.next_seq ?? since) <= since;
      return completed;
    }
    since = nextSeq;
  }
  return completed;
}

async function runPollFallbackWindow(
  options: AgentStreamOptions,
  windowMs: number | null,
): Promise<void> {
  options.onStateChange?.("poll_fallback");
  const localAbort = new AbortController();
  const onParentAbort = () => localAbort.abort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer =
    windowMs !== null && windowMs > 0 ? setTimeout(() => localAbort.abort(), windowMs) : null;

  try {
    await Promise.all(
      options.rooms.map((roomId) =>
        pollRoom(options.client, options.store, roomId, options.employeeId, {
          signal: localAbort.signal,
          onEvents: (events, state, nextSeq) =>
            options.onRoomEvents(roomId, events, state, nextSeq),
        }),
      ),
    );
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Per-agent WebSocket-first event listener (`AgentDO /stream?wake_events=2`) with:
 * - Zero-loss catch-up on initial connect & every reconnect (`room_wait` delta sync)
 * - Automatic exponential backoff reconnect (`1s..30s`)
 * - Seamless `room_wait` long-poll fallback when WS is unavailable or blocked
 */
export async function streamAgentRooms(options: AgentStreamOptions): Promise<void> {
  const {
    client,
    store,
    employeeId,
    rooms,
    signal,
    transport = "ws_first",
    wsFactory = defaultWakeSocketFactory,
    pollFallbackAfterFailures = 2,
    pollFallbackWindowMs = 30_000,
    pingIntervalMs = 25_000,
    onRoomEvents,
    onStateChange,
  } = options;

  if (rooms.length === 0) return;

  if (transport === "poll_only") {
    await runPollFallbackWindow(options, null);
    onStateChange?.("stopped");
    return;
  }

  let resolvedOrgId = options.orgId;
  if (!resolvedOrgId) {
    const who = await client.whoami().catch(() => null);
    if (who?.org_id) {
      resolvedOrgId = who.org_id;
    }
  }
  if (!resolvedOrgId) {
    // Cannot build AgentDO stream URL without org_id -> fall back cleanly to per-agent room_wait
    await runPollFallbackWindow(options, null);
    onStateChange?.("stopped");
    return;
  }

  const roomSet = new Set(rooms);
  let consecutiveFailures = 0;
  let resumeFrom = store.cursor("__agent_stream__", employeeId);

  while (!signal?.aborted) {
    let opened = false;
    try {
      const wsUrl = buildAgentWakeStreamUrl(client.endpoint, resolvedOrgId, employeeId, resumeFrom);
      const socket = wsFactory(wsUrl, client.headers());

      await new Promise<void>((resolve) => {
        let settled = false;
        let expectedStreamSeq = resumeFrom;
        let pingTimer: ReturnType<typeof setInterval> | null = null;
        const catchingUp = new Set<string>(rooms);
        const bufferedFrames = new Map<
          string,
          Array<{ parsed: ParsedWakeFrame; nextSeq: number }>
        >();
        const finish = () => {
          if (settled) return;
          settled = true;
          if (pingTimer) clearInterval(pingTimer);
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          try {
            socket.close(1000, "daemon_shutdown");
          } catch {
            /* ignore */
          }
          finish();
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        socket.addEventListener("open", () => {
          opened = true;
          consecutiveFailures = 0;
          onStateChange?.("ws");
          // Catch up ALL missed pages per room before releasing buffered live WS frames,
          // preventing out-of-order delivery & cursor races during reconnect catch-up.
          for (const roomId of rooms) {
            void catchUpRoomAllPages(client, store, roomId, employeeId, onRoomEvents, signal)
              .then((caughtUp) => {
                if (!caughtUp) return;
                catchingUp.delete(roomId);
                const pending = bufferedFrames.get(roomId);
                bufferedFrames.delete(roomId);
                if (!pending || pending.length === 0) return;
                const currentCursor = store.cursor(roomId, employeeId);
                const merged: WakeEvent[] = [];
                let latestCursor = currentCursor;
                let latestState: RoomWakeState = {};
                for (const item of pending) {
                  if (item.nextSeq > latestCursor) latestCursor = item.nextSeq;
                  if (item.parsed.roomState) latestState = item.parsed.roomState;
                  for (const ev of item.parsed.events) {
                    if (ev.seq > currentCursor) merged.push(ev);
                  }
                }
                merged.sort((a, b) => a.seq - b.seq);
                if (merged.length > 0 || latestCursor > currentCursor) {
                  onRoomEvents(
                    roomId,
                    merged,
                    latestState,
                    Math.max(latestCursor, merged.at(-1)?.seq ?? currentCursor),
                  );
                }
              })
              .catch(() => {
                // Keep the live buffer until this socket closes; a failed catch-up
                // must never release frames out of order.
              });
          }
          pingTimer = setInterval(() => {
            try {
              socket.send("ping");
            } catch {
              /* close handler will reconnect */
            }
          }, pingIntervalMs);
        });

        socket.addEventListener("message", (evt) => {
          const parsed = parseWakeStreamFrame(evt.data, employeeId);
          if (parsed.kind === "ping") {
            try {
              socket.send("pong");
            } catch {
              /* ignore */
            }
            return;
          }
          if (parsed.streamSeq !== undefined) {
            if (parsed.streamSeq <= resumeFrom) return;
            if (parsed.streamSeq !== expectedStreamSeq + 1) {
              try {
                socket.close(4002, "stream_gap");
              } catch {
                /* ignore */
              }
              return;
            }
            try {
              if (!store.acceptStreamFrame(employeeId, parsed.streamSeq, parsed)) return;
              expectedStreamSeq = parsed.streamSeq;
              resumeFrom = parsed.streamSeq;
            } catch {
              try {
                socket.close(4002, "stream_persist_failed");
              } catch {
                /* ignore */
              }
              return;
            }
          }
          if (parsed.kind === "events" && parsed.roomId && roomSet.has(parsed.roomId)) {
            const nextSeq = parsed.nextSeq ?? parsed.events.at(-1)?.seq ?? 0;
            if (catchingUp.has(parsed.roomId)) {
              const list = bufferedFrames.get(parsed.roomId) ?? [];
              list.push({ parsed, nextSeq });
              bufferedFrames.set(parsed.roomId, list);
            } else {
              onRoomEvents(parsed.roomId, parsed.events, parsed.roomState ?? {}, nextSeq);
            }
          }
        });

        socket.addEventListener("error", () => {
          if (!opened) {
            try {
              socket.close();
            } catch {
              /* ignore */
            }
            finish();
          }
        });

        socket.addEventListener("close", () => {
          finish();
        });
      });
    } catch {
      opened = false;
    }

    if (signal?.aborted) break;

    if (!opened) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= pollFallbackAfterFailures) {
        await runPollFallbackWindow(options, pollFallbackWindowMs);
        consecutiveFailures = 0;
        continue;
      }
    } else {
      consecutiveFailures = 1;
    }

    onStateChange?.("reconnecting");
    await sleep(wsReconnectDelayMs(consecutiveFailures), undefined, { signal }).catch(() => {});
  }

  onStateChange?.("stopped");
}
