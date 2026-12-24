import { CONSOLE_BASE } from "../shared/constants";
import { inspectApiErrorResponse } from "./errors";
import { apiHref } from "./origin";
import {
  clearAuthHandoff,
  clearSession,
  getHuman,
  getStoredSession,
  LEGAL_PRIVACY_VERSION,
  LEGAL_TERMS_VERSION,
  notifyTotpRequired,
  notifyUnauthorized,
  onTotpRequired,
  onUnauthorized,
  readAuthHandoff,
  readReferralCode,
  rememberOAuthProvider,
  rememberedOAuthProvider,
  saveAuthHandoff,
  saveSession,
  subscribeSession,
  type SessionUser,
  type StoredSession,
  type WorkspaceSummary,
} from "./session";
import type {
  AgentSession,
  AuditEntry,
  ConsoleNotification,
  Invoice,
  McpToken,
  RoomEvent,
  WorkspaceMember,
} from "./types";

export type {
  AgentSession,
  AuditEntry,
  ConsoleNotification,
  Invoice,
  McpToken,
  RoomEvent,
  SessionUser,
  StoredSession,
  WorkspaceMember,
  WorkspaceSummary,
};
export {
  LEGAL_PRIVACY_VERSION,
  LEGAL_TERMS_VERSION,
  onTotpRequired,
  onUnauthorized,
  subscribeSession,
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly reasons: readonly string[];
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    reasons: string[] = [],
    details?: Record<string, unknown>,
  ) {
    // The code is part of the visible text so a screenshot of any error names its cause.
    super(message.includes(code) ? message : `${message} (${code})`);
    this.status = status;
    this.code = code;
    this.reasons = reasons;
    this.details = details;
  }
}

/** Visible text for any thrown value; API errors already carry their code. */
export function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message)
    return `${fallback} (${error.name}: ${error.message})`;
  return fallback;
}

export function makeIdempotencyKey(prefix = "web"): string {
  const id = crypto.randomUUID().replaceAll("-", "");
  return `${prefix}_${id}`.slice(0, 48);
}

let cachedAssertion: { token: string; until: number } | null = null;

/** Seconds-since-epoch `exp` of a JWT, read without trusting it (the API verifies it). */
export function jwtExpiry(token: string): number | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const json = JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/"))) as {
      exp?: unknown;
    };
    return typeof json.exp === "number" ? json.exp : null;
  } catch {
    return null;
  }
}

/**
 * The console is behind a Cloudflare Access application but the API host is not, so Access
 * never adds its token to API requests. The console Worker returns this request's token from
 * its own origin; null when the console is not behind Access (OAuth-only deployments).
 */
export async function accessAssertion(now = Date.now()): Promise<string | null> {
  if (cachedAssertion && cachedAssertion.until > now) return cachedAssertion.token;
  cachedAssertion = null;
  if (typeof window === "undefined") return null;
  try {
    const response = await fetch("/__access/assertion", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { assertion?: unknown };
    if (typeof body.assertion !== "string" || !body.assertion) return null;
    const exp = jwtExpiry(body.assertion);
    const until = Math.min(now + 5 * 60_000, exp ? exp * 1000 - 30_000 : now + 60_000);
    if (until > now) cachedAssertion = { token: body.assertion, until };
    return body.assertion;
  } catch {
    return null;
  }
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Reads the JS-readable `__Host-kumiro_csrf` double-submit cookie (no legacy fallback). */
export function readCsrfCookie(): string | null {
  if (typeof document === "undefined" || typeof document.cookie !== "string") return null;
  for (const part of document.cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== "__Host-kumiro_csrf") continue;
    const raw = part.slice(eq + 1).trim();
    if (!raw) return null;
    try {
      return decodeURIComponent(raw) || null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function requestJson<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    auth?: boolean;
    idempotencyKey?: string;
    /** Header name the route reads the idempotency key from (billing uses `idempotency-key`). */
    idempotencyHeader?: "x-idempotency-key" | "idempotency-key";
    /** Forward the console's Cloudflare Access application token (invited-identity routes). */
    access?: boolean;
    /** Override fetch credentials mode (defaults to `"include"` when `auth !== false`, else `"same-origin"`). */
    credentials?: RequestCredentials;
  } = {},
): Promise<T> {
  const method = (options.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {};
  if (options.access) {
    const assertion = await accessAssertion();
    if (assertion) headers["cf-access-jwt-assertion"] = assertion;
  }
  if (options.auth !== false) {
    const human = getHuman();
    if (!human) {
      throw new ApiError(401, "SESSION_INVALID", "Not signed in.");
    }
    if (human.token) {
      headers.authorization = `Bearer ${human.token}`;
    }
  }
  if (MUTATING_METHODS.has(method)) {
    const csrf = readCsrfCookie();
    if (csrf) {
      headers["x-csrf-token"] = csrf;
    }
  }
  if (options.idempotencyKey) {
    headers[options.idempotencyHeader ?? "x-idempotency-key"] = options.idempotencyKey;
  }
  let payload: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(options.body);
  }
  const response = await fetch(apiHref(path), {
    credentials: options.credentials ?? (options.auth === false ? "same-origin" : "include"),
    method,
    headers,
    body: payload,
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  const errObj =
    parsed && typeof parsed === "object" && "error" in parsed
      ? (
          parsed as {
            error?: { code?: string; message?: string; reasons?: unknown; details?: unknown };
          }
        ).error
      : undefined;
  if (response.status === 401 && options.auth !== false) {
    if (errObj?.code === "TOTP_REQUIRED") {
      notifyTotpRequired();
    } else if (errObj?.code !== "TOTP_INVALID") {
      notifyUnauthorized();
    }
  }
  if (!response.ok) {
    const reasons = Array.isArray(errObj?.reasons)
      ? errObj.reasons.filter((item): item is string => typeof item === "string")
      : [];
    let details: Record<string, unknown> | undefined;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const merged: Record<string, unknown> = {};
      if (errObj?.details && typeof errObj.details === "object" && !Array.isArray(errObj.details)) {
        Object.assign(merged, errObj.details as Record<string, unknown>);
      }
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (k !== "error") merged[k] = v;
      }
      if (Object.keys(merged).length > 0) details = merged;
    }
    inspectApiErrorResponse(response.status, parsed);
    throw new ApiError(
      response.status,
      errObj?.code ?? "REQUEST_FAILED",
      errObj?.message ?? (reasons.join(", ") || `Request failed (${response.status})`),
      reasons,
      details,
    );
  }
  return parsed as T;
}

export interface LocalFixtureResponse {
  organization: { id: string; name: string };
  human: {
    user_id: string;
    display_name: string;
    session_id: string;
    token: string;
    expires_at: string;
  };
  departments: Array<{ id: string; name: string }>;
  employees: Array<{ id: string; display_name: string; role: string; status: string }>;
  rooms: Array<{ id: string; name: string; member_ids: string[] }>;
}

export function bootstrapLocalFixture(idempotencyKey = makeIdempotencyKey("fixture")) {
  return requestJson<LocalFixtureResponse>("/local/product-fixture", {
    method: "POST",
    auth: false,
    idempotencyKey,
  });
}

export function listAccessOrganizations() {
  return requestJson<{
    organizations: Array<{ id: string; name: string; status: string }>;
  }>("/access/organizations", { auth: false, access: true });
}

export function createHumanSession(orgId: string) {
  return requestJson<{
    session_id: string;
    token: string;
    expires_at: string;
    token_type: string;
  }>(`/orgs/${encodeURIComponent(orgId)}/human-sessions`, {
    method: "POST",
    auth: false,
    access: true,
  });
}

export interface MeResponse {
  user_id: string;
  display_name: string;
  session_id: string;
  expires_at: string;
  organization: { id: string; name: string; status: string };
  owner: boolean;
  permissions: string[];
}

export function fetchMe(orgId: string) {
  return requestJson<MeResponse>(`/orgs/${encodeURIComponent(orgId)}/me`);
}

export interface RoomSummary {
  id: string;
  name: string;
  department_id: string | null;
  status: string;
  created_at: string;
}

export function listRooms(orgId: string, after?: string) {
  return requestJson<{ items: RoomSummary[]; next_cursor: string | null }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms?limit=50${after ? `&after=${encodeURIComponent(after)}` : ""}`,
  );
}

export function createRoom(
  orgId: string,
  name: string,
  departmentId: string | null = null,
  idempotencyKey = makeIdempotencyKey("room"),
) {
  return requestJson<{ id: string; name: string; department_id: string | null }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms`,
    {
      method: "POST",
      body: { name, department_id: departmentId },
      idempotencyKey,
    },
  );
}

export interface RoomDeliveryReceipt {
  seq: number;
  event_id: string;
  employee_id: string;
  status: "delivered" | "seen" | "working" | "done" | "failed";
  detail?: string | null;
  sla_deadline_at?: string | null;
  sla_breached_at?: string | null;
  reassigned_to?: string | null;
  updated_at: string;
}

export interface RoomDetailResponse {
  room: RoomSummary;
  members: Array<{
    employee_id: string;
    display_name: string;
    status: string;
    joined_at: string;
  }>;
  task_counts: Array<{ state: string; n: number }>;
  head_seq: number;
  presence: Array<{
    employee_id: string;
    state: string;
    last_heartbeat_at?: string | null;
    active_work_count?: number;
    delivery_mode?: string;
  }>;
  deliveries?: RoomDeliveryReceipt[];
  /** Effective human capability for moderation in this room. */
  my_room_role?: string | null;
  can_moderate?: boolean;
}

export function getRoom(orgId: string, roomId: string) {
  return requestJson<RoomDetailResponse>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}`,
  );
}

export type AgentAutonomyMode =
  "mention_only" | "skill_auto_claim" | "proactive_ambient" | "mission_lead";
export type RoomAutopilotMode = "assist" | "guided" | "full_autopilot";

export interface AgentOperatingProfile {
  employee_id: string;
  org_id: string;
  domain: string;
  role_title: string;
  charter_md: string;
  skills: string[];
  autonomy_mode: AgentAutonomyMode;
  ambient_threshold: number;
  priority: number;
  routing_policy: Record<string, unknown>;
  allowed_tools: string[];
  max_steps_per_turn: number;
  wake_channel: string;
  updated_by: string | null;
  updated_at: string | null;
  is_default?: boolean;
}

export interface RoomOperatingProfile {
  display_name: string;
  profile: AgentOperatingProfile;
}

export interface RoomAutopilotConfig {
  org_id: string;
  room_id: string;
  autopilot_mode: RoomAutopilotMode;
  room_do_mode: "L1" | "L2" | "L3";
  max_idle_chatter_turns: number;
  max_mission_hops: number;
  max_review_rounds: number;
  max_wakes_per_min: number;
  human_gates: string[];
  updated_by: string | null;
  updated_at: string | null;
}

export interface AmbientEvaluation {
  employee_id: string;
  display_name: string | null;
  message_seq: number;
  score: number;
  threshold: number;
  decision: "wake" | "silent" | "error_silent";
  reason: string | null;
  model: string | null;
  latency_ms: number;
  created_at: string;
  delivery_status: string;
  lead_employee_id: string | null;
  routing_status: "lead" | "non_lead" | "no_lead" | "legacy";
}

const roomOsPath = (orgId: string, roomId: string) =>
  `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}`;

export function getRoomAutopilotConfig(orgId: string, roomId: string) {
  return requestJson<{ config: RoomAutopilotConfig; autonomous_enabled: boolean }>(
    `${roomOsPath(orgId, roomId)}/autopilot-config`,
  );
}

export function updateRoomAutopilotConfig(
  orgId: string,
  roomId: string,
  autopilot_mode: RoomAutopilotMode,
) {
  return requestJson<{
    config: RoomAutopilotConfig;
    turn_status: { autopilot_mode: string; wakes_per_min_cap: number };
    autonomous_enabled: boolean;
  }>(`${roomOsPath(orgId, roomId)}/autopilot-config`, {
    method: "PUT",
    body: { autopilot_mode },
  });
}

export function listRoomOperatingProfiles(orgId: string, roomId: string) {
  return requestJson<{ profiles: RoomOperatingProfile[] }>(
    `${roomOsPath(orgId, roomId)}/os-profiles`,
  );
}

export function updateAgentOperatingProfile(
  orgId: string,
  employeeId: string,
  changes: Partial<Pick<AgentOperatingProfile, "autonomy_mode" | "ambient_threshold" | "priority">>,
) {
  return requestJson<{ profile: AgentOperatingProfile; display_name: string }>(
    `/orgs/${encodeURIComponent(orgId)}/agents/${encodeURIComponent(employeeId)}/os-profile`,
    { method: "PUT", body: changes },
  );
}

export function listAmbientEvaluations(orgId: string, roomId: string, limit = 30) {
  const params = new URLSearchParams({ limit: String(Math.max(1, Math.min(100, limit))) });
  return requestJson<{ evaluations: AmbientEvaluation[] }>(
    `${roomOsPath(orgId, roomId)}/ambient-evals?${params.toString()}`,
  );
}

export function addRoomMember(orgId: string, roomId: string, employeeId: string) {
  return requestJson<{ room_id: string; employee_id: string; duplicate: boolean }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/members`,
    {
      method: "POST",
      body: { employee_id: employeeId },
      idempotencyKey: makeIdempotencyKey("member"),
    },
  );
}

