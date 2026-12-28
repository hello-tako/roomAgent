import { describe, expect, it } from "vitest";
import {
  EMPTY_TASK_USAGE,
  addTaskUsage,
  decideTaskBudget,
  taskBudgetEnabled,
} from "../../../durable-objects/task/src/task-budget";

describe("task budget (KUMIRO_V14_TASK_BUDGET)", () => {
  it("flag is on only for exactly '1'", () => {
    expect(taskBudgetEnabled(undefined)).toBe(false);
    expect(taskBudgetEnabled("0")).toBe(false);
    expect(taskBudgetEnabled("true")).toBe(false);
    expect(taskBudgetEnabled("1")).toBe(true);
  });

  it("no budget or empty limits is unlimited", () => {
    expect(decideTaskBudget(null, EMPTY_TASK_USAGE)).toEqual({ status: "unlimited" });
    expect(
      decideTaskBudget({ maxTurns: 0, maxTokens: null }, { turns: 9, tokens: 9, costMicroUsd: 9 }),
    ).toEqual({
      status: "unlimited",
    });
  });

  it("ok / warn / exceeded thresholds", () => {
    const b = { maxTurns: 10 };
    expect(decideTaskBudget(b, { ...EMPTY_TASK_USAGE, turns: 7 }).status).toBe("ok");
    expect(decideTaskBudget(b, { ...EMPTY_TASK_USAGE, turns: 8 }).status).toBe("warn");
    expect(decideTaskBudget(b, { ...EMPTY_TASK_USAGE, turns: 10 }).status).toBe("exceeded");
  });

  it("reports the tightest dimension", () => {
    const d = decideTaskBudget(
      { maxTurns: 100, maxTokens: 1000, maxCostMicroUsd: 5000 },
      { turns: 10, tokens: 900, costMicroUsd: 5000 },
    );
    expect(d).toEqual({ status: "exceeded", dimension: "cost", ratio: 1 });
  });

  it("addTaskUsage ignores invalid and negative deltas", () => {
    const u = addTaskUsage(EMPTY_TASK_USAGE, { turns: 1, tokens: -5, costMicroUsd: Number.NaN });
    expect(u).toEqual({ turns: 1, tokens: 0, costMicroUsd: 0 });
    expect(addTaskUsage(u, { tokens: 50 }).tokens).toBe(50);
  });
});
