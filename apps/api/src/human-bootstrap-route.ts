import { FoundationStore } from "@ai-company/db";
import { limitedBody } from "./platform-control";
import { isId } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { accessConfig, verifyAccessJwt } from "./access-jwt";
import {
  buildClearAllAuthCookies,
  resolveHttpPrincipalDetails,
  revokeSessionFamily,
} from "./http-principal";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type App = Hono<EnvVars>;
type BootstrapContext = Context<EnvVars>;

const ACCESS_HEADER = "cf-access-jwt-assertion";
const SESSION_TTL_SECONDS = 900;

interface IdentityRow {
  id: string;
  user_id: string;
  email: string;
  status: string;
}

export function registerHumanBootstrapRoutes(app: App): void {
  app.post("/access/organizations", (c) => createWorkspace(c));
  app.get("/access/organizations", (c) => organizations(c));
  app.post("/orgs/:orgId/human-sessions", (c) => issue(c));
  app.delete("/orgs/:orgId/human-sessions/current", (c) => revoke(c));
}

/** Invite-only first workspace: never creates an identity or accepts a submitted email/user id. */
async function createWorkspace(c: BootstrapContext) {
  const reqId = c.get("requestId"),
    cfg = accessConfig(c.env);
  if (!cfg)
    return c.json(errorBody(reqId, "NOT_CONFIGURED", "Identity provider unavailable."), 503);
  const assertion = c.req.header(ACCESS_HEADER);
  const identity = assertion ? await verifyAccessJwt(assertion, cfg) : null;
  if (!identity) return c.json(errorBody(reqId, "INVALID_ACCESS", "Identity required."), 401);
  const mapped = await resolveIdentity(c.env, identity.issuer, identity.email, identity.subject);
  if (!mapped.ok) return c.json(errorBody(reqId, "NOT_INVITED", "An invitation is required."), 403);
  const read = () =>
    c.env.DB.prepare(
      "SELECT id,name,status FROM organizations WHERE created_by_user_id=? ORDER BY created_at,id LIMIT 1",
    )
      .bind(mapped.row.user_id)
      .first<{ id: string; name: string; status: string }>();
  const existing = await read();
  if (existing) return c.json(existing);
  const raw = await limitedBody(c.req.raw, 512);
  let value: unknown;
  try {
    value = raw === null ? null : JSON.parse(raw);
  } catch {
    value = null; // malformed JSON is rejected below
  }
  const name =
    value && typeof value === "object" && "name" in value && typeof value.name === "string"
      ? value.name.trim()
      : "";
  if (!name || name.length > 80)
    return c.json(
      errorBody(reqId, "INVALID_INPUT", "Enter a workspace name (1–80 characters)."),
      400,
    );
  try {
    const org = await new FoundationStore(c.env.DB).createOrganization(
      { name, createdByUserId: mapped.row.user_id },
      true,
    );
    return c.json({ id: org.id, name: org.name, status: org.status }, 201);
  } catch (e) {
    const winner = await read();
    if (winner) return c.json(winner);
    throw e;
  }
}
async function organizations(c: BootstrapContext): Promise<Response> {
  const requestId = c.get("requestId");
  const config = accessConfig(c.env);
  if (!config) {
    return c.json(
      errorBody(requestId, "BOOTSTRAP_NOT_CONFIGURED", "Operator bootstrap is disabled."),
      503,
    );
  }
  const assertion = c.req.header(ACCESS_HEADER);
  const identity = assertion ? await verifyAccessJwt(assertion, config) : null;
  if (!identity) {
    audit(requestId, "denied", "ACCESS_IDENTITY_INVALID");
    return c.json(errorBody(requestId, "ACCESS_IDENTITY_INVALID", "Identity was rejected."), 401);
  }
  const mapped = await resolveIdentity(c.env, identity.issuer, identity.email, identity.subject);
  if (!mapped.ok) {
    audit(requestId, "denied", mapped.reason);
    return c.json(errorBody(requestId, mapped.reason, "Identity was rejected."), 403);
  }
  const rows = await c.env.DB.prepare(
    `SELECT id, name, status FROM organizations
     WHERE created_by_user_id = ? AND status = 'active'
     ORDER BY id ASC
     LIMIT 20`,
  )
    .bind(mapped.row.user_id)
    .all<{ id: string; name: string; status: string }>();
  return c.json({
    organizations: rows.results.map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
    })),
  });
}

async function issue(c: BootstrapContext): Promise<Response> {
  const requestId = c.get("requestId");
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return c.json(errorBody(requestId, "NOT_FOUND", "Organization was not found."), 404);
  }
  const config = accessConfig(c.env);
  if (!config) {
    return c.json(
      errorBody(requestId, "BOOTSTRAP_NOT_CONFIGURED", "Operator bootstrap is disabled."),
      503,
    );
  }
  const assertion = c.req.header(ACCESS_HEADER);
  const identity = assertion ? await verifyAccessJwt(assertion, config) : null;
  if (!identity) {
    audit(requestId, "denied", "ACCESS_IDENTITY_INVALID");
    return c.json(errorBody(requestId, "ACCESS_IDENTITY_INVALID", "Identity was rejected."), 401);
  }

  const mapped = await resolveIdentity(c.env, identity.issuer, identity.email, identity.subject);
  if (!mapped.ok) {
    audit(requestId, "denied", mapped.reason);
    return c.json(errorBody(requestId, mapped.reason, "Identity was rejected."), 403);
  }
  const issued = await c.env.ORGANIZATION.getByName(`org:${orgId}`).issueAccessHumanSession({
    orgId,
    userId: mapped.row.user_id,
    identityId: mapped.row.id,
    ttlSeconds: SESSION_TTL_SECONDS,
  });
  if (issued.decision !== "ALLOW" || !issued.token || !issued.sessionId) {
    audit(requestId, "denied", issued.reason);
    return c.json(errorBody(requestId, "PERMISSION_DENIED", "Session was not issued."), 403);
  }
  audit(requestId, "issued", "ALLOWED");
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

