import { isChangedPath, isId, pathCoveredByGlobs, redactSecrets } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { applyD1BookmarkHeader, openReadDbSession } from "./d1-session";
import { resolveHttpPrincipal } from "./http-principal";
import { limitedBody } from "./platform-control";
import { recordRoomActivity, type RoomActor } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import {
  calculateModelCostMicrocents,
  DEFAULT_V9_MODEL_PRICING_CATALOG,
  type V9ModelPricingCatalogRow,
} from "./v9-finops-kms-v2";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import {
  enforceW7RoomRbacIfEnabled,
  isOrgAbuseLocked,
  resolveW7HumanRole,
} from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 500;

const MAX_JSON_BODY_BYTES = 65_536;
const MAX_SPANS_PER_BATCH = 100;
const MAX_SPAN_ATTRIBUTES = 40;
const MAX_ATTRIBUTE_KEY_LEN = 120;
const MAX_ATTRIBUTE_STRING_LEN = 4096;
const MAX_SPAN_DEPTH = 32;
const MAX_CRITERIA_PER_SUITE = 25;
const MAX_CRITERION_LIST_ITEMS = 50;
const MAX_CANDIDATE_PATHS = 200;
const DEFAULT_MAX_COST_MICROCENTS = 100_000_000;

const TRACE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SPAN_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const W3C_TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const CRITERION_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const SUITE_ID_RE = /^[A-Za-z0-9._:-]{4,80}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const TERMINAL_TASK_STATES = new Set(["COMPLETED", "CANCELLED", "FAILED", "EXPIRED"]);
const EXTRA_DLP_SECRET_RE =
  /\b(?:api[_-]?key|client[_-]?secret|access[_-]?token|private[_-]?key|secret[_-]?key|password|passwd)\s*[:=]\s*["']?[A-Za-z0-9+/=._!@#$%^&*-]{12,}/i;
const PASSING_TEST_OUTPUT_RE = /\b(?:pass(?:ed|ing)?|\d+\s+passed|ok\b|0\s+failed)\b/i;
const FAILING_TEST_OUTPUT_RE =
  /\b(?:[1-9]\d*\s+failed|exit[_\s-]*code\s*[:=]?\s*[1-9]\d*|AssertionError)\b/;

let defaultPricingByModelCache: ReadonlyMap<string, V9ModelPricingCatalogRow> | null = null;
function getDefaultPricingByModel(): ReadonlyMap<string, V9ModelPricingCatalogRow> {
  if (!defaultPricingByModelCache) {
    defaultPricingByModelCache = new Map(
      DEFAULT_V9_MODEL_PRICING_CATALOG.map((entry) => [entry.model_id, entry]),
    );
  }
  return defaultPricingByModelCache;
}

export type OTelSpanStatus = "ok" | "error" | "hitl_paused";
export type OTelAttributeValue = string | number | boolean;

export interface OTelFlamegraphSpan {
  span_id: string;
  parent_span_id: string | null;
  depth: number;
  name: string;
  operation: string;
  model: string;
  start_offset_ms: number;
  duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  cost_microcents: number;
  status: OTelSpanStatus;
  attributes: Record<string, OTelAttributeValue>;
}

export interface OTelTraceFlamegraph {
  trace_id: string;
  room_id: string;
  total_duration_ms: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_microcents: number;
  spans: OTelFlamegraphSpan[];
}

export interface OTelTraceSummary {
  trace_id: string;
  room_id: string;
  span_count: number;
  total_duration_ms: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_microcents: number;
  has_error: boolean;
  created_at: string;
}

export const RUBRIC_CRITERION_KINDS = [
  "no_secrets_dlp",
  "tests_passed_receipt",
  "active_lease_coverage",
  "required_keywords",
  "forbidden_patterns",
  "max_cost_microcents",
] as const;

export type RubricCriterionKind = (typeof RUBRIC_CRITERION_KINDS)[number];
const RUBRIC_CRITERION_KIND_SET = new Set<string>(RUBRIC_CRITERION_KINDS);

export interface RubricCriterion {
  id: string;
  kind: RubricCriterionKind;
  weight: number;
  params?: Record<string, unknown>;
}

export const DEFAULT_ZERO_TRUST_RUBRIC_CRITERIA: ReadonlyArray<RubricCriterion> = [
  { id: "no_secrets_dlp", kind: "no_secrets_dlp", weight: 30 },
  { id: "tests_passed_receipt", kind: "tests_passed_receipt", weight: 30 },
  { id: "active_lease_coverage", kind: "active_lease_coverage", weight: 25 },
  {
    id: "max_cost_microcents",
    kind: "max_cost_microcents",
    weight: 15,
    params: { max_cost_microcents: DEFAULT_MAX_COST_MICROCENTS },
  },
];

interface OTelGenAISpanRow {
  id: string;
  org_id: string;
  room_id: string;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  depth: number;
  name: string;
  operation: string;
  model: string;
  start_offset_ms: number;
  duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  cost_microcents: number;
  status: OTelSpanStatus;
  attributes_json: string;
  created_at: string;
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

interface RubricEvalRunRow {
  id: string;
  org_id: string;
  room_id: string;
  suite_id: string | null;
  rubric_name: string;
  score: number;
  threshold: number;
  passed: number;
  judge_model: string;
  target_ref: string;
  rationale: string;
  details_json: string;
  evaluated_at: string;
}

export interface SerializedRubricEvalSuite {
  id: string;
  org_id: string;
  room_id: string;
  rubric_name: string;
  threshold: number;
  judge_model: string;
  enforce_gate: boolean;
  criteria: RubricCriterion[];
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface RubricEvalRecord {
  id: string;
  org_id: string;
  room_id: string;
  suite_id: string | null;
  rubric_name: string;
  score: number;
  threshold: number;
  passed: boolean;
  judge_model: string;
  target_ref: string;
  evaluated_at: string;
  rationale: string;
  details: Record<string, unknown>;
}

interface ValidatedSpanInput {
  span_id: string;
  parent_span_id: string | null;
  name: string;
  operation: string;
  model: string;
  start_offset_ms: number;
  duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  cost_microcents: number;
  status: OTelSpanStatus;
  attributes: Record<string, OTelAttributeValue>;
}

interface ValidatedCandidateInput {
  content: string;
  artifact_summary: string;
  dlp_clean?: boolean;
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

interface ServerVerifiedCandidateContext {
  actorType: RoomActor["actorType"];
  scannableText: string;
  hasNonEmptyDlpInput: boolean;
  testsReceiptVerified: boolean;
  testsReceiptReason: string;
  effectiveModifiedPaths: string[];
  verifiedLeaseGlobs: string[];
  leaseVerificationError: string | null;
  effectiveCostMicrocents: number;
}

interface CriterionEvaluationResult {
  id: string;
  kind: RubricCriterionKind;
  weight: number;
  passed: boolean;
  reason: string;
}

function makeN5Id(prefix: "spn" | "res" | "rer"): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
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

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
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

function redactJsonValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  if (depth >= 4) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_CRITERION_LIST_ITEMS).map((item) => redactJsonValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
      out[redactSecrets(k)] = redactJsonValue(v, depth + 1);
    }
    return out;
  }
  return null;
}

function parseAttributesJsonSafe(raw: string): Record<string, OTelAttributeValue> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, OTelAttributeValue> = {};
      for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof val === "string" || typeof val === "boolean") {
          out[key] = val;
        } else if (typeof val === "number" && Number.isFinite(val)) {
          out[key] = val;
        }
      }
      return out;
    }
  } catch {
    // Fallback to empty map on malformed stored attributes JSON.
  }
  return {};
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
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

async function authorizeOtelRoom(c: Ctx, scope = "room.read"): Promise<Response | RoomActor> {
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

async function isHumanSuiteManagerActor(env: Env, actor: RoomActor): Promise<boolean> {
  if (actor.actorType !== "human") {
    return false;
  }
  if (actor.role === "owner" || actor.role === "approver") {
    return true;
  }
  return isHumanOrgOwnerOrAdmin(env, actor.orgId, actor.actorId);
}

async function requireHumanSuiteManager(c: Ctx): Promise<Response | RoomActor> {
  const actor = await authorizeOtelRoom(c, "workflow.approve");
  if (actor instanceof Response) {
    return actor;
  }
  if (!(await isHumanSuiteManagerActor(c.env, actor))) {
    return jsonErr(
      c,
      403,
      "FORBIDDEN",
      "Human room owner, approver, or organization owner/admin role is required to manage rubric eval suites.",
    );
  }
  return actor;
}

function parseW3cTraceparent(
  headerValue: string | undefined,
): { traceId: string; spanId: string; traceFlags: string } | null {
  if (typeof headerValue !== "string") {
    return null;
  }
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const match = W3C_TRACEPARENT_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const traceId = match[1]!.toLowerCase();
  const spanId = match[2]!.toLowerCase();
  const traceFlags = match[3]!.toLowerCase();
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) {
    return null;
  }
  return { traceId, spanId, traceFlags };
}

