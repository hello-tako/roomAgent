import { describe, expect, it } from "vitest";
import { parseGitHubEvent } from "../src/github-events";
import { planGitHubActions } from "../src/github-mesh-actions";
import { githubEventToWake } from "../src/github-wake";

const payload = {
  action: "reopened",
  repository: { full_name: "octo/repo" },
  issue: { number: 12, title: "private title" },
  sender: { type: "User" },
};

describe("V14 C17 issue reopened wake", () => {
  it("parses a reopened issue and builds a wake line", () => {
    const ev = parseGitHubEvent("issues", payload);
    expect(ev).toEqual({ kind: "issue_reopened", repo: "octo/repo", number: 12 });
    expect(githubEventToWake(ev!)?.text).toBe("Issue #12 reopened");
  });
  it("ignores bot reopens and malformed payloads", () => {
    expect(parseGitHubEvent("issues", { ...payload, sender: { type: "Bot" } })).toBeNull();
    expect(parseGitHubEvent("issues", { ...payload, issue: {} })).toBeNull();
  });
  it("plans wake_room only for bound rooms", () => {
    const ev = parseGitHubEvent("issues", payload)!;
    expect(planGitHubActions(ev, [])).toEqual([]);
  });
});
