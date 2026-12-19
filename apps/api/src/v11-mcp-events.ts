import { isId, sameSecret } from "@ai-company/domain";
import { randomHex } from "./gateway-auth";
import type { McpEventQueueJob } from "./push-queue";
import { decodeStandardWebhookSecret, generateStandardWebhookSecret } from "./standard-webhooks";
import { isSpeculativeBranchRoom } from "./v10-time-travel-branching";
import { encryptOrgEnvelopeV2, KmsEnvelopeError } from "./v9-finops-kms-v2";
import {
  assertSafeWebhookUrl,
  createIpPinnedFetch,
  fetchWithTimeout,
  resolveAndPinSafeEgressTarget,
} from "./webhooks-route";

export const MCP_EVENT_TYPES = [
  "room.message.created",
  "room.message.mentioned",
  "task.assigned",
  "task.updated",
  "approval.requested",
] as const;

export type McpEventType = (typeof MCP_EVENT_TYPES)[number];

const MCP_EVENT_TYPE_SET = new Set<string>(MCP_EVENT_TYPES);
const WHSEC_PREFIX = "whsec_";
const MAX_SUBSCRIPTIONS_PER_EMPLOYEE = 10;
const CHALLENGE_TIMEOUT_MS = 5_000;
const MAX_CHALLENGE_RESPONSE_BYTES = 4_096;
const DEFAULT_TTL_SECONDS = 86_400;
const MIN_TTL_SECONDS = 300;
const MAX_TTL_SECONDS = 604_800;
const MAX_CLIENT_ID_LENGTH = 256;
const MAX_ENQUEUE_PER_EVENT = 50;
const MAX_SUBSCRIPTION_SCAN_ROWS = 200;

export interface SubscribeMcpEventsInput {
  orgId: string;
  roomId: string;
  employeeId: string;
  clientId?: string | null;
  events: unknown;
  callbackUrl: string;
  secret?: string;
  ttlSeconds?: number;
}

export interface SubscribeMcpEventsDeps {
  fetcher?: typeof fetch;
  dnsFetcher?: typeof fetch;
  now?: () => number;
}

export type SubscribeMcpEventsResult =
  | {
      ok: true;
      subscription_id: string;
      events: McpEventType[];
      callback_url: string;
      refresh_before: string;
      secret: string;
    }
  | {
      ok: false;
      status: 400 | 401 | 402 | 403 | 404 | 409 | 410 | 413 | 429 | 500 | 503;
      code: string;
      message: string;
    };

export interface UnsubscribeMcpEventsInput {
  orgId: string;
  employeeId: string;
  subscriptionId: string;
}

export type UnsubscribeMcpEventsResult =
  | { ok: true; subscription_id: string; status: "revoked" }
  | { ok: false; status: 400 | 404; code: string; message: string };

export interface EnqueueMcpEventDeliveriesInput {
  orgId: string;
  roomId: string;
  eventId: string;
  eventType: string;
  payload: unknown;
  targetEmployeeIds?: readonly string[];
}

export function isMcpEventType(value: string): value is McpEventType {
  return MCP_EVENT_TYPE_SET.has(value);
}

export function listMcpEvents(): { events: McpEventType[] } {
  return { events: [...MCP_EVENT_TYPES] };
}

function randomChallengeBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
  deadlineMs = Date.now() + CHALLENGE_TIMEOUT_MS,
): Promise<string | null> {
  const declaredRaw = res.headers.get("content-length");
  if (declaredRaw !== null && declaredRaw.trim() !== "") {
    const declared = Number(declaredRaw);
    if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
  }
  if (!res.body) {
    return "";
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        await reader.cancel().catch(() => {});
        return null;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("CHALLENGE_TIMEOUT")), remainingMs);
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
        const { value, done } = result;
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      } catch {
        if (timer !== undefined) clearTimeout(timer);
        await reader.cancel().catch(() => {});
        return null;
      }
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function normalizeSubscribedEvents(raw: unknown): McpEventType[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MCP_EVENT_TYPES.length * 2) {
    return null;
  }
  const out: McpEventType[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !isMcpEventType(item)) {
      return null;
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out.length > 0 ? out : null;
}