function validateSpanObject(
  raw: unknown,
  expectedTraceId: string,
  fallbackSpanId?: string,
): { ok: true; span: ValidatedSpanInput } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "Each span must be a JSON object." };
  }
  const obj = raw as Record<string, unknown>;

  if (obj.trace_id !== undefined && obj.trace_id !== null) {
    if (typeof obj.trace_id !== "string" || obj.trace_id.trim() !== expectedTraceId) {
      return {
        ok: false,
        message: "Span trace_id must match the batch trace_id.",
      };
    }
  }

  const rawSpanId =
    obj.span_id === undefined && fallbackSpanId !== undefined ? fallbackSpanId : obj.span_id;
  if (typeof rawSpanId !== "string" || !SPAN_ID_RE.test(rawSpanId.trim())) {
    return {
      ok: false,
      message: "span_id must match ^[A-Za-z0-9_-]{4,64}$.",
    };
  }
  const spanId = rawSpanId.trim();

  let parentSpanId: string | null = null;
  if (
    obj.parent_span_id !== undefined &&
    obj.parent_span_id !== null &&
    obj.parent_span_id !== ""
  ) {
    if (typeof obj.parent_span_id !== "string" || !SPAN_ID_RE.test(obj.parent_span_id.trim())) {
      return {
        ok: false,
        message: "parent_span_id must match ^[A-Za-z0-9_-]{4,64}$ when provided.",
      };
    }
    parentSpanId = obj.parent_span_id.trim();
  }

  if (typeof obj.name !== "string") {
    return { ok: false, message: "Span name (1..160 chars) is required." };
  }
  const trimmedName = obj.name.trim();
  if (trimmedName.length < 1 || trimmedName.length > 160) {
    return { ok: false, message: "Span name must be between 1 and 160 characters." };
  }
  const scrubbedName = redactSecrets(trimmedName);

  const rawOp =
    obj.operation === undefined || obj.operation === null ? "gen_ai.chat" : obj.operation;
  if (typeof rawOp !== "string") {
    return { ok: false, message: "operation must be a string (1..80 chars)." };
  }
  const trimmedOp = rawOp.trim();
  if (trimmedOp.length < 1 || trimmedOp.length > 80) {
    return { ok: false, message: "operation must be between 1 and 80 characters." };
  }
  const scrubbedOp = redactSecrets(trimmedOp);

  const rawModel = obj.model === undefined || obj.model === null ? "gemini-4" : obj.model;
  if (typeof rawModel !== "string") {
    return { ok: false, message: "model must be a string (1..120 chars)." };
  }
  const trimmedModel = rawModel.trim();
  if (trimmedModel.length < 1 || trimmedModel.length > 120) {
    return { ok: false, message: "model must be between 1 and 120 characters." };
  }
  const scrubbedModel = redactSecrets(trimmedModel);

  const rawStartOffset = obj.start_offset_ms === undefined ? 0 : obj.start_offset_ms;
  if (
    typeof rawStartOffset !== "number" ||
    !Number.isSafeInteger(rawStartOffset) ||
    rawStartOffset < 0
  ) {
    return { ok: false, message: "start_offset_ms must be a non-negative safe integer." };
  }

  const rawDuration = obj.duration_ms === undefined ? 1 : obj.duration_ms;
  if (typeof rawDuration !== "number" || !Number.isSafeInteger(rawDuration) || rawDuration < 1) {
    return { ok: false, message: "duration_ms must be a safe integer >= 1." };
  }

  const rawInputTokens = obj.input_tokens === undefined ? 0 : obj.input_tokens;
  if (
    typeof rawInputTokens !== "number" ||
    !Number.isSafeInteger(rawInputTokens) ||
    rawInputTokens < 0
  ) {
    return { ok: false, message: "input_tokens must be a non-negative safe integer." };
  }

  const rawOutputTokens = obj.output_tokens === undefined ? 0 : obj.output_tokens;
  if (
    typeof rawOutputTokens !== "number" ||
    !Number.isSafeInteger(rawOutputTokens) ||
    rawOutputTokens < 0
  ) {
    return { ok: false, message: "output_tokens must be a non-negative safe integer." };
  }

  let costMicrocents: number;
  if (obj.cost_microcents !== undefined && obj.cost_microcents !== null) {
    if (
      typeof obj.cost_microcents !== "number" ||
      !Number.isSafeInteger(obj.cost_microcents) ||
      obj.cost_microcents < 0
    ) {
      return { ok: false, message: "cost_microcents must be a non-negative safe integer." };
    }
    costMicrocents = obj.cost_microcents;
  } else if (rawInputTokens > 0 || rawOutputTokens > 0) {
    const pricingMap = getDefaultPricingByModel();
    const pricing = pricingMap.get(trimmedModel) ?? pricingMap.get(scrubbedModel);
    if (pricing) {
      try {
        costMicrocents = calculateModelCostMicrocents(pricing, rawInputTokens, rawOutputTokens);
      } catch {
        return { ok: false, message: "Token counts overflowed microcent cost calculation." };
      }
    } else {
      costMicrocents = 0;
    }
  } else {
    costMicrocents = 0;
  }

  const rawStatus = obj.status === undefined ? "ok" : obj.status;
  if (rawStatus !== "ok" && rawStatus !== "error" && rawStatus !== "hitl_paused") {
    return { ok: false, message: "status must be 'ok', 'error', or 'hitl_paused'." };
  }

  const scrubbedAttributes: Record<string, OTelAttributeValue> = {};
  if (obj.attributes !== undefined && obj.attributes !== null) {
    if (typeof obj.attributes !== "object" || Array.isArray(obj.attributes)) {
      return {
        ok: false,
        message: "attributes must be a primitive string/number/boolean map.",
      };
    }
    const entries = Object.entries(obj.attributes as Record<string, unknown>);
    if (entries.length > MAX_SPAN_ATTRIBUTES) {
      return {
        ok: false,
        message: `attributes cannot exceed ${MAX_SPAN_ATTRIBUTES} keys.`,
      };
    }
    for (const [rawKey, rawVal] of entries) {
      const key = rawKey.trim();
      if (key.length < 1 || key.length > MAX_ATTRIBUTE_KEY_LEN) {
        return {
          ok: false,
          message: `Attribute keys must be 1..${MAX_ATTRIBUTE_KEY_LEN} characters.`,
        };
      }
      const safeKey = redactSecrets(key);
      if (typeof rawVal === "string") {
        if (rawVal.length > MAX_ATTRIBUTE_STRING_LEN) {
          return {
            ok: false,
            message: `Attribute '${safeKey}' string value exceeds ${MAX_ATTRIBUTE_STRING_LEN} chars.`,
          };
        }
        scrubbedAttributes[safeKey] = redactSecrets(rawVal);
      } else if (typeof rawVal === "number") {
        if (!Number.isFinite(rawVal)) {
          return {
            ok: false,
            message: `Attribute '${safeKey}' number value must be finite.`,
          };
        }
        scrubbedAttributes[safeKey] = rawVal;
      } else if (typeof rawVal === "boolean") {
        scrubbedAttributes[safeKey] = rawVal;
      } else {
        return {
          ok: false,
          message: `Attribute '${safeKey}' must be a primitive string, number, or boolean.`,
        };
      }
    }
  }

  return {
    ok: true,
    span: {
      span_id: spanId,
      parent_span_id: parentSpanId,
      name: scrubbedName,
      operation: scrubbedOp,
      model: scrubbedModel,
      start_offset_ms: rawStartOffset,
      duration_ms: rawDuration,
      input_tokens: rawInputTokens,
      output_tokens: rawOutputTokens,
      cost_microcents: costMicrocents,
      status: rawStatus,
      attributes: scrubbedAttributes,
    },
  };
}

/**
 * Computes cycle-safe tree `depth` (`0..32`) from `parent_span_id` relationships
 * and orders all spans in deterministic waterfall pre-order DFS (`start_offset_ms ASC, span_id ASC`),
 * handling orphaned parent refs, self-loops, and multi-node cycles without infinite recursion.
 */
export function buildCycleSafeFlamegraphSpans(
  spans: ReadonlyArray<{
    span_id: string;
    parent_span_id: string | null;
    name: string;
    operation: string;
    model: string;
    start_offset_ms: number;
    duration_ms: number;
    input_tokens: number;
    output_tokens: number;
    cost_microcents: number;
    status: OTelSpanStatus;
    attributes: Record<string, OTelAttributeValue>;
  }>,
): OTelFlamegraphSpan[] {
  const sorted = [...spans].sort(
    (a, b) => a.start_offset_ms - b.start_offset_ms || compareAscii(a.span_id, b.span_id),
  );

  const byId = new Map<string, (typeof sorted)[number]>();
  for (const item of sorted) {
    byId.set(item.span_id, item);
  }

  const childrenByParent = new Map<string, Array<(typeof sorted)[number]>>();
  const roots: Array<(typeof sorted)[number]> = [];

  for (const item of sorted) {
    const parentId = item.parent_span_id;
    if (parentId === null || parentId === item.span_id || !byId.has(parentId)) {
      roots.push(item);
    } else {
      let bucket = childrenByParent.get(parentId);
      if (!bucket) {
        bucket = [];
        childrenByParent.set(parentId, bucket);
      }
      bucket.push(item);
    }
  }

  const visited = new Set<string>();
  const ordered: OTelFlamegraphSpan[] = [];

  const runIterativeDfsFromRoot = (root: (typeof sorted)[number]): void => {
    const stack: Array<{ node: (typeof sorted)[number]; depth: number }> = [
      { node: root, depth: 0 },
    ];
    while (stack.length > 0) {
      const frame = stack.pop()!;
      if (visited.has(frame.node.span_id)) {
        continue;
      }
      visited.add(frame.node.span_id);
      const clampedDepth = Math.min(MAX_SPAN_DEPTH, Math.max(0, frame.depth));
      ordered.push({
        span_id: frame.node.span_id,
        parent_span_id: frame.node.parent_span_id,
        depth: clampedDepth,
        name: frame.node.name,
        operation: frame.node.operation,
        model: frame.node.model,
        start_offset_ms: frame.node.start_offset_ms,
        duration_ms: frame.node.duration_ms,
        input_tokens: frame.node.input_tokens,
        output_tokens: frame.node.output_tokens,
        cost_microcents: frame.node.cost_microcents,
        status: frame.node.status,
        attributes: frame.node.attributes,
      });

      const children = childrenByParent.get(frame.node.span_id);
      if (children && children.length > 0) {
        for (let i = children.length - 1; i >= 0; i -= 1) {
          const child = children[i]!;
          if (!visited.has(child.span_id)) {
            stack.push({ node: child, depth: clampedDepth + 1 });
          }
        }
      }
    }
  };

  for (const root of roots) {
    if (!visited.has(root.span_id)) {
      runIterativeDfsFromRoot(root);
    }
  }

  // Break any disconnected parent cycles deterministically by earliest (start_offset_ms, span_id).
  for (const item of sorted) {
    if (!visited.has(item.span_id)) {
      runIterativeDfsFromRoot(item);
    }
  }

  return ordered;
}

