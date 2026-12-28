import { describe, expect, it } from "vitest";
import { githubEventToWake, isGitHubWakeEnabled } from "../src/github-wake";

const sha = "a".repeat(40);
describe("github-wake", () => {
  it("flag is strict", () => {
    expect(isGitHubWakeEnabled({})).toBe(false);
    expect(isGitHubWakeEnabled({ KUMIRO_V14_GITHUB_WAKE: "true" })).toBe(false);
    expect(isGitHubWakeEnabled({ KUMIRO_V14_GITHUB_WAKE: "1" })).toBe(true);
  });
  it("maps check results", () => {
    const f = githubEventToWake({
      kind: "check_completed",
      repo: "o/r",
      headSha: sha,
      conclusion: "failure",
    });
    expect(f?.reason).toBe("ci_failed");
    expect(f?.text).toBe("CI failure on aaaaaaa");
    expect(
      githubEventToWake({
        kind: "check_completed",
        repo: "o/r",
        headSha: sha,
        conclusion: "success",
      })?.reason,
    ).toBe("ci_passed");
    expect(
      githubEventToWake({
        kind: "check_completed",
        repo: "o/r",
        headSha: sha,
        conclusion: "neutral",
      }),
    ).toBeNull();
  });
  it("maps PR events and ignores others", () => {
    expect(
      githubEventToWake({ kind: "pr_updated", repo: "o/r", number: 5, headSha: sha })?.text,
    ).toContain("#5");
    expect(
      githubEventToWake({ kind: "pr_merged", repo: "o/r", number: 5, headSha: sha })?.reason,
    ).toBe("pr_merged");
    expect(
      githubEventToWake({ kind: "pr_opened", repo: "o/r", number: 5, headSha: sha }),
    ).toBeNull();
    expect(
      githubEventToWake({ kind: "issue_opened", repo: "o/r", number: 1, title: "t" }),
    ).toBeNull();
  });
});
