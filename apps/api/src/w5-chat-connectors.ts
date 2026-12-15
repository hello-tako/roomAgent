import { isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { randomHex } from "./gateway-auth";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import {
  fetchWithTimeout,
  hmacSha256Hex,
  protectSigningSecret,
  resolveAndAssertSafeWebhookUrl,
  revealSigningSecret,
  timingSafeEqualHex,
  WebhookKeyMissingError,
} from "./webhooks-route";

export type AppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
  };
};

type Ctx = Context<AppEnv>;

export const W5_CHAT_CHANNELS = ["slack", "discord", "telegram", "line", "teams", "email"] as const;

export type W5ChatChannel = (typeof W5_CHAT_CHANNELS)[number];

export const W5_WAKE_POLICIES = ["none", "allowlist", "room_managers", "all_mentions"] as const;

export type W5WakePolicy = (typeof W5_WAKE_POLICIES)[number];

export interface W5ChatConnectorOptions {
  fetcher?: typeof fetch;
  dnsFetcher?: typeof fetch;
}

interface ChatConnectorRow {
  id: string;
  org_id: string;
  room_id: string;
  employee_id: string;
  channel: W5ChatChannel;
  external_target_id: string;
  secret_enc: string;
  secret_hint: string;
  wake_policy: W5WakePolicy;
  sender_allowlist_json: string;
  status: "active" | "paused";
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface ChatConnectorEventRow {
  id: string;
  org_id: string;
  connector_id: string;
  direction: "inbound" | "outbound";
  external_event_id: string;
  sender_id: string;
  woke_agent: number;
  room_seq: number | null;
  status: "delivered" | "ignored" | "rejected" | "failed";
  error_code: string | null;
  created_at: string;
}

const CHANNEL_SET = new Set<string>(W5_CHAT_CHANNELS);
const MAX_INBOUND_BYTES = 65_536;
const OUTBOUND_TIMEOUT_MS = 5_000;
const REPLAY_WINDOW_SECONDS = 300;

const upsertConnectorSchema = z.object({
  channel: z.enum(W5_CHAT_CHANNELS),
  external_target_id: z.string().trim().min(1).max(256),
  employee_id: z.string().trim().min(1),
  secret: z.string().trim().min(8).max(4096).optional(),
  signing_secret: z.string().trim().min(8).max(4096).optional(),
  wake_policy: z.enum(W5_WAKE_POLICIES).optional().default("allowlist"),
  sender_allowlist: z.array(z.string().trim().min(1).max(256)).max(100).optional().default([]),
  status: z.enum(["active", "paused"]).optional().default("active"),
});

const sendOutboundSchema = z.object({
  text: z.string().trim().min(1).max(4000),
  external_event_id: z.string().trim().min(1).max(256).optional(),
  outbound_url: z.string().trim().min(1).max(2048).optional(),
  thread_id: z.string().trim().min(1).max(256).optional(),
  subject: z.string().trim().min(1).max(256).optional(),
});

function jsonError(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 413 | 502 | 503,
  code: string,
  message: string,
) {
  return c.json(
    {
      error: {
        code,
        message,
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}

function getEncryptionKey(env: Env): string {
  const raw = (env as Env & { WEBHOOK_ENCRYPTION_KEY?: string }).WEBHOOK_ENCRYPTION_KEY;
  return typeof raw === "string" ? raw.trim() : "";
}

async function encryptSecretStrict(env: Env, plaintext: string): Promise<string> {
  if (getEncryptionKey(env).length < 16) {
    throw new WebhookKeyMissingError();
  }
  const encrypted = await protectSigningSecret(env, plaintext);
  if (!encrypted.startsWith("enc:v1:")) {
    throw new WebhookKeyMissingError();
  }
  return encrypted;
}

async function decryptSecretStrict(env: Env, stored: string): Promise<string> {
  if (getEncryptionKey(env).length < 16) {
    throw new WebhookKeyMissingError();
  }
  return revealSigningSecret(env, stored);
}

function maskSecretHint(secret: string): string {
  const trimmed = secret.trim();
  return trimmed.length >= 8 ? `****${trimmed.slice(-4)}` : "****";
}

function normalizeSenderId(raw: string): string {
  const trimmed = raw.trim();
  const angleMatch = /<([^<>@\s]+@[^<>@\s]+)>/.exec(trimmed);
  if (angleMatch?.[1]) {
    return angleMatch[1].trim().toLowerCase();
  }
  return trimmed.toLowerCase();
}

function parseAllowlist(rawJson: string): string[] {
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return [
      ...new Set(
        parsed
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => normalizeSenderId(item)),
      ),
    ];
  } catch {
    return [];
  }
}

function safeOrigin(reqUrl: string): string {
  try {
    return new URL(reqUrl).origin;
  } catch {
    return "";
  }
}

function serializeConnector(row: ChatConnectorRow, reqUrl: string) {
  const origin = safeOrigin(reqUrl);
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    employee_id: row.employee_id,
    channel: row.channel,
    external_target_id: row.external_target_id,
    secret_hint: row.secret_hint,
    wake_policy: row.wake_policy,
    sender_allowlist: parseAllowlist(row.sender_allowlist_json),
    status: row.status,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    inbound_url: `${origin}/v1/connectors/chat/${row.channel}/${row.id}/inbound`,
  };
}

function isFreshUnixSeconds(
  raw: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!/^\d{1,12}$/.test(trimmed)) return false;
  const ts = Number(trimmed);
  return Number.isSafeInteger(ts) && Math.abs(nowSec - ts) <= REPLAY_WINDOW_SECONDS;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function hmacSha256Base64(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  const bytes = new Uint8Array(sig);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// Constant-time string comparison using fixed-width HMAC digests so secret length never leaks.
async function constantTimeEqualUtf8(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    hmacSha256Hex("kumiro-ct-compare", a),
    hmacSha256Hex("kumiro-ct-compare", b),
  ]);
  return timingSafeEqualHex(da, db);
}

