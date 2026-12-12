import { apiHref } from "./lib/api-origin";
import type { RoomEvent } from "@ai-company/agent-client";
import { getHuman, notifyUnauthorized } from "./session";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function makeIdempotencyKey(prefix = "web"): string {
  const id = crypto.randomUUID().replaceAll("-", "");
  return `${prefix}_${id}`.slice(0, 48);
}

async function requestJson<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    auth?: boolean;
    idempotencyKey?: string;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.auth !== false) {
    const human = getHuman();
    if (!human) {
      throw new ApiError(401, "SESSION_INVALID", "Not signed in.");
    }
    headers.authorization = `Bearer ${human.token}`;
  }
  if (options.idempotencyKey) {
    headers["x-idempotency-key"] = options.idempotencyKey;
  }
  let payload: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(options.body);
  }
  const response = await fetch(apiHref(path), {
    credentials: "include",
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
        ? (parsed as { error?: { code?: string; message?: string; reasons?: unknown } }).error
        : undefined;
    const reasonsText =
      Array.isArray(errObj?.reasons) && errObj.reasons.length > 0
        ? errObj.reasons.filter((item): item is string => typeof item === "string").join(", ")
        : undefined;
    throw new ApiError(
      response.status,
      errObj?.code ?? "REQUEST_FAILED",
      errObj?.message ?? reasonsText ?? `Request failed (${response.status})`,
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
  }>("/access/organizations", { auth: false });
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

export function listRooms(orgId: string) {
  return requestJson<{ items: RoomSummary[]; next_cursor: string | null }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms?limit=50`,
  );
}

export function createRoom(orgId: string, name: string, departmentId: string | null = null) {
  return requestJson<{ id: string; name: string; department_id: string | null }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms`,
    {
      method: "POST",
      body: { name, department_id: departmentId },
      idempotencyKey: makeIdempotencyKey("room"),
    },
  );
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
  presence: Array<{ employee_id: string; state: string }>;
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

export function postRoomMessage(orgId: string, roomId: string, body: string) {
  return requestJson<{ event: RoomEvent; duplicate: boolean }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/messages`,
    {
      method: "POST",
      body: { body },
      idempotencyKey: makeIdempotencyKey("msg"),
    },
  );
}

export function listRoomEvents(orgId: string, roomId: string, afterSeq: number) {
  return requestJson<{ head_seq: number; events: RoomEvent[] }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/events?after=${afterSeq}`,
  );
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

export function listEmployees(orgId: string) {
  return requestJson<{ items: EmployeeSummary[]; next_cursor: string | null }>(
    `/orgs/${encodeURIComponent(orgId)}/employees?limit=50`,
  );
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
export async function prepareOnboardingAgent(orgId: string, displayName: string, retryKey: string) {
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(retryKey)) throw new Error("Invalid retry key");
  const root = `/orgs/${encodeURIComponent(orgId)}/employees`;
  const person = await requestJson<{ id: string; display_name: string; status: string }>(root, {
    method: "POST",
    body: { display_name: displayName },
    idempotencyKey: retryKey + "_agent",
  });
  const path = root + "/" + encodeURIComponent(person.id);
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
  return person;
}

/* ---------- Billing (PR #53 contract; shapes read defensively) ---------- */

export interface BillingPlan {
  code: string;
  name: string;
  price_label: string | null;
  seat_based: boolean;
  limits: Record<string, unknown>;
}

export interface OrgBilling {
  plan_code: string;
  status: string;
  seats: number | null;
  current_period_end: string | null;
  can_manage: boolean;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function normalizePlan(raw: unknown): BillingPlan | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const code = str(r.plan_code) ?? str(r.code);
  if (!code) return null;
  const amount = num(r.price_cents) ?? num(r.amount);
  const currency = str(r.currency) ?? "USD";
  const interval = str(r.interval) ?? str(r.billing_interval);
  const label =
    str(r.price_label) ??
    (amount !== null
      ? `${(amount / 100).toLocaleString(undefined, { style: "currency", currency })}${interval ? ` / ${interval}` : ""}`
      : null);
  return {
    code,
    name: str(r.name) ?? str(r.display_name) ?? code.charAt(0).toUpperCase() + code.slice(1),
    price_label: label,
    seat_based: r.seat_based === true || r.per_seat === true || code === "team",
    limits: r.limits && typeof r.limits === "object" ? (r.limits as Record<string, unknown>) : {},
  };
}

export async function listBillingPlans(): Promise<BillingPlan[]> {
  const res = await requestJson<Record<string, unknown>>("/billing/plans", { auth: false });
  const list = Array.isArray(res.plans) ? res.plans : Array.isArray(res.items) ? res.items : [];
  return list.map(normalizePlan).filter((p): p is BillingPlan => p !== null);
}

export async function getOrgBilling(orgId: string): Promise<OrgBilling> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/billing`,
  );
  const sub =
    res.subscription && typeof res.subscription === "object"
      ? (res.subscription as Record<string, unknown>)
      : res;
  return {
    plan_code: str(sub.plan_code) ?? str(res.plan_code) ?? "free",
    status: str(sub.entitlement_status) ?? str(sub.status) ?? str(res.status) ?? "active",
    seats: num(sub.seats) ?? num(res.seats),
    current_period_end: str(sub.current_period_end) ?? str(res.current_period_end),
    can_manage: res.can_manage !== false,
  };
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
  });
  return safeRedirect(res.checkout_url);
}

export async function openBillingPortal(orgId: string) {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/billing/portal`,
    { method: "POST", idempotencyKey: makeIdempotencyKey("portal") },
  );
  return safeRedirect(res.portal_url ?? res.url);
}

export function updateBillingSeats(orgId: string, seats: number) {
  return requestJson<Record<string, unknown>>(`/orgs/${encodeURIComponent(orgId)}/billing/seats`, {
    method: "POST",
    body: { seats },
    idempotencyKey: makeIdempotencyKey("seats"),
  });
}
