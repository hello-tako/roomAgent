import {
  DEFAULT_LEASE_TTL_S,
  MAX_LEASE_PATHS,
  MAX_LEASE_TTL_S,
  MIN_LEASE_TTL_S,
  globListsOverlap,
  globsOverlap,
  isChangedPath,
  isId,
  isLeaseGlob,
  isRepoSlug,
  normalizeRepoSlug,
  pathCoveredByGlobs,
  redactSecrets,
} from "@ai-company/domain";
import type { Context } from "hono";
import { applyD1BookmarkHeader, openReadDbSession } from "./d1-session";
import { resolveHttpPrincipal } from "./http-principal";
import { limitedBody } from "./platform-control";
import { recordRoomActivity, type ApiApp, type RoomActor } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { calculateModelCostMicrocents, loadMergedModelPricingCatalog } from "./v9-finops-kms-v2";
import {
  DEFAULT_ZERO_TRUST_RUBRIC_CRITERIA,
  RUBRIC_CRITERION_KINDS,
  type RubricCriterion,
  type RubricCriterionKind,
  type RubricEvalRecord,
} from "./v9-otel-eval-gate";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import {
  enforceW7RoomRbacIfEnabled,
  isOrgAbuseLocked,
  resolveW7HumanRole,
} from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;
type ErrorStatus = 400 | 401 | 402 | 403 | 404 | 409 | 413 | 500;

export const V10_SWARM_TOPOLOGIES = ["fan_out_debate_synthesize", "tournament"] as const;
export type V10SwarmTopology = (typeof V10_SWARM_TOPOLOGIES)[number];

export const V10_SWARM_STAGES = [
  "fan_out",
  "parallel_execute",
  "critique_debate",
  "synthesize",
  "rubric_eval_gate",
  "completed",
  "failed",
  "cancelled",
] as const;
export type V10SwarmStage = (typeof V10_SWARM_STAGES)[number];

export const V10_SWARM_BRANCH_ROLES = ["executor", "critic", "synthesizer"] as const;
export type V10SwarmBranchRole = (typeof V10_SWARM_BRANCH_ROLES)[number];

export const V10_SWARM_BRANCH_STATUSES = [
  "pending",
  "running",
  "submitted",
  "critiqued",
  "budget_tripped",
  "recovered",
  "failed",
] as const;
export type V10SwarmBranchStatus = (typeof V10_SWARM_BRANCH_STATUSES)[number];

export interface V10SwarmLeaseConflict {
  left_branch_key: string;
  right_branch_key: string;
  left_globs: string[];
  right_globs: string[];
  overlapping_pairs: Array<{ left_glob: string; right_glob: string }>;
}

export interface V10SwarmBranchCounts {
  total: number;
  pending: number;
  running: number;
  submitted: number;
  critiqued: number;
  budget_tripped: number;
  recovered: number;
  failed: number;
}

export interface V10SwarmBranch {
  id: string;
  swarm_id: string;
  org_id: string;
  room_id: string;
  branch_key: string;
  title: string;
  role: V10SwarmBranchRole;
  task_id: string | null;
  assignee_employee_id: string | null;
  lease_globs: string[];
  lease_epoch: number;
  worktree_label: string;
  allocated_microcents: number;
  spent_microcents: number;
  remaining_microcents: number;
  status: V10SwarmBranchStatus;
  summary: string;
  critique_notes: string;
  output_json: Record<string, unknown>;
  artifact_id: string | null;
  worktree_receipt_sha256: string | null;
  lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface V10SwarmRun {
  id: string;
  org_id: string;
  room_id: string;
  goal: string;
  topology: V10SwarmTopology;
  stage: V10SwarmStage;
  current_round: number;
  max_rounds: number;
  total_budget_microcents: number;
  spent_microcents: number;
  remaining_microcents: number;
  eval_suite_id: string | null;
  latest_eval_run_id: string | null;
  latest_eval_score: number | null;
  synthesis_summary: string;
  synthesis_output_json: Record<string, unknown>;
  created_by_type: "human" | "employee";
  created_by_id: string;
  created_at: string;
  updated_at: string;
  branch_counts: V10SwarmBranchCounts;
  branches: V10SwarmBranch[];
}

interface SwarmRunRow {
  id: string;
  org_id: string;
  room_id: string;
  goal: string;
  topology: V10SwarmTopology;
  stage: V10SwarmStage;
  current_round: number;
  max_rounds: number;
  total_budget_microcents: number;
  spent_microcents: number;
  eval_suite_id: string | null;
  latest_eval_run_id: string | null;
  latest_eval_score: number | null;
  synthesis_summary: string;
  synthesis_output_json: string;
  created_by_type: "human" | "employee";
  created_by_id: string;
  created_at: string;
  updated_at: string;
}

interface SwarmBranchRow {
  id: string;
  swarm_id: string;
  org_id: string;
  room_id: string;
  branch_key: string;
  title: string;
  role: V10SwarmBranchRole;
  task_id: string | null;
  assignee_employee_id: string | null;
  lease_globs_json: string;
  lease_epoch: number;
  allocated_microcents: number;
  spent_microcents: number;
  status: V10SwarmBranchStatus;
  summary: string;
  critique_notes: string;
  output_json: string;
  artifact_id: string | null;
  worktree_receipt_sha256: string | null;
  lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RubricEvalSuiteRow {
  id: string;
  org_id: string;
  room_id: string;
  rubric_name: string;
  threshold: number;
  judge_model: string;
  criteria_json: string;
  enforce_gate: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface ValidatedBranchDraft {
  branch_key: string;
  title: string;
  role: V10SwarmBranchRole;
  assignee_employee_id: string | null;
  lease_globs: string[];
  allocated_microcents?: number;
}

interface AllocatedBranchDraft extends ValidatedBranchDraft {
  allocated_microcents: number;
}

interface ValidatedEvalCandidate {
  content: string;
  artifact_summary: string;
  tests_passed: boolean;
  test_output: string;
  worktree_id: string | null;
  worktree_receipt_sha256: string | null;
  task_id: string | null;
  artifact_id: string | null;
  modified_paths: string[];
  active_lease_globs: string[];
  cost_microcents: number;
}

interface CriterionEvaluationResult {
  id: string;
  kind: RubricCriterionKind;
  weight: number;
  passed: boolean;
  reason: string;
}

interface LeaseAcquisitionRecord {
  branch_key: string;
  task_id: string | null;
  lease_id: string | null;
  repo: string;
  lease_globs: string[];
  lease_expires_at: string | null;
  mode: "exclusive" | "tournament_isolated" | "none";
}

const MAX_JSON_BODY_BYTES = 65_536;
const DEFAULT_TOTAL_BUDGET_MICROCENTS = 50_000_000;
const MIN_TOTAL_BUDGET_MICROCENTS = 1_000;
const DEFAULT_MAX_ROUNDS = 3;
const MIN_ROUNDS = 1;
const MAX_ROUNDS = 10;
const MIN_BRANCHES = 1;
const MAX_BRANCHES = 12;
const MAX_CANDIDATE_PATHS = 200;
const DEFAULT_MAX_COST_MICROCENTS = 100_000_000;

const SWARM_ID_RE = /^swm_[0-9a-f]{32}$/;
const BRANCH_ID_RE = /^swb_[0-9a-f]{32}$/;
const BRANCH_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SUITE_ID_RE = /^[A-Za-z0-9._:-]{4,80}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;

const TOPOLOGY_SET = new Set<string>(V10_SWARM_TOPOLOGIES);
const STAGE_SET = new Set<string>(V10_SWARM_STAGES);
const ROLE_SET = new Set<string>(V10_SWARM_BRANCH_ROLES);
const TERMINAL_STAGES = new Set<V10SwarmStage>(["completed", "failed", "cancelled"]);
const TERMINAL_TASK_STATES = new Set(["COMPLETED", "CANCELLED", "FAILED", "EXPIRED"]);
const RUBRIC_CRITERION_KIND_SET = new Set<string>(RUBRIC_CRITERION_KINDS);

const EXTRA_DLP_SECRET_RE =
  /\b(?:api[_-]?key|client[_-]?secret|access[_-]?token|private[_-]?key|secret[_-]?key|password|passwd)\s*[:=]\s*["']?[A-Za-z0-9+/=._!@#$%^&*-]{12,}/i;
const EXTRA_DLP_SECRET_GLOBAL_RE =
  /\b(api[_-]?key|client[_-]?secret|access[_-]?token|private[_-]?key|secret[_-]?key|password|passwd)(\s*[:=]\s*["']?)[A-Za-z0-9+/=._!@#$%^&*-]{12,}/gi;
const INTERNAL_DLP_FLAGS_KEY = "__v10_dlp_flags";
const SWARM_BRANCH_IN_CHUNK_SIZE = 80;

function makeSwarmId(): string {
  return `swm_${crypto.randomUUID().replaceAll("-", "")}`;
}

function makeSwarmBranchId(): string {
  return `swb_${crypto.randomUUID().replaceAll("-", "")}`;
}

function makeEvalRunId(): string {
  return `rer_${crypto.randomUUID().replaceAll("-", "")}`;
}

async function makeSwarmIdemKey(prefix: string, ...parts: string[]): Promise<string> {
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

function jsonErr(
  c: Ctx,
  status: ErrorStatus,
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

function parseStrictLimit(
  raw: string | undefined,
  defaultLimit = 50,
  maxLimit = 100,
): number | null {
  if (raw === undefined || raw.trim() === "") {
    return defaultLimit;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxLimit) {
    return null;
  }
  return parsed;
}

async function readBoundedJsonObject(
  c: Ctx,
  allowEmpty = false,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const declaredLen = c.req.header("content-length");
  if (declaredLen !== undefined && declaredLen.trim() !== "") {
    const parsedLen = Number(declaredLen);
    if (!Number.isFinite(parsedLen) || parsedLen < 0) {
      return {
        ok: false,
        response: jsonErr(c, 400, "INVALID_INPUT", "Invalid Content-Length header."),
      };
    }
    if (parsedLen > MAX_JSON_BODY_BYTES) {
      return {
        ok: false,
        response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB limit."),
      };
    }
  }

  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, MAX_JSON_BODY_BYTES);
  } catch {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "Invalid request body stream."),
    };
  }

  if (raw === null) {
    return {
      ok: false,
      response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB limit."),
    };
  }

  if (allowEmpty && raw.trim().length === 0) {
    return { ok: true, value: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "Malformed JSON request body."),
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "JSON object body is required."),
    };
  }

  return { ok: true, value: parsed as Record<string, unknown> };
}

function parseJsonObjectSafe(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to empty object on malformed JSON.
  }
  return {};
}

function parseJsonStringArraySafe(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
  } catch {
    return [];
  }
}

function parseCriteriaJsonSafe(raw: string): RubricCriterion[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const valid: RubricCriterion[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        if (
          typeof rec.id === "string" &&
          typeof rec.kind === "string" &&
          RUBRIC_CRITERION_KIND_SET.has(rec.kind) &&
          typeof rec.weight === "number" &&
          Number.isFinite(rec.weight)
        ) {
          const criterion: RubricCriterion = {
            id: rec.id,
            kind: rec.kind as RubricCriterionKind,
            weight: rec.weight,
          };
          if (rec.params && typeof rec.params === "object" && !Array.isArray(rec.params)) {
            criterion.params = rec.params as Record<string, unknown>;
          }
          valid.push(criterion);
        }
      }
      if (valid.length > 0) {
        return valid;
      }
    }
  } catch {
    // Ignore malformed stored criteria JSON.
  }
  return [...DEFAULT_ZERO_TRUST_RUBRIC_CRITERIA];
}

interface InternalBranchDlpFlags {
  summary: boolean;
  critique: boolean;
  output: boolean;
}

function containsDlpSecret(text: string): boolean {
  if (!text) return false;
  return redactSecrets(text) !== text || EXTRA_DLP_SECRET_RE.test(text);
}

function redactSwarmText(text: string): string {
  if (!text) return text;
  return redactSecrets(text).replace(EXTRA_DLP_SECRET_GLOBAL_RE, "$1$2[REDACTED_SECRET]");
}

function jsonValueContainsDlpSecret(value: unknown, depth = 0, keyHint = ""): boolean {
  if (typeof value === "string") {
    if (keyHint.endsWith("_sha256") && HEX64_RE.test(value.trim())) {
      return false;
    }
    if (containsDlpSecret(value)) {
      return true;
    }
    if (keyHint && EXTRA_DLP_SECRET_RE.test(`${keyHint}=${value}`)) {
      return true;
    }
    return false;
  }
  if (depth >= 5 || value === null || value === undefined || typeof value !== "object") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).some((item) => jsonValueContainsDlpSecret(item, depth + 1));
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 80)) {
    if (k === INTERNAL_DLP_FLAGS_KEY) {
      continue;
    }
    if (containsDlpSecret(k) || jsonValueContainsDlpSecret(v, depth + 1, k)) {
      return true;
    }
  }
  return false;
}

function extractScannableJsonStrings(
  value: unknown,
  depth = 0,
  keyHint = "",
  out: string[] = [],
): string[] {
  if (typeof value === "string") {
    if (keyHint.endsWith("_sha256") && HEX64_RE.test(value.trim())) {
      return out;
    }
    if (value.trim().length > 0) {
      out.push(keyHint ? `${keyHint}=${value}` : value);
    }
    return out;
  }
  if (depth >= 5 || value === null || value === undefined || typeof value !== "object") {
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 100)) {
      extractScannableJsonStrings(item, depth + 1, "", out);
    }
    return out;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 80)) {
    if (k === INTERNAL_DLP_FLAGS_KEY) {
      continue;
    }
    if (typeof v !== "string" && k.trim().length > 0) {
      out.push(k);
    }
    extractScannableJsonStrings(v, depth + 1, k, out);
  }
  return out;
}

function readInternalDlpFlags(rawOutputJson: string | null | undefined): InternalBranchDlpFlags {
  const parsed = parseJsonObjectSafe(rawOutputJson);
  const rawFlags = parsed[INTERNAL_DLP_FLAGS_KEY];
  if (!rawFlags || typeof rawFlags !== "object" || Array.isArray(rawFlags)) {
    return { summary: false, critique: false, output: false };
  }
  const rec = rawFlags as Record<string, unknown>;
  return {
    summary: rec.summary === true,
    critique: rec.critique === true,
    output: rec.output === true,
  };
}

function stripInternalDlpFlags(obj: Record<string, unknown>): Record<string, unknown> {
  if (!(INTERNAL_DLP_FLAGS_KEY in obj)) {
    return obj;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k !== INTERNAL_DLP_FLAGS_KEY) {
      out[k] = v;
    }
  }
  return out;
}

function branchHasRecordedDlpViolation(branch: SwarmBranchRow): boolean {
  const flags = readInternalDlpFlags(branch.output_json);
  return flags.summary || flags.critique || flags.output;
}

function redactJsonValue(value: unknown, depth = 0, keyHint = ""): unknown {
  if (typeof value === "string") {
    if (keyHint.endsWith("_sha256") && HEX64_RE.test(value.trim())) {
      return value.trim().toLowerCase();
    }
    if (keyHint && EXTRA_DLP_SECRET_RE.test(`${keyHint}=${value}`)) {
      return "[REDACTED_SECRET]";
    }
    return redactSwarmText(value);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  if (depth >= 5) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => redactJsonValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 80)) {
      if (k === INTERNAL_DLP_FLAGS_KEY) {
        continue;
      }
      out[redactSwarmText(k)] = redactJsonValue(v, depth + 1, k);
    }
    return out;
  }
  return null;
}

async function isHumanOrgOwnerOrAdmin(env: Env, orgId: string, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT o.created_by_user_id AS creator,
            (SELECT h.role FROM organization_human_memberships h
             WHERE h.org_id = o.id AND h.user_id = ? AND h.status = 'active'
             LIMIT 1) AS org_role,
            (SELECT h.status FROM organization_human_memberships h
             WHERE h.org_id = o.id AND h.user_id = ?
             LIMIT 1) AS membership_status
     FROM organizations o
     WHERE o.id = ? AND o.status = 'active'
     LIMIT 1`,
  )
    .bind(userId, userId, orgId)
    .first<{ creator: string; org_role: string | null; membership_status: string | null }>();

  if (!row) {
    return false;
  }

  const isPrimaryOwner =
    row.creator === userId &&
    (row.membership_status === null || row.membership_status === "active");
  const isMemberAdminOrOwner = row.org_role === "owner" || row.org_role === "admin";
  if (!isPrimaryOwner && !isMemberAdminOrOwner) {
    return false;
  }

  if (isUltraFlagEnabled(env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7 = await resolveW7HumanRole(env, orgId, userId);
    if (!w7.active || (w7.role !== "owner" && w7.role !== "admin")) {
      return false;
    }
  }

  return true;
}

async function tryResolveHumanOrgAdminRoomFallback(
  c: Ctx,
  scope: string,
): Promise<RoomActor | null> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!orgId || !roomId || !isId(orgId, "org") || !isId(roomId, "room")) {
    return null;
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
  if (auth.decision !== "ALLOW" || auth.actorType !== "human" || !auth.actorId) {
    return null;
  }

  const isOrgManager = await isHumanOrgOwnerOrAdmin(c.env, orgId, auth.actorId);
  if (!isOrgManager) {
    return null;
  }

  const roomRow = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner,
            (SELECT h.role FROM organization_human_memberships h
             WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
             LIMIT 1) AS org_role,
            rr.role AS room_role
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     LEFT JOIN room_roles rr
       ON rr.org_id = r.org_id AND rr.room_id = r.id
      AND rr.actor_type = 'human' AND rr.actor_id = ?
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'
     LIMIT 1`,
  )
    .bind(auth.actorId, auth.actorId, orgId, roomId)
    .first<{
      owner: string;
      org_role: string | null;
      room_role: RoomActor["role"] | null;
    }>();

  if (!roomRow) {
    return null;
  }

  const w7Rbac = await enforceW7RoomRbacIfEnabled(c.env, orgId, auth.actorId, roomId, scope);
  if (!w7Rbac.allow) {
    return null;
  }

  const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: "human",
    actorId: auth.actorId,
    action: scope,
    resourceType: "room",
    resourceId: roomId,
  });
  if (permission.decision !== "ALLOW") {
    return null;
  }

  const isOwner = auth.actorId === roomRow.owner || roomRow.org_role === "owner";
  const resolvedRole: RoomActor["role"] = isOwner
    ? "owner"
    : roomRow.room_role === "owner" || roomRow.room_role === "approver"
      ? roomRow.room_role
      : "approver";

  return {
    orgId,
    roomId,
    actorType: "human",
    actorId: auth.actorId,
    role: resolvedRole,
  };
}

