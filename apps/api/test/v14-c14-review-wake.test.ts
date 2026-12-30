import { describe, expect, it } from "vitest";
import { parseGitHubEvent } from "../src/github-events";
import { planGitHubActions } from "../src/github-mesh-actions";
import { githubEventToWake } from "../src/github-wake";

const payload = {
  action: "submitted",
  repository: { full_name: "octo/repo" },
  pull_request: { number: 7 },
  review: { state: "CHANGES_REQUESTED" },
};

describe("V14 C14 review submitted wake", () => {
  it("parses a submitted review", () => {
    expect(parseGitHubEvent("pull_request_review", payload)).toEqual({
      kind: "review_submitted",
      repo: "octo/repo",
      number: 7,
      state: "changes_requested",
    });
  });
  it("ignores malformed or other actions", () => {
    expect(parseGitHubEvent("pull_request_review", { ...payload, action: "edited" })).toBeNull();
    expect(parseGitHubEvent("pull_request_review", { ...payload, pull_request: {} })).toBeNull();
  });
  it("maps to a wake text and a wake_room action only for bound rooms", () => {
    const ev = parseGitHubEvent("pull_request_review", payload)!;
    expect(githubEventToWake(ev)?.text).toBe("PR #7 review: changes_requested");
    expect(planGitHubActions(ev, [])).toEqual([]);
  });
});
