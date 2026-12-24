/**
 * 2-Way Email-to-Room Bridge on `rooms.kumiro.dev` (V14-007 & V14-008 / T041-T043).
 *
 * Security invariants:
 * - Fail-closed when `EMAIL_ROUTE_HMAC_KEY` is missing (`503 EMAIL_ROUTE_UNCONFIGURED`).
 * - Double opt-in verification required before any channel becomes `active`.
 * - Inbound emails capped at <= 2 MB BEFORE MIME parsing (`postal-mime`).
 * - Strict bounce / Auto-Submitted / Precedence / loop-depth >= 3 silent drop.
 * - Constant-time HMAC route verification + exact `From` match + SPF/DKIM/DMARC check.
 * - Atomic `Message-ID` deduplication + per-channel hourly rate cap.
 * - Quote-stripping, secret redaction, `formatUntrustedRoomContent` prompt-injection isolation,
 *   and enforcement of channel/employee `moderation_mode`.
 */
import {
  formatUntrustedRoomContent,
  isId,
  redactSecrets,
  sameSecret,
  sha256Hex,
} from "@ai-company/domain";
import { isRoomReadonly } from "@ai-company/organization";
import type { Context, Hono } from "hono";
import PostalMime from "postal-mime";
import { resolveEmailTransport, type EmailBindings } from "./email-transport";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { makeG2Id, readJsonObj } from "./push-queue";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { isSpeculativeBranchRoom } from "./v10-time-travel-branching";
import { getEmployeeModerationMode, moderateEmployeeMessageIfNeeded } from "./v11-moderation";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export const DEFAULT_EMAIL_ROOMS_DOMAIN = "rooms.kumiro.dev";
export const MAX_INBOUND_EMAIL_BYTES = 2 * 1024 * 1024; // 2 MiB hard ceiling
export const MAX_EMAIL_LOOP_DEPTH = 3;
const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const ROUTE_LOCAL_RE = /^r_([a-z0-9_-]{4,24})\.([0-9a-f]{16})$/;
const EMAIL_SEND_LEASE_MS = 60_000;

export type EmailChannelDirection = "inbound" | "outbound" | "bidirectional";
export type EmailChannelModeration = "post_directly" | "approve_before_post" | "read_only";
export type EmailChannelStatus = "pending_verification" | "active" | "paused" | "revoked";

export interface EmailRoomChannelRow {
  id: string;
  org_id: string;
  room_id: string;
  employee_id: string;
  route_local_part: string;
  route_hmac: string;
  external_email: string;
  external_email_lower: string;
  direction: EmailChannelDirection;
  moderation_mode: EmailChannelModeration;
  status: EmailChannelStatus;
  verification_token_hash: string | null;
  verification_expires_at: string | null;
  verified_at: string | null;
  max_emails_per_hour: number;
  created_by_user_id: string;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

export interface EmailRoomWakeQueueJob {
  kind: "v11_email_room_wake";
  org_id: string;
  room_id: string;
  channel_id: string;
  employee_id: string;
  trigger_seq: number;
  event_id: string;
  actor_type: string;
  actor_id: string;
  body: string;
  loop_depth?: number;
  in_reply_to?: string | null;
  attempt: number;
}

export interface InboundEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize?: number;
  setReject(reason: string): void;
}

export interface InboundEmailResult {
  action:
    | "posted"
    | "queued_moderation"
    | "verified_by_reply"
    | "dropped_disabled"
    | "dropped_bounce"
    | "dropped_loop"
    | "dropped_duplicate"
    | "dropped_readonly"
    | "rejected_oversize"
    | "rejected_route"
    | "rejected_sender"
    | "rejected_auth"
    | "rejected_rate_limit"
    | "rejected_unconfigured"
    | "rejected_parse";
  seq?: number;
  pendingMessageId?: string;
  reason?: string;
}

export interface OutboundEmailWakeResult {
  outcome: "sent" | "skipped" | "suppressed" | "duplicate" | "failed" | "stale";
  retryable?: boolean;
  reason?: string;
  messageId?: string;
}

export function isEmailRoomWakeJob(value: unknown): value is EmailRoomWakeQueueJob {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.kind === "v11_email_room_wake" &&
    typeof r.org_id === "string" &&
    typeof r.room_id === "string" &&
    typeof r.channel_id === "string" &&
    typeof r.employee_id === "string" &&
    typeof r.trigger_seq === "number" &&
    typeof r.event_id === "string" &&
    typeof r.body === "string"
  );
}

type EmailRoomEnv = Env &
  EmailBindings & {
    EMAIL_ROUTE_HMAC_KEY?: string;
    EMAIL_ROOMS_DOMAIN?: string;
    API_ORIGIN?: string;
    WEB_ORIGIN?: string;
  };

function getRouteHmacKey(env: EmailRoomEnv): string | null {
  const raw = typeof env.EMAIL_ROUTE_HMAC_KEY === "string" ? env.EMAIL_ROUTE_HMAC_KEY.trim() : "";
  return raw.length >= 16 ? raw : null;
}

export function resolveEmailRoomsDomain(env: EmailRoomEnv): string {
  const raw =
    typeof env.EMAIL_ROOMS_DOMAIN === "string" ? env.EMAIL_ROOMS_DOMAIN.trim().toLowerCase() : "";
  if (raw && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(raw)) {
    return raw;
  }
  return DEFAULT_EMAIL_ROOMS_DOMAIN;
}

async function computeRouteHmacHex(
  secretKey: string,
  orgId: string,
  roomId: string,
  channelId: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secretKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`kumiro-email-route-v1:${orgId}:${roomId}:${channelId}`),
  );
  const bytes = new Uint8Array(sig);
  let hex = "";
  for (let i = 0; i < 8; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

function makeRoomShortToken(roomId: string): string {
  const cleaned = roomId.toLowerCase().replace(/[^a-z0-9]/g, "");
  return cleaned.slice(-12) || "room";
}

function normalizeEmailAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;
  const angle = /<([^<>]+)>/.exec(trimmed);
  const candidate = (angle ? angle[1]! : trimmed).trim().toLowerCase();
  if (!candidate || candidate.length > 254 || !EMAIL_RE.test(candidate)) return null;
  return candidate;
}

function splitEmailParts(address: string): { local: string; domain: string } | null {
  const normalized = normalizeEmailAddress(address);
  if (!normalized) return null;
  const at = normalized.lastIndexOf("@");
  if (at <= 0) return null;
  return {
    local: normalized.slice(0, at),
    domain: normalized.slice(at + 1),
  };
}

export async function computeConfirmCode6(
  secretKey: string,
  channelId: string,
  expiresAtIso: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secretKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`kumiro-email-confirm-v1:${channelId}:${expiresAtIso}`),
  );
  const view = new DataView(sig);
  const num = view.getUint32(0, false) % 1_000_000;
  return String(num).padStart(6, "0");
}

function sanitizeSubjectSegment(raw: string): string {
  return redactSecrets(raw.replace(/[\r\n\0]+/g, " ").trim()).slice(0, 64);
}

export type TopmostAuthResultsLookup =
  { kind: "found"; value: string } | { kind: "boundary_hit" } | { kind: "absent" };

