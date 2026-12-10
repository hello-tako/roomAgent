import { describe, expect, it } from "vitest";
import { ApiError } from "../api";
import { evaluateMergeGate, formatMergeServerError, type ArtifactRow } from "./merge-gate";

function makeArtifact(overrides: Partial<ArtifactRow> = {}): ArtifactRow {
  return {
    id: "art_01",
    canonical_version: 1,
    creator_type: "employee",
    creator_id: "emp_gemini",
    sha256: "abc",
    media_type: "application/json",
    size: 256,
    filename: "pr-31.json",
    github_repo_full_name: "hello-tako/roomAgent",
    github_pr_number: 31,
    github_head_sha: "e8e50fd000000000000000000000000000000001",
    github_ci_state: "success",
    github_review_state: "open",
    github_mergeable: 1,
    github_lease_check: "ok",
    github_violation_paths_json: '{"paths":[],"total":0}',
    ...overrides,
  };
}

describe("PR merge gate evaluation", () => {
  it("enables Approve & Merge only when all preconditions pass", () => {
    const gate = evaluateMergeGate({
      artifact: makeArtifact(),
      taskState: "REVIEW",
      canApprove: true,
      currentUserId: "usr_owner",
    });
    expect(gate.canMerge).toBe(true);
    expect(gate.disabledReasons).toEqual([]);
    expect(gate.checklist.every((item) => item.tone === "pass")).toBe(true);
  });

  it("disables Approve & Merge with explicit reasons for CI, lease, conflict, and self-approval", () => {
    const ciFail = evaluateMergeGate({
      artifact: makeArtifact({ github_ci_state: "failure" }),
      taskState: "REVIEW",
      canApprove: true,
      currentUserId: "usr_owner",
    });
    expect(ciFail.canMerge).toBe(false);
    expect(ciFail.disabledReasons.some((r) => r.includes("CI"))).toBe(true);

    const leaseViolation = evaluateMergeGate({
      artifact: makeArtifact({
        github_lease_check: "violation",
        github_violation_paths_json: JSON.stringify({
          paths: ["apps/api/src/mcp-route.ts"],
          total: 1,
        }),
      }),
      taskState: "REVIEW",
      canApprove: true,
      currentUserId: "usr_owner",
    });
    expect(leaseViolation.canMerge).toBe(false);
    expect(leaseViolation.violations.paths).toEqual(["apps/api/src/mcp-route.ts"]);

    const conflict = evaluateMergeGate({
      artifact: makeArtifact({ github_mergeable: 0 }),
      taskState: "REVIEW",
      canApprove: true,
      currentUserId: "usr_owner",
    });
    expect(conflict.canMerge).toBe(false);
    expect(conflict.disabledReasons.some((r) => r.includes("not mergeable"))).toBe(true);

    const selfApprove = evaluateMergeGate({
      artifact: makeArtifact({ creator_id: "usr_owner" }),
      taskState: "REVIEW",
      canApprove: true,
      currentUserId: "usr_owner",
    });
    expect(selfApprove.canMerge).toBe(false);
    expect(selfApprove.disabledReasons.some((r) => r.includes("own PR"))).toBe(true);
  });

  it("translates server error codes into readable explanations", () => {
    expect(
      formatMergeServerError(new ApiError(409, "MERGE_BLOCKED", "HEAD_SHA_MISMATCH")),
    ).toContain("head SHA changed");
    expect(
      formatMergeServerError(new ApiError(409, "MERGE_BLOCKED", "LEASE_SCOPE_VIOLATION")),
    ).toContain("outside the agent's active file leases");
    expect(formatMergeServerError(new ApiError(409, "CI_NOT_GREEN", "CI_NOT_GREEN"))).toContain(
      "not green",
    );
    expect(formatMergeServerError(new ApiError(403, "NO_SELF_APPROVAL", "blocked"))).toContain(
      "Self-approval",
    );
  });
});
