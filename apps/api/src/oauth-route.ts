// Google / GitHub sign-in for the Kumiro console.
//
// Contract (console = WEB_ORIGIN, api = OAUTH_REDIRECT_BASE):
//   1. Browser navigates to  GET  /oauth/{provider}/start?return_to=<console url>
//   2. Provider returns to   GET  /oauth/{provider}/callback  (registered redirect URI)
//      -> 302 to return_to with ?oauth=ready|link_required|error&provider=..[&code=..]
//         and an HttpOnly single-use `oauth_pending` cookie (Path=/oauth).
//   3. Console (fetch, credentials: "include"):
//        GET  /oauth/{provider}/workspaces            -> owned workspaces, can_create
//        POST /oauth/{provider}/session   {workspace_id}  -> session for an owned workspace
//        POST /oauth/{provider}/workspace {name}          -> onboarding: first workspace + session
//        POST /oauth/{provider}/link {workspace_id} + Authorization: Bearer <existing session>
//             -> explicit link of this provider identity to the signed-in user, then session
//      Each POST consumes the pending sign-in exactly once.
import type { Context, Hono } from "hono";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { createId, isId, sha256Hex } from "@ai-company/domain";
import { FoundationStore } from "@ai-company/db";
import { bumped, digest, limitedBody } from "./platform-control";
import { configuredOrigin } from "./http-guard";
import { isDeployedEnv, verifyCookieMutationOrigin } from "./http-principal";
import { flagOn } from "./billing-plans";

type Bindings = Env & {
  OAUTH_ENABLED?: string;
  OAUTH_REDIRECT_BASE?: string;
  OAUTH_STATE_HMAC_KEY?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
};

type Vars = { Bindings: Bindings; Variables: { requestId: string } };
type App = Hono<Vars>;
type Ctx = Context<Vars>;
type Provider = "google" | "github";
type PendingRow = {
  token_digest: string;
  provider: Provider;
  provider_subject: string;
  email: string;
  profile_name: string | null;
  oauth_identity_id: string | null;
  user_id: string | null;
  link_required: number;
};

const STATE_TTL_SECONDS = 300;
const PENDING_TTL_SECONDS = 600;
export const OAUTH_SESSION_TTL_SECONDS = 8 * 3600;
const MAX_OAUTH_BODY_BYTES = 16_384;

function isNoSuchTableError(err: unknown, tableName: string): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes("no such table") && msg.includes(tableName.toLowerCase());
}
const COOKIE_PATH = "/oauth";
const DEFAULT_RETURN_PATH = "/auth/callback";
const HEX_64 = /^[a-f0-9]{64}$/;

/** A9: the only API hosts allowed to receive provider callbacks. */
export const OAUTH_REDIRECT_BASES = new Set([
  "https://api.kumiro.dev",
  "https://api-staging.kumiro.dev",
  "http://127.0.0.1:8787",
]);

const PROVIDERS: Record<
  Provider,
  {
    authorizationUrl: string;
    tokenUrl: string;
    clientId: (env: Bindings) => string | undefined;
    clientSecret: (env: Bindings) => string | undefined;
    scope: string;
  }
> = {
  google: {
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    clientId: (env) => env.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: (env) => env.GOOGLE_OAUTH_CLIENT_SECRET,
    scope: "openid email profile",
  },
  github: {
    authorizationUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    clientId: (env) => env.GITHUB_OAUTH_CLIENT_ID,
    clientSecret: (env) => env.GITHUB_OAUTH_CLIENT_SECRET,
    scope: "read:user user:email",
  },
};

export function registerOAuthRoutes(app: App): void {
  app.get("/oauth/:provider/start", (c) => start(c));
  app.get("/oauth/:provider/callback", (c) => callback(c));
  app.get("/oauth/:provider/workspaces", (c) => workspaces(c));
  app.post("/oauth/:provider/session", (c) => session(c));
  app.post("/oauth/:provider/workspace", (c) => onboard(c));
  app.post("/oauth/:provider/link", (c) => link(c));
  app.post("/auth/switch-workspace", (c) => switchWorkspace(c));
  app.post("/auth/logout", (c) => logoutHuman(c));
}

/** A8: flags are on only for the exact string "1". */
export function oauthEnabled(env: Bindings): boolean {
  return flagOn(env.OAUTH_ENABLED);
}

export function redirectUriFor(env: Bindings, provider: Provider): string | null {
  const base = (env.OAUTH_REDIRECT_BASE || "https://api.kumiro.dev").trim().replace(/\/+$/, "");
  if (!OAUTH_REDIRECT_BASES.has(base)) return null;
  return `${base}/oauth/${provider}/callback`;
}

