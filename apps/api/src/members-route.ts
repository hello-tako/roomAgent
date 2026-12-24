// Wave 6 / M1 T022: Multi-human workspace memberships & invitations API.
// L4: Checks owner/admin permission BEFORE any email lookup, returns generic responses,
// supports __Host-kumiro_session + CSRF cookies alongside hum_ bearer tokens,
// and implements preview/accept/list/revoke invites plus role updates (PATCH) with LAST_OWNER guard.
import type { Context, Hono } from "hono";
import { isId, sameSecret, sha256Hex } from "@ai-company/domain";
import { isHumanWorkspaceRole, type HumanWorkspaceRole } from "@ai-company/policy";
import {
  assertEntitlement,
  countSeatsUsed,
  denialBody,
  effectiveLimit,
  enforcementEnabled,
  planLimitResponse,
  resolveEntitlement,
} from "./entitlements";
import { randomHex } from "./gateway-auth";
import { configuredOrigin } from "./http-guard";
import {
  buildSignedInHintCookie,
  COOKIE_SESSION_MAX_AGE_MS,
  COOKIE_SESSION_NAME,
  COOKIE_SESSION_PENDING_PREFIX,
  CSRF_COOKIE_NAME,
  extractCookieSessionToken,
  isDeployedEnv,
  resolveHttpPrincipal,
  verifyCookieMutationOrigin,
  verifyDoubleSubmitCsrf,
  type HttpCookieContext,
} from "./http-principal";
import { bumped, digest, limitedBody } from "./platform-control";
import { isUltraFlagEnabled } from "./ultra-flags";
import { resolveW7HumanRole, syncW7RoleBindingFromMembership } from "./w7-team-enterprise-growth";

type Vars = { Bindings: Env; Variables: { requestId: string } };
type App = Hono<Vars>;
type Ctx = Context<Vars>;

type TeamMemberRole = "owner" | "admin" | "billing" | "member" | "guest";

const INVITE_TTL_MS = 7 * 86_400_000;
const COOKIE_SESSION_MAX_AGE_SECONDS = Math.floor(COOKIE_SESSION_MAX_AGE_MS / 1000);
const DEFAULT_WEB_ORIGIN = "https://console.kumiro.dev";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const HUM_BEARER_RE = /^hum_[0-9a-f]{64}$/;
const INVITE_TOKEN_RE = /^kmr_inv_[0-9a-f]{48}$/;
const INVITE_ID_RE = /^hinv_[0-9a-f]{32}$/;
const MAX_MEMBERS_BODY_BYTES = 16_384;
const INVITE_ORG_PER_MIN_CAP = 30;
const INVITE_ORG_PER_HOUR_CAP = 60;
const INVITE_RECIPIENT_PER_HOUR_CAP = 5;
const TEAM_ROLE_SET = new Set<string>(["owner", "admin", "billing", "member", "guest"]);

async function readBoundedJsonObject(
  c: Ctx,
  requestId: string,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, MAX_MEMBERS_BODY_BYTES);
  } catch {
    return {
      ok: false,
      response: c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid JSON body.", request_id: requestId } },
        400,
      ),
    };
  }
  if (raw === null) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "PAYLOAD_TOO_LARGE",
            message: "Request body exceeds 16 KiB limit.",
            request_id: requestId,
          },
        },
        413,
      ),
    };
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      response: c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid JSON body.", request_id: requestId } },
        400,
      ),
    };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      response: c.json(
        {
          error: { code: "INVALID_INPUT", message: "Expected JSON object.", request_id: requestId },
        },
        400,
      ),
    };
  }
  return { ok: true, value: body as Record<string, unknown> };
}

async function enforceInviteCreateRateLimit(
  c: Ctx,
  orgId: string,
  emailHash: string,
  requestId: string,
): Promise<Response | null> {
  if (await bumped(c.env.DB, `invites:org:1m:${orgId}`, INVITE_ORG_PER_MIN_CAP, 1)) {
    c.header("retry-after", "60");
    return c.json(
      {
        error: {
          code: "RATE_LIMITED",
          message: "Too many invitations sent. Try again shortly.",
          request_id: requestId,
        },
      },
      429,
    );
  }
  if (
    (await bumped(c.env.DB, `invites:org:1h:${orgId}`, INVITE_ORG_PER_HOUR_CAP, 60)) ||
    (await bumped(c.env.DB, `invites:rcpt:1h:${emailHash}`, INVITE_RECIPIENT_PER_HOUR_CAP, 60))
  ) {
    c.header("retry-after", "3600");
    return c.json(
      {
        error: {
          code: "RATE_LIMITED",
          message: "Too many invitations sent. Try again later.",
          request_id: requestId,
        },
      },
      429,
    );
  }
  return null;
}

function isTeamMemberRole(value: string): value is TeamMemberRole {
  return TEAM_ROLE_SET.has(value);
}

function mapTeamRoleToMembership(role: TeamMemberRole): HumanWorkspaceRole {
  switch (role) {
    case "owner":
      return "owner";
    case "admin":
      return "admin";
    case "member":
      return "member";
    case "billing":
    case "guest":
      return "viewer";
  }
}

function parseInviteRole(rawRole: string): HumanWorkspaceRole | null {
  if (isHumanWorkspaceRole(rawRole)) return rawRole;
  if (rawRole === "guest") return "viewer";
  return null;
}

function clientIp(c: Ctx): string {
  const deployed = isDeployedEnv((c.env as Env & { ENV?: string }).ENV);
  const forwarded = deployed
    ? c.req.header("cf-connecting-ip") || "unknown"
    : c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "unknown";
  return forwarded.split(",", 1)[0]?.trim() || "unknown";
}

function cookieContextFrom(c: Ctx): HttpCookieContext {
  return {
    cookieHeader: c.req.header("cookie") ?? undefined,
    method: c.req.method,
    csrfHeader: c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf") ?? undefined,
    origin: c.req.header("origin") ?? undefined,
    referer: c.req.header("referer") ?? undefined,
    request: c.req.raw,
  };
}

function isNoSuchTableError(err: unknown, table: string): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return msg.toLowerCase().includes(`no such table: ${table.toLowerCase()}`);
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
    const deployed = isDeployedEnv((c.env as Env & { ENV?: string }).ENV);
    if (!deployed && isNoSuchTableError(err, "human_totp_factors")) {
      return false;
    }
    return null;
  }
}

async function verifyHumanCaller(
  c: Ctx,
  orgId: string,
): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
  const requestId = c.get("requestId");
  const auth = c.req.header("authorization") ?? "";
  if (auth.trim().length > 0) {
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!HUM_BEARER_RE.test(token)) {
      return {
        ok: false,
        response: c.json(
          {
            error: {
              code: "SESSION_INVALID",
              message: "Human session is required.",
              request_id: requestId,
            },
          },
          401,
        ),
      };
    }
  } else if (!extractCookieSessionToken(c.req.header("cookie"))) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Human session is required.",
            request_id: requestId,
          },
        },
        401,
      ),
    };
  }

  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    auth.trim().length > 0 ? auth : undefined,
    undefined,
    "",
    cookieContextFrom(c),
    c.req.raw,
  );
  if (principal.decision !== "ALLOW" || principal.actorType !== "human" || !principal.actorId) {
    if (principal.reason === "CSRF_INVALID") {
      return {
        ok: false,
        response: c.json(
          {
            error: {
              code: "CSRF_INVALID",
              message: "CSRF verification failed.",
              request_id: requestId,
            },
          },
          403,
        ),
      };
    }
    if (principal.reason === "TOTP_REQUIRED") {
      return {
        ok: false,
        response: c.json(
          {
            error: {
              code: "TOTP_REQUIRED",
              message: "Two-factor TOTP verification is required.",
              request_id: requestId,
            },
          },
          401,
        ),
      };
    }
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Human session is not valid.",
            request_id: requestId,
          },
        },
        401,
      ),
    };
  }
  return { ok: true, userId: principal.actorId };
}

