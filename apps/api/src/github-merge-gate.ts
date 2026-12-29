// V14 G3: pure merge gate for App-driven merges. Respects branch protection and required checks; never bypasses.
// Flag KUMIRO_V14_GITHUB_APP must be "1". Inputs are facts read from the GitHub API by the caller.
export interface MergeGateInput {
  draft: boolean;
  headSha: string;
  expectedSha?: string;
  /** GitHub mergeable_state: clean | blocked | behind | dirty | unstable | has_hooks | draft | unknown */
  mergeableState: string;
  protectedBranch: boolean;
  requiredChecks: string[];
  /** latest conclusion per check name on headSha; missing = not reported */
  checks: Record<
    string,
    "success" | "failure" | "pending" | "neutral" | "skipped" | "cancelled" | undefined
  >;
  requiredApprovals: number;
  approvals: number;
  changesRequested: boolean;
}

export type MergeGateDecision = { allow: true } | { allow: false; reason: string };

export function evaluateMergeGate(
  env: { KUMIRO_V14_GITHUB_APP?: string },
  i: MergeGateInput,
): MergeGateDecision {
  if (env.KUMIRO_V14_GITHUB_APP !== "1") return { allow: false, reason: "flag_off" };
  if (i.draft) return { allow: false, reason: "draft" };
  if (i.expectedSha && i.expectedSha !== i.headSha) return { allow: false, reason: "head_moved" };
  if (i.changesRequested) return { allow: false, reason: "changes_requested" };
  if (i.approvals < i.requiredApprovals) return { allow: false, reason: "approvals_missing" };
  for (const name of i.requiredChecks) {
    const c = i.checks[name];
    if (c === undefined || c === "pending")
      return { allow: false, reason: `check_pending:${name}` };
    if (c !== "success" && c !== "neutral" && c !== "skipped")
      return { allow: false, reason: `check_failed:${name}` };
  }
  if (i.mergeableState === "behind") return { allow: false, reason: "behind_base" };
  if (i.mergeableState === "dirty") return { allow: false, reason: "conflicts" };
  if (i.mergeableState === "blocked" || i.mergeableState === "unknown") {
    return { allow: false, reason: `state_${i.mergeableState}` };
  }
  if (i.protectedBranch && i.mergeableState !== "clean" && i.mergeableState !== "unstable") {
    return { allow: false, reason: "protection_unsatisfied" };
  }
  return { allow: true };
}
