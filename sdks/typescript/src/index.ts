export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type KumiroAuthScheme = "Bearer" | "DPoP";

export interface EcP256PublicJwk {
  crv: "P-256";
  kty: "EC";
  x: string;
  y: string;
}

export interface DpopProofInput {
  htm: string;
  htu: string;
  accessToken?: string;
  iat?: number;
  jti?: string;
  nonce?: string;
}

export interface KumiroClientOptions {
  baseUrl: string;
  token: string;
  fetch?: FetchLike;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  defaultHeaders?: Record<string, string>;
  dpopSigner?: DpopSigner;
  authScheme?: KumiroAuthScheme;
}

export interface KumiroRequestOptions {
  body?: unknown;
  idempotencyKey?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ApiStatusResponse {
  ok: boolean;
  api_version: string;
  org_id: string;
  scopes: string[];
}

export interface ApiMeResponse {
  org_id: string;
  actor_type: "human" | "employee";
  actor_id: string;
  display_name: string;
  token_id: string;
  token_kind: "bot_pat" | "oauth_access" | "ephemeral_task";
  roles: string[];
  scopes: string[];
}

export interface ApiRoom {
  id: string;
  name: string;
  status: string;
  created_at: string;
}

export interface ListRoomsResponse {
  rooms: ApiRoom[];
}

export interface ListRoomMessagesOptions {
  limit?: number;
  afterSeq?: number;
}

export interface ApiRoomEvent {
  type: string;
  event_id: string;
  seq: number;
  data: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ListRoomMessagesResponse {
  room_id: string;
  events: ApiRoomEvent[];
}

export interface StreamRoomEventsOptions {
  sinceSeq?: number;
  lastEventId?: string | number;
  maxDurationMs?: number;
  signal?: AbortSignal;
}

export interface CreateMessageInput {
  text: string;
  reply_to_seq?: number;
  task_id?: string;
  idempotency_key?: string;
  idempotencyKey?: string;
}

export interface CreateMessageResponse {
  room_id: string;
  seq: number;
  event_id: string;
  duplicate: boolean;
}

export interface ApiTask {
  id: string;
  room_id: string | null;
  title: string;
  objective: string;
  state: string;
  assignee_id: string | null;
  updated_at: string;
}

export interface ListTasksOptions {
  state?: string;
}

export interface ListTasksResponse {
  room_id: string;
  tasks: ApiTask[];
}

export interface CreateTaskInput {
  title: string;
  objective: string;
  depends_on?: string[];
  idempotency_key?: string;
  idempotencyKey?: string;
}

export interface CreateTaskResponse {
  task_id: string;
  state: string;
  duplicate: boolean;
}

export interface ApiWebhookSubscription {
  id: string;
  org_id: string;
  name: string;
  target_url: string;
  secret_hint: string;
  events: string[];
  status: "active" | "paused";
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface ListWebhooksResponse {
  webhooks: ApiWebhookSubscription[];
}

export interface CreateWebhookInput {
  name: string;
  target_url: string;
  events?: string[];
  secret?: string;
}

export interface CreateWebhookResponse {
  webhook: ApiWebhookSubscription;
  signing_secret: string;
}

export interface DeleteWebhookResponse {
  ok: boolean;
  id: string;
  deleted: boolean;
}

export interface TestWebhookResponse {
  ok: boolean;
  delivered: boolean;
  webhook_id: string;
  event_id: string;
  status_code: number;
  signature_header: string;
}

export interface VerifySignatureOptions {
  toleranceSeconds?: number;
  nowSeconds?: number;
  timestampHeader?: string | null;
}

// ============================================================================
// V7 / V9 / V10 Protocol Mesh & Autonomy Types
// ============================================================================

export type AgentActivityKind = "thought" | "tool_call";
export type AgentActivityStatus = "running" | "completed" | "failed";

export interface EmitActivityInput {
  activity_id?: string;
  kind: AgentActivityKind;
  summary: string;
  tool_name?: string;
  status?: AgentActivityStatus;
  duration_ms?: number;
  task_id?: string;
}

export interface EmitActivityResponse {
  ok?: boolean;
  activity_id: string;
  room_id?: string;
  kind?: AgentActivityKind;
  status?: AgentActivityStatus;
  [key: string]: unknown;
}

export interface ElicitationOption {
  id: string;
  label: string;
  description?: string;
}

export interface RequestInputPayload {
  question: string;
  options: ElicitationOption[];
  allow_free_text?: boolean;
  task_id?: string;
  ttl_seconds?: number;
}

export interface ApiElicitation {
  id: string;
  elicitation_id: string;
  org_id: string;
  room_id: string;
  employee_id: string;
  task_id: string | null;
  question: string;
  options: ElicitationOption[];
  allow_free_text: boolean;
  status: "pending" | "answered" | "cancelled" | "expired";
  request_seq: number;
  response_seq: number | null;
  selected_option_id: string | null;
  response_text: string | null;
  responded_by_user_id: string | null;
  created_at: string;
  responded_at: string | null;
  expires_at: string;
}

export interface RequestInputResponse {
  elicitation_id: string;
  elicitation: ApiElicitation;
}

export interface ExecWorktreeInput {
  repo_slug: string;
  branch_name: string;
  command: string;
  base_sha?: string | null;
  task_id?: string | null;
  artifact_id?: string | null;
  employee_id?: string;
  target_paths?: string[];
  timeout_ms?: number;
}

export interface ApiWorktreeRun {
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
  command: string;
  network_policy: "isolated_no_internet";
  adapter: "cloudflare_container" | "cloudflare_sandbox" | "mock";
  lease_status: "verified" | "not_required" | "conflict";
  status: "completed" | "failed" | "denied";
  exit_code: number;
  stdout_log: string;
  duration_ms: number;
  verified_receipt_sha256: string | null;
  sandbox_verified: boolean;
  created_at: string;
  [key: string]: unknown;
}

export interface ExecWorktreeResponse {
  worktree: ApiWorktreeRun;
  [key: string]: unknown;
}

export interface WorktreeLogsResponse {
  worktree_id: string;
  status: "completed" | "failed" | "denied";
  exit_code: number;
  network_policy: "isolated_no_internet";
  adapter: "cloudflare_container" | "cloudflare_sandbox" | "mock";
  stdout_log: string;
  verified_receipt_sha256: string | null;
  sandbox_verified: boolean;
  created_at: string;
}

export interface ExchangeTaskTokenInput {
  scopes: string[];
  employee_id?: string;
  ttl_seconds?: number;
  dpop_jkt?: string;
  dpop_jwk?: EcP256PublicJwk;
  approval_id?: string;
}

export interface ExchangeTaskTokenResponse {
  token_id?: string;
  id?: string;
  token: string;
  token_type?: string;
  dpop_jkt: string;
  scopes: string[];
  lease_globs?: string[];
  expires_at: string;
  [key: string]: unknown;
}

export interface RunEvalInput {
  target_ref: string;
  candidate: Record<string, unknown>;
  suite_id?: string | null;
  threshold?: number;
  enforce_gate?: boolean;
  criteria?: Array<Record<string, unknown>>;
}

export interface ApiEvalRun {
  id: string;
  org_id: string;
  room_id: string;
  suite_id: string | null;
  rubric_name: string;
  score: number;
  threshold: number;
  passed: boolean;
  judge_model: string;
  target_ref: string;
  evaluated_at: string;
  rationale: string;
  details: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RunEvalResponse {
  eval: ApiEvalRun;
  passed?: boolean;
  [key: string]: unknown;
}

export interface OTelSpanInput {
  span_id: string;
  parent_span_id?: string | null;
  name: string;
  operation?: string;
  model?: string;
  start_offset_ms?: number;
  duration_ms: number;
  input_tokens?: number;
  output_tokens?: number;
  cost_microcents?: number;
  status?: "ok" | "error" | "hitl_paused";
  attributes?: Record<string, string | number | boolean>;
}

export interface EmitTraceSpansInput {
  trace_id: string;
  spans: OTelSpanInput[];
  traceparent?: string;
}

export interface EmitTraceSpansResponse {
  trace_id: string;
  ingested?: number;
  span_count?: number;
  [key: string]: unknown;
}

export interface TraceFlamegraphResponse {
  trace_id: string;
  room_id: string;
  total_duration_ms: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_microcents: number;
  spans: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface RouteModelInput {
  room_id: string;
  requested_model: string;
  employee_id?: string;
  task_id?: string;
  department_id?: string;
  estimated_input_tokens?: number;
  estimated_output_tokens?: number;
  commit?: boolean;
  [key: string]: unknown;
}

export interface RouteModelResponse {
  requested_model: string;
  routed_model: string;
  downgraded?: boolean;
  allowed?: boolean;
  estimated_cost_microcents?: number;
  [key: string]: unknown;
}

export interface FinOpsSummaryResponse {
  org_id?: string;
  total_spent_microcents?: number;
  department_budgets?: Array<Record<string, unknown>>;
  circuit_breakers?: Array<Record<string, unknown>>;
  pricing_catalog?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface SimulatePolicyInput {
  max_events?: number;
  sample_size?: number;
  strict_default_deny?: boolean;
  draft_policies?: Array<Record<string, unknown>>;
  draft_rule?: Record<string, unknown>;
  draft_sandboxes?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface SimulatePolicyResponse {
  evaluated_events?: number;
  would_forbid?: number;
  would_escalate_hitl?: number;
  sample_affected_events?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface SearchMemoryOptions {
  q?: string;
  tag?: string;
  kind?: "summary" | "decision" | "fact";
  limit?: number;
}

export interface SearchMemoryResponse {
  notes: Array<Record<string, unknown>>;
  count: number;
}

export interface CreateReplayInput {
  title?: string;
  subtitle?: string;
  pack_id?: string;
  pack_name?: string;
  slug?: string;
  expires_in_hours?: number;
  steps?: Array<Record<string, unknown>>;
  fork_config?: Record<string, unknown>;
}

export interface CreateReplayResponse {
  replay: Record<string, unknown>;
  public_url?: string;
  [key: string]: unknown;
}

export interface PublicReplayResponse {
  replay: Record<string, unknown>;
  steps?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface ForkReplayInput {
  room_name?: string;
  department_id?: string;
  [key: string]: unknown;
}

export interface ForkReplayResponse {
  room_id?: string;
  room?: Record<string, unknown>;
  created_tasks?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface ListMcpRoutersResponse {
  routers: Array<Record<string, unknown>>;
}

export interface InvokeMcpRouterInput {
  tool_name: string;
  arguments?: Record<string, unknown>;
  room_id?: string;
  require_live_schema?: boolean;
  approval_id?: string;
}

export interface InvokeMcpRouterResponse {
  ok?: boolean;
  result?: unknown;
  [key: string]: unknown;
}

export type AcpSessionMode = "code" | "architect" | "ask" | "daily";

export interface CreateAcpSessionInput {
  room_id: string;
  mode?: AcpSessionMode;
  id?: string | number;
}

export interface CreateAcpSessionResponse {
  sessionId: string;
  room_id: string;
  mode: string;
  head_seq: number;
  room?: Record<string, unknown>;
  active_tasks?: number;
  [key: string]: unknown;
}

export interface SendAcpPromptInput {
  room_id: string;
  sessionId?: string;
  text?: string;
  prompt?: Array<{ type?: string; text?: string }>;
  reply_to_seq?: number;
  task_id?: string;
  create_task?: boolean;
  task_title?: string;
  idempotency_key?: string;
  id?: string | number;
}

export interface SendAcpPromptResponse {
  sessionId?: string;
  room_id?: string;
  seq?: number;
  event_id?: string;
  task_id?: string | null;
  [key: string]: unknown;
}

export interface SwarmBranchSpec {
  branch_key: string;
  title: string;
  assignee_employee_id?: string | null;
  lease_globs: string[];
  allocated_microcents?: number;
  role?: "executor" | "critic" | "synthesizer";
}

export interface CreateSwarmInput {
  goal: string;
  topology?: "fan_out_debate_synthesize" | "tournament";
  total_budget_microcents?: number;
  max_rounds?: number;
  eval_suite_id?: string | null;
  branches: SwarmBranchSpec[];
}

export interface V10SwarmRun {
  id: string;
  org_id?: string;
  room_id: string;
  goal: string;
  topology: "fan_out_debate_synthesize" | "tournament" | string;
  status: string;
  stage?: string;
  round?: number;
  max_rounds?: number;
  total_budget_microcents?: number;
  spent_microcents?: number;
  eval_suite_id?: string | null;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface V10SwarmBranch {
  id: string;
  swarm_id?: string;
  branch_key: string;
  title: string;
  assignee_employee_id?: string | null;
  lease_globs: string[];
  role?: string;
  status?: string;
  [key: string]: unknown;
}

export interface CreateSwarmResponse {
  swarm: V10SwarmRun;
  branches: V10SwarmBranch[];
}

export interface ListSwarmsResponse {
  swarms: V10SwarmRun[];
}

export interface AdvanceSwarmInput {
  synthesis_summary?: string;
  candidate?: Record<string, unknown>;
  recover_stale?: boolean;
}

export interface AdvanceSwarmResponse {
  swarm: V10SwarmRun;
  branches: V10SwarmBranch[];
  eval_result?: Record<string, unknown> | null;
  recovered_branches?: string[];
}

export interface CreateCheckpointInput {
  label: string;
  description?: string;
}

export interface V10RoomCheckpoint {
  id: string;
  room_id: string;
  label: string;
  description?: string | null;
  at_seq: number;
  events_merkle_root: string;
  tasks_count: number;
  memory_count: number;
  artifacts_count: number;
  created_at: string;
  [key: string]: unknown;
}

export interface CreateCheckpointResponse {
  checkpoint: V10RoomCheckpoint;
}

export interface CreateRoomBranchInput {
  name: string;
  branch_mode?: "speculative" | "parallel";
}

export interface V10RoomBranch {
  id: string;
  parent_room_id?: string;
  branch_room_id?: string;
  checkpoint_id?: string;
  name: string;
  branch_mode?: "speculative" | "parallel" | string;
  status?: string;
  created_at?: string;
  [key: string]: unknown;
}

export interface CreateRoomBranchResponse {
  branch: V10RoomBranch;
  branch_room_id: string;
}

export interface QueryKnowledgeGraphOptions {
  q?: string;
  kind?:
    "decision" | "constraint" | "incident" | "architecture_adr" | "glossary" | "fact" | "summary";
  include_inherited?: boolean;
  includeInherited?: boolean;
}

export interface QueryKnowledgeGraphResponse {
  nodes: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
  conflicts: Array<Record<string, unknown>>;
}

export interface GenerateComplianceBundleInput {
  framework?: "all" | "eu_ai_act" | "soc2_type2" | "iso_42001";
  window_days?: number;
  format?: "json" | "markdown" | "both";
}

export interface GenerateComplianceBundleResponse {
  bundle: Record<string, unknown>;
  payload_json: Record<string, unknown>;
  markdown_report: string;
}

export interface RunWatchdogScanInput {
  dry_run?: boolean;
  simulate_fault?: "orphaned_task" | "dag_cycle" | "expired_lease" | "stuck_turn" | null;
}

export interface RunWatchdogScanResponse {
  resilience_score: number;
  dry_run: boolean;
  findings: Array<Record<string, unknown>>;
  incidents_created: Array<Record<string, unknown>>;
}

export interface KumiroApiErrorInit {
  status: number;
  code: string;
  requestId?: string;
  details?: unknown;
}

export class KumiroApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly details: unknown;

  constructor(message: string, init: KumiroApiErrorInit) {
    super(message);
    this.name = "KumiroApiError";
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId;
    this.details = init.details;
  }
}

const RETRYABLE_STATUS_CODES = new Set([429, 503]);
const MAX_RETRY_CAP = 5;
const MAX_RETRY_DELAY_MS = 5_000;
const DEFAULT_REPLAY_TOLERANCE_SECONDS = 300;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const byte of bytes) {
    bin += String.fromCharCode(byte);
  }
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function utf8ToBase64Url(value: string): string {
  return bytesToBase64Url(new TextEncoder().encode(value));
}

function isUnreservedRfc3986Octet(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    (byte >= 0x30 && byte <= 0x39) ||
    byte === 0x2d ||
    byte === 0x2e ||
    byte === 0x5f ||
    byte === 0x7e
  );
}

/**
 * Normalizes a request URL to an RFC 9449 Section 4.2 `htu` claim
 * (strips query and fragment, and normalizes unreserved percent-encoded path octets).
 */
export function normalizeDpopHtu(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported DPoP htu protocol: ${parsed.protocol}`);
  }
  parsed.pathname = parsed.pathname.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) => {
    const byte = Number.parseInt(hex, 16);
    if (isUnreservedRfc3986Octet(byte)) {
      return String.fromCharCode(byte);
    }
    return `%${hex.toUpperCase()}`;
  });
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return bytesToBase64Url(new Uint8Array(digest));
}

/**
 * WebCrypto ES256 (ECDSA P-256) RFC 9449 DPoP proof signer with RFC 7638 JWK thumbprint support.
 */
export class DpopSigner {
  private readonly privateKey: CryptoKey;
  private readonly publicJwkValue: EcP256PublicJwk;
  private cachedJkt: string | null = null;

  private constructor(privateKey: CryptoKey, publicJwk: EcP256PublicJwk) {
    this.privateKey = privateKey;
    this.publicJwkValue = {
      crv: "P-256",
      kty: "EC",
      x: publicJwk.x,
      y: publicJwk.y,
    };
  }

  static async generate(): Promise<DpopSigner> {
    const generated = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign", "verify"],
    );
    if (!("privateKey" in generated) || !("publicKey" in generated)) {
      throw new Error("DpopSigner.generate expected an EC P-256 CryptoKeyPair.");
    }
    return DpopSigner.fromKeyPair(generated);
  }

  static async fromKeyPair(keyPair: CryptoKeyPair): Promise<DpopSigner> {
    if (!keyPair.privateKey || !keyPair.publicKey) {
      throw new Error("DpopSigner requires a valid EC P-256 CryptoKeyPair.");
    }
    const exported = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    if (
      exported instanceof ArrayBuffer ||
      exported.kty !== "EC" ||
      exported.crv !== "P-256" ||
      typeof exported.x !== "string" ||
      typeof exported.y !== "string"
    ) {
      throw new Error("DpopSigner keyPair must be an EC P-256 key pair.");
    }
    return new DpopSigner(keyPair.privateKey, {
      crv: "P-256",
      kty: "EC",
      x: exported.x,
      y: exported.y,
    });
  }

  get publicJwk(): EcP256PublicJwk {
    return { ...this.publicJwkValue };
  }

  /**
   * Computes the RFC 7638 JWK Thumbprint (`jkt`) for this EC P-256 public key:
   * `base64url(SHA-256('{"crv":"P-256","kty":"EC","x":"...","y":"..."}'))`.
   */
  async jkt(): Promise<string> {
    if (this.cachedJkt !== null) {
      return this.cachedJkt;
    }
    const canonical = `{"crv":"P-256","kty":"EC","x":${JSON.stringify(this.publicJwkValue.x)},"y":${JSON.stringify(this.publicJwkValue.y)}}`;
    this.cachedJkt = await sha256Base64Url(canonical);
    return this.cachedJkt;
  }

  /**
   * Signs a fresh RFC 9449 DPoP proof JWT (`typ="dpop+jwt"`, `alg="ES256"`).
   */
  async signProof(input: DpopProofInput): Promise<string> {
    const htm = input.htm.trim().toUpperCase();
    if (!htm) {
      throw new Error("DpopSigner.signProof requires a non-empty htm HTTP method.");
    }
    const htu = normalizeDpopHtu(input.htu);
    const jti = input.jti?.trim() || generateIdempotencyKey();
    const iat = input.iat ?? Math.floor(Date.now() / 1000);

    const header = {
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: {
        crv: this.publicJwkValue.crv,
        kty: this.publicJwkValue.kty,
        x: this.publicJwkValue.x,
        y: this.publicJwkValue.y,
      },
    };

    const payload: Record<string, unknown> = {
      jti,
      htm,
      htu,
      iat,
    };

    if (typeof input.accessToken === "string" && input.accessToken.length > 0) {
      payload.ath = await sha256Base64Url(input.accessToken);
    }
    if (typeof input.nonce === "string" && input.nonce.length > 0) {
      payload.nonce = input.nonce;
    }

    const signingInput = `${utf8ToBase64Url(JSON.stringify(header))}.${utf8ToBase64Url(JSON.stringify(payload))}`;
    const sigBuffer = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      this.privateKey,
      new TextEncoder().encode(signingInput),
    );
    const sigB64Url = bytesToBase64Url(new Uint8Array(sigBuffer));
    return `${signingInput}.${sigB64Url}`;
  }
}

function clampRetries(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 2;
  return Math.max(0, Math.min(MAX_RETRY_CAP, Math.trunc(value)));
}

function computeRetryDelayMs(
  retryAfterHeader: string | null,
  attempt: number,
  baseDelayMs: number,
): number {
  if (retryAfterHeader) {
    const parsedSeconds = Number(retryAfterHeader.trim());
    if (Number.isFinite(parsedSeconds) && parsedSeconds >= 0) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.round(parsedSeconds * 1000));
    }
  }
  return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, baseDelayMs) * 2 ** attempt);
}

async function parseErrorResponse(res: Response): Promise<KumiroApiError> {
  let code = `HTTP_${res.status}`;
  let message = res.statusText || `Kumiro API request failed with status ${res.status}.`;
  let requestId: string | undefined;
  let details: unknown;

  let rawText: string;
  try {
    rawText = await res.text();
  } catch {
    rawText = "";
  }

  const trimmed = rawText.trim();
  if (trimmed) {
    try {
      const payload = JSON.parse(trimmed) as {
        error?: { code?: unknown; message?: unknown; request_id?: unknown; details?: unknown };
      };
      if (payload?.error && typeof payload.error === "object") {
        if (typeof payload.error.code === "string" && payload.error.code) {
          code = payload.error.code;
        }
        if (typeof payload.error.message === "string" && payload.error.message) {
          message = payload.error.message;
        }
        if (typeof payload.error.request_id === "string" && payload.error.request_id) {
          requestId = payload.error.request_id;
        }
        if (payload.error.details !== undefined) {
          details = payload.error.details;
        }
      }
    } catch {
      if (!res.statusText) {
        message = trimmed.slice(0, 300);
      }
    }
  }

  return new KumiroApiError(message, {
    status: res.status,
    code,
    requestId,
    details,
  });
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function computeHmacSha256Hex(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return Array.from(new Uint8Array(sigBuffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

function isWithinReplayWindow(ts: number, nowSeconds: number, toleranceSeconds: number): boolean {
  if (
    !Number.isFinite(ts) ||
    !Number.isFinite(nowSeconds) ||
    !Number.isFinite(toleranceSeconds) ||
    toleranceSeconds < 0
  ) {
    return false;
  }
  return Math.abs(nowSeconds - ts) <= toleranceSeconds;
}

/**
 * Verifies a Kumiro connector outbound signature (`X-Kumiro-Signature: sha256=<hex>`
 * paired with `X-Kumiro-Timestamp: <unix-seconds>`).
 */
export async function verifyKumiroConnectorSignature(
  secret: string,
  signatureHeader: string | undefined | null,
  timestampHeader: string | undefined | null,
  rawBody: string,
  options: Omit<VerifySignatureOptions, "timestampHeader"> = {},
): Promise<boolean> {
  if (!secret || !signatureHeader || !timestampHeader) return false;
  const sigTrimmed = signatureHeader.trim();
  if (!/^sha256=[0-9a-f]{64}$/i.test(sigTrimmed)) {
    return false;
  }
  const tsTrimmed = timestampHeader.trim();
  if (!/^\d{10,12}$/.test(tsTrimmed)) {
    return false;
  }

  const ts = Number(tsTrimmed);
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const toleranceSeconds = options.toleranceSeconds ?? DEFAULT_REPLAY_TOLERANCE_SECONDS;
  if (!isWithinReplayWindow(ts, nowSeconds, toleranceSeconds)) {
    return false;
  }

  const digestHex = sigTrimmed.slice(7).toLowerCase();
  const [expectedColon, expectedPrefixed] = await Promise.all([
    computeHmacSha256Hex(secret, `${ts}:${rawBody}`),
    computeHmacSha256Hex(secret, `outbound:${ts}:${rawBody}`),
  ]);
  const matchColon = timingSafeEqualHex(expectedColon, digestHex);
  const matchPrefixed = timingSafeEqualHex(expectedPrefixed, digestHex);
  return matchColon || matchPrefixed;
}

/**
 * Verifies a Kumiro `X-Kumiro-Signature` header (`t=<ts>,v1=<hmac-sha256>`, or
 * connector `sha256=<hmac-sha256>` when `options.timestampHeader` is provided) using WebCrypto.
 */
export async function verifyKumiroWebhookSignature(
  secret: string,
  signatureHeader: string | undefined | null,
  rawBody: string,
  options: VerifySignatureOptions = {},
): Promise<boolean> {
  if (!secret || !signatureHeader) return false;

  const trimmedSig = signatureHeader.trim();
  if (
    options.timestampHeader !== undefined &&
    options.timestampHeader !== null &&
    /^sha256=[0-9a-f]{64}$/i.test(trimmedSig)
  ) {
    return verifyKumiroConnectorSignature(
      secret,
      trimmedSig,
      options.timestampHeader,
      rawBody,
      options,
    );
  }

  let timestampPart: string | null = null;
  let v1Part: string | null = null;
  for (const part of signatureHeader.split(",")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key === "t" && val) timestampPart = val;
    if (key === "v1" && val) v1Part = val;
  }

  if (
    !timestampPart ||
    !v1Part ||
    !/^\d{10,12}$/.test(timestampPart) ||
    !/^[0-9a-f]{64}$/i.test(v1Part)
  ) {
    return false;
  }

  const ts = Number(timestampPart);
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const toleranceSeconds = options.toleranceSeconds ?? DEFAULT_REPLAY_TOLERANCE_SECONDS;
  if (!isWithinReplayWindow(ts, nowSeconds, toleranceSeconds)) {
    return false;
  }

  const expectedHex = await computeHmacSha256Hex(secret, `${ts}.${rawBody}`);
  return timingSafeEqualHex(expectedHex, v1Part.toLowerCase());
}

function parseSseBlock(block: string): ApiRoomEvent | null {
  let eventName = "";
  let eventId = "";
  const dataLines: string[] = [];

  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) {
      continue;
    }
    const colonIdx = rawLine.indexOf(":");
    const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : rawLine.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      eventName = value;
    } else if (field === "id") {
      eventId = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (eventName === "ready" || dataLines.length === 0) {
    return null;
  }

  const rawData = dataLines.join("\n").trim();
  if (!rawData || rawData === "[DONE]") {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const rec = parsed as Record<string, unknown>;
  const parsedIdSeq = /^\d+$/.test(eventId) ? Number(eventId) : 0;
  const seq = typeof rec.seq === "number" && Number.isFinite(rec.seq) ? rec.seq : parsedIdSeq;
  const type =
    typeof rec.type === "string" && rec.type.length > 0 ? rec.type : eventName || "message";
  const resolvedEventId =
    typeof rec.event_id === "string" && rec.event_id.length > 0
      ? rec.event_id
      : eventId || `sse_${seq}`;
  const data =
    rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)
      ? (rec.data as Record<string, unknown>)
      : rec;

  return {
    ...rec,
    type,
    event_id: resolvedEventId,
    seq,
    data,
  };
}

function unwrapJsonRpcResult<T>(payload: Record<string, unknown>): T {
  const err = payload.error;
  if (err && typeof err === "object" && !Array.isArray(err)) {
    const errRec = err as Record<string, unknown>;
    const code =
      typeof errRec.code === "string" || typeof errRec.code === "number"
        ? String(errRec.code)
        : "ACP_RPC_ERROR";
    const message =
      typeof errRec.message === "string" ? errRec.message : "ACP JSON-RPC request failed.";
    throw new KumiroApiError(message, {
      status: 400,
      code,
      details: errRec.data,
    });
  }
  if (payload.result && typeof payload.result === "object" && !Array.isArray(payload.result)) {
    return payload.result as T;
  }
  return payload as T;
}

/** Zero-dependency TypeScript client for Kumiro Public API v1 / v9 / v10. */
export class KumiroClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetcher: FetchLike;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly defaultHeaders: Record<string, string>;
  private readonly dpopSigner: DpopSigner | undefined;
  private readonly authScheme: KumiroAuthScheme;

  constructor(options: KumiroClientOptions) {
    if (!options.baseUrl) {
      throw new Error("KumiroClient requires baseUrl.");
    }
    if (!options.token) {
      throw new Error("KumiroClient requires token.");
    }
    const authScheme: KumiroAuthScheme =
      options.authScheme ?? (options.dpopSigner ? "DPoP" : "Bearer");
    if (authScheme === "DPoP" && !options.dpopSigner) {
      throw new Error("KumiroClient requires dpopSigner when authScheme is 'DPoP'.");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetcher = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.maxRetries = clampRetries(options.maxRetries);
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 100;
    this.sleepFn = options.sleep ?? defaultSleep;
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) };
    this.dpopSigner = options.dpopSigner;
    this.authScheme = authScheme;
  }

  private async buildRequestHeaders(
    method: HttpMethod,
    url: string,
    options: {
      accept?: string;
      hasBody?: boolean;
      idempotencyKey?: string;
      extraHeaders?: Record<string, string>;
    } = {},
  ): Promise<Record<string, string>> {
    const hdr = new Headers(this.defaultHeaders);
    if (options.extraHeaders) {
      for (const [k, v] of Object.entries(options.extraHeaders)) {
        hdr.set(k, v);
      }
    }
    if (options.accept) {
      hdr.set("accept", options.accept);
    } else if (!hdr.has("accept")) {
      hdr.set("accept", "application/json");
    }
    hdr.set("authorization", `${this.authScheme} ${this.token}`);
    if (this.authScheme === "DPoP" && this.dpopSigner) {
      const proof = await this.dpopSigner.signProof({
        htm: method,
        htu: url,
        accessToken: this.token,
      });
      hdr.set("dpop", proof);
    }
    if (options.idempotencyKey) {
      hdr.set("x-idempotency-key", options.idempotencyKey);
    }
    if (options.hasBody) {
      hdr.set("content-type", "application/json");
    }
    const headers: Record<string, string> = {};
    hdr.forEach((value, key) => {
      headers[key] = value;
    });
    return headers;
  }

  async request<T>(
    method: HttpMethod,
    path: string,
    options: KumiroRequestOptions = {},
  ): Promise<T> {
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const encodedBody = options.body !== undefined ? JSON.stringify(options.body) : undefined;

    const hasIdempotencyKey = Boolean(
      options.idempotencyKey?.trim() ||
      Object.entries({ ...this.defaultHeaders, ...(options.headers ?? {}) }).some(
        ([k, v]) => k.toLowerCase() === "x-idempotency-key" && v.trim().length > 0,
      ),
    );
    const effectiveMaxRetries =
      (method !== "POST" && method !== "PATCH") || hasIdempotencyKey ? this.maxRetries : 0;

    for (let attempt = 0; attempt <= effectiveMaxRetries; attempt += 1) {
      const headers = await this.buildRequestHeaders(method, url, {
        hasBody: encodedBody !== undefined,
        idempotencyKey: options.idempotencyKey,
        extraHeaders: options.headers,
      });

      const response = await this.fetcher(url, {
        method,
        headers,
        ...(encodedBody !== undefined ? { body: encodedBody } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });

      if (response.ok) {
        if (response.status === 204) {
          return {} as T;
        }
        const rawText = await response.text();
        if (!rawText.trim()) {
          return {} as T;
        }
        return JSON.parse(rawText) as T;
      }

      if (RETRYABLE_STATUS_CODES.has(response.status) && attempt < effectiveMaxRetries) {
        const delayMs = computeRetryDelayMs(
          response.headers.get("retry-after"),
          attempt,
          this.retryBaseDelayMs,
        );
        if (delayMs > 0) {
          await this.sleepFn(delayMs);
        }
        continue;
      }

      throw await parseErrorResponse(response);
    }

    throw new KumiroApiError("Retry budget exhausted.", {
      status: 503,
      code: "RETRY_EXHAUSTED",
    });
  }

  // ==========================================================================
  // V1 Core Public API Methods (100% Backwards-Compatible)
  // ==========================================================================

  getStatus(): Promise<ApiStatusResponse> {
    return this.request<ApiStatusResponse>("GET", "/v1/status");
  }

  getMe(): Promise<ApiMeResponse> {
    return this.request<ApiMeResponse>("GET", "/v1/me");
  }

  listRooms(): Promise<ListRoomsResponse> {
    return this.request<ListRoomsResponse>("GET", "/v1/rooms");
  }

  listRoomMessages(
    roomId: string,
    options: ListRoomMessagesOptions = {},
  ): Promise<ListRoomMessagesResponse> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) {
      params.set("limit", String(options.limit));
    }
    if (options.afterSeq !== undefined) {
      params.set("after_seq", String(options.afterSeq));
    }
    const qs = params.toString();
    return this.request<ListRoomMessagesResponse>(
      "GET",
      `/v1/rooms/${encodeURIComponent(roomId)}/messages${qs ? `?${qs}` : ""}`,
    );
  }

  createMessage(roomId: string, body: CreateMessageInput): Promise<CreateMessageResponse> {
    const { idempotency_key, idempotencyKey, ...payload } = body;
    const resolvedKey = (idempotencyKey ?? idempotency_key)?.trim() || generateIdempotencyKey();
    return this.request<CreateMessageResponse>(
      "POST",
      `/v1/rooms/${encodeURIComponent(roomId)}/messages`,
      {
        body: payload,
        idempotencyKey: resolvedKey,
      },
    );
  }

  listTasks(roomId: string, options: ListTasksOptions = {}): Promise<ListTasksResponse> {
    const query = options.state ? `?state=${encodeURIComponent(options.state)}` : "";
    return this.request<ListTasksResponse>(
      "GET",
      `/v1/rooms/${encodeURIComponent(roomId)}/tasks${query}`,
    );
  }

  createTask(roomId: string, task: CreateTaskInput): Promise<CreateTaskResponse> {
    const { idempotency_key, idempotencyKey, ...payload } = task;
    const resolvedKey = (idempotencyKey ?? idempotency_key)?.trim() || generateIdempotencyKey();
    return this.request<CreateTaskResponse>(
      "POST",
      `/v1/rooms/${encodeURIComponent(roomId)}/tasks`,
      {
        body: payload,
        idempotencyKey: resolvedKey,
      },
    );
  }

  listWebhooks(): Promise<ListWebhooksResponse> {
    return this.request<ListWebhooksResponse>("GET", "/v1/webhooks");
  }

  createWebhook(input: CreateWebhookInput): Promise<CreateWebhookResponse> {
    return this.request<CreateWebhookResponse>("POST", "/v1/webhooks", {
      body: input,
    });
  }

  deleteWebhook(webhookId: string): Promise<DeleteWebhookResponse> {
    return this.request<DeleteWebhookResponse>(
      "DELETE",
      `/v1/webhooks/${encodeURIComponent(webhookId)}`,
    );
  }

  testWebhook(webhookId: string): Promise<TestWebhookResponse> {
    return this.request<TestWebhookResponse>(
      "POST",
      `/v1/webhooks/${encodeURIComponent(webhookId)}/test`,
    );
  }

  // ==========================================================================
  // V10 SSE Room Event Streaming
  // ==========================================================================

  async *streamRoomEvents(
    roomId: string,
    options: StreamRoomEventsOptions = {},
  ): AsyncGenerator<ApiRoomEvent> {
    const params = new URLSearchParams();
    if (options.sinceSeq !== undefined) {
      params.set("since_seq", String(options.sinceSeq));
    }
    if (options.maxDurationMs !== undefined) {
      params.set("max_duration_ms", String(options.maxDurationMs));
    }
    const qs = params.toString();
    const url = `${this.baseUrl}/v1/rooms/${encodeURIComponent(roomId)}/events${qs ? `?${qs}` : ""}`;

    const extraHeaders: Record<string, string> = {};
    const lastEventId = options.lastEventId ?? options.sinceSeq;
    if (lastEventId !== undefined) {
      extraHeaders["last-event-id"] = String(lastEventId);
    }

    const headers = await this.buildRequestHeaders("GET", url, {
      accept: "text/event-stream",
      extraHeaders,
    });

    const response = await this.fetcher(url, {
      method: "GET",
      headers,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    if (!response.body) {
      const text = await response.text();
      for (const block of text.split(/\r?\n\r?\n/)) {
        const parsed = parseSseBlock(block);
        if (parsed) yield parsed;
      }
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    try {
      while (true) {
        if (options.signal?.aborted) {
          break;
        }
        const { value, done } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          break;
        }
        if (value) {
          buffer += decoder.decode(value, { stream: true });
        }

        let boundaryMatch = /\r?\n\r?\n/.exec(buffer);
        while (boundaryMatch !== null) {
          const block = buffer.slice(0, boundaryMatch.index);
          buffer = buffer.slice(boundaryMatch.index + boundaryMatch[0].length);
          const parsed = parseSseBlock(block);
          if (parsed) {
            yield parsed;
          }
          boundaryMatch = /\r?\n\r?\n/.exec(buffer);
        }
      }

      if (buffer.trim().length > 0) {
        const parsed = parseSseBlock(buffer);
        if (parsed) {
          yield parsed;
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore stream cancellation error on already-closed streams.
      }
      reader.releaseLock();
    }
  }

  // ==========================================================================
  // V7 / V9 / V10 Glass-Box, Worktrees, DPoP Exchange, Evals, Traces, FinOps,
  // ABAC, Memory, Replay, MCP Federation, ACP, Swarms, Time-Travel, KG,
  // Compliance & Watchdog Methods
  // ==========================================================================

  emitActivity(
    orgId: string,
    roomId: string,
    input: EmitActivityInput,
  ): Promise<EmitActivityResponse> {
    return this.request<EmitActivityResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/activity`,
      { body: input },
    );
  }

  requestInput(
    orgId: string,
    roomId: string,
    input: RequestInputPayload,
  ): Promise<RequestInputResponse> {
    return this.request<RequestInputResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/elicitations`,
      { body: input },
    );
  }

  async getElicitation(
    orgId: string,
    roomId: string,
    elicitationId: string,
  ): Promise<ApiElicitation | null> {
    const res = await this.request<{
      elicitation?: ApiElicitation;
      elicitations?: ApiElicitation[];
    }>(
      "GET",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/elicitations`,
    );
    if (
      res.elicitation &&
      (res.elicitation.id === elicitationId || res.elicitation.elicitation_id === elicitationId)
    ) {
      return res.elicitation;
    }
    const list = Array.isArray(res.elicitations) ? res.elicitations : [];
    return (
      list.find((item) => item.id === elicitationId || item.elicitation_id === elicitationId) ??
      null
    );
  }