async function countActiveOwners(db: D1Database, orgId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM (
         SELECT created_by_user_id AS user_id
         FROM organizations
         WHERE id = ? AND status = 'active'
         UNION
         SELECT user_id
         FROM organization_human_memberships
         WHERE org_id = ? AND status = 'active' AND role = 'owner'
       )`,
    )
    .bind(orgId, orgId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function enqueueMemberInviteEmail(
  env: Env,
  input: {
    orgId: string;
    inviteId: string;
    inviterUserId: string;
    toEmail: string;
    role: string;
    rawToken: string;
    expiresAt: string;
  },
): Promise<boolean> {
  if (!isUltraFlagEnabled(env, "W8_SYSTEM_EMAILS_ENABLED")) {
    return false;
  }
  const queue = (env as Partial<Pick<Env, "DOMAIN_EVENTS">> | undefined)?.DOMAIN_EVENTS;
  if (!queue || typeof queue.send !== "function") {
    return false;
  }
  try {
    const [orgRow, inviterRow] = await Promise.all([
      env.DB.prepare(`SELECT name FROM organizations WHERE id = ? LIMIT 1`)
        .bind(input.orgId)
        .first<{ name: string }>(),
      env.DB.prepare(`SELECT display_name FROM human_users WHERE id = ? LIMIT 1`)
        .bind(input.inviterUserId)
        .first<{ display_name: string }>(),
    ]);
    const orgName = orgRow?.name?.trim() || "Kumiro Workspace";
    const inviterName = inviterRow?.display_name?.trim() || "Workspace Admin";
    const webOrigin = (configuredOrigin(env) ?? DEFAULT_WEB_ORIGIN).replace(/\/+$/, "");
    await Promise.resolve(
      queue.send({
        kind: "v12_system_email",
        org_id: input.orgId,
        template_code: "member_invite",
        to_email: input.toEmail,
        locale: "en",
        idempotency_key: `invite:${input.inviteId}`,
        vars: {
          org_name: orgName,
          inviter_name: inviterName,
          role: input.role,
          invite_url: `${webOrigin}/app/invite/${input.rawToken}`,
          expires_at: input.expiresAt,
        },
      }),
    );
    return true;
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: "members.invite_email_enqueue_failed",
        org_id: input.orgId,
        invite_id: input.inviteId,
        message: err instanceof Error ? err.message.slice(0, 160) : "error",
      }),
    );
    return false;
  }
}

async function rotateCookieSessionToOrg(
  c: Ctx,
  opts: {
    orgId: string;
    userId: string;
    rotatedFromId: string;
    familyId: string | null;
  },
): Promise<void> {
  const sessionToken = `cses_${randomHex(24)}`;
  const sessionTokenHash = await sha256Hex(sessionToken);
  const csrfToken = `csrf_${randomHex(24)}`;
  const csrfTokenHash = await sha256Hex(csrfToken);
  const nowIso = new Date().toISOString();
  const effectiveFamilyId = opts.familyId ?? crypto.randomUUID();

  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE human_cookie_sessions SET revoked_at = ?
       WHERE session_id = ? AND revoked_at IS NULL`,
    ).bind(nowIso, opts.rotatedFromId),
    c.env.DB.prepare(
      `INSERT INTO human_cookie_sessions (
         session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at, family_id
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).bind(
      sessionTokenHash,
      opts.orgId,
      opts.userId,
      csrfTokenHash,
      opts.rotatedFromId,
      nowIso,
      effectiveFamilyId,
    ),
  ]);

  c.header(
    "set-cookie",
    `${COOKIE_SESSION_NAME}=${sessionToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${COOKIE_SESSION_MAX_AGE_SECONDS}`,
    { append: true },
  );
  c.header(
    "set-cookie",
    `${CSRF_COOKIE_NAME}=${csrfToken}; Secure; SameSite=Lax; Path=/; Max-Age=${COOKIE_SESSION_MAX_AGE_SECONDS}`,
    { append: true },
  );
  const hint = buildSignedInHintCookie(
    c.env,
    COOKIE_SESSION_MAX_AGE_SECONDS,
    c.req.url,
    c.req.header("x-forwarded-host"),
  );
  if (hint) {
    c.header("set-cookie", hint, { append: true });
  }
}

async function requireMemberManager(
  c: Ctx,
  orgId: string,
  callerUserId: string,
): Promise<
  | { ok: true; callerRole: HumanWorkspaceRole; isPrimaryOwner: boolean }
  | { ok: false; response: Response }
> {
  const requestId = c.get("requestId");
  const [described, orgRow] = await Promise.all([
    c.env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
      orgId,
      actorType: "human",
      actorId: callerUserId,
    }),
    c.env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active'`,
    )
      .bind(orgId)
      .first<{ created_by_user_id: string }>(),
  ]);
  if (described.decision !== "ALLOW" || !orgRow) {
    return {
      ok: false,
      response: c.json(
        { error: { code: "NO_PERMISSION", message: "Permission denied.", request_id: requestId } },
        403,
      ),
    };
  }
  const callerRole = described.roles[0];
  if (callerRole !== "owner" && callerRole !== "admin") {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "NO_PERMISSION",
            message: "Owner or admin role required.",
            request_id: requestId,
          },
        },
        403,
      ),
    };
  }
  if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(c.env, orgId, callerUserId);
    if (!w7Role.active || (w7Role.role !== "owner" && w7Role.role !== "admin")) {
      return {
        ok: false,
        response: c.json(
          {
            error: {
              code: w7Role.role === "billing" ? "BILLING_ROLE_RESTRICTED" : "NO_PERMISSION",
              message: "Owner or admin role required.",
              request_id: requestId,
            },
          },
          403,
        ),
      };
    }
  }
  return {
    ok: true,
    callerRole,
    isPrimaryOwner: orgRow.created_by_user_id === callerUserId,
  };
}

type InviteLookupRow = {
  id: string;
  org_id: string;
  email_hash: string;
  role: HumanWorkspaceRole;
  invited_by_user_id: string;
  status: string;
  expires_at: string;
  org_name: string;
  org_status: string;
  org_created_by_user_id: string;
};

async function findInviteByRawToken(
  db: D1Database,
  rawToken: string,
): Promise<InviteLookupRow | null> {
  return db
    .prepare(
      `SELECT i.id, i.org_id, i.email_hash, i.role, i.invited_by_user_id, i.status, i.expires_at,
              o.name AS org_name, o.status AS org_status, o.created_by_user_id AS org_created_by_user_id
       FROM organization_human_invites i
       JOIN organizations o ON o.id = i.org_id
       WHERE i.token_hash = ?
       LIMIT 1`,
    )
    .bind(await sha256Hex(rawToken))
    .first<InviteLookupRow>();
}

export type AcceptInviteResult =
  | {
      ok: true;
      orgId: string;
      orgName: string;
      userId: string;
      role: HumanWorkspaceRole;
      policyVersion: number;
      isPrimaryOwner: boolean;
    }
  | {
      ok: false;
      status: 400 | 401 | 402 | 403 | 404 | 409 | 410;
      code: string;
      body: Record<string, unknown>;
    };