export async function postRoomMessage(orgId: string, roomId: string, body: string) {
  const res = await requestJson<{ event: RawRoomEvent; duplicate: boolean }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/messages`,
    {
      method: "POST",
      body: { body },
      idempotencyKey: makeIdempotencyKey("msg"),
    },
  );
  return { event: normalizeRoomEvent(res.event, roomId), duplicate: res.duplicate };
}

export async function listRoomEvents(
  orgId: string,
  roomId: string,
  afterSeq: number,
  options?: { before?: number; limit?: number },
): Promise<{ head_seq: number; events: RoomEvent[]; has_more: boolean }> {
  const params = new URLSearchParams();
  if (options?.before !== undefined) {
    params.set("before", String(options.before));
    if (options.limit !== undefined) {
      params.set("limit", String(options.limit));
    }
  } else {
    params.set("after", String(afterSeq));
  }
  const res = await requestJson<{ head_seq: number; events: RawRoomEvent[]; has_more?: boolean }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/events?${params.toString()}`,
  );
  return {
    head_seq: res.head_seq,
    events: (res.events ?? []).map((e) => normalizeRoomEvent(e, roomId)),
    has_more: Boolean(res.has_more),
  };
}

export type RoomControlAction = "pause" | "resume" | "mute_agent" | "unmute_agent" | "kick_agent";

export function applyRoomControl(
  orgId: string,
  roomId: string,
  action: RoomControlAction,
  employeeId?: string,
  reason?: string,
) {
  const body: Record<string, unknown> = { action };
  if (employeeId) {
    body.employee_id = employeeId;
  }
  if (reason) {
    body.reason = reason;
  }
  return requestJson<{
    ok: boolean;
    action: RoomControlAction;
    room_state: string;
    seq: number;
    event_id: string | null;
  }>(`/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/controls`, {
    method: "POST",
    body,
  });
}

export interface LeaseItem {
  lease_id: string;
  room_id: string | null;
  task_id: string;
  employee_id: string;
  employee_name: string;
  repo: string;
  paths: string[];
  status: string;
  acquired_at: string;
  expires_at: string;
}

export function listLeases(orgId: string, roomId?: string) {
  const qs = roomId ? `?room_id=${encodeURIComponent(roomId)}` : "";
  return requestJson<{ leases: LeaseItem[] }>(`/orgs/${encodeURIComponent(orgId)}/leases${qs}`);
}

export interface EmployeeSummary {
  id: string;
  display_name: string;
  status: string;
  created_at: string;
  online: boolean;
}

export function listEmployees(orgId: string, after?: string) {
  return requestJson<{ items: EmployeeSummary[]; next_cursor: string | null }>(
    `/orgs/${encodeURIComponent(orgId)}/employees?limit=50${after ? `&after=${encodeURIComponent(after)}` : ""}`,
  );
}

// A partial directory cannot tell us whether it's safe to create or auto-select a seat.
export async function allItems<T extends { id: string }>(
  load: (after?: string) => Promise<{ items: T[]; next_cursor: string | null }>,
  signal?: AbortSignal,
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let after: string | undefined;
  for (let page = 0; page < 20; page++) {
    signal?.throwIfAborted();
    const result = await load(after);
    if (!Array.isArray(result?.items) || result.items.some((item) => !item?.id)) {
      throw new Error("Invalid list response.");
    }
    items.push(...result.items);
    const cursor = result.next_cursor;
    if (cursor == null) return items;
    if (typeof cursor !== "string" || !cursor || seen.has(cursor)) {
      throw new Error("Invalid page cursor.");
    }
    seen.add(cursor);
    after = cursor;
  }
  throw new Error("Page limit exceeded.");
}

export interface EmployeeDetail {
  cooldown_until?: string | null;
  id: string;
  display_name: string;
  status: string;
  created_at: string;
  roles: Array<{ id: string; code: string; name: string }>;
  permissions: string[];
}

export function getEmployee(orgId: string, employeeId: string) {
  return requestJson<EmployeeDetail>(
    `/orgs/${encodeURIComponent(orgId)}/employees/${encodeURIComponent(employeeId)}`,
  );
}

export function issueJoinCode(
  orgId: string,
  employeeId: string,
  scopes: string[],
  ttlSeconds = 600,
) {
  return requestJson<{ join_id: string; code: string; expires_at: string }>(
    `/orgs/${encodeURIComponent(orgId)}/employees/${encodeURIComponent(employeeId)}/join-codes`,
    {
      method: "POST",
      body: { scopes, ttl_seconds: ttlSeconds },
      idempotencyKey: makeIdempotencyKey("join"),
    },
  );
}

export interface TaskListItem {
  id: string;
  title: string;
  state: string;
  assignee_id: string | null;
  room_id: string | null;
  handoff_count: number;
  human_review_required?: number;
  pause_reason: string | null;
  updated_at: string;
}

export function listTasks(orgId: string, options: { roomId?: string; view?: string } = {}) {
  const params = new URLSearchParams({ limit: "50" });
  if (options.roomId) {
    params.set("room_id", options.roomId);
  }
  if (options.view) {
    params.set("view", options.view);
  }
  return requestJson<{ items: TaskListItem[]; next_cursor: string | null }>(
    `/orgs/${encodeURIComponent(orgId)}/tasks?${params.toString()}`,
  );
}

export function createTask(
  orgId: string,
  input: {
    title: string;
    objective: string;
    roomId: string;
    assigneeId: string | null;
  },
) {
  return requestJson<{ task_id: string; state: string; duplicate: boolean }>(
    `/orgs/${encodeURIComponent(orgId)}/tasks`,
    {
      method: "POST",
      body: {
        title: input.title,
        objective: input.objective,
        room_id: input.roomId,
        assignee_id: input.assigneeId,
        depends_on: [],
        completion_policy: "ARTIFACT_APPROVED",
      },
      idempotencyKey: makeIdempotencyKey("task"),
    },
  );
}

export interface TaskDetailResponse {
  task: {
    work_kind?: "coding" | "media" | "support";
    typed_handoff_required?: boolean;
    artifact_expectation?: "reviewed_code" | "approved_media_file" | "support_draft_only";
    artifact_handoff?: {
      artifact_id: string;
      version: number;
      sha256: string;
      kind: "file" | "github_pr";
      approval: "pending" | "approved";
    } | null;
    id: string;
    title: string;
    objective: string;
    state: string;
    creator_type: string;
    creator_id: string;
    assignee_id: string | null;
    room_id: string | null;
    completion_policy: string;
    handoff_count: number;
    human_review_required: number;
    pause_reason: string | null;
    created_at: string;
    updated_at: string;
  };
  dependencies: string[];
  artifacts: Array<{
    id: string;
    canonical_version: number;
    creator_type: string;
    creator_id: string;
    sha256: string;
    media_type: string;
    size: number;
    filename: string | null;
    github_repo_full_name: string | null;
    github_pr_number: number | null;
    github_head_sha: string | null;
    github_ci_state: "pending" | "success" | "failure" | "unknown" | null;
    github_review_state: string | null;
    github_mergeable: number | null;
    github_lease_check: "ok" | "violation" | "unchecked" | null;
    github_violation_paths_json: string | null;
  }>;
  reviews: Array<{
    id: string;
    artifact_id: string;
    artifact_version: number;
    reviewer_type: string;
    reviewer_id: string;
    result: string;
    created_at: string;
  }>;
  approvals: Array<{
    id: string;
    artifact_id: string;
    artifact_version: number;
    kind: string;
    actor_type: string;
    actor_id: string;
    decision: string;
    reason: string | null;
    created_at: string;
  }>;
}

export function getTask(orgId: string, taskId: string) {
  return requestJson<TaskDetailResponse>(
    `/orgs/${encodeURIComponent(orgId)}/tasks/${encodeURIComponent(taskId)}`,
  );
}

