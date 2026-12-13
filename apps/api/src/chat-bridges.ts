import { isId, redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Hono } from "hono";
import { randomHex } from "./gateway-auth";
import {
  backoffDelaySeconds,
  jsonErr,
  makeG2Id,
  MAX_PUSH_ATTEMPTS,
  readJsonObj,
  recordPushDeadLetter,
} from "./push-queue";
import { saveParticipantMode } from "./sse-stream";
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
  getByOrg: `SELECT id, org_id, room_id, employee_id, platform, external_channel_id, bot_token_enc, webhook_secret_enc, status FROM chat_app_bridges WHERE org_id = ? AND id = ?`,
  getHook: `SELECT id, org_id, room_id, employee_id, platform, external_channel_id, bot_token_enc, webhook_secret_enc, status FROM chat_app_bridges WHERE id = ? AND platform = ? AND status = 'active'`,
  listRoom: `SELECT id, room_id, employee_id, platform, external_channel_id, bot_token_hint, status, created_at, updated_at FROM chat_app_bridges WHERE org_id = ? AND room_id = ? ORDER BY created_at DESC`,
  memOk: `SELECT 1 AS ok FROM room_memberships WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active'`,
  delBridge: `DELETE FROM chat_app_bridges WHERE org_id = ? AND room_id = ? AND id = ?`,
  upsert: `INSERT INTO chat_app_bridges (id, org_id, room_id, employee_id, platform, external_channel_id, bot_token_enc, webhook_secret_enc, bot_token_hint, status, created_by_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?) ON CONFLICT(org_id, platform, external_channel_id, employee_id) DO UPDATE SET room_id = excluded.room_id, bot_token_enc = excluded.bot_token_enc, webhook_secret_enc = excluded.webhook_secret_enc, bot_token_hint = excluded.bot_token_hint, status = 'active', updated_at = excluded.updated_at RETURNING id`,
} as const;

export interface ChatBridgeQueueJob {
  kind: "v7_chat_bridge_outbound";
  org_id: string;
  room_id: string;
  bridge_id: string;
  employee_id: string;
  seq: number;
  event_id: string;
  actor_type: "human" | "employee";
  actor_id: string;
  body: string;
  attempt: number;
}

export const isChatBridgeJob = (b: unknown): b is ChatBridgeQueueJob =>
  Boolean(
    b && typeof b === "object" && (b as { kind?: string }).kind === "v7_chat_bridge_outbound",
  );

interface BridgeRow {
  id: string;
  org_id: string;
  room_id: string;
  employee_id: string;
  platform: ChatBridgePlatform;
  external_channel_id: string;
  bot_token_enc: string;
  webhook_secret_enc: string;
  status: string;
}

function buildOutboundRequest(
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
  const b = await env.DB.prepare(SQL.getByOrg).bind(job.org_id, job.bridge_id).first<BridgeRow>();
  if (!b || b.status !== "active") return { outcome: "skipped" as const };
  if (job.actor_type === "employee" && job.actor_id === b.employee_id)
    return { outcome: "skipped" as const };

  const token = await revealSigningSecret(env, b.bot_token_enc);
  const req = buildOutboundRequest(
    b.platform,
    b.external_channel_id,
    token,
    `[Kumiro #${job.seq}] ${job.body.slice(0, 1800)}`,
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
    await ack("done");
    return { outcome: "delivered" as const, httpStatus };
  }
  if (
    (errMsg === "NETWORK_ERROR" || !errMsg.startsWith("SLACK_")) &&
    retryable(httpStatus) &&
    job.attempt < MAX_PUSH_ATTEMPTS
  ) {
    const delaySeconds = backoffDelaySeconds(job.attempt);
    await env.AGENT_DELIVERY.send({ ...job, attempt: job.attempt + 1 }, { delaySeconds });
    return { outcome: "retried" as const, httpStatus, delaySeconds };
  }
  await ack("failed", redactSecrets(errMsg).slice(0, 200));
  await recordPushDeadLetter(env, {
    orgId: job.org_id,
    jobKind: "agent_push",
    targetId: b.id,
    eventId: job.event_id,
    eventType: "room.message.created",
    attempts: job.attempt,
    httpStatus,
    error: errMsg,
    payload: { ...job, body: job.body.slice(0, 500) },
  });
  return { outcome: "dead_letter" as const, httpStatus };
}

