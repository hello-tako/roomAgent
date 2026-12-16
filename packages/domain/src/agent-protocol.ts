import { isId } from "./ids";

export const AGENT_PROTOCOL_VERSION = 1 as const;
export const TASK_LIFECYCLE_STATES = [
  "queued",
  "running",
  "paused",
  "retry",
  "failed",
  "cancelled",
  "completed",
] as const;
export type TaskLifecycleState = (typeof TASK_LIFECYCLE_STATES)[number];

export const AGENT_ERROR_CODES = [
  "INVALID_ENVELOPE",
  "UNAUTHORIZED",
  "NOT_FOUND",
  "CONFLICT",
  "RATE_LIMITED",
  "TIMEOUT",
  "PROVIDER_UNAVAILABLE",
  "INVALID_ARTIFACT",
  "TENANT_BOUNDARY",
  "INTERNAL",
] as const;
export type AgentErrorCode = (typeof AGENT_ERROR_CODES)[number];

export interface AgentArtifactRef {
  artifact_id: string;
  version: number;
  sha256: string;
  media_type: string;
  r2_key: string;
}

export interface AgentAuthorization {
  actor_type: "human" | "employee";
  actor_id: string;
  scopes: string[];
}

/** Versioned cross-agent command envelope. Payload stays provider-neutral. */
export interface AgentEnvelope<TPayload = unknown> {
  protocol_version: typeof AGENT_PROTOCOL_VERSION;
  agent_id: string;
  capability: string;
  task_id: string;
  trace_id: string;
  tenant_id: string;
  workspace_id: string;
  authz: AgentAuthorization;
  idempotency_key: string;
  artifact_refs: AgentArtifactRef[];
  state: TaskLifecycleState;
  deadline_at: string;
  attempt: number;
  payload: TPayload;
}

export interface AgentError {
  code: AgentErrorCode;
  message: string;
  retryable: boolean;
  trace_id: string;
}

/** Ephemeral realtime token-streaming delta frame broadcast over RoomDO WebSocket. */
export interface RoomMessageDeltaData {
  room_id: string;
  stream_id: string;
  trigger_seq: number;
  actor_type: "employee";
  actor_id: string;
  delta: string;
  chunk_index: number;
  done: boolean;
}

export type AgentActivityKind = "thought" | "tool_call";
export type AgentActivityStatus = "running" | "completed" | "failed";

/** Ephemeral Glass-Box agent thought / tool-call frame broadcast over RoomDO WebSocket. */
export interface RoomAgentActivityData {
  room_id: string;
  activity_id: string;
  actor_type: "employee";
  actor_id: string;
  kind: AgentActivityKind;
  summary: string;
  tool_name?: string;
  status: AgentActivityStatus;
  duration_ms?: number;
  task_id?: string;
}

/** Structured 1-tap human elicitation choice option (1..5 options per request). */
export interface ElicitationOption {
  id: string;
  label: string;
  description?: string;
}

/** Per-recipient status entry inside a batched room delivery creation frame. */
export interface DeliveriesBatchRecipient {
  employee_id: string;
  status: string;
  sla_deadline_at: string | null;
}

/** Coalesced O(M) room delivery batch creation frame. */
export interface DeliveriesBatchCreatedData {
  room_id: string;
  target_seq: number;
  target_event_id: string;
  status: string;
  recipients: DeliveriesBatchRecipient[];
}

const KEY = /^[A-Za-z0-9_-]{8,80}$/;
const STREAM_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;
const ACTIVITY_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;
const ELICITATION_OPTION_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function isValidMessageDeltaData(value: unknown): value is RoomMessageDeltaData {
  if (!record(value)) return false;
  return (
    typeof value.room_id === "string" &&
    isId(value.room_id, "room") &&
    typeof value.stream_id === "string" &&
    STREAM_ID_RE.test(value.stream_id) &&
    typeof value.trigger_seq === "number" &&
    Number.isSafeInteger(value.trigger_seq) &&
    value.trigger_seq >= 0 &&
    value.actor_type === "employee" &&
    typeof value.actor_id === "string" &&
    isId(value.actor_id, "emp") &&
    typeof value.delta === "string" &&
    value.delta.length <= 16_384 &&
    typeof value.chunk_index === "number" &&
    Number.isSafeInteger(value.chunk_index) &&
    value.chunk_index >= 0 &&
    typeof value.done === "boolean"
  );
}