export function sendTaskCommand(
  orgId: string,
  taskId: string,
  command: string,
  assigneeId: string | null = null,
  expected?: { artifact_id: string; version: number; sha256: string },
) {
  return requestJson<{ task_id: string; state: string; duplicate: boolean }>(
    `/orgs/${encodeURIComponent(orgId)}/tasks/${encodeURIComponent(taskId)}/commands`,
    {
      method: "POST",
      body: {
        command,
        assignee_id: assigneeId,
        ...(expected
          ? {
              expected_handoff: {
                artifact_id: expected.artifact_id,
                version: expected.version,
                sha256: expected.sha256,
              },
            }
          : {}),
      },
      idempotencyKey: makeIdempotencyKey("tcmd"),
    },
  );
}

export function markTaskCompensationPending(orgId: string, taskId: string) {
  return requestJson<{
    task_id: string;
    state: string;
    duplicate: boolean;
    human_review_required: boolean;
    pause_reason: string | null;
  }>(`/orgs/${encodeURIComponent(orgId)}/tasks/${encodeURIComponent(taskId)}/compensation-review`, {
    method: "POST",
    body: {},
    idempotencyKey: makeIdempotencyKey("comprev"),
  });
}

export function approveArtifact(orgId: string, artifactId: string, version: number) {
  return requestJson<{
    record_id: string;
    artifact_id: string;
    version: number;
    result: string;
    duplicate: boolean;
  }>(`/orgs/${encodeURIComponent(orgId)}/artifacts/${encodeURIComponent(artifactId)}/approvals`, {
    method: "POST",
    body: { version },
    idempotencyKey: makeIdempotencyKey("aprv"),
  });
}

export function approveAndMergeArtifact(orgId: string, artifactId: string, headSha: string) {
  return requestJson<{
    merged: boolean;
    task_completed: boolean;
    task_state: string | null;
    artifact_id: string;
    task_id: string | null;
    head_sha: string;
    duplicate: boolean;
    merge_commit_sha: string | null;
  }>(
    `/orgs/${encodeURIComponent(orgId)}/artifacts/${encodeURIComponent(artifactId)}/approve-merge`,
    {
      method: "POST",
      body: { head_sha: headSha },
      idempotencyKey: makeIdempotencyKey("ghmerge"),
    },
  );
}

export async function fetchArtifactContent(
  orgId: string,
  artifactId: string,
  version?: number,
): Promise<{ contentType: string; sha256: string; text: string }> {
  const human = getHuman();
  if (!human) {
    throw new ApiError(401, "SESSION_INVALID", "Not signed in.");
  }
  const qs = version ? `?version=${version}` : "";
  const headers: Record<string, string> = {};
  if (human.token) headers.authorization = `Bearer ${human.token}`;
  const response = await fetch(
    apiHref(`/orgs/${encodeURIComponent(orgId)}/artifacts/${encodeURIComponent(artifactId)}${qs}`),
    { credentials: "include", headers },
  );
  if (response.status === 401) {
    const bodyText = await response.text().catch(() => "");
    let code: string | undefined;
    try {
      const parsed = JSON.parse(bodyText) as { error?: { code?: string } };
      code = parsed?.error?.code;
    } catch {
      code = undefined;
    }
    if (code === "TOTP_REQUIRED") {
      notifyTotpRequired();
      throw new ApiError(401, "TOTP_REQUIRED", "Two-factor verification required.");
    }
    notifyUnauthorized();
    throw new ApiError(401, code ?? "SESSION_INVALID", "Could not load artifact.");
  }
  if (!response.ok) {
    throw new ApiError(response.status, "ARTIFACT_READ_FAILED", "Could not load artifact.");
  }
  const contentType = response.headers.get("content-type") ?? "application/octet-stream";
  const sha256 = response.headers.get("x-checksum-sha256") ?? "";
  const text = await response.text();
  return { contentType, sha256, text };
}
const entityPath = (org: string, type: string, id: string) =>
  `/orgs/${encodeURIComponent(org)}/${type}/${encodeURIComponent(id)}`;
export interface MemoryNote {
  id: string;
  kind: "summary" | "decision" | "fact";
  body: string;
  superseded_by: string | null;
}
export const getMemory = (org: string, id: string) =>
  requestJson<{ notes: MemoryNote[] }>(entityPath(org, "rooms", id) + "/memory");
export const getGraph = (org: string, id: string) =>
  requestJson<{
    nodes: Array<{ id: string; key: string; title: string; state: string }>;
    edges: Array<{ from: string; to: string }>;
  }>(entityPath(org, "tasks", id) + "/graph");
export const updateGraph = (org: string, id: string, action: "unblock" | "cancel-subtree") =>
  requestJson(entityPath(org, "tasks", id) + "/" + action, {
    method: "POST",
    body: {},
    idempotencyKey: makeIdempotencyKey(action.replace("-", "_")),
  });
export const resetBreaker = (org: string, id: string) =>
  requestJson(entityPath(org, "employees", id) + "/reset-breaker", {
    method: "POST",
    body: {},
    idempotencyKey: makeIdempotencyKey("breaker"),
  });

export function createInvitedWorkspace(name: string) {
  return requestJson<{ id: string; name: string; status: string }>("/access/organizations", {
    method: "POST",
    auth: false,
    access: true,
    body: { name },
    idempotencyKey: makeIdempotencyKey("workspace"),
  });
}
export function listLinkedRepos(orgId: string) {
  return requestJson<{
    repositories: Array<{
      repo_full_name: string;
      installation_id: string;
      default_branch: string;
      installation_revoked: number;
    }>;
  }>(`/orgs/${encodeURIComponent(orgId)}/github/repos`);
}
export function linkRepo(orgId: string, installationId: string, repoFullName: string) {
  return requestJson(`/orgs/${encodeURIComponent(orgId)}/github/repos`, {
    method: "POST",
    body: { installation_id: installationId, repo_full_name: repoFullName },
    idempotencyKey: makeIdempotencyKey("repo"),
  });
}
/** Owner-triggered, retryable preparation; no join code is issued by this helper. */
export async function prepareOnboardingAgent(
  orgId: string,
  displayName: string,
  retryKey: string,
  onCreated?: (id: string) => void,
) {
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(retryKey)) throw new Error("Invalid retry key");
  const root = `/orgs/${encodeURIComponent(orgId)}/employees`;
  const person = await requestJson<{ id: string; display_name: string; status: string }>(root, {
    method: "POST",
    body: { display_name: displayName },
    idempotencyKey: retryKey + "_agent",
  });
  onCreated?.(person.id);
  await finishOnboardingAgent(orgId, person.id, retryKey);
  return person;
}

export async function finishOnboardingAgent(orgId: string, id: string, retryKey: string) {
  const path = `/orgs/${encodeURIComponent(orgId)}/employees/${encodeURIComponent(id)}`;
  await requestJson(path + "/roles", {
    method: "POST",
    body: { role_code: "employee" },
    idempotencyKey: retryKey + "_role",
  });
  await requestJson(path + "/runtime-bindings", {
    method: "POST",
    body: { runtime_type: "API", adapter_type: "webhook", external_ref: null },
    idempotencyKey: retryKey + "_binding",
  });
}

/* ---------- Billing (apps/api/src/billing-route.ts contract) ---------- */

export interface BillingPlan {
  code: string;
  tier: string;
  name: string;
  interval: string | null;
  price_label: string | null;
  seat_based: boolean;
  min_seats: number;
  max_seats: number;
  trial_days: number;
  available: boolean;
  limits: Record<string, unknown>;
}

export interface OrgBilling {
  billing_enabled: boolean;
  plan_code: string;
  tier: string;
  status: string;
  seats: number | null;
  current_period_end: string | null;
  grace_until: string | null;
  can_manage: boolean;
  usage: Record<string, unknown>;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const titleCase = (v: string) => v.charAt(0).toUpperCase() + v.slice(1);

/** One row of `GET /billing/plans`: `{code, tier, interval, seat_based, …, price}`. */
export function normalizePlan(raw: unknown): BillingPlan | null {
  const r = obj(raw);
  if (!r) return null;
  const code = str(r.code) ?? str(r.plan_code);
  if (!code) return null;
  const tier = str(r.tier) ?? code.split("_")[0] ?? code;
  const interval = str(r.interval) ?? str(r.billing_interval);
  const shownInterval = interval && interval !== "none" ? interval : null;
  const seatBased = r.seat_based === true;
  const price = obj(r.price);
  const amount = num(price?.amount_cents) ?? num(r.price_cents);
  const currency = str(price?.currency) ?? str(r.currency) ?? "USD";
  const label =
    amount === null
      ? null
      : amount === 0
        ? "$0"
        : `${(amount / 100).toLocaleString("en-US", { style: "currency", currency })}${
            seatBased ? " / seat" : ""
          }${shownInterval ? ` / ${shownInterval}` : ""}`;
  return {
    code,
    tier,
    name:
      str(r.name) ??
      `${titleCase(tier)}${shownInterval ? ` ${shownInterval === "year" ? "yearly" : "monthly"}` : ""}`,
    interval: shownInterval,
    price_label: label,
    seat_based: seatBased,
    min_seats: num(r.min_seats) ?? 1,
    max_seats: num(r.max_seats) ?? 1,
    trial_days: num(r.trial_days) ?? 0,
    available: r.available !== false,
    limits: obj(r.limits) ?? {},
  };
}

export async function listBillingPlans(): Promise<BillingPlan[]> {
  const res = await requestJson<Record<string, unknown>>("/billing/plans", { auth: false });
  const list = Array.isArray(res.plans) ? res.plans : [];
  return list.map(normalizePlan).filter((p): p is BillingPlan => p !== null);
}

/** `GET /orgs/{org}/billing` → `{billing_enabled, can_manage, plan: {...}, usage}`. */
export function normalizeOrgBilling(res: Record<string, unknown>): OrgBilling {
  const plan = obj(res.plan) ?? {};
  const code = str(plan.code) ?? "free";
  return {
    billing_enabled: res.billing_enabled === true,
    plan_code: code,
    tier: str(plan.tier) ?? code.split("_")[0] ?? code,
    status: str(plan.status) ?? "active",
    seats: num(plan.seats),
    current_period_end: str(plan.current_period_end),
    grace_until: str(plan.grace_until),
    can_manage: res.can_manage === true,
    usage: obj(res.usage) ?? {},
  };
}

export async function getOrgBilling(orgId: string): Promise<OrgBilling> {
  return normalizeOrgBilling(
    await requestJson<Record<string, unknown>>(`/orgs/${encodeURIComponent(orgId)}/billing`),
  );
}

/** Only an HTTPS Dodo Payments or same-origin URL (no userinfo) returned by the API is followed. */
function safeRedirect(raw: unknown): string {
  const url = str(raw)?.trim() ?? "";
  if (!url) throw new ApiError(502, "BILLING_URL_MISSING", "Billing did not return a link.");
  if (url.length > 4096)
    throw new ApiError(502, "BILLING_URL_INVALID", "Billing returned an untrusted redirect URL.");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ApiError(502, "BILLING_URL_INVALID", "Billing returned an untrusted redirect URL.");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new ApiError(502, "BILLING_URL_INVALID", "Billing returned an untrusted redirect URL.");
  }
  const host = parsed.hostname.toLowerCase();
  const isDodo = host === "dodopayments.com" || host.endsWith(".dodopayments.com");
  const isSameOrigin =
    typeof window !== "undefined" &&
    !!window.location &&
    window.location.protocol === "https:" &&
    (window.location.hostname ?? "").toLowerCase() !== "" &&
    (window.location.hostname ?? "").toLowerCase() === host &&
    (window.location.port ?? "") === parsed.port;
  if (!isDodo && !isSameOrigin) {
    throw new ApiError(502, "BILLING_URL_INVALID", "Billing returned an untrusted redirect URL.");
  }
  return parsed.href;
}

