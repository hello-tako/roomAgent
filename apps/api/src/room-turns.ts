import { readJsonObj } from "./push-queue";
import { roomAccess, type ApiApp } from "./room-access";

const turns = "/orgs/:orgId/rooms/:roomId/ops/turns";
const wakeBreaker = "/orgs/:orgId/rooms/:roomId/ops/wake/breaker-reset";
const autopilot = "/orgs/:orgId/rooms/:roomId/autopilot";
const circuitBreakerReset = "/orgs/:orgId/rooms/:roomId/circuit-breaker/reset";

export function registerRoomTurns(app: ApiApp) {
  app.on(["GET", "PUT", "POST"], [turns, `${turns}/resume`, wakeBreaker], async (c) => {
    const resume = c.req.path.endsWith("/resume") || c.req.path.endsWith("/ops/wake/breaker-reset");
    const write = c.req.method !== "GET";
    if (resume !== (c.req.method === "POST")) return c.notFound();
    const actor = await roomAccess(c, write ? "organization.policy.manage" : "room.read");
    if (actor instanceof Response) return actor;
    const room = c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`);
    if (write) {
      if (actor.role !== "owner" || !c.req.header("authorization")?.startsWith("Bearer hum_"))
        return c.json({ error: { code: "FORBIDDEN" } }, 403);
      const body = resume ? null : await readJsonObj(c);
      if (!resume && !body) return c.json({ error: { code: "INVALID_INPUT" } }, 400);
      const cap = body?.turn_cap;
      const mode = body?.autopilot_mode;
      const wakesCap = body?.wakes_per_min_cap;
      if (!resume) {
        if (cap === undefined && mode === undefined && wakesCap === undefined) {
          return c.json({ error: { code: "INVALID_INPUT" } }, 400);
        }
        if (cap !== undefined && (typeof cap !== "number" || !Number.isInteger(cap))) {
          return c.json({ error: { code: "INVALID_INPUT" } }, 400);
        }
        if (mode !== undefined && mode !== "L1" && mode !== "L2" && mode !== "L3") {
          return c.json({ error: { code: "INVALID_INPUT" } }, 400);
        }
        if (
          wakesCap !== undefined &&
          (typeof wakesCap !== "number" || !Number.isInteger(wakesCap))
        ) {
          return c.json({ error: { code: "INVALID_INPUT" } }, 400);
        }
      }
      const result = await room.configureLimits({
        ...actor,
        ...(resume
          ? { resumeTurns: true }
          : {
              ...(typeof cap === "number" ? { turnCap: cap } : {}),
              ...(mode === "L1" || mode === "L2" || mode === "L3" ? { autopilotMode: mode } : {}),
              ...(typeof wakesCap === "number" ? { wakesPerMinCap: wakesCap } : {}),
            }),
      });
      if (result.decision === "DENY")
        return c.json(
          { error: { code: result.reason } },
          result.reason === "INVALID_INPUT" ? 400 : 403,
        );
    }
    const status = await room.turnStatus(actor);
    return status ? c.json(status) : c.json({ error: { code: "FORBIDDEN" } }, 403);
  });

  app.get(autopilot, async (c) => {
    const actor = await roomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const room = c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`);
    const status = await room.turnStatus(actor);
    return status ? c.json(status) : c.json({ error: { code: "FORBIDDEN" } }, 403);
  });

  app.put(autopilot, async (c) => {
    const actor = await roomAccess(c, "organization.policy.manage");
    if (actor instanceof Response) return actor;
    if (actor.actorType !== "human" || actor.role !== "owner") {
      return c.json({ error: { code: "FORBIDDEN" } }, 403);
    }
    const body = await readJsonObj(c);
    if (!body) return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const mode = body.autopilot_mode;
    const turnCap = body.turn_cap;
    const wakesCap = body.wakes_per_min_cap;
    if (mode === undefined && turnCap === undefined && wakesCap === undefined) {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "At least one autopilot setting is required." },
        },
        400,
      );
    }
    if (mode !== undefined && mode !== "L1" && mode !== "L2" && mode !== "L3") {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "autopilot_mode must be L1, L2, or L3." } },
        400,
      );
    }
    if (turnCap !== undefined && (typeof turnCap !== "number" || !Number.isInteger(turnCap))) {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "turn_cap must be an integer." } },
        400,
      );
    }
    if (wakesCap !== undefined && (typeof wakesCap !== "number" || !Number.isInteger(wakesCap))) {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "wakes_per_min_cap must be an integer." } },
        400,
      );
    }
    const room = c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`);
    const result = await room.configureLimits({
      ...actor,
      ...(mode !== undefined ? { autopilotMode: mode } : {}),
      ...(typeof turnCap === "number" ? { turnCap } : {}),
      ...(typeof wakesCap === "number" ? { wakesPerMinCap: wakesCap } : {}),
    });
    if (result.decision === "DENY") {
      return c.json(
        { error: { code: result.reason } },
        result.reason === "INVALID_INPUT" ? 400 : 403,
      );
    }
    if (mode !== undefined || typeof wakesCap === "number") {
      const configMode = mode === "L1" ? "assist" : mode === "L3" ? "full_autopilot" : "guided";
      const nowIso = new Date().toISOString();
      await c.env.DB.prepare(
        `INSERT INTO room_autopilot_configs (
           org_id, room_id, autopilot_mode, max_wakes_per_min, updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id, room_id) DO UPDATE SET
           autopilot_mode = CASE WHEN ? IS NOT NULL THEN excluded.autopilot_mode ELSE room_autopilot_configs.autopilot_mode END,
           max_wakes_per_min = CASE WHEN ? IS NOT NULL THEN excluded.max_wakes_per_min ELSE room_autopilot_configs.max_wakes_per_min END,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
        .bind(
          actor.orgId,
          actor.roomId,
          configMode,
          typeof wakesCap === "number" ? wakesCap : 30,
          actor.actorId,
          nowIso,
          mode !== undefined ? configMode : null,
          typeof wakesCap === "number" ? wakesCap : null,
        )
        .run()
        .catch(() => {});
    }
    const status = await room.turnStatus(actor);
    return status ? c.json(status) : c.json({ error: { code: "FORBIDDEN" } }, 403);
  });

  app.post(circuitBreakerReset, async (c) => {
    const actor = await roomAccess(c, "organization.policy.manage");
    if (actor instanceof Response) return actor;
    if (actor.actorType !== "human" || actor.role !== "owner") {
      return c.json({ error: { code: "FORBIDDEN" } }, 403);
    }
    const room = c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`);
    const result = await room.configureLimits({ ...actor, resumeTurns: true });
    if (result.decision === "DENY") {
      return c.json({ error: { code: result.reason } }, 403);
    }
    const status = await room.turnStatus(actor);
    return status ? c.json({ ok: true, ...status }) : c.json({ error: { code: "FORBIDDEN" } }, 403);
  });
}
