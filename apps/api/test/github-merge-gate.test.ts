import { describe, expect, it } from "vitest";
import { evaluateMergeGate, type MergeGateInput } from "../src/github-merge-gate";

const on = { KUMIRO_V14_GITHUB_APP: "1" };
const base: MergeGateInput = {
  draft: false,
  headSha: "a".repeat(40),
  mergeableState: "clean",
  protectedBranch: true,
  requiredChecks: ["check", "v8-evidence"],
  checks: { check: "success", "v8-evidence": "success" },
  requiredApprovals: 0,
  approvals: 0,
  changesRequested: false,
};
const why = (p: Partial<MergeGateInput>, e: { KUMIRO_V14_GITHUB_APP?: string } = on) => {
  const d = evaluateMergeGate(e, { ...base, ...p });
  return d.allow ? "ok" : d.reason;
};

describe("github merge gate", () => {
  it("flag off denies", () => expect(why({}, {})).toBe("flag_off"));
  it("clean + green allows", () => expect(why({})).toBe("ok"));
  it("draft denies", () => expect(why({ draft: true })).toBe("draft"));
  it("moved head denies", () => expect(why({ expectedSha: "b".repeat(40) })).toBe("head_moved"));
  it("missing required check is pending", () =>
    expect(why({ checks: { check: "success" } })).toBe("check_pending:v8-evidence"));
  it("failed check denies", () =>
    expect(why({ checks: { check: "failure", "v8-evidence": "success" } })).toBe(
      "check_failed:check",
    ));
  it("approvals and changes requested", () => {
    expect(why({ requiredApprovals: 1 })).toBe("approvals_missing");
    expect(why({ changesRequested: true })).toBe("changes_requested");
  });
  it("behind, dirty, blocked deny", () => {
    expect(why({ mergeableState: "behind" })).toBe("behind_base");
    expect(why({ mergeableState: "dirty" })).toBe("conflicts");
    expect(why({ mergeableState: "blocked" })).toBe("state_blocked");
  });
  it("protected branch with odd state denies", () =>
    expect(why({ mergeableState: "has_hooks" })).toBe("protection_unsatisfied"));
});
