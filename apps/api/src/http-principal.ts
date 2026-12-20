import { isId, sameSecret, sha256Hex } from "@ai-company/domain";
import { isGatewayBearerToken, resolveGatewayPrincipal } from "./gateway-auth";
import { configuredOrigin } from "./http-guard";
import {
  isDpopTaskTokenAuthorization,
  tryResolveDpopTaskTokenPrincipal,
  type DpopTaskTokenBinding,
} from "./v10-protocol-mesh";

const LOCAL_DEV_ENVS = new Set(["local", "test", "development", "vitest"]);

/**
 * Returns true whenever ENV is unset, blank, or outside the explicit local/test allowlist.
 * Only "local", "test", "development", and "vitest" are treated as non-deployed.
 */
export function isDeployedEnv(envValue: unknown): boolean {
  const normalized = typeof envValue === "string" ? envValue.trim().toLowerCase() : "";
  return !LOCAL_DEV_ENVS.has(normalized);
}

/**
 * Enforces Origin === WEB_ORIGIN (or matching Referer origin when Origin is absent) on
 * cookie-authenticated mutations. Rejects absent Origin+Referer whenever WEB_ORIGIN is configured
 * or ENV is deployed (including unset or blank).
 */
export function verifyCookieMutationOrigin(
  env: Env,
  headers: { origin?: string | null; referer?: string | null },
): boolean {
  const webOrigin = configuredOrigin(env);
  const rawOrigin = typeof headers.origin === "string" ? headers.origin.trim() : "";
  if (rawOrigin.length > 0) {
    return webOrigin !== null && rawOrigin === webOrigin;
  }
  const rawReferer = typeof headers.referer === "string" ? headers.referer.trim() : "";
  if (rawReferer.length > 0) {
    if (webOrigin === null) {
      return false;
    }
    try {
      return new URL(rawReferer).origin === webOrigin;
    } catch {
      return false;
    }
  }
  if (webOrigin !== null) {
    return false;
  }
  return !isDeployedEnv((env as unknown as { ENV?: unknown }).ENV);
}

export const COOKIE_SESSION_NAME = "__Host-kumiro_session";
export const CSRF_COOKIE_NAME = "__Host-kumiro_csrf";
export const SIGNED_IN_HINT_COOKIE_NAME = "kumiro_signed_in";
export const LEGACY_HUMAN_SESSION_COOKIE_NAME = "kumiro_human_session";
const LEGACY_COOKIE_SESSION_NAME = "kumiro_session";
const LEGACY_CSRF_COOKIE_NAME = "kumiro_csrf";
export const COOKIE_SESSION_PENDING_PREFIX = "cses_pending_";
export const COOKIE_SESSION_MAX_AGE_MS = 7 * 86_400 * 1000;

