import { PLANS, isId, normalizePlanTier, redactSecrets } from "@ai-company/domain";
import { RECOVERY } from "@ai-company/policy";
import type { Context, Hono } from "hono";
import { accessConfig, verifyAccessJwt } from "./access-jwt";
import { clearPlatformControlCache, digest, limitedBody } from "./platform-control";

type Vars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<Vars>;
type Actor = { email: string };
type IdemRow = { id: string; payload_hash: string };
type AnyRow = Record<string, string | number | null>;
type Flag = "signup" | "memory" | "dag";
const FLAGS: Flag[] = ["signup", "memory", "dag"];
const MAX_LIST = 250;
const DAY_HOURS = 24;
const ONLINE_WINDOW = RECOVERY.heartbeatProjectionMs * 3;
const LEASE_WINDOW = 15 * 60000;
const validKey = /^[A-Za-z0-9_-]{8,80}$/;
const resourceId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const json = (data: unknown, status = 200) =>
  Response.json(data, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
const denied = () => json({ error: "Access denied" }, 403);
const missing = () => json({ error: "Not found" }, 404);
const conflict = () => json({ error: "Conflicting request" }, 409);
const ORGS = " FROM organizations o LEFT JOIN platform_org_controls c ON c.org_id=o.id ";
const FIELDS = "o.id,o.name,COALESCE(c.locked,0) AS locked";
const FLAG_FIELDS =
  "COALESCE(c.signup,1) AS signup,COALESCE(c.memory,1) AS memory,COALESCE(c.dag,1) AS dag";
const ONLINE = "e.status='active' AND r.last_activity_at >= ?";
const readAudit = (db: D1Database, email: string, what: string, target = "platform") => {
  const id = crypto.randomUUID();
  return db
    .prepare(
      "INSERT INTO platform_audit(id,org_id,actor,action,target,reason,created_at,idem,payload_hash) VALUES(?,NULL,?,?,?,'',?,?,'')",
    )
    .bind(id, email, "view." + what, target, new Date().toISOString(), "read:" + id);
};
const PLATFORM_ADMIN_REQUEST_CACHE = new WeakMap<Request, Promise<Actor | null>>();

async function resolvePlatformAdmin(c: Ctx): Promise<Actor | null> {
  const env = c.env as Env & {
    ACCESS_TEAM_DOMAIN?: string;
    ACCESS_AUD?: string;
    ADMIN_ACCESS_AUD?: string;
  };
  const conf = accessConfig({
    ACCESS_TEAM_DOMAIN: env.ACCESS_TEAM_DOMAIN,
    ACCESS_AUD: env.ADMIN_ACCESS_AUD,
  });
  const token = c.req.header("cf-access-jwt-assertion");
  // A13: ACCESS_AUD (console Access app) is optional; prod has none. When both exist they must
  // differ so a console token can never open /admin.
  if (!conf || !token || (env.ACCESS_AUD && env.ADMIN_ACCESS_AUD === env.ACCESS_AUD)) return null;
  const actor = await verifyAccessJwt(token, conf);
  if (!actor) return null;
  const row = await env.DB.prepare(
    "SELECT 1 AS allowed FROM platform_admins WHERE email=? AND EXISTS(SELECT 1 FROM permissions WHERE code='platform.admin')",
  )
    .bind(actor.email)
    .first();
  return row ? { email: actor.email } : null;
}

/**
 * Verifies the platform admin Access JWT and allowlist membership, memoized strictly per `Request`
 * so middleware and downstream route handlers share one verification without cross-request sharing.
 */
async function identity(c: Ctx): Promise<Actor | null> {
  const raw = c.req.raw;
  if (!raw || typeof raw !== "object") {
    return resolvePlatformAdmin(c);
  }
  const cached = PLATFORM_ADMIN_REQUEST_CACHE.get(raw);
  if (cached) {
    return cached;
  }
  const pending = resolvePlatformAdmin(c);
  PLATFORM_ADMIN_REQUEST_CACHE.set(raw, pending);
  pending.then(
    () => {},
    () => {
      if (PLATFORM_ADMIN_REQUEST_CACHE.get(raw) === pending) {
        PLATFORM_ADMIN_REQUEST_CACHE.delete(raw);
      }
    },
  );
  return pending;
}

export const verifyPlatformAdmin = identity;

const DAY_MS = 86_400_000;
const WEBHOOK_LAG_MS = 48 * 3_600_000;
const GRACE_WINDOW_DAYS = 7;
const LEAD_HKDF_SALT = new TextEncoder().encode("kumiro:lead-email:hkdf:v2");
const LEAD_KEK_MASTER_V2 = "kek_master_v2";
const LEAD_KEK_WEBHOOK_V1 = "kek_webhook_v1";
const HEX_IV_24_RE = /^[0-9a-f]{24}$/;
const HEX_CIPHER_RE = /^[0-9a-f]{32,}$/;
const COMMERCIAL_STATUS_FILTERS = new Set(["all", "active", "trialing", "past_due", "free"]);
const LEAD_STATUSES = new Set(["new", "contacted", "qualified", "closed"]);
const OVERRIDE_TIERS = new Set(["free", "pro", "team"]);
const TRIAL_TIERS = new Set(["pro", "team"]);
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const REAL_DODO_SUB_ID_RE = /^sub_[A-Za-z0-9_-]{4,128}$/;

function isRealUpstreamDodoSubIdLocal(value: string | null | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (
    trimmed.startsWith("admin_trial:") ||
    trimmed.startsWith("admin_override:") ||
    trimmed.startsWith("legacy_v2:") ||
    trimmed.startsWith("sub_local_") ||
    trimmed.startsWith("sub_local:")
  ) {
    return false;
  }
  return REAL_DODO_SUB_ID_RE.test(trimmed);
}

const UNIFIED_SUB_COLS = `
  dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
  current_period_start, current_period_end, created_at, updated_at, seats, seat_quantity,
  product_id, dodo_customer_id, last_event_at, grace_until, cancel_at_period_end,
  status, plan_tier, billing_interval, trial_ends_at, trial_used_at, first_paid_at,
  dunning_attempt, next_retry_at, pending_plan_change_json, referred_by_code,
  dodo_cancel_pending, refund_status, dispute_status
`;

export interface AdminBillingSubscriptionRow {
  dodo_subscription_id: string;
  user_id: string;
  org_id: string | null;
  plan_code: string;
  provider_status: string;
  entitlement_status: "active" | "grace" | "revoked";
  current_period_start: string | null;
  current_period_end: string | null;
  created_at: string;
  updated_at: string;
  seats: number;
  seat_quantity: number;
  product_id: string | null;
  dodo_customer_id: string | null;
  last_event_at: string | null;
  grace_until: string | null;
  cancel_at_period_end: number;
  status: string;
  plan_tier: string | null;
  billing_interval: string;
  trial_ends_at: string | null;
  trial_used_at: string | null;
  first_paid_at: string | null;
  dunning_attempt: number;
  next_retry_at: string | null;
  pending_plan_change_json: string | null;
  referred_by_code: string | null;
  dodo_cancel_pending: number;
  refund_status: string;
  dispute_status: string;
}

export class LeadEncryptionKeyMissingError extends Error {
  constructor(
    message = "Encryption key (KMS_MASTER_KEK or WEBHOOK_ENCRYPTION_KEY, >= 16 chars) is required.",
  ) {
    super(message);
    this.name = "LeadEncryptionKeyMissingError";
  }
}

class LeadCryptoShreddedError extends Error {
  constructor(message = "Lead encryption key has been crypto-shredded.") {
    super(message);
    this.name = "LeadCryptoShreddedError";
  }
}

async function appendOrgImmutableAudit(
  env: Env,
  input: {
    orgId: string;
    actorId: string;
    category: "billing.event" | "data.export";
    action: string;
    targetType: string;
    targetId: string;
    metadata: Record<string, unknown>;
  },
): Promise<void> {
  const { appendImmutableAuditEvent, resolveAuditChainKey } = await import("./w1-audit-log");
  await appendImmutableAuditEvent(
    env.DB,
    {
      orgId: input.orgId,
      actorType: "system",
      actorId: input.actorId,
      category: input.category,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      metadata: input.metadata,
    },
    { auditChainKey: resolveAuditChainKey(env, false) },
  );
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const parsed = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(parsed)) return null;
    out[i] = parsed;
  }
  return out;
}

function readEncryptionKeyMaterial(env: Env): { kmsMaster: string; webhookKey: string } {
  const rec = (env ?? {}) as Env & { KMS_MASTER_KEK?: unknown; WEBHOOK_ENCRYPTION_KEY?: unknown };
  const kmsMaster = typeof rec.KMS_MASTER_KEK === "string" ? rec.KMS_MASTER_KEK.trim() : "";
  const webhookKey =
    typeof rec.WEBHOOK_ENCRYPTION_KEY === "string" ? rec.WEBHOOK_ENCRYPTION_KEY.trim() : "";
  return { kmsMaster, webhookKey };
}

async function derivePublicLeadAesKey(material: string, kekId: string): Promise<CryptoKey> {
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
      salt: LEAD_HKDF_SALT as BufferSource,
      info: new TextEncoder().encode(`kumiro:lead-email:kek:v2:${kekId}`) as BufferSource,
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Encrypts a lead contact email using per-org KMS `enc:v2:` when `orgId` is present, or a
 * domain-separated HKDF-SHA256 AES-256-GCM `enc:v2:public:` envelope for unauthenticated leads.
 * Always fails closed with `LeadEncryptionKeyMissingError` when no >=16-char key is configured.
 */
export async function encryptLeadEmail(
  env: Env,
  orgId: string | null,
  email: string,
): Promise<string> {
  const normalized = email.trim().toLowerCase();
  if (orgId && isId(orgId, "org")) {
    const { encryptOrgEnvelopeV2, KmsEnvelopeError } = await import("./v9-finops-kms-v2");
    try {
      return await encryptOrgEnvelopeV2(env, orgId, normalized);
    } catch (err) {
      if (err instanceof KmsEnvelopeError && err.code === "KMS_KEK_UNCONFIGURED") {
        throw new LeadEncryptionKeyMissingError(err.message);
      }
      throw err;
    }
  }
  const { kmsMaster, webhookKey } = readEncryptionKeyMaterial(env);
  let material: string;
  let kekId: string;
  if (kmsMaster.length > 0) {
    if (kmsMaster.length < 16) {
      throw new LeadEncryptionKeyMissingError("KMS_MASTER_KEK must be at least 16 characters.");
    }
    material = kmsMaster;
    kekId = LEAD_KEK_MASTER_V2;
  } else if (webhookKey.length >= 16) {
    material = webhookKey;
    kekId = LEAD_KEK_WEBHOOK_V1;
  } else {
    throw new LeadEncryptionKeyMissingError();
  }
  const key = await derivePublicLeadAesKey(material, kekId);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(`kumiro:lead:email:v2:${kekId}`);
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad as BufferSource },
    key,
    new TextEncoder().encode(normalized) as BufferSource,
  );
  return `enc:v2:public:${kekId}:${bytesToHex(iv)}:${bytesToHex(new Uint8Array(cipher))}`;
}

