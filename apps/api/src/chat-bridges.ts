import { isId, redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Hono } from "hono";
import {
  backoffDelaySeconds,
  jsonErr,
  makeG2Id,
  MAX_PUSH_ATTEMPTS,
  readJsonObj,
  recordPushDeadLetter,
} from "./push-queue";
import {
  buildInboundEnvelope,
  evaluateInboundPolicy,
  isUnifiedAdaptersEnabled,
} from "./events/inbound-envelope";
import { externalApproval } from "./room-approvals";
import { saveParticipantMode } from "./sse-stream";
import { isV7GatewayEnabled } from "./v7-flag";
import {
  fetchWithTimeout,
  hmacSha256Hex,
  protectSigningSecret,
  requireHumanManager,
  revealSigningSecret,
  timingSafeEqualHex,
} from "./webhooks-route";

type ApiApp = Hono<{ Bindings: Env; Variables: { requestId: string } }>;
export type ChatBridgePlatform = "telegram" | "slack" | "discord" | "zalo";
const PLATFORMS = new Set<ChatBridgePlatform>(["telegram", "slack", "discord", "zalo"]);
const retryable = (st: number | null) => st === null || st === 408 || st === 429 || st >= 500;
const SQL = {
  getByOrg: `SELECT id, org_id, room_id, employee_id, platform, external_channel_id, bot_token_enc, webhook_secret_enc, allow_agent_trigger, status FROM chat_app_bridges WHERE org_id = ? AND id = ?`,
  getHook: `SELECT id, org_id, room_id, employee_id, platform, external_channel_id, bot_token_enc, webhook_secret_enc, allow_agent_trigger, status FROM chat_app_bridges WHERE id = ? AND platform = ? AND status = 'active'`,
  listRoom: `SELECT id, room_id, employee_id, platform, external_channel_id, bot_token_hint, allow_agent_trigger, status, created_at, updated_at FROM chat_app_bridges WHERE org_id = ? AND room_id = ? ORDER BY created_at DESC`,
  memOk: `SELECT 1 AS ok FROM room_memberships WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active'`,
  activeMember: `SELECT 1 AS ok
    FROM room_memberships m
    JOIN employees e
      ON e.org_id = m.org_id AND e.id = m.employee_id
     AND e.status = 'active' AND e.display_name != '[deleted]'
    WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ? AND m.status = 'active'`,

  delBridge: `DELETE FROM chat_app_bridges WHERE org_id = ? AND room_id = ? AND id = ?`,
  upsert: `INSERT INTO chat_app_bridges (id, org_id, room_id, employee_id, platform, external_channel_id, bot_token_enc, webhook_secret_enc, bot_token_hint, allow_agent_trigger, status, created_by_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?) ON CONFLICT(org_id, platform, external_channel_id, employee_id) DO UPDATE SET room_id = excluded.room_id, bot_token_enc = excluded.bot_token_enc, webhook_secret_enc = excluded.webhook_secret_enc, bot_token_hint = excluded.bot_token_hint, allow_agent_trigger = excluded.allow_agent_trigger, status = 'active', updated_at = excluded.updated_at RETURNING id`,
  claimInbound: `INSERT OR IGNORE INTO chat_bridge_inbound_messages (org_id, bridge_id, platform, external_message_id, room_seq, created_at) VALUES (?, ?, ?, ?, NULL, ?)`,
  setInboundSeq: `UPDATE chat_bridge_inbound_messages SET room_seq = ? WHERE org_id = ? AND bridge_id = ? AND external_message_id = ?`,
  releaseInbound: `DELETE FROM chat_bridge_inbound_messages WHERE org_id = ? AND bridge_id = ? AND external_message_id = ?`,
} as const;

export interface ChatBridgeQueueJob {
  kind: "v7_chat_bridge_outbound";
  org_id: string;
  room_id: string;
  bridge_id: string;
  employee_id: string;
  seq: number;
  event_id: string;
  actor_type: "human" | "employee" | "system" | "external_chat";
  actor_id: string;
  body: string;
  attempt: number;
}

