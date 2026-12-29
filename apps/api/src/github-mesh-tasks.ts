// V14 F4 piece 3: fan a verified GitHub webhook out to bound rooms as task / artifact drafts.
// Flags: KUMIRO_V14_GITHUB_APP and KUMIRO_V14_GITHUB_TASKS must both be "1". Creating the real task/artifact is an
// injected sink (lane D/B wiring); with no sink registered this is a no-op.
import { listRoomsForRepo } from "./github-bind-store";
import { parseGitHubEvent } from "./github-events";
import {
  githubEventToArtifactDraft,
  githubEventToTaskDraft,
  isGitHubTasksEnabled,
  type GitHubArtifactDraft,
  type GitHubTaskDraft,
} from "./github-task";

export type GitHubDraft = GitHubTaskDraft | GitHubArtifactDraft;
export type GitHubTaskSink = (room: string, draft: GitHubDraft) => Promise<void> | void;

export interface GitHubTaskFlags {
  KUMIRO_V14_GITHUB_APP?: string;
  KUMIRO_V14_GITHUB_TASKS?: string;
  DB?: unknown;
}

let registeredSink: GitHubTaskSink | null = null;

export function setGitHubTaskSink(sink: GitHubTaskSink | null): void {
  registeredSink = sink;
}

/** Returns the number of rooms handed a draft. Never throws. */
export async function dispatchGitHubTaskEvent(
  env: GitHubTaskFlags,
  eventName: string,
  payload: unknown,
  sink: GitHubTaskSink | null = registeredSink,
): Promise<number> {
  if (env.KUMIRO_V14_GITHUB_APP !== "1" || !isGitHubTasksEnabled(env) || !sink) return 0;
  try {
    const ev = parseGitHubEvent(eventName, payload);
    const draft = ev ? (githubEventToTaskDraft(ev) ?? githubEventToArtifactDraft(ev)) : null;
    if (!ev || !draft) return 0;
    const rooms = await listRoomsForRepo(env as never, ev.repo);
    let handled = 0;
    for (const room of rooms) {
      try {
        await sink(room, draft);
        handled += 1;
      } catch {
        // one failing room must not block the others
      }
    }
    return handled;
  } catch {
    return 0;
  }
}
