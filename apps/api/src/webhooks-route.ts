import { createId, isId } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { randomHex } from "./gateway-auth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

const CIRCUIT_BREAKER_THRESHOLD = 5;
const REPLAY_WINDOW_SECONDS = 300;
const MAX_INBOUND_BODY_BYTES = 65_536;

function isPrivateIpv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === undefined || b === undefined) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT RFC 6598
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function parseStrictIpv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

export function assertSafeWebhookUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; reason: string } {
  if (typeof rawUrl !== "string" || rawUrl.length < 10 || rawUrl.length > 2048) {
    return { ok: false, reason: "INVALID_URL" };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "INVALID_URL" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "HTTPS_REQUIRED" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "CREDENTIALS_NOT_ALLOWED" };
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) {
    return { ok: false, reason: "INVALID_HOST" };
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host === "metadata.google.internal"
  ) {
    return { ok: false, reason: "SSRF_BLOCKED_HOST" };
  }
  // Block integer/hex/octal obfuscated IPs (e.g. 2130706433 or 0x7f000001 or 0177.0.0.1)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return { ok: false, reason: "SSRF_BLOCKED_IP" };
  }
  if (/^0\d+\./.test(host) || /\.0\d+/.test(host)) {
    return { ok: false, reason: "SSRF_BLOCKED_IP" };
  }
  const ipv4 = parseStrictIpv4(host);
  if (ipv4) {
    if (isPrivateIpv4(ipv4)) {
      return { ok: false, reason: "SSRF_BLOCKED_PRIVATE_IP" };
    }
    return { ok: true, url: parsed };
  }
  // IPv6 literal in URL hostname is wrapped in [...] or contains colons
  if (host.startsWith("[") || host.includes(":")) {
    const bare = host.replace(/^\[|\]$/g, "");
    if (
      bare === "::1" ||
      bare === "::" ||
      bare.startsWith("fc") ||
      bare.startsWith("fd") ||
      bare.startsWith("fe80") ||
      bare.startsWith("::ffff:") ||
      bare.startsWith("0:0:0:0:0:0:0:")
    ) {
      return { ok: false, reason: "SSRF_BLOCKED_PRIVATE_IPV6" };
    }
  }
  if (!host.includes(".")) {
    return { ok: false, reason: "SSRF_BLOCKED_SINGLE_LABEL" };
  }
  return { ok: true, url: parsed };
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signWebhookPayload(
  secret: string,
  timestampSec: number,
  rawBody: string,
): Promise<string> {
  const mac = await hmacSha256Hex(secret, `${timestampSec}.${rawBody}`);
  return `t=${timestampSec},v1=${mac}`;
}

export async function verifyWebhookSignature(
  secret: string,
  signatureHeader: string | undefined,
  rawBody: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!signatureHeader) return false;
  let tsPart: string | null = null;
  let v1Part: string | null = null;
  for (const part of signatureHeader.split(",")) {
    const [k, v] = part.trim().split("=", 2);
    if (k === "t" && v) tsPart = v;
    if (k === "v1" && v) v1Part = v;
  }
  if (!tsPart || !v1Part || !/^\d{10,12}$/.test(tsPart) || !/^[0-9a-f]{64}$/i.test(v1Part)) {
    return false;
  }
  const ts = Number(tsPart);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > REPLAY_WINDOW_SECONDS) {
    return false;
  }
  const expected = await hmacSha256Hex(secret, `${ts}.${rawBody}`);
  return timingSafeEqualHex(expected, v1Part.toLowerCase());
}

