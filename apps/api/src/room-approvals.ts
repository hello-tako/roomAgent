import { isId, sha256Hex } from "@ai-company/domain";
import type { Context } from "hono";
import { extractCookieSessionToken, resolveHttpPrincipal } from "./http-principal";
import { MAX_PUSH_ATTEMPTS } from "./push-queue";
import { roomAccess, type ApiApp, type RoomActor } from "./room-access";
import { isV7GatewayEnabled } from "./v7-flag";
import { enqueueMcpEventDeliveries } from "./v11-mcp-events";
import { verifyAndRedeemWebAuthnStepUpIfRequired } from "./v9-webauthn-stepup";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";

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
// Five attempts normally need 75s of backoff. Allow queue delays and crash recovery,
// but never extend the original request deadline by renewing a delivery lease.
const EXTERNAL_RECOVERY_MS = 15 * 60_000;
const SEND_LEASE_MS = 15_000;
const policyJoin = `LEFT JOIN room_approval_policy p ON p.org_id=r.org_id AND p.room_id=r.id`;

// Internal callers supply the concrete action. There is no client-created grant or job.
async function authorizeRoomActionDetailed(
  env: Env,
  input: RoomAction,
): Promise<{ consumed: boolean; decidedBy: string | null }> {
  const { orgId, roomId, actorId, action, target, job } = input;
  if (!isV7GatewayEnabled(env) || !actorId || !target || target.length > 1024) {
    return { consumed: false, decidedBy: null };
  }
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
     ON CONFLICT DO UPDATE SET status='consumed', consumed_at=excluded.created_at, job_json=NULL,
       retry_attempt=CASE WHEN excluded.action='external' THEN json_extract(excluded.job_json,'$.attempt') END
     WHERE room_approvals.status='approved' AND room_approvals.created_at>?
       AND (room_approvals.action!='merge' OR room_approvals.actor_id!=room_approvals.decided_by) AND EXISTS (
       SELECT 1 FROM organizations o WHERE o.id=room_approvals.org_id AND
       (o.created_by_user_id=room_approvals.decided_by OR EXISTS (
         SELECT 1 FROM room_roles a JOIN organization_human_memberships m
           ON m.org_id=a.org_id AND m.user_id=a.actor_id AND m.status='active'
         WHERE a.org_id=o.id AND a.room_id=room_approvals.room_id AND a.role='approver'
           AND a.actor_id=room_approvals.decided_by))) RETURNING id,status,decided_by`,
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
  const [, result] = await env.DB.batch<{
    id: string;
    status: string;
    decided_by: string | null;
  }>([
    env.DB.prepare(
      `DELETE FROM room_approvals WHERE org_id=? AND room_id=? AND actor_id=?
      AND action=? AND target=? AND job_hash=? AND status IN ('pending','approved') AND created_at<=?`,
    ).bind(orgId, roomId, actorId, action, target, hash, cutoff()),
    insert,
  ]);
  const consumedRow = result?.results[0];
  if (consumedRow?.status === "consumed") {
    return { consumed: true, decidedBy: consumedRow.decided_by ?? null };
  }
  if (consumedRow?.status === "pending") {
    await enqueueMcpEventDeliveries(env, {
      orgId,
      roomId,
      eventId: consumedRow.id,
      eventType: "approval.requested",
      payload: {
        approval_id: consumedRow.id,
        room_id: roomId,
        action,
        target,
        actor_id: actorId,
      },
    }).catch(() => 0);
  }
  return { consumed: false, decidedBy: null };
}

export async function authorizeRoomAction(env: Env, input: RoomAction): Promise<boolean> {
  return (await authorizeRoomActionDetailed(env, input)).consumed;
}

// Human merges use this gate. Agent merges always require an approval.
const mergeGate = `(EXISTS(SELECT 1 FROM room_roles WHERE org_id=r.org_id AND room_id=r.id
  AND role='approver') OR (p.enabled=1 AND p.had_roles=1))`;

export async function ownerNeedsApprover(env: Env, orgId: string, roomId: string, actorId: string) {
  const missing = await env.DB.prepare(
    `SELECT 1 FROM organizations o WHERE o.id=? AND o.created_by_user_id=? AND NOT EXISTS (
       SELECT 1 FROM room_roles rr JOIN organization_human_memberships h
         ON h.org_id=rr.org_id AND h.user_id=rr.actor_id AND h.status='active'
       WHERE rr.org_id=o.id AND rr.room_id=? AND rr.actor_type='human' AND rr.role='approver'
         AND rr.actor_id<>o.created_by_user_id)`,
  )
    .bind(orgId, actorId, roomId)
    .first();
  return !!missing;
}

// Interactive merge callers have already passed the V6 artifact.approve checks.
export async function managedRoomActionDetailed(
  env: Env,
  input: RoomAction,
  interactive = false,
): Promise<{ allowed: boolean | null; consumedDecidedBy: string | null }> {
  if (!isV7GatewayEnabled(env)) return { allowed: true, consumedDecidedBy: null };
  const { orgId, roomId, actorId } = input;
  const room = await env.DB.prepare(
    `SELECT ${mergeGate} AS managed,
       (o.created_by_user_id=? OR EXISTS (SELECT 1 FROM room_roles rr
          JOIN organization_human_memberships h ON h.org_id=rr.org_id AND h.user_id=rr.actor_id
          WHERE rr.org_id=r.org_id AND rr.room_id=r.id AND rr.actor_type='human'
            AND rr.actor_id=? AND h.status='active') OR EXISTS (
          SELECT 1 FROM room_memberships m JOIN employees e ON e.org_id=m.org_id AND e.id=m.employee_id
          WHERE m.org_id=r.org_id AND m.room_id=r.id AND m.employee_id=?
            AND m.status='active' AND e.status='active' AND NOT EXISTS (
              SELECT 1 FROM room_roles WHERE org_id=r.org_id AND room_id=r.id
                AND actor_id=m.employee_id AND role='agent_readonly'))) AS allowed
     FROM rooms r JOIN organizations o ON o.id=r.org_id ${policyJoin}
     WHERE r.org_id=? AND r.id=? AND r.status='active' AND o.status='active'`,
  )
    .bind(actorId, actorId, actorId, orgId, roomId)
    .first<{ managed: number | null; allowed: number }>();
  if (!room) return { allowed: null, consumedDecidedBy: null };
  if (interactive && input.action === "merge" && !room.managed) {
    return { allowed: true, consumedDecidedBy: null };
  }
  if (!room.allowed) return { allowed: null, consumedDecidedBy: null };
  const auth = await authorizeRoomActionDetailed(env, input);
  return { allowed: auth.consumed, consumedDecidedBy: auth.decidedBy };
}

export async function managedRoomAction(env: Env, input: RoomAction, interactive = false) {
  return (await managedRoomActionDetailed(env, input, interactive)).allowed;
}

export async function requiresOutboundApproval(env: Env, orgId: string, roomId: string) {
  if (!isV7GatewayEnabled(env)) return false;
  const room = await env.DB.prepare(
    `SELECT p.require_outbound_approval AS required FROM rooms r JOIN organizations o ON o.id=r.org_id
    ${policyJoin} WHERE r.org_id=? AND r.id=? AND r.status='active' AND o.status='active'`,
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
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > MAX_PUSH_ATTEMPTS) return null;
  const input = { orgId, roomId, actorId, action: "external" as const, job, target };
  const result = actorId.startsWith("emp_")
    ? await managedRoomAction(env, input)
    : await authorizeRoomAction(env, input);
  if (result === null) return null;
  const hash = await sha256Hex(canonicalJob(JSON.stringify(job)));
  const now = new Date().toISOString();
  // Negative = sending, positive = next allowed attempt, zero = finished.
  // A crash publishing the next attempt can redeliver its predecessor after the lease.
  // Both claim and busy checks must stop at the same deadline, including legacy NULL claims.
  const identity = [orgId, roomId, actorId, target, hash];
  const consumed = `org_id=? AND room_id=? AND actor_id=? AND action='external' AND target=?
    AND job_hash=? AND status='consumed'`;
  const recoveryCutoff = new Date(Date.now() - EXTERNAL_RECOVERY_MS).toISOString();
  const key = [...identity, cutoff(), recoveryCutoff];
  const match = `${consumed} AND created_at>? AND consumed_at>?`;
  const row = await env.DB.prepare(
    `UPDATE room_approvals SET retry_attempt=?,dispatched_at=? WHERE ${match}
      AND (COALESCE(retry_attempt,1)=? OR (retry_attempt IN (?,?) AND dispatched_at<?)) RETURNING id`,
  )
    .bind(
      -attempt,
      now,
      ...key,
      attempt,
      -attempt,
      attempt + 1,
      new Date(Date.now() - SEND_LEASE_MS).toISOString(),
    )
    .first<{ id: string }>();
  if (!row) {
    // Only the expected queued retry can time out. Pending approvals, completed
    // deliveries and stale copies of earlier attempts must not create a DLQ entry.
    if (attempt > 1) {
      const expired = await env.DB.prepare(
        `SELECT id FROM room_approvals WHERE ${consumed} AND retry_attempt=? AND consumed_at<=?`,
      )
        .bind(...identity, attempt, recoveryCutoff)
        .first<{ id: string }>();
      if (expired) return { expiredApprovalId: expired.id };
    }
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

type ApprovalsCtx = Context<{ Bindings: Env; Variables: { requestId: string } }>;

function isInteractiveHumanAuth(c: ApprovalsCtx): boolean {
  const auth = c.req.header("authorization");
  if (auth) {
    return /^Bearer hum_[0-9a-f]{64}$/.test(auth.trim());
  }
  return Boolean(extractCookieSessionToken(c.req.header("cookie")));
}

async function cookieAwareRoomAccess(
  c: ApprovalsCtx,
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

function parseMergeApprovalTarget(target: string): { artifactId: string; headSha: string } | null {
  try {
    const parsed: unknown = JSON.parse(target);
    if (
      Array.isArray(parsed) &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0 &&
      typeof parsed[5] === "string" &&
      parsed[5].length > 0
    ) {
      return { artifactId: parsed[0], headSha: parsed[5].toLowerCase() };
    }
  } catch {
    // Fallback handled by caller.
  }
  return null;
}

const base = "/orgs/:orgId/rooms/:roomId/ops";
export function registerRoomApprovals(app: ApiApp) {
  app.get(`${base}/approval-policy`, async (c) => {
    const actor = await cookieAwareRoomAccess(c);
    if (actor instanceof Response) return actor;
    const row = await c.env.DB.prepare(
      `SELECT p.enabled,p.require_outbound_approval AS required,${mergeGate} AS managed
       FROM rooms r ${policyJoin} WHERE r.org_id=? AND r.id=?`,
    )
      .bind(actor.orgId, actor.roomId)
      .first();
    return c.json({
      enabled: !!row?.enabled,
      merge_approval_required: !!row?.managed,
      require_outbound_approval: !!row?.required,
    });
  });
  app.put(`${base}/approval-policy`, async (c) => {
    const actor = await cookieAwareRoomAccess(c, "agent.invite");
    if (actor instanceof Response) return actor;
    if (actor.actorType !== "human" || actor.role !== "owner" || !isInteractiveHumanAuth(c))
      return c.json({ error: { code: "FORBIDDEN" } }, 403);
    const body = await c.req
      .json<{ enabled?: unknown; require_outbound_approval?: unknown }>()
      .catch(() => null);
    const enabled = body?.enabled;
    const required = body?.require_outbound_approval;
    if (
      (enabled === undefined && required === undefined) ||
      (enabled !== undefined && typeof enabled !== "boolean") ||
      (required !== undefined && typeof required !== "boolean")
    )
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const { orgId, roomId, actorId } = actor;
    const db = c.env.DB;
    const changes = [];
    if (enabled !== undefined)
      changes.push(
        db
          .prepare(
            `INSERT INTO room_activity(org_id,room_id,actor_id,action,subject)
           SELECT ?,?,?,?,? WHERE COALESCE((SELECT enabled FROM room_approval_policy
             WHERE org_id=? AND room_id=?),0)<>?`,
          )
          .bind(
            orgId,
            roomId,
            actorId,
            enabled ? "approval.policy.enabled" : "approval.policy.disabled",
            roomId,
            orgId,
            roomId,
            Number(enabled),
          ),
      );
    if (required !== undefined)
      changes.push(
        db
          .prepare(
            `INSERT INTO room_activity(org_id,room_id,actor_id,action,subject)
           VALUES (?,?,?,'approval.policy.outbound',?)`,
          )
          .bind(orgId, roomId, actorId, String(required)),
      );
    // Merge and outbound are independent opt-ins. Partial updates preserve the other switch.
    const merge = enabled === undefined ? null : Number(enabled);
    const outbound = required === undefined ? null : Number(required);
    changes.push(
      db
        .prepare(
          `INSERT INTO room_approval_policy(org_id,room_id,enabled,require_outbound_approval)
         VALUES (?,?,COALESCE(?,0),COALESCE(?,0)) ON CONFLICT(org_id,room_id) DO UPDATE SET
         enabled=COALESCE(?,enabled),require_outbound_approval=COALESCE(?,require_outbound_approval)
         RETURNING enabled,require_outbound_approval`,
        )
        .bind(orgId, roomId, merge, outbound, merge, outbound),
    );
    const results = await db.batch<{ enabled: number; require_outbound_approval: number }>(changes);
    const row = results.at(-1)!.results[0]!;
    return c.json({
      enabled: !!row.enabled,
      require_outbound_approval: !!row.require_outbound_approval,
    });
  });

  app.get(`${base}/approvals`, async (c) => {
    const actor = await cookieAwareRoomAccess(c);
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
    const actor = await cookieAwareRoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const { orgId, roomId, actorId, role } = actor;
    const denied = () => c.json({ error: { code: "FORBIDDEN" } }, 403);
    if (
      actor.actorType !== "human" ||
      (role !== "owner" && role !== "approver") ||
      !isInteractiveHumanAuth(c)
    )
      return denied();
    const body = await c.req
      .json<{ decision?: unknown; step_up_receipt?: unknown }>()
      .catch(() => null);
    if (body?.decision !== "approve" && body?.decision !== "reject")
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    if (
      body.step_up_receipt !== undefined &&
      body.step_up_receipt !== null &&
      typeof body.step_up_receipt !== "string"
    )
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const status = body.decision === "approve" ? "approved" : "rejected";
    const key = [orgId, roomId, c.req.param("id")];
    const db = c.env.DB;
    const where = "org_id=? AND room_id=? AND id=?";
    const request = await db
      .prepare(`SELECT action,actor_id,target,status,created_at FROM room_approvals WHERE ${where}`)
      .bind(...key)
      .first<{
        action: string;
        actor_id: string;
        target: string;
        status: string;
        created_at: string;
      }>();
    if (!request) return c.json({ error: { code: "NOT_FOUND" } }, 404);
    if (request.action === "delete" && role !== "owner") return denied();
    if (request.action === "merge" && status === "approved" && request.actor_id === actorId)
      return denied();
    if (request.created_at <= cutoff()) return c.json({ error: { code: "APPROVAL_EXPIRED" } }, 409);
    if (request.action === "merge" && status === "approved") {
      if (request.status !== "pending") return c.json({ error: { code: "ALREADY_DECIDED" } }, 409);
      const parsedTarget = parseMergeApprovalTarget(request.target);
      const artifactId = parsedTarget?.artifactId ?? request.target;
      const headSha = parsedTarget?.headSha ?? request.target.toLowerCase();
      const bodyReceipt =
        typeof body.step_up_receipt === "string" && body.step_up_receipt.trim().length > 0
          ? body.step_up_receipt.trim()
          : null;
      const receiptToken = bodyReceipt ?? c.req.header("x-kumiro-stepup-receipt") ?? null;
      const stepUp = await verifyAndRedeemWebAuthnStepUpIfRequired(c.env, {
        orgId,
        userId: actorId,
        actionScope: "approve_merge",
        targetId: artifactId,
        payloadDigest: headSha,
        receiptToken,
      });
      if (!stepUp.ok) {
        return c.json(
          {
            error: {
              code: stepUp.code,
              message: stepUp.message,
              request_id: c.get("requestId"),
            },
            step_up: {
              action_scope: "approve_merge",
              target_id: artifactId,
              payload_digest: headSha,
              tx_digest_sha256: stepUp.tx_digest_sha256,
            },
          },
          403,
        );
      }
    }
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
