import type { Context, Hono } from "hono";
import { createId, sha256Hex } from "@ai-company/domain";
import { bumped, digest } from "./platform-control";

type Bindings = Env & {
  OAUTH_ENABLED?: string;
  OAUTH_REDIRECT_BASE?: string;
  OAUTH_STATE_HMAC_KEY?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
};

type App = Hono<{ Bindings: Bindings; Variables: { requestId: string } }>;
type Provider = "google" | "github";
type OAuthState = {
  stateDigest: string;
  provider: Provider;
  redirectUri: string;
  verifierDigest: string;
  returnPath: string;
  createdAt: string;
  expiresAt: string;
};
type Pending = {
  provider: Provider;
  identityId: string;
  userId: string;
  expiresAt: number;
};

const STATE_TTL_SECONDS = 300;
const COOKIE_PATH = "/oauth";
const RETURN_PATH = "/oauth/select-workspace";
const HEX_64 = /^[a-f0-9]{64}$/;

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
}

async function start(c: Context<{ Bindings: Bindings; Variables: { requestId: string } }>) {
  const provider = asProvider(c.req.param("provider"));
  if (!provider || !enabled(c.env)) return error(c, "OAUTH_DISABLED", 404);
  if (await overRateLimit(c, provider, "start", 10)) {
    c.header("retry-after", "60");
    return error(c, "RATE_LIMITED", 429);
  }
  const config = PROVIDERS[provider];
  const clientId = config.clientId(c.env);
  const secret = c.env.OAUTH_STATE_HMAC_KEY;
  const redirectUri = redirectUriFor(c.env, provider);
  if (!clientId || !secret || !redirectUri) return error(c, "OAUTH_NOT_CONFIGURED", 503);

  const state = randomToken(32);
  const verifier = randomToken(32);
  const stateDigest = await sha256Hex(state);
  const verifierDigest = await sha256Hex(verifier);
  const now = new Date();
  const expires = new Date(now.getTime() + STATE_TTL_SECONDS * 1000);
  const stateRow: OAuthState = {
    stateDigest,
    provider,
    redirectUri,
    verifierDigest,
    returnPath: RETURN_PATH,
    createdAt: now.toISOString(),
    expiresAt: expires.toISOString(),
  };
  await c.env.DB.prepare(
    `INSERT INTO oauth_login_states
      (state_digest, provider, redirect_uri, verifier_digest, return_path, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      stateRow.stateDigest,
      stateRow.provider,
      stateRow.redirectUri,
      stateRow.verifierDigest,
      stateRow.returnPath,
      stateRow.createdAt,
      stateRow.expiresAt,
    )
    .run();

  const signed = await signCookie(secret, `${stateDigest}.${verifier}`);
  const cookie = `oauth_tx=${encodeURIComponent(`${stateDigest}.${verifier}.${signed}`)}; Path=${COOKIE_PATH}; Max-Age=${STATE_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
  c.header("set-cookie", cookie);
  const url = new URL(config.authorizationUrl);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", config.scope);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", await verifierChallenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  return c.redirect(url.toString(), 302);
}

async function callback(c: Context<{ Bindings: Bindings; Variables: { requestId: string } }>) {
  const provider = asProvider(c.req.param("provider"));
  if (!provider || !enabled(c.env)) return error(c, "OAUTH_DISABLED", 404);
  if (await overRateLimit(c, provider, "callback", 20)) {
    c.header("retry-after", "60");
    return error(c, "RATE_LIMITED", 429);
  }
  const code = c.req.query("code");
  const state = c.req.query("state");
  if (!code || !state || code.length > 4096 || state.length > 512) {
    return error(c, "OAUTH_CALLBACK_INVALID", 400);
  }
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
    `SELECT state_digest, provider, redirect_uri, verifier_digest, return_path, expires_at, consumed_at
     FROM oauth_login_states WHERE state_digest = ?`,
  )
    .bind(stateDigest)
    .first<{
      provider: Provider;
      redirect_uri: string;
      verifier_digest: string;
      expires_at: string;
      consumed_at: string | null;
    }>();
  if (
    !row ||
    row.provider !== provider ||
    row.redirect_uri !== redirectUri ||
    row.consumed_at ||
    row.expires_at <= new Date().toISOString() ||
    (await sha256Hex(transaction.verifier)) !== row.verifier_digest
  ) {
    return error(c, "OAUTH_STATE_INVALID", 400);
  }
  const consumed = await c.env.DB.prepare(
    `UPDATE oauth_login_states SET consumed_at = ?
     WHERE state_digest = ? AND consumed_at IS NULL AND expires_at > ?`,
  )
    .bind(new Date().toISOString(), stateDigest, new Date().toISOString())
    .run();
  if ((consumed.meta?.changes ?? 0) !== 1) return error(c, "OAUTH_STATE_REPLAY", 400);

  const token = await exchangeCode(
    provider,
    config,
    c.env,
    code,
    redirectUri,
    transaction.verifier,
  );
  if (!token) return error(c, "OAUTH_PROVIDER_ERROR", 502);
  const profile = await profileFor(provider, token);
  if (!profile) return error(c, "OAUTH_PROFILE_INVALID", 502);
  const identity = await upsertIdentity(c.env.DB, provider, profile);
  if (!identity.ok) return error(c, identity.code, 409);

  const pending: Pending = {
    provider,
    identityId: identity.identityId,
    userId: identity.userId,
    expiresAt: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS,
  };
  const pendingPayload = encodeJson(pending);
  const pendingSig = await signCookie(secret, pendingPayload);
  const pendingCookie = `oauth_pending=${encodeURIComponent(`${pendingPayload}.${pendingSig}`)}; Path=${COOKIE_PATH}; Max-Age=${STATE_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
  c.header("set-cookie", [clearCookie("oauth_tx"), pendingCookie].join(", "));
  const destination = new URL(RETURN_PATH, redirectUri).toString();
  return c.redirect(destination, 302);
}

async function workspaces(c: Context<{ Bindings: Bindings; Variables: { requestId: string } }>) {
  const provider = asProvider(c.req.param("provider"));
  if (!provider || !enabled(c.env)) return error(c, "OAUTH_DISABLED", 404);
  const pending = await pendingCookie(c);
  if (!pending || pending.provider !== provider) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  const rows = await c.env.DB.prepare(
    `SELECT id, name, status FROM organizations
     WHERE created_by_user_id = ? AND status = 'active' ORDER BY id LIMIT 20`,
  )
    .bind(pending.userId)
    .all<{ id: string; name: string; status: string }>();
  return c.json({ workspaces: rows.results });
}

async function session(c: Context<{ Bindings: Bindings; Variables: { requestId: string } }>) {
  const provider = asProvider(c.req.param("provider"));
  if (!provider || !enabled(c.env)) return error(c, "OAUTH_DISABLED", 404);
  const pending = await pendingCookie(c);
  if (!pending || pending.provider !== provider) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return error(c, "INVALID_INPUT", 400);
  }
  const workspaceId =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).workspace_id
      : undefined;
  if (typeof workspaceId !== "string" || !/^org_[a-f0-9]{32}$/.test(workspaceId)) {
    return error(c, "INVALID_INPUT", 400);
  }
  const owner = await c.env.DB.prepare(
    `SELECT id FROM organizations WHERE id = ? AND created_by_user_id = ? AND status = 'active'`,
  )
    .bind(workspaceId, pending.userId)
    .first<{ id: string }>();
  if (!owner) return error(c, "WORKSPACE_FORBIDDEN", 403);
  const linkedAt = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO oauth_workspace_links
      (oauth_identity_id, linked_by_user_id, org_id, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(oauth_identity_id, org_id) DO NOTHING`,
  )
    .bind(pending.identityId, pending.userId, workspaceId, linkedAt)
    .run();

  const stub = c.env.ORGANIZATION.getByName(`org:${workspaceId}`) as unknown as {
    issueOAuthHumanSession: (command: {
      orgId: string;
      userId: string;
      oauthIdentityId: string;
      ttlSeconds: number;
    }) => Promise<{
      decision: "ALLOW" | "DENY";
      reason: string;
      token?: string;
      sessionId?: string;
      expiresAt?: string;
    }>;
  };
  const issued = await stub.issueOAuthHumanSession({
    orgId: workspaceId,
    userId: pending.userId,
    oauthIdentityId: pending.identityId,
    ttlSeconds: 900,
  });
  if (issued.decision !== "ALLOW" || !issued.token || !issued.sessionId) {
    return error(c, issued.reason || "SESSION_DENIED", 403);
  }
  c.header("set-cookie", clearCookie("oauth_pending"));
  c.header("cache-control", "no-store");
  return c.json(
    {
      session_id: issued.sessionId,
      token: issued.token,
      expires_at: issued.expiresAt,
      token_type: "Bearer",
    },
    201,
  );
}

