import { isId } from "@ai-company/domain";
import type { Context } from "hono";
import { extractCookieSessionToken, resolveHttpPrincipal } from "./http-principal";
import { readJsonObj } from "./push-queue";
import { roomAccess, type ApiApp, type RoomActor } from "./room-access";
import { isV7GatewayEnabled } from "./v7-flag";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";

type BudgetCtx = Context<{ Bindings: Env; Variables: { requestId: string } }>;

function isInteractiveHumanAuth(c: BudgetCtx): boolean {
  const auth = c.req.header("authorization");
  if (auth) {
    return /^Bearer hum_[0-9a-f]{64}$/.test(auth.trim());
  }
  return Boolean(extractCookieSessionToken(c.req.header("cookie")));
}

async function cookieAwareRoomAccess(
  c: BudgetCtx,
  scope = "room.read",
): Promise<Response | RoomActor> {
  const cookieHeader = c.req.header("cookie");
  if (c.req.header("authorization") || !cookieHeader) {
    return roomAccess(c, scope);
  }
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  const missing = () => c.json({ error: { code: "NOT_FOUND" } }, 404);
  const denied = () => c.json({ error: { code: "FORBIDDEN" } }, 403);
  if (!isV7GatewayEnabled(c.env) || !isId(orgId, "org") || !isId(roomId, "room")) return missing();

  const auth = await resolveHttpPrincipal(c.env, orgId, undefined, undefined, scope, {
    cookieHeader,
    method: c.req.method,
    csrfHeader: c.req.header("x-csrf-token"),
    request: c.req.raw,
  });
  if (auth.decision !== "ALLOW" || auth.actorType !== "human" || !auth.actorId) {
    if (auth.reason === "TENANT_BOUNDARY") return missing();
    if (auth.reason === "CSRF_INVALID") return c.json({ error: { code: "CSRF_INVALID" } }, 403);
    return auth.reason === "SESSION_INVALID"
      ? c.json({ error: { code: "SESSION_INVALID" } }, 401)
      : denied();
  }
  const row = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner, rr.role,
    EXISTS(SELECT 1 FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active') AS active
    FROM rooms r JOIN organizations o ON o.id=r.org_id AND o.status='active'
    LEFT JOIN room_roles rr ON rr.org_id=r.org_id AND rr.room_id=r.id AND rr.actor_type='human' AND rr.actor_id=?
    WHERE r.org_id=? AND r.id=? AND r.status='active'`,
  )
    .bind(auth.actorId, auth.actorId, orgId, roomId)
    .first<{ owner: string; role: RoomActor["role"] | null; active: number }>();
  if (!row) return missing();
  const isOwner = auth.actorId === row.owner;
  if (!isOwner && !(row.active && row.role)) return denied();
  const role: RoomActor["role"] = isOwner ? "owner" : (row.role ?? "member");
  const w7Rbac = await enforceW7RoomRbacIfEnabled(c.env, orgId, auth.actorId, roomId, scope);
  if (!w7Rbac.allow) return denied();
  const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: "human",
    actorId: auth.actorId,
    action: scope,
    resourceType: "room",
    resourceId: roomId,
  });
  if (permission.decision !== "ALLOW") return denied();
  return { orgId, roomId, actorType: "human", actorId: auth.actorId, role };
}

const ops = "/orgs/:orgId/rooms/:roomId/ops";
const fields = "monthly_budget_cents,approval_threshold_cents,summary_employee_id";
const cents = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function registerRoomBudget(app: ApiApp) {
  app.get(`${ops}/budget`, async (c) => {
    const a = await cookieAwareRoomAccess(c);
    if (a instanceof Response) return a;
    const budget = await c.env.DB.prepare(
      `SELECT ${fields} FROM room_budgets WHERE org_id=? AND room_id=?`,
    )
      .bind(a.orgId, a.roomId)
      .first();
    return c.json({ budget });
  });
  app.put(`${ops}/budget`, async (c) => {
    const a = await cookieAwareRoomAccess(c, "organization.policy.manage");
    if (a instanceof Response) return a;
    if (a.actorType !== "human" || a.role !== "owner" || !isInteractiveHumanAuth(c))
      return c.json({ error: { code: "FORBIDDEN" } }, 403);
    const body = await readJsonObj(c);
    const cap = body?.monthly_budget_cents,
      threshold = body?.approval_threshold_cents ?? null;
    const employee = body?.summary_employee_id ?? null;
    if (
      !cents(cap) ||
      (threshold !== null && !cents(threshold)) ||
      (employee !== null && (typeof employee !== "string" || !isId(employee, "emp")))
    )
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const budget = await c.env.DB.prepare(
      `INSERT INTO room_budgets(org_id,room_id,${fields},revision,updated_by)
       SELECT ?,?,?,?,?,?,? WHERE ? IS NULL OR EXISTS (SELECT 1 FROM room_memberships
         WHERE org_id=? AND room_id=? AND employee_id=? AND status='active')
       ON CONFLICT(org_id,room_id) DO UPDATE SET monthly_budget_cents=excluded.monthly_budget_cents,
         approval_threshold_cents=excluded.approval_threshold_cents,summary_employee_id=excluded.summary_employee_id,
         revision=excluded.revision,updated_by=excluded.updated_by RETURNING ${fields}`,
    )
      .bind(
        a.orgId,
        a.roomId,
        cap,
        threshold,
        employee,
        crypto.randomUUID(),
        a.actorId,
        employee,
        a.orgId,
        a.roomId,
        employee,
      )
      .first();
    return budget ? c.json({ budget }) : c.json({ error: { code: "NOT_FOUND" } }, 404);
  });
  app.get(`${ops}/usage`, async (c) => {
    const a = await cookieAwareRoomAccess(c);
    if (a instanceof Response) return a;
    const period = c.req.query("period_key") ?? new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[012])$/.test(period))
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const totals = `count(*) runs, coalesce(sum(prompt_tokens),0) prompt_tokens,
      coalesce(sum(completion_tokens),0) completion_tokens, round(coalesce(sum(estimated_cost_cents),0),4) cost_cents`;
    const { results } = await c.env.DB.prepare(
      `WITH usage AS (SELECT * FROM hosted_runner_runs WHERE org_id=? AND room_id=? AND period_key=? AND status!='budget_exceeded')
       SELECT NULL employee_id, ${totals} FROM usage UNION ALL SELECT employee_id, ${totals} FROM usage GROUP BY employee_id`,
    )
      .bind(a.orgId, a.roomId, period)
      .all();
    const [room, ...agents] = results;
    return c.json({ period_key: period, room, agents });
  });
}