export async function acceptInviteForVerifiedUser(
  env: Env,
  input: {
    rawToken: string;
    userId: string;
    verifiedEmail?: string | null;
    requestId: string;
    pendingClaim?: { tokenDigest: string; claimId: string };
  },
): Promise<AcceptInviteResult> {
  const { userId, requestId } = input;
  const rawToken = input.rawToken.trim();
  if (!INVITE_TOKEN_RE.test(rawToken)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      body: {
        error: {
          code: "INVALID_INPUT",
          message: "Valid invite_token is required.",
          request_id: requestId,
        },
      },
    };
  }
  if (!isId(userId, "usr")) {
    return {
      ok: false,
      status: 403,
      code: "SESSION_INVALID",
      body: {
        error: {
          code: "SESSION_INVALID",
          message: "Human user is not valid.",
          request_id: requestId,
        },
      },
    };
  }

  const nowIso = new Date().toISOString();
  const ownsPendingClaim = async () => {
    if (!input.pendingClaim) return true;
    const owner = await env.DB.prepare(
      `SELECT 1 AS owned FROM oauth_pending_logins
       WHERE token_digest = ? AND claim_id = ? AND consumed_at IS NULL AND expires_at > ?`,
    )
      .bind(input.pendingClaim.tokenDigest, input.pendingClaim.claimId, new Date().toISOString())
      .first<{ owned: number }>();
    return Boolean(owner?.owned);
  };
  const claimLostResult = (): AcceptInviteResult => ({
    ok: false,
    status: 401,
    code: "OAUTH_SESSION_REQUIRED",
    body: {
      error: {
        code: "OAUTH_SESSION_REQUIRED",
        message: "OAuth session claim is no longer owned by this request.",
        request_id: requestId,
      },
    },
  });
  const invite = await findInviteByRawToken(env.DB, rawToken);
  if (!invite || invite.org_status !== "active") {
    return {
      ok: false,
      status: 404,
      code: "INVITE_NOT_FOUND",
      body: {
        error: {
          code: "INVITE_NOT_FOUND",
          message: "Invitation is invalid or expired.",
          request_id: requestId,
        },
      },
    };
  }
  if (invite.status !== "pending" || invite.expires_at <= nowIso) {
    const alreadyUsed = invite.status === "accepted";
    const code = alreadyUsed ? "INVITE_ALREADY_USED" : "INVITE_EXPIRED";
    return {
      ok: false,
      status: 410,
      code,
      body: {
        error: {
          code,
          message: alreadyUsed
            ? "Invitation was already used."
            : "Invitation is invalid or expired.",
          request_id: requestId,
        },
      },
    };
  }

  // Verify the authenticated user owns a verified email matching invite.email_hash when email-bound.
  const expectedEmailHash = invite.email_hash.trim().toLowerCase();
  if (expectedEmailHash.length > 0) {
    let emailMatches = false;
    const normalizedInput = input.verifiedEmail?.trim().toLowerCase() ?? "";
    if (normalizedInput && sameSecret(await sha256Hex(normalizedInput), expectedEmailHash)) {
      emailMatches = true;
    }
    if (!emailMatches) {
      const verifiedEmails = await env.DB.prepare(
        `SELECT lower(email) AS email FROM email_verified_identities WHERE user_id = ?
         UNION
         SELECT lower(email) AS email FROM oauth_identities WHERE user_id = ? AND email IS NOT NULL
         UNION
         SELECT lower(email) AS email FROM human_identities WHERE user_id = ? AND status = 'active' AND email IS NOT NULL`,
      )
        .bind(userId, userId, userId)
        .all<{ email: string }>();

      for (const row of verifiedEmails.results ?? []) {
        const normalized = row.email?.trim().toLowerCase() ?? "";
        if (normalized && sameSecret(await sha256Hex(normalized), expectedEmailHash)) {
          emailMatches = true;
          break;
        }
      }
    }
    if (!emailMatches) {
      return {
        ok: false,
        status: 403,
        code: "INVITE_INVALID",
        body: {
          error: {
            code: "INVITE_INVALID",
            message: "Invitation does not match the signed-in account.",
            request_id: requestId,
          },
        },
      };
    }
  }

  const seatCheck = await assertEntitlement(env, invite.org_id, {
    kind: "seats",
    excludeInviteId: invite.id,
    targetUserId: userId,
  });
  if (!seatCheck.ok) {
    return {
      ok: false,
      status: 402,
      code: seatCheck.denial.code,
      body: denialBody(requestId, seatCheck.denial),
    };
  }

  const consumed = await env.DB.prepare(
    `UPDATE organization_human_invites
     SET status = 'accepted', accepted_by_user_id = ?, accepted_at = ?
     WHERE id = ? AND status = 'pending' AND expires_at > ?
       AND (? IS NULL OR EXISTS (
         SELECT 1 FROM oauth_pending_logins
         WHERE token_digest = ? AND claim_id = ? AND consumed_at IS NULL AND expires_at > ?
       ))`,
  )
    .bind(
      userId,
      nowIso,
      invite.id,
      nowIso,
      input.pendingClaim?.tokenDigest ?? null,
      input.pendingClaim?.tokenDigest ?? null,
      input.pendingClaim?.claimId ?? null,
      nowIso,
    )
    .run();
  if ((consumed.meta?.changes ?? 0) !== 1) {
    if (!(await ownsPendingClaim())) return claimLostResult();
    return {
      ok: false,
      status: 410,
      code: "INVITE_ALREADY_USED",
      body: {
        error: {
          code: "INVITE_ALREADY_USED",
          message: "Invitation was already used.",
          request_id: requestId,
        },
      },
    };
  }

  const rollbackConsume = async () => {
    await env.DB.prepare(
      `UPDATE organization_human_invites
       SET status = 'pending', accepted_by_user_id = NULL, accepted_at = NULL
       WHERE id = ? AND status = 'accepted' AND accepted_by_user_id = ? AND accepted_at = ?`,
    )
      .bind(invite.id, userId, nowIso)
      .run()
      .catch(() => {});
  };

  if (!(await ownsPendingClaim())) {
    await rollbackConsume();
    return claimLostResult();
  }

  let upserted: Awaited<
    ReturnType<ReturnType<Env["ORGANIZATION"]["getByName"]>["upsertHumanMember"]>
  >;
  try {
    upserted = await env.ORGANIZATION.getByName(`org:${invite.org_id}`).upsertHumanMember({
      orgId: invite.org_id,
      actorType: "human",
      actorId: invite.invited_by_user_id,
      targetUserId: userId,
      role: invite.role,
    });
  } catch (err) {
    await rollbackConsume();
    throw err;
  }
  if (upserted.decision !== "ALLOW") {
    await rollbackConsume();
    return {
      ok: false,
      status: 403,
      code: upserted.reason,
      body: {
        error: {
          code: upserted.reason,
          message: "Could not activate membership.",
          request_id: requestId,
        },
      },
    };
  }

  if (!(await ownsPendingClaim())) {
    await rollbackConsume();
    return claimLostResult();
  }
  await syncW7RoleBindingFromMembership(
    env.DB,
    invite.org_id,
    userId,
    invite.role,
    invite.invited_by_user_id,
    nowIso,
  ).catch(() => {});

  return {
    ok: true,
    orgId: invite.org_id,
    orgName: invite.org_name,
    userId,
    role: invite.role,
    policyVersion: upserted.policy_version,
    isPrimaryOwner: invite.org_created_by_user_id === userId,
  };
}

