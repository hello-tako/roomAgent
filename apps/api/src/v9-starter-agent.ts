import { FoundationStore } from "@ai-company/db";
import { isId, redactSecrets } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { resolveHttpPrincipal } from "./http-principal";
import { makeG2Id } from "./push-queue";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { recordServerUsageMeters } from "./w7-metering-billing";
import * as w7TeamEnterpriseGrowth from "./w7-team-enterprise-growth";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export const FREE_STARTER_MONTHLY_RUNS = 50;
export const STARTER_AGENT_SLUG = "kumiro-cloud-starter";
export const STARTER_AGENT_DISPLAY_NAME = "Kumiro Starter Agent";
export const STARTER_AGENT_ROLE_CODE = "assistant";
const PRO_MONTHLY_RUN_CAP = 1_000;
const TEAM_MONTHLY_RUN_CAP_PER_SEAT = 5_000;
const DAY_MS = 86_400_000;
const GRACE_DAYS = 7;

export type CloudWorktreePlanTier = "free" | "pro" | "team";

export interface CloudWorktreeEntitlement {
  allowed: boolean;
  planTier: CloudWorktreePlanTier;
  starterFreeRunsLimit: number;
  reason?: string;
}

interface StarterBindingRow {
  org_id: string;
  room_id: string;
  employee_id: string;
  starter_slug: string;
  monthly_free_runs_limit: number;
  status: "active" | "paused" | "revoked";
  activated_by: string;
  created_at: string;
  updated_at: string;
}

const TIER_RANK: Record<CloudWorktreePlanTier, number> = {
  free: 0,
  pro: 1,
  team: 2,
};

