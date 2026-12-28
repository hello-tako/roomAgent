/**
 * V14 P3 (S11): task claim lease policy, behind KUMIRO_V14_TASK_LEASE (default off).
 *
 * A claimed task (DELIVERED / ACKNOWLEDGED / WORKING with an assignee) holds a soft lease
 * that every assignee activity renews. When no activity arrives within the lease TTL the
 * task is put back in the queue for another agent, or BLOCKED once the reassign budget is
 * spent. This module is pure: it decides, the TaskDO applies the decision.
 */
import { MAX_HANDOFFS, type TaskState } from "@ai-company/domain";

export const TASK_LEASE_DEFAULT_TTL_S = 900;
export const TASK_LEASE_MIN_TTL_S = 60;
export const TASK_LEASE_MAX_TTL_S = 86_400;

/** States where an assignee holds the task and is expected to make progress. */
export const LEASED_TASK_STATES: ReadonlySet<TaskState> = new Set([
  "DELIVERED",
  "ACKNOWLEDGED",
  "WORKING",
]);

export function taskLeaseEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

/** Parse a TTL override (seconds). Anything invalid falls back to the default; valid values are clamped. */
export function taskLeaseTtlSeconds(raw: string | number | undefined | null): number {
  const n = typeof raw === "number" ? raw : raw == null || raw === "" ? NaN : Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return TASK_LEASE_DEFAULT_TTL_S;
  return Math.min(TASK_LEASE_MAX_TTL_S, Math.max(TASK_LEASE_MIN_TTL_S, n));
}

export interface LeasedTaskView {
  state: TaskState;
  assigneeId: string | null;
  handoffCount: number;
  /** Last assignee activity (claim, ack, start, message, heartbeat), epoch ms. */
  lastActivityMs: number;
}

export type TaskLeaseDecision =
  | { action: "none"; reason: "NOT_LEASED" }
  | { action: "keep"; reason: "LEASE_ACTIVE"; expiresAtMs: number }
  | { action: "requeue"; reason: "CLAIM_LEASE_EXPIRED"; expiredAtMs: number }
  | { action: "block"; reason: "CLAIM_LEASE_EXHAUSTED"; expiredAtMs: number };

export function leaseExpiresAt(task: LeasedTaskView, ttlS: number): number {
  return task.lastActivityMs + taskLeaseTtlSeconds(ttlS) * 1000;
}

export function decideTaskLease(
  task: LeasedTaskView,
  nowMs: number,
  ttlS: number = TASK_LEASE_DEFAULT_TTL_S,
  maxReassign: number = MAX_HANDOFFS,
): TaskLeaseDecision {
  if (!task.assigneeId || !LEASED_TASK_STATES.has(task.state)) {
    return { action: "none", reason: "NOT_LEASED" };
  }
  const expiresAtMs = leaseExpiresAt(task, ttlS);
  if (nowMs < expiresAtMs) {
    return { action: "keep", reason: "LEASE_ACTIVE", expiresAtMs };
  }
  if (task.handoffCount + 1 >= maxReassign) {
    return { action: "block", reason: "CLAIM_LEASE_EXHAUSTED", expiredAtMs: expiresAtMs };
  }
  return { action: "requeue", reason: "CLAIM_LEASE_EXPIRED", expiredAtMs: expiresAtMs };
}

/** Earliest lease expiry among tasks, for scheduling the next alarm; null when nothing is leased. */
export function nextLeaseCheckAt(
  tasks: readonly LeasedTaskView[],
  ttlS: number = TASK_LEASE_DEFAULT_TTL_S,
): number | null {
  let next: number | null = null;
  for (const t of tasks) {
    if (!t.assigneeId || !LEASED_TASK_STATES.has(t.state)) continue;
    const at = leaseExpiresAt(t, ttlS);
    if (next === null || at < next) next = at;
  }
  return next;
}

export interface LeaseRecoveryChange {
  state: "QUEUED" | "BLOCKED";
  reason: "CLAIM_LEASE_EXPIRED" | "CLAIM_LEASE_EXHAUSTED";
  /** New handoff_count to persist (never above maxReassign). */
  count: number;
}

/** What the TaskDO writes when a lease sweep acts on a task; null when nothing should change. */
export function leaseRecoveryChange(
  task: LeasedTaskView,
  nowMs: number,
  ttlS: number = TASK_LEASE_DEFAULT_TTL_S,
  maxReassign: number = MAX_HANDOFFS,
): LeaseRecoveryChange | null {
  const d = decideTaskLease(task, nowMs, ttlS, maxReassign);
  const count = Math.min(maxReassign, task.handoffCount + 1);
  if (d.action === "requeue") return { state: "QUEUED", reason: d.reason, count };
  if (d.action === "block") return { state: "BLOCKED", reason: d.reason, count };
  return null;
}
