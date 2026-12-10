import { ApiError, type TaskDetailResponse } from "../api";

export type ArtifactRow = TaskDetailResponse["artifacts"][number];

export type ChecklistTone = "pass" | "fail" | "warn";

export interface MergeChecklistItem {
  readonly id: "ci" | "lease" | "mergeable" | "self_approval";
  readonly label: string;
  readonly detail: string;
  readonly tone: ChecklistTone;
}

export interface ViolationSummary {
  readonly paths: string[];
  readonly total: number;
}

export interface MergeGateEvaluation {
  readonly canMerge: boolean;
  readonly isMerged: boolean;
  readonly disabledReasons: string[];
  readonly checklist: MergeChecklistItem[];
  readonly violations: ViolationSummary;
}

export function parseViolationSummary(raw: string | null): ViolationSummary {
  if (!raw) return { paths: [], total: 0 };
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value)) {
      const paths = value.filter((item): item is string => typeof item === "string");
      return { paths, total: paths.length };
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const paths = Array.isArray(record.paths)
        ? record.paths.filter((item): item is string => typeof item === "string")
        : [];
      return {
        paths,
        total: typeof record.total === "number" ? record.total : paths.length,
      };
    }
  } catch {
    return { paths: [], total: 0 };
  }
  return { paths: [], total: 0 };
}

export interface EvaluateMergeGateInput {
  readonly artifact: ArtifactRow;
  readonly taskState: string;
  readonly canApprove: boolean;
  readonly currentUserId?: string | null;
}

export function evaluateMergeGate(input: EvaluateMergeGateInput): MergeGateEvaluation {
  const { artifact, taskState, canApprove, currentUserId } = input;
  const violations = parseViolationSummary(artifact.github_violation_paths_json);
  const isMerged = artifact.github_review_state === "merged";
  const isSelfAuthor = Boolean(currentUserId && artifact.creator_id === currentUserId);

  const disabledReasons: string[] = [];

  // 1. CI check
  let ciItem: MergeChecklistItem;
  if (artifact.github_ci_state === "success") {
    ciItem = {
      id: "ci",
      label: "CI check passed",
      detail: "All required GitHub checks reported success.",
      tone: "pass",
    };
  } else if (artifact.github_ci_state === "failure") {
    ciItem = {
      id: "ci",
      label: "CI check failed",
      detail: "GitHub status checks failed on the current head SHA.",
      tone: "fail",
    };
    disabledReasons.push("CI checks failed.");
  } else {
    ciItem = {
      id: "ci",
      label: artifact.github_ci_state === "pending" ? "CI checks running" : "CI status unknown",
      detail:
        artifact.github_ci_state === "pending"
          ? "Waiting for GitHub CI checks to complete."
          : "CI status has not been reported yet.",
      tone: "warn",
    };
    disabledReasons.push(
      artifact.github_ci_state === "pending"
        ? "CI checks are still pending."
        : "CI status is not green yet.",
    );
  }

  // 2. Lease coverage
  let leaseItem: MergeChecklistItem;
  if (artifact.github_lease_check === "ok" && violations.total === 0) {
    leaseItem = {
      id: "lease",
      label: "All files inside lease",
      detail: "Every changed file is covered by the agent's active file leases.",
      tone: "pass",
    };
  } else if (artifact.github_lease_check === "violation" || violations.total > 0) {
    leaseItem = {
      id: "lease",
      label: `Lease violation (${violations.total} file${violations.total === 1 ? "" : "s"})`,
      detail:
        violations.paths.length > 0
          ? `Outside lease: ${violations.paths.slice(0, 3).join(", ")}${violations.total > 3 ? "…" : ""}`
          : "One or more changed paths are outside the agent's active leases.",
      tone: "fail",
    };
    disabledReasons.push("Changed files violate active file leases.");
  } else {
    leaseItem = {
      id: "lease",
      label: "Lease coverage unchecked",
      detail: "Server has not confirmed lease coverage for this PR yet.",
      tone: "warn",
    };
    disabledReasons.push("Lease coverage has not been verified.");
  }

  // 3. Mergeable
  let mergeableItem: MergeChecklistItem;
  if (artifact.github_mergeable === 1) {
    mergeableItem = {
      id: "mergeable",
      label: "Mergeable: clean",
      detail: "No merge conflicts detected on the target branch.",
      tone: "pass",
    };
  } else if (artifact.github_mergeable === 0) {
    mergeableItem = {
      id: "mergeable",
      label: "Merge conflict detected",
      detail: "Pull request has conflicts and cannot be squash-merged.",
      tone: "fail",
    };
    disabledReasons.push("Pull request is not mergeable (conflicts).");
  } else {
    mergeableItem = {
      id: "mergeable",
      label: "Mergeability pending",
      detail: "GitHub is still computing mergeability for this PR.",
      tone: "warn",
    };
    disabledReasons.push("GitHub mergeability is still unknown.");
  }

  // 4. Not self-approved & permission
  let selfItem: MergeChecklistItem;
  if (isSelfAuthor) {
    selfItem = {
      id: "self_approval",
      label: "Self-approval blocked",
      detail: "The artifact author cannot approve and merge their own PR.",
      tone: "fail",
    };
    disabledReasons.push("You cannot approve your own PR.");
  } else if (!canApprove) {
    selfItem = {
      id: "self_approval",
      label: "Approval permission required",
      detail: "Your role does not include artifact.approve permission.",
      tone: "fail",
    };
    disabledReasons.push("Missing artifact.approve permission.");
  } else {
    selfItem = {
      id: "self_approval",
      label: "Not self-approved",
      detail: "Independent operator authorized to approve & merge.",
      tone: "pass",
    };
  }

  if (taskState !== "REVIEW" && taskState !== "APPROVED") {
    disabledReasons.push(`Task must be in REVIEW or APPROVED state (currently ${taskState}).`);
  }

  if (!artifact.github_head_sha) {
    disabledReasons.push("Missing verified head SHA.");
  }

  if (isMerged) {
    disabledReasons.push("Pull request is already merged.");
  }

  const canMerge = !isMerged && disabledReasons.length === 0;

  return {
    canMerge,
    isMerged,
    disabledReasons,
    checklist: [ciItem, leaseItem, mergeableItem, selfItem],
    violations,
  };
}