function extractCookieValue(cookieHeader: string | null | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    if (!raw) return null;
    try {
      const decoded = decodeURIComponent(raw);
      return decoded.length > 0 ? decoded : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Extracts only the __Host-kumiro_session cookie value (legacy kumiro_session fallback removed, L3). */
export function extractCookieSessionToken(cookieHeader: string | null | undefined): string | null {
  return extractCookieValue(cookieHeader, COOKIE_SESSION_NAME);
}

/** Extracts only the __Host-kumiro_csrf cookie value (legacy kumiro_csrf fallback removed, L3). */
export function extractCsrfCookieToken(cookieHeader: string | null | undefined): string | null {
  return extractCookieValue(cookieHeader, CSRF_COOKIE_NAME);
}

function isKumiroDevHost(value: string | null | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return false;
  let hostname = trimmed;
  if (trimmed.includes("://")) {
    try {
      hostname = new URL(trimmed).hostname.toLowerCase();
    } catch {
      return false;
    }
  } else {
    const colon = hostname.lastIndexOf(":");
    if (colon > 0 && /^\d+$/.test(hostname.slice(colon + 1))) {
      hostname = hostname.slice(0, colon);
    }
  }
  return hostname === "kumiro.dev" || hostname.endsWith(".kumiro.dev");
}

function shouldScopeHintCookieToKumiroDomain(
  env: Env,
  requestUrl?: string,
  forwardedHost?: string | null,
): boolean {
  return (
    isKumiroDevHost(forwardedHost) ||
    isKumiroDevHost(requestUrl) ||
    isKumiroDevHost(configuredOrigin(env))
  );
}

/** Builds the non-sensitive `kumiro_signed_in=1` cookie shared across `.kumiro.dev` (contains no token). */
export function buildSignedInHintCookie(
  env: Env,
  maxAgeSec: number,
  requestUrl?: string,
  forwardedHost?: string | null,
): string | null {
  if (!shouldScopeHintCookieToKumiroDomain(env, requestUrl, forwardedHost)) {
    return null;
  }
  return `${SIGNED_IN_HINT_COOKIE_NAME}=1; Domain=.kumiro.dev; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
}

/** Builds Set-Cookie headers that expire all active and legacy Kumiro session/CSRF/hint cookies. */
export function buildClearAllAuthCookies(
  env: Env,
  requestUrl?: string,
  forwardedHost?: string | null,
): string[] {
  const cookies = [
    `${COOKIE_SESSION_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
    `${CSRF_COOKIE_NAME}=; Secure; SameSite=Lax; Path=/; Max-Age=0`,
    `${LEGACY_COOKIE_SESSION_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
    `${LEGACY_CSRF_COOKIE_NAME}=; Secure; SameSite=Lax; Path=/; Max-Age=0`,
    `${LEGACY_HUMAN_SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
    `${SIGNED_IN_HINT_COOKIE_NAME}=; Secure; SameSite=Lax; Path=/; Max-Age=0`,
  ];
  if (shouldScopeHintCookieToKumiroDomain(env, requestUrl, forwardedHost)) {
    cookies.push(
      `${SIGNED_IN_HINT_COOKIE_NAME}=; Domain=.kumiro.dev; Secure; SameSite=Lax; Path=/; Max-Age=0`,
    );
  }
  return cookies;
}

/**
 * Revokes all `human_sessions` and `human_cookie_sessions` sharing `familyId` (plus any explicit
 * `humanSessionId` / `cookieSessionHash` when a legacy row has `family_id IS NULL`), and best-effort
 * closes open RoomDO sockets for affected human sessions.
 */
export async function revokeSessionFamily(
  env: Env,
  opts: {
    familyId?: string | null;
    humanSessionId?: string | null;
    humanSessionOrgId?: string | null;
    cookieSessionHash?: string | null;
    orgId?: string | null;
    userId?: string | null;
    reason?: string;
    nowIso?: string;
  },
): Promise<void> {
  if (!env?.DB) return;
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const reason = opts.reason ?? "SESSION_REVOKED";
  const affected = new Map<string, { orgId: string; userId: string }>();
  if (opts.familyId) {
    const [familyRows, cookieFamilyRows] = await Promise.all([
      env.DB.prepare(
        `SELECT id, org_id, user_id FROM human_sessions WHERE family_id = ? AND revoked_at IS NULL`,
      )
        .bind(opts.familyId)
        .all<{ id: string; org_id: string; user_id: string }>()
        .catch(() => ({ results: [] as { id: string; org_id: string; user_id: string }[] })),
      env.DB.prepare(
        `SELECT session_id, org_id, user_id FROM human_cookie_sessions WHERE family_id = ? ORDER BY created_at DESC LIMIT 100`,
      )
        .bind(opts.familyId)
        .all<{ session_id: string; org_id: string; user_id: string }>()
        .catch(() => ({
          results: [] as { session_id: string; org_id: string; user_id: string }[],
        })),
    ]);
    for (const row of familyRows.results ?? []) {
      if (row.org_id) {
        affected.set(row.id, { orgId: row.org_id, userId: row.user_id });
      }
    }
    for (const row of cookieFamilyRows.results ?? []) {
      if (row.org_id) {
        affected.set(row.session_id, { orgId: row.org_id, userId: row.user_id });
      }
    }
  }
  const explicitOrgId = opts.orgId ?? opts.humanSessionOrgId ?? null;
  if (opts.humanSessionId && (opts.humanSessionOrgId ?? explicitOrgId)) {
    affected.set(opts.humanSessionId, {
      orgId: (opts.humanSessionOrgId ?? explicitOrgId)!,
      userId: opts.userId ?? "",
    });
  }
  if (opts.cookieSessionHash && !affected.has(opts.cookieSessionHash)) {
    if (explicitOrgId) {
      affected.set(opts.cookieSessionHash, {
        orgId: explicitOrgId,
        userId: opts.userId ?? "",
      });
    } else {
      const cookieRow = await env.DB.prepare(
        `SELECT org_id, user_id FROM human_cookie_sessions WHERE session_id = ? LIMIT 1`,
      )
        .bind(opts.cookieSessionHash)
        .first<{ org_id: string; user_id: string }>()
        .catch(() => null);
      if (cookieRow?.org_id) {
        affected.set(opts.cookieSessionHash, {
          orgId: cookieRow.org_id,
          userId: cookieRow.user_id,
        });
      }
    }
  }

  const stmts: D1PreparedStatement[] = [];
  if (opts.familyId) {
    stmts.push(
      env.DB.prepare(
        `UPDATE human_sessions SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL`,
      ).bind(nowIso, opts.familyId),
      env.DB.prepare(
        `UPDATE human_cookie_sessions SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL`,
      ).bind(nowIso, opts.familyId),
    );
  }
  if (opts.humanSessionId) {
    stmts.push(
      env.DB.prepare(
        `UPDATE human_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`,
      ).bind(nowIso, opts.humanSessionId),
    );
  }
  if (opts.cookieSessionHash) {
    stmts.push(
      env.DB.prepare(
        `UPDATE human_cookie_sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL`,
      ).bind(nowIso, opts.cookieSessionHash),
    );
  }
  if (stmts.length > 0) {
    await env.DB.batch(stmts);
  }

  const roomNs = (env as unknown as { ROOM?: Env["ROOM"] }).ROOM;
  if (roomNs && typeof roomNs.getByName === "function" && affected.size > 0) {
    const byOrg = new Map<string, Set<string>>();
    for (const [sessionId, info] of affected) {
      let set = byOrg.get(info.orgId);
      if (!set) {
        set = new Set<string>();
        byOrg.set(info.orgId, set);
      }
      set.add(sessionId);
    }
    const closes: Array<Promise<unknown>> = [];
    for (const [orgId, sessionIds] of byOrg) {
      const roomsRes = await env.DB.prepare(
        `SELECT id FROM rooms WHERE org_id = ? AND status = 'active' LIMIT 200`,
      )
        .bind(orgId)
        .all<{ id: string }>()
        .catch(() => ({ results: [] as { id: string }[] }));
      for (const room of roomsRes.results ?? []) {
        for (const sessionId of sessionIds) {
          closes.push(
            roomNs
              .getByName(`room:${orgId}:${room.id}`)
              .revokeActorSockets({
                orgId,
                roomId: room.id,
                actorType: "human",
                sessionId,
                reason,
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
}

/** Performs constant-time double-submit CSRF verification comparing CSRF cookie and header. */
export function verifyDoubleSubmitCsrf(
  cookieHeader: string | null | undefined,
  headerToken: string | null | undefined,
): boolean {
  const cookieCsrf = extractCsrfCookieToken(cookieHeader);
  const supplied = typeof headerToken === "string" ? headerToken.trim() : "";
  if (!cookieCsrf || !supplied) {
    return false;
  }
  return sameSecret(cookieCsrf, supplied);
}

export interface HttpCookieContext {
  cookieHeader?: string;
  method?: string;
  csrfHeader?: string;
  origin?: string;
  referer?: string;
  allowTotpPending?: boolean;
  request?: Request;
  roomId?: string;
}

export interface ResolvedHttpPrincipal {
  decision: "ALLOW" | "DENY";
  reason: string;
  actorType: "human" | "employee" | null;
  actorId: string | null;
}

export interface ResolvedHttpPrincipalDetails extends ResolvedHttpPrincipal {
  tokenRecordId: string | null;
  verifiedOrgId: string | null;
  sessionExpiresAtMs?: number | null;
  effectivePermissions?: Set<string>;
  dpopBinding?: DpopTaskTokenBinding;
  tokenRoomId?: string | null;
}

const REQUEST_PRINCIPAL_CACHE = new WeakMap<
  Request,
  Map<string, Promise<ResolvedHttpPrincipalDetails>>
>();

async function resolveHumanCookieSessionInternal(
  env: Env,
  orgId: string,
  cookieCtx?: HttpCookieContext,
): Promise<ResolvedHttpPrincipalDetails> {
  if ((env as unknown as Record<string, unknown>).W1_SECURITY_HARDENING_ENABLED !== "1") {
    return {
      decision: "DENY",
      reason: "SESSION_INVALID",
      actorType: null,
      actorId: null,
      tokenRecordId: null,
      verifiedOrgId: null,
    };
  }
  const sessionToken = extractCookieSessionToken(cookieCtx?.cookieHeader);
  if (!sessionToken || !env?.DB || !orgId) {
    return {
      decision: "DENY",
      reason: "SESSION_INVALID",
      actorType: null,
      actorId: null,
      tokenRecordId: null,
      verifiedOrgId: null,
    };
  }
  const sessionTokenHash = await sha256Hex(sessionToken);
  const row = await env.DB.prepare(
    `SELECT session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at, family_id
     FROM human_cookie_sessions
     WHERE session_id = ? AND org_id = ?
     LIMIT 1`,
  )
    .bind(sessionTokenHash, orgId)
    .first<{
      session_id: string;
      org_id: string;
      user_id: string;
      csrf_token_hash: string;
      created_at: string;
      revoked_at: string | null;
      family_id: string | null;
    }>();

  if (!row || row.revoked_at) {
    if (row?.revoked_at) {
      await revokeSessionFamily(env, {
        userId: row.user_id,
        familyId: row.family_id ?? null,
        cookieSessionHash: row.session_id,
        orgId: row.org_id,
        reason: "SESSION_REPLAY",
      });
    }
    return {
      decision: "DENY",
      reason: "SESSION_INVALID",
      actorType: null,
      actorId: null,
      tokenRecordId: null,
      verifiedOrgId: null,
    };
  }
  const createdMs = Date.parse(row.created_at);
  if (!Number.isFinite(createdMs) || Date.now() - createdMs > COOKIE_SESSION_MAX_AGE_MS) {
    return {
      decision: "DENY",
      reason: "SESSION_INVALID",
      actorType: null,
      actorId: null,
      tokenRecordId: null,
      verifiedOrgId: null,
    };
  }

  const method = (cookieCtx?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const req = cookieCtx?.request;
    const originHeader = cookieCtx?.origin ?? req?.headers.get("origin");
    const refererHeader = cookieCtx?.referer ?? req?.headers.get("referer");
    if (!verifyCookieMutationOrigin(env, { origin: originHeader, referer: refererHeader })) {
      return {
        decision: "DENY",
        reason: "CSRF_INVALID",
        actorType: null,
        actorId: null,
        tokenRecordId: row.session_id,
        verifiedOrgId: row.org_id,
      };
    }
    if (!verifyDoubleSubmitCsrf(cookieCtx?.cookieHeader, cookieCtx?.csrfHeader)) {
      return {
        decision: "DENY",
        reason: "CSRF_INVALID",
        actorType: null,
        actorId: null,
        tokenRecordId: row.session_id,
        verifiedOrgId: row.org_id,
      };
    }
    const headerHash = await sha256Hex((cookieCtx?.csrfHeader ?? "").trim());
    if (!sameSecret(headerHash, row.csrf_token_hash)) {
      return {
        decision: "DENY",
        reason: "CSRF_INVALID",
        actorType: null,
        actorId: null,
        tokenRecordId: row.session_id,
        verifiedOrgId: row.org_id,
      };
    }
  }

  if (
    sessionToken.startsWith(COOKIE_SESSION_PENDING_PREFIX) &&
    cookieCtx?.allowTotpPending !== true
  ) {
    return {
      decision: "DENY",
      reason: "TOTP_REQUIRED",
      actorType: null,
      actorId: null,
      tokenRecordId: row.session_id,
      verifiedOrgId: row.org_id,
    };
  }

  const [membership, orgRow] = await Promise.all([
    env.DB.prepare(
      `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(orgId, row.user_id)
      .first<{ status: string }>(),
    env.DB.prepare(`SELECT status, created_by_user_id FROM organizations WHERE id = ? LIMIT 1`)
      .bind(orgId)
      .first<{ status: string; created_by_user_id: string }>(),
  ]);
  if (orgRow?.status !== "active") {
    return {
      decision: "DENY",
      reason: "SESSION_INVALID",
      actorType: null,
      actorId: null,
      tokenRecordId: null,
      verifiedOrgId: null,
    };
  }
  const activeMember = membership
    ? membership.status === "active"
    : orgRow.created_by_user_id === row.user_id;
  if (!activeMember) {
    return {
      decision: "DENY",
      reason: "SESSION_INVALID",
      actorType: null,
      actorId: null,
      tokenRecordId: null,
      verifiedOrgId: null,
    };
  }

  return {
    decision: "ALLOW",
    reason: "ALLOWED",
    actorType: "human",
    actorId: row.user_id,
    tokenRecordId: row.session_id,
    verifiedOrgId: row.org_id,
    sessionExpiresAtMs: createdMs + COOKIE_SESSION_MAX_AGE_MS,
  };
}

/** Verifies an HttpOnly __Host-kumiro_session cookie and (on mutating methods) double-submit CSRF + csrf_token_hash. */
export async function resolveHumanCookieSession(
  env: Env,
  orgId: string,
  cookieCtx?: HttpCookieContext,
): Promise<{
  decision: "ALLOW" | "DENY";
  reason: string;
  actorType: "human" | null;
  actorId: string | null;
}> {
  const res = await resolveHumanCookieSessionInternal(env, orgId, cookieCtx);
  return {
    decision: res.decision,
    reason: res.reason,
    actorType: res.actorType === "human" ? "human" : null,
    actorId: res.actorId,
  };
}

/**
 * Resolves the HTTP principal with single-pass WeakMap<Request, ...> memoization
 * and exposes session/token record metadata for zero-duplicate rate-limit reuse.
 */
export async function resolveHttpPrincipalDetails(
  env: Env,
  orgId: string,
  authorization: string | undefined,
  employeeId: string | undefined,
  scope: string,
  cookieCtx?: HttpCookieContext | Request,
  request?: Request,
): Promise<ResolvedHttpPrincipalDetails> {
  const req = request ?? (cookieCtx instanceof Request ? cookieCtx : cookieCtx?.request);

  if (isDpopTaskTokenAuthorization(authorization)) {
    if (!req) {
      return {
        decision: "DENY",
        reason: "DPOP_PROOF_INVALID",
        actorType: null,
        actorId: null,
        tokenRecordId: null,
        verifiedOrgId: null,
      };
    }
    let pathname = "";
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      // Malformed URL falls through to DPoP verification.
    }
    const explicitRoomId =
      !(cookieCtx instanceof Request) && cookieCtx?.roomId && isId(cookieCtx.roomId, "room")
        ? cookieCtx.roomId
        : null;
    const pathRoomId = /\/rooms\/(room_[0-9a-f]{32})(?:\/|$)/.exec(pathname)?.[1] ?? null;
    const boundRoomId = explicitRoomId ?? pathRoomId;
    const dpop = await tryResolveDpopTaskTokenPrincipal(env, req, {
      requestedOrgId: orgId || undefined,
      requestedRoomId: boundRoomId ?? undefined,
      requiredScope: scope || undefined,
    });
    if (dpop !== null) {
      if (dpop.decision === "ALLOW") {
        // Fail closed: room/task-scoped DPoP tokens cannot call org-wide /orgs/:orgId/* routes without a bound roomId.
        if (/^\/orgs\/[^/]+(?:\/|$)/.test(pathname) && !boundRoomId) {
          return {
            decision: "DENY",
            reason: "SCOPE_ATTENUATED_DENIED",
            actorType: null,
            actorId: null,
            tokenRecordId: null,
            verifiedOrgId: null,
          };
        }
        return {
          decision: "ALLOW",
          reason: "ALLOWED",
          actorType: "employee",
          actorId: dpop.actorId,
          tokenRecordId: dpop.tokenId,
          verifiedOrgId: dpop.orgId,
          effectivePermissions: dpop.permissions,
          dpopBinding: dpop.binding,
        };
      }
      return {
        decision: "DENY",
        reason: dpop.reason,
        actorType: null,
        actorId: null,
        tokenRecordId: null,
        verifiedOrgId: null,
      };
    }
  }
  const normalizedCtx: HttpCookieContext | undefined =
    cookieCtx instanceof Request
      ? {
          cookieHeader: cookieCtx.headers.get("cookie") ?? undefined,
          method: cookieCtx.method,
          csrfHeader:
            cookieCtx.headers.get("x-csrf-token") ??
            cookieCtx.headers.get("x-kumiro-csrf") ??
            undefined,
          origin: cookieCtx.headers.get("origin") ?? undefined,
          referer: cookieCtx.headers.get("referer") ?? undefined,
          request: cookieCtx,
        }
      : cookieCtx
        ? {
            ...cookieCtx,
            cookieHeader: cookieCtx.cookieHeader ?? req?.headers.get("cookie") ?? undefined,
            method: cookieCtx.method ?? req?.method,
            csrfHeader:
              cookieCtx.csrfHeader ??
              req?.headers.get("x-csrf-token") ??
              req?.headers.get("x-kumiro-csrf") ??
              undefined,
            origin: cookieCtx.origin ?? req?.headers.get("origin") ?? undefined,
            referer: cookieCtx.referer ?? req?.headers.get("referer") ?? undefined,
            request: cookieCtx.request ?? req,
          }
        : req
          ? {
              cookieHeader: req.headers.get("cookie") ?? undefined,
              method: req.method,
              csrfHeader:
                req.headers.get("x-csrf-token") ?? req.headers.get("x-kumiro-csrf") ?? undefined,
              origin: req.headers.get("origin") ?? undefined,
              referer: req.headers.get("referer") ?? undefined,
              request: req,
            }
          : undefined;

  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  const method = (normalizedCtx?.method ?? req?.method ?? "GET").toUpperCase();
  const requireCsrfForCookie = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
  const allowTotpPending = normalizedCtx?.allowTotpPending === true;
  const isRuntimeEmployeeBearer = !isGatewayBearerToken(token) && /^[0-9a-f]{64}$/.test(token);
  const expectedOrgKey = orgId || "*";
  const credKey = token
    ? `b:${token}`
    : `c:${normalizedCtx?.cookieHeader ?? ""}|x:${normalizedCtx?.csrfHeader ?? ""}|o:${normalizedCtx?.origin ?? ""}|r:${normalizedCtx?.referer ?? ""}|m:${method}`;
  const baseCacheKey = isRuntimeEmployeeBearer
    ? `${expectedOrgKey}:${requireCsrfForCookie ? 1 : 0}:emp:${employeeId ?? ""}:${scope || "*"}:${credKey}`
    : `${expectedOrgKey}:${requireCsrfForCookie ? 1 : 0}${allowTotpPending ? ":totp1" : ""}:${credKey}`;

  const computeBase = async (): Promise<ResolvedHttpPrincipalDetails> => {
    if (!token && normalizedCtx?.cookieHeader) {
      return resolveHumanCookieSessionInternal(env, orgId, {
        ...normalizedCtx,
        method,
      });
    }
    if (isGatewayBearerToken(token)) {
      const gw = await resolveGatewayPrincipal(env, authorization, orgId || undefined, undefined);
      if (gw.decision === "ALLOW") {
        return {
          decision: "ALLOW",
          reason: "ALLOWED",
          actorType: gw.actorType,
          actorId: gw.actorId,
          tokenRecordId: gw.tokenId,
          verifiedOrgId: gw.orgId,
          effectivePermissions: gw.permissions,
          tokenRoomId: gw.roomId,
        };
      }
      return {
        decision: "DENY",
        reason: gw.reason,
        actorType: null,
        actorId: null,
        tokenRecordId: null,
        verifiedOrgId: null,
      };
    }
    if (/^hum_[0-9a-f]{64}$/.test(token)) {
      if (!orgId) {
        return {
          decision: "DENY",
          reason: "SESSION_INVALID",
          actorType: null,
          actorId: null,
          tokenRecordId: null,
          verifiedOrgId: null,
        };
      }
      const verified = await env.ORGANIZATION.getByName(`org:${orgId}`).verifyHumanSession({
        orgId,
        token,
        allowTotpPending,
      });
      const parsedExpiresMs = verified.expiresAt ? Date.parse(verified.expiresAt) : Number.NaN;
      return {
        decision: verified.decision,
        reason: verified.reason,
        actorType: verified.decision === "ALLOW" ? "human" : null,
        actorId: verified.userId,
        tokenRecordId: verified.sessionId ?? null,
        verifiedOrgId: verified.decision === "ALLOW" ? orgId : null,
        sessionExpiresAtMs:
          verified.decision === "ALLOW" && Number.isFinite(parsedExpiresMs)
            ? parsedExpiresMs
            : null,
      };
    }
    if (!orgId || !employeeId || !isId(employeeId, "emp") || !/^[0-9a-f]{64}$/.test(token)) {
      return {
        decision: "DENY",
        reason: "SESSION_INVALID",
        actorType: null,
        actorId: null,
        tokenRecordId: null,
        verifiedOrgId: null,
      };
    }
    const verified = await env.AGENT.getByName(`agent:${orgId}:${employeeId}`).verify({
      orgId,
      employeeId,
      token,
      scope,
    });
    return {
      decision: verified.decision,
      reason: verified.reason,
      actorType: verified.decision === "ALLOW" ? "employee" : null,
      actorId: verified.decision === "ALLOW" ? employeeId : null,
      tokenRecordId: verified.sessionId ?? null,
      verifiedOrgId: verified.decision === "ALLOW" ? orgId : null,
    };
  };

  let baseEntry: ResolvedHttpPrincipalDetails;
  if (req && typeof req === "object") {
    let perRequest = REQUEST_PRINCIPAL_CACHE.get(req);
    if (!perRequest) {
      perRequest = new Map<string, Promise<ResolvedHttpPrincipalDetails>>();
      REQUEST_PRINCIPAL_CACHE.set(req, perRequest);
    }
    let pending = perRequest.get(baseCacheKey);
    if (!pending) {
      pending = computeBase().catch((err) => {
        perRequest?.delete(baseCacheKey);
        throw err;
      });
      perRequest.set(baseCacheKey, pending);
    }
    baseEntry = await pending;
  } else {
    baseEntry = await computeBase();
  }

  if (baseEntry.decision === "ALLOW" && baseEntry.tokenRoomId) {
    let pathname = "";
    if (req?.url) {
      try {
        pathname = new URL(req.url).pathname;
      } catch {
        pathname = "";
      }
    }
    const explicitRoomId =
      !(cookieCtx instanceof Request) && cookieCtx?.roomId && isId(cookieCtx.roomId, "room")
        ? cookieCtx.roomId
        : null;
    const pathRoomId = /\/rooms\/(room_[0-9a-f]{32})(?:\/|$)/.exec(pathname)?.[1] ?? null;
    const boundRoomId = explicitRoomId ?? pathRoomId;
    if (!boundRoomId || baseEntry.tokenRoomId !== boundRoomId) {
      return {
        decision: "DENY",
        reason: "TOKEN_ROOM_SCOPE_MISMATCH",
        actorType: null,
        actorId: null,
        tokenRecordId: baseEntry.tokenRecordId,
        verifiedOrgId: baseEntry.verifiedOrgId,
      };
    }
  }

  if (
    scope &&
    baseEntry.decision === "ALLOW" &&
    baseEntry.effectivePermissions &&
    !baseEntry.effectivePermissions.has(scope)
  ) {
    return {
      decision: "DENY",
      reason: "NO_SCOPE",
      actorType: null,
      actorId: null,
      tokenRecordId: baseEntry.tokenRecordId,
      verifiedOrgId: baseEntry.verifiedOrgId,
    };
  }
  return baseEntry;
}

export async function resolveHttpPrincipal(
  env: Env,
  orgId: string,
  authorization: string | undefined,
  employeeId: string | undefined,
  scope: string,
  cookieCtx?: HttpCookieContext | Request,
  request?: Request,
): Promise<ResolvedHttpPrincipal> {
  const res = await resolveHttpPrincipalDetails(
    env,
    orgId,
    authorization,
    employeeId,
    scope,
    cookieCtx,
    request,
  );
  return {
    decision: res.decision,
    reason: res.reason,
    actorType: res.actorType,
    actorId: res.actorId,
  };
}
