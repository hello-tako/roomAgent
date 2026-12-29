import { describe, expect, it } from "vitest";
import {
  readyNodes,
  taskDagEnabled,
  unreachableNodes,
  validateDag,
} from "../../../durable-objects/task/src/task-dag";

const plan = [
  { id: "a" },
  { id: "b", dependsOn: ["a"] },
  { id: "c", dependsOn: ["a"] },
  { id: "d", dependsOn: ["b", "c"] },
];

describe("task-dag", () => {
  it("flag is on only for '1'", () => {
    expect(taskDagEnabled("1")).toBe(true);
    expect(taskDagEnabled("0")).toBe(false);
    expect(taskDagEnabled(undefined)).toBe(false);
  });
  it("orders a valid plan", () => {
    expect(validateDag(plan)).toEqual({ ok: true, order: ["a", "b", "c", "d"] });
  });
  it("rejects bad plans", () => {
    expect(validateDag([])).toMatchObject({ error: "empty" });
    expect(validateDag([{ id: "a" }, { id: "a" }])).toMatchObject({ error: "duplicate_id" });
    expect(validateDag([{ id: "a", dependsOn: ["a"] }])).toMatchObject({
      error: "self_dependency",
    });
    expect(validateDag([{ id: "a", dependsOn: ["x"] }])).toMatchObject({
      error: "unknown_dependency",
    });
    expect(
      validateDag([
        { id: "a", dependsOn: ["b"] },
        { id: "b", dependsOn: ["a"] },
      ]),
    ).toMatchObject({ error: "cycle" });
  });
  it("computes ready nodes", () => {
    expect(readyNodes(plan, {})).toEqual(["a"]);
    expect(readyNodes(plan, { a: "done" })).toEqual(["b", "c"]);
    expect(readyNodes(plan, { a: "done", b: "running", c: "done" })).toEqual([]);
    expect(readyNodes(plan, { a: "done", b: "done", c: "done" })).toEqual(["d"]);
  });
  it("finds unreachable nodes transitively", () => {
    expect(unreachableNodes(plan, { a: "done", b: "failed" })).toEqual(["d"]);
    expect(unreachableNodes(plan, { a: "blocked" })).toEqual(["b", "c", "d"]);
    expect(unreachableNodes(plan, { a: "done" })).toEqual([]);
  });
});
