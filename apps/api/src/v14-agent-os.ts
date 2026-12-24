/**
 * V14-017 — Per-Agent Operating System Profile CRUD, Room Autopilot Config & Skill Auto-Claim Router.
 *
 * Provides:
 * - `GET/PUT /orgs/:orgId/agents/:employeeId/os-profile` (Charter, Domain, Skills, Autonomy Mode,
 *   Ambient Threshold, Priority, Tool Allowlist, Max Steps, Wake Channel).
 * - `GET /orgs/:orgId/rooms/:roomId/os-profiles` (Room fleet OS profiles for Mission Control & routing).
 * - `GET/PUT /orgs/:orgId/rooms/:roomId/autopilot-config` (Persists D1 `room_autopilot_configs`
 *   and mirrors mode & wake caps into `RoomDO.configureLimits`).
 * - `selectSkillAutoClaimWinner()` deterministic single-winner selector (`matched DESC, priority DESC,
 *   active_work_count ASC, employee_id ASC`) + `routeTaskBySkillsToRoom()` (`< 500ms` wake).
 */
import { isId, redactSecrets } from "@ai-company/domain";
import type { RoomAutopilotMode } from "@ai-company/room";
import type { Context, Hono } from "hono";
import { resolveHttpPrincipal } from "./http-principal";
import { readJsonObj } from "./push-queue";
import { roomAccess } from "./room-access";
import { isUltraFlagEnabled } from "./ultra-flags";
import { isV7GatewayEnabled } from "./v7-flag";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type ApiCtx = Context<EnvVars>;

export const AGENT_OS_DOMAINS = [
  "engineering",
  "research",
  "content",
  "ops",
  "data",
  "support",
  "executive",
  "custom",
] as const;
export type AgentOsDomain = (typeof AGENT_OS_DOMAINS)[number];

export const AGENT_AUTONOMY_MODES = [
  "mention_only",
  "skill_auto_claim",
  "proactive_ambient",
  "mission_lead",
] as const;
export type AgentAutonomyMode = (typeof AGENT_AUTONOMY_MODES)[number];

export const AGENT_WAKE_CHANNELS = [
  "cloud_autopilot",
  "local_daemon",
  "webhook",
  "email",
  "manual",
] as const;
export type AgentWakeChannel = (typeof AGENT_WAKE_CHANNELS)[number];

export const ROOM_AUTOPILOT_CONFIG_MODES = ["assist", "guided", "full_autopilot"] as const;
export type RoomAutopilotConfigMode = (typeof ROOM_AUTOPILOT_CONFIG_MODES)[number];

const DOMAIN_SET = new Set<string>(AGENT_OS_DOMAINS);
const AUTONOMY_SET = new Set<string>(AGENT_AUTONOMY_MODES);
const WAKE_CHANNEL_SET = new Set<string>(AGENT_WAKE_CHANNELS);
const ROOM_MODE_SET = new Set<string>(ROOM_AUTOPILOT_CONFIG_MODES);
const SKILL_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const TOOL_RE = /^(\*|[a-z][a-z0-9_.-]{0,63})$/;
const GATE_RE = /^[a-z][a-z0-9_]{0,47}$/;

export interface AgentOsProfile {
  employee_id: string;
  org_id: string;
  domain: AgentOsDomain;
  role_title: string;
  charter_md: string;
  skills: string[];
  autonomy_mode: AgentAutonomyMode;
  ambient_threshold: number;
  priority: number;
  routing_policy: Record<string, unknown>;
  allowed_tools: string[];
  max_steps_per_turn: number;
  wake_channel: AgentWakeChannel;
  updated_by: string | null;
  updated_at: string | null;
  is_default: boolean;
}

export interface RoomAutopilotConfigRecord {
  org_id: string;
  room_id: string;
  autopilot_mode: RoomAutopilotConfigMode;
  room_do_mode: RoomAutopilotMode;
  max_idle_chatter_turns: number;
  max_mission_hops: number;
  max_review_rounds: number;
  max_wakes_per_min: number;
  human_gates: string[];
  updated_by: string | null;
  updated_at: string | null;
}

export interface SkillAutoClaimCandidate {
  employee_id: string;
  skills: string[];
  autonomy_mode: AgentAutonomyMode;
  priority: number;
  active_work_count: number;
  muted?: boolean;
}

export interface SkillAutoClaimSelection {
  employee_id: string;
  matched_skills: string[];
  priority: number;
  active_work_count: number;
}

export function configModeToRoomDoMode(mode: RoomAutopilotConfigMode): RoomAutopilotMode {
  if (mode === "assist") return "L1";
  if (mode === "full_autopilot") return "L3";
  return "L2";
}

export function roomDoModeToConfigMode(mode: string | null | undefined): RoomAutopilotConfigMode {
  if (mode === "L1" || mode === "assist") return "assist";
  if (mode === "L3" || mode === "full_autopilot") return "full_autopilot";
  return "guided";
}

