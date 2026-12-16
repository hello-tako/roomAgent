import { ApiError, makeIdempotencyKey, requestJson } from "./kumiro";

export type AgentTransportMode = "mcp_oauth" | "a2a" | "webhook" | "cli_bridge" | "hosted_runner";

export interface AgentDirectoryProfile {
  id: string;
  org_id: string;
  slug: string;
  display_name: string;
  provider: string;
  logo_slug: string;
  transport_mode: AgentTransportMode;
  skills: string[];
  tools: string[];
  est_cost_per_1k_cents: number;
  status: "active" | "paused" | "archived";
  endpoint_url: string | null;
}

export interface InstallDirectoryAgentResult {
  employee: {
    id: string;
    display_name: string;
    status: string;
    role: string;
  };
  room_id: string;
  profile: AgentDirectoryProfile;
  transport_mode: AgentTransportMode;
  delivery_mode: string;
}

export interface DagPlanNode {
  key: string;
  title: string;
  objective: string;
  depends_on: string[];
  assignee_id?: string | null;
  deadline_iso?: string | null;
  estimated_cost_cents?: number;
  work_kind?: "coding" | "support" | "media";
  suggested_paths?: string[];
}

export type DagPlanStatus = "draft" | "approved" | "materialized" | "cancelled";

export interface DagPlanRecord {
  id: string;
  org_id: string;
  room_id: string;
  goal: string;
  lead_actor_type: "human" | "employee";
  lead_actor_id: string;
  status: DagPlanStatus;
  nodes: DagPlanNode[];
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface MaterializeDagPlanResult {
  plan: DagPlanRecord;
  tasks: Array<{ id: string; key: string; state: string; assignee_id: string | null }>;
}

export interface RoomCostBudget {
  id: string;
  org_id: string;
  room_id: string;
  employee_id: string;
  monthly_limit_cents: number;
  daily_limit_cents: number;
  per_task_limit_cents: number;
  spent_month_cents: number;
  spent_day_cents: number;
  month_key: string;
  day_key: string;
  updated_at: string;
}

export interface TaskCostLedgerEntry {
  id: string;
  org_id: string;
  room_id: string;
  task_id: string | null;
  employee_id: string;
  provider: string;
  model: string;
  estimated_cents: number;
  actual_cents: number;
  input_tokens: number;
  output_tokens: number;
  created_at: string;
}

export interface CostGuardSummary {
  budgets: RoomCostBudget[];
  ledger: TaskCostLedgerEntry[];
}

export type RiskyActionKind = "merge" | "external_send" | "delete" | "spend";
export type RiskyApprovalStatus = "pending" | "approved" | "rejected" | "expired";
export type RiskyApprovalChannel = "console" | "pwa" | "slack" | "telegram";

export interface RiskyApprovalRecord {
  id: string;
  org_id: string;
  room_id: string;
  task_id: string | null;
  action_kind: RiskyActionKind;
  target: string;
  payload: Record<string, unknown>;
  payload_json?: string;
  estimated_cost_cents: number;
  requested_by_type: "human" | "employee";
  requested_by_id: string;
  status: RiskyApprovalStatus;
  channel: RiskyApprovalChannel;
  decision_note: string | null;
  decided_by: string | null;
  decided_at: string | null;
  expires_at: string;
  created_at: string;
}

export type ScheduleActionKind = "daily_summary" | "weekly_report" | "custom_prompt";

export interface RoomScheduleRecord {
  id: string;
  org_id: string;
  room_id: string;
  name: string;
  cron_expr: string;
  action_kind: ScheduleActionKind;
  prompt: string;
  max_cost_cents: number;
  enabled: boolean;
  last_run_at: string | null;
  next_run_at: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface RoomScheduleRun {
  id: string;
  schedule_id: string;
  status: "completed" | "skipped_budget" | "failed";
  cost_cents: number;
  summary: string;
  ran_at: string;
}

export type CloudWorktreeAdapterMode = "cloudflare_container" | "cloudflare_sandbox" | "mock";
export type CloudWorktreeLeaseStatus = "verified" | "not_required" | "conflict";
export type CloudWorktreeStatus = "completed" | "failed" | "denied";

export interface CloudWorktreeRecord {
  id: string;
  org_id: string;
  room_id: string;
  task_id: string | null;
  artifact_id: string | null;
  employee_id: string;
  repo_slug: string;
  branch_name: string;
  base_sha: string | null;
  target_paths: string[];
  target_paths_json: string;
  command: string;
  network_policy: "isolated_no_internet";
  adapter: CloudWorktreeAdapterMode;
  plan_tier: "pro" | "team";
  lease_status: CloudWorktreeLeaseStatus;
  status: CloudWorktreeStatus;
  exit_code: number;
  stdout_log: string;
  duration_ms: number;
  verified_receipt_sha256: string | null;
  sandbox_verified: boolean;
  parent_worktree_id: string | null;
  triggered_by_type: "human" | "employee";
  triggered_by_id: string;
  created_at: string;
}

export interface CloudWorktreeLogsResult {
  worktree_id: string;
  status: CloudWorktreeStatus;
  exit_code: number;
  network_policy: "isolated_no_internet";
  adapter: CloudWorktreeAdapterMode;
  stdout_log: string;
  verified_receipt_sha256: string | null;
  sandbox_verified: boolean;
  created_at: string;
}

/** Returns true only when a W2 backend route responded with 404 FEATURE_DISABLED. */
export function isFeatureDisabledError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.code === "FEATURE_DISABLED";
}

/** Returns true when a Cloud Worktree route responded with 402 PLAN_UPGRADE_REQUIRED. */
export function isPlanUpgradeRequiredError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 402 && err.code === "PLAN_UPGRADE_REQUIRED";
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string");
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === "string");
      }
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeDirectoryProfile(row: Record<string, unknown>): AgentDirectoryProfile {
  return {
    id: String(row.id ?? row.slug ?? ""),
    org_id: String(row.org_id ?? ""),
    slug: String(row.slug ?? ""),
    display_name: String(row.display_name ?? row.name ?? "Agent"),
    provider: String(row.provider ?? "custom"),
    logo_slug: String(row.logo_slug ?? row.provider ?? row.slug ?? "mcp"),
    transport_mode: (row.transport_mode as AgentTransportMode) ?? "mcp_oauth",
    skills: parseJsonStringArray(row.skills ?? row.skills_json),
    tools: parseJsonStringArray(row.tools ?? row.tools_json),
    est_cost_per_1k_cents: Number(row.est_cost_per_1k_cents ?? 0),
    status: (row.status as AgentDirectoryProfile["status"]) ?? "active",
    endpoint_url: typeof row.endpoint_url === "string" ? row.endpoint_url : null,
  };
}

