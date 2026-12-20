// Wave 6: Hardened Zero-Trust Email OTP authentication.
// Security guarantees:
//   - CSPRNG 6-digit OTP via rejection sampling (never Math.random()).
//   - Server-only HMAC-SHA256 secret (EMAIL_OTP_HMAC_SECRET >= 32 chars; zero hardcoded fallbacks).
//   - Constant-time HMAC verification via WebCrypto crypto.subtle.verify.
//   - Atomic single-use consume (WHERE consumed_at IS NULL AND expires_at > ? AND attempts < max_attempts).
//   - Anti-account-takeover: never auto-merges into an existing Access/OAuth email without explicit link.
import type { Context, Hono } from "hono";
import { createId, isId, sha256Hex } from "@ai-company/domain";
import { flagOn } from "./billing-plans";
import { SYSTEM_EMAIL_LOCALES, renderOtpEmail, type SystemEmailLocale } from "./email-templates";
import { resolveEmailTransport, type EmailBindings, type EmailTransport } from "./email-transport";
import { randomHex } from "./gateway-auth";
import {
  COOKIE_SESSION_MAX_AGE_MS,
  COOKIE_SESSION_NAME,
  COOKIE_SESSION_PENDING_PREFIX,
  CSRF_COOKIE_NAME,
  buildSignedInHintCookie,
  isDeployedEnv,
} from "./http-principal";
import { acceptInviteForVerifiedUser } from "./members-route";
import { bumped, digest, limitedBody } from "./platform-control";

type OtpBindings = Env &
  EmailBindings & {
    EMAIL_OTP_HMAC_SECRET?: string;
    EMAIL_OTP_WEBHOOK_URL?: string;
    EMAIL_OTP_WEBHOOK_TOKEN?: string;
  };

type Vars = { Bindings: OtpBindings; Variables: { requestId: string } };
type App = Hono<Vars>;
type Ctx = Context<Vars>;

const OTP_TTL_SECONDS = 600;
const OTP_MAX_ATTEMPTS = 5;
const OTP_SESSION_TTL_SECONDS = 8 * 3600;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const OTP_CODE_RE = /^[0-9]{6}$/;
const MAX_OTP_BODY_BYTES = 16_384;

function isNoSuchTableError(err: unknown, tableName: string): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes("no such table") && msg.includes(tableName.toLowerCase());
}

type TestDeliveryHook = (payload: {
  challengeId: string;
  email: string;
  code: string;
  expiresAt: string;
  purpose: string;
}) => void;

let testDeliveryHook: TestDeliveryHook | null = null;

/** Test-only hook to inspect delivered OTP codes in Miniflare without exposing codes in HTTP responses. */
export function setTestOtpDeliveryHook(hook: TestDeliveryHook | null): void {
  testDeliveryHook = hook;
}

export function generateSecureOtpCode(): string {
  // Rejection sampling to eliminate modulo bias across [0, 1_000_000).
  const limit = 4_294_000_000; // largest multiple of 1_000_000 <= 2^32
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    const val = buf[0] ?? 0;
    if (val < limit) {
      return String(val % 1_000_000).padStart(6, "0");
    }
  }
}

