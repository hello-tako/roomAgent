import { describe, expect, it } from "vitest";
import { parseGitHubEvent } from "../src/github-events";
import { planGitHubActions } from "../src/github-mesh-actions";
import { githubEventToWake } from "../src/github-wake";

const payload = {
  action: "closed",
  repository: { full_name: "octo/repo" },
  issue: { number: 12, title: "private title" },
  sender: { type: "User" },
};

describe("V14 C16 issue closed wake", () => {
  it("parses a closed issue and builds a wake line", () => {
    const ev = parseGitHubEvent("issues", payload);
    expect(ev).toEqual({ kind: "issue_closed", repo: "octo/repo", number: 12 });
    expect(githubEventToWake(ev!)?.text).toBe("Issue #12 closed");
  });
  it("ignores bot closes and malformed payloads", () => {
    expect(parseGitHubEvent("issues", { ...payload, sender: { type: "Bot" } })).toBeNull();
    expect(parseGitHubEvent("issues", { ...payload, issue: {} })).toBeNull();
  });
  it("plans wake_room only for bound rooms", () => {
    const ev = parseGitHubEvent("issues", payload)!;
    expect(planGitHubActions(ev, [])).toEqual([]);
  });
});