async function authorizeSwarmRoom(c: Ctx, scope = "room.read"): Promise<Response | RoomActor> {
  const access = await w2RoomAccess(c, scope);
  if (!(access instanceof Response)) {
    return access;
  }
  if (access.status === 403) {
    const adminFallback = await tryResolveHumanOrgAdminRoomFallback(c, scope);
    if (adminFallback) {
      return adminFallback;
    }
  }
  return access;
}

async function isHumanSwarmManager(env: Env, actor: RoomActor): Promise<boolean> {
  if (actor.actorType !== "human") {
    return false;
  }
  if (actor.role === "owner" || actor.role === "approver") {
    return true;
  }
  return isHumanOrgOwnerOrAdmin(env, actor.orgId, actor.actorId);
}

async function listEligibleRoomEmployees(
  db: Pick<D1Database, "prepare">,
  orgId: string,
  roomId: string,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT e.id AS employee_id
       FROM room_memberships m
       JOIN employees e
         ON e.org_id = m.org_id AND e.id = m.employee_id AND e.status = 'active'
       LEFT JOIN room_roles rr
         ON rr.org_id = m.org_id AND rr.room_id = m.room_id
        AND rr.actor_type = 'employee' AND rr.actor_id = e.id
       WHERE m.org_id = ? AND m.room_id = ? AND m.status = 'active'
         AND COALESCE(rr.role, 'member') != 'agent_readonly'
       ORDER BY m.joined_at ASC, e.id ASC`,
    )
    .bind(orgId, roomId)
    .all<{ employee_id: string }>();

  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of results ?? []) {
    if (!seen.has(row.employee_id)) {
      seen.add(row.employee_id);
      out.push(row.employee_id);
    }
  }
  return out;
}

interface ActiveCircuitBreakerState {
  roomWideTripped: boolean;
  roomWideReason: string | null;
  trippedEmployees: Set<string>;
}

async function loadActiveCircuitBreakerTrippedEmployees(
  db: Pick<D1Database, "prepare">,
  orgId: string,
  roomId: string,
): Promise<ActiveCircuitBreakerState> {
  const trippedEmployees = new Set<string>();
  let roomWideTripped = false;
  let roomWideReason: string | null = null;
  const rows = await db
    .prepare(
      `SELECT employee_id, trip_reason
       FROM v9_circuit_breaker_trips
       WHERE org_id = ? AND room_id = ? AND status = 'tripped'
       ORDER BY tripped_at DESC`,
    )
    .bind(orgId, roomId)
    .all<{ employee_id: string | null; trip_reason: string }>()
    .catch(() => ({ results: [] as Array<{ employee_id: string | null; trip_reason: string }> }));

  for (const row of rows.results ?? []) {
    if (row.employee_id === null || row.employee_id.trim().length === 0) {
      roomWideTripped = true;
      if (roomWideReason === null) {
        roomWideReason = row.trip_reason;
      }
    } else {
      trippedEmployees.add(row.employee_id);
    }
  }
  return { roomWideTripped, roomWideReason, trippedEmployees };
}

function detectBranchLeaseOverlaps(
  branches: ReadonlyArray<Pick<ValidatedBranchDraft, "branch_key" | "role" | "lease_globs">>,
): V10SwarmLeaseConflict[] {
  const leased = branches.filter((b) => b.lease_globs.length > 0);
  const conflicts: V10SwarmLeaseConflict[] = [];
  for (let i = 0; i < leased.length; i += 1) {
    const left = leased[i]!;
    for (let j = i + 1; j < leased.length; j += 1) {
      const right = leased[j]!;
      if (!globListsOverlap(left.lease_globs, right.lease_globs)) {
        continue;
      }
      const overlappingPairs: Array<{ left_glob: string; right_glob: string }> = [];
      for (const lg of left.lease_globs) {
        for (const rg of right.lease_globs) {
          if (globsOverlap(lg, rg)) {
            overlappingPairs.push({ left_glob: lg, right_glob: rg });
          }
        }
      }
      conflicts.push({
        left_branch_key: left.branch_key,
        right_branch_key: right.branch_key,
        left_globs: [...left.lease_globs],
        right_globs: [...right.lease_globs],
        overlapping_pairs: overlappingPairs,
      });
    }
  }
  return conflicts;
}

function allocateBranchBudgets(
  totalBudgetMicrocents: number,
  branches: ValidatedBranchDraft[],
): { ok: true; branches: AllocatedBranchDraft[] } | { ok: false; message: string } {
  const totalBig = BigInt(totalBudgetMicrocents);
  let explicitSumBig = 0n;
  let unassignedCount = 0;

  for (const branch of branches) {
    if (branch.allocated_microcents !== undefined) {
      explicitSumBig += BigInt(branch.allocated_microcents);
    } else {
      unassignedCount += 1;
    }
  }

  if (explicitSumBig > totalBig) {
    return {
      ok: false,
      message: `Sum of branch allocated_microcents (${explicitSumBig.toString()}) exceeds total_budget_microcents (${totalBig.toString()}).`,
    };
  }

  const remainingBig = totalBig - explicitSumBig;
  const baseShareBig = unassignedCount > 0 ? remainingBig / BigInt(unassignedCount) : 0n;
  const remainderBig = unassignedCount > 0 ? remainingBig % BigInt(unassignedCount) : 0n;
  let unassignedSeen = 0n;

  const allocated: AllocatedBranchDraft[] = branches.map((branch) => {
    if (branch.allocated_microcents !== undefined) {
      return { ...branch, allocated_microcents: branch.allocated_microcents };
    }
    const shareBig = baseShareBig + (unassignedSeen < remainderBig ? 1n : 0n);
    unassignedSeen += 1n;
    return {
      ...branch,
      allocated_microcents: Number(shareBig),
    };
  });

  return { ok: true, branches: allocated };
}

function serializeSwarmBranch(row: SwarmBranchRow): V10SwarmBranch {
  const remaining = Math.max(0, row.allocated_microcents - row.spent_microcents);
  return {
    id: row.id,
    swarm_id: row.swarm_id,
    org_id: row.org_id,
    room_id: row.room_id,
    branch_key: row.branch_key,
    title: row.title,
    role: row.role,
    task_id: row.task_id ?? null,
    assignee_employee_id: row.assignee_employee_id ?? null,
    lease_globs: parseJsonStringArraySafe(row.lease_globs_json),
    lease_epoch: row.lease_epoch,
    worktree_label: `swarm/${row.swarm_id}/${row.branch_key}`,
    allocated_microcents: row.allocated_microcents,
    spent_microcents: row.spent_microcents,
    remaining_microcents: remaining,
    status: row.status,
    summary: row.summary,
    critique_notes: row.critique_notes,
    output_json: stripInternalDlpFlags(parseJsonObjectSafe(row.output_json)),
    artifact_id: row.artifact_id ?? null,
    worktree_receipt_sha256: row.worktree_receipt_sha256 ?? null,
    lease_expires_at: row.lease_expires_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function countBranchesByStatus(branches: readonly V10SwarmBranch[]): V10SwarmBranchCounts {
  const counts: V10SwarmBranchCounts = {
    total: branches.length,
    pending: 0,
    running: 0,
    submitted: 0,
    critiqued: 0,
    budget_tripped: 0,
    recovered: 0,
    failed: 0,
  };
  for (const branch of branches) {
    counts[branch.status] += 1;
  }
  return counts;
}

function serializeSwarmRun(row: SwarmRunRow, branches: V10SwarmBranch[]): V10SwarmRun {
  const remaining = Math.max(0, row.total_budget_microcents - row.spent_microcents);
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    goal: row.goal,
    topology: row.topology,
    stage: row.stage,
    current_round: row.current_round,
    max_rounds: row.max_rounds,
    total_budget_microcents: row.total_budget_microcents,
    spent_microcents: row.spent_microcents,
    remaining_microcents: remaining,
    eval_suite_id: row.eval_suite_id ?? null,
    latest_eval_run_id: row.latest_eval_run_id ?? null,
    latest_eval_score: row.latest_eval_score ?? null,
    synthesis_summary: row.synthesis_summary,
    synthesis_output_json: parseJsonObjectSafe(row.synthesis_output_json),
    created_by_type: row.created_by_type,
    created_by_id: row.created_by_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    branch_counts: countBranchesByStatus(branches),
    branches,
  };
}

async function loadSwarmBranches(
  db: Pick<D1Database, "prepare">,
  orgId: string,
  roomId: string,
  swarmId: string,
): Promise<SwarmBranchRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, swarm_id, org_id, room_id, branch_key, title, role, task_id,
              assignee_employee_id, lease_globs_json, lease_epoch, allocated_microcents,
              spent_microcents, status, summary, critique_notes, output_json,
              artifact_id, worktree_receipt_sha256, lease_expires_at, created_at, updated_at
       FROM v10_swarm_branches
       WHERE swarm_id = ? AND org_id = ? AND room_id = ?
       ORDER BY created_at ASC, id ASC`,
    )
    .bind(swarmId, orgId, roomId)
    .all<SwarmBranchRow>();
  return results ?? [];
}

interface TaskAssignAuthority {
  actorType: "human" | "employee";
  actorId: string;
}

type MintBranchTaskAndLeaseResult =
  | { ok: true; taskId: string | null; lease: LeaseAcquisitionRecord }
  | {
      ok: false;
      branchKey: string;
      reason: string;
      holders?: Array<{
        employee_id: string;
        task_id: string;
        paths: string[];
        expires_at: string;
      }>;
      taskId: string | null;
    };

