import {
  isChangedPath,
  isId,
  pathCoveredByGlobs,
  redactSecrets,
  sameSecret,
  sha256Hex,
} from "@ai-company/domain";
import { isPermissionCode } from "@ai-company/policy";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { applyD1BookmarkHeader, openReadDbSession } from "./d1-session";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal, resolveHttpPrincipalDetails } from "./http-principal";
import { verifyPlatformAdmin } from "./platform-admin";
import { bumped, limitedBody } from "./platform-control";
import { isHostedRunnerJob, isPushDeliveryJob } from "./push-queue";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import {
  compileAbacPolicySet,
  evaluateAbacDecision,
  type AbacDefaultEffect,
  type V9AbacPolicyRow,
  type V9AgentCapabilitySandboxRow,
} from "./v9-abac-simulator";
import { canonicalizeJcs } from "./v9-agent-firewall";
import {
  appendImmutableAuditEvent,
  computeImmutableAuditHash,
  recordSensitiveAuditIfEnabled,
  resolveAuditChainKey,
  verifyImmutableAuditChain,
} from "./w1-audit-log";
import { clearAdminTenantThrottleCache } from "./w1-rate-limit";
import {
  enforceW7RoomRbacIfEnabled,
  isOrgAbuseLocked,
  resolveW7HumanRole,
} from "./w7-team-enterprise-growth";

declare global {
  interface Env {
    MERKLE_SIGNING_KEY_PKCS8_B64?: string;
    ENVIRONMENT?: string;
    ENV?: string;
  }
}

type EnvWithV9N4C = Env & {
  MERKLE_SIGNING_KEY_PKCS8_B64?: string;
  ENVIRONMENT?: string;
  ENV?: string;
};

type EnvVars<TBindings extends Env = Env> = {
  Bindings: TBindings;
  Variables: { requestId: string };
};

type Ctx = Context<EnvVars<Env>>;

const MAX_BODY_BYTES = 65_536;
const MIN_EPHEMERAL_TTL_SEC = 60;
const MAX_EPHEMERAL_TTL_SEC = 600;
const DEFAULT_EPHEMERAL_TTL_SEC = 300;
const DPOP_CLOCK_SKEW_SEC = 120;
const DPOP_REPLAY_RETENTION_SEC = 300;
const MAX_DPOP_JWT_CHARS = 8_192;
const MAX_DLQ_REPLAY_BATCH = 25;
const MAX_MERKLE_CHECKPOINT_LEAVES = 10_000;
const BREAK_GLASS_TTL_MS = 15 * 60_000;
const BREAK_GLASS_MIN_REASON_LEN = 12;

const BASE64URL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const JWK_THUMBPRINT_B64URL_RE = /^[A-Za-z0-9_-]{43}$/;
const EPHEMERAL_TOKEN_RE = /^kmr_ett_[0-9a-f]{48}$/;
const EPHEMERAL_TOKEN_ID_RE = /^ett_[0-9a-f]{32}$/;
const BREAK_GLASS_SESSION_ID_RE = /^bgs_[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const SCOPE_TOKEN_RE = /^[a-z][a-z0-9._:-]{1,63}$/;
const EMAIL_SCRUB_RE =
  /\b([A-Z0-9.!#$%&'*+/=?^_`{|}~-]+)@((?:[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?\.)+[A-Z]{2,63})\b/gi;

const READONLY_SCOPES = new Set(["room.read", "task.read", "artifact.read"]);
const DELEGATION_SCOPES = new Set([
  "task.create",
  "task.assign",
  "agent.invite",
  "agent.role.assign",
]);
const TERMINAL_TASK_STATES = new Set(["COMPLETED", "CANCELLED", "FAILED", "EXPIRED"]);
const FORBIDDEN_PRIVATE_JWK_FIELDS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"] as const;
const BREAK_GLASS_SCOPES = new Set(["metadata_inspect", "dlq_payload_inspect", "emergency_unlock"]);

export type BreakGlassScope = "metadata_inspect" | "dlq_payload_inspect" | "emergency_unlock";

export interface EcP256PublicJwk {
  crv: "P-256";
  kty: "EC";
  x: string;
  y: string;
}

export interface VerifyDpopProofInput {
  dpopJwt: string | undefined | null;
  expectedMethod: string;
  expectedUrl: string;
  expectedAccessToken?: string | null;
  expectedJkt?: string | null;
  nowSec?: number;
  db?: Pick<D1Database, "prepare"> | null;
  orgId?: string | null;
  replayTtlSec?: number;
}

export type VerifyDpopProofResult =
  | {
      ok: true;
      jkt: string;
      jti: string;
      iat: number;
      htm: string;
      htu: string;
      ath: string | null;
      jwk: EcP256PublicJwk;
    }
  | {
      ok: false;
      status: 401;
      code: "DPOP_PROOF_INVALID" | "DPOP_JKT_MISMATCH" | "DPOP_REPLAY_DETECTED";
      message: string;
    };

export interface EphemeralTaskTokenRow {
  id: string;
  org_id: string;
  room_id: string;
  task_id: string;
  employee_id: string;
  issued_by_user_id: string;
  token_sha256: string;
  dpop_jkt: string;
  attenuated_scopes_json: string;
  lease_globs_json: string;
  status: "active" | "revoked" | "expired";
  expires_at: string;
  created_at: string;
  revoked_at: string | null;
}

export interface AuditMerkleCheckpointRow {
  id: string;
  org_id: string;
  tree_size: number;
  last_seq: number;
  root_hash_hex: string;
  ed25519_pub_b64: string;
  sth_sig_b64: string;
  r2_worm_key: string | null;
  created_at: string;
}

export interface BreakGlassSessionRow {
  id: string;
  org_id: string;
  reason: string;
  scope: BreakGlassScope;
  requested_by_admin: string;
  countersigned_by_admin: string | null;
  status: "pending_countersign" | "active" | "expired" | "revoked";
  customer_audit_receipt_id: string | null;
  expires_at: string | null;
  created_at: string;
  activated_at: string | null;
}

export interface AdminTenantThrottleRow {
  org_id: string;
  max_rpm: number;
  reason: string;
  expires_at: string;
  throttled_by_admin: string;
  updated_at: string;
}

const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

let ephemeralIsolateMerkleKeyPromise: Promise<{
  privateKey: CryptoKey;
  publicKeySpkiB64: string;
}> | null = null;

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!HEX64_RE.test(hex) || hex.length % 2 !== 0) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeStrictBase64Url(segment: string): Uint8Array | null {
  if (!segment || !BASE64URL_SEGMENT_RE.test(segment) || segment.length % 4 === 1) {
    return null;
  }
  const padded =
    segment.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (segment.length % 4)) % 4);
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
  const normalized = trimmed.replaceAll("-", "+").replaceAll("_", "/").replace(/=+$/, "");
  if (normalized.length % 4 === 1) {
    return null;
  }
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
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

function parseJsonArrayStrings(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 503,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  c.header("cache-control", "no-store");
  c.header("x-content-type-options", "nosniff");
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

async function readLimitedJsonObject(
  c: Ctx,
  options?: { allowEmpty?: boolean },
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const declared = c.req.header("content-length");
  if (declared !== undefined && declared.trim() !== "") {
    const parsedLen = Number(declared);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > MAX_BODY_BYTES) {
      return {
        ok: false,
        response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB limit."),
      };
    }
  }
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, MAX_BODY_BYTES);
  } catch {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "Invalid request body."),
    };
  }
  if (raw === null) {
    return {
      ok: false,
      response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB limit."),
    };
  }
  if (raw.trim() === "") {
    if (options?.allowEmpty) {
      return { ok: true, value: {} };
    }
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "JSON object body is required."),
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

function validatePublicEcP256Jwk(candidate: unknown): EcP256PublicJwk | null {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const rec = candidate as Record<string, unknown>;
  for (const forbidden of FORBIDDEN_PRIVATE_JWK_FIELDS) {
    if (Object.hasOwn(rec, forbidden) && rec[forbidden] !== undefined) {
      return null;
    }
  }
  if (rec.kty !== "EC" || rec.crv !== "P-256") {
    return null;
  }
  if (typeof rec.x !== "string" || typeof rec.y !== "string") {
    return null;
  }
  const xBytes = decodeStrictBase64Url(rec.x);
  const yBytes = decodeStrictBase64Url(rec.y);
  if (!xBytes || !yBytes || xBytes.byteLength !== 32 || yBytes.byteLength !== 32) {
    return null;
  }
  return {
    crv: "P-256",
    kty: "EC",
    x: rec.x,
    y: rec.y,
  };
}

/**
 * Computes the RFC 7638 JWK Thumbprint (`jkt`) for a public `EC` `P-256` JWK:
 * `base64url(SHA-256('{"crv":"P-256","kty":"EC","x":"...","y":"..."}'))`.
 */
export async function computeEcP256JwkThumbprintB64Url(jwkInput: {
  crv: string;
  kty: string;
  x: string;
  y: string;
  d?: unknown;
}): Promise<string> {
  const valid = validatePublicEcP256Jwk(jwkInput);
  if (!valid) {
    throw new Error("INVALID_EC_P256_PUBLIC_JWK");
  }
  const canonical = `{"crv":"P-256","kty":"EC","x":${JSON.stringify(valid.x)},"y":${JSON.stringify(valid.y)}}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return bytesToBase64Url(new Uint8Array(digest));
}

/** Computes RFC 9449 `ath = base64url(SHA-256(ASCII(access_token)))`. */
export async function computeDpopAccessTokenHashB64Url(accessTokenAscii: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(accessTokenAscii));
  return bytesToBase64Url(new Uint8Array(digest));
}

function isUnreservedRfc3986Octet(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    byte === 0x2d || // -
    byte === 0x2e || // .
    byte === 0x5f || // _
    byte === 0x7e // ~
  );
}

function normalizeRfc3986Pathname(pathname: string): string {
  return pathname.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) => {
    const byte = Number.parseInt(hex, 16);
    if (isUnreservedRfc3986Octet(byte)) {
      return String.fromCharCode(byte);
    }
    return `%${hex.toUpperCase()}`;
  });
}

/**
 * Strips query (`?`) and fragment (`#`) per RFC 9449 Section 4.2 (`htu`),
 * and normalizes unreserved percent-encoded octets in `pathname` per RFC 3986 Section 6.2.2.2.
 */
export function normalizeDpopHtu(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    parsed.pathname = normalizeRfc3986Pathname(parsed.pathname);
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Verifies an RFC 9449 `DPoP` Proof JWT (`typ="dpop+jwt"`, `alg="ES256"`, public P-256 `jwk`
 * without `d`, `htm`, `htu`, `jti`, `iat` within `±120s`, optional `ath` and `expectedJkt`,
 * Web Crypto `ECDSA P-256` signature, and atomic D1 `v9_dpop_jti_replays` replay prevention).
 */
export async function verifyDpopProofJwt(
  input: VerifyDpopProofInput,
): Promise<VerifyDpopProofResult> {
  const rawJwt = typeof input.dpopJwt === "string" ? input.dpopJwt.trim() : "";
  if (!rawJwt || rawJwt.length > MAX_DPOP_JWT_CHARS) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "Missing or oversized DPoP proof JWT.",
    };
  }

  const segments = rawJwt.split(".");
  if (segments.length !== 3) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "DPoP proof must be a compact 3-part JWT.",
    };
  }

  const [headerSeg, payloadSeg, sigSeg] = segments as [string, string, string];
  const headerBytes = decodeStrictBase64Url(headerSeg);
  const payloadBytes = decodeStrictBase64Url(payloadSeg);
  const sigBytes = decodeStrictBase64Url(sigSeg);
  if (!headerBytes || !payloadBytes || !sigBytes || sigBytes.byteLength !== 64) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "Malformed DPoP JWT encoding or ES256 signature length.",
    };
  }

  let headerObj: unknown;
  let payloadObj: unknown;
  try {
    const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
    headerObj = JSON.parse(dec.decode(headerBytes));
    payloadObj = JSON.parse(dec.decode(payloadBytes));
  } catch {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "DPoP JWT header or payload is not valid UTF-8 JSON.",
    };
  }

  if (
    !headerObj ||
    typeof headerObj !== "object" ||
    Array.isArray(headerObj) ||
    !payloadObj ||
    typeof payloadObj !== "object" ||
    Array.isArray(payloadObj)
  ) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "DPoP JWT header and payload must be JSON objects.",
    };
  }

  const header = headerObj as Record<string, unknown>;
  const payload = payloadObj as Record<string, unknown>;

  if (header.typ !== "dpop+jwt" || header.alg !== "ES256") {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "DPoP header must specify typ='dpop+jwt' and alg='ES256'.",
    };
  }

  const publicJwk = validatePublicEcP256Jwk(header.jwk);
  if (!publicJwk) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "DPoP header must contain a valid public EC P-256 jwk without private key material.",
    };
  }

  const expectedHtm = input.expectedMethod.trim().toUpperCase();
  const expectedHtu = normalizeDpopHtu(input.expectedUrl);
  if (!expectedHtm || !expectedHtu) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "Expected HTTP method or URL is invalid for DPoP verification.",
    };
  }

  if (payload.htm !== expectedHtm) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "DPoP htm claim does not match request HTTP method.",
    };
  }

  if (
    typeof payload.htu !== "string" ||
    payload.htu.includes("?") ||
    payload.htu.includes("#") ||
    normalizeDpopHtu(payload.htu) !== expectedHtu
  ) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "DPoP htu claim does not match request target URI without query or fragment.",
    };
  }

  if (
    typeof payload.jti !== "string" ||
    payload.jti.length < 8 ||
    payload.jti.length > 128 ||
    Array.from(payload.jti).some((ch) => {
      const code = ch.charCodeAt(0);
      return code <= 32 || code === 127;
    })
  ) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "DPoP jti claim must be 8..128 printable non-whitespace ASCII characters.",
    };
  }

  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  if (
    typeof payload.iat !== "number" ||
    !Number.isSafeInteger(payload.iat) ||
    Math.abs(payload.iat - nowSec) > DPOP_CLOCK_SKEW_SEC
  ) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "DPoP iat claim is missing or outside the ±120s freshness window.",
    };
  }

  let verifiedAth: string | null = null;
  if (typeof input.expectedAccessToken === "string" && input.expectedAccessToken.length > 0) {
    if (typeof payload.ath !== "string" || !BASE64URL_SEGMENT_RE.test(payload.ath)) {
      return {
        ok: false,
        status: 401,
        code: "DPOP_PROOF_INVALID",
        message: "DPoP ath claim is required when presenting a sender-constrained token.",
      };
    }
    const expectedAth = await computeDpopAccessTokenHashB64Url(input.expectedAccessToken);
    if (!sameSecret(payload.ath, expectedAth)) {
      return {
        ok: false,
        status: 401,
        code: "DPOP_PROOF_INVALID",
        message: "DPoP ath claim does not match presented access token SHA-256 digest.",
      };
    }
    verifiedAth = payload.ath;
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        x: publicJwk.x,
        y: publicJwk.y,
        ext: true,
      },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
  } catch {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "DPoP EC P-256 public key could not be imported.",
    };
  }

  const signingInput = new TextEncoder().encode(`${headerSeg}.${payloadSeg}`);
  let sigValid: boolean;
  try {
    sigValid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      cryptoKey,
      sigBytes as BufferSource,
      signingInput,
    );
  } catch {
    sigValid = false;
  }
  if (!sigValid) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "DPoP ES256 signature verification failed.",
    };
  }

  const jkt = await computeEcP256JwkThumbprintB64Url(publicJwk);
  if (typeof input.expectedJkt === "string" && input.expectedJkt.length > 0) {
    if (!sameSecret(jkt, input.expectedJkt)) {
      return {
        ok: false,
        status: 401,
        code: "DPOP_JKT_MISMATCH",
        message: "DPoP proof JWK thumbprint does not match token cnf.jkt binding.",
      };
    }
  }

  if (input.db && input.orgId) {
    const nowIso = new Date(nowSec * 1000).toISOString();
    await input.db
      .prepare(
        `DELETE FROM v9_dpop_jti_replays
         WHERE jti_hash IN (
           SELECT jti_hash FROM v9_dpop_jti_replays WHERE expires_at <= ? LIMIT 100
         )`,
      )
      .bind(nowIso)
      .run()
      .catch(() => undefined);

    const jtiHash = await sha256Hex(`${input.orgId}:${payload.jti}`);
    const replayTtl = Math.max(
      DPOP_CLOCK_SKEW_SEC,
      input.replayTtlSec ?? DPOP_REPLAY_RETENTION_SEC,
    );
    const expiresAt = new Date((nowSec + replayTtl) * 1000).toISOString();
    const insertRes = await input.db
      .prepare(
        `INSERT INTO v9_dpop_jti_replays (jti_hash, org_id, expires_at)
         VALUES (?, ?, ?)
         ON CONFLICT(jti_hash) DO NOTHING`,
      )
      .bind(jtiHash, input.orgId, expiresAt)
      .run();
    if ((insertRes.meta?.changes ?? 0) === 0) {
      return {
        ok: false,
        status: 401,
        code: "DPOP_REPLAY_DETECTED",
        message: "DPoP proof jti replay detected.",
      };
    }
  }

  return {
    ok: true,
    jkt,
    jti: payload.jti,
    iat: payload.iat,
    htm: expectedHtm,
    htu: expectedHtu,
    ath: verifiedAth,
    jwk: publicJwk,
  };
}

