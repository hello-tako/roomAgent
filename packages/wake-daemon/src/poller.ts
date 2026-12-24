import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { normalizeWake, type WakeEvent, type RoomWakeState } from "@ai-company/wake-core";
import type { McpClient } from "./mcp-client.js";
import type { WakeStore } from "./store.js";
const page = z.object({
  next_seq: z.number().int().safe().nonnegative(),
  room_state: z.string().optional(),
  truncated: z.boolean().optional(),
  events: z.array(
    z
      .object({
        type: z.string(),
        seq: z.number().int().safe().positive(),
        data: z.record(z.unknown()),
      })
      .passthrough(),
  ),
});
export async function pollRoom(
  client: McpClient,
  store: WakeStore,
  room: string,
  observer: string,
  options: {
    signal?: AbortSignal;
    onEvents: (events: WakeEvent[], state: RoomWakeState, next: number) => void;
  },
) {
  let attempt = 0;
  while (!options.signal?.aborted) {
    try {
      const since = store.cursor(room, observer);
      const p = page.parse(await client.roomWait(room, since));
      if (p.truncated) await client.roomContext(room);
      const events = p.events
        .filter((e) => e.seq > since && e.seq <= p.next_seq)
        .sort((a, b) => a.seq - b.seq);
      const contiguous: typeof events = [];
      let expected = since + 1;
      for (const event of events) {
        if (event.seq !== expected) break;
        contiguous.push(event);
        expected += 1;
      }
      if (p.next_seq < since || (p.events.length > 0 && contiguous.length === 0))
        throw new Error("INVALID_PAGE");
      const next = contiguous.at(-1)?.seq ?? since;
      options.onEvents(
        contiguous.map((e) => normalizeWake({ ...e, room_id: room })),
        { paused: p.room_state === "paused" },
        next,
      );
      attempt = 0;
    } catch {
      if (!attempt) console.warn("ROOM_POLL_RETRY", room);
      await sleep(
        Math.min(15000, 1000 * 2 ** Math.min(5, attempt++) * (0.8 + Math.random() * 0.4)),
        undefined,
        { signal: options.signal },
      ).catch(() => {});
    }
  }
}
