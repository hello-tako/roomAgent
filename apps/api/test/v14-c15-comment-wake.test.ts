import { describe, expect, it } from "vitest";
import { parseGitHubEvent } from "../src/github-events";
import { planGitHubActions } from "../src/github-mesh-actions";
import { githubEventToWake } from "../src/github-wake";

const payload = {
  action: "created",
  repository: { full_name: "octo/repo" },
  issue: { number: 9, pull_request: { url: "x" } },
  comment: { body: "secret details" },
  sender: { type: "User" },
};

describe("V14 C15 issue comment wake", () => {
  it("parses a created comment without copying its body", () => {
    const ev = parseGitHubEvent("issue_comment", payload);
    expect(ev).toEqual({
      kind: "comment_added",
      repo: "octo/repo",
      number: 9,
      onPullRequest: true,
    });
    expect(githubEventToWake(ev!)?.text).toBe("New comment on PR #9");
  });
  it("distinguishes issues and ignores bots, edits, malformed", () => {
    const issue = { ...payload, issue: { number: 4 } };
    expect(githubEventToWake(parseGitHubEvent("issue_comment", issue)!)?.text).toBe(
      "New comment on issue #4",
    );
    expect(parseGitHubEvent("issue_comment", { ...payload, sender: { type: "Bot" } })).toBeNull();
    expect(parseGitHubEvent("issue_comment", { ...payload, action: "edited" })).toBeNull();
    expect(parseGitHubEvent("issue_comment", { ...payload, issue: {} })).toBeNull();
  });
  it("plans wake_room only for bound rooms", () => {
    const ev = parseGitHubEvent("issue_comment", payload)!;
    expect(planGitHubActions(ev, [])).toEqual([]);
  });
});
