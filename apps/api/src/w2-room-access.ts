import { isId } from "@ai-company/domain";
import type { Context } from "hono";
import { resolveHttpPrincipal } from "./http-principal";
import type { RoomActor } from "./room-access";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const READONLY_SCOPES = new Set(["room.read", "task.read", "artifact.read"]);

/**
 * Resolves room membership, role, and org RBAC for W2 endpoints without
 * coupling access to `V7_GATEWAY_ENABLED`, supporting both bearer tokens and cookie + CSRF auth.
 */
export async function w2RoomAccess(c: Ctx, scope = "room.read"): Promise<Response | RoomActor> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  const requestId = c.get("requestId");
  const fail = (status: 401 | 403 | 404, code: string, message: string) =>
    c.json({ error: { code, message, request_id: requestId } }, status);

  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return fail(404, "NOT_FOUND", "Room was not found.");
  }

  const auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    scope,
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  const { actorType, actorId } = auth;
  if (auth.decision !== "ALLOW" || !actorType || !actorId) {
    if (auth.reason === "TENANT_BOUNDARY") {
      return fail(404, "NOT_FOUND", "Room was not found.");
    }
    if (
      auth.reason === "SESSION_INVALID" ||
      auth.reason === "SESSION_EXPIRED" ||
      auth.reason === "TOTP_REQUIRED"
    ) {
      return fail(401, auth.reason, "Authentication failed.");
    }
    if (
      auth.reason === "TOKEN_ROOM_SCOPE_MISMATCH" ||
      auth.reason === "SCOPE_ATTENUATED_DENIED" ||
      auth.reason === "CSRF_INVALID"
    ) {
      return fail(403, auth.reason, "Permission denied.");
    }
    return fail(403, "FORBIDDEN", "Permission denied.");
  }

  const row = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner, rr.role,
       EXISTS(SELECT 1 FROM room_memberships m WHERE m.org_id=r.org_id AND m.room_id=r.id AND m.employee_id=? AND m.status='active') AS joined,
       EXISTS(SELECT 1 FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active') AS active,
       (SELECT h.role FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active' LIMIT 1) AS org_role,
       (SELECT e.moderation_mode FROM employees e WHERE e.org_id=r.org_id AND e.id=? LIMIT 1) AS moderation_mode
     FROM rooms r
     JOIN organizations o ON o.id=r.org_id AND o.status='active'
     LEFT JOIN room_roles rr ON rr.org_id=r.org_id AND rr.room_id=r.id AND rr.actor_type=? AND rr.actor_id=?
     WHERE r.org_id=? AND r.id=? AND r.status='active'`,
  )
    .bind(actorId, actorId, actorId, actorId, actorType, actorId, orgId, roomId)
    .first<{
      owner: string;
      role: RoomActor["role"] | null;
      joined: number;
      active: number;
      org_role: string | null;
      moderation_mode: string | null;
    }>();

  if (!row) {
    return fail(404, "NOT_FOUND", "Room was not found.");
  }

  const isOwner = actorType === "human" && (actorId === row.owner || row.org_role === "owner");
  if (actorType === "employee" ? !row.joined : !isOwner && !(row.active && row.role)) {
    return fail(403, "FORBIDDEN", "Actor does not have access to this room.");
  }

  const role: RoomActor["role"] = isOwner ? "owner" : (row.role ?? "member");
  if (role === "agent_readonly" && !READONLY_SCOPES.has(scope)) {
    return fail(403, "FORBIDDEN", "Read-only agents cannot perform mutations.");
  }
  if (
    actorType === "employee" &&
    row.moderation_mode === "read_only" &&
    !READONLY_SCOPES.has(scope)
  ) {
    return fail(403, "AGENT_READ_ONLY", "Read-only agents cannot perform mutations.");
  }
  if (actorType === "human") {
    const w7Rbac = await enforceW7RoomRbacIfEnabled(c.env, orgId, actorId, roomId, scope);
    if (!w7Rbac.allow) {
      return fail(403, "FORBIDDEN", "W7 role policy forbids access to this room.");
    }
  }

  const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType,
    actorId,
    action: scope,
    resourceType: "room",
    resourceId: roomId,
  });
  if (permission.decision !== "ALLOW") {
    return fail(403, "FORBIDDEN", "Permission denied.");
  }

  return { orgId, roomId, actorType, actorId, role };
}
