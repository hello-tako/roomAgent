import {
  assertAgentSeatAvailable,
  checkFeature,
  checkResourceLimit,
  denialBody,
  effectiveLimit,
  enforcementEnabled,
  historyCutoffIso,
  planLimitResponse,
  resolveEntitlement,
} from "./entitlements";
import { isUltraFlagEnabled } from "./ultra-flags";
import { normalizeSkills, routeTaskBySkillsToRoom } from "./v14-agent-os";
import { evaluateW7ResourceCreation, resolveW7HistoryDays } from "./w7-metering-billing";
import * as w7TeamEnterpriseGrowth from "./w7-team-enterprise-growth";
import {
  enforceW7RoomRbacIfEnabled,
  resolveW7HumanRole,
  type W7HumanRole,
} from "./w7-team-enterprise-growth";
import { isHandoffRef, artifactExpectations, type WorkKind } from "@ai-company/domain";
import { FoundationStore } from "@ai-company/db";
import {
  createId,
  DomainError,
  assertName,
  isId,
  isRepoSlug,
  isTaskCompletionPolicy,
  isTaskState,
  normalizeRepoSlug,
  type TaskCompletionPolicy,
  type TaskState,
} from "@ai-company/domain";
import type { Context, Hono } from "hono";
import {
  GitHubClient,
  GitHubClientError,
  isGitHubConfigured,
  type GitHubAppEnvironment,
} from "./github-client";
import {
  COOKIE_SESSION_MAX_AGE_MS,
  resolveHttpPrincipal,
  resolveHttpPrincipalDetails,
} from "./http-principal";
import {
  chargeFixture,
  fixtureRequestAllowed,
  provisionLocalCompany,
  readFixtureReplay,
  storeFixtureReplay,
} from "./product-fixture";
import { dispatchW5PublicApiWebhooks } from "./w5-public-api-sdk";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { limitedBody } from "./platform-control";
import { registerV9GlassBoxRoutes } from "./v9-glassbox-route";
import { provisionStarterAgentBinding, registerV9StarterAgentRoutes } from "./v9-starter-agent";

const W7_REPO_LIMITS: Record<string, number | null> = {
  free: 1,
  pro: 5,
  team: null,
  business: null,
  enterprise: null,
};

async function isW7OrgAbuseLocked(db: D1Database, orgId: string): Promise<boolean> {
  const exportedFn = (
    w7TeamEnterpriseGrowth as {
      isOrgAbuseLocked?: (database: D1Database, organizationId: string) => Promise<boolean>;
    }
  ).isOrgAbuseLocked;
  if (typeof exportedFn === "function") {
    return exportedFn(db, orgId);
  }
  const row = await db
    .prepare(`SELECT locked FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
    .bind(orgId)
    .first<{ locked: number }>()
    .catch(() => null);
  return row?.locked === 1;
}

async function checkW7FeatureGate(
  c: Ctx,
  orgId: string,
  feature: "room_memory" | "roles" | "audit_log",
): Promise<Response | null> {
  if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
    const ev = await evaluateW7ResourceCreation(c.env, orgId, "history_days");
    if (!ev.allow) {
      return jsonError(c, 403, ev.code, "Organization billing is locked for abuse.");
    }
    if (!enforcementEnabled(c.env)) {
      return null;
    }
    const allowed =
      feature === "room_memory"
        ? ev.current_plan !== "free"
        : ev.current_plan === "team" ||
          ev.current_plan === "business" ||
          ev.current_plan === "enterprise";
    if (!allowed) {
      const recommendedPlan = feature === "room_memory" ? "pro" : "team";
      return c.json(
        {
          allow: false,
          code: "FEATURE_NOT_IN_PLAN",
          current_plan: ev.current_plan,
          recommended_plan: recommendedPlan,
          feature,
          upgrade_url: "/app/commercial",
          error: {
            code: "FEATURE_NOT_IN_PLAN",
            message: `Upgrade to ${recommendedPlan} to unlock ${feature}.`,
            request_id: c.get("requestId"),
          },
        },
        402,
      );
    }
    return null;
  }
  const denial = await checkFeature(c.env, orgId, feature);
  if (denial) {
    return c.json(denialBody(c.get("requestId"), denial), 402);
  }
  return null;
}

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type App = Hono<EnvVars>;
type Ctx = Context<EnvVars>;
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 429 | 502 | 503;
type GitHubClientFactory = (env: GitHubAppEnvironment) => GitHubClient;

const KEY = /^[A-Za-z0-9_-]{8,80}$/;
const MAX_BODY = 16_384;
const MAX_EMPLOYEE_PATCH_BODY = 32_768;
const BATCH_IN_CHUNK = 80;
const AGENT_KINDS = new Set(["personal", "coding", "byok", "starter", "bridge", "custom"]);
const MODERATION_MODES = new Set(["auto", "approve_before_post", "read_only"]);
const EMPLOYEE_PATCH_KEYS = new Set([
  "display_name",
  "agent_kind",
  "client_kind",
  "template_id",
  "avatar_key",
  "moderation_mode",
  "description",
  "system_prompt",
]);
const EMPLOYEE_READONLY_KEYS = new Set(["is_guest", "verified_email", "owner_user_id"]);
const TASK_SCOPE: Record<string, string> = {
  create: "task.create",
  assign: "task.assign",
  deliver: "task.assign",
  ack: "task.accept",
  start: "task.accept",
  submit: "task.accept",
  request_revision: "artifact.review",
  approve: "artifact.approve",
  complete: "task.assign",
  resume: "task.assign",
  fail: "task.cancel",
  cancel: "task.cancel",
};
const TASK_COMMANDS = new Set([
  "create",
  "assign",
  "deliver",
  "ack",
  "start",
  "submit",
  "request_revision",
  "approve",
  "complete",
  "resume",
  "fail",
  "cancel",
]);
const VIEWS: Record<string, readonly TaskState[]> = {
  backlog: ["CREATED"],
  assigned: ["QUEUED", "DELIVERED"],
  progress: ["ACKNOWLEDGED", "WORKING"],
  review: ["SUBMITTED", "REVIEW"],
  revision: ["REVISION"],
  done: ["APPROVED", "COMPLETED"],
  held: ["PAUSED", "BLOCKED", "EXPIRED"],
  closed: ["CANCELLED", "FAILED"],
};
const EVENT_KEYS = new Set([
  "state",
  "command",
  "reason",
  "artifact_id",
  "version",
  "result",
  "status",
  "task_id",
]);

interface HumanActor {
  userId: string;
  sessionId: string;
  authMode?: "bearer" | "cookie";
}

export function registerControlPlaneRoutes(
  app: App,
  githubClientFactory: GitHubClientFactory = (env) => new GitHubClient(env),
): void {
  app.post("/local/product-fixture", (c) => fixture(c));
  app.get("/orgs/:orgId/me", (c) => me(c));
  app.get("/orgs/:orgId/summary", (c) => summary(c));
  app.post("/orgs/:orgId/profile", (c) => renameOrg(c));
  app.get("/orgs/:orgId/employees", (c) => employees(c));
  app.post("/orgs/:orgId/employees", (c) => createEmployee(c));
  app.post("/orgs/:orgId/employees/:employeeId/reset-breaker", (c) => resetBreaker(c));
  app.get("/orgs/:orgId/employees/:employeeId", (c) => employee(c));
  app.patch("/orgs/:orgId/employees/:employeeId", (c) => updateEmployee(c));
  app.delete("/orgs/:orgId/employees/:employeeId", (c) => deleteEmployee(c));
  app.post("/orgs/:orgId/employees/:employeeId/suspension", (c) => suspend(c));
  app.post("/orgs/:orgId/employees/:employeeId/roles", (c) => assignRole(c));
  app.delete("/orgs/:orgId/employees/:employeeId/roles/:roleId", (c) => revokeRole(c));
  app.post("/orgs/:orgId/employees/:employeeId/runtime-bindings", (c) => bindRuntime(c));
  app.post("/orgs/:orgId/runtime-bindings/:bindingId/revocation", (c) => revokeBinding(c));
  app.post("/orgs/:orgId/employees/:employeeId/join-codes", (c) => issueJoin(c));
  app.post("/orgs/:orgId/join-codes/:joinId/revocation", (c) => revokeJoin(c));
  app.get("/orgs/:orgId/employees/:employeeId/sessions", (c) => sessions(c));
  app.post("/orgs/:orgId/employees/:employeeId/sessions/:sessionId/revocation", (c) =>
    revokeRuntimeSession(c),
  );
  app.delete("/orgs/:orgId/agents/:employeeId/session", (c) => endAgentSession(c));
  app.get("/orgs/:orgId/departments", (c) => departments(c));
  app.post("/orgs/:orgId/departments", (c) => createDepartment(c));
  app.get("/orgs/:orgId/roles", (c) => roles(c));
  app.post("/orgs/:orgId/roles", (c) => createRole(c));
  app.post("/orgs/:orgId/roles/:roleId/permissions", (c) => grantPermission(c));
  app.get("/orgs/:orgId/rooms", (c) => rooms(c));
  app.post("/orgs/:orgId/rooms", (c) => createRoom(c));
  app.get("/orgs/:orgId/rooms/:roomId", (c) => room(c));
  app.post("/orgs/:orgId/rooms/:roomId/members", (c) => addMember(c));
  app.post("/orgs/:orgId/rooms/:roomId/messages", (c) => postMessage(c));
  app.get("/orgs/:orgId/rooms/:roomId/memory", async (c) => {
    const actor = await requireHuman(c, "room.read");
    if (!actor.ok) return actor.response;
    const roomId = c.req.param("roomId");
    if (!isId(roomId, "room")) return jsonError(c, 404, "NOT_FOUND", "Room not found.");
    const featureGate = await checkW7FeatureGate(c, actor.orgId, "room_memory");
    if (featureGate) return featureGate;
    const memory = await c.env.ROOM.getByName(`room:${actor.orgId}:${roomId}`).memory(
      { orgId: actor.orgId, roomId, actorType: "human", actorId: actor.human.userId },
      true,
    );
    if (memory.decision !== "ALLOW") return jsonError(c, 403, memory.reason, "Memory unavailable.");
    return c.json({ notes: memory.notes });
  });
  app.get("/orgs/:orgId/rooms/:roomId/events", (c) => roomEvents(c));
  app.get("/orgs/:orgId/tasks", (c) => tasks(c));
  app.post("/orgs/:orgId/tasks", (c) => createTask(c));
  app.get("/orgs/:orgId/tasks/:taskId/graph", (c) => dagGraph(c));
  app.post("/orgs/:orgId/tasks/:taskId/unblock", (c) => dagCommand(c, "unblock"));
  app.post("/orgs/:orgId/tasks/:taskId/cancel-subtree", (c) => dagCommand(c, "cancel-subtree"));
  app.get("/orgs/:orgId/tasks/:taskId", (c) => task(c));
  app.post("/orgs/:orgId/tasks/:taskId/commands", (c) => taskCommand(c));
  app.post("/orgs/:orgId/tasks/:taskId/compensation-review", (c) => compensationReview(c));
  app.get("/orgs/:orgId/leases", (c) => leases(c));
  app.get("/orgs/:orgId/github/repos", (c) => githubRepos(c));
  app.post("/orgs/:orgId/github/repos", (c) => linkGithubRepo(c, githubClientFactory));
  app.delete("/orgs/:orgId/github/repos", (c) => unlinkGithubRepo(c));
  app.get("/orgs/:orgId/artifacts", (c) => artifacts(c));
  app.get("/orgs/:orgId/approvals", (c) => approvals(c));
  app.get("/orgs/:orgId/workflows", (c) => workflows(c));
  app.get("/orgs/:orgId/audit", (c) => audit(c));
  registerV9StarterAgentRoutes(app);
  registerV9GlassBoxRoutes(app);
}

async function fixture(c: Ctx): Promise<Response> {
  if (!fixtureRequestAllowed(c.env, c.req.url, c.req.header("host"))) {
    return jsonError(c, 404, "NOT_FOUND", "Route was not found.");
  }
  const key = c.req.header("x-idempotency-key") ?? "";
  if (!KEY.test(key)) {
    return jsonError(c, 400, "INVALID_INPUT", "Idempotency key is not valid.");
  }
  const replay = readFixtureReplay(key);
  if (replay) {
    return c.json(JSON.parse(replay) as unknown);
  }
  if (!chargeFixture()) {
    return jsonError(c, 429, "THROTTLED", "Request was rejected.");
  }
  const body = await provisionLocalCompany(c.env);
  storeFixtureReplay(key, JSON.stringify(body));
  return c.json(body, 201);
}

async function me(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, null);
  if (!actor.ok) {
    return actor.response;
  }
  const described = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).describeActor({
    orgId: actor.orgId,
    actorType: "human",
    actorId: actor.human.userId,
  });
  const user = await c.env.DB.prepare(`SELECT display_name FROM human_users WHERE id = ?`)
    .bind(actor.human.userId)
    .first<{ display_name: string }>();
  const org = await c.env.DB.prepare(`SELECT name, status FROM organizations WHERE id = ?`)
    .bind(actor.orgId)
    .first<{ name: string; status: string }>();
  let expiresAt: string;
  if (actor.human.authMode === "cookie") {
    const cookieSession = await c.env.DB.prepare(
      `SELECT created_at, revoked_at FROM human_cookie_sessions WHERE org_id = ? AND session_id = ?`,
    )
      .bind(actor.orgId, actor.human.sessionId)
      .first<{ created_at: string; revoked_at: string | null }>();
    const createdMs = cookieSession ? Date.parse(cookieSession.created_at) : Number.NaN;
    if (
      !user ||
      !org ||
      !cookieSession ||
      cookieSession.revoked_at ||
      !Number.isFinite(createdMs)
    ) {
      return jsonError(c, 401, "SESSION_INVALID", "Session is not valid.");
    }
    expiresAt = new Date(createdMs + COOKIE_SESSION_MAX_AGE_MS).toISOString();
  } else {
    const session = await c.env.DB.prepare(
      `SELECT expires_at, revoked_at FROM human_sessions WHERE org_id = ? AND id = ?`,
    )
      .bind(actor.orgId, actor.human.sessionId)
      .first<{ expires_at: string; revoked_at: string | null }>();
    if (!user || !org || !session || session.revoked_at) {
      return jsonError(c, 401, "SESSION_INVALID", "Session is not valid.");
    }
    expiresAt = session.expires_at;
  }
  return c.json({
    user_id: actor.human.userId,
    display_name: user.display_name,
    session_id: actor.human.sessionId,
    expires_at: expiresAt,
    organization: { id: actor.orgId, name: org.name, status: org.status },
    owner: described.owner,
    permissions: described.permissions,
  });
}

async function summary(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "task.read");
  if (!actor.ok) {
    return actor.response;
  }
  const orgId = actor.orgId;
  const now = new Date().toISOString();
  const org = await c.env.DB.prepare(
    `SELECT id, name, status, created_at FROM organizations WHERE id = ?`,
  )
    .bind(orgId)
    .first<{ id: string; name: string; status: string; created_at: string }>();
  if (!org) {
    return jsonError(c, 404, "NOT_FOUND", "Organization was not found.");
  }
  const counts = await c.env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM rooms WHERE org_id = ? AND status = 'active') AS rooms,
       (SELECT COUNT(*) FROM employees WHERE org_id = ? AND display_name != '[deleted]') AS employees,
       (SELECT COUNT(*) FROM employees WHERE org_id = ? AND status = 'suspended' AND display_name != '[deleted]') AS suspended,
       (SELECT COUNT(*) FROM runtime_sessions WHERE org_id = ? AND revoked_at IS NULL AND expires_at > ?) AS online,
       (SELECT COUNT(*) FROM tasks WHERE org_id = ? AND state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED')) AS active_tasks,
       (SELECT COUNT(*) FROM tasks WHERE org_id = ? AND state = 'REVIEW') AS review_tasks,
       (SELECT COUNT(*) FROM workflow_runs WHERE org_id = ? AND status = 'waiting_for_approval') AS approvals,
       (SELECT COUNT(*) FROM dead_letters WHERE org_id = ?) AS dead_letters`,
  )
    .bind(orgId, orgId, orgId, orgId, now, orgId, orgId, orgId, orgId)
    .first<Record<string, number>>();
  const activity = await c.env.DB.prepare(
    `SELECT event_id, type, actor_type, actor_id, subject_type, subject_id, occurred_at
     FROM audit_events WHERE org_id = ? ORDER BY occurred_at DESC, event_id DESC LIMIT 12`,
  )
    .bind(orgId)
    .all<{
      event_id: string;
      type: string;
      actor_type: string;
      actor_id: string;
      subject_type: string;
      subject_id: string;
      occurred_at: string;
    }>();
  const warnings = [];
  if ((counts?.suspended ?? 0) > 0) {
    warnings.push({ code: "SUSPENDED_EMPLOYEES", count: counts?.suspended ?? 0 });
  }
  if ((counts?.dead_letters ?? 0) > 0) {
    warnings.push({ code: "DEAD_LETTERS", count: counts?.dead_letters ?? 0 });
  }
  return c.json({
    organization: org,
    counts: {
      rooms: counts?.rooms ?? 0,
      employees: counts?.employees ?? 0,
      online_sessions: counts?.online ?? 0,
      active_tasks: counts?.active_tasks ?? 0,
      review_tasks: counts?.review_tasks ?? 0,
      approvals: counts?.approvals ?? 0,
    },
    warnings,
    activity: activity.results,
  });
}