async function checkOrgAbuseLocked(db: D1Database, orgId: string): Promise<boolean> {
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

async function resolveOrgTierAndSeats(
  db: D1Database,
  orgId: string,
  now = new Date(),
): Promise<{ planTier: CloudWorktreePlanTier; seats: number }> {
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  let bestTier: CloudWorktreePlanTier = "free";
  let bestSeats = 1;

  const v2Row = await db
    .prepare(
      `SELECT plan_code, status, seat_quantity, trial_ends_at, current_period_end, cancel_at_period_end
       FROM w7_billing_subscriptions_v2
       WHERE org_id = ?
       LIMIT 1`,
    )
    .bind(orgId)
    .first<{
      plan_code: string;
      status: string;
      seat_quantity: number | null;
      trial_ends_at: string | null;
      current_period_end: string | null;
      cancel_at_period_end: number | null;
    }>()
    .catch(() => null);

  if (v2Row && v2Row.plan_code !== "free") {
    const tier: CloudWorktreePlanTier | null =
      v2Row.plan_code === "pro"
        ? "pro"
        : v2Row.plan_code === "team" ||
            v2Row.plan_code === "business" ||
            v2Row.plan_code === "enterprise"
          ? "team"
          : null;
    if (tier) {
      let valid = false;
      if (v2Row.status === "trialing") {
        if (!v2Row.trial_ends_at) {
          valid = true;
        } else {
          const trialEndMs = Date.parse(v2Row.trial_ends_at);
          valid = Number.isFinite(trialEndMs) ? trialEndMs > nowMs : v2Row.trial_ends_at > nowIso;
        }
      } else if (v2Row.status === "active") {
        if (!v2Row.current_period_end) {
          valid = true;
        } else {
          const periodEndMs = Date.parse(v2Row.current_period_end);
          if (!Number.isFinite(periodEndMs)) {
            valid = true;
          } else if (v2Row.cancel_at_period_end === 1) {
            valid = nowMs <= periodEndMs;
          } else {
            valid = nowMs <= periodEndMs + GRACE_DAYS * DAY_MS;
          }
        }
      }
      if (valid) {
        bestTier = tier;
        bestSeats = tier === "team" ? Math.max(1, Number(v2Row.seat_quantity) || 1) : 1;
      }
    }
  }

  const v1Rows = await db
    .prepare(
      `SELECT plan_code, provider_status, entitlement_status, seats, current_period_end
       FROM billing_subscriptions
       WHERE org_id = ? AND entitlement_status = 'active'`,
    )
    .bind(orgId)
    .all<{
      plan_code: string;
      provider_status: string;
      entitlement_status: string;
      seats: number | null;
      current_period_end: string | null;
    }>()
    .catch(() => ({
      results: [] as Array<{
        plan_code: string;
        provider_status: string;
        entitlement_status: string;
        seats: number | null;
        current_period_end: string | null;
      }>,
    }));

  for (const row of v1Rows.results ?? []) {
    const code = (row.plan_code ?? "").toLowerCase();
    const tier: CloudWorktreePlanTier | null = code.startsWith("team")
      ? "team"
      : code.startsWith("pro")
        ? "pro"
        : null;
    if (!tier) continue;
    const provStatus = (row.provider_status ?? "").toLowerCase();
    if (provStatus === "cancelled" || provStatus === "revoked" || provStatus === "expired") {
      continue;
    }
    if (row.current_period_end) {
      const endMs = Date.parse(row.current_period_end);
      if (Number.isFinite(endMs) && endMs + 48 * 3_600_000 < nowMs) {
        continue;
      }
    }
    const seats = tier === "team" ? Math.max(1, Number(row.seats) || 1) : 1;
    if (TIER_RANK[tier] > TIER_RANK[bestTier] || (tier === bestTier && seats > bestSeats)) {
      bestTier = tier;
      bestSeats = seats;
    }
  }

  return { planTier: bestTier, seats: bestSeats };
}

/**
 * Evaluates whether an organization is entitled to run Cloud Worktree Containers.
 * Free orgs include the Cloud Starter Agent (50 runs/mo) while Cloud Worktree Containers
 * require an active or 14-day trialing Pro ($8/mo or $80/yr) or Team ($20/seat/mo or $200/seat/yr) plan.
 */
export async function evaluateCloudWorktreeEntitlement(
  db: D1Database,
  orgId: string,
): Promise<CloudWorktreeEntitlement> {
  const [{ planTier }, locked] = await Promise.all([
    resolveOrgTierAndSeats(db, orgId),
    checkOrgAbuseLocked(db, orgId),
  ]);
  if (locked) {
    return {
      allowed: false,
      planTier,
      starterFreeRunsLimit: FREE_STARTER_MONTHLY_RUNS,
      reason: "ORG_ABUSE_LOCKED",
    };
  }
  if (planTier === "free") {
    return {
      allowed: false,
      planTier: "free",
      starterFreeRunsLimit: FREE_STARTER_MONTHLY_RUNS,
      reason: "PLAN_UPGRADE_REQUIRED",
    };
  }
  return {
    allowed: true,
    planTier,
    starterFreeRunsLimit: FREE_STARTER_MONTHLY_RUNS,
  };
}

function computeEffectiveStarterCap(
  planTier: CloudWorktreePlanTier,
  seats: number,
  freeLimit: number,
): number {
  if (planTier === "team") {
    return TEAM_MONTHLY_RUN_CAP_PER_SEAT * Math.max(1, seats);
  }
  if (planTier === "pro") {
    return PRO_MONTHLY_RUN_CAP;
  }
  return freeLimit;
}

function computeRemainingStarterRuns(
  planTier: CloudWorktreePlanTier,
  seats: number,
  freeLimit: number,
  usedRuns: number,
): number {
  return Math.max(0, computeEffectiveStarterCap(planTier, seats, freeLimit) - usedRuns);
}

async function countStarterMonthlyRuns(
  db: D1Database,
  orgId: string,
  employeeId: string,
  periodKey: string,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM hosted_runner_runs
       WHERE org_id = ?
         AND employee_id = ?
         AND period_key = ?
         AND status IN ('running', 'completed', 'failed')`,
    )
    .bind(orgId, employeeId, periodKey)
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

function buildStarterWelcomeReply(
  prompt: string,
  roomName: string,
  remainingAfter: number,
  freeLimit: number,
  planTier: CloudWorktreePlanTier,
): string {
  const cleanPrompt = redactSecrets(prompt.trim()).replace(/\s+/g, " ").slice(0, 480);
  const quotaFooter =
    planTier === "free"
      ? `_Kumiro Starter Agent: ${remainingAfter}/${freeLimit} free monthly runs remaining. Connect BYOK keys or upgrade to Pro ($8/mo) anytime._`
      : `_Kumiro Starter Agent active on ${planTier.toUpperCase()} plan._`;
  return [
    `**Kumiro Starter Agent** — Instant Breakdown (${roomName})`,
    "",
    `**Objective:** ${cleanPrompt}`,
    "",
    "**Recommended Next Steps:**",
    "1. **Clarify Scope & Success Criteria:** Align on target deliverables and constraints directly in this room.",
    "2. **Create & Assign Tasks:** Split the work into concrete tasks and invite or connect BYOK specialist agents.",
    "3. **Review Artifacts:** Capture outputs as versioned room artifacts for fast team sign-off.",
    "",
    quotaFooter,
  ].join("\n");
}

async function ensureStarterEmployeeForOrg(
  env: Env,
  orgId: string,
  roomId: string,
  ownerUserId: string,
): Promise<string> {
  const existingRoomBinding = await env.DB.prepare(
    `SELECT b.employee_id
     FROM v9_starter_agent_bindings b
     JOIN employees e ON e.org_id = b.org_id AND e.id = b.employee_id AND e.status = 'active'
     WHERE b.org_id = ? AND b.room_id = ?
     LIMIT 1`,
  )
    .bind(orgId, roomId)
    .first<{ employee_id: string }>();

  let employeeId = existingRoomBinding?.employee_id ?? null;

  if (!employeeId) {
    const existingOrgBinding = await env.DB.prepare(
      `SELECT b.employee_id
       FROM v9_starter_agent_bindings b
       JOIN employees e ON e.org_id = b.org_id AND e.id = b.employee_id AND e.status = 'active'
       WHERE b.org_id = ? AND b.starter_slug = ?
       ORDER BY b.created_at ASC
       LIMIT 1`,
    )
      .bind(orgId, STARTER_AGENT_SLUG)
      .first<{ employee_id: string }>();
    employeeId = existingOrgBinding?.employee_id ?? null;
  }

  const store = new FoundationStore(env.DB);
  if (!employeeId) {
    const created = await store.createEmployee(orgId, {
      displayName: STARTER_AGENT_DISPLAY_NAME,
    });
    employeeId = created.id;
  }

  const orgStub = env.ORGANIZATION.getByName(`org:${orgId}`);
  let assistantRole = await store.getRoleByCode(orgId, STARTER_AGENT_ROLE_CODE);
  if (!assistantRole) {
    try {
      const createdRole = await store.createRole(orgId, {
        code: STARTER_AGENT_ROLE_CODE,
        name: "Assistant",
      });
      const starterPermissions = [
        "room.read",
        "room.message.send",
        "task.read",
        "task.accept",
        "task.create",
        "artifact.read",
        "artifact.create",
        "artifact.modify",
      ] as const;
      for (const perm of starterPermissions) {
        await store.assignPermission(orgId, createdRole.id, perm);
      }
      assistantRole = createdRole;
    } catch {
      assistantRole = await store.getRoleByCode(orgId, STARTER_AGENT_ROLE_CODE);
    }
  }

  if (assistantRole) {
    await orgStub.adoptRole({
      orgId,
      actorType: "human",
      actorId: ownerUserId,
      roleId: assistantRole.id,
    });
  }

  await orgStub.adoptEmployee({
    orgId,
    actorType: "human",
    actorId: ownerUserId,
    employeeId,
  });

  const targetRole = assistantRole ?? (await store.getRoleByCode(orgId, "employee"));
  if (targetRole) {
    await orgStub.assignRole({
      orgId,
      actorType: "human",
      actorId: ownerUserId,
      employeeId,
      roleId: targetRole.id,
    });
  }

  return employeeId;
}

export interface ProvisionStarterAgentSuccess {
  ok: true;
  created_binding: boolean;
  bound: true;
  status: "active";
  org_id: string;
  room_id: string;
  employee_id: string;
  starter_slug: string;
  display_name: string;
  role: string;
  plan_tier: CloudWorktreePlanTier;
  period_key: string;
  monthly_free_runs_limit: number;
  used_runs: number;
  remaining_runs: number;
  reply: {
    posted: true;
    seq: number;
    event_id: string | null;
    body: string;
  } | null;
}

export interface ProvisionStarterAgentFailure {
  ok: false;
  httpStatus: 400 | 402 | 403 | 404 | 409 | 429;
  code: string;
  message: string;
  extra?: Record<string, unknown>;
}

export type ProvisionStarterAgentOutcome =
  ProvisionStarterAgentSuccess | ProvisionStarterAgentFailure;

/**
 * Idempotently binds the built-in Kumiro Cloud Starter Agent to a room and optionally
 * executes an immediate zero-cost starter breakdown prompt into RoomDO (<50ms TTFV).
 */
export async function provisionStarterAgentBinding(
  env: Env,
  input: {
    orgId: string;
    roomId: string;
    activatedBy: string;
    prompt?: string;
  },
): Promise<ProvisionStarterAgentOutcome> {
  const roomRow = await env.DB.prepare(
    `SELECT r.id AS room_id, r.name AS room_name, o.created_by_user_id AS owner_user_id
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'
     LIMIT 1`,
  )
    .bind(input.orgId, input.roomId)
    .first<{ room_id: string; room_name: string; owner_user_id: string }>();

  if (!roomRow) {
    return {
      ok: false,
      httpStatus: 404,
      code: "NOT_FOUND",
      message: "Room was not found.",
    };
  }

  const employeeId = await ensureStarterEmployeeForOrg(
    env,
    input.orgId,
    input.roomId,
    roomRow.owner_user_id,
  );

  const roomStub = env.ROOM.getByName(`room:${input.orgId}:${input.roomId}`);
  const joined = await roomStub.join({
    orgId: input.orgId,
    roomId: input.roomId,
    actorType: "human",
    actorId: input.activatedBy,
    employeeId,
  });
  if (joined.decision !== "ALLOW") {
    return {
      ok: false,
      httpStatus: joined.reason === "TENANT_BOUNDARY" ? 404 : 403,
      code: joined.reason,
      message: "Could not join starter agent to room.",
    };
  }

  const existingBinding = await env.DB.prepare(
    `SELECT org_id, room_id, employee_id, starter_slug, monthly_free_runs_limit, status, activated_by, created_at, updated_at
     FROM v9_starter_agent_bindings
     WHERE org_id = ? AND room_id = ?
     LIMIT 1`,
  )
    .bind(input.orgId, input.roomId)
    .first<StarterBindingRow>();

  const nowIso = new Date().toISOString();
  const periodKey = nowIso.slice(0, 7);
  const createdBinding = !existingBinding;
  const freeRunsLimit = existingBinding?.monthly_free_runs_limit ?? FREE_STARTER_MONTHLY_RUNS;

  await env.DB.prepare(
    `INSERT INTO v9_starter_agent_bindings (
       org_id, room_id, employee_id, starter_slug, monthly_free_runs_limit,
       status, activated_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
     ON CONFLICT(org_id, room_id) DO UPDATE SET
       employee_id = excluded.employee_id,
       starter_slug = excluded.starter_slug,
       status = 'active',
       updated_at = excluded.updated_at`,
  )
    .bind(
      input.orgId,
      input.roomId,
      employeeId,
      STARTER_AGENT_SLUG,
      freeRunsLimit,
      input.activatedBy,
      nowIso,
      nowIso,
    )
    .run();

  const { planTier, seats } = await resolveOrgTierAndSeats(env.DB, input.orgId);
  const trimmedPrompt = typeof input.prompt === "string" ? input.prompt.trim() : "";

  if (!trimmedPrompt) {
    const usedRuns = await countStarterMonthlyRuns(env.DB, input.orgId, employeeId, periodKey);
    const remainingRuns = computeRemainingStarterRuns(planTier, seats, freeRunsLimit, usedRuns);
    return {
      ok: true,
      created_binding: createdBinding,
      bound: true,
      status: "active",
      org_id: input.orgId,
      room_id: input.roomId,
      employee_id: employeeId,
      starter_slug: STARTER_AGENT_SLUG,
      display_name: STARTER_AGENT_DISPLAY_NAME,
      role: STARTER_AGENT_ROLE_CODE,
      plan_tier: planTier,
      period_key: periodKey,
      monthly_free_runs_limit: freeRunsLimit,
      used_runs: usedRuns,
      remaining_runs: remainingRuns,
      reply: null,
    };
  }

  const effectiveCap = computeEffectiveStarterCap(planTier, seats, freeRunsLimit);
  const usedBefore = await countStarterMonthlyRuns(env.DB, input.orgId, employeeId, periodKey);
  if (usedBefore >= effectiveCap) {
    return {
      ok: false,
      httpStatus: 402,
      code: "STARTER_FREE_QUOTA_EXCEEDED",
      message: `Monthly Cloud Starter Agent quota (${effectiveCap} runs/month) exceeded. Connect your own BYOK API key or upgrade to Pro ($8/mo) or Team ($20/seat/mo).`,
      extra: {
        plan_tier: planTier,
        monthly_free_runs_limit: effectiveCap,
        used_runs: usedBefore,
        remaining_runs: 0,
        upgrade_options: ["byok", "pro", "team"],
        upgrade_url: "/app/commercial",
      },
    };
  }

  const runId = makeG2Id("hrun");
  const reserveTriggerSeq = -(
    1_000_000_000 +
    (crypto.getRandomValues(new Uint32Array(1))[0]! % 900_000_000)
  );
  const reserveRes = await env.DB.prepare(
    `INSERT INTO hosted_runner_runs (
       id, org_id, room_id, employee_id, trigger_seq, provider, model,
       status, prompt_tokens, completion_tokens, estimated_cost_cents,
       period_key, created_at
     )
     SELECT ?, ?, ?, ?, ?, 'kumiro_starter', ?, 'running', 0, 0, 0, ?, ?
     WHERE (
       SELECT COUNT(*)
       FROM hosted_runner_runs
       WHERE org_id = ?
         AND employee_id = ?
         AND period_key = ?
         AND status IN ('running', 'completed', 'failed')
     ) < ?`,
  )
    .bind(
      runId,
      input.orgId,
      input.roomId,
      employeeId,
      reserveTriggerSeq,
      STARTER_AGENT_SLUG,
      periodKey,
      nowIso,
      input.orgId,
      employeeId,
      periodKey,
      effectiveCap,
    )
    .run();

  if (!reserveRes.meta.changes) {
    const latestUsed = await countStarterMonthlyRuns(env.DB, input.orgId, employeeId, periodKey);
    return {
      ok: false,
      httpStatus: 402,
      code: "STARTER_FREE_QUOTA_EXCEEDED",
      message: `Monthly Cloud Starter Agent quota (${effectiveCap} runs/month) exceeded. Connect your own BYOK API key or upgrade to Pro ($8/mo) or Team ($20/seat/mo).`,
      extra: {
        plan_tier: planTier,
        monthly_free_runs_limit: effectiveCap,
        used_runs: latestUsed,
        remaining_runs: 0,
        upgrade_options: ["byok", "pro", "team"],
        upgrade_url: "/app/commercial",
      },
    };
  }

  const remainingAfter = computeRemainingStarterRuns(
    planTier,
    seats,
    freeRunsLimit,
    usedBefore + 1,
  );
  const replyBody = buildStarterWelcomeReply(
    trimmedPrompt,
    roomRow.room_name,
    remainingAfter,
    freeRunsLimit,
    planTier,
  );
  const idempotencyKey = `starter_${runId.slice(-24)}`;

  const posted = await roomStub.postMessage({
    orgId: input.orgId,
    roomId: input.roomId,
    actorType: "employee",
    actorId: employeeId,
    body: replyBody,
    idempotencyKey,
  });

  if (posted.decision !== "ALLOW" || !posted.event) {
    await env.DB.prepare(`DELETE FROM hosted_runner_runs WHERE id = ?`).bind(runId).run();
    const denyStatus =
      posted.reason === "RATE_LIMITED"
        ? 429
        : posted.reason === "ROOM_PAUSED" ||
            posted.reason === "TURN_CAP" ||
            posted.reason === "AGENT_LOOP"
          ? 409
          : 403;
    return {
      ok: false,
      httpStatus: denyStatus,
      code: posted.reason,
      message: "Starter agent message could not be posted into room.",
    };
  }

  const enc = new TextEncoder();
  const promptTokens = Math.max(1, Math.ceil(enc.encode(trimmedPrompt).byteLength / 4));
  const completionTokens = Math.max(1, Math.ceil(enc.encode(replyBody).byteLength / 4));
  const completedAt = new Date().toISOString();

  await env.DB.prepare(
    `UPDATE hosted_runner_runs
     SET status = 'completed',
         trigger_seq = CASE
           WHEN NOT EXISTS (
             SELECT 1 FROM hosted_runner_runs
             WHERE org_id = ? AND room_id = ? AND employee_id = ? AND trigger_seq = ?
           ) THEN ?
           ELSE trigger_seq
         END,
         prompt_tokens = ?,
         completion_tokens = ?,
         estimated_cost_cents = 0,
         completed_at = ?
     WHERE id = ?`,
  )
    .bind(
      input.orgId,
      input.roomId,
      employeeId,
      posted.event.seq,
      posted.event.seq,
      promptTokens,
      completionTokens,
      completedAt,
      runId,
    )
    .run();

  if (isUltraFlagEnabled(env, "W7_METERING_V2_ENABLED") && !posted.duplicate) {
    await recordServerUsageMeters(env, input.orgId, { agent_messages: 1 }).catch(() => {});
  }

  const usedAfter = await countStarterMonthlyRuns(env.DB, input.orgId, employeeId, periodKey);
  const finalRemaining = computeRemainingStarterRuns(planTier, seats, freeRunsLimit, usedAfter);

  return {
    ok: true,
    created_binding: createdBinding,
    bound: true,
    status: "active",
    org_id: input.orgId,
    room_id: input.roomId,
    employee_id: employeeId,
    starter_slug: STARTER_AGENT_SLUG,
    display_name: STARTER_AGENT_DISPLAY_NAME,
    role: STARTER_AGENT_ROLE_CODE,
    plan_tier: planTier,
    period_key: periodKey,
    monthly_free_runs_limit: freeRunsLimit,
    used_runs: usedAfter,
    remaining_runs: finalRemaining,
    reply: {
      posted: true,
      seq: posted.event.seq,
      event_id: posted.event.event_id ?? null,
      body: replyBody,
    },
  };
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 402 | 403 | 404 | 409 | 429,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  return c.json(
    {
      ...(extra ?? {}),
      error: {
        code,
        message,
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}

async function authorizeStarterRoomRequest(
  c: Ctx,
  scope: "room.read" | "room.message.send" | "agent.invite",
  requireHumanOperator: boolean,
): Promise<
  { orgId: string; roomId: string; actorType: "human" | "employee"; actorId: string } | Response
> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }

  const auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    scope,
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (auth.decision !== "ALLOW" || !auth.actorType || !auth.actorId) {
    if (auth.reason === "TENANT_BOUNDARY") {
      return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
    }
    if (auth.reason === "CSRF_INVALID") {
      return jsonErr(c, 403, "CSRF_INVALID", "CSRF verification failed.");
    }
    if (auth.reason === "SESSION_INVALID" || auth.reason === "SESSION_EXPIRED") {
      return jsonErr(c, 401, auth.reason, "Authentication failed.");
    }
    return jsonErr(c, 403, "FORBIDDEN", "Permission denied.");
  }

  if (requireHumanOperator && auth.actorType !== "human") {
    return jsonErr(c, 403, "FORBIDDEN", "Human operator authentication is required.");
  }

  if (await checkOrgAbuseLocked(c.env.DB, orgId)) {
    return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
  }

  const row = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner,
            rr.role AS room_role,
            EXISTS(SELECT 1 FROM room_memberships m WHERE m.org_id=r.org_id AND m.room_id=r.id AND m.employee_id=? AND m.status='active') AS emp_joined,
            EXISTS(SELECT 1 FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active') AS hum_active,
            (SELECT h.role FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active' LIMIT 1) AS org_role
     FROM rooms r
     JOIN organizations o ON o.id=r.org_id AND o.status='active'
     LEFT JOIN room_roles rr ON rr.org_id=r.org_id AND rr.room_id=r.id AND rr.actor_type=? AND rr.actor_id=?
     WHERE r.org_id=? AND r.id=? AND r.status='active'`,
  )
    .bind(auth.actorId, auth.actorId, auth.actorId, auth.actorType, auth.actorId, orgId, roomId)
    .first<{
      owner: string;
      room_role: string | null;
      emp_joined: number;
      hum_active: number;
      org_role: string | null;
    }>();

  if (!row) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }

  if (auth.actorType === "human") {
    const isOwner = auth.actorId === row.owner || row.org_role === "owner";
    if (!isOwner && !(row.hum_active === 1 && Boolean(row.room_role))) {
      return jsonErr(c, 403, "FORBIDDEN", "Actor does not have access to this room.");
    }
    const w7Rbac = await enforceW7RoomRbacIfEnabled(c.env, orgId, auth.actorId, roomId, scope);
    if (!w7Rbac.allow) {
      return jsonErr(c, 403, w7Rbac.reason, "Role policy forbids access to this room.");
    }
  } else {
    if (row.emp_joined !== 1) {
      return jsonErr(c, 403, "FORBIDDEN", "Employee is not an active member of this room.");
    }
    if (row.room_role === "agent_readonly" && scope !== "room.read") {
      return jsonErr(c, 403, "FORBIDDEN", "Read-only agents cannot perform mutations.");
    }
  }

  const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    action: scope,
    resourceType: "room",
    resourceId: roomId,
  });
  if (permission.decision !== "ALLOW") {
    return jsonErr(
      c,
      permission.reason === "TENANT_BOUNDARY" ? 404 : 403,
      permission.reason,
      "Permission denied.",
    );
  }

  return { orgId, roomId, actorType: auth.actorType, actorId: auth.actorId };
}