function extractDpopAuthorizationToken(authHeader: string | undefined | null): string | null {
  if (!authHeader) return null;
  const match = /^DPoP\s+(\S+)$/i.exec(authHeader.trim());
  if (!match?.[1]) return null;
  return EPHEMERAL_TOKEN_RE.test(match[1]) ? match[1] : null;
}

/**
 * Verifies a sender-constrained `Authorization: DPoP kmr_ett_<48hex>` + `DPoP: <jwt>` request
 * against `v9_ephemeral_task_tokens`, enforcing expiry, revocation, `cnf.jkt` binding, `jti`
 * anti-replay, `attenuated_scopes_json`, and `lease_globs_json` path coverage.
 */
export async function verifyDpopEphemeralTaskToken(
  env: Env,
  input: {
    orgId: string;
    roomId: string;
    taskId: string;
    authorizationHeader: string | undefined | null;
    dpopHeader: string | undefined | null;
    method: string;
    url: string;
    requiredScopes?: string[];
    targetPaths?: string[];
    nowMs?: number;
  },
): Promise<
  | {
      ok: true;
      tokenId: string;
      orgId: string;
      roomId: string;
      taskId: string;
      employeeId: string;
      dpopJkt: string;
      attenuatedScopes: string[];
      leaseGlobs: string[];
      expiresAt: string;
    }
  | {
      ok: false;
      status: 401 | 403;
      code:
        | "DPOP_PROOF_INVALID"
        | "DPOP_JKT_MISMATCH"
        | "DPOP_REPLAY_DETECTED"
        | "TOKEN_EXPIRED"
        | "TOKEN_REVOKED"
        | "SCOPE_ATTENUATED_DENIED";
      message: string;
    }
> {
  const rawToken = extractDpopAuthorizationToken(input.authorizationHeader);
  if (!rawToken) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "Authorization header must use 'DPoP kmr_ett_<48hex>'.",
    };
  }

  const tokenSha256 = await sha256Hex(rawToken);
  const row = await env.DB.prepare(
    `SELECT id, org_id, room_id, task_id, employee_id, issued_by_user_id, token_sha256,
            dpop_jkt, attenuated_scopes_json, lease_globs_json, status, expires_at,
            created_at, revoked_at
     FROM v9_ephemeral_task_tokens
     WHERE token_sha256 = ? AND org_id = ? AND room_id = ? AND task_id = ?
     LIMIT 1`,
  )
    .bind(tokenSha256, input.orgId, input.roomId, input.taskId)
    .first<EphemeralTaskTokenRow>();

  if (!row) {
    return {
      ok: false,
      status: 401,
      code: "DPOP_PROOF_INVALID",
      message: "Ephemeral task token is invalid or not bound to this task.",
    };
  }

  if (row.status === "revoked" || row.revoked_at !== null) {
    return {
      ok: false,
      status: 401,
      code: "TOKEN_REVOKED",
      message: "Ephemeral task token has been revoked.",
    };
  }

  const nowMs = input.nowMs ?? Date.now();
  const expiresMs = Date.parse(row.expires_at);
  if (row.status === "expired" || !Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    if (row.status === "active") {
      await env.DB.prepare(
        `UPDATE v9_ephemeral_task_tokens SET status = 'expired' WHERE id = ? AND status = 'active'`,
      )
        .bind(row.id)
        .run()
        .catch(() => undefined);
    }
    return {
      ok: false,
      status: 401,
      code: "TOKEN_EXPIRED",
      message: "Ephemeral task token has expired.",
    };
  }

  const proof = await verifyDpopProofJwt({
    dpopJwt: input.dpopHeader,
    expectedMethod: input.method,
    expectedUrl: input.url,
    expectedAccessToken: rawToken,
    expectedJkt: row.dpop_jkt,
    nowSec: Math.floor(nowMs / 1000),
    db: env.DB,
    orgId: input.orgId,
  });
  if (!proof.ok) {
    return proof;
  }

  const liveActorState = await env.DB.prepare(
    `SELECT
       (SELECT e.status FROM employees e WHERE e.org_id = ? AND e.id = ? LIMIT 1) AS emp_status,
       (SELECT m.status FROM room_memberships m
        WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ?
        LIMIT 1) AS membership_status,
       (SELECT rr.role FROM room_roles rr
        WHERE rr.org_id = ? AND rr.room_id = ? AND rr.actor_type = 'employee' AND rr.actor_id = ?
        LIMIT 1) AS emp_room_role,
       (SELECT t.state FROM tasks t
        WHERE t.org_id = ? AND t.room_id = ? AND t.id = ?
        LIMIT 1) AS task_state`,
  )
    .bind(
      row.org_id,
      row.employee_id,
      row.org_id,
      row.room_id,
      row.employee_id,
      row.org_id,
      row.room_id,
      row.employee_id,
      row.org_id,
      row.room_id,
      row.task_id,
    )
    .first<{
      emp_status: string | null;
      membership_status: string | null;
      emp_room_role: string | null;
      task_state: string | null;
    }>();

  if (!liveActorState || liveActorState.emp_status !== "active") {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "Bound employee is no longer active.",
    };
  }
  if (liveActorState.membership_status !== "active") {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "Bound employee is no longer an active member of this room.",
    };
  }
  if (!liveActorState.task_state || TERMINAL_TASK_STATES.has(liveActorState.task_state)) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "Bound task is no longer active.",
    };
  }

  const attenuatedScopes = parseJsonArrayStrings(row.attenuated_scopes_json);
  const attenuatedSet = new Set(attenuatedScopes);
  const leaseGlobs = parseJsonArrayStrings(row.lease_globs_json);
  const liveReadonlyRole = liveActorState.emp_room_role === "agent_readonly";

  for (const reqScope of input.requiredScopes ?? []) {
    if (!attenuatedSet.has(reqScope) || (liveReadonlyRole && !READONLY_SCOPES.has(reqScope))) {
      return {
        ok: false,
        status: 403,
        code: "SCOPE_ATTENUATED_DENIED",
        message: `Scope '${reqScope}' is outside the token's attenuated capabilities.`,
      };
    }
  }

  const targetPaths = input.targetPaths ?? [];
  if (targetPaths.length > 0) {
    const liveTaskLeaseGlobs = new Set<string>();
    let queriedTaskDo = false;
    if (env.TASK && typeof env.TASK.getByName === "function") {
      try {
        const orgTaskStub = env.TASK.getByName(`tasks:${row.org_id}`);
        const doLeases = await orgTaskStub.listLeases({
          orgId: row.org_id,
          employeeId: row.employee_id,
          roomId: row.room_id,
          onlyMine: true,
        });
        if (doLeases && doLeases.decision === "ALLOW" && Array.isArray(doLeases.leases)) {
          queriedTaskDo = true;
          for (const lease of doLeases.leases) {
            const holder = (lease as { holderId?: string }).holderId ?? lease.employeeId;
            const expiresOk =
              typeof lease.expiresAt === "string" && Date.parse(lease.expiresAt) > nowMs;
            const statusOk = lease.status === undefined || lease.status === "active";
            if (
              lease.taskId === row.task_id &&
              holder === row.employee_id &&
              statusOk &&
              expiresOk
            ) {
              for (const glob of lease.paths ?? []) {
                if (typeof glob === "string" && glob.trim()) {
                  liveTaskLeaseGlobs.add(glob.trim());
                }
              }
            }
          }
        }
      } catch {
        // Fallback to task:<taskId> handle below if mocked by task:<taskId>.
      }

      if (!queriedTaskDo) {
        try {
          const perTaskStub = env.TASK.getByName(`task:${row.task_id}`) as unknown as {
            listLeases: (arg?: unknown) => Promise<unknown>;
          };
          const rawRes = await perTaskStub.listLeases({
            orgId: row.org_id,
            employeeId: row.employee_id,
            roomId: row.room_id,
            onlyMine: true,
          });
          const leaseArr = Array.isArray(rawRes)
            ? rawRes
            : rawRes &&
                typeof rawRes === "object" &&
                (!("decision" in rawRes) ||
                  (rawRes as { decision?: string }).decision === "ALLOW") &&
                Array.isArray((rawRes as { leases?: unknown }).leases)
              ? (rawRes as { leases: unknown[] }).leases
              : null;
          if (leaseArr) {
            queriedTaskDo = true;
            for (const item of leaseArr) {
              if (!item || typeof item !== "object") continue;
              const rec = item as Record<string, unknown>;
              const holder =
                typeof rec.holderId === "string"
                  ? rec.holderId
                  : typeof rec.employeeId === "string"
                    ? rec.employeeId
                    : "";
              const expStr =
                typeof rec.expiresAt === "string"
                  ? rec.expiresAt
                  : typeof rec.expires_at === "string"
                    ? rec.expires_at
                    : "";
              const expiresOk = expStr ? Date.parse(expStr) > nowMs : false;
              const statusOk = rec.status === undefined || rec.status === "active";
              const taskMatches = rec.taskId === undefined || rec.taskId === row.task_id;
              const rawPaths = Array.isArray(rec.paths)
                ? rec.paths
                : Array.isArray(rec.globs)
                  ? rec.globs
                  : typeof rec.glob === "string"
                    ? [rec.glob]
                    : [];
              if (taskMatches && holder === row.employee_id && statusOk && expiresOk) {
                for (const g of rawPaths) {
                  if (typeof g === "string" && g.trim()) {
                    liveTaskLeaseGlobs.add(g.trim());
                  }
                }
              }
            }
          }
        } catch {
          // Ignore fallback RPC error; fail closed below if liveTaskLeaseGlobs is empty.
        }
      }
    }

    if (!queriedTaskDo) {
      const nowIso = new Date(nowMs).toISOString();
      const d1Leases = await env.DB.prepare(
        `SELECT paths_json
         FROM leases
         WHERE org_id = ? AND task_id = ? AND employee_id = ?
           AND status = 'active' AND expires_at > ?`,
      )
        .bind(row.org_id, row.task_id, row.employee_id, nowIso)
        .all<{ paths_json: string }>()
        .catch(() => ({ results: [] as Array<{ paths_json: string }> }));
      for (const lr of d1Leases.results ?? []) {
        for (const g of parseJsonArrayStrings(lr.paths_json)) {
          if (g.trim()) {
            liveTaskLeaseGlobs.add(g.trim());
          }
        }
      }
    }

    const activeLiveGlobs = Array.from(liveTaskLeaseGlobs);
    const sandboxRow = await env.DB.prepare(
      `SELECT allowed_repo_path_globs_json, enforcement_mode
       FROM v9_agent_capability_sandboxes
       WHERE org_id = ? AND employee_id = ?
       LIMIT 1`,
    )
      .bind(input.orgId, row.employee_id)
      .first<{ allowed_repo_path_globs_json: string; enforcement_mode: string }>()
      .catch(() => null);
    const enforceSandboxGlobs =
      sandboxRow?.enforcement_mode === "ENFORCE"
        ? parseJsonArrayStrings(sandboxRow.allowed_repo_path_globs_json)
        : null;

    for (const rawPath of targetPaths) {
      const cleaned = rawPath.trim();
      if (!isChangedPath(cleaned)) {
        return {
          ok: false,
          status: 403,
          code: "SCOPE_ATTENUATED_DENIED",
          message: "Target repository path is invalid.",
        };
      }
      if (
        leaseGlobs.length === 0 ||
        !pathCoveredByGlobs(cleaned, leaseGlobs) ||
        activeLiveGlobs.length === 0 ||
        !pathCoveredByGlobs(cleaned, activeLiveGlobs)
      ) {
        return {
          ok: false,
          status: 403,
          code: "SCOPE_ATTENUATED_DENIED",
          message: `Repository path '${cleaned}' is outside the task's active file leases.`,
        };
      }
      if (
        enforceSandboxGlobs &&
        !enforceSandboxGlobs.includes("**") &&
        (enforceSandboxGlobs.length === 0 || !pathCoveredByGlobs(cleaned, enforceSandboxGlobs))
      ) {
        return {
          ok: false,
          status: 403,
          code: "SCOPE_ATTENUATED_DENIED",
          message: `Repository path '${cleaned}' is outside the agent capability sandbox.`,
        };
      }
    }
  }

  return {
    ok: true,
    tokenId: row.id,
    orgId: row.org_id,
    roomId: row.room_id,
    taskId: row.task_id,
    employeeId: row.employee_id,
    dpopJkt: row.dpop_jkt,
    attenuatedScopes,
    leaseGlobs,
    expiresAt: row.expires_at,
  };
}

// ============================================================================
// Part 2: RFC 9162 Section 2.1 Merkle Hash Tree & Ed25519 Signed Tree Head
// ============================================================================

function largestPowerOfTwoStrictlyLessThan(n: number): number {
  let k = 1;
  while (k * 2 < n) {
    k *= 2;
  }
  return k;
}

async function computeMerkleLeafHashBytes(seq: number, entryHash: string): Promise<Uint8Array> {
  const payload = new TextEncoder().encode(`${seq}:${entryHash}`);
  const buf = new Uint8Array(1 + payload.byteLength);
  buf[0] = 0x00;
  buf.set(payload, 1);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
}

async function computeMerkleNodeHashBytes(
  left: Uint8Array,
  right: Uint8Array,
): Promise<Uint8Array> {
  const buf = new Uint8Array(1 + left.byteLength + right.byteLength);
  buf[0] = 0x01;
  buf.set(left, 1);
  buf.set(right, 1 + left.byteLength);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
}

/** Computes RFC 9162 leaf hash `SHA-256(0x00 || UTF8(seq + ":" + entry_hash))` as lowercase hex. */
export async function computeMerkleLeafHashHex(seq: number, entryHash: string): Promise<string> {
  return bytesToHex(await computeMerkleLeafHashBytes(seq, entryHash));
}

async function computeMthBytesFromLeaves(
  leaves: readonly Uint8Array[],
  start: number,
  end: number,
): Promise<Uint8Array> {
  const n = end - start;
  if (n === 0) {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(0)));
  }
  if (n === 1) {
    return leaves[start]!;
  }
  const k = largestPowerOfTwoStrictlyLessThan(n);
  const [left, right] = await Promise.all([
    computeMthBytesFromLeaves(leaves, start, start + k),
    computeMthBytesFromLeaves(leaves, start + k, end),
  ]);
  return computeMerkleNodeHashBytes(left, right);
}

/**
 * Computes the RFC 9162 Section 2.1.1 Merkle Tree Hash (`MTH(D_n)`) over pre-hashed
 * 64-character hex leaf hashes.
 */
export async function computeMerkleTreeHeadHex(leafHashesHex: readonly string[]): Promise<string> {
  const leafBytes: Uint8Array[] = [];
  for (const h of leafHashesHex) {
    const parsed = hexToBytes(h);
    if (!parsed || parsed.byteLength !== 32) {
      throw new Error("INVALID_MERKLE_LEAF_HASH");
    }
    leafBytes.push(parsed);
  }
  const rootBytes = await computeMthBytesFromLeaves(leafBytes, 0, leafBytes.length);
  return bytesToHex(rootBytes);
}

