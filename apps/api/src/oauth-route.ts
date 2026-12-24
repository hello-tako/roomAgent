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
//        POST /oauth/{provider}/accept-invite {invite_token} -> accept workspace invite + session
//        POST /oauth/{provider}/link {workspace_id} + Authorization: Bearer <existing session>
//             -> explicit link of this provider identity to the signed-in user, then session
//      Each POST consumes the pending sign-in exactly once.
import type { Context, Hono } from "hono";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import {
  createId,
  isId,
  normalizePlanTier,
  PLANS,
  sameSecret,
  sha256Hex,
  type PlanTier,
} from "@ai-company/domain";
import { FoundationStore } from "@ai-company/db";
import { bumped, digest, limitedBody } from "./platform-control";
import { configuredOrigin } from "./http-guard";
import { randomHex } from "./gateway-auth";
import {
  buildClearAllAuthCookies,
  buildSignedInHintCookie,
  COOKIE_SESSION_MAX_AGE_MS,
  COOKIE_SESSION_NAME,
  COOKIE_SESSION_PENDING_PREFIX,
  CSRF_COOKIE_NAME,
  extractCookieSessionToken,
  extractCsrfCookieToken,
  isDeployedEnv,
  LEGACY_HUMAN_SESSION_COOKIE_NAME,
  revokeSessionFamily,
  verifyCookieMutationOrigin,
  verifyDoubleSubmitCsrf,
} from "./http-principal";
import { flagOn } from "./billing-plans";
import { planLimitResponse, recommendedPlanFor, upgradeUrlFor } from "./entitlements";
import { acceptInviteForVerifiedUser } from "./members-route";
import { isUltraFlagEnabled } from "./ultra-flags";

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
  claimed_at: string | null;
};

const STATE_TTL_SECONDS = 300;
const PENDING_TTL_SECONDS = 600;
const PENDING_CLAIM_LEASE_MS = 30_000;
export const OAUTH_SESSION_TTL_SECONDS = 8 * 3600;
const OAUTH_COOKIE_MAX_AGE_SECONDS = 604_800;
const MAX_OAUTH_BODY_BYTES = 16_384;
const REF_CODE_RE = /^[A-Za-z0-9_-]{2,64}$/;
const DEFAULT_LEGAL_VERSION = "2026-12-17";
const TIER_RANK: Record<PlanTier, number> = { free: 0, pro: 1, team: 2 };
const WEBHOOK_LAG_MS = 48 * 60 * 60 * 1000;
const DEFAULT_WEB_ORIGIN = "https://console.kumiro.dev";

function isNoSuchTableError(err: unknown, tableName: string): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes("no such table") && msg.includes(tableName.toLowerCase());
}
const COOKIE_PATH = "/oauth";
const DEFAULT_RETURN_PATH = "/auth/callback";
const HEX_64 = /^[a-f0-9]{64}$/;

/** A9: the only API / same-origin BFF hosts allowed to receive provider callbacks. */
export const OAUTH_REDIRECT_BASES = new Set([
  "https://api.kumiro.dev",
  "https://api-staging.kumiro.dev",
  "https://console.kumiro.dev/api",
  "https://console-staging.kumiro.dev/api",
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
  app.post("/oauth/:provider/accept-invite", (c) => acceptInvite(c));
  app.post("/oauth/:provider/link", (c) => link(c));
  app.post("/auth/switch-workspace", (c) => switchWorkspace(c));
  app.post("/auth/logout", (c) => logoutHuman(c));
  app.get("/auth/hint", (c) => authHint(c));
  app.get("/auth/me", (c) => authMe(c));
}

/** A8: flags are on only for the exact string "1". */
export function oauthEnabled(env: Bindings): boolean {
  return flagOn(env.OAUTH_ENABLED);
}

export function redirectUriFor(
  env: Bindings,
  provider: Provider,
  opts?: { bff?: boolean; forwardedHost?: string | null },
): string | null {
  if (opts?.bff === true) {
    const configured = (env.OAUTH_REDIRECT_BASE || "").trim().replace(/\/+$/, "");
    if (configured.endsWith("/api") && OAUTH_REDIRECT_BASES.has(configured)) {
      return `${configured}/oauth/${provider}/callback`;
    }
    const rawHost = opts.forwardedHost?.split(",", 1)[0]?.trim().toLowerCase() ?? "";
    if (rawHost && /^[a-z0-9.-]+$/.test(rawHost)) {
      const candidate = `https://${rawHost}/api`;
      if (OAUTH_REDIRECT_BASES.has(candidate)) {
        return `${candidate}/oauth/${provider}/callback`;
      }
    }
    return null;
  }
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
  const redirectUri = redirectUriFor(c.env, provider, {
    bff: isBffRequest(c),
    forwardedHost: c.req.header("x-forwarded-host"),
  });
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
    cookie(c, "oauth_tx", `${stateDigest}.${verifier}.${signed}`, STATE_TTL_SECONDS),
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
  const redirectUri = redirectUriFor(c.env, provider, {
    bff: isBffRequest(c),
    forwardedHost: c.req.header("x-forwarded-host"),
  });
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
  c.header("set-cookie", clearCookie(c, "oauth_tx"), { append: true });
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
  c.header(
    "set-cookie",
    cookie(c, pendingCookieName(provider), pendingToken, PENDING_TTL_SECONDS),
    { append: true },
  );
  return back(identity.kind === "link_required" ? "link_required" : "ready");
}

function pendingCookieName(provider: Provider): string {
  return `oauth_pending_${provider}`;
}

async function readPending(c: Ctx, provider: Provider): Promise<PendingRow | null> {
  const header = c.req.header("cookie");
  const raw =
    parseCookie(header, pendingCookieName(provider)) ?? parseCookie(header, "oauth_pending");
  if (!raw || !/^[A-Za-z0-9_-]{43}$/.test(raw)) return null;
  const row = await c.env.DB.prepare(
    `SELECT token_digest, provider, provider_subject, email, profile_name, oauth_identity_id,
            user_id, link_required, claimed_at
     FROM oauth_pending_logins
     WHERE token_digest = ? AND consumed_at IS NULL AND expires_at > ?`,
  )
    .bind(await sha256Hex(raw), new Date().toISOString())
    .first<PendingRow>();
  return row && row.provider === provider ? row : null;
}

/** Claim before side effects; the owner token fences stale workers after lease takeover. */
async function claimPending(c: Ctx, row: PendingRow): Promise<string | null> {
  const now = new Date();
  const nowIso = now.toISOString();
  const leaseCutoff = new Date(now.getTime() - PENDING_CLAIM_LEASE_MS).toISOString();
  const claimId = crypto.randomUUID().replaceAll("-", "");
  const result = await c.env.DB.prepare(
    `UPDATE oauth_pending_logins SET claimed_at = ?, claim_id = ?
     WHERE token_digest = ? AND consumed_at IS NULL AND expires_at > ?
       AND (claimed_at IS NULL OR claimed_at <= ?)`,
  )
    .bind(nowIso, claimId, row.token_digest, nowIso, leaseCutoff)
    .run();
  return (result.meta?.changes ?? 0) === 1 ? claimId : null;
}

async function ownsPendingClaim(c: Ctx, row: PendingRow, claimId: string): Promise<boolean> {
  const now = new Date().toISOString();
  const owner = await c.env.DB.prepare(
    `SELECT 1 AS owned FROM oauth_pending_logins
     WHERE token_digest = ? AND claim_id = ? AND consumed_at IS NULL AND expires_at > ?`,
  )
    .bind(row.token_digest, claimId, now)
    .first<{ owned: number }>();
  return Boolean(owner?.owned);
}

async function releasePendingClaim(c: Ctx, row: PendingRow, claimId: string): Promise<void> {
  await c.env.DB.prepare(
    `UPDATE oauth_pending_logins SET claimed_at = NULL, claim_id = NULL
     WHERE token_digest = ? AND claim_id = ? AND consumed_at IS NULL`,
  )
    .bind(row.token_digest, claimId)
    .run();
}

/** Single use: exactly one request can consume a pending sign-in. */
async function consumePending(c: Ctx, row: PendingRow, claimId: string): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await c.env.DB.prepare(
    `UPDATE oauth_pending_logins SET consumed_at = ?, claimed_at = NULL, claim_id = NULL
     WHERE token_digest = ? AND claim_id = ? AND consumed_at IS NULL AND expires_at > ?`,
  )
    .bind(now, row.token_digest, claimId, now)
    .run();
  const providerCookie = pendingCookieName(row.provider);
  const header = c.req.header("cookie");
  c.header("set-cookie", clearCookie(c, providerCookie), { append: true });
  if (!parseCookie(header, providerCookie) && parseCookie(header, "oauth_pending")) {
    c.header("set-cookie", clearCookie(c, "oauth_pending"), { append: true });
  }
  return (result.meta?.changes ?? 0) === 1;
}

