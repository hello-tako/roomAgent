import { createId, isId, sameSecret, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import {
  generateGatewayToken,
  isGatewayBearerToken,
  randomHex,
  resolveGatewayPrincipal,
} from "./gateway-auth";
import {
  COOKIE_SESSION_NAME,
  CSRF_COOKIE_NAME,
  extractCookieSessionToken,
  extractCsrfCookieToken,
  resolveHttpPrincipal,
  resolveHumanCookieSession,
  verifyDoubleSubmitCsrf,
} from "./http-principal";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_CODE_RE = /^\d{6}$/;
const RECOVERY_CODE_COUNT = 8;
const TOTP_MAX_FAILURES = 5;
const TOTP_LOCKOUT_MS = 15 * 60 * 1000;
const TOTP_LOCKOUT_WINDOW_KEY = "totp_lockout_v1";
const TOTP_ENC_PREFIX = "totp:enc:v1:";
const COOKIE_SESSION_MAX_AGE_SEC = 86_400;
const COOKIE_SESSION_PREFIX = "cses_";
const CSRF_PREFIX = "csrf_";
const DEFAULT_ROTATE_EXPIRES_DAYS = 90;

class TotpEncryptionKeyMissingError extends Error {
  constructor() {
    super("TOTP_ENCRYPTION_KEY (>=16 chars) is required.");
  }
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function deriveTotpAesKey(env: Env): Promise<CryptoKey> {
  const rawKey = (env as Env & { TOTP_ENCRYPTION_KEY?: string }).TOTP_ENCRYPTION_KEY?.trim() ?? "";
  if (rawKey.length < 16) {
    throw new TotpEncryptionKeyMissingError();
  }
  const material = new TextEncoder().encode(`kumiro:w1:totp:v1:${rawKey}`);
  const digest = await crypto.subtle.digest("SHA-256", material);
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function protectTotpSecret(env: Env, plaintext: string): Promise<string> {
  const key = await deriveTotpAesKey(env);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext)),
  );
  return `${TOTP_ENC_PREFIX}${bytesToHex(iv)}:${bytesToHex(encrypted)}`;
}

async function revealTotpSecret(env: Env, stored: string): Promise<string> {
  const key = await deriveTotpAesKey(env);
  if (!stored.startsWith(TOTP_ENC_PREFIX)) {
    throw new TotpEncryptionKeyMissingError();
  }
  const rest = stored.slice(TOTP_ENC_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) {
    throw new Error("Malformed encrypted TOTP factor.");
  }
  const iv = hexToBytes(rest.slice(0, sep));
  const cipher = hexToBytes(rest.slice(sep + 1));
  if (!iv || iv.length !== 12 || !cipher || cipher.length === 0) {
    throw new Error("Malformed encrypted TOTP factor.");
  }
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    cipher as BufferSource,
  );
  return new TextDecoder().decode(plainBuf);
}

async function checkTotpUserLockout(
  db: D1Database,
  userId: string,
  nowMs: number = Date.now(),
): Promise<{ locked: boolean; retryAfterSeconds: number }> {
  const row = await db
    .prepare(
      `SELECT hits, updated_at
       FROM rate_limit_events
       WHERE window_key = ? AND scope_type = 'token' AND scope_id = ?
       LIMIT 1`,
    )
    .bind(TOTP_LOCKOUT_WINDOW_KEY, `totp_user:${userId}`)
    .first<{ hits: number; updated_at: string }>();
  if (!row) {
    return { locked: false, retryAfterSeconds: 0 };
  }
  const updatedMs = Date.parse(row.updated_at);
  if (!Number.isFinite(updatedMs) || nowMs - updatedMs >= TOTP_LOCKOUT_MS) {
    return { locked: false, retryAfterSeconds: 0 };
  }
  if (row.hits >= TOTP_MAX_FAILURES) {
    const retryAfterSeconds = Math.max(1, Math.ceil((updatedMs + TOTP_LOCKOUT_MS - nowMs) / 1000));
    return { locked: true, retryAfterSeconds };
  }
  return { locked: false, retryAfterSeconds: 0 };
}

async function recordTotpUserFailure(
  env: Env,
  orgId: string,
  userId: string,
  reason: string,
  nowMs: number = Date.now(),
): Promise<{ locked: boolean; retryAfterSeconds: number; attempts: number }> {
  const scopeId = `totp_user:${userId}`;
  const nowIso = new Date(nowMs).toISOString();
  const expiredCutoffIso = new Date(nowMs - TOTP_LOCKOUT_MS).toISOString();

  const updated = await env.DB.prepare(
    `INSERT INTO rate_limit_events (window_key, scope_type, scope_id, hits, blocked_hits, updated_at)
     VALUES (?, 'token', ?, 1, 0, ?)
     ON CONFLICT(window_key, scope_type, scope_id) DO UPDATE SET
       hits = CASE
         WHEN rate_limit_events.updated_at <= ? THEN 1
         ELSE rate_limit_events.hits + 1
       END,
       blocked_hits = CASE
         WHEN (CASE WHEN rate_limit_events.updated_at <= ? THEN 1 ELSE rate_limit_events.hits + 1 END) >= ?
           THEN 1
         ELSE 0
       END,
       updated_at = CASE
         WHEN rate_limit_events.updated_at > ? AND rate_limit_events.hits >= ?
           THEN rate_limit_events.updated_at
         ELSE excluded.updated_at
       END
     RETURNING hits, updated_at`,
  )
    .bind(
      TOTP_LOCKOUT_WINDOW_KEY,
      scopeId,
      nowIso,
      expiredCutoffIso,
      expiredCutoffIso,
      TOTP_MAX_FAILURES,
      expiredCutoffIso,
      TOTP_MAX_FAILURES,
    )
    .first<{ hits: number; updated_at: string }>();

  const nextHits = updated?.hits ?? 1;
  const anchorIso = updated?.updated_at ?? nowIso;

  await recordSensitiveAuditIfEnabled(env, {
    orgId,
    actorType: "human",
    actorId: userId,
    category: "auth.login",
    action: "totp.failure",
    targetType: "user",
    targetId: userId,
    metadata: { reason, attempts: nextHits },
  });

  if (nextHits >= TOTP_MAX_FAILURES) {
    const anchorMs = Date.parse(anchorIso);
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil(((Number.isFinite(anchorMs) ? anchorMs : nowMs) + TOTP_LOCKOUT_MS - nowMs) / 1000),
    );
    await recordSensitiveAuditIfEnabled(env, {
      orgId,
      actorType: "human",
      actorId: userId,
      category: "auth.login",
      action: "totp.lockout",
      targetType: "user",
      targetId: userId,
      metadata: { reason, attempts: nextHits, retry_after_seconds: retryAfterSeconds },
    });
    return { locked: true, retryAfterSeconds, attempts: nextHits };
  }

  return { locked: false, retryAfterSeconds: 0, attempts: nextHits };
}

async function clearTotpUserFailures(db: D1Database, userId: string): Promise<void> {
  await db
    .prepare(
      `DELETE FROM rate_limit_events
       WHERE window_key = ? AND scope_type = 'token' AND scope_id = ?`,
    )
    .bind(TOTP_LOCKOUT_WINDOW_KEY, `totp_user:${userId}`)
    .run();
}

export { extractCookieSessionToken, verifyDoubleSubmitCsrf };

