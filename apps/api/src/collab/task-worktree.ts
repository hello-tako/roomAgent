/** V14 P4: worktree-per-task descriptor (behind KUMIRO_V14_WORKTREE_TASKS). Pure helpers. */

export function worktreeTasksEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export interface TaskWorktreeDescriptor {
  taskId: string;
  branch: string;
  baseSha: string;
  path: string;
}

const SHA_RE = /^[0-9a-f]{40}$/;

function slug(input: string): string {
  const s = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return s || "task";
}

/** Deterministic descriptor recorded when a task is claimed. Returns null on a bad base sha. */
export function buildTaskWorktree(input: {
  taskId: string;
  title: string;
  baseSha: string;
}): TaskWorktreeDescriptor | null {
  const baseSha = input.baseSha.trim().toLowerCase();
  if (!SHA_RE.test(baseSha)) return null;
  const id = slug(input.taskId);
  return {
    taskId: input.taskId,
    branch: `task/${id}-${slug(input.title)}`,
    baseSha,
    path: `.worktrees/${id}`,
  };
}
