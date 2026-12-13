import { createId, isId } from "@ai-company/domain";
import {
  checkFeature,
  checkResourceLimit,
  denialBody,
  effectiveLimit,
  enforcementEnabled,
  resolveEntitlement,
} from "./entitlements";
import { resolveHttpPrincipal } from "./http-principal";
import { controls } from "./platform-control";
import { roomAccess, type ApiApp } from "./room-access";

const templates = new Map([
  [
    "dev",
    {
      name: "Development",
      brief:
        "Describe the bug or feature, reproduction steps and acceptance criteria. Assign a reviewer and attach passing tests and a rollback plan before release.",
    },
  ],
  [
    "design",
    {
      name: "Design studio",
      brief:
        "Map the user journey, then prototype the main flow and empty, loading and error states. Review keyboard navigation and contrast before handoff.",
    },
  ],
  [
    "screenwriting",
    {
      name: "Writers’ room",
      brief:
        "Pitch a logline and outline the turning points. Give each scene a character goal, obstacle and reversal. Track continuity changes after the table read.",
    },
  ],
  [
    "content",
    {
      name: "Content calendar",
      brief:
        "Define the audience, channel and call to action. Set a publication date and editor. Verify sources, image rights and links before scheduling.",
    },
  ],
]);

export function registerRoomTemplates(app: ApiApp) {
  app.post("/orgs/:orgId/room-templates/:template", async (c) => {
    const { orgId, template } = c.req.param();
    const preset = templates.get(template);
    const missing = () => c.json({ error: { code: "NOT_FOUND" } }, 404);
    const denied = () => c.json({ error: { code: "FORBIDDEN" } }, 403);
    if (!preset || !isId(orgId, "org")) return missing();
    const auth = await resolveHttpPrincipal(
      c.env,
      orgId,
      c.req.header("authorization"),
      c.req.header("x-employee-id"),
      "room.message.send",
    );
    const { actorType, actorId } = auth;
    if (auth.decision !== "ALLOW" || !actorType || !actorId) {
      if (auth.reason === "TENANT_BOUNDARY") return missing();
      return auth.reason === "SESSION_INVALID"
        ? c.json({ error: { code: "SESSION_INVALID" } }, 401)
        : denied();
    }
    const org = c.env.ORGANIZATION.getByName(`org:${orgId}`);
    const principal = { orgId, actorType, actorId };
    const actor = await org.describeActor(principal);
    if (actor.decision !== "ALLOW" || !(actor.owner || actor.roles.includes("manager")))
      return denied();
    const permission = await org.authorize({
      ...principal,
      action: "room.message.send",
      resourceType: "organization",
      resourceId: orgId,
    });
    if (permission.decision !== "ALLOW") return denied();
    if ((await org.chargeControlPlane({ orgId, actorId })).decision !== "ALLOW")
      return c.json({ error: { code: "RATE_LIMITED" } }, 429);

    const db = c.env.DB;
    const plan = enforcementEnabled(c.env) ? await resolveEntitlement(c.env, orgId) : null;
    const limit = plan && effectiveLimit(plan, "rooms");
    const id = createId("room");
    const now = new Date().toISOString();
    // Check capacity inside the insert so concurrent requests cannot claim the same slot.
    const writes = [
      db
        .prepare(
          `INSERT INTO rooms(id,org_id,name,status,created_at)
      SELECT ?,id,?,'active',? FROM organizations WHERE id=? AND status='active'
      AND (? IS NULL OR (SELECT COUNT(*) FROM rooms WHERE org_id=? AND status='active') < ?)`,
        )
        .bind(id, preset.name, now, orgId, limit, orgId, limit),
    ];
    const memory =
      (!plan || plan.limits.features.includes("room_memory")) && (await controls(db, orgId)).memory;
    if (memory)
      writes.push(
        db
          .prepare(
            `INSERT INTO room_memory(id,org_id,room_id,kind,body,created_by,created_at,command_key)
      SELECT ?,org_id,id,'fact',?,?,created_at,'template_brief' FROM rooms WHERE org_id=? AND id=?`,
          )
          .bind(crypto.randomUUID(), preset.brief, actorId, orgId, id),
      );
    const [created] = await db.batch(writes);
    if (!created?.meta.changes) {
      const quota = await checkResourceLimit(c.env, orgId, "rooms");
      return quota ? c.json(denialBody(c.get("requestId"), quota), 402) : missing();
    }
    return c.json({ id, name: preset.name, template, brief: preset.brief }, 201);
  });

  app.get("/orgs/:orgId/rooms/:roomId/ops/notes", async (c) => {
    const actor = await roomAccess(c);
    if (actor instanceof Response) return actor;
    const { orgId, roomId } = actor;
    const q = c.req.query("q") ?? "";
    if (!q.trim() || q.length > 80 || q.includes("\0"))
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    if (!(await controls(c.env.DB, orgId)).memory)
      return c.json({ error: { code: "PLATFORM_POLICY" } }, 403);
    const denial = await checkFeature(c.env, orgId, "room_memory");
    if (denial) return c.json(denialBody(c.get("requestId"), denial), 402);
    const term = q.trim();
    const indexed = [...term].length >= 3;
    const pattern = indexed
      ? `"${term.replaceAll('"', '""')}"`
      : `%${term.replace(/[!%_]/g, "!$&")}%`;
    const filter = indexed
      ? "rowid IN (SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH ?)"
      : "body LIKE ? ESCAPE '!'";
    const notes = await c.env.DB.prepare(
      `SELECT id,kind,body,created_by,created_at FROM room_memory
       WHERE org_id=? AND room_id=? AND superseded_by IS NULL AND ${filter}
       ORDER BY created_at DESC, rowid DESC LIMIT 50`,
    )
      .bind(orgId, roomId, pattern)
      .all();
    return c.json({ notes: notes.results });
  });
}