async function revoke(c: BootstrapContext): Promise<Response> {
  const requestId = c.get("requestId");
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return c.json(errorBody(requestId, "NOT_FOUND", "Organization was not found."), 404);
  }
  const authorization = c.req.header("authorization") ?? "";
  const cookieHeader = c.req.header("cookie");
  if (!authorization.trim() && cookieHeader) {
    const cookiePrincipal = await resolveHttpPrincipalDetails(
      c.env,
      orgId,
      undefined,
      undefined,
      "",
      {
        cookieHeader,
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf"),
        origin: c.req.header("origin"),
        referer: c.req.header("referer"),
        allowTotpPending: true,
        request: c.req.raw,
      },
    );
    if (
      cookiePrincipal.decision !== "ALLOW" ||
      cookiePrincipal.actorType !== "human" ||
      !cookiePrincipal.actorId ||
      !cookiePrincipal.tokenRecordId
    ) {
      if (cookiePrincipal.reason === "CSRF_INVALID") {
        return c.json(
          errorBody(requestId, "CSRF_INVALID", "Valid CSRF double-submit token is required."),
          403,
        );
      }
      return c.json(errorBody(requestId, "SESSION_INVALID", "Session is not valid."), 401);
    }
    const cookieRow = await c.env.DB.prepare(
      `SELECT family_id FROM human_cookie_sessions WHERE org_id = ? AND session_id = ? LIMIT 1`,
    )
      .bind(orgId, cookiePrincipal.tokenRecordId)
      .first<{ family_id: string | null }>();
    await revokeSessionFamily(c.env, {
      familyId: cookieRow?.family_id ?? null,
      cookieSessionHash: cookiePrincipal.tokenRecordId,
      userId: cookiePrincipal.actorId,
    });
    for (const header of buildClearAllAuthCookies(
      c.env,
      c.req.url,
      c.req.header("x-forwarded-host"),
    )) {
      c.header("set-cookie", header, { append: true });
    }
    c.header("cache-control", "no-store");
    audit(requestId, "revoked", "ALLOWED");
    return c.json({ session_id: cookiePrincipal.tokenRecordId, revoked: true });
  }
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!/^hum_[0-9a-f]{64}$/.test(token)) {
    return c.json(errorBody(requestId, "SESSION_INVALID", "Session is not valid."), 401);
  }
  const revoked = await c.env.ORGANIZATION.getByName(`org:${orgId}`).revokeHumanSessionToken({
    orgId,
    token,
  });
  if (revoked.decision !== "ALLOW") {
    return c.json(errorBody(requestId, "SESSION_INVALID", "Session is not valid."), 401);
  }
  const rooms = await c.env.DB.prepare(
    `SELECT id FROM rooms WHERE org_id = ? AND status = 'active' LIMIT 200`,
  )
    .bind(orgId)
    .all<{ id: string }>()
    .catch(() => ({ results: [] as { id: string }[] }));
  await Promise.allSettled(
    rooms.results.map((r) =>
      c.env.ROOM.getByName(`room:${orgId}:${r.id}`).revokeActorSockets({
        orgId,
        roomId: r.id,
        actorType: "human",
        sessionId: revoked.sessionId ?? undefined,
        reason: "SESSION_REVOKED",
      }),
    ),
  );
  audit(requestId, "revoked", "ALLOWED");
  return c.json({ session_id: revoked.sessionId, revoked: true });
}

// The operator provisions (issuer, subject, email) with an approval reference before first
// use. Identity is the verified Access subject; the email must still match it.
async function resolveIdentity(
  env: Env,
  issuer: string,
  email: string,
  subject: string,
): Promise<{ ok: true; row: IdentityRow } | { ok: false; reason: string }> {
  const row = await env.DB.prepare(
    `SELECT id, user_id, email, status FROM human_identities WHERE issuer = ? AND subject = ?`,
  )
    .bind(issuer, subject)
    .first<IdentityRow>();
  if (!row) {
    // A known email under an unknown subject is a reassigned or impersonated account.
    const byEmail = await env.DB.prepare(
      `SELECT 1 AS found FROM human_identities WHERE issuer = ? AND email = ?`,
    )
      .bind(issuer, email)
      .first<{ found: number }>();
    return { ok: false, reason: byEmail ? "IDENTITY_MISMATCH" : "IDENTITY_NOT_MAPPED" };
  }
  if (row.email !== email) return { ok: false, reason: "IDENTITY_MISMATCH" };
  if (row.status !== "active") return { ok: false, reason: "IDENTITY_DISABLED" };
  return { ok: true, row };
}

// Structured log without identity, token, or assertion material.
function audit(requestId: string, outcome: string, reason: string): void {
  console.log(
    JSON.stringify({ level: "info", event: "human.bootstrap", requestId, outcome, reason }),
  );
}

function errorBody(requestId: string, code: string, message: string) {
  return { error: { code, message, request_id: requestId } };
}
