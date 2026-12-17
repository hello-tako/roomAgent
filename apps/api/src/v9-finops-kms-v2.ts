import { isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { applyD1BookmarkHeader, openReadDbSession } from "./d1-session";
import { resolveHttpPrincipal } from "./http-principal";
import { limitedBody } from "./platform-control";
import { recordRoomActivity, type RoomActor } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { canonicalizeJcs } from "./v9-agent-firewall";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import {
  enforceW7RoomRbacIfEnabled,
  isOrgAbuseLocked,
  resolveW7HumanRole,
} from "./w7-team-enterprise-growth";
import { revealSigningSecret, WebhookKeyMissingError } from "./webhooks-route";

declare global {
  interface Env {
    KMS_MASTER_KEK?: string;
    WEBHOOK_ENCRYPTION_KEY?: string;
  }
}

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;
type FinopsKmsErrorStatus = 400 | 401 | 402 | 403 | 404 | 409 | 410 | 413 | 429 | 500 | 503;

const MAX_JSON_BODY_BYTES = 65_536;
const MODEL_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const PROVIDER_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const HEX_IV_24_RE = /^[0-9a-f]{24}$/i;
const HEX_MIN_TAG_32_RE = /^[0-9a-f]{32,}$/i;
const POSITIVE_INT_STR_RE = /^[1-9]\d*$/;

const PING_PONG_WINDOW_MS = 120_000;
const PING_PONG_TURN_THRESHOLD = 6;
const EWMA_SHORT_WINDOW_MS = 60_000;
const EWMA_BASELINE_LOOKBACK_MS = 15 * 60_000;
const EWMA_MIN_TURNS_FOR_SPIKE = 3;
const EWMA_ALPHA = 0.3;
const KMS_ROTATION_INTERVAL_MS = 90 * 86_400_000;
const KMS_KEK_ID_MASTER_V2 = "kek_master_v2";
const KMS_KEK_ID_WEBHOOK_V1 = "kek_webhook_v1";
const KMS_REWRAP_LIMIT = 500;
const KMS_REWRAP_BATCH_CHUNK_SIZE = 25;
const KMS_SHREDDED_TOMBSTONE = "shredded:v2";
const READONLY_SCOPES = new Set(["room.read", "task.read", "artifact.read"]);

const HKDF_SALT = new TextEncoder().encode("kumiro:kms:hkdf:salt:v2");
const HKDF_INFO = new TextEncoder().encode("kumiro:kms:kek:v2");

export type V9ModelTier = "flagship" | "balanced" | "economy";
export type V9FinopsAttestationKind = "gateway_verified" | "self_reported_byok";
export type V9CircuitBreakerTripReason =
  "ewma_velocity_spike" | "a2a_ping_pong_6turn" | "budget_hard_cap";
export type V9CircuitBreakerStatus = "tripped" | "reset";
export type V9KmsDekStatus = "active" | "retiring" | "shredded";

export interface V9ModelPricingCatalogRow {
  org_id?: string;
  model_id: string;
  provider: string;
  tier: V9ModelTier;
  input_microcents_per_1m: number;
  output_microcents_per_1m: number;
  downgrade_model_id: string | null;
  updated_at: string;
}

export interface V9ModelPricingCatalogEntry extends V9ModelPricingCatalogRow {
  is_override: boolean;
}

export interface V9DepartmentBudgetRow {
  id: string;
  org_id: string;
  department_id: string;
  monthly_limit_microcents: number;
  daily_limit_microcents: number;
  soft_downgrade_pct: number;
  hard_stop_pct: number;
  spent_month_microcents: number;
  spent_day_microcents: number;
  month_key: string;
  day_key: string;
  updated_by: string;
  updated_at: string;
}

export interface NormalizedV9DepartmentBudget extends V9DepartmentBudgetRow {
  department_name?: string;
  monthly_utilization_pct: number;
  daily_utilization_pct: number;
  utilization_pct: number;
}

export interface V9FinopsMicrocentLedgerRow {
  id: string;
  org_id: string;
  department_id: string | null;
  room_id: string | null;
  task_id: string | null;
  employee_id: string;
  provider: string;
  requested_model: string;
  routed_model: string;
  attestation_kind: V9FinopsAttestationKind;
  input_tokens: number;
  output_tokens: number;
  cost_microcents: number;
  created_at: string;
}

export interface V9CircuitBreakerTripRow {
  id: string;
  org_id: string;
  room_id: string;
  employee_id: string | null;
  trip_reason: V9CircuitBreakerTripReason;
  status: V9CircuitBreakerStatus;
  details_json: string;
  tripped_at: string;
  reset_by: string | null;
  reset_at: string | null;
}

export interface SerializedV9CircuitBreakerTrip extends V9CircuitBreakerTripRow {
  details: Record<string, unknown>;
}

interface V9OrgKmsDekRow {
  id: string;
  org_id: string;
  dek_version: number;
  wrapped_dek_b64: string | null;
  wrap_iv_b64: string | null;
  kek_id: string;
  status: V9KmsDekStatus;
  rotate_due_at: string;
  shredded_at: string | null;
  shred_receipt_sha256: string | null;
  created_at: string;
}

interface V9OrgKmsDekMetadataRow {
  id: string;
  org_id: string;
  dek_version: number;
  kek_id: string;
  status: V9KmsDekStatus;
  rotate_due_at: string;
  shredded_at: string | null;
  shred_receipt_sha256: string | null;
  created_at: string;
}

/**
 * Canonical built-in default pricing catalog in integer microcents per 1M tokens
 * (`1 cent = 1,000,000 microcents`; e.g. `$3.00 / 1M = 300,000,000 microcents`).
 */
export const DEFAULT_V9_MODEL_PRICING_CATALOG: ReadonlyArray<V9ModelPricingCatalogRow> = [
  {
    model_id: "claude-opus-4-6",
    provider: "anthropic",
    tier: "flagship",
    input_microcents_per_1m: 1_500_000_000,
    output_microcents_per_1m: 7_500_000_000,
    downgrade_model_id: "claude-sonnet-4-6",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  {
    model_id: "claude-sonnet-4-6",
    provider: "anthropic",
    tier: "balanced",
    input_microcents_per_1m: 300_000_000,
    output_microcents_per_1m: 1_500_000_000,
    downgrade_model_id: "claude-haiku-4-5",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  {
    model_id: "claude-haiku-4-5",
    provider: "anthropic",
    tier: "economy",
    input_microcents_per_1m: 80_000_000,
    output_microcents_per_1m: 400_000_000,
    downgrade_model_id: null,
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  {
    model_id: "gpt-5.4",
    provider: "openai",
    tier: "flagship",
    input_microcents_per_1m: 250_000_000,
    output_microcents_per_1m: 1_000_000_000,
    downgrade_model_id: "gpt-5.4-mini",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  {
    model_id: "gpt-5.4-mini",
    provider: "openai",
    tier: "economy",
    input_microcents_per_1m: 15_000_000,
    output_microcents_per_1m: 60_000_000,
    downgrade_model_id: null,
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  {
    model_id: "gpt-4o",
    provider: "openai",
    tier: "flagship",
    input_microcents_per_1m: 250_000_000,
    output_microcents_per_1m: 1_000_000_000,
    downgrade_model_id: "gpt-4o-mini",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  {
    model_id: "gpt-4o-mini",
    provider: "openai",
    tier: "economy",
    input_microcents_per_1m: 15_000_000,
    output_microcents_per_1m: 60_000_000,
    downgrade_model_id: null,
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  {
    model_id: "gemini-2.5-pro",
    provider: "gemini",
    tier: "flagship",
    input_microcents_per_1m: 125_000_000,
    output_microcents_per_1m: 1_000_000_000,
    downgrade_model_id: "gemini-2.5-flash",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  {
    model_id: "gemini-2.5-flash",
    provider: "gemini",
    tier: "economy",
    input_microcents_per_1m: 30_000_000,
    output_microcents_per_1m: 250_000_000,
    downgrade_model_id: null,
    updated_at: "2026-01-01T00:00:00.000Z",
  },
];

export type KmsErrorCode =
  | "KMS_KEK_UNCONFIGURED"
  | "KMS_TENANT_MISMATCH"
  | "KMS_ORG_CRYPTO_SHREDDED"
  | "KMS_CIPHERTEXT_INVALID"
  | "KMS_DEK_NOT_FOUND"
  | "KMS_DECRYPT_FAILED";

export class KmsEnvelopeError extends Error {
  readonly code: KmsErrorCode;
  readonly httpStatus: FinopsKmsErrorStatus;

  constructor(code: KmsErrorCode, message: string, httpStatus: FinopsKmsErrorStatus) {
    super(message);
    this.name = "KmsEnvelopeError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function makeV9Id(prefix: "fbg" | "fmc" | "cbt" | "dek"): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

function jsonErr(
  c: Ctx,
  status: FinopsKmsErrorStatus,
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

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed JSON details fallback.
  }
  return {};
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function readBoundedRawBody(
  c: Ctx,
): Promise<{ ok: true; raw: string } | { ok: false; response: Response }> {
  const declaredLen = c.req.header("content-length");
  if (declaredLen !== undefined && declaredLen.trim() !== "") {
    const parsedLen = Number(declaredLen);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > MAX_JSON_BODY_BYTES) {
      return {
        ok: false,
        response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB limit."),
      };
    }
  }
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, MAX_JSON_BODY_BYTES);
  } catch {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "Invalid request body stream."),
    };
  }
  if (raw === null) {
    return {
      ok: false,
      response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB limit."),
    };
  }
  return { ok: true, raw };
}

function parseBoundedJsonObject(
  c: Ctx,
  raw: string,
  options?: { allowEmpty?: boolean },
): { ok: true; value: Record<string, unknown> } | { ok: false; response: Response } {
  if (options?.allowEmpty && raw.trim() === "") {
    return { ok: true, value: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "Valid JSON object body is required."),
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

function mapPrincipalDenialResponse(c: Ctx, reason: string, forbiddenMessage: string): Response {
  if (reason === "TENANT_BOUNDARY") {
    return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
  }
  if (reason === "CSRF_INVALID") {
    return jsonErr(c, 403, "CSRF_INVALID", "Valid CSRF double-submit token is required.");
  }
  if (reason === "SESSION_INVALID" || reason === "SESSION_EXPIRED") {
    return jsonErr(c, 401, reason, "Authentication failed.");
  }
  return jsonErr(c, 403, "FORBIDDEN", forbiddenMessage);
}

async function isTrueHumanOrgOwner(
  db: Pick<D1Database, "prepare">,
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

async function isActiveHumanOrgOwnerOrAdmin(
  env: Env,
  db: Pick<D1Database, "prepare">,
  orgId: string,
  userId: string,
): Promise<{ exists: boolean; allowed: boolean; isOwner: boolean }> {
  const [orgRow, memberRow, described] = await Promise.all([
    db
      .prepare(`SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active'`)
      .bind(orgId)
      .first<{ created_by_user_id: string }>(),
    db
      .prepare(
        `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
      )
      .bind(orgId, userId)
      .first<{ role: string; status: string }>(),
    env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
      orgId,
      actorType: "human",
      actorId: userId,
    }),
  ]);

  if (!orgRow) {
    return { exists: false, allowed: false, isOwner: false };
  }

  const isPrimaryOwner = orgRow.created_by_user_id === userId;
  const isOwner =
    (memberRow !== null && memberRow.status === "active" && memberRow.role === "owner") ||
    (isPrimaryOwner && (memberRow === null || memberRow.status === "active"));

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
    return { exists: true, allowed: false, isOwner: false };
  }

  if (isUltraFlagEnabled(env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(env, orgId, userId);
    if (!w7Role.active || (w7Role.role !== "owner" && w7Role.role !== "admin")) {
      return { exists: true, allowed: false, isOwner: false };
    }
    return { exists: true, allowed: true, isOwner: w7Role.role === "owner" };
  }

  return { exists: true, allowed: true, isOwner };
}

async function requireHumanOrgMember(
  c: Ctx,
  db: Pick<D1Database, "prepare">,
): Promise<{ ok: true; orgId: string; userId: string } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  let principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "room.read",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" && principal.reason === "NO_SCOPE") {
    principal = await resolveHttpPrincipal(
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
  }
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    return {
      ok: false,
      response: mapPrincipalDenialResponse(
        c,
        principal.reason,
        "Active human organization membership is required.",
      ),
    };
  }
  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "FinOps summary requires a human operator."),
    };
  }
  if (await isOrgAbuseLocked(db, orgId)) {
    return {
      ok: false,
      response: jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse."),
    };
  }

  const [orgRow, memberRow] = await Promise.all([
    db
      .prepare(`SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active'`)
      .bind(orgId)
      .first<{ created_by_user_id: string }>(),
    db
      .prepare(`SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`)
      .bind(orgId, principal.actorId)
      .first<{ status: string }>(),
  ]);
  if (!orgRow) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }
  const activeMember = memberRow
    ? memberRow.status === "active"
    : orgRow.created_by_user_id === principal.actorId;
  if (!activeMember) {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Active organization membership is required."),
    };
  }
  if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(c.env, orgId, principal.actorId);
    if (!w7Role.active) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "Active W7 organization membership is required."),
      };
    }
  }

  return { ok: true, orgId, userId: principal.actorId };
}

async function requireHumanOrgOwnerOrAdmin(
  c: Ctx,
  db: Pick<D1Database, "prepare"> = c.env.DB,
): Promise<
  { ok: true; orgId: string; userId: string; isOwner: boolean } | { ok: false; response: Response }
> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  let principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "organization.policy.manage",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" && principal.reason === "NO_SCOPE") {
    principal = await resolveHttpPrincipal(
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
  }
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    return {
      ok: false,
      response: mapPrincipalDenialResponse(
        c,
        principal.reason,
        "Active organization owner or admin human session is required.",
      ),
    };
  }
  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Human owner or admin operator is required."),
    };
  }
  if (await isOrgAbuseLocked(db, orgId)) {
    return {
      ok: false,
      response: jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse."),
    };
  }

  const check = await isActiveHumanOrgOwnerOrAdmin(c.env, db, orgId, principal.actorId);
  if (!check.exists) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }
  if (!check.allowed) {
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
  return { ok: true, orgId, userId: principal.actorId, isOwner: check.isOwner };
}

async function requireHumanTrueOrgOwner(
  c: Ctx,
): Promise<{ ok: true; orgId: string; userId: string } | { ok: false; response: Response }> {
  const adminCheck = await requireHumanOrgOwnerOrAdmin(c);
  if (!adminCheck.ok) return adminCheck;

  const trueOwner = await isTrueHumanOrgOwner(c.env.DB, adminCheck.orgId, adminCheck.userId);
  if (!trueOwner || !adminCheck.isOwner) {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Organization owner privilege is required for KMS key lifecycle operations.",
      ),
    };
  }
  return { ok: true, orgId: adminCheck.orgId, userId: adminCheck.userId };
}

// ============================================================================
// Part 1: FinOps Microcents Catalog, Department Budgets, Router & Breakers
// ============================================================================

/** Loads the org-scoped merged pricing catalog (canonical built-in defaults overlaid by per-org D1 overrides/custom models). */
export async function loadMergedModelPricingCatalog(
  db: Pick<D1Database, "prepare">,
  orgId: string,
): Promise<Map<string, V9ModelPricingCatalogEntry>> {
  const map = new Map<string, V9ModelPricingCatalogEntry>();
  for (const item of DEFAULT_V9_MODEL_PRICING_CATALOG) {
    map.set(item.model_id, { ...item, is_override: false });
  }
  const overrides = await db
    .prepare(
      `SELECT org_id, model_id, provider, tier, input_microcents_per_1m, output_microcents_per_1m,
              downgrade_model_id, updated_at
       FROM v9_model_pricing_catalog
       WHERE org_id = ?
       ORDER BY model_id ASC`,
    )
    .bind(orgId)
    .all<V9ModelPricingCatalogRow>();
  for (const row of overrides.results ?? []) {
    map.set(row.model_id, {
      ...row,
      downgrade_model_id: row.downgrade_model_id ?? null,
      is_override: true,
    });
  }
  return map;
}