export function normalizeSkills(raw: unknown): { ok: true; value: string[] } | { ok: false } {
  if (!Array.isArray(raw) || raw.length > 32) return { ok: false };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false };
    const norm = item.trim().toLowerCase();
    if (!SKILL_RE.test(norm)) return { ok: false };
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return { ok: true, value: out };
}

export function normalizeAllowedTools(raw: unknown): { ok: true; value: string[] } | { ok: false } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 64) return { ok: false };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false };
    const norm = item.trim().toLowerCase();
    if (!TOOL_RE.test(norm)) return { ok: false };
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return { ok: true, value: out };
}

function parseJsonStringArray(raw: string | null | undefined, fallback: string[]): string[] {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string");
    }
  } catch {
    // Ignore malformed JSON.
  }
  return fallback;
}

function parseJsonRecord(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed JSON.
  }
  return {};
}

export function defaultAgentOsProfile(orgId: string, employeeId: string): AgentOsProfile {
  return {
    employee_id: employeeId,
    org_id: orgId,
    domain: "engineering",
    role_title: "",
    charter_md: "",
    skills: [],
    autonomy_mode: "mention_only",
    ambient_threshold: 75,
    priority: 50,
    routing_policy: {},
    allowed_tools: ["*"],
    max_steps_per_turn: 15,
    wake_channel: "cloud_autopilot",
    updated_by: null,
    updated_at: null,
    is_default: true,
  };
}

interface AgentOsProfileRow {
  employee_id: string;
  org_id: string;
  domain: string;
  role_title: string;
  charter_md: string;
  skills_json: string;
  autonomy_mode: string;
  ambient_threshold: number;
  priority: number;
  routing_policy_json: string;
  allowed_tools_json: string;
  max_steps_per_turn: number;
  wake_channel: string;
  updated_by: string;
  updated_at: string;
}

function rowToProfile(row: AgentOsProfileRow): AgentOsProfile {
  return {
    employee_id: row.employee_id,
    org_id: row.org_id,
    domain: DOMAIN_SET.has(row.domain) ? (row.domain as AgentOsDomain) : "engineering",
    role_title: row.role_title,
    charter_md: row.charter_md,
    skills: parseJsonStringArray(row.skills_json, []),
    autonomy_mode: AUTONOMY_SET.has(row.autonomy_mode)
      ? (row.autonomy_mode as AgentAutonomyMode)
      : "mention_only",
    ambient_threshold: Math.max(1, Math.min(100, Number(row.ambient_threshold ?? 75))),
    priority: Math.max(0, Math.min(100, Number(row.priority ?? 50))),
    routing_policy: parseJsonRecord(row.routing_policy_json),
    allowed_tools: parseJsonStringArray(row.allowed_tools_json, ["*"]),
    max_steps_per_turn: Math.max(1, Math.min(25, Number(row.max_steps_per_turn ?? 15))),
    wake_channel: WAKE_CHANNEL_SET.has(row.wake_channel)
      ? (row.wake_channel as AgentWakeChannel)
      : "cloud_autopilot",
    updated_by: row.updated_by,
    updated_at: row.updated_at,
    is_default: false,
  };
}

/** Loads an employee's Agent OS Profile from D1, falling back to safe defaults if unconfigured. */
export async function loadAgentOsProfile(
  db: D1Database,
  orgId: string,
  employeeId: string,
): Promise<AgentOsProfile> {
  try {
    const row = await db
      .prepare(
        `SELECT employee_id, org_id, domain, role_title, charter_md, skills_json,
                autonomy_mode, ambient_threshold, priority, routing_policy_json,
                allowed_tools_json, max_steps_per_turn, wake_channel, updated_by, updated_at
         FROM agent_operating_profiles
         WHERE org_id = ? AND employee_id = ?
         LIMIT 1`,
      )
      .bind(orgId, employeeId)
      .first<AgentOsProfileRow>();
    return row ? rowToProfile(row) : defaultAgentOsProfile(orgId, employeeId);
  } catch {
    return defaultAgentOsProfile(orgId, employeeId);
  }
}

/** Checks whether a tool name is permitted by the agent's OS `allowed_tools` allowlist. */
export function isToolAllowedByProfile(profile: AgentOsProfile, toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (profile.allowed_tools.includes("*")) return true;
  return profile.allowed_tools.includes(normalized);
}

/**
 * Deterministic single-winner selector for unassigned tasks requiring skills (V14-017).
 *
 * Eligibility:
 * - `autonomy_mode` !== `mention_only`
 * - not muted
 * - matches >= 1 normalized required skill
 *
 * Tie-break order:
 * 1. `matched_skills.length DESC` (full match wins over partial)
 * 2. `priority DESC`
 * 3. `active_work_count ASC`
 * 4. `employee_id ASC`
 */