/** Returns true only when W1_SECURITY_HARDENING_ENABLED is set to "1". */
export function isW1SecurityHardeningEnabled(env: Env): boolean {
  return (env as unknown as Record<string, unknown>).W1_SECURITY_HARDENING_ENABLED === "1";
}

/** Encodes raw bytes into RFC 4648 uppercase Base32 without padding. */
export function base32Encode(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 0x1f]!;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f]!;
  }
  return out;
}

/** Decodes an RFC 4648 Base32 string (ignoring whitespace, hyphens, and '=' padding). */
export function base32Decode(str: string): Uint8Array {
  const cleaned = str
    .trim()
    .replace(/[\s-]+/g, "")
    .replace(/=+$/g, "")
    .toUpperCase();
  if (cleaned.length === 0) return new Uint8Array(0);
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]!);
    if (idx === -1) {
      throw new Error(`Invalid Base32 character at index ${i}.`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

/** Generates a 6-digit RFC 6238 TOTP code using HMAC-SHA1 via WebCrypto. */
export async function generateTotpCode(
  secretBytes: Uint8Array,
  timeSec: number = Math.floor(Date.now() / 1000),
  stepSec: number = TOTP_STEP_SECONDS,
): Promise<string> {
  if (secretBytes.length === 0) {
    throw new Error("TOTP key bytes must not be empty.");
  }
  if (!Number.isFinite(timeSec) || timeSec < 0 || !Number.isFinite(stepSec) || stepSec <= 0) {
    throw new Error("Invalid TOTP time or step.");
  }
  const counter = Math.floor(timeSec / stepSec);
  const counterBuf = new Uint8Array(8);
  const view = new DataView(counterBuf.buffer);
  view.setUint32(0, Math.floor(counter / 0x1_0000_0000), false);
  view.setUint32(4, counter >>> 0, false);

  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes as BufferSource,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const hmac = new Uint8Array(await crypto.subtle.sign("HMAC", key, counterBuf));
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  const mod = 10 ** TOTP_DIGITS;
  return String(binary % mod).padStart(TOTP_DIGITS, "0");
}

async function findMatchingTotpStep(
  secretBytes: Uint8Array,
  code: string,
  timeSec: number = Math.floor(Date.now() / 1000),
  window: number = 1,
  stepSec: number = TOTP_STEP_SECONDS,
): Promise<number | null> {
  const trimmed = code.trim();
  if (!TOTP_CODE_RE.test(trimmed) || secretBytes.length === 0) {
    return null;
  }
  if (!Number.isFinite(timeSec) || timeSec < 0 || !Number.isInteger(window) || window < 0) {
    return null;
  }
  const baseStep = Math.floor(timeSec / stepSec);
  let matchedStep: number | null = null;
  for (let delta = -window; delta <= window; delta += 1) {
    const step = baseStep + delta;
    if (step < 0) continue;
    const expected = await generateTotpCode(secretBytes, step * stepSec, stepSec);
    if (sameSecret(expected, trimmed) && matchedStep === null) {
      matchedStep = step;
    }
  }
  return matchedStep;
}

/** Verifies a 6-digit RFC 6238 TOTP code within +-window time steps. */
export async function verifyTotpCode(
  secretBytes: Uint8Array,
  code: string,
  timeSec: number = Math.floor(Date.now() / 1000),
  window: number = 1,
): Promise<boolean> {
  return (await findMatchingTotpStep(secretBytes, code, timeSec, window)) !== null;
}

function errorJson(c: Ctx, status: ErrorStatus, code: string, message: string): Response {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function normalizeRecoveryCode(value: string): string {
  return value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function generateRecoveryCodes(): string[] {
  const codes: string[] = [];
  for (let i = 0; i < RECOVERY_CODE_COUNT; i += 1) {
    const bytes = new Uint8Array(5);
    crypto.getRandomValues(bytes);
    const encoded = base32Encode(bytes);
    codes.push(`${encoded.slice(0, 4)}-${encoded.slice(4, 8)}`);
  }
  return codes;
}

async function resolveHumanBearerGlobal(
  c: Ctx,
  opts?: { allowTotpPending?: boolean },
): Promise<
  | { ok: true; userId: string; orgId: string; sessionId: string | null }
  | { ok: false; response: Response }
> {
  const authorization = c.req.header("authorization") ?? "";
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";

  if (!authorization.trim()) {
    const cookieHeader = c.req.header("cookie");
    const sessionToken = extractCookieSessionToken(cookieHeader);
    if (!sessionToken) {
      return {
        ok: false,
        response: errorJson(
          c,
          401,
          "SESSION_INVALID",
          "Human bearer or cookie session is required.",
        ),
      };
    }
    const sessionTokenHash = await sha256Hex(sessionToken);
    const cookieRow = await c.env.DB.prepare(
      `SELECT org_id FROM human_cookie_sessions WHERE session_id = ? AND revoked_at IS NULL LIMIT 1`,
    )
      .bind(sessionTokenHash)
      .first<{ org_id: string }>();
    if (!cookieRow) {
      return {
        ok: false,
        response: errorJson(c, 401, "SESSION_INVALID", "Human cookie session is not valid."),
      };
    }
    const headerOrgId = c.req.header("x-org-id")?.trim() ?? "";
    if (headerOrgId && headerOrgId !== cookieRow.org_id) {
      return {
        ok: false,
        response: errorJson(c, 401, "SESSION_INVALID", "Cookie session organization mismatch."),
      };
    }
    const cookiePrincipal = await resolveHumanCookieSession(c.env, cookieRow.org_id, {
      cookieHeader,
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
    });
    if (cookiePrincipal.decision !== "ALLOW" || !cookiePrincipal.actorId) {
      return {
        ok: false,
        response:
          cookiePrincipal.reason === "CSRF_INVALID"
            ? errorJson(c, 403, "CSRF_INVALID", "Valid CSRF double-submit token is required.")
            : errorJson(c, 401, "SESSION_INVALID", "Human cookie session is not valid."),
      };
    }
    return { ok: true, userId: cookiePrincipal.actorId, orgId: cookieRow.org_id, sessionId: null };
  }

  if (!bearer) {
    return {
      ok: false,
      response: errorJson(c, 401, "SESSION_INVALID", "Human bearer session is required."),
    };
  }

  if (isGatewayBearerToken(bearer)) {
    const gw = await resolveGatewayPrincipal(c.env, authorization, undefined, "org.manage");
    if (gw.decision !== "ALLOW") {
      return {
        ok: false,
        response: errorJson(
          c,
          gw.reason === "NO_SCOPE" || gw.reason === "SUSPENDED_AGENT_DENY" ? 403 : 401,
          gw.reason,
          "Human bearer session with org.manage scope is required.",
        ),
      };
    }
    if (gw.actorType !== "human") {
      return {
        ok: false,
        response: errorJson(c, 403, "NO_PERMISSION", "Human account is required."),
      };
    }
    return { ok: true, userId: gw.actorId, orgId: gw.orgId, sessionId: null };
  }

  if (!/^hum_[0-9a-f]{64}$/.test(bearer)) {
    return {
      ok: false,
      response: errorJson(c, 401, "SESSION_INVALID", "Human bearer session is required."),
    };
  }

  const hash = await sha256Hex(bearer);
  const row = await c.env.DB.prepare(
    `SELECT org_id, user_id FROM human_sessions WHERE token_hash = ? LIMIT 1`,
  )
    .bind(hash)
    .first<{ org_id: string; user_id: string }>();

  if (!row) {
    return {
      ok: false,
      response: errorJson(c, 401, "SESSION_INVALID", "Human session is not valid."),
    };
  }

  const verified = await c.env.ORGANIZATION.getByName(`org:${row.org_id}`).verifyHumanSession({
    orgId: row.org_id,
    token: bearer,
    allowTotpPending: opts?.allowTotpPending === true,
  });
  if (verified.decision !== "ALLOW" || !verified.userId) {
    return {
      ok: false,
      response: errorJson(
        c,
        401,
        verified.reason === "TOTP_REQUIRED" ? "TOTP_REQUIRED" : "SESSION_INVALID",
        verified.reason === "TOTP_REQUIRED"
          ? "Two-factor TOTP verification is required for this session."
          : "Human session is not valid.",
      ),
    };
  }

  return {
    ok: true,
    userId: verified.userId,
    orgId: row.org_id,
    sessionId: verified.sessionId,
  };
}

async function requireHumanForTokens(
  c: Ctx,
  permission: string,
): Promise<{ ok: true; orgId: string; userId: string } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return {
      ok: false,
      response: errorJson(c, 404, "NOT_FOUND", "Organization was not found."),
    };
  }
  const auth = c.req.header("authorization") ?? "";
  let userId: string;
  if (!auth.trim() && c.req.header("cookie")) {
    const cookiePrincipal = await resolveHumanCookieSession(c.env, orgId, {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
    });
    if (cookiePrincipal.decision !== "ALLOW" || !cookiePrincipal.actorId) {
      return {
        ok: false,
        response:
          cookiePrincipal.reason === "CSRF_INVALID"
            ? errorJson(c, 403, "CSRF_INVALID", "Valid CSRF double-submit token is required.")
            : errorJson(c, 401, "SESSION_INVALID", "Human session is not valid."),
      };
    }
    userId = cookiePrincipal.actorId;
  } else {
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!/^hum_[0-9a-f]{64}$/.test(token)) {
      return {
        ok: false,
        response: errorJson(c, 401, "SESSION_INVALID", "Human session is required."),
      };
    }
    const verified = await c.env.ORGANIZATION.getByName(`org:${orgId}`).verifyHumanSession({
      orgId,
      token,
    });
    if (verified.decision !== "ALLOW" || !verified.userId) {
      return {
        ok: false,
        response: errorJson(c, 401, "SESSION_INVALID", "Human session is not valid."),
      };
    }
    userId = verified.userId;
  }
  const authz = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: "human",
    actorId: userId,
    action: permission,
    resourceType: "organization",
    resourceId: orgId,
  });
  if (authz.decision !== "ALLOW") {
    return {
      ok: false,
      response: errorJson(
        c,
        authz.reason === "TENANT_BOUNDARY" ? 404 : 403,
        authz.reason,
        "Permission denied.",
      ),
    };
  }
  return { ok: true, orgId, userId };
}

