// V14 F3 piece 3 (takeover K5): bind an org-linked GitHub repo to a room.
// Flag KUMIRO_V14_GITHUB_APP, default off (404). Manager-only, mirroring the org repo link route.
import { isId } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { requireManagerActor } from "./control-plane";
import { bindRepoToRoom, unbindRepoFromRoom } from "./github-bind-store";
import { isGitHubAppEnabled, normalizeRepoFullName } from "./github-room-bind";
import { limitedBody } from "./platform-control";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type App = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

const MAX_BODY = 2048;

export function registerGitHubBindRoutes(app: App): void {
  app.post("/orgs/:orgId/rooms/:roomId/github/repos", (c) => bind(c));
  app.delete("/orgs/:orgId/rooms/:roomId/github/repos", (c) => unbind(c));
}

async function bind(c: Ctx): Promise<Response> {
  const ctx = await prepare(c);
  if (!ctx.ok) return ctx.response;
  const linked = await c.env.DB.prepare(
    `SELECT 1 AS ok FROM org_repos r
     JOIN github_installations i
       ON i.org_id = r.org_id AND i.installation_id = r.installation_id AND i.revoked_at IS NULL
     WHERE r.org_id = ? AND r.repo_full_name = ?`,
  )
    .bind(ctx.orgId, ctx.repo)
    .first();
  if (!linked) {
    return error(c, 409, "REPO_NOT_LINKED", "Repository is not linked to this organization.");
  }
  const existing = await bindingExists(c, ctx.roomId, ctx.repo);
  const bound = await bindRepoToRoom(c.env, ctx.roomId, ctx.repo, Date.now());
  if (!bound) return error(c, 503, "BIND_FAILED", "Room binding could not be stored.");
  return c.json(
    { room_id: ctx.roomId, repo_full_name: ctx.repo, bound: true },
    existing ? 200 : 201,
  );
}

async function unbind(c: Ctx): Promise<Response> {
  const ctx = await prepare(c);
  if (!ctx.ok) return ctx.response;
  if (!(await bindingExists(c, ctx.roomId, ctx.repo))) {
    return error(c, 404, "NOT_FOUND", "Room binding was not found.");
  }
  if (!(await unbindRepoFromRoom(c.env, ctx.roomId, ctx.repo))) {
    return error(c, 503, "UNBIND_FAILED", "Room binding could not be removed.");
  }
  return c.json({ room_id: ctx.roomId, repo_full_name: ctx.repo, bound: false });
}

async function bindingExists(c: Ctx, roomId: string, repo: string): Promise<boolean> {
  const row = await c.env.DB.prepare(
    "SELECT 1 AS ok FROM v14_github_room_bindings WHERE room = ? AND repo = ?",
  )
    .bind(roomId, repo)
    .first();
  return Boolean(row);
}

async function prepare(
  c: Ctx,
): Promise<
  { ok: true; orgId: string; roomId: string; repo: string } | { ok: false; response: Response }
> {
  if (!isGitHubAppEnabled(c.env as { KUMIRO_V14_GITHUB_APP?: string })) {
    return { ok: false, response: error(c, 404, "NOT_FOUND", "Route was not found.") };
  }
  const actor = await requireManagerActor(c);
  if (!actor.ok) return { ok: false, response: actor.response };
  const roomId = c.req.param("roomId");
  if (!isId(roomId, "room")) {
    return { ok: false, response: error(c, 404, "NOT_FOUND", "Room was not found.") };
  }
  const room = await c.env.DB.prepare(
    "SELECT 1 AS ok FROM rooms WHERE id = ? AND org_id = ? AND status = 'active'",
  )
    .bind(roomId, actor.orgId)
    .first();
  if (!room) {
    return { ok: false, response: error(c, 404, "NOT_FOUND", "Room was not found.") };
  }
  const text = await limitedBody(c.req.raw, MAX_BODY);
  let repo: string | null = null;
  if (text !== null) {
    try {
      const value: unknown = JSON.parse(text);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        if (Object.keys(record).length === 1 && typeof record.repo_full_name === "string") {
          repo = normalizeRepoFullName(record.repo_full_name);
        }
      }
    } catch {
      repo = null;
    }
  }
  if (!repo) {
    return {
      ok: false,
      response: error(c, 400, "INVALID_INPUT", "Repository must use owner/name format."),
    };
  }
  return { ok: true, orgId: actor.orgId, roomId, repo };
}

function error(c: Ctx, status: 400 | 404 | 409 | 503, code: string, message: string): Response {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}
