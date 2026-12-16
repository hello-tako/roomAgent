import { createId, isId, redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { applyD1BookmarkHeader, openReadDbSession } from "./d1-session";
import { randomHex } from "./gateway-auth";
import {
  COOKIE_SESSION_MAX_AGE_MS,
  extractCookieSessionToken,
  resolveHttpPrincipal,
} from "./http-principal";
import { bumped, limitedBody } from "./platform-control";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { isOrgAbuseLocked, resolveW7HumanRole } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;
type AbacErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500;

const MAX_JSON_BODY_BYTES = 65_536;
const MAX_CONDITIONS_BYTES = 16_384;
const MAX_SIMULATION_EVENTS = 10_000;
const DEFAULT_SIMULATION_EVENTS = 1_000;
const MAX_SAMPLE_AFFECTED_EVENTS = 50;
const MAX_GLOB_SEGMENTS = 64;
const MAX_PATH_SEGMENTS = 128;

const DNS_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export type AbacScopeTier = "org" | "department" | "room" | "agent";
export type AbacDecidingTier = AbacScopeTier | "capability_sandbox";
export type AbacPolicyEffect = "FORBID" | "ESCALATE_HITL" | "PERMIT";
export type AbacEnforcementMode = "ENFORCE" | "SHADOW_ENFORCE" | "DISABLED";
export type AbacDataClassification = "public" | "internal" | "confidential" | "restricted";
export type AbacDecisionOutcome = "FORBID" | "ESCALATE_HITL" | "PERMIT" | "DEFAULT_DENY";
export type AbacDefaultEffect = "DEFAULT_DENY" | "RBAC_FALLBACK";
export type AbacActorType = "human" | "employee" | "system";

export const DATA_CLASSIFICATION_RANK: Record<AbacDataClassification, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

const SCOPE_TIER_ORDER: Record<AbacScopeTier, number> = {
  org: 0,
  department: 1,
  room: 2,
  agent: 3,
};

const SCOPE_TIERS = new Set<string>(["org", "department", "room", "agent"]);
const POLICY_EFFECTS = new Set<string>(["FORBID", "ESCALATE_HITL", "PERMIT"]);
const ENFORCEMENT_MODES = new Set<string>(["ENFORCE", "SHADOW_ENFORCE", "DISABLED"]);
const DATA_CLASSIFICATIONS = new Set<string>(["public", "internal", "confidential", "restricted"]);

export interface V9AbacPolicyRow {
  id: string;
  org_id: string;
  scope_tier: AbacScopeTier;
  department_id: string | null;
  room_id: string | null;
  employee_id: string | null;
  name: string;
  effect: AbacPolicyEffect;
  enforcement_mode: AbacEnforcementMode;
  actions_json: string;
  conditions_json: string;
  priority: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface V9AgentCapabilitySandboxRow {
  id: string;
  org_id: string;
  employee_id: string;
  department_id: string | null;
  max_data_classification: AbacDataClassification;
  allowed_mcp_tools_json: string;
  allowed_repo_path_globs_json: string;
  egress_domain_allowlist_json: string;
  can_delegate_to_agents: number;
  max_spend_microcents_per_turn: number;
  enforcement_mode: AbacEnforcementMode;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface V9AbacShadowLogRow {
  id: string;
  org_id: string;
  room_id: string | null;
  actor_type: string;
  actor_id: string;
  action: string;
  matched_policy_id: string | null;
  would_decision: "FORBID" | "ESCALATE_HITL";
  reason: string;
  created_at: string;
}

export interface AbacPolicyInput {
  id?: string;
  org_id?: string;
  scope_tier: AbacScopeTier;
  department_id?: string | null;
  room_id?: string | null;
  employee_id?: string | null;
  name?: string;
  effect: AbacPolicyEffect;
  enforcement_mode?: AbacEnforcementMode;
  actions?: readonly string[];
  actions_json?: string;
  conditions?: Record<string, unknown>;
  conditions_json?: string;
  priority?: number;
}

export interface AbacSandboxInput {
  id?: string;
  org_id?: string;
  employee_id: string;
  department_id?: string | null;
  max_data_classification?: AbacDataClassification;
  allowed_mcp_tools?: readonly string[];
  allowed_mcp_tools_json?: string;
  allowed_repo_path_globs?: readonly string[];
  allowed_repo_path_globs_json?: string;
  egress_domain_allowlist?: readonly string[];
  egress_domain_allowlist_json?: string;
  can_delegate_to_agents?: boolean | number;
  max_spend_microcents_per_turn?: number;
  enforcement_mode?: AbacEnforcementMode;
}

export interface AbacShadowHit {
  matchedPolicyId: string | null;
  tier: AbacDecidingTier;
  wouldDecision: "FORBID" | "ESCALATE_HITL";
  reason: string;
}

export interface CompiledAbacPolicy {
  id: string;
  scopeTier: AbacScopeTier;
  departmentId: string | null;
  roomId: string | null;
  employeeId: string | null;
  name: string;
  effect: AbacPolicyEffect;
  enforcementMode: AbacEnforcementMode;
  actions: string[];
  conditions: Record<string, unknown>;
  priority: number;
}

export interface CompiledCapabilitySandbox {
  id: string;
  employeeId: string;
  departmentId: string | null;
  maxDataClassification: AbacDataClassification;
  allowedMcpTools: string[];
  allowedRepoPathGlobs: string[];
  egressDomainAllowlist: string[];
  canDelegateToAgents: boolean;
  maxSpendMicrocentsPerTurn: number;
  enforcementMode: AbacEnforcementMode;
}

export interface CompiledAbacPolicySet {
  orgPolicies: CompiledAbacPolicy[];
  deptPoliciesByDeptId: Map<string, CompiledAbacPolicy[]>;
  roomPoliciesByRoomId: Map<string, CompiledAbacPolicy[]>;
  agentPoliciesByEmployeeId: Map<string, CompiledAbacPolicy[]>;
  sandboxesByEmployeeId: Map<string, CompiledCapabilitySandbox>;
  deptAncestorsByDeptId: Map<string, string[]>;
  roomDeptByRoomId: Map<string, string>;
  hasEnforcePolicies: boolean;
  hasEnforcePermitPolicies: boolean;
}

export interface EvaluateAbacInput {
  orgId?: string;
  actorType: AbacActorType;
  actorId: string;
  action: string;
  roomId?: string | null;
  departmentId?: string | null;
  departmentIds?: readonly string[];
  toolName?: string | null;
  mcpTool?: string | null;
  repoPath?: string | null;
  egressDomain?: string | null;
  dataClassification?: AbacDataClassification | null;
  delegateToAgent?: boolean;
  estimatedSpendMicrocents?: number | null;
  spendMicrocents?: number | null;
  hitlApproved?: boolean;
  strictDefaultDeny?: boolean;
  defaultEffect?: AbacDefaultEffect;
  default_effect?: AbacDefaultEffect;
  attributes?: Record<string, unknown>;
  policies?: readonly (V9AbacPolicyRow | AbacPolicyInput)[];
  sandbox?: V9AgentCapabilitySandboxRow | AbacSandboxInput | null;
  sandboxes?: readonly (V9AgentCapabilitySandboxRow | AbacSandboxInput)[];
  departments?: readonly { id: string; parent_department_id?: string | null }[];
  rooms?: readonly { id: string; department_id?: string | null }[];
  compiledSet?: CompiledAbacPolicySet;
}

export interface AbacDecisionResult {
  decision: AbacDecisionOutcome;
  raw_decision: AbacDecisionOutcome;
  allowed: boolean;
  code:
    | "ABAC_POLICY_PERMIT"
    | "ABAC_HITL_APPROVED_PERMIT"
    | "RBAC_FALLBACK_PERMIT"
    | "ABAC_POLICY_FORBIDDEN"
    | "ABAC_HITL_ESCALATION_REQUIRED"
    | "ABAC_DEFAULT_DENY";
  reason: string;
  deciding_tier: AbacDecidingTier | null;
  matched_policy_id: string | null;
  matched_sandbox_id: string | null;
  hitl_escalation_required: boolean;
  hitl_approved: boolean;
  violations: string[];
  shadow_hits: AbacShadowHit[];
}

function jsonErr(
  c: Ctx,
  status: AbacErrorStatus,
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonSafe<T>(raw: string | undefined | null, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function readBoundedJsonObject(
  c: Ctx,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const declaredLen = c.req.header("content-length");
  if (declaredLen !== undefined && declaredLen.trim() !== "") {
    const parsedLen = Number(declaredLen);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > maxBytes) {
      return {
        ok: false,
        response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB limit."),
      };
    }
  }
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, maxBytes);
  } catch {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Invalid request body.") };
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
      response: jsonErr(c, 400, "INVALID_INPUT", "Valid JSON body is required."),
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "JSON object body is required."),
    };
  }
  return { ok: true, value: parsed };
}

/**
 * Linear-time O(N) two-pointer wildcard matcher (`*` matches 0+ chars, `?` matches 1 char).
 * Completely immune to catastrophic backtracking / ReDoS.
 */
export function linearWildcardMatch(
  text: string,
  pattern: string,
  allowQuestionMark = false,
): boolean {
  if (pattern === "*") return true;
  let tIdx = 0;
  let pIdx = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (tIdx < text.length) {
    if (
      pIdx < pattern.length &&
      (pattern[pIdx] === text[tIdx] || (allowQuestionMark && pattern[pIdx] === "?"))
    ) {
      tIdx += 1;
      pIdx += 1;
    } else if (pIdx < pattern.length && pattern[pIdx] === "*") {
      starIdx = pIdx;
      matchIdx = tIdx;
      pIdx += 1;
    } else if (starIdx !== -1) {
      pIdx = starIdx + 1;
      matchIdx += 1;
      tIdx = matchIdx;
    } else {
      return false;
    }
  }

  while (pIdx < pattern.length && pattern[pIdx] === "*") {
    pIdx += 1;
  }
  return pIdx === pattern.length;
}

/**
 * Matches an action or MCP tool name against an exact, prefix (trailing `.`/`:`/`/`), or `*` wildcard pattern.
 */
export function matchesActionOrToolPattern(target: string, rawPattern: string): boolean {
  const t = target.trim();
  const p = rawPattern.trim();
  if (!t || !p) return false;
  if (p === "*") return true;
  if (p.includes("*")) {
    return linearWildcardMatch(t, p, false);
  }
  if (p.endsWith(".") || p.endsWith(":") || p.endsWith("/")) {
    return t.startsWith(p) && t.length > p.length;
  }
  return t === p;
}

function normalizeSafeRepoPath(rawPath: string): string[] | null {
  if (typeof rawPath !== "string" || rawPath.includes("\0") || rawPath.includes("\\")) {
    return null;
  }
  let trimmed = rawPath.trim();
  while (trimmed.startsWith("./")) {
    trimmed = trimmed.slice(2);
  }
  trimmed = trimmed.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!trimmed) return null;
  const segments = trimmed.split("/");
  if (segments.length > MAX_PATH_SEGMENTS) return null;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return null;
    }
  }
  return segments;
}

function normalizeGlobSegments(rawGlob: string): string[] | null {
  if (typeof rawGlob !== "string" || rawGlob.includes("\0") || rawGlob.includes("\\")) {
    return null;
  }
  let trimmed = rawGlob.trim();
  while (trimmed.startsWith("./")) {
    trimmed = trimmed.slice(2);
  }
  if (trimmed.endsWith("/") && trimmed.length > 1) {
    trimmed = `${trimmed}**`;
  }
  trimmed = trimmed.replace(/^\/+/, "");
  if (!trimmed) return null;
  const rawSegments = trimmed.split("/");
  if (rawSegments.length > MAX_GLOB_SEGMENTS) return null;
  const out: string[] = [];
  for (const seg of rawSegments) {
    if (!seg || seg === "." || seg === "..") {
      return null;
    }
    const normalizedSeg = seg === "**" ? "**" : seg.replace(/\*{2,}/g, "*");
    if (normalizedSeg === "**" && out[out.length - 1] === "**") {
      continue;
    }
    out.push(normalizedSeg);
  }
  return out;
}

/**
 * Polynomial-time segment-DP glob matcher (`**` matches 0+ directory segments; `*`/`?` match within a segment).
 * Rejects `..` path traversal, null bytes, and backslash escapes fail-closed.
 */
export function matchesSafeRepoPathGlob(repoPath: string, globPattern: string): boolean {
  const pathSegs = normalizeSafeRepoPath(repoPath);
  const patSegs = normalizeGlobSegments(globPattern);
  if (!pathSegs || !patSegs) return false;
  if (patSegs.length === 1 && patSegs[0] === "**") {
    return true;
  }

  const m = patSegs.length;
  const n = pathSegs.length;
  const dp: boolean[][] = Array.from({ length: m + 1 }, () =>
    Array.from({ length: n + 1 }, () => false),
  );
  dp[0]![0] = true;
  for (let i = 1; i <= m; i += 1) {
    if (patSegs[i - 1] === "**") {
      dp[i]![0] = dp[i - 1]![0]!;
    } else {
      break;
    }
  }

  for (let i = 1; i <= m; i += 1) {
    const pSeg = patSegs[i - 1]!;
    for (let j = 1; j <= n; j += 1) {
      if (pSeg === "**") {
        dp[i]![j] = Boolean(dp[i - 1]![j] || dp[i]![j - 1]);
      } else if (dp[i - 1]![j - 1]) {
        dp[i]![j] = linearWildcardMatch(pathSegs[j - 1]!, pSeg, true);
      }
    }
  }
  return Boolean(dp[m]![n]);
}

function extractNormalizedHostname(rawDomainOrUrl: string): string | null {
  if (typeof rawDomainOrUrl !== "string") return null;
  const trimmed = rawDomainOrUrl.trim();
  if (!trimmed) return null;
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      return parsed.hostname.toLowerCase().replace(/\.$/, "") || null;
    } catch {
      return null;
    }
  }
  if (
    trimmed.includes("/") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("@") ||
    trimmed.includes("\\") ||
    /\s/.test(trimmed)
  ) {
    return null;
  }
  const withoutPort = trimmed.replace(/:\d+$/, "");
  const host = withoutPort.toLowerCase().replace(/\.$/, "");
  return host || null;
}

/** Validates an egress allowlist domain pattern (`exact.domain` or `*.domain`), rejecting `*`, `*.tld`, and IP literals. */
export function normalizeAbacEgressDomainPattern(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized.length > 253) return null;
  if (
    normalized === "*" ||
    normalized.includes("://") ||
    normalized.includes("/") ||
    normalized.includes(":") ||
    normalized.includes("?") ||
    normalized.includes("#") ||
    normalized.includes("@") ||
    normalized.includes("\\") ||
    /\s/.test(normalized)
  ) {
    return null;
  }

  let checkHost = normalized;
  if (normalized.startsWith("*.")) {
    const base = normalized.slice(2);
    if (!base || !base.includes(".") || base.includes("*")) {
      return null;
    }
    checkHost = base;
  } else if (normalized.includes("*")) {
    return null;
  }

  if (!DNS_HOSTNAME_RE.test(checkHost) || IPV4_LITERAL_RE.test(checkHost)) {
    return null;
  }
  return normalized;
}

/** Matches a target hostname (or URL) against an exact or `*.domain` egress allowlist pattern. */
export function matchesAbacEgressDomain(targetDomainOrUrl: string, rawPattern: string): boolean {
  const host = extractNormalizedHostname(targetDomainOrUrl);
  const pattern = rawPattern.trim().toLowerCase().replace(/\.$/, "");
  if (!host || !pattern) return false;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // e.g. ".github.com"
    return host.length > suffix.length && host.endsWith(suffix);
  }
  return host === pattern;
}

function buildDeptAncestorMap(
  departments: readonly { id: string; parent_department_id?: string | null }[],
): Map<string, string[]> {
  const parentMap = new Map<string, string | null>();
  for (const d of departments) {
    parentMap.set(d.id, d.parent_department_id ?? null);
  }
  const ancestorMap = new Map<string, string[]>();
  for (const d of departments) {
    const chain: string[] = [];
    const visited = new Set<string>();
    let cur: string | null | undefined = d.id;
    while (cur && !visited.has(cur) && chain.length < 16) {
      visited.add(cur);
      chain.push(cur);
      cur = parentMap.get(cur) ?? null;
    }
    ancestorMap.set(d.id, chain);
  }
  return ancestorMap;
}