const CLOUDFLARE_RECEIVED_HOP_RE = /\bby\s+(?:[a-z0-9-]+\.)+cloudflare\.net(?:\s|\(|;|$)/i;

/**
 * Extracts ONLY the topmost `Authentication-Results` header from a raw RFC 5322 MIME header block.
 * Allows crossing Cloudflare's own `Received: ... by *.cloudflare.net` hop(s) at the top of the
 * message, then stops immediately (`boundary_hit`) upon encountering any non-Cloudflare `Received:`
 * header so attacker-injected lower headers can never be trusted or merged.
 */
export function extractTopmostAuthResultsHeader(rawBytes: Uint8Array): TopmostAuthResultsLookup {
  const maxHeaderScan = Math.min(rawBytes.byteLength, 32_768);
  const headerSlice = new TextDecoder("latin1").decode(rawBytes.subarray(0, maxHeaderScan));
  const sepIdx = headerSlice.search(/\r?\n\r?\n/);
  const headText = sepIdx >= 0 ? headerSlice.slice(0, sepIdx) : headerSlice;
  const rawLines = headText.split(/\r?\n/);
  const unfolded: string[] = [];
  for (const line of rawLines) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += " " + line.trim();
    } else if (line.length > 0) {
      unfolded.push(line);
    }
  }
  for (const hdr of unfolded) {
    const colon = hdr.indexOf(":");
    if (colon <= 0) continue;
    const name = hdr.slice(0, colon).trim().toLowerCase();
    const value = hdr.slice(colon + 1).trim();
    if (name === "authentication-results") {
      return { kind: "found", value };
    }
    if (name === "received") {
      if (CLOUDFLARE_RECEIVED_HOP_RE.test(value)) {
        continue;
      }
      // Stop at the first non-Cloudflare Received: boundary — any Authentication-Results below is untrusted.
      return { kind: "boundary_hit" };
    }
  }
  return { kind: "absent" };
}

function isTrustedAuthservId(authservId: string): boolean {
  const host = authservId.trim().toLowerCase();
  return host === "mx.cloudflare.net" || host.endsWith(".cloudflare.net");
}

/**
 * Verifies a SINGLE RFC 8601 `Authentication-Results` header from a trusted Cloudflare receiving MTA.
 * Rejects comma-concatenated multi-header spoofing, untrusted authserv-ids, explicit failures,
 * and requires either `dmarc=pass` OR both `spf=pass` and `dkim=pass` without failure tokens.
 */
export function hasValidEmailAuthentication(authResultsHeader: string | null | undefined): boolean {
  if (!authResultsHeader || typeof authResultsHeader !== "string") return false;
  const trimmed = authResultsHeader.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return false;

  // Reject merged multi-header values where a second authserv-id appears after a comma
  // (e.g. "mx.cloudflare.net; spf=softfail, evil.test; dmarc=pass").
  if (/,\s*[a-z0-9.-]+\.[a-z]{2,}\s*;/i.test(trimmed)) {
    return false;
  }

  const semi = trimmed.indexOf(";");
  if (semi <= 0) return false;
  const authserv = trimmed
    .slice(0, semi)
    .trim()
    .replace(/^"(.*)"$/, "$1");
  if (!isTrustedAuthservId(authserv)) return false;

  const rest = trimmed.slice(semi + 1).toLowerCase();
  if (/\bdmarc\s*=\s*(?:fail|reject|quarantine|permerror|temperror)\b/.test(rest)) {
    return false;
  }
  if (/\bdmarc\s*=\s*pass\b/.test(rest)) {
    return true;
  }
  const spfBad = /\bspf\s*=\s*(?:fail|softfail|permerror|temperror)\b/.test(rest);
  const dkimBad = /\bdkim\s*=\s*(?:fail|permerror|temperror)\b/.test(rest);
  if (spfBad || dkimBad) return false;
  const spfPass = /\bspf\s*=\s*pass\b/.test(rest);
  const dkimPass = /\bdkim\s*=\s*pass\b/.test(rest);
  return spfPass && dkimPass;
}

/** Detects bounce/DSN/auto-reply senders or headers to prevent mail-loop storms. */
export function isBounceOrAutoReply(
  envelopeFrom: string,
  headers: Headers,
  parsedHeaders?: ReadonlyArray<{ key: string; value: string }>,
): boolean {
  const fromNorm = envelopeFrom.trim().toLowerCase();
  if (!fromNorm || fromNorm === "<>") return true;
  const local = fromNorm.split("@")[0]?.replace(/^</, "") ?? "";
  if (
    local === "mailer-daemon" ||
    local === "postmaster" ||
    local.startsWith("bounce") ||
    local.includes("auto-reply") ||
    local.includes("autoreply")
  ) {
    return true;
  }

  const collectValues = (name: string): string[] => {
    const out: string[] = [];
    const direct = headers.get(name);
    if (direct) {
      for (const part of direct.split(",")) {
        const t = part.trim().toLowerCase();
        if (t) out.push(t);
      }
    }
    const lower = name.toLowerCase();
    for (const h of parsedHeaders ?? []) {
      if (h.key.toLowerCase() === lower) {
        for (const part of h.value.split(",")) {
          const t = part.trim().toLowerCase();
          if (t) out.push(t);
        }
      }
    }
    return out;
  };

  for (const v of collectValues("auto-submitted")) {
    if (v && v !== "no") return true;
  }
  for (const v of collectValues("precedence")) {
    if (["bulk", "junk", "list", "auto_reply", "auto-reply"].includes(v)) return true;
  }
  if (collectValues("x-auto-response-suppress").length > 0) return true;
  for (const v of collectValues("x-autoreply")) {
    if (v && v !== "no" && v !== "false" && v !== "0") return true;
  }
  for (const v of collectValues("x-autorespond")) {
    if (v && v !== "no" && v !== "false" && v !== "0") return true;
  }
  for (const v of collectValues("return-path")) {
    if (v === "<>") return true;
  }
  return false;
}

export function readLoopDepth(
  headers: Headers,
  parsedHeaders?: ReadonlyArray<{ key: string; value: string }>,
): number {
  const rawValues: string[] = [];
  const direct = headers.get("x-kumiro-loop-depth");
  if (direct) rawValues.push(direct);
  for (const h of parsedHeaders ?? []) {
    if (h.key.toLowerCase() === "x-kumiro-loop-depth") {
      rawValues.push(h.value);
    }
  }
  let maxDepth = 0;
  for (const raw of rawValues) {
    for (const part of raw.split(/[,\s]+/)) {
      const parsed = Number.parseInt(part.trim(), 10);
      if (Number.isFinite(parsed) && parsed > maxDepth) {
        maxDepth = parsed;
      }
    }
  }
  return maxDepth;
}

