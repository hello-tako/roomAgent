import { isId } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { resolveHttpPrincipal } from "./http-principal";
import { readJsonObj } from "./push-queue";
import { isV7GatewayEnabled } from "./v7-flag";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";

type Bindings = { Bindings: Env; Variables: { requestId: string } };
export type ApiApp = Hono<Bindings>;
export type RoomActor = {
  orgId: string;
  roomId: string;
  actorType: "human" | "employee";
  actorId: string;
  role: "owner" | "approver" | "member" | "agent_readonly";
};

export async function roomAccess(
  c: Context<Bindings>,
  scope = "room.read",
): Promise<Response | RoomActor> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  const missing = () => c.json({ error: { code: "NOT_FOUND" } }, 404);
  const denied = () => c.json({ error: { code: "FORBIDDEN" } }, 403);
  if (!isV7GatewayEnabled(c.env) || !isId(orgId, "org") || !isId(roomId, "room")) return missing();
  const auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    scope,
    c.req.raw,
  );
  const { actorType, actorId } = auth;
  if (auth.decision !== "ALLOW" || !actorType || !actorId) {
    if (auth.reason === "TENANT_BOUNDARY") return missing();
    if (
      auth.reason === "SESSION_INVALID" ||
      auth.reason === "SESSION_EXPIRED" ||
      auth.reason === "TOTP_REQUIRED"
    ) {
      return c.json({ error: { code: auth.reason } }, 401);
    }
    if (
      auth.reason === "CSRF_INVALID" ||
      auth.reason === "TOKEN_ROOM_SCOPE_MISMATCH" ||
      auth.reason === "SCOPE_ATTENUATED_DENIED"
    ) {
      return c.json({ error: { code: auth.reason } }, 403);
    }
    return denied();
  }
  const row = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner, rr.role,
    EXISTS(SELECT 1 FROM room_memberships m WHERE m.org_id=r.org_id AND m.room_id=r.id AND m.employee_id=? AND m.status='active') AS joined,
    EXISTS(SELECT 1 FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active') AS active,
    (SELECT e.moderation_mode FROM employees e WHERE e.org_id=r.org_id AND e.id=? LIMIT 1) AS moderation_mode
    FROM rooms r JOIN organizations o ON o.id=r.org_id AND o.status='active'
    LEFT JOIN room_roles rr ON rr.org_id=r.org_id AND rr.room_id=r.id AND rr.actor_type=? AND rr.actor_id=?
    WHERE r.org_id=? AND r.id=? AND r.status='active'`,
  )
    .bind(actorId, actorId, actorId, actorType, actorId, orgId, roomId)
    .first<{
      owner: string;
      role: RoomActor["role"] | null;
      joined: number;
      active: number;
      moderation_mode: string | null;
    }>();
  if (!row) return missing();
  const isOwner = actorType === "human" && actorId === row.owner;
  if (actorType === "employee" ? !row.joined : !isOwner && !(row.active && row.role))
    return denied();
  const role = isOwner ? "owner" : (row.role ?? "member");
  const isReadonlyScope = ["room.read", "task.read", "artifact.read"].includes(scope);
  if (role === "agent_readonly" && !isReadonlyScope) return denied();
  if (actorType === "employee" && row.moderation_mode === "read_only" && !isReadonlyScope) {
    return c.json({ error: { code: "AGENT_READ_ONLY" } }, 403);
  }
  if (actorType === "human") {
    const w7Rbac = await enforceW7RoomRbacIfEnabled(c.env, orgId, actorId, roomId, scope);
    if (!w7Rbac.allow) return denied();
  }
  const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType,
    actorId,
    action: scope,
    resourceType: "room",
    resourceId: roomId,
  });
  if (permission.decision !== "ALLOW") return denied();
  return { orgId, roomId, actorType, actorId, role };
}

export async function recordRoomActivity(
  db: D1Database,
  actor: RoomActor,
  action: string,
  subject: string,
) {
  await db
    .prepare("INSERT INTO room_activity(org_id,room_id,actor_id,action,subject) VALUES (?,?,?,?,?)")
    .bind(actor.orgId, actor.roomId, actor.actorId, action, subject)
    .run();
}

export function registerRoomRoles(app: ApiApp) {
  app.get("/orgs/:orgId/rooms/:roomId/ops/audit", async (c) => {
    const actor = await roomAccess(c);
    if (actor instanceof Response) return actor;
    if (actor.role !== "owner" && actor.role !== "approver")
      return c.json({ error: { code: "FORBIDDEN" } }, 403);
    const before = Number(c.req.query("before") ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before < 1)
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const rows = await c.env.DB.prepare(
      "SELECT id,actor_id,action,subject,created_at FROM room_activity WHERE org_id=? AND room_id=? AND id<? ORDER BY id DESC LIMIT 100",
    )
      .bind(actor.orgId, actor.roomId, before)
      .all();
    return c.json({ events: rows.results });
  });
  app.put("/orgs/:orgId/rooms/:roomId/ops/roles/:actorId", async (c) => {
    const actor = await roomAccess(c, "agent.invite");
    if (actor instanceof Response) return actor;
    if (actor.role !== "owner") return c.json({ error: { code: "FORBIDDEN" } }, 403);
    const id = c.req.param("actorId");
    const body = await readJsonObj(c);
    const role = body?.role;
    const employee = isId(id, "emp");
    if (
      (!employee && !isId(id, "usr")) ||
      id === actor.actorId ||
      (role !== "member" &&
        (employee ? role !== "agent_readonly" : role !== "approver" && role !== null))
    )
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const { orgId, roomId } = actor;
    if (role === null) {
      const removed = await c.env.DB.prepare(
        "DELETE FROM room_roles WHERE org_id=? AND room_id=? AND actor_type='human' AND actor_id=?",
      )
        .bind(orgId, roomId, id)
        .run();
      if (!removed.meta.changes) return c.json({ actor_id: id, role });
    } else {
      const membership = employee
        ? "SELECT 1 FROM room_memberships WHERE org_id=? AND room_id=? AND employee_id=? AND status='active'"
        : "SELECT 1 FROM organization_human_memberships WHERE org_id=? AND user_id=? AND status='active'";
      const result = await c.env.DB.prepare(
        `INSERT INTO room_roles(org_id,room_id,actor_type,actor_id,role)
        SELECT ?,?,?,?,? WHERE EXISTS (${membership}) ON CONFLICT(org_id,room_id,actor_type,actor_id) DO UPDATE SET role=excluded.role`,
      )
        .bind(
          orgId,
          roomId,
          employee ? "employee" : "human",
          id,
          role,
          orgId,
          ...(employee ? [roomId] : []),
          id,
        )
        .run();
      if (!result.meta.changes) return c.json({ error: { code: "NOT_FOUND" } }, 404);
    }
    await recordRoomActivity(c.env.DB, actor, `role.${role ?? "removed"}`, id);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "role.change",
      action: `room.role.${role ?? "removed"}`,
      targetType: employee ? "employee" : "human",
      targetId: id,
      metadata: { room_id: roomId, role: role ?? null },
    });
    return c.json({ actor_id: id, role });
  });
}
