// V14 F4 piece 1: pure parser turning GitHub webhook payloads into a small normalised event. Flag KUMIRO_V14_GITHUB_APP.
import { normalizeRepoFullName } from "./github-room-bind";

export type GitHubMeshEvent =
  | { kind: "issue_opened"; repo: string; number: number; title: string }
  | { kind: "issue_labeled"; repo: string; number: number; title: string; label: string }
  | {
      kind: "pr_opened" | "pr_updated" | "pr_merged";
      repo: string;
      number: number;
      headSha: string;
    }
  | { kind: "check_completed"; repo: string; headSha: string; conclusion: string }
  | { kind: "review_submitted"; repo: string; number: number; state: string }
  | { kind: "comment_added"; repo: string; number: number; onPullRequest: boolean }
  | { kind: "issue_closed"; repo: string; number: number }
  | { kind: "issue_reopened"; repo: string; number: number }
  | { kind: "pr_closed"; repo: string; number: number }
  | { kind: "pr_reopened"; repo: string; number: number };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Returns a normalised event, or null for unsupported/malformed payloads. */
export function parseGitHubEvent(event: string, payload: unknown): GitHubMeshEvent | null {
  if (!isObj(payload) || !isObj(payload.repository)) return null;
  const full = payload.repository.full_name;
  const repo = typeof full === "string" ? normalizeRepoFullName(full) : null;
  if (!repo) return null;
  const action = payload.action;
  if (event === "issues" && action === "opened" && isObj(payload.issue)) {
    const { number, title } = payload.issue;
    if (typeof number !== "number" || typeof title !== "string") return null;
    return { kind: "issue_opened", repo, number, title: title.slice(0, 300) };
  }
  if (event === "issues" && action === "closed" && isObj(payload.issue)) {
    const number = payload.issue.number;
    if (typeof number !== "number") return null;
    // Bot-closed issues never wake a room (loop guard).
    if (isObj(payload.sender) && payload.sender.type === "Bot") return null;
    return { kind: "issue_closed", repo, number };
  }
  if (event === "issues" && action === "reopened" && isObj(payload.issue)) {
    const number = payload.issue.number;
    if (typeof number !== "number") return null;
    // Bot-reopened issues never wake a room (loop guard).
    if (isObj(payload.sender) && payload.sender.type === "Bot") return null;
    return { kind: "issue_reopened", repo, number };
  }
  if (event === "issues" && action === "labeled" && isObj(payload.issue)) {
    const { number, title } = payload.issue;
    const lbl = isObj(payload.label) ? payload.label.name : undefined;
    if (typeof number !== "number" || typeof title !== "string") return null;
    if (typeof lbl !== "string" || lbl.length === 0) return null;
    return {
      kind: "issue_labeled",
      repo,
      number,
      title: title.slice(0, 300),
      label: lbl.slice(0, 100),
    };
  }
  if (event === "pull_request" && isObj(payload.pull_request)) {
    const pr = payload.pull_request;
    const number = payload.number ?? pr.number;
    const head = isObj(pr.head) ? pr.head.sha : undefined;
    if (typeof number !== "number" || typeof head !== "string" || !/^[0-9a-f]{40}$/i.test(head)) {
      return null;
    }
    if (action === "opened") return { kind: "pr_opened", repo, number, headSha: head };
    if (action === "synchronize") return { kind: "pr_updated", repo, number, headSha: head };
    if (action === "closed" && pr.merged === true) {
      return { kind: "pr_merged", repo, number, headSha: head };
    }
    // Reopened by a human: wake the room (bot reopen never wakes: loop guard).
    if (action === "reopened") {
      if (isObj(payload.sender) && payload.sender.type === "Bot") return null;
      return { kind: "pr_reopened", repo, number };
    }
    // Closed without merge: wake only on human closes (bot-closed never wakes: loop guard).
    if (action === "closed" && pr.merged !== true) {
      if (isObj(payload.sender) && payload.sender.type === "Bot") return null;
      return { kind: "pr_closed", repo, number };
    }
    return null;
  }
  if (event === "check_run" && action === "completed" && isObj(payload.check_run)) {
    const { head_sha, conclusion } = payload.check_run;
    if (typeof head_sha !== "string" || typeof conclusion !== "string") return null;
    return { kind: "check_completed", repo, headSha: head_sha, conclusion };
  }
  if (event === "pull_request_review" && action === "submitted" && isObj(payload.review)) {
    const number = isObj(payload.pull_request) ? payload.pull_request.number : undefined;
    const state = payload.review.state;
    if (typeof number !== "number" || typeof state !== "string") return null;
    return { kind: "review_submitted", repo, number, state: state.toLowerCase().slice(0, 40) };
  }
  if (event === "issue_comment" && action === "created" && isObj(payload.issue)) {
    const number = payload.issue.number;
    if (typeof number !== "number") return null;
    // Bot comments never wake a room (loop guard); comment bodies are untrusted and never copied.
    if (isObj(payload.sender) && payload.sender.type === "Bot") return null;
    return {
      kind: "comment_added",
      repo,
      number,
      onPullRequest: isObj(payload.issue.pull_request),
    };
  }
  if (
    event === "pull_request_review_comment" &&
    action === "created" &&
    isObj(payload.pull_request)
  ) {
    const number = payload.pull_request.number;
    if (typeof number !== "number") return null;
    // Bot inline comments never wake a room (loop guard); bodies are untrusted and never copied.
    if (isObj(payload.sender) && payload.sender.type === "Bot") return null;
    return { kind: "comment_added", repo, number, onPullRequest: true };
  }
  return null;
}

/** GitHub App installation id of a webhook payload as a decimal string, or null. */
export function githubInstallationId(payload: unknown): string | null {
  const id = isObj(payload) && isObj(payload.installation) ? payload.installation.id : undefined;
  const text =
    typeof id === "number" && Number.isSafeInteger(id) && id > 0
      ? String(id)
      : typeof id === "string"
        ? id
        : "";
  return /^\d{1,20}$/.test(text) ? text : null;
}
