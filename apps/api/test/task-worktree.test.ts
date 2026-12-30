import { describe, expect, it } from "vitest";
import {
  planTaskWorktree,
  taskWorktreeEnabled,
} from "../../../durable-objects/task/src/task-worktree";

describe("task worktree plan (KUMIRO_V14_TASK_WORKTREE)", () => {
  it("flag on only for '1'", () => {
    expect(taskWorktreeEnabled(undefined)).toBe(false);
    expect(taskWorktreeEnabled("0")).toBe(false);
    expect(taskWorktreeEnabled("1")).toBe(true);
  });
  it("builds safe branch and dir", () => {
    expect(planTaskWorktree("T-123", "Fix ../../Login Bug!")).toEqual({
      branch: "kumiro/task/t-123-fix-login-bug",
      dir: ".kumiro/worktrees/t-123-fix-login-bug",
    });
  });
  it("no traversal and null for empty slug", () => {
    expect(planTaskWorktree("../..")).toBeNull();
    expect(planTaskWorktree("abc")?.dir).toBe(".kumiro/worktrees/abc");
  });
});