async function resolveTaskAssignAuthority(
  env: Env,
  actor: RoomActor,
  swarmCreatedBy?: { type: "human" | "employee"; id: string },
): Promise<TaskAssignAuthority | null> {
  if (actor.actorType === "human" && isId(actor.actorId, "usr")) {
    if (await isHumanOrgOwnerOrAdmin(env, actor.orgId, actor.actorId)) {
      return { actorType: "human", actorId: actor.actorId };
    }
  }
  if (swarmCreatedBy && swarmCreatedBy.type === "human" && isId(swarmCreatedBy.id, "usr")) {
    if (await isHumanOrgOwnerOrAdmin(env, actor.orgId, swarmCreatedBy.id)) {
      return { actorType: "human", actorId: swarmCreatedBy.id };
    }
  }
  const orgRow = await env.DB.prepare(
    `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
  )
    .bind(actor.orgId)
    .first<{ created_by_user_id: string }>()
    .catch(() => null);
  if (orgRow && isId(orgRow.created_by_user_id, "usr")) {
    return { actorType: "human", actorId: orgRow.created_by_user_id };
  }
  if (actor.actorType === "human" && isId(actor.actorId, "usr")) {
    return { actorType: "human", actorId: actor.actorId };
  }
  return null;
}

async function mintBranchTaskAndLease(input: {
  env: Env;
  actor: RoomActor;
  assignAuthority: TaskAssignAuthority | null;
  swarmId: string;
  goal: string;
  topology: V10SwarmTopology;
  repo: string;
  leaseTtlS: number;
  branch: AllocatedBranchDraft;
}): Promise<MintBranchTaskAndLeaseResult> {
  const emptyLease: LeaseAcquisitionRecord = {
    branch_key: input.branch.branch_key,
    task_id: null,
    lease_id: null,
    repo: input.repo,
    lease_globs: input.branch.lease_globs,
    lease_expires_at: null,
    mode:
      input.topology === "tournament"
        ? "tournament_isolated"
        : input.branch.lease_globs.length > 0
          ? "exclusive"
          : "none",
  };

  if (!input.env.TASK || typeof input.env.TASK.getByName !== "function") {
    return { ok: true, taskId: null, lease: emptyLease };
  }

  const requiresExclusiveLease =
    input.topology === "fan_out_debate_synthesize" &&
    Boolean(input.branch.assignee_employee_id) &&
    input.branch.lease_globs.length > 0 &&
    input.branch.lease_globs.length <= MAX_LEASE_PATHS;

  let taskStub: ReturnType<Env["TASK"]["getByName"]>;
  let created: Awaited<ReturnType<ReturnType<Env["TASK"]["getByName"]>["execute"]>>;
  try {
    taskStub = input.env.TASK.getByName(`tasks:${input.actor.orgId}`);
    created = await taskStub.execute({
      orgId: input.actor.orgId,
      actorType: input.actor.actorType,
      actorId: input.actor.actorId,
      idempotencyKey: await makeSwarmIdemKey("v10_swm_cr", input.swarmId, input.branch.branch_key),
      command: "create",
      taskId: null,
      assigneeId: null,
      title: input.branch.title.slice(0, 120),
      objective:
        `[Swarm ${input.swarmId} | ${input.branch.role}:${input.branch.branch_key}] ${input.goal}`.slice(
          0,
          2000,
        ),
      roomId: input.actor.roomId,
      dependsOn: [],
      expectedRoomId: input.actor.roomId,
    });
  } catch {
    if (requiresExclusiveLease) {
      return {
        ok: false,
        branchKey: input.branch.branch_key,
        reason: "TASK_CREATION_ERROR",
        taskId: null,
      };
    }
    return { ok: true, taskId: null, lease: emptyLease };
  }

  if (created.decision !== "ALLOW" || !created.taskId) {
    if (requiresExclusiveLease) {
      return {
        ok: false,
        branchKey: input.branch.branch_key,
        reason: created.reason || "TASK_CREATION_DENIED",
        taskId: null,
      };
    }
    return { ok: true, taskId: null, lease: emptyLease };
  }

  const taskId = created.taskId;
  const leaseRecord: LeaseAcquisitionRecord = {
    ...emptyLease,
    task_id: taskId,
  };

  if (input.branch.assignee_employee_id && input.assignAuthority) {
    await taskStub
      .execute({
        orgId: input.actor.orgId,
        actorType: input.assignAuthority.actorType,
        actorId: input.assignAuthority.actorId,
        idempotencyKey: await makeSwarmIdemKey(
          "v10_swm_asg",
          input.swarmId,
          input.branch.branch_key,
        ),
        command: "assign",
        taskId,
        assigneeId: input.branch.assignee_employee_id,
        title: null,
        objective: null,
        roomId: input.actor.roomId,
        dependsOn: [],
        expectedRoomId: input.actor.roomId,
      })
      .catch(() => null);
  }

  if (requiresExclusiveLease && input.branch.assignee_employee_id) {
    let leaseRes: Awaited<ReturnType<typeof taskStub.acquireLease>>;
    try {
      leaseRes = await taskStub.acquireLease({
        orgId: input.actor.orgId,
        employeeId: input.branch.assignee_employee_id,
        taskId,
        repo: input.repo,
        paths: input.branch.lease_globs,
        ttlS: input.leaseTtlS,
        idempotencyKey: await makeSwarmIdemKey(
          "v10_swm_lse",
          input.swarmId,
          input.branch.branch_key,
        ),
      });
    } catch {
      return {
        ok: false,
        branchKey: input.branch.branch_key,
        reason: "LEASE_ACQUISITION_ERROR",
        taskId,
      };
    }
    if (!leaseRes || leaseRes.decision !== "ALLOW" || !leaseRes.lease) {
      return {
        ok: false,
        branchKey: input.branch.branch_key,
        reason: leaseRes?.reason ?? "LEASE_CONFLICT",
        ...(leaseRes?.holders ? { holders: leaseRes.holders } : {}),
        taskId,
      };
    }
    leaseRecord.lease_id = leaseRes.lease.leaseId;
    leaseRecord.lease_expires_at = leaseRes.lease.expiresAt;
  }

  return { ok: true, taskId, lease: leaseRecord };
}

async function releaseSwarmTaskLeasesBestEffort(
  env: Env,
  orgId: string,
  roomId: string,
  branches: readonly SwarmBranchRow[],
): Promise<void> {
  if (!env.TASK || typeof env.TASK.getByName !== "function") {
    return;
  }
  const taskStub = env.TASK.getByName(`tasks:${orgId}`);
  const branchTaskIds = new Set(
    branches.map((b) => b.task_id).filter((id): id is string => typeof id === "string"),
  );
  if (branchTaskIds.size === 0) {
    return;
  }
  const assigneeIds = new Set(
    branches
      .map((b) => b.assignee_employee_id)
      .filter((id): id is string => typeof id === "string" && isId(id, "emp")),
  );
  for (const empId of assigneeIds) {
    try {
      const listed = await taskStub.listLeases({
        orgId,
        employeeId: empId,
        roomId,
        onlyMine: true,
      });
      if (listed.decision !== "ALLOW" || !Array.isArray(listed.leases)) {
        continue;
      }
      for (const lease of listed.leases) {
        if (!branchTaskIds.has(lease.taskId) || lease.status !== "active") {
          continue;
        }
        await taskStub
          .releaseLease({
            orgId,
            employeeId: empId,
            leaseId: lease.leaseId,
            idempotencyKey: await makeSwarmIdemKey("v10_swm_rel", lease.leaseId),
          })
          .catch(() => null);
      }
    } catch {
      // Best-effort cleanup only.
    }
  }
}

function extractStringListParam(
  params: Record<string, unknown> | undefined,
  primaryKey: string,
  aliasKey: string,
): string[] {
  if (!params) return [];
  const raw = params[primaryKey] ?? params[aliasKey];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
}

function validateEvalCandidateInput(
  rawCandidate: unknown,
  fallbackSummary: string,
  fallbackLeaseGlobs: string[],
  fallbackArtifactId: string | null,
  fallbackWorktreeReceipt: string | null,
): { ok: true; candidate: ValidatedEvalCandidate } | { ok: false; message: string } {
  if (rawCandidate !== undefined && rawCandidate !== null) {
    if (typeof rawCandidate !== "object" || Array.isArray(rawCandidate)) {
      return { ok: false, message: "candidate must be a JSON object." };
    }
  }
  const obj =
    rawCandidate && typeof rawCandidate === "object" && !Array.isArray(rawCandidate)
      ? (rawCandidate as Record<string, unknown>)
      : {};

  let content = fallbackSummary;
  if (obj.content !== undefined && obj.content !== null) {
    if (typeof obj.content !== "string" || obj.content.length > 32_768) {
      return { ok: false, message: "candidate.content must be a string (<= 32768 chars)." };
    }
    content = obj.content;
  }

  let artifactSummary = "";
  if (obj.artifact_summary !== undefined && obj.artifact_summary !== null) {
    if (typeof obj.artifact_summary !== "string" || obj.artifact_summary.length > 8_192) {
      return {
        ok: false,
        message: "candidate.artifact_summary must be a string (<= 8192 chars).",
      };
    }
    artifactSummary = obj.artifact_summary;
  }

  let testsPassed = false;
  if (obj.tests_passed !== undefined && obj.tests_passed !== null) {
    if (typeof obj.tests_passed !== "boolean") {
      return { ok: false, message: "candidate.tests_passed must be a boolean." };
    }
    testsPassed = obj.tests_passed;
  }

  let testOutput = "";
  if (obj.test_output !== undefined && obj.test_output !== null) {
    if (typeof obj.test_output !== "string" || obj.test_output.length > 16_384) {
      return { ok: false, message: "candidate.test_output must be a string (<= 16384 chars)." };
    }
    testOutput = obj.test_output;
  }

  let worktreeId: string | null = null;
  if (obj.worktree_id !== undefined && obj.worktree_id !== null && obj.worktree_id !== "") {
    if (typeof obj.worktree_id !== "string" || obj.worktree_id.trim().length > 128) {
      return { ok: false, message: "candidate.worktree_id must be a string." };
    }
    worktreeId = obj.worktree_id.trim();
  }

  let worktreeReceiptSha256: string | null = fallbackWorktreeReceipt;
  if (
    obj.worktree_receipt_sha256 !== undefined &&
    obj.worktree_receipt_sha256 !== null &&
    obj.worktree_receipt_sha256 !== ""
  ) {
    if (
      typeof obj.worktree_receipt_sha256 !== "string" ||
      !HEX64_RE.test(obj.worktree_receipt_sha256.trim())
    ) {
      return {
        ok: false,
        message: "candidate.worktree_receipt_sha256 must be a 64-character hex SHA-256 digest.",
      };
    }
    worktreeReceiptSha256 = obj.worktree_receipt_sha256.trim().toLowerCase();
  }

  let taskId: string | null = null;
  if (obj.task_id !== undefined && obj.task_id !== null && obj.task_id !== "") {
    if (typeof obj.task_id !== "string" || obj.task_id.trim().length > 128) {
      return { ok: false, message: "candidate.task_id must be a string." };
    }
    taskId = obj.task_id.trim();
  }

  let artifactId: string | null = fallbackArtifactId;
  if (obj.artifact_id !== undefined && obj.artifact_id !== null && obj.artifact_id !== "") {
    if (typeof obj.artifact_id !== "string" || obj.artifact_id.trim().length > 128) {
      return { ok: false, message: "candidate.artifact_id must be a string." };
    }
    artifactId = obj.artifact_id.trim();
  }

  const modifiedPaths: string[] = [];
  if (obj.modified_paths !== undefined && obj.modified_paths !== null) {
    if (!Array.isArray(obj.modified_paths) || obj.modified_paths.length > MAX_CANDIDATE_PATHS) {
      return {
        ok: false,
        message: `candidate.modified_paths must be an array of at most ${MAX_CANDIDATE_PATHS} paths.`,
      };
    }
    for (const item of obj.modified_paths) {
      if (typeof item !== "string" || item.trim().length === 0 || item.length > 400) {
        return {
          ok: false,
          message:
            "Each entry in candidate.modified_paths must be a non-empty string (<= 400 chars).",
        };
      }
      modifiedPaths.push(item.trim());
    }
  }

  let activeLeaseGlobs = [...fallbackLeaseGlobs];
  if (obj.active_lease_globs !== undefined && obj.active_lease_globs !== null) {
    if (
      !Array.isArray(obj.active_lease_globs) ||
      obj.active_lease_globs.length > MAX_CANDIDATE_PATHS
    ) {
      return {
        ok: false,
        message: `candidate.active_lease_globs must be an array of at most ${MAX_CANDIDATE_PATHS} globs.`,
      };
    }
    activeLeaseGlobs = [];
    for (const item of obj.active_lease_globs) {
      if (typeof item !== "string" || item.trim().length === 0 || item.length > 200) {
        return {
          ok: false,
          message:
            "Each entry in candidate.active_lease_globs must be a non-empty string (<= 200 chars).",
        };
      }
      activeLeaseGlobs.push(item.trim());
    }
  }

  let costMicrocents = 0;
  if (obj.cost_microcents !== undefined && obj.cost_microcents !== null) {
    if (
      typeof obj.cost_microcents !== "number" ||
      !Number.isSafeInteger(obj.cost_microcents) ||
      obj.cost_microcents < 0
    ) {
      return {
        ok: false,
        message: "candidate.cost_microcents must be a non-negative safe integer.",
      };
    }
    costMicrocents = obj.cost_microcents;
  }

  return {
    ok: true,
    candidate: {
      content,
      artifact_summary: artifactSummary,
      tests_passed: testsPassed,
      test_output: testOutput,
      worktree_id: worktreeId,
      worktree_receipt_sha256: worktreeReceiptSha256,
      task_id: taskId,
      artifact_id: artifactId,
      modified_paths: modifiedPaths,
      active_lease_globs: activeLeaseGlobs,
      cost_microcents: costMicrocents,
    },
  };
}

async function loadRoomArtifactTextIfPresent(
  env: Env,
  orgId: string,
  roomId: string,
  artifactRef: string | null,
): Promise<string> {
  if (!artifactRef || !isId(artifactRef, "art")) {
    return "";
  }
  const versionRow = await env.DB.prepare(
    `SELECT av.r2_key, av.media_type
     FROM artifacts a
     JOIN artifact_versions av
       ON av.org_id = a.org_id
      AND av.artifact_id = a.id
      AND av.version = a.canonical_version
     WHERE a.org_id = ? AND a.room_id = ? AND a.id = ?
     LIMIT 1`,
  )
    .bind(orgId, roomId, artifactRef)
    .first<{ r2_key: string; media_type: string }>()
    .catch(() => null);

  if (!versionRow) {
    return "";
  }
  if (
    versionRow.media_type !== "text/plain" &&
    versionRow.media_type !== "text/markdown" &&
    versionRow.media_type !== "application/json"
  ) {
    return `[binary_artifact:${artifactRef}:${versionRow.media_type}]`;
  }
  const bucket = (env as Env & { ARTIFACTS?: R2Bucket }).ARTIFACTS;
  if (!bucket || typeof bucket.get !== "function") {
    return `[artifact_ref:${artifactRef}]`;
  }
  try {
    const obj = await bucket.get(versionRow.r2_key);
    if (!obj) return "";
    return await obj.text();
  } catch {
    return "";
  }
}

interface SwarmWorktreeRow {
  id: string;
  task_id: string | null;
  artifact_id: string | null;
  employee_id: string;
  repo_slug: string;
  branch_name: string;
  status: string;
  exit_code: number;
  verified_receipt_sha256: string | null;
  target_paths_json: string;
}

interface VerifiedSwarmLeases {
  globs: string[];
  leasesByTaskAndEmp: Map<string, string[]>;
  error: string | null;
}

async function resolveSwarmVerifiedTaskLeases(
  env: Env,
  actor: RoomActor,
  activeBranches: readonly SwarmBranchRow[],
  taskId: string | null,
  nowMs: number,
): Promise<VerifiedSwarmLeases> {
  const swarmTaskIds = new Set(
    activeBranches
      .map((b) => b.task_id)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  const terminalTaskIds = new Set<string>();

  if (taskId) {
    if (swarmTaskIds.size > 0 && !swarmTaskIds.has(taskId)) {
      return {
        globs: [],
        leasesByTaskAndEmp: new Map(),
        error: "Referenced task_id does not belong to any active branch of this swarm.",
      };
    }
    const taskRow = await env.DB.prepare(
      `SELECT id, room_id, state FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(actor.orgId, taskId)
      .first<{ id: string; room_id: string | null; state: string }>()
      .catch(() => null);
    if (taskRow) {
      if (taskRow.room_id !== actor.roomId) {
        return {
          globs: [],
          leasesByTaskAndEmp: new Map(),
          error: "Referenced task_id does not belong to this room.",
        };
      }
      if (TERMINAL_TASK_STATES.has(taskRow.state)) {
        return {
          globs: [],
          leasesByTaskAndEmp: new Map(),
          error: `Referenced task_id is in terminal state '${taskRow.state}'.`,
        };
      }
    }
  } else {
    const roomTasksRes = await env.DB.prepare(
      `SELECT id, state FROM tasks WHERE org_id = ? AND room_id = ?`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<{ id: string; state: string }>()
      .catch(() => ({ results: [] as Array<{ id: string; state: string }> }));
    for (const row of roomTasksRes.results ?? []) {
      if (TERMINAL_TASK_STATES.has(row.state)) {
        terminalTaskIds.add(row.id);
      }
    }
  }

  const candidateEmployees = new Set<string>();
  if (actor.actorType === "employee" && isId(actor.actorId, "emp")) {
    candidateEmployees.add(actor.actorId);
  }
  for (const branch of activeBranches) {
    if (branch.assignee_employee_id && isId(branch.assignee_employee_id, "emp")) {
      candidateEmployees.add(branch.assignee_employee_id);
    }
  }

  const verifiedGlobs = new Set<string>();
  const leasesByTaskAndEmp = new Map<string, string[]>();

  if (env.TASK && typeof env.TASK.getByName === "function" && candidateEmployees.size > 0) {
    const orgStub = env.TASK.getByName(`tasks:${actor.orgId}`);
    for (const empId of candidateEmployees) {
      try {
        const res = await orgStub.listLeases({
          orgId: actor.orgId,
          employeeId: empId,
          roomId: actor.roomId,
          onlyMine: true,
        });
        if (res && res.decision === "ALLOW" && Array.isArray(res.leases)) {
          for (const lease of res.leases) {
            const holder = (lease as { holderId?: string }).holderId ?? lease.employeeId;
            const expiresOk =
              typeof lease.expiresAt === "string" && Date.parse(lease.expiresAt) > nowMs;
            const statusOk = lease.status === undefined || lease.status === "active";
            const taskMatches = taskId
              ? lease.taskId === taskId
              : swarmTaskIds.size > 0
                ? swarmTaskIds.has(lease.taskId) && !terminalTaskIds.has(lease.taskId)
                : !terminalTaskIds.has(lease.taskId);
            if (holder === empId && statusOk && expiresOk && taskMatches) {
              const key = `${lease.taskId}:${empId}`;
              const taskPaths = leasesByTaskAndEmp.get(key) ?? [];
              for (const g of lease.paths ?? []) {
                if (typeof g === "string" && g.trim()) {
                  const trimmed = g.trim();
                  verifiedGlobs.add(trimmed);
                  if (!taskPaths.includes(trimmed)) {
                    taskPaths.push(trimmed);
                  }
                }
              }
              leasesByTaskAndEmp.set(key, taskPaths);
            }
          }
        }
      } catch {
        // Fail closed below if no verified leases resolved.
      }
    }
  }

  if (verifiedGlobs.size === 0) {
    return {
      globs: [],
      leasesByTaskAndEmp,
      error: "No verified active TaskDO file leases found for this swarm in this room.",
    };
  }
  return { globs: Array.from(verifiedGlobs), leasesByTaskAndEmp, error: null };
}

async function loadSwarmScopedWorktrees(
  db: Pick<D1Database, "prepare">,
  orgId: string,
  roomId: string,
  swarmId: string,
  swarmTaskIds: readonly string[],
  swarmArtifactIds: readonly string[],
): Promise<SwarmWorktreeRow[]> {
  const clauses: string[] = [`branch_name LIKE ?`, `repo_slug = ?`];
  const bindings: unknown[] = [orgId, roomId, `swarm/${swarmId}/%`, `swarm/${swarmId}`];

  if (swarmTaskIds.length > 0) {
    clauses.push(`task_id IN (${swarmTaskIds.map(() => "?").join(", ")})`);
    bindings.push(...swarmTaskIds);
  }
  if (swarmArtifactIds.length > 0) {
    clauses.push(`artifact_id IN (${swarmArtifactIds.map(() => "?").join(", ")})`);
    bindings.push(...swarmArtifactIds);
  }

  const res = await db
    .prepare(
      `SELECT id, task_id, artifact_id, employee_id, repo_slug, branch_name,
              status, exit_code, verified_receipt_sha256, target_paths_json
       FROM v9_cloud_worktrees
       WHERE org_id = ? AND room_id = ? AND (${clauses.join(" OR ")})
       ORDER BY created_at DESC, id DESC
       LIMIT 100`,
    )
    .bind(...bindings)
    .all<SwarmWorktreeRow>()
    .catch(() => ({ results: [] as SwarmWorktreeRow[] }));

  return res.results ?? [];
}

async function evaluateSwarmRubricCandidate(input: {
  env: Env;
  actor: RoomActor;
  swarm: SwarmRunRow;
  branches: readonly SwarmBranchRow[];
  suite: RubricEvalSuiteRow;
  candidate: ValidatedEvalCandidate;
  rawSynthesisSummary: string;
  rawSynthesisOutputObj: Record<string, unknown>;
}): Promise<RubricEvalRecord> {
  const {
    env,
    actor,
    swarm,
    branches,
    suite,
    candidate,
    rawSynthesisSummary,
    rawSynthesisOutputObj,
  } = input;
  const nowMs = Date.now();
  const targetRef = `swarm/${swarm.id}/round/${swarm.current_round}`;

  const activeBranches = branches.filter(
    (b) => b.status !== "budget_tripped" && b.status !== "failed",
  );
  const swarmTaskIds = Array.from(
    new Set(
      activeBranches
        .map((b) => b.task_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  );
  const swarmTaskIdSet = new Set(swarmTaskIds);
  const swarmArtifactIds = Array.from(
    new Set(
      activeBranches
        .map((b) => b.artifact_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  );
  const swarmArtifactIdSet = new Set(swarmArtifactIds);
  const swarmBranchPrefix = `swarm/${swarm.id}/`;
  const swarmDefaultRepo = `swarm/${swarm.id}`;

  const worktreeBelongsToSwarm = (w: SwarmWorktreeRow): boolean => {
    if (w.task_id !== null && w.task_id.length > 0) {
      return swarmTaskIdSet.has(w.task_id);
    }
    if (w.branch_name.startsWith(swarmBranchPrefix) || w.repo_slug === swarmDefaultRepo) {
      return true;
    }
    if (w.artifact_id !== null && swarmArtifactIdSet.has(w.artifact_id)) {
      return true;
    }
    return false;
  };

  const extraBranchArtifactIds = swarmArtifactIds.filter((id) => id !== candidate.artifact_id);

  const [artifactText, branchArtifactTexts, ledgerRow, rawSwarmWorktrees] = await Promise.all([
    loadRoomArtifactTextIfPresent(env, actor.orgId, actor.roomId, candidate.artifact_id),
    Promise.all(
      extraBranchArtifactIds.map((artId) =>
        loadRoomArtifactTextIfPresent(env, actor.orgId, actor.roomId, artId),
      ),
    ),
    env.DB.prepare(
      `SELECT COALESCE(SUM(cost_microcents), 0) AS spent
       FROM v9_finops_microcent_ledger
       WHERE org_id = ? AND room_id = ?`,
    )
      .bind(actor.orgId, actor.roomId)
      .first<{ spent: number | null }>()
      .catch(() => null),
    loadSwarmScopedWorktrees(
      env.DB,
      actor.orgId,
      actor.roomId,
      swarm.id,
      swarmTaskIds,
      swarmArtifactIds,
    ),
  ]);

  const textParts: string[] = [
    candidate.content,
    candidate.artifact_summary,
    candidate.test_output,
    artifactText,
    ...branchArtifactTexts,
  ];
  if (rawSynthesisSummary && rawSynthesisSummary !== candidate.content) {
    textParts.push(rawSynthesisSummary);
  }
  textParts.push(...extractScannableJsonStrings(rawSynthesisOutputObj));

  let anyBranchRecordedDlpViolation = false;
  for (const branch of activeBranches) {
    if (branchHasRecordedDlpViolation(branch)) {
      anyBranchRecordedDlpViolation = true;
    }
    if (branch.summary.trim().length > 0) {
      textParts.push(branch.summary);
    }
    if (branch.critique_notes.trim().length > 0) {
      textParts.push(branch.critique_notes);
    }
    const branchOutputObj = stripInternalDlpFlags(parseJsonObjectSafe(branch.output_json));
    textParts.push(...extractScannableJsonStrings(branchOutputObj));
  }

  const scannableText = textParts.filter((s) => s.length > 0).join("\n");
  const hasNonEmptyDlpInput = scannableText.trim().length > 0;

  const swarmWorktrees = rawSwarmWorktrees.filter(worktreeBelongsToSwarm);
  let matchedWorktrees: SwarmWorktreeRow[] = [];
  let testsReceiptVerified = false;
  let testsReceiptReason = "Missing passing test receipt (candidate.tests_passed !== true).";

  if (candidate.tests_passed) {
    if (candidate.worktree_id !== null) {
      const exactRow =
        swarmWorktrees.find((w) => w.id === candidate.worktree_id) ??
        (await env.DB.prepare(
          `SELECT id, task_id, artifact_id, employee_id, repo_slug, branch_name,
                  status, exit_code, verified_receipt_sha256, target_paths_json
           FROM v9_cloud_worktrees
           WHERE org_id = ? AND room_id = ? AND id = ?
           LIMIT 1`,
        )
          .bind(actor.orgId, actor.roomId, candidate.worktree_id)
          .first<SwarmWorktreeRow>()
          .catch(() => null));

      if (!exactRow) {
        testsReceiptVerified = false;
        testsReceiptReason = `Referenced Cloud Worktree '${redactSwarmText(candidate.worktree_id)}' was not found in this room.`;
      } else if (!worktreeBelongsToSwarm(exactRow)) {
        testsReceiptVerified = false;
        testsReceiptReason = `Referenced Cloud Worktree '${exactRow.id}' does not belong to swarm '${swarm.id}'.`;
      } else if (exactRow.status !== "completed" || exactRow.exit_code !== 0) {
        testsReceiptVerified = false;
        testsReceiptReason = `Cloud Worktree '${exactRow.id}' did not pass (status=${exactRow.status}, exit_code=${exactRow.exit_code}).`;
      } else if (
        candidate.worktree_receipt_sha256 !== null &&
        (!exactRow.verified_receipt_sha256 ||
          exactRow.verified_receipt_sha256.toLowerCase() !== candidate.worktree_receipt_sha256)
      ) {
        testsReceiptVerified = false;
        testsReceiptReason =
          "worktree_receipt_sha256 does not match Cloud Worktree verified_receipt_sha256.";
      } else {
        matchedWorktrees = [exactRow];
        testsReceiptVerified = true;
        testsReceiptReason = `Verified passing Cloud Worktree execution receipt (${exactRow.id}, exit_code=0).`;
      }
    } else if (actor.actorType === "human") {
      testsReceiptVerified = true;
      testsReceiptReason = "Verified passing test execution receipt attested by human reviewer.";
    } else if (candidate.worktree_receipt_sha256 !== null) {
      const targetRow =
        swarmWorktrees.find(
          (w) =>
            typeof w.verified_receipt_sha256 === "string" &&
            w.verified_receipt_sha256.toLowerCase() === candidate.worktree_receipt_sha256,
        ) ?? null;

      if (!targetRow) {
        testsReceiptVerified = false;
        testsReceiptReason = `worktree_receipt_sha256 did not match any verified Cloud Worktree belonging to swarm '${swarm.id}'.`;
      } else if (targetRow.status !== "completed" || targetRow.exit_code !== 0) {
        testsReceiptVerified = false;
        testsReceiptReason = `Matched Cloud Worktree '${targetRow.id}' did not pass (status=${targetRow.status}, exit_code=${targetRow.exit_code}).`;
      } else {
        matchedWorktrees = [targetRow];
        testsReceiptVerified = true;
        testsReceiptReason = `Verified passing Cloud Worktree execution receipt (${targetRow.id}, exit_code=0).`;
      }
    } else if (swarmWorktrees.length > 0) {
      const latestByScope = new Map<string, SwarmWorktreeRow>();
      for (const wt of swarmWorktrees) {
        const scopeKey = wt.task_id ?? wt.branch_name ?? wt.id;
        if (!latestByScope.has(scopeKey)) {
          latestByScope.set(scopeKey, wt);
        }
      }
      const latestRows = Array.from(latestByScope.values());
      const failedRow = latestRows.find((w) => w.status !== "completed" || w.exit_code !== 0);
      if (failedRow) {
        testsReceiptVerified = false;
        testsReceiptReason = `Latest Cloud Worktree '${failedRow.id}' for swarm '${swarm.id}' did not pass (status=${failedRow.status}, exit_code=${failedRow.exit_code}).`;
      } else {
        matchedWorktrees = latestRows;
        testsReceiptVerified = true;
        testsReceiptReason = `Verified passing swarm Cloud Worktree execution receipt (${latestRows.map((w) => w.id).join(", ")}, exit_code=0).`;
      }
    } else {
      testsReceiptVerified = false;
      testsReceiptReason = `Employee evaluation requires a verified completed (exit_code=0) Cloud Worktree receipt belonging to swarm '${swarm.id}'.`;
    }
  }

  const worktreePaths = Array.from(
    new Set(matchedWorktrees.flatMap((w) => parseJsonStringArraySafe(w.target_paths_json))),
  );
  const effectiveModifiedPaths =
    candidate.modified_paths.length > 0 ? candidate.modified_paths : worktreePaths;

  const leasedBranches = activeBranches.filter(
    (b) => parseJsonStringArraySafe(b.lease_globs_json).length > 0,
  );

  let verifiedLeaseGlobs = candidate.active_lease_globs;
  let verifiedLeasesByTaskAndEmp = new Map<string, string[]>();
  let leaseVerificationError: string | null = null;
  if (
    actor.actorType === "employee" &&
    (effectiveModifiedPaths.length > 0 || candidate.task_id !== null || leasedBranches.length > 0)
  ) {
    const resolvedLeases = await resolveSwarmVerifiedTaskLeases(
      env,
      actor,
      activeBranches,
      candidate.task_id,
      nowMs,
    );
    verifiedLeaseGlobs = resolvedLeases.globs;
    verifiedLeasesByTaskAndEmp = resolvedLeases.leasesByTaskAndEmp;
    if ((effectiveModifiedPaths.length > 0 || leasedBranches.length > 0) && resolvedLeases.error) {
      leaseVerificationError = resolvedLeases.error;
    }
  }

  const roomLedgerSpent = Math.max(0, Math.floor(Number(ledgerRow?.spent ?? 0)));
  const effectiveCostMicrocents = Math.max(
    candidate.cost_microcents,
    swarm.spent_microcents,
    roomLedgerSpent,
  );

  const criteria = parseCriteriaJsonSafe(suite.criteria_json);
  const criteriaResults: CriterionEvaluationResult[] = criteria.map((criterion) => {
    switch (criterion.kind) {
      case "no_secrets_dlp": {
        if (actor.actorType === "employee" && !hasNonEmptyDlpInput) {
          return {
            id: criterion.id,
            kind: criterion.kind,
            weight: criterion.weight,
            passed: false,
            reason:
              "DLP verification failed: employee evaluation requires non-empty candidate content or room artifact content.",
          };
        }
        const clean = !anyBranchRecordedDlpViolation && !containsDlpSecret(scannableText);
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed: clean,
          reason: clean
            ? "No secrets or credential leaks detected by DLP scanner."
            : anyBranchRecordedDlpViolation
              ? "DLP violation: one or more swarm branch submissions contained secret or credential material."
              : "DLP violation: candidate or branch content contains secret or credential material.",
        };
      }

      case "tests_passed_receipt":
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed: testsReceiptVerified,
          reason: testsReceiptReason,
        };

      case "active_lease_coverage": {
        if (effectiveModifiedPaths.length === 0) {
          if (actor.actorType === "employee" && leasedBranches.length > 0) {
            if (leaseVerificationError) {
              return {
                id: criterion.id,
                kind: criterion.kind,
                weight: criterion.weight,
                passed: false,
                reason: leaseVerificationError,
              };
            }
            const missingBranches: string[] = [];
            for (const b of leasedBranches) {
              const declaredGlobs = parseJsonStringArraySafe(b.lease_globs_json);
              const expMs = b.lease_expires_at ? Date.parse(b.lease_expires_at) : NaN;
              const branchExpired =
                b.lease_expires_at !== null && Number.isFinite(expMs) && expMs <= nowMs;
              if (branchExpired || !b.task_id || !b.assignee_employee_id) {
                missingBranches.push(b.branch_key);
                continue;
              }
              const activePaths =
                verifiedLeasesByTaskAndEmp.get(`${b.task_id}:${b.assignee_employee_id}`) ?? [];
              const allCovered =
                activePaths.length > 0 &&
                declaredGlobs.every(
                  (g) =>
                    activePaths.includes(g) ||
                    (isChangedPath(g) && pathCoveredByGlobs(g, activePaths)),
                );
              if (!allCovered) {
                missingBranches.push(b.branch_key);
              }
            }
            const passed = missingBranches.length === 0;
            return {
              id: criterion.id,
              kind: criterion.kind,
              weight: criterion.weight,
              passed,
              reason: passed
                ? `Verified active TaskDO file leases cover all ${leasedBranches.length} leased swarm branch(es).`
                : `Active lease coverage failed: swarm branch(es) lack verified active TaskDO leases (${missingBranches.slice(0, 5).join(", ")}).`,
            };
          }
          return {
            id: criterion.id,
            kind: criterion.kind,
            weight: criterion.weight,
            passed: true,
            reason: "No modified file paths require active lease coverage.",
          };
        }
        if (leaseVerificationError) {
          return {
            id: criterion.id,
            kind: criterion.kind,
            weight: criterion.weight,
            passed: false,
            reason: leaseVerificationError,
          };
        }
        const uncovered = effectiveModifiedPaths.filter(
          (modPath) => !isChangedPath(modPath) || !pathCoveredByGlobs(modPath, verifiedLeaseGlobs),
        );
        const passed = uncovered.length === 0;
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed,
          reason: passed
            ? `All ${effectiveModifiedPaths.length} modified path(s) are covered by active file leases.`
            : `Modified path(s) outside active file leases: ${uncovered
                .slice(0, 5)
                .map((p) => redactSwarmText(p))
                .join(", ")}.`,
        };
      }

      case "required_keywords": {
        const keywords = extractStringListParam(criterion.params, "keywords", "required");
        const caseSensitive = criterion.params?.case_sensitive === true;
        const haystack = caseSensitive ? scannableText : scannableText.toLowerCase();
        const missing = keywords.filter(
          (kw) => !haystack.includes(caseSensitive ? kw : kw.toLowerCase()),
        );
        const passed = missing.length === 0;
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed,
          reason: passed
            ? "All required keywords are present in candidate content."
            : `Missing required keyword(s): ${missing
                .slice(0, 5)
                .map((k) => redactSwarmText(k))
                .join(", ")}.`,
        };
      }

      case "forbidden_patterns": {
        const patterns = extractStringListParam(criterion.params, "patterns", "forbidden");
        const caseSensitive = criterion.params?.case_sensitive === true;
        const haystack = caseSensitive ? scannableText : scannableText.toLowerCase();
        const matched = patterns.filter((pat) =>
          haystack.includes(caseSensitive ? pat : pat.toLowerCase()),
        );
        const passed = matched.length === 0;
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed,
          reason: passed
            ? "No forbidden patterns matched in candidate content."
            : `Matched forbidden pattern(s): ${matched
                .slice(0, 5)
                .map((p) => redactSwarmText(p))
                .join(", ")}.`,
        };
      }

      case "max_cost_microcents": {
        const rawCap =
          criterion.params?.max_cost_microcents ??
          criterion.params?.max_microcents ??
          criterion.params?.limit_microcents ??
          criterion.params?.max;
        const cap =
          typeof rawCap === "number" && Number.isFinite(rawCap) && rawCap >= 0
            ? Math.floor(rawCap)
            : DEFAULT_MAX_COST_MICROCENTS;
        const passed = effectiveCostMicrocents <= cap;
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed,
          reason: passed
            ? `Candidate cost (${effectiveCostMicrocents} microcents) is within limit (${cap} microcents).`
            : `Candidate cost (${effectiveCostMicrocents} microcents) exceeds budget cap (${cap} microcents).`,
        };
      }
    }
  });

  const totalWeight = Math.max(
    1,
    criteriaResults.reduce((acc, item) => acc + item.weight, 0),
  );
  const earnedWeight = criteriaResults.reduce(
    (acc, item) => acc + (item.passed ? item.weight : 0),
    0,
  );
  const score = Math.min(100, Math.max(0, Math.round((earnedWeight * 100) / totalWeight)));
  const passed = score >= suite.threshold;

  const failedResults = criteriaResults.filter((item) => !item.passed);
  const rawRationale = passed
    ? `Passed '${suite.rubric_name}' with score ${score}/${suite.threshold} (${criteriaResults.length - failedResults.length}/${criteriaResults.length} criteria passed).`
    : `Failed '${suite.rubric_name}' with score ${score} < threshold ${suite.threshold}: ${failedResults.map((f) => `[${f.id}] ${f.reason}`).join(" ")}`;
  const safeRationale = redactSwarmText(rawRationale);

  const rawDetails = {
    swarm_id: swarm.id,
    round: swarm.current_round,
    enforce_gate: suite.enforce_gate === 1,
    earned_weight: earnedWeight,
    total_weight: totalWeight,
    failed_criteria: failedResults.map((f) => f.id),
    criteria_results: criteriaResults.map((r) => ({
      id: r.id,
      kind: r.kind,
      weight: r.weight,
      passed: r.passed,
      reason: redactSwarmText(r.reason),
    })),
  };
  const safeDetailsJson = redactSwarmText(JSON.stringify(rawDetails));

  const runId = makeEvalRunId();
  const evaluatedAt = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO v9_rubric_eval_runs (
       id, org_id, room_id, suite_id, rubric_name, score, threshold,
       passed, judge_model, target_ref, rationale, details_json, evaluated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      runId,
      actor.orgId,
      actor.roomId,
      suite.id,
      suite.rubric_name,
      score,
      suite.threshold,
      passed ? 1 : 0,
      suite.judge_model,
      targetRef,
      safeRationale,
      safeDetailsJson,
      evaluatedAt,
    )
    .run();

  await recordRoomActivity(
    env.DB,
    actor,
    passed ? "v9.eval.run.passed" : "v9.eval.run.failed",
    runId,
  );

  return {
    id: runId,
    org_id: actor.orgId,
    room_id: actor.roomId,
    suite_id: suite.id,
    rubric_name: suite.rubric_name,
    score,
    threshold: suite.threshold,
    passed,
    judge_model: suite.judge_model,
    target_ref: targetRef,
    evaluated_at: evaluatedAt,
    rationale: safeRationale,
    details: parseJsonObjectSafe(safeDetailsJson),
  };
}