async function overRateLimit(
  c: Context<{ Bindings: Bindings; Variables: { requestId: string } }>,
  provider: Provider,
  phase: "start" | "callback",
  cap: number,
): Promise<boolean> {
  const forwarded =
    c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "unknown";
  const ip = forwarded.split(",", 1)[0]?.trim() || "unknown";
  const key = await digest(`oauth:${phase}:${provider}:${ip}`);
  return bumped(c.env.DB, `oauth:${phase}:${provider}:${key}`, cap);
}

function enabled(env: Bindings): boolean {
  return env.OAUTH_ENABLED === "enabled";
}

function asProvider(value: string): Provider | null {
  return value === "google" || value === "github" ? value : null;
}

function redirectUriFor(env: Bindings, provider: Provider): string | null {
  const base = (env.OAUTH_REDIRECT_BASE || "https://api.kumiro.dev").replace(/\/$/, "");
  if (base !== "https://api.kumiro.dev" && base !== "http://127.0.0.1:8787") return null;
  return `${base}/oauth/${provider}/callback`;
}

function randomToken(bytes: number): string {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return base64Url(data);
}

async function verifierChallenge(verifier: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return base64Url(digest);
}

async function exchangeCode(
  provider: Provider,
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
  });
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as {
    access_token?: unknown;
  } | null;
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
    { headers },
  );
  if (!profileResponse.ok) return null;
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
      name: typeof profile.name === "string" ? profile.name : null,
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
  });
  if (!emailsResponse.ok) return null;
  const emails = (await emailsResponse.json().catch(() => null)) as unknown;
  if (!Array.isArray(emails)) return null;
  const verified = emails.find(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      (entry as Record<string, unknown>).verified === true &&
      typeof (entry as Record<string, unknown>).email === "string",
  ) as Record<string, unknown> | undefined;
  if (!verified) return null;
  return {
    subject,
    email: String(verified.email).toLowerCase(),
    name: typeof profile.name === "string" ? profile.name : null,
  };
}

