/**
 * V14 P4: review state machine for task artifacts (diff, doc, test report), behind
 * KUMIRO_V14_ARTIFACT_REVIEW (default off). Pure: it decides, the caller applies.
 */

export type ArtifactKind = "diff" | "doc" | "test_report" | "other";
export type ArtifactReviewState =
  "draft" | "in_review" | "changes_requested" | "approved" | "rejected";
export type ArtifactReviewAction = "submit" | "approve" | "request_changes" | "reject" | "reopen";

export function artifactReviewEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

const TRANSITIONS: Record<
  ArtifactReviewState,
  Partial<Record<ArtifactReviewAction, ArtifactReviewState>>
> = {
  draft: { submit: "in_review" },
  in_review: { approve: "approved", request_changes: "changes_requested", reject: "rejected" },
  changes_requested: { submit: "in_review", reject: "rejected" },
  approved: { reopen: "in_review" },
  rejected: { reopen: "draft" },
};

export type ArtifactReviewDecision =
  | { ok: true; next: ArtifactReviewState }
  | { ok: false; reason: "invalid_transition" | "self_review" | "comment_required" };

export interface ArtifactReviewInput {
  state: ArtifactReviewState;
  action: ArtifactReviewAction;
  authorId: string;
  actorId: string;
  comment?: string | null;
}

/** Reviewing actions need a different actor than the author; changes/reject need a comment. */
export function decideArtifactReview(i: ArtifactReviewInput): ArtifactReviewDecision {
  const next = TRANSITIONS[i.state]?.[i.action];
  if (!next) return { ok: false, reason: "invalid_transition" };
  const reviewing =
    i.action === "approve" || i.action === "request_changes" || i.action === "reject";
  if (reviewing && i.actorId === i.authorId) return { ok: false, reason: "self_review" };
  if ((i.action === "request_changes" || i.action === "reject") && !(i.comment ?? "").trim()) {
    return { ok: false, reason: "comment_required" };
  }
  return { ok: true, next };
}

/** True when every required artifact kind has at least one approved artifact. */
export function artifactsSatisfied(
  artifacts: ReadonlyArray<{ kind: ArtifactKind; state: ArtifactReviewState }>,
  required: ReadonlyArray<ArtifactKind>,
): boolean {
  return required.every((k) => artifacts.some((a) => a.kind === k && a.state === "approved"));
}