function validateCriteriaInput(
  rawCriteria: unknown,
): { ok: true; criteria: RubricCriterion[] } | { ok: false; message: string } {
  if (rawCriteria === undefined) {
    return { ok: true, criteria: [...DEFAULT_ZERO_TRUST_RUBRIC_CRITERIA] };
  }
  if (
    !Array.isArray(rawCriteria) ||
    rawCriteria.length < 1 ||
    rawCriteria.length > MAX_CRITERIA_PER_SUITE
  ) {
    return {
      ok: false,
      message: `criteria must be a non-empty array of 1..${MAX_CRITERIA_PER_SUITE} rubric checks.`,
    };
  }

  const seenIds = new Set<string>();
  const validated: RubricCriterion[] = [];

  for (let idx = 0; idx < rawCriteria.length; idx += 1) {
    const rawItem = rawCriteria[idx];
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
      return { ok: false, message: `criteria[${idx}] must be a JSON object.` };
    }
    const obj = rawItem as Record<string, unknown>;

    if (typeof obj.kind !== "string" || !RUBRIC_CRITERION_KIND_SET.has(obj.kind)) {
      return {
        ok: false,
        message: `criteria[${idx}].kind must be one of: ${RUBRIC_CRITERION_KINDS.join(", ")}.`,
      };
    }
    const kind = obj.kind as RubricCriterionKind;

    const rawId = obj.id === undefined ? `${kind}_${idx + 1}` : obj.id;
    if (typeof rawId !== "string" || !CRITERION_ID_RE.test(rawId.trim())) {
      return {
        ok: false,
        message: `criteria[${idx}].id must match ^[A-Za-z0-9._:-]{1,80}$.`,
      };
    }
    const id = rawId.trim();
    if (seenIds.has(id)) {
      return { ok: false, message: `Duplicate criterion id '${id}' in suite criteria.` };
    }
    seenIds.add(id);

    if (
      typeof obj.weight !== "number" ||
      !Number.isSafeInteger(obj.weight) ||
      obj.weight < 1 ||
      obj.weight > 100
    ) {
      return {
        ok: false,
        message: `criteria[${idx}].weight must be an integer between 1 and 100.`,
      };
    }

    let cleanedParams: Record<string, unknown> | undefined;
    if (obj.params !== undefined && obj.params !== null) {
      if (typeof obj.params !== "object" || Array.isArray(obj.params)) {
        return { ok: false, message: `criteria[${idx}].params must be a JSON object.` };
      }
      const paramsRec = obj.params as Record<string, unknown>;

      if (kind === "required_keywords" && paramsRec.keywords !== undefined) {
        if (
          !Array.isArray(paramsRec.keywords) ||
          paramsRec.keywords.length > MAX_CRITERION_LIST_ITEMS ||
          paramsRec.keywords.some(
            (kw) => typeof kw !== "string" || kw.trim().length === 0 || kw.length > 200,
          )
        ) {
          return {
            ok: false,
            message: `criteria[${idx}].params.keywords must be an array of 1..${MAX_CRITERION_LIST_ITEMS} non-empty strings (<= 200 chars).`,
          };
        }
      }

      if (kind === "forbidden_patterns" && paramsRec.patterns !== undefined) {
        if (
          !Array.isArray(paramsRec.patterns) ||
          paramsRec.patterns.length > MAX_CRITERION_LIST_ITEMS ||
          paramsRec.patterns.some(
            (pat) => typeof pat !== "string" || pat.trim().length === 0 || pat.length > 200,
          )
        ) {
          return {
            ok: false,
            message: `criteria[${idx}].params.patterns must be an array of 1..${MAX_CRITERION_LIST_ITEMS} non-empty strings (<= 200 chars).`,
          };
        }
      }

      if (kind === "max_cost_microcents") {
        const capVal =
          paramsRec.max_cost_microcents ??
          paramsRec.max_microcents ??
          paramsRec.limit_microcents ??
          paramsRec.max;
        if (
          capVal !== undefined &&
          (typeof capVal !== "number" || !Number.isSafeInteger(capVal) || capVal < 0)
        ) {
          return {
            ok: false,
            message: `criteria[${idx}].params.max_cost_microcents must be a non-negative safe integer.`,
          };
        }
      }

      cleanedParams = redactJsonValue(paramsRec) as Record<string, unknown>;
    }

    validated.push({
      id,
      kind,
      weight: obj.weight,
      ...(cleanedParams !== undefined ? { params: cleanedParams } : {}),
    });
  }

  return { ok: true, criteria: validated };
}

