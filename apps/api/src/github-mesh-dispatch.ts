// V14 F3/F5 piece 3: fan a verified GitHub webhook out to bound rooms as wake requests.
// Flags: KUMIRO_V14_GITHUB_APP and KUMIRO_V14_GITHUB_WAKE must both be "1". Delivery to a room is an injected sink
// (room-turns wiring belongs to lane B); with no sink registered this is a no-op.
// Rooms are resolved per installation (takeover K3): only rooms whose org linked the repo under the
// webhook's own installation are woken, so one tenant cannot subscribe to another tenant's repo.
import { listBoundRoomsForEvent, type BoundRoom } from "./github-bind-store";
import { githubInstallationId, parseGitHubEvent } from "./github-events";
import { githubEventToWake, isGitHubWakeEnabled, type GitHubWake } from "./github-wake";

export type GitHubMeshSink = (target: BoundRoom, wake: GitHubWake) => Promise<void> | void;

export interface GitHubMeshFlags {
  KUMIRO_V14_GITHUB_APP?: string;
  KUMIRO_V14_GITHUB_WAKE?: string;
}

let registeredSink: GitHubMeshSink | null = null;

/** Lane B (or tests) registers where wakes are delivered; pass null to clear. */
export function setGitHubMeshSink(sink: GitHubMeshSink | null): void {
  registeredSink = sink;
}

/** Returns the number of rooms woken. Never throws. */
export async function dispatchGitHubMeshEvent(
  env: GitHubMeshFlags,
  eventName: string,
  payload: unknown,
  sink: GitHubMeshSink | null = registeredSink,
): Promise<number> {
  if (env.KUMIRO_V14_GITHUB_APP !== "1" || !isGitHubWakeEnabled(env) || !sink) return 0;
  try {
    const ev = parseGitHubEvent(eventName, payload);
    const wake = ev ? githubEventToWake(ev) : null;
    const installationId = githubInstallationId(payload);
    if (!ev || !wake || !installationId) return 0;
    const rooms = await listBoundRoomsForEvent(env, ev.repo, installationId);
    let woken = 0;
    for (const room of rooms) {
      try {
        await sink(room, wake);
        woken += 1;
      } catch {
        // one failing room must not block the others
      }
    }
    return woken;
  } catch {
    return 0;
  }
}
