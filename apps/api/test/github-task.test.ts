import { describe, expect, it } from "vitest";
import {
  githubEventToArtifactDraft,
  githubEventToTaskDraft,
  isGitHubTasksEnabled,
  sanitizeExternalTitle,
} from "../src/github-task";

const sha = "a".repeat(40);

describe("github-task", () => {
  it("flag is off unless exactly 1", () => {
    expect(isGitHubTasksEnabled({})).toBe(false);
    expect(isGitHubTasksEnabled({ KUMIRO_V14_GITHUB_TASKS: "true" })).toBe(false);
    expect(isGitHubTasksEnabled({ KUMIRO_V14_GITHUB_TASKS: "1" })).toBe(true);
  });
  it("sanitises titles", () => {
    expect(sanitizeExternalTitle("a\n\nb\u0000\tc  ")).toBe("a b c");
    expect(sanitizeExternalTitle("x".repeat(500))).toHaveLength(200);
  });
  it("maps issue_opened to a task draft", () => {
    expect(
      githubEventToTaskDraft({ kind: "issue_opened", repo: "o/r", number: 7, title: "Fix\nbug" }),
    ).toEqual({ source: "github_issue", repo: "o/r", externalRef: "o/r#7", title: "Fix bug" });
  });
  it("rejects blank titles and other events", () => {
    expect(
      githubEventToTaskDraft({ kind: "issue_opened", repo: "o/r", number: 1, title: " \n" }),
    ).toBeNull();
    expect(
      githubEventToTaskDraft({ kind: "pr_opened", repo: "o/r", number: 1, headSha: sha }),
    ).toBeNull();
  });
  it("maps PR events to artifact drafts", () => {
    expect(
      githubEventToArtifactDraft({ kind: "pr_merged", repo: "o/r", number: 3, headSha: sha }),
    ).toMatchObject({
      externalRef: "o/r#3",
      state: "merged",
      headSha: sha,
    });
    expect(
      githubEventToArtifactDraft({ kind: "pr_opened", repo: "o/r", number: 3, headSha: sha })
        ?.state,
    ).toBe("open");
    expect(
      githubEventToArtifactDraft({
        kind: "check_completed",
        repo: "o/r",
        headSha: sha,
        conclusion: "success",
      }),
    ).toBeNull();
  });
});
