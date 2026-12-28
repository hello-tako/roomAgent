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