async function verifyDiscordSignature(
  secret: string,
  timestamp: string | undefined,
  signatureHex: string | undefined,
  rawBody: string,
): Promise<boolean> {
  if (!timestamp || !signatureHex) return false;
  if (!isFreshUnixSeconds(timestamp)) return false;
  const sig = signatureHex.trim().toLowerCase();
  const payload = `${timestamp.trim()}${rawBody}`;

  // Ed25519 mode when secret is a 32-byte (64-hex) public key: NEVER fall back to HMAC-SHA256.
  if (/^[0-9a-f]{64}$/i.test(secret.trim())) {
    if (!/^[0-9a-f]{128}$/.test(sig)) return false;
    try {
      const pubBytes = hexToBytes(secret.trim());
      const sigBytes = hexToBytes(sig);
      if (!pubBytes || !sigBytes) return false;
      const key = await crypto.subtle.importKey(
        "raw",
        pubBytes as BufferSource,
        { name: "Ed25519" },
        false,
        ["verify"],
      );
      return await crypto.subtle.verify(
        "Ed25519",
        key,
        sigBytes as BufferSource,
        new TextEncoder().encode(payload) as BufferSource,
      );
    } catch {
      return false;
    }
  }

  // Shared-secret HMAC-SHA256 mode: 64-hex digest (or sha256=<hex>).
  const normalizedSig = sig.startsWith("sha256=") ? sig.slice(7) : sig;
  if (!/^[0-9a-f]{64}$/.test(normalizedSig)) return false;
  const expected = await hmacSha256Hex(secret, payload);
  return timingSafeEqualHex(expected, normalizedSig);
}

async function verifyTimestampedSha256Signature(
  secret: string,
  timestamp: string | undefined,
  sigHeader: string | undefined,
  rawBody: string,
  requireTimestamp: boolean,
): Promise<boolean> {
  const sig = (sigHeader ?? "").trim().toLowerCase();
  if (!sig.startsWith("sha256=")) return false;
  const digest = sig.slice(7);
  if (!/^[0-9a-f]{64}$/.test(digest)) return false;

  const ts = timestamp?.trim();
  if (requireTimestamp || ts) {
    if (!isFreshUnixSeconds(ts)) return false;
    const expectedColon = await hmacSha256Hex(secret, `${ts}:${rawBody}`);
    if (timingSafeEqualHex(expectedColon, digest)) return true;
    const expectedDot = await hmacSha256Hex(secret, `${ts}.${rawBody}`);
    return timingSafeEqualHex(expectedDot, digest);
  }

  const expectedRaw = await hmacSha256Hex(secret, rawBody);
  return timingSafeEqualHex(expectedRaw, digest);
}

async function verifyInboundChannelSignature(
  channel: W5ChatChannel,
  secret: string,
  c: Ctx,
  rawBody: string,
): Promise<boolean> {
  if (channel === "slack") {
    const ts = c.req.header("x-slack-request-timestamp")?.trim() ?? "";
    const sig = (c.req.header("x-slack-signature") ?? "").trim().toLowerCase();
    if (!isFreshUnixSeconds(ts) || !sig.startsWith("v0=")) return false;
    const expected = `v0=${await hmacSha256Hex(secret, `v0:${ts}:${rawBody}`)}`;
    return timingSafeEqualHex(expected, sig);
  }

  if (channel === "discord") {
    return verifyDiscordSignature(
      secret,
      c.req.header("x-signature-timestamp"),
      c.req.header("x-signature-ed25519"),
      rawBody,
    );
  }

  if (channel === "telegram") {
    const token = (c.req.header("x-telegram-bot-api-secret-token") ?? "").trim();
    if (!token) return false;
    return constantTimeEqualUtf8(token, secret);
  }

  if (channel === "line") {
    const sig = (c.req.header("x-line-signature") ?? "").trim();
    if (!sig) return false;
    const expectedB64 = await hmacSha256Base64(secret, rawBody);
    return timingSafeEqualHex(sig, expectedB64);
  }

  if (channel === "teams") {
    const ts =
      c.req.header("x-teams-timestamp")?.trim() ?? c.req.header("x-kumiro-timestamp")?.trim();
    return verifyTimestampedSha256Signature(
      secret,
      ts,
      c.req.header("x-teams-signature"),
      rawBody,
      false,
    );
  }

  // Email inbound relay
  return verifyTimestampedSha256Signature(
    secret,
    c.req.header("x-kumiro-timestamp"),
    c.req.header("x-kumiro-email-signature"),
    rawBody,
    true,
  );
}

interface ParsedInboundChatEvent {
  kind: "challenge" | "ignore" | "message";
  challengeResponse?: Record<string, unknown>;
  externalEventId: string;
  senderId: string;
  senderAliases: string[];
  text: string;
  mentionsAgent: boolean | undefined;
  displayLabel: string;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asNonEmptyStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
}