async function buildInclusionPathBytes(
  leaves: readonly Uint8Array[],
  start: number,
  end: number,
  relIndex: number,
): Promise<Uint8Array[]> {
  const n = end - start;
  if (n <= 1) {
    return [];
  }
  const k = largestPowerOfTwoStrictlyLessThan(n);
  if (relIndex < k) {
    const [subPath, rightSibling] = await Promise.all([
      buildInclusionPathBytes(leaves, start, start + k, relIndex),
      computeMthBytesFromLeaves(leaves, start + k, end),
    ]);
    return [...subPath, rightSibling];
  }
  const [subPath, leftSibling] = await Promise.all([
    buildInclusionPathBytes(leaves, start + k, end, relIndex - k),
    computeMthBytesFromLeaves(leaves, start, start + k),
  ]);
  return [...subPath, leftSibling];
}

/**
 * Generates an RFC 9162 Section 2.1.3 bottom-up Merkle inclusion audit path (`PATH(m, D_n)`)
 * for `leafIndex` (`0 <= leafIndex < leaves.length`) from hex leaf hashes.
 */
export async function computeMerkleInclusionProof(
  leafHashesHex: readonly string[],
  leafIndex: number,
): Promise<string[]> {
  if (
    !Number.isSafeInteger(leafIndex) ||
    leafIndex < 0 ||
    leafIndex >= leafHashesHex.length ||
    leafHashesHex.length < 1
  ) {
    throw new Error("MERKLE_LEAF_INDEX_OUT_OF_RANGE");
  }
  const leafBytes: Uint8Array[] = [];
  for (const h of leafHashesHex) {
    const parsed = hexToBytes(h);
    if (!parsed || parsed.byteLength !== 32) {
      throw new Error("INVALID_MERKLE_LEAF_HASH");
    }
    leafBytes.push(parsed);
  }
  const pathBytes = await buildInclusionPathBytes(leafBytes, 0, leafBytes.length, leafIndex);
  return pathBytes.map(bytesToHex);
}

/**
 * Deterministically verifies an RFC 9162 Section 2.1.3.2 Merkle inclusion proof
 * against `rootHashHex` for `(leafIndex, treeSize)`.
 */
export async function verifyMerkleInclusionProof(input: {
  leafHashHex: string;
  leafIndex: number;
  treeSize: number;
  rootHashHex: string;
  auditPathHex: readonly string[];
}): Promise<boolean> {
  if (
    !Number.isSafeInteger(input.leafIndex) ||
    !Number.isSafeInteger(input.treeSize) ||
    input.treeSize < 1 ||
    input.leafIndex < 0 ||
    input.leafIndex >= input.treeSize ||
    !Array.isArray(input.auditPathHex)
  ) {
    return false;
  }

  const leafBytes = hexToBytes(input.leafHashHex);
  const rootBytes = hexToBytes(input.rootHashHex);
  if (!leafBytes || !rootBytes || leafBytes.byteLength !== 32 || rootBytes.byteLength !== 32) {
    return false;
  }

  if (input.treeSize === 1) {
    return (
      input.auditPathHex.length === 0 &&
      sameSecret(input.leafHashHex.toLowerCase(), input.rootHashHex.toLowerCase())
    );
  }

  let fn = input.leafIndex;
  let sn = input.treeSize - 1;
  let r: Uint8Array = leafBytes;

  for (const stepHex of input.auditPathHex) {
    if (sn === 0) {
      return false;
    }
    const p = hexToBytes(stepHex);
    if (!p || p.byteLength !== 32) {
      return false;
    }
    if (fn % 2 === 1 || fn === sn) {
      r = await computeMerkleNodeHashBytes(p, r);
      while (fn !== 0 && fn % 2 === 0) {
        fn = Math.floor(fn / 2);
        sn = Math.floor(sn / 2);
      }
    } else {
      r = await computeMerkleNodeHashBytes(r, p);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }

  return sn === 0 && sameSecret(bytesToHex(r), input.rootHashHex.toLowerCase());
}

/** Canonicalizes an RFC 9162 Signed Tree Head (`STH`) payload using RFC 8785 JCS. */
export function canonicalizeMerkleSthJcs(input: {
  last_seq: number;
  org_id: string;
  root_hash_hex: string;
  timestamp: string;
  tree_size: number;
}): string {
  return canonicalizeJcs({
    last_seq: input.last_seq,
    org_id: input.org_id,
    root_hash_hex: input.root_hash_hex,
    timestamp: input.timestamp,
    tree_size: input.tree_size,
  });
}

class MerkleSigningKeyError extends Error {
  constructor(
    readonly code: "MERKLE_SIGNING_KEY_UNCONFIGURED" | "MERKLE_SIGNING_KEY_INVALID",
    message: string,
  ) {
    super(message);
    this.name = "MerkleSigningKeyError";
  }
}

const LOCAL_OR_TEST_ENVS = new Set(["local", "test", "development", "vitest"]);

function isDeployedEnvValue(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  return normalized.length > 0 && !LOCAL_OR_TEST_ENVS.has(normalized);
}

function isProductionOrStagingMerkleEnv(env: EnvWithV9N4C): boolean {
  return isDeployedEnvValue(env.ENVIRONMENT) || isDeployedEnvValue(env.ENV);
}

function hasConfiguredMerkleSigningKey(env: EnvWithV9N4C): boolean {
  return (
    typeof env.MERKLE_SIGNING_KEY_PKCS8_B64 === "string" &&
    env.MERKLE_SIGNING_KEY_PKCS8_B64.trim().length > 0
  );
}

async function resolveMerkleEd25519Signer(env: EnvWithV9N4C): Promise<{
  privateKey: CryptoKey;
  publicKeySpkiB64: string;
}> {
  const configuredPkcs8 =
    typeof env.MERKLE_SIGNING_KEY_PKCS8_B64 === "string"
      ? env.MERKLE_SIGNING_KEY_PKCS8_B64.trim()
      : "";
  if (configuredPkcs8.length > 0) {
    const pkcs8Bytes = decodeFlexibleBase64(configuredPkcs8);
    if (!pkcs8Bytes) {
      throw new MerkleSigningKeyError(
        "MERKLE_SIGNING_KEY_INVALID",
        "MERKLE_SIGNING_KEY_PKCS8_B64 is not valid base64 PKCS#8.",
      );
    }
    let privateKey: CryptoKey;
    try {
      privateKey = await crypto.subtle.importKey(
        "pkcs8",
        pkcs8Bytes as BufferSource,
        { name: "Ed25519" },
        true,
        ["sign"],
      );
    } catch {
      throw new MerkleSigningKeyError(
        "MERKLE_SIGNING_KEY_INVALID",
        "MERKLE_SIGNING_KEY_PKCS8_B64 could not be imported as an Ed25519 PKCS#8 private key.",
      );
    }
    const exportedJwk = (await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey;
    if (typeof exportedJwk.x !== "string") {
      throw new MerkleSigningKeyError(
        "MERKLE_SIGNING_KEY_INVALID",
        "Ed25519 public component could not be derived from MERKLE_SIGNING_KEY_PKCS8_B64.",
      );
    }
    const pubKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x: exportedJwk.x, ext: true },
      { name: "Ed25519" },
      true,
      ["verify"],
    );
    const spkiBuf = new Uint8Array((await crypto.subtle.exportKey("spki", pubKey)) as ArrayBuffer);
    return {
      privateKey,
      publicKeySpkiB64: bytesToBase64(spkiBuf),
    };
  }

  if (isProductionOrStagingMerkleEnv(env)) {
    throw new MerkleSigningKeyError(
      "MERKLE_SIGNING_KEY_UNCONFIGURED",
      "MERKLE_SIGNING_KEY_PKCS8_B64 must be configured in production and staging environments.",
    );
  }

  if (!ephemeralIsolateMerkleKeyPromise) {
    ephemeralIsolateMerkleKeyPromise = (async () => {
      const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
        "sign",
        "verify",
      ])) as CryptoKeyPair;
      const spkiBuf = new Uint8Array(
        (await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer,
      );
      return {
        privateKey: pair.privateKey,
        publicKeySpkiB64: bytesToBase64(spkiBuf),
      };
    })();
  }
  return ephemeralIsolateMerkleKeyPromise;
}

/** Verifies an Ed25519 STH signature (accepting SPKI 44-byte or raw 32-byte public keys in base64/base64url). */
export async function verifyMerkleSthEd25519Signature(
  publicKeyB64: string,
  signatureB64: string,
  sthCanonicalJcs: string,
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
      new TextEncoder().encode(sthCanonicalJcs),
    );
  } catch {
    return false;
  }
}

// ============================================================================
// Org & Room Authorization Helpers (Bearer + Cookie + Double-Submit CSRF Parity)
// ============================================================================

async function authorizeHumanRoomTaskIssuer(c: Ctx): Promise<
  | {
      ok: true;
      orgId: string;
      roomId: string;
      taskId: string;
      userId: string;
      roomRole: "owner" | "approver" | "member" | "agent_readonly";
      effectiveTokenPermissions?: Set<string>;
    }
  | { ok: false; response: Response }
> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  const taskId = c.req.param("taskId");
  if (!isId(orgId, "org") || !isId(roomId, "room") || !isId(taskId, "task")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Task resource was not found.") };
  }

  let principal = await resolveHttpPrincipalDetails(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "room.message.send",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" && principal.reason === "NO_SCOPE") {
    principal = await resolveHttpPrincipalDetails(
      c.env,
      orgId,
      c.req.header("authorization"),
      c.req.header("x-employee-id"),
      "task.assign",
      {
        cookieHeader: c.req.header("cookie"),
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token"),
        request: c.req.raw,
      },
    );
  }

  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Task resource was not found.") };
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
        response: jsonErr(c, 401, principal.reason, "Valid human authentication is required."),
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
        "Only authenticated human room members may mint or revoke ephemeral task tokens.",
      ),
    };
  }

  if (await isOrgAbuseLocked(c.env.DB, orgId)) {
    return {
      ok: false,
      response: jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse."),
    };
  }

  const roomRow = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner,
            rr.role AS room_role,
            EXISTS(
              SELECT 1 FROM organization_human_memberships h
              WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
            ) AS active_member,
            (
              SELECT h.role FROM organization_human_memberships h
              WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
              LIMIT 1
            ) AS org_role
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     LEFT JOIN room_roles rr
       ON rr.org_id = r.org_id AND rr.room_id = r.id
      AND rr.actor_type = 'human' AND rr.actor_id = ?
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'
     LIMIT 1`,
  )
    .bind(principal.actorId, principal.actorId, principal.actorId, orgId, roomId)
    .first<{
      owner: string;
      room_role: "owner" | "approver" | "member" | "agent_readonly" | null;
      active_member: number;
      org_role: string | null;
    }>();

  if (!roomRow) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Room was not found.") };
  }

  const isOwner = principal.actorId === roomRow.owner || roomRow.org_role === "owner";
  if (!isOwner && !(roomRow.active_member && roomRow.room_role)) {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Caller does not have access to this room."),
    };
  }

  const roomRole: "owner" | "approver" | "member" | "agent_readonly" = isOwner
    ? "owner"
    : (roomRow.room_role ?? "member");
  if (roomRole === "agent_readonly") {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Read-only members cannot mint task tokens."),
    };
  }

  const w7Send = await enforceW7RoomRbacIfEnabled(
    c.env,
    orgId,
    principal.actorId,
    roomId,
    "room.message.send",
  );
  if (!w7Send.allow) {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "W7 role policy forbids room token issuance."),
    };
  }

  const orgDo = c.env.ORGANIZATION.getByName(`org:${orgId}`);
  const sendAuth = await orgDo.authorize({
    orgId,
    actorType: "human",
    actorId: principal.actorId,
    action: "room.message.send",
    resourceType: "room",
    resourceId: roomId,
  });
  if (sendAuth.decision !== "ALLOW") {
    const assignAuth = await orgDo.authorize({
      orgId,
      actorType: "human",
      actorId: principal.actorId,
      action: "task.assign",
      resourceType: "room",
      resourceId: roomId,
    });
    if (assignAuth.decision !== "ALLOW") {
      return {
        ok: false,
        response: jsonErr(
          c,
          sendAuth.reason === "TENANT_BOUNDARY" ? 404 : 403,
          sendAuth.reason === "TENANT_BOUNDARY" ? "NOT_FOUND" : "FORBIDDEN",
          "Caller lacks room.message.send / task.assign authority.",
        ),
      };
    }
  }

  return {
    ok: true,
    orgId,
    roomId,
    taskId,
    userId: principal.actorId,
    roomRole,
    effectiveTokenPermissions: principal.effectivePermissions,
  };
}

async function requireHumanOrgMerkleAdmin(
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
      response: jsonErr(c, 403, "FORBIDDEN", "Active owner or admin human session is required."),
    };
  }

  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Merkle audit endpoints require a human operator."),
    };
  }

  if (await isOrgAbuseLocked(c.env.DB, orgId)) {
    return {
      ok: false,
      response: jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse."),
    };
  }

  const [orgRow, memberRow, described] = await Promise.all([
    c.env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId)
      .first<{ created_by_user_id: string }>(),
    c.env.DB.prepare(
      `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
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

// ============================================================================
// Part 3: Platform Admin Control Plane v2 Helpers
// ============================================================================

async function requireAdminV2(
  c: Ctx,
): Promise<{ ok: true; email: string } | { ok: false; response: Response }> {
  c.header("cache-control", "no-store");
  c.header("x-content-type-options", "nosniff");
  let admin: { email: string } | null;
  try {
    admin = await verifyPlatformAdmin(c);
  } catch {
    return {
      ok: false,
      response: Response.json(
        { error: "Operations unavailable" },
        {
          status: 503,
          headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        },
      ),
    };
  }
  if (!admin) {
    return { ok: false, response: c.json({ error: "Access denied" }, 403) };
  }
  if (!isUltraFlagEnabled(c.env, "V9_DPOP_MERKLE_ADMIN2_ENABLED")) {
    return {
      ok: false,
      response: jsonErr(c, 404, "FEATURE_DISABLED", "Feature is disabled."),
    };
  }
  return { ok: true, email: admin.email };
}

