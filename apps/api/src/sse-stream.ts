import type { RoomEnvelope } from "@ai-company/room";

export const parseSseCursor = (lastId?: string, sinceSeq?: string): number =>
  /^\d+$/.test(lastId ?? sinceSeq ?? "0") ? Number(lastId ?? sinceSeq ?? "0") : 0;

export const clampSseDurationMs = (raw?: string): number => {
  const n = Number(raw ?? "25000");
  return Number.isFinite(n) ? Math.max(200, Math.min(50_000, Math.floor(n))) : 25_000;
};

export async function saveParticipantMode(
  db: D1Database,
  orgId: string,
  roomId: string,
  empId: string,
  mode: string,
  at: string,
): Promise<void> {
  const sql = `INSERT INTO room_participant_modes (org_id, room_id, employee_id, delivery_mode, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(org_id, room_id, employee_id) DO UPDATE SET delivery_mode = excluded.delivery_mode, updated_at = excluded.updated_at`;
  await db.prepare(sql).bind(orgId, roomId, empId, mode, at).run();
}

export const mapPresenceJson = (p: {
  employeeId: string;
  state: string;
  lastHeartbeatAt?: string | null;
  activeWorkCount?: number;
  deliveryMode?: string;
}) => ({
  employee_id: p.employeeId,
  state: p.state,
  last_heartbeat_at: p.lastHeartbeatAt ?? null,
  active_work_count: p.activeWorkCount ?? 0,
  delivery_mode: p.deliveryMode ?? "stream",
});

export async function cancelWaiterSafely(
  source: "sse" | "room_wait",
  waiterId: string,
  cancel: (id: string) => void | Promise<unknown>,
): Promise<void> {
  try {
    await cancel(waiterId);
  } catch {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "room.cancel_waiter_failed",
        source,
        waiter_id: waiterId,
      }),
    );
  }
}

export function createRoomSseResponse(input: {
  poll: (
    sinceSeq: number,
    timeoutMs: number,
    waiterId: string,
  ) => Promise<{ decision: "ALLOW" | "DENY"; events: RoomEnvelope[]; nextSeq: number }>;
  onCancelWaiter?: (waiterId: string) => void | Promise<unknown>;
  sinceSeq: number;
  maxDurationMs: number;
  signal: AbortSignal;
  readyPayload: Record<string, unknown>;
  formatEvent: (ev: RoomEnvelope) => { eventName: string; data: unknown };
}): Response {
  const deadline = Date.now() + input.maxDurationMs;
  const enc = new TextEncoder();
  let cursor = input.sinceSeq;
  let aborted = input.signal.aborted;
  let streamClosed = false;
  let wakeClose: (() => void) | null = null;
  let activeWaiterId: string | null = null;
  const cancelActiveWaiter = () => {
    if (!activeWaiterId) return;
    const wid = activeWaiterId;
    activeWaiterId = null;
    if (input.onCancelWaiter) void cancelWaiterSafely("sse", wid, input.onCancelWaiter);
  };
  const onAbort = () => {
    aborted = true;
    cancelActiveWaiter();
    wakeClose?.();
  };
  input.signal.addEventListener("abort", onAbort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (s: string): boolean => {
        if (aborted || streamClosed || input.signal.aborted) return false;
        try {
          controller.enqueue(enc.encode(s));
          return true;
        } catch {
          streamClosed = true;
          aborted = true;
          return false;
        }
      };
      try {
        if (!emit(`event: ready\ndata: ${JSON.stringify(input.readyPayload)}\n\n`)) return;
        const abortPromise = new Promise<null>((resolve) => {
          if (aborted || streamClosed || input.signal.aborted) {
            resolve(null);
            return;
          }
          wakeClose = () => resolve(null);
        });
        while (!aborted && !streamClosed && !input.signal.aborted && Date.now() < deadline) {
          const sliceMs = Math.min(Math.max(100, deadline - Date.now()), 25_000);
          const waiterId = crypto.randomUUID();
          activeWaiterId = waiterId;
          const waited = await Promise.race([input.poll(cursor, sliceMs, waiterId), abortPromise]);
          if (activeWaiterId === waiterId) activeWaiterId = null;
          if (
            !waited ||
            aborted ||
            streamClosed ||
            input.signal.aborted ||
            waited.decision !== "ALLOW"
          )
            break;
          for (const ev of waited.events) {
            const { eventName, data } = input.formatEvent(ev);
            if (!emit(`id: ${ev.seq}\nevent: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`))
              break;
          }
          cursor = waited.nextSeq;
          if (waited.events.length === 0 && !emit(`: keepalive ${Date.now()}\n\n`)) break;
        }
      } finally {
        cancelActiveWaiter();
        input.signal.removeEventListener("abort", onAbort);
        wakeClose = null;
        if (!streamClosed) {
          streamClosed = true;
          try {
            controller.close();
          } catch {
            /* stream already closed */
          }
        }
      }
    },
    cancel() {
      aborted = true;
      streamClosed = true;
      cancelActiveWaiter();
      input.signal.removeEventListener("abort", onAbort);
      wakeClose?.();
    },
  });
  const headers = {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    "x-accel-buffering": "no",
  };
  return new Response(stream, { status: 200, headers });
}