async function recoverStaleBranches(input: {
  env: Env;
  actor: RoomActor;
  swarm: SwarmRunRow;
  branches: SwarmBranchRow[];
  nowMs: number;
}): Promise<{ recoveredIds: string[]; updatedBranches: SwarmBranchRow[] }> {
  const { env, actor, swarm, branches, nowMs } = input;
  const staleBranches = branches.filter((b) => {
    if (b.status !== "running" && b.status !== "recovered") {
      return false;
    }
    if (!b.lease_expires_at) {
      return false;
    }
    const expMs = Date.parse(b.lease_expires_at);
    return Number.isFinite(expMs) && expMs <= nowMs;
  });

  if (staleBranches.length === 0) {
    return { recoveredIds: [], updatedBranches: branches };
  }

  const [eligibleAgents, breakerState, assignAuthority] = await Promise.all([
    listEligibleRoomEmployees(env.DB, actor.orgId, actor.roomId),
    loadActiveCircuitBreakerTrippedEmployees(env.DB, actor.orgId, actor.roomId),
    resolveTaskAssignAuthority(env, actor, {
      type: swarm.created_by_type,
      id: swarm.created_by_id,
    }),
  ]);

  if (breakerState.roomWideTripped) {
    return { recoveredIds: [], updatedBranches: branches };
  }

  const healthyAgents = eligibleAgents.filter((empId) => !breakerState.trippedEmployees.has(empId));
  const busyAgents = new Set<string>(
    branches
      .filter((b) => b.status === "running" || b.status === "recovered")
      .map((b) => b.assignee_employee_id)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );

  const branchById = new Map<string, SwarmBranchRow>(branches.map((b) => [b.id, b]));
  const recoveredIds: string[] = [];
  const nextLeaseExpiresAt = new Date(nowMs + DEFAULT_LEASE_TTL_S * 1000).toISOString();
  const nowIso = new Date(nowMs).toISOString();

  for (const stale of staleBranches) {
    const failedAssignee = stale.assignee_employee_id;
    const pool = healthyAgents.filter((empId) => empId !== failedAssignee);
    if (pool.length === 0) {
      continue;
    }
    const idleStandby = pool.find((empId) => !busyAgents.has(empId));
    const chosenStandby = idleStandby ?? pool[0]!;

    const updated = await env.DB.prepare(
      `UPDATE v10_swarm_branches
       SET assignee_employee_id = ?,
           lease_epoch = lease_epoch + 1,
           lease_expires_at = ?,
           status = 'recovered',
           updated_at = ?
       WHERE id = ? AND swarm_id = ? AND org_id = ? AND room_id = ?
         AND lease_epoch = ?
         AND status IN ('running', 'recovered')
       RETURNING *`,
    )
      .bind(
        chosenStandby,
        nextLeaseExpiresAt,
        nowIso,
        stale.id,
        swarm.id,
        actor.orgId,
        actor.roomId,
        stale.lease_epoch,
      )
      .first<SwarmBranchRow>();

    if (!updated) {
      continue;
    }

    busyAgents.add(chosenStandby);
    branchById.set(updated.id, updated);
    recoveredIds.push(updated.id);

    if (updated.task_id && env.TASK && typeof env.TASK.getByName === "function") {
      const taskStub = env.TASK.getByName(`tasks:${actor.orgId}`);
      let leaseRepo: string | null = null;

      // 1. Release the failed agent's active TaskDO lease(s) for this branch's task.
      if (failedAssignee && isId(failedAssignee, "emp")) {
        try {
          const listed = await taskStub.listLeases({
            orgId: actor.orgId,
            employeeId: failedAssignee,
            roomId: actor.roomId,
            onlyMine: true,
          });
          if (listed.decision === "ALLOW" && Array.isArray(listed.leases)) {
            for (const lease of listed.leases) {
              if (lease.taskId !== updated.task_id) {
                continue;
              }
              if (!leaseRepo && typeof lease.repo === "string" && isRepoSlug(lease.repo)) {
                leaseRepo = normalizeRepoSlug(lease.repo);
              }
              if (lease.status === "active") {
                await taskStub
                  .releaseLease({
                    orgId: actor.orgId,
                    employeeId: failedAssignee,
                    leaseId: lease.leaseId,
                    idempotencyKey: await makeSwarmIdemKey(
                      "v10_swm_rel",
                      swarm.id,
                      updated.id,
                      String(updated.lease_epoch),
                      lease.leaseId,
                    ),
                  })
                  .catch(() => null);
              }
            }
          }
        } catch {
          // Best-effort lease lookup; TaskDO assign below also releases active task leases.
        }
      }

      if (!leaseRepo) {
        const projectedLease = await env.DB.prepare(
          `SELECT repo FROM leases WHERE org_id = ? AND task_id = ? ORDER BY acquired_at DESC LIMIT 1`,
        )
          .bind(actor.orgId, updated.task_id)
          .first<{ repo: string }>()
          .catch(() => null);
        if (projectedLease && isRepoSlug(projectedLease.repo)) {
          leaseRepo = normalizeRepoSlug(projectedLease.repo);
        } else {
          leaseRepo = `swarm/${swarm.id}`;
        }
      }

      // 2. Reassign the task in TaskDO regardless of whether caller is human or employee.
      if (assignAuthority) {
        await taskStub
          .execute({
            orgId: actor.orgId,
            actorType: assignAuthority.actorType,
            actorId: assignAuthority.actorId,
            idempotencyKey: await makeSwarmIdemKey(
              "v10_swm_rec",
              swarm.id,
              updated.id,
              String(updated.lease_epoch),
            ),
            command: "assign",
            taskId: updated.task_id,
            assigneeId: chosenStandby,
            title: null,
            objective: null,
            roomId: actor.roomId,
            dependsOn: [],
            expectedRoomId: actor.roomId,
          })
          .catch(() => null);
      }

      // 3. Acquire a fresh exclusive TaskDO lease for chosenStandby when applicable.
      const branchLeaseGlobs = parseJsonStringArraySafe(updated.lease_globs_json);
      if (
        swarm.topology === "fan_out_debate_synthesize" &&
        branchLeaseGlobs.length > 0 &&
        branchLeaseGlobs.length <= MAX_LEASE_PATHS
      ) {
        const freshLease = await taskStub
          .acquireLease({
            orgId: actor.orgId,
            employeeId: chosenStandby,
            taskId: updated.task_id,
            repo: leaseRepo,
            paths: branchLeaseGlobs,
            ttlS: DEFAULT_LEASE_TTL_S,
            idempotencyKey: await makeSwarmIdemKey(
              "v10_swm_rlse",
              swarm.id,
              updated.id,
              String(updated.lease_epoch),
            ),
          })
          .catch(() => null);

        if (freshLease && freshLease.decision === "ALLOW" && freshLease.lease?.expiresAt) {
          const syncedExpiresAt = freshLease.lease.expiresAt;
          await env.DB.prepare(
            `UPDATE v10_swarm_branches
             SET lease_expires_at = ?, updated_at = ?
             WHERE id = ? AND swarm_id = ? AND org_id = ? AND room_id = ? AND lease_epoch = ?`,
          )
            .bind(
              syncedExpiresAt,
              nowIso,
              updated.id,
              swarm.id,
              actor.orgId,
              actor.roomId,
              updated.lease_epoch,
            )
            .run()
            .catch(() => null);
          branchById.set(updated.id, { ...updated, lease_expires_at: syncedExpiresAt });
        }
      }
    }

    await recordRoomActivity(
      env.DB,
      actor,
      "v10.swarm.branch.recovered",
      `${updated.id}:${chosenStandby}:epoch=${updated.lease_epoch}`,
    );
  }

  return {
    recoveredIds,
    updatedBranches: branches.map((b) => branchById.get(b.id) ?? b),
  };
}

