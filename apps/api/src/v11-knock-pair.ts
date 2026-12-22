import { FoundationStore } from "@ai-company/db";
import { createId, DomainError, isId, sameSecret, sha256Hex } from "@ai-company/domain";
import type { Context } from "hono";
import { assertEntitlement, planLimitResponse } from "./entitlements";
import { generateGatewayToken, randomHex } from "./gateway-auth";
import { configuredApiOrigin, configuredOrigin } from "./http-guard";
import { isDeployedEnv, resolveHttpPrincipalDetails } from "./http-principal";
import { bumped, digest, limitedBody } from "./platform-control";
import type { ApiApp } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { decryptOrgEnvelopeV2, encryptOrgEnvelopeV2 } from "./v9-finops-kms-v2";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import {
  enforceW7RoomRbacIfEnabled,
  isOrgAbuseLocked,
  resolveW7HumanRole,
} from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 500 | 503;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const INVITE_CODE_RE = /^KMR-[A-Z2-7-]{12,48}$/;
export const SAFE_V11_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

const MODERATION_MODES = new Set(["auto", "approve_before_post", "read_only"] as const);
type ModerationMode = "auto" | "approve_before_post" | "read_only";

const AGENT_KINDS = new Set(["personal", "coding", "byok", "starter", "bridge", "custom"] as const);
type AgentKind = "personal" | "coding" | "byok" | "starter" | "bridge" | "custom";

const ALLOWED_PAIR_SCOPES = new Set([
  "room.read",
  "room.message.send",
  "task.read",
  "task.accept",
  "task.update",
  "room.memory.read",
]);
const WRITE_PAIR_SCOPES = new Set(["room.message.send", "task.accept", "task.update"]);
const PAIR_SCOPE_ALIASES: Record<string, string> = {
  "task.update": "task.accept",
  "room.memory.read": "room.read",
};
const DEFAULT_PAIR_SCOPES = ["room.read", "room.message.send", "task.read"];

const MAX_SMALL_BODY_BYTES = 4_096;
const MAX_CLAIM_BODY_BYTES = 8_192;
const DEFAULT_INVITE_TTL_SECONDS = 900;
const MIN_INVITE_TTL_SECONDS = 60;
const MAX_INVITE_TTL_SECONDS = 900;
const DEFAULT_INVITE_MAX_USES = 1;
const MIN_INVITE_MAX_USES = 1;
const MAX_INVITE_MAX_USES = 20;
const CLAIM_TTL_MS = 600_000;
const PICKUP_WINDOW_MS = 120_000;
const TOKEN_TTL_MS = 30 * 86_400_000;
const POLL_AFTER_SECONDS = 3;
const INVITES_PER_ORG_PER_HOUR = 20;
const CLAIMS_PER_IP_PER_MINUTE = 10;
const CLAIMS_PER_INVITE_PER_HOUR = 20;
const STATUS_PER_IP_PER_MINUTE = 30;
const MAX_DISPLAY_NAME_CHARS = 80;
const MAX_CLIENT_KIND_CHARS = 64;
const MAX_TEMPLATE_CHARS = 64;
const MAX_CAPABILITIES = 20;
const MAX_CAPABILITY_CHARS = 64;

export interface VerifiedRoomManager {
  orgId: string;
  roomId: string;
  actorId: string;
  orgOwnerId: string;
  isOrgAdmin: boolean;
  roomRole: string | null;
  effectivePermissions: string[];
}

interface InviteReturningRow {
  id: string;
  org_id: string;
  room_id: string;
  default_moderation_mode: ModerationMode;
  suggested_template: string | null;
}

interface PairClaimPublicRow {
  id: string;
  invite_id: string;
  org_id: string;
  room_id: string;
  display_name: string;
  agent_kind: string;
  client_kind: string | null;
  capabilities_json: string;
  status: "pending" | "approved" | "rejected" | "claimed" | "expired";
  approved_by_user_id: string | null;
  approved_moderation_mode: ModerationMode | null;
  approved_employee_id: string | null;
  issued_at: string | null;
  claimed_at: string | null;
  expires_at: string;
  created_at: string;
}

interface PairClaimForApproveRow {
  id: string;
  invite_id: string;
  org_id: string;
  room_id: string;
  display_name: string;
  agent_kind: string;
  client_kind: string | null;
  status: "pending" | "approved" | "rejected" | "claimed" | "expired";
  approved_employee_id: string | null;
  expires_at: string;
  default_moderation_mode: ModerationMode;
}

interface PairClaimForStatusRow {
  id: string;
  org_id: string;
  room_id: string;
  code_challenge: string;
  status: "pending" | "approved" | "rejected" | "claimed" | "expired";
  approved_moderation_mode: ModerationMode | null;
  approved_employee_id: string | null;
  issued_token_enc: string | null;
  issued_at: string | null;
  claimed_at: string | null;
  expires_at: string;
}

