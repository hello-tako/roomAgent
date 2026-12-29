/** V14 P4: artifact review states (behind KUMIRO_V14_ARTIFACT_REVIEW). Pure state machine. */

export const ARTIFACT_REVIEW_STATES = [
  "draft",
  "in_review",
  "approved",
  "changes_requested",
] as const;
export type ArtifactReviewState = (typeof ARTIFACT_REVIEW_STATES)[number];

export type ArtifactReviewEvent = "submit" | "approve" | "request_changes" | "revise" | "withdraw";

export function artifactReviewEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

const TRANSITIONS: Record<
  ArtifactReviewState,
  Partial<Record<ArtifactReviewEvent, ArtifactReviewState>>
> = {
  draft: { submit: "in_review" },
  in_review: {
    approve: "approved",
    request_changes: "changes_requested",
    withdraw: "draft",
  },
  changes_requested: { revise: "draft", submit: "in_review" },
  approved: { revise: "draft" },
};

export type ReviewTransition =
  | { ok: true; state: ArtifactReviewState }
  | {
      ok: false;
      error: "invalid_transition" | "self_review_forbidden";
      state: ArtifactReviewState;
    };

export function isArtifactReviewState(value: unknown): value is ArtifactReviewState {
  return typeof value === "string" && (ARTIFACT_REVIEW_STATES as readonly string[]).includes(value);
}

/** Authors cannot approve or request changes on their own artifact. */
export function transitionArtifactReview(
  state: ArtifactReviewState,
  event: ArtifactReviewEvent,
  actor: { actorId: string; authorId: string },
): ReviewTransition {
  const next = TRANSITIONS[state][event];
  if (!next) return { ok: false, error: "invalid_transition", state };
  if ((event === "approve" || event === "request_changes") && actor.actorId === actor.authorId) {
    return { ok: false, error: "self_review_forbidden", state };
  }
  return { ok: true, state: next };
}