/** A9: return_to must be on the configured console origin; defaults to its callback page. */
export function returnToFor(env: Bindings, requested: string | undefined): string | null {
  const origin = configuredOrigin(env);
  if (!origin) return null;
  if (!requested) return `${origin}${DEFAULT_RETURN_PATH}`;
  if (requested.length > 2048) return null;
  try {
    const url = new URL(requested);
    if (url.origin !== origin || url.username || url.password) return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

async function start(c: Ctx) {
  const provider = asProvider(c.req.param("provider"));
  if (!provider || !oauthEnabled(c.env)) return error(c, "OAUTH_DISABLED", 404);
  if (await overRateLimit(c, provider, "start", 10)) {
    c.header("retry-after", "60");
    return error(c, "RATE_LIMITED", 429);
  }
  const config = PROVIDERS[provider];
  const clientId = config.clientId(c.env);
  const secret = c.env.OAUTH_STATE_HMAC_KEY;
  const redirectUri = redirectUriFor(c.env, provider);
  if (!clientId || !secret || !redirectUri) return error(c, "OAUTH_NOT_CONFIGURED", 503);
  const returnTo = returnToFor(c.env, c.req.query("return_to"));
  if (!returnTo) return error(c, "OAUTH_RETURN_INVALID", 400);

  const state = randomToken(32);
  const verifier = randomToken(32);
  const stateDigest = await sha256Hex(state);
  const now = new Date();
  await c.env.DB.prepare(
    `INSERT INTO oauth_login_states
      (state_digest, provider, redirect_uri, verifier_digest, return_path, return_to, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      stateDigest,
      provider,
      redirectUri,
      await sha256Hex(verifier),
      new URL(returnTo).pathname,
      returnTo,
      now.toISOString(),
      new Date(now.getTime() + STATE_TTL_SECONDS * 1000).toISOString(),
    )
    .run();

  const signed = await signCookie(secret, `${stateDigest}.${verifier}`);
  c.header(
    "set-cookie",
    cookie("oauth_tx", `${stateDigest}.${verifier}.${signed}`, STATE_TTL_SECONDS),
    { append: true },
  );
  const url = new URL(config.authorizationUrl);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", config.scope);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", await verifierChallenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  if (provider === "google") url.searchParams.set("prompt", "select_account");
  return c.redirect(url.toString(), 302);
}

async function callback(c: Ctx) {
  const provider = asProvider(c.req.param("provider"));
  if (!provider || !oauthEnabled(c.env)) return error(c, "OAUTH_DISABLED", 404);
  if (await overRateLimit(c, provider, "callback", 20)) {
    c.header("retry-after", "60");
    return error(c, "RATE_LIMITED", 429);
  }
  const code = c.req.query("code");
  const state = c.req.query("state");
  if (!state || state.length > 512) return error(c, "OAUTH_CALLBACK_INVALID", 400);
  const config = PROVIDERS[provider];
  const secret = c.env.OAUTH_STATE_HMAC_KEY;
  const redirectUri = redirectUriFor(c.env, provider);
  if (!config.clientId(c.env) || !config.clientSecret(c.env) || !secret || !redirectUri) {
    return error(c, "OAUTH_NOT_CONFIGURED", 503);
  }

  const tx = parseCookie(c.req.header("cookie"), "oauth_tx");
  const transaction = tx ? await verifyTransaction(tx, secret) : null;
  const stateDigest = await sha256Hex(state);
  if (!transaction || transaction.stateDigest !== stateDigest) {
    return error(c, "OAUTH_STATE_INVALID", 400);
  }
  const row = await c.env.DB.prepare(
    `SELECT provider, redirect_uri, verifier_digest, return_to, expires_at, consumed_at
     FROM oauth_login_states WHERE state_digest = ?`,
  )
    .bind(stateDigest)
    .first<{
      provider: Provider;
      redirect_uri: string;
      verifier_digest: string;
      return_to: string | null;
      expires_at: string;
      consumed_at: string | null;
    }>();
  const nowIso = new Date().toISOString();
  if (
    !row ||
    row.provider !== provider ||
    row.redirect_uri !== redirectUri ||
    row.consumed_at ||
    row.expires_at <= nowIso ||
    (await sha256Hex(transaction.verifier)) !== row.verifier_digest
  ) {
    return error(c, "OAUTH_STATE_INVALID", 400);
  }
  const consumed = await c.env.DB.prepare(
    `UPDATE oauth_login_states SET consumed_at = ?
     WHERE state_digest = ? AND consumed_at IS NULL AND expires_at > ?`,
  )
    .bind(nowIso, stateDigest, nowIso)
    .run();
  if ((consumed.meta?.changes ?? 0) !== 1) return error(c, "OAUTH_STATE_REPLAY", 400);
  c.header("set-cookie", clearCookie("oauth_tx"), { append: true });
  // Re-validate the stored destination against today's allowlist.
  const returnTo = returnToFor(c.env, row.return_to ?? undefined);
  if (!returnTo) return error(c, "OAUTH_RETURN_INVALID", 400);
  const back = (outcome: "ready" | "link_required" | "error", errorCode?: string) => {
    const url = new URL(returnTo);
    url.searchParams.set("oauth", outcome);
    url.searchParams.set("provider", provider);
    if (errorCode) url.searchParams.set("code", errorCode);
    return c.redirect(url.toString(), 302);
  };
  if (!code || code.length > 4096) return back("error", "OAUTH_DENIED");

  const token = await exchangeCode(config, c.env, code, redirectUri, transaction.verifier);
  if (!token) return back("error", "OAUTH_PROVIDER_ERROR");
  const profile = await profileFor(provider, token);
  if (!profile) return back("error", "OAUTH_PROFILE_INVALID");
  const identity = await resolveIdentity(c.env.DB, provider, profile);

  const pendingToken = randomToken(32);
  const now = new Date();
  await c.env.DB.prepare(
    `INSERT INTO oauth_pending_logins
      (token_digest, provider, provider_subject, email, profile_name, oauth_identity_id, user_id,
       link_required, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      await sha256Hex(pendingToken),
      provider,
      profile.subject,
      profile.email,
      profile.name,
      identity.kind === "linked" ? identity.identityId : null,
      identity.kind === "linked" ? identity.userId : null,
      identity.kind === "link_required" ? 1 : 0,
      now.toISOString(),
      new Date(now.getTime() + PENDING_TTL_SECONDS * 1000).toISOString(),
    )
    .run();
  c.header("set-cookie", cookie("oauth_pending", pendingToken, PENDING_TTL_SECONDS), {
    append: true,
  });
  return back(identity.kind === "link_required" ? "link_required" : "ready");
}

async function readPending(c: Ctx, provider: Provider): Promise<PendingRow | null> {
  const raw = parseCookie(c.req.header("cookie"), "oauth_pending");
  if (!raw || !/^[A-Za-z0-9_-]{43}$/.test(raw)) return null;
  const row = await c.env.DB.prepare(
    `SELECT token_digest, provider, provider_subject, email, profile_name, oauth_identity_id,
            user_id, link_required
     FROM oauth_pending_logins
     WHERE token_digest = ? AND consumed_at IS NULL AND expires_at > ?`,
  )
    .bind(await sha256Hex(raw), new Date().toISOString())
    .first<PendingRow>();
  return row && row.provider === provider ? row : null;
}

/** Single use: exactly one request can consume a pending sign-in. */
async function consumePending(c: Ctx, row: PendingRow): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await c.env.DB.prepare(
    `UPDATE oauth_pending_logins SET consumed_at = ?
     WHERE token_digest = ? AND consumed_at IS NULL AND expires_at > ?`,
  )
    .bind(now, row.token_digest, now)
    .run();
  c.header("set-cookie", clearCookie("oauth_pending"), { append: true });
  return (result.meta?.changes ?? 0) === 1;
}

async function ownedWorkspaces(c: Ctx, userId: string) {
  const rows = await c.env.DB.prepare(
    `SELECT id, name, status FROM organizations
     WHERE created_by_user_id = ? AND status = 'active' ORDER BY created_at, id LIMIT 20`,
  )
    .bind(userId)
    .all<{ id: string; name: string; status: string }>();
  return rows.results ?? [];
}

async function workspaces(c: Ctx) {
  const provider = asProvider(c.req.param("provider"));
  if (!provider || !oauthEnabled(c.env)) return error(c, "OAUTH_DISABLED", 404);
  if (await overRateLimit(c, provider, "workspaces", 30)) {
    c.header("retry-after", "60");
    return error(c, "RATE_LIMITED", 429);
  }
  const pending = await readPending(c, provider);
  if (!pending) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  c.header("cache-control", "no-store");
  if (pending.link_required || !pending.user_id) {
    return c.json({ link_required: true, workspaces: [], can_create: false });
  }
  const list = await ownedWorkspaces(c, pending.user_id);
  return c.json({
    link_required: false,
    display_name: pending.profile_name,
    workspaces: list,
    can_create: list.length === 0,
  });
}

async function readRawBody(
  c: Ctx,
): Promise<{ ok: true; raw: string } | { ok: false; response: Response }> {
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, MAX_OAUTH_BODY_BYTES);
  } catch {
    return { ok: false, response: error(c, "INVALID_INPUT", 400) };
  }
  if (raw === null) {
    return { ok: false, response: error(c, "PAYLOAD_TOO_LARGE", 413) };
  }
  return { ok: true, raw };
}