export async function dispatchOrgWebhooks(
  env: Env,
  orgId: string,
  eventType: string,
  eventId: string,
  payload: Record<string, unknown>,
  fetcher: typeof fetch = fetch,
): Promise<{ attempted: number; delivered: number; failed: number; blocked: number }> {
  const rows = await env.DB.prepare(
    `SELECT id, url, signing_secret, events_json, consecutive_failures
     FROM webhook_endpoints
     WHERE org_id = ? AND status = 'active'
     LIMIT 25`,
  )
    .bind(orgId)
    .all<{
      id: string;
      url: string;
      signing_secret: string;
      events_json: string;
      consecutive_failures: number;
    }>();

  const rawBody = JSON.stringify({
    id: eventId,
    type: eventType,
    org_id: orgId,
    occurred_at: new Date().toISOString(),
    data: payload,
  });

  let attempted = 0;
  let delivered = 0;
  let failed = 0;
  let blocked = 0;

  for (const endpoint of rows.results) {
    let subscribed: string[] = [];
    try {
      const parsed: unknown = JSON.parse(endpoint.events_json);
      if (Array.isArray(parsed)) {
        subscribed = parsed.filter((item): item is string => typeof item === "string");
      }
    } catch {
      subscribed = [];
    }
    if (!subscribed.includes("*") && !subscribed.includes(eventType)) {
      continue;
    }

    attempted += 1;
    const deliveryId = createId("whd");
    const nowIso = new Date().toISOString();
    const urlCheck = assertSafeWebhookUrl(endpoint.url);
    if (!urlCheck.ok) {
      blocked += 1;
      await env.DB.prepare(
        `INSERT INTO webhook_deliveries
           (id, org_id, endpoint_id, event_id, event_type, status, last_error, created_at)
         VALUES (?, ?, ?, ?, ?, 'blocked_ssrf', ?, ?)`,
      )
        .bind(deliveryId, orgId, endpoint.id, eventId, eventType, urlCheck.reason, nowIso)
        .run();
      continue;
    }

    const ts = Math.floor(Date.now() / 1000);
    const sig = await signWebhookPayload(endpoint.signing_secret, ts, rawBody);
    let httpStatus: number | null = null;
    let errorMsg: string | null = null;
    let ok = false;

    try {
      const res = await fetcher(urlCheck.url.toString(), {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "user-agent": "Kumiro-Webhooks/1.0",
          "x-kumiro-event": eventType,
          "x-kumiro-delivery": deliveryId,
          "x-kumiro-signature-256": sig,
        },
        body: rawBody,
      });
      httpStatus = res.status;
      if (res.status >= 200 && res.status < 300) {
        ok = true;
      } else {
        errorMsg = `HTTP_${res.status}`;
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message.slice(0, 200) : "NETWORK_ERROR";
    }

    if (ok) {
      delivered += 1;
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO webhook_deliveries
             (id, org_id, endpoint_id, event_id, event_type, status, last_http_status, delivered_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'delivered', ?, ?, ?)`,
        ).bind(deliveryId, orgId, endpoint.id, eventId, eventType, httpStatus, nowIso, nowIso),
        env.DB.prepare(
          `UPDATE webhook_endpoints SET consecutive_failures = 0, updated_at = ? WHERE org_id = ? AND id = ?`,
        ).bind(nowIso, orgId, endpoint.id),
      ]);
    } else {
      failed += 1;
      const nextFailures = endpoint.consecutive_failures + 1;
      const nextStatus = nextFailures >= CIRCUIT_BREAKER_THRESHOLD ? "disabled_circuit" : "active";
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO webhook_deliveries
             (id, org_id, endpoint_id, event_id, event_type, status, last_http_status, last_error, created_at)
           VALUES (?, ?, ?, ?, ?, 'failed', ?, ?, ?)`,
        ).bind(deliveryId, orgId, endpoint.id, eventId, eventType, httpStatus, errorMsg, nowIso),
        env.DB.prepare(
          `UPDATE webhook_endpoints
           SET consecutive_failures = ?, status = ?, updated_at = ?
           WHERE org_id = ? AND id = ?`,
        ).bind(nextFailures, nextStatus, nowIso, orgId, endpoint.id),
      ]);
    }
  }

  return { attempted, delivered, failed, blocked };
}

async function requireHumanManager(
  c: Ctx,
): Promise<{ ok: true; orgId: string; userId: string } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  const requestId = c.get("requestId");
  if (!isId(orgId, "org")) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Organization was not found.",
            request_id: requestId,
          },
        },
        404,
      ),
    };
  }
  const auth = c.req.header("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!/^hum_[0-9a-f]{64}$/.test(token)) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Human session is required.",
            request_id: requestId,
          },
        },
        401,
      ),
    };
  }
  const verified = await c.env.ORGANIZATION.getByName(`org:${orgId}`).verifyHumanSession({
    orgId,
    token,
  });
  if (verified.decision !== "ALLOW" || !verified.userId) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Human session is not valid.",
            request_id: requestId,
          },
        },
        401,
      ),
    };
  }
  const authz = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: "human",
    actorId: verified.userId,
    action: "organization.policy.manage",
    resourceType: "organization",
    resourceId: orgId,
  });
  if (authz.decision !== "ALLOW") {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: authz.reason,
            message: "Manager permission is required.",
            request_id: requestId,
          },
        },
        403,
      ),
    };
  }
  return { ok: true, orgId, userId: verified.userId };
}

