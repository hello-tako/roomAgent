import { describe, expect, it } from "vitest";
import { parseGitHubEvent } from "../src/github-events";
import { githubEventToWake } from "../src/github-wake";

const payload = {
  action: "created",
  repository: { full_name: "octo/repo" },
  pull_request: { number: 9 },
  comment: { body: "ignored" },
  sender: { type: "User" },
};

describe("V14 C20 inline review comment wake", () => {
  it("maps a human inline comment to a PR comment wake", () => {
    const ev = parseGitHubEvent("pull_request_review_comment", payload);
    expect(ev).toEqual({
      kind: "comment_added",
      repo: "octo/repo",
      number: 9,
      onPullRequest: true,
    });
    expect(githubEventToWake(ev!)?.text).toBe("New comment on PR #9");
  });
  it("ignores bot comments and other actions", () => {
    expect(
      parseGitHubEvent("pull_request_review_comment", { ...payload, sender: { type: "Bot" } }),
    ).toBeNull();
    expect(
      parseGitHubEvent("pull_request_review_comment", { ...payload, action: "deleted" }),
    ).toBeNull();
  });
});
