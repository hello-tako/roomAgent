import { createId } from "@ai-company/domain";
import { requireHuman } from "./control-plane";
import {
  checkFeature,
  checkResourceLimit,
  denialBody,
  effectiveLimit,
  enforcementEnabled,
  resolveEntitlement,
} from "./entitlements";
import { controls } from "./platform-control";
import { roomAccess, type ApiApp } from "./room-access";
import { isUltraFlagEnabled } from "./ultra-flags";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";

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
    if (!preset) return missing();
    const actor = await requireHuman(c, "agent.invite");
    if (!actor.ok) return actor.response;
    const actorId = actor.human.userId;
    const w7Rbac = await enforceW7RoomRbacIfEnabled(c.env, orgId, actorId, null, "room.create");
    if (!w7Rbac.allow) {
      return c.json(
        {
          error: {
            code: w7Rbac.reason,
            message: "Role is not permitted to create rooms from templates.",
            request_id: c.get("requestId"),
          },
        },
        403,
      );
    }
    const org = c.env.ORGANIZATION.getByName(`org:${orgId}`);
    if ((await org.chargeControlPlane({ orgId, actorId })).decision !== "ALLOW")
      return c.json({ error: { code: "RATE_LIMITED" } }, 429);

    const db = c.env.DB;
    const useW7Entitlements = isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED");
    let limit: number | null;
    let allowTemplateMemory: boolean;
    if (useW7Entitlements) {
      const w7Eval = await evaluateW7ResourceCreation(c.env, orgId, "rooms");
      if (!w7Eval.allow) {
        return c.json(
          {
            ...w7Eval,
            error: {
              code: w7Eval.code,
              message:
                w7Eval.code === "ORG_ABUSE_LOCKED"
                  ? "Organization billing is locked for abuse."
                  : "Plan limit reached for rooms. Upgrade required.",
              request_id: c.get("requestId"),
            },
          },
          w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
        );
      }
      limit = w7Eval.limit;
      allowTemplateMemory = !enforcementEnabled(c.env) || w7Eval.current_plan !== "free";
    } else {
      const plan = enforcementEnabled(c.env) ? await resolveEntitlement(c.env, orgId) : null;
      limit = plan ? effectiveLimit(plan, "rooms") : null;
      allowTemplateMemory = !plan || plan.limits.features.includes("room_memory");
    }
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
      // The primary owner already has access. Other creators need an explicit room role.
      db
        .prepare(
          `INSERT INTO room_roles(org_id,room_id,actor_type,actor_id,role)
           SELECT r.org_id,r.id,'human',?,'member' FROM rooms r JOIN organizations o ON o.id=r.org_id
           WHERE r.org_id=? AND r.id=? AND o.created_by_user_id<>?`,
        )
        .bind(actorId, orgId, id, actorId),
      db
        .prepare(
          `INSERT INTO room_activity(org_id,room_id,actor_id,action,subject)
           SELECT org_id,id,?,'room.create_from_template',? FROM rooms WHERE org_id=? AND id=?`,
        )
        .bind(actorId, template, orgId, id),
    ];
    const memory = allowTemplateMemory && (await controls(db, orgId)).memory;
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
      if (useW7Entitlements) {
        const reEval = await evaluateW7ResourceCreation(c.env, orgId, "rooms");
        if (!reEval.allow) {
          return c.json(
            {
              ...reEval,
              error: {
                code: reEval.code,
                message:
                  reEval.code === "ORG_ABUSE_LOCKED"
                    ? "Organization billing is locked for abuse."
                    : "Plan limit reached for rooms. Upgrade required.",
                request_id: c.get("requestId"),
              },
            },
            reEval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
          );
        }
        return missing();
      }
      const quota = await checkResourceLimit(c.env, orgId, "rooms");
      return quota ? c.json(denialBody(c.get("requestId"), quota), 402) : missing();
    }
    return c.json({ id, name: preset.name, template, brief: preset.brief }, 201);
  });

  app.get("/orgs/:orgId/rooms/:roomId/ops/notes", async (c) => {
    const actor = await roomAccess(c);
    if (actor instanceof Response) return actor;
    const { orgId, roomId } = actor;
    if (actor.actorType === "human") {
      const w7Rbac = await enforceW7RoomRbacIfEnabled(
        c.env,
        orgId,
        actor.actorId,
        roomId,
        "room.read",
      );
      if (!w7Rbac.allow) {
        return c.json({ error: { code: w7Rbac.reason } }, 403);
      }
    }
    const q = c.req.query("q") ?? "";
    if (!q.trim() || q.length > 80 || q.includes("\0"))
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    if (!(await controls(c.env.DB, orgId)).memory)
      return c.json({ error: { code: "PLATFORM_POLICY" } }, 403);
    if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
      const ev = await evaluateW7ResourceCreation(c.env, orgId, "history_days");
      if (!ev.allow) {
        return c.json({ error: { code: ev.code } }, 403);
      }
      if (enforcementEnabled(c.env) && ev.current_plan === "free") {
        return c.json(
          {
            allow: false,
            code: "FEATURE_NOT_IN_PLAN",
            current_plan: ev.current_plan,
            recommended_plan: "pro",
            feature: "room_memory",
            upgrade_url: "/app/commercial",
            error: {
              code: "FEATURE_NOT_IN_PLAN",
              message: "Upgrade to pro to unlock room_memory.",
              request_id: c.get("requestId"),
            },
          },
          402,
        );
      }
    } else {
      const denial = await checkFeature(c.env, orgId, "room_memory");
      if (denial) return c.json(denialBody(c.get("requestId"), denial), 402);
    }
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
