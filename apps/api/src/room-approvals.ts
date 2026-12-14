import { sha256Hex } from "@ai-company/domain";
import { recordRoomActivity, roomAccess, type ApiApp } from "./room-access";
import { isV7GatewayEnabled } from "./v7-flag";

interface RoomAction {
  orgId: string;
  roomId: string;
  actorId: string;
  action: "merge" | "external" | "runner" | "delete";
  target: string;
  job?: unknown;
}

// Transport retries can change these two fields. Nested payload keys remain significant.
function canonicalJob(json: string) {
  const job = JSON.parse(json);
  delete job.attempt;
  delete job.replay;
  return JSON.stringify(job, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, value[k]]),
        )
      : value,
  );
}

const cutoff = () => new Date(Date.now() - 86_400_000).toISOString();
const outbound = `(SELECT subject FROM room_activity WHERE org_id=r.org_id AND room_id=r.id
  AND action='approval.policy.outbound' ORDER BY id DESC LIMIT 1)='true'`;

// Internal callers supply the concrete action. There is no client-created grant or job.
export async function authorizeRoomAction(env: Env, input: RoomAction): Promise<boolean> {
  const { orgId, roomId, actorId, action, target, job } = input;
  if (!isV7GatewayEnabled(env) || !actorId || !target || target.length > 1024) return false;
  const json = job == null ? null : JSON.stringify(job);
  if (json && new TextEncoder().encode(json).length > 65536) throw new Error("JOB_TOO_LARGE");
  const hash = json ? await sha256Hex(canonicalJob(json)) : "";
  // The partial unique index and UPSERT serialize duplicate arrivals and grant consumption.
  const insert = env.DB.prepare(
    `INSERT INTO room_approvals(id,org_id,room_id,actor_id,action,target,job_hash,job_json,created_at)
     SELECT ?,r.org_id,r.id,?,?,?,?,?,? FROM rooms r JOIN organizations o ON o.id=r.org_id
     WHERE r.org_id=? AND r.id=? AND r.status='active' AND o.status='active'
       AND (?!='delete' OR o.created_by_user_id=?)
       AND NOT EXISTS (SELECT 1 FROM room_approvals a WHERE a.org_id=r.org_id AND a.room_id=r.id
         AND a.actor_id=? AND a.action=? AND a.target=? AND a.job_hash=? AND a.job_hash!=''
         AND a.status IN ('consumed','rejected'))
     ON CONFLICT DO UPDATE SET status='consumed', consumed_at=excluded.created_at, job_json=NULL
     WHERE room_approvals.status='approved' AND room_approvals.created_at>?
       AND (room_approvals.action!='merge' OR room_approvals.actor_id!=room_approvals.decided_by) AND EXISTS (
       SELECT 1 FROM organizations o WHERE o.id=room_approvals.org_id AND
       (o.created_by_user_id=room_approvals.decided_by OR EXISTS (
         SELECT 1 FROM room_roles a JOIN organization_human_memberships m
           ON m.org_id=a.org_id AND m.user_id=a.actor_id AND m.status='active'
         WHERE a.org_id=o.id AND a.room_id=room_approvals.room_id AND a.role='approver'
           AND a.actor_id=room_approvals.decided_by))) RETURNING status`,
  ).bind(
    crypto.randomUUID(),
    actorId,
    action,
    target,
    hash,
    json,
    new Date().toISOString(),
    orgId,
    roomId,
    action,
    actorId,
    actorId,
    action,
    target,
    hash,
    cutoff(),
  );
  // Free the open-key constraint on expiry. Activity retains the old request and decisions.
  const [, result] = await env.DB.batch<{ status: string }>([
    env.DB.prepare(
      `DELETE FROM room_approvals WHERE org_id=? AND room_id=? AND actor_id=?
      AND action=? AND target=? AND job_hash=? AND status IN ('pending','approved') AND created_at<=?`,
    ).bind(orgId, roomId, actorId, action, target, hash, cutoff()),
    insert,
  ]);
  return result?.results[0]?.status === "consumed";
}

