import { isId, redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { limitedBody } from "./platform-control";
import { recordRoomActivity, type RoomActor } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import * as w7TeamEnterpriseGrowth from "./w7-team-enterprise-growth";
import { enforceW7RoomRbacIfEnabled, resolveW7HumanRole } from "./w7-team-enterprise-growth";
import {
  assertSafeWebhookUrl,
  resolveAndAssertSafeWebhookUrl,
  resolveAndPinSafeEgressTarget,
} from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;
type FirewallErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 500;

const READONLY_SCOPES = new Set(["room.read", "task.read", "artifact.read"]);
const MAX_JSON_BODY_BYTES = 32_768;
const MAX_PINNED_SCHEMA_BYTES = 16_384;
const DEFAULT_TAINT_TTL_SECONDS = 1800;
const MIN_TAINT_TTL_SECONDS = 60;
const MAX_TAINT_TTL_SECONDS = 86_400;
const MAX_ALLOWED_DOMAINS = 100;

const DNS_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

export type FirewallToolSourceKind = "remote_mcp" | "tool_connector";
export type FirewallTaintSourceKind =
  "external_chat" | "inbound_webhook" | "untrusted_url" | "manual";
export type FirewallTaintSeverity = "untrusted" | "high_risk";
export type FirewallEgressMode = "allowlist" | "deny_all";

export interface V9McpToolPinRow {
  id: string;
  org_id: string;
  room_id: string | null;
  source_kind: FirewallToolSourceKind;
  source_id: string;
  tool_name: string;
  schema_jcs_sha256: string;
  publisher_ed25519_pub_b64: string | null;
  publisher_sig_b64: string | null;
  pinned_schema_json: string;
  pinned_by: string;
  status: "active" | "drift_blocked" | "revoked";
  drift_detected_at: string | null;
  last_verified_at: string;
  created_at: string;
  updated_at: string;
}

export interface V9ContextTaintMarkRow {
  id: string;
  org_id: string;
  room_id: string;
  employee_id: string | null;
  source_kind: FirewallTaintSourceKind;
  source_ref: string;
  severity: FirewallTaintSeverity;
  status: "active" | "cleared_by_hitl" | "expired";
  cleared_by_approval_id: string | null;
  expires_at: string;
  created_at: string;
}

export interface V9AgentEgressPolicyRow {
  id: string;
  org_id: string;
  employee_id: string;
  mode: FirewallEgressMode;
  allowed_domains_json: string;
  require_ip_pinning: number;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

function jsonErr(
  c: Ctx,
  status: FirewallErrorStatus,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  return c.json(
    {
      ...(extra ?? {}),
      error: {
        code,
        message,
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}

export async function isFirewallOrgAbuseLocked(
  db: Pick<D1Database, "prepare">,
  orgId: string,
): Promise<boolean> {
  const exportedFn = (
    w7TeamEnterpriseGrowth as {
      isOrgAbuseLocked?: (
        database: Pick<D1Database, "prepare">,
        organizationId: string,
      ) => Promise<boolean>;
    }
  ).isOrgAbuseLocked;
  if (typeof exportedFn === "function") {
    return exportedFn(db, orgId);
  }
  const row = await db
    .prepare(`SELECT locked FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
    .bind(orgId)
    .first<{ locked: number }>()
    .catch(() => null);
  return row?.locked === 1;
}

async function readBoundedJsonObject(
  c: Ctx,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const declaredLen = c.req.header("content-length");
  if (declaredLen !== undefined && declaredLen.trim() !== "") {
    const parsedLen = Number(declaredLen);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > MAX_JSON_BODY_BYTES) {
      return {
        ok: false,
        response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 32 KiB limit."),
      };
    }
  }
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, MAX_JSON_BODY_BYTES);
  } catch {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Invalid request body.") };
  }
  if (raw === null) {
    return {
      ok: false,
      response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 32 KiB limit."),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "Valid JSON body is required."),
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "JSON object body is required."),
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/**
 * Deterministic RFC 8785 JSON Canonicalization Scheme (JCS) serializer.
 * Sorts object property keys lexicographically by UTF-16 code units and normalizes numbers/strings.
 */
export function canonicalizeJcs(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("JCS_NON_FINITE_NUMBER");
    }
    if (value === 0) {
      return "0";
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJcs(item === undefined ? null : item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).filter((k) => rec[k] !== undefined);
    keys.sort((a, b) => {
      const minLen = Math.min(a.length, b.length);
      for (let i = 0; i < minLen; i += 1) {
        const diff = a.charCodeAt(i) - b.charCodeAt(i);
        if (diff !== 0) return diff;
      }
      return a.length - b.length;
    });
    const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJcs(rec[k])}`);
    return `{${entries.join(",")}}`;
  }
  throw new Error("JCS_UNSUPPORTED_TYPE");
}

/** Canonicalizes an MCP or connector tool schema `{ name, description, inputSchema }` using RFC 8785 JCS. */
export function canonicalizeToolSchemaJcs(input: {
  name: string;
  description?: string | null;
  inputSchema?: unknown;
}): string {
  return canonicalizeJcs({
    name: input.name,
    description: input.description ?? "",
    inputSchema: input.inputSchema ?? {},
  });
}

/** Computes the lowercase hex SHA-256 digest of the RFC 8785 JCS-canonicalized tool schema. */
export async function computeToolSchemaJcsSha256(input: {
  name: string;
  description?: string | null;
  inputSchema?: unknown;
}): Promise<string> {
  return sha256Hex(canonicalizeToolSchemaJcs(input));
}

function decodeFlexibleBase64(raw: string): Uint8Array | null {
  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("-----BEGIN")) {
    trimmed = trimmed
      .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
      .replace(/-----END [A-Z0-9 ]+-----/g, "")
      .replace(/\s+/g, "");
  }
  if (!trimmed || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (normalized.length % 4 === 1) {
    return null;
  }
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/** Verifies an Ed25519 publisher signature (raw 32-byte or SPKI public key) over canonical JCS UTF-8 bytes. */
export async function verifyEd25519PublisherSignature(
  publicKeyB64: string,
  signatureB64: string,
  canonicalJson: string,
): Promise<boolean> {
  const pubBytes = decodeFlexibleBase64(publicKeyB64);
  const sigBytes = decodeFlexibleBase64(signatureB64);
  if (!pubBytes || !sigBytes || sigBytes.byteLength !== 64) {
    return false;
  }

  let cryptoKey: CryptoKey | null;
  if (pubBytes.byteLength === 32) {
    try {
      cryptoKey = await crypto.subtle.importKey(
        "raw",
        pubBytes as BufferSource,
        { name: "Ed25519" },
        false,
        ["verify"],
      );
    } catch {
      const spki = new Uint8Array(ED25519_SPKI_PREFIX.byteLength + 32);
      spki.set(ED25519_SPKI_PREFIX, 0);
      spki.set(pubBytes, ED25519_SPKI_PREFIX.byteLength);
      try {
        cryptoKey = await crypto.subtle.importKey(
          "spki",
          spki as BufferSource,
          { name: "Ed25519" },
          false,
          ["verify"],
        );
      } catch {
        cryptoKey = null;
      }
    }
  } else {
    try {
      cryptoKey = await crypto.subtle.importKey(
        "spki",
        pubBytes as BufferSource,
        { name: "Ed25519" },
        false,
        ["verify"],
      );
    } catch {
      cryptoKey = null;
    }
  }

  if (!cryptoKey) {
    return false;
  }

  try {
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      cryptoKey,
      sigBytes as BufferSource,
      new TextEncoder().encode(canonicalJson),
    );
  } catch {
    return false;
  }
}

/**
 * Validates and normalizes an egress domain pattern (e.g. `"api.github.com"` or `"*.linear.app"`).
 * Rejects `*` wildcard-all, TLD-wide wildcards (`*.com`), IP literals, and private/local suffixes.
 */
export function normalizeAllowedEgressDomainPattern(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized.length > 253) {
    return null;
  }
  if (
    normalized === "*" ||
    normalized.includes("://") ||
    normalized.includes("/") ||
    normalized.includes(":") ||
    normalized.includes("?") ||
    normalized.includes("#") ||
    normalized.includes("@") ||
    normalized.includes("\\") ||
    /\s/.test(normalized)
  ) {
    return null;
  }

  let checkHost = normalized;
  if (normalized.startsWith("*.")) {
    const base = normalized.slice(2);
    if (!base || !base.includes(".") || base.includes("*")) {
      return null;
    }
    checkHost = base;
  } else if (normalized.includes("*")) {
    return null;
  }

  if (!DNS_HOSTNAME_RE.test(checkHost) || IPV4_LITERAL_RE.test(checkHost)) {
    return null;
  }

  const safety = assertSafeWebhookUrl(`https://${checkHost}/`);
  if (!safety.ok) {
    return null;
  }
  return normalized;
}

/** Matches a target URL hostname against a normalized egress allowlist pattern. */
export function matchesEgressDomainPattern(hostname: string, pattern: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  const normPattern = pattern.trim().toLowerCase().replace(/\.$/, "");
  if (!host || !normPattern) return false;
  if (normPattern.startsWith("*.")) {
    const suffix = normPattern.slice(1); // e.g. ".linear.app"
    return host.length > suffix.length && host.endsWith(suffix);
  }
  return host === normPattern;
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function serializeToolPin(row: V9McpToolPinRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    source_kind: row.source_kind,
    source_id: row.source_id,
    tool_name: row.tool_name,
    schema_jcs_sha256: row.schema_jcs_sha256,
    publisher_ed25519_pub_b64: row.publisher_ed25519_pub_b64,
    publisher_sig_b64: row.publisher_sig_b64,
    publisher_signed: Boolean(row.publisher_ed25519_pub_b64 && row.publisher_sig_b64),
    pinned_schema: parseJsonSafe<Record<string, unknown>>(row.pinned_schema_json, {}),
    pinned_by: row.pinned_by,
    status: row.status,
    drift_detected_at: row.drift_detected_at,
    last_verified_at: row.last_verified_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serializeTaintMark(row: V9ContextTaintMarkRow, nowIso = new Date().toISOString()) {
  const effectiveStatus =
    row.status === "active" && row.expires_at <= nowIso ? "expired" : row.status;
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    employee_id: row.employee_id,
    source_kind: row.source_kind,
    source_ref: row.source_ref,
    severity: row.severity,
    status: effectiveStatus,
    cleared_by_approval_id: row.cleared_by_approval_id,
    expires_at: row.expires_at,
    created_at: row.created_at,
  };
}

function serializeEgressPolicy(row: V9AgentEgressPolicyRow) {
  const parsedDomains = parseJsonSafe<unknown>(row.allowed_domains_json, []);
  const allowedDomains = Array.isArray(parsedDomains)
    ? parsedDomains.filter((d): d is string => typeof d === "string")
    : [];
  return {
    id: row.id,
    org_id: row.org_id,
    employee_id: row.employee_id,
    mode: row.mode,
    allowed_domains: allowedDomains,
    require_ip_pinning: row.require_ip_pinning === 1,
    updated_by: row.updated_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Authorizes room-scoped firewall requests with full Bearer + `__Host-kumiro_session` cookie + CSRF
 * parity, org abuse lock enforcement (`403 ORG_ABUSE_LOCKED`), and `w2RoomAccess` role checks.
 */
export async function authorizeFirewallRoom(
  c: Ctx,
  scope = "room.read",
): Promise<Response | RoomActor> {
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
  if (auth.decision !== "ALLOW" || !auth.actorType || !auth.actorId) {
    if (auth.reason === "TENANT_BOUNDARY") {
      return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
    }
    if (auth.reason === "CSRF_INVALID") {
      return jsonErr(c, 403, "CSRF_INVALID", "Valid CSRF double-submit token is required.");
    }
    if (auth.reason === "SESSION_INVALID" || auth.reason === "SESSION_EXPIRED") {
      return jsonErr(c, 401, auth.reason, "Authentication failed.");
    }
    return jsonErr(c, 403, "FORBIDDEN", "Permission denied.");
  }

  if (await isFirewallOrgAbuseLocked(c.env.DB, orgId)) {
    return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
  }

  const row = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner, rr.role,
       EXISTS(SELECT 1 FROM room_memberships m WHERE m.org_id=r.org_id AND m.room_id=r.id AND m.employee_id=? AND m.status='active') AS joined,
       EXISTS(SELECT 1 FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active') AS active,
       (SELECT h.role FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active' LIMIT 1) AS org_role
     FROM rooms r
     JOIN organizations o ON o.id=r.org_id AND o.status='active'
     LEFT JOIN room_roles rr ON rr.org_id=r.org_id AND rr.room_id=r.id AND rr.actor_type=? AND rr.actor_id=?
     WHERE r.org_id=? AND r.id=? AND r.status='active'`,
  )
    .bind(auth.actorId, auth.actorId, auth.actorId, auth.actorType, auth.actorId, orgId, roomId)
    .first<{
      owner: string;
      role: RoomActor["role"] | null;
      joined: number;
      active: number;
      org_role: string | null;
    }>();

  if (!row) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }

  const isOwner =
    auth.actorType === "human" && (auth.actorId === row.owner || row.org_role === "owner");
  if (auth.actorType === "employee" ? !row.joined : !isOwner && !(row.active && row.role)) {
    return jsonErr(c, 403, "FORBIDDEN", "Actor does not have access to this room.");
  }

  const role: RoomActor["role"] = isOwner ? "owner" : (row.role ?? "member");
  if (role === "agent_readonly" && !READONLY_SCOPES.has(scope)) {
    return jsonErr(c, 403, "FORBIDDEN", "Read-only agents cannot perform mutations.");
  }

  if (auth.actorType === "human") {
    const w7Rbac = await enforceW7RoomRbacIfEnabled(c.env, orgId, auth.actorId, roomId, scope);
    if (!w7Rbac.allow) {
      return jsonErr(c, 403, "FORBIDDEN", "W7 role policy forbids access to this room.");
    }
  }

  const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    action: scope,
    resourceType: "room",
    resourceId: roomId,
  });
  if (permission.decision !== "ALLOW") {
    return jsonErr(
      c,
      permission.reason === "TENANT_BOUNDARY" ? 404 : 403,
      permission.reason === "TENANT_BOUNDARY" ? "NOT_FOUND" : "FORBIDDEN",
      "Permission denied.",
    );
  }

  return { orgId, roomId, actorType: auth.actorType, actorId: auth.actorId, role };
}

async function requireHumanRoomApproverOrOwner(c: Ctx): Promise<Response | RoomActor> {
  const actor = await authorizeFirewallRoom(c, "workflow.approve");
  if (actor instanceof Response) return actor;
  if (actor.actorType !== "human" || (actor.role !== "owner" && actor.role !== "approver")) {
    return jsonErr(c, 403, "FORBIDDEN", "Human room owner or approver permission is required.");
  }
  return actor;
}

async function isTrueHumanOrgOwner(
  db: D1Database,
  orgId: string,
  userId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT o.created_by_user_id AS creator,
              (SELECT h.role FROM organization_human_memberships h
               WHERE h.org_id = o.id AND h.user_id = ? AND h.status = 'active'
               LIMIT 1) AS org_role,
              (SELECT h.status FROM organization_human_memberships h
               WHERE h.org_id = o.id AND h.user_id = ?
               LIMIT 1) AS membership_status
       FROM organizations o
       WHERE o.id = ? AND o.status = 'active'
       LIMIT 1`,
    )
    .bind(userId, userId, orgId)
    .first<{ creator: string; org_role: string | null; membership_status: string | null }>();
  if (!row) return false;
  if (row.org_role === "owner") return true;
  if (
    row.creator === userId &&
    (row.membership_status === null || row.membership_status === "active")
  ) {
    return true;
  }
  return false;
}

async function requireHumanOrgOwnerOrAdmin(
  c: Ctx,
): Promise<{ ok: true; orgId: string; userId: string } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "security.audit",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
    }
    if (principal.reason === "CSRF_INVALID") {
      return {
        ok: false,
        response: jsonErr(c, 403, "CSRF_INVALID", "Valid CSRF double-submit token is required."),
      };
    }
    if (principal.reason === "SESSION_INVALID" || principal.reason === "SESSION_EXPIRED") {
      return {
        ok: false,
        response: jsonErr(c, 401, principal.reason, "Human session is required."),
      };
    }
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Owner or admin human session is required."),
    };
  }

  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Security egress policies require a human operator."),
    };
  }

  if (await isFirewallOrgAbuseLocked(c.env.DB, orgId)) {
    return {
      ok: false,
      response: jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse."),
    };
  }

  const [orgRow, memberRow, described] = await Promise.all([
    c.env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active'`,
    )
      .bind(orgId)
      .first<{ created_by_user_id: string }>(),
    c.env.DB.prepare(
      `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
    )
      .bind(orgId, principal.actorId)
      .first<{ role: string; status: string }>(),
    c.env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
      orgId,
      actorType: "human",
      actorId: principal.actorId,
    }),
  ]);

  if (!orgRow) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const isPrimaryOwner = orgRow.created_by_user_id === principal.actorId;
  const memberRoleAllowed =
    memberRow !== null
      ? memberRow.status === "active" && (memberRow.role === "owner" || memberRow.role === "admin")
      : isPrimaryOwner ||
        (described.decision === "ALLOW" &&
          (described.roles[0] === "owner" || described.roles[0] === "admin"));
  const isActiveAdmin = isPrimaryOwner
    ? memberRow === null || memberRow.status === "active"
    : memberRoleAllowed;

  if (!isActiveAdmin) {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Active organization owner or admin role is required.",
      ),
    };
  }

  if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(c.env, orgId, principal.actorId);
    if (!w7Role.active || (w7Role.role !== "owner" && w7Role.role !== "admin")) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "W7 owner or admin role is required."),
      };
    }
  }

  return { ok: true, orgId, userId: principal.actorId };
}

/**
 * Layer 3 — Enforces ETDI pinned tool schema digest when `V9_AGENT_FIREWALL_V2_ENABLED === "1"`.
 * Transitions active pins into `drift_blocked` on any description or inputSchema mutation (OWASP ASI02).
 */
export async function enforcePinnedToolSchemaIfEnabled(
  env: Env,
  input: {
    orgId: string;
    roomId?: string | null;
    sourceKind: FirewallToolSourceKind;
    sourceId: string;
    toolName: string;
    toolNameExplicit?: boolean;
    liveSchema?: {
      description?: string;
      inputSchema?: unknown;
      input_schema?: unknown;
    } | null;
    actorType?: "human" | "employee" | "system";
    actorId?: string;
  },
): Promise<
  | { ok: true; pinned: boolean; pinId?: string; schemaJcsSha256?: string }
  | {
      ok: false;
      status: 409;
      code: "MCP_TOOL_SCHEMA_DRIFT_BLOCKED";
      message: string;
      pinId: string;
      expectedSha256: string;
      actualSha256?: string;
    }
> {
  if (!isUltraFlagEnabled(env, "V9_AGENT_FIREWALL_V2_ENABLED")) {
    return { ok: true, pinned: false };
  }

  const pin = await (
    input.roomId
      ? env.DB.prepare(
          `SELECT * FROM v9_mcp_tool_pins
           WHERE org_id = ? AND source_kind = ? AND source_id = ? AND tool_name = ?
             AND status IN ('active', 'drift_blocked')
             AND (room_id IS NULL OR room_id = ?)
           LIMIT 1`,
        ).bind(input.orgId, input.sourceKind, input.sourceId, input.toolName, input.roomId)
      : env.DB.prepare(
          `SELECT * FROM v9_mcp_tool_pins
           WHERE org_id = ? AND source_kind = ? AND source_id = ? AND tool_name = ?
             AND status IN ('active', 'drift_blocked')
           LIMIT 1`,
        ).bind(input.orgId, input.sourceKind, input.sourceId, input.toolName)
  ).first<V9McpToolPinRow>();

  // Close connector-level schema-omission and tool_schema.name-omission bypasses for any active or drift_blocked pin.
  if (!pin && input.sourceKind === "tool_connector") {
    if (!input.liveSchema || input.toolNameExplicit === false) {
      const connectorPin = await (
        input.roomId
          ? env.DB.prepare(
              `SELECT * FROM v9_mcp_tool_pins
               WHERE org_id = ? AND source_kind = 'tool_connector' AND source_id = ?
                 AND status IN ('active', 'drift_blocked')
                 AND (room_id IS NULL OR room_id = ?)
               ORDER BY CASE WHEN status = 'drift_blocked' THEN 0 ELSE 1 END, updated_at DESC
               LIMIT 1`,
            ).bind(input.orgId, input.sourceId, input.roomId)
          : env.DB.prepare(
              `SELECT * FROM v9_mcp_tool_pins
               WHERE org_id = ? AND source_kind = 'tool_connector' AND source_id = ?
                 AND status IN ('active', 'drift_blocked')
               ORDER BY CASE WHEN status = 'drift_blocked' THEN 0 ELSE 1 END, updated_at DESC
               LIMIT 1`,
            ).bind(input.orgId, input.sourceId)
      ).first<V9McpToolPinRow>();
      if (connectorPin) {
        return {
          ok: false,
          status: 409,
          code: "MCP_TOOL_SCHEMA_DRIFT_BLOCKED",
          message:
            connectorPin.status === "drift_blocked"
              ? "Tool execution is blocked due to previously detected tool-schema drift."
              : "Tool connector has an active ETDI schema pin; explicit tool_schema verification is required.",
          pinId: connectorPin.id,
          expectedSha256: connectorPin.schema_jcs_sha256,
        };
      }
    } else {
      const driftBlockedOnConnector = await (
        input.roomId
          ? env.DB.prepare(
              `SELECT * FROM v9_mcp_tool_pins
               WHERE org_id = ? AND source_kind = 'tool_connector' AND source_id = ?
                 AND status = 'drift_blocked'
                 AND (room_id IS NULL OR room_id = ?)
               LIMIT 1`,
            ).bind(input.orgId, input.sourceId, input.roomId)
          : env.DB.prepare(
              `SELECT * FROM v9_mcp_tool_pins
               WHERE org_id = ? AND source_kind = 'tool_connector' AND source_id = ?
                 AND status = 'drift_blocked'
               LIMIT 1`,
            ).bind(input.orgId, input.sourceId)
      ).first<V9McpToolPinRow>();
      if (driftBlockedOnConnector) {
        return {
          ok: false,
          status: 409,
          code: "MCP_TOOL_SCHEMA_DRIFT_BLOCKED",
          message: "Tool execution is blocked due to previously detected tool-schema drift.",
          pinId: driftBlockedOnConnector.id,
          expectedSha256: driftBlockedOnConnector.schema_jcs_sha256,
        };
      }
    }
  }

  if (!pin) {
    return { ok: true, pinned: false };
  }

  if (pin.status === "drift_blocked") {
    return {
      ok: false,
      status: 409,
      code: "MCP_TOOL_SCHEMA_DRIFT_BLOCKED",
      message: "Tool execution is blocked due to previously detected tool-schema drift.",
      pinId: pin.id,
      expectedSha256: pin.schema_jcs_sha256,
    };
  }

  if (!input.liveSchema) {
    if (input.sourceKind === "tool_connector") {
      return {
        ok: false,
        status: 409,
        code: "MCP_TOOL_SCHEMA_DRIFT_BLOCKED",
        message:
          "Tool connector has an active ETDI schema pin; explicit tool_schema verification is required.",
        pinId: pin.id,
        expectedSha256: pin.schema_jcs_sha256,
      };
    }
    return {
      ok: true,
      pinned: true,
      pinId: pin.id,
      schemaJcsSha256: pin.schema_jcs_sha256,
    };
  }

  const normalizedInputSchema =
    input.liveSchema.inputSchema !== undefined
      ? input.liveSchema.inputSchema
      : (input.liveSchema.input_schema ?? {});
  const actualSha256 = await computeToolSchemaJcsSha256({
    name: input.toolName,
    description: input.liveSchema.description ?? "",
    inputSchema: normalizedInputSchema,
  });
  const nowIso = new Date().toISOString();

  if (actualSha256 !== pin.schema_jcs_sha256) {
    await env.DB.prepare(
      `UPDATE v9_mcp_tool_pins
       SET status = 'drift_blocked',
           drift_detected_at = COALESCE(drift_detected_at, ?),
           updated_at = ?
       WHERE id = ? AND org_id = ?`,
    )
      .bind(nowIso, nowIso, pin.id, input.orgId)
      .run();

    await recordSensitiveAuditIfEnabled(env, {
      orgId: input.orgId,
      actorType: input.actorType ?? "system",
      actorId: input.actorId ?? "v9_agent_firewall",
      category: "role.change",
      action: "v9.firewall.tool_pin.drift_blocked",
      targetType: "v9_mcp_tool_pin",
      targetId: pin.id,
      metadata: {
        room_id: input.roomId ?? pin.room_id,
        source_kind: input.sourceKind,
        source_id: input.sourceId,
        tool_name: input.toolName,
        expected_sha256: pin.schema_jcs_sha256,
        actual_sha256: actualSha256,
      },
    });

    return {
      ok: false,
      status: 409,
      code: "MCP_TOOL_SCHEMA_DRIFT_BLOCKED",
      message: "Live tool schema JCS-SHA256 digest drifted from pinned tool definition.",
      pinId: pin.id,
      expectedSha256: pin.schema_jcs_sha256,
      actualSha256,
    };
  }

  await env.DB.prepare(
    `UPDATE v9_mcp_tool_pins
     SET last_verified_at = ?, updated_at = ?
     WHERE id = ? AND org_id = ?`,
  )
    .bind(nowIso, nowIso, pin.id, input.orgId)
    .run();

  return {
    ok: true,
    pinned: true,
    pinId: pin.id,
    schemaJcsSha256: actualSha256,
  };
}

/**
 * Layer 2 — Marks a room tainted when untrusted external inbound webhook/chat input arrives
 * while `V9_AGENT_FIREWALL_V2_ENABLED === "1"`.
 */
export async function markRoomTaintedFromExternalInboundIfEnabled(
  env: Env,
  input: {
    orgId: string;
    roomId: string;
    sourceKind: "inbound_webhook" | "external_chat";
    sourceRef: string;
    employeeId?: string | null;
    severity?: FirewallTaintSeverity;
    ttlSeconds?: number;
  },
): Promise<{ tainted: boolean; taintId?: string }> {
  if (!isUltraFlagEnabled(env, "V9_AGENT_FIREWALL_V2_ENABLED")) {
    return { tainted: false };
  }

  const id = `v9ct_${randomHex(16)}`;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ttlSeconds = Math.min(
    MAX_TAINT_TTL_SECONDS,
    Math.max(MIN_TAINT_TTL_SECONDS, Math.floor(input.ttlSeconds ?? DEFAULT_TAINT_TTL_SECONDS)),
  );
  const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();
  const severity: FirewallTaintSeverity = input.severity ?? "untrusted";
  const sanitizedRef = redactSecrets(input.sourceRef.trim()).slice(0, 512) || input.sourceKind;

  await env.DB.prepare(
    `INSERT INTO v9_context_taint_marks (
       id, org_id, room_id, employee_id, source_kind, source_ref,
       severity, status, cleared_by_approval_id, expires_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)`,
  )
    .bind(
      id,
      input.orgId,
      input.roomId,
      input.employeeId ?? null,
      input.sourceKind,
      sanitizedRef,
      severity,
      expiresAt,
      nowIso,
    )
    .run();

  await recordSensitiveAuditIfEnabled(env, {
    orgId: input.orgId,
    actorType: "system",
    actorId: `inbound:${input.sourceKind}`,
    category: "task.approval",
    action: "v9.firewall.taint.auto_inbound",
    targetType: "v9_context_taint_mark",
    targetId: id,
    metadata: {
      room_id: input.roomId,
      source_kind: input.sourceKind,
      source_ref: sanitizedRef,
      severity,
      expires_at: expiresAt,
    },
  });

  return { tainted: true, taintId: id };
}

/**
 * Layer 2 — Blocks agent outbound write/egress from a tainted room unless accompanied by an
 * approved `risky_action_approvals` HITL receipt for `(orgId, roomId)` (OWASP ASI01).
 */
export async function enforceContextTaintGuardIfEnabled(
  env: Env,
  input: {
    orgId: string;
    roomId: string;
    actorType: "human" | "employee";
    actorId: string;
    approvalId?: string | null;
    connectorId?: string | null;
    provider?: string | null;
  },
): Promise<
  | { ok: true; tainted: boolean; bypassedByHitl?: boolean }
  | {
      ok: false;
      status: 403;
      code: "TAINTED_CONTEXT_HITL_REQUIRED";
      message: string;
      taintIds: string[];
    }
> {
  if (!isUltraFlagEnabled(env, "V9_AGENT_FIREWALL_V2_ENABLED") || input.actorType !== "employee") {
    return { ok: true, tainted: false };
  }

  const nowIso = new Date().toISOString();
  const [activeRows, latestRow] = await Promise.all([
    env.DB.prepare(
      `SELECT id, created_at FROM v9_context_taint_marks
       WHERE org_id = ? AND room_id = ?
         AND status = 'active' AND expires_at > ?
         AND (employee_id IS NULL OR employee_id = ?)
       ORDER BY created_at DESC
       LIMIT 25`,
    )
      .bind(input.orgId, input.roomId, nowIso, input.actorId)
      .all<{ id: string; created_at: string }>(),
    env.DB.prepare(
      `SELECT MAX(created_at) AS latest_taint_at FROM v9_context_taint_marks
       WHERE org_id = ? AND room_id = ?
         AND status = 'active' AND expires_at > ?
         AND (employee_id IS NULL OR employee_id = ?)`,
    )
      .bind(input.orgId, input.roomId, nowIso, input.actorId)
      .first<{ latest_taint_at: string | null }>(),
  ]);

  const taintIds = (activeRows.results ?? []).map((r) => r.id);
  if (taintIds.length === 0) {
    return { ok: true, tainted: false };
  }

  const latestTaintAt = latestRow?.latest_taint_at ?? activeRows.results?.[0]?.created_at ?? nowIso;
  const approvalId = typeof input.approvalId === "string" ? input.approvalId.trim() : "";
  const connectorId = typeof input.connectorId === "string" ? input.connectorId.trim() : "";
  const provider = typeof input.provider === "string" ? input.provider.trim() : "";

  if (approvalId) {
    const targetExact = connectorId;
    const targetScoped = provider && connectorId ? `${provider}:${connectorId}` : connectorId;
    const approvedRow = await (
      connectorId
        ? env.DB.prepare(
            `SELECT id, target FROM risky_action_approvals
             WHERE id = ? AND org_id = ? AND room_id = ?
               AND status = 'approved'
               AND action_kind = 'external_send'
               AND expires_at > ?
               AND decided_at IS NOT NULL
               AND decided_at >= ?
               AND (target = ? OR target = ?)
             LIMIT 1`,
          ).bind(
            approvalId,
            input.orgId,
            input.roomId,
            nowIso,
            latestTaintAt,
            targetExact,
            targetScoped,
          )
        : env.DB.prepare(
            `SELECT id, target FROM risky_action_approvals
             WHERE id = ? AND org_id = ? AND room_id = ?
               AND status = 'approved'
               AND action_kind = 'external_send'
               AND expires_at > ?
               AND decided_at IS NOT NULL
               AND decided_at >= ?
             LIMIT 1`,
          ).bind(approvalId, input.orgId, input.roomId, nowIso, latestTaintAt)
    ).first<{ id: string; target: string }>();

    if (approvedRow) {
      const redemptionTargetRef = connectorId ? targetScoped : approvedRow.target;
      const claimed = await env.DB.prepare(
        `INSERT INTO v9_taint_approval_redemptions (
           approval_id, org_id, room_id, redeemed_kind, target_ref, redeemed_by, redeemed_at
         ) VALUES (?, ?, ?, 'outbound_sync', ?, ?, ?)
         ON CONFLICT(approval_id) DO NOTHING`,
      )
        .bind(approvalId, input.orgId, input.roomId, redemptionTargetRef, input.actorId, nowIso)
        .run();

      if ((claimed.meta.changes ?? 0) === 1) {
        return { ok: true, tainted: true, bypassedByHitl: true };
      }
    }
  }

  await recordSensitiveAuditIfEnabled(env, {
    orgId: input.orgId,
    actorType: "employee",
    actorId: input.actorId,
    category: "task.approval",
    action: "v9.firewall.taint.outbound_blocked",
    targetType: "room",
    targetId: input.roomId,
    metadata: {
      taint_ids: taintIds,
      supplied_approval_id: approvalId || null,
    },
  });

  return {
    ok: false,
    status: 403,
    code: "TAINTED_CONTEXT_HITL_REQUIRED",
    message:
      "Room context is tainted by untrusted external input; an approved HITL approval_id is required for agent outbound writes.",
    taintIds,
  };
}

/**
 * Layer 4 — Enforces per-agent `v9_agent_egress_policies` domain allowlists and resolves + pins
 * safe public egress IPs when `V9_AGENT_FIREWALL_V2_ENABLED === "1"` (OWASP ASI05).
 */
export async function enforceAgentEgressPolicyIfEnabled(
  env: Env,
  input: {
    orgId: string;
    actorType: "human" | "employee";
    actorId: string;
    targetUrl: string;
    dnsFetcher?: typeof fetch;
  },
): Promise<
  | {
      ok: true;
      enforced: boolean;
      ipPinningEnabled: boolean;
      url?: URL;
      hostname?: string;
      pinnedIps: string[];
    }
  | {
      ok: false;
      status: 400 | 403;
      code: string;
      message: string;
    }
> {
  if (!isUltraFlagEnabled(env, "V9_AGENT_FIREWALL_V2_ENABLED")) {
    return {
      ok: true,
      enforced: false,
      ipPinningEnabled: false,
      pinnedIps: [],
    };
  }

  const basic = assertSafeWebhookUrl(input.targetUrl);
  if (!basic.ok) {
    return {
      ok: false,
      status: 400,
      code: basic.reason,
      message: "Sync target URL was rejected by SSRF security policy.",
    };
  }
  const hostname = basic.url.hostname.toLowerCase().replace(/\.$/, "");
  const dnsFetcher = input.dnsFetcher ?? fetch;

  let requireIpPinning = true;
  if (input.actorType === "employee") {
    const policy = await env.DB.prepare(
      `SELECT * FROM v9_agent_egress_policies WHERE org_id = ? AND employee_id = ? LIMIT 1`,
    )
      .bind(input.orgId, input.actorId)
      .first<V9AgentEgressPolicyRow>();

    if (policy) {
      requireIpPinning = policy.require_ip_pinning === 1;
      const rawDomains = parseJsonSafe<unknown>(policy.allowed_domains_json, []);
      const allowedDomains = Array.isArray(rawDomains)
        ? rawDomains.filter((d): d is string => typeof d === "string")
        : [];
      const domainAllowed =
        policy.mode === "allowlist" &&
        allowedDomains.some((pattern) => matchesEgressDomainPattern(hostname, pattern));

      if (!domainAllowed) {
        await recordSensitiveAuditIfEnabled(env, {
          orgId: input.orgId,
          actorType: "employee",
          actorId: input.actorId,
          category: "role.change",
          action: "v9.firewall.egress_policy.blocked",
          targetType: "employee",
          targetId: input.actorId,
          metadata: {
            hostname,
            mode: policy.mode,
          },
        });
        return {
          ok: false,
          status: 403,
          code: "EGRESS_DOMAIN_NOT_ALLOWED",
          message: `Agent egress to '${hostname}' is blocked by per-agent egress domain policy.`,
        };
      }
    }
  }

  if (requireIpPinning) {
    const pinned = await resolveAndPinSafeEgressTarget(input.targetUrl, dnsFetcher, {
      requireDnsAnswer: true,
    });
    if (!pinned.ok) {
      return {
        ok: false,
        status: 400,
        code: pinned.reason,
        message: "Sync target URL was rejected by SSRF security policy.",
      };
    }
    return {
      ok: true,
      enforced: true,
      ipPinningEnabled: true,
      url: pinned.url,
      hostname: pinned.hostname,
      pinnedIps: pinned.pinnedIps,
    };
  }

  const safe = await resolveAndAssertSafeWebhookUrl(input.targetUrl, dnsFetcher);
  if (!safe.ok) {
    return {
      ok: false,
      status: 400,
      code: safe.reason,
      message: "Sync target URL was rejected by SSRF security policy.",
    };
  }
  return {
    ok: true,
    enforced: true,
    ipPinningEnabled: false,
    url: safe.url,
    hostname,
    pinnedIps: [],
  };
}

/** Registers Wave N3 4-Layer Zero-Trust Multi-Agent Firewall routes (`V9_AGENT_FIREWALL_V2_ENABLED`). */
export function registerV9AgentFirewallRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("V9_AGENT_FIREWALL_V2_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/firewall/*", flag);
  app.use("/orgs/:orgId/security/egress-policies/*", flag);

  // Layer 3 — ETDI Cryptographic Tool-Schema Pinning
  app.post("/orgs/:orgId/rooms/:roomId/firewall/tool-pins", async (c) => {
    const actor = await requireHumanRoomApproverOrOwner(c);
    if (actor instanceof Response) return actor;

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const sourceKind = typeof body.source_kind === "string" ? body.source_kind.trim() : "";
    if (sourceKind !== "remote_mcp" && sourceKind !== "tool_connector") {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "source_kind must be 'remote_mcp' or 'tool_connector'.",
      );
    }

    const sourceId = typeof body.source_id === "string" ? body.source_id.trim() : "";
    const toolName = typeof body.tool_name === "string" ? body.tool_name.trim() : "";
    if (!sourceId || sourceId.length > 256 || !toolName || toolName.length > 128) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Valid source_id (1..256 chars) and tool_name (1..128 chars) are required.",
      );
    }

    const description = typeof body.description === "string" ? body.description : "";
    if (description.length > 8192) {
      return jsonErr(c, 400, "INVALID_INPUT", "description exceeds 8192 character limit.");
    }

    const rawInputSchema =
      body.input_schema !== undefined
        ? body.input_schema
        : body.inputSchema !== undefined
          ? body.inputSchema
          : {};
    if (!rawInputSchema || typeof rawInputSchema !== "object" || Array.isArray(rawInputSchema)) {
      return jsonErr(c, 400, "INVALID_INPUT", "input_schema must be a JSON object.");
    }

    let canonicalJson: string;
    try {
      canonicalJson = canonicalizeToolSchemaJcs({
        name: toolName,
        description,
        inputSchema: rawInputSchema,
      });
    } catch {
      return jsonErr(c, 400, "INVALID_INPUT", "input_schema contains unsupported JSON values.");
    }

    if (new TextEncoder().encode(canonicalJson).byteLength > MAX_PINNED_SCHEMA_BYTES) {
      return jsonErr(c, 400, "INVALID_INPUT", "Pinned tool schema exceeds 16 KiB limit.");
    }

    const pubB64Raw =
      body.publisher_ed25519_pub_b64 !== undefined && body.publisher_ed25519_pub_b64 !== null
        ? String(body.publisher_ed25519_pub_b64).trim()
        : "";
    const sigB64Raw =
      body.publisher_sig_b64 !== undefined && body.publisher_sig_b64 !== null
        ? String(body.publisher_sig_b64).trim()
        : "";

    if (Boolean(pubB64Raw) !== Boolean(sigB64Raw)) {
      return jsonErr(
        c,
        400,
        "INVALID_PUBLISHER_SIGNATURE",
        "Both publisher_ed25519_pub_b64 and publisher_sig_b64 must be provided together.",
      );
    }

    if (pubB64Raw && sigB64Raw) {
      const sigOk = await verifyEd25519PublisherSignature(pubB64Raw, sigB64Raw, canonicalJson);
      if (!sigOk) {
        return jsonErr(
          c,
          400,
          "INVALID_PUBLISHER_SIGNATURE",
          "Ed25519 publisher signature verification failed over canonical JCS tool schema.",
        );
      }
    }

    const existing = await c.env.DB.prepare(
      `SELECT id, room_id FROM v9_mcp_tool_pins
       WHERE org_id = ? AND source_kind = ? AND source_id = ? AND tool_name = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, sourceKind, sourceId, toolName)
      .first<{ id: string; room_id: string | null }>();

    const orgWideRequested = body.org_wide === true;
    const requiresTrueOrgOwner =
      orgWideRequested || Boolean(existing && existing.room_id !== actor.roomId);
    if (requiresTrueOrgOwner) {
      const orgOwner = await isTrueHumanOrgOwner(c.env.DB, actor.orgId, actor.actorId);
      if (!orgOwner) {
        return jsonErr(
          c,
          403,
          "FORBIDDEN",
          "Organization owner permission is required to manage org-wide or cross-room tool pins.",
        );
      }
    }

    const pinRoomId = orgWideRequested ? null : actor.roomId;
    const schemaJcsSha256 = await sha256Hex(canonicalJson);
    const pinId = existing?.id ?? `v9tp_${randomHex(16)}`;
    const nowIso = new Date().toISOString();

    const saved = await c.env.DB.prepare(
      `INSERT INTO v9_mcp_tool_pins (
         id, org_id, room_id, source_kind, source_id, tool_name,
         schema_jcs_sha256, publisher_ed25519_pub_b64, publisher_sig_b64,
         pinned_schema_json, pinned_by, status, drift_detected_at,
         last_verified_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?)
       ON CONFLICT(org_id, source_kind, source_id, tool_name) DO UPDATE SET
         room_id = excluded.room_id,
         schema_jcs_sha256 = excluded.schema_jcs_sha256,
         publisher_ed25519_pub_b64 = excluded.publisher_ed25519_pub_b64,
         publisher_sig_b64 = excluded.publisher_sig_b64,
         pinned_schema_json = excluded.pinned_schema_json,
         pinned_by = excluded.pinned_by,
         status = 'active',
         drift_detected_at = NULL,
         last_verified_at = excluded.last_verified_at,
         updated_at = excluded.updated_at
       RETURNING *`,
    )
      .bind(
        pinId,
        actor.orgId,
        pinRoomId,
        sourceKind,
        sourceId,
        toolName,
        schemaJcsSha256,
        pubB64Raw || null,
        sigB64Raw || null,
        canonicalJson,
        actor.actorId,
        nowIso,
        nowIso,
        nowIso,
      )
      .first<V9McpToolPinRow>();

    await recordRoomActivity(
      c.env.DB,
      actor,
      "v9.firewall.tool_pin.pinned",
      `${sourceKind}:${sourceId}:${toolName}`,
    );
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "role.change",
      action: "v9.firewall.tool_pin.pinned",
      targetType: "v9_mcp_tool_pin",
      targetId: saved!.id,
      metadata: {
        room_id: actor.roomId,
        source_kind: sourceKind,
        source_id: sourceId,
        tool_name: toolName,
        schema_jcs_sha256: schemaJcsSha256,
        publisher_signed: Boolean(pubB64Raw && sigB64Raw),
      },
    });

    return c.json({ pin: serializeToolPin(saved!) }, 201);
  });

  app.get("/orgs/:orgId/rooms/:roomId/firewall/tool-pins", async (c) => {
    const actor = await authorizeFirewallRoom(c, "room.read");
    if (actor instanceof Response) return actor;

    const statusFilter = c.req.query("status")?.trim() ?? "";
    if (
      statusFilter &&
      statusFilter !== "active" &&
      statusFilter !== "drift_blocked" &&
      statusFilter !== "revoked"
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "status filter must be active, drift_blocked, or revoked.",
      );
    }

    const rows = await (
      statusFilter
        ? c.env.DB.prepare(
            `SELECT * FROM v9_mcp_tool_pins
             WHERE org_id = ? AND (room_id = ? OR room_id IS NULL) AND status = ?
             ORDER BY updated_at DESC
             LIMIT 100`,
          ).bind(actor.orgId, actor.roomId, statusFilter)
        : c.env.DB.prepare(
            `SELECT * FROM v9_mcp_tool_pins
             WHERE org_id = ? AND (room_id = ? OR room_id IS NULL)
             ORDER BY updated_at DESC
             LIMIT 100`,
          ).bind(actor.orgId, actor.roomId)
    ).all<V9McpToolPinRow>();

    return c.json({
      pins: (rows.results ?? []).map(serializeToolPin),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/firewall/tool-pins/verify", async (c) => {
    const actor = await authorizeFirewallRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const sourceKind = typeof body.source_kind === "string" ? body.source_kind.trim() : "";
    if (sourceKind !== "remote_mcp" && sourceKind !== "tool_connector") {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "source_kind must be 'remote_mcp' or 'tool_connector'.",
      );
    }
    const sourceId = typeof body.source_id === "string" ? body.source_id.trim() : "";
    const toolName = typeof body.tool_name === "string" ? body.tool_name.trim() : "";
    if (!sourceId || !toolName) {
      return jsonErr(c, 400, "INVALID_INPUT", "source_id and tool_name are required.");
    }

    const description = typeof body.description === "string" ? body.description : "";
    const rawInputSchema =
      body.input_schema !== undefined
        ? body.input_schema
        : body.inputSchema !== undefined
          ? body.inputSchema
          : {};
    if (!rawInputSchema || typeof rawInputSchema !== "object" || Array.isArray(rawInputSchema)) {
      return jsonErr(c, 400, "INVALID_INPUT", "input_schema must be a JSON object.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM v9_mcp_tool_pins
       WHERE org_id = ? AND source_kind = ? AND source_id = ? AND tool_name = ?
         AND (room_id = ? OR room_id IS NULL)
       LIMIT 1`,
    )
      .bind(actor.orgId, sourceKind, sourceId, toolName, actor.roomId)
      .first<V9McpToolPinRow>();

    if (!existing || existing.status === "revoked") {
      return jsonErr(c, 404, "NOT_FOUND", "Active tool pin was not found.");
    }

    const verified = await enforcePinnedToolSchemaIfEnabled(c.env, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      sourceKind,
      sourceId,
      toolName,
      liveSchema: {
        description,
        inputSchema: rawInputSchema,
      },
      actorType: actor.actorType,
      actorId: actor.actorId,
    });

    if (!verified.ok) {
      return jsonErr(c, 409, verified.code, verified.message, {
        pin_id: verified.pinId,
        expected_sha256: verified.expectedSha256,
        ...(verified.actualSha256 ? { actual_sha256: verified.actualSha256 } : {}),
      });
    }

    const refreshed = await c.env.DB.prepare(
      `SELECT * FROM v9_mcp_tool_pins WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(existing.id, actor.orgId)
      .first<V9McpToolPinRow>();

    return c.json({
      ok: true,
      verified: true,
      schema_jcs_sha256: verified.schemaJcsSha256,
      pin: refreshed ? serializeToolPin(refreshed) : serializeToolPin(existing),
    });
  });

  app.delete("/orgs/:orgId/rooms/:roomId/firewall/tool-pins/:pinId", async (c) => {
    const actor = await requireHumanRoomApproverOrOwner(c);
    if (actor instanceof Response) return actor;

    const pinId = c.req.param("pinId").trim();
    if (!pinId) {
      return jsonErr(c, 404, "NOT_FOUND", "Tool pin was not found.");
    }

    const existingPin = await c.env.DB.prepare(
      `SELECT * FROM v9_mcp_tool_pins
       WHERE id = ? AND org_id = ? AND (room_id = ? OR room_id IS NULL)
       LIMIT 1`,
    )
      .bind(pinId, actor.orgId, actor.roomId)
      .first<V9McpToolPinRow>();

    if (!existingPin) {
      return jsonErr(c, 404, "NOT_FOUND", "Tool pin was not found.");
    }

    if (existingPin.room_id === null) {
      const orgOwner = await isTrueHumanOrgOwner(c.env.DB, actor.orgId, actor.actorId);
      if (!orgOwner) {
        return jsonErr(
          c,
          403,
          "FORBIDDEN",
          "Organization owner permission is required to revoke an org-wide tool pin.",
        );
      }
    }

    const nowIso = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE v9_mcp_tool_pins
       SET status = 'revoked', drift_detected_at = NULL, updated_at = ?
       WHERE id = ? AND org_id = ?
       RETURNING *`,
    )
      .bind(nowIso, pinId, actor.orgId)
      .first<V9McpToolPinRow>();

    if (!updated) {
      return jsonErr(c, 404, "NOT_FOUND", "Tool pin was not found.");
    }

    await recordRoomActivity(c.env.DB, actor, "v9.firewall.tool_pin.revoked", pinId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "role.change",
      action: "v9.firewall.tool_pin.revoked",
      targetType: "v9_mcp_tool_pin",
      targetId: pinId,
      metadata: {
        room_id: actor.roomId,
        source_kind: updated.source_kind,
        source_id: updated.source_id,
        tool_name: updated.tool_name,
      },
    });

    return c.json({
      ok: true,
      revoked: true,
      id: pinId,
      pin: serializeToolPin(updated),
    });
  });

  // Layer 2 — Context Taint Guard
  app.post("/orgs/:orgId/rooms/:roomId/firewall/taint", async (c) => {
    const actor = await authorizeFirewallRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const sourceKind = typeof body.source_kind === "string" ? body.source_kind.trim() : "";
    if (
      sourceKind !== "external_chat" &&
      sourceKind !== "inbound_webhook" &&
      sourceKind !== "untrusted_url" &&
      sourceKind !== "manual"
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "source_kind must be external_chat, inbound_webhook, untrusted_url, or manual.",
      );
    }

    const rawRef = typeof body.source_ref === "string" ? body.source_ref.trim() : "";
    if (!rawRef || rawRef.length > 512) {
      return jsonErr(c, 400, "INVALID_INPUT", "source_ref (1..512 chars) is required.");
    }
    const sourceRef = redactSecrets(rawRef);

    let employeeId: string | null = null;
    if (body.employee_id !== undefined && body.employee_id !== null && body.employee_id !== "") {
      if (typeof body.employee_id !== "string" || !isId(body.employee_id.trim(), "emp")) {
        return jsonErr(c, 400, "INVALID_INPUT", "employee_id must be a valid emp_* identifier.");
      }
      employeeId = body.employee_id.trim();
      const empRow = await c.env.DB.prepare(
        `SELECT id FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(actor.orgId, employeeId)
        .first<{ id: string }>();
      if (!empRow) {
        return jsonErr(c, 404, "NOT_FOUND", "Target employee was not found in this organization.");
      }
    }

    const severityRaw = body.severity === undefined ? "untrusted" : String(body.severity).trim();
    if (severityRaw !== "untrusted" && severityRaw !== "high_risk") {
      return jsonErr(c, 400, "INVALID_INPUT", "severity must be 'untrusted' or 'high_risk'.");
    }

    const ttlRaw = body.ttl_seconds === undefined ? DEFAULT_TAINT_TTL_SECONDS : body.ttl_seconds;
    if (
      typeof ttlRaw !== "number" ||
      !Number.isSafeInteger(ttlRaw) ||
      ttlRaw < MIN_TAINT_TTL_SECONDS ||
      ttlRaw > MAX_TAINT_TTL_SECONDS
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `ttl_seconds must be an integer between ${MIN_TAINT_TTL_SECONDS} and ${MAX_TAINT_TTL_SECONDS}.`,
      );
    }

    const taintId = `v9ct_${randomHex(16)}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlRaw * 1000).toISOString();

    const created = await c.env.DB.prepare(
      `INSERT INTO v9_context_taint_marks (
         id, org_id, room_id, employee_id, source_kind, source_ref,
         severity, status, cleared_by_approval_id, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)
       RETURNING *`,
    )
      .bind(
        taintId,
        actor.orgId,
        actor.roomId,
        employeeId,
        sourceKind,
        sourceRef,
        severityRaw,
        expiresAt,
        nowIso,
      )
      .first<V9ContextTaintMarkRow>();

    await recordRoomActivity(c.env.DB, actor, "v9.firewall.taint.marked", taintId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "task.approval",
      action: "v9.firewall.taint.marked",
      targetType: "v9_context_taint_mark",
      targetId: taintId,
      metadata: {
        room_id: actor.roomId,
        employee_id: employeeId,
        source_kind: sourceKind,
        source_ref: sourceRef,
        severity: severityRaw,
        expires_at: expiresAt,
      },
    });

    return c.json({ taint: serializeTaintMark(created!, nowIso) }, 201);
  });

  app.get("/orgs/:orgId/rooms/:roomId/firewall/taint", async (c) => {
    const actor = await authorizeFirewallRoom(c, "room.read");
    if (actor instanceof Response) return actor;

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE v9_context_taint_marks
       SET status = 'expired'
       WHERE org_id = ? AND room_id = ? AND status = 'active' AND expires_at <= ?`,
    )
      .bind(actor.orgId, actor.roomId, nowIso)
      .run();

    const rows = await c.env.DB.prepare(
      `SELECT * FROM v9_context_taint_marks
       WHERE org_id = ? AND room_id = ? AND status = 'active' AND expires_at > ?
       ORDER BY created_at DESC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId, nowIso)
      .all<V9ContextTaintMarkRow>();

    const taints = (rows.results ?? []).map((r) => serializeTaintMark(r, nowIso));
    return c.json({
      tainted: taints.length > 0,
      taints,
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/firewall/taint/:taintId/clear", async (c) => {
    const actor = await requireHumanRoomApproverOrOwner(c);
    if (actor instanceof Response) return actor;

    const taintId = c.req.param("taintId").trim();
    if (!taintId) {
      return jsonErr(c, 404, "NOT_FOUND", "Context taint mark was not found.");
    }

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const approvalId =
      typeof parsedBody.value.approval_id === "string" ? parsedBody.value.approval_id.trim() : "";
    if (!approvalId) {
      return jsonErr(c, 400, "INVALID_INPUT", "approval_id is required to clear context taint.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM v9_context_taint_marks WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(taintId, actor.orgId, actor.roomId)
      .first<V9ContextTaintMarkRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Context taint mark was not found.");
    }

    const nowIso = new Date().toISOString();
    const approvedHitl = await c.env.DB.prepare(
      `SELECT id FROM risky_action_approvals
       WHERE id = ? AND org_id = ? AND room_id = ?
         AND status = 'approved'
         AND action_kind = 'external_send'
         AND expires_at > ?
         AND decided_at IS NOT NULL
         AND decided_at >= ?
       LIMIT 1`,
    )
      .bind(approvalId, actor.orgId, actor.roomId, nowIso, existing.created_at)
      .first<{ id: string }>();

    if (!approvedHitl) {
      return jsonErr(
        c,
        403,
        "TAINTED_CONTEXT_HITL_REQUIRED",
        "A verified post-taint approved external_send risky_action_approvals receipt for this room is required to clear context taint.",
      );
    }

    const claimed = await c.env.DB.prepare(
      `INSERT INTO v9_taint_approval_redemptions (
         approval_id, org_id, room_id, redeemed_kind, target_ref, redeemed_by, redeemed_at
       ) VALUES (?, ?, ?, 'taint_clear', ?, ?, ?)
       ON CONFLICT(approval_id) DO NOTHING`,
    )
      .bind(approvalId, actor.orgId, actor.roomId, taintId, actor.actorId, nowIso)
      .run();

    if ((claimed.meta.changes ?? 0) === 0) {
      return jsonErr(
        c,
        403,
        "TAINTED_CONTEXT_HITL_REQUIRED",
        "This HITL approval_id has already been redeemed and cannot be reused.",
      );
    }

    const updated = await c.env.DB.prepare(
      `UPDATE v9_context_taint_marks
       SET status = 'cleared_by_hitl', cleared_by_approval_id = ?
       WHERE id = ? AND org_id = ? AND room_id = ?
       RETURNING *`,
    )
      .bind(approvalId, taintId, actor.orgId, actor.roomId)
      .first<V9ContextTaintMarkRow>();

    await recordRoomActivity(
      c.env.DB,
      actor,
      "v9.firewall.taint.cleared",
      `${taintId}:${approvalId}`,
    );
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: "v9.firewall.taint.cleared",
      targetType: "v9_context_taint_mark",
      targetId: taintId,
      metadata: {
        room_id: actor.roomId,
        approval_id: approvalId,
      },
    });

    return c.json({
      ok: true,
      taint: serializeTaintMark(updated!),
    });
  });

  // Layer 4 — Per-Agent Egress Domain Allowlist Policies
  app.put("/orgs/:orgId/security/egress-policies/:employeeId", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const employeeId = c.req.param("employeeId");
    if (!isId(employeeId, "emp")) {
      return jsonErr(c, 404, "NOT_FOUND", "Employee was not found.");
    }

    const employee = await c.env.DB.prepare(
      `SELECT id FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(auth.orgId, employeeId)
      .first<{ id: string }>();
    if (!employee) {
      return jsonErr(c, 404, "NOT_FOUND", "Employee was not found.");
    }

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const mode = typeof body.mode === "string" ? body.mode.trim() : "";
    if (mode !== "allowlist" && mode !== "deny_all") {
      return jsonErr(c, 400, "INVALID_INPUT", "mode must be 'allowlist' or 'deny_all'.");
    }

    const rawDomains = body.allowed_domains === undefined ? [] : body.allowed_domains;
    if (!Array.isArray(rawDomains) || rawDomains.length > MAX_ALLOWED_DOMAINS) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `allowed_domains must be an array of at most ${MAX_ALLOWED_DOMAINS} domain patterns.`,
      );
    }

    const normalizedDomains: string[] = [];
    const seen = new Set<string>();
    for (const entry of rawDomains) {
      if (typeof entry !== "string") {
        return jsonErr(
          c,
          400,
          "INVALID_EGRESS_DOMAIN",
          "Each allowed_domains entry must be a valid public domain pattern.",
        );
      }
      const norm = normalizeAllowedEgressDomainPattern(entry);
      if (!norm) {
        return jsonErr(
          c,
          400,
          "INVALID_EGRESS_DOMAIN",
          `Invalid or disallowed egress domain pattern: '${entry.slice(0, 80)}'.`,
        );
      }
      if (!seen.has(norm)) {
        seen.add(norm);
        normalizedDomains.push(norm);
      }
    }

    const requireIpPinning = body.require_ip_pinning === undefined ? true : body.require_ip_pinning;
    if (typeof requireIpPinning !== "boolean") {
      return jsonErr(c, 400, "INVALID_INPUT", "require_ip_pinning must be a boolean.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT id FROM v9_agent_egress_policies WHERE org_id = ? AND employee_id = ? LIMIT 1`,
    )
      .bind(auth.orgId, employeeId)
      .first<{ id: string }>();

    const policyId = existing?.id ?? `v9ep_${randomHex(16)}`;
    const nowIso = new Date().toISOString();

    const saved = await c.env.DB.prepare(
      `INSERT INTO v9_agent_egress_policies (
         id, org_id, employee_id, mode, allowed_domains_json, require_ip_pinning,
         updated_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id, employee_id) DO UPDATE SET
         mode = excluded.mode,
         allowed_domains_json = excluded.allowed_domains_json,
         require_ip_pinning = excluded.require_ip_pinning,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at
       RETURNING *`,
    )
      .bind(
        policyId,
        auth.orgId,
        employeeId,
        mode,
        JSON.stringify(normalizedDomains),
        requireIpPinning ? 1 : 0,
        auth.userId,
        nowIso,
        nowIso,
      )
      .first<V9AgentEgressPolicyRow>();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "role.change",
      action: "v9.firewall.egress_policy.updated",
      targetType: "employee",
      targetId: employeeId,
      metadata: {
        policy_id: saved!.id,
        mode,
        allowed_domains: normalizedDomains,
        require_ip_pinning: requireIpPinning,
      },
    });

    return c.json({
      policy: serializeEgressPolicy(saved!),
    });
  });

  app.get("/orgs/:orgId/security/egress-policies/:employeeId", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const employeeId = c.req.param("employeeId");
    if (!isId(employeeId, "emp")) {
      return jsonErr(c, 404, "NOT_FOUND", "Employee was not found.");
    }

    const employee = await c.env.DB.prepare(
      `SELECT id FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(auth.orgId, employeeId)
      .first<{ id: string }>();
    if (!employee) {
      return jsonErr(c, 404, "NOT_FOUND", "Employee was not found.");
    }

    const row = await c.env.DB.prepare(
      `SELECT * FROM v9_agent_egress_policies WHERE org_id = ? AND employee_id = ? LIMIT 1`,
    )
      .bind(auth.orgId, employeeId)
      .first<V9AgentEgressPolicyRow>();

    return c.json({
      configured: Boolean(row),
      org_id: auth.orgId,
      employee_id: employeeId,
      policy: row ? serializeEgressPolicy(row) : null,
    });
  });
}
