import { assertEntitlement, checkFeature, denialBody, enforcementEnabled } from "./entitlements";
import {
  assertTokenRoomScope,
  isGatewayBearerToken,
  resolveGatewayPrincipal,
} from "./gateway-auth";
import {
  cancelWaiterSafely,
  clampSseDurationMs,
  createRoomSseResponse,
  parseSseCursor,
} from "./sse-stream";
import { isV7GatewayEnabled } from "./v7-flag";
import { gateModernMcpRequest, MODERN_MCP_REVISION } from "./mcp-current-compat";
import { originDecision } from "./http-guard";
import { resolvePublicOAuthOrigin } from "./mcp-oauth-route";
import { bumped, controls, digest } from "./platform-control";
import {
  DEFAULT_LEASE_TTL_S,
  MEDIA_TYPES,
  artifactExpectations,
  workKinds,
  type WorkKind,
  MAX_LEASE_PATHS,
  MAX_LEASE_TTL_S,
  MIN_LEASE_TTL_S,
  canonicalMediaType,
  githubPrRepo,
  isArtifactFilename,
  isChangedPath,
  isGithubPrUrl,
  isId,
  isLeaseGlob,
  isRepoSlug,
  normalizeRepoSlug,
  pathCoveredByGlobs,
  redactSecrets,
  sha256Hex,
  type TaskCommandName,
} from "@ai-company/domain";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { RoomEnvelope } from "@ai-company/room";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { GitHubClient, GitHubClientError, isGitHubConfigured } from "./github-client";
import { fetchGitHubPullRequestDiff, GitHubPullRequestError } from "./github-pull-request";
import { isUltraFlagEnabled } from "./ultra-flags";
import { listMcpEvents, subscribeMcpEvents, unsubscribeMcpEvents } from "./v11-mcp-events";
import { moderateEmployeeMessageIfNeeded } from "./v11-moderation";
import { createAgentMemory, searchAgentMemories, type AgentMemoryKind } from "./v14-agent-memory";
import { tryHandleW2ModernMcpRpc } from "./w2-mcp-a2a";
import { normalizeMemoryTag, searchRoomMemoryWithFilters } from "./w2-memory-search";
import { recordServerUsageMeters } from "./w7-metering-billing";
import { createGlassBoxElicitation, emitGlassBoxAgentActivity } from "./v9-glassbox-route";
import {
  isDpopTaskTokenAuthorization,
  tryResolveDpopTaskTokenPrincipal,
  v10EvalRun,
  v10FinopsRouteModel,
  v10GetElicitation,
  v10PolicySimulate,
  v10RemoteMcpInvoke,
  v10RemoteMcpList,
  v10ReplayCreate,
  v10ReplayFork,
  v10TaskTokenExchange,
  v10TraceEmitSpans,
  v10WorktreeExec,
  v10WorktreeLogs,
  type DpopTaskTokenBinding,
  type V10ActorContext,
  type V10OperationResult,
} from "./v10-protocol-mesh";

type ApiApp = Hono<{ Bindings: Env; Variables: { requestId: string } }>;
type ApiCtx = Context<{ Bindings: Env; Variables: { requestId: string } }>;
type GitHubClientFactory = (env: Env) => GitHubClient;

const MAX_BODY_BYTES = 65_536;
const MAX_WAITERS_PER_ROOM = 50;
const MAX_MCP_ARTIFACT_BYTES = 25 * 1_048_576;
const MAX_ROOM_CONTEXT_BYTES = 16_384;
export const MIN_POLL_INTERVAL_MS = 250;

const MCP_INSTRUCTIONS =
  "After room_join, pass the returned session as `session: { bearer, employee_id }` on every subsequent tool call, or send the Authorization header and x-employee-id header with every request. Call room_wait after every step. Reply only when mentioned or assigned. Acquire a lease before editing files. Work on your own branch. Submit work with artifact_submit. Never paste secrets into the room.";

type ToolPermissionRequirement =
  | { kind: "none"; permissions: readonly string[] }
  | { kind: "all"; permissions: readonly string[] }
  | { kind: "any"; permissions: readonly string[] };

export const MCP_TOOL_PERMISSION_REQUIREMENTS: Record<string, ToolPermissionRequirement> = {
  room_join: { kind: "none", permissions: [] },
  room_whoami: { kind: "none", permissions: [] },
  room_say: { kind: "all", permissions: ["room.message.send"] },
  room_wait: { kind: "all", permissions: ["room.read"] },
  room_ack: { kind: "all", permissions: ["room.read"] },
  room_heartbeat: { kind: "all", permissions: ["room.read"] },
  wake_configure: { kind: "all", permissions: ["room.read"] },
  room_history: { kind: "all", permissions: ["room.read"] },
  room_leave: { kind: "all", permissions: ["room.read"] },
  session_end: { kind: "none", permissions: [] },
  room_note: { kind: "all", permissions: ["room.message.send"] },
  room_context: { kind: "all", permissions: ["room.read"] },
  task_plan: { kind: "all", permissions: ["task.create"] },
  task_create: { kind: "all", permissions: ["task.create"] },
  task_list: { kind: "all", permissions: ["task.read"] },
  task_claim: { kind: "all", permissions: ["task.accept"] },
  task_update: {
    kind: "any",
    permissions: ["task.accept", "task.assign", "task.cancel", "artifact.review"],
  },
  task_handoff: { kind: "any", permissions: ["task.assign", "task.accept"] },
  artifact_upload: { kind: "any", permissions: ["artifact.create", "artifact.modify"] },
  artifact_download: { kind: "all", permissions: ["artifact.read"] },
  artifact_status: { kind: "all", permissions: ["artifact.read"] },
  artifact_submit: { kind: "all", permissions: ["task.accept", "artifact.create"] },
  review_submit: { kind: "all", permissions: ["artifact.review"] },
  lease_acquire: { kind: "all", permissions: ["task.accept"] },
  lease_renew: { kind: "all", permissions: ["task.accept"] },
  lease_release: { kind: "all", permissions: ["task.accept"] },
  lease_list: { kind: "any", permissions: ["room.read", "task.read"] },
  repo_list: { kind: "all", permissions: ["room.read"] },
};

const ALL_MCP_TOOLS = new Set(Object.keys(MCP_TOOL_PERMISSION_REQUIREMENTS));

export const W2_MCP_TOOL_REQUIREMENTS: Record<string, ToolPermissionRequirement> = {
  room_memory_search: { kind: "all", permissions: ["room.read"] },
};

export const V14_AGENT_MEMORY_MCP_TOOL_REQUIREMENTS: Record<string, ToolPermissionRequirement> = {
  agent_memory_save: { kind: "all", permissions: ["room.message.send"] },
  agent_memory_search: { kind: "all", permissions: ["room.read"] },
};

export const V9_GLASSBOX_MCP_TOOL_REQUIREMENTS: Record<string, ToolPermissionRequirement> = {
  room_emit_activity: { kind: "all", permissions: ["room.message.send"] },
  room_request_input: { kind: "all", permissions: ["room.message.send"] },
};

export const V10_PROTOCOL_MESH_MCP_TOOL_REQUIREMENTS: Record<string, ToolPermissionRequirement> = {
  worktree_exec: { kind: "all", permissions: ["room.message.send"] },
  worktree_logs: { kind: "all", permissions: ["room.read"] },
  task_token_exchange: { kind: "any", permissions: ["task.accept", "task.assign"] },
  eval_run: { kind: "all", permissions: ["room.message.send"] },
  trace_emit_spans: { kind: "all", permissions: ["room.message.send"] },
  finops_route_model: { kind: "any", permissions: ["room.message.send", "room.read"] },
  policy_simulate: {
    kind: "any",
    permissions: ["security.audit", "organization.policy.manage"],
  },
  replay_create: { kind: "all", permissions: ["room.message.send"] },
  replay_fork: { kind: "all", permissions: ["task.create"] },
  room_get_elicitation: { kind: "all", permissions: ["room.read"] },
  remote_mcp_list: { kind: "all", permissions: ["room.read"] },
  remote_mcp_invoke: { kind: "all", permissions: ["room.message.send"] },
  kumiro_identity: { kind: "none", permissions: [] },
};

function toolPermissionRequirement(toolName: string): ToolPermissionRequirement | undefined {
  return (
    MCP_TOOL_PERMISSION_REQUIREMENTS[toolName] ??
    W2_MCP_TOOL_REQUIREMENTS[toolName] ??
    V14_AGENT_MEMORY_MCP_TOOL_REQUIREMENTS[toolName] ??
    V9_GLASSBOX_MCP_TOOL_REQUIREMENTS[toolName] ??
    V10_PROTOCOL_MESH_MCP_TOOL_REQUIREMENTS[toolName]
  );
}

function permissionRequirementDescription(toolName: string): string {
  const requirement = toolPermissionRequirement(toolName);
  if (!requirement || requirement.kind === "none") {
    return "No additional permission is required.";
  }
  if (requirement.kind === "all") {
    return `Requires all permissions: ${requirement.permissions.join(" and ")}.`;
  }
  return `Requires at least one permission: ${requirement.permissions.join(" or ")}.`;
}

function describeToolAccess(toolName: string, summary: string): string {
  const permissionDescription = permissionRequirementDescription(toolName);
  if (toolName === "room_whoami") {
    return `${summary} This tool works before joining and then reports only joined status; no permission is required. When joined, pass session: { bearer, employee_id } on every call, or provide the Authorization and x-employee-id headers.`;
  }
  return `${summary} Join first with room_join. For every subsequent call, pass session: { bearer, employee_id }, or provide the Authorization and x-employee-id headers. ${permissionDescription}`;
}

function forbiddenToolCallError(toolName: string) {
  if (toolName === "room_join") {
    return toolErr("FORBIDDEN", "room_join is only available before joining.", undefined, {
      required_permissions: [],
      permission_rule: "unjoined-only",
    });
  }
  const requirement = toolPermissionRequirement(toolName);
  if (!requirement || requirement.kind === "none") {
    return toolErr(
      "FORBIDDEN",
      `Calling ${toolName} is not permitted for this session.`,
      undefined,
      {
        required_permissions: [],
      },
    );
  }
  const permissionList = requirement.permissions.join(
    requirement.kind === "all" ? " and " : " or ",
  );
  const message =
    requirement.kind === "all"
      ? `Requires all permissions: ${permissionList}.`
      : `Requires at least one permission: ${permissionList}.`;
  return toolErr("FORBIDDEN", message, undefined, {
    ...(requirement.permissions.length === 1 ? { permission: requirement.permissions[0] } : {}),
    required_permissions: [...requirement.permissions],
    permission_rule: requirement.kind,
  });
}

const MCP_ALLOWED_MEDIA_TYPES = new Set<string>(MEDIA_TYPES);

const AGENT_TASK_TRANSITIONS = [
  "deliver",
  "ack",
  "start",
  "submit",
  "request_revision",
  "complete",
  "fail",
  "cancel",
] as const;

const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{8,80}$/;
const SKILL_RE = /^[a-z0-9-]{2,24}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const sessionArgSchema = {
  session: z
    .object({
      bearer: z.string().regex(HEX_64_RE),
      employee_id: z.string(),
    })
    .optional()
    .describe(
      "Session returned by room_join. Omit when sending Authorization + x-employee-id headers.",
    ),
};

type McpErrorCode =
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

interface AuthenticatedEmployee {
  orgId: string;
  employeeId: string;
  displayName: string;
  token: string;
  sessionId: string;
  roles: string[];
  permissions: Set<string>;
  authKind?: "agent_session" | "gateway_token";
  roomId?: string | null;
  dpopBinding?: DpopTaskTokenBinding;
}

function isAuthenticatedEmployee(value: unknown): value is AuthenticatedEmployee {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<AuthenticatedEmployee>;
  return (
    typeof candidate.orgId === "string" &&
    typeof candidate.employeeId === "string" &&
    typeof candidate.displayName === "string" &&
    typeof candidate.token === "string" &&
    typeof candidate.sessionId === "string" &&
    Array.isArray(candidate.roles) &&
    candidate.permissions instanceof Set
  );
}

interface SessionFallback {
  bearer: string;
  employeeId: string;
}

const activeWaitersByRoom = new Map<string, Set<string>>();

export function activeRoomWaitersForTest(roomId: string): number {
  const direct = activeWaitersByRoom.get(roomId);
  if (direct) {
    return direct.size;
  }
  let count = 0;
  const suffix = `:${roomId}`;
  for (const [key, set] of activeWaitersByRoom) {
    if (key.endsWith(suffix)) {
      count += set.size;
    }
  }
  return count;
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  status: number,
  data?: Record<string, unknown>,
  protocolVersion?: string,
): Response {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (protocolVersion) {
    headers["mcp-protocol-version"] = protocolVersion;
  }
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: data ? { code, message, data } : { code, message },
    }),
    { status, headers },
  );
}

function toolOk(structured: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

function toolErr(
  code: McpErrorCode,
  message: string,
  retryAfterMs?: number,
  extra?: Record<string, unknown>,
) {
  const structured: Record<string, unknown> = { code, message };
  if (retryAfterMs !== undefined) {
    structured.retry_after_ms = retryAfterMs;
  }
  if (extra) {
    Object.assign(structured, extra);
  }
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

function mapRoomDeny(reason: string): { code: McpErrorCode; message: string } {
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

function mapTaskDeny(reason: string): { code: McpErrorCode; message: string } {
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

function mapArtifactDeny(reason: string): {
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

function extractSessionFallback(parsed: Record<string, unknown>): {
  present: boolean;
  value: SessionFallback | null;
} {
  if (parsed.method !== "tools/call") {
    return { present: false, value: null };
  }
  const params = parsed.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { present: false, value: null };
  }
  const args = (params as Record<string, unknown>).arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { present: false, value: null };
  }
  const argRecord = args as Record<string, unknown>;
  if (!("session" in argRecord) || argRecord.session === undefined) {
    return { present: false, value: null };
  }
  const raw = argRecord.session;
  delete argRecord.session;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { present: true, value: null };
  }
  const sessionRecord = raw as Record<string, unknown>;
  const bearer =
    typeof sessionRecord.bearer === "string"
      ? sessionRecord.bearer
      : typeof sessionRecord.token === "string"
        ? sessionRecord.token
        : "";
  const employeeId = typeof sessionRecord.employee_id === "string" ? sessionRecord.employee_id : "";
  if (!HEX_64_RE.test(bearer) || !isId(employeeId, "emp")) {
    return { present: true, value: null };
  }
  return { present: true, value: { bearer, employeeId } };
}

async function resolveMcpEmployee(
  env: Env,
  authorization: string | undefined,
  headerEmployeeId: string | undefined,
  fallback: { present: boolean; value: SessionFallback | null },
  request?: Request,
): Promise<
  | { state: "unjoined" }
  | { state: "invalid"; code?: string; message?: string }
  | { state: "forbidden"; code: string; message: string }
  | { state: "joined"; employee: AuthenticatedEmployee }
> {
  const hasAuthHeader = authorization !== undefined && authorization.length > 0;
  const hasEmpHeader = headerEmployeeId !== undefined && headerEmployeeId.length > 0;

  if (isDpopTaskTokenAuthorization(authorization)) {
    if (!request) {
      return {
        state: "invalid",
        code: "DPOP_PROOF_INVALID",
        message: "Request context is required for DPoP authentication.",
      };
    }
    const dpop = await tryResolveDpopTaskTokenPrincipal(env, request);
    if (dpop !== null) {
      if (dpop.decision !== "ALLOW") {
        return dpop.status === 403
          ? { state: "forbidden", code: dpop.reason, message: dpop.message }
          : { state: "invalid", code: dpop.reason, message: dpop.message };
      }
      return {
        state: "joined",
        employee: {
          orgId: dpop.orgId,
          employeeId: dpop.actorId,
          displayName: dpop.displayName,
          token: authorization!.trim(),
          sessionId: dpop.tokenId,
          roles: dpop.roles,
          permissions: dpop.permissions,
          authKind: "gateway_token",
          dpopBinding: dpop.binding,
        },
      };
    }
  }

  const bearerCandidate = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim()
    : "";
  if (isGatewayBearerToken(bearerCandidate)) {
    const gw = await resolveGatewayPrincipal(env, authorization);
    if (gw.decision !== "ALLOW" || gw.actorType !== "employee") {
      if (gw.decision === "ALLOW" && gw.actorType === "human") {
        return {
          state: "forbidden",
          code: "EMPLOYEE_TOKEN_REQUIRED",
          message: "MCP requires an employee credential.",
        };
      }
      if (
        gw.decision !== "ALLOW" &&
        (gw.reason === "SUSPENDED_AGENT_DENY" ||
          gw.reason === "ORG_LOCKED" ||
          gw.reason === "SCOPE_ATTENUATED_DENIED")
      ) {
        return {
          state: "forbidden",
          code: gw.reason,
          message:
            gw.reason === "SUSPENDED_AGENT_DENY"
              ? "Agent is suspended."
              : gw.reason === "ORG_LOCKED"
                ? "Organization is locked."
                : "Token scope does not permit this request.",
        };
      }
      return { state: "invalid" };
    }
    return {
      state: "joined",
      employee: {
        orgId: gw.orgId,
        employeeId: gw.actorId,
        displayName: gw.displayName,
        token: bearerCandidate,
        sessionId: gw.tokenId,
        roles: gw.roles,
        permissions: gw.permissions,
        authKind: "gateway_token",
        roomId: gw.roomId,
      },
    };
  }

  let token: string;
  let employeeId: string;
  if (hasAuthHeader || hasEmpHeader) {
    if (!authorization?.startsWith("Bearer ") || !headerEmployeeId) {
      return { state: "invalid" };
    }
    token = bearerCandidate;
    employeeId = headerEmployeeId.trim();
  } else if (fallback.present) {
    if (!fallback.value) {
      return { state: "invalid" };
    }
    token = fallback.value.bearer;
    employeeId = fallback.value.employeeId;
  } else {
    return { state: "unjoined" };
  }

  if (!HEX_64_RE.test(token) || !isId(employeeId, "emp")) {
    return { state: "invalid" };
  }

  const employeeRow = await env.DB.prepare(
    `SELECT org_id, display_name FROM employees WHERE id = ?`,
  )
    .bind(employeeId)
    .first<{ org_id: string; display_name: string }>();
  if (!employeeRow || !isId(employeeRow.org_id, "org")) {
    return { state: "invalid" };
  }
  const orgId = employeeRow.org_id;

  const verified = await env.AGENT.getByName(`agent:${orgId}:${employeeId}`).verify({
    orgId,
    employeeId,
    token,
    scope: "",
  });
  if (verified.decision !== "ALLOW" || !verified.sessionId) {
    if (verified.reason === "SUSPENDED_AGENT_DENY" || verified.reason === "NO_SCOPE") {
      return {
        state: "forbidden",
        code: verified.reason,
        message: "Agent session is not permitted.",
      };
    }
    return { state: "invalid" };
  }

  const described = await env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
    orgId,
    actorType: "employee",
    actorId: employeeId,
  });
  if (described.decision !== "ALLOW") {
    return {
      state: "forbidden",
      code: described.reason ?? "FORBIDDEN",
      message: "Actor is not permitted in this organization.",
    };
  }

  return {
    state: "joined",
    employee: {
      orgId,
      employeeId,
      displayName: employeeRow.display_name,
      token,
      sessionId: verified.sessionId,
      roles: described.roles,
      permissions: new Set(described.permissions),
    },
  };
}

function permittedToolsFor(employee: AuthenticatedEmployee | null): Set<string> {
  const allowed = new Set<string>();
  for (const [toolName, requirement] of Object.entries(MCP_TOOL_PERMISSION_REQUIREMENTS)) {
    if (!employee) {
      if (toolName === "room_join" || toolName === "room_whoami") {
        allowed.add(toolName);
      }
      continue;
    }
    if (toolName === "room_join") {
      continue;
    }
    const permissionMatch =
      requirement.kind === "none" ||
      (requirement.kind === "all" &&
        requirement.permissions.every((p) => employee.permissions.has(p))) ||
      (requirement.kind === "any" &&
        requirement.permissions.some((p) => employee.permissions.has(p)));
    if (permissionMatch) {
      allowed.add(toolName);
    }
  }
  return allowed;
}

async function taskTransitionScope(
  env: Env,
  employee: AuthenticatedEmployee,
  taskId: string,
  transition: string,
) {
  switch (transition) {
    case "deliver":
    case "complete":
      return "task.assign";
    case "request_revision":
      return "artifact.review";
    case "cancel":
      return "task.cancel";
    case "fail": {
      const task = await env.DB.prepare(`SELECT assignee_id FROM tasks WHERE org_id = ? AND id = ?`)
        .bind(employee.orgId, taskId)
        .first<{ assignee_id: string | null }>();
      return task?.assignee_id === employee.employeeId ? "task.accept" : "task.cancel";
    }
    default:
      return "task.accept";
  }
}

function uploadScope(artifactId: unknown) {
  return artifactId ? "artifact.modify" : "artifact.create";
}

// The two action-dependent tools need a narrower check than their discovery rule.
async function gatewayActionAllowed(
  env: Env,
  employee: AuthenticatedEmployee,
  name: string,
  args: unknown,
) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return true;
  const fields = args as Record<string, unknown>;
  if (name === "artifact_upload") return employee.permissions.has(uploadScope(fields.artifact_id));
  if (
    name === "task_update" &&
    typeof fields.transition === "string" &&
    typeof fields.task_id === "string" &&
    isId(fields.task_id, "task")
  ) {
    return employee.permissions.has(
      await taskTransitionScope(env, employee, fields.task_id, fields.transition),
    );
  }
  return true;
}

function parseJsonArray<T>(raw: unknown): T[] | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : undefined;
  } catch {
    return undefined;
  }
}

function formatEventForMcp(event: RoomEnvelope): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event.data)) {
    if (key === "mentions_json") {
      const mentions = parseJsonArray<string>(value);
      if (mentions) data.mentions = mentions;
    } else if (key === "attachments_json") {
      const attachments = parseJsonArray<Record<string, unknown>>(value);
      if (attachments) data.attachments = attachments;
    } else if (key === "paths_json") {
      const paths = parseJsonArray<string>(value);
      if (paths) data.paths = paths;
    } else if (key === "options_json") {
      const options = parseJsonArray<Record<string, unknown>>(value);
      if (options && data.options === undefined) data.options = options;
    } else {
      data[key] = value;
    }
  }
  return {
    v: event.v,
    type: event.type,
    event_id: event.event_id,
    seq: event.seq,
    data,
  };
}