type WorkspaceRow = {
  id: string;
  name: string;
  status: string;
  role: string;
  is_owner: number;
};

async function ownedWorkspaces(c: Ctx, userId: string): Promise<WorkspaceRow[]> {
  const rows = await c.env.DB.prepare(
    `SELECT DISTINCT o.id, o.name, o.status,
            CASE WHEN o.created_by_user_id = ? THEN 'owner' ELSE COALESCE(m.role, 'member') END AS role,
            CASE WHEN o.created_by_user_id = ? THEN 1 ELSE 0 END AS is_owner
     FROM organizations o
     LEFT JOIN organization_human_memberships m
       ON m.org_id = o.id AND m.user_id = ? AND m.status = 'active'
     WHERE o.status = 'active'
       AND (o.created_by_user_id = ? OR m.user_id IS NOT NULL)
     ORDER BY o.created_at, o.id
     LIMIT 50`,
  )
    .bind(userId, userId, userId, userId)
    .all<WorkspaceRow>();
  return rows.results ?? [];
}

type WorkspaceSubRow = {
  plan_tier: string | null;
  plan_code: string | null;
  status: string | null;
  provider_status: string | null;
  entitlement_status: string | null;
  grace_until: string | null;
  trial_ends_at: string | null;
  current_period_end: string | null;
  cancel_at_period_end: number | null;
  refund_status: string | null;
  dispute_status: string | null;
};

function isWorkspaceSubscriptionEntitled(row: WorkspaceSubRow, now: Date): boolean {
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const unified = (row.status ?? "").trim().toLowerCase();
  const provider = (row.provider_status ?? "").trim().toLowerCase();
  const legacy = (row.entitlement_status ?? "").trim().toLowerCase();
  const refund = (row.refund_status ?? "none").trim().toLowerCase();
  const dispute = (row.dispute_status ?? "none").trim().toLowerCase();

  if (refund === "succeeded" || unified === "refunded" || dispute === "lost") {
    return false;
  }
  if (
    legacy === "revoked" &&
    (provider === "cancelled" || provider === "canceled" || provider === "expired") &&
    row.cancel_at_period_end !== 1
  ) {
    return false;
  }

  let effective: "active" | "trialing" | "grace";
  if (unified === "trialing") {
    effective = "trialing";
  } else if (unified === "active") {
    effective = provider === "trialing" ? "trialing" : "active";
  } else if (unified === "past_due" || unified === "dunning") {
    effective = "grace";
  } else if (unified === "disputed") {
    if (legacy === "revoked") return false;
    effective = legacy === "grace" ? "grace" : provider === "trialing" ? "trialing" : "active";
  } else if (
    (unified === "canceled" || unified === "cancelled") &&
    row.cancel_at_period_end === 1 &&
    legacy !== "revoked" &&
    row.current_period_end &&
    row.current_period_end > nowIso
  ) {
    effective = "active";
  } else if (legacy === "active" && (provider === "active" || provider === "trialing")) {
    effective = provider === "trialing" ? "trialing" : "active";
  } else if (legacy === "grace") {
    effective = "grace";
  } else {
    return false;
  }

  if (effective === "grace") {
    return Boolean(row.grace_until && row.grace_until > nowIso);
  }
  if (effective === "trialing") {
    const anchor = row.trial_ends_at ?? row.current_period_end;
    if (
      anchor &&
      Number.isFinite(Date.parse(anchor)) &&
      Date.parse(anchor) + WEBHOOK_LAG_MS < nowMs
    ) {
      return false;
    }
    return true;
  }
  if (
    row.current_period_end &&
    Number.isFinite(Date.parse(row.current_period_end)) &&
    Date.parse(row.current_period_end) + WEBHOOK_LAG_MS < nowMs
  ) {
    return false;
  }
  return true;
}

async function resolveWorkspaceEntitlementForUser(
  db: D1Database,
  userId: string,
): Promise<{ tier: PlanTier; maxWorkspaces: number }> {
  try {
    const subs = await db
      .prepare(
        `SELECT bs.plan_tier, bs.plan_code, bs.status, bs.provider_status,
                bs.entitlement_status, bs.grace_until, bs.trial_ends_at,
                bs.current_period_end, bs.cancel_at_period_end,
                bs.refund_status, bs.dispute_status
         FROM billing_subscriptions bs
         JOIN organizations o ON o.id = bs.org_id
         WHERE o.status = 'active'
           AND (
             o.created_by_user_id = ?
             OR EXISTS (
               SELECT 1 FROM organization_human_memberships m
               WHERE m.org_id = o.id AND m.user_id = ? AND m.status = 'active'
             )
           )
           AND (
             bs.status IN ('active', 'trialing', 'past_due', 'dunning', 'disputed')
             OR (bs.status IN ('canceled', 'cancelled') AND bs.cancel_at_period_end = 1)
             OR bs.entitlement_status IN ('active', 'grace')
           )`,
      )
      .bind(userId, userId)
      .all<WorkspaceSubRow>();
    const now = new Date();
    let highest: PlanTier = "free";
    for (const row of subs.results ?? []) {
      if (!isWorkspaceSubscriptionEntitled(row, now)) continue;
      const tier = normalizePlanTier(row.plan_tier || row.plan_code);
      if (TIER_RANK[tier] > TIER_RANK[highest]) {
        highest = tier;
      }
    }
    return { tier: highest, maxWorkspaces: PLANS[highest].maxWorkspacesPerUser };
  } catch (err) {
    if (isNoSuchTableError(err, "billing_subscriptions")) {
      return { tier: "free", maxWorkspaces: PLANS.free.maxWorkspacesPerUser };
    }
    throw err;
  }
}

