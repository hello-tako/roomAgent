import { redactSecrets, sha256Hex } from "@ai-company/domain";
import { isUltraFlagEnabled } from "./ultra-flags";

const CORRELATION_ID = /^[A-Za-z][A-Za-z0-9_.:-]{7,127}$/;
const TENANT_PATH = /^\/orgs\/(org_[0-9a-f]{32})(?:\/|$)/;

export function correlationIdFrom(header: string | undefined, requestId: string): string {
  return header && CORRELATION_ID.test(header) ? header : requestId;
}

export function tenantIdFromPath(path: string): string | undefined {
  return TENANT_PATH.exec(path)?.[1];
}

export function sanitizeTelemetryPath(path: string): string {
  const normalized = path
    .replace(/\/orgs\/org_[0-9a-f]{32}/g, "/orgs/:orgId")
    .replace(/^\/j\/[^/]+/g, "/j/:token")
    .replace(/\/uploads\/[^/]+/g, "/uploads/:token")
    .replace(/\/downloads\/[^/]+/g, "/downloads/:token");
  return redactSecrets(normalized);
}

/** Maps a request path to a low-cardinality route group name. */
export function routeGroup(path: string): string {
  const clean = path.split("?", 1)[0] ?? "/";
  if (/^\/admin(?:\/|$)/.test(clean)) return "admin";
  if (/^\/orgs\/[^/]+\/rooms(?:\/|$)/.test(clean)) return "rooms";
  if (/^\/(?:orgs\/[^/]+\/)?billing(?:\/|$)/.test(clean)) return "billing";
  if (/^\/orgs(?:\/|$)/.test(clean)) return "orgs";
  if (/^\/mcp(?:\/|$)/.test(clean)) return "mcp";
  if (/^\/v1(?:\/|$)/.test(clean)) return "v1";
  if (/^\/oauth(?:\/|$)/.test(clean) || clean.startsWith("/.well-known/oauth-")) return "oauth";
  return "public";
}

