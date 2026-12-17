// Wave 6: Multi-human workspace memberships API (owner / admin / member / viewer)
// L4: Checks owner/admin permission BEFORE any email lookup, returns generic responses,
// and supports invite-accept workflow (POST /v1/orgs/:orgId/invites + POST /v1/invites/accept).
import type { Context, Hono } from "hono";
import { isId, sha256Hex } from "@ai-company/domain";
import { isHumanWorkspaceRole, type HumanWorkspaceRole } from "@ai-company/policy";
import { assertEntitlement, planLimitResponse } from "./entitlements";
import { randomHex } from "./gateway-auth";
import { isUltraFlagEnabled } from "./ultra-flags";
import { resolveW7HumanRole, syncW7RoleBindingFromMembership } from "./w7-team-enterprise-growth";

type Vars = { Bindings: Env; Variables: { requestId: string } };
type App = Hono<Vars>;
type Ctx = Context<Vars>;

const INVITE_TTL_MS = 7 * 86_400_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

async function verifyHumanCaller(
  c: Ctx,
  orgId: string,
): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
  const requestId = c.get("requestId");
  const auth = c.req.header("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!/^hum_[0-9a-f]{64}$/.test(token)) {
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
  const verified = await c.env.ORGANIZATION.getByName(`org:${orgId}`).verifyHumanSession({
    orgId,
    token,
  });
  if (verified.decision !== "ALLOW" || !verified.userId) {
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
  return { ok: true, userId: verified.userId };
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
    const [orgRow, memberRows] = await Promise.all([
      c.env.DB.prepare(
        `SELECT o.created_by_user_id AS user_id, u.display_name, o.created_at
         FROM organizations o
         JOIN human_users u ON u.id = o.created_by_user_id
         WHERE o.id = ? AND o.status = 'active'`,
      )
        .bind(orgId)
        .first<{ user_id: string; display_name: string; created_at: string }>(),
      c.env.DB.prepare(
        `SELECT m.user_id, u.display_name, m.role, m.status, m.invited_by_user_id, m.created_at, m.updated_at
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
        }>(),
    ]);

    if (!orgRow) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Organization not found.", request_id: requestId } },
        404,
      );
    }

    const byUser = new Map<
      string,
      {
        user_id: string;
        display_name: string;
        role: string;
        status: string;
        invited_by_user_id: string | null;
        created_at: string;
        updated_at: string;
      }
    >();
    byUser.set(orgRow.user_id, {
      user_id: orgRow.user_id,
      display_name: orgRow.display_name,
      role: "owner",
      status: "active",
      invited_by_user_id: orgRow.user_id,
      created_at: orgRow.created_at,
      updated_at: orgRow.created_at,
    });
    for (const row of memberRows.results ?? []) {
      byUser.set(row.user_id, {
        ...row,
        role: row.user_id === orgRow.user_id ? "owner" : row.role,
      });
    }
    return c.json({ members: [...byUser.values()] }, 200);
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

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid JSON body.", request_id: requestId } },
        400,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "Expected JSON object.", request_id: requestId },
        },
        400,
      );
    }
    const rec = body as Record<string, unknown>;
    const rawEmail = typeof rec.email === "string" ? rec.email.trim().toLowerCase() : "";
    const rawRole = typeof rec.role === "string" ? rec.role.trim() : "member";
    if (!EMAIL_RE.test(rawEmail) || !isHumanWorkspaceRole(rawRole)) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Valid email and role (owner/admin/member/viewer) are required.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    // L5: Only primary owner may invite with role 'owner'; admin may only invite member/viewer.
    if (rawRole === "owner" && !mgr.isPrimaryOwner) {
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
    if (mgr.callerRole === "admin" && rawRole === "admin") {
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
        await sha256Hex(rawEmail),
        rawRole,
        caller.userId,
        await sha256Hex(rawToken),
        expiresAt,
        createdAt,
      )
      .run();

    c.header("cache-control", "no-store");
    return c.json(
      {
        invite_id: inviteId,
        org_id: orgId,
        role: rawRole,
        status: "pending",
        invite_token: rawToken,
        expires_at: expiresAt,
      },
      201,
    );
  });

  // LOW/L4: Accept a pending workspace invitation.
  // Requires an authenticated human session of the invitee and validates invite_token first.
  app.post("/v1/invites/accept", async (c) => {
    const requestId = c.get("requestId");
    const auth = c.req.header("authorization") ?? "";
    const bearerToken = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!/^hum_[0-9a-f]{64}$/.test(bearerToken)) {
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

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid JSON body.", request_id: requestId } },
        400,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "Expected JSON object.", request_id: requestId },
        },
        400,
      );
    }
    const rec = body as Record<string, unknown>;
    const rawToken = typeof rec.invite_token === "string" ? rec.invite_token.trim() : "";
    if (!/^kmr_inv_[0-9a-f]{48}$/.test(rawToken)) {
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
    const invite = await c.env.DB.prepare(
      `SELECT id, org_id, email_hash, role, invited_by_user_id, status, expires_at
       FROM organization_human_invites
       WHERE token_hash = ?`,
    )
      .bind(await sha256Hex(rawToken))
      .first<{
        id: string;
        org_id: string;
        email_hash: string;
        role: HumanWorkspaceRole;
        invited_by_user_id: string;
        status: string;
        expires_at: string;
      }>();

    if (!invite || invite.status !== "pending" || invite.expires_at <= nowIso) {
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

    // Authenticate the invitee's active human session (including TOTP 2FA verification).
    const sessionRow = await c.env.DB.prepare(
      `SELECT s.org_id, s.user_id
       FROM human_sessions s
       LEFT JOIN human_identities i ON i.id = s.identity_id
       WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
         AND (s.identity_id IS NULL OR (i.status = 'active' AND i.user_id = s.user_id))
       LIMIT 1`,
    )
      .bind(await sha256Hex(bearerToken), nowIso)
      .first<{ org_id: string; user_id: string }>();
    if (!sessionRow || !isId(sessionRow.org_id, "org") || !isId(sessionRow.user_id, "usr")) {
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
    const verifiedSession = await c.env.ORGANIZATION.getByName(
      `org:${sessionRow.org_id}`,
    ).verifyHumanSession({
      orgId: sessionRow.org_id,
      token: bearerToken,
    });
    if (verifiedSession.decision !== "ALLOW" || verifiedSession.userId !== sessionRow.user_id) {
      return c.json(
        {
          error: {
            code: verifiedSession.reason === "TOTP_REQUIRED" ? "TOTP_REQUIRED" : "SESSION_INVALID",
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
    const userId = sessionRow.user_id;

    // Verify the authenticated session user actually owns a verified email matching invite.email_hash.
    const verifiedEmails = await c.env.DB.prepare(
      `SELECT lower(email) AS email FROM email_verified_identities WHERE user_id = ?
       UNION
       SELECT lower(email) AS email FROM oauth_identities WHERE user_id = ? AND email IS NOT NULL
       UNION
       SELECT lower(email) AS email FROM human_identities WHERE user_id = ? AND status = 'active' AND email IS NOT NULL`,
    )
      .bind(userId, userId, userId)
      .all<{ email: string }>();

    let emailMatches = false;
    for (const row of verifiedEmails.results ?? []) {
      const normalized = row.email?.trim().toLowerCase() ?? "";
      if (normalized && (await sha256Hex(normalized)) === invite.email_hash) {
        emailMatches = true;
        break;
      }
    }
    if (!emailMatches) {
      return c.json(
        {
          error: {
            code: "INVITE_INVALID",
            message: "Invitation does not match the signed-in account.",
            request_id: requestId,
          },
        },
        403,
      );
    }

    const seatCheck = await assertEntitlement(c.env, invite.org_id, {
      kind: "seats",
      excludeInviteId: invite.id,
      targetUserId: userId,
    });
    if (!seatCheck.ok) {
      return planLimitResponse(c, seatCheck.denial);
    }

    const consumed = await c.env.DB.prepare(
      `UPDATE organization_human_invites
       SET status = 'accepted', accepted_by_user_id = ?, accepted_at = ?
       WHERE id = ? AND status = 'pending' AND expires_at > ?`,
    )
      .bind(userId, nowIso, invite.id, nowIso)
      .run();
    if ((consumed.meta?.changes ?? 0) !== 1) {
      return c.json(
        {
          error: {
            code: "INVITE_INVALID",
            message: "Invitation was already used.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const upserted = await c.env.ORGANIZATION.getByName(`org:${invite.org_id}`).upsertHumanMember({
      orgId: invite.org_id,
      actorType: "human",
      actorId: invite.invited_by_user_id,
      targetUserId: userId,
      role: invite.role,
    });
    if (upserted.decision !== "ALLOW") {
      return c.json(
        {
          error: {
            code: upserted.reason,
            message: "Could not activate membership.",
            request_id: requestId,
          },
        },
        403,
      );
    }

    await syncW7RoleBindingFromMembership(
      c.env.DB,
      invite.org_id,
      userId,
      invite.role,
      invite.invited_by_user_id,
      nowIso,
    ).catch(() => {});

    return c.json(
      {
        org_id: invite.org_id,
        user_id: userId,
        role: invite.role,
        status: "active",
        policy_version: upserted.policy_version,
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

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid JSON body.", request_id: requestId } },
        400,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "Expected JSON object.", request_id: requestId },
        },
        400,
      );
    }
    const rec = body as Record<string, unknown>;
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
          await sha256Hex(rawEmail),
          role,
          caller.userId,
          await sha256Hex(rawToken),
          expiresAt,
          createdAt,
        )
        .run();
      c.header("cache-control", "no-store");
      return c.json(
        {
          org_id: orgId,
          role,
          status: "invited",
          invite_id: inviteId,
          invite_token: rawToken,
          expires_at: expiresAt,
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
        org_id: orgId,
        user_id: targetUserId,
        status: "removed",
        policy_version: res.policy_version,
      },
      200,
    );
  });
}