function normalizeDagNodes(raw: unknown): DagPlanNode[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  return list
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item, index) => {
      const key =
        typeof item.key === "string" && item.key
          ? item.key
          : typeof item.id === "string" && item.id
            ? item.id
            : `step_${index + 1}`;
      const objective = String(item.objective ?? "");
      const title =
        typeof item.title === "string" && item.title
          ? item.title
          : objective.slice(0, 120) || `Step ${index + 1}`;
      return {
        key,
        title,
        objective,
        depends_on: parseJsonStringArray(item.depends_on),
        assignee_id:
          typeof item.assignee_id === "string"
            ? item.assignee_id
            : typeof item.assigned_agent_id === "string"
              ? item.assigned_agent_id
              : null,
        deadline_iso:
          typeof item.deadline_iso === "string"
            ? item.deadline_iso
            : typeof item.deadline === "string"
              ? item.deadline
              : null,
        ...(typeof item.estimated_cost_cents === "number"
          ? { estimated_cost_cents: item.estimated_cost_cents }
          : {}),
        ...(item.work_kind === "coding" ||
        item.work_kind === "support" ||
        item.work_kind === "media"
          ? { work_kind: item.work_kind }
          : {}),
        ...(Array.isArray(item.suggested_paths)
          ? { suggested_paths: parseJsonStringArray(item.suggested_paths) }
          : {}),
      };
    });
}