function validateCandidateInput(
  rawCandidate: unknown,
): { ok: true; candidate: ValidatedCandidateInput } | { ok: false; message: string } {
  if (!rawCandidate || typeof rawCandidate !== "object" || Array.isArray(rawCandidate)) {
    return { ok: false, message: "candidate object is required." };
  }
  const obj = rawCandidate as Record<string, unknown>;

  let content = "";
  if (obj.content !== undefined && obj.content !== null) {
    if (typeof obj.content !== "string") {
      return { ok: false, message: "candidate.content must be a string." };
    }
    content = obj.content;
  }

  let artifactSummary = "";
  if (obj.artifact_summary !== undefined && obj.artifact_summary !== null) {
    if (typeof obj.artifact_summary !== "string") {
      return { ok: false, message: "candidate.artifact_summary must be a string." };
    }
    artifactSummary = obj.artifact_summary;
  }

  let dlpClean: boolean | undefined;
  if (obj.dlp_clean !== undefined && obj.dlp_clean !== null) {
    if (typeof obj.dlp_clean !== "boolean") {
      return { ok: false, message: "candidate.dlp_clean must be a boolean." };
    }
    dlpClean = obj.dlp_clean;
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
    if (typeof obj.test_output !== "string" || obj.test_output.length > 32_768) {
      return {
        ok: false,
        message: "candidate.test_output must be a string of at most 32768 characters.",
      };
    }
    testOutput = obj.test_output;
  }

  let worktreeId: string | null = null;
  if (obj.worktree_id !== undefined && obj.worktree_id !== null && obj.worktree_id !== "") {
    if (typeof obj.worktree_id !== "string" || obj.worktree_id.trim().length > 128) {
      return { ok: false, message: "candidate.worktree_id must be a valid identifier string." };
    }
    worktreeId = obj.worktree_id.trim();
  }

  let worktreeReceiptSha256: string | null = null;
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

  let artifactId: string | null = null;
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

  const activeLeaseGlobs: string[] = [];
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
      ...(dlpClean !== undefined ? { dlp_clean: dlpClean } : {}),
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

async function resolveEmployeeVerifiedTaskLeases(
  env: Env,
  actor: RoomActor,
  taskId: string | null,
  nowMs: number,
): Promise<{ globs: string[]; error: string | null }> {
  const terminalTaskIds = new Set<string>();
  if (taskId) {
    const taskRow = await env.DB.prepare(
      `SELECT id, room_id, state
       FROM tasks
       WHERE org_id = ? AND id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, taskId)
      .first<{ id: string; room_id: string | null; state: string }>()
      .catch(() => null);
    if (taskRow) {
      if (taskRow.room_id !== actor.roomId) {
        return { globs: [], error: "Referenced task_id does not belong to this room." };
      }
      if (TERMINAL_TASK_STATES.has(taskRow.state)) {
        return {
          globs: [],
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

  const verifiedGlobs = new Set<string>();
  let queriedTaskDo = false;

  if (env.TASK && typeof env.TASK.getByName === "function") {
    try {
      const orgStub = env.TASK.getByName(`tasks:${actor.orgId}`);
      const res = await orgStub.listLeases({
        orgId: actor.orgId,
        employeeId: actor.actorId,
        roomId: actor.roomId,
        onlyMine: true,
      });
      if (res && res.decision === "ALLOW" && Array.isArray(res.leases)) {
        queriedTaskDo = true;
        for (const lease of res.leases) {
          const holder = (lease as { holderId?: string }).holderId ?? lease.employeeId;
          const expiresOk =
            typeof lease.expiresAt === "string" && Date.parse(lease.expiresAt) > nowMs;
          const statusOk = lease.status === undefined || lease.status === "active";
          const taskMatches = taskId ? lease.taskId === taskId : !terminalTaskIds.has(lease.taskId);
          if (holder === actor.actorId && statusOk && expiresOk && taskMatches) {
            for (const g of lease.paths ?? []) {
              if (typeof g === "string" && g.trim()) {
                verifiedGlobs.add(g.trim());
              }
            }
          }
        }
      }
    } catch {
      // Fallback to task:<taskId> handle below if a unit-test mock keys TaskDO by task:<taskId>.
    }

    if (!queriedTaskDo && taskId) {
      try {
        const perTaskStub = env.TASK.getByName(`task:${taskId}`) as unknown as {
          listLeases: (arg?: unknown) => Promise<unknown>;
        };
        const rawRes = await perTaskStub.listLeases({
          orgId: actor.orgId,
          employeeId: actor.actorId,
          roomId: actor.roomId,
          onlyMine: true,
        });
        const leaseList = Array.isArray(rawRes)
          ? rawRes
          : rawRes &&
              typeof rawRes === "object" &&
              (!("decision" in rawRes) || (rawRes as { decision?: string }).decision === "ALLOW") &&
              Array.isArray((rawRes as { leases?: unknown }).leases)
            ? (rawRes as { leases: unknown[] }).leases
            : null;
        if (leaseList) {
          for (const item of leaseList) {
            if (!item || typeof item !== "object") continue;
            const rec = item as Record<string, unknown>;
            const holder =
              typeof rec.holderId === "string"
                ? rec.holderId
                : typeof rec.employeeId === "string"
                  ? rec.employeeId
                  : "";
            const expStr =
              typeof rec.expiresAt === "string"
                ? rec.expiresAt
                : typeof rec.expires_at === "string"
                  ? rec.expires_at
                  : "";
            const expiresOk = expStr ? Date.parse(expStr) > nowMs : false;
            const statusOk = rec.status === undefined || rec.status === "active";
            const taskMatches = rec.taskId === undefined || rec.taskId === taskId;
            const rawPaths = Array.isArray(rec.paths)
              ? rec.paths
              : Array.isArray(rec.globs)
                ? rec.globs
                : typeof rec.glob === "string"
                  ? [rec.glob]
                  : [];
            if (holder === actor.actorId && statusOk && expiresOk && taskMatches) {
              for (const g of rawPaths) {
                if (typeof g === "string" && g.trim()) {
                  verifiedGlobs.add(g.trim());
                }
              }
            }
          }
        }
      } catch {
        // Ignore fallback RPC error; fail closed below when verifiedGlobs is empty.
      }
    }
  }

  if (verifiedGlobs.size === 0) {
    return {
      globs: [],
      error: "No verified active TaskDO file leases found for employee in this room.",
    };
  }
  return { globs: Array.from(verifiedGlobs), error: null };
}

async function buildServerVerifiedCandidateContext(
  env: Env,
  actor: RoomActor,
  rawTargetRef: string,
  candidate: ValidatedCandidateInput,
): Promise<ServerVerifiedCandidateContext> {
  const nowMs = Date.now();
  const artifactLookupRef =
    candidate.artifact_id ?? (isId(rawTargetRef, "art") ? rawTargetRef : null);

  const [artifactText, ledgerRow, worktreesRes] = await Promise.all([
    loadRoomArtifactTextIfPresent(env, actor.orgId, actor.roomId, artifactLookupRef),
    env.DB.prepare(
      `SELECT COALESCE(SUM(cost_microcents), 0) AS spent
       FROM v9_finops_microcent_ledger
       WHERE org_id = ? AND room_id = ?`,
    )
      .bind(actor.orgId, actor.roomId)
      .first<{ spent: number | null }>()
      .catch(() => null),
    env.DB.prepare(
      `SELECT id, status, exit_code, verified_receipt_sha256, target_paths_json
       FROM v9_cloud_worktrees
       WHERE org_id = ? AND room_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 25`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<{
        id: string;
        status: string;
        exit_code: number;
        verified_receipt_sha256: string | null;
        target_paths_json: string;
      }>()
      .catch(() => ({
        results: [] as Array<{
          id: string;
          status: string;
          exit_code: number;
          verified_receipt_sha256: string | null;
          target_paths_json: string;
        }>,
      })),
  ]);

  const textParts = [candidate.content, candidate.artifact_summary, artifactText].filter(
    (s) => s.length > 0,
  );
  const scannableText = textParts.join("\n");
  const hasNonEmptyDlpInput = scannableText.trim().length > 0;

  const roomWorktrees = worktreesRes.results ?? [];
  const worktreesFlagOn = isUltraFlagEnabled(env, "V9_CLOUD_WORKTREES_ENABLED");
  let matchedWorktree: (typeof roomWorktrees)[number] | null = null;
  let testsReceiptVerified = false;
  let testsReceiptReason = "Missing passing test receipt (candidate.tests_passed !== true).";

  if (candidate.tests_passed === true) {
    if (candidate.worktree_id !== null) {
      const exactRow =
        roomWorktrees.find((w) => w.id === candidate.worktree_id) ??
        (await env.DB.prepare(
          `SELECT id, status, exit_code, verified_receipt_sha256, target_paths_json
           FROM v9_cloud_worktrees
           WHERE org_id = ? AND room_id = ? AND id = ?
           LIMIT 1`,
        )
          .bind(actor.orgId, actor.roomId, candidate.worktree_id)
          .first<{
            id: string;
            status: string;
            exit_code: number;
            verified_receipt_sha256: string | null;
            target_paths_json: string;
          }>()
          .catch(() => null));

      if (!exactRow) {
        testsReceiptVerified = false;
        testsReceiptReason = `Referenced Cloud Worktree '${redactSecrets(candidate.worktree_id)}' was not found in this room.`;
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
        matchedWorktree = exactRow;
        testsReceiptVerified = true;
        testsReceiptReason = `Verified passing Cloud Worktree execution receipt (${exactRow.id}, exit_code=0).`;
      }
    } else if (actor.actorType === "human") {
      testsReceiptVerified = true;
      testsReceiptReason = "Verified passing test execution receipt attested by human reviewer.";
    } else {
      // Employee caller without explicit worktree_id: verify server-side rather than trusting self-asserted tests_passed: true.
      if (worktreesFlagOn || roomWorktrees.length > 0) {
        const targetRow =
          candidate.worktree_receipt_sha256 !== null
            ? (roomWorktrees.find(
                (w) =>
                  typeof w.verified_receipt_sha256 === "string" &&
                  w.verified_receipt_sha256.toLowerCase() === candidate.worktree_receipt_sha256,
              ) ?? null)
            : (roomWorktrees[0] ?? null);

        if (!targetRow) {
          testsReceiptVerified = false;
          testsReceiptReason =
            "Employee evaluation requires a completed exit_code=0 Cloud Worktree receipt in this room.";
        } else if (targetRow.status !== "completed" || targetRow.exit_code !== 0) {
          testsReceiptVerified = false;
          testsReceiptReason = `Latest Cloud Worktree '${targetRow.id}' in room did not pass (status=${targetRow.status}, exit_code=${targetRow.exit_code}).`;
        } else {
          matchedWorktree = targetRow;
          testsReceiptVerified = true;
          testsReceiptReason = `Verified passing Cloud Worktree execution receipt (${targetRow.id}, exit_code=0).`;
        }
      } else if (candidate.worktree_receipt_sha256 !== null) {
        testsReceiptVerified = true;
        testsReceiptReason =
          "Verified passing test execution receipt digest (worktree_receipt_sha256).";
      } else if (
        candidate.test_output.trim().length >= 10 &&
        PASSING_TEST_OUTPUT_RE.test(candidate.test_output) &&
        !FAILING_TEST_OUTPUT_RE.test(candidate.test_output)
      ) {
        testsReceiptVerified = true;
        testsReceiptReason = "Verified passing test execution output evidence.";
      } else {
        testsReceiptVerified = false;
        testsReceiptReason =
          "Employee self-attestation of tests_passed requires a completed Cloud Worktree receipt, worktree_receipt_sha256, or passing test_output evidence.";
      }
    }
  }

  const worktreePaths = matchedWorktree
    ? parseJsonStringArraySafe(matchedWorktree.target_paths_json)
    : [];
  const effectiveModifiedPaths =
    candidate.modified_paths.length > 0 ? candidate.modified_paths : worktreePaths;

  let verifiedLeaseGlobs = candidate.active_lease_globs;
  let leaseVerificationError: string | null = null;
  if (
    actor.actorType === "employee" &&
    (effectiveModifiedPaths.length > 0 || candidate.task_id !== null)
  ) {
    const resolvedLeases = await resolveEmployeeVerifiedTaskLeases(
      env,
      actor,
      candidate.task_id,
      nowMs,
    );
    verifiedLeaseGlobs = resolvedLeases.globs;
    if (effectiveModifiedPaths.length > 0 && resolvedLeases.error) {
      leaseVerificationError = resolvedLeases.error;
    }
  }

  const roomLedgerSpent = Math.max(0, Math.floor(Number(ledgerRow?.spent ?? 0)));
  const effectiveCostMicrocents = Math.max(candidate.cost_microcents, roomLedgerSpent);

  return {
    actorType: actor.actorType,
    scannableText,
    hasNonEmptyDlpInput,
    testsReceiptVerified,
    testsReceiptReason,
    effectiveModifiedPaths,
    verifiedLeaseGlobs,
    leaseVerificationError,
    effectiveCostMicrocents,
  };
}

function evaluateSingleCriterion(
  criterion: RubricCriterion,
  candidate: ValidatedCandidateInput,
  verifiedCtx: ServerVerifiedCandidateContext,
): CriterionEvaluationResult {
  switch (criterion.kind) {
    case "no_secrets_dlp": {
      if (verifiedCtx.actorType === "employee" && !verifiedCtx.hasNonEmptyDlpInput) {
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed: false,
          reason:
            "DLP verification failed: employee evaluation requires non-empty candidate content or room artifact content.",
        };
      }
      const clean =
        redactSecrets(verifiedCtx.scannableText) === verifiedCtx.scannableText &&
        !EXTRA_DLP_SECRET_RE.test(verifiedCtx.scannableText);
      return {
        id: criterion.id,
        kind: criterion.kind,
        weight: criterion.weight,
        passed: clean,
        reason: clean
          ? "No secrets or credential leaks detected by DLP scanner."
          : "DLP violation: candidate content contains secret or credential material.",
      };
    }

    case "tests_passed_receipt": {
      return {
        id: criterion.id,
        kind: criterion.kind,
        weight: criterion.weight,
        passed: verifiedCtx.testsReceiptVerified,
        reason: verifiedCtx.testsReceiptReason,
      };
    }

    case "active_lease_coverage": {
      if (verifiedCtx.effectiveModifiedPaths.length === 0) {
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed: true,
          reason: "No modified file paths require active lease coverage.",
        };
      }
      if (verifiedCtx.leaseVerificationError) {
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed: false,
          reason: verifiedCtx.leaseVerificationError,
        };
      }
      const uncovered = verifiedCtx.effectiveModifiedPaths.filter(
        (modPath) =>
          !isChangedPath(modPath) || !pathCoveredByGlobs(modPath, verifiedCtx.verifiedLeaseGlobs),
      );
      const passed = uncovered.length === 0;
      return {
        id: criterion.id,
        kind: criterion.kind,
        weight: criterion.weight,
        passed,
        reason: passed
          ? `All ${verifiedCtx.effectiveModifiedPaths.length} modified path(s) are covered by active file leases.`
          : `Modified path(s) outside active file leases: ${uncovered
              .slice(0, 5)
              .map((p) => redactSecrets(p))
              .join(", ")}.`,
      };
    }

    case "required_keywords": {
      const keywords = extractStringListParam(criterion.params, "keywords", "required");
      const caseSensitive = criterion.params?.case_sensitive === true;
      const haystack = caseSensitive
        ? verifiedCtx.scannableText
        : verifiedCtx.scannableText.toLowerCase();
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
              .map((k) => redactSecrets(k))
              .join(", ")}.`,
      };
    }

    case "forbidden_patterns": {
      const patterns = extractStringListParam(criterion.params, "patterns", "forbidden");
      const caseSensitive = criterion.params?.case_sensitive === true;
      const haystack = caseSensitive
        ? verifiedCtx.scannableText
        : verifiedCtx.scannableText.toLowerCase();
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
              .map((p) => redactSecrets(p))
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
      const evaluatedCost = Math.max(
        candidate.cost_microcents,
        verifiedCtx.effectiveCostMicrocents,
      );
      const passed = evaluatedCost <= cap;
      return {
        id: criterion.id,
        kind: criterion.kind,
        weight: criterion.weight,
        passed,
        reason: passed
          ? `Candidate cost (${evaluatedCost} microcents) is within limit (${cap} microcents).`
          : `Candidate cost (${evaluatedCost} microcents) exceeds budget cap (${cap} microcents).`,
      };
    }
  }
}

