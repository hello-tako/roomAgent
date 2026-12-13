// Wave 6: Multi-human workspace memberships API (owner / admin / member / viewer).
import type { Context, Hono } from "hono";
import { isId } from "@ai-company/domain";
import { isHumanWorkspaceRole, type HumanWorkspaceRole } from "@ai-company/policy";

type Vars = { Bindings: Env; Variables: { requestId: string } };
type App = Hono<Vars>;
type Ctx = Context<Vars>;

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

  // Add or update a human member's workspace role (owner/admin/member/viewer)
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

    let targetUserId = typeof rec.user_id === "string" ? rec.user_id.trim() : "";
    if (!targetUserId && typeof rec.email === "string" && rec.email.trim()) {
      const email = rec.email.trim().toLowerCase();
      const [otpId, oauthId, accessId] = await Promise.all([
        c.env.DB.prepare(`SELECT user_id FROM email_verified_identities WHERE email = ?`)
          .bind(email)
          .first<{ user_id: string }>(),
        c.env.DB.prepare(
          `SELECT user_id FROM oauth_identities WHERE lower(email) = lower(?) LIMIT 1`,
        )
          .bind(email)
          .first<{ user_id: string }>(),
        c.env.DB.prepare(
          `SELECT user_id FROM human_identities WHERE lower(email) = lower(?) AND status = 'active' LIMIT 1`,
        )
          .bind(email)
          .first<{ user_id: string }>(),
      ]);
      targetUserId = otpId?.user_id ?? oauthId?.user_id ?? accessId?.user_id ?? "";
    }
    if (!isId(targetUserId, "usr")) {
      return c.json(
        {
          error: {
            code: "USER_NOT_FOUND",
            message: "Target user_id or verified email was not found.",
            request_id: requestId,
          },
        },
        404,
      );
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

  // Remove a human member and immediately revoke their active sessions in this org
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