async function authorizeStarterOrgRequest(
  c: Ctx,
): Promise<{ orgId: string; actorType: "human" | "employee"; actorId: string } | Response> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
  }

  const auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "room.read",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (auth.decision !== "ALLOW" || !auth.actorType || !auth.actorId) {
    if (auth.reason === "TENANT_BOUNDARY") {
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    if (auth.reason === "CSRF_INVALID") {
      return jsonErr(c, 403, "CSRF_INVALID", "CSRF verification failed.");
    }
    if (auth.reason === "SESSION_INVALID" || auth.reason === "SESSION_EXPIRED") {
      return jsonErr(c, 401, auth.reason, "Authentication failed.");
    }
    return jsonErr(c, 403, "FORBIDDEN", "Permission denied.");
  }

  const org = await c.env.DB.prepare(
    `SELECT created_by_user_id,
            EXISTS(SELECT 1 FROM organization_human_memberships h WHERE h.org_id=o.id AND h.user_id=? AND h.status='active') AS hum_active,
            EXISTS(SELECT 1 FROM employees e WHERE e.org_id=o.id AND e.id=? AND e.status='active') AS emp_active
     FROM organizations o
     WHERE o.id = ? AND o.status = 'active'
     LIMIT 1`,
  )
    .bind(auth.actorId, auth.actorId, orgId)
    .first<{ created_by_user_id: string; hum_active: number; emp_active: number }>();

  if (!org) {
    return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
  }

  if (auth.actorType === "human") {
    if (auth.actorId !== org.created_by_user_id && org.hum_active !== 1) {
      return jsonErr(c, 403, "FORBIDDEN", "Actor is not an active member of this organization.");
    }
  } else if (org.emp_active !== 1) {
    return jsonErr(c, 403, "FORBIDDEN", "Employee is inactive.");
  }

  if (await checkOrgAbuseLocked(c.env.DB, orgId)) {
    return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
  }

  return { orgId, actorType: auth.actorType, actorId: auth.actorId };
}

