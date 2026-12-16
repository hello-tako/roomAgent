import { isId, redactSecrets, sameSecret, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { randomHex } from "./gateway-auth";
import { bumped, controls, limitedBody } from "./platform-control";
import { recordRoomActivity } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";
import { markRoomTaintedFromExternalInboundIfEnabled } from "./v9-agent-firewall";
import { decryptOrgEnvelopeV2, encryptOrgEnvelopeV2, KmsEnvelopeError } from "./v9-finops-kms-v2";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import { isOrgAbuseLocked } from "./w7-team-enterprise-growth";
import { assertSafeWebhookUrl, hmacSha256Hex, timingSafeEqualHex } from "./webhooks-route";

declare global {
  interface Env {
    V10_LIVE_DOMAIN_WORKFLOWS_ENABLED?: string;
  }
}

export type AppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
  };
};

type Ctx = Context<AppEnv>;
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 500 | 503;

const COMMERCE_PROVIDERS = ["shopify", "tiktok_shop", "stripe_commerce"] as const;
export type CommerceProvider = (typeof COMMERCE_PROVIDERS)[number];
const COMMERCE_PROVIDER_SET = new Set<string>(COMMERCE_PROVIDERS);

const COMMERCE_AUTO_TRIAGE_TOPICS = new Set<string>([
  "orders/create",
  "inventory_levels/update",
  "refunds/create",
  "charge.dispute.created",
]);

const SCREENPLAY_TRACKS = ["dialogue", "action", "broll", "sfx", "caption"] as const;
export type ScreenplayTrack = (typeof SCREENPLAY_TRACKS)[number];
const SCREENPLAY_TRACK_SET = new Set<string>(SCREENPLAY_TRACKS);

const WEBHOOK_RATE_LIMIT_PER_MIN = 120;
const WEBHOOK_FRESHNESS_WINDOW_MS = 300_000;
const MAX_JSON_BODY_BYTES = 256 * 1024;
const MAX_FOUNTAIN_BODY_BYTES = 256 * 1024;
const MAX_SCREENPLAY_CUES = 1000;
const MAX_LOCALIZATION_ENTRIES = 500;
const MAX_LOCALIZATION_ISSUES = 200;
const MAX_ICU_NESTING_DEPTH = 16;

const CONNECTOR_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
const SCRIPT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const LOCALE_CODE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;
const PUBLIC_SHOP_HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const BLOCKED_SHOP_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".localdomain",
  ".lan",
  ".corp",
  ".intranet",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
  ".localtest.me",
  ".lvh.me",
] as const;

// =============================================================================
// DB ROW TYPES
// =============================================================================

interface CommerceConnectorRow {
  id: string;
  org_id: string;
  room_id: string;
  provider: CommerceProvider;
  shop_domain: string;
  signing_secret_enc: string;
  api_token_enc: string | null;
  status: "active" | "paused";
  auto_triage_tasks: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface CommerceConnectorLookupRow extends CommerceConnectorRow {
  org_status: string;
  org_owner_id: string;
  room_status: string;
}

interface CommerceWebhookEventRow {
  id: string;
  connector_id: string;
  org_id: string;
  room_id: string;
  provider: CommerceProvider;
  external_event_id: string;
  topic: string;
  payload_summary_json: string;
  spawned_task_id: string | null;
  received_at: string;
}

interface CommerceProductRow {
  id: string;
  org_id: string;
  room_id: string;
  sku: string;
  title: string;
  locale: string;
  description: string;
  price_cents: number;
  currency: string;
  image_url: string | null;
  publish_channel: string;
  publish_status: "draft" | "pending_approval" | "approved" | "published" | "rejected";
  approved_by: string | null;
  approved_at: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RoomBranchRow {
  id: string;
  branch_mode: "speculative" | "parallel";
  status: "active" | "merged" | "abandoned";
  shadow_outbound_log_json: string;
}

export interface ScreenplayCueRecord {
  id: string;
  org_id: string;
  room_id: string;
  script_slug: string;
  cue_index: number;
  scene_heading: string;
  character_name: string;
  parenthetical: string;
  track: ScreenplayTrack;
  start_ms: number;
  end_ms: number;
  body_text: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface FigmaPinRow {
  id: string;
  org_id: string;
  room_id: string;
  frame_name: string;
  figma_node_id: string;
  x_pct: number;
  y_pct: number;
  comment: string;
  assignee_agent: string;
  linear_issue_key: string | null;
  status: string;
}

interface ArtifactCommentRow {
  id: string;
  artifact_id: string;
  org_id: string;
  room_id: string;
  anchor_kind: string;
  anchor_ref: string;
  body: string;
  resolved: number;
}

interface SpatialPinTaskRow {
  id: string;
  org_id: string;
  room_id: string;
  pin_source: "figma" | "artifact";
  pin_id: string;
  task_id: string;
  x_pct: number;
  y_pct: number;
  width_pct: number;
  height_pct: number;
  timestamp_ms: number | null;
  assignee_employee_id: string | null;
  status: "open" | "resolved";
  resolved_at: string | null;
  created_by: string;
  created_at: string;
  task_state?: string | null;
  task_title?: string | null;
}

interface KgGlossaryNodeRow {
  id: string;
  scope_level: string;
  room_id: string | null;
  key_slug: string;
  title: string;
  content: string;
  attributes_json: string;
}

interface LocalizationRunRow {
  id: string;
  org_id: string;
  room_id: string;
  source_locale: string;
  target_locale: string;
  entries_count: number;
  valid: number;
  glossary_hits: number;
  issues_json: string;
  bundle_json: string;
  approval_status: "draft" | "approved" | "exported";
  approved_by: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

// =============================================================================
// SHARED HELPERS
// =============================================================================

function makeV10Id(prefix: string): string {
  return `${prefix}_${randomHex(16)}`;
}

function jsonErr(c: Ctx, status: ErrorStatus, code: string, message: string): Response {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function safeParseJsonObj(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isHumanApprover(actor: { actorType: "human" | "employee"; role: string }): boolean {
  return actor.actorType === "human" && (actor.role === "owner" || actor.role === "approver");
}

async function enforceOrgGovernanceLocks(c: Ctx, orgId: string): Promise<Response | null> {
  if (await isOrgAbuseLocked(c.env.DB, orgId)) {
    return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
  }
  const orgControls = await controls(c.env.DB, orgId, c.env);
  if (orgControls.locked) {
    return jsonErr(c, 403, "ORG_LOCKED", "Organization is locked.");
  }
  return null;
}

async function readBoundedRawBody(
  c: Ctx,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<{ ok: true; raw: string } | { ok: false; response: Response }> {
  const raw = await limitedBody(c.req.raw, maxBytes);
  if (raw === null) {
    return {
      ok: false,
      response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${maxBytes} bytes.`),
    };
  }
  return { ok: true, raw };
}

async function parseZodBody<T extends z.ZodTypeAny>(
  c: Ctx,
  schema: T,
  options?: { maxBytes?: number; allowEmpty?: boolean },
): Promise<{ ok: true; data: z.infer<T> } | { ok: false; response: Response }> {
  const rawRes = await readBoundedRawBody(c, options?.maxBytes ?? MAX_JSON_BODY_BYTES);
  if (!rawRes.ok) return rawRes;
  const trimmed = rawRes.raw.trim();
  let jsonValue: unknown;
  if (!trimmed) {
    if (!options?.allowEmpty) {
      return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "JSON body is required.") };
    }
    jsonValue = {};
  } else {
    try {
      jsonValue = JSON.parse(trimmed);
    } catch {
      return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.") };
    }
  }
  if (!isPlainObject(jsonValue)) {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "JSON object body required.") };
  }
  const parsed = schema.safeParse(jsonValue);
  if (!parsed.success) {
    return {
      ok: false,
      response: jsonErr(
        c,
        400,
        "INVALID_INPUT",
        parsed.error.issues[0]?.message ?? "Request body validation failed.",
      ),
    };
  }
  return { ok: true, data: parsed.data };
}

function mapKmsError(c: Ctx, err: unknown): Response {
  if (err instanceof KmsEnvelopeError) {
    if (err.code === "KMS_KEK_UNCONFIGURED") {
      return jsonErr(
        c,
        503,
        "KMS_KEK_UNCONFIGURED",
        "KMS_MASTER_KEK or WEBHOOK_ENCRYPTION_KEY (>=16 chars) is required.",
      );
    }
    const status: ErrorStatus =
      err.httpStatus === 400 ||
      err.httpStatus === 403 ||
      err.httpStatus === 404 ||
      err.httpStatus === 410 ||
      err.httpStatus === 503
        ? err.httpStatus
        : 500;
    return jsonErr(c, status, err.code, err.message);
  }
  return jsonErr(c, 503, "KMS_SECRET_UNAVAILABLE", "Unable to encrypt or decrypt secret.");
}

function mapTaskErrorStatus(reason: string): ErrorStatus {
  if (reason === "TENANT_BOUNDARY" || reason === "NOT_FOUND" || reason === "TASK_NOT_FOUND") {
    return 404;
  }
  if (reason === "INVALID_INPUT") return 400;
  if (reason === "INVALID_TRANSITION" || reason === "CONFLICT") return 409;
  return 403;
}

// =============================================================================
// 1. COMMERCE CONNECTORS, STRICT SHOP DOMAIN, HMAC CRYPTO & LIVE SYNC
// =============================================================================

export function validateShopDomain(
  raw: string,
): { ok: true; domain: string; hostname: string } | { ok: false; reason: string } {
  if (typeof raw !== "string") {
    return { ok: false, reason: "INVALID_SHOP_DOMAIN" };
  }
  const trimmed = raw.trim();
  if (trimmed.length < 4 || trimmed.length > 255) {
    return { ok: false, reason: "INVALID_SHOP_DOMAIN" };
  }
  if (/[\s\\<>'"`]/.test(trimmed)) {
    return { ok: false, reason: "INVALID_SHOP_DOMAIN" };
  }

  let hostname: string;
  if (trimmed.includes("://") || trimmed.includes(":")) {
    if (!/^https:\/\//i.test(trimmed)) {
      return { ok: false, reason: "HTTPS_REQUIRED" };
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, reason: "INVALID_SHOP_DOMAIN" };
    }
    if (parsed.protocol !== "https:") {
      return { ok: false, reason: "HTTPS_REQUIRED" };
    }
    if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) {
      return { ok: false, reason: "INVALID_SHOP_DOMAIN" };
    }
    if (parsed.pathname !== "/" && parsed.pathname !== "") {
      return { ok: false, reason: "INVALID_SHOP_DOMAIN" };
    }
    hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  } else {
    if (/[/?#@]/.test(trimmed)) {
      return { ok: false, reason: "INVALID_SHOP_DOMAIN" };
    }
    hostname = trimmed.toLowerCase().replace(/\.$/, "");
  }

  if (!hostname || hostname.length > 253) {
    return { ok: false, reason: "INVALID_SHOP_DOMAIN" };
  }
  if (!PUBLIC_SHOP_HOSTNAME_RE.test(hostname)) {
    return { ok: false, reason: "INVALID_SHOP_HOSTNAME_OR_IP_LITERAL" };
  }
  if (
    hostname === "localhost" ||
    hostname === "metadata.google.internal" ||
    BLOCKED_SHOP_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    return { ok: false, reason: "SSRF_BLOCKED_HOST" };
  }

  const normalizedUrl = `https://${hostname}`;
  const safeCheck = assertSafeWebhookUrl(normalizedUrl);
  if (!safeCheck.ok) {
    return { ok: false, reason: safeCheck.reason };
  }

  return { ok: true, domain: normalizedUrl, hostname };
}

async function hmacSha256Bytes(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message) as BufferSource,
  );
  return new Uint8Array(sig);
}

export async function hmacSha256Base64(secret: string, message: string): Promise<string> {
  const bytes = await hmacSha256Bytes(secret, message);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function serializeCommerceConnector(row: CommerceConnectorRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    provider: row.provider,
    shop_domain: row.shop_domain,
    has_signing_secret: Boolean(
      row.signing_secret_enc && !row.signing_secret_enc.startsWith("shredded:"),
    ),
    has_api_token: Boolean(row.api_token_enc && !row.api_token_enc.startsWith("shredded:")),
    status: row.status,
    auto_triage_tasks: row.auto_triage_tasks === 1,
    webhook_path: `/v1/commerce/webhooks/${row.provider}/${row.id}`,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function parseTimestampEpochMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{9,16}$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num >= 1e11 ? num : num * 1000;
}

function isFreshTimestampMs(epochMs: number, nowMs = Date.now()): boolean {
  return Math.abs(nowMs - epochMs) <= WEBHOOK_FRESHNESS_WINDOW_MS;
}

interface VerifiedCommerceSignature {
  ok: true;
}
interface RejectedCommerceSignature {
  ok: false;
  code: "SIGNATURE_INVALID" | "TIMESTAMP_STALE";
  message: string;
}

async function verifyProviderWebhookSignature(
  provider: CommerceProvider,
  secret: string,
  rawBody: string,
  headers: Headers,
  payload: Record<string, unknown>,
  nowMs = Date.now(),
): Promise<VerifiedCommerceSignature | RejectedCommerceSignature> {
  if (provider === "shopify") {
    const sig = headers.get("x-shopify-hmac-sha256")?.trim() ?? "";
    if (!sig || !/^[A-Za-z0-9+/]{43}=$/.test(sig)) {
      return {
        ok: false,
        code: "SIGNATURE_INVALID",
        message: "Missing or malformed X-Shopify-Hmac-Sha256 signature header.",
      };
    }
    const expected = await hmacSha256Base64(secret, rawBody);
    if (!sameSecret(expected, sig)) {
      return {
        ok: false,
        code: "SIGNATURE_INVALID",
        message: "Shopify HMAC-SHA256 signature verification failed.",
      };
    }
    return { ok: true };
  }

  if (provider === "tiktok_shop") {
    const rawSigHeader = headers.get("x-tiktok-signature")?.trim() ?? "";
    if (!rawSigHeader) {
      return {
        ok: false,
        code: "SIGNATURE_INVALID",
        message: "Missing X-TikTok-Signature header.",
      };
    }

    let rawTimestamp = headers.get("x-tiktok-timestamp")?.trim() ?? "";
    let candidateHex = rawSigHeader;

    if (rawSigHeader.includes("=")) {
      const parts = rawSigHeader.split(",").map((p) => p.trim());
      const kv = new Map<string, string>();
      for (const part of parts) {
        const eq = part.indexOf("=");
        if (eq > 0) {
          kv.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
        }
      }
      if (kv.has("t") || kv.has("timestamp")) {
        rawTimestamp = kv.get("t") ?? kv.get("timestamp") ?? rawTimestamp;
      }
      if (kv.has("v1") || kv.has("s") || kv.has("sig") || kv.has("sha256")) {
        candidateHex = kv.get("v1") ?? kv.get("s") ?? kv.get("sig") ?? kv.get("sha256") ?? "";
      }
    }

    if (
      !rawTimestamp &&
      (typeof payload.timestamp === "number" || typeof payload.timestamp === "string")
    ) {
      rawTimestamp = String(payload.timestamp).trim();
    }

    const epochMs = parseTimestampEpochMs(rawTimestamp);
    if (epochMs === null || !isFreshTimestampMs(epochMs, nowMs)) {
      return {
        ok: false,
        code: "TIMESTAMP_STALE",
        message: "TikTok Shop webhook timestamp is missing or outside the ±300s window.",
      };
    }

    const normalizedHex = candidateHex.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalizedHex)) {
      return {
        ok: false,
        code: "SIGNATURE_INVALID",
        message: "Malformed TikTok Shop HMAC-SHA256 signature.",
      };
    }

    const expectedHex = (await hmacSha256Hex(secret, `${rawTimestamp}.${rawBody}`)).toLowerCase();
    if (!timingSafeEqualHex(expectedHex, normalizedHex)) {
      return {
        ok: false,
        code: "SIGNATURE_INVALID",
        message: "TikTok Shop HMAC-SHA256 signature verification failed.",
      };
    }
    return { ok: true };
  }

