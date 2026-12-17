import { isId, redactSecrets } from "@ai-company/domain";
import { RECOVERY } from "@ai-company/policy";
import type { Context, Hono } from "hono";
import { accessConfig, verifyAccessJwt } from "./access-jwt";
import { digest, limitedBody } from "./platform-control";

type Vars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<Vars>;
type Actor = { email: string };
type IdemRow = { id: string; payload_hash: string };
type AnyRow = Record<string, string | number | null>;
type Flag = "signup" | "memory" | "dag";
const FLAGS: Flag[] = ["signup", "memory", "dag"];
const MAX_LIST = 250;
const DAY_HOURS = 24;
const ONLINE_WINDOW = RECOVERY.heartbeatProjectionMs * 3;
const LEASE_WINDOW = 15 * 60000;
const validKey = /^[A-Za-z0-9_-]{8,80}$/;
const resourceId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const json = (data: unknown, status = 200) =>
  Response.json(data, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
const denied = () => json({ error: "Access denied" }, 403);
const missing = () => json({ error: "Not found" }, 404);
const conflict = () => json({ error: "Conflicting request" }, 409);
const ORGS = " FROM organizations o LEFT JOIN platform_org_controls c ON c.org_id=o.id ";
const FIELDS = "o.id,o.name,COALESCE(c.locked,0) AS locked";
const FLAG_FIELDS =
  "COALESCE(c.signup,1) AS signup,COALESCE(c.memory,1) AS memory,COALESCE(c.dag,1) AS dag";
const ONLINE = "e.status='active' AND r.last_activity_at >= ?";
const readAudit = (db: D1Database, email: string, what: string, target = "platform") => {
  const id = crypto.randomUUID();
  return db
    .prepare(
      "INSERT INTO platform_audit(id,org_id,actor,action,target,reason,created_at,idem,payload_hash) VALUES(?,NULL,?,?,?,'',?,?,'')",
    )
    .bind(id, email, "view." + what, target, new Date().toISOString(), "read:" + id);
};
const PLATFORM_ADMIN_REQUEST_CACHE = new WeakMap<Request, Promise<Actor | null>>();

async function resolvePlatformAdmin(c: Ctx): Promise<Actor | null> {
  const env = c.env as Env & {
    ACCESS_TEAM_DOMAIN?: string;
    ACCESS_AUD?: string;
    ADMIN_ACCESS_AUD?: string;
  };
  const conf = accessConfig({
    ACCESS_TEAM_DOMAIN: env.ACCESS_TEAM_DOMAIN,
    ACCESS_AUD: env.ADMIN_ACCESS_AUD,
  });
  const token = c.req.header("cf-access-jwt-assertion");
  // A13: ACCESS_AUD (console Access app) is optional; prod has none. When both exist they must
  // differ so a console token can never open /admin.
  if (!conf || !token || (env.ACCESS_AUD && env.ADMIN_ACCESS_AUD === env.ACCESS_AUD)) return null;
  const actor = await verifyAccessJwt(token, conf);
  if (!actor) return null;
  const row = await env.DB.prepare(
    "SELECT 1 AS allowed FROM platform_admins WHERE email=? AND EXISTS(SELECT 1 FROM permissions WHERE code='platform.admin')",
  )
    .bind(actor.email)
    .first();
  return row ? { email: actor.email } : null;
}

/**
 * Verifies the platform admin Access JWT and allowlist membership, memoized strictly per `Request`
 * so middleware and downstream route handlers share one verification without cross-request sharing.
 */
async function identity(c: Ctx): Promise<Actor | null> {
  const raw = c.req.raw;
  if (!raw || typeof raw !== "object") {
    return resolvePlatformAdmin(c);
  }
  const cached = PLATFORM_ADMIN_REQUEST_CACHE.get(raw);
  if (cached) {
    return cached;
  }
  const pending = resolvePlatformAdmin(c);
  PLATFORM_ADMIN_REQUEST_CACHE.set(raw, pending);
  pending.then(
    () => {},
    () => {
      if (PLATFORM_ADMIN_REQUEST_CACHE.get(raw) === pending) {
        PLATFORM_ADMIN_REQUEST_CACHE.delete(raw);
      }
    },
  );
  return pending;
}

export const verifyPlatformAdmin = identity;

/** Ordinary routes expose only explicit metadata projections; emergency reads are disabled by default. */
export function registerPlatformAdmin(app: Hono<Vars>) {
  const handle = async (c: Ctx) => {
    try {
      const actor = await identity(c);
      if (!actor) return denied();
      const parts = c.req.path.split("/").slice(2);
      if (parts.length > 3 || parts.some((p) => !resourceId.test(p) && p !== "waitlist.csv"))
        return missing();
      if (c.req.method === "GET") return await read(c, actor, parts);
      if (c.req.method === "POST" && parts[0] === "break-glass")
        return await breakGlass(c, actor, parts);
      if (c.req.method === "POST") return await write(c, actor, parts);
      return json({ error: "Method not allowed" }, 405);
    } catch {
      return json({ error: "Operations unavailable" }, 503);
    }
  };
  app.all("/admin", handle);
  app.all("/admin/*", handle);
}
async function read(c: Ctx, actor: Actor, parts: string[]): Promise<Response> {
  const db = c.env.DB,
    now = Date.now(),
    at = new Date(now).toISOString();
  const [kind, id] = parts;
  if (parts.length === 2 && kind === "orgs" && id) {
    if (!isId(id, "org")) return missing();
    const [entry] = await db.batch<AnyRow>([
      db.prepare("SELECT " + FIELDS + "," + FLAG_FIELDS + ORGS + "WHERE o.id=?").bind(id),
      readAudit(db, actor.email, "org", id),
    ]);
    const r = entry!.results[0];
    return r
      ? json({
          id: r.id,
          name: r.name,
          locked: !!r.locked,
          flags: { signup: !!r.signup, memory: !!r.memory, dag: !!r.dag },
        })
      : missing();
  }
  if (parts.length !== 1 || !kind) return missing();
  if (kind === "me") {
    await readAudit(db, actor.email, "session").run();
    return json({ permission: "platform.admin", email: actor.email });
  }
  if (kind === "overview") {
    const [summary, states] = await db.batch<AnyRow>([
      db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM organizations) orgs,(SELECT COUNT(*) FROM rooms) rooms,
        (SELECT COUNT(*) FROM employees e JOIN agent_recovery r ON r.org_id=e.org_id AND r.employee_id=e.id WHERE ${ONLINE}) online_agents,
        (SELECT COALESCE(SUM(api_errors),0) FROM platform_health_hour WHERE hour>=?) errors_24h`,
        )
        .bind(
          new Date(now - ONLINE_WINDOW).toISOString(),
          Math.floor(now / 3600000) - DAY_HOURS + 1,
        ),
      db.prepare("SELECT state,COUNT(*) n FROM tasks GROUP BY state"),
      readAudit(db, actor.email, "overview"),
    ]);
    return json({
      ...summary!.results[0],
      tasks_by_state: Object.fromEntries(states!.results.map((s) => [s.state, s.n])),
    });
  }
  if (kind === "waitlist.csv") {
    const [result] = await db.batch<AnyRow>([
      db.prepare(
        "SELECT id,email,company,note,status,created_at FROM platform_waitlist ORDER BY created_at DESC,id LIMIT 5001",
      ),
      readAudit(db, actor.email, "waitlist.export"),
    ]);
    if (result!.results.length > 5000)
      return json({ error: "Export exceeds the 5000-row limit" }, 413);
    const keys = ["id", "email", "company", "note", "status", "created_at"];
    const cell = (v: unknown) => {
      let s = String(v ?? "");
      if (/^\s*[=+@-]/.test(s) || /^[\t\r\n]/.test(s)) s = "'" + s;
      return '"' + s.replaceAll('"', '""') + '"';
    };
    const csv =
      [keys.join(","), ...result!.results.map((r) => keys.map((k) => cell(r[k])).join(","))].join(
        "\r\n",
      ) + "\r\n";
    return new Response(csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="kumiro-waitlist.csv"',
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }
  const params = new URL(c.req.url).searchParams;
  const offsetRaw = params.get("offset") ?? "0";
  if (!/^\d{1,7}$/.test(offsetRaw)) return json({ error: "Invalid page offset" }, 400);
  const offset = Number(offsetRaw),
    after = " LIMIT ? OFFSET ?",
    page = [MAX_LIST + 1, offset] as const;
  let q: D1PreparedStatement;
  if (kind === "orgs")
    q = db.prepare("SELECT " + FIELDS + ORGS + "ORDER BY o.id" + after).bind(...page);
  else if (kind === "flags")
    q = db
      .prepare("SELECT o.id org_id," + FLAG_FIELDS + ORGS + "ORDER BY o.id" + after)
      .bind(...page);
  else if (kind === "agents")
    q = db
      .prepare(
        `SELECT e.id,e.org_id,e.display_name,CASE WHEN ${ONLINE} THEN 'online' ELSE 'offline' END status,
         r.last_activity_at last_seen_at,r.cooldown_until FROM employees e LEFT JOIN agent_recovery r ON r.org_id=e.org_id AND r.employee_id=e.id ORDER BY e.org_id,e.id` +
          after,
      )
      .bind(new Date(now - ONLINE_WINDOW).toISOString(), ...page);
  else if (kind === "tasks")
    q = db
      .prepare(
        `SELECT id,org_id,title,state,updated_at,CASE WHEN pause_reason IN ('STALLED','UPSTREAM_FAILED','HANDOFF_LIMIT') THEN pause_reason ELSE 'NEAR_HANDOFF_LIMIT' END reason
    FROM tasks WHERE (state='QUEUED' AND pause_reason='STALLED') OR (state='BLOCKED' AND pause_reason='UPSTREAM_FAILED') OR (state='FAILED' AND pause_reason='HANDOFF_LIMIT') OR (handoff_count>=? AND state NOT IN ('COMPLETED','CANCELLED','FAILED','EXPIRED')) ORDER BY updated_at,id` +
          after,
      )
      .bind(RECOVERY.maxHandoffs - 1, ...page);
  else if (kind === "leases")
    q = db
      .prepare(
        "SELECT id,org_id,task_id,employee_id,expires_at FROM leases WHERE status='active' AND expires_at>=? AND expires_at<=? ORDER BY expires_at,id" +
          after,
      )
      .bind(at, new Date(now + LEASE_WINDOW).toISOString(), ...page);
  else if (kind === "github")
    q = db
      .prepare(
        "SELECT i.org_id,i.installation_id,r.repo_full_name FROM github_installations i LEFT JOIN org_repos r ON r.org_id=i.org_id AND r.installation_id=i.installation_id WHERE i.revoked_at IS NULL ORDER BY i.org_id,i.installation_id,r.repo_full_name" +
          after,
      )
      .bind(...page);
  else if (kind === "waitlist")
    q = db
      .prepare(
        "SELECT id,company,status,created_at FROM platform_waitlist ORDER BY created_at DESC,id" +
          after,
      )
      .bind(...page);
  else if (kind === "audit") {
    const filters: string[] = [],
      args: string[] = [];
    for (const k of ["org_id", "actor", "action"]) {
      const v = params.get(k);
      if (!v) continue;
      if (v.length > 254) return json({ error: "Filter too long" }, 400);
      filters.push(k + "=?");
      args.push(v);
    }
    q = db
      .prepare(
        "SELECT id,org_id,actor,action,created_at FROM platform_audit" +
          (filters.length ? " WHERE " + filters.join(" AND ") : "") +
          " ORDER BY created_at DESC,id" +
          after,
      )
      .bind(...args, ...page);
  } else return missing();
  const stmts = [q, readAudit(db, actor.email, kind)];
  if (kind === "github")
    stmts.push(
      db
        .prepare(
          "SELECT (SELECT MAX(received_at) FROM github_deliveries) last_delivery_at,(SELECT COALESCE(SUM(signature_errors),0) FROM platform_health_hour WHERE hour>=?) signature_errors_24h",
        )
        .bind(Math.floor(now / 3600000) - DAY_HOURS + 1),
    );
  const result = await db.batch<AnyRow>(stmts),
    rows = result[0]!.results;
  const health = result[2]?.results[0],
    items = rows.slice(0, MAX_LIST);
  // Delivery/schema evidence is platform-wide: never attribute it to individual repositories.
  if (health && !offset)
    items.unshift({
      repo_full_name: "Platform totals (all installations)",
      org_id: null,
      installation_id: null,
      ...health,
    });
  return json({
    items,
    next_offset: rows.length > MAX_LIST ? offset + MAX_LIST : null,
    ...(health ? { health } : {}),
  });
}

/** Select a mutation from a fixed allowlist; only validated flag names select SQL columns. */
async function write(c: Ctx, actor: Actor, parts: string[]): Promise<Response> {
  const [resource, id, operation] = parts,
    db = c.env.DB;
  if (parts.length !== 3 || !id || !operation || !resourceId.test(id)) return missing();
  const orgChange = resource === "orgs" && ["lock", "unlock", "flags"].includes(operation);
  const waitChange = resource === "waitlist" && ["approve", "reject"].includes(operation);
  const reset = resource === "agents" && operation === "reset-breaker";
  if (!orgChange && !waitChange && !reset) return missing();
  const key = c.req.header("x-idempotency-key") ?? "";
  if (!validKey.test(key)) return json({ error: "Valid idempotency key required" }, 400);
  if (c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return json({ error: "JSON required" }, 415);
  const raw = await limitedBody(c.req.raw, 4096);
  if (raw === null) return json({ error: "Request too large" }, 413);
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    return json({ error: "Invalid request" }, 400);
  const body = data as Record<string, unknown>,
    flagEdit = orgChange && operation === "flags";
  if (Object.keys(body).some((k) => k !== "reason" && !(flagEdit && FLAGS.includes(k as Flag))))
    return json({ error: "Unexpected field" }, 400);
  const reason = body.reason ?? "";
  if (
    typeof reason !== "string" ||
    reason.length > 250 ||
    redactSecrets(reason) !== reason ||
    Array.from(reason).some((ch) => ch.charCodeAt(0) < 32)
  )
    return json({ error: "Invalid reason" }, 400);
  const keys = FLAGS.filter((flag) => Object.hasOwn(body, flag));
  if (flagEdit && (!keys.length || keys.some((k) => typeof body[k] !== "boolean")))
    return json({ error: "Boolean flag required" }, 400);
  // One canonical request hash per actor/key, independent of JSON field order.
  const hash = await digest(
    JSON.stringify([resource, id, operation, reason.trim(), keys.map((k) => [k, body[k]])]),
  );
  const action = reset ? "agent.reset.requested" : resource + "." + operation;
  const previous = () =>
    db
      .prepare("SELECT id,payload_hash FROM platform_audit WHERE actor=? AND idem=?")
      .bind(actor.email, key);
  const prior = await previous().first<IdemRow>();
  if (prior && prior.payload_hash !== hash) return conflict();
  if (prior && !reset) return json({ ok: true });
  const target = orgChange
    ? await db
        .prepare("SELECT id org_id FROM organizations WHERE id=?")
        .bind(id)
        .first<{ org_id: string }>()
    : reset
      ? await db
          .prepare("SELECT org_id FROM employees WHERE id=?")
          .bind(id)
          .first<{ org_id: string }>()
      : await db
          .prepare("SELECT NULL org_id FROM platform_waitlist WHERE id=?")
          .bind(id)
          .first<{ org_id: null }>();
  if (!target) return missing();
  const receipt = crypto.randomUUID(),
    now = new Date().toISOString();
  if (!prior) {
    // D1 batch serializes receipt insertion and the conditional write. The UUID,
    // not the caller key, binds exactly one state change to a newly created audit row.
    const condition = orgChange
      ? "EXISTS(SELECT 1 FROM organizations WHERE id=?)"
      : waitChange
        ? "EXISTS(SELECT 1 FROM platform_waitlist WHERE id=? AND status='pending')"
        : "EXISTS(SELECT 1 FROM employees WHERE id=?)";
    const insert = db
      .prepare(
        `INSERT INTO platform_audit(id,org_id,actor,action,target,reason,created_at,idem,payload_hash)
      SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM platform_admins WHERE email=?) AND ${condition}
      ON CONFLICT(actor,idem) DO NOTHING`,
      )
      .bind(
        receipt,
        target.org_id,
        actor.email,
        action,
        id,
        reason.trim(),
        now,
        key,
        hash,
        actor.email,
        id,
      );
    const wrote = "EXISTS(SELECT 1 FROM platform_audit WHERE id=?)";
    const steps = [insert];
    if (orgChange) {
      const cols = flagEdit ? keys : ["locked"];
      const vals = flagEdit ? keys.map((k) => (body[k] ? 1 : 0)) : [operation === "lock" ? 1 : 0];
      steps.push(
        db
          .prepare(
            `INSERT INTO platform_org_controls(org_id,${cols.join(",")}) SELECT ?,${cols.map(() => "?").join(",")} WHERE ${wrote}
        ON CONFLICT(org_id) DO UPDATE SET ${cols.map((k) => k + "=excluded." + k).join(",")}`,
          )
          .bind(id, ...vals, receipt),
      );
    } else if (waitChange) {
      steps.push(
        db
          .prepare(
            "UPDATE platform_waitlist SET status=? WHERE id=? AND status='pending' AND " + wrote,
          )
          .bind(operation === "approve" ? "approved" : "rejected", id, receipt),
      );
    }
    steps.push(previous());
    const results = await db.batch<IdemRow>(steps);
    const verified = results.at(-1)?.results[0];
    if (!verified || verified.payload_hash !== hash) return conflict();
  }
  if (orgChange) {
    try {
      await c.env.ORGANIZATION.getByName(`org:${id}`).invalidateControlCache();
    } catch {
      // Best-effort control cache invalidation.
    }
  }
  if (orgChange && operation === "lock") {
    const [rooms, employees] = await Promise.all([
      db
        .prepare("SELECT id FROM rooms WHERE org_id = ? AND status = 'active' LIMIT 200")
        .bind(id)
        .all<{ id: string }>()
        .catch(() => ({ results: [] as { id: string }[] })),
      db
        .prepare("SELECT id FROM employees WHERE org_id = ? AND status = 'active' LIMIT 200")
        .bind(id)
        .all<{ id: string }>()
        .catch(() => ({ results: [] as { id: string }[] })),
    ]);
    await Promise.allSettled([
      ...rooms.results.map((r) =>
        c.env.ROOM.getByName(`room:${id}:${r.id}`).revokeActorSockets({
          orgId: id,
          roomId: r.id,
          actorType: "all",
          reason: "PLATFORM_POLICY",
        }),
      ),
      ...employees.results.map((e) =>
        c.env.AGENT.getByName(`agent:${id}:${e.id}`).revokeAllSockets({
          orgId: id,
          employeeId: e.id,
          reason: "PLATFORM_POLICY",
        }),
      ),
    ]);
  }
  if (reset && target.org_id) {
    // The request audit is durable before RPC. Retry after an outage uses the same
    // DO key, including concurrent replays; the DO independently checks allowlisting.
    type ResetRpc = {
      resetPlatformRecovery(args: {
        orgId: string;
        employeeId: string;
        adminEmail: string;
        idempotencyKey: string;
      }): Promise<{ reason: string }>;
    };
    const agent = c.env.AGENT.getByName("agent:" + target.org_id + ":" + id) as unknown as ResetRpc;
    const result = await agent.resetPlatformRecovery({
      orgId: target.org_id,
      employeeId: id,
      adminEmail: actor.email,
      idempotencyKey: key,
    });
    if (result.reason !== "ALLOWED")
      return result.reason === "FORBIDDEN" || result.reason === "TENANT_BOUNDARY"
        ? denied()
        : json({ error: "Recovery unavailable" }, 503);
  }
  return json({ ok: true });
}

const INCIDENT_REASONS = {
  "tenant-incident": "Investigate a tenant-reported incident",
  "security-incident": "Investigate a declared security incident",
  "recovery-verification": "Verify recovery after a declared incident",
} as const;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A one-request, exact-room disclosure, not an elevation of the user's normal permissions. */
async function breakGlass(c: Ctx, actor: Actor, parts: string[]): Promise<Response> {
  if ((c.env as Env & { PLATFORM_BREAK_GLASS?: string }).PLATFORM_BREAK_GLASS !== "enabled")
    return denied();
  const [, org, room] = parts;
  if (parts.length !== 3 || !org || !room || !isId(org, "org") || !isId(room, "room"))
    return missing();
  const key = c.req.header("x-idempotency-key") ?? "";
  if (!UUID4.test(key)) return json({ error: "UUIDv4 idempotency key required" }, 400);
  if (c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return json({ error: "JSON required" }, 415);
  const raw = await limitedBody(c.req.raw, 512);
  if (raw === null) return json({ error: "Request too large" }, 413);
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid request" }, 400);
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    return json({ error: "Invalid request" }, 400);
  const fields = data as Record<string, unknown>;
  if (
    Object.keys(fields).length !== 2 ||
    typeof fields.incident !== "string" ||
    !/^INC-[0-9]{1,8}$/.test(fields.incident) ||
    typeof fields.reason !== "string" ||
    !Object.hasOwn(INCIDENT_REASONS, fields.reason)
  )
    return json({ error: "Incident reference and approved reason required" }, 400);
  const db = c.env.DB,
    auditId = crypto.randomUUID(),
    at = new Date();
  const reason =
    fields.incident + ": " + INCIDENT_REASONS[fields.reason as keyof typeof INCIDENT_REASONS];
  const hash = await digest(JSON.stringify(["room.break_glass", org, room, reason]));
  // Never persist content in a receipt. A distinct random audit ID allows exactly
  // one winner even with concurrent requests carrying the identical caller key.
  const [insert, prior, exists] = await db.batch<{ id: string }>([
    db
      .prepare(
        `INSERT INTO platform_audit(id,org_id,actor,action,target,reason,created_at,idem,payload_hash)
      SELECT ?,?,?,'room.break_glass',?,?,?,?,? WHERE EXISTS(SELECT 1 FROM platform_admins WHERE email=?)
      AND EXISTS(SELECT 1 FROM rooms WHERE org_id=? AND id=?)
      AND (SELECT COUNT(*) FROM platform_audit WHERE actor=? AND action='room.break_glass' AND created_at>=?)<5
      ON CONFLICT(actor,idem) DO NOTHING`,
      )
      .bind(
        auditId,
        org,
        actor.email,
        room,
        reason,
        at.toISOString(),
        key,
        hash,
        actor.email,
        org,
        room,
        actor.email,
        new Date(at.valueOf() - 3600000).toISOString(),
      ),
    db.prepare("SELECT id FROM platform_audit WHERE actor=? AND idem=?").bind(actor.email, key),
    db.prepare("SELECT id FROM rooms WHERE org_id=? AND id=?").bind(org, room),
  ]);
  if (!exists?.results.length) return missing();
  if (!insert?.meta.changes || prior?.results[0]?.id !== auditId)
    return prior?.results.length ? conflict() : json({ error: "Grant unavailable" }, 429);
  type IncidentRpc = {
    readPlatformIncident(input: {
      orgId: string;
      roomId: string;
      adminEmail: string;
      auditId: string;
    }): Promise<{
      reason: string;
      items?: Array<{ seq: number; at: string | null; body: string }>;
    }>;
  };
  const stub = c.env.ROOM.getByName("room:" + org + ":" + room) as unknown as IncidentRpc;
  const reply = await stub.readPlatformIncident({
    orgId: org,
    roomId: room,
    adminEmail: actor.email,
    auditId,
  });
  if (reply.reason !== "ALLOWED" || !Array.isArray(reply.items)) return denied();
  // The RoomDO must also scrub before truncation; never spread arbitrary event fields.
  const items = reply.items.slice(0, 3).map((it) => ({
    seq: Number.isSafeInteger(it.seq) ? it.seq : null,
    at: typeof it.at === "string" && /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/.test(it.at) ? it.at : null,
    body: typeof it.body === "string" ? redactSecrets(it.body).slice(0, 512) : "",
  }));
  return json({ items });
}