function parseInboundChannelPayload(
  channel: W5ChatChannel,
  payload: Record<string, unknown>,
): ParsedInboundChatEvent {
  const skip = (): ParsedInboundChatEvent => ({
    kind: "ignore",
    externalEventId: "",
    senderId: "",
    senderAliases: [],
    text: "",
    mentionsAgent: undefined,
    displayLabel: "",
  });

  const explicitMentions =
    typeof payload.mentions_agent === "boolean" ? payload.mentions_agent : undefined;

  if (channel === "slack") {
    if (payload.type === "url_verification" && typeof payload.challenge === "string") {
      return {
        kind: "challenge",
        challengeResponse: { challenge: payload.challenge },
        externalEventId: "",
        senderId: "",
        senderAliases: [],
        text: "",
        mentionsAgent: undefined,
        displayLabel: "",
      };
    }
    const ev = asRecord(payload.event);
    if (ev) {
      if (ev.bot_id || ev.subtype === "bot_message") return skip();
      if (ev.type !== "message" && ev.type !== "app_mention") return skip();
      const externalEventId = asNonEmptyStr(payload.event_id) || asNonEmptyStr(ev.ts);
      const senderId = asNonEmptyStr(ev.user);
      const text = asNonEmptyStr(ev.text);
      if (!externalEventId || !senderId || !text) return skip();
      const mentionsAgent =
        explicitMentions !== undefined
          ? explicitMentions
          : ev.type === "app_mention"
            ? true
            : ev.type === "message"
              ? /(?:^|\s)@[a-z0-9_-]+/i.test(text) || /<@[A-Z0-9]+>/.test(text)
              : false;
      return {
        kind: "message",
        externalEventId,
        senderId,
        senderAliases: [senderId],
        text,
        mentionsAgent,
        displayLabel: `[slack/${senderId}]: ${text}`,
      };
    }
  }

  if (channel === "discord") {
    if (payload.type === 1) {
      return {
        kind: "challenge",
        challengeResponse: { type: 1 },
        externalEventId: "",
        senderId: "",
        senderAliases: [],
        text: "",
        mentionsAgent: undefined,
        displayLabel: "",
      };
    }
    const author = asRecord(payload.author);
    if (author?.bot === true) return skip();
    const memberUser = asRecord(asRecord(payload.member)?.user);
    const directUser = asRecord(payload.user);
    const dataObj = asRecord(payload.data);
    const options = Array.isArray(dataObj?.options) ? dataObj.options : [];
    const firstOpt = asRecord(options[0]);
    const externalEventId = asNonEmptyStr(payload.id) || asNonEmptyStr(payload.external_event_id);
    const senderId =
      asNonEmptyStr(author?.id) ||
      asNonEmptyStr(memberUser?.id) ||
      asNonEmptyStr(directUser?.id) ||
      asNonEmptyStr(payload.sender_id);
    // Match allowlist only against immutable platform user IDs (never editable usernames).
    const aliases = [
      asNonEmptyStr(author?.id),
      asNonEmptyStr(memberUser?.id),
      asNonEmptyStr(directUser?.id),
      asNonEmptyStr(payload.sender_id),
    ].filter(Boolean);
    const text =
      asNonEmptyStr(payload.content) ||
      asNonEmptyStr(firstOpt?.value) ||
      asNonEmptyStr(payload.text);
    if (!externalEventId || !senderId || !text) return skip();
    return {
      kind: "message",
      externalEventId,
      senderId,
      senderAliases: aliases,
      text,
      mentionsAgent: explicitMentions,
      displayLabel: `[discord/${senderId}]: ${text}`,
    };
  }

  if (channel === "telegram") {
    if (payload.edited_message !== undefined && payload.message === undefined) return skip();
    const msg = asRecord(payload.message);
    if (msg) {
      const from = asRecord(msg.from);
      if (from?.is_bot === true) return skip();
      const externalEventId = asNonEmptyStr(msg.message_id) || asNonEmptyStr(payload.update_id);
      const senderId = asNonEmptyStr(from?.username) || asNonEmptyStr(from?.id);
      const aliases = [asNonEmptyStr(from?.id), asNonEmptyStr(from?.username)].filter(Boolean);
      const text = asNonEmptyStr(msg.text) || asNonEmptyStr(msg.caption);
      if (!externalEventId || !senderId || !text) return skip();
      return {
        kind: "message",
        externalEventId,
        senderId,
        senderAliases: aliases,
        text,
        mentionsAgent: explicitMentions,
        displayLabel: `[telegram/${senderId}]: ${text}`,
      };
    }
  }

  if (channel === "line") {
    const events = Array.isArray(payload.events) ? payload.events : [];
    const first = asRecord(events[0]);
    if (first) {
      if (first.type !== "message") return skip();
      const source = asRecord(first.source);
      const msg = asRecord(first.message);
      const externalEventId =
        asNonEmptyStr(first.webhookEventId) ||
        asNonEmptyStr(msg?.id) ||
        asNonEmptyStr(payload.external_event_id);
      const senderId = asNonEmptyStr(source?.userId) || asNonEmptyStr(payload.sender_id);
      const text = asNonEmptyStr(msg?.text) || asNonEmptyStr(payload.text);
      if (!externalEventId || !senderId || !text) return skip();
      return {
        kind: "message",
        externalEventId,
        senderId,
        senderAliases: [senderId],
        text,
        mentionsAgent: explicitMentions,
        displayLabel: `[line/${senderId}]: ${text}`,
      };
    }
  }

  if (channel === "teams") {
    const from = asRecord(payload.from);
    const externalEventId = asNonEmptyStr(payload.id) || asNonEmptyStr(payload.external_event_id);
    const senderId = asNonEmptyStr(from?.id) || asNonEmptyStr(payload.sender_id);
    const aliases = [asNonEmptyStr(from?.id), asNonEmptyStr(payload.sender_id)].filter(Boolean);
    const text = asNonEmptyStr(payload.text);
    if (!externalEventId || !senderId || !text) return skip();
    return {
      kind: "message",
      externalEventId,
      senderId,
      senderAliases: aliases,
      text,
      mentionsAgent: explicitMentions,
      displayLabel: `[teams/${senderId}]: ${text}`,
    };
  }

  if (channel === "email") {
    const from = asNonEmptyStr(payload.from);
    const subject = asNonEmptyStr(payload.subject) || "(no subject)";
    const messageId = asNonEmptyStr(payload.message_id) || asNonEmptyStr(payload.external_event_id);
    const textBody = asNonEmptyStr(payload.text_body) || asNonEmptyStr(payload.text);
    const inReplyTo = asNonEmptyStr(payload.in_reply_to);
    if (!from || !messageId || !textBody) return skip();
    const normalizedEmail = normalizeSenderId(from);
    const replyNote = inReplyTo ? ` (in_reply_to: ${inReplyTo})` : "";
    return {
      kind: "message",
      externalEventId: messageId,
      senderId: normalizedEmail,
      senderAliases: [normalizedEmail, from],
      text: textBody,
      mentionsAgent: explicitMentions,
      displayLabel: `[email/${normalizedEmail}] Subject: ${subject}${replyNote}\n${textBody}`,
    };
  }

  // Generic normalized fallback if top-level fields were provided
  const externalEventId = asNonEmptyStr(payload.external_event_id) || asNonEmptyStr(payload.id);
  const senderId = asNonEmptyStr(payload.sender_id);
  const text = asNonEmptyStr(payload.text);
  if (!externalEventId || !senderId || !text) return skip();
  return {
    kind: "message",
    externalEventId,
    senderId,
    senderAliases: [senderId],
    text,
    mentionsAgent: explicitMentions,
    displayLabel: `[${channel}/${senderId}]: ${text}`,
  };
}