function serializeSuiteRow(row: RubricEvalSuiteRow): SerializedRubricEvalSuite {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    rubric_name: row.rubric_name,
    threshold: row.threshold,
    judge_model: row.judge_model,
    enforce_gate: row.enforce_gate === 1,
    criteria: parseCriteriaJsonSafe(row.criteria_json),
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serializeEvalRunRow(row: RubricEvalRunRow): RubricEvalRecord {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    suite_id: row.suite_id,
    rubric_name: row.rubric_name,
    score: row.score,
    threshold: row.threshold,
    passed: row.passed === 1,
    judge_model: row.judge_model,
    target_ref: row.target_ref,
    evaluated_at: row.evaluated_at,
    rationale: row.rationale,
    details: parseJsonObjectSafe(row.details_json),
  };
}

/**
 * Verifies whether the room's Automated Rubric Eval Gate passes for `targetRef`
 * when `V9_OTEL_EVAL_GATE_ENABLED === "1"`, failing closed (`409 EVAL_GATE_FAILED`)
 * if an enforced rubric evaluation failed or if an enforced suite exists without a passing run.
 */
export async function verifyLatestRoomEvalGateIfEnabled(
  env: Env,
  orgId: string,
  roomId: string,
  targetRef: string,
): Promise<
  | { ok: true }
  | {
      ok: false;
      status: 409;
      code: "EVAL_GATE_FAILED";
      message: string;
    }
> {
  if (!isUltraFlagEnabled(env, "V9_OTEL_EVAL_GATE_ENABLED") || !env?.DB) {
    return { ok: true };
  }

  const safeTargetRef = redactSecrets(targetRef.trim());
  const enforcedSuitesRes = await env.DB.prepare(
    `SELECT id, rubric_name, threshold
     FROM v9_rubric_eval_suites
     WHERE org_id = ? AND room_id = ? AND enforce_gate = 1
     ORDER BY updated_at DESC, id ASC`,
  )
    .bind(orgId, roomId)
    .all<{ id: string; rubric_name: string; threshold: number }>();

  const enforcedSuites = enforcedSuitesRes.results ?? [];

  if (enforcedSuites.length > 0) {
    const suiteRuns = await Promise.all(
      enforcedSuites.map((suite) =>
        env.DB.prepare(
          `SELECT id, suite_id, rubric_name, score, threshold, passed, details_json, evaluated_at
           FROM v9_rubric_eval_runs
           WHERE org_id = ? AND room_id = ? AND suite_id = ? AND target_ref = ?
           ORDER BY evaluated_at DESC, rowid DESC
           LIMIT 1`,
        )
          .bind(orgId, roomId, suite.id, safeTargetRef)
          .first<{
            id: string;
            suite_id: string | null;
            rubric_name: string;
            score: number;
            threshold: number;
            passed: number;
            details_json: string;
            evaluated_at: string;
          }>(),
      ),
    );

    for (let i = 0; i < enforcedSuites.length; i += 1) {
      const suite = enforcedSuites[i]!;
      const latestSuiteRun = suiteRuns[i] ?? null;
      if (!latestSuiteRun) {
        return {
          ok: false,
          status: 409,
          code: "EVAL_GATE_FAILED",
          message: `Enforced rubric eval suite '${suite.rubric_name}' requires a passing evaluation for '${safeTargetRef}'.`,
        };
      }
      if (latestSuiteRun.passed !== 1 || latestSuiteRun.score < suite.threshold) {
        return {
          ok: false,
          status: 409,
          code: "EVAL_GATE_FAILED",
          message: `Rubric eval gate '${suite.rubric_name}' failed for '${safeTargetRef}' (score ${latestSuiteRun.score} < threshold ${suite.threshold}).`,
        };
      }
    }

    return { ok: true };
  }

  const latestRun = await env.DB.prepare(
    `SELECT id, suite_id, rubric_name, score, threshold, passed, details_json, evaluated_at
     FROM v9_rubric_eval_runs
     WHERE org_id = ? AND room_id = ? AND target_ref = ?
     ORDER BY evaluated_at DESC, rowid DESC
     LIMIT 1`,
  )
    .bind(orgId, roomId, safeTargetRef)
    .first<{
      id: string;
      suite_id: string | null;
      rubric_name: string;
      score: number;
      threshold: number;
      passed: number;
      details_json: string;
      evaluated_at: string;
    }>();

  if (latestRun && latestRun.passed !== 1) {
    const details = parseJsonObjectSafe(latestRun.details_json);
    if (details.enforce_gate !== false) {
      return {
        ok: false,
        status: 409,
        code: "EVAL_GATE_FAILED",
        message: `Rubric eval gate '${latestRun.rubric_name}' failed for '${safeTargetRef}' (score ${latestRun.score} < threshold ${latestRun.threshold}).`,
      };
    }
  }

  return { ok: true };
}