export const isChatBridgeJob = (b: unknown): b is ChatBridgeQueueJob =>
  Boolean(
    b && typeof b === "object" && (b as { kind?: string }).kind === "v7_chat_bridge_outbound",
  );

export function sanitizeChatBridgeDeadLetterPayload(job: ChatBridgeQueueJob) {
  return {
    kind: job.kind,
    org_id: job.org_id,
    room_id: job.room_id,
    bridge_id: job.bridge_id,
    employee_id: job.employee_id,
    seq: job.seq,
    event_id: job.event_id,
    actor_type: job.actor_type,
    actor_id: job.actor_id,
    attempt: job.attempt,
    body_redacted: true as const,
  };
}

interface BridgeRow {
  id: string;
  org_id: string;
  room_id: string;
  employee_id: string;
  platform: ChatBridgePlatform;
  external_channel_id: string;
  bot_token_enc: string;
  webhook_secret_enc: string;
  allow_agent_trigger: number;
  status: string;
}

export function buildOutboundRequest(
  p: ChatBridgePlatform,
  ch: string,
  tok: string,
  text: string,
): { url: string; headers: Record<string, string>; body: string } {
  const ct = "application/json";
  if (p === "telegram")
    return {
      url: `https://api.telegram.org/bot${encodeURIComponent(tok)}/sendMessage`,
      headers: { "content-type": ct },
      body: JSON.stringify({ chat_id: ch, text }),
    };
  if (p === "slack")
    return {
      url: "https://slack.com/api/chat.postMessage",
      headers: { "content-type": ct, authorization: `Bearer ${tok}` },
      body: JSON.stringify({ channel: ch, text }),
    };
  if (p === "discord")
    return {
      url: `https://discord.com/api/v10/channels/${encodeURIComponent(ch)}/messages`,
      headers: { "content-type": ct, authorization: `Bot ${tok}` },
      body: JSON.stringify({ content: text }),
    };
  return {
    url: "https://openapi.zalo.me/v3.0/oa/message/cs",
    headers: { "content-type": ct, access_token: tok },
    body: JSON.stringify({ recipient: { user_id: ch }, message: { text } }),
  };
}

