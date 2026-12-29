/**
 * V14 P3: explicit task retry policy, behind KUMIRO_V14_TASK_RETRY (default off).
 *
 * When a task attempt fails, decide whether to retry (with exponential backoff), or give up and
 * BLOCK the task for a human. Pure: it decides, the TaskDO applies.
 */

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_BASE_DELAY_MS = 30_000;
export const DEFAULT_MAX_DELAY_MS = 15 * 60_000;
export const HARD_MAX_ATTEMPTS = 10;

export type FailureKind = "transient" | "timeout" | "agent_error" | "permanent" | "cancelled";

export interface RetryPolicy {
  maxAttempts?: number | null;
  baseDelayMs?: number | null;
  maxDelayMs?: number | null;
}

export type RetryDecision =
  | { action: "retry"; attempt: number; delayMs: number }
  | { action: "block"; reason: "attempts_exhausted" | "permanent_failure" }
  | { action: "stop"; reason: "cancelled" };

export function taskRetryEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

function pos(v: number | null | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Delay before retry number `attempt` (1-based): base * 2^(attempt-1), capped. */
export function retryDelayMs(attempt: number, policy: RetryPolicy = {}): number {
  const base = pos(policy.baseDelayMs, DEFAULT_BASE_DELAY_MS);
  const max = Math.max(base, pos(policy.maxDelayMs, DEFAULT_MAX_DELAY_MS));
  const n = Math.max(1, Math.floor(attempt));
  return Math.min(max, base * 2 ** Math.min(n - 1, 30));
}

/**
 * `attemptsMade` counts attempts already finished (including the one that just failed).
 */
export function decideRetry(
  kind: FailureKind,
  attemptsMade: number,
  policy: RetryPolicy | null = null,
): RetryDecision {
  if (kind === "cancelled") return { action: "stop", reason: "cancelled" };
  if (kind === "permanent") return { action: "block", reason: "permanent_failure" };
  const max = Math.min(
    HARD_MAX_ATTEMPTS,
    Math.floor(pos(policy?.maxAttempts, DEFAULT_MAX_ATTEMPTS)),
  );
  const made = Math.max(0, Math.floor(Number.isFinite(attemptsMade) ? attemptsMade : 0));
  if (made >= max) return { action: "block", reason: "attempts_exhausted" };
  return { action: "retry", attempt: made + 1, delayMs: retryDelayMs(made, policy ?? {}) };
}

export interface FailRetryChange {
  state: "QUEUED" | "BLOCKED";
  reason: "RETRY" | "RETRY_EXHAUSTED";
  count: number;
}

/**
 * What an assignee's `fail` command becomes when retry is on. `handoffCount` doubles as the
 * attempt counter (attempts made so far = handoffCount + 1, counting the one that just failed).
 * Returns null when the fail should apply unchanged (cancelled).
 */
export function retryFailChange(
  handoffCount: number,
  policy: RetryPolicy | null = null,
  kind: FailureKind = "agent_error",
): FailRetryChange | null {
  const made = Math.max(0, Math.floor(handoffCount)) + 1;
  const d = decideRetry(kind, made, policy);
  if (d.action === "stop") return null;
  const count = Math.max(0, Math.floor(handoffCount)) + 1;
  if (d.action === "retry") return { state: "QUEUED", reason: "RETRY", count };
  return { state: "BLOCKED", reason: "RETRY_EXHAUSTED", count };
}