async function renameOrg(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "organization.policy.manage");
  if (!actor.ok) {
    return actor.response;
  }
  return mutate(c, actor.human.userId, "org.profile", async () => {
    const body = await readBody(c, ["name"]);
    if (!body.ok) {
      return body.failure;
    }
    let name: string;
    try {
      name = assertName(String(body.value.name ?? ""));
    } catch (error) {
      return failure(domainStatus(error), domainCode(error), "Name is not valid.");
    }
    const now = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE organizations SET name = ?, updated_at = ? WHERE id = ? AND status = 'active'`,
    )
      .bind(name, now, actor.orgId)
      .run();
    if (updated.meta.changes !== 1) {
      return failure(404, "NOT_FOUND", "Organization was not found.");
    }
    return { status: 200, body: { id: actor.orgId, name } };
  });
}

interface EmployeeMetadataRow {
  agent_kind: string;
  client_kind: string | null;
  template_id: string | null;
  avatar_key: string | null;
  owner_user_id: string | null;
  is_guest: number;
  moderation_mode: string;
  verified_email: string | null;
  description: string | null;
  system_prompt: string | null;
}

function formatEmployeeMetadata(
  row: EmployeeMetadataRow,
  viewerUserId: string,
  viewerIsAdmin: boolean,
) {
  const canSeePrivate =
    viewerIsAdmin || (row.owner_user_id !== null && row.owner_user_id === viewerUserId);
  return {
    agent_kind: row.agent_kind ?? "custom",
    client_kind: row.client_kind ?? null,
    template_id: row.template_id ?? null,
    avatar_key: row.avatar_key ?? null,
    owner_user_id: row.owner_user_id ?? null,
    is_guest: row.is_guest === 1,
    moderation_mode: row.moderation_mode ?? "auto",
    ...(canSeePrivate ? { verified_email: row.verified_email ?? null } : {}),
    description: row.description ?? null,
    system_prompt: canSeePrivate ? (row.system_prompt ?? null) : null,
  };
}

async function isHumanOrgAdmin(
  env: Env,
  orgId: string,
  userId: string,
  w7Role?: W7HumanRole | null,
): Promise<boolean> {
  if (isUltraFlagEnabled(env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const resolved = w7Role
      ? { active: true, role: w7Role }
      : await resolveW7HumanRole(env, orgId, userId);
    if (!resolved.active || (resolved.role !== "owner" && resolved.role !== "admin")) {
      return false;
    }
  }
  const row = await env.DB.prepare(
    `SELECT o.created_by_user_id AS owner_id,
            (SELECT m.role FROM organization_human_memberships m
             WHERE m.org_id = o.id AND m.user_id = ? AND m.status = 'active' LIMIT 1) AS member_role
     FROM organizations o
     WHERE o.id = ? AND o.status = 'active'`,
  )
    .bind(userId, orgId)
    .first<{ owner_id: string; member_role: string | null }>();
  if (!row) return false;
  return row.owner_id === userId || row.member_role === "owner" || row.member_role === "admin";
}

function hasDisallowedControlChars(value: string, allowMultiline: boolean): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x7f) return true;
    if (code <= 0x1f && (!allowMultiline || (code !== 9 && code !== 10))) return true;
  }
  return false;
}

function parseOptionalBoundedText(
  value: unknown,
  maxLen: number,
  allowMultiline: boolean,
): { ok: true; value: string | null } | { ok: false } {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false };
  const normalized = allowMultiline
    ? value.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim()
    : value.trim();
  if (normalized.length === 0) return { ok: true, value: null };
  if (normalized.length > maxLen || hasDisallowedControlChars(normalized, allowMultiline)) {
    return { ok: false };
  }
  return { ok: true, value: normalized };
}

async function employees(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "task.read");
  if (!actor.ok) {
    return actor.response;
  }
  const page = readPage(c, "emp");
  if (!page.ok) {
    return page.response;
  }
  const now = new Date().toISOString();
  const [viewerIsAdmin, rows] = await Promise.all([
    isHumanOrgAdmin(c.env, actor.orgId, actor.human.userId, actor.w7Role),
    c.env.DB.prepare(
      `SELECT e.id, e.display_name, e.status, e.created_at,
              e.agent_kind, e.client_kind, e.template_id, e.avatar_key, e.owner_user_id,
              e.is_guest, e.moderation_mode, e.verified_email, e.description, e.system_prompt,
              CASE WHEN s.employee_id IS NULL THEN 0 ELSE 1 END AS online
       FROM employees e
       LEFT JOIN (
         SELECT DISTINCT employee_id FROM runtime_sessions
         WHERE org_id = ? AND revoked_at IS NULL AND expires_at > ?
       ) s ON s.employee_id = e.id
       WHERE e.org_id = ? AND e.display_name != '[deleted]' AND (? IS NULL OR e.id > ?)
       ORDER BY e.id ASC
       LIMIT ?`,
    )
      .bind(actor.orgId, now, actor.orgId, page.after, page.after, page.limit + 1)
      .all<
        EmployeeMetadataRow & {
          id: string;
          display_name: string;
          status: string;
          created_at: string;
          online: number;
        }
      >(),
  ]);
  return c.json(
    pageBody(rows.results, page.limit, (row) => ({
      id: row.id,
      display_name: row.display_name,
      status: row.status,
      created_at: row.created_at,
      online: row.online === 1,
      ...formatEmployeeMetadata(row, actor.human.userId, viewerIsAdmin),
    })),
  );
}

async function resetBreaker(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "organization.policy.manage");
  if (!actor.ok) return actor.response;
  const id = c.req.param("employeeId");
  if (!isId(id, "emp")) return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  const exists = await c.env.DB.prepare("SELECT id FROM employees WHERE org_id=? AND id=?")
    .bind(actor.orgId, id)
    .first();
  if (!exists) return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  return mutate(c, actor.human.userId, `reset-breaker:${id}`, async () => {
    const result = await c.env.AGENT.getByName(`agent:${actor.orgId}:${id}`).resetRecovery({
      orgId: actor.orgId,
      employeeId: id,
      userId: actor.human.userId,
    });
    return result.reason === "ALLOWED"
      ? { status: 200, body: { reset: true } }
      : {
          status: 403,
          body: {
            error: {
              code: result.reason,
              message: "Reset denied.",
              request_id: c.get("requestId"),
            },
          },
        };
  });
}
async function employee(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "task.read");
  if (!actor.ok) {
    return actor.response;
  }
  const employeeId = c.req.param("employeeId");
  if (!isId(employeeId, "emp")) {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  const store = new FoundationStore(c.env.DB);
  const record = await store.getEmployee(actor.orgId, employeeId);
  if (!record || record.displayName === "[deleted]") {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  const roles = await c.env.DB.prepare(
    `SELECT r.id, r.code, r.name FROM employee_roles er
     JOIN roles r ON r.org_id = er.org_id AND r.id = er.role_id
     WHERE er.org_id = ? AND er.employee_id = ?
     ORDER BY r.code ASC`,
  )
    .bind(actor.orgId, employeeId)
    .all<{ id: string; code: string; name: string }>();
  const permissions = await store.listEmployeePermissionCodes(actor.orgId, employeeId);
  const bindings = await store.listRuntimeBindings(actor.orgId, employeeId);
  const recovery = await c.env.AGENT.getByName(`agent:${actor.orgId}:${employeeId}`).recoveryState({
    orgId: actor.orgId,
    employeeId,
  });
  const [meta, viewerIsAdmin] = await Promise.all([
    c.env.DB.prepare(
      `SELECT agent_kind, client_kind, template_id, avatar_key, owner_user_id,
              is_guest, moderation_mode, verified_email, description, system_prompt
       FROM employees WHERE org_id = ? AND id = ?`,
    )
      .bind(actor.orgId, employeeId)
      .first<EmployeeMetadataRow>(),
    isHumanOrgAdmin(c.env, actor.orgId, actor.human.userId, actor.w7Role),
  ]);
  const defaultMeta: EmployeeMetadataRow = meta ?? {
    agent_kind: "custom",
    client_kind: null,
    template_id: null,
    avatar_key: null,
    owner_user_id: null,
    is_guest: 0,
    moderation_mode: "auto",
    verified_email: null,
    description: null,
    system_prompt: null,
  };
  return c.json({
    id: record.id,
    cooldown_until:
      recovery.cooldownUntil > Date.now() ? new Date(recovery.cooldownUntil).toISOString() : null,
    failure_count: recovery.failureCount,
    display_name: record.displayName,
    status: record.status,
    created_at: record.createdAt,
    ...formatEmployeeMetadata(defaultMeta, actor.human.userId, viewerIsAdmin),
    roles: roles.results,
    permissions,
    runtime_bindings: bindings.map((binding) => ({
      id: binding.id,
      runtime_type: binding.runtimeType,
      adapter_type: binding.adapterType,
      external_ref: binding.externalRef,
      status: binding.status,
      created_at: binding.createdAt,
      revoked_at: binding.revokedAt,
    })),
  });
}

async function updateEmployee(c: Ctx): Promise<Response> {
  const orgId = c.req.param("orgId");
  const employeeId = c.req.param("employeeId");
  if (!isId(orgId, "org")) {
    return jsonError(c, 404, "NOT_FOUND", "Organization was not found.");
  }
  if (!isId(employeeId, "emp")) {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "agent.invite",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf"),
      origin: c.req.header("origin"),
      referer: c.req.header("referer"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return jsonError(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    const forbidden =
      principal.reason === "CSRF_INVALID" ||
      principal.reason === "NO_SCOPE" ||
      principal.reason === "NO_PERMISSION" ||
      principal.reason === "SUSPENDED_AGENT_DENY";
    return jsonError(
      c,
      forbidden ? 403 : 401,
      principal.reason || "SESSION_INVALID",
      principal.reason === "TOTP_REQUIRED"
        ? "Two-factor TOTP verification is required for this session."
        : forbidden
          ? "Request was rejected."
          : "Session is not valid.",
    );
  }
  if (principal.actorType !== "human") {
    return jsonError(c, 403, "NO_PERMISSION", "Only workspace admins can update agent metadata.");
  }
  const authority = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: "human",
    actorId: principal.actorId,
    action: "agent.invite",
    resourceType: "organization",
    resourceId: orgId,
  });
  if (authority.decision !== "ALLOW") {
    return jsonError(
      c,
      authority.reason === "TENANT_BOUNDARY" ? 404 : 403,
      authority.reason,
      "Request was rejected.",
    );
  }
  if (!(await isHumanOrgAdmin(c.env, orgId, principal.actorId))) {
    return jsonError(c, 403, "NO_PERMISSION", "Owner or admin role is required.");
  }
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, MAX_EMPLOYEE_PATCH_BODY);
  } catch {
    return jsonError(c, 400, "INVALID_INPUT", "Request body is not valid.");
  }
  if (raw === null) {
    return jsonError(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 32 KiB limit.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return jsonError(c, 400, "INVALID_INPUT", "Request body must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonError(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) {
    return jsonError(c, 400, "INVALID_INPUT", "At least one updatable field is required.");
  }
  for (const key of keys) {
    if (EMPLOYEE_READONLY_KEYS.has(key)) {
      return jsonError(c, 400, "INVALID_INPUT", `Field '${key}' is server-controlled.`);
    }
    if (!EMPLOYEE_PATCH_KEYS.has(key)) {
      return jsonError(c, 400, "INVALID_INPUT", `Field '${key}' cannot be updated.`);
    }
  }
  const sets: string[] = [];
  const binds: unknown[] = [];
  if ("display_name" in record) {
    if (typeof record.display_name !== "string") {
      return jsonError(c, 400, "INVALID_INPUT", "display_name must be a string.");
    }
    try {
      const cleaned = assertName(record.display_name);
      if (cleaned.trim().toLowerCase() === "[deleted]") {
        return jsonError(c, 400, "INVALID_INPUT", "display_name is reserved.");
      }
      sets.push("display_name = ?");
      binds.push(cleaned);
    } catch {
      return jsonError(c, 400, "INVALID_INPUT", "display_name is not valid.");
    }
  }
  if ("agent_kind" in record) {
    if (typeof record.agent_kind !== "string" || !AGENT_KINDS.has(record.agent_kind)) {
      return jsonError(c, 400, "INVALID_INPUT", "agent_kind is not valid.");
    }
    sets.push("agent_kind = ?");
    binds.push(record.agent_kind);
  }
  if ("moderation_mode" in record) {
    if (
      typeof record.moderation_mode !== "string" ||
      !MODERATION_MODES.has(record.moderation_mode)
    ) {
      return jsonError(c, 400, "INVALID_INPUT", "moderation_mode is not valid.");
    }
    sets.push("moderation_mode = ?");
    binds.push(record.moderation_mode);
  }
  if ("client_kind" in record) {
    const v = parseOptionalBoundedText(record.client_kind, 64, false);
    if (!v.ok) return jsonError(c, 400, "INVALID_INPUT", "client_kind is not valid.");
    sets.push("client_kind = ?");
    binds.push(v.value);
  }
  if ("template_id" in record) {
    const v = parseOptionalBoundedText(record.template_id, 64, false);
    if (!v.ok) return jsonError(c, 400, "INVALID_INPUT", "template_id is not valid.");
    sets.push("template_id = ?");
    binds.push(v.value);
  }
  if ("avatar_key" in record) {
    const v = parseOptionalBoundedText(record.avatar_key, 64, false);
    if (!v.ok) return jsonError(c, 400, "INVALID_INPUT", "avatar_key is not valid.");
    sets.push("avatar_key = ?");
    binds.push(v.value);
  }
  if ("description" in record) {
    const v = parseOptionalBoundedText(record.description, 500, true);
    if (!v.ok) return jsonError(c, 400, "INVALID_INPUT", "description is not valid.");
    sets.push("description = ?");
    binds.push(v.value);
  }
  if ("system_prompt" in record) {
    const v = parseOptionalBoundedText(record.system_prompt, 8000, true);
    if (!v.ok) return jsonError(c, 400, "INVALID_INPUT", "system_prompt is not valid.");
    sets.push("system_prompt = ?");
    binds.push(v.value);
  }
  const now = new Date().toISOString();
  sets.push("updated_at = ?");
  binds.push(now, orgId, employeeId);
  const row = await c.env.DB.prepare(
    `UPDATE employees SET ${sets.join(", ")}
     WHERE org_id = ? AND id = ? AND display_name != '[deleted]'
     RETURNING id, display_name, status, created_at, updated_at,
               agent_kind, client_kind, template_id, avatar_key, owner_user_id,
               is_guest, moderation_mode, verified_email, description, system_prompt`,
  )
    .bind(...binds)
    .first<
      EmployeeMetadataRow & {
        id: string;
        display_name: string;
        status: string;
        created_at: string;
        updated_at: string;
      }
    >();
  if (!row) {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  await recordSensitiveAuditIfEnabled(c.env, {
    orgId,
    category: "role.change",
    action: "employee.updated",
    actorType: "human",
    actorId: principal.actorId,
    targetType: "employee",
    targetId: employeeId,
    metadata: { updated_fields: [...keys].sort() },
  });
  return c.json({
    id: row.id,
    display_name: row.display_name,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...formatEmployeeMetadata(row, principal.actorId, true),
  });
}

async function createEmployee(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "agent.invite");
  if (!actor.ok) {
    return actor.response;
  }
  const w7Rbac = await enforceW7RoomRbacIfEnabled(
    c.env,
    actor.orgId,
    actor.human.userId,
    null,
    "agent.invite",
  );
  if (!w7Rbac.allow) {
    return jsonError(c, 403, w7Rbac.reason, "Role is not permitted to create employees.");
  }
  return mutate(c, actor.human.userId, "employee.create", async () => {
    const body = await readBody(c, ["display_name"]);
    if (!body.ok) {
      return body.failure;
    }
    if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
      const w7Eval = await evaluateW7ResourceCreation(c.env, actor.orgId, "agents");
      if (!w7Eval.allow) {
        return {
          status: w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
          body: {
            ...w7Eval,
            error: {
              code: w7Eval.code,
              message:
                w7Eval.code === "ORG_ABUSE_LOCKED"
                  ? "Organization billing is locked for abuse."
                  : "Plan limit reached for agents. Upgrade required.",
              request_id: c.get("requestId"),
            },
          },
        };
      }
    } else if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
      return failure(403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    } else if (isUltraFlagEnabled(c.env, "BILLING_ENABLED")) {
      const agentLimit = await assertAgentSeatAvailable(c.env, actor.orgId);
      if (agentLimit) {
        c.header("cache-control", "no-store");
        const res = planLimitResponse(c, agentLimit);
        return { status: res.status, body: await res.json() };
      }
    }
    try {
      if (
        typeof body.value.display_name === "string" &&
        assertName(body.value.display_name).trim().toLowerCase() === "[deleted]"
      ) {
        return failure(400, "INVALID_INPUT", "display_name is reserved.");
      }
      const store = new FoundationStore(c.env.DB);
      const created = await store.createEmployee(actor.orgId, {
        displayName: body.value.display_name,
      });
      const adopted = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).adoptEmployee({
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.human.userId,
        employeeId: created.id,
      });
      if (adopted.decision !== "ALLOW") {
        return failure(403, adopted.reason, "Employee was not adopted.");
      }
      return {
        status: 201,
        body: { id: created.id, display_name: created.displayName, status: created.status },
      };
    } catch (error) {
      return failure(domainStatus(error), domainCode(error), "Employee was not created.");
    }
  });
}

async function deleteEmployee(c: Ctx): Promise<Response> {
  const orgId = c.req.param("orgId");
  const employeeId = c.req.param("employeeId");
  if (!isId(orgId, "org")) {
    return jsonError(c, 404, "NOT_FOUND", "Organization was not found.");
  }
  if (!isId(employeeId, "emp")) {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "agent.remove",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf"),
      origin: c.req.header("origin"),
      referer: c.req.header("referer"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return jsonError(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    const forbidden =
      principal.reason === "CSRF_INVALID" ||
      principal.reason === "NO_SCOPE" ||
      principal.reason === "NO_PERMISSION" ||
      principal.reason === "SUSPENDED_AGENT_DENY";
    return jsonError(
      c,
      forbidden ? 403 : 401,
      principal.reason || "SESSION_INVALID",
      principal.reason === "TOTP_REQUIRED"
        ? "Two-factor TOTP verification is required for this session."
        : forbidden
          ? "Request was rejected."
          : "Session is not valid.",
    );
  }
  if (principal.actorType !== "human") {
    return jsonError(c, 403, "NO_PERMISSION", "Only workspace admins can remove agents.");
  }
  if (!(await isHumanOrgAdmin(c.env, orgId, principal.actorId))) {
    return jsonError(c, 403, "NO_PERMISSION", "Owner or admin role is required.");
  }
  const existing = await c.env.DB.prepare(
    `SELECT id, display_name FROM employees WHERE org_id = ? AND id = ?`,
  )
    .bind(orgId, employeeId)
    .first<{ id: string; display_name: string }>();
  if (!existing || existing.display_name === "[deleted]") {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  const suspended = await c.env.ORGANIZATION.getByName(`org:${orgId}`).suspendEmployee({
    orgId,
    actorType: "human",
    actorId: principal.actorId,
    employeeId,
  });
  if (suspended.decision !== "ALLOW") {
    return jsonError(
      c,
      suspended.reason === "TENANT_BOUNDARY" ? 404 : 403,
      suspended.reason,
      "Employee was not removed.",
    );
  }
  await closeEmployeeSockets(c.env, orgId, employeeId, "SUSPENDED_AGENT_DENY");
  const now = new Date().toISOString();
  // Note: agent_directory_profiles (0060) is org-scoped and has no employee_id column.
  // v10_acp_sessions (0127) keys actors via (actor_type, actor_id) rather than employee_id.
  const deleteBatch = [
    c.env.DB.prepare(
      `UPDATE room_memberships SET status = 'left', left_at = COALESCE(left_at, ?)
       WHERE org_id = ? AND employee_id = ? AND status = 'active'`,
    ).bind(now, orgId, employeeId),
    c.env.DB.prepare(
      `UPDATE gateway_tokens SET revoked_at = COALESCE(revoked_at, ?)
       WHERE org_id = ? AND actor_type = 'employee' AND actor_id = ? AND revoked_at IS NULL`,
    ).bind(now, orgId, employeeId),
    c.env.DB.prepare(
      `UPDATE runtime_sessions SET revoked_at = COALESCE(revoked_at, ?)
       WHERE org_id = ? AND employee_id = ? AND revoked_at IS NULL`,
    ).bind(now, orgId, employeeId),
    c.env.DB.prepare(
      `UPDATE runtime_bindings SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?)
       WHERE org_id = ? AND employee_id = ? AND status = 'active'`,
    ).bind(now, orgId, employeeId),
    c.env.DB.prepare(
      `UPDATE join_codes SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?)
       WHERE org_id = ? AND employee_id = ? AND status = 'active'`,
    ).bind(now, orgId, employeeId),
    c.env.DB.prepare(`DELETE FROM hosted_agent_runners WHERE org_id = ? AND employee_id = ?`).bind(
      orgId,
      employeeId,
    ),
    c.env.DB.prepare(`DELETE FROM agent_push_targets WHERE org_id = ? AND employee_id = ?`).bind(
      orgId,
      employeeId,
    ),
    c.env.DB.prepare(
      `DELETE FROM mcp_resource_subscriptions WHERE org_id = ? AND employee_id = ?`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(
      `DELETE FROM v11_email_outbound_log WHERE org_id = ? AND employee_id = ?`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(
      `DELETE FROM v11_email_inbound_dedupe
       WHERE org_id = ? AND channel_id IN (
         SELECT id FROM v11_room_email_channels WHERE org_id = ? AND employee_id = ?
       )`,
    ).bind(orgId, orgId, employeeId),
    c.env.DB.prepare(
      `DELETE FROM v11_room_email_channels WHERE org_id = ? AND employee_id = ?`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(`DELETE FROM v14_agent_turn_runs WHERE org_id = ? AND employee_id = ?`).bind(
      orgId,
      employeeId,
    ),
    c.env.DB.prepare(
      `DELETE FROM v14_budget_reservations WHERE org_id = ? AND employee_id = ?`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(
      `DELETE FROM v14_ambient_lead_claims WHERE org_id = ? AND lead_employee_id = ?`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(`DELETE FROM v14_ambient_eval_log WHERE org_id = ? AND employee_id = ?`).bind(
      orgId,
      employeeId,
    ),
    c.env.DB.prepare(
      `UPDATE mission_runs SET lead_employee_id = NULL WHERE org_id = ? AND lead_employee_id = ?`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(`DELETE FROM agent_working_state WHERE org_id = ? AND employee_id = ?`).bind(
      orgId,
      employeeId,
    ),
    c.env.DB.prepare(`DELETE FROM agent_memories WHERE org_id = ? AND employee_id = ?`).bind(
      orgId,
      employeeId,
    ),
    c.env.DB.prepare(
      `DELETE FROM agent_operating_profiles WHERE org_id = ? AND employee_id = ?`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(
      `DELETE FROM v11_mcp_event_subscriptions WHERE org_id = ? AND employee_id = ?`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(
      `DELETE FROM v11_pending_agent_messages WHERE org_id = ? AND employee_id = ?`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(
      `DELETE FROM v11_pair_claims WHERE org_id = ? AND approved_employee_id = ?`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(`DELETE FROM chat_app_bridges WHERE org_id = ? AND employee_id = ?`).bind(
      orgId,
      employeeId,
    ),
    c.env.DB.prepare(`DELETE FROM w5_chat_connectors WHERE org_id = ? AND employee_id = ?`).bind(
      orgId,
      employeeId,
    ),
    c.env.DB.prepare(
      `DELETE FROM v9_starter_agent_bindings WHERE org_id = ? AND employee_id = ?`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(
      `DELETE FROM room_roles WHERE org_id = ? AND actor_type = 'employee' AND actor_id = ?`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(
      `UPDATE mcp_oauth_grants SET status = 'denied'
       WHERE org_id = ? AND actor_type = 'employee' AND actor_id = ? AND status IN ('pending', 'approved')`,
    ).bind(orgId, employeeId),
    c.env.DB.prepare(
      `UPDATE v9_ephemeral_task_tokens SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?)
       WHERE org_id = ? AND employee_id = ? AND status = 'active'`,
    ).bind(now, orgId, employeeId),
    c.env.DB.prepare(
      `UPDATE v10_acp_sessions SET status = 'closed', updated_at = ?
       WHERE org_id = ? AND actor_type = 'employee' AND actor_id = ? AND status = 'active'`,
    ).bind(now, orgId, employeeId),
    c.env.DB.prepare(
      `UPDATE employees
       SET status = 'suspended',
           display_name = '[deleted]',
           verified_email = NULL,
           description = NULL,
           system_prompt = NULL,
           avatar_key = NULL,
           updated_at = ?
       WHERE org_id = ? AND id = ? AND display_name != '[deleted]'`,
    ).bind(now, orgId, employeeId),
  ];
  const batchResults = await c.env.DB.batch(deleteBatch);
  const employeeUpdateResult = batchResults[deleteBatch.length - 1];
  if ((employeeUpdateResult?.meta?.changes ?? 0) !== 1) {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  await recordSensitiveAuditIfEnabled(c.env, {
    orgId,
    category: "privacy.delete",
    action: "employee.deleted",
    actorType: "human",
    actorId: principal.actorId,
    targetType: "employee",
    targetId: employeeId,
    metadata: { removed_rooms_and_credentials: true },
  });
  return c.json({ ok: true, id: employeeId, status: "deleted" }, 200);
}

async function suspend(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "agent.remove");
  if (!actor.ok) {
    return actor.response;
  }
  const employeeId = c.req.param("employeeId");
  if (!isId(employeeId, "emp")) {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  return mutate(c, actor.human.userId, `employee.suspend:${employeeId}`, async () => {
    const empty = await readBody(c, []);
    if (!empty.ok) {
      return empty.failure;
    }
    const result = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).suspendEmployee({
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.human.userId,
      employeeId,
    });
    if (result.decision !== "ALLOW") {
      return failure(
        result.reason === "TENANT_BOUNDARY" ? 404 : 403,
        result.reason,
        "Employee was not suspended.",
      );
    }
    await closeEmployeeSockets(c.env, actor.orgId, employeeId, "SUSPENDED_AGENT_DENY");
    return { status: 200, body: { employee_id: employeeId, status: "suspended" } };
  });
}

async function assignRole(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "agent.role.assign");
  if (!actor.ok) {
    return actor.response;
  }
  const employeeId = c.req.param("employeeId");
  if (!isId(employeeId, "emp")) {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  return mutate(c, actor.human.userId, `role.assign:${employeeId}`, async () => {
    const body = await readBody(c, ["role_code"]);
    if (!body.ok) {
      return body.failure;
    }
    const code = body.value.role_code;
    if (typeof code !== "string" || !/^[a-z][a-z0-9_]{0,40}$/.test(code)) {
      return failure(400, "INVALID_INPUT", "Role is not valid.");
    }
    const store = new FoundationStore(c.env.DB);
    const role = await store.getRoleByCode(actor.orgId, code);
    if (!role) {
      return failure(404, "NOT_FOUND", "Role was not found.");
    }
    const result = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).assignRole({
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.human.userId,
      employeeId,
      roleId: role.id,
    });
    if (result.decision !== "ALLOW") {
      return failure(
        result.reason === "TENANT_BOUNDARY" ? 404 : 403,
        result.reason,
        "Role was not assigned.",
      );
    }
    return {
      status: 200,
      body: { employee_id: employeeId, role_id: role.id, role_code: role.code },
    };
  });
}

async function revokeRole(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "agent.role.assign");
  if (!actor.ok) {
    return actor.response;
  }
  const employeeId = c.req.param("employeeId");
  const roleId = c.req.param("roleId");
  if (!isId(employeeId, "emp") || !isId(roleId, "role")) {
    return jsonError(c, 404, "NOT_FOUND", "Role was not found.");
  }
  return mutate(c, actor.human.userId, `role.revoke:${employeeId}:${roleId}`, async () => {
    const result = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).revokeRole({
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.human.userId,
      employeeId,
      roleId,
    });
    if (result.decision !== "ALLOW") {
      return failure(
        result.reason === "TENANT_BOUNDARY" ? 404 : 403,
        result.reason,
        "Role was not revoked.",
      );
    }
    return { status: 200, body: { employee_id: employeeId, role_id: roleId, revoked: true } };
  });
}

async function bindRuntime(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "runtime.bind");
  if (!actor.ok) {
    return actor.response;
  }
  const employeeId = c.req.param("employeeId");
  if (!isId(employeeId, "emp")) {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  return mutate(c, actor.human.userId, `runtime.bind:${employeeId}`, async () => {
    const body = await readBody(c, ["runtime_type", "adapter_type", "external_ref"]);
    if (!body.ok) {
      return body.failure;
    }
    try {
      const store = new FoundationStore(c.env.DB);
      const binding = await store.createRuntimeBinding(actor.orgId, {
        employeeId,
        runtimeType: body.value.runtime_type,
        adapterType: body.value.adapter_type,
        externalRef: body.value.external_ref,
      });
      return {
        status: 201,
        body: {
          id: binding.id,
          employee_id: binding.employeeId,
          runtime_type: binding.runtimeType,
          adapter_type: binding.adapterType,
          status: binding.status,
        },
      };
    } catch (error) {
      return failure(domainStatus(error), domainCode(error), "Runtime binding was rejected.");
    }
  });
}

async function revokeBinding(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "runtime.revoke");
  if (!actor.ok) {
    return actor.response;
  }
  const bindingId = c.req.param("bindingId");
  if (!isId(bindingId, "rb")) {
    return jsonError(c, 404, "NOT_FOUND", "Runtime binding was not found.");
  }
  return mutate(c, actor.human.userId, `runtime.revoke:${bindingId}`, async () => {
    try {
      const store = new FoundationStore(c.env.DB);
      const binding = await store.revokeRuntimeBinding(actor.orgId, bindingId);
      return { status: 200, body: { id: binding.id, status: binding.status } };
    } catch (error) {
      return failure(domainStatus(error), domainCode(error), "Runtime binding was not revoked.");
    }
  });
}

async function issueJoin(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "runtime.bind");
  if (!actor.ok) {
    return actor.response;
  }
  const employeeId = c.req.param("employeeId");
  if (!isId(employeeId, "emp")) {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  return mutate(c, actor.human.userId, `join.issue:${employeeId}`, async () => {
    const body = await readBody(c, ["scopes", "ttl_seconds"]);
    if (!body.ok) {
      return body.failure;
    }
    const scopes = body.value.scopes;
    const ttl = body.value.ttl_seconds;
    if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== "string")) {
      return failure(400, "INVALID_INPUT", "Scopes are not valid.");
    }
    if (!Number.isInteger(ttl) || typeof ttl !== "number") {
      return failure(400, "INVALID_INPUT", "Lifetime is not valid.");
    }
    const store = new FoundationStore(c.env.DB);
    const held = new Set<string>(await store.listEmployeePermissionCodes(actor.orgId, employeeId));
    const requested = scopes as string[];
    if (requested.some((scope) => !held.has(scope))) {
      return failure(403, "NO_PERMISSION", "Scope exceeds the employee role.");
    }
    const issued = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).issueJoinCode({
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.human.userId,
      employeeId,
      scopes: requested,
      ttlSeconds: ttl,
    });
    if (issued.decision !== "ALLOW" || !issued.code || !issued.joinId || !issued.expiresAt) {
      const status =
        issued.reason === "TENANT_BOUNDARY" ? 404 : issued.reason === "THROTTLED" ? 429 : 403;
      return failure(status, issued.reason, "Join code was not issued.");
    }
    return {
      status: 201,
      body: { join_id: issued.joinId, code: issued.code, expires_at: issued.expiresAt },
    };
  });
}

async function revokeJoin(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "runtime.revoke");
  if (!actor.ok) {
    return actor.response;
  }
  const joinId = c.req.param("joinId");
  if (!isId(joinId, "join")) {
    return jsonError(c, 404, "NOT_FOUND", "Join code was not found.");
  }
  return mutate(c, actor.human.userId, `join.revoke:${joinId}`, async () => {
    const result = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).revokeJoinCode({
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.human.userId,
      joinId,
    });
    if (result.decision !== "ALLOW") {
      return failure(
        result.reason === "TENANT_BOUNDARY" ? 404 : 403,
        result.reason,
        "Join code was not revoked.",
      );
    }
    return { status: 200, body: { join_id: joinId, revoked: true } };
  });
}

async function sessions(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "runtime.bind");
  if (!actor.ok) {
    return actor.response;
  }
  const employeeId = c.req.param("employeeId");
  if (!isId(employeeId, "emp")) {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  const now = new Date().toISOString();
  const rows = await c.env.DB.prepare(
    `SELECT id, issued_at, expires_at FROM runtime_sessions
     WHERE org_id = ? AND employee_id = ? AND revoked_at IS NULL AND expires_at > ?
     ORDER BY issued_at DESC LIMIT 20`,
  )
    .bind(actor.orgId, employeeId, now)
    .all<{ id: string; issued_at: string; expires_at: string }>();
  return c.json({ sessions: rows.results });
}

async function revokeRuntimeSession(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "runtime.revoke");
  if (!actor.ok) {
    return actor.response;
  }
  const employeeId = c.req.param("employeeId");
  const sessionId = c.req.param("sessionId");
  if (!isId(employeeId, "emp") || !isId(sessionId, "ses")) {
    return jsonError(c, 404, "NOT_FOUND", "Session was not found.");
  }
  return mutate(c, actor.human.userId, `session.revoke:${sessionId}`, async () => {
    const result = await c.env.AGENT.getByName(`agent:${actor.orgId}:${employeeId}`).revokeSession({
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.human.userId,
      sessionId,
    });
    if (result.decision !== "ALLOW") {
      return failure(
        result.reason === "TENANT_BOUNDARY" ? 404 : 403,
        result.reason,
        "Session was not revoked.",
      );
    }
    await closeEmployeeSockets(c.env, actor.orgId, employeeId, "SESSION_REVOKED", sessionId);
    return { status: 200, body: { session_id: sessionId, revoked: true } };
  });
}

async function endAgentSession(c: Ctx): Promise<Response> {
  const orgId = c.req.param("orgId");
  const employeeId = c.req.param("employeeId");
  if (!isId(orgId, "org") || !isId(employeeId, "emp")) {
    return jsonError(c, 404, "NOT_FOUND", "Employee was not found.");
  }
  const header = c.req.header("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const ended = await c.env.AGENT.getByName(`agent:${orgId}:${employeeId}`).endOwnSession({
    orgId,
    employeeId,
    token,
  });
  if (ended.decision !== "ALLOW") {
    return jsonError(c, 401, "SESSION_INVALID", "Session is not valid.");
  }
  await closeEmployeeSockets(
    c.env,
    orgId,
    employeeId,
    "SESSION_REVOKED",
    ended.sessionId ?? undefined,
  );
  return c.json({ revoked: true });
}

async function roles(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "task.read");
  if (!actor.ok) {
    return actor.response;
  }
  const rows = await c.env.DB.prepare(
    `SELECT r.id, r.code, r.name, r.system_role,
            COALESCE(GROUP_CONCAT(p.permission_code), '') AS permissions
     FROM roles r
     LEFT JOIN role_permissions p ON p.org_id = r.org_id AND p.role_id = r.id
     WHERE r.org_id = ?
     GROUP BY r.id
     ORDER BY r.code ASC
     LIMIT 100`,
  )
    .bind(actor.orgId)
    .all<{
      id: string;
      code: string;
      name: string;
      system_role: number;
      permissions: string;
    }>();
  return c.json({
    roles: rows.results.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      system_role: row.system_role === 1,
      permissions: row.permissions ? row.permissions.split(",").sort() : [],
    })),
  });
}

async function createRole(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "organization.policy.manage");
  if (!actor.ok) {
    return actor.response;
  }
  const roleFeature = await checkW7FeatureGate(c, actor.orgId, "roles");
  if (roleFeature) {
    return roleFeature;
  }
  return mutate(c, actor.human.userId, "role.create", async () => {
    const body = await readBody(c, ["code", "name"]);
    if (!body.ok) {
      return body.failure;
    }
    try {
      const store = new FoundationStore(c.env.DB);
      const created = await store.createRole(actor.orgId, {
        code: body.value.code,
        name: body.value.name,
      });
      const adopted = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).adoptRole({
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.human.userId,
        roleId: created.id,
      });
      if (adopted.decision !== "ALLOW") {
        return failure(403, adopted.reason, "Role was not adopted.");
      }
      return {
        status: 201,
        body: { id: created.id, code: created.code, name: created.name },
      };
    } catch (error) {
      return failure(domainStatus(error), domainCode(error), "Role was not created.");
    }
  });
}

async function grantPermission(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "organization.policy.manage");
  if (!actor.ok) {
    return actor.response;
  }
  const roleFeature = await checkW7FeatureGate(c, actor.orgId, "roles");
  if (roleFeature) {
    return roleFeature;
  }
  const roleId = c.req.param("roleId");
  if (!isId(roleId, "role")) {
    return jsonError(c, 404, "NOT_FOUND", "Role was not found.");
  }
  return mutate(c, actor.human.userId, `role.permission:${roleId}`, async () => {
    const body = await readBody(c, ["permission"]);
    if (!body.ok) {
      return body.failure;
    }
    if (typeof body.value.permission !== "string") {
      return failure(400, "INVALID_INPUT", "Permission is not valid.");
    }
    try {
      const store = new FoundationStore(c.env.DB);
      await store.assignPermission(actor.orgId, roleId, body.value.permission);
      const adopted = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).adoptRole({
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.human.userId,
        roleId,
      });
      if (adopted.decision !== "ALLOW") {
        return failure(403, adopted.reason, "Role was not adopted.");
      }
      return { status: 200, body: { role_id: roleId, permission: body.value.permission } };
    } catch (error) {
      return failure(domainStatus(error), domainCode(error), "Permission was not granted.");
    }
  });
}

async function departments(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "task.read");
  if (!actor.ok) {
    return actor.response;
  }
  const rows = await c.env.DB.prepare(
    `SELECT id, name, parent_department_id, created_at FROM departments
     WHERE org_id = ? ORDER BY id ASC LIMIT 100`,
  )
    .bind(actor.orgId)
    .all<{ id: string; name: string; parent_department_id: string | null; created_at: string }>();
  return c.json({ departments: rows.results });
}

async function createDepartment(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "organization.policy.manage");
  if (!actor.ok) {
    return actor.response;
  }
  return mutate(c, actor.human.userId, "department.create", async () => {
    const body = await readBody(c, ["name", "parent_department_id"]);
    if (!body.ok) {
      return body.failure;
    }
    try {
      const store = new FoundationStore(c.env.DB);
      const created = await store.createDepartment(actor.orgId, {
        name: body.value.name,
        parentDepartmentId: body.value.parent_department_id,
      });
      return {
        status: 201,
        body: {
          id: created.id,
          name: created.name,
          parent_department_id: created.parentDepartmentId,
        },
      };
    } catch (error) {
      return failure(domainStatus(error), domainCode(error), "Department was not created.");
    }
  });
}

async function rooms(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "room.read");
  if (!actor.ok) {
    return actor.response;
  }
  const page = readPage(c, "room");
  if (!page.ok) {
    return page.response;
  }
  const query = c.req.query("q") ?? "";
  if (query.length > 80) {
    return jsonError(c, 400, "INVALID_INPUT", "Search is not valid.");
  }
  const like = query.trim()
    ? `%${query.trim().replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`
    : null;
  if (actor.w7Role === "guest") {
    const scopedRoomIds = [...new Set(actor.w7RoomScope ?? [])];
    if (scopedRoomIds.length === 0) {
      return c.json({ items: [], next_cursor: null });
    }
    const scopePlaceholders = scopedRoomIds.map(() => "?").join(", ");
    const rows = await c.env.DB.prepare(
      `SELECT id, name, department_id, status, created_at FROM rooms
       WHERE org_id = ? AND status = 'active' AND id IN (${scopePlaceholders})
         AND (? IS NULL OR id > ?)
         AND (? IS NULL OR name LIKE ? ESCAPE '\\')
       ORDER BY id ASC LIMIT ?`,
    )
      .bind(actor.orgId, ...scopedRoomIds, page.after, page.after, like, like, page.limit + 1)
      .all<{
        id: string;
        name: string;
        department_id: string | null;
        status: string;
        created_at: string;
      }>();
    return c.json(pageBody(rows.results, page.limit, (row) => row));
  }
  const rows = await c.env.DB.prepare(
    `SELECT id, name, department_id, status, created_at FROM rooms
     WHERE org_id = ? AND status = 'active' AND (? IS NULL OR id > ?)
       AND (? IS NULL OR name LIKE ? ESCAPE '\\')
     ORDER BY id ASC LIMIT ?`,
  )
    .bind(actor.orgId, page.after, page.after, like, like, page.limit + 1)
    .all<{
      id: string;
      name: string;
      department_id: string | null;
      status: string;
      created_at: string;
    }>();
  return c.json(pageBody(rows.results, page.limit, (row) => row));
}

async function createRoom(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "agent.invite");
  if (!actor.ok) {
    return actor.response;
  }
  const w7Rbac = await enforceW7RoomRbacIfEnabled(
    c.env,
    actor.orgId,
    actor.human.userId,
    null,
    "room.create",
  );
  if (!w7Rbac.allow) {
    return jsonError(c, 403, w7Rbac.reason, "Role is not permitted to create rooms.");
  }
  return mutate(c, actor.human.userId, "room.create", async () => {
    const body = await readBody(c, ["name", "department_id"], ["activate_starter_agent"]);
    if (!body.ok) {
      return body.failure;
    }
    if (
      body.value.activate_starter_agent !== undefined &&
      typeof body.value.activate_starter_agent !== "boolean"
    ) {
      return failure(400, "INVALID_INPUT", "activate_starter_agent must be a boolean.");
    }
    const useW7Entitlements = isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED");
    if (useW7Entitlements) {
      const w7Eval = await evaluateW7ResourceCreation(c.env, actor.orgId, "rooms");
      if (!w7Eval.allow) {
        return {
          status: w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
          body: {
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
        };
      }
    } else {
      if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
        return failure(403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
      }
      const roomLimit = await checkResourceLimit(c.env, actor.orgId, "rooms");
      if (roomLimit) return { status: 402, body: denialBody(c.get("requestId"), roomLimit) };
    }
    try {
      const store = new FoundationStore(c.env.DB);
      const created = await store.createRoom(actor.orgId, {
        name: body.value.name,
        departmentId: body.value.department_id,
      });
      if (!useW7Entitlements && enforcementEnabled(c.env)) {
        const ent = await resolveEntitlement(c.env, actor.orgId);
        const limit = effectiveLimit(ent, "rooms");
        if (limit !== null) {
          const countRow = await c.env.DB.prepare(
            "SELECT COUNT(*) AS n FROM rooms WHERE org_id = ? AND status = 'active'",
          )
            .bind(actor.orgId)
            .first<{ n: number }>();
          const used = Number(countRow?.n ?? 0);
          if (used > limit) {
            await c.env.DB.prepare(
              "UPDATE rooms SET status = 'archived' WHERE org_id = ? AND id = ?",
            )
              .bind(actor.orgId, created.id)
              .run();
            return {
              status: 402,
              body: denialBody(c.get("requestId"), {
                code: "PLAN_LIMIT_REACHED",
                resource: "rooms",
                plan_code: ent.plan_code,
                limit,
                used: limit,
              }),
            };
          }
        }
      }
      if (
        body.value.activate_starter_agent === true &&
        isUltraFlagEnabled(c.env, "V9_STARTER_AGENT_ENABLED")
      ) {
        const starter = await provisionStarterAgentBinding(c.env, {
          orgId: actor.orgId,
          roomId: created.id,
          activatedBy: actor.human.userId,
        });
        if (starter.ok) {
          return {
            status: 201,
            body: {
              id: created.id,
              name: created.name,
              department_id: created.departmentId,
              starter_agent: {
                employee_id: starter.employee_id,
                starter_slug: starter.starter_slug,
                status: starter.status,
                monthly_free_runs_limit: starter.monthly_free_runs_limit,
                used_runs: starter.used_runs,
                remaining_runs: starter.remaining_runs,
                plan_tier: starter.plan_tier,
              },
            },
          };
        }
      }
      return {
        status: 201,
        body: { id: created.id, name: created.name, department_id: created.departmentId },
      };
    } catch (error) {
      return failure(domainStatus(error), domainCode(error), "Room was not created.");
    }
  });
}

async function room(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "room.read");
  if (!actor.ok) {
    return actor.response;
  }
  const roomId = c.req.param("roomId");
  if (!isId(roomId, "room")) {
    return jsonError(c, 404, "NOT_FOUND", "Room was not found.");
  }
  const w7Rbac = await enforceW7RoomRbacIfEnabled(
    c.env,
    actor.orgId,
    actor.human.userId,
    roomId,
    "room.read",
  );
  if (!w7Rbac.allow) {
    return jsonError(c, 403, w7Rbac.reason, "W7 role policy forbids access to this room.");
  }
  const record = await c.env.DB.prepare(
    `SELECT id, name, department_id, status, created_at FROM rooms WHERE org_id = ? AND id = ?`,
  )
    .bind(actor.orgId, roomId)
    .first<{
      id: string;
      name: string;
      department_id: string | null;
      status: string;
      created_at: string;
    }>();
  if (!record) {
    return jsonError(c, 404, "NOT_FOUND", "Room was not found.");
  }
  const members = await c.env.DB.prepare(
    `SELECT m.employee_id, e.display_name, e.status, m.joined_at
     FROM room_memberships m
     JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id
     WHERE m.org_id = ? AND m.room_id = ? AND m.status = 'active'
     ORDER BY m.joined_at ASC`,
  )
    .bind(actor.orgId, roomId)
    .all<{ employee_id: string; display_name: string; status: string; joined_at: string }>();
  const taskCounts = await c.env.DB.prepare(
    `SELECT state, COUNT(*) AS n FROM tasks WHERE org_id = ? AND room_id = ? GROUP BY state`,
  )
    .bind(actor.orgId, roomId)
    .all<{ state: string; n: number }>();
  const snapshot = await c.env.ROOM.getByName(`room:${actor.orgId}:${roomId}`).snapshot({
    orgId: actor.orgId,
    roomId,
    actorType: "human",
    actorId: actor.human.userId,
  });
  const roomPermission = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner_id,
            (SELECT m.role FROM organization_human_memberships m
             WHERE m.org_id = o.id AND m.user_id = ? AND m.status = 'active' LIMIT 1) AS member_role,
            (SELECT rr.role FROM room_roles rr
             WHERE rr.org_id = o.id AND rr.room_id = r.id
               AND rr.actor_type = 'human' AND rr.actor_id = ? LIMIT 1) AS room_role
     FROM rooms r JOIN organizations o ON o.id = r.org_id
     WHERE r.org_id = ? AND r.id = ?`,
  )
    .bind(actor.human.userId, actor.human.userId, actor.orgId, roomId)
    .first<{ owner_id: string; member_role: string | null; room_role: string | null }>();
  const myRoomRole =
    roomPermission?.room_role ??
    (roomPermission?.owner_id === actor.human.userId ? "owner" : roomPermission?.member_role);
  const canModerate =
    roomPermission?.owner_id === actor.human.userId ||
    roomPermission?.member_role === "owner" ||
    roomPermission?.member_role === "admin" ||
    roomPermission?.room_role === "owner" ||
    roomPermission?.room_role === "approver";
  return c.json({
    room: record,
    members: members.results,
    task_counts: taskCounts.results,
    head_seq: snapshot.decision === "ALLOW" ? snapshot.headSeq : 0,
    presence: snapshot.presence.map((item) => ({
      employee_id: item.employeeId,
      state: item.state,
      ...(item.lastHeartbeatAt !== undefined ? { last_heartbeat_at: item.lastHeartbeatAt } : {}),
      ...(item.activeWorkCount !== undefined ? { active_work_count: item.activeWorkCount } : {}),
      ...(item.deliveryMode !== undefined ? { delivery_mode: item.deliveryMode } : {}),
    })),
    my_room_role: myRoomRole,
    can_moderate: canModerate,
    deliveries: (snapshot.deliveries ?? []).map((d) => ({
      seq: d.seq,
      event_id: d.eventId,
      employee_id: d.employeeId,
      status: d.status,
      detail: d.detail,
      sla_deadline_at: d.slaDeadlineAt,
      sla_breached_at: d.slaBreachedAt,
      reassigned_to: d.reassignedTo,
      updated_at: d.updatedAt,
    })),
  });
}