/** Registers W1-5 security hardening routes (TOTP 2FA, token rotation, HttpOnly cookie + CSRF). */
export function registerW1SecurityRoutes(app: ApiApp): void {
  // ── TOTP 2FA (RFC 6238) ──────────────────────────────────────────────────────────────────────
  app.post("/me/2fa/totp/setup", async (c) => {
    if (!isW1SecurityHardeningEnabled(c.env)) {
      return errorJson(c, 404, "FEATURE_DISABLED", "Security hardening feature is disabled.");
    }
    const caller = await resolveHumanBearerGlobal(c);
    if (!caller.ok) return caller.response;

    const existing = await c.env.DB.prepare(
      `SELECT status FROM human_totp_factors WHERE user_id = ?`,
    )
      .bind(caller.userId)
      .first<{ status: string }>();

    if (existing?.status === "active") {
      return errorJson(
        c,
        409,
        "TOTP_ALREADY_ENABLED",
        "TOTP two-factor authentication is already active.",
      );
    }

    const userRow = await c.env.DB.prepare(`SELECT display_name FROM human_users WHERE id = ?`)
      .bind(caller.userId)
      .first<{ display_name: string }>();

    const secretBytes = new Uint8Array(20);
    crypto.getRandomValues(secretBytes);
    const secretBase32 = base32Encode(secretBytes);
    const recoveryCodes = generateRecoveryCodes();
    const recoveryHashes = await Promise.all(
      recoveryCodes.map((code) => sha256Hex(normalizeRecoveryCode(code))),
    );
    let encryptedSecret: string;
    try {
      encryptedSecret = await protectTotpSecret(c.env, secretBase32);
    } catch (err) {
      if (err instanceof TotpEncryptionKeyMissingError) {
        return errorJson(
          c,
          503,
          "TOTP_ENCRYPTION_KEY_MISSING",
          "TOTP_ENCRYPTION_KEY (>=16 chars) is required to configure TOTP 2FA.",
        );
      }
      throw err;
    }
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO human_totp_factors (
         user_id, secret_enc, recovery_codes_hash_json, status,
         verified_at, last_used_step, created_at, updated_at
       ) VALUES (?, ?, ?, 'pending', NULL, NULL, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         secret_enc = excluded.secret_enc,
         recovery_codes_hash_json = excluded.recovery_codes_hash_json,
         status = 'pending',
         verified_at = NULL,
         last_used_step = NULL,
         updated_at = excluded.updated_at`,
    )
      .bind(caller.userId, encryptedSecret, JSON.stringify(recoveryHashes), nowIso, nowIso)
      .run();

    const accountLabel = encodeURIComponent(userRow?.display_name || caller.userId);
    const otpauthUri =
      `otpauth://totp/Kumiro:${accountLabel}` +
      `?secret=${secretBase32}&issuer=Kumiro&algorithm=SHA1&digits=6&period=30`;

    c.header("cache-control", "no-store");
    return c.json(
      {
        status: "pending",
        secret_base32: secretBase32,
        otpauth_uri: otpauthUri,
        recovery_codes: recoveryCodes,
      },
      200,
    );
  });

  app.post("/me/2fa/totp/verify", async (c) => {
    if (!isW1SecurityHardeningEnabled(c.env)) {
      return errorJson(c, 404, "FEATURE_DISABLED", "Security hardening feature is disabled.");
    }
    const caller = await resolveHumanBearerGlobal(c, { allowTotpPending: true });
    if (!caller.ok) return caller.response;

    const lock = await checkTotpUserLockout(c.env.DB, caller.userId);
    if (lock.locked) {
      c.header("retry-after", String(lock.retryAfterSeconds));
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: caller.orgId,
        actorType: "human",
        actorId: caller.userId,
        category: "auth.login",
        action: "totp.locked_reject",
        targetType: "user",
        targetId: caller.userId,
      });
      return errorJson(
        c,
        429,
        "TOTP_LOCKED",
        "Too many failed two-factor verification attempts. Try again in 15 minutes.",
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return errorJson(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorJson(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const recBody = body as Record<string, unknown>;
    const code = typeof recBody.code === "string" ? recBody.code.trim() : "";
    const recoveryCode =
      typeof recBody.recovery_code === "string" ? recBody.recovery_code.trim() : "";
    if (!code && !recoveryCode) {
      return errorJson(
        c,
        400,
        "INVALID_INPUT",
        "A 6-digit TOTP code or recovery_code is required.",
      );
    }
    if (code && !TOTP_CODE_RE.test(code)) {
      return errorJson(c, 400, "INVALID_INPUT", "A 6-digit TOTP code is required.");
    }

    const factor = await c.env.DB.prepare(
      `SELECT secret_enc, recovery_codes_hash_json, status, verified_at, last_used_step
       FROM human_totp_factors
       WHERE user_id = ?`,
    )
      .bind(caller.userId)
      .first<{
        secret_enc: string;
        recovery_codes_hash_json: string;
        status: string;
        verified_at: string | null;
        last_used_step: number | null;
      }>();

    if (!factor) {
      return errorJson(c, 404, "TOTP_NOT_CONFIGURED", "TOTP setup has not been initiated.");
    }
    if (factor.status === "disabled") {
      return errorJson(c, 409, "TOTP_DISABLED", "TOTP factor is disabled; run setup again.");
    }

    const nowIso = new Date().toISOString();
    const verifiedAt = factor.verified_at ?? nowIso;

    if (code) {
      let secretBase32: string;
      try {
        secretBase32 = await revealTotpSecret(c.env, factor.secret_enc);
      } catch (err) {
        if (err instanceof TotpEncryptionKeyMissingError) {
          return errorJson(
            c,
            503,
            "TOTP_ENCRYPTION_KEY_MISSING",
            "TOTP_ENCRYPTION_KEY is required to read TOTP factor.",
          );
        }
        throw err;
      }

      const secretBytes = base32Decode(secretBase32);
      const matchedStep = await findMatchingTotpStep(
        secretBytes,
        code,
        Math.floor(Date.now() / 1000),
        1,
      );
      if (matchedStep === null) {
        const fail = await recordTotpUserFailure(
          c.env,
          caller.orgId,
          caller.userId,
          "totp_invalid",
        );
        if (fail.locked) {
          c.header("retry-after", String(fail.retryAfterSeconds));
          return errorJson(
            c,
            429,
            "TOTP_LOCKED",
            "Too many failed two-factor verification attempts. Try again in 15 minutes.",
          );
        }
        return errorJson(c, 401, "TOTP_INVALID", "Invalid TOTP verification code.");
      }

      if (factor.last_used_step !== null && matchedStep <= factor.last_used_step) {
        await recordSensitiveAuditIfEnabled(c.env, {
          orgId: caller.orgId,
          actorType: "human",
          actorId: caller.userId,
          category: "auth.login",
          action: "totp.replay_blocked",
          targetType: "user",
          targetId: caller.userId,
        });
        return errorJson(
          c,
          409,
          "TOTP_REPLAY",
          "TOTP code has already been used for this time step.",
        );
      }

      const updated = await c.env.DB.prepare(
        `UPDATE human_totp_factors
         SET status = 'active',
             verified_at = COALESCE(verified_at, ?),
             last_used_step = ?,
             updated_at = ?
         WHERE user_id = ?
           AND status IN ('pending', 'active')
           AND (last_used_step IS NULL OR last_used_step < ?)`,
      )
        .bind(verifiedAt, matchedStep, nowIso, caller.userId, matchedStep)
        .run();

      if ((updated.meta?.changes ?? 0) !== 1) {
        await recordSensitiveAuditIfEnabled(c.env, {
          orgId: caller.orgId,
          actorType: "human",
          actorId: caller.userId,
          category: "auth.login",
          action: "totp.replay_blocked",
          targetType: "user",
          targetId: caller.userId,
        });
        return errorJson(
          c,
          409,
          "TOTP_REPLAY",
          "TOTP code has already been used for this time step.",
        );
      }
    } else {
      if (factor.status !== "active") {
        return errorJson(
          c,
          400,
          "INVALID_INPUT",
          "Initial TOTP activation requires a 6-digit authenticator code.",
        );
      }
      const normalized = normalizeRecoveryCode(recoveryCode);
      if (!normalized) {
        return errorJson(c, 400, "INVALID_INPUT", "Valid recovery_code is required.");
      }
      let hashes: string[] = [];
      try {
        const parsedHashes: unknown = JSON.parse(factor.recovery_codes_hash_json);
        if (Array.isArray(parsedHashes)) {
          hashes = parsedHashes.filter((item): item is string => typeof item === "string");
        }
      } catch {
        hashes = [];
      }
      const candidateHash = await sha256Hex(normalized);
      let matchIdx = -1;
      for (let i = 0; i < hashes.length; i += 1) {
        if (sameSecret(hashes[i]!, candidateHash) && matchIdx === -1) {
          matchIdx = i;
        }
      }
      if (matchIdx === -1) {
        const fail = await recordTotpUserFailure(
          c.env,
          caller.orgId,
          caller.userId,
          "recovery_invalid",
        );
        if (fail.locked) {
          c.header("retry-after", String(fail.retryAfterSeconds));
          return errorJson(
            c,
            429,
            "TOTP_LOCKED",
            "Too many failed two-factor verification attempts. Try again in 15 minutes.",
          );
        }
        return errorJson(c, 401, "RECOVERY_CODE_INVALID", "Invalid or already used recovery code.");
      }
      const remaining = hashes.filter((_, idx) => idx !== matchIdx);
      const updated = await c.env.DB.prepare(
        `UPDATE human_totp_factors
         SET recovery_codes_hash_json = ?, updated_at = ?
         WHERE user_id = ?
           AND status = 'active'
           AND recovery_codes_hash_json = ?`,
      )
        .bind(JSON.stringify(remaining), nowIso, caller.userId, factor.recovery_codes_hash_json)
        .run();
      if ((updated.meta?.changes ?? 0) !== 1) {
        return errorJson(c, 409, "RECOVERY_CODE_ALREADY_USED", "Recovery code was already used.");
      }
    }

    await clearTotpUserFailures(c.env.DB, caller.userId);
    if (factor.status === "pending") {
      const activeCookieRaw = extractCookieSessionToken(c.req.header("cookie"));
      const activeCookieHash = activeCookieRaw ? await sha256Hex(activeCookieRaw) : "";
      await c.env.DB.prepare(
        `UPDATE human_cookie_sessions
         SET revoked_at = ?
         WHERE user_id = ? AND revoked_at IS NULL AND session_id != ?`,
      )
        .bind(nowIso, caller.userId, activeCookieHash)
        .run();
    }
    if (caller.sessionId) {
      await c.env.ORGANIZATION.getByName(`org:${caller.orgId}`).markHumanSessionTotpVerified({
        orgId: caller.orgId,
        sessionId: caller.sessionId,
        userId: caller.userId,
      });
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: caller.orgId,
      actorType: "human",
      actorId: caller.userId,
      category: "auth.login",
      action: code ? "totp.verify" : "totp.recovery_verify",
      targetType: "user",
      targetId: caller.userId,
    });

    c.header("cache-control", "no-store");
    return c.json(
      {
        ok: true,
        enabled: true,
        status: "active",
        verified_at: verifiedAt,
      },
      200,
    );
  });

  app.get("/me/2fa/totp/status", async (c) => {
    if (!isW1SecurityHardeningEnabled(c.env)) {
      return errorJson(c, 404, "FEATURE_DISABLED", "Security hardening feature is disabled.");
    }
    const caller = await resolveHumanBearerGlobal(c, { allowTotpPending: true });
    if (!caller.ok) return caller.response;

    const factor = await c.env.DB.prepare(
      `SELECT status, verified_at FROM human_totp_factors WHERE user_id = ?`,
    )
      .bind(caller.userId)
      .first<{ status: "pending" | "active" | "disabled"; verified_at: string | null }>();

    const status = factor?.status ?? "none";
    return c.json(
      {
        enabled: status === "active",
        status,
        verified_at: factor?.verified_at ?? null,
      },
      200,
    );
  });

  app.post("/me/2fa/totp/disable", async (c) => {
    if (!isW1SecurityHardeningEnabled(c.env)) {
      return errorJson(c, 404, "FEATURE_DISABLED", "Security hardening feature is disabled.");
    }
    const caller = await resolveHumanBearerGlobal(c, { allowTotpPending: true });
    if (!caller.ok) return caller.response;

    const lock = await checkTotpUserLockout(c.env.DB, caller.userId);
    if (lock.locked) {
      c.header("retry-after", String(lock.retryAfterSeconds));
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: caller.orgId,
        actorType: "human",
        actorId: caller.userId,
        category: "auth.login",
        action: "totp.locked_reject",
        targetType: "user",
        targetId: caller.userId,
      });
      return errorJson(
        c,
        429,
        "TOTP_LOCKED",
        "Too many failed two-factor verification attempts. Try again in 15 minutes.",
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return errorJson(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorJson(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const rec = body as Record<string, unknown>;
    const totpCode = typeof rec.code === "string" ? rec.code.trim() : "";
    const recoveryCode = typeof rec.recovery_code === "string" ? rec.recovery_code.trim() : "";

    if (!totpCode && !recoveryCode) {
      return errorJson(
        c,
        400,
        "INVALID_INPUT",
        "Either a 6-digit TOTP code or a recovery_code is required.",
      );
    }
    if (totpCode && !TOTP_CODE_RE.test(totpCode)) {
      return errorJson(c, 400, "INVALID_INPUT", "code must be a 6-digit TOTP code.");
    }

    const factor = await c.env.DB.prepare(
      `SELECT secret_enc, recovery_codes_hash_json, status, last_used_step
       FROM human_totp_factors
       WHERE user_id = ?`,
    )
      .bind(caller.userId)
      .first<{
        secret_enc: string;
        recovery_codes_hash_json: string;
        status: string;
        last_used_step: number | null;
      }>();

    if (!factor || factor.status === "disabled") {
      return errorJson(c, 409, "TOTP_NOT_ACTIVE", "TOTP two-factor authentication is not active.");
    }

    const nowIso = new Date().toISOString();

    if (totpCode) {
      let secretBase32: string;
      try {
        secretBase32 = await revealTotpSecret(c.env, factor.secret_enc);
      } catch (err) {
        if (err instanceof TotpEncryptionKeyMissingError) {
          return errorJson(
            c,
            503,
            "TOTP_ENCRYPTION_KEY_MISSING",
            "TOTP_ENCRYPTION_KEY is required to read TOTP factor.",
          );
        }
        throw err;
      }

      const matchedStep = await findMatchingTotpStep(
        base32Decode(secretBase32),
        totpCode,
        Math.floor(Date.now() / 1000),
        1,
      );
      if (matchedStep === null) {
        const fail = await recordTotpUserFailure(
          c.env,
          caller.orgId,
          caller.userId,
          "totp_disable_invalid",
        );
        if (fail.locked) {
          c.header("retry-after", String(fail.retryAfterSeconds));
          return errorJson(
            c,
            429,
            "TOTP_LOCKED",
            "Too many failed two-factor verification attempts. Try again in 15 minutes.",
          );
        }
        return errorJson(c, 401, "TOTP_INVALID", "Invalid TOTP verification code.");
      }
      if (factor.last_used_step !== null && matchedStep <= factor.last_used_step) {
        await recordSensitiveAuditIfEnabled(c.env, {
          orgId: caller.orgId,
          actorType: "human",
          actorId: caller.userId,
          category: "auth.login",
          action: "totp.replay_blocked",
          targetType: "user",
          targetId: caller.userId,
        });
        return errorJson(c, 409, "TOTP_REPLAY", "TOTP code has already been used.");
      }

      const updated = await c.env.DB.prepare(
        `UPDATE human_totp_factors
         SET status = 'disabled', last_used_step = ?, updated_at = ?
         WHERE user_id = ?
           AND status IN ('active', 'pending')
           AND (last_used_step IS NULL OR last_used_step < ?)`,
      )
        .bind(matchedStep, nowIso, caller.userId, matchedStep)
        .run();

      if ((updated.meta?.changes ?? 0) !== 1) {
        return errorJson(c, 409, "TOTP_REPLAY", "TOTP code has already been used.");
      }
    } else {
      const normalized = normalizeRecoveryCode(recoveryCode);
      if (!normalized) {
        return errorJson(c, 400, "INVALID_INPUT", "Valid recovery_code is required.");
      }
      let hashes: string[] = [];
      try {
        const parsed: unknown = JSON.parse(factor.recovery_codes_hash_json);
        if (Array.isArray(parsed)) {
          hashes = parsed.filter((item): item is string => typeof item === "string");
        }
      } catch {
        hashes = [];
      }

      const candidateHash = await sha256Hex(normalized);
      let matchIdx = -1;
      for (let i = 0; i < hashes.length; i += 1) {
        if (sameSecret(hashes[i]!, candidateHash) && matchIdx === -1) {
          matchIdx = i;
        }
      }
      if (matchIdx === -1) {
        const fail = await recordTotpUserFailure(
          c.env,
          caller.orgId,
          caller.userId,
          "recovery_disable_invalid",
        );
        if (fail.locked) {
          c.header("retry-after", String(fail.retryAfterSeconds));
          return errorJson(
            c,
            429,
            "TOTP_LOCKED",
            "Too many failed two-factor verification attempts. Try again in 15 minutes.",
          );
        }
        return errorJson(c, 401, "RECOVERY_CODE_INVALID", "Invalid or already used recovery code.");
      }

      const remaining = hashes.filter((_, idx) => idx !== matchIdx);
      const updated = await c.env.DB.prepare(
        `UPDATE human_totp_factors
         SET status = 'disabled', recovery_codes_hash_json = ?, updated_at = ?
         WHERE user_id = ?
           AND status IN ('active', 'pending')
           AND recovery_codes_hash_json = ?`,
      )
        .bind(JSON.stringify(remaining), nowIso, caller.userId, factor.recovery_codes_hash_json)
        .run();

      if ((updated.meta?.changes ?? 0) !== 1) {
        return errorJson(c, 409, "RECOVERY_CODE_ALREADY_USED", "Recovery code was already used.");
      }
    }

    await clearTotpUserFailures(c.env.DB, caller.userId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: caller.orgId,
      actorType: "human",
      actorId: caller.userId,
      category: "auth.login",
      action: "totp.disable",
      targetType: "user",
      targetId: caller.userId,
    });

    c.header("cache-control", "no-store");
    return c.json({ ok: true, enabled: false, status: "disabled" }, 200);
  });

  // ── Token Rotation ───────────────────────────────────────────────────────────────────────────
  app.post("/orgs/:orgId/tokens/:tokenId/rotate", async (c) => {
    if (!isW1SecurityHardeningEnabled(c.env)) {
      return errorJson(c, 404, "FEATURE_DISABLED", "Security hardening feature is disabled.");
    }

    const actor = await requireHumanForTokens(c, "runtime.bind");
    if (!actor.ok) return actor.response;

    const tokenId = c.req.param("tokenId");
    if (!isId(tokenId, "tok")) {
      return errorJson(c, 404, "NOT_FOUND", "Token was not found.");
    }

    let expiresInDays = DEFAULT_ROTATE_EXPIRES_DAYS;
    const rawBody = await c.req.text().catch(() => "");
    if (rawBody.trim().length > 0) {
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return errorJson(c, 400, "INVALID_INPUT", "Invalid JSON body.");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return errorJson(c, 400, "INVALID_INPUT", "Expected JSON object.");
      }
      const reqDays = (body as Record<string, unknown>).expires_in_days;
      if (reqDays !== undefined && reqDays !== null) {
        if (
          typeof reqDays !== "number" ||
          !Number.isInteger(reqDays) ||
          reqDays < 1 ||
          reqDays > 365
        ) {
          return errorJson(
            c,
            400,
            "INVALID_INPUT",
            "expires_in_days must be an integer between 1 and 365.",
          );
        }
        expiresInDays = reqDays;
      }
    }

    const existing = await c.env.DB.prepare(
      `SELECT id, org_id, actor_type, actor_id, token_kind, scopes_json, client_id, name,
              expires_at, revoked_at
       FROM gateway_tokens
       WHERE org_id = ? AND id = ?`,
    )
      .bind(actor.orgId, tokenId)
      .first<{
        id: string;
        org_id: string;
        actor_type: "human" | "employee";
        actor_id: string;
        token_kind: string;
        scopes_json: string;
        client_id: string | null;
        name: string;
        expires_at: string | null;
        revoked_at: string | null;
      }>();

    if (!existing) {
      return errorJson(c, 404, "NOT_FOUND", "Token was not found.");
    }
    if (existing.token_kind !== "bot_pat") {
      return errorJson(
        c,
        409,
        "TOKEN_KIND_UNSUPPORTED",
        "Only bot_pat tokens can be rotated via this endpoint.",
      );
    }
    if (existing.revoked_at) {
      return errorJson(c, 409, "TOKEN_REVOKED", "Revoked tokens cannot be rotated.");
    }

    const now = new Date();
    const nowIso = now.toISOString();
    if (existing.expires_at && existing.expires_at <= nowIso) {
      return errorJson(c, 409, "TOKEN_EXPIRED", "Expired tokens cannot be rotated.");
    }

    const orgStub = c.env.ORGANIZATION.getByName(`org:${actor.orgId}`);
    const [creatorDescribed, orgRow] = await Promise.all([
      orgStub.describeActor({
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.userId,
      }),
      c.env.DB.prepare(`SELECT created_by_user_id FROM organizations WHERE id = ?`)
        .bind(actor.orgId)
        .first<{ created_by_user_id: string }>(),
    ]);
    if (creatorDescribed.decision !== "ALLOW") {
      return errorJson(c, 403, "NO_PERMISSION", "Operator permissions could not be verified.");
    }
    const isPrimaryOwner = orgRow?.created_by_user_id === actor.userId;
    const creatorPerms = new Set<string>(creatorDescribed.permissions);

    let allowedPerms = creatorPerms;
    if (existing.actor_type === "employee") {
      const emp = await c.env.DB.prepare(`SELECT status FROM employees WHERE org_id = ? AND id = ?`)
        .bind(actor.orgId, existing.actor_id)
        .first<{ status: string }>();
      if (!emp || emp.status !== "active") {
        return errorJson(c, 403, "SUSPENDED_AGENT_DENY", "Employee is suspended.");
      }
      const targetDescribed = await orgStub.describeActor({
        orgId: actor.orgId,
        actorType: "employee",
        actorId: existing.actor_id,
      });
      if (targetDescribed.decision !== "ALLOW") {
        return errorJson(c, 403, "NO_PERMISSION", "Employee cannot be granted rotated tokens.");
      }
      allowedPerms = new Set<string>(targetDescribed.permissions);
    }

    const effectiveAllowed = new Set<string>(
      [...allowedPerms].filter(
        (p) => creatorPerms.has(p) && (p !== "override.security" || isPrimaryOwner),
      ),
    );

    let rawScopes: string[] = [];
    try {
      const parsed: unknown = JSON.parse(existing.scopes_json);
      if (Array.isArray(parsed)) {
        rawScopes = parsed.filter((s): s is string => typeof s === "string");
      }
    } catch {
      rawScopes = [];
    }
    const scopes = [...new Set(rawScopes)].filter((s) => effectiveAllowed.has(s));
    if (scopes.length === 0) {
      return errorJson(
        c,
        403,
        "NO_PERMISSION",
        "No permitted scopes remain for rotating this token.",
      );
    }

    const generated = await generateGatewayToken("bot_pat");
    const newTokenId = createId("tok");
    const expiresAt = new Date(now.getTime() + expiresInDays * 86_400_000).toISOString();

    // Atomic batch: token_hash CASE forces NOT NULL constraint rollback if concurrently revoked/expired.
    try {
      const results = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE gateway_tokens
           SET revoked_at = ?,
               token_hash = CASE
                 WHEN revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) THEN token_hash
                 ELSE NULL
               END
           WHERE org_id = ? AND id = ?`,
        ).bind(nowIso, nowIso, actor.orgId, existing.id),
        c.env.DB.prepare(
          `INSERT INTO gateway_tokens
             (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
              scopes_json, client_id, name, expires_at, created_at, created_by_user_id)
           VALUES (?, ?, ?, ?, 'bot_pat', ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          newTokenId,
          actor.orgId,
          existing.actor_type,
          existing.actor_id,
          generated.prefix,
          generated.hash,
          JSON.stringify(scopes),
          existing.client_id,
          existing.name,
          expiresAt,
          nowIso,
          actor.userId,
        ),
      ]);
      if ((results[0]?.meta?.changes ?? 0) !== 1) {
        return errorJson(c, 409, "TOKEN_REVOKED", "Token is no longer active.");
      }
    } catch {
      return errorJson(
        c,
        409,
        "TOKEN_REVOKED",
        "Token could not be rotated because it is inactive.",
      );
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.userId,
      category: "token.rotate",
      action: "gateway_token.rotate",
      targetType: "token",
      targetId: newTokenId,
      metadata: { rotated_from_id: existing.id },
    });

    c.header("cache-control", "no-store");
    return c.json(
      {
        id: newTokenId,
        rotated_from_id: existing.id,
        org_id: actor.orgId,
        actor_type: existing.actor_type,
        actor_id: existing.actor_id,
        ...(existing.actor_type === "employee" ? { employee_id: existing.actor_id } : {}),
        name: existing.name,
        token: generated.raw,
        token_prefix: generated.prefix,
        scopes,
        expires_at: expiresAt,
        created_at: nowIso,
      },
      201,
    );
  });

  // ── HttpOnly Cookie Session + CSRF Double-Submit ──────────────────────────────────────────────
  app.post("/orgs/:orgId/human-sessions/cookie", async (c) => {
    if (!isW1SecurityHardeningEnabled(c.env)) {
      return errorJson(c, 404, "FEATURE_DISABLED", "Security hardening feature is disabled.");
    }

    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return errorJson(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const authHeader = c.req.header("authorization");
    const principal = await resolveHttpPrincipal(
      c.env,
      orgId,
      authHeader,
      c.req.header("x-employee-id"),
      "",
      { allowTotpPending: true },
    );
    if (principal.decision !== "ALLOW" || !principal.actorId || !principal.actorType) {
      const status: ErrorStatus =
        principal.reason === "TENANT_BOUNDARY"
          ? 404
          : principal.reason === "NO_SCOPE" || principal.reason === "SUSPENDED_AGENT_DENY"
            ? 403
            : 401;
      return errorJson(
        c,
        status,
        principal.reason === "SESSION_INVALID" ? "SESSION_INVALID" : principal.reason,
        "A valid human session is required.",
      );
    }
    if (principal.actorType !== "human") {
      return errorJson(c, 403, "NO_PERMISSION", "Cookie sessions are restricted to human users.");
    }

    const activeFactor = await c.env.DB.prepare(
      `SELECT secret_enc, recovery_codes_hash_json, status, last_used_step
       FROM human_totp_factors
       WHERE user_id = ? AND status = 'active'`,
    )
      .bind(principal.actorId)
      .first<{
        secret_enc: string;
        recovery_codes_hash_json: string;
        status: string;
        last_used_step: number | null;
      }>();

    if (activeFactor) {
      const lock = await checkTotpUserLockout(c.env.DB, principal.actorId);
      if (lock.locked) {
        c.header("retry-after", String(lock.retryAfterSeconds));
        await recordSensitiveAuditIfEnabled(c.env, {
          orgId,
          actorType: "human",
          actorId: principal.actorId,
          category: "auth.login",
          action: "totp.locked_reject",
          targetType: "user",
          targetId: principal.actorId,
        });
        return errorJson(
          c,
          429,
          "TOTP_LOCKED",
          "Too many failed two-factor verification attempts. Try again in 15 minutes.",
        );
      }

      let totpCode = "";
      let recoveryCode = "";
      const rawBody = await c.req.text().catch(() => "");
      if (rawBody.trim().length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          return errorJson(c, 400, "INVALID_INPUT", "Invalid JSON body.");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return errorJson(c, 400, "INVALID_INPUT", "Expected JSON object.");
        }
        const rec = parsed as Record<string, unknown>;
        totpCode =
          typeof rec.totp_code === "string"
            ? rec.totp_code.trim()
            : typeof rec.code === "string"
              ? rec.code.trim()
              : "";
        recoveryCode = typeof rec.recovery_code === "string" ? rec.recovery_code.trim() : "";
      }

      if (!totpCode && !recoveryCode) {
        const alreadyVerified = await resolveHttpPrincipal(
          c.env,
          orgId,
          authHeader,
          c.req.header("x-employee-id"),
          "",
        );
        if (alreadyVerified.decision !== "ALLOW") {
          return errorJson(
            c,
            401,
            "TOTP_REQUIRED",
            "Active two-factor authentication requires totp_code or recovery_code.",
          );
        }
      } else {
        const factorNowIso = new Date().toISOString();
        if (totpCode) {
          if (!TOTP_CODE_RE.test(totpCode)) {
            const fail = await recordTotpUserFailure(
              c.env,
              orgId,
              principal.actorId,
              "cookie_totp_format",
            );
            if (fail.locked) {
              c.header("retry-after", String(fail.retryAfterSeconds));
              return errorJson(
                c,
                429,
                "TOTP_LOCKED",
                "Too many failed two-factor verification attempts. Try again in 15 minutes.",
              );
            }
            return errorJson(c, 401, "TOTP_INVALID", "Invalid TOTP verification code.");
          }
          let secretBase32: string;
          try {
            secretBase32 = await revealTotpSecret(c.env, activeFactor.secret_enc);
          } catch (err) {
            if (err instanceof TotpEncryptionKeyMissingError) {
              return errorJson(
                c,
                503,
                "TOTP_ENCRYPTION_KEY_MISSING",
                "TOTP_ENCRYPTION_KEY is required to read TOTP factor.",
              );
            }
            throw err;
          }
          const matchedStep = await findMatchingTotpStep(
            base32Decode(secretBase32),
            totpCode,
            Math.floor(Date.now() / 1000),
            1,
          );
          if (matchedStep === null) {
            const fail = await recordTotpUserFailure(
              c.env,
              orgId,
              principal.actorId,
              "cookie_totp_invalid",
            );
            if (fail.locked) {
              c.header("retry-after", String(fail.retryAfterSeconds));
              return errorJson(
                c,
                429,
                "TOTP_LOCKED",
                "Too many failed two-factor verification attempts. Try again in 15 minutes.",
              );
            }
            return errorJson(c, 401, "TOTP_INVALID", "Invalid or replayed TOTP verification code.");
          }
          if (activeFactor.last_used_step !== null && matchedStep <= activeFactor.last_used_step) {
            await recordSensitiveAuditIfEnabled(c.env, {
              orgId,
              actorType: "human",
              actorId: principal.actorId,
              category: "auth.login",
              action: "totp.replay_blocked",
              targetType: "user",
              targetId: principal.actorId,
            });
            return errorJson(c, 401, "TOTP_INVALID", "Invalid or replayed TOTP verification code.");
          }
          const stepUpdate = await c.env.DB.prepare(
            `UPDATE human_totp_factors
           SET last_used_step = ?, updated_at = ?
           WHERE user_id = ?
             AND status = 'active'
             AND (last_used_step IS NULL OR last_used_step < ?)`,
          )
            .bind(matchedStep, factorNowIso, principal.actorId, matchedStep)
            .run();
          if ((stepUpdate.meta?.changes ?? 0) !== 1) {
            return errorJson(c, 401, "TOTP_INVALID", "TOTP code has already been used.");
          }
        } else {
          const normalized = normalizeRecoveryCode(recoveryCode);
          if (!normalized) {
            return errorJson(c, 401, "TOTP_INVALID", "Invalid recovery code.");
          }
          let hashes: string[] = [];
          try {
            const parsedHashes: unknown = JSON.parse(activeFactor.recovery_codes_hash_json);
            if (Array.isArray(parsedHashes)) {
              hashes = parsedHashes.filter((item): item is string => typeof item === "string");
            }
          } catch {
            hashes = [];
          }
          const candidateHash = await sha256Hex(normalized);
          let matchIdx = -1;
          for (let i = 0; i < hashes.length; i += 1) {
            if (sameSecret(hashes[i]!, candidateHash) && matchIdx === -1) {
              matchIdx = i;
            }
          }
          if (matchIdx === -1) {
            const fail = await recordTotpUserFailure(
              c.env,
              orgId,
              principal.actorId,
              "cookie_recovery_invalid",
            );
            if (fail.locked) {
              c.header("retry-after", String(fail.retryAfterSeconds));
              return errorJson(
                c,
                429,
                "TOTP_LOCKED",
                "Too many failed two-factor verification attempts. Try again in 15 minutes.",
              );
            }
            return errorJson(c, 401, "TOTP_INVALID", "Invalid or already used recovery code.");
          }
          const remaining = hashes.filter((_, idx) => idx !== matchIdx);
          const recoveryUpdate = await c.env.DB.prepare(
            `UPDATE human_totp_factors
           SET recovery_codes_hash_json = ?, updated_at = ?
           WHERE user_id = ?
             AND status = 'active'
             AND recovery_codes_hash_json = ?`,
          )
            .bind(
              JSON.stringify(remaining),
              factorNowIso,
              principal.actorId,
              activeFactor.recovery_codes_hash_json,
            )
            .run();
          if ((recoveryUpdate.meta?.changes ?? 0) !== 1) {
            return errorJson(c, 401, "TOTP_INVALID", "Recovery code was already used.");
          }
        }

        await clearTotpUserFailures(c.env.DB, principal.actorId);
        const rawBearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        if (/^hum_[0-9a-f]{64}$/.test(rawBearer)) {
          const orgStub = c.env.ORGANIZATION.getByName(`org:${orgId}`);
          const verifiedBearer = await orgStub.verifyHumanSession({
            orgId,
            token: rawBearer,
            allowTotpPending: true,
          });
          if (verifiedBearer.decision === "ALLOW" && verifiedBearer.sessionId) {
            await orgStub.markHumanSessionTotpVerified({
              orgId,
              sessionId: verifiedBearer.sessionId,
              userId: principal.actorId,
            });
          }
        }
      }
    }

    const prevSessionToken = extractCookieSessionToken(c.req.header("cookie"));
    let rotatedFromId: string | null = null;
    if (prevSessionToken) {
      const prevSessionHash = await sha256Hex(prevSessionToken);
      const prevRow = await c.env.DB.prepare(
        `SELECT session_id FROM human_cookie_sessions
         WHERE session_id = ? AND org_id = ? AND user_id = ? AND revoked_at IS NULL`,
      )
        .bind(prevSessionHash, orgId, principal.actorId)
        .first<{ session_id: string }>();
      if (prevRow) {
        rotatedFromId = prevRow.session_id;
      }
    }

    const sessionToken = `${COOKIE_SESSION_PREFIX}${randomHex(24)}`;
    const sessionTokenHash = await sha256Hex(sessionToken);
    const csrfToken = `${CSRF_PREFIX}${randomHex(24)}`;
    const csrfTokenHash = await sha256Hex(csrfToken);
    const nowIso = new Date().toISOString();

    const stmts: D1PreparedStatement[] = [];
    if (rotatedFromId) {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE human_cookie_sessions
           SET revoked_at = ?
           WHERE session_id = ? AND org_id = ? AND revoked_at IS NULL`,
        ).bind(nowIso, rotatedFromId, orgId),
      );
    }
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO human_cookie_sessions (
           session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at
         ) VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      ).bind(sessionTokenHash, orgId, principal.actorId, csrfTokenHash, rotatedFromId, nowIso),
    );
    await c.env.DB.batch(stmts);

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId,
      actorType: "human",
      actorId: principal.actorId,
      category: "auth.login",
      action: "human_session.cookie_issue",
      targetType: "session",
      targetId: sessionTokenHash.slice(0, 12),
      metadata: { rotated: Boolean(rotatedFromId) },
    });

    c.header("cache-control", "no-store");
    c.header(
      "set-cookie",
      `${COOKIE_SESSION_NAME}=${sessionToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${COOKIE_SESSION_MAX_AGE_SEC}`,
      { append: true },
    );
    c.header(
      "set-cookie",
      `${CSRF_COOKIE_NAME}=${csrfToken}; Secure; SameSite=Lax; Path=/; Max-Age=${COOKIE_SESSION_MAX_AGE_SEC}`,
      { append: true },
    );
    return c.json({ ok: true, csrf_token: csrfToken }, 200);
  });

  app.get("/orgs/:orgId/human-sessions/cookie", async (c) => {
    if (!isW1SecurityHardeningEnabled(c.env)) {
      return errorJson(c, 404, "FEATURE_DISABLED", "Security hardening feature is disabled.");
    }
    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return errorJson(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    const principal = await resolveHttpPrincipal(
      c.env,
      orgId,
      c.req.header("authorization"),
      c.req.header("x-employee-id"),
      "",
      {
        cookieHeader: c.req.header("cookie"),
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token"),
      },
    );
    if (principal.decision !== "ALLOW" || principal.actorType !== "human" || !principal.actorId) {
      return errorJson(c, 401, principal.reason, "Valid human cookie or bearer session required.");
    }
    c.header("cache-control", "no-store");
    return c.json({ ok: true, org_id: orgId, user_id: principal.actorId }, 200);
  });

  app.post("/orgs/:orgId/human-sessions/cookie/logout", async (c) => {
    if (!isW1SecurityHardeningEnabled(c.env)) {
      return errorJson(c, 404, "FEATURE_DISABLED", "Security hardening feature is disabled.");
    }

    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return errorJson(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const appendClearCookies = () => {
      c.header("cache-control", "no-store");
      c.header(
        "set-cookie",
        `${COOKIE_SESSION_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
        { append: true },
      );
      c.header("set-cookie", `${CSRF_COOKIE_NAME}=; Secure; SameSite=Lax; Path=/; Max-Age=0`, {
        append: true,
      });
    };

    const cookieHeader = c.req.header("cookie");
    const headerCsrf = c.req.header("x-csrf-token");
    const sessionToken = extractCookieSessionToken(cookieHeader);
    const csrfCookie = extractCsrfCookieToken(cookieHeader);
    const hasCookieCredentials = Boolean(sessionToken || csrfCookie);
    const nowIso = new Date().toISOString();

    if (c.req.header("authorization")) {
      const principal = await resolveHttpPrincipal(
        c.env,
        orgId,
        c.req.header("authorization"),
        c.req.header("x-employee-id"),
        "",
      );
      if (principal.decision === "ALLOW" && principal.actorType === "human" && principal.actorId) {
        await c.env.DB.prepare(
          `UPDATE human_cookie_sessions
           SET revoked_at = ?
           WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
        )
          .bind(nowIso, orgId, principal.actorId)
          .run();
        appendClearCookies();
        return c.json({ ok: true, revoked: true }, 200);
      }
    }

    const sessionTokenHash = sessionToken ? await sha256Hex(sessionToken) : null;

    if (hasCookieCredentials || headerCsrf !== undefined) {
      if (!verifyDoubleSubmitCsrf(cookieHeader, headerCsrf)) {
        appendClearCookies();
        return errorJson(c, 403, "CSRF_INVALID", "Valid CSRF double-submit token is required.");
      }
      if (sessionTokenHash) {
        const cookieRow = await c.env.DB.prepare(
          `SELECT csrf_token_hash FROM human_cookie_sessions WHERE org_id = ? AND session_id = ? AND revoked_at IS NULL`,
        )
          .bind(orgId, sessionTokenHash)
          .first<{ csrf_token_hash: string }>();
        if (cookieRow) {
          const headerHash = await sha256Hex((headerCsrf ?? "").trim());
          if (!sameSecret(headerHash, cookieRow.csrf_token_hash)) {
            appendClearCookies();
            return errorJson(c, 403, "CSRF_INVALID", "CSRF token does not match session.");
          }
        }
      }
    }

    if (sessionTokenHash) {
      await c.env.DB.prepare(
        `UPDATE human_cookie_sessions
         SET revoked_at = ?
         WHERE org_id = ? AND session_id = ? AND revoked_at IS NULL`,
      )
        .bind(nowIso, orgId, sessionTokenHash)
        .run();
    }

    appendClearCookies();
    return c.json({ ok: true, revoked: true }, 200);
  });
}