function clampTtlSeconds(raw: number | undefined): number | null {
  if (raw === undefined) {
    return DEFAULT_TTL_SECONDS;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return null;
  }
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.floor(raw)));
}

function parseSubscriptionEvents(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

export async function subscribeMcpEvents(
  env: Env,
  input: SubscribeMcpEventsInput,
  deps?: SubscribeMcpEventsDeps,
): Promise<SubscribeMcpEventsResult> {
  if (!isId(input.orgId, "org") || !isId(input.roomId, "room") || !isId(input.employeeId, "emp")) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "Invalid subscription scope.",
    };
  }
  const events = normalizeSubscribedEvents(input.events);
  if (!events) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "events must be a non-empty subset of supported MCP event types.",
    };
  }
  let clientId: string | null = null;
  if (input.clientId !== undefined && input.clientId !== null) {
    if (typeof input.clientId !== "string") {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "clientId must be a string.",
      };
    }
    const trimmedClient = input.clientId.trim();
    if (trimmedClient.length > MAX_CLIENT_ID_LENGTH || /[\r\n\0]/.test(trimmedClient)) {
      return { ok: false, status: 400, code: "INVALID_INPUT", message: "Invalid clientId." };
    }
    clientId = trimmedClient.length > 0 ? trimmedClient : null;
  }
  const ttlSeconds = clampTtlSeconds(input.ttlSeconds);
  if (ttlSeconds === null) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "ttlSeconds must be a finite number.",
    };
  }

  let plainSecret: string;
  if (input.secret !== undefined) {
    if (typeof input.secret !== "string") {
      return { ok: false, status: 400, code: "INVALID_INPUT", message: "secret must be a string." };
    }
    const trimmedSecret = input.secret.trim();
    try {
      decodeStandardWebhookSecret(trimmedSecret);
    } catch {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "secret must be a valid Standard Webhooks base64 key (at least 16 bytes).",
      };
    }
    plainSecret = trimmedSecret.startsWith(WHSEC_PREFIX)
      ? trimmedSecret
      : `${WHSEC_PREFIX}${trimmedSecret}`;
  } else {
    plainSecret = generateStandardWebhookSecret();
  }

  const rawCallback = typeof input.callbackUrl === "string" ? input.callbackUrl.trim() : "";
  const urlCheck = assertSafeWebhookUrl(rawCallback);
  if (!urlCheck.ok) {
    return {
      ok: false,
      status: 400,
      code: urlCheck.reason,
      message: "Callback URL rejected.",
    };
  }

  const nowMs = deps?.now ? deps.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const countRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n
     FROM v11_mcp_event_subscriptions
     WHERE org_id = ? AND employee_id = ? AND status = 'active' AND refresh_before > ?`,
  )
    .bind(input.orgId, input.employeeId, nowIso)
    .first<{ n: number }>();
  if ((countRow?.n ?? 0) >= MAX_SUBSCRIPTIONS_PER_EMPLOYEE) {
    return {
      ok: false,
      status: 409,
      code: "SUBSCRIPTION_LIMIT_REACHED",
      message: "Maximum of 10 active MCP event subscriptions per employee reached.",
    };
  }

  const fetcher: typeof fetch = deps?.fetcher ?? ((...a) => globalThis.fetch(...a));
  const dnsFetcher: typeof fetch = deps?.dnsFetcher ?? ((...a) => globalThis.fetch(...a));
  const pinned = await resolveAndPinSafeEgressTarget(urlCheck.url.toString(), dnsFetcher, {
    requireDnsAnswer: true,
  });
  if (!pinned.ok) {
    return {
      ok: false,
      status: 400,
      code: pinned.reason,
      message: "Callback URL rejected by egress security policy.",
    };
  }

  const challenge = randomChallengeBase64Url(32);
  const challengeDeadlineMs = Date.now() + CHALLENGE_TIMEOUT_MS;
  const pinnedFetcher = createIpPinnedFetch(fetcher, pinned.hostname, pinned.pinnedIps, dnsFetcher);
  let res: Response;
  try {
    const remainingMs = Math.max(1, challengeDeadlineMs - Date.now());
    res = await fetchWithTimeout(
      pinnedFetcher,
      pinned.url.toString(),
      {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(remainingMs),
        headers: {
          "content-type": "application/json",
          "user-agent": "Kumiro-MCP-Events/1.0",
        },
        body: JSON.stringify({ type: "verification", challenge }),
      },
      remainingMs,
    );
  } catch {
    return {
      ok: false,
      status: 400,
      code: "CHALLENGE_FAILED",
      message: "Callback verification request failed.",
    };
  }

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    return {
      ok: false,
      status: 400,
      code: "CHALLENGE_FAILED",
      message: "Callback verification must not redirect.",
    };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return {
      ok: false,
      status: 400,
      code: "CHALLENGE_FAILED",
      message: `Callback verification returned HTTP ${res.status}.`,
    };
  }

  const responseText = await readBoundedResponseText(
    res,
    MAX_CHALLENGE_RESPONSE_BYTES,
    challengeDeadlineMs,
  );
  if (responseText === null) {
    return {
      ok: false,
      status: 400,
      code: "CHALLENGE_FAILED",
      message: "Callback verification response exceeded 4096 bytes.",
    };
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(responseText);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "CHALLENGE_FAILED",
      message: "Callback verification response must be valid JSON.",
    };
  }
  const echoed =
    parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
      ? (parsedBody as { challenge?: unknown }).challenge
      : null;
  if (typeof echoed !== "string" || !sameSecret(echoed, challenge)) {
    return {
      ok: false,
      status: 400,
      code: "CHALLENGE_FAILED",
      message: "Callback verification challenge mismatch.",
    };
  }

  let secretEnc: string;
  try {
    secretEnc = await encryptOrgEnvelopeV2(env, input.orgId, plainSecret);
  } catch (err) {
    if (err instanceof KmsEnvelopeError) {
      return {
        ok: false,
        status: err.httpStatus,
        code: err.code,
        message: err.message,
      };
    }
    return {
      ok: false,
      status: 503,
      code: "KMS_ENCRYPTION_UNAVAILABLE",
      message: "Subscription secret encryption is unavailable.",
    };
  }

  const subscriptionId = `mcpsub_${randomHex(16)}`;
  const insertNowMs = deps?.now ? deps.now() : Date.now();
  const insertNowIso = new Date(insertNowMs).toISOString();
  const refreshBefore = new Date(insertNowMs + ttlSeconds * 1000).toISOString();
  const callbackUrl = pinned.url.toString();
  const eventsJson = JSON.stringify(events);

  const inserted = await env.DB.prepare(
    `INSERT INTO v11_mcp_event_subscriptions (
       id, org_id, room_id, employee_id, client_id, callback_url,
       secret_enc, events_json, status, refresh_before, created_at, updated_at
     )
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?
     WHERE (
       SELECT COUNT(*)
       FROM v11_mcp_event_subscriptions
       WHERE org_id = ? AND employee_id = ? AND status = 'active' AND refresh_before > ?
     ) < ?`,
  )
    .bind(
      subscriptionId,
      input.orgId,
      input.roomId,
      input.employeeId,
      clientId,
      callbackUrl,
      secretEnc,
      eventsJson,
      refreshBefore,
      insertNowIso,
      insertNowIso,
      input.orgId,
      input.employeeId,
      insertNowIso,
      MAX_SUBSCRIPTIONS_PER_EMPLOYEE,
    )
    .run();

  if (!(inserted.meta.changes > 0)) {
    return {
      ok: false,
      status: 409,
      code: "SUBSCRIPTION_LIMIT_REACHED",
      message: "Maximum of 10 active MCP event subscriptions per employee reached.",
    };
  }

  return {
    ok: true,
    subscription_id: subscriptionId,
    events,
    callback_url: callbackUrl,
    refresh_before: refreshBefore,
    secret: plainSecret,
  };
}

export async function unsubscribeMcpEvents(
  env: Env,
  input: UnsubscribeMcpEventsInput,
): Promise<UnsubscribeMcpEventsResult> {
  if (
    !isId(input.orgId, "org") ||
    !isId(input.employeeId, "emp") ||
    typeof input.subscriptionId !== "string" ||
    input.subscriptionId.trim().length === 0 ||
    input.subscriptionId.length > 128
  ) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "Invalid unsubscribe request.",
    };
  }
  const nowIso = new Date().toISOString();
  const updated = await env.DB.prepare(
    `UPDATE v11_mcp_event_subscriptions
     SET status = 'revoked', updated_at = ?
     WHERE id = ? AND org_id = ? AND employee_id = ? AND status = 'active'`,
  )
    .bind(nowIso, input.subscriptionId, input.orgId, input.employeeId)
    .run();
  if (!(updated.meta.changes > 0)) {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: "Active subscription was not found.",
    };
  }
  return { ok: true, subscription_id: input.subscriptionId, status: "revoked" };
}

export async function enqueueMcpEventDeliveries(
  env: Env,
  input: EnqueueMcpEventDeliveriesInput,
): Promise<number> {
  if (
    !isId(input.orgId, "org") ||
    !isId(input.roomId, "room") ||
    !isMcpEventType(input.eventType) ||
    typeof input.eventId !== "string" ||
    input.eventId.length === 0 ||
    !env.AGENT_DELIVERY ||
    typeof env.AGENT_DELIVERY.send !== "function"
  ) {
    return 0;
  }

  let targetSet: Set<string> | null = null;
  if (input.eventType === "room.message.mentioned") {
    targetSet = new Set((input.targetEmployeeIds ?? []).filter((id) => isId(id, "emp")));
    if (targetSet.size === 0) {
      return 0;
    }
  }

  const nowIso = new Date().toISOString();
  const rows = await env.DB.prepare(
    `SELECT s.id, s.employee_id, s.events_json
     FROM v11_mcp_event_subscriptions s
     JOIN organizations o
       ON o.id = s.org_id AND o.status = 'active'
     JOIN rooms r
       ON r.org_id = s.org_id AND r.id = s.room_id AND r.status = 'active'
     JOIN employees e
       ON e.org_id = s.org_id AND e.id = s.employee_id
      AND e.status = 'active' AND e.display_name != '[deleted]'
     JOIN room_memberships m
       ON m.org_id = s.org_id AND m.room_id = s.room_id AND m.employee_id = s.employee_id
      AND m.status = 'active'
     WHERE s.org_id = ? AND s.room_id = ? AND s.status = 'active' AND s.refresh_before > ?
     ORDER BY s.created_at ASC
     LIMIT ?`,
  )
    .bind(input.orgId, input.roomId, nowIso, MAX_SUBSCRIPTION_SCAN_ROWS)
    .all<{ id: string; employee_id: string; events_json: string }>();

  const candidates = rows.results ?? [];
  if (candidates.length === 0) {
    return 0;
  }
  try {
    if (await isSpeculativeBranchRoom(env.DB, input.orgId, input.roomId)) {
      return 0;
    }
  } catch {
    // Fail closed: never enqueue external deliveries when branch state is uncertain.
    return 0;
  }

  const payloadJson = JSON.stringify(input.payload ?? {});
  let queued = 0;
  for (const sub of candidates) {
    if (targetSet && !targetSet.has(sub.employee_id)) {
      continue;
    }
    const subscribed = parseSubscriptionEvents(sub.events_json);
    if (!subscribed.includes(input.eventType)) {
      continue;
    }
    await env.AGENT_DELIVERY.send({
      kind: "v11_mcp_event_delivery",
      org_id: input.orgId,
      room_id: input.roomId,
      employee_id: sub.employee_id,
      subscription_id: sub.id,
      event_id: input.eventId,
      event_type: input.eventType,
      payload_json: payloadJson,
      attempt: 1,
    } satisfies McpEventQueueJob);
    queued += 1;
    if (queued >= MAX_ENQUEUE_PER_EVENT) {
      break;
    }
  }
  return queued;
}
