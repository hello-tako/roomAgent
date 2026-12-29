// V14 F4 piece 2: pure mapping from normalised GitHub events to a task draft (issue) or artifact link (PR).
// Flag KUMIRO_V14_GITHUB_TASKS must be "1". Creating the real task/artifact is an injected sink (lane D/B wiring).
import type { GitHubMeshEvent } from "./github-events";

export interface GitHubTaskDraft {
  source: "github_issue";
  repo: string;
  externalRef: string;
  /** Untrusted external text, sanitised: single line, no control characters, <= 200 chars. */
  title: string;
}

export interface GitHubArtifactDraft {
  source: "github_pr";
  repo: string;
  externalRef: string;
  kind: "pull_request";
  headSha: string;
  state: "open" | "updated" | "merged";
}

export function isGitHubTasksEnabled(env: { KUMIRO_V14_GITHUB_TASKS?: string }): boolean {
  return env.KUMIRO_V14_GITHUB_TASKS === "1";
}

export function sanitizeExternalTitle(raw: string): string {
  let flat = "";
  for (const ch of raw) {
    const c = ch.charCodeAt(0);
    flat += c < 32 || c === 127 || c === 0x2028 || c === 0x2029 ? " " : ch;
  }
  return flat.replace(/\s+/g, " ").trim().slice(0, 200);
}

export function githubEventToTaskDraft(ev: GitHubMeshEvent): GitHubTaskDraft | null {
  if (ev.kind !== "issue_opened") return null;
  const title = sanitizeExternalTitle(ev.title);
  if (!title) return null;
  return { source: "github_issue", repo: ev.repo, externalRef: `${ev.repo}#${ev.number}`, title };
}

export function githubEventToArtifactDraft(ev: GitHubMeshEvent): GitHubArtifactDraft | null {
  const states = { pr_opened: "open", pr_updated: "updated", pr_merged: "merged" } as const;
  if (ev.kind !== "pr_opened" && ev.kind !== "pr_updated" && ev.kind !== "pr_merged") return null;
  return {
    source: "github_pr",
    repo: ev.repo,
    externalRef: `${ev.repo}#${ev.number}`,
    kind: "pull_request",
    headSha: ev.headSha,
    state: states[ev.kind],
  };
}