function wouldIntroduceDowngradeCycle(
  catalog: Map<string, V9ModelPricingCatalogEntry>,
  modelId: string,
  downgradeModelId: string | null,
): boolean {
  if (!downgradeModelId) {
    return false;
  }
  if (downgradeModelId === modelId) {
    return true;
  }
  const visited = new Set<string>([modelId]);
  let cursor: string | null = downgradeModelId;
  while (cursor) {
    if (visited.has(cursor)) {
      return true;
    }
    visited.add(cursor);
    cursor =
      cursor === modelId ? downgradeModelId : (catalog.get(cursor)?.downgrade_model_id ?? null);
  }
  return false;
}

/**
 * Deterministically computes exact integer microcent cost (`1 cent = 1,000,000 microcents`)
 * using BigInt intermediate arithmetic to prevent IEEE-754 precision drift or overflow.
 */
export function calculateModelCostMicrocents(
  pricing: Pick<V9ModelPricingCatalogRow, "input_microcents_per_1m" | "output_microcents_per_1m">,
  inputTokens: number,
  outputTokens: number,
): number {
  const inTok = Math.max(0, Math.floor(inputTokens));
  const outTok = Math.max(0, Math.floor(outputTokens));
  if (inTok === 0 && outTok === 0) {
    return 0;
  }
  const numerator =
    BigInt(inTok) * BigInt(pricing.input_microcents_per_1m) +
    BigInt(outTok) * BigInt(pricing.output_microcents_per_1m);
  const costBig = numerator === 0n ? 0n : (numerator + 999_999n) / 1_000_000n;
  if (costBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("FINOPS_COST_OVERFLOW");
  }
  return Number(costBig);
}

function computeUtilizationPct(spent: number, limit: number): number {
  if (limit <= 0) {
    return spent > 0 ? 100 : 100;
  }
  return Number(((spent * 100) / limit).toFixed(2));
}

export function normalizeDepartmentBudgetRow(
  row: V9DepartmentBudgetRow & { department_name?: string },
  nowIso: string = new Date().toISOString(),
): NormalizedV9DepartmentBudget {
  const currentMonthKey = nowIso.slice(0, 7);
  const currentDayKey = nowIso.slice(0, 10);
  const spentMonth = row.month_key === currentMonthKey ? row.spent_month_microcents : 0;
  const spentDay = row.day_key === currentDayKey ? row.spent_day_microcents : 0;
  const monthlyUtil = computeUtilizationPct(spentMonth, row.monthly_limit_microcents);
  const dailyUtil = computeUtilizationPct(spentDay, row.daily_limit_microcents);
  return {
    id: row.id,
    org_id: row.org_id,
    department_id: row.department_id,
    ...(row.department_name !== undefined ? { department_name: row.department_name } : {}),
    monthly_limit_microcents: row.monthly_limit_microcents,
    daily_limit_microcents: row.daily_limit_microcents,
    soft_downgrade_pct: row.soft_downgrade_pct,
    hard_stop_pct: row.hard_stop_pct,
    spent_month_microcents: spentMonth,
    spent_day_microcents: spentDay,
    month_key: currentMonthKey,
    day_key: currentDayKey,
    monthly_utilization_pct: monthlyUtil,
    daily_utilization_pct: dailyUtil,
    utilization_pct: Math.max(monthlyUtil, dailyUtil),
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  };
}

function serializeCircuitBreakerTrip(row: V9CircuitBreakerTripRow): SerializedV9CircuitBreakerTrip {
  return {
    ...row,
    details: parseJsonObjectSafe(row.details_json),
  };
}

function isBudgetCurrentlyAtOrAbovePct(
  spentMonth: number,
  spentDay: number,
  budget: Pick<V9DepartmentBudgetRow, "monthly_limit_microcents" | "daily_limit_microcents">,
  thresholdPct: number,
): boolean {
  if (budget.monthly_limit_microcents <= 0 || budget.daily_limit_microcents <= 0) {
    return true;
  }
  const monthReached =
    BigInt(spentMonth) * 100n >= BigInt(budget.monthly_limit_microcents) * BigInt(thresholdPct);
  const dayReached =
    BigInt(spentDay) * 100n >= BigInt(budget.daily_limit_microcents) * BigInt(thresholdPct);
  return monthReached || dayReached;
}

function wouldCostExceedHardStop(
  spentMonth: number,
  spentDay: number,
  additionalMicrocents: number,
  budget: Pick<
    V9DepartmentBudgetRow,
    "monthly_limit_microcents" | "daily_limit_microcents" | "hard_stop_pct"
  >,
): boolean {
  if (budget.monthly_limit_microcents <= 0 || budget.daily_limit_microcents <= 0) {
    return true;
  }
  if (additionalMicrocents <= 0) {
    return isBudgetCurrentlyAtOrAbovePct(spentMonth, spentDay, budget, budget.hard_stop_pct);
  }
  const monthExceeds =
    BigInt(spentMonth + additionalMicrocents) * 100n >
    BigInt(budget.monthly_limit_microcents) * BigInt(budget.hard_stop_pct);
  const dayExceeds =
    BigInt(spentDay + additionalMicrocents) * 100n >
    BigInt(budget.daily_limit_microcents) * BigInt(budget.hard_stop_pct);
  return monthExceeds || dayExceeds;
}

function resolveDowngradedModelAlongChain(input: {
  requested: V9ModelPricingCatalogEntry;
  catalog: Map<string, V9ModelPricingCatalogEntry>;
  budget: NormalizedV9DepartmentBudget;
  inputTokens: number;
  outputTokens: number;
}): { routed: V9ModelPricingCatalogEntry; downgraded: boolean } {
  const visited = new Set<string>([input.requested.model_id]);
  const chain: V9ModelPricingCatalogEntry[] = [];
  let cursor: V9ModelPricingCatalogEntry | undefined = input.requested;

  for (let hop = 0; hop < 8; hop += 1) {
    const nextId = cursor?.downgrade_model_id;
    if (!nextId || visited.has(nextId)) break;
    const nextEntry = input.catalog.get(nextId);
    if (!nextEntry) break;
    visited.add(nextId);
    chain.push(nextEntry);
    cursor = nextEntry;
  }

  const firstHop = chain[0];
  if (!firstHop) {
    return { routed: input.requested, downgraded: false };
  }
  if (chain.length === 1) {
    return { routed: firstHop, downgraded: true };
  }

  // Walk deeper down multi-hop chains (e.g. opus -> sonnet -> haiku) when in the upper half of
  // [soft_downgrade_pct, hard_stop_pct) OR when the intermediate tier would exceed hard_stop_pct.
  const criticalPct = Math.ceil((input.budget.soft_downgrade_pct + input.budget.hard_stop_pct) / 2);
  const inCriticalSoftZone = isBudgetCurrentlyAtOrAbovePct(
    input.budget.spent_month_microcents,
    input.budget.spent_day_microcents,
    input.budget,
    criticalPct,
  );
  if (inCriticalSoftZone) {
    return { routed: chain[chain.length - 1]!, downgraded: true };
  }

  for (const candidate of chain) {
    const candidateCost = calculateModelCostMicrocents(
      candidate,
      input.inputTokens,
      input.outputTokens,
    );
    if (
      !wouldCostExceedHardStop(
        input.budget.spent_month_microcents,
        input.budget.spent_day_microcents,
        candidateCost,
        input.budget,
      )
    ) {
      return { routed: candidate, downgraded: true };
    }
  }

  return { routed: chain[chain.length - 1]!, downgraded: true };
}

async function insertOrReuseActiveTrip(
  db: D1Database,
  input: {
    orgId: string;
    roomId: string;
    employeeId: string | null;
    tripReason: V9CircuitBreakerTripReason;
    details: Record<string, unknown>;
    nowIso: string;
  },
): Promise<V9CircuitBreakerTripRow> {
  const existing = await db
    .prepare(
      `SELECT * FROM v9_circuit_breaker_trips
       WHERE org_id = ? AND room_id = ? AND status = 'tripped' AND trip_reason = ?
       ORDER BY tripped_at DESC
       LIMIT 1`,
    )
    .bind(input.orgId, input.roomId, input.tripReason)
    .first<V9CircuitBreakerTripRow>();
  if (existing) {
    return existing;
  }

  const trip: V9CircuitBreakerTripRow = {
    id: makeV9Id("cbt"),
    org_id: input.orgId,
    room_id: input.roomId,
    employee_id: input.employeeId,
    trip_reason: input.tripReason,
    status: "tripped",
    details_json: JSON.stringify(input.details),
    tripped_at: input.nowIso,
    reset_by: null,
    reset_at: null,
  };

  await db
    .prepare(
      `INSERT INTO v9_circuit_breaker_trips (
         id, org_id, room_id, employee_id, trip_reason, status, details_json, tripped_at
       ) VALUES (?, ?, ?, ?, ?, 'tripped', ?, ?)`,
    )
    .bind(
      trip.id,
      trip.org_id,
      trip.room_id,
      trip.employee_id,
      trip.trip_reason,
      trip.details_json,
      trip.tripped_at,
    )
    .run();

  return trip;
}

async function detectA2APingPong6TurnLoop(
  env: Env,
  input: {
    orgId: string;
    roomId: string;
    employeeId: string;
    actorType: "human" | "employee";
    actorId: string;
    reportedConsecutiveAgentTurns?: number;
    skipOnZeroTokenNoOpPing?: boolean;
    latestResetAtIso: string | null;
    nowMs: number;
  },
): Promise<{
  tripped: boolean;
  consecutiveTurns: number;
  distinctAgents: string[];
  source: "caller_reported" | "room_messages" | "finops_ledger" | "none";
}> {
  if (input.skipOnZeroTokenNoOpPing) {
    return {
      tripped: false,
      consecutiveTurns: 0,
      distinctAgents: [],
      source: "none",
    };
  }

  if (
    input.reportedConsecutiveAgentTurns !== undefined &&
    input.reportedConsecutiveAgentTurns >= PING_PONG_TURN_THRESHOLD
  ) {
    return {
      tripped: true,
      consecutiveTurns: input.reportedConsecutiveAgentTurns,
      distinctAgents: [input.employeeId],
      source: "caller_reported",
    };
  }

  const cutoff120sIso = new Date(input.nowMs - PING_PONG_WINDOW_MS).toISOString();
  let windowFloorIso =
    input.latestResetAtIso && input.latestResetAtIso > cutoff120sIso
      ? input.latestResetAtIso
      : cutoff120sIso;

  // Check RoomDO live message history when accessible for intervening human messages or >= 6 rapid agent messages.
  let roomConsecutiveAgentMsgs = 0;
  const roomAgents = new Set<string>();
  try {
    if (env.ROOM) {
      const history = await env.ROOM.getByName(`room:${input.orgId}:${input.roomId}`).history({
        orgId: input.orgId,
        roomId: input.roomId,
        actorType: input.actorType,
        actorId: input.actorId,
        limit: 30,
      });
      if (history.decision === "ALLOW" && Array.isArray(history.events)) {
        for (const ev of history.events) {
          const evAt = typeof ev.data?.at === "string" ? ev.data.at : null;
          if (ev.type === "message.created") {
            if (ev.data?.actor_type === "human") {
              if (evAt && evAt > windowFloorIso) {
                windowFloorIso = evAt;
              }
              roomConsecutiveAgentMsgs = 0;
              roomAgents.clear();
            } else if (ev.data?.actor_type === "employee") {
              if (!evAt || evAt >= windowFloorIso) {
                roomConsecutiveAgentMsgs += 1;
                if (typeof ev.data.actor_id === "string") {
                  roomAgents.add(ev.data.actor_id);
                }
              }
            }
          }
        }
      }
    }
  } catch {
    // Fallback cleanly to D1 ledger + activity tables when RoomDO is uninitialized for the caller.
  }

  if (roomConsecutiveAgentMsgs >= PING_PONG_TURN_THRESHOLD) {
    return {
      tripped: true,
      consecutiveTurns: roomConsecutiveAgentMsgs,
      distinctAgents: [...roomAgents],
      source: "room_messages",
    };
  }

  // Check D1 human thread messages & human room_activity timestamps inside the 120s window.
  const [latestHumanActivity, latestHumanThreadMsg] = await Promise.all([
    env.DB.prepare(
      `SELECT MAX(created_at) AS latest_at
       FROM room_activity
       WHERE org_id = ? AND room_id = ? AND actor_id LIKE 'usr_%' AND created_at >= ?`,
    )
      .bind(input.orgId, input.roomId, windowFloorIso)
      .first<{ latest_at: string | null }>()
      .catch(() => null),
    env.DB.prepare(
      `SELECT MAX(m.created_at) AS latest_at
       FROM w3_thread_messages m
       JOIN w3_message_threads t ON t.id = m.thread_id AND t.org_id = m.org_id
       WHERE m.org_id = ? AND t.room_id = ? AND m.author_type = 'human' AND m.created_at >= ?`,
    )
      .bind(input.orgId, input.roomId, windowFloorIso)
      .first<{ latest_at: string | null }>()
      .catch(() => null),
  ]);

  if (latestHumanActivity?.latest_at && latestHumanActivity.latest_at > windowFloorIso) {
    windowFloorIso = latestHumanActivity.latest_at;
  }
  if (latestHumanThreadMsg?.latest_at && latestHumanThreadMsg.latest_at > windowFloorIso) {
    windowFloorIso = latestHumanThreadMsg.latest_at;
  }

  const recentLedger = await env.DB.prepare(
    `SELECT employee_id, created_at
     FROM v9_finops_microcent_ledger
     WHERE org_id = ? AND room_id = ? AND created_at > ?
       AND (input_tokens + output_tokens) > 0
     ORDER BY created_at DESC
     LIMIT 12`,
  )
    .bind(input.orgId, input.roomId, windowFloorIso)
    .all<{ employee_id: string; created_at: string }>();

  const rows = recentLedger.results ?? [];
  if (rows.length >= PING_PONG_TURN_THRESHOLD) {
    const distinct = [...new Set(rows.map((r) => r.employee_id))];
    return {
      tripped: true,
      consecutiveTurns: rows.length,
      distinctAgents: distinct,
      source: "finops_ledger",
    };
  }

  return {
    tripped: false,
    consecutiveTurns: Math.max(roomConsecutiveAgentMsgs, rows.length),
    distinctAgents: [],
    source: "none",
  };
}

