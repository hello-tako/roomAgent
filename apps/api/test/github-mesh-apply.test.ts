import { describe, expect, it } from "vitest";
import { applyGitHubActions, type GitHubActionExecutor } from "../src/github-mesh-apply";
import type { GitHubMeshAction } from "../src/github-mesh-actions";

const task: GitHubMeshAction = { type: "create_task", room: "r", title: "T", externalRef: "o/r#1" };
const art: GitHubMeshAction = {
  type: "link_artifact",
  room: "r",
  externalRef: "o/r#2",
  headSha: "a".repeat(40),
  merged: false,
};
const wake: GitHubMeshAction = {
  type: "wake_room",
  room: "r",
  reason: "check_completed",
  headSha: "a".repeat(40),
  conclusion: "failure",
};

function setup(failTask = false) {
  const calls: string[] = [];
  const exec: GitHubActionExecutor = {
    createTask: () => {
      if (failTask) throw new Error("boom");
      calls.push("task");
    },
    linkArtifact: () => void calls.push("art"),
    wakeRoom: () => void calls.push("wake"),
  };
  const set = new Set<string>();
  const seen = { has: (k: string) => set.has(k), add: (k: string) => void set.add(k) };
  return { calls, exec, seen };
}

describe("V14 C11 applyGitHubActions", () => {
  it("is a no-op with the flag off", async () => {
    const s = setup();
    expect(await applyGitHubActions({}, [task], s.exec, s.seen)).toEqual({
      applied: 0,
      skipped: 0,
      failed: 0,
    });
    expect(s.calls).toEqual([]);
  });
  it("applies once, skips a redelivery, never dedupes wakes", async () => {
    const s = setup();
    const env = { KUMIRO_V14_GITHUB_APP: "1" };
    const first = await applyGitHubActions(env, [task, art, wake], s.exec, s.seen);
    const second = await applyGitHubActions(env, [task, art, wake], s.exec, s.seen);
    expect(first).toEqual({ applied: 3, skipped: 0, failed: 0 });
    expect(second).toEqual({ applied: 1, skipped: 2, failed: 0 });
    expect(s.calls).toEqual(["task", "art", "wake", "wake"]);
  });
  it("a failed action does not block others and stays retryable", async () => {
    const s = setup(true);
    const env = { KUMIRO_V14_GITHUB_APP: "1" };
    expect(await applyGitHubActions(env, [task, art], s.exec, s.seen)).toEqual({
      applied: 1,
      skipped: 0,
      failed: 1,
    });
    expect(s.seen.has("task:r:o/r#1")).toBe(false);
  });
});