function parseInboundMessage(p: ChatBridgePlatform, ch: string, j: Record<string, unknown>) {
  const skip = { ignore: true, sender: "", text: "", key: "" };
  const okMsg = (sender: string, text: unknown, key: string) =>
    typeof text === "string" && text.trim()
      ? { ignore: false, sender, text: text.trim(), key }
      : null;
  if (p === "telegram") {
    const m = (j.message ?? j.edited_message ?? null) as Record<string, unknown> | null;
    if (!m) return skip;
    const f = (m.from ?? {}) as { is_bot?: boolean; username?: string; first_name?: string };
    const chat = (m.chat ?? {}) as { id?: unknown };
    if (f.is_bot || String(chat.id ?? "") !== ch) return skip;
    return okMsg(
      f.username || f.first_name || "tg_user",
      m.text ?? m.caption,
      `chb_tg_${String(j.update_id ?? randomHex(6))}`,
    );
  }
  if (p === "slack") {
    const ev = (j.event ?? null) as Record<string, unknown> | null;
    if (
      !ev ||
      (ev.type !== "message" && ev.type !== "app_mention") ||
      ev.bot_id ||
      ev.subtype === "bot_message" ||
      String(ev.channel ?? "") !== ch
    )
      return skip;
    return okMsg(
      typeof ev.user === "string" ? ev.user : "slack_user",
      ev.text,
      `chb_sl_${String(j.event_id ?? randomHex(6))}`,
    );
  }
  if (p === "discord") {
    const a = (j.author ?? {}) as { bot?: boolean; username?: string };
    if (a.bot || String(j.channel_id ?? "") !== ch) return skip;
    return okMsg(a.username || "dc_user", j.content, `chb_dc_${String(j.id ?? randomHex(6))}`);
  }
  const sender = (j.sender ?? {}) as { id?: unknown };
  if (j.event_name !== "user_send_text" || String(sender.id ?? "") !== ch) return skip;
  const msg = (j.message ?? {}) as { text?: unknown; msg_id?: unknown };
  return okMsg(
    String(sender.id ?? "zalo_user"),
    msg.text,
    `chb_zl_${String(msg.msg_id ?? randomHex(6))}`,
  );
}

export function registerChatBridgeRoutes(app: ApiApp): void {
  app.get("/orgs/:orgId/rooms/:roomId/chat-bridges", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const roomId = c.req.param("roomId");
    if (!isId(roomId, "room")) return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
    const rows = await c.env.DB.prepare(SQL.listRoom).bind(actor.orgId, roomId).all();
    return c.json({ bridges: rows.results ?? [] });
  });

  app.post("/orgs/:orgId/rooms/:roomId/chat-bridges", async (c) => {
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
    if (
      !PLATFORMS.has(platform) ||
      !isId(empId, "emp") ||
      chId.length < 1 ||
      chId.length > 128 ||
      !botToken ||
      sec.length < 8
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

    const envExt = c.env as Env & { ENV?: string; WEBHOOK_ENCRYPTION_KEY?: string };
    const hosted = envExt.ENV === "prod-kumiro" || envExt.ENV === "staging-kumiro";
    if (hosted && (!envExt.WEBHOOK_ENCRYPTION_KEY || envExt.WEBHOOK_ENCRYPTION_KEY.length < 16)) {
      return jsonErr(
        c,
        503,
        "CHAT_BRIDGE_ENCRYPTION_NOT_CONFIGURED",
        "Encryption key is not configured.",
      );
    }
    const hint = botToken.length > 4 ? `...${botToken.slice(-4)}` : "****";
    const id = makeG2Id("chb");
    const now = new Date().toISOString();
    const tokEnc = await protectSigningSecret(c.env, botToken);
    const secEnc = await protectSigningSecret(c.env, sec);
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
        status: "active",
        webhook_url,
      },
      201,
    );
  });

  app.delete("/orgs/:orgId/rooms/:roomId/chat-bridges/:bridgeId", async (c) => {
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
    if (platform === "telegram")
      verified = timingSafeEqualHex(hdr("x-telegram-bot-api-secret-token"), secret);
    else if (platform === "slack") {
      const ts = Number(hdr("x-slack-request-timestamp"));
      if (Number.isInteger(ts) && Math.abs(Math.floor(Date.now() / 1000) - ts) <= 300) {
        verified = timingSafeEqualHex(
          `v0=${await hmacSha256Hex(secret, `v0:${ts}:${rawBody}`)}`,
          hdr("x-slack-signature").toLowerCase(),
        );
      }
    } else if (platform === "discord")
      verified = timingSafeEqualHex(hdr("x-kumiro-bridge-secret"), secret);
    else {
      verified = timingSafeEqualHex(hdr("x-kumiro-bridge-secret"), secret);
      const zSig = hdr("x-zevent-signature").toLowerCase();
      if (!verified && zSig) {
        try {
          j = JSON.parse(rawBody) as Record<string, unknown>;
          const exp = `mac=${await sha256Hex(`${String(j.app_id ?? "")}${rawBody}${String(j.timestamp ?? "")}${secret}`)}`;
          verified = timingSafeEqualHex(zSig, exp.toLowerCase());
        } catch {
          verified = false;
        }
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
    if (!parsed || parsed.ignore) return c.json({ ok: true, ignored: true });
    const idempotencyKey = parsed.key
      .replace(/[^A-Za-z0-9_-]/g, "_")
      .padEnd(10, "0")
      .slice(0, 64);
    const stub = c.env.ROOM.getByName(`room:${b.org_id}:${b.room_id}`);
    const actor = {
      orgId: b.org_id,
      roomId: b.room_id,
      actorType: "employee" as const,
      actorId: b.employee_id,
    };
    const posted = await stub.postMessage({
      ...actor,
      body: `[${platform}/${parsed.sender}]: ${parsed.text}`.slice(0, 1950),
      idempotencyKey,
    });
    if (posted.decision !== "ALLOW")
      return jsonErr(c, 400, posted.reason, "Failed to post message to room.");
    await stub.heartbeat({ ...actor, state: "online", deliveryMode: "push" }).catch(() => {});
    return c.json({ ok: true, seq: posted.event?.seq ?? null });
  });
}