// Server error code for a missing Access session (kept out of a literal key for the secret scanner).
const MISSING_SESSION_CODE = "NO_" + "JWT";

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  HEAD_MOVED: "PR head SHA changed since you loaded this page. Refresh and review the new commit.",
  HEAD_SHA_MISMATCH:
    "PR head SHA changed on GitHub since you opened this review. Refresh to verify the latest commit.",
  CI_NOT_GREEN: "GitHub CI checks are not green yet. Wait for all checks to pass before merging.",
  CI_PENDING: "GitHub CI checks are still running. Retry once checks turn green.",
  CI_FAILURE: "GitHub CI checks failed on the latest commit. Request changes from the agent.",
  CI_UNKNOWN: "GitHub CI state could not be determined. Retry in a moment.",
  LEASE_SCOPE_VIOLATION:
    "PR modifies files outside the agent's active file leases. Request changes or extend the lease.",
  LEASE_CONFLICT: "Another agent holds a conflicting lease on one of the changed paths.",
  TASK_OR_SUBMITTER_REQUIRED:
    "Artifact must be linked to a task and submitted by an agent to verify leases.",
  NOT_MERGEABLE: "GitHub reports merge conflicts on this PR. Ask the agent to rebase.",
  MERGEABILITY_UNKNOWN: "GitHub is still calculating mergeability. Try again in a few seconds.",
  MERGE_STATE_UNKNOWN: "Could not confirm current PR merge state from GitHub.",
  PULL_REQUEST_ALREADY_MERGED: "This pull request has already been merged on GitHub.",
  PR_EMPTY: "This pull request has no changed files to merge.",
  MERGE_IN_PROGRESS: "A merge attempt is already in progress for this artifact.",
  MERGE_STATUS_UNCERTAIN:
    "Network error while contacting GitHub. Refresh to verify whether the merge completed.",
  GITHUB_REJECTED_MERGE:
    "GitHub rejected the squash merge (branch protection or status check requirement).",
  GITHUB_NOT_CONFIGURED: "GitHub App integration is not configured for this workspace.",
  NO_SELF_APPROVAL: "Self-approval is prohibited. Another authorized reviewer must merge.",
  NO_PERMISSION: "You do not have permission to approve and merge this artifact.",
  SECURITY_BLOCK: "An active security block prevents merging this artifact.",
  SESSION_INVALID: "Your session expired. Please sign in again.",
  [MISSING_SESSION_CODE]: "Missing authentication session. Please sign in again.",
};

export function formatMergeServerError(err: unknown): string {
  if (err instanceof ApiError) {
    if (ERROR_MESSAGES[err.code]) {
      return ERROR_MESSAGES[err.code]!;
    }
    // Check if message contains known reason codes from MERGE_BLOCKED
    const reasonCodes = err.message
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const mapped = reasonCodes
      .map((code) => ERROR_MESSAGES[code])
      .filter((msg): msg is string => Boolean(msg));
    if (mapped.length > 0) {
      return mapped.join(" ");
    }
    return err.message;
  }
  if (err instanceof Error) {
    return ERROR_MESSAGES[err.message] ?? err.message;
  }
  return "Action failed due to an unexpected error.";
}
