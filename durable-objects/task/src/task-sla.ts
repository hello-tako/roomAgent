/**
 * V14 P3 (D21): task-level SLA / deadline escalation, behind KUMIRO_V14_TASK_SLA (default off).
 *
 * Pure module: given a deadline and the current time, returns the escalation level.
 * ok -> warn (within warnMs of the deadline) -> overdue -> critical (overdue by criticalAfterMs).
 */
export function taskSlaEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export type SlaLevel = "none" | "ok" | "warn" | "overdue" | "critical";

export interface SlaPolicy {
  warnMs: number;
  criticalAfterMs: number;
}

export const DEFAULT_SLA_POLICY: SlaPolicy = { warnMs: 3_600_000, criticalAfterMs: 86_400_000 };

export interface SlaVerdict {
  level: SlaLevel;
  /** ms until the deadline (negative once overdue); null without a deadline */
  remainingMs: number | null;
  escalate: boolean;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

export function evaluateSla(
  deadlineMs: number | null | undefined,
  nowMs: number,
  done: boolean,
  policy: SlaPolicy = DEFAULT_SLA_POLICY,
): SlaVerdict {
  if (!finite(deadlineMs) || !finite(nowMs))
    return { level: "none", remainingMs: null, escalate: false };
  const remainingMs = deadlineMs - nowMs;
  if (done) return { level: "ok", remainingMs, escalate: false };
  const warn = finite(policy.warnMs) ? Math.max(0, policy.warnMs) : DEFAULT_SLA_POLICY.warnMs;
  const crit = finite(policy.criticalAfterMs)
    ? Math.max(0, policy.criticalAfterMs)
    : DEFAULT_SLA_POLICY.criticalAfterMs;
  if (remainingMs < -crit) return { level: "critical", remainingMs, escalate: true };
  if (remainingMs < 0) return { level: "overdue", remainingMs, escalate: true };
  if (remainingMs <= warn) return { level: "warn", remainingMs, escalate: false };
  return { level: "ok", remainingMs, escalate: false };
}