async function evaluateEwmaVelocityBreaker(
  db: D1Database,
  input: {
    orgId: string;
    roomId: string;
    currentTurnCostMicrocents: number;
    dailyLimitMicrocents: number | null;
    ewmaSpikeLimitMicrocentsPerMin?: number;
    latestResetAtIso: string | null;
    nowMs: number;
  },
): Promise<{
  tripped: boolean;
  window60sMicrocents: number;
  ewmaVelocityMicrocentsPerMin: number;
  baselineEwmaMicrocentsPerMin: number;
  thresholdMicrocentsPerMin: number | null;
  turnsIn60s: number;
}> {
  const lookbackStartIso = new Date(input.nowMs - EWMA_BASELINE_LOOKBACK_MS).toISOString();
  const floorIso =
    input.latestResetAtIso && input.latestResetAtIso > lookbackStartIso
      ? input.latestResetAtIso
      : lookbackStartIso;

  const shortCutoffMs = input.nowMs - EWMA_SHORT_WINDOW_MS;
  const shortCutoffIso = new Date(shortCutoffMs).toISOString();
  const effectiveShortStartIso =
    input.latestResetAtIso && input.latestResetAtIso > shortCutoffIso
      ? input.latestResetAtIso
      : shortCutoffIso;

  const history = await db
    .prepare(
      `SELECT cost_microcents, created_at
       FROM v9_finops_microcent_ledger
       WHERE org_id = ? AND room_id = ? AND created_at > ?
       ORDER BY created_at ASC
       LIMIT 500`,
    )
    .bind(input.orgId, input.roomId, floorIso)
    .all<{ cost_microcents: number; created_at: string }>();

  const rows = history.results ?? [];
  const baselineBuckets = new Array<number>(14).fill(0);
  let priorShortSpent = 0;
  let priorShortTurns = 0;

  for (const row of rows) {
    if (row.created_at > effectiveShortStartIso) {
      priorShortSpent += row.cost_microcents;
      priorShortTurns += 1;
    } else {
      const ts = Date.parse(row.created_at);
      if (Number.isFinite(ts) && ts <= shortCutoffMs) {
        const minsAgo = Math.floor((shortCutoffMs - ts) / 60_000);
        if (minsAgo >= 0 && minsAgo < baselineBuckets.length) {
          const idx = baselineBuckets.length - 1 - minsAgo;
          baselineBuckets[idx] = (baselineBuckets[idx] ?? 0) + row.cost_microcents;
        }
      }
    }
  }

  let baselineEwma = 0;
  for (const bucketSpend of baselineBuckets) {
    baselineEwma = EWMA_ALPHA * bucketSpend + (1 - EWMA_ALPHA) * baselineEwma;
  }

  const projected60sSpent = priorShortSpent + input.currentTurnCostMicrocents;
  const projectedTurnsIn60s =
    input.currentTurnCostMicrocents > 0 || priorShortTurns < EWMA_MIN_TURNS_FOR_SPIKE
      ? priorShortTurns + 1
      : priorShortTurns;

  const ewmaVelocityPerMin = Math.round(
    EWMA_ALPHA * projected60sSpent + (1 - EWMA_ALPHA) * baselineEwma,
  );

  const explicitLimit =
    input.ewmaSpikeLimitMicrocentsPerMin !== undefined &&
    Number.isSafeInteger(input.ewmaSpikeLimitMicrocentsPerMin) &&
    input.ewmaSpikeLimitMicrocentsPerMin > 0
      ? input.ewmaSpikeLimitMicrocentsPerMin
      : null;

  const dailyHalfThreshold =
    input.dailyLimitMicrocents !== null && input.dailyLimitMicrocents > 0
      ? Math.ceil(input.dailyLimitMicrocents * 0.5)
      : null;

  const effectiveThreshold =
    explicitLimit !== null && dailyHalfThreshold !== null
      ? Math.min(explicitLimit, dailyHalfThreshold)
      : (explicitLimit ?? dailyHalfThreshold);

  if (projectedTurnsIn60s < EWMA_MIN_TURNS_FOR_SPIKE || effectiveThreshold === null) {
    return {
      tripped: false,
      window60sMicrocents: projected60sSpent,
      ewmaVelocityMicrocentsPerMin: ewmaVelocityPerMin,
      baselineEwmaMicrocentsPerMin: Math.round(baselineEwma),
      thresholdMicrocentsPerMin: effectiveThreshold,
      turnsIn60s: projectedTurnsIn60s,
    };
  }

  const hitsExplicitSpike =
    explicitLimit !== null && Math.max(projected60sSpent, ewmaVelocityPerMin) >= explicitLimit;

  const hitsDailyHalfBurn =
    input.dailyLimitMicrocents !== null &&
    input.dailyLimitMicrocents > 0 &&
    BigInt(projected60sSpent) * 2n >= BigInt(input.dailyLimitMicrocents);

  return {
    tripped: hitsExplicitSpike || hitsDailyHalfBurn,
    window60sMicrocents: projected60sSpent,
    ewmaVelocityMicrocentsPerMin: ewmaVelocityPerMin,
    baselineEwmaMicrocentsPerMin: Math.round(baselineEwma),
    thresholdMicrocentsPerMin: effectiveThreshold,
    turnsIn60s: projectedTurnsIn60s,
  };
}

export interface RouteAndMeterFinopsTurnInput {
  orgId: string;
  roomId: string;
  departmentId?: string | null;
  taskId?: string | null;
  employeeId: string;
  requestedModel: string;
  inputTokens?: number;
  outputTokens?: number;
  attestationKind?: V9FinopsAttestationKind;
  consecutiveAgentTurns?: number;
  skipPingPongOnZeroTokenNoOp?: boolean;
  ewmaSpikeLimitMicrocentsPerMin?: number;
  commit?: boolean;
  actorType?: "human" | "employee";
  actorId?: string;
  nowMs?: number;
}

export type RouteAndMeterFinopsTurnResult =
  | {
      ok: true;
      allowed: true;
      org_id: string;
      room_id: string;
      department_id: string | null;
      task_id: string | null;
      employee_id: string;
      provider: string;
      requested_model: string;
      routed_model: string;
      downgraded: boolean;
      reason: "within_budget" | "soft_budget_threshold" | "no_department_budget";
      attestation_kind: V9FinopsAttestationKind;
      input_tokens: number;
      output_tokens: number;
      cost_microcents: number;
      committed: boolean;
      utilization_pct: number;
      department_budget: NormalizedV9DepartmentBudget | null;
      ledger_entry: V9FinopsMicrocentLedgerRow | null;
    }
  | {
      ok: false;
      status: 400 | 402 | 429;
      code:
        | "UNKNOWN_MODEL_PRICING"
        | "INVALID_INPUT"
        | "DEPARTMENT_BUDGET_EXCEEDED"
        | "FINOPS_CIRCUIT_BREAKER_TRIPPED";
      message: string;
      trip?: SerializedV9CircuitBreakerTrip;
      department_id?: string | null;
      utilization_pct?: number;
      hard_stop_pct?: number;
    };

/**
 * Real-Time FinOps Model Router, Department Budget Enforcer, EWMA Spend Velocity Breaker,
 * and A2A 6-Turn Ping-Pong Loop Circuit-Breaker.
 */