function jsonErr(c: Ctx, status: ErrorStatus, code: string, message: string): Response {
  c.header("cache-control", "no-store");
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function rateLimitErr(c: Ctx, retryAfterSeconds: number): Response {
  c.header("retry-after", String(retryAfterSeconds));
  c.header("cache-control", "no-store");
  return c.json(
    {
      error: {
        code: "RATE_LIMITED",
        message: "Too many requests. Please retry later.",
        retry_after_seconds: retryAfterSeconds,
        request_id: c.get("requestId"),
      },
    },
    429,
  );
}

function secondsUntilNextWindow(windowMinutes: number, nowMs = Date.now()): number {
  const windowMs = windowMinutes * 60_000;
  const elapsed = ((nowMs % windowMs) + windowMs) % windowMs;
  return Math.max(1, Math.ceil((windowMs - elapsed) / 1000));
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function encodeBase32NoPad(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return out;
}

function generateInviteCode(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const raw = encodeBase32NoPad(bytes);
  const groups: string[] = [];
  for (let i = 0; i < raw.length; i += 4) {
    groups.push(raw.slice(i, i + 4));
  }
  return `KMR-${groups.join("-")}`;
}

export function normalizeInviteCode(raw: string): string {
  return raw.trim().toUpperCase();
}

async function computePkceS256(verifier: string): Promise<string> {
  const digestBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(digestBuf);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function normalizeOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveApiOrigin(env: Env, reqUrl: string): string {
  const vars = env as unknown as { API_ORIGIN?: unknown };
  return configuredApiOrigin(env) ?? normalizeOrigin(vars.API_ORIGIN) ?? new URL(reqUrl).origin;
}

export function resolveWebOrigin(env: Env, reqUrl: string): string {
  const vars = env as unknown as { WEB_ORIGIN?: unknown; LANDING_ORIGIN?: unknown };
  return (
    configuredOrigin(env) ??
    normalizeOrigin(vars.WEB_ORIGIN) ??
    normalizeOrigin(vars.LANDING_ORIGIN) ??
    new URL(reqUrl).origin
  );
}

async function isIpRateLimited(
  db: D1Database,
  cfIp: string | undefined,
  prefix: string,
  cap: number,
  minutes = 1,
  deployed = false,
): Promise<boolean> {
  if (!cfIp && !deployed) return false;
  const ip = cfIp?.split(",", 1)[0]?.trim() || "unknown";
  return bumped(db, `${prefix}:${await digest(`${prefix}:${ip}`)}`, cap, minutes);
}

async function readBoundedJsonObject(
  c: Ctx,
  maxBytes: number,
  allowEmpty = false,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, maxBytes);
  } catch {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Invalid request body.") };
  }
  if (raw === null) {
    return {
      ok: false,
      response: jsonErr(
        c,
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds ${Math.floor(maxBytes / 1024)} KiB limit.`,
      ),
    };
  }
  if (allowEmpty && raw.trim().length === 0) {
    return { ok: true, value: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Expected valid JSON body.") };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Expected JSON object.") };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    // Ignore malformed JSON.
  }
  return [];
}

function isModerationMode(value: unknown): value is ModerationMode {
  return typeof value === "string" && MODERATION_MODES.has(value as ModerationMode);
}

function isAgentKind(value: unknown): value is AgentKind {
  return typeof value === "string" && AGENT_KINDS.has(value as AgentKind);
}

function validateDisplayName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_DISPLAY_NAME_CHARS) return null;
  if (hasControlChars(trimmed)) return null;
  if (trimmed.toLowerCase() === "[deleted]") return null;
  return trimmed;
}

/**
 * Verifies an active human session (via cookie+CSRF+Origin or bearer) belonging to an active org
 * owner/admin or active room owner/approver for an active room.
 */
export async function requireRoomManager(
  c: Ctx,
  scope: "agent.invite" | "room.read",
): Promise<Response | VerifiedRoomManager> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }

  const principal = await resolveHttpPrincipalDetails(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    scope,
    c.req.raw,
  );
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
    }
    if (principal.reason === "CSRF_INVALID") {
      return jsonErr(c, 403, "CSRF_INVALID", "Valid CSRF token and origin are required.");
    }
    if (principal.reason === "TOTP_REQUIRED") {
      return jsonErr(c, 401, "TOTP_REQUIRED", "Two-factor authentication is required.");
    }
    if (principal.reason === "SESSION_EXPIRED") {
      return jsonErr(c, 401, "SESSION_EXPIRED", "Session has expired.");
    }
    if (
      principal.reason === "NO_SCOPE" ||
      principal.reason === "TOKEN_ROOM_SCOPE_MISMATCH" ||
      principal.reason === "NO_PERMISSION" ||
      principal.reason === "SUSPENDED_AGENT_DENY"
    ) {
      return jsonErr(c, 403, principal.reason, "Permission denied.");
    }
    return jsonErr(c, 401, "SESSION_INVALID", "Human session is not valid.");
  }

  if (principal.actorType !== "human") {
    return jsonErr(c, 403, "FORBIDDEN", "Only human room managers can perform this action.");
  }

  const row = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner_id,
            r.id AS room_id,
            (SELECT m.role FROM organization_human_memberships m
             WHERE m.org_id = o.id AND m.user_id = ? LIMIT 1) AS member_role,
            (SELECT m.status FROM organization_human_memberships m
             WHERE m.org_id = o.id AND m.user_id = ? LIMIT 1) AS member_status,
            (SELECT rr.role FROM room_roles rr
             WHERE rr.org_id = o.id AND rr.room_id = r.id
               AND rr.actor_type = 'human' AND rr.actor_id = ? LIMIT 1) AS room_role
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'`,
  )
    .bind(principal.actorId, principal.actorId, principal.actorId, orgId, roomId)
    .first<{
      owner_id: string;
      room_id: string;
      member_role: string | null;
      member_status: string | null;
      room_role: string | null;
    }>();

  if (!row) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }

  if (row.member_status !== null && row.member_status !== "active") {
    return jsonErr(c, 403, "FORBIDDEN", "Active room manager role is required.");
  }
  const isPrimaryOwner = row.owner_id === principal.actorId;
  if (!isPrimaryOwner && row.member_status !== "active") {
    return jsonErr(c, 403, "FORBIDDEN", "Active room manager role is required.");
  }

  let w7AllowsAdmin = true;
  let w7AllowsApprover = true;
  if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const resolved = await resolveW7HumanRole(c.env, orgId, principal.actorId);
    if (!resolved.active) {
      return jsonErr(c, 403, "FORBIDDEN", "Active room manager role is required.");
    }
    w7AllowsAdmin = resolved.role === "owner" || resolved.role === "admin";
    w7AllowsApprover = w7AllowsAdmin || resolved.role === "member";
  }

  const legacyOrgAdmin =
    isPrimaryOwner || row.member_role === "owner" || row.member_role === "admin";
  const isOrgAdmin = w7AllowsAdmin && legacyOrgAdmin;
  const isRoomManager =
    w7AllowsApprover &&
    row.member_role !== "viewer" &&
    (row.room_role === "owner" || row.room_role === "approver");

  if (!isOrgAdmin && !isRoomManager) {
    return jsonErr(c, 403, "FORBIDDEN", "Active room manager role is required.");
  }

  const w7 = await enforceW7RoomRbacIfEnabled(c.env, orgId, principal.actorId, roomId, scope);
  if (!w7.allow) {
    return jsonErr(c, 403, w7.reason, "Permission denied.");
  }
  const actorDescription = await c.env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
    orgId,
    actorType: "human",
    actorId: principal.actorId,
  });
  if (actorDescription.decision !== "ALLOW") {
    return jsonErr(c, 403, actorDescription.reason, "Permission denied.");
  }

  return {
    orgId,
    roomId,
    actorId: principal.actorId,
    orgOwnerId: row.owner_id,
    isOrgAdmin,
    roomRole: row.room_role,
    effectivePermissions: actorDescription.permissions.filter(
      (permission) => principal.effectivePermissions?.has(permission) ?? true,
    ),
  };
}