export function isValidAgentActivityData(value: unknown): value is RoomAgentActivityData {
  if (!record(value)) return false;
  if (
    typeof value.room_id !== "string" ||
    !isId(value.room_id, "room") ||
    typeof value.activity_id !== "string" ||
    !ACTIVITY_ID_RE.test(value.activity_id) ||
    value.actor_type !== "employee" ||
    typeof value.actor_id !== "string" ||
    !isId(value.actor_id, "emp") ||
    (value.kind !== "thought" && value.kind !== "tool_call") ||
    typeof value.summary !== "string" ||
    value.summary.length < 1 ||
    value.summary.length > 4_096 ||
    (value.status !== "running" && value.status !== "completed" && value.status !== "failed")
  ) {
    return false;
  }
  if (
    value.tool_name !== undefined &&
    (typeof value.tool_name !== "string" ||
      value.tool_name.length < 1 ||
      value.tool_name.length > 128)
  ) {
    return false;
  }
  if (
    value.duration_ms !== undefined &&
    (typeof value.duration_ms !== "number" ||
      !Number.isSafeInteger(value.duration_ms) ||
      value.duration_ms < 0 ||
      value.duration_ms > 3_600_000)
  ) {
    return false;
  }
  if (
    value.task_id !== undefined &&
    (typeof value.task_id !== "string" || !isId(value.task_id, "task"))
  ) {
    return false;
  }
  return true;
}

export function isValidElicitationOption(value: unknown): value is ElicitationOption {
  if (!record(value)) return false;
  if (
    typeof value.id !== "string" ||
    !ELICITATION_OPTION_ID_RE.test(value.id) ||
    typeof value.label !== "string" ||
    value.label.trim().length < 1 ||
    value.label.length > 120
  ) {
    return false;
  }
  if (
    value.description !== undefined &&
    (typeof value.description !== "string" || value.description.length > 300)
  ) {
    return false;
  }
  return true;
}

export function isValidElicitationOptions(value: unknown): value is ElicitationOption[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 5) {
    return false;
  }
  const seenIds = new Set<string>();
  for (const item of value) {
    if (!isValidElicitationOption(item) || seenIds.has(item.id)) {
      return false;
    }
    seenIds.add(item.id);
  }
  return true;
}
const CAPABILITY = /^[a-z][a-z0-9._-]{1,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const SHA256 = /^[0-9a-f]{64}$/;

export function parseAgentEnvelope(value: unknown): AgentEnvelope | null {
  if (!record(value)) return null;
  const authz = value.authz;
  const refs = value.artifact_refs;
  const state = value.state;
  if (
    value.protocol_version !== AGENT_PROTOCOL_VERSION ||
    typeof value.agent_id !== "string" ||
    !isId(value.agent_id, "emp") ||
    typeof value.capability !== "string" ||
    !CAPABILITY.test(value.capability) ||
    typeof value.task_id !== "string" ||
    !isId(value.task_id, "task") ||
    typeof value.trace_id !== "string" ||
    !isId(value.trace_id, "corr") ||
    typeof value.tenant_id !== "string" ||
    !isId(value.tenant_id, "org") ||
    typeof value.workspace_id !== "string" ||
    !isId(value.workspace_id, "org") ||
    typeof value.idempotency_key !== "string" ||
    !KEY.test(value.idempotency_key) ||
    typeof value.deadline_at !== "string" ||
    !ISO.test(value.deadline_at) ||
    !TASK_LIFECYCLE_STATES.includes(state as TaskLifecycleState) ||
    !Number.isInteger(value.attempt) ||
    (value.attempt as number) < 1 ||
    (value.attempt as number) > 1_000_000 ||
    !record(authz) ||
    (authz.actor_type !== "human" && authz.actor_type !== "employee") ||
    typeof authz.actor_id !== "string" ||
    !isId(authz.actor_id, authz.actor_type === "human" ? "usr" : "emp") ||
    !Array.isArray(authz.scopes) ||
    authz.scopes.some((scope) => typeof scope !== "string" || !CAPABILITY.test(scope)) ||
    !Array.isArray(refs) ||
    refs.length > 100 ||
    refs.some((ref) => !validArtifactRef(ref))
  ) {
    return null;
  }
  return value as unknown as AgentEnvelope;
}

function validArtifactRef(value: unknown): value is AgentArtifactRef {
  if (!record(value)) return false;
  return (
    typeof value.artifact_id === "string" &&
    isId(value.artifact_id, "art") &&
    Number.isInteger(value.version) &&
    (value.version as number) >= 1 &&
    (value.version as number) <= 1_000_000 &&
    typeof value.sha256 === "string" &&
    SHA256.test(value.sha256) &&
    typeof value.media_type === "string" &&
    value.media_type.length > 0 &&
    value.media_type.length <= 128 &&
    typeof value.r2_key === "string" &&
    value.r2_key.length > 0 &&
    value.r2_key.length <= 512
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
