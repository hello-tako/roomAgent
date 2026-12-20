import {
  isId,
  validateTaskPlan,
  workKinds,
  type PlanNode,
  type WorkKind,
} from "@ai-company/domain";
import type { Context } from "hono";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";
import { registerV10SwarmOrchestratorRoutes } from "./v10-swarm-orchestrator";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { BUILT_IN_AGENT_CATALOG, type AgentDirectoryProfile } from "./w2-agent-directory";
import { w2RoomAccess } from "./w2-room-access";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const PLAN_ID_RE = /^[a-z]+_[0-9a-f]{32}$/;
const DEFAULT_STEP_COST_CENTS = 15;

export interface DagPlanNodeSpec extends PlanNode {
  assignee_id: string | null;
  deadline_iso: string | null;
  estimated_cost_cents: number;
  task_id?: string | null;
  previous_task_ids?: string[];
}

interface DagPlanRow {
  id: string;
  org_id: string;
  room_id: string;
  goal: string;
  lead_actor_type: "human" | "employee";
  lead_actor_id: string;
  status: "draft" | "approved" | "materialized" | "cancelled";
  nodes_json: string;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RoomAgentCandidate {
  employee_id: string;
  display_name: string;
  skills: string[];
  est_cost_per_1k_cents: number;
}

interface TaskSnapshotRow {
  id: string;
  title: string;
  objective: string;
  state: string;
  assignee_id: string | null;
  pause_reason: string | null;
}

function makePlanId(): string {
  return `dag_${crypto.randomUUID().replaceAll("-", "")}`;
}

function jsonErr(c: Ctx, status: 400 | 403 | 404 | 409 | 500, code: string, message: string) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function parseSkillsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim().toLowerCase());
  } catch {
    return [];
  }
}

function normalizeCatalogLookupKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function matchBuiltInAgentProfile(
  displayName: string,
  installedSlug: string | null,
): AgentDirectoryProfile | undefined {
  const slugLower = installedSlug?.trim().toLowerCase() ?? "";
  if (slugLower) {
    const byInstalledSlug = BUILT_IN_AGENT_CATALOG.find(
      (p) => p.status === "active" && p.slug.toLowerCase() === slugLower,
    );
    if (byInstalledSlug) return byInstalledSlug;
  }
  const rawLower = displayName.trim().toLowerCase();
  const normKey = normalizeCatalogLookupKey(displayName);
  if (!rawLower) return undefined;
  return BUILT_IN_AGENT_CATALOG.find(
    (p) =>
      p.status === "active" &&
      (p.slug.toLowerCase() === rawLower ||
        p.display_name.toLowerCase() === rawLower ||
        (normKey.length > 0 &&
          (p.slug.toLowerCase() === normKey ||
            normalizeCatalogLookupKey(p.display_name) === normKey))),
  );
}

async function makeDagIdemKey(prefix: string, ...parts: string[]): Promise<string> {
  const raw = `${prefix}:${parts.join(":")}`;
  const sanitized = `${prefix}_${parts.map((p) => p.replace(/[^A-Za-z0-9_-]/g, "_")).join("_")}`;
  if (sanitized.length >= 8 && sanitized.length <= 76) {
    return sanitized;
  }
  const digestBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  const hex = [...new Uint8Array(digestBuf)]
    .slice(0, 20)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 24);
  return `${safePrefix}_${hex}`;
}

async function listEligibleRoomAgents(
  db: D1Database,
  orgId: string,
  roomId: string,
): Promise<RoomAgentCandidate[]> {
  const { results } = await db
    .prepare(
      `SELECT e.id AS employee_id,
              e.display_name,
              (SELECT substr(ra.subject, 1, instr(ra.subject, ':') - 1)
               FROM room_activity ra
               WHERE ra.org_id = m.org_id
                 AND ra.room_id = m.room_id
                 AND ra.action = 'agent_directory.install'
                 AND ra.subject LIKE '%:' || e.id
                 AND instr(ra.subject, ':') > 1
               LIMIT 1) AS installed_slug,
              adp.id AS adp_id,
              adp.status AS adp_status,
              adp.skills_json AS adp_skills_json,
              adp.est_cost_per_1k_cents AS adp_est_cost_per_1k_cents
       FROM room_memberships m
       JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id AND e.status = 'active'
       LEFT JOIN room_roles rr
         ON rr.org_id = m.org_id AND rr.room_id = m.room_id
        AND rr.actor_type = 'employee' AND rr.actor_id = e.id
       LEFT JOIN agent_directory_profiles adp
         ON adp.org_id = e.org_id
        AND (lower(adp.display_name) = lower(e.display_name)
             OR lower(adp.slug) = lower(e.display_name)
             OR adp.id = e.id
             OR lower(adp.slug) = lower(COALESCE(
               (SELECT substr(ra2.subject, 1, instr(ra2.subject, ':') - 1)
                FROM room_activity ra2
                WHERE ra2.org_id = m.org_id
                  AND ra2.room_id = m.room_id
                  AND ra2.action = 'agent_directory.install'
                  AND ra2.subject LIKE '%:' || e.id
                  AND instr(ra2.subject, ':') > 1
                LIMIT 1),
               ''
             )))
       WHERE m.org_id = ? AND m.room_id = ? AND m.status = 'active'
         AND COALESCE(rr.role, 'member') != 'agent_readonly'
       ORDER BY m.joined_at ASC, e.id ASC`,
    )
    .bind(orgId, roomId)
    .all<{
      employee_id: string;
      display_name: string;
      installed_slug: string | null;
      adp_id: string | null;
      adp_status: string | null;
      adp_skills_json: string | null;
      adp_est_cost_per_1k_cents: number | null;
    }>();

  const seen = new Set<string>();
  const candidates: RoomAgentCandidate[] = [];
  for (const row of results ?? []) {
    if (seen.has(row.employee_id)) continue;
    seen.add(row.employee_id);

    let skills: string[];
    let estCostPer1kCents: number;
    if (row.adp_id !== null) {
      if (row.adp_status === "active") {
        skills = parseSkillsJson(row.adp_skills_json ?? "[]");
        const parsedCost = Number(row.adp_est_cost_per_1k_cents);
        estCostPer1kCents = Number.isFinite(parsedCost) ? Math.max(0, parsedCost) : 1;
      } else {
        skills = [];
        estCostPer1kCents = 1;
      }
    } else {
      const builtIn = matchBuiltInAgentProfile(row.display_name, row.installed_slug);
      if (builtIn) {
        skills = builtIn.skills.map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0);
        estCostPer1kCents = Math.max(0, builtIn.est_cost_per_1k_cents);
      } else {
        skills = [];
        estCostPer1kCents = 1;
      }
    }

    candidates.push({
      employee_id: row.employee_id,
      display_name: row.display_name,
      skills,
      est_cost_per_1k_cents: estCostPer1kCents,
    });
  }
  return candidates;
}

