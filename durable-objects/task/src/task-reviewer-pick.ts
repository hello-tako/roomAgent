/**
 * V14 P3 (D19): reviewer selection, behind KUMIRO_V14_REVIEWER_PICK (default off).
 *
 * Pure module: picks up to `count` reviewers from candidates, never the assignee or
 * the author, skipping unavailable agents, preferring the lightest review load, ties by id.
 */
export function reviewerPickEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export interface ReviewerCandidate {
  agentId: string;
  available: boolean;
  openReviews: number;
}

export function pickReviewers(
  candidates: readonly ReviewerCandidate[],
  exclude: readonly string[],
  count: number,
): string[] {
  const n = Number.isInteger(count) ? Math.max(0, Math.min(5, count)) : 0;
  const banned = new Set(exclude);
  const seen = new Set<string>();
  const pool = candidates.filter((c) => {
    if (!c.available || banned.has(c.agentId) || seen.has(c.agentId)) return false;
    seen.add(c.agentId);
    return true;
  });
  pool.sort((a, b) => a.openReviews - b.openReviews || (a.agentId < b.agentId ? -1 : 1));
  return pool.slice(0, n).map((c) => c.agentId);
}
