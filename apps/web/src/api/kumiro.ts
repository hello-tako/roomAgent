import { CONSOLE_BASE } from "../shared/constants";
import { apiHref } from "./origin";
import {
  clearSession,
  getHuman,
  getStoredSession,
  notifyUnauthorized,
  onUnauthorized,
  rememberOAuthProvider,
  rememberedOAuthProvider,
  saveSession,
  subscribeSession,
  type SessionUser,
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
  WorkspaceMember,
  WorkspaceSummary,
};
export { onUnauthorized, subscribeSession };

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
    /** Override fetch credentials mode (defaults to "omit" when `auth === false`, else "include"). */
    credentials?: RequestCredentials;
  } = {},
): Promise<T> {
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
    headers.authorization = `Bearer ${human.token}`;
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
    credentials: options.credentials ?? (options.auth === false ? "omit" : "include"),
    method: options.method ?? "GET",
    headers,
    body: payload,
  });
  if (response.status === 401 && options.auth !== false) {
    notifyUnauthorized();
  }
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const errObj =
      parsed && typeof parsed === "object" && "error" in parsed
        ? (
            parsed as {
              error?: { code?: string; message?: string; reasons?: unknown; details?: unknown };
            }
          ).error
        : undefined;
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
}

export function getRoom(orgId: string, roomId: string) {
  return requestJson<RoomDetailResponse>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}`,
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

export async function listRoomEvents(orgId: string, roomId: string, afterSeq: number) {
  const res = await requestJson<{ head_seq: number; events: RawRoomEvent[] }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/events?after=${afterSeq}`,
  );
  return {
    head_seq: res.head_seq,
    events: (res.events ?? []).map((e) => normalizeRoomEvent(e, roomId)),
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
  const response = await fetch(
    apiHref(`/orgs/${encodeURIComponent(orgId)}/artifacts/${encodeURIComponent(artifactId)}${qs}`),
    { credentials: "include", headers: { authorization: `Bearer ${human.token}` } },
  );
  if (response.status === 401) {
    notifyUnauthorized();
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

/** Only an https URL returned by the API is followed; a return page never grants access. */
function safeRedirect(raw: unknown): string {
  const url = str(raw);
  if (!url) throw new ApiError(502, "BILLING_URL_MISSING", "Billing did not return a link.");
  const parsed = new URL(url);
  if (parsed.protocol !== "https:")
    throw new ApiError(502, "BILLING_URL_INVALID", "Billing returned an unsafe link.");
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

/** Full-page navigation target; the API only accepts a return_to on the console origin. */
export function oauthStartUrl(
  provider: OAuthProvider,
  origin = window.location.origin,
  carry: { next?: string | null; plan?: string | null } = {},
): string {
  const back = new URL(origin + OAUTH_CALLBACK_PATH);
  const next = safeNext(carry.next);
  const plan = safePlan(carry.plan);
  if (plan) back.searchParams.set("plan", plan);
  if (next) back.searchParams.set("next", next);
  return apiHref(`/oauth/${provider}/start?return_to=${encodeURIComponent(back.href)}`);
}

export function startOAuth(
  provider: OAuthProvider,
  next?: string,
  options?: { plan?: string },
): void {
  rememberOAuthProvider(provider);
  window.location.assign(
    oauthStartUrl(provider, window.location.origin, { next, plan: options?.plan }),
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
  workspace?: { id: string; name: string };
  linked?: boolean;
}

export function listOAuthWorkspaces(provider: OAuthProvider) {
  return requestJson<OAuthWorkspaces>(`/oauth/${provider}/workspaces`, {
    auth: false,
    credentials: "include",
  });
}

/** Adopt an issued workspace session: verify it with /me, then keep it for this tab. */
async function adoptSession(
  issued: { token: string; expires_at: string; session_id?: string },
  orgId: string,
  provider: SessionUser["provider"],
  fallbackName?: string,
): Promise<void> {
  saveSession({
    orgId,
    token: issued.token,
    expiresAt: issued.expires_at,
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
  try {
    const me = await fetchMe(orgId);
    saveSession({
      orgId,
      token: issued.token,
      expiresAt: issued.expires_at,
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

/** First workspace for a new OAuth identity (only while `can_create`). */
export async function createOAuthWorkspace(provider: OAuthProvider | null, name: string) {
  const p = provider ?? rememberedOAuthProvider();
  if (!p) throw new ApiError(401, "OAUTH_SESSION_REQUIRED", "Sign in again to create a workspace.");
  const issued = await requestJson<OAuthSessionResponse>(`/oauth/${p}/workspace`, {
    method: "POST",
    auth: false,
    credentials: "include",
    body: { name },
  });
  await adoptSession(issued, issued.workspace_id, p, issued.workspace?.name ?? name);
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
    token: string;
    expires_at: string;
  }>("/auth/switch-workspace", {
    method: "POST",
    body: { from_org_id: s.orgId, workspace_id: workspaceId },
  });
  saveSession({
    ...s,
    orgId: issued.workspace_id,
    token: issued.token,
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
  if (s) {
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
    // Best-effort cookie clear.
  }
  clearSession();
}

export class FeatureUnavailableError extends ApiError {
  constructor(message: string) {
    super(501, "NOT_AVAILABLE", message);
  }
}

/** Email one-time codes are not live yet; the UI hides this path unless VITE_EMAIL_AUTH. */
export async function startEmailOtp(email: string): Promise<{ sent: true }> {
  void email;
  throw new FeatureUnavailableError(
    "Email sign-in is not available yet. Continue with Google or GitHub.",
  );
}

export async function verifyEmailOtp(email: string, code: string): Promise<never> {
  void email;
  void code;
  throw new FeatureUnavailableError(
    "Email sign-in is not available yet. Continue with Google or GitHub.",
  );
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

/** The signed-in owner; member invitations are not available yet. */
export async function listWorkspaceMembers(orgId: string): Promise<WorkspaceMember[]> {
  const me = await fetchMe(orgId);
  return [
    {
      id: me.user_id,
      name: me.display_name,
      email: "",
      role: me.owner ? "owner" : "reviewer",
      status: "active",
    },
  ];
}

export async function inviteWorkspaceMember(
  orgId: string,
  email: string,
  role: WorkspaceMember["role"],
): Promise<WorkspaceMember> {
  void orgId;
  void email;
  void role;
  throw new FeatureUnavailableError("Member invitations are coming soon.");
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

/** Task details for the PR and approval views (one request per task, at most 50). */
export async function listAllTaskDetails(orgId: string): Promise<TaskDetailResponse[]> {
  const list = await listTasks(orgId);
  const details = await Promise.all(list.items.map((t) => getTask(orgId, t.id).catch(() => null)));
  return details.filter((d): d is TaskDetailResponse => d !== null);
}

/* ---------- Room events ---------- */

interface RawRoomEvent {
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
  const response = await fetch(
    apiHref(`/orgs/${encodeURIComponent(orgId)}/immutable-audit?${params.toString()}`),
    {
      credentials: "include",
      headers: {
        authorization: `Bearer ${human.token}`,
        accept: "text/csv, application/json",
      },
    },
  );
  if (response.status === 401) {
    notifyUnauthorized();
  }
  const text = await response.text();
  if (!response.ok) {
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