function parseStringArrayField(
  rawArray: readonly string[] | undefined,
  rawJson?: string,
): string[] {
  if (Array.isArray(rawArray)) {
    return rawArray.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  }
  const parsed = parseJsonSafe<unknown>(rawJson, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

function compileSinglePolicy(
  row: V9AbacPolicyRow | AbacPolicyInput,
  indexFallback: number,
  defaultEnforcementMode: AbacEnforcementMode = "SHADOW_ENFORCE",
): CompiledAbacPolicy {
  const actions =
    "actions" in row && Array.isArray(row.actions)
      ? row.actions.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : parseStringArrayField(undefined, row.actions_json ?? '["*"]');
  const conditions =
    "conditions" in row && isPlainObject(row.conditions)
      ? row.conditions
      : (() => {
          const parsed = parseJsonSafe<unknown>(row.conditions_json ?? "{}", {});
          return isPlainObject(parsed) ? parsed : {};
        })();
  const enforcementMode =
    row.enforcement_mode && ENFORCEMENT_MODES.has(row.enforcement_mode)
      ? row.enforcement_mode
      : defaultEnforcementMode;
  return {
    id: row.id && typeof row.id === "string" ? row.id : `draft_policy_${indexFallback}`,
    scopeTier: row.scope_tier,
    departmentId: row.department_id ?? null,
    roomId: row.room_id ?? null,
    employeeId: row.employee_id ?? null,
    name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : "Unnamed Policy",
    effect: row.effect,
    enforcementMode,
    actions: actions.length > 0 ? actions : ["*"],
    conditions,
    priority:
      typeof row.priority === "number" && Number.isFinite(row.priority) ? row.priority : 100,
  };
}

function compileSingleSandbox(
  row: V9AgentCapabilitySandboxRow | AbacSandboxInput,
  indexFallback: number,
): CompiledCapabilitySandbox {
  const maxClass =
    row.max_data_classification && DATA_CLASSIFICATIONS.has(row.max_data_classification)
      ? row.max_data_classification
      : "internal";
  const allowedMcpTools =
    "allowed_mcp_tools" in row && Array.isArray(row.allowed_mcp_tools)
      ? row.allowed_mcp_tools.filter((v): v is string => typeof v === "string")
      : (() => {
          const parsed = parseJsonSafe<unknown>(row.allowed_mcp_tools_json ?? '["*"]', ["*"]);
          return Array.isArray(parsed)
            ? parsed.filter((v): v is string => typeof v === "string")
            : ["*"];
        })();
  const allowedRepoPathGlobs =
    "allowed_repo_path_globs" in row && Array.isArray(row.allowed_repo_path_globs)
      ? row.allowed_repo_path_globs.filter((v): v is string => typeof v === "string")
      : (() => {
          const parsed = parseJsonSafe<unknown>(row.allowed_repo_path_globs_json ?? '["**"]', [
            "**",
          ]);
          return Array.isArray(parsed)
            ? parsed.filter((v): v is string => typeof v === "string")
            : ["**"];
        })();
  const egressDomainAllowlist =
    "egress_domain_allowlist" in row && Array.isArray(row.egress_domain_allowlist)
      ? row.egress_domain_allowlist.filter((v): v is string => typeof v === "string")
      : (() => {
          const parsed = parseJsonSafe<unknown>(row.egress_domain_allowlist_json ?? "[]", []);
          return Array.isArray(parsed)
            ? parsed.filter((v): v is string => typeof v === "string")
            : [];
        })();
  const rawCanDelegate = row.can_delegate_to_agents;
  const canDelegateToAgents =
    typeof rawCanDelegate === "boolean"
      ? rawCanDelegate
      : typeof rawCanDelegate === "number"
        ? rawCanDelegate === 1
        : true;
  const maxSpend =
    typeof row.max_spend_microcents_per_turn === "number" &&
    Number.isFinite(row.max_spend_microcents_per_turn) &&
    row.max_spend_microcents_per_turn >= 0
      ? Math.floor(row.max_spend_microcents_per_turn)
      : 50_000_000;
  const enforcementMode =
    row.enforcement_mode && ENFORCEMENT_MODES.has(row.enforcement_mode)
      ? row.enforcement_mode
      : "ENFORCE";

  return {
    id: row.id && typeof row.id === "string" ? row.id : `draft_sandbox_${indexFallback}`,
    employeeId: row.employee_id,
    departmentId: row.department_id ?? null,
    maxDataClassification: maxClass,
    allowedMcpTools,
    allowedRepoPathGlobs,
    egressDomainAllowlist,
    canDelegateToAgents,
    maxSpendMicrocentsPerTurn: maxSpend,
    enforcementMode,
  };
}

function compareCompiledPolicies(a: CompiledAbacPolicy, b: CompiledAbacPolicy): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  const tierDiff = SCOPE_TIER_ORDER[a.scopeTier] - SCOPE_TIER_ORDER[b.scopeTier];
  if (tierDiff !== 0) return tierDiff;
  return a.id.localeCompare(b.id);
}

/** Pre-compiles and indexes policies, sandboxes, departments, and rooms for fast deterministic replay. */
export function compileAbacPolicySet(input: {
  policies?: readonly (V9AbacPolicyRow | AbacPolicyInput)[];
  sandboxes?: readonly (V9AgentCapabilitySandboxRow | AbacSandboxInput)[];
  departments?: readonly { id: string; parent_department_id?: string | null }[];
  rooms?: readonly { id: string; department_id?: string | null }[];
  defaultPolicyEnforcementMode?: AbacEnforcementMode;
}): CompiledAbacPolicySet {
  const orgPolicies: CompiledAbacPolicy[] = [];
  const deptPoliciesByDeptId = new Map<string, CompiledAbacPolicy[]>();
  const roomPoliciesByRoomId = new Map<string, CompiledAbacPolicy[]>();
  const agentPoliciesByEmployeeId = new Map<string, CompiledAbacPolicy[]>();
  let hasEnforcePolicies = false;
  let hasEnforcePermitPolicies = false;

  const defaultMode = input.defaultPolicyEnforcementMode ?? "SHADOW_ENFORCE";
  const rawPolicies = input.policies ?? [];
  for (let i = 0; i < rawPolicies.length; i += 1) {
    const compiled = compileSinglePolicy(rawPolicies[i]!, i, defaultMode);
    if (compiled.enforcementMode === "DISABLED") {
      continue;
    }
    if (compiled.enforcementMode === "ENFORCE") {
      hasEnforcePolicies = true;
      if (compiled.effect === "PERMIT") {
        hasEnforcePermitPolicies = true;
      }
    }
    if (compiled.scopeTier === "org") {
      orgPolicies.push(compiled);
    } else if (compiled.scopeTier === "department" && compiled.departmentId) {
      const list = deptPoliciesByDeptId.get(compiled.departmentId) ?? [];
      list.push(compiled);
      deptPoliciesByDeptId.set(compiled.departmentId, list);
    } else if (compiled.scopeTier === "room" && compiled.roomId) {
      const list = roomPoliciesByRoomId.get(compiled.roomId) ?? [];
      list.push(compiled);
      roomPoliciesByRoomId.set(compiled.roomId, list);
    } else if (compiled.scopeTier === "agent" && compiled.employeeId) {
      const list = agentPoliciesByEmployeeId.get(compiled.employeeId) ?? [];
      list.push(compiled);
      agentPoliciesByEmployeeId.set(compiled.employeeId, list);
    }
  }

  orgPolicies.sort(compareCompiledPolicies);
  for (const list of deptPoliciesByDeptId.values()) list.sort(compareCompiledPolicies);
  for (const list of roomPoliciesByRoomId.values()) list.sort(compareCompiledPolicies);
  for (const list of agentPoliciesByEmployeeId.values()) list.sort(compareCompiledPolicies);

  const sandboxesByEmployeeId = new Map<string, CompiledCapabilitySandbox>();
  const rawSandboxes = input.sandboxes ?? [];
  for (let i = 0; i < rawSandboxes.length; i += 1) {
    const sb = compileSingleSandbox(rawSandboxes[i]!, i);
    sandboxesByEmployeeId.set(sb.employeeId, sb);
  }

  const deptAncestorsByDeptId = buildDeptAncestorMap(input.departments ?? []);
  const roomDeptByRoomId = new Map<string, string>();
  for (const room of input.rooms ?? []) {
    if (room.department_id) {
      roomDeptByRoomId.set(room.id, room.department_id);
    }
  }

  return {
    orgPolicies,
    deptPoliciesByDeptId,
    roomPoliciesByRoomId,
    agentPoliciesByEmployeeId,
    sandboxesByEmployeeId,
    deptAncestorsByDeptId,
    roomDeptByRoomId,
    hasEnforcePolicies,
    hasEnforcePermitPolicies,
  };
}

interface NormalizedEvalContext {
  actorType: AbacActorType;
  actorId: string;
  action: string;
  roomId: string | null;
  effectiveDeptIds: Set<string>;
  toolName: string | null;
  repoPath: string | null;
  egressDomain: string | null;
  dataClassification: AbacDataClassification | null;
  delegateToAgent: boolean;
  spendMicrocents: number | null;
  attributes: Record<string, unknown>;
}

function matchesPolicyConditions(
  conditions: Record<string, unknown>,
  ctx: NormalizedEvalContext,
): boolean {
  const keys = Object.keys(conditions);
  if (keys.length === 0) return true;

  for (const key of keys) {
    const val = conditions[key];
    if (val === undefined) continue;

    switch (key) {
      case "actor_type": {
        if (typeof val !== "string" || ctx.actorType !== val) return false;
        break;
      }
      case "actor_types": {
        if (!Array.isArray(val) || !val.includes(ctx.actorType)) return false;
        break;
      }
      case "actor_id": {
        if (typeof val !== "string" || ctx.actorId !== val) return false;
        break;
      }
      case "actor_ids": {
        if (!Array.isArray(val) || !val.includes(ctx.actorId)) return false;
        break;
      }
      case "room_id": {
        if (typeof val !== "string" || ctx.roomId !== val) return false;
        break;
      }
      case "room_ids": {
        if (!Array.isArray(val) || !ctx.roomId || !val.includes(ctx.roomId)) return false;
        break;
      }
      case "department_id": {
        if (typeof val !== "string" || !ctx.effectiveDeptIds.has(val)) return false;
        break;
      }
      case "department_ids": {
        if (
          !Array.isArray(val) ||
          !val.some((d) => typeof d === "string" && ctx.effectiveDeptIds.has(d))
        ) {
          return false;
        }
        break;
      }
      case "mcp_tool":
      case "tool_name": {
        if (
          typeof val !== "string" ||
          !ctx.toolName ||
          !matchesActionOrToolPattern(ctx.toolName, val)
        ) {
          return false;
        }
        break;
      }
      case "mcp_tools":
      case "tool_names": {
        if (
          !Array.isArray(val) ||
          !ctx.toolName ||
          !val.some(
            (pat) => typeof pat === "string" && matchesActionOrToolPattern(ctx.toolName!, pat),
          )
        ) {
          return false;
        }
        break;
      }
      case "forbidden_mcp_tools": {
        if (
          !Array.isArray(val) ||
          !ctx.toolName ||
          !val.some(
            (pat) => typeof pat === "string" && matchesActionOrToolPattern(ctx.toolName!, pat),
          )
        ) {
          return false;
        }
        break;
      }
      case "repo_path_glob": {
        if (
          typeof val !== "string" ||
          !ctx.repoPath ||
          !matchesSafeRepoPathGlob(ctx.repoPath, val)
        ) {
          return false;
        }
        break;
      }
      case "repo_path_globs":
      case "repo_paths": {
        if (
          !Array.isArray(val) ||
          !ctx.repoPath ||
          !val.some(
            (glob) => typeof glob === "string" && matchesSafeRepoPathGlob(ctx.repoPath!, glob),
          )
        ) {
          return false;
        }
        break;
      }
      case "egress_domain": {
        if (
          typeof val !== "string" ||
          !ctx.egressDomain ||
          !matchesAbacEgressDomain(ctx.egressDomain, val)
        ) {
          return false;
        }
        break;
      }
      case "egress_domains": {
        if (
          !Array.isArray(val) ||
          !ctx.egressDomain ||
          !val.some(
            (pat) => typeof pat === "string" && matchesAbacEgressDomain(ctx.egressDomain!, pat),
          )
        ) {
          return false;
        }
        break;
      }
      case "data_classification": {
        if (typeof val !== "string" || ctx.dataClassification !== val) return false;
        break;
      }
      case "data_classifications": {
        if (
          !Array.isArray(val) ||
          !ctx.dataClassification ||
          !val.includes(ctx.dataClassification)
        ) {
          return false;
        }
        break;
      }
      case "min_data_classification": {
        if (
          typeof val !== "string" ||
          !DATA_CLASSIFICATIONS.has(val) ||
          !ctx.dataClassification ||
          DATA_CLASSIFICATION_RANK[ctx.dataClassification] <
            DATA_CLASSIFICATION_RANK[val as AbacDataClassification]
        ) {
          return false;
        }
        break;
      }
      case "max_data_classification": {
        if (
          typeof val !== "string" ||
          !DATA_CLASSIFICATIONS.has(val) ||
          (ctx.dataClassification !== null &&
            DATA_CLASSIFICATION_RANK[ctx.dataClassification] >
              DATA_CLASSIFICATION_RANK[val as AbacDataClassification])
        ) {
          return false;
        }
        break;
      }
      case "min_spend_microcents": {
        if (typeof val !== "number" || (ctx.spendMicrocents ?? 0) < val) return false;
        break;
      }
      case "spend_exceeds_microcents": {
        if (typeof val !== "number" || (ctx.spendMicrocents ?? 0) <= val) return false;
        break;
      }
      case "max_spend_microcents": {
        if (typeof val !== "number" || (ctx.spendMicrocents ?? 0) > val) return false;
        break;
      }
      case "delegate_to_agent": {
        if (typeof val !== "boolean" || ctx.delegateToAgent !== val) return false;
        break;
      }
      default: {
        const attrVal = ctx.attributes[key];
        if (Array.isArray(val)) {
          if (!val.includes(attrVal)) return false;
        } else if (attrVal !== val) {
          return false;
        }
        break;
      }
    }
  }
  return true;
}

function evaluateSandboxViolations(
  sandbox: CompiledCapabilitySandbox,
  ctx: NormalizedEvalContext,
): string[] {
  const violations: string[] = [];

  if (
    ctx.dataClassification !== null &&
    DATA_CLASSIFICATION_RANK[ctx.dataClassification] >
      DATA_CLASSIFICATION_RANK[sandbox.maxDataClassification]
  ) {
    violations.push(
      `SANDBOX_DATA_CLASSIFICATION_EXCEEDED:${ctx.dataClassification}>${sandbox.maxDataClassification}`,
    );
  }

  if (ctx.toolName !== null) {
    const toolAllowed = sandbox.allowedMcpTools.some((pattern) =>
      matchesActionOrToolPattern(ctx.toolName!, pattern),
    );
    if (!toolAllowed) {
      violations.push(`SANDBOX_MCP_TOOL_FORBIDDEN:${ctx.toolName}`);
    }
  }

  if (ctx.repoPath !== null) {
    const pathAllowed = sandbox.allowedRepoPathGlobs.some((glob) =>
      matchesSafeRepoPathGlob(ctx.repoPath!, glob),
    );
    if (!pathAllowed) {
      violations.push(`SANDBOX_REPO_PATH_FORBIDDEN:${ctx.repoPath}`);
    }
  }

  if (ctx.egressDomain !== null) {
    const egressAllowed = sandbox.egressDomainAllowlist.some((pattern) =>
      matchesAbacEgressDomain(ctx.egressDomain!, pattern),
    );
    if (!egressAllowed) {
      violations.push(`SANDBOX_EGRESS_DOMAIN_FORBIDDEN:${ctx.egressDomain}`);
    }
  }

  if (ctx.delegateToAgent && !sandbox.canDelegateToAgents) {
    violations.push("SANDBOX_AGENT_DELEGATION_FORBIDDEN");
  }

  if (
    ctx.spendMicrocents !== null &&
    (ctx.spendMicrocents < 0 || ctx.spendMicrocents > sandbox.maxSpendMicrocentsPerTurn)
  ) {
    violations.push(
      `SANDBOX_SPEND_LIMIT_EXCEEDED:${ctx.spendMicrocents}>${sandbox.maxSpendMicrocentsPerTurn}`,
    );
  }

  return violations;
}

/**
 * 4-Tier ABAC Deterministic Evaluation Engine (`org -> department -> room -> agent` + `capability_sandbox`).
 * Enforces immutable precedence: `FORBID > ESCALATE_HITL > PERMIT > DEFAULT_DENY`.
 */
export function evaluateAbacDecision(input: EvaluateAbacInput): AbacDecisionResult {
  const compiled =
    input.compiledSet ??
    compileAbacPolicySet({
      policies: input.policies,
      sandboxes: input.sandboxes ?? (input.sandbox ? [input.sandbox] : []),
      departments: input.departments,
      rooms: input.rooms,
      defaultPolicyEnforcementMode: "ENFORCE",
    });

  const roomId =
    typeof input.roomId === "string" && input.roomId.trim() ? input.roomId.trim() : null;
  const sandbox =
    input.actorType === "employee"
      ? (compiled.sandboxesByEmployeeId.get(input.actorId) ?? null)
      : null;

  const seedDeptIds: string[] = [];
  if (typeof input.departmentId === "string" && input.departmentId.trim()) {
    seedDeptIds.push(input.departmentId.trim());
  }
  if (Array.isArray(input.departmentIds)) {
    for (const d of input.departmentIds) {
      if (typeof d === "string" && d.trim()) seedDeptIds.push(d.trim());
    }
  }
  if (sandbox?.departmentId) {
    seedDeptIds.push(sandbox.departmentId);
  }
  if (roomId) {
    const roomDept = compiled.roomDeptByRoomId.get(roomId);
    if (roomDept) seedDeptIds.push(roomDept);
  }

  const effectiveDeptIds = new Set<string>();
  for (const deptId of seedDeptIds) {
    const chain = compiled.deptAncestorsByDeptId.get(deptId);
    if (chain) {
      for (const anc of chain) effectiveDeptIds.add(anc);
    } else {
      effectiveDeptIds.add(deptId);
    }
  }

  const rawTool = input.toolName ?? input.mcpTool ?? null;
  const toolName = typeof rawTool === "string" && rawTool.trim() ? rawTool.trim() : null;
  const repoPath =
    typeof input.repoPath === "string" && input.repoPath.trim() ? input.repoPath.trim() : null;
  const egressDomain =
    typeof input.egressDomain === "string" && input.egressDomain.trim()
      ? input.egressDomain.trim()
      : null;
  const dataClassification =
    input.dataClassification && DATA_CLASSIFICATIONS.has(input.dataClassification)
      ? input.dataClassification
      : null;
  const rawSpend = input.estimatedSpendMicrocents ?? input.spendMicrocents;
  const spendMicrocents =
    typeof rawSpend === "number" && Number.isFinite(rawSpend) ? rawSpend : null;
  const action = input.action.trim();
  const delegateToAgent =
    input.delegateToAgent !== undefined
      ? Boolean(input.delegateToAgent)
      : action === "agent.delegate" || action === "task.delegate" || action === "a2a.delegate";

  const ctx: NormalizedEvalContext = {
    actorType: input.actorType,
    actorId: input.actorId,
    action,
    roomId,
    effectiveDeptIds,
    toolName,
    repoPath,
    egressDomain,
    dataClassification,
    delegateToAgent,
    spendMicrocents,
    attributes: isPlainObject(input.attributes) ? input.attributes : {},
  };

  const shadowHits: AbacShadowHit[] = [];
  let enforceSandboxViolations: string[] = [];

  if (sandbox && sandbox.enforcementMode !== "DISABLED") {
    const sbViolations = evaluateSandboxViolations(sandbox, ctx);
    if (sbViolations.length > 0) {
      if (sandbox.enforcementMode === "ENFORCE") {
        enforceSandboxViolations = sbViolations;
      } else if (sandbox.enforcementMode === "SHADOW_ENFORCE") {
        shadowHits.push({
          matchedPolicyId: sandbox.id,
          tier: "capability_sandbox",
          wouldDecision: "FORBID",
          reason: sbViolations.join("; "),
        });
      }
    }
  }

  // Gather candidate policies across all 4 tiers: org -> department -> room -> agent
  const candidates: CompiledAbacPolicy[] = [...compiled.orgPolicies];
  for (const deptId of effectiveDeptIds) {
    const deptList = compiled.deptPoliciesByDeptId.get(deptId);
    if (deptList) candidates.push(...deptList);
  }
  if (roomId) {
    const roomList = compiled.roomPoliciesByRoomId.get(roomId);
    if (roomList) candidates.push(...roomList);
  }
  if (input.actorType === "employee") {
    const agentList = compiled.agentPoliciesByEmployeeId.get(input.actorId);
    if (agentList) candidates.push(...agentList);
  }

  const matchingEnforceForbid: CompiledAbacPolicy[] = [];
  const matchingEnforceEscalate: CompiledAbacPolicy[] = [];
  const matchingEnforcePermit: CompiledAbacPolicy[] = [];

  for (const policy of candidates) {
    const actionMatches = policy.actions.some((pat) => matchesActionOrToolPattern(action, pat));
    if (!actionMatches) continue;
    if (!matchesPolicyConditions(policy.conditions, ctx)) continue;

    if (policy.enforcementMode === "SHADOW_ENFORCE") {
      if (policy.effect === "FORBID" || policy.effect === "ESCALATE_HITL") {
        shadowHits.push({
          matchedPolicyId: policy.id,
          tier: policy.scopeTier,
          wouldDecision: policy.effect,
          reason: `SHADOW_${policy.effect}:${policy.scopeTier}:${policy.name}`,
        });
      }
      continue;
    }

    if (policy.enforcementMode === "ENFORCE") {
      if (policy.effect === "FORBID") {
        matchingEnforceForbid.push(policy);
      } else if (policy.effect === "ESCALATE_HITL") {
        matchingEnforceEscalate.push(policy);
      } else if (policy.effect === "PERMIT") {
        matchingEnforcePermit.push(policy);
      }
    }
  }

  // 1. Active ENFORCE capability sandbox boundary violation immediately forces FORBID
  if (enforceSandboxViolations.length > 0 && sandbox) {
    return {
      decision: "FORBID",
      raw_decision: "FORBID",
      allowed: false,
      code: "ABAC_POLICY_FORBIDDEN",
      reason: enforceSandboxViolations.join("; "),
      deciding_tier: "capability_sandbox",
      matched_policy_id: null,
      matched_sandbox_id: sandbox.id,
      hitl_escalation_required: false,
      hitl_approved: false,
      violations: enforceSandboxViolations,
      shadow_hits: shadowHits,
    };
  }

  // 2. Any matching ENFORCE policy across org / department / room / agent with effect === 'FORBID'
  if (matchingEnforceForbid.length > 0) {
    matchingEnforceForbid.sort(compareCompiledPolicies);
    const winner = matchingEnforceForbid[0]!;
    const reason = `ABAC_POLICY_FORBIDDEN:${winner.scopeTier}:${winner.name}`;
    return {
      decision: "FORBID",
      raw_decision: "FORBID",
      allowed: false,
      code: "ABAC_POLICY_FORBIDDEN",
      reason,
      deciding_tier: winner.scopeTier,
      matched_policy_id: winner.id,
      matched_sandbox_id: null,
      hitl_escalation_required: false,
      hitl_approved: false,
      violations: [reason],
      shadow_hits: shadowHits,
    };
  }

  // 3. Any matching ENFORCE policy with effect === 'ESCALATE_HITL'
  if (matchingEnforceEscalate.length > 0) {
    matchingEnforceEscalate.sort(compareCompiledPolicies);
    const winner = matchingEnforceEscalate[0]!;
    if (input.hitlApproved === true) {
      return {
        decision: "PERMIT",
        raw_decision: "ESCALATE_HITL",
        allowed: true,
        code: "ABAC_HITL_APPROVED_PERMIT",
        reason: `ABAC_HITL_APPROVED:${winner.scopeTier}:${winner.name}`,
        deciding_tier: winner.scopeTier,
        matched_policy_id: winner.id,
        matched_sandbox_id: null,
        hitl_escalation_required: false,
        hitl_approved: true,
        violations: [],
        shadow_hits: shadowHits,
      };
    }
    const reason = `ABAC_HITL_ESCALATION_REQUIRED:${winner.scopeTier}:${winner.name}`;
    return {
      decision: "ESCALATE_HITL",
      raw_decision: "ESCALATE_HITL",
      allowed: false,
      code: "ABAC_HITL_ESCALATION_REQUIRED",
      reason,
      deciding_tier: winner.scopeTier,
      matched_policy_id: winner.id,
      matched_sandbox_id: null,
      hitl_escalation_required: true,
      hitl_approved: false,
      violations: [reason],
      shadow_hits: shadowHits,
    };
  }

  // 4. Matching ENFORCE PERMIT policy -> PERMIT; else DEFAULT_DENY or RBAC_FALLBACK
  if (matchingEnforcePermit.length > 0) {
    matchingEnforcePermit.sort(compareCompiledPolicies);
    const winner = matchingEnforcePermit[0]!;
    return {
      decision: "PERMIT",
      raw_decision: "PERMIT",
      allowed: true,
      code: "ABAC_POLICY_PERMIT",
      reason: `ABAC_POLICY_PERMIT:${winner.scopeTier}:${winner.name}`,
      deciding_tier: winner.scopeTier,
      matched_policy_id: winner.id,
      matched_sandbox_id: null,
      hitl_escalation_required: false,
      hitl_approved: false,
      violations: [],
      shadow_hits: shadowHits,
    };
  }

  const configuredDefault: AbacDefaultEffect =
    input.strictDefaultDeny === true
      ? "DEFAULT_DENY"
      : (input.defaultEffect ?? input.default_effect ?? "DEFAULT_DENY");

  if (configuredDefault === "RBAC_FALLBACK") {
    return {
      decision: "PERMIT",
      raw_decision: "PERMIT",
      allowed: true,
      code: "RBAC_FALLBACK_PERMIT",
      reason: "RBAC_FALLBACK_PERMIT",
      deciding_tier: null,
      matched_policy_id: null,
      matched_sandbox_id: null,
      hitl_escalation_required: false,
      hitl_approved: false,
      violations: [],
      shadow_hits: shadowHits,
    };
  }

  return {
    decision: "DEFAULT_DENY",
    raw_decision: "DEFAULT_DENY",
    allowed: false,
    code: "ABAC_DEFAULT_DENY",
    reason: "ABAC_DEFAULT_DENY:no_matching_permit_policy",
    deciding_tier: null,
    matched_policy_id: null,
    matched_sandbox_id: null,
    hitl_escalation_required: false,
    hitl_approved: false,
    violations: ["ABAC_DEFAULT_DENY"],
    shadow_hits: shadowHits,
  };
}

async function persistShadowLogs(
  db: D1Database,
  params: {
    orgId: string;
    roomId: string | null;
    actorType: string;
    actorId: string;
    action: string;
    shadowHits: readonly AbacShadowHit[];
  },
): Promise<number> {
  if (params.shadowHits.length === 0) return 0;
  const nowIso = new Date().toISOString();
  const stmts = params.shadowHits.map((hit) =>
    db
      .prepare(
        `INSERT INTO v9_abac_shadow_logs (
           id, org_id, room_id, actor_type, actor_id, action,
           matched_policy_id, would_decision, reason, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        `v9sl_${randomHex(16)}`,
        params.orgId,
        params.roomId,
        params.actorType,
        params.actorId,
        params.action,
        hit.matchedPolicyId,
        hit.wouldDecision,
        redactSecrets(hit.reason),
        nowIso,
      ),
  );
  await db.batch(stmts);
  return stmts.length;
}

async function verifyApprovedHitlReceipt(
  db: Pick<D1Database, "prepare">,
  orgId: string,
  roomId: string | null,
  approvalId: string | null | undefined,
): Promise<boolean> {
  const trimmed = typeof approvalId === "string" ? approvalId.trim() : "";
  if (!trimmed) return false;
  const nowIso = new Date().toISOString();

  const [riskyRow, roomRow, artifactRow] = await Promise.all([
    (roomId
      ? db
          .prepare(
            `SELECT id FROM risky_action_approvals
             WHERE id = ? AND org_id = ? AND room_id = ?
               AND status = 'approved' AND expires_at > ?
             LIMIT 1`,
          )
          .bind(trimmed, orgId, roomId, nowIso)
      : db
          .prepare(
            `SELECT id FROM risky_action_approvals
             WHERE id = ? AND org_id = ?
               AND status = 'approved' AND expires_at > ?
             LIMIT 1`,
          )
          .bind(trimmed, orgId, nowIso)
    )
      .first<{ id: string }>()
      .catch(() => null),
    (roomId
      ? db
          .prepare(
            `SELECT id FROM room_approvals
             WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'approved'
             LIMIT 1`,
          )
          .bind(trimmed, orgId, roomId)
      : db
          .prepare(
            `SELECT id FROM room_approvals
             WHERE id = ? AND org_id = ? AND status = 'approved'
             LIMIT 1`,
          )
          .bind(trimmed, orgId)
    )
      .first<{ id: string }>()
      .catch(() => null),
    db
      .prepare(
        `SELECT id FROM approvals
         WHERE id = ? AND org_id = ? AND decision = 'PASS'
         LIMIT 1`,
      )
      .bind(trimmed, orgId)
      .first<{ id: string }>()
      .catch(() => null),
  ]);

  return Boolean(riskyRow || roomRow || artifactRow);
}

/**
 * Runtime enforcement hook for 4-Tier ABAC + Agent Capability Sandboxes.
 * Executes ZERO D1 queries when `V9_ABAC_SIMULATOR_ENABLED !== "1"`.
 */
export async function enforceV9AbacAndCapabilitySandboxIfEnabled(
  env: Env,
  input: {
    orgId: string;
    actorType: AbacActorType;
    actorId: string;
    action: string;
    roomId?: string | null;
    departmentId?: string | null;
    toolName?: string | null;
    mcpTool?: string | null;
    repoPath?: string | null;
    egressDomain?: string | null;
    dataClassification?: AbacDataClassification | null;
    delegateToAgent?: boolean;
    estimatedSpendMicrocents?: number | null;
    spendMicrocents?: number | null;
    approvalId?: string | null;
    strictDefaultDeny?: boolean;
    defaultEffect?: AbacDefaultEffect;
    attributes?: Record<string, unknown>;
  },
): Promise<
  | {
      ok: true;
      enforced: boolean;
      decision: "PERMIT";
      code: string;
      hitlApproved: boolean;
      shadowLoggedCount: number;
    }
  | {
      ok: false;
      status: 403;
      code: "ABAC_POLICY_FORBIDDEN" | "ABAC_HITL_ESCALATION_REQUIRED" | "ABAC_DEFAULT_DENY";
      decision: "FORBID" | "ESCALATE_HITL" | "DEFAULT_DENY";
      message: string;
      reason: string;
      decidingTier: AbacDecidingTier | null;
      matchedPolicyId: string | null;
      matchedSandboxId: string | null;
      violations: string[];
      shadowLoggedCount: number;
    }
> {
  if (!isUltraFlagEnabled(env, "V9_ABAC_SIMULATOR_ENABLED")) {
    return {
      ok: true,
      enforced: false,
      decision: "PERMIT",
      code: "FEATURE_DISABLED_BYPASS",
      hitlApproved: false,
      shadowLoggedCount: 0,
    };
  }

  const roomId =
    typeof input.roomId === "string" && input.roomId.trim() ? input.roomId.trim() : null;
  const [policiesRes, sandboxRow, deptsRes, roomRow, hitlApproved] = await Promise.all([
    env.DB.prepare(
      `SELECT * FROM v9_abac_policies
       WHERE org_id = ? AND enforcement_mode IN ('ENFORCE', 'SHADOW_ENFORCE')`,
    )
      .bind(input.orgId)
      .all<V9AbacPolicyRow>(),
    input.actorType === "employee"
      ? env.DB.prepare(
          `SELECT * FROM v9_agent_capability_sandboxes
           WHERE org_id = ? AND employee_id = ?
           LIMIT 1`,
        )
          .bind(input.orgId, input.actorId)
          .first<V9AgentCapabilitySandboxRow>()
      : Promise.resolve(null),
    env.DB.prepare(`SELECT id, parent_department_id FROM departments WHERE org_id = ?`)
      .bind(input.orgId)
      .all<{ id: string; parent_department_id: string | null }>(),
    roomId
      ? env.DB.prepare(`SELECT id, department_id FROM rooms WHERE org_id = ? AND id = ? LIMIT 1`)
          .bind(input.orgId, roomId)
          .first<{ id: string; department_id: string | null }>()
      : Promise.resolve(null),
    input.approvalId
      ? verifyApprovedHitlReceipt(env.DB, input.orgId, roomId, input.approvalId)
      : Promise.resolve(false),
  ]);

  const compiledSet = compileAbacPolicySet({
    policies: policiesRes.results ?? [],
    sandboxes: sandboxRow ? [sandboxRow] : [],
    departments: deptsRes.results ?? [],
    rooms: roomRow ? [roomRow] : [],
    defaultPolicyEnforcementMode: "SHADOW_ENFORCE",
  });

  const resolvedDefaultEffect: AbacDefaultEffect =
    input.strictDefaultDeny === true
      ? "DEFAULT_DENY"
      : input.defaultEffect
        ? input.defaultEffect
        : compiledSet.hasEnforcePermitPolicies
          ? "DEFAULT_DENY"
          : "RBAC_FALLBACK";

  const evaluated = evaluateAbacDecision({
    ...input,
    roomId,
    hitlApproved,
    defaultEffect: resolvedDefaultEffect,
    compiledSet,
  });

  const shadowLoggedCount = await persistShadowLogs(env.DB, {
    orgId: input.orgId,
    roomId,
    actorType: input.actorType,
    actorId: input.actorId,
    action: input.action,
    shadowHits: evaluated.shadow_hits,
  });

  if (evaluated.allowed) {
    return {
      ok: true,
      enforced: true,
      decision: "PERMIT",
      code: evaluated.code,
      hitlApproved: evaluated.hitl_approved,
      shadowLoggedCount,
    };
  }

  const blockCode =
    evaluated.decision === "ESCALATE_HITL"
      ? "ABAC_HITL_ESCALATION_REQUIRED"
      : evaluated.decision === "DEFAULT_DENY"
        ? "ABAC_DEFAULT_DENY"
        : "ABAC_POLICY_FORBIDDEN";
  const blockMessage =
    blockCode === "ABAC_HITL_ESCALATION_REQUIRED"
      ? "Action requires an approved human-in-the-loop approval_id under ABAC policy."
      : blockCode === "ABAC_DEFAULT_DENY"
        ? "Action denied by default-deny ABAC policy posture."
        : "Action forbidden by 4-tier ABAC policy or agent capability sandbox.";

  return {
    ok: false,
    status: 403,
    code: blockCode,
    decision:
      evaluated.decision === "ESCALATE_HITL"
        ? "ESCALATE_HITL"
        : evaluated.decision === "DEFAULT_DENY"
          ? "DEFAULT_DENY"
          : "FORBID",
    message: blockMessage,
    reason: evaluated.reason,
    decidingTier: evaluated.deciding_tier,
    matchedPolicyId: evaluated.matched_policy_id,
    matchedSandboxId: evaluated.matched_sandbox_id,
    violations: evaluated.violations,
    shadowLoggedCount,
  };
}

function serializeAbacPolicy(row: V9AbacPolicyRow) {
  const parsedActions = parseJsonSafe<unknown>(row.actions_json, ["*"]);
  const actions = Array.isArray(parsedActions)
    ? parsedActions.filter((v): v is string => typeof v === "string")
    : ["*"];
  const parsedConditions = parseJsonSafe<unknown>(row.conditions_json, {});
  const conditions = isPlainObject(parsedConditions) ? parsedConditions : {};
  return {
    id: row.id,
    org_id: row.org_id,
    scope_tier: row.scope_tier,
    tier: row.scope_tier,
    department_id: row.department_id,
    room_id: row.room_id,
    employee_id: row.employee_id,
    name: row.name,
    effect: row.effect,
    enforcement_mode: row.enforcement_mode,
    actions,
    action_pattern: actions[0] ?? "*",
    resource_pattern:
      typeof conditions.resource_pattern === "string" ? conditions.resource_pattern : "org/*",
    condition_summary:
      typeof conditions.summary === "string"
        ? conditions.summary
        : Object.keys(conditions).length > 0
          ? JSON.stringify(conditions)
          : "actor.type == 'employee'",
    conditions,
    priority: row.priority,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serializeCapabilitySandbox(row: V9AgentCapabilitySandboxRow) {
  const parsedTools = parseJsonSafe<unknown>(row.allowed_mcp_tools_json, ["*"]);
  const allowedMcpTools = Array.isArray(parsedTools)
    ? parsedTools.filter((v): v is string => typeof v === "string")
    : ["*"];
  const parsedGlobs = parseJsonSafe<unknown>(row.allowed_repo_path_globs_json, ["**"]);
  const allowedRepoPathGlobs = Array.isArray(parsedGlobs)
    ? parsedGlobs.filter((v): v is string => typeof v === "string")
    : ["**"];
  const parsedDomains = parseJsonSafe<unknown>(row.egress_domain_allowlist_json, []);
  const egressDomainAllowlist = Array.isArray(parsedDomains)
    ? parsedDomains.filter((v): v is string => typeof v === "string")
    : [];
  return {
    id: row.id,
    org_id: row.org_id,
    employee_id: row.employee_id,
    department_id: row.department_id,
    max_data_classification: row.max_data_classification,
    allowed_mcp_tools: allowedMcpTools,
    allowed_repo_path_globs: allowedRepoPathGlobs,
    egress_domain_allowlist: egressDomainAllowlist,
    can_delegate_to_agents: row.can_delegate_to_agents === 1,
    max_spend_microcents_per_turn: row.max_spend_microcents_per_turn,
    enforcement_mode: row.enforcement_mode,
    updated_by: row.updated_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function isCrossTenantActiveCredential(
  env: Env,
  targetOrgId: string,
  authorization: string | undefined,
  cookieHeader: string | undefined,
): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (/^hum_[0-9a-f]{64}$/.test(bearer)) {
    const hash = await sha256Hex(bearer);
    const foreign = await env.DB.prepare(
      `SELECT org_id FROM human_sessions
       WHERE token_hash = ? AND org_id <> ? AND revoked_at IS NULL AND expires_at > ?
       LIMIT 1`,
    )
      .bind(hash, targetOrgId, nowIso)
      .first<{ org_id: string }>()
      .catch(() => null);
    if (foreign) return true;
  }
  const cookieToken = !bearer ? extractCookieSessionToken(cookieHeader) : null;
  if (cookieToken && isUltraFlagEnabled(env, "W1_SECURITY_HARDENING_ENABLED")) {
    const cookieHash = await sha256Hex(cookieToken);
    const foreignCookie = await env.DB.prepare(
      `SELECT org_id, created_at FROM human_cookie_sessions
       WHERE session_id = ? AND org_id <> ? AND revoked_at IS NULL
       LIMIT 1`,
    )
      .bind(cookieHash, targetOrgId)
      .first<{ org_id: string; created_at: string }>()
      .catch(() => null);
    if (foreignCookie) {
      const createdMs = Date.parse(foreignCookie.created_at);
      if (Number.isFinite(createdMs) && Date.now() - createdMs <= COOKIE_SESSION_MAX_AGE_MS) {
        return true;
      }
    }
  }
  return false;
}

async function requireHumanOrgOwnerOrAdmin(
  c: Ctx,
): Promise<{ ok: true; orgId: string; userId: string } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const authHeader = c.req.header("authorization");
  const cookieHeader = c.req.header("cookie");

  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    authHeader,
    c.req.header("x-employee-id"),
    "security.audit",
    {
      cookieHeader,
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
    }
    if (principal.reason === "CSRF_INVALID") {
      return {
        ok: false,
        response: jsonErr(c, 403, "CSRF_INVALID", "Valid CSRF double-submit token is required."),
      };
    }
    if (principal.reason === "SESSION_INVALID") {
      if (await isCrossTenantActiveCredential(c.env, orgId, authHeader, cookieHeader)) {
        return {
          ok: false,
          response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found."),
        };
      }
      return {
        ok: false,
        response: jsonErr(c, 401, principal.reason, "Human session is required."),
      };
    }
    if (principal.reason === "SESSION_EXPIRED") {
      return {
        ok: false,
        response: jsonErr(c, 401, principal.reason, "Human session is required."),
      };
    }
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Owner or admin human session is required."),
    };
  }

  if (await isOrgAbuseLocked(c.env.DB, orgId)) {
    return {
      ok: false,
      response: jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse."),
    };
  }

  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "ABAC policy management is restricted to human organization owners and admins.",
      ),
    };
  }

  const [orgRow, memberRow] = await Promise.all([
    c.env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId)
      .first<{ created_by_user_id: string }>(),
    c.env.DB.prepare(
      `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(orgId, principal.actorId)
      .first<{ role: string; status: string }>(),
  ]);

  if (!orgRow) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const isCreator = orgRow.created_by_user_id === principal.actorId;
  const isActiveAdminMember =
    memberRow !== null &&
    memberRow.status === "active" &&
    (memberRow.role === "owner" || memberRow.role === "admin");
  const isAllowed = isCreator
    ? memberRow === null || memberRow.status === "active"
    : isActiveAdminMember;

  if (!isAllowed) {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Active organization owner or admin role is required.",
      ),
    };
  }

  if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(c.env, orgId, principal.actorId);
    if (!w7Role.active || (w7Role.role !== "owner" && w7Role.role !== "admin")) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "W7 owner or admin role is required."),
      };
    }
  }

  return { ok: true, orgId, userId: principal.actorId };
}