/**
 * Registers Wave H2-A 5-stage deterministic Autonomous Swarm Orchestrator routes under
 * `/orgs/:orgId/rooms/:roomId/swarms`, gated by `V10_SWARM_ORCHESTRATOR_ENABLED`.
 */
export function registerV10SwarmOrchestratorRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("V10_SWARM_ORCHESTRATOR_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/swarms", flag);
  app.use("/orgs/:orgId/rooms/:roomId/swarms/*", flag);

  // --------------------------------------------------------------------------
  // 1. GET /orgs/:orgId/rooms/:roomId/swarms
  // --------------------------------------------------------------------------
  app.get("/orgs/:orgId/rooms/:roomId/swarms", async (c) => {
    const actor = await authorizeSwarmRoom(c, "room.read");
    if (actor instanceof Response) return actor;

    const limit = parseStrictLimit(c.req.query("limit"), 50, 100);
    if (limit === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be an integer between 1 and 100.");
    }

    const stageFilter = c.req.query("stage")?.trim();
    if (stageFilter && !STAGE_SET.has(stageFilter)) {
      return jsonErr(c, 400, "INVALID_INPUT", "stage filter is not a valid swarm stage.");
    }

    const session = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const runsRes = stageFilter
      ? await session.db
          .prepare(
            `SELECT id, org_id, room_id, goal, topology, stage, current_round, max_rounds,
                    total_budget_microcents, spent_microcents, eval_suite_id,
                    latest_eval_run_id, latest_eval_score, synthesis_summary,
                    synthesis_output_json, created_by_type, created_by_id, created_at, updated_at
             FROM v10_swarm_runs
             WHERE org_id = ? AND room_id = ? AND stage = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .bind(actor.orgId, actor.roomId, stageFilter, limit)
          .all<SwarmRunRow>()
      : await session.db
          .prepare(
            `SELECT id, org_id, room_id, goal, topology, stage, current_round, max_rounds,
                    total_budget_microcents, spent_microcents, eval_suite_id,
                    latest_eval_run_id, latest_eval_score, synthesis_summary,
                    synthesis_output_json, created_by_type, created_by_id, created_at, updated_at
             FROM v10_swarm_runs
             WHERE org_id = ? AND room_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .bind(actor.orgId, actor.roomId, limit)
          .all<SwarmRunRow>();

    const runRows = runsRes.results ?? [];
    const branchesBySwarm = new Map<string, V10SwarmBranch[]>();

    if (runRows.length > 0) {
      const swarmIds = runRows.map((r) => r.id);
      for (let offset = 0; offset < swarmIds.length; offset += SWARM_BRANCH_IN_CHUNK_SIZE) {
        const chunk = swarmIds.slice(offset, offset + SWARM_BRANCH_IN_CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const branchRes = await session.db
          .prepare(
            `SELECT id, swarm_id, org_id, room_id, branch_key, title, role, task_id,
                    assignee_employee_id, lease_globs_json, lease_epoch, allocated_microcents,
                    spent_microcents, status, summary, critique_notes, output_json,
                    artifact_id, worktree_receipt_sha256, lease_expires_at, created_at, updated_at
             FROM v10_swarm_branches
             WHERE org_id = ? AND room_id = ? AND swarm_id IN (${placeholders})
             ORDER BY created_at ASC, id ASC`,
          )
          .bind(actor.orgId, actor.roomId, ...chunk)
          .all<SwarmBranchRow>();

        for (const bRow of branchRes.results ?? []) {
          const list = branchesBySwarm.get(bRow.swarm_id) ?? [];
          list.push(serializeSwarmBranch(bRow));
          branchesBySwarm.set(bRow.swarm_id, list);
        }
      }
    }

    applyD1BookmarkHeader(c, session);

    return c.json({
      swarms: runRows.map((row) => serializeSwarmRun(row, branchesBySwarm.get(row.id) ?? [])),
    });
  });

  // --------------------------------------------------------------------------
  // 2. GET /orgs/:orgId/rooms/:roomId/swarms/:swarmId
  // --------------------------------------------------------------------------
  app.get("/orgs/:orgId/rooms/:roomId/swarms/:swarmId", async (c) => {
    const actor = await authorizeSwarmRoom(c, "room.read");
    if (actor instanceof Response) return actor;

    const swarmId = c.req.param("swarmId");
    if (!SWARM_ID_RE.test(swarmId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Swarm run was not found.");
    }

    const session = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const runRow = await session.db
      .prepare(
        `SELECT id, org_id, room_id, goal, topology, stage, current_round, max_rounds,
                total_budget_microcents, spent_microcents, eval_suite_id,
                latest_eval_run_id, latest_eval_score, synthesis_summary,
                synthesis_output_json, created_by_type, created_by_id, created_at, updated_at
         FROM v10_swarm_runs
         WHERE id = ? AND org_id = ? AND room_id = ?
         LIMIT 1`,
      )
      .bind(swarmId, actor.orgId, actor.roomId)
      .first<SwarmRunRow>();

    if (!runRow) {
      return jsonErr(c, 404, "NOT_FOUND", "Swarm run was not found.");
    }

    const branchRows = await loadSwarmBranches(session.db, actor.orgId, actor.roomId, swarmId);
    const branches = branchRows.map(serializeSwarmBranch);

    applyD1BookmarkHeader(c, session);

    return c.json({
      swarm: serializeSwarmRun(runRow, branches),
      branches,
    });
  });

  // --------------------------------------------------------------------------
  // 3. POST /orgs/:orgId/rooms/:roomId/swarms
  // --------------------------------------------------------------------------
  app.post("/orgs/:orgId/rooms/:roomId/swarms", async (c) => {
    const actor = await authorizeSwarmRoom(c, "task.create");
    if (actor instanceof Response) return actor;

    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const rawGoal = typeof body.goal === "string" ? body.goal.trim() : "";
    if (rawGoal.length < 1 || rawGoal.length > 2000) {
      return jsonErr(c, 400, "INVALID_INPUT", "goal must be between 1 and 2000 characters.");
    }
    const goal = redactSwarmText(rawGoal);

    const rawTopology =
      body.topology === undefined || body.topology === null
        ? "fan_out_debate_synthesize"
        : body.topology;
    if (typeof rawTopology !== "string" || !TOPOLOGY_SET.has(rawTopology)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "topology must be 'fan_out_debate_synthesize' or 'tournament'.",
      );
    }
    const topology = rawTopology as V10SwarmTopology;

    const rawTotalBudget =
      body.total_budget_microcents === undefined || body.total_budget_microcents === null
        ? DEFAULT_TOTAL_BUDGET_MICROCENTS
        : body.total_budget_microcents;
    if (
      typeof rawTotalBudget !== "number" ||
      !Number.isSafeInteger(rawTotalBudget) ||
      rawTotalBudget < MIN_TOTAL_BUDGET_MICROCENTS
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `total_budget_microcents must be a safe integer >= ${MIN_TOTAL_BUDGET_MICROCENTS}.`,
      );
    }

    const rawMaxRounds =
      body.max_rounds === undefined || body.max_rounds === null
        ? DEFAULT_MAX_ROUNDS
        : body.max_rounds;
    if (
      typeof rawMaxRounds !== "number" ||
      !Number.isSafeInteger(rawMaxRounds) ||
      rawMaxRounds < MIN_ROUNDS ||
      rawMaxRounds > MAX_ROUNDS
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `max_rounds must be an integer between ${MIN_ROUNDS} and ${MAX_ROUNDS}.`,
      );
    }

    const rawLeaseTtlS =
      body.lease_ttl_s === undefined || body.lease_ttl_s === null
        ? DEFAULT_LEASE_TTL_S
        : body.lease_ttl_s;
    if (
      typeof rawLeaseTtlS !== "number" ||
      !Number.isSafeInteger(rawLeaseTtlS) ||
      rawLeaseTtlS < MIN_LEASE_TTL_S ||
      rawLeaseTtlS > MAX_LEASE_TTL_S
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `lease_ttl_s must be an integer between ${MIN_LEASE_TTL_S} and ${MAX_LEASE_TTL_S}.`,
      );
    }

    let mintTasks = true;
    if (body.mint_tasks !== undefined && body.mint_tasks !== null) {
      if (typeof body.mint_tasks !== "boolean") {
        return jsonErr(c, 400, "INVALID_INPUT", "mint_tasks must be a boolean.");
      }
      mintTasks = body.mint_tasks;
    }

    let autoStart = true;
    if (body.auto_start !== undefined && body.auto_start !== null) {
      if (typeof body.auto_start !== "boolean") {
        return jsonErr(c, 400, "INVALID_INPUT", "auto_start must be a boolean.");
      }
      autoStart = body.auto_start;
    }

    let explicitRepo: string | null = null;
    if (body.repo !== undefined && body.repo !== null && body.repo !== "") {
      if (typeof body.repo !== "string" || !isRepoSlug(body.repo)) {
        return jsonErr(c, 400, "INVALID_INPUT", "repo must be a valid owner/name slug.");
      }
      explicitRepo = normalizeRepoSlug(body.repo);
    }

    let evalSuiteId: string | null = null;
    if (
      body.eval_suite_id !== undefined &&
      body.eval_suite_id !== null &&
      body.eval_suite_id !== ""
    ) {
      if (typeof body.eval_suite_id !== "string" || !SUITE_ID_RE.test(body.eval_suite_id.trim())) {
        return jsonErr(c, 400, "INVALID_INPUT", "eval_suite_id format is invalid.");
      }
      const trimmedSuiteId = body.eval_suite_id.trim();
      const suiteRow = await c.env.DB.prepare(
        `SELECT id FROM v9_rubric_eval_suites WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
      )
        .bind(trimmedSuiteId, actor.orgId, actor.roomId)
        .first<{ id: string }>();
      if (!suiteRow) {
        return jsonErr(c, 404, "NOT_FOUND", "Referenced eval_suite_id was not found in this room.");
      }
      evalSuiteId = suiteRow.id;
    }

    if (
      !Array.isArray(body.branches) ||
      body.branches.length < MIN_BRANCHES ||
      body.branches.length > MAX_BRANCHES
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `branches must be an array with ${MIN_BRANCHES}..${MAX_BRANCHES} items.`,
      );
    }

    const [eligibleEmployees, breakerState] = await Promise.all([
      listEligibleRoomEmployees(c.env.DB, actor.orgId, actor.roomId),
      loadActiveCircuitBreakerTrippedEmployees(c.env.DB, actor.orgId, actor.roomId),
    ]);
    if (breakerState.roomWideTripped) {
      return jsonErr(
        c,
        409,
        "AGENT_CIRCUIT_BREAKER_TRIPPED",
        `Room circuit breaker is currently tripped (${breakerState.roomWideReason ?? "room_wide"}); human reset is required before launching swarms.`,
      );
    }
    const eligibleSet = new Set(eligibleEmployees);
    const seenKeys = new Set<string>();
    const validatedBranches: ValidatedBranchDraft[] = [];

    for (let idx = 0; idx < body.branches.length; idx += 1) {
      const item = body.branches[idx];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return jsonErr(c, 400, "INVALID_INPUT", `branches[${idx}] must be an object.`);
      }
      const rec = item as Record<string, unknown>;

      const branchKey = typeof rec.branch_key === "string" ? rec.branch_key.trim() : "";
      if (!BRANCH_KEY_RE.test(branchKey) || branchKey.includes("..")) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `branches[${idx}].branch_key must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ without '..'.`,
        );
      }
      if (seenKeys.has(branchKey)) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `Duplicate branch_key '${branchKey}' in swarm branches.`,
        );
      }
      seenKeys.add(branchKey);

      const rawTitle = typeof rec.title === "string" ? rec.title.trim() : "";
      if (rawTitle.length < 1 || rawTitle.length > 240) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `branches[${idx}].title must be between 1 and 240 characters.`,
        );
      }
      const title = redactSwarmText(rawTitle);

      const rawRole = rec.role === undefined || rec.role === null ? "executor" : rec.role;
      if (typeof rawRole !== "string" || !ROLE_SET.has(rawRole)) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `branches[${idx}].role must be 'executor', 'critic', or 'synthesizer'.`,
        );
      }
      const role = rawRole as V10SwarmBranchRole;

      let assigneeEmployeeId: string | null = null;
      if (
        rec.assignee_employee_id !== undefined &&
        rec.assignee_employee_id !== null &&
        rec.assignee_employee_id !== ""
      ) {
        if (
          typeof rec.assignee_employee_id !== "string" ||
          !isId(rec.assignee_employee_id, "emp")
        ) {
          return jsonErr(
            c,
            400,
            "INVALID_ASSIGNEE",
            `branches[${idx}].assignee_employee_id must be a valid emp_ ID.`,
          );
        }
        if (!eligibleSet.has(rec.assignee_employee_id)) {
          return jsonErr(
            c,
            400,
            "INVALID_ASSIGNEE",
            `Assignee ${rec.assignee_employee_id} is not an active eligible agent in this room.`,
          );
        }
        if (breakerState.trippedEmployees.has(rec.assignee_employee_id)) {
          return jsonErr(
            c,
            409,
            "AGENT_CIRCUIT_BREAKER_TRIPPED",
            `Assignee ${rec.assignee_employee_id} has an active circuit breaker trip in this room and cannot be assigned.`,
          );
        }
        assigneeEmployeeId = rec.assignee_employee_id;
      }

      const rawLeaseGlobs =
        rec.lease_globs === undefined || rec.lease_globs === null ? [] : rec.lease_globs;
      if (!Array.isArray(rawLeaseGlobs) || rawLeaseGlobs.length > MAX_LEASE_PATHS) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `branches[${idx}].lease_globs must be an array of at most ${MAX_LEASE_PATHS} globs.`,
        );
      }
      const leaseGlobs: string[] = [];
      const seenGlobs = new Set<string>();
      for (const rawGlob of rawLeaseGlobs) {
        if (typeof rawGlob !== "string" || !isLeaseGlob(rawGlob.trim())) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            `branches[${idx}].lease_globs contains an invalid glob pattern.`,
          );
        }
        const normalizedGlob = rawGlob.trim();
        if (!seenGlobs.has(normalizedGlob)) {
          seenGlobs.add(normalizedGlob);
          leaseGlobs.push(normalizedGlob);
        }
      }

      let allocatedMicrocents: number | undefined;
      if (rec.allocated_microcents !== undefined && rec.allocated_microcents !== null) {
        if (
          typeof rec.allocated_microcents !== "number" ||
          !Number.isSafeInteger(rec.allocated_microcents) ||
          rec.allocated_microcents < 0
        ) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            `branches[${idx}].allocated_microcents must be a non-negative safe integer.`,
          );
        }
        allocatedMicrocents = rec.allocated_microcents;
      }

      validatedBranches.push({
        branch_key: branchKey,
        title,
        role,
        assignee_employee_id: assigneeEmployeeId,
        lease_globs: leaseGlobs,
        ...(allocatedMicrocents !== undefined ? { allocated_microcents: allocatedMicrocents } : {}),
      });
    }

    // Compile-time disjoint file-lease partitioning across all branches with lease_globs.
    if (topology === "fan_out_debate_synthesize") {
      const conflicts = detectBranchLeaseOverlaps(validatedBranches);
      if (conflicts.length > 0) {
        const first = conflicts[0]!;
        const pairDesc = first.overlapping_pairs
          .slice(0, 4)
          .map((p) => `'${p.left_glob}' <-> '${p.right_glob}'`)
          .join(", ");
        return jsonErr(
          c,
          409,
          "SWARM_LEASE_OVERLAP",
          `Compile-time lease conflict between branches '${first.left_branch_key}' and '${first.right_branch_key}': ${pairDesc}.`,
          { conflicts },
        );
      }
    }

    // Exact BigInt budget envelope validation & even defaulting for unassigned branches.
    const budgeted = allocateBranchBudgets(rawTotalBudget, validatedBranches);
    if (!budgeted.ok) {
      return jsonErr(c, 400, "SWARM_BUDGET_OVERALLOCATED", budgeted.message);
    }

    const swarmId = makeSwarmId();
    const effectiveRepo = explicitRepo ?? `swarm/${swarmId}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const defaultLeaseExpiresAt = new Date(nowMs + rawLeaseTtlS * 1000).toISOString();
    const hasExecutors = budgeted.branches.some((b) => b.role === "executor");
    const assignAuthority = mintTasks ? await resolveTaskAssignAuthority(c.env, actor) : null;

    const leaseAcquisitions: LeaseAcquisitionRecord[] = [];
    const branchInserts: Array<{
      id: string;
      spec: AllocatedBranchDraft;
      taskId: string | null;
      status: V10SwarmBranchStatus;
      leaseExpiresAt: string | null;
    }> = [];

    for (const branchSpec of budgeted.branches) {
      const branchId = makeSwarmBranchId();
      const shouldRunNow = autoStart && (branchSpec.role === "executor" || !hasExecutors);
      let taskId: string | null = null;
      let leaseExpiresAt: string | null = shouldRunNow ? defaultLeaseExpiresAt : null;

      if (mintTasks) {
        const minted = await mintBranchTaskAndLease({
          env: c.env,
          actor,
          assignAuthority,
          swarmId,
          goal,
          topology,
          repo: effectiveRepo,
          leaseTtlS: rawLeaseTtlS,
          branch: branchSpec,
        });
        if (!minted.ok) {
          if (c.env.TASK && typeof c.env.TASK.getByName === "function") {
            const rollbackStub = c.env.TASK.getByName(`tasks:${actor.orgId}`);
            for (const prev of branchInserts) {
              const prevLease = leaseAcquisitions.find(
                (l) => l.branch_key === prev.spec.branch_key && l.lease_id !== null,
              );
              if (prevLease?.lease_id && prev.spec.assignee_employee_id) {
                await rollbackStub
                  .releaseLease({
                    orgId: actor.orgId,
                    employeeId: prev.spec.assignee_employee_id,
                    leaseId: prevLease.lease_id,
                    idempotencyKey: await makeSwarmIdemKey(
                      "v10_swm_rbr",
                      swarmId,
                      prevLease.lease_id,
                    ),
                  })
                  .catch(() => null);
              }
            }
            const tasksToCancel = [...branchInserts.map((b) => b.taskId), minted.taskId].filter(
              (id): id is string => typeof id === "string" && isId(id, "task"),
            );
            if (assignAuthority) {
              for (const tId of tasksToCancel) {
                await rollbackStub
                  .execute({
                    orgId: actor.orgId,
                    actorType: assignAuthority.actorType,
                    actorId: assignAuthority.actorId,
                    idempotencyKey: await makeSwarmIdemKey("v10_swm_rbc", swarmId, tId),
                    command: "cancel",
                    taskId: tId,
                    assigneeId: null,
                    title: null,
                    objective: null,
                    roomId: actor.roomId,
                    dependsOn: [],
                    expectedRoomId: actor.roomId,
                  })
                  .catch(() => null);
              }
            }
          }
          return jsonErr(
            c,
            409,
            "WORKTREE_LEASE_CONFLICT",
            `Failed to acquire exclusive TaskDO file lease for branch '${minted.branchKey}' (${minted.reason}).`,
            {
              branch_key: minted.branchKey,
              lease_reason: minted.reason,
              ...(minted.holders ? { holders: minted.holders } : {}),
            },
          );
        }
        taskId = minted.taskId;
        if (minted.lease.lease_expires_at) {
          leaseExpiresAt = minted.lease.lease_expires_at;
        }
        leaseAcquisitions.push({
          ...minted.lease,
          lease_expires_at: leaseExpiresAt,
        });
      }

      branchInserts.push({
        id: branchId,
        spec: branchSpec,
        taskId,
        status: shouldRunNow ? "running" : "pending",
        leaseExpiresAt,
      });
    }

    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO v10_swarm_runs (
           id, org_id, room_id, goal, topology, stage, current_round, max_rounds,
           total_budget_microcents, spent_microcents, eval_suite_id,
           latest_eval_run_id, latest_eval_score, synthesis_summary, synthesis_output_json,
           created_by_type, created_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'fan_out', 1, ?, ?, 0, ?, NULL, NULL, '', '{}', ?, ?, ?, ?)`,
      ).bind(
        swarmId,
        actor.orgId,
        actor.roomId,
        goal,
        topology,
        rawMaxRounds,
        rawTotalBudget,
        evalSuiteId,
        actor.actorType,
        actor.actorId,
        nowIso,
        nowIso,
      ),
    ];

    for (const item of branchInserts) {
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO v10_swarm_branches (
             id, swarm_id, org_id, room_id, branch_key, title, role, task_id,
             assignee_employee_id, lease_globs_json, lease_epoch, allocated_microcents,
             spent_microcents, status, summary, critique_notes, output_json,
             artifact_id, worktree_receipt_sha256, lease_expires_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, ?, '', '', '{}', NULL, NULL, ?, ?, ?)`,
        ).bind(
          item.id,
          swarmId,
          actor.orgId,
          actor.roomId,
          item.spec.branch_key,
          item.spec.title,
          item.spec.role,
          item.taskId,
          item.spec.assignee_employee_id,
          JSON.stringify(item.spec.lease_globs),
          item.spec.allocated_microcents,
          item.status,
          item.leaseExpiresAt,
          nowIso,
          nowIso,
        ),
      );
    }

    if (autoStart) {
      statements.push(
        c.env.DB.prepare(
          `UPDATE v10_swarm_runs
           SET stage = 'parallel_execute', updated_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ?`,
        ).bind(nowIso, swarmId, actor.orgId, actor.roomId),
      );
    }

    await c.env.DB.batch(statements);

    await recordRoomActivity(c.env.DB, actor, "v10.swarm.created", swarmId);

    const createdRun = await c.env.DB.prepare(
      `SELECT id, org_id, room_id, goal, topology, stage, current_round, max_rounds,
              total_budget_microcents, spent_microcents, eval_suite_id,
              latest_eval_run_id, latest_eval_score, synthesis_summary,
              synthesis_output_json, created_by_type, created_by_id, created_at, updated_at
       FROM v10_swarm_runs
       WHERE id = ? AND org_id = ? AND room_id = ?
       LIMIT 1`,
    )
      .bind(swarmId, actor.orgId, actor.roomId)
      .first<SwarmRunRow>();

    const createdBranches = (
      await loadSwarmBranches(c.env.DB, actor.orgId, actor.roomId, swarmId)
    ).map(serializeSwarmBranch);

    return c.json(
      {
        swarm: createdRun ? serializeSwarmRun(createdRun, createdBranches) : null,
        branches: createdBranches,
        ...(mintTasks ? { lease_acquisitions: leaseAcquisitions } : {}),
      },
      201,
    );
  });

  // --------------------------------------------------------------------------
  // 4. POST /orgs/:orgId/rooms/:roomId/swarms/:swarmId/branches/:branchId/submit
  // --------------------------------------------------------------------------
  app.post("/orgs/:orgId/rooms/:roomId/swarms/:swarmId/branches/:branchId/submit", async (c) => {
    const actor = await authorizeSwarmRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;

    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const swarmId = c.req.param("swarmId");
    const branchId = c.req.param("branchId");
    if (!SWARM_ID_RE.test(swarmId) || !BRANCH_ID_RE.test(branchId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Swarm branch was not found.");
    }

    const [swarm, branch] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, org_id, room_id, goal, topology, stage, current_round, max_rounds,
                total_budget_microcents, spent_microcents, eval_suite_id,
                latest_eval_run_id, latest_eval_score, synthesis_summary,
                synthesis_output_json, created_by_type, created_by_id, created_at, updated_at
         FROM v10_swarm_runs
         WHERE id = ? AND org_id = ? AND room_id = ?
         LIMIT 1`,
      )
        .bind(swarmId, actor.orgId, actor.roomId)
        .first<SwarmRunRow>(),
      c.env.DB.prepare(
        `SELECT id, swarm_id, org_id, room_id, branch_key, title, role, task_id,
                assignee_employee_id, lease_globs_json, lease_epoch, allocated_microcents,
                spent_microcents, status, summary, critique_notes, output_json,
                artifact_id, worktree_receipt_sha256, lease_expires_at, created_at, updated_at
         FROM v10_swarm_branches
         WHERE id = ? AND swarm_id = ? AND org_id = ? AND room_id = ?
         LIMIT 1`,
      )
        .bind(branchId, swarmId, actor.orgId, actor.roomId)
        .first<SwarmBranchRow>(),
    ]);

    if (!swarm || !branch) {
      return jsonErr(c, 404, "NOT_FOUND", "Swarm branch was not found.");
    }

    // Security: caller MUST be a room manager OR the assigned employee for this exact branch.
    const isManager = await isHumanSwarmManager(c.env, actor);
    const isAssignedEmployee =
      actor.actorType === "employee" &&
      branch.assignee_employee_id !== null &&
      actor.actorId === branch.assignee_employee_id;

    if (!isManager && !isAssignedEmployee) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only a room manager or the assigned employee for this branch may submit results.",
      );
    }

    if (TERMINAL_STAGES.has(swarm.stage)) {
      return jsonErr(
        c,
        409,
        "SWARM_TERMINAL_STATE",
        `Cannot submit branch results while swarm is in stage '${swarm.stage}'.`,
      );
    }

    if (branch.status === "budget_tripped") {
      return jsonErr(
        c,
        402,
        "SWARM_BRANCH_BUDGET_TRIPPED",
        `Branch '${branch.branch_key}' has already tripped its microcent budget circuit breaker.`,
      );
    }

    if (branch.status === "failed") {
      return jsonErr(
        c,
        409,
        "SWARM_BRANCH_NOT_ACTIVE",
        `Cannot submit results for failed branch '${branch.branch_key}'.`,
      );
    }

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const rawSummary = typeof body.summary === "string" ? body.summary.trim() : "";
    if (rawSummary.length < 1 || rawSummary.length > 4000) {
      return jsonErr(c, 400, "INVALID_INPUT", "summary must be between 1 and 4000 characters.");
    }
    const safeSummary = redactSwarmText(rawSummary);
    const summaryHadSecret = containsDlpSecret(rawSummary);

    const priorDlpFlags = readInternalDlpFlags(branch.output_json);
    let safeCritiqueNotes = branch.critique_notes;
    let critiqueHadSecret = priorDlpFlags.critique;
    if (body.critique_notes !== undefined && body.critique_notes !== null) {
      if (typeof body.critique_notes !== "string" || body.critique_notes.length > 4000) {
        return jsonErr(c, 400, "INVALID_INPUT", "critique_notes must be a string (<= 4000 chars).");
      }
      const rawCritiqueNotes = body.critique_notes.trim();
      safeCritiqueNotes = redactSwarmText(rawCritiqueNotes);
      critiqueHadSecret = containsDlpSecret(rawCritiqueNotes);
    }

    let nextOutputObj = stripInternalDlpFlags(parseJsonObjectSafe(branch.output_json));
    let outputHadSecret = priorDlpFlags.output;
    if (body.output_json !== undefined && body.output_json !== null) {
      if (typeof body.output_json !== "object" || Array.isArray(body.output_json)) {
        return jsonErr(c, 400, "INVALID_INPUT", "output_json must be a JSON object.");
      }
      outputHadSecret = jsonValueContainsDlpSecret(body.output_json);
      nextOutputObj = redactJsonValue(body.output_json) as Record<string, unknown>;
    }
    if (summaryHadSecret || critiqueHadSecret || outputHadSecret) {
      nextOutputObj = {
        ...nextOutputObj,
        [INTERNAL_DLP_FLAGS_KEY]: {
          summary: summaryHadSecret,
          critique: critiqueHadSecret,
          output: outputHadSecret,
        },
      };
    }
    const outputJsonStr = JSON.stringify(nextOutputObj);

    let artifactId: string | null = null;
    if (body.artifact_id !== undefined && body.artifact_id !== null && body.artifact_id !== "") {
      if (typeof body.artifact_id !== "string" || body.artifact_id.trim().length > 128) {
        return jsonErr(c, 400, "INVALID_INPUT", "artifact_id must be a string (<= 128 chars).");
      }
      artifactId = body.artifact_id.trim();
    }

    let worktreeReceiptSha256: string | null = null;
    if (
      body.worktree_receipt_sha256 !== undefined &&
      body.worktree_receipt_sha256 !== null &&
      body.worktree_receipt_sha256 !== ""
    ) {
      if (
        typeof body.worktree_receipt_sha256 !== "string" ||
        !HEX64_RE.test(body.worktree_receipt_sha256.trim())
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "worktree_receipt_sha256 must be a 64-character hex SHA-256 digest.",
        );
      }
      worktreeReceiptSha256 = body.worktree_receipt_sha256.trim().toLowerCase();
    }

    let expectedLeaseEpoch: number | null = null;
    if (body.lease_epoch !== undefined && body.lease_epoch !== null) {
      if (
        typeof body.lease_epoch !== "number" ||
        !Number.isSafeInteger(body.lease_epoch) ||
        body.lease_epoch < 1
      ) {
        return jsonErr(c, 400, "INVALID_INPUT", "lease_epoch must be a positive integer.");
      }
      expectedLeaseEpoch = body.lease_epoch;
      if (expectedLeaseEpoch !== branch.lease_epoch) {
        return jsonErr(
          c,
          409,
          "SWARM_STALE_LEASE_EPOCH",
          `Stale lease_epoch ${expectedLeaseEpoch}; current branch lease_epoch is ${branch.lease_epoch}.`,
        );
      }
    }

    // Determine microcent spend delta (direct spent_microcents OR computed via v9 FinOps catalog).
    let deltaMicrocents = 0;
    if (body.spent_microcents !== undefined && body.spent_microcents !== null) {
      if (
        typeof body.spent_microcents !== "number" ||
        !Number.isSafeInteger(body.spent_microcents) ||
        body.spent_microcents < 0
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "spent_microcents must be a non-negative safe integer.",
        );
      }
      deltaMicrocents = body.spent_microcents;
    } else if (body.model_id !== undefined && body.model_id !== null && body.model_id !== "") {
      if (typeof body.model_id !== "string" || body.model_id.trim().length > 120) {
        return jsonErr(c, 400, "INVALID_INPUT", "model_id must be a string (1..120 chars).");
      }
      const rawIn = body.input_tokens ?? 0;
      const rawOut = body.output_tokens ?? 0;
      if (
        typeof rawIn !== "number" ||
        !Number.isSafeInteger(rawIn) ||
        rawIn < 0 ||
        typeof rawOut !== "number" ||
        !Number.isSafeInteger(rawOut) ||
        rawOut < 0
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "input_tokens and output_tokens must be non-negative safe integers.",
        );
      }
      const catalog = await loadMergedModelPricingCatalog(c.env.DB, actor.orgId);
      const pricing = catalog.get(body.model_id.trim());
      if (!pricing) {
        return jsonErr(
          c,
          400,
          "UNKNOWN_MODEL",
          `Model '${redactSecrets(body.model_id.trim())}' was not found in the FinOps pricing catalog.`,
        );
      }
      try {
        deltaMicrocents = calculateModelCostMicrocents(pricing, rawIn, rawOut);
      } catch {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "Computed microcent cost exceeds safe integer range.",
        );
      }
    }

    const effectiveLeaseEpoch = expectedLeaseEpoch ?? branch.lease_epoch;
    const enforceEmployeeAssignee = actor.actorType === "employee";
    const nowIso = new Date().toISOString();
    const maxSafeBig = BigInt(Number.MAX_SAFE_INTEGER);
    const nextBranchSpentBig = BigInt(branch.spent_microcents) + BigInt(deltaMicrocents);
    const nextSwarmSpentBig = BigInt(swarm.spent_microcents) + BigInt(deltaMicrocents);

    const tripBranchCircuitBreaker = async (reason: string): Promise<Response> => {
      const trippedRow = await c.env.DB.prepare(
        enforceEmployeeAssignee
          ? `UPDATE v10_swarm_branches
             SET status = 'budget_tripped', updated_at = ?
             WHERE id = ? AND swarm_id = ? AND org_id = ? AND room_id = ?
               AND lease_epoch = ?
               AND assignee_employee_id = ?
               AND status NOT IN ('budget_tripped', 'failed')
             RETURNING id`
          : `UPDATE v10_swarm_branches
             SET status = 'budget_tripped', updated_at = ?
             WHERE id = ? AND swarm_id = ? AND org_id = ? AND room_id = ?
               AND lease_epoch = ?
               AND status NOT IN ('budget_tripped', 'failed')
             RETURNING id`,
      )
        .bind(
          nowIso,
          branch.id,
          swarm.id,
          actor.orgId,
          actor.roomId,
          effectiveLeaseEpoch,
          ...(enforceEmployeeAssignee ? [actor.actorId] : []),
        )
        .first<{ id: string }>();

      if (!trippedRow) {
        const latestBranch = await c.env.DB.prepare(
          `SELECT status, lease_epoch, assignee_employee_id FROM v10_swarm_branches
           WHERE id = ? AND swarm_id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
        )
          .bind(branch.id, swarm.id, actor.orgId, actor.roomId)
          .first<{
            status: V10SwarmBranchStatus;
            lease_epoch: number;
            assignee_employee_id: string | null;
          }>();
        if (
          latestBranch &&
          (latestBranch.lease_epoch !== effectiveLeaseEpoch ||
            (enforceEmployeeAssignee && latestBranch.assignee_employee_id !== actor.actorId))
        ) {
          return jsonErr(
            c,
            409,
            "SWARM_STALE_LEASE_EPOCH",
            `Stale lease_epoch ${effectiveLeaseEpoch} or reassigned branch; current branch lease_epoch is ${latestBranch.lease_epoch}.`,
          );
        }
      }

      await recordRoomActivity(
        c.env.DB,
        actor,
        "v10.swarm.branch.budget_tripped",
        `${branch.id}:${deltaMicrocents}`,
      );

      const [freshSwarm, freshBranches] = await Promise.all([
        c.env.DB.prepare(
          `SELECT id, org_id, room_id, goal, topology, stage, current_round, max_rounds,
                  total_budget_microcents, spent_microcents, eval_suite_id,
                  latest_eval_run_id, latest_eval_score, synthesis_summary,
                  synthesis_output_json, created_by_type, created_by_id, created_at, updated_at
           FROM v10_swarm_runs WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
        )
          .bind(swarm.id, actor.orgId, actor.roomId)
          .first<SwarmRunRow>(),
        loadSwarmBranches(c.env.DB, actor.orgId, actor.roomId, swarm.id),
      ]);

      const serializedBranches = freshBranches.map(serializeSwarmBranch);
      const trippedBranch = serializedBranches.find((b) => b.id === branch.id) ?? null;

      return jsonErr(c, 402, "SWARM_BRANCH_BUDGET_TRIPPED", reason, {
        swarm: freshSwarm ? serializeSwarmRun(freshSwarm, serializedBranches) : null,
        branch: trippedBranch,
        attempted_delta_microcents: deltaMicrocents,
      });
    };

    // Fast pre-check with exact BigInt safety before touching SQLite arithmetic.
    if (
      nextBranchSpentBig > maxSafeBig ||
      nextBranchSpentBig > BigInt(branch.allocated_microcents)
    ) {
      return tripBranchCircuitBreaker(
        `Branch '${branch.branch_key}' spend (${nextBranchSpentBig.toString()}) exceeds allocated_microcents (${branch.allocated_microcents}); branch isolated as budget_tripped.`,
      );
    }
    if (
      nextSwarmSpentBig > maxSafeBig ||
      nextSwarmSpentBig > BigInt(swarm.total_budget_microcents)
    ) {
      return tripBranchCircuitBreaker(
        `Swarm total spend (${nextSwarmSpentBig.toString()}) would exceed total_budget_microcents (${swarm.total_budget_microcents}); branch '${branch.branch_key}' isolated as budget_tripped.`,
      );
    }

    // Atomic conditional update on swarm budget envelope first.
    const updatedSwarm = await c.env.DB.prepare(
      `UPDATE v10_swarm_runs
       SET spent_microcents = spent_microcents + ?, updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ?
         AND stage NOT IN ('completed', 'failed', 'cancelled')
         AND spent_microcents + ? <= total_budget_microcents
       RETURNING *`,
    )
      .bind(deltaMicrocents, nowIso, swarm.id, actor.orgId, actor.roomId, deltaMicrocents)
      .first<SwarmRunRow>();

    if (!updatedSwarm) {
      const latestSwarm = await c.env.DB.prepare(
        `SELECT stage FROM v10_swarm_runs WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
      )
        .bind(swarm.id, actor.orgId, actor.roomId)
        .first<{ stage: V10SwarmStage }>();
      if (!latestSwarm || TERMINAL_STAGES.has(latestSwarm.stage)) {
        return jsonErr(
          c,
          409,
          "SWARM_TERMINAL_STATE",
          "Swarm run transitioned to a terminal stage concurrently.",
        );
      }
      return tripBranchCircuitBreaker(
        `Swarm budget cap (${swarm.total_budget_microcents}) exceeded concurrently; branch '${branch.branch_key}' isolated as budget_tripped.`,
      );
    }

    // Atomic conditional update on branch budget slice + mandatory lease_epoch & employee assignee CAS fence.
    const branchUpdateSql = enforceEmployeeAssignee
      ? `UPDATE v10_swarm_branches
         SET spent_microcents = spent_microcents + ?,
             status = 'submitted',
             summary = ?,
             critique_notes = ?,
             output_json = ?,
             artifact_id = COALESCE(?, artifact_id),
             worktree_receipt_sha256 = COALESCE(?, worktree_receipt_sha256),
             updated_at = ?
         WHERE id = ? AND swarm_id = ? AND org_id = ? AND room_id = ?
           AND status NOT IN ('budget_tripped', 'failed')
           AND spent_microcents + ? <= allocated_microcents
           AND lease_epoch = ?
           AND assignee_employee_id = ?
         RETURNING *`
      : `UPDATE v10_swarm_branches
         SET spent_microcents = spent_microcents + ?,
             status = 'submitted',
             summary = ?,
             critique_notes = ?,
             output_json = ?,
             artifact_id = COALESCE(?, artifact_id),
             worktree_receipt_sha256 = COALESCE(?, worktree_receipt_sha256),
             updated_at = ?
         WHERE id = ? AND swarm_id = ? AND org_id = ? AND room_id = ?
           AND status NOT IN ('budget_tripped', 'failed')
           AND spent_microcents + ? <= allocated_microcents
           AND lease_epoch = ?
         RETURNING *`;

    const branchBindings = [
      deltaMicrocents,
      safeSummary,
      safeCritiqueNotes,
      outputJsonStr,
      artifactId,
      worktreeReceiptSha256,
      nowIso,
      branch.id,
      swarm.id,
      actor.orgId,
      actor.roomId,
      deltaMicrocents,
      effectiveLeaseEpoch,
      ...(enforceEmployeeAssignee ? [actor.actorId] : []),
    ];

    const updatedBranch = await c.env.DB.prepare(branchUpdateSql)
      .bind(...branchBindings)
      .first<SwarmBranchRow>();

    if (!updatedBranch) {
      // Compensate swarm spend reservation on concurrent branch guard failure.
      if (deltaMicrocents > 0) {
        await c.env.DB.prepare(
          `UPDATE v10_swarm_runs
           SET spent_microcents = MAX(0, spent_microcents - ?), updated_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ?`,
        )
          .bind(deltaMicrocents, nowIso, swarm.id, actor.orgId, actor.roomId)
          .run();
      }
      const latestBranch = await c.env.DB.prepare(
        `SELECT status, lease_epoch, assignee_employee_id FROM v10_swarm_branches
         WHERE id = ? AND swarm_id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
      )
        .bind(branch.id, swarm.id, actor.orgId, actor.roomId)
        .first<{
          status: V10SwarmBranchStatus;
          lease_epoch: number;
          assignee_employee_id: string | null;
        }>();

      if (!latestBranch) {
        return jsonErr(c, 404, "NOT_FOUND", "Swarm branch was not found.");
      }

      if (
        latestBranch.lease_epoch !== effectiveLeaseEpoch ||
        (enforceEmployeeAssignee && latestBranch.assignee_employee_id !== actor.actorId)
      ) {
        return jsonErr(
          c,
          409,
          "SWARM_STALE_LEASE_EPOCH",
          `Stale lease_epoch ${effectiveLeaseEpoch} or reassigned branch; current branch lease_epoch is ${latestBranch.lease_epoch}.`,
        );
      }

      if (latestBranch.status === "budget_tripped") {
        return jsonErr(
          c,
          402,
          "SWARM_BRANCH_BUDGET_TRIPPED",
          `Branch '${branch.branch_key}' has already tripped its microcent budget circuit breaker.`,
        );
      }

      if (latestBranch.status === "failed") {
        return jsonErr(
          c,
          409,
          "SWARM_BRANCH_NOT_ACTIVE",
          `Cannot submit results for failed branch '${branch.branch_key}'.`,
        );
      }

      return tripBranchCircuitBreaker(
        `Branch '${branch.branch_key}' budget slice (${branch.allocated_microcents}) exceeded concurrently; branch isolated as budget_tripped.`,
      );
    }

    await recordRoomActivity(
      c.env.DB,
      actor,
      "v10.swarm.branch.submitted",
      `${swarm.id}:${branch.branch_key}`,
    );

    const allBranches = (
      await loadSwarmBranches(c.env.DB, actor.orgId, actor.roomId, swarm.id)
    ).map(serializeSwarmBranch);

    return c.json({
      swarm: serializeSwarmRun(updatedSwarm, allBranches),
      branch: serializeSwarmBranch(updatedBranch),
    });
  });

  // --------------------------------------------------------------------------
  // 5. POST /orgs/:orgId/rooms/:roomId/swarms/:swarmId/advance
  // --------------------------------------------------------------------------
  app.post("/orgs/:orgId/rooms/:roomId/swarms/:swarmId/advance", async (c) => {
    const actor = await authorizeSwarmRoom(c, "task.create");
    if (actor instanceof Response) return actor;

    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const swarmId = c.req.param("swarmId");
    if (!SWARM_ID_RE.test(swarmId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Swarm run was not found.");
    }

    const parsedBody = await readBoundedJsonObject(c, true);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const recoverStale = body.recover_stale === true;
    if (body.recover_stale !== undefined && typeof body.recover_stale !== "boolean") {
      return jsonErr(c, 400, "INVALID_INPUT", "recover_stale must be a boolean.");
    }

    const swarm = await c.env.DB.prepare(
      `SELECT id, org_id, room_id, goal, topology, stage, current_round, max_rounds,
              total_budget_microcents, spent_microcents, eval_suite_id,
              latest_eval_run_id, latest_eval_score, synthesis_summary,
              synthesis_output_json, created_by_type, created_by_id, created_at, updated_at
       FROM v10_swarm_runs
       WHERE id = ? AND org_id = ? AND room_id = ?
       LIMIT 1`,
    )
      .bind(swarmId, actor.orgId, actor.roomId)
      .first<SwarmRunRow>();

    if (!swarm) {
      return jsonErr(c, 404, "NOT_FOUND", "Swarm run was not found.");
    }

    if (TERMINAL_STAGES.has(swarm.stage)) {
      return jsonErr(
        c,
        409,
        "SWARM_TERMINAL_STATE",
        `Swarm run '${swarm.id}' is already in terminal stage '${swarm.stage}'.`,
      );
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let branchRows = await loadSwarmBranches(c.env.DB, actor.orgId, actor.roomId, swarm.id);

    // Security: only human managers (room owner/approver or org owner/admin) OR active assigned
    // participants of this swarm may advance stages or submit synthesis/rubric overrides.
    const isManager = await isHumanSwarmManager(c.env, actor);
    const isAssignedParticipant =
      actor.actorType === "employee" &&
      branchRows.some(
        (b) =>
          b.assignee_employee_id === actor.actorId &&
          b.status !== "budget_tripped" &&
          b.status !== "failed",
      );
    if (!isManager && !isAssignedParticipant) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only a human room manager or an assigned participant of this swarm may advance or synthesize it.",
      );
    }

    let recoveredBranches: string[] = [];

    if (recoverStale) {
      const recovery = await recoverStaleBranches({
        env: c.env,
        actor,
        swarm,
        branches: branchRows,
        nowMs,
      });
      recoveredBranches = recovery.recoveredIds;
      branchRows = recovery.updatedBranches;
    }

    // Stage 1: fan_out -> parallel_execute
    if (swarm.stage === "fan_out") {
      const updatedSwarm = await c.env.DB.prepare(
        `UPDATE v10_swarm_runs
         SET stage = 'parallel_execute', updated_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ?
           AND stage = 'fan_out'
           AND current_round = ?
         RETURNING *`,
      )
        .bind(nowIso, swarm.id, actor.orgId, actor.roomId, swarm.current_round)
        .first<SwarmRunRow>();

      if (!updatedSwarm) {
        return jsonErr(
          c,
          409,
          "SWARM_CONCURRENT_MODIFICATION",
          "Swarm run stage changed concurrently; retry after refreshing swarm state.",
        );
      }

      const nextLeaseExpiresAt = new Date(nowMs + DEFAULT_LEASE_TTL_S * 1000).toISOString();
      const hasExecutors = branchRows.some((b) => b.role === "executor");
      const branchActivationStmts: D1PreparedStatement[] = [];
      for (const b of branchRows) {
        if (b.status === "pending" && (b.role === "executor" || !hasExecutors)) {
          branchActivationStmts.push(
            c.env.DB.prepare(
              `UPDATE v10_swarm_branches
               SET status = 'running', lease_expires_at = COALESCE(lease_expires_at, ?), updated_at = ?
               WHERE id = ? AND swarm_id = ? AND org_id = ? AND room_id = ? AND status = 'pending'`,
            ).bind(nextLeaseExpiresAt, nowIso, b.id, swarm.id, actor.orgId, actor.roomId),
          );
        }
      }
      if (branchActivationStmts.length > 0) {
        await c.env.DB.batch(branchActivationStmts);
      }
      await recordRoomActivity(c.env.DB, actor, "v10.swarm.stage.parallel_execute", swarm.id);

      const freshBranches = (
        await loadSwarmBranches(c.env.DB, actor.orgId, actor.roomId, swarm.id)
      ).map(serializeSwarmBranch);

      return c.json({
        swarm: serializeSwarmRun(updatedSwarm, freshBranches),
        branches: freshBranches,
        eval_result: null,
        recovered_branches: recoveredBranches,
      });
    }

    // Stage 2: parallel_execute -> critique_debate (or synthesize if no active critic branch)
    if (swarm.stage === "parallel_execute") {
      const executors = branchRows.filter((b) => b.role === "executor");
      const healthyExecutors = executors.filter(
        (b) => b.status !== "budget_tripped" && b.status !== "failed",
      );
      if (executors.length > 0 && healthyExecutors.length === 0) {
        if (recoverStale) {
          const serialized = branchRows.map(serializeSwarmBranch);
          return c.json({
            swarm: serializeSwarmRun(swarm, serialized),
            branches: serialized,
            eval_result: null,
            recovered_branches: recoveredBranches,
          });
        }
        return jsonErr(
          c,
          409,
          "SWARM_NO_HEALTHY_BRANCHES",
          "All executor branches have tripped their budgets or failed.",
        );
      }

      const pendingExecutors = healthyExecutors.filter(
        (b) => b.status !== "submitted" && b.status !== "critiqued",
      );
      if (pendingExecutors.length > 0) {
        if (recoverStale) {
          const serialized = branchRows.map(serializeSwarmBranch);
          return c.json({
            swarm: serializeSwarmRun(swarm, serialized),
            branches: serialized,
            eval_result: null,
            recovered_branches: recoveredBranches,
          });
        }
        return jsonErr(
          c,
          409,
          "SWARM_STAGE_NOT_READY",
          `Waiting for executor branch(es) to submit: ${pendingExecutors.map((b) => b.branch_key).join(", ")}.`,
        );
      }

      const activeCritics = branchRows.filter(
        (b) => b.role === "critic" && b.status !== "budget_tripped" && b.status !== "failed",
      );
      const nextStage: V10SwarmStage = activeCritics.length > 0 ? "critique_debate" : "synthesize";
      const updatedSwarm = await c.env.DB.prepare(
        `UPDATE v10_swarm_runs
         SET stage = ?, updated_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ?
           AND stage = 'parallel_execute'
           AND current_round = ?
         RETURNING *`,
      )
        .bind(nextStage, nowIso, swarm.id, actor.orgId, actor.roomId, swarm.current_round)
        .first<SwarmRunRow>();

      if (!updatedSwarm) {
        return jsonErr(
          c,
          409,
          "SWARM_CONCURRENT_MODIFICATION",
          "Swarm run stage changed concurrently; retry after refreshing swarm state.",
        );
      }

      const nextLeaseExpiresAt = new Date(nowMs + DEFAULT_LEASE_TTL_S * 1000).toISOString();
      const roleToActivate: V10SwarmBranchRole =
        nextStage === "critique_debate" ? "critic" : "synthesizer";
      const branchActivationStmts: D1PreparedStatement[] = [];
      for (const b of branchRows) {
        if (b.role === roleToActivate && b.status === "pending") {
          branchActivationStmts.push(
            c.env.DB.prepare(
              `UPDATE v10_swarm_branches
               SET status = 'running', lease_expires_at = COALESCE(lease_expires_at, ?), updated_at = ?
               WHERE id = ? AND swarm_id = ? AND org_id = ? AND room_id = ? AND status = 'pending'`,
            ).bind(nextLeaseExpiresAt, nowIso, b.id, swarm.id, actor.orgId, actor.roomId),
          );
        }
      }
      if (branchActivationStmts.length > 0) {
        await c.env.DB.batch(branchActivationStmts);
      }
      await recordRoomActivity(c.env.DB, actor, `v10.swarm.stage.${nextStage}`, swarm.id);

      const freshBranches = (
        await loadSwarmBranches(c.env.DB, actor.orgId, actor.roomId, swarm.id)
      ).map(serializeSwarmBranch);

      return c.json({
        swarm: serializeSwarmRun(updatedSwarm, freshBranches),
        branches: freshBranches,
        eval_result: null,
        recovered_branches: recoveredBranches,
      });
    }

    // Stage 3: critique_debate -> synthesize
    if (swarm.stage === "critique_debate") {
      const activeCritics = branchRows.filter(
        (b) => b.role === "critic" && b.status !== "budget_tripped" && b.status !== "failed",
      );
      const pendingCritics = activeCritics.filter(
        (b) =>
          b.status !== "submitted" &&
          b.status !== "critiqued" &&
          b.critique_notes.trim().length === 0,
      );

      if (pendingCritics.length > 0) {
        if (recoverStale) {
          const serialized = branchRows.map(serializeSwarmBranch);
          return c.json({
            swarm: serializeSwarmRun(swarm, serialized),
            branches: serialized,
            eval_result: null,
            recovered_branches: recoveredBranches,
          });
        }
        return jsonErr(
          c,
          409,
          "SWARM_STAGE_NOT_READY",
          `Waiting for critic branch(es) to submit critiques: ${pendingCritics.map((b) => b.branch_key).join(", ")}.`,
        );
      }

      const updatedSwarm = await c.env.DB.prepare(
        `UPDATE v10_swarm_runs
         SET stage = 'synthesize', updated_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ?
           AND stage = 'critique_debate'
           AND current_round = ?
         RETURNING *`,
      )
        .bind(nowIso, swarm.id, actor.orgId, actor.roomId, swarm.current_round)
        .first<SwarmRunRow>();

      if (!updatedSwarm) {
        return jsonErr(
          c,
          409,
          "SWARM_CONCURRENT_MODIFICATION",
          "Swarm run stage changed concurrently; retry after refreshing swarm state.",
        );
      }

      const nextLeaseExpiresAt = new Date(nowMs + DEFAULT_LEASE_TTL_S * 1000).toISOString();
      const branchActivationStmts: D1PreparedStatement[] = [];
      for (const b of branchRows) {
        if (b.role === "synthesizer" && b.status === "pending") {
          branchActivationStmts.push(
            c.env.DB.prepare(
              `UPDATE v10_swarm_branches
               SET status = 'running', lease_expires_at = COALESCE(lease_expires_at, ?), updated_at = ?
               WHERE id = ? AND swarm_id = ? AND org_id = ? AND room_id = ? AND status = 'pending'`,
            ).bind(nextLeaseExpiresAt, nowIso, b.id, swarm.id, actor.orgId, actor.roomId),
          );
        }
      }
      if (branchActivationStmts.length > 0) {
        await c.env.DB.batch(branchActivationStmts);
      }
      await recordRoomActivity(c.env.DB, actor, "v10.swarm.stage.synthesize", swarm.id);

      const freshBranches = (
        await loadSwarmBranches(c.env.DB, actor.orgId, actor.roomId, swarm.id)
      ).map(serializeSwarmBranch);

      return c.json({
        swarm: serializeSwarmRun(updatedSwarm, freshBranches),
        branches: freshBranches,
        eval_result: null,
        recovered_branches: recoveredBranches,
      });
    }

    // Stage 4 & 5: synthesize -> rubric_eval_gate -> completed (or bounded auto-backtrack / failed)
    if (swarm.stage === "synthesize" || swarm.stage === "rubric_eval_gate") {
      let rawSynthesisSummary = "";
      if (body.synthesis_summary !== undefined && body.synthesis_summary !== null) {
        if (typeof body.synthesis_summary !== "string" || body.synthesis_summary.length > 8000) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "synthesis_summary must be a string (<= 8000 chars).",
          );
        }
        rawSynthesisSummary = body.synthesis_summary.trim();
      }

      if (!rawSynthesisSummary) {
        const submittedSynthesizer = branchRows.find(
          (b) => b.role === "synthesizer" && b.summary.trim().length > 0,
        );
        if (submittedSynthesizer) {
          rawSynthesisSummary = submittedSynthesizer.summary.trim();
        } else if (swarm.synthesis_summary.trim().length > 0) {
          rawSynthesisSummary = swarm.synthesis_summary.trim();
        } else {
          rawSynthesisSummary = branchRows
            .filter((b) => b.summary.trim().length > 0 && b.status !== "budget_tripped")
            .map((b) => `[${b.branch_key}] ${b.summary.trim()}`)
            .join("\n")
            .slice(0, 8000);
        }
      }

      let synthesisOutputObj: Record<string, unknown> = parseJsonObjectSafe(
        swarm.synthesis_output_json,
      );
      if (body.synthesis_output_json !== undefined && body.synthesis_output_json !== null) {
        if (
          typeof body.synthesis_output_json !== "object" ||
          Array.isArray(body.synthesis_output_json)
        ) {
          return jsonErr(c, 400, "INVALID_INPUT", "synthesis_output_json must be a JSON object.");
        }
        synthesisOutputObj = body.synthesis_output_json as Record<string, unknown>;
      } else if (body.candidate !== undefined && body.candidate !== null) {
        if (typeof body.candidate !== "object" || Array.isArray(body.candidate)) {
          return jsonErr(c, 400, "INVALID_INPUT", "candidate must be a JSON object.");
        }
        synthesisOutputObj = body.candidate as Record<string, unknown>;
      }

      const fallbackLeaseGlobs = Array.from(
        new Set(
          branchRows
            .filter((b) => b.status !== "budget_tripped" && b.status !== "failed")
            .flatMap((b) => parseJsonStringArraySafe(b.lease_globs_json)),
        ),
      );
      const fallbackArtifactId =
        branchRows.find((b) => b.artifact_id !== null && b.status !== "budget_tripped")
          ?.artifact_id ?? null;
      const fallbackWorktreeReceipt =
        branchRows.find((b) => b.worktree_receipt_sha256 !== null && b.status !== "budget_tripped")
          ?.worktree_receipt_sha256 ?? null;

      const candidateCheck = validateEvalCandidateInput(
        body.candidate,
        rawSynthesisSummary,
        fallbackLeaseGlobs,
        fallbackArtifactId,
        fallbackWorktreeReceipt,
      );
      if (!candidateCheck.ok) {
        return jsonErr(c, 400, "INVALID_INPUT", candidateCheck.message);
      }

      const safeSynthesisSummary = redactSwarmText(rawSynthesisSummary);
      const safeSynthesisOutputJson = JSON.stringify(redactJsonValue(synthesisOutputObj));

      // Enter Stage 5 (`rubric_eval_gate`) explicitly with strict CAS predicate before evaluating.
      const gateSwarm = await c.env.DB.prepare(
        `UPDATE v10_swarm_runs
         SET stage = 'rubric_eval_gate',
             synthesis_summary = ?,
             synthesis_output_json = ?,
             updated_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ?
           AND stage IN ('synthesize', 'rubric_eval_gate')
           AND current_round = ?
         RETURNING *`,
      )
        .bind(
          safeSynthesisSummary,
          safeSynthesisOutputJson,
          nowIso,
          swarm.id,
          actor.orgId,
          actor.roomId,
          swarm.current_round,
        )
        .first<SwarmRunRow>();

      if (!gateSwarm) {
        return jsonErr(
          c,
          409,
          "SWARM_CONCURRENT_MODIFICATION",
          "Swarm run was modified or terminated concurrently before entering rubric_eval_gate.",
        );
      }

      // Resolve applicable rubric eval suites: explicit eval_suite_id AND all room enforced suites.
      const suitesToEvaluate: RubricEvalSuiteRow[] = [];
      const seenSuiteIds = new Set<string>();

      if (gateSwarm.eval_suite_id) {
        const boundSuite = await c.env.DB.prepare(
          `SELECT id, org_id, room_id, rubric_name, threshold, judge_model,
                  criteria_json, enforce_gate, created_by, created_at, updated_at
           FROM v9_rubric_eval_suites
           WHERE id = ? AND org_id = ? AND room_id = ?
           LIMIT 1`,
        )
          .bind(gateSwarm.eval_suite_id, actor.orgId, actor.roomId)
          .first<RubricEvalSuiteRow>();

        if (!boundSuite) {
          // Bound suite disappeared: fail closed cleanly with strict CAS fence.
          const failedSwarm = await c.env.DB.prepare(
            `UPDATE v10_swarm_runs
             SET stage = 'failed', updated_at = ?
             WHERE id = ? AND org_id = ? AND room_id = ?
               AND stage = 'rubric_eval_gate'
               AND current_round = ?
             RETURNING *`,
          )
            .bind(nowIso, gateSwarm.id, actor.orgId, actor.roomId, gateSwarm.current_round)
            .first<SwarmRunRow>();

          if (!failedSwarm) {
            return jsonErr(
              c,
              409,
              "SWARM_CONCURRENT_MODIFICATION",
              "Swarm run was modified or terminated concurrently during rubric gate evaluation.",
            );
          }

          await releaseSwarmTaskLeasesBestEffort(c.env, actor.orgId, actor.roomId, branchRows);
          const serializedBranches = branchRows.map(serializeSwarmBranch);
          return jsonErr(
            c,
            409,
            "EVAL_GATE_FAILED",
            `Bound rubric eval suite '${gateSwarm.eval_suite_id}' is no longer available.`,
            {
              swarm: serializeSwarmRun(failedSwarm, serializedBranches),
              branches: serializedBranches,
              eval_result: null,
              backtracked: false,
              recovered_branches: recoveredBranches,
            },
          );
        }

        suitesToEvaluate.push(boundSuite);
        seenSuiteIds.add(boundSuite.id);
      }

      const enforcedSuitesRes = await c.env.DB.prepare(
        `SELECT id, org_id, room_id, rubric_name, threshold, judge_model,
                criteria_json, enforce_gate, created_by, created_at, updated_at
         FROM v9_rubric_eval_suites
         WHERE org_id = ? AND room_id = ? AND enforce_gate = 1
         ORDER BY updated_at DESC, id ASC`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<RubricEvalSuiteRow>();

      for (const s of enforcedSuitesRes.results ?? []) {
        if (!seenSuiteIds.has(s.id)) {
          seenSuiteIds.add(s.id);
          suitesToEvaluate.push(s);
        }
      }

      // If no suite applies, complete cleanly with strict CAS predicate and emit immutable audit receipt.
      if (suitesToEvaluate.length === 0) {
        const completedSwarm = await c.env.DB.prepare(
          `UPDATE v10_swarm_runs
           SET stage = 'completed',
               synthesis_summary = ?,
               synthesis_output_json = ?,
               updated_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ?
             AND stage = 'rubric_eval_gate'
             AND current_round = ?
           RETURNING *`,
        )
          .bind(
            safeSynthesisSummary,
            safeSynthesisOutputJson,
            nowIso,
            gateSwarm.id,
            actor.orgId,
            actor.roomId,
            gateSwarm.current_round,
          )
          .first<SwarmRunRow>();

        if (!completedSwarm) {
          return jsonErr(
            c,
            409,
            "SWARM_CONCURRENT_MODIFICATION",
            "Swarm run was modified or terminated concurrently before completion.",
          );
        }

        await releaseSwarmTaskLeasesBestEffort(c.env, actor.orgId, actor.roomId, branchRows);
        await recordRoomActivity(c.env.DB, actor, "v10.swarm.completed", gateSwarm.id);
        await recordSensitiveAuditIfEnabled(c.env, {
          orgId: actor.orgId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          category: "task.approval",
          action: "swarm.run.completed",
          targetType: "v10_swarm_run",
          targetId: gateSwarm.id,
          metadata: {
            room_id: actor.roomId,
            topology: gateSwarm.topology,
            rounds_used: gateSwarm.current_round,
            spent_microcents: gateSwarm.spent_microcents,
            eval_run_id: null,
            eval_score: null,
          },
        });

        const serializedBranches = branchRows.map(serializeSwarmBranch);
        return c.json({
          swarm: serializeSwarmRun(completedSwarm, serializedBranches),
          branches: serializedBranches,
          eval_result: null,
          backtracked: false,
          recovered_branches: recoveredBranches,
        });
      }

      // Deterministic rubric evaluation against all applicable suites (fail on first failing suite).
      let primaryEvalResult: RubricEvalRecord | null = null;
      let activeSuite: RubricEvalSuiteRow = suitesToEvaluate[0]!;
      for (const currentSuite of suitesToEvaluate) {
        const result = await evaluateSwarmRubricCandidate({
          env: c.env,
          actor,
          swarm: gateSwarm,
          branches: branchRows,
          suite: currentSuite,
          candidate: candidateCheck.candidate,
          rawSynthesisSummary,
          rawSynthesisOutputObj: synthesisOutputObj,
        });
        if (!primaryEvalResult || !result.passed) {
          primaryEvalResult = result;
          activeSuite = currentSuite;
        }
        if (!result.passed) {
          break;
        }
      }

      const evalResult = primaryEvalResult!;

      if (evalResult.passed) {
        const completedSwarm = await c.env.DB.prepare(
          `UPDATE v10_swarm_runs
           SET stage = 'completed',
               latest_eval_run_id = ?,
               latest_eval_score = ?,
               synthesis_summary = ?,
               synthesis_output_json = ?,
               updated_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ?
             AND stage = 'rubric_eval_gate'
             AND current_round = ?
           RETURNING *`,
        )
          .bind(
            evalResult.id,
            evalResult.score,
            safeSynthesisSummary,
            safeSynthesisOutputJson,
            nowIso,
            gateSwarm.id,
            actor.orgId,
            actor.roomId,
            gateSwarm.current_round,
          )
          .first<SwarmRunRow>();

        if (!completedSwarm) {
          return jsonErr(
            c,
            409,
            "SWARM_CONCURRENT_MODIFICATION",
            "Swarm run was modified or terminated concurrently during rubric evaluation.",
          );
        }

        await releaseSwarmTaskLeasesBestEffort(c.env, actor.orgId, actor.roomId, branchRows);
        await recordRoomActivity(c.env.DB, actor, "v10.swarm.completed", gateSwarm.id);
        await recordSensitiveAuditIfEnabled(c.env, {
          orgId: actor.orgId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          category: "task.approval",
          action: "swarm.run.completed",
          targetType: "v10_swarm_run",
          targetId: gateSwarm.id,
          metadata: {
            room_id: actor.roomId,
            topology: gateSwarm.topology,
            rounds_used: gateSwarm.current_round,
            spent_microcents: gateSwarm.spent_microcents,
            eval_run_id: evalResult.id,
            eval_score: evalResult.score,
            eval_threshold: evalResult.threshold,
          },
        });

        const serializedBranches = branchRows.map(serializeSwarmBranch);
        return c.json({
          swarm: serializeSwarmRun(completedSwarm, serializedBranches),
          branches: serializedBranches,
          eval_result: evalResult,
          backtracked: false,
          recovered_branches: recoveredBranches,
        });
      }

      // Evaluation failed: check bounded auto-backtrack eligibility.
      const remainingBudgetBig =
        BigInt(gateSwarm.total_budget_microcents) - BigInt(gateSwarm.spent_microcents);
      if (gateSwarm.current_round < gateSwarm.max_rounds && remainingBudgetBig > 0n) {
        const nextRound = gateSwarm.current_round + 1;
        const backtrackedSwarm = await c.env.DB.prepare(
          `UPDATE v10_swarm_runs
           SET stage = 'synthesize',
               current_round = ?,
               latest_eval_run_id = ?,
               latest_eval_score = ?,
               synthesis_summary = ?,
               synthesis_output_json = ?,
               updated_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ?
             AND stage = 'rubric_eval_gate'
             AND current_round = ?
           RETURNING *`,
        )
          .bind(
            nextRound,
            evalResult.id,
            evalResult.score,
            safeSynthesisSummary,
            safeSynthesisOutputJson,
            nowIso,
            gateSwarm.id,
            actor.orgId,
            actor.roomId,
            gateSwarm.current_round,
          )
          .first<SwarmRunRow>();

        if (!backtrackedSwarm) {
          return jsonErr(
            c,
            409,
            "SWARM_CONCURRENT_MODIFICATION",
            "Swarm run was modified or terminated concurrently during rubric evaluation.",
          );
        }

        await recordRoomActivity(
          c.env.DB,
          actor,
          "v10.swarm.backtracked",
          `${gateSwarm.id}:round=${nextRound}:score=${evalResult.score}`,
        );

        const serializedBranches = branchRows.map(serializeSwarmBranch);
        return c.json({
          swarm: serializeSwarmRun(backtrackedSwarm, serializedBranches),
          branches: serializedBranches,
          eval_result: evalResult,
          backtracked: true,
          recovered_branches: recoveredBranches,
        });
      }

      // Max rounds reached or microcent budget exhausted -> mark failed with strict CAS & return 409 EVAL_GATE_FAILED.
      const failedSwarm = await c.env.DB.prepare(
        `UPDATE v10_swarm_runs
         SET stage = 'failed',
             latest_eval_run_id = ?,
             latest_eval_score = ?,
             synthesis_summary = ?,
             synthesis_output_json = ?,
             updated_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ?
           AND stage = 'rubric_eval_gate'
           AND current_round = ?
         RETURNING *`,
      )
        .bind(
          evalResult.id,
          evalResult.score,
          safeSynthesisSummary,
          safeSynthesisOutputJson,
          nowIso,
          gateSwarm.id,
          actor.orgId,
          actor.roomId,
          gateSwarm.current_round,
        )
        .first<SwarmRunRow>();

      if (!failedSwarm) {
        return jsonErr(
          c,
          409,
          "SWARM_CONCURRENT_MODIFICATION",
          "Swarm run was modified or terminated concurrently during rubric evaluation.",
        );
      }

      await releaseSwarmTaskLeasesBestEffort(c.env, actor.orgId, actor.roomId, branchRows);
      await recordRoomActivity(c.env.DB, actor, "v10.swarm.failed", gateSwarm.id);
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: actor.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        category: "task.approval",
        action: "swarm.run.failed",
        targetType: "v10_swarm_run",
        targetId: gateSwarm.id,
        metadata: {
          room_id: actor.roomId,
          eval_run_id: evalResult.id,
          eval_score: evalResult.score,
          eval_threshold: evalResult.threshold,
          rounds_used: gateSwarm.current_round,
          max_rounds: gateSwarm.max_rounds,
          budget_exhausted: remainingBudgetBig <= 0n,
        },
      });

      const serializedBranches = branchRows.map(serializeSwarmBranch);
      return jsonErr(
        c,
        409,
        "EVAL_GATE_FAILED",
        `Swarm '${gateSwarm.id}' failed rubric eval gate '${activeSuite.rubric_name}' on round ${gateSwarm.current_round}/${gateSwarm.max_rounds} (score ${evalResult.score} < threshold ${evalResult.threshold}).`,
        {
          swarm: serializeSwarmRun(failedSwarm, serializedBranches),
          branches: serializedBranches,
          eval_result: evalResult,
          backtracked: false,
          recovered_branches: recoveredBranches,
        },
      );
    }

    return jsonErr(c, 409, "SWARM_TERMINAL_STATE", "Swarm run cannot advance from current stage.");
  });

  // --------------------------------------------------------------------------
  // 6. POST /orgs/:orgId/rooms/:roomId/swarms/:swarmId/cancel
  // --------------------------------------------------------------------------
  app.post("/orgs/:orgId/rooms/:roomId/swarms/:swarmId/cancel", async (c) => {
    const actor = await authorizeSwarmRoom(c, "task.cancel");
    if (actor instanceof Response) return actor;

    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    if (!(await isHumanSwarmManager(c.env, actor))) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Human room owner, approver, or organization admin is required to cancel a swarm run.",
      );
    }

    const swarmId = c.req.param("swarmId");
    if (!SWARM_ID_RE.test(swarmId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Swarm run was not found.");
    }

    const parsedBody = await readBoundedJsonObject(c, true);
    if (!parsedBody.ok) return parsedBody.response;
    const reason =
      typeof parsedBody.value.reason === "string"
        ? redactSwarmText(parsedBody.value.reason.trim().slice(0, 500))
        : "";

    const existing = await c.env.DB.prepare(
      `SELECT id, stage FROM v10_swarm_runs WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(swarmId, actor.orgId, actor.roomId)
      .first<{ id: string; stage: V10SwarmStage }>();

    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Swarm run was not found.");
    }
    if (TERMINAL_STAGES.has(existing.stage)) {
      return jsonErr(
        c,
        409,
        "SWARM_TERMINAL_STATE",
        `Cannot cancel swarm run in terminal stage '${existing.stage}'.`,
      );
    }

    const nowIso = new Date().toISOString();
    const cancelled = await c.env.DB.prepare(
      `UPDATE v10_swarm_runs
       SET stage = 'cancelled', updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ?
         AND stage NOT IN ('completed', 'failed', 'cancelled')
       RETURNING *`,
    )
      .bind(nowIso, swarmId, actor.orgId, actor.roomId)
      .first<SwarmRunRow>();

    if (!cancelled) {
      return jsonErr(
        c,
        409,
        "SWARM_TERMINAL_STATE",
        "Swarm run transitioned to a terminal stage concurrently.",
      );
    }

    const branchRows = await loadSwarmBranches(c.env.DB, actor.orgId, actor.roomId, swarmId);
    await releaseSwarmTaskLeasesBestEffort(c.env, actor.orgId, actor.roomId, branchRows);
    await recordRoomActivity(c.env.DB, actor, "v10.swarm.cancelled", swarmId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: "swarm.run.cancelled",
      targetType: "v10_swarm_run",
      targetId: swarmId,
      metadata: {
        room_id: actor.roomId,
        previous_stage: existing.stage,
        ...(reason ? { reason } : {}),
      },
    });

    const branches = branchRows.map(serializeSwarmBranch);
    return c.json({
      swarm: serializeSwarmRun(cancelled, branches),
      branches,
    });
  });
}
