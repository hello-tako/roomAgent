import { describe, expect, it } from "vitest";
import {
  decideReviewGate,
  requiredApprovals,
  taskReviewEnabled,
  type TaskReview,
} from "../../../durable-objects/task/src/task-review-gate";

const r = (reviewerId: string, verdict: TaskReview["verdict"], atMs: number): TaskReview => ({
  reviewerId,
  verdict,
  atMs,
});

describe("task review gate (KUMIRO_V14_TASK_REVIEW)", () => {
  it("flag is on only for '1'", () => {
    expect(taskReviewEnabled(undefined)).toBe(false);
    expect(taskReviewEnabled("0")).toBe(false);
    expect(taskReviewEnabled("true")).toBe(false);
    expect(taskReviewEnabled("1")).toBe(true);
  });
  it("parses required approvals", () => {
    expect(requiredApprovals(undefined)).toBe(1);
    expect(requiredApprovals("abc")).toBe(1);
    expect(requiredApprovals(-2)).toBe(1);
    expect(requiredApprovals("0")).toBe(0);
    expect(requiredApprovals("2")).toBe(2);
    expect(requiredApprovals(99)).toBe(5);
  });
  it("blocks without approval, allows with one", () => {
    expect(decideReviewGate([], "a", 1)).toMatchObject({ allow: false, reason: "NEEDS_APPROVAL" });
    expect(decideReviewGate([r("b", "approve", 1)], "a", 1)).toEqual({ allow: true, approvals: 1 });
  });
  it("ignores the assignee's own approval", () => {
    expect(decideReviewGate([r("a", "approve", 1)], "a", 1)).toMatchObject({
      allow: false,
      approvals: 0,
    });
  });
  it("counts distinct reviewers only", () => {
    const rs = [r("b", "approve", 1), r("b", "approve", 2)];
    expect(decideReviewGate(rs, "a", 2)).toMatchObject({ allow: false, approvals: 1 });
    expect(decideReviewGate([...rs, r("c", "approve", 3)], "a", 2).allow).toBe(true);
  });
  it("latest verdict wins; changes requested blocks", () => {
    const rs = [r("b", "approve", 1), r("b", "request_changes", 2)];
    expect(decideReviewGate(rs, "a", 1)).toMatchObject({
      allow: false,
      reason: "CHANGES_REQUESTED",
    });
    expect(decideReviewGate([...rs, r("b", "approve", 3)], "a", 1).allow).toBe(true);
  });
  it("required 0 disables the gate", () => {
    expect(decideReviewGate([], "a", 0).allow).toBe(true);
  });
});
