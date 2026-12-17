import { isId, redactSecrets, sha256Hex, type DomainEvent } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { randomHex } from "./gateway-auth";
import { isUltraFlagEnabled } from "./ultra-flags";
import { isV7GatewayEnabled } from "./v7-flag";
import { externalApproval, requiresOutboundApproval } from "./room-approvals";
import {
  assertSafeWebhookUrl,
  CIRCUIT_BREAKER_THRESHOLD,
  createIpPinnedFetch,
  fetchWithTimeout,
  protectSigningSecret,
  requireHumanManager,
  resolveAndPinSafeEgressTarget,
  revealSigningSecret,
  signWebhookPayload,
  WebhookKeyMissingError,
} from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export const MAX_PUSH_ATTEMPTS = 5;
const MAX_DLQ_JSON_BYTES = 16_384;
export type PushJobKind = "org_webhook" | "a2a_push" | "agent_push";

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

export const isPushDeliveryJob = (b: unknown): b is PushDeliveryQueueJob =>
  Boolean(b && typeof b === "object" && (b as { kind?: string }).kind === "v7_push_delivery");

export const isHostedRunnerJob = (b: unknown): b is HostedRunnerQueueJob =>
  Boolean(b && typeof b === "object" && (b as { kind?: string }).kind === "v7_hosted_runner");

export const isPushDeadLetterNotice = (b: unknown): boolean =>
  Boolean(b && typeof b === "object" && (b as { kind?: string }).kind === "v7_push_dead_letter");

export const makeG2Id = (prefix: string) => `${prefix}_${randomHex(16)}`;
export const deterministicDeliveryId = async (eventId: string, targetId: string) =>
  `whd_${(await sha256Hex(`${eventId}:${targetId}`)).slice(0, 24)}`;
export const backoffDelaySeconds = (attempt: number): number =>
  Math.min(300, 5 * 2 ** Math.max(0, attempt - 1));
const retryable = (st: number | null) => st === null || st === 408 || st === 429 || st >= 500;
const SQL = {
  insDl: `INSERT INTO push_delivery_dead_letters (id, org_id, job_kind, target_id, event_id, event_type, attempts, last_http_status, last_error, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  upDel: `INSERT INTO webhook_deliveries (id, org_id, endpoint_id, event_id, event_type, status, attempt_count, last_http_status, last_error, delivered_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, attempt_count = excluded.attempt_count, last_http_status = excluded.last_http_status, last_error = excluded.last_error, delivered_at = COALESCE(excluded.delivered_at, webhook_deliveries.delivered_at)`,
  upTgt: `INSERT INTO agent_push_targets (id, org_id, employee_id, kind, url, signing_secret, status, created_by_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?) ON CONFLICT(org_id, employee_id, url) DO UPDATE SET kind = excluded.kind, signing_secret = excluded.signing_secret, status = 'active', consecutive_failures = 0, updated_at = excluded.updated_at RETURNING id`,
  lsTgt: `SELECT id, kind, url, status, consecutive_failures, created_at, updated_at FROM agent_push_targets WHERE org_id = ? AND employee_id = ? ORDER BY created_at DESC`,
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
  },
  emitQueue = true,
): Promise<string> {
  // Queue redelivery must not duplicate a recovery timeout or its DLQ notice.
  const id = i.expiredApprovalId ? `pdl_${i.expiredApprovalId}` : makeG2Id("pdl");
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
  return (await executePushDeliveryJob(env, job, fetcher, timeoutMs, dnsFetcher)).outcome;
}

export async function executePushDeliveryJob(
  env: Env,
  job: PushDeliveryQueueJob,
  fetcher: typeof fetch = (...a) => globalThis.fetch(...a),
  timeoutMs = 5_000,
  dnsFetcher: typeof fetch = (...a) => globalThis.fetch(...a),
) {
  const w2A2aPushAllowed =
    job.job_kind === "a2a_push" && isUltraFlagEnabled(env, "W2_MCP_MODERN_ENABLED");
  if (!isV7GatewayEnabled(env) && !w2A2aPushAllowed) return { outcome: "skipped" as const };
  let url: string;
  let secretEnc: string | null = null;
  let a2aNotificationToken: string | null = null;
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
      url = r.push_url.startsWith("enc:v1:")
        ? await revealSigningSecret(env, r.push_url)
        : r.push_url;
      if (r.push_token_hash?.startsWith("enc:v1:")) {
        a2aNotificationToken = await revealSigningSecret(env, r.push_token_hash);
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
  } else {
    const tbl = job.job_kind === "org_webhook" ? "webhook_endpoints" : "agent_push_targets";
    const r = await env.DB.prepare(
      `SELECT url, signing_secret, consecutive_failures, status FROM ${tbl} WHERE org_id = ? AND id = ?`,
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

  let httpStatus: number | null = null;
  let errMsg = "DELIVERY_FAILED";
  let ok = false;
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-kumiro-event": job.event_type,
      "x-kumiro-delivery": job.delivery_id,
      "x-kumiro-attempt": String(job.attempt),
    };
    if (secretEnc) {
      const s = await revealSigningSecret(env, secretEnc);
      headers["x-kumiro-signature-256"] = await signWebhookPayload(
        s,
        Math.floor(Date.now() / 1000),
        rawBody,
      );
      headers["user-agent"] = "Kumiro-Webhooks/1.0";
    } else {
      headers["user-agent"] = "Kumiro-A2A/1.0";
      headers["x-kumiro-a2a-event"] = job.event_type;
      if (a2aNotificationToken) {
        headers["x-a2a-notification-token"] = a2aNotificationToken;
      }
    }
    const pinnedFetcher = createIpPinnedFetch(
      fetcher,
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
  if (retryable(httpStatus) && job.attempt < MAX_PUSH_ATTEMPTS) {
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
    const kind = body.kind === "a2a_push" || body.kind === "bot_api" ? body.kind : "webhook";
    const check = assertSafeWebhookUrl(typeof body.url === "string" ? body.url.trim() : "");
    if (!check.ok) return jsonErr(c, 400, check.reason, "Push target URL rejected.");

    const id = makeG2Id("apt");
    const secret = `whsec_${randomHex(24)}`;
    let stored: string;
    try {
      stored = await protectSigningSecret(c.env, secret);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        return jsonErr(
          c,
          503,
          "WEBHOOK_ENCRYPTION_KEY_MISSING",
          "Encryption key is not configured.",
        );
      }
      throw err;
    }
    const now = new Date().toISOString();
    const row = await c.env.DB.prepare(SQL.upTgt)
      .bind(id, auth.orgId, auth.empId, kind, check.url.toString(), stored, auth.userId, now, now)
      .first<{ id: string }>();
    return c.json(
      {
        id: row?.id ?? id,
        employee_id: auth.empId,
        kind,
        url: check.url.toString(),
        status: "active",
        signing_secret: secret,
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
    if (!isPushDeliveryJob(parsed) && !isHostedRunnerJob(parsed) && !isBridgeReplay)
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
