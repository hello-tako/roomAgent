/**
 * V14 P4: deterministic per-task git worktree naming, behind KUMIRO_V14_TASK_WORKTREE
 * (default off). Pure: returns names/paths, the caller (CLI/runner) creates them.
 */

export function taskWorktreeEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export interface TaskWorktreePlan {
  branch: string;
  dir: string;
}

function slug(input: string, max: number): string {
  const s = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return s;
}

/** Returns null when the task id yields no safe slug. */
export function planTaskWorktree(taskId: string, title?: string): TaskWorktreePlan | null {
  const id = slug(taskId, 40);
  if (!id) return null;
  const t = title ? slug(title, 24) : "";
  const name = t ? `${id}-${t}` : id;
  return { branch: `kumiro/task/${name}`, dir: `.kumiro/worktrees/${name}` };
}