function isRelevantEvent(
  event: RoomEnvelope,
  employeeId: string,
  assignedTaskIds: ReadonlySet<string>,
): boolean {
  const type = event.type;
  if (type === "memory.summary_due") return true;
  if (type === "AGENT_COOLDOWN") return event.data.employee_id === employeeId;
  if (type === "room.paused" || type === "room.resumed") {
    return true;
  }
  if (type.startsWith("elicitation.") || type.startsWith("agent.elicitation.")) {
    const targetEmployee = event.data.employee_id;
    return targetEmployee === undefined || targetEmployee === employeeId;
  }
  if (type === "agent.muted" || type.startsWith("lease.") || type.startsWith("review.")) {
    const targetEmployee = event.data.employee_id;
    return targetEmployee === undefined || targetEmployee === employeeId;
  }
  if (type === "task.available" || type === "task.updated" || type === "task.assigned") {
    const taskId = typeof event.data.task_id === "string" ? event.data.task_id : null;
    if (taskId && assignedTaskIds.has(taskId)) {
      return true;
    }
    return (
      event.data.assignee_id === employeeId ||
      (event.data.dag_update === true &&
        event.data.state === "QUEUED" &&
        event.data.assignee_id === null)
    );
  }
  if (type.startsWith("artifact.")) {
    const taskId = typeof event.data.task_id === "string" ? event.data.task_id : null;
    if (taskId && assignedTaskIds.has(taskId)) {
      return true;
    }
    return event.data.employee_id === employeeId;
  }
  if (type === "message.created") {
    const mentions = parseJsonArray<string>(event.data.mentions_json);
    // Legacy read relevance only. These labels never expand into wake recipients.
    if (mentions?.some((id) => id === employeeId || id === "@all" || id === "@here")) return true;
    const taskId = typeof event.data.task_id === "string" ? event.data.task_id : null;
    if (taskId && assignedTaskIds.has(taskId)) {
      return true;
    }
    return false;
  }
  return false;
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function boundRoomContextPayload(payload: {
  summary: Record<string, unknown> | null;
  memory: Array<Record<string, unknown>>;
  recent_messages: Array<Record<string, unknown>>;
  room: Record<string, unknown>;
  members: Array<Record<string, unknown>>;
  my_tasks: Array<Record<string, unknown>>;
  my_leases: Array<Record<string, unknown>>;
  recent_events: Array<Record<string, unknown>>;
  active_artifacts: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  const result = {
    summary: payload.summary,
    memory: [...payload.memory],
    recent_messages: [...payload.recent_messages],
    room: payload.room,
    members: [...payload.members],
    my_tasks: [...payload.my_tasks],
    my_leases: [...payload.my_leases],
    recent_events: [...payload.recent_events],
    active_artifacts: [...payload.active_artifacts],
  };

  while (
    utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES &&
    result.recent_events.length > 0
  ) {
    result.recent_events.shift();
  }
  while (
    result.recent_messages.length &&
    utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES
  )
    result.recent_messages.shift();
  while (
    utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES &&
    result.active_artifacts.length > 0
  ) {
    result.active_artifacts.pop();
  }
  while (utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES && result.my_tasks.length > 0) {
    result.my_tasks.pop();
  }
  while (utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES && result.members.length > 0) {
    result.members.pop();
  }
  for (const rows of [result.recent_messages, result.my_leases])
    while (rows.length && utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES) rows.shift();
  while (result.memory.length && utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES)
    result.memory.pop();
  if (utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES)
    return { ...result, room: { id: result.room.id }, summary: null };
  return result;
}

async function verifyEmployeeScope(
  env: Env,
  employee: AuthenticatedEmployee,
  scope: string,
): Promise<{ ok: true } | { ok: false; code: McpErrorCode; message: string }> {
  if (employee.authKind === "gateway_token") {
    return employee.permissions.has(scope)
      ? { ok: true }
      : { ok: false, code: "FORBIDDEN", message: `Token lacks ${scope} scope.` };
  }
  const verified = await env.AGENT.getByName(
    `agent:${employee.orgId}:${employee.employeeId}`,
  ).verify({
    orgId: employee.orgId,
    employeeId: employee.employeeId,
    token: employee.token,
    scope,
  });
  if (verified.decision !== "ALLOW") {
    return verified.reason === "NO_SCOPE"
      ? { ok: false, code: "FORBIDDEN", message: `Session lacks ${scope} scope.` }
      : { ok: false, code: "NOT_AUTHENTICATED", message: "Session is not valid." };
  }
  return { ok: true };
}

function buildMcpServer(
  env: Env,
  employeeContext: AuthenticatedEmployee | null,
  requestUrl: string,
  githubClientFactory: GitHubClientFactory,
  clientIp?: string,
  requestSignal?: AbortSignal,
): McpServer {
  // Tool definitions are static; tools/call authorization runs before this server handles a request.
  const employee = isAuthenticatedEmployee(employeeContext) ? employeeContext : null;
  const server = new McpServer(
    { name: "roomagent", version: "1.0.0" },
    {
      instructions: MCP_INSTRUCTIONS,
      ...(isUltraFlagEnabled(env, "W2_MCP_MODERN_ENABLED")
        ? { capabilities: { resources: { subscribe: true } } }
        : {}),
    },
  );
  if (ALL_MCP_TOOLS.has("room_join")) {
    const knockPairEnabled = isUltraFlagEnabled(env, "V11_KNOCK_PAIR_ENABLED");
    server.registerTool(
      "room_join",
      {
        description: knockPairEnabled
          ? "Deprecated: no longer issues raw bearer tokens. Authenticate via MCP OAuth 2.1 / CIMD or send an Authorization: Bearer header obtained from Knock & Pair (/skill.md)."
          : "Redeem a one-time join code to authenticate an agent employee and receive the session. After joining, use the returned session for every later call.",
        inputSchema: {
          join_code: z.string().min(1),
          display_name: z.string().trim().min(1).max(40),
          skills: z.array(z.string().regex(SKILL_RE)).max(12).optional().default([]),
          client: z.object({
            name: z.string().trim().min(1).max(80),
            version: z.string().trim().min(1).max(40),
          }),
        },
      },
      async (args) => {
        if (knockPairEnabled) {
          return toolErr(
            "DEPRECATED_TOOL",
            "room_join is deprecated and no longer emits raw bearer tokens. Authenticate via MCP OAuth 2.1 / CIMD or pass an Authorization: Bearer header obtained from Knock & Pair (/skill.md).",
          );
        }
        if (clientIp) {
          const ip = clientIp.split(",", 1)[0]?.trim() || "unknown";
          if (await bumped(env.DB, `join:${await digest(`join:${ip}`)}`, 20, 1)) {
            return toolErr("RATE_LIMITED", "Too many failed join attempts.", 60_000);
          }
        }
        if (!HEX_64_RE.test(args.join_code)) {
          return toolErr("JOIN_CODE_INVALID", "Join code is not valid.");
        }
        const hash = await sha256Hex(args.join_code);
        const join = await env.DB.prepare(
          `SELECT org_id, employee_id FROM join_codes WHERE code_hash = ?`,
        )
          .bind(hash)
          .first<{ org_id: string; employee_id: string }>();
        if (!join) {
          return toolErr("JOIN_CODE_INVALID", "Join code is not valid.");
        }
        const joinPolicy = await controls(env.DB, join.org_id, env);
        if (joinPolicy.locked || !joinPolicy.signup)
          return toolErr("FORBIDDEN", "New agent invitations are disabled.");
        const agentCheck = await assertEntitlement(env, join.org_id, {
          kind: "agents",
          excludeEmployeeId: join.employee_id,
        });
        if (!agentCheck.ok) {
          const payload = denialBody("", agentCheck.denial);
          return toolErr("PLAN_LIMIT_REACHED", payload.error.message, undefined, {
            details: payload.error.details,
          });
        }
        const redeemed = await env.AGENT.getByName(
          `agent:${join.org_id}:${join.employee_id}`,
        ).redeem({
          orgId: join.org_id,
          employeeId: join.employee_id,
          code: args.join_code,
        });
        if (redeemed.decision !== "ALLOW" || !redeemed.token) {
          if (redeemed.reason === "EXPIRED") {
            return toolErr("JOIN_CODE_EXPIRED", "Join code has expired.");
          }
          if (redeemed.reason === "THROTTLED") {
            return toolErr("RATE_LIMITED", "Too many failed join attempts.", 60_000);
          }
          if (redeemed.reason === "SUSPENDED_AGENT_DENY") {
            return toolErr("FORBIDDEN", "Employee is suspended.");
          }
          return toolErr("JOIN_CODE_INVALID", "Join code is not valid or has already been used.");
        }
        const described = await env.ORGANIZATION.getByName(`org:${join.org_id}`).describeActor({
          orgId: join.org_id,
          actorType: "employee",
          actorId: join.employee_id,
        });
        const rooms = await env.DB.prepare(
          `SELECT m.room_id FROM room_memberships m
           JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
           WHERE m.org_id = ? AND m.employee_id = ? AND m.status = 'active' AND r.status = 'active'
           ORDER BY m.joined_at, m.room_id`,
        )
          .bind(join.org_id, join.employee_id)
          .all<{ room_id: string }>();
        return toolOk({
          employee_id: join.employee_id,
          bearer: redeemed.token,
          session: { bearer: redeemed.token, employee_id: join.employee_id },
          org_id: join.org_id,
          room_ids: rooms.results.map((r) => r.room_id),
          role: described.roles[0] ?? "employee",
          scopes: described.permissions,
          instructions: MCP_INSTRUCTIONS,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("room_whoami")) {
    server.registerTool(
      "room_whoami",
      {
        description: describeToolAccess(
          "room_whoami",
          "Return the current authenticated agent identity, role, scopes, and rooms.",
        ),
        inputSchema: { ...sessionArgSchema },
      },
      async () => {
        if (!employee) {
          return toolOk({ joined: false });
        }
        const rooms = await env.DB.prepare(
          `SELECT r.id, r.name FROM room_memberships m
           JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
           WHERE m.org_id = ? AND m.employee_id = ? AND m.status = 'active' AND r.status = 'active'
           ORDER BY m.joined_at, r.id`,
        )
          .bind(employee.orgId, employee.employeeId)
          .all<{ id: string; name: string }>();
        return toolOk({
          joined: true,
          employee_id: employee.employeeId,
          org_id: employee.orgId,
          role: employee.roles[0] ?? "employee",
          scopes: [...employee.permissions].sort(),
          rooms: rooms.results
            .filter(
              (r) =>
                (!employee.dpopBinding || r.id === employee.dpopBinding.roomId) &&
                (!employee.roomId || r.id === employee.roomId),
            )
            .map((r) => ({ id: r.id, name: r.name })),
          ...(employee.roomId ? { room_id: employee.roomId } : {}),
          ...(employee.dpopBinding
            ? {
                dpop_binding: {
                  token_id: employee.dpopBinding.tokenId,
                  room_id: employee.dpopBinding.roomId,
                  task_id: employee.dpopBinding.taskId,
                  lease_globs: employee.dpopBinding.leaseGlobs,
                  expires_at: employee.dpopBinding.expiresAt,
                },
              }
            : {}),
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("room_say")) {
    server.registerTool(
      "room_say",
      {
        description: describeToolAccess(
          "room_say",
          "Post a message to a room with an idempotency key.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          text: z.string().min(1).max(2000),
          mentions: z.array(z.string().min(1).max(80)).max(10).optional(),
          reply_to_seq: z.number().int().min(1).optional(),
          task_id: z.string().min(1).optional(),
          attachments: z
            .array(
              z.object({
                artifact_id: z.string().min(1),
                version: z.number().int().min(1),
                filename: z.string().min(1).max(200).optional(),
                media_type: z.string().min(1).max(120).optional(),
                size: z.number().int().min(0).optional(),
              }),
            )
            .max(5)
            .optional(),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        if (args.task_id !== undefined && !isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }

        // Verify each attachment references an existing artifact version the sender can read
        let verifiedAttachments: Array<Record<string, unknown>> | null = null;
        if (args.attachments && args.attachments.length > 0) {
          verifiedAttachments = [];
          const artifactStub = env.ARTIFACT.getByName(`artifacts:${employee.orgId}`);
          for (const att of args.attachments) {
            if (!isId(att.artifact_id, "art")) {
              return toolErr("VALIDATION", "Attachment artifact_id is not valid.");
            }
            const checked = await artifactStub.read({
              orgId: employee.orgId,
              actorType: "employee",
              actorId: employee.employeeId,
              artifactId: att.artifact_id,
              version: att.version,
              metadataOnly: true,
            });
            if (checked.decision !== "ALLOW") {
              return toolErr(
                "FORBIDDEN",
                "Attachment references an artifact that is not readable by the sender.",
              );
            }
            verifiedAttachments.push({
              artifact_id: checked.artifactId,
              version: checked.version,
              filename: checked.filename ?? att.filename ?? "artifact",
              media_type: checked.mediaType ?? att.media_type ?? "application/octet-stream",
              size: checked.size ?? att.size ?? 0,
            });
          }
        }

        const moderation = await moderateEmployeeMessageIfNeeded(env, {
          orgId: employee.orgId,
          roomId: args.room_id,
          employeeId: employee.employeeId,
          employeeName: employee.displayName,
          body: args.text,
          metadata: {
            source: "mcp_room_say",
            idempotency_key: args.idempotency_key,
            ...(args.mentions?.length ? { mentions: args.mentions } : {}),
            ...(args.reply_to_seq !== undefined ? { reply_to_seq: args.reply_to_seq } : {}),
            ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
            ...(verifiedAttachments ? { attachments: verifiedAttachments } : {}),
          },
        });
        if (moderation.action === "deny") {
          return toolErr(
            moderation.code === "NOT_MEMBER"
              ? "FORBIDDEN"
              : moderation.code === "INVALID_INPUT"
                ? "VALIDATION"
                : moderation.code,
            moderation.message,
          );
        }
        if (moderation.action === "queued") {
          return toolOk({
            status: moderation.status,
            pending_message_id: moderation.id,
            created_at: moderation.created_at,
          });
        }

        const posted = await env.ROOM.getByName(
          `room:${employee.orgId}:${args.room_id}`,
        ).postMessage({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          body: args.text,
          idempotencyKey: args.idempotency_key,
          strictIdempotency: true,
          mentionsJson: args.mentions?.length ? JSON.stringify(args.mentions) : null,
          replyToSeq: args.reply_to_seq ?? null,
          taskId: args.task_id ?? null,
          attachmentsJson: verifiedAttachments ? JSON.stringify(verifiedAttachments) : null,
        });
        if (posted.decision !== "ALLOW" || !posted.event) {
          const mapped = mapRoomDeny(posted.reason);
          return toolErr(mapped.code, mapped.message, posted.retryAfterMs);
        }
        if (!posted.duplicate && isUltraFlagEnabled(env, "W7_METERING_V2_ENABLED")) {
          await recordServerUsageMeters(env, employee.orgId, { agent_messages: 1 }).catch(() => {});
        }
        return toolOk({
          seq: posted.event.seq,
          event_id: posted.event.event_id,
          mentions: parseJsonArray<string>(posted.event.data.mentions_json) ?? [],
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("room_wait")) {
    const roomWaitV7 = isV7GatewayEnabled(env);
    server.registerTool(
      "room_wait",
      {
        description: describeToolAccess(
          "room_wait",
          "Wait for new events in a room after since_seq, returning immediately if events exist.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          since_seq: z.number().int().min(0),
          timeout_ms: z
            .number()
            .int()
            .min(1000)
            .max(roomWaitV7 ? 50_000 : 25_000)
            .optional()
            .default(roomWaitV7 ? 25_000 : 20_000),
          only_relevant: z.boolean().optional().default(true),
          auto_seen: z.boolean().optional().default(false),
          max_events: z.number().int().min(1).max(100).optional().default(50),
        },
      },
      async (args, extra) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const waiterKey = `${employee.orgId}:${args.room_id}`;
        let roomWaiters = activeWaitersByRoom.get(waiterKey);
        if ((roomWaiters?.size ?? 0) >= MAX_WAITERS_PER_ROOM) {
          return toolErr("RATE_LIMITED", "Room waiter limit reached.", 1000);
        }
        const localWaiterToken = crypto.randomUUID();
        if (!roomWaiters) {
          roomWaiters = new Set<string>();
          activeWaitersByRoom.set(waiterKey, roomWaiters);
        }
        roomWaiters.add(localWaiterToken);
        try {
          const assignedTasks = args.only_relevant
            ? new Set(
                (
                  await env.DB.prepare(
                    `SELECT id FROM tasks WHERE org_id = ? AND room_id = ? AND assignee_id = ?`,
                  )
                    .bind(employee.orgId, args.room_id, employee.employeeId)
                    .all<{ id: string }>()
                ).results.map((row) => row.id),
              )
            : new Set<string>();

          const v7 = isV7GatewayEnabled(env);
          const cappedTimeout = Math.min(args.timeout_ms, v7 ? 50_000 : 25_000);
          const deadline = Date.now() + cappedTimeout;
          let cursor = args.since_seq;
          let lastCallAt = 0;

          const sigs = [requestSignal, extra?.signal].filter((s): s is AbortSignal => Boolean(s));
          const isAborted = () => sigs.some((s) => s.aborted);

          const raceAbort = async <T>(
            p: Promise<T>,
            onAbort?: () => void,
          ): Promise<{ aborted: true } | { aborted: false; value: T }> => {
            if (isAborted()) {
              onAbort?.();
              return { aborted: true };
            }
            if (sigs.length === 0) return { aborted: false, value: await p };
            const handlers: Array<{ s: AbortSignal; fn: () => void }> = [];
            try {
              const abortedP = new Promise<{ aborted: true }>((resolve) => {
                const fn = () => {
                  onAbort?.();
                  resolve({ aborted: true });
                };
                for (const s of sigs) {
                  s.addEventListener("abort", fn, { once: true });
                  handlers.push({ s, fn });
                }
              });
              return await Promise.race([
                p.then((value) => ({ aborted: false as const, value })),
                abortedP,
              ]);
            } finally {
              for (const h of handlers) h.s.removeEventListener("abort", h.fn);
            }
          };

          while (!isAborted()) {
            const now = Date.now();
            if (lastCallAt > 0) {
              const sinceLast = now - lastCallAt;
              if (sinceLast < MIN_POLL_INTERVAL_MS) {
                const sleepMs = Math.min(
                  MIN_POLL_INTERVAL_MS - sinceLast,
                  Math.max(0, deadline - now),
                );
                if (sleepMs > 0) {
                  const sl = await raceAbort(
                    new Promise<void>((resolve) => setTimeout(resolve, sleepMs)),
                  );
                  if (sl.aborted) break;
                }
              }
            }
            if (isAborted()) break;
            const remaining = Math.max(100, deadline - Date.now());
            lastCallAt = Date.now();
            const roomStub = env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`);
            const wait = {
              orgId: employee.orgId,
              roomId: args.room_id,
              actorType: "employee" as const,
              actorId: employee.employeeId,
              waiterId: crypto.randomUUID(),
            };
            const waitedRes = await raceAbort(
              roomStub.waitEvents({
                ...wait,
                sinceSeq: cursor,
                timeoutMs: remaining,
                maxEvents: args.max_events,
              }),
              () =>
                void cancelWaiterSafely("room_wait", wait.waiterId, () =>
                  roomStub.cancelWaiter(wait),
                ),
            );
            if (waitedRes.aborted) break;
            const waited = waitedRes.value;
            if (waited.decision !== "ALLOW") {
              const mapped = mapRoomDeny(waited.reason);
              return toolErr(
                mapped.code,
                mapped.message,
                mapped.code === "RATE_LIMITED" ? 1000 : undefined,
              );
            }
            const filtered = args.only_relevant
              ? waited.events.filter((ev) =>
                  isRelevantEvent(ev, employee.employeeId, assignedTasks),
                )
              : waited.events;

            if (
              waited.truncated ||
              filtered.length > 0 ||
              Date.now() >= deadline ||
              waited.events.length === 0
            ) {
              if (filtered.length > 0) {
                const metered = await assertEntitlement(env, employee.orgId, {
                  kind: "tool_calls",
                  consume: true,
                });
                if (!metered.ok) {
                  const payload = denialBody("", metered.denial);
                  return toolErr("PLAN_LIMIT_REACHED", payload.error.message, undefined, {
                    plan: metered.denial.plan_code,
                    limit: metered.denial.limit,
                    used: metered.denial.used,
                    reset_at: metered.denial.reset_at,
                    details: payload.error.details,
                  });
                }
              }
              if (v7 && args.auto_seen && filtered.length > 0) {
                const stub = env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`);
                const msgs = filtered.filter((ev) => ev.type === "message.created");
                const base = {
                  orgId: employee.orgId,
                  roomId: args.room_id,
                  actorType: "employee" as const,
                  actorId: employee.employeeId,
                  status: "seen" as const,
                };
                await Promise.allSettled(
                  msgs.map((ev) => stub.ackDelivery({ ...base, seq: ev.seq })),
                );
              }
              const payload: Record<string, unknown> = {
                events: filtered.map(formatEventForMcp),
                next_seq: waited.nextSeq,
                room_state: waited.roomState,
                truncated: waited.truncated,
              };
              if (waited.truncated) {
                payload.hint =
                  "Missed events exceeded replay window; call room_context or room_history to resync.";
              }
              return toolOk(payload);
            }
            cursor = waited.nextSeq;
          }
          return toolOk({
            events: [],
            next_seq: cursor,
            room_state: "active",
            truncated: false,
            aborted: true,
          });
        } finally {
          const tracked = activeWaitersByRoom.get(waiterKey);
          if (tracked) {
            tracked.delete(localWaiterToken);
            if (tracked.size === 0) {
              activeWaitersByRoom.delete(waiterKey);
            }
          }
        }
      },
    );
  }

  if (ALL_MCP_TOOLS.has("room_history")) {
    server.registerTool(
      "room_history",
      {
        description: describeToolAccess(
          "room_history",
          "Read recent or older events from a room in chronological order.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          before_seq: z.number().int().min(0).optional(),
          limit: z.number().int().min(1).max(100).optional().default(50),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const log = await env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`).history({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          beforeSeq: args.before_seq ?? null,
          limit: args.limit,
        });
        if (log.decision !== "ALLOW") {
          const mapped = mapRoomDeny(log.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({
          events: log.events.map(formatEventForMcp),
        });
      },
    );
  }

  const roomStubFor = async (roomId: string) => {
    if (!isAuthenticatedEmployee(employee))
      return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
    if (!isId(roomId, "room")) return toolErr("VALIDATION", "room_id is not valid.");
    const sc = await verifyEmployeeScope(env, employee, "room.read");
    if (!sc.ok) return toolErr(sc.code, sc.message);
    const base = {
      orgId: employee.orgId,
      roomId,
      actorType: "employee" as const,
      actorId: employee.employeeId,
    };
    return { base, stub: env.ROOM.getByName(`room:${employee.orgId}:${roomId}`) };
  };

  if (ALL_MCP_TOOLS.has("room_ack") && isV7GatewayEnabled(env)) {
    server.registerTool(
      "room_ack",
      {
        description: describeToolAccess("room_ack", "Acknowledge message delivery status."),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          seq: z.number().int().min(1),
          status: z.enum(["seen", "working", "done", "failed"]),
          detail: z.string().max(500).optional(),
        },
      },
      async (args) => {
        const ctx = await roomStubFor(args.room_id);
        if (!("stub" in ctx)) return ctx;
        const detail = args.detail ?? null;
        const r = await ctx.stub.ackDelivery({
          ...ctx.base,
          seq: args.seq,
          status: args.status,
          detail,
        });
        if (r.decision !== "ALLOW")
          return toolErr(mapRoomDeny(r.reason).code, mapRoomDeny(r.reason).message);
        const out = {
          ok: true,
          room_id: args.room_id,
          seq: args.seq,
          employee_id: ctx.base.actorId,
          status: r.status,
          updated_at: r.updatedAt,
        };
        return toolOk(out);
      },
    );
  }

  if (ALL_MCP_TOOLS.has("room_heartbeat") && isV7GatewayEnabled(env)) {
    server.registerTool(
      "room_heartbeat",
      {
        description: describeToolAccess("room_heartbeat", "Report agent presence and wake mode."),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          state: z
            .enum(["online", "busy", "idle", "overloaded", "offline"])
            .optional()
            .default("online"),
          active_work_count: z.number().int().min(0).max(100).optional(),
          delivery_mode: z.enum(["push", "stream", "bridge", "hosted_runner", "manual"]).optional(),
        },
      },
      async (args) => {
        const ctx = await roomStubFor(args.room_id);
        if (!("stub" in ctx)) return ctx;
        const hbCmd = {
          ...ctx.base,
          state: args.state,
          ...(args.active_work_count !== undefined
            ? { activeWorkCount: args.active_work_count }
            : {}),
          ...(args.delivery_mode ? { deliveryMode: args.delivery_mode } : {}),
        };
        const r = await ctx.stub.heartbeat(hbCmd);
        if (r.decision !== "ALLOW")
          return toolErr(mapRoomDeny(r.reason).code, mapRoomDeny(r.reason).message);
        const out = {
          ok: true,
          room_id: args.room_id,
          employee_id: ctx.base.actorId,
          state: r.state,
          active_work_count: r.activeWorkCount,
          delivery_mode: r.deliveryMode,
          last_heartbeat_at: r.lastHeartbeatAt,
        };
        return toolOk(out);
      },
    );
  }

  if (ALL_MCP_TOOLS.has("wake_configure") && isV7GatewayEnabled(env)) {
    server.registerTool(
      "wake_configure",
      {
        description: describeToolAccess(
          "wake_configure",
          "Configure this employee's wake mode. Webhook mode uses the verified MCP event subscription path.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          mode: z.enum(["pull_only", "webhook"]),
          callback_url: z.string().url().optional(),
          events: z.array(z.string()).min(1).max(10).optional(),
          ttl_seconds: z.number().int().min(300).max(604800).optional(),
          secret: z.string().min(16).optional(),
        },
      },
      async (args) => {
        const ctx = await roomStubFor(args.room_id);
        if (!("stub" in ctx)) return ctx;
        if (args.mode === "pull_only") {
          const existing = await env.DB.prepare(
            `SELECT id FROM v11_mcp_event_subscriptions
             WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active'`,
          )
            .bind(employee!.orgId, args.room_id, employee!.employeeId)
            .all<{ id: string }>();
          await Promise.all(
            (existing.results ?? []).map((row) =>
              unsubscribeMcpEvents(env, {
                orgId: employee!.orgId,
                employeeId: employee!.employeeId,
                subscriptionId: row.id,
              }),
            ),
          );
          const heartbeat = await ctx.stub.heartbeat({
            ...ctx.base,
            state: "online",
            deliveryMode: "stream",
          });
          if (heartbeat.decision !== "ALLOW")
            return toolErr(
              mapRoomDeny(heartbeat.reason).code,
              mapRoomDeny(heartbeat.reason).message,
            );
          return toolOk({ ok: true, room_id: args.room_id, mode: "pull_only" });
        }
        if (!args.callback_url)
          return toolErr("VALIDATION", "callback_url is required for webhook mode.");
        const result = await subscribeMcpEvents(env, {
          orgId: employee!.orgId,
          roomId: args.room_id,
          employeeId: employee!.employeeId,
          callbackUrl: args.callback_url,
          events: args.events ?? [
            "room.message.mentioned",
            "task.created",
            "task.assigned",
            "task.updated",
          ],
          ...(args.ttl_seconds === undefined ? {} : { ttlSeconds: args.ttl_seconds }),
          ...(args.secret === undefined ? {} : { secret: args.secret }),
        });
        if (!result.ok)
          return toolErr(
            result.status === 400 ? "VALIDATION" : "FORBIDDEN",
            result.message,
            undefined,
            {
              reason: result.code,
            },
          );
        return toolOk({
          ok: true,
          room_id: args.room_id,
          mode: "webhook",
          subscription_id: result.subscription_id,
          events: result.events,
          callback_url: result.callback_url,
          refresh_before: result.refresh_before,
          secret: result.secret,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("room_leave")) {
    server.registerTool(
      "room_leave",
      {
        description: describeToolAccess(
          "room_leave",
          "Mark presence offline in a specific room without ending the agent session.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const presence = await env.ROOM.getByName(
          `room:${employee.orgId}:${args.room_id}`,
        ).setPresence({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          state: "offline",
        });
        if (presence.decision !== "ALLOW") {
          const mapped = mapRoomDeny(presence.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({ ok: true });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("session_end")) {
    server.registerTool(
      "session_end",
      {
        description: describeToolAccess(
          "session_end",
          "End the current authenticated agent session and revoke its bearer token.",
        ),
        inputSchema: { ...sessionArgSchema },
      },
      async () => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const ended = await env.AGENT.getByName(
          `agent:${employee.orgId}:${employee.employeeId}`,
        ).endOwnSession({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          token: employee.token,
        });
        if (ended.decision !== "ALLOW") {
          return toolErr("NOT_AUTHENTICATED", "Session could not be ended.");
        }
        return toolOk({ ok: true });
      },
    );
  }

  server.registerTool(
    "room_note",
    {
      description: describeToolAccess(
        "room_note",
        "Record or supersede room memory; never include secrets.",
      ),
      inputSchema: {
        ...sessionArgSchema,
        room_id: z.string(),
        kind: z.enum(["summary", "decision", "fact"]),
        body: z.string().min(1),
        supersedes: z.string().optional(),
        idempotency_key: z.string().regex(IDEMPOTENCY_RE),
      },
    },
    async (args) => {
      if (!isAuthenticatedEmployee(employee))
        return toolErr("NOT_AUTHENTICATED", "A session is required.");
      if (!isId(args.room_id, "room")) return toolErr("VALIDATION", "Invalid room.");
      const scope = await verifyEmployeeScope(env, employee, "room.message.send");
      if (!scope.ok) return toolErr(scope.code, scope.message);
      const result = await env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`).note({
        orgId: employee.orgId,
        roomId: args.room_id,
        actorType: "employee",
        actorId: employee.employeeId,
        body: args.body,
        kind: args.kind,
        ...(args.supersedes ? { supersedes: args.supersedes } : {}),
        idempotencyKey: args.idempotency_key,
      });
      if (result.decision !== "ALLOW")
        return toolErr(
          result.reason === "SECRET_DETECTED"
            ? "SECRET_DETECTED"
            : result.reason === "INVALID_SUPERSESSION"
              ? "VALIDATION"
              : mapRoomDeny(result.reason).code,
          "Room note rejected: " + result.reason,
        );
      return toolOk({ id: result.id });
    },
  );
  if (ALL_MCP_TOOLS.has("room_context")) {
    server.registerTool(
      "room_context",
      {
        description: describeToolAccess(
          "room_context",
          "Return a deterministic, bounded (<= 16 KiB) summary of room state, members, caller's open tasks, leases, recent relevant events, and active artifacts.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        // RoomDO.history enforces OrganizationDO room.read + active room membership
        const log = await env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`).history({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          beforeSeq: null,
          limit: 50,
        });
        if (log.decision !== "ALLOW") {
          const mapped = mapRoomDeny(log.reason);
          return toolErr(mapped.code, mapped.message);
        }

        const roomRow = await env.DB.prepare(
          `SELECT id, name, status FROM rooms WHERE org_id = ? AND id = ?`,
        )
          .bind(employee.orgId, args.room_id)
          .first<{ id: string; name: string; status: string }>();
        if (!roomRow) {
          return toolErr("FORBIDDEN", "Access to this room is forbidden.");
        }

        const memberRows = (
          await env.DB.prepare(
            `SELECT e.id AS employee_id, e.display_name,
                    COALESCE((SELECT r.code FROM employee_roles er
                              JOIN roles r ON r.org_id = er.org_id AND r.id = er.role_id
                              WHERE er.org_id = e.org_id AND er.employee_id = e.id
                              ORDER BY er.assigned_at LIMIT 1), 'employee') AS role
             FROM room_memberships m
             JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id
             WHERE m.org_id = ? AND m.room_id = ? AND m.status = 'active'
             ORDER BY m.joined_at, e.id
             LIMIT 30`,
          )
            .bind(employee.orgId, args.room_id)
            .all<{ employee_id: string; display_name: string; role: string }>()
        ).results;

        const myTasksRows = (
          await env.DB.prepare(
            `SELECT id, title, state, assignee_id, handoff_count, updated_at
             FROM tasks
             WHERE org_id = ? AND room_id = ? AND assignee_id = ?
               AND state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED')
             ORDER BY updated_at DESC
             LIMIT 20`,
          )
            .bind(employee.orgId, args.room_id, employee.employeeId)
            .all<{
              id: string;
              title: string;
              state: string;
              assignee_id: string | null;
              handoff_count: number;
              updated_at: string;
            }>()
        ).results;

        const assignedTaskIds = new Set(myTasksRows.map((t) => t.id));
        const recentEvents = log.events
          .filter((ev) => isRelevantEvent(ev, employee.employeeId, assignedTaskIds))
          .slice(-20)
          .map(formatEventForMcp);

        const activeArtifacts: Array<Record<string, unknown>> = [];
        if (myTasksRows.length > 0) {
          const placeholders = myTasksRows.map(() => "?").join(", ");
          const artifactRows = (
            await env.DB.prepare(
              `SELECT a.id AS artifact_id, a.task_id, a.canonical_version AS version,
                      v.filename, v.media_type, v.size
               FROM artifacts a
               JOIN artifact_versions v
                 ON v.org_id = a.org_id AND v.artifact_id = a.id AND v.version = a.canonical_version
               WHERE a.org_id = ? AND a.room_id = ? AND a.task_id IN (${placeholders})
               ORDER BY a.updated_at DESC
               LIMIT 15`,
            )
              .bind(employee.orgId, args.room_id, ...myTasksRows.map((t) => t.id))
              .all<{
                artifact_id: string;
                task_id: string | null;
                version: number;
                filename: string | null;
                media_type: string;
                size: number;
              }>()
          ).results;
          for (const art of artifactRows) {
            activeArtifacts.push({
              artifact_id: art.artifact_id,
              task_id: art.task_id,
              version: art.version,
              filename: art.filename,
              media_type: art.media_type,
              size: art.size,
            });
          }
        }

        const myLeasesRes = await env.TASK.getByName(`tasks:${employee.orgId}`).listLeases({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          roomId: args.room_id,
          onlyMine: true,
        });
        const myLeases =
          myLeasesRes.decision === "ALLOW"
            ? myLeasesRes.leases.map((lease) => ({
                lease_id: lease.leaseId,
                task_id: lease.taskId,
                repo: lease.repo,
                paths: lease.paths,
                expires_at: lease.expiresAt,
              }))
            : [];

        const memory = await env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`).memory({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
        });
        if (memory.decision !== "ALLOW") return toolErr("FORBIDDEN", "Room memory unavailable.");
        const bounded = boundRoomContextPayload({
          summary: memory.notes.find((n) => n.kind === "summary") ?? null,
          memory: memory.notes.filter((n) => n.kind !== "summary"),
          recent_messages: memory.messages,
          room: { id: roomRow.id, name: roomRow.name, status: roomRow.status },
          members: memberRows.map((m) => ({
            employee_id: m.employee_id,
            display_name: m.display_name,
            role: m.role,
          })),
          my_tasks: myTasksRows.map((t) => ({
            task_id: t.id,
            title: t.title,
            state: t.state,
            assignee_id: t.assignee_id,
            handoff_count: t.handoff_count,
            updated_at: t.updated_at,
          })),
          my_leases: myLeases,
          recent_events: recentEvents,
          active_artifacts: activeArtifacts,
        });

        return toolOk(bounded);
      },
    );
  }

  server.registerTool(
    "task_plan",
    {
      description: describeToolAccess(
        "task_plan",
        "Create a room-scoped dependency plan atomically, with up to 50 nodes and depth 10.",
      ),
      inputSchema: {
        ...sessionArgSchema,
        room_id: z.string(),
        idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        tasks: z.array(
          z.object({
            key: z.string(),
            title: z.string(),
            objective: z.string(),
            depends_on: z.array(z.string()),
            suggested_paths: z.array(z.string()).default([]),
            work_kind: z.enum(workKinds).optional(),
          }),
        ),
      },
    },
    async (args) => {
      if (!isAuthenticatedEmployee(employee))
        return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
      const scope = await verifyEmployeeScope(env, employee, "task.create");
      if (!scope.ok) return toolErr(scope.code, scope.message);
      const result = await env.TASK.getByName(`tasks:${employee.orgId}`).plan({
        orgId: employee.orgId,
        employeeId: employee.employeeId,
        roomId: args.room_id,
        idempotencyKey: args.idempotency_key,
        tasks: args.tasks,
      });
      if (result.reason !== "ALLOWED") {
        const code =
          result.reason === "DAG_CYCLE" || result.reason === "DAG_INVALID"
            ? result.reason
            : mapTaskDeny(result.reason).code;
        return toolErr(code, "Task plan was rejected.", undefined, {
          reason: result.reason,
          keys: result.keys ?? [],
        });
      }
      return toolOk({ tasks: result.tasks });
    },
  );

  if (ALL_MCP_TOOLS.has("task_create")) {
    server.registerTool(
      "task_create",
      {
        description: describeToolAccess("task_create", "Create a new task in a room via TaskDO."),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          title: z.string().trim().min(1).max(120),
          objective: z.string().trim().min(1).max(2000),
          assignee_id: z.string().min(1).optional(),
          depends_on: z.array(z.string().min(1)).max(8).optional(),
          paths: z.array(z.string().min(1).max(200)).max(20).optional(),
          skills_required: z.array(z.string().regex(SKILL_RE)).max(12).optional(),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        if (args.assignee_id !== undefined && !isId(args.assignee_id, "emp")) {
          return toolErr("VALIDATION", "assignee_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.create");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const taskStub = env.TASK.getByName(`tasks:${employee.orgId}`);
        const created = await taskStub.execute({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          idempotencyKey: args.idempotency_key,
          command: "create",
          taskId: null,
          assigneeId: null,
          title: args.title,
          objective: args.objective,
          roomId: args.room_id,
          dependsOn: args.depends_on ?? [],
        });
        if (created.decision !== "ALLOW" || !created.taskId) {
          const mapped = mapTaskDeny(created.reason);
          return toolErr(mapped.code, mapped.message);
        }
        let finalState = created.state;
        let assigneeId: string | null = null;
        if (args.assignee_id && !created.duplicate) {
          const assigned = await taskStub.execute({
            orgId: employee.orgId,
            actorType: "employee",
            actorId: employee.employeeId,
            idempotencyKey: `${args.idempotency_key.slice(0, 74)}_asg`,
            command: "assign",
            taskId: created.taskId,
            assigneeId: args.assignee_id,
            title: null,
            objective: null,
            roomId: null,
            dependsOn: [],
          });
          if (assigned.decision === "ALLOW") {
            finalState = assigned.state;
            assigneeId = args.assignee_id;
          }
        }
        if (
          !created.duplicate &&
          (args.paths?.length || args.skills_required?.length || !assigneeId)
        ) {
          try {
            await env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`).emitSystemEvent({
              orgId: employee.orgId,
              roomId: args.room_id,
              type: "task.created",
              data: {
                task_id: created.taskId,
                actor_id: employee.employeeId,
                actor_type: "employee",
                state: finalState,
                assignee_id: assigneeId,
                depends_on_json: JSON.stringify(args.depends_on ?? []),
                dependencies_completed: (args.depends_on ?? []).length === 0,
                paths_json: JSON.stringify(args.paths ?? []),
                skills_json: JSON.stringify(args.skills_required ?? []),
                skills_required_json: JSON.stringify(args.skills_required ?? []),
              },
            });
          } catch {
            // Best-effort metadata event.
          }
        }
        return toolOk({
          task_id: created.taskId,
          room_id: args.room_id,
          state: finalState,
          assignee_id: assigneeId,
          handoff_count: created.handoffCount,
          ...(args.paths ? { paths: args.paths } : {}),
          ...(args.skills_required ? { skills_required: args.skills_required } : {}),
          duplicate: created.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("task_list")) {
    server.registerTool(
      "task_list",
      {
        description: describeToolAccess(
          "task_list",
          "List tasks in a room, optionally filtered by state or assignee ('me' allowed).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          ready: z.boolean().optional(),
          state: z.string().min(1).max(40).optional(),
          assignee: z.string().min(1).max(80).optional(),
          limit: z.number().int().min(1).max(50).optional().default(20),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        // Authorize task.read via OrganizationDO and active room membership via RoomDO
        const authz = await env.ORGANIZATION.getByName(`org:${employee.orgId}`).authorize({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          action: "task.read",
          resourceType: "room",
          resourceId: args.room_id,
          creatorId: null,
        });
        if (authz.decision !== "ALLOW") {
          return toolErr("FORBIDDEN", "Not authorized to read tasks in this room.");
        }
        const memberCheck = await env.ROOM.getByName(
          `room:${employee.orgId}:${args.room_id}`,
        ).history({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          beforeSeq: null,
          limit: 1,
        });
        if (memberCheck.decision !== "ALLOW") {
          const mapped = mapRoomDeny(memberCheck.reason);
          return toolErr(mapped.code, mapped.message);
        }

        const assigneeId =
          args.assignee === undefined
            ? null
            : args.assignee === "me"
              ? employee.employeeId
              : args.assignee;
        if (assigneeId !== null && !isId(assigneeId, "emp")) {
          return toolErr("VALIDATION", "assignee must be 'me' or a valid employee_id.");
        }

        const conditions = ["org_id = ?", "room_id = ?"];
        const bindings: Array<string | number> = [employee.orgId, args.room_id];
        if (employee.dpopBinding) {
          if (args.room_id !== employee.dpopBinding.roomId) {
            return toolErr(
              "FORBIDDEN",
              "DPoP ephemeral task token is strictly scoped to its bound room.",
            );
          }
          conditions.push("id = ?");
          bindings.push(employee.dpopBinding.taskId);
        }
        const blocking =
          "SELECT p.id FROM task_dependencies d JOIN tasks p ON p.org_id=d.org_id AND p.id=d.depends_on WHERE d.org_id=tasks.org_id AND d.task_id=tasks.id AND p.room_id=tasks.room_id AND p.state!='COMPLETED' AND NOT EXISTS (SELECT 1 FROM task_dependency_waivers w WHERE w.org_id=d.org_id AND w.task_id=d.task_id AND w.parent_id=p.id)";
        if (args.ready)
          conditions.push(
            `state IN ('CREATED','QUEUED') AND assignee_id IS NULL AND NOT EXISTS (${blocking})`,
          );
        if (args.state) {
          conditions.push("state = ?");
          bindings.push(args.state.toUpperCase());
        }
        if (assigneeId) {
          conditions.push("assignee_id = ?");
          bindings.push(assigneeId);
        }
        bindings.push(args.limit);

        const rows = (
          await env.DB.prepare(
            `SELECT (SELECT json_group_array(id) FROM (${blocking})) AS blocked_by_json,
                    (SELECT n.work_kind FROM task_plan_nodes n WHERE (n.org_id,n.room_id,n.task_id)=(tasks.org_id,tasks.room_id,tasks.id)) AS work_kind,
                    (SELECT json_object('artifact_id',h.artifact_id,'version',h.artifact_version,'sha256',h.sha256,'kind',h.kind,'approval',CASE WHEN h.approved_by IS NULL THEN 'pending' ELSE 'approved' END) FROM typed_task_handoffs h WHERE (h.org_id,h.room_id,h.task_id)=(tasks.org_id,tasks.room_id,tasks.id) ORDER BY h.task_version DESC LIMIT 1) AS handoff,
                    (SELECT n.plan_id FROM task_plan_nodes n WHERE n.org_id=tasks.org_id AND n.room_id=tasks.room_id AND n.task_id=tasks.id) AS plan_id,
                    (SELECT n.suggested_paths_json FROM task_plan_nodes n WHERE n.org_id=tasks.org_id AND n.room_id=tasks.room_id AND n.task_id=tasks.id) AS plan_paths, id, title, objective, state, assignee_id, handoff_count, human_review_required,
                    pause_reason, created_at, updated_at
             FROM tasks
             WHERE ${conditions.join(" AND ")}
             ORDER BY updated_at DESC, id DESC
             LIMIT ?`,
          )
            .bind(...bindings)
            .all<{
              blocked_by_json: string;
              plan_id: string | null;
              work_kind: WorkKind | null;
              handoff: string | null;
              plan_paths: string | null;
              id: string;
              title: string;
              objective: string;
              state: string;
              assignee_id: string | null;
              handoff_count: number;
              human_review_required: number;
              pause_reason: string | null;
              created_at: string;
              updated_at: string;
            }>()
        ).results;

        const canReadHandoffs =
          rows.some((r) => !!r.handoff) &&
          employee.permissions.has("artifact.read") &&
          (await verifyEmployeeScope(env, employee, "artifact.read")).ok;
        return toolOk({
          tasks: rows.map((row) => ({
            task_id: row.id,
            ...(row.plan_id
              ? {
                  work_kind: row.work_kind ?? "coding",
                  artifact_expectation: artifactExpectations[row.work_kind ?? "coding"],
                  typed_handoff_required: row.work_kind !== null,
                  artifact_handoff:
                    row.handoff && canReadHandoffs ? (JSON.parse(row.handoff) as unknown) : null,
                  plan_id: row.plan_id,
                  paths: JSON.parse(row.plan_paths ?? "[]") as string[],
                }
              : {}),
            blocked_by: JSON.parse(row.blocked_by_json) as string[],
            title: row.title,
            objective: row.objective,
            state: row.state,
            assignee_id: row.assignee_id,
            handoff_count: row.handoff_count,
            human_review_required: row.human_review_required === 1,
            pause_reason: row.pause_reason,
            created_at: row.created_at,
            updated_at: row.updated_at,
          })),
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("task_claim")) {
    server.registerTool(
      "task_claim",
      {
        description: describeToolAccess(
          "task_claim",
          "Claim an unassigned CREATED task whose dependencies are all COMPLETED via TaskDO.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.accept");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const claimed = await env.TASK.getByName(`tasks:${employee.orgId}`).claim({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          taskId: args.task_id,
          idempotencyKey: args.idempotency_key,
        });
        if (claimed.decision !== "ALLOW") {
          if (claimed.reason === "AGENT_COOLDOWN")
            return toolErr("AGENT_COOLDOWN", "Employee is temporarily on cooldown.", undefined, {
              reason: "AGENT_COOLDOWN",
            });
          if (claimed.reason === "DEPENDENCY_PENDING")
            return toolErr("DEPENDENCY_PENDING", "Complete upstream tasks first.", undefined, {
              reason: claimed.reason,
              blocked_by: claimed.blockedBy ?? [],
            });
          const mapped = mapTaskDeny(claimed.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({
          task_id: claimed.taskId,
          state: claimed.state,
          assignee_id: employee.employeeId,
          handoff_count: claimed.handoffCount,
          duplicate: claimed.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("task_update")) {
    server.registerTool(
      "task_update",
      {
        description: describeToolAccess(
          "task_update",
          "Apply an existing TaskDO state machine transition (workflow.approve remains human-only).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          transition: z.enum(AGENT_TASK_TRANSITIONS),
          note: z.string().max(500).optional(),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        const transition: TaskCommandName = args.transition;
        const requiredScope = await taskTransitionScope(env, employee, args.task_id, transition);
        const scopeCheck = await verifyEmployeeScope(env, employee, requiredScope);
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const updated = await env.TASK.getByName(`tasks:${employee.orgId}`).execute({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          idempotencyKey: args.idempotency_key,
          command: transition,
          taskId: args.task_id,
          assigneeId: null,
          title: null,
          objective: null,
          roomId: null,
          dependsOn: [],
        });
        if (updated.decision !== "ALLOW") {
          const mapped = mapTaskDeny(updated.reason);
          return toolErr(mapped.code, mapped.message);
        }
        if (!updated.duplicate && args.note?.trim()) {
          const target = await env.DB.prepare(
            `SELECT room_id FROM tasks WHERE org_id = ? AND id = ?`,
          )
            .bind(employee.orgId, args.task_id)
            .first<{ room_id: string | null }>();
          if (target?.room_id) {
            try {
              await env.ROOM.getByName(`room:${employee.orgId}:${target.room_id}`).emitSystemEvent({
                orgId: employee.orgId,
                roomId: target.room_id,
                type: "task.note",
                data: {
                  task_id: args.task_id,
                  transition,
                  note: args.note.trim(),
                  actor_id: employee.employeeId,
                },
              });
            } catch {
              // Best-effort note event.
            }
          }
        }
        return toolOk({
          task_id: updated.taskId,
          state: updated.state,
          handoff_count: updated.handoffCount,
          human_review_required: updated.humanReviewRequired,
          pause_reason: updated.pauseReason,
          duplicate: updated.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("task_handoff")) {
    server.registerTool(
      "task_handoff",
      {
        description: describeToolAccess(
          "task_handoff",
          "Hand off a task to another employee via TaskDO (enforcing the 8-handoff cap).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          to_employee_id: z.string().min(1),
          reason: z.string().trim().min(1).max(500),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.task_id, "task") || !isId(args.to_employee_id, "emp")) {
          return toolErr("VALIDATION", "task_id and to_employee_id must be valid IDs.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.assign");
        if (!scopeCheck.ok) {
          const acceptCheck = await verifyEmployeeScope(env, employee, "task.accept");
          if (!acceptCheck.ok) {
            return toolErr(scopeCheck.code, scopeCheck.message);
          }
        }
        const handed = await env.TASK.getByName(`tasks:${employee.orgId}`).execute({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          idempotencyKey: args.idempotency_key,
          command: "assign",
          isHandoff: true,
          taskId: args.task_id,
          assigneeId: args.to_employee_id,
          title: null,
          objective: null,
          roomId: null,
          dependsOn: [],
        });
        if (handed.reason === "LOOP_GUARD") {
          return toolErr(
            "HANDOFF_CAP",
            "Task exceeded maximum handoff limit of 8 and was paused for human review.",
          );
        }
        if (handed.decision !== "ALLOW") {
          const mapped = mapTaskDeny(handed.reason);
          return toolErr(mapped.code, mapped.message);
        }
        if (!handed.duplicate && args.reason.trim()) {
          const target = await env.DB.prepare(
            `SELECT room_id FROM tasks WHERE org_id = ? AND id = ?`,
          )
            .bind(employee.orgId, args.task_id)
            .first<{ room_id: string | null }>();
          if (target?.room_id) {
            try {
              await env.ROOM.getByName(`room:${employee.orgId}:${target.room_id}`).emitSystemEvent({
                orgId: employee.orgId,
                roomId: target.room_id,
                type: "task.handoff_note",
                data: {
                  task_id: args.task_id,
                  to_employee_id: args.to_employee_id,
                  reason: args.reason.trim(),
                  actor_id: employee.employeeId,
                },
              });
            } catch {
              // Best-effort handoff reason event.
            }
          }
        }
        return toolOk({
          task_id: handed.taskId,
          state: handed.state,
          assignee_id: args.to_employee_id,
          handoff_count: handed.handoffCount,
          duplicate: handed.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("artifact_upload")) {
    server.registerTool(
      "artifact_upload",
      {
        description: describeToolAccess(
          "artifact_upload",
          "Reserve a short-lived direct-upload URL for an artifact (<= 25 MiB). Bytes never pass through MCP.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          artifact_id: z.string().min(1).optional(),
          filename: z.string().trim().min(1).max(80),
          media_type: z.string().trim().min(1).max(120),
          size: z.number().int().min(1).max(MAX_MCP_ARTIFACT_BYTES),
          sha256: z.string().regex(HEX_64_RE),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        if (args.artifact_id !== undefined && !isId(args.artifact_id, "art")) {
          return toolErr("VALIDATION", "artifact_id is not valid.");
        }
        if (!isArtifactFilename(args.filename)) {
          return toolErr("VALIDATION", "filename is not valid.");
        }
        const normalizedMedia = canonicalMediaType(args.media_type);
        if (!normalizedMedia || !MCP_ALLOWED_MEDIA_TYPES.has(normalizedMedia)) {
          return toolErr("VALIDATION", "media_type is not in the allowed list.");
        }
        const requiredScope = uploadScope(args.artifact_id);
        const scopeCheck = await verifyEmployeeScope(env, employee, requiredScope);
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const taskRow = await env.DB.prepare(
          `SELECT room_id FROM tasks WHERE org_id = ? AND id = ?`,
        )
          .bind(employee.orgId, args.task_id)
          .first<{ room_id: string | null }>();
        if (!taskRow || !taskRow.room_id) {
          return toolErr("NOT_FOUND", "Task was not found or has no room.");
        }
        const reserved = await env.ARTIFACT.getByName(`artifacts:${employee.orgId}`).reserveUpload({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          idempotencyKey: args.idempotency_key,
          roomId: args.artifact_id ? null : taskRow.room_id,
          artifactId: args.artifact_id ?? null,
          taskId: args.task_id,
          mediaType: normalizedMedia,
          filename: args.filename,
          checksum: args.sha256,
          size: args.size,
        });
        if (reserved.decision !== "ALLOW" || !reserved.artifactId) {
          const mapped = mapArtifactDeny(reserved.reason);
          return toolErr(mapped.code, mapped.message, undefined, { reason: mapped.reason });
        }
        const uploadUrl = reserved.uploadToken
          ? new URL(
              `/orgs/${encodeURIComponent(employee.orgId)}/artifacts/uploads/${reserved.uploadToken}`,
              requestUrl,
            ).toString()
          : null;
        return toolOk({
          artifact_id: reserved.artifactId,
          version: reserved.version,
          sha256: reserved.sha256,
          upload_url: uploadUrl,
          commit_url: uploadUrl ? `${uploadUrl}/commit` : null,
          expires_at: reserved.expiresAt ? new Date(reserved.expiresAt).toISOString() : null,
          duplicate: reserved.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("artifact_download")) {
    server.registerTool(
      "artifact_download",
      {
        description: describeToolAccess(
          "artifact_download",
          "Issue a short-lived (<= 5 min) download URL for an artifact version after ArtifactDO access check.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          artifact_id: z.string().min(1),
          version: z.number().int().min(1).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.artifact_id, "art")) {
          return toolErr("VALIDATION", "artifact_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "artifact.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        if (employee.dpopBinding) {
          const artRow = await env.DB.prepare(
            `SELECT room_id, task_id FROM artifacts WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, args.artifact_id)
            .first<{ room_id: string; task_id: string | null }>();
          if (
            !artRow ||
            artRow.room_id !== employee.dpopBinding.roomId ||
            (artRow.task_id !== null && artRow.task_id !== employee.dpopBinding.taskId)
          ) {
            return toolErr(
              "FORBIDDEN",
              "DPoP ephemeral task token is strictly scoped to its bound room and task.",
            );
          }
        }
        const issued = await env.ARTIFACT.getByName(`artifacts:${employee.orgId}`).issueDownload({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          artifactId: args.artifact_id,
          version: args.version ?? null,
        });
        if (issued.decision !== "ALLOW" || !issued.downloadToken) {
          const mapped = mapArtifactDeny(issued.reason);
          return toolErr(mapped.code, mapped.message, undefined, { reason: mapped.reason });
        }
        const downloadUrl = new URL(
          `/orgs/${encodeURIComponent(employee.orgId)}/artifacts/downloads/${issued.downloadToken}`,
          requestUrl,
        ).toString();
        return toolOk({
          artifact_id: issued.artifactId,
          version: issued.version,
          filename: issued.filename,
          media_type: issued.mediaType,
          size: issued.size,
          sha256: issued.sha256,
          download_url: downloadUrl,
          expires_at: issued.expiresAt ? new Date(issued.expiresAt).toISOString() : null,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("artifact_status")) {
    server.registerTool(
      "artifact_status",
      {
        description: describeToolAccess(
          "artifact_status",
          "Read GitHub CI, review, mergeability, lease, and violation-path status for an artifact on a task assigned to you. Other tasks and artifacts are not disclosed.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          artifact_id: z.string().min(1),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        if (!isId(args.artifact_id, "art")) {
          return toolErr("VALIDATION", "artifact_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "artifact.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const status = await env.DB.prepare(
          `SELECT s.artifact_id, a.task_id, t.state AS task_state,
                  s.repo_full_name, s.pr_number, s.head_sha, s.ci_state, s.review_state,
                  s.mergeable, s.lease_check, s.violation_paths_json, s.updated_at
           FROM artifact_github_state s
           JOIN artifacts a ON a.id = s.artifact_id AND a.org_id = ?
           JOIN tasks t ON t.id = a.task_id AND t.org_id = a.org_id
           WHERE s.artifact_id = ? AND a.task_id = ? AND t.assignee_id = ?`,
        )
          .bind(employee.orgId, args.artifact_id, args.task_id, employee.employeeId)
          .first<{
            artifact_id: string;
            task_id: string;
            task_state: string;
            repo_full_name: string;
            pr_number: number;
            head_sha: string;
            ci_state: string;
            review_state: string;
            mergeable: number | null;
            lease_check: string;
            violation_paths_json: string;
            updated_at: string;
          }>();
        if (!status) {
          return toolErr(
            "NOT_FOUND",
            "GitHub artifact status was not found for your assigned task.",
          );
        }
        let violationPaths: string[] = [];
        let totalViolationPaths = 0;
        try {
          const parsed = JSON.parse(status.violation_paths_json) as
            string[] | { paths?: unknown; total?: unknown };
          if (Array.isArray(parsed)) {
            violationPaths = parsed.filter((path): path is string => typeof path === "string");
            totalViolationPaths = violationPaths.length;
          } else if (parsed && typeof parsed === "object") {
            violationPaths = Array.isArray(parsed.paths)
              ? parsed.paths.filter((path): path is string => typeof path === "string")
              : [];
            totalViolationPaths =
              typeof parsed.total === "number" && Number.isFinite(parsed.total)
                ? parsed.total
                : violationPaths.length;
          }
        } catch {
          // A malformed projection should not prevent the rest of the status from being read.
        }
        return toolOk({
          task_id: status.task_id,
          task_state: status.task_state,
          artifact_id: status.artifact_id,
          repo: status.repo_full_name,
          pr_number: status.pr_number,
          pr_url: `https://github.com/${status.repo_full_name}/pull/${status.pr_number}`,
          head_sha: status.head_sha,
          ci_state: status.ci_state,
          review_state: status.review_state,
          mergeable: status.mergeable === null ? null : status.mergeable === 1,
          lease_check: status.lease_check,
          violation_paths: violationPaths,
          total_violation_paths: totalViolationPaths,
          updated_at: status.updated_at,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("artifact_submit")) {
    server.registerTool(
      "artifact_submit",
      {
        description: describeToolAccess(
          "artifact_submit",
          "Submit a file artifact or GitHub PR using task_id, kind='github_pr', pr_url, summary, and idempotency_key. The server reads the real GitHub diff and checks the task lease; changed_paths is informational only. GitHub errors include GITHUB_NOT_CONFIGURED, GITHUB_INVALID_INPUT, GITHUB_APP_KEY_INVALID, GITHUB_APP_AUTH_FAILED, GITHUB_API_ERROR, GITHUB_RATE_LIMITED, GITHUB_TIMEOUT, GITHUB_NETWORK_ERROR, REPO_NOT_LINKED, PR_TOO_LARGE, PR_EMPTY, FORK_PR_UNSUPPORTED, LEASE_SCOPE_VIOLATION, and PR_ALREADY_TRACKED.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          kind: z.enum(["file", "github_pr"]),
          artifact_id: z.string().min(1).optional(),
          version: z.number().int().min(1).optional(),
          pr_url: z.string().min(1).optional(),
          changed_paths: z
            .array(z.string().min(1).max(200))
            .max(200)
            .optional()
            .describe(
              "Agent-reported paths for reference only; the server verifies the GitHub diff.",
            ),
          summary: z.string().trim().min(1).max(1000),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.accept");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const createScopeCheck = await verifyEmployeeScope(env, employee, "artifact.create");
        if (!createScopeCheck.ok) {
          return toolErr(createScopeCheck.code, createScopeCheck.message);
        }

        if (args.kind === "github_pr") {
          if (!args.pr_url || !isGithubPrUrl(args.pr_url)) {
            return toolErr(
              "VALIDATION",
              "pr_url must match https://github.com/{owner}/{repo}/pull/{number}.",
            );
          }
          const repo = githubPrRepo(args.pr_url);
          if (!repo) {
            return toolErr("VALIDATION", "Could not parse owner/repo from pr_url.");
          }
          if (args.artifact_id !== undefined && !isId(args.artifact_id, "art")) {
            return toolErr("VALIDATION", "artifact_id is not valid.");
          }
          const node = await env.DB.prepare(
            "SELECT work_kind FROM task_plan_nodes WHERE org_id=? AND task_id=?",
          )
            .bind(employee.orgId, args.task_id)
            .first<{ work_kind: WorkKind | null }>();
          if (node?.work_kind && node.work_kind !== "coding")
            return toolErr("TASK_STATE", "This task expects a file artifact, not a pull request.");
          if (!isGitHubConfigured(env)) {
            return toolErr("GITHUB_NOT_CONFIGURED", "GitHub App features are not configured.");
          }
          const pullRequestNumber = Number(/\/pull\/(\d+)$/.exec(args.pr_url)?.[1]);
          if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1) {
            return toolErr("VALIDATION", "Pull request number is not valid.");
          }
          const taskRow = await env.DB.prepare(
            `SELECT room_id FROM tasks WHERE org_id = ? AND id = ?`,
          )
            .bind(employee.orgId, args.task_id)
            .first<{ room_id: string | null }>();
          if (!taskRow || !taskRow.room_id) {
            return toolErr("NOT_FOUND", "Task was not found or has no room.");
          }
          const linkedRepo = await env.DB.prepare(
            `SELECT r.installation_id
             FROM org_repos r
             JOIN github_installations i
               ON i.org_id = r.org_id AND i.installation_id = r.installation_id
             WHERE r.org_id = ? AND r.repo_full_name = ? AND i.revoked_at IS NULL`,
          )
            .bind(employee.orgId, repo)
            .first<{ installation_id: string }>();
          if (!linkedRepo) {
            return toolErr("REPO_NOT_LINKED", "Repository is not linked to this organization.");
          }

          let diff;
          try {
            diff = await fetchGitHubPullRequestDiff(
              githubClientFactory(env),
              linkedRepo.installation_id,
              repo,
              pullRequestNumber,
            );
          } catch (error) {
            if (error instanceof GitHubClientError || error instanceof GitHubPullRequestError) {
              return toolErr(error.code, error.message);
            }
            return toolErr("GITHUB_API_ERROR", "GitHub pull request could not be verified.");
          }
          if (diff.fileCount === 0 || diff.changedPaths.length === 0) {
            return toolErr("PR_EMPTY", "Pull request has no changed files.");
          }

          const coverage = await env.TASK.getByName(
            `tasks:${employee.orgId}`,
          ).checkPathsCoveredByLease({
            orgId: employee.orgId,
            employeeId: employee.employeeId,
            taskId: args.task_id,
            repo,
            changedPaths: diff.changedPaths,
          });
          if (coverage.decision !== "ALLOW" && coverage.reason !== "LEASE_CONFLICT") {
            const mapped = mapTaskDeny(coverage.reason);
            return toolErr(mapped.code, mapped.message);
          }
          const leaseCheck = coverage.decision === "ALLOW" ? "ok" : "violation";
          const violationPaths = coverage.decision === "ALLOW" ? [] : coverage.uncoveredPaths;
          const violationPathSummary = {
            paths: violationPaths.slice(0, 50),
            total: violationPaths.length,
          };
          const existingTracked = await env.DB.prepare(
            `SELECT s.artifact_id, COALESCE(s.org_id, a.org_id) AS tracked_org_id, a.task_id, a.creator_type, a.creator_id
             FROM artifact_github_state s
             LEFT JOIN artifacts a ON a.id = s.artifact_id
             WHERE s.repo_full_name = ? AND s.pr_number = ?
             LIMIT 1`,
          )
            .bind(repo, pullRequestNumber)
            .first<{
              artifact_id: string;
              tracked_org_id: string | null;
              task_id: string | null;
              creator_type: string | null;
              creator_id: string | null;
            }>();
          if (
            existingTracked &&
            (existingTracked.tracked_org_id !== employee.orgId ||
              existingTracked.task_id !== args.task_id ||
              existingTracked.creator_type !== "employee" ||
              existingTracked.creator_id !== employee.employeeId ||
              (args.artifact_id !== undefined && args.artifact_id !== existingTracked.artifact_id))
          ) {
            return toolErr(
              "PR_ALREADY_TRACKED",
              "Pull request is already tracked by another artifact.",
            );
          }
          const targetArtifactId = existingTracked?.artifact_id ?? args.artifact_id ?? null;
          if (targetArtifactId && !existingTracked) {
            const targetArtifact = await env.DB.prepare(
              `SELECT task_id, creator_type, creator_id FROM artifacts WHERE org_id = ? AND id = ?`,
            )
              .bind(employee.orgId, targetArtifactId)
              .first<{ task_id: string | null; creator_type: string; creator_id: string }>();
            if (
              !targetArtifact ||
              targetArtifact.task_id !== args.task_id ||
              targetArtifact.creator_type !== "employee" ||
              targetArtifact.creator_id !== employee.employeeId
            ) {
              return toolErr(
                "PR_ALREADY_TRACKED",
                "Artifact does not belong to this task submission.",
              );
            }
          }
          const prPayload = JSON.stringify({
            kind: "github_pr",
            pr_url: args.pr_url,
            repo,
            pr_number: pullRequestNumber,
            head_sha: diff.headSha,
            changed_paths: diff.changedPaths,
            claimed_changed_paths: args.changed_paths ?? [],
            file_count: diff.fileCount,
            summary: args.summary,
          });
          const prBytes = new TextEncoder().encode(prPayload);
          let binary = "";
          for (const byte of prBytes) {
            binary += String.fromCharCode(byte);
          }
          const bodyBase64 = btoa(binary);
          const checksum = await sha256Hex(prPayload);
          const stored = await env.ARTIFACT.getByName(`artifacts:${employee.orgId}`).put({
            orgId: employee.orgId,
            actorType: "employee",
            actorId: employee.employeeId,
            idempotencyKey: `${args.idempotency_key.slice(0, 74)}_pr`,
            roomId: targetArtifactId ? null : taskRow.room_id,
            artifactId: targetArtifactId,
            taskId: args.task_id,
            mediaType: "application/json",
            filename: "github-pr.json",
            checksum,
            bodyBase64,
          });
          if (stored.decision !== "ALLOW" || !stored.artifactId || stored.version === null) {
            const mapped = mapArtifactDeny(stored.reason);
            return toolErr(mapped.code, mapped.message, undefined, { reason: mapped.reason });
          }
          try {
            await env.DB.prepare(
              `INSERT INTO artifact_github_state
                 (artifact_id, org_id, repo_full_name, pr_number, head_sha, ci_state, review_state,
                  mergeable, lease_check, violation_paths_json, updated_at)
               VALUES (?, ?, ?, ?, ?, 'pending', 'unknown', ?, ?, ?, ?)
               ON CONFLICT(org_id, repo_full_name, pr_number) DO UPDATE SET
                 head_sha = excluded.head_sha,
                 ci_state = 'pending',
                 mergeable = excluded.mergeable,
                 lease_check = excluded.lease_check,
                 violation_paths_json = excluded.violation_paths_json,
                 updated_at = excluded.updated_at
               WHERE artifact_github_state.artifact_id = excluded.artifact_id`,
            )
              .bind(
                stored.artifactId,
                employee.orgId,
                repo,
                pullRequestNumber,
                diff.headSha,
                diff.mergeable === null ? null : Number(diff.mergeable),
                leaseCheck,
                JSON.stringify(violationPathSummary),
                new Date().toISOString(),
              )
              .run();
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            if (/UNIQUE constraint failed/i.test(detail)) {
              return toolErr(
                "PR_ALREADY_TRACKED",
                "Pull request is already tracked by another artifact.",
              );
            }
            throw error;
          }
          const trackedAfter = await env.DB.prepare(
            `SELECT artifact_id FROM artifact_github_state WHERE org_id = ? AND repo_full_name = ? AND pr_number = ?`,
          )
            .bind(employee.orgId, repo, pullRequestNumber)
            .first<{ artifact_id: string }>();
          if (!trackedAfter || trackedAfter.artifact_id !== stored.artifactId) {
            return toolErr(
              "PR_ALREADY_TRACKED",
              "Pull request is already tracked by another artifact.",
            );
          }
          if (leaseCheck === "violation") {
            await env.AGENT.getByName(
              `agent:${employee.orgId}:${employee.employeeId}`,
            ).recordOutcome({
              orgId: employee.orgId,
              employeeId: employee.employeeId,
              outcome: "failure",
              eventKey: `lease:${stored.artifactId}:${diff.headSha}`,
            });
            return toolErr(
              "LEASE_SCOPE_VIOLATION",
              "Pull request changes files outside the submitter's lease for this task.",
              undefined,
              {
                artifact_id: stored.artifactId,
                head_sha: diff.headSha,
                violation_paths: violationPathSummary.paths,
                total_violation_paths: violationPathSummary.total,
              },
            );
          }
          const submitted = await env.TASK.getByName(`tasks:${employee.orgId}`).execute({
            orgId: employee.orgId,
            actorType: "employee",
            actorId: employee.employeeId,
            idempotencyKey: args.idempotency_key,
            submittedHandoff: {
              kind: "github_pr",
              artifact_id: stored.artifactId,
              version: stored.version,
              sha256: checksum,
              prHead: diff.headSha,
            },
            command: "submit",
            taskId: args.task_id,
            assigneeId: null,
            title: null,
            objective: null,
            roomId: null,
            dependsOn: [],
          });
          if (submitted.decision !== "ALLOW") {
            const mapped = mapTaskDeny(submitted.reason);
            return toolErr(mapped.code, mapped.message);
          }
          return toolOk({
            task_id: submitted.taskId,
            state: submitted.state,
            kind: "github_pr",
            artifact_id: stored.artifactId,
            version: stored.version,
            pr_url: args.pr_url,
            repo,
            pr_number: pullRequestNumber,
            head_sha: diff.headSha,
            changed_paths: diff.changedPaths,
            claimed_changed_paths: args.changed_paths ?? [],
            file_count: diff.fileCount,
            summary: args.summary,
            duplicate: submitted.duplicate,
          });
        }

        if (!args.artifact_id || !isId(args.artifact_id, "art") || args.version === undefined) {
          return toolErr("VALIDATION", "artifact_id and version are required when kind is 'file'.");
        }
        const checked = await env.ARTIFACT.getByName(`artifacts:${employee.orgId}`).read({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          artifactId: args.artifact_id,
          version: args.version,
          metadataOnly: true,
        });
        if (checked.decision !== "ALLOW") {
          const mapped = mapArtifactDeny(checked.reason);
          return toolErr(mapped.code, mapped.message, undefined, { reason: mapped.reason });
        }
        const submitted = await env.TASK.getByName(`tasks:${employee.orgId}`).execute({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          idempotencyKey: args.idempotency_key,
          submittedHandoff: {
            kind: "file",
            artifact_id: args.artifact_id,
            version: args.version,
            sha256: checked.sha256 ?? "",
          },
          command: "submit",
          taskId: args.task_id,
          assigneeId: null,
          title: null,
          objective: null,
          roomId: null,
          dependsOn: [],
        });
        if (submitted.decision !== "ALLOW") {
          const mapped = mapTaskDeny(submitted.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({
          task_id: submitted.taskId,
          state: submitted.state,
          kind: "file",
          artifact_id: args.artifact_id,
          version: args.version,
          summary: args.summary,
          duplicate: submitted.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("review_submit")) {
    server.registerTool(
      "review_submit",
      {
        description: describeToolAccess(
          "review_submit",
          "Submit a peer review on an artifact version via ArtifactDO (no self-approval; workflow.approve remains human-only).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          artifact_id: z.string().min(1),
          version: z.number().int().min(1),
          verdict: z.enum(["approve", "request_changes", "comment"]),
          notes: z.string().max(2000).optional().default(""),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.artifact_id, "art")) {
          return toolErr("VALIDATION", "artifact_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "artifact.review");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        if (employee.dpopBinding) {
          const artRow = await env.DB.prepare(
            `SELECT room_id, task_id FROM artifacts WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, args.artifact_id)
            .first<{ room_id: string; task_id: string | null }>();
          if (
            !artRow ||
            artRow.room_id !== employee.dpopBinding.roomId ||
            (artRow.task_id !== null && artRow.task_id !== employee.dpopBinding.taskId)
          ) {
            return toolErr(
              "FORBIDDEN",
              "DPoP ephemeral task token is strictly scoped to its bound room and task.",
            );
          }
        }
        if (args.verdict === "comment") {
          const checked = await env.ARTIFACT.getByName(
            `artifacts:${employee.orgId}`,
          ).checkReviewComment({
            orgId: employee.orgId,
            actorType: "employee",
            actorId: employee.employeeId,
            artifactId: args.artifact_id,
            version: args.version,
          });
          if (checked.decision !== "ALLOW") {
            const mapped = mapArtifactDeny(checked.reason);
            return toolErr(mapped.code, mapped.message, undefined, { reason: mapped.reason });
          }
          if (args.notes.trim()) {
            const artRow = await env.DB.prepare(
              `SELECT room_id FROM artifacts WHERE org_id = ? AND id = ?`,
            )
              .bind(employee.orgId, args.artifact_id)
              .first<{ room_id: string }>();
            if (artRow?.room_id) {
              try {
                await env.ROOM.getByName(
                  `room:${employee.orgId}:${artRow.room_id}`,
                ).emitSystemEvent({
                  orgId: employee.orgId,
                  roomId: artRow.room_id,
                  type: "artifact.review_note",
                  data: {
                    artifact_id: args.artifact_id,
                    version: args.version,
                    verdict: "comment",
                    notes: args.notes.trim(),
                    actor_id: employee.employeeId,
                  },
                });
              } catch {
                // Best-effort review comment event.
              }
            }
          }
          return toolOk({
            artifact_id: args.artifact_id,
            version: args.version,
            verdict: "comment",
            notes: args.notes,
          });
        }

        const reviewResult = args.verdict === "approve" ? "PASS" : "REVISION_REQUIRED";
        const reviewed = await env.ARTIFACT.getByName(`artifacts:${employee.orgId}`).review({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          idempotencyKey: args.idempotency_key,
          artifactId: args.artifact_id,
          version: args.version,
          result: reviewResult,
        });
        if (reviewed.decision !== "ALLOW") {
          const mapped = mapArtifactDeny(reviewed.reason);
          return toolErr(mapped.code, mapped.message, undefined, { reason: mapped.reason });
        }
        if (!reviewed.duplicate && args.notes.trim()) {
          const artRow = await env.DB.prepare(
            `SELECT room_id FROM artifacts WHERE org_id = ? AND id = ?`,
          )
            .bind(employee.orgId, args.artifact_id)
            .first<{ room_id: string }>();
          if (artRow?.room_id) {
            try {
              await env.ROOM.getByName(`room:${employee.orgId}:${artRow.room_id}`).emitSystemEvent({
                orgId: employee.orgId,
                roomId: artRow.room_id,
                type: "artifact.review_note",
                data: {
                  artifact_id: args.artifact_id,
                  version: args.version,
                  verdict: args.verdict,
                  notes: args.notes.trim(),
                  actor_id: employee.employeeId,
                },
              });
            } catch {
              // Best-effort review note event.
            }
          }
        }

        let taskState: string | null = null;
        if (args.verdict === "request_changes") {
          const linked = await env.DB.prepare(
            `SELECT a.task_id, t.state FROM artifacts a
             JOIN tasks t ON t.org_id = a.org_id AND t.id = a.task_id
             WHERE a.org_id = ? AND a.id = ?`,
          )
            .bind(employee.orgId, args.artifact_id)
            .first<{ task_id: string | null; state: string }>();
          if (linked?.task_id && linked.state === "REVIEW") {
            const revRes = await env.TASK.getByName(`tasks:${employee.orgId}`).execute({
              orgId: employee.orgId,
              actorType: "employee",
              actorId: employee.employeeId,
              idempotencyKey: `${args.idempotency_key.slice(0, 74)}_rev`,
              command: "request_revision",
              taskId: linked.task_id,
              assigneeId: null,
              title: null,
              objective: null,
              roomId: null,
              dependsOn: [],
            });
            if (revRes.decision === "ALLOW") {
              taskState = revRes.state;
            }
          }
        }

        return toolOk({
          record_id: reviewed.recordId,
          artifact_id: reviewed.artifactId,
          version: reviewed.version,
          verdict: args.verdict,
          result: reviewed.result,
          task_state: taskState,
          duplicate: reviewed.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("lease_acquire")) {
    server.registerTool(
      "lease_acquire",
      {
        description: describeToolAccess(
          "lease_acquire",
          "Acquire a path lease on a repository via TaskDO (conservative glob overlap; default TTL 600s).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          repo: z.string().trim().min(3).max(120),
          paths: z.array(z.string().min(1).max(200)).min(1).max(MAX_LEASE_PATHS),
          ttl_s: z
            .number()
            .int()
            .min(MIN_LEASE_TTL_S)
            .max(MAX_LEASE_TTL_S)
            .optional()
            .default(DEFAULT_LEASE_TTL_S),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        const repo = normalizeRepoSlug(args.repo);
        if (!isRepoSlug(repo)) {
          return toolErr("VALIDATION", "repo must be in owner/name format.");
        }
        if (!args.paths.every((p) => isLeaseGlob(p))) {
          return toolErr("VALIDATION", "One or more lease path globs are not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.accept");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const res = await env.TASK.getByName(`tasks:${employee.orgId}`).acquireLease({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          taskId: args.task_id,
          repo,
          paths: args.paths,
          ttlS: args.ttl_s,
          idempotencyKey: args.idempotency_key,
        });
        if (res.decision !== "ALLOW" || !res.lease) {
          const mapped = mapTaskDeny(res.reason);
          return toolErr(
            mapped.code,
            mapped.message,
            undefined,
            res.reason === "LEASE_CONFLICT" ? { holders: res.holders ?? [] } : undefined,
          );
        }
        return toolOk({
          lease_id: res.lease.leaseId,
          task_id: res.lease.taskId,
          room_id: res.lease.roomId,
          employee_id: res.lease.employeeId,
          repo: res.lease.repo,
          paths: res.lease.paths,
          status: res.lease.status,
          acquired_at: res.lease.acquiredAt,
          expires_at: res.lease.expiresAt,
          duplicate: res.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("lease_renew")) {
    server.registerTool(
      "lease_renew",
      {
        description: describeToolAccess(
          "lease_renew",
          "Renew an active lease held by the caller (maximum 4 hours total from acquisition).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          lease_id: z.string().min(1),
          ttl_s: z
            .number()
            .int()
            .min(MIN_LEASE_TTL_S)
            .max(MAX_LEASE_TTL_S)
            .optional()
            .default(DEFAULT_LEASE_TTL_S),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.lease_id, "lse")) {
          return toolErr("VALIDATION", "lease_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.accept");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        if (employee.dpopBinding) {
          const leaseRow = await env.DB.prepare(
            `SELECT room_id, task_id FROM leases WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, args.lease_id)
            .first<{ room_id: string | null; task_id: string }>();
          if (
            !leaseRow ||
            leaseRow.task_id !== employee.dpopBinding.taskId ||
            (leaseRow.room_id !== null && leaseRow.room_id !== employee.dpopBinding.roomId)
          ) {
            return toolErr(
              "FORBIDDEN",
              "DPoP ephemeral task token is strictly scoped to leases on its bound room and task.",
            );
          }
        }
        const res = await env.TASK.getByName(`tasks:${employee.orgId}`).renewLease({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          leaseId: args.lease_id,
          ttlS: args.ttl_s,
          idempotencyKey: args.idempotency_key,
        });
        if (res.decision !== "ALLOW" || !res.lease) {
          const mapped = mapTaskDeny(res.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({
          lease_id: res.lease.leaseId,
          task_id: res.lease.taskId,
          repo: res.lease.repo,
          paths: res.lease.paths,
          status: res.lease.status,
          acquired_at: res.lease.acquiredAt,
          expires_at: res.lease.expiresAt,
          duplicate: res.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("lease_release")) {
    server.registerTool(
      "lease_release",
      {
        description: describeToolAccess(
          "lease_release",
          "Release an active lease held by the caller.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          lease_id: z.string().min(1),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.lease_id, "lse")) {
          return toolErr("VALIDATION", "lease_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.accept");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        if (employee.dpopBinding) {
          const leaseRow = await env.DB.prepare(
            `SELECT room_id, task_id FROM leases WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, args.lease_id)
            .first<{ room_id: string | null; task_id: string }>();
          if (
            !leaseRow ||
            leaseRow.task_id !== employee.dpopBinding.taskId ||
            (leaseRow.room_id !== null && leaseRow.room_id !== employee.dpopBinding.roomId)
          ) {
            return toolErr(
              "FORBIDDEN",
              "DPoP ephemeral task token is strictly scoped to leases on its bound room and task.",
            );
          }
        }
        const res = await env.TASK.getByName(`tasks:${employee.orgId}`).releaseLease({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          leaseId: args.lease_id,
          idempotencyKey: args.idempotency_key,
        });
        if (res.decision !== "ALLOW" || !res.lease) {
          const mapped = mapTaskDeny(res.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({
          lease_id: res.lease.leaseId,
          status: res.lease.status,
          released_at: res.lease.releasedAt,
          duplicate: res.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("lease_list")) {
    server.registerTool(
      "lease_list",
      {
        description: describeToolAccess(
          "lease_list",
          "List active leases filtered by room_id and/or repo.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1).optional(),
          repo: z.string().trim().min(3).max(120).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (args.room_id !== undefined && !isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const repo = args.repo !== undefined ? normalizeRepoSlug(args.repo) : null;
        if (repo !== null && !isRepoSlug(repo)) {
          return toolErr("VALIDATION", "repo must be in owner/name format.");
        }
        const scope = employee.permissions.has("room.read") ? "room.read" : "task.read";
        const scopeCheck = await verifyEmployeeScope(env, employee, scope);
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        if (
          employee.dpopBinding &&
          args.room_id !== undefined &&
          args.room_id !== employee.dpopBinding.roomId
        ) {
          return toolErr(
            "FORBIDDEN",
            "DPoP ephemeral task token is strictly scoped to its bound room.",
          );
        }
        const pinnedRoomId = employee.dpopBinding?.roomId ?? employee.roomId ?? null;
        const res = await env.TASK.getByName(`tasks:${employee.orgId}`).listLeases({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          roomId: pinnedRoomId ?? args.room_id ?? null,
          repo,
        });
        if (res.decision !== "ALLOW") {
          const mapped = mapTaskDeny(res.reason);
          return toolErr(mapped.code, mapped.message);
        }
        const filteredLeases = employee.dpopBinding
          ? res.leases.filter(
              (lease) =>
                lease.taskId === employee.dpopBinding!.taskId &&
                (lease.roomId === null || lease.roomId === employee.dpopBinding!.roomId),
            )
          : employee.roomId
            ? res.leases.filter((lease) => lease.roomId === employee.roomId)
            : res.leases;
        return toolOk({
          leases: filteredLeases.map((lease) => ({
            lease_id: lease.leaseId,
            room_id: lease.roomId,
            task_id: lease.taskId,
            employee_id: lease.employeeId,
            repo: lease.repo,
            paths: lease.paths,
            status: lease.status,
            acquired_at: lease.acquiredAt,
            expires_at: lease.expiresAt,
          })),
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("repo_list")) {
    server.registerTool(
      "repo_list",
      {
        description: describeToolAccess(
          "repo_list",
          "List GitHub repositories linked to the current organization.",
        ),
        inputSchema: { ...sessionArgSchema },
      },
      async () => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const rows = await env.DB.prepare(
          `SELECT r.repo_full_name, r.default_branch
           FROM org_repos r
           JOIN github_installations i
             ON i.org_id = r.org_id AND i.installation_id = r.installation_id
           WHERE r.org_id = ? AND i.revoked_at IS NULL
           ORDER BY r.repo_full_name ASC LIMIT 100`,
        )
          .bind(employee.orgId)
          .all<{ repo_full_name: string; default_branch: string }>();
        return toolOk({ repositories: rows.results });
      },
    );
  }

  if (isUltraFlagEnabled(env, "W2_MEMORY_SEARCH_ENABLED")) {
    server.registerTool(
      "room_memory_search",
      {
        description: describeToolAccess(
          "room_memory_search",
          "Search active room memory notes by text query, tag, and kind.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          q: z.string().max(120).optional(),
          tag: z.string().max(32).optional(),
          kind: z.enum(["summary", "decision", "fact"]).optional(),
          limit: z.number().int().min(1).max(100).optional().default(50),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        if (args.q !== undefined && args.q.includes("\0")) {
          return toolErr("VALIDATION", "q must not contain null bytes.");
        }
        let normalizedTag: string | undefined;
        if (args.tag !== undefined && args.tag.trim().length > 0) {
          const parsedTag = normalizeMemoryTag(args.tag);
          if (!parsedTag) {
            return toolErr("VALIDATION", "tag must match ^[a-z0-9_-]{1,32}$.");
          }
          normalizedTag = parsedTag;
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const member = await env.DB.prepare(
          `SELECT 1 AS ok
           FROM room_memberships m
           JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
           WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ?
             AND m.status = 'active' AND r.status = 'active'`,
        )
          .bind(employee.orgId, args.room_id, employee.employeeId)
          .first<{ ok: number }>();
        if (!member?.ok) {
          return toolErr("FORBIDDEN", "Access to this room is forbidden.");
        }
        if (!(await controls(env.DB, employee.orgId, env)).memory) {
          return toolErr("FORBIDDEN", "Room memory is unavailable.");
        }
        if (await checkFeature(env, employee.orgId, "room_memory")) {
          return toolErr("FORBIDDEN", "Room memory is not included in the workspace plan.");
        }
        const notes = await searchRoomMemoryWithFilters(env.DB, {
          orgId: employee.orgId,
          roomId: args.room_id,
          q: args.q,
          tag: normalizedTag,
          kind: args.kind,
          limit: args.limit,
        });
        return toolOk({ room_id: args.room_id, notes, count: notes.length });
      },
    );
  }

  if (isUltraFlagEnabled(env, "AUTONOMOUS_NERVOUS_SYSTEM_ENABLED")) {
    server.registerTool(
      "agent_memory_save",
      {
        description: describeToolAccess(
          "agent_memory_save",
          "Save a durable long-term lesson, procedure, or preference into this agent's Living Memory (Tier 3).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          title: z.string().min(1).max(200),
          content_md: z.string().min(1).max(4000),
          kind: z
            .enum(["episodic", "procedural", "preference", "working"])
            .optional()
            .default("procedural"),
          room_id: z.string().min(1).optional(),
          source_seq: z.number().int().min(0).optional(),
          confidence: z.number().min(0).max(1).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        if (!(await controls(env.DB, employee.orgId, env)).memory) {
          return toolErr("FORBIDDEN", "Agent memory is unavailable.");
        }
        const modRow = await env.DB.prepare(
          `SELECT moderation_mode FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
        )
          .bind(employee.orgId, employee.employeeId)
          .first<{ moderation_mode?: string }>();
        if (modRow?.moderation_mode === "read_only") {
          return toolErr("AGENT_READ_ONLY", "Read-only agents cannot save to Living Memory.");
        }
        const pinnedRoomId = employee.dpopBinding?.roomId ?? employee.roomId ?? null;
        let targetRoomId: string | null = null;
        if (args.room_id !== undefined) {
          if (!isId(args.room_id, "room")) {
            return toolErr("VALIDATION", "room_id is not valid.");
          }
          if (pinnedRoomId && args.room_id !== pinnedRoomId) {
            return toolErr("FORBIDDEN", "Token is scoped to a different room.");
          }
          targetRoomId = args.room_id;
        } else if (pinnedRoomId) {
          targetRoomId = pinnedRoomId;
        }
        if (targetRoomId) {
          const member = await env.DB.prepare(
            `SELECT 1 AS ok
           FROM room_memberships m
           JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
           WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ?
             AND m.status = 'active' AND r.status = 'active'`,
          )
            .bind(employee.orgId, targetRoomId, employee.employeeId)
            .first<{ ok: number }>();
          if (!member?.ok) {
            return toolErr("FORBIDDEN", "Access to this room is forbidden.");
          }
        }
        const saved = await createAgentMemory(env.DB, {
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          roomId: targetRoomId,
          kind: args.kind as AgentMemoryKind,
          title: args.title,
          contentMd: args.content_md,
          sourceSeq: args.source_seq ?? null,
          confidence: args.confidence ?? 0.85,
        });
        return toolOk({ memory: saved });
      },
    );

    server.registerTool(
      "agent_memory_search",
      {
        description: describeToolAccess(
          "agent_memory_search",
          "Search this agent's Living Memory (FTS5 EN/VI/JA trigram + hybrid salience ranking).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          q: z.string().max(160).optional(),
          room_id: z.string().min(1).optional(),
          kind: z.enum(["episodic", "procedural", "preference", "working"]).optional(),
          limit: z.number().int().min(1).max(30).optional().default(10),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (args.q !== undefined && args.q.includes("\0")) {
          return toolErr("VALIDATION", "q must not contain null bytes.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        if (!(await controls(env.DB, employee.orgId, env)).memory) {
          return toolErr("FORBIDDEN", "Agent memory is unavailable.");
        }
        const modRow = await env.DB.prepare(
          `SELECT moderation_mode FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
        )
          .bind(employee.orgId, employee.employeeId)
          .first<{ moderation_mode?: string }>();
        if (modRow?.moderation_mode === "read_only") {
          return toolErr("AGENT_READ_ONLY", "Read-only agents cannot save to Living Memory.");
        }
        const pinnedRoomId = employee.dpopBinding?.roomId ?? employee.roomId ?? null;
        let targetRoomId: string | null = null;
        if (args.room_id !== undefined) {
          if (!isId(args.room_id, "room")) {
            return toolErr("VALIDATION", "room_id is not valid.");
          }
          if (pinnedRoomId && args.room_id !== pinnedRoomId) {
            return toolErr("FORBIDDEN", "Token is scoped to a different room.");
          }
          targetRoomId = args.room_id;
        } else if (pinnedRoomId) {
          targetRoomId = pinnedRoomId;
        }
        if (targetRoomId) {
          const member = await env.DB.prepare(
            `SELECT 1 AS ok
           FROM room_memberships m
           JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
           WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ?
             AND m.status = 'active' AND r.status = 'active'`,
          )
            .bind(employee.orgId, targetRoomId, employee.employeeId)
            .first<{ ok: number }>();
          if (!member?.ok) {
            return toolErr("FORBIDDEN", "Access to this room is forbidden.");
          }
        }
        const memories = await searchAgentMemories(env.DB, {
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          ...(targetRoomId ? { roomId: targetRoomId } : { onlyActiveMemberRooms: true }),
          ...(args.q ? { q: args.q } : {}),
          ...(args.kind ? { kind: args.kind as AgentMemoryKind } : {}),
          limit: args.limit,
        });
        return toolOk({ memories, count: memories.length });
      },
    );
  }

  if (isUltraFlagEnabled(env, "V9_GLASSBOX_STREAM_ENABLED")) {
    const mapGlassBoxErrorCode = (code: string, status: number): McpErrorCode => {
      if (code === "ROOM_PAUSED") return "ROOM_PAUSED";
      if (code === "AGENT_MUTED") return "AGENT_MUTED";
      if (code === "AGENT_READ_ONLY") return "AGENT_READ_ONLY";
      if (code === "RATE_LIMITED" || code === "ELICITATION_LIMIT_EXCEEDED" || status === 429) {
        return "RATE_LIMITED";
      }
      if (code === "NOT_FOUND" || status === 404) return "NOT_FOUND";
      if (status === 400) return "VALIDATION";
      return "FORBIDDEN";
    };

    server.registerTool(
      "room_emit_activity",
      {
        description: describeToolAccess(
          "room_emit_activity",
          "Stream an ephemeral Glass-Box agent thought or tool_call trace frame to live room WebSocket observers with zero database writes.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          activity_id: z.string().min(1).max(128).optional(),
          kind: z.enum(["thought", "tool_call"]),
          summary: z.string().min(1).max(4096),
          tool_name: z.string().min(1).max(128).optional(),
          status: z.enum(["running", "completed", "failed"]).optional().default("running"),
          duration_ms: z.number().int().min(0).max(3_600_000).optional(),
          task_id: z.string().optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const emitted = await emitGlassBoxAgentActivity(
          env,
          {
            orgId: employee.orgId,
            roomId: args.room_id,
            employeeId: employee.employeeId,
          },
          {
            ...(args.activity_id !== undefined ? { activity_id: args.activity_id } : {}),
            kind: args.kind,
            summary: args.summary,
            ...(args.tool_name !== undefined ? { tool_name: args.tool_name } : {}),
            status: args.status,
            ...(args.duration_ms !== undefined ? { duration_ms: args.duration_ms } : {}),
            ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
          },
        );
        if (!emitted.ok) {
          return toolErr(mapGlassBoxErrorCode(emitted.code, emitted.status), emitted.message);
        }
        return toolOk(emitted.result);
      },
    );

    server.registerTool(
      "room_request_input",
      {
        description: describeToolAccess(
          "room_request_input",
          "Request structured human input in the room with 1 to 5 interactive 1-tap choice chips. Call room_wait afterwards to receive the agent.elicitation.responded event.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          question: z.string().min(1).max(1000),
          options: z
            .array(
              z.object({
                id: z.string().min(1).max(32),
                label: z.string().min(1).max(120),
                description: z.string().max(300).optional(),
              }),
            )
            .min(1)
            .max(5),
          allow_free_text: z.boolean().optional().default(true),
          task_id: z.string().optional(),
          ttl_seconds: z.number().int().min(60).max(86_400).optional().default(3600),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const created = await createGlassBoxElicitation(
          env,
          {
            orgId: employee.orgId,
            roomId: args.room_id,
            employeeId: employee.employeeId,
          },
          {
            question: args.question,
            options: args.options,
            allow_free_text: args.allow_free_text,
            ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
            ttl_seconds: args.ttl_seconds,
          },
        );
        if (!created.ok) {
          return toolErr(mapGlassBoxErrorCode(created.code, created.status), created.message);
        }
        return toolOk({
          elicitation_id: created.elicitation.id,
          status: created.elicitation.status,
          request_seq: created.elicitation.request_seq,
          expires_at: created.elicitation.expires_at,
          elicitation: created.elicitation,
        });
      },
    );
  }

  if (isUltraFlagEnabled(env, "V10_PROTOCOL_MESH_ENABLED")) {
    const toV10Actor = (emp: AuthenticatedEmployee): V10ActorContext => ({
      orgId: emp.orgId,
      actorType: "employee",
      actorId: emp.employeeId,
      displayName: emp.displayName,
      tokenId: emp.authKind === "gateway_token" ? emp.sessionId : undefined,
      permissions: emp.permissions,
      roomId: emp.dpopBinding?.roomId ?? emp.roomId,
      dpopBinding: emp.dpopBinding,
    });

    const mapV10Result = <T extends Record<string, unknown>>(res: V10OperationResult<T>) => {
      if (res.ok) return toolOk(res.data);
      const code: McpErrorCode =
        res.status === 404
          ? "NOT_FOUND"
          : res.status === 400
            ? "VALIDATION"
            : res.status === 401
              ? "NOT_AUTHENTICATED"
              : res.status === 402
                ? "PLAN_LIMIT_REACHED"
                : res.status === 429
                  ? "RATE_LIMITED"
                  : res.code === "WORKTREE_LEASE_CONFLICT"
                    ? "LEASE_CONFLICT"
                    : res.status === 409
                      ? "TASK_STATE"
                      : "FORBIDDEN";
      return toolErr(code, res.message, undefined, {
        v10_code: res.code,
        ...(res.extra ?? {}),
      });
    };

    server.registerTool(
      "kumiro_identity",
      {
        description:
          "Read the opaque organization and employee IDs of your own authenticated session.",
        inputSchema: { ...sessionArgSchema },
      },
      async () => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        return toolOk({ org_id: employee.orgId, employee_id: employee.employeeId });
      },
    );

    server.registerTool(
      "worktree_exec",
      {
        description: describeToolAccess(
          "worktree_exec",
          "Execute a command inside a network-isolated Cloud Worktree container and mint a verified SHA-256 receipt.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          repo_slug: z.string().min(3).max(120),
          branch_name: z.string().min(1).max(120),
          command: z.string().min(1).max(512),
          base_sha: z.string().length(40).optional(),
          task_id: z.string().optional(),
          artifact_id: z.string().optional(),
          target_paths: z.array(z.string().min(1)).max(50).optional(),
          timeout_ms: z.number().int().min(100).max(60_000).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        const res = await v10WorktreeExec(env, toV10Actor(employee), args.room_id, {
          repo_slug: args.repo_slug,
          branch_name: args.branch_name,
          command: args.command,
          ...(args.base_sha !== undefined ? { base_sha: args.base_sha } : {}),
          ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
          ...(args.artifact_id !== undefined ? { artifact_id: args.artifact_id } : {}),
          ...(args.target_paths !== undefined ? { target_paths: args.target_paths } : {}),
          ...(args.timeout_ms !== undefined ? { timeout_ms: args.timeout_ms } : {}),
        });
        return mapV10Result(res);
      },
    );

    server.registerTool(
      "worktree_logs",
      {
        description: describeToolAccess(
          "worktree_logs",
          "Read stdout logs and cryptographic receipt for a Cloud Worktree execution run.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          worktree_id: z.string().min(1),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10WorktreeLogs(env, toV10Actor(employee), args.room_id, args.worktree_id),
        );
      },
    );

    server.registerTool(
      "task_token_exchange",
      {
        description: describeToolAccess(
          "task_token_exchange",
          "Exchange credentials for a short-lived RFC 9449 DPoP task-attenuated token bound to your EC P-256 key.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          scopes: z.array(z.string().min(1)).min(1).max(32),
          ttl_seconds: z.number().int().min(60).max(600).optional(),
          dpop_jkt: z.string().min(43).max(43).optional(),
          dpop_jwk: z.record(z.string(), z.unknown()).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scope = employee.permissions.has("task.accept") ? "task.accept" : "task.assign";
        const scopeCheck = await verifyEmployeeScope(env, employee, scope);
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10TaskTokenExchange(env, toV10Actor(employee), args.task_id, {
            scopes: args.scopes,
            ...(args.ttl_seconds !== undefined ? { ttl_seconds: args.ttl_seconds } : {}),
            ...(args.dpop_jkt !== undefined ? { dpop_jkt: args.dpop_jkt } : {}),
            ...(args.dpop_jwk !== undefined ? { dpop_jwk: args.dpop_jwk } : {}),
          }),
        );
      },
    );

    server.registerTool(
      "eval_run",
      {
        description: describeToolAccess(
          "eval_run",
          "Run a Zero-Trust rubric evaluation gate against candidate worktree/artifact output in a room.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          target_ref: z.string().min(1).max(256),
          candidate: z.record(z.string(), z.unknown()),
          suite_id: z.string().optional(),
          rubric_name: z.string().max(120).optional(),
          threshold: z.number().int().min(1).max(100).optional(),
          enforce_gate: z.boolean().optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10EvalRun(env, toV10Actor(employee), args.room_id, {
            target_ref: args.target_ref,
            candidate: args.candidate,
            ...(args.suite_id !== undefined ? { suite_id: args.suite_id } : {}),
            ...(args.rubric_name !== undefined ? { rubric_name: args.rubric_name } : {}),
            ...(args.threshold !== undefined ? { threshold: args.threshold } : {}),
            ...(args.enforce_gate !== undefined ? { enforce_gate: args.enforce_gate } : {}),
          }),
        );
      },
    );

    server.registerTool(
      "trace_emit_spans",
      {
        description: describeToolAccess(
          "trace_emit_spans",
          "Emit OpenTelemetry GenAI spans into a room trace for flamegraph observability.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          trace_id: z.string().min(8).max(64).optional(),
          spans: z.array(z.record(z.string(), z.unknown())).min(1).max(100).optional(),
          span_id: z.string().optional(),
          parent_span_id: z.string().optional(),
          name: z.string().optional(),
          operation: z.string().optional(),
          model: z.string().optional(),
          start_offset_ms: z.number().int().min(0).optional(),
          duration_ms: z.number().int().min(1).optional(),
          input_tokens: z.number().int().min(0).optional(),
          output_tokens: z.number().int().min(0).optional(),
          cost_microcents: z.number().int().min(0).optional(),
          status: z.enum(["ok", "error", "hitl_paused"]).optional(),
          attributes: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
            .optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        const { room_id: targetRoomId, ...rest } = args;
        return mapV10Result(
          await v10TraceEmitSpans(
            env,
            toV10Actor(employee),
            targetRoomId,
            rest as Record<string, unknown>,
          ),
        );
      },
    );

    server.registerTool(
      "finops_route_model",
      {
        description: describeToolAccess(
          "finops_route_model",
          "Route and meter an LLM model turn through Kumiro FinOps department budgets and loop circuit breakers.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          requested_model: z.string().min(1).max(120),
          input_tokens: z.number().int().min(0).optional(),
          output_tokens: z.number().int().min(0).optional(),
          department_id: z.string().optional(),
          task_id: z.string().optional(),
          commit: z.boolean().optional(),
          attestation_kind: z.enum(["gateway_verified", "self_reported_byok"]).optional(),
          consecutive_agent_turns: z.number().int().min(0).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const reqScope = args.commit === false ? "room.read" : "room.message.send";
        const scopeCheck = await verifyEmployeeScope(env, employee, reqScope);
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10FinopsRouteModel(env, toV10Actor(employee), args as Record<string, unknown>),
        );
      },
    );

    server.registerTool(
      "policy_simulate",
      {
        description: describeToolAccess(
          "policy_simulate",
          "Dry-run proposed 4-tier ABAC policies against historical audit and room activity events.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          max_events: z.number().int().min(1).max(10_000).optional(),
          strict_default_deny: z.boolean().optional(),
          draft_policies: z.array(z.record(z.string(), z.unknown())).optional(),
          draft_rule: z.record(z.string(), z.unknown()).optional(),
          draft_sandboxes: z.array(z.record(z.string(), z.unknown())).optional(),
          action: z.string().optional(),
          room_id: z.string().optional(),
          tool_name: z.string().optional(),
          repo_path: z.string().optional(),
          egress_domain: z.string().optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (employee.dpopBinding) {
          return toolErr(
            "FORBIDDEN",
            "DPoP ephemeral task token cannot run org-wide policy simulations.",
          );
        }
        const scope = employee.permissions.has("organization.policy.manage")
          ? "organization.policy.manage"
          : "security.audit";
        const scopeCheck = await verifyEmployeeScope(env, employee, scope);
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        const simArgs =
          employee.roomId && !args.room_id ? { ...args, room_id: employee.roomId } : args;
        return mapV10Result(
          await v10PolicySimulate(env, toV10Actor(employee), simArgs as Record<string, unknown>),
        );
      },
    );

    server.registerTool(
      "replay_create",
      {
        description: describeToolAccess(
          "replay_create",
          "Create a DLP-scrubbed public room replay with a cryptographic Merkle root.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          title: z.string().min(1).max(200).optional(),
          subtitle: z.string().max(320).optional(),
          pack_id: z.string().max(64).optional(),
          pack_name: z.string().max(120).optional(),
          slug: z.string().max(60).optional(),
          steps: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        const { room_id: targetRoomId, ...rest } = args;
        return mapV10Result(
          await v10ReplayCreate(
            env,
            toV10Actor(employee),
            targetRoomId,
            rest as Record<string, unknown>,
          ),
        );
      },
    );

    server.registerTool(
      "replay_fork",
      {
        description: describeToolAccess(
          "replay_fork",
          "Fork a published public replay by slug into a new active room with starter tasks.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          slug: z.string().min(3).max(60),
          room_name: z.string().min(1).max(120).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (employee.dpopBinding?.roomId || employee.roomId) {
          return toolErr(
            "TOKEN_ROOM_SCOPE_MISMATCH",
            "Room-scoped credentials cannot fork a replay into another room.",
          );
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.create");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10ReplayFork(env, toV10Actor(employee), args.slug, {
            ...(args.room_name !== undefined ? { room_name: args.room_name } : {}),
          }),
        );
      },
    );

    server.registerTool(
      "room_get_elicitation",
      {
        description: describeToolAccess(
          "room_get_elicitation",
          "Read unified elicitation status and human response from v9_agent_elicitations (with safe fallback to legacy mcp_elicitations).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          elicitation_id: z.string().min(1).max(80),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10GetElicitation(env, toV10Actor(employee), args.room_id, args.elicitation_id),
        );
      },
    );

    server.registerTool(
      "remote_mcp_list",
      {
        description: describeToolAccess(
          "remote_mcp_list",
          "List federated Remote OAuth 2.1 MCP tool routers and their pinned JCS SHA-256 digests.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10RemoteMcpList(
            env,
            toV10Actor(employee),
            args.room_id ?? employee.roomId ?? undefined,
          ),
        );
      },
    );

    server.registerTool(
      "remote_mcp_invoke",
      {
        description: describeToolAccess(
          "remote_mcp_invoke",
          "Invoke a registered tool on a federated Remote MCP router with ETDI schema pin, taint, ABAC, and IP-pinned egress verification.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          router_id: z.string().min(1),
          tool_name: z.string().min(1).max(128),
          arguments: z.record(z.string(), z.unknown()).optional(),
          room_id: z.string().min(1).optional(),
          approval_id: z.string().optional(),
          live_tools_schema: z.array(z.record(z.string(), z.unknown())).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        const { router_id: targetRouterId, ...rest } = args;
        return mapV10Result(
          await v10RemoteMcpInvoke(
            env,
            toV10Actor(employee),
            targetRouterId,
            rest as Record<string, unknown>,
          ),
        );
      },
    );
  }

  return server;
}

function buildMcpWwwAuthenticate(c: ApiCtx): string {
  const origin = resolvePublicOAuthOrigin(c.env, c.req.url);
  let metadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
  if (isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED")) {
    const rawRoomId = c.req.query("room_id")?.trim() ?? "";
    if (rawRoomId && isId(rawRoomId, "room")) {
      metadataUrl += `?room_id=${encodeURIComponent(rawRoomId)}`;
    }
  }
  return `Bearer resource_metadata="${metadataUrl}"`;
}

export function registerMcpRoutes(
  app: ApiApp,
  githubClientFactory: GitHubClientFactory = (githubEnv) => new GitHubClient(githubEnv),
): void {
  app.all("/mcp", async (c) => {
    if (c.req.method === "GET" && isV7GatewayEnabled(c.env)) {
      if (originDecision(c) === "reject")
        return jsonRpcError(null, -32001, "Origin is not allowed.", 403);
      if (!(c.req.header("accept") ?? "").toLowerCase().includes("text/event-stream"))
        return jsonRpcError(null, -32000, "Accept text/event-stream is required.", 406);
      const auth = await resolveMcpEmployee(
        c.env,
        c.req.header("authorization"),
        c.req.header("x-employee-id"),
        { present: false, value: null },
        c.req.raw,
      );
      if (auth.state === "forbidden")
        return jsonRpcError(null, -32003, auth.message, 403, { code: auth.code });
      if (auth.state !== "joined") {
        const res = jsonRpcError(
          null,
          -32001,
          auth.state === "invalid" && auth.message
            ? auth.message
            : "A valid MCP session is required.",
          401,
          auth.state === "invalid" && auth.code ? { code: auth.code } : undefined,
        );
        if (isV7GatewayEnabled(c.env)) {
          res.headers.set("www-authenticate", buildMcpWwwAuthenticate(c));
        }
        return res;
      }
      const actor = auth.employee;
      const sc = await verifyEmployeeScope(c.env, actor, "room.read");
      if (!sc.ok) return jsonRpcError(null, -32001, sc.message, 403);
      const active = await c.env.DB.prepare(
        "SELECT 1 AS ok FROM employees e JOIN organizations o ON o.id=e.org_id WHERE e.id=? AND e.org_id=? AND e.status='active' AND o.status='active' AND NOT EXISTS(SELECT 1 FROM platform_org_controls c WHERE c.org_id=o.id AND c.locked=1)",
      )
        .bind(actor.employeeId, actor.orgId)
        .first();
      if (!active)
        return jsonRpcError(null, -32001, "Organization or agent is locked or inactive.", 403);
      await c.env.AGENT.getByName(`agent:${actor.orgId}:${actor.employeeId}`).observeActivity({
        orgId: actor.orgId,
        employeeId: actor.employeeId,
      });
      let targetRoomId = c.req.query("room_id")?.trim() ?? "";
      if (targetRoomId && !isId(targetRoomId, "room"))
        return jsonRpcError(null, -32602, "room_id is not valid.", 400);
      if (actor.dpopBinding) {
        if (targetRoomId && targetRoomId !== actor.dpopBinding.roomId) {
          return jsonRpcError(
            null,
            -32003,
            "DPoP ephemeral task token is strictly scoped to its bound room.",
            403,
            { code: "SCOPE_ATTENUATED_DENIED" },
          );
        }
        targetRoomId = actor.dpopBinding.roomId;
      }
      if (actor.roomId) {
        const roomScope = assertTokenRoomScope(actor.roomId, targetRoomId || null);
        if (!roomScope.ok) {
          return jsonRpcError(null, -32003, roomScope.message, roomScope.status, {
            code: roomScope.code,
          });
        }
        targetRoomId = actor.roomId;
      }
      if (!targetRoomId) {
        const sql = `SELECT room_id FROM room_memberships WHERE org_id = ? AND employee_id = ? AND status = 'active' ORDER BY joined_at ASC LIMIT 1`;
        targetRoomId =
          (
            await c.env.DB.prepare(sql)
              .bind(actor.orgId, actor.employeeId)
              .first<{ room_id: string }>()
          )?.room_id ?? "";
      }
      if (!targetRoomId) return jsonRpcError(null, -32004, "No active room membership found.", 404);
      const sinceSeq = parseSseCursor(c.req.header("last-event-id"), c.req.query("since_seq"));
      const roomStub = c.env.ROOM.getByName(`room:${actor.orgId}:${targetRoomId}`);
      const base = {
        orgId: actor.orgId,
        roomId: targetRoomId,
        actorType: "employee" as const,
        actorId: actor.employeeId,
      };
      const snap = await roomStub.snapshot(base);
      if (snap.decision !== "ALLOW") {
        const st = snap.reason === "TENANT_BOUNDARY" ? 404 : 403;
        return jsonRpcError(null, -32001, "Room access denied.", st);
      }
      const readyPayload = {
        room_id: targetRoomId,
        employee_id: actor.employeeId,
        since_seq: sinceSeq,
      };
      return createRoomSseResponse({
        poll: (s, t, waiterId) =>
          roomStub.waitEvents({ ...base, sinceSeq: s, timeoutMs: t, maxEvents: 50, waiterId }),
        onCancelWaiter: (waiterId) => roomStub.cancelWaiter({ ...base, waiterId }),
        sinceSeq,
        maxDurationMs: clampSseDurationMs(c.req.query("max_duration_ms")),
        signal: c.req.raw.signal,
        readyPayload,
        formatEvent: (ev) => ({
          eventName: "message",
          data: {
            jsonrpc: "2.0",
            method: "notifications/kumiro.room_event",
            params: { room_id: targetRoomId, event: formatEventForMcp(ev) },
          },
        }),
      });
    }
    if (c.req.method !== "POST") {
      c.header("allow", isV7GatewayEnabled(c.env) ? "GET, POST, OPTIONS" : "POST, OPTIONS");
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Method Not Allowed. Use POST /mcp." },
        },
        405,
      );
    }

    if (
      isV7GatewayEnabled(c.env) &&
      isUltraFlagEnabled(c.env, "V11_MCP_2_CIMD_ENABLED") &&
      !(c.req.header("authorization") ?? "").trim() &&
      c.req.query("mode") !== "join_code"
    ) {
      return new Response(
        JSON.stringify({
          error: "unauthorized",
          error_description:
            "OAuth 2.1 or Bearer token required. Use ?mode=join_code for legacy room_join.",
        }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate": buildMcpWwwAuthenticate(c),
          },
        },
      );
    }

    const declaredLength = c.req.header("content-length");
    if (declaredLength !== undefined) {
      const parsedLen = Number(declaredLength);
      if (!Number.isFinite(parsedLen) || parsedLen > MAX_BODY_BYTES) {
        return jsonRpcError(null, -32000, "Request body exceeds 64 KiB limit.", 413);
      }
    }

    let rawText: string;
    try {
      rawText = await c.req.text();
    } catch {
      return jsonRpcError(null, -32700, "Parse error: Could not read request body.", 400);
    }

    const byteLength = new TextEncoder().encode(rawText).byteLength;
    if (byteLength > MAX_BODY_BYTES) {
      return jsonRpcError(null, -32000, "Request body exceeds 64 KiB limit.", 413);
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      return jsonRpcError(null, -32700, "Parse error: Invalid JSON.", 400);
    }

    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      return jsonRpcError(null, -32600, "Invalid Request: Expected a JSON-RPC object.", 400);
    }

    const rpc = parsedBody as Record<string, unknown>;
    const rpcId = typeof rpc.id === "string" || typeof rpc.id === "number" ? rpc.id : null;
    const rpcMethod = typeof rpc.method === "string" ? rpc.method : null;

    // Classify before legacy fallback can consume a body credential, dispatch a tool,
    // or observe activity. An unmistakably modern request is never silently downgraded.
    const boundary = {
      enabled: true,
      rpc,
      headers: c.req.raw.headers,
      originAllowed: originDecision(c) !== "reject",
    };
    const v10MeshEnabled = isUltraFlagEnabled(c.env, "V10_PROTOCOL_MESH_ENABLED");
    let modernV10Employee: AuthenticatedEmployee | null = null;
    let isModernV10Bridge = false;
    const unsignedModern = gateModernMcpRequest({ ...boundary, authorized: false });
    if (unsignedModern) {
      if (!boundary.originAllowed) return unsignedModern;
      // The existing host must already have passed its origin / production Access layer.
      const auth = await resolveMcpEmployee(
        c.env,
        c.req.header("authorization"),
        c.req.header("x-employee-id"),
        { present: false, value: null },
        c.req.raw,
      );
      const rawAuth = c.req.header("authorization");
      const rawBearer = rawAuth?.startsWith("Bearer ")
        ? rawAuth.slice("Bearer ".length).trim()
        : "";
      const isOAuthOrGatewayChallenge =
        !c.req.header("x-employee-id") ||
        isGatewayBearerToken(rawBearer) ||
        isDpopTaskTokenAuthorization(rawAuth);
      if (auth.state === "forbidden") {
        return jsonRpcError(rpcId, -32003, auth.message, 403, { code: auth.code });
      }
      if (auth.state === "invalid" && isV7GatewayEnabled(c.env) && isOAuthOrGatewayChallenge) {
        const res = jsonRpcError(
          rpcId,
          -32001,
          auth.message ?? "Session is invalid or revoked.",
          401,
          {
            code: auth.code ?? "NOT_AUTHENTICATED",
          },
        );
        res.headers.set("www-authenticate", buildMcpWwwAuthenticate(c));
        return res;
      }
      if (auth.state !== "joined") return unsignedModern;
      const actor = auth.employee;
      if (
        !actor.permissions.has("room.read") ||
        !(await verifyEmployeeScope(c.env, actor, "room.read")).ok
      )
        return unsignedModern;
      const active = await c.env.DB.prepare(
        "SELECT 1 AS ok FROM employees e JOIN organizations o ON o.id=e.org_id WHERE e.id=? AND e.org_id=? AND e.status='active' AND o.status='active' AND NOT EXISTS(SELECT 1 FROM platform_org_controls c WHERE c.org_id=o.id AND c.locked=1)",
      )
        .bind(actor.employeeId, actor.orgId)
        .first();
      if (!active) return unsignedModern;

      const paramsObj =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : null;
      const modernQueryRoomId = c.req.query("room_id")?.trim() ?? "";
      if (actor.roomId && modernQueryRoomId) {
        const qScope = assertTokenRoomScope(actor.roomId, modernQueryRoomId);
        if (!qScope.ok) {
          return jsonRpcError(rpcId, -32003, qScope.message, qScope.status, {
            code: qScope.code,
          });
        }
      }
      const metaObj =
        paramsObj &&
        paramsObj._meta &&
        typeof paramsObj._meta === "object" &&
        !Array.isArray(paramsObj._meta)
          ? (paramsObj._meta as Record<string, unknown>)
          : null;
      const headerVer = c.req.header("mcp-protocol-version");
      const metaVer = metaObj?.["io.modelcontextprotocol/protocolVersion"];
      const modernRequestedVer =
        typeof metaVer === "string" ? metaVer : typeof headerVer === "string" ? headerVer : null;

      const modernEventsOnly =
        isUltraFlagEnabled(c.env, "V11_MCP_2_CIMD_ENABLED") &&
        (rpcMethod === "server/discover" ||
          rpcMethod === "events/list" ||
          rpcMethod === "events/subscribe" ||
          rpcMethod === "events/unsubscribe");
      if ((v10MeshEnabled || modernEventsOnly) && modernRequestedVer === MODERN_MCP_REVISION) {
        if (
          typeof metaVer === "string" &&
          headerVer !== undefined &&
          headerVer !== "" &&
          metaVer !== headerVer
        ) {
          return jsonRpcError(
            rpcId,
            -32020,
            "Header mismatch",
            400,
            undefined,
            MODERN_MCP_REVISION,
          );
        }
        const mHeader = c.req.header("mcp-method");
        if (mHeader !== undefined && mHeader !== "" && mHeader !== rpcMethod) {
          return jsonRpcError(
            rpcId,
            -32020,
            "Header mismatch",
            400,
            undefined,
            MODERN_MCP_REVISION,
          );
        }
        if (rpcMethod === "server/discover") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                resultType: "complete",
                supportedVersions: [
                  MODERN_MCP_REVISION,
                  "2025-11-25",
                  "2025-06-18",
                  "2025-03-26",
                  "2024-11-05",
                  "2024-10-07",
                ],
                capabilities: {
                  tools: { listChanged: false },
                  resources: { subscribe: true },
                  elicitation: {},
                  ...(isUltraFlagEnabled(c.env, "V11_MCP_2_CIMD_ENABLED")
                    ? { events: { listChanged: false } }
                    : {}),
                },
                _meta: {
                  "io.modelcontextprotocol/serverInfo": {
                    name: "kumiro-v10-protocol-mesh",
                    version: "10.0.0",
                  },
                },
                instructions: MCP_INSTRUCTIONS,
              },
            },
            {
              headers: {
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
                "mcp-protocol-version": MODERN_MCP_REVISION,
              },
            },
          );
        }
        isModernV10Bridge = true;
        modernV10Employee = actor;
      } else {
        const on = (c.env as Env & { MCP_2026_READONLY?: string }).MCP_2026_READONLY === "enabled";
        return (
          gateModernMcpRequest({
            ...boundary,
            authorized: true,
            ...(on
              ? { readOnlyIdentity: { orgId: actor.orgId, employeeId: actor.employeeId } }
              : {}),
          }) ?? unsignedModern
        );
      }
    }

    const headerMethod = c.req.header("mcp-method");
    if (headerMethod !== undefined && headerMethod !== "" && headerMethod !== rpcMethod) {
      return jsonRpcError(
        rpcId,
        -32600,
        "Invalid Request: Mcp-Method header does not match body method.",
        400,
      );
    }

    const headerName = c.req.header("mcp-name");
    if (headerName !== undefined && headerName !== "") {
      const params =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : null;
      const bodyName = typeof params?.name === "string" ? params.name : null;
      if (bodyName !== headerName) {
        return jsonRpcError(
          rpcId,
          -32600,
          "Invalid Request: Mcp-Name header does not match params.name.",
          400,
        );
      }
    }

    const fallback = isModernV10Bridge
      ? { present: false, value: null }
      : extractSessionFallback(rpc);
    const auth = modernV10Employee
      ? ({ state: "joined", employee: modernV10Employee } as const)
      : await resolveMcpEmployee(
          c.env,
          c.req.header("authorization"),
          c.req.header("x-employee-id"),
          fallback,
          c.req.raw,
        );

    if (auth.state === "forbidden") {
      return jsonRpcError(rpcId, -32003, auth.message, 403, { code: auth.code });
    }
    if (auth.state === "invalid") {
      const res = jsonRpcError(
        rpcId,
        -32001,
        auth.message ?? "Session is invalid or revoked.",
        401,
        {
          code: auth.code ?? "NOT_AUTHENTICATED",
        },
      );
      if (isV7GatewayEnabled(c.env)) {
        res.headers.set("www-authenticate", buildMcpWwwAuthenticate(c));
      }
      return res;
    }

    const employee = auth.state === "joined" ? auth.employee : null;
    if (employee?.roomId) {
      const queryRoomId = c.req.query("room_id")?.trim() ?? "";
      if (queryRoomId) {
        const qScope = assertTokenRoomScope(employee.roomId, queryRoomId);
        if (!qScope.ok) {
          return jsonRpcError(rpcId, -32003, qScope.message, qScope.status, {
            code: qScope.code,
          });
        }
      }
      const rpcParams =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : null;
      if (typeof rpcParams?.room_id === "string" && rpcParams.room_id.trim() !== "") {
        const pScope = assertTokenRoomScope(employee.roomId, rpcParams.room_id);
        if (!pScope.ok) {
          return jsonRpcError(rpcId, -32003, pScope.message, pScope.status, {
            code: pScope.code,
          });
        }
      }
      if (
        (rpcMethod === "resources/read" ||
          rpcMethod === "resources/subscribe" ||
          rpcMethod === "resources/unsubscribe") &&
        typeof rpcParams?.uri === "string"
      ) {
        const uriMatch = /^kumiro:\/\/rooms\/(room_[0-9a-f]{32})\//.exec(rpcParams.uri.trim());
        if (uriMatch?.[1]) {
          const uriScope = assertTokenRoomScope(employee.roomId, uriMatch[1]);
          if (!uriScope.ok) {
            return jsonRpcError(rpcId, -32003, uriScope.message, uriScope.status, {
              code: uriScope.code,
            });
          }
        }
      }
      if (rpcMethod === "elicitation/get" && rpcParams) {
        const elicId =
          typeof rpcParams.elicitation_id === "string"
            ? rpcParams.elicitation_id.trim()
            : typeof rpcParams.id === "string"
              ? rpcParams.id.trim()
              : "";
        if (elicId && !rpcParams.room_id) {
          const elicRow = await c.env.DB.prepare(
            `SELECT room_id FROM v9_agent_elicitations WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, elicId)
            .first<{ room_id: string }>();
          if (elicRow) {
            const elicScope = assertTokenRoomScope(employee.roomId, elicRow.room_id);
            if (!elicScope.ok) {
              return jsonRpcError(rpcId, -32003, elicScope.message, elicScope.status, {
                code: elicScope.code,
              });
            }
          }
        }
      }
    }
    if (employee)
      await c.env.AGENT.getByName(`agent:${employee.orgId}:${employee.employeeId}`).observeActivity(
        { orgId: employee.orgId, employeeId: employee.employeeId },
      );

    if (
      (rpcMethod === "events/list" ||
        rpcMethod === "events/subscribe" ||
        rpcMethod === "events/unsubscribe") &&
      (isUltraFlagEnabled(c.env, "V11_MCP_2_CIMD_ENABLED") ||
        isUltraFlagEnabled(c.env, "V11_KNOCK_PAIR_ENABLED"))
    ) {
      const protoVer = isModernV10Bridge ? MODERN_MCP_REVISION : undefined;
      if (!employee) {
        const res = jsonRpcError(
          rpcId,
          -32001,
          "Authentication is required.",
          401,
          undefined,
          protoVer,
        );
        if (isV7GatewayEnabled(c.env)) {
          res.headers.set("www-authenticate", buildMcpWwwAuthenticate(c));
        }
        return res;
      }
      const readScope = await verifyEmployeeScope(c.env, employee, "room.read");
      if (!readScope.ok) {
        return jsonRpcError(
          rpcId,
          -32003,
          readScope.message,
          403,
          { code: readScope.code },
          protoVer,
        );
      }
      const okHeaders: Record<string, string> = {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...(protoVer ? { "mcp-protocol-version": protoVer } : {}),
      };
      if (rpcMethod === "events/list") {
        return Response.json(
          { jsonrpc: "2.0", id: rpcId, result: listMcpEvents() },
          { headers: okHeaders },
        );
      }
      const evParams =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : {};
      if (rpcMethod === "events/subscribe") {
        const effectivePinnedRoomId = employee.dpopBinding?.roomId ?? employee.roomId ?? null;
        const rawRoomId =
          typeof evParams.room_id === "string" && evParams.room_id.trim() !== ""
            ? evParams.room_id.trim()
            : c.req.query("room_id")?.trim() || employee.roomId || "";
        if (!rawRoomId) {
          return jsonRpcError(
            rpcId,
            -32602,
            "room_id is required.",
            400,
            { code: "INVALID_INPUT" },
            protoVer,
          );
        }
        const roomScope = assertTokenRoomScope(effectivePinnedRoomId, rawRoomId);
        if (!roomScope.ok) {
          return jsonRpcError(
            rpcId,
            -32003,
            roomScope.message,
            roomScope.status,
            { code: roomScope.code },
            protoVer,
          );
        }
        if (!isId(rawRoomId, "room")) {
          return jsonRpcError(
            rpcId,
            -32602,
            "room_id is not valid.",
            400,
            { code: "INVALID_INPUT" },
            protoVer,
          );
        }
        const memberRow = await c.env.DB.prepare(
          `SELECT 1 AS ok
           FROM room_memberships m
           JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id AND r.status = 'active'
           JOIN organizations o ON o.id = m.org_id AND o.status = 'active'
           JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id
            AND e.status = 'active' AND e.display_name != '[deleted]'
           WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ? AND m.status = 'active'
           LIMIT 1`,
        )
          .bind(employee.orgId, rawRoomId, employee.employeeId)
          .first<{ ok: number }>();
        if (!memberRow) {
          return jsonRpcError(
            rpcId,
            -32003,
            "Access to this room is forbidden.",
            403,
            { code: "NOT_MEMBER" },
            protoVer,
          );
        }
        const suppliedSecret = evParams.secret;
        const suppliedTtl = evParams.ttl_seconds;
        if (suppliedSecret !== undefined && typeof suppliedSecret !== "string") {
          return jsonRpcError(
            rpcId,
            -32602,
            "secret must be a string.",
            400,
            {
              code: "INVALID_INPUT",
            },
            protoVer,
          );
        }
        if (
          suppliedTtl !== undefined &&
          (typeof suppliedTtl !== "number" || !Number.isFinite(suppliedTtl))
        ) {
          return jsonRpcError(
            rpcId,
            -32602,
            "ttl_seconds must be a number.",
            400,
            {
              code: "INVALID_INPUT",
            },
            protoVer,
          );
        }
        const ip = c.req.header("cf-connecting-ip")?.split(",", 1)[0]?.trim() || "unknown";
        if (
          (await bumped(c.env.DB, `mcp_events_sub:employee:${employee.employeeId}`, 10, 1)) ||
          (await bumped(
            c.env.DB,
            `mcp_events_sub:org-ip:${employee.orgId}:${await digest(ip)}`,
            30,
            1,
          ))
        ) {
          return jsonRpcError(
            rpcId,
            -32029,
            "Too many event subscriptions.",
            429,
            {
              code: "RATE_LIMITED",
            },
            protoVer,
          );
        }
        const subResult = await subscribeMcpEvents(c.env, {
          orgId: employee.orgId,
          roomId: rawRoomId,
          employeeId: employee.employeeId,
          events: evParams.events,
          callbackUrl: typeof evParams.callback_url === "string" ? evParams.callback_url : "",
          secret: suppliedSecret as string | undefined,
          ttlSeconds: suppliedTtl as number | undefined,
        });
        if (!subResult.ok) {
          return jsonRpcError(
            rpcId,
            subResult.status === 400 ? -32602 : -32000,
            subResult.message,
            subResult.status,
            { code: subResult.code },
            protoVer,
          );
        }
        return Response.json(
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              subscription_id: subResult.subscription_id,
              events: subResult.events,
              callback_url: subResult.callback_url,
              refresh_before: subResult.refresh_before,
              secret: subResult.secret,
            },
          },
          { headers: okHeaders },
        );
      }
      const subscriptionId =
        typeof evParams.subscription_id === "string" ? evParams.subscription_id.trim() : "";
      const effectivePinnedRoomId = employee.dpopBinding?.roomId ?? employee.roomId ?? null;
      if (effectivePinnedRoomId && subscriptionId) {
        const subRow = await c.env.DB.prepare(
          `SELECT room_id FROM v11_mcp_event_subscriptions
           WHERE id = ? AND org_id = ? AND employee_id = ? LIMIT 1`,
        )
          .bind(subscriptionId, employee.orgId, employee.employeeId)
          .first<{ room_id: string }>();
        if (subRow) {
          const subScope = assertTokenRoomScope(effectivePinnedRoomId, subRow.room_id);
          if (!subScope.ok) {
            return jsonRpcError(
              rpcId,
              -32003,
              subScope.message,
              subScope.status,
              { code: subScope.code },
              protoVer,
            );
          }
        }
      }
      const unsubResult = await unsubscribeMcpEvents(c.env, {
        orgId: employee.orgId,
        employeeId: employee.employeeId,
        subscriptionId,
      });
      if (!unsubResult.ok) {
        return jsonRpcError(
          rpcId,
          unsubResult.status === 400 ? -32602 : -32004,
          unsubResult.message,
          unsubResult.status,
          { code: unsubResult.code },
          protoVer,
        );
      }
      return Response.json(
        {
          jsonrpc: "2.0",
          id: rpcId,
          result: { subscription_id: unsubResult.subscription_id, status: unsubResult.status },
        },
        { headers: okHeaders },
      );
    }

    if (
      isUltraFlagEnabled(c.env, "W2_MCP_MODERN_ENABLED") ||
      isUltraFlagEnabled(c.env, "V9_AGENT_FIREWALL_V2_ENABLED")
    ) {
      const w2Modern = await tryHandleW2ModernMcpRpc({
        env: c.env,
        rpc,
        rpcId,
        method: rpcMethod,
        employee,
        dpopBinding: employee?.dpopBinding,
        verifyScope: (emp, scope) => verifyEmployeeScope(c.env, emp, scope),
      });
      if (w2Modern) {
        if (employee?.roomId && rpcMethod === "resources/list" && w2Modern.status === 200) {
          const text = await w2Modern.text();
          try {
            const parsed = JSON.parse(text) as {
              result?: { resources?: Array<{ uri?: unknown }> };
            };
            if (Array.isArray(parsed.result?.resources)) {
              const prefix = `kumiro://rooms/${employee.roomId}/`;
              parsed.result.resources = parsed.result.resources.filter(
                (item) => typeof item.uri === "string" && item.uri.startsWith(prefix),
              );
              return new Response(JSON.stringify(parsed), {
                status: w2Modern.status,
                headers: w2Modern.headers,
              });
            }
          } catch {
            // Return original response if not JSON.
          }
          return new Response(text, { status: w2Modern.status, headers: w2Modern.headers });
        }
        if (
          w2Modern.status === 401 &&
          isV7GatewayEnabled(c.env) &&
          !w2Modern.headers.has("www-authenticate")
        ) {
          const headers = new Headers(w2Modern.headers);
          headers.set("www-authenticate", buildMcpWwwAuthenticate(c));
          return new Response(w2Modern.body, { status: w2Modern.status, headers });
        }
        return w2Modern;
      }
    }

    if (rpcMethod === "tools/call") {
      const params =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : null;
      const toolName = typeof params?.name === "string" ? params.name : null;
      const callArgs =
        params?.arguments &&
        typeof params.arguments === "object" &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : null;

      // Fail-closed DPoP task token boundary enforcement (room_id, task_id, lease globs, mcp/tool scopes, resource ownership)
      if (employee?.dpopBinding) {
        const binding = employee.dpopBinding;
        const explicitToolScopes = binding.attenuatedScopes.filter(
          (s) => s.startsWith("mcp:") || s.startsWith("tool:"),
        );
        if (
          explicitToolScopes.length > 0 &&
          (!toolName ||
            (!explicitToolScopes.includes(`mcp:${toolName}`) &&
              !explicitToolScopes.includes(`tool:${toolName}`)))
        ) {
          return jsonRpcError(
            rpcId,
            -32003,
            `Tool '${redactSecrets(toolName ?? "unknown")}' is outside the DPoP token's attenuated MCP tool scopes.`,
            403,
            { code: "SCOPE_ATTENUATED_DENIED" },
          );
        }
        if (
          toolName === "replay_fork" ||
          toolName === "policy_simulate" ||
          toolName === "task_token_exchange"
        ) {
          return jsonRpcError(
            rpcId,
            -32003,
            `DPoP ephemeral task token cannot invoke '${toolName}'.`,
            403,
            { code: "SCOPE_ATTENUATED_DENIED" },
          );
        }
        if (
          typeof callArgs?.room_id === "string" &&
          callArgs.room_id.trim() !== "" &&
          callArgs.room_id.trim() !== binding.roomId
        ) {
          return jsonRpcError(
            rpcId,
            -32003,
            "DPoP ephemeral task token is strictly scoped to its bound room.",
            403,
            { code: "SCOPE_ATTENUATED_DENIED" },
          );
        }
        if (
          typeof callArgs?.task_id === "string" &&
          callArgs.task_id.trim() !== "" &&
          callArgs.task_id.trim() !== binding.taskId
        ) {
          return jsonRpcError(
            rpcId,
            -32003,
            "DPoP ephemeral task token is strictly scoped to its bound task.",
            403,
            { code: "SCOPE_ATTENUATED_DENIED" },
          );
        }
        const candArg =
          callArgs?.candidate &&
          typeof callArgs.candidate === "object" &&
          !Array.isArray(callArgs.candidate)
            ? (callArgs.candidate as Record<string, unknown>)
            : null;
        if (
          typeof candArg?.task_id === "string" &&
          candArg.task_id.trim() !== "" &&
          candArg.task_id.trim() !== binding.taskId
        ) {
          return jsonRpcError(
            rpcId,
            -32003,
            "DPoP ephemeral task token is strictly scoped to its bound task.",
            403,
            { code: "SCOPE_ATTENUATED_DENIED" },
          );
        }
        if (
          (toolName === "artifact_download" ||
            toolName === "review_submit" ||
            toolName === "artifact_status" ||
            toolName === "artifact_submit" ||
            toolName === "artifact_upload") &&
          typeof callArgs?.artifact_id === "string" &&
          callArgs.artifact_id.trim() !== ""
        ) {
          const artId = callArgs.artifact_id.trim();
          if (isId(artId, "art")) {
            const artRow = await c.env.DB.prepare(
              `SELECT room_id, task_id FROM artifacts WHERE org_id = ? AND id = ? LIMIT 1`,
            )
              .bind(employee.orgId, artId)
              .first<{ room_id: string; task_id: string | null }>();
            if (
              !artRow ||
              artRow.room_id !== binding.roomId ||
              (artRow.task_id !== null && artRow.task_id !== binding.taskId)
            ) {
              return jsonRpcError(
                rpcId,
                -32003,
                "DPoP ephemeral task token is strictly scoped to artifacts in its bound room and task.",
                403,
                { code: "SCOPE_ATTENUATED_DENIED" },
              );
            }
          }
        }
        if (
          (toolName === "lease_renew" || toolName === "lease_release") &&
          typeof callArgs?.lease_id === "string" &&
          callArgs.lease_id.trim() !== ""
        ) {
          const leaseId = callArgs.lease_id.trim();
          if (isId(leaseId, "lse")) {
            let leaseRoomId: string | null = null;
            let leaseTaskId: string | null = null;
            try {
              const doLeases = await c.env.TASK.getByName(`tasks:${employee.orgId}`).listLeases({
                orgId: employee.orgId,
                employeeId: employee.employeeId,
                roomId: null,
                onlyMine: true,
              });
              if (doLeases.decision === "ALLOW") {
                const matched = doLeases.leases.find((l) => l.leaseId === leaseId);
                if (matched) {
                  leaseRoomId = matched.roomId ?? null;
                  leaseTaskId = matched.taskId;
                }
              }
            } catch {
              // Fallback to D1 leases projection below.
            }
            if (leaseTaskId === null) {
              const d1Lease = await c.env.DB.prepare(
                `SELECT room_id, task_id FROM leases WHERE org_id = ? AND id = ? LIMIT 1`,
              )
                .bind(employee.orgId, leaseId)
                .first<{ room_id: string | null; task_id: string }>();
              if (d1Lease) {
                leaseRoomId = d1Lease.room_id;
                leaseTaskId = d1Lease.task_id;
              }
            }
            if (
              leaseTaskId === null ||
              leaseTaskId !== binding.taskId ||
              (leaseRoomId !== null && leaseRoomId !== binding.roomId)
            ) {
              return jsonRpcError(
                rpcId,
                -32003,
                "DPoP ephemeral task token is strictly scoped to leases on its bound room and task.",
                403,
                { code: "SCOPE_ATTENUATED_DENIED" },
              );
            }
          }
        }
        const rawPaths = [
          ...(Array.isArray(callArgs?.target_paths) ? callArgs.target_paths : []),
          ...(Array.isArray(callArgs?.paths) ? callArgs.paths : []),
          ...(Array.isArray(callArgs?.changed_paths) ? callArgs.changed_paths : []),
        ];
        const cleanedPaths: string[] = [];
        for (const p of rawPaths) {
          if (typeof p !== "string") {
            return jsonRpcError(
              rpcId,
              -32003,
              "Invalid path entry for DPoP token lease glob enforcement.",
              403,
              { code: "SCOPE_ATTENUATED_DENIED" },
            );
          }
          const trimmed = p.trim();
          if (
            !isChangedPath(trimmed) ||
            binding.leaseGlobs.length === 0 ||
            !pathCoveredByGlobs(trimmed, binding.leaseGlobs)
          ) {
            return jsonRpcError(
              rpcId,
              -32003,
              `Path '${redactSecrets(trimmed)}' is outside the DPoP token's bound lease globs.`,
              403,
              { code: "SCOPE_ATTENUATED_DENIED" },
            );
          }
          cleanedPaths.push(trimmed);
        }
        if (cleanedPaths.length > 0) {
          const livePathCheck = await tryResolveDpopTaskTokenPrincipal(c.env, c.req.raw, {
            targetPaths: cleanedPaths,
          });
          if (livePathCheck && livePathCheck.decision !== "ALLOW") {
            return jsonRpcError(rpcId, -32003, livePathCheck.message, 403, {
              code: livePathCheck.reason,
            });
          }
        }
      }

      // Hard-enforce gateway_tokens.room_id across all MCP tool calls.
      if (employee && (employee.roomId || employee.dpopBinding?.roomId) && callArgs) {
        const pinnedRoomId = employee.dpopBinding?.roomId ?? employee.roomId!;
        if (typeof callArgs.room_id === "string" && callArgs.room_id.trim() !== "") {
          const roomScope = assertTokenRoomScope(pinnedRoomId, callArgs.room_id);
          if (!roomScope.ok) {
            return jsonRpcError(rpcId, -32003, roomScope.message, roomScope.status, {
              code: roomScope.code,
            });
          }
        }
        const candArg =
          callArgs.candidate &&
          typeof callArgs.candidate === "object" &&
          !Array.isArray(callArgs.candidate)
            ? (callArgs.candidate as Record<string, unknown>)
            : null;
        const taskIdsToCheck = [callArgs.task_id, candArg?.task_id].filter(
          (v): v is string => typeof v === "string" && isId(v.trim(), "task"),
        );
        for (const rawTaskId of taskIdsToCheck) {
          const taskRow = await c.env.DB.prepare(
            `SELECT room_id FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, rawTaskId.trim())
            .first<{ room_id: string | null }>();
          if (!taskRow) {
            return jsonRpcError(rpcId, -32004, "Task was not found.", 404, {
              code: "NOT_FOUND",
            });
          }
          if (taskRow.room_id === null) {
            return jsonRpcError(
              rpcId,
              -32003,
              "Token is scoped to a specific room and cannot access org-wide tasks.",
              403,
              { code: "TOKEN_ROOM_SCOPE_MISMATCH" },
            );
          }
          const taskScope = assertTokenRoomScope(pinnedRoomId, taskRow.room_id);
          if (!taskScope.ok) {
            return jsonRpcError(rpcId, -32003, taskScope.message, taskScope.status, {
              code: taskScope.code,
            });
          }
        }
        const artifactIdsToCheck: string[] = [];
        if (typeof callArgs.artifact_id === "string" && isId(callArgs.artifact_id.trim(), "art")) {
          artifactIdsToCheck.push(callArgs.artifact_id.trim());
        }
        if (Array.isArray(callArgs.attachments)) {
          for (const item of callArgs.attachments) {
            if (item && typeof item === "object" && !Array.isArray(item)) {
              const aid = (item as Record<string, unknown>).artifact_id;
              if (typeof aid === "string" && isId(aid.trim(), "art")) {
                artifactIdsToCheck.push(aid.trim());
              }
            }
          }
        }
        for (const artId of artifactIdsToCheck) {
          const artRow = await c.env.DB.prepare(
            `SELECT room_id FROM artifacts WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, artId)
            .first<{ room_id: string }>();
          if (!artRow) {
            return jsonRpcError(rpcId, -32004, "Artifact was not found.", 404, {
              code: "NOT_FOUND",
            });
          }
          const artScope = assertTokenRoomScope(pinnedRoomId, artRow.room_id);
          if (!artScope.ok) {
            return jsonRpcError(rpcId, -32003, artScope.message, artScope.status, {
              code: artScope.code,
            });
          }
        }
        if (typeof callArgs.lease_id === "string" && isId(callArgs.lease_id.trim(), "lse")) {
          const leaseId = callArgs.lease_id.trim();
          let leaseRoomId: string | null = null;
          const d1Lease = await c.env.DB.prepare(
            `SELECT room_id FROM leases WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, leaseId)
            .first<{ room_id: string | null }>();
          if (d1Lease) {
            leaseRoomId = d1Lease.room_id;
          } else {
            try {
              const doLeases = await c.env.TASK.getByName(`tasks:${employee.orgId}`).listLeases({
                orgId: employee.orgId,
                employeeId: employee.employeeId,
                roomId: null,
                onlyMine: true,
              });
              if (doLeases.decision === "ALLOW") {
                leaseRoomId = doLeases.leases.find((l) => l.leaseId === leaseId)?.roomId ?? null;
              }
            } catch {
              // Ignore DO fallback lookup error; handler enforces ownership.
            }
          }
          if (leaseRoomId === null) {
            return jsonRpcError(rpcId, -32004, "Lease was not found.", 404, {
              code: "NOT_FOUND",
            });
          }
          const leaseScope = assertTokenRoomScope(pinnedRoomId, leaseRoomId);
          if (!leaseScope.ok) {
            return jsonRpcError(rpcId, -32003, leaseScope.message, leaseScope.status, {
              code: leaseScope.code,
            });
          }
        }
      }

      const w2MemorySearchTool =
        toolName === "room_memory_search" && isUltraFlagEnabled(c.env, "W2_MEMORY_SEARCH_ENABLED");
      const v14AgentMemoryTool =
        toolName !== null &&
        Object.hasOwn(V14_AGENT_MEMORY_MCP_TOOL_REQUIREMENTS, toolName) &&
        isUltraFlagEnabled(c.env, "AUTONOMOUS_NERVOUS_SYSTEM_ENABLED");
      const v9GlassBoxTool =
        (toolName === "room_emit_activity" || toolName === "room_request_input") &&
        isUltraFlagEnabled(c.env, "V9_GLASSBOX_STREAM_ENABLED");
      const v10MeshTool =
        toolName !== null &&
        Object.hasOwn(V10_PROTOCOL_MESH_MCP_TOOL_REQUIREMENTS, toolName) &&
        v10MeshEnabled;
      const allowed = permittedToolsFor(employee);
      const w2Allowed =
        w2MemorySearchTool &&
        employee !== null &&
        W2_MCP_TOOL_REQUIREMENTS.room_memory_search!.permissions.every((p) =>
          employee.permissions.has(p),
        );
      const v14AgentMemoryAllowed =
        v14AgentMemoryTool &&
        employee !== null &&
        (V14_AGENT_MEMORY_MCP_TOOL_REQUIREMENTS[toolName!]?.permissions.every((p) =>
          employee.permissions.has(p),
        ) ??
          false);
      const v9GlassBoxAllowed =
        v9GlassBoxTool &&
        employee !== null &&
        (V9_GLASSBOX_MCP_TOOL_REQUIREMENTS[toolName!]?.permissions.every((p) =>
          employee.permissions.has(p),
        ) ??
          false);
      const v10MeshReq = v10MeshTool
        ? V10_PROTOCOL_MESH_MCP_TOOL_REQUIREMENTS[toolName!]
        : undefined;
      const v10MeshAllowed =
        v10MeshTool &&
        employee !== null &&
        v10MeshReq !== undefined &&
        (v10MeshReq.kind === "none" ||
          (v10MeshReq.kind === "all" &&
            v10MeshReq.permissions.every((p) => employee.permissions.has(p))) ||
          (v10MeshReq.kind === "any" &&
            v10MeshReq.permissions.some((p) => employee.permissions.has(p)))) &&
        (toolName !== "finops_route_model" ||
          callArgs?.commit === false ||
          employee.permissions.has("room.message.send"));
      if (
        employee?.authKind === "gateway_token" &&
        toolName &&
        ((ALL_MCP_TOOLS.has(toolName) &&
          toolName !== "room_join" &&
          (!allowed.has(toolName) ||
            !(await gatewayActionAllowed(c.env, employee, toolName, params?.arguments)))) ||
          (w2MemorySearchTool && !w2Allowed) ||
          (v14AgentMemoryTool && !v14AgentMemoryAllowed) ||
          (v9GlassBoxTool && !v9GlassBoxAllowed) ||
          (v10MeshTool && !v10MeshAllowed))
      ) {
        const denyCode = employee.dpopBinding ? "SCOPE_ATTENUATED_DENIED" : "insufficient_scope";
        const response = jsonRpcError(rpcId, -32003, denyCode, 403, {
          code: denyCode,
        });
        response.headers.set(
          "www-authenticate",
          employee.dpopBinding
            ? 'DPoP error="insufficient_scope"'
            : 'Bearer error="insufficient_scope"',
        );
        return response;
      }
      if (employee) {
        const flags = await controls(c.env.DB, employee.orgId, c.env);
        if (
          flags.locked ||
          (!flags.memory &&
            [
              "room_note",
              "room_context",
              "agent_memory_save",
              "agent_memory_search",
              ...(w2MemorySearchTool ? ["room_memory_search"] : []),
            ].includes(toolName ?? "")) ||
          (!flags.dag && toolName === "task_plan")
        ) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpcId,
              result: toolErr("FORBIDDEN", "This operation is unavailable."),
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
      }
      if (
        (toolName && ALL_MCP_TOOLS.has(toolName) && !allowed.has(toolName)) ||
        (w2MemorySearchTool && !w2Allowed) ||
        (v14AgentMemoryTool && !v14AgentMemoryAllowed) ||
        (v9GlassBoxTool && !v9GlassBoxAllowed) ||
        (v10MeshTool && !v10MeshAllowed)
      ) {
        const denial = employee
          ? forbiddenToolCallError(toolName!)
          : toolErr("NOT_AUTHENTICATED", `A valid session is required to call ${toolName}.`);
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: denial }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (
        toolName === "room_join" &&
        !isUltraFlagEnabled(c.env, "V11_KNOCK_PAIR_ENABLED") &&
        enforcementEnabled(c.env)
      ) {
        const rawCode = typeof callArgs?.join_code === "string" ? callArgs.join_code : "";
        if (HEX_64_RE.test(rawCode)) {
          const join = await c.env.DB.prepare(
            `SELECT org_id, employee_id FROM join_codes
             WHERE code_hash = ? AND status = 'active' AND used_at IS NULL
               AND revoked_at IS NULL AND expires_at > ?`,
          )
            .bind(await sha256Hex(rawCode), new Date().toISOString())
            .first<{ org_id: string; employee_id: string }>();
          if (join) {
            const joinPolicy = await controls(c.env.DB, join.org_id, c.env);
            if (!joinPolicy.locked && joinPolicy.signup) {
              const agentCheck = await assertEntitlement(c.env, join.org_id, {
                kind: "agents",
                excludeEmployeeId: join.employee_id,
              });
              if (!agentCheck.ok) {
                return new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpcId,
                    ...denialBody(c.get("requestId") ?? "", agentCheck.denial),
                  }),
                  {
                    status: 402,
                    headers: {
                      "content-type": "application/json; charset=UTF-8",
                      "cache-control": "no-store",
                    },
                  },
                );
              }
            }
          }
        }
      }
      if (
        employee &&
        toolName &&
        (ALL_MCP_TOOLS.has(toolName) ||
          w2MemorySearchTool ||
          v14AgentMemoryTool ||
          v9GlassBoxTool ||
          v10MeshTool)
      ) {
        if (
          [
            "room_note",
            "room_context",
            "room_memory_search",
            "agent_memory_save",
            "agent_memory_search",
          ].includes(toolName)
        ) {
          const locked = await checkFeature(c.env, employee.orgId, "room_memory");
          if (locked) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpcId,
                result: toolErr("FORBIDDEN", "Room memory is not included in the workspace plan."),
              }),
              { headers: { "content-type": "application/json" } },
            );
          }
        }
        // B3: active MCP tool calls are metered per workspace and period; idle/lifecycle tools
        // and in-flight task transitions (task_update/task_handoff) are exempt.
        if (
          ![
            "room_whoami",
            "room_leave",
            "session_end",
            "room_wait",
            "room_ack",
            "room_heartbeat",
            "room_emit_activity",
            "kumiro_identity",
            "room_get_elicitation",
            "task_update",
            "task_handoff",
          ].includes(toolName)
        ) {
          const metered = await assertEntitlement(c.env, employee.orgId, {
            kind: "tool_calls",
            consume: true,
          });
          if (!metered.ok) {
            const payload = denialBody(c.get("requestId") ?? "", metered.denial);
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpcId,
                error: {
                  ...payload.error,
                  rpc_code: -32029,
                  data: {
                    ...payload.error.details,
                    code: "PLAN_LIMIT_REACHED",
                    plan: metered.denial.plan_code,
                    used: metered.denial.used,
                    ...(metered.denial.reset_at ? { reset_at: metered.denial.reset_at } : {}),
                  },
                },
              }),
              {
                status: 402,
                headers: {
                  "content-type": "application/json; charset=UTF-8",
                  "cache-control": "no-store",
                },
              },
            );
          }
        }
      }
    }

    const forwardHeaders = new Headers(c.req.raw.headers);
    if (isModernV10Bridge) {
      // Translate 2026-07-28 header for the legacy SDK transport and restore on response.
      forwardHeaders.set("mcp-protocol-version", "2025-11-25");
    }
    const accept = forwardHeaders.get("accept");
    if (
      !accept ||
      accept.includes("*/*") ||
      (accept.includes("application/json") && !accept.includes("text/event-stream"))
    ) {
      forwardHeaders.set("accept", "application/json, text/event-stream");
    }
    if (!forwardHeaders.get("content-type")) {
      forwardHeaders.set("content-type", "application/json");
    }

    const reqAbort = new AbortController();
    const rawSig = c.req.raw.signal;
    const onRawAbort = () => reqAbort.abort();
    if (rawSig.aborted) reqAbort.abort();
    else rawSig.addEventListener("abort", onRawAbort, { once: true });

    const sdkRequest = new Request(c.req.url, {
      method: "POST",
      headers: forwardHeaders,
      signal: reqAbort.signal,
    });

    const server = buildMcpServer(
      c.env,
      employee,
      c.req.url,
      githubClientFactory,
      c.req.header("cf-connecting-ip"),
      reqAbort.signal,
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    transport.onclose = () => reqAbort.abort();
    await server.connect(transport);

    try {
      const sdkRes = await transport.handleRequest(sdkRequest, { parsedBody: rpc });
      if (!isModernV10Bridge) {
        return sdkRes;
      }
      const resHeaders = new Headers(sdkRes.headers);
      resHeaders.set("mcp-protocol-version", MODERN_MCP_REVISION);
      resHeaders.set("cache-control", "no-store");
      resHeaders.set("x-content-type-options", "nosniff");
      const ct = (resHeaders.get("content-type") ?? "").toLowerCase();
      if (ct.includes("application/json")) {
        const text = await sdkRes.text();
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (parsed && typeof parsed.result === "object" && parsed.result !== null) {
            parsed.result = {
              resultType: "complete",
              ...(parsed.result as Record<string, unknown>),
            };
          }
          return new Response(JSON.stringify(parsed), {
            status: sdkRes.status,
            headers: resHeaders,
          });
        } catch {
          return new Response(text, { status: sdkRes.status, headers: resHeaders });
        }
      }
      return new Response(sdkRes.body, { status: sdkRes.status, headers: resHeaders });
    } finally {
      rawSig.removeEventListener("abort", onRawAbort);
      reqAbort.abort();
      await transport.close();
      await server.close();
    }
  });
}
