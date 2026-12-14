import { isId } from "@ai-company/domain";
import { enforcementEnabled, resolveEntitlement } from "./entitlements";
import { controls } from "./platform-control";
import { recordRoomActivity, roomAccess, type ApiApp, type RoomActor } from "./room-access";
import { authorizeRoomAction } from "./room-approvals";
import { isV7GatewayEnabled } from "./v7-flag";

const day = 86_400_000;
const base = "/orgs/:orgId/rooms/:roomId/ops";
const sections = {
  members: `SELECT employee_id,joined_at FROM room_memberships
    WHERE org_id=? AND room_id=? AND status='active' ORDER BY employee_id`,
  tasks: `SELECT t.id,t.title,t.state,t.assignee_id,b.human_id,b.due_at,b.rank FROM tasks t
    LEFT JOIN room_board b ON b.org_id=t.org_id AND b.room_id=t.room_id AND b.task_id=t.id
    WHERE t.org_id=? AND t.room_id=? ORDER BY b.rank,t.id`,
  notes: `SELECT id,kind,body,created_by,created_at,superseded_by FROM room_memory
    WHERE org_id=? AND room_id=? ORDER BY created_at,id`,
  artifacts: `SELECT id,task_id,canonical_version,updated_at FROM artifacts
    WHERE org_id=? AND room_id=? ORDER BY id`,
};

// Indent user text as Markdown code so embedded HTML, links and headings stay inert.
function markdownRow(record: Record<string, unknown>) {
  const data = record.data as Record<string, unknown> | undefined;
  const body = record.title ?? record.body ?? data?.body;
  const label = record.type ?? record.kind ?? record.state;
  const by = record.created_by ?? data?.actor_id;
  const text = body
    ? [record.created_at, label, by, body].filter(Boolean).join(" · ")
    : JSON.stringify(record);
  return text.replace(/\r\n?|\n/g, "\n    ");
}

async function* exportData(env: Env, actor: RoomActor, markdown: boolean) {
  const { orgId, roomId } = actor;
  const room = await env.DB.prepare(
    "SELECT id,org_id,name,created_at FROM rooms WHERE org_id=? AND id=? AND status='active'",
  )
    .bind(orgId, roomId)
    .first();
  if (!room) throw new Error("Room unavailable");
  const plan = enforcementEnabled(env) ? await resolveEntitlement(env, orgId) : null;
  const since = plan ? new Date(Date.now() - plan.limits.history_days * day).toISOString() : "";
  const notesAllowed =
    (!plan || plan.limits.features.includes("room_memory")) &&
    (await controls(env.DB, orgId)).memory;
  const stub = env.ROOM.getByName(`room:${orgId}:${roomId}`);
  const head = await stub.exportRoomEvents(actor, 0, null, since);
  yield markdown ? `# Room\n\n    ${JSON.stringify(room)}\n` : `{"room":${JSON.stringify(room)}`;
  for (const [name, sql] of Object.entries({ ...sections, events: "" })) {
    if (name === "notes" && !notesAllowed) continue;
    yield markdown ? `\n## ${name}\n\n` : `,"${name}":[`;
    let cursor = 0;
    while (true) {
      const rows = sql
        ? (await env.DB.prepare(`${sql} LIMIT 100 OFFSET ?`).bind(orgId, roomId, cursor).all())
            .results
        : (cursor ? await stub.exportRoomEvents(actor, cursor, head.through, since) : head).events;
      if (!rows.length) break;
      const lines = rows.map((row) => (markdown ? markdownRow(row) : JSON.stringify(row)));
      yield markdown ? `    ${lines.join("\n    ")}\n` : (cursor ? "," : "") + lines.join(",");
      if (rows.length < 100) break;
      cursor = sql ? cursor + rows.length : Number(rows.at(-1)!.seq);
    }
    if (!markdown) yield "]";
  }
  if (!markdown) yield "}";
}

