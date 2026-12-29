import { expect, it } from "vitest";
import {
  humanInterruptEnabled,
  isStopCommand,
  parseInterruptScope,
  selectWakesToCancel,
  type InflightWake,
} from "../../../durable-objects/room/src/room-interrupt";

const w = (agentId: string, threadId: string | null): InflightWake => ({
  agentId,
  threadId,
  chainDepth: 1,
  startedAtMs: 0,
});
const inflight = [w("b", "t1"), w("a", "t1"), w("c", "t2"), w("d", null), w("a", "t2")];

it("flag only on for '1'", () => {
  expect(humanInterruptEnabled(undefined)).toBe(false);
  expect(humanInterruptEnabled("0")).toBe(false);
  expect(humanInterruptEnabled("1")).toBe(true);
});

it("scope parsing defaults to thread", () => {
  expect(parseInterruptScope(undefined)).toBe("thread");
  expect(parseInterruptScope("x")).toBe("thread");
  expect(parseInterruptScope("room")).toBe("room");
});

it("stop command detection", () => {
  expect(isStopCommand(" /stop ")).toBe(true);
  expect(isStopCommand("/CANCEL")).toBe(true);
  expect(isStopCommand("please /stop")).toBe(false);
});

it("agent and system messages never interrupt", () => {
  expect(selectWakesToCancel({ senderKind: "agent", threadId: "t1" }, inflight, "room")).toEqual(
    [],
  );
  expect(selectWakesToCancel({ senderKind: "system", threadId: "t1" }, inflight, "thread")).toEqual(
    [],
  );
});

it("human message cancels same-thread wakes only by default", () => {
  expect(selectWakesToCancel({ senderKind: "human", threadId: "t1" }, inflight, "thread")).toEqual([
    "a",
    "b",
  ]);
  expect(selectWakesToCancel({ senderKind: "human", threadId: null }, inflight, "thread")).toEqual([
    "d",
  ]);
});

it("room scope or stop cancels everything, deduped and sorted", () => {
  expect(selectWakesToCancel({ senderKind: "human", threadId: "t1" }, inflight, "room")).toEqual([
    "a",
    "b",
    "c",
    "d",
  ]);
  expect(
    selectWakesToCancel({ senderKind: "human", threadId: "t1", stop: true }, inflight, "thread"),
  ).toEqual(["a", "b", "c", "d"]);
  expect(selectWakesToCancel({ senderKind: "human", threadId: "t1" }, [], "room")).toEqual([]);
});

import { InflightWakeRegistry } from "../../../durable-objects/room/src/room-interrupt";

it("registry cancels same-thread wakes for a human message and removes them", () => {
  const r = new InflightWakeRegistry(1000, 4);
  r.record({ agentId: "a", threadId: "t1", chainDepth: 0, startedAtMs: 0 });
  r.record({ agentId: "b", threadId: "t2", chainDepth: 0, startedAtMs: 0 });
  expect(r.cancel({ senderKind: "human", threadId: "t1" }, "thread", 10)).toEqual(["a"]);
  expect(r.size).toBe(1);
  expect(r.cancel({ senderKind: "agent", threadId: "t2" }, "room", 10)).toEqual([]);
});

it("registry prunes expired and bounds size", () => {
  const r = new InflightWakeRegistry(1000, 2);
  r.record({ agentId: "a", threadId: null, chainDepth: 0, startedAtMs: 0 });
  r.record({ agentId: "b", threadId: null, chainDepth: 0, startedAtMs: 1 });
  r.record({ agentId: "c", threadId: null, chainDepth: 0, startedAtMs: 2 });
  expect(r.size).toBe(2);
  expect(r.cancel({ senderKind: "human", threadId: null }, "room", 5000)).toEqual([]);
  expect(r.size).toBe(0);
});
