/**
 * V14 P3 (D22): task queue ordering, behind KUMIRO_V14_TASK_PRIORITY (default off).
 *
 * Pure module: orders runnable tasks by priority, SLA urgency, critical-path membership and age.
 * Deterministic: ties break on id.
 */
export function taskPriorityEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export interface PriorityInput {
  id: string;
  /** 0 (lowest) .. 3 (urgent); out-of-range values are clamped */
  priority?: number | null;
  /** ms until deadline (negative once overdue), null when none */
  slaRemainingMs?: number | null;
  onCriticalPath?: boolean;
  createdAtMs?: number | null;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

export function priorityScore(t: PriorityInput, nowMs: number): number {
  const p = finite(t.priority) ? Math.min(3, Math.max(0, Math.round(t.priority))) : 1;
  let score = p * 1000;
  if (finite(t.slaRemainingMs)) {
    if (t.slaRemainingMs < 0) score += 2000;
    else if (t.slaRemainingMs <= 3_600_000) score += 800;
  }
  if (t.onCriticalPath) score += 500;
  if (finite(t.createdAtMs) && finite(nowMs)) {
    const ageHours = Math.max(0, (nowMs - t.createdAtMs) / 3_600_000);
    score += Math.min(400, Math.floor(ageHours * 10));
  }
  return score;
}

export function orderTasks<T extends PriorityInput>(tasks: readonly T[], nowMs: number): T[] {
  return tasks
    .map((t) => ({ t, s: priorityScore(t, nowMs) }))
    .sort((a, b) => b.s - a.s || (a.t.id < b.t.id ? -1 : a.t.id > b.t.id ? 1 : 0))
    .map((x) => x.t);
}