  execWorktree(
    orgId: string,
    roomId: string,
    input: ExecWorktreeInput,
  ): Promise<ExecWorktreeResponse> {
    return this.request<ExecWorktreeResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/worktrees`,
      { body: input },
    );
  }

  getWorktreeLogs(
    orgId: string,
    roomId: string,
    worktreeId: string,
  ): Promise<WorktreeLogsResponse> {
    return this.request<WorktreeLogsResponse>(
      "GET",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/worktrees/${encodeURIComponent(worktreeId)}/logs`,
    );
  }

  async exchangeTaskToken(
    orgId: string,
    roomId: string,
    taskId: string,
    input: ExchangeTaskTokenInput,
  ): Promise<ExchangeTaskTokenResponse> {
    const body: ExchangeTaskTokenInput = { ...input };
    if (!body.dpop_jkt && !body.dpop_jwk && this.dpopSigner) {
      body.dpop_jkt = await this.dpopSigner.jkt();
    }
    return this.request<ExchangeTaskTokenResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/tasks/${encodeURIComponent(taskId)}/ephemeral-token`,
      { body },
    );
  }

  runEval(orgId: string, roomId: string, input: RunEvalInput): Promise<RunEvalResponse> {
    return this.request<RunEvalResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/evals/run`,
      { body: input },
    );
  }