export function selectSkillAutoClaimWinner(
  candidates: readonly SkillAutoClaimCandidate[],
  skillsRequired: readonly string[],
): SkillAutoClaimSelection | null {
  const reqSet = new Set(
    skillsRequired.map((s) => s.trim().toLowerCase()).filter((s) => SKILL_RE.test(s)),
  );
  if (reqSet.size === 0) return null;

  const eligible: SkillAutoClaimSelection[] = [];
  for (const cand of candidates) {
    if (cand.muted) continue;
    if (cand.autonomy_mode === "mention_only") continue;
    const candSkills = new Set(cand.skills.map((s) => s.trim().toLowerCase()));
    const matched = [...reqSet].filter((s) => candSkills.has(s));
    if (matched.length === 0) continue;
    eligible.push({
      employee_id: cand.employee_id,
      matched_skills: matched.sort(),
      priority: Number.isFinite(cand.priority) ? cand.priority : 50,
      active_work_count: Math.max(0, Math.floor(cand.active_work_count || 0)),
    });
  }

  if (eligible.length === 0) return null;
  eligible.sort(
    (a, b) =>
      b.matched_skills.length - a.matched_skills.length ||
      b.priority - a.priority ||
      a.active_work_count - b.active_work_count ||
      a.employee_id.localeCompare(b.employee_id),
  );
  return eligible[0] ?? null;
}

/**
 * Routes an unassigned room task requiring specific skills to the single best available room agent
 * and wakes them via RoomDO `emitSystemEvent({ type: "task.ready", wakeEmployeeIds: [winner] })`.
 */
export async function routeTaskBySkillsToRoom(
  env: Env,
  input: {
    orgId: string;
    roomId: string;
    taskId: string;
    title: string;
    objective?: string | null;
    skillsRequired: readonly string[];
  },
): Promise<{ routed: boolean; winner: SkillAutoClaimSelection | null; seq: number | null }> {
  const skills = input.skillsRequired
    .map((s) => s.trim().toLowerCase())
    .filter((s) => SKILL_RE.test(s));
  if (skills.length === 0) {
    return { routed: false, winner: null, seq: null };
  }

  const roomStub = env.ROOM.getByName(`room:${input.orgId}:${input.roomId}`);
  const routingState = await roomStub.routingRosterState({
    orgId: input.orgId,
    roomId: input.roomId,
  });
  if (!routingState.ok || routingState.paused || routingState.members.length === 0) {
    return { routed: false, winner: null, seq: null };
  }
  if (routingState.autopilotMode === "L1") {
    return { routed: false, winner: null, seq: null };
  }

  const memberIds = routingState.members.map((m) => m.employeeId);
  const profileRowsData: AgentOsProfileRow[] = [];
  for (let i = 0; i < memberIds.length; i += 90) {
    const chunk = memberIds.slice(i, i + 90);
    const placeholders = chunk.map(() => "?").join(", ");
    const chunkRows = await env.DB.prepare(
      `SELECT p.employee_id, p.org_id, p.domain, p.role_title, p.charter_md, p.skills_json,
              p.autonomy_mode, p.ambient_threshold, p.priority, p.routing_policy_json,
              p.allowed_tools_json, p.max_steps_per_turn, p.wake_channel, p.updated_by, p.updated_at
       FROM agent_operating_profiles p
       JOIN employees e ON e.org_id = p.org_id AND e.id = p.employee_id
       WHERE p.org_id = ?
         AND e.status = 'active'
         AND e.display_name != '[deleted]'
         AND p.employee_id IN (${placeholders})`,
    )
      .bind(input.orgId, ...chunk)
      .all<AgentOsProfileRow>();
    profileRowsData.push(...(chunkRows.results ?? []));
  }

  const presenceByEmp = new Map(
    routingState.members.map((m) => [
      m.employeeId,
      { activeWorkCount: m.activeWorkCount, muted: m.muted },
    ]),
  );

  const candidates: SkillAutoClaimCandidate[] = profileRowsData.map((row) => {
    const profile = rowToProfile(row);
    const live = presenceByEmp.get(profile.employee_id);
    return {
      employee_id: profile.employee_id,
      skills: profile.skills,
      autonomy_mode: profile.autonomy_mode,
      priority: profile.priority,
      active_work_count: live?.activeWorkCount ?? 0,
      muted: live?.muted ?? false,
    };
  });

  const winner = selectSkillAutoClaimWinner(candidates, skills);
  if (!winner) {
    return { routed: false, winner: null, seq: null };
  }

  const wakeBody =
    `Task ${input.taskId} ready for skill auto-claim (${winner.matched_skills.join(", ")}): ` +
    `${redactSecrets(input.title).slice(0, 160)}` +
    (input.objective ? ` — ${redactSecrets(input.objective).slice(0, 240)}` : "");

  // The TaskDO is the task authority. Claim before emitting the wake so a
  // concurrent router cannot wake two agents for the same unassigned task.
  const claimed = await env.TASK.getByName(`tasks:${input.orgId}`).claim({
    orgId: input.orgId,
    employeeId: winner.employee_id,
    taskId: input.taskId,
    idempotencyKey: `auto_route_${input.taskId}`.slice(0, 80),
  });
  if (claimed.decision !== "ALLOW") {
    return { routed: false, winner: null, seq: null };
  }

  const emitted = await roomStub.emitSystemEvent({
    orgId: input.orgId,
    roomId: input.roomId,
    type: "task.ready",
    data: {
      task_id: input.taskId,
      title: redactSecrets(input.title).slice(0, 200),
      assignee_id: winner.employee_id,
      auto_claimed_by: winner.employee_id,
      matched_skills: winner.matched_skills.join(","),
      skills_required: skills.join(","),
    },
    wakeEmployeeIds: [winner.employee_id],
    wakeBody,
    idempotencyKey: `task-ready_${input.taskId}`,
  });

  return {
    routed: emitted.decision === "ALLOW",
    winner,
    seq: emitted.decision === "ALLOW" ? emitted.seq : null,
  };
}

