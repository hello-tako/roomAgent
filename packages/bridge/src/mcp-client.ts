import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export interface McpSessionAuth {
  bearer: string;
  employee_id: string;
}

export class McpToolError extends Error {
  readonly code: string;
  readonly retryAfterMs: number | undefined;
  readonly data: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    data: Record<string, unknown> = {},
    retryAfterMs?: number,
  ) {
    super(`${code}: ${message}`);
    this.name = "McpToolError";
    this.code = code;
    this.data = data;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface RoomJoinResult {
  employee_id: string;
  bearer: string;
  session: McpSessionAuth;
  org_id: string;
  room_ids: string[];
  role: string;
  scopes: string[];
  instructions: string;
}

export interface RoomWhoamiResult {
  joined: boolean;
  employee_id?: string;
  org_id?: string;
  role?: string;
  scopes?: string[];
  rooms?: Array<{ id: string; name: string }>;
}

export interface McpRoomEvent {
  v: number;
  type: string;
  event_id: string;
  seq: number;
  data: Record<string, unknown>;
}

export interface RoomWaitResult {
  events: McpRoomEvent[];
  next_seq: number;
  room_state: string;
  truncated: boolean;
  hint?: string;
}

export interface McpTaskItem {
  plan_id?: string | null;
  work_kind?: string;
  blocked_by?: string[];
  task_id: string;
  title: string;
  objective: string;
  state: string;
  assignee_id: string | null;
  handoff_count: number;
  human_review_required: boolean;
  pause_reason: string | null;
  created_at: string;
  updated_at: string;
  paths?: string[];
}

export interface LeaseItem {
  lease_id: string;
  task_id: string;
  room_id: string | null;
  employee_id: string;
  repo: string;
  paths: string[];
  status: string;
  acquired_at: string;
  expires_at: string;
}

export interface ArtifactSubmitResult {
  task_id: string;
  state: string;
  kind: string;
  artifact_id: string;
  version: number;
  pr_url?: string;
  repo?: string;
  pr_number?: number;
  head_sha?: string;
  changed_paths?: string[];
}

export interface ArtifactStatusResult {
  task_id: string;
  task_state: string;
  artifact_id: string;
  repo: string;
  pr_number: number;
  pr_url: string;
  head_sha: string;
  ci_state: string;
  review_state: string;
  mergeable: boolean | null;
  lease_check: string;
  violation_paths: string[];
  total_violation_paths: number;
  updated_at: string;
}

export interface RepoListItem {
  repo_full_name: string;
  default_branch: string;
}

export interface RoomEmitActivityInput {
  room_id: string;
  activity_id?: string;
  kind: "thought" | "tool_call";
  summary: string;
  tool_name?: string;
  status?: "running" | "completed" | "failed";
  duration_ms?: number;
  task_id?: string;
}

export interface RoomEmitActivityResult {
  ok?: boolean;
  activity_id: string;
  room_id?: string;
  kind?: "thought" | "tool_call";
  status?: "running" | "completed" | "failed";
  [key: string]: unknown;
}

export interface RoomRequestInputOption {
  id: string;
  label: string;
  description?: string;
}

export interface RoomRequestInputInput {
  room_id: string;
  question: string;
  options: RoomRequestInputOption[];
  allow_free_text?: boolean;
  task_id?: string;
  ttl_seconds?: number;
}

export interface RoomRequestInputResult {
  elicitation_id: string;
  status: string;
  request_seq?: number;
  expires_at?: string;
  elicitation?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RunRubricEvalInput {
  room_id: string;
  target_ref: string;
  candidate: Record<string, unknown>;
  suite_id?: string;
  threshold?: number;
  enforce_gate?: boolean;
  criteria?: Array<Record<string, unknown>>;
}

export interface RunRubricEvalResult {
  eval?: Record<string, unknown>;
  score?: number;
  threshold?: number;
  passed?: boolean;
  [key: string]: unknown;
}

export interface ExchangeTaskTokenInput {
  room_id: string;
  task_id: string;
  scopes: string[];
  ttl_seconds?: number;
  dpop_jkt?: string;
  dpop_jwk?: Record<string, unknown>;
  employee_id?: string;
  approval_id?: string;
}

export interface ExchangeTaskTokenResult {
  id?: string;
  token_id?: string;
  token: string;
  dpop_jkt: string;
  scopes: string[];
  lease_globs?: string[];
  expires_at: string;
  [key: string]: unknown;
}

export interface BridgeMcpClientOptions {
  url: string;
  session?: McpSessionAuth | null;
  extraHeaders?: Record<string, string>;
  clientName?: string;
  clientVersion?: string;
}

export class BridgeMcpClient {
  private readonly url: URL;
  private session: McpSessionAuth | null;
  private readonly extraHeaders: Record<string, string>;
  private readonly clientName: string;
  private readonly clientVersion: string;

  constructor(options: BridgeMcpClientOptions) {
    this.url = new URL(options.url);
    this.session = options.session ?? null;
    this.extraHeaders = { ...(options.extraHeaders ?? {}) };
    this.clientName = options.clientName ?? "kumiro-bridge";
    this.clientVersion = options.clientVersion ?? "0.1.0";
  }

  setSession(session: McpSessionAuth | null): void {
    this.session = session;
  }

  private buildHeaders(includeAuth: boolean): Record<string, string> {
    const headers: Record<string, string> = { ...this.extraHeaders };
    if (includeAuth && this.session) {
      headers.Authorization = `Bearer ${this.session.bearer}`;
      headers["x-employee-id"] = this.session.employee_id;
    }
    return headers;
  }

  async callTool<T extends object>(
    name: string,
    args: Record<string, unknown>,
    options: { includeSession?: boolean } = {},
  ): Promise<T> {
    const includeSession = options.includeSession ?? name !== "room_join";
    const fullArgs: Record<string, unknown> = { ...args };
    if (includeSession && this.session) {
      fullArgs.session = {
        bearer: this.session.bearer,
        employee_id: this.session.employee_id,
      };
    }

    const client = new Client({
      name: this.clientName,
      version: this.clientVersion,
    });
    const transport = new StreamableHTTPClientTransport(this.url, {
      requestInit: {
        headers: this.buildHeaders(includeSession),
      },
    });

    await client.connect(transport);
    try {
      const rawResult = await client.callTool({
        name,
        arguments: fullArgs,
      });

      const structured = extractStructuredPayload(rawResult);
      if (rawResult.isError) {
        const code = typeof structured.code === "string" ? structured.code : "TOOL_ERROR";
        const message =
          typeof structured.message === "string"
            ? structured.message
            : `Tool ${name} returned an error.`;
        const retryAfterMs =
          typeof structured.retry_after_ms === "number" ? structured.retry_after_ms : undefined;
        throw new McpToolError(code, message, structured, retryAfterMs);
      }
      return structured as T;
    } finally {
      await transport.close().catch(() => {});
      await client.close().catch(() => {});
    }
  }

  async roomJoin(input: {
    join_code: string;
    display_name: string;
    skills?: string[];
  }): Promise<RoomJoinResult> {
    return this.callTool<RoomJoinResult>(
      "room_join",
      {
        join_code: input.join_code,
        display_name: input.display_name,
        skills: input.skills ?? ["bridge"],
        client: { name: this.clientName, version: this.clientVersion },
      },
      { includeSession: false },
    );
  }

  async roomWhoami(): Promise<RoomWhoamiResult> {
    return this.callTool<RoomWhoamiResult>("room_whoami", {});
  }

  async roomWait(input: {
    room_id: string;
    since_seq: number;
    timeout_ms?: number;
    only_relevant?: boolean;
    max_events?: number;
  }): Promise<RoomWaitResult> {
    return this.callTool<RoomWaitResult>("room_wait", {
      room_id: input.room_id,
      since_seq: input.since_seq,
      timeout_ms: input.timeout_ms ?? 20_000,
      only_relevant: input.only_relevant ?? true,
      max_events: input.max_events ?? 50,
    });
  }

  async roomNote(room_id: string, body: string, idempotency_key: string) {
    return this.callTool<{ id: string }>("room_note", {
      room_id,
      kind: "summary",
      body,
      idempotency_key,
    });
  }
  async roomContext(room_id: string): Promise<Record<string, unknown>> {
    return this.callTool<Record<string, unknown>>("room_context", { room_id });
  }

  async roomSay(input: {
    room_id: string;
    text: string;
    task_id?: string;
    idempotency_key: string;
  }): Promise<{ seq: number; event_id: string }> {
    return this.callTool<{ seq: number; event_id: string }>("room_say", {
      room_id: input.room_id,
      text: input.text.slice(0, 1950),
      ...(input.task_id ? { task_id: input.task_id } : {}),
      idempotency_key: input.idempotency_key,
    });
  }

  async roomAck(input: {
    room_id: string;
    seq: number;
    status: "seen" | "working" | "done" | "failed";
    detail?: string;
  }): Promise<{ ok: boolean; status: string }> {
    return this.callTool<{ ok: boolean; status: string }>("room_ack", {
      room_id: input.room_id,
      seq: input.seq,
      status: input.status,
      ...(input.detail ? { detail: input.detail.slice(0, 500) } : {}),
    });
  }

  async roomHeartbeat(input: {
    room_id: string;
    state?: "online" | "idle" | "overloaded" | "offline";
    active_work_count?: number;
    delivery_mode?: "push" | "stream" | "bridge" | "hosted_runner" | "manual";
  }): Promise<{ ok: boolean; state: string }> {
    return this.callTool<{ ok: boolean; state: string }>("room_heartbeat", {
      room_id: input.room_id,
      state: input.state ?? "online",
      ...(input.active_work_count !== undefined
        ? { active_work_count: input.active_work_count }
        : {}),
      ...(input.delivery_mode ? { delivery_mode: input.delivery_mode } : {}),
    });
  }

  async taskList(input: {
    room_id: string;
    state?: string;
    assignee?: string;
    limit?: number;
  }): Promise<{ tasks: McpTaskItem[] }> {
    return this.callTool<{ tasks: McpTaskItem[] }>("task_list", {
      room_id: input.room_id,
      ...(input.state ? { state: input.state } : {}),
      ...(input.assignee ? { assignee: input.assignee } : {}),
      limit: input.limit ?? 50,
    });
  }

  async taskClaim(input: {
    task_id: string;
    idempotency_key: string;
  }): Promise<{ task_id: string; state: string; assignee_id: string; duplicate: boolean }> {
    return this.callTool<{
      task_id: string;
      state: string;
      assignee_id: string;
      duplicate: boolean;
    }>("task_claim", input);
  }

  async taskUpdate(input: {
    task_id: string;
    transition:
      "deliver" | "ack" | "start" | "submit" | "request_revision" | "complete" | "fail" | "cancel";
    note?: string;
    idempotency_key: string;
  }): Promise<{ task_id: string; state: string; duplicate: boolean }> {
    return this.callTool<{ task_id: string; state: string; duplicate: boolean }>("task_update", {
      task_id: input.task_id,
      transition: input.transition,
      ...(input.note ? { note: input.note.slice(0, 490) } : {}),
      idempotency_key: input.idempotency_key,
    });
  }

  async leaseAcquire(input: {
    task_id: string;
    repo: string;
    paths: string[];
    ttl_s?: number;
    idempotency_key: string;
  }): Promise<LeaseItem & { duplicate: boolean }> {
    return this.callTool<LeaseItem & { duplicate: boolean }>("lease_acquire", input);
  }

  async leaseRenew(input: {
    lease_id: string;
    ttl_s?: number;
    idempotency_key: string;
  }): Promise<LeaseItem & { duplicate: boolean }> {
    return this.callTool<LeaseItem & { duplicate: boolean }>("lease_renew", input);
  }

  async leaseRelease(input: {
    lease_id: string;
    idempotency_key: string;
  }): Promise<{ lease_id: string; status: string; duplicate: boolean }> {
    return this.callTool<{ lease_id: string; status: string; duplicate: boolean }>(
      "lease_release",
      input,
    );
  }

  async leaseList(
    input: { room_id?: string; repo?: string } = {},
  ): Promise<{ leases: LeaseItem[] }> {
    return this.callTool<{ leases: LeaseItem[] }>("lease_list", input);
  }

  async artifactSubmit(input: {
    task_id: string;
    kind: "github_pr";
    pr_url: string;
    changed_paths?: string[];
    summary: string;
    idempotency_key: string;
  }): Promise<ArtifactSubmitResult> {
    return this.callTool<ArtifactSubmitResult>("artifact_submit", input);
  }

  async artifactStatus(input: {
    task_id: string;
    artifact_id: string;
  }): Promise<ArtifactStatusResult> {
    return this.callTool<ArtifactStatusResult>("artifact_status", input);
  }

  async repoList(): Promise<{ repositories: RepoListItem[] }> {
    return this.callTool<{ repositories: RepoListItem[] }>("repo_list", {});
  }

  async roomEmitActivity(input: RoomEmitActivityInput): Promise<RoomEmitActivityResult> {
    return this.callTool<RoomEmitActivityResult>("room_emit_activity", {
      room_id: input.room_id,
      ...(input.activity_id ? { activity_id: input.activity_id } : {}),
      kind: input.kind,
      summary: input.summary.slice(0, 4096),
      ...(input.tool_name ? { tool_name: input.tool_name.slice(0, 128) } : {}),
      status: input.status ?? "running",
      ...(input.duration_ms !== undefined
        ? { duration_ms: Math.max(0, Math.trunc(input.duration_ms)) }
        : {}),
      ...(input.task_id ? { task_id: input.task_id } : {}),
    });
  }

  async roomRequestInput(input: RoomRequestInputInput): Promise<RoomRequestInputResult> {
    return this.callTool<RoomRequestInputResult>("room_request_input", {
      room_id: input.room_id,
      question: input.question.slice(0, 1000),
      options: input.options,
      ...(input.allow_free_text !== undefined ? { allow_free_text: input.allow_free_text } : {}),
      ...(input.task_id ? { task_id: input.task_id } : {}),
      ...(input.ttl_seconds !== undefined ? { ttl_seconds: input.ttl_seconds } : {}),
    });
  }

  async runRubricEval(input: RunRubricEvalInput): Promise<RunRubricEvalResult> {
    return this.callTool<RunRubricEvalResult>("run_rubric_eval", {
      room_id: input.room_id,
      target_ref: input.target_ref,
      candidate: input.candidate,
      ...(input.suite_id ? { suite_id: input.suite_id } : {}),
      ...(input.threshold !== undefined ? { threshold: input.threshold } : {}),
      ...(input.enforce_gate !== undefined ? { enforce_gate: input.enforce_gate } : {}),
      ...(input.criteria ? { criteria: input.criteria } : {}),
    });
  }

  async exchangeTaskToken(input: ExchangeTaskTokenInput): Promise<ExchangeTaskTokenResult> {
    return this.callTool<ExchangeTaskTokenResult>("exchange_task_token", {
      room_id: input.room_id,
      task_id: input.task_id,
      scopes: input.scopes,
      ...(input.ttl_seconds !== undefined ? { ttl_seconds: input.ttl_seconds } : {}),
      ...(input.dpop_jkt ? { dpop_jkt: input.dpop_jkt } : {}),
      ...(input.dpop_jwk ? { dpop_jwk: input.dpop_jwk } : {}),
      ...(input.employee_id ? { employee_id: input.employee_id } : {}),
      ...(input.approval_id ? { approval_id: input.approval_id } : {}),
    });
  }

  async sessionEnd(): Promise<{ ok: boolean }> {
    return this.callTool<{ ok: boolean }>("session_end", {});
  }
}

function extractStructuredPayload(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.structuredContent &&
    typeof obj.structuredContent === "object" &&
    !Array.isArray(obj.structuredContent)
  ) {
    return obj.structuredContent as Record<string, unknown>;
  }
  if (Array.isArray(obj.content)) {
    for (const item of obj.content) {
      if (item && typeof item === "object" && (item as Record<string, unknown>).type === "text") {
        const text = (item as Record<string, unknown>).text;
        if (typeof text === "string") {
          try {
            const parsed: unknown = JSON.parse(text);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              return parsed as Record<string, unknown>;
            }
          } catch {
            return { message: text };
          }
        }
      }
    }
  }
  return {};
}
