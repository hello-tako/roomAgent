// V14 C10 piece 1: pure planner mapping a normalised GitHub event to room actions. Flag KUMIRO_V14_GITHUB_APP.
import type { GitHubMeshEvent } from "./github-events";
import { roomsForRepo, type RoomRepoBinding } from "./github-room-bind";

export type GitHubMeshAction =
  | { type: "create_task"; room: string; title: string; externalRef: string }
  | { type: "link_artifact"; room: string; externalRef: string; headSha: string; merged: boolean }
  | {
      type: "wake_room";
      room: string;
      reason: "check_completed";
      headSha: string;
      conclusion: string;
    }
  | {
      type: "wake_room";
      room: string;
      reason: "review_submitted";
      externalRef: string;
      state: string;
    }
  | {
      type: "wake_room";
      room: string;
      reason: "comment_added" | "issue_closed" | "issue_reopened" | "pr_closed" | "pr_reopened";
      externalRef: string;
    };

/** Stable reference used to dedupe repeated webhook deliveries (e.g. "octo/repo#3"). */
export function externalRefFor(repo: string, number: number): string {
  return `${repo}#${number}`;
}

/** Plan actions for every room bound to the event's repo; unbound repos yield no actions. */
export function planGitHubActions(
  event: GitHubMeshEvent,
  bindings: RoomRepoBinding[],
): GitHubMeshAction[] {
  const rooms = roomsForRepo(bindings, event.repo);
  const out: GitHubMeshAction[] = [];
  for (const room of rooms) {
    if (event.kind === "issue_opened" || event.kind === "issue_labeled") {
      out.push({
        type: "create_task",
        room,
        title: event.title,
        externalRef: externalRefFor(event.repo, event.number),
      });
    } else if (event.kind === "check_completed") {
      out.push({
        type: "wake_room",
        room,
        reason: "check_completed",
        headSha: event.headSha,
        conclusion: event.conclusion,
      });
    } else if (event.kind === "review_submitted") {
      out.push({
        type: "wake_room",
        room,
        reason: "review_submitted",
        externalRef: externalRefFor(event.repo, event.number),
        state: event.state,
      });
    } else if (
      event.kind === "comment_added" ||
      event.kind === "issue_closed" ||
      event.kind === "issue_reopened" ||
      event.kind === "pr_closed" ||
      event.kind === "pr_reopened"
    ) {
      out.push({
        type: "wake_room",
        room,
        reason: event.kind,
        externalRef: externalRefFor(event.repo, event.number),
      });
    } else {
      out.push({
        type: "link_artifact",
        room,
        externalRef: externalRefFor(event.repo, event.number),
        headSha: event.headSha,
        merged: event.kind === "pr_merged",
      });
    }
  }
  return out;
}
