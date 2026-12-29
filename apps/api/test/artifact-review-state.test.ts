import { expect, it } from "vitest";
import {
  artifactReviewEnabled,
  isArtifactReviewState,
  transitionArtifactReview,
} from "../src/collab/artifact-review-state";

const a = { actorId: "reviewer", authorId: "author" };

it("flag is on only for '1'", () => {
  expect(artifactReviewEnabled(undefined)).toBe(false);
  expect(artifactReviewEnabled("0")).toBe(false);
  expect(artifactReviewEnabled("1")).toBe(true);
});

it("happy path draft -> in_review -> approved", () => {
  const s1 = transitionArtifactReview("draft", "submit", a);
  expect(s1).toEqual({ ok: true, state: "in_review" });
  expect(transitionArtifactReview("in_review", "approve", a)).toEqual({
    ok: true,
    state: "approved",
  });
});

it("changes_requested loop and revise from approved", () => {
  expect(transitionArtifactReview("in_review", "request_changes", a)).toEqual({
    ok: true,
    state: "changes_requested",
  });
  expect(transitionArtifactReview("changes_requested", "revise", a)).toEqual({
    ok: true,
    state: "draft",
  });
  expect(transitionArtifactReview("approved", "revise", a)).toEqual({ ok: true, state: "draft" });
});

it("rejects invalid transitions and self review", () => {
  expect(transitionArtifactReview("draft", "approve", a)).toEqual({
    ok: false,
    error: "invalid_transition",
    state: "draft",
  });
  expect(transitionArtifactReview("in_review", "approve", { actorId: "x", authorId: "x" })).toEqual(
    { ok: false, error: "self_review_forbidden", state: "in_review" },
  );
  expect(isArtifactReviewState("approved")).toBe(true);
  expect(isArtifactReviewState("nope")).toBe(false);
});