export async function routeAndMeterFinopsTurn(
  env: Env,
  input: RouteAndMeterFinopsTurnInput,
): Promise<RouteAndMeterFinopsTurnResult> {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const monthKey = nowIso.slice(0, 7);
  const dayKey = nowIso.slice(0, 10);

  const requestedModelId = input.requestedModel.trim();
  const inputTokens = Math.max(0, Math.floor(input.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.floor(input.outputTokens ?? 0));
  const attestationKind: V9FinopsAttestationKind = input.attestationKind ?? "gateway_verified";
  const shouldCommit =
    input.commit !== undefined
      ? input.commit
      : input.inputTokens !== undefined || input.outputTokens !== undefined;

  // 1. Check active circuit breaker trips for (orgId, roomId).
  const [activeTripsRes, latestResetRow] = await Promise.all([
    env.DB.prepare(
      `SELECT * FROM v9_circuit_breaker_trips
       WHERE org_id = ? AND room_id = ? AND status = 'tripped'
       ORDER BY tripped_at DESC`,
    )
      .bind(input.orgId, input.roomId)
      .all<V9CircuitBreakerTripRow>(),
    env.DB.prepare(
      `SELECT MAX(reset_at) AS latest_reset_at
       FROM v9_circuit_breaker_trips
       WHERE org_id = ? AND room_id = ? AND status = 'reset' AND reset_at IS NOT NULL`,
    )
      .bind(input.orgId, input.roomId)
      .first<{ latest_reset_at: string | null }>(),
  ]);

  const activeTrips = activeTripsRes.results ?? [];
  const loopOrVelocityTrip = activeTrips.find(
    (t) => t.trip_reason === "a2a_ping_pong_6turn" || t.trip_reason === "ewma_velocity_spike",
  );
  if (loopOrVelocityTrip) {
    return {
      ok: false,
      status: 429,
      code: "FINOPS_CIRCUIT_BREAKER_TRIPPED",
      message: `Room FinOps circuit breaker is tripped (${loopOrVelocityTrip.trip_reason}). Human reset is required.`,
      trip: serializeCircuitBreakerTrip(loopOrVelocityTrip),
    };
  }

  // 2. Look up requested model in org-scoped pricing catalog (fail-closed on unknown models).
  const catalog = await loadMergedModelPricingCatalog(env.DB, input.orgId);
  const requestedPricing = catalog.get(requestedModelId);
  if (!requestedPricing) {
    return {
      ok: false,
      status: 400,
      code: "UNKNOWN_MODEL_PRICING",
      message: `Model '${requestedModelId}' is not registered in the FinOps pricing catalog.`,
    };
  }

  // 3. Evaluate A2A 6-Turn Ping-Pong Loop Detector (120s window).
  const pingPong = await detectA2APingPong6TurnLoop(env, {
    orgId: input.orgId,
    roomId: input.roomId,
    employeeId: input.employeeId,
    actorType: input.actorType ?? "employee",
    actorId: input.actorId ?? input.employeeId,
    reportedConsecutiveAgentTurns: input.consecutiveAgentTurns,
    skipOnZeroTokenNoOpPing: input.skipPingPongOnZeroTokenNoOp,
    latestResetAtIso: latestResetRow?.latest_reset_at ?? null,
    nowMs,
  });
  if (pingPong.tripped) {
    const trip = await insertOrReuseActiveTrip(env.DB, {
      orgId: input.orgId,
      roomId: input.roomId,
      employeeId: input.employeeId,
      tripReason: "a2a_ping_pong_6turn",
      details: {
        consecutive_agent_turns: pingPong.consecutiveTurns,
        distinct_agents: pingPong.distinctAgents,
        detection_source: pingPong.source,
        window_seconds: 120,
      },
      nowIso,
    });
    return {
      ok: false,
      status: 429,
      code: "FINOPS_CIRCUIT_BREAKER_TRIPPED",
      message: `A2A 6-turn ping-pong loop detected (${pingPong.consecutiveTurns} consecutive agent turns without human intervention).`,
      trip: serializeCircuitBreakerTrip(trip),
    };
  }

  // 4. Load department budget (with clean UTC month/day rollover) & evaluate routing / hard cap.
  const departmentId = input.departmentId ?? null;
  let rawBudgetRow: V9DepartmentBudgetRow | null = null;
  if (departmentId) {
    rawBudgetRow = await env.DB.prepare(
      `SELECT * FROM v9_department_budgets
       WHERE org_id = ? AND department_id = ?
       LIMIT 1`,
    )
      .bind(input.orgId, departmentId)
      .first<V9DepartmentBudgetRow>();

    if (rawBudgetRow && (rawBudgetRow.month_key !== monthKey || rawBudgetRow.day_key !== dayKey)) {
      rawBudgetRow =
        (await env.DB.prepare(
          `UPDATE v9_department_budgets
           SET spent_month_microcents = CASE WHEN month_key = ? THEN spent_month_microcents ELSE 0 END,
               spent_day_microcents = CASE WHEN day_key = ? THEN spent_day_microcents ELSE 0 END,
               month_key = ?,
               day_key = ?,
               updated_at = ?
           WHERE id = ? AND org_id = ?
           RETURNING *`,
        )
          .bind(monthKey, dayKey, monthKey, dayKey, nowIso, rawBudgetRow.id, input.orgId)
          .first<V9DepartmentBudgetRow>()) ?? rawBudgetRow;
    }
  }

  const normalizedBudget = rawBudgetRow ? normalizeDepartmentBudgetRow(rawBudgetRow, nowIso) : null;

  if (normalizedBudget) {
    // Hard stop check BEFORE routing turn when utilization >= hard_stop_pct.
    if (
      isBudgetCurrentlyAtOrAbovePct(
        normalizedBudget.spent_month_microcents,
        normalizedBudget.spent_day_microcents,
        normalizedBudget,
        normalizedBudget.hard_stop_pct,
      )
    ) {
      const trip = await insertOrReuseActiveTrip(env.DB, {
        orgId: input.orgId,
        roomId: input.roomId,
        employeeId: input.employeeId,
        tripReason: "budget_hard_cap",
        details: {
          department_id: departmentId,
          spent_month_microcents: normalizedBudget.spent_month_microcents,
          monthly_limit_microcents: normalizedBudget.monthly_limit_microcents,
          spent_day_microcents: normalizedBudget.spent_day_microcents,
          daily_limit_microcents: normalizedBudget.daily_limit_microcents,
          utilization_pct: normalizedBudget.utilization_pct,
          hard_stop_pct: normalizedBudget.hard_stop_pct,
        },
        nowIso,
      });
      return {
        ok: false,
        status: 402,
        code: "DEPARTMENT_BUDGET_EXCEEDED",
        message: `Department budget utilization (${normalizedBudget.utilization_pct}%) has reached the hard stop threshold (${normalizedBudget.hard_stop_pct}%).`,
        trip: serializeCircuitBreakerTrip(trip),
        department_id: departmentId,
        utilization_pct: normalizedBudget.utilization_pct,
        hard_stop_pct: normalizedBudget.hard_stop_pct,
      };
    }
  }

  let routedPricing = requestedPricing;
  let downgraded = false;
  let routeReason: "within_budget" | "soft_budget_threshold" | "no_department_budget" =
    normalizedBudget ? "within_budget" : "no_department_budget";

  if (
    normalizedBudget &&
    isBudgetCurrentlyAtOrAbovePct(
      normalizedBudget.spent_month_microcents,
      normalizedBudget.spent_day_microcents,
      normalizedBudget,
      normalizedBudget.soft_downgrade_pct,
    )
  ) {
    const resolved = resolveDowngradedModelAlongChain({
      requested: requestedPricing,
      catalog,
      budget: normalizedBudget,
      inputTokens,
      outputTokens,
    });
    routedPricing = resolved.routed;
    downgraded = resolved.downgraded;
    if (downgraded) {
      routeReason = "soft_budget_threshold";
    }
  }

  let costMicrocents: number;
  try {
    costMicrocents = calculateModelCostMicrocents(routedPricing, inputTokens, outputTokens);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "Token count overflowed safe integer microcent arithmetic.",
    };
  }

  // Projected hard-stop check including this turn's cost.
  if (
    normalizedBudget &&
    wouldCostExceedHardStop(
      normalizedBudget.spent_month_microcents,
      normalizedBudget.spent_day_microcents,
      costMicrocents,
      normalizedBudget,
    )
  ) {
    const projectedMonthPct = computeUtilizationPct(
      normalizedBudget.spent_month_microcents + costMicrocents,
      normalizedBudget.monthly_limit_microcents,
    );
    const projectedDayPct = computeUtilizationPct(
      normalizedBudget.spent_day_microcents + costMicrocents,
      normalizedBudget.daily_limit_microcents,
    );
    const projectedPct = Math.max(projectedMonthPct, projectedDayPct);
    const trip = await insertOrReuseActiveTrip(env.DB, {
      orgId: input.orgId,
      roomId: input.roomId,
      employeeId: input.employeeId,
      tripReason: "budget_hard_cap",
      details: {
        department_id: departmentId,
        turn_cost_microcents: costMicrocents,
        projected_utilization_pct: projectedPct,
        hard_stop_pct: normalizedBudget.hard_stop_pct,
      },
      nowIso,
    });
    return {
      ok: false,
      status: 402,
      code: "DEPARTMENT_BUDGET_EXCEEDED",
      message: `Turn cost (${costMicrocents} microcents) would exceed department hard stop threshold (${normalizedBudget.hard_stop_pct}%).`,
      trip: serializeCircuitBreakerTrip(trip),
      department_id: departmentId,
      utilization_pct: projectedPct,
      hard_stop_pct: normalizedBudget.hard_stop_pct,
    };
  }

  // 5. Evaluate EWMA Spend Velocity Breaker (60s window across >= 3 turns).
  const ewma = await evaluateEwmaVelocityBreaker(env.DB, {
    orgId: input.orgId,
    roomId: input.roomId,
    currentTurnCostMicrocents: costMicrocents,
    dailyLimitMicrocents: normalizedBudget ? normalizedBudget.daily_limit_microcents : null,
    ewmaSpikeLimitMicrocentsPerMin: input.ewmaSpikeLimitMicrocentsPerMin,
    latestResetAtIso: latestResetRow?.latest_reset_at ?? null,
    nowMs,
  });
  if (ewma.tripped) {
    const trip = await insertOrReuseActiveTrip(env.DB, {
      orgId: input.orgId,
      roomId: input.roomId,
      employeeId: input.employeeId,
      tripReason: "ewma_velocity_spike",
      details: {
        window_60s_microcents: ewma.window60sMicrocents,
        ewma_velocity_microcents_per_min: ewma.ewmaVelocityMicrocentsPerMin,
        baseline_ewma_microcents_per_min: ewma.baselineEwmaMicrocentsPerMin,
        threshold_microcents_per_min: ewma.thresholdMicrocentsPerMin,
        turns_in_60s: ewma.turnsIn60s,
      },
      nowIso,
    });
    return {
      ok: false,
      status: 429,
      code: "FINOPS_CIRCUIT_BREAKER_TRIPPED",
      message: `EWMA spend velocity spike detected (${ewma.window60sMicrocents} microcents across ${ewma.turnsIn60s} turns in 60s).`,
      trip: serializeCircuitBreakerTrip(trip),
    };
  }

  // 6. Commit immutable ledger entry & atomically increment department budget if requested.
  let ledgerEntry: V9FinopsMicrocentLedgerRow | null = null;
  let finalBudget = normalizedBudget;

  if (shouldCommit) {
    const entry: V9FinopsMicrocentLedgerRow = {
      id: makeV9Id("fmc"),
      org_id: input.orgId,
      department_id: departmentId,
      room_id: input.roomId,
      task_id: input.taskId ?? null,
      employee_id: input.employeeId,
      provider: routedPricing.provider,
      requested_model: requestedPricing.model_id,
      routed_model: routedPricing.model_id,
      attestation_kind: attestationKind,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cost_microcents: costMicrocents,
      created_at: nowIso,
    };

    if (normalizedBudget && departmentId) {
      const insertStmt = env.DB.prepare(
        `INSERT INTO v9_finops_microcent_ledger (
           id, org_id, department_id, room_id, task_id, employee_id, provider,
           requested_model, routed_model, attestation_kind, input_tokens, output_tokens,
           cost_microcents, created_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM v9_department_budgets b
           WHERE b.org_id = ? AND b.department_id = ?
             AND b.monthly_limit_microcents > 0
             AND b.daily_limit_microcents > 0
             AND (CASE WHEN b.month_key = ? THEN b.spent_month_microcents ELSE 0 END) * 100
                 < b.monthly_limit_microcents * b.hard_stop_pct
             AND (CASE WHEN b.day_key = ? THEN b.spent_day_microcents ELSE 0 END) * 100
                 < b.daily_limit_microcents * b.hard_stop_pct
             AND ((CASE WHEN b.month_key = ? THEN b.spent_month_microcents ELSE 0 END) + ?) * 100
                 <= b.monthly_limit_microcents * b.hard_stop_pct
             AND ((CASE WHEN b.day_key = ? THEN b.spent_day_microcents ELSE 0 END) + ?) * 100
                 <= b.daily_limit_microcents * b.hard_stop_pct
         )`,
      ).bind(
        entry.id,
        entry.org_id,
        entry.department_id,
        entry.room_id,
        entry.task_id,
        entry.employee_id,
        entry.provider,
        entry.requested_model,
        entry.routed_model,
        entry.attestation_kind,
        entry.input_tokens,
        entry.output_tokens,
        entry.cost_microcents,
        entry.created_at,
        input.orgId,
        departmentId,
        monthKey,
        dayKey,
        monthKey,
        costMicrocents,
        dayKey,
        costMicrocents,
      );

      const updateStmt = env.DB.prepare(
        `UPDATE v9_department_budgets
         SET spent_month_microcents = (CASE WHEN month_key = ? THEN spent_month_microcents ELSE 0 END) + ?,
             spent_day_microcents = (CASE WHEN day_key = ? THEN spent_day_microcents ELSE 0 END) + ?,
             month_key = ?,
             day_key = ?,
             updated_at = ?
         WHERE org_id = ? AND department_id = ?
           AND monthly_limit_microcents > 0
           AND daily_limit_microcents > 0
           AND (CASE WHEN month_key = ? THEN spent_month_microcents ELSE 0 END) * 100
               < monthly_limit_microcents * hard_stop_pct
           AND (CASE WHEN day_key = ? THEN spent_day_microcents ELSE 0 END) * 100
               < daily_limit_microcents * hard_stop_pct
           AND ((CASE WHEN month_key = ? THEN spent_month_microcents ELSE 0 END) + ?) * 100
               <= monthly_limit_microcents * hard_stop_pct
           AND ((CASE WHEN day_key = ? THEN spent_day_microcents ELSE 0 END) + ?) * 100
               <= daily_limit_microcents * hard_stop_pct`,
      ).bind(
        monthKey,
        costMicrocents,
        dayKey,
        costMicrocents,
        monthKey,
        dayKey,
        nowIso,
        input.orgId,
        departmentId,
        monthKey,
        dayKey,
        monthKey,
        costMicrocents,
        dayKey,
        costMicrocents,
      );

      const [insRes, updRes] = await env.DB.batch([insertStmt, updateStmt]);
      if ((updRes?.meta.changes ?? 0) === 0) {
        if ((insRes?.meta.changes ?? 0) > 0) {
          await env.DB.prepare(`DELETE FROM v9_finops_microcent_ledger WHERE id = ? AND org_id = ?`)
            .bind(entry.id, entry.org_id)
            .run();
        }
        const concurrentRow = await env.DB.prepare(
          `SELECT * FROM v9_department_budgets WHERE org_id = ? AND department_id = ? LIMIT 1`,
        )
          .bind(input.orgId, departmentId)
          .first<V9DepartmentBudgetRow>();
        const concurrentBudget = concurrentRow
          ? normalizeDepartmentBudgetRow(concurrentRow, nowIso)
          : normalizedBudget;
        const trip = await insertOrReuseActiveTrip(env.DB, {
          orgId: input.orgId,
          roomId: input.roomId,
          employeeId: input.employeeId,
          tripReason: "budget_hard_cap",
          details: {
            department_id: departmentId,
            turn_cost_microcents: costMicrocents,
            utilization_pct: concurrentBudget.utilization_pct,
            hard_stop_pct: concurrentBudget.hard_stop_pct,
            concurrent_guard: true,
          },
          nowIso,
        });
        return {
          ok: false,
          status: 402,
          code: "DEPARTMENT_BUDGET_EXCEEDED",
          message: "Department budget hard stop cap reached during atomic commit.",
          trip: serializeCircuitBreakerTrip(trip),
          department_id: departmentId,
          utilization_pct: concurrentBudget.utilization_pct,
          hard_stop_pct: concurrentBudget.hard_stop_pct,
        };
      }

      const refreshed = await env.DB.prepare(
        `SELECT * FROM v9_department_budgets WHERE org_id = ? AND department_id = ? LIMIT 1`,
      )
        .bind(input.orgId, departmentId)
        .first<V9DepartmentBudgetRow>();
      finalBudget = refreshed ? normalizeDepartmentBudgetRow(refreshed, nowIso) : normalizedBudget;
      ledgerEntry = entry;
    } else {
      await env.DB.prepare(
        `INSERT INTO v9_finops_microcent_ledger (
           id, org_id, department_id, room_id, task_id, employee_id, provider,
           requested_model, routed_model, attestation_kind, input_tokens, output_tokens,
           cost_microcents, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          entry.id,
          entry.org_id,
          entry.department_id,
          entry.room_id,
          entry.task_id,
          entry.employee_id,
          entry.provider,
          entry.requested_model,
          entry.routed_model,
          entry.attestation_kind,
          entry.input_tokens,
          entry.output_tokens,
          entry.cost_microcents,
          entry.created_at,
        )
        .run();
      ledgerEntry = entry;
    }
  }

  return {
    ok: true,
    allowed: true,
    org_id: input.orgId,
    room_id: input.roomId,
    department_id: departmentId,
    task_id: input.taskId ?? null,
    employee_id: input.employeeId,
    provider: routedPricing.provider,
    requested_model: requestedPricing.model_id,
    routed_model: routedPricing.model_id,
    downgraded,
    reason: routeReason,
    attestation_kind: attestationKind,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_microcents: costMicrocents,
    committed: shouldCommit,
    utilization_pct: finalBudget ? finalBudget.utilization_pct : 0,
    department_budget: finalBudget,
    ledger_entry: ledgerEntry,
  };
}

// ============================================================================
// Part 2: 2-Tier KMS Envelope Encryption v2 (KEK -> Per-Org DEK, enc:v2:)
// ============================================================================

function resolveConfiguredKekIdLabel(env: Env): string {
  const kmsMaster = typeof env?.KMS_MASTER_KEK === "string" ? env.KMS_MASTER_KEK.trim() : "";
  if (kmsMaster.length >= 16) {
    return KMS_KEK_ID_MASTER_V2;
  }
  const webhookFallback =
    typeof env?.WEBHOOK_ENCRYPTION_KEY === "string" ? env.WEBHOOK_ENCRYPTION_KEY.trim() : "";
  if (webhookFallback.length >= 16) {
    return KMS_KEK_ID_WEBHOOK_V1;
  }
  return KMS_KEK_ID_MASTER_V2;
}

function resolveRawKekMaterial(env: Env): { material: string; kekId: string } {
  const kmsMaster = typeof env?.KMS_MASTER_KEK === "string" ? env.KMS_MASTER_KEK.trim() : "";
  const webhookFallback =
    typeof env?.WEBHOOK_ENCRYPTION_KEY === "string" ? env.WEBHOOK_ENCRYPTION_KEY.trim() : "";
  if (kmsMaster.length > 0) {
    if (kmsMaster.length < 16) {
      throw new KmsEnvelopeError(
        "KMS_KEK_UNCONFIGURED",
        "Master KEK (KMS_MASTER_KEK) must be at least 16 characters.",
        503,
      );
    }
    return { material: kmsMaster, kekId: KMS_KEK_ID_MASTER_V2 };
  }
  if (webhookFallback.length < 16) {
    throw new KmsEnvelopeError(
      "KMS_KEK_UNCONFIGURED",
      "Master KEK (KMS_MASTER_KEK or WEBHOOK_ENCRYPTION_KEY) must be at least 16 characters.",
      503,
    );
  }
  return { material: webhookFallback, kekId: KMS_KEK_ID_WEBHOOK_V1 };
}

async function importHkdfAesKek(material: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(material) as BufferSource,
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: HKDF_SALT as BufferSource,
      info: HKDF_INFO as BufferSource,
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function deriveMasterKek(env: Env): Promise<{ kek: CryptoKey; kekId: string }> {
  const { material, kekId } = resolveRawKekMaterial(env);
  const kek = await importHkdfAesKek(material);
  return { kek, kekId };
}

async function deriveKekForId(
  env: Env,
  requestedKekId?: string | null,
): Promise<{ kek: CryptoKey; kekId: string; fallbackKek: CryptoKey | null }> {
  const kmsMaster = typeof env?.KMS_MASTER_KEK === "string" ? env.KMS_MASTER_KEK.trim() : "";
  const webhookFallback =
    typeof env?.WEBHOOK_ENCRYPTION_KEY === "string" ? env.WEBHOOK_ENCRYPTION_KEY.trim() : "";

  if (requestedKekId === KMS_KEK_ID_WEBHOOK_V1) {
    if (webhookFallback.length < 16) {
      throw new KmsEnvelopeError(
        "KMS_KEK_UNCONFIGURED",
        "WEBHOOK_ENCRYPTION_KEY (at least 16 characters) is required to unwrap kek_webhook_v1 DEK.",
        503,
      );
    }
    const kek = await importHkdfAesKek(webhookFallback);
    return { kek, kekId: KMS_KEK_ID_WEBHOOK_V1, fallbackKek: null };
  }

  if (requestedKekId === KMS_KEK_ID_MASTER_V2) {
    if (kmsMaster.length < 16) {
      throw new KmsEnvelopeError(
        "KMS_KEK_UNCONFIGURED",
        "KMS_MASTER_KEK (at least 16 characters) is required to unwrap kek_master_v2 DEK.",
        503,
      );
    }
    const kek = await importHkdfAesKek(kmsMaster);
    return { kek, kekId: KMS_KEK_ID_MASTER_V2, fallbackKek: null };
  }

  const primary = await deriveMasterKek(env);
  let fallbackKek: CryptoKey | null = null;
  if (
    primary.kekId === KMS_KEK_ID_MASTER_V2 &&
    webhookFallback.length >= 16 &&
    webhookFallback !== kmsMaster
  ) {
    fallbackKek = await importHkdfAesKek(webhookFallback);
  }
  return { kek: primary.kek, kekId: primary.kekId, fallbackKek };
}

function buildDekWrapAad(orgId: string, dekVersion: number): Uint8Array {
  return new TextEncoder().encode(`kumiro:kms:dek:v2:${orgId}:${dekVersion}`);
}

function buildDataEnvelopeAad(orgId: string, dekVersion: number): Uint8Array {
  return new TextEncoder().encode(`kumiro:kms:data:v2:${orgId}:${dekVersion}`);
}

async function generateAndWrapOrgDek(
  kek: CryptoKey,
  orgId: string,
  dekVersion: number,
): Promise<{ dekKey: CryptoKey; wrappedDekB64: string; wrapIvB64: string }> {
  const rawDek = crypto.getRandomValues(new Uint8Array(32));
  try {
    const wrapIv = crypto.getRandomValues(new Uint8Array(12));
    const aad = buildDekWrapAad(orgId, dekVersion);
    const wrappedBuf = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: wrapIv as BufferSource,
        additionalData: aad as BufferSource,
      },
      kek,
      rawDek as BufferSource,
    );
    const dekKey = await crypto.subtle.importKey(
      "raw",
      rawDek as BufferSource,
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    );
    return {
      dekKey,
      wrappedDekB64: bytesToBase64(new Uint8Array(wrappedBuf)),
      wrapIvB64: bytesToBase64(wrapIv),
    };
  } finally {
    rawDek.fill(0);
  }
}

async function unwrapOrgDek(
  env: Env,
  orgId: string,
  row: Pick<
    V9OrgKmsDekRow,
    "dek_version" | "wrapped_dek_b64" | "wrap_iv_b64" | "kek_id" | "status"
  >,
): Promise<CryptoKey> {
  if (row.status === "shredded" || !row.wrapped_dek_b64 || !row.wrap_iv_b64) {
    throw new KmsEnvelopeError(
      "KMS_ORG_CRYPTO_SHREDDED",
      "Organization DEK has been permanently crypto-shredded.",
      410,
    );
  }
  let wrappedBytes: Uint8Array;
  let wrapIv: Uint8Array;
  try {
    wrappedBytes = base64ToBytes(row.wrapped_dek_b64);
    wrapIv = base64ToBytes(row.wrap_iv_b64);
  } catch {
    throw new KmsEnvelopeError("KMS_DECRYPT_FAILED", "Corrupt wrapped DEK encoding.", 500);
  }
  const { kek, fallbackKek } = await deriveKekForId(env, row.kek_id);
  const aad = buildDekWrapAad(orgId, row.dek_version);
  let rawDekBuf: ArrayBuffer;
  try {
    rawDekBuf = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: wrapIv as BufferSource,
        additionalData: aad as BufferSource,
      },
      kek,
      wrappedBytes as BufferSource,
    );
  } catch {
    if (!fallbackKek) {
      throw new KmsEnvelopeError(
        "KMS_DECRYPT_FAILED",
        "Failed to unwrap organization DEK under master KEK.",
        500,
      );
    }
    try {
      rawDekBuf = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: wrapIv as BufferSource,
          additionalData: aad as BufferSource,
        },
        fallbackKek,
        wrappedBytes as BufferSource,
      );
    } catch {
      throw new KmsEnvelopeError(
        "KMS_DECRYPT_FAILED",
        "Failed to unwrap organization DEK under master KEK.",
        500,
      );
    }
  }
  const rawBytes = new Uint8Array(rawDekBuf);
  try {
    if (rawBytes.byteLength !== 32) {
      throw new KmsEnvelopeError("KMS_DECRYPT_FAILED", "Invalid unwrapped DEK length.", 500);
    }
    return await crypto.subtle.importKey(
      "raw",
      rawBytes as BufferSource,
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    rawBytes.fill(0);
  }
}

async function ensureActiveOrgDek(
  env: Env,
  orgId: string,
): Promise<{ dekVersion: number; dekKey: CryptoKey }> {
  const existing = await env.DB.prepare(
    `SELECT * FROM v9_org_kms_deks
     WHERE org_id = ?
     ORDER BY dek_version DESC`,
  )
    .bind(orgId)
    .all<V9OrgKmsDekRow>();

  const rows = existing.results ?? [];
  const activeRow = rows.find((r) => r.status === "active");
  if (activeRow) {
    const dekKey = await unwrapOrgDek(env, orgId, activeRow);
    return { dekVersion: activeRow.dek_version, dekKey };
  }

  if (rows.some((r) => r.status === "shredded")) {
    throw new KmsEnvelopeError(
      "KMS_ORG_CRYPTO_SHREDDED",
      "Organization DEKs have been permanently crypto-shredded.",
      410,
    );
  }

  const { kek, kekId } = await deriveMasterKek(env);
  const nextVersion = rows.length > 0 ? (rows[0]?.dek_version ?? 0) + 1 : 1;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rotateDueAt = new Date(nowMs + KMS_ROTATION_INTERVAL_MS).toISOString();
  const minted = await generateAndWrapOrgDek(kek, orgId, nextVersion);

  const inserted = await env.DB.prepare(
    `INSERT INTO v9_org_kms_deks (
       id, org_id, dek_version, wrapped_dek_b64, wrap_iv_b64, kek_id,
       status, rotate_due_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
     ON CONFLICT(org_id, dek_version) DO NOTHING`,
  )
    .bind(
      makeV9Id("dek"),
      orgId,
      nextVersion,
      minted.wrappedDekB64,
      minted.wrapIvB64,
      kekId,
      rotateDueAt,
      nowIso,
    )
    .run();

  if ((inserted.meta.changes ?? 0) > 0) {
    return { dekVersion: nextVersion, dekKey: minted.dekKey };
  }

  const winner = await env.DB.prepare(
    `SELECT * FROM v9_org_kms_deks
     WHERE org_id = ? AND status = 'active'
     ORDER BY dek_version DESC
     LIMIT 1`,
  )
    .bind(orgId)
    .first<V9OrgKmsDekRow>();
  if (!winner) {
    throw new KmsEnvelopeError(
      "KMS_DEK_NOT_FOUND",
      "Unable to provision active organization DEK.",
      500,
    );
  }
  const dekKey = await unwrapOrgDek(env, orgId, winner);
  return { dekVersion: winner.dek_version, dekKey };
}

async function encryptPlaintextWithOrgDek(
  orgId: string,
  dekVersion: number,
  dekKey: CryptoKey,
  plaintext: string,
): Promise<string> {
  const dataIv = crypto.getRandomValues(new Uint8Array(12));
  const dataAad = buildDataEnvelopeAad(orgId, dekVersion);
  const cipherBuf = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: dataIv as BufferSource,
      additionalData: dataAad as BufferSource,
    },
    dekKey,
    new TextEncoder().encode(plaintext) as BufferSource,
  );
  return `enc:v2:${orgId}:${dekVersion}:${bytesToHex(dataIv)}:${bytesToHex(new Uint8Array(cipherBuf))}`;
}

/**
 * Encrypts a UTF-8 secret with 2-Tier KMS Envelope Encryption v2 (`KEK -> Per-Org AES-256-GCM DEK`),
 * producing `enc:v2:<orgId>:<dekVersion>:<ivHex>:<cipherHex>` bound to `AAD = "kumiro:kms:data:v2:" + orgId + ":" + dekVersion`.
 */
export async function encryptOrgEnvelopeV2(
  env: Env,
  orgId: string,
  plaintext: string,
): Promise<string> {
  if (!isId(orgId, "org")) {
    throw new KmsEnvelopeError("KMS_TENANT_MISMATCH", "Valid organization ID is required.", 400);
  }
  resolveRawKekMaterial(env);
  const { dekVersion, dekKey } = await ensureActiveOrgDek(env, orgId);
  return encryptPlaintextWithOrgDek(orgId, dekVersion, dekKey, plaintext);
}

/**
 * Decrypts `enc:v2:<orgId>:<dekVersion>:<ivHex>:<cipherHex>` (supporting both `active` and `retiring`
 * DEK versions, rejecting cross-tenant ciphertexts with `KMS_TENANT_MISMATCH` and shredded DEKs with
 * `KMS_ORG_CRYPTO_SHREDDED`) and transparently falls back to `revealSigningSecret` for `enc:v1:`.
 */
export async function decryptOrgEnvelopeV2(
  env: Env,
  orgId: string,
  ciphertext: string,
): Promise<string> {
  if (!isId(orgId, "org")) {
    throw new KmsEnvelopeError("KMS_TENANT_MISMATCH", "Valid organization ID is required.", 400);
  }
  if (typeof ciphertext !== "string" || ciphertext.length === 0) {
    throw new KmsEnvelopeError("KMS_CIPHERTEXT_INVALID", "Ciphertext is required.", 400);
  }

  if (ciphertext === KMS_SHREDDED_TOMBSTONE || ciphertext.startsWith("shredded:")) {
    throw new KmsEnvelopeError(
      "KMS_ORG_CRYPTO_SHREDDED",
      "Organization secret has been permanently crypto-shredded.",
      410,
    );
  }

  if (env.DB) {
    const shreddedOrg = await env.DB.prepare(
      `SELECT 1 FROM v9_org_kms_deks
       WHERE org_id = ? AND status = 'shredded'
         AND NOT EXISTS (
           SELECT 1 FROM v9_org_kms_deks
           WHERE org_id = ? AND status IN ('active', 'retiring')
         )
       LIMIT 1`,
    )
      .bind(orgId, orgId)
      .first();
    if (shreddedOrg) {
      throw new KmsEnvelopeError(
        "KMS_ORG_CRYPTO_SHREDDED",
        "Organization DEK has been permanently crypto-shredded.",
        410,
      );
    }
  }

  if (ciphertext.startsWith("enc:v1:")) {
    try {
      return await revealSigningSecret(env, ciphertext);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        throw new KmsEnvelopeError(
          "KMS_KEK_UNCONFIGURED",
          "WEBHOOK_ENCRYPTION_KEY is required to decrypt legacy enc:v1 secrets.",
          503,
        );
      }
      throw new KmsEnvelopeError(
        "KMS_DECRYPT_FAILED",
        "Failed to decrypt legacy enc:v1 secret.",
        400,
      );
    }
  }

  if (!ciphertext.startsWith("enc:v2:")) {
    throw new KmsEnvelopeError(
      "KMS_CIPHERTEXT_INVALID",
      "Unsupported KMS envelope format; expected enc:v2: or enc:v1:.",
      400,
    );
  }

  const parts = ciphertext.split(":");
  if (parts.length !== 6) {
    throw new KmsEnvelopeError("KMS_CIPHERTEXT_INVALID", "Malformed enc:v2 envelope.", 400);
  }

  const [, , embeddedOrgId, versionStr, ivHex, cipherHex] = parts;
  if (!embeddedOrgId || embeddedOrgId !== orgId) {
    throw new KmsEnvelopeError(
      "KMS_TENANT_MISMATCH",
      "Ciphertext tenant orgId does not match caller organization.",
      403,
    );
  }
  if (!versionStr || !POSITIVE_INT_STR_RE.test(versionStr)) {
    throw new KmsEnvelopeError("KMS_CIPHERTEXT_INVALID", "Invalid DEK version in envelope.", 400);
  }
  const dekVersion = Number(versionStr);
  if (!Number.isSafeInteger(dekVersion) || dekVersion < 1) {
    throw new KmsEnvelopeError("KMS_CIPHERTEXT_INVALID", "Invalid DEK version integer.", 400);
  }
  if (
    !ivHex ||
    !HEX_IV_24_RE.test(ivHex) ||
    !cipherHex ||
    cipherHex.length % 2 !== 0 ||
    !HEX_MIN_TAG_32_RE.test(cipherHex)
  ) {
    throw new KmsEnvelopeError(
      "KMS_CIPHERTEXT_INVALID",
      "Invalid IV or ciphertext hex encoding in enc:v2 envelope.",
      400,
    );
  }

  const ivBytes = hexToBytes(ivHex);
  const cipherBytes = hexToBytes(cipherHex);
  if (!ivBytes || !cipherBytes) {
    throw new KmsEnvelopeError("KMS_CIPHERTEXT_INVALID", "Corrupt hex payload.", 400);
  }

  const dekRow = await env.DB.prepare(
    `SELECT * FROM v9_org_kms_deks
     WHERE org_id = ? AND dek_version = ?
     LIMIT 1`,
  )
    .bind(orgId, dekVersion)
    .first<V9OrgKmsDekRow>();

  if (!dekRow) {
    const anyShredded = await env.DB.prepare(
      `SELECT 1 FROM v9_org_kms_deks WHERE org_id = ? AND status = 'shredded' LIMIT 1`,
    )
      .bind(orgId)
      .first();
    if (anyShredded) {
      throw new KmsEnvelopeError(
        "KMS_ORG_CRYPTO_SHREDDED",
        "Organization DEK has been permanently crypto-shredded.",
        410,
      );
    }
    throw new KmsEnvelopeError(
      "KMS_DEK_NOT_FOUND",
      `Organization DEK version ${dekVersion} was not found.`,
      404,
    );
  }

  if (dekRow.status === "shredded" || !dekRow.wrapped_dek_b64 || !dekRow.wrap_iv_b64) {
    throw new KmsEnvelopeError(
      "KMS_ORG_CRYPTO_SHREDDED",
      "Organization DEK has been permanently crypto-shredded.",
      410,
    );
  }

  if (dekRow.status !== "active" && dekRow.status !== "retiring") {
    throw new KmsEnvelopeError("KMS_DECRYPT_FAILED", "Organization DEK is not usable.", 403);
  }

  const dekKey = await unwrapOrgDek(env, orgId, dekRow);
  const dataAad = buildDataEnvelopeAad(orgId, dekVersion);

  try {
    const plainBuf = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: ivBytes as BufferSource,
        additionalData: dataAad as BufferSource,
      },
      dekKey,
      cipherBytes as BufferSource,
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    throw new KmsEnvelopeError(
      "KMS_DECRYPT_FAILED",
      "Envelope AES-256-GCM authentication tag verification failed.",
      400,
    );
  }
}

// ============================================================================
// Route Registration Helpers & HTTP Endpoints
// ============================================================================

async function authorizeRoomRouteCaller(
  c: Ctx,
  orgId: string,
  roomId: string,
  actorType: "human" | "employee",
  actorId: string,
  requireMutation: boolean,
): Promise<
  | {
      ok: true;
      roomDepartmentId: string | null;
      role: RoomActor["role"];
    }
  | { ok: false; response: Response }
> {
  const scope = requireMutation ? "room.message.send" : "room.read";
  const row = await c.env.DB.prepare(
    `SELECT r.department_id,
            o.created_by_user_id AS owner,
            rr.role,
            EXISTS(
              SELECT 1 FROM room_memberships m
              WHERE m.org_id = r.org_id AND m.room_id = r.id AND m.employee_id = ? AND m.status = 'active'
            ) AS joined,
            EXISTS(
              SELECT 1 FROM organization_human_memberships h
              WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
            ) AS active,
            (
              SELECT h.role FROM organization_human_memberships h
              WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
              LIMIT 1
            ) AS org_role
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     LEFT JOIN room_roles rr
       ON rr.org_id = r.org_id AND rr.room_id = r.id AND rr.actor_type = ? AND rr.actor_id = ?
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'`,
  )
    .bind(actorId, actorId, actorId, actorType, actorId, orgId, roomId)
    .first<{
      department_id: string | null;
      owner: string;
      role: RoomActor["role"] | null;
      joined: number;
      active: number;
      org_role: string | null;
    }>();

  if (!row) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Room was not found.") };
  }

  const isOrgOwnerOrAdmin =
    actorType === "human" &&
    (actorId === row.owner || row.org_role === "owner" || row.org_role === "admin");

  if (actorType === "employee" ? !row.joined : !isOrgOwnerOrAdmin && !(row.active && row.role)) {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Actor does not have access to this room."),
    };
  }

  const role: RoomActor["role"] =
    actorType === "human" && (actorId === row.owner || row.org_role === "owner")
      ? "owner"
      : isOrgOwnerOrAdmin
        ? (row.role ?? "approver")
        : (row.role ?? "member");

  if (role === "agent_readonly" && !READONLY_SCOPES.has(scope)) {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Read-only agents cannot commit FinOps ledger turns."),
    };
  }

  if (actorType === "human") {
    const w7Rbac = await enforceW7RoomRbacIfEnabled(c.env, orgId, actorId, roomId, scope);
    if (!w7Rbac.allow) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "W7 role policy forbids access to this room."),
      };
    }
  }

  if (!isOrgOwnerOrAdmin) {
    const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
      orgId,
      actorType,
      actorId,
      action: scope,
      resourceType: "room",
      resourceId: roomId,
    });
    if (permission.decision !== "ALLOW") {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "Permission denied."),
      };
    }
  }

  return { ok: true, roomDepartmentId: row.department_id, role };
}