function validateActionsField(
  body: Record<string, unknown>,
  defaultActions: string[] | null,
): { ok: true; actions: string[]; json: string } | { ok: false; message: string } {
  const rawActionsFromPattern =
    typeof body.action_pattern === "string" && body.action_pattern.trim()
      ? [body.action_pattern.trim()]
      : null;
  const raw =
    body.actions !== undefined
      ? body.actions
      : rawActionsFromPattern !== null
        ? rawActionsFromPattern
        : body.actions_json !== undefined
          ? parseJsonSafe<unknown>(
              typeof body.actions_json === "string" ? body.actions_json : "",
              null,
            )
          : defaultActions;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 128) {
    return { ok: false, message: "actions must be a non-empty array of 1..128 action patterns." };
  }
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return { ok: false, message: "Each action in actions must be a string." };
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 128) {
      return { ok: false, message: "Each action pattern must be 1..128 characters." };
    }
    normalized.push(trimmed);
  }
  return { ok: true, actions: normalized, json: JSON.stringify(normalized) };
}

function validateConditionsField(
  body: Record<string, unknown>,
  defaultConditions: Record<string, unknown> | null,
):
  { ok: true; conditions: Record<string, unknown>; json: string } | { ok: false; message: string } {
  const summaryFallback =
    typeof body.condition_summary === "string" || typeof body.resource_pattern === "string"
      ? {
          ...(typeof body.condition_summary === "string" && body.condition_summary.trim()
            ? { summary: body.condition_summary.trim() }
            : {}),
          ...(typeof body.resource_pattern === "string" && body.resource_pattern.trim()
            ? { resource_pattern: body.resource_pattern.trim() }
            : {}),
        }
      : null;
  const raw =
    body.conditions !== undefined
      ? body.conditions
      : body.conditions_json !== undefined
        ? parseJsonSafe<unknown>(
            typeof body.conditions_json === "string" ? body.conditions_json : "",
            null,
          )
        : (summaryFallback ?? defaultConditions);
  if (!isPlainObject(raw)) {
    return { ok: false, message: "conditions must be a JSON object." };
  }
  const json = JSON.stringify(raw);
  if (new TextEncoder().encode(json).byteLength > MAX_CONDITIONS_BYTES) {
    return { ok: false, message: "conditions exceeds 16 KiB limit." };
  }
  return { ok: true, conditions: raw, json };
}