/** Strips quoted email threads, Outlook separators, and standard `-- ` signatures. */
export function stripQuotedEmailReply(rawText: string): string {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const kept: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    // Standard signature delimiter
    if (line === "-- " || trimmed === "--") {
      break;
    }
    // Common reply dividers (EN / VI / JA / Outlook / Apple Mail / Gmail)
    if (
      /^On .+ wrote:$/i.test(trimmed) ||
      /^Vào .+ đã viết:$/i.test(trimmed) ||
      /^.+さんが書きました:?$/.test(trimmed) ||
      /^-{3,}\s*Original Message\s*-{3,}$/i.test(trimmed) ||
      /^_{5,}$/.test(trimmed) ||
      /^From:\s.+$/i.test(trimmed)
    ) {
      break;
    }
    // Skip quoted lines
    if (trimmed.startsWith(">")) {
      continue;
    }
    kept.push(line);
  }

  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ ok: true; buffer: Uint8Array } | { ok: false; reason: "OVERSIZE" }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "OVERSIZE" };
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, buffer: merged };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function sanitizeChannelResponse(row: EmailRoomChannelRow, domain: string) {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    employee_id: row.employee_id,
    room_email_address: `${row.route_local_part}@${domain}`,
    external_email: row.external_email,
    direction: row.direction,
    moderation_mode: row.moderation_mode,
    status: row.status,
    verified_at: row.verified_at,
    max_emails_per_hour: row.max_emails_per_hour,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 429 | 503,
  code: string,
  message: string,
): Response {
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

async function authorizeEmailChannelManager(
  c: Ctx,
  scope: "room.read" | "agent.invite",
  requireHumanManager: boolean,
): Promise<{ orgId: string; roomId: string; actorId: string } | Response> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }
  const auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    scope,
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (auth.decision !== "ALLOW" || !auth.actorId || !auth.actorType) {
    if (auth.reason === "TENANT_BOUNDARY") return jsonErr(c, 404, "NOT_FOUND", "Room not found.");
    if (auth.reason === "CSRF_INVALID") return jsonErr(c, 403, "CSRF_INVALID", "Invalid CSRF.");
    if (auth.reason === "SESSION_INVALID" || auth.reason === "SESSION_EXPIRED") {
      return jsonErr(c, 401, auth.reason, "Authentication required.");
    }
    return jsonErr(c, 403, "FORBIDDEN", "Permission denied.");
  }
  if (requireHumanManager && auth.actorType !== "human") {
    return jsonErr(c, 403, "FORBIDDEN", "Human manager authentication required.");
  }

  const row = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner,
            rr.role AS room_role,
            EXISTS(
              SELECT 1 FROM room_memberships m
              WHERE m.org_id = r.org_id AND m.room_id = r.id
                AND m.employee_id = ? AND m.status = 'active'
            ) AS emp_joined,
            (SELECT h.role FROM organization_human_memberships h
             WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active' LIMIT 1) AS org_role
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     LEFT JOIN room_roles rr ON rr.org_id = r.org_id AND rr.room_id = r.id
       AND rr.actor_type = ? AND rr.actor_id = ?
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'
     LIMIT 1`,
  )
    .bind(auth.actorId, auth.actorId, auth.actorType, auth.actorId, orgId, roomId)
    .first<{
      owner: string;
      room_role: string | null;
      emp_joined: number;
      org_role: string | null;
    }>();
  if (!row) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }

  if (auth.actorType === "employee") {
    if (!row.emp_joined) {
      return jsonErr(c, 403, "FORBIDDEN", "Employee is not an active member of this room.");
    }
  } else if (auth.actorType === "human") {
    const isOwnerOrAdmin =
      auth.actorId === row.owner || row.org_role === "owner" || row.org_role === "admin";
    const isRoomManager = row.room_role === "owner" || row.room_role === "admin";
    if (requireHumanManager && !isOwnerOrAdmin && !isRoomManager) {
      return jsonErr(c, 403, "FORBIDDEN", "Manager access required.");
    }
    if (!requireHumanManager && !isOwnerOrAdmin && !row.room_role) {
      return jsonErr(c, 403, "FORBIDDEN", "Room access denied.");
    }
    const w7 = await enforceW7RoomRbacIfEnabled(c.env, orgId, auth.actorId, roomId, scope);
    if (!w7.allow) {
      return jsonErr(c, 403, w7.reason, "Role policy forbids access.");
    }
  }

  const perm = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    action: scope,
    resourceType: "room",
    resourceId: roomId,
  });
  if (perm.decision !== "ALLOW") {
    return jsonErr(
      c,
      perm.reason === "TENANT_BOUNDARY" ? 404 : 403,
      perm.reason,
      "Permission denied.",
    );
  }

  return { orgId, roomId, actorId: auth.actorId };
}

/**
 * Inbound Cloudflare Email Routing entrypoint (`email(message, env, ctx)`).
 */
export async function handleInboundRoomEmail(
  message: InboundEmailMessage,
  env: Env,
): Promise<InboundEmailResult> {
  const emailEnv = env as EmailRoomEnv;
  if (!isUltraFlagEnabled(emailEnv, "V11_EMAIL_ROOM_BRIDGE_ENABLED")) {
    return { action: "dropped_disabled" };
  }

  const hmacKey = getRouteHmacKey(emailEnv);
  if (!hmacKey) {
    message.setReject("550 5.3.0 Email-to-Room routing is not configured.");
    return { action: "rejected_unconfigured" };
  }

  if (typeof message.rawSize === "number" && message.rawSize > MAX_INBOUND_EMAIL_BYTES) {
    message.setReject("552 5.3.4 Message exceeds 2 MB limit.");
    return { action: "rejected_oversize" };
  }

  // Fast pre-parse bounce & loop check on envelope/headers
  if (isBounceOrAutoReply(message.from, message.headers)) {
    return { action: "dropped_bounce" };
  }
  const headerLoopDepth = readLoopDepth(message.headers);
  if (headerLoopDepth >= MAX_EMAIL_LOOP_DEPTH) {
    return { action: "dropped_loop" };
  }

  const toParts = splitEmailParts(message.to);
  const expectedDomain = resolveEmailRoomsDomain(emailEnv);
  if (!toParts || toParts.domain !== expectedDomain) {
    message.setReject("550 5.1.1 Unknown room recipient domain.");
    return { action: "rejected_route" };
  }

  const localMatch = ROUTE_LOCAL_RE.exec(toParts.local);
  if (!localMatch) {
    message.setReject("550 5.1.1 Invalid room routing address.");
    return { action: "rejected_route" };
  }

  const channel = await emailEnv.DB.prepare(
    `SELECT c.*
     FROM v11_room_email_channels c
     JOIN organizations o ON o.id = c.org_id AND o.status = 'active'
     JOIN rooms r ON r.org_id = c.org_id AND r.id = c.room_id AND r.status = 'active'
     JOIN employees e ON e.org_id = c.org_id AND e.id = c.employee_id AND e.status = 'active'
     JOIN room_memberships m
       ON m.org_id = c.org_id AND m.room_id = c.room_id
      AND m.employee_id = c.employee_id AND m.status = 'active'
     WHERE c.route_local_part = ?
       AND (
         (c.status = 'active' AND c.verified_at IS NOT NULL AND c.direction IN ('inbound', 'bidirectional'))
         OR (c.status = 'pending_verification' AND c.verification_expires_at IS NOT NULL)
       )
     LIMIT 1`,
  )
    .bind(toParts.local)
    .first<EmailRoomChannelRow>();

  if (!channel) {
    message.setReject("550 5.1.1 Room email channel not found or inactive.");
    return { action: "rejected_route" };
  }

  const expectedHmac = await computeRouteHmacHex(
    hmacKey,
    channel.org_id,
    channel.room_id,
    channel.id,
  );
  if (!sameSecret(localMatch[2]!, expectedHmac) || !sameSecret(channel.route_hmac, expectedHmac)) {
    message.setReject("550 5.1.1 Invalid routing signature.");
    return { action: "rejected_route" };
  }

  const envelopeFromNorm = normalizeEmailAddress(message.from);
  if (!envelopeFromNorm || !sameSecret(envelopeFromNorm, channel.external_email_lower)) {
    message.setReject("550 5.7.1 Unauthorized sender for this room channel.");
    return { action: "rejected_sender" };
  }

  const rawRead = await readStreamWithLimit(message.raw, MAX_INBOUND_EMAIL_BYTES);
  if (!rawRead.ok) {
    message.setReject("552 5.3.4 Message exceeds 2 MB limit.");
    return { action: "rejected_oversize" };
  }

  // Enforce strict SPF/DKIM/DMARC authentication using ONLY the single topmost Cloudflare header
  // (never falling back across an untrusted Received: boundary or merging lower headers).
  const rawTopAuth = extractTopmostAuthResultsHeader(rawRead.buffer);
  const authResultsCandidate =
    rawTopAuth.kind === "found"
      ? rawTopAuth.value
      : rawTopAuth.kind === "boundary_hit"
        ? null
        : message.headers.get("authentication-results");
  if (!hasValidEmailAuthentication(authResultsCandidate)) {
    message.setReject("550 5.7.26 Email authentication (DMARC or SPF+DKIM) required.");
    return { action: "rejected_auth" };
  }

  let parsed: Awaited<ReturnType<typeof PostalMime.parse>>;
  try {
    parsed = await PostalMime.parse(rawRead.buffer);
  } catch {
    message.setReject("550 5.6.0 Unable to parse MIME message.");
    return { action: "rejected_parse" };
  }

  // Re-check bounce, loop depth, and RFC5322 From after full MIME parse
  if (isBounceOrAutoReply(message.from, message.headers, parsed.headers)) {
    return { action: "dropped_bounce" };
  }
  const effectiveLoopDepth = readLoopDepth(message.headers, parsed.headers);
  if (effectiveLoopDepth >= MAX_EMAIL_LOOP_DEPTH) {
    return { action: "dropped_loop" };
  }
  const parsedFromEmail = parsed.from?.address ? normalizeEmailAddress(parsed.from.address) : null;
  if (!parsedFromEmail || !sameSecret(parsedFromEmail, channel.external_email_lower)) {
    message.setReject("550 5.7.1 Header From mismatch or missing.");
    return { action: "rejected_sender" };
  }

  // Extract clean text, strip quoted chains, redact secrets
  const rawPlain =
    typeof parsed.text === "string" && parsed.text.trim().length > 0
      ? parsed.text
      : typeof parsed.html === "string"
        ? parsed.html
            .replace(/<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<script[\s\S]*?<\/script>/gi, " ")
            .replace(/<[^>]+>/g, " ")
        : "";
  const stripped = stripQuotedEmailReply(rawPlain);
  const nowIso = new Date().toISOString();

  // Support `CONFIRM <code6>` inbound reply double opt-in for pending channels (`V14-01`).
  if (channel.status === "pending_verification") {
    if (!channel.verification_expires_at || channel.verification_expires_at <= nowIso) {
      message.setReject("550 5.1.1 Channel verification expired.");
      return { action: "rejected_route" };
    }
    const confirmMatch = /\bCONFIRM\s+([0-9]{6})\b/i.exec(`${parsed.subject ?? ""}\n${stripped}`);
    const expectedCode6 = await computeConfirmCode6(
      hmacKey,
      channel.id,
      channel.verification_expires_at,
    );
    if (!confirmMatch?.[1] || !sameSecret(confirmMatch[1], expectedCode6)) {
      message.setReject("550 5.7.1 Channel is pending verification (reply CONFIRM <code>).");
      return { action: "rejected_route" };
    }
    const activated = await emailEnv.DB.prepare(
      `UPDATE v11_room_email_channels
       SET status = 'active',
           verified_at = ?,
           verification_token_hash = NULL,
           verification_expires_at = NULL,
           updated_at = ?
       WHERE id = ? AND status = 'pending_verification'`,
    )
      .bind(nowIso, nowIso, channel.id)
      .run();
    return activated.meta.changes
      ? { action: "verified_by_reply" }
      : { action: "dropped_duplicate" };
  }

  // Bound inner text accounting for worst-case HTML entity escaping (& -> &amp; = 5x)
  // so formattedRoomBody stays <= RoomDO's MAX_MESSAGE_CHARS (2000) and NEVER truncates the closing fence tag.
  const boundForHtmlEscape = (raw: string, maxEscapedChars: number): string => {
    let escapedLen = 0;
    let endIdx = 0;
    for (let i = 0; i < raw.length;) {
      const cp = raw.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      const ch = raw.slice(i, i + step);
      const cost =
        ch === "&" ? 5 : ch === "<" || ch === ">" ? 4 : ch === '"' ? 6 : ch === "'" ? 5 : step;
      if (escapedLen + cost > maxEscapedChars) break;
      escapedLen += cost;
      endIdx = i + step;
      i += step;
    }
    return raw.slice(0, endIdx);
  };
  const subjectClean = boundForHtmlEscape(redactSecrets((parsed.subject ?? "").trim()), 140);
  const bodyCore = boundForHtmlEscape(
    redactSecrets(stripped || subjectClean || "(empty email body)"),
    1_550,
  );

  // Deduplicate scoped per channel so CC'd multi-agent emails in the same room do not drop siblings (`L2`).
  const rawMessageId =
    (parsed.messageId ?? message.headers.get("message-id") ?? "").trim() ||
    `${envelopeFromNorm}|${parsed.date ?? ""}|${subjectClean}|${bodyCore.slice(0, 512)}`;
  const messageIdHash = await sha256Hex(`${channel.id}:${rawMessageId}`);

  // Reserve the Message-ID and consume the hourly budget in one SQLite write. A failed RoomDO
  // call releases the reservation below; the stable idempotency key makes retries safe.
  const oneHourAgoIso = new Date(Date.now() - 3_600_000).toISOString();
  const dedupeInsert = await emailEnv.DB.prepare(
    `INSERT OR IGNORE INTO v11_email_inbound_dedupe (
       org_id, room_id, channel_id, message_id_hash, from_email_lower, subject_preview, status, received_at
     )
     SELECT ?, ?, ?, ?, ?, ?, 'accepted', ?
     WHERE (SELECT COUNT(*) FROM v11_email_inbound_dedupe
            WHERE channel_id = ? AND received_at >= ?) < ?`,
  )
    .bind(
      channel.org_id,
      channel.room_id,
      channel.id,
      messageIdHash,
      envelopeFromNorm,
      subjectClean.slice(0, 120),
      nowIso,
      channel.id,
      oneHourAgoIso,
      channel.max_emails_per_hour,
    )
    .run();
  if (!dedupeInsert.meta.changes) {
    const recentCount = await emailEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM v11_email_inbound_dedupe
       WHERE channel_id = ? AND received_at >= ?`,
    )
      .bind(channel.id, oneHourAgoIso)
      .first<{ cnt: number }>();
    if (Number(recentCount?.cnt ?? 0) >= channel.max_emails_per_hour) {
      message.setReject("451 4.7.1 Hourly email rate limit exceeded for room channel.");
      return { action: "rejected_rate_limit" };
    }
    return { action: "dropped_duplicate" };
  }

  // Enforce room role + channel/employee moderation_mode
  const roomReadonly = await isRoomReadonly(
    emailEnv,
    channel.org_id,
    channel.room_id,
    channel.employee_id,
  );
  const empModeration = await getEmployeeModerationMode(
    emailEnv.DB,
    channel.org_id,
    channel.employee_id,
  );
  const effectiveModeration: EmailChannelModeration =
    roomReadonly || channel.moderation_mode === "read_only" || empModeration === "read_only"
      ? "read_only"
      : channel.moderation_mode === "approve_before_post" || empModeration === "approve_before_post"
        ? "approve_before_post"
        : "post_directly";

  if (effectiveModeration === "read_only") {
    await emailEnv.DB.prepare(
      `UPDATE v11_email_inbound_dedupe SET status = 'rejected'
       WHERE org_id = ? AND room_id = ? AND message_id_hash = ?`,
    )
      .bind(channel.org_id, channel.room_id, messageIdHash)
      .run();
    return { action: "dropped_readonly" };
  }

  const untrustedPayload = formatUntrustedRoomContent(
    subjectClean ? `Subject: ${subjectClean}\n\n${bodyCore}` : bodyCore,
    crypto.getRandomValues(new Uint8Array(8)),
  );
  const formattedRoomBody = `[Email from ${channel.external_email}]\n${untrustedPayload}`;
  const idempotencyKey = `eml_${messageIdHash.slice(0, 24)}`;
  const nextEmailLoopDepth = effectiveLoopDepth + 1;

  if (effectiveModeration === "approve_before_post") {
    const mod = await moderateEmployeeMessageIfNeeded(emailEnv, {
      orgId: channel.org_id,
      roomId: channel.room_id,
      employeeId: channel.employee_id,
      body: formattedRoomBody,
      requireApproval: true,
      metadata: {
        source: "email_room_bridge",
        channel_id: channel.id,
        idempotency_key: idempotencyKey,
        loop_depth: nextEmailLoopDepth,
      },
    });
    if (mod.action === "queued") {
      await emailEnv.DB.prepare(
        `UPDATE v11_email_inbound_dedupe SET status = 'queued_moderation'
         WHERE org_id = ? AND room_id = ? AND message_id_hash = ?`,
      )
        .bind(channel.org_id, channel.room_id, messageIdHash)
        .run();
      return { action: "queued_moderation", pendingMessageId: mod.id };
    }
    return {
      action: "dropped_readonly",
      reason: mod.action === "deny" ? mod.code : "MODERATION_REQUIRED",
    };
  }

  const roomStub = emailEnv.ROOM.getByName(`room:${channel.org_id}:${channel.room_id}`);
  let posted: Awaited<ReturnType<typeof roomStub.postMessage>>;
  try {
    posted = await roomStub.postMessage({
      orgId: channel.org_id,
      roomId: channel.room_id,
      actorType: "employee",
      actorId: channel.employee_id,
      body: formattedRoomBody,
      idempotencyKey,
      emailLoopDepth: nextEmailLoopDepth,
    });
  } catch {
    await emailEnv.DB.prepare(
      `DELETE FROM v11_email_inbound_dedupe
       WHERE org_id = ? AND room_id = ? AND message_id_hash = ? AND status = 'accepted'`,
    )
      .bind(channel.org_id, channel.room_id, messageIdHash)
      .run();
    return { action: "dropped_readonly", reason: "ROOM_POST_FAILED" };
  }

  if (posted.decision !== "ALLOW" || !posted.event) {
    await emailEnv.DB.prepare(
      `DELETE FROM v11_email_inbound_dedupe
       WHERE org_id = ? AND room_id = ? AND message_id_hash = ? AND status = 'accepted'`,
    )
      .bind(channel.org_id, channel.room_id, messageIdHash)
      .run();
    return { action: "dropped_readonly", reason: posted.reason };
  }

  return { action: "posted", seq: posted.event.seq };
}