export async function executeChatBridgeJob(
  env: Env,
  job: ChatBridgeQueueJob,
  fetcher: typeof fetch = fetch,
  timeoutMs = 5_000,
) {
  if (!isV7GatewayEnabled(env)) return { outcome: "skipped" as const };
  const b = await env.DB.prepare(SQL.getByOrg).bind(job.org_id, job.bridge_id).first<BridgeRow>();
  if (!b || b.status !== "active") return { outcome: "skipped" as const };
  if (job.actor_type === "employee" && job.actor_id === b.employee_id)
    return { outcome: "skipped" as const };
  if (job.actor_type === "external_chat" && job.actor_id.endsWith(`:${b.id}`))
    return { outcome: "skipped" as const };

  if (b.room_id !== job.room_id || b.employee_id !== job.employee_id)
    return { outcome: "skipped" as const };
  const activeMember = await env.DB.prepare(SQL.activeMember)
    .bind(job.org_id, b.room_id, b.employee_id)
    .first<{ ok: number }>();
  if (!activeMember) return { outcome: "skipped" as const };
  const destination = await sha256Hex(JSON.stringify([b.external_channel_id, b.bot_token_enc]));
  const approval = await externalApproval(
    env,
    job,
    job.room_id,
    job.actor_id,
    `${b.platform}:${b.id}:${job.seq}:${destination}`,
  );
  if (!approval) return { outcome: "approval_required" as const };
  const deadLetter = async (
    httpStatus: number | null,
    error: string,
    expiredApprovalId?: string,
  ) => {
    await recordPushDeadLetter(env, {
      orgId: job.org_id,
      jobKind: "chat_bridge",
      targetId: b.id,
      eventId: job.event_id,
      eventType: "room.message.created",
      attempts: job.attempt,
      httpStatus,
      error,
      payload: sanitizeChatBridgeDeadLetterPayload(job),
      ...(expiredApprovalId ? { expiredApprovalId } : {}),
    });
    return { outcome: "dead_letter" as const, httpStatus };
  };
  if (approval.expiredApprovalId)
    return deadLetter(null, "APPROVAL_RECOVERY_EXPIRED", approval.expiredApprovalId);
  const token = await revealSigningSecret(env, b.bot_token_enc);
  const truncatedBody =
    job.body.length > 1800 ? `${job.body.slice(0, 1785)}… [truncated]` : job.body;
  const req = buildOutboundRequest(
    b.platform,
    b.external_channel_id,
    token,
    `[Kumiro #${job.seq}] ${truncatedBody}`,
  );
  let httpStatus: number | null = null,
    errMsg = "CHAT_BRIDGE_FAILED",
    ok = false;
  try {
    const res = await fetchWithTimeout(
      fetcher,
      req.url,
      { method: "POST", redirect: "manual", headers: req.headers, body: req.body },
      timeoutMs,
    );
    httpStatus = res.status;
    if (res.ok && b.platform === "slack") {
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (j.ok === false) errMsg = `SLACK_${j.error ?? "ERROR"}`;
      else ok = true;
    } else if (res.ok) ok = true;
    else errMsg = `HTTP_${res.status}`;
  } catch (err) {
    errMsg = err instanceof Error ? err.message.slice(0, 200) : "NETWORK_ERROR";
  }

  const stub = env.ROOM.getByName(`room:${job.org_id}:${job.room_id}`);
  const actor = {
    orgId: job.org_id,
    roomId: job.room_id,
    actorType: "employee" as const,
    actorId: b.employee_id,
  };
  const ack = (status: "done" | "failed", detail?: string) =>
    stub
      .ackDelivery({ ...actor, seq: job.seq, status, ...(detail ? { detail } : {}) })
      .catch(() => {});
  if (ok) {
    await approval.finish?.();
    await ack("done");
    return { outcome: "delivered" as const, httpStatus };
  }
  if (
    (errMsg === "NETWORK_ERROR" || !errMsg.startsWith("SLACK_")) &&
    retryable(httpStatus) &&
    job.attempt < MAX_PUSH_ATTEMPTS
  ) {
    const delaySeconds = backoffDelaySeconds(job.attempt);
    await approval.finish?.(true);
    await env.AGENT_DELIVERY.send({ ...job, attempt: job.attempt + 1 }, { delaySeconds });
    return { outcome: "retried" as const, httpStatus, delaySeconds };
  }
  await approval.finish?.();
  await ack("failed", redactSecrets(errMsg).slice(0, 200));
  return deadLetter(httpStatus, errMsg);
}

function isFreshUnixTimestamp(raw: unknown, nowMs = Date.now()): boolean {
  const n = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return false;
  const tsMs = n > 1e12 ? n : n * 1000;
  return Math.abs(nowMs - tsMs) <= 300_000;
}