// Interactive merge callers have already passed the V6 artifact.approve checks.
export async function managedRoomAction(env: Env, input: RoomAction, interactive = false) {
  if (!isV7GatewayEnabled(env)) return true;
  const { orgId, roomId, actorId } = input;
  const room = await env.DB.prepare(
    `SELECT (EXISTS(SELECT 1 FROM room_roles WHERE org_id=r.org_id AND room_id=r.id) OR
        EXISTS(SELECT 1 FROM room_activity WHERE org_id=r.org_id AND room_id=r.id
          AND action='role.removed')) AS managed,
       (o.created_by_user_id=? OR EXISTS (SELECT 1 FROM room_roles rr
          JOIN organization_human_memberships h ON h.org_id=rr.org_id AND h.user_id=rr.actor_id
          WHERE rr.org_id=r.org_id AND rr.room_id=r.id AND rr.actor_type='human'
            AND rr.actor_id=? AND h.status='active') OR EXISTS (
          SELECT 1 FROM room_memberships m JOIN employees e ON e.org_id=m.org_id AND e.id=m.employee_id
          WHERE m.org_id=r.org_id AND m.room_id=r.id AND m.employee_id=?
            AND m.status='active' AND e.status='active' AND NOT EXISTS (
              SELECT 1 FROM room_roles WHERE org_id=r.org_id AND room_id=r.id
                AND actor_id=m.employee_id AND role='agent_readonly'))) AS allowed
     FROM rooms r JOIN organizations o ON o.id=r.org_id
     WHERE r.org_id=? AND r.id=? AND r.status='active' AND o.status='active'`,
  )
    .bind(actorId, actorId, actorId, orgId, roomId)
    .first<{ managed: number; allowed: number }>();
  if (!room) return null;
  if (interactive && input.action === "merge" && !room.managed) return true;
  return room.allowed ? authorizeRoomAction(env, input) : null;
}

export async function requiresOutboundApproval(env: Env, orgId: string, roomId: string) {
  if (!isV7GatewayEnabled(env)) return false;
  const room = await env.DB.prepare(
    `SELECT ${outbound} AS required FROM rooms r JOIN organizations o ON o.id=r.org_id
    WHERE r.org_id=? AND r.id=? AND r.status='active' AND o.status='active'`,
  )
    .bind(orgId, roomId)
    .first<{ required: number | null }>();
  return room ? !!room.required : null;
}

export class DeliveryInProgress extends Error {}

// The canonical hash includes delivery_id (or bridge/event/seq), content and sender.
// A consumed grant survives a crash. Only one worker may send during the short lease.
export async function externalApproval(
  env: Env,
  job: { org_id: string; attempt: number },
  roomId: string,
  actorId: string,
  target: string,
) {
  const { org_id: orgId, attempt } = job;
  const required = await requiresOutboundApproval(env, orgId, roomId);
  if (required === null) return null;
  if (!required) return {};
  const input = { orgId, roomId, actorId, action: "external" as const, job, target };
  const result = actorId.startsWith("emp_")
    ? await managedRoomAction(env, input)
    : await authorizeRoomAction(env, input);
  if (result === null) return null;
  const hash = await sha256Hex(canonicalJob(JSON.stringify(job)));
  const now = new Date().toISOString();
  // NULL = consumed, negative = sending, positive = next allowed attempt, zero = finished.
  // Recover the previous attempt too if publishing its retry crashed.
  // Expiry applies to first consumption. Retries resume the same unfinished delivery.
  const key = [orgId, roomId, actorId, target, hash];
  const match = `org_id=? AND room_id=? AND actor_id=? AND action='external' AND target=?
    AND job_hash=? AND status='consumed'`;
  const row = await env.DB.prepare(
    `UPDATE room_approvals SET retry_attempt=?,dispatched_at=? WHERE ${match}
      AND (retry_attempt IS NULL OR retry_attempt=? OR (retry_attempt IN (?,?) AND dispatched_at<?)) RETURNING id`,
  )
    .bind(
      -attempt,
      now,
      ...key,
      attempt,
      -attempt,
      attempt + 1,
      new Date(Date.now() - 15_000).toISOString(),
    )
    .first<{ id: string }>();
  if (!row) {
    const busy = await env.DB.prepare(
      `SELECT 1 FROM room_approvals WHERE ${match} AND retry_attempt IN (?,?)`,
    )
      .bind(...key, -attempt, attempt + 1)
      .first();
    if (busy) throw new DeliveryInProgress();
    return null;
  }
  return {
    finish: async (retry = false) => {
      await env.DB.prepare(
        `UPDATE room_approvals SET retry_attempt=? WHERE id=? AND dispatched_at=? AND retry_attempt=?`,
      )
        .bind(retry ? attempt + 1 : 0, row.id, now, -attempt)
        .run();
    },
  };
}