export function registerRoomLifecycle(app: ApiApp) {
  app.get(`${base}/export`, async (c) => {
    const actor = await roomAccess(c);
    if (actor instanceof Response) return actor;
    const format = c.req.query("format") ?? "json";
    if (format !== "json" && format !== "markdown")
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const markdown = format === "markdown";
    const data = exportData(c.env, actor, markdown);
    const first = await data.next();
    await recordRoomActivity(c.env.DB, actor, "room.export", format);
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(first.value ?? ""));
        },
        async pull(controller) {
          const next = await data.next();
          if (next.done) controller.close();
          else controller.enqueue(encoder.encode(next.value));
        },
        async cancel() {
          await data.return();
        },
      }),
      {
        headers: {
          "Content-Type": `${markdown ? "text/markdown" : "application/json"}; charset=utf-8`,
          "Content-Disposition": `attachment; filename="${actor.roomId}.${markdown ? "md" : "json"}"`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  });

  for (const action of ["archive", "delete"] as const) {
    app.post(`${base}/${action}`, async (c) => {
      const actor = await roomAccess(c, "agent.remove");
      if (actor instanceof Response) return actor;
      if (
        actor.actorType !== "human" ||
        actor.role !== "owner" ||
        !c.req.header("authorization")?.startsWith("Bearer hum_")
      )
        return c.json({ error: { code: "FORBIDDEN" } }, 403);
      const { orgId, roomId, actorId } = actor;
      if (
        action === "delete" &&
        !(await authorizeRoomAction(c.env, {
          orgId,
          roomId,
          actorId,
          action: "delete",
          target: roomId,
        }))
      )
        return c.json({ status: "pending", retry: true }, 202);
      const deleted = action === "delete" ? Date.now() : null;
      const result = await c.env.DB.prepare(
        `UPDATE rooms SET status='archived', deleted_at_ms=? WHERE org_id=? AND id=? AND status='active'
         AND EXISTS (SELECT 1 FROM organizations WHERE id=? AND created_by_user_id=? AND status='active')`,
      )
        .bind(deleted, orgId, roomId, orgId, actorId)
        .run();
      if (!result.meta.changes) return c.json({ error: { code: "NOT_FOUND" } }, 404);
      await c.env.ROOM.getByName(`room:${orgId}:${roomId}`).closeArchivedRoom({ orgId, roomId });
      return c.json(
        deleted === null
          ? { status: "archived" }
          : { status: "deleted", deleted_at_ms: deleted, purge_at_ms: deleted + 30 * day },
      );
    });
  }
}

export async function purgeDeletedRooms(env: Env, nowMs: number) {
  if (!isV7GatewayEnabled(env) || !Number.isSafeInteger(nowMs)) return 0;
  const cutoff = nowMs - 30 * day;
  const due = await env.DB.prepare(
    `SELECT org_id,id FROM rooms WHERE status='archived' AND deleted_at_ms<=?
     ORDER BY deleted_at_ms LIMIT 10`,
  )
    .bind(cutoff)
    .all<{ org_id: string; id: string }>();
  let count = 0;
  for (const { org_id: orgId, id: roomId } of due.results) {
    if (!isId(orgId, "org") || !isId(roomId, "room")) continue;
    try {
      // Leave the indexed tombstone until both external stores are clean. Large rooms
      // drain one bounded R2 batch per sweep, always from the start of the prefix.
      const stub = env.ROOM.getByName(`room:${orgId}:${roomId}`);
      if (!(await stub.closeArchivedRoom({ orgId, roomId }, nowMs))) continue;
      if (!(await env.TASK.getByName(`tasks:${orgId}`).purgeRoomTasks(orgId, roomId, cutoff)))
        continue;
      const prefix = `org/${orgId}/project/${roomId}/artifact/`;
      const page = await env.ARTIFACTS.list({ prefix, limit: 500 });
      if (page.objects.length) await env.ARTIFACTS.delete(page.objects.map(({ key }) => key));
      if (page.truncated) continue;
      const result = await env.DB.prepare(
        "DELETE FROM rooms WHERE org_id=? AND id=? AND status='archived' AND deleted_at_ms<=?",
      )
        .bind(orgId, roomId, cutoff)
        .run();
      if (result.meta.changes) count++;
    } catch {
      console.error(JSON.stringify({ event: "room_purge_failed", orgId, roomId }));
    }
  }
  return count;
}