function parseInboundMessage(p: ChatBridgePlatform, ch: string, j: Record<string, unknown>) {
  const skip = { ignore: true as const, sender: "", text: "", externalId: "" };
  const okMsg = (sender: string, text: unknown, externalId: string) =>
    typeof text === "string" && text.trim() && externalId
      ? { ignore: false as const, sender, text: text.trim(), externalId }
      : skip;

  if (p === "telegram") {
    // Ignore edited updates rather than re-posting duplicate room messages.
    if (j.edited_message !== undefined && j.message === undefined) return skip;
    const m = (j.message ?? null) as Record<string, unknown> | null;
    if (!m) return skip;
    const f = (m.from ?? {}) as { is_bot?: boolean; username?: string; first_name?: string };
    const chat = (m.chat ?? {}) as { id?: unknown };
    const msgId = m.message_id;
    if (
      f.is_bot ||
      String(chat.id ?? "") !== ch ||
      (typeof msgId !== "number" && typeof msgId !== "string") ||
      !String(msgId).trim()
    ) {
      return skip;
    }
    return okMsg(
      f.username || f.first_name || "tg_user",
      m.text ?? m.caption,
      `tg:${ch}:${String(msgId).trim()}`,
    );
  }

  if (p === "slack") {
    const ev = (j.event ?? null) as Record<string, unknown> | null;
    if (
      !ev ||
      (ev.type !== "message" && ev.type !== "app_mention") ||
      ev.bot_id ||
      ev.subtype === "bot_message" ||
      String(ev.channel ?? "") !== ch ||
      typeof ev.ts !== "string" ||
      !ev.ts.trim()
    ) {
      return skip;
    }
    // Share dedupe key between `message` and `app_mention` using Slack's canonical event `ts`.
    return okMsg(
      typeof ev.user === "string" ? ev.user : "slack_user",
      ev.text,
      `sl:${ch}:${ev.ts.trim()}`,
    );
  }

  if (p === "discord") {
    const a = (j.author ?? {}) as { bot?: boolean; username?: string };
    const id = j.id;
    if (
      a.bot ||
      String(j.channel_id ?? "") !== ch ||
      (typeof id !== "number" && typeof id !== "string") ||
      !String(id).trim()
    ) {
      return skip;
    }
    return okMsg(a.username || "dc_user", j.content, `dc:${ch}:${String(id).trim()}`);
  }

  const sender = (j.sender ?? {}) as { id?: unknown };
  if (j.event_name !== "user_send_text" || String(sender.id ?? "") !== ch) return skip;
  const msg = (j.message ?? {}) as { text?: unknown; msg_id?: unknown };
  if (
    (typeof msg.msg_id !== "string" && typeof msg.msg_id !== "number") ||
    !String(msg.msg_id).trim()
  ) {
    return skip;
  }
  return okMsg(String(sender.id ?? "zalo_user"), msg.text, `zl:${ch}:${String(msg.msg_id).trim()}`);
}