export interface WakePolicyEvaluationInput {
  wakePolicy: W5WakePolicy;
  senderId: string;
  senderAliases?: string[];
  senderAllowlist: string[];
  mentionsAgent?: boolean;
  isOrgManager?: boolean;
}

export interface WakePolicyEvaluationResult {
  wokeAgent: boolean;
  reason: string;
}

/** Evaluates whether an inbound chat message may wake the target room agent. */
export function evaluateWakePolicy(input: WakePolicyEvaluationInput): WakePolicyEvaluationResult {
  const normalizedAllowlist = new Set(input.senderAllowlist.map((s) => normalizeSenderId(s)));
  const candidateIds = [input.senderId, ...(input.senderAliases ?? [])]
    .map((s) => normalizeSenderId(s))
    .filter(Boolean);
  const inAllowlist = candidateIds.some((id) => normalizedAllowlist.has(id));
  const mentioned = input.mentionsAgent !== false;

  if (input.wakePolicy === "none") {
    return { wokeAgent: false, reason: "WAKE_POLICY_NONE" };
  }
  if (input.wakePolicy === "allowlist") {
    if (inAllowlist && mentioned) {
      return { wokeAgent: true, reason: "ALLOWLIST_MATCH" };
    }
    return {
      wokeAgent: false,
      reason: inAllowlist ? "MENTION_REQUIRED" : "SENDER_NOT_IN_ALLOWLIST",
    };
  }
  if (input.wakePolicy === "room_managers") {
    if (input.isOrgManager || inAllowlist) {
      return { wokeAgent: true, reason: "MANAGER_OR_ALLOWLIST_MATCH" };
    }
    return { wokeAgent: false, reason: "SENDER_NOT_ROOM_MANAGER" };
  }
  // all_mentions
  if (mentioned) {
    return { wokeAgent: true, reason: "MENTION_ALLOWED" };
  }
  return { wokeAgent: false, reason: "MENTION_REQUIRED" };
}

async function isSenderOrgManager(
  db: D1Database,
  orgId: string,
  senderCandidates: string[],
): Promise<boolean> {
  const normalized = [
    ...new Set(senderCandidates.map((s) => normalizeSenderId(s)).filter(Boolean)),
  ];
  if (normalized.length === 0) return false;

  for (const candidate of normalized) {
    if (isId(candidate, "usr")) {
      const row = await db
        .prepare(
          `SELECT 1 AS ok FROM organizations o
           LEFT JOIN organization_human_memberships m
             ON m.org_id = o.id AND m.user_id = ? AND m.status = 'active' AND m.role IN ('owner', 'admin')
           WHERE o.id = ? AND o.status = 'active'
             AND (o.created_by_user_id = ? OR m.user_id IS NOT NULL)
           LIMIT 1`,
        )
        .bind(candidate, orgId, candidate)
        .first<{ ok: number }>();
      if (row?.ok) return true;
    } else if (candidate.includes("@")) {
      const row = await db
        .prepare(
          `SELECT 1 AS ok
           FROM organizations o
           LEFT JOIN human_identities hi ON hi.email = ? AND hi.status = 'active'
           LEFT JOIN email_verified_identities evi ON evi.email = ?
           LEFT JOIN organization_human_memberships m
             ON m.org_id = o.id AND m.status = 'active' AND m.role IN ('owner', 'admin')
             AND (m.user_id = hi.user_id OR m.user_id = evi.user_id)
           WHERE o.id = ? AND o.status = 'active'
             AND (o.created_by_user_id = hi.user_id OR o.created_by_user_id = evi.user_id OR m.user_id IS NOT NULL)
           LIMIT 1`,
        )
        .bind(candidate, candidate, orgId)
        .first<{ ok: number }>();
      if (row?.ok) return true;
    }
  }
  return false;
}

