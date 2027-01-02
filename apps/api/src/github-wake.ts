// V14 F5 piece 1: pure mapping from normalised GitHub events to a room wake request. Flag KUMIRO_V14_GITHUB_WAKE.
import type { GitHubMeshEvent } from "./github-events";

export interface GitHubWake {
  reason:
    | "ci_failed"
    | "ci_passed"
    | "pr_updated"
    | "pr_merged"
    | "review_submitted"
    | "comment_added"
    | "issue_closed"
    | "issue_reopened"
    | "pr_closed"
    | "pr_reopened";
  repo: string;
  headSha: string;
  /** Short plain-text line safe to post as a system message. */
  text: string;
}

const FAIL = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);

export function isGitHubWakeEnabled(env: { KUMIRO_V14_GITHUB_WAKE?: string }): boolean {
  return env.KUMIRO_V14_GITHUB_WAKE === "1";
}

/** Returns a wake request for events agents should react to, or null. */
export function githubEventToWake(ev: GitHubMeshEvent): GitHubWake | null {
  const short = ("headSha" in ev ? ev.headSha : "").slice(0, 7);
  switch (ev.kind) {
    case "check_completed":
      if (FAIL.has(ev.conclusion)) {
        return {
          reason: "ci_failed",
          repo: ev.repo,
          headSha: ev.headSha,
          text: `CI ${ev.conclusion} on ${short}`,
        };
      }
      if (ev.conclusion === "success") {
        return {
          reason: "ci_passed",
          repo: ev.repo,
          headSha: ev.headSha,
          text: `CI passed on ${short}`,
        };
      }
      return null;
    case "pr_updated":
      return {
        reason: "pr_updated",
        repo: ev.repo,
        headSha: ev.headSha,
        text: `PR #${ev.number} updated (${short})`,
      };
    case "pr_merged":
      return {
        reason: "pr_merged",
        repo: ev.repo,
        headSha: ev.headSha,
        text: `PR #${ev.number} merged`,
      };
    case "review_submitted":
      return {
        reason: "review_submitted",
        repo: ev.repo,
        headSha: "",
        text: `PR #${ev.number} review: ${ev.state}`,
      };
    case "comment_added":
      return {
        reason: "comment_added",
        repo: ev.repo,
        headSha: "",
        text: `New comment on ${ev.onPullRequest ? "PR" : "issue"} #${ev.number}`,
      };
    case "issue_closed":
      return {
        reason: "issue_closed",
        repo: ev.repo,
        headSha: "",
        text: `Issue #${ev.number} closed`,
      };
    case "issue_reopened":
      return {
        reason: "issue_reopened",
        repo: ev.repo,
        headSha: "",
        text: `Issue #${ev.number} reopened`,
      };
    case "pr_closed":
      return {
        reason: "pr_closed",
        repo: ev.repo,
        headSha: "",
        text: `PR #${ev.number} closed without merge`,
      };
    case "pr_reopened":
      return {
        reason: "pr_reopened",
        repo: ev.repo,
        headSha: "",
        text: `PR #${ev.number} reopened`,
      };
    default:
      return null;
  }
}