export async function startBillingCheckout(orgId: string, planCode: string, seats?: number) {
  const res = await requestJson<Record<string, unknown>>("/billing/checkout", {
    method: "POST",
    body: seats
      ? { org_id: orgId, plan_code: planCode, seats }
      : { org_id: orgId, plan_code: planCode },
    idempotencyKey: makeIdempotencyKey("checkout"),
    idempotencyHeader: "idempotency-key",
  });
  return safeRedirect(res.checkout_url);
}

export async function openBillingPortal(orgId: string) {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/billing/portal`,
    { method: "POST" },
  );
  return safeRedirect(res.url);
}

export function updateBillingSeats(orgId: string, seats: number) {
  return requestJson<Record<string, unknown>>(`/orgs/${encodeURIComponent(orgId)}/billing/seats`, {
    method: "POST",
    body: { seats },
  });
}

/* ---------- OAuth sign-in (apps/api/src/oauth-route.ts contract) ---------- */

export type OAuthProvider = "google" | "github";
export const OAUTH_PROVIDERS: OAuthProvider[] = ["google", "github"];
/** Console route the API redirects back to (any path on the console origin is accepted). */
export const OAUTH_CALLBACK_PATH = `${CONSOLE_BASE}/auth/callback`;

export function isOAuthProvider(value: unknown): value is OAuthProvider {
  return value === "google" || value === "github";
}

/** Only same-console relative destinations survive a sign-in round trip. */
export function safeNext(next: string | null | undefined): string | null {
  if (
    !next ||
    !next.startsWith(CONSOLE_BASE + "/") ||
    next.startsWith("//") ||
    next.includes("\\") ||
    /[\r\n\0]/.test(next) ||
    next.length > 2048
  )
    return null;
  if (next.startsWith(OAUTH_CALLBACK_PATH)) return null;
  return next;
}

const PLAN_CODE = /^(free|pro|team)_(monthly|yearly)$|^free$/;
export function safePlan(plan: string | null | undefined): string | null {
  return plan && PLAN_CODE.test(plan) ? plan : null;
}

export function safeSeats(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 200) return null;
  return n;
}

const REF_CODE = /^[A-Za-z0-9_-]{2,64}$/;
export function safeRef(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed && REF_CODE.test(trimmed) ? trimmed : null;
}

/** Full-page navigation target; the API only accepts a return_to on the console origin. */
export function oauthStartUrl(
  provider: OAuthProvider,
  origin = window.location.origin,
  carry: {
    next?: string | null;
    plan?: string | null;
    seats?: number | null;
    ref?: string | null;
  } = {},
): string {
  const back = new URL(origin + OAUTH_CALLBACK_PATH);
  const next = safeNext(carry.next);
  const plan = safePlan(carry.plan);
  const seats = safeSeats(carry.seats);
  const ref = safeRef(carry.ref);
  if (plan) back.searchParams.set("plan", plan);
  if (seats !== null) back.searchParams.set("seats", String(seats));
  if (ref) back.searchParams.set("ref", ref);
  if (next) back.searchParams.set("next", next);
  return apiHref(`/oauth/${provider}/start?return_to=${encodeURIComponent(back.href)}`);
}

export function startOAuth(
  provider: OAuthProvider,
  next?: string,
  options?: {
    plan?: string;
    seats?: number | null;
    ref?: string | null;
    source?: "signup" | "login";
    termsAccepted?: boolean;
  },
): void {
  rememberOAuthProvider(provider);
  const plan = safePlan(options?.plan) ?? undefined;
  const seats = safeSeats(options?.seats) ?? undefined;
  const ref = safeRef(options?.ref) ?? readReferralCode() ?? undefined;
  const safeNextPath = safeNext(next) ?? undefined;
  saveAuthHandoff({
    plan,
    seats,
    ref,
    next: safeNextPath,
    source: options?.source,
    ...(options?.termsAccepted
      ? {
          termsAccepted: true,
          termsVersion: LEGAL_TERMS_VERSION,
          privacyVersion: LEGAL_PRIVACY_VERSION,
        }
      : {}),
  });
  window.location.assign(
    oauthStartUrl(provider, window.location.origin, { next: safeNextPath, plan, seats, ref }),
  );
}

/** Routes answer 404 OAUTH_DISABLED while the flag is off; 401 means on, no pending sign-in. */
export async function oauthEnabled(): Promise<boolean> {
  try {
    await requestJson("/oauth/github/workspaces", { auth: false });
    return true;
  } catch (error) {
    return error instanceof ApiError && error.status !== 404 && error.status < 500;
  }
}

export interface OAuthWorkspaces {
  link_required: boolean;
  display_name?: string | null;
  workspaces: Array<{ id: string; name: string; status: string }>;
  can_create: boolean;
}

export interface OAuthSessionResponse {
  workspace_id: string;
  session_id: string;
  token: string;
  expires_at: string;
  token_type: string;
  auth_mode?: "cookie" | "bearer";
  totp_required?: boolean;
  workspace?: { id: string; name: string };
  linked?: boolean;
}

export interface AuthMeResponse {
  org_id: string;
  expires_at: string;
  totp_required: boolean;
  user: SessionUser;
  workspaces: WorkspaceSummary[];
}

/** Restores non-secret console session metadata from the HttpOnly cookie session via `GET /auth/me`. */
export async function hydrateSessionFromCookie(): Promise<StoredSession | null> {
  try {
    const res = await requestJson<AuthMeResponse>("/auth/me", {
      auth: false,
      credentials: "include",
    });
    if (
      !res ||
      typeof res.org_id !== "string" ||
      !res.expires_at ||
      !res.user ||
      typeof res.user.id !== "string" ||
      !res.user.id ||
      !Array.isArray(res.workspaces)
    ) {
      return null;
    }
    const existing = getStoredSession();
    const hydrated: StoredSession = {
      orgId: res.org_id,
      token: existing?.orgId === res.org_id ? existing.token : "",
      expiresAt: res.expires_at,
      totpRequired: res.totp_required === true,
      user: res.user,
      workspaces: res.workspaces.map((w) => ({
        ...w,
        slug: w.slug || slugify(w.name) || w.id,
        role: w.role === "owner" ? "owner" : w.role === "admin" ? "admin" : "member",
      })),
    };
    saveSession(hydrated);
    return hydrated;
  } catch {
    return null;
  }
}

export function listOAuthWorkspaces(provider: OAuthProvider) {
  return requestJson<OAuthWorkspaces>(`/oauth/${provider}/workspaces`, {
    auth: false,
    credentials: "include",
  });
}

/** Adopt an issued workspace session (cookie-mode or in-memory bearer), enriching metadata via `/auth/me` or `/orgs/:id/me`. */
async function adoptSession(
  issued: { token?: string; expires_at: string; session_id?: string; totp_required?: boolean },
  orgId: string,
  provider: SessionUser["provider"],
  fallbackName?: string,
): Promise<void> {
  const token = issued.token ?? "";
  const totpRequired = issued.totp_required === true;
  saveSession({
    orgId,
    token,
    expiresAt: issued.expires_at,
    totpRequired,
    user: { id: "", email: "", display_name: fallbackName ?? "Owner", provider },
    workspaces: [
      {
        id: orgId,
        name: fallbackName ?? "Workspace",
        slug: orgId,
        status: "active",
        role: "owner",
      },
    ],
  });
  if (totpRequired || !token) {
    const hydrated = await hydrateSessionFromCookie();
    if (hydrated) return;
    if (totpRequired) return;
  }
  try {
    const me = await fetchMe(orgId);
    saveSession({
      orgId,
      token,
      expiresAt: issued.expires_at,
      totpRequired: false,
      user: { id: me.user_id, email: "", display_name: me.display_name, provider },
      workspaces: [
        {
          id: me.organization.id,
          name: me.organization.name,
          slug: slugify(me.organization.name) || me.organization.id,
          status: me.organization.status,
          role: me.owner ? "owner" : "member",
        },
      ],
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401 && error.code === "TOTP_REQUIRED") {
      notifyTotpRequired();
      return;
    }
    clearSession();
    throw error;
  }
}

export async function createOAuthSession(provider: OAuthProvider, workspaceId: string) {
  const issued = await requestJson<OAuthSessionResponse>(`/oauth/${provider}/session`, {
    method: "POST",
    auth: false,
    credentials: "include",
    body: { workspace_id: workspaceId },
  });
  await adoptSession(issued, issued.workspace_id, provider, issued.workspace?.name);
  return issued;
}

/** First (or additional, up to `max_workspaces_per_user`) workspace for an OAuth identity. */
export async function createOAuthWorkspace(
  provider: OAuthProvider | null,
  name: string,
  options?: {
    terms_accepted?: boolean;
    terms_version?: string;
    privacy_version?: string;
    source?: string;
    ref_code?: string | null;
  },
) {
  const p = provider ?? rememberedOAuthProvider();
  if (!p) throw new ApiError(401, "OAUTH_SESSION_REQUIRED", "Sign in again to create a workspace.");
  const handoff = readAuthHandoff();
  const termsAccepted = options?.terms_accepted ?? handoff?.termsAccepted === true;
  const source = options?.source ?? handoff?.source;
  const refCode = safeRef(options?.ref_code ?? handoff?.ref ?? readReferralCode());
  const issued = await requestJson<OAuthSessionResponse>(`/oauth/${p}/workspace`, {
    method: "POST",
    auth: false,
    credentials: "include",
    body: {
      name,
      ...(source ? { source } : {}),
      ...(termsAccepted
        ? {
            terms_accepted: true,
            terms_version: options?.terms_version ?? handoff?.termsVersion ?? LEGAL_TERMS_VERSION,
            privacy_version:
              options?.privacy_version ?? handoff?.privacyVersion ?? LEGAL_PRIVACY_VERSION,
          }
        : {}),
      ...(refCode ? { ref_code: refCode } : {}),
    },
  });
  clearAuthHandoff();
  await adoptSession(issued, issued.workspace_id, p, issued.workspace?.name ?? name);
  return issued;
}

/** Explicitly links a pending OAuth identity to the caller's signed-in Kumiro workspace. */
export async function linkOAuthAccount(provider: OAuthProvider, workspaceId: string) {
  const issued = await requestJson<OAuthSessionResponse>(`/oauth/${provider}/link`, {
    method: "POST",
    auth: true,
    credentials: "include",
    body: { workspace_id: workspaceId },
  });
  await adoptSession(issued, issued.workspace_id, provider, issued.workspace?.name);
  return issued;
}

export { rememberedOAuthProvider };

/* ---------- Session facade ---------- */

export { getSession } from "./session-probe";

/** Issues a fresh org-scoped human session for another workspace owned/joined by the user. */
export async function switchWorkspaceSession(
  workspaceId: string,
): Promise<{ workspaceId: string }> {
  const s = getStoredSession();
  if (!s) throw new ApiError(401, "SESSION_INVALID", "Sign in before switching workspaces.");
  if (s.orgId === workspaceId) return { workspaceId };
  const issued = await requestJson<{
    workspace_id: string;
    session_id: string;
    token?: string;
    expires_at: string;
  }>("/auth/switch-workspace", {
    method: "POST",
    body: { from_org_id: s.orgId, workspace_id: workspaceId },
  });
  saveSession({
    ...s,
    orgId: issued.workspace_id,
    token: issued.token ?? "",
    expiresAt: issued.expires_at,
  });
  return { workspaceId: issued.workspace_id };
}

/** Deprecated no-op kept for backwards compatibility; use switchWorkspaceSession instead. */
export function setActiveWorkspace(workspaceId: string): void {
  void workspaceId;
}

export async function logout(): Promise<void> {
  const s = getStoredSession();
  if (s?.token) {
    try {
      await requestJson(`/orgs/${encodeURIComponent(s.orgId)}/human-sessions/current`, {
        method: "DELETE",
      });
    } catch {
      // The local session is dropped either way.
    }
  }
  try {
    await requestJson("/auth/logout", { method: "POST", auth: false, credentials: "include" });
  } catch {
    // Best-effort cookie clear & session family revocation.
  }
  clearAuthHandoff();
  clearSession();
}

export class FeatureUnavailableError extends ApiError {
  constructor(message: string) {
    super(501, "NOT_AVAILABLE", message);
  }
}

export async function startCheckout(
  planId: string,
  seats?: number,
): Promise<{ checkoutUrl: string; planCode: string }> {
  const s = getStoredSession();
  if (!s) throw new ApiError(401, "SESSION_INVALID", "Not signed in.");
  const checkoutUrl = await startBillingCheckout(s.orgId, planId, seats);
  return { checkoutUrl, planCode: planId };
}

/* ---------- Console views over existing API routes ---------- */

function slugify(v: string): string {
  return v
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** `GET /orgs/{org}/audit` (authorization log + GitHub actions), newest first. */
export async function listAuditEntries(orgId: string): Promise<AuditEntry[]> {
  const res = await requestJson<{
    items?: Array<Record<string, string | number | null>>;
    github_merges?: Array<Record<string, string | number | null>>;
    github_repo_actions?: Array<Record<string, string | number | null>>;
  }>(`/orgs/${encodeURIComponent(orgId)}/audit?limit=50`);
  const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));
  const actor = (v: unknown): AuditEntry["actor_type"] =>
    v === "human" ? "human" : v === "employee" || v === "agent" ? "agent" : "system";
  const entries: AuditEntry[] = [
    ...(res.items ?? []).map((r) => ({
      id: text(r.event_id),
      timestamp: text(r.occurred_at),
      actor_type: actor(r.actor_type),
      actor_name: text(r.actor_id),
      action: text(r.type),
      target: [text(r.subject_type), text(r.subject_id)].filter(Boolean).join(" · "),
      outcome: (/deny|denied|block/i.test(text(r.authorization_decision))
        ? "blocked"
        : "allowed") as AuditEntry["outcome"],
      metadata: text(r.policy_version) ? `policy ${text(r.policy_version)}` : "",
    })),
    ...(res.github_repo_actions ?? []).map((r) => ({
      id: text(r.event_id),
      timestamp: text(r.occurred_at),
      actor_type: actor(r.actor_type),
      actor_name: text(r.actor_id),
      action: `github.${text(r.action)}`,
      target: text(r.repo_full_name),
      outcome: "allowed" as const,
      metadata: "",
    })),
    ...(res.github_merges ?? []).map((r) => ({
      id: text(r.event_id),
      timestamp: text(r.occurred_at),
      actor_type: actor(r.actor_type),
      actor_name: text(r.actor_id),
      action: "github.pr.merged",
      target: `${text(r.repo_full_name)}#${text(r.pr_number)}`,
      outcome: "allowed" as const,
      metadata: text(r.head_sha).slice(0, 12),
    })),
  ];
  return entries.sort((a, b) =>
    a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0,
  );
}

