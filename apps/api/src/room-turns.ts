import { readJsonObj } from "./push-queue";
import { roomAccess, type ApiApp } from "./room-access";

const turns = "/orgs/:orgId/rooms/:roomId/ops/turns";
const wakeBreaker = "/orgs/:orgId/rooms/:roomId/ops/wake/breaker-reset";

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
      const cap = resume ? undefined : (await readJsonObj(c))?.turn_cap;
      if (!resume && typeof cap !== "number")
        return c.json({ error: { code: "INVALID_INPUT" } }, 400);
      const breakerReset =
        c.req.path.endsWith("/ops/wake/breaker-reset") &&
        (c.env as { KUMIRO_V14_BREAKER_TRANSIENT?: string }).KUMIRO_V14_BREAKER_TRANSIENT === "1";
      const result = await room.configureLimits({
        ...actor,
        ...(typeof cap === "number"
          ? { turnCap: cap }
          : breakerReset
            ? { resetWakeBreaker: true }
            : { resumeTurns: true }),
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
}
