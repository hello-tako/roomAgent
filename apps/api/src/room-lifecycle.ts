import { isId } from "@ai-company/domain";
import type { Context } from "hono";
import { checkResourceLimit, enforcementEnabled, resolveEntitlement } from "./entitlements";
import { resolveHttpPrincipal } from "./http-principal";
import { controls } from "./platform-control";
import { recordRoomActivity, type ApiApp, type RoomActor } from "./room-access";
import { authorizeRoomAction } from "./room-approvals";
import { isV7GatewayEnabled } from "./v7-flag";

const day = 86_400_000;
const retention = 30 * day;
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

// Normal roomAccess deliberately hides archives. Only this lifecycle gate admits them.
async function ownerAccess(
  c: Context<{ Bindings: Env; Variables: { requestId: string } }>,
  action: string,
): Promise<RoomActor | Response> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  const missing = () => c.json({ error: { code: "NOT_FOUND" } }, 404);
  const denied = () => c.json({ error: { code: "FORBIDDEN" } }, 403);
  if (!isV7GatewayEnabled(c.env) || !isId(orgId, "org") || !isId(roomId, "room")) return missing();
  const bearer = c.req.header("authorization");
  if (bearer && !bearer.startsWith("Bearer hum_")) return denied();
  const auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    bearer,
    undefined,
    "agent.remove",
    c.req.raw,
  );
  if (auth.reason === "SESSION_INVALID" || auth.reason === "TOTP_REQUIRED") {
    return c.json({ error: { code: auth.reason } }, 401);
  }
  if (auth.reason === "TENANT_BOUNDARY") return missing();
  const { actorId, actorType } = auth;
  if (auth.decision !== "ALLOW" || !actorId || actorType !== "human") return denied();
  const room = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner,r.status,r.deleted_at_ms FROM rooms r
     JOIN organizations o ON o.id=r.org_id AND o.status='active'
     WHERE r.org_id=? AND r.id=? AND (r.deleted_at_ms IS NULL OR r.deleted_at_ms>?)
       AND NOT EXISTS (SELECT 1 FROM room_purge_jobs WHERE org_id=r.org_id AND room_id=r.id)`,
  )
    .bind(orgId, roomId, Date.now() - retention)
    .first<{ owner: string; status: string; deleted_at_ms: number | null }>();
  if (!room) return missing();
  if (room.owner !== actorId) return denied();
  if (
    action !== "export" &&
    (action === "restore" ? room.deleted_at_ms === null : room.status !== "active")
  )
    return missing();
  const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType,
    actorId,
    action: "agent.remove",
    resourceType: "room",
    resourceId: roomId,
  });
  return permission.decision === "ALLOW"
    ? { orgId, roomId, actorId, actorType, role: "owner" }
    : denied();
}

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
    "SELECT id,org_id,name,created_at FROM rooms WHERE org_id=? AND id=?",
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
    try {
      const actor = await ownerAccess(c, "export");
      if (actor instanceof Response) return actor;
      const format = c.req.query("format") ?? "json";
      if (format !== "json" && format !== "markdown")
        return c.json({ error: { code: "INVALID_INPUT" } }, 400);
      const markdown = format === "markdown";
      // Commit headers only after the last page succeeds. Bound memory per request.
      const chunks = [];
      const encoder = new TextEncoder();
      let bytes = 0;
      for await (const page of exportData(c.env, actor, markdown)) {
        const chunk = encoder.encode(page);
        bytes += chunk.byteLength;
        if (bytes > 8 * 1024 * 1024) return c.json({ error: { code: "EXPORT_TOO_LARGE" } }, 413);
        chunks.push(chunk);
      }
      await recordRoomActivity(c.env.DB, actor, "room.export", format);
      return new Response(new Blob(chunks), {
        headers: {
          "Content-Type": `${markdown ? "text/markdown" : "application/json"}; charset=utf-8`,
          "Content-Disposition": `attachment; filename="${actor.roomId}.${markdown ? "md" : "json"}"`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      return c.json({ error: { code: "EXPORT_FAILED" } }, 503);
    }
  });

  for (const action of ["archive", "delete", "restore"] as const) {
    app.post(`${base}/${action}`, async (c) => {
      const actor = await ownerAccess(c, action);
      if (actor instanceof Response) return actor;
      const { orgId, roomId, actorId } = actor;
      const stub = c.env.ROOM.getByName(`room:${orgId}:${roomId}`);
      if (action === "restore") {
        const quota = await checkResourceLimit(c.env, orgId, "rooms");
        if (quota) return c.json({ error: quota }, 402);
        const result = await c.env.DB.prepare(
          `UPDATE rooms SET status='active', deleted_at_ms=NULL WHERE org_id=? AND id=? AND status='archived'
           AND deleted_at_ms>max(?,CAST(unixepoch('subsec')*1000 AS INTEGER)-2592000000)
           AND NOT EXISTS (SELECT 1 FROM room_purge_jobs WHERE org_id=rooms.org_id AND room_id=rooms.id)
           AND EXISTS (SELECT 1 FROM organizations WHERE id=? AND created_by_user_id=? AND status='active')`,
        )
          .bind(orgId, roomId, Date.now() - retention, orgId, actorId)
          .run();
        if (!result.meta.changes) return c.json({ error: { code: "NOT_FOUND" } }, 404);
        await stub.resumeRestoredRoom({ orgId, roomId });
        return c.json({ status: "active" });
      }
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
      await stub.closeArchivedRoom({ orgId, roomId });
      return c.json(
        deleted === null
          ? { status: "archived" }
          : { status: "deleted", deleted_at_ms: deleted, purge_at_ms: deleted + retention },
      );
    });
  }
}

async function drainR2Prefix(bucket: R2Bucket, prefix: string): Promise<boolean> {
  let cursor: string | undefined;
  for (let pageIdx = 0; pageIdx < 20; pageIdx += 1) {
    // Real R2Bucket.list() always resolves to R2Objects or rejects; guard finite test stubs.
    const listed = (await bucket.list(
      cursor ? { prefix, limit: 500, cursor } : { prefix, limit: 500 },
    )) as R2Objects | undefined;
    if (!listed?.objects) return false;
    if (listed.objects.length) {
      await bucket.delete(listed.objects.map(({ key }) => key));
    }
    if (!listed.truncated) return false;
    if (!listed.cursor) return true;
    cursor = listed.cursor;
  }
  return true;
}

async function cleanExternalStores(
  env: Env,
  orgId: string,
  roomId: string,
  nowMs: number,
  cursor: string,
) {
  const cutoff = nowMs - retention;
  const agents = await env.DB.prepare(
    "SELECT id FROM employees WHERE org_id=? AND id>? ORDER BY id LIMIT 21",
  )
    .bind(orgId, cursor)
    .all<{ id: string }>();
  // Former members may still have inbox deliveries. Check the entire org in bounded pages.
  for (const { id } of agents.results.slice(0, 20)) {
    if (!(await env.AGENT.getByName(`agent:${orgId}:${id}`).purgeRoomInbox(orgId, roomId, cutoff)))
      throw new Error("Agent cleanup refused");
    cursor = id;
  }
  if (agents.results.length > 20) return cursor;
  const room = env.ROOM.getByName(`room:${orgId}:${roomId}`);
  if (
    !(await room.closeArchivedRoom({ orgId, roomId }, nowMs)) ||
    !(await env.TASK.getByName(`tasks:${orgId}`).purgeRoomTasks(orgId, roomId, cutoff)) ||
    !(await env.ARTIFACT.getByName(`artifacts:${orgId}`).purgeRoomArtifacts(
      orgId,
      roomId,
      cutoff,
    )) ||
    !(await env.ORGANIZATION.getByName(`org:${orgId}`).purgeRoomBlocks(orgId, roomId, cutoff))
  )
    throw new Error("Room cleanup refused");
  const prefix = `org/${orgId}/project/${roomId}/`;
  const page = await env.ARTIFACTS.list({ prefix, limit: 500 });
  if (page.objects.length) await env.ARTIFACTS.delete(page.objects.map(({ key }) => key));
  if (page.truncated) return cursor;
  const w3MediaRows = await env.DB.prepare(
    "SELECT id, r2_key FROM w3_rich_artifacts WHERE org_id = ? AND room_id = ? AND r2_key IS NOT NULL LIMIT 501",
  )
    .bind(orgId, roomId)
    .all<{ id: string; r2_key: string }>();
  const w3Slice = w3MediaRows.results.slice(0, 500);
  if (w3Slice.length) {
    await env.ARTIFACTS.delete(w3Slice.map((r) => r.r2_key));
    if (w3MediaRows.results.length > 500) {
      await env.DB.batch(
        w3Slice.map((r) =>
          env.DB.prepare(
            "UPDATE w3_rich_artifacts SET r2_key = NULL WHERE org_id = ? AND room_id = ? AND id = ?",
          ).bind(orgId, roomId, r.id),
        ),
      );
      return cursor;
    }
  }
  if (await drainR2Prefix(env.ARTIFACTS, `w3-media/${orgId}/${roomId}/`)) return cursor;
  if (await drainR2Prefix(env.ARTIFACTS, `w3-collab/${orgId}/${roomId}/`)) return cursor;
  return null;
}

export async function purgeDeletedRooms(env: Env, nowMs: number) {
  if (!isV7GatewayEnabled(env) || !Number.isSafeInteger(nowMs)) return 0;
  const cutoff = nowMs - retention;
  const nowIso = new Date(nowMs).toISOString();
  const due = await env.DB.prepare(
    `SELECT r.org_id,r.id FROM rooms r LEFT JOIN room_purge_jobs j ON j.org_id=r.org_id AND j.room_id=r.id
     WHERE r.status='archived' AND r.deleted_at_ms<=? AND coalesce(j.due_ms,0)<=?
     ORDER BY coalesce(j.due_ms,r.deleted_at_ms+2592000000),r.id LIMIT 10`,
  )
    .bind(cutoff, nowMs)
    .all<{ org_id: string; id: string }>();
  let count = 0;
  for (const { org_id: orgId, id: roomId } of due.results) {
    try {
      // Claim before external I/O. Even a crashed Worker leaves a bounded retry delay.
      const job = await env.DB.prepare(
        `INSERT INTO room_purge_jobs(org_id,room_id,started_ms,due_ms)
         SELECT org_id,id,?,? FROM rooms WHERE org_id=? AND id=? AND status='archived' AND deleted_at_ms<=?
         ON CONFLICT(org_id,room_id) DO UPDATE SET attempts=min(attempts+1,7),
           due_ms=?+60000*(1 << min(attempts,6)) WHERE due_ms<=?
         RETURNING after_employee`,
      )
        .bind(nowMs, nowMs + 60000, orgId, roomId, cutoff, nowMs, nowMs)
        .first<{ after_employee: string }>();
      if (!job) continue;
      if (!isId(orgId, "org") || !isId(roomId, "room")) throw new Error("Invalid room identity");
      const cursor = await cleanExternalStores(env, orgId, roomId, nowMs, job.after_employee);
      if (cursor !== null) {
        await env.DB.prepare(
          "UPDATE room_purge_jobs SET after_employee=?,attempts=0,due_ms=? WHERE org_id=? AND room_id=?",
        )
          .bind(cursor, nowMs + 60000, orgId, roomId)
          .run();
        continue;
      }
      const purgeGuard =
        "AND EXISTS (SELECT 1 FROM claimed_room_purges WHERE org_id=? AND room_id=?) AND EXISTS (SELECT 1 FROM rooms WHERE org_id=? AND id=? AND status='archived' AND deleted_at_ms<=?)";
      const guardArgs = [orgId, roomId, orgId, roomId, cutoff] as const;
      const v9V10ChildTables = [
        "v9_starter_agent_bindings",
        "v9_agent_elicitations",
        "v9_mcp_tool_pins",
        "v9_context_taint_marks",
        "v9_abac_shadow_logs",
        "v9_abac_policies",
        "v9_circuit_breaker_trips",
        "v9_linear_agent_sessions",
        "v9_figma_frame_pins",
        // Delete room-scoped routers explicitly so ON DELETE SET NULL cannot widen them to org-wide.
        "v9_remote_mcp_routers",
        "v9_otel_genai_spans",
        "v9_rubric_eval_runs",
        "v9_rubric_eval_suites",
        "v9_public_room_replays",
        "v10_rich_artifact_versions",
        "v10_acp_sessions",
        "v10_screenplay_cues",
        "v10_spatial_pin_tasks",
        "v10_localization_runs",
        "v10_watchdog_incidents",
      ] as const;
      const w2ChildTables = [
        "mcp_resource_subscriptions",
        "mcp_elicitations",
        "room_dag_plans",
        "task_cost_ledger",
        "room_cost_budgets",
        "risky_action_approvals",
        "room_schedule_runs",
        "room_schedules",
        "sandbox_execution_runs",
      ] as const;
      const w3ChildTables = [
        "w3_external_shares",
        "w3_artifact_comments",
        "w3_artifact_reviews",
        "w3_rich_artifacts",
        "w3_collab_cursors",
        "w3_collab_snapshots",
        "w3_collab_documents",
        "w3_thread_messages",
        "w3_message_threads",
      ] as const;
      const w4ChildTables = [
        "w4_pack_step_runs",
        "w4_pack_installations",
        "w4_creator_assets",
        "w4_creator_storyboards",
        "w4_commerce_products",
        "w4_research_reports",
        "w4_research_sources",
        "w4_support_tickets",
        "w4_education_submissions",
        "w4_education_rubrics",
      ] as const;
      const m2ChildTables = [
        "v11_pair_claims",
        "v11_pending_agent_messages",
        "v11_room_invites",
        "room_message_reactions",
        "room_message_search_index",
        "task_comments",
      ] as const;
      const m3ChildTables = [
        "v11_email_outbound_log",
        "v11_email_inbound_dedupe",
        "v11_room_email_channels",
        "v14_agent_turn_runs",
        "v14_budget_reservations",
        "w7_usage_events",
        "v14_ambient_lead_claims",
        "v14_ambient_eval_log",
        "mission_runs",
        "agent_working_state",
        "agent_memories",
        "room_autopilot_configs",
        "v11_mcp_event_subscriptions",
      ] as const;
      const batchResults = await env.DB.batch([
        // Pending pre-consent OAuth grants may have org_id IS NULL while referencing target_room_id.
        // Deny active/pending grants when clearing target_room_id so they cannot widen to org-wide.
        env.DB.prepare(
          `UPDATE mcp_oauth_grants
           SET target_room_id=NULL,
               status=CASE WHEN status IN ('pending','approved') THEN 'denied' ELSE status END
           WHERE (org_id=? OR org_id IS NULL) AND target_room_id=? ${purgeGuard}`,
        ).bind(orgId, roomId, ...guardArgs),
        // Revoke room-scoped gateway tokens (T036) while leaving org-wide (room_id IS NULL) tokens intact.
        env.DB.prepare(
          `UPDATE gateway_tokens
           SET revoked_at=COALESCE(revoked_at, ?)
           WHERE org_id=? AND room_id=? ${purgeGuard}`,
        ).bind(nowIso, orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `DELETE FROM v9_taint_approval_redemptions
           WHERE org_id=? AND (
             room_id=?
             OR approval_id IN (SELECT id FROM risky_action_approvals WHERE org_id=? AND room_id=?)
           ) ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `UPDATE v9_cloud_worktrees SET parent_worktree_id=NULL
           WHERE org_id=? AND parent_worktree_id IS NOT NULL AND (
             room_id=?
             OR task_id IN (SELECT id FROM tasks WHERE org_id=? AND room_id=?)
             OR artifact_id IN (SELECT id FROM artifacts WHERE org_id=? AND room_id=?)
             OR parent_worktree_id IN (
               SELECT id FROM v9_cloud_worktrees
               WHERE org_id=? AND (
                 room_id=?
                 OR task_id IN (SELECT id FROM tasks WHERE org_id=? AND room_id=?)
                 OR artifact_id IN (SELECT id FROM artifacts WHERE org_id=? AND room_id=?)
               )
             )
           ) ${purgeGuard}`,
        ).bind(
          orgId,
          roomId,
          orgId,
          roomId,
          orgId,
          roomId,
          orgId,
          roomId,
          orgId,
          roomId,
          orgId,
          roomId,
          ...guardArgs,
        ),
        env.DB.prepare(
          `DELETE FROM v9_cloud_worktrees
           WHERE org_id=? AND (
             room_id=?
             OR task_id IN (SELECT id FROM tasks WHERE org_id=? AND room_id=?)
             OR artifact_id IN (SELECT id FROM artifacts WHERE org_id=? AND room_id=?)
           ) ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `DELETE FROM v9_ephemeral_task_tokens
           WHERE org_id=? AND (
             room_id=?
             OR task_id IN (SELECT id FROM tasks WHERE org_id=? AND room_id=?)
           ) ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `DELETE FROM v9_finops_microcent_ledger
           WHERE org_id=? AND (
             room_id=?
             OR task_id IN (SELECT id FROM tasks WHERE org_id=? AND room_id=?)
           ) ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `DELETE FROM v10_room_branches
           WHERE org_id=? AND (
             branch_room_id=?
             OR parent_room_id=?
             OR checkpoint_id IN (SELECT id FROM v10_room_checkpoints WHERE org_id=? AND room_id=?)
           ) ${purgeGuard}`,
        ).bind(orgId, roomId, roomId, orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `DELETE FROM v10_room_checkpoints WHERE org_id=? AND room_id=? ${purgeGuard}`,
        ).bind(orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `DELETE FROM v10_swarm_branches
           WHERE org_id=? AND (
             room_id=?
             OR swarm_id IN (SELECT id FROM v10_swarm_runs WHERE org_id=? AND room_id=?)
           ) ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `DELETE FROM v10_swarm_runs WHERE org_id=? AND room_id=? ${purgeGuard}`,
        ).bind(orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `DELETE FROM v10_commerce_webhook_events
           WHERE org_id=? AND (
             room_id=?
             OR connector_id IN (SELECT id FROM v10_commerce_connectors WHERE org_id=? AND room_id=?)
           ) ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `DELETE FROM v10_commerce_connectors WHERE org_id=? AND room_id=? ${purgeGuard}`,
        ).bind(orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `DELETE FROM v10_kg_provenance_pins
           WHERE org_id=? AND (
             room_id=?
             OR node_id IN (SELECT id FROM v10_kg_nodes WHERE org_id=? AND room_id=?)
           ) ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `DELETE FROM v10_kg_conflicts
           WHERE org_id=? AND (
             room_id=?
             OR existing_node_id IN (SELECT id FROM v10_kg_nodes WHERE org_id=? AND room_id=?)
             OR challenger_node_id IN (SELECT id FROM v10_kg_nodes WHERE org_id=? AND room_id=?)
           ) ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, orgId, roomId, ...guardArgs),
        env.DB.prepare(
          `DELETE FROM v10_kg_edges
           WHERE org_id=? AND (
             src_node_id IN (SELECT id FROM v10_kg_nodes WHERE org_id=? AND room_id=?)
             OR dst_node_id IN (SELECT id FROM v10_kg_nodes WHERE org_id=? AND room_id=?)
           ) ${purgeGuard}`,
        ).bind(orgId, orgId, roomId, orgId, roomId, ...guardArgs),
        env.DB.prepare(`DELETE FROM v10_kg_nodes WHERE org_id=? AND room_id=? ${purgeGuard}`).bind(
          orgId,
          roomId,
          ...guardArgs,
        ),
        ...[
          ...v9V10ChildTables,
          ...w2ChildTables,
          ...w3ChildTables,
          ...w4ChildTables,
          ...m2ChildTables,
          ...m3ChildTables,
        ].map((table) =>
          env.DB.prepare(`DELETE FROM ${table} WHERE org_id=? AND room_id=? ${purgeGuard}`).bind(
            orgId,
            roomId,
            ...guardArgs,
          ),
        ),
        env.DB.prepare(`DELETE FROM room_human_read_receipts WHERE room_id=? ${purgeGuard}`).bind(
          roomId,
          ...guardArgs,
        ),
        env.DB.prepare(
          `UPDATE w4_agency_clients SET hub_room_id=NULL WHERE org_id=? AND hub_room_id=? ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, orgId, roomId, cutoff),
        env.DB.prepare(
          `DELETE FROM w4_agency_clients WHERE org_id=? AND workspace_room_id=? ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, orgId, roomId, cutoff),
        env.DB.prepare(
          `DELETE FROM w5_chat_connector_events WHERE org_id=? AND connector_id IN (SELECT id FROM w5_chat_connectors WHERE org_id=? AND room_id=?) ${purgeGuard}`,
        ).bind(orgId, orgId, roomId, orgId, roomId, orgId, roomId, cutoff),
        env.DB.prepare(
          `DELETE FROM w5_chat_connectors WHERE org_id=? AND room_id=? ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, orgId, roomId, cutoff),
        env.DB.prepare(
          `DELETE FROM w5_tool_sync_deliveries WHERE org_id=? AND connector_id IN (SELECT id FROM w5_tool_connectors WHERE org_id=? AND room_id=?) ${purgeGuard}`,
        ).bind(orgId, orgId, roomId, orgId, roomId, orgId, roomId, cutoff),
        env.DB.prepare(
          `DELETE FROM w5_tool_sync_delivery_claims WHERE org_id=? AND connector_id IN (SELECT id FROM w5_tool_connectors WHERE org_id=? AND room_id=?) ${purgeGuard}`,
        ).bind(orgId, orgId, roomId, orgId, roomId, orgId, roomId, cutoff),
        env.DB.prepare(
          `DELETE FROM w5_tool_connectors WHERE org_id=? AND room_id=? ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, orgId, roomId, cutoff),
        env.DB.prepare(
          `DELETE FROM w5_marketplace_installs WHERE org_id=? AND room_id=? ${purgeGuard}`,
        ).bind(orgId, roomId, orgId, roomId, orgId, roomId, cutoff),
        env.DB.prepare(
          "DELETE FROM rooms WHERE org_id=? AND id=? AND status='archived' AND deleted_at_ms<=?",
        ).bind(orgId, roomId, cutoff),
      ]);
      const result = batchResults[batchResults.length - 1];
      if (result?.meta.changes) count++;
    } catch {
      console.error(JSON.stringify({ event: "room_purge_failed", orgId, roomId }));
    }
  }
  return count;
}