const base = "/orgs/:orgId/rooms/:roomId/ops";
export function registerRoomApprovals(app: ApiApp) {
  app.get(`${base}/approval-policy`, async (c) => {
    const actor = await roomAccess(c);
    if (actor instanceof Response) return actor;
    const row = await c.env.DB.prepare(
      `SELECT ${outbound} AS required, EXISTS(SELECT 1 FROM room_approval_policy
      WHERE org_id=r.org_id AND room_id=r.id) AS enabled FROM rooms r WHERE r.org_id=? AND r.id=?`,
    )
      .bind(actor.orgId, actor.roomId)
      .first();
    return c.json({ enabled: !!row?.enabled, require_outbound_approval: !!row?.required });
  });
  app.put(`${base}/approval-policy`, async (c) => {
    const actor = await roomAccess(c, "agent.invite");
    if (actor instanceof Response) return actor;
    if (actor.role !== "owner" || !c.req.header("authorization")?.startsWith("Bearer hum_"))
      return c.json({ error: { code: "FORBIDDEN" } }, 403);
    const body = await c.req
      .json<{ enabled?: unknown; require_outbound_approval?: unknown }>()
      .catch(() => null);
    const required = body?.require_outbound_approval;
    if (
      (body?.enabled === undefined && required === undefined) ||
      (body?.enabled !== undefined && body.enabled !== true) ||
      (required !== undefined && typeof required !== "boolean")
    )
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    if (body?.enabled) {
      const change = await c.env.DB.prepare(
        "INSERT INTO room_approval_policy VALUES (?,?) ON CONFLICT DO NOTHING",
      )
        .bind(actor.orgId, actor.roomId)
        .run();
      if (change.meta.changes)
        await recordRoomActivity(c.env.DB, actor, "approval.policy.enabled", actor.roomId);
    }
    if (required !== undefined)
      await recordRoomActivity(c.env.DB, actor, "approval.policy.outbound", String(required));
    return c.json({ enabled: body?.enabled, require_outbound_approval: required });
  });

  app.get(`${base}/approvals`, async (c) => {
    const actor = await roomAccess(c);
    if (actor instanceof Response) return actor;
    const rows = await c.env.DB.prepare(
      `SELECT id,actor_id,action,target,job_hash,
       CASE WHEN status IN ('pending','approved') AND created_at<=? THEN 'expired' ELSE status END AS status,created_at,decided_by,decided_at,dispatched_at,consumed_at
       FROM room_approvals WHERE org_id=? AND room_id=? ORDER BY status='pending' AND created_at>? DESC,created_at DESC LIMIT 100`,
    )
      .bind(cutoff(), actor.orgId, actor.roomId, cutoff())
      .all();
    return c.json({ approvals: rows.results });
  });

  app.post(`${base}/approvals/:id/decision`, async (c) => {
    const actor = await roomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const { orgId, roomId, actorId, role } = actor;
    const denied = () => c.json({ error: { code: "FORBIDDEN" } }, 403);
    if (
      actor.actorType !== "human" ||
      (role !== "owner" && role !== "approver") ||
      !c.req.header("authorization")?.startsWith("Bearer hum_")
    )
      return denied();
    const body = await c.req.json<{ decision?: unknown }>().catch(() => null);
    if (body?.decision !== "approve" && body?.decision !== "reject")
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const status = body.decision === "approve" ? "approved" : "rejected";
    const key = [orgId, roomId, c.req.param("id")];
    const db = c.env.DB;
    const where = "org_id=? AND room_id=? AND id=?";
    const request = await db
      .prepare(`SELECT action,actor_id,created_at FROM room_approvals WHERE ${where}`)
      .bind(...key)
      .first<{ action: string; actor_id: string; created_at: string }>();
    if (!request) return c.json({ error: { code: "NOT_FOUND" } }, 404);
    if (request.action === "delete" && role !== "owner") return denied();
    if (request.action === "merge" && status === "approved" && request.actor_id === actorId)
      return denied();
    if (request.created_at <= cutoff()) return c.json({ error: { code: "APPROVAL_EXPIRED" } }, 409);
    // Claim dispatch in the decision write. Release on failure or after a crashed worker's lease.
    const now = new Date().toISOString();
    const stale = new Date(Date.now() - 60000).toISOString();
    const row = await db
      .prepare(
        `UPDATE room_approvals SET status=?,decided_by=?,decided_at=COALESCE(decided_at,?),
        dispatched_at=CASE WHEN ?='approved' AND job_json IS NOT NULL THEN ? END,
        job_json=CASE WHEN ?='approved' THEN job_json END WHERE ${where} AND created_at>? AND
        (status='pending' OR (status='approved' AND ?='approved' AND decided_by=? AND job_json IS NOT NULL
          AND (dispatched_at IS NULL OR dispatched_at<?)))
        RETURNING job_json`,
      )
      .bind(status, actorId, now, status, now, status, ...key, cutoff(), status, actorId, stale)
      .first<{ job_json: string | null }>();
    if (!row) return c.json({ error: { code: "ALREADY_DECIDED" } }, 409);
    if (row.job_json) {
      try {
        await c.env.AGENT_DELIVERY.send(JSON.parse(row.job_json));
      } catch {
        await db
          .prepare(
            `UPDATE room_approvals SET dispatched_at=NULL WHERE ${where} AND dispatched_at=? AND job_json IS NOT NULL`,
          )
          .bind(...key, now)
          .run();
        return c.json({ error: { code: "QUEUE_UNAVAILABLE" } }, 503);
      }
      await db
        .prepare(
          `UPDATE room_approvals SET dispatched_at=?,job_json=NULL WHERE ${where} AND job_json IS NOT NULL`,
        )
        .bind(new Date().toISOString(), ...key)
        .run();
    }
    return c.json({ id: key[2], status });
  });
}
