import { expect, it } from "vitest";
import {
  pickUnmentionedWakeTargets,
  targetedWakeEnabled,
} from "../../../durable-objects/room/src/room-wake";

const all = () => true;

it("flag is on only for exactly '1'", () => {
  expect(targetedWakeEnabled(undefined)).toBe(false);
  expect(targetedWakeEnabled("0")).toBe(false);
  expect(targetedWakeEnabled("1")).toBe(true);
});

it("wakes the lead first, then the task assignee, deduped", () => {
  expect(
    pickUnmentionedWakeTargets({
      memberIds: ["a", "b", "c"],
      leadIds: new Set(["b"]),
      assigneeIds: ["c", "b"],
      eligible: all,
    }),
  ).toEqual(["b", "c"]);
});

it("skips ineligible and non-member ids and returns [] with no lead or assignee", () => {
  expect(
    pickUnmentionedWakeTargets({
      memberIds: ["a", "b"],
      leadIds: new Set(["a"]),
      assigneeIds: ["zzz", "b"],
      eligible: (id) => id !== "a",
    }),
  ).toEqual(["b"]);
  expect(
    pickUnmentionedWakeTargets({
      memberIds: ["a"],
      leadIds: new Set(),
      assigneeIds: [],
      eligible: all,
    }),
  ).toEqual([]);
});