async function addMember(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "agent.invite");
  if (!actor.ok) {
    return actor.response;
  }
  const roomId = c.req.param("roomId");
  if (!isId(roomId, "room")) {
    return jsonError(c, 404, "NOT_FOUND", "Room was not found.");
  }
  const w7Rbac = await enforceW7RoomRbacIfEnabled(
    c.env,
    actor.orgId,
    actor.human.userId,
    roomId,
    "agent.invite",
  );
  if (!w7Rbac.allow) {
    return jsonError(c, 403, w7Rbac.reason, "W7 role policy forbids access to this room.");
  }
  return mutate(c, actor.human.userId, `room.member:${roomId}`, async () => {
    const body = await readBody(c, ["employee_id"]);
    if (!body.ok) {
      return body.failure;
    }
    const employeeId = body.value.employee_id;
    if (typeof employeeId !== "string" || !isId(employeeId, "emp")) {
      return failure(404, "NOT_FOUND", "Employee was not found.");
    }
    const joined = await c.env.ROOM.getByName(`room:${actor.orgId}:${roomId}`).join({
      orgId: actor.orgId,
      roomId,
      actorType: "human",
      actorId: actor.human.userId,
      employeeId,
    });
    if (joined.decision !== "ALLOW") {
      const status = joined.reason === "TENANT_BOUNDARY" ? 404 : 403;
      return failure(status, joined.reason, "Membership was rejected.");
    }
    return {
      status: 200,
      body: { room_id: roomId, employee_id: employeeId, duplicate: joined.duplicate },
    };
  });
}