  emitTraceSpans(
    orgId: string,
    roomId: string,
    input: EmitTraceSpansInput,
  ): Promise<EmitTraceSpansResponse> {
    const { traceparent, ...payload } = input;
    return this.request<EmitTraceSpansResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/traces/spans`,
      {
        body: payload,
        ...(traceparent ? { headers: { traceparent } } : {}),
      },
    );
  }

  getTraceFlamegraph(
    orgId: string,
    roomId: string,
    traceId: string,
  ): Promise<TraceFlamegraphResponse> {
    return this.request<TraceFlamegraphResponse>(
      "GET",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/traces/${encodeURIComponent(traceId)}/flamegraph`,
    );
  }

  routeModel(orgId: string, input: RouteModelInput): Promise<RouteModelResponse> {
    return this.request<RouteModelResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/finops/route`,
      { body: input },
    );
  }

  getFinOpsSummary(orgId: string): Promise<FinOpsSummaryResponse> {
    return this.request<FinOpsSummaryResponse>(
      "GET",
      `/orgs/${encodeURIComponent(orgId)}/finops/summary`,
    );
  }

  simulatePolicy(orgId: string, input: SimulatePolicyInput): Promise<SimulatePolicyResponse> {
    return this.request<SimulatePolicyResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/policies/simulate`,
      { body: input },
    );
  }