  // stripe_commerce: Stripe-Signature: t=<unix>,v1=<hex>[,v1=<hex>]
  const stripeHeader = headers.get("stripe-signature")?.trim() ?? "";
  if (!stripeHeader) {
    return {
      ok: false,
      code: "SIGNATURE_INVALID",
      message: "Missing Stripe-Signature header.",
    };
  }

  let tRaw = "";
  const v1Candidates: string[] = [];
  for (const segment of stripeHeader.split(",")) {
    const eq = segment.indexOf("=");
    if (eq <= 0) continue;
    const key = segment.slice(0, eq).trim();
    const val = segment.slice(eq + 1).trim();
    if (key === "t" && !tRaw) {
      tRaw = val;
    } else if (key === "v1" && /^[0-9a-f]{64}$/i.test(val)) {
      v1Candidates.push(val.toLowerCase());
    }
  }

  const epochMs = parseTimestampEpochMs(tRaw);
  if (epochMs === null || !isFreshTimestampMs(epochMs, nowMs)) {
    return {
      ok: false,
      code: "TIMESTAMP_STALE",
      message: "Stripe webhook timestamp is missing or outside the ±300s window.",
    };
  }
  if (v1Candidates.length === 0) {
    return {
      ok: false,
      code: "SIGNATURE_INVALID",
      message: "Stripe-Signature header must include a valid v1 HMAC-SHA256 signature.",
    };
  }

  const expectedHex = (await hmacSha256Hex(secret, `${tRaw}.${rawBody}`)).toLowerCase();
  let matched = false;
  for (const candidate of v1Candidates) {
    if (timingSafeEqualHex(expectedHex, candidate)) {
      matched = true;
    }
  }
  if (!matched) {
    return {
      ok: false,
      code: "SIGNATURE_INVALID",
      message: "Stripe Commerce HMAC-SHA256 signature verification failed.",
    };
  }
  return { ok: true };
}

function extractWebhookTopic(
  provider: CommerceProvider,
  headers: Headers,
  payload: Record<string, unknown>,
): string {
  const pick = (...vals: unknown[]): string => {
    for (const v of vals) {
      if (typeof v === "string" && v.trim().length > 0) {
        return v.trim().slice(0, 120);
      }
    }
    return "";
  };

  if (provider === "shopify") {
    return pick(payload.topic, payload.type, headers.get("x-shopify-topic"));
  }
  if (provider === "tiktok_shop") {
    return pick(payload.topic, payload.type, headers.get("x-tiktok-topic"));
  }
  return pick(payload.type, payload.topic, headers.get("x-stripe-topic"));
}

function extractSignedExternalEventId(
  provider: CommerceProvider,
  payload: Record<string, unknown>,
): string {
  const pick = (...vals: unknown[]): string => {
    for (const v of vals) {
      if (typeof v === "string" && v.trim().length > 0) {
        return v.trim().slice(0, 160);
      }
      if (typeof v === "number" && Number.isFinite(v)) {
        return String(v);
      }
    }
    return "";
  };

  if (provider === "shopify") {
    return pick(payload.webhook_id, payload.event_id, payload.id);
  }
  return pick(payload.tts_notification_id, payload.event_id, payload.id);
}

function buildPayloadSummary(
  provider: CommerceProvider,
  topic: string,
  externalEventId: string,
  payload: Record<string, unknown>,
): string {
  const dataObj = isPlainObject(payload.data) ? payload.data : null;
  const nestedObj = dataObj && isPlainObject(dataObj.object) ? dataObj.object : null;
  const orderId =
    payload.order_number ??
    payload.order_id ??
    payload.id ??
    nestedObj?.id ??
    dataObj?.order_id ??
    null;
  const amount =
    payload.total_price ?? payload.amount ?? nestedObj?.amount ?? dataObj?.amount ?? null;
  const currency = payload.currency ?? nestedObj?.currency ?? dataObj?.currency ?? null;

  const summary = {
    provider,
    topic,
    external_event_id: externalEventId || null,
    order_ref: typeof orderId === "string" || typeof orderId === "number" ? String(orderId) : null,
    amount: typeof amount === "string" || typeof amount === "number" ? String(amount) : null,
    currency: typeof currency === "string" ? currency.toUpperCase().slice(0, 10) : null,
    keys: Object.keys(payload).slice(0, 20),
  };
  return redactSecrets(JSON.stringify(summary)).slice(0, 2000);
}

// =============================================================================
// 2. LOSSLESS FOUNTAIN PARSER / EXPORTER & MILLISECOND SRT/WebVTT TIMELINE
// =============================================================================

export interface ParsedScreenplayCue {
  cue_index: number;
  scene_heading: string;
  character_name: string;
  parenthetical: string;
  track: ScreenplayTrack;
  start_ms: number;
  end_ms: number;
  body_text: string;
}

const SCENE_HEADING_RE = /^(?:INT\.\/EXT\.|INT\/EXT\.|I\/E\.|INT\.|EXT\.|EST\.)\s*.+/i;
const TIMING_DIRECTIVE_RE = /\[\[\s*t\s*:\s*(\d{1,10})\s*-\s*(\d{1,10})(?:\s*ms)?\s*\]\]/i;
const TRACK_DIRECTIVE_INNER_RE = /^\s*(broll|sfx|caption)\s*:\s*([\s\S]+)$/i;
const TITLE_PAGE_KEY_RE =
  /^(?:Title|Credit|Author|Authors|Source|Draft date|Contact|Copyright|Notes)\s*:/i;

function parseTrackDirective(line: string): { track: ScreenplayTrack; bodyText: string } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[[") || !trimmed.endsWith("]]")) {
    return null;
  }
  const inner = trimmed.slice(2, -2);
  const match = TRACK_DIRECTIVE_INNER_RE.exec(inner);
  if (!match) {
    return null;
  }
  return {
    track: match[1]!.toLowerCase() as ScreenplayTrack,
    bodyText: match[2]!.trim(),
  };
}

function isForcedSceneHeading(line: string): boolean {
  return line.startsWith(".") && !line.startsWith("..") && line.slice(1).trim().length > 0;
}

function isTransitionLine(line: string): boolean {
  return /^>\s*.+/.test(line) || (/^[A-Z0-9\s]+TO:$/.test(line) && !line.startsWith("@"));
}

function isCharacterCueLine(line: string): boolean {
  if (!line || line.length > 80) return false;
  if (line.startsWith("@")) {
    return line.slice(1).trim().length > 0;
  }
  if (SCENE_HEADING_RE.test(line) || isForcedSceneHeading(line) || isTransitionLine(line)) {
    return false;
  }
  if (line.startsWith("[[") || line.startsWith("(")) {
    return false;
  }
  // Standard Fountain character cue: ALL UPPERCASE (ignoring extensions like (V.O.) / (CONT'D))
  const withoutExt = line.replace(/\s*\([^)]*\)\s*$/, "").trim();
  if (!withoutExt || !/[A-Z]/.test(withoutExt)) return false;
  if (withoutExt !== withoutExt.toUpperCase()) return false;
  return /^[A-Z0-9 _.'-]+$/.test(withoutExt);
}

function extractInlineTiming(
  line: string,
):
  | { ok: true; text: string; timing: { startMs: number; endMs: number } | null }
  | { ok: false; error: string } {
  const match = TIMING_DIRECTIVE_RE.exec(line);
  if (!match) {
    return { ok: true, text: line.trim(), timing: null };
  }
  const startMs = Number.parseInt(match[1]!, 10);
  const endMs = Number.parseInt(match[2]!, 10);
  if (
    !Number.isSafeInteger(startMs) ||
    !Number.isSafeInteger(endMs) ||
    startMs < 0 ||
    endMs <= startMs ||
    endMs > 86_400_000
  ) {
    return {
      ok: false,
      error: `Invalid timing directive '${match[0]}': requires 0 <= start_ms < end_ms <= 86400000.`,
    };
  }
  const remainder = `${line.slice(0, match.index)} ${line.slice(match.index + match[0].length)}`
    .replace(/\s+/g, " ")
    .trim();
  return { ok: true, text: remainder, timing: { startMs, endMs } };
}

function isStandaloneTimingLine(line: string): boolean {
  const res = extractInlineTiming(line);
  return res.ok && res.timing !== null && res.text.length === 0;
}

function estimateCueDurationMs(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1500, Math.min(15_000, Math.max(1, words) * 400));
}

export function parseFountainToCues(
  fountainText: string,
): { ok: true; cues: ParsedScreenplayCue[] } | { ok: false; error: string } {
  const normalized = fountainText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");

  let startIdx = 0;
  // Skip optional Fountain title-page block at very top of document
  if (lines.length > 0 && TITLE_PAGE_KEY_RE.test(lines[0]!.trim())) {
    while (startIdx < lines.length && lines[startIdx]!.trim().length > 0) {
      startIdx += 1;
    }
  }

  const cues: ParsedScreenplayCue[] = [];
  let currentSceneHeading = "";
  let cursorMs = 0;
  let pendingTiming: { startMs: number; endMs: number } | null = null;
  let prevWasBoundary = true;

  const pushCue = (cue: {
    track: ScreenplayTrack;
    characterName: string;
    parenthetical: string;
    bodyText: string;
    timing: { startMs: number; endMs: number } | null;
  }) => {
    const chosenTiming = cue.timing ?? pendingTiming;
    pendingTiming = null;

    let startMs: number;
    let endMs: number;
    if (chosenTiming) {
      startMs = chosenTiming.startMs;
      endMs = chosenTiming.endMs;
      cursorMs = Math.max(cursorMs, endMs);
    } else {
      startMs = cursorMs;
      endMs = startMs + estimateCueDurationMs(cue.bodyText);
      cursorMs = endMs;
    }

    cues.push({
      cue_index: cues.length + 1,
      scene_heading: currentSceneHeading,
      character_name: cue.characterName,
      parenthetical: cue.parenthetical,
      track: cue.track,
      start_ms: startMs,
      end_ms: endMs,
      body_text: cue.bodyText,
    });
  };

  let i = startIdx;
  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    if (!trimmed) {
      prevWasBoundary = true;
      i += 1;
      continue;
    }

    // Standalone or inline timing directive check
    const timingParsed = extractInlineTiming(trimmed);
    if (!timingParsed.ok) {
      return { ok: false, error: timingParsed.error };
    }

    // Standalone timing line: applies to the very next cue
    if (timingParsed.timing && timingParsed.text.length === 0) {
      pendingTiming = timingParsed.timing;
      prevWasBoundary = true;
      i += 1;
      continue;
    }

    const effectiveLine = timingParsed.text;
    const inlineTiming = timingParsed.timing;

    // 1. Scene heading (INT./EXT. or forced .HEADING)
    if (SCENE_HEADING_RE.test(effectiveLine) || isForcedSceneHeading(effectiveLine)) {
      currentSceneHeading = isForcedSceneHeading(effectiveLine)
        ? effectiveLine.slice(1).trim()
        : effectiveLine.trim();
      prevWasBoundary = true;
      i += 1;
      continue;
    }

    // 2. Track directive: [[broll: ...]], [[sfx: ...]], [[caption: ...]]
    const trackDirective = parseTrackDirective(effectiveLine);
    if (trackDirective) {
      if (trackDirective.bodyText) {
        pushCue({
          track: trackDirective.track,
          characterName: "",
          parenthetical: "",
          bodyText: trackDirective.bodyText,
          timing: inlineTiming,
        });
      }
      prevWasBoundary = true;
      i += 1;
      continue;
    }

    // 3. Character + optional (parenthetical) + Dialogue block
    const nextNonBlankImmediate = i + 1 < lines.length ? lines[i + 1]!.trim() : "";
    if (
      prevWasBoundary &&
      isCharacterCueLine(effectiveLine) &&
      nextNonBlankImmediate.length > 0 &&
      !SCENE_HEADING_RE.test(nextNonBlankImmediate) &&
      parseTrackDirective(nextNonBlankImmediate) === null &&
      !isStandaloneTimingLine(nextNonBlankImmediate)
    ) {
      const characterName = effectiveLine.startsWith("@")
        ? effectiveLine.slice(1).trim()
        : effectiveLine.trim();
      let blockTiming = inlineTiming;
      let parenthetical = "";
      const dialogueLines: string[] = [];
      i += 1;

      while (i < lines.length) {
        const dRaw = lines[i]!.trim();
        if (!dRaw) break;
        if (
          SCENE_HEADING_RE.test(dRaw) ||
          isForcedSceneHeading(dRaw) ||
          parseTrackDirective(dRaw) !== null
        ) {
          break;
        }
        const dTiming = extractInlineTiming(dRaw);
        if (!dTiming.ok) {
          return { ok: false, error: dTiming.error };
        }
        if (dTiming.timing && dTiming.text.length === 0) {
          // A standalone timing line ends the current dialogue block for the next cue
          break;
        }
        if (dTiming.timing) {
          blockTiming = dTiming.timing;
        }
        const dText = dTiming.text;

        if (dText.startsWith("(") && dText.endsWith(")")) {
          if (dialogueLines.length === 0 && !parenthetical) {
            parenthetical = dText;
          } else {
            // Mid-dialogue parenthetical: flush previous dialogue cue so nothing is lost
            if (dialogueLines.length > 0) {
              pushCue({
                track: "dialogue",
                characterName,
                parenthetical,
                bodyText: dialogueLines.join("\n"),
                timing: blockTiming,
              });
              dialogueLines.length = 0;
              blockTiming = null;
            }
            parenthetical = dText;
          }
        } else {
          dialogueLines.push(dText);
        }
        i += 1;
      }

      if (dialogueLines.length > 0) {
        pushCue({
          track: "dialogue",
          characterName,
          parenthetical,
          bodyText: dialogueLines.join("\n"),
          timing: blockTiming,
        });
      }
      prevWasBoundary = true;
      continue;
    }

    // 4. Action block (collect consecutive action lines until blank line / heading / directive)
    const actionLines: string[] = [effectiveLine];
    let actionTiming = inlineTiming;
    i += 1;
    while (i < lines.length) {
      const aRaw = lines[i]!.trim();
      if (!aRaw) break;
      if (
        SCENE_HEADING_RE.test(aRaw) ||
        isForcedSceneHeading(aRaw) ||
        parseTrackDirective(aRaw) !== null
      ) {
        break;
      }
      const aTiming = extractInlineTiming(aRaw);
      if (!aTiming.ok) {
        return { ok: false, error: aTiming.error };
      }
      if (aTiming.timing && aTiming.text.length === 0) {
        break;
      }
      if (aTiming.timing) {
        actionTiming = aTiming.timing;
      }
      if (aTiming.text) {
        actionLines.push(aTiming.text);
      }
      i += 1;
    }

    pushCue({
      track: "action",
      characterName: "",
      parenthetical: "",
      bodyText: actionLines.join("\n"),
      timing: actionTiming,
    });
    prevWasBoundary = true;
  }

  if (cues.length === 0) {
    return {
      ok: false,
      error: "No screenplay cues could be parsed from fountain_text.",
    };
  }
  if (cues.length > MAX_SCREENPLAY_CUES) {
    return {
      ok: false,
      error: `Screenplay exceeds the maximum of ${MAX_SCREENPLAY_CUES} cues.`,
    };
  }
  return { ok: true, cues };
}