function normalizeDagPlan(row: Record<string, unknown>): DagPlanRecord {
  return {
    id: String(row.id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    goal: String(row.goal ?? ""),
    lead_actor_type: row.lead_actor_type === "employee" ? "employee" : "human",
    lead_actor_id: String(row.lead_actor_id ?? ""),
    status: (row.status as DagPlanStatus) ?? "draft",
    nodes: normalizeDagNodes(row.nodes ?? row.nodes_json),
    approved_by: typeof row.approved_by === "string" ? row.approved_by : null,
    approved_at: typeof row.approved_at === "string" ? row.approved_at : null,
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeApprovalPayload(
  rawPayload: unknown,
  rawPayloadJson: unknown,
): Record<string, unknown> {
  if (isPlainObject(rawPayload)) {
    return rawPayload;
  }
  if (typeof rawPayload === "string" && rawPayload.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawPayload);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // fall through to payload_json
    }
  }
  if (typeof rawPayloadJson === "string" && rawPayloadJson.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawPayloadJson);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

function normalizeRiskyApproval(row: Record<string, unknown>): RiskyApprovalRecord {
  const payload = normalizeApprovalPayload(row.payload, row.payload_json);
  return {
    id: String(row.id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    task_id: typeof row.task_id === "string" ? row.task_id : null,
    action_kind: (row.action_kind as RiskyActionKind) ?? "spend",
    target: String(row.target ?? ""),
    payload,
    payload_json: typeof row.payload_json === "string" ? row.payload_json : JSON.stringify(payload),
    estimated_cost_cents: Number(row.estimated_cost_cents ?? 0),
    requested_by_type: row.requested_by_type === "human" ? "human" : "employee",
    requested_by_id: String(row.requested_by_id ?? ""),
    status: (row.status as RiskyApprovalStatus) ?? "pending",
    channel: (row.channel as RiskyApprovalChannel) ?? "console",
    decision_note: typeof row.decision_note === "string" ? row.decision_note : null,
    decided_by: typeof row.decided_by === "string" ? row.decided_by : null,
    decided_at: typeof row.decided_at === "string" ? row.decided_at : null,
    expires_at: String(row.expires_at ?? ""),
    created_at: String(row.created_at ?? ""),
  };
}

function normalizeSchedule(row: Record<string, unknown>): RoomScheduleRecord {
  return {
    id: String(row.id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    name: String(row.name ?? ""),
    cron_expr: String(row.cron_expr ?? ""),
    action_kind: (row.action_kind as ScheduleActionKind) ?? "daily_summary",
    prompt: String(row.prompt ?? ""),
    max_cost_cents: Number(row.max_cost_cents ?? 0),
    enabled: row.enabled === true || row.enabled === 1,
    last_run_at: typeof row.last_run_at === "string" ? row.last_run_at : null,
    next_run_at: String(row.next_run_at ?? ""),
    created_by: String(row.created_by ?? ""),
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
  };
}

export async function listAgentDirectory(
  orgId: string,
  opts: { q?: string; provider?: string; transportMode?: string } = {},
): Promise<{ items: AgentDirectoryProfile[] }> {
  const params = new URLSearchParams();
  if (opts.q?.trim()) params.set("q", opts.q.trim());
  if (opts.provider && opts.provider !== "all") params.set("provider", opts.provider);
  if (opts.transportMode && opts.transportMode !== "all") {
    params.set("transport", opts.transportMode);
  }
  const qs = params.toString();
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/agent-directory${qs ? `?${qs}` : ""}`,
  );
  const rawList = Array.isArray(res.profiles)
    ? res.profiles
    : Array.isArray(res.items)
      ? res.items
      : [];
  return {
    items: rawList
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map(normalizeDirectoryProfile),
  };
}

export function installAgentFromDirectory(
  orgId: string,
  roomId: string,
  input: { slug: string; display_name?: string; provider?: string },
): Promise<InstallDirectoryAgentResult> {
  return requestJson<InstallDirectoryAgentResult>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/agent-directory/install`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("dirinst"),
    },
  );
}

export async function listDagPlans(
  orgId: string,
  roomId: string,
): Promise<{ items: DagPlanRecord[] }> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/dag-plans`,
  );
  const rawList = Array.isArray(res.plans) ? res.plans : Array.isArray(res.items) ? res.items : [];
  return {
    items: rawList
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map(normalizeDagPlan),
  };
}

export async function generateDagPlan(
  orgId: string,
  roomId: string,
  input: { goal: string; nodes?: DagPlanNode[] },
): Promise<DagPlanRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/dag-plans`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("daggen"),
    },
  );
  const planObj =
    res.plan && typeof res.plan === "object" ? (res.plan as Record<string, unknown>) : res;
  return normalizeDagPlan(planObj);
}