export function registerChatBridgeRoutes(app: ApiApp): void {
  app.get("/orgs/:orgId/rooms/:roomId/chat-bridges", async (c) => {
    if (!isV7GatewayEnabled(c.env)) return jsonErr(c, 404, "NOT_FOUND", "Not found.");
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const roomId = c.req.param("roomId");
    if (!isId(roomId, "room")) return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
    const rows = await c.env.DB.prepare(SQL.listRoom)
      .bind(actor.orgId, roomId)
      .all<Record<string, unknown>>();
    return c.json({
      bridges: (rows.results ?? []).map((r) => ({
        ...r,
        allow_agent_trigger: Boolean(r.allow_agent_trigger),
      })),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/chat-bridges", async (c) => {
    if (!isV7GatewayEnabled(c.env)) return jsonErr(c, 404, "NOT_FOUND", "Not found.");
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const roomId = c.req.param("roomId");
    if (!isId(roomId, "room")) return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
    const body = await readJsonObj(c);
    if (!body) return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");

    const platform = body.platform as ChatBridgePlatform;
    const empId = typeof body.employee_id === "string" ? body.employee_id.trim() : "";
    const chId =
      typeof body.external_channel_id === "string" ? body.external_channel_id.trim() : "";
    const botToken = typeof body.bot_token === "string" ? body.bot_token.trim() : "";
    const sec = typeof body.webhook_secret === "string" ? body.webhook_secret.trim() : "";
    const allowAgentTrigger = body.allow_agent_trigger === true ? 1 : 0;
    if (
      !PLATFORMS.has(platform) ||
      !isId(empId, "emp") ||
      chId.length < 1 ||
      chId.length > 128 ||
      !botToken ||
      sec.length < 8 ||
      (body.allow_agent_trigger !== undefined && typeof body.allow_agent_trigger !== "boolean")
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Valid platform, active member employee_id, external_channel_id, bot_token & webhook_secret (>=8) are required.",
      );
    }
    const mem = await c.env.DB.prepare(SQL.memOk)
      .bind(actor.orgId, roomId, empId)
      .first<{ ok: number }>();
    if (!mem) return jsonErr(c, 404, "NOT_FOUND", "Agent is not an active member of this room.");

    const encKey =
      (c.env as Env & { WEBHOOK_ENCRYPTION_KEY?: string }).WEBHOOK_ENCRYPTION_KEY?.trim() ?? "";
    if (encKey.length < 16) {
      return jsonErr(
        c,
        503,
        "ENCRYPTION_KEY_REQUIRED",
        "WEBHOOK_ENCRYPTION_KEY (>=16 chars) is required when V7_GATEWAY_ENABLED=1.",
      );
    }
    const hint = botToken.length > 4 ? `...${botToken.slice(-4)}` : "****";
    const id = makeG2Id("chb");
    const now = new Date().toISOString();
    const tokEnc = await protectSigningSecret(c.env, botToken);
    const secEnc = await protectSigningSecret(c.env, sec);
    if (!tokEnc.startsWith("enc:") || !secEnc.startsWith("enc:")) {
      return jsonErr(
        c,
        503,
        "ENCRYPTION_KEY_REQUIRED",
        "Refusing unencrypted bot_token or webhook_secret storage.",
      );
    }
    const row = await c.env.DB.prepare(SQL.upsert)
      .bind(
        id,
        actor.orgId,
        roomId,
        empId,
        platform,
        chId,
        tokEnc,
        secEnc,
        hint,
        allowAgentTrigger,
        actor.userId,
        now,
        now,
      )
      .first<{ id: string }>();
    const bridgeId = row?.id ?? id;
    await saveParticipantMode(c.env.DB, actor.orgId, roomId, empId, "push", now);
    const webhook_url = `${new URL(c.req.url).origin}/v1/bridges/${platform}/${bridgeId}/webhook`;
    return c.json(
      {
        id: bridgeId,
        org_id: actor.orgId,
        room_id: roomId,
        employee_id: empId,
        platform,
        external_channel_id: chId,
        bot_token_hint: hint,
        allow_agent_trigger: Boolean(allowAgentTrigger),
        status: "active",
        webhook_url,
      },
      201,
    );
  });

  app.delete("/orgs/:orgId/rooms/:roomId/chat-bridges/:bridgeId", async (c) => {
    if (!isV7GatewayEnabled(c.env)) return jsonErr(c, 404, "NOT_FOUND", "Not found.");
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const bridgeId = c.req.param("bridgeId");
    const res = await c.env.DB.prepare(SQL.delBridge)
      .bind(actor.orgId, c.req.param("roomId"), bridgeId)
      .run();
    if (!res.meta.changes) return jsonErr(c, 404, "NOT_FOUND", "Chat bridge not found.");
    return c.json({ ok: true, id: bridgeId });
  });

  app.post("/v1/bridges/:platform/:bridgeId/webhook", async (c) => {
    if (!isV7GatewayEnabled(c.env)) return jsonErr(c, 404, "NOT_FOUND", "Not found.");
    const platform = c.req.param("platform") as ChatBridgePlatform;
    const bridgeId = c.req.param("bridgeId");
    if (!PLATFORMS.has(platform)) return jsonErr(c, 404, "NOT_FOUND", "Bridge was not found.");
    const b = await c.env.DB.prepare(SQL.getHook).bind(bridgeId, platform).first<BridgeRow>();
    if (!b) return jsonErr(c, 404, "NOT_FOUND", "Bridge was not found.");

    const rawBody = await c.req.text();
    if (rawBody.length > 65_536) {
      return c.json(
        { error: { code: "PAYLOAD_TOO_LARGE", message: "Webhook payload exceeds 64 KiB limit." } },
        413,
      );
    }
    const secret = await revealSigningSecret(c.env, b.webhook_secret_enc);
    const hdr = (name: string) => c.req.header(name) ?? "";
    let verified = false;
    let j: Record<string, unknown> | null = null;
    if (platform === "telegram") {
      verified = timingSafeEqualHex(hdr("x-telegram-bot-api-secret-token"), secret);
    } else if (platform === "slack") {
      const ts = Number(hdr("x-slack-request-timestamp"));
      if (Number.isInteger(ts) && Math.abs(Math.floor(Date.now() / 1000) - ts) <= 300) {
        verified = timingSafeEqualHex(
          `v0=${await hmacSha256Hex(secret, `v0:${ts}:${rawBody}`)}`,
          hdr("x-slack-signature").toLowerCase(),
        );
      }
    } else if (platform === "discord") {
      verified = timingSafeEqualHex(hdr("x-kumiro-bridge-secret"), secret);
    } else {
      try {
        j = JSON.parse(rawBody) as Record<string, unknown>;
        const zSig = hdr("x-zevent-signature").toLowerCase();
        if (j && !Array.isArray(j) && isFreshUnixTimestamp(j.timestamp) && zSig) {
          const exp = `mac=${await sha256Hex(`${String(j.app_id ?? "")}${rawBody}${String(j.timestamp ?? "")}${secret}`)}`;
          verified = timingSafeEqualHex(zSig, exp.toLowerCase());
        }
      } catch {
        verified = false;
      }
    }
    if (!verified)
      return c.json(
        { error: { code: "INVALID_SIGNATURE", message: "Invalid webhook signature." } },
        401,
      );
    if (!j) {
      try {
        j = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON payload.");
      }
    }
    if (platform === "slack" && j.type === "url_verification" && typeof j.challenge === "string")
      return c.json({ challenge: j.challenge });

    const parsed = parseInboundMessage(platform, b.external_channel_id, j);
    if (parsed.ignore) return c.json({ ok: true, ignored: true });

    // V14 C4: shared inbound policy (flag KUMIRO_V14_UNIFIED_ADAPTERS, default off).
    // A rejected event is acknowledged as ignored so the platform does not retry it.
    if (isUnifiedAdaptersEnabled(c.env)) {
      const decision = evaluateInboundPolicy(
        buildInboundEnvelope({
          source: "webhook",
          orgId: b.org_id,
          roomId: b.room_id,
          actorType: "bridge",
          actorId: b.id,
          kind: "message",
          text: parsed.text,
          clientEventId: parsed.externalId,
        }),
      );
      if (!decision.ok) return c.json({ ok: true, ignored: true, reason: decision.code });
    }

    const claim = await c.env.DB.prepare(SQL.claimInbound)
      .bind(b.org_id, b.id, platform, parsed.externalId, new Date().toISOString())
      .run();
    if (!claim.meta.changes) {
      return c.json({ ok: true, duplicate: true });
    }

    const digest = await sha256Hex(`${b.id}:${parsed.externalId}`);
    const idempotencyKey = `chb_${digest.slice(0, 40)}`;
    const stub = c.env.ROOM.getByName(`room:${b.org_id}:${b.room_id}`);
    let posted: Awaited<ReturnType<typeof stub.postExternalBridgeMessage>>;
    try {
      posted = await stub.postExternalBridgeMessage({
        orgId: b.org_id,
        roomId: b.room_id,
        bridgeId: b.id,
        platform,
        externalSender: parsed.sender,
        employeeId: b.employee_id,
        allowAgentTrigger: Boolean(b.allow_agent_trigger),
        body: `[${platform}/${parsed.sender}]: ${parsed.text}`.slice(0, 1950),
        idempotencyKey,
      });
    } catch {
      await c.env.DB.prepare(SQL.releaseInbound)
        .bind(b.org_id, b.id, parsed.externalId)
        .run()
        .catch(() => {});
      return jsonErr(c, 502, "ROOM_UNAVAILABLE", "Failed to deliver bridge message to room.");
    }
    if (posted.decision !== "ALLOW") {
      await c.env.DB.prepare(SQL.releaseInbound)
        .bind(b.org_id, b.id, parsed.externalId)
        .run()
        .catch(() => {});
      return jsonErr(c, 400, posted.reason, "Failed to post message to room.");
    }
    const seq = posted.event?.seq ?? null;
    if (seq !== null) {
      await c.env.DB.prepare(SQL.setInboundSeq)
        .bind(seq, b.org_id, b.id, parsed.externalId)
        .run()
        .catch(() => {});
    }
    return c.json({ ok: true, seq });
  });
}
