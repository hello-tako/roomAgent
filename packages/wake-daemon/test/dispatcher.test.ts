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
function setup(delay = 0, config: ConstructorParameters<typeof WakeDispatcher>[3] = {}) {
  vi.useFakeTimers();
  const store = new WakeStore();
  const calls: number[][] = [];
  const notes: unknown[] = [];
  const client = {
    roomContext: async () => ({ ok: true }),
    callTool: async (...args: unknown[]) => notes.push(args),
  } as never;
  const adapter = {
    run: async ({ batch }: AgentRunnerInput) => {
      calls.push(batch.events.map((e) => e.seq));
      if (delay) await new Promise((r) => setTimeout(r, delay));
      return {};
    },
  };
  const dispatcher = new WakeDispatcher(
    store,
    "room_1",
    new Map([["emp_1", { client, adapter }]]),
    config,
  );
  return { store, calls, notes, dispatcher };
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
const tripped = (store: WakeStore) =>
  store.db.prepare("SELECT * FROM wake_audit_log WHERE status='TRIPPED'").all();
it("transient rate limit defers wakes and eventually runs every event", async () => {
  const { store, calls, notes, dispatcher } = setup(0, {
    breaker_transient: true,
    coalesce_window_ms: 0,
  });
  for (let seq = 1; seq <= 8; seq++) {
    dispatcher.ingest([event(seq)]);
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(calls).toEqual([[1], [2], [3], [4]]);
  expect(store.checkpoint("room_1", "emp_1").retry_at).toBeGreaterThan(Date.now());
  for (let i = 0; i < 9; i++) await vi.advanceTimersByTimeAsync(10_000);
  expect(calls.flat()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(store.checkpoint("room_1", "emp_1").last_dispatched_seq).toBe(8);
  expect(tripped(store)).toEqual([]);
  expect(notes).toEqual([]);
  await dispatcher.stop();
  store.close();
});
it("transient rate limit heals a persisted ROOM_RATE_LIMIT trip", async () => {
  const { store, calls, notes, dispatcher } = setup(0, { breaker_transient: true });
  dispatcher.ingest([event(1)]);
  store.setChain("room_1", { ...store.chain("room_1"), tripped_reason: "ROOM_RATE_LIMIT" });
  await vi.advanceTimersByTimeAsync(1500);
  expect(calls).toEqual([[1]]);
  expect(store.chain("room_1").tripped_reason).toBeUndefined();
  expect(tripped(store)).toEqual([]);
  expect(notes).toEqual([]);
  await dispatcher.stop();
  store.close();
});
it("breaker.reset wakes the runners of a tripped chain", async () => {
  const { store, calls, dispatcher } = setup();
  const chain = store.chain("room_1");
  chain.tripped_reason = "MAX_AUTONOMOUS_HOPS_REACHED";
  store.setChain("room_1", chain);
  dispatcher.ingest([
    {
      type: "breaker.reset",
      seq: 20,
      room_id: "room_1",
      actor_id: "human",
      actor_type: "human",
      data: {},
    },
  ]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(calls).toContainEqual([20]);
  expect(store.chain("room_1").tripped_reason).toBeUndefined();
  await dispatcher.stop();
  store.close();
});