async function postMessage(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "room.message.send");
  if (!actor.ok) {
    return actor.response;
  }
  const roomId = c.req.param("roomId");
  if (!isId(roomId, "room")) {
    return jsonError(c, 404, "NOT_FOUND", "Room was not found.");
  }
  const w7Rbac = await enforceW7RoomRbacIfEnabled(
    c.env,
    actor.orgId,
    actor.human.userId,
    roomId,
    "room.message.send",
  );
  if (!w7Rbac.allow) {
    return jsonError(c, 403, w7Rbac.reason, "W7 role policy forbids access to this room.");
  }
  return mutate(c, actor.human.userId, `room.message:${roomId}`, async () => {
    const body = await readBody(c, ["body"]);
    if (!body.ok) {
      return body.failure;
    }
    const key = c.req.header("x-idempotency-key") ?? "";
    const text = body.value.body;
    if (typeof text !== "string") {
      return failure(400, "INVALID_INPUT", "Message is not valid.");
    }
    const posted = await c.env.ROOM.getByName(`room:${actor.orgId}:${roomId}`).postMessage({
      orgId: actor.orgId,
      roomId,
      actorType: "human",
      actorId: actor.human.userId,
      body: text,
      idempotencyKey: key,
    });
    if (posted.decision !== "ALLOW" || !posted.event) {
      const status =
        posted.reason === "TENANT_BOUNDARY" ? 404 : posted.reason === "INVALID_INPUT" ? 400 : 403;
      return failure(status, posted.reason, "Message was rejected.");
    }
    if (!posted.duplicate && isUltraFlagEnabled(c.env, "W5_PUBLIC_API_SDK_ENABLED")) {
      const fanout = dispatchW5PublicApiWebhooks(c.env, actor.orgId, "room.message", {
        event_id: posted.event.event_id,
        room_id: roomId,
        seq: posted.event.seq,
        actor_type: "human",
        actor_id: actor.human.userId,
        text,
      }).catch(() => 0);
      try {
        c.executionCtx.waitUntil(fanout);
      } catch {
        await fanout;
      }
    }
    return {
      status: posted.duplicate ? 200 : 201,
      body: { event: posted.event, duplicate: posted.duplicate },
    };
  });
}