export function registerHumanMemberRoutes(app: App): void {
  // List all human members of an organization
  app.get("/v1/orgs/:orgId/members", async (c) => {
    const requestId = c.get("requestId");
    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Organization not found.", request_id: requestId } },
        404,
      );
    }
    const caller = await verifyHumanCaller(c, orgId);
    if (!caller.ok) return caller.response;
    if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
      const w7Role = await resolveW7HumanRole(c.env, orgId, caller.userId);
      if (!w7Role.active || !w7Role.role || w7Role.role === "billing" || w7Role.role === "guest") {
        return c.json(
          {
            error: {
              code: w7Role.role === "billing" ? "BILLING_ROLE_RESTRICTED" : "NO_PERMISSION",
              message: "Role is not permitted to list organization members.",
              request_id: requestId,
            },
          },
          403,
        );
      }
    }
    const [orgRow, memberRows, bindingRows, seatUsage] = await Promise.all([
      c.env.DB.prepare(
        `SELECT o.created_by_user_id AS user_id, u.display_name, o.created_at,
                COALESCE(
                  (SELECT email FROM oauth_identities WHERE user_id = u.id AND email IS NOT NULL ORDER BY last_login_at DESC LIMIT 1),
                  (SELECT email FROM email_verified_identities WHERE user_id = u.id AND email IS NOT NULL LIMIT 1),
                  (SELECT email FROM human_identities WHERE user_id = u.id AND status = 'active' AND email IS NOT NULL LIMIT 1),
                  ''
                ) AS email
         FROM organizations o
         JOIN human_users u ON u.id = o.created_by_user_id
         WHERE o.id = ? AND o.status = 'active'`,
      )
        .bind(orgId)
        .first<{ user_id: string; display_name: string; created_at: string; email: string }>(),
      c.env.DB.prepare(
        `SELECT m.user_id, u.display_name, m.role, m.status, m.invited_by_user_id, m.created_at, m.updated_at,
                COALESCE(
                  (SELECT email FROM oauth_identities WHERE user_id = u.id AND email IS NOT NULL ORDER BY last_login_at DESC LIMIT 1),
                  (SELECT email FROM email_verified_identities WHERE user_id = u.id AND email IS NOT NULL LIMIT 1),
                  (SELECT email FROM human_identities WHERE user_id = u.id AND status = 'active' AND email IS NOT NULL LIMIT 1),
                  ''
                ) AS email
         FROM organization_human_memberships m
         JOIN human_users u ON u.id = m.user_id
         WHERE m.org_id = ?
         ORDER BY m.created_at ASC, m.user_id ASC`,
      )
        .bind(orgId)
        .all<{
          user_id: string;
          display_name: string;
          role: string;
          status: string;
          invited_by_user_id: string | null;
          created_at: string;
          updated_at: string;
          email: string;
        }>(),
      c.env.DB.prepare(
        `SELECT user_id, role
         FROM w7_org_role_bindings
         WHERE org_id = ? AND status = 'active'`,
      )
        .bind(orgId)
        .all<{ user_id: string; role: string }>()
        .catch(() => ({ results: [] as Array<{ user_id: string; role: string }> })),
      countSeatsUsed(c.env, orgId).catch(() => null),
    ]);

    if (!orgRow) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Organization not found.", request_id: requestId } },
        404,
      );
    }

    const bindingRoleByUser = new Map<string, string>();
    for (const b of bindingRows.results ?? []) {
      if (isTeamMemberRole(b.role)) {
        bindingRoleByUser.set(b.user_id, b.role);
      }
    }

    const byUser = new Map<
      string,
      {
        user_id: string;
        display_name: string;
        email: string;
        role: string;
        status: string;
        is_primary_owner: boolean;
        invited_by_user_id: string | null;
        created_at: string;
        updated_at: string;
      }
    >();
    byUser.set(orgRow.user_id, {
      user_id: orgRow.user_id,
      display_name: orgRow.display_name,
      email: orgRow.email ?? "",
      role: "owner",
      status: "active",
      is_primary_owner: true,
      invited_by_user_id: orgRow.user_id,
      created_at: orgRow.created_at,
      updated_at: orgRow.created_at,
    });
    for (const row of memberRows.results ?? []) {
      const isPrimary = row.user_id === orgRow.user_id;
      const overlayRole = row.status === "active" ? bindingRoleByUser.get(row.user_id) : undefined;
      byUser.set(row.user_id, {
        user_id: row.user_id,
        display_name: row.display_name,
        email: row.email ?? "",
        role: isPrimary ? "owner" : (overlayRole ?? row.role),
        status: row.status,
        is_primary_owner: isPrimary,
        invited_by_user_id: row.invited_by_user_id,
        created_at: row.created_at,
        updated_at: row.updated_at,
      });
    }

    let seats: { used: number; active: number; pending: number; limit: number | null } | undefined;
    if (seatUsage) {
      let limit: number | null = null;
      if (enforcementEnabled(c.env)) {
        const entitlement = await resolveEntitlement(c.env, orgId).catch(() => null);
        limit = entitlement ? effectiveLimit(entitlement, "seats") : null;
      }
      seats = {
        used: seatUsage.total,
        active: seatUsage.activeMembers,
        pending: seatUsage.pendingInvites,
        limit,
      };
    }

    return c.json({ members: [...byUser.values()], ...(seats ? { seats } : {}) }, 200);
  });

  // List pending unexpired invitations (owner/admin only).
  app.get("/v1/orgs/:orgId/invites", async (c) => {
    const requestId = c.get("requestId");
    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Organization not found.", request_id: requestId } },
        404,
      );
    }
    const caller = await verifyHumanCaller(c, orgId);
    if (!caller.ok) return caller.response;
    const mgr = await requireMemberManager(c, orgId, caller.userId);
    if (!mgr.ok) return mgr.response;

    const nowIso = new Date().toISOString();
    const rows = await c.env.DB.prepare(
      `SELECT id, org_id, role, status, invited_by_user_id, expires_at, created_at
       FROM organization_human_invites
       WHERE org_id = ? AND status = 'pending' AND expires_at > ?
       ORDER BY created_at DESC, id DESC`,
    )
      .bind(orgId, nowIso)
      .all<{
        id: string;
        org_id: string;
        role: string;
        status: string;
        invited_by_user_id: string;
        expires_at: string;
        created_at: string;
      }>();

    c.header("cache-control", "no-store");
    return c.json(
      {
        invites: (rows.results ?? []).map((r) => ({
          invite_id: r.id,
          org_id: r.org_id,
          email: null as string | null,
          role: r.role,
          status: r.status,
          invited_by_user_id: r.invited_by_user_id,
          expires_at: r.expires_at,
          created_at: r.created_at,
        })),
      },
      200,
    );
  });

  // L4: Invite a user by email (returns invite token; never reveals whether email exists in system).
  app.post("/v1/orgs/:orgId/invites", async (c) => {
    const requestId = c.get("requestId");
    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Organization not found.", request_id: requestId } },
        404,
      );
    }
    const caller = await verifyHumanCaller(c, orgId);
    if (!caller.ok) return caller.response;

    // L4: Always verify owner/admin permission BEFORE any email handling.
    const mgr = await requireMemberManager(c, orgId, caller.userId);
    if (!mgr.ok) return mgr.response;

    const parsed = await readBoundedJsonObject(c, requestId);
    if (!parsed.ok) return parsed.response;
    const rec = parsed.value;
    const rawEmail = typeof rec.email === "string" ? rec.email.trim().toLowerCase() : "";
    const rawRoleInput = typeof rec.role === "string" ? rec.role.trim() : "member";
    const storedRole = parseInviteRole(rawRoleInput);
    if (!EMAIL_RE.test(rawEmail) || !storedRole) {
      const message =
        rawRoleInput === "billing"
          ? "Invitations support owner, admin, member, guest, or viewer roles. Assign billing after the invite is accepted."
          : "Valid email and role (owner/admin/member/guest/viewer) are required.";
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message,
            request_id: requestId,
          },
        },
        400,
      );
    }
    // L5: Only primary owner may invite with role 'owner'; admin may only invite member/viewer/guest.
    if (storedRole === "owner" && !mgr.isPrimaryOwner) {
      return c.json(
        {
          error: {
            code: "NO_PERMISSION",
            message: "Only the primary owner can grant owner role.",
            request_id: requestId,
          },
        },
        403,
      );
    }
    if (mgr.callerRole === "admin" && storedRole === "admin") {
      return c.json(
        {
          error: {
            code: "NO_PERMISSION",
            message: "Admins cannot invite admin role.",
            request_id: requestId,
          },
        },
        403,
      );
    }

    const emailHash = await sha256Hex(rawEmail);
    const rateLimited = await enforceInviteCreateRateLimit(c, orgId, emailHash, requestId);
    if (rateLimited) return rateLimited;

    const seatCheck = await assertEntitlement(c.env, orgId, { kind: "seats" });
    if (!seatCheck.ok) {
      return planLimitResponse(c, seatCheck.denial);
    }

    const inviteId = `hinv_${randomHex(16)}`;
    const rawToken = `kmr_inv_${randomHex(24)}`;
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + INVITE_TTL_MS).toISOString();

    await c.env.DB.prepare(
      `INSERT INTO organization_human_invites
         (id, org_id, email_hash, role, invited_by_user_id, token_hash, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
      .bind(
        inviteId,
        orgId,
        emailHash,
        storedRole,
        caller.userId,
        await sha256Hex(rawToken),
        expiresAt,
        createdAt,
      )
      .run();

    const emailQueued = await enqueueMemberInviteEmail(c.env, {
      orgId,
      inviteId,
      inviterUserId: caller.userId,
      toEmail: rawEmail,
      role: storedRole,
      rawToken,
      expiresAt,
    });

    c.header("cache-control", "no-store");
    return c.json(
      {
        invite_id: inviteId,
        org_id: orgId,
        role: storedRole,
        status: "pending",
        invite_token: rawToken,
        expires_at: expiresAt,
        email_queued: emailQueued,
      },
      201,
    );
  });

  // Revoke a pending workspace invitation (owner/admin only).
  app.delete("/v1/orgs/:orgId/invites/:inviteId", async (c) => {
    const requestId = c.get("requestId");
    const orgId = c.req.param("orgId");
    const inviteId = c.req.param("inviteId");
    if (!isId(orgId, "org") || !INVITE_ID_RE.test(inviteId)) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Invitation not found.", request_id: requestId } },
        404,
      );
    }
    const caller = await verifyHumanCaller(c, orgId);
    if (!caller.ok) return caller.response;
    const mgr = await requireMemberManager(c, orgId, caller.userId);
    if (!mgr.ok) return mgr.response;

    const revoked = await c.env.DB.prepare(
      `UPDATE organization_human_invites
       SET status = 'revoked'
       WHERE id = ? AND org_id = ? AND status = 'pending'`,
    )
      .bind(inviteId, orgId)
      .run();
    if ((revoked.meta?.changes ?? 0) !== 1) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Pending invitation not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }
    return c.json({ ok: true, invite_id: inviteId, org_id: orgId, status: "revoked" }, 200);
  });

  // Lightweight preview returning ONLY { org_name, role, expires_at, status } (no emails/members).
  app.get("/v1/invites/preview", async (c) => {
    const requestId = c.get("requestId");
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");

    const ipKey = await digest(`invites:preview:ip:${clientIp(c)}`);
    if (await bumped(c.env.DB, `invites:preview:ip:${ipKey}`, 30)) {
      c.header("retry-after", "60");
      return c.json(
        {
          error: {
            code: "RATE_LIMITED",
            message: "Too many invitation preview requests. Try again shortly.",
            request_id: requestId,
          },
        },
        429,
      );
    }

    const rawToken = (c.req.query("token") ?? "").trim();
    if (!INVITE_TOKEN_RE.test(rawToken)) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Valid invite token is required.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const row = await c.env.DB.prepare(
      `SELECT i.role, i.status, i.expires_at, o.name AS org_name, o.status AS org_status
       FROM organization_human_invites i
       JOIN organizations o ON o.id = i.org_id
       WHERE i.token_hash = ?
       LIMIT 1`,
    )
      .bind(await sha256Hex(rawToken))
      .first<{
        role: string;
        status: string;
        expires_at: string;
        org_name: string;
        org_status: string;
      }>();

    if (!row || row.org_status !== "active") {
      return c.json(
        {
          error: {
            code: "INVITE_NOT_FOUND",
            message: "Invitation was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }

    const nowIso = new Date().toISOString();
    const effectiveStatus =
      row.status === "pending" && row.expires_at <= nowIso ? "expired" : row.status;

    return c.json(
      {
        org_name: row.org_name,
        role: row.role,
        expires_at: row.expires_at,
        status: effectiveStatus,
      },
      200,
    );
  });

  // LOW/L4: Accept a pending workspace invitation.
  // Supports hum_ bearer and __Host-kumiro_session + CSRF cookie auth, including sessions whose
  // org_id is empty (newly registered user with no workspace yet) or belongs to another workspace.
  app.post("/v1/invites/accept", async (c) => {
    const requestId = c.get("requestId");
    c.header("cache-control", "no-store");

    const ipKey = await digest(`invites:accept:ip:${clientIp(c)}`);
    if (await bumped(c.env.DB, `invites:accept:ip:${ipKey}`, 30)) {
      c.header("retry-after", "60");
      return c.json(
        {
          error: {
            code: "RATE_LIMITED",
            message: "Too many invitation accept attempts. Try again shortly.",
            request_id: requestId,
          },
        },
        429,
      );
    }

    const auth = c.req.header("authorization") ?? "";
    const hasAuthHeader = auth.trim().length > 0;
    const bearerToken = hasAuthHeader && auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const cookieHeader = c.req.header("cookie");
    const rawCookieToken = hasAuthHeader ? null : extractCookieSessionToken(cookieHeader);

    if (hasAuthHeader && !HUM_BEARER_RE.test(bearerToken)) {
      return c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Human session is required to accept an invitation.",
            request_id: requestId,
          },
        },
        401,
      );
    }
    if (!hasAuthHeader && !rawCookieToken) {
      return c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Human session is required to accept an invitation.",
            request_id: requestId,
          },
        },
        401,
      );
    }
    if (rawCookieToken) {
      if (!isUltraFlagEnabled(c.env, "W1_SECURITY_HARDENING_ENABLED")) {
        return c.json(
          {
            error: {
              code: "SESSION_INVALID",
              message: "Human session is not valid.",
              request_id: requestId,
            },
          },
          401,
        );
      }
      if (
        !verifyCookieMutationOrigin(c.env, {
          origin: c.req.header("origin"),
          referer: c.req.header("referer"),
        })
      ) {
        return c.json(
          {
            error: {
              code: "CSRF_INVALID",
              message: "CSRF origin verification failed.",
              request_id: requestId,
            },
          },
          403,
        );
      }
      const csrfHeader = c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf");
      if (!verifyDoubleSubmitCsrf(cookieHeader, csrfHeader)) {
        return c.json(
          {
            error: {
              code: "CSRF_INVALID",
              message: "CSRF verification failed.",
              request_id: requestId,
            },
          },
          403,
        );
      }
    }

    const parsed = await readBoundedJsonObject(c, requestId);
    if (!parsed.ok) return parsed.response;
    const rec = parsed.value;
    const rawToken =
      typeof rec.invite_token === "string"
        ? rec.invite_token.trim()
        : typeof rec.token === "string"
          ? rec.token.trim()
          : "";
    if (!INVITE_TOKEN_RE.test(rawToken)) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Valid invite_token is required.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    // Check invite_token first before any session/email lookups.
    const nowIso = new Date().toISOString();
    const invite = await findInviteByRawToken(c.env.DB, rawToken);

    if (
      !invite ||
      invite.org_status !== "active" ||
      invite.status !== "pending" ||
      invite.expires_at <= nowIso
    ) {
      return c.json(
        {
          error: {
            code: "INVITE_INVALID",
            message: "Invitation is invalid or expired.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    let userId: string;
    let cookieSessionToRotate: { sessionHash: string; familyId: string | null } | null = null;

    if (bearerToken) {
      // Authenticate the invitee's active hum_ session (including TOTP 2FA verification).
      const sessionRow = await c.env.DB.prepare(
        `SELECT s.org_id, s.user_id, s.oauth_identity_id
         FROM human_sessions s
         LEFT JOIN human_identities i ON i.id = s.identity_id
         WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
           AND (s.identity_id IS NULL OR (i.status = 'active' AND i.user_id = s.user_id))
         LIMIT 1`,
      )
        .bind(await sha256Hex(bearerToken), nowIso)
        .first<{ org_id: string; user_id: string; oauth_identity_id: string | null }>();
      if (!sessionRow || !isId(sessionRow.user_id, "usr")) {
        return c.json(
          {
            error: {
              code: "SESSION_INVALID",
              message: "Human session is not valid.",
              request_id: requestId,
            },
          },
          401,
        );
      }
      if (isId(sessionRow.org_id, "org")) {
        const verifiedSession = await c.env.ORGANIZATION.getByName(
          `org:${sessionRow.org_id}`,
        ).verifyHumanSession({
          orgId: sessionRow.org_id,
          token: bearerToken,
        });
        if (verifiedSession.decision !== "ALLOW" || verifiedSession.userId !== sessionRow.user_id) {
          if (
            verifiedSession.reason === "TOTP_CHECK_FAILED" ||
            verifiedSession.reason === "STORAGE_ERROR"
          ) {
            return c.json(
              {
                error: {
                  code: verifiedSession.reason,
                  message: "Unable to verify human session right now.",
                  request_id: requestId,
                },
              },
              503,
            );
          }
          return c.json(
            {
              error: {
                code:
                  verifiedSession.reason === "TOTP_REQUIRED" ? "TOTP_REQUIRED" : "SESSION_INVALID",
                message:
                  verifiedSession.reason === "TOTP_REQUIRED"
                    ? "Two-factor TOTP verification is required."
                    : "Human session is not valid.",
                request_id: requestId,
              },
            },
            401,
          );
        }
      } else if (sessionRow.org_id === "") {
        // Workspace-less human session (newly registered user who does not belong to any org yet).
        const userExists = await c.env.DB.prepare(`SELECT id FROM human_users WHERE id = ? LIMIT 1`)
          .bind(sessionRow.user_id)
          .first<{ id: string }>();
        if (!userExists) {
          return c.json(
            {
              error: {
                code: "SESSION_INVALID",
                message: "Human session is not valid.",
                request_id: requestId,
              },
            },
            401,
          );
        }
        if (sessionRow.oauth_identity_id) {
          const oi = await c.env.DB.prepare(
            `SELECT 1 AS ok FROM oauth_identities WHERE id = ? AND user_id = ? LIMIT 1`,
          )
            .bind(sessionRow.oauth_identity_id, sessionRow.user_id)
            .first<{ ok: number }>();
          if (!oi) {
            return c.json(
              {
                error: {
                  code: "SESSION_INVALID",
                  message: "Human session is not valid.",
                  request_id: requestId,
                },
              },
              401,
            );
          }
        }
        const activeTotp = await hasActiveTotpFactor(c, sessionRow.user_id);
        if (activeTotp === null) {
          return c.json(
            {
              error: {
                code: "TOTP_CHECK_FAILED",
                message: "Unable to verify two-factor status.",
                request_id: requestId,
              },
            },
            503,
          );
        }
        if (activeTotp) {
          return c.json(
            {
              error: {
                code: "TOTP_REQUIRED",
                message: "Two-factor TOTP verification is required.",
                request_id: requestId,
              },
            },
            401,
          );
        }
      } else {
        return c.json(
          {
            error: {
              code: "SESSION_INVALID",
              message: "Human session is not valid.",
              request_id: requestId,
            },
          },
          401,
        );
      }
      userId = sessionRow.user_id;
    } else {
      // Authenticate via __Host-kumiro_session cookie + CSRF (allows empty or cross-workspace org_id).
      const sessionHash = await sha256Hex(rawCookieToken!);
      const cookieRow = await c.env.DB.prepare(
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
      if (!cookieRow || cookieRow.revoked_at || !isId(cookieRow.user_id, "usr")) {
        return c.json(
          {
            error: {
              code: "SESSION_INVALID",
              message: "Human session is not valid.",
              request_id: requestId,
            },
          },
          401,
        );
      }
      const createdMs = Date.parse(cookieRow.created_at);
      if (!Number.isFinite(createdMs) || Date.now() - createdMs > COOKIE_SESSION_MAX_AGE_MS) {
        return c.json(
          {
            error: {
              code: "SESSION_INVALID",
              message: "Human session has expired.",
              request_id: requestId,
            },
          },
          401,
        );
      }
      const csrfHeader = (
        c.req.header("x-csrf-token") ??
        c.req.header("x-kumiro-csrf") ??
        ""
      ).trim();
      const headerHash = await sha256Hex(csrfHeader);
      if (!sameSecret(headerHash, cookieRow.csrf_token_hash)) {
        return c.json(
          {
            error: {
              code: "CSRF_INVALID",
              message: "CSRF verification failed.",
              request_id: requestId,
            },
          },
          403,
        );
      }
      if (rawCookieToken!.startsWith(COOKIE_SESSION_PENDING_PREFIX)) {
        return c.json(
          {
            error: {
              code: "TOTP_REQUIRED",
              message: "Two-factor TOTP verification is required.",
              request_id: requestId,
            },
          },
          401,
        );
      }
      if (isId(cookieRow.org_id, "org")) {
        const [membership, sourceOrg] = await Promise.all([
          c.env.DB.prepare(
            `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
          )
            .bind(cookieRow.org_id, cookieRow.user_id)
            .first<{ status: string }>(),
          c.env.DB.prepare(
            `SELECT status, created_by_user_id FROM organizations WHERE id = ? LIMIT 1`,
          )
            .bind(cookieRow.org_id)
            .first<{ status: string; created_by_user_id: string }>(),
        ]);
        const activeMember =
          sourceOrg?.status === "active" &&
          (membership
            ? membership.status === "active"
            : sourceOrg.created_by_user_id === cookieRow.user_id);
        if (!activeMember) {
          return c.json(
            {
              error: {
                code: "SESSION_INVALID",
                message: "Human session is not valid.",
                request_id: requestId,
              },
            },
            401,
          );
        }
      } else if (cookieRow.org_id === "") {
        const userExists = await c.env.DB.prepare(`SELECT id FROM human_users WHERE id = ? LIMIT 1`)
          .bind(cookieRow.user_id)
          .first<{ id: string }>();
        if (!userExists) {
          return c.json(
            {
              error: {
                code: "SESSION_INVALID",
                message: "Human session is not valid.",
                request_id: requestId,
              },
            },
            401,
          );
        }
      } else {
        return c.json(
          {
            error: {
              code: "SESSION_INVALID",
              message: "Human session is not valid.",
              request_id: requestId,
            },
          },
          401,
        );
      }
      userId = cookieRow.user_id;
      cookieSessionToRotate = { sessionHash, familyId: cookieRow.family_id ?? null };
    }

    const accepted = await acceptInviteForVerifiedUser(c.env, {
      rawToken,
      userId,
      requestId,
    });
    if (!accepted.ok) {
      if (accepted.status === 404 || accepted.status === 410) {
        return c.json(
          {
            error: {
              code: "INVITE_INVALID",
              message:
                accepted.code === "INVITE_ALREADY_USED"
                  ? "Invitation was already used."
                  : "Invitation is invalid or expired.",
              request_id: requestId,
            },
          },
          400,
        );
      }
      return c.json(accepted.body, accepted.status);
    }

    if (cookieSessionToRotate) {
      await rotateCookieSessionToOrg(c, {
        orgId: accepted.orgId,
        userId,
        rotatedFromId: cookieSessionToRotate.sessionHash,
        familyId: cookieSessionToRotate.familyId,
      }).catch(() => {});
    }

    return c.json(
      {
        ok: true,
        org_id: accepted.orgId,
        org_name: accepted.orgName,
        user_id: userId,
        role: accepted.role,
        status: "active",
        policy_version: accepted.policyVersion,
      },
      200,
    );
  });

  // Update an existing member's role or add by verified user_id; email requests create a pending invite
  // and return a generic response (L4: never leaks email existence before authorization).
  app.post("/v1/orgs/:orgId/members", async (c) => {
    const requestId = c.get("requestId");
    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Organization not found.", request_id: requestId } },
        404,
      );
    }
    const caller = await verifyHumanCaller(c, orgId);
    if (!caller.ok) return caller.response;

    // L4: Enforce owner/admin permission BEFORE any email or user lookup.
    const mgr = await requireMemberManager(c, orgId, caller.userId);
    if (!mgr.ok) return mgr.response;

    const parsed = await readBoundedJsonObject(c, requestId);
    if (!parsed.ok) return parsed.response;
    const rec = parsed.value;
    const rawRole = typeof rec.role === "string" ? rec.role.trim() : "";
    if (!isHumanWorkspaceRole(rawRole)) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "role must be one of owner, admin, member, viewer.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const role: HumanWorkspaceRole = rawRole;

    const targetUserId = typeof rec.user_id === "string" ? rec.user_id.trim() : "";
    const rawEmail = typeof rec.email === "string" ? rec.email.trim().toLowerCase() : "";

    // L4: Email-based requests create a pending invite and return a generic response without leaking existence.
    if (!targetUserId && rawEmail) {
      if (!EMAIL_RE.test(rawEmail)) {
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "Valid email is required.",
              request_id: requestId,
            },
          },
          400,
        );
      }
      if (role === "owner" && !mgr.isPrimaryOwner) {
        return c.json(
          {
            error: {
              code: "NO_PERMISSION",
              message: "Only the primary owner can grant owner role.",
              request_id: requestId,
            },
          },
          403,
        );
      }
      if (mgr.callerRole === "admin" && role === "admin") {
        return c.json(
          {
            error: {
              code: "NO_PERMISSION",
              message: "Admins cannot invite admin role.",
              request_id: requestId,
            },
          },
          403,
        );
      }
      const emailHash = await sha256Hex(rawEmail);
      const rateLimited = await enforceInviteCreateRateLimit(c, orgId, emailHash, requestId);
      if (rateLimited) return rateLimited;
      const inviteSeatCheck = await assertEntitlement(c.env, orgId, { kind: "seats" });
      if (!inviteSeatCheck.ok) {
        return planLimitResponse(c, inviteSeatCheck.denial);
      }
      const inviteId = `hinv_${randomHex(16)}`;
      const rawToken = `kmr_inv_${randomHex(24)}`;
      const now = new Date();
      const createdAt = now.toISOString();
      const expiresAt = new Date(now.getTime() + INVITE_TTL_MS).toISOString();
      await c.env.DB.prepare(
        `INSERT INTO organization_human_invites
           (id, org_id, email_hash, role, invited_by_user_id, token_hash, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
        .bind(
          inviteId,
          orgId,
          emailHash,
          role,
          caller.userId,
          await sha256Hex(rawToken),
          expiresAt,
          createdAt,
        )
        .run();
      const emailQueued = await enqueueMemberInviteEmail(c.env, {
        orgId,
        inviteId,
        inviterUserId: caller.userId,
        toEmail: rawEmail,
        role,
        rawToken,
        expiresAt,
      });
      c.header("cache-control", "no-store");
      return c.json(
        {
          org_id: orgId,
          role,
          status: "invited",
          invite_id: inviteId,
          invite_token: rawToken,
          expires_at: expiresAt,
          email_queued: emailQueued,
          message: "If the email is eligible, an invitation has been created.",
        },
        202,
      );
    }

    if (!isId(targetUserId, "usr")) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Valid user_id or email is required.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const memberSeatCheck = await assertEntitlement(c.env, orgId, {
      kind: "seats",
      targetUserId,
    });
    if (!memberSeatCheck.ok) {
      return planLimitResponse(c, memberSeatCheck.denial);
    }

    const res = await c.env.ORGANIZATION.getByName(`org:${orgId}`).upsertHumanMember({
      orgId,
      actorType: "human",
      actorId: caller.userId,
      targetUserId,
      role,
    });
    if (res.decision !== "ALLOW") {
      return c.json(
        {
          error: {
            code: res.reason,
            message: "Human member update denied.",
            request_id: requestId,
          },
        },
        res.reason === "TENANT_BOUNDARY" ? 404 : 403,
      );
    }

    const syncNow = new Date().toISOString();
    await syncW7RoleBindingFromMembership(
      c.env.DB,
      orgId,
      targetUserId,
      role,
      caller.userId,
      syncNow,
    ).catch(() => {});
    if (role === "viewer") {
      await c.env.DB.prepare(
        `UPDATE w7_org_role_bindings
         SET role = 'guest', room_scope_json = '[]', granted_by = ?, updated_at = ?
         WHERE org_id = ? AND user_id = ? AND status = 'active' AND role != 'guest'`,
      )
        .bind(caller.userId, syncNow, orgId, targetUserId)
        .run()
        .catch(() => {});
    }

    return c.json(
      {
        org_id: orgId,
        user_id: targetUserId,
        role,
        status: "active",
        policy_version: res.policy_version,
      },
      201,
    );
  });

  // Update an active member's role among owner | admin | billing | member | guest.
  app.patch("/v1/orgs/:orgId/members/:userId", async (c) => {
    const requestId = c.get("requestId");
    const orgId = c.req.param("orgId");
    const targetUserId = c.req.param("userId");
    if (!isId(orgId, "org") || !isId(targetUserId, "usr")) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Organization or user not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }
    const caller = await verifyHumanCaller(c, orgId);
    if (!caller.ok) return caller.response;
    const mgr = await requireMemberManager(c, orgId, caller.userId);
    if (!mgr.ok) return mgr.response;

    const parsed = await readBoundedJsonObject(c, requestId);
    if (!parsed.ok) return parsed.response;
    const rec = parsed.value;
    const rawRole = typeof rec.role === "string" ? rec.role.trim() : "";
    if (!isTeamMemberRole(rawRole)) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "role must be one of owner, admin, billing, member, guest.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const nextRole: TeamMemberRole = rawRole;

    const [orgRow, targetUser, existingMember, existingBinding] = await Promise.all([
      c.env.DB.prepare(
        `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
      )
        .bind(orgId)
        .first<{ created_by_user_id: string }>(),
      c.env.DB.prepare(`SELECT id FROM human_users WHERE id = ? LIMIT 1`)
        .bind(targetUserId)
        .first<{ id: string }>(),
      c.env.DB.prepare(
        `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
      )
        .bind(orgId, targetUserId)
        .first<{ role: string; status: string }>(),
      c.env.DB.prepare(
        `SELECT role, room_scope_json, status FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ? LIMIT 1`,
      )
        .bind(orgId, targetUserId)
        .first<{ role: string; room_scope_json: string; status: string }>()
        .catch(() => null),
    ]);

    if (!orgRow || !targetUser) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Organization or user not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }
    const isTargetPrimaryOwner = targetUserId === orgRow.created_by_user_id;
    if (!isTargetPrimaryOwner && (!existingMember || existingMember.status !== "active")) {
      return c.json(
        {
          error: {
            code: "MEMBER_NOT_IN_ORG",
            message: "Target user is not an active member of this organization.",
            request_id: requestId,
          },
        },
        404,
      );
    }

    const currentIsOwner =
      isTargetPrimaryOwner ||
      existingMember?.role === "owner" ||
      (existingBinding?.status === "active" && existingBinding.role === "owner");
    const currentIsAdmin =
      !currentIsOwner &&
      (existingMember?.role === "admin" ||
        (existingBinding?.status === "active" && existingBinding.role === "admin"));

    if (nextRole === "owner" && !mgr.isPrimaryOwner) {
      return c.json(
        {
          error: {
            code: "NO_PERMISSION",
            message: "Only the primary owner can grant owner role.",
            request_id: requestId,
          },
        },
        403,
      );
    }
    if (
      mgr.callerRole === "admin" &&
      (nextRole === "owner" || nextRole === "admin" || currentIsOwner || currentIsAdmin)
    ) {
      return c.json(
        {
          error: {
            code: "NO_PERMISSION",
            message: "Admins cannot assign or modify owner or admin roles.",
            request_id: requestId,
          },
        },
        403,
      );
    }
    if (currentIsOwner && nextRole !== "owner" && !mgr.isPrimaryOwner) {
      return c.json(
        {
          error: {
            code: "NO_PERMISSION",
            message: "Only the primary owner can change an owner's role.",
            request_id: requestId,
          },
        },
        403,
      );
    }
    if (currentIsOwner && nextRole !== "owner") {
      const ownerCount = await countActiveOwners(c.env.DB, orgId);
      if (ownerCount <= 1) {
        return c.json(
          {
            error: {
              code: "LAST_OWNER",
              message: "Cannot demote the last owner of the organization.",
              request_id: requestId,
            },
          },
          409,
        );
      }
      if (isTargetPrimaryOwner) {
        return c.json(
          {
            error: {
              code: "NO_PERMISSION",
              message: "Transfer primary ownership before changing the primary owner's role.",
              request_id: requestId,
            },
          },
          403,
        );
      }
    }

    const mirroredRole = mapTeamRoleToMembership(nextRole);
    const res = await c.env.ORGANIZATION.getByName(`org:${orgId}`).upsertHumanMember({
      orgId,
      actorType: "human",
      actorId: caller.userId,
      targetUserId,
      role: mirroredRole,
    });
    if (res.decision !== "ALLOW") {
      return c.json(
        {
          error: {
            code: res.reason,
            message: "Human member role update denied.",
            request_id: requestId,
          },
        },
        res.reason === "TENANT_BOUNDARY" ? 404 : 403,
      );
    }

    const nowIso = new Date().toISOString();
    const roomScopeJson =
      nextRole === "guest" &&
      existingBinding?.status === "active" &&
      existingBinding.role === "guest"
        ? existingBinding.room_scope_json
        : "[]";
    const syncStmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO w7_org_role_bindings (
           id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
         ON CONFLICT(org_id, user_id) DO UPDATE SET
           role = excluded.role,
           room_scope_json = excluded.room_scope_json,
           granted_by = excluded.granted_by,
           status = 'active',
           updated_at = excluded.updated_at`,
      ).bind(
        `w7rb_${randomHex(16)}`,
        orgId,
        targetUserId,
        nextRole,
        roomScopeJson,
        caller.userId,
        nowIso,
        nowIso,
      ),
    ];
    if (nextRole === "billing" || (nextRole === "guest" && existingBinding?.role !== "guest")) {
      syncStmts.push(
        c.env.DB.prepare(
          `DELETE FROM room_roles
           WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
        ).bind(orgId, targetUserId),
      );
    }
    await c.env.DB.batch(syncStmts);

    return c.json(
      {
        ok: true,
        org_id: orgId,
        user_id: targetUserId,
        role: nextRole,
        status: "active",
        policy_version: res.policy_version,
      },
      200,
    );
  });

  // Remove a human member and immediately revoke their active sessions and created tokens in this org
  app.delete("/v1/orgs/:orgId/members/:userId", async (c) => {
    const requestId = c.get("requestId");
    const orgId = c.req.param("orgId");
    const targetUserId = c.req.param("userId");
    if (!isId(orgId, "org") || !isId(targetUserId, "usr")) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Organization or user not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }
    const caller = await verifyHumanCaller(c, orgId);
    if (!caller.ok) return caller.response;
    const mgr = await requireMemberManager(c, orgId, caller.userId);
    if (!mgr.ok) return mgr.response;

    const [orgRow, existingMember, existingBinding] = await Promise.all([
      c.env.DB.prepare(
        `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
      )
        .bind(orgId)
        .first<{ created_by_user_id: string }>(),
      c.env.DB.prepare(
        `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
      )
        .bind(orgId, targetUserId)
        .first<{ role: string; status: string }>(),
      c.env.DB.prepare(
        `SELECT role, status FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ? LIMIT 1`,
      )
        .bind(orgId, targetUserId)
        .first<{ role: string; status: string }>()
        .catch(() => null),
    ]);
    if (!orgRow) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Organization not found.", request_id: requestId } },
        404,
      );
    }

    const isTargetPrimaryOwner = targetUserId === orgRow.created_by_user_id;
    const targetIsOwner =
      isTargetPrimaryOwner ||
      (existingMember?.status === "active" && existingMember.role === "owner") ||
      (existingBinding?.status === "active" && existingBinding.role === "owner");
    const targetIsAdmin =
      !targetIsOwner &&
      ((existingMember?.status === "active" && existingMember.role === "admin") ||
        (existingBinding?.status === "active" && existingBinding.role === "admin"));

    if (mgr.callerRole === "admin" && (targetIsOwner || targetIsAdmin)) {
      return c.json(
        {
          error: {
            code: "NO_PERMISSION",
            message: "Admins cannot remove owner or admin members.",
            request_id: requestId,
          },
        },
        403,
      );
    }
    if (targetIsOwner) {
      const ownerCount = await countActiveOwners(c.env.DB, orgId);
      if (ownerCount <= 1) {
        return c.json(
          {
            error: {
              code: "LAST_OWNER",
              message: "Cannot remove the last owner of the organization.",
              request_id: requestId,
            },
          },
          409,
        );
      }
    }

    const res = await c.env.ORGANIZATION.getByName(`org:${orgId}`).removeHumanMember({
      orgId,
      actorType: "human",
      actorId: caller.userId,
      targetUserId,
    });
    if (res.decision !== "ALLOW") {
      return c.json(
        {
          error: {
            code: res.reason,
            message: "Human member removal denied.",
            request_id: requestId,
          },
        },
        res.reason === "TENANT_BOUNDARY" ? 404 : 403,
      );
    }

    await syncW7RoleBindingFromMembership(
      c.env.DB,
      orgId,
      targetUserId,
      "removed",
      caller.userId,
      new Date().toISOString(),
    ).catch(() => {});

    return c.json(
      {
        ok: true,
        org_id: orgId,
        user_id: targetUserId,
        status: "removed",
        policy_version: res.policy_version,
      },
      200,
    );
  });
}
