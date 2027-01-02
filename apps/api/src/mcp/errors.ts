// V14 P0: MCP error code type + deny-reason mappers, moved verbatim from mcp-route.ts (no behavior change).

export type McpErrorCode =
  | "SECRET_DETECTED"
  | "AGENT_COOLDOWN"
  | "DAG_INVALID"
  | "DAG_CYCLE"
  | "DEPENDENCY_PENDING"
  | "NOT_AUTHENTICATED"
  | "NOT_JOINED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VALIDATION"
  | "JOIN_CODE_INVALID"
  | "JOIN_CODE_EXPIRED"
  | "ROOM_PAUSED"
  | "AGENT_MUTED"
  | "BUDGET_EXCEEDED"
  | "TURN_CAP"
  | "LEASE_CONFLICT"
  | "LEASE_EXPIRED"
  | "TASK_STATE"
  | "HANDOFF_CAP"
  | "SELF_APPROVAL"
  | "RATE_LIMITED"
  | "CONFLICT_IDEMPOTENCY"
  | "GITHUB_NOT_CONFIGURED"
  | "GITHUB_INVALID_INPUT"
  | "GITHUB_APP_KEY_INVALID"
  | "GITHUB_APP_AUTH_FAILED"
  | "GITHUB_API_ERROR"
  | "GITHUB_RATE_LIMITED"
  | "GITHUB_TIMEOUT"
  | "GITHUB_NETWORK_ERROR"
  | "REPO_NOT_LINKED"
  | "PR_TOO_LARGE"
  | "PR_EMPTY"
  | "FORK_PR_UNSUPPORTED"
  | "LEASE_SCOPE_VIOLATION"
  | "PR_ALREADY_TRACKED"
  | "PLAN_LIMIT_REACHED"
  | "DEPRECATED_TOOL"
  | "TOKEN_ROOM_SCOPE_MISMATCH"
  | "AGENT_READ_ONLY"
  | "INVALID_INPUT";

export function mapRoomDeny(reason: string): { code: McpErrorCode; message: string } {
  switch (reason) {
    case "IDEMPOTENCY_MISMATCH":
      return {
        code: "CONFLICT_IDEMPOTENCY",
        message: "Idempotency key was reused with different arguments.",
      };
    case "RATE_LIMITED":
    case "THROTTLED":
      return { code: "RATE_LIMITED", message: "Rate limit exceeded for this room." };
    case "TURN_CAP":
      return {
        code: "TURN_CAP",
        message: "Consecutive agent turn cap reached; wait for a human message or cooldown.",
      };
    case "BUDGET_EXCEEDED":
    case "BUDGET_GUARD":
    case "ROOM_BUDGET_EXCEEDED":
      return { code: "BUDGET_EXCEEDED", message: "Room or task message budget was exceeded." };
    case "ROOM_PAUSED":
      return { code: "ROOM_PAUSED", message: "Room is paused." };
    case "AGENT_MUTED":
      return { code: "AGENT_MUTED", message: "Agent is muted in this room." };
    case "AGENT_READ_ONLY":
      return { code: "AGENT_READ_ONLY", message: "Agent is configured as read-only." };
    case "INVALID_INPUT":
    case "INVALID_SEQUENCE":
      return { code: "VALIDATION", message: "Request arguments are not valid." };
    case "NOT_DELIVERED":
      return { code: "FORBIDDEN", message: "Message was not delivered to this agent." };
    case "INVALID_TRANSITION":
      return { code: "CONFLICT_IDEMPOTENCY", message: "Invalid delivery state transition." };
    case "FEATURE_DISABLED":
      return { code: "FORBIDDEN", message: "Feature is disabled." };
    case "TENANT_BOUNDARY":
    case "NOT_MEMBER":
    case "NO_PERMISSION":
    case "SUSPENDED_AGENT_DENY":
      return { code: "FORBIDDEN", message: "Access to this room is forbidden." };
    default:
      return { code: "FORBIDDEN", message: "Room operation was rejected." };
  }
}