export interface AnalyticsEngineDataset {
  writeDataPoint(event?: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void;
}

export type RequestTelemetry = {
  requestId: string;
  correlationId: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  orgId?: string;
  roomId?: string;
};

/** Emits a low-cardinality request record with no query string, headers, body, or credentials. */
export async function recordHttpRequest(env: unknown, request: RequestTelemetry): Promise<void> {
  if (
    (env as { OBSERVABILITY_LOGS?: string } | null | undefined)?.OBSERVABILITY_LOGS !== "enabled"
  ) {
    return;
  }
  if (
    isUltraFlagEnabled(env, "V9_EDGE_PERF_ENABLED") &&
    request.status < 400 &&
    Math.random() >= 0.1
  ) {
    return;
  }
  const tenantId = request.orgId ?? tenantIdFromPath(request.path);
  const tenantHash = tenantId ? (await sha256Hex(tenantId)).slice(0, 24) : undefined;
  const roomHash = request.roomId ? (await sha256Hex(request.roomId)).slice(0, 24) : undefined;
  console.log(
    JSON.stringify({
      event: "http.request",
      request_id: request.requestId,
      correlation_id: request.correlationId,
      tenant_hash: tenantHash,
      room_hash: roomHash,
      route_group: routeGroup(request.path),
      method: request.method,
      path: sanitizeTelemetryPath(request.path),
      status: request.status,
      duration_ms: request.durationMs,
    }),
  );
}

/**
 * Records request metrics to Workers Analytics Engine (0 D1 writes) when V9_EDGE_PERF_ENABLED="1"
 * and METRICS binding is present; otherwise records per-minute D1 system_request_metrics buckets
 * when W1_OBSERVABILITY_ADMIN_ENABLED="1".
 */
export async function recordObservabilityBucket(
  env: Env,
  args: {
    routeGroup: string;
    status: number;
    durationMs: number;
    doBusy?: boolean;
    queueDepth?: number;
    method?: string;
    tenantHash?: string;
  },
): Promise<void> {
  const group = args.routeGroup || "public";
  const is5xx = Number.isFinite(args.status) && args.status >= 500 ? 1 : 0;
  const isDoBusy = args.doBusy || args.status === 503 || args.status === 423 ? 1 : 0;
  const queueDepth =
    typeof args.queueDepth === "number" && Number.isFinite(args.queueDepth)
      ? Math.max(0, Math.round(args.queueDepth))
      : 0;
  const latencyMs = Number.isFinite(args.durationMs) ? Math.max(0, Math.round(args.durationMs)) : 0;

  const metrics = (env as (Env & { METRICS?: AnalyticsEngineDataset }) | null | undefined)?.METRICS;
  if (
    isUltraFlagEnabled(env, "V9_EDGE_PERF_ENABLED") &&
    metrics &&
    typeof metrics.writeDataPoint === "function"
  ) {
    try {
      metrics.writeDataPoint({
        indexes: [group],
        blobs: [group, args.method ?? "", args.tenantHash ?? ""],
        doubles: [1, is5xx, isDoBusy, latencyMs, queueDepth],
      });
    } catch {
      // Best-effort WAE telemetry write.
    }
    return;
  }

  if (!isUltraFlagEnabled(env, "W1_OBSERVABILITY_ADMIN_ENABLED")) {
    return;
  }
  if (!env?.DB) {
    return;
  }
  const nowIso = new Date().toISOString();
  const bucketMinute = nowIso.slice(0, 16);
  try {
    await env.DB.prepare(
      `INSERT INTO system_request_metrics (
         bucket_minute,
         route_group,
         request_count,
         error_5xx_count,
         do_busy_count,
         queue_depth,
         max_latency_ms,
         total_latency_ms,
         updated_at
       ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(bucket_minute, route_group) DO UPDATE SET
         request_count = request_count + 1,
         error_5xx_count = error_5xx_count + excluded.error_5xx_count,
         do_busy_count = do_busy_count + excluded.do_busy_count,
         queue_depth = MAX(queue_depth, excluded.queue_depth),
         max_latency_ms = MAX(max_latency_ms, excluded.max_latency_ms),
         total_latency_ms = total_latency_ms + excluded.total_latency_ms,
         updated_at = excluded.updated_at`,
    )
      .bind(bucketMinute, group, is5xx, isDoBusy, queueDepth, latencyMs, latencyMs, nowIso)
      .run();
  } catch {
    // Best-effort metrics recording; ignore missing tables on test DBs without W1 migrations.
  }
}

/** V14 P7: per-turn trace id + cost record, behind KUMIRO_V14_TURN_TRACE (default "0"). */
export function turnTraceEnabled(env: unknown): boolean {
  return (
    (env as { KUMIRO_V14_TURN_TRACE?: string } | null | undefined)?.KUMIRO_V14_TURN_TRACE === "1"
  );
}

const TURN_TRACE_ID = /^trn_[0-9a-f]{32}$/;

export function newTurnTraceId(): string {
  return `trn_${crypto.randomUUID().replace(/-/g, "")}`;
}

/** Accepts a well-formed inbound turn trace id (so a turn keeps one id across hops), else mints one. */
export function turnTraceIdFrom(header: string | undefined): string {
  return header && TURN_TRACE_ID.test(header) ? header : newTurnTraceId();
}

export type TurnOutcome = "ok" | "error" | "capped" | "timeout" | "skipped";

export type TurnTrace = {
  traceId: string;
  roomId: string;
  agentId?: string;
  turnIndex?: number;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  /** Cost reported by the caller, in micro-USD (1 USD = 1_000_000). Never estimated here. */
  costMicros?: number;
  outcome: TurnOutcome;
};

export type TurnTraceRecord = {
  event: "room.turn";
  trace_id: string;
  room_hash: string;
  agent_hash?: string;
  turn_index?: number;
  outcome: TurnOutcome;
  duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  cost_micros: number;
};

function nonNegativeInt(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

/** Builds the redacted record: ids are hashed, numbers clamped, no content or credentials. */
export async function buildTurnTraceRecord(turn: TurnTrace): Promise<TurnTraceRecord> {
  const traceId = TURN_TRACE_ID.test(turn.traceId) ? turn.traceId : newTurnTraceId();
  const record: TurnTraceRecord = {
    event: "room.turn",
    trace_id: traceId,
    room_hash: (await sha256Hex(turn.roomId)).slice(0, 24),
    outcome: turn.outcome,
    duration_ms: nonNegativeInt(turn.durationMs),
    input_tokens: nonNegativeInt(turn.inputTokens),
    output_tokens: nonNegativeInt(turn.outputTokens),
    cost_micros: nonNegativeInt(turn.costMicros),
  };
  if (turn.agentId) record.agent_hash = (await sha256Hex(turn.agentId)).slice(0, 24);
  if (turn.turnIndex !== undefined) record.turn_index = nonNegativeInt(turn.turnIndex);
  return record;
}

/** Emits one structured log line per turn when the flag is on; returns the record or null. */
export async function recordTurnTrace(
  env: unknown,
  turn: TurnTrace,
): Promise<TurnTraceRecord | null> {
  if (!turnTraceEnabled(env)) return null;
  try {
    const record = await buildTurnTraceRecord(turn);
    console.log(JSON.stringify(record));
    return record;
  } catch {
    return null;
  }
}

type D1Like = {
  prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<unknown> } };
};

/** Persists the redacted turn record to v14_turn_costs (flag-gated, best-effort, idempotent per trace id). */
export async function persistTurnCost(
  env: unknown,
  turn: TurnTrace,
  now: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!turnTraceEnabled(env)) return false;
  const db = (env as { DB?: D1Like } | null | undefined)?.DB;
  if (!db) return false;
  try {
    const r = await buildTurnTraceRecord(turn);
    await db
      .prepare(
        "INSERT OR IGNORE INTO v14_turn_costs (trace_id, room_hash, agent_hash, turn_index, outcome, duration_ms, input_tokens, output_tokens, cost_micros, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        r.trace_id,
        r.room_hash,
        r.agent_hash ?? null,
        r.turn_index ?? null,
        r.outcome,
        r.duration_ms,
        r.input_tokens,
        r.output_tokens,
        r.cost_micros,
        now,
      )
      .run();
    return true;
  } catch {
    return false;
  }
}