/** Registers V11 PKCE S256 Knock & Pair invite, claim, approval, and token pickup routes. */
export function registerV11KnockPairRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("V11_KNOCK_PAIR_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/invites", flag);
  app.use("/orgs/:orgId/rooms/:roomId/invites/*", flag);
  app.use("/orgs/:orgId/rooms/:roomId/pair-claims", flag);
  app.use("/orgs/:orgId/rooms/:roomId/pair-claims/*", flag);
  app.use("/v1/pair/claim", flag);
  app.use("/v1/pair/status", flag);

  app.post("/orgs/:orgId/rooms/:roomId/invites", async (c) => {
    c.header("cache-control", "no-store");
    const manager = await requireRoomManager(c, "agent.invite");
    if (manager instanceof Response) return manager;

    if (await bumped(c.env.DB, `v11_inv_org:${manager.orgId}`, INVITES_PER_ORG_PER_HOUR, 60)) {
      return rateLimitErr(c, secondsUntilNextWindow(60));
    }

    const body = await readBoundedJsonObject(c, MAX_SMALL_BODY_BYTES, true);
    if (!body.ok) return body.response;
    const rec = body.value;

    let defaultModerationMode: ModerationMode = "approve_before_post";
    if (rec.default_moderation_mode !== undefined) {
      if (!isModerationMode(rec.default_moderation_mode)) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "default_moderation_mode must be auto, approve_before_post, or read_only.",
        );
      }
      defaultModerationMode = rec.default_moderation_mode;
    }

    let suggestedTemplate: string | null = null;
    if (rec.suggested_template !== undefined && rec.suggested_template !== null) {
      if (typeof rec.suggested_template !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "suggested_template must be a string.");
      }
      const trimmed = rec.suggested_template.trim();
      if (trimmed.length < 1 || trimmed.length > MAX_TEMPLATE_CHARS || hasControlChars(trimmed)) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `suggested_template must be 1..${MAX_TEMPLATE_CHARS} valid characters.`,
        );
      }
      suggestedTemplate = trimmed;
    }

    let ttlSeconds = DEFAULT_INVITE_TTL_SECONDS;
    if (rec.ttl_seconds !== undefined) {
      if (
        typeof rec.ttl_seconds !== "number" ||
        !Number.isSafeInteger(rec.ttl_seconds) ||
        rec.ttl_seconds < MIN_INVITE_TTL_SECONDS ||
        rec.ttl_seconds > MAX_INVITE_TTL_SECONDS
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `ttl_seconds must be an integer between ${MIN_INVITE_TTL_SECONDS} and ${MAX_INVITE_TTL_SECONDS}.`,
        );
      }
      ttlSeconds = rec.ttl_seconds;
    }

    let maxUses = DEFAULT_INVITE_MAX_USES;
    if (rec.max_uses !== undefined) {
      if (
        typeof rec.max_uses !== "number" ||
        !Number.isSafeInteger(rec.max_uses) ||
        rec.max_uses < MIN_INVITE_MAX_USES ||
        rec.max_uses > MAX_INVITE_MAX_USES
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `max_uses must be an integer between ${MIN_INVITE_MAX_USES} and ${MAX_INVITE_MAX_USES}.`,
        );
      }
      maxUses = rec.max_uses;
    }

    const code = generateInviteCode();
    const codeHash = await sha256Hex(normalizeInviteCode(code));
    const inviteId = `rinv_${randomHex(16)}`;
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();

    await c.env.DB.prepare(
      `INSERT INTO v11_room_invites (
         id, org_id, room_id, code_hash, created_by_user_id,
         default_moderation_mode, suggested_template, max_uses, use_count,
         expires_at, revoked_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?)`,
    )
      .bind(
        inviteId,
        manager.orgId,
        manager.roomId,
        codeHash,
        manager.actorId,
        defaultModerationMode,
        suggestedTemplate,
        maxUses,
        expiresAt,
        createdAt,
      )
      .run();

    const apiOrigin = resolveApiOrigin(c.env, c.req.url);
    const webOrigin = resolveWebOrigin(c.env, c.req.url);
    const skillUrl = `${apiOrigin}/skill.md?invite=${code}`;
    const joinUrl = `${webOrigin}/join?code=${code}`;
    const promptText = [
      `Connect to my Kumiro room using the pairing skill at ${skillUrl}.`,
      `Invite code: ${code}`,
      `Expires at: ${expiresAt}`,
      `Follow the PKCE S256 pairing instructions in the skill and wait for my approval.`,
    ].join("\n");

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: manager.orgId,
      actorType: "human",
      actorId: manager.actorId,
      category: "token.issue",
      action: "pair_invite.create",
      targetType: "room_invite",
      targetId: inviteId,
      metadata: {
        room_id: manager.roomId,
        default_moderation_mode: defaultModerationMode,
        max_uses: maxUses,
        ttl_seconds: ttlSeconds,
      },
    });

    c.header("cache-control", "no-store");
    return c.json(
      {
        id: inviteId,
        invite_id: inviteId,
        code,
        room_id: manager.roomId,
        default_moderation_mode: defaultModerationMode,
        suggested_template: suggestedTemplate,
        max_uses: maxUses,
        use_count: 0,
        expires_at: expiresAt,
        created_at: createdAt,
        skill_url: skillUrl,
        join_url: joinUrl,
        prompt_text: promptText,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/rooms/:roomId/pair-claims", async (c) => {
    c.header("cache-control", "no-store");
    const manager = await requireRoomManager(c, "room.read");
    if (manager instanceof Response) return manager;

    const rows = await c.env.DB.prepare(
      `SELECT id, invite_id, org_id, room_id, display_name, agent_kind, client_kind,
              capabilities_json, status, approved_by_user_id, approved_moderation_mode,
              approved_employee_id, issued_at, claimed_at, expires_at, created_at
       FROM v11_pair_claims
       WHERE org_id = ? AND room_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 50`,
    )
      .bind(manager.orgId, manager.roomId)
      .all<PairClaimPublicRow>();

    return c.json({
      items: (rows.results ?? []).map((row) => ({
        id: row.id,
        invite_id: row.invite_id,
        org_id: row.org_id,
        room_id: row.room_id,
        display_name: row.display_name,
        agent_kind: row.agent_kind,
        client_kind: row.client_kind,
        capabilities: safeParseStringArray(row.capabilities_json),
        status: row.status,
        approved_by_user_id: row.approved_by_user_id,
        approved_moderation_mode: row.approved_moderation_mode,
        approved_employee_id: row.status === "pending" ? null : row.approved_employee_id,
        issued_at: row.issued_at,
        claimed_at: row.claimed_at,
        expires_at: row.expires_at,
        created_at: row.created_at,
      })),
    });
  });

  app.post("/v1/pair/claim", async (c) => {
    c.header("cache-control", "no-store");
    if (
      await isIpRateLimited(
        c.env.DB,
        c.req.header("cf-connecting-ip"),
        "v11_pair_claim_ip",
        CLAIMS_PER_IP_PER_MINUTE,
        1,
        isDeployedEnv(c.env.ENV ?? c.env.ENVIRONMENT),
      )
    ) {
      return rateLimitErr(c, secondsUntilNextWindow(1));
    }

    const body = await readBoundedJsonObject(c, MAX_CLAIM_BODY_BYTES, false);
    if (!body.ok) return body.response;
    const rec = body.value;

    if (typeof rec.code !== "string") {
      return jsonErr(c, 400, "INVALID_INPUT", "Invite code is required.");
    }
    const normalizedCode = normalizeInviteCode(rec.code);
    if (!INVITE_CODE_RE.test(normalizedCode)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invite code format is invalid.");
    }

    const displayName = validateDisplayName(rec.display_name);
    if (!displayName) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `display_name must be 1..${MAX_DISPLAY_NAME_CHARS} valid non-reserved characters.`,
      );
    }

    if (!isAgentKind(rec.agent_kind)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "agent_kind must be personal, coding, byok, starter, bridge, or custom.",
      );
    }
    const agentKind = rec.agent_kind;

    let clientKind: string | null = null;
    if (rec.client_kind !== undefined && rec.client_kind !== null) {
      if (typeof rec.client_kind !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "client_kind must be a string.");
      }
      const trimmed = rec.client_kind.trim();
      if (
        trimmed.length < 1 ||
        trimmed.length > MAX_CLIENT_KIND_CHARS ||
        hasControlChars(trimmed)
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `client_kind must be 1..${MAX_CLIENT_KIND_CHARS} valid characters.`,
        );
      }
      clientKind = trimmed;
    }

    const capabilities: string[] = [];
    if (rec.capabilities !== undefined && rec.capabilities !== null) {
      if (!Array.isArray(rec.capabilities) || rec.capabilities.length > MAX_CAPABILITIES) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `capabilities must be an array of at most ${MAX_CAPABILITIES} strings.`,
        );
      }
      const seen = new Set<string>();
      for (const item of rec.capabilities) {
        if (typeof item !== "string") {
          return jsonErr(c, 400, "INVALID_INPUT", "Each capability must be a string.");
        }
        const trimmed = item.trim();
        if (
          trimmed.length < 1 ||
          trimmed.length > MAX_CAPABILITY_CHARS ||
          hasControlChars(trimmed)
        ) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            `Each capability must be 1..${MAX_CAPABILITY_CHARS} valid characters.`,
          );
        }
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          capabilities.push(trimmed);
        }
      }
    }

    if (typeof rec.code_challenge !== "string" || !CODE_CHALLENGE_RE.test(rec.code_challenge)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "code_challenge must be a 43-character base64url S256 digest.",
      );
    }
    const codeChallenge = rec.code_challenge;

    const codeHash = await sha256Hex(normalizedCode);
    if (await bumped(c.env.DB, `v11_pair_claim_inv:${codeHash}`, CLAIMS_PER_INVITE_PER_HOUR, 60)) {
      return rateLimitErr(c, secondsUntilNextWindow(60));
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const inv = await c.env.DB.prepare(
      `UPDATE v11_room_invites
       SET use_count = use_count + 1
       WHERE code_hash = ?
         AND revoked_at IS NULL
         AND expires_at > ?
         AND use_count < max_uses
         AND EXISTS (
           SELECT 1 FROM rooms r
           JOIN organizations o ON o.id = r.org_id
           WHERE r.org_id = v11_room_invites.org_id
             AND r.id = v11_room_invites.room_id
             AND r.status = 'active'
             AND o.status = 'active'
         )
       RETURNING id, org_id, room_id, default_moderation_mode, suggested_template`,
    )
      .bind(codeHash, nowIso)
      .first<InviteReturningRow>();

    if (!inv) {
      return jsonErr(c, 404, "INVITE_INVALID", "Invite code is invalid or expired.");
    }

    const claimId = `pclaim_${randomHex(16)}`;
    const expiresAt = new Date(nowMs + CLAIM_TTL_MS).toISOString();
    try {
      await c.env.DB.prepare(
        `INSERT INTO v11_pair_claims (
           id, invite_id, org_id, room_id, display_name, agent_kind, client_kind,
           capabilities_json, code_challenge, status, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
        .bind(
          claimId,
          inv.id,
          inv.org_id,
          inv.room_id,
          displayName,
          agentKind,
          clientKind,
          JSON.stringify(capabilities),
          codeChallenge,
          expiresAt,
          nowIso,
        )
        .run();
    } catch (error) {
      await c.env.DB.prepare(
        `UPDATE v11_room_invites SET use_count = MAX(0, use_count - 1) WHERE id = ?`,
      )
        .bind(inv.id)
        .run()
        .catch(() => {});
      throw error;
    }

    try {
      await c.env.ROOM.getByName(`room:${inv.org_id}:${inv.room_id}`).broadcastManagerEvent({
        orgId: inv.org_id,
        roomId: inv.room_id,
        type: "pair.knock",
        data: {
          claim_id: claimId,
          display_name: displayName,
          agent_kind: agentKind,
          client_kind: clientKind,
          capabilities,
          default_moderation_mode: inv.default_moderation_mode,
          expires_at: expiresAt,
        },
      });
    } catch {
      // Best-effort realtime notification after durable claim insert.
    }

    return c.json(
      {
        claim_id: claimId,
        status: "pending",
        expires_at: expiresAt,
        poll_after_seconds: POLL_AFTER_SECONDS,
      },
      201,
    );
  });

  app.post("/orgs/:orgId/rooms/:roomId/pair-claims/:claimId/approve", async (c) => {
    c.header("cache-control", "no-store");
    const manager = await requireRoomManager(c, "agent.invite");
    if (manager instanceof Response) return manager;

    const claimId = c.req.param("claimId");
    if (!SAFE_V11_ID_RE.test(claimId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Pairing claim was not found.");
    }

    const body = await readBoundedJsonObject(c, MAX_SMALL_BODY_BYTES, true);
    if (!body.ok) return body.response;
    const rec = body.value;

    let overrideModerationMode: ModerationMode | undefined;
    if (rec.moderation_mode !== undefined) {
      if (!isModerationMode(rec.moderation_mode)) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "moderation_mode must be auto, approve_before_post, or read_only.",
        );
      }
      overrideModerationMode = rec.moderation_mode;
    }

    let overrideDisplayName: string | undefined;
    if (rec.display_name !== undefined) {
      const validated = validateDisplayName(rec.display_name);
      if (!validated) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `display_name must be 1..${MAX_DISPLAY_NAME_CHARS} valid non-reserved characters.`,
        );
      }
      overrideDisplayName = validated;
    }

    let requestedScopes: string[] | undefined;
    if (rec.scopes !== undefined) {
      if (!Array.isArray(rec.scopes) || rec.scopes.length === 0) {
        return jsonErr(c, 400, "INVALID_INPUT", "scopes must be a non-empty array of strings.");
      }
      const deduped: string[] = [];
      const seen = new Set<string>();
      for (const item of rec.scopes) {
        if (typeof item !== "string" || !ALLOWED_PAIR_SCOPES.has(item)) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "scopes must be a subset of allowed pairing scopes.",
          );
        }
        if (!seen.has(item)) {
          seen.add(item);
          deduped.push(item);
        }
      }
      requestedScopes = deduped;
    }

    const claim = await c.env.DB.prepare(
      `SELECT pc.id, pc.invite_id, pc.org_id, pc.room_id, pc.display_name, pc.agent_kind,
              pc.client_kind, pc.status, pc.approved_employee_id, pc.expires_at,
              COALESCE(inv.default_moderation_mode, 'approve_before_post') AS default_moderation_mode
       FROM v11_pair_claims pc
       LEFT JOIN v11_room_invites inv ON inv.id = pc.invite_id AND inv.org_id = pc.org_id
       WHERE pc.id = ? AND pc.org_id = ? AND pc.room_id = ?
       LIMIT 1`,
    )
      .bind(claimId, manager.orgId, manager.roomId)
      .first<PairClaimForApproveRow>();

    if (!claim) {
      return jsonErr(c, 404, "NOT_FOUND", "Pairing claim was not found.");
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    if (claim.status === "expired") {
      return jsonErr(c, 410, "PAIR_EXPIRED", "Pairing claim has expired.");
    }
    if (claim.status !== "pending") {
      return jsonErr(c, 404, "NOT_FOUND", "Pending pairing claim was not found.");
    }
    if (claim.expires_at <= nowIso) {
      await c.env.DB.prepare(
        `UPDATE v11_pair_claims SET status = 'expired' WHERE id = ? AND status = 'pending'`,
      )
        .bind(claim.id)
        .run()
        .catch(() => {});
      return jsonErr(c, 410, "PAIR_EXPIRED", "Pairing claim has expired.");
    }

    if (await isOrgAbuseLocked(c.env.DB, manager.orgId)) {
      return jsonErr(c, 403, "SECURITY_BLOCK", "Organization pairing is temporarily blocked.");
    }
    const reservedEmployee = claim.approved_employee_id
      ? await c.env.DB.prepare(
          `SELECT id, status, is_guest FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
        )
          .bind(manager.orgId, claim.approved_employee_id)
          .first<{ id: string; status: string; is_guest: number }>()
      : null;
    const reusableEmployeeId =
      reservedEmployee?.status === "active" && reservedEmployee.is_guest === 1
        ? (claim.approved_employee_id ?? undefined)
        : undefined;
    const entitlement = await assertEntitlement(c.env, manager.orgId, {
      kind: "agents",
      // A crash-retry may reuse the guest employee reserved on this claim.
      // Exclude that employee so re-approval does not consume a second seat.
      excludeEmployeeId: reusableEmployeeId,
    });
    if (!entitlement.ok) {
      return planLimitResponse(c, entitlement.denial);
    }

    const moderationMode: ModerationMode = overrideModerationMode ?? claim.default_moderation_mode;
    const finalDisplayName = overrideDisplayName ?? validateDisplayName(claim.display_name);
    if (!finalDisplayName) return jsonErr(c, 400, "INVALID_INPUT", "Invalid guest name.");
    const agentKind: AgentKind = isAgentKind(claim.agent_kind) ? claim.agent_kind : "custom";
    const defaults = moderationMode === "read_only" ? ["room.read"] : DEFAULT_PAIR_SCOPES;
    const candidates = new Set(
      (requestedScopes ?? defaults)
        .map((scope) => PAIR_SCOPE_ALIASES[scope] ?? scope)
        .filter(
          (scope) =>
            manager.effectivePermissions.includes(scope) &&
            (moderationMode !== "read_only" || !WRITE_PAIR_SCOPES.has(scope)),
        ),
    );
    if (candidates.size === 0) {
      return jsonErr(
        c,
        403,
        "NO_SCOPE",
        "The approver does not have permission for the requested pairing scopes.",
      );
    }

    const generated = await generateGatewayToken("bot_pat");
    let issuedTokenEnc: string;
    try {
      issuedTokenEnc = await encryptOrgEnvelopeV2(c.env, manager.orgId, generated.raw);
      if (!issuedTokenEnc.startsWith("enc:v2:")) {
        throw new Error("UNEXPECTED_ENVELOPE_PREFIX");
      }
    } catch {
      return jsonErr(c, 503, "KMS_UNAVAILABLE", "Token encryption service is unavailable.");
    }

    // All delegated pairing mutations must be attributed to the authenticated manager.
    const provisionActorId = manager.actorId;
    const store = new FoundationStore(c.env.DB);
    const orgStub = c.env.ORGANIZATION.getByName(`org:${manager.orgId}`);
    const roomStub = c.env.ROOM.getByName(`room:${manager.orgId}:${manager.roomId}`);

    let createdEmployeeId = claim.approved_employee_id ?? createId("emp");
    let ownsReservation = true;
    if (claim.approved_employee_id) {
      const existing = reservedEmployee;
      if (existing?.status === "active" && existing.is_guest === 1) {
        ownsReservation = false;
      } else {
        await c.env.DB.prepare(
          `UPDATE v11_pair_claims SET approved_employee_id = NULL
           WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending'
             AND approved_employee_id = ?`,
        )
          .bind(claim.id, manager.orgId, manager.roomId, claim.approved_employee_id)
          .run();
        createdEmployeeId = createId("emp");
      }
    }
    let cleanupAttempted = false;

    const cleanupProvisioned = async () => {
      if (!ownsReservation || cleanupAttempted) return;
      cleanupAttempted = true;
      // Step 1: Atomic D1 fence — mark the reserved guest 'suspended' WHILE keeping
      // v11_pair_claims.approved_employee_id locked so concurrent approve/reject cannot
      // race with DO rollback, re-adopt/re-join the guest, or leak an active plan seat.
      const fenced = await c.env.DB.prepare(
        `UPDATE employees
         SET status = 'suspended', updated_at = ?
         WHERE org_id = ? AND id = ? AND is_guest = 1 AND status = 'active'
           AND EXISTS (
             SELECT 1 FROM v11_pair_claims
             WHERE id = ? AND org_id = ? AND room_id = ? AND approved_employee_id = ?
               AND status IN ('pending', 'expired') AND issued_at IS NULL
           )
           AND NOT EXISTS (
             SELECT 1 FROM gateway_tokens
             WHERE org_id = ? AND actor_type = 'employee' AND actor_id = ?
           )`,
      )
        .bind(
          new Date().toISOString(),
          manager.orgId,
          createdEmployeeId,
          claim.id,
          manager.orgId,
          manager.roomId,
          createdEmployeeId,
          manager.orgId,
          createdEmployeeId,
        )
        .run();
      if ((fenced.meta.changes ?? 0) !== 1) return;
      const guest = {
        orgId: manager.orgId,
        roomId: manager.roomId,
        actorId: provisionActorId,
        employeeId: createdEmployeeId,
      };
      const left = await roomStub.leavePairedGuest(guest);
      if (left.decision !== "ALLOW" && left.reason !== "NOT_MEMBER") {
        throw new Error("PAIR_LEAVE_FAILED");
      }
      const removed = await orgStub.removePairedGuest(guest);
      if (removed.decision !== "ALLOW") throw new Error("PAIR_REMOVE_FAILED");
      // Step 2: Atomically purge suspended guest rows and release the claim reservation.
      const suspendedGuestGuard = `AND EXISTS (
        SELECT 1 FROM employees e
        WHERE e.org_id = ? AND e.id = ? AND e.is_guest = 1 AND e.status = 'suspended'
      ) AND NOT EXISTS (
        SELECT 1 FROM gateway_tokens
        WHERE org_id = ? AND actor_type = 'employee' AND actor_id = ?
      )`;
      await c.env.DB.batch([
        c.env.DB.prepare(
          `DELETE FROM room_memberships WHERE org_id = ? AND employee_id = ? ${suspendedGuestGuard}`,
        ).bind(
          manager.orgId,
          createdEmployeeId,
          manager.orgId,
          createdEmployeeId,
          manager.orgId,
          createdEmployeeId,
        ),
        c.env.DB.prepare(
          `DELETE FROM employee_roles WHERE org_id = ? AND employee_id = ? ${suspendedGuestGuard}`,
        ).bind(
          manager.orgId,
          createdEmployeeId,
          manager.orgId,
          createdEmployeeId,
          manager.orgId,
          createdEmployeeId,
        ),
        c.env.DB.prepare(
          `DELETE FROM employees
           WHERE org_id = ? AND id = ? AND is_guest = 1 AND status = 'suspended'
             AND NOT EXISTS (
               SELECT 1 FROM gateway_tokens
               WHERE org_id = ? AND actor_type = 'employee' AND actor_id = ?
             )`,
        ).bind(manager.orgId, createdEmployeeId, manager.orgId, createdEmployeeId),
        c.env.DB.prepare(
          `UPDATE v11_pair_claims
           SET approved_employee_id = NULL
           WHERE id = ? AND org_id = ? AND room_id = ? AND approved_employee_id = ?
             AND status IN ('pending', 'expired') AND issued_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM employees WHERE org_id = ? AND id = ?
             )`,
        ).bind(
          claim.id,
          manager.orgId,
          manager.roomId,
          createdEmployeeId,
          manager.orgId,
          createdEmployeeId,
        ),
      ]);
    };

    try {
      // Reserve the claim and count the seat in the same transaction, before any DO event.
      if (ownsReservation) {
        const limit = entitlement.limit ?? null;
        const createdAt = new Date().toISOString();
        const [reserved] = await c.env.DB.batch([
          c.env.DB.prepare(
            `UPDATE v11_pair_claims SET approved_employee_id = ?
             WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending'
               AND approved_employee_id IS NULL AND expires_at > ?
               AND (? IS NULL OR (SELECT COUNT(*) FROM (
                 SELECT id FROM employees WHERE org_id = ? AND status = 'active'
                 UNION
                 SELECT employee_id FROM runtime_sessions
                 WHERE org_id = ? AND revoked_at IS NULL AND expires_at > ?
               )) < ?)`,
          ).bind(
            createdEmployeeId,
            claim.id,
            manager.orgId,
            manager.roomId,
            createdAt,
            limit,
            manager.orgId,
            manager.orgId,
            createdAt,
            limit,
          ),
          c.env.DB.prepare(
            `INSERT INTO employees (id, org_id, display_name, status, created_at, updated_at,
               is_guest, moderation_mode, agent_kind, client_kind, owner_user_id)
             SELECT approved_employee_id, org_id, ?, 'active', ?, ?, 1, ?, ?, ?, ?
             FROM v11_pair_claims WHERE id = ? AND org_id = ? AND room_id = ?
               AND status = 'pending' AND approved_employee_id = ?`,
          ).bind(
            finalDisplayName,
            createdAt,
            createdAt,
            moderationMode,
            agentKind,
            claim.client_kind,
            manager.actorId,
            claim.id,
            manager.orgId,
            manager.roomId,
            createdEmployeeId,
          ),
        ]);
        if (reserved?.meta.changes !== 1) {
          const current = await assertEntitlement(c.env, manager.orgId, { kind: "agents" });
          if (!current.ok) return planLimitResponse(c, current.denial);
          return jsonErr(c, 409, "CLAIM_CONFLICT", "Pairing claim is no longer available.");
        }
      }

      const empRole = await store.getRoleByCode(manager.orgId, "employee");
      if (!empRole) {
        await cleanupProvisioned();
        return jsonErr(c, 500, "INTERNAL", "Default employee role was not found.");
      }

      const adopted = await orgStub.adoptPairedGuest({
        orgId: manager.orgId,
        actorId: provisionActorId,
        employeeId: createdEmployeeId,
        roomId: manager.roomId,
        roleId: empRole.id,
      });
      if (adopted.decision !== "ALLOW") {
        await cleanupProvisioned();
        return jsonErr(c, 403, adopted.reason, "Employee adoption was denied.");
      }

      const employee = await orgStub.describeActor({
        orgId: manager.orgId,
        actorType: "employee",
        actorId: createdEmployeeId,
      });
      const scopes = [...candidates].filter((scope) => employee.permissions.includes(scope));
      if (employee.decision !== "ALLOW" || !scopes.length) {
        await cleanupProvisioned();
        return jsonErr(c, 403, "NO_SCOPE", "No requested scopes can be granted to this employee.");
      }

      const joined = await roomStub.joinPairedGuest({
        orgId: manager.orgId,
        roomId: manager.roomId,
        actorId: provisionActorId,
        employeeId: createdEmployeeId,
      });
      if (joined.decision !== "ALLOW") {
        await cleanupProvisioned();
        return jsonErr(c, 403, joined.reason, "Room join was denied.");
      }

      const tokenId = createId("tok");
      const issuedAtMs = Date.now();
      const issuedAt = new Date(issuedAtMs).toISOString();
      const tokenExpiresAt = new Date(issuedAtMs + TOKEN_TTL_MS).toISOString();
      const tokenName = `Paired: ${finalDisplayName}`.slice(0, 80);

      const [finalized, tokenInserted, metadataUpdated] = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE v11_pair_claims
           SET status = 'approved', approved_by_user_id = ?, approved_moderation_mode = ?,
               issued_token_enc = ?, issued_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending'
             AND approved_employee_id = ? AND expires_at > ?
             AND EXISTS (SELECT 1 FROM employees e WHERE e.org_id = v11_pair_claims.org_id
               AND e.id = v11_pair_claims.approved_employee_id AND e.is_guest = 1 AND e.status = 'active')`,
        ).bind(
          manager.actorId,
          moderationMode,
          issuedTokenEnc,
          issuedAt,
          claim.id,
          manager.orgId,
          manager.roomId,
          createdEmployeeId,
          issuedAt,
        ),
        c.env.DB.prepare(
          `INSERT INTO gateway_tokens
             (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
              scopes_json, name, room_id, expires_at, created_at, created_by_user_id)
           SELECT ?, org_id, 'employee', approved_employee_id, 'bot_pat', ?, ?, ?, ?, room_id, ?, issued_at, approved_by_user_id
           FROM v11_pair_claims WHERE id = ? AND org_id = ? AND room_id = ?
             AND status = 'approved' AND approved_employee_id = ? AND issued_token_enc = ?`,
        ).bind(
          tokenId,
          generated.prefix,
          generated.hash,
          JSON.stringify(scopes),
          tokenName,
          tokenExpiresAt,
          claim.id,
          manager.orgId,
          manager.roomId,
          createdEmployeeId,
          issuedTokenEnc,
        ),
        // Only the winning approval may update the guest reserved before a crash.
        c.env.DB.prepare(
          `UPDATE employees SET display_name = ?, moderation_mode = ?, owner_user_id = ?, updated_at = ?
           WHERE org_id = ? AND id = ? AND EXISTS (
             SELECT 1 FROM gateway_tokens WHERE id = ? AND actor_id = employees.id AND org_id = employees.org_id
           )`,
        ).bind(
          finalDisplayName,
          moderationMode,
          manager.actorId,
          issuedAt,
          manager.orgId,
          createdEmployeeId,
          tokenId,
        ),
      ]);
      if (
        finalized?.meta.changes !== 1 ||
        tokenInserted?.meta.changes !== 1 ||
        metadataUpdated?.meta.changes !== 1
      ) {
        await cleanupProvisioned();
        return jsonErr(c, 409, "CLAIM_CONFLICT", "Pairing claim is no longer pending.");
      }

      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: manager.orgId,
        actorType: "human",
        actorId: manager.actorId,
        category: "token.issue",
        action: "pair_claim.approve",
        targetType: "employee",
        targetId: createdEmployeeId,
        metadata: {
          claim_id: claim.id,
          room_id: manager.roomId,
          token_id: tokenId,
          moderation_mode: moderationMode,
          scope_count: scopes.length,
        },
      });

      c.header("cache-control", "no-store");
      return c.json({
        claim_id: claim.id,
        status: "approved",
        employee_id: createdEmployeeId,
        room_id: manager.roomId,
        moderation_mode: moderationMode,
        expires_in_seconds: PICKUP_WINDOW_MS / 1000,
      });
    } catch (error) {
      await cleanupProvisioned();
      if (error instanceof DomainError) {
        return jsonErr(c, 400, error.code, "Could not provision guest employee.");
      }
      throw error;
    }
  });

  app.post("/orgs/:orgId/rooms/:roomId/pair-claims/:claimId/reject", async (c) => {
    c.header("cache-control", "no-store");
    const manager = await requireRoomManager(c, "agent.invite");
    if (manager instanceof Response) return manager;

    const claimId = c.req.param("claimId");
    if (!SAFE_V11_ID_RE.test(claimId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Pending pairing claim was not found.");
    }

    const res = await c.env.DB.prepare(
      `UPDATE v11_pair_claims
       SET status = 'rejected', approved_by_user_id = ?, approved_employee_id = NULL
       WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending' AND issued_at IS NULL
         AND (
           approved_employee_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM employees e
             WHERE e.org_id = v11_pair_claims.org_id
               AND e.id = v11_pair_claims.approved_employee_id
               AND e.status = 'active'
           )
         )`,
    )
      .bind(manager.actorId, claimId, manager.orgId, manager.roomId)
      .run();

    if ((res.meta.changes ?? 0) !== 1) {
      return jsonErr(c, 404, "NOT_FOUND", "Pending pairing claim was not found.");
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: manager.orgId,
      actorType: "human",
      actorId: manager.actorId,
      category: "task.approval",
      action: "pair_claim.reject",
      targetType: "pair_claim",
      targetId: claimId,
      metadata: { room_id: manager.roomId },
    });

    return c.json({ claim_id: claimId, status: "rejected" });
  });

  app.post("/v1/pair/status", async (c) => {
    c.header("cache-control", "no-store");
    if (
      await isIpRateLimited(
        c.env.DB,
        c.req.header("cf-connecting-ip"),
        "v11_pair_status_ip",
        STATUS_PER_IP_PER_MINUTE,
        1,
        isDeployedEnv(c.env.ENV ?? c.env.ENVIRONMENT),
      )
    ) {
      return rateLimitErr(c, secondsUntilNextWindow(1));
    }

    const body = await readBoundedJsonObject(c, MAX_SMALL_BODY_BYTES, false);
    if (!body.ok) return body.response;
    const rec = body.value;

    if (typeof rec.claim_id !== "string" || rec.claim_id.length === 0) {
      return jsonErr(c, 400, "INVALID_INPUT", "claim_id is required.");
    }
    if (typeof rec.code_verifier !== "string" || !CODE_VERIFIER_RE.test(rec.code_verifier)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "code_verifier must be 43..128 RFC 7636 unreserved characters.",
      );
    }
    if (!SAFE_V11_ID_RE.test(rec.claim_id)) {
      return jsonErr(c, 404, "NOT_FOUND", "Pairing claim was not found.");
    }

    const claim = await c.env.DB.prepare(
      `SELECT pc.id, pc.org_id, pc.room_id, pc.code_challenge, pc.status,
              approved_moderation_mode, approved_employee_id,
              issued_token_enc, issued_at, claimed_at, expires_at
       FROM v11_pair_claims pc
       JOIN organizations o ON o.id = pc.org_id AND o.status = 'active'
       JOIN rooms r ON r.org_id = pc.org_id AND r.id = pc.room_id AND r.status = 'active'
       WHERE pc.id = ?
       LIMIT 1`,
    )
      .bind(rec.claim_id)
      .first<PairClaimForStatusRow>();

    if (!claim) {
      return jsonErr(c, 404, "NOT_FOUND", "Pairing claim was not found.");
    }

    const expectedChallenge = await computePkceS256(rec.code_verifier);
    if (!sameSecret(expectedChallenge, claim.code_challenge)) {
      return jsonErr(c, 403, "INVALID_VERIFIER", "PKCE code_verifier is invalid.");
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (claim.status === "claimed") {
      return jsonErr(c, 410, "ALREADY_CLAIMED", "Pairing token has already been claimed.");
    }
    if (claim.status === "rejected") {
      return c.json({ status: "rejected" });
    }
    if (claim.status === "expired") {
      return jsonErr(c, 410, "PAIR_EXPIRED", "Pairing claim has expired.");
    }
    if (claim.status === "pending") {
      if (claim.expires_at <= nowIso) {
        await c.env.DB.prepare(
          `UPDATE v11_pair_claims SET status = 'expired' WHERE id = ? AND status = 'pending'`,
        )
          .bind(claim.id)
          .run()
          .catch(() => {});
        return jsonErr(c, 410, "PAIR_EXPIRED", "Pairing claim has expired.");
      }
      return c.json({ status: "pending", poll_after_seconds: POLL_AFTER_SECONDS });
    }

    const pickupCutoff = new Date(nowMs - PICKUP_WINDOW_MS).toISOString();
    if (!claim.issued_token_enc || !claim.issued_at || claim.issued_at <= pickupCutoff) {
      await c.env.DB.prepare(
        `UPDATE v11_pair_claims
         SET issued_token_enc = NULL, status = 'expired'
         WHERE id = ? AND status = 'approved' AND claimed_at IS NULL`,
      )
        .bind(claim.id)
        .run()
        .catch(() => {});
      return jsonErr(c, 410, "PAIR_EXPIRED", "Pairing token pickup window has expired.");
    }

    if (!claim.issued_token_enc.startsWith("enc:v2:")) {
      return jsonErr(c, 503, "KMS_UNAVAILABLE", "Unable to decrypt pairing token.");
    }
    let rawToken: string;
    try {
      rawToken = await decryptOrgEnvelopeV2(c.env, claim.org_id, claim.issued_token_enc);
    } catch {
      return jsonErr(c, 503, "KMS_UNAVAILABLE", "Unable to decrypt pairing token.");
    }

    // Burn only after successful decryption. A transient KMS failure must remain retryable.
    const claimed = await c.env.DB.prepare(
      `UPDATE v11_pair_claims
       SET status = 'claimed', claimed_at = ?, issued_token_enc = NULL
       WHERE id = ? AND status = 'approved' AND claimed_at IS NULL AND issued_at > ? AND issued_token_enc = ?`,
    )
      .bind(
        new Date().toISOString(),
        claim.id,
        new Date(Date.now() - PICKUP_WINDOW_MS).toISOString(),
        claim.issued_token_enc,
      )
      .run();

    if ((claimed.meta.changes ?? 0) !== 1) {
      return jsonErr(c, 410, "ALREADY_CLAIMED", "Pairing token has already been claimed.");
    }

    const apiOrigin = resolveApiOrigin(c.env, c.req.url);
    c.header("cache-control", "no-store");
    return c.json({
      status: "approved",
      token: rawToken,
      employee_id: claim.approved_employee_id,
      room_id: claim.room_id,
      mcp_url: `${apiOrigin}/mcp`,
      rest_base_url: `${apiOrigin}/v1`,
      moderation_mode: claim.approved_moderation_mode ?? "approve_before_post",
    });
  });
}