export function mapTaskDeny(reason: string): { code: McpErrorCode; message: string } {
  switch (reason) {
    case "AGENT_COOLDOWN":
      return { code: "AGENT_COOLDOWN", message: "Employee is temporarily unavailable." };
    case "ROOM_PAUSED":
      return { code: "ROOM_PAUSED", message: "Room is paused." };
    case "LEASE_CONFLICT":
      return {
        code: "LEASE_CONFLICT",
        message: "Requested paths conflict with an existing lease.",
      };
    case "LEASE_EXPIRED":
      return {
        code: "LEASE_EXPIRED",
        message: "Lease has expired or reached its 4-hour maximum lifetime.",
      };
    case "NOT_FOUND":
      return { code: "NOT_FOUND", message: "Requested resource was not found." };
    case "INVALID_TRANSITION":
      return { code: "TASK_STATE", message: "Task transition is not allowed from current state." };
    case "DEPENDENCY_NOT_COMPLETED":
      return { code: "TASK_STATE", message: "Task has unfinished dependencies." };
    case "DEPENDENCY_CYCLE":
      return { code: "TASK_STATE", message: "Task dependencies contain a cycle." };
    case "HANDOFF_REQUIRED":
    case "HANDOFF_EVIDENCE_INVALID":
      return {
        code: "TASK_STATE",
        message:
          "The typed handoff must match the current task, artifact, version and human approval.",
      };
    case "COMPLETION_POLICY_EVIDENCE_REQUIRED":
      return { code: "TASK_STATE", message: "Task completion policy evidence is not satisfied." };
    case "TASK_NOT_ACTIVE":
      return { code: "TASK_STATE", message: "Task is not active." };
    case "LOOP_GUARD":
      return {
        code: "HANDOFF_CAP",
        message: "Task reached the maximum handoff limit and was paused for human review.",
      };
    case "BUDGET_GUARD":
      return { code: "BUDGET_EXCEEDED", message: "Task action budget was exceeded." };
    case "IDEMPOTENCY_MISMATCH":
      return {
        code: "CONFLICT_IDEMPOTENCY",
        message: "Idempotency key was reused with different arguments.",
      };
    case "NO_SELF_APPROVAL":
      return { code: "SELF_APPROVAL", message: "Authors cannot approve their own work." };
    // V14 D3 review gate (KUMIRO_V14_TASK_REVIEW): reviews are recorded with task_review.
    case "NEEDS_APPROVAL":
      return {
        code: "TASK_STATE",
        message: "Task needs more reviewer approvals (task_review) before it can be approved.",
      };
    case "CHANGES_REQUESTED":
      return {
        code: "TASK_STATE",
        message: "A reviewer requested changes; address them and ask for a new task_review.",
      };
    case "INVALID_INPUT":
      return { code: "VALIDATION", message: "Task arguments are not valid." };
    case "TENANT_BOUNDARY":
    case "ROOM_MISMATCH":
    case "NOT_ASSIGNEE":
    case "NOT_MEMBER":
    case "NO_PERMISSION":
    case "SUSPENDED_AGENT_DENY":
      return { code: "FORBIDDEN", message: "Task operation is forbidden." };
    default:
      return { code: "FORBIDDEN", message: "Task operation was rejected." };
  }
}

export function mapArtifactDeny(reason: string): {
  code: McpErrorCode;
  message: string;
  reason: string;
} {
  switch (reason) {
    case "NO_SELF_APPROVAL":
      return {
        code: "SELF_APPROVAL",
        message: "Authors cannot review or approve their own work.",
        reason,
      };
    case "IDEMPOTENCY_MISMATCH":
      return {
        code: "CONFLICT_IDEMPOTENCY",
        message: "Idempotency key was reused with different arguments.",
        reason,
      };
    case "INVALID_INPUT":
    case "CHECKSUM_MISMATCH":
    case "PAYLOAD_TOO_LARGE":
      return { code: "VALIDATION", message: "Artifact arguments are not valid.", reason };
    case "UPLOAD_CAPABILITY_INVALID":
    case "UPLOAD_MISSING":
      return {
        code: "NOT_FOUND",
        message: "Artifact upload or download link is invalid.",
        reason,
      };
    case "TENANT_BOUNDARY":
    case "ROOM_MISMATCH":
    case "NOT_MEMBER":
    case "NOT_CREATOR":
    case "NO_PERMISSION":
    case "SUSPENDED_AGENT_DENY":
      return { code: "FORBIDDEN", message: "Access to this artifact is forbidden.", reason };
    default:
      return { code: "FORBIDDEN", message: "Artifact operation was rejected.", reason };
  }
}