async function roomEvents(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "room.read");
  if (!actor.ok) {
    return actor.response;
  }
  const roomId = c.req.param("roomId");
  if (!isId(roomId, "room")) {
    return jsonError(c, 404, "NOT_FOUND", "Room was not found.");
  }
  const w7Rbac = await enforceW7RoomRbacIfEnabled(
    c.env,
    actor.orgId,
    actor.human.userId,
    roomId,
    "room.read",
  );
  if (!w7Rbac.allow) {
    return jsonError(c, 403, w7Rbac.reason, "W7 role policy forbids access to this room.");
  }
  const rawAfter = c.req.query("after");
  const rawBefore = c.req.query("before");
  if (rawAfter !== undefined && rawBefore !== undefined) {
    return jsonError(c, 400, "INVALID_INPUT", "Provide either after or before, not both.");
  }
  if (rawBefore !== undefined && (!/^\d+$/.test(rawBefore) || Number(rawBefore) > 1_000_000_000)) {
    return jsonError(c, 400, "INVALID_INPUT", "Sequence is not valid.");
  }
  const after = rawAfter ?? "0";
  if (rawBefore === undefined && (!/^\d+$/.test(after) || Number(after) > 1_000_000)) {
    return jsonError(c, 400, "INVALID_INPUT", "Sequence is not valid.");
  }
  let historyLimit = 50;
  if (rawBefore !== undefined) {
    const rawLimit = c.req.query("limit");
    if (rawLimit !== undefined) {
      if (!/^\d+$/.test(rawLimit)) {
        return jsonError(c, 400, "INVALID_INPUT", "Page size is not valid.");
      }
      historyLimit = Math.min(100, Math.max(1, Number(rawLimit)));
    }
  }
  let minCreatedAt: string | undefined;
  if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
    const historyDays = await resolveW7HistoryDays(c.env, actor.orgId);
    if (historyDays !== null) {
      minCreatedAt = new Date(Date.now() - historyDays * 86_400_000).toISOString();
    }
  } else if (enforcementEnabled(c.env)) {
    minCreatedAt = new Date(
      Date.now() - (await resolveEntitlement(c.env, actor.orgId)).limits.history_days * 86_400_000,
    ).toISOString();
  }
  if (rawBefore !== undefined) {
    const log = await c.env.ROOM.getByName(`room:${actor.orgId}:${roomId}`).history({
      orgId: actor.orgId,
      roomId,
      actorType: "human",
      actorId: actor.human.userId,
      beforeSeq: Number(rawBefore),
      limit: historyLimit,
      ...(minCreatedAt ? { minCreatedAt } : {}),
    });
    if (log.decision !== "ALLOW") {
      const status =
        log.reason === "INVALID_SEQUENCE" || log.reason === "INVALID_INPUT"
          ? 400
          : log.reason === "TENANT_BOUNDARY"
            ? 404
            : 403;
      return jsonError(c, status, log.reason, "Room events were rejected.");
    }
    return c.json({ head_seq: log.seq, events: log.events, has_more: Boolean(log.hasMore) });
  }
  const log = await c.env.ROOM.getByName(`room:${actor.orgId}:${roomId}`).eventsSince({
    orgId: actor.orgId,
    roomId,
    actorType: "human",
    actorId: actor.human.userId,
    afterSeq: Number(after),
    ...(minCreatedAt ? { minCreatedAt } : {}),
  });
  if (log.decision !== "ALLOW") {
    const status =
      log.reason === "RESYNC_REQUIRED" ? 409 : log.reason === "TENANT_BOUNDARY" ? 404 : 403;
    return jsonError(c, status, log.reason, "Room events were rejected.");
  }
  return c.json({ head_seq: log.seq, events: log.events });
}

const TASK_INCLUDE_TOKENS = new Set(["artifacts", "approvals", "details"]);

interface TaskListRow {
  id: string;
  title: string;
  state: string;
  assignee_id: string | null;
  room_id: string | null;
  handoff_count: number;
  pause_reason: string | null;
  updated_at: string;
  objective?: string;
  creator_type?: string;
  creator_id?: string;
  completion_policy?: string;
  human_review_required?: number;
  created_at?: string;
}

function chunkIds(ids: readonly string[], size = BATCH_IN_CHUNK): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

async function hydrateTaskIncludes(
  db: D1Database,
  orgId: string,
  items: TaskListRow[],
  options: { artifacts: boolean; approvals: boolean; details: boolean },
): Promise<unknown[]> {
  if (items.length === 0) return [];
  const taskIds = items.map((row) => row.id);
  const chunks = chunkIds(taskIds);

  const artifactsByTask = new Map<string, Array<Record<string, string | number | null>>>();
  const approvalsByTask = new Map<string, Array<Record<string, string | number | null>>>();
  const planByTaskRoom = new Map<string, WorkKind | null>();
  const handoffByTaskRoom = new Map<string, Record<string, string | number | null>>();

  const [artifactChunks, approvalChunks, planChunks] = await Promise.all([
    options.artifacts
      ? Promise.all(
          chunks.map((chunk) => {
            const ph = chunk.map(() => "?").join(", ");
            return db
              .prepare(
                `SELECT id, task_id, canonical_version, creator_type, creator_id,
                        sha256, media_type, size, filename,
                        github_repo_full_name, github_pr_number,
                        github_head_sha, github_ci_state,
                        github_review_state, github_mergeable,
                        github_lease_check, github_violation_paths_json
                 FROM (
                   SELECT a.id, a.task_id, a.canonical_version, a.creator_type, a.creator_id,
                          v.sha256, v.media_type, v.size, v.filename,
                          g.repo_full_name AS github_repo_full_name, g.pr_number AS github_pr_number,
                          g.head_sha AS github_head_sha, g.ci_state AS github_ci_state,
                          g.review_state AS github_review_state, g.mergeable AS github_mergeable,
                          g.lease_check AS github_lease_check, g.violation_paths_json AS github_violation_paths_json,
                          ROW_NUMBER() OVER (PARTITION BY a.task_id ORDER BY a.id ASC) AS rn
                   FROM artifacts a
                   JOIN artifact_versions v
                     ON v.org_id = a.org_id AND v.artifact_id = a.id AND v.version = a.canonical_version
                   LEFT JOIN artifact_github_state g ON g.artifact_id = a.id
                   WHERE a.org_id = ? AND a.task_id IN (${ph})
                 )
                 WHERE rn <= 50
                 ORDER BY task_id ASC, rn ASC`,
              )
              .bind(orgId, ...chunk)
              .all<Record<string, string | number | null>>();
          }),
        )
      : Promise.resolve([]),
    options.approvals
      ? Promise.all(
          chunks.map((chunk) => {
            const ph = chunk.map(() => "?").join(", ");
            return db
              .prepare(
                `SELECT task_id, id, artifact_id, artifact_version, kind,
                        actor_type, actor_id, decision, reason, created_at
                 FROM (
                   SELECT a.task_id, ap.id, ap.artifact_id, ap.artifact_version, ap.kind,
                          ap.actor_type, ap.actor_id, ap.decision, ap.reason, ap.created_at,
                          ROW_NUMBER() OVER (PARTITION BY a.task_id ORDER BY ap.created_at ASC, ap.id ASC) AS rn
                   FROM approvals ap
                   JOIN artifacts a ON a.org_id = ap.org_id AND a.id = ap.artifact_id
                   WHERE ap.org_id = ? AND a.task_id IN (${ph})
                 )
                 WHERE rn <= 50
                 ORDER BY task_id ASC, rn ASC`,
              )
              .bind(orgId, ...chunk)
              .all<Record<string, string | number | null>>();
          }),
        )
      : Promise.resolve([]),
    options.details
      ? Promise.all(
          chunks.map((chunk) => {
            const ph = chunk.map(() => "?").join(", ");
            return db
              .prepare(
                `SELECT task_id, room_id, work_kind
                 FROM (
                   SELECT task_id, room_id, work_kind,
                          ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY room_id ASC, plan_id ASC) AS rn
                   FROM task_plan_nodes
                   WHERE org_id = ? AND task_id IN (${ph})
                 )
                 WHERE rn <= 20`,
              )
              .bind(orgId, ...chunk)
              .all<{ task_id: string; room_id: string; work_kind: WorkKind | null }>();
          }),
        )
      : Promise.resolve([]),
  ]);

  for (const res of artifactChunks) {
    for (const row of res.results) {
      const tid = typeof row.task_id === "string" ? row.task_id : null;
      if (!tid) continue;
      const { task_id: _tid, ...rest } = row;
      void _tid;
      let list = artifactsByTask.get(tid);
      if (!list) {
        list = [];
        artifactsByTask.set(tid, list);
      }
      list.push(rest);
    }
  }
  for (const res of approvalChunks) {
    for (const row of res.results) {
      const tid = typeof row.task_id === "string" ? row.task_id : null;
      if (!tid) continue;
      const { task_id: _tid, ...rest } = row;
      void _tid;
      let list = approvalsByTask.get(tid);
      if (!list) {
        list = [];
        approvalsByTask.set(tid, list);
      }
      if (list.length < 50) list.push(rest);
    }
  }
  const typedTaskIds = new Set<string>();
  for (const res of planChunks) {
    for (const row of res.results) {
      planByTaskRoom.set(`${row.task_id}:${row.room_id}`, row.work_kind);
      if (row.work_kind) typedTaskIds.add(row.task_id);
    }
  }
  if (options.details && typedTaskIds.size > 0) {
    const handoffChunks = await Promise.all(
      chunkIds([...typedTaskIds]).map((chunk) => {
        const ph = chunk.map(() => "?").join(", ");
        return db
          .prepare(
            `SELECT task_id, room_id, artifact_id, version, sha256, kind, approval
             FROM (
               SELECT task_id, room_id, artifact_id, artifact_version AS version, sha256, kind,
                      CASE WHEN approved_by IS NULL THEN 'pending' ELSE 'approved' END AS approval,
                      ROW_NUMBER() OVER (PARTITION BY task_id, room_id ORDER BY task_version DESC) AS rn
               FROM typed_task_handoffs
               WHERE org_id = ? AND task_id IN (${ph})
             )
             WHERE rn = 1
             LIMIT ?`,
          )
          .bind(orgId, ...chunk, chunk.length * 50)
          .all<Record<string, string | number | null>>();
      }),
    );
    for (const res of handoffChunks) {
      for (const row of res.results) {
        const key = `${String(row.task_id ?? "")}:${String(row.room_id ?? "")}`;
        if (handoffByTaskRoom.has(key)) continue;
        const { task_id: _tid, room_id: _rid, ...rest } = row;
        void _tid;
        void _rid;
        handoffByTaskRoom.set(key, rest);
      }
    }
  }

  return items.map((row) => {
    const planKey = row.room_id ? `${row.id}:${row.room_id}` : "";
    const hasPlan = options.details && planKey !== "" && planByTaskRoom.has(planKey);
    const workKind = hasPlan ? (planByTaskRoom.get(planKey) ?? null) : null;
    return {
      ...row,
      ...(hasPlan
        ? {
            work_kind: workKind ?? "coding",
            artifact_expectation: artifactExpectations[workKind ?? "coding"],
            typed_handoff_required: workKind !== null,
            artifact_handoff: workKind ? (handoffByTaskRoom.get(planKey) ?? null) : null,
          }
        : {}),
      ...(options.artifacts ? { artifacts: artifactsByTask.get(row.id) ?? [] } : {}),
      ...(options.approvals ? { approvals: approvalsByTask.get(row.id) ?? [] } : {}),
    };
  });
}

async function tasks(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "task.read");
  if (!actor.ok) {
    return actor.response;
  }
  const page = readPage(c, "task");
  if (!page.ok) {
    return page.response;
  }
  const rawInclude = c.req.query("include");
  const includes = new Set<string>();
  if (rawInclude !== undefined && rawInclude.trim().length > 0) {
    for (const part of rawInclude.split(",")) {
      const token = part.trim();
      if (!token || !TASK_INCLUDE_TOKENS.has(token)) {
        return jsonError(c, 400, "INVALID_INPUT", "Include parameter is not valid.");
      }
      includes.add(token);
    }
  }
  const wantDetails = includes.has("details");
  const wantArtifacts = wantDetails || includes.has("artifacts");
  const wantApprovals = wantDetails || includes.has("approvals");
  if (wantArtifacts && actor.w7Role !== "guest") {
    const artAuth = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).authorize({
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.human.userId,
      action: "artifact.read",
      resourceType: "organization",
      resourceId: actor.orgId,
    });
    if (artAuth.decision !== "ALLOW") {
      return jsonError(
        c,
        artAuth.reason === "TENANT_BOUNDARY" ? 404 : 403,
        artAuth.reason,
        "Request was rejected.",
      );
    }
  }
  const view = c.req.query("view");
  const state = c.req.query("state");
  if (view && state) {
    return jsonError(c, 400, "INVALID_INPUT", "Task filter is not valid.");
  }
  let states: readonly string[] | null = null;
  if (view) {
    states = VIEWS[view] ?? null;
    if (!states) {
      return jsonError(c, 400, "INVALID_INPUT", "Task filter is not valid.");
    }
  }
  if (state) {
    if (!isTaskState(state)) {
      return jsonError(c, 400, "INVALID_INPUT", "Task state is not valid.");
    }
    states = [state];
  }
  const roomId = c.req.query("room_id");
  if (roomId && !isId(roomId, "room")) {
    return jsonError(c, 400, "INVALID_INPUT", "Room is not valid.");
  }
  const placeholders = states ? states.map(() => "?").join(", ") : "";
  const stateSql = states ? `AND state IN (${placeholders})` : "";
  const historyCutoff = (await historyCutoffIso(c.env, actor.orgId)) ?? null;
  const historySql = historyCutoff
    ? "AND (created_at >= ? OR state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED', 'EXPIRED'))"
    : "";
  const selectCols = wantDetails
    ? `id, title, objective, state, creator_type, creator_id, assignee_id, room_id,
       completion_policy, handoff_count, human_review_required, pause_reason, created_at, updated_at`
    : `id, title, state, assignee_id, room_id, handoff_count, human_review_required, pause_reason, updated_at`;
  let resultRows: TaskListRow[];
  if (actor.w7Role === "guest") {
    const scopedRoomIds = [...new Set(actor.w7RoomScope ?? [])];
    if (scopedRoomIds.length === 0 || (roomId && !scopedRoomIds.includes(roomId))) {
      return c.json({ items: [], next_cursor: null });
    }
    const effectiveRooms = roomId ? [roomId] : scopedRoomIds;
    const roomPlaceholders = effectiveRooms.map(() => "?").join(", ");
    const rows = await c.env.DB.prepare(
      `SELECT ${selectCols}
       FROM tasks
       WHERE org_id = ? AND (? IS NULL OR id > ?) AND room_id IN (${roomPlaceholders}) ${stateSql} ${historySql}
       ORDER BY id ASC LIMIT ?`,
    )
      .bind(
        actor.orgId,
        page.after,
        page.after,
        ...effectiveRooms,
        ...(states ?? []),
        ...(historyCutoff ? [historyCutoff] : []),
        page.limit + 1,
      )
      .all<TaskListRow>();
    resultRows = rows.results;
  } else {
    const rows = await c.env.DB.prepare(
      `SELECT ${selectCols}
       FROM tasks
       WHERE org_id = ? AND (? IS NULL OR id > ?) AND (? IS NULL OR room_id = ?) ${stateSql} ${historySql}
       ORDER BY id ASC LIMIT ?`,
    )
      .bind(
        actor.orgId,
        page.after,
        page.after,
        roomId ?? null,
        roomId ?? null,
        ...(states ?? []),
        ...(historyCutoff ? [historyCutoff] : []),
        page.limit + 1,
      )
      .all<TaskListRow>();
    resultRows = rows.results;
  }
  if (!wantArtifacts && !wantApprovals && !wantDetails) {
    return c.json(pageBody(resultRows, page.limit, (row) => row));
  }
  const sliced = resultRows.slice(0, page.limit);
  const last = sliced[sliced.length - 1];
  const nextCursor = resultRows.length > page.limit && last ? last.id : null;
  const hydrated = await hydrateTaskIncludes(c.env.DB, actor.orgId, sliced, {
    artifacts: wantArtifacts,
    approvals: wantApprovals,
    details: wantDetails,
  });
  return c.json({ items: hydrated, next_cursor: nextCursor });
}

async function createTask(c: Ctx): Promise<Response> {
  return sendTask(c, null);
}