function parseStrictBoundedInt(
  raw: string | undefined,
  defaultVal: number,
  min: number,
  max: number,
): number | null {
  if (raw === undefined || raw.trim() === "") return defaultVal;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < min || num > max) return null;
  return num;
}

interface HistoricalReplayEvent {
  eventId: string;
  source: "immutable_audit" | "room_activity";
  occurredAt: string;
  actorType: AbacActorType;
  actorId: string;
  roomId: string | null;
  action: string;
  target: string | null;
  toolName: string | null;
  repoPath: string | null;
  egressDomain: string | null;
  dataClassification: AbacDataClassification | null;
  spendMicrocents: number | null;
  delegateToAgent: boolean | undefined;
  attributes: Record<string, unknown>;
}

function normalizeAuditReplayEvent(row: {
  id: string;
  actor_type: string;
  actor_id: string;
  category: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata_json: string;
  created_at: string;
}): HistoricalReplayEvent {
  const parsedMeta = parseJsonSafe<unknown>(row.metadata_json, {});
  const meta = isPlainObject(parsedMeta) ? parsedMeta : {};

  const roomId =
    typeof meta.room_id === "string" && meta.room_id
      ? meta.room_id
      : typeof meta.roomId === "string" && meta.roomId
        ? meta.roomId
        : row.target_type === "room" && typeof row.target_id === "string"
          ? row.target_id
          : null;

  const rawTool =
    meta.mcp_tool ??
    meta.tool_name ??
    meta.toolName ??
    (row.target_type === "mcp_tool" ? row.target_id : null) ??
    (row.action.startsWith("mcp:") ? row.action.slice(4) : null);
  const toolName = typeof rawTool === "string" && rawTool.trim() ? rawTool.trim() : null;

  const rawRepoPath =
    meta.repo_path ??
    meta.repoPath ??
    meta.file_path ??
    (row.target_type === "repo_path" ? row.target_id : null);
  const repoPath =
    typeof rawRepoPath === "string" && rawRepoPath.trim() ? rawRepoPath.trim() : null;

  const rawDomain = meta.egress_domain ?? meta.egressDomain ?? meta.hostname ?? meta.domain ?? null;
  const egressDomain = typeof rawDomain === "string" && rawDomain.trim() ? rawDomain.trim() : null;

  const rawClass = meta.data_classification ?? meta.dataClassification ?? null;
  const dataClassification =
    typeof rawClass === "string" && DATA_CLASSIFICATIONS.has(rawClass)
      ? (rawClass as AbacDataClassification)
      : null;

  const rawSpend = meta.spend_microcents ?? meta.estimated_spend_microcents ?? null;
  const spendMicrocents =
    typeof rawSpend === "number" && Number.isFinite(rawSpend) ? rawSpend : null;

  const delegateToAgent =
    typeof meta.delegate_to_agent === "boolean" ? meta.delegate_to_agent : undefined;

  const actorType: AbacActorType =
    row.actor_type === "employee" ? "employee" : row.actor_type === "system" ? "system" : "human";

  return {
    eventId: row.id,
    source: "immutable_audit",
    occurredAt: row.created_at,
    actorType,
    actorId: row.actor_id,
    roomId,
    action: row.action,
    target: row.target_id ?? row.target_type ?? null,
    toolName,
    repoPath,
    egressDomain,
    dataClassification,
    spendMicrocents,
    delegateToAgent,
    attributes: { ...meta, category: row.category },
  };
}

