import { describe, expect, it } from "vitest";
import {
  pickReviewers,
  reviewerPickEnabled,
} from "../../../durable-objects/task/src/task-reviewer-pick";

const c = (agentId: string, openReviews: number, available = true) => ({
  agentId,
  available,
  openReviews,
});

describe("reviewer pick (KUMIRO_V14_REVIEWER_PICK)", () => {
  it("flag on only for '1'", () => {
    expect(reviewerPickEnabled(undefined)).toBe(false);
    expect(reviewerPickEnabled("0")).toBe(false);
    expect(reviewerPickEnabled("1")).toBe(true);
  });
  it("excludes assignee/author and unavailable, lightest load first", () => {
    const list = [c("a", 0), c("b", 3), c("c", 1), c("d", 0, false), c("e", 1)];
    expect(pickReviewers(list, ["a"], 2)).toEqual(["c", "e"]);
  });
  it("dedupes, clamps count, handles invalid count", () => {
    expect(pickReviewers([c("x", 0), c("x", 5), c("y", 2)], [], 9)).toEqual(["x", "y"]);
    expect(pickReviewers([c("x", 0)], [], -1)).toEqual([]);
    expect(pickReviewers([c("x", 0)], [], NaN)).toEqual([]);
  });
});
