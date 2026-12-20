import { afterEach, expect, it, vi } from "vitest";
import { WakeDispatcher, type AgentRunnerInput } from "../src/dispatcher.js";
import { WakeStore } from "../src/store.js";
const event = (seq: number) => ({
  type: "message.created",
  seq,
  room_id: "room_1",
  actor_id: "human",
  actor_type: "human",
  data: { mentions: ["emp_1"] },
});
afterEach(() => {
  vi.useRealTimers();
});
function setup(delay = 0) {
  vi.useFakeTimers();
  const store = new WakeStore();
  const calls: number[][] = [];
  const client = { roomContext: async () => ({ ok: true }) } as never;
  const adapter = {
    run: async ({ batch }: AgentRunnerInput) => {
      calls.push(batch.events.map((e) => e.seq));
      if (delay) await new Promise((r) => setTimeout(r, delay));
      return {};
    },
  };
  const dispatcher = new WakeDispatcher(store, "room_1", new Map([["emp_1", { client, adapter }]]));
  return { store, calls, dispatcher };
}
it("AC-01 coalesces after the last of two pings 300 ms apart", async () => {
  const { store, calls, dispatcher } = setup();
  dispatcher.ingest([event(5)]);
  await vi.advanceTimersByTimeAsync(300);
  dispatcher.ingest([event(6)]);
  await vi.advanceTimersByTimeAsync(1499);
  expect(calls).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls).toEqual([[5, 6]]);
  expect(store.checkpoint("room_1", "emp_1").last_dispatched_seq).toBe(6);
  await dispatcher.stop();
  store.close();
});
it("AC-06 queues exactly one follow-up during a ten second turn", async () => {
  const { store, calls, dispatcher } = setup(10000);
  dispatcher.ingest([event(10)]);
  await vi.advanceTimersByTimeAsync(1500);
  dispatcher.ingest([event(11), event(12)]);
  await vi.advanceTimersByTimeAsync(9999);
  expect(calls).toEqual([[10]]);
  expect(store.checkpoint("room_1", "emp_1").dirty_max_seq).toBe(12);
  await vi.advanceTimersByTimeAsync(2);
  expect(calls).toEqual([[10], [11, 12]]);
  await vi.advanceTimersByTimeAsync(10000);
  await dispatcher.stop();
  expect(store.checkpoint("room_1", "emp_1").last_dispatched_seq).toBe(12);
  store.close();
});
