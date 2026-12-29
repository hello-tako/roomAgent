import { describe, expect, it } from "vitest";
import { externalRefFor, planGitHubActions } from "../src/github-mesh-actions";

const bindings = [
  { room: "r1", repo: "Octo/Repo" },
  { room: "r2", repo: "octo/repo" },
  { room: "r3", repo: "other/repo" },
];
const sha = "b".repeat(40);

describe("planGitHubActions", () => {
  it("creates a task per bound room for an opened issue", () => {
    const a = planGitHubActions(
      { kind: "issue_opened", repo: "octo/repo", number: 3, title: "Bug" },
      bindings,
    );
    expect(a).toEqual([
      { type: "create_task", room: "r1", title: "Bug", externalRef: "octo/repo#3" },
      { type: "create_task", room: "r2", title: "Bug", externalRef: "octo/repo#3" },
    ]);
  });
  it("links an artifact for PR events and marks merged", () => {
    const [x] = planGitHubActions(
      { kind: "pr_merged", repo: "other/repo", number: 9, headSha: sha },
      bindings,
    );
    expect(x).toEqual({
      type: "link_artifact",
      room: "r3",
      externalRef: "other/repo#9",
      headSha: sha,
      merged: true,
    });
  });
  it("wakes bound rooms on check completion", () => {
    const [x] = planGitHubActions(
      { kind: "check_completed", repo: "other/repo", headSha: sha, conclusion: "failure" },
      bindings,
    );
    expect(x).toMatchObject({ type: "wake_room", room: "r3", conclusion: "failure" });
  });
  it("ignores unbound repos", () => {
    expect(
      planGitHubActions({ kind: "issue_opened", repo: "x/y", number: 1, title: "t" }, bindings),
    ).toEqual([]);
  });
  it("builds stable refs", () => {
    expect(externalRefFor("a/b", 2)).toBe("a/b#2");
  });
});