async function requireHumanRoomManager(c: Ctx) {
  const actor = await w2RoomAccess(c, "room.read");
  if (actor instanceof Response) return actor;
  if (actor.actorType !== "human") {
    return jsonError(c, 403, "FORBIDDEN", "Only human managers can configure chat connectors.");
  }
  const permission = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).authorize({
    orgId: actor.orgId,
    actorType: "human",
    actorId: actor.actorId,
    action: "organization.policy.manage",
    resourceType: "organization",
    resourceId: actor.orgId,
  });
  if (permission.decision !== "ALLOW" && actor.role !== "owner") {
    return jsonError(c, 403, "FORBIDDEN", "Manager permission is required.");
  }
  return actor;
}

function buildDefaultOutboundTarget(
  channel: W5ChatChannel,
  externalTargetId: string,
  secret: string,
  text: string,
  subject?: string,
  threadId?: string,
): { url: string | null; headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (channel === "slack") {
    return {
      url: "https://slack.com/api/chat.postMessage",
      headers: { ...headers, authorization: `Bearer ${secret}` },
      body: JSON.stringify({
        channel: externalTargetId,
        text,
        ...(threadId ? { thread_ts: threadId } : {}),
      }),
    };
  }
  if (channel === "discord") {
    return {
      url: `https://discord.com/api/v10/channels/${encodeURIComponent(externalTargetId)}/messages`,
      headers: { ...headers, authorization: `Bot ${secret}` },
      body: JSON.stringify({ content: text }),
    };
  }
  if (channel === "telegram") {
    return {
      url: `https://api.telegram.org/bot${encodeURIComponent(secret)}/sendMessage`,
      headers,
      body: JSON.stringify({ chat_id: externalTargetId, text }),
    };
  }
  if (channel === "line") {
    return {
      url: "https://api.line.me/v2/bot/message/push",
      headers: { ...headers, authorization: `Bearer ${secret}` },
      body: JSON.stringify({ to: externalTargetId, messages: [{ type: "text", text }] }),
    };
  }
  if (channel === "teams") {
    const url = /^https?:\/\//i.test(externalTargetId) ? externalTargetId : null;
    return {
      url,
      headers,
      body: JSON.stringify({ text, target: externalTargetId }),
    };
  }
  // email
  return {
    url: null,
    headers,
    body: JSON.stringify({
      to: externalTargetId,
      subject: subject ?? "Message from Kumiro Room",
      text_body: text,
      ...(threadId ? { in_reply_to: threadId } : {}),
    }),
  };
}

