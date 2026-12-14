import { isId, TASK_STATES, type TaskCommandName, type TaskState } from "@ai-company/domain";
import { z } from "zod";
import { controls, limitedBody } from "./platform-control";
import { recordRoomActivity, roomAccess, type ApiApp } from "./room-access";

const board = "/orgs/:orgId/rooms/:roomId/ops/board";
const patch = z
  .object({
    rank: z.number().int().safe().optional(),
    due_at: z
      .string()
      .datetime({ offset: true })
      .refine((v) => Number.isFinite(Date.parse(v)))
      .nullish(),
    human_id: z
      .string()
      .refine((v) => isId(v, "usr"))
      .nullish(),
    assignee_id: z
      .string()
      .refine((v) => isId(v, "emp"))
      .optional(),
    status: z.enum(TASK_STATES).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0)
  .refine((v) => !v.assignee_id || !v.status || v.status === "QUEUED");

// Only TaskDO decides whether the requested move is possible from the current state.
const moves: Partial<Record<TaskState, [TaskCommandName, string]>> = {
  QUEUED: ["resume", "task.assign"],
  DELIVERED: ["deliver", "task.assign"],
  ACKNOWLEDGED: ["ack", "task.accept"],
  WORKING: ["start", "task.accept"],
  REVIEW: ["submit", "task.accept"],
  REVISION: ["request_revision", "artifact.review"],
  APPROVED: ["approve", "artifact.approve"],
  COMPLETED: ["complete", "task.assign"],
  FAILED: ["fail", "task.cancel"],
  CANCELLED: ["cancel", "task.cancel"],
};

const otherWriteScopes = new Set(Object.values(moves).map(([, scope]) => scope));
otherWriteScopes.delete("task.assign");

const eligibleHuman = `EXISTS (
  SELECT 1 FROM organizations o WHERE o.id=? AND o.status='active' AND
  (o.created_by_user_id=? OR EXISTS (
    SELECT 1 FROM room_roles r JOIN organization_human_memberships h
      ON h.org_id=r.org_id AND h.user_id=r.actor_id AND h.status='active'
    WHERE r.org_id=o.id AND r.room_id=? AND r.actor_type='human' AND r.actor_id=?)))`;

export function registerRoomBoard(app: ApiApp): void {
  app.get(board, async (c) => {
    const actor = await roomAccess(c, "task.read");
    if (actor instanceof Response) return actor;
    const { orgId, roomId } = actor;
    if (!(await controls(c.env.DB, orgId)).dag)
      return c.json({ error: { code: "PLATFORM_POLICY" } }, 403);
    const offset = Number(c.req.query("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0)
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const { results } = await c.env.DB.prepare(
      `SELECT t.id AS task_id,t.title,t.state AS status,t.assignee_id,t.pause_reason,
        COALESCE(b.rank,0) AS rank,b.due_at,b.human_id,n.plan_id,n.node_key,
        json_group_array(p.id ORDER BY p.id) FILTER (WHERE p.id IS NOT NULL) AS parents,
        json_group_array(p.id ORDER BY p.id) FILTER (WHERE p.state!='COMPLETED' AND w.parent_id IS NULL) AS blockers
       FROM tasks t
       LEFT JOIN room_board b ON b.org_id=t.org_id AND b.room_id=t.room_id AND b.task_id=t.id
       LEFT JOIN task_plan_nodes n ON n.org_id=t.org_id AND n.room_id=t.room_id AND n.task_id=t.id
       LEFT JOIN task_dependencies d ON d.org_id=t.org_id AND d.task_id=t.id
       LEFT JOIN tasks p ON p.org_id=t.org_id AND p.room_id=t.room_id AND p.id=d.depends_on
       LEFT JOIN task_dependency_waivers w ON w.org_id=t.org_id AND w.task_id=t.id AND w.parent_id=p.id
       WHERE t.org_id=? AND t.room_id=? GROUP BY t.id ORDER BY rank,t.id LIMIT 101 OFFSET ?`,
    )
      .bind(orgId, roomId, offset)
      .all<{ parents: string; blockers: string }>();
    return c.json({
      tasks: results.slice(0, 100).map(({ parents, blockers, ...task }) => ({
        ...task,
        depends_on: JSON.parse(parents) as string[],
        blocked_by: JSON.parse(blockers) as string[],
      })),
      next_offset: results.length > 100 ? offset + 100 : null,
    });
  });

  app.put(`${board}/:taskId`, async (c) => {
    // A writer may have only one scope (e.g. task.accept). Check for any board
    // write permission before reading, then enforce the exact move below.
    let writer = await roomAccess(c, "task.assign");
    for (const scope of otherWriteScopes) {
      if (!(writer instanceof Response) || writer.status !== 403) break;
      writer = await roomAccess(c, scope);
    }
    if (writer instanceof Response) return writer;
    const raw = await limitedBody(c.req.raw);
    let body: unknown;
    try {
      body = JSON.parse(raw ?? "");
    } catch {
      body = null;
    }
    const input = patch.safeParse(body).data;
    const move = input?.status ? moves[input.status] : undefined;
    const scope = move?.[1] ?? "task.assign";
    const actor = await roomAccess(c, scope);
    if (actor instanceof Response) return actor;
    const { orgId, roomId, actorType, actorId } = actor;
    const taskId = c.req.param("taskId");
    const missing = () => c.json({ error: { code: "NOT_FOUND" } }, 404);
    if (!isId(taskId, "task")) return missing();
    if (!input || (input.status && !move)) return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const { human_id, due_at, rank, assignee_id } = input;
    const metadata = human_id !== undefined || rank !== undefined || due_at !== undefined;
    if (metadata && scope !== "task.assign") {
      const assign = await roomAccess(c, "task.assign");
      if (assign instanceof Response) return assign;
    }
    const humanArgs = [orgId, human_id ?? null, roomId, human_id ?? null];
    const task = await c.env.DB.prepare(
      `SELECT state FROM tasks WHERE org_id=? AND room_id=? AND id=?
        AND (? IS NULL OR ${eligibleHuman})
        AND (? IS NULL OR EXISTS (SELECT 1 FROM room_memberships m WHERE m.org_id=tasks.org_id
          AND m.room_id=tasks.room_id AND m.employee_id=? AND m.status='active'))`,
    )
      .bind(
        orgId,
        roomId,
        taskId,
        human_id ?? null,
        ...humanArgs,
        assignee_id ?? null,
        assignee_id ?? null,
      )
      .first<{ state: TaskState }>();
    if (!task) return missing();
    const command = assignee_id ? "assign" : move?.[0];
    let status: string | null = task.state;
    if (command) {
      if (command === "approve" && actor.role !== "owner" && actor.role !== "approver")
        return c.json({ error: { code: "FORBIDDEN" } }, 403);
      const result = await c.env.TASK.getByName(`tasks:${orgId}`).execute({
        orgId,
        roomId,
        expectedRoomId: roomId,
        ...(input.status ? { requestedState: input.status } : {}),
        actorType,
        actorId,
        taskId,
        command,
        assigneeId: assignee_id ?? null,
        title: null,
        objective: null,
        dependsOn: [],
        idempotencyKey: c.req.header("x-idempotency-key") ?? crypto.randomUUID(),
      });
      if (result.decision !== "ALLOW") {
        const code = result.reason;
        if (code === "TENANT_BOUNDARY" || code === "ROOM_MISMATCH") return missing();
        return c.json(
          { error: { code } },
          [
            "INVALID_TRANSITION",
            "INVALID_INPUT",
            "DEPENDENCY_PENDING",
            "DEPENDENCY_NOT_COMPLETED",
          ].includes(code)
            ? 400
            : 403,
        );
      }
      status = result.state;
    }
    if (metadata) {
      // Patch only supplied fields, and recheck human membership after any RPC.
      const saved = await c.env.DB.prepare(
        `INSERT INTO room_board(org_id,room_id,task_id,rank,due_at,human_id)
         SELECT ?,?,?,?,?,? WHERE ? IS NULL OR ${eligibleHuman}
         ON CONFLICT(org_id,room_id,task_id) DO UPDATE SET
           rank=CASE WHEN ? THEN excluded.rank ELSE rank END,
           due_at=CASE WHEN ? THEN excluded.due_at ELSE due_at END,
           human_id=CASE WHEN ? THEN excluded.human_id ELSE human_id END`,
      )
        .bind(
          orgId,
          roomId,
          taskId,
          rank ?? 0,
          due_at ?? null,
          human_id ?? null,
          human_id ?? null,
          ...humanArgs,
          rank !== undefined,
          due_at !== undefined,
          human_id !== undefined,
        )
        .run();
      if (!saved.meta.changes) return missing();
    }
    await recordRoomActivity(c.env.DB, actor, "board.update", taskId);
    return c.json({ task_id: taskId, status });
  });
}