async function upsertIdentity(
  db: D1Database,
  provider: Provider,
  profile: Profile,
): Promise<{ ok: true; identityId: string; userId: string } | { ok: false; code: string }> {
  const existing = await db
    .prepare(`SELECT id, user_id FROM oauth_identities WHERE provider = ? AND provider_subject = ?`)
    .bind(provider, profile.subject)
    .first<{ id: string; user_id: string }>();
  if (existing) return { ok: true, identityId: existing.id, userId: existing.user_id };
  const conflict = await db
    .prepare(`SELECT id FROM human_identities WHERE lower(email) = lower(?)`)
    .bind(profile.email)
    .first<{ id: string }>();
  if (conflict) return { ok: false, code: "LINK_REQUIRED" };
  const userId = createId("usr");
  const identityId = `oauth_${crypto.randomUUID().replaceAll("-", "")}`;
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare("INSERT INTO human_users(id, display_name, created_at) VALUES (?, ?, ?)")
      .bind(userId, profile.name || profile.email, now),
    db
      .prepare(
        `INSERT INTO oauth_identities
      (id, provider, provider_subject, user_id, email, profile_name, created_at, last_login_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(identityId, provider, profile.subject, userId, profile.email, profile.name, now, now),
  ]);
  return { ok: true, identityId, userId };
}

async function pendingCookie(
  c: Context<{ Bindings: Bindings; Variables: { requestId: string } }>,
): Promise<Pending | null> {
  const secret = c.env.OAUTH_STATE_HMAC_KEY;
  if (!secret) return null;
  const raw = parseCookie(c.req.header("cookie"), "oauth_pending");
  if (!raw) return null;
  const split = raw.lastIndexOf(".");
  if (split <= 0) return null;
  const payload = raw.slice(0, split);
  if (!(await verifyCookie(secret, payload, raw.slice(split + 1)))) return null;
  const pending = decodeJson(payload) as Pending | null;
  return pending && pending.expiresAt > Math.floor(Date.now() / 1000) ? pending : null;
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

async function signCookie(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  return base64Url(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))),
  );
}

async function verifyCookie(secret: string, value: string, signature: string): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  try {
    return await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(signature),
      new TextEncoder().encode(value),
    );
  } catch {
    return false;
  }
}

function encodeJson(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}
function decodeJson(value: string): unknown | null {
  try {
    return JSON.parse(new TextDecoder().decode(fromBase64Url(value)));
  } catch {
    return null;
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
  return value ? decodeURIComponent(value.slice(name.length + 1)) : null;
}
function clearCookie(name: string): string {
  return `${name}=; Path=${COOKIE_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}
function error(
  c: Context<{ Bindings: Bindings; Variables: { requestId: string } }>,
  code: string,
  status: 400 | 401 | 403 | 404 | 409 | 429 | 502 | 503,
) {
  return c.json(
    {
      error: {
        code,
        message: "OAuth request rejected.",
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}