async function taskCommand(c: Ctx): Promise<Response> {
  const taskId = c.req.param("taskId");
  if (!isId(taskId, "task")) {
    return jsonError(c, 404, "NOT_FOUND", "Task was not found.");
  }
  return sendTask(c, taskId);
}

async function compensationReview(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "task.cancel");
  if (!actor.ok) return actor.response;
  const taskId = c.req.param("taskId");
  if (!isId(taskId, "task")) {
    return jsonError(c, 404, "NOT_FOUND", "Task was not found.");
  }
  const body = await readBody(c, []);
  if (!body.ok) return c.json(body.failure.body, body.failure.status as 400);
  return mutate(c, actor.human.userId, `task:${taskId}:compensation-review`, async () => {
    const result = await c.env.TASK.getByName(`tasks:${actor.orgId}`).markCompensationPending({
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.human.userId,
      taskId,
      idempotencyKey: c.req.header("x-idempotency-key") ?? "",
    });
    if (result.decision !== "ALLOW") {
      const status =
        result.reason === "TENANT_BOUNDARY"
          ? 404
          : result.reason === "INVALID_INPUT" || result.reason === "INVALID_TRANSITION"
            ? 400
            : result.reason === "NO_PERMISSION"
              ? 403
              : 409;
      return failure(status, result.reason, "Compensation review was rejected.");
    }
    return {
      status: 200,
      body: {
        task_id: result.taskId ?? taskId,
        state: result.state,
        duplicate: result.duplicate,
        human_review_required: result.humanReviewRequired,
        pause_reason: result.pauseReason,
      },
    };
  });
}

async function sendTask(c: Ctx, taskId: string | null): Promise<Response> {
  const actor = await requireActor(c);
  if (!actor.ok) {
    return actor.response;
  }
  const body = await readBody(
    c,
    taskId
      ? ["command"]
      : ["title", "objective", "room_id", "assignee_id", "depends_on", "completion_policy"],
    taskId ? ["assignee_id", "expected_handoff"] : ["skills_required"],
  );
  if (!body.ok) {
    return c.json(body.failure.body, body.failure.status as 400);
  }
  if (
    !taskId &&
    actor.actorType === "human" &&
    isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")
  ) {
    const targetRoomId = typeof body.value.room_id === "string" ? body.value.room_id : null;
    const w7Rbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      actor.orgId,
      actor.actorId,
      targetRoomId,
      "task.create",
    );
    if (!w7Rbac.allow) {
      return jsonError(
        c,
        403,
        w7Rbac.reason,
        "W7 role policy forbids creating tasks in this room.",
      );
    }
  }
  return mutate(
    c,
    actor.actorId,
    `task:${taskId ?? "create"}`,
    async () => {
      const command = taskId ? body.value.command : "create";
      if (typeof command !== "string" || !TASK_COMMANDS.has(command)) {
        return failure(400, "INVALID_INPUT", "Task command is not valid.");
      }
      if (!taskId && isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
        const w7Eval = await evaluateW7ResourceCreation(c.env, actor.orgId, "tasks");
        if (!w7Eval.allow) {
          return {
            status: w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
            body: {
              ...w7Eval,
              error: {
                code: w7Eval.code,
                message:
                  w7Eval.code === "ORG_ABUSE_LOCKED"
                    ? "Organization billing is locked for abuse."
                    : "Plan limit reached for tasks. Upgrade required.",
                request_id: c.get("requestId"),
              },
            },
          };
        }
      } else if (!taskId && (await isW7OrgAbuseLocked(c.env.DB, actor.orgId))) {
        return failure(403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
      }
      const expectedHandoff = body.value.expected_handoff;
      if (expectedHandoff !== undefined && actor.actorType !== "human")
        return failure(403, "FORBIDDEN", "Only a human may approve this handoff.");
      if (
        expectedHandoff !== undefined &&
        (command !== "approve" || !isHandoffRef(expectedHandoff) || actor.actorType !== "human")
      )
        return failure(
          400,
          "INVALID_INPUT",
          "An exact artifact handoff is only accepted for human approval.",
        );
      const policy = body.value.completion_policy;
      if (
        policy !== undefined &&
        policy !== null &&
        (typeof policy !== "string" || !isTaskCompletionPolicy(policy))
      ) {
        return failure(400, "INVALID_INPUT", "Completion policy is not valid.");
      }
      const depends = body.value.depends_on;
      const dependsOn = Array.isArray(depends)
        ? depends.filter((item): item is string => typeof item === "string")
        : [];
      if (
        depends !== undefined &&
        (!Array.isArray(depends) || dependsOn.length !== depends.length)
      ) {
        return failure(400, "INVALID_INPUT", "Dependencies are not valid.");
      }
      let skillsRequired: string[] = [];
      if (!taskId && body.value.skills_required !== undefined) {
        const parsedSkills = normalizeSkills(body.value.skills_required);
        if (!parsedSkills.ok) {
          return failure(400, "INVALID_INPUT", "skills_required is not valid.");
        }
        skillsRequired = parsedSkills.value;
      }
      if (actor.actorType === "employee") {
        const scope = TASK_SCOPE[command] ?? "";
        const checked = await c.env.AGENT.getByName(`agent:${actor.orgId}:${actor.actorId}`).verify(
          {
            orgId: actor.orgId,
            employeeId: actor.actorId,
            token: actor.token,
            scope,
          },
        );
        if (checked.decision !== "ALLOW") {
          return failure(403, checked.reason, "Task command was rejected.");
        }
      }
      const result = await c.env.TASK.getByName(`tasks:${actor.orgId}`).execute({
        orgId: actor.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        idempotencyKey: c.req.header("x-idempotency-key") ?? "",
        command: command as "create",
        taskId,
        assigneeId: typeof body.value.assignee_id === "string" ? body.value.assignee_id : null,
        title: typeof body.value.title === "string" ? body.value.title : null,
        objective: typeof body.value.objective === "string" ? body.value.objective : null,
        roomId: typeof body.value.room_id === "string" ? body.value.room_id : null,
        dependsOn,
        ...(isHandoffRef(expectedHandoff) ? { expectedHandoff } : {}),
        ...(typeof policy === "string" ? { completionPolicy: policy as TaskCompletionPolicy } : {}),
      });
      if (result.decision !== "ALLOW") {
        const status =
          result.reason === "TENANT_BOUNDARY"
            ? 404
            : result.reason === "INVALID_INPUT" || result.reason === "INVALID_TRANSITION"
              ? 400
              : 403;
        return failure(status, result.reason, "Task command was rejected.");
      }
      let routedEmployeeId: string | null = null;
      if (
        !taskId &&
        !result.duplicate &&
        result.taskId &&
        skillsRequired.length > 0 &&
        typeof body.value.room_id === "string" &&
        !body.value.assignee_id &&
        result.state !== "BLOCKED" &&
        isUltraFlagEnabled(c.env, "AUTONOMOUS_NERVOUS_SYSTEM_ENABLED")
      ) {
        const routed = await routeTaskBySkillsToRoom(c.env, {
          orgId: actor.orgId,
          roomId: body.value.room_id,
          taskId: result.taskId,
          title: typeof body.value.title === "string" ? body.value.title : "",
          objective: typeof body.value.objective === "string" ? body.value.objective : null,
          skillsRequired,
        }).catch(() => ({ routed: false, winner: null, seq: null }));
        if (routed.routed && routed.winner) {
          routedEmployeeId = routed.winner.employee_id;
        }
      }
      return {
        status: result.duplicate ? 200 : 201,
        body: {
          task_id: result.taskId,
          state: result.state,
          duplicate: result.duplicate,
          handoff_count: result.handoffCount,
          human_review_required: result.humanReviewRequired,
          pause_reason: result.pauseReason,
          ...(routedEmployeeId ? { routed_employee_id: routedEmployeeId } : {}),
        },
      };
    },
    !!taskId && body.value.command === "approve",
  );
}

async function task(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "task.read");
  if (!actor.ok) {
    return actor.response;
  }
  const taskId = c.req.param("taskId");
  if (!isId(taskId, "task")) {
    return jsonError(c, 404, "NOT_FOUND", "Task was not found.");
  }
  const row = await c.env.DB.prepare(
    `SELECT id, title, objective, state, creator_type, creator_id, assignee_id, room_id,
            completion_policy, correlation_id, handoff_count, human_review_required, pause_reason,
            version, created_at, updated_at
     FROM tasks WHERE org_id = ? AND id = ?`,
  )
    .bind(actor.orgId, taskId)
    .first<Record<string, string | number | null>>();
  if (!row) {
    return jsonError(c, 404, "NOT_FOUND", "Task was not found.");
  }
  if (actor.w7Role === "guest") {
    const taskRoomId = typeof row.room_id === "string" ? row.room_id : null;
    if (!taskRoomId || !(actor.w7RoomScope ?? []).includes(taskRoomId)) {
      return jsonError(c, 403, "ROOM_SCOPE_DENIED", "W7 role policy forbids access to this task.");
    }
  }
  const dependencies = await c.env.DB.prepare(
    `SELECT depends_on FROM task_dependencies WHERE org_id = ? AND task_id = ? ORDER BY depends_on ASC`,
  )
    .bind(actor.orgId, taskId)
    .all<{ depends_on: string }>();
  const artifactsForTask = await c.env.DB.prepare(
    `SELECT a.id, a.canonical_version, a.creator_type, a.creator_id, v.sha256, v.media_type, v.size, v.filename,
            g.repo_full_name AS github_repo_full_name, g.pr_number AS github_pr_number,
            g.head_sha AS github_head_sha, g.ci_state AS github_ci_state,
            g.review_state AS github_review_state, g.mergeable AS github_mergeable,
            g.lease_check AS github_lease_check, g.violation_paths_json AS github_violation_paths_json
     FROM artifacts a
     JOIN artifact_versions v ON v.org_id = a.org_id AND v.artifact_id = a.id AND v.version = a.canonical_version
     LEFT JOIN artifact_github_state g ON g.artifact_id = a.id
     WHERE a.org_id = ? AND a.task_id = ?
     ORDER BY a.id ASC`,
  )
    .bind(actor.orgId, taskId)
    .all<Record<string, string | number | null>>();
  const reviews = await c.env.DB.prepare(
    `SELECT id, artifact_id, artifact_version, reviewer_type, reviewer_id, result, created_at
     FROM reviews WHERE org_id = ? AND artifact_id IN (
       SELECT id FROM artifacts WHERE org_id = ? AND task_id = ?
     ) ORDER BY created_at ASC LIMIT 50`,
  )
    .bind(actor.orgId, actor.orgId, taskId)
    .all<Record<string, string | number>>();
  const decisions = await c.env.DB.prepare(
    `SELECT id, artifact_id, artifact_version, kind, actor_type, actor_id, decision, reason, created_at
     FROM approvals WHERE org_id = ? AND artifact_id IN (
       SELECT id FROM artifacts WHERE org_id = ? AND task_id = ?
     ) ORDER BY created_at ASC LIMIT 50`,
  )
    .bind(actor.orgId, actor.orgId, taskId)
    .all<Record<string, string | number>>();
  const runs = await c.env.DB.prepare(
    `SELECT id, artifact_id, artifact_version, status, stage, iteration, updated_at
     FROM workflow_runs WHERE org_id = ? AND task_id = ? ORDER BY created_at ASC LIMIT 20`,
  )
    .bind(actor.orgId, taskId)
    .all<Record<string, string | number>>();
  const timeline = await c.env.DB.prepare(
    `SELECT event_id, type, actor_type, actor_id, occurred_at, body
     FROM domain_events WHERE org_id = ? AND subject_id = ?
     ORDER BY seq ASC LIMIT 100`,
  )
    .bind(actor.orgId, taskId)
    .all<{
      event_id: string;
      type: string;
      actor_type: string;
      actor_id: string;
      occurred_at: string;
      body: string;
    }>();
  const planned = await c.env.DB.prepare(
    "SELECT work_kind FROM task_plan_nodes WHERE org_id=? AND task_id=? AND room_id=?",
  )
    .bind(actor.orgId, taskId, row.room_id)
    .first<{ work_kind: WorkKind | null }>();
  const handoff = planned?.work_kind
    ? await c.env.DB.prepare(
        "SELECT artifact_id,artifact_version AS version,sha256,kind,CASE WHEN approved_by IS NULL THEN 'pending' ELSE 'approved' END AS approval FROM typed_task_handoffs WHERE org_id=? AND task_id=? AND room_id=? ORDER BY task_version DESC LIMIT 1",
      )
        .bind(actor.orgId, taskId, row.room_id)
        .first()
    : null;
  return c.json({
    task: {
      ...row,
      ...(planned
        ? {
            work_kind: planned.work_kind ?? "coding",
            artifact_expectation: artifactExpectations[planned.work_kind ?? "coding"],
            typed_handoff_required: planned.work_kind !== null,
            artifact_handoff: handoff,
          }
        : {}),
    },
    dependencies: dependencies.results.map((item) => item.depends_on),
    artifacts: artifactsForTask.results,
    reviews: reviews.results,
    approvals: decisions.results,
    workflows: runs.results,
    timeline: timeline.results.map((event) => ({
      event_id: event.event_id,
      type: event.type,
      actor_type: event.actor_type,
      actor_id: event.actor_id,
      occurred_at: event.occurred_at,
      detail: publicEventBody(event.body),
    })),
  });
}

async function dagGraph(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "task.read");
  if (!actor.ok) return actor.response;
  const org = actor.orgId,
    id = c.req.param("taskId");
  const node = await c.env.DB.prepare(
    "SELECT plan_id,room_id FROM task_plan_nodes WHERE org_id=? AND task_id=?",
  )
    .bind(org, id)
    .first<{ plan_id: string; room_id: string }>();
  if (!node) return jsonError(c, 404, "NOT_FOUND", "Task plan was not found.");
  if (actor.w7Role === "guest" && !(actor.w7RoomScope ?? []).includes(node.room_id)) {
    return jsonError(c, 403, "ROOM_SCOPE_DENIED", "W7 role policy forbids access to this task.");
  }
  const nodes = (
    await c.env.DB.prepare(
      "SELECT t.id,n.node_key AS key,t.title,t.state,t.assignee_id AS assignee FROM task_plan_nodes n JOIN tasks t ON t.org_id=n.org_id AND t.id=n.task_id WHERE n.org_id=? AND n.room_id=? AND n.plan_id=? ORDER BY n.node_key",
    )
      .bind(org, node.room_id, node.plan_id)
      .all()
  ).results;
  const edges = (
    await c.env.DB.prepare(
      'SELECT d.depends_on AS "from",d.task_id AS "to" FROM task_dependencies d JOIN task_plan_nodes n ON n.org_id=d.org_id AND n.task_id=d.task_id JOIN task_plan_nodes p ON p.org_id=n.org_id AND p.task_id=d.depends_on AND p.plan_id=n.plan_id WHERE n.org_id=? AND n.room_id=? AND n.plan_id=? ORDER BY 1,2',
    )
      .bind(org, node.room_id, node.plan_id)
      .all()
  ).results;
  return c.json({ nodes, edges });
}
async function dagCommand(c: Ctx, action: "unblock" | "cancel-subtree"): Promise<Response> {
  const actor = await requireHuman(c, action === "unblock" ? "task.assign" : "task.cancel");
  if (!actor.ok) return actor.response;
  const id = c.req.param("taskId");
  if (!isId(id, "task")) return jsonError(c, 404, "NOT_FOUND", "Task was not found.");
  return mutate(c, actor.human.userId, `dag:${id}:${action}`, async () => {
    const result = await c.env.TASK.getByName(`tasks:${actor.orgId}`).manageDag({
      orgId: actor.orgId,
      userId: actor.human.userId,
      taskId: id,
      action,
      idempotencyKey: c.req.header("x-idempotency-key") ?? "",
    });
    if (result.reason === "ALLOWED") return { status: 200, body: { affected: result.affected } };
    return {
      status: result.reason === "NOT_FOUND" ? 404 : result.reason === "NO_PERMISSION" ? 403 : 409,
      body: {
        error: {
          code: result.reason,
          message: "Task graph change rejected.",
          request_id: c.get("requestId"),
        },
        blocked_by: result.blocked_by ?? [],
      },
    };
  });
}
async function leases(c: Ctx): Promise<Response> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return jsonError(c, 404, "NOT_FOUND", "Organization was not found.");
  }
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "room.read",
    c.req.raw,
  );
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    const status =
      principal.reason === "SESSION_INVALID" || principal.reason === "TOTP_REQUIRED" ? 401 : 403;
    return jsonError(c, status, principal.reason, "Request was rejected.");
  }
  const roomId = c.req.query("room_id");
  if (roomId && !isId(roomId, "room")) {
    return jsonError(c, 400, "INVALID_INPUT", "Room is not valid.");
  }
  const rawRepo = c.req.query("repo");
  const repo = rawRepo ? normalizeRepoSlug(rawRepo) : null;
  if (repo !== null && !isRepoSlug(repo)) {
    return jsonError(c, 400, "INVALID_INPUT", "Repository is not valid.");
  }
  if (principal.actorType === "employee") {
    const result = await c.env.TASK.getByName(`tasks:${orgId}`).listLeases({
      orgId,
      employeeId: principal.actorId,
      roomId,
      repo,
    });
    if (result.decision !== "ALLOW") {
      return jsonError(c, 403, "FORBIDDEN", "Request was rejected.");
    }
    const visible = result.leases.slice(0, 100);
    const employeeIds = [...new Set(visible.map((lease) => lease.employeeId))];
    const employeeNames = new Map<string, string>();
    if (employeeIds.length > 0) {
      const placeholders = employeeIds.map(() => "?").join(", ");
      const names = await c.env.DB.prepare(
        `SELECT id, display_name FROM employees WHERE org_id = ? AND id IN (${placeholders})`,
      )
        .bind(orgId, ...employeeIds)
        .all<{ id: string; display_name: string }>();
      for (const row of names.results) employeeNames.set(row.id, row.display_name);
    }
    return c.json({
      leases: visible.map((lease) => ({
        lease_id: lease.leaseId,
        room_id: lease.roomId,
        task_id: lease.taskId,
        employee_id: lease.employeeId,
        employee_name: employeeNames.get(lease.employeeId) ?? lease.employeeId,
        repo: lease.repo,
        paths: lease.paths,
        status: lease.status,
        acquired_at: lease.acquiredAt,
        expires_at: lease.expiresAt,
      })),
    });
  }
  if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(c.env, orgId, principal.actorId);
    if (!w7Role.active || !w7Role.role || w7Role.role === "billing" || w7Role.role === "guest") {
      return jsonError(c, 403, "NO_PERMISSION", "Request was rejected.");
    }
  }
  const orgWide = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: "human",
    actorId: principal.actorId,
    action: "room.read",
    resourceType: "organization",
    resourceId: orgId,
  });
  if (orgWide.decision !== "ALLOW") {
    return jsonError(c, 403, "FORBIDDEN", "Request was rejected.");
  }
  const now = new Date().toISOString();
  const rows = await c.env.DB.prepare(
    `SELECT l.id, l.room_id, l.task_id, l.employee_id, e.display_name AS employee_name,
            l.repo, l.paths_json, l.status, l.acquired_at, l.expires_at
     FROM leases l
     LEFT JOIN employees e ON e.org_id = l.org_id AND e.id = l.employee_id
     WHERE l.org_id = ? AND l.status = 'active' AND l.expires_at > ?
       AND (? IS NULL OR l.room_id = ?)
       AND (? IS NULL OR l.repo = ?)
     ORDER BY l.expires_at ASC LIMIT 100`,
  )
    .bind(orgId, now, roomId ?? null, roomId ?? null, repo, repo)
    .all<{
      id: string;
      room_id: string | null;
      task_id: string;
      employee_id: string;
      employee_name: string | null;
      repo: string;
      paths_json: string;
      status: string;
      acquired_at: string;
      expires_at: string;
    }>();
  return c.json({
    leases: rows.results.map((row) => {
      let paths: string[] = [];
      try {
        const parsed: unknown = JSON.parse(row.paths_json);
        if (Array.isArray(parsed)) {
          paths = parsed.filter((item): item is string => typeof item === "string");
        }
      } catch {
        paths = [];
      }
      return {
        lease_id: row.id,
        room_id: row.room_id,
        task_id: row.task_id,
        employee_id: row.employee_id,
        employee_name: row.employee_name ?? row.employee_id,
        repo: row.repo,
        paths,
        status: row.status,
        acquired_at: row.acquired_at,
        expires_at: row.expires_at,
      };
    }),
  });
}

