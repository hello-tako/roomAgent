import { describe, expect, it } from "vitest";
import { parseGitHubEvent } from "../src/github-events";

const sha = "a".repeat(40);
const repository = { full_name: "Octo/Repo" };

describe("parseGitHubEvent", () => {
  it("parses issue opened", () => {
    expect(
      parseGitHubEvent("issues", {
        action: "opened",
        repository,
        issue: { number: 3, title: "Bug" },
      }),
    ).toEqual({ kind: "issue_opened", repo: "octo/repo", number: 3, title: "Bug" });
  });
  it("parses PR opened, updated, merged", () => {
    const pr = (merged: boolean) => ({ number: 5, merged, head: { sha } });
    expect(
      parseGitHubEvent("pull_request", { action: "opened", repository, pull_request: pr(false) })
        ?.kind,
    ).toBe("pr_opened");
    expect(
      parseGitHubEvent("pull_request", {
        action: "synchronize",
        repository,
        pull_request: pr(false),
      })?.kind,
    ).toBe("pr_updated");
    expect(
      parseGitHubEvent("pull_request", { action: "closed", repository, pull_request: pr(true) })
        ?.kind,
    ).toBe("pr_merged");
    expect(
      parseGitHubEvent("pull_request", { action: "closed", repository, pull_request: pr(false) })
        ?.kind,
    ).toBe("pr_closed");
  });
  it("parses check_run completed", () => {
    expect(
      parseGitHubEvent("check_run", {
        action: "completed",
        repository,
        check_run: { head_sha: sha, conclusion: "success" },
      }),
    ).toEqual({ kind: "check_completed", repo: "octo/repo", headSha: sha, conclusion: "success" });
  });
  it("rejects malformed", () => {
    expect(parseGitHubEvent("issues", null)).toBeNull();
    expect(
      parseGitHubEvent("issues", { action: "opened", repository: { full_name: "bad" } }),
    ).toBeNull();
    expect(
      parseGitHubEvent("pull_request", {
        action: "opened",
        repository,
        pull_request: { number: 1, head: { sha: "x" } },
      }),
    ).toBeNull();
    expect(parseGitHubEvent("push", { repository })).toBeNull();
  });
});
