export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface KumiroClientOptions {
  baseUrl: string;
  token: string;
  fetch?: FetchLike;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  defaultHeaders?: Record<string, string>;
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
  token_kind: "bot_pat" | "oauth_access";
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

/** Zero-dependency TypeScript client for Kumiro Public API v1. */
export class KumiroClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetcher: FetchLike;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly defaultHeaders: Record<string, string>;

  constructor(options: KumiroClientOptions) {
    if (!options.baseUrl) {
      throw new Error("KumiroClient requires baseUrl.");
    }
    if (!options.token) {
      throw new Error("KumiroClient requires token.");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetcher = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.maxRetries = clampRetries(options.maxRetries);
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 100;
    this.sleepFn = options.sleep ?? defaultSleep;
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) };
  }

  private async request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: {
      body?: unknown;
      idempotencyKey?: string;
    } = {},
  ): Promise<T> {
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const hdr = new Headers(this.defaultHeaders);
    if (!hdr.has("accept")) hdr.set("accept", "application/json");
    hdr.set("authorization", `Bearer ${this.token}`);
    if (options.idempotencyKey) {
      hdr.set("x-idempotency-key", options.idempotencyKey);
    }

    let encodedBody: string | undefined;
    if (options.body !== undefined) {
      hdr.set("content-type", "application/json");
      encodedBody = JSON.stringify(options.body);
    }
    const headers: Record<string, string> = {};
    hdr.forEach((value, key) => {
      headers[key] = value;
    });

    const hasIdempotencyKey = Boolean(hdr.get("x-idempotency-key")?.trim());
    const effectiveMaxRetries = method !== "POST" || hasIdempotencyKey ? this.maxRetries : 0;

    for (let attempt = 0; attempt <= effectiveMaxRetries; attempt += 1) {
      const response = await this.fetcher(url, {
        method,
        headers,
        ...(encodedBody !== undefined ? { body: encodedBody } : {}),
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
}
