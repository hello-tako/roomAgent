import type { RoomEnvelope } from "@ai-company/room";

export const parseSseCursor = (lastId?: string, sinceSeq?: string): number =>
  /^\d+$/.test(lastId ?? sinceSeq ?? "0") ? Number(lastId ?? sinceSeq ?? "0") : 0;

export const clampSseDurationMs = (raw?: string): number => {
  const n = Number(raw ?? "25000");
  return Number.isFinite(n) ? Math.max(200, Math.min(55_000, Math.floor(n))) : 25_000;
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
  await db
    .prepare(sql)
    .bind(orgId, roomId, empId, mode, at)
    .run()
    .catch(() => {});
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

export function createRoomSseResponse(input: {
  poll: (
    sinceSeq: number,
    timeoutMs: number,
  ) => Promise<{ decision: "ALLOW" | "DENY"; events: RoomEnvelope[]; nextSeq: number }>;
  sinceSeq: number;
  maxDurationMs: number;
  signal: AbortSignal;
  readyPayload: Record<string, unknown>;
  formatEvent: (ev: RoomEnvelope) => { eventName: string; data: unknown };
}): Response {
  const deadline = Date.now() + input.maxDurationMs;
  const enc = new TextEncoder();
  let cursor = input.sinceSeq;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (s: string) => controller.enqueue(enc.encode(s));
      emit(`event: ready\ndata: ${JSON.stringify(input.readyPayload)}\n\n`);
      try {
        while (!input.signal.aborted && Date.now() < deadline) {
          const waited = await input.poll(
            cursor,
            Math.min(Math.max(100, deadline - Date.now()), 25_000),
          );
          if (waited.decision !== "ALLOW") break;
          for (const ev of waited.events) {
            const { eventName, data } = input.formatEvent(ev);
            emit(`id: ${ev.seq}\nevent: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
          }
          cursor = waited.nextSeq;
          if (waited.events.length === 0) emit(`: keepalive ${Date.now()}\n\n`);
        }
      } finally {
        controller.close();
      }
    },
  });
  const headers = {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    "x-accel-buffering": "no",
  };
  return new Response(stream, { status: 200, headers });
}