async function githubRepos(c: Ctx): Promise<Response> {
  const actor = await requireManagerActor(c);
  if (!actor.ok) {
    return actor.response;
  }
  const rows = await c.env.DB.prepare(
    `SELECT r.repo_full_name, r.installation_id, r.default_branch, r.linked_by, r.created_at,
            CASE WHEN i.revoked_at IS NULL THEN 0 ELSE 1 END AS installation_revoked
     FROM org_repos r
     JOIN github_installations i
       ON i.org_id = r.org_id AND i.installation_id = r.installation_id
     WHERE r.org_id = ?
     ORDER BY r.repo_full_name ASC LIMIT 100`,
  )
    .bind(actor.orgId)
    .all<{
      repo_full_name: string;
      installation_id: string;
      default_branch: string;
      linked_by: string;
      created_at: string;
      installation_revoked: number;
    }>();
  return c.json({ repositories: rows.results });
}

async function linkGithubRepo(c: Ctx, githubClientFactory: GitHubClientFactory): Promise<Response> {
  const actor = await requireManagerActor(c);
  if (!actor.ok) {
    return actor.response;
  }
  const body = await readBody(c, ["installation_id", "repo_full_name"]);
  if (!body.ok) {
    return c.json(body.failure.body, body.failure.status as 400);
  }
  const installationId = body.value.installation_id;
  const rawRepo = body.value.repo_full_name;
  if (
    typeof installationId !== "string" ||
    !/^\d{1,20}$/.test(installationId) ||
    typeof rawRepo !== "string"
  ) {
    return jsonError(c, 400, "INVALID_INPUT", "GitHub repository link is not valid.");
  }
  const repoFullName = normalizeRepoSlug(rawRepo);
  if (!isRepoSlug(repoFullName)) {
    return jsonError(c, 400, "INVALID_INPUT", "Repository must use owner/name format.");
  }
  if (!isGitHubConfigured(c.env)) {
    return jsonError(c, 503, "GITHUB_NOT_CONFIGURED", "GitHub App integration is not configured.");
  }

  return mutate(c, actor.actorId, `github.repo.link:${repoFullName}`, async () => {
    const already = await c.env.DB.prepare(
      "SELECT 1 AS ok FROM org_repos WHERE org_id = ? AND repo_full_name = ?",
    )
      .bind(actor.orgId, repoFullName)
      .first();
    if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
      return failure(403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }
    const useW7Entitlements = isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED");
    if (useW7Entitlements) {
      if (!already) {
        const w7PlanEval = await evaluateW7ResourceCreation(c.env, actor.orgId, "history_days");
        if (!w7PlanEval.allow) {
          return failure(403, w7PlanEval.code, "Organization billing is locked for abuse.");
        }
        const repoLimitMax = W7_REPO_LIMITS[w7PlanEval.current_plan] ?? null;
        if (repoLimitMax !== null) {
          const countRow = await c.env.DB.prepare(
            "SELECT COUNT(*) AS n FROM org_repos WHERE org_id = ?",
          )
            .bind(actor.orgId)
            .first<{ n: number }>();
          const currentRepos = Number(countRow?.n ?? 0);
          if (currentRepos >= repoLimitMax) {
            const recommendedPlan = w7PlanEval.current_plan === "free" ? "pro" : "team";
            return {
              status: 402,
              body: {
                allow: false,
                code: "UPGRADE_REQUIRED",
                current_plan: w7PlanEval.current_plan,
                recommended_plan: recommendedPlan,
                resource: "repos",
                limit: repoLimitMax,
                current_usage: currentRepos,
                upgrade_url: "/app/commercial",
                error: {
                  code: "UPGRADE_REQUIRED",
                  message: "Plan limit reached for repos. Upgrade required.",
                  request_id: c.get("requestId"),
                },
              },
            };
          }
        }
      }
    } else {
      const repoLimit = already ? null : await checkResourceLimit(c.env, actor.orgId, "repos");
      if (repoLimit) return { status: 402, body: denialBody(c.get("requestId"), repoLimit) };
    }
    const installation = await c.env.DB.prepare(
      `SELECT revoked_at FROM github_installations WHERE org_id = ? AND installation_id = ?`,
    )
      .bind(actor.orgId, installationId)
      .first<{ revoked_at: string | null }>();
    if (!installation || installation.revoked_at) {
      return failure(
        404,
        "GITHUB_INSTALLATION_NOT_AVAILABLE",
        "GitHub installation is not available.",
      );
    }

    try {
      const [owner, name] = repoFullName.split("/");
      const response = await githubClientFactory(c.env).request(
        installationId,
        `/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(name ?? "")}`,
      );
      if (!response.ok) {
        if (response.status === 403 || response.status === 404) {
          return failure(
            403,
            "GITHUB_REPO_ACCESS_DENIED",
            "The GitHub App installation cannot access this repository.",
          );
        }
        if (response.status === 401) {
          return failure(503, "GITHUB_APP_AUTH_FAILED", "GitHub App authentication failed.");
        }
        return failure(502, "GITHUB_API_ERROR", "GitHub repository verification failed.");
      }

      let details: unknown;
      try {
        details = await response.json();
      } catch {
        return failure(502, "GITHUB_API_ERROR", "GitHub repository response was invalid.");
      }
      if (!details || typeof details !== "object" || Array.isArray(details)) {
        return failure(502, "GITHUB_API_ERROR", "GitHub repository response was invalid.");
      }
      const record = details as Record<string, unknown>;
      const verifiedRepo =
        typeof record.full_name === "string" ? normalizeRepoSlug(record.full_name) : "";
      const defaultBranch = record.default_branch;
      if (
        !isRepoSlug(verifiedRepo) ||
        verifiedRepo !== repoFullName ||
        typeof defaultBranch !== "string" ||
        !defaultBranch ||
        defaultBranch !== defaultBranch.trim() ||
        defaultBranch.length > 255 ||
        Array.from(defaultBranch).some((character) => {
          const code = character.charCodeAt(0);
          return code < 0x20 || code === 0x7f;
        })
      ) {
        return failure(502, "GITHUB_API_ERROR", "GitHub repository response was invalid.");
      }

      const now = new Date().toISOString();
      const eventId = createId("evt");
      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO org_repos
             (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(org_id, repo_full_name) DO UPDATE SET
             installation_id = excluded.installation_id,
             default_branch = excluded.default_branch,
             linked_by = excluded.linked_by,
             created_at = excluded.created_at`,
        ).bind(actor.orgId, repoFullName, installationId, defaultBranch, actor.actorId, now),
        c.env.DB.prepare(
          `INSERT INTO github_audit_events
             (event_id, org_id, actor_type, actor_id, action, repo_full_name, installation_id, occurred_at)
           VALUES (?, ?, ?, ?, 'repo.linked', ?, ?, ?)`,
        ).bind(
          eventId,
          actor.orgId,
          actor.actorType,
          actor.actorId,
          repoFullName,
          installationId,
          now,
        ),
      ]);
      if (!already && !useW7Entitlements && enforcementEnabled(c.env)) {
        const ent = await resolveEntitlement(c.env, actor.orgId);
        const limit = effectiveLimit(ent, "repos");
        if (limit !== null) {
          const countRow = await c.env.DB.prepare(
            "SELECT COUNT(*) AS n FROM org_repos WHERE org_id = ?",
          )
            .bind(actor.orgId)
            .first<{ n: number }>();
          if (Number(countRow?.n ?? 0) > limit) {
            await c.env.DB.prepare("DELETE FROM org_repos WHERE org_id = ? AND repo_full_name = ?")
              .bind(actor.orgId, repoFullName)
              .run();
            return {
              status: 402,
              body: denialBody(c.get("requestId"), {
                code: "PLAN_LIMIT_REACHED",
                resource: "repos",
                plan_code: ent.plan_code,
                limit,
                used: limit,
              }),
            };
          }
        }
      }
      return {
        status: 201,
        body: {
          repo_full_name: repoFullName,
          installation_id: installationId,
          default_branch: defaultBranch,
          linked_by: actor.actorId,
          created_at: now,
        },
      };
    } catch (error) {
      if (error instanceof GitHubClientError) {
        const status = error.code === "GITHUB_NOT_CONFIGURED" ? 503 : 502;
        const message =
          error.code === "GITHUB_NOT_CONFIGURED"
            ? "GitHub App integration is not configured."
            : "GitHub repository verification failed.";
        return failure(status, error.code, message);
      }
      throw error;
    }
  });
}

async function unlinkGithubRepo(c: Ctx): Promise<Response> {
  const actor = await requireManagerActor(c);
  if (!actor.ok) {
    return actor.response;
  }
  const body = await readBody(c, ["repo_full_name"]);
  if (!body.ok) {
    return c.json(body.failure.body, body.failure.status as 400);
  }
  const rawRepo = body.value.repo_full_name;
  if (typeof rawRepo !== "string") {
    return jsonError(c, 400, "INVALID_INPUT", "Repository is not valid.");
  }
  const repoFullName = normalizeRepoSlug(rawRepo);
  if (!isRepoSlug(repoFullName)) {
    return jsonError(c, 400, "INVALID_INPUT", "Repository must use owner/name format.");
  }

  return mutate(c, actor.actorId, `github.repo.unlink:${repoFullName}`, async () => {
    const now = new Date().toISOString();
    const results = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO github_audit_events
           (event_id, org_id, actor_type, actor_id, action, repo_full_name, installation_id, occurred_at)
         SELECT ?, r.org_id, ?, ?, 'repo.unlinked', r.repo_full_name, r.installation_id, ?
         FROM org_repos r WHERE r.org_id = ? AND r.repo_full_name = ?`,
      ).bind(createId("evt"), actor.actorType, actor.actorId, now, actor.orgId, repoFullName),
      c.env.DB.prepare(`DELETE FROM org_repos WHERE org_id = ? AND repo_full_name = ?`).bind(
        actor.orgId,
        repoFullName,
      ),
    ]);
    if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1) {
      return failure(404, "NOT_FOUND", "Linked repository was not found.");
    }
    return { status: 200, body: { repo_full_name: repoFullName, unlinked: true } };
  });
}

async function artifacts(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "artifact.read");
  if (!actor.ok) {
    return actor.response;
  }
  const page = readPage(c, "art");
  if (!page.ok) {
    return page.response;
  }
  if (actor.w7Role === "guest") {
    const scopedRoomIds = [...new Set(actor.w7RoomScope ?? [])];
    if (scopedRoomIds.length === 0) {
      return c.json({ items: [], next_cursor: null });
    }
    const scopePlaceholders = scopedRoomIds.map(() => "?").join(", ");
    const rows = await c.env.DB.prepare(
      `SELECT a.id, a.room_id, a.task_id, a.creator_type, a.creator_id, a.canonical_version, a.updated_at,
              v.sha256, v.media_type, v.size, v.filename
       FROM artifacts a
       JOIN artifact_versions v
         ON v.org_id = a.org_id AND v.artifact_id = a.id AND v.version = a.canonical_version
       WHERE a.org_id = ? AND a.room_id IN (${scopePlaceholders}) AND (? IS NULL OR a.id > ?)
       ORDER BY a.id ASC LIMIT ?`,
    )
      .bind(actor.orgId, ...scopedRoomIds, page.after, page.after, page.limit + 1)
      .all<Record<string, string | number | null>>();
    return c.json(pageBody(rows.results, page.limit, (row) => row));
  }
  const rows = await c.env.DB.prepare(
    `SELECT a.id, a.room_id, a.task_id, a.creator_type, a.creator_id, a.canonical_version, a.updated_at,
            v.sha256, v.media_type, v.size, v.filename
     FROM artifacts a
     JOIN artifact_versions v
       ON v.org_id = a.org_id AND v.artifact_id = a.id AND v.version = a.canonical_version
     WHERE a.org_id = ? AND (? IS NULL OR a.id > ?)
     ORDER BY a.id ASC LIMIT ?`,
  )
    .bind(actor.orgId, page.after, page.after, page.limit + 1)
    .all<Record<string, string | number | null>>();
  return c.json(pageBody(rows.results, page.limit, (row) => row));
}

async function approvals(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "security.audit");
  if (!actor.ok) {
    return actor.response;
  }
  const pending = await c.env.DB.prepare(
    `SELECT id, task_id, artifact_id, artifact_version, status, stage, iteration, updated_at
     FROM workflow_runs WHERE org_id = ? AND status = 'waiting_for_approval'
     ORDER BY updated_at ASC LIMIT 50`,
  )
    .bind(actor.orgId)
    .all<Record<string, string | number>>();
  const reviews = await c.env.DB.prepare(
    `SELECT id, artifact_id, artifact_version, reviewer_type, reviewer_id, result, created_at
     FROM reviews WHERE org_id = ? ORDER BY created_at DESC LIMIT 50`,
  )
    .bind(actor.orgId)
    .all<Record<string, string | number>>();
  const decisions = await c.env.DB.prepare(
    `SELECT id, artifact_id, artifact_version, kind, actor_type, actor_id, decision, reason, created_at
     FROM approvals WHERE org_id = ? ORDER BY created_at DESC LIMIT 50`,
  )
    .bind(actor.orgId)
    .all<Record<string, string | number>>();
  return c.json({
    pending_workflows: pending.results,
    reviews: reviews.results,
    approvals: decisions.results,
  });
}

async function workflows(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "task.read");
  if (!actor.ok) {
    return actor.response;
  }
  const rows = await c.env.DB.prepare(
    `SELECT id, task_id, artifact_id, artifact_version, status, stage, iteration, created_at, updated_at
     FROM workflow_runs WHERE org_id = ? ORDER BY updated_at DESC LIMIT 50`,
  )
    .bind(actor.orgId)
    .all<Record<string, string | number>>();
  return c.json({ workflows: rows.results });
}