export function registerWebhookRoutes(app: ApiApp): void {
  app.post("/orgs/:orgId/webhooks", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const requestId = c.get("requestId");

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid JSON body.", request_id: requestId } },
        400,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "Invalid webhook body.", request_id: requestId },
        },
        400,
      );
    }
    const rec = body as Record<string, unknown>;
    const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
    const check = assertSafeWebhookUrl(rawUrl);
    if (!check.ok) {
      return c.json(
        {
          error: {
            code: check.reason,
            message: "Webhook URL was rejected by security policy.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const description =
      typeof rec.description === "string" ? rec.description.trim().slice(0, 200) : "";
    const events =
      Array.isArray(rec.events) &&
      rec.events.length > 0 &&
      rec.events.every((e) => typeof e === "string" && e.length > 0 && e.length <= 64)
        ? [...new Set(rec.events as string[])]
        : ["*"];

    const id = createId("whk");
    const signingSecret = `whsec_${randomHex(24)}`;
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO webhook_endpoints
         (id, org_id, url, description, signing_secret, events_json, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    )
      .bind(
        id,
        actor.orgId,
        check.url.toString(),
        description,
        signingSecret,
        JSON.stringify(events),
        actor.userId,
        now,
        now,
      )
      .run();

    c.header("cache-control", "no-store");
    return c.json(
      {
        id,
        url: check.url.toString(),
        description,
        events,
        signing_secret: signingSecret,
        status: "active",
        created_at: now,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/webhooks", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;

    const rows = await c.env.DB.prepare(
      `SELECT id, url, description, events_json, status, consecutive_failures, created_at, updated_at
       FROM webhook_endpoints
       WHERE org_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
    )
      .bind(actor.orgId)
      .all<{
        id: string;
        url: string;
        description: string;
        events_json: string;
        status: string;
        consecutive_failures: number;
        created_at: string;
        updated_at: string;
      }>();

    return c.json({
      webhooks: rows.results.map((r) => ({
        id: r.id,
        url: r.url,
        description: r.description,
        events: JSON.parse(r.events_json) as string[],
        status: r.status,
        consecutive_failures: r.consecutive_failures,
        created_at: r.created_at,
        updated_at: r.updated_at,
      })),
    });
  });

  app.delete("/orgs/:orgId/webhooks/:hookId", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const requestId = c.get("requestId");
    const hookId = c.req.param("hookId");
    if (!isId(hookId, "whk")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Webhook was not found.", request_id: requestId } },
        404,
      );
    }
    const res = await c.env.DB.prepare(`DELETE FROM webhook_endpoints WHERE org_id = ? AND id = ?`)
      .bind(actor.orgId, hookId)
      .run();
    if (res.meta.changes !== 1) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Webhook was not found.", request_id: requestId } },
        404,
      );
    }
    return c.json({ id: hookId, deleted: true });
  });

  app.post("/orgs/:orgId/inbound-hooks", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const requestId = c.get("requestId");

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid JSON body.", request_id: requestId } },
        400,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Invalid inbound hook body.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const rec = body as Record<string, unknown>;
    const roomId = typeof rec.room_id === "string" ? rec.room_id.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim().slice(0, 80) : "Inbound Hook";
    const targetAction = rec.target_action === "task.create" ? "task.create" : "room.message";

    if (!isId(roomId, "room")) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Valid room_id is required.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const room = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM rooms WHERE org_id = ? AND id = ? AND status = 'active'`,
    )
      .bind(actor.orgId, roomId)
      .first();
    if (!room) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Room was not found.", request_id: requestId } },
        404,
      );
    }

    const id = createId("inh");
    const signingSecret = `inhsec_${randomHex(24)}`;
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO inbound_webhook_hooks
         (id, org_id, room_id, name, signing_secret, target_action, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
      .bind(id, actor.orgId, roomId, name, signingSecret, targetAction, actor.userId, now)
      .run();

    c.header("cache-control", "no-store");
    return c.json(
      {
        id,
        room_id: roomId,
        name,
        target_action: targetAction,
        signing_secret: signingSecret,
        ingest_path: `/v1/hooks/${id}`,
        created_at: now,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/inbound-hooks", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;

    const rows = await c.env.DB.prepare(
      `SELECT id, room_id, name, target_action, status, created_at
       FROM inbound_webhook_hooks
       WHERE org_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
    )
      .bind(actor.orgId)
      .all<{
        id: string;
        room_id: string;
        name: string;
        target_action: string;
        status: string;
        created_at: string;
      }>();

    return c.json({ inbound_hooks: rows.results });
  });

  app.delete("/orgs/:orgId/inbound-hooks/:hookId", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const requestId = c.get("requestId");
    const hookId = c.req.param("hookId");
    if (!isId(hookId, "inh")) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Inbound hook was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }
    const res = await c.env.DB.prepare(
      `DELETE FROM inbound_webhook_hooks WHERE org_id = ? AND id = ?`,
    )
      .bind(actor.orgId, hookId)
      .run();
    if (res.meta.changes !== 1) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Inbound hook was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }
    return c.json({ id: hookId, deleted: true });
  });

  app.post("/v1/hooks/:hookId", async (c) => {
    const requestId = c.get("requestId");
    const hookId = c.req.param("hookId");
    if (!isId(hookId, "inh")) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Inbound hook was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }

    const hook = await c.env.DB.prepare(
      `SELECT id, org_id, room_id, name, signing_secret, target_action, status, created_by
       FROM inbound_webhook_hooks
       WHERE id = ? AND status = 'active'`,
    )
      .bind(hookId)
      .first<{
        id: string;
        org_id: string;
        room_id: string;
        name: string;
        signing_secret: string;
        target_action: "room.message" | "task.create";
        status: string;
        created_by: string;
      }>();
    if (!hook) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Inbound hook was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }

    let rawBody: string;
    try {
      rawBody = await c.req.text();
    } catch {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "Could not read body.", request_id: requestId },
        },
        400,
      );
    }
    if (new TextEncoder().encode(rawBody).byteLength > MAX_INBOUND_BODY_BYTES) {
      return c.json(
        {
          error: {
            code: "PAYLOAD_TOO_LARGE",
            message: "Payload exceeds 64 KiB.",
            request_id: requestId,
          },
        },
        413,
      );
    }

    const verified = await verifyWebhookSignature(
      hook.signing_secret,
      c.req.header("x-kumiro-signature-256"),
      rawBody,
    );
    if (!verified) {
      return c.json(
        {
          error: {
            code: "SIGNATURE_INVALID",
            message: "Webhook signature verification failed.",
            request_id: requestId,
          },
        },
        401,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "Invalid JSON payload.", request_id: requestId },
        },
        400,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "Expected JSON object.", request_id: requestId },
        },
        400,
      );
    }
    const payload = parsed as Record<string, unknown>;
    const idempotencyKey =
      c.req.header("x-idempotency-key")?.trim() || `inh_${hook.id.slice(-12)}_${randomHex(8)}`;

    if (hook.target_action === "task.create") {
      const title = typeof payload.title === "string" ? payload.title.trim().slice(0, 120) : "";
      const objective =
        typeof payload.objective === "string" ? payload.objective.trim().slice(0, 2000) : "";
      if (!title || !objective) {
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "title and objective are required for task.create hooks.",
              request_id: requestId,
            },
          },
          400,
        );
      }
      const res = await c.env.TASK.getByName(`tasks:${hook.org_id}`).execute({
        orgId: hook.org_id,
        actorType: "human",
        actorId: hook.created_by,
        idempotencyKey,
        command: "create",
        taskId: null,
        assigneeId: null,
        title,
        objective,
        roomId: hook.room_id,
        dependsOn: [],
      });
      if (res.decision !== "ALLOW") {
        return c.json(
          {
            error: {
              code: res.reason,
              message: "Task creation was rejected.",
              request_id: requestId,
            },
          },
          403,
        );
      }
      return c.json(
        { ok: true, action: "task.create", task_id: res.taskId, state: res.state },
        201,
      );
    }

    const text =
      typeof payload.text === "string"
        ? payload.text.trim()
        : typeof payload.body === "string"
          ? payload.body.trim()
          : "";
    if (!text || text.length > 2000) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "text (1..2000 chars) is required for room.message hooks.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const posted = await c.env.ROOM.getByName(`room:${hook.org_id}:${hook.room_id}`).postMessage({
      orgId: hook.org_id,
      roomId: hook.room_id,
      actorType: "human",
      actorId: hook.created_by,
      body: `[${hook.name}] ${text}`.slice(0, 2000),
      idempotencyKey,
    });
    if (posted.decision !== "ALLOW" || !posted.event) {
      return c.json(
        {
          error: {
            code: posted.reason,
            message: "Room message was rejected.",
            request_id: requestId,
          },
        },
        403,
      );
    }
    return c.json(
      { ok: true, action: "room.message", seq: posted.event.seq, event_id: posted.event.event_id },
      201,
    );
  });
}
