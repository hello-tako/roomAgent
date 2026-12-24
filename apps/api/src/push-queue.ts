import { isId, redactSecrets, sha256Hex, type DomainEvent } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { randomHex } from "./gateway-auth";
import { isUltraFlagEnabled } from "./ultra-flags";
import { isV7GatewayEnabled } from "./v7-flag";
import { externalApproval, requiresOutboundApproval } from "./room-approvals";
import {
  decodeStandardWebhookSecret,
  generateStandardWebhookSecret,
  signStandardWebhook,
} from "./standard-webhooks";
import { decryptOrgEnvelopeV2, encryptOrgEnvelopeV2, KmsEnvelopeError } from "./v9-finops-kms-v2";
import { isMcpEventType, parseSubscriptionEvents } from "./v11-mcp-events";
import { isSpeculativeBranchRoom } from "./v10-time-travel-branching";
import {
  assertSafeWebhookUrl,
  CIRCUIT_BREAKER_THRESHOLD,
  createIpPinnedFetch,
  EgressDnsRebindError,
  fetchWithTimeout,
  protectSigningSecret,
  requireHumanManager,
  resolveAndPinSafeEgressTarget,
  resolveTrustedEgressProvider,
  revealSigningSecret,
  signWebhookPayload,
  type TrustedEgressProvider,
  WebhookKeyMissingError,
} from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export const MAX_PUSH_ATTEMPTS = 5;
const MAX_DLQ_JSON_BYTES = 16_384;
export type PushJobKind = "org_webhook" | "a2a_push" | "agent_push";
export type AgentPushTargetKind =
  "webhook" | "standard_webhooks" | "mcp_event" | "a2a_push" | "bot_api";
export type PushSignatureFormat = "kumiro_v1" | "standard_webhooks";

export const DEFAULT_AGENT_PUSH_EVENTS_JSON = '["message.mentioned","task.assigned"]';
const AGENT_PUSH_KINDS = new Set<string>([
  "webhook",
  "standard_webhooks",
  "mcp_event",
  "a2a_push",
  "bot_api",
]);
const PUSH_EVENT_NAME_RE = /^(\*|[a-z0-9][a-z0-9._-]{0,119})$/i;
const MAX_PUSH_TARGET_EVENTS = 50;
const WHSEC_PREFIX = "whsec_";

export interface PushDeliveryQueueJob {
  kind: "v7_push_delivery";
  job_kind: PushJobKind;
  org_id: string;
  target_id: string;
  delivery_id: string;
  event_id: string;
  event_type: string;
  room_id?: string | null;
  seq?: number | null;
  employee_id?: string | null;
  payload: Record<string, unknown>;
  attempt: number;
  replay?: boolean;
}

export interface HostedRunnerQueueJob {
  kind: "v7_hosted_runner";
  org_id: string;
  room_id: string;
  employee_id: string;
  trigger_seq: number;
  trigger_event_id: string;
  context_before_seq?: number;
  thread_id?: string | null;
  trigger_message_id?: string | null;
  actor_type: "human" | "employee" | "external_chat";
  actor_id: string;
  body: string;
  attempt: number;
  replay?: boolean;
}

export interface McpEventQueueJob {
  kind: "v11_mcp_event_delivery";
  org_id: string;
  room_id: string;
  employee_id: string;
  subscription_id: string;
  event_id: string;
  event_type: string;
  payload_json: string;
  attempt?: number;
  replay?: boolean;
}

export type AgentDeliveryQueueJob = PushDeliveryQueueJob | HostedRunnerQueueJob | McpEventQueueJob;

export const isPushDeliveryJob = (b: unknown): b is PushDeliveryQueueJob =>
  Boolean(b && typeof b === "object" && (b as { kind?: string }).kind === "v7_push_delivery");

export const isHostedRunnerJob = (b: unknown): b is HostedRunnerQueueJob =>
  Boolean(b && typeof b === "object" && (b as { kind?: string }).kind === "v7_hosted_runner");

export const isMcpEventJob = (b: unknown): b is McpEventQueueJob => {
  if (!b || typeof b !== "object" || Array.isArray(b)) return false;
  const r = b as Record<string, unknown>;
  return (
    r.kind === "v11_mcp_event_delivery" &&
    typeof r.org_id === "string" &&
    typeof r.room_id === "string" &&
    typeof r.employee_id === "string" &&
    typeof r.subscription_id === "string" &&
    typeof r.event_id === "string" &&
    typeof r.event_type === "string" &&
    typeof r.payload_json === "string"
  );
};

export const isPushDeadLetterNotice = (b: unknown): boolean =>
  Boolean(b && typeof b === "object" && (b as { kind?: string }).kind === "v7_push_dead_letter");

export const makeG2Id = (prefix: string) => `${prefix}_${randomHex(16)}`;
export const deterministicDeliveryId = async (
  eventId: string,
  targetId: string,
  eventType?: string,
) =>
  `whd_${(
    await sha256Hex(eventType ? `${eventId}:${eventType}:${targetId}` : `${eventId}:${targetId}`)
  ).slice(0, 24)}`;
export const backoffDelaySeconds = (attempt: number): number =>
  Math.min(300, 5 * 2 ** Math.max(0, attempt - 1));
