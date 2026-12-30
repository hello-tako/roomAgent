import { describe, expect, it } from "vitest";
import {
  artifactReviewEnabled,
  artifactsSatisfied,
  decideArtifactReview,
} from "../../../durable-objects/task/src/task-artifact-review";

const base = { authorId: "a1", actorId: "r1" } as const;

describe("task artifact review (KUMIRO_V14_ARTIFACT_REVIEW)", () => {
  it("flag on only for '1'", () => {
    expect(artifactReviewEnabled(undefined)).toBe(false);
    expect(artifactReviewEnabled("0")).toBe(false);
    expect(artifactReviewEnabled("1")).toBe(true);
  });

  it("walks draft -> in_review -> approved", () => {
    expect(
      decideArtifactReview({ ...base, state: "draft", action: "submit", actorId: "a1" }),
    ).toEqual({
      ok: true,
      next: "in_review",
    });
    expect(decideArtifactReview({ ...base, state: "in_review", action: "approve" })).toEqual({
      ok: true,
      next: "approved",
    });
  });

  it("blocks self review and invalid transitions", () => {
    expect(
      decideArtifactReview({ ...base, state: "in_review", action: "approve", actorId: "a1" }),
    ).toEqual({ ok: false, reason: "self_review" });
    expect(decideArtifactReview({ ...base, state: "draft", action: "approve" })).toEqual({
      ok: false,
      reason: "invalid_transition",
    });
  });

  it("requires a comment to request changes or reject", () => {
    expect(
      decideArtifactReview({
        ...base,
        state: "in_review",
        action: "request_changes",
        comment: " ",
      }),
    ).toEqual({ ok: false, reason: "comment_required" });
    expect(
      decideArtifactReview({ ...base, state: "in_review", action: "reject", comment: "bad" }),
    ).toEqual({ ok: true, next: "rejected" });
  });

  it("artifactsSatisfied needs an approved artifact per required kind", () => {
    const arts = [
      { kind: "diff", state: "approved" },
      { kind: "test_report", state: "in_review" },
    ] as const;
    expect(artifactsSatisfied(arts, ["diff"])).toBe(true);
    expect(artifactsSatisfied(arts, ["diff", "test_report"])).toBe(false);
    expect(artifactsSatisfied([], [])).toBe(true);
  });
});