export async function updateDagPlan(
  orgId: string,
  roomId: string,
  planId: string,
  input: { goal?: string; nodes: DagPlanNode[] },
): Promise<DagPlanRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/dag-plans/${encodeURIComponent(planId)}`,
    {
      method: "PUT",
      body: input,
      idempotencyKey: makeIdempotencyKey("dagupd"),
    },
  );
  const planObj =
    res.plan && typeof res.plan === "object" ? (res.plan as Record<string, unknown>) : res;
  return normalizeDagPlan(planObj);
}

export async function approveAndMaterializeDagPlan(
  orgId: string,
  roomId: string,
  planId: string,
  nodes?: DagPlanNode[],
): Promise<MaterializeDagPlanResult> {
  if (nodes && nodes.length > 0) {
    await updateDagPlan(orgId, roomId, planId, { nodes });
  }
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/dag-plans/${encodeURIComponent(planId)}/materialize`,
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("dagmat"),
    },
  );
  const planObj =
    res.plan && typeof res.plan === "object" ? (res.plan as Record<string, unknown>) : res;
  const tasks = Array.isArray(res.tasks) ? (res.tasks as MaterializeDagPlanResult["tasks"]) : [];
  return {
    plan: normalizeDagPlan(planObj),
    tasks,
  };
}

export async function getCostGuardSummary(
  orgId: string,
  roomId: string,
): Promise<CostGuardSummary> {
  const [budgetsRes, reportRes] = await Promise.all([
    requestJson<Record<string, unknown>>(
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/cost/budgets`,
    ),
    requestJson<Record<string, unknown>>(
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/cost/report`,
    ),
  ]);
  return {
    budgets: Array.isArray(budgetsRes.budgets) ? (budgetsRes.budgets as RoomCostBudget[]) : [],
    ledger: Array.isArray(reportRes.entries)
      ? (reportRes.entries as TaskCostLedgerEntry[])
      : Array.isArray(reportRes.ledger)
        ? (reportRes.ledger as TaskCostLedgerEntry[])
        : [],
  };
}

export async function upsertCostBudget(
  orgId: string,
  roomId: string,
  input: {
    employee_id?: string;
    monthly_limit_cents: number;
    daily_limit_cents: number;
    per_task_limit_cents: number;
  },
): Promise<RoomCostBudget> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/cost/budgets`,
    {
      method: "PUT",
      body: input,
      idempotencyKey: makeIdempotencyKey("costcap"),
    },
  );
  return (res.budget && typeof res.budget === "object" ? res.budget : res) as RoomCostBudget;
}

export async function listRiskyApprovals(
  orgId: string,
  roomId: string,
  status?: RiskyApprovalStatus | "all",
): Promise<{ items: RiskyApprovalRecord[] }> {
  const qs = status && status !== "all" ? `?status=${encodeURIComponent(status)}` : "";
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/risky-approvals${qs}`,
  );
  const rawList = Array.isArray(res.approvals)
    ? res.approvals
    : Array.isArray(res.items)
      ? res.items
      : [];
  return {
    items: rawList
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map(normalizeRiskyApproval),
  };
}