function parseBodyObject(raw: string): Record<string, unknown> | null {
  try {
    const body: unknown = JSON.parse(raw);
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function readBodyObject(
  c: Ctx,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const rawRes = await readRawBody(c);
  if (!rawRes.ok) return rawRes;
  const parsed = parseBodyObject(rawRes.raw);
  if (!parsed) return { ok: false, response: error(c, "INVALID_INPUT", 400) };
  return { ok: true, body: parsed };
}

async function linkAndIssue(
  c: Ctx,
  identityId: string,
  userId: string,
  workspaceId: string,
  status: 200 | 201 = 201,
  extra: Record<string, unknown> = {},
) {
  await c.env.DB.prepare(
    `INSERT INTO oauth_workspace_links (oauth_identity_id, linked_by_user_id, org_id, created_at)
     VALUES (?, ?, ?, ?) ON CONFLICT(oauth_identity_id, org_id) DO NOTHING`,
  )
    .bind(identityId, userId, workspaceId, new Date().toISOString())
    .run();
  await c.env.DB.prepare("UPDATE oauth_identities SET last_login_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), identityId)
    .run();
  const issued = await c.env.ORGANIZATION.getByName(`org:${workspaceId}`).issueOAuthHumanSession({
    orgId: workspaceId,
    userId,
    oauthIdentityId: identityId,
    ttlSeconds: OAUTH_SESSION_TTL_SECONDS,
  });
  if (issued.decision !== "ALLOW" || !issued.token || !issued.sessionId) {
    return error(c, issued.reason || "SESSION_DENIED", 403);
  }
  await recordSensitiveAuditIfEnabled(c.env, {
    orgId: workspaceId,
    actorType: "human",
    actorId: userId,
    category: "auth.login",
    action: "oauth.session",
    targetType: "session",
    targetId: issued.sessionId,
  });
  let totpRequired: boolean;
  try {
    const factor = await c.env.DB.prepare(
      `SELECT 1 AS active FROM human_totp_factors WHERE user_id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(userId)
      .first<{ active: number }>();
    totpRequired = Boolean(factor?.active);
  } catch (err) {
    const deployed = isDeployedEnv((c.env as Bindings & { ENV?: string }).ENV);
    if (!deployed && isNoSuchTableError(err, "human_totp_factors")) {
      totpRequired = false;
    } else {
      return error(c, "TOTP_CHECK_FAILED", 503);
    }
  }
  c.header("cache-control", "no-store");
  c.header("set-cookie", humanSessionCookie(workspaceId, issued.token), { append: true });
  return c.json(
    {
      ...extra,
      workspace_id: workspaceId,
      session_id: issued.sessionId,
      token: issued.token,
      expires_at: issued.expiresAt,
      token_type: "Bearer",
      totp_required: totpRequired,
    },
    status,
  );
}

const HUMAN_SESSION_COOKIE = "kumiro_human_session";

function humanSessionCookie(
  orgId: string,
  token: string,
  maxAge = OAUTH_SESSION_TTL_SECONDS,
): string {
  return `${HUMAN_SESSION_COOKIE}=${encodeURIComponent(`${orgId}.${token}`)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function clearHumanSessionCookie(): string {
  return `${HUMAN_SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

function readHumanSessionCredentials(
  c: Ctx,
  bodyFromOrgId: unknown,
): { orgId: string; token: string; source: "bearer" | "cookie" } | null {
  const auth = c.req.header("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const headerOrg = c.req.header("x-org-id")?.trim();
  const fromOrg = typeof bodyFromOrgId === "string" ? bodyFromOrgId.trim() : (headerOrg ?? "");
  if (auth.trim().length > 0) {
    if (/^hum_[0-9a-f]{64}$/.test(bearer) && isId(fromOrg, "org")) {
      return { orgId: fromOrg, token: bearer, source: "bearer" };
    }
    return null;
  }
  const rawCookie = parseCookie(c.req.header("cookie"), HUMAN_SESSION_COOKIE);
  if (rawCookie) {
    const dot = rawCookie.indexOf(".");
    if (dot > 0) {
      const cOrg = rawCookie.slice(0, dot);
      const cTok = rawCookie.slice(dot + 1);
      if (isId(cOrg, "org") && /^hum_[0-9a-f]{64}$/.test(cTok)) {
        return { orgId: cOrg, token: cTok, source: "cookie" };
      }
    }
  }
  return null;
}

const WORKSPACE_SWITCH_SESSION_TTL_SECONDS = 3600;

async function switchWorkspace(c: Ctx) {
  if (await overRateLimit(c, "auth", "switch-workspace", 30)) {
    c.header("retry-after", "60");
    return error(c, "RATE_LIMITED", 429);
  }
  const bodyRes = await readBodyObject(c);
  if (!bodyRes.ok) return bodyRes.response;
  const body = bodyRes.body;
  const targetOrgId = typeof body.workspace_id === "string" ? body.workspace_id.trim() : "";
  if (!isId(targetOrgId, "org")) {
    return error(c, "INVALID_INPUT", 400);
  }
  const creds = readHumanSessionCredentials(c, body.from_org_id);
  if (!creds) {
    return error(c, "SESSION_INVALID", 401);
  }
  if (
    creds.source === "cookie" &&
    !verifyCookieMutationOrigin(c.env, {
      origin: c.req.header("origin"),
      referer: c.req.header("referer"),
    })
  ) {
    return error(c, "CSRF_INVALID", 403);
  }
  const sourceStub = c.env.ORGANIZATION.getByName(`org:${creds.orgId}`);
  const verified = await sourceStub.verifyHumanSession({
    orgId: creds.orgId,
    token: creds.token,
  });
  if (verified.decision !== "ALLOW" || !verified.userId || !verified.sessionId) {
    if (verified.reason === "TOTP_CHECK_FAILED" || verified.reason === "STORAGE_ERROR") {
      return error(c, verified.reason, 503);
    }
    return error(c, "SESSION_INVALID", 401);
  }
  const target = await c.env.DB.prepare(
    `SELECT o.id FROM organizations o
     WHERE o.id = ? AND o.status = 'active'
       AND (o.created_by_user_id = ? OR EXISTS (
         SELECT 1 FROM organization_human_memberships m
         WHERE m.org_id = o.id AND m.user_id = ? AND m.status = 'active'
       ))
     LIMIT 1`,
  )
    .bind(targetOrgId, verified.userId, verified.userId)
    .first<{ id: string }>();
  if (!target) {
    return error(c, "WORKSPACE_FORBIDDEN", 403);
  }
  const targetStub = c.env.ORGANIZATION.getByName(`org:${targetOrgId}`);
  const issued = await targetStub.issueHumanSession({
    orgId: targetOrgId,
    actorType: "human",
    actorId: verified.userId,
    ttlSeconds: WORKSPACE_SWITCH_SESSION_TTL_SECONDS,
  });
  if (issued.decision !== "ALLOW" || !issued.token || !issued.sessionId) {
    return error(c, issued.reason || "SESSION_DENIED", 403);
  }
  // Re-verify the source session after minting in the target org to close TOCTOU revocation/TOTP races.
  const recheck = await sourceStub.verifyHumanSession({
    orgId: creds.orgId,
    token: creds.token,
  });
  if (recheck.decision !== "ALLOW" || recheck.userId !== verified.userId) {
    await targetStub
      .revokeHumanSessionToken({ orgId: targetOrgId, token: issued.token })
      .catch(() => null);
    await c.env.DB.prepare(
      `UPDATE human_sessions SET revoked_at = ?
       WHERE org_id = ? AND id = ? AND user_id = ? AND revoked_at IS NULL`,
    )
      .bind(new Date().toISOString(), targetOrgId, issued.sessionId, verified.userId)
      .run()
      .catch(() => null);
    if (recheck.reason === "TOTP_CHECK_FAILED" || recheck.reason === "STORAGE_ERROR") {
      return error(c, recheck.reason, 503);
    }
    return error(c, "SESSION_INVALID", 401);
  }
  // Carry over verified TOTP posture only when the source session itself passed TOTP verification.
  if (verified.totpVerified === true && recheck.totpVerified === true) {
    await targetStub.markHumanSessionTotpVerified({
      orgId: targetOrgId,
      sessionId: issued.sessionId,
      userId: verified.userId,
    });
  }
  await recordSensitiveAuditIfEnabled(c.env, {
    orgId: targetOrgId,
    actorType: "human",
    actorId: verified.userId,
    category: "auth.login",
    action: "oauth.workspace_switch",
    targetType: "session",
    targetId: issued.sessionId,
  });
  c.header("cache-control", "no-store");
  c.header(
    "set-cookie",
    humanSessionCookie(targetOrgId, issued.token, WORKSPACE_SWITCH_SESSION_TTL_SECONDS),
    { append: true },
  );
  return c.json(
    {
      workspace_id: targetOrgId,
      session_id: issued.sessionId,
      token: issued.token,
      expires_at: issued.expiresAt,
      token_type: "Bearer",
    },
    200,
  );
}

async function logoutHuman(c: Ctx) {
  if (await overRateLimit(c, "auth", "logout", 30)) {
    c.header("retry-after", "60");
    return error(c, "RATE_LIMITED", 429);
  }
  const hasHumanCookie = Boolean(parseCookie(c.req.header("cookie"), HUMAN_SESSION_COOKIE));
  if (
    hasHumanCookie &&
    !(c.req.header("authorization") ?? "").trim() &&
    !verifyCookieMutationOrigin(c.env, {
      origin: c.req.header("origin"),
      referer: c.req.header("referer"),
    })
  ) {
    return error(c, "CSRF_INVALID", 403);
  }
  c.header("cache-control", "no-store");
  c.header("set-cookie", clearHumanSessionCookie(), { append: true });
  return c.json({ ok: true }, 200);
}

async function session(c: Ctx) {
  const provider = asProvider(c.req.param("provider"));
  if (!provider || !oauthEnabled(c.env)) return error(c, "OAUTH_DISABLED", 404);
  if (await overRateLimit(c, provider, "session", 20)) {
    c.header("retry-after", "60");
    return error(c, "RATE_LIMITED", 429);
  }
  const rawRes = await readRawBody(c);
  if (!rawRes.ok) return rawRes.response;
  if (
    !verifyCookieMutationOrigin(c.env, {
      origin: c.req.header("origin"),
      referer: c.req.header("referer"),
    })
  ) {
    return error(c, "CSRF_INVALID", 403);
  }
  const pending = await readPending(c, provider);
  if (!pending) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  if (pending.link_required || !pending.user_id || !pending.oauth_identity_id)
    return error(c, "LINK_REQUIRED", 409);
  const body = parseBodyObject(rawRes.raw);
  const workspaceId = body?.workspace_id;
  if (typeof workspaceId !== "string" || !isId(workspaceId, "org"))
    return error(c, "INVALID_INPUT", 400);
  const owner = await c.env.DB.prepare(
    `SELECT id FROM organizations WHERE id = ? AND created_by_user_id = ? AND status = 'active'`,
  )
    .bind(workspaceId, pending.user_id)
    .first<{ id: string }>();
  if (!owner) return error(c, "WORKSPACE_FORBIDDEN", 403);
  if (!(await consumePending(c, pending))) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  return linkAndIssue(c, pending.oauth_identity_id, pending.user_id, workspaceId);
}

async function onboard(c: Ctx) {
  const provider = asProvider(c.req.param("provider"));
  if (!provider || !oauthEnabled(c.env)) return error(c, "OAUTH_DISABLED", 404);
  if (await overRateLimit(c, provider, "workspace", 10)) {
    c.header("retry-after", "60");
    return error(c, "RATE_LIMITED", 429);
  }
  const rawRes = await readRawBody(c);
  if (!rawRes.ok) return rawRes.response;
  if (
    !verifyCookieMutationOrigin(c.env, {
      origin: c.req.header("origin"),
      referer: c.req.header("referer"),
    })
  ) {
    return error(c, "CSRF_INVALID", 403);
  }
  const pending = await readPending(c, provider);
  if (!pending) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  if (pending.link_required || !pending.user_id || !pending.oauth_identity_id)
    return error(c, "LINK_REQUIRED", 409);
  const body = parseBodyObject(rawRes.raw);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 80) return error(c, "INVALID_INPUT", 400);
  // Free plan: one workspace per person. Existing owners pick it via /session instead.
  if ((await ownedWorkspaces(c, pending.user_id)).length > 0)
    return error(c, "WORKSPACE_EXISTS", 409);
  if (!(await consumePending(c, pending))) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  let orgId: string;
  try {
    const org = await new FoundationStore(c.env.DB).createOrganization(
      { name, createdByUserId: pending.user_id },
      true,
    );
    orgId = org.id;
  } catch {
    return error(c, "WORKSPACE_EXISTS", 409);
  }
  return linkAndIssue(c, pending.oauth_identity_id, pending.user_id, orgId, 201, {
    workspace: { id: orgId, name },
  });
}

async function link(c: Ctx) {
  const provider = asProvider(c.req.param("provider"));
  if (!provider || !oauthEnabled(c.env)) return error(c, "OAUTH_DISABLED", 404);
  if (await overRateLimit(c, provider, "link", 15)) {
    c.header("retry-after", "60");
    return error(c, "RATE_LIMITED", 429);
  }
  const rawRes = await readRawBody(c);
  if (!rawRes.ok) return rawRes.response;
  if (
    !verifyCookieMutationOrigin(c.env, {
      origin: c.req.header("origin"),
      referer: c.req.header("referer"),
    })
  ) {
    return error(c, "CSRF_INVALID", 403);
  }
  const pending = await readPending(c, provider);
  if (!pending) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  const body = parseBodyObject(rawRes.raw);
  const workspaceId = body?.workspace_id;
  if (typeof workspaceId !== "string" || !isId(workspaceId, "org"))
    return error(c, "INVALID_INPUT", 400);
  const auth = c.req.header("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!/^hum_[0-9a-f]{64}$/.test(bearer)) return error(c, "SESSION_REQUIRED", 401);
  const verified = await c.env.ORGANIZATION.getByName(`org:${workspaceId}`).verifyHumanSession({
    orgId: workspaceId,
    token: bearer,
  });
  if (verified.decision !== "ALLOW" || !verified.userId) return error(c, "SESSION_REQUIRED", 401);
  const userId = verified.userId;
  if (pending.user_id && pending.user_id !== userId) return error(c, "IDENTITY_CONFLICT", 409);
  const owner = await c.env.DB.prepare(
    `SELECT id FROM organizations WHERE id = ? AND created_by_user_id = ? AND status = 'active'`,
  )
    .bind(workspaceId, userId)
    .first();
  if (!owner) return error(c, "WORKSPACE_FORBIDDEN", 403);
  if (!(await consumePending(c, pending))) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  let identityId = pending.oauth_identity_id;
  if (!identityId) {
    identityId = `oauth_${crypto.randomUUID().replaceAll("-", "")}`;
    const now = new Date().toISOString();
    try {
      await c.env.DB.prepare(
        `INSERT INTO oauth_identities
          (id, provider, provider_subject, user_id, email, profile_name, created_at, last_login_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          identityId,
          provider,
          pending.provider_subject,
          userId,
          pending.email,
          pending.profile_name,
          now,
          now,
        )
        .run();
    } catch {
      return error(c, "IDENTITY_CONFLICT", 409);
    }
  }
  return linkAndIssue(c, identityId, userId, workspaceId, 201, { linked: true });
}

async function overRateLimit(
  c: Ctx,
  namespace: string,
  phase: string,
  cap: number,
): Promise<boolean> {
  const deployed = isDeployedEnv((c.env as Bindings & { ENV?: string }).ENV);
  const forwarded = deployed
    ? c.req.header("cf-connecting-ip") || "unknown"
    : c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "unknown";
  const ip = forwarded.split(",", 1)[0]?.trim() || "unknown";
  const key = await digest(`oauth:${phase}:${namespace}:${ip}`);
  return bumped(c.env.DB, `oauth:${phase}:${namespace}:${key}`, cap);
}

function asProvider(value: string): Provider | null {
  return value === "google" || value === "github" ? value : null;
}

function randomToken(bytes: number): string {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return base64Url(data);
}

async function verifierChallenge(verifier: string): Promise<string> {
  const value = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return base64Url(value);
}

async function exchangeCode(
  config: (typeof PROVIDERS)[Provider],
  env: Bindings,
  code: string,
  redirectUri: string,
  verifier: string,
): Promise<string | null> {
  const response = await fetch(config.tokenUrl, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      code,
      client_id: config.clientId(env) || "",
      client_secret: config.clientSecret(env) || "",
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => null);
  if (!response?.ok) return null;
  const body = (await response.json().catch(() => null)) as { access_token?: unknown } | null;
  return typeof body?.access_token === "string" && body.access_token.length <= 4096
    ? body.access_token
    : null;
}

type Profile = { subject: string; email: string; name: string | null };
async function profileFor(provider: Provider, token: string): Promise<Profile | null> {
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
    "user-agent": "kumiro-oauth",
  };
  const profileResponse = await fetch(
    provider === "google"
      ? "https://openidconnect.googleapis.com/v1/userinfo"
      : "https://api.github.com/user",
    { headers, signal: AbortSignal.timeout(5_000) },
  ).catch(() => null);
  if (!profileResponse?.ok) return null;
  const profile = (await profileResponse.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!profile) return null;
  if (provider === "google") {
    if (
      typeof profile.sub !== "string" ||
      typeof profile.email !== "string" ||
      profile.email_verified !== true
    )
      return null;
    return {
      subject: profile.sub,
      email: profile.email.toLowerCase(),
      name: typeof profile.name === "string" ? profile.name.slice(0, 80) : null,
    };
  }
  const subject =
    typeof profile.id === "number"
      ? String(profile.id)
      : typeof profile.id === "string"
        ? profile.id
        : "";
  if (!subject) return null;
  const emailsResponse = await fetch("https://api.github.com/user/emails", {
    headers,
    signal: AbortSignal.timeout(5_000),
  }).catch(() => null);
  if (!emailsResponse?.ok) return null;
  const emails = (await emailsResponse.json().catch(() => null)) as unknown;
  if (!Array.isArray(emails)) return null;
  const verifiedEmails = emails.filter(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      (entry as Record<string, unknown>).verified === true &&
      typeof (entry as Record<string, unknown>).email === "string",
  ) as Record<string, unknown>[];
  const chosen = verifiedEmails.find((e) => e.primary === true) ?? verifiedEmails[0];
  if (!chosen) return null;
  const display =
    typeof profile.name === "string"
      ? profile.name
      : typeof profile.login === "string"
        ? profile.login
        : null;
  return {
    subject,
    email: String(chosen.email).toLowerCase(),
    name: display ? display.slice(0, 80) : null,
  };
}

type Resolved = { kind: "linked"; identityId: string; userId: string } | { kind: "link_required" };

/** Never links by email: a matching Access or OAuth identity requires the explicit /link flow. */
async function resolveIdentity(
  db: D1Database,
  provider: Provider,
  profile: Profile,
): Promise<Resolved> {
  const existing = await db
    .prepare(`SELECT id, user_id FROM oauth_identities WHERE provider = ? AND provider_subject = ?`)
    .bind(provider, profile.subject)
    .first<{ id: string; user_id: string }>();
  if (existing) return { kind: "linked", identityId: existing.id, userId: existing.user_id };
  const [accessConflict, oauthConflict] = await Promise.all([
    db
      .prepare(`SELECT id FROM human_identities WHERE lower(email) = lower(?)`)
      .bind(profile.email)
      .first<{ id: string }>(),
    db
      .prepare(`SELECT id FROM oauth_identities WHERE lower(email) = lower(?) LIMIT 1`)
      .bind(profile.email)
      .first<{ id: string }>(),
  ]);
  if (accessConflict || oauthConflict) return { kind: "link_required" };
  const userId = createId("usr");
  const identityId = `oauth_${crypto.randomUUID().replaceAll("-", "")}`;
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare("INSERT INTO human_users(id, display_name, created_at) VALUES (?, ?, ?)")
      .bind(userId, profile.name || profile.email.split("@")[0] || "Kumiro user", now),
    db
      .prepare(
        `INSERT INTO oauth_identities
      (id, provider, provider_subject, user_id, email, profile_name, created_at, last_login_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(identityId, provider, profile.subject, userId, profile.email, profile.name, now, now),
  ]);
  return { kind: "linked", identityId, userId };
}

async function verifyTransaction(
  raw: string,
  secret: string,
): Promise<{ stateDigest: string; verifier: string } | null> {
  const parts = raw.split(".");
  if (
    parts.length !== 3 ||
    !HEX_64.test(parts[0] as string) ||
    !parts[1] ||
    !(await verifyCookie(secret, `${parts[0]}.${parts[1]}`, parts[2] as string))
  )
    return null;
  return { stateDigest: parts[0] as string, verifier: parts[1] as string };
}

async function hmacKey(secret: string) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function signCookie(secret: string, value: string): Promise<string> {
  return base64Url(
    new Uint8Array(
      await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(value)),
    ),
  );
}

async function verifyCookie(secret: string, value: string, signature: string): Promise<boolean> {
  try {
    return await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      fromBase64Url(signature),
      new TextEncoder().encode(value),
    );
  } catch {
    return false;
  }
}

function base64Url(data: Uint8Array): string {
  return btoa(String.fromCharCode(...data))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
function fromBase64Url(value: string): Uint8Array {
  const padded =
    value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}
function parseCookie(header: string | undefined, name: string): string | null {
  const value = header
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(name + "="));
  if (!value) return null;
  try {
    return decodeURIComponent(value.slice(name.length + 1));
  } catch {
    return null;
  }
}
function cookie(name: string, value: string, maxAge: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=${COOKIE_PATH}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}
function clearCookie(name: string): string {
  return `${name}=; Path=${COOKIE_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}
function error(c: Ctx, code: string, status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 502 | 503) {
  return c.json(
    { error: { code, message: "OAuth request rejected.", request_id: c.get("requestId") } },
    status,
  );
}