/** Registers Wave W5-1 two-way chat connector routes. */
export function registerW5ChatConnectorRoutes(
  app: Hono<AppEnv>,
  options: W5ChatConnectorOptions = {},
): void {
  const flag = requireUltraFlag("W5_CHAT_CONNECTORS_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/chat-connectors", flag);
  app.use("/orgs/:orgId/rooms/:roomId/chat-connectors/*", flag);
  app.use("/v1/connectors/chat/*", flag);

  const getFetcher = (): typeof fetch =>
    options.fetcher ?? ((input, init) => globalThis.fetch(input, init));
  const getDnsFetcher = (): typeof fetch =>
    options.dnsFetcher ?? ((input, init) => globalThis.fetch(input, init));

  app.get("/orgs/:orgId/rooms/:roomId/chat-connectors", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const rows = await c.env.DB.prepare(
      `SELECT id, org_id, room_id, employee_id, channel, external_target_id, secret_enc,
              secret_hint, wake_policy, sender_allowlist_json, status, created_by, created_at, updated_at
       FROM w5_chat_connectors
       WHERE org_id = ? AND room_id = ?
       ORDER BY created_at DESC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<ChatConnectorRow>();

    return c.json({
      connectors: (rows.results ?? []).map((r) => serializeConnector(r, c.req.url)),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/chat-connectors", async (c) => {
    const actor = await requireHumanRoomManager(c);
    if (actor instanceof Response) return actor;

    const rawBody = await readJsonObj(c);
    if (!rawBody) {
      return jsonError(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    }
    const parsed = upsertConnectorSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonError(
        c,
        400,
        "INVALID_INPUT",
        parsed.error.issues[0]?.message ?? "Invalid chat connector payload.",
      );
    }

    const input = parsed.data;
    const rawSecret = input.secret ?? input.signing_secret ?? "";
    if (rawSecret.length < 8) {
      return jsonError(
        c,
        400,
        "INVALID_INPUT",
        "secret (or signing_secret) of at least 8 characters is required.",
      );
    }
    if (!isId(input.employee_id, "emp")) {
      return jsonError(c, 400, "INVALID_INPUT", "Valid employee_id is required.");
    }

    const memberRow = await c.env.DB.prepare(
      `SELECT 1 AS ok
       FROM employees e
       JOIN room_memberships m ON m.org_id = e.org_id AND m.employee_id = e.id
       WHERE e.org_id = ? AND e.id = ? AND e.status = 'active'
         AND m.room_id = ? AND m.status = 'active'
       LIMIT 1`,
    )
      .bind(actor.orgId, input.employee_id, actor.roomId)
      .first<{ ok: number }>();

    if (!memberRow) {
      return jsonError(
        c,
        404,
        "NOT_FOUND",
        "Target employee is not an active member of this room.",
      );
    }

    if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
      const w7Eval = await evaluateW7ResourceCreation(c.env, actor.orgId, "integrations");
      if (!w7Eval.allow) {
        const status = w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402;
        return c.json(
          {
            ...w7Eval,
            error: {
              code: w7Eval.code,
              message:
                w7Eval.code === "ORG_ABUSE_LOCKED"
                  ? "Organization billing is locked for abuse."
                  : "Plan limit reached for integrations. Upgrade required.",
              request_id: c.get("requestId"),
            },
          },
          status,
        );
      }
    }

    let secretEnc: string;
    try {
      secretEnc = await encryptSecretStrict(c.env, rawSecret);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        return jsonError(
          c,
          503,
          "WEBHOOK_ENCRYPTION_UNCONFIGURED",
          "WEBHOOK_ENCRYPTION_KEY (>=16 chars) is required to store connector secrets.",
        );
      }
      throw err;
    }

    const normalizedAllowlist = [
      ...new Set(input.sender_allowlist.map((s) => normalizeSenderId(s)).filter(Boolean)),
    ];
    const hint = maskSecretHint(rawSecret);
    const id = `w5c_${randomHex(16)}`;
    const now = new Date().toISOString();

    const existingBinding = await c.env.DB.prepare(
      `SELECT id, room_id FROM w5_chat_connectors
       WHERE org_id = ? AND channel = ? AND external_target_id = ? AND employee_id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, input.channel, input.external_target_id, input.employee_id)
      .first<{ id: string; room_id: string }>();
    if (existingBinding && existingBinding.room_id !== actor.roomId) {
      return jsonError(
        c,
        409,
        "CONNECTOR_BOUND_TO_OTHER_ROOM",
        "This channel target and agent binding already belongs to another room.",
      );
    }

    const row = await c.env.DB.prepare(
      `INSERT INTO w5_chat_connectors (
         id, org_id, room_id, employee_id, channel, external_target_id,
         secret_enc, secret_hint, wake_policy, sender_allowlist_json,
         status, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id, channel, external_target_id, employee_id) DO UPDATE SET
         secret_enc = excluded.secret_enc,
         secret_hint = excluded.secret_hint,
         wake_policy = excluded.wake_policy,
         sender_allowlist_json = excluded.sender_allowlist_json,
         status = excluded.status,
         updated_at = excluded.updated_at
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        actor.roomId,
        input.employee_id,
        input.channel,
        input.external_target_id,
        secretEnc,
        hint,
        input.wake_policy,
        JSON.stringify(normalizedAllowlist),
        input.status,
        actor.actorId,
        now,
        now,
      )
      .first<ChatConnectorRow>();

    const connector = row!;
    await recordRoomActivity(
      c.env.DB,
      actor,
      "w5.chat_connector.upserted",
      `${connector.channel}:${connector.id}`,
    );
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "role.change",
      action: "w5.chat_connector.upserted",
      targetType: "w5_chat_connector",
      targetId: connector.id,
      metadata: {
        room_id: actor.roomId,
        channel: connector.channel,
        employee_id: connector.employee_id,
        wake_policy: connector.wake_policy,
      },
    });

    c.header("cache-control", "no-store");
    return c.json({ connector: serializeConnector(connector, c.req.url) }, 201);
  });

  app.delete("/orgs/:orgId/rooms/:roomId/chat-connectors/:connectorId", async (c) => {
    const actor = await requireHumanRoomManager(c);
    if (actor instanceof Response) return actor;

    const connectorId = c.req.param("connectorId");
    const deleted = await c.env.DB.prepare(
      `DELETE FROM w5_chat_connectors WHERE org_id = ? AND room_id = ? AND id = ? RETURNING id`,
    )
      .bind(actor.orgId, actor.roomId, connectorId)
      .first<{ id: string }>();

    if (!deleted) {
      return jsonError(c, 404, "NOT_FOUND", "Chat connector was not found.");
    }

    await recordRoomActivity(c.env.DB, actor, "w5.chat_connector.deleted", connectorId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "role.change",
      action: "w5.chat_connector.deleted",
      targetType: "w5_chat_connector",
      targetId: connectorId,
      metadata: { room_id: actor.roomId },
    });

    return c.json({ ok: true, deleted: true, id: connectorId });
  });

  app.get("/orgs/:orgId/rooms/:roomId/chat-connectors/:connectorId/events", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const connectorId = c.req.param("connectorId");
    const connector = await c.env.DB.prepare(
      `SELECT id FROM w5_chat_connectors WHERE org_id = ? AND room_id = ? AND id = ? LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, connectorId)
      .first<{ id: string }>();

    if (!connector) {
      return jsonError(c, 404, "NOT_FOUND", "Chat connector was not found.");
    }

    const rawLimit = Number(c.req.query("limit") ?? 50);
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 200 ? rawLimit : 50;

    const rows = await c.env.DB.prepare(
      `SELECT id, org_id, connector_id, direction, external_event_id, sender_id,
              woke_agent, room_seq, status, error_code, created_at
       FROM w5_chat_connector_events
       WHERE org_id = ? AND connector_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
      .bind(actor.orgId, connectorId, limit)
      .all<ChatConnectorEventRow>();

    return c.json({
      connector_id: connectorId,
      events: (rows.results ?? []).map((e) => ({
        ...e,
        woke_agent: Boolean(e.woke_agent),
      })),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/chat-connectors/:connectorId/send", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const connectorId = c.req.param("connectorId");
    const connector = await c.env.DB.prepare(
      `SELECT * FROM w5_chat_connectors WHERE org_id = ? AND room_id = ? AND id = ? LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, connectorId)
      .first<ChatConnectorRow>();

    if (!connector) {
      return jsonError(c, 404, "NOT_FOUND", "Chat connector was not found.");
    }
    if (connector.status !== "active") {
      return jsonError(c, 409, "CONNECTOR_PAUSED", "Chat connector is paused.");
    }

    const rawBody = await readJsonObj(c);
    if (!rawBody) {
      return jsonError(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    }
    const parsed = sendOutboundSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonError(
        c,
        400,
        "INVALID_INPUT",
        parsed.error.issues[0]?.message ?? "Invalid outbound payload.",
      );
    }

    let plainSecret: string;
    try {
      plainSecret = await decryptSecretStrict(c.env, connector.secret_enc);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        return jsonError(
          c,
          503,
          "WEBHOOK_ENCRYPTION_UNCONFIGURED",
          "WEBHOOK_ENCRYPTION_KEY is not configured.",
        );
      }
      return jsonError(c, 503, "WEBHOOK_SECRET_UNAVAILABLE", "Secret decryption failed.");
    }

    if (parsed.data.outbound_url && actor.actorType !== "human") {
      return jsonError(
        c,
        403,
        "FORBIDDEN",
        "Only human room members can supply a custom outbound_url override.",
      );
    }

    const reqPlan = buildDefaultOutboundTarget(
      connector.channel,
      connector.external_target_id,
      plainSecret,
      parsed.data.text,
      parsed.data.subject,
      parsed.data.thread_id,
    );

    const hasCustomOutbound =
      typeof parsed.data.outbound_url === "string" &&
      parsed.data.outbound_url.trim().length > 0 &&
      parsed.data.outbound_url !== reqPlan.url;
    const targetUrl = parsed.data.outbound_url ?? reqPlan.url;
    if (!targetUrl) {
      return jsonError(
        c,
        400,
        "INVALID_URL",
        `outbound_url is required for outbound delivery on channel '${connector.channel}'.`,
      );
    }

    const urlCheck = await resolveAndAssertSafeWebhookUrl(targetUrl, getDnsFetcher());
    if (!urlCheck.ok) {
      return jsonError(
        c,
        400,
        urlCheck.reason,
        "Outbound target URL was rejected by SSRF security policy.",
      );
    }

    // Never forward provider Authorization tokens to a custom outbound_url override.
    const outboundHeaders: Record<string, string> = hasCustomOutbound
      ? { "content-type": "application/json" }
      : { ...reqPlan.headers };

    const externalEventId = parsed.data.external_event_id ?? `out_${randomHex(12)}`;
    const now = new Date().toISOString();
    const tsSec = Math.floor(Date.now() / 1000);
    const sigHex = await hmacSha256Hex(plainSecret, `${tsSec}:${reqPlan.body}`);

    let httpStatus: number | null = null;
    let delivered = false;
    let errorCode: string | null = null;

    try {
      const res = await fetchWithTimeout(
        getFetcher(),
        urlCheck.url.toString(),
        {
          method: "POST",
          redirect: "manual",
          headers: {
            ...outboundHeaders,
            "x-kumiro-timestamp": String(tsSec),
            "x-kumiro-signature": `sha256=${sigHex}`,
          },
          body: reqPlan.body,
        },
        OUTBOUND_TIMEOUT_MS,
      );
      httpStatus = res.status;
      if (res.ok) {
        delivered = true;
      } else {
        errorCode = `HTTP_${res.status}`;
      }
    } catch (err) {
      errorCode = err instanceof Error ? err.message.slice(0, 64) : "NETWORK_ERROR";
    }

    const eventId = `w5ce_${randomHex(16)}`;
    await c.env.DB.prepare(
      `INSERT INTO w5_chat_connector_events (
         id, org_id, connector_id, direction, external_event_id, sender_id,
         woke_agent, room_seq, status, error_code, created_at
       ) VALUES (?, ?, ?, 'outbound', ?, ?, 0, NULL, ?, ?, ?)
       ON CONFLICT(connector_id, direction, external_event_id) DO UPDATE SET
         status = excluded.status,
         error_code = excluded.error_code`,
    )
      .bind(
        eventId,
        actor.orgId,
        connector.id,
        externalEventId,
        actor.actorId,
        delivered ? "delivered" : "failed",
        errorCode,
        now,
      )
      .run();

    await recordRoomActivity(
      c.env.DB,
      actor,
      delivered ? "w5.chat.outbound.delivered" : "w5.chat.outbound.failed",
      `${connector.channel}:${externalEventId}`,
    );

    if (!delivered) {
      return c.json(
        {
          ok: false,
          event_id: eventId,
          external_event_id: externalEventId,
          direction: "outbound",
          status: "failed",
          http_status: httpStatus,
          error: {
            code: errorCode ?? "DELIVERY_FAILED",
            message: "Outbound chat delivery failed.",
            request_id: c.get("requestId"),
          },
        },
        502,
      );
    }

    return c.json({
      ok: true,
      event_id: eventId,
      connector_id: connector.id,
      channel: connector.channel,
      direction: "outbound",
      external_event_id: externalEventId,
      status: "delivered",
      http_status: httpStatus,
    });
  });

  app.post("/v1/connectors/chat/:channel/:connectorId/inbound", async (c) => {
    const channelParam = c.req.param("channel");
    const connectorId = c.req.param("connectorId");
    if (!CHANNEL_SET.has(channelParam)) {
      return jsonError(c, 404, "NOT_FOUND", "Chat connector was not found.");
    }
    const channel = channelParam as W5ChatChannel;

    const connector = await c.env.DB.prepare(
      `SELECT * FROM w5_chat_connectors WHERE id = ? AND channel = ? LIMIT 1`,
    )
      .bind(connectorId, channel)
      .first<ChatConnectorRow>();

    if (!connector) {
      return jsonError(c, 404, "NOT_FOUND", "Chat connector was not found.");
    }
    if (connector.status !== "active") {
      return jsonError(c, 409, "CONNECTOR_PAUSED", "Chat connector is paused.");
    }

    const rawBody = await c.req.text();
    if (rawBody.length > MAX_INBOUND_BYTES) {
      return jsonError(c, 413, "PAYLOAD_TOO_LARGE", "Inbound payload exceeds 64 KiB limit.");
    }

    let plainSecret: string;
    try {
      plainSecret = await decryptSecretStrict(c.env, connector.secret_enc);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        return jsonError(
          c,
          503,
          "WEBHOOK_ENCRYPTION_UNCONFIGURED",
          "WEBHOOK_ENCRYPTION_KEY is not configured.",
        );
      }
      return jsonError(c, 503, "WEBHOOK_SECRET_UNAVAILABLE", "Secret decryption failed.");
    }

    const sigOk = await verifyInboundChannelSignature(channel, plainSecret, c, rawBody);
    if (!sigOk) {
      return jsonError(c, 401, "SIGNATURE_INVALID", "Webhook signature verification failed.");
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return jsonError(c, 400, "INVALID_INPUT", "Invalid JSON payload.");
    }
    const payload = asRecord(parsedJson);
    if (!payload) {
      return jsonError(c, 400, "INVALID_INPUT", "Expected JSON object payload.");
    }

    const eventData = parseInboundChannelPayload(channel, payload);
    if (eventData.kind === "challenge") {
      return c.json(eventData.challengeResponse ?? { ok: true });
    }
    if (eventData.kind === "ignore") {
      return c.json({ ok: true, ignored: true, reason: "EVENT_IGNORED" });
    }

    const allowlist = parseAllowlist(connector.sender_allowlist_json);
    const isManager =
      connector.wake_policy === "room_managers"
        ? await isSenderOrgManager(c.env.DB, connector.org_id, [
            eventData.senderId,
            ...eventData.senderAliases,
          ])
        : false;

    const wakeEval = evaluateWakePolicy({
      wakePolicy: connector.wake_policy,
      senderId: eventData.senderId,
      senderAliases: eventData.senderAliases,
      senderAllowlist: allowlist,
      mentionsAgent: eventData.mentionsAgent,
      isOrgManager: isManager,
    });

    const eventRowId = `w5ce_${randomHex(16)}`;
    const now = new Date().toISOString();
    const initialStatus = wakeEval.wokeAgent
      ? "delivered"
      : connector.wake_policy === "none"
        ? "delivered"
        : "ignored";

    const claim = await c.env.DB.prepare(
      `INSERT INTO w5_chat_connector_events (
         id, org_id, connector_id, direction, external_event_id, sender_id,
         woke_agent, room_seq, status, error_code, created_at
       ) VALUES (?, ?, ?, 'inbound', ?, ?, ?, NULL, ?, NULL, ?)
       ON CONFLICT(connector_id, direction, external_event_id) DO NOTHING`,
    )
      .bind(
        eventRowId,
        connector.org_id,
        connector.id,
        eventData.externalEventId,
        eventData.senderId,
        wakeEval.wokeAgent ? 1 : 0,
        initialStatus,
        now,
      )
      .run();

    if (claim.meta.changes === 0) {
      return c.json({
        ok: true,
        duplicate: true,
        connector_id: connector.id,
        channel,
        external_event_id: eventData.externalEventId,
      });
    }

    const digest = await sha256Hex(`${connector.id}:${eventData.externalEventId}`);
    const idempotencyKey = `w5c_${digest.slice(0, 40)}`;
    const roomStub = c.env.ROOM.getByName(`room:${connector.org_id}:${connector.room_id}`);

    let roomSeq: number | null;
    try {
      const posted = await roomStub.postExternalBridgeMessage({
        orgId: connector.org_id,
        roomId: connector.room_id,
        bridgeId: connector.id,
        // RoomDO accepts any channel string at runtime; its TS union predates W5 channels (line/teams/email).
        platform: channel as unknown as "telegram" | "slack" | "discord" | "zalo",
        externalSender: eventData.senderId,
        employeeId: connector.employee_id,
        allowAgentTrigger: wakeEval.wokeAgent,
        body: eventData.displayLabel.slice(0, 1950),
        idempotencyKey,
      });
      if (posted.decision !== "ALLOW") {
        await c.env.DB.prepare(
          `UPDATE w5_chat_connector_events SET status = 'rejected', error_code = ? WHERE id = ?`,
        )
          .bind(posted.reason.slice(0, 64), eventRowId)
          .run();
        return jsonError(c, 400, posted.reason, "Failed to deliver message to room.");
      }
      roomSeq = posted.event?.seq ?? null;
    } catch {
      await c.env.DB.prepare(`DELETE FROM w5_chat_connector_events WHERE id = ?`)
        .bind(eventRowId)
        .run()
        .catch(() => {});
      return jsonError(c, 502, "ROOM_UNAVAILABLE", "Failed to deliver inbound chat message.");
    }

    if (roomSeq !== null) {
      await c.env.DB.prepare(`UPDATE w5_chat_connector_events SET room_seq = ? WHERE id = ?`)
        .bind(roomSeq, eventRowId)
        .run()
        .catch(() => {});
    }

    await c.env.DB.prepare(
      `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject) VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(
        connector.org_id,
        connector.room_id,
        `external_chat:${channel}:${eventData.senderId}`,
        wakeEval.wokeAgent ? "w5.chat.inbound.wake" : "w5.chat.inbound.logged",
        `${connector.id}:${eventData.externalEventId}`,
      )
      .run();

    return c.json({
      ok: true,
      duplicate: false,
      event_id: eventRowId,
      connector_id: connector.id,
      channel,
      direction: "inbound",
      external_event_id: eventData.externalEventId,
      sender_id: eventData.senderId,
      woke_agent: wakeEval.wokeAgent,
      wake_reason: wakeEval.reason,
      room_seq: roomSeq,
      status: initialStatus,
    });
  });
}