async function importOtpHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function signOtpChallenge(
  secret: string,
  challengeId: string,
  email: string,
  code: string,
): Promise<string> {
  const key = await importOtpHmacKey(secret);
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${challengeId}:${email}:${code}`),
  );
  return bytesToHex(new Uint8Array(sig));
}

async function verifyOtpChallengeConstantTime(
  secret: string,
  challengeId: string,
  email: string,
  code: string,
  storedHex: string,
): Promise<boolean> {
  const storedBytes = hexToBytes(storedHex);
  if (!storedBytes) return false;
  const key = await importOtpHmacKey(secret);
  return crypto.subtle.verify(
    "HMAC",
    key,
    storedBytes,
    new TextEncoder().encode(`${challengeId}:${email}:${code}`),
  );
}

function getValidatedSecret(env: OtpBindings): string | null {
  const secret = env.EMAIL_OTP_HMAC_SECRET?.trim() ?? "";
  // Never fall back to a hardcoded secret.
  if (secret.length < 32) return null;
  return secret;
}

function clientIp(c: Ctx): string {
  const deployed = isDeployedEnv(c.env.ENV);
  const raw = deployed
    ? c.req.header("cf-connecting-ip") || "unknown"
    : c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "unknown";
  return raw.split(",", 1)[0]?.trim() || "unknown";
}

function otpError(
  c: Ctx,
  code: string,
  message: string,
  status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503,
) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

async function readBoundedRawBody(
  c: Ctx,
): Promise<{ ok: true; raw: string } | { ok: false; response: Response }> {
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, MAX_OTP_BODY_BYTES);
  } catch {
    return { ok: false, response: otpError(c, "INVALID_INPUT", "Invalid request body.", 400) };
  }
  if (raw === null) {
    return {
      ok: false,
      response: otpError(c, "PAYLOAD_TOO_LARGE", "Request body exceeds 16 KiB limit.", 413),
    };
  }
  return { ok: true, raw };
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const body: unknown = JSON.parse(raw);
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

type OtpDeliveryChannel =
  | { ok: true; kind: "test_hook" }
  | { ok: true; kind: "transport"; transport: EmailTransport }
  | { ok: true; kind: "legacy_webhook"; webhookUrl: string }
  | { ok: false; response: Response };

async function resolveOtpDeliveryChannel(
  c: Ctx,
  options?: { skipDns?: boolean },
): Promise<OtpDeliveryChannel> {
  const deployed = isDeployedEnv(c.env.ENV);
  const hasTestHook = Boolean(testDeliveryHook && !deployed);
  const webhookUrl = c.env.EMAIL_OTP_WEBHOOK_URL?.trim() ?? "";

  if (webhookUrl) {
    let parsedWebhook: URL;
    try {
      parsedWebhook = new URL(webhookUrl);
    } catch {
      return {
        ok: false,
        response: otpError(
          c,
          "OTP_DELIVERY_NOT_CONFIGURED",
          "Email OTP delivery URL is invalid.",
          503,
        ),
      };
    }
    const allowedProtocol = deployed
      ? parsedWebhook.protocol === "https:"
      : parsedWebhook.protocol === "https:" || parsedWebhook.protocol === "http:";
    if (!allowedProtocol) {
      return {
        ok: false,
        response: otpError(
          c,
          "OTP_DELIVERY_NOT_CONFIGURED",
          "Email OTP delivery URL must use HTTPS.",
          503,
        ),
      };
    }
  }

  if (hasTestHook && !webhookUrl) {
    return { ok: true, kind: "test_hook" };
  }

  const resolved = await resolveEmailTransport(c.env, { skipDns: options?.skipDns });
  if (resolved.ok) {
    return { ok: true, kind: "transport", transport: resolved.transport };
  }

  if (webhookUrl) {
    return { ok: true, kind: "legacy_webhook", webhookUrl };
  }

  return {
    ok: false,
    response: otpError(
      c,
      deployed ? "EMAIL_PROVIDER_UNCONFIGURED" : "OTP_DELIVERY_NOT_CONFIGURED",
      "Email OTP delivery is not configured.",
      503,
    ),
  };
}

export function registerEmailOtpRoutes(app: App): void {
  app.post("/auth/email-otp/request", async (c) => {
    if (!flagOn(c.env.EMAIL_OTP_ENABLED)) {
      return otpError(c, "EMAIL_OTP_DISABLED", "Email OTP login is disabled.", 404);
    }
    const rawBody = await readBoundedRawBody(c);
    if (!rawBody.ok) return rawBody.response;
    const secret = getValidatedSecret(c.env);
    if (!secret) {
      return otpError(c, "OTP_NOT_CONFIGURED", "Email OTP secret is not configured.", 503);
    }
    const delivery = await resolveOtpDeliveryChannel(c);
    if (!delivery.ok) return delivery.response;
    const ipDig = await digest(`otp:ip:${clientIp(c)}`);
    if (await bumped(c.env.DB, `otp:req:ip:${ipDig}`, 10)) {
      c.header("retry-after", "60");
      return otpError(c, "RATE_LIMITED", "Too many OTP requests. Try again shortly.", 429);
    }
    const body = parseJsonObject(rawBody.raw);
    const rawEmail = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!rawEmail || rawEmail.length > 254 || !EMAIL_RE.test(rawEmail)) {
      return otpError(c, "INVALID_INPUT", "A valid email address is required.", 400);
    }
    const purpose = body?.purpose === "invite_accept" ? "invite_accept" : "login";
    const rawLocale = typeof body?.locale === "string" ? body.locale.trim().toLowerCase() : "en";
    const locale: SystemEmailLocale = (SYSTEM_EMAIL_LOCALES as readonly string[]).includes(
      rawLocale,
    )
      ? (rawLocale as SystemEmailLocale)
      : "en";

    const emailDig = await digest(`otp:email:${rawEmail}`);
    if (await bumped(c.env.DB, `otp:req:email:${emailDig}`, 5)) {
      c.header("retry-after", "60");
      return otpError(c, "RATE_LIMITED", "Too many OTP requests. Try again shortly.", 429);
    }

    const challengeId = `otp_${crypto.randomUUID().replaceAll("-", "")}`;
    const code = generateSecureOtpCode();
    const codeHmac = await signOtpChallenge(secret, challengeId, rawEmail, code);
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + OTP_TTL_SECONDS * 1000).toISOString();

    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE email_otp_challenges SET consumed_at = ?
         WHERE email = ? AND consumed_at IS NULL`,
      ).bind(createdAt, rawEmail),
      c.env.DB.prepare(
        `INSERT INTO email_otp_challenges
           (id, email, code_hmac, purpose, attempts, max_attempts, ip_digest, created_at, expires_at)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      ).bind(
        challengeId,
        rawEmail,
        codeHmac,
        purpose,
        OTP_MAX_ATTEMPTS,
        ipDig,
        createdAt,
        expiresAt,
      ),
    ]);

    const failOtpDelivery = async (failureDetail: string): Promise<Response> => {
      await c.env.DB.prepare(`UPDATE email_otp_challenges SET consumed_at = ? WHERE id = ?`)
        .bind(new Date().toISOString(), challengeId)
        .run()
        .catch((cleanupErr) => {
          console.error(
            JSON.stringify({
              level: "error",
              scope: "email_otp_delivery_cleanup",
              challenge_id: challengeId,
              detail: cleanupErr instanceof Error ? cleanupErr.message.slice(0, 120) : "unknown",
            }),
          );
        });
      console.error(
        JSON.stringify({
          level: "error",
          scope: "email_otp_delivery_failed",
          challenge_id: challengeId,
          detail: failureDetail,
        }),
      );
      return otpError(
        c,
        "OTP_DELIVERY_FAILED",
        "Failed to deliver verification code. Please try again.",
        503,
      );
    };

    if (delivery.kind === "test_hook" && testDeliveryHook) {
      testDeliveryHook({ challengeId, email: rawEmail, code, expiresAt, purpose });
    } else if (delivery.kind === "transport") {
      const rendered = renderOtpEmail({ code, expiresAt, purpose, locale });
      const outcome = await delivery.transport.send({
        to: rawEmail,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        idempotencyKey: `otp:${challengeId}`,
      });
      if (!outcome.ok) {
        return failOtpDelivery(`${delivery.transport.provider}:${outcome.code}`);
      }
    } else if (delivery.kind === "legacy_webhook") {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (c.env.EMAIL_OTP_WEBHOOK_TOKEN) {
        headers.authorization = `Bearer ${c.env.EMAIL_OTP_WEBHOOK_TOKEN}`;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      let delivered = false;
      let failureDetail = "unknown";
      try {
        const res = await fetch(delivery.webhookUrl, {
          method: "POST",
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            email: rawEmail,
            code,
            expires_at: expiresAt,
            purpose,
          }),
        });
        delivered = res.ok;
        if (!res.ok) failureDetail = `HTTP_${res.status}`;
        await res.body?.cancel().catch(() => {});
      } catch (err) {
        failureDetail = err instanceof Error ? err.message.slice(0, 120) : "network_error";
      } finally {
        clearTimeout(timer);
      }
      if (!delivered) {
        return failOtpDelivery(failureDetail);
      }
    } else {
      return otpError(
        c,
        isDeployedEnv(c.env.ENV) ? "EMAIL_PROVIDER_UNCONFIGURED" : "OTP_DELIVERY_NOT_CONFIGURED",
        "Email OTP delivery is not configured.",
        503,
      );
    }

    c.header("cache-control", "no-store");
    return c.json(
      {
        challenge_id: challengeId,
        expires_at: expiresAt,
        delivery: "dispatched",
      },
      201,
    );
  });

  app.post("/auth/email-otp/verify", async (c) => {
    if (!flagOn(c.env.EMAIL_OTP_ENABLED)) {
      return otpError(c, "EMAIL_OTP_DISABLED", "Email OTP login is disabled.", 404);
    }
    const rawBody = await readBoundedRawBody(c);
    if (!rawBody.ok) return rawBody.response;
    const secret = getValidatedSecret(c.env);
    if (!secret) {
      return otpError(c, "OTP_NOT_CONFIGURED", "Email OTP secret is not configured.", 503);
    }
    const deployed = isDeployedEnv(c.env.ENV);
    const delivery = await resolveOtpDeliveryChannel(c, { skipDns: true });
    if (!delivery.ok) return delivery.response;
    const ipDig = await digest(`otp:ip:${clientIp(c)}`);
    if (await bumped(c.env.DB, `otp:verify:ip:${ipDig}`, 30)) {
      c.header("retry-after", "60");
      return otpError(
        c,
        "OTP_RATE_LIMITED",
        "Too many verification attempts. Try again later.",
        429,
      );
    }
    const body = parseJsonObject(rawBody.raw);
    const challengeId = typeof body?.challenge_id === "string" ? body.challenge_id.trim() : "";
    const rawEmail = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const code = typeof body?.code === "string" ? body.code.trim() : "";
    let requestedWorkspaceId =
      typeof body?.workspace_id === "string" && body.workspace_id.trim()
        ? body.workspace_id.trim()
        : null;
    if (
      body?.invite_token !== undefined &&
      body?.invite_token !== null &&
      typeof body.invite_token !== "string"
    ) {
      return otpError(c, "INVALID_INPUT", "Invalid invite_token.", 400);
    }
    const inviteToken =
      typeof body?.invite_token === "string" && body.invite_token.trim()
        ? body.invite_token.trim()
        : null;

    if (
      !/^otp_[0-9a-f]{32}$/.test(challengeId) ||
      !EMAIL_RE.test(rawEmail) ||
      !OTP_CODE_RE.test(code)
    ) {
      return otpError(c, "INVALID_INPUT", "Invalid challenge_id, email, or 6-digit code.", 400);
    }
    if (requestedWorkspaceId && !isId(requestedWorkspaceId, "org")) {
      return otpError(c, "INVALID_INPUT", "Invalid workspace_id.", 400);
    }
    if (inviteToken && inviteToken.length > 256) {
      return otpError(c, "INVALID_INPUT", "Invalid invite_token.", 400);
    }

    const source =
      typeof body?.source === "string" && body.source.trim()
        ? body.source.trim().slice(0, 64)
        : "email_otp";
    if (source === "signup" && body?.terms_accepted !== true) {
      return otpError(c, "TERMS_REQUIRED", "Terms of Service must be accepted.", 400);
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const hourAgoIso = new Date(now.getTime() - 3_600_000).toISOString();
    const dayAgoIso = new Date(now.getTime() - 86_400_000).toISOString();
    const emailDig = await digest(`otp:email:${rawEmail}`);

    // H3: Rolling per-email failure limits (10/hour and 20/day, never reset per-minute).
    const [emailHourCount, emailDayCount] = await Promise.all([
      c.env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM email_otp_failures WHERE email_hash = ? AND created_at > ?`,
      )
        .bind(emailDig, hourAgoIso)
        .first<{ cnt: number }>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM email_otp_failures WHERE email_hash = ? AND created_at > ?`,
      )
        .bind(emailDig, dayAgoIso)
        .first<{ cnt: number }>(),
    ]);
    if ((emailHourCount?.cnt ?? 0) >= 10 || (emailDayCount?.cnt ?? 0) >= 20) {
      c.header("retry-after", "3600");
      return otpError(
        c,
        "OTP_RATE_LIMITED",
        "Too many verification attempts. Try again later.",
        429,
      );
    }

    // H3: Atomic attempt increment BEFORE code comparison (guarantees <= 5 comparisons under concurrency).
    const claimed = await c.env.DB.prepare(
      `UPDATE email_otp_challenges
       SET attempts = attempts + 1
       WHERE id = ? AND email = ? AND consumed_at IS NULL AND expires_at > ? AND attempts < max_attempts
       RETURNING id, email, code_hmac, attempts, max_attempts, expires_at`,
    )
      .bind(challengeId, rawEmail, nowIso)
      .first<{
        id: string;
        email: string;
        code_hmac: string;
        attempts: number;
        max_attempts: number;
        expires_at: string;
      }>();

    if (!claimed) {
      const existing = await c.env.DB.prepare(
        `SELECT attempts, max_attempts, consumed_at, expires_at
         FROM email_otp_challenges
         WHERE id = ? AND email = ?`,
      )
        .bind(challengeId, rawEmail)
        .first<{
          attempts: number;
          max_attempts: number;
          consumed_at: string | null;
          expires_at: string;
        }>();
      if (
        existing &&
        existing.consumed_at === null &&
        existing.expires_at > nowIso &&
        existing.attempts >= existing.max_attempts
      ) {
        return otpError(c, "OTP_LOCKED", "Too many failed attempts for this code.", 429);
      }
      return otpError(c, "OTP_INVALID", "Verification code is invalid or expired.", 401);
    }

    const valid = await verifyOtpChallengeConstantTime(
      secret,
      claimed.id,
      claimed.email,
      code,
      claimed.code_hmac,
    );
    if (!valid) {
      await c.env.DB.prepare(
        `INSERT INTO email_otp_failures (id, email_hash, ip_hash, created_at) VALUES (?, ?, ?, ?)`,
      )
        .bind(`otpf_${crypto.randomUUID().replaceAll("-", "")}`, emailDig, ipDig, nowIso)
        .run();
      if (claimed.attempts >= claimed.max_attempts) {
        return otpError(c, "OTP_LOCKED", "Too many failed attempts for this code.", 429);
      }
      return otpError(c, "OTP_INVALID", "Verification code is invalid or expired.", 401);
    }

    // Atomic single-use consume: prevents parallel replay race conditions.
    const consumed = await c.env.DB.prepare(
      `UPDATE email_otp_challenges
       SET consumed_at = ?
       WHERE id = ? AND email = ? AND consumed_at IS NULL AND expires_at > ? AND attempts <= max_attempts`,
    )
      .bind(nowIso, claimed.id, claimed.email, nowIso)
      .run();
    if ((consumed.meta?.changes ?? 0) !== 1) {
      return otpError(c, "OTP_ALREADY_CONSUMED", "Verification code has already been used.", 401);
    }

    // Anti-account-takeover identity resolution.
    let userId: string;
    const verifiedIdentity = await c.env.DB.prepare(
      `SELECT user_id FROM email_verified_identities WHERE email = ?`,
    )
      .bind(rawEmail)
      .first<{ user_id: string }>();

    if (verifiedIdentity) {
      userId = verifiedIdentity.user_id;
      await c.env.DB.prepare(
        `UPDATE email_verified_identities SET last_login_at = ? WHERE email = ?`,
      )
        .bind(nowIso, rawEmail)
        .run();
    } else {
      // Never auto-merge into an existing Access or OAuth identity by email alone.
      const [accessConflict, oauthConflict] = await Promise.all([
        c.env.DB.prepare(`SELECT id FROM human_identities WHERE lower(email) = lower(?) LIMIT 1`)
          .bind(rawEmail)
          .first<{ id: string }>(),
        c.env.DB.prepare(`SELECT id FROM oauth_identities WHERE lower(email) = lower(?) LIMIT 1`)
          .bind(rawEmail)
          .first<{ id: string }>(),
      ]);
      if (accessConflict || oauthConflict) {
        return otpError(
          c,
          "ACCOUNT_LINK_REQUIRED",
          "An existing OAuth or Access account uses this email. Sign in with that provider first.",
          409,
        );
      }
      userId = createId("usr");
      const displayName = rawEmail.split("@")[0]?.slice(0, 64) || "Kumiro user";
      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO human_users (id, display_name, created_at) VALUES (?, ?, ?)`,
        ).bind(userId, displayName, nowIso),
        c.env.DB.prepare(
          `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at)
           VALUES (?, ?, ?, ?)`,
        ).bind(rawEmail, userId, nowIso, nowIso),
      ]);
    }

    if (inviteToken) {
      const accepted = await acceptInviteForVerifiedUser(c.env, {
        rawToken: inviteToken,
        userId,
        verifiedEmail: rawEmail,
        requestId: c.get("requestId"),
      });
      if (!accepted.ok) {
        c.header("cache-control", "no-store");
        return c.json(accepted.body, accepted.status);
      }
      requestedWorkspaceId = accepted.orgId;
    }

    const workspacesRes = await c.env.DB.prepare(
      `SELECT DISTINCT o.id, o.name, o.status,
              CASE WHEN o.created_by_user_id = ? THEN 'owner' ELSE COALESCE(m.role, 'viewer') END AS role
       FROM organizations o
       LEFT JOIN organization_human_memberships m
         ON m.org_id = o.id AND m.user_id = ? AND m.status = 'active'
       WHERE o.status = 'active'
         AND (o.created_by_user_id = ? OR m.user_id IS NOT NULL)
       ORDER BY o.created_at ASC, o.id ASC
       LIMIT 20`,
    )
      .bind(userId, userId, userId)
      .all<{ id: string; name: string; status: string; role: string }>();
    const workspaces = workspacesRes.results ?? [];

    const targetOrgId =
      requestedWorkspaceId ?? (workspaces.length === 1 ? (workspaces[0]?.id ?? null) : null);

    if (targetOrgId && !workspaces.some((w) => w.id === targetOrgId)) {
      return otpError(c, "WORKSPACE_FORBIDDEN", "User is not a member of this workspace.", 403);
    }

    if (body?.terms_accepted === true) {
      const termsVersion =
        typeof body.terms_version === "string" && body.terms_version.trim()
          ? body.terms_version.trim().slice(0, 64)
          : "2026-12-17";
      const privacyVersion =
        typeof body.privacy_version === "string" && body.privacy_version.trim()
          ? body.privacy_version.trim().slice(0, 64)
          : "2026-12-17";
      const ipRaw = (c.req.header("cf-connecting-ip") ?? "").trim();
      const ipHash = ipRaw ? await sha256Hex(ipRaw) : null;
      const consentId = `ulc_${crypto.randomUUID().replaceAll("-", "")}`;
      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO user_legal_consents
             (id, user_id, org_id, terms_version, privacy_version, source, ip_hash, accepted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          consentId,
          userId,
          targetOrgId ?? null,
          termsVersion,
          privacyVersion,
          source,
          ipHash,
          nowIso,
        ),
        c.env.DB.prepare(
          `UPDATE human_users SET terms_version = ?, privacy_version = ?, consented_at = ? WHERE id = ?`,
        ).bind(termsVersion, privacyVersion, nowIso, userId),
      ]);
    }

    let totpRequired: boolean;
    try {
      const factor = await c.env.DB.prepare(
        `SELECT 1 AS active FROM human_totp_factors WHERE user_id = ? AND status = 'active' LIMIT 1`,
      )
        .bind(userId)
        .first<{ active: number }>();
      totpRequired = Boolean(factor?.active);
    } catch (err) {
      if (!deployed && isNoSuchTableError(err, "human_totp_factors")) {
        totpRequired = false;
      } else {
        return otpError(c, "TOTP_CHECK_FAILED", "Unable to verify two-factor status.", 503);
      }
    }

    const isBff = c.req.header("x-kumiro-bff") === "1";
    let sessionPayload: {
      workspace_id: string;
      session_id: string;
      token: string;
      expires_at: string | null;
      token_type?: "Bearer";
      auth_mode?: "cookie";
    } | null = null;

    if (targetOrgId) {
      const issued = await c.env.ORGANIZATION.getByName(`org:${targetOrgId}`).issueOtpHumanSession({
        orgId: targetOrgId,
        userId,
        ttlSeconds: OTP_SESSION_TTL_SECONDS,
      });
      if (issued.decision !== "ALLOW" || !issued.token || !issued.sessionId) {
        return otpError(
          c,
          issued.reason || "SESSION_DENIED",
          "Could not issue human session.",
          403,
        );
      }
      sessionPayload = {
        workspace_id: targetOrgId,
        session_id: issued.sessionId,
        token: isBff ? "" : issued.token,
        expires_at: issued.expiresAt ?? null,
        ...(isBff ? { auth_mode: "cookie" as const } : { token_type: "Bearer" as const }),
      };
      const familyId = crypto.randomUUID();
      const sessionPrefix = totpRequired ? COOKIE_SESSION_PENDING_PREFIX : "cses_";
      const cookieSessionToken = `${sessionPrefix}${randomHex(24)}`;
      const cookieSessionHash = await sha256Hex(cookieSessionToken);
      const csrfToken = `csrf_${randomHex(24)}`;
      const csrfTokenHash = await sha256Hex(csrfToken);
      const cookieMaxAgeSec = Math.floor(COOKIE_SESSION_MAX_AGE_MS / 1000);
      await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE human_sessions SET family_id = ? WHERE id = ? AND org_id = ?`,
        ).bind(familyId, issued.sessionId, targetOrgId),
        c.env.DB.prepare(
          `INSERT INTO human_cookie_sessions (
             session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at, family_id
           ) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?)`,
        ).bind(cookieSessionHash, targetOrgId, userId, csrfTokenHash, nowIso, familyId),
      ]);
      c.header(
        "set-cookie",
        `${COOKIE_SESSION_NAME}=${cookieSessionToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${cookieMaxAgeSec}`,
        { append: true },
      );
      c.header(
        "set-cookie",
        `${CSRF_COOKIE_NAME}=${csrfToken}; Secure; SameSite=Lax; Path=/; Max-Age=${cookieMaxAgeSec}`,
        { append: true },
      );
      const hintCookie = buildSignedInHintCookie(
        c.env,
        cookieMaxAgeSec,
        c.req.url,
        c.req.header("x-forwarded-host"),
      );
      if (hintCookie) {
        c.header("set-cookie", hintCookie, { append: true });
      }
    }

    c.header("cache-control", "no-store");
    return c.json(
      {
        user_id: userId,
        email: rawEmail,
        workspaces,
        session: sessionPayload,
        totp_required: totpRequired,
      },
      200,
    );
  });
}
