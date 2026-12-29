import { describe, expect, it } from "vitest";
import { buildTaskWorktree, worktreeTasksEnabled } from "../src/collab/task-worktree";

const SHA = "a".repeat(40);

describe("task worktree descriptor", () => {
  it("flag defaults off", () => {
    expect(worktreeTasksEnabled(undefined)).toBe(false);
    expect(worktreeTasksEnabled("0")).toBe(false);
    expect(worktreeTasksEnabled("1")).toBe(true);
  });
  it("builds deterministic branch/path", () => {
    const d = buildTaskWorktree({ taskId: "T-12", title: "Fix Login  Bug!", baseSha: SHA });
    expect(d).toEqual({
      taskId: "T-12",
      branch: "task/t-12-fix-login-bug",
      baseSha: SHA,
      path: ".worktrees/t-12",
    });
  });
  it("rejects invalid sha and falls back for empty title", () => {
    expect(buildTaskWorktree({ taskId: "x", title: "y", baseSha: "abc" })).toBeNull();
    expect(buildTaskWorktree({ taskId: "x", title: "!!!", baseSha: SHA })?.branch).toBe(
      "task/x-task",
    );
  });
});