export async function decideRiskyApproval(
  orgId: string,
  roomId: string,
  approvalId: string,
  decision: "approved" | "rejected",
  decisionNote?: string,
): Promise<RiskyApprovalRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/risky-approvals/${encodeURIComponent(approvalId)}/decide`,
    {
      method: "POST",
      body: {
        decision,
        ...(decisionNote?.trim() ? { decision_note: decisionNote.trim() } : {}),
      },
      idempotencyKey: makeIdempotencyKey("riskdec"),
    },
  );
  const obj =
    res.approval && typeof res.approval === "object"
      ? (res.approval as Record<string, unknown>)
      : res;
  return normalizeRiskyApproval(obj);
}

export async function listRoomSchedules(
  orgId: string,
  roomId: string,
): Promise<{ items: RoomScheduleRecord[]; runs: RoomScheduleRun[] }> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/schedules`,
  );
  const rawItems = Array.isArray(res.schedules)
    ? res.schedules
    : Array.isArray(res.items)
      ? res.items
      : [];
  const rawRuns = Array.isArray(res.runs) ? (res.runs as RoomScheduleRun[]) : [];
  return {
    items: rawItems
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map(normalizeSchedule),
    runs: rawRuns,
  };
}

export async function createRoomSchedule(
  orgId: string,
  roomId: string,
  input: {
    name: string;
    cron_expr: string;
    action_kind: ScheduleActionKind;
    prompt: string;
    max_cost_cents: number;
  },
): Promise<RoomScheduleRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/schedules`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("sched"),
    },
  );
  const obj =
    res.schedule && typeof res.schedule === "object"
      ? (res.schedule as Record<string, unknown>)
      : res;
  return normalizeSchedule(obj);
}

export async function toggleRoomSchedule(
  orgId: string,
  roomId: string,
  scheduleId: string,
  enabled: boolean,
): Promise<RoomScheduleRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/schedules/${encodeURIComponent(scheduleId)}`,
    {
      method: "PATCH",
      body: { enabled },
      idempotencyKey: makeIdempotencyKey("schedtog"),
    },
  );
  const obj =
    res.schedule && typeof res.schedule === "object"
      ? (res.schedule as Record<string, unknown>)
      : res;
  return normalizeSchedule(obj);
}