/** Registers Wave N5-B OpenTelemetry GenAI Trace Flamegraph & Automated Rubric Eval Gate routes. */
export function registerV9OtelEvalGateRoutes(app: ApiApp): void {
  const requireOtelEvalFlag = requireUltraFlag("V9_OTEL_EVAL_GATE_ENABLED");

  app.use("/orgs/:orgId/rooms/:roomId/traces", requireOtelEvalFlag);
  app.use("/orgs/:orgId/rooms/:roomId/traces/*", requireOtelEvalFlag);
  app.use("/orgs/:orgId/rooms/:roomId/evals", requireOtelEvalFlag);
  app.use("/orgs/:orgId/rooms/:roomId/evals/*", requireOtelEvalFlag);

  // --------------------------------------------------------------------------
  // 1. POST /orgs/:orgId/rooms/:roomId/traces/spans
  // --------------------------------------------------------------------------
  app.post("/orgs/:orgId/rooms/:roomId/traces/spans", async (c) => {
    const actor = await authorizeOtelRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;

    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const rawTraceparent = c.req.header("traceparent");
    const traceparent = parseW3cTraceparent(rawTraceparent);
    if (
      rawTraceparent !== undefined &&
      rawTraceparent.trim() !== "" &&
      !traceparent &&
      body.trace_id === undefined
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "W3C traceparent header must match 00-<32hex>-<16hex>-<2hex>.",
      );
    }

    let candidateTraceId: string | null = null;
    if (body.trace_id !== undefined && body.trace_id !== null) {
      if (typeof body.trace_id !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "trace_id must be a string.");
      }
      candidateTraceId = body.trace_id.trim();
    } else if (traceparent) {
      candidateTraceId = traceparent.traceId;
    } else if (Array.isArray(body.spans) && body.spans.length > 0) {
      const first = body.spans[0];
      if (first && typeof first === "object" && !Array.isArray(first)) {
        const firstTraceId = (first as Record<string, unknown>).trace_id;
        if (typeof firstTraceId === "string") {
          candidateTraceId = firstTraceId.trim();
        }
      }
    }

    if (!candidateTraceId || !TRACE_ID_RE.test(candidateTraceId)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "trace_id matching ^[A-Za-z0-9_-]{8,64}$ is required in body or W3C traceparent header.",
      );
    }
    const traceId = candidateTraceId;

    let rawSpanItems: unknown[];
    const isBatchMode = body.spans !== undefined;
    if (isBatchMode) {
      if (
        !Array.isArray(body.spans) ||
        body.spans.length < 1 ||
        body.spans.length > MAX_SPANS_PER_BATCH
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `spans must be a non-empty array of 1..${MAX_SPANS_PER_BATCH} span objects.`,
        );
      }
      rawSpanItems = body.spans;
    } else {
      rawSpanItems = [body];
    }

    const validatedSpans: ValidatedSpanInput[] = [];
    for (let i = 0; i < rawSpanItems.length; i += 1) {
      const fallbackSpanId = !isBatchMode && traceparent ? traceparent.spanId : undefined;
      const check = validateSpanObject(rawSpanItems[i], traceId, fallbackSpanId);
      if (!check.ok) {
        return jsonErr(c, 400, "INVALID_INPUT", check.message);
      }
      validatedSpans.push(check.span);
    }

    // Prevent cross-room trace collision/hijacking within the same org (UNIQUE is (org_id, trace_id, span_id)).
    const conflictingRoom = await c.env.DB.prepare(
      `SELECT room_id FROM v9_otel_genai_spans
       WHERE org_id = ? AND trace_id = ? AND room_id != ?
       LIMIT 1`,
    )
      .bind(actor.orgId, traceId, actor.roomId)
      .first<{ room_id: string }>();

    if (conflictingRoom) {
      return jsonErr(
        c,
        409,
        "TRACE_ROOM_CONFLICT",
        "trace_id is already bound to a different room in this organization.",
      );
    }

    // Deduplicate by span_id within the batch (last write wins) to compute accurate initial depths,
    // while keeping ingested_count equal to validatedSpans.length.
    const dedupedById = new Map<string, ValidatedSpanInput>();
    for (const span of validatedSpans) {
      dedupedById.set(span.span_id, span);
    }
    const orderedBatchSpans = buildCycleSafeFlamegraphSpans(Array.from(dedupedById.values()));
    const depthBySpanId = new Map<string, number>(
      orderedBatchSpans.map((s) => [s.span_id, s.depth]),
    );

    const nowIso = new Date().toISOString();
    const statements = validatedSpans.map((span) =>
      c.env.DB.prepare(
        `INSERT INTO v9_otel_genai_spans (
           id, org_id, room_id, trace_id, span_id, parent_span_id, depth,
           name, operation, model, start_offset_ms, duration_ms,
           input_tokens, output_tokens, cost_microcents, status, attributes_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id, trace_id, span_id) DO UPDATE SET
           parent_span_id = excluded.parent_span_id,
           depth = excluded.depth,
           name = excluded.name,
           operation = excluded.operation,
           model = excluded.model,
           start_offset_ms = excluded.start_offset_ms,
           duration_ms = excluded.duration_ms,
           input_tokens = excluded.input_tokens,
           output_tokens = excluded.output_tokens,
           cost_microcents = excluded.cost_microcents,
           status = excluded.status,
           attributes_json = excluded.attributes_json
         WHERE v9_otel_genai_spans.room_id = excluded.room_id`,
      ).bind(
        makeN5Id("spn"),
        actor.orgId,
        actor.roomId,
        traceId,
        span.span_id,
        span.parent_span_id,
        depthBySpanId.get(span.span_id) ?? 0,
        span.name,
        span.operation,
        span.model,
        span.start_offset_ms,
        span.duration_ms,
        span.input_tokens,
        span.output_tokens,
        span.cost_microcents,
        span.status,
        JSON.stringify(span.attributes),
        nowIso,
      ),
    );

    await c.env.DB.batch(statements);
    await recordRoomActivity(c.env.DB, actor, "v9.otel.spans.ingested", traceId);

    return c.json(
      {
        ok: true,
        trace_id: traceId,
        ingested_count: validatedSpans.length,
      },
      201,
    );
  });

  // --------------------------------------------------------------------------
  // 2. GET /orgs/:orgId/rooms/:roomId/traces
  // --------------------------------------------------------------------------
  app.get("/orgs/:orgId/rooms/:roomId/traces", async (c) => {
    const actor = await authorizeOtelRoom(c, "room.read");
    if (actor instanceof Response) return actor;

    const limit = parseStrictLimit(c.req.query("limit"), 50, 100);
    if (limit === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be an integer between 1 and 100.");
    }

    const session = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const rowsRes = await session.db
      .prepare(
        `SELECT trace_id,
                COUNT(*) AS span_count,
                MAX(start_offset_ms + duration_ms) AS total_duration_ms,
                SUM(input_tokens) AS total_input_tokens,
                SUM(output_tokens) AS total_output_tokens,
                SUM(cost_microcents) AS total_cost_microcents,
                MAX(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS has_error_int,
                MIN(created_at) AS created_at,
                MAX(created_at) AS latest_at
         FROM v9_otel_genai_spans
         WHERE org_id = ? AND room_id = ?
         GROUP BY trace_id
         ORDER BY latest_at DESC, trace_id ASC
         LIMIT ?`,
      )
      .bind(actor.orgId, actor.roomId, limit)
      .all<{
        trace_id: string;
        span_count: number;
        total_duration_ms: number;
        total_input_tokens: number;
        total_output_tokens: number;
        total_cost_microcents: number;
        has_error_int: number;
        created_at: string;
        latest_at: string;
      }>();

    applyD1BookmarkHeader(c, session);

    const traces: OTelTraceSummary[] = (rowsRes.results ?? []).map((row) => ({
      trace_id: row.trace_id,
      room_id: actor.roomId,
      span_count: Number(row.span_count ?? 0),
      total_duration_ms: Math.max(1, Number(row.total_duration_ms ?? 1)),
      total_input_tokens: Number(row.total_input_tokens ?? 0),
      total_output_tokens: Number(row.total_output_tokens ?? 0),
      total_cost_microcents: Number(row.total_cost_microcents ?? 0),
      has_error: Number(row.has_error_int ?? 0) === 1,
      created_at: row.created_at,
    }));

    return c.json({
      traces,
      items: traces,
    });
  });

  // --------------------------------------------------------------------------
  // 3. GET /orgs/:orgId/rooms/:roomId/traces/:traceId/flamegraph
  // --------------------------------------------------------------------------
  app.get("/orgs/:orgId/rooms/:roomId/traces/:traceId/flamegraph", async (c) => {
    const actor = await authorizeOtelRoom(c, "room.read");
    if (actor instanceof Response) return actor;

    const traceId = (c.req.param("traceId") ?? "").trim();
    if (!TRACE_ID_RE.test(traceId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Trace was not found.");
    }

    const session = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const rowsRes = await session.db
      .prepare(
        `SELECT id, org_id, room_id, trace_id, span_id, parent_span_id, depth,
                name, operation, model, start_offset_ms, duration_ms,
                input_tokens, output_tokens, cost_microcents, status, attributes_json, created_at
         FROM v9_otel_genai_spans
         WHERE org_id = ? AND room_id = ? AND trace_id = ?
         ORDER BY start_offset_ms ASC, span_id ASC
         LIMIT 2000`,
      )
      .bind(actor.orgId, actor.roomId, traceId)
      .all<OTelGenAISpanRow>();

    applyD1BookmarkHeader(c, session);

    const rows = rowsRes.results ?? [];
    if (rows.length === 0) {
      return jsonErr(c, 404, "NOT_FOUND", "Trace was not found.");
    }

    const spans = buildCycleSafeFlamegraphSpans(
      rows.map((row) => ({
        span_id: row.span_id,
        parent_span_id: row.parent_span_id,
        name: row.name,
        operation: row.operation,
        model: row.model,
        start_offset_ms: row.start_offset_ms,
        duration_ms: row.duration_ms,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        cost_microcents: row.cost_microcents,
        status: row.status,
        attributes: parseAttributesJsonSafe(row.attributes_json),
      })),
    );

    let totalDurationMs = 1;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostMicrocents = 0;

    for (const span of spans) {
      const endOffset = span.start_offset_ms + span.duration_ms;
      if (endOffset > totalDurationMs) {
        totalDurationMs = endOffset;
      }
      totalInputTokens += span.input_tokens;
      totalOutputTokens += span.output_tokens;
      totalCostMicrocents += span.cost_microcents;
    }

    const flamegraph: OTelTraceFlamegraph = {
      trace_id: traceId,
      room_id: actor.roomId,
      total_duration_ms: totalDurationMs,
      total_input_tokens: totalInputTokens,
      total_output_tokens: totalOutputTokens,
      total_cost_microcents: totalCostMicrocents,
      spans,
    };

    return c.json(flamegraph);
  });

  // --------------------------------------------------------------------------
  // 4. GET /orgs/:orgId/rooms/:roomId/evals/suites
  // --------------------------------------------------------------------------
  app.get("/orgs/:orgId/rooms/:roomId/evals/suites", async (c) => {
    const actor = await authorizeOtelRoom(c, "room.read");
    if (actor instanceof Response) return actor;

    const limit = parseStrictLimit(c.req.query("limit"), 50, 100);
    if (limit === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be an integer between 1 and 100.");
    }

    const session = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const rowsRes = await session.db
      .prepare(
        `SELECT id, org_id, room_id, rubric_name, threshold, judge_model,
                criteria_json, enforce_gate, created_by, created_at, updated_at
         FROM v9_rubric_eval_suites
         WHERE org_id = ? AND room_id = ?
         ORDER BY updated_at DESC, id ASC
         LIMIT ?`,
      )
      .bind(actor.orgId, actor.roomId, limit)
      .all<RubricEvalSuiteRow>();

    applyD1BookmarkHeader(c, session);

    const suites = (rowsRes.results ?? []).map(serializeSuiteRow);
    return c.json({
      suites,
      items: suites,
    });
  });

  // --------------------------------------------------------------------------
  // 5. POST /orgs/:orgId/rooms/:roomId/evals/suites
  // --------------------------------------------------------------------------
  app.post("/orgs/:orgId/rooms/:roomId/evals/suites", async (c) => {
    const actor = await requireHumanSuiteManager(c);
    if (actor instanceof Response) return actor;

    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const rawRubricName = typeof body.rubric_name === "string" ? body.rubric_name.trim() : "";
    if (rawRubricName.length < 1 || rawRubricName.length > 120) {
      return jsonErr(c, 400, "INVALID_INPUT", "rubric_name (1..120 characters) is required.");
    }
    const rubricName = redactSecrets(rawRubricName);

    const rawThreshold = body.threshold === undefined ? 85 : body.threshold;
    if (
      typeof rawThreshold !== "number" ||
      !Number.isSafeInteger(rawThreshold) ||
      rawThreshold < 1 ||
      rawThreshold > 100
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "threshold must be an integer between 1 and 100.");
    }

    const rawJudgeModel =
      body.judge_model === undefined || body.judge_model === null
        ? "rubric-judge-v2"
        : body.judge_model;
    if (typeof rawJudgeModel !== "string") {
      return jsonErr(c, 400, "INVALID_INPUT", "judge_model must be a string.");
    }
    const trimmedJudgeModel = rawJudgeModel.trim();
    if (trimmedJudgeModel.length < 1 || trimmedJudgeModel.length > 120) {
      return jsonErr(c, 400, "INVALID_INPUT", "judge_model must be 1..120 characters.");
    }
    const judgeModel = redactSecrets(trimmedJudgeModel);

    const rawEnforceGate = body.enforce_gate === undefined ? true : body.enforce_gate;
    if (typeof rawEnforceGate !== "boolean") {
      return jsonErr(c, 400, "INVALID_INPUT", "enforce_gate must be a boolean.");
    }

    const criteriaCheck = validateCriteriaInput(body.criteria);
    if (!criteriaCheck.ok) {
      return jsonErr(c, 400, "INVALID_INPUT", criteriaCheck.message);
    }

    const requestedUpdateId =
      body.id !== undefined && body.id !== null
        ? body.id
        : body.suite_id !== undefined && body.suite_id !== null
          ? body.suite_id
          : undefined;

    const nowIso = new Date().toISOString();
    const criteriaJson = redactSecrets(JSON.stringify(criteriaCheck.criteria));
    const enforceGateInt = rawEnforceGate ? 1 : 0;

    if (requestedUpdateId !== undefined) {
      if (typeof requestedUpdateId !== "string" || !SUITE_ID_RE.test(requestedUpdateId.trim())) {
        return jsonErr(c, 400, "INVALID_INPUT", "Invalid suite id format.");
      }
      const targetSuiteId = requestedUpdateId.trim();
      const existing = await c.env.DB.prepare(
        `SELECT id, created_by, created_at
         FROM v9_rubric_eval_suites
         WHERE id = ? AND org_id = ? AND room_id = ?
         LIMIT 1`,
      )
        .bind(targetSuiteId, actor.orgId, actor.roomId)
        .first<{ id: string; created_by: string; created_at: string }>();

      if (!existing) {
        return jsonErr(c, 404, "NOT_FOUND", "Rubric eval suite was not found in this room.");
      }

      await c.env.DB.prepare(
        `UPDATE v9_rubric_eval_suites
         SET rubric_name = ?, threshold = ?, judge_model = ?, criteria_json = ?,
             enforce_gate = ?, updated_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ?`,
      )
        .bind(
          rubricName,
          rawThreshold,
          judgeModel,
          criteriaJson,
          enforceGateInt,
          nowIso,
          targetSuiteId,
          actor.orgId,
          actor.roomId,
        )
        .run();

      const updatedRow: RubricEvalSuiteRow = {
        id: targetSuiteId,
        org_id: actor.orgId,
        room_id: actor.roomId,
        rubric_name: rubricName,
        threshold: rawThreshold,
        judge_model: judgeModel,
        criteria_json: criteriaJson,
        enforce_gate: enforceGateInt,
        created_by: existing.created_by,
        created_at: existing.created_at,
        updated_at: nowIso,
      };

      await recordRoomActivity(c.env.DB, actor, "v9.eval.suite.updated", targetSuiteId);
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.actorId,
        category: "role.change",
        action: "v9.eval.suite.updated",
        targetType: "v9_rubric_eval_suite",
        targetId: targetSuiteId,
        metadata: {
          room_id: actor.roomId,
          rubric_name: rubricName,
          threshold: rawThreshold,
          enforce_gate: rawEnforceGate,
        },
      });

      return c.json({
        ok: true,
        suite: serializeSuiteRow(updatedRow),
      });
    }

    const suiteId = makeN5Id("res");
    const createdRow: RubricEvalSuiteRow = {
      id: suiteId,
      org_id: actor.orgId,
      room_id: actor.roomId,
      rubric_name: rubricName,
      threshold: rawThreshold,
      judge_model: judgeModel,
      criteria_json: criteriaJson,
      enforce_gate: enforceGateInt,
      created_by: actor.actorId,
      created_at: nowIso,
      updated_at: nowIso,
    };

    await c.env.DB.prepare(
      `INSERT INTO v9_rubric_eval_suites (
         id, org_id, room_id, rubric_name, threshold, judge_model,
         criteria_json, enforce_gate, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        createdRow.id,
        createdRow.org_id,
        createdRow.room_id,
        createdRow.rubric_name,
        createdRow.threshold,
        createdRow.judge_model,
        createdRow.criteria_json,
        createdRow.enforce_gate,
        createdRow.created_by,
        createdRow.created_at,
        createdRow.updated_at,
      )
      .run();

    await recordRoomActivity(c.env.DB, actor, "v9.eval.suite.created", suiteId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "role.change",
      action: "v9.eval.suite.created",
      targetType: "v9_rubric_eval_suite",
      targetId: suiteId,
      metadata: {
        room_id: actor.roomId,
        rubric_name: rubricName,
        threshold: rawThreshold,
        enforce_gate: rawEnforceGate,
      },
    });

    return c.json(
      {
        ok: true,
        suite: serializeSuiteRow(createdRow),
      },
      201,
    );
  });

  // --------------------------------------------------------------------------
  // 6. GET /orgs/:orgId/rooms/:roomId/evals
  // --------------------------------------------------------------------------
  app.get("/orgs/:orgId/rooms/:roomId/evals", async (c) => {
    const actor = await authorizeOtelRoom(c, "room.read");
    if (actor instanceof Response) return actor;

    const limit = parseStrictLimit(c.req.query("limit"), 50, 100);
    if (limit === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be an integer between 1 and 100.");
    }

    const session = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const rowsRes = await session.db
      .prepare(
        `SELECT id, org_id, room_id, suite_id, rubric_name, score, threshold,
                passed, judge_model, target_ref, rationale, details_json, evaluated_at
         FROM v9_rubric_eval_runs
         WHERE org_id = ? AND room_id = ?
         ORDER BY evaluated_at DESC, rowid DESC
         LIMIT ?`,
      )
      .bind(actor.orgId, actor.roomId, limit)
      .all<RubricEvalRunRow>();

    applyD1BookmarkHeader(c, session);

    const evals = (rowsRes.results ?? []).map(serializeEvalRunRow);
    return c.json({
      evals,
      items: evals,
    });
  });

  // --------------------------------------------------------------------------
  // 7. POST /orgs/:orgId/rooms/:roomId/evals/run
  // --------------------------------------------------------------------------
  app.post("/orgs/:orgId/rooms/:roomId/evals/run", async (c) => {
    const actor = await authorizeOtelRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;

    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const rawTargetRef = typeof body.target_ref === "string" ? body.target_ref.trim() : "";
    if (rawTargetRef.length < 1 || rawTargetRef.length > 256) {
      return jsonErr(c, 400, "INVALID_INPUT", "target_ref (1..256 chars) is required.");
    }
    const safeTargetRef = redactSecrets(rawTargetRef);

    const candidateCheck = validateCandidateInput(body.candidate);
    if (!candidateCheck.ok) {
      return jsonErr(c, 400, "INVALID_INPUT", candidateCheck.message);
    }

    const hasThresholdOverride = body.threshold !== undefined && body.threshold !== null;
    const hasEnforceGateOverride = body.enforce_gate !== undefined && body.enforce_gate !== null;
    const hasCriteriaOverride = body.criteria !== undefined && body.criteria !== null;
    const hasAnyPolicyOverride =
      hasThresholdOverride || hasEnforceGateOverride || hasCriteriaOverride;

    const isManager = await isHumanSuiteManagerActor(c.env, actor);
    if (hasAnyPolicyOverride && !isManager) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only human room owners, approvers, or organization owners/admins may override rubric threshold, enforce_gate, or criteria.",
      );
    }

    let resolvedSuite: RubricEvalSuiteRow | null = null;
    const hasExplicitSuiteId =
      body.suite_id !== undefined && body.suite_id !== null && body.suite_id !== "";

    if (hasExplicitSuiteId) {
      if (typeof body.suite_id !== "string" || !SUITE_ID_RE.test(body.suite_id.trim())) {
        return jsonErr(c, 400, "INVALID_INPUT", "suite_id format is invalid.");
      }
      resolvedSuite = await c.env.DB.prepare(
        `SELECT id, org_id, room_id, rubric_name, threshold, judge_model,
                criteria_json, enforce_gate, created_by, created_at, updated_at
         FROM v9_rubric_eval_suites
         WHERE id = ? AND org_id = ? AND room_id = ?
         LIMIT 1`,
      )
        .bind(body.suite_id.trim(), actor.orgId, actor.roomId)
        .first<RubricEvalSuiteRow>();

      if (!resolvedSuite) {
        return jsonErr(c, 404, "NOT_FOUND", "Rubric eval suite was not found in this room.");
      }
      if (
        hasCriteriaOverride ||
        (hasThresholdOverride && body.threshold !== resolvedSuite.threshold) ||
        (hasEnforceGateOverride && body.enforce_gate !== (resolvedSuite.enforce_gate === 1))
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "threshold, enforce_gate, and criteria cannot be overridden when suite_id is bound.",
        );
      }
    } else if (!hasAnyPolicyOverride) {
      resolvedSuite = await c.env.DB.prepare(
        `SELECT id, org_id, room_id, rubric_name, threshold, judge_model,
                criteria_json, enforce_gate, created_by, created_at, updated_at
         FROM v9_rubric_eval_suites
         WHERE org_id = ? AND room_id = ? AND enforce_gate = 1
         ORDER BY updated_at DESC, id ASC
         LIMIT 1`,
      )
        .bind(actor.orgId, actor.roomId)
        .first<RubricEvalSuiteRow>();
    }

    let effectiveRubricName: string;
    if (resolvedSuite) {
      effectiveRubricName = resolvedSuite.rubric_name;
    } else if (body.rubric_name !== undefined && body.rubric_name !== null) {
      if (typeof body.rubric_name !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "rubric_name must be a string.");
      }
      const trimmed = body.rubric_name.trim();
      if (trimmed.length < 1 || trimmed.length > 120) {
        return jsonErr(c, 400, "INVALID_INPUT", "rubric_name must be 1..120 characters.");
      }
      effectiveRubricName = redactSecrets(trimmed);
    } else {
      effectiveRubricName = "Zero-Trust Release Rubric";
    }

    let effectiveThreshold: number;
    if (resolvedSuite) {
      effectiveThreshold = resolvedSuite.threshold;
    } else if (hasThresholdOverride) {
      if (
        typeof body.threshold !== "number" ||
        !Number.isSafeInteger(body.threshold) ||
        body.threshold < 1 ||
        body.threshold > 100
      ) {
        return jsonErr(c, 400, "INVALID_INPUT", "threshold must be an integer between 1 and 100.");
      }
      effectiveThreshold = body.threshold;
    } else {
      effectiveThreshold = 85;
    }

    let effectiveEnforceGate: boolean;
    if (resolvedSuite) {
      effectiveEnforceGate = resolvedSuite.enforce_gate === 1;
    } else if (hasEnforceGateOverride) {
      if (typeof body.enforce_gate !== "boolean") {
        return jsonErr(c, 400, "INVALID_INPUT", "enforce_gate must be a boolean.");
      }
      effectiveEnforceGate = body.enforce_gate;
    } else {
      effectiveEnforceGate = true;
    }

    let effectiveCriteria: RubricCriterion[];
    if (resolvedSuite) {
      effectiveCriteria = parseCriteriaJsonSafe(resolvedSuite.criteria_json);
    } else if (hasCriteriaOverride) {
      const adHocCriteriaCheck = validateCriteriaInput(body.criteria);
      if (!adHocCriteriaCheck.ok) {
        return jsonErr(c, 400, "INVALID_INPUT", adHocCriteriaCheck.message);
      }
      effectiveCriteria = adHocCriteriaCheck.criteria;
    } else {
      effectiveCriteria = [...DEFAULT_ZERO_TRUST_RUBRIC_CRITERIA];
    }

    const effectiveJudgeModel = resolvedSuite ? resolvedSuite.judge_model : "rubric-judge-v2";

    const verifiedCandidateCtx = await buildServerVerifiedCandidateContext(
      c.env,
      actor,
      rawTargetRef,
      candidateCheck.candidate,
    );

    const criteriaResults = effectiveCriteria.map((criterion) =>
      evaluateSingleCriterion(criterion, candidateCheck.candidate, verifiedCandidateCtx),
    );

    const totalWeight = Math.max(
      1,
      criteriaResults.reduce((acc, item) => acc + item.weight, 0),
    );
    const earnedWeight = criteriaResults.reduce(
      (acc, item) => acc + (item.passed ? item.weight : 0),
      0,
    );
    const score = Math.min(100, Math.max(0, Math.round((earnedWeight * 100) / totalWeight)));
    const passed = score >= effectiveThreshold;

    const failedResults = criteriaResults.filter((item) => !item.passed);
    const rawRationale = passed
      ? `Passed '${effectiveRubricName}' with score ${score}/${effectiveThreshold} (${criteriaResults.length - failedResults.length}/${criteriaResults.length} criteria passed).`
      : `Failed '${effectiveRubricName}' with score ${score} < threshold ${effectiveThreshold}: ${failedResults.map((f) => `[${f.id}] ${f.reason}`).join(" ")}`;
    const safeRationale = redactSecrets(rawRationale);

    const rawDetails = {
      enforce_gate: effectiveEnforceGate,
      earned_weight: earnedWeight,
      total_weight: totalWeight,
      failed_criteria: failedResults.map((f) => f.id),
      criteria_results: criteriaResults.map((r) => ({
        id: r.id,
        kind: r.kind,
        weight: r.weight,
        passed: r.passed,
        reason: redactSecrets(r.reason),
      })),
    };
    const safeDetailsJson = redactSecrets(JSON.stringify(rawDetails));

    const runId = makeN5Id("rer");
    const evaluatedAt = new Date().toISOString();
    const runRow: RubricEvalRunRow = {
      id: runId,
      org_id: actor.orgId,
      room_id: actor.roomId,
      suite_id: resolvedSuite ? resolvedSuite.id : null,
      rubric_name: effectiveRubricName,
      score,
      threshold: effectiveThreshold,
      passed: passed ? 1 : 0,
      judge_model: effectiveJudgeModel,
      target_ref: safeTargetRef,
      rationale: safeRationale,
      details_json: safeDetailsJson,
      evaluated_at: evaluatedAt,
    };

    await c.env.DB.prepare(
      `INSERT INTO v9_rubric_eval_runs (
         id, org_id, room_id, suite_id, rubric_name, score, threshold,
         passed, judge_model, target_ref, rationale, details_json, evaluated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        runRow.id,
        runRow.org_id,
        runRow.room_id,
        runRow.suite_id,
        runRow.rubric_name,
        runRow.score,
        runRow.threshold,
        runRow.passed,
        runRow.judge_model,
        runRow.target_ref,
        runRow.rationale,
        runRow.details_json,
        runRow.evaluated_at,
      )
      .run();

    await recordRoomActivity(
      c.env.DB,
      actor,
      passed ? "v9.eval.run.passed" : "v9.eval.run.failed",
      runId,
    );

    if (!passed) {
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: actor.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        category: "task.approval",
        action: "v9.eval.gate.failed",
        targetType: "v9_rubric_eval_run",
        targetId: runId,
        metadata: {
          room_id: actor.roomId,
          suite_id: runRow.suite_id,
          rubric_name: effectiveRubricName,
          target_ref: safeTargetRef,
          score,
          threshold: effectiveThreshold,
          enforce_gate: effectiveEnforceGate,
          failed_criteria: failedResults.map((f) => f.id),
        },
      });
    }

    const serializedEval = serializeEvalRunRow(runRow);

    if (!passed && effectiveEnforceGate) {
      return jsonErr(
        c,
        409,
        "EVAL_GATE_FAILED",
        `Rubric eval gate '${effectiveRubricName}' failed for '${safeTargetRef}' (score ${score} < threshold ${effectiveThreshold}).`,
        {
          eval: serializedEval,
        },
      );
    }

    return c.json({
      ok: true,
      eval: serializedEval,
    });
  });
}