function matchBestAgent(
  candidates: RoomAgentCandidate[],
  keywords: string[],
  stepIndex: number,
  excludeEmployeeId?: string | null,
): RoomAgentCandidate | null {
  const pool = excludeEmployeeId
    ? candidates.filter((c) => c.employee_id !== excludeEmployeeId)
    : candidates;
  if (pool.length === 0) return null;

  let best: RoomAgentCandidate | null = null;
  let bestScore = -1;
  for (let i = 0; i < pool.length; i += 1) {
    const candidate = pool[i]!;
    const nameLower = candidate.display_name.toLowerCase();
    let score = 0;
    for (const kw of keywords) {
      const k = kw.toLowerCase();
      if (candidate.skills.some((s) => s.includes(k) || k.includes(s))) {
        score += 3;
      }
      if (nameLower.includes(k)) {
        score += 2;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  if (bestScore > 0 && best) {
    return best;
  }
  return pool[stepIndex % pool.length] ?? pool[0] ?? null;
}

function decomposeGoalToNodes(
  goal: string,
  candidates: RoomAgentCandidate[],
  nowMs: number,
): DagPlanNodeSpec[] {
  const cleanGoal = goal.trim().replace(/\s+/g, " ");
  const shortGoal = cleanGoal.length > 80 ? `${cleanGoal.slice(0, 77)}...` : cleanGoal;

  const rawClauses = cleanGoal
    .split(/\s*(?:;|->|\n|\bthen\b)\s*/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (rawClauses.length >= 2 && rawClauses.length <= 10) {
    return rawClauses.map((clause, idx) => {
      const key = `step_${idx + 1}`;
      const tokens = clause
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3);
      const matched = matchBestAgent(candidates, tokens, idx);
      const deadlineIso = new Date(nowMs + (idx + 1) * 24 * 3600_000).toISOString();
      const workKind: WorkKind = /doc|support|note|summary|report/i.test(clause)
        ? "support"
        : /image|video|audio|media|design/i.test(clause)
          ? "media"
          : "coding";
      return {
        key,
        title: clause.slice(0, 120),
        objective: `Execute step ${idx + 1} for goal "${shortGoal}": ${clause}`.slice(0, 2000),
        depends_on: idx === 0 ? [] : [`step_${idx}`],
        suggested_paths: workKind === "coding" ? ["apps/**", "packages/**"] : ["docs/**"],
        work_kind: workKind,
        assignee_id: matched?.employee_id ?? null,
        deadline_iso: deadlineIso,
        estimated_cost_cents: Math.max(
          DEFAULT_STEP_COST_CENTS,
          (matched?.est_cost_per_1k_cents ?? 1) * 10,
        ),
      };
    });
  }

  const templates: Array<{
    key: string;
    title: string;
    objective: string;
    depends_on: string[];
    suggested_paths: string[];
    work_kind: WorkKind;
    keywords: string[];
    horizonHours: number;
  }> = [
    {
      key: "step_1_plan",
      title: `Analyze and design: ${shortGoal}`.slice(0, 120),
      objective:
        `Break down requirements, interfaces, and acceptance criteria for: ${cleanGoal}`.slice(
          0,
          2000,
        ),
      depends_on: [],
      suggested_paths: ["docs/**"],
      work_kind: "support",
      keywords: ["plan", "research", "design", "spec", "architect", "analysis"],
      horizonHours: 24,
    },
    {
      key: "step_2_implement",
      title: `Implement: ${shortGoal}`.slice(0, 120),
      objective: `Implement the core deliverables for: ${cleanGoal}`.slice(0, 2000),
      depends_on: ["step_1_plan"],
      suggested_paths: ["apps/**", "packages/**"],
      work_kind: "coding",
      keywords: ["code", "coding", "implement", "build", "typescript", "backend", "frontend"],
      horizonHours: 48,
    },
    {
      key: "step_3_verify",
      title: `Verify and review: ${shortGoal}`.slice(0, 120),
      objective:
        `Run tests, verify edge cases, and review completion criteria for: ${cleanGoal}`.slice(
          0,
          2000,
        ),
      depends_on: ["step_2_implement"],
      suggested_paths: ["apps/**", "test/**"],
      work_kind: "coding",
      keywords: ["qa", "test", "verify", "review", "security", "audit"],
      horizonHours: 72,
    },
  ];

  let implementer: string | null = null;
  return templates.map((tpl, idx) => {
    const matched = matchBestAgent(
      candidates,
      tpl.keywords,
      idx,
      tpl.key === "step_3_verify" ? implementer : null,
    );
    if (tpl.key === "step_2_implement") implementer = matched?.employee_id ?? null;
    return {
      key: tpl.key,
      title: tpl.title,
      objective: tpl.objective,
      depends_on: tpl.depends_on,
      suggested_paths: tpl.suggested_paths,
      work_kind: tpl.work_kind,
      assignee_id: matched?.employee_id ?? null,
      deadline_iso: new Date(nowMs + tpl.horizonHours * 3600_000).toISOString(),
      estimated_cost_cents: Math.max(
        DEFAULT_STEP_COST_CENTS,
        (matched?.est_cost_per_1k_cents ?? 1) * 10,
      ),
    };
  });
}

function normalizeAndValidateNodes(
  rawNodes: unknown,
  candidates: RoomAgentCandidate[],
  requireExplicitOrMatched = true,
): { ok: true; nodes: DagPlanNodeSpec[] } | { ok: false; code: string; message: string } {
  if (!Array.isArray(rawNodes) || rawNodes.length === 0 || rawNodes.length > 50) {
    return {
      ok: false,
      code: "DAG_INVALID",
      message: "nodes must be a non-empty array with at most 50 entries.",
    };
  }

  const eligibleIds = new Set(candidates.map((c) => c.employee_id));
  const parsed: DagPlanNodeSpec[] = [];

  for (let idx = 0; idx < rawNodes.length; idx += 1) {
    const item = rawNodes[idx];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, code: "DAG_INVALID", message: "Each DAG node must be an object." };
    }
    const rec = item as Record<string, unknown>;
    const key = typeof rec.key === "string" ? rec.key.trim() : "";
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const objective = typeof rec.objective === "string" ? rec.objective.trim() : "";
    const dependsOn = Array.isArray(rec.depends_on)
      ? rec.depends_on.filter((d): d is string => typeof d === "string")
      : [];
    if (Array.isArray(rec.depends_on) && dependsOn.length !== rec.depends_on.length) {
      return { ok: false, code: "DAG_INVALID", message: "depends_on entries must be strings." };
    }
    const suggestedPaths =
      rec.suggested_paths === undefined
        ? []
        : Array.isArray(rec.suggested_paths)
          ? rec.suggested_paths.filter((p): p is string => typeof p === "string")
          : null;
    if (
      suggestedPaths === null ||
      (Array.isArray(rec.suggested_paths) && suggestedPaths.length !== rec.suggested_paths.length)
    ) {
      return {
        ok: false,
        code: "DAG_INVALID",
        message: "suggested_paths must be an array of strings.",
      };
    }

    let workKind: WorkKind | undefined;
    if (rec.work_kind !== undefined && rec.work_kind !== null) {
      if (typeof rec.work_kind !== "string" || !workKinds.includes(rec.work_kind as WorkKind)) {
        return { ok: false, code: "DAG_INVALID", message: "work_kind is not valid." };
      }
      workKind = rec.work_kind as WorkKind;
    }

    let assigneeId: string | null = null;
    if (rec.assignee_id !== undefined && rec.assignee_id !== null) {
      if (typeof rec.assignee_id !== "string" || !isId(rec.assignee_id, "emp")) {
        return { ok: false, code: "INVALID_ASSIGNEE", message: "assignee_id must be an emp_ ID." };
      }
      if (!eligibleIds.has(rec.assignee_id)) {
        return {
          ok: false,
          code: "INVALID_ASSIGNEE",
          message: `Assignee ${rec.assignee_id} is not an active eligible agent in this room.`,
        };
      }
      assigneeId = rec.assignee_id;
    } else if (rec.assignee_id === undefined && requireExplicitOrMatched) {
      const keywords = `${title} ${objective}`
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3);
      assigneeId = matchBestAgent(candidates, keywords, idx)?.employee_id ?? null;
    }

    let deadlineIso: string | null = null;
    if (rec.deadline_iso !== undefined && rec.deadline_iso !== null) {
      if (typeof rec.deadline_iso !== "string" || !Number.isFinite(Date.parse(rec.deadline_iso))) {
        return {
          ok: false,
          code: "DAG_INVALID",
          message: "deadline_iso must be a valid ISO timestamp.",
        };
      }
      deadlineIso = new Date(Date.parse(rec.deadline_iso)).toISOString();
    }

    let estimatedCostCents = DEFAULT_STEP_COST_CENTS;
    if (rec.estimated_cost_cents !== undefined && rec.estimated_cost_cents !== null) {
      if (
        typeof rec.estimated_cost_cents !== "number" ||
        !Number.isSafeInteger(rec.estimated_cost_cents) ||
        rec.estimated_cost_cents < 0
      ) {
        return {
          ok: false,
          code: "DAG_INVALID",
          message: "estimated_cost_cents must be a non-negative integer.",
        };
      }
      estimatedCostCents = rec.estimated_cost_cents;
    }

    parsed.push({
      key,
      title,
      objective,
      depends_on: dependsOn,
      suggested_paths: suggestedPaths,
      ...(workKind ? { work_kind: workKind } : {}),
      assignee_id: assigneeId,
      deadline_iso: deadlineIso,
      estimated_cost_cents: estimatedCostCents,
    });
  }

  const validation = validateTaskPlan(parsed);
  if (!validation.ok) {
    return {
      ok: false,
      code: validation.reason,
      message:
        validation.reason === "DAG_CYCLE"
          ? `Cycle detected involving nodes: ${validation.keys.join(", ")}`
          : `Invalid DAG plan${validation.keys.length ? ` at nodes: ${validation.keys.join(", ")}` : "."}`,
    };
  }

  const byKey = new Map(parsed.map((n) => [n.key, n]));
  return {
    ok: true,
    nodes: validation.sorted.map((s) => byKey.get(s.key)!),
  };
}