function normalizeCloudWorktree(row: Record<string, unknown>): CloudWorktreeRecord {
  const targetPaths = parseJsonStringArray(row.target_paths ?? row.target_paths_json);
  const receipt =
    typeof row.verified_receipt_sha256 === "string" && row.verified_receipt_sha256
      ? row.verified_receipt_sha256
      : null;
  return {
    id: String(row.id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    task_id: typeof row.task_id === "string" ? row.task_id : null,
    artifact_id: typeof row.artifact_id === "string" ? row.artifact_id : null,
    employee_id: String(row.employee_id ?? ""),
    repo_slug: String(row.repo_slug ?? ""),
    branch_name: String(row.branch_name ?? ""),
    base_sha: typeof row.base_sha === "string" ? row.base_sha : null,
    target_paths: targetPaths,
    target_paths_json:
      typeof row.target_paths_json === "string"
        ? row.target_paths_json
        : JSON.stringify(targetPaths),
    command: String(row.command ?? ""),
    network_policy: "isolated_no_internet",
    adapter: (row.adapter as CloudWorktreeAdapterMode) ?? "mock",
    plan_tier: row.plan_tier === "team" ? "team" : "pro",
    lease_status: (row.lease_status as CloudWorktreeLeaseStatus) ?? "not_required",
    status: (row.status as CloudWorktreeStatus) ?? "completed",
    exit_code: Number(row.exit_code ?? 0),
    stdout_log: String(row.stdout_log ?? ""),
    duration_ms: Number(row.duration_ms ?? 0),
    verified_receipt_sha256: receipt,
    sandbox_verified: row.sandbox_verified === true || Boolean(receipt),
    parent_worktree_id: typeof row.parent_worktree_id === "string" ? row.parent_worktree_id : null,
    triggered_by_type: row.triggered_by_type === "employee" ? "employee" : "human",
    triggered_by_id: String(row.triggered_by_id ?? ""),
    created_at: String(row.created_at ?? ""),
  };
}

export async function listCloudWorktrees(
  orgId: string,
  roomId: string,
  opts: { task_id?: string; artifact_id?: string; limit?: number } = {},
): Promise<{ items: CloudWorktreeRecord[] }> {
  const params = new URLSearchParams();
  if (opts.task_id?.trim()) params.set("task_id", opts.task_id.trim());
  if (opts.artifact_id?.trim()) params.set("artifact_id", opts.artifact_id.trim());
  if (typeof opts.limit === "number") params.set("limit", String(opts.limit));
  const qs = params.toString();
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/worktrees${qs ? `?${qs}` : ""}`,
  );
  const rawList = Array.isArray(res.worktrees)
    ? res.worktrees
    : Array.isArray(res.items)
      ? res.items
      : [];
  return {
    items: rawList
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map(normalizeCloudWorktree),
  };
}

export async function runCloudWorktree(
  orgId: string,
  roomId: string,
  input: {
    repo_slug: string;
    branch_name: string;
    command: string;
    base_sha?: string | null;
    task_id?: string | null;
    artifact_id?: string | null;
    target_paths?: string[];
    employee_id?: string;
    timeout_ms?: number;
  },
): Promise<{ worktree: CloudWorktreeRecord; sandbox_verified: boolean }> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/worktrees`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("wktrun"),
    },
  );
  const obj =
    res.worktree && typeof res.worktree === "object"
      ? (res.worktree as Record<string, unknown>)
      : res;
  const worktree = normalizeCloudWorktree(obj);
  return {
    worktree,
    sandbox_verified: res.sandbox_verified === true || worktree.sandbox_verified,
  };
}

export async function rerunCloudWorktree(
  orgId: string,
  roomId: string,
  worktreeId: string,
): Promise<{
  worktree: CloudWorktreeRecord;
  sandbox_verified: boolean;
  parent_worktree_id: string;
}> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/worktrees/${encodeURIComponent(worktreeId)}/rerun`,
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("wktrerun"),
    },
  );
  const obj =
    res.worktree && typeof res.worktree === "object"
      ? (res.worktree as Record<string, unknown>)
      : res;
  const worktree = normalizeCloudWorktree(obj);
  return {
    worktree,
    sandbox_verified: res.sandbox_verified === true || worktree.sandbox_verified,
    parent_worktree_id:
      typeof res.parent_worktree_id === "string"
        ? res.parent_worktree_id
        : (worktree.parent_worktree_id ?? worktreeId),
  };
}

export async function getCloudWorktreeLogs(
  orgId: string,
  roomId: string,
  worktreeId: string,
): Promise<CloudWorktreeLogsResult> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/worktrees/${encodeURIComponent(worktreeId)}/logs`,
  );
  const receipt =
    typeof res.verified_receipt_sha256 === "string" && res.verified_receipt_sha256
      ? res.verified_receipt_sha256
      : null;
  return {
    worktree_id: String(res.worktree_id ?? worktreeId),
    status: (res.status as CloudWorktreeStatus) ?? "completed",
    exit_code: Number(res.exit_code ?? 0),
    network_policy: "isolated_no_internet",
    adapter: (res.adapter as CloudWorktreeAdapterMode) ?? "mock",
    stdout_log: String(res.stdout_log ?? ""),
    verified_receipt_sha256: receipt,
    sandbox_verified: res.sandbox_verified === true || Boolean(receipt),
    created_at: String(res.created_at ?? ""),
  };
}