async function recordPlatformAdminV2Audit(
  db: D1Database,
  input: {
    orgId?: string | null;
    actorEmail: string;
    action: string;
    target: string;
    reason?: string;
    payload?: unknown;
  },
): Promise<string> {
  const id = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const safeReason = redactSecrets((input.reason ?? "").trim()).slice(0, 250);
  const payloadHash =
    input.payload !== undefined ? await sha256Hex(JSON.stringify(input.payload)) : "";
  await db
    .prepare(
      `INSERT INTO platform_audit (
         id, org_id, actor, action, target, reason, created_at, idem, payload_hash
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.orgId ?? null,
      input.actorEmail,
      input.action,
      input.target,
      safeReason,
      nowIso,
      `v2:${id}`,
      payloadHash,
    )
    .run();
  return id;
}

function scrubEmailsToDomainSummary(raw: string): string {
  return redactSecrets(raw).replace(EMAIL_SCRUB_RE, (_full, _local: string, domain: string) => {
    return `[redacted]@${domain.toLowerCase()}`;
  });
}

function scrubEmailsCompletely(raw: string): string {
  return redactSecrets(raw).replace(EMAIL_SCRUB_RE, "[redacted-email]");
}

function sanitizeDeadLetterErrorCode(
  lastHttpStatus: number | null,
  lastError: string | null,
): string {
  if (typeof lastHttpStatus === "number" && Number.isFinite(lastHttpStatus)) {
    return `HTTP_${lastHttpStatus}`;
  }
  if (!lastError || !lastError.trim()) {
    return "DELIVERY_FAILED";
  }
  const scrubbed = scrubEmailsCompletely(lastError)
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  const codeMatch = /^([A-Z0-9_]{3,64})/.exec(scrubbed);
  if (codeMatch?.[1]) {
    return codeMatch[1];
  }
  return scrubbed.slice(0, 64) || "DELIVERY_FAILED";
}

function mapOutboxDeliveryModeToStatus(mode: string): "queued" | "sent" | "dry_run" | "failed" {
  switch (mode) {
    case "webhook_dispatched":
      return "sent";
    case "dry_run":
      return "dry_run";
    case "failed":
      return "failed";
    default:
      return "queued";
  }
}

/** Returns the active surgical RPM throttle for `orgId`, or `null` if none / expired. */
export async function getActiveAdminTenantThrottle(
  db: Pick<D1Database, "prepare">,
  orgId: string,
  nowIso = new Date().toISOString(),
): Promise<AdminTenantThrottleRow | null> {
  const row = await db
    .prepare(
      `SELECT org_id, max_rpm, reason, expires_at, throttled_by_admin, updated_at
       FROM v9_admin_tenant_throttles
       WHERE org_id = ? AND expires_at > ?
       LIMIT 1`,
    )
    .bind(orgId, nowIso)
    .first<AdminTenantThrottleRow>();
  return row ?? null;
}

async function expireStaleBreakGlassSessions(
  db: Pick<D1Database, "prepare">,
  nowMs = Date.now(),
): Promise<void> {
  const nowIso = new Date(nowMs).toISOString();
  const fifteenMinAgoIso = new Date(nowMs - BREAK_GLASS_TTL_MS).toISOString();
  await db
    .prepare(
      `UPDATE v9_admin_break_glass_sessions
       SET status = 'expired'
       WHERE (status IN ('active', 'pending_countersign') AND expires_at IS NOT NULL AND expires_at <= ?)
          OR (status = 'pending_countersign' AND created_at <= ?)`,
    )
    .bind(nowIso, fifteenMinAgoIso)
    .run()
    .catch(() => undefined);
}

/** Returns the active dual-control break-glass session for `orgId` (and optional `scope`), pruning expired sessions first. */
export async function getActiveBreakGlassSession(
  db: Pick<D1Database, "prepare">,
  orgId: string,
  scope?: BreakGlassScope,
  nowMs = Date.now(),
): Promise<BreakGlassSessionRow | null> {
  await expireStaleBreakGlassSessions(db, nowMs);
  const nowIso = new Date(nowMs).toISOString();
  const row = scope
    ? await db
        .prepare(
          `SELECT id, org_id, reason, scope, requested_by_admin, countersigned_by_admin,
                  status, customer_audit_receipt_id, expires_at, created_at, activated_at
           FROM v9_admin_break_glass_sessions
           WHERE org_id = ? AND scope = ? AND status = 'active'
             AND expires_at IS NOT NULL AND expires_at > ?
           ORDER BY activated_at DESC, id ASC
           LIMIT 1`,
        )
        .bind(orgId, scope, nowIso)
        .first<BreakGlassSessionRow>()
    : await db
        .prepare(
          `SELECT id, org_id, reason, scope, requested_by_admin, countersigned_by_admin,
                  status, customer_audit_receipt_id, expires_at, created_at, activated_at
           FROM v9_admin_break_glass_sessions
           WHERE org_id = ? AND status = 'active'
             AND expires_at IS NOT NULL AND expires_at > ?
           ORDER BY activated_at DESC, id ASC
           LIMIT 1`,
        )
        .bind(orgId, nowIso)
        .first<BreakGlassSessionRow>();
  return row ?? null;
}

// ============================================================================
// Route Registration
// ============================================================================

/**
 * Registers Wave N4-C routes:
 * 1. RFC 9449 DPoP + 10-Min Ephemeral Task-Attenuated Tokens
 * 2. RFC 9162 Merkle Audit Transparency Checkpoints (`Ed25519` STH + R2 WORM)
 * 3. Platform Admin Control Plane v2 (`/admin/v2/*`)
 */
export function registerV9DpopMerkleAdmin2Routes<TBindings extends Env = Env>(
  app: Hono<EnvVars<TBindings>>,
): void {
  const baseApp = app as unknown as Hono<EnvVars<Env>>;
  const requireN4CFlag = requireUltraFlag("V9_DPOP_MERKLE_ADMIN2_ENABLED");

  baseApp.use(
    "/orgs/:orgId/rooms/:roomId/tasks/:taskId/ephemeral-token",
    requireN4CFlag as MiddlewareHandler<EnvVars<Env>>,
  );
  baseApp.use(
    "/orgs/:orgId/rooms/:roomId/tasks/:taskId/ephemeral-token/*",
    requireN4CFlag as MiddlewareHandler<EnvVars<Env>>,
  );
  baseApp.use("/orgs/:orgId/audit/merkle/*", requireN4CFlag as MiddlewareHandler<EnvVars<Env>>);

  // --------------------------------------------------------------------------
  // Part 1: Ephemeral Task-Attenuated Tokens + RFC 9449 DPoP
  // --------------------------------------------------------------------------

  baseApp.post("/orgs/:orgId/rooms/:roomId/tasks/:taskId/ephemeral-token", async (c) => {
    const auth = await authorizeHumanRoomTaskIssuer(c);
    if (!auth.ok) return auth.response;

    const bodyRes = await readLimitedJsonObject(c);
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.value;

    const taskRow = await c.env.DB.prepare(
      `SELECT id, org_id, room_id, assignee_id, state
       FROM tasks
       WHERE org_id = ? AND id = ?
       LIMIT 1`,
    )
      .bind(auth.orgId, auth.taskId)
      .first<{
        id: string;
        org_id: string;
        room_id: string | null;
        assignee_id: string | null;
        state: string;
      }>();

    if (!taskRow || taskRow.room_id !== auth.roomId) {
      return jsonErr(c, 404, "NOT_FOUND", "Task was not found in this room.");
    }
    if (TERMINAL_TASK_STATES.has(taskRow.state)) {
      return jsonErr(
        c,
        409,
        "TASK_NOT_ACTIVE",
        `Cannot mint ephemeral token for task in terminal state '${taskRow.state}'.`,
      );
    }

    const employeeId =
      typeof body.employee_id === "string" && body.employee_id.trim().length > 0
        ? body.employee_id.trim()
        : (taskRow.assignee_id ?? "");
    if (!isId(employeeId, "emp")) {
      return jsonErr(c, 400, "INVALID_INPUT", "Valid assigned employee_id is required.");
    }
    if (taskRow.assignee_id !== employeeId) {
      return jsonErr(
        c,
        409,
        "TASK_ASSIGNEE_MISMATCH",
        "Target employee_id must be actively assigned to taskId.",
      );
    }

    const rawTtl = body.ttl_seconds === undefined ? DEFAULT_EPHEMERAL_TTL_SEC : body.ttl_seconds;
    if (
      typeof rawTtl !== "number" ||
      !Number.isSafeInteger(rawTtl) ||
      rawTtl < MIN_EPHEMERAL_TTL_SEC ||
      rawTtl > MAX_EPHEMERAL_TTL_SEC
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_TTL",
        `ttl_seconds must be an integer between ${MIN_EPHEMERAL_TTL_SEC} and ${MAX_EPHEMERAL_TTL_SEC} seconds (max 10 minutes).`,
      );
    }

    const rawScopes = body.scopes ?? body.requested_scopes;
    if (!Array.isArray(rawScopes) || rawScopes.length < 1 || rawScopes.length > 32) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "scopes must be a non-empty array of 1..32 requested capability scopes.",
      );
    }
    const requestedScopes: string[] = [];
    for (const item of rawScopes) {
      if (typeof item !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "Each requested scope must be a string.");
      }
      const trimmed = item.trim();
      if (!isPermissionCode(trimmed) && !SCOPE_TOKEN_RE.test(trimmed)) {
        return jsonErr(c, 400, "INVALID_INPUT", `Invalid scope identifier '${trimmed}'.`);
      }
      if (!requestedScopes.includes(trimmed)) {
        requestedScopes.push(trimmed);
      }
    }

    // Resolve DPoP JWK thumbprint (from DPoP proof header, supplied dpop_jkt, or public dpop_jwk).
    const dpopHeader = c.req.header("dpop");
    const suppliedJkt = typeof body.dpop_jkt === "string" ? body.dpop_jkt.trim() : "";
    if (suppliedJkt && !JWK_THUMBPRINT_B64URL_RE.test(suppliedJkt)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "dpop_jkt must be a 43-character base64url RFC 7638 SHA-256 JWK thumbprint.",
      );
    }

    let dpopJkt: string;
    if (dpopHeader && dpopHeader.trim().length > 0) {
      const proof = await verifyDpopProofJwt({
        dpopJwt: dpopHeader,
        expectedMethod: c.req.method,
        expectedUrl: c.req.url,
        expectedJkt: suppliedJkt || undefined,
        db: c.env.DB,
        orgId: auth.orgId,
      });
      if (!proof.ok) {
        return jsonErr(c, proof.status, proof.code, proof.message);
      }
      dpopJkt = proof.jkt;
    } else if (body.dpop_jwk !== undefined && body.dpop_jwk !== null) {
      const validJwk = validatePublicEcP256Jwk(body.dpop_jwk);
      if (!validJwk) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "dpop_jwk must be a valid public EC P-256 JWK without private key parameters.",
        );
      }
      const computed = await computeEcP256JwkThumbprintB64Url(validJwk);
      if (suppliedJkt && !sameSecret(computed, suppliedJkt)) {
        return jsonErr(
          c,
          401,
          "DPOP_JKT_MISMATCH",
          "Supplied dpop_jkt does not match dpop_jwk RFC 7638 thumbprint.",
        );
      }
      dpopJkt = computed;
    } else if (suppliedJkt) {
      dpopJkt = suppliedJkt;
    } else {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Either a DPoP proof header, dpop_jkt, or public dpop_jwk is required.",
      );
    }

    const empRoomRow = await c.env.DB.prepare(
      `SELECT e.status AS emp_status,
              EXISTS(
                SELECT 1 FROM room_memberships m
                WHERE m.org_id = e.org_id AND m.room_id = ? AND m.employee_id = e.id AND m.status = 'active'
              ) AS room_joined,
              (
                SELECT rr.role FROM room_roles rr
                WHERE rr.org_id = e.org_id AND rr.room_id = ? AND rr.actor_type = 'employee' AND rr.actor_id = e.id
                LIMIT 1
              ) AS emp_room_role
       FROM employees e
       WHERE e.org_id = ? AND e.id = ?
       LIMIT 1`,
    )
      .bind(auth.roomId, auth.roomId, auth.orgId, employeeId)
      .first<{
        emp_status: string;
        room_joined: number;
        emp_room_role: string | null;
      }>();

    if (!empRoomRow || empRoomRow.emp_status !== "active" || !empRoomRow.room_joined) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Assigned employee must be active and joined to the room.",
      );
    }

    const orgDo = c.env.ORGANIZATION.getByName(`org:${auth.orgId}`);
    const approvalId =
      typeof body.approval_id === "string" && body.approval_id.trim().length > 0
        ? body.approval_id.trim()
        : null;
    const mintNowIso = new Date().toISOString();

    const [
      callerDesc,
      empDesc,
      sandboxRow,
      abacPoliciesRes,
      departmentsRes,
      roomDeptRow,
      hitlApprovalRow,
    ] = await Promise.all([
      orgDo.describeActor({
        orgId: auth.orgId,
        actorType: "human",
        actorId: auth.userId,
      }),
      orgDo.describeActor({
        orgId: auth.orgId,
        actorType: "employee",
        actorId: employeeId,
      }),
      c.env.DB.prepare(
        `SELECT * FROM v9_agent_capability_sandboxes
         WHERE org_id = ? AND employee_id = ?
         LIMIT 1`,
      )
        .bind(auth.orgId, employeeId)
        .first<V9AgentCapabilitySandboxRow>()
        .catch(() => null),
      c.env.DB.prepare(
        `SELECT * FROM v9_abac_policies
         WHERE org_id = ? AND enforcement_mode IN ('ENFORCE', 'SHADOW_ENFORCE')`,
      )
        .bind(auth.orgId)
        .all<V9AbacPolicyRow>()
        .catch(() => ({ results: [] as V9AbacPolicyRow[] })),
      c.env.DB.prepare(`SELECT id, parent_department_id FROM departments WHERE org_id = ?`)
        .bind(auth.orgId)
        .all<{ id: string; parent_department_id: string | null }>()
        .catch(() => ({
          results: [] as Array<{ id: string; parent_department_id: string | null }>,
        })),
      c.env.DB.prepare(`SELECT id, department_id FROM rooms WHERE org_id = ? AND id = ? LIMIT 1`)
        .bind(auth.orgId, auth.roomId)
        .first<{ id: string; department_id: string | null }>()
        .catch(() => null),
      approvalId
        ? c.env.DB.prepare(
            `SELECT id FROM risky_action_approvals
             WHERE id = ? AND org_id = ? AND room_id = ?
               AND status = 'approved' AND expires_at > ?
             UNION ALL
             SELECT id FROM room_approvals
             WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'approved'
             UNION ALL
             SELECT id FROM approvals
             WHERE id = ? AND org_id = ? AND decision = 'PASS'
             LIMIT 1`,
          )
            .bind(
              approvalId,
              auth.orgId,
              auth.roomId,
              mintNowIso,
              approvalId,
              auth.orgId,
              auth.roomId,
              approvalId,
              auth.orgId,
            )
            .first<{ id: string }>()
            .catch(() => null)
        : Promise.resolve(null),
    ]);

    if (callerDesc.decision !== "ALLOW" || empDesc.decision !== "ALLOW") {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Caller or target employee is not authorized in organization policy.",
      );
    }

    // 1. callerAllowedScopes
    const callerPerms = new Set<string>(callerDesc.permissions);
    const isCallerAllowed = (scope: string): boolean => {
      if (auth.effectiveTokenPermissions && !auth.effectiveTokenPermissions.has(scope)) {
        return false;
      }
      if (isPermissionCode(scope)) {
        return callerPerms.has(scope);
      }
      if (scope.startsWith("mcp:") || scope.startsWith("tool:")) {
        return callerPerms.has("room.message.send") || callerPerms.has("task.assign");
      }
      return false;
    };

    // 2. agentCapabilitySandboxScopes (Employee RBAC ∩ 4-Tier ABAC + Capability Sandbox via evaluateAbacDecision)
    const empPerms = new Set<string>(empDesc.permissions);
    const normalizedSandbox: V9AgentCapabilitySandboxRow | null = sandboxRow
      ? {
          ...sandboxRow,
          allowed_mcp_tools_json: JSON.stringify(
            Array.from(
              new Set(
                parseJsonArrayStrings(sandboxRow.allowed_mcp_tools_json).flatMap((pat) => {
                  const trimmed = pat.trim();
                  if (!trimmed) return [];
                  if (trimmed.startsWith("mcp:")) return [trimmed, trimmed.slice(4)];
                  if (trimmed.startsWith("tool:")) return [trimmed, trimmed.slice(5)];
                  return [trimmed];
                }),
              ),
            ),
          ),
        }
      : null;

    const compiledAbacSet = compileAbacPolicySet({
      policies: abacPoliciesRes.results ?? [],
      sandboxes: normalizedSandbox ? [normalizedSandbox] : [],
      departments: departmentsRes.results ?? [],
      rooms: roomDeptRow ? [roomDeptRow] : [],
      defaultPolicyEnforcementMode: "SHADOW_ENFORCE",
    });
    const abacDefaultEffect: AbacDefaultEffect =
      body.strict_default_deny === true ? "DEFAULT_DENY" : "RBAC_FALLBACK";
    const hitlApproved = Boolean(hitlApprovalRow);

    const isAgentSandboxAllowed = (scope: string): boolean => {
      const isMcpOrToolScope = scope.startsWith("mcp:") || scope.startsWith("tool:");
      const toolName = isMcpOrToolScope ? scope.slice(scope.indexOf(":") + 1) : null;

      if (isMcpOrToolScope) {
        if (!empPerms.has("room.message.send") && !empPerms.has("task.accept")) {
          return false;
        }
      } else if (!empPerms.has(scope)) {
        return false;
      }

      const scopeDecision = evaluateAbacDecision({
        orgId: auth.orgId,
        actorType: "employee",
        actorId: employeeId,
        action: scope,
        roomId: auth.roomId,
        mcpTool: toolName,
        delegateToAgent: DELEGATION_SCOPES.has(scope),
        hitlApproved,
        defaultEffect: abacDefaultEffect,
        attributes: {
          task_id: auth.taskId,
          room_id: auth.roomId,
        },
        compiledSet: compiledAbacSet,
      });
      if (!scopeDecision.allowed) {
        return false;
      }

      if (isMcpOrToolScope) {
        const invokeDecision = evaluateAbacDecision({
          orgId: auth.orgId,
          actorType: "employee",
          actorId: employeeId,
          action: "mcp.invoke",
          roomId: auth.roomId,
          mcpTool: toolName,
          delegateToAgent: false,
          hitlApproved,
          defaultEffect: "RBAC_FALLBACK",
          attributes: {
            task_id: auth.taskId,
            room_id: auth.roomId,
          },
          compiledSet: compiledAbacSet,
        });
        if (!invokeDecision.allowed) {
          return false;
        }
      }

      return true;
    };

    // 3. roomReadonlyPolicy
    const isAgentReadonly = empRoomRow.emp_room_role === "agent_readonly";
    const isRoomPolicyAllowed = (scope: string): boolean => {
      if (isAgentReadonly) {
        return READONLY_SCOPES.has(scope);
      }
      return true;
    };

    const attenuatedScopes = requestedScopes.filter(
      (scope) =>
        isCallerAllowed(scope) && isAgentSandboxAllowed(scope) && isRoomPolicyAllowed(scope),
    );

    // 4. Capture active task file_leases globs from TaskDO.listLeases
    const nowIso = new Date().toISOString();
    const collectedGlobs = new Set<string>();
    try {
      const doLeases = await c.env.TASK.getByName(`tasks:${auth.orgId}`).listLeases({
        orgId: auth.orgId,
        employeeId,
        roomId: auth.roomId,
        onlyMine: true,
      });
      if (doLeases.decision === "ALLOW") {
        for (const lease of doLeases.leases) {
          if (
            lease.taskId === auth.taskId &&
            lease.employeeId === employeeId &&
            lease.status === "active"
          ) {
            for (const glob of lease.paths) {
              if (typeof glob === "string" && glob.trim()) {
                collectedGlobs.add(glob.trim());
              }
            }
          }
        }
      }
    } catch {
      // Fallback to D1 leases projection below if TaskDO RPC is unavailable.
    }

    if (collectedGlobs.size === 0) {
      const d1Leases = await c.env.DB.prepare(
        `SELECT paths_json
         FROM leases
         WHERE org_id = ? AND task_id = ? AND employee_id = ?
           AND status = 'active' AND expires_at > ?`,
      )
        .bind(auth.orgId, auth.taskId, employeeId, nowIso)
        .all<{ paths_json: string }>()
        .catch(() => ({ results: [] as Array<{ paths_json: string }> }));
      for (const row of d1Leases.results ?? []) {
        for (const glob of parseJsonArrayStrings(row.paths_json)) {
          if (glob.trim()) {
            collectedGlobs.add(glob.trim());
          }
        }
      }
    }

    const leaseGlobs = Array.from(collectedGlobs).sort();
    const rawToken = `kmr_ett_${randomHex(24)}`;
    const tokenSha256 = await sha256Hex(rawToken);
    const tokenId = `ett_${randomHex(16)}`;
    const createdMs = Date.now();
    const createdAt = new Date(createdMs).toISOString();
    const expiresAt = new Date(createdMs + rawTtl * 1000).toISOString();

    await c.env.DB.prepare(
      `INSERT INTO v9_ephemeral_task_tokens (
         id, org_id, room_id, task_id, employee_id, issued_by_user_id,
         token_sha256, dpop_jkt, attenuated_scopes_json, lease_globs_json,
         status, expires_at, created_at, revoked_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
    )
      .bind(
        tokenId,
        auth.orgId,
        auth.roomId,
        auth.taskId,
        employeeId,
        auth.userId,
        tokenSha256,
        dpopJkt,
        JSON.stringify(attenuatedScopes),
        JSON.stringify(leaseGlobs),
        expiresAt,
        createdAt,
      )
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "token.issue",
      action: "v9.ephemeral_task_token.mint",
      targetType: "ephemeral_task_token",
      targetId: tokenId,
      metadata: {
        room_id: auth.roomId,
        task_id: auth.taskId,
        employee_id: employeeId,
        dpop_jkt: dpopJkt,
        attenuated_scopes: attenuatedScopes,
        lease_globs: leaseGlobs,
        ttl_seconds: rawTtl,
        expires_at: expiresAt,
      },
    });

    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    return c.json(
      {
        token_id: tokenId,
        token: rawToken,
        token_type: "DPoP",
        org_id: auth.orgId,
        room_id: auth.roomId,
        task_id: auth.taskId,
        employee_id: employeeId,
        dpop_jkt: dpopJkt,
        attenuated_scopes: attenuatedScopes,
        lease_globs: leaseGlobs,
        ttl_seconds: rawTtl,
        expires_at: expiresAt,
        created_at: createdAt,
      },
      201,
    );
  });

  baseApp.post("/orgs/:orgId/rooms/:roomId/tasks/:taskId/ephemeral-token/verify", async (c) => {
    const orgId = c.req.param("orgId");
    const roomId = c.req.param("roomId");
    const taskId = c.req.param("taskId");
    if (!isId(orgId, "org") || !isId(roomId, "room") || !isId(taskId, "task")) {
      return jsonErr(c, 404, "NOT_FOUND", "Task resource was not found.");
    }

    if (await isOrgAbuseLocked(c.env.DB, orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const bodyRes = await readLimitedJsonObject(c, { allowEmpty: true });
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.value;

    const requiredScopes: string[] = [];
    if (typeof body.scope === "string" && body.scope.trim().length > 0) {
      requiredScopes.push(body.scope.trim());
    }
    if (typeof body.required_scope === "string" && body.required_scope.trim().length > 0) {
      requiredScopes.push(body.required_scope.trim());
    }
    if (body.scopes !== undefined) {
      if (!Array.isArray(body.scopes) || body.scopes.length > 32) {
        return jsonErr(c, 400, "INVALID_INPUT", "scopes must be an array of strings.");
      }
      for (const s of body.scopes) {
        if (typeof s !== "string" || !s.trim()) {
          return jsonErr(c, 400, "INVALID_INPUT", "Each scope must be a non-empty string.");
        }
        requiredScopes.push(s.trim());
      }
    }

    const targetPaths: string[] = [];
    if (typeof body.repo_path === "string" && body.repo_path.trim().length > 0) {
      targetPaths.push(body.repo_path.trim());
    }
    if (typeof body.path === "string" && body.path.trim().length > 0) {
      targetPaths.push(body.path.trim());
    }
    if (body.target_paths !== undefined) {
      if (!Array.isArray(body.target_paths) || body.target_paths.length > 50) {
        return jsonErr(c, 400, "INVALID_INPUT", "target_paths must be an array of strings.");
      }
      for (const p of body.target_paths) {
        if (typeof p !== "string" || !p.trim()) {
          return jsonErr(c, 400, "INVALID_INPUT", "Each target_path must be a non-empty string.");
        }
        targetPaths.push(p.trim());
      }
    }

    const verified = await verifyDpopEphemeralTaskToken(c.env, {
      orgId,
      roomId,
      taskId,
      authorizationHeader: c.req.header("authorization"),
      dpopHeader: c.req.header("dpop"),
      method: c.req.method,
      url: c.req.url,
      requiredScopes,
      targetPaths,
    });

    if (!verified.ok) {
      return jsonErr(c, verified.status, verified.code, verified.message);
    }

    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    return c.json({
      valid: true,
      token_id: verified.tokenId,
      org_id: verified.orgId,
      room_id: verified.roomId,
      task_id: verified.taskId,
      employee_id: verified.employeeId,
      dpop_jkt: verified.dpopJkt,
      attenuated_scopes: verified.attenuatedScopes,
      lease_globs: verified.leaseGlobs,
      expires_at: verified.expiresAt,
    });
  });

  baseApp.delete("/orgs/:orgId/rooms/:roomId/tasks/:taskId/ephemeral-token/:tokenId", async (c) => {
    const auth = await authorizeHumanRoomTaskIssuer(c);
    if (!auth.ok) return auth.response;

    const tokenId = c.req.param("tokenId");
    if (!EPHEMERAL_TOKEN_ID_RE.test(tokenId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Ephemeral task token was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT id, issued_by_user_id, status, revoked_at
         FROM v9_ephemeral_task_tokens
         WHERE id = ? AND org_id = ? AND room_id = ? AND task_id = ?
         LIMIT 1`,
    )
      .bind(tokenId, auth.orgId, auth.roomId, auth.taskId)
      .first<{
        id: string;
        issued_by_user_id: string;
        status: string;
        revoked_at: string | null;
      }>();

    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Ephemeral task token was not found.");
    }

    if (
      existing.issued_by_user_id !== auth.userId &&
      auth.roomRole !== "owner" &&
      auth.roomRole !== "approver"
    ) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only the token issuer or a room owner/approver may revoke this token.",
      );
    }

    const revokedAt = existing.revoked_at ?? new Date().toISOString();
    if (existing.status !== "revoked") {
      await c.env.DB.prepare(
        `UPDATE v9_ephemeral_task_tokens
           SET status = 'revoked', revoked_at = ?
           WHERE id = ? AND org_id = ?`,
      )
        .bind(revokedAt, tokenId, auth.orgId)
        .run();

      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: auth.orgId,
        actorType: "human",
        actorId: auth.userId,
        category: "token.revoke",
        action: "v9.ephemeral_task_token.revoke",
        targetType: "ephemeral_task_token",
        targetId: tokenId,
        metadata: {
          room_id: auth.roomId,
          task_id: auth.taskId,
          revoked_at: revokedAt,
        },
      });
    }

    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    return c.json({
      ok: true,
      token_id: tokenId,
      status: "revoked",
      revoked_at: revokedAt,
    });
  });

  // --------------------------------------------------------------------------
  // Part 2: RFC 9162 Merkle Audit Tree (Ed25519 Signed Tree Head + R2 WORM)
  // --------------------------------------------------------------------------

  baseApp.post("/orgs/:orgId/audit/merkle/checkpoint", async (c) => {
    const auth = await requireHumanOrgMerkleAdmin(c);
    if (!auth.ok) return auth.response;

    const bodyRes = await readLimitedJsonObject(c, { allowEmpty: true });
    if (!bodyRes.ok) return bodyRes.response;

    let signer: { privateKey: CryptoKey; publicKeySpkiB64: string };
    try {
      signer = await resolveMerkleEd25519Signer(c.env as EnvWithV9N4C);
    } catch (err) {
      if (err instanceof MerkleSigningKeyError) {
        return jsonErr(c, 503, err.code, err.message);
      }
      throw err;
    }

    const auditChainKey = resolveAuditChainKey(c.env, false);
    const chainVerify = await verifyImmutableAuditChain(c.env.DB, auth.orgId, { auditChainKey });
    if (!chainVerify.valid) {
      return jsonErr(
        c,
        409,
        "MERKLE_TAMPER_DETECTED",
        "Cannot create Merkle checkpoint because immutable audit hash-chain verification failed.",
        { broken_seq: chainVerify.broken_seq },
      );
    }

    const auditRowsRes = await c.env.DB.prepare(
      `SELECT seq, entry_hash
       FROM org_immutable_audit_logs
       WHERE org_id = ?
       ORDER BY seq ASC
       LIMIT ?`,
    )
      .bind(auth.orgId, MAX_MERKLE_CHECKPOINT_LEAVES + 1)
      .all<{ seq: number; entry_hash: string }>();

    const auditRows = auditRowsRes.results ?? [];
    if (auditRows.length === 0) {
      return jsonErr(
        c,
        409,
        "AUDIT_LOG_EMPTY",
        "Cannot create Merkle checkpoint when org_immutable_audit_logs has no entries.",
      );
    }
    if (auditRows.length > MAX_MERKLE_CHECKPOINT_LEAVES) {
      return jsonErr(
        c,
        409,
        "MERKLE_CHECKPOINT_BATCH_LIMIT",
        `Audit log exceeds the ${MAX_MERKLE_CHECKPOINT_LEAVES}-entry Merkle checkpoint batch limit.`,
      );
    }

    const leafHashesHex = await Promise.all(
      auditRows.map((row) => computeMerkleLeafHashHex(row.seq, row.entry_hash)),
    );
    const treeSize = auditRows.length;
    const lastSeq = auditRows[auditRows.length - 1]!.seq;
    const rootHashHex = await computeMerkleTreeHeadHex(leafHashesHex);

    const existing = await c.env.DB.prepare(
      `SELECT id, org_id, tree_size, last_seq, root_hash_hex, ed25519_pub_b64,
              sth_sig_b64, r2_worm_key, created_at
       FROM v9_audit_merkle_checkpoints
       WHERE org_id = ? AND tree_size = ?
       LIMIT 1`,
    )
      .bind(auth.orgId, treeSize)
      .first<AuditMerkleCheckpointRow>();

    if (existing) {
      if (!sameSecret(existing.root_hash_hex.toLowerCase(), rootHashHex.toLowerCase())) {
        return jsonErr(
          c,
          409,
          "MERKLE_TAMPER_DETECTED",
          "Existing checkpoint root hash does not match current audit log entries for this tree_size.",
          {
            expected_root_hash_hex: existing.root_hash_hex,
            actual_root_hash_hex: rootHashHex,
          },
        );
      }
      c.header("cache-control", "no-store");
      c.header("x-content-type-options", "nosniff");
      return c.json({
        deduplicated: true,
        checkpoint: existing,
      });
    }

    const createdAt = new Date().toISOString();
    const sthJcs = canonicalizeMerkleSthJcs({
      last_seq: lastSeq,
      org_id: auth.orgId,
      root_hash_hex: rootHashHex,
      timestamp: createdAt,
      tree_size: treeSize,
    });

    const sigBuf = new Uint8Array(
      await crypto.subtle.sign(
        { name: "Ed25519" },
        signer.privateKey,
        new TextEncoder().encode(sthJcs),
      ),
    );
    const sthSigB64 = bytesToBase64(sigBuf);
    const checkpointId = `mkc_${randomHex(16)}`;

    let r2WormKey: string | null = null;
    const artifactsBucket = (c.env as Env & { ARTIFACTS?: R2Bucket }).ARTIFACTS;
    if (artifactsBucket && typeof artifactsBucket.put === "function") {
      const candidateKey = `audit-worm/${auth.orgId}/sth-${treeSize}.json`;
      const wormPayload = canonicalizeJcs({
        checkpoint_id: checkpointId,
        created_at: createdAt,
        ed25519_pub_b64: signer.publicKeySpkiB64,
        last_seq: lastSeq,
        org_id: auth.orgId,
        r2_worm_key: candidateKey,
        root_hash_hex: rootHashHex,
        sth_jcs: sthJcs,
        sth_sig_b64: sthSigB64,
        tree_size: treeSize,
        worm_retention: "immutable",
      });
      await artifactsBucket.put(candidateKey, wormPayload, {
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: {
          worm_retention: "immutable",
          root_hash_hex: rootHashHex,
        },
      });
      r2WormKey = candidateKey;
    }

    const insertRes = await c.env.DB.prepare(
      `INSERT INTO v9_audit_merkle_checkpoints (
         id, org_id, tree_size, last_seq, root_hash_hex,
         ed25519_pub_b64, sth_sig_b64, r2_worm_key, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id, tree_size) DO NOTHING`,
    )
      .bind(
        checkpointId,
        auth.orgId,
        treeSize,
        lastSeq,
        rootHashHex,
        signer.publicKeySpkiB64,
        sthSigB64,
        r2WormKey,
        createdAt,
      )
      .run();

    if ((insertRes.meta?.changes ?? 0) === 0) {
      const racedExisting = await c.env.DB.prepare(
        `SELECT id, org_id, tree_size, last_seq, root_hash_hex, ed25519_pub_b64,
                sth_sig_b64, r2_worm_key, created_at
         FROM v9_audit_merkle_checkpoints
         WHERE org_id = ? AND tree_size = ?
         LIMIT 1`,
      )
        .bind(auth.orgId, treeSize)
        .first<AuditMerkleCheckpointRow>();
      if (racedExisting) {
        if (!sameSecret(racedExisting.root_hash_hex.toLowerCase(), rootHashHex.toLowerCase())) {
          return jsonErr(
            c,
            409,
            "MERKLE_TAMPER_DETECTED",
            "Existing checkpoint root hash does not match current audit log entries for this tree_size.",
            {
              expected_root_hash_hex: racedExisting.root_hash_hex,
              actual_root_hash_hex: rootHashHex,
            },
          );
        }
        c.header("cache-control", "no-store");
        c.header("x-content-type-options", "nosniff");
        return c.json({
          deduplicated: true,
          checkpoint: racedExisting,
        });
      }
    }

    const checkpoint: AuditMerkleCheckpointRow = {
      id: checkpointId,
      org_id: auth.orgId,
      tree_size: treeSize,
      last_seq: lastSeq,
      root_hash_hex: rootHashHex,
      ed25519_pub_b64: signer.publicKeySpkiB64,
      sth_sig_b64: sthSigB64,
      r2_worm_key: r2WormKey,
      created_at: createdAt,
    };

    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    return c.json(
      {
        deduplicated: false,
        checkpoint,
      },
      201,
    );
  });

  baseApp.get("/orgs/:orgId/audit/merkle/checkpoints", async (c) => {
    const auth = await requireHumanOrgMerkleAdmin(c);
    if (!auth.ok) return auth.response;

    const rawLimit = c.req.query("limit");
    let limit = 50;
    if (rawLimit !== undefined && rawLimit.trim() !== "") {
      if (!/^\d+$/.test(rawLimit.trim())) {
        return jsonErr(c, 400, "INVALID_INPUT", "limit must be a positive integer.");
      }
      const parsed = Number(rawLimit.trim());
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200) {
        return jsonErr(c, 400, "INVALID_INPUT", "limit must be between 1 and 200.");
      }
      limit = parsed;
    }

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const rowsRes = await readSession.db
      .prepare(
        `SELECT id, org_id, tree_size, last_seq, root_hash_hex,
                ed25519_pub_b64, sth_sig_b64, r2_worm_key, created_at
         FROM v9_audit_merkle_checkpoints
         WHERE org_id = ?
         ORDER BY tree_size DESC, created_at DESC
         LIMIT ?`,
      )
      .bind(auth.orgId, limit)
      .all<AuditMerkleCheckpointRow>();

    applyD1BookmarkHeader(c, readSession);
    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    return c.json({
      org_id: auth.orgId,
      checkpoints: rowsRes.results ?? [],
    });
  });

  baseApp.get("/orgs/:orgId/audit/merkle/proof/:seq", async (c) => {
    const auth = await requireHumanOrgMerkleAdmin(c);
    if (!auth.ok) return auth.response;

    const rawSeq = c.req.param("seq");
    if (!/^\d+$/.test(rawSeq)) {
      return jsonErr(c, 400, "INVALID_INPUT", "seq must be a positive integer.");
    }
    const targetSeq = Number(rawSeq);
    if (!Number.isSafeInteger(targetSeq) || targetSeq < 1) {
      return jsonErr(c, 400, "INVALID_INPUT", "seq must be a positive integer.");
    }

    const rawTreeSize = c.req.query("tree_size");
    let checkpoint: AuditMerkleCheckpointRow | null;
    if (rawTreeSize !== undefined && rawTreeSize.trim() !== "") {
      if (!/^\d+$/.test(rawTreeSize.trim())) {
        return jsonErr(c, 400, "INVALID_INPUT", "tree_size must be a positive integer.");
      }
      const requestedTreeSize = Number(rawTreeSize.trim());
      checkpoint = await c.env.DB.prepare(
        `SELECT id, org_id, tree_size, last_seq, root_hash_hex,
                ed25519_pub_b64, sth_sig_b64, r2_worm_key, created_at
         FROM v9_audit_merkle_checkpoints
         WHERE org_id = ? AND tree_size = ?
         LIMIT 1`,
      )
        .bind(auth.orgId, requestedTreeSize)
        .first<AuditMerkleCheckpointRow>();
    } else {
      checkpoint = await c.env.DB.prepare(
        `SELECT id, org_id, tree_size, last_seq, root_hash_hex,
                ed25519_pub_b64, sth_sig_b64, r2_worm_key, created_at
         FROM v9_audit_merkle_checkpoints
         WHERE org_id = ? AND last_seq >= ?
         ORDER BY tree_size DESC, created_at DESC
         LIMIT 1`,
      )
        .bind(auth.orgId, targetSeq)
        .first<AuditMerkleCheckpointRow>();
    }

    if (!checkpoint) {
      return jsonErr(
        c,
        404,
        "NOT_FOUND",
        "No Merkle checkpoint covering the requested audit sequence was found.",
      );
    }

    const logsRes = await c.env.DB.prepare(
      `SELECT org_id, seq, prev_hash, entry_hash, actor_type, actor_id, category, action,
              target_type, target_id, metadata_json, ip_hash, created_at
       FROM org_immutable_audit_logs
       WHERE org_id = ?
       ORDER BY seq ASC
       LIMIT ?`,
    )
      .bind(auth.orgId, checkpoint.tree_size)
      .all<{
        org_id: string;
        seq: number;
        prev_hash: string;
        entry_hash: string;
        actor_type: string;
        actor_id: string;
        category: string;
        action: string;
        target_type: string | null;
        target_id: string | null;
        metadata_json: string;
        ip_hash: string | null;
        created_at: string;
      }>();

    const rows = logsRes.results ?? [];
    if (rows.length < checkpoint.tree_size) {
      return jsonErr(
        c,
        409,
        "MERKLE_TAMPER_DETECTED",
        "Audit log row count is smaller than checkpoint tree_size.",
      );
    }

    const leafIndex = rows.findIndex((r) => r.seq === targetSeq);
    if (leafIndex === -1) {
      return jsonErr(
        c,
        404,
        "NOT_FOUND",
        "Requested audit sequence was not found within checkpoint range.",
      );
    }

    const auditChainKey = resolveAuditChainKey(c.env, false);
    const genesisPrevHash = "0".repeat(64);
    let rowsIntegrityValid = true;
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]!;
      const expectedEntryHash = await computeImmutableAuditHash(
        {
          org_id: r.org_id,
          seq: r.seq,
          prev_hash: r.prev_hash,
          category: r.category,
          action: r.action,
          actor_type: r.actor_type,
          actor_id: r.actor_id,
          target_type: r.target_type ?? null,
          target_id: r.target_id ?? null,
          metadata_json: r.metadata_json,
          ip_hash: r.ip_hash ?? null,
          created_at: r.created_at,
        },
        auditChainKey,
      );
      if (r.entry_hash !== expectedEntryHash) {
        rowsIntegrityValid = false;
      }
      if (i === 0 && r.seq === 1 && r.prev_hash !== genesisPrevHash) {
        rowsIntegrityValid = false;
      }
      if (i > 0) {
        const prev = rows[i - 1]!;
        if (r.seq !== prev.seq + 1 || r.prev_hash !== prev.entry_hash) {
          rowsIntegrityValid = false;
        }
      }
    }

    const leafHashesHex = await Promise.all(
      rows.map((r) => computeMerkleLeafHashHex(r.seq, r.entry_hash)),
    );
    const targetRow = rows[leafIndex]!;
    const leafHashHex = leafHashesHex[leafIndex]!;
    const auditPath = await computeMerkleInclusionProof(leafHashesHex, leafIndex);

    const inclusionValid = await verifyMerkleInclusionProof({
      leafHashHex,
      leafIndex,
      treeSize: checkpoint.tree_size,
      rootHashHex: checkpoint.root_hash_hex,
      auditPathHex: auditPath,
    });

    const sthJcs = canonicalizeMerkleSthJcs({
      last_seq: checkpoint.last_seq,
      org_id: checkpoint.org_id,
      root_hash_hex: checkpoint.root_hash_hex,
      timestamp: checkpoint.created_at,
      tree_size: checkpoint.tree_size,
    });
    let sthSigValid = await verifyMerkleSthEd25519Signature(
      checkpoint.ed25519_pub_b64,
      checkpoint.sth_sig_b64,
      sthJcs,
    );
    const merkleEnv = c.env as EnvWithV9N4C;
    if (hasConfiguredMerkleSigningKey(merkleEnv)) {
      try {
        const configuredSigner = await resolveMerkleEd25519Signer(merkleEnv);
        if (!sameSecret(checkpoint.ed25519_pub_b64, configuredSigner.publicKeySpkiB64)) {
          sthSigValid = false;
        }
      } catch {
        sthSigValid = false;
      }
    } else if (isProductionOrStagingMerkleEnv(merkleEnv)) {
      sthSigValid = false;
    }

    const verified = rowsIntegrityValid && inclusionValid && sthSigValid;

    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    return c.json({
      seq: targetRow.seq,
      entry_hash: targetRow.entry_hash,
      leaf_hash_hex: leafHashHex,
      leaf_index: leafIndex,
      tree_size: checkpoint.tree_size,
      root_hash_hex: checkpoint.root_hash_hex,
      audit_path: auditPath,
      ed25519_pub_b64: checkpoint.ed25519_pub_b64,
      sth_sig_b64: checkpoint.sth_sig_b64,
      r2_worm_key: checkpoint.r2_worm_key,
      verified,
    });
  });

  // --------------------------------------------------------------------------
  // Part 3: Platform Admin Control Plane v2 (/admin/v2/*)
  // --------------------------------------------------------------------------

  // 1. GET /admin/v2/status-outbox
  baseApp.get("/admin/v2/status-outbox", async (c) => {
    const admin = await requireAdminV2(c);
    if (!admin.ok) return admin.response;

    const [componentsRes, incidentsRes, countsRes, outboxRes] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, slug, name_en, name_vi, name_ja, status, display_order, updated_at
         FROM w8_status_components
         ORDER BY display_order ASC, id ASC`,
      ).all<{
        id: string;
        slug: string;
        name_en: string;
        name_vi: string;
        name_ja: string;
        status: string;
        display_order: number;
        updated_at: string;
      }>(),
      c.env.DB.prepare(
        `SELECT id, title, severity, status, affected_components_json, started_at, resolved_at, updated_at
         FROM w8_status_incidents
         WHERE status != 'resolved'
         ORDER BY started_at DESC, id ASC
         LIMIT 50`,
      ).all<{
        id: string;
        title: string;
        severity: string;
        status: string;
        affected_components_json: string;
        started_at: string;
        resolved_at: string | null;
        updated_at: string;
      }>(),
      c.env.DB.prepare(
        `SELECT delivery_mode, COUNT(*) AS n
         FROM w8_system_email_outbox
         GROUP BY delivery_mode`,
      ).all<{ delivery_mode: string; n: number }>(),
      c.env.DB.prepare(
        `SELECT id, org_id, template_code, locale, recipient_hash, delivery_mode,
                provider_name, from_domain, subject, error_code, created_at
         FROM w8_system_email_outbox
         ORDER BY created_at DESC, id ASC
         LIMIT 50`,
      ).all<{
        id: string;
        org_id: string;
        template_code: string;
        locale: string;
        recipient_hash: string;
        delivery_mode: string;
        provider_name: string;
        from_domain: string;
        subject: string;
        error_code: string | null;
        created_at: string;
      }>(),
    ]);

    const counts = {
      queued: 0,
      sent: 0,
      dry_run: 0,
      failed: 0,
    };
    for (const row of countsRes.results ?? []) {
      const bucket = mapOutboxDeliveryModeToStatus(row.delivery_mode);
      counts[bucket] += Number(row.n ?? 0);
    }

    const activeIncidents = (incidentsRes.results ?? []).map((inc) => ({
      id: inc.id,
      title: scrubEmailsToDomainSummary(inc.title),
      severity: inc.severity,
      status: inc.status,
      affected_components: parseJsonArrayStrings(inc.affected_components_json),
      started_at: inc.started_at,
      resolved_at: inc.resolved_at,
      updated_at: inc.updated_at,
    }));

    const recentOutbox = (outboxRes.results ?? []).map((row) => ({
      id: row.id,
      org_id: row.org_id,
      template_code: row.template_code,
      template: row.template_code,
      locale: row.locale,
      status: mapOutboxDeliveryModeToStatus(row.delivery_mode),
      delivery_mode: row.delivery_mode,
      provider_name: row.provider_name,
      from_domain: row.from_domain,
      recipient_hash: row.recipient_hash,
      recipient_summary: `sha256:${row.recipient_hash.slice(0, 16)}`,
      subject: scrubEmailsToDomainSummary(row.subject),
      error_code: row.error_code,
      attempts: 1,
      created_at: row.created_at,
      updated_at: row.created_at,
    }));

    await recordPlatformAdminV2Audit(c.env.DB, {
      actorEmail: admin.email,
      action: "view.v2.status_outbox",
      target: "status-outbox",
    });

    const components = (componentsRes.results ?? []).map((comp) => ({
      id: comp.id,
      slug: comp.slug,
      name: scrubEmailsToDomainSummary(comp.name_en),
      name_en: scrubEmailsToDomainSummary(comp.name_en),
      name_vi: scrubEmailsToDomainSummary(comp.name_vi),
      name_ja: scrubEmailsToDomainSummary(comp.name_ja),
      status: comp.status,
      display_order: Number(comp.display_order ?? 0),
      updated_at: comp.updated_at,
    }));

    return c.json({
      overall: activeIncidents.length === 0 ? "operational" : "degraded",
      components,
      incidents: activeIncidents,
      active_incidents: activeIncidents,
      counts,
      outbox_counts: {
        ...counts,
        total: counts.queued + counts.sent + counts.dry_run + counts.failed,
      },
      outbox: recentOutbox,
      items: recentOutbox,
    });
  });

  // 2. GET /admin/v2/dlq & POST /admin/v2/dlq/replay-batch
  baseApp.get("/admin/v2/dlq", async (c) => {
    const admin = await requireAdminV2(c);
    if (!admin.ok) return admin.response;

    const orgFilter = c.req.query("org_id")?.trim() ?? "";
    if (orgFilter && !isId(orgFilter, "org")) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid org_id filter.");
    }
    const kindFilter = c.req.query("kind")?.trim() ?? "";
    const rawLimit = c.req.query("limit");
    let limit = 50;
    if (rawLimit !== undefined && rawLimit.trim() !== "") {
      if (!/^\d+$/.test(rawLimit.trim())) {
        return jsonErr(c, 400, "INVALID_INPUT", "limit must be a positive integer.");
      }
      const parsed = Number(rawLimit.trim());
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
        return jsonErr(c, 400, "INVALID_INPUT", "limit must be between 1 and 100.");
      }
      limit = parsed;
    }

    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (orgFilter) {
      conditions.push("org_id = ?");
      params.push(orgFilter);
    }
    if (kindFilter) {
      conditions.push("job_kind = ?");
      params.push(kindFilter);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const rowsRes = await c.env.DB.prepare(
      `SELECT id, org_id, job_kind, target_id, event_id, event_type,
              attempts, last_http_status, last_error, created_at
       FROM push_delivery_dead_letters
       ${whereClause}
       ORDER BY created_at DESC, id ASC
       LIMIT ?`,
    )
      .bind(...params, limit)
      .all<{
        id: string;
        org_id: string;
        job_kind: string;
        target_id: string;
        event_id: string;
        event_type: string;
        attempts: number;
        last_http_status: number | null;
        last_error: string | null;
        created_at: string;
      }>();

    const dlqRows = rowsRes.results ?? [];
    const statusById = new Map<string, "replayed" | "dismissed">();
    if (dlqRows.length > 0) {
      const placeholders = dlqRows.map(() => "?").join(", ");
      const auditActions = await c.env.DB.prepare(
        `SELECT target, action
         FROM platform_audit
         WHERE action IN ('v2.dlq.replay', 'v2.dlq.dismiss')
           AND target IN (${placeholders})
         ORDER BY created_at ASC`,
      )
        .bind(...dlqRows.map((r) => r.id))
        .all<{ target: string; action: string }>();
      for (const a of auditActions.results ?? []) {
        statusById.set(a.target, a.action === "v2.dlq.dismiss" ? "dismissed" : "replayed");
      }
    }

    const countsByKind: Record<string, number> = {};
    const countsByStatus: Record<string, number> = {
      dead_letter: 0,
      replayed: 0,
      dismissed: 0,
    };

    const items = dlqRows.map((row) => {
      const status = statusById.get(row.id) ?? "dead_letter";
      countsByKind[row.job_kind] = (countsByKind[row.job_kind] ?? 0) + 1;
      countsByStatus[status] = (countsByStatus[status] ?? 0) + 1;
      return {
        id: row.id,
        org_id: row.org_id,
        queue: row.job_kind,
        kind: row.job_kind,
        job_kind: row.job_kind,
        target_id: row.target_id,
        event_id: row.event_id,
        event_type: row.event_type,
        status,
        attempts: row.attempts,
        last_http_status: row.last_http_status,
        error_code: sanitizeDeadLetterErrorCode(row.last_http_status, row.last_error),
        payload_digest: `sha256:${row.event_id.slice(0, 16)}`,
        created_at: row.created_at,
      };
    });

    await recordPlatformAdminV2Audit(c.env.DB, {
      actorEmail: admin.email,
      action: "view.v2.dlq",
      target: orgFilter || "platform",
      orgId: orgFilter || null,
    });

    return c.json({
      summary: {
        total: items.length,
        by_kind: countsByKind,
        by_status: countsByStatus,
      },
      dead_letters: items,
      items,
    });
  });

  baseApp.post("/admin/v2/dlq/replay-batch", async (c) => {
    const admin = await requireAdminV2(c);
    if (!admin.ok) return admin.response;

    const bodyRes = await readLimitedJsonObject(c);
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.value;

    const rawIds = body.ids ?? body.dead_letter_ids ?? body.item_ids;
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      return jsonErr(c, 400, "INVALID_INPUT", "ids must be a non-empty array of dead-letter IDs.");
    }
    if (rawIds.length > MAX_DLQ_REPLAY_BATCH) {
      return jsonErr(
        c,
        400,
        "BATCH_LIMIT_EXCEEDED",
        `Maximum ${MAX_DLQ_REPLAY_BATCH} dead-letter IDs allowed per batch.`,
      );
    }

    const ids: string[] = [];
    for (const item of rawIds) {
      if (typeof item !== "string" || !/^[A-Za-z0-9_-]{3,128}$/.test(item.trim())) {
        return jsonErr(c, 400, "INVALID_INPUT", "Each dead-letter ID must be a valid identifier.");
      }
      const trimmed = item.trim();
      if (!ids.includes(trimmed)) {
        ids.push(trimmed);
      }
    }

    const mode = body.action === "dismiss" ? "dismiss" : "replay";
    const reason =
      typeof body.reason === "string" && body.reason.trim().length > 0
        ? body.reason.trim().slice(0, 250)
        : `Admin v2 batch ${mode}`;

    const throttled = await bumped(c.env.DB, `admin_v2_dlq_batch:${admin.email}`, 20, 1).catch(
      () => false,
    );
    if (throttled) {
      return jsonErr(
        c,
        429,
        "RATE_LIMITED",
        "Too many DLQ replay-batch requests. Wait one minute before retrying.",
      );
    }

    const placeholders = ids.map(() => "?").join(", ");
    const rowsRes = await c.env.DB.prepare(
      `SELECT id, org_id, job_kind, target_id, event_id, event_type, payload_json
       FROM push_delivery_dead_letters
       WHERE id IN (${placeholders})`,
    )
      .bind(...ids)
      .all<{
        id: string;
        org_id: string;
        job_kind: string;
        target_id: string;
        event_id: string;
        event_type: string;
        payload_json: string;
      }>();

    const byId = new Map((rowsRes.results ?? []).map((r) => [r.id, r]));
    const processedIds: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];

    for (const id of ids) {
      const row = byId.get(id);
      if (!row) {
        skipped.push({ id, reason: "NOT_FOUND" });
        continue;
      }

      if (mode === "dismiss") {
        await recordPlatformAdminV2Audit(c.env.DB, {
          orgId: row.org_id,
          actorEmail: admin.email,
          action: "v2.dlq.dismiss",
          target: row.id,
          reason,
        });
        processedIds.push(row.id);
        continue;
      }

      let parsedPayload: unknown;
      try {
        parsedPayload = JSON.parse(row.payload_json);
      } catch {
        skipped.push({ id, reason: "MALFORMED_PAYLOAD" });
        continue;
      }
      if (!parsedPayload || typeof parsedPayload !== "object" || Array.isArray(parsedPayload)) {
        skipped.push({ id, reason: "INVALID_PAYLOAD_TYPE" });
        continue;
      }
      const rec = parsedPayload as {
        kind?: unknown;
        payload_ref?: unknown;
        body?: unknown;
        body_redacted?: unknown;
        payload?: { payload_ref?: unknown };
      };
      if (rec.payload_ref === true || rec.payload?.payload_ref === true) {
        skipped.push({ id, reason: "PAYLOAD_REF_NOT_REPLAYABLE" });
        continue;
      }
      if (
        rec.kind === "v7_chat_bridge_outbound" &&
        (rec.body_redacted === true || typeof rec.body !== "string" || !rec.body.trim())
      ) {
        skipped.push({ id, reason: "REDACTED_PAYLOAD_NOT_REPLAYABLE" });
        continue;
      }

      if (typeof c.env.AGENT_DELIVERY?.send === "function") {
        if (
          isPushDeliveryJob(parsedPayload) ||
          isHostedRunnerJob(parsedPayload) ||
          rec.kind === "v7_chat_bridge_outbound"
        ) {
          await c.env.AGENT_DELIVERY.send({
            ...(parsedPayload as Record<string, unknown>),
            attempt: 1,
            replay: true,
          });
        } else if (
          row.job_kind === "org_webhook" ||
          row.job_kind === "a2a_push" ||
          row.job_kind === "agent_push"
        ) {
          await c.env.AGENT_DELIVERY.send({
            kind: "v7_push_delivery",
            job_kind: row.job_kind,
            org_id: row.org_id,
            target_id: row.target_id,
            delivery_id: `whd_replay_${row.id.slice(0, 24)}`,
            event_id: row.event_id,
            event_type: row.event_type,
            payload: parsedPayload as Record<string, unknown>,
            attempt: 1,
            replay: true,
          });
        }
      }

      await recordPlatformAdminV2Audit(c.env.DB, {
        orgId: row.org_id,
        actorEmail: admin.email,
        action: "v2.dlq.replay",
        target: row.id,
        reason,
      });
      processedIds.push(row.id);
    }

    await recordPlatformAdminV2Audit(c.env.DB, {
      actorEmail: admin.email,
      action: "v2.dlq.replay_batch",
      target: `batch:${processedIds.length}`,
      reason,
      payload: { action: mode, processed_ids: processedIds, skipped },
    });

    return c.json({
      ok: true,
      action: mode,
      requested_count: ids.length,
      replayed_count: processedIds.length,
      replayed_ids: processedIds,
      skipped,
    });
  });

  // 3. GET /admin/v2/noisy-neighbors & POST /admin/v2/tenants/:orgId/throttle
  baseApp.get("/admin/v2/noisy-neighbors", async (c) => {
    const admin = await requireAdminV2(c);
    if (!admin.ok) return admin.response;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const sinceIso = new Date(nowMs - 24 * 60 * 60_000).toISOString();
    const sinceMinute = new Date(nowMs - 60 * 60_000).toISOString().slice(0, 16);

    const [topOrgsRes, routeMetricsRes, throttlesRes] = await Promise.all([
      c.env.DB.prepare(
        `SELECT r.scope_id AS org_id,
                o.name AS org_name,
                SUM(r.hits) AS total_hits,
                SUM(r.blocked_hits) AS total_blocked_hits,
                MAX(r.updated_at) AS last_event_at
         FROM rate_limit_events r
         LEFT JOIN organizations o ON o.id = r.scope_id
         WHERE r.scope_type = 'org' AND r.updated_at >= ?
         GROUP BY r.scope_id
         ORDER BY total_blocked_hits DESC, total_hits DESC, r.scope_id ASC
         LIMIT 25`,
      )
        .bind(sinceIso)
        .all<{
          org_id: string;
          org_name: string | null;
          total_hits: number;
          total_blocked_hits: number;
          last_event_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT route_group,
                SUM(request_count) AS request_count,
                SUM(error_5xx_count) AS error_5xx_count,
                SUM(do_busy_count) AS do_busy_count,
                MAX(queue_depth) AS max_queue_depth,
                MAX(max_latency_ms) AS max_latency_ms
         FROM system_request_metrics
         WHERE bucket_minute >= ?
         GROUP BY route_group
         ORDER BY request_count DESC, route_group ASC
         LIMIT 25`,
      )
        .bind(sinceMinute)
        .all<{
          route_group: string;
          request_count: number;
          error_5xx_count: number;
          do_busy_count: number;
          max_queue_depth: number;
          max_latency_ms: number;
        }>(),
      c.env.DB.prepare(
        `SELECT t.org_id, o.name AS org_name, t.max_rpm, t.reason,
                t.expires_at, t.throttled_by_admin, t.updated_at
         FROM v9_admin_tenant_throttles t
         LEFT JOIN organizations o ON o.id = t.org_id
         WHERE t.expires_at > ?
         ORDER BY t.updated_at DESC, t.org_id ASC
         LIMIT 100`,
      )
        .bind(nowIso)
        .all<AdminTenantThrottleRow & { org_name: string | null }>(),
    ]);

    const activeThrottles = (throttlesRes.results ?? []).map((t) => ({
      org_id: t.org_id,
      org_name: t.org_name,
      max_rpm: Number(t.max_rpm),
      reason: t.reason,
      expires_at: t.expires_at,
      updated_at: t.updated_at,
    }));
    const throttleByOrg = new Map(activeThrottles.map((t) => [t.org_id, t]));

    const topOrgRows = topOrgsRes.results ?? [];
    const totalHitsAcrossTenants = topOrgRows.reduce(
      (sum, row) => sum + Number(row.total_hits ?? 0),
      0,
    );
    const topTenants = topOrgRows.map((row) => {
      const activeThrottle = throttleByOrg.get(row.org_id) ?? null;
      const totalHits = Number(row.total_hits ?? 0);
      const rpm = Math.round((totalHits / 1440) * 100) / 100;
      const queueSharePct =
        totalHitsAcrossTenants > 0
          ? Math.round((totalHits / totalHitsAcrossTenants) * 10_000) / 100
          : 0;
      return {
        org_id: row.org_id,
        org_name: row.org_name,
        rpm,
        hits_24h: totalHits,
        total_hits: totalHits,
        total_blocked_hits: Number(row.total_blocked_hits ?? 0),
        do_busy_count: null,
        error_rate_pct: null,
        queue_share_pct: queueSharePct,
        last_event_at: row.last_event_at,
        throttled: activeThrottle !== null,
        active_max_rpm: activeThrottle?.max_rpm ?? null,
        throttle_rpm_cap: activeThrottle?.max_rpm ?? null,
        throttle_expires_at: activeThrottle?.expires_at ?? null,
      };
    });

    const routeMetrics = (routeMetricsRes.results ?? []).map((m) => ({
      route_group: m.route_group,
      request_count: Number(m.request_count ?? 0),
      error_5xx_count: Number(m.error_5xx_count ?? 0),
      do_busy_count: Number(m.do_busy_count ?? 0),
      max_queue_depth: Number(m.max_queue_depth ?? 0),
      max_latency_ms: Number(m.max_latency_ms ?? 0),
    }));

    await recordPlatformAdminV2Audit(c.env.DB, {
      actorEmail: admin.email,
      action: "view.v2.noisy_neighbors",
      target: "noisy-neighbors",
    });

    return c.json({
      top_tenants: topTenants,
      active_throttles: activeThrottles,
      route_metrics: routeMetrics,
      items: topTenants,
    });
  });

  baseApp.post("/admin/v2/tenants/:orgId/throttle", async (c) => {
    const admin = await requireAdminV2(c);
    if (!admin.ok) return admin.response;

    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const bodyRes = await readLimitedJsonObject(c);
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.value;

    const orgExists = await c.env.DB.prepare(`SELECT id FROM organizations WHERE id = ? LIMIT 1`)
      .bind(orgId)
      .first<{ id: string }>();
    if (!orgExists) {
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const isClear = body.clear === true || body.action === "clear" || body.max_rpm === null;

    const rawReason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (
      rawReason.length < 3 ||
      rawReason.length > 250 ||
      redactSecrets(rawReason) !== rawReason ||
      Array.from(rawReason).some((ch) => ch.charCodeAt(0) < 32)
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "reason must be 3..250 printable characters without secrets.",
      );
    }

    if (isClear) {
      await c.env.DB.batch([
        c.env.DB.prepare(`DELETE FROM v9_admin_tenant_throttles WHERE org_id = ?`).bind(orgId),
        c.env.DB.prepare(`DELETE FROM platform_rate_window WHERE bucket = ?`).bind(
          `v9_admin_throttle:${orgId}`,
        ),
      ]);
      clearAdminTenantThrottleCache(orgId);
      await recordPlatformAdminV2Audit(c.env.DB, {
        orgId,
        actorEmail: admin.email,
        action: "v2.tenant.throttle.clear",
        target: orgId,
        reason: rawReason,
      });
      return c.json({
        ok: true,
        org_id: orgId,
        active: false,
        throttle: null,
      });
    }

    const maxRpm = body.max_rpm !== undefined ? body.max_rpm : body.rpm_cap;
    const ttlMinutes = body.ttl_minutes !== undefined ? body.ttl_minutes : body.duration_minutes;
    if (
      typeof maxRpm !== "number" ||
      !Number.isSafeInteger(maxRpm) ||
      maxRpm < 1 ||
      maxRpm > 100_000
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "max_rpm must be an integer between 1 and 100000.");
    }
    if (
      typeof ttlMinutes !== "number" ||
      !Number.isSafeInteger(ttlMinutes) ||
      ttlMinutes < 1 ||
      ttlMinutes > 1440
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "ttl_minutes must be an integer between 1 and 1440.");
    }

    const nowMs = Date.now();
    const updatedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMinutes * 60_000).toISOString();

    await c.env.DB.prepare(
      `INSERT INTO v9_admin_tenant_throttles (
         org_id, max_rpm, reason, expires_at, throttled_by_admin, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         max_rpm = excluded.max_rpm,
         reason = excluded.reason,
         expires_at = excluded.expires_at,
         throttled_by_admin = excluded.throttled_by_admin,
         updated_at = excluded.updated_at`,
    )
      .bind(orgId, maxRpm, rawReason, expiresAt, admin.email, updatedAt)
      .run();

    clearAdminTenantThrottleCache(orgId);

    await recordPlatformAdminV2Audit(c.env.DB, {
      orgId,
      actorEmail: admin.email,
      action: "v2.tenant.throttle.apply",
      target: orgId,
      reason: rawReason,
      payload: { max_rpm: maxRpm, ttl_minutes: ttlMinutes, expires_at: expiresAt },
    });

    return c.json({
      ok: true,
      org_id: orgId,
      active: true,
      throttle: {
        org_id: orgId,
        max_rpm: maxRpm,
        ttl_minutes: ttlMinutes,
        reason: rawReason,
        expires_at: expiresAt,
        updated_at: updatedAt,
      },
    });
  });

  // 4. GET /admin/v2/orgs/:orgId/merkle-verify
  baseApp.get("/admin/v2/orgs/:orgId/merkle-verify", async (c) => {
    const admin = await requireAdminV2(c);
    if (!admin.ok) return admin.response;

    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const orgExists = await c.env.DB.prepare(`SELECT id FROM organizations WHERE id = ? LIMIT 1`)
      .bind(orgId)
      .first<{ id: string }>();
    if (!orgExists) {
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const auditChainKey = resolveAuditChainKey(c.env, false);
    const [linearChain, latestCheckpoint] = await Promise.all([
      verifyImmutableAuditChain(c.env.DB, orgId, { auditChainKey }),
      c.env.DB.prepare(
        `SELECT id, org_id, tree_size, last_seq, root_hash_hex,
                ed25519_pub_b64, sth_sig_b64, r2_worm_key, created_at
         FROM v9_audit_merkle_checkpoints
         WHERE org_id = ?
         ORDER BY tree_size DESC, created_at DESC
         LIMIT 1`,
      )
        .bind(orgId)
        .first<AuditMerkleCheckpointRow>(),
    ]);

    let checkpointSummary: {
      id: string;
      tree_size: number;
      last_seq: number;
      root_hash_hex: string;
      computed_root_hash_hex: string | null;
      root_matches: boolean;
      ed25519_pub_b64: string;
      sth_signature_valid: boolean;
      r2_worm_key: string | null;
      r2_worm_present: boolean;
      r2_worm_verified: boolean;
      created_at: string;
    } | null = null;

    let overallVerified = linearChain.valid;

    if (latestCheckpoint) {
      const sliceRes = await c.env.DB.prepare(
        `SELECT seq, entry_hash
         FROM org_immutable_audit_logs
         WHERE org_id = ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
        .bind(orgId, latestCheckpoint.tree_size)
        .all<{ seq: number; entry_hash: string }>();
      const sliceRows = sliceRes.results ?? [];

      let computedRootHex: string | null = null;
      let rootMatches = false;
      if (
        sliceRows.length === latestCheckpoint.tree_size &&
        sliceRows[sliceRows.length - 1]?.seq === latestCheckpoint.last_seq
      ) {
        const leaves = await Promise.all(
          sliceRows.map((r) => computeMerkleLeafHashHex(r.seq, r.entry_hash)),
        );
        computedRootHex = await computeMerkleTreeHeadHex(leaves);
        rootMatches = sameSecret(
          computedRootHex.toLowerCase(),
          latestCheckpoint.root_hash_hex.toLowerCase(),
        );
      }

      const sthJcs = canonicalizeMerkleSthJcs({
        last_seq: latestCheckpoint.last_seq,
        org_id: latestCheckpoint.org_id,
        root_hash_hex: latestCheckpoint.root_hash_hex,
        timestamp: latestCheckpoint.created_at,
        tree_size: latestCheckpoint.tree_size,
      });
      let sthSignatureValid = await verifyMerkleSthEd25519Signature(
        latestCheckpoint.ed25519_pub_b64,
        latestCheckpoint.sth_sig_b64,
        sthJcs,
      );
      const merkleEnv = c.env as EnvWithV9N4C;
      if (hasConfiguredMerkleSigningKey(merkleEnv)) {
        try {
          const configuredSigner = await resolveMerkleEd25519Signer(merkleEnv);
          if (!sameSecret(latestCheckpoint.ed25519_pub_b64, configuredSigner.publicKeySpkiB64)) {
            sthSignatureValid = false;
          }
        } catch {
          sthSignatureValid = false;
        }
      } else if (isProductionOrStagingMerkleEnv(merkleEnv)) {
        sthSignatureValid = false;
      }

      let r2WormPresent = false;
      let r2WormVerified = false;
      const artifactsBucket = (c.env as Env & { ARTIFACTS?: R2Bucket }).ARTIFACTS;
      const hasBoundArtifactsBucket = Boolean(
        artifactsBucket &&
        (typeof artifactsBucket.get === "function" || typeof artifactsBucket.head === "function"),
      );
      if (latestCheckpoint.r2_worm_key && hasBoundArtifactsBucket && artifactsBucket) {
        if (typeof artifactsBucket.get === "function") {
          const obj = await artifactsBucket.get(latestCheckpoint.r2_worm_key);
          if (obj) {
            r2WormPresent = true;
            const metaRoot = obj.customMetadata?.root_hash_hex;
            const metaRetention = obj.customMetadata?.worm_retention;
            let bodyRootMatches: boolean;
            try {
              const parsedBody = JSON.parse(await obj.text()) as { root_hash_hex?: unknown };
              bodyRootMatches =
                typeof parsedBody.root_hash_hex === "string" &&
                sameSecret(
                  parsedBody.root_hash_hex.toLowerCase(),
                  latestCheckpoint.root_hash_hex.toLowerCase(),
                );
            } catch {
              bodyRootMatches = false;
            }
            r2WormVerified =
              bodyRootMatches &&
              metaRetention === "immutable" &&
              (metaRoot === undefined ||
                sameSecret(metaRoot.toLowerCase(), latestCheckpoint.root_hash_hex.toLowerCase()));
          }
        } else if (typeof artifactsBucket.head === "function") {
          const headObj = await artifactsBucket.head(latestCheckpoint.r2_worm_key);
          if (headObj) {
            r2WormPresent = true;
            r2WormVerified = headObj.customMetadata?.worm_retention === "immutable";
          }
        }
      } else if (!latestCheckpoint.r2_worm_key && !hasBoundArtifactsBucket) {
        r2WormVerified = true;
      }

      checkpointSummary = {
        id: latestCheckpoint.id,
        tree_size: latestCheckpoint.tree_size,
        last_seq: latestCheckpoint.last_seq,
        root_hash_hex: latestCheckpoint.root_hash_hex,
        computed_root_hash_hex: computedRootHex,
        root_matches: rootMatches,
        ed25519_pub_b64: latestCheckpoint.ed25519_pub_b64,
        sth_signature_valid: sthSignatureValid,
        r2_worm_key: latestCheckpoint.r2_worm_key,
        r2_worm_present: r2WormPresent,
        r2_worm_verified: r2WormVerified,
        created_at: latestCheckpoint.created_at,
      };

      const wormRequirementMet = hasBoundArtifactsBucket
        ? Boolean(latestCheckpoint.r2_worm_key) && r2WormVerified
        : latestCheckpoint.r2_worm_key
          ? r2WormVerified
          : true;
      overallVerified = linearChain.valid && rootMatches && sthSignatureValid && wormRequirementMet;
    }

    await recordPlatformAdminV2Audit(c.env.DB, {
      orgId,
      actorEmail: admin.email,
      action: "view.v2.merkle_verify",
      target: orgId,
    });

    return c.json({
      org_id: orgId,
      verified: overallVerified,
      hash_chain_valid: linearChain.valid,
      merkle_root: checkpointSummary ? `sha256:${checkpointSummary.root_hash_hex}` : "sha256:empty",
      tree_size: checkpointSummary ? checkpointSummary.tree_size : linearChain.count,
      consistency_proof_nodes: checkpointSummary
        ? Math.max(0, Math.ceil(Math.log2(Math.max(1, checkpointSummary.tree_size))))
        : 0,
      verified_at: new Date().toISOString(),
      linear_chain: linearChain,
      has_checkpoint: latestCheckpoint !== null,
      merkle_checkpoint: checkpointSummary,
    });
  });

  // 5. Dual-Control Break-Glass (/admin/v2/break-glass*)
  baseApp.get("/admin/v2/break-glass", async (c) => {
    const admin = await requireAdminV2(c);
    if (!admin.ok) return admin.response;

    const orgFilter = c.req.query("org_id")?.trim() ?? "";
    if (orgFilter && !isId(orgFilter, "org")) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid org_id filter.");
    }
    await expireStaleBreakGlassSessions(c.env.DB);

    const rowsRes = orgFilter
      ? await c.env.DB.prepare(
          `SELECT id, org_id, reason, scope, requested_by_admin, countersigned_by_admin,
                  status, customer_audit_receipt_id, expires_at, created_at, activated_at
           FROM v9_admin_break_glass_sessions
           WHERE org_id = ?
           ORDER BY created_at DESC, id ASC
           LIMIT 100`,
        )
          .bind(orgFilter)
          .all<BreakGlassSessionRow>()
      : await c.env.DB.prepare(
          `SELECT id, org_id, reason, scope, requested_by_admin, countersigned_by_admin,
                  status, customer_audit_receipt_id, expires_at, created_at, activated_at
           FROM v9_admin_break_glass_sessions
           ORDER BY created_at DESC, id ASC
           LIMIT 100`,
        ).all<BreakGlassSessionRow>();

    const sessions = await Promise.all(
      (rowsRes.results ?? []).map(async (s) => {
        const { requested_by_admin, countersigned_by_admin, ...rest } = s;
        return {
          ...rest,
          target_org_id: s.org_id,
          justification: s.reason,
          requester_hash: `sha256:${(await sha256Hex(requested_by_admin)).slice(0, 16)}`,
          countersigner_hash: countersigned_by_admin
            ? `sha256:${(await sha256Hex(countersigned_by_admin)).slice(0, 16)}`
            : null,
        };
      }),
    );
    await recordPlatformAdminV2Audit(c.env.DB, {
      orgId: orgFilter || null,
      actorEmail: admin.email,
      action: "view.v2.break_glass",
      target: orgFilter || "platform",
    });

    return c.json({
      sessions,
      items: sessions,
    });
  });

  baseApp.post("/admin/v2/break-glass/request", async (c) => {
    const admin = await requireAdminV2(c);
    if (!admin.ok) return admin.response;

    const bodyRes = await readLimitedJsonObject(c);
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.value;

    const rawOrgId =
      typeof body.org_id === "string"
        ? body.org_id
        : typeof body.target_org_id === "string"
          ? body.target_org_id
          : "";
    const orgId = rawOrgId.trim();
    if (!isId(orgId, "org")) {
      return jsonErr(c, 400, "INVALID_INPUT", "Valid org_id is required.");
    }
    const orgExists = await c.env.DB.prepare(`SELECT id FROM organizations WHERE id = ? LIMIT 1`)
      .bind(orgId)
      .first<{ id: string }>();
    if (!orgExists) {
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const rawScope = typeof body.scope === "string" ? body.scope.trim() : "";
    const scope =
      rawScope === "audit.merkle_inspect" || rawScope === "audit.read_only"
        ? "metadata_inspect"
        : rawScope === "dlq.tenant_recovery"
          ? "dlq_payload_inspect"
          : rawScope === "room.emergency_unlock"
            ? "emergency_unlock"
            : rawScope;
    if (!BREAK_GLASS_SCOPES.has(scope)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "scope must be one of: metadata_inspect, dlq_payload_inspect, emergency_unlock.",
      );
    }

    const rawReasonInput =
      typeof body.reason === "string"
        ? body.reason
        : typeof body.justification === "string"
          ? body.justification
          : "";
    const reason = rawReasonInput.trim();
    if (
      reason.length < BREAK_GLASS_MIN_REASON_LEN ||
      reason.length > 500 ||
      redactSecrets(reason) !== reason ||
      Array.from(reason).some((ch) => ch.charCodeAt(0) < 32)
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `reason must be at least ${BREAK_GLASS_MIN_REASON_LEN} printable characters without secrets.`,
      );
    }

    const sessionId = `bgs_${randomHex(16)}`;
    const createdAt = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO v9_admin_break_glass_sessions (
         id, org_id, reason, scope, requested_by_admin, countersigned_by_admin,
         status, customer_audit_receipt_id, expires_at, created_at, activated_at
       ) VALUES (?, ?, ?, ?, ?, NULL, 'pending_countersign', NULL, NULL, ?, NULL)`,
    )
      .bind(sessionId, orgId, reason, scope, admin.email, createdAt)
      .run();

    await recordPlatformAdminV2Audit(c.env.DB, {
      orgId,
      actorEmail: admin.email,
      action: "v2.break_glass.request",
      target: sessionId,
      reason,
      payload: { org_id: orgId, scope },
    });

    const session: BreakGlassSessionRow = {
      id: sessionId,
      org_id: orgId,
      reason,
      scope: scope as BreakGlassScope,
      requested_by_admin: admin.email,
      countersigned_by_admin: null,
      status: "pending_countersign",
      customer_audit_receipt_id: null,
      expires_at: null,
      created_at: createdAt,
      activated_at: null,
    };

    return c.json({ session }, 201);
  });

  baseApp.post("/admin/v2/break-glass/:sessionId/countersign", async (c) => {
    const admin = await requireAdminV2(c);
    if (!admin.ok) return admin.response;

    const bodyRes = await readLimitedJsonObject(c, { allowEmpty: true });
    if (!bodyRes.ok) return bodyRes.response;

    const sessionId = c.req.param("sessionId");
    if (!BREAK_GLASS_SESSION_ID_RE.test(sessionId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Break-glass session was not found.");
    }

    await expireStaleBreakGlassSessions(c.env.DB);

    const session = await c.env.DB.prepare(
      `SELECT id, org_id, reason, scope, requested_by_admin, countersigned_by_admin,
              status, customer_audit_receipt_id, expires_at, created_at, activated_at
       FROM v9_admin_break_glass_sessions
       WHERE id = ?
       LIMIT 1`,
    )
      .bind(sessionId)
      .first<BreakGlassSessionRow>();

    if (!session) {
      return jsonErr(c, 404, "NOT_FOUND", "Break-glass session was not found.");
    }

    if (admin.email.trim().toLowerCase() === session.requested_by_admin.trim().toLowerCase()) {
      await recordPlatformAdminV2Audit(c.env.DB, {
        orgId: session.org_id,
        actorEmail: admin.email,
        action: "v2.break_glass.dual_control_denied",
        target: session.id,
        reason: "Self-countersign blocked by dual-control policy",
      }).catch(() => undefined);
      return jsonErr(
        c,
        403,
        "DUAL_CONTROL_VIOLATION",
        "Dual-control break-glass requires countersignature by a second distinct Platform Admin.",
      );
    }

    if (session.status !== "pending_countersign") {
      return jsonErr(
        c,
        409,
        "INVALID_SESSION_STATE",
        `Break-glass session cannot be countersigned from state '${session.status}'.`,
      );
    }

    const nowMs = Date.now();
    const activatedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + BREAK_GLASS_TTL_MS).toISOString();

    const claim = await c.env.DB.prepare(
      `UPDATE v9_admin_break_glass_sessions
       SET status = 'active',
           countersigned_by_admin = ?,
           activated_at = ?,
           expires_at = ?
       WHERE id = ? AND status = 'pending_countersign'`,
    )
      .bind(admin.email, activatedAt, expiresAt, session.id)
      .run();

    if ((claim.meta?.changes ?? 0) !== 1) {
      return jsonErr(
        c,
        409,
        "INVALID_SESSION_STATE",
        "Break-glass session was already modified concurrently.",
      );
    }

    let customerReceipt;
    try {
      customerReceipt = await appendImmutableAuditEvent(
        c.env.DB,
        {
          orgId: session.org_id,
          actorType: "system",
          actorId: "kumiro_platform_dual_control",
          category: "data.export",
          action: "platform.break_glass.activated",
          targetType: "break_glass_session",
          targetId: session.id,
          metadata: {
            session_id: session.id,
            scope: session.scope,
            reason: scrubEmailsCompletely(session.reason),
            expires_at: expiresAt,
            dual_control_verified: true,
          },
        },
        { auditChainKey: resolveAuditChainKey(c.env, false) },
      );
    } catch (err) {
      await c.env.DB.prepare(
        `UPDATE v9_admin_break_glass_sessions
         SET status = 'pending_countersign',
             countersigned_by_admin = NULL,
             activated_at = NULL,
             expires_at = NULL
         WHERE id = ?`,
      )
        .bind(session.id)
        .run()
        .catch(() => undefined);
      throw err;
    }

    await c.env.DB.prepare(
      `UPDATE v9_admin_break_glass_sessions
       SET customer_audit_receipt_id = ?
       WHERE id = ?`,
    )
      .bind(customerReceipt.id, session.id)
      .run();

    await recordPlatformAdminV2Audit(c.env.DB, {
      orgId: session.org_id,
      actorEmail: admin.email,
      action: "v2.break_glass.countersign",
      target: session.id,
      reason: session.reason,
      payload: {
        customer_audit_receipt_id: customerReceipt.id,
        expires_at: expiresAt,
        scope: session.scope,
      },
    });

    const activatedSession: BreakGlassSessionRow = {
      ...session,
      countersigned_by_admin: admin.email,
      status: "active",
      customer_audit_receipt_id: customerReceipt.id,
      activated_at: activatedAt,
      expires_at: expiresAt,
    };

    return c.json({
      session: activatedSession,
      ttl_seconds: 900,
      customer_audit_receipt: customerReceipt,
    });
  });

  baseApp.post("/admin/v2/break-glass/:sessionId/revoke", async (c) => {
    const admin = await requireAdminV2(c);
    if (!admin.ok) return admin.response;

    const bodyRes = await readLimitedJsonObject(c, { allowEmpty: true });
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.value;

    const sessionId = c.req.param("sessionId");
    if (!BREAK_GLASS_SESSION_ID_RE.test(sessionId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Break-glass session was not found.");
    }

    await expireStaleBreakGlassSessions(c.env.DB);

    const session = await c.env.DB.prepare(
      `SELECT id, org_id, reason, scope, requested_by_admin, countersigned_by_admin,
              status, customer_audit_receipt_id, expires_at, created_at, activated_at
       FROM v9_admin_break_glass_sessions
       WHERE id = ?
       LIMIT 1`,
    )
      .bind(sessionId)
      .first<BreakGlassSessionRow>();

    if (!session) {
      return jsonErr(c, 404, "NOT_FOUND", "Break-glass session was not found.");
    }

    const revokeReason =
      typeof body.reason === "string" && body.reason.trim().length > 0
        ? redactSecrets(body.reason.trim()).slice(0, 250)
        : "Revoked by Platform Admin";

    if (session.status !== "revoked") {
      await c.env.DB.prepare(
        `UPDATE v9_admin_break_glass_sessions SET status = 'revoked' WHERE id = ?`,
      )
        .bind(session.id)
        .run();

      await recordPlatformAdminV2Audit(c.env.DB, {
        orgId: session.org_id,
        actorEmail: admin.email,
        action: "v2.break_glass.revoke",
        target: session.id,
        reason: revokeReason,
      });
    }

    return c.json({
      ok: true,
      session: {
        ...session,
        status: "revoked" as const,
      },
    });
  });

  baseApp.all("/admin/v2/*", async (c) => {
    const admin = await requireAdminV2(c);
    if (!admin.ok) return admin.response;
    return jsonErr(c, 404, "NOT_FOUND", "Admin v2 endpoint was not found.");
  });
}