/** Decrypts a stored `contact_email_enc` envelope (`enc:v2:public:`, `enc:v2:<org>:`, or `enc:v1:`). */
export async function decryptLeadEmail(
  env: Env,
  orgId: string | null,
  stored: string,
): Promise<string> {
  if (stored.startsWith("enc:v2:public:")) {
    const parts = stored.split(":");
    if (parts.length !== 6) throw new Error("LEAD_CIPHERTEXT_INVALID");
    const [, , , kekId, ivHex, cipherHex] = parts;
    if (kekId !== LEAD_KEK_MASTER_V2 && kekId !== LEAD_KEK_WEBHOOK_V1) {
      throw new Error("LEAD_CIPHERTEXT_INVALID");
    }
    if (!ivHex || !HEX_IV_24_RE.test(ivHex) || !cipherHex || !HEX_CIPHER_RE.test(cipherHex)) {
      throw new Error("LEAD_CIPHERTEXT_INVALID");
    }
    const { kmsMaster, webhookKey } = readEncryptionKeyMaterial(env);
    const material = kekId === LEAD_KEK_MASTER_V2 ? kmsMaster : webhookKey;
    if (material.length < 16) {
      throw new LeadEncryptionKeyMissingError();
    }
    const iv = hexToBytes(ivHex);
    const cipher = hexToBytes(cipherHex);
    if (!iv || !cipher) throw new Error("LEAD_CIPHERTEXT_INVALID");
    const key = await derivePublicLeadAesKey(material, kekId);
    const aad = new TextEncoder().encode(`kumiro:lead:email:v2:${kekId}`);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad as BufferSource },
      key,
      cipher as BufferSource,
    );
    return new TextDecoder().decode(plain);
  }
  if (stored.startsWith("enc:v2:")) {
    if (!orgId || !isId(orgId, "org")) throw new Error("LEAD_CIPHERTEXT_ORG_MISSING");
    const { decryptOrgEnvelopeV2, KmsEnvelopeError } = await import("./v9-finops-kms-v2");
    try {
      return await decryptOrgEnvelopeV2(env, orgId, stored);
    } catch (err) {
      if (err instanceof KmsEnvelopeError && err.code === "KMS_KEK_UNCONFIGURED") {
        throw new LeadEncryptionKeyMissingError(err.message);
      }
      if (err instanceof KmsEnvelopeError && err.code === "KMS_ORG_CRYPTO_SHREDDED") {
        throw new LeadCryptoShreddedError(err.message);
      }
      throw err;
    }
  }
  if (stored.startsWith("enc:v1:")) {
    const { revealSigningSecret, WebhookKeyMissingError } = await import("./webhooks-route");
    try {
      return await revealSigningSecret(env, stored);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        throw new LeadEncryptionKeyMissingError();
      }
      throw err;
    }
  }
  throw new Error("LEAD_CIPHERTEXT_UNSUPPORTED");
}

/** Revokes active RoomDO and AgentDO WebSockets for a locked organization (bounded to 200 each). */
export async function revokeOrgActiveSockets(
  env: Partial<Pick<Env, "DB" | "ROOM" | "AGENT">>,
  orgId: string,
): Promise<{ rooms: number; employees: number }> {
  if (!env.DB) return { rooms: 0, employees: 0 };
  const [rooms, employees] = await Promise.all([
    env.DB.prepare("SELECT id FROM rooms WHERE org_id = ? AND status = 'active' LIMIT 200")
      .bind(orgId)
      .all<{ id: string }>()
      .catch(() => ({ results: [] as { id: string }[] })),
    env.DB.prepare("SELECT id FROM employees WHERE org_id = ? AND status = 'active' LIMIT 200")
      .bind(orgId)
      .all<{ id: string }>()
      .catch(() => ({ results: [] as { id: string }[] })),
  ]);
  const tasks: Array<Promise<unknown>> = [];
  if (env.ROOM && typeof env.ROOM.getByName === "function") {
    const roomNs = env.ROOM;
    for (const r of rooms.results) {
      tasks.push(
        Promise.resolve().then(() =>
          roomNs.getByName(`room:${orgId}:${r.id}`).revokeActorSockets({
            orgId,
            roomId: r.id,
            actorType: "all",
            reason: "PLATFORM_POLICY",
          }),
        ),
      );
    }
  }
  if (env.AGENT && typeof env.AGENT.getByName === "function") {
    const agentNs = env.AGENT;
    for (const e of employees.results) {
      tasks.push(
        Promise.resolve().then(() =>
          agentNs.getByName(`agent:${orgId}:${e.id}`).revokeAllSockets({
            orgId,
            employeeId: e.id,
            reason: "PLATFORM_POLICY",
          }),
        ),
      );
    }
  }
  await Promise.allSettled(tasks);
  return { rooms: rooms.results.length, employees: employees.results.length };
}

function deriveOrgSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function subTier(row: Pick<AdminBillingSubscriptionRow, "plan_tier" | "plan_code">): string {
  const raw = (row.plan_tier ?? "").trim().toLowerCase();
  if (
    raw === "free" ||
    raw === "pro" ||
    raw === "team" ||
    raw === "business" ||
    raw === "enterprise"
  ) {
    return raw;
  }
  return normalizePlanTier(row.plan_code);
}

function subTierRank(tier: string): number {
  if (tier === "enterprise") return 4;
  if (tier === "business") return 3;
  if (tier === "team") return 2;
  if (tier === "pro") return 1;
  return 0;
}

function subSeats(row: Pick<AdminBillingSubscriptionRow, "seats" | "seat_quantity">): number {
  const sq = Number(row.seat_quantity);
  const s = Number(row.seats);
  const validSq = Number.isInteger(sq) && sq >= 1 ? sq : 1;
  const validS = Number.isInteger(s) && s >= 1 ? s : 1;
  return validSq === 1 && validS > 1 ? validS : validSq;
}

function subInterval(
  row: Pick<AdminBillingSubscriptionRow, "billing_interval" | "plan_code">,
): "monthly" | "yearly" {
  if (row.plan_code.endsWith("_yearly")) return "yearly";
  if (row.plan_code.endsWith("_monthly")) return "monthly";
  return row.billing_interval === "yearly" ? "yearly" : "monthly";
}

export function normalizeAdminSubStatus(
  row: Pick<AdminBillingSubscriptionRow, "status" | "entitlement_status" | "provider_status">,
): "free" | "pending" | "trialing" | "active" | "past_due" | "canceled" | "refunded" | "disputed" {
  const status = (row.status ?? "").trim().toLowerCase();
  const provider = (row.provider_status ?? "").trim().toLowerCase();
  if (row.entitlement_status === "active") {
    if (status === "trialing" || provider === "trialing") return "trialing";
    if (status === "disputed") return "disputed";
    return "active";
  }
  if (row.entitlement_status === "grace") return "past_due";
  if (status === "pending") return "pending";
  if (status === "refunded" || provider === "refunded") return "refunded";
  if (status === "disputed") return "disputed";
  if (status === "free") return "free";
  return "canceled";
}

function isSubEntitledNow(row: AdminBillingSubscriptionRow, now = new Date()): boolean {
  const status = normalizeAdminSubStatus(row);
  if (subTier(row) === "free") return false;
  const nowMs = now.getTime();
  if (status === "trialing") {
    if (row.trial_ends_at) {
      const endMs = Date.parse(row.trial_ends_at);
      if (Number.isFinite(endMs) && endMs <= nowMs) return false;
    }
    return true;
  }
  if (status === "active" || (status === "disputed" && row.entitlement_status === "active")) {
    if (row.current_period_end) {
      const endMs = Date.parse(row.current_period_end);
      if (Number.isFinite(endMs)) {
        if (row.cancel_at_period_end === 1 && nowMs > endMs) return false;
        if (nowMs > endMs + WEBHOOK_LAG_MS) return false;
      }
    }
    return true;
  }
  if (status === "past_due") {
    if (row.grace_until) {
      const graceMs = Date.parse(row.grace_until);
      if (Number.isFinite(graceMs)) return graceMs > nowMs;
    }
    const anchor = row.current_period_end ?? row.trial_ends_at;
    if (anchor) {
      const anchorMs = Date.parse(anchor);
      if (Number.isFinite(anchorMs)) return nowMs <= anchorMs + GRACE_WINDOW_DAYS * DAY_MS;
    }
    return false;
  }
  return false;
}

/** Selects the authoritative row for an org from unified `billing_subscriptions`. */
export function selectPrimaryOrgSubscription(
  rows: readonly AdminBillingSubscriptionRow[],
  now = new Date(),
): AdminBillingSubscriptionRow | null {
  if (rows.length === 0) return null;
  let best: AdminBillingSubscriptionRow | null = null;
  let bestScore = -1;
  for (const row of rows) {
    if (!isSubEntitledNow(row, now)) continue;
    const status = normalizeAdminSubStatus(row);
    const tier = subTier(row);
    const statusWeight = status === "active" || status === "trialing" ? 100 : 50;
    const score = statusWeight + subTierRank(tier) * 10 + (subSeats(row) > 1 ? 1 : 0);
    if (!best || score > bestScore) {
      best = row;
      bestScore = score;
    }
  }
  if (best) return best;
  const pending = rows.find((r) => normalizeAdminSubStatus(r) === "pending");
  return pending ?? rows[0] ?? null;
}