/** Invoices live in the Dodo customer portal; the console links there instead. */
export async function listInvoices(orgId: string): Promise<Invoice[]> {
  void orgId;
  return [];
}

export type TeamMemberRole = "owner" | "admin" | "billing" | "member" | "guest";

export interface TeamMember {
  user_id: string;
  display_name: string;
  email: string;
  role: TeamMemberRole | "viewer";
  status: string;
  is_primary_owner?: boolean;
  invited_by_user_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface TeamInvite {
  invite_id: string;
  org_id: string;
  email: string | null;
  role: TeamMemberRole | "viewer";
  status: string;
  invited_by_user_id?: string;
  expires_at: string;
  created_at: string;
  invite_token?: string;
}

export interface TeamSeatUsage {
  used: number;
  active: number;
  pending: number;
  limit: number | null;
}

export interface WorkspaceTeamResponse {
  members: TeamMember[];
  invites: TeamInvite[];
  seats: TeamSeatUsage | null;
  canManageInvites: boolean;
}

export interface InviteMemberResponse {
  invite_id: string;
  org_id: string;
  role: TeamMemberRole | "viewer";
  status: string;
  invite_token: string;
  expires_at: string;
  email_queued?: boolean;
}

export interface InvitePreviewResponse {
  org_name: string;
  role: TeamMemberRole | "viewer";
  expires_at: string;
  status: "pending" | "accepted" | "revoked" | "expired";
}

export interface AcceptInviteResponse {
  ok: boolean;
  org_id: string;
  org_name: string;
  role: TeamMemberRole | "viewer";
  user_id?: string;
  status?: string;
}

function toLegacyWorkspaceRole(role: string): WorkspaceMember["role"] {
  if (role === "owner") return "owner";
  if (role === "admin") return "admin";
  return "reviewer";
}

/** Lists pending invitations for a workspace (`GET /v1/orgs/:orgId/invites`). */
export async function listWorkspaceInvites(orgId: string): Promise<TeamInvite[]> {
  const res = await requestJson<{ invites?: TeamInvite[] }>(
    `/v1/orgs/${encodeURIComponent(orgId)}/invites`,
  );
  return Array.isArray(res.invites) ? res.invites : [];
}

/** Lists full workspace members, pending invitations (when permitted), and seat usage. */
export async function listWorkspaceTeam(orgId: string): Promise<WorkspaceTeamResponse> {
  const encoded = encodeURIComponent(orgId);
  const [membersRes, invitesResult] = await Promise.all([
    requestJson<{ members?: TeamMember[]; seats?: TeamSeatUsage }>(`/v1/orgs/${encoded}/members`),
    requestJson<{ invites?: TeamInvite[] }>(`/v1/orgs/${encoded}/invites`).then(
      (data) => ({ ok: true as const, invites: Array.isArray(data.invites) ? data.invites : [] }),
      (err: unknown) => {
        if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
          return { ok: false as const, invites: [] as TeamInvite[] };
        }
        throw err;
      },
    ),
  ]);
  return {
    members: Array.isArray(membersRes.members) ? membersRes.members : [],
    invites: invitesResult.invites,
    seats: membersRes.seats ?? null,
    canManageInvites: invitesResult.ok,
  };
}

/** Lists active members and pending invitations in the compact `WorkspaceMember[]` shape. */
export async function listWorkspaceMembers(orgId: string): Promise<WorkspaceMember[]> {
  const { members, invites } = await listWorkspaceTeam(orgId);
  const activeMembers: WorkspaceMember[] = members
    .filter((m) => m.status !== "removed")
    .map((m) => ({
      id: m.user_id,
      name: m.display_name,
      email: m.email ?? "",
      role: toLegacyWorkspaceRole(m.role),
      status: "active",
    }));
  const pendingInvites: WorkspaceMember[] = invites.map((inv) => ({
    id: inv.invite_id,
    name: inv.email ?? "Pending invite",
    email: inv.email ?? "",
    role: toLegacyWorkspaceRole(inv.role),
    status: "invited",
  }));
  return [...activeMembers, ...pendingInvites];
}

/** Creates an email workspace invitation (`POST /v1/orgs/:orgId/invites`). */
export function inviteWorkspaceMember(
  orgId: string,
  input: { email: string; role: TeamMemberRole | "viewer" },
): Promise<InviteMemberResponse> {
  return requestJson<InviteMemberResponse>(`/v1/orgs/${encodeURIComponent(orgId)}/invites`, {
    method: "POST",
    body: { email: input.email, role: input.role },
  });
}

/** Revokes a pending workspace invitation (`DELETE /v1/orgs/:orgId/invites/:inviteId`). */
export function revokeWorkspaceInvite(
  orgId: string,
  inviteId: string,
): Promise<{ ok: boolean; invite_id: string; org_id: string; status: string }> {
  return requestJson<{ ok: boolean; invite_id: string; org_id: string; status: string }>(
    `/v1/orgs/${encodeURIComponent(orgId)}/invites/${encodeURIComponent(inviteId)}`,
    { method: "DELETE" },
  );
}