/**
 * Outbound Email-to-Room wake delivery executed by `AGENT_DELIVERY` queue consumer (`V14-008`).
 */
export async function executeEmailRoomWakeJob(
  env: Env,
  job: EmailRoomWakeQueueJob,
): Promise<OutboundEmailWakeResult> {
  const emailEnv = env as EmailRoomEnv;
  if (!isUltraFlagEnabled(emailEnv, "V11_EMAIL_ROOM_BRIDGE_ENABLED")) {
    return { outcome: "skipped", reason: "FLAG_DISABLED" };
  }

  const nextLoopDepth = (job.loop_depth ?? 0) + 1;
  if (nextLoopDepth >= MAX_EMAIL_LOOP_DEPTH) {
    return { outcome: "suppressed", reason: "LOOP_DEPTH_LIMIT" };
  }

  if (await isSpeculativeBranchRoom(emailEnv.DB, job.org_id, job.room_id)) {
    return { outcome: "suppressed", reason: "SPECULATIVE_BRANCH" };
  }

  const channel = await emailEnv.DB.prepare(
    `SELECT c.*, r.name AS room_name
     FROM v11_room_email_channels c
     JOIN organizations o ON o.id = c.org_id AND o.status = 'active'
     JOIN rooms r ON r.org_id = c.org_id AND r.id = c.room_id AND r.status = 'active'
     JOIN employees e ON e.org_id = c.org_id AND e.id = c.employee_id AND e.status = 'active'
     JOIN room_memberships m
       ON m.org_id = c.org_id AND m.room_id = c.room_id
      AND m.employee_id = c.employee_id AND m.status = 'active'
     WHERE c.id = ? AND c.org_id = ? AND c.room_id = ? AND c.employee_id = ?
       AND c.status = 'active' AND c.verified_at IS NOT NULL
       AND c.direction IN ('outbound', 'bidirectional')
     LIMIT 1`,
  )
    .bind(job.channel_id, job.org_id, job.room_id, job.employee_id)
    .first<EmailRoomChannelRow & { room_name: string }>();

  if (!channel) {
    return { outcome: "skipped", reason: "CHANNEL_INACTIVE" };
  }

  const resolved = await resolveEmailTransport(emailEnv, { skipDns: false });
  if (!resolved.ok) {
    return { outcome: "failed", retryable: false, reason: resolved.code };
  }

  const nowIso = new Date().toISOString();
  const logId = makeG2Id("emo");
  const safeRoomName = sanitizeSubjectSegment(channel.room_name) || "Kumiro Room";
  const subject = `[Kumiro · ${safeRoomName}] Room update #${job.trigger_seq}`;
  const cleanBody = redactSecrets(job.body).slice(0, 4_000);
  const roomsDomain = resolveEmailRoomsDomain(emailEnv);
  const replyToAddress = `${channel.route_local_part}@${roomsDomain}`;

  // Fetch up to 5 recent DLP-scrubbed room context messages for the outbound email wake (`V14-01` & `V14-04`).
  let contextLines: string[] = [];
  try {
    const roomStub = emailEnv.ROOM.getByName(`room:${job.org_id}:${job.room_id}`);
    const hist = await roomStub.history({
      orgId: job.org_id,
      roomId: job.room_id,
      actorType: "employee",
      actorId: job.employee_id,
      limit: 12,
    });
    if (hist.decision === "ALLOW") {
      contextLines = hist.events
        .filter((ev) => ev.type === "message.created" && typeof ev.data.body === "string")
        .slice(-5)
        .map(
          (ev) =>
            `[#${ev.seq} ${String(ev.data.actor_type ?? "")}:${String(ev.data.actor_id ?? "")}]: ${redactSecrets(String(ev.data.body)).slice(0, 280)}`,
        );
    }
  } catch {
    contextLines = [];
  }

  const oneHourAgoIso = new Date(Date.now() - 3_600_000).toISOString();
  const inserted = await emailEnv.DB.prepare(
    `INSERT OR IGNORE INTO v11_email_outbound_log (
       id, org_id, room_id, channel_id, employee_id, trigger_seq, event_id,
       to_email, subject, provider, loop_depth, status, created_at
     )
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?
     WHERE (SELECT COUNT(*) FROM v11_email_outbound_log
            WHERE channel_id = ? AND created_at >= ? AND status IN ('queued', 'sent')) < ?`,
  )
    .bind(
      logId,
      job.org_id,
      job.room_id,
      channel.id,
      channel.employee_id,
      job.trigger_seq,
      job.event_id,
      channel.external_email,
      subject,
      resolved.mode,
      nextLoopDepth,
      nowIso,
      channel.id,
      oneHourAgoIso,
      channel.max_emails_per_hour,
    )
    .run();
  let deliveryLogId = logId;
  if (!inserted.meta.changes) {
    const existing = await emailEnv.DB.prepare(
      `SELECT id, status FROM v11_email_outbound_log
       WHERE org_id = ? AND channel_id = ? AND event_id = ? LIMIT 1`,
    )
      .bind(job.org_id, channel.id, job.event_id)
      .first<{ id: string; status: string }>();
    if (existing?.status === "queued") {
      deliveryLogId = existing.id;
    } else if (existing) {
      return { outcome: "duplicate" };
    } else {
      return { outcome: "suppressed", reason: "RATE_LIMITED" };
    }
  }

  const headers: Record<string, string> = {
    "X-Kumiro-Loop-Depth": String(nextLoopDepth),
    "X-Kumiro-Room-Id": job.room_id,
    "Auto-Submitted": "auto-generated",
  };
  if (job.in_reply_to && !/[\r\n\0]/.test(job.in_reply_to)) {
    headers["In-Reply-To"] = job.in_reply_to;
    headers["References"] = job.in_reply_to;
  }

  const contextTextBlock =
    contextLines.length > 0 ? ["", "Recent room context (last 5 messages):", ...contextLines] : [];
  const contextHtmlBlock =
    contextLines.length > 0
      ? `<p style="font-size:13px;font-weight:600;margin-top:16px">Recent room context</p><ul style="font-size:13px;padding-left:18px">${contextLines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>`
      : "";

  const textBody = [
    `New activity in Kumiro room "${safeRoomName}" (seq #${job.trigger_seq}):`,
    "",
    cleanBody,
    ...contextTextBlock,
    "",
    `Reply directly to this email to respond in the room.`,
  ].join("\n");

  const htmlBody = `<div style="font-family:system-ui,sans-serif;line-height:1.5">
<p><strong>${escapeHtml(safeRoomName)}</strong> &mdash; Room update #${job.trigger_seq}</p>
<blockquote style="border-left:3px solid currentColor;padding-left:12px;margin:12px 0;white-space:pre-wrap">${escapeHtml(cleanBody)}</blockquote>
${contextHtmlBlock}
<p style="font-size:13px;opacity:0.75">Reply directly to this email to post your response back into the Kumiro room.</p>
</div>`;
  const leaseOwner = makeG2Id("email-worker");
  const leaseNow = new Date().toISOString();
  const leaseExpiry = new Date(Date.now() + EMAIL_SEND_LEASE_MS).toISOString();
  const claim = await emailEnv.DB.prepare(
    `UPDATE v11_email_outbound_log
     SET status = 'sending', lease_owner = ?, lease_expires_at = ?,
         attempt_count = COALESCE(attempt_count, 0) + 1,
         provider_idempotency_key = ?
     WHERE id = ? AND (status = 'queued' OR (status = 'sending' AND lease_expires_at <= ?))`,
  )
    .bind(
      leaseOwner,
      leaseExpiry,
      `emw_${job.org_id}_${job.channel_id}_${job.event_id}`.slice(0, 120),
      deliveryLogId,
      leaseNow,
    )
    .run();
  if ((claim.meta.changes ?? 0) !== 1) return { outcome: "duplicate", reason: "CLAIMED" };
  const outcome = await resolved.transport.send({
    to: channel.external_email,
    replyTo: replyToAddress,
    subject,
    text: textBody,
    html: htmlBody,
    headers,
    idempotencyKey: `emw_${job.org_id}_${job.channel_id}_${job.event_id}`.slice(0, 64),
  });
  const reconcileLostLease = async (): Promise<OutboundEmailWakeResult> => {
    const current = await emailEnv.DB.prepare(
      `SELECT status FROM v11_email_outbound_log WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(job.org_id, deliveryLogId)
      .first<{ status: string }>();
    if (current?.status === "sent" || current?.status === "failed") {
      return { outcome: "duplicate", reason: `LEASE_LOST_${current.status.toUpperCase()}` };
    }
    return { outcome: "stale", retryable: true, reason: "EMAIL_WAKE_LEASE_LOST" };
  };

  if (outcome.ok) {
    const finalized = await emailEnv.DB.prepare(
      `UPDATE v11_email_outbound_log
       SET status = 'sent', provider = ?, provider_message_id = ?, sent_at = ?,
           lease_owner = NULL, lease_expires_at = NULL
      WHERE id = ? AND status = 'sending' AND lease_owner = ?`,
    )
      .bind(
        outcome.provider,
        outcome.messageId,
        new Date().toISOString(),
        deliveryLogId,
        leaseOwner,
      )
      .run();
    if ((finalized.meta.changes ?? 0) !== 1) return reconcileLostLease();
    return { outcome: "sent", messageId: outcome.messageId };
  }

  const finalized = await emailEnv.DB.prepare(
    `UPDATE v11_email_outbound_log SET status = ?, error_code = ?,
        lease_owner = NULL, lease_expires_at = NULL
     WHERE id = ? AND status = 'sending' AND lease_owner = ?`,
  )
    .bind(
      outcome.retryable ? "queued" : "failed",
      outcome.code.slice(0, 80),
      deliveryLogId,
      leaseOwner,
    )
    .run();
  if ((finalized.meta.changes ?? 0) !== 1) return reconcileLostLease();
  return { outcome: "failed", retryable: outcome.retryable, reason: outcome.code };
}

/** Registers 2-way Email-to-Room management & double opt-in verification endpoints. */
export function registerV11EmailRoomRoutes(app: ApiApp): void {
  const gate = requireUltraFlag("V11_EMAIL_ROOM_BRIDGE_ENABLED");

  app.get("/orgs/:orgId/rooms/:roomId/email-channels", gate, async (c) => {
    const actor = await authorizeEmailChannelManager(c, "room.read", false);
    if (actor instanceof Response) return actor;
    const domain = resolveEmailRoomsDomain(c.env as EmailRoomEnv);
    const rows = await c.env.DB.prepare(
      `SELECT * FROM v11_room_email_channels
       WHERE org_id = ? AND room_id = ? AND status != 'revoked'
       ORDER BY created_at DESC
       LIMIT 50`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<EmailRoomChannelRow>();
    return c.json({
      channels: (rows.results ?? []).map((row) => sanitizeChannelResponse(row, domain)),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/email-channels", gate, async (c) => {
    const actor = await authorizeEmailChannelManager(c, "agent.invite", true);
    if (actor instanceof Response) return actor;

    const emailEnv = c.env as EmailRoomEnv;
    const hmacKey = getRouteHmacKey(emailEnv);
    if (!hmacKey) {
      return jsonErr(
        c,
        503,
        "EMAIL_ROUTE_UNCONFIGURED",
        "Email-to-Room routing secret (EMAIL_ROUTE_HMAC_KEY) is not configured.",
      );
    }

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const employeeId = typeof body.employee_id === "string" ? body.employee_id.trim() : "";
    const externalEmail =
      typeof body.external_email === "string" ? normalizeEmailAddress(body.external_email) : null;
    const direction =
      body.direction === undefined
        ? "bidirectional"
        : body.direction === "inbound" ||
            body.direction === "outbound" ||
            body.direction === "bidirectional"
          ? body.direction
          : null;
    const moderationMode =
      body.moderation_mode === undefined
        ? "post_directly"
        : body.moderation_mode === "post_directly" ||
            body.moderation_mode === "approve_before_post" ||
            body.moderation_mode === "read_only"
          ? body.moderation_mode
          : null;
    const maxEmailsPerHour =
      body.max_emails_per_hour === undefined
        ? 30
        : typeof body.max_emails_per_hour === "number" &&
            Number.isInteger(body.max_emails_per_hour) &&
            body.max_emails_per_hour >= 1 &&
            body.max_emails_per_hour <= 200
          ? body.max_emails_per_hour
          : null;

    if (
      !isId(employeeId, "emp") ||
      !externalEmail ||
      !direction ||
      !moderationMode ||
      !maxEmailsPerHour
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Provide a valid employee_id, external_email, direction, moderation_mode, and max_emails_per_hour.",
      );
    }

    const membership = await c.env.DB.prepare(
      `SELECT r.name AS room_name
       FROM room_memberships m
       JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id AND r.status = 'active'
       JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id AND e.status = 'active'
       WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ? AND m.status = 'active'
       LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, employeeId)
      .first<{ room_name: string }>();
    if (!membership) {
      return jsonErr(c, 404, "NOT_FOUND", "Employee is not an active member of this room.");
    }

    const transport = await resolveEmailTransport(emailEnv, { skipDns: false });
    if (!transport.ok) {
      return jsonErr(c, 503, transport.code, transport.message);
    }

    const existingChannel = await c.env.DB.prepare(
      `SELECT id, status FROM v11_room_email_channels
       WHERE org_id = ? AND room_id = ? AND employee_id = ? AND external_email_lower = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, employeeId, externalEmail)
      .first<{ id: string; status: EmailChannelStatus }>();
    if (existingChannel && existingChannel.status === "active") {
      return jsonErr(
        c,
        409,
        "CHANNEL_ALREADY_ACTIVE",
        "An active email channel already exists for this agent and email address.",
      );
    }

    const channelId = existingChannel?.id ?? makeG2Id("emc");
    const routeHmac = await computeRouteHmacHex(hmacKey, actor.orgId, actor.roomId, channelId);
    const routeLocalPart = `r_${makeRoomShortToken(actor.roomId)}.${routeHmac}`;
    const verifyToken = `emv_${randomHex(24)}`;
    const verifyTokenHash = await sha256Hex(verifyToken);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = new Date(nowMs + VERIFICATION_TTL_MS).toISOString();
    const confirmCode6 = await computeConfirmCode6(hmacKey, channelId, expiresAtIso);

    const domain = resolveEmailRoomsDomain(emailEnv);
    const roomEmailAddress = `${routeLocalPart}@${domain}`;
    const apiOrigin = (emailEnv.API_ORIGIN ?? "https://api.kumiro.dev").replace(/\/$/, "");
    const verifyUrl = `${apiOrigin}/v1/email-channels/verify?token=${encodeURIComponent(verifyToken)}`;
    const safeRoomName = sanitizeSubjectSegment(membership.room_name) || "Kumiro Room";

    // Send verification email BEFORE committing/overwriting DB state so a 503 send failure never leaves a broken channel.
    const sendRes = await transport.transport.send({
      to: externalEmail,
      replyTo: roomEmailAddress,
      subject: `Confirm Email-to-Room connection for "${safeRoomName}"`,
      text: [
        `You (or an agent owner) requested to connect ${externalEmail} to Kumiro room "${safeRoomName}".`,
        "",
        `Confirm this connection within 24 hours by opening:`,
        verifyUrl,
        "",
        `Or reply directly to this email with: CONFIRM ${confirmCode6}`,
        "",
        `After confirming, you can email ${roomEmailAddress} to post into the room.`,
      ].join("\n"),
      html: `<div style="font-family:system-ui,sans-serif;line-height:1.5">
<h2>Confirm Email-to-Room Connection</h2>
<p>Confirm connecting <strong>${escapeHtml(externalEmail)}</strong> to Kumiro room <strong>${escapeHtml(safeRoomName)}</strong>:</p>
<p><a href="${escapeHtml(verifyUrl)}">Verify Email Channel</a></p>
<p>Or reply to this email with <code>CONFIRM ${escapeHtml(confirmCode6)}</code>.</p>
<p>Once verified, replies to <code>${escapeHtml(roomEmailAddress)}</code> will appear in the room.</p>
</div>`,
      headers: { "Auto-Submitted": "auto-generated" },
      idempotencyKey: `emv_${channelId}_${nowMs}`,
    });

    if (!sendRes.ok) {
      return jsonErr(c, 503, sendRes.code, sendRes.message);
    }

    if (!existingChannel) {
      // Plain INSERT OR IGNORE prevents concurrent creates from overwriting route_hmac against a mismatched id (M1-R2).
      const insertRes = await c.env.DB.prepare(
        `INSERT OR IGNORE INTO v11_room_email_channels (
           id, org_id, room_id, employee_id, route_local_part, route_hmac,
           external_email, external_email_lower, direction, moderation_mode, status,
           verification_token_hash, verification_expires_at, max_emails_per_hour,
           created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_verification', ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          channelId,
          actor.orgId,
          actor.roomId,
          employeeId,
          routeLocalPart,
          routeHmac,
          externalEmail,
          externalEmail,
          direction,
          moderationMode,
          verifyTokenHash,
          expiresAtIso,
          maxEmailsPerHour,
          actor.actorId,
          nowIso,
          nowIso,
        )
        .run();
      if ((insertRes.meta.changes ?? 0) === 0) {
        return jsonErr(
          c,
          409,
          "CHANNEL_CONFLICT",
          "An email channel for this agent and email address already exists.",
        );
      }
    } else {
      // Guard status != 'active' atomically in SQL to eliminate TOCTOU downgrade if verified while sending email (M1-R2).
      const updateRes = await c.env.DB.prepare(
        `UPDATE v11_room_email_channels
         SET route_local_part = ?,
             route_hmac = ?,
             direction = ?,
             moderation_mode = ?,
             status = 'pending_verification',
             verification_token_hash = ?,
             verification_expires_at = ?,
             verified_at = NULL,
             revoked_at = NULL,
             max_emails_per_hour = ?,
             updated_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ? AND status != 'active'`,
      )
        .bind(
          routeLocalPart,
          routeHmac,
          direction,
          moderationMode,
          verifyTokenHash,
          expiresAtIso,
          maxEmailsPerHour,
          nowIso,
          existingChannel.id,
          actor.orgId,
          actor.roomId,
        )
        .run();
      if ((updateRes.meta.changes ?? 0) === 0) {
        return jsonErr(
          c,
          409,
          "CHANNEL_ALREADY_ACTIVE",
          "An active email channel already exists for this agent and email address.",
        );
      }
    }

    const finalRow = await c.env.DB.prepare(
      `SELECT * FROM v11_room_email_channels
       WHERE org_id = ? AND room_id = ? AND employee_id = ? AND external_email_lower = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, employeeId, externalEmail)
      .first<EmailRoomChannelRow>();
    if (!finalRow) {
      return jsonErr(c, 503, "PERSIST_FAILED", "Failed to save email channel.");
    }

    return c.json(
      {
        channel: sanitizeChannelResponse(finalRow, domain),
        verification_sent: true,
        verification_expires_at: expiresAtIso,
      },
      201,
    );
  });

  const verifyAndParse = async (c: Ctx, token: string): Promise<Response> => {
    const trimmed = token.trim();
    if (!trimmed || trimmed.length < 16 || trimmed.length > 128) {
      return jsonErr(c, 400, "INVALID_TOKEN", "Invalid verification token.");
    }
    const tokenHash = await sha256Hex(trimmed);
    const nowIso = new Date().toISOString();
    const row = await c.env.DB.prepare(
      `SELECT * FROM v11_room_email_channels
       WHERE verification_token_hash = ?
       LIMIT 1`,
    )
      .bind(tokenHash)
      .first<EmailRoomChannelRow>();
    if (!row) {
      return jsonErr(c, 404, "TOKEN_NOT_FOUND", "Verification token is invalid or already used.");
    }
    if (row.status === "revoked") {
      return jsonErr(c, 410, "CHANNEL_REVOKED", "This email channel has been revoked.");
    }
    if (row.verification_expires_at && row.verification_expires_at <= nowIso) {
      return jsonErr(c, 410, "TOKEN_EXPIRED", "Verification token has expired.");
    }

    const updated = await c.env.DB.prepare(
      `UPDATE v11_room_email_channels
       SET status = 'active',
           verified_at = ?,
           verification_token_hash = NULL,
           verification_expires_at = NULL,
           updated_at = ?
       WHERE id = ? AND status = 'pending_verification' AND verification_token_hash = ?`,
    )
      .bind(nowIso, nowIso, row.id, tokenHash)
      .run();
    if (!updated.meta.changes) {
      return jsonErr(c, 409, "ALREADY_VERIFIED", "Channel verification already completed.");
    }

    const domain = resolveEmailRoomsDomain(c.env as EmailRoomEnv);
    return c.json({
      verified: true,
      channel: sanitizeChannelResponse({ ...row, status: "active", verified_at: nowIso }, domain),
    });
  };

  app.post("/v1/email-channels/verify", gate, async (c) => {
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    const contentType = (c.req.header("content-type") ?? "").toLowerCase();
    let token: string;
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const form = await c.req.parseBody();
      token = typeof form.token === "string" ? form.token : "";
    } else {
      const body = await readJsonObj(c);
      token = typeof body?.token === "string" ? body.token : "";
    }
    return verifyAndParse(c, token);
  });

  // Safe non-mutating GET landing page so email link prefetchers (SafeLinks, Gmail scanners)
  // cannot auto-consume double opt-in tokens before the human clicks Confirm.
  app.get("/v1/email-channels/verify", gate, async (c) => {
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    c.header("x-content-type-options", "nosniff");
    const token = (c.req.query("token") ?? "").trim();
    if (!token || token.length < 16 || token.length > 128) {
      return jsonErr(c, 400, "INVALID_TOKEN", "Invalid verification token.");
    }
    return c.html(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Confirm Kumiro Email Channel</title></head><body style="font-family:system-ui,sans-serif;max-width:480px;margin:48px auto;padding:0 16px"><h1>Confirm Email-to-Room Connection</h1><p>Click below to verify your email address and activate this Kumiro room channel.</p><form method="POST" action="/v1/email-channels/verify"><input type="hidden" name="token" value="${escapeHtml(token)}" /><button type="submit" style="padding:10px 18px;font-size:15px;cursor:pointer">Confirm Email Channel</button></form></body></html>`,
      200,
    );
  });

  app.patch("/orgs/:orgId/rooms/:roomId/email-channels/:channelId", gate, async (c) => {
    const actor = await authorizeEmailChannelManager(c, "agent.invite", true);
    if (actor instanceof Response) return actor;
    const channelId = c.req.param("channelId");
    const body = await readJsonObj(c);
    if (!body) return jsonErr(c, 400, "INVALID_INPUT", "Expected JSON object.");

    const existing = await c.env.DB.prepare(
      `SELECT * FROM v11_room_email_channels
       WHERE id = ? AND org_id = ? AND room_id = ? AND status != 'revoked'
       LIMIT 1`,
    )
      .bind(channelId, actor.orgId, actor.roomId)
      .first<EmailRoomChannelRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Email channel not found.");
    }

    const nextDirection =
      body.direction === undefined
        ? existing.direction
        : body.direction === "inbound" ||
            body.direction === "outbound" ||
            body.direction === "bidirectional"
          ? body.direction
          : null;
    const nextModeration =
      body.moderation_mode === undefined
        ? existing.moderation_mode
        : body.moderation_mode === "post_directly" ||
            body.moderation_mode === "approve_before_post" ||
            body.moderation_mode === "read_only"
          ? body.moderation_mode
          : null;
    const nextStatus =
      body.status === undefined
        ? existing.status
        : body.status === "active" || body.status === "paused"
          ? body.status
          : null;
    const nextMax =
      body.max_emails_per_hour === undefined
        ? existing.max_emails_per_hour
        : typeof body.max_emails_per_hour === "number" &&
            Number.isInteger(body.max_emails_per_hour) &&
            body.max_emails_per_hour >= 1 &&
            body.max_emails_per_hour <= 200
          ? body.max_emails_per_hour
          : null;

    if (!nextDirection || !nextModeration || !nextStatus || !nextMax) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid update fields.");
    }
    if (nextStatus === "active" && !existing.verified_at) {
      return jsonErr(
        c,
        409,
        "VERIFICATION_REQUIRED",
        "Channel must complete double opt-in verification before activation.",
      );
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE v11_room_email_channels
       SET direction = ?, moderation_mode = ?, status = ?, max_emails_per_hour = ?, updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(
        nextDirection,
        nextModeration,
        nextStatus,
        nextMax,
        nowIso,
        channelId,
        actor.orgId,
        actor.roomId,
      )
      .run();

    const domain = resolveEmailRoomsDomain(c.env as EmailRoomEnv);
    return c.json({
      channel: sanitizeChannelResponse(
        {
          ...existing,
          direction: nextDirection,
          moderation_mode: nextModeration,
          status: nextStatus,
          max_emails_per_hour: nextMax,
          updated_at: nowIso,
        },
        domain,
      ),
    });
  });

  app.delete("/orgs/:orgId/rooms/:roomId/email-channels/:channelId", gate, async (c) => {
    const actor = await authorizeEmailChannelManager(c, "agent.invite", true);
    if (actor instanceof Response) return actor;
    const channelId = c.req.param("channelId");
    const nowIso = new Date().toISOString();
    const res = await c.env.DB.prepare(
      `UPDATE v11_room_email_channels
       SET status = 'revoked',
           verification_token_hash = NULL,
           revoked_at = COALESCE(revoked_at, ?),
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND status != 'revoked'`,
    )
      .bind(nowIso, nowIso, channelId, actor.orgId, actor.roomId)
      .run();
    if (!res.meta.changes) {
      return jsonErr(c, 404, "NOT_FOUND", "Email channel not found.");
    }
    return c.json({ revoked: true, id: channelId });
  });
}