  searchMemory(
    orgId: string,
    roomId: string,
    options: SearchMemoryOptions = {},
  ): Promise<SearchMemoryResponse> {
    const params = new URLSearchParams();
    if (options.q !== undefined) params.set("q", options.q);
    if (options.tag !== undefined) params.set("tag", options.tag);
    if (options.kind !== undefined) params.set("kind", options.kind);
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const qs = params.toString();
    return this.request<SearchMemoryResponse>(
      "GET",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/memory/search${qs ? `?${qs}` : ""}`,
    );
  }

  createReplay(
    orgId: string,
    roomId: string,
    input: CreateReplayInput = {},
  ): Promise<CreateReplayResponse> {
    return this.request<CreateReplayResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/replays`,
      { body: input },
    );
  }

  getPublicReplay(slug: string): Promise<PublicReplayResponse> {
    return this.request<PublicReplayResponse>(
      "GET",
      `/v1/public/replays/${encodeURIComponent(slug)}`,
    );
  }

  forkReplay(
    orgId: string,
    slug: string,
    input: ForkReplayInput = {},
  ): Promise<ForkReplayResponse> {
    return this.request<ForkReplayResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/replays/${encodeURIComponent(slug)}/fork`,
      { body: input },
    );
  }

  listMcpRouters(orgId: string, roomId?: string): Promise<ListMcpRoutersResponse> {
    const path = roomId
      ? `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/mcp/routers`
      : `/orgs/${encodeURIComponent(orgId)}/mcp/routers`;
    return this.request<ListMcpRoutersResponse>("GET", path);
  }

  invokeMcpRouter(
    orgId: string,
    routerId: string,
    input: InvokeMcpRouterInput,
    roomId?: string,
  ): Promise<InvokeMcpRouterResponse> {
    const path = roomId
      ? `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/mcp/routers/${encodeURIComponent(routerId)}/invoke`
      : `/orgs/${encodeURIComponent(orgId)}/mcp/routers/${encodeURIComponent(routerId)}/invoke`;
    return this.request<InvokeMcpRouterResponse>("POST", path, { body: input });
  }

  async createAcpSession(
    orgId: string,
    input: CreateAcpSessionInput,
  ): Promise<CreateAcpSessionResponse> {
    const { id, ...params } = input;
    const raw = await this.request<Record<string, unknown>>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/acp`,
      {
        body: {
          jsonrpc: "2.0",
          id: id ?? generateIdempotencyKey(),
          method: "session/new",
          params,
        },
      },
    );
    return unwrapJsonRpcResult<CreateAcpSessionResponse>(raw);
  }

