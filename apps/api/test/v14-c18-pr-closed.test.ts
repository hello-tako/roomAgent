import { describe, expect, it } from "vitest";
import { parseGitHubEvent } from "../src/github-events";
import { planGitHubActions } from "../src/github-mesh-actions";
import { githubEventToWake } from "../src/github-wake";

const sha = "a".repeat(40);
const payload = {
  action: "closed",
  number: 7,
  repository: { full_name: "octo/repo" },
  pull_request: { number: 7, merged: false, head: { sha } },
  sender: { type: "User" },
};

describe("V14 C18 PR closed without merge wake", () => {
  it("parses an unmerged close and builds a wake line", () => {
    const ev = parseGitHubEvent("pull_request", payload);
    expect(ev).toEqual({ kind: "pr_closed", repo: "octo/repo", number: 7 });
    expect(githubEventToWake(ev!)?.text).toBe("PR #7 closed without merge");
  });
  it("keeps merged closes as pr_merged and ignores bot closes", () => {
    const merged = { ...payload, pull_request: { number: 7, merged: true, head: { sha } } };
    expect(parseGitHubEvent("pull_request", merged)?.kind).toBe("pr_merged");
    expect(parseGitHubEvent("pull_request", { ...payload, sender: { type: "Bot" } })).toBeNull();
  });
  it("plans nothing for unbound repos", () => {
    const ev = parseGitHubEvent("pull_request", payload)!;
    expect(planGitHubActions(ev, [])).toEqual([]);
  });
});
