import { isId, sameSecret, sha256Hex } from "@ai-company/domain";
import { isGatewayBearerToken, resolveGatewayPrincipal } from "./gateway-auth";

export const COOKIE_SESSION_NAME = "__Host-kumiro_session";
export const CSRF_COOKIE_NAME = "__Host-kumiro_csrf";
const LEGACY_COOKIE_SESSION_NAME = "kumiro_session";
const LEGACY_CSRF_COOKIE_NAME = "kumiro_csrf";
export const COOKIE_SESSION_MAX_AGE_MS = 86_400 * 1000;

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

/** Extracts the __Host-kumiro_session (or legacy kumiro_session) value from a Cookie header. */
export function extractCookieSessionToken(cookieHeader: string | null | undefined): string | null {
  return (
    extractCookieValue(cookieHeader, COOKIE_SESSION_NAME) ??
    extractCookieValue(cookieHeader, LEGACY_COOKIE_SESSION_NAME)
  );
}

/** Extracts the __Host-kumiro_csrf (or legacy kumiro_csrf) value from a Cookie header. */
export function extractCsrfCookieToken(cookieHeader: string | null | undefined): string | null {
  return (
    extractCookieValue(cookieHeader, CSRF_COOKIE_NAME) ??
    extractCookieValue(cookieHeader, LEGACY_CSRF_COOKIE_NAME)
  );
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
  allowTotpPending?: boolean;
}

/** Verifies an HttpOnly kumiro_session cookie and (on mutating methods) double-submit CSRF + csrf_token_hash. */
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
  if ((env as unknown as Record<string, unknown>).W1_SECURITY_HARDENING_ENABLED !== "1") {
    return { decision: "DENY", reason: "SESSION_INVALID", actorType: null, actorId: null };
  }
  const sessionToken = extractCookieSessionToken(cookieCtx?.cookieHeader);
  if (!sessionToken || !env?.DB) {
    return { decision: "DENY", reason: "SESSION_INVALID", actorType: null, actorId: null };
  }
  const sessionTokenHash = await sha256Hex(sessionToken);
  const row = await env.DB.prepare(
    `SELECT session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at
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
    }>();

  if (!row || row.revoked_at) {
    return { decision: "DENY", reason: "SESSION_INVALID", actorType: null, actorId: null };
  }
  const createdMs = Date.parse(row.created_at);
  if (!Number.isFinite(createdMs) || Date.now() - createdMs > COOKIE_SESSION_MAX_AGE_MS) {
    return { decision: "DENY", reason: "SESSION_INVALID", actorType: null, actorId: null };
  }

  const method = (cookieCtx?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    if (!verifyDoubleSubmitCsrf(cookieCtx?.cookieHeader, cookieCtx?.csrfHeader)) {
      return { decision: "DENY", reason: "CSRF_INVALID", actorType: null, actorId: null };
    }
    const headerHash = await sha256Hex((cookieCtx?.csrfHeader ?? "").trim());
    if (!sameSecret(headerHash, row.csrf_token_hash)) {
      return { decision: "DENY", reason: "CSRF_INVALID", actorType: null, actorId: null };
    }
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
    return { decision: "DENY", reason: "SESSION_INVALID", actorType: null, actorId: null };
  }
  const activeMember = membership
    ? membership.status === "active"
    : orgRow.created_by_user_id === row.user_id;
  if (!activeMember) {
    return { decision: "DENY", reason: "SESSION_INVALID", actorType: null, actorId: null };
  }

  return {
    decision: "ALLOW",
    reason: "ALLOWED",
    actorType: "human",
    actorId: row.user_id,
  };
}

export async function resolveHttpPrincipal(
  env: Env,
  orgId: string,
  authorization: string | undefined,
  employeeId: string | undefined,
  scope: string,
  cookieCtx?: HttpCookieContext,
): Promise<{
  decision: "ALLOW" | "DENY";
  reason: string;
  actorType: "human" | "employee" | null;
  actorId: string | null;
}> {
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token && cookieCtx?.cookieHeader) {
    return resolveHumanCookieSession(env, orgId, cookieCtx);
  }
  if (isGatewayBearerToken(token)) {
    const gw = await resolveGatewayPrincipal(env, authorization, orgId, scope || undefined);
    if (gw.decision === "ALLOW") {
      return {
        decision: "ALLOW",
        reason: "ALLOWED",
        actorType: gw.actorType,
        actorId: gw.actorId,
      };
    }
    return { decision: "DENY", reason: gw.reason, actorType: null, actorId: null };
  }
  if (/^hum_[0-9a-f]{64}$/.test(token)) {
    const verified = await env.ORGANIZATION.getByName(`org:${orgId}`).verifyHumanSession({
      orgId,
      token,
      allowTotpPending: cookieCtx?.allowTotpPending === true,
    });
    return {
      decision: verified.decision,
      reason: verified.reason,
      actorType: verified.decision === "ALLOW" ? "human" : null,
      actorId: verified.userId,
    };
  }
  if (!employeeId || !isId(employeeId, "emp") || !/^[0-9a-f]{64}$/.test(token)) {
    return { decision: "DENY", reason: "SESSION_INVALID", actorType: null, actorId: null };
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
  };
}