function normalizeRoomActivityReplayEvent(
  row: {
    id: number;
    room_id: string;
    actor_id: string;
    action: string;
    subject: string;
    created_at: string;
  },
  employeeIdSet: Set<string>,
): HistoricalReplayEvent {
  const actorType: AbacActorType =
    isId(row.actor_id, "emp") || employeeIdSet.has(row.actor_id) ? "employee" : "human";
  let toolName: string | null = row.action.startsWith("mcp:") ? row.action.slice(4) : null;
  let repoPath: string | null = null;
  let egressDomain: string | null = null;
  let dataClassification: AbacDataClassification | null = null;
  let spendMicrocents: number | null = null;
  let delegateToAgent: boolean | undefined;
  let attributes: Record<string, unknown> = {};

  const trimmedSubj = typeof row.subject === "string" ? row.subject.trim() : "";
  if (trimmedSubj.startsWith("{") && trimmedSubj.endsWith("}")) {
    const parsed = parseJsonSafe<unknown>(trimmedSubj, null);
    if (isPlainObject(parsed)) {
      attributes = parsed;
      const t = parsed.mcp_tool ?? parsed.tool_name;
      if (typeof t === "string" && t.trim()) toolName = t.trim();
      const rp = parsed.repo_path ?? parsed.file_path;
      if (typeof rp === "string" && rp.trim()) repoPath = rp.trim();
      const ed = parsed.egress_domain ?? parsed.hostname;
      if (typeof ed === "string" && ed.trim()) egressDomain = ed.trim();
      const dc = parsed.data_classification;
      if (typeof dc === "string" && DATA_CLASSIFICATIONS.has(dc)) {
        dataClassification = dc as AbacDataClassification;
      }
      const sp = parsed.spend_microcents ?? parsed.estimated_spend_microcents;
      if (typeof sp === "number" && Number.isFinite(sp)) spendMicrocents = sp;
      if (typeof parsed.delegate_to_agent === "boolean") {
        delegateToAgent = parsed.delegate_to_agent;
      }
    }
  } else if (trimmedSubj.startsWith("mcp:") && !toolName) {
    toolName = trimmedSubj.slice(4).trim() || null;
  } else if (trimmedSubj.startsWith("path:")) {
    repoPath = trimmedSubj.slice(5).trim() || null;
  } else if (trimmedSubj.startsWith("egress:")) {
    egressDomain = trimmedSubj.slice(7).trim() || null;
  }

  return {
    eventId: `ract_${row.id}`,
    source: "room_activity",
    occurredAt: row.created_at,
    actorType,
    actorId: row.actor_id,
    roomId: row.room_id,
    action: row.action,
    target: trimmedSubj || null,
    toolName,
    repoPath,
    egressDomain,
    dataClassification,
    spendMicrocents,
    delegateToAgent,
    attributes,
  };
}

function validateDraftPoliciesList(
  rawList: unknown,
): { ok: true; policies: AbacPolicyInput[] } | { ok: false; message: string } {
  if (!Array.isArray(rawList) || rawList.length > 500) {
    return { ok: false, message: "draft_policies must be an array of at most 500 policies." };
  }
  const out: AbacPolicyInput[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!isPlainObject(item)) {
      return { ok: false, message: `draft_policies[${i}] must be an object.` };
    }
    const scopeTier = typeof item.scope_tier === "string" ? item.scope_tier.trim() : "";
    if (!SCOPE_TIERS.has(scopeTier)) {
      return {
        ok: false,
        message: `draft_policies[${i}].scope_tier must be org, department, room, or agent.`,
      };
    }
    const effect = typeof item.effect === "string" ? item.effect.trim() : "";
    if (!POLICY_EFFECTS.has(effect)) {
      return {
        ok: false,
        message: `draft_policies[${i}].effect must be FORBID, ESCALATE_HITL, or PERMIT.`,
      };
    }
    const rawMode =
      item.enforcement_mode === undefined ? "ENFORCE" : String(item.enforcement_mode).trim();
    if (!ENFORCEMENT_MODES.has(rawMode)) {
      return {
        ok: false,
        message: `draft_policies[${i}].enforcement_mode must be ENFORCE, SHADOW_ENFORCE, or DISABLED.`,
      };
    }
    if (
      scopeTier === "department" &&
      (typeof item.department_id !== "string" || !item.department_id.trim())
    ) {
      return {
        ok: false,
        message: `draft_policies[${i}].department_id is required for department scope_tier.`,
      };
    }
    if (scopeTier === "room" && (typeof item.room_id !== "string" || !item.room_id.trim())) {
      return {
        ok: false,
        message: `draft_policies[${i}].room_id is required for room scope_tier.`,
      };
    }
    if (
      scopeTier === "agent" &&
      (typeof item.employee_id !== "string" || !item.employee_id.trim())
    ) {
      return {
        ok: false,
        message: `draft_policies[${i}].employee_id is required for agent scope_tier.`,
      };
    }
    const actionsCheck = validateActionsField(item, ["*"]);
    if (!actionsCheck.ok) {
      return { ok: false, message: `draft_policies[${i}]: ${actionsCheck.message}` };
    }
    const conditionsCheck = validateConditionsField(item, {});
    if (!conditionsCheck.ok) {
      return { ok: false, message: `draft_policies[${i}]: ${conditionsCheck.message}` };
    }
    const priority =
      item.priority === undefined
        ? 100
        : typeof item.priority === "number" && Number.isInteger(item.priority)
          ? item.priority
          : null;
    if (priority === null || priority < -10_000 || priority > 100_000) {
      return {
        ok: false,
        message: `draft_policies[${i}].priority must be an integer between -10000 and 100000.`,
      };
    }

    out.push({
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `draft_pol_${i + 1}`,
      scope_tier: scopeTier as AbacScopeTier,
      department_id:
        scopeTier === "department" && typeof item.department_id === "string"
          ? item.department_id.trim()
          : null,
      room_id:
        scopeTier === "room" && typeof item.room_id === "string" ? item.room_id.trim() : null,
      employee_id:
        scopeTier === "agent" && typeof item.employee_id === "string"
          ? item.employee_id.trim()
          : null,
      name:
        typeof item.name === "string" && item.name.trim()
          ? item.name.trim().slice(0, 160)
          : `Draft Policy #${i + 1}`,
      effect: effect as AbacPolicyEffect,
      enforcement_mode: rawMode as AbacEnforcementMode,
      actions: actionsCheck.actions,
      conditions: conditionsCheck.conditions,
      priority,
    });
  }
  return { ok: true, policies: out };
}

function validateDraftSandboxesList(
  rawList: unknown,
): { ok: true; sandboxes: AbacSandboxInput[] } | { ok: false; message: string } {
  if (!Array.isArray(rawList) || rawList.length > 500) {
    return { ok: false, message: "draft_sandboxes must be an array of at most 500 sandboxes." };
  }
  const out: AbacSandboxInput[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!isPlainObject(item)) {
      return { ok: false, message: `draft_sandboxes[${i}] must be an object.` };
    }
    const employeeId = typeof item.employee_id === "string" ? item.employee_id.trim() : "";
    if (!employeeId) {
      return { ok: false, message: `draft_sandboxes[${i}].employee_id is required.` };
    }
    const maxClass =
      item.max_data_classification === undefined
        ? "internal"
        : String(item.max_data_classification).trim();
    if (!DATA_CLASSIFICATIONS.has(maxClass)) {
      return {
        ok: false,
        message: `draft_sandboxes[${i}].max_data_classification must be public, internal, confidential, or restricted.`,
      };
    }
    const rawMode =
      item.enforcement_mode === undefined ? "ENFORCE" : String(item.enforcement_mode).trim();
    if (!ENFORCEMENT_MODES.has(rawMode)) {
      return {
        ok: false,
        message: `draft_sandboxes[${i}].enforcement_mode must be ENFORCE, SHADOW_ENFORCE, or DISABLED.`,
      };
    }

    const rawTools = item.allowed_mcp_tools ?? ["*"];
    if (!Array.isArray(rawTools) || rawTools.some((t) => typeof t !== "string" || !t.trim())) {
      return {
        ok: false,
        message: `draft_sandboxes[${i}].allowed_mcp_tools must be an array of non-empty strings.`,
      };
    }

    const rawGlobs = item.allowed_repo_path_globs ?? ["**"];
    if (
      !Array.isArray(rawGlobs) ||
      rawGlobs.some((g) => typeof g !== "string" || normalizeGlobSegments(g) === null)
    ) {
      return {
        ok: false,
        message: `draft_sandboxes[${i}].allowed_repo_path_globs must contain valid safe repo globs.`,
      };
    }

    const rawDomains = item.egress_domain_allowlist ?? [];
    if (!Array.isArray(rawDomains)) {
      return {
        ok: false,
        message: `draft_sandboxes[${i}].egress_domain_allowlist must be an array of domain patterns.`,
      };
    }
    const normalizedDomains: string[] = [];
    for (const d of rawDomains) {
      if (typeof d !== "string") {
        return {
          ok: false,
          message: `draft_sandboxes[${i}].egress_domain_allowlist invalid entry.`,
        };
      }
      const norm = normalizeAbacEgressDomainPattern(d);
      if (!norm) {
        return {
          ok: false,
          message: `draft_sandboxes[${i}].egress_domain_allowlist contains invalid domain pattern '${d}'.`,
        };
      }
      normalizedDomains.push(norm);
    }

    const maxSpend =
      item.max_spend_microcents_per_turn === undefined
        ? 50_000_000
        : typeof item.max_spend_microcents_per_turn === "number" &&
            Number.isInteger(item.max_spend_microcents_per_turn) &&
            item.max_spend_microcents_per_turn >= 0
          ? item.max_spend_microcents_per_turn
          : null;
    if (maxSpend === null) {
      return {
        ok: false,
        message: `draft_sandboxes[${i}].max_spend_microcents_per_turn must be a non-negative integer.`,
      };
    }

    const canDelegate =
      item.can_delegate_to_agents === undefined
        ? true
        : typeof item.can_delegate_to_agents === "boolean"
          ? item.can_delegate_to_agents
          : item.can_delegate_to_agents === 1;

    out.push({
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `draft_sbx_${i + 1}`,
      employee_id: employeeId,
      department_id:
        typeof item.department_id === "string" && item.department_id.trim()
          ? item.department_id.trim()
          : null,
      max_data_classification: maxClass as AbacDataClassification,
      allowed_mcp_tools: rawTools.map((t: string) => t.trim()),
      allowed_repo_path_globs: rawGlobs.map((g: string) => g.trim()),
      egress_domain_allowlist: normalizedDomains,
      can_delegate_to_agents: canDelegate,
      max_spend_microcents_per_turn: maxSpend,
      enforcement_mode: rawMode as AbacEnforcementMode,
    });
  }
  return { ok: true, sandboxes: out };
}