/** Serializes a unified `billing_subscriptions` row for Admin Commercial Ops responses. */
export function serializeAdminSubscription(
  row: AdminBillingSubscriptionRow,
  cancelPendingOverride?: boolean,
) {
  const tier = subTier(row);
  const seats = subSeats(row);
  const status = normalizeAdminSubStatus(row);
  return {
    org_id: row.org_id,
    dodo_subscription_id: row.dodo_subscription_id,
    dodo_customer_id: row.dodo_customer_id,
    plan_code: tier,
    billing_plan_code: row.plan_code,
    plan_tier: tier,
    billing_interval: subInterval(row),
    seats,
    seat_quantity: seats,
    status,
    provider_status: row.provider_status,
    entitlement_status: row.entitlement_status,
    current_period_start: row.current_period_start,
    current_period_end: row.current_period_end,
    trial_ends_at: row.trial_ends_at,
    trial_used_at: row.trial_used_at,
    first_paid_at: row.first_paid_at,
    grace_until: row.grace_until,
    dunning_attempt: Number(row.dunning_attempt ?? 0),
    next_retry_at: row.next_retry_at,
    cancel_at_period_end: row.cancel_at_period_end === 1 ? 1 : 0,
    dodo_cancel_pending:
      cancelPendingOverride !== undefined
        ? cancelPendingOverride
          ? 1
          : 0
        : row.dodo_cancel_pending === 1
          ? 1
          : 0,
    refund_status: row.refund_status || "none",
    dispute_status: row.dispute_status || "none",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Loads the primary unified `billing_subscriptions` row (plus any cancel-pending flag) for one org. */
export async function loadPrimaryOrgSubscription(
  db: D1Database,
  orgId: string,
  now = new Date(),
): Promise<ReturnType<typeof serializeAdminSubscription> | null> {
  const res = await db
    .prepare(
      `SELECT ${UNIFIED_SUB_COLS} FROM billing_subscriptions WHERE org_id = ? ORDER BY updated_at DESC LIMIT 20`,
    )
    .bind(orgId)
    .all<AdminBillingSubscriptionRow>();
  const rows = res.results ?? [];
  const primary = selectPrimaryOrgSubscription(rows, now);
  if (!primary) return null;
  const hasCancelPending = rows.some((r) => r.dodo_cancel_pending === 1);
  return serializeAdminSubscription(primary, hasCancelPending);
}

function commercialStatusBucket(
  row: AdminBillingSubscriptionRow | null,
  now = new Date(),
): "active" | "trialing" | "past_due" | "free" {
  if (!row) return "free";
  const status = normalizeAdminSubStatus(row);
  if (status === "active") return isSubEntitledNow(row, now) ? "active" : "free";
  if (status === "trialing") return isSubEntitledNow(row, now) ? "trialing" : "free";
  if (status === "past_due") return "past_due";
  return "free";
}

function hasControlChars(value: string): boolean {
  for (const ch of value) {
    if (ch.charCodeAt(0) < 32) return true;
  }
  return false;
}

async function parseJsonBodyBounded(
  c: Ctx,
  maxBytes: number,
  options?: { allowEmpty?: boolean },
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; response: Response }> {
  const ct = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (ct && ct !== "application/json") {
    return { ok: false, response: json({ error: "JSON required" }, 415) };
  }
  const raw = await limitedBody(c.req.raw, maxBytes);
  if (raw === null) {
    return { ok: false, response: json({ error: "Request too large" }, 413) };
  }
  if (!raw.trim()) {
    if (options?.allowEmpty) return { ok: true, data: {} };
    return { ok: false, response: json({ error: "Invalid JSON" }, 400) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, response: json({ error: "Invalid JSON" }, 400) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: json({ error: "Invalid request" }, 400) };
  }
  return { ok: true, data: parsed as Record<string, unknown> };
}

async function checkOptionalIdempotency(
  db: D1Database,
  actorEmail: string,
  rawKey: string | undefined,
  payloadHash: string,
): Promise<
  | { ok: true; key: string | null; replay: boolean; auditId?: string }
  | { ok: false; response: Response }
> {
  const trimmed = rawKey?.trim() ?? "";
  if (!trimmed) return { ok: true, key: null, replay: false };
  if (!validKey.test(trimmed)) {
    return { ok: false, response: json({ error: "Valid idempotency key required" }, 400) };
  }
  const prior = await db
    .prepare("SELECT id, payload_hash FROM platform_audit WHERE actor = ? AND idem = ?")
    .bind(actorEmail, trimmed)
    .first<IdemRow>();
  if (!prior) return { ok: true, key: trimmed, replay: false };
  if (prior.payload_hash !== payloadHash) {
    return { ok: false, response: conflict() };
  }
  return { ok: true, key: trimmed, replay: true, auditId: prior.id };
}

function registerCommercialOpsRoutes(app: Hono<Vars>) {
  app.get("/admin/commercial/orgs", async (c) => {
    try {
      const actor = await identity(c);
      if (!actor) return denied();
      const params = new URL(c.req.url).searchParams;
      const qRaw = (params.get("q") ?? "").trim();
      if (qRaw.length > 200) return json({ error: "Search query too long" }, 400);
      const statusRaw = (params.get("status") ?? "all").trim().toLowerCase() || "all";
      if (!COMMERCIAL_STATUS_FILTERS.has(statusRaw)) {
        return json({ error: "Invalid status filter" }, 400);
      }
      const offsetRaw = params.get("offset") ?? "0";
      if (!/^\d{1,7}$/.test(offsetRaw)) return json({ error: "Invalid page offset" }, 400);
      const limitRaw = params.get("limit") ?? "50";
      if (!/^\d{1,3}$/.test(limitRaw)) return json({ error: "Invalid page limit" }, 400);
      const offset = Number(offsetRaw);
      const limit = Math.min(Math.max(Number(limitRaw), 1), MAX_LIST);

      const db = c.env.DB;
      const qLower = qRaw.toLowerCase();
      const qSlug = deriveOrgSlug(qRaw);
      const likeArg = `%${escapeLike(qLower)}%`;
      const slugLikeArg = qSlug ? `%${escapeLike(qSlug).replaceAll("-", "%")}%` : likeArg;

      const where: string[] = [];
      const args: string[] = [];
      if (qRaw) {
        where.push(`(
          LOWER(o.id) LIKE ? ESCAPE '\\'
          OR LOWER(o.name) LIKE ? ESCAPE '\\'
          OR LOWER(o.name) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(u.display_name, '')) LIKE ? ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM email_verified_identities e WHERE e.user_id = o.created_by_user_id AND e.email IS NOT NULL AND LOWER(e.email) LIKE ? ESCAPE '\\')
          OR EXISTS (SELECT 1 FROM oauth_identities oi WHERE oi.user_id = o.created_by_user_id AND oi.email IS NOT NULL AND LOWER(oi.email) LIKE ? ESCAPE '\\')
          OR EXISTS (SELECT 1 FROM human_identities hi WHERE hi.user_id = o.created_by_user_id AND hi.status = 'active' AND hi.email IS NOT NULL AND LOWER(hi.email) LIKE ? ESCAPE '\\')
        )`);
        args.push(likeArg, likeArg, slugLikeArg, likeArg, likeArg, likeArg, likeArg);
      }
      if (statusRaw === "active") {
        where.push(
          `EXISTS (SELECT 1 FROM billing_subscriptions bs WHERE bs.org_id = o.id AND bs.entitlement_status = 'active' AND lower(bs.status) != 'trialing' AND lower(bs.provider_status) != 'trialing')`,
        );
      } else if (statusRaw === "trialing") {
        where.push(
          `EXISTS (SELECT 1 FROM billing_subscriptions bs WHERE bs.org_id = o.id AND bs.entitlement_status = 'active' AND (lower(bs.status) = 'trialing' OR lower(bs.provider_status) = 'trialing'))`,
        );
      } else if (statusRaw === "past_due") {
        where.push(
          `EXISTS (SELECT 1 FROM billing_subscriptions bs WHERE bs.org_id = o.id AND (bs.entitlement_status = 'grace' OR lower(bs.status) IN ('past_due', 'dunning')))`,
        );
      }

      type OrgSearchRow = {
        id: string;
        name: string;
        org_status: string;
        created_by_user_id: string;
        created_at: string;
        locked: number;
        abuse_locked: number;
        owner_name: string | null;
        owner_email: string | null;
        email_matched: number;
      };

      const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      const selectArgs: string[] = qRaw ? [likeArg, likeArg, likeArg] : [];
      const emailMatchedSql = qRaw
        ? `CASE WHEN (
            EXISTS (SELECT 1 FROM email_verified_identities e WHERE e.user_id = o.created_by_user_id AND e.email IS NOT NULL AND LOWER(e.email) LIKE ? ESCAPE '\\')
            OR EXISTS (SELECT 1 FROM oauth_identities oi WHERE oi.user_id = o.created_by_user_id AND oi.email IS NOT NULL AND LOWER(oi.email) LIKE ? ESCAPE '\\')
            OR EXISTS (SELECT 1 FROM human_identities hi WHERE hi.user_id = o.created_by_user_id AND hi.status = 'active' AND hi.email IS NOT NULL AND LOWER(hi.email) LIKE ? ESCAPE '\\')
          ) THEN 1 ELSE 0 END`
        : "0";
      const scanCap = Math.min(offset + limit + 250, 1000);
      const [orgRes] = await db.batch<OrgSearchRow>([
        db
          .prepare(
            `SELECT o.id, o.name, o.status AS org_status, o.created_by_user_id, o.created_at,
                    COALESCE(c.locked, 0) AS locked,
                    COALESCE(al.locked, 0) AS abuse_locked,
                    u.display_name AS owner_name,
                    COALESCE(
                      (SELECT e.email FROM email_verified_identities e WHERE e.user_id = o.created_by_user_id AND e.email IS NOT NULL ORDER BY e.verified_at DESC LIMIT 1),
                      (SELECT oi.email FROM oauth_identities oi WHERE oi.user_id = o.created_by_user_id AND oi.email IS NOT NULL ORDER BY oi.last_login_at DESC LIMIT 1),
                      (SELECT hi.email FROM human_identities hi WHERE hi.user_id = o.created_by_user_id AND hi.status = 'active' AND hi.email IS NOT NULL ORDER BY hi.created_at DESC LIMIT 1)
                    ) AS owner_email,
                    ${emailMatchedSql} AS email_matched
             FROM organizations o
             LEFT JOIN human_users u ON u.id = o.created_by_user_id
             LEFT JOIN platform_org_controls c ON c.org_id = o.id
             LEFT JOIN w7_org_abuse_locks al ON al.org_id = o.id
             ${whereSql}
             ORDER BY o.created_at DESC, o.id ASC
             LIMIT ?`,
          )
          .bind(...selectArgs, ...args, scanCap),
        readAudit(db, actor.email, "commercial.orgs", qRaw || statusRaw),
      ]);

      const candidates = (orgRes?.results ?? []).filter((row) => {
        if (!qRaw) return true;
        const slug = deriveOrgSlug(row.name);
        return (
          row.email_matched === 1 ||
          row.id.toLowerCase().includes(qLower) ||
          row.name.toLowerCase().includes(qLower) ||
          slug.includes(qLower) ||
          (qSlug.length > 0 && slug.includes(qSlug)) ||
          (row.owner_name ?? "").toLowerCase().includes(qLower) ||
          (row.owner_email ?? "").toLowerCase().includes(qLower)
        );
      });

      const subsByOrg = new Map<string, AdminBillingSubscriptionRow[]>();
      const CHUNK = 80;
      for (let i = 0; i < candidates.length; i += CHUNK) {
        const ids = candidates.slice(i, i + CHUNK).map((r) => r.id);
        const placeholders = ids.map(() => "?").join(",");
        const subRows = await db
          .prepare(
            `SELECT ${UNIFIED_SUB_COLS} FROM billing_subscriptions WHERE org_id IN (${placeholders}) ORDER BY updated_at DESC`,
          )
          .bind(...ids)
          .all<AdminBillingSubscriptionRow>();
        for (const sub of subRows.results ?? []) {
          if (!sub.org_id) continue;
          const list = subsByOrg.get(sub.org_id);
          if (list) list.push(sub);
          else subsByOrg.set(sub.org_id, [sub]);
        }
      }

      const now = new Date();
      const matched = candidates
        .map((row) => {
          const rows = subsByOrg.get(row.id) ?? [];
          const primary = selectPrimaryOrgSubscription(rows, now);
          const cancelPending = rows.some((r) => r.dodo_cancel_pending === 1);
          const bucket = commercialStatusBucket(primary, now);
          const serialized = primary ? serializeAdminSubscription(primary, cancelPending) : null;
          return {
            id: row.id,
            org_id: row.id,
            name: row.name,
            slug: deriveOrgSlug(row.name),
            org_status: row.org_status,
            owner_name: row.owner_name,
            owner_email: row.owner_email,
            locked: row.locked === 1 || row.abuse_locked === 1,
            plan_tier: serialized?.plan_tier ?? "free",
            plan_code: serialized?.plan_code ?? "free",
            status: serialized?.status ?? "free",
            entitlement_status: serialized?.entitlement_status ?? "revoked",
            seats: serialized?.seats ?? 1,
            seat_quantity: serialized?.seat_quantity ?? 1,
            trial_ends_at: serialized?.trial_ends_at ?? null,
            current_period_end: serialized?.current_period_end ?? null,
            dodo_subscription_id: serialized?.dodo_subscription_id ?? null,
            dodo_cancel_pending: cancelPending ? 1 : 0,
            created_at: row.created_at,
            _bucket: bucket,
          };
        })
        .filter((item) => statusRaw === "all" || item._bucket === statusRaw);

      const page = matched.slice(offset, offset + limit).map((entry) => {
        const { _bucket, ...rest } = entry;
        void _bucket;
        return rest;
      });
      return json({
        items: page,
        total: matched.length,
        next_offset: offset + limit < matched.length ? offset + limit : null,
      });
    } catch {
      return json({ error: "Operations unavailable" }, 503);
    }
  });

  app.get("/admin/commercial/orgs/:orgId", async (c) => {
    try {
      const actor = await identity(c);
      if (!actor) return denied();
      const orgId = c.req.param("orgId");
      if (!isId(orgId, "org")) return missing();
      const db = c.env.DB;
      const org = await db
        .prepare(
          `SELECT o.id, o.name, o.status, o.created_by_user_id, o.created_at, o.updated_at,
                  COALESCE(
                    (SELECT e.email FROM email_verified_identities e WHERE e.user_id = o.created_by_user_id AND e.email IS NOT NULL ORDER BY e.verified_at DESC LIMIT 1),
                    (SELECT oi.email FROM oauth_identities oi WHERE oi.user_id = o.created_by_user_id AND oi.email IS NOT NULL ORDER BY oi.last_login_at DESC LIMIT 1),
                    (SELECT hi.email FROM human_identities hi WHERE hi.user_id = o.created_by_user_id AND hi.status = 'active' AND hi.email IS NOT NULL ORDER BY hi.created_at DESC LIMIT 1)
                  ) AS owner_email
           FROM organizations o WHERE o.id = ? LIMIT 1`,
        )
        .bind(orgId)
        .first();
      if (!org) return missing();
      const [subscription, invoices, refundNotes, abuseLock, platformControls] = await Promise.all([
        loadPrimaryOrgSubscription(db, orgId),
        db
          .prepare(
            "SELECT * FROM w7_billing_invoices WHERE org_id = ? ORDER BY created_at DESC LIMIT 20",
          )
          .bind(orgId)
          .all(),
        db
          .prepare(
            "SELECT * FROM w7_admin_manual_refund_notes WHERE org_id = ? ORDER BY created_at DESC LIMIT 20",
          )
          .bind(orgId)
          .all(),
        db.prepare("SELECT * FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1").bind(orgId).first(),
        db
          .prepare("SELECT * FROM platform_org_controls WHERE org_id = ? LIMIT 1")
          .bind(orgId)
          .first(),
        readAudit(db, actor.email, "commercial.org", orgId).run(),
      ]);
      return json({
        org,
        subscription: subscription ?? null,
        invoices: invoices.results ?? [],
        refund_notes: refundNotes.results ?? [],
        abuse_lock: abuseLock ?? null,
        platform_controls: platformControls ?? null,
      });
    } catch {
      return json({ error: "Operations unavailable" }, 503);
    }
  });

  app.post("/admin/orgs/:orgId/grant-trial", async (c) => {
    try {
      const actor = await identity(c);
      if (!actor) return denied();
      const orgId = c.req.param("orgId");
      if (!isId(orgId, "org")) return missing();
      const parsed = await parseJsonBodyBounded(c, 4096);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;
      const days = typeof body.days === "number" ? body.days : Number.NaN;
      if (!Number.isInteger(days) || days < 1 || days > 90) {
        return json({ error: "days must be an integer between 1 and 90" }, 400);
      }
      const planTierRaw =
        body.plan_tier === undefined
          ? "pro"
          : typeof body.plan_tier === "string"
            ? body.plan_tier.trim().toLowerCase()
            : "";
      if (!TRIAL_TIERS.has(planTierRaw)) {
        return json({ error: "plan_tier must be pro or team" }, 400);
      }
      const planTier = planTierRaw as "pro" | "team";
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (
        reason.length < 5 ||
        reason.length > 500 ||
        hasControlChars(reason) ||
        redactSecrets(reason) !== reason
      ) {
        return json({ error: "reason must be 5-500 clean characters" }, 400);
      }

      const db = c.env.DB;
      const hash = await digest(
        JSON.stringify(["admin.trial_granted", orgId, days, planTier, reason]),
      );
      const idem = await checkOptionalIdempotency(
        db,
        actor.email,
        c.req.header("x-idempotency-key"),
        hash,
      );
      if (!idem.ok) return idem.response;
      if (idem.replay) {
        const current = await loadPrimaryOrgSubscription(db, orgId);
        return json({ ok: true, org_id: orgId, subscription: current, audit_id: idem.auditId });
      }

      const org = await db
        .prepare("SELECT id, created_by_user_id FROM organizations WHERE id = ? LIMIT 1")
        .bind(orgId)
        .first<{ id: string; created_by_user_id: string }>();
      if (!org) return missing();

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const trialEndsAt = new Date(nowMs + days * DAY_MS).toISOString();
      const planCode = planTier === "team" ? "team_monthly" : "pro_monthly";
      const seats = planTier === "team" ? 2 : 1;
      const dodoSubId = `admin_trial:${orgId}`;
      const overrideSubId = `admin_override:${orgId}`;
      const receipt = crypto.randomUUID();
      const idemKey = idem.key ?? `grant-trial:${receipt}`;
      const wrote = "EXISTS(SELECT 1 FROM platform_audit WHERE id = ?)";

      await db.batch([
        db
          .prepare(
            `INSERT INTO platform_audit(id, org_id, actor, action, target, reason, created_at, idem, payload_hash)
             SELECT ?, ?, ?, 'admin.trial_granted', ?, ?, ?, ?, ?
             WHERE EXISTS(SELECT 1 FROM platform_admins WHERE email = ?)
               AND EXISTS(SELECT 1 FROM organizations WHERE id = ?)
             ON CONFLICT(actor, idem) DO NOTHING`,
          )
          .bind(
            receipt,
            orgId,
            actor.email,
            orgId,
            reason,
            nowIso,
            idemKey,
            hash,
            actor.email,
            orgId,
          ),
        db
          .prepare(
            `UPDATE billing_subscriptions
             SET entitlement_status = 'revoked', status = 'canceled', provider_status = 'superseded', updated_at = ?
             WHERE org_id = ? AND dodo_subscription_id = ? AND ${wrote}`,
          )
          .bind(nowIso, orgId, overrideSubId, receipt),
        db
          .prepare(
            `INSERT INTO billing_subscriptions (
               dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
               current_period_start, current_period_end, created_at, updated_at, seats, seat_quantity,
               last_event_at, grace_until, cancel_at_period_end, status, plan_tier, billing_interval,
               trial_ends_at, trial_used_at, dunning_attempt, next_retry_at, dodo_cancel_pending,
               refund_status, dispute_status
             )
             SELECT ?, ?, ?, ?, 'trialing', 'active',
                    ?, ?, ?, ?, ?, ?,
                    ?, NULL, 0, 'trialing', ?, 'monthly',
                    ?, ?, 0, NULL, 0,
                    'none', 'none'
             WHERE ${wrote}
             ON CONFLICT(dodo_subscription_id) DO UPDATE SET
               user_id = excluded.user_id,
               org_id = excluded.org_id,
               plan_code = excluded.plan_code,
               provider_status = 'trialing',
               entitlement_status = 'active',
               current_period_start = excluded.current_period_start,
               current_period_end = excluded.current_period_end,
               updated_at = excluded.updated_at,
               seats = excluded.seats,
               seat_quantity = excluded.seat_quantity,
               last_event_at = excluded.last_event_at,
               grace_until = NULL,
               cancel_at_period_end = 0,
               status = 'trialing',
               plan_tier = excluded.plan_tier,
               billing_interval = 'monthly',
               trial_ends_at = excluded.trial_ends_at,
               trial_used_at = COALESCE(billing_subscriptions.trial_used_at, excluded.trial_used_at),
               dunning_attempt = 0,
               next_retry_at = NULL,
               refund_status = 'none',
               dispute_status = 'none'`,
          )
          .bind(
            dodoSubId,
            org.created_by_user_id,
            orgId,
            planCode,
            nowIso,
            trialEndsAt,
            nowIso,
            nowIso,
            seats,
            seats,
            nowIso,
            planTier,
            trialEndsAt,
            nowIso,
            receipt,
          ),
      ]);

      const verified = await db
        .prepare("SELECT id, payload_hash FROM platform_audit WHERE actor = ? AND idem = ?")
        .bind(actor.email, idemKey)
        .first<IdemRow>();
      if (!verified || verified.payload_hash !== hash) return conflict();

      await appendOrgImmutableAudit(c.env, {
        orgId,
        actorId: actor.email,
        category: "billing.event",
        action: "admin.trial_granted",
        targetType: "organization",
        targetId: orgId,
        metadata: {
          days,
          plan_tier: planTier,
          plan_code: planCode,
          seats,
          trial_ends_at: trialEndsAt,
          reason,
          dodo_subscription_id: dodoSubId,
          audit_id: verified.id,
        },
      });

      const subscription = await loadPrimaryOrgSubscription(db, orgId);
      return json({ ok: true, org_id: orgId, subscription, audit_id: verified.id });
    } catch {
      return json({ error: "Operations unavailable" }, 503);
    }
  });

  app.post("/admin/orgs/:orgId/override-plan", async (c) => {
    try {
      const actor = await identity(c);
      if (!actor) return denied();
      const orgId = c.req.param("orgId");
      if (!isId(orgId, "org")) return missing();
      const parsed = await parseJsonBodyBounded(c, 4096);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;
      const planTierRaw =
        typeof body.plan_tier === "string" ? body.plan_tier.trim().toLowerCase() : "";
      if (!OVERRIDE_TIERS.has(planTierRaw)) {
        return json({ error: "plan_tier must be free, pro, or team" }, 400);
      }
      const planTier = planTierRaw as "free" | "pro" | "team";
      const planDef = PLANS[planTier];
      let seats = planDef.minSeats;
      if (body.seats !== undefined) {
        if (
          typeof body.seats !== "number" ||
          !Number.isInteger(body.seats) ||
          body.seats < planDef.minSeats ||
          body.seats > planDef.maxSeats
        ) {
          return json(
            {
              error: {
                code: "INVALID_INPUT",
                message: `seats for ${planTier} must be an integer between ${planDef.minSeats} and ${planDef.maxSeats}`,
              },
            },
            400,
          );
        }
        seats = body.seats;
      }
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (
        reason.length < 5 ||
        reason.length > 500 ||
        hasControlChars(reason) ||
        redactSecrets(reason) !== reason
      ) {
        return json({ error: "reason must be 5-500 clean characters" }, 400);
      }
      let expiresAt: string | null = null;
      if (body.expires_at !== undefined && body.expires_at !== null && body.expires_at !== "") {
        if (typeof body.expires_at !== "string") {
          return json(
            {
              error: {
                code: "INVALID_INPUT",
                message: "expires_at must be an ISO timestamp string",
              },
            },
            400,
          );
        }
        const trimmedExp = body.expires_at.trim();
        const ms = Date.parse(trimmedExp);
        if (!ISO_TIMESTAMP_RE.test(trimmedExp) || !Number.isFinite(ms) || ms <= Date.now()) {
          return json(
            {
              error: {
                code: "INVALID_INPUT",
                message:
                  !ISO_TIMESTAMP_RE.test(trimmedExp) || !Number.isFinite(ms)
                    ? "expires_at must be a valid ISO timestamp"
                    : "expires_at must be strictly in the future",
              },
            },
            400,
          );
        }
        expiresAt = new Date(ms).toISOString();
      }

      const db = c.env.DB;
      const hash = await digest(
        JSON.stringify(["admin.plan_overridden", orgId, planTier, seats, expiresAt, reason]),
      );
      const idem = await checkOptionalIdempotency(
        db,
        actor.email,
        c.req.header("x-idempotency-key"),
        hash,
      );
      if (!idem.ok) return idem.response;
      if (idem.replay) {
        const current = await loadPrimaryOrgSubscription(db, orgId);
        return json({
          ok: true,
          org_id: orgId,
          subscription: current,
          queued_cancellations: 0,
          audit_id: idem.auditId,
        });
      }

      const org = await db
        .prepare("SELECT id, created_by_user_id FROM organizations WHERE id = ? LIMIT 1")
        .bind(orgId)
        .first<{ id: string; created_by_user_id: string }>();
      if (!org) return missing();

      const nowIso = new Date().toISOString();
      const dodoSubId = `admin_override:${orgId}`;
      const planCode =
        planTier === "free" ? "free" : planTier === "team" ? "team_monthly" : "pro_monthly";
      const status = planTier === "free" ? "free" : "active";
      const providerStatus = planTier === "free" ? "free" : "admin_override";
      const entitlementStatus = planTier === "free" ? "revoked" : "active";
      const cancelAtPeriodEnd = expiresAt ? 1 : 0;
      const receipt = crypto.randomUUID();
      const idemKey = idem.key ?? `override-plan:${receipt}`;
      const wrote = "EXISTS(SELECT 1 FROM platform_audit WHERE id = ?)";

      const [, , , supersededRes] = await db.batch<{ dodo_subscription_id: string }>([
        db
          .prepare(
            `INSERT INTO platform_audit(id, org_id, actor, action, target, reason, created_at, idem, payload_hash)
             SELECT ?, ?, ?, 'admin.plan_overridden', ?, ?, ?, ?, ?
             WHERE EXISTS(SELECT 1 FROM platform_admins WHERE email = ?)
               AND EXISTS(SELECT 1 FROM organizations WHERE id = ?)
             ON CONFLICT(actor, idem) DO NOTHING`,
          )
          .bind(
            receipt,
            orgId,
            actor.email,
            orgId,
            reason,
            nowIso,
            idemKey,
            hash,
            actor.email,
            orgId,
          ),
        db
          .prepare(
            `UPDATE billing_subscriptions
             SET entitlement_status = 'revoked',
                 status = 'canceled',
                 provider_status = 'superseded',
                 cancel_at_period_end = 0,
                 dodo_cancel_pending = CASE
                   WHEN substr(dodo_subscription_id, 1, 4) = 'sub_'
                     AND substr(dodo_subscription_id, 1, 10) != 'sub_local_'
                     AND substr(dodo_subscription_id, 1, 10) != 'sub_local:'
                   THEN 1
                   ELSE 0
                 END,
                 updated_at = ?
             WHERE org_id = ? AND dodo_subscription_id != ?
               AND (entitlement_status IN ('active', 'grace') OR status IN ('trialing', 'active', 'past_due', 'dunning'))
               AND ${wrote}`,
          )
          .bind(nowIso, orgId, dodoSubId, receipt),
        db
          .prepare(
            `INSERT INTO billing_subscriptions (
               dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
               current_period_start, current_period_end, created_at, updated_at, seats, seat_quantity,
               last_event_at, grace_until, cancel_at_period_end, status, plan_tier, billing_interval,
               trial_ends_at, dunning_attempt, next_retry_at, dodo_cancel_pending,
               refund_status, dispute_status
             )
             SELECT ?, ?, ?, ?, ?, ?,
                    ?, ?, ?, ?, ?, ?,
                    ?, NULL, ?, ?, ?, 'monthly',
                    NULL, 0, NULL, 0,
                    'none', 'none'
             WHERE ${wrote}
             ON CONFLICT(dodo_subscription_id) DO UPDATE SET
               user_id = excluded.user_id,
               org_id = excluded.org_id,
               plan_code = excluded.plan_code,
               provider_status = excluded.provider_status,
               entitlement_status = excluded.entitlement_status,
               current_period_start = excluded.current_period_start,
               current_period_end = excluded.current_period_end,
               updated_at = excluded.updated_at,
               seats = excluded.seats,
               seat_quantity = excluded.seat_quantity,
               last_event_at = excluded.last_event_at,
               grace_until = NULL,
               cancel_at_period_end = excluded.cancel_at_period_end,
               status = excluded.status,
               plan_tier = excluded.plan_tier,
               billing_interval = 'monthly',
               trial_ends_at = NULL,
               dunning_attempt = 0,
               next_retry_at = NULL,
               refund_status = 'none',
               dispute_status = 'none'`,
          )
          .bind(
            dodoSubId,
            org.created_by_user_id,
            orgId,
            planCode,
            providerStatus,
            entitlementStatus,
            nowIso,
            expiresAt,
            nowIso,
            nowIso,
            seats,
            seats,
            nowIso,
            cancelAtPeriodEnd,
            status,
            planTier,
            receipt,
          ),
        db
          .prepare(
            `SELECT dodo_subscription_id
             FROM billing_subscriptions
             WHERE org_id = ? AND dodo_subscription_id != ?
               AND provider_status = 'superseded'
               AND dodo_cancel_pending = 1
               AND updated_at = ?`,
          )
          .bind(orgId, dodoSubId, nowIso),
      ]);

      const verified = await db
        .prepare("SELECT id, payload_hash FROM platform_audit WHERE actor = ? AND idem = ?")
        .bind(actor.email, idemKey)
        .first<IdemRow>();
      if (!verified || verified.payload_hash !== hash) return conflict();

      const realUpstreamToCancel =
        verified.id === receipt
          ? (supersededRes?.results ?? [])
              .map((r) => r.dodo_subscription_id)
              .filter((id) => isRealUpstreamDodoSubIdLocal(id))
          : [];
      let queuedCancellations = 0;
      const queue = (c.env as Partial<Pick<Env, "DOMAIN_EVENTS">>).DOMAIN_EVENTS;
      if (realUpstreamToCancel.length > 0 && queue && typeof queue.send === "function") {
        for (const subId of realUpstreamToCancel) {
          try {
            await queue.send({
              kind: "v12_dodo_cancel_retry",
              org_id: orgId,
              dodo_subscription_id: subId,
            });
            queuedCancellations += 1;
          } catch {
            // dodo_cancel_pending = 1 remains persisted for cron sweepDodoCancelPending retry.
          }
        }
      }

      if (verified.id === receipt) {
        await appendOrgImmutableAudit(c.env, {
          orgId,
          actorId: actor.email,
          category: "billing.event",
          action: "admin.plan_overridden",
          targetType: "organization",
          targetId: orgId,
          metadata: {
            plan_tier: planTier,
            plan_code: planCode,
            seats,
            expires_at: expiresAt,
            reason,
            dodo_subscription_id: dodoSubId,
            superseded_subscription_ids: realUpstreamToCancel,
            queued_cancellations: queuedCancellations,
            audit_id: verified.id,
          },
        });
      }

      const subscription = await loadPrimaryOrgSubscription(db, orgId);
      return json({
        ok: true,
        org_id: orgId,
        subscription,
        queued_cancellations: queuedCancellations,
        audit_id: verified.id,
      });
    } catch {
      return json({ error: "Operations unavailable" }, 503);
    }
  });

  app.post("/admin/orgs/:orgId/retry-dodo-cancel", async (c) => {
    try {
      const actor = await identity(c);
      if (!actor) return denied();
      const orgId = c.req.param("orgId");
      if (!isId(orgId, "org")) return missing();
      const parsed = await parseJsonBodyBounded(c, 1024, { allowEmpty: true });
      if (!parsed.ok) return parsed.response;
      const reasonRaw = typeof parsed.data.reason === "string" ? parsed.data.reason.trim() : "";
      if (
        reasonRaw.length > 500 ||
        hasControlChars(reasonRaw) ||
        redactSecrets(reasonRaw) !== reasonRaw
      ) {
        return json({ error: "Invalid reason" }, 400);
      }
      const reason = reasonRaw || "Manual Dodo cancel retry";

      const db = c.env.DB;
      const org = await db
        .prepare("SELECT id FROM organizations WHERE id = ? LIMIT 1")
        .bind(orgId)
        .first<{ id: string }>();
      if (!org) return missing();

      const pendingRes = await db
        .prepare(
          `SELECT dodo_subscription_id
           FROM billing_subscriptions
           WHERE org_id = ? AND dodo_cancel_pending = 1
           ORDER BY updated_at DESC
           LIMIT 20`,
        )
        .bind(orgId)
        .all<{ dodo_subscription_id: string }>();
      const pending = pendingRes.results ?? [];
      if (pending.length === 0) {
        return json({ error: "No pending Dodo cancellation for this organization" }, 404);
      }

      const queue = (c.env as Partial<Pick<Env, "DOMAIN_EVENTS">>).DOMAIN_EVENTS;
      if (!queue || typeof queue.send !== "function") {
        return json({ error: "Domain events queue unavailable" }, 503);
      }

      const subIds = pending.map((r) => r.dodo_subscription_id);
      const hash = await digest(
        JSON.stringify(["admin.dodo_cancel_retry_requested", orgId, subIds, reason]),
      );
      const idem = await checkOptionalIdempotency(
        db,
        actor.email,
        c.req.header("x-idempotency-key"),
        hash,
      );
      if (!idem.ok) return idem.response;
      if (idem.replay) {
        return json({
          ok: true,
          queued: true,
          org_id: orgId,
          dodo_subscription_id: subIds[0],
          dodo_subscription_ids: subIds,
          retried_count: subIds.length,
          audit_id: idem.auditId,
        });
      }

      const receipt = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const idemKey = idem.key ?? `retry-dodo-cancel:${receipt}`;
      // Persist the durable audit receipt BEFORE emitting onto DOMAIN_EVENTS so a D1 failure
      // can never produce an unaudited queue message (BE-L6).
      const [, verifiedRes] = await db.batch<IdemRow>([
        db
          .prepare(
            `INSERT INTO platform_audit(id, org_id, actor, action, target, reason, created_at, idem, payload_hash)
             SELECT ?, ?, ?, 'admin.dodo_cancel_retry_requested', ?, ?, ?, ?, ?
             WHERE EXISTS(SELECT 1 FROM platform_admins WHERE email = ?)
               AND EXISTS(SELECT 1 FROM organizations WHERE id = ?)
             ON CONFLICT(actor, idem) DO NOTHING`,
          )
          .bind(
            receipt,
            orgId,
            actor.email,
            subIds[0] ?? orgId,
            reason,
            nowIso,
            idemKey,
            hash,
            actor.email,
            orgId,
          ),
        db
          .prepare("SELECT id, payload_hash FROM platform_audit WHERE actor = ? AND idem = ?")
          .bind(actor.email, idemKey),
      ]);
      const verified = verifiedRes?.results?.[0];
      if (!verified || verified.payload_hash !== hash) return conflict();
      if (verified.id !== receipt) {
        return json({
          ok: true,
          queued: true,
          org_id: orgId,
          dodo_subscription_id: subIds[0],
          dodo_subscription_ids: subIds,
          retried_count: subIds.length,
          audit_id: verified.id,
        });
      }

      for (const subId of subIds) {
        await queue.send({
          kind: "v12_dodo_cancel_retry",
          org_id: orgId,
          dodo_subscription_id: subId,
        });
      }

      await appendOrgImmutableAudit(c.env, {
        orgId,
        actorId: actor.email,
        category: "billing.event",
        action: "admin.dodo_cancel_retry_requested",
        targetType: "subscription",
        targetId: subIds[0] ?? orgId,
        metadata: { dodo_subscription_ids: subIds, reason, audit_id: verified.id },
      });

      return json({
        ok: true,
        queued: true,
        org_id: orgId,
        dodo_subscription_id: subIds[0],
        dodo_subscription_ids: subIds,
        retried_count: subIds.length,
        audit_id: verified.id,
      });
    } catch {
      return json({ error: "Operations unavailable" }, 503);
    }
  });

  app.get("/admin/commercial/leads", async (c) => {
    try {
      const actor = await identity(c);
      if (!actor) return denied();
      const params = new URL(c.req.url).searchParams;
      const statusRaw = (params.get("status") ?? "all").trim().toLowerCase() || "all";
      if (statusRaw !== "all" && !LEAD_STATUSES.has(statusRaw)) {
        return json({ error: "Invalid lead status filter" }, 400);
      }
      const offsetRaw = params.get("offset") ?? "0";
      if (!/^\d{1,7}$/.test(offsetRaw)) return json({ error: "Invalid page offset" }, 400);
      const offset = Number(offsetRaw);

      type LeadListRow = {
        id: string;
        org_id: string | null;
        contact_name: string | null;
        company_name: string;
        requested_seats: number;
        region_preference: string;
        notes: string;
        status: string;
        created_at: string;
        has_encrypted_email: number;
      };

      const db = c.env.DB;
      const whereSql = statusRaw === "all" ? "" : "WHERE status = ?";
      const bindArgs =
        statusRaw === "all" ? [MAX_LIST + 1, offset] : [statusRaw, MAX_LIST + 1, offset];
      const [res] = await db.batch<LeadListRow>([
        db
          .prepare(
            `SELECT id, org_id, contact_name, company_name, requested_seats, region_preference,
                    notes, status, created_at,
                    CASE WHEN contact_email_enc IS NOT NULL AND length(trim(contact_email_enc)) > 0 THEN 1 ELSE 0 END AS has_encrypted_email
             FROM w7_enterprise_leads
             ${whereSql}
             ORDER BY created_at DESC, id ASC
             LIMIT ? OFFSET ?`,
          )
          .bind(...bindArgs),
        readAudit(db, actor.email, "commercial.leads", statusRaw),
      ]);
      const rows = res?.results ?? [];
      const items = rows.slice(0, MAX_LIST).map((r) => ({
        id: r.id,
        org_id: r.org_id,
        contact_name: r.contact_name ?? "",
        company: r.company_name,
        team_size: Number(r.requested_seats ?? 1),
        region_preference: r.region_preference,
        message: r.notes,
        status: r.status || "new",
        created_at: r.created_at,
        has_encrypted_email: r.has_encrypted_email === 1,
      }));
      return json({
        items,
        next_offset: rows.length > MAX_LIST ? offset + MAX_LIST : null,
      });
    } catch {
      return json({ error: "Operations unavailable" }, 503);
    }
  });

  app.post("/admin/commercial/leads/:id/reveal", async (c) => {
    try {
      const actor = await identity(c);
      if (!actor) return denied();
      const leadId = c.req.param("id");
      if (!resourceId.test(leadId)) return missing();
      const parsed = await parseJsonBodyBounded(c, 1024, { allowEmpty: true });
      if (!parsed.ok) return parsed.response;
      const reasonRaw = typeof parsed.data.reason === "string" ? parsed.data.reason.trim() : "";
      if (
        reasonRaw.length > 500 ||
        hasControlChars(reasonRaw) ||
        redactSecrets(reasonRaw) !== reasonRaw
      ) {
        return json({ error: "Invalid reason" }, 400);
      }
      const reason = reasonRaw || "Lead email revealed";

      const db = c.env.DB;
      const lead = await db
        .prepare(
          "SELECT id, org_id, contact_email_enc FROM w7_enterprise_leads WHERE id = ? LIMIT 1",
        )
        .bind(leadId)
        .first<{ id: string; org_id: string | null; contact_email_enc: string | null }>();
      if (!lead) return missing();
      if (!lead.contact_email_enc || !lead.contact_email_enc.trim()) {
        return json({ error: "Encrypted email unavailable for this lead" }, 404);
      }

      let contactEmail: string;
      try {
        contactEmail = await decryptLeadEmail(c.env, lead.org_id, lead.contact_email_enc.trim());
      } catch (err) {
        if (err instanceof LeadEncryptionKeyMissingError) {
          return json(
            {
              error: {
                code: "ENCRYPTION_KEY_UNCONFIGURED",
                message: "Encryption key is not configured.",
              },
            },
            503,
          );
        }
        if (err instanceof LeadCryptoShreddedError) {
          return json({ error: "Lead encryption key has been crypto-shredded" }, 410);
        }
        return json({ error: "Unable to decrypt lead email" }, 500);
      }

      const hash = await digest(JSON.stringify(["admin.lead_email_revealed", lead.id, reason]));
      const idem = await checkOptionalIdempotency(
        db,
        actor.email,
        c.req.header("x-idempotency-key"),
        hash,
      );
      if (!idem.ok) return idem.response;

      let auditId = idem.auditId ?? crypto.randomUUID();
      if (!idem.replay) {
        const nowIso = new Date().toISOString();
        const idemKey = idem.key ?? `lead-reveal:${auditId}`;
        await db
          .prepare(
            `INSERT INTO platform_audit(id, org_id, actor, action, target, reason, created_at, idem, payload_hash)
             VALUES (?, ?, ?, 'admin.lead_email_revealed', ?, ?, ?, ?, ?)
             ON CONFLICT(actor, idem) DO NOTHING`,
          )
          .bind(auditId, lead.org_id, actor.email, lead.id, reason, nowIso, idemKey, hash)
          .run();
        const verified = await db
          .prepare("SELECT id, payload_hash FROM platform_audit WHERE actor = ? AND idem = ?")
          .bind(actor.email, idemKey)
          .first<IdemRow>();
        if (!verified || verified.payload_hash !== hash) return conflict();
        auditId = verified.id;

        if (lead.org_id && isId(lead.org_id, "org")) {
          await appendOrgImmutableAudit(c.env, {
            orgId: lead.org_id,
            actorId: actor.email,
            category: "data.export",
            action: "admin.lead_email_revealed",
            targetType: "enterprise_lead",
            targetId: lead.id,
            metadata: { lead_id: lead.id, reason, audit_id: auditId },
          });
        }
      }

      return json({ id: lead.id, contact_email: contactEmail, audit_id: auditId });
    } catch {
      return json({ error: "Operations unavailable" }, 503);
    }
  });

  app.patch("/admin/commercial/leads/:id", async (c) => {
    try {
      const actor = await identity(c);
      if (!actor) return denied();
      const leadId = c.req.param("id");
      if (!resourceId.test(leadId)) return missing();
      const parsed = await parseJsonBodyBounded(c, 1024);
      if (!parsed.ok) return parsed.response;
      const status =
        typeof parsed.data.status === "string" ? parsed.data.status.trim().toLowerCase() : "";
      if (!LEAD_STATUSES.has(status)) {
        return json({ error: "status must be new, contacted, qualified, or closed" }, 400);
      }

      const db = c.env.DB;
      const lead = await db
        .prepare("SELECT id, org_id FROM w7_enterprise_leads WHERE id = ? LIMIT 1")
        .bind(leadId)
        .first<{ id: string; org_id: string | null }>();
      if (!lead) return missing();

      const receipt = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const hash = await digest(JSON.stringify(["admin.lead_status_updated", lead.id, status]));
      const idem = await checkOptionalIdempotency(
        db,
        actor.email,
        c.req.header("x-idempotency-key"),
        hash,
      );
      if (!idem.ok) return idem.response;
      if (idem.replay) return json({ ok: true, id: lead.id, status });

      const idemKey = idem.key ?? `lead-status:${receipt}`;
      await db.batch([
        db
          .prepare(
            `INSERT INTO platform_audit(id, org_id, actor, action, target, reason, created_at, idem, payload_hash)
             VALUES (?, ?, ?, 'admin.lead_status_updated', ?, ?, ?, ?, ?)`,
          )
          .bind(
            receipt,
            lead.org_id,
            actor.email,
            lead.id,
            `status -> ${status}`,
            nowIso,
            idemKey,
            hash,
          ),
        db.prepare("UPDATE w7_enterprise_leads SET status = ? WHERE id = ?").bind(status, lead.id),
      ]);
      return json({ ok: true, id: lead.id, status });
    } catch {
      return json({ error: "Operations unavailable" }, 503);
    }
  });

  app.get("/admin/commercial/funnel", async (c) => {
    try {
      const actor = await identity(c);
      if (!actor) return denied();
      const db = c.env.DB;
      const [usersRow, orgsRow, agentsRow, checkoutsRow, paidRow, funnelRows] = await Promise.all([
        db.prepare("SELECT COUNT(*) AS n FROM human_users").first<{ n: number }>(),
        db.prepare("SELECT COUNT(*) AS n FROM organizations").first<{ n: number }>(),
        db.prepare("SELECT COUNT(DISTINCT org_id) AS n FROM employees").first<{ n: number }>(),
        db
          .prepare("SELECT COUNT(DISTINCT org_id) AS n FROM billing_checkout_requests")
          .first<{ n: number }>(),
        db
          .prepare(
            `SELECT COUNT(DISTINCT org_id) AS n
             FROM billing_subscriptions
             WHERE org_id IS NOT NULL
               AND lower(COALESCE(provider_status, '')) != 'admin_override'
               AND dodo_subscription_id NOT LIKE 'admin\\_override:%' ESCAPE '\\'
               AND dodo_subscription_id NOT LIKE 'admin\\_trial:%' ESCAPE '\\'
               AND (
                 first_paid_at IS NOT NULL
                 OR (
                   entitlement_status = 'active'
                   AND lower(status) = 'active'
                   AND lower(plan_code) != 'free'
                   AND lower(provider_status) != 'trialing'
                   AND lower(refund_status) != 'succeeded'
                   AND lower(dispute_status) != 'lost'
                 )
               )`,
          )
          .first<{ n: number }>(),
        db
          .prepare(
            `SELECT stage, COUNT(*) AS event_count, COUNT(DISTINCT org_id_hash) AS unique_orgs
             FROM w7_product_funnel_events
             GROUP BY stage`,
          )
          .all<{ stage: string; event_count: number; unique_orgs: number }>(),
        readAudit(db, actor.email, "commercial.funnel").run(),
      ]);

      const evMap = new Map<string, { events: number; unique_orgs: number }>();
      for (const r of funnelRows.results ?? []) {
        evMap.set(r.stage, {
          events: Number(r.event_count ?? 0),
          unique_orgs: Number(r.unique_orgs ?? 0),
        });
      }

      const rawSteps: Array<{ stage: string; count: number; events: number }> = [
        {
          stage: "signup",
          count: Math.max(Number(usersRow?.n ?? 0), evMap.get("signup")?.unique_orgs ?? 0),
          events: Math.max(Number(usersRow?.n ?? 0), evMap.get("signup")?.events ?? 0),
        },
        {
          stage: "workspace_created",
          count: Number(orgsRow?.n ?? 0),
          events: Number(orgsRow?.n ?? 0),
        },
        {
          stage: "first_agent_connected",
          count: Math.max(
            Number(agentsRow?.n ?? 0),
            evMap.get("agent_connected")?.unique_orgs ?? 0,
          ),
          events: Math.max(Number(agentsRow?.n ?? 0), evMap.get("agent_connected")?.events ?? 0),
        },
        {
          stage: "checkout_started",
          count: Math.max(
            Number(checkoutsRow?.n ?? 0),
            evMap.get("trial_started")?.unique_orgs ?? 0,
          ),
          events: Math.max(Number(checkoutsRow?.n ?? 0), evMap.get("trial_started")?.events ?? 0),
        },
        {
          stage: "subscription_paid",
          count: Math.max(Number(paidRow?.n ?? 0), evMap.get("paid_converted")?.unique_orgs ?? 0),
          events: Math.max(Number(paidRow?.n ?? 0), evMap.get("paid_converted")?.events ?? 0),
        },
      ];

      const signupCount = rawSteps[0]?.count ?? 0;
      let prev = 0;
      const countsByStage: Record<string, number> = {};
      const stages = rawSteps.map((step, idx) => {
        countsByStage[step.stage] = step.count;
        const conversionFromPrevPct =
          idx === 0
            ? step.count > 0
              ? 100
              : 0
            : prev > 0
              ? Math.round((step.count / prev) * 10000) / 100
              : 0;
        const conversionFromSignupPct =
          signupCount > 0 ? Math.round((step.count / signupCount) * 10000) / 100 : 0;
        prev = step.count;
        return {
          stage: step.stage,
          count: step.count,
          unique_orgs: step.count,
          events: step.events,
          conversion_from_prev_pct: conversionFromPrevPct,
          conversion_from_signup_pct: conversionFromSignupPct,
        };
      });

      return json({
        stages,
        counts_by_stage: countsByStage,
        generated_at: new Date().toISOString(),
      });
    } catch {
      return json({ error: "Operations unavailable" }, 503);
    }
  });
}

/** Ordinary routes expose only explicit metadata projections; emergency reads are disabled by default. */
export function registerPlatformAdmin(app: Hono<Vars>) {
  const handle = async (c: Ctx) => {
    try {
      const actor = await identity(c);
      if (!actor) return denied();
      const parts = c.req.path.split("/").slice(2);
      if (parts.length > 3 || parts.some((p) => !resourceId.test(p) && p !== "waitlist.csv"))
        return missing();
      if (c.req.method === "GET") return await read(c, actor, parts);
      if (c.req.method === "POST" && parts[0] === "break-glass")
        return await breakGlass(c, actor, parts);
      if (c.req.method === "POST") return await write(c, actor, parts);
      return json({ error: "Method not allowed" }, 405);
    } catch {
      return json({ error: "Operations unavailable" }, 503);
    }
  };
  registerCommercialOpsRoutes(app);
  app.all("/admin", handle);
  app.all("/admin/*", handle);
}
async function read(c: Ctx, actor: Actor, parts: string[]): Promise<Response> {
  const db = c.env.DB,
    now = Date.now(),
    at = new Date(now).toISOString();
  const [kind, id] = parts;
  if (parts.length === 2 && kind === "orgs" && id) {
    if (!isId(id, "org")) return missing();
    const [entry] = await db.batch<AnyRow>([
      db.prepare("SELECT " + FIELDS + "," + FLAG_FIELDS + ORGS + "WHERE o.id=?").bind(id),
      readAudit(db, actor.email, "org", id),
    ]);
    const r = entry!.results[0];
    return r
      ? json({
          id: r.id,
          name: r.name,
          locked: !!r.locked,
          flags: { signup: !!r.signup, memory: !!r.memory, dag: !!r.dag },
        })
      : missing();
  }
  if (parts.length !== 1 || !kind) return missing();
  if (kind === "me") {
    await readAudit(db, actor.email, "session").run();
    return json({ permission: "platform.admin", email: actor.email });
  }
  if (kind === "overview") {
    const [summary, states] = await db.batch<AnyRow>([
      db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM organizations) orgs,(SELECT COUNT(*) FROM rooms) rooms,
        (SELECT COUNT(*) FROM employees e JOIN agent_recovery r ON r.org_id=e.org_id AND r.employee_id=e.id WHERE ${ONLINE}) online_agents,
        (SELECT COALESCE(SUM(api_errors),0) FROM platform_health_hour WHERE hour>=?) errors_24h`,
        )
        .bind(
          new Date(now - ONLINE_WINDOW).toISOString(),
          Math.floor(now / 3600000) - DAY_HOURS + 1,
        ),
      db.prepare("SELECT state,COUNT(*) n FROM tasks GROUP BY state"),
      readAudit(db, actor.email, "overview"),
    ]);
    return json({
      ...summary!.results[0],
      tasks_by_state: Object.fromEntries(states!.results.map((s) => [s.state, s.n])),
    });
  }
  if (kind === "waitlist.csv") {
    const [result] = await db.batch<AnyRow>([
      db.prepare(
        "SELECT id,email,company,note,status,created_at FROM platform_waitlist ORDER BY created_at DESC,id LIMIT 5001",
      ),
      readAudit(db, actor.email, "waitlist.export"),
    ]);
    if (result!.results.length > 5000)
      return json({ error: "Export exceeds the 5000-row limit" }, 413);
    const keys = ["id", "email", "company", "note", "status", "created_at"];
    const cell = (v: unknown) => {
      let s = String(v ?? "");
      if (/^\s*[=+@-]/.test(s) || /^[\t\r\n]/.test(s)) s = "'" + s;
      return '"' + s.replaceAll('"', '""') + '"';
    };
    const csv =
      [keys.join(","), ...result!.results.map((r) => keys.map((k) => cell(r[k])).join(","))].join(
        "\r\n",
      ) + "\r\n";
    return new Response(csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="kumiro-waitlist.csv"',
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }
  const params = new URL(c.req.url).searchParams;
  const offsetRaw = params.get("offset") ?? "0";
  if (!/^\d{1,7}$/.test(offsetRaw)) return json({ error: "Invalid page offset" }, 400);
  const offset = Number(offsetRaw),
    after = " LIMIT ? OFFSET ?",
    page = [MAX_LIST + 1, offset] as const;
  let q: D1PreparedStatement;
  if (kind === "orgs")
    q = db.prepare("SELECT " + FIELDS + ORGS + "ORDER BY o.id" + after).bind(...page);
  else if (kind === "flags")
    q = db
      .prepare("SELECT o.id org_id," + FLAG_FIELDS + ORGS + "ORDER BY o.id" + after)
      .bind(...page);
  else if (kind === "agents")
    q = db
      .prepare(
        `SELECT e.id,e.org_id,e.display_name,CASE WHEN ${ONLINE} THEN 'online' ELSE 'offline' END status,
         r.last_activity_at last_seen_at,r.cooldown_until FROM employees e LEFT JOIN agent_recovery r ON r.org_id=e.org_id AND r.employee_id=e.id ORDER BY e.org_id,e.id` +
          after,
      )
      .bind(new Date(now - ONLINE_WINDOW).toISOString(), ...page);
  else if (kind === "tasks")
    q = db
      .prepare(
        `SELECT id,org_id,title,state,updated_at,CASE WHEN pause_reason IN ('STALLED','UPSTREAM_FAILED','HANDOFF_LIMIT') THEN pause_reason ELSE 'NEAR_HANDOFF_LIMIT' END reason
    FROM tasks WHERE (state='QUEUED' AND pause_reason='STALLED') OR (state='BLOCKED' AND pause_reason='UPSTREAM_FAILED') OR (state='FAILED' AND pause_reason='HANDOFF_LIMIT') OR (handoff_count>=? AND state NOT IN ('COMPLETED','CANCELLED','FAILED','EXPIRED')) ORDER BY updated_at,id` +
          after,
      )
      .bind(RECOVERY.maxHandoffs - 1, ...page);
  else if (kind === "leases")
    q = db
      .prepare(
        "SELECT id,org_id,task_id,employee_id,expires_at FROM leases WHERE status='active' AND expires_at>=? AND expires_at<=? ORDER BY expires_at,id" +
          after,
      )
      .bind(at, new Date(now + LEASE_WINDOW).toISOString(), ...page);
  else if (kind === "github")
    q = db
      .prepare(
        "SELECT i.org_id,i.installation_id,r.repo_full_name FROM github_installations i LEFT JOIN org_repos r ON r.org_id=i.org_id AND r.installation_id=i.installation_id WHERE i.revoked_at IS NULL ORDER BY i.org_id,i.installation_id,r.repo_full_name" +
          after,
      )
      .bind(...page);
  else if (kind === "waitlist")
    q = db
      .prepare(
        "SELECT id,company,status,created_at FROM platform_waitlist ORDER BY created_at DESC,id" +
          after,
      )
      .bind(...page);
  else if (kind === "audit") {
    const filters: string[] = [],
      args: string[] = [];
    for (const k of ["org_id", "actor", "action"]) {
      const v = params.get(k);
      if (!v) continue;
      if (v.length > 254) return json({ error: "Filter too long" }, 400);
      filters.push(k + "=?");
      args.push(v);
    }
    q = db
      .prepare(
        "SELECT id,org_id,actor,action,created_at FROM platform_audit" +
          (filters.length ? " WHERE " + filters.join(" AND ") : "") +
          " ORDER BY created_at DESC,id" +
          after,
      )
      .bind(...args, ...page);
  } else return missing();
  const stmts = [q, readAudit(db, actor.email, kind)];
  if (kind === "github")
    stmts.push(
      db
        .prepare(
          "SELECT (SELECT MAX(received_at) FROM github_deliveries) last_delivery_at,(SELECT COALESCE(SUM(signature_errors),0) FROM platform_health_hour WHERE hour>=?) signature_errors_24h",
        )
        .bind(Math.floor(now / 3600000) - DAY_HOURS + 1),
    );
  const result = await db.batch<AnyRow>(stmts),
    rows = result[0]!.results;
  const health = result[2]?.results[0],
    items = rows.slice(0, MAX_LIST);
  // Delivery/schema evidence is platform-wide: never attribute it to individual repositories.
  if (health && !offset)
    items.unshift({
      repo_full_name: "Platform totals (all installations)",
      org_id: null,
      installation_id: null,
      ...health,
    });
  return json({
    items,
    next_offset: rows.length > MAX_LIST ? offset + MAX_LIST : null,
    ...(health ? { health } : {}),
  });
}

/** Select a mutation from a fixed allowlist; only validated flag names select SQL columns. */
async function write(c: Ctx, actor: Actor, parts: string[]): Promise<Response> {
  const [resource, id, operation] = parts,
    db = c.env.DB;
  if (parts.length !== 3 || !id || !operation || !resourceId.test(id)) return missing();
  const orgChange = resource === "orgs" && ["lock", "unlock", "flags"].includes(operation);
  const waitChange = resource === "waitlist" && ["approve", "reject"].includes(operation);
  const reset = resource === "agents" && operation === "reset-breaker";
  if (!orgChange && !waitChange && !reset) return missing();
  const key = c.req.header("x-idempotency-key") ?? "";
  if (!validKey.test(key)) return json({ error: "Valid idempotency key required" }, 400);
  if (c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return json({ error: "JSON required" }, 415);
  const raw = await limitedBody(c.req.raw, 4096);
  if (raw === null) return json({ error: "Request too large" }, 413);
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    return json({ error: "Invalid request" }, 400);
  const body = data as Record<string, unknown>,
    flagEdit = orgChange && operation === "flags";
  if (Object.keys(body).some((k) => k !== "reason" && !(flagEdit && FLAGS.includes(k as Flag))))
    return json({ error: "Unexpected field" }, 400);
  const reason = body.reason ?? "";
  if (
    typeof reason !== "string" ||
    reason.length > 250 ||
    redactSecrets(reason) !== reason ||
    Array.from(reason).some((ch) => ch.charCodeAt(0) < 32)
  )
    return json({ error: "Invalid reason" }, 400);
  const keys = FLAGS.filter((flag) => Object.hasOwn(body, flag));
  if (flagEdit && (!keys.length || keys.some((k) => typeof body[k] !== "boolean")))
    return json({ error: "Boolean flag required" }, 400);
  // One canonical request hash per actor/key, independent of JSON field order.
  const hash = await digest(
    JSON.stringify([resource, id, operation, reason.trim(), keys.map((k) => [k, body[k]])]),
  );
  const action = reset ? "agent.reset.requested" : resource + "." + operation;
  const previous = () =>
    db
      .prepare("SELECT id,payload_hash FROM platform_audit WHERE actor=? AND idem=?")
      .bind(actor.email, key);
  const prior = await previous().first<IdemRow>();
  if (prior && prior.payload_hash !== hash) return conflict();
  if (prior && !reset) return json({ ok: true });
  const target = orgChange
    ? await db
        .prepare("SELECT id org_id FROM organizations WHERE id=?")
        .bind(id)
        .first<{ org_id: string }>()
    : reset
      ? await db
          .prepare("SELECT org_id FROM employees WHERE id=?")
          .bind(id)
          .first<{ org_id: string }>()
      : await db
          .prepare("SELECT NULL org_id FROM platform_waitlist WHERE id=?")
          .bind(id)
          .first<{ org_id: null }>();
  if (!target) return missing();
  const receipt = crypto.randomUUID(),
    now = new Date().toISOString();
  if (!prior) {
    // D1 batch serializes receipt insertion and the conditional write. The UUID,
    // not the caller key, binds exactly one state change to a newly created audit row.
    const condition = orgChange
      ? "EXISTS(SELECT 1 FROM organizations WHERE id=?)"
      : waitChange
        ? "EXISTS(SELECT 1 FROM platform_waitlist WHERE id=? AND status='pending')"
        : "EXISTS(SELECT 1 FROM employees WHERE id=?)";
    const insert = db
      .prepare(
        `INSERT INTO platform_audit(id,org_id,actor,action,target,reason,created_at,idem,payload_hash)
      SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM platform_admins WHERE email=?) AND ${condition}
      ON CONFLICT(actor,idem) DO NOTHING`,
      )
      .bind(
        receipt,
        target.org_id,
        actor.email,
        action,
        id,
        reason.trim(),
        now,
        key,
        hash,
        actor.email,
        id,
      );
    const wrote = "EXISTS(SELECT 1 FROM platform_audit WHERE id=?)";
    const steps = [insert];
    if (orgChange) {
      const cols = flagEdit ? keys : ["locked"];
      const vals = flagEdit ? keys.map((k) => (body[k] ? 1 : 0)) : [operation === "lock" ? 1 : 0];
      steps.push(
        db
          .prepare(
            `INSERT INTO platform_org_controls(org_id,${cols.join(",")}) SELECT ?,${cols.map(() => "?").join(",")} WHERE ${wrote}
        ON CONFLICT(org_id) DO UPDATE SET ${cols.map((k) => k + "=excluded." + k).join(",")}`,
          )
          .bind(id, ...vals, receipt),
      );
    } else if (waitChange) {
      steps.push(
        db
          .prepare(
            "UPDATE platform_waitlist SET status=? WHERE id=? AND status='pending' AND " + wrote,
          )
          .bind(operation === "approve" ? "approved" : "rejected", id, receipt),
      );
    }
    steps.push(previous());
    const results = await db.batch<IdemRow>(steps);
    const verified = results.at(-1)?.results[0];
    if (!verified || verified.payload_hash !== hash) return conflict();
  }
  if (orgChange) {
    clearPlatformControlCache(id);
    try {
      await c.env.ORGANIZATION.getByName(`org:${id}`).invalidateControlCache();
    } catch {
      // Best-effort control cache invalidation.
    }
  }
  if (orgChange && operation === "lock") {
    await revokeOrgActiveSockets(c.env, id);
  }
  if (reset && target.org_id) {
    // The request audit is durable before RPC. Retry after an outage uses the same
    // DO key, including concurrent replays; the DO independently checks allowlisting.
    type ResetRpc = {
      resetPlatformRecovery(args: {
        orgId: string;
        employeeId: string;
        adminEmail: string;
        idempotencyKey: string;
      }): Promise<{ reason: string }>;
    };
    const agent = c.env.AGENT.getByName("agent:" + target.org_id + ":" + id) as unknown as ResetRpc;
    const result = await agent.resetPlatformRecovery({
      orgId: target.org_id,
      employeeId: id,
      adminEmail: actor.email,
      idempotencyKey: key,
    });
    if (result.reason !== "ALLOWED")
      return result.reason === "FORBIDDEN" || result.reason === "TENANT_BOUNDARY"
        ? denied()
        : json({ error: "Recovery unavailable" }, 503);
  }
  return json({ ok: true });
}

const INCIDENT_REASONS = {
  "tenant-incident": "Investigate a tenant-reported incident",
  "security-incident": "Investigate a declared security incident",
  "recovery-verification": "Verify recovery after a declared incident",
} as const;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A one-request, exact-room disclosure, not an elevation of the user's normal permissions. */
async function breakGlass(c: Ctx, actor: Actor, parts: string[]): Promise<Response> {
  if ((c.env as Env & { PLATFORM_BREAK_GLASS?: string }).PLATFORM_BREAK_GLASS !== "enabled")
    return denied();
  const [, org, room] = parts;
  if (parts.length !== 3 || !org || !room || !isId(org, "org") || !isId(room, "room"))
    return missing();
  const key = c.req.header("x-idempotency-key") ?? "";
  if (!UUID4.test(key)) return json({ error: "UUIDv4 idempotency key required" }, 400);
  if (c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return json({ error: "JSON required" }, 415);
  const raw = await limitedBody(c.req.raw, 512);
  if (raw === null) return json({ error: "Request too large" }, 413);
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid request" }, 400);
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    return json({ error: "Invalid request" }, 400);
  const fields = data as Record<string, unknown>;
  if (
    Object.keys(fields).length !== 2 ||
    typeof fields.incident !== "string" ||
    !/^INC-[0-9]{1,8}$/.test(fields.incident) ||
    typeof fields.reason !== "string" ||
    !Object.hasOwn(INCIDENT_REASONS, fields.reason)
  )
    return json({ error: "Incident reference and approved reason required" }, 400);
  const db = c.env.DB,
    auditId = crypto.randomUUID(),
    at = new Date();
  const reason =
    fields.incident + ": " + INCIDENT_REASONS[fields.reason as keyof typeof INCIDENT_REASONS];
  const hash = await digest(JSON.stringify(["room.break_glass", org, room, reason]));
  // Never persist content in a receipt. A distinct random audit ID allows exactly
  // one winner even with concurrent requests carrying the identical caller key.
  const [insert, prior, exists] = await db.batch<{ id: string }>([
    db
      .prepare(
        `INSERT INTO platform_audit(id,org_id,actor,action,target,reason,created_at,idem,payload_hash)
      SELECT ?,?,?,'room.break_glass',?,?,?,?,? WHERE EXISTS(SELECT 1 FROM platform_admins WHERE email=?)
      AND EXISTS(SELECT 1 FROM rooms WHERE org_id=? AND id=?)
      AND (SELECT COUNT(*) FROM platform_audit WHERE actor=? AND action='room.break_glass' AND created_at>=?)<5
      ON CONFLICT(actor,idem) DO NOTHING`,
      )
      .bind(
        auditId,
        org,
        actor.email,
        room,
        reason,
        at.toISOString(),
        key,
        hash,
        actor.email,
        org,
        room,
        actor.email,
        new Date(at.valueOf() - 3600000).toISOString(),
      ),
    db.prepare("SELECT id FROM platform_audit WHERE actor=? AND idem=?").bind(actor.email, key),
    db.prepare("SELECT id FROM rooms WHERE org_id=? AND id=?").bind(org, room),
  ]);
  if (!exists?.results.length) return missing();
  if (!insert?.meta.changes || prior?.results[0]?.id !== auditId)
    return prior?.results.length ? conflict() : json({ error: "Grant unavailable" }, 429);
  type IncidentRpc = {
    readPlatformIncident(input: {
      orgId: string;
      roomId: string;
      adminEmail: string;
      auditId: string;
    }): Promise<{
      reason: string;
      items?: Array<{ seq: number; at: string | null; body: string }>;
    }>;
  };
  const stub = c.env.ROOM.getByName("room:" + org + ":" + room) as unknown as IncidentRpc;
  const reply = await stub.readPlatformIncident({
    orgId: org,
    roomId: room,
    adminEmail: actor.email,
    auditId,
  });
  if (reply.reason !== "ALLOWED" || !Array.isArray(reply.items)) return denied();
  // The RoomDO must also scrub before truncation; never spread arbitrary event fields.
  const items = reply.items.slice(0, 3).map((it) => ({
    seq: Number.isSafeInteger(it.seq) ? it.seq : null,
    at: typeof it.at === "string" && /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/.test(it.at) ? it.at : null,
    body: typeof it.body === "string" ? redactSecrets(it.body).slice(0, 512) : "",
  }));
  return json({ items });
}