async function countCreatedWorkspaces(db: D1Database, userId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM organizations WHERE created_by_user_id = ? AND status = 'active'`,
    )
    .bind(userId)
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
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
  const [list, createdCount, workspaceEntitlement] = await Promise.all([
    ownedWorkspaces(c, pending.user_id),
    countCreatedWorkspaces(c.env.DB, pending.user_id),
    resolveWorkspaceEntitlementForUser(c.env.DB, pending.user_id),
  ]);
  const maxWorkspaces = workspaceEntitlement.maxWorkspaces;
  return c.json({
    link_required: false,
    display_name: pending.profile_name,
    workspaces: list.map(({ id, name, status, role }) => ({ id, name, status, role })),
    can_create: createdCount < maxWorkspaces,
    max_workspaces: maxWorkspaces,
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

function isBffRequest(c: Ctx): boolean {
  return c.req.header("x-kumiro-bff") === "1";
}

function slugifyWorkspace(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

async function issueUnifiedCookieSession(
  c: Ctx,
  opts: {
    orgId: string;
    userId: string;
    familyId: string;
    totpPending: boolean;
    rotatedFromId?: string | null;
    rotatedFromOrgId?: string | null;
  },
): Promise<
  | { ok: true; sessionHash: string; csrfToken: string; expiresAt: string }
  | { ok: false; code: "SESSION_INVALID" }
> {
  const prefix = opts.totpPending ? COOKIE_SESSION_PENDING_PREFIX : "cses_";
  const sessionToken = `${prefix}${randomHex(24)}`;
  const sessionTokenHash = await sha256Hex(sessionToken);
  const csrfToken = `csrf_${randomHex(24)}`;
  const csrfTokenHash = await sha256Hex(csrfToken);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + OAUTH_COOKIE_MAX_AGE_SECONDS * 1000).toISOString();

  if (opts.rotatedFromId) {
    const revoked = await c.env.DB.prepare(
      `UPDATE human_cookie_sessions SET revoked_at = ?
       WHERE session_id = ? AND revoked_at IS NULL`,
    )
      .bind(nowIso, opts.rotatedFromId)
      .run();
    if ((revoked.meta?.changes ?? 0) !== 1) {
      await revokeSessionFamily(c.env, {
        familyId: opts.familyId,
        cookieSessionHash: opts.rotatedFromId,
        orgId: opts.rotatedFromOrgId ?? opts.orgId,
        userId: opts.userId,
        reason: "SESSION_REPLAY",
        nowIso,
      });
      return { ok: false, code: "SESSION_INVALID" };
    }
  }
  await c.env.DB.prepare(
    `INSERT INTO human_cookie_sessions (
       session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at, family_id
     ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
  )
    .bind(
      sessionTokenHash,
      opts.orgId,
      opts.userId,
      csrfTokenHash,
      opts.rotatedFromId ?? null,
      nowIso,
      opts.familyId,
    )
    .run();

  c.header(
    "set-cookie",
    `${COOKIE_SESSION_NAME}=${sessionToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${OAUTH_COOKIE_MAX_AGE_SECONDS}`,
    { append: true },
  );
  c.header(
    "set-cookie",
    `${CSRF_COOKIE_NAME}=${csrfToken}; Secure; SameSite=Lax; Path=/; Max-Age=${OAUTH_COOKIE_MAX_AGE_SECONDS}`,
    { append: true },
  );
  const hint = buildSignedInHintCookie(
    c.env,
    OAUTH_COOKIE_MAX_AGE_SECONDS,
    c.req.url,
    c.req.header("x-forwarded-host"),
  );
  if (hint) {
    c.header("set-cookie", hint, { append: true });
  }
  return { ok: true, sessionHash: sessionTokenHash, csrfToken, expiresAt };
}

async function resolveActiveCookieSession(
  c: Ctx,
  opts: { allowTotpPending?: boolean; requireCsrf?: boolean } = {},
): Promise<
  | {
      ok: true;
      sessionHash: string;
      orgId: string;
      userId: string;
      familyId: string | null;
      createdAt: string;
      expiresAt: string;
      totpPending: boolean;
    }
  | { ok: false; code: "MISSING" | "SESSION_INVALID" | "CSRF_INVALID" | "TOTP_REQUIRED" }