async function audit(c: Ctx): Promise<Response> {
  const actor = await requireHuman(c, "security.audit");
  if (!actor.ok) {
    return actor.response;
  }
  const auditFeature = await checkW7FeatureGate(c, actor.orgId, "audit_log");
  if (auditFeature) {
    return auditFeature;
  }
  const page = readPage(c, "evt");
  if (!page.ok) {
    return page.response;
  }
  let cutoff = "";
  if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
    const historyDays = await resolveW7HistoryDays(c.env, actor.orgId);
    if (historyDays !== null) {
      cutoff = new Date(Date.now() - historyDays * 86_400_000).toISOString();
    }
  } else if (enforcementEnabled(c.env)) {
    cutoff = new Date(
      Date.now() - (await resolveEntitlement(c.env, actor.orgId)).limits.history_days * 86_400_000,
    ).toISOString();
  }
  const rows = await c.env.DB.prepare(
    `SELECT event_id, type, actor_type, actor_id, subject_type, subject_id, seq, occurred_at,
            authorization_decision, policy_version
     FROM audit_events
     WHERE org_id = ? AND (? IS NULL OR event_id > ?) AND occurred_at >= ?
     ORDER BY event_id ASC LIMIT ?`,
  )
    .bind(actor.orgId, page.after, page.after, cutoff, page.limit + 1)
    .all<Record<string, string | number | null>>();
  const sessions = await c.env.DB.prepare(
    `SELECT id, session_id, user_id, action, method, recorded_at
     FROM human_session_audit WHERE org_id = ? AND recorded_at >= ? ORDER BY recorded_at DESC LIMIT 20`,
  )
    .bind(actor.orgId, cutoff)
    .all<{
      id: string;
      session_id: string;
      user_id: string;
      action: string;
      method: string;
      recorded_at: string;
    }>();
  const paged = pageBody(rows.results, page.limit, (row) => row);
  const githubActions = await c.env.DB.prepare(
    `SELECT event_id, actor_type, actor_id, action, repo_full_name, installation_id, occurred_at
     FROM github_audit_events WHERE org_id = ? AND occurred_at >= ?
     ORDER BY occurred_at DESC, event_id DESC LIMIT 50`,
  )
    .bind(actor.orgId, cutoff)
    .all<{
      event_id: string;
      actor_type: string;
      actor_id: string;
      action: string;
      repo_full_name: string;
      installation_id: string | null;
      occurred_at: string;
    }>();
  const githubMerges = await c.env.DB.prepare(
    `SELECT event_id, artifact_id, task_id, repo_full_name, pr_number, head_sha,
            actor_type, actor_id, occurred_at
     FROM github_merge_events WHERE org_id = ? AND occurred_at >= ?
     ORDER BY occurred_at DESC, event_id DESC LIMIT 50`,
  )
    .bind(actor.orgId, cutoff)
    .all<Record<string, string | number>>();
  return c.json({
    ...paged,
    session_audit: sessions.results,
    github_repo_actions: githubActions.results,
    github_merges: githubMerges.results,
  });
}

async function requireActor(
  c: Ctx,
): Promise<
  | { ok: true; orgId: string; actorType: "human" | "employee"; actorId: string; token: string }
  | { ok: false; response: Response }
> {
  const header = c.req.header("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (/^hum_[0-9a-f]{64}$/.test(token)) {
    const human = await requireHuman(c, null);
    if (!human.ok) {
      return human;
    }
    return {
      ok: true,
      orgId: human.orgId,
      actorType: "human",
      actorId: human.human.userId,
      token,
    };
  }
  const orgId = c.req.param("orgId");
  const employeeId = c.req.header("x-employee-id") ?? "";
  if (!isId(orgId, "org") || !isId(employeeId, "emp") || !/^[0-9a-f]{64}$/.test(token)) {
    return { ok: false, response: jsonError(c, 401, "SESSION_INVALID", "Session is not valid.") };
  }
  const verified = await c.env.AGENT.getByName(`agent:${orgId}:${employeeId}`).verify({
    orgId,
    employeeId,
    token,
    scope: "",
  });
  if (verified.decision !== "ALLOW") {
    return { ok: false, response: jsonError(c, 401, "SESSION_INVALID", "Session is not valid.") };
  }
  return { ok: true, orgId, actorType: "employee", actorId: employeeId, token };
}

async function requireManagerActor(
  c: Ctx,
): Promise<
  | { ok: true; orgId: string; actorType: "human" | "employee"; actorId: string; token: string }
  | { ok: false; response: Response }
> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: jsonError(c, 404, "NOT_FOUND", "Organization was not found.") };
  }
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "organization.policy.manage",
    c.req.raw,
  );
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "SESSION_INVALID" || principal.reason === "TOTP_REQUIRED") {
      return {
        ok: false,
        response: jsonError(
          c,
          401,
          principal.reason,
          principal.reason === "TOTP_REQUIRED"
            ? "Two-factor TOTP verification is required for this session."
            : "Session is not valid.",
        ),
      };
    }
    return {
      ok: false,
      response: jsonError(c, 403, "FORBIDDEN", "Manager access is required."),
    };
  }
  if (principal.actorType === "human" && isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(c.env, orgId, principal.actorId);
    if (!w7Role.active || (w7Role.role !== "owner" && w7Role.role !== "admin")) {
      return {
        ok: false,
        response: jsonError(c, 403, "NO_PERMISSION", "Manager access is required."),
      };
    }
  }
  const authority = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: principal.actorType,
    actorId: principal.actorId,
    action: "organization.policy.manage",
    resourceType: "organization",
    resourceId: orgId,
  });
  if (authority.decision !== "ALLOW") {
    return {
      ok: false,
      response: jsonError(
        c,
        authority.reason === "TENANT_BOUNDARY" ? 404 : 403,
        authority.reason,
        "Manager access is required.",
      ),
    };
  }
  const header = c.req.header("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  return { ok: true, orgId, actorType: principal.actorType, actorId: principal.actorId, token };
}

async function closeEmployeeSockets(
  env: Env,
  orgId: string,
  employeeId: string,
  reason: string,
  sessionId?: string,
): Promise<void> {
  const rooms = await env.DB.prepare(
    `SELECT room_id FROM room_memberships WHERE org_id = ? AND employee_id = ? AND status = 'active' LIMIT 200`,
  )
    .bind(orgId, employeeId)
    .all<{ room_id: string }>()
    .catch(() => ({ results: [] as { room_id: string }[] }));
  await Promise.allSettled([
    ...(!sessionId
      ? [
          env.AGENT.getByName(`agent:${orgId}:${employeeId}`).revokeAllSockets({
            orgId,
            employeeId,
            reason,
          }),
        ]
      : []),
    ...rooms.results.map((r) =>
      env.ROOM.getByName(`room:${orgId}:${r.room_id}`).revokeActorSockets({
        orgId,
        roomId: r.room_id,
        actorType: "employee",
        actorId: employeeId,
        ...(sessionId ? { sessionId } : {}),
        reason,
      }),
    ),
  ]);
}

export async function requireHuman(
  c: Ctx,
  permission: string | null,
): Promise<
  | {
      ok: true;
      human: HumanActor;
      orgId: string;
      w7Role?: W7HumanRole | null;
      w7RoomScope?: string[];
    }
  | { ok: false; response: Response }
> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: jsonError(c, 404, "NOT_FOUND", "Organization was not found.") };
  }
  const header = c.req.header("authorization") ?? "";
  let userId: string;
  let sessionId: string;
  let authMode: "bearer" | "cookie" = "bearer";
  if (!header.trim() && c.req.header("cookie")) {
    const cookiePrincipal = await resolveHttpPrincipalDetails(
      c.env,
      orgId,
      undefined,
      undefined,
      "",
      {
        cookieHeader: c.req.header("cookie"),
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf"),
        origin: c.req.header("origin"),
        referer: c.req.header("referer"),
        request: c.req.raw,
      },
    );
    if (
      cookiePrincipal.decision !== "ALLOW" ||
      cookiePrincipal.actorType !== "human" ||
      !cookiePrincipal.actorId ||
      !cookiePrincipal.tokenRecordId
    ) {
      return {
        ok: false,
        response:
          cookiePrincipal.reason === "CSRF_INVALID"
            ? jsonError(c, 403, "CSRF_INVALID", "Valid CSRF double-submit token is required.")
            : cookiePrincipal.reason === "TOTP_REQUIRED"
              ? jsonError(
                  c,
                  401,
                  "TOTP_REQUIRED",
                  "Two-factor TOTP verification is required for this session.",
                )
              : jsonError(c, 401, "SESSION_INVALID", "Session is not valid."),
      };
    }
    userId = cookiePrincipal.actorId;
    sessionId = cookiePrincipal.tokenRecordId;
    authMode = "cookie";
  } else {
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!/^hum_[0-9a-f]{64}$/.test(token)) {
      return { ok: false, response: jsonError(c, 401, "SESSION_INVALID", "Session is not valid.") };
    }
    const verified = await c.env.ORGANIZATION.getByName(`org:${orgId}`).verifyHumanSession({
      orgId,
      token,
    });
    if (verified.decision !== "ALLOW" || !verified.userId || !verified.sessionId) {
      return { ok: false, response: jsonError(c, 401, "SESSION_INVALID", "Session is not valid.") };
    }
    userId = verified.userId;
    sessionId = verified.sessionId;
  }
  const human: HumanActor =
    authMode === "cookie" ? { userId, sessionId, authMode } : { userId, sessionId };
  let resolvedW7Role: W7HumanRole | null = null;
  let resolvedW7RoomScope: string[] | undefined;
  if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(c.env, orgId, userId);
    if (!w7Role.active || !w7Role.role) {
      return {
        ok: false,
        response: jsonError(c, 403, "NO_PERMISSION", "Request was rejected."),
      };
    }
    if (w7Role.role === "billing") {
      return {
        ok: false,
        response: jsonError(
          c,
          403,
          "NO_PERMISSION",
          "Billing role does not have control-plane access.",
        ),
      };
    }
    resolvedW7Role = w7Role.role;
    resolvedW7RoomScope = w7Role.roomScope;
    if (w7Role.role === "guest") {
      const roomId = c.req.param("roomId");
      if (roomId !== undefined) {
        if (!isId(roomId, "room")) {
          return { ok: false, response: jsonError(c, 404, "NOT_FOUND", "Room was not found.") };
        }
        const w7Rbac = await enforceW7RoomRbacIfEnabled(
          c.env,
          orgId,
          userId,
          roomId,
          permission ?? "room.read",
        );
        if (!w7Rbac.allow) {
          return {
            ok: false,
            response: jsonError(
              c,
              403,
              w7Rbac.reason,
              "W7 role policy forbids access to this room.",
            ),
          };
        }
        return {
          ok: true,
          orgId,
          human,
          w7Role: "guest",
          w7RoomScope: w7Role.roomScope,
        };
      }
      const method = c.req.method.toUpperCase();
      const path = c.req.path;
      const guestAllowedNonRoomRoute =
        (method === "GET" && /^\/orgs\/[^/]+\/(me|rooms|tasks|artifacts)$/.test(path)) ||
        (method === "GET" && /^\/orgs\/[^/]+\/tasks\/[^/]+(\/graph)?$/.test(path)) ||
        (method === "POST" && /^\/orgs\/[^/]+\/tasks$/.test(path));
      if (!guestAllowedNonRoomRoute) {
        return {
          ok: false,
          response: jsonError(
            c,
            403,
            "NO_PERMISSION",
            "Guest role is restricted to scoped room endpoints.",
          ),
        };
      }
      return {
        ok: true,
        orgId,
        human,
        w7Role: "guest",
        w7RoomScope: w7Role.roomScope,
      };
    }
  }
  if (permission) {
    const decision = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
      orgId,
      actorType: "human",
      actorId: userId,
      action: permission,
      resourceType: "organization",
      resourceId: orgId,
    });
    if (decision.decision === "DENY") {
      const status = decision.reason === "TENANT_BOUNDARY" ? 404 : 403;
      return {
        ok: false,
        response: jsonError(c, status, decision.reason, "Request was rejected."),
      };
    }
  }
  return {
    ok: true,
    orgId,
    human,
    ...(resolvedW7Role ? { w7Role: resolvedW7Role, w7RoomScope: resolvedW7RoomScope } : {}),
  };
}

async function mutate(
  c: Ctx,
  actorId: string,
  scope: string,
  run: () => Promise<{ status: number; body: unknown }>,
  useTaskApprovalReplay = false,
): Promise<Response> {
  const orgId = c.req.param("orgId");
  const key = c.req.header("x-idempotency-key") ?? "";
  if (!KEY.test(key)) {
    return jsonError(c, 400, "INVALID_INPUT", "Idempotency key is not valid.");
  }
  const stub = c.env.ORGANIZATION.getByName(`org:${orgId}`);
  const charged = await stub.chargeControlPlane({ orgId, actorId });
  if (charged.decision === "DENY") {
    const status = charged.reason === "THROTTLED" ? 429 : 404;
    return jsonError(c, status, charged.reason, "Request was rejected.");
  }
  // Do not replay an approval before TaskDO checks the exact artifact and current authority.
  if (useTaskApprovalReplay) {
    const result = await run();
    return c.json(result.body, result.status as 200);
  }
  const claim = await stub.claimControlReplay({ orgId, actorId, key, scope });
  if (claim.state === "replay" && claim.body) {
    const stored = JSON.parse(claim.body) as { status: number; body: unknown };
    return c.json(stored.body, stored.status as 200);
  }
  if (claim.state === "pending") {
    return jsonError(c, 409, "IDEMPOTENCY_PENDING", "This request is already in progress.");
  }
  if (claim.state === "conflict") {
    return jsonError(c, 409, "IDEMPOTENCY_CONFLICT", "Idempotency key was reused.");
  }
  try {
    const result = await run();
    const encoded = JSON.stringify({ status: result.status, body: result.body });
    if (encoded.length > MAX_BODY) {
      await stub.abortControlReplay({ orgId, actorId, key });
      return c.json(
        { error: { code: "INTERNAL", message: "Request failed.", request_id: c.get("requestId") } },
        500,
      );
    }
    if (result.status >= 500) {
      await stub.abortControlReplay({ orgId, actorId, key });
    } else {
      await stub.finishControlReplay({ orgId, actorId, key, scope, body: encoded });
    }
    return c.json(result.body, result.status as 200);
  } catch (error) {
    await stub.abortControlReplay({ orgId, actorId, key });
    throw error;
  }
}

async function readBody(
  c: Ctx,
  keys: string[],
  optionalKeys: string[] = [],
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; failure: { status: number; body: unknown } }
> {
  const declared = c.req.header("content-length");
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY)) {
    return { ok: false, failure: failure(400, "INVALID_INPUT", "Request body is not valid.") };
  }
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return { ok: false, failure: failure(400, "INVALID_INPUT", "Request body is not valid.") };
  }
  if (text.length > MAX_BODY) {
    return { ok: false, failure: failure(400, "INVALID_INPUT", "Request body is not valid.") };
  }
  let value: unknown = {};
  if (text.length > 0) {
    try {
      value = JSON.parse(text);
    } catch {
      return { ok: false, failure: failure(400, "INVALID_INPUT", "Request body is not valid.") };
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, failure: failure(400, "INVALID_INPUT", "Request body is not valid.") };
  }
  const record = value as Record<string, unknown>;
  const present = Object.keys(record);
  if (
    present.some((k) => !keys.includes(k) && !optionalKeys.includes(k)) ||
    keys.some((key) => !present.includes(key))
  ) {
    return { ok: false, failure: failure(400, "INVALID_INPUT", "Request body is not valid.") };
  }
  return { ok: true, value: record };
}

function readPage(
  c: Ctx,
  prefix: "emp" | "room" | "task" | "art" | "evt",
): { ok: true; limit: number; after: string | null } | { ok: false; response: Response } {
  const raw = c.req.query("limit") ?? "25";
  if (!/^\d+$/.test(raw)) {
    return { ok: false, response: jsonError(c, 400, "INVALID_INPUT", "Page size is not valid.") };
  }
  const limit = Number(raw);
  if (limit < 1 || limit > 50) {
    return { ok: false, response: jsonError(c, 400, "INVALID_INPUT", "Page size is not valid.") };
  }
  const after = c.req.query("after");
  if (after !== undefined && !isId(after, prefix)) {
    return { ok: false, response: jsonError(c, 400, "INVALID_INPUT", "Page cursor is not valid.") };
  }
  return { ok: true, limit, after: after ?? null };
}

function pageBody<T extends { id?: string; event_id?: string }>(
  rows: T[],
  limit: number,
  map: (row: T) => unknown,
): { items: unknown[]; next_cursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const cursor = rows.length > limit && last ? (last.id ?? last.event_id ?? null) : null;
  return { items: page.map(map), next_cursor: cursor };
}

function publicEventBody(raw: string): Record<string, string | number> {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return {};
    }
    const detail: Record<string, string | number> = {};
    for (const [key, item] of Object.entries(value)) {
      if (!EVENT_KEYS.has(key)) {
        continue;
      }
      if (typeof item === "string" && item.length <= 120) {
        detail[key] = item;
      } else if (typeof item === "number" && Number.isFinite(item)) {
        detail[key] = item;
      }
    }
    return detail;
  } catch {
    return {};
  }
}

function failure(status: number, code: string, message: string): { status: number; body: unknown } {
  return { status, body: { error: { code, message } } };
}

function jsonError(c: Ctx, status: ErrorStatus, code: string, message: string): Response {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function domainCode(error: unknown): string {
  return error instanceof DomainError ? error.code : "INTERNAL";
}

function domainStatus(error: unknown): number {
  if (!(error instanceof DomainError)) {
    return 500;
  }
  if (error.code === "NOT_FOUND") {
    return 404;
  }
  if (error.code === "CONFLICT") {
    return 409;
  }
  return 400;
}