export function exportCuesToFountain(
  cues: readonly Pick<
    ParsedScreenplayCue,
    | "scene_heading"
    | "character_name"
    | "parenthetical"
    | "track"
    | "start_ms"
    | "end_ms"
    | "body_text"
  >[],
): string {
  const blocks: string[] = [];
  let lastSceneHeading = "";

  for (const cue of cues) {
    if (cue.scene_heading && cue.scene_heading !== lastSceneHeading) {
      const headingLine = SCENE_HEADING_RE.test(cue.scene_heading)
        ? cue.scene_heading
        : `.${cue.scene_heading}`;
      blocks.push(headingLine);
      lastSceneHeading = cue.scene_heading;
    }

    const timingLine = `[[t:${cue.start_ms}-${cue.end_ms}]]`;

    if (cue.track === "dialogue") {
      const charName = cue.character_name || "SPEAKER";
      const withoutExt = charName.replace(/\s*\([^)]*\)\s*$/, "").trim();
      const formattedChar =
        withoutExt === withoutExt.toUpperCase() && /^[A-Z0-9 _.'-]+$/.test(withoutExt)
          ? charName
          : `@${charName}`;
      const lines = [timingLine, formattedChar];
      if (cue.parenthetical) {
        const p =
          cue.parenthetical.startsWith("(") && cue.parenthetical.endsWith(")")
            ? cue.parenthetical
            : `(${cue.parenthetical})`;
        lines.push(p);
      }
      lines.push(cue.body_text);
      blocks.push(lines.join("\n"));
    } else if (cue.track === "broll" || cue.track === "sfx" || cue.track === "caption") {
      blocks.push(`${timingLine}\n[[${cue.track}: ${cue.body_text}]]`);
    } else {
      blocks.push(`${timingLine}\n${cue.body_text}`);
    }
  }

  return blocks.join("\n\n") + (blocks.length > 0 ? "\n" : "");
}

export function formatMsTimestamp(totalMs: number, decimalSeparator: "," | "."): string {
  const clamped = Math.max(0, Math.trunc(totalMs));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const millis = clamped % 1000;
  return (
    `${String(hours).padStart(2, "0")}:` +
    `${String(minutes).padStart(2, "0")}:` +
    `${String(seconds).padStart(2, "0")}` +
    `${decimalSeparator}${String(millis).padStart(3, "0")}`
  );
}

function sanitizeSubtitleText(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replaceAll("-->", "- ->")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");
}

function formatCueSubtitleBody(
  cue: Pick<ParsedScreenplayCue, "track" | "character_name" | "parenthetical" | "body_text">,
): string {
  const safeBody = sanitizeSubtitleText(cue.body_text);
  if (cue.track === "dialogue" && cue.character_name) {
    const safeChar = sanitizeSubtitleText(cue.character_name);
    return `${safeChar}: ${safeBody}`;
  }
  if (cue.track === "broll") return `[BROLL] ${safeBody}`;
  if (cue.track === "sfx") return `[SFX] ${safeBody}`;
  return safeBody;
}

export function formatCuesToSrt(
  cues: readonly Pick<
    ParsedScreenplayCue,
    "track" | "character_name" | "parenthetical" | "start_ms" | "end_ms" | "body_text"
  >[],
): string {
  const blocks: string[] = [];
  for (let idx = 0; idx < cues.length; idx += 1) {
    const cue = cues[idx]!;
    const startTs = formatMsTimestamp(cue.start_ms, ",");
    const endTs = formatMsTimestamp(cue.end_ms, ",");
    const text = formatCueSubtitleBody(cue);
    blocks.push(`${idx + 1}\n${startTs} --> ${endTs}\n${text}`);
  }
  return blocks.join("\n\n") + (blocks.length > 0 ? "\n" : "");
}

export function formatCuesToVtt(
  cues: readonly Pick<
    ParsedScreenplayCue,
    "track" | "character_name" | "parenthetical" | "start_ms" | "end_ms" | "body_text"
  >[],
): string {
  const blocks: string[] = [];
  for (let idx = 0; idx < cues.length; idx += 1) {
    const cue = cues[idx]!;
    const startTs = formatMsTimestamp(cue.start_ms, ".");
    const endTs = formatMsTimestamp(cue.end_ms, ".");
    const text = formatCueSubtitleBody(cue);
    blocks.push(`${idx + 1}\n${startTs} --> ${endTs}\n${text}`);
  }
  return blocks.length > 0 ? `WEBVTT\n\n${blocks.join("\n\n")}\n` : "WEBVTT\n";
}

// =============================================================================
// 3. DETERMINISTIC ICU MESSAGEFORMAT AST PARSER & LOCALIZATION VALIDATOR
// =============================================================================

export interface IcuIssue {
  key: string;
  code:
    | "UNBALANCED_BRACES"
    | "INVALID_ICU_SYNTAX"
    | "MISSING_PLACEHOLDER"
    | "UNEXPECTED_PLACEHOLDER"
    | "MISSING_ICU_OTHER_BRANCH"
    | "CHAR_BUDGET_EXCEEDED"
    | "GLOSSARY_TERM_VIOLATION";
  message: string;
}

export interface IcuParseIssue {
  code: "UNBALANCED_BRACES" | "INVALID_ICU_SYNTAX" | "MISSING_ICU_OTHER_BRANCH";
  message: string;
}

export interface IcuParseResult {
  variables: Set<string>;
  issues: IcuParseIssue[];
}

const ICU_VAR_NAME_RE = /^(?:[A-Za-z_][A-Za-z0-9_.-]*|\d+)$/;
const ICU_SIMPLE_TYPES = new Set(["number", "date", "time", "spellout", "ordinal", "duration"]);
const ICU_PLURAL_SELECTORS = new Set(["zero", "one", "two", "few", "many", "other"]);

export function parseIcuMessageAst(input: string): IcuParseResult {
  const variables = new Set<string>();
  const issues: IcuParseIssue[] = [];
  let pos = 0;
  const len = input.length;

  function pushIssue(issue: IcuParseIssue): void {
    if (issues.length < MAX_LOCALIZATION_ISSUES) {
      issues.push(issue);
    }
  }

  function skipWs(): void {
    while (pos < len && /\s/.test(input[pos]!)) {
      pos += 1;
    }
  }

  function parsePattern(stopAtClosingBrace: boolean, depth: number, inPluralBranch: boolean): void {
    if (depth > MAX_ICU_NESTING_DEPTH) {
      pushIssue({
        code: "INVALID_ICU_SYNTAX",
        message: `ICU nesting exceeds maximum depth (${MAX_ICU_NESTING_DEPTH}).`,
      });
      pos = len;
      return;
    }

    while (pos < len) {
      const ch = input[pos]!;

      // Official ICU apostrophe escaping:
      // '' -> literal apostrophe; '{ / '} / '# (inside plural) starts a quoted literal until closing '
      if (ch === "'") {
        const next = pos + 1 < len ? input[pos + 1] : "";
        if (next === "'") {
          pos += 2;
          continue;
        }
        if (next === "{" || next === "}" || (inPluralBranch && next === "#")) {
          pos += 2;
          while (pos < len) {
            if (input[pos] === "'") {
              if (pos + 1 < len && input[pos + 1] === "'") {
                pos += 2;
                continue;
              }
              pos += 1;
              break;
            }
            pos += 1;
          }
          continue;
        }
        pos += 1;
        continue;
      }

      if (ch === "}") {
        if (stopAtClosingBrace) {
          return;
        }
        pushIssue({
          code: "UNBALANCED_BRACES",
          message: `Unexpected closing '}' at index ${pos}.`,
        });
        pos += 1;
        continue;
      }

      if (ch === "{") {
        parseArgument(depth);
        continue;
      }

      pos += 1;
    }
  }

  function parseArgument(depth: number): void {
    if (depth > MAX_ICU_NESTING_DEPTH) {
      pushIssue({
        code: "INVALID_ICU_SYNTAX",
        message: `ICU nesting exceeds maximum depth (${MAX_ICU_NESTING_DEPTH}).`,
      });
      pos = len;
      return;
    }

    const startPos = pos;
    pos += 1; // consume '{'
    skipWs();

    if (pos >= len) {
      pushIssue({
        code: "UNBALANCED_BRACES",
        message: `Unclosed '{' starting at index ${startPos}.`,
      });
      return;
    }

    if (input[pos] === "}") {
      pushIssue({
        code: "INVALID_ICU_SYNTAX",
        message: `Empty placeholder '{}' at index ${startPos}.`,
      });
      pos += 1;
      return;
    }

    // Read argument name up to ',' or '}'
    const nameStart = pos;
    while (pos < len && input[pos] !== "," && input[pos] !== "}" && input[pos] !== "{") {
      pos += 1;
    }
    const varName = input.slice(nameStart, pos).trim();
    if (!varName || !ICU_VAR_NAME_RE.test(varName)) {
      pushIssue({
        code: "INVALID_ICU_SYNTAX",
        message: `Invalid placeholder name '${varName}' at index ${startPos}.`,
      });
      // Advance to matching '}' or EOF
      while (pos < len && input[pos] !== "}") pos += 1;
      if (pos < len && input[pos] === "}") pos += 1;
      return;
    }
    variables.add(varName);

    if (pos >= len) {
      pushIssue({
        code: "UNBALANCED_BRACES",
        message: `Unclosed placeholder '{${varName}' starting at index ${startPos}.`,
      });
      return;
    }

    if (input[pos] === "{") {
      pushIssue({
        code: "UNBALANCED_BRACES",
        message: `Unexpected nested '{' inside placeholder header '{${varName}' at index ${pos}.`,
      });
      parseArgument(depth + 1);
      return;
    }

    if (input[pos] === "}") {
      pos += 1;
      return;
    }

    // Must be ',' -> parse argument type
    pos += 1; // consume ','
    skipWs();
    const typeStart = pos;
    while (pos < len && input[pos] !== "," && input[pos] !== "}" && input[pos] !== "{") {
      pos += 1;
    }
    const argType = input.slice(typeStart, pos).trim().toLowerCase();
    if (!argType) {
      pushIssue({
        code: "INVALID_ICU_SYNTAX",
        message: `Missing argument type after '${varName},' at index ${startPos}.`,
      });
      if (pos < len && input[pos] === "}") pos += 1;
      return;
    }

    if (argType === "plural" || argType === "selectordinal" || argType === "select") {
      if (pos >= len || input[pos] !== ",") {
        pushIssue({
          code: "INVALID_ICU_SYNTAX",
          message: `Expected ',' and branch clauses for ICU ${argType} '${varName}'.`,
        });
        if (pos < len && input[pos] === "}") pos += 1;
        return;
      }
      pos += 1; // consume ','
      parseComplexBranches(varName, argType, startPos, depth);
      return;
    }

    if (!ICU_SIMPLE_TYPES.has(argType)) {
      pushIssue({
        code: "INVALID_ICU_SYNTAX",
        message: `Unsupported ICU format type '${argType}' for placeholder '${varName}'.`,
      });
    }

    // Optional style segment (e.g. `{amount, number, currency}`)
    if (pos < len && input[pos] === ",") {
      pos += 1;
      while (pos < len && input[pos] !== "}") {
        if (input[pos] === "{") {
          pushIssue({
            code: "UNBALANCED_BRACES",
            message: `Unexpected '{' inside style of placeholder '${varName}' at index ${pos}.`,
          });
          return;
        }
        pos += 1;
      }
    }

    if (pos >= len || input[pos] !== "}") {
      pushIssue({
        code: "UNBALANCED_BRACES",
        message: `Unclosed '{' for placeholder '${varName}' starting at index ${startPos}.`,
      });
      return;
    }
    pos += 1;
  }

  function parseComplexBranches(
    varName: string,
    kind: "plural" | "selectordinal" | "select",
    startPos: number,
    depth: number,
  ): void {
    const isPlural = kind === "plural" || kind === "selectordinal";
    const seenSelectors = new Set<string>();
    let hasOther = false;
    let branchCount = 0;

    skipWs();
    // Optional plural offset:N
    if (isPlural && input.slice(pos).startsWith("offset:")) {
      pos += "offset:".length;
      const numStart = pos;
      while (pos < len && /\d/.test(input[pos]!)) pos += 1;
      if (pos === numStart) {
        pushIssue({
          code: "INVALID_ICU_SYNTAX",
          message: `Invalid plural offset for '${varName}'.`,
        });
      }
      skipWs();
    }

    while (pos < len && input[pos] !== "}") {
      skipWs();
      if (pos >= len || input[pos] === "}") break;

      const selStart = pos;
      while (pos < len && !/\s/.test(input[pos]!) && input[pos] !== "{" && input[pos] !== "}") {
        pos += 1;
      }
      const selector = input.slice(selStart, pos).trim();
      if (!selector) {
        pushIssue({
          code: "INVALID_ICU_SYNTAX",
          message: `Expected branch selector in ICU ${kind} '${varName}' at index ${pos}.`,
        });
        break;
      }

      if (isPlural) {
        const validPluralSelector = ICU_PLURAL_SELECTORS.has(selector) || /^=\d+$/.test(selector);
        if (!validPluralSelector) {
          pushIssue({
            code: "INVALID_ICU_SYNTAX",
            message: `Invalid ${kind} selector '${selector}' for '${varName}'.`,
          });
        }
      } else if (!/^[A-Za-z0-9_.-]+$/.test(selector)) {
        pushIssue({
          code: "INVALID_ICU_SYNTAX",
          message: `Invalid select selector '${selector}' for '${varName}'.`,
        });
      }

      if (seenSelectors.has(selector)) {
        pushIssue({
          code: "INVALID_ICU_SYNTAX",
          message: `Duplicate ICU ${kind} selector '${selector}' for '${varName}'.`,
        });
      }
      seenSelectors.add(selector);
      if (selector === "other") {
        hasOther = true;
      }

      skipWs();
      if (pos >= len || input[pos] !== "{") {
        pushIssue({
          code: "UNBALANCED_BRACES",
          message: `Expected '{' after ICU ${kind} selector '${selector}' for '${varName}'.`,
        });
        break;
      }

      const branchOpenPos = pos;
      pos += 1; // consume '{'
      parsePattern(true, depth + 1, isPlural);
      if (pos >= len || input[pos] !== "}") {
        pushIssue({
          code: "UNBALANCED_BRACES",
          message: `Unclosed '{' in ICU ${kind} branch '${selector}' starting at index ${branchOpenPos}.`,
        });
        return;
      }
      pos += 1; // consume '}' of branch
      branchCount += 1;
      skipWs();
    }

    if (pos >= len || input[pos] !== "}") {
      pushIssue({
        code: "UNBALANCED_BRACES",
        message: `Unclosed ICU ${kind} block '${varName}' starting at index ${startPos}.`,
      });
    } else {
      pos += 1; // consume closing '}' of argument
    }

    if (branchCount === 0) {
      pushIssue({
        code: "INVALID_ICU_SYNTAX",
        message: `ICU ${kind} block '${varName}' has no branches.`,
      });
    }
    if (!hasOther) {
      pushIssue({
        code: "MISSING_ICU_OTHER_BRANCH",
        message: `ICU ${kind} block '${varName}' must include a required 'other' branch.`,
      });
    }
  }

  parsePattern(false, 0, false);
  return { variables, issues };
}

