import { describe, expect, it } from "vitest";
import { criticalPath, dagProgress } from "../../../durable-objects/task/src/task-dag-progress";

const plan = [
  { id: "a" },
  { id: "b", dependsOn: ["a"] },
  { id: "c", dependsOn: ["a"] },
  { id: "d", dependsOn: ["b", "c"] },
  { id: "e", dependsOn: ["d"] },
];

describe("task-dag-progress", () => {
  it("not started: root is ready", () => {
    const p = dagProgress(plan, {});
    expect(p.state).toBe("not_started");
    expect(p.ready).toEqual(["a"]);
    expect(p.percentDone).toBe(0);
  });
  it("in progress", () => {
    const p = dagProgress(plan, { a: "done", b: "running" });
    expect(p.state).toBe("in_progress");
    expect(p.ready).toEqual(["c"]);
    expect(p.percentDone).toBe(20);
  });
  it("stuck when a dependency failed", () => {
    const p = dagProgress(plan, { a: "done", b: "failed", c: "done" });
    expect(p.state).toBe("stuck");
    expect(p.unreachable).toEqual(["d", "e"]);
  });
  it("complete", () => {
    const s = Object.fromEntries(plan.map((n) => [n.id, "done" as const]));
    expect(dagProgress(plan, s)).toMatchObject({ state: "complete", percentDone: 100 });
  });
  it("empty plan is stuck with 0%", () => {
    expect(dagProgress([], {})).toMatchObject({ total: 0, percentDone: 0, state: "stuck" });
  });
  it("critical path", () => {
    expect(criticalPath(plan)).toEqual(["a", "b", "d", "e"]);
    expect(criticalPath([])).toEqual([]);
  });
});