function serializePlan(row: DagPlanRow) {
  let nodes: DagPlanNodeSpec[] = [];
  try {
    const parsed: unknown = JSON.parse(row.nodes_json);
    if (Array.isArray(parsed)) {
      nodes = parsed as DagPlanNodeSpec[];
    }
  } catch {
    nodes = [];
  }
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    goal: row.goal,
    lead_actor_type: row.lead_actor_type,
    lead_actor_id: row.lead_actor_id,
    status: row.status,
    nodes,
    approved_by: row.approved_by,
    approved_at: row.approved_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function pickTaskPlanCreatorEmployee(
  env: Env,
  orgId: string,
  roomId: string,
  preferredEmployeeId: string | null,
  candidates: RoomAgentCandidate[],
): Promise<string | null> {
  const ordered = [
    ...(preferredEmployeeId ? [preferredEmployeeId] : []),
    ...candidates.map((c) => c.employee_id).filter((id) => id !== preferredEmployeeId),
  ];
  for (const empId of ordered) {
    const auth = await env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
      orgId,
      actorType: "employee",
      actorId: empId,
      action: "task.create",
      resourceType: "room",
      resourceId: roomId,
    });
    if (auth.decision === "ALLOW") {
      return empId;
    }
  }
  return null;
}

/** Registers Wave W2 DAG planner routes under /orgs/:orgId/rooms/:roomId/dag-plans. */
export function registerW2DagPlannerRoutes(app: ApiApp): void {
  registerV10SwarmOrchestratorRoutes(app);
  const flag = requireUltraFlag("W2_DAG_PLANNER_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/dag-plans", flag);
  app.use("/orgs/:orgId/rooms/:roomId/dag-plans/*", flag);

  app.post("/orgs/:orgId/rooms/:roomId/dag-plans", async (c) => {
    const actor = await w2RoomAccess(c, "task.create");
    if (actor instanceof Response) return actor;

    const body = await readJsonObj(c);
    const goal = typeof body?.goal === "string" ? body.goal.trim() : "";
    if (!goal || goal.length > 2000) {
      return jsonErr(c, 400, "INVALID_INPUT", "goal must be between 1 and 2000 characters.");
    }

    const candidates = await listEligibleRoomAgents(c.env.DB, actor.orgId, actor.roomId);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    let nodes: DagPlanNodeSpec[];
    if (body?.nodes === undefined) {
      nodes = decomposeGoalToNodes(goal, candidates, nowMs);
      const validation = validateTaskPlan(nodes);
      if (!validation.ok) {
        return jsonErr(c, 400, validation.reason, "Failed to decompose goal into a valid DAG.");
      }
    } else {
      const checked = normalizeAndValidateNodes(body.nodes, candidates, true);
      if (!checked.ok) {
        return jsonErr(c, 400, checked.code, checked.message);
      }
      nodes = checked.nodes;
    }

    const planId = makePlanId();
    await c.env.DB.prepare(
      `INSERT INTO room_dag_plans (
         id, org_id, room_id, goal, lead_actor_type, lead_actor_id, status,
         nodes_json, approved_by, approved_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, NULL, NULL, ?, ?)`,
    )
      .bind(
        planId,
        actor.orgId,
        actor.roomId,
        goal,
        actor.actorType,
        actor.actorId,
        JSON.stringify(nodes),
        nowIso,
        nowIso,
      )
      .run();

    await recordRoomActivity(c.env.DB, actor, "dag_plan.created", planId);

    const row = await c.env.DB.prepare(
      `SELECT * FROM room_dag_plans WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(planId, actor.orgId, actor.roomId)
      .first<DagPlanRow>();

    return c.json({ plan: row ? serializePlan(row) : null }, 201);
  });

  app.get("/orgs/:orgId/rooms/:roomId/dag-plans", async (c) => {
    const actor = await w2RoomAccess(c, "task.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM room_dag_plans
       WHERE org_id = ? AND room_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<DagPlanRow>();

    return c.json({ plans: (results ?? []).map(serializePlan) });
  });

  app.put("/orgs/:orgId/rooms/:roomId/dag-plans/:planId", async (c) => {
    const actor = await w2RoomAccess(c, "task.create");
    if (actor instanceof Response) return actor;

    const planId = c.req.param("planId");
    if (!PLAN_ID_RE.test(planId)) {
      return jsonErr(c, 404, "NOT_FOUND", "DAG plan was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM room_dag_plans WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(planId, actor.orgId, actor.roomId)
      .first<DagPlanRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "DAG plan was not found.");
    }
    if (existing.status !== "draft") {
      return jsonErr(c, 409, "PLAN_NOT_DRAFT", "Only draft DAG plans can be edited.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
    }

    const nextGoal =
      body.goal === undefined
        ? existing.goal
        : typeof body.goal === "string"
          ? body.goal.trim()
          : "";
    if (!nextGoal || nextGoal.length > 2000) {
      return jsonErr(c, 400, "INVALID_INPUT", "goal must be between 1 and 2000 characters.");
    }

    const candidates = await listEligibleRoomAgents(c.env.DB, actor.orgId, actor.roomId);
    let nextNodes: DagPlanNodeSpec[];
    if (body.nodes === undefined) {
      nextNodes = serializePlan(existing).nodes;
    } else {
      const checked = normalizeAndValidateNodes(body.nodes, candidates, false);
      if (!checked.ok) {
        return jsonErr(c, 400, checked.code, checked.message);
      }
      nextNodes = checked.nodes;
    }

    const nowIso = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE room_dag_plans
       SET goal = ?, nodes_json = ?, updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'draft'
       RETURNING *`,
    )
      .bind(nextGoal, JSON.stringify(nextNodes), nowIso, planId, actor.orgId, actor.roomId)
      .first<DagPlanRow>();

    if (!updated) {
      return jsonErr(c, 409, "PLAN_NOT_DRAFT", "Only draft DAG plans can be edited.");
    }

    await recordRoomActivity(c.env.DB, actor, "dag_plan.updated", planId);
    return c.json({ plan: serializePlan(updated) });
  });

  app.post("/orgs/:orgId/rooms/:roomId/dag-plans/:planId/approve", async (c) => {
    let actor = await w2RoomAccess(c, "workflow.approve");
    if (actor instanceof Response && actor.status === 403) {
      actor = await w2RoomAccess(c, "task.create");
    }
    if (actor instanceof Response) return actor;

    if (actor.actorType !== "human" || (actor.role !== "owner" && actor.role !== "approver")) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Human owner or approver is required to approve a DAG plan.",
      );
    }

    const planId = c.req.param("planId");
    if (!PLAN_ID_RE.test(planId)) {
      return jsonErr(c, 404, "NOT_FOUND", "DAG plan was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM room_dag_plans WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(planId, actor.orgId, actor.roomId)
      .first<DagPlanRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "DAG plan was not found.");
    }
    if (existing.status !== "draft") {
      return jsonErr(
        c,
        409,
        "INVALID_PLAN_STATE",
        `Cannot approve plan in status '${existing.status}'.`,
      );
    }

    const nowIso = new Date().toISOString();
    const approved = await c.env.DB.prepare(
      `UPDATE room_dag_plans
       SET status = 'approved',
           approved_by = ?,
           approved_at = ?,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'draft'
       RETURNING *`,
    )
      .bind(actor.actorId, nowIso, nowIso, planId, actor.orgId, actor.roomId)
      .first<DagPlanRow>();

    if (!approved) {
      return jsonErr(c, 409, "INVALID_PLAN_STATE", "Only draft DAG plans can be approved.");
    }

    await recordRoomActivity(c.env.DB, actor, "dag_plan.approved", planId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: "dag_plan.approved",
      targetType: "dag_plan",
      targetId: planId,
      metadata: { room_id: actor.roomId },
    });

    return c.json({ plan: serializePlan(approved) });
  });

  app.post("/orgs/:orgId/rooms/:roomId/dag-plans/:planId/cancel", async (c) => {
    let actor = await w2RoomAccess(c, "task.cancel");
    if (actor instanceof Response && actor.status === 403) {
      actor = await w2RoomAccess(c, "task.create");
    }
    if (actor instanceof Response) return actor;

    const planId = c.req.param("planId");
    if (!PLAN_ID_RE.test(planId)) {
      return jsonErr(c, 404, "NOT_FOUND", "DAG plan was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM room_dag_plans WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(planId, actor.orgId, actor.roomId)
      .first<DagPlanRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "DAG plan was not found.");
    }

    const isHumanApproverOrOwner =
      actor.actorType === "human" && (actor.role === "owner" || actor.role === "approver");
    const isPlanLead =
      actor.actorType === existing.lead_actor_type && actor.actorId === existing.lead_actor_id;
    if (!isHumanApproverOrOwner && !isPlanLead) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only a room owner, approver, or the plan creator may cancel this DAG plan.",
      );
    }

    if (existing.status !== "draft" && existing.status !== "approved") {
      return jsonErr(
        c,
        409,
        "INVALID_PLAN_STATE",
        `Cannot cancel plan in status '${existing.status}'.`,
      );
    }

    const nowIso = new Date().toISOString();
    const cancelled = await c.env.DB.prepare(
      `UPDATE room_dag_plans
       SET status = 'cancelled',
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND status IN ('draft', 'approved')
       RETURNING *`,
    )
      .bind(nowIso, planId, actor.orgId, actor.roomId)
      .first<DagPlanRow>();

    if (!cancelled) {
      return jsonErr(c, 409, "INVALID_PLAN_STATE", "DAG plan can no longer be cancelled.");
    }

    await recordRoomActivity(c.env.DB, actor, "dag_plan.cancelled", planId);
    if (actor.actorType === "human") {
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.actorId,
        category: "task.approval",
        action: "dag_plan.cancelled",
        targetType: "dag_plan",
        targetId: planId,
        metadata: { room_id: actor.roomId },
      });
    }

    return c.json({ plan: serializePlan(cancelled) });
  });

  app.post("/orgs/:orgId/rooms/:roomId/dag-plans/:planId/materialize", async (c) => {
    const actor = await w2RoomAccess(c, "task.create");
    if (actor instanceof Response) return actor;

    const planId = c.req.param("planId");
    if (!PLAN_ID_RE.test(planId)) {
      return jsonErr(c, 404, "NOT_FOUND", "DAG plan was not found.");
    }

    const plan = await c.env.DB.prepare(
      `SELECT * FROM room_dag_plans WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(planId, actor.orgId, actor.roomId)
      .first<DagPlanRow>();
    if (!plan) {
      return jsonErr(c, 404, "NOT_FOUND", "DAG plan was not found.");
    }
    if (plan.status === "materialized" || plan.status === "cancelled") {
      return jsonErr(
        c,
        409,
        "INVALID_PLAN_STATE",
        `Cannot materialize plan in status '${plan.status}'.`,
      );
    }
    if (
      plan.status === "draft" &&
      (actor.actorType !== "human" || (actor.role !== "owner" && actor.role !== "approver"))
    ) {
      return jsonErr(
        c,
        403,
        "APPROVAL_REQUIRED",
        "Human owner or approver is required to materialize a draft DAG plan.",
      );
    }

    const candidates = await listEligibleRoomAgents(c.env.DB, actor.orgId, actor.roomId);
    const parsedNodes = serializePlan(plan).nodes;
    const checked = normalizeAndValidateNodes(parsedNodes, candidates, false);
    if (!checked.ok) {
      return jsonErr(c, 400, checked.code, checked.message);
    }
    const sortedNodes = checked.nodes;

    const taskStub = c.env.TASK.getByName(`tasks:${actor.orgId}`);
    const creatorEmployeeId = await pickTaskPlanCreatorEmployee(
      c.env,
      actor.orgId,
      actor.roomId,
      plan.lead_actor_type === "employee" ? plan.lead_actor_id : null,
      candidates,
    );

    const humanFallbackId =
      actor.actorType === "human"
        ? actor.actorId
        : plan.approved_by && isId(plan.approved_by, "usr")
          ? plan.approved_by
          : null;

    if (!creatorEmployeeId && !humanFallbackId) {
      return jsonErr(c, 403, "NO_PERMISSION", "No eligible employee or human approver available.");
    }
    if (!creatorEmployeeId && humanFallbackId) {
      for (const node of sortedNodes) {
        if (node.depends_on.length > 8) {
          return jsonErr(
            c,
            400,
            "DAG_INVALID",
            "Nodes without an active room agent support at most 8 direct dependencies.",
          );
        }
      }
    }

    // Atomically claim the plan before calling TaskDO (using only allowed CHECK status values).
    const claimIso = new Date().toISOString();
    const approvedBy = plan.approved_by ?? (actor.actorType === "human" ? actor.actorId : null);
    const approvedAt = plan.approved_at ?? (approvedBy ? claimIso : null);
    const claimed = await c.env.DB.prepare(
      `UPDATE room_dag_plans
       SET status = 'materialized',
           approved_by = ?,
           approved_at = ?,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND status = ? AND updated_at = ?`,
    )
      .bind(
        approvedBy,
        approvedAt,
        claimIso,
        planId,
        actor.orgId,
        actor.roomId,
        plan.status,
        plan.updated_at,
      )
      .run();

    if (!claimed.meta.changes) {
      return jsonErr(
        c,
        409,
        "INVALID_PLAN_STATE",
        "DAG plan state changed concurrently and could not be materialized.",
      );
    }

    const releaseClaimIfUnmaterialized = async () => {
      await c.env.DB.prepare(
        `UPDATE room_dag_plans
         SET status = ?, approved_by = ?, approved_at = ?, updated_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'materialized' AND updated_at = ?`,
      )
        .bind(
          plan.status,
          plan.approved_by,
          plan.approved_at,
          new Date().toISOString(),
          planId,
          actor.orgId,
          actor.roomId,
          claimIso,
        )
        .run();
    };

    const keyToTaskId = new Map<string, string>();
    const createdSummary: Array<{
      id: string;
      key: string;
      state: string;
      assignee_id: string | null;
    }> = [];

    try {
      if (creatorEmployeeId) {
        const planResult = await taskStub.plan({
          orgId: actor.orgId,
          employeeId: creatorEmployeeId,
          roomId: actor.roomId,
          idempotencyKey: await makeDagIdemKey("w2_dag_mat", plan.id),
          tasks: sortedNodes.map((n) => ({
            key: n.key,
            title: n.title,
            objective: n.objective,
            depends_on: n.depends_on,
            suggested_paths: n.suggested_paths,
            ...(n.work_kind ? { work_kind: n.work_kind } : {}),
          })),
        });
        if (planResult.reason !== "ALLOWED" || !planResult.tasks) {
          await releaseClaimIfUnmaterialized();
          const status =
            planResult.reason === "DAG_CYCLE" || planResult.reason === "DAG_INVALID" ? 400 : 403;
          return jsonErr(
            c,
            status,
            planResult.reason,
            "Task engine rejected DAG plan materialization.",
          );
        }
        for (const t of planResult.tasks) {
          keyToTaskId.set(t.key, t.id);
        }
      } else if (humanFallbackId) {
        // Fallback when a room has no active employee with task.create: create tasks sequentially via TaskDO.
        for (const node of sortedNodes) {
          const depIds = node.depends_on
            .map((depKey) => keyToTaskId.get(depKey))
            .filter((id): id is string => Boolean(id));
          const created = await taskStub.execute({
            orgId: actor.orgId,
            actorType: "human",
            actorId: humanFallbackId,
            idempotencyKey: await makeDagIdemKey("w2_dag_cr", plan.id, node.key),
            command: "create",
            taskId: null,
            assigneeId: null,
            title: node.title,
            objective: node.objective,
            roomId: actor.roomId,
            dependsOn: depIds,
            expectedRoomId: actor.roomId,
          });
          if (created.decision !== "ALLOW" || !created.taskId) {
            if (keyToTaskId.size === 0) {
              await releaseClaimIfUnmaterialized();
            }
            return jsonErr(c, 403, created.reason, "Task creation failed during materialization.");
          }
          keyToTaskId.set(node.key, created.taskId);
        }
      }
    } catch (err) {
      if (keyToTaskId.size === 0) {
        await releaseClaimIfUnmaterialized();
      }
      throw err;
    }

    const nowIso = new Date().toISOString();
    const assignActorType: "human" | "employee" =
      actor.actorType === "human"
        ? "human"
        : plan.approved_by && isId(plan.approved_by, "usr")
          ? "human"
          : actor.actorType;
    const assignActorId =
      assignActorType === "human"
        ? actor.actorType === "human"
          ? actor.actorId
          : (plan.approved_by ?? actor.actorId)
        : actor.actorId;

    const boardStatements: D1PreparedStatement[] = [];
    const updatedNodes: DagPlanNodeSpec[] = [];

    for (let idx = 0; idx < sortedNodes.length; idx += 1) {
      const node = sortedNodes[idx]!;
      const taskId = keyToTaskId.get(node.key)!;
      let finalState = node.depends_on.length > 0 ? "BLOCKED" : "QUEUED";
      let finalAssignee: string | null = null;
      let persistedNodeAssignee: string | null = node.assignee_id;

      // TaskDO keeps dependent nodes BLOCKED until their last parent completes.
      if (node.assignee_id && (creatorEmployeeId || node.depends_on.length === 0)) {
        const assigned = await taskStub.execute({
          orgId: actor.orgId,
          actorType: assignActorType,
          actorId: assignActorId,
          idempotencyKey: await makeDagIdemKey("w2_dag_asg", plan.id, node.key),
          command: "assign",
          taskId,
          assigneeId: node.assignee_id,
          title: null,
          objective: null,
          roomId: actor.roomId,
          dependsOn: [],
          expectedRoomId: actor.roomId,
        });
        if (assigned.decision === "ALLOW") {
          finalState = assigned.state ?? "QUEUED";
          finalAssignee = node.assignee_id;
        } else {
          persistedNodeAssignee = null;
        }
      }

      boardStatements.push(
        c.env.DB.prepare(
          `INSERT INTO room_board (org_id, room_id, task_id, rank, due_at, human_id)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(org_id, room_id, task_id) DO UPDATE SET
             rank = excluded.rank,
             due_at = COALESCE(excluded.due_at, room_board.due_at)`,
        ).bind(
          actor.orgId,
          actor.roomId,
          taskId,
          idx,
          node.deadline_iso ?? null,
          actor.actorType === "human" ? actor.actorId : null,
        ),
      );

      updatedNodes.push({ ...node, assignee_id: persistedNodeAssignee, task_id: taskId });
      createdSummary.push({
        id: taskId,
        key: node.key,
        state: finalState,
        assignee_id: finalAssignee,
      });
    }

    if (boardStatements.length > 0) {
      await c.env.DB.batch(boardStatements);
    }

    const materializedRow = await c.env.DB.prepare(
      `UPDATE room_dag_plans
       SET nodes_json = ?,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'materialized'
       RETURNING *`,
    )
      .bind(JSON.stringify(updatedNodes), nowIso, planId, actor.orgId, actor.roomId)
      .first<DagPlanRow>();

    if (!materializedRow) {
      return jsonErr(
        c,
        409,
        "INVALID_STATE",
        "DAG plan state changed concurrently and could not be materialized.",
      );
    }

    await recordRoomActivity(c.env.DB, actor, "dag_plan.materialized", planId);
    if (actor.actorType === "human") {
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.actorId,
        category: "task.approval",
        action: "dag_plan.materialized",
        targetType: "dag_plan",
        targetId: planId,
        metadata: { room_id: actor.roomId, task_count: createdSummary.length },
      });
    }

    return c.json({
      plan: materializedRow ? serializePlan(materializedRow) : null,
      tasks: createdSummary,
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/dag-plans/:planId/advance", async (c) => {
    const actor = await w2RoomAccess(c, "task.assign");
    if (actor instanceof Response) return actor;

    const planId = c.req.param("planId");
    if (!PLAN_ID_RE.test(planId)) {
      return jsonErr(c, 404, "NOT_FOUND", "DAG plan was not found.");
    }

    const plan = await c.env.DB.prepare(
      `SELECT * FROM room_dag_plans WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(planId, actor.orgId, actor.roomId)
      .first<DagPlanRow>();
    if (!plan) {
      return jsonErr(c, 404, "NOT_FOUND", "DAG plan was not found.");
    }
    if (plan.status !== "materialized") {
      return jsonErr(
        c,
        409,
        "PLAN_NOT_MATERIALIZED",
        "Only materialized DAG plans can be advanced.",
      );
    }

    const body = await readJsonObj(c);
    const failedTaskId =
      typeof body?.failed_task_id === "string" ? body.failed_task_id.trim() : null;
    const fallbackAssigneeId =
      typeof body?.fallback_assignee_id === "string" ? body.fallback_assignee_id.trim() : null;

    if (failedTaskId !== null && !isId(failedTaskId, "task")) {
      return jsonErr(c, 400, "INVALID_INPUT", "failed_task_id is not a valid task ID.");
    }
    if (fallbackAssigneeId !== null && !isId(fallbackAssigneeId, "emp")) {
      return jsonErr(c, 400, "INVALID_INPUT", "fallback_assignee_id is not a valid employee ID.");
    }

    const nodes = serializePlan(plan).nodes;
    const candidates = await listEligibleRoomAgents(c.env.DB, actor.orgId, actor.roomId);
    const eligibleSet = new Set(candidates.map((c) => c.employee_id));
    const taskStub = c.env.TASK.getByName(`tasks:${actor.orgId}`);

    let reassigned: {
      failed_task_id: string;
      task_id: string;
      assignee_id: string;
      state: string | null;
      replaced: boolean;
    } | null = null;

    if (failedTaskId) {
      const targetNode = nodes.find((n) => n.task_id === failedTaskId);
      if (!targetNode) {
        return jsonErr(c, 404, "NOT_FOUND", "failed_task_id does not belong to this DAG plan.");
      }
      const taskRow = await c.env.DB.prepare(
        `SELECT id, title, objective, state, assignee_id, pause_reason
         FROM tasks WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(actor.orgId, actor.roomId, failedTaskId)
        .first<TaskSnapshotRow>();

      if (!taskRow) {
        return jsonErr(c, 404, "NOT_FOUND", "failed_task_id was not found in this room.");
      }

      if (taskRow.state === "COMPLETED") {
        return jsonErr(
          c,
          409,
          "INVALID_STATE",
          "Completed tasks cannot be reassigned via fallback.",
        );
      }

      const chosen = fallbackAssigneeId
        ? (candidates.find((cand) => cand.employee_id === fallbackAssigneeId) ?? null)
        : matchBestAgent(candidates, [], 0, taskRow.assignee_id);

      if (!chosen || !eligibleSet.has(chosen.employee_id)) {
        return jsonErr(
          c,
          400,
          "INVALID_FALLBACK_ASSIGNEE",
          "fallback_assignee_id must be an active eligible agent in the room.",
        );
      }
      if (chosen.employee_id === taskRow.assignee_id) {
        return jsonErr(
          c,
          400,
          "INVALID_FALLBACK_ASSIGNEE",
          "fallback_assignee_id must differ from the current assignee.",
        );
      }

      if (taskRow.state === "PAUSED") {
        const resumed = await taskStub.execute({
          orgId: actor.orgId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          idempotencyKey: await makeDagIdemKey(
            "w2_dag_res",
            plan.id,
            failedTaskId,
            String(Date.now()),
          ),
          command: "resume",
          taskId: failedTaskId,
          assigneeId: null,
          title: null,
          objective: null,
          roomId: actor.roomId,
          dependsOn: [],
          expectedRoomId: actor.roomId,
        });
        if (resumed.decision !== "ALLOW") {
          return jsonErr(c, 403, resumed.reason, "Failed to resume paused task before reassign.");
        }
      }

      if (taskRow.state === "FAILED" || taskRow.state === "CANCELLED") {
        const depIds = [
          ...new Set(
            (targetNode?.depends_on ?? [])
              .map((dk) => nodes.find((n) => n.key === dk)?.task_id)
              .filter((id): id is string => Boolean(id)),
          ),
        ];
        const retryCreatorEmpId = await pickTaskPlanCreatorEmployee(
          c.env,
          actor.orgId,
          actor.roomId,
          chosen.employee_id,
          candidates,
        );
        const retryCreatorType: "human" | "employee" = retryCreatorEmpId
          ? "employee"
          : actor.actorType;
        const retryCreatorId = retryCreatorEmpId ?? actor.actorId;
        const recreated = await taskStub.execute({
          orgId: actor.orgId,
          actorType: retryCreatorType,
          actorId: retryCreatorId,
          idempotencyKey: await makeDagIdemKey(
            "w2_dag_retry",
            plan.id,
            failedTaskId,
            String(Date.now()),
          ),
          command: "create",
          taskId: null,
          assigneeId: null,
          title: taskRow.title,
          objective: taskRow.objective,
          roomId: actor.roomId,
          dependsOn: depIds.slice(0, 8),
          expectedRoomId: actor.roomId,
        });
        if (recreated.decision !== "ALLOW" || !recreated.taskId) {
          return jsonErr(c, 403, recreated.reason, "Failed to create fallback retry task.");
        }

        const rewired = await taskStub.replaceDependency({
          orgId: actor.orgId,
          roomId: actor.roomId,
          oldParentTaskId: failedTaskId,
          newParentTaskId: recreated.taskId,
          additionalParentDeps: depIds.slice(8),
        });
        if (rewired.decision !== "ALLOW") {
          return jsonErr(
            c,
            rewired.reason === "DEPENDENCY_CYCLE" ? 400 : 403,
            rewired.reason,
            "Failed to rewire downstream task dependencies for retry task.",
          );
        }

        const assigned = await taskStub.execute({
          orgId: actor.orgId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          idempotencyKey: await makeDagIdemKey("w2_dag_rasg", plan.id, recreated.taskId),
          command: "assign",
          taskId: recreated.taskId,
          assigneeId: chosen.employee_id,
          title: null,
          objective: null,
          roomId: actor.roomId,
          dependsOn: [],
          expectedRoomId: actor.roomId,
        });
        if (assigned.decision !== "ALLOW") {
          return jsonErr(c, 403, assigned.reason, "Failed to assign fallback retry task.");
        }

        if (targetNode) {
          const prev = targetNode.previous_task_ids ?? [];
          targetNode.previous_task_ids = [...prev, failedTaskId];
          targetNode.task_id = recreated.taskId;
          targetNode.assignee_id = chosen.employee_id;
          await c.env.DB.batch([
            c.env.DB.prepare(
              `DELETE FROM room_board WHERE org_id = ? AND room_id = ? AND task_id = ?`,
            ).bind(actor.orgId, actor.roomId, failedTaskId),
            c.env.DB.prepare(
              `INSERT INTO room_board (org_id, room_id, task_id, rank, due_at, human_id)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(org_id, room_id, task_id) DO UPDATE SET
                 rank = excluded.rank,
                 due_at = COALESCE(excluded.due_at, room_board.due_at)`,
            ).bind(
              actor.orgId,
              actor.roomId,
              recreated.taskId,
              nodes.indexOf(targetNode),
              targetNode.deadline_iso ?? null,
              actor.actorType === "human" ? actor.actorId : null,
            ),
          ]);
        }
        reassigned = {
          failed_task_id: failedTaskId,
          task_id: recreated.taskId,
          assignee_id: chosen.employee_id,
          state: assigned.state,
          replaced: true,
        };
      } else {
        const assigned = await taskStub.execute({
          orgId: actor.orgId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          idempotencyKey: await makeDagIdemKey(
            "w2_dag_reasg",
            plan.id,
            failedTaskId,
            chosen.employee_id,
            String(Date.now()),
          ),
          command: "assign",
          taskId: failedTaskId,
          assigneeId: chosen.employee_id,
          title: null,
          objective: null,
          roomId: actor.roomId,
          dependsOn: [],
          expectedRoomId: actor.roomId,
        });
        if (assigned.decision !== "ALLOW") {
          return jsonErr(c, 403, assigned.reason, "Failed to reassign task.");
        }
        if (targetNode) {
          targetNode.assignee_id = chosen.employee_id;
        }
        reassigned = {
          failed_task_id: failedTaskId,
          task_id: failedTaskId,
          assignee_id: chosen.employee_id,
          state: assigned.state,
          replaced: false,
        };
      }

      await recordRoomActivity(
        c.env.DB,
        actor,
        "dag_plan.reassigned",
        `${reassigned.task_id}:${chosen.employee_id}`,
      );
    }

    const taskIds = nodes
      .map((n) => n.task_id)
      .filter((id): id is string => typeof id === "string" && isId(id, "task"));

    const taskStateMap = new Map<string, TaskSnapshotRow>();
    if (taskIds.length > 0) {
      const placeholders = taskIds.map(() => "?").join(", ");
      const { results } = await c.env.DB.prepare(
        `SELECT id, title, objective, state, assignee_id, pause_reason
         FROM tasks WHERE org_id = ? AND room_id = ? AND id IN (${placeholders})`,
      )
        .bind(actor.orgId, actor.roomId, ...taskIds)
        .all<TaskSnapshotRow>();
      for (const row of results ?? []) {
        taskStateMap.set(row.id, row);
      }
    }

    const nodeByKey = new Map(nodes.map((n) => [n.key, n]));
    const unlocked: Array<{
      task_id: string;
      key: string;
      assignee_id: string | null;
      state: string | null;
    }> = [];

    let unblockUserId: string | null =
      actor.actorType === "human"
        ? actor.actorId
        : plan.approved_by && isId(plan.approved_by, "usr")
          ? plan.approved_by
          : null;
    if (!unblockUserId) {
      const orgOwnerRow = await c.env.DB.prepare(
        `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active'`,
      )
        .bind(actor.orgId)
        .first<{ created_by_user_id: string }>();
      if (orgOwnerRow?.created_by_user_id && isId(orgOwnerRow.created_by_user_id, "usr")) {
        unblockUserId = orgOwnerRow.created_by_user_id;
      }
    }

    for (const node of nodes) {
      if (!node.task_id) continue;
      const snap = taskStateMap.get(node.task_id);
      if (!snap) continue;

      const allDepsCompleted = node.depends_on.every((depKey) => {
        const depNode = nodeByKey.get(depKey);
        if (!depNode?.task_id) return false;
        return taskStateMap.get(depNode.task_id)?.state === "COMPLETED";
      });
      if (!allDepsCompleted) continue;

      let currentState = snap.state;
      if (currentState === "BLOCKED" && unblockUserId) {
        const unblocked = await taskStub.manageDag({
          orgId: actor.orgId,
          userId: unblockUserId,
          taskId: node.task_id,
          action: "unblock",
          idempotencyKey: await makeDagIdemKey("w2_dag_unblk", plan.id, node.task_id),
        });
        if (unblocked.reason === "ALLOWED") {
          currentState = "QUEUED";
        }
      }

      if (
        (currentState === "QUEUED" || currentState === "CREATED") &&
        !snap.assignee_id &&
        node.assignee_id &&
        eligibleSet.has(node.assignee_id)
      ) {
        const assigned = await taskStub.execute({
          orgId: actor.orgId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          idempotencyKey: await makeDagIdemKey(
            "w2_dag_adv",
            plan.id,
            node.task_id,
            node.assignee_id,
          ),
          command: "assign",
          taskId: node.task_id,
          assigneeId: node.assignee_id,
          title: null,
          objective: null,
          roomId: actor.roomId,
          dependsOn: [],
          expectedRoomId: actor.roomId,
        });
        if (assigned.decision === "ALLOW") {
          unlocked.push({
            task_id: node.task_id,
            key: node.key,
            assignee_id: node.assignee_id,
            state: assigned.state,
          });
        }
      } else if (currentState === "QUEUED" && snap.assignee_id) {
        unlocked.push({
          task_id: node.task_id,
          key: node.key,
          assignee_id: snap.assignee_id,
          state: currentState,
        });
      }
    }

    if (reassigned) {
      await c.env.DB.prepare(
        `UPDATE room_dag_plans SET nodes_json = ?, updated_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ?`,
      )
        .bind(JSON.stringify(nodes), new Date().toISOString(), planId, actor.orgId, actor.roomId)
        .run();
    }

    await recordRoomActivity(c.env.DB, actor, "dag_plan.advanced", planId);

    return c.json({
      plan_id: planId,
      unlocked,
      reassigned,
    });
  });
}