/** Updates an active workspace member's role (`PATCH /v1/orgs/:orgId/members/:userId`). */
export function updateWorkspaceMemberRole(
  orgId: string,
  userId: string,
  role: TeamMemberRole,
): Promise<{ ok: boolean; org_id: string; user_id: string; role: TeamMemberRole; status: string }> {
  return requestJson<{
    ok: boolean;
    org_id: string;
    user_id: string;
    role: TeamMemberRole;
    status: string;
  }>(`/v1/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    body: { role },
  });
}

/** Removes a workspace member (`DELETE /v1/orgs/:orgId/members/:userId`). */
export function removeWorkspaceMember(
  orgId: string,
  userId: string,
): Promise<{ ok: boolean; org_id: string; user_id: string; status: string }> {
  return requestJson<{ ok: boolean; org_id: string; user_id: string; status: string }>(
    `/v1/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

/** Previews a workspace invitation token without leaking inviter emails or member lists. */
export function previewInvite(token: string): Promise<InvitePreviewResponse> {
  return requestJson<InvitePreviewResponse>(
    `/v1/invites/preview?token=${encodeURIComponent(token)}`,
    { auth: false },
  );
}

/** Accepts a pending workspace invitation for the currently authenticated user. */
export function acceptInvite(token: string): Promise<AcceptInviteResponse> {
  return requestJson<AcceptInviteResponse>("/v1/invites/accept", {
    method: "POST",
    body: { invite_token: token },
  });
}

/** Agents authenticate with one-time join codes; long-lived MCP tokens are not issued. */
export async function listMcpTokens(orgId: string): Promise<McpToken[]> {
  void orgId;
  return [];
}

export async function createMcpToken(
  orgId: string,
  label: string,
  scopes: string[],
): Promise<{ token: McpToken; secret: string }> {
  void orgId;
  void label;
  void scopes;
  throw new FeatureUnavailableError("Use a one-time join code to connect an agent.");
}

export async function revokeMcpToken(orgId: string, tokenId: string): Promise<void> {
  void orgId;
  void tokenId;
  throw new FeatureUnavailableError("Use a one-time join code to connect an agent.");
}

/** Active runtime sessions per agent (`GET /orgs/{org}/employees/{id}/sessions`). */
export async function listAgentSessions(orgId: string): Promise<AgentSession[]> {
  const employees = await listEmployees(orgId);
  const lists = await Promise.all(
    employees.items.map(async (e) => {
      try {
        const res = await requestJson<{
          sessions: Array<{ id: string; issued_at: string; expires_at: string }>;
        }>(entityPath(orgId, "employees", e.id) + "/sessions");
        return res.sessions.map((s) => ({
          id: s.id,
          employee_id: e.id,
          client: e.display_name,
          room_id: "",
          connected_at: s.issued_at,
          scopes: [] as string[],
        }));
      } catch {
        return [];
      }
    }),
  );
  return lists.flat();
}

export async function suspendEmployee(orgId: string, employeeId: string): Promise<void> {
  await requestJson(entityPath(orgId, "employees", employeeId) + "/suspension", {
    method: "POST",
    body: {},
    idempotencyKey: makeIdempotencyKey("suspend"),
  });
}

export async function listNotifications(orgId: string): Promise<ConsoleNotification[]> {
  void orgId;
  return [];
}

export async function markAllNotificationsRead(orgId: string): Promise<void> {
  void orgId;
}

export async function updateWorkspaceProfile(
  orgId: string,
  name: string,
  slug: string,
): Promise<WorkspaceSummary> {
  void slug;
  const res = await requestJson<{ id: string; name: string }>(
    `/orgs/${encodeURIComponent(orgId)}/profile`,
    { method: "POST", body: { name: name.trim() }, idempotencyKey: makeIdempotencyKey("profile") },
  );
  const s = getStoredSession();
  const summary: WorkspaceSummary = {
    id: res.id,
    name: res.name,
    slug: slugify(res.name) || res.id,
    status: "active",
    role: "owner",
  };
  if (s && s.orgId === orgId)
    saveSession({ ...s, workspaces: s.workspaces.map((w) => (w.id === orgId ? summary : w)) });
  return summary;
}

export async function deleteWorkspace(orgId: string): Promise<void> {
  void orgId;
  throw new FeatureUnavailableError("Contact support to delete a workspace.");
}

interface HydratedTaskListItem extends TaskListItem {
  objective?: string;
  creator_type?: string;
  creator_id?: string;
  completion_policy?: string;
  human_review_required?: number;
  created_at?: string;
  work_kind?: "coding" | "media" | "support";
  typed_handoff_required?: boolean;
  artifact_expectation?: "reviewed_code" | "approved_media_file" | "support_draft_only";
  artifact_handoff?: TaskDetailResponse["task"]["artifact_handoff"];
  artifacts?: TaskDetailResponse["artifacts"];
  approvals?: TaskDetailResponse["approvals"];
  reviews?: TaskDetailResponse["reviews"];
  dependencies?: string[];
}

function toTaskDetailResponse(item: HydratedTaskListItem): TaskDetailResponse {
  return {
    task: {
      id: item.id,
      title: item.title,
      objective: item.objective ?? "",
      state: item.state,
      creator_type: item.creator_type ?? "",
      creator_id: item.creator_id ?? "",
      assignee_id: item.assignee_id ?? null,
      room_id: item.room_id ?? null,
      completion_policy: item.completion_policy ?? "",
      handoff_count: item.handoff_count ?? 0,
      human_review_required: item.human_review_required ?? 0,
      pause_reason: item.pause_reason ?? null,
      created_at: item.created_at ?? item.updated_at ?? "",
      updated_at: item.updated_at ?? "",
      ...(item.work_kind !== undefined ? { work_kind: item.work_kind } : {}),
      ...(item.typed_handoff_required !== undefined
        ? { typed_handoff_required: item.typed_handoff_required }
        : {}),
      ...(item.artifact_expectation !== undefined
        ? { artifact_expectation: item.artifact_expectation }
        : {}),
      ...(item.artifact_handoff !== undefined ? { artifact_handoff: item.artifact_handoff } : {}),
    },
    dependencies: Array.isArray(item.dependencies) ? item.dependencies : [],
    artifacts: item.artifacts ?? [],
    reviews: Array.isArray(item.reviews) ? item.reviews : [],
    approvals: Array.isArray(item.approvals) ? item.approvals : [],
  };
}

/** Task details for the PR and approval views (single batched request, at most 50). */
export async function listAllTaskDetails(orgId: string): Promise<TaskDetailResponse[]> {
  const list = await requestJson<{ items: HydratedTaskListItem[]; next_cursor: string | null }>(
    `/orgs/${encodeURIComponent(orgId)}/tasks?limit=50&include=artifacts,approvals,details`,
  );
  const items = Array.isArray(list.items) ? list.items : [];
  if (items.every((item) => item.artifacts !== undefined)) {
    return items.map(toTaskDetailResponse);
  }
  const details = await Promise.all(
    items.map((item) =>
      item.artifacts !== undefined
        ? Promise.resolve(toTaskDetailResponse(item))
        : getTask(orgId, item.id).catch(() => null),
    ),
  );
  return details.filter((d): d is TaskDetailResponse => d !== null);
}

/* ---------- Room events ---------- */

export interface RawRoomEvent {
  v?: number;
  type: string;
  event_id: string;
  seq: number;
  data?: Record<string, string | number | boolean | null>;
}

export function normalizeRoomEvent(raw: RawRoomEvent, roomId: string): RoomEvent {
  const data = raw.data ?? {};
  const s = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const actorType = s(data.actor_type) ?? s(data.sender_type);
  return {
    id: raw.event_id,
    seq: raw.seq,
    room_id: roomId,
    type: raw.type,
    actor_type:
      actorType === "human"
        ? "human"
        : actorType === "employee" || actorType === "agent" || s(data.employee_id)
          ? "agent"
          : "system",
    actor_id: s(data.actor_id) ?? s(data.sender_id) ?? s(data.employee_id) ?? "",
    actor_name: s(data.actor_name) ?? s(data.display_name),
    body: s(data.body),
    payload: data,
    created_at: s(data.created_at) ?? s(data.sent_at) ?? s(data.occurred_at) ?? "",
  };
}

/* ---------- Agent join codes ---------- */

const PREFERRED_JOIN_SCOPES = [
  "room.read",
  "room.message.send",
  "task.read",
  "task.accept",
  "task.create",
  "artifact.read",
  "artifact.create",
  "artifact.review",
  "task.assign",
  "artifact.modify",
  "artifact.approve",
  "security.audit",
  "security.approve",
  "task.cancel",
] as const;

/** Scopes a join code may request: the preferred set, limited to what the agent holds. */
export function joinScopes(held: readonly string[]): string[] {
  const allowed = new Set(held);
  return PREFERRED_JOIN_SCOPES.filter((scope) => allowed.has(scope)).slice(0, 8);
}

/** One-time join code (10 min) for an agent, scoped to the permissions its role grants. */
export async function issueAgentJoinCode(orgId: string, employeeId: string) {
  const detail = await getEmployee(orgId, employeeId);
  const scopes = joinScopes(detail.permissions);
  return issueJoinCode(orgId, employeeId, scopes.length ? scopes : ["room.read"], 600);
}

/** Single-header Scoped Bot PAT (kmr_bot_*) for MCP, REST v1, and A2A clients. */
export async function issueAgentBotPat(
  orgId: string,
  employeeId: string,
  name = "Room Agent Token",
  expiresInDays = 90,
) {
  const detail = await getEmployee(orgId, employeeId);
  const scopes = joinScopes(detail.permissions);
  return requestJson<{
    id: string;
    employee_id: string;
    name: string;
    token: string;
    token_prefix: string;
    scopes: string[];
    expires_at: string;
    created_at: string;
  }>(`/orgs/${encodeURIComponent(orgId)}/tokens`, {
    method: "POST",
    body: {
      employee_id: employeeId,
      name,
      scopes: scopes.length ? scopes : ["room.read"],
      expires_in_days: expiresInDays,
    },
  });
}

/** WebSocket URL for real-time RoomDO stream. */
export function roomSocketUrl(orgId: string, roomId: string): string {
  const httpUrl = apiHref(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/socket`,
  );
  return httpUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
}

/** Issues a single-use 30s RoomDO WebSocket ticket for cookie-authenticated sessions (M1/T019). */
export async function issueRoomSocketTicket(orgId: string, roomId: string): Promise<string> {
  const res = await requestJson<{ ticket: string; expires_at: string }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/socket-ticket`,
    { method: "POST" },
  );
  return res.ticket;
}

export interface RoomMemoryEntry {
  key: string;
  value: string;
  updated_at?: string;
  updated_by?: string;
}

export async function listRoomMemoryEntries(
  orgId: string,
  roomId: string,
): Promise<RoomMemoryEntry[]> {
  try {
    const res = await requestJson<{
      entries?: RoomMemoryEntry[];
      memory?: RoomMemoryEntry[];
      items?: RoomMemoryEntry[];
    }>(`/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/memory`);
    return res.entries ?? res.memory ?? res.items ?? [];
  } catch {
    return [];
  }
}

/* ---------- Wave 5: Bot Templates, Quick-Connect & Daily Playbooks ---------- */

export type GatewayProtocol = "mcp" | "acp" | "a2a" | "rest" | "webhook" | "ws";

export interface BotTemplateItem {
  id: string;
  name: string;
  category: "coding" | "daily_work" | "universal";
  tagline: string;
  description: string;
  defaultRole: string;
  recommendedScopes: string[];
  defaultProtocol: GatewayProtocol;
  supportedProtocols: GatewayProtocol[];
  capabilities: string[];
}

export interface RoomPlaybookItem {
  id: string;
  name: string;
  category: "daily_work" | "engineering";
  description: string;
  recommendedTemplates: string[];
  announcement: string;
  steps: Array<{ key: string; title: string; objective: string; dependsOnKeys: string[] }>;
}

export interface QuickConnectBotResponse {
  template_id: string;
  employee: { id: string; display_name: string; status: string; role: string };
  room_id: string | null;
  token_id: string;
  token: string;
  token_prefix: string;
  scopes: string[];
  expires_at: string;
  protocol: GatewayProtocol;
  connection: {
    protocol: string;
    endpoint: string;
    auth_header: string;
    mcp_json?: string;
    acp_config?: Record<string, unknown>;
    a2a_agent_card_url?: string;
    rest_openapi_url?: string;
    ws_stream_url?: string;
    webhook_endpoint?: string;
  };
}

export function listBotTemplates(category?: "coding" | "daily_work" | "universal") {
  const qs = category ? `?category=${encodeURIComponent(category)}` : "";
  return requestJson<{ templates: BotTemplateItem[] }>(`/v1/bot-templates${qs}`, { auth: false });
}

export function quickConnectBot(
  orgId: string,
  input: {
    template_id: string;
    display_name?: string;
    room_id?: string | null;
    protocol?: GatewayProtocol;
    expires_in_days?: number;
  },
) {
  return requestJson<QuickConnectBotResponse>(
    `/v1/orgs/${encodeURIComponent(orgId)}/bots/quick-connect`,
    {
      method: "POST",
      body: input,
    },
  );
}

export function listPlaybooks(category?: "daily_work" | "engineering") {
  const qs = category ? `?category=${encodeURIComponent(category)}` : "";
  return requestJson<{ playbooks: RoomPlaybookItem[] }>(`/v1/playbooks${qs}`, { auth: false });
}

export function runRoomPlaybook(
  orgId: string,
  roomId: string,
  playbookId: string,
  context?: string,
) {
  return requestJson<{
    playbook_id: string;
    playbook_name: string;
    room_id: string;
    tasks: Array<{ key: string; task_id: string; title: string; state: string }>;
    announcement_seq: number | null;
  }>(
    `/v1/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/playbooks/${encodeURIComponent(playbookId)}/run`,
    {
      method: "POST",
      body: context ? { context } : {},
    },
  );
}

/* ---------- Wave 1 (W1): Immutable Audit, Privacy Lifecycle, 2FA TOTP, Token Rotation ---------- */

export const IMMUTABLE_AUDIT_CATEGORIES = [
  "auth.login",
  "token.issue",
  "token.revoke",
  "token.rotate",
  "role.change",
  "task.approval",
  "data.export",
  "privacy.delete",
  "billing.event",
] as const;

export type ImmutableAuditCategory = (typeof IMMUTABLE_AUDIT_CATEGORIES)[number];

export interface ImmutableAuditEntry {
  id: string;
  org_id: string;
  seq: number;
  prev_hash: string;
  entry_hash: string;
  actor_type: "human" | "employee" | "system";
  actor_id: string;
  category: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata_json: string;
  metadata: Record<string, unknown>;
  ip_hash: string | null;
  created_at: string;
}

export interface ImmutableAuditResponse {
  items: ImmutableAuditEntry[];
  next_cursor: string | null;
  chain_valid?: boolean;
}

function normalizeImmutableAuditEntry(raw: unknown): ImmutableAuditEntry | null {
  const r = obj(raw);
  if (!r) return null;
  const id = str(r.id);
  if (!id) return null;
  const metadataObj = obj(r.metadata);
  const metadataJson =
    typeof r.metadata_json === "string"
      ? r.metadata_json
      : metadataObj
        ? JSON.stringify(metadataObj)
        : "{}";
  let parsedMeta = metadataObj ?? {};
  if (!metadataObj && typeof r.metadata_json === "string") {
    try {
      parsedMeta = obj(JSON.parse(r.metadata_json)) ?? {};
    } catch {
      parsedMeta = {};
    }
  }
  const actorRaw = str(r.actor_type);
  const actor_type: ImmutableAuditEntry["actor_type"] =
    actorRaw === "human" || actorRaw === "employee" ? actorRaw : "system";
  return {
    id,
    org_id: str(r.org_id) ?? "",
    seq: num(r.seq) ?? 0,
    prev_hash: str(r.prev_hash) ?? "",
    entry_hash: str(r.entry_hash) ?? "",
    actor_type,
    actor_id: str(r.actor_id) ?? "",
    category: str(r.category) ?? "",
    action: str(r.action) ?? "",
    target_type: str(r.target_type),
    target_id: str(r.target_id),
    metadata_json: metadataJson,
    metadata: parsedMeta,
    ip_hash: str(r.ip_hash),
    created_at: str(r.created_at) ?? "",
  };
}

export async function listImmutableAuditLogs(
  orgId: string,
  options: { category?: string; limit?: number; after?: string } = {},
): Promise<ImmutableAuditResponse> {
  const params = new URLSearchParams();
  if (options.category && options.category !== "all") params.set("category", options.category);
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  if (options.after) params.set("after", options.after);
  const qs = params.toString();
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/immutable-audit${qs ? `?${qs}` : ""}`,
  );
  const rawList = Array.isArray(res.events)
    ? res.events
    : Array.isArray(res.items)
      ? res.items
      : Array.isArray(res.entries)
        ? res.entries
        : Array.isArray(res.logs)
          ? res.logs
          : [];
  return {
    items: rawList
      .map(normalizeImmutableAuditEntry)
      .filter((item): item is ImmutableAuditEntry => item !== null),
    next_cursor: str(res.next_cursor),
    chain_valid: typeof res.chain_valid === "boolean" ? res.chain_valid : undefined,
  };
}

export async function exportImmutableAuditCsv(
  orgId: string,
  options: { category?: string; limit?: number } = {},
): Promise<{ filename: string; csv: string }> {
  const human = getHuman();
  if (!human) {
    throw new ApiError(401, "SESSION_INVALID", "Not signed in.");
  }
  const params = new URLSearchParams({ format: "csv" });
  if (options.category && options.category !== "all") params.set("category", options.category);
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  const headers: Record<string, string> = { accept: "text/csv, application/json" };
  if (human.token) headers.authorization = `Bearer ${human.token}`;
  const response = await fetch(
    apiHref(`/orgs/${encodeURIComponent(orgId)}/immutable-audit?${params.toString()}`),
    {
      credentials: "include",
      headers,
    },
  );
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const errObj =
    parsed && typeof parsed === "object" && "error" in parsed
      ? (parsed as { error?: { code?: string; message?: string; reasons?: unknown } }).error
      : undefined;
  if (response.status === 401) {
    if (errObj?.code === "TOTP_REQUIRED") {
      notifyTotpRequired();
    } else {
      notifyUnauthorized();
    }
  }
  if (!response.ok) {
    const reasons = Array.isArray(errObj?.reasons)
      ? errObj.reasons.filter((item): item is string => typeof item === "string")
      : [];
    throw new ApiError(
      response.status,
      errObj?.code ?? "REQUEST_FAILED",
      errObj?.message ?? `Request failed (${response.status})`,
      reasons,
    );
  }
  const disposition = response.headers.get("content-disposition") ?? "";
  const match = /filename="?([A-Za-z0-9_.-]+)"?/i.exec(disposition);
  return {
    filename: match?.[1] ?? `kumiro-immutable-audit-${orgId}.csv`,
    csv: text,
  };
}

export interface OrgPrivacyPolicy {
  org_id: string;
  message_retention_days: number;
  audit_retention_days: number;
  deletion_status?: string | null;
  deletion_requested_at: string | null;
  deletion_scheduled_for: string | null;
  deletion_cancelled_at: string | null;
  can_execute?: boolean;
  requested_by_user_id: string | null;
  updated_at: string;
}

export interface OrgDeletionExecuteResponse {
  ok: boolean;
  org_id: string;
  status: string;
  deletion_status: string;
  deleted_at: string | null;
}

export interface OrgDataExportRecord {
  id: string;
  org_id: string;
  requested_by_user_id: string;
  format: "json" | "bundle";
  status: "ready" | "expired";
  manifest_json: string;
  manifest: Record<string, unknown>;
  sha256: string;
  created_at: string;
  expires_at: string;
  data?: unknown;
}

const PRIVACY_RETENTION_PRESENCE = new WeakMap<
  OrgPrivacyPolicy,
  { hasMessageRetention: boolean; hasAuditRetention: boolean }
>();

function normalizePrivacyPolicy(raw: unknown, fallbackOrgId: string): OrgPrivacyPolicy {
  const root = obj(raw) ?? {};
  const r = obj(root.policy) ?? obj(root.retention) ?? root;
  const rawMsgDays = num(r.message_retention_days);
  const rawAuditDays = num(r.audit_retention_days);
  const scheduledFor = str(r.deletion_scheduled_for);
  const cancelledAt = str(r.deletion_cancelled_at);
  const executedAt = str(r.deletion_executed_at) ?? str(r.deleted_at);
  const rawStatus = str(r.deletion_status) ?? str(r.status);
  const deletionStatus =
    rawStatus === "pending_deletion" || rawStatus === "scheduled"
      ? "pending_deletion"
      : rawStatus
        ? rawStatus
        : executedAt
          ? "deleted"
          : scheduledFor && !cancelledAt
            ? "pending_deletion"
            : null;
  const canExecuteRaw =
    typeof r.can_execute === "boolean"
      ? r.can_execute
      : typeof root.can_execute === "boolean"
        ? root.can_execute
        : undefined;
  const policy: OrgPrivacyPolicy = {
    org_id: str(r.org_id) ?? fallbackOrgId,
    message_retention_days: rawMsgDays ?? 365,
    audit_retention_days: rawAuditDays ?? 365,
    deletion_status: deletionStatus,
    deletion_requested_at: str(r.deletion_requested_at),
    deletion_scheduled_for: scheduledFor,
    deletion_cancelled_at: cancelledAt,
    ...(canExecuteRaw !== undefined ? { can_execute: canExecuteRaw } : {}),
    requested_by_user_id: str(r.requested_by_user_id),
    updated_at: str(r.updated_at) ?? "",
  };
  PRIVACY_RETENTION_PRESENCE.set(policy, {
    hasMessageRetention: rawMsgDays !== null,
    hasAuditRetention: rawAuditDays !== null,
  });
  return policy;
}

export function mergePrivacyPolicy(
  existing: OrgPrivacyPolicy | null,
  incoming: Partial<OrgPrivacyPolicy> & Pick<OrgPrivacyPolicy, "org_id">,
): OrgPrivacyPolicy {
  const presence = PRIVACY_RETENTION_PRESENCE.get(incoming as OrgPrivacyPolicy);
  const hasMsg = presence
    ? presence.hasMessageRetention
    : typeof incoming.message_retention_days === "number";
  const hasAudit = presence
    ? presence.hasAuditRetention
    : typeof incoming.audit_retention_days === "number";
  return {
    org_id: incoming.org_id || existing?.org_id || "",
    message_retention_days: hasMsg
      ? incoming.message_retention_days!
      : (existing?.message_retention_days ?? 365),
    audit_retention_days: hasAudit
      ? incoming.audit_retention_days!
      : (existing?.audit_retention_days ?? 365),
    deletion_status:
      incoming.deletion_status !== undefined
        ? incoming.deletion_status
        : (existing?.deletion_status ?? null),
    deletion_requested_at:
      incoming.deletion_requested_at !== undefined
        ? incoming.deletion_requested_at
        : (existing?.deletion_requested_at ?? null),
    deletion_scheduled_for:
      incoming.deletion_scheduled_for !== undefined
        ? incoming.deletion_scheduled_for
        : (existing?.deletion_scheduled_for ?? null),
    deletion_cancelled_at:
      incoming.deletion_cancelled_at !== undefined
        ? incoming.deletion_cancelled_at
        : (existing?.deletion_cancelled_at ?? null),
    ...(incoming.can_execute !== undefined ? { can_execute: incoming.can_execute } : {}),
    requested_by_user_id:
      incoming.requested_by_user_id !== undefined && incoming.requested_by_user_id !== null
        ? incoming.requested_by_user_id
        : (existing?.requested_by_user_id ?? null),
    updated_at: incoming.updated_at || existing?.updated_at || "",
  };
}

function normalizePrivacyExport(raw: unknown, fallbackOrgId: string): OrgDataExportRecord | null {
  const root = obj(raw);
  if (!root) return null;
  const r = obj(root.export) ?? root;
  const id = str(r.id) ?? str(r.export_id);
  if (!id) return null;
  const manifestObj = obj(r.manifest);
  const manifestJson =
    typeof r.manifest_json === "string"
      ? r.manifest_json
      : manifestObj
        ? JSON.stringify(manifestObj)
        : "{}";
  let parsedManifest = manifestObj ?? {};
  if (!manifestObj && typeof r.manifest_json === "string") {
    try {
      parsedManifest = obj(JSON.parse(r.manifest_json)) ?? {};
    } catch {
      parsedManifest = {};
    }
  }
  return {
    id,
    org_id: str(r.org_id) ?? fallbackOrgId,
    requested_by_user_id: str(r.requested_by_user_id) ?? "",
    format: r.format === "bundle" ? "bundle" : "json",
    status: r.status === "expired" ? "expired" : "ready",
    manifest_json: manifestJson,
    manifest: parsedManifest,
    sha256: str(r.sha256) ?? "",
    created_at: str(r.created_at) ?? "",
    expires_at: str(r.expires_at) ?? "",
    ...(root.data !== undefined
      ? { data: root.data }
      : r.data !== undefined
        ? { data: r.data }
        : {}),
  };
}

export async function getPrivacyRetention(orgId: string): Promise<OrgPrivacyPolicy> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/privacy/retention`,
  );
  return normalizePrivacyPolicy(res, orgId);
}

export async function updatePrivacyRetention(
  orgId: string,
  input: { message_retention_days: number; audit_retention_days: number },
): Promise<OrgPrivacyPolicy> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/privacy/retention`,
    {
      method: "PUT",
      body: input,
      idempotencyKey: makeIdempotencyKey("retention"),
    },
  );
  return normalizePrivacyPolicy(res, orgId);
}

export async function listPrivacyExports(orgId: string): Promise<OrgDataExportRecord[]> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/privacy/exports`,
  );
  const rawList = Array.isArray(res.items)
    ? res.items
    : Array.isArray(res.exports)
      ? res.exports
      : [];
  return rawList
    .map((item) => normalizePrivacyExport(item, orgId))
    .filter((item): item is OrgDataExportRecord => item !== null);
}