async function readOptionalStarterBody(
  c: Ctx,
): Promise<{ ok: true; prompt?: string } | { ok: false; response: Response }> {
  let raw: string;
  try {
    raw = await c.req.text();
  } catch {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.") };
  }
  if (!raw.trim()) {
    return { ok: true };
  }
  if (raw.length > 16_384) {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Request body is too large.") };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.") };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Expected JSON object.") };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.prompt !== undefined && rec.prompt !== null && typeof rec.prompt !== "string") {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "prompt must be a string.") };
  }
  const prompt = typeof rec.prompt === "string" ? rec.prompt : undefined;
  if (prompt !== undefined && prompt.length > 4_000) {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "prompt must be at most 4000 characters."),
    };
  }
  return { ok: true, ...(prompt !== undefined ? { prompt } : {}) };
}

/** Registers Wave N1 Instant Cloud Starter Agent & Cloud Worktree entitlement routes. */
export function registerV9StarterAgentRoutes(app: ApiApp): void {
  const gate = requireUltraFlag("V9_STARTER_AGENT_ENABLED");

  app.post("/orgs/:orgId/rooms/:roomId/starter-agent/activate", gate, async (c) => {
    const actor = await authorizeStarterRoomRequest(c, "agent.invite", true);
    if (actor instanceof Response) return actor;

    const body = await readOptionalStarterBody(c);
    if (!body.ok) return body.response;

    const result = await provisionStarterAgentBinding(c.env, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      activatedBy: actor.actorId,
      ...(body.prompt !== undefined ? { prompt: body.prompt } : {}),
    });

    if (!result.ok) {
      return jsonErr(c, result.httpStatus, result.code, result.message, result.extra);
    }

    return c.json(result, 200);
  });

  app.get("/orgs/:orgId/rooms/:roomId/starter-agent", gate, async (c) => {
    const actor = await authorizeStarterRoomRequest(c, "room.read", false);
    if (actor instanceof Response) return actor;

    const periodKey = new Date().toISOString().slice(0, 7);
    const [binding, orgStarter, tierInfo] = await Promise.all([
      c.env.DB.prepare(
        `SELECT org_id, room_id, employee_id, starter_slug, monthly_free_runs_limit, status, activated_by, created_at, updated_at
         FROM v9_starter_agent_bindings
         WHERE org_id = ? AND room_id = ?
         LIMIT 1`,
      )
        .bind(actor.orgId, actor.roomId)
        .first<StarterBindingRow>(),
      c.env.DB.prepare(
        `SELECT b.employee_id
         FROM v9_starter_agent_bindings b
         JOIN employees e ON e.org_id = b.org_id AND e.id = b.employee_id AND e.status = 'active'
         WHERE b.org_id = ? AND b.starter_slug = ?
         ORDER BY b.created_at ASC
         LIMIT 1`,
      )
        .bind(actor.orgId, STARTER_AGENT_SLUG)
        .first<{ employee_id: string }>(),
      resolveOrgTierAndSeats(c.env.DB, actor.orgId),
    ]);

    const employeeId = binding?.employee_id ?? orgStarter?.employee_id ?? null;
    const freeLimit = binding?.monthly_free_runs_limit ?? FREE_STARTER_MONTHLY_RUNS;
    const usedRuns = employeeId
      ? await countStarterMonthlyRuns(c.env.DB, actor.orgId, employeeId, periodKey)
      : 0;
    const remainingRuns = computeRemainingStarterRuns(
      tierInfo.planTier,
      tierInfo.seats,
      freeLimit,
      usedRuns,
    );

    return c.json({
      bound: Boolean(binding && binding.status === "active"),
      status: binding?.status ?? "inactive",
      org_id: actor.orgId,
      room_id: actor.roomId,
      employee_id: employeeId,
      starter_slug: binding?.starter_slug ?? STARTER_AGENT_SLUG,
      display_name: STARTER_AGENT_DISPLAY_NAME,
      role: STARTER_AGENT_ROLE_CODE,
      plan_tier: tierInfo.planTier,
      period_key: periodKey,
      monthly_free_runs_limit: freeLimit,
      used_runs: usedRuns,
      remaining_runs: remainingRuns,
      ...(binding
        ? {
            activated_by: binding.activated_by,
            created_at: binding.created_at,
            updated_at: binding.updated_at,
          }
        : {}),
    });
  });

  app.get("/orgs/:orgId/entitlements/cloud-worktrees", gate, async (c) => {
    const actor = await authorizeStarterOrgRequest(c);
    if (actor instanceof Response) return actor;

    const entitlement = await evaluateCloudWorktreeEntitlement(c.env.DB, actor.orgId);
    return c.json({
      org_id: actor.orgId,
      allowed: entitlement.allowed,
      plan_tier: entitlement.planTier,
      starter_free_runs_limit: entitlement.starterFreeRunsLimit,
      required_plans: ["pro", "team"],
      ...(entitlement.reason ? { reason: entitlement.reason } : {}),
    });
  });
}
