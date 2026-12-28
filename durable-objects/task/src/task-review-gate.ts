/**
 * V14 P3 (D3): review/approval gate on task completion, behind KUMIRO_V14_TASK_REVIEW (default off).
 *
 * When on, a task may not move to DONE until the required number of distinct reviewers
 * (never the assignee) approved it, and no reviewer currently requests changes.
 * Pure module: it decides, the TaskDO applies the decision.
 */
export const TASK_REVIEW_MAX_REQUIRED = 5;

export function taskReviewEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

/** Required approvals; invalid values fall back to 1, valid ones are clamped to 0..5. 0 means no gate. */
export function requiredApprovals(raw: string | number | undefined | null): number {
  const n = typeof raw === "number" ? raw : raw == null || raw === "" ? NaN : Number(raw);
  if (!Number.isInteger(n) || n < 0) return 1;
  return Math.min(TASK_REVIEW_MAX_REQUIRED, n);
}

export type ReviewVerdict = "approve" | "request_changes";

export interface TaskReview {
  reviewerId: string;
  verdict: ReviewVerdict;
  atMs: number;
}

export type ReviewGateDecision =
  | { allow: true; approvals: number }
  | {
      allow: false;
      reason: "NEEDS_APPROVAL" | "CHANGES_REQUESTED";
      approvals: number;
      required: number;
    };

/** Latest verdict per reviewer wins; the assignee's own reviews never count. */
export function latestVerdicts(
  reviews: readonly TaskReview[],
  assigneeId: string | null,
): Map<string, ReviewVerdict> {
  const latest = new Map<string, TaskReview>();
  for (const r of reviews) {
    if (!r.reviewerId || r.reviewerId === assigneeId) continue;
    const prev = latest.get(r.reviewerId);
    if (!prev || r.atMs >= prev.atMs) latest.set(r.reviewerId, r);
  }
  return new Map([...latest].map(([id, r]) => [id, r.verdict]));
}

export function decideReviewGate(
  reviews: readonly TaskReview[],
  assigneeId: string | null,
  required: number,
): ReviewGateDecision {
  const verdicts = latestVerdicts(reviews, assigneeId);
  let approvals = 0;
  let changes = 0;
  for (const v of verdicts.values()) {
    if (v === "approve") approvals += 1;
    else changes += 1;
  }
  if (required <= 0) return { allow: true, approvals };
  if (changes > 0) return { allow: false, reason: "CHANGES_REQUESTED", approvals, required };
  if (approvals < required) return { allow: false, reason: "NEEDS_APPROVAL", approvals, required };
  return { allow: true, approvals };
}