function serializeKmsMetadata(orgId: string, rows: V9OrgKmsDekMetadataRow[], env?: Env) {
  const active = rows.find((r) => r.status === "active") ?? null;
  const retiringVersions = rows
    .filter((r) => r.status === "retiring")
    .map((r) => r.dek_version)
    .sort((a, b) => b - a);
  const shreddedRows = rows.filter((r) => r.status === "shredded");
  const isShredded = rows.length > 0 && active === null && shreddedRows.length > 0;
  const latestShredded = shreddedRows[0] ?? null;
  const fallbackKekId = env ? resolveConfiguredKekIdLabel(env) : KMS_KEK_ID_MASTER_V2;

  return {
    org_id: orgId,
    active_version: active ? active.dek_version : null,
    key_id: active ? active.id : (rows[0]?.id ?? "dek_v2_primary"),
    envelope_prefix: "enc:v2:",
    key_version: active ? active.dek_version : 1,
    rotation_interval_days: 90,
    last_rotated_at: active ? active.created_at : null,
    next_rotation_due_at: active ? active.rotate_due_at : null,
    wrapped_records_count: rows.length,
    retiring_versions: retiringVersions,
    shredded: isShredded,
    rotate_due_at: active ? active.rotate_due_at : null,
    shredded_at: latestShredded ? latestShredded.shredded_at : null,
    shred_receipt_sha256: latestShredded ? latestShredded.shred_receipt_sha256 : null,
    kek_id: active?.kek_id ?? rows[0]?.kek_id ?? fallbackKekId,
    versions: rows.map((r) => ({
      id: r.id,
      dek_version: r.dek_version,
      kek_id: r.kek_id,
      status: r.status,
      rotate_due_at: r.rotate_due_at,
      shredded_at: r.shredded_at,
      shred_receipt_sha256: r.shred_receipt_sha256,
      created_at: r.created_at,
    })),
  };
}

/**
 * Registers Wave N4-B FinOps Microcent Ledger, Real-Time Model Router, EWMA/6-Turn
 * Circuit-Breaker, and 2-Tier KMS Envelope Encryption v2 routes behind `V9_FINOPS_ROUTER_KMS_V2_ENABLED`.
 */