export async function requestPrivacyExport(
  orgId: string,
  format: "json" | "bundle" = "json",
): Promise<OrgDataExportRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/privacy/exports`,
    {
      method: "POST",
      body: { format },
      idempotencyKey: makeIdempotencyKey("export"),
    },
  );
  const record = normalizePrivacyExport(res, orgId);
  if (!record) {
    throw new ApiError(502, "INVALID_EXPORT_RESPONSE", "Privacy export response was invalid.");
  }
  return record;
}

export async function requestOrgDeletion(
  orgId: string,
  reason?: string,
): Promise<OrgPrivacyPolicy> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/privacy/deletion-request`,
    {
      method: "POST",
      body: reason ? { reason } : {},
      idempotencyKey: makeIdempotencyKey("delreq"),
    },
  );
  return normalizePrivacyPolicy(res, orgId);
}

export async function cancelOrgDeletion(orgId: string): Promise<OrgPrivacyPolicy> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/privacy/deletion-cancel`,
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("delcancel"),
    },
  );
  return normalizePrivacyPolicy(res, orgId);
}

export async function executeOrgDeletion(orgId: string): Promise<OrgDeletionExecuteResponse> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/privacy/deletion-execute`,
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("delexec"),
    },
  );
  const status = str(res.deletion_status) ?? str(res.status) ?? "deleted";
  return {
    ok: res.ok !== false,
    org_id: str(res.org_id) ?? orgId,
    status,
    deletion_status: status,
    deleted_at: str(res.deleted_at) ?? str(res.deletion_executed_at),
  };
}

