// V14 C11: apply planned GitHub mesh actions through an injected executor, deduping repeated webhook deliveries.
// Flag KUMIRO_V14_GITHUB_APP must be "1". The executor (room/task/artifact writes) is injected by the caller.
import type { GitHubMeshAction } from "./github-mesh-actions";

export interface GitHubActionExecutor {
  createTask(a: Extract<GitHubMeshAction, { type: "create_task" }>): Promise<void> | void;
  linkArtifact(a: Extract<GitHubMeshAction, { type: "link_artifact" }>): Promise<void> | void;
  wakeRoom(a: Extract<GitHubMeshAction, { type: "wake_room" }>): Promise<void> | void;
}

/** Remembers which dedupe keys were already applied (a KV/D1-backed store can implement this). */
export interface GitHubApplySeen {
  has(key: string): Promise<boolean> | boolean;
  add(key: string): Promise<void> | void;
}

export interface GitHubApplyResult {
  applied: number;
  skipped: number;
  failed: number;
}

export function dedupeKey(a: GitHubMeshAction): string | null {
  if (a.type === "create_task") return `task:${a.room}:${a.externalRef}`;
  if (a.type === "link_artifact") return `art:${a.room}:${a.externalRef}:${a.headSha}:${a.merged}`;
  return null; // wakes are not deduped
}

/** Never throws; one failing action does not block the others. A failed action is not marked seen (retryable). */
export async function applyGitHubActions(
  env: { KUMIRO_V14_GITHUB_APP?: string },
  actions: GitHubMeshAction[],
  exec: GitHubActionExecutor,
  seen: GitHubApplySeen,
): Promise<GitHubApplyResult> {
  const r: GitHubApplyResult = { applied: 0, skipped: 0, failed: 0 };
  if (env.KUMIRO_V14_GITHUB_APP !== "1") return r;
  for (const a of actions) {
    try {
      const key = dedupeKey(a);
      if (key && (await seen.has(key))) {
        r.skipped += 1;
        continue;
      }
      if (a.type === "create_task") await exec.createTask(a);
      else if (a.type === "link_artifact") await exec.linkArtifact(a);
      else await exec.wakeRoom(a);
      if (key) await seen.add(key);
      r.applied += 1;
    } catch {
      r.failed += 1;
    }
  }
  return r;
}