/** Registers Wave N4 4-Tier ABAC Policy Engine, Capability Sandbox & 10,000-Event Dry-Run Simulator routes. */
export function registerV9AbacSimulatorRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("V9_ABAC_SIMULATOR_ENABLED");
  app.use("/orgs/:orgId/policies", flag);
  app.use("/orgs/:orgId/policies/*", flag);

  // 1. Departments: list & create/assign org departments
  app.get("/orgs/:orgId/policies/departments", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const [deptRows, roomRows, sandboxRows] = await Promise.all([
      readSession.db
        .prepare(
          `SELECT id, org_id, name, parent_department_id, created_at
           FROM departments
           WHERE org_id = ?
           ORDER BY created_at ASC, id ASC
           LIMIT 200`,
        )
        .bind(auth.orgId)
        .all<{
          id: string;
          org_id: string;
          name: string;
          parent_department_id: string | null;
          created_at: string;
        }>(),
      readSession.db
        .prepare(
          `SELECT id, department_id FROM rooms
           WHERE org_id = ? AND department_id IS NOT NULL AND status = 'active'`,
        )
        .bind(auth.orgId)
        .all<{ id: string; department_id: string }>(),
      readSession.db
        .prepare(
          `SELECT employee_id, department_id FROM v9_agent_capability_sandboxes
           WHERE org_id = ? AND department_id IS NOT NULL`,
        )
        .bind(auth.orgId)
        .all<{ employee_id: string; department_id: string }>(),
    ]);

    const roomsByDept = new Map<string, string[]>();
    for (const r of roomRows.results ?? []) {
      const list = roomsByDept.get(r.department_id) ?? [];
      list.push(r.id);
      roomsByDept.set(r.department_id, list);
    }

    const employeesByDept = new Map<string, string[]>();
    for (const s of sandboxRows.results ?? []) {
      const list = employeesByDept.get(s.department_id) ?? [];
      list.push(s.employee_id);
      employeesByDept.set(s.department_id, list);
    }

    applyD1BookmarkHeader(c, readSession);
    return c.json({
      departments: (deptRows.results ?? []).map((d) => ({
        id: d.id,
        org_id: d.org_id,
        name: d.name,
        parent_department_id: d.parent_department_id,
        room_ids: roomsByDept.get(d.id) ?? [],
        employee_ids: employeesByDept.get(d.id) ?? [],
        created_at: d.created_at,
      })),
    });
  });

  app.post("/orgs/:orgId/policies/departments", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const hasDepartmentId = body.department_id !== undefined && body.department_id !== null;
    const rawName = typeof body.name === "string" ? body.name.trim() : "";
    const hasRoomId = body.room_id !== undefined && body.room_id !== null;
    const hasEmployeeId = body.employee_id !== undefined && body.employee_id !== null;

    let targetDept: {
      id: string;
      org_id: string;
      name: string;
      parent_department_id: string | null;
      created_at: string;
    } | null;
    let createdNew = false;

    if (!hasDepartmentId) {
      if (!rawName || rawName.length > 120) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "Either a valid department name (1..120 chars) or existing department_id is required.",
        );
      }
      let parentDeptId: string | null = null;
      if (body.parent_department_id !== undefined && body.parent_department_id !== null) {
        if (
          typeof body.parent_department_id !== "string" ||
          !isId(body.parent_department_id, "dept")
        ) {
          return jsonErr(c, 400, "INVALID_INPUT", "parent_department_id is not valid.");
        }
        const parentRow = await c.env.DB.prepare(
          `SELECT id FROM departments WHERE org_id = ? AND id = ? LIMIT 1`,
        )
          .bind(auth.orgId, body.parent_department_id)
          .first<{ id: string }>();
        if (!parentRow) {
          return jsonErr(c, 404, "NOT_FOUND", "Parent department was not found.");
        }
        parentDeptId = body.parent_department_id;
      }

      const newDeptId = createId("dept");
      const nowIso = new Date().toISOString();
      await c.env.DB.prepare(
        `INSERT INTO departments (id, org_id, name, parent_department_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
        .bind(newDeptId, auth.orgId, rawName, parentDeptId, nowIso)
        .run();

      targetDept = {
        id: newDeptId,
        org_id: auth.orgId,
        name: rawName,
        parent_department_id: parentDeptId,
        created_at: nowIso,
      };
      createdNew = true;
    } else {
      if (typeof body.department_id !== "string" || !isId(body.department_id, "dept")) {
        return jsonErr(c, 400, "INVALID_INPUT", "department_id is not valid.");
      }
      if (!hasRoomId && !hasEmployeeId) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "room_id or employee_id is required when assigning an existing department_id.",
        );
      }
      targetDept = await c.env.DB.prepare(
        `SELECT id, org_id, name, parent_department_id, created_at
         FROM departments WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(auth.orgId, body.department_id)
        .first<{
          id: string;
          org_id: string;
          name: string;
          parent_department_id: string | null;
          created_at: string;
        }>();
      if (!targetDept) {
        return jsonErr(c, 404, "NOT_FOUND", "Department was not found.");
      }
    }

    let assignedRoomId: string | null = null;
    if (hasRoomId) {
      if (typeof body.room_id !== "string" || !isId(body.room_id, "room")) {
        return jsonErr(c, 400, "INVALID_INPUT", "room_id is not valid.");
      }
      const roomExists = await c.env.DB.prepare(
        `SELECT id FROM rooms WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(auth.orgId, body.room_id)
        .first<{ id: string }>();
      if (!roomExists) {
        return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
      }
      await c.env.DB.prepare(`UPDATE rooms SET department_id = ? WHERE org_id = ? AND id = ?`)
        .bind(targetDept.id, auth.orgId, body.room_id)
        .run();
      assignedRoomId = body.room_id;
    }

    let assignedEmployeeId: string | null = null;
    if (hasEmployeeId) {
      if (typeof body.employee_id !== "string" || !isId(body.employee_id, "emp")) {
        return jsonErr(c, 400, "INVALID_INPUT", "employee_id is not valid.");
      }
      const empRow = await c.env.DB.prepare(
        `SELECT id, status FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(auth.orgId, body.employee_id)
        .first<{ id: string; status: string }>();
      if (!empRow) {
        return jsonErr(c, 404, "NOT_FOUND", "Employee was not found.");
      }
      if (empRow.status !== "active") {
        return jsonErr(c, 400, "INVALID_INPUT", "Employee must be active.");
      }
      const nowIso = new Date().toISOString();
      await c.env.DB.prepare(
        `INSERT INTO v9_agent_capability_sandboxes (
           id, org_id, employee_id, department_id, enforcement_mode, updated_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'DISABLED', ?, ?, ?)
         ON CONFLICT(org_id, employee_id) DO UPDATE SET
           department_id = excluded.department_id,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
        .bind(
          `v9cs_${randomHex(16)}`,
          auth.orgId,
          body.employee_id,
          targetDept.id,
          auth.userId,
          nowIso,
          nowIso,
        )
        .run();
      assignedEmployeeId = body.employee_id;
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "role.change",
      action: createdNew ? "v9.abac.department.created" : "v9.abac.department.assigned",
      targetType: "department",
      targetId: targetDept.id,
      metadata: {
        name: targetDept.name,
        parent_department_id: targetDept.parent_department_id,
        room_id: assignedRoomId,
        employee_id: assignedEmployeeId,
      },
    });

    return c.json(
      {
        department: {
          ...targetDept,
          ...(assignedRoomId ? { room_id: assignedRoomId } : {}),
          ...(assignedEmployeeId ? { employee_id: assignedEmployeeId } : {}),
        },
        assigned: {
          department_id: targetDept.id,
          room_id: assignedRoomId,
          employee_id: assignedEmployeeId,
        },
      },
      createdNew ? 201 : 200,
    );
  });

  // 2. Agent Capability Sandboxes: list & upsert
  app.get("/orgs/:orgId/policies/sandboxes", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const rowsRes = await readSession.db
      .prepare(
        `SELECT * FROM v9_agent_capability_sandboxes
         WHERE org_id = ?
         ORDER BY updated_at DESC, employee_id ASC
         LIMIT 500`,
      )
      .bind(auth.orgId)
      .all<V9AgentCapabilitySandboxRow>();

    applyD1BookmarkHeader(c, readSession);
    return c.json({
      sandboxes: (rowsRes.results ?? []).map(serializeCapabilitySandbox),
    });
  });

  app.put("/orgs/:orgId/policies/sandboxes/:employeeId", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const employeeId = c.req.param("employeeId");
    if (!isId(employeeId, "emp")) {
      return jsonErr(c, 404, "NOT_FOUND", "Employee was not found.");
    }

    const empRow = await c.env.DB.prepare(
      `SELECT id, status FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(auth.orgId, employeeId)
      .first<{ id: string; status: string }>();
    if (!empRow) {
      return jsonErr(c, 404, "NOT_FOUND", "Employee was not found.");
    }
    if (empRow.status !== "active") {
      return jsonErr(c, 400, "INVALID_INPUT", "Capability sandboxes require an active employee.");
    }

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const existing = await c.env.DB.prepare(
      `SELECT * FROM v9_agent_capability_sandboxes WHERE org_id = ? AND employee_id = ? LIMIT 1`,
    )
      .bind(auth.orgId, employeeId)
      .first<V9AgentCapabilitySandboxRow>();

    let departmentId: string | null = existing?.department_id ?? null;
    if (body.department_id !== undefined) {
      if (body.department_id === null) {
        departmentId = null;
      } else if (typeof body.department_id === "string" && isId(body.department_id, "dept")) {
        const deptExists = await c.env.DB.prepare(
          `SELECT id FROM departments WHERE org_id = ? AND id = ? LIMIT 1`,
        )
          .bind(auth.orgId, body.department_id)
          .first<{ id: string }>();
        if (!deptExists) {
          return jsonErr(c, 404, "NOT_FOUND", "Department was not found.");
        }
        departmentId = body.department_id;
      } else {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "department_id must be a valid department ID or null.",
        );
      }
    }

    const maxClass =
      body.max_data_classification !== undefined
        ? String(body.max_data_classification).trim()
        : (existing?.max_data_classification ?? "internal");
    if (!DATA_CLASSIFICATIONS.has(maxClass)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "max_data_classification must be public, internal, confidential, or restricted.",
      );
    }

    let allowedMcpToolsJson = existing?.allowed_mcp_tools_json ?? '["*"]';
    if (body.allowed_mcp_tools !== undefined || body.allowed_mcp_tools_json !== undefined) {
      const rawTools =
        body.allowed_mcp_tools !== undefined
          ? body.allowed_mcp_tools
          : parseJsonSafe<unknown>(String(body.allowed_mcp_tools_json ?? ""), null);
      if (!Array.isArray(rawTools) || rawTools.length > 200) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "allowed_mcp_tools must be an array of at most 200 tool patterns.",
        );
      }
      const tools: string[] = [];
      for (const item of rawTools) {
        if (typeof item !== "string" || !item.trim() || item.trim().length > 128) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "Each allowed_mcp_tools entry must be a 1..128 character string.",
          );
        }
        tools.push(item.trim());
      }
      allowedMcpToolsJson = JSON.stringify(tools);
    }

    let allowedRepoGlobsJson = existing?.allowed_repo_path_globs_json ?? '["**"]';
    if (
      body.allowed_repo_path_globs !== undefined ||
      body.allowed_repo_path_globs_json !== undefined
    ) {
      const rawGlobs =
        body.allowed_repo_path_globs !== undefined
          ? body.allowed_repo_path_globs
          : parseJsonSafe<unknown>(String(body.allowed_repo_path_globs_json ?? ""), null);
      if (!Array.isArray(rawGlobs) || rawGlobs.length > 200) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "allowed_repo_path_globs must be an array of at most 200 glob patterns.",
        );
      }
      const globs: string[] = [];
      for (const item of rawGlobs) {
        if (
          typeof item !== "string" ||
          item.trim().length > 256 ||
          normalizeGlobSegments(item) === null
        ) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "allowed_repo_path_globs contains an unsafe or invalid glob pattern.",
          );
        }
        globs.push(item.trim());
      }
      allowedRepoGlobsJson = JSON.stringify(globs);
    }

    let egressDomainsJson = existing?.egress_domain_allowlist_json ?? "[]";
    if (
      body.egress_domain_allowlist !== undefined ||
      body.egress_domain_allowlist_json !== undefined
    ) {
      const rawDomains =
        body.egress_domain_allowlist !== undefined
          ? body.egress_domain_allowlist
          : parseJsonSafe<unknown>(String(body.egress_domain_allowlist_json ?? ""), null);
      if (!Array.isArray(rawDomains) || rawDomains.length > 200) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "egress_domain_allowlist must be an array of at most 200 domain patterns.",
        );
      }
      const domains: string[] = [];
      for (const item of rawDomains) {
        if (typeof item !== "string") {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "egress_domain_allowlist entries must be strings.",
          );
        }
        const normalized = normalizeAbacEgressDomainPattern(item);
        if (!normalized) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            `Invalid egress domain pattern '${item}'. Use exact domain or '*.domain'.`,
          );
        }
        if (!domains.includes(normalized)) {
          domains.push(normalized);
        }
      }
      egressDomainsJson = JSON.stringify(domains);
    }

    let canDelegate = existing ? existing.can_delegate_to_agents : 1;
    if (body.can_delegate_to_agents !== undefined) {
      if (typeof body.can_delegate_to_agents === "boolean") {
        canDelegate = body.can_delegate_to_agents ? 1 : 0;
      } else if (body.can_delegate_to_agents === 0 || body.can_delegate_to_agents === 1) {
        canDelegate = body.can_delegate_to_agents;
      } else {
        return jsonErr(c, 400, "INVALID_INPUT", "can_delegate_to_agents must be a boolean.");
      }
    }

    let maxSpend = existing?.max_spend_microcents_per_turn ?? 50_000_000;
    if (body.max_spend_microcents_per_turn !== undefined) {
      if (
        typeof body.max_spend_microcents_per_turn !== "number" ||
        !Number.isSafeInteger(body.max_spend_microcents_per_turn) ||
        body.max_spend_microcents_per_turn < 0 ||
        body.max_spend_microcents_per_turn > 1_000_000_000_000
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "max_spend_microcents_per_turn must be a non-negative integer.",
        );
      }
      maxSpend = body.max_spend_microcents_per_turn;
    }

    const enforcementMode =
      body.enforcement_mode !== undefined
        ? String(body.enforcement_mode).trim()
        : existing && existing.enforcement_mode !== "DISABLED"
          ? existing.enforcement_mode
          : "ENFORCE";
    if (!ENFORCEMENT_MODES.has(enforcementMode)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "enforcement_mode must be ENFORCE, SHADOW_ENFORCE, or DISABLED.",
      );
    }

    const id = existing?.id ?? `v9cs_${randomHex(16)}`;
    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO v9_agent_capability_sandboxes (
         id, org_id, employee_id, department_id, max_data_classification,
         allowed_mcp_tools_json, allowed_repo_path_globs_json, egress_domain_allowlist_json,
         can_delegate_to_agents, max_spend_microcents_per_turn, enforcement_mode,
         updated_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id, employee_id) DO UPDATE SET
         department_id = excluded.department_id,
         max_data_classification = excluded.max_data_classification,
         allowed_mcp_tools_json = excluded.allowed_mcp_tools_json,
         allowed_repo_path_globs_json = excluded.allowed_repo_path_globs_json,
         egress_domain_allowlist_json = excluded.egress_domain_allowlist_json,
         can_delegate_to_agents = excluded.can_delegate_to_agents,
         max_spend_microcents_per_turn = excluded.max_spend_microcents_per_turn,
         enforcement_mode = excluded.enforcement_mode,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
      .bind(
        id,
        auth.orgId,
        employeeId,
        departmentId,
        maxClass,
        allowedMcpToolsJson,
        allowedRepoGlobsJson,
        egressDomainsJson,
        canDelegate,
        maxSpend,
        enforcementMode,
        auth.userId,
        existing?.created_at ?? nowIso,
        nowIso,
      )
      .run();

    const saved = await c.env.DB.prepare(
      `SELECT * FROM v9_agent_capability_sandboxes WHERE org_id = ? AND employee_id = ? LIMIT 1`,
    )
      .bind(auth.orgId, employeeId)
      .first<V9AgentCapabilitySandboxRow>();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "role.change",
      action: "v9.abac.sandbox.upserted",
      targetType: "employee",
      targetId: employeeId,
      metadata: {
        sandbox_id: saved?.id ?? id,
        department_id: departmentId,
        max_data_classification: maxClass,
        enforcement_mode: enforcementMode,
        max_spend_microcents_per_turn: maxSpend,
      },
    });

    return c.json({
      sandbox: serializeCapabilitySandbox(saved!),
    });
  });

  // 3. Shadow Logs: recent SHADOW_ENFORCE telemetry (limit 1..200)
  app.get("/orgs/:orgId/policies/shadow-logs", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const limit = parseStrictBoundedInt(c.req.query("limit"), 50, 1, 200);
    if (limit === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be an integer between 1 and 200.");
    }

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const rowsRes = await readSession.db
      .prepare(
        `SELECT id, org_id, room_id, actor_type, actor_id, action,
                matched_policy_id, would_decision, reason, created_at
         FROM v9_abac_shadow_logs
         WHERE org_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .bind(auth.orgId, limit)
      .all<V9AbacShadowLogRow>();

    applyD1BookmarkHeader(c, readSession);
    return c.json({
      shadow_logs: rowsRes.results ?? [],
    });
  });

  // 4. Dry-Run 10,000-Event Policy Simulator
  app.post("/orgs/:orgId/policies/simulate", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const simStartMs = Date.now();
    let maxEvents = DEFAULT_SIMULATION_EVENTS;
    const rawEventBudget = body.max_events !== undefined ? body.max_events : body.sample_size;
    if (rawEventBudget !== undefined) {
      if (
        typeof rawEventBudget !== "number" ||
        !Number.isSafeInteger(rawEventBudget) ||
        rawEventBudget < 1 ||
        rawEventBudget > MAX_SIMULATION_EVENTS
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `max_events must be an integer between 1 and ${MAX_SIMULATION_EVENTS}.`,
        );
      }
      maxEvents = rawEventBudget;
    }

    if (body.strict_default_deny !== undefined && typeof body.strict_default_deny !== "boolean") {
      return jsonErr(c, 400, "INVALID_INPUT", "strict_default_deny must be a boolean.");
    }
    const strictDefaultDeny = body.strict_default_deny === true;

    let draftPolicies: AbacPolicyInput[] | null = null;
    if (body.draft_policies !== undefined) {
      const validated = validateDraftPoliciesList(body.draft_policies);
      if (!validated.ok) {
        return jsonErr(c, 400, "INVALID_INPUT", validated.message);
      }
      draftPolicies = validated.policies;
    } else if (isPlainObject(body.draft_rule)) {
      const dr = body.draft_rule;
      const rawRuleTier = dr.scope_tier !== undefined ? dr.scope_tier : dr.tier;
      const mappedTier =
        rawRuleTier === undefined || rawRuleTier === null
          ? "org"
          : typeof rawRuleTier === "string"
            ? rawRuleTier.trim() === "platform"
              ? "org"
              : rawRuleTier.trim()
            : "";
      const validated = validateDraftPoliciesList([
        {
          ...dr,
          scope_tier: mappedTier,
        },
      ]);
      if (!validated.ok) {
        return jsonErr(c, 400, "INVALID_INPUT", validated.message);
      }
      draftPolicies = validated.policies;
    }

    let draftSandboxes: AbacSandboxInput[] | null = null;
    if (body.draft_sandboxes !== undefined) {
      const validated = validateDraftSandboxesList(body.draft_sandboxes);
      if (!validated.ok) {
        return jsonErr(c, 400, "INVALID_INPUT", validated.message);
      }
      draftSandboxes = validated.sandboxes;
    }

    const simRateLimited = await bumped(c.env.DB, `abac_sim:${auth.orgId}`, 6, 1);
    if (simRateLimited) {
      c.header("Retry-After", "60");
      return jsonErr(
        c,
        429,
        "RATE_LIMITED",
        "Too many ABAC policy simulations for this organization. Retry in 60 seconds.",
      );
    }

    const perTableScanLimit = Math.min(maxEvents, Math.ceil(MAX_SIMULATION_EVENTS / 2));

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const [
      currentPoliciesRes,
      currentSandboxesRes,
      departmentsRes,
      roomsRes,
      employeesRes,
      auditRowsRes,
      roomActivityRowsRes,
    ] = await Promise.all([
      readSession.db
        .prepare(`SELECT * FROM v9_abac_policies WHERE org_id = ?`)
        .bind(auth.orgId)
        .all<V9AbacPolicyRow>(),
      readSession.db
        .prepare(`SELECT * FROM v9_agent_capability_sandboxes WHERE org_id = ?`)
        .bind(auth.orgId)
        .all<V9AgentCapabilitySandboxRow>(),
      readSession.db
        .prepare(`SELECT id, parent_department_id FROM departments WHERE org_id = ?`)
        .bind(auth.orgId)
        .all<{ id: string; parent_department_id: string | null }>(),
      readSession.db
        .prepare(`SELECT id, department_id FROM rooms WHERE org_id = ?`)
        .bind(auth.orgId)
        .all<{ id: string; department_id: string | null }>(),
      readSession.db
        .prepare(`SELECT id FROM employees WHERE org_id = ?`)
        .bind(auth.orgId)
        .all<{ id: string }>(),
      readSession.db
        .prepare(
          `SELECT id, actor_type, actor_id, category, action, target_type, target_id, metadata_json, created_at
           FROM org_immutable_audit_logs
           WHERE org_id = ?
           ORDER BY created_at DESC, seq DESC
           LIMIT ?`,
        )
        .bind(auth.orgId, perTableScanLimit)
        .all<{
          id: string;
          actor_type: string;
          actor_id: string;
          category: string;
          action: string;
          target_type: string | null;
          target_id: string | null;
          metadata_json: string;
          created_at: string;
        }>(),
      readSession.db
        .prepare(
          `SELECT id, room_id, actor_id, action, subject, created_at
           FROM room_activity
           WHERE org_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .bind(auth.orgId, perTableScanLimit)
        .all<{
          id: number;
          room_id: string;
          actor_id: string;
          action: string;
          subject: string;
          created_at: string;
        }>(),
    ]);

    const currentPolicies = currentPoliciesRes.results ?? [];
    const currentSandboxes = currentSandboxesRes.results ?? [];
    const departments = departmentsRes.results ?? [];
    const rooms = roomsRes.results ?? [];
    const employeeIdSet = new Set<string>((employeesRes.results ?? []).map((e) => e.id));

    const currentSet = compileAbacPolicySet({
      policies: currentPolicies,
      sandboxes: currentSandboxes,
      departments,
      rooms,
      defaultPolicyEnforcementMode: "SHADOW_ENFORCE",
    });

    const proposedSet = compileAbacPolicySet({
      policies:
        draftPolicies && body.draft_policies === undefined
          ? [...currentPolicies, ...draftPolicies]
          : (draftPolicies ?? currentPolicies),
      sandboxes: draftSandboxes ?? currentSandboxes,
      departments,
      rooms,
      defaultPolicyEnforcementMode: "ENFORCE",
    });

    const mergedEvents: HistoricalReplayEvent[] = [];
    for (const row of auditRowsRes.results ?? []) {
      mergedEvents.push(normalizeAuditReplayEvent(row));
    }
    for (const row of roomActivityRowsRes.results ?? []) {
      mergedEvents.push(normalizeRoomActivityReplayEvent(row, employeeIdSet));
    }
    mergedEvents.sort((a, b) => {
      if (a.occurredAt !== b.occurredAt) return b.occurredAt.localeCompare(a.occurredAt);
      return b.eventId.localeCompare(a.eventId);
    });
    const eventsToReplay = mergedEvents.slice(0, maxEvents);

    const defaultEffect: AbacDefaultEffect = strictDefaultDeny ? "DEFAULT_DENY" : "RBAC_FALLBACK";

    const summary = {
      allow_to_deny: 0,
      deny_to_allow: 0,
      allow_to_escalate_hitl: 0,
      unchanged_allow: 0,
      unchanged_deny: 0,
    };
    const byTier: Record<AbacDecidingTier, number> = {
      org: 0,
      department: 0,
      room: 0,
      agent: 0,
      capability_sandbox: 0,
    };
    const sampleAffectedEvents: Array<{
      event_id: string;
      source: "immutable_audit" | "room_activity";
      occurred_at: string;
      actor_type: AbacActorType;
      actor_id: string;
      room_id: string | null;
      action: string;
      target: string | null;
      previous_decision: AbacDecisionOutcome;
      proposed_decision: AbacDecisionOutcome;
      transition: "allow_to_deny" | "deny_to_allow" | "allow_to_escalate_hitl";
      deciding_tier: AbacDecidingTier;
      matched_policy_id: string | null;
      reason: string;
    }> = [];

    for (const ev of eventsToReplay) {
      const currentRes = evaluateAbacDecision({
        orgId: auth.orgId,
        actorType: ev.actorType,
        actorId: ev.actorId,
        action: ev.action,
        roomId: ev.roomId,
        toolName: ev.toolName,
        repoPath: ev.repoPath,
        egressDomain: ev.egressDomain,
        dataClassification: ev.dataClassification,
        spendMicrocents: ev.spendMicrocents,
        delegateToAgent: ev.delegateToAgent,
        attributes: ev.attributes,
        defaultEffect,
        compiledSet: currentSet,
      });

      const proposedRes = evaluateAbacDecision({
        orgId: auth.orgId,
        actorType: ev.actorType,
        actorId: ev.actorId,
        action: ev.action,
        roomId: ev.roomId,
        toolName: ev.toolName,
        repoPath: ev.repoPath,
        egressDomain: ev.egressDomain,
        dataClassification: ev.dataClassification,
        spendMicrocents: ev.spendMicrocents,
        delegateToAgent: ev.delegateToAgent,
        attributes: ev.attributes,
        defaultEffect,
        compiledSet: proposedSet,
      });

      const cur = currentRes.decision;
      const prop = proposedRes.decision;

      let transition: "allow_to_deny" | "deny_to_allow" | "allow_to_escalate_hitl" | null = null;
      if (cur === "PERMIT") {
        if (prop === "PERMIT") {
          summary.unchanged_allow += 1;
        } else if (prop === "ESCALATE_HITL") {
          summary.allow_to_escalate_hitl += 1;
          transition = "allow_to_escalate_hitl";
        } else {
          summary.allow_to_deny += 1;
          transition = "allow_to_deny";
        }
      } else if (cur === "ESCALATE_HITL") {
        if (prop === "PERMIT") {
          summary.deny_to_allow += 1;
          transition = "deny_to_allow";
        } else if (prop === "ESCALATE_HITL") {
          summary.unchanged_deny += 1;
        } else {
          summary.allow_to_deny += 1;
          transition = "allow_to_deny";
        }
      } else {
        // cur is FORBID or DEFAULT_DENY
        if (prop === "PERMIT") {
          summary.deny_to_allow += 1;
          transition = "deny_to_allow";
        } else if (prop === "ESCALATE_HITL") {
          summary.allow_to_escalate_hitl += 1;
          transition = "allow_to_escalate_hitl";
        } else {
          summary.unchanged_deny += 1;
        }
      }

      if (transition !== null) {
        const tier: AbacDecidingTier =
          proposedRes.deciding_tier ?? currentRes.deciding_tier ?? "org";
        byTier[tier] += 1;

        if (sampleAffectedEvents.length < MAX_SAMPLE_AFFECTED_EVENTS) {
          sampleAffectedEvents.push({
            event_id: ev.eventId,
            source: ev.source,
            occurred_at: ev.occurredAt,
            actor_type: ev.actorType,
            actor_id: ev.actorId,
            room_id: ev.roomId,
            action: redactSecrets(ev.action),
            target: ev.target ? redactSecrets(ev.target).slice(0, 256) : null,
            previous_decision: cur,
            proposed_decision: prop,
            transition,
            deciding_tier: tier,
            matched_policy_id:
              proposedRes.matched_policy_id ??
              proposedRes.matched_sandbox_id ??
              currentRes.matched_policy_id ??
              currentRes.matched_sandbox_id,
            reason: redactSecrets(proposedRes.reason),
          });
        }
      }
    }

    const actionDeltaCounts = new Map<string, { action: string; delta: string; count: number }>();
    for (const ev of sampleAffectedEvents) {
      const key = `${ev.action}::${ev.transition}`;
      const existing = actionDeltaCounts.get(key);
      if (existing) existing.count += 1;
      else actionDeltaCounts.set(key, { action: ev.action, delta: ev.transition, count: 1 });
    }
    const topAffectedActions = [...actionDeltaCounts.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    applyD1BookmarkHeader(c, readSession);
    return c.json({
      total_events_evaluated: eventsToReplay.length,
      sample_size: maxEvents,
      evaluated_events: eventsToReplay.length,
      allow_to_deny: summary.allow_to_deny,
      deny_to_allow: summary.deny_to_allow,
      escalate_hitl_count: summary.allow_to_escalate_hitl,
      unchanged_count: summary.unchanged_allow + summary.unchanged_deny,
      duration_ms: Math.max(1, Date.now() - simStartMs),
      top_affected_actions: topAffectedActions,
      summary,
      by_tier: byTier,
      sample_affected_events: sampleAffectedEvents,
    });
  });

  // 5. Runtime Evaluation Endpoint
  app.post("/orgs/:orgId/policies/evaluate", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const actorTypeRaw = typeof body.actor_type === "string" ? body.actor_type.trim() : "";
    if (actorTypeRaw !== "human" && actorTypeRaw !== "employee" && actorTypeRaw !== "system") {
      return jsonErr(c, 400, "INVALID_INPUT", "actor_type must be human, employee, or system.");
    }
    const actorId = typeof body.actor_id === "string" ? body.actor_id.trim() : "";
    const action = typeof body.action === "string" ? body.action.trim() : "";
    if (!actorId || actorId.length > 128 || !action || action.length > 128) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Valid actor_id (1..128 chars) and action (1..128 chars) are required.",
      );
    }

    const roomId =
      body.room_id === undefined || body.room_id === null
        ? null
        : typeof body.room_id === "string" && body.room_id.trim()
          ? body.room_id.trim()
          : undefined;
    if (roomId === undefined) {
      return jsonErr(c, 400, "INVALID_INPUT", "room_id must be a string or null.");
    }

    const departmentId =
      body.department_id === undefined || body.department_id === null
        ? null
        : typeof body.department_id === "string" && body.department_id.trim()
          ? body.department_id.trim()
          : undefined;
    if (departmentId === undefined) {
      return jsonErr(c, 400, "INVALID_INPUT", "department_id must be a string or null.");
    }

    const rawTool = body.mcp_tool !== undefined ? body.mcp_tool : body.tool_name;
    const mcpTool =
      rawTool === undefined || rawTool === null
        ? null
        : typeof rawTool === "string"
          ? rawTool.trim() || null
          : undefined;
    if (mcpTool === undefined) {
      return jsonErr(c, 400, "INVALID_INPUT", "mcp_tool must be a string or null.");
    }

    const repoPath =
      body.repo_path === undefined || body.repo_path === null
        ? null
        : typeof body.repo_path === "string"
          ? body.repo_path.trim() || null
          : undefined;
    if (repoPath === undefined) {
      return jsonErr(c, 400, "INVALID_INPUT", "repo_path must be a string or null.");
    }

    const egressDomain =
      body.egress_domain === undefined || body.egress_domain === null
        ? null
        : typeof body.egress_domain === "string"
          ? body.egress_domain.trim() || null
          : undefined;
    if (egressDomain === undefined) {
      return jsonErr(c, 400, "INVALID_INPUT", "egress_domain must be a string or null.");
    }

    let dataClassification: AbacDataClassification | null = null;
    if (body.data_classification !== undefined && body.data_classification !== null) {
      if (
        typeof body.data_classification !== "string" ||
        !DATA_CLASSIFICATIONS.has(body.data_classification)
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "data_classification must be public, internal, confidential, or restricted.",
        );
      }
      dataClassification = body.data_classification as AbacDataClassification;
    }

    const rawSpend =
      body.spend_microcents !== undefined ? body.spend_microcents : body.estimated_spend_microcents;
    let spendMicrocents: number | null = null;
    if (rawSpend !== undefined && rawSpend !== null) {
      if (typeof rawSpend !== "number" || !Number.isFinite(rawSpend) || rawSpend < 0) {
        return jsonErr(c, 400, "INVALID_INPUT", "spend_microcents must be a non-negative number.");
      }
      spendMicrocents = rawSpend;
    }

    let delegateToAgent: boolean | undefined;
    if (body.delegate_to_agent !== undefined) {
      if (typeof body.delegate_to_agent !== "boolean") {
        return jsonErr(c, 400, "INVALID_INPUT", "delegate_to_agent must be a boolean.");
      }
      delegateToAgent = body.delegate_to_agent;
    }

    const approvalId =
      body.approval_id === undefined || body.approval_id === null
        ? null
        : typeof body.approval_id === "string"
          ? body.approval_id.trim() || null
          : undefined;
    if (approvalId === undefined) {
      return jsonErr(c, 400, "INVALID_INPUT", "approval_id must be a string or null.");
    }

    let defaultEffect: AbacDefaultEffect = "DEFAULT_DENY";
    if (body.default_effect !== undefined) {
      if (body.default_effect !== "DEFAULT_DENY" && body.default_effect !== "RBAC_FALLBACK") {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "default_effect must be DEFAULT_DENY or RBAC_FALLBACK.",
        );
      }
      defaultEffect = body.default_effect;
    }
    if (body.strict_default_deny === true) {
      defaultEffect = "DEFAULT_DENY";
    } else if (body.strict_default_deny === false && body.default_effect === undefined) {
      defaultEffect = "RBAC_FALLBACK";
    }

    const [policiesRes, sandboxRow, deptsRes, roomRow, hitlApproved] = await Promise.all([
      c.env.DB.prepare(
        `SELECT * FROM v9_abac_policies
         WHERE org_id = ? AND enforcement_mode IN ('ENFORCE', 'SHADOW_ENFORCE')`,
      )
        .bind(auth.orgId)
        .all<V9AbacPolicyRow>(),
      actorTypeRaw === "employee"
        ? c.env.DB.prepare(
            `SELECT * FROM v9_agent_capability_sandboxes
             WHERE org_id = ? AND employee_id = ?
             LIMIT 1`,
          )
            .bind(auth.orgId, actorId)
            .first<V9AgentCapabilitySandboxRow>()
        : Promise.resolve(null),
      c.env.DB.prepare(`SELECT id, parent_department_id FROM departments WHERE org_id = ?`)
        .bind(auth.orgId)
        .all<{ id: string; parent_department_id: string | null }>(),
      roomId
        ? c.env.DB.prepare(
            `SELECT id, department_id FROM rooms WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(auth.orgId, roomId)
            .first<{ id: string; department_id: string | null }>()
        : Promise.resolve(null),
      approvalId
        ? verifyApprovedHitlReceipt(c.env.DB, auth.orgId, roomId, approvalId)
        : Promise.resolve(false),
    ]);

    const compiledSet = compileAbacPolicySet({
      policies: policiesRes.results ?? [],
      sandboxes: sandboxRow ? [sandboxRow] : [],
      departments: deptsRes.results ?? [],
      rooms: roomRow ? [roomRow] : [],
      defaultPolicyEnforcementMode: "SHADOW_ENFORCE",
    });

    const result = evaluateAbacDecision({
      orgId: auth.orgId,
      actorType: actorTypeRaw,
      actorId,
      action,
      roomId,
      departmentId,
      mcpTool,
      repoPath,
      egressDomain,
      dataClassification,
      spendMicrocents,
      delegateToAgent,
      hitlApproved,
      defaultEffect,
      attributes: isPlainObject(body.attributes) ? body.attributes : undefined,
      compiledSet,
    });

    const shadowLoggedCount = await persistShadowLogs(c.env.DB, {
      orgId: auth.orgId,
      roomId,
      actorType: actorTypeRaw,
      actorId,
      action,
      shadowHits: result.shadow_hits,
    });

    if (body.enforce_http_status === true && !result.allowed) {
      return jsonErr(c, 403, result.code, result.reason, {
        decision: result.decision,
        deciding_tier: result.deciding_tier,
        matched_policy_id: result.matched_policy_id,
        matched_sandbox_id: result.matched_sandbox_id,
        violations: result.violations,
        shadow_logs_recorded: shadowLoggedCount,
      });
    }

    return c.json({
      decision: result.decision,
      raw_decision: result.raw_decision,
      allowed: result.allowed,
      code: result.code,
      reason: result.reason,
      deciding_tier: result.deciding_tier,
      matched_policy_id: result.matched_policy_id,
      matched_sandbox_id: result.matched_sandbox_id,
      hitl_escalation_required: result.hitl_escalation_required,
      hitl_approved: result.hitl_approved,
      violations: result.violations,
      shadow_logs_recorded: shadowLoggedCount,
    });
  });

  // 6. Policies CRUD: list, create/upsert, patch, delete
  app.get("/orgs/:orgId/policies", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const scopeTier = c.req.query("scope_tier")?.trim() ?? "";
    if (scopeTier && !SCOPE_TIERS.has(scopeTier)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "scope_tier must be org, department, room, or agent.",
      );
    }
    const enforcementMode = c.req.query("enforcement_mode")?.trim() ?? "";
    if (enforcementMode && !ENFORCEMENT_MODES.has(enforcementMode)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "enforcement_mode must be ENFORCE, SHADOW_ENFORCE, or DISABLED.",
      );
    }
    const effect = c.req.query("effect")?.trim() ?? "";
    if (effect && !POLICY_EFFECTS.has(effect)) {
      return jsonErr(c, 400, "INVALID_INPUT", "effect must be FORBID, ESCALATE_HITL, or PERMIT.");
    }

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const conditions = ["org_id = ?"];
    const binds: Array<string | number> = [auth.orgId];
    if (scopeTier) {
      conditions.push("scope_tier = ?");
      binds.push(scopeTier);
    }
    if (enforcementMode) {
      conditions.push("enforcement_mode = ?");
      binds.push(enforcementMode);
    }
    if (effect) {
      conditions.push("effect = ?");
      binds.push(effect);
    }

    const [rowsRes, defaultSandboxRow] = await Promise.all([
      readSession.db
        .prepare(
          `SELECT * FROM v9_abac_policies
           WHERE ${conditions.join(" AND ")}
           ORDER BY priority ASC, created_at DESC, id ASC
           LIMIT 500`,
        )
        .bind(...binds)
        .all<V9AbacPolicyRow>(),
      readSession.db
        .prepare(
          `SELECT * FROM v9_agent_capability_sandboxes
           WHERE org_id = ?
           ORDER BY updated_at DESC, employee_id ASC
           LIMIT 1`,
        )
        .bind(auth.orgId)
        .first<V9AgentCapabilitySandboxRow>(),
    ]);

    applyD1BookmarkHeader(c, readSession);
    return c.json({
      policies: (rowsRes.results ?? []).map(serializeAbacPolicy),
      ...(defaultSandboxRow ? { sandbox: serializeCapabilitySandbox(defaultSandboxRow) } : {}),
    });
  });

  app.put("/orgs/:orgId/policies/sandbox", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const validated = validateDraftSandboxesList([
      {
        ...body,
        employee_id:
          typeof body.employee_id === "string" && body.employee_id.trim()
            ? body.employee_id.trim()
            : "emp_org_default",
      },
    ]);
    if (!validated.ok) {
      return jsonErr(c, 400, "INVALID_INPUT", validated.message);
    }
    const sbx = validated.sandboxes[0]!;

    const activeEmployees = await c.env.DB.prepare(
      `SELECT id FROM employees WHERE org_id = ? AND status = 'active' ORDER BY created_at ASC LIMIT 200`,
    )
      .bind(auth.orgId)
      .all<{ id: string }>();

    const nowIso = new Date().toISOString();
    const targetEmployees = activeEmployees.results ?? [];
    for (const emp of targetEmployees) {
      await c.env.DB.prepare(
        `INSERT INTO v9_agent_capability_sandboxes (
           id, org_id, employee_id, max_data_classification, allowed_mcp_tools_json,
           allowed_repo_path_globs_json, egress_domain_allowlist_json, can_delegate_to_agents,
           max_spend_microcents_per_turn, enforcement_mode, updated_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id, employee_id) DO UPDATE SET
           max_data_classification = excluded.max_data_classification,
           allowed_mcp_tools_json = excluded.allowed_mcp_tools_json,
           allowed_repo_path_globs_json = excluded.allowed_repo_path_globs_json,
           egress_domain_allowlist_json = excluded.egress_domain_allowlist_json,
           can_delegate_to_agents = excluded.can_delegate_to_agents,
           max_spend_microcents_per_turn = excluded.max_spend_microcents_per_turn,
           enforcement_mode = excluded.enforcement_mode,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
        .bind(
          `v9cs_${randomHex(16)}`,
          auth.orgId,
          emp.id,
          sbx.max_data_classification ?? "confidential",
          JSON.stringify(sbx.allowed_mcp_tools ?? ["*"]),
          JSON.stringify(sbx.allowed_repo_path_globs ?? ["**"]),
          JSON.stringify(sbx.egress_domain_allowlist ?? []),
          sbx.can_delegate_to_agents === false ? 0 : 1,
          sbx.max_spend_microcents_per_turn ?? 25_000_000,
          sbx.enforcement_mode ?? "ENFORCE",
          auth.userId,
          nowIso,
          nowIso,
        )
        .run();
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "role.change",
      action: "v9.abac.org_sandbox.updated",
      targetType: "organization",
      targetId: auth.orgId,
      metadata: {
        updated_employees: targetEmployees.length,
        max_data_classification: sbx.max_data_classification ?? "confidential",
        enforcement_mode: sbx.enforcement_mode ?? "ENFORCE",
      },
    });

    return c.json({
      ok: true,
      updated_employees: targetEmployees.length,
      sandbox: {
        max_data_classification: sbx.max_data_classification ?? "confidential",
        allowed_mcp_tools: sbx.allowed_mcp_tools ?? ["*"],
        allowed_repo_path_globs: sbx.allowed_repo_path_globs ?? ["**"],
        egress_domain_allowlist: sbx.egress_domain_allowlist ?? [],
        can_delegate_to_agents: sbx.can_delegate_to_agents !== false,
        max_spend_microcents_per_turn: sbx.max_spend_microcents_per_turn ?? 25_000_000,
        enforcement_mode: sbx.enforcement_mode ?? "ENFORCE",
        updated_at: nowIso,
      },
    });
  });

  app.post("/orgs/:orgId/policies", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const rawTierInput =
      typeof body.scope_tier === "string"
        ? body.scope_tier.trim()
        : typeof body.tier === "string"
          ? body.tier.trim()
          : "";
    const scopeTier = rawTierInput === "platform" ? "org" : rawTierInput;
    if (!SCOPE_TIERS.has(scopeTier)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "scope_tier must be org, department, room, or agent.",
      );
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 160) {
      return jsonErr(c, 400, "INVALID_INPUT", "name must be 1..160 characters.");
    }

    const effect = typeof body.effect === "string" ? body.effect.trim() : "";
    if (!POLICY_EFFECTS.has(effect)) {
      return jsonErr(c, 400, "INVALID_INPUT", "effect must be FORBID, ESCALATE_HITL, or PERMIT.");
    }

    const enforcementMode =
      body.enforcement_mode === undefined ? "SHADOW_ENFORCE" : String(body.enforcement_mode).trim();
    if (!ENFORCEMENT_MODES.has(enforcementMode)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "enforcement_mode must be ENFORCE, SHADOW_ENFORCE, or DISABLED.",
      );
    }

    const priority =
      body.priority === undefined
        ? 100
        : typeof body.priority === "number" && Number.isSafeInteger(body.priority)
          ? body.priority
          : null;
    if (priority === null || priority < -10_000 || priority > 100_000) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "priority must be an integer between -10000 and 100000.",
      );
    }

    const actionsCheck = validateActionsField(body, ["*"]);
    if (!actionsCheck.ok) {
      return jsonErr(c, 400, "INVALID_INPUT", actionsCheck.message);
    }

    const conditionsCheck = validateConditionsField(body, {});
    if (!conditionsCheck.ok) {
      return jsonErr(c, 400, "INVALID_INPUT", conditionsCheck.message);
    }

    let departmentId: string | null = null;
    let roomId: string | null = null;
    let employeeId: string | null = null;

    if (scopeTier === "org") {
      if (
        (body.department_id !== undefined && body.department_id !== null) ||
        (body.room_id !== undefined && body.room_id !== null) ||
        (body.employee_id !== undefined && body.employee_id !== null)
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "org scope_tier policies must not set department_id, room_id, or employee_id.",
        );
      }
    } else if (scopeTier === "department") {
      if (typeof body.department_id !== "string" || !isId(body.department_id, "dept")) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "Valid department_id is required for department scope_tier.",
        );
      }
      if (
        (body.room_id !== undefined && body.room_id !== null) ||
        (body.employee_id !== undefined && body.employee_id !== null)
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "department scope_tier policies must not set room_id or employee_id.",
        );
      }
      const deptExists = await c.env.DB.prepare(
        `SELECT id FROM departments WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(auth.orgId, body.department_id)
        .first<{ id: string }>();
      if (!deptExists) {
        return jsonErr(c, 404, "NOT_FOUND", "Department was not found.");
      }
      departmentId = body.department_id;
    } else if (scopeTier === "room") {
      if (typeof body.room_id !== "string" || !isId(body.room_id, "room")) {
        return jsonErr(c, 400, "INVALID_INPUT", "Valid room_id is required for room scope_tier.");
      }
      if (
        (body.department_id !== undefined && body.department_id !== null) ||
        (body.employee_id !== undefined && body.employee_id !== null)
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "room scope_tier policies must not set department_id or employee_id.",
        );
      }
      const roomExists = await c.env.DB.prepare(
        `SELECT id FROM rooms WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(auth.orgId, body.room_id)
        .first<{ id: string }>();
      if (!roomExists) {
        return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
      }
      roomId = body.room_id;
    } else if (scopeTier === "agent") {
      if (typeof body.employee_id !== "string" || !isId(body.employee_id, "emp")) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "Valid employee_id is required for agent scope_tier.",
        );
      }
      if (
        (body.department_id !== undefined && body.department_id !== null) ||
        (body.room_id !== undefined && body.room_id !== null)
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "agent scope_tier policies must not set department_id or room_id.",
        );
      }
      const empExists = await c.env.DB.prepare(
        `SELECT id FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(auth.orgId, body.employee_id)
        .first<{ id: string }>();
      if (!empExists) {
        return jsonErr(c, 404, "NOT_FOUND", "Employee was not found.");
      }
      employeeId = body.employee_id;
    }

    const nowIso = new Date().toISOString();
    let policyId = `v9ap_${randomHex(16)}`;
    let isUpdate = false;

    if (body.id !== undefined && body.id !== null) {
      if (typeof body.id !== "string" || !/^v9ap_[0-9a-f]{32}$/.test(body.id)) {
        return jsonErr(c, 400, "INVALID_INPUT", "id must match v9ap_<32hex> format.");
      }
      const existingById = await c.env.DB.prepare(
        `SELECT id, org_id FROM v9_abac_policies WHERE id = ? LIMIT 1`,
      )
        .bind(body.id)
        .first<{ id: string; org_id: string }>();
      if (existingById && existingById.org_id !== auth.orgId) {
        return jsonErr(c, 404, "NOT_FOUND", "Policy was not found.");
      }
      policyId = body.id;
      isUpdate = Boolean(existingById);
    }

    if (isUpdate) {
      await c.env.DB.prepare(
        `UPDATE v9_abac_policies
         SET scope_tier = ?, department_id = ?, room_id = ?, employee_id = ?,
             name = ?, effect = ?, enforcement_mode = ?,
             actions_json = ?, conditions_json = ?, priority = ?, updated_at = ?
         WHERE org_id = ? AND id = ?`,
      )
        .bind(
          scopeTier,
          departmentId,
          roomId,
          employeeId,
          name,
          effect,
          enforcementMode,
          actionsCheck.json,
          conditionsCheck.json,
          priority,
          nowIso,
          auth.orgId,
          policyId,
        )
        .run();
    } else {
      await c.env.DB.prepare(
        `INSERT INTO v9_abac_policies (
           id, org_id, scope_tier, department_id, room_id, employee_id,
           name, effect, enforcement_mode, actions_json, conditions_json,
           priority, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          policyId,
          auth.orgId,
          scopeTier,
          departmentId,
          roomId,
          employeeId,
          name,
          effect,
          enforcementMode,
          actionsCheck.json,
          conditionsCheck.json,
          priority,
          auth.userId,
          nowIso,
          nowIso,
        )
        .run();
    }

    const saved = await c.env.DB.prepare(
      `SELECT * FROM v9_abac_policies WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(auth.orgId, policyId)
      .first<V9AbacPolicyRow>();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "role.change",
      action: isUpdate ? "v9.abac.policy.updated" : "v9.abac.policy.created",
      targetType: "abac_policy",
      targetId: policyId,
      metadata: {
        scope_tier: scopeTier,
        department_id: departmentId,
        room_id: roomId,
        employee_id: employeeId,
        effect,
        enforcement_mode: enforcementMode,
        priority,
      },
    });

    return c.json({ policy: serializeAbacPolicy(saved!) }, isUpdate ? 200 : 201);
  });

  app.patch("/orgs/:orgId/policies/:policyId", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const policyId = c.req.param("policyId");
    const existing = await c.env.DB.prepare(
      `SELECT * FROM v9_abac_policies WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(auth.orgId, policyId)
      .first<V9AbacPolicyRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Policy was not found.");
    }

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const hasUpdatableKey =
      body.name !== undefined ||
      body.enforcement_mode !== undefined ||
      body.effect !== undefined ||
      body.actions !== undefined ||
      body.actions_json !== undefined ||
      body.conditions !== undefined ||
      body.conditions_json !== undefined ||
      body.priority !== undefined;
    if (!hasUpdatableKey) {
      return jsonErr(c, 400, "INVALID_INPUT", "At least one updatable policy field is required.");
    }

    let name = existing.name;
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 160) {
        return jsonErr(c, 400, "INVALID_INPUT", "name must be 1..160 characters.");
      }
      name = body.name.trim();
    }

    let effect: string = existing.effect;
    if (body.effect !== undefined) {
      effect = typeof body.effect === "string" ? body.effect.trim() : "";
      if (!POLICY_EFFECTS.has(effect)) {
        return jsonErr(c, 400, "INVALID_INPUT", "effect must be FORBID, ESCALATE_HITL, or PERMIT.");
      }
    }

    let enforcementMode: string = existing.enforcement_mode;
    if (body.enforcement_mode !== undefined) {
      enforcementMode =
        typeof body.enforcement_mode === "string" ? body.enforcement_mode.trim() : "";
      if (!ENFORCEMENT_MODES.has(enforcementMode)) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "enforcement_mode must be ENFORCE, SHADOW_ENFORCE, or DISABLED.",
        );
      }
    }

    let actionsJson = existing.actions_json;
    if (body.actions !== undefined || body.actions_json !== undefined) {
      const actionsCheck = validateActionsField(body, null);
      if (!actionsCheck.ok) {
        return jsonErr(c, 400, "INVALID_INPUT", actionsCheck.message);
      }
      actionsJson = actionsCheck.json;
    }

    let conditionsJson = existing.conditions_json;
    if (body.conditions !== undefined || body.conditions_json !== undefined) {
      const conditionsCheck = validateConditionsField(body, null);
      if (!conditionsCheck.ok) {
        return jsonErr(c, 400, "INVALID_INPUT", conditionsCheck.message);
      }
      conditionsJson = conditionsCheck.json;
    }

    let priority = existing.priority;
    if (body.priority !== undefined) {
      if (
        typeof body.priority !== "number" ||
        !Number.isSafeInteger(body.priority) ||
        body.priority < -10_000 ||
        body.priority > 100_000
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "priority must be an integer between -10000 and 100000.",
        );
      }
      priority = body.priority;
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE v9_abac_policies
       SET name = ?, effect = ?, enforcement_mode = ?,
           actions_json = ?, conditions_json = ?, priority = ?, updated_at = ?
       WHERE org_id = ? AND id = ?`,
    )
      .bind(
        name,
        effect,
        enforcementMode,
        actionsJson,
        conditionsJson,
        priority,
        nowIso,
        auth.orgId,
        policyId,
      )
      .run();

    const updated = await c.env.DB.prepare(
      `SELECT * FROM v9_abac_policies WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(auth.orgId, policyId)
      .first<V9AbacPolicyRow>();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "role.change",
      action: "v9.abac.policy.updated",
      targetType: "abac_policy",
      targetId: policyId,
      metadata: {
        scope_tier: existing.scope_tier,
        effect,
        enforcement_mode: enforcementMode,
        priority,
      },
    });

    return c.json({ policy: serializeAbacPolicy(updated!) });
  });

  app.delete("/orgs/:orgId/policies/:policyId", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const policyId = c.req.param("policyId");
    const existing = await c.env.DB.prepare(
      `SELECT id, scope_tier, effect, enforcement_mode FROM v9_abac_policies WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(auth.orgId, policyId)
      .first<{
        id: string;
        scope_tier: AbacScopeTier;
        effect: AbacPolicyEffect;
        enforcement_mode: AbacEnforcementMode;
      }>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Policy was not found.");
    }

    await c.env.DB.prepare(`DELETE FROM v9_abac_policies WHERE org_id = ? AND id = ?`)
      .bind(auth.orgId, policyId)
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "role.change",
      action: "v9.abac.policy.deleted",
      targetType: "abac_policy",
      targetId: policyId,
      metadata: {
        scope_tier: existing.scope_tier,
        effect: existing.effect,
        enforcement_mode: existing.enforcement_mode,
      },
    });

    return c.json({ ok: true, deleted_id: policyId });
  });
}