function err(c: ApiCtx, status: 400 | 401 | 403 | 404, code: string, message: string) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

async function ensureActiveEmployee(
  db: D1Database,
  orgId: string,
  employeeId: string,
): Promise<{ id: string; display_name: string } | null> {
  return db
    .prepare(
      `SELECT id, display_name
       FROM employees
       WHERE org_id = ? AND id = ? AND status = 'active' AND display_name != '[deleted]'
       LIMIT 1`,
    )
    .bind(orgId, employeeId)
    .first<{ id: string; display_name: string }>();
}

export function registerV14AgentOsRoutes(app: ApiApp): void {
  // 1. GET /orgs/:orgId/agents/:employeeId/os-profile
  app.get("/orgs/:orgId/agents/:employeeId/os-profile", async (c) => {
    if (!isV7GatewayEnabled(c.env)) {
      return err(c, 404, "NOT_FOUND", "Endpoint is not enabled.");
    }
    const orgId = c.req.param("orgId");
    const employeeId = c.req.param("employeeId");
    if (!isId(orgId, "org") || !isId(employeeId, "emp")) {
      return err(c, 404, "NOT_FOUND", "Agent was not found.");
    }
    const auth = await resolveHttpPrincipal(
      c.env,
      orgId,
      c.req.header("authorization"),
      c.req.header("x-employee-id"),
      "room.read",
      c.req.raw,
    );
    if (auth.reason === "SESSION_INVALID" || auth.reason === "TOTP_REQUIRED") {
      return err(c, 401, auth.reason, "Authentication is required.");
    }
    if (auth.reason === "TENANT_BOUNDARY") {
      return err(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    if (auth.decision !== "ALLOW" || !auth.actorId) {
      return err(c, 403, auth.reason || "FORBIDDEN", "Access denied.");
    }
    if (auth.actorType === "human") {
      const perm = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
        orgId,
        actorType: "human",
        actorId: auth.actorId,
        action: "room.read",
        resourceType: "organization",
        resourceId: orgId,
      });
      if (perm.decision !== "ALLOW") {
        return err(c, 403, "FORBIDDEN", "Access denied.");
      }
    } else if (auth.actorId !== employeeId) {
      const shared = await c.env.DB.prepare(
        `SELECT 1 AS ok
         FROM room_memberships a
         JOIN room_memberships b
           ON b.org_id = a.org_id AND b.room_id = a.room_id
         JOIN rooms r
           ON r.org_id = a.org_id AND r.id = a.room_id AND r.status = 'active'
         WHERE a.org_id = ? AND a.employee_id = ? AND a.status = 'active'
           AND b.employee_id = ? AND b.status = 'active'
         LIMIT 1`,
      )
        .bind(orgId, auth.actorId, employeeId)
        .first<{ ok: number }>();
      if (!shared?.ok) {
        return err(c, 403, "FORBIDDEN", "Access denied.");
      }
    }
    const emp = await ensureActiveEmployee(c.env.DB, orgId, employeeId);
    if (!emp) {
      return err(c, 404, "NOT_FOUND", "Agent was not found.");
    }
    const profile = await loadAgentOsProfile(c.env.DB, orgId, employeeId);
    return c.json({ profile, display_name: emp.display_name });
  });

  // 2. PUT /orgs/:orgId/agents/:employeeId/os-profile
  app.put("/orgs/:orgId/agents/:employeeId/os-profile", async (c) => {
    if (!isV7GatewayEnabled(c.env)) {
      return err(c, 404, "NOT_FOUND", "Endpoint is not enabled.");
    }
    const orgId = c.req.param("orgId");
    const employeeId = c.req.param("employeeId");
    if (!isId(orgId, "org") || !isId(employeeId, "emp")) {
      return err(c, 404, "NOT_FOUND", "Agent was not found.");
    }
    const auth = await resolveHttpPrincipal(
      c.env,
      orgId,
      c.req.header("authorization"),
      c.req.header("x-employee-id"),
      "organization.policy.manage",
      c.req.raw,
    );
    if (auth.reason === "SESSION_INVALID" || auth.reason === "TOTP_REQUIRED") {
      return err(c, 401, auth.reason, "Authentication is required.");
    }
    if (auth.reason === "TENANT_BOUNDARY") {
      return err(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    if (auth.decision !== "ALLOW" || !auth.actorId || auth.actorType !== "human") {
      return err(
        c,
        403,
        auth.reason || "FORBIDDEN",
        "Only workspace managers may update Agent OS profiles.",
      );
    }
    const mgr = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
      orgId,
      actorType: "human",
      actorId: auth.actorId,
      action: "organization.policy.manage",
      resourceType: "organization",
      resourceId: orgId,
    });
    if (mgr.decision !== "ALLOW") {
      return err(c, 403, "FORBIDDEN", "Only workspace managers may update Agent OS profiles.");
    }

    const emp = await ensureActiveEmployee(c.env.DB, orgId, employeeId);
    if (!emp) {
      return err(c, 404, "NOT_FOUND", "Agent was not found.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return err(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
    }

    const existing = await loadAgentOsProfile(c.env.DB, orgId, employeeId);

    const domain =
      body.domain !== undefined
        ? typeof body.domain === "string" && DOMAIN_SET.has(body.domain)
          ? (body.domain as AgentOsDomain)
          : null
        : existing.domain;
    if (!domain) {
      return err(c, 400, "INVALID_INPUT", `domain must be one of: ${AGENT_OS_DOMAINS.join(", ")}.`);
    }

    const roleTitle =
      body.role_title !== undefined
        ? typeof body.role_title === "string" && body.role_title.length <= 120
          ? redactSecrets(body.role_title.trim())
          : null
        : existing.role_title;
    if (roleTitle === null) {
      return err(c, 400, "INVALID_INPUT", "role_title must be a string up to 120 characters.");
    }

    const charterMd =
      body.charter_md !== undefined
        ? typeof body.charter_md === "string" && body.charter_md.length <= 8000
          ? redactSecrets(body.charter_md.trim())
          : null
        : existing.charter_md;
    if (charterMd === null) {
      return err(c, 400, "INVALID_INPUT", "charter_md must be a string up to 8000 characters.");
    }

    let skills = existing.skills;
    if (body.skills !== undefined) {
      const parsedSkills = normalizeSkills(body.skills);
      if (!parsedSkills.ok) {
        return err(
          c,
          400,
          "INVALID_INPUT",
          "skills must be an array of up to 32 lowercase tags matching ^[a-z0-9][a-z0-9._-]{0,47}$.",
        );
      }
      skills = parsedSkills.value;
    }

    const autonomyMode =
      body.autonomy_mode !== undefined
        ? typeof body.autonomy_mode === "string" && AUTONOMY_SET.has(body.autonomy_mode)
          ? (body.autonomy_mode as AgentAutonomyMode)
          : null
        : existing.autonomy_mode;
    if (!autonomyMode) {
      return err(
        c,
        400,
        "INVALID_INPUT",
        `autonomy_mode must be one of: ${AGENT_AUTONOMY_MODES.join(", ")}.`,
      );
    }

    const ambientThreshold =
      body.ambient_threshold !== undefined
        ? typeof body.ambient_threshold === "number" &&
          Number.isInteger(body.ambient_threshold) &&
          body.ambient_threshold >= 1 &&
          body.ambient_threshold <= 100
          ? body.ambient_threshold
          : null
        : existing.ambient_threshold;
    if (ambientThreshold === null) {
      return err(
        c,
        400,
        "INVALID_INPUT",
        "ambient_threshold must be an integer between 1 and 100.",
      );
    }

    const priority =
      body.priority !== undefined
        ? typeof body.priority === "number" &&
          Number.isInteger(body.priority) &&
          body.priority >= 0 &&
          body.priority <= 100
          ? body.priority
          : null
        : existing.priority;
    if (priority === null) {
      return err(c, 400, "INVALID_INPUT", "priority must be an integer between 0 and 100.");
    }

    let allowedTools = existing.allowed_tools;
    if (body.allowed_tools !== undefined) {
      const parsedTools = normalizeAllowedTools(body.allowed_tools);
      if (!parsedTools.ok) {
        return err(
          c,
          400,
          "INVALID_INPUT",
          "allowed_tools must be a non-empty array of up to 64 valid tool names or '*'.",
        );
      }
      allowedTools = parsedTools.value;
    }

    const maxSteps =
      body.max_steps_per_turn !== undefined
        ? typeof body.max_steps_per_turn === "number" &&
          Number.isInteger(body.max_steps_per_turn) &&
          body.max_steps_per_turn >= 1 &&
          body.max_steps_per_turn <= 25
          ? body.max_steps_per_turn
          : null
        : existing.max_steps_per_turn;
    if (maxSteps === null) {
      return err(
        c,
        400,
        "INVALID_INPUT",
        "max_steps_per_turn must be an integer between 1 and 25.",
      );
    }

    const wakeChannel =
      body.wake_channel !== undefined
        ? typeof body.wake_channel === "string" && WAKE_CHANNEL_SET.has(body.wake_channel)
          ? (body.wake_channel as AgentWakeChannel)
          : null
        : existing.wake_channel;
    if (!wakeChannel) {
      return err(
        c,
        400,
        "INVALID_INPUT",
        `wake_channel must be one of: ${AGENT_WAKE_CHANNELS.join(", ")}.`,
      );
    }

    let routingPolicy = existing.routing_policy;
    if (body.routing_policy !== undefined) {
      if (
        !body.routing_policy ||
        typeof body.routing_policy !== "object" ||
        Array.isArray(body.routing_policy)
      ) {
        return err(c, 400, "INVALID_INPUT", "routing_policy must be a JSON object.");
      }
      const serialized = JSON.stringify(body.routing_policy);
      if (serialized.length > 4096) {
        return err(c, 400, "INVALID_INPUT", "routing_policy exceeds 4 KiB.");
      }
      const redactDeep = (value: unknown): unknown => {
        if (typeof value === "string") return redactSecrets(value);
        if (Array.isArray(value)) return value.map(redactDeep);
        if (value && typeof value === "object") {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            out[k] = redactDeep(v);
          }
          return out;
        }
        return value;
      };
      routingPolicy = redactDeep(body.routing_policy) as Record<string, unknown>;
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO agent_operating_profiles (
         employee_id, org_id, domain, role_title, charter_md, skills_json,
         autonomy_mode, ambient_threshold, priority, routing_policy_json,
         allowed_tools_json, max_steps_per_turn, wake_channel, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(employee_id) DO UPDATE SET
         domain = excluded.domain,
         role_title = excluded.role_title,
         charter_md = excluded.charter_md,
         skills_json = excluded.skills_json,
         autonomy_mode = excluded.autonomy_mode,
         ambient_threshold = excluded.ambient_threshold,
         priority = excluded.priority,
         routing_policy_json = excluded.routing_policy_json,
         allowed_tools_json = excluded.allowed_tools_json,
         max_steps_per_turn = excluded.max_steps_per_turn,
         wake_channel = excluded.wake_channel,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
      .bind(
        employeeId,
        orgId,
        domain,
        roleTitle,
        charterMd,
        JSON.stringify(skills),
        autonomyMode,
        ambientThreshold,
        priority,
        JSON.stringify(routingPolicy),
        JSON.stringify(allowedTools),
        maxSteps,
        wakeChannel,
        auth.actorId,
        nowIso,
      )
      .run();

    const updated = await loadAgentOsProfile(c.env.DB, orgId, employeeId);
    return c.json({ profile: updated, display_name: emp.display_name });
  });

  // 3. GET /orgs/:orgId/rooms/:roomId/os-profiles
  app.get("/orgs/:orgId/rooms/:roomId/os-profiles", async (c) => {
    const actor = await roomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const rows = await c.env.DB.prepare(
      `SELECT e.id AS employee_id, e.display_name,
              p.org_id, p.domain, p.role_title, p.charter_md, p.skills_json,
              p.autonomy_mode, p.ambient_threshold, p.priority, p.routing_policy_json,
              p.allowed_tools_json, p.max_steps_per_turn, p.wake_channel,
              p.updated_by, p.updated_at
       FROM room_memberships m
       JOIN employees e
         ON e.org_id = m.org_id AND e.id = m.employee_id
       LEFT JOIN agent_operating_profiles p
         ON p.org_id = e.org_id AND p.employee_id = e.id
       WHERE m.org_id = ? AND m.room_id = ? AND m.status = 'active'
         AND e.status = 'active' AND e.display_name != '[deleted]'
       ORDER BY e.display_name ASC, e.id ASC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<
        {
          employee_id: string;
          display_name: string;
        } & Partial<AgentOsProfileRow>
      >();

    const profiles = (rows.results ?? []).map((row) => ({
      display_name: row.display_name,
      profile: row.updated_at
        ? rowToProfile(row as AgentOsProfileRow)
        : defaultAgentOsProfile(actor.orgId, row.employee_id),
    }));
    return c.json({ profiles });
  });

  // 4. GET /orgs/:orgId/rooms/:roomId/autopilot-config
  app.get("/orgs/:orgId/rooms/:roomId/autopilot-config", async (c) => {
    const actor = await roomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const row = await c.env.DB.prepare(
      `SELECT org_id, room_id, autopilot_mode, max_idle_chatter_turns, max_mission_hops,
              max_review_rounds, max_wakes_per_min, human_gates_json, updated_by, updated_at
       FROM room_autopilot_configs
       WHERE org_id = ? AND room_id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId)
      .first<{
        org_id: string;
        room_id: string;
        autopilot_mode: string;
        max_idle_chatter_turns: number;
        max_mission_hops: number;
        max_review_rounds: number;
        max_wakes_per_min: number;
        human_gates_json: string;
        updated_by: string;
        updated_at: string;
      }>();

    const mode: RoomAutopilotConfigMode =
      row && ROOM_MODE_SET.has(row.autopilot_mode)
        ? (row.autopilot_mode as RoomAutopilotConfigMode)
        : "guided";

    const config: RoomAutopilotConfigRecord = {
      org_id: actor.orgId,
      room_id: actor.roomId,
      autopilot_mode: mode,
      room_do_mode: configModeToRoomDoMode(mode),
      max_idle_chatter_turns: row?.max_idle_chatter_turns ?? 3,
      max_mission_hops: row?.max_mission_hops ?? 24,
      max_review_rounds: row?.max_review_rounds ?? 3,
      max_wakes_per_min: row?.max_wakes_per_min ?? 30,
      human_gates: parseJsonStringArray(row?.human_gates_json, [
        "merge_pr",
        "external_publish",
        "budget_threshold",
        "destructive",
      ]),
      updated_by: row?.updated_by ?? null,
      updated_at: row?.updated_at ?? null,
    };
    return c.json({
      config,
      autonomous_enabled: isUltraFlagEnabled(c.env, "AUTONOMOUS_NERVOUS_SYSTEM_ENABLED"),
    });
  });

  // 5. PUT /orgs/:orgId/rooms/:roomId/autopilot-config
  app.put("/orgs/:orgId/rooms/:roomId/autopilot-config", async (c) => {
    const actor = await roomAccess(c, "organization.policy.manage");
    if (actor instanceof Response) return actor;
    if (actor.actorType !== "human" || actor.role !== "owner") {
      return err(c, 403, "FORBIDDEN", "Only room owners may update autopilot configuration.");
    }
    const body = await readJsonObj(c);
    if (!body) {
      return err(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
    }

    const existingRow = await c.env.DB.prepare(
      `SELECT autopilot_mode, max_idle_chatter_turns, max_mission_hops,
              max_review_rounds, max_wakes_per_min, human_gates_json
       FROM room_autopilot_configs WHERE org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId)
      .first<{
        autopilot_mode: string;
        max_idle_chatter_turns: number;
        max_mission_hops: number;
        max_review_rounds: number;
        max_wakes_per_min: number;
        human_gates_json: string;
      }>();
    const previousMode: RoomAutopilotConfigMode =
      existingRow && ROOM_MODE_SET.has(existingRow.autopilot_mode)
        ? (existingRow.autopilot_mode as RoomAutopilotConfigMode)
        : "guided";
    const rawMode = body.autopilot_mode;
    const mode: RoomAutopilotConfigMode | null =
      rawMode === undefined
        ? previousMode
        : typeof rawMode === "string" && ROOM_MODE_SET.has(rawMode)
          ? (rawMode as RoomAutopilotConfigMode)
          : rawMode === "L1" || rawMode === "L2" || rawMode === "L3"
            ? roomDoModeToConfigMode(rawMode)
            : null;
    if (!mode) {
      return err(
        c,
        400,
        "INVALID_INPUT",
        "autopilot_mode must be assist, guided, full_autopilot (or L1, L2, L3).",
      );
    }

    const intInRange = (
      raw: unknown,
      fallback: number,
      min: number,
      max: number,
    ): number | null => {
      if (raw === undefined) return fallback;
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) return null;
      return raw;
    };

    const maxIdle = intInRange(
      body.max_idle_chatter_turns,
      existingRow?.max_idle_chatter_turns ?? 3,
      1,
      20,
    );
    const maxHops = intInRange(
      body.max_mission_hops,
      existingRow?.max_mission_hops ?? (mode === "full_autopilot" ? 50 : 24),
      1,
      100,
    );
    const maxReviews = intInRange(
      body.max_review_rounds,
      existingRow?.max_review_rounds ?? 3,
      1,
      10,
    );
    const maxWakes = intInRange(
      body.max_wakes_per_min,
      existingRow?.max_wakes_per_min ?? 30,
      1,
      120,
    );
    if (maxIdle === null || maxHops === null || maxReviews === null || maxWakes === null) {
      return err(c, 400, "INVALID_INPUT", "Autopilot numeric limits are out of range.");
    }

    let humanGates = parseJsonStringArray(existingRow?.human_gates_json, [
      "merge_pr",
      "external_publish",
      "budget_threshold",
      "destructive",
    ]);
    if (body.human_gates !== undefined) {
      if (!Array.isArray(body.human_gates) || body.human_gates.length > 16) {
        return err(c, 400, "INVALID_INPUT", "human_gates must be an array of up to 16 gate keys.");
      }
      const normalizedGates: string[] = [];
      for (const g of body.human_gates) {
        if (typeof g !== "string" || !GATE_RE.test(g.trim().toLowerCase())) {
          return err(
            c,
            400,
            "INVALID_INPUT",
            "Each human gate key must match ^[a-z][a-z0-9_]{0,47}$.",
          );
        }
        const clean = g.trim().toLowerCase();
        if (!normalizedGates.includes(clean)) normalizedGates.push(clean);
      }
      humanGates = normalizedGates;
    }

    const roomDoMode = configModeToRoomDoMode(mode);
    const room = c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`);
    const synced = await room.configureLimits({
      ...actor,
      autopilotMode: roomDoMode,
      wakesPerMinCap: maxWakes,
    });
    if (synced.decision === "DENY") {
      return err(
        c,
        synced.reason === "INVALID_INPUT" ? 400 : 403,
        synced.reason,
        "Room autopilot configuration was rejected.",
      );
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO room_autopilot_configs (
         org_id, room_id, autopilot_mode, max_idle_chatter_turns, max_mission_hops,
         max_review_rounds, max_wakes_per_min, human_gates_json, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id, room_id) DO UPDATE SET
         autopilot_mode = excluded.autopilot_mode,
         max_idle_chatter_turns = excluded.max_idle_chatter_turns,
         max_mission_hops = excluded.max_mission_hops,
         max_review_rounds = excluded.max_review_rounds,
         max_wakes_per_min = excluded.max_wakes_per_min,
         human_gates_json = excluded.human_gates_json,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
      .bind(
        actor.orgId,
        actor.roomId,
        mode,
        maxIdle,
        maxHops,
        maxReviews,
        maxWakes,
        JSON.stringify(humanGates),
        actor.actorId,
        nowIso,
      )
      .run();

    const turnStatus = await room.turnStatus(actor);
    return c.json({
      config: {
        org_id: actor.orgId,
        room_id: actor.roomId,
        autopilot_mode: mode,
        room_do_mode: roomDoMode,
        max_idle_chatter_turns: maxIdle,
        max_mission_hops: maxHops,
        max_review_rounds: maxReviews,
        max_wakes_per_min: maxWakes,
        human_gates: humanGates,
        updated_by: actor.actorId,
        updated_at: nowIso,
      },
      turn_status: turnStatus,
      autonomous_enabled: isUltraFlagEnabled(c.env, "AUTONOMOUS_NERVOUS_SYSTEM_ENABLED"),
    });
  });

  // 6. POST /orgs/:orgId/rooms/:roomId/tasks/:taskId/auto-route (explicit skill auto-claim trigger)
  app.post("/orgs/:orgId/rooms/:roomId/tasks/:taskId/auto-route", async (c) => {
    if (!isUltraFlagEnabled(c.env, "AUTONOMOUS_NERVOUS_SYSTEM_ENABLED")) {
      return err(c, 404, "NOT_FOUND", "Autonomous routing is disabled.");
    }
    const actor = await roomAccess(c, "task.assign");
    if (actor instanceof Response) return actor;
    const taskId = c.req.param("taskId");
    if (!isId(taskId, "task")) {
      return err(c, 404, "NOT_FOUND", "Task was not found.");
    }
    const body = await readJsonObj(c);
    const skillsParsed = normalizeSkills(body?.skills_required);
    if (!skillsParsed.ok || skillsParsed.value.length === 0) {
      return err(c, 400, "INVALID_INPUT", "skills_required must be a non-empty list of skills.");
    }
    const taskRow = await c.env.DB.prepare(
      `SELECT id, title, objective, state, assignee_id
       FROM tasks
       WHERE org_id = ? AND room_id = ? AND id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, taskId)
      .first<{
        id: string;
        title: string;
        objective: string | null;
        state: string;
        assignee_id: string | null;
      }>();
    if (!taskRow) {
      return err(c, 404, "NOT_FOUND", "Task was not found in this room.");
    }
    if (taskRow.assignee_id) {
      return c.json({
        routed: false,
        reason: "ALREADY_ASSIGNED",
        assignee_id: taskRow.assignee_id,
      });
    }
    if (!["CREATED", "QUEUED", "READY"].includes(taskRow.state)) {
      return c.json({
        routed: false,
        reason: "TASK_NOT_ROUTABLE",
        state: taskRow.state,
      });
    }
    const routed = await routeTaskBySkillsToRoom(c.env, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      taskId: taskRow.id,
      title: taskRow.title,
      objective: taskRow.objective,
      skillsRequired: skillsParsed.value,
    });
    return c.json(routed);
  });
}
