import { artifactScopes, type ArtifactCommand, type ArtifactSnapshot } from "@ai-company/room";
import { roomAccess, type ApiApp, type RoomActor } from "./room-access";

const base = "/orgs/:orgId/rooms/:roomId/ops/artifacts";
const routes = [
  ["GET", "", "list"],
  ["GET", "/:id", "get"],
  ["POST", "", "create"],
  ["POST", "/:id/sync", "sync"],
  ["POST", "/:id/lease", "lease"],
  ["POST", "/:id/proposals", "propose"],
  ["POST", "/:id/proposals/:proposalId/decision", "decision"],
  ["POST", "/:id/versions", "submit"],
  ["GET", "/:id/versions/:version", "snapshot"],
  ["POST", "/:id/versions/:version/review", "review"],
  ["POST", "/:id/versions/:version/approve", "approve"],
  ["POST", "/:id/versions/:version/publish", "publish"],
] as const;

function call(env: Env, actor: RoomActor, command: ArtifactCommand) {
  return env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`).collaborate(actor, command);
}

// For specialized exports. Call only with the actor returned by roomAccess.
export async function readArtifactVersion(
  env: Env,
  actor: RoomActor,
  id: string,
  version: number,
): Promise<ArtifactSnapshot | null> {
  const result = await call(env, actor, { op: "snapshot", id, version, proposalId: "", body: {} });
  if (result.status === 404) return null;
  if (result.status !== 200 || !("regions" in result.data)) throw new Error("Snapshot unavailable");
  return result.data as ArtifactSnapshot;
}

export function registerRoomArtifacts(app: ApiApp) {
  for (const [method, path, op] of routes) {
    app.on(method, base + path, async (c) => {
      const actor = await roomAccess(c, artifactScopes[op]);
      if (actor instanceof Response) return actor;
      if (
        ["sync", "create", "decision", "approve", "publish"].includes(op) &&
        !c.req.header("authorization")?.startsWith("Bearer hum_")
      )
        return c.json({ error: { code: "FORBIDDEN" } }, 403);
      let body: Record<string, unknown> = {};
      if (method === "POST") {
        const reader = c.req.raw.body?.getReader();
        const decoder = new TextDecoder();
        let json = "",
          length = 0;
        while (reader) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > 384 * 1024) {
            await reader.cancel();
            return c.json({ error: { code: "TOO_LARGE" } }, 413);
          }
          json += decoder.decode(chunk.value, { stream: true });
        }
        try {
          body = JSON.parse(json + decoder.decode());
          if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
        } catch {
          return c.json({ error: { code: "INVALID_INPUT" } }, 400);
        }
      }
      const { id = "", proposalId = "", version = "0" }: Record<string, string> = c.req.param();
      if (!/^\d{1,9}$/.test(version)) return c.json({ error: { code: "INVALID_INPUT" } }, 400);
      const before = Number(c.req.query("before") ?? Number.MAX_SAFE_INTEGER);
      const beforeVersion = Number(c.req.query("before_version") ?? Number.MAX_SAFE_INTEGER);
      if (![before, beforeVersion].every((n) => Number.isSafeInteger(n) && n > 0))
        return c.json({ error: { code: "INVALID_INPUT" } }, 400);
      const result = await call(c.env, actor, {
        op,
        before,
        beforeVersion,
        id,
        proposalId,
        version: Number(version),
        body,
      });
      c.header("Cache-Control", "private, no-store");
      if (result.status !== 200) return c.json({ error: result.error }, result.status);
      return c.json(result.data);
    });
  }
}