  async sendAcpPrompt(orgId: string, input: SendAcpPromptInput): Promise<SendAcpPromptResponse> {
    const { id, ...params } = input;
    const idempotencyKey = params.idempotency_key?.trim() || generateIdempotencyKey();
    const raw = await this.request<Record<string, unknown>>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/acp`,
      {
        body: {
          jsonrpc: "2.0",
          id: id ?? generateIdempotencyKey(),
          method: "session/prompt",
          params: {
            ...params,
            idempotency_key: idempotencyKey,
          },
        },
        idempotencyKey,
      },
    );
    return unwrapJsonRpcResult<SendAcpPromptResponse>(raw);
  }

  createSwarm(
    orgId: string,
    roomId: string,
    input: CreateSwarmInput,
  ): Promise<CreateSwarmResponse> {
    return this.request<CreateSwarmResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/swarms`,
      { body: input },
    );
  }

  listSwarms(orgId: string, roomId: string): Promise<ListSwarmsResponse> {
    return this.request<ListSwarmsResponse>(
      "GET",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/swarms`,
    );
  }

  advanceSwarm(
    orgId: string,
    roomId: string,
    swarmId: string,
    input: AdvanceSwarmInput = {},
  ): Promise<AdvanceSwarmResponse> {
    return this.request<AdvanceSwarmResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/swarms/${encodeURIComponent(swarmId)}/advance`,
      { body: input },
    );
  }

  createCheckpoint(
    orgId: string,
    roomId: string,
    input: CreateCheckpointInput,
  ): Promise<CreateCheckpointResponse> {
    return this.request<CreateCheckpointResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/checkpoints`,
      { body: input },
    );
  }

  createRoomBranch(
    orgId: string,
    roomId: string,
    checkpointId: string,
    input: CreateRoomBranchInput,
  ): Promise<CreateRoomBranchResponse> {
    return this.request<CreateRoomBranchResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/checkpoints/${encodeURIComponent(checkpointId)}/branch`,
      { body: input },
    );
  }

  queryKnowledgeGraph(
    orgId: string,
    roomId: string,
    options: QueryKnowledgeGraphOptions = {},
  ): Promise<QueryKnowledgeGraphResponse> {
    const params = new URLSearchParams();
    if (options.q !== undefined) params.set("q", options.q);
    if (options.kind !== undefined) params.set("kind", options.kind);
    const includeInherited = options.include_inherited ?? options.includeInherited;
    if (includeInherited !== undefined) {
      params.set("include_inherited", includeInherited ? "1" : "0");
    }
    const qs = params.toString();
    return this.request<QueryKnowledgeGraphResponse>(
      "GET",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/kg/query${qs ? `?${qs}` : ""}`,
    );
  }

  generateComplianceBundle(
    orgId: string,
    input: GenerateComplianceBundleInput = {},
  ): Promise<GenerateComplianceBundleResponse> {
    return this.request<GenerateComplianceBundleResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/compliance/evidence-bundles`,
      { body: input },
    );
  }

  runWatchdogScan(
    orgId: string,
    roomId: string,
    input: RunWatchdogScanInput = {},
  ): Promise<RunWatchdogScanResponse> {
    return this.request<RunWatchdogScanResponse>(
      "POST",
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/watchdog/scan`,
      { body: input },
    );
  }
}
