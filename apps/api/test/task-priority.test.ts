import { describe, expect, it } from "vitest";
import {
  orderTasks,
  priorityScore,
  taskPriorityEnabled,
} from "../../../durable-objects/task/src/task-priority";

describe("task priority (KUMIRO_V14_TASK_PRIORITY)", () => {
  it("flag on only for '1'", () => {
    expect(taskPriorityEnabled(undefined)).toBe(false);
    expect(taskPriorityEnabled("0")).toBe(false);
    expect(taskPriorityEnabled("1")).toBe(true);
  });
  it("higher priority first, clamped", () => {
    const o = orderTasks(
      [
        { id: "a", priority: 0 },
        { id: "b", priority: 99 },
        { id: "c", priority: 2 },
      ],
      0,
    );
    expect(o.map((t) => t.id)).toEqual(["b", "c", "a"]);
  });
  it("overdue and critical path boost", () => {
    expect(priorityScore({ id: "x", priority: 1, slaRemainingMs: -1 }, 0)).toBeGreaterThan(
      priorityScore({ id: "y", priority: 2 }, 0),
    );
    expect(priorityScore({ id: "x", onCriticalPath: true }, 0)).toBe(1500);
  });
  it("age capped, ties by id, input untouched", () => {
    expect(priorityScore({ id: "x", createdAtMs: 0 }, 1e12)).toBe(1400);
    const input = [{ id: "b" }, { id: "a" }];
    expect(orderTasks(input, 0).map((t) => t.id)).toEqual(["a", "b"]);
    expect(input[0]?.id).toBe("b");
  });
});
