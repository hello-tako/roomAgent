import { isId, redactSecrets, sameSecret, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { randomHex } from "./gateway-auth";
import { configuredOrigin } from "./http-guard";
import { resolveHttpPrincipal } from "./http-principal";
import { limitedBody } from "./platform-control";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import * as w7TeamEnterpriseGrowth from "./w7-team-enterprise-growth";
import { resolveW7HumanRole } from "./w7-team-enterprise-growth";
import { hmacSha256Hex, timingSafeEqualHex } from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

type WebAuthnErrorStatus = 400 | 401 | 403 | 404 | 409;

export type WebAuthnActionScope =
  "approve_merge" | "risky_approval" | "governance" | "deletion_execute";

export type RedeemableWebAuthnActionScope = "approve_merge" | "risky_approval";

const WEBAUTHN_ACTION_SCOPES = new Set<string>([
  "approve_merge",
  "risky_approval",
  "governance",
  "deletion_execute",
]);

const ALLOWED_TRANSPORTS = new Set([
  "ble",
  "cable",
  "hybrid",
  "internal",
  "nfc",
  "smart-card",
  "usb",
]);

const CREDENTIAL_B64URL_RE = /^[A-Za-z0-9_-]{16,512}$/;
const CHALLENGE_ID_RE = /^wch_[0-9a-f]{32}$/;
const CREDENTIAL_ROW_ID_RE = /^wcred_[0-9a-f]{32}$/;
const RECEIPT_TOKEN_RE = /^wsrt_[0-9a-f]{48}$/;
const RP_ID_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const CHALLENGE_TTL_MS = 300_000;
const RECEIPT_TTL_MS = 300_000;
const MAX_WEBAUTHN_BODY_BYTES = 32_768;
const MAX_ATTESTATION_OBJECT_B64URL_CHARS = 16_384;
const MAX_CBOR_DEPTH = 8;
const MAX_CBOR_CONTAINER_ITEMS = 64;
const DEFAULT_RP_ID = "kumiro.dev";
const DEFAULT_CONSOLE_RUNTIME_URL = "https://console.kumiro.dev/app/runtime";
const LOCAL_DEV_ENVS = new Set(["local", "test", "development", "vitest"]);

const AUTH_DATA_FLAG_UP = 0x01;
const AUTH_DATA_FLAG_UV = 0x04;
const AUTH_DATA_FLAG_AT = 0x40;
const AUTH_DATA_FLAG_ED = 0x80;

const P256_SPKI_PREFIX = new Uint8Array([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
  0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
]);
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

function isDeployedEnv(envValue: string | undefined): boolean {
  const normalized = typeof envValue === "string" ? envValue.trim().toLowerCase() : "";
  return normalized.length > 0 && !LOCAL_DEV_ENVS.has(normalized);
}

function resolveConsoleRuntimeUrl(env?: Env): string {
  const origin = env ? configuredOrigin(env) : null;
  return origin ? `${origin}/app/runtime` : DEFAULT_CONSOLE_RUNTIME_URL;
}

export interface WebAuthnCredentialRow {
  id: string;
  org_id: string;
  user_id: string;
  credential_id_b64url: string;
  public_key_spki_b64: string;
  alg: number;
  sign_count: number;
  transports_json: string;
  label: string;
  status: "active" | "revoked";
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface WebAuthnPolicyRow {
  org_id: string;
  require_for_merge: number;
  require_for_risky_approval: number;
  require_for_critical_spend_cents: number;
  rp_id: string | null;
  updated_by: string;
  updated_at: string;
}

interface WebAuthnChallengeRow {
  id: string;
  org_id: string;
  user_id: string;
  ceremony: "registration" | "step_up";
  challenge_b64url: string;
  rp_id: string;
  action_scope: string | null;
  target_id: string | null;
  tx_digest_sha256: string | null;
  status: "pending" | "consumed" | "expired";
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
}

interface AuthenticatedHumanOrgActor {
  orgId: string;
  userId: string;
  isOwner: boolean;
  isAdminOrOwner: boolean;
}

export interface WebAuthnTxDigestInput {
  action_scope: string;
  org_id: string;
  payload_digest: string;
  target_id: string;
  user_id: string;
}

export type VerifyWebAuthnStepUpResult =
  | { ok: true; redeemedReceiptId: string | null }
  | {
      ok: false;
      status: 403;
      code: "STEP_UP_WEBAUTHN_REQUIRED" | "STEP_UP_RECEIPT_INVALID";
      message: string;
      tx_digest_sha256: string;
    };

function jsonErr(c: Ctx, status: WebAuthnErrorStatus, code: string, message: string): Response {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

/** Checks whether an organization is locked for abuse in w7_org_abuse_locks. */
export async function isWebAuthnOrgAbuseLocked(db: D1Database, orgId: string): Promise<boolean> {
  const exportedFn = (
    w7TeamEnterpriseGrowth as {
      isOrgAbuseLocked?: (database: D1Database, organizationId: string) => Promise<boolean>;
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

/**
 * Deterministic RFC 8785 JSON Canonicalization Scheme (JCS) serializer.
 * Sorts object property names lexicographically by UTF-16 code units and formats primitives per ES/RFC 8785.
 */
export function jcsCanonicalize(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("RFC 8785 JCS does not allow NaN or Infinity.");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => jcsCanonicalize(item === undefined ? null : item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${jcsCanonicalize(record[k])}`);
    return `{${parts.join(",")}}`;
  }
  throw new TypeError(`Unsupported JCS value type: ${typeof value}`);
}

/**
 * Computes RFC 9470 / RFC 8785 transaction digest:
 * SHA-256(JCS({ action_scope, org_id, payload_digest, target_id, user_id })).
 */
export async function computeWebAuthnTxDigest(input: WebAuthnTxDigestInput): Promise<string> {
  const canonical = jcsCanonicalize({
    action_scope: input.action_scope,
    org_id: input.org_id,
    payload_digest: input.payload_digest,
    target_id: input.target_id,
    user_id: input.user_id,
  });
  return sha256Hex(canonical);
}

/**
 * Computes deterministic payload digest for W2 risky action approvals:
 * SHA-256(`${action_kind}:${target}:${payload_json}:${nextStatus}`).
 */
export async function computeRiskyApprovalPayloadDigest(input: {
  actionKind?: string;
  action_kind?: string;
  target: string;
  payloadJson?: string;
  payload_json?: string;
  nextStatus?: string;
}): Promise<string>;
export async function computeRiskyApprovalPayloadDigest(
  actionKind: string,
  target: string,
  payloadJson: string,
  nextStatus?: string,
): Promise<string>;
export async function computeRiskyApprovalPayloadDigest(
  actionKindOrObj:
    | string
    | {
        actionKind?: string;
        action_kind?: string;
        target: string;
        payloadJson?: string;
        payload_json?: string;
        nextStatus?: string;
      },
  target?: string,
  payloadJson?: string,
  nextStatus: string = "approved",
): Promise<string> {
  if (typeof actionKindOrObj === "object" && actionKindOrObj !== null) {
    const kind = actionKindOrObj.actionKind ?? actionKindOrObj.action_kind ?? "";
    const json = actionKindOrObj.payloadJson ?? actionKindOrObj.payload_json ?? "{}";
    const decision = actionKindOrObj.nextStatus ?? "approved";
    return sha256Hex(`${kind}:${actionKindOrObj.target}:${json}:${decision}`);
  }
  return sha256Hex(`${actionKindOrObj}:${target ?? ""}:${payloadJson ?? "{}"}:${nextStatus}`);
}

/** Builds an HMAC-SHA256 signed Console deep-link URL for Slack/Telegram passkey step-up prompts. */
export async function buildSignedPasskeyDeepLink(
  secret: string,
  params: {
    orgId: string;
    roomId: string;
    approvalId: string;
    deciderUserId: string;
    timestampSec?: number;
  },
  env?: Env,
): Promise<string> {
  const ts = String(params.timestampSec ?? Math.floor(Date.now() / 1000));
  const message = `webauthn_deeplink:${params.orgId}:${params.roomId}:${params.approvalId}:${params.deciderUserId}:${ts}`;
  const sig = await hmacSha256Hex(secret, message);
  const runtimeUrl = resolveConsoleRuntimeUrl(env);
  return (
    `${runtimeUrl}?tab=cost` +
    `&approval_id=${encodeURIComponent(params.approvalId)}` +
    `&org_id=${encodeURIComponent(params.orgId)}` +
    `&room_id=${encodeURIComponent(params.roomId)}` +
    `&ts=${encodeURIComponent(ts)}` +
    `&sig=${sig}`
  );
}

/** Verifies an HMAC-SHA256 signed Console passkey step-up deep-link URL. */
export async function verifySignedPasskeyDeepLink(
  secret: string,
  deepLinkUrl: string,
  expected: {
    orgId: string;
    roomId: string;
    approvalId: string;
    deciderUserId: string;
    maxSkewSec?: number;
    nowSec?: number;
  },
  env?: Env,
): Promise<boolean> {
  try {
    const parsed = new URL(deepLinkUrl);
    if (`${parsed.origin}${parsed.pathname}` !== resolveConsoleRuntimeUrl(env)) return false;
    if (parsed.searchParams.get("tab") !== "cost") return false;
    if (parsed.searchParams.get("approval_id") !== expected.approvalId) return false;
    if (parsed.searchParams.get("org_id") !== expected.orgId) return false;
    if (parsed.searchParams.get("room_id") !== expected.roomId) return false;
    const tsRaw = parsed.searchParams.get("ts") ?? "";
    const sig = (parsed.searchParams.get("sig") ?? "").toLowerCase();
    if (!/^\d{10,12}$/.test(tsRaw) || !/^[0-9a-f]{64}$/.test(sig)) return false;
    const ts = Number(tsRaw);
    const nowSec = expected.nowSec ?? Math.floor(Date.now() / 1000);
    const maxSkew = expected.maxSkewSec ?? 300;
    if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > maxSkew) return false;
    const message = `webauthn_deeplink:${expected.orgId}:${expected.roomId}:${expected.approvalId}:${expected.deciderUserId}:${tsRaw}`;
    const expectedSig = await hmacSha256Hex(secret, message);
    return timingSafeEqualHex(expectedSig, sig);
  } catch {
    return false;
  }
}

export function encodeBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin);
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

export function decodeBase64Url(input: string): Uint8Array | null {
  if (typeof input !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(input)) {
    return null;
  }
  const stripped = input.replace(/=+$/g, "");
  if (stripped.length === 0 || stripped.length % 4 === 1) {
    return null;
  }
  const b64 = stripped.replaceAll("-", "+").replaceAll("_", "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function decodeBase64OrUrl(input: string): Uint8Array | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z0-9_-]+={0,2}$/.test(trimmed)) {
    return decodeBase64Url(trimmed);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 === 1) {
    return null;
  }
  const stripped = trimmed.replace(/=+$/g, "");
  if (stripped.length === 0 || stripped.length % 4 === 1) {
    return null;
  }
  const padded = stripped + "=".repeat((4 - (stripped.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function encodeDerUnsignedInt(raw: Uint8Array): Uint8Array {
  let start = 0;
  while (start < raw.length - 1 && raw[start] === 0) {
    start += 1;
  }
  const trimmed = raw.subarray(start);
  const needsLeadingZero = ((trimmed[0] ?? 0) & 0x80) !== 0;
  const contentLen = trimmed.length + (needsLeadingZero ? 1 : 0);
  const out = new Uint8Array(2 + contentLen);
  out[0] = 0x02;
  out[1] = contentLen;
  if (needsLeadingZero) {
    out[2] = 0x00;
    out.set(trimmed, 3);
  } else {
    out.set(trimmed, 2);
  }
  return out;
}

/** Converts a 64-byte IEEE P1363 ECDSA P-256 signature (r || s) into canonical ASN.1 DER. */
export function ecdsaP1363ToDer(p1363: Uint8Array): Uint8Array {
  if (p1363.length !== 64) {
    throw new RangeError("ECDSA P-256 IEEE P1363 signature must be 64 bytes.");
  }
  const rDer = encodeDerUnsignedInt(p1363.subarray(0, 32));
  const sDer = encodeDerUnsignedInt(p1363.subarray(32, 64));
  const out = new Uint8Array(2 + rDer.length + sDer.length);
  out[0] = 0x30;
  out[1] = rDer.length + sDer.length;
  out.set(rDer, 2);
  out.set(sDer, 2 + rDer.length);
  return out;
}

function readDerUnsignedInt32(
  buf: Uint8Array,
  offset: number,
): { value32: Uint8Array; nextOffset: number } | null {
  if (offset + 2 > buf.length || buf[offset] !== 0x02) {
    return null;
  }
  const intLen = buf[offset + 1] ?? 0;
  if (intLen < 1 || intLen > 33 || offset + 2 + intLen > buf.length) {
    return null;
  }
  const slice = buf.subarray(offset + 2, offset + 2 + intLen);
  if (((slice[0] ?? 0) & 0x80) !== 0) {
    return null;
  }
  if (slice.length > 1 && slice[0] === 0x00 && ((slice[1] ?? 0) & 0x80) === 0) {
    return null;
  }
  const mag = slice.length > 1 && slice[0] === 0x00 ? slice.subarray(1) : slice;
  if (mag.length > 32) {
    return null;
  }
  let nonZero = 0;
  for (const b of mag) {
    nonZero |= b;
  }
  if (nonZero === 0) {
    return null;
  }
  const value32 = new Uint8Array(32);
  value32.set(mag, 32 - mag.length);
  return { value32, nextOffset: offset + 2 + intLen };
}

/** Parses an ASN.1 DER ECDSA P-256 signature (SEQUENCE { INTEGER r, INTEGER s }) into 64-byte IEEE P1363. */
export function ecdsaDerToP1363(der: Uint8Array): Uint8Array | null {
  if (der.length < 8 || der.length > 72 || der[0] !== 0x30) {
    return null;
  }
  const seqLen = der[1] ?? 0;
  if ((seqLen & 0x80) !== 0 || seqLen + 2 !== der.length) {
    return null;
  }
  const r = readDerUnsignedInt32(der, 2);
  if (!r) return null;
  const s = readDerUnsignedInt32(der, r.nextOffset);
  if (!s || s.nextOffset !== der.length) return null;
  const out = new Uint8Array(64);
  out.set(r.value32, 0);
  out.set(s.value32, 32);
  return out;
}

async function importWebAuthnVerifyKey(
  spkiBytes: Uint8Array,
  alg: number,
): Promise<CryptoKey | null> {
  const spkiBuffer = spkiBytes.buffer.slice(
    spkiBytes.byteOffset,
    spkiBytes.byteOffset + spkiBytes.byteLength,
  ) as ArrayBuffer;
  try {
    if (alg === -7) {
      return await crypto.subtle.importKey(
        "spki",
        spkiBuffer,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
    }
    if (alg === -8) {
      return await crypto.subtle.importKey("spki", spkiBuffer, { name: "Ed25519" }, false, [
        "verify",
      ]);
    }
  } catch {
    return null;
  }
  return null;
}

async function verifyWebAuthnSignature(
  cryptoKey: CryptoKey,
  alg: number,
  signatureBytes: Uint8Array,
  authenticatorDataBytes: Uint8Array,
  clientDataJsonBytes: Uint8Array,
): Promise<boolean> {
  const clientDataBuffer = clientDataJsonBytes.buffer.slice(
    clientDataJsonBytes.byteOffset,
    clientDataJsonBytes.byteOffset + clientDataJsonBytes.byteLength,
  ) as ArrayBuffer;
  const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBuffer));
  const signedData = new Uint8Array(authenticatorDataBytes.length + clientDataHash.length);
  signedData.set(authenticatorDataBytes, 0);
  signedData.set(clientDataHash, authenticatorDataBytes.length);

  try {
    if (alg === -7) {
      const derParsed = ecdsaDerToP1363(signatureBytes);
      if (derParsed) {
        const ok = await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          cryptoKey,
          derParsed,
          signedData,
        );
        if (ok) return true;
      }
      if (signatureBytes.length === 64) {
        const rawBuf = signatureBytes.buffer.slice(
          signatureBytes.byteOffset,
          signatureBytes.byteOffset + signatureBytes.byteLength,
        ) as ArrayBuffer;
        return await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          cryptoKey,
          rawBuf,
          signedData,
        );
      }
      return false;
    }
    if (alg === -8) {
      if (signatureBytes.length !== 64) return false;
      const rawBuf = signatureBytes.buffer.slice(
        signatureBytes.byteOffset,
        signatureBytes.byteOffset + signatureBytes.byteLength,
      ) as ArrayBuffer;
      return await crypto.subtle.verify({ name: "Ed25519" }, cryptoKey, rawBuf, signedData);
    }
  } catch {
    return false;
  }
  return false;
}

async function verifyAuthenticatorData(
  authDataBytes: Uint8Array,
  expectedRpId: string,
): Promise<
  { ok: true; signCount: number; flags: number } | { ok: false; code: string; message: string }
> {
  if (authDataBytes.length < 37) {
    return {
      ok: false,
      code: "WEBAUTHN_AUTH_DATA_INVALID",
      message: "authenticatorData must be at least 37 bytes.",
    };
  }
  const rpIdBytes = new TextEncoder().encode(expectedRpId);
  const expectedRpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", rpIdBytes));
  const actualRpIdHash = authDataBytes.subarray(0, 32);
  if (!constantTimeEqualBytes(actualRpIdHash, expectedRpIdHash)) {
    return {
      ok: false,
      code: "WEBAUTHN_RP_ID_MISMATCH",
      message: "authenticatorData rpIdHash does not match the expected relying party ID.",
    };
  }
  const flags = authDataBytes[32] ?? 0;
  if ((flags & AUTH_DATA_FLAG_UP) === 0) {
    return {
      ok: false,
      code: "WEBAUTHN_UP_REQUIRED",
      message: "WebAuthn User Present (UP) flag is required.",
    };
  }
  if ((flags & AUTH_DATA_FLAG_UV) === 0) {
    return {
      ok: false,
      code: "WEBAUTHN_UV_REQUIRED",
      message: "WebAuthn User Verified (UV) hardware/biometric verification flag is required.",
    };
  }
  const view = new DataView(
    authDataBytes.buffer,
    authDataBytes.byteOffset,
    authDataBytes.byteLength,
  );
  const signCount = view.getUint32(33, false);
  return { ok: true, signCount, flags };
}

function verifyClientDataJson(
  clientDataBytes: Uint8Array,
  expectedType: "webauthn.create" | "webauthn.get",
  expectedChallengeB64Url: string,
  expectedRpId: string,
): { ok: true; origin: string } | { ok: false; code: string; message: string } {
  let parsed: unknown;
  try {
    const jsonText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      clientDataBytes,
    );
    parsed = JSON.parse(jsonText);
  } catch {
    return {
      ok: false,
      code: "WEBAUTHN_CLIENT_DATA_INVALID",
      message: "clientDataJSON is not valid UTF-8 JSON.",
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      code: "WEBAUTHN_CLIENT_DATA_INVALID",
      message: "clientDataJSON must decode to a JSON object.",
    };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.type !== expectedType) {
    return {
      ok: false,
      code: "WEBAUTHN_CLIENT_DATA_INVALID",
      message: `clientDataJSON type must be '${expectedType}'.`,
    };
  }
  if (typeof obj.challenge !== "string" || !sameSecret(obj.challenge, expectedChallengeB64Url)) {
    return {
      ok: false,
      code: "WEBAUTHN_CHALLENGE_MISMATCH",
      message: "clientDataJSON challenge does not match the issued ceremony challenge.",
    };
  }
  if (obj.crossOrigin === true) {
    return {
      ok: false,
      code: "WEBAUTHN_ORIGIN_MISMATCH",
      message: "Cross-origin WebAuthn ceremonies are not permitted.",
    };
  }
  if (typeof obj.origin !== "string" || obj.origin.length === 0) {
    return {
      ok: false,
      code: "WEBAUTHN_ORIGIN_MISMATCH",
      message: "clientDataJSON origin is required.",
    };
  }
  let originUrl: URL;
  try {
    originUrl = new URL(obj.origin);
  } catch {
    return {
      ok: false,
      code: "WEBAUTHN_ORIGIN_MISMATCH",
      message: "clientDataJSON origin is not a valid URL.",
    };
  }
  if (originUrl.origin !== obj.origin) {
    return {
      ok: false,
      code: "WEBAUTHN_ORIGIN_MISMATCH",
      message: "clientDataJSON origin must not include path, query, or fragment.",
    };
  }
  const host = originUrl.hostname.toLowerCase();
  const rpId = expectedRpId.toLowerCase();
  const isLocalHost = host === "localhost";
  const schemeAllowed =
    originUrl.protocol === "https:" || (originUrl.protocol === "http:" && isLocalHost);
  if (!schemeAllowed) {
    return {
      ok: false,
      code: "WEBAUTHN_ORIGIN_MISMATCH",
      message: "clientDataJSON origin must use HTTPS (or http://localhost in local development).",
    };
  }
  const domainMatches =
    rpId === "localhost" ? host === "localhost" : host === rpId || host.endsWith(`.${rpId}`);
  if (!domainMatches) {
    return {
      ok: false,
      code: "WEBAUTHN_ORIGIN_MISMATCH",
      message: `clientDataJSON origin host '${host}' is not bound to rpId '${rpId}'.`,
    };
  }
  return { ok: true, origin: originUrl.origin };
}

function isSyntacticDomainRpId(value: string): boolean {
  if (!value || value.length > 253) return false;
  if (value.includes(":") || /^\d+(?:\.\d+)+$/.test(value)) return false;
  const labels = value.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1] ?? "";
  if (/^\d+$/.test(tld)) return false;
  return RP_ID_DOMAIN_RE.test(value);
}

function resolveExpectedBaseRpId(env: Env): string {
  const configured = (
    env as Env & { WEBAUTHN_RP_ID?: string }
  ).WEBAUTHN_RP_ID?.trim().toLowerCase();
  if (configured && isSyntacticDomainRpId(configured)) {
    return configured;
  }
  return DEFAULT_RP_ID;
}

type CborValue =
  number | string | Uint8Array | boolean | null | CborValue[] | Map<number | string, CborValue>;

function readCborUint(
  bytes: Uint8Array,
  offset: number,
  additionalInfo: number,
): { value: number; nextOffset: number } | null {
  if (additionalInfo < 24) {
    return { value: additionalInfo, nextOffset: offset };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (additionalInfo === 24) {
    if (offset + 1 > bytes.length) return null;
    return { value: view.getUint8(offset), nextOffset: offset + 1 };
  }
  if (additionalInfo === 25) {
    if (offset + 2 > bytes.length) return null;
    return { value: view.getUint16(offset, false), nextOffset: offset + 2 };
  }
  if (additionalInfo === 26) {
    if (offset + 4 > bytes.length) return null;
    return { value: view.getUint32(offset, false), nextOffset: offset + 4 };
  }
  if (additionalInfo === 27) {
    if (offset + 8 > bytes.length) return null;
    const big = view.getBigUint64(offset, false);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return { value: Number(big), nextOffset: offset + 8 };
  }
  return null;
}

function decodeCborItem(
  bytes: Uint8Array,
  offset: number,
  depth: number,
): { value: CborValue; nextOffset: number } | null {
  if (depth > MAX_CBOR_DEPTH || offset >= bytes.length) {
    return null;
  }
  const initial = bytes[offset] ?? 0;
  const majorType = initial >> 5;
  const additionalInfo = initial & 0x1f;
  const cursor = offset + 1;

  if (majorType === 0) {
    const parsed = readCborUint(bytes, cursor, additionalInfo);
    return parsed ? { value: parsed.value, nextOffset: parsed.nextOffset } : null;
  }
  if (majorType === 1) {
    const parsed = readCborUint(bytes, cursor, additionalInfo);
    if (!parsed) return null;
    const neg = -1 - parsed.value;
    if (!Number.isSafeInteger(neg)) return null;
    return { value: neg, nextOffset: parsed.nextOffset };
  }
  if (majorType === 2) {
    const len = readCborUint(bytes, cursor, additionalInfo);
    if (!len || len.value > bytes.length - len.nextOffset) return null;
    return {
      value: bytes.subarray(len.nextOffset, len.nextOffset + len.value),
      nextOffset: len.nextOffset + len.value,
    };
  }
  if (majorType === 3) {
    const len = readCborUint(bytes, cursor, additionalInfo);
    if (!len || len.value > bytes.length - len.nextOffset) return null;
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
        bytes.subarray(len.nextOffset, len.nextOffset + len.value),
      );
      return { value: text, nextOffset: len.nextOffset + len.value };
    } catch {
      return null;
    }
  }
  if (majorType === 4) {
    const len = readCborUint(bytes, cursor, additionalInfo);
    if (!len || len.value > MAX_CBOR_CONTAINER_ITEMS || len.value > bytes.length - len.nextOffset) {
      return null;
    }
    const items: CborValue[] = [];
    let pos = len.nextOffset;
    for (let i = 0; i < len.value; i += 1) {
      const item = decodeCborItem(bytes, pos, depth + 1);
      if (!item) return null;
      items.push(item.value);
      pos = item.nextOffset;
    }
    return { value: items, nextOffset: pos };
  }
  if (majorType === 5) {
    const len = readCborUint(bytes, cursor, additionalInfo);
    if (
      !len ||
      len.value > MAX_CBOR_CONTAINER_ITEMS ||
      len.value * 2 > bytes.length - len.nextOffset
    ) {
      return null;
    }
    const map = new Map<number | string, CborValue>();
    let pos = len.nextOffset;
    for (let i = 0; i < len.value; i += 1) {
      const key = decodeCborItem(bytes, pos, depth + 1);
      if (!key || (typeof key.value !== "number" && typeof key.value !== "string")) return null;
      if (map.has(key.value)) return null;
      const val = decodeCborItem(bytes, key.nextOffset, depth + 1);
      if (!val) return null;
      map.set(key.value, val.value);
      pos = val.nextOffset;
    }
    return { value: map, nextOffset: pos };
  }
  if (majorType === 7) {
    if (additionalInfo === 20) return { value: false, nextOffset: cursor };
    if (additionalInfo === 21) return { value: true, nextOffset: cursor };
    if (additionalInfo === 22) return { value: null, nextOffset: cursor };
  }
  return null;
}

function cosePublicKeyToSpki(
  coseMap: Map<number | string, CborValue>,
  expectedAlg: -7 | -8,
): Uint8Array | null {
  if (coseMap.has(-4)) {
    return null;
  }
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);
  const crv = coseMap.get(-1);
  const x = coseMap.get(-2);

  if (expectedAlg === -7) {
    const y = coseMap.get(-3);
    if (
      kty !== 2 ||
      alg !== -7 ||
      crv !== 1 ||
      !(x instanceof Uint8Array) ||
      !(y instanceof Uint8Array) ||
      x.byteLength !== 32 ||
      y.byteLength !== 32
    ) {
      return null;
    }
    const spki = new Uint8Array(P256_SPKI_PREFIX.length + 64);
    spki.set(P256_SPKI_PREFIX, 0);
    spki.set(x, P256_SPKI_PREFIX.length);
    spki.set(y, P256_SPKI_PREFIX.length + 32);
    return spki;
  }

  if (kty !== 1 || alg !== -8 || crv !== 6 || !(x instanceof Uint8Array) || x.byteLength !== 32) {
    return null;
  }
  const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + 32);
  spki.set(ED25519_SPKI_PREFIX, 0);
  spki.set(x, ED25519_SPKI_PREFIX.length);
  return spki;
}

function parseNoneAttestationObject(
  attestationObjectBytes: Uint8Array,
): { ok: true; authData: Uint8Array } | { ok: false; code: string; message: string } {
  const decoded = decodeCborItem(attestationObjectBytes, 0, 0);
  if (
    !decoded ||
    decoded.nextOffset !== attestationObjectBytes.length ||
    !(decoded.value instanceof Map)
  ) {
    return {
      ok: false,
      code: "WEBAUTHN_ATTESTATION_INVALID",
      message: "attestationObject must be a valid CBOR map.",
    };
  }
  const fmt = decoded.value.get("fmt");
  const attStmt = decoded.value.get("attStmt");
  const authData = decoded.value.get("authData");
  if (fmt !== "none") {
    return {
      ok: false,
      code: "WEBAUTHN_ATTESTATION_INVALID",
      message: "Only WebAuthn 'none' attestation format is supported.",
    };
  }
  if (!(attStmt instanceof Map) || attStmt.size !== 0) {
    return {
      ok: false,
      code: "WEBAUTHN_ATTESTATION_INVALID",
      message: "WebAuthn 'none' attestation statement must be an empty map.",
    };
  }
  if (!(authData instanceof Uint8Array) || authData.byteLength < 55) {
    return {
      ok: false,
      code: "WEBAUTHN_ATTESTATION_INVALID",
      message: "attestationObject authData is missing or too short.",
    };
  }
  return { ok: true, authData };
}

function parseAttestedCredentialData(
  authDataBytes: Uint8Array,
  flags: number,
  expectedAlg: -7 | -8,
):
  | { ok: true; credentialIdBytes: Uint8Array; publicKeySpkiBytes: Uint8Array }
  | { ok: false; code: string; message: string } {
  if ((flags & AUTH_DATA_FLAG_AT) === 0) {
    return {
      ok: false,
      code: "WEBAUTHN_ATTESTATION_INVALID",
      message: "authenticatorData must set the Attested Credential Data (AT) flag.",
    };
  }
  if (authDataBytes.byteLength < 55) {
    return {
      ok: false,
      code: "WEBAUTHN_ATTESTATION_INVALID",
      message: "authenticatorData is truncated before attested credential data.",
    };
  }
  const view = new DataView(
    authDataBytes.buffer,
    authDataBytes.byteOffset,
    authDataBytes.byteLength,
  );
  const credentialIdLen = view.getUint16(53, false);
  const credIdEnd = 55 + credentialIdLen;
  if (credentialIdLen === 0 || credentialIdLen > 1023 || credIdEnd >= authDataBytes.byteLength) {
    return {
      ok: false,
      code: "WEBAUTHN_ATTESTATION_INVALID",
      message: "attestedCredentialData credentialId length is invalid.",
    };
  }
  const credentialIdBytes = authDataBytes.subarray(55, credIdEnd);
  const coseDecoded = decodeCborItem(authDataBytes, credIdEnd, 0);
  if (!coseDecoded || !(coseDecoded.value instanceof Map)) {
    return {
      ok: false,
      code: "WEBAUTHN_ATTESTATION_INVALID",
      message: "attestedCredentialData COSE public key is malformed.",
    };
  }
  if ((flags & AUTH_DATA_FLAG_ED) === 0) {
    if (coseDecoded.nextOffset !== authDataBytes.byteLength) {
      return {
        ok: false,
        code: "WEBAUTHN_ATTESTATION_INVALID",
        message: "authenticatorData contains unexpected trailing bytes.",
      };
    }
  } else {
    const extDecoded = decodeCborItem(authDataBytes, coseDecoded.nextOffset, 0);
    if (
      !extDecoded ||
      !(extDecoded.value instanceof Map) ||
      extDecoded.nextOffset !== authDataBytes.byteLength
    ) {
      return {
        ok: false,
        code: "WEBAUTHN_ATTESTATION_INVALID",
        message: "authenticatorData extensions payload is malformed.",
      };
    }
  }
  const publicKeySpkiBytes = cosePublicKeyToSpki(coseDecoded.value, expectedAlg);
  if (!publicKeySpkiBytes) {
    return {
      ok: false,
      code: "WEBAUTHN_ATTESTATION_INVALID",
      message: "attestedCredentialData COSE public key does not match the requested algorithm.",
    };
  }
  return { ok: true, credentialIdBytes, publicKeySpkiBytes };
}

function isAllowedOrgRpId(value: string, env: Env): boolean {
  if (!value || value.length > 253) return false;
  const deployed = isDeployedEnv((env as Env & { ENV?: string }).ENV);
  if (value === "localhost") {
    return !deployed;
  }
  if (!isSyntacticDomainRpId(value)) {
    return false;
  }
  const expectedBase = resolveExpectedBaseRpId(env);
  return value === expectedBase || value.endsWith(`.${expectedBase}`);
}

function resolveDefaultRpId(c: Ctx): string {
  const configured = (
    c.env as Env & { WEBAUTHN_RP_ID?: string }
  ).WEBAUTHN_RP_ID?.trim().toLowerCase();
  if (configured && isSyntacticDomainRpId(configured)) {
    return configured;
  }
  const deployed = isDeployedEnv((c.env as Env & { ENV?: string }).ENV);
  if (!deployed) {
    try {
      const reqHost = new URL(c.req.url).hostname.toLowerCase();
      if (reqHost === "localhost") {
        return "localhost";
      }
    } catch {
      // Fallback to DEFAULT_RP_ID.
    }
  }
  return DEFAULT_RP_ID;
}

async function resolveEffectiveOrgRpId(c: Ctx, orgId: string): Promise<string> {
  const row = await c.env.DB.prepare(
    `SELECT rp_id FROM v9_webauthn_stepup_policies WHERE org_id = ? LIMIT 1`,
  )
    .bind(orgId)
    .first<{ rp_id: string | null }>();
  const policyRp = row?.rp_id?.trim().toLowerCase() ?? "";
  if (policyRp && isAllowedOrgRpId(policyRp, c.env)) {
    return policyRp;
  }
  return resolveDefaultRpId(c);
}

function parseTransports(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is string => typeof item === "string" && ALLOWED_TRANSPORTS.has(item),
      );
    }
  } catch {
    // Fallback to empty transports array.
  }
  return [];
}

function sanitizeTransportsInput(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 8) return null;
  const deduped: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const normalized = item.trim().toLowerCase();
    if (!ALLOWED_TRANSPORTS.has(normalized)) return null;
    if (!deduped.includes(normalized)) deduped.push(normalized);
  }
  return deduped;
}

function serializeCredential(row: WebAuthnCredentialRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    user_id: row.user_id,
    credential_id_b64url: row.credential_id_b64url,
    alg: row.alg,
    sign_count: row.sign_count,
    transports: parseTransports(row.transports_json),
    label: row.label,
    status: row.status,
    last_used_at: row.last_used_at,
    created_at: row.created_at,
    revoked_at: row.revoked_at,
  };
}

function serializePolicy(row: WebAuthnPolicyRow | null, orgId: string, effectiveRpId: string) {
  return {
    org_id: orgId,
    configured: Boolean(row),
    require_for_merge: row ? row.require_for_merge === 1 : false,
    require_for_risky_approval: row ? row.require_for_risky_approval === 1 : false,
    require_for_critical_spend_cents: row ? row.require_for_critical_spend_cents : 0,
    rp_id: row?.rp_id ?? null,
    effective_rp_id: effectiveRpId,
    updated_by: row?.updated_by ?? null,
    updated_at: row?.updated_at ?? null,
  };
}

async function readWebAuthnJsonBody(
  c: Ctx,
  allowEmpty = false,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const raw = await limitedBody(c.req.raw, MAX_WEBAUTHN_BODY_BYTES);
  if (raw === null) {
    return {
      ok: false,
      response: jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Request body exceeds maximum size or could not be read.",
      ),
    };
  }
  if (raw.trim().length === 0) {
    if (allowEmpty) return { ok: true, body: {} };
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "JSON request body is required."),
    };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        response: jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object."),
      };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "Malformed JSON request body."),
    };
  }
}

async function requireWebAuthnHumanActor(
  c: Ctx,
): Promise<{ ok: true; actor: AuthenticatedHumanOrgActor } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const principal = await resolveHttpPrincipal(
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
    c.req.raw,
  );

  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
    }
    if (principal.reason === "CSRF_INVALID") {
      return { ok: false, response: jsonErr(c, 403, "CSRF_INVALID", "CSRF verification failed.") };
    }
    if (principal.reason === "SESSION_INVALID" || principal.reason === "SESSION_EXPIRED") {
      return {
        ok: false,
        response: jsonErr(
          c,
          401,
          principal.reason,
          "Valid human authentication session is required.",
        ),
      };
    }
    return { ok: false, response: jsonErr(c, 403, "FORBIDDEN", "Permission denied.") };
  }

  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "WebAuthn passkey ceremonies are restricted to human actors.",
      ),
    };
  }

  if (await isWebAuthnOrgAbuseLocked(c.env.DB, orgId)) {
    return {
      ok: false,
      response: jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization is locked for abuse."),
    };
  }

  const [orgRow, w7Role] = await Promise.all([
    c.env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId)
      .first<{ created_by_user_id: string }>(),
    resolveW7HumanRole(c.env, orgId, principal.actorId),
  ]);

  if (!orgRow) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  let isActiveMember = w7Role.active;
  let effectiveRole = w7Role.role;
  if (!isActiveMember) {
    const described = await c.env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
      orgId,
      actorType: "human",
      actorId: principal.actorId,
    });
    if (described.decision === "ALLOW") {
      isActiveMember = true;
      const topRole = described.roles[0];
      if (topRole === "owner" || topRole === "admin") {
        effectiveRole = topRole;
      }
    }
  }

  if (!isActiveMember) {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Caller is not an active member of this organization.",
      ),
    };
  }

  const isOwner = orgRow.created_by_user_id === principal.actorId || effectiveRole === "owner";
  const isAdminOrOwner = isOwner || effectiveRole === "admin";

  return {
    ok: true,
    actor: {
      orgId,
      userId: principal.actorId,
      isOwner,
      isAdminOrOwner,
    },
  };
}

export interface VerifyWebAuthnStepUpInput {
  orgId: string;
  userId: string;
  actionScope: RedeemableWebAuthnActionScope;
  targetId: string;
  payloadDigest: string;
  receiptToken?: string | null;
  estimatedCostCents?: number;
  actionKind?: string;
}

/**
 * Checks whether mandatory WebAuthn passkey step-up is enabled for merges in `orgId`.
 * Performs 0 D1 queries when `V9_WEBAUTHN_STEPUP_ENABLED` is disabled.
 */
export async function isWebAuthnMergePolicyEnabled(env: Env, orgId: string): Promise<boolean> {
  if (!isUltraFlagEnabled(env, "V9_WEBAUTHN_STEPUP_ENABLED")) {
    return false;
  }
  const row = await env.DB.prepare(
    `SELECT require_for_merge
     FROM v9_webauthn_stepup_policies
     WHERE org_id = ?
     LIMIT 1`,
  )
    .bind(orgId)
    .first<{ require_for_merge: number }>();
  return row?.require_for_merge === 1;
}

/**
 * Checks whether a human approver has already redeemed an RFC 9470 transaction-bound
 * WebAuthn `approve_merge` receipt for `(orgId, userId, targetId, payloadDigest)`.
 */
export async function hasRedeemedWebAuthnMergeReceipt(
  env: Env,
  input: {
    orgId: string;
    userId: string;
    targetId: string;
    payloadDigest: string;
  },
): Promise<boolean> {
  if (!isUltraFlagEnabled(env, "V9_WEBAUTHN_STEPUP_ENABLED")) {
    return true;
  }
  const txDigestSha256 = await computeWebAuthnTxDigest({
    action_scope: "approve_merge",
    org_id: input.orgId,
    payload_digest: input.payloadDigest.trim().toLowerCase(),
    target_id: input.targetId,
    user_id: input.userId,
  });
  const row = await env.DB.prepare(
    `SELECT 1 AS found
     FROM v9_webauthn_stepup_receipts
     WHERE org_id = ?
       AND user_id = ?
       AND action_scope = 'approve_merge'
       AND target_id = ?
       AND tx_digest_sha256 = ?
       AND status = 'redeemed'
     LIMIT 1`,
  )
    .bind(input.orgId, input.userId, input.targetId, txDigestSha256)
    .first<{ found: number }>();
  return row?.found === 1;
}

async function evaluateWebAuthnStepUp(
  env: Env,
  input: VerifyWebAuthnStepUpInput,
  redeem: boolean,
): Promise<VerifyWebAuthnStepUpResult> {
  if (!isUltraFlagEnabled(env, "V9_WEBAUTHN_STEPUP_ENABLED")) {
    return { ok: true, redeemedReceiptId: null };
  }

  const trimmedToken = typeof input.receiptToken === "string" ? input.receiptToken.trim() : "";
  const policy = await env.DB.prepare(
    `SELECT require_for_merge, require_for_risky_approval, require_for_critical_spend_cents
     FROM v9_webauthn_stepup_policies
     WHERE org_id = ?
     LIMIT 1`,
  )
    .bind(input.orgId)
    .first<{
      require_for_merge: number;
      require_for_risky_approval: number;
      require_for_critical_spend_cents: number;
    }>();

  let required = false;
  if (input.actionScope === "approve_merge") {
    required = Boolean(policy && policy.require_for_merge === 1);
  } else if (input.actionScope === "risky_approval") {
    required = Boolean(
      policy &&
      (policy.require_for_risky_approval === 1 ||
        (input.actionKind === "merge" && policy.require_for_merge === 1) ||
        (policy.require_for_critical_spend_cents > 0 &&
          (input.estimatedCostCents ?? 0) >= policy.require_for_critical_spend_cents)),
    );
  }

  if (!required && trimmedToken.length === 0) {
    return { ok: true, redeemedReceiptId: null };
  }

  const normalizedPayloadDigest =
    input.actionScope === "approve_merge"
      ? input.payloadDigest.trim().toLowerCase()
      : input.payloadDigest.trim();

  const txDigestSha256 = await computeWebAuthnTxDigest({
    action_scope: input.actionScope,
    org_id: input.orgId,
    payload_digest: normalizedPayloadDigest,
    target_id: input.targetId,
    user_id: input.userId,
  });

  if (trimmedToken.length === 0) {
    return {
      ok: false,
      status: 403,
      code: "STEP_UP_WEBAUTHN_REQUIRED",
      message:
        "Hardware-backed WebAuthn passkey step-up verification is required for this transaction.",
      tx_digest_sha256: txDigestSha256,
    };
  }

  if (!RECEIPT_TOKEN_RE.test(trimmedToken)) {
    return {
      ok: false,
      status: 403,
      code: "STEP_UP_RECEIPT_INVALID",
      message:
        "WebAuthn step-up receipt is invalid, expired, already redeemed, or bound to a different transaction.",
      tx_digest_sha256: txDigestSha256,
    };
  }

  const receiptTokenSha256 = await sha256Hex(trimmedToken);
  const nowIso = new Date().toISOString();

  if (!redeem) {
    const validIssued = await env.DB.prepare(
      `SELECT id
       FROM v9_webauthn_stepup_receipts
       WHERE org_id = ?
         AND user_id = ?
         AND receipt_token_sha256 = ?
         AND action_scope = ?
         AND target_id = ?
         AND tx_digest_sha256 = ?
         AND status = 'issued'
         AND expires_at > ?
       LIMIT 1`,
    )
      .bind(
        input.orgId,
        input.userId,
        receiptTokenSha256,
        input.actionScope,
        input.targetId,
        txDigestSha256,
        nowIso,
      )
      .first<{ id: string }>();

    if (!validIssued) {
      return {
        ok: false,
        status: 403,
        code: "STEP_UP_RECEIPT_INVALID",
        message:
          "WebAuthn step-up receipt is invalid, expired, already redeemed, or bound to a different transaction.",
        tx_digest_sha256: txDigestSha256,
      };
    }

    return { ok: true, redeemedReceiptId: null };
  }

  const redeemed = await env.DB.prepare(
    `UPDATE v9_webauthn_stepup_receipts
     SET status = 'redeemed', redeemed_at = ?
     WHERE org_id = ?
       AND user_id = ?
       AND receipt_token_sha256 = ?
       AND action_scope = ?
       AND target_id = ?
       AND tx_digest_sha256 = ?
       AND status = 'issued'
       AND expires_at > ?
     RETURNING id`,
  )
    .bind(
      nowIso,
      input.orgId,
      input.userId,
      receiptTokenSha256,
      input.actionScope,
      input.targetId,
      txDigestSha256,
      nowIso,
    )
    .first<{ id: string }>();

  if (!redeemed) {
    await env.DB.prepare(
      `UPDATE v9_webauthn_stepup_receipts
       SET status = 'expired'
       WHERE org_id = ? AND receipt_token_sha256 = ? AND status = 'issued' AND expires_at <= ?`,
    )
      .bind(input.orgId, receiptTokenSha256, nowIso)
      .run();

    return {
      ok: false,
      status: 403,
      code: "STEP_UP_RECEIPT_INVALID",
      message:
        "WebAuthn step-up receipt is invalid, expired, already redeemed, or bound to a different transaction.",
      tx_digest_sha256: txDigestSha256,
    };
  }

  return { ok: true, redeemedReceiptId: redeemed.id };
}

/**
 * Non-mutating pre-check of org WebAuthn step-up policy and RFC 9470 transaction-bound receipt
 * without marking the single-use receipt redeemed in D1.
 */
export async function precheckWebAuthnStepUpIfRequired(
  env: Env,
  input: VerifyWebAuthnStepUpInput,
): Promise<VerifyWebAuthnStepUpResult> {
  return evaluateWebAuthnStepUp(env, input, false);
}

/**
 * Verifies org WebAuthn step-up policy and atomically redeems a single-use RFC 9470 transaction-bound
 * receipt (`wsrt_<48hex>`) when step-up is required or voluntarily supplied.
 *
 * Performs 0 D1 queries when `V9_WEBAUTHN_STEPUP_ENABLED` is disabled.
 */
export async function verifyAndRedeemWebAuthnStepUpIfRequired(
  env: Env,
  input: VerifyWebAuthnStepUpInput,
): Promise<VerifyWebAuthnStepUpResult> {
  return evaluateWebAuthnStepUp(env, input, true);
}

/** Registers Wave N3 FIDO2/WebAuthn passkey management & RFC 9470 hardware-backed step-up routes. */
export function registerV9WebAuthnStepUpRoutes(app: ApiApp): void {
  const gate = requireUltraFlag("V9_WEBAUTHN_STEPUP_ENABLED");
  app.use("/orgs/:orgId/security/webauthn", gate);
  app.use("/orgs/:orgId/security/webauthn/*", gate);

  app.post("/orgs/:orgId/security/webauthn/register/options", async (c) => {
    const auth = await requireWebAuthnHumanActor(c);
    if (!auth.ok) return auth.response;
    const parsed = await readWebAuthnJsonBody(c, true);
    if (!parsed.ok) return parsed.response;

    const { orgId, userId } = auth.actor;
    const rpId = await resolveEffectiveOrgRpId(c, orgId);
    const challengeId = `wch_${randomHex(16)}`;
    const randomChallenge = new Uint8Array(32);
    crypto.getRandomValues(randomChallenge);
    const challengeB64Url = encodeBase64Url(randomChallenge);

    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + CHALLENGE_TTL_MS).toISOString();

    const [, existingCreds] = await Promise.all([
      c.env.DB.prepare(
        `INSERT INTO v9_webauthn_challenges (
           id, org_id, user_id, ceremony, challenge_b64url, rp_id,
           action_scope, target_id, tx_digest_sha256, status, expires_at, consumed_at, created_at
         ) VALUES (?, ?, ?, 'registration', ?, ?, NULL, NULL, NULL, 'pending', ?, NULL, ?)`,
      )
        .bind(challengeId, orgId, userId, challengeB64Url, rpId, expiresAt, createdAt)
        .run(),
      c.env.DB.prepare(
        `SELECT credential_id_b64url, transports_json
         FROM v9_webauthn_credentials
         WHERE org_id = ? AND user_id = ? AND status = 'active'
         ORDER BY created_at DESC`,
      )
        .bind(orgId, userId)
        .all<{ credential_id_b64url: string; transports_json: string }>(),
    ]);

    const excludeCredentials = (existingCreds.results ?? []).map((row) => ({
      type: "public-key" as const,
      id: row.credential_id_b64url,
      transports: parseTransports(row.transports_json),
    }));

    return c.json({
      challenge_id: challengeId,
      challenge_b64url: challengeB64Url,
      rp_id: rpId,
      user_id: userId,
      user_id_b64url: encodeBase64Url(new TextEncoder().encode(userId)),
      expires_at: expiresAt,
      timeout_ms: CHALLENGE_TTL_MS,
      authenticator_selection: {
        user_verification: "required",
      },
      pub_key_cred_params: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -8 },
      ],
      exclude_credentials: excludeCredentials,
    });
  });

  app.post("/orgs/:orgId/security/webauthn/register/verify", async (c) => {
    const auth = await requireWebAuthnHumanActor(c);
    if (!auth.ok) return auth.response;
    const parsed = await readWebAuthnJsonBody(c, false);
    if (!parsed.ok) return parsed.response;

    const { orgId, userId } = auth.actor;
    const body = parsed.body;
    const challengeId = typeof body.challenge_id === "string" ? body.challenge_id.trim() : "";
    const credentialIdB64Url =
      typeof body.credential_id_b64url === "string"
        ? body.credential_id_b64url.trim()
        : typeof body.credential_id === "string"
          ? body.credential_id.trim()
          : "";
    const publicKeySpkiRaw =
      typeof body.public_key_spki_b64 === "string"
        ? body.public_key_spki_b64.trim()
        : typeof body.public_key_spki_b64url === "string"
          ? body.public_key_spki_b64url.trim()
          : "";
    const alg = body.alg === undefined ? -7 : body.alg;
    const authDataRaw =
      typeof body.authenticator_data_b64url === "string"
        ? body.authenticator_data_b64url.trim()
        : typeof body.authenticatorData === "string"
          ? body.authenticatorData.trim()
          : "";
    const clientDataRaw =
      typeof body.client_data_json_b64url === "string"
        ? body.client_data_json_b64url.trim()
        : typeof body.clientDataJSON === "string"
          ? body.clientDataJSON.trim()
          : "";
    const signatureRaw =
      typeof body.signature_b64url === "string"
        ? body.signature_b64url.trim()
        : typeof body.signature === "string"
          ? body.signature.trim()
          : "";
    const attestationObjectRaw =
      typeof body.attestation_object_b64url === "string"
        ? body.attestation_object_b64url.trim()
        : typeof body.attestationObject === "string"
          ? body.attestationObject.trim()
          : "";
    const transports = sanitizeTransportsInput(body.transports);
    const rawLabel = typeof body.label === "string" ? body.label.trim() : "Passkey";
    const label = redactSecrets(rawLabel || "Passkey").slice(0, 120);

    const hasAttestationFallback = !signatureRaw && attestationObjectRaw.length > 0;
    const explicitEmptySpki =
      (body.public_key_spki_b64 !== undefined || body.public_key_spki_b64url !== undefined) &&
      !publicKeySpkiRaw;
    const explicitEmptyAuthData =
      (body.authenticator_data_b64url !== undefined || body.authenticatorData !== undefined) &&
      !authDataRaw;

    if (
      !CHALLENGE_ID_RE.test(challengeId) ||
      !CREDENTIAL_B64URL_RE.test(credentialIdB64Url) ||
      publicKeySpkiRaw.length > 4096 ||
      attestationObjectRaw.length > MAX_ATTESTATION_OBJECT_B64URL_CHARS ||
      (alg !== -7 && alg !== -8) ||
      !clientDataRaw ||
      transports === null ||
      explicitEmptySpki ||
      explicitEmptyAuthData ||
      (!hasAttestationFallback && (!publicKeySpkiRaw || !authDataRaw))
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Invalid WebAuthn registration verification payload.",
      );
    }

    const suppliedSpkiBytes = publicKeySpkiRaw ? decodeBase64OrUrl(publicKeySpkiRaw) : null;
    const suppliedAuthDataBytes = authDataRaw ? decodeBase64Url(authDataRaw) : null;
    const clientDataBytes = decodeBase64Url(clientDataRaw);
    const signatureBytes = signatureRaw ? decodeBase64Url(signatureRaw) : null;
    const attestationObjectBytes = hasAttestationFallback
      ? decodeBase64Url(attestationObjectRaw)
      : null;

    if (
      !clientDataBytes ||
      (publicKeySpkiRaw && !suppliedSpkiBytes) ||
      (authDataRaw && !suppliedAuthDataBytes) ||
      (signatureRaw && !signatureBytes) ||
      (hasAttestationFallback && !attestationObjectBytes)
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Malformed base64/base64url fields in registration payload.",
      );
    }

    if (!signatureBytes && !attestationObjectBytes) {
      return jsonErr(
        c,
        400,
        "WEBAUTHN_PROOF_OF_POSSESSION_REQUIRED",
        "Cryptographic proof-of-possession signature is required for passkey registration.",
      );
    }

    const nowIso = new Date().toISOString();
    const challengeRow = await c.env.DB.prepare(
      `SELECT * FROM v9_webauthn_challenges
       WHERE id = ?
         AND org_id = ?
         AND user_id = ?
         AND ceremony = 'registration'
         AND status = 'pending'
         AND expires_at > ?
       LIMIT 1`,
    )
      .bind(challengeId, orgId, userId, nowIso)
      .first<WebAuthnChallengeRow>();

    if (!challengeRow) {
      await c.env.DB.prepare(
        `UPDATE v9_webauthn_challenges
         SET status = 'expired'
         WHERE id = ? AND org_id = ? AND status = 'pending' AND expires_at <= ?`,
      )
        .bind(challengeId, orgId, nowIso)
        .run();
      return jsonErr(
        c,
        401,
        "WEBAUTHN_CHALLENGE_INVALID",
        "Registration challenge is invalid, expired, or already consumed.",
      );
    }

    const clientDataCheck = verifyClientDataJson(
      clientDataBytes,
      "webauthn.create",
      challengeRow.challenge_b64url,
      challengeRow.rp_id,
    );
    if (!clientDataCheck.ok) {
      return jsonErr(c, 401, clientDataCheck.code, clientDataCheck.message);
    }

    let authDataBytes: Uint8Array;
    if (attestationObjectBytes) {
      const parsedAtt = parseNoneAttestationObject(attestationObjectBytes);
      if (!parsedAtt.ok) {
        return jsonErr(c, 401, parsedAtt.code, parsedAtt.message);
      }
      if (
        suppliedAuthDataBytes &&
        !constantTimeEqualBytes(suppliedAuthDataBytes, parsedAtt.authData)
      ) {
        return jsonErr(
          c,
          401,
          "WEBAUTHN_ATTESTATION_INVALID",
          "authenticatorData does not match attestationObject authData.",
        );
      }
      authDataBytes = parsedAtt.authData;
    } else if (suppliedAuthDataBytes) {
      authDataBytes = suppliedAuthDataBytes;
    } else {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Invalid WebAuthn registration verification payload.",
      );
    }

    const authDataCheck = await verifyAuthenticatorData(authDataBytes, challengeRow.rp_id);
    if (!authDataCheck.ok) {
      return jsonErr(c, 401, authDataCheck.code, authDataCheck.message);
    }

    let spkiBytes: Uint8Array;
    if (signatureBytes) {
      if (!suppliedSpkiBytes) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "Invalid WebAuthn registration verification payload.",
        );
      }
      spkiBytes = suppliedSpkiBytes;
      const cryptoKey = await importWebAuthnVerifyKey(spkiBytes, alg);
      if (!cryptoKey) {
        return jsonErr(
          c,
          400,
          "INVALID_PUBLIC_KEY",
          "Public key SPKI could not be imported in Web Crypto for the specified algorithm.",
        );
      }
      const validSelfSig = await verifyWebAuthnSignature(
        cryptoKey,
        alg,
        signatureBytes,
        authDataBytes,
        clientDataBytes,
      );
      if (!validSelfSig) {
        return jsonErr(
          c,
          401,
          "WEBAUTHN_SIGNATURE_INVALID",
          "Attestation self-signature verification failed.",
        );
      }
    } else {
      const attested = parseAttestedCredentialData(authDataBytes, authDataCheck.flags, alg);
      if (!attested.ok) {
        return jsonErr(c, 401, attested.code, attested.message);
      }
      const expectedCredIdBytes = decodeBase64Url(credentialIdB64Url);
      if (
        !expectedCredIdBytes ||
        !constantTimeEqualBytes(attested.credentialIdBytes, expectedCredIdBytes)
      ) {
        return jsonErr(
          c,
          401,
          "WEBAUTHN_ATTESTATION_INVALID",
          "Attested credential ID does not match credential_id.",
        );
      }
      if (
        suppliedSpkiBytes &&
        !constantTimeEqualBytes(attested.publicKeySpkiBytes, suppliedSpkiBytes)
      ) {
        return jsonErr(
          c,
          401,
          "WEBAUTHN_ATTESTATION_INVALID",
          "Attested COSE public key does not match public_key_spki_b64.",
        );
      }
      spkiBytes = attested.publicKeySpkiBytes;
      const cryptoKey = await importWebAuthnVerifyKey(spkiBytes, alg);
      if (!cryptoKey) {
        return jsonErr(
          c,
          400,
          "INVALID_PUBLIC_KEY",
          "Public key SPKI could not be imported in Web Crypto for the specified algorithm.",
        );
      }
    }

    const normalizedSpkiB64 = encodeBase64(spkiBytes);
    const transportsJson = JSON.stringify(transports);

    const existingCred = await c.env.DB.prepare(
      `SELECT * FROM v9_webauthn_credentials
       WHERE org_id = ? AND credential_id_b64url = ?
       LIMIT 1`,
    )
      .bind(orgId, credentialIdB64Url)
      .first<WebAuthnCredentialRow>();
    if (existingCred) {
      if (existingCred.status === "active" || existingCred.user_id !== userId) {
        return jsonErr(
          c,
          409,
          "CREDENTIAL_ALREADY_REGISTERED",
          "This WebAuthn credential ID is already registered.",
        );
      }
    }

    // Audit intent is durable before the security mutation; an audit failure blocks activation.
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId,
      actorType: "human",
      actorId: userId,
      category: "token.issue",
      action: "webauthn.credential.register.intent",
      targetType: "webauthn_credential",
      targetId: challengeId,
      metadata: {
        credential_id_b64url: credentialIdB64Url,
        alg,
        rp_id: challengeRow.rp_id,
        origin: clientDataCheck.origin,
        sign_count: authDataCheck.signCount,
        label,
      },
    });

    const finalizedAt = new Date().toISOString();
    const credRowId = existingCred?.id ?? `wcred_${randomHex(16)}`;
    const pendingChallenge = `EXISTS (
      SELECT 1 FROM v9_webauthn_challenges
      WHERE id = ? AND org_id = ? AND user_id = ?
        AND ceremony = 'registration' AND status = 'pending' AND expires_at > ?
    )`;
    const credentialMutation = existingCred
      ? c.env.DB.prepare(
          `UPDATE v9_webauthn_credentials
           SET public_key_spki_b64 = ?,
               alg = ?,
               sign_count = ?,
               transports_json = ?,
               label = ?,
               status = 'active',
               last_used_at = NULL,
               created_at = ?,
               revoked_at = NULL
           WHERE id = ? AND org_id = ? AND user_id = ? AND status = ?
             AND ${pendingChallenge}`,
        ).bind(
          normalizedSpkiB64,
          alg,
          authDataCheck.signCount,
          transportsJson,
          label,
          finalizedAt,
          existingCred.id,
          orgId,
          userId,
          existingCred.status,
          challengeId,
          orgId,
          userId,
          finalizedAt,
        )
      : c.env.DB.prepare(
          `INSERT INTO v9_webauthn_credentials (
             id, org_id, user_id, credential_id_b64url, public_key_spki_b64,
             alg, sign_count, transports_json, label, status, last_used_at, created_at, revoked_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, NULL
           WHERE ${pendingChallenge}`,
        ).bind(
          credRowId,
          orgId,
          userId,
          credentialIdB64Url,
          normalizedSpkiB64,
          alg,
          authDataCheck.signCount,
          transportsJson,
          label,
          finalizedAt,
          challengeId,
          orgId,
          userId,
          finalizedAt,
        );
    const consumeChallenge = c.env.DB.prepare(
      `UPDATE v9_webauthn_challenges
       SET status = 'consumed', consumed_at = ?
       WHERE id = ? AND org_id = ? AND user_id = ?
         AND ceremony = 'registration' AND status = 'pending' AND expires_at > ?`,
    ).bind(finalizedAt, challengeId, orgId, userId, finalizedAt);

    let registrationResults: D1Result[];
    try {
      registrationResults = await c.env.DB.batch([credentialMutation, consumeChallenge]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE constraint failed")) {
        return jsonErr(
          c,
          409,
          "CREDENTIAL_ALREADY_REGISTERED",
          "This WebAuthn credential ID is already registered.",
        );
      }
      throw err;
    }
    const credentialChanges = registrationResults[0]?.meta?.changes ?? 0;
    const challengeChanges = registrationResults[1]?.meta?.changes ?? 0;
    if (challengeChanges !== 1) {
      return jsonErr(
        c,
        401,
        "WEBAUTHN_CHALLENGE_INVALID",
        "Registration challenge is invalid, expired, or already consumed.",
      );
    }
    if (credentialChanges !== 1) {
      return jsonErr(
        c,
        409,
        "CREDENTIAL_ALREADY_REGISTERED",
        "This WebAuthn credential ID changed during registration; start a new ceremony.",
      );
    }

    const created = await c.env.DB.prepare(
      `SELECT * FROM v9_webauthn_credentials WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(credRowId, orgId)
      .first<WebAuthnCredentialRow>();

    return c.json({ credential: created ? serializeCredential(created) : null }, 201);
  });

  app.get("/orgs/:orgId/security/webauthn/credentials", async (c) => {
    const auth = await requireWebAuthnHumanActor(c);
    if (!auth.ok) return auth.response;
    const { orgId, userId, isAdminOrOwner } = auth.actor;

    const allParam = c.req.query("all");
    const listAll = allParam === "1" || allParam === "true";
    if (listAll && !isAdminOrOwner) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Organization owner or admin role is required to list all organization WebAuthn credentials.",
      );
    }

    const stmt = listAll
      ? c.env.DB.prepare(
          `SELECT * FROM v9_webauthn_credentials WHERE org_id = ? ORDER BY created_at DESC LIMIT 200`,
        ).bind(orgId)
      : c.env.DB.prepare(
          `SELECT * FROM v9_webauthn_credentials WHERE org_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 200`,
        ).bind(orgId, userId);

    const { results } = await stmt.all<WebAuthnCredentialRow>();
    return c.json({ credentials: (results ?? []).map(serializeCredential) });
  });

  app.delete("/orgs/:orgId/security/webauthn/credentials/:credentialId", async (c) => {
    const auth = await requireWebAuthnHumanActor(c);
    if (!auth.ok) return auth.response;
    const { orgId, userId, isOwner } = auth.actor;
    const credentialId = c.req.param("credentialId");

    if (!CREDENTIAL_ROW_ID_RE.test(credentialId) && !CREDENTIAL_B64URL_RE.test(credentialId)) {
      return jsonErr(c, 404, "NOT_FOUND", "WebAuthn credential was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM v9_webauthn_credentials
       WHERE org_id = ? AND (id = ? OR credential_id_b64url = ?)
       LIMIT 1`,
    )
      .bind(orgId, credentialId, credentialId)
      .first<WebAuthnCredentialRow>();

    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "WebAuthn credential was not found.");
    }

    if (existing.user_id !== userId && !isOwner) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only the credential owner or an organization owner can revoke this WebAuthn credential.",
      );
    }

    const nowIso = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE v9_webauthn_credentials
       SET status = 'revoked',
           revoked_at = COALESCE(revoked_at, ?)
       WHERE id = ? AND org_id = ?
       RETURNING *`,
    )
      .bind(nowIso, existing.id, orgId)
      .first<WebAuthnCredentialRow>();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId,
      actorType: "human",
      actorId: userId,
      category: "token.revoke",
      action: "webauthn.credential.revoke",
      targetType: "webauthn_credential",
      targetId: existing.id,
      metadata: {
        credential_owner_user_id: existing.user_id,
      },
    });

    return c.json({ ok: true, credential: updated ? serializeCredential(updated) : null });
  });

  app.get("/orgs/:orgId/security/webauthn/policy", async (c) => {
    const auth = await requireWebAuthnHumanActor(c);
    if (!auth.ok) return auth.response;
    const { orgId } = auth.actor;

    const row = await c.env.DB.prepare(
      `SELECT * FROM v9_webauthn_stepup_policies WHERE org_id = ? LIMIT 1`,
    )
      .bind(orgId)
      .first<WebAuthnPolicyRow>();

    const effectiveRpId =
      row?.rp_id && isAllowedOrgRpId(row.rp_id.trim().toLowerCase(), c.env)
        ? row.rp_id.trim().toLowerCase()
        : resolveDefaultRpId(c);

    return c.json({ policy: serializePolicy(row ?? null, orgId, effectiveRpId) });
  });

  app.put("/orgs/:orgId/security/webauthn/policy", async (c) => {
    const auth = await requireWebAuthnHumanActor(c);
    if (!auth.ok) return auth.response;
    const { orgId, userId, isAdminOrOwner } = auth.actor;

    if (!isAdminOrOwner) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Organization owner or admin role is required to update WebAuthn step-up policy.",
      );
    }

    const parsed = await readWebAuthnJsonBody(c, false);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;

    const current = await c.env.DB.prepare(
      `SELECT * FROM v9_webauthn_stepup_policies WHERE org_id = ? LIMIT 1`,
    )
      .bind(orgId)
      .first<WebAuthnPolicyRow>();

    const parseFlagField = (val: unknown, fallback: number): number | null => {
      if (val === undefined) return fallback;
      if (typeof val === "boolean") return val ? 1 : 0;
      if (val === 0 || val === 1) return val;
      return null;
    };

    const nextMerge = parseFlagField(body.require_for_merge, current?.require_for_merge ?? 0);
    const nextRisky = parseFlagField(
      body.require_for_risky_approval,
      current?.require_for_risky_approval ?? 0,
    );

    let nextSpendCents = current?.require_for_critical_spend_cents ?? 0;
    if (body.require_for_critical_spend_cents !== undefined) {
      if (
        typeof body.require_for_critical_spend_cents !== "number" ||
        !Number.isSafeInteger(body.require_for_critical_spend_cents) ||
        body.require_for_critical_spend_cents < 0
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "require_for_critical_spend_cents must be a non-negative integer.",
        );
      }
      nextSpendCents = body.require_for_critical_spend_cents;
    }

    let nextRpId: string | null = current?.rp_id ?? null;
    if (body.rp_id !== undefined) {
      if (body.rp_id === null || body.rp_id === "") {
        nextRpId = null;
      } else if (typeof body.rp_id === "string") {
        const normalized = body.rp_id.trim().toLowerCase();
        if (!isAllowedOrgRpId(normalized, c.env)) {
          return jsonErr(
            c,
            400,
            "INVALID_RP_ID",
            "rp_id must match the configured relying party domain (or a subdomain thereof), or 'localhost' in non-production.",
          );
        }
        nextRpId = normalized;
      } else {
        return jsonErr(c, 400, "INVALID_INPUT", "rp_id must be a string or null.");
      }
    }

    if (nextMerge === null || nextRisky === null) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "require_for_merge and require_for_risky_approval must be booleans.",
      );
    }

    const allowBootstrap = body.allow_bootstrap === true;
    if ((nextMerge === 1 || nextRisky === 1 || nextSpendCents > 0) && !allowBootstrap) {
      const credCount = await c.env.DB.prepare(
        `SELECT COUNT(*) AS cnt
         FROM v9_webauthn_credentials
         WHERE org_id = ? AND user_id = ? AND status = 'active'`,
      )
        .bind(orgId, userId)
        .first<{ cnt: number }>();
      if ((credCount?.cnt ?? 0) < 1) {
        return jsonErr(
          c,
          409,
          "WEBAUTHN_CREDENTIAL_REQUIRED",
          "Register at least one active WebAuthn passkey before enabling mandatory step-up policy (or set allow_bootstrap: true).",
        );
      }
    }

    const nowIso = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `INSERT INTO v9_webauthn_stepup_policies (
         org_id, require_for_merge, require_for_risky_approval,
         require_for_critical_spend_cents, rp_id, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         require_for_merge = excluded.require_for_merge,
         require_for_risky_approval = excluded.require_for_risky_approval,
         require_for_critical_spend_cents = excluded.require_for_critical_spend_cents,
         rp_id = excluded.rp_id,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at
       RETURNING *`,
    )
      .bind(orgId, nextMerge, nextRisky, nextSpendCents, nextRpId, userId, nowIso)
      .first<WebAuthnPolicyRow>();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId,
      actorType: "human",
      actorId: userId,
      category: "role.change",
      action: "webauthn.policy.update",
      targetType: "organization",
      targetId: orgId,
      metadata: {
        require_for_merge: nextMerge === 1,
        require_for_risky_approval: nextRisky === 1,
        require_for_critical_spend_cents: nextSpendCents,
        rp_id: nextRpId,
      },
    });

    const effectiveRpId = nextRpId ?? resolveDefaultRpId(c);
    return c.json({ policy: serializePolicy(updated ?? null, orgId, effectiveRpId) });
  });

  app.post("/orgs/:orgId/security/webauthn/step-up/challenge", async (c) => {
    const auth = await requireWebAuthnHumanActor(c);
    if (!auth.ok) return auth.response;
    const parsed = await readWebAuthnJsonBody(c, false);
    if (!parsed.ok) return parsed.response;

    const { orgId, userId } = auth.actor;
    const body = parsed.body;
    const actionScope = typeof body.action_scope === "string" ? body.action_scope.trim() : "";
    const targetId = typeof body.target_id === "string" ? body.target_id.trim() : "";
    const rawPayloadDigest =
      typeof body.payload_digest === "string" ? body.payload_digest.trim() : "";

    if (
      !WEBAUTHN_ACTION_SCOPES.has(actionScope) ||
      !targetId ||
      targetId.length > 256 ||
      !rawPayloadDigest ||
      rawPayloadDigest.length > 256
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "action_scope, target_id, and payload_digest are required for step-up challenges.",
      );
    }

    const payloadDigest =
      actionScope === "approve_merge" ? rawPayloadDigest.toLowerCase() : rawPayloadDigest;

    const txDigestSha256 = await computeWebAuthnTxDigest({
      action_scope: actionScope,
      org_id: orgId,
      payload_digest: payloadDigest,
      target_id: targetId,
      user_id: userId,
    });

    const rpId = await resolveEffectiveOrgRpId(c, orgId);
    const randomPrefix = new Uint8Array(16);
    crypto.getRandomValues(randomPrefix);
    const digestPrefixBytes = hexToBytes(txDigestSha256.slice(0, 32));
    const challengeBytes = new Uint8Array(32);
    challengeBytes.set(randomPrefix, 0);
    challengeBytes.set(digestPrefixBytes, 16);
    const challengeB64Url = encodeBase64Url(challengeBytes);

    const challengeId = `wch_${randomHex(16)}`;
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + CHALLENGE_TTL_MS).toISOString();

    const [, credRows] = await Promise.all([
      c.env.DB.prepare(
        `INSERT INTO v9_webauthn_challenges (
           id, org_id, user_id, ceremony, challenge_b64url, rp_id,
           action_scope, target_id, tx_digest_sha256, status, expires_at, consumed_at, created_at
         ) VALUES (?, ?, ?, 'step_up', ?, ?, ?, ?, ?, 'pending', ?, NULL, ?)`,
      )
        .bind(
          challengeId,
          orgId,
          userId,
          challengeB64Url,
          rpId,
          actionScope,
          targetId,
          txDigestSha256,
          expiresAt,
          createdAt,
        )
        .run(),
      c.env.DB.prepare(
        `SELECT credential_id_b64url, transports_json
         FROM v9_webauthn_credentials
         WHERE org_id = ? AND user_id = ? AND status = 'active'
         ORDER BY created_at DESC`,
      )
        .bind(orgId, userId)
        .all<{ credential_id_b64url: string; transports_json: string }>(),
    ]);

    const allowCredentials = (credRows.results ?? []).map((row) => ({
      type: "public-key" as const,
      id: row.credential_id_b64url,
      transports: parseTransports(row.transports_json),
    }));

    return c.json({
      challenge_id: challengeId,
      challenge_b64url: challengeB64Url,
      rp_id: rpId,
      action_scope: actionScope,
      target_id: targetId,
      tx_digest_sha256: txDigestSha256,
      user_verification: "required",
      allow_credentials: allowCredentials,
      timeout_ms: CHALLENGE_TTL_MS,
      expires_at: expiresAt,
    });
  });

  app.post("/orgs/:orgId/security/webauthn/step-up/verify", async (c) => {
    const auth = await requireWebAuthnHumanActor(c);
    if (!auth.ok) return auth.response;
    const parsed = await readWebAuthnJsonBody(c, false);
    if (!parsed.ok) return parsed.response;

    const { orgId, userId } = auth.actor;
    const body = parsed.body;

    const challengeId = typeof body.challenge_id === "string" ? body.challenge_id.trim() : "";
    const credentialIdB64Url =
      typeof body.credential_id_b64url === "string"
        ? body.credential_id_b64url.trim()
        : typeof body.credential_id === "string"
          ? body.credential_id.trim()
          : "";
    const authDataRaw =
      typeof body.authenticator_data_b64url === "string"
        ? body.authenticator_data_b64url.trim()
        : typeof body.authenticatorData === "string"
          ? body.authenticatorData.trim()
          : "";
    const clientDataRaw =
      typeof body.client_data_json_b64url === "string"
        ? body.client_data_json_b64url.trim()
        : typeof body.clientDataJSON === "string"
          ? body.clientDataJSON.trim()
          : "";
    const signatureRaw =
      typeof body.signature_b64url === "string"
        ? body.signature_b64url.trim()
        : typeof body.signature === "string"
          ? body.signature.trim()
          : "";

    if (
      !CHALLENGE_ID_RE.test(challengeId) ||
      (!CREDENTIAL_ROW_ID_RE.test(credentialIdB64Url) &&
        !CREDENTIAL_B64URL_RE.test(credentialIdB64Url)) ||
      !authDataRaw ||
      !clientDataRaw ||
      !signatureRaw
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid WebAuthn step-up verification payload.");
    }

    const authDataBytes = decodeBase64Url(authDataRaw);
    const clientDataBytes = decodeBase64Url(clientDataRaw);
    const signatureBytes = decodeBase64Url(signatureRaw);
    if (!authDataBytes || !clientDataBytes || !signatureBytes) {
      return jsonErr(c, 400, "INVALID_INPUT", "Malformed base64url fields in step-up payload.");
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const challengeRow = await c.env.DB.prepare(
      `SELECT * FROM v9_webauthn_challenges
       WHERE id = ?
         AND org_id = ?
         AND user_id = ?
         AND ceremony = 'step_up'
         AND status = 'pending'
         AND expires_at > ?
       LIMIT 1`,
    )
      .bind(challengeId, orgId, userId, nowIso)
      .first<WebAuthnChallengeRow>();

    if (
      !challengeRow ||
      !challengeRow.action_scope ||
      !challengeRow.target_id ||
      !challengeRow.tx_digest_sha256
    ) {
      await c.env.DB.prepare(
        `UPDATE v9_webauthn_challenges
         SET status = 'expired'
         WHERE id = ? AND org_id = ? AND status = 'pending' AND expires_at <= ?`,
      )
        .bind(challengeId, orgId, nowIso)
        .run();
      return jsonErr(
        c,
        401,
        "WEBAUTHN_CHALLENGE_INVALID",
        "Step-up challenge is invalid, expired, or already consumed.",
      );
    }

    const credentialRow = await c.env.DB.prepare(
      `SELECT * FROM v9_webauthn_credentials
       WHERE org_id = ?
         AND user_id = ?
         AND (id = ? OR credential_id_b64url = ?)
         AND status = 'active'
       LIMIT 1`,
    )
      .bind(orgId, userId, credentialIdB64Url, credentialIdB64Url)
      .first<WebAuthnCredentialRow>();

    if (!credentialRow) {
      return jsonErr(
        c,
        401,
        "WEBAUTHN_CREDENTIAL_NOT_FOUND",
        "Active WebAuthn credential was not found for this user.",
      );
    }

    const clientDataCheck = verifyClientDataJson(
      clientDataBytes,
      "webauthn.get",
      challengeRow.challenge_b64url,
      challengeRow.rp_id,
    );
    if (!clientDataCheck.ok) {
      return jsonErr(c, 401, clientDataCheck.code, clientDataCheck.message);
    }

    const authDataCheck = await verifyAuthenticatorData(authDataBytes, challengeRow.rp_id);
    if (!authDataCheck.ok) {
      return jsonErr(c, 401, authDataCheck.code, authDataCheck.message);
    }

    const newSignCount = authDataCheck.signCount;
    if (credentialRow.sign_count > 0 || newSignCount > 0) {
      if (!(newSignCount > credentialRow.sign_count)) {
        return jsonErr(
          c,
          401,
          "WEBAUTHN_CLONE_DETECTED",
          "Authenticator signature counter regression detected (possible cloned credential).",
        );
      }
    }

    const spkiBytes = decodeBase64OrUrl(credentialRow.public_key_spki_b64);
    if (!spkiBytes) {
      return jsonErr(
        c,
        401,
        "WEBAUTHN_SIGNATURE_INVALID",
        "Stored public key could not be decoded.",
      );
    }
    const cryptoKey = await importWebAuthnVerifyKey(spkiBytes, credentialRow.alg);
    if (!cryptoKey) {
      return jsonErr(
        c,
        401,
        "WEBAUTHN_SIGNATURE_INVALID",
        "Stored public key could not be imported.",
      );
    }

    const validSignature = await verifyWebAuthnSignature(
      cryptoKey,
      credentialRow.alg,
      signatureBytes,
      authDataBytes,
      clientDataBytes,
    );
    if (!validSignature) {
      return jsonErr(
        c,
        401,
        "WEBAUTHN_SIGNATURE_INVALID",
        "WebAuthn assertion cryptographic signature verification failed.",
      );
    }

    // Persist the audit intent before mutating the credential counter or issuing a receipt.
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId,
      actorType: "human",
      actorId: userId,
      category: "task.approval",
      action: "webauthn.stepup.verify.intent",
      targetType: challengeRow.action_scope,
      targetId: challengeRow.target_id,
      metadata: {
        challenge_id: challengeRow.id,
        credential_id: credentialRow.id,
        tx_digest_sha256: challengeRow.tx_digest_sha256,
        sign_count: newSignCount,
        origin: clientDataCheck.origin,
      },
    });

    const receiptToken = `wsrt_${randomHex(24)}`;
    const receiptTokenSha256 = await sha256Hex(receiptToken);
    const receiptId = `wsr_${randomHex(16)}`;
    const expiresAt = new Date(nowMs + RECEIPT_TTL_MS).toISOString();

    // Counter advancement, challenge consumption, and receipt issuance must commit together.
    // Otherwise a storage failure after either first mutation could strand recovery state.
    const batchResults = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE v9_webauthn_credentials
         SET sign_count = ?, last_used_at = ?
         WHERE id = ?
           AND org_id = ?
           AND user_id = ?
           AND status = 'active'
           AND ((? = 0 AND sign_count = 0) OR ? > sign_count)`,
      ).bind(newSignCount, nowIso, credentialRow.id, orgId, userId, newSignCount, newSignCount),
      c.env.DB.prepare(
        `UPDATE v9_webauthn_challenges
         SET status = 'consumed', consumed_at = ?
         WHERE id = ?
           AND org_id = ?
           AND user_id = ?
           AND ceremony = 'step_up'
           AND status = 'pending'
           AND expires_at > ?`,
      ).bind(nowIso, challengeId, orgId, userId, nowIso),
      c.env.DB.prepare(
        `INSERT INTO v9_webauthn_stepup_receipts (
           id, org_id, user_id, credential_id, challenge_id,
           action_scope, target_id, tx_digest_sha256, receipt_token_sha256,
           status, expires_at, redeemed_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, NULL, ?)`,
      ).bind(
        receiptId,
        orgId,
        userId,
        credentialRow.id,
        challengeRow.id,
        challengeRow.action_scope,
        challengeRow.target_id,
        challengeRow.tx_digest_sha256,
        receiptTokenSha256,
        expiresAt,
        nowIso,
      ),
    ]);
    const counterChanges = batchResults[0]?.meta?.changes ?? 0;
    const challengeChanges = batchResults[1]?.meta?.changes ?? 0;
    const receiptChanges = batchResults[2]?.meta?.changes ?? 0;

    if (counterChanges !== 1 || challengeChanges !== 1 || receiptChanges !== 1) {
      return jsonErr(
        c,
        401,
        counterChanges !== 1 ? "WEBAUTHN_CLONE_DETECTED" : "WEBAUTHN_CHALLENGE_INVALID",
        counterChanges !== 1
          ? "Concurrent authenticator counter replay detected."
          : "Step-up challenge is invalid, expired, or already consumed.",
      );
    }

    return c.json({
      step_up_receipt: receiptToken,
      receipt_id: receiptId,
      action_scope: challengeRow.action_scope,
      target_id: challengeRow.target_id,
      tx_digest_sha256: challengeRow.tx_digest_sha256,
      expires_at: expiresAt,
    });
  });
}
