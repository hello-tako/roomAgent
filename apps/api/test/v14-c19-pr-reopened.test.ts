import { describe, expect, it } from "vitest";
import { parseGitHubEvent } from "../src/github-events";
import { planGitHubActions } from "../src/github-mesh-actions";
import { githubEventToWake } from "../src/github-wake";

const sha = "a".repeat(40);
const payload = {
  action: "reopened",
  number: 7,
  repository: { full_name: "octo/repo" },
  pull_request: { number: 7, merged: false, head: { sha } },
  sender: { type: "User" },
};

describe("V14 C19 PR reopened wake", () => {
  it("parses a human reopen and builds a wake line", () => {
    const ev = parseGitHubEvent("pull_request", payload);
    expect(ev).toEqual({ kind: "pr_reopened", repo: "octo/repo", number: 7 });
    expect(githubEventToWake(ev!)?.text).toBe("PR #7 reopened");
  });
  it("ignores bot reopens", () => {
    expect(parseGitHubEvent("pull_request", { ...payload, sender: { type: "Bot" } })).toBeNull();
  });
  it("plans nothing for unbound repos", () => {
    const ev = parseGitHubEvent("pull_request", payload)!;
    expect(planGitHubActions(ev, [])).toEqual([]);
  });
});