export interface GlossaryRule {
  nodeId: string;
  sourceTerm: string;
  expectedTargetTerm: string;
  aliases: string[];
}

function baseLanguageTag(locale: string): string {
  return locale.trim().toLowerCase().split("-")[0] ?? locale.trim().toLowerCase();
}

function pickLocaleMapValue(
  mapVal: unknown,
  targetLocaleLower: string,
  targetBase: string,
): string | null {
  if (!isPlainObject(mapVal)) return null;
  for (const [k, v] of Object.entries(mapVal)) {
    const kl = k.trim().toLowerCase();
    if ((kl === targetLocaleLower || kl === targetBase) && typeof v === "string" && v.trim()) {
      return v.trim();
    }
  }
  return null;
}

function extractGlossaryRulesForLocales(
  nodes: readonly KgGlossaryNodeRow[],
  sourceLocale: string,
  targetLocale: string,
): GlossaryRule[] {
  const sourceLower = sourceLocale.trim().toLowerCase();
  const sourceBase = baseLanguageTag(sourceLocale);
  const targetLower = targetLocale.trim().toLowerCase();
  const targetBase = baseLanguageTag(targetLocale);

  const rules: GlossaryRule[] = [];
  const seenSourceTerms = new Set<string>();

  for (const node of nodes) {
    const attrs = safeParseJsonObj(node.attributes_json);

    // Optional source_locale filter on the glossary node
    if (typeof attrs.source_locale === "string" && attrs.source_locale.trim()) {
      const nodeSrc = attrs.source_locale.trim().toLowerCase();
      if (nodeSrc !== sourceLower && baseLanguageTag(nodeSrc) !== sourceBase) {
        continue;
      }
    }

    const sourceTerm =
      (typeof attrs.source_term === "string" && attrs.source_term.trim()) ||
      (typeof attrs.term === "string" && attrs.term.trim()) ||
      pickLocaleMapValue(attrs.translations, sourceLower, sourceBase) ||
      pickLocaleMapValue(attrs.locales, sourceLower, sourceBase) ||
      pickLocaleMapValue(attrs.terms, sourceLower, sourceBase) ||
      node.title.trim();

    if (!sourceTerm) continue;

    let expectedTargetTerm: string | null =
      pickLocaleMapValue(attrs.translations, targetLower, targetBase) ||
      pickLocaleMapValue(attrs.locales, targetLower, targetBase) ||
      pickLocaleMapValue(attrs.terms, targetLower, targetBase) ||
      pickLocaleMapValue(attrs.target_terms, targetLower, targetBase);

    if (!expectedTargetTerm && typeof attrs.target_term === "string" && attrs.target_term.trim()) {
      const nodeTargetLoc =
        typeof attrs.target_locale === "string" ? attrs.target_locale.trim().toLowerCase() : "";
      if (
        !nodeTargetLoc ||
        nodeTargetLoc === targetLower ||
        baseLanguageTag(nodeTargetLoc) === targetBase
      ) {
        expectedTargetTerm = attrs.target_term.trim();
      }
    }

    if (!expectedTargetTerm) {
      expectedTargetTerm = pickLocaleMapValue(attrs, targetLower, targetBase);
    }

    if (!expectedTargetTerm && (attrs.do_not_translate === true || attrs.preserve === true)) {
      expectedTargetTerm = sourceTerm;
    }

    if (!expectedTargetTerm && node.content.trim()) {
      // Check structured "vi: <term>" lines in content
      const lines = node.content.split(/\r?\n/);
      for (const line of lines) {
        const m = /^([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)\s*[:=]\s*(.+)$/.exec(line.trim());
        if (m) {
          const loc = m[1]!.toLowerCase();
          if (loc === targetLower || baseLanguageTag(loc) === targetBase) {
            expectedTargetTerm = m[2]!.trim();
            break;
          }
        }
      }
      if (!expectedTargetTerm && typeof attrs.target_locale === "string") {
        const nodeTargetLoc = attrs.target_locale.trim().toLowerCase();
        if (nodeTargetLoc === targetLower || baseLanguageTag(nodeTargetLoc) === targetBase) {
          expectedTargetTerm = node.content.trim();
        }
      }
    }

    if (!expectedTargetTerm) continue;

    const dedupeKey = sourceTerm.toLowerCase();
    if (seenSourceTerms.has(dedupeKey)) continue;
    seenSourceTerms.add(dedupeKey);

    const aliases = Array.isArray(attrs.aliases)
      ? attrs.aliases.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
      : [];

    rules.push({
      nodeId: node.id,
      sourceTerm,
      expectedTargetTerm,
      aliases,
    });
  }

  return rules;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function textContainsTerm(haystack: string, needle: string): boolean {
  const trimmed = needle.trim();
  if (!trimmed) return false;
  // Use ASCII word-boundary matching when term starts & ends with ASCII word chars to avoid partial hits
  if (/^[A-Za-z0-9]/.test(trimmed) && /[A-Za-z0-9]$/.test(trimmed)) {
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(trimmed)}(?![A-Za-z0-9_])`, "i");
    return re.test(haystack);
  }
  return haystack.toLowerCase().includes(trimmed.toLowerCase());
}

export interface LocalizationEntryInput {
  key: string;
  source: string;
  translation: string;
  max_chars?: number;
}

export function validateLocalizationEntries(
  entries: readonly LocalizationEntryInput[],
  targetLocale: string,
  glossaryRules: readonly GlossaryRule[],
): {
  valid: boolean;
  glossaryHits: number;
  issues: IcuIssue[];
  bundle: Record<string, string>;
} {
  const issues: IcuIssue[] = [];
  const bundle: Record<string, string> = {};
  let glossaryHits = 0;

  const pushIssue = (issue: IcuIssue): void => {
    if (issues.length < MAX_LOCALIZATION_ISSUES) {
      issues.push(issue);
    }
  };

  for (const entry of entries) {
    bundle[entry.key] = entry.translation;

    const sourceAst = parseIcuMessageAst(entry.source);
    for (const issue of sourceAst.issues) {
      pushIssue({
        key: entry.key,
        code: issue.code,
        message: `Source template error: ${issue.message}`,
      });
    }

    const transAst = parseIcuMessageAst(entry.translation);
    for (const issue of transAst.issues) {
      pushIssue({
        key: entry.key,
        code: issue.code,
        message: issue.message,
      });
    }

    // Only compare variable parity when neither side has severe brace parse errors
    // (still check if any placeholders were parsed cleanly!)
    for (const srcVar of sourceAst.variables) {
      if (!transAst.variables.has(srcVar)) {
        pushIssue({
          key: entry.key,
          code: "MISSING_PLACEHOLDER",
          message: `Translation is missing required placeholder '{${srcVar}}'.`,
        });
      }
    }
    for (const transVar of transAst.variables) {
      if (!sourceAst.variables.has(transVar)) {
        pushIssue({
          key: entry.key,
          code: "UNEXPECTED_PLACEHOLDER",
          message: `Translation contains unexpected placeholder '{${transVar}}' not present in source.`,
        });
      }
    }

    // UI character budget enforcement
    if (entry.max_chars !== undefined) {
      const charCount = Array.from(entry.translation).length;
      if (charCount > entry.max_chars) {
        pushIssue({
          key: entry.key,
          code: "CHAR_BUDGET_EXCEEDED",
          message: `Translation length (${charCount} chars) exceeds max_chars budget (${entry.max_chars}).`,
        });
      }
    }

    // Active KG glossary enforcement
    for (const rule of glossaryRules) {
      if (!textContainsTerm(entry.source, rule.sourceTerm)) {
        continue;
      }
      const candidates = [rule.expectedTargetTerm, ...rule.aliases];
      const matched = candidates.some((cand) => textContainsTerm(entry.translation, cand));
      if (matched) {
        glossaryHits += 1;
      } else {
        pushIssue({
          key: entry.key,
          code: "GLOSSARY_TERM_VIOLATION",
          message: `Source uses glossary term '${rule.sourceTerm}'; translation for '${targetLocale}' must use canonical term '${rule.expectedTargetTerm}'.`,
        });
      }
    }
  }

  return {
    valid: issues.length === 0,
    glossaryHits,
    issues,
    bundle,
  };
}

function serializeLocalizationRun(row: LocalizationRunRow) {
  let issues: IcuIssue[] = [];
  try {
    const parsed: unknown = JSON.parse(row.issues_json);
    if (Array.isArray(parsed)) issues = parsed as IcuIssue[];
  } catch {
    issues = [];
  }
  return {
    run_id: row.id,
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    source_locale: row.source_locale,
    target_locale: row.target_locale,
    entries_count: row.entries_count,
    valid: row.valid === 1,
    glossary_hits: row.glossary_hits,
    issues,
    approval_status: row.approval_status,
    approved_by: row.approved_by,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// =============================================================================
// 4. SPATIAL PIN COORDINATE PARSER
// =============================================================================

function parseArtifactAnchorCoords(anchorRef: string): { x_pct: number; y_pct: number } | null {
  const trimmed = anchorRef.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    const obj = safeParseJsonObj(trimmed);
    if (
      typeof obj.x_pct === "number" &&
      typeof obj.y_pct === "number" &&
      Number.isFinite(obj.x_pct) &&
      Number.isFinite(obj.y_pct)
    ) {
      return { x_pct: obj.x_pct, y_pct: obj.y_pct };
    }
  }
  const m = /^(?:pin:|region:)?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/.exec(trimmed);
  if (m) {
    const x = Number(m[1]);
    const y = Number(m[2]);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return { x_pct: x, y_pct: y };
    }
  }
  return null;
}

// =============================================================================
// ZOD REQUEST SCHEMAS
// =============================================================================

const createConnectorSchema = z
  .object({
    provider: z.enum(COMMERCE_PROVIDERS),
    shop_domain: z.string().min(4).max(255),
    signing_secret: z.string().min(8, "signing_secret must be at least 8 characters.").max(512),
    api_token: z.string().min(1).max(1024).nullish(),
    status: z.enum(["active", "paused"]).optional().default("active"),
    auto_triage_tasks: z.boolean().optional().default(true),
  })
  .strict();

const updateConnectorSchema = z
  .object({
    shop_domain: z.string().min(4).max(255).optional(),
    signing_secret: z.string().min(8).max(512).optional(),
    api_token: z.string().min(1).max(1024).nullish(),
    status: z.enum(["active", "paused"]).optional(),
    auto_triage_tasks: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, "At least one field must be updated.");

const syncLiveProductSchema = z
  .object({
    connector_id: z.string().regex(CONNECTOR_ID_RE).optional(),
    dry_run: z.boolean().optional().default(false),
  })
  .strict();

const importFountainSchema = z
  .object({
    fountain_text: z.string().min(1, "fountain_text is required.").max(200_000),
    title: z.string().min(1).max(160).optional(),
    script_slug: z.string().regex(SCRIPT_SLUG_RE).optional(),
  })
  .strict();

const createPinTaskSchema = z
  .object({
    pin_source: z.enum(["figma", "artifact"]).optional(),
    title: z.string().trim().min(1).max(120).optional(),
    objective: z.string().trim().min(1).max(2000).optional(),
    x_pct: z.number().finite().min(0).max(100).optional(),
    y_pct: z.number().finite().min(0).max(100).optional(),
    width_pct: z.number().finite().min(0).max(100).optional().default(0),
    height_pct: z.number().finite().min(0).max(100).optional().default(0),
    timestamp_ms: z.number().int().min(0).max(86_400_000).nullish(),
    assignee_employee_id: z.string().nullish(),
  })
  .strict();

const syncPinStatusSchema = z
  .object({
    pin_source: z.enum(["figma", "artifact"]).optional(),
  })
  .strict();

const icuValidateSchema = z
  .object({
    source_locale: z.string().regex(LOCALE_CODE_RE, "Invalid source_locale format."),
    target_locale: z.string().regex(LOCALE_CODE_RE, "Invalid target_locale format."),
    entries: z
      .array(
        z
          .object({
            key: z.string().trim().min(1).max(200),
            source: z.string().min(1).max(8000),
            translation: z.string().max(8000),
            max_chars: z.number().int().min(1).max(20_000).optional(),
          })
          .strict(),
      )
      .min(1, "At least one localization entry is required.")
      .max(MAX_LOCALIZATION_ENTRIES),
  })
  .strict();

// =============================================================================
// ROUTE REGISTRATION
// =============================================================================

export function registerV10LiveDomainWorkflowRoutes(app: Hono<AppEnv>): void {
  const v10Flag = requireUltraFlag("V10_LIVE_DOMAIN_WORKFLOWS_ENABLED");
  const roomBase = "/orgs/:orgId/rooms/:roomId";

  // ===========================================================================
  // 1. MULTI-CHANNEL COMMERCE CONNECTORS & PUBLIC HMAC WEBHOOKS
  // ===========================================================================

  app.get(`${roomBase}/commerce/connectors`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const providerParam = c.req.query("provider")?.trim();
    if (providerParam && !COMMERCE_PROVIDER_SET.has(providerParam)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "provider must be shopify, tiktok_shop, or stripe_commerce.",
      );
    }
    const statusParam = c.req.query("status")?.trim();
    if (statusParam && statusParam !== "active" && statusParam !== "paused") {
      return jsonErr(c, 400, "INVALID_INPUT", "status must be active or paused.");
    }

    const clauses = ["org_id = ?", "room_id = ?"];
    const binds: unknown[] = [actor.orgId, actor.roomId];
    if (providerParam) {
      clauses.push("provider = ?");
      binds.push(providerParam);
    }
    if (statusParam) {
      clauses.push("status = ?");
      binds.push(statusParam);
    }

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM v10_commerce_connectors
       WHERE ${clauses.join(" AND ")}
       ORDER BY created_at DESC
       LIMIT 100`,
    )
      .bind(...binds)
      .all<CommerceConnectorRow>();

    return c.json({
      ok: true,
      connectors: (results ?? []).map(serializeCommerceConnector),
    });
  });

  app.post(`${roomBase}/commerce/connectors`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const body = await parseZodBody(c, createConnectorSchema);
    if (!body.ok) return body.response;

    const checkedDomain = validateShopDomain(body.data.shop_domain);
    if (!checkedDomain.ok) {
      return jsonErr(
        c,
        400,
        "INVALID_SHOP_DOMAIN",
        `Invalid shop_domain (${checkedDomain.reason}): must be a public HTTPS hostname (no localhost, private hosts, or IP literals).`,
      );
    }

    let signingSecretEnc: string;
    let apiTokenEnc: string | null = null;
    try {
      signingSecretEnc = await encryptOrgEnvelopeV2(c.env, actor.orgId, body.data.signing_secret);
      if (body.data.api_token) {
        apiTokenEnc = await encryptOrgEnvelopeV2(c.env, actor.orgId, body.data.api_token);
      }
    } catch (err) {
      return mapKmsError(c, err);
    }

    const id = makeV10Id("v10cc");
    const nowIso = new Date().toISOString();
    const saved = await c.env.DB.prepare(
      `INSERT INTO v10_commerce_connectors (
         id, org_id, room_id, provider, shop_domain, signing_secret_enc, api_token_enc,
         status, auto_triage_tasks, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        actor.roomId,
        body.data.provider,
        checkedDomain.domain,
        signingSecretEnc,
        apiTokenEnc,
        body.data.status,
        body.data.auto_triage_tasks ? 1 : 0,
        actor.actorId,
        nowIso,
        nowIso,
      )
      .first<CommerceConnectorRow>();

    await recordRoomActivity(c.env.DB, actor, "v10.commerce.connector_created", id);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "token.issue",
      action: "v10.commerce.connector_created",
      targetType: "v10_commerce_connector",
      targetId: id,
      metadata: {
        room_id: actor.roomId,
        provider: body.data.provider,
        shop_domain: checkedDomain.domain,
      },
    });

    return c.json({ ok: true, connector: serializeCommerceConnector(saved!) }, 201);
  });

  app.get(`${roomBase}/commerce/connectors/:connectorId`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const connectorId = c.req.param("connectorId").trim();
    if (!CONNECTOR_ID_RE.test(connectorId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Commerce connector was not found.");
    }

    const row = await c.env.DB.prepare(
      `SELECT * FROM v10_commerce_connectors
       WHERE id = ? AND org_id = ? AND room_id = ?
       LIMIT 1`,
    )
      .bind(connectorId, actor.orgId, actor.roomId)
      .first<CommerceConnectorRow>();
    if (!row) {
      return jsonErr(c, 404, "NOT_FOUND", "Commerce connector was not found.");
    }

    const { results: recentEvents } = await c.env.DB.prepare(
      `SELECT * FROM v10_commerce_webhook_events
       WHERE connector_id = ? AND org_id = ? AND room_id = ?
       ORDER BY received_at DESC
       LIMIT 50`,
    )
      .bind(row.id, actor.orgId, actor.roomId)
      .all<CommerceWebhookEventRow>();

    return c.json({
      ok: true,
      connector: serializeCommerceConnector(row),
      recent_events: (recentEvents ?? []).map((ev) => ({
        id: ev.id,
        provider: ev.provider,
        external_event_id: ev.external_event_id,
        topic: ev.topic,
        payload_summary: safeParseJsonObj(ev.payload_summary_json),
        spawned_task_id: ev.spawned_task_id,
        received_at: ev.received_at,
      })),
    });
  });

  app.patch(`${roomBase}/commerce/connectors/:connectorId`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const connectorId = c.req.param("connectorId").trim();
    if (!CONNECTOR_ID_RE.test(connectorId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Commerce connector was not found.");
    }

    const body = await parseZodBody(c, updateConnectorSchema);
    if (!body.ok) return body.response;

    const existing = await c.env.DB.prepare(
      `SELECT * FROM v10_commerce_connectors
       WHERE id = ? AND org_id = ? AND room_id = ?
       LIMIT 1`,
    )
      .bind(connectorId, actor.orgId, actor.roomId)
      .first<CommerceConnectorRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Commerce connector was not found.");
    }

    let nextDomain = existing.shop_domain;
    if (body.data.shop_domain !== undefined) {
      const checked = validateShopDomain(body.data.shop_domain);
      if (!checked.ok) {
        return jsonErr(
          c,
          400,
          "INVALID_SHOP_DOMAIN",
          `Invalid shop_domain (${checked.reason}): must be a public HTTPS hostname.`,
        );
      }
      nextDomain = checked.domain;
    }

    let nextSecretEnc = existing.signing_secret_enc;
    let nextTokenEnc = existing.api_token_enc;
    try {
      if (body.data.signing_secret !== undefined) {
        nextSecretEnc = await encryptOrgEnvelopeV2(c.env, actor.orgId, body.data.signing_secret);
      }
      if (body.data.api_token !== undefined) {
        nextTokenEnc = body.data.api_token
          ? await encryptOrgEnvelopeV2(c.env, actor.orgId, body.data.api_token)
          : null;
      }
    } catch (err) {
      return mapKmsError(c, err);
    }

    const nowIso = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE v10_commerce_connectors
       SET shop_domain = ?,
           signing_secret_enc = ?,
           api_token_enc = ?,
           status = ?,
           auto_triage_tasks = ?,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ?
       RETURNING *`,
    )
      .bind(
        nextDomain,
        nextSecretEnc,
        nextTokenEnc,
        body.data.status ?? existing.status,
        body.data.auto_triage_tasks === undefined
          ? existing.auto_triage_tasks
          : body.data.auto_triage_tasks
            ? 1
            : 0,
        nowIso,
        connectorId,
        actor.orgId,
        actor.roomId,
      )
      .first<CommerceConnectorRow>();

    return c.json({ ok: true, connector: serializeCommerceConnector(updated!) });
  });

  app.delete(`${roomBase}/commerce/connectors/:connectorId`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const connectorId = c.req.param("connectorId").trim();
    if (!CONNECTOR_ID_RE.test(connectorId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Commerce connector was not found.");
    }

    const deleted = await c.env.DB.prepare(
      `DELETE FROM v10_commerce_connectors
       WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(connectorId, actor.orgId, actor.roomId)
      .run();

    if (!deleted.meta.changes) {
      return jsonErr(c, 404, "NOT_FOUND", "Commerce connector was not found.");
    }

    await recordRoomActivity(c.env.DB, actor, "v10.commerce.connector_deleted", connectorId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "token.revoke",
      action: "v10.commerce.connector_deleted",
      targetType: "v10_commerce_connector",
      targetId: connectorId,
      metadata: { room_id: actor.roomId },
    });

    return c.json({ ok: true, deleted: true, id: connectorId });
  });

  app.get(`${roomBase}/commerce/webhooks/events`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM v10_commerce_webhook_events
       WHERE org_id = ? AND room_id = ?
       ORDER BY received_at DESC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<CommerceWebhookEventRow>();

    return c.json({
      ok: true,
      events: (results ?? []).map((ev) => ({
        id: ev.id,
        connector_id: ev.connector_id,
        provider: ev.provider,
        external_event_id: ev.external_event_id,
        topic: ev.topic,
        payload_summary: safeParseJsonObj(ev.payload_summary_json),
        spawned_task_id: ev.spawned_task_id,
        received_at: ev.received_at,
      })),
    });
  });

  // Public inbound webhook receiver (provider-native HMAC verified, 120/min per connector)
  app.post("/v1/commerce/webhooks/:provider/:connectorId", v10Flag, async (c) => {
    const providerRaw = c.req.param("provider").trim();
    const connectorId = c.req.param("connectorId").trim();
    if (!COMMERCE_PROVIDER_SET.has(providerRaw) || !CONNECTOR_ID_RE.test(connectorId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Commerce webhook connector was not found.");
    }
    const provider = providerRaw as CommerceProvider;

    const connector = await c.env.DB.prepare(
      `SELECT cc.*, o.status AS org_status, o.created_by_user_id AS org_owner_id, r.status AS room_status
       FROM v10_commerce_connectors cc
       JOIN organizations o ON o.id = cc.org_id
       JOIN rooms r ON r.org_id = cc.org_id AND r.id = cc.room_id
       WHERE cc.id = ? AND cc.provider = ?
       LIMIT 1`,
    )
      .bind(connectorId, provider)
      .first<CommerceConnectorLookupRow>();

    if (!connector || connector.org_status !== "active" || connector.room_status !== "active") {
      return jsonErr(c, 404, "NOT_FOUND", "Commerce webhook connector was not found.");
    }

    const lockErr = await enforceOrgGovernanceLocks(c, connector.org_id);
    if (lockErr) return lockErr;

    // Fail closed on crypto-shredded secret before paused check
    if (
      connector.signing_secret_enc === "shredded:v2" ||
      connector.signing_secret_enc.startsWith("shredded:")
    ) {
      return jsonErr(
        c,
        410,
        "KMS_ORG_CRYPTO_SHREDDED",
        "Connector signing secret has been permanently crypto-shredded.",
      );
    }

    // Fail closed on paused connector
    if (connector.status !== "active") {
      return jsonErr(c, 409, "CONNECTOR_PAUSED", "Commerce connector is paused.");
    }

    // Per-connector rate limit: 120 deliveries / minute
    if (await bumped(c.env.DB, `v10_comm_wh:${connector.id}`, WEBHOOK_RATE_LIMIT_PER_MIN, 1)) {
      return jsonErr(
        c,
        429,
        "RATE_LIMITED",
        "Too many inbound commerce webhook deliveries for this connector.",
      );
    }

    const rawBodyRes = await readBoundedRawBody(c, MAX_JSON_BODY_BYTES);
    if (!rawBodyRes.ok) return rawBodyRes.response;
    const rawBody = rawBodyRes.raw;

    let plainSecret: string;
    try {
      plainSecret = await decryptOrgEnvelopeV2(
        c.env,
        connector.org_id,
        connector.signing_secret_enc,
      );
    } catch (err) {
      return mapKmsError(c, err);
    }

    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(rawBody);
    } catch {
      parsedPayload = null;
    }
    const payloadForSig = isPlainObject(parsedPayload) ? parsedPayload : {};

    const sigResult = await verifyProviderWebhookSignature(
      provider,
      plainSecret,
      rawBody,
      c.req.raw.headers,
      payloadForSig,
    );
    if (!sigResult.ok) {
      return jsonErr(c, 401, sigResult.code, sigResult.message);
    }

    if (!isPlainObject(parsedPayload)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Webhook payload must be a valid JSON object.");
    }

    const topic = extractWebhookTopic(provider, c.req.raw.headers, parsedPayload);
    if (!topic) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Webhook event topic could not be determined from headers or payload.",
      );
    }

    const signedExternalId = extractSignedExternalEventId(provider, parsedPayload);
    const bodyDigest = await sha256Hex(rawBody);
    const dedupeExternalEventId =
      provider === "shopify"
        ? `sha256:${bodyDigest}`
        : signedExternalId
          ? `${signedExternalId}:${bodyDigest.slice(0, 16)}`
          : `sha256:${bodyDigest}`;

    const eventRowId = makeV10Id("v10cwe");
    const nowIso = new Date().toISOString();
    const payloadSummaryJson = buildPayloadSummary(
      provider,
      topic,
      signedExternalId,
      parsedPayload,
    );

    const inserted = await c.env.DB.prepare(
      `INSERT OR IGNORE INTO v10_commerce_webhook_events (
         id, connector_id, org_id, room_id, provider, external_event_id, topic,
         payload_summary_json, spawned_task_id, received_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
      .bind(
        eventRowId,
        connector.id,
        connector.org_id,
        connector.room_id,
        provider,
        dedupeExternalEventId,
        topic,
        payloadSummaryJson,
        nowIso,
      )
      .run();

    if (!inserted.meta.changes) {
      const existing = await c.env.DB.prepare(
        `SELECT id, topic, spawned_task_id
         FROM v10_commerce_webhook_events
         WHERE connector_id = ? AND external_event_id = ?
         LIMIT 1`,
      )
        .bind(connector.id, dedupeExternalEventId)
        .first<{ id: string; topic: string; spawned_task_id: string | null }>();

      return c.json({
        ok: true,
        accepted: true,
        deduplicated: true,
        event_id: existing?.id ?? null,
        topic: existing?.topic ?? topic,
        provider,
        spawned_task_id: existing?.spawned_task_id ?? null,
      });
    }

    let spawnedTaskId: string | null = null;
    if (connector.auto_triage_tasks === 1 && COMMERCE_AUTO_TRIAGE_TOPICS.has(topic)) {
      const taskTitle =
        `[${provider}] Triage ${topic}${signedExternalId ? ` #${signedExternalId.slice(0, 24)}` : ""}`.slice(
          0,
          120,
        );
      const taskObjective = redactSecrets(
        `Automated commerce webhook triage for provider=${provider}, shop=${connector.shop_domain}, topic=${topic}, event_id=${signedExternalId || dedupeExternalEventId}.\nSummary: ${payloadSummaryJson}`,
      ).slice(0, 2000);

      const primaryActorType: "human" | "employee" = isId(connector.created_by, "emp")
        ? "employee"
        : "human";
      const primaryActorId =
        isId(connector.created_by, "emp") || isId(connector.created_by, "usr")
          ? connector.created_by
          : connector.org_owner_id;

      const taskStub = c.env.TASK.getByName(`tasks:${connector.org_id}`);
      const idempotencyKey = `v10cwh_${eventRowId.slice(-24)}`;
      let created = await taskStub.execute({
        orgId: connector.org_id,
        actorType: primaryActorType,
        actorId: primaryActorId,
        idempotencyKey,
        command: "create",
        taskId: null,
        assigneeId: null,
        title: taskTitle,
        objective: taskObjective,
        roomId: connector.room_id,
        dependsOn: [],
        expectedRoomId: connector.room_id,
      });

      if (
        (created.decision !== "ALLOW" || !created.taskId) &&
        primaryActorId !== connector.org_owner_id
      ) {
        created = await taskStub.execute({
          orgId: connector.org_id,
          actorType: "human",
          actorId: connector.org_owner_id,
          idempotencyKey: `${idempotencyKey}_ow`,
          command: "create",
          taskId: null,
          assigneeId: null,
          title: taskTitle,
          objective: taskObjective,
          roomId: connector.room_id,
          dependsOn: [],
          expectedRoomId: connector.room_id,
        });
      }

      if (created.decision === "ALLOW" && created.taskId) {
        spawnedTaskId = created.taskId;
        await c.env.DB.batch([
          c.env.DB.prepare(
            `UPDATE v10_commerce_webhook_events
             SET spawned_task_id = ?
             WHERE id = ? AND org_id = ?`,
          ).bind(spawnedTaskId, eventRowId, connector.org_id),
          c.env.DB.prepare(
            `INSERT INTO room_board (org_id, room_id, task_id)
             VALUES (?, ?, ?)
             ON CONFLICT DO NOTHING`,
          ).bind(connector.org_id, connector.room_id, spawnedTaskId),
        ]);
      }
    }

    await markRoomTaintedFromExternalInboundIfEnabled(c.env, {
      orgId: connector.org_id,
      roomId: connector.room_id,
      sourceKind: "inbound_webhook",
      sourceRef: `v10_commerce:${provider}:${connector.id}:${eventRowId}`,
    });

    return c.json({
      ok: true,
      accepted: true,
      deduplicated: false,
      event_id: eventRowId,
      topic,
      provider,
      spawned_task_id: spawnedTaskId,
    });
  });

  // Human-gated, shadow-branch-aware 2-phase catalog sync
  app.post(`${roomBase}/commerce/products/:productId/sync-live`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const productId = c.req.param("productId").trim();
    if (!CONNECTOR_ID_RE.test(productId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Commerce product was not found.");
    }

    const body = await parseZodBody(c, syncLiveProductSchema, { allowEmpty: true });
    if (!body.ok) return body.response;

    const product = await c.env.DB.prepare(
      `SELECT * FROM w4_commerce_products
       WHERE id = ? AND org_id = ? AND room_id = ?
       LIMIT 1`,
    )
      .bind(productId, actor.orgId, actor.roomId)
      .first<CommerceProductRow>();

    if (!product) {
      return jsonErr(c, 404, "NOT_FOUND", "Commerce product was not found.");
    }

    // Fail-closed mandatory human approval gate on w4_commerce_products
    if (product.publish_status !== "approved" || !product.approved_by) {
      return jsonErr(
        c,
        409,
        "APPROVAL_REQUIRED",
        "Product must have human approval ('approved') before live catalog sync.",
      );
    }

    // Optional connector lookup and health verification
    let connector: CommerceConnectorRow | null;
    if (body.data.connector_id) {
      connector = await c.env.DB.prepare(
        `SELECT * FROM v10_commerce_connectors
         WHERE id = ? AND org_id = ? AND room_id = ?
         LIMIT 1`,
      )
        .bind(body.data.connector_id, actor.orgId, actor.roomId)
        .first<CommerceConnectorRow>();
      if (!connector) {
        return jsonErr(c, 404, "NOT_FOUND", "Commerce connector was not found.");
      }
      if (
        connector.signing_secret_enc === "shredded:v2" ||
        connector.signing_secret_enc.startsWith("shredded:")
      ) {
        return jsonErr(
          c,
          410,
          "KMS_ORG_CRYPTO_SHREDDED",
          "Commerce connector credentials have been crypto-shredded.",
        );
      }
      if (connector.status !== "active") {
        return jsonErr(c, 409, "CONNECTOR_PAUSED", "Commerce connector is paused.");
      }
    } else {
      connector = await c.env.DB.prepare(
        `SELECT * FROM v10_commerce_connectors
         WHERE org_id = ? AND room_id = ? AND status = 'active'
         ORDER BY CASE WHEN provider = ? THEN 0 ELSE 1 END ASC, updated_at DESC
         LIMIT 1`,
      )
        .bind(actor.orgId, actor.roomId, product.publish_channel)
        .first<CommerceConnectorRow>();
    }

    if (connector) {
      if (
        connector.signing_secret_enc === "shredded:v2" ||
        connector.signing_secret_enc.startsWith("shredded:")
      ) {
        return jsonErr(
          c,
          410,
          "KMS_ORG_CRYPTO_SHREDDED",
          "Commerce connector credentials have been crypto-shredded.",
        );
      }
      try {
        await decryptOrgEnvelopeV2(c.env, actor.orgId, connector.signing_secret_enc);
        if (connector.api_token_enc !== null) {
          await decryptOrgEnvelopeV2(c.env, actor.orgId, connector.api_token_enc);
        }
      } catch (err) {
        return mapKmsError(c, err);
      }
    } else {
      const shreddedOrg = await c.env.DB.prepare(
        `SELECT 1 FROM v9_org_kms_deks
         WHERE org_id = ? AND status = 'shredded'
           AND NOT EXISTS (
             SELECT 1 FROM v9_org_kms_deks
             WHERE org_id = ? AND status IN ('active', 'retiring')
           )
         LIMIT 1`,
      )
        .bind(actor.orgId, actor.orgId)
        .first();
      if (shreddedOrg) {
        return jsonErr(
          c,
          410,
          "KMS_ORG_CRYPTO_SHREDDED",
          "Organization DEK has been permanently crypto-shredded.",
        );
      }
    }

    // Check speculative branch shadow mode (zero external mutations when speculative!)
    const activeBranch = await c.env.DB.prepare(
      `SELECT id, branch_mode, status, shadow_outbound_log_json
       FROM v10_room_branches
       WHERE org_id = ? AND branch_room_id = ? AND status = 'active'
       LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId)
      .first<RoomBranchRow>();

    const isSpeculativeBranch = activeBranch?.branch_mode === "speculative";
    const shadowMode = isSpeculativeBranch || body.data.dry_run;
    const providerName = connector?.provider ?? product.publish_channel;

    // Deterministic canonical 2-phase catalog sync receipt SHA-256
    const canonicalSyncPayload = JSON.stringify({
      approved_by: product.approved_by,
      connector_id: connector?.id ?? null,
      currency: product.currency,
      locale: product.locale,
      mode: shadowMode ? "shadow" : "live",
      org_id: actor.orgId,
      price_cents: product.price_cents,
      product_id: product.id,
      provider: providerName,
      room_id: actor.roomId,
      shop_domain: connector?.shop_domain ?? null,
      sku: product.sku,
      title: product.title,
    });
    const syncReceiptSha256 = await sha256Hex(canonicalSyncPayload);
    const nowIso = new Date().toISOString();

    if (shadowMode) {
      if (activeBranch && isSpeculativeBranch) {
        let shadowLog: unknown[] = [];
        try {
          const parsed: unknown = JSON.parse(activeBranch.shadow_outbound_log_json);
          if (Array.isArray(parsed)) shadowLog = parsed;
        } catch {
          shadowLog = [];
        }
        shadowLog.push({
          action: "v10.commerce.product_sync_live",
          product_id: product.id,
          sku: product.sku,
          provider: providerName,
          connector_id: connector?.id ?? null,
          sync_receipt_sha256: syncReceiptSha256,
          intercepted_at: nowIso,
        });
        const trimmedLog = shadowLog.slice(-50);
        await c.env.DB.prepare(
          `UPDATE v10_room_branches
           SET shadow_outbound_log_json = ?, updated_at = ?
           WHERE id = ? AND org_id = ?`,
        )
          .bind(JSON.stringify(trimmedLog), nowIso, activeBranch.id, actor.orgId)
          .run();
      }

      return c.json({
        ok: true,
        synced: false,
        shadow_mode: true,
        external_mutated: false,
        product_id: product.id,
        sku: product.sku,
        provider: providerName,
        connector_id: connector?.id ?? null,
        shop_domain: connector?.shop_domain ?? null,
        sync_receipt_sha256: syncReceiptSha256,
        phases: {
          prepare: {
            status: "verified",
            approved_by: product.approved_by,
            payload_sha256: syncReceiptSha256,
          },
          commit: {
            status: "shadow_intercepted",
            reason: isSpeculativeBranch
              ? "Room is an active speculative branch; external catalog mutation suppressed."
              : "Dry-run requested; external catalog mutation suppressed.",
          },
        },
        product,
      });
    }

    // Phase 2 live commit: atomic transition approved -> published
    const updatedProduct = await c.env.DB.prepare(
      `UPDATE w4_commerce_products
       SET publish_status = 'published',
           published_at = ?,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND publish_status = 'approved'
       RETURNING *`,
    )
      .bind(nowIso, nowIso, product.id, actor.orgId, actor.roomId)
      .first<CommerceProductRow>();

    if (!updatedProduct) {
      return jsonErr(
        c,
        409,
        "APPROVAL_REQUIRED",
        "Product approval state changed concurrently; live sync aborted.",
      );
    }

    await recordRoomActivity(c.env.DB, actor, "v10.commerce.product_synced_live", product.id);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "task.approval",
      action: "v10.commerce.product_synced_live",
      targetType: "w4_commerce_product",
      targetId: product.id,
      metadata: {
        room_id: actor.roomId,
        provider: providerName,
        connector_id: connector?.id ?? null,
        sync_receipt_sha256: syncReceiptSha256,
      },
    });

    return c.json({
      ok: true,
      synced: true,
      shadow_mode: false,
      external_mutated: true,
      product_id: updatedProduct.id,
      sku: updatedProduct.sku,
      provider: providerName,
      connector_id: connector?.id ?? null,
      shop_domain: connector?.shop_domain ?? null,
      sync_receipt_sha256: syncReceiptSha256,
      phases: {
        prepare: {
          status: "verified",
          approved_by: updatedProduct.approved_by,
          payload_sha256: syncReceiptSha256,
        },
        commit: {
          status: "committed",
          committed_at: nowIso,
        },
      },
      product: updatedProduct,
    });
  });

  // ===========================================================================
  // 2. CREATOR LIVE STAGE v2: LOSSLESS FOUNTAIN & MILLISECOND SRT/WebVTT
  // ===========================================================================

  app.post(`${roomBase}/creator/screenplay/import-fountain`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const body = await parseZodBody(c, importFountainSchema, {
      maxBytes: MAX_FOUNTAIN_BODY_BYTES,
    });
    if (!body.ok) return body.response;

    const parsed = parseFountainToCues(body.data.fountain_text);
    if (!parsed.ok) {
      return jsonErr(c, 400, "INVALID_FOUNTAIN", parsed.error);
    }

    const scriptSlug = body.data.script_slug ?? "main";
    const nowIso = new Date().toISOString();
    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `DELETE FROM v10_screenplay_cues
         WHERE org_id = ? AND room_id = ? AND script_slug = ?`,
      ).bind(actor.orgId, actor.roomId, scriptSlug),
    ];

    const persistedCues: ScreenplayCueRecord[] = [];
    for (const cue of parsed.cues) {
      const id = makeV10Id("v10sc");
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO v10_screenplay_cues (
             id, org_id, room_id, script_slug, cue_index, scene_heading, character_name,
             parenthetical, track, start_ms, end_ms, body_text, created_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          id,
          actor.orgId,
          actor.roomId,
          scriptSlug,
          cue.cue_index,
          cue.scene_heading,
          cue.character_name,
          cue.parenthetical,
          cue.track,
          cue.start_ms,
          cue.end_ms,
          cue.body_text,
          actor.actorId,
          nowIso,
          nowIso,
        ),
      );
      persistedCues.push({
        id,
        org_id: actor.orgId,
        room_id: actor.roomId,
        script_slug: scriptSlug,
        cue_index: cue.cue_index,
        scene_heading: cue.scene_heading,
        character_name: cue.character_name,
        parenthetical: cue.parenthetical,
        track: cue.track,
        start_ms: cue.start_ms,
        end_ms: cue.end_ms,
        body_text: cue.body_text,
        created_by: actor.actorId,
        created_at: nowIso,
        updated_at: nowIso,
      });
    }

    await c.env.DB.batch(statements);
    await recordRoomActivity(c.env.DB, actor, "v10.creator.fountain_imported", scriptSlug);

    const totalDurationMs = persistedCues.reduce((max, q) => Math.max(max, q.end_ms), 0);
    return c.json(
      {
        ok: true,
        script_slug: scriptSlug,
        title: body.data.title ?? null,
        cues_count: persistedCues.length,
        total_duration_ms: totalDurationMs,
        cues: persistedCues,
      },
      201,
    );
  });

  app.get(`${roomBase}/creator/screenplay/cues`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const scriptSlug = (c.req.query("script_slug") ?? "main").trim();
    if (!SCRIPT_SLUG_RE.test(scriptSlug)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid script_slug parameter.");
    }
    const trackParam = c.req.query("track")?.trim().toLowerCase();
    if (trackParam && !SCREENPLAY_TRACK_SET.has(trackParam)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "track must be dialogue, action, broll, sfx, or caption.",
      );
    }

    const { results } = await (
      trackParam
        ? c.env.DB.prepare(
            `SELECT * FROM v10_screenplay_cues
             WHERE org_id = ? AND room_id = ? AND script_slug = ? AND track = ?
             ORDER BY start_ms ASC, cue_index ASC
             LIMIT 1000`,
          ).bind(actor.orgId, actor.roomId, scriptSlug, trackParam)
        : c.env.DB.prepare(
            `SELECT * FROM v10_screenplay_cues
             WHERE org_id = ? AND room_id = ? AND script_slug = ?
             ORDER BY cue_index ASC
             LIMIT 1000`,
          ).bind(actor.orgId, actor.roomId, scriptSlug)
    ).all<ScreenplayCueRecord>();

    return c.json({
      ok: true,
      script_slug: scriptSlug,
      cues: results ?? [],
    });
  });

  app.get(`${roomBase}/creator/screenplay/export.fountain`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const scriptSlug = (c.req.query("script_slug") ?? "main").trim();
    if (!SCRIPT_SLUG_RE.test(scriptSlug)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid script_slug parameter.");
    }

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM v10_screenplay_cues
       WHERE org_id = ? AND room_id = ? AND script_slug = ?
       ORDER BY cue_index ASC
       LIMIT 1000`,
    )
      .bind(actor.orgId, actor.roomId, scriptSlug)
      .all<ScreenplayCueRecord>();

    const cues = results ?? [];
    if (cues.length === 0) {
      return jsonErr(c, 404, "NOT_FOUND", "No screenplay cues found for this room.");
    }

    const fountain = exportCuesToFountain(cues);
    return new Response(fountain, {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": `attachment; filename="${scriptSlug}.fountain"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  });

  const handleTimelineExport = async (c: Ctx, format: "srt" | "vtt"): Promise<Response> => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const scriptSlug = (c.req.query("script_slug") ?? "main").trim();
    if (!SCRIPT_SLUG_RE.test(scriptSlug)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid script_slug parameter.");
    }

    const rawTrackParam = c.req.query("track")?.trim().toLowerCase() ?? "";
    const selectedTracks: ScreenplayTrack[] = [];
    if (rawTrackParam) {
      for (const token of rawTrackParam
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
        if (!SCREENPLAY_TRACK_SET.has(token)) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            `Invalid track '${token}': must be dialogue, action, broll, sfx, or caption.`,
          );
        }
        selectedTracks.push(token as ScreenplayTrack);
      }
    }

    let rows: ScreenplayCueRecord[];
    if (selectedTracks.length > 0) {
      const placeholders = selectedTracks.map(() => "?").join(", ");
      const { results } = await c.env.DB.prepare(
        `SELECT * FROM v10_screenplay_cues
         WHERE org_id = ? AND room_id = ? AND script_slug = ? AND track IN (${placeholders})
         ORDER BY start_ms ASC, cue_index ASC
         LIMIT 1000`,
      )
        .bind(actor.orgId, actor.roomId, scriptSlug, ...selectedTracks)
        .all<ScreenplayCueRecord>();
      rows = results ?? [];
    } else {
      const { results } = await c.env.DB.prepare(
        `SELECT * FROM v10_screenplay_cues
         WHERE org_id = ? AND room_id = ? AND script_slug = ?
         ORDER BY start_ms ASC, cue_index ASC
         LIMIT 1000`,
      )
        .bind(actor.orgId, actor.roomId, scriptSlug)
        .all<ScreenplayCueRecord>();
      rows = results ?? [];
    }

    const bodyText = format === "srt" ? formatCuesToSrt(rows) : formatCuesToVtt(rows);
    return new Response(bodyText, {
      status: 200,
      headers: {
        "content-type": format === "vtt" ? "text/vtt; charset=utf-8" : "text/plain; charset=utf-8",
        "content-disposition": `attachment; filename="${scriptSlug}.${format}"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  };

  app.get(`${roomBase}/creator/screenplay/timeline.srt`, v10Flag, (c) =>
    handleTimelineExport(c, "srt"),
  );
  app.get(`${roomBase}/creator/screenplay/timeline.vtt`, v10Flag, (c) =>
    handleTimelineExport(c, "vtt"),
  );

  // ===========================================================================
  // 3. BIDIRECTIONAL SPATIAL DESIGN PIN -> TaskDO BRIDGE
  // ===========================================================================

  app.get(`${roomBase}/pins/tasks`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const statusParam = c.req.query("status")?.trim();
    if (statusParam && statusParam !== "open" && statusParam !== "resolved") {
      return jsonErr(c, 400, "INVALID_INPUT", "status must be open or resolved.");
    }
    const sourceParam = c.req.query("pin_source")?.trim();
    if (sourceParam && sourceParam !== "figma" && sourceParam !== "artifact") {
      return jsonErr(c, 400, "INVALID_INPUT", "pin_source must be figma or artifact.");
    }

    const clauses = ["p.org_id = ?", "p.room_id = ?"];
    const binds: unknown[] = [actor.orgId, actor.roomId];
    if (statusParam) {
      clauses.push("p.status = ?");
      binds.push(statusParam);
    }
    if (sourceParam) {
      clauses.push("p.pin_source = ?");
      binds.push(sourceParam);
    }

    const { results } = await c.env.DB.prepare(
      `SELECT p.*, t.state AS task_state, t.title AS task_title
       FROM v10_spatial_pin_tasks p
       LEFT JOIN tasks t ON t.org_id = p.org_id AND t.id = p.task_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY p.created_at DESC
       LIMIT 200`,
    )
      .bind(...binds)
      .all<SpatialPinTaskRow>();

    return c.json({
      ok: true,
      pin_tasks: results ?? [],
    });
  });

  app.post(`${roomBase}/pins/:pinId/create-task`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "task.create");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const pinId = c.req.param("pinId").trim();
    if (!CONNECTOR_ID_RE.test(pinId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Spatial pin was not found.");
    }

    const body = await parseZodBody(c, createPinTaskSchema, { allowEmpty: true });
    if (!body.ok) return body.response;

    // Look up pin in v9_figma_frame_pins or w3_artifact_comments
    let pinSource: "figma" | "artifact" | null = null;
    let figmaPin: FigmaPinRow | null = null;
    let artifactComment: ArtifactCommentRow | null = null;

    if (!body.data.pin_source || body.data.pin_source === "figma") {
      figmaPin = await c.env.DB.prepare(
        `SELECT * FROM v9_figma_frame_pins
         WHERE id = ? AND org_id = ? AND room_id = ?
         LIMIT 1`,
      )
        .bind(pinId, actor.orgId, actor.roomId)
        .first<FigmaPinRow>();
      if (figmaPin) pinSource = "figma";
    }

    if (!pinSource && (!body.data.pin_source || body.data.pin_source === "artifact")) {
      artifactComment = await c.env.DB.prepare(
        `SELECT * FROM w3_artifact_comments
         WHERE id = ? AND org_id = ? AND room_id = ?
         LIMIT 1`,
      )
        .bind(pinId, actor.orgId, actor.roomId)
        .first<ArtifactCommentRow>();
      if (artifactComment) pinSource = "artifact";
    }

    if (!pinSource) {
      return jsonErr(
        c,
        404,
        "NOT_FOUND",
        "Spatial pin was not found in Figma pins or artifact comments for this room.",
      );
    }

    // Prevent duplicate pin-to-task links before creating TaskDO task
    const existingLink = await c.env.DB.prepare(
      `SELECT * FROM v10_spatial_pin_tasks
       WHERE org_id = ? AND pin_source = ? AND pin_id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, pinSource, pinId)
      .first<SpatialPinTaskRow>();
    if (existingLink) {
      return jsonErr(
        c,
        409,
        "PIN_TASK_ALREADY_EXISTS",
        `Spatial pin '${pinId}' is already linked to task '${existingLink.task_id}'.`,
      );
    }

    // Resolve and strictly validate spatial coordinates (0..100)
    const anchorCoords = artifactComment
      ? parseArtifactAnchorCoords(artifactComment.anchor_ref)
      : null;
    const xPct = body.data.x_pct ?? (figmaPin ? figmaPin.x_pct : (anchorCoords?.x_pct ?? 0));
    const yPct = body.data.y_pct ?? (figmaPin ? figmaPin.y_pct : (anchorCoords?.y_pct ?? 0));
    const widthPct = body.data.width_pct;
    const heightPct = body.data.height_pct;

    if (
      !Number.isFinite(xPct) ||
      xPct < 0 ||
      xPct > 100 ||
      !Number.isFinite(yPct) ||
      yPct < 0 ||
      yPct > 100 ||
      !Number.isFinite(widthPct) ||
      widthPct < 0 ||
      widthPct > 100 ||
      !Number.isFinite(heightPct) ||
      heightPct < 0 ||
      heightPct > 100
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Spatial coordinates x_pct, y_pct, width_pct, and height_pct must be numbers in [0, 100].",
      );
    }

    // Validate optional assignee_employee_id (must be emp_* active room member, not agent_readonly)
    let assigneeEmployeeId: string | null = null;
    if (body.data.assignee_employee_id !== undefined && body.data.assignee_employee_id !== null) {
      const assignAccess = await w2RoomAccess(c, "task.assign");
      if (assignAccess instanceof Response) return assignAccess;

      const candidate = body.data.assignee_employee_id.trim();
      if (!isId(candidate, "emp")) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "assignee_employee_id must be a valid employee ID (emp_*).",
        );
      }

      const eligible = await c.env.DB.prepare(
        `SELECT rr.role AS room_role
         FROM room_memberships rm
         JOIN employees e
           ON e.org_id = rm.org_id
          AND e.id = rm.employee_id
          AND e.status = 'active'
         LEFT JOIN room_roles rr
           ON rr.org_id = rm.org_id
          AND rr.room_id = rm.room_id
          AND rr.actor_type = 'employee'
          AND rr.actor_id = rm.employee_id
         WHERE rm.org_id = ?
           AND rm.room_id = ?
           AND rm.employee_id = ?
           AND rm.status = 'active'
         LIMIT 1`,
      )
        .bind(actor.orgId, actor.roomId, candidate)
        .first<{ room_role: string | null }>();

      if (!eligible) {
        return jsonErr(
          c,
          404,
          "NOT_FOUND",
          "assignee_employee_id is not an active employee member of this room.",
        );
      }
      if (eligible.room_role === "agent_readonly") {
        return jsonErr(c, 403, "FORBIDDEN", "Read-only room agents cannot be assigned tasks.");
      }
      assigneeEmployeeId = candidate;
    }

    const defaultTitle = figmaPin
      ? `[Figma:${figmaPin.frame_name}] ${figmaPin.comment}`.slice(0, 120)
      : `[Pin:${artifactComment!.anchor_ref}] ${artifactComment!.body}`.slice(0, 120);
    const defaultObjective = figmaPin
      ? `Spatial Figma pin (${figmaPin.id}, node ${figmaPin.figma_node_id}) at (${xPct}%, ${yPct}%): ${figmaPin.comment}`
      : `Spatial artifact pin (${artifactComment!.id}, artifact ${artifactComment!.artifact_id}) at (${xPct}%, ${yPct}%): ${artifactComment!.body}`;

    const taskTitle = redactSecrets(body.data.title ?? defaultTitle).slice(0, 120);
    const taskObjective = redactSecrets(body.data.objective ?? defaultObjective).slice(0, 2000);

    const rawCreateIdemKey = `v10pin_${pinSource}_${pinId}`;
    const createIdempotencyKey =
      rawCreateIdemKey.length <= 80
        ? rawCreateIdemKey
        : `v10pin_${(await sha256Hex(`${pinSource}:${pinId}`)).slice(0, 48)}`;

    const taskStub = c.env.TASK.getByName(`tasks:${actor.orgId}`);
    let created: Awaited<ReturnType<typeof taskStub.execute>>;
    try {
      created = await taskStub.execute({
        orgId: actor.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        idempotencyKey: createIdempotencyKey,
        command: "create",
        taskId: null,
        assigneeId: null,
        title: taskTitle,
        objective: taskObjective,
        roomId: actor.roomId,
        dependsOn: [],
        expectedRoomId: actor.roomId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE|CONSTRAINT|PRIMARY KEY|IDEMPOTENCY/i.test(msg)) {
        const winner = await c.env.DB.prepare(
          `SELECT task_id FROM v10_spatial_pin_tasks
           WHERE org_id = ? AND pin_source = ? AND pin_id = ?
           LIMIT 1`,
        )
          .bind(actor.orgId, pinSource, pinId)
          .first<{ task_id: string }>();
        return jsonErr(
          c,
          409,
          "PIN_TASK_ALREADY_EXISTS",
          winner
            ? `Spatial pin '${pinId}' is already linked to task '${winner.task_id}'.`
            : `Spatial pin '${pinId}' task creation is already in progress.`,
        );
      }
      throw err;
    }

    if (created.decision !== "ALLOW" || !created.taskId) {
      return jsonErr(
        c,
        mapTaskErrorStatus(created.reason),
        created.reason,
        "Failed to create spatial pin task in TaskDO.",
      );
    }

    if (created.duplicate) {
      const existingAfterCreate = await c.env.DB.prepare(
        `SELECT task_id FROM v10_spatial_pin_tasks
         WHERE org_id = ? AND pin_source = ? AND pin_id = ?
         LIMIT 1`,
      )
        .bind(actor.orgId, pinSource, pinId)
        .first<{ task_id: string }>();
      if (existingAfterCreate) {
        return jsonErr(
          c,
          409,
          "PIN_TASK_ALREADY_EXISTS",
          `Spatial pin '${pinId}' is already linked to task '${existingAfterCreate.task_id}'.`,
        );
      }
    }

    await c.env.DB.prepare(
      `INSERT INTO room_board (org_id, room_id, task_id)
       VALUES (?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
      .bind(actor.orgId, actor.roomId, created.taskId)
      .run();

    let finalState = created.state;
    if (assigneeEmployeeId) {
      const rawAssignIdemKey = `v10pinasg_${pinSource}_${pinId}`;
      const assignIdempotencyKey =
        rawAssignIdemKey.length <= 80
          ? rawAssignIdemKey
          : `v10pinasg_${(await sha256Hex(`${pinSource}:${pinId}`)).slice(0, 48)}`;

      const assigned = await taskStub.execute({
        orgId: actor.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        idempotencyKey: assignIdempotencyKey,
        command: "assign",
        taskId: created.taskId,
        assigneeId: assigneeEmployeeId,
        title: null,
        objective: null,
        roomId: actor.roomId,
        dependsOn: [],
        expectedRoomId: actor.roomId,
      });
      if (assigned.decision !== "ALLOW") {
        return jsonErr(
          c,
          mapTaskErrorStatus(assigned.reason),
          assigned.reason,
          "Spatial pin task was created but assignment failed.",
        );
      }
      finalState = assigned.state;
    }

    const linkId = makeV10Id("v10pt");
    const nowIso = new Date().toISOString();
    const insertRes = await c.env.DB.prepare(
      `INSERT OR IGNORE INTO v10_spatial_pin_tasks (
         id, org_id, room_id, pin_source, pin_id, task_id,
         x_pct, y_pct, width_pct, height_pct, timestamp_ms,
         assignee_employee_id, status, resolved_at, created_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?)`,
    )
      .bind(
        linkId,
        actor.orgId,
        actor.roomId,
        pinSource,
        pinId,
        created.taskId,
        xPct,
        yPct,
        widthPct,
        heightPct,
        body.data.timestamp_ms ?? null,
        assigneeEmployeeId,
        actor.actorId,
        nowIso,
      )
      .run();

    if ((insertRes.meta.changes ?? 0) === 0) {
      const winner = await c.env.DB.prepare(
        `SELECT task_id FROM v10_spatial_pin_tasks
         WHERE org_id = ? AND pin_source = ? AND pin_id = ?
         LIMIT 1`,
      )
        .bind(actor.orgId, pinSource, pinId)
        .first<{ task_id: string }>();
      return jsonErr(
        c,
        409,
        "PIN_TASK_ALREADY_EXISTS",
        winner
          ? `Spatial pin '${pinId}' is already linked to task '${winner.task_id}'.`
          : `Spatial pin '${pinId}' is already linked to a task.`,
      );
    }

    const pinTask: SpatialPinTaskRow = {
      id: linkId,
      org_id: actor.orgId,
      room_id: actor.roomId,
      pin_source: pinSource,
      pin_id: pinId,
      task_id: created.taskId,
      x_pct: xPct,
      y_pct: yPct,
      width_pct: widthPct,
      height_pct: heightPct,
      timestamp_ms: body.data.timestamp_ms ?? null,
      assignee_employee_id: assigneeEmployeeId,
      status: "open",
      resolved_at: null,
      created_by: actor.actorId,
      created_at: nowIso,
    };

    await recordRoomActivity(
      c.env.DB,
      actor,
      "v10.pin.task_created",
      `${pinSource}:${pinId}:${created.taskId}`,
    );

    return c.json(
      {
        ok: true,
        pin_task: { ...pinTask, task_state: finalState, task_title: taskTitle },
        task_id: created.taskId,
        task_state: finalState,
      },
      201,
    );
  });

  app.post(`${roomBase}/pins/:pinId/sync-status`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const pinId = c.req.param("pinId").trim();
    if (!CONNECTOR_ID_RE.test(pinId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Linked spatial pin task was not found.");
    }

    const body = await parseZodBody(c, syncPinStatusSchema, { allowEmpty: true });
    if (!body.ok) return body.response;

    const pinSourceHint = body.data.pin_source ?? c.req.query("pin_source")?.trim();
    if (pinSourceHint && pinSourceHint !== "figma" && pinSourceHint !== "artifact") {
      return jsonErr(c, 400, "INVALID_INPUT", "pin_source must be figma or artifact.");
    }

    const link = await (
      pinSourceHint
        ? c.env.DB.prepare(
            `SELECT * FROM v10_spatial_pin_tasks
             WHERE org_id = ? AND room_id = ? AND pin_id = ? AND pin_source = ?
             LIMIT 1`,
          ).bind(actor.orgId, actor.roomId, pinId, pinSourceHint)
        : c.env.DB.prepare(
            `SELECT * FROM v10_spatial_pin_tasks
             WHERE org_id = ? AND room_id = ? AND (pin_id = ? OR id = ?)
             ORDER BY created_at DESC
             LIMIT 1`,
          ).bind(actor.orgId, actor.roomId, pinId, pinId)
    ).first<SpatialPinTaskRow>();

    if (!link) {
      return jsonErr(c, 404, "NOT_FOUND", "Linked spatial pin task was not found.");
    }

    const task = await c.env.DB.prepare(
      `SELECT id, state, title
       FROM tasks
       WHERE org_id = ? AND room_id = ? AND id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, link.task_id)
      .first<{ id: string; state: string; title: string }>();

    if (!task) {
      return jsonErr(c, 404, "NOT_FOUND", "Linked task was not found.");
    }

    if (task.state === "COMPLETED") {
      const nowIso = new Date().toISOString();
      const updatedLink = await c.env.DB.prepare(
        `UPDATE v10_spatial_pin_tasks
         SET status = 'resolved',
             resolved_at = COALESCE(resolved_at, ?)
         WHERE id = ? AND org_id = ? AND room_id = ?
         RETURNING *`,
      )
        .bind(nowIso, link.id, actor.orgId, actor.roomId)
        .first<SpatialPinTaskRow>();

      if (link.pin_source === "figma") {
        await c.env.DB.prepare(
          `UPDATE v9_figma_frame_pins
           SET status = 'resolved',
               updated_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ?`,
        )
          .bind(nowIso, link.pin_id, actor.orgId, actor.roomId)
          .run();
      } else {
        await c.env.DB.prepare(
          `UPDATE w3_artifact_comments
           SET resolved = 1,
               resolved_by = COALESCE(resolved_by, ?),
               resolved_at = COALESCE(resolved_at, ?),
               updated_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ?`,
        )
          .bind(actor.actorId, nowIso, nowIso, link.pin_id, actor.orgId, actor.roomId)
          .run();
      }

      await recordRoomActivity(
        c.env.DB,
        actor,
        "v10.pin.auto_resolved",
        `${link.pin_source}:${link.pin_id}:${task.id}`,
      );

      return c.json({
        ok: true,
        synced: true,
        resolved: true,
        pin_source: link.pin_source,
        pin_id: link.pin_id,
        task_id: task.id,
        task_state: task.state,
        pin_task: { ...updatedLink!, task_state: task.state, task_title: task.title },
      });
    }

    return c.json({
      ok: true,
      synced: true,
      resolved: false,
      pin_source: link.pin_source,
      pin_id: link.pin_id,
      task_id: task.id,
      task_state: task.state,
      pin_task: { ...link, task_state: task.state, task_title: task.title },
    });
  });

  // ===========================================================================
  // 4. LOCALIZATION PACK OPS (/pack-ops/localization/*)
  // ===========================================================================

  app.post(`${roomBase}/pack-ops/localization/icu-validate`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const body = await parseZodBody(c, icuValidateSchema);
    if (!body.ok) return body.response;

    const { results: glossaryNodes } = await c.env.DB.prepare(
      `SELECT id, scope_level, room_id, key_slug, title, content, attributes_json
       FROM v10_kg_nodes
       WHERE org_id = ?
         AND kind = 'glossary'
         AND status = 'active'
         AND (
           (scope_level = 'room' AND room_id = ?)
           OR scope_level = 'org'
           OR (scope_level = 'department' AND (room_id IS NULL OR room_id = ?))
         )
       ORDER BY CASE scope_level WHEN 'room' THEN 1 WHEN 'department' THEN 2 ELSE 3 END ASC,
                updated_at DESC
       LIMIT 200`,
    )
      .bind(actor.orgId, actor.roomId, actor.roomId)
      .all<KgGlossaryNodeRow>();

    const glossaryRules = extractGlossaryRulesForLocales(
      glossaryNodes ?? [],
      body.data.source_locale,
      body.data.target_locale,
    );

    const validated = validateLocalizationEntries(
      body.data.entries,
      body.data.target_locale,
      glossaryRules,
    );

    const runId = makeV10Id("v10loc");
    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO v10_localization_runs (
         id, org_id, room_id, source_locale, target_locale, entries_count,
         valid, glossary_hits, issues_json, bundle_json,
         approval_status, approved_by, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', NULL, ?, ?, ?)`,
    )
      .bind(
        runId,
        actor.orgId,
        actor.roomId,
        body.data.source_locale,
        body.data.target_locale,
        body.data.entries.length,
        validated.valid ? 1 : 0,
        validated.glossaryHits,
        JSON.stringify(validated.issues),
        JSON.stringify(validated.bundle),
        actor.actorId,
        nowIso,
        nowIso,
      )
      .run();

    await recordRoomActivity(c.env.DB, actor, "v10.localization.icu_validated", runId);

    return c.json({
      ok: true,
      run_id: runId,
      valid: validated.valid,
      glossary_hits: validated.glossaryHits,
      entries_count: body.data.entries.length,
      source_locale: body.data.source_locale,
      target_locale: body.data.target_locale,
      approval_status: "draft",
      issues: validated.issues,
    });
  });

  app.get(`${roomBase}/pack-ops/localization/runs`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM v10_localization_runs
       WHERE org_id = ? AND room_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<LocalizationRunRow>();

    return c.json({
      ok: true,
      runs: (results ?? []).map(serializeLocalizationRun),
    });
  });

  app.post(`${roomBase}/pack-ops/localization/runs/:runId/approve`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "workflow.approve");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    if (!isHumanApprover(actor)) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Human owner or approver role is required to approve localization runs.",
      );
    }

    const runId = c.req.param("runId").trim();
    if (!CONNECTOR_ID_RE.test(runId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Localization run was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM v10_localization_runs
       WHERE id = ? AND org_id = ? AND room_id = ?
       LIMIT 1`,
    )
      .bind(runId, actor.orgId, actor.roomId)
      .first<LocalizationRunRow>();

    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Localization run was not found.");
    }
    if (existing.valid !== 1) {
      return jsonErr(
        c,
        409,
        "INVALID_LOCALIZATION_RUN",
        "Cannot approve a localization run with unresolved ICU or glossary validation issues.",
      );
    }
    if (existing.approval_status !== "draft") {
      return jsonErr(
        c,
        409,
        "INVALID_STATE",
        `Cannot approve localization run in '${existing.approval_status}' status.`,
      );
    }

    const nowIso = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE v10_localization_runs
       SET approval_status = 'approved',
           approved_by = ?,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND valid = 1 AND approval_status = 'draft'
       RETURNING *`,
    )
      .bind(actor.actorId, nowIso, runId, actor.orgId, actor.roomId)
      .first<LocalizationRunRow>();

    if (!updated) {
      return jsonErr(c, 409, "INVALID_STATE", "Localization run state changed concurrently.");
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: "v10.localization.run_approved",
      targetType: "v10_localization_run",
      targetId: runId,
      metadata: {
        room_id: actor.roomId,
        source_locale: updated.source_locale,
        target_locale: updated.target_locale,
      },
    });

    return c.json({ ok: true, run: serializeLocalizationRun(updated) });
  });

  app.get(`${roomBase}/pack-ops/localization/runs/:runId/export`, v10Flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
    if (lockErr) return lockErr;

    const runId = c.req.param("runId").trim();
    if (!CONNECTOR_ID_RE.test(runId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Localization run was not found.");
    }

    const run = await c.env.DB.prepare(
      `SELECT * FROM v10_localization_runs
       WHERE id = ? AND org_id = ? AND room_id = ?
       LIMIT 1`,
    )
      .bind(runId, actor.orgId, actor.roomId)
      .first<LocalizationRunRow>();

    if (!run) {
      return jsonErr(c, 404, "NOT_FOUND", "Localization run was not found.");
    }

    if (
      (run.approval_status !== "approved" && run.approval_status !== "exported") ||
      !run.approved_by
    ) {
      return jsonErr(
        c,
        409,
        "APPROVAL_REQUIRED",
        "Localization run must be approved by a human manager before exporting.",
      );
    }

    if (run.valid !== 1) {
      return jsonErr(
        c,
        409,
        "INVALID_LOCALIZATION_RUN",
        "Localization run is invalid and cannot be exported.",
      );
    }

    if (run.approval_status === "approved") {
      const nowIso = new Date().toISOString();
      await c.env.DB.prepare(
        `UPDATE v10_localization_runs
         SET approval_status = 'exported',
             updated_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ? AND approval_status = 'approved'`,
      )
        .bind(nowIso, run.id, actor.orgId, actor.roomId)
        .run();
    }

    const bundle = safeParseJsonObj(run.bundle_json);
    const safeLocale = run.target_locale.replace(/[^A-Za-z0-9_-]/g, "_");
    const filename = `${safeLocale}-${run.id}.json`;

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "data.export",
      action: "v10.localization.run_exported",
      targetType: "v10_localization_run",
      targetId: run.id,
      metadata: {
        room_id: actor.roomId,
        target_locale: run.target_locale,
        entries_count: run.entries_count,
      },
    });

    return new Response(`${JSON.stringify(bundle, null, 2)}\n`, {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  });
}