export interface TotpStatus {
  enabled: boolean;
  status: "disabled" | "pending" | "active";
  verified_at: string | null;
  recovery_codes_remaining?: number;
}

export interface TotpSetupResponse {
  secret: string;
  otpauth_uri: string;
  recovery_codes?: string[];
}

export interface TotpVerifyResponse {
  enabled: boolean;
  status: "active";
  verified_at: string | null;
  recovery_codes?: string[];
}

export async function getTotpStatus(): Promise<TotpStatus> {
  const res = await requestJson<Record<string, unknown>>("/me/2fa/totp/status");
  const status: TotpStatus["status"] =
    res.status === "active" || res.enabled === true
      ? "active"
      : res.status === "pending"
        ? "pending"
        : "disabled";
  return {
    enabled: status === "active",
    status,
    verified_at: str(res.verified_at),
    ...(num(res.recovery_codes_remaining) !== null
      ? { recovery_codes_remaining: num(res.recovery_codes_remaining)! }
      : {}),
  };
}

export async function setupTotp(issuer = "Kumiro"): Promise<TotpSetupResponse> {
  const res = await requestJson<Record<string, unknown>>("/me/2fa/totp/setup", {
    method: "POST",
    body: { issuer },
    idempotencyKey: makeIdempotencyKey("totpsetup"),
  });
  const secret = str(res.secret) ?? str(res.secret_base32);
  const otpauthUri = str(res.otpauth_uri) ?? str(res.otpauth_url);
  if (!secret || !otpauthUri) {
    throw new ApiError(502, "INVALID_TOTP_SETUP", "2FA setup did not return a secret.");
  }
  const codes = Array.isArray(res.recovery_codes)
    ? res.recovery_codes.filter((c): c is string => typeof c === "string")
    : undefined;
  return {
    secret,
    otpauth_uri: otpauthUri,
    ...(codes ? { recovery_codes: codes } : {}),
  };
}

/** Verifies a 6-digit TOTP code or recovery code for the active cookie/bearer session. */
export async function verifyTotpChallenge(input: {
  code?: string;
  recovery_code?: string;
}): Promise<{ ok: true; verified: true }> {
  const hasStored = Boolean(getHuman());
  const body: Record<string, string> = {};
  if (input.code?.trim()) body.code = input.code.trim();
  if (input.recovery_code?.trim()) body.recovery_code = input.recovery_code.trim();
  await requestJson<Record<string, unknown>>("/me/2fa/totp/verify", {
    method: "POST",
    auth: hasStored,
    credentials: "include",
    body,
    idempotencyKey: makeIdempotencyKey("totpverify"),
  });
  const existing = getStoredSession();
  if (existing) {
    saveSession({ ...existing, totpRequired: false });
  }
  if (!existing || !existing.token) {
    await hydrateSessionFromCookie();
  }
  return { ok: true, verified: true };
}

export async function verifyTotp(code: string): Promise<TotpVerifyResponse> {
  const res = await requestJson<Record<string, unknown>>("/me/2fa/totp/verify", {
    method: "POST",
    body: { code: code.trim() },
    idempotencyKey: makeIdempotencyKey("totpverify"),
  });
  const codes = Array.isArray(res.recovery_codes)
    ? res.recovery_codes.filter((c): c is string => typeof c === "string")
    : undefined;
  return {
    enabled: true,
    status: "active",
    verified_at: str(res.verified_at),
    ...(codes ? { recovery_codes: codes } : {}),
  };
}

export function disableTotp(input: { code?: string; recovery_code?: string }) {
  return requestJson<{ enabled: false; status: "disabled" }>("/me/2fa/totp/disable", {
    method: "POST",
    body: input,
    idempotencyKey: makeIdempotencyKey("totpdisable"),
  });
}

export interface RotateTokenResponse {
  id: string;
  rotated_from_id: string | null;
  employee_id?: string;
  name: string;
  token: string;
  token_prefix: string;
  scopes: string[];
  expires_at: string;
  created_at: string;
}

export function rotateGatewayToken(
  orgId: string,
  tokenId: string,
  expiresInDays?: number,
): Promise<RotateTokenResponse> {
  return requestJson<RotateTokenResponse>(
    `/orgs/${encodeURIComponent(orgId)}/tokens/${encodeURIComponent(tokenId)}/rotate`,
    {
      method: "POST",
      body: expiresInDays !== undefined ? { expires_in_days: expiresInDays } : {},
      idempotencyKey: makeIdempotencyKey("tokrot"),
    },
  );
}