> {
  if (!isUltraFlagEnabled(c.env, "W1_SECURITY_HARDENING_ENABLED")) {
    return { ok: false, code: "SESSION_INVALID" };
  }
  const cookieHeader = c.req.header("cookie");
  const rawToken = extractCookieSessionToken(cookieHeader);
  if (!rawToken) return { ok: false, code: "MISSING" };
  if (opts.requireCsrf) {
    if (
      !verifyCookieMutationOrigin(c.env, {
        origin: c.req.header("origin"),
        referer: c.req.header("referer"),
      })
    ) {
      return { ok: false, code: "CSRF_INVALID" };
    }
    const csrfHeader = c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf");
    if (!verifyDoubleSubmitCsrf(cookieHeader, csrfHeader)) {
      return { ok: false, code: "CSRF_INVALID" };
    }
  }
  const sessionHash = await sha256Hex(rawToken);
  const row = await c.env.DB.prepare(
    `SELECT session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at, family_id
     FROM human_cookie_sessions
     WHERE session_id = ?
     LIMIT 1`,
  )
    .bind(sessionHash)
    .first<{
      session_id: string;
      org_id: string;
      user_id: string;
      csrf_token_hash: string;
      created_at: string;
      revoked_at: string | null;
      family_id: string | null;
    }>();
  if (!row || row.revoked_at) return { ok: false, code: "SESSION_INVALID" };
  const createdMs = Date.parse(row.created_at);
  if (!Number.isFinite(createdMs) || Date.now() - createdMs > COOKIE_SESSION_MAX_AGE_MS) {
    return { ok: false, code: "SESSION_INVALID" };
  }
  if (opts.requireCsrf) {
    const csrfHeader = (c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf") ?? "").trim();
    const headerHash = await sha256Hex(csrfHeader);
    if (!sameSecret(headerHash, row.csrf_token_hash)) {
      return { ok: false, code: "CSRF_INVALID" };
    }
  }
  const totpPending = rawToken.startsWith(COOKIE_SESSION_PENDING_PREFIX);
  if (totpPending && opts.allowTotpPending !== true) {
    return { ok: false, code: "TOTP_REQUIRED" };
  }
  const [membership, orgRow] = await Promise.all([
    c.env.DB.prepare(
      `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(row.org_id, row.user_id)
      .first<{ status: string }>(),
    c.env.DB.prepare(`SELECT status, created_by_user_id FROM organizations WHERE id = ? LIMIT 1`)
      .bind(row.org_id)
      .first<{ status: string; created_by_user_id: string }>(),
  ]);
  if (orgRow?.status !== "active") return { ok: false, code: "SESSION_INVALID" };
  const activeMember = membership
    ? membership.status === "active"
    : orgRow.created_by_user_id === row.user_id;
  if (!activeMember) return { ok: false, code: "SESSION_INVALID" };
  return {
    ok: true,
    sessionHash,
    orgId: row.org_id,
    userId: row.user_id,
    familyId: row.family_id ?? null,
    createdAt: row.created_at,
    expiresAt: new Date(createdMs + COOKIE_SESSION_MAX_AGE_MS).toISOString(),
    totpPending,
  };
}

async function hasActiveTotpFactor(c: Ctx, userId: string): Promise<boolean | null> {
  try {
    const factor = await c.env.DB.prepare(
      `SELECT 1 AS active FROM human_totp_factors WHERE user_id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(userId)
      .first<{ active: number }>();
    return Boolean(factor?.active);
  } catch (err) {
    const deployed = isDeployedEnv((c.env as Bindings & { ENV?: string }).ENV);
    if (!deployed && isNoSuchTableError(err, "human_totp_factors")) {
      return false;
    }
    return null;
  }
}

async function linkAndIssue(
  c: Ctx,
  identityId: string,
  userId: string,
  workspaceId: string,
  status: 200 | 201 = 201,
  extra: Record<string, unknown> = {},
  isOwner = true,
  claimStillOwned?: () => Promise<boolean>,
) {
  const nowIso = new Date().toISOString();
  const orgStub = c.env.ORGANIZATION.getByName(`org:${workspaceId}`);
  const ensureClaimOwner = async () => !claimStillOwned || (await claimStillOwned());
  if (!(await ensureClaimOwner())) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  if (isOwner) {
    await c.env.DB.prepare(
      `INSERT INTO oauth_workspace_links (oauth_identity_id, linked_by_user_id, org_id, created_at)
       VALUES (?, ?, ?, ?) ON CONFLICT(oauth_identity_id, org_id) DO NOTHING`,
    )
      .bind(identityId, userId, workspaceId, nowIso)
      .run();
  }
  if (!(await ensureClaimOwner())) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  await c.env.DB.prepare("UPDATE oauth_identities SET last_login_at = ? WHERE id = ?")
    .bind(nowIso, identityId)
    .run();
  if (!(await ensureClaimOwner())) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  // `oauth_workspace_links_owner` trigger (0026) and OrganizationDO.issueOAuthHumanSession currently
  // require `created_by_user_id`; active non-owner members use the trusted member-checked RPC.
  const issued = isOwner
    ? await orgStub.issueOAuthHumanSession({
        orgId: workspaceId,
        userId,
        oauthIdentityId: identityId,
        ttlSeconds: OAUTH_SESSION_TTL_SECONDS,
      })
    : await orgStub.issueOtpHumanSession({
        orgId: workspaceId,
        userId,
        ttlSeconds: OAUTH_SESSION_TTL_SECONDS,
      });
  if (!(await ensureClaimOwner())) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  if (issued.decision !== "ALLOW" || !issued.token || !issued.sessionId) {
    return error(c, issued.reason || "SESSION_DENIED", 403);
  }
  const totpRequired = await hasActiveTotpFactor(c, userId);
  if (totpRequired === null) {
    return error(c, "TOTP_CHECK_FAILED", 503);
  }
  const familyId = crypto.randomUUID();
  if (!(await ensureClaimOwner())) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  await c.env.DB.prepare(`UPDATE human_sessions SET family_id = ? WHERE id = ? AND org_id = ?`)
    .bind(familyId, issued.sessionId, workspaceId)
    .run();
  const cookieIssued = await issueUnifiedCookieSession(c, {
    orgId: workspaceId,
    userId,
    familyId,
    totpPending: totpRequired,
  });
  if (!cookieIssued.ok) {
    return error(c, "SESSION_INVALID", 401);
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
  const bff = isBffRequest(c);
  c.header("cache-control", "no-store");
  return c.json(
    {
      ...extra,
      workspace_id: workspaceId,
      session_id: issued.sessionId,
      token: bff ? "" : issued.token,
      expires_at: issued.expiresAt,
      token_type: bff ? "Cookie" : "Bearer",
      ...(bff ? { auth_mode: "cookie" } : {}),
      totp_required: totpRequired,
    },
    status,
  );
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

  const auth = c.req.header("authorization") ?? "";
  let sourceOrgId: string;
  let userId: string;
  let familyId: string | null;
  let sourceBearerToken: string | null = null;
  let sourceHumanSessionId: string | null = null;
  let sourceCookieHash: string | null = null;
  let sourceTotpVerified: boolean;

  if (auth.trim().length > 0) {
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const headerOrg = c.req.header("x-org-id")?.trim();
    const fromOrg =
      typeof body.from_org_id === "string" ? body.from_org_id.trim() : (headerOrg ?? "");
    if (!/^hum_[0-9a-f]{64}$/.test(bearer) || !isId(fromOrg, "org")) {
      return error(c, "SESSION_INVALID", 401);
    }
    const sourceStub = c.env.ORGANIZATION.getByName(`org:${fromOrg}`);
    const verified = await sourceStub.verifyHumanSession({ orgId: fromOrg, token: bearer });
    if (verified.decision !== "ALLOW" || !verified.userId || !verified.sessionId) {
      if (verified.reason === "TOTP_CHECK_FAILED" || verified.reason === "STORAGE_ERROR") {
        return error(c, verified.reason, 503);
      }
      return error(
        c,
        verified.reason === "TOTP_REQUIRED" ? "TOTP_REQUIRED" : "SESSION_INVALID",
        401,
      );
    }
    sourceOrgId = fromOrg;
    userId = verified.userId;
    sourceBearerToken = bearer;
    sourceHumanSessionId = verified.sessionId;
    sourceTotpVerified = verified.totpVerified === true;
    const row = await c.env.DB.prepare(
      `SELECT family_id FROM human_sessions WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(verified.sessionId, fromOrg)
      .first<{ family_id: string | null }>();
    familyId = row?.family_id ?? null;
  } else {
    const cookieRes = await resolveActiveCookieSession(c, {
      allowTotpPending: false,
      requireCsrf: true,
    });
    if (!cookieRes.ok) {
      if (cookieRes.code === "CSRF_INVALID") return error(c, "CSRF_INVALID", 403);
      if (cookieRes.code === "TOTP_REQUIRED") return error(c, "TOTP_REQUIRED", 401);
      return error(c, "SESSION_INVALID", 401);
    }
    sourceOrgId = cookieRes.orgId;
    userId = cookieRes.userId;
    familyId = cookieRes.familyId;
    sourceCookieHash = cookieRes.sessionHash;
    const activeTotp = await hasActiveTotpFactor(c, userId);
    if (activeTotp === null) return error(c, "TOTP_CHECK_FAILED", 503);
    sourceTotpVerified = activeTotp;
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
    .bind(targetOrgId, userId, userId)
    .first<{ id: string }>();
  if (!target) {
    return error(c, "WORKSPACE_FORBIDDEN", 403);
  }

  const targetStub = c.env.ORGANIZATION.getByName(`org:${targetOrgId}`);
  const issued = await targetStub.issueHumanSession({
    orgId: targetOrgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: WORKSPACE_SWITCH_SESSION_TTL_SECONDS,
  });
  if (issued.decision !== "ALLOW" || !issued.token || !issued.sessionId) {
    return error(c, issued.reason || "SESSION_DENIED", 403);
  }

  const revokeMinted = async () => {
    await targetStub
      .revokeHumanSessionToken({ orgId: targetOrgId, token: issued.token! })
      .catch(() => null);
    await c.env.DB.prepare(
      `UPDATE human_sessions SET revoked_at = ?
       WHERE org_id = ? AND id = ? AND user_id = ? AND revoked_at IS NULL`,
    )
      .bind(new Date().toISOString(), targetOrgId, issued.sessionId, userId)
      .run()
      .catch(() => null);
  };

  // Re-verify the source session after minting in the target org to close TOCTOU revocation/TOTP races.
  let carryTotp = false;
  if (sourceBearerToken) {
    const sourceStub = c.env.ORGANIZATION.getByName(`org:${sourceOrgId}`);
    const recheck = await sourceStub.verifyHumanSession({
      orgId: sourceOrgId,
      token: sourceBearerToken,
    });
    if (recheck.decision !== "ALLOW" || recheck.userId !== userId) {
      await revokeMinted();
      if (recheck.reason === "TOTP_CHECK_FAILED" || recheck.reason === "STORAGE_ERROR") {
        return error(c, recheck.reason, 503);
      }
      return error(c, "SESSION_INVALID", 401);
    }
    carryTotp = sourceTotpVerified && recheck.totpVerified === true;
  } else if (sourceCookieHash) {
    const recheck = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM human_cookie_sessions WHERE session_id = ? AND revoked_at IS NULL LIMIT 1`,
    )
      .bind(sourceCookieHash)
      .first<{ ok: number }>();
    if (!recheck) {
      await revokeMinted();
      return error(c, "SESSION_INVALID", 401);
    }
    carryTotp = sourceTotpVerified;
  }

  if (carryTotp) {
    await targetStub.markHumanSessionTotpVerified({
      orgId: targetOrgId,
      sessionId: issued.sessionId,
      userId,
    });
  }

  const effectiveFamilyId = familyId ?? crypto.randomUUID();
  const socketsToCloseByOrg = new Map<string, Set<string>>();
  const addSocketToClose = (orgIdForSocket: string | null | undefined, sid: string | null) => {
    if (!orgIdForSocket || !sid || sid === issued.sessionId) return;
    let set = socketsToCloseByOrg.get(orgIdForSocket);
    if (!set) {
      set = new Set<string>();
      socketsToCloseByOrg.set(orgIdForSocket, set);
    }
    set.add(sid);
  };
  addSocketToClose(sourceOrgId, sourceHumanSessionId);
  addSocketToClose(sourceOrgId, sourceCookieHash);

  let bearerCookieHash: string | null = null;
  if (sourceBearerToken) {
    const rawReqCookie = extractCookieSessionToken(c.req.header("cookie"));
    if (rawReqCookie) {
      const candidateHash = await sha256Hex(rawReqCookie);
      const reqCookieRow = await c.env.DB.prepare(
        `SELECT session_id, org_id FROM human_cookie_sessions
         WHERE session_id = ? AND user_id = ? AND revoked_at IS NULL LIMIT 1`,
      )
        .bind(candidateHash, userId)
        .first<{ session_id: string; org_id: string }>()
        .catch(() => null);
      if (reqCookieRow) {
        bearerCookieHash = reqCookieRow.session_id;
        addSocketToClose(reqCookieRow.org_id, reqCookieRow.session_id);
      }
    }
  }
  if (familyId) {
    const [sibHumans, sibCookies] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, org_id FROM human_sessions
         WHERE family_id = ? AND org_id = ? AND id != ? AND revoked_at IS NULL`,
      )
        .bind(familyId, sourceOrgId, issued.sessionId)
        .all<{ id: string; org_id: string }>()
        .catch(() => ({ results: [] as { id: string; org_id: string }[] })),
      c.env.DB.prepare(
        `SELECT session_id, org_id FROM human_cookie_sessions
         WHERE family_id = ? AND revoked_at IS NULL`,
      )
        .bind(familyId)
        .all<{ session_id: string; org_id: string }>()
        .catch(() => ({ results: [] as { session_id: string; org_id: string }[] })),
    ]);
    for (const row of sibHumans.results ?? []) {
      addSocketToClose(row.org_id, row.id);
    }
    for (const row of sibCookies.results ?? []) {
      addSocketToClose(row.org_id, row.session_id);
    }
  }

  const cookieIssued = await issueUnifiedCookieSession(c, {
    orgId: targetOrgId,
    userId,
    familyId: effectiveFamilyId,
    totpPending: false,
    rotatedFromId: sourceCookieHash,
    rotatedFromOrgId: sourceOrgId,
  });
  if (!cookieIssued.ok) {
    await revokeMinted();
    return error(c, "SESSION_INVALID", 401);
  }

  const revokeNowIso = new Date().toISOString();
  const updateStmts: D1PreparedStatement[] = [
    c.env.DB.prepare(`UPDATE human_sessions SET family_id = ? WHERE id = ? AND org_id = ?`).bind(
      effectiveFamilyId,
      issued.sessionId,
      targetOrgId,
    ),
  ];
  if (sourceHumanSessionId) {
    updateStmts.push(
      c.env.DB.prepare(
        `UPDATE human_sessions SET family_id = COALESCE(family_id, ?), revoked_at = ?
         WHERE org_id = ? AND id = ? AND id != ? AND revoked_at IS NULL`,
      ).bind(effectiveFamilyId, revokeNowIso, sourceOrgId, sourceHumanSessionId, issued.sessionId),
    );
  }
  if (familyId) {
    updateStmts.push(
      c.env.DB.prepare(
        `UPDATE human_sessions SET revoked_at = ?
         WHERE family_id = ? AND org_id = ? AND id != ? AND revoked_at IS NULL`,
      ).bind(revokeNowIso, familyId, sourceOrgId, issued.sessionId),
      c.env.DB.prepare(
        `UPDATE human_cookie_sessions SET revoked_at = ?
         WHERE family_id = ? AND session_id != ? AND revoked_at IS NULL`,
      ).bind(revokeNowIso, familyId, cookieIssued.sessionHash),
    );
  }
  if (bearerCookieHash && bearerCookieHash !== cookieIssued.sessionHash) {
    updateStmts.push(
      c.env.DB.prepare(
        `UPDATE human_cookie_sessions SET revoked_at = ?
         WHERE session_id = ? AND revoked_at IS NULL`,
      ).bind(revokeNowIso, bearerCookieHash),
    );
  }
  await c.env.DB.batch(updateStmts);

  if (sourceBearerToken) {
    await c.env.ORGANIZATION.getByName(`org:${sourceOrgId}`)
      .revokeHumanSessionToken({ orgId: sourceOrgId, token: sourceBearerToken })
      .catch(() => null);
  }

  const roomNs = (c.env as unknown as { ROOM?: Env["ROOM"] }).ROOM;
  if (roomNs && typeof roomNs.getByName === "function" && socketsToCloseByOrg.size > 0) {
    const closes: Array<Promise<unknown>> = [];
    for (const [orgIdForClose, sessionIds] of socketsToCloseByOrg) {
      const ids = [...sessionIds].filter(
        (sid) => sid !== issued.sessionId && sid !== cookieIssued.sessionHash,
      );
      if (ids.length === 0) continue;
      const roomsRes = await c.env.DB.prepare(
        `SELECT id FROM rooms WHERE org_id = ? AND status = 'active' LIMIT 200`,
      )
        .bind(orgIdForClose)
        .all<{ id: string }>()
        .catch(() => ({ results: [] as { id: string }[] }));
      for (const room of roomsRes.results ?? []) {
        for (const sid of ids) {
          closes.push(
            roomNs
              .getByName(`room:${orgIdForClose}:${room.id}`)
              .revokeActorSockets({
                orgId: orgIdForClose,
                roomId: room.id,
                actorType: "human",
                sessionId: sid,
                excludeSessionId: cookieIssued.sessionHash,
                reason: "SESSION_REVOKED",
              })
              .catch(() => null),
          );
        }
      }
    }
    if (closes.length > 0) {
      await Promise.allSettled(closes);
    }
  }

  await recordSensitiveAuditIfEnabled(c.env, {
    orgId: targetOrgId,
    actorType: "human",
    actorId: userId,
    category: "auth.login",
    action: "oauth.workspace_switch",
    targetType: "session",
    targetId: issued.sessionId,
  });
  const bff = isBffRequest(c);
  c.header("cache-control", "no-store");
  return c.json(
    {
      workspace_id: targetOrgId,
      session_id: issued.sessionId,
      token: bff ? "" : issued.token,
      expires_at: issued.expiresAt,
      token_type: bff ? "Cookie" : "Bearer",
      ...(bff ? { auth_mode: "cookie" } : {}),
    },
    200,
  );
}

async function logoutHuman(c: Ctx) {
  if (await overRateLimit(c, "auth", "logout", 30)) {
    c.header("retry-after", "60");
    return error(c, "RATE_LIMITED", 429);
  }
  const cookieHeader = c.req.header("cookie");
  const auth = c.req.header("authorization") ?? "";
  const rawSessionCookie = extractCookieSessionToken(cookieHeader);
  const rawCsrfCookie = extractCsrfCookieToken(cookieHeader);
  const hasLegacyHumanCookie = Boolean(parseCookie(cookieHeader, LEGACY_HUMAN_SESSION_COOKIE_NAME));
  const hasAnyCookie = Boolean(rawSessionCookie || rawCsrfCookie || hasLegacyHumanCookie);

  if (hasAnyCookie && !auth.trim()) {
    if (
      !verifyCookieMutationOrigin(c.env, {
        origin: c.req.header("origin"),
        referer: c.req.header("referer"),
      })
    ) {
      return error(c, "CSRF_INVALID", 403);
    }
    if (rawSessionCookie || rawCsrfCookie) {
      const csrfHeader = c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf");
      if (!verifyDoubleSubmitCsrf(cookieHeader, csrfHeader)) {
        return error(c, "CSRF_INVALID", 403);
      }
      if (rawSessionCookie) {
        const hash = await sha256Hex(rawSessionCookie);
        const row = await c.env.DB.prepare(
          `SELECT csrf_token_hash FROM human_cookie_sessions WHERE session_id = ? AND revoked_at IS NULL LIMIT 1`,
        )
          .bind(hash)
          .first<{ csrf_token_hash: string }>();
        if (row) {
          const headerHash = await sha256Hex((csrfHeader ?? "").trim());
          if (!sameSecret(headerHash, row.csrf_token_hash)) {
            return error(c, "CSRF_INVALID", 403);
          }
        }
      }
    }
  }

  let familyId: string | null = null;
  let humanSessionId: string | null = null;
  let humanSessionOrgId: string | null = null;
  let cookieSessionHash: string | null = null;
  let cookieSessionOrgId: string | null = null;
  let userId: string | null = null;

  if (auth.trim()) {
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (/^hum_[0-9a-f]{64}$/.test(bearer)) {
      const row = await c.env.DB.prepare(
        `SELECT id, org_id, user_id, family_id FROM human_sessions WHERE token_hash = ? LIMIT 1`,
      )
        .bind(await sha256Hex(bearer))
        .first<{ id: string; org_id: string; user_id: string; family_id: string | null }>();
      if (row) {
        humanSessionId = row.id;
        humanSessionOrgId = row.org_id;
        userId = row.user_id;
        familyId = row.family_id ?? null;
      }
    }
  } else if (rawSessionCookie) {
    cookieSessionHash = await sha256Hex(rawSessionCookie);
    const row = await c.env.DB.prepare(
      `SELECT org_id, user_id, family_id FROM human_cookie_sessions WHERE session_id = ? LIMIT 1`,
    )
      .bind(cookieSessionHash)
      .first<{ org_id: string; user_id: string; family_id: string | null }>();
    if (row) {
      cookieSessionOrgId = row.org_id;
      userId = row.user_id;
      familyId = row.family_id ?? null;
    }
  }

  await revokeSessionFamily(c.env, {
    familyId,
    humanSessionId,
    humanSessionOrgId,
    cookieSessionHash,
    orgId: humanSessionOrgId ?? cookieSessionOrgId,
    userId,
  });

  c.header("cache-control", "no-store");
  for (const header of buildClearAllAuthCookies(
    c.env,
    c.req.url,
    c.req.header("x-forwarded-host"),
  )) {
    c.header("set-cookie", header, { append: true });
  }
  return c.json({ ok: true }, 200);
}

async function authHint(c: Ctx) {
  c.header("cache-control", "no-store");
  const resolved = await resolveActiveCookieSession(c, { allowTotpPending: true });
  return c.json({ signed_in: resolved.ok }, 200);
}

async function authMe(c: Ctx) {
  c.header("cache-control", "no-store");
  const auth = c.req.header("authorization") ?? "";
  let orgId: string;
  let userId: string;
  let expiresAt: string;
  let totpRequired: boolean;

  if (auth.trim()) {
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!/^hum_[0-9a-f]{64}$/.test(bearer)) return error(c, "SESSION_INVALID", 401);
    const row = await c.env.DB.prepare(
      `SELECT org_id, user_id FROM human_sessions WHERE token_hash = ? LIMIT 1`,
    )
      .bind(await sha256Hex(bearer))
      .first<{ org_id: string; user_id: string }>();
    if (!row) return error(c, "SESSION_INVALID", 401);
    const verified = await c.env.ORGANIZATION.getByName(`org:${row.org_id}`).verifyHumanSession({
      orgId: row.org_id,
      token: bearer,
      allowTotpPending: true,
    });
    if (verified.decision !== "ALLOW" || !verified.userId || !verified.expiresAt) {
      return error(c, "SESSION_INVALID", 401);
    }
    const activeTotp = await hasActiveTotpFactor(c, verified.userId);
    if (activeTotp === null) return error(c, "TOTP_CHECK_FAILED", 503);
    orgId = row.org_id;
    userId = verified.userId;
    expiresAt = verified.expiresAt;
    totpRequired = activeTotp && verified.totpVerified !== true;
  } else {
    const cookieRes = await resolveActiveCookieSession(c, { allowTotpPending: true });
    if (!cookieRes.ok) return error(c, "SESSION_INVALID", 401);
    if (cookieRes.totpPending) {
      return c.json({ authenticated: false, totp_required: true, org_id: cookieRes.orgId }, 200);
    }
    orgId = cookieRes.orgId;
    userId = cookieRes.userId;
    expiresAt = cookieRes.expiresAt;
    totpRequired = false;
  }

  const [userRow, oauthRow, emailRow, accessRow, workspacesList] = await Promise.all([
    c.env.DB.prepare(`SELECT id, display_name FROM human_users WHERE id = ? LIMIT 1`)
      .bind(userId)
      .first<{ id: string; display_name: string }>(),
    c.env.DB.prepare(
      `SELECT provider, email FROM oauth_identities WHERE user_id = ? ORDER BY last_login_at DESC LIMIT 1`,
    )
      .bind(userId)
      .first<{ provider: "google" | "github"; email: string }>()
      .catch(() => null),
    c.env.DB.prepare(`SELECT email FROM email_verified_identities WHERE user_id = ? LIMIT 1`)
      .bind(userId)
      .first<{ email: string }>()
      .catch(() => null),
    c.env.DB.prepare(
      `SELECT email FROM human_identities WHERE user_id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(userId)
      .first<{ email: string }>()
      .catch(() => null),
    ownedWorkspaces(c, userId),
  ]);
  if (!userRow) return error(c, "SESSION_INVALID", 401);

  return c.json(
    {
      org_id: orgId,
      expires_at: expiresAt,
      totp_required: totpRequired,
      user: {
        id: userRow.id,
        email: oauthRow?.email ?? emailRow?.email ?? accessRow?.email ?? "",
        display_name: userRow.display_name,
        provider: oauthRow?.provider ?? "email",
      },
      workspaces: workspacesList.map((w) => ({
        id: w.id,
        name: w.name,
        slug: slugifyWorkspace(w.name) || w.id,
        status: w.status,
        role: w.role === "owner" ? "owner" : w.role === "admin" ? "admin" : "member",
      })),
    },
    200,
  );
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
  const member = await c.env.DB.prepare(
    `SELECT o.id, o.created_by_user_id FROM organizations o
     WHERE o.id = ? AND o.status = 'active'
       AND (o.created_by_user_id = ? OR EXISTS (
         SELECT 1 FROM organization_human_memberships m
         WHERE m.org_id = o.id AND m.user_id = ? AND m.status = 'active'
       ))
     LIMIT 1`,
  )
    .bind(workspaceId, pending.user_id, pending.user_id)
    .first<{ id: string; created_by_user_id: string }>();
  if (!member) return error(c, "WORKSPACE_FORBIDDEN", 403);
  const claimId = await claimPending(c, pending);
  if (!claimId || !(await ownsPendingClaim(c, pending, claimId))) {
    return error(c, "OAUTH_SESSION_REQUIRED", 401);
  }
  const issued = await linkAndIssue(
    c,
    pending.oauth_identity_id,
    pending.user_id,
    workspaceId,
    201,
    {},
    member.created_by_user_id === pending.user_id,
    () => ownsPendingClaim(c, pending, claimId),
  );
  if (!(await consumePending(c, pending, claimId))) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  return issued;
}

async function buildLegalConsentStmts(
  c: Ctx,
  opts: {
    userId: string;
    orgId: string;
    source: string;
    body: Record<string, unknown> | null;
    nowIso: string;
  },
): Promise<D1PreparedStatement[]> {
  const termsVersion =
    typeof opts.body?.terms_version === "string" && opts.body.terms_version.trim()
      ? opts.body.terms_version.trim().slice(0, 64)
      : DEFAULT_LEGAL_VERSION;
  const privacyVersion =
    typeof opts.body?.privacy_version === "string" && opts.body.privacy_version.trim()
      ? opts.body.privacy_version.trim().slice(0, 64)
      : DEFAULT_LEGAL_VERSION;
  const ip = clientIp(c);
  const ipHash = ip && ip !== "unknown" ? await sha256Hex(ip) : null;
  const consentId = `ulc_${crypto.randomUUID().replaceAll("-", "")}`;
  return [
    c.env.DB.prepare(
      `INSERT INTO user_legal_consents
         (id, user_id, org_id, terms_version, privacy_version, source, ip_hash, accepted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      consentId,
      opts.userId,
      opts.orgId,
      termsVersion,
      privacyVersion,
      opts.source,
      ipHash,
      opts.nowIso,
    ),
    c.env.DB.prepare(
      `UPDATE human_users
       SET terms_version = ?, privacy_version = ?, consented_at = ?
       WHERE id = ?`,
    ).bind(termsVersion, privacyVersion, opts.nowIso, opts.userId),
  ];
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
  const source = typeof body?.source === "string" ? body.source.trim().slice(0, 64) : "";
  const termsAccepted = body?.terms_accepted === true;
  const [createdCount, workspaceEntitlement, firstWsRow] = await Promise.all([
    countCreatedWorkspaces(c.env.DB, pending.user_id),
    resolveWorkspaceEntitlementForUser(c.env.DB, pending.user_id),
    c.env.DB.prepare(`SELECT 1 AS ok FROM platform_first_workspaces WHERE user_id = ? LIMIT 1`)
      .bind(pending.user_id)
      .first<{ ok: number }>(),
  ]);
  const { tier: currentPlan, maxWorkspaces } = workspaceEntitlement;
  if (createdCount >= maxWorkspaces) {
    const recommendedPlan = recommendedPlanFor(currentPlan, "workspaces");
    return planLimitResponse(c, {
      resource: "workspaces",
      current: createdCount,
      limit: maxWorkspaces,
      current_plan: currentPlan,
      recommended_plan: recommendedPlan,
      upgrade_url: upgradeUrlFor(recommendedPlan, "workspaces"),
    });
  }
  if ((createdCount === 0 || source === "signup") && !termsAccepted) {
    return error(c, "TERMS_REQUIRED", 400);
  }
  const claimId = await claimPending(c, pending);
  if (!claimId || !(await ownsPendingClaim(c, pending, claimId))) {
    return error(c, "OAUTH_SESSION_REQUIRED", 401);
  }
  const useFirstWorkspaceGuard = maxWorkspaces === 1 || (!firstWsRow && createdCount === 0);
  let orgId: string;
  try {
    const org = await new FoundationStore(c.env.DB).createOrganization(
      { name, createdByUserId: pending.user_id },
      useFirstWorkspaceGuard,
    );
    orgId = org.id;
  } catch {
    await releasePendingClaim(c, pending, claimId);
    return error(c, "WORKSPACE_EXISTS", 409);
  }
  const nowIso = new Date().toISOString();
  const postCreateStmts: D1PreparedStatement[] = [];
  const rawRef =
    typeof body?.ref_code === "string"
      ? body.ref_code.trim()
      : typeof body?.ref === "string"
        ? body.ref.trim()
        : "";
  const refCode = REF_CODE_RE.test(rawRef) ? rawRef : null;
  if (createdCount === 0 && refCode) {
    postCreateStmts.push(
      c.env.DB.prepare(
        `UPDATE organizations SET referred_by_code = ? WHERE id = ? AND referred_by_code IS NULL`,
      ).bind(refCode, orgId),
    );
    const refRow = await c.env.DB.prepare(
      `SELECT rc.code, rc.owner_org_id, rc.owner_user_id, o.created_by_user_id AS owner_org_creator
       FROM w7_referral_codes rc
       LEFT JOIN organizations o ON o.id = rc.owner_org_id
       WHERE rc.code = ? AND rc.status = 'active'
       LIMIT 1`,
    )
      .bind(refCode)
      .first<{
        code: string;
        owner_org_id: string;
        owner_user_id: string;
        owner_org_creator: string | null;
      }>()
      .catch((err) => {
        if (isNoSuchTableError(err, "w7_referral_codes")) return null;
        throw err;
      });
    if (
      refRow &&
      refRow.owner_user_id !== pending.user_id &&
      refRow.owner_org_creator !== pending.user_id &&
      refRow.owner_org_id !== orgId
    ) {
      const attrId = `ref_${crypto.randomUUID().replaceAll("-", "")}`;
      postCreateStmts.push(
        c.env.DB.prepare(
          `INSERT OR IGNORE INTO w7_referral_attributions
             (id, code, referred_org_id, stage, reward_note, payout_status, created_at, updated_at)
           VALUES (?, ?, ?, 'signed_up', '', 'recorded_only', ?, ?)`,
        ).bind(attrId, refRow.code, orgId, nowIso, nowIso),
      );
    }
  }
  if (termsAccepted) {
    postCreateStmts.push(
      ...(await buildLegalConsentStmts(c, {
        userId: pending.user_id,
        orgId,
        source: source || "signup",
        body,
        nowIso,
      })),
    );
  }
  if (postCreateStmts.length > 0) {
    if (!(await ownsPendingClaim(c, pending, claimId))) {
      return error(c, "OAUTH_SESSION_REQUIRED", 401);
    }
    try {
      await c.env.DB.batch(postCreateStmts);
    } catch (err) {
      await releasePendingClaim(c, pending, claimId);
      throw err;
    }
  }
  if (!(await consumePending(c, pending, claimId))) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  if (
    createdCount === 0 &&
    isUltraFlagEnabled(c.env, "W8_SYSTEM_EMAILS_ENABLED") &&
    c.env.DOMAIN_EVENTS?.send &&
    pending.email
  ) {
    const displayName = pending.profile_name || pending.email.split("@")[0] || "there";
    const webOrigin = (configuredOrigin(c.env) ?? DEFAULT_WEB_ORIGIN).replace(/\/+$/, "");
    await c.env.DOMAIN_EVENTS.send({
      kind: "v12_system_email",
      org_id: orgId,
      template_code: "welcome",
      to_email: pending.email,
      locale: "en",
      idempotency_key: `welcome:${orgId}`,
      vars: {
        org_name: name,
        display_name: displayName,
        console_url: `${webOrigin}/app`,
        action_url: `${webOrigin}/app`,
      },
    }).catch(() => undefined);
  }
  return linkAndIssue(c, pending.oauth_identity_id, pending.user_id, orgId, 201, {
    workspace: { id: orgId, name },
  });
}

async function acceptInvite(c: Ctx) {
  const provider = asProvider(c.req.param("provider"));
  if (!provider || !oauthEnabled(c.env)) return error(c, "OAUTH_DISABLED", 404);
  if (await overRateLimit(c, provider, "accept-invite", 10)) {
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
  if (pending.link_required || !pending.user_id || !pending.oauth_identity_id) {
    return error(c, "LINK_REQUIRED", 409);
  }
  const body = parseBodyObject(rawRes.raw);
  const inviteToken = typeof body?.invite_token === "string" ? body.invite_token.trim() : "";
  if (!inviteToken || inviteToken.length > 256) {
    return error(c, "INVALID_INPUT", 400);
  }
  const source =
    typeof body?.source === "string" && body.source.trim()
      ? body.source.trim().slice(0, 64)
      : "invite";
  const termsAccepted = body?.terms_accepted === true;

  const claimId = await claimPending(c, pending);
  if (!claimId || !(await ownsPendingClaim(c, pending, claimId))) {
    return error(c, "OAUTH_SESSION_REQUIRED", 401);
  }
  // The claim owner token is required to consume this login after the invite mutation.
  let result: Awaited<ReturnType<typeof acceptInviteForVerifiedUser>>;
  try {
    result = await acceptInviteForVerifiedUser(c.env, {
      rawToken: inviteToken,
      userId: pending.user_id,
      verifiedEmail: pending.email,
      requestId: c.get("requestId"),
      pendingClaim: { tokenDigest: pending.token_digest, claimId },
    });
  } catch (err) {
    await releasePendingClaim(c, pending, claimId);
    throw err;
  }
  if (!result.ok) {
    await releasePendingClaim(c, pending, claimId);
    c.header("cache-control", "no-store");
    return c.json(result.body, result.status);
  }
  if (termsAccepted) {
    if (!(await ownsPendingClaim(c, pending, claimId))) {
      return error(c, "OAUTH_SESSION_REQUIRED", 401);
    }
    const consentStmts = await buildLegalConsentStmts(c, {
      userId: pending.user_id,
      orgId: result.orgId,
      source,
      body,
      nowIso: new Date().toISOString(),
    });
    await c.env.DB.batch(consentStmts);
  }
  if (!(await consumePending(c, pending, claimId))) {
    return error(c, "OAUTH_SESSION_REQUIRED", 401);
  }
  return linkAndIssue(
    c,
    pending.oauth_identity_id,
    pending.user_id,
    result.orgId,
    200,
    { workspace: { id: result.orgId, name: result.orgName }, role: result.role },
    result.isPrimaryOwner,
  );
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
  let userId: string;
  if (auth.trim()) {
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!/^hum_[0-9a-f]{64}$/.test(bearer)) return error(c, "SESSION_REQUIRED", 401);
    const verified = await c.env.ORGANIZATION.getByName(`org:${workspaceId}`).verifyHumanSession({
      orgId: workspaceId,
      token: bearer,
    });
    if (verified.decision !== "ALLOW" || !verified.userId) return error(c, "SESSION_REQUIRED", 401);
    userId = verified.userId;
  } else {
    const cookieRes = await resolveActiveCookieSession(c, {
      allowTotpPending: false,
      requireCsrf: true,
    });
    if (!cookieRes.ok) {
      return cookieRes.code === "CSRF_INVALID"
        ? error(c, "CSRF_INVALID", 403)
        : error(c, "SESSION_REQUIRED", 401);
    }
    userId = cookieRes.userId;
  }
  if (pending.user_id && pending.user_id !== userId) return error(c, "IDENTITY_CONFLICT", 409);
  const member = await c.env.DB.prepare(
    `SELECT o.id, o.created_by_user_id FROM organizations o
     WHERE o.id = ? AND o.status = 'active'
       AND (o.created_by_user_id = ? OR EXISTS (
         SELECT 1 FROM organization_human_memberships m
         WHERE m.org_id = o.id AND m.user_id = ? AND m.status = 'active'
       ))
     LIMIT 1`,
  )
    .bind(workspaceId, userId, userId)
    .first<{ id: string; created_by_user_id: string }>();
  if (!member) return error(c, "WORKSPACE_FORBIDDEN", 403);
  const claimId = await claimPending(c, pending);
  if (!claimId || !(await ownsPendingClaim(c, pending, claimId))) {
    return error(c, "OAUTH_SESSION_REQUIRED", 401);
  }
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
      await releasePendingClaim(c, pending, claimId);
      return error(c, "IDENTITY_CONFLICT", 409);
    }
  }
  if (!(await consumePending(c, pending, claimId))) return error(c, "OAUTH_SESSION_REQUIRED", 401);
  return linkAndIssue(
    c,
    identityId,
    userId,
    workspaceId,
    201,
    { linked: true },
    member.created_by_user_id === userId,
  );
}

function clientIp(c: Ctx): string {
  const deployed = isDeployedEnv((c.env as Bindings & { ENV?: string }).ENV);
  const forwarded = deployed
    ? c.req.header("cf-connecting-ip") || "unknown"
    : c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "unknown";
  return forwarded.split(",", 1)[0]?.trim() || "unknown";
}

async function overRateLimit(
  c: Ctx,
  namespace: string,
  phase: string,
  cap: number,
): Promise<boolean> {
  const key = await digest(`oauth:${phase}:${namespace}:${clientIp(c)}`);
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
  const verifiedEmail = await db
    .prepare(`SELECT user_id FROM email_verified_identities WHERE lower(email) = lower(?) LIMIT 1`)
    .bind(profile.email)
    .first<{ user_id: string }>();
  const identityId = `oauth_${crypto.randomUUID().replaceAll("-", "")}`;
  const now = new Date().toISOString();
  if (verifiedEmail?.user_id) {
    await db
      .prepare(
        `INSERT INTO oauth_identities
          (id, provider, provider_subject, user_id, email, profile_name, created_at, last_login_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        identityId,
        provider,
        profile.subject,
        verifiedEmail.user_id,
        profile.email,
        profile.name,
        now,
        now,
      )
      .run();
    return { kind: "linked", identityId, userId: verifiedEmail.user_id };
  }
  const userId = createId("usr");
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
function oauthCookiePath(c: Ctx): string {
  return isBffRequest(c) ? "/api/oauth" : COOKIE_PATH;
}
function cookie(c: Ctx, name: string, value: string, maxAge: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=${oauthCookiePath(c)}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}
function clearCookie(c: Ctx, name: string): string {
  return `${name}=; Path=${oauthCookiePath(c)}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}
function error(c: Ctx, code: string, status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 502 | 503) {
  return c.json(
    { error: { code, message: "OAuth request rejected.", request_id: c.get("requestId") } },
    status,
  );
}