const retryable = (st: number | null) => st === null || st === 408 || st === 429 || st >= 500;
const SQL = {
  insDl: `INSERT INTO push_delivery_dead_letters (id, org_id, job_kind, target_id, event_id, event_type, attempts, last_http_status, last_error, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  upDel: `INSERT INTO webhook_deliveries (id, org_id, endpoint_id, event_id, event_type, status, attempt_count, last_http_status, last_error, delivered_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, attempt_count = excluded.attempt_count, last_http_status = excluded.last_http_status, last_error = excluded.last_error, delivered_at = COALESCE(excluded.delivered_at, webhook_deliveries.delivered_at)`,
  upTgt: `INSERT INTO agent_push_targets (id, org_id, employee_id, kind, url, signing_secret, signature_format, subscription_id, events_json, status, created_by_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?) ON CONFLICT(org_id, employee_id, url) DO UPDATE SET kind = excluded.kind, signing_secret = excluded.signing_secret, signature_format = excluded.signature_format, subscription_id = excluded.subscription_id, events_json = excluded.events_json, status = 'active', consecutive_failures = 0, updated_at = excluded.updated_at RETURNING id`,
  lsTgt: `SELECT id, kind, url, signature_format, subscription_id, events_json, status, consecutive_failures, created_at, updated_at FROM agent_push_targets WHERE org_id = ? AND employee_id = ? ORDER BY created_at DESC`,
  lsDl: `SELECT id, job_kind, target_id, event_id, event_type, attempts, last_http_status, last_error, created_at FROM push_delivery_dead_letters WHERE org_id = ? ORDER BY created_at DESC LIMIT 50`,
} as const;

function deepRedactValue(v: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof v === "string") return redactSecrets(v);
  if (Array.isArray(v)) return v.map((x) => deepRedactValue(x, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = deepRedactValue(val, depth + 1);
    return out;
  }
  return v;
}

const REPLAY_REF_KEYS = [
  "kind",
  "job_kind",
  "org_id",
  "target_id",
  "delivery_id",
  "event_id",
  "event_type",
  "room_id",
  "seq",
  "employee_id",
  "subscription_id",
  "trigger_seq",
  "trigger_event_id",
  "actor_type",
  "actor_id",
  "attempt",
  "replay",
] as const;

export function serializeDeadLetterPayload(payload: unknown): string {
  const redacted = deepRedactValue(payload);
  const full = JSON.stringify(redacted);
  if (full.length <= MAX_DLQ_JSON_BYTES) return full;
  const rec = (redacted && typeof redacted === "object" ? redacted : {}) as Record<string, unknown>;
  const ref: Record<string, unknown> = { payload_ref: true, original_bytes: full.length };
  for (const k of REPLAY_REF_KEYS) if (rec[k] !== undefined) ref[k] = rec[k];
  if (rec.kind === "v7_push_delivery") {
    ref.payload = {
      room_id: rec.room_id ?? null,
      seq: rec.seq ?? null,
      event_id: rec.event_id ?? null,
      payload_ref: true,
    };
  } else if (rec.kind === "v7_hosted_runner") {
    ref.body = typeof rec.body === "string" ? rec.body.slice(0, 500) : "";
  } else if (rec.kind === "v11_mcp_event_delivery") {
    ref.payload_json = JSON.stringify({
      room_id: rec.room_id ?? null,
      event_id: rec.event_id ?? null,
      payload_ref: true,
    });
  }
  return JSON.stringify(ref);
}

export async function recordPushDeadLetter(
  env: Env,
  i: {
    orgId: string;
    jobKind: PushJobKind | "hosted_runner" | "chat_bridge";
    targetId: string;
    eventId: string;
    eventType: string;
    attempts: number;
    httpStatus: number | null;
    error: string;
    payload: unknown;
    expiredApprovalId?: string;
    idempotencyKey?: string;
  },
  emitQueue = true,
): Promise<string> {
  // Queue redelivery must not duplicate recovery timeouts or deterministic policy blocks.
  const id = i.idempotencyKey
    ? `pdl_${i.idempotencyKey}`
    : i.expiredApprovalId
      ? `pdl_${i.expiredApprovalId}`
      : makeG2Id("pdl");
  const now = new Date().toISOString();
  const payloadJson = serializeDeadLetterPayload(i.payload);
  const inserted = await env.DB.prepare(`${SQL.insDl} ON CONFLICT(id) DO NOTHING`)
    .bind(
      id,
      i.orgId,
      i.jobKind,
      i.targetId,
      i.eventId,
      i.eventType,
      Math.max(1, i.attempts),
      i.httpStatus,
      redactSecrets(i.error).slice(0, 200),
      payloadJson,
      now,
    )
    .run();
  if (emitQueue && inserted.meta.changes) {
    await env.DEAD_LETTER.send({
      kind: "v7_push_dead_letter",
      dead_letter_id: id,
      org_id: i.orgId,
      job_kind: i.jobKind,
      target_id: i.targetId,
      event_id: i.eventId,
      attempts: i.attempts,
      last_http_status: i.httpStatus,
      recorded_at: now,
    }).catch(() => {});
  }
  return id;
}

export async function enqueueDomainPushJobs(env: Env, event: DomainEvent): Promise<number> {
  const payload = {
    room_id: event.room_id,
    actor_type: event.actor_type,
    actor_id: event.actor_id,
    subject_type: event.subject_type,
    subject_id: event.subject_id,
    seq: event.seq,
    payload: event.payload,
  };
  let queued = 0;
  const hooks = await env.DB.prepare(
    `SELECT id, events_json FROM webhook_endpoints WHERE org_id = ? AND status = 'active' LIMIT 25`,
  )
    .bind(event.org_id)
    .all<{ id: string; events_json: string }>();
  const push = async (job_kind: PushJobKind, target_id: string, employee_id?: string) => {
    await env.AGENT_DELIVERY.send({
      kind: "v7_push_delivery",
      job_kind,
      org_id: event.org_id,
      target_id,
      delivery_id: await deterministicDeliveryId(event.event_id, target_id),
      event_id: event.event_id,
      event_type: event.type,
      room_id: event.room_id,
      seq: event.seq,
      ...(employee_id ? { employee_id } : {}),
      payload,
      attempt: 1,
    } satisfies PushDeliveryQueueJob);
    queued += 1;
  };
  for (const ep of hooks.results ?? []) {
    try {
      const list = JSON.parse(ep.events_json) as unknown;
      if (Array.isArray(list) && (list.includes("*") || list.includes(event.type)))
        await push("org_webhook", ep.id);
    } catch {
      /* ignore */
    }
  }
  if (event.subject_type === "task") {
    const a2a = await env.DB.prepare(
      `SELECT id FROM a2a_tasks WHERE org_id = ? AND task_id = ? AND push_url IS NOT NULL LIMIT 10`,
    )
      .bind(event.org_id, event.subject_id)
      .all<{ id: string }>();
    for (const r of a2a.results ?? []) await push("a2a_push", r.id);
  }
  const rawPayload = event.payload as unknown as Record<string, unknown>;
  const assignee = typeof rawPayload.assignee_id === "string" ? rawPayload.assignee_id : null;
  if (event.type === "task.delivered" && assignee) {
    const tgts = await env.DB.prepare(
      `SELECT id FROM agent_push_targets WHERE org_id = ? AND employee_id = ? AND status = 'active' LIMIT 5`,
    )
      .bind(event.org_id, assignee)
      .all<{ id: string }>();
    for (const t of tgts.results ?? []) await push("agent_push", t.id, assignee);
  }
  return queued;
}

async function upsertOrgDelivery(
  env: Env,
  job: PushDeliveryQueueJob,
  status: "delivered" | "failed" | "blocked_ssrf",
  httpStatus: number | null,
  err: string | null,
  nowIso: string,
) {
  if (job.job_kind !== "org_webhook") return;
  await env.DB.prepare(SQL.upDel)
    .bind(
      job.delivery_id,
      job.org_id,
      job.target_id,
      job.event_id,
      job.event_type,
      status,
      job.attempt,
      httpStatus,
      err,
      status === "delivered" ? nowIso : null,
      nowIso,
    )
    .run();
}

// Route opt-in calls from the older direct dispatch helpers through the same queue gate.
export async function gateDirectPush(
  env: Env,
  orgId: string,
  roomId: string | null,
  kind: "org_webhook" | "a2a_push",
  targetId: string,
  eventId: string,
  eventType: string,
  payload: Record<string, unknown>,
  fetcher: typeof fetch,
  timeoutMs: number,
  dnsFetcher?: typeof fetch,
  egressProvider?: TrustedEgressProvider,
) {
  if (
    !roomId ||
    (!isV7GatewayEnabled(env) &&
      !(kind === "a2a_push" && isUltraFlagEnabled(env, "W2_MCP_MODERN_ENABLED")))
  )
    return;
  const required = await requiresOutboundApproval(env, orgId, roomId);
  if (required === false) return;
  if (required === null) return "skipped";
  if (kind === "a2a_push" && !egressProvider) return "WORKERS_SOCKET_PINNING_UNAVAILABLE";
  const job: PushDeliveryQueueJob = {
    kind: "v7_push_delivery",
    job_kind: kind,
    org_id: orgId,
    room_id: roomId,
    target_id: targetId,
    delivery_id: await deterministicDeliveryId(eventId, targetId),
    event_id: eventId,
    event_type: eventType,
    payload,
    attempt: 1,
  };
  return (await executePushDeliveryJob(env, job, fetcher, timeoutMs, dnsFetcher, egressProvider))
    .outcome;
}

function parseAgentPushKind(raw: unknown): AgentPushTargetKind | null {
  if (raw === undefined) return "webhook";
  return typeof raw === "string" && AGENT_PUSH_KINDS.has(raw) ? (raw as AgentPushTargetKind) : null;
}

function defaultSignatureFormat(kind: AgentPushTargetKind): PushSignatureFormat {
  return kind === "standard_webhooks" || kind === "mcp_event" ? "standard_webhooks" : "kumiro_v1";
}

function parsePushSignatureFormat(
  raw: unknown,
  kind: AgentPushTargetKind,
): PushSignatureFormat | null {
  if (raw === undefined) return defaultSignatureFormat(kind);
  if (raw !== "kumiro_v1" && raw !== "standard_webhooks") return null;
  if ((kind === "standard_webhooks" || kind === "mcp_event") && raw !== "standard_webhooks") {
    return null;
  }
  return raw;
}

function parsePushTargetEvents(raw: unknown): string | null {
  if (raw === undefined) return DEFAULT_AGENT_PUSH_EVENTS_JSON;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PUSH_TARGET_EVENTS) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !PUSH_EVENT_NAME_RE.test(item)) return null;
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out.length > 0 ? JSON.stringify(out) : null;
}

function matchesAgentPushEvents(rawEventsJson: string | null, eventType: string): boolean {
  if (typeof rawEventsJson !== "string" || rawEventsJson.trim().length === 0) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawEventsJson);
  } catch {
    return true;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return true;
  const events = parsed.filter((item): item is string => typeof item === "string");
  if (events.length === 0) return true;
  if (events.includes("*") || events.includes(eventType)) return true;
  if (events.includes("message.mentioned") && eventType === "room.message.mentioned") {
    return true;
  }
  if (rawEventsJson === DEFAULT_AGENT_PUSH_EVENTS_JSON && eventType === "task.delivered") {
    return true;
  }
  return false;
}

async function decryptPushSecret(
  env: Env,
  orgId: string,
  stored: string,
  requireV2 = false,
): Promise<string> {
  if (stored.startsWith("enc:v2:")) {
    return decryptOrgEnvelopeV2(env, orgId, stored);
  }
  if (requireV2) {
    throw new Error("UNSUPPORTED_ENVELOPE_VERSION");
  }
  return revealSigningSecret(env, stored);
}

function isNonRetryableDeliveryError(err: unknown): boolean {
  if (err instanceof EgressDnsRebindError) return true;
  if (err instanceof KmsEnvelopeError) {
    return (
      err.code === "KMS_ORG_CRYPTO_SHREDDED" ||
      err.code === "KMS_TENANT_MISMATCH" ||
      err.code === "KMS_CIPHERTEXT_INVALID" ||
      err.code === "KMS_DECRYPT_FAILED"
    );
  }
  if (err instanceof Error) {
    return (
      err.message === "INVALID_WEBHOOK_SECRET" ||
      err.message === "INVALID_WEBHOOK_SECRET_BASE64" ||
      err.message === "WEBHOOK_SECRET_TOO_SHORT" ||
      err.message === "KMS_ORG_CRYPTO_SHREDDED" ||
      err.message === "UNSUPPORTED_ENVELOPE_VERSION" ||
      err.message === "WEBHOOK_SECRET_CORRUPT"
    );
  }
  return false;
}

function formatAgentPushBody(
  kind: AgentPushTargetKind,
  subscriptionId: string | null,
  job: PushDeliveryQueueJob,
  nowIso: string,
): Record<string, unknown> {
  if (kind === "a2a_push") {
    return {
      jsonrpc: "2.0",
      method: "tasks/pushNotification",
      params: {
        id: job.event_id,
        event: job.event_type,
        org_id: job.org_id,
        ...(job.room_id ? { room_id: job.room_id } : {}),
        ...(job.employee_id ? { employee_id: job.employee_id } : {}),
        occurred_at: nowIso,
        data: job.payload,
      },
    };
  }
  if (kind === "bot_api") {
    return {
      event: job.event_type,
      room_id: job.room_id ?? null,
      employee_id: job.employee_id ?? null,
      message: job.payload,
    };
  }
  if (kind === "mcp_event") {
    return {
      jsonrpc: "2.0",
      method: "notifications/event",
      params: {
        subscription_id: subscriptionId,
        event: job.event_type,
        room_id: job.room_id ?? null,
        data: job.payload,
      },
    };
  }
  return {
    id: job.event_id,
    type: job.event_type,
    org_id: job.org_id,
    ...(job.room_id ? { room_id: job.room_id } : {}),
    ...(job.seq != null ? { seq: job.seq } : {}),
    ...(job.employee_id ? { employee_id: job.employee_id } : {}),
    occurred_at: nowIso,
    data: job.payload,
  };
}

export interface ExecuteMcpEventDeps {
  dnsFetcher?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  egressProvider?: TrustedEgressProvider;
}

export async function executeMcpEventJob(
  env: Env,
  job: McpEventQueueJob,
  deps?: ExecuteMcpEventDeps,
) {
  const dnsFetcher: typeof fetch = deps?.dnsFetcher ?? ((...a) => globalThis.fetch(...a));
  const timeoutMs = deps?.timeoutMs ?? 5_000;
  const nowMs = deps?.now ? deps.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const attempt =
    typeof job.attempt === "number" && Number.isInteger(job.attempt) && job.attempt >= 1
      ? job.attempt
      : 1;

  const sub = await env.DB.prepare(
    `SELECT s.id, s.org_id, s.room_id, s.employee_id, s.callback_url, s.secret_enc,
            s.events_json, s.refresh_before
     FROM v11_mcp_event_subscriptions s
     JOIN organizations o ON o.id = s.org_id AND o.status = 'active'
     JOIN rooms r ON r.org_id = s.org_id AND r.id = s.room_id AND r.status = 'active'
     WHERE s.id = ? AND s.org_id = ? AND s.status = 'active' AND s.refresh_before > ?`,
  )
    .bind(job.subscription_id, job.org_id, nowIso)
    .first<{
      id: string;
      org_id: string;
      room_id: string;
      employee_id: string;
      callback_url: string;
      secret_enc: string;
      events_json: string;
      refresh_before: string;
    }>();
  if (
    !sub ||
    sub.employee_id !== job.employee_id ||
    sub.room_id !== job.room_id ||
    !isMcpEventType(job.event_type) ||
    !parseSubscriptionEvents(sub.events_json).includes(job.event_type)
  ) {
    return { outcome: "skipped" as const };
  }

  const member = await env.DB.prepare(
    `SELECT 1 AS ok
     FROM employees e
     JOIN room_memberships m
       ON m.org_id = e.org_id AND m.employee_id = e.id AND m.room_id = ? AND m.status = 'active'
     WHERE e.org_id = ? AND e.id = ? AND e.status = 'active' AND e.display_name != '[deleted]'
     LIMIT 1`,
  )
    .bind(job.room_id, job.org_id, job.employee_id)
    .first<{ ok: number }>();
  if (!member) {
    return { outcome: "skipped" as const };
  }
  try {
    if (await isSpeculativeBranchRoom(env.DB, job.org_id, job.room_id)) {
      return { outcome: "skipped" as const };
    }
  } catch {
    return { outcome: "skipped" as const };
  }

  const dl = (st: number | null, err: string) =>
    recordPushDeadLetter(env, {
      orgId: job.org_id,
      // push_delivery_dead_letters.job_kind CHECK (0039) allows org_webhook|a2a_push|agent_push|hosted_runner|chat_bridge.
      jobKind: "agent_push",
      targetId: sub.id,
      eventId: job.event_id,
      eventType: job.event_type,
      attempts: attempt,
      httpStatus: st,
      error: err,
      payload: { ...job, attempt },
    });

  const egress = resolveTrustedEgressProvider(deps?.egressProvider);
  if ("ok" in egress) {
    await dl(null, egress.reason);
    return { outcome: "dead_letter" as const, httpStatus: null };
  }

  let plainSecret: string;
  try {
    plainSecret = await decryptPushSecret(env, job.org_id, sub.secret_enc, true);
  } catch (err) {
    const decryptErr =
      err instanceof Error ? err.message.slice(0, 200) : "MCP_EVENT_SECRET_DECRYPT_FAILED";
    const retryableKms =
      err instanceof KmsEnvelopeError &&
      (err.code === "KMS_DEK_NOT_FOUND" || err.code === "KMS_DECRYPT_FAILED");
    if (retryableKms && attempt < MAX_PUSH_ATTEMPTS) {
      const delaySeconds = backoffDelaySeconds(attempt);
      await env.AGENT_DELIVERY.send({ ...job, attempt: attempt + 1 } satisfies McpEventQueueJob, {
        delaySeconds,
      });
      return { outcome: "retried" as const, httpStatus: null, delaySeconds };
    }
    await dl(null, decryptErr);
    return { outcome: "dead_letter" as const, httpStatus: null };
  }

  const pinned = await resolveAndPinSafeEgressTarget(sub.callback_url, dnsFetcher, {
    requireDnsAnswer: true,
  });
  if (!pinned.ok) {
    await dl(null, pinned.reason);
    return { outcome: "dead_letter" as const, httpStatus: null };
  }

  let data: unknown;
  try {
    data = JSON.parse(job.payload_json);
  } catch {
    data = { raw: job.payload_json };
  }
  const rawBody = JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/event",
    params: {
      subscription_id: sub.id,
      event: job.event_type,
      event_id: job.event_id,
      room_id: job.room_id,
      occurred_at: nowIso,
      data,
    },
  });

  const deliveryId = await deterministicDeliveryId(job.event_id, sub.id, job.event_type);
  const msgId = `msg_${deliveryId}`;
  const tsSec = Math.floor(nowMs / 1000);
  let signature: string;
  try {
    signature = await signStandardWebhook(plainSecret, msgId, tsSec, rawBody);
  } catch (err) {
    const signErr = err instanceof Error ? err.message.slice(0, 200) : "MCP_EVENT_SIGN_FAILED";
    await dl(null, signErr);
    return { outcome: "dead_letter" as const, httpStatus: null };
  }

  let httpStatus: number | null = null;
  let errMsg = "DELIVERY_FAILED";
  let ok = false;
  let nonRetryable = false;
  try {
    const pinnedFetcher = createIpPinnedFetch(
      egress.fetcher,
      pinned.hostname,
      pinned.pinnedIps,
      dnsFetcher,
    );
    const res = await fetchWithTimeout(
      pinnedFetcher,
      pinned.url.toString(),
      {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "user-agent": "Kumiro-MCP-Events/1.0",
          "webhook-id": msgId,
          "webhook-timestamp": String(tsSec),
          "webhook-signature": signature,
          "X-MCP-Subscription-Id": sub.id,
        },
        body: rawBody,
      },
      timeoutMs,
    );
    httpStatus = res.status;
    if (res.status >= 200 && res.status < 300) ok = true;
    else errMsg = `HTTP_${res.status}`;
    res.body?.cancel().catch(() => {});
  } catch (err) {
    nonRetryable = isNonRetryableDeliveryError(err);
    errMsg = err instanceof Error ? err.message.slice(0, 200) : "NETWORK_ERROR";
  }

  if (ok) {
    return { outcome: "delivered" as const, httpStatus };
  }
  if (!nonRetryable && retryable(httpStatus) && attempt < MAX_PUSH_ATTEMPTS) {
    const delaySeconds = backoffDelaySeconds(attempt);
    await env.AGENT_DELIVERY.send({ ...job, attempt: attempt + 1 } satisfies McpEventQueueJob, {
      delaySeconds,
    });
    return { outcome: "retried" as const, httpStatus, delaySeconds };
  }
  await dl(httpStatus, errMsg);
  return { outcome: "dead_letter" as const, httpStatus };
}

export async function executePushDeliveryJob(
  env: Env,
  job: PushDeliveryQueueJob,
  fetcher: typeof fetch = (...a) => globalThis.fetch(...a),
  timeoutMs = 5_000,
  dnsFetcher: typeof fetch = (...a) => globalThis.fetch(...a),
  egressProvider?: TrustedEgressProvider,
) {
  // Retain the legacy positional parameter; outbound traffic uses only an explicit egress provider.
  void fetcher;
  const egress = resolveTrustedEgressProvider(egressProvider);
  const w2A2aPushAllowed =
    job.job_kind === "a2a_push" && isUltraFlagEnabled(env, "W2_MCP_MODERN_ENABLED");
  if (!isV7GatewayEnabled(env) && !w2A2aPushAllowed) return { outcome: "skipped" as const };
  let url: string;
  let secretEnc: string | null = null;
  let a2aNotificationToken: string | null = null;
  let targetKind: AgentPushTargetKind = "webhook";
  let targetSignatureFormat: PushSignatureFormat = "kumiro_v1";
  let targetSubscriptionId: string | null = null;
  let fails = 0;
  let ctxId: string | null = null;
  let roomId = job.room_id ?? job.payload.room_id;
  if (job.job_kind === "a2a_push") {
    const r = await env.DB.prepare(
      `SELECT push_url, push_token_hash, context_id, room_id, task_id FROM a2a_tasks WHERE org_id = ? AND id = ? AND push_url IS NOT NULL`,
    )
      .bind(job.org_id, job.target_id)
      .first<{
        push_url: string;
        push_token_hash: string | null;
        context_id: string | null;
        room_id: string | null;
        task_id: string | null;
      }>();
    if (!r) return { outcome: "skipped" as const };
    if (
      (roomId && r.room_id && r.room_id !== roomId) ||
      (job.payload.subject_id && r.task_id !== job.payload.subject_id)
    )
      return { outcome: "skipped" as const };
    roomId = r.room_id ?? roomId;
    ctxId = r.context_id;
    try {
      url =
        r.push_url.startsWith("enc:v1:") || r.push_url.startsWith("enc:v2:")
          ? await decryptPushSecret(env, job.org_id, r.push_url)
          : r.push_url;
      if (r.push_token_hash?.startsWith("enc:v1:") || r.push_token_hash?.startsWith("enc:v2:")) {
        a2aNotificationToken = await decryptPushSecret(env, job.org_id, r.push_token_hash);
      }
    } catch (err) {
      const decryptErr =
        err instanceof Error ? err.message.slice(0, 200) : "PUSH_SECRET_DECRYPT_FAILED";
      await recordPushDeadLetter(env, {
        orgId: job.org_id,
        jobKind: job.job_kind,
        targetId: job.target_id,
        eventId: job.event_id,
        eventType: job.event_type,
        attempts: job.attempt,
        httpStatus: null,
        error: decryptErr,
        payload: job,
      });
      return { outcome: "dead_letter" as const, httpStatus: null };
    }
  } else if (job.job_kind === "agent_push") {
    const r = await env.DB.prepare(
      `SELECT url, signing_secret, consecutive_failures, status, kind, signature_format, subscription_id, events_json
       FROM agent_push_targets
       WHERE org_id = ? AND id = ?`,
    )
      .bind(job.org_id, job.target_id)
      .first<{
        url: string;
        signing_secret: string;
        consecutive_failures: number;
        status: string;
        kind: string;
        signature_format: string | null;
        subscription_id: string | null;
        events_json: string | null;
      }>();
    const runnable = Boolean(
      r && (r.status === "active" || (job.replay && r.status === "disabled_circuit")),
    );
    if (!r || !runnable) return { outcome: "skipped" as const };
    if (!matchesAgentPushEvents(r.events_json, job.event_type)) {
      return { outcome: "skipped" as const };
    }
    url = r.url;
    secretEnc = r.signing_secret;
    fails = r.consecutive_failures;
    const kind = parseAgentPushKind(r.kind);
    const format = kind && parsePushSignatureFormat(r.signature_format, kind);
    if (!kind || !format) return { outcome: "skipped" as const };
    targetKind = kind;
    targetSignatureFormat = format;
    targetSubscriptionId = r.subscription_id ?? null;
  } else {
    const r = await env.DB.prepare(
      `SELECT url, signing_secret, consecutive_failures, status FROM webhook_endpoints WHERE org_id = ? AND id = ?`,
    )
      .bind(job.org_id, job.target_id)
      .first<{
        url: string;
        signing_secret: string;
        consecutive_failures: number;
        status: string;
      }>();
    const runnable = Boolean(
      r && (r.status === "active" || (job.replay && r.status === "disabled_circuit")),
    );
    if (!r || !runnable) return { outcome: "skipped" as const };
    url = r.url;
    secretEnc = r.signing_secret;
    fails = r.consecutive_failures;
  }

  const dl = (st: number | null, err: string, expiredApprovalId?: string) =>
    recordPushDeadLetter(env, {
      ...(expiredApprovalId ? { expiredApprovalId } : {}),
      orgId: job.org_id,
      jobKind: job.job_kind,
      targetId: job.target_id,
      eventId: job.event_id,
      eventType: job.event_type,
      attempts: job.attempt,
      httpStatus: st,
      error: err,
      payload: job,
    });

  if ("ok" in egress) {
    const nowIso = new Date().toISOString();
    const idempotencyKey = await sha256Hex(
      JSON.stringify(["egress-provider-unavailable", job.org_id, job.delivery_id, egress.reason]),
    );
    await upsertOrgDelivery(env, job, "blocked_ssrf", null, egress.reason, nowIso);
    await recordPushDeadLetter(env, {
      orgId: job.org_id,
      jobKind: job.job_kind,
      targetId: job.target_id,
      eventId: job.event_id,
      eventType: job.event_type,
      attempts: job.attempt,
      httpStatus: null,
      error: egress.reason,
      payload: job,
      idempotencyKey,
    });
    return { outcome: "dead_letter" as const, httpStatus: null, reason: egress.reason };
  }
  const outboundFetcher = egress.fetcher;

  let approval;
  if (typeof roomId === "string" && job.job_kind !== "agent_push") {
    if (job.payload.room_id && job.payload.room_id !== roomId)
      return { outcome: "skipped" as const };
    const destination = await sha256Hex(JSON.stringify([url, ctxId, secretEnc]));
    approval = await externalApproval(
      env,
      job,
      roomId,
      typeof job.payload.actor_id === "string" ? job.payload.actor_id : "system",
      `${job.job_kind}:${job.target_id}:${job.event_id}:${destination}`,
    );
    if (!approval) return { outcome: "approval_required" as const };
    if (approval.expiredApprovalId) {
      await dl(null, "APPROVAL_RECOVERY_EXPIRED", approval.expiredApprovalId);
      return { outcome: "dead_letter" as const, httpStatus: null };
    }
  }
  const nowIso = new Date().toISOString();
  const pinned = await resolveAndPinSafeEgressTarget(url, dnsFetcher, { requireDnsAnswer: true });
  if (!pinned.ok) {
    await approval?.finish?.();
    await upsertOrgDelivery(env, job, "blocked_ssrf", null, pinned.reason, nowIso);
    await dl(null, pinned.reason);
    return { outcome: "dead_letter" as const, httpStatus: null };
  }

  const bodyObj =
    job.job_kind === "a2a_push"
      ? {
          id: job.target_id,
          contextId: ctxId,
          event: job.event_type,
          timestamp: nowIso,
          data: job.payload,
        }
      : job.job_kind === "agent_push"
        ? formatAgentPushBody(targetKind, targetSubscriptionId, job, nowIso)
        : {
            id: job.event_id,
            type: job.event_type,
            org_id: job.org_id,
            ...(job.room_id ? { room_id: job.room_id } : {}),
            ...(job.seq != null ? { seq: job.seq } : {}),
            ...(job.employee_id ? { employee_id: job.employee_id } : {}),
            occurred_at: nowIso,
            data: job.payload,
          };
  const rawBody = JSON.stringify(bodyObj);

  const useStandardWebhooks =
    job.job_kind === "agent_push" &&
    (targetSignatureFormat === "standard_webhooks" ||
      targetKind === "standard_webhooks" ||
      targetKind === "mcp_event");

  let httpStatus: number | null = null;
  let errMsg = "DELIVERY_FAILED";
  let ok = false;
  let nonRetryable = false;
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-kumiro-event": job.event_type,
      "x-kumiro-delivery": job.delivery_id,
      "x-kumiro-attempt": String(job.attempt),
    };
    if (useStandardWebhooks && !secretEnc) throw new Error("INVALID_WEBHOOK_SECRET");
    if (secretEnc) {
      const s = await decryptPushSecret(env, job.org_id, secretEnc, useStandardWebhooks);
      const tsSec = Math.floor(Date.now() / 1000);
      if (useStandardWebhooks) {
        const msgId = `msg_${job.delivery_id}`;
        headers["webhook-id"] = msgId;
        headers["webhook-timestamp"] = String(tsSec);
        headers["webhook-signature"] = await signStandardWebhook(s, msgId, tsSec, rawBody);
        headers["user-agent"] =
          targetKind === "mcp_event" ? "Kumiro-MCP-Events/1.0" : "Kumiro-Webhooks/1.0";
      } else {
        headers["x-kumiro-signature-256"] = await signWebhookPayload(s, tsSec, rawBody);
        headers["user-agent"] = "Kumiro-Webhooks/1.0";
      }
    } else {
      headers["user-agent"] = "Kumiro-A2A/1.0";
      headers["x-kumiro-a2a-event"] = job.event_type;
      if (a2aNotificationToken) {
        headers["x-a2a-notification-token"] = a2aNotificationToken;
      }
    }
    if (targetSubscriptionId) {
      headers["X-MCP-Subscription-Id"] = targetSubscriptionId;
    }
    const pinnedFetcher = createIpPinnedFetch(
      outboundFetcher,
      pinned.hostname,
      pinned.pinnedIps,
      dnsFetcher,
    );
    const res = await fetchWithTimeout(
      pinnedFetcher,
      pinned.url.toString(),
      { method: "POST", redirect: "manual", headers, body: rawBody },
      timeoutMs,
    );
    httpStatus = res.status;
    if (res.status >= 200 && res.status < 300) ok = true;
    else errMsg = `HTTP_${res.status}`;
    res.body?.cancel().catch(() => {});
  } catch (err) {
    nonRetryable = isNonRetryableDeliveryError(err);
    errMsg = err instanceof Error ? err.message.slice(0, 200) : "NETWORK_ERROR";
  }

  const tbl =
    job.job_kind === "org_webhook"
      ? "webhook_endpoints"
      : job.job_kind === "agent_push"
        ? "agent_push_targets"
        : null;
  if (ok) {
    await approval?.finish?.();
    await upsertOrgDelivery(env, job, "delivered", httpStatus, null, nowIso);
    if (tbl)
      await env.DB.prepare(
        `UPDATE ${tbl} SET consecutive_failures = 0, status = 'active', updated_at = ? WHERE org_id = ? AND id = ?`,
      )
        .bind(nowIso, job.org_id, job.target_id)
        .run();
    return { outcome: "delivered" as const, httpStatus };
  }
  await upsertOrgDelivery(env, job, "failed", httpStatus, errMsg, nowIso);
  if (!nonRetryable && retryable(httpStatus) && job.attempt < MAX_PUSH_ATTEMPTS) {
    const delaySeconds = backoffDelaySeconds(job.attempt);
    await approval?.finish?.(true);
    await env.AGENT_DELIVERY.send({ ...job, attempt: job.attempt + 1 }, { delaySeconds });
    return { outcome: "retried" as const, httpStatus, delaySeconds };
  }
  await approval?.finish?.();
  if (tbl) {
    const nextF = fails + 1;
    const nextSt = nextF >= CIRCUIT_BREAKER_THRESHOLD ? "disabled_circuit" : "active";
    await env.DB.prepare(
      `UPDATE ${tbl} SET consecutive_failures = ?, status = ?, updated_at = ? WHERE org_id = ? AND id = ?`,
    )
      .bind(nextF, nextSt, nowIso, job.org_id, job.target_id)
      .run();
  }
  await dl(httpStatus, errMsg);
  return { outcome: "dead_letter" as const, httpStatus };
}

export async function requireManagedEmployee(c: Ctx, verifyActive = false) {
  const actor = await requireHumanManager(c);
  if (!actor.ok) return { ok: false as const, response: actor.response };
  const empId = c.req.param("employeeId") ?? "";
  if (!isId(empId, "emp"))
    return {
      ok: false as const,
      response: jsonErr(c, 404, "NOT_FOUND", "Employee was not found."),
    };
  if (verifyActive) {
    const emp = await c.env.DB.prepare(
      `SELECT id FROM employees WHERE org_id = ? AND id = ? AND status = 'active'`,
    )
      .bind(actor.orgId, empId)
      .first<{ id: string }>();
    if (!emp)
      return {
        ok: false as const,
        response: jsonErr(c, 404, "NOT_FOUND", "Employee was not found."),
      };
  }
  return { ok: true as const, orgId: actor.orgId, userId: actor.userId, empId };
}

export const jsonErr = (c: Ctx, status: 400 | 404 | 502 | 503, code: string, message: string) =>
  c.json({ error: { code, message, request_id: c.get("requestId") } }, status);

export async function readJsonObj(c: Ctx): Promise<Record<string, unknown> | null> {
  try {
    const p: unknown = await c.req.json();
    return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function registerPushTargetRoutes(app: ApiApp): void {
  app.get("/orgs/:orgId/agents/:employeeId/push-targets", async (c) => {
    const auth = await requireManagedEmployee(c);
    if (!auth.ok) return auth.response;
    const rows = await c.env.DB.prepare(SQL.lsTgt).bind(auth.orgId, auth.empId).all();
    return c.json({ targets: rows.results ?? [] });
  });

  app.post("/orgs/:orgId/agents/:employeeId/push-targets", async (c) => {
    const auth = await requireManagedEmployee(c, true);
    if (!auth.ok) return auth.response;
    const body = await readJsonObj(c);
    if (!body) return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    const kind = parseAgentPushKind(body.kind);
    if (!kind) return jsonErr(c, 400, "INVALID_INPUT", "Invalid push target kind.");
    const signatureFormat = parsePushSignatureFormat(body.signature_format, kind);
    if (!signatureFormat) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid signature_format.");
    }
    const eventsJson = parsePushTargetEvents(body.events);
    if (!eventsJson) {
      return jsonErr(c, 400, "INVALID_INPUT", "events must be a non-empty array of event names.");
    }
    let subscriptionId: string | null = null;
    if (body.subscription_id !== undefined && body.subscription_id !== null) {
      if (typeof body.subscription_id !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "subscription_id must be a string.");
      }
      const trimmedSub = body.subscription_id.trim();
      if (trimmedSub.length === 0 || trimmedSub.length > 128 || /[\r\n\0]/.test(trimmedSub)) {
        return jsonErr(c, 400, "INVALID_INPUT", "Invalid subscription_id.");
      }
      subscriptionId = trimmedSub;
    }
    const check = assertSafeWebhookUrl(typeof body.url === "string" ? body.url.trim() : "");
    if (!check.ok) return jsonErr(c, 400, check.reason, "Push target URL rejected.");

    const useStdSecret =
      signatureFormat === "standard_webhooks" ||
      kind === "standard_webhooks" ||
      kind === "mcp_event";
    const suppliedRaw = body.secret !== undefined ? body.secret : body.signing_secret;
    let secretValue: string;
    if (suppliedRaw !== undefined) {
      if (typeof suppliedRaw !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "signing_secret must be a string.");
      }
      const trimmedSecret = suppliedRaw.trim();
      if (useStdSecret) {
        try {
          decodeStandardWebhookSecret(trimmedSecret);
        } catch {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "Standard Webhooks secret must be valid base64 of at least 16 bytes.",
          );
        }
        secretValue = trimmedSecret.startsWith(WHSEC_PREFIX)
          ? trimmedSecret
          : `${WHSEC_PREFIX}${trimmedSecret}`;
      } else {
        if (trimmedSecret.length < 16 || trimmedSecret.length > 512) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "signing_secret must be between 16 and 512 characters.",
          );
        }
        secretValue = trimmedSecret;
      }
    } else {
      secretValue = useStdSecret
        ? generateStandardWebhookSecret()
        : `${WHSEC_PREFIX}${randomHex(24)}`;
    }

    const id = makeG2Id("apt");
    let stored: string;
    try {
      stored = await encryptOrgEnvelopeV2(c.env, auth.orgId, secretValue);
    } catch (err) {
      if (err instanceof KmsEnvelopeError && err.code === "KMS_KEK_UNCONFIGURED" && !useStdSecret) {
        try {
          stored = await protectSigningSecret(c.env, secretValue);
        } catch (v1Err) {
          if (v1Err instanceof WebhookKeyMissingError) {
            return jsonErr(
              c,
              503,
              "WEBHOOK_ENCRYPTION_KEY_MISSING",
              "Encryption key is not configured.",
            );
          }
          throw v1Err;
        }
      } else if (err instanceof KmsEnvelopeError) {
        return c.json(
          { error: { code: err.code, message: err.message, request_id: c.get("requestId") } },
          err.httpStatus,
        );
      } else {
        throw err;
      }
    }
    const now = new Date().toISOString();
    const row = await c.env.DB.prepare(SQL.upTgt)
      .bind(
        id,
        auth.orgId,
        auth.empId,
        kind,
        check.url.toString(),
        stored,
        signatureFormat,
        subscriptionId,
        eventsJson,
        auth.userId,
        now,
        now,
      )
      .first<{ id: string }>();
    return c.json(
      {
        id: row?.id ?? id,
        employee_id: auth.empId,
        kind,
        url: check.url.toString(),
        signature_format: signatureFormat,
        subscription_id: subscriptionId,
        events: JSON.parse(eventsJson) as string[],
        status: "active",
        signing_secret: secretValue,
      },
      201,
    );
  });

  app.delete("/orgs/:orgId/agents/:employeeId/push-targets/:targetId", async (c) => {
    const auth = await requireManagedEmployee(c);
    if (!auth.ok) return auth.response;
    const tid = c.req.param("targetId");
    const res = await c.env.DB.prepare(
      `DELETE FROM agent_push_targets WHERE org_id = ? AND employee_id = ? AND id = ?`,
    )
      .bind(auth.orgId, auth.empId, tid)
      .run();
    if (!res.meta.changes) return jsonErr(c, 404, "NOT_FOUND", "Push target not found.");
    return c.json({ ok: true, id: tid });
  });

  app.get("/orgs/:orgId/push-dead-letters", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const rows = await c.env.DB.prepare(SQL.lsDl).bind(actor.orgId).all();
    return c.json({ dead_letters: rows.results ?? [] });
  });

  app.post("/orgs/:orgId/push-dead-letters/:deadLetterId/replay", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const dlId = c.req.param("deadLetterId");
    const row = await c.env.DB.prepare(
      `SELECT payload_json FROM push_delivery_dead_letters WHERE org_id = ? AND id = ?`,
    )
      .bind(actor.orgId, dlId)
      .first<{ payload_json: string }>();
    if (!row) return jsonErr(c, 404, "NOT_FOUND", "Dead letter not found.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json);
    } catch {
      return jsonErr(c, 400, "INVALID_INPUT", "Dead-letter payload cannot be replayed.");
    }
    const isBridgeReplay = Boolean(
      parsed &&
      typeof parsed === "object" &&
      (parsed as { kind?: string }).kind === "v7_chat_bridge_outbound",
    );
    if (
      !isPushDeliveryJob(parsed) &&
      !isHostedRunnerJob(parsed) &&
      !isMcpEventJob(parsed) &&
      !isBridgeReplay
    )
      return jsonErr(c, 400, "INVALID_INPUT", "Dead-letter payload type cannot be replayed.");
    const parsedObj = parsed as { payload_ref?: unknown; payload?: { payload_ref?: unknown } };
    if (parsedObj.payload_ref === true || parsedObj.payload?.payload_ref === true) {
      return jsonErr(
        c,
        400,
        "PAYLOAD_REF_NOT_REPLAYABLE",
        "Oversized dead-letter reference payloads cannot be replayed without full payload.",
      );
    }
    if (isBridgeReplay) {
      const rec = parsed as { body?: unknown; body_redacted?: unknown };
      if (rec.body_redacted === true || typeof rec.body !== "string" || !rec.body.trim()) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "Redacted chat-bridge dead-letter payloads cannot be replayed.",
        );
      }
    }
    await c.env.AGENT_DELIVERY.send({
      ...(parsed as Record<string, unknown>),
      attempt: 1,
      replay: true,
    });
    return c.json({ ok: true, replayed_id: dlId });
  });
}