export function registerV9FinopsKmsV2Routes(app: ApiApp): void {
  const flag = requireUltraFlag("V9_FINOPS_ROUTER_KMS_V2_ENABLED");
  app.use("/orgs/:orgId/finops/*", flag);
  app.use("/orgs/:orgId/security/kms", flag);
  app.use("/orgs/:orgId/security/kms/*", flag);

  // --------------------------------------------------------------------------
  // GET /orgs/:orgId/finops/summary
  // --------------------------------------------------------------------------
  app.get("/orgs/:orgId/finops/summary", async (c) => {
    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const auth = await requireHumanOrgMember(c, readSession.db);
    if (!auth.ok) return auth.response;

    const nowIso = new Date().toISOString();
    const [catalogMap, budgetsRes, ledgerRes, tripsRes, totalsRow, kmsRowsRes] = await Promise.all([
      loadMergedModelPricingCatalog(readSession.db, auth.orgId),
      readSession.db
        .prepare(
          `SELECT b.*, d.name AS department_name
           FROM v9_department_budgets b
           LEFT JOIN departments d ON d.org_id = b.org_id AND d.id = b.department_id
           WHERE b.org_id = ?
           ORDER BY b.updated_at DESC`,
        )
        .bind(auth.orgId)
        .all<V9DepartmentBudgetRow & { department_name?: string }>(),
      readSession.db
        .prepare(
          `SELECT * FROM v9_finops_microcent_ledger
           WHERE org_id = ?
           ORDER BY created_at DESC
           LIMIT 100`,
        )
        .bind(auth.orgId)
        .all<V9FinopsMicrocentLedgerRow>(),
      readSession.db
        .prepare(
          `SELECT * FROM v9_circuit_breaker_trips
           WHERE org_id = ? AND status = 'tripped'
           ORDER BY tripped_at DESC
           LIMIT 100`,
        )
        .bind(auth.orgId)
        .all<V9CircuitBreakerTripRow>(),
      readSession.db
        .prepare(
          `SELECT COUNT(*) AS total_turns,
                  COALESCE(SUM(cost_microcents), 0) AS total_spent_microcents,
                  COALESCE(SUM(CASE WHEN attestation_kind = 'gateway_verified' THEN cost_microcents ELSE 0 END), 0) AS gateway_verified_microcents,
                  COALESCE(SUM(CASE WHEN attestation_kind = 'self_reported_byok' THEN cost_microcents ELSE 0 END), 0) AS self_reported_byok_microcents
           FROM v9_finops_microcent_ledger
           WHERE org_id = ?`,
        )
        .bind(auth.orgId)
        .first<{
          total_turns: number;
          total_spent_microcents: number;
          gateway_verified_microcents: number;
          self_reported_byok_microcents: number;
        }>(),
      readSession.db
        .prepare(
          `SELECT id, org_id, dek_version, kek_id, status, rotate_due_at,
                  shredded_at, shred_receipt_sha256, created_at
           FROM v9_org_kms_deks
           WHERE org_id = ?
           ORDER BY dek_version DESC`,
        )
        .bind(auth.orgId)
        .all<V9OrgKmsDekMetadataRow>(),
    ]);

    applyD1BookmarkHeader(c, readSession);

    const normalizedDepartments = (budgetsRes.results ?? []).map((b) => {
      const norm = normalizeDepartmentBudgetRow(b, nowIso);
      return {
        ...norm,
        department_name: b.department_name ?? b.department_id,
        budget_microcents: norm.monthly_limit_microcents,
        spent_microcents: norm.spent_month_microcents,
        downgrade_warn_pct: norm.soft_downgrade_pct,
        downgrade_hard_pct: norm.hard_stop_pct,
      };
    });
    const serializedTrips = (tripsRes.results ?? []).map((t) => {
      const st = serializeCircuitBreakerTrip(t);
      return {
        ...st,
        trip_id: st.id,
        trigger_kind: st.trip_reason === "a2a_ping_pong_6turn" ? "six_turn_loop" : "ewma_spike",
      };
    });
    const resolvedTotals = totalsRow ?? {
      total_turns: 0,
      total_spent_microcents: 0,
      gateway_verified_microcents: 0,
      self_reported_byok_microcents: 0,
    };

    return c.json({
      org_id: auth.orgId,
      period_ym: nowIso.slice(0, 7),
      total_spent_microcents: resolvedTotals.total_spent_microcents,
      total_budget_microcents: normalizedDepartments.reduce(
        (acc, d) => acc + d.monthly_limit_microcents,
        0,
      ),
      downgrade_threshold_warn_pct: 70,
      downgrade_threshold_hard_pct: 90,
      catalog: [...catalogMap.values()],
      department_budgets: normalizedDepartments,
      departments: normalizedDepartments,
      recent_ledger: ledgerRes.results ?? [],
      active_trips: serializedTrips,
      circuit_breakers: serializedTrips,
      kms: serializeKmsMetadata(auth.orgId, kmsRowsRes.results ?? [], c.env),
      totals: resolvedTotals,
    });
  });

  // --------------------------------------------------------------------------
  // PUT /orgs/:orgId/finops/catalog/:modelId
  // --------------------------------------------------------------------------
  app.put("/orgs/:orgId/finops/catalog/:modelId", async (c) => {
    const rawBody = await readBoundedRawBody(c);
    if (!rawBody.ok) return rawBody.response;

    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const parsedBody = parseBoundedJsonObject(c, rawBody.raw);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const rawParam = c.req.param("modelId") ?? "";
    let modelId: string;
    try {
      modelId = decodeURIComponent(rawParam).trim();
    } catch {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid modelId encoding.");
    }
    if (!MODEL_ID_RE.test(modelId)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid modelId format.");
    }

    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    const tier = body.tier;
    const inputRate = body.input_microcents_per_1m;
    const outputRate = body.output_microcents_per_1m;
    const rawDowngrade = body.downgrade_model_id;

    let downgradeModelId: string | null = null;
    if (rawDowngrade !== undefined && rawDowngrade !== null && rawDowngrade !== "") {
      if (typeof rawDowngrade !== "string" || !MODEL_ID_RE.test(rawDowngrade.trim())) {
        return jsonErr(c, 400, "INVALID_INPUT", "Invalid downgrade_model_id format.");
      }
      downgradeModelId = rawDowngrade.trim();
      if (downgradeModelId === modelId) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "downgrade_model_id cannot reference the model itself.",
        );
      }
    }

    if (
      !PROVIDER_ID_RE.test(provider) ||
      (tier !== "flagship" && tier !== "balanced" && tier !== "economy") ||
      typeof inputRate !== "number" ||
      !Number.isSafeInteger(inputRate) ||
      inputRate < 0 ||
      typeof outputRate !== "number" ||
      !Number.isSafeInteger(outputRate) ||
      outputRate < 0
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid model pricing catalog payload.");
    }

    if (downgradeModelId !== null) {
      const mergedCatalog = await loadMergedModelPricingCatalog(c.env.DB, auth.orgId);
      if (wouldIntroduceDowngradeCycle(mergedCatalog, modelId, downgradeModelId)) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "downgrade_model_id would introduce a cyclic downgrade chain.",
        );
      }
    }

    const nowIso = new Date().toISOString();
    const saved = await c.env.DB.prepare(
      `INSERT INTO v9_model_pricing_catalog (
         org_id, model_id, provider, tier, input_microcents_per_1m, output_microcents_per_1m,
         downgrade_model_id, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id, model_id) DO UPDATE SET
         provider = excluded.provider,
         tier = excluded.tier,
         input_microcents_per_1m = excluded.input_microcents_per_1m,
         output_microcents_per_1m = excluded.output_microcents_per_1m,
         downgrade_model_id = excluded.downgrade_model_id,
         updated_at = excluded.updated_at
       RETURNING *`,
    )
      .bind(auth.orgId, modelId, provider, tier, inputRate, outputRate, downgradeModelId, nowIso)
      .first<V9ModelPricingCatalogRow>();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "billing.event",
      action: "v9.finops.catalog.upserted",
      targetType: "v9_model_pricing_catalog",
      targetId: modelId,
      metadata: {
        provider,
        tier,
        input_microcents_per_1m: inputRate,
        output_microcents_per_1m: outputRate,
        downgrade_model_id: downgradeModelId,
      },
    });

    const serialized: V9ModelPricingCatalogEntry = {
      ...(saved ?? {
        model_id: modelId,
        provider,
        tier,
        input_microcents_per_1m: inputRate,
        output_microcents_per_1m: outputRate,
        downgrade_model_id: downgradeModelId,
        updated_at: nowIso,
      }),
      is_override: true,
    };

    return c.json({
      ok: true,
      model: serialized,
      catalog_entry: serialized,
    });
  });

  // --------------------------------------------------------------------------
  // PUT /orgs/:orgId/finops/department-budgets/:departmentId
  // --------------------------------------------------------------------------
  app.put("/orgs/:orgId/finops/department-budgets/:departmentId", async (c) => {
    const rawBody = await readBoundedRawBody(c);
    if (!rawBody.ok) return rawBody.response;

    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const parsedBody = parseBoundedJsonObject(c, rawBody.raw);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const departmentId = c.req.param("departmentId");
    if (!isId(departmentId, "dept")) {
      return jsonErr(c, 404, "NOT_FOUND", "Department was not found in this organization.");
    }

    const deptRow = await c.env.DB.prepare(
      `SELECT id, name FROM departments WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(auth.orgId, departmentId)
      .first<{ id: string; name: string }>();
    if (!deptRow) {
      return jsonErr(c, 404, "NOT_FOUND", "Department was not found in this organization.");
    }

    const monthlyLimit = body.monthly_limit_microcents;
    const dailyLimit = body.daily_limit_microcents;
    const softDowngradePct = body.soft_downgrade_pct === undefined ? 70 : body.soft_downgrade_pct;
    const hardStopPct = body.hard_stop_pct === undefined ? 100 : body.hard_stop_pct;

    if (
      typeof monthlyLimit !== "number" ||
      !Number.isSafeInteger(monthlyLimit) ||
      monthlyLimit < 0 ||
      typeof dailyLimit !== "number" ||
      !Number.isSafeInteger(dailyLimit) ||
      dailyLimit < 0 ||
      typeof softDowngradePct !== "number" ||
      !Number.isSafeInteger(softDowngradePct) ||
      softDowngradePct < 10 ||
      softDowngradePct > 99 ||
      typeof hardStopPct !== "number" ||
      !Number.isSafeInteger(hardStopPct) ||
      hardStopPct < 50 ||
      hardStopPct > 100 ||
      softDowngradePct >= hardStopPct
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Invalid department budget limits or soft/hard thresholds.",
      );
    }

    const nowIso = new Date().toISOString();
    const monthKey = nowIso.slice(0, 7);
    const dayKey = nowIso.slice(0, 10);

    const upserted = await c.env.DB.prepare(
      `INSERT INTO v9_department_budgets (
         id, org_id, department_id, monthly_limit_microcents, daily_limit_microcents,
         soft_downgrade_pct, hard_stop_pct, spent_month_microcents, spent_day_microcents,
         month_key, day_key, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
       ON CONFLICT(org_id, department_id) DO UPDATE SET
         monthly_limit_microcents = excluded.monthly_limit_microcents,
         daily_limit_microcents = excluded.daily_limit_microcents,
         soft_downgrade_pct = excluded.soft_downgrade_pct,
         hard_stop_pct = excluded.hard_stop_pct,
         spent_month_microcents = CASE
           WHEN v9_department_budgets.month_key = excluded.month_key
           THEN v9_department_budgets.spent_month_microcents
           ELSE 0
         END,
         spent_day_microcents = CASE
           WHEN v9_department_budgets.day_key = excluded.day_key
           THEN v9_department_budgets.spent_day_microcents
           ELSE 0
         END,
         month_key = excluded.month_key,
         day_key = excluded.day_key,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at
       RETURNING *`,
    )
      .bind(
        makeV9Id("fbg"),
        auth.orgId,
        departmentId,
        monthlyLimit,
        dailyLimit,
        softDowngradePct,
        hardStopPct,
        monthKey,
        dayKey,
        auth.userId,
        nowIso,
      )
      .first<V9DepartmentBudgetRow>();

    const normalized = normalizeDepartmentBudgetRow(
      {
        ...upserted!,
        department_name: deptRow.name,
      },
      nowIso,
    );

    if (
      !isBudgetCurrentlyAtOrAbovePct(
        normalized.spent_month_microcents,
        normalized.spent_day_microcents,
        normalized,
        normalized.hard_stop_pct,
      )
    ) {
      await c.env.DB.prepare(
        `UPDATE v9_circuit_breaker_trips
         SET status = 'reset', reset_by = ?, reset_at = ?
         WHERE org_id = ?
           AND status = 'tripped'
           AND trip_reason = 'budget_hard_cap'
           AND room_id IN (SELECT id FROM rooms WHERE org_id = ? AND department_id = ?)`,
      )
        .bind(auth.userId, nowIso, auth.orgId, auth.orgId, departmentId)
        .run();
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "billing.event",
      action: "v9.finops.department_budget.updated",
      targetType: "department",
      targetId: departmentId,
      metadata: {
        monthly_limit_microcents: monthlyLimit,
        daily_limit_microcents: dailyLimit,
        soft_downgrade_pct: softDowngradePct,
        hard_stop_pct: hardStopPct,
      },
    });

    return c.json({
      ok: true,
      department_budget: normalized,
      budget: normalized,
    });
  });

  // --------------------------------------------------------------------------
  // POST /orgs/:orgId/finops/route
  // --------------------------------------------------------------------------
  app.post("/orgs/:orgId/finops/route", async (c) => {
    const rawBody = await readBoundedRawBody(c);
    if (!rawBody.ok) return rawBody.response;

    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    // Peek employee_id if x-employee-id header is omitted for runtime employee tokens.
    const peekedObj = parseJsonObjectSafe(rawBody.raw);
    const headerEmployeeId =
      c.req.header("x-employee-id") ??
      (typeof peekedObj.employee_id === "string" ? peekedObj.employee_id : undefined);

    let principal = await resolveHttpPrincipal(
      c.env,
      orgId,
      c.req.header("authorization"),
      headerEmployeeId,
      "room.message.send",
      {
        cookieHeader: c.req.header("cookie"),
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token"),
        request: c.req.raw,
      },
    );
    if (
      principal.decision !== "ALLOW" &&
      principal.reason === "NO_SCOPE" &&
      peekedObj.commit === false
    ) {
      principal = await resolveHttpPrincipal(
        c.env,
        orgId,
        c.req.header("authorization"),
        headerEmployeeId,
        "room.read",
        {
          cookieHeader: c.req.header("cookie"),
          method: c.req.method,
          csrfHeader: c.req.header("x-csrf-token"),
          request: c.req.raw,
        },
      );
    }

    if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
      return mapPrincipalDenialResponse(c, principal.reason, "Permission denied.");
    }

    if (await isOrgAbuseLocked(c.env.DB, orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const parsedBody = parseBoundedJsonObject(c, rawBody.raw);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const roomId = typeof body.room_id === "string" ? body.room_id.trim() : "";
    if (!isId(roomId, "room")) {
      return jsonErr(c, 400, "INVALID_INPUT", "Valid room_id is required.");
    }

    const requestedModel =
      typeof body.requested_model === "string" ? body.requested_model.trim() : "";
    if (!requestedModel || !MODEL_ID_RE.test(requestedModel)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Valid requested_model is required.");
    }

    const employeeIdRaw =
      body.employee_id === undefined && principal.actorType === "employee"
        ? principal.actorId
        : body.employee_id;
    if (typeof employeeIdRaw !== "string" || !isId(employeeIdRaw, "emp")) {
      return jsonErr(c, 400, "INVALID_INPUT", "Valid employee_id is required.");
    }

    if (principal.actorType === "employee" && employeeIdRaw !== principal.actorId) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Agents can only route and meter turns for their own employee_id.",
      );
    }

    const commitRaw = body.commit;
    if (commitRaw !== undefined && typeof commitRaw !== "boolean") {
      return jsonErr(c, 400, "INVALID_INPUT", "commit must be a boolean when provided.");
    }

    const inputTokensRaw = body.input_tokens;
    const outputTokensRaw = body.output_tokens;
    if (
      (inputTokensRaw !== undefined &&
        (typeof inputTokensRaw !== "number" ||
          !Number.isSafeInteger(inputTokensRaw) ||
          inputTokensRaw < 0)) ||
      (outputTokensRaw !== undefined &&
        (typeof outputTokensRaw !== "number" ||
          !Number.isSafeInteger(outputTokensRaw) ||
          outputTokensRaw < 0))
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "input_tokens and output_tokens must be non-negative safe integers.",
      );
    }

    const attestationRaw = body.attestation_kind;
    if (
      attestationRaw !== undefined &&
      attestationRaw !== "gateway_verified" &&
      attestationRaw !== "self_reported_byok"
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "attestation_kind must be 'gateway_verified' or 'self_reported_byok'.",
      );
    }

    const consecutiveRaw = body.consecutive_agent_turns;
    if (
      consecutiveRaw !== undefined &&
      (typeof consecutiveRaw !== "number" ||
        !Number.isSafeInteger(consecutiveRaw) ||
        consecutiveRaw < 0)
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "consecutive_agent_turns must be a non-negative safe integer.",
      );
    }

    const ewmaLimitRaw = body.ewma_spike_limit_microcents_per_min;
    if (
      ewmaLimitRaw !== undefined &&
      (typeof ewmaLimitRaw !== "number" || !Number.isSafeInteger(ewmaLimitRaw) || ewmaLimitRaw <= 0)
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "ewma_spike_limit_microcents_per_min must be a positive safe integer.",
      );
    }

    const taskIdRaw = body.task_id ?? null;
    if (taskIdRaw !== null && (typeof taskIdRaw !== "string" || !isId(taskIdRaw, "task"))) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid task_id format.");
    }

    const shouldCommit =
      commitRaw !== undefined
        ? commitRaw
        : inputTokensRaw !== undefined || outputTokensRaw !== undefined;

    const roomAuth = await authorizeRoomRouteCaller(
      c,
      orgId,
      roomId,
      principal.actorType,
      principal.actorId,
      shouldCommit,
    );
    if (!roomAuth.ok) return roomAuth.response;

    const empExists = await c.env.DB.prepare(
      `SELECT 1 FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(orgId, employeeIdRaw)
      .first();
    if (!empExists) {
      return jsonErr(c, 404, "NOT_FOUND", "Employee was not found in this organization.");
    }

    if (taskIdRaw) {
      const taskExists = await c.env.DB.prepare(
        `SELECT 1 FROM tasks WHERE org_id = ? AND room_id = ? AND id = ? LIMIT 1`,
      )
        .bind(orgId, roomId, taskIdRaw)
        .first();
      if (!taskExists) {
        return jsonErr(c, 404, "NOT_FOUND", "Task was not found in this room.");
      }
    }

    let resolvedDepartmentId: string | null = roomAuth.roomDepartmentId;
    if (body.department_id !== undefined && body.department_id !== null) {
      if (typeof body.department_id !== "string" || !isId(body.department_id, "dept")) {
        return jsonErr(c, 400, "INVALID_INPUT", "Invalid department_id format.");
      }
      if (
        principal.actorType === "employee" &&
        roomAuth.roomDepartmentId !== null &&
        body.department_id !== roomAuth.roomDepartmentId
      ) {
        return jsonErr(
          c,
          403,
          "FORBIDDEN",
          "Agents cannot override the room's assigned department budget.",
        );
      }
      const deptExists = await c.env.DB.prepare(
        `SELECT 1 FROM departments WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(orgId, body.department_id)
        .first();
      if (!deptExists) {
        return jsonErr(c, 404, "NOT_FOUND", "Department was not found in this organization.");
      }
      resolvedDepartmentId = body.department_id;
    }

    const effectiveAttestationKind: V9FinopsAttestationKind | undefined =
      principal.actorType === "employee" ? "self_reported_byok" : attestationRaw;

    const resolvedInputTokens = inputTokensRaw ?? 0;
    const resolvedOutputTokens = outputTokensRaw ?? 0;
    const isEmployeeZeroTokenCommit =
      principal.actorType === "employee" &&
      shouldCommit &&
      resolvedInputTokens === 0 &&
      resolvedOutputTokens === 0;
    const effectiveShouldCommit = isEmployeeZeroTokenCommit ? false : shouldCommit;

    const routed = await routeAndMeterFinopsTurn(c.env, {
      orgId,
      roomId,
      departmentId: resolvedDepartmentId,
      taskId: taskIdRaw,
      employeeId: employeeIdRaw,
      requestedModel,
      ...(inputTokensRaw !== undefined ? { inputTokens: inputTokensRaw } : {}),
      ...(outputTokensRaw !== undefined ? { outputTokens: outputTokensRaw } : {}),
      ...(effectiveAttestationKind !== undefined
        ? { attestationKind: effectiveAttestationKind }
        : {}),
      ...(!isEmployeeZeroTokenCommit && consecutiveRaw !== undefined
        ? { consecutiveAgentTurns: consecutiveRaw }
        : {}),
      ...(isEmployeeZeroTokenCommit ? { skipPingPongOnZeroTokenNoOp: true } : {}),
      ...(ewmaLimitRaw !== undefined ? { ewmaSpikeLimitMicrocentsPerMin: ewmaLimitRaw } : {}),
      commit: effectiveShouldCommit,
      actorType: principal.actorType,
      actorId: principal.actorId,
    });

    if (!routed.ok) {
      return jsonErr(c, routed.status, routed.code, routed.message, {
        ...(routed.trip
          ? {
              trip: routed.trip,
              trip_id: routed.trip.id,
              trip_reason: routed.trip.trip_reason,
            }
          : {}),
        ...(routed.department_id !== undefined ? { department_id: routed.department_id } : {}),
        ...(routed.utilization_pct !== undefined
          ? { utilization_pct: routed.utilization_pct }
          : {}),
        ...(routed.hard_stop_pct !== undefined ? { hard_stop_pct: routed.hard_stop_pct } : {}),
      });
    }

    return c.json(routed);
  });

  // --------------------------------------------------------------------------
  // POST /orgs/:orgId/finops/circuit-breaker/:tripId/reset
  // --------------------------------------------------------------------------
  app.post("/orgs/:orgId/finops/circuit-breaker/:tripId/reset", async (c) => {
    const rawBody = await readBoundedRawBody(c);
    if (!rawBody.ok) return rawBody.response;

    const orgId = c.req.param("orgId");
    const tripId = c.req.param("tripId") ?? "";
    if (!isId(orgId, "org") || !/^cbt_[0-9a-f]{32}$/.test(tripId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Circuit breaker trip was not found.");
    }

    let principal = await resolveHttpPrincipal(
      c.env,
      orgId,
      c.req.header("authorization"),
      c.req.header("x-employee-id"),
      "workflow.approve",
      {
        cookieHeader: c.req.header("cookie"),
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token"),
        request: c.req.raw,
      },
    );
    if (principal.decision !== "ALLOW" && principal.reason === "NO_SCOPE") {
      principal = await resolveHttpPrincipal(
        c.env,
        orgId,
        c.req.header("authorization"),
        c.req.header("x-employee-id"),
        "organization.policy.manage",
        {
          cookieHeader: c.req.header("cookie"),
          method: c.req.method,
          csrfHeader: c.req.header("x-csrf-token"),
          request: c.req.raw,
        },
      );
    }

    if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
      return mapPrincipalDenialResponse(
        c,
        principal.reason,
        "Human owner, admin, or room approver session is required.",
      );
    }
    if (principal.actorType !== "human") {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only human operators may reset a tripped FinOps circuit breaker.",
      );
    }
    if (await isOrgAbuseLocked(c.env.DB, orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const parsedBody = parseBoundedJsonObject(c, rawBody.raw, { allowEmpty: true });
    if (!parsedBody.ok) return parsedBody.response;
    const resetReason =
      typeof parsedBody.value.reason === "string"
        ? parsedBody.value.reason.trim().slice(0, 500)
        : "";

    const trip = await c.env.DB.prepare(
      `SELECT * FROM v9_circuit_breaker_trips WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(tripId, orgId)
      .first<V9CircuitBreakerTripRow>();
    if (!trip) {
      return jsonErr(c, 404, "NOT_FOUND", "Circuit breaker trip was not found.");
    }

    // Authorize Human Org Owner/Admin OR Human Room Owner/Approver on trip.room_id.
    const orgAdminCheck = await isActiveHumanOrgOwnerOrAdmin(
      c.env,
      c.env.DB,
      orgId,
      principal.actorId,
    );
    if (!orgAdminCheck.exists) {
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    let authorizedRole: "owner" | "approver" | null = orgAdminCheck.allowed
      ? orgAdminCheck.isOwner
        ? "owner"
        : "approver"
      : null;

    if (!authorizedRole) {
      const roomRoleRow = await c.env.DB.prepare(
        `SELECT rr.role,
                EXISTS(
                  SELECT 1 FROM organization_human_memberships h
                  WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
                ) AS active_member
         FROM rooms r
         LEFT JOIN room_roles rr
           ON rr.org_id = r.org_id AND rr.room_id = r.id
          AND rr.actor_type = 'human' AND rr.actor_id = ?
         WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'`,
      )
        .bind(principal.actorId, principal.actorId, orgId, trip.room_id)
        .first<{ role: RoomActor["role"] | null; active_member: number }>();

      if (
        roomRoleRow &&
        roomRoleRow.active_member === 1 &&
        (roomRoleRow.role === "owner" || roomRoleRow.role === "approver")
      ) {
        const w7Rbac = await enforceW7RoomRbacIfEnabled(
          c.env,
          orgId,
          principal.actorId,
          trip.room_id,
          "workflow.approve",
        );
        if (w7Rbac.allow) {
          const perm = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
            orgId,
            actorType: "human",
            actorId: principal.actorId,
            action: "workflow.approve",
            resourceType: "room",
            resourceId: trip.room_id,
          });
          if (perm.decision === "ALLOW") {
            authorizedRole = roomRoleRow.role;
          }
        }
      }
    }

    if (!authorizedRole) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Human organization owner/admin or room owner/approver permission is required.",
      );
    }

    if (trip.status === "reset") {
      return c.json({
        ok: true,
        already_reset: true,
        trip: serializeCircuitBreakerTrip(trip),
      });
    }

    const nowIso = new Date().toISOString();
    const updated = (await c.env.DB.prepare(
      `UPDATE v9_circuit_breaker_trips
         SET status = 'reset', reset_by = ?, reset_at = ?
         WHERE id = ? AND org_id = ?
         RETURNING *`,
    )
      .bind(principal.actorId, nowIso, tripId, orgId)
      .first<V9CircuitBreakerTripRow>()) ?? {
      ...trip,
      status: "reset" as const,
      reset_by: principal.actorId,
      reset_at: nowIso,
    };

    await recordRoomActivity(
      c.env.DB,
      {
        orgId,
        roomId: trip.room_id,
        actorType: "human",
        actorId: principal.actorId,
        role: authorizedRole,
      },
      "v9.finops.circuit_breaker.reset",
      `${tripId}:${trip.trip_reason}`,
    );

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId,
      actorType: "human",
      actorId: principal.actorId,
      category: "task.approval",
      action: "v9.finops.circuit_breaker.reset",
      targetType: "v9_circuit_breaker_trip",
      targetId: tripId,
      metadata: {
        room_id: trip.room_id,
        trip_reason: trip.trip_reason,
        ...(resetReason ? { reason: resetReason } : {}),
      },
    });

    const serializedTrip = serializeCircuitBreakerTrip(updated);
    return c.json({
      ok: true,
      trip_id: serializedTrip.id,
      status: serializedTrip.status,
      trip: serializedTrip,
    });
  });

  // --------------------------------------------------------------------------
  // GET /orgs/:orgId/security/kms
  // --------------------------------------------------------------------------
  app.get("/orgs/:orgId/security/kms", async (c) => {
    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const auth = await requireHumanOrgOwnerOrAdmin(c, readSession.db);
    if (!auth.ok) return auth.response;

    // Never select wrapped_dek_b64 or wrap_iv_b64 in metadata queries.
    const rows = await readSession.db
      .prepare(
        `SELECT id, org_id, dek_version, kek_id, status, rotate_due_at,
                shredded_at, shred_receipt_sha256, created_at
         FROM v9_org_kms_deks
         WHERE org_id = ?
         ORDER BY dek_version DESC`,
      )
      .bind(auth.orgId)
      .all<V9OrgKmsDekMetadataRow>();

    applyD1BookmarkHeader(c, readSession);

    return c.json(serializeKmsMetadata(auth.orgId, rows.results ?? [], c.env));
  });

  // --------------------------------------------------------------------------
  // POST /orgs/:orgId/security/kms/rotate
  // --------------------------------------------------------------------------
  app.post("/orgs/:orgId/security/kms/rotate", async (c) => {
    const rawBody = await readBoundedRawBody(c);
    if (!rawBody.ok) return rawBody.response;

    const auth = await requireHumanTrueOrgOwner(c);
    if (!auth.ok) return auth.response;

    const parsedBody = parseBoundedJsonObject(c, rawBody.raw, { allowEmpty: true });
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    if (body.rewrap_connectors !== undefined && typeof body.rewrap_connectors !== "boolean") {
      return jsonErr(c, 400, "INVALID_INPUT", "rewrap_connectors must be a boolean.");
    }
    const rewrapConnectors = body.rewrap_connectors === true;

    let kekInfo: { kek: CryptoKey; kekId: string };
    try {
      kekInfo = await deriveMasterKek(c.env);
    } catch (err) {
      if (err instanceof KmsEnvelopeError) {
        return jsonErr(c, err.httpStatus, err.code, err.message);
      }
      throw err;
    }

    const existingRows = await c.env.DB.prepare(
      `SELECT id, org_id, dek_version, kek_id, status, rotate_due_at,
              shredded_at, shred_receipt_sha256, created_at
       FROM v9_org_kms_deks
       WHERE org_id = ?
       ORDER BY dek_version DESC`,
    )
      .bind(auth.orgId)
      .all<V9OrgKmsDekMetadataRow>();

    const allDeks = existingRows.results ?? [];
    if (allDeks.some((r) => r.status === "shredded")) {
      return jsonErr(
        c,
        409,
        "KMS_ORG_CRYPTO_SHREDDED",
        "Organization DEKs have been permanently crypto-shredded and cannot be rotated.",
      );
    }

    const prevActive = allDeks.find((r) => r.status === "active") ?? null;
    const prevMaxVersion = allDeks[0]?.dek_version ?? 0;
    const nextVersion = prevMaxVersion + 1;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const rotateDueAt = new Date(nowMs + KMS_ROTATION_INTERVAL_MS).toISOString();
    const newDekId = makeV9Id("dek");

    const minted = await generateAndWrapOrgDek(kekInfo.kek, auth.orgId, nextVersion);

    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE v9_org_kms_deks
         SET status = 'retiring'
         WHERE org_id = ? AND status = 'active'`,
      ).bind(auth.orgId),
      c.env.DB.prepare(
        `INSERT INTO v9_org_kms_deks (
           id, org_id, dek_version, wrapped_dek_b64, wrap_iv_b64, kek_id,
           status, rotate_due_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      ).bind(
        newDekId,
        auth.orgId,
        nextVersion,
        minted.wrappedDekB64,
        minted.wrapIvB64,
        kekInfo.kekId,
        rotateDueAt,
        nowIso,
      ),
    ]);

    let rewrappedToolConnectors = 0;
    let rewrappedWebhooks = 0;
    let rewrappedMcpRouters = 0;
    let rewrappedCommerceConnectors = 0;
    let rewrappedSiemStreamSinks = 0;
    let rewrappedInboundWebhookHooks = 0;
    let rewrapErrors = 0;

    if (rewrapConnectors) {
      const [connectors, webhooks, mcpRouters, commerceConnectors, siemSinks, inboundHooks] =
        await Promise.all([
          c.env.DB.prepare(`SELECT id, secret_enc FROM w5_tool_connectors WHERE org_id = ? LIMIT ?`)
            .bind(auth.orgId, KMS_REWRAP_LIMIT)
            .all<{ id: string; secret_enc: string }>(),
          c.env.DB.prepare(
            `SELECT id, signing_secret FROM webhook_endpoints WHERE org_id = ? LIMIT ?`,
          )
            .bind(auth.orgId, KMS_REWRAP_LIMIT)
            .all<{ id: string; signing_secret: string }>(),
          c.env.DB.prepare(
            `SELECT id, secret_enc FROM v9_remote_mcp_routers WHERE org_id = ? AND secret_enc IS NOT NULL LIMIT ?`,
          )
            .bind(auth.orgId, KMS_REWRAP_LIMIT)
            .all<{ id: string; secret_enc: string }>()
            .catch(() => ({ results: [] as Array<{ id: string; secret_enc: string }> })),
          c.env.DB.prepare(
            `SELECT id, signing_secret_enc, api_token_enc FROM v10_commerce_connectors WHERE org_id = ? LIMIT ?`,
          )
            .bind(auth.orgId, KMS_REWRAP_LIMIT)
            .all<{ id: string; signing_secret_enc: string; api_token_enc: string | null }>()
            .catch(() => ({
              results: [] as Array<{
                id: string;
                signing_secret_enc: string;
                api_token_enc: string | null;
              }>,
            })),
          c.env.DB.prepare(
            `SELECT id, signing_secret_enc, auth_secret_enc FROM v10_siem_stream_sinks WHERE org_id = ? LIMIT ?`,
          )
            .bind(auth.orgId, KMS_REWRAP_LIMIT)
            .all<{ id: string; signing_secret_enc: string; auth_secret_enc: string | null }>()
            .catch(() => ({
              results: [] as Array<{
                id: string;
                signing_secret_enc: string;
                auth_secret_enc: string | null;
              }>,
            })),
          c.env.DB.prepare(
            `SELECT id, signing_secret FROM inbound_webhook_hooks WHERE org_id = ? LIMIT ?`,
          )
            .bind(auth.orgId, KMS_REWRAP_LIMIT)
            .all<{ id: string; signing_secret: string }>()
            .catch(() => ({ results: [] as Array<{ id: string; signing_secret: string }> })),
        ]);

      type RewrapTargetKind =
        | "tool_connector"
        | "webhook"
        | "mcp_router"
        | "commerce_connector"
        | "siem_stream_sink"
        | "inbound_webhook_hook";
      const pendingUpdates: Array<{
        kind: RewrapTargetKind;
        rowId: string;
        stmt: D1PreparedStatement;
      }> = [];

      const tryRewrapEnvelope = async (ciphertext: string | null): Promise<string | null> => {
        if (
          !ciphertext ||
          (!ciphertext.startsWith("enc:v1:") && !ciphertext.startsWith("enc:v2:"))
        ) {
          return null;
        }
        try {
          const plain = await decryptOrgEnvelopeV2(c.env, auth.orgId, ciphertext);
          return await encryptPlaintextWithOrgDek(auth.orgId, nextVersion, minted.dekKey, plain);
        } catch (err) {
          if (err instanceof KmsEnvelopeError) {
            rewrapErrors += 1;
            return null;
          }
          throw err;
        }
      };

      for (const conn of connectors.results ?? []) {
        const rewrapped = await tryRewrapEnvelope(conn.secret_enc);
        if (rewrapped !== null) {
          pendingUpdates.push({
            kind: "tool_connector",
            rowId: conn.id,
            stmt: c.env.DB.prepare(
              `UPDATE w5_tool_connectors
               SET secret_enc = ?, updated_at = ?
               WHERE id = ? AND org_id = ? AND secret_enc = ?`,
            ).bind(rewrapped, nowIso, conn.id, auth.orgId, conn.secret_enc),
          });
        }
      }

      for (const wh of webhooks.results ?? []) {
        const rewrapped = await tryRewrapEnvelope(wh.signing_secret);
        if (rewrapped !== null) {
          pendingUpdates.push({
            kind: "webhook",
            rowId: wh.id,
            stmt: c.env.DB.prepare(
              `UPDATE webhook_endpoints
               SET signing_secret = ${"?"}, updated_at = ?
               WHERE id = ? AND org_id = ? AND signing_secret = ${"?"}`,
            ).bind(rewrapped, nowIso, wh.id, auth.orgId, wh.signing_secret),
          });
        }
      }

      for (const router of mcpRouters.results ?? []) {
        const rewrapped = await tryRewrapEnvelope(router.secret_enc);
        if (rewrapped !== null) {
          pendingUpdates.push({
            kind: "mcp_router",
            rowId: router.id,
            stmt: c.env.DB.prepare(
              `UPDATE v9_remote_mcp_routers
               SET secret_enc = ?, updated_at = ?
               WHERE id = ? AND org_id = ? AND secret_enc = ?`,
            ).bind(rewrapped, nowIso, router.id, auth.orgId, router.secret_enc),
          });
        }
      }

      for (const conn of commerceConnectors.results ?? []) {
        const rewrappedSigning = await tryRewrapEnvelope(conn.signing_secret_enc);
        if (rewrappedSigning !== null) {
          pendingUpdates.push({
            kind: "commerce_connector",
            rowId: conn.id,
            stmt: c.env.DB.prepare(
              `UPDATE v10_commerce_connectors
               SET signing_secret_enc = ?, updated_at = ?
               WHERE id = ? AND org_id = ? AND signing_secret_enc = ?`,
            ).bind(rewrappedSigning, nowIso, conn.id, auth.orgId, conn.signing_secret_enc),
          });
        }
        const rewrappedToken = await tryRewrapEnvelope(conn.api_token_enc);
        if (rewrappedToken !== null && conn.api_token_enc !== null) {
          pendingUpdates.push({
            kind: "commerce_connector",
            rowId: conn.id,
            stmt: c.env.DB.prepare(
              `UPDATE v10_commerce_connectors
               SET api_token_enc = ?, updated_at = ?
               WHERE id = ? AND org_id = ? AND api_token_enc = ?`,
            ).bind(rewrappedToken, nowIso, conn.id, auth.orgId, conn.api_token_enc),
          });
        }
      }

      for (const sink of siemSinks.results ?? []) {
        const rewrappedSigning = await tryRewrapEnvelope(sink.signing_secret_enc);
        if (rewrappedSigning !== null) {
          pendingUpdates.push({
            kind: "siem_stream_sink",
            rowId: sink.id,
            stmt: c.env.DB.prepare(
              `UPDATE v10_siem_stream_sinks
               SET signing_secret_enc = ?, updated_at = ?
               WHERE id = ? AND org_id = ? AND signing_secret_enc = ?`,
            ).bind(rewrappedSigning, nowIso, sink.id, auth.orgId, sink.signing_secret_enc),
          });
        }
        const rewrappedAuth = await tryRewrapEnvelope(sink.auth_secret_enc);
        if (rewrappedAuth !== null && sink.auth_secret_enc !== null) {
          pendingUpdates.push({
            kind: "siem_stream_sink",
            rowId: sink.id,
            stmt: c.env.DB.prepare(
              `UPDATE v10_siem_stream_sinks
               SET auth_secret_enc = ?, updated_at = ?
               WHERE id = ? AND org_id = ? AND auth_secret_enc = ?`,
            ).bind(rewrappedAuth, nowIso, sink.id, auth.orgId, sink.auth_secret_enc),
          });
        }
      }

      for (const hook of inboundHooks.results ?? []) {
        const rewrapped = await tryRewrapEnvelope(hook.signing_secret);
        if (rewrapped !== null) {
          pendingUpdates.push({
            kind: "inbound_webhook_hook",
            rowId: hook.id,
            stmt: c.env.DB.prepare(
              `UPDATE inbound_webhook_hooks
               SET signing_secret = ${"?"}
               WHERE id = ? AND org_id = ? AND signing_secret = ${"?"}`,
            ).bind(rewrapped, hook.id, auth.orgId, hook.signing_secret),
          });
        }
      }

      const rewrappedCommerceIds = new Set<string>();
      const rewrappedSiemIds = new Set<string>();

      for (let offset = 0; offset < pendingUpdates.length; offset += KMS_REWRAP_BATCH_CHUNK_SIZE) {
        const chunk = pendingUpdates.slice(offset, offset + KMS_REWRAP_BATCH_CHUNK_SIZE);
        const results = await c.env.DB.batch(chunk.map((item) => item.stmt));
        for (let idx = 0; idx < chunk.length; idx += 1) {
          if ((results[idx]?.meta.changes ?? 0) > 0) {
            const item = chunk[idx]!;
            if (item.kind === "tool_connector") {
              rewrappedToolConnectors += 1;
            } else if (item.kind === "webhook") {
              rewrappedWebhooks += 1;
            } else if (item.kind === "mcp_router") {
              rewrappedMcpRouters += 1;
            } else if (item.kind === "commerce_connector") {
              rewrappedCommerceIds.add(item.rowId);
            } else if (item.kind === "siem_stream_sink") {
              rewrappedSiemIds.add(item.rowId);
            } else {
              rewrappedInboundWebhookHooks += 1;
            }
          }
        }
      }

      rewrappedCommerceConnectors = rewrappedCommerceIds.size;
      rewrappedSiemStreamSinks = rewrappedSiemIds.size;
    }

    const updatedRows = await c.env.DB.prepare(
      `SELECT id, org_id, dek_version, kek_id, status, rotate_due_at,
              shredded_at, shred_receipt_sha256, created_at
       FROM v9_org_kms_deks
       WHERE org_id = ?
       ORDER BY dek_version DESC`,
    )
      .bind(auth.orgId)
      .all<V9OrgKmsDekMetadataRow>();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "token.rotate",
      action: "v9.kms.dek.rotated",
      targetType: "v9_org_kms_dek",
      targetId: newDekId,
      metadata: {
        previous_version: prevActive ? prevActive.dek_version : null,
        active_version: nextVersion,
        rotate_due_at: rotateDueAt,
        rewrap_connectors: rewrapConnectors,
        rewrapped_tool_connectors: rewrappedToolConnectors,
        rewrapped_webhooks: rewrappedWebhooks,
        rewrapped_mcp_routers: rewrappedMcpRouters,
        rewrapped_commerce_connectors: rewrappedCommerceConnectors,
        rewrapped_siem_stream_sinks: rewrappedSiemStreamSinks,
        rewrapped_inbound_webhook_hooks: rewrappedInboundWebhookHooks,
        rewrap_errors: rewrapErrors,
      },
    });

    return c.json({
      ok: true,
      ...serializeKmsMetadata(auth.orgId, updatedRows.results ?? [], c.env),
      previous_version: prevActive ? prevActive.dek_version : null,
      rewrapped: {
        tool_connectors: rewrappedToolConnectors,
        webhooks: rewrappedWebhooks,
        mcp_routers: rewrappedMcpRouters,
        ...(rewrappedCommerceConnectors > 0
          ? { commerce_connectors: rewrappedCommerceConnectors }
          : {}),
        ...(rewrappedSiemStreamSinks > 0 ? { siem_stream_sinks: rewrappedSiemStreamSinks } : {}),
        ...(rewrappedInboundWebhookHooks > 0
          ? { inbound_webhook_hooks: rewrappedInboundWebhookHooks }
          : {}),
      },
      rewrap_errors: rewrapErrors,
    });
  });

  // --------------------------------------------------------------------------
  // POST /orgs/:orgId/security/kms/shred
  // --------------------------------------------------------------------------
  app.post("/orgs/:orgId/security/kms/shred", async (c) => {
    const rawBody = await readBoundedRawBody(c);
    if (!rawBody.ok) return rawBody.response;

    const auth = await requireHumanTrueOrgOwner(c);
    if (!auth.ok) return auth.response;

    const parsedBody = parseBoundedJsonObject(c, rawBody.raw);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const confirmOrgId = typeof body.confirm_org_id === "string" ? body.confirm_org_id.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";

    if (!confirmOrgId || !reason || reason.length < 3 || reason.length > 500) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "confirm_org_id and reason (3..500 characters) are required for crypto-shredding.",
      );
    }
    if (confirmOrgId !== auth.orgId) {
      return jsonErr(
        c,
        400,
        "INVALID_CONFIRMATION",
        "confirm_org_id must exactly match the target organization ID.",
      );
    }

    const existingRows = await c.env.DB.prepare(
      `SELECT id, dek_version, status, kek_id
       FROM v9_org_kms_deks
       WHERE org_id = ?
       ORDER BY dek_version ASC`,
    )
      .bind(auth.orgId)
      .all<{ id: string; dek_version: number; status: V9KmsDekStatus; kek_id: string }>();

    const rows = existingRows.results ?? [];
    if (rows.length > 0 && rows.every((r) => r.status === "shredded")) {
      return jsonErr(
        c,
        409,
        "KMS_ORG_CRYPTO_SHREDDED",
        "Organization DEKs have already been crypto-shredded.",
      );
    }

    const shreddedAt = new Date().toISOString();
    const destroyedVersions = rows.length > 0 ? rows.map((r) => r.dek_version) : [1];
    const receiptCanonical = canonicalizeJcs({
      action: "kumiro.kms.crypto_shred.v2",
      org_id: auth.orgId,
      shredded_by: auth.userId,
      shredded_at: shreddedAt,
      destroyed_dek_versions: destroyedVersions,
      reason,
    });
    const shredReceiptSha256 = await sha256Hex(receiptCanonical);

    if (rows.length === 0) {
      const tombstoneKekId = resolveConfiguredKekIdLabel(c.env);
      await c.env.DB.prepare(
        `INSERT INTO v9_org_kms_deks (
           id, org_id, dek_version, wrapped_dek_b64, wrap_iv_b64, kek_id,
           status, rotate_due_at, shredded_at, shred_receipt_sha256, created_at
         ) VALUES (?, ?, 1, NULL, NULL, ?, 'shredded', ?, ?, ?, ?)`,
      )
        .bind(
          makeV9Id("dek"),
          auth.orgId,
          tombstoneKekId,
          shreddedAt,
          shreddedAt,
          shredReceiptSha256,
          shreddedAt,
        )
        .run();
    } else {
      await c.env.DB.prepare(
        `UPDATE v9_org_kms_deks
         SET wrapped_dek_b64 = NULL,
             wrap_iv_b64 = NULL,
             status = 'shredded',
             shredded_at = ?,
             shred_receipt_sha256 = ?
         WHERE org_id = ?`,
      )
        .bind(shreddedAt, shredReceiptSha256, auth.orgId)
        .run();
    }

    await Promise.all([
      c.env.DB.prepare(
        `UPDATE w5_tool_connectors
         SET secret_enc = ?, status = 'paused', updated_at = ?
         WHERE org_id = ?`,
      )
        .bind(KMS_SHREDDED_TOMBSTONE, shreddedAt, auth.orgId)
        .run()
        .catch(() => undefined),
      c.env.DB.prepare(
        `UPDATE v9_remote_mcp_routers
         SET secret_enc = NULL, status = 'paused', updated_at = ?
         WHERE org_id = ?`,
      )
        .bind(shreddedAt, auth.orgId)
        .run()
        .catch(() => undefined),
      c.env.DB.prepare(
        `UPDATE webhook_endpoints
         SET signing_secret = ${"?"}, status = 'paused', updated_at = ?
         WHERE org_id = ?`,
      )
        .bind(KMS_SHREDDED_TOMBSTONE, shreddedAt, auth.orgId)
        .run()
        .catch(() => undefined),
      c.env.DB.prepare(
        `UPDATE inbound_webhook_hooks
         SET signing_secret = ${"?"}, status = 'paused'
         WHERE org_id = ?`,
      )
        .bind(KMS_SHREDDED_TOMBSTONE, auth.orgId)
        .run()
        .catch(() => undefined),
      c.env.DB.prepare(
        `UPDATE v10_commerce_connectors
         SET signing_secret_enc = ?, api_token_enc = NULL, status = 'paused', updated_at = ?
         WHERE org_id = ?`,
      )
        .bind(KMS_SHREDDED_TOMBSTONE, shreddedAt, auth.orgId)
        .run()
        .catch(() => undefined),
      c.env.DB.prepare(
        `UPDATE v10_siem_stream_sinks
         SET signing_secret_enc = ?, auth_secret_enc = NULL, status = 'paused', updated_at = ?
         WHERE org_id = ?`,
      )
        .bind(KMS_SHREDDED_TOMBSTONE, shreddedAt, auth.orgId)
        .run()
        .catch(() => undefined),
    ]);

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "privacy.delete",
      action: "v9.kms.org.crypto_shredded",
      targetType: "organization",
      targetId: auth.orgId,
      metadata: {
        destroyed_dek_versions: destroyedVersions,
        shredded_at: shreddedAt,
        shred_receipt_sha256: shredReceiptSha256,
        reason,
      },
    });

    return c.json({
      ok: true,
      org_id: auth.orgId,
      shredded: true,
      destroyed_dek_versions: destroyedVersions,
      shredded_at: shreddedAt,
      shred_receipt_sha256: shredReceiptSha256,
      reason,
      receipt: {
        org_id: auth.orgId,
        destroyed_dek_versions: destroyedVersions,
        shredded_by: auth.userId,
        shredded_at: shreddedAt,
        shred_receipt_sha256: shredReceiptSha256,
        reason,
      },
    });
  });
}
