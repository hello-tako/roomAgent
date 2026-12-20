import {
  createId,
  isChangedPath,
  isId,
  isRepoSlug,
  normalizeRepoSlug,
  pathCoveredByGlobs,
  redactSecrets,
  sameSecret,
  sha256Hex,
} from "@ai-company/domain";
import { isPermissionCode } from "@ai-company/policy";
import type { RoomEnvelope } from "@ai-company/room";
import type { Context, Hono } from "hono";
import { historyCutoffIso } from "./entitlements";
import { resolveGatewayPrincipal, randomHex, type GatewayPrincipal } from "./gateway-auth";
import { controls, limitedBody } from "./platform-control";
import { recordRoomActivity, type RoomActor } from "./room-access";
import { clampSseDurationMs, parseSseCursor } from "./sse-stream";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { moderateEmployeeMessageIfNeeded } from "./v11-moderation";
import {
  isSpeculativeBranchRoom,
  recordSpeculativeShadowOutbound,
} from "./v10-time-travel-branching";
import {
  compileAbacPolicySet,
  enforceV9AbacAndCapabilitySandboxIfEnabled,
  evaluateAbacDecision,
  type AbacActorType,
  type AbacDecidingTier,
  type AbacDecisionOutcome,
  type AbacDefaultEffect,
  type AbacPolicyInput,
  type AbacSandboxInput,
  type V9AbacPolicyRow,
  type V9AgentCapabilitySandboxRow,
} from "./v9-abac-simulator";
import {
  canonicalizeJcs,
  enforceAgentEgressPolicyIfEnabled,
  enforceContextTaintGuardIfEnabled,
  enforcePinnedToolSchemaIfEnabled,
} from "./v9-agent-firewall";
import {
  createCloudWorktreeAdapter,
  WorktreeRuntimeUnconfiguredError,
  type CloudWorktreeAdapterName,
  type CloudWorktreeLeaseStatus,
  type CloudWorktreeRunStatus,
  type SerializedCloudWorktree,
} from "./v9-cloud-worktrees";
import {
  computeEcP256JwkThumbprintB64Url,
  verifyDpopEphemeralTaskToken,
  verifyDpopProofJwt,
} from "./v9-dpop-merkle-admin2";
import {
  computePinnedMcpToolsSha256,
  type RemoteMcpToolDefinition,
  type V9RemoteMcpRouterRow,
} from "./v9-ecosystem-2way";
import {
  calculateModelCostMicrocents,
  decryptOrgEnvelopeV2,
  DEFAULT_V9_MODEL_PRICING_CATALOG,
  loadMergedModelPricingCatalog,
  normalizeDepartmentBudgetRow,
  routeAndMeterFinopsTurn,
  type V9CircuitBreakerTripRow,
  type V9DepartmentBudgetRow,
  type V9FinopsAttestationKind,
  type V9FinopsMicrocentLedgerRow,
  type V9ModelPricingCatalogRow,
} from "./v9-finops-kms-v2";
import {
  createGlassBoxElicitation,
  emitGlassBoxAgentActivity,
  type SerializedAgentElicitation,
  type V9AgentElicitationRow,
} from "./v9-glassbox-route";
import {
  buildCycleSafeFlamegraphSpans,
  DEFAULT_ZERO_TRUST_RUBRIC_CRITERIA,
  RUBRIC_CRITERION_KINDS,
  type OTelAttributeValue,
  type OTelSpanStatus,
  type OTelTraceFlamegraph,
  type RubricCriterion,
  type RubricCriterionKind,
  type RubricEvalRecord,
  type SerializedRubricEvalSuite,
} from "./v9-otel-eval-gate";
import {
  computePublicReplayMerkleRoot,
  scrubPublicReplayStep,
  scrubPublicReplayText,
  type PublicReplayStep,
  type PublicReplayStepInput,
  type ReplayForkConfig,
  type ReplayStarterTaskSpec,
} from "./v9-public-replay-plg";
import { evaluateCloudWorktreeEntitlement } from "./v9-starter-agent";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { normalizeMemoryTag, searchRoomMemoryWithFilters } from "./w2-memory-search";
import { sanitizeSandboxExcerpt, validateSandboxCommand } from "./w2-sandbox-adapter";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import {
  enforceW7RoomRbacIfEnabled,
  isOrgAbuseLocked,
  resolveW7HumanRole,
} from "./w7-team-enterprise-growth";
import {
  createIpPinnedFetch,
  EgressDnsRebindError,
  fetchWithTimeout,
  resolveAndPinSafeEgressTarget,
  revealSigningSecret,
} from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

const MAX_BODY_BYTES = 65_536;
const MAX_COMMAND_LENGTH = 512;
const MAX_TARGET_PATHS = 50;
const MAX_SPANS_PER_BATCH = 100;
const MAX_SPAN_ATTRIBUTES = 40;
const MAX_MCP_UPSTREAM_RESPONSE_BYTES = 262_144;
const MCP_INVOKE_TIMEOUT_MS = 10_000;
const MIN_EPHEMERAL_TTL_SEC = 60;
const MAX_EPHEMERAL_TTL_SEC = 600;
const DEFAULT_EPHEMERAL_TTL_SEC = 300;
const DEFAULT_MAX_COST_MICROCENTS = 100_000_000;
const MAX_SIMULATION_EVENTS = 10_000;
const DEFAULT_SIMULATION_EVENTS = 250;
const MAX_SAMPLE_AFFECTED_EVENTS = 50;
const RESERVED_PREVIEW_SLUG = "software-release-control-preview";
const DEFAULT_PACK_ID = "dev-release-pack";
const DEFAULT_PACK_NAME = "Software Release Control Pack";

const DPOP_AUTH_PREFIX_RE = /^DPoP\s+kmr_ett_/i;
const DPOP_AUTH_EXACT_RE = /^DPoP\s+(kmr_ett_[0-9a-f]{48})$/i;
const JWK_THUMBPRINT_B64URL_RE = /^[A-Za-z0-9_-]{43}$/;
const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const SHA1_HEX_RE = /^[0-9a-fA-F]{40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const WORKTREE_ID_RE = /^wkt_[0-9a-f]{32}$/;
const TRACE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SPAN_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const W3C_TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const SUITE_ID_RE = /^[A-Za-z0-9._:-]{4,80}$/;
const CRITERION_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,56}[a-z0-9]$/;
const PACK_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const SCOPE_TOKEN_RE = /^[a-z][a-z0-9._:-]{1,63}$/;
const ACP_SESSION_ID_RE = /^acps_[0-9a-f]{32}$/;
const ACP_SESSION_MODES = new Set(["agent", "ask", "architect"]);
const READONLY_SCOPES = new Set(["room.read", "task.read", "artifact.read"]);
const DELEGATION_SCOPES = new Set([
  "task.create",
  "task.assign",
  "agent.invite",
  "agent.role.assign",
]);
const TERMINAL_TASK_STATES = new Set(["COMPLETED", "CANCELLED", "FAILED", "EXPIRED"]);
const RUBRIC_CRITERION_KIND_SET = new Set<string>(RUBRIC_CRITERION_KINDS);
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

// ============================================================================
// Part 1: Universal DPoP Edge Auth (`kmr_ett_*`)
// ============================================================================

export interface DpopTaskTokenBinding {
  tokenId: string;
  orgId: string;
  roomId: string;
  taskId: string;
  employeeId: string;
  dpopJkt: string;
  attenuatedScopes: string[];
  leaseGlobs: string[];
  expiresAt: string;
}

export type DpopTaskTokenPrincipalResult =
  | {
      decision: "ALLOW";
      orgId: string;
      actorType: "employee";
      actorId: string;
      displayName: string;
      tokenId: string;
      roles: string[];
      permissions: Set<string>;
      scopes: string[];
      binding: DpopTaskTokenBinding;
    }
  | {
      decision: "DENY";
      status: 401 | 403;
      reason: string;
      message: string;
    };

export interface ResolveDpopTaskTokenOptions {
  requestedOrgId?: string;
  requestedRoomId?: string;
  requestedTaskId?: string;
  requiredScope?: string;
  targetPaths?: string[];
}

export interface V10ActorContext {
  orgId: string;
  actorType: "human" | "employee";
  actorId: string;
  displayName?: string;
  tokenId?: string;
  roomId?: string | null;
  permissions: Set<string>;
  dpopBinding?: DpopTaskTokenBinding;
}

export type V10OperationError = {
  ok: false;
  status: 400 | 401 | 402 | 403 | 404 | 409 | 429 | 502 | 503;
  code: string;
  message: string;
  extra?: Record<string, unknown>;
};

export type V10OperationResult<T> = { ok: true; status?: 200 | 201; data: T } | V10OperationError;

const DPOP_BASE_CACHE = new WeakMap<Request, Promise<DpopTaskTokenPrincipalResult>>();

/** Zero-overhead prefix check: returns true only when Authorization starts with `DPoP kmr_ett_`. */
export function isDpopTaskTokenAuthorization(authorization: string | undefined | null): boolean {
  if (typeof authorization !== "string") return false;
  return DPOP_AUTH_PREFIX_RE.test(authorization.trim());
}

function extractUrlResourceIds(rawUrl: string): {
  orgId: string | null;
  roomId: string | null;
  taskId: string | null;
} {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname;
    const orgMatch = /\/orgs\/(org_[0-9a-f]{32})(?:\/|$)/.exec(path);
    const roomMatch = /\/rooms\/(room_[0-9a-f]{32})(?:\/|$)/.exec(path);
    const taskMatch = /\/tasks\/(task_[0-9a-f]{32})(?:\/|$)/.exec(path);
    const queryRoom = parsed.searchParams.get("room_id");
    const queryTask = parsed.searchParams.get("task_id");
    return {
      orgId: orgMatch?.[1] ?? null,
      roomId: roomMatch?.[1] ?? (queryRoom && isId(queryRoom, "room") ? queryRoom : null),
      taskId: taskMatch?.[1] ?? (queryTask && isId(queryTask, "task") ? queryTask : null),
    };
  } catch {
    return { orgId: null, roomId: null, taskId: null };
  }
}

async function resolveDpopBaseForRequest(
  env: Env,
  req: Request,
  authHeader: string,
): Promise<DpopTaskTokenPrincipalResult> {
  const match = DPOP_AUTH_EXACT_RE.exec(authHeader.trim());
  const rawToken = match ? match[1] : undefined;
  if (!rawToken) {
    return {
      decision: "DENY",
      status: 401,
      reason: "DPOP_PROOF_INVALID",
      message: "Authorization header must use 'DPoP kmr_ett_<48hex>'.",
    };
  }

  const tokenSha256 = await sha256Hex(rawToken);
  const lookup = await env.DB.prepare(
    `SELECT t.id, t.org_id, t.room_id, t.task_id, t.employee_id,
            o.status AS org_status, e.display_name, e.status AS emp_status,
            (SELECT rr.role FROM room_roles rr
             WHERE rr.org_id = t.org_id AND rr.room_id = t.room_id
               AND rr.actor_type = 'employee' AND rr.actor_id = t.employee_id
             LIMIT 1) AS emp_room_role
     FROM v9_ephemeral_task_tokens t
     JOIN organizations o ON o.id = t.org_id
     JOIN employees e ON e.org_id = t.org_id AND e.id = t.employee_id
     WHERE t.token_sha256 = ?
     LIMIT 1`,
  )
    .bind(tokenSha256)
    .first<{
      id: string;
      org_id: string;
      room_id: string;
      task_id: string;
      employee_id: string;
      org_status: string;
      display_name: string;
      emp_status: string;
      emp_room_role: string | null;
    }>();

  if (!lookup) {
    return {
      decision: "DENY",
      status: 401,
      reason: "DPOP_PROOF_INVALID",
      message: "Ephemeral task token is invalid.",
    };
  }
  if (lookup.org_status !== "active") {
    return {
      decision: "DENY",
      status: 403,
      reason: "SCOPE_ATTENUATED_DENIED",
      message: "Organization is not active.",
    };
  }

  const verified = await verifyDpopEphemeralTaskToken(env, {
    orgId: lookup.org_id,
    roomId: lookup.room_id,
    taskId: lookup.task_id,
    authorizationHeader: authHeader,
    dpopHeader: req.headers.get("dpop"),
    method: req.method,
    url: req.url,
  });
  if (!verified.ok) {
    return {
      decision: "DENY",
      status: verified.status,
      reason: verified.code,
      message: verified.message,
    };
  }

  const described = await env.ORGANIZATION.getByName(`org:${verified.orgId}`).describeActor({
    orgId: verified.orgId,
    actorType: "employee",
    actorId: verified.employeeId,
  });
  if (described.decision !== "ALLOW") {
    return {
      decision: "DENY",
      status: 403,
      reason: "SCOPE_ATTENUATED_DENIED",
      message: "Bound employee is not authorized in organization policy.",
    };
  }

  const held = new Set<string>(described.permissions);
  const liveReadonly = lookup.emp_room_role === "agent_readonly";
  const effectivePermissions = new Set<string>();
  for (const scope of verified.attenuatedScopes) {
    if (liveReadonly && !READONLY_SCOPES.has(scope)) {
      continue;
    }
    if (held.has(scope) || scope.startsWith("mcp:") || scope.startsWith("tool:")) {
      effectivePermissions.add(scope);
    }
  }

  return {
    decision: "ALLOW",
    orgId: verified.orgId,
    actorType: "employee",
    actorId: verified.employeeId,
    displayName: lookup.display_name,
    tokenId: verified.tokenId,
    roles: described.roles,
    permissions: effectivePermissions,
    scopes: [...effectivePermissions].sort(),
    binding: {
      tokenId: verified.tokenId,
      orgId: verified.orgId,
      roomId: verified.roomId,
      taskId: verified.taskId,
      employeeId: verified.employeeId,
      dpopJkt: verified.dpopJkt,
      attenuatedScopes: verified.attenuatedScopes,
      leaseGlobs: verified.leaseGlobs,
      expiresAt: verified.expiresAt,
    },
  };
}

async function collectLiveEmployeeLeaseGlobs(
  env: Env,
  input: {
    orgId: string;
    roomId: string;
    taskId: string | null;
    employeeId: string;
    nowMs?: number;
  },
): Promise<string[]> {
  const nowMs = input.nowMs ?? Date.now();
  const liveTaskLeaseGlobs = new Set<string>();
  let queriedTaskDo = false;

  if (env.TASK && typeof env.TASK.getByName === "function") {
    try {
      const orgTaskStub = env.TASK.getByName(`tasks:${input.orgId}`);
      const doLeases = await orgTaskStub.listLeases({
        orgId: input.orgId,
        employeeId: input.employeeId,
        roomId: input.roomId,
        onlyMine: true,
      });
      if (doLeases && doLeases.decision === "ALLOW" && Array.isArray(doLeases.leases)) {
        queriedTaskDo = true;
        for (const lease of doLeases.leases) {
          const holder = (lease as { holderId?: string }).holderId ?? lease.employeeId;
          const expiresOk =
            typeof lease.expiresAt === "string" && Date.parse(lease.expiresAt) > nowMs;
          const statusOk = lease.status === undefined || lease.status === "active";
          const taskMatches = input.taskId === null || lease.taskId === input.taskId;
          if (taskMatches && holder === input.employeeId && statusOk && expiresOk) {
            for (const glob of lease.paths ?? []) {
              if (typeof glob === "string" && glob.trim()) {
                liveTaskLeaseGlobs.add(glob.trim());
              }
            }
          }
        }
      }
    } catch {
      // Fallback to per-task DO stub or D1 leases projection below.
    }

    if (!queriedTaskDo && input.taskId) {
      try {
        const perTaskStub = env.TASK.getByName(`task:${input.taskId}`) as unknown as {
          listLeases: (arg?: unknown) => Promise<unknown>;
        };
        const rawRes = await perTaskStub.listLeases({
          orgId: input.orgId,
          employeeId: input.employeeId,
          roomId: input.roomId,
          onlyMine: true,
        });
        const leaseArr = Array.isArray(rawRes)
          ? rawRes
          : rawRes &&
              typeof rawRes === "object" &&
              (!("decision" in rawRes) || (rawRes as { decision?: string }).decision === "ALLOW") &&
              Array.isArray((rawRes as { leases?: unknown }).leases)
            ? (rawRes as { leases: unknown[] }).leases
            : null;
        if (leaseArr) {
          queriedTaskDo = true;
          for (const item of leaseArr) {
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
            const taskMatches = rec.taskId === undefined || rec.taskId === input.taskId;
            const rawPaths = Array.isArray(rec.paths)
              ? rec.paths
              : Array.isArray(rec.globs)
                ? rec.globs
                : typeof rec.glob === "string"
                  ? [rec.glob]
                  : [];
            if (taskMatches && holder === input.employeeId && statusOk && expiresOk) {
              for (const g of rawPaths) {
                if (typeof g === "string" && g.trim()) {
                  liveTaskLeaseGlobs.add(g.trim());
                }
              }
            }
          }
        }
      } catch {
        // Fallback to D1 below.
      }
    }
  }

  if (!queriedTaskDo) {
    const nowIso = new Date(nowMs).toISOString();
    const d1Leases = await (
      input.taskId
        ? env.DB.prepare(
            `SELECT paths_json
             FROM leases
             WHERE org_id = ? AND task_id = ? AND employee_id = ?
               AND status = 'active' AND expires_at > ?`,
          ).bind(input.orgId, input.taskId, input.employeeId, nowIso)
        : env.DB.prepare(
            `SELECT paths_json
             FROM leases
             WHERE org_id = ? AND employee_id = ?
               AND (room_id IS NULL OR room_id = ?)
               AND status = 'active' AND expires_at > ?`,
          ).bind(input.orgId, input.employeeId, input.roomId, nowIso)
    )
      .all<{ paths_json: string }>()
      .catch(() => ({ results: [] as Array<{ paths_json: string }> }));
    for (const lr of d1Leases.results ?? []) {
      for (const g of parseJsonStringArray(lr.paths_json)) {
        if (g.trim()) {
          liveTaskLeaseGlobs.add(g.trim());
        }
      }
    }
  }

  return Array.from(liveTaskLeaseGlobs);
}

async function verifyLiveDpopTargetPaths(
  env: Env,
  binding: DpopTaskTokenBinding,
  targetPaths: readonly string[],
): Promise<
  { ok: true } | { ok: false; status: 403; reason: "SCOPE_ATTENUATED_DENIED"; message: string }
> {
  if (targetPaths.length === 0) {
    return { ok: true };
  }

  const cleanedPaths: string[] = [];
  for (const rawPath of targetPaths) {
    const cleaned = rawPath.trim();
    if (
      !isChangedPath(cleaned) ||
      binding.leaseGlobs.length === 0 ||
      !pathCoveredByGlobs(cleaned, binding.leaseGlobs)
    ) {
      return {
        ok: false,
        status: 403,
        reason: "SCOPE_ATTENUATED_DENIED",
        message: `Path '${redactSecrets(cleaned)}' is outside the DPoP token's bound lease globs.`,
      };
    }
    cleanedPaths.push(cleaned);
  }

  const [activeLiveGlobs, sandboxRow] = await Promise.all([
    collectLiveEmployeeLeaseGlobs(env, {
      orgId: binding.orgId,
      roomId: binding.roomId,
      taskId: binding.taskId,
      employeeId: binding.employeeId,
    }),
    env.DB.prepare(
      `SELECT allowed_repo_path_globs_json, enforcement_mode
       FROM v9_agent_capability_sandboxes
       WHERE org_id = ? AND employee_id = ?
       LIMIT 1`,
    )
      .bind(binding.orgId, binding.employeeId)
      .first<{ allowed_repo_path_globs_json: string; enforcement_mode: string }>()
      .catch(() => null),
  ]);

  const enforceSandboxGlobs =
    sandboxRow?.enforcement_mode === "ENFORCE"
      ? parseJsonStringArray(sandboxRow.allowed_repo_path_globs_json)
      : null;

  for (const cleaned of cleanedPaths) {
    if (activeLiveGlobs.length === 0 || !pathCoveredByGlobs(cleaned, activeLiveGlobs)) {
      return {
        ok: false,
        status: 403,
        reason: "SCOPE_ATTENUATED_DENIED",
        message: `Path '${redactSecrets(cleaned)}' is outside the task's active file leases.`,
      };
    }
    if (
      enforceSandboxGlobs &&
      !enforceSandboxGlobs.includes("**") &&
      (enforceSandboxGlobs.length === 0 || !pathCoveredByGlobs(cleaned, enforceSandboxGlobs))
    ) {
      return {
        ok: false,
        status: 403,
        reason: "SCOPE_ATTENUATED_DENIED",
        message: `Path '${redactSecrets(cleaned)}' is outside the agent capability sandbox.`,
      };
    }
  }

  return { ok: true };
}

/**
 * Universal RFC 9449 DPoP edge resolver for `Authorization: DPoP kmr_ett_<48hex>` across
 * `/mcp`, `/v1/*`, `/orgs/*`, A2A, and ACP.
 *
 * Activates ONLY when `V10_PROTOCOL_MESH_ENABLED` or `V9_DPOP_MERKLE_ADMIN2_ENABLED` is `"1"`
 * and `Authorization` starts with `DPoP kmr_ett_`. Zero overhead for non-DPoP requests.
 */
export async function tryResolveDpopTaskTokenPrincipal(
  env: Env,
  req: Request,
  options?: ResolveDpopTaskTokenOptions,
): Promise<DpopTaskTokenPrincipalResult | null> {
  const authHeader = req.headers.get("authorization");
  if (!isDpopTaskTokenAuthorization(authHeader)) {
    return null;
  }
  if (
    !isUltraFlagEnabled(env, "V10_PROTOCOL_MESH_ENABLED") &&
    !isUltraFlagEnabled(env, "V9_DPOP_MERKLE_ADMIN2_ENABLED")
  ) {
    return null;
  }

  let basePromise = DPOP_BASE_CACHE.get(req);
  if (!basePromise) {
    basePromise = resolveDpopBaseForRequest(env, req, authHeader!).catch((err) => {
      DPOP_BASE_CACHE.delete(req);
      throw err;
    });
    DPOP_BASE_CACHE.set(req, basePromise);
  }
  const base = await basePromise;
  if (base.decision !== "ALLOW") {
    return base;
  }

  const urlIds = extractUrlResourceIds(req.url);
  const checkOrgId = options?.requestedOrgId ?? urlIds.orgId;
  if (checkOrgId && checkOrgId !== base.orgId) {
    return {
      decision: "DENY",
      status: 403,
      reason: "SCOPE_ATTENUATED_DENIED",
      message: "DPoP ephemeral task token is bound to a different organization.",
    };
  }

  const checkRoomId = options?.requestedRoomId ?? urlIds.roomId;
  if (checkRoomId && checkRoomId !== base.binding.roomId) {
    return {
      decision: "DENY",
      status: 403,
      reason: "SCOPE_ATTENUATED_DENIED",
      message: "DPoP ephemeral task token is strictly scoped to its bound room.",
    };
  }

  const checkTaskId = options?.requestedTaskId ?? urlIds.taskId;
  if (checkTaskId && checkTaskId !== base.binding.taskId) {
    return {
      decision: "DENY",
      status: 403,
      reason: "SCOPE_ATTENUATED_DENIED",
      message: "DPoP ephemeral task token is strictly scoped to its bound task.",
    };
  }

  if (options?.requiredScope && !base.permissions.has(options.requiredScope)) {
    return {
      decision: "DENY",
      status: 403,
      reason: "SCOPE_ATTENUATED_DENIED",
      message: `Scope '${options.requiredScope}' is outside the DPoP token's attenuated scopes.`,
    };
  }

  if (options?.targetPaths && options.targetPaths.length > 0) {
    const livePathCheck = await verifyLiveDpopTargetPaths(env, base.binding, options.targetPaths);
    if (!livePathCheck.ok) {
      return {
        decision: "DENY",
        status: livePathCheck.status,
        reason: livePathCheck.reason,
        message: livePathCheck.message,
      };
    }
  }

  return base;
}

// ============================================================================
// Part 2: Shared Helpers & Validation Utilities
// ============================================================================

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function parseJsonObjectSafe(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed JSON
  }
  return {};
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function redactJsonValue(value: unknown, extraSecrets: string[] = [], depth = 0): unknown {
  if (typeof value === "string") {
    let out = redactSecrets(value);
    for (const secret of extraSecrets) {
      if (secret.length >= 6) {
        out = out.replaceAll(secret, "[REDACTED]");
      }
    }
    return out;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  if (depth >= 6) return "[truncated]";
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => redactJsonValue(item, extraSecrets, depth + 1));
  }
  if (typeof value === "object") {
    const res: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      res[redactSecrets(k)] = redactJsonValue(v, extraSecrets, depth + 1);
    }
    return res;
  }
  return null;
}

function isValidBranchName(branch: string): boolean {
  if (!BRANCH_NAME_RE.test(branch)) return false;
  if (branch.startsWith("-") || branch.includes("..")) return false;
  if (branch.startsWith("/") || branch.endsWith("/") || branch.includes("//")) return false;
  return true;
}

function parseW3cTraceparent(raw: string | undefined): { traceId: string; spanId: string } | null {
  if (!raw) return null;
  const m = W3C_TRACEPARENT_RE.exec(raw.trim());
  if (!m?.[1] || !m[2]) return null;
  if (/^0+$/.test(m[1]) || /^0+$/.test(m[2])) return null;
  return { traceId: m[1].toLowerCase(), spanId: m[2].toLowerCase() };
}

function generateSlugFromTitle(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 38);
  const prefix = base.length >= 3 ? base : "room-replay";
  return `${prefix}-${randomHex(4)}`;
}

async function resolveRoomMembershipForV10(
  env: Env,
  actor: V10ActorContext,
  roomId: string,
  mutating: boolean,
): Promise<{ ok: true; roomActor: RoomActor; roomName: string } | V10OperationError> {
  if (!isId(roomId, "room")) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Room was not found." };
  }
  if (actor.dpopBinding && actor.dpopBinding.roomId !== roomId) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "DPoP ephemeral task token is strictly scoped to its bound room.",
    };
  }
  if (!actor.dpopBinding && actor.roomId && actor.roomId !== roomId) {
    return {
      ok: false,
      status: 403,
      code: "TOKEN_ROOM_SCOPE_MISMATCH",
      message: "Token is scoped to a different room.",
    };
  }
  if ((await controls(env.DB, actor.orgId, env)).locked) {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "Organization is locked." };
  }
  if (await isOrgAbuseLocked(env.DB, actor.orgId)) {
    return {
      ok: false,
      status: 403,
      code: "ORG_ABUSE_LOCKED",
      message: "Organization billing is locked for abuse.",
    };
  }
  const row = await env.DB.prepare(
    `SELECT r.name AS room_name, o.created_by_user_id AS owner, rr.role AS room_role,
            EXISTS(
              SELECT 1 FROM room_memberships m
              JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id AND e.status = 'active'
              WHERE m.org_id = r.org_id AND m.room_id = r.id AND m.employee_id = ? AND m.status = 'active'
            ) AS emp_joined,
            (SELECT e.moderation_mode FROM employees e
             WHERE e.org_id = r.org_id AND e.id = ? LIMIT 1) AS emp_moderation_mode,
            EXISTS(
              SELECT 1 FROM organization_human_memberships h
              WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
            ) AS hum_active,
            (SELECT h.role FROM organization_human_memberships h
             WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active' LIMIT 1) AS org_role
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     LEFT JOIN room_roles rr
       ON rr.org_id = r.org_id AND rr.room_id = r.id AND rr.actor_type = ? AND rr.actor_id = ?
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'
     LIMIT 1`,
  )
    .bind(
      actor.actorId,
      actor.actorId,
      actor.actorId,
      actor.actorId,
      actor.actorType,
      actor.actorId,
      actor.orgId,
      roomId,
    )
    .first<{
      room_name: string;
      owner: string;
      room_role: RoomActor["role"] | null;
      emp_joined: number;
      emp_moderation_mode: string | null;
      hum_active: number;
      org_role: string | null;
    }>();

  if (!row) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Room was not found." };
  }

  const isOwner =
    actor.actorType === "human" && (actor.actorId === row.owner || row.org_role === "owner");
  if (actor.actorType === "employee") {
    if (row.emp_joined !== 1) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN",
        message: "Employee is not an active member of this room.",
      };
    }
  } else if (!isOwner && !(row.hum_active === 1 && Boolean(row.room_role))) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "Actor does not have access to this room.",
    };
  }

  const role: RoomActor["role"] = isOwner ? "owner" : (row.room_role ?? "member");
  if (mutating && role === "agent_readonly") {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "Read-only agents cannot perform mutations.",
    };
  }
  if (mutating && actor.actorType === "employee" && row.emp_moderation_mode === "read_only") {
    return {
      ok: false,
      status: 403,
      code: "AGENT_READ_ONLY",
      message: "Read-only agents cannot perform mutations.",
    };
  }

  if (actor.actorType === "human") {
    const w7 = await enforceW7RoomRbacIfEnabled(
      env,
      actor.orgId,
      actor.actorId,
      roomId,
      mutating ? "room.message.send" : "room.read",
    );
    if (!w7.allow) {
      return {
        ok: false,
        status: 403,
        code: w7.reason,
        message: "W7 role policy forbids access to this room.",
      };
    }
  }

  return {
    ok: true,
    roomName: row.room_name,
    roomActor: {
      orgId: actor.orgId,
      roomId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      role,
    },
  };
}

async function resolveHumanOrgRoleStatus(
  env: Env,
  orgId: string,
  userId: string,
): Promise<{
  orgExists: boolean;
  activeMember: boolean;
  isOwnerOrAdmin: boolean;
}> {
  const [orgRow, memberRow] = await Promise.all([
    env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId)
      .first<{ created_by_user_id: string }>(),
    env.DB.prepare(
      `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(orgId, userId)
      .first<{ role: string; status: string }>(),
  ]);
  if (!orgRow) {
    return { orgExists: false, activeMember: false, isOwnerOrAdmin: false };
  }
  const isCreator = orgRow.created_by_user_id === userId;
  const activeMember = memberRow ? memberRow.status === "active" : isCreator;
  const isOwnerOrAdmin =
    (isCreator && (memberRow === null || memberRow.status === "active")) ||
    (memberRow !== null &&
      memberRow.status === "active" &&
      (memberRow.role === "owner" || memberRow.role === "admin"));
  if (!activeMember) {
    return { orgExists: true, activeMember: false, isOwnerOrAdmin: false };
  }
  if (isUltraFlagEnabled(env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(env, orgId, userId);
    if (!w7Role.active) {
      return { orgExists: true, activeMember: false, isOwnerOrAdmin: false };
    }
    return {
      orgExists: true,
      activeMember: true,
      isOwnerOrAdmin: w7Role.role === "owner" || w7Role.role === "admin",
    };
  }
  return { orgExists: true, activeMember: true, isOwnerOrAdmin };
}

async function isActiveRoomEmployeeMember(
  db: D1Database,
  orgId: string,
  roomId: string,
  employeeId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok
       FROM room_memberships m
       JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id AND e.status = 'active'
       JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id AND r.status = 'active'
       WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ? AND m.status = 'active'
       LIMIT 1`,
    )
    .bind(orgId, roomId, employeeId)
    .first<{ ok: number }>();
  return Boolean(row?.ok);
}

// ============================================================================
// Part 3: Reusable V10 Protocol Mesh Operations (Shared by MCP Tools & /v1/*)
// ============================================================================

// --- 3.1. Cloud Worktrees ---

interface WorktreeRow {
  id: string;
  org_id: string;
  room_id: string;
  task_id: string | null;
  artifact_id: string | null;
  employee_id: string;
  repo_slug: string;
  branch_name: string;
  base_sha: string | null;
  target_paths_json: string;
  command: string;
  network_policy: "isolated_no_internet";
  adapter: CloudWorktreeAdapterName;
  plan_tier: "pro" | "team";
  lease_status: CloudWorktreeLeaseStatus;
  status: CloudWorktreeRunStatus;
  exit_code: number;
  stdout_log: string;
  duration_ms: number;
  verified_receipt_sha256: string | null;
  parent_worktree_id: string | null;
  triggered_by_type: "human" | "employee";
  triggered_by_id: string;
  created_at: string;
}

function serializeWorktreeRow(row: WorktreeRow): SerializedCloudWorktree {
  return {
    ...row,
    target_paths: parseJsonStringArray(row.target_paths_json),
    sandbox_verified: Boolean(row.verified_receipt_sha256),
  };
}

export async function v10WorktreeList(
  env: Env,
  actor: V10ActorContext,
  roomId: string,
  filters?: { taskId?: string; artifactId?: string; limit?: number },
): Promise<V10OperationResult<{ worktrees: SerializedCloudWorktree[]; plan_tier: string }>> {
  const roomCheck = await resolveRoomMembershipForV10(env, actor, roomId, false);
  if (!roomCheck.ok) return roomCheck;

  const ent = await evaluateCloudWorktreeEntitlement(env.DB, actor.orgId);
  if (!ent.allowed) {
    return ent.reason === "ORG_ABUSE_LOCKED"
      ? {
          ok: false,
          status: 403,
          code: "ORG_ABUSE_LOCKED",
          message: "Organization billing is locked for abuse.",
        }
      : {
          ok: false,
          status: 402,
          code: "PLAN_UPGRADE_REQUIRED",
          message: "Cloud Worktree Containers require Pro or Team.",
        };
  }

  const effectiveTaskId = actor.dpopBinding ? actor.dpopBinding.taskId : filters?.taskId;
  if (actor.dpopBinding && filters?.taskId && filters.taskId !== actor.dpopBinding.taskId) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "DPoP token is strictly scoped to its bound task.",
    };
  }

  const limit = Math.min(100, Math.max(1, Math.floor(filters?.limit ?? 50)));
  let sql = `SELECT * FROM v9_cloud_worktrees WHERE org_id = ? AND room_id = ?`;
  const binds: Array<string | number> = [actor.orgId, roomId];
  if (effectiveTaskId) {
    if (!isId(effectiveTaskId, "task")) {
      return { ok: false, status: 400, code: "INVALID_INPUT", message: "Invalid task_id." };
    }
    sql += ` AND task_id = ?`;
    binds.push(effectiveTaskId);
  }
  if (filters?.artifactId) {
    if (!isId(filters.artifactId, "art")) {
      return { ok: false, status: 400, code: "INVALID_INPUT", message: "Invalid artifact_id." };
    }
    sql += ` AND artifact_id = ?`;
    binds.push(filters.artifactId);
  }
  sql += ` ORDER BY created_at DESC LIMIT ?`;
  binds.push(limit);

  const rows = await env.DB.prepare(sql)
    .bind(...binds)
    .all<WorktreeRow>();
  return {
    ok: true,
    data: {
      worktrees: (rows.results ?? []).map(serializeWorktreeRow),
      plan_tier: ent.planTier,
    },
  };
}

export async function v10WorktreeExec(
  env: Env,
  actor: V10ActorContext,
  roomId: string,
  body: Record<string, unknown>,
): Promise<V10OperationResult<{ worktree: SerializedCloudWorktree; sandbox_verified: boolean }>> {
  const roomCheck = await resolveRoomMembershipForV10(env, actor, roomId, true);
  if (!roomCheck.ok) return roomCheck;

  const ent = await evaluateCloudWorktreeEntitlement(env.DB, actor.orgId);
  if (!ent.allowed) {
    return ent.reason === "ORG_ABUSE_LOCKED"
      ? {
          ok: false,
          status: 403,
          code: "ORG_ABUSE_LOCKED",
          message: "Organization billing is locked for abuse.",
        }
      : {
          ok: false,
          status: 402,
          code: "PLAN_UPGRADE_REQUIRED",
          message: "Cloud Worktree Containers require Pro or Team.",
        };
  }

  const command = typeof body.command === "string" ? body.command : "";
  const trimmedCommand = command.trim();
  if (!trimmedCommand || trimmedCommand.length > MAX_COMMAND_LENGTH) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: `command (1..${MAX_COMMAND_LENGTH} chars) is required.`,
    };
  }

  const normalizedRepo = normalizeRepoSlug(
    typeof body.repo_slug === "string" ? body.repo_slug : "",
  );
  const branchName = typeof body.branch_name === "string" ? body.branch_name.trim() : "";
  if (!isRepoSlug(normalizedRepo) || !isValidBranchName(branchName)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "Valid repo_slug (owner/name) and branch_name are required.",
    };
  }

  let baseSha: string | null = null;
  if (typeof body.base_sha === "string" && body.base_sha.trim().length > 0) {
    if (!SHA1_HEX_RE.test(body.base_sha.trim())) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "base_sha must be a 40-character hex SHA.",
      };
    }
    baseSha = body.base_sha.trim().toLowerCase();
  }

  const rawTaskId =
    body.task_id !== undefined && body.task_id !== null
      ? body.task_id
      : (actor.dpopBinding?.taskId ?? null);
  if (rawTaskId !== null && (typeof rawTaskId !== "string" || !isId(rawTaskId, "task"))) {
    return { ok: false, status: 400, code: "INVALID_INPUT", message: "Invalid task_id." };
  }
  const taskId: string | null = rawTaskId;
  if (actor.dpopBinding && taskId !== actor.dpopBinding.taskId) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "DPoP ephemeral task token is strictly scoped to its bound task.",
    };
  }

  const rawArtifactId = body.artifact_id ?? null;
  if (
    rawArtifactId !== null &&
    (typeof rawArtifactId !== "string" || !isId(rawArtifactId, "art"))
  ) {
    return { ok: false, status: 400, code: "INVALID_INPUT", message: "Invalid artifact_id." };
  }
  const artifactId: string | null = rawArtifactId;

  const timeoutMs =
    typeof body.timeout_ms === "number" &&
    Number.isSafeInteger(body.timeout_ms) &&
    body.timeout_ms >= 100 &&
    body.timeout_ms <= 60_000
      ? body.timeout_ms
      : 15_000;

  const employeeId =
    typeof body.employee_id === "string" && body.employee_id.trim().length > 0
      ? body.employee_id.trim()
      : actor.actorId;
  if (actor.actorType === "employee" && employeeId !== actor.actorId) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "Agents can only execute cloud worktree runs as themselves.",
    };
  }

  let sortedPaths: string[] = [];
  if (body.target_paths !== undefined && body.target_paths !== null) {
    if (!Array.isArray(body.target_paths) || body.target_paths.length > MAX_TARGET_PATHS) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: `target_paths must be an array of at most ${MAX_TARGET_PATHS} safe relative paths.`,
      };
    }
    const cleaned: string[] = [];
    for (const item of body.target_paths) {
      if (typeof item !== "string" || !isChangedPath(item.trim())) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          message: "Each target_paths entry must be a valid relative path.",
        };
      }
      cleaned.push(item.trim());
    }
    sortedPaths = Array.from(new Set(cleaned)).sort();
  }

  if (actor.dpopBinding && sortedPaths.length > 0) {
    const livePathCheck = await verifyLiveDpopTargetPaths(env, actor.dpopBinding, sortedPaths);
    if (!livePathCheck.ok) {
      return {
        ok: false,
        status: livePathCheck.status,
        code: livePathCheck.reason,
        message: livePathCheck.message,
      };
    }
  }

  if (taskId) {
    const taskExists = await env.DB.prepare(
      `SELECT 1 AS ok FROM tasks WHERE org_id = ? AND room_id = ? AND id = ? LIMIT 1`,
    )
      .bind(actor.orgId, roomId, taskId)
      .first<{ ok: number }>();
    if (!taskExists?.ok) {
      return { ok: false, status: 404, code: "NOT_FOUND", message: "Task was not found in room." };
    }
  }

  let adapter: ReturnType<typeof createCloudWorktreeAdapter>;
  try {
    adapter = createCloudWorktreeAdapter(env);
  } catch (err) {
    if (err instanceof WorktreeRuntimeUnconfiguredError) {
      return { ok: false, status: 503, code: err.code, message: err.message };
    }
    throw err;
  }
  const worktreeId = `wkt_${crypto.randomUUID().replaceAll("-", "")}`;
  const createdAt = new Date().toISOString();
  const planTier: "pro" | "team" = ent.planTier === "team" ? "team" : "pro";

  const commandCheck = validateSandboxCommand(trimmedCommand);
  const sanitizedCommand = sanitizeSandboxExcerpt(trimmedCommand, MAX_COMMAND_LENGTH);
  if (!commandCheck.allowed || sanitizedCommand !== trimmedCommand) {
    return {
      ok: false,
      status: 403,
      code: "SANDBOX_COMMAND_DENIED",
      message: "Sandbox command was denied by security policy.",
    };
  }

  const leaseCheck = await env.TASK.getByName(`tasks:${actor.orgId}`).checkActiveWorktreeLease({
    orgId: actor.orgId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    employeeId,
    taskId,
    repo: normalizedRepo,
    targetPaths: sortedPaths,
  });
  if (leaseCheck.decision !== "ALLOW") {
    if (leaseCheck.reason === "TARGET_PATHS_REQUIRED") {
      return {
        ok: false,
        status: 400,
        code: "TARGET_PATHS_REQUIRED_FOR_TASK",
        message: "target_paths is required for task-scoped worktree runs.",
      };
    }
    return {
      ok: false,
      status: 409,
      code: "WORKTREE_LEASE_CONFLICT",
      message: "Target paths are not covered by an active file lease for this agent and task.",
      extra: { uncovered_paths: leaseCheck.uncoveredPaths, holders: leaseCheck.holders },
    };
  }

  const execResult = await adapter.exec({
    orgId: actor.orgId,
    roomId,
    taskId,
    employeeId,
    repoSlug: normalizedRepo,
    branchName,
    baseSha,
    command: trimmedCommand,
    timeoutMs,
  });

  const stdoutSha256 = await sha256Hex(execResult.stdout_log);
  const verifiedReceiptSha256 =
    execResult.status === "completed" && execResult.exit_code === 0
      ? await sha256Hex(
          JSON.stringify({
            adapter: execResult.adapter,
            base_sha: baseSha,
            branch_name: branchName,
            command: trimmedCommand,
            employee_id: employeeId,
            exit_code: 0,
            lease_status: leaseCheck.leaseStatus,
            network_policy: "isolated_no_internet",
            org_id: actor.orgId,
            repo_slug: normalizedRepo,
            room_id: roomId,
            stdout_sha256: stdoutSha256,
            target_paths: sortedPaths,
            task_id: taskId,
          }),
        )
      : null;

  const row: WorktreeRow = {
    id: worktreeId,
    org_id: actor.orgId,
    room_id: roomId,
    task_id: taskId,
    artifact_id: artifactId,
    employee_id: employeeId,
    repo_slug: normalizedRepo,
    branch_name: branchName,
    base_sha: baseSha,
    target_paths_json: JSON.stringify(sortedPaths),
    command: trimmedCommand,
    network_policy: "isolated_no_internet",
    adapter: execResult.adapter,
    plan_tier: planTier,
    lease_status: leaseCheck.leaseStatus,
    status: execResult.status,
    exit_code: execResult.exit_code,
    stdout_log: execResult.stdout_log,
    duration_ms: execResult.duration_ms,
    verified_receipt_sha256: verifiedReceiptSha256,
    parent_worktree_id: null,
    triggered_by_type: actor.actorType,
    triggered_by_id: actor.actorId,
    created_at: createdAt,
  };

  await env.DB.prepare(
    `INSERT INTO v9_cloud_worktrees (
       id, org_id, room_id, task_id, artifact_id, employee_id,
       repo_slug, branch_name, base_sha, target_paths_json, command,
       network_policy, adapter, plan_tier, lease_status, status,
       exit_code, stdout_log, duration_ms, verified_receipt_sha256,
       parent_worktree_id, triggered_by_type, triggered_by_id, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      row.id,
      row.org_id,
      row.room_id,
      row.task_id,
      row.artifact_id,
      row.employee_id,
      row.repo_slug,
      row.branch_name,
      row.base_sha,
      row.target_paths_json,
      row.command,
      row.network_policy,
      row.adapter,
      row.plan_tier,
      row.lease_status,
      row.status,
      row.exit_code,
      row.stdout_log,
      row.duration_ms,
      row.verified_receipt_sha256,
      row.parent_worktree_id,
      row.triggered_by_type,
      row.triggered_by_id,
      row.created_at,
    )
    .run();

  await recordRoomActivity(env.DB, roomCheck.roomActor, `worktree.run.${row.status}`, worktreeId);
  const serialized = serializeWorktreeRow(row);
  if (row.status === "denied") {
    return {
      ok: false,
      status: 403,
      code: "SANDBOX_COMMAND_DENIED",
      message: "Sandbox command was denied by security policy.",
      extra: { worktree: serialized, sandbox_verified: false },
    };
  }
  return {
    ok: true,
    status: 201,
    data: { worktree: serialized, sandbox_verified: Boolean(verifiedReceiptSha256) },
  };
}

export async function v10WorktreeLogs(
  env: Env,
  actor: V10ActorContext,
  roomId: string,
  worktreeId: string,
): Promise<V10OperationResult<Record<string, unknown>>> {
  const roomCheck = await resolveRoomMembershipForV10(env, actor, roomId, false);
  if (!roomCheck.ok) return roomCheck;
  if (!WORKTREE_ID_RE.test(worktreeId)) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Cloud worktree was not found." };
  }
  const row = await env.DB.prepare(
    `SELECT * FROM v9_cloud_worktrees WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
  )
    .bind(worktreeId, actor.orgId, roomId)
    .first<WorktreeRow>();
  if (!row) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Cloud worktree was not found." };
  }
  if (actor.dpopBinding && row.task_id && row.task_id !== actor.dpopBinding.taskId) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "DPoP token is strictly scoped to its bound task.",
    };
  }
  return {
    ok: true,
    data: {
      worktree_id: row.id,
      room_id: row.room_id,
      task_id: row.task_id,
      status: row.status,
      exit_code: row.exit_code,
      network_policy: row.network_policy,
      adapter: row.adapter,
      stdout_log: row.stdout_log,
      verified_receipt_sha256: row.verified_receipt_sha256,
      sandbox_verified: Boolean(row.verified_receipt_sha256),
      created_at: row.created_at,
    },
  };
}

// --- 3.2. Ephemeral DPoP Task Token Exchange ---

export async function v10TaskTokenExchange(
  env: Env,
  actor: V10ActorContext,
  taskId: string,
  body: Record<string, unknown>,
  dpopCtx?: { dpopHeader?: string | null; method?: string; url?: string },
): Promise<V10OperationResult<Record<string, unknown>>> {
  if (!isId(taskId, "task")) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Task was not found." };
  }
  if (actor.dpopBinding) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "DPoP ephemeral task tokens cannot exchange or self-refresh ephemeral credentials.",
    };
  }

  const taskRow = await env.DB.prepare(
    `SELECT id, org_id, room_id, assignee_id, state, creator_type, creator_id
     FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
  )
    .bind(actor.orgId, taskId)
    .first<{
      id: string;
      org_id: string;
      room_id: string | null;
      assignee_id: string | null;
      state: string;
      creator_type: string;
      creator_id: string;
    }>();
  if (!taskRow || !taskRow.room_id || !isId(taskRow.room_id, "room")) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Task was not found." };
  }
  if (TERMINAL_TASK_STATES.has(taskRow.state)) {
    return {
      ok: false,
      status: 409,
      code: "TASK_NOT_ACTIVE",
      message: `Cannot exchange ephemeral token for task in terminal state '${taskRow.state}'.`,
    };
  }

  const roomCheck = await resolveRoomMembershipForV10(env, actor, taskRow.room_id, false);
  if (!roomCheck.ok) return roomCheck;

  const employeeId =
    typeof body.employee_id === "string" && body.employee_id.trim().length > 0
      ? body.employee_id.trim()
      : actor.actorType === "employee"
        ? actor.actorId
        : (taskRow.assignee_id ?? "");
  if (!isId(employeeId, "emp")) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "Valid assigned employee_id is required.",
    };
  }
  if (actor.actorType === "employee" && employeeId !== actor.actorId) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "Employees can only mint ephemeral tokens for themselves.",
    };
  }
  if (taskRow.assignee_id !== employeeId) {
    return {
      ok: false,
      status: 409,
      code: "TASK_ASSIGNEE_MISMATCH",
      message: "Target employee_id must be actively assigned to the task.",
    };
  }

  const rawTtl = body.ttl_seconds === undefined ? DEFAULT_EPHEMERAL_TTL_SEC : body.ttl_seconds;
  if (
    typeof rawTtl !== "number" ||
    !Number.isSafeInteger(rawTtl) ||
    rawTtl < MIN_EPHEMERAL_TTL_SEC ||
    rawTtl > MAX_EPHEMERAL_TTL_SEC
  ) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_TTL",
      message: `ttl_seconds must be an integer between ${MIN_EPHEMERAL_TTL_SEC} and ${MAX_EPHEMERAL_TTL_SEC}.`,
    };
  }

  const rawScopes = body.scopes ?? body.requested_scopes;
  if (!Array.isArray(rawScopes) || rawScopes.length < 1 || rawScopes.length > 32) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "scopes must be a non-empty array of 1..32 capability scopes.",
    };
  }
  const requestedScopes: string[] = [];
  for (const s of rawScopes) {
    if (typeof s !== "string") {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "Each scope must be a string.",
      };
    }
    const trimmed = s.trim();
    if (!isPermissionCode(trimmed) && !SCOPE_TOKEN_RE.test(trimmed)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: `Invalid scope '${trimmed}'.`,
      };
    }
    if (!requestedScopes.includes(trimmed)) requestedScopes.push(trimmed);
  }

  const suppliedJkt = typeof body.dpop_jkt === "string" ? body.dpop_jkt.trim() : "";
  if (suppliedJkt && !JWK_THUMBPRINT_B64URL_RE.test(suppliedJkt)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "dpop_jkt must be a 43-character base64url RFC 7638 thumbprint.",
    };
  }

  let dpopJkt: string;
  if (
    dpopCtx?.dpopHeader &&
    dpopCtx.dpopHeader.trim().length > 0 &&
    dpopCtx.method &&
    dpopCtx.url
  ) {
    const proof = await verifyDpopProofJwt({
      dpopJwt: dpopCtx.dpopHeader,
      expectedMethod: dpopCtx.method,
      expectedUrl: dpopCtx.url,
      expectedJkt: suppliedJkt || undefined,
      db: env.DB,
      orgId: actor.orgId,
    });
    if (!proof.ok) {
      return { ok: false, status: proof.status, code: proof.code, message: proof.message };
    }
    dpopJkt = proof.jkt;
  } else if (isPlainObject(body.dpop_jwk)) {
    try {
      const computed = await computeEcP256JwkThumbprintB64Url(
        body.dpop_jwk as { crv: string; kty: string; x: string; y: string; d?: unknown },
      );
      if (suppliedJkt && !sameSecret(computed, suppliedJkt)) {
        return {
          ok: false,
          status: 401,
          code: "DPOP_JKT_MISMATCH",
          message: "Supplied dpop_jkt does not match dpop_jwk thumbprint.",
        };
      }
      dpopJkt = computed;
    } catch {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "dpop_jwk must be a valid public EC P-256 JWK without private fields.",
      };
    }
  } else if (suppliedJkt) {
    dpopJkt = suppliedJkt;
  } else {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "Either a DPoP proof header, dpop_jkt, or public dpop_jwk is required.",
    };
  }

  const approvalId =
    typeof body.approval_id === "string" && body.approval_id.trim().length > 0
      ? body.approval_id.trim()
      : null;
  const mintNowIso = new Date().toISOString();

  const [
    empRoomRow,
    empDesc,
    orgRow,
    sandboxRow,
    abacPoliciesRes,
    departmentsRes,
    roomDeptRow,
    hitlApprovalRow,
  ] = await Promise.all([
    env.DB.prepare(
      `SELECT e.status AS emp_status,
              EXISTS(
                SELECT 1 FROM room_memberships m
                WHERE m.org_id = e.org_id AND m.room_id = ? AND m.employee_id = e.id AND m.status = 'active'
              ) AS room_joined,
              (SELECT rr.role FROM room_roles rr
               WHERE rr.org_id = e.org_id AND rr.room_id = ? AND rr.actor_type = 'employee' AND rr.actor_id = e.id
               LIMIT 1) AS emp_room_role
       FROM employees e WHERE e.org_id = ? AND e.id = ? LIMIT 1`,
    )
      .bind(taskRow.room_id, taskRow.room_id, actor.orgId, employeeId)
      .first<{ emp_status: string; room_joined: number; emp_room_role: string | null }>(),
    env.ORGANIZATION.getByName(`org:${actor.orgId}`).describeActor({
      orgId: actor.orgId,
      actorType: "employee",
      actorId: employeeId,
    }),
    env.DB.prepare(`SELECT created_by_user_id FROM organizations WHERE id = ? LIMIT 1`)
      .bind(actor.orgId)
      .first<{ created_by_user_id: string }>(),
    env.DB.prepare(
      `SELECT * FROM v9_agent_capability_sandboxes
       WHERE org_id = ? AND employee_id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, employeeId)
      .first<V9AgentCapabilitySandboxRow>()
      .catch(() => null),
    env.DB.prepare(
      `SELECT * FROM v9_abac_policies
       WHERE org_id = ? AND enforcement_mode IN ('ENFORCE', 'SHADOW_ENFORCE')`,
    )
      .bind(actor.orgId)
      .all<V9AbacPolicyRow>()
      .catch(() => ({ results: [] as V9AbacPolicyRow[] })),
    env.DB.prepare(`SELECT id, parent_department_id FROM departments WHERE org_id = ?`)
      .bind(actor.orgId)
      .all<{ id: string; parent_department_id: string | null }>()
      .catch(() => ({
        results: [] as Array<{ id: string; parent_department_id: string | null }>,
      })),
    env.DB.prepare(`SELECT id, department_id FROM rooms WHERE org_id = ? AND id = ? LIMIT 1`)
      .bind(actor.orgId, taskRow.room_id)
      .first<{ id: string; department_id: string | null }>()
      .catch(() => null),
    approvalId
      ? env.DB.prepare(
          `SELECT id FROM risky_action_approvals
           WHERE id = ? AND org_id = ? AND room_id = ?
             AND status = 'approved' AND expires_at > ?
           UNION ALL
           SELECT id FROM room_approvals
           WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'approved'
           UNION ALL
           SELECT id FROM approvals
           WHERE id = ? AND org_id = ? AND decision = 'PASS'
           LIMIT 1`,
        )
          .bind(
            approvalId,
            actor.orgId,
            taskRow.room_id,
            mintNowIso,
            approvalId,
            actor.orgId,
            taskRow.room_id,
            approvalId,
            actor.orgId,
          )
          .first<{ id: string }>()
          .catch(() => null)
      : Promise.resolve(null),
  ]);

  if (!empRoomRow || empRoomRow.emp_status !== "active" || !empRoomRow.room_joined) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "Assigned employee must be active and joined to the room.",
    };
  }
  if (empDesc.decision !== "ALLOW" || !orgRow) {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "Employee not authorized." };
  }

  const empPerms = new Set<string>(empDesc.permissions);
  const isReadonly = empRoomRow.emp_room_role === "agent_readonly";
  const normalizedSandbox: V9AgentCapabilitySandboxRow | null = sandboxRow
    ? {
        ...sandboxRow,
        allowed_mcp_tools_json: JSON.stringify(
          Array.from(
            new Set(
              parseJsonStringArray(sandboxRow.allowed_mcp_tools_json).flatMap((pat) => {
                const trimmed = pat.trim();
                if (!trimmed) return [];
                if (trimmed.startsWith("mcp:")) return [trimmed, trimmed.slice(4)];
                if (trimmed.startsWith("tool:")) return [trimmed, trimmed.slice(5)];
                return [trimmed];
              }),
            ),
          ),
        ),
      }
    : null;

  const compiledAbacSet = compileAbacPolicySet({
    policies: abacPoliciesRes.results ?? [],
    sandboxes: normalizedSandbox ? [normalizedSandbox] : [],
    departments: departmentsRes.results ?? [],
    rooms: roomDeptRow ? [roomDeptRow] : [],
    defaultPolicyEnforcementMode: "SHADOW_ENFORCE",
  });
  const abacDefaultEffect: AbacDefaultEffect =
    body.strict_default_deny === true ? "DEFAULT_DENY" : "RBAC_FALLBACK";
  const hitlApproved = Boolean(hitlApprovalRow);

  const isCallerScopeAllowed = (scope: string): boolean => {
    if (isPermissionCode(scope)) {
      return actor.permissions.has(scope);
    }
    if (scope.startsWith("mcp:") || scope.startsWith("tool:")) {
      return (
        actor.permissions.has(scope) ||
        actor.permissions.has("room.message.send") ||
        actor.permissions.has("task.assign") ||
        actor.permissions.has("task.accept")
      );
    }
    return false;
  };

  const isAbacSandboxAllowed = (scope: string): boolean => {
    const isMcpOrToolScope = scope.startsWith("mcp:") || scope.startsWith("tool:");
    const toolName = isMcpOrToolScope ? scope.slice(scope.indexOf(":") + 1) : null;

    if (isMcpOrToolScope) {
      if (!empPerms.has("room.message.send") && !empPerms.has("task.accept")) {
        return false;
      }
    } else if (!empPerms.has(scope)) {
      return false;
    }

    const scopeDecision = evaluateAbacDecision({
      orgId: actor.orgId,
      actorType: "employee",
      actorId: employeeId,
      action: scope,
      roomId: taskRow.room_id,
      mcpTool: toolName,
      delegateToAgent: DELEGATION_SCOPES.has(scope),
      hitlApproved,
      defaultEffect: abacDefaultEffect,
      attributes: {
        task_id: taskId,
        room_id: taskRow.room_id,
      },
      compiledSet: compiledAbacSet,
    });
    if (!scopeDecision.allowed) {
      return false;
    }

    if (isMcpOrToolScope) {
      const invokeDecision = evaluateAbacDecision({
        orgId: actor.orgId,
        actorType: "employee",
        actorId: employeeId,
        action: "mcp.invoke",
        roomId: taskRow.room_id,
        mcpTool: toolName,
        delegateToAgent: false,
        hitlApproved,
        defaultEffect: "RBAC_FALLBACK",
        attributes: {
          task_id: taskId,
          room_id: taskRow.room_id,
        },
        compiledSet: compiledAbacSet,
      });
      if (!invokeDecision.allowed) {
        return false;
      }
    }

    return true;
  };

  const attenuatedScopes = requestedScopes.filter((scope) => {
    if (!isCallerScopeAllowed(scope)) return false;
    if (isReadonly && !READONLY_SCOPES.has(scope)) return false;
    return isAbacSandboxAllowed(scope);
  });

  if (attenuatedScopes.length === 0) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "No requested scopes remain after least-privilege attenuation.",
    };
  }

  const nowIso = new Date().toISOString();
  const collectedGlobs = new Set<string>();
  try {
    const doLeases = await env.TASK.getByName(`tasks:${actor.orgId}`).listLeases({
      orgId: actor.orgId,
      employeeId,
      roomId: taskRow.room_id,
      onlyMine: true,
    });
    if (doLeases.decision === "ALLOW") {
      for (const lease of doLeases.leases) {
        if (
          lease.taskId === taskId &&
          lease.employeeId === employeeId &&
          lease.status === "active"
        ) {
          for (const g of lease.paths) {
            if (typeof g === "string" && g.trim()) collectedGlobs.add(g.trim());
          }
        }
      }
    }
  } catch {
    // Fallback to D1 leases projection below.
  }
  if (collectedGlobs.size === 0) {
    const d1Leases = await env.DB.prepare(
      `SELECT paths_json FROM leases
       WHERE org_id = ? AND task_id = ? AND employee_id = ? AND status = 'active' AND expires_at > ?`,
    )
      .bind(actor.orgId, taskId, employeeId, nowIso)
      .all<{ paths_json: string }>()
      .catch(() => ({ results: [] as Array<{ paths_json: string }> }));
    for (const r of d1Leases.results ?? []) {
      for (const g of parseJsonStringArray(r.paths_json)) {
        if (g.trim()) collectedGlobs.add(g.trim());
      }
    }
  }

  let issuedByUserId = actor.actorType === "human" ? actor.actorId : orgRow.created_by_user_id;
  if (actor.actorType === "employee") {
    if (actor.tokenId) {
      const tokCreator = await env.DB.prepare(
        `SELECT created_by_user_id FROM gateway_tokens WHERE id = ? AND org_id = ? LIMIT 1`,
      )
        .bind(actor.tokenId, actor.orgId)
        .first<{ created_by_user_id: string | null }>()
        .catch(() => null);
      if (tokCreator?.created_by_user_id) {
        issuedByUserId = tokCreator.created_by_user_id;
      }
    } else if (taskRow.creator_type === "human" && isId(taskRow.creator_id, "usr")) {
      issuedByUserId = taskRow.creator_id;
    }
  }

  const leaseGlobs = Array.from(collectedGlobs).sort();
  const rawToken = `kmr_ett_${randomHex(24)}`;
  const tokenSha256 = await sha256Hex(rawToken);
  const tokenId = `ett_${randomHex(16)}`;
  const createdMs = Date.now();
  const createdAt = new Date(createdMs).toISOString();
  const expiresAt = new Date(createdMs + rawTtl * 1000).toISOString();

  await env.DB.prepare(
    `INSERT INTO v9_ephemeral_task_tokens (
       id, org_id, room_id, task_id, employee_id, issued_by_user_id,
       token_sha256, dpop_jkt, attenuated_scopes_json, lease_globs_json,
       status, expires_at, created_at, revoked_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
  )
    .bind(
      tokenId,
      actor.orgId,
      taskRow.room_id,
      taskId,
      employeeId,
      issuedByUserId,
      tokenSha256,
      dpopJkt,
      JSON.stringify(attenuatedScopes),
      JSON.stringify(leaseGlobs),
      expiresAt,
      createdAt,
    )
    .run();

  await recordSensitiveAuditIfEnabled(env, {
    orgId: actor.orgId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    category: "token.issue",
    action: "v10.dpop.ephemeral_token.exchanged",
    targetType: "v9_ephemeral_task_token",
    targetId: tokenId,
    metadata: {
      room_id: taskRow.room_id,
      task_id: taskId,
      employee_id: employeeId,
      dpop_jkt: dpopJkt,
      attenuated_scopes: attenuatedScopes,
      lease_globs: leaseGlobs,
      ttl_seconds: rawTtl,
    },
  });

  return {
    ok: true,
    status: 201,
    data: {
      token_id: tokenId,
      token: rawToken,
      token_type: "DPoP",
      org_id: actor.orgId,
      room_id: taskRow.room_id,
      task_id: taskId,
      employee_id: employeeId,
      dpop_jkt: dpopJkt,
      attenuated_scopes: attenuatedScopes,
      lease_globs: leaseGlobs,
      ttl_seconds: rawTtl,
      expires_at: expiresAt,
      created_at: createdAt,
    },
  };
}

// --- 3.3. Unified Elicitations (v9_agent_elicitations + mcp_elicitations fallback) ---

export async function v10GetElicitation(
  env: Env,
  actor: V10ActorContext,
  roomId: string,
  elicitationId: string,
): Promise<V10OperationResult<{ elicitation: Record<string, unknown> } & Record<string, unknown>>> {
  const roomCheck = await resolveRoomMembershipForV10(env, actor, roomId, false);
  if (!roomCheck.ok) return roomCheck;

  const trimmedId = elicitationId.trim();
  if (!trimmedId || trimmedId.length > 80) {
    return { ok: false, status: 400, code: "INVALID_INPUT", message: "Invalid elicitation_id." };
  }

  const nowIso = new Date().toISOString();
  const v9Row = await env.DB.prepare(
    `SELECT id, org_id, room_id, employee_id, task_id, question, options_json,
            allow_free_text, status, request_seq, response_seq,
            selected_option_id, response_text, responded_by_user_id,
            created_at, responded_at, expires_at
     FROM v9_agent_elicitations
     WHERE id = ? AND org_id = ? AND room_id = ?
     LIMIT 1`,
  )
    .bind(trimmedId, actor.orgId, roomId)
    .first<V9AgentElicitationRow>();

  if (v9Row) {
    if (actor.dpopBinding && v9Row.task_id && v9Row.task_id !== actor.dpopBinding.taskId) {
      return {
        ok: false,
        status: 403,
        code: "SCOPE_ATTENUATED_DENIED",
        message: "DPoP token is strictly scoped to its bound task.",
      };
    }
    let options: unknown[] = [];
    try {
      const parsed: unknown = JSON.parse(v9Row.options_json);
      if (Array.isArray(parsed)) options = parsed;
    } catch {
      options = [];
    }
    const effectiveStatus =
      v9Row.status === "pending" && v9Row.expires_at <= nowIso ? "expired" : v9Row.status;
    const serialized: SerializedAgentElicitation & { source: "v9_agent_elicitations" } = {
      id: v9Row.id,
      elicitation_id: v9Row.id,
      org_id: v9Row.org_id,
      room_id: v9Row.room_id,
      employee_id: v9Row.employee_id,
      task_id: v9Row.task_id,
      question: v9Row.question,
      options: options as SerializedAgentElicitation["options"],
      allow_free_text: v9Row.allow_free_text === 1,
      status: effectiveStatus,
      request_seq: v9Row.request_seq,
      response_seq: v9Row.response_seq,
      selected_option_id: v9Row.selected_option_id,
      response_text: v9Row.response_text,
      responded_by_user_id: v9Row.responded_by_user_id,
      created_at: v9Row.created_at,
      responded_at: v9Row.responded_at,
      expires_at: v9Row.expires_at,
      source: "v9_agent_elicitations",
    };
    const serializedRecord: Record<string, unknown> = { ...serialized };
    return { ok: true, data: { ...serializedRecord, elicitation: serializedRecord } };
  }

  // Safe fallback to legacy W2 mcp_elicitations table
  const legacyRow = await env.DB.prepare(
    `SELECT id, org_id, room_id, employee_id, prompt, schema_json, status,
            response_json, responded_by, created_at, responded_at
     FROM mcp_elicitations
     WHERE id = ? AND org_id = ? AND room_id = ?
     LIMIT 1`,
  )
    .bind(trimmedId, actor.orgId, roomId)
    .first<{
      id: string;
      org_id: string;
      room_id: string;
      employee_id: string;
      prompt: string;
      schema_json: string;
      status: string;
      response_json: string | null;
      responded_by: string | null;
      created_at: string;
      responded_at: string | null;
    }>()
    .catch(() => null);

  if (!legacyRow) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Elicitation was not found." };
  }

  const parsedResponse = legacyRow.response_json
    ? parseJsonObjectSafe(legacyRow.response_json)
    : null;
  const legacySerialized: Record<string, unknown> = {
    id: legacyRow.id,
    elicitation_id: legacyRow.id,
    org_id: legacyRow.org_id,
    room_id: legacyRow.room_id,
    employee_id: legacyRow.employee_id,
    task_id: null,
    question: legacyRow.prompt,
    prompt: legacyRow.prompt,
    schema: parseJsonObjectSafe(legacyRow.schema_json),
    options: [],
    allow_free_text: true,
    status: legacyRow.status,
    response: parsedResponse,
    response_text:
      parsedResponse && typeof parsedResponse.text === "string"
        ? parsedResponse.text
        : legacyRow.response_json,
    responded_by_user_id: legacyRow.responded_by,
    responded_by: legacyRow.responded_by,
    created_at: legacyRow.created_at,
    responded_at: legacyRow.responded_at,
    source: "mcp_elicitations",
  };
  return { ok: true, data: { ...legacySerialized, elicitation: legacySerialized } };
}

// --- 3.4. OTel GenAI Traces & Rubric Eval Suites/Runs ---

interface SpanRow {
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
  attributes_json: string;
}

export async function v10TraceEmitSpans(
  env: Env,
  actor: V10ActorContext,
  roomId: string,
  body: Record<string, unknown>,
  traceparentHeader?: string,
): Promise<V10OperationResult<{ ok: true; trace_id: string; ingested_count: number }>> {
  const roomCheck = await resolveRoomMembershipForV10(env, actor, roomId, true);
  if (!roomCheck.ok) return roomCheck;

  const traceparent = parseW3cTraceparent(traceparentHeader);
  let candidateTraceId: string | null = null;
  if (typeof body.trace_id === "string" && body.trace_id.trim()) {
    candidateTraceId = body.trace_id.trim();
  } else if (traceparent) {
    candidateTraceId = traceparent.traceId;
  } else if (Array.isArray(body.spans) && body.spans.length > 0 && isPlainObject(body.spans[0])) {
    const firstTrace = body.spans[0].trace_id;
    if (typeof firstTrace === "string" && firstTrace.trim()) {
      candidateTraceId = firstTrace.trim();
    }
  }
  if (!candidateTraceId || !TRACE_ID_RE.test(candidateTraceId)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "trace_id matching ^[A-Za-z0-9_-]{8,64}$ is required.",
    };
  }
  const traceId = candidateTraceId;

  const rawItems =
    body.spans !== undefined
      ? Array.isArray(body.spans) &&
        body.spans.length >= 1 &&
        body.spans.length <= MAX_SPANS_PER_BATCH
        ? body.spans
        : null
      : [body];
  if (!rawItems) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: `spans must be a non-empty array of 1..${MAX_SPANS_PER_BATCH} objects.`,
    };
  }

  const parsedSpans: Array<{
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
  }> = [];

  for (const item of rawItems) {
    if (!isPlainObject(item)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "Each span must be an object.",
      };
    }
    const rawSpanId =
      typeof item.span_id === "string" && item.span_id.trim()
        ? item.span_id.trim()
        : rawItems.length === 1 && traceparent
          ? traceparent.spanId
          : `sp_${randomHex(8)}`;
    if (!SPAN_ID_RE.test(rawSpanId)) {
      return { ok: false, status: 400, code: "INVALID_INPUT", message: "Invalid span_id format." };
    }
    const rawParent =
      typeof item.parent_span_id === "string" && item.parent_span_id.trim()
        ? item.parent_span_id.trim()
        : null;
    if (rawParent && !SPAN_ID_RE.test(rawParent)) {
      return { ok: false, status: 400, code: "INVALID_INPUT", message: "Invalid parent_span_id." };
    }
    const name = typeof item.name === "string" ? redactSecrets(item.name.trim()).slice(0, 160) : "";
    if (!name) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "Each span requires a name.",
      };
    }
    const operation =
      typeof item.operation === "string" && item.operation.trim()
        ? redactSecrets(item.operation.trim()).slice(0, 80)
        : "chat";
    const model =
      typeof item.model === "string" && item.model.trim()
        ? redactSecrets(item.model.trim()).slice(0, 120)
        : "unknown";
    const startOffsetMs =
      typeof item.start_offset_ms === "number" &&
      Number.isSafeInteger(item.start_offset_ms) &&
      item.start_offset_ms >= 0
        ? item.start_offset_ms
        : 0;
    const durationMs =
      typeof item.duration_ms === "number" &&
      Number.isSafeInteger(item.duration_ms) &&
      item.duration_ms >= 1
        ? item.duration_ms
        : 1;
    const inputTokens =
      typeof item.input_tokens === "number" &&
      Number.isSafeInteger(item.input_tokens) &&
      item.input_tokens >= 0
        ? item.input_tokens
        : 0;
    const outputTokens =
      typeof item.output_tokens === "number" &&
      Number.isSafeInteger(item.output_tokens) &&
      item.output_tokens >= 0
        ? item.output_tokens
        : 0;
    let costMicrocents =
      typeof item.cost_microcents === "number" &&
      Number.isSafeInteger(item.cost_microcents) &&
      item.cost_microcents >= 0
        ? item.cost_microcents
        : 0;
    if (costMicrocents === 0 && (inputTokens > 0 || outputTokens > 0)) {
      const pricing = getDefaultPricingByModel().get(model);
      if (pricing) {
        costMicrocents = calculateModelCostMicrocents(pricing, inputTokens, outputTokens);
      }
    }
    const status: OTelSpanStatus =
      item.status === "error" || item.status === "hitl_paused" ? item.status : "ok";
    const attributes: Record<string, OTelAttributeValue> = {};
    if (isPlainObject(item.attributes)) {
      for (const [k, v] of Object.entries(item.attributes).slice(0, MAX_SPAN_ATTRIBUTES)) {
        const cleanK = redactSecrets(k).slice(0, 120);
        if (typeof v === "string") attributes[cleanK] = redactSecrets(v).slice(0, 4096);
        else if (typeof v === "boolean") attributes[cleanK] = v;
        else if (typeof v === "number" && Number.isFinite(v)) attributes[cleanK] = v;
      }
    }
    parsedSpans.push({
      span_id: rawSpanId,
      parent_span_id: rawParent,
      name,
      operation,
      model,
      start_offset_ms: startOffsetMs,
      duration_ms: durationMs,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cost_microcents: costMicrocents,
      status,
      attributes,
    });
  }

  const conflict = await env.DB.prepare(
    `SELECT room_id FROM v9_otel_genai_spans WHERE org_id = ? AND trace_id = ? AND room_id != ? LIMIT 1`,
  )
    .bind(actor.orgId, traceId, roomId)
    .first<{ room_id: string }>();
  if (conflict) {
    return {
      ok: false,
      status: 409,
      code: "TRACE_ROOM_CONFLICT",
      message: "trace_id is already bound to a different room in this organization.",
    };
  }

  const dedup = new Map(parsedSpans.map((s) => [s.span_id, s]));
  const ordered = buildCycleSafeFlamegraphSpans(Array.from(dedup.values()));
  const depthBySpan = new Map(ordered.map((s) => [s.span_id, s.depth]));
  const nowIso = new Date().toISOString();

  await env.DB.batch(
    parsedSpans.map((span) =>
      env.DB.prepare(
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
        `spn_${randomHex(16)}`,
        actor.orgId,
        roomId,
        traceId,
        span.span_id,
        span.parent_span_id,
        depthBySpan.get(span.span_id) ?? 0,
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
    ),
  );

  await recordRoomActivity(env.DB, roomCheck.roomActor, "v9.otel.spans.ingested", traceId);
  return {
    ok: true,
    status: 201,
    data: { ok: true, trace_id: traceId, ingested_count: parsedSpans.length },
  };
}

export async function v10TraceFlamegraph(
  env: Env,
  actor: V10ActorContext,
  roomId: string,
  traceId: string,
): Promise<V10OperationResult<OTelTraceFlamegraph>> {
  const roomCheck = await resolveRoomMembershipForV10(env, actor, roomId, false);
  if (!roomCheck.ok) return roomCheck;
  if (!TRACE_ID_RE.test(traceId)) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Trace was not found." };
  }
  const rowsRes = await env.DB.prepare(
    `SELECT span_id, parent_span_id, name, operation, model, start_offset_ms, duration_ms,
            input_tokens, output_tokens, cost_microcents, status, attributes_json
     FROM v9_otel_genai_spans
     WHERE org_id = ? AND room_id = ? AND trace_id = ?
     ORDER BY start_offset_ms ASC, span_id ASC
     LIMIT 2000`,
  )
    .bind(actor.orgId, roomId, traceId)
    .all<SpanRow>();
  const rows = rowsRes.results ?? [];
  if (rows.length === 0) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Trace was not found." };
  }
  const spans = buildCycleSafeFlamegraphSpans(
    rows.map((r) => {
      const rawAttrs = parseJsonObjectSafe(r.attributes_json);
      const attrs: Record<string, OTelAttributeValue> = {};
      for (const [k, v] of Object.entries(rawAttrs)) {
        if (
          typeof v === "string" ||
          typeof v === "boolean" ||
          (typeof v === "number" && Number.isFinite(v))
        ) {
          attrs[k] = v;
        }
      }
      return {
        span_id: r.span_id,
        parent_span_id: r.parent_span_id,
        name: r.name,
        operation: r.operation,
        model: r.model,
        start_offset_ms: r.start_offset_ms,
        duration_ms: r.duration_ms,
        input_tokens: r.input_tokens,
        output_tokens: r.output_tokens,
        cost_microcents: r.cost_microcents,
        status: r.status,
        attributes: attrs,
      };
    }),
  );
  let totalDurationMs = 1;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostMicrocents = 0;
  for (const s of spans) {
    totalDurationMs = Math.max(totalDurationMs, s.start_offset_ms + s.duration_ms);
    totalInputTokens += s.input_tokens;
    totalOutputTokens += s.output_tokens;
    totalCostMicrocents += s.cost_microcents;
  }
  return {
    ok: true,
    data: {
      trace_id: traceId,
      room_id: roomId,
      total_duration_ms: totalDurationMs,
      total_input_tokens: totalInputTokens,
      total_output_tokens: totalOutputTokens,
      total_cost_microcents: totalCostMicrocents,
      spans,
    },
  };
}

interface EvalSuiteRow {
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

interface EvalRunRow {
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

function parseCriteriaSafe(raw: string): RubricCriterion[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const out: RubricCriterion[] = [];
      for (const item of parsed) {
        if (
          isPlainObject(item) &&
          typeof item.id === "string" &&
          typeof item.kind === "string" &&
          RUBRIC_CRITERION_KIND_SET.has(item.kind) &&
          typeof item.weight === "number" &&
          Number.isFinite(item.weight) &&
          item.weight > 0
        ) {
          out.push({
            id: item.id,
            kind: item.kind as RubricCriterionKind,
            weight: item.weight,
            ...(isPlainObject(item.params) ? { params: item.params } : {}),
          });
        }
      }
      if (out.length > 0) return out;
    }
  } catch {
    // fallback below
  }
  return [...DEFAULT_ZERO_TRUST_RUBRIC_CRITERIA];
}

function serializeEvalRun(row: EvalRunRow): RubricEvalRecord {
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

function serializeEvalSuite(row: EvalSuiteRow): SerializedRubricEvalSuite {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    rubric_name: row.rubric_name,
    threshold: row.threshold,
    judge_model: row.judge_model,
    enforce_gate: row.enforce_gate === 1,
    criteria: parseCriteriaSafe(row.criteria_json),
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function v10EvalList(
  env: Env,
  actor: V10ActorContext,
  roomId: string,
  limit = 50,
): Promise<
  V10OperationResult<{
    evals: RubricEvalRecord[];
    suites: SerializedRubricEvalSuite[];
    items: RubricEvalRecord[];
  }>
> {
  const roomCheck = await resolveRoomMembershipForV10(env, actor, roomId, false);
  if (!roomCheck.ok) return roomCheck;
  const bounded = Math.min(100, Math.max(1, Math.floor(limit)));
  const [runsRes, suitesRes] = await Promise.all([
    env.DB.prepare(
      `SELECT id, org_id, room_id, suite_id, rubric_name, score, threshold,
              passed, judge_model, target_ref, rationale, details_json, evaluated_at
       FROM v9_rubric_eval_runs
       WHERE org_id = ? AND room_id = ?
       ORDER BY evaluated_at DESC, rowid DESC
       LIMIT ?`,
    )
      .bind(actor.orgId, roomId, bounded)
      .all<EvalRunRow>(),
    env.DB.prepare(
      `SELECT id, org_id, room_id, rubric_name, threshold, judge_model,
              criteria_json, enforce_gate, created_by, created_at, updated_at
       FROM v9_rubric_eval_suites
       WHERE org_id = ? AND room_id = ?
       ORDER BY updated_at DESC, id ASC
       LIMIT ?`,
    )
      .bind(actor.orgId, roomId, bounded)
      .all<EvalSuiteRow>(),
  ]);
  const evals = (runsRes.results ?? []).map(serializeEvalRun);
  const suites = (suitesRes.results ?? []).map(serializeEvalSuite);
  return { ok: true, data: { evals, suites, items: evals } };
}

export async function v10EvalCreateSuite(
  env: Env,
  actor: V10ActorContext,
  roomId: string,
  body: Record<string, unknown>,
): Promise<V10OperationResult<{ ok: true; suite: SerializedRubricEvalSuite }>> {
  if (actor.dpopBinding) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "DPoP ephemeral task tokens cannot create rubric eval suites.",
    };
  }
  if (actor.actorType !== "human") {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message:
        "Human room owner, approver, or organization owner/admin role is required to create rubric eval suites.",
    };
  }
  let roomActor: RoomActor;
  const roomCheck = await resolveRoomMembershipForV10(env, actor, roomId, true);
  if (roomCheck.ok) {
    const isRoomSuiteManager =
      roomCheck.roomActor.role === "owner" || roomCheck.roomActor.role === "approver";
    if (!isRoomSuiteManager) {
      const orgStatus = await resolveHumanOrgRoleStatus(env, actor.orgId, actor.actorId);
      if (!orgStatus.isOwnerOrAdmin) {
        return {
          ok: false,
          status: 403,
          code: "FORBIDDEN",
          message:
            "Human room owner, approver, or organization owner/admin role is required to create rubric eval suites.",
        };
      }
    }
    roomActor = roomCheck.roomActor;
  } else if (roomCheck.status === 403) {
    if ((await controls(env.DB, actor.orgId, env)).locked) {
      return { ok: false, status: 403, code: "FORBIDDEN", message: "Organization is locked." };
    }
    if (await isOrgAbuseLocked(env.DB, actor.orgId)) {
      return {
        ok: false,
        status: 403,
        code: "ORG_ABUSE_LOCKED",
        message: "Organization billing is locked for abuse.",
      };
    }
    const orgStatus = await resolveHumanOrgRoleStatus(env, actor.orgId, actor.actorId);
    if (!orgStatus.orgExists || !orgStatus.isOwnerOrAdmin) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN",
        message:
          "Human room owner, approver, or organization owner/admin role is required to create rubric eval suites.",
      };
    }
    const roomRow = await env.DB.prepare(
      `SELECT id FROM rooms WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(actor.orgId, roomId)
      .first<{ id: string }>();
    if (!roomRow) {
      return { ok: false, status: 404, code: "NOT_FOUND", message: "Room was not found." };
    }
    const w7 = await enforceW7RoomRbacIfEnabled(
      env,
      actor.orgId,
      actor.actorId,
      roomId,
      "workflow.approve",
    );
    if (!w7.allow) {
      return {
        ok: false,
        status: 403,
        code: w7.reason,
        message: "W7 role policy forbids creating rubric eval suites in this room.",
      };
    }
    roomActor = {
      orgId: actor.orgId,
      roomId,
      actorType: "human",
      actorId: actor.actorId,
      role: "approver",
    };
  } else {
    return roomCheck;
  }

  const rawName = typeof body.rubric_name === "string" ? body.rubric_name.trim() : "";
  if (rawName.length < 1 || rawName.length > 120) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "rubric_name (1..120 chars) is required.",
    };
  }
  const threshold = body.threshold === undefined ? 85 : body.threshold;
  if (
    typeof threshold !== "number" ||
    !Number.isSafeInteger(threshold) ||
    threshold < 1 ||
    threshold > 100
  ) {
    return { ok: false, status: 400, code: "INVALID_INPUT", message: "threshold must be 1..100." };
  }
  const judgeModel =
    typeof body.judge_model === "string" && body.judge_model.trim()
      ? redactSecrets(body.judge_model.trim()).slice(0, 120)
      : "rubric-judge-v2";
  const enforceGate = body.enforce_gate === undefined ? true : Boolean(body.enforce_gate);

  let criteria: RubricCriterion[] = [...DEFAULT_ZERO_TRUST_RUBRIC_CRITERIA];
  if (body.criteria !== undefined) {
    if (!Array.isArray(body.criteria) || body.criteria.length === 0 || body.criteria.length > 25) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "criteria must be 1..25 valid criteria.",
      };
    }
    const validated: RubricCriterion[] = [];
    for (const item of body.criteria) {
      if (
        !isPlainObject(item) ||
        typeof item.id !== "string" ||
        !CRITERION_ID_RE.test(item.id) ||
        typeof item.kind !== "string" ||
        !RUBRIC_CRITERION_KIND_SET.has(item.kind) ||
        typeof item.weight !== "number" ||
        !Number.isFinite(item.weight) ||
        item.weight <= 0
      ) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          message: "Invalid rubric criterion definition.",
        };
      }
      validated.push({
        id: item.id,
        kind: item.kind as RubricCriterionKind,
        weight: item.weight,
        ...(isPlainObject(item.params) ? { params: item.params } : {}),
      });
    }
    criteria = validated;
  }

  const suiteId = `res_${randomHex(16)}`;
  const nowIso = new Date().toISOString();
  const cleanName = redactSecrets(rawName);
  const criteriaJson = redactSecrets(JSON.stringify(criteria));
  await env.DB.prepare(
    `INSERT INTO v9_rubric_eval_suites (
       id, org_id, room_id, rubric_name, threshold, judge_model,
       criteria_json, enforce_gate, created_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      suiteId,
      actor.orgId,
      roomId,
      cleanName,
      threshold,
      judgeModel,
      criteriaJson,
      enforceGate ? 1 : 0,
      actor.actorId,
      nowIso,
      nowIso,
    )
    .run();

  await recordRoomActivity(env.DB, roomActor, "v9.eval.suite.created", suiteId);
  return {
    ok: true,
    status: 201,
    data: {
      ok: true,
      suite: serializeEvalSuite({
        id: suiteId,
        org_id: actor.orgId,
        room_id: roomId,
        rubric_name: cleanName,
        threshold,
        judge_model: judgeModel,
        criteria_json: criteriaJson,
        enforce_gate: enforceGate ? 1 : 0,
        created_by: actor.actorId,
        created_at: nowIso,
        updated_at: nowIso,
      }),
    },
  };
}

export async function v10EvalRun(
  env: Env,
  actor: V10ActorContext,
  roomId: string,
  body: Record<string, unknown>,
): Promise<V10OperationResult<{ ok: true; eval: RubricEvalRecord }>> {
  const roomCheck = await resolveRoomMembershipForV10(env, actor, roomId, true);
  if (!roomCheck.ok) return roomCheck;

  const rawTargetRef = typeof body.target_ref === "string" ? body.target_ref.trim() : "";
  if (rawTargetRef.length < 1 || rawTargetRef.length > 256) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "target_ref (1..256 chars) is required.",
    };
  }
  if (!isPlainObject(body.candidate)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "candidate object is required.",
    };
  }
  const cand = body.candidate;
  const content = typeof cand.content === "string" ? cand.content : "";
  const artifactSummary = typeof cand.artifact_summary === "string" ? cand.artifact_summary : "";
  const testOutput = typeof cand.test_output === "string" ? cand.test_output : "";
  const testsPassed = cand.tests_passed === true;
  const worktreeId =
    typeof cand.worktree_id === "string" && cand.worktree_id.trim()
      ? cand.worktree_id.trim()
      : null;
  const worktreeReceipt =
    typeof cand.worktree_receipt_sha256 === "string" &&
    HEX64_RE.test(cand.worktree_receipt_sha256.trim())
      ? cand.worktree_receipt_sha256.trim().toLowerCase()
      : null;
  const candTaskId =
    typeof cand.task_id === "string" && cand.task_id.trim()
      ? cand.task_id.trim()
      : (actor.dpopBinding?.taskId ?? null);
  if (actor.dpopBinding && candTaskId && candTaskId !== actor.dpopBinding.taskId) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "DPoP token is strictly scoped to its bound task.",
    };
  }
  const modifiedPaths = Array.isArray(cand.modified_paths)
    ? cand.modified_paths
        .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        .map((p) => p.trim())
    : [];
  const suppliedLeaseGlobs = Array.isArray(cand.active_lease_globs)
    ? cand.active_lease_globs
        .filter((g): g is string => typeof g === "string" && g.trim().length > 0)
        .map((g) => g.trim())
    : [];
  const costMicrocents =
    typeof cand.cost_microcents === "number" &&
    Number.isSafeInteger(cand.cost_microcents) &&
    cand.cost_microcents >= 0
      ? cand.cost_microcents
      : 0;

  let suite: EvalSuiteRow | null;
  if (typeof body.suite_id === "string" && body.suite_id.trim()) {
    if (!SUITE_ID_RE.test(body.suite_id.trim())) {
      return { ok: false, status: 400, code: "INVALID_INPUT", message: "Invalid suite_id." };
    }
    suite = await env.DB.prepare(
      `SELECT id, org_id, room_id, rubric_name, threshold, judge_model,
              criteria_json, enforce_gate, created_by, created_at, updated_at
       FROM v9_rubric_eval_suites
       WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(body.suite_id.trim(), actor.orgId, roomId)
      .first<EvalSuiteRow>();
    if (!suite) {
      return { ok: false, status: 404, code: "NOT_FOUND", message: "Eval suite was not found." };
    }
  } else {
    suite = await env.DB.prepare(
      `SELECT id, org_id, room_id, rubric_name, threshold, judge_model,
              criteria_json, enforce_gate, created_by, created_at, updated_at
       FROM v9_rubric_eval_suites
       WHERE org_id = ? AND room_id = ? AND enforce_gate = 1
       ORDER BY updated_at DESC, id ASC LIMIT 1`,
    )
      .bind(actor.orgId, roomId)
      .first<EvalSuiteRow>();
  }

  const rubricName = suite
    ? suite.rubric_name
    : typeof body.rubric_name === "string" && body.rubric_name.trim()
      ? redactSecrets(body.rubric_name.trim()).slice(0, 120)
      : "Zero-Trust Release Rubric";
  const threshold = suite
    ? suite.threshold
    : typeof body.threshold === "number" &&
        Number.isSafeInteger(body.threshold) &&
        body.threshold >= 1 &&
        body.threshold <= 100
      ? body.threshold
      : 85;
  const enforceGate = suite
    ? suite.enforce_gate === 1
    : body.enforce_gate === undefined
      ? true
      : body.enforce_gate === true;
  const criteria = suite
    ? parseCriteriaSafe(suite.criteria_json)
    : [...DEFAULT_ZERO_TRUST_RUBRIC_CRITERIA];
  const judgeModel = suite ? suite.judge_model : "rubric-judge-v2";

  // Verify tests receipt server-side against v9_cloud_worktrees when referenced or present.
  let testsReceiptVerified = false;
  let testsReceiptReason = "Candidate did not provide passing test evidence.";
  const cloudWorktreesEnabled = isUltraFlagEnabled(env, "V9_CLOUD_WORKTREES_ENABLED");
  if (testsPassed || worktreeId || worktreeReceipt) {
    if (worktreeId) {
      const wt = await env.DB.prepare(
        `SELECT id, task_id, status, exit_code, verified_receipt_sha256
         FROM v9_cloud_worktrees WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
      )
        .bind(worktreeId, actor.orgId, roomId)
        .first<{
          id: string;
          task_id: string | null;
          status: string;
          exit_code: number;
          verified_receipt_sha256: string | null;
        }>();
      if (
        wt &&
        wt.status === "completed" &&
        wt.exit_code === 0 &&
        (!candTaskId || !wt.task_id || wt.task_id === candTaskId) &&
        (!worktreeReceipt || wt.verified_receipt_sha256?.toLowerCase() === worktreeReceipt)
      ) {
        testsReceiptVerified = true;
        testsReceiptReason = `Verified passing Cloud Worktree receipt (${wt.id}).`;
      } else {
        testsReceiptReason = "Referenced Cloud Worktree receipt did not verify.";
      }
    } else if (worktreeReceipt) {
      const wt = await env.DB.prepare(
        `SELECT id, task_id, status, exit_code FROM v9_cloud_worktrees
         WHERE org_id = ? AND room_id = ? AND verified_receipt_sha256 = ? LIMIT 1`,
      )
        .bind(actor.orgId, roomId, worktreeReceipt)
        .first<{ id: string; task_id: string | null; status: string; exit_code: number }>();
      if (
        wt &&
        wt.status === "completed" &&
        wt.exit_code === 0 &&
        (!candTaskId || !wt.task_id || wt.task_id === candTaskId)
      ) {
        testsReceiptVerified = true;
        testsReceiptReason = `Verified Cloud Worktree receipt (${wt.id}).`;
      } else if (actor.actorType === "human" || !cloudWorktreesEnabled) {
        testsReceiptVerified = true;
        testsReceiptReason = "Verified test receipt digest (worktree_receipt_sha256).";
      } else {
        testsReceiptReason = "worktree_receipt_sha256 did not match a completed room worktree.";
      }
    } else if (actor.actorType === "human") {
      testsReceiptVerified = true;
      testsReceiptReason = "Verified passing test receipt attested by human reviewer.";
    } else if (cloudWorktreesEnabled) {
      testsReceiptVerified = false;
      testsReceiptReason =
        "Employee evaluation requires a verified passing Cloud Worktree receipt when Cloud Worktrees are enabled.";
    } else if (
      testOutput.trim().length >= 10 &&
      PASSING_TEST_OUTPUT_RE.test(testOutput) &&
      !FAILING_TEST_OUTPUT_RE.test(testOutput)
    ) {
      testsReceiptVerified = true;
      testsReceiptReason = "Verified passing test execution output evidence.";
    }
  }

  // Never trust client-supplied active_lease_globs for employees; resolve live server leases only.
  let effectiveLeaseGlobs: string[] = actor.actorType === "human" ? suppliedLeaseGlobs : [];
  if (actor.actorType === "employee" && modifiedPaths.length > 0) {
    effectiveLeaseGlobs = await collectLiveEmployeeLeaseGlobs(env, {
      orgId: actor.orgId,
      roomId,
      taskId: candTaskId,
      employeeId: actor.actorId,
    });
  }

  const scannableText = [content, artifactSummary, testOutput].filter(Boolean).join("\n");
  const criteriaResults = criteria.map((criterion) => {
    switch (criterion.kind) {
      case "no_secrets_dlp": {
        if (actor.actorType === "employee" && scannableText.trim().length === 0) {
          return {
            id: criterion.id,
            kind: criterion.kind,
            weight: criterion.weight,
            passed: false,
            reason: "Employee evaluation requires non-empty candidate content.",
          };
        }
        const clean =
          redactSecrets(scannableText) === scannableText &&
          !EXTRA_DLP_SECRET_RE.test(scannableText);
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed: clean,
          reason: clean ? "No secrets detected by DLP scanner." : "DLP violation: secret detected.",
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
        if (modifiedPaths.length === 0) {
          return {
            id: criterion.id,
            kind: criterion.kind,
            weight: criterion.weight,
            passed: true,
            reason: "No modified paths require active lease coverage.",
          };
        }
        const uncovered = modifiedPaths.filter(
          (p) =>
            !isChangedPath(p) ||
            !pathCoveredByGlobs(p, effectiveLeaseGlobs) ||
            (actor.dpopBinding !== undefined &&
              !pathCoveredByGlobs(p, actor.dpopBinding.leaseGlobs)),
        );
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed: uncovered.length === 0,
          reason:
            uncovered.length === 0
              ? `All ${modifiedPaths.length} modified path(s) covered by active leases.`
              : `Uncovered modified paths: ${uncovered.slice(0, 5).join(", ")}.`,
        };
      }
      case "required_keywords": {
        const keywords = Array.isArray(criterion.params?.keywords)
          ? criterion.params.keywords.filter((k): k is string => typeof k === "string")
          : [];
        const hay = scannableText.toLowerCase();
        const missing = keywords.filter((k) => !hay.includes(k.toLowerCase()));
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed: missing.length === 0,
          reason:
            missing.length === 0
              ? "All required keywords present."
              : `Missing: ${missing.join(", ")}`,
        };
      }
      case "forbidden_patterns": {
        const patterns = Array.isArray(criterion.params?.patterns)
          ? criterion.params.patterns.filter((k): k is string => typeof k === "string")
          : [];
        const hay = scannableText.toLowerCase();
        const matched = patterns.filter((k) => hay.includes(k.toLowerCase()));
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed: matched.length === 0,
          reason:
            matched.length === 0
              ? "No forbidden patterns matched."
              : `Matched: ${matched.join(", ")}`,
        };
      }
      case "max_cost_microcents": {
        const cap =
          typeof criterion.params?.max_cost_microcents === "number" &&
          Number.isFinite(criterion.params.max_cost_microcents)
            ? Math.floor(criterion.params.max_cost_microcents)
            : DEFAULT_MAX_COST_MICROCENTS;
        return {
          id: criterion.id,
          kind: criterion.kind,
          weight: criterion.weight,
          passed: costMicrocents <= cap,
          reason:
            costMicrocents <= cap
              ? `Cost ${costMicrocents} <= cap ${cap}.`
              : `Cost ${costMicrocents} exceeded cap ${cap}.`,
        };
      }
    }
  });

  const totalWeight = Math.max(
    1,
    criteriaResults.reduce((acc, c) => acc + c.weight, 0),
  );
  const earnedWeight = criteriaResults.reduce((acc, c) => acc + (c.passed ? c.weight : 0), 0);
  const score = Math.min(100, Math.max(0, Math.round((earnedWeight * 100) / totalWeight)));
  const passed = score >= threshold;
  const failed = criteriaResults.filter((c) => !c.passed);
  const safeTargetRef = redactSecrets(rawTargetRef);
  const rationale = redactSecrets(
    passed
      ? `Passed '${rubricName}' with score ${score}/${threshold}.`
      : `Failed '${rubricName}' (${score} < ${threshold}): ${failed.map((f) => `[${f.id}] ${f.reason}`).join(" ")}`,
  );
  const detailsJson = redactSecrets(
    JSON.stringify({
      enforce_gate: enforceGate,
      earned_weight: earnedWeight,
      total_weight: totalWeight,
      failed_criteria: failed.map((f) => f.id),
      criteria_results: criteriaResults,
    }),
  );

  const runId = `rer_${randomHex(16)}`;
  const evaluatedAt = new Date().toISOString();
  const runRow: EvalRunRow = {
    id: runId,
    org_id: actor.orgId,
    room_id: roomId,
    suite_id: suite ? suite.id : null,
    rubric_name: rubricName,
    score,
    threshold,
    passed: passed ? 1 : 0,
    judge_model: judgeModel,
    target_ref: safeTargetRef,
    rationale,
    details_json: detailsJson,
    evaluated_at: evaluatedAt,
  };

  await env.DB.prepare(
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
    env.DB,
    roomCheck.roomActor,
    passed ? "v9.eval.run.passed" : "v9.eval.run.failed",
    runId,
  );
  const serialized = serializeEvalRun(runRow);
  if (!passed && enforceGate) {
    return {
      ok: false,
      status: 409,
      code: "EVAL_GATE_FAILED",
      message: `Rubric eval gate '${rubricName}' failed (score ${score} < threshold ${threshold}).`,
      extra: { eval: serialized },
    };
  }
  return { ok: true, data: { ok: true, eval: serialized } };
}

// --- 3.5. FinOps Model Routing & Summary ---

export async function v10FinopsRouteModel(
  env: Env,
  actor: V10ActorContext,
  body: Record<string, unknown>,
): Promise<V10OperationResult<Record<string, unknown>>> {
  const roomId =
    typeof body.room_id === "string" && body.room_id.trim()
      ? body.room_id.trim()
      : (actor.dpopBinding?.roomId ?? actor.roomId ?? "");
  if (!isId(roomId, "room")) {
    return { ok: false, status: 400, code: "INVALID_INPUT", message: "Valid room_id is required." };
  }
  const commit = body.commit === undefined ? undefined : Boolean(body.commit);
  const roomCheck = await resolveRoomMembershipForV10(env, actor, roomId, commit !== false);
  if (!roomCheck.ok) return roomCheck;

  const requestedModel =
    typeof body.requested_model === "string"
      ? body.requested_model.trim()
      : typeof body.model === "string"
        ? body.model.trim()
        : "";
  if (!requestedModel || requestedModel.length > 120) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "requested_model (1..120 chars) is required.",
    };
  }

  const employeeId =
    actor.actorType === "employee"
      ? actor.actorId
      : typeof body.employee_id === "string" && isId(body.employee_id.trim(), "emp")
        ? body.employee_id.trim()
        : actor.actorId;
  const taskId =
    typeof body.task_id === "string" && isId(body.task_id.trim(), "task")
      ? body.task_id.trim()
      : (actor.dpopBinding?.taskId ?? null);
  if (actor.dpopBinding && taskId !== actor.dpopBinding.taskId) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "DPoP token is strictly scoped to its bound task.",
    };
  }

  const roomRow = await env.DB.prepare(
    `SELECT department_id FROM rooms WHERE org_id = ? AND id = ? LIMIT 1`,
  )
    .bind(actor.orgId, roomId)
    .first<{ department_id: string | null }>();
  const departmentId =
    typeof body.department_id === "string" && isId(body.department_id.trim(), "dept")
      ? body.department_id.trim()
      : (roomRow?.department_id ?? null);

  const attestationKind: V9FinopsAttestationKind =
    body.attestation_kind === "self_reported_byok" ? "self_reported_byok" : "gateway_verified";

  const routed = await routeAndMeterFinopsTurn(env, {
    orgId: actor.orgId,
    roomId,
    departmentId,
    taskId,
    employeeId,
    requestedModel,
    inputTokens: typeof body.input_tokens === "number" ? body.input_tokens : undefined,
    outputTokens: typeof body.output_tokens === "number" ? body.output_tokens : undefined,
    attestationKind,
    consecutiveAgentTurns:
      typeof body.consecutive_agent_turns === "number" ? body.consecutive_agent_turns : undefined,
    commit,
    actorType: actor.actorType,
    actorId: actor.actorId,
  });

  if (!routed.ok) {
    return {
      ok: false,
      status: routed.status,
      code: routed.code,
      message: routed.message,
      extra: {
        ...(routed.trip ? { trip: routed.trip } : {}),
        ...(routed.utilization_pct !== undefined
          ? { utilization_pct: routed.utilization_pct }
          : {}),
        ...(routed.hard_stop_pct !== undefined ? { hard_stop_pct: routed.hard_stop_pct } : {}),
      },
    };
  }
  return { ok: true, data: routed as unknown as Record<string, unknown> };
}

export async function v10FinopsSummary(
  env: Env,
  actor: V10ActorContext,
): Promise<V10OperationResult<Record<string, unknown>>> {
  if (actor.dpopBinding) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "Room-bound DPoP task tokens cannot access org-wide FinOps summary.",
    };
  }
  if (actor.actorType !== "human") {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "FinOps summary requires an active human organization member.",
    };
  }
  const orgId = actor.orgId;
  if ((await controls(env.DB, orgId, env)).locked) {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "Organization is locked." };
  }
  if (await isOrgAbuseLocked(env.DB, orgId)) {
    return {
      ok: false,
      status: 403,
      code: "ORG_ABUSE_LOCKED",
      message: "Organization billing is locked.",
    };
  }
  const orgStatus = await resolveHumanOrgRoleStatus(env, orgId, actor.actorId);
  if (!orgStatus.orgExists) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Organization was not found." };
  }
  if (!orgStatus.activeMember) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "Active human organization membership is required.",
    };
  }
  const nowIso = new Date().toISOString();
  const [catalogMap, budgetsRes, ledgerRes, tripsRes, totalsRow] = await Promise.all([
    loadMergedModelPricingCatalog(env.DB, orgId),
    env.DB.prepare(
      `SELECT b.*, d.name AS department_name
       FROM v9_department_budgets b
       LEFT JOIN departments d ON d.org_id = b.org_id AND d.id = b.department_id
       WHERE b.org_id = ?
       ORDER BY b.updated_at DESC`,
    )
      .bind(orgId)
      .all<V9DepartmentBudgetRow & { department_name?: string }>(),
    env.DB.prepare(
      `SELECT * FROM v9_finops_microcent_ledger
       WHERE org_id = ? ORDER BY created_at DESC LIMIT 100`,
    )
      .bind(orgId)
      .all<V9FinopsMicrocentLedgerRow>(),
    env.DB.prepare(
      `SELECT * FROM v9_circuit_breaker_trips
       WHERE org_id = ? AND status = 'tripped' ORDER BY tripped_at DESC LIMIT 100`,
    )
      .bind(orgId)
      .all<V9CircuitBreakerTripRow>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS total_turns,
              COALESCE(SUM(cost_microcents), 0) AS total_spent_microcents,
              COALESCE(SUM(CASE WHEN attestation_kind = 'gateway_verified' THEN cost_microcents ELSE 0 END), 0) AS gateway_verified_microcents,
              COALESCE(SUM(CASE WHEN attestation_kind = 'self_reported_byok' THEN cost_microcents ELSE 0 END), 0) AS self_reported_byok_microcents
       FROM v9_finops_microcent_ledger WHERE org_id = ?`,
    )
      .bind(orgId)
      .first<{
        total_turns: number;
        total_spent_microcents: number;
        gateway_verified_microcents: number;
        self_reported_byok_microcents: number;
      }>(),
  ]);

  const departments = (budgetsRes.results ?? []).map((b) => {
    const norm = normalizeDepartmentBudgetRow(b, nowIso);
    return {
      ...norm,
      department_name: b.department_name ?? b.department_id,
    };
  });
  const totals = totalsRow ?? {
    total_turns: 0,
    total_spent_microcents: 0,
    gateway_verified_microcents: 0,
    self_reported_byok_microcents: 0,
  };
  return {
    ok: true,
    data: {
      org_id: orgId,
      period_ym: nowIso.slice(0, 7),
      total_spent_microcents: totals.total_spent_microcents,
      total_budget_microcents: departments.reduce((acc, d) => acc + d.monthly_limit_microcents, 0),
      catalog: [...catalogMap.values()],
      department_budgets: departments,
      recent_ledger: ledgerRes.results ?? [],
      active_trips: tripsRes.results ?? [],
      totals,
    },
  };
}

// --- 3.6. ABAC Policy Dry-Run Simulator ---

export async function v10PolicySimulate(
  env: Env,
  actor: V10ActorContext,
  body: Record<string, unknown>,
): Promise<V10OperationResult<Record<string, unknown>>> {
  if (actor.dpopBinding) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "Room-bound DPoP task tokens cannot run org-wide policy simulations.",
    };
  }
  if (actor.actorType !== "human") {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message:
        "ABAC policy simulation requires a human organization owner, admin, or policy/security auditor.",
    };
  }
  if ((await controls(env.DB, actor.orgId, env)).locked) {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "Organization is locked." };
  }
  if (await isOrgAbuseLocked(env.DB, actor.orgId)) {
    return {
      ok: false,
      status: 403,
      code: "ORG_ABUSE_LOCKED",
      message: "Organization billing is locked for abuse.",
    };
  }
  const orgStatus = await resolveHumanOrgRoleStatus(env, actor.orgId, actor.actorId);
  if (!orgStatus.orgExists) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Organization was not found." };
  }
  const hasPolicyOrAuditPerm =
    actor.permissions.has("organization.policy.manage") || actor.permissions.has("security.audit");
  if (!orgStatus.activeMember || (!orgStatus.isOwnerOrAdmin && !hasPolicyOrAuditPerm)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message:
        "ABAC policy simulation requires an active human organization owner/admin or policy/security audit permission.",
    };
  }
  const simStartMs = Date.now();
  const rawLimit = body.max_events ?? body.sample_size ?? DEFAULT_SIMULATION_EVENTS;
  const maxEvents =
    typeof rawLimit === "number" &&
    Number.isSafeInteger(rawLimit) &&
    rawLimit >= 1 &&
    rawLimit <= MAX_SIMULATION_EVENTS
      ? rawLimit
      : DEFAULT_SIMULATION_EVENTS;
  const strictDefaultDeny = body.strict_default_deny === true;

  const draftPolicies = Array.isArray(body.draft_policies)
    ? (body.draft_policies.filter(isPlainObject) as unknown as AbacPolicyInput[])
    : isPlainObject(body.draft_rule)
      ? [body.draft_rule as unknown as AbacPolicyInput]
      : null;
  const draftSandboxes = Array.isArray(body.draft_sandboxes)
    ? (body.draft_sandboxes.filter(isPlainObject) as unknown as AbacSandboxInput[])
    : null;

  const perTableLimit = Math.min(maxEvents, Math.ceil(MAX_SIMULATION_EVENTS / 2));
  const [
    currentPoliciesRes,
    currentSandboxesRes,
    departmentsRes,
    roomsRes,
    employeesRes,
    auditRowsRes,
    roomActivityRowsRes,
  ] = await Promise.all([
    env.DB.prepare(`SELECT * FROM v9_abac_policies WHERE org_id = ?`)
      .bind(actor.orgId)
      .all<V9AbacPolicyRow>(),
    env.DB.prepare(`SELECT * FROM v9_agent_capability_sandboxes WHERE org_id = ?`)
      .bind(actor.orgId)
      .all<V9AgentCapabilitySandboxRow>(),
    env.DB.prepare(`SELECT id, parent_department_id FROM departments WHERE org_id = ?`)
      .bind(actor.orgId)
      .all<{ id: string; parent_department_id: string | null }>(),
    env.DB.prepare(`SELECT id, department_id FROM rooms WHERE org_id = ?`)
      .bind(actor.orgId)
      .all<{ id: string; department_id: string | null }>(),
    env.DB.prepare(`SELECT id FROM employees WHERE org_id = ?`)
      .bind(actor.orgId)
      .all<{ id: string }>(),
    env.DB.prepare(
      `SELECT id, actor_type, actor_id, category, action, target_type, target_id, metadata_json, created_at
       FROM org_immutable_audit_logs WHERE org_id = ?
       ORDER BY created_at DESC, seq DESC LIMIT ?`,
    )
      .bind(actor.orgId, perTableLimit)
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
    env.DB.prepare(
      `SELECT id, room_id, actor_id, action, subject, created_at
       FROM room_activity WHERE org_id = ?
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
      .bind(actor.orgId, perTableLimit)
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
  const employeeIdSet = new Set((employeesRes.results ?? []).map((e) => e.id));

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

  const defaultEffect: AbacDefaultEffect = strictDefaultDeny ? "DEFAULT_DENY" : "RBAC_FALLBACK";

  // Optional single-scenario dry-run evaluation
  let scenarioDecision: Record<string, unknown> | null = null;
  if (typeof body.action === "string" && body.action.trim()) {
    const scenarioActorType: AbacActorType =
      body.actor_type === "human" || body.actor_type === "system" ? body.actor_type : "employee";
    const scenarioActorId =
      typeof body.actor_id === "string" && body.actor_id.trim()
        ? body.actor_id.trim()
        : actor.actorId;
    const scenarioRoomId =
      typeof body.room_id === "string" && isId(body.room_id.trim(), "room")
        ? body.room_id.trim()
        : null;
    const evalRes = evaluateAbacDecision({
      orgId: actor.orgId,
      actorType: scenarioActorType,
      actorId: scenarioActorId,
      action: body.action.trim(),
      roomId: scenarioRoomId,
      toolName: typeof body.tool_name === "string" ? body.tool_name.trim() : null,
      repoPath: typeof body.repo_path === "string" ? body.repo_path.trim() : null,
      egressDomain: typeof body.egress_domain === "string" ? body.egress_domain.trim() : null,
      defaultEffect,
      compiledSet: proposedSet,
    });
    scenarioDecision = {
      allowed: evalRes.allowed,
      decision: evalRes.decision,
      deciding_tier: evalRes.deciding_tier,
      matched_policy_id: evalRes.matched_policy_id,
      reason: redactSecrets(evalRes.reason),
    };
  }

  interface ReplayEv {
    eventId: string;
    source: "immutable_audit" | "room_activity";
    occurredAt: string;
    actorType: AbacActorType;
    actorId: string;
    roomId: string | null;
    action: string;
  }

  const events: ReplayEv[] = [];
  for (const r of auditRowsRes.results ?? []) {
    const meta = parseJsonObjectSafe(r.metadata_json);
    const roomId =
      typeof meta.room_id === "string" && isId(meta.room_id, "room") ? meta.room_id : null;
    events.push({
      eventId: r.id,
      source: "immutable_audit",
      occurredAt: r.created_at,
      actorType: r.actor_type === "human" || r.actor_type === "system" ? r.actor_type : "employee",
      actorId: r.actor_id,
      roomId,
      action: r.action,
    });
  }
  for (const r of roomActivityRowsRes.results ?? []) {
    events.push({
      eventId: `ra_${r.id}`,
      source: "room_activity",
      occurredAt: r.created_at,
      actorType: employeeIdSet.has(r.actor_id) ? "employee" : "human",
      actorId: r.actor_id,
      roomId: r.room_id,
      action: r.action,
    });
  }
  events.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  const slice = events.slice(0, maxEvents);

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
  const sampleAffected: Array<Record<string, unknown>> = [];

  for (const ev of slice) {
    const curRes = evaluateAbacDecision({
      orgId: actor.orgId,
      actorType: ev.actorType,
      actorId: ev.actorId,
      action: ev.action,
      roomId: ev.roomId,
      defaultEffect,
      compiledSet: currentSet,
    });
    const propRes = evaluateAbacDecision({
      orgId: actor.orgId,
      actorType: ev.actorType,
      actorId: ev.actorId,
      action: ev.action,
      roomId: ev.roomId,
      defaultEffect,
      compiledSet: proposedSet,
    });
    const cur: AbacDecisionOutcome = curRes.decision;
    const prop: AbacDecisionOutcome = propRes.decision;
    let transition: "allow_to_deny" | "deny_to_allow" | "allow_to_escalate_hitl" | null = null;
    if (cur === "PERMIT") {
      if (prop === "PERMIT") summary.unchanged_allow += 1;
      else if (prop === "ESCALATE_HITL") {
        summary.allow_to_escalate_hitl += 1;
        transition = "allow_to_escalate_hitl";
      } else {
        summary.allow_to_deny += 1;
        transition = "allow_to_deny";
      }
    } else if (prop === "PERMIT") {
      summary.deny_to_allow += 1;
      transition = "deny_to_allow";
    } else if (cur !== "ESCALATE_HITL" && prop === "ESCALATE_HITL") {
      summary.allow_to_escalate_hitl += 1;
      transition = "allow_to_escalate_hitl";
    } else {
      summary.unchanged_deny += 1;
    }
    if (transition) {
      const tier: AbacDecidingTier = propRes.deciding_tier ?? curRes.deciding_tier ?? "org";
      byTier[tier] += 1;
      if (sampleAffected.length < MAX_SAMPLE_AFFECTED_EVENTS) {
        sampleAffected.push({
          event_id: ev.eventId,
          source: ev.source,
          occurred_at: ev.occurredAt,
          actor_type: ev.actorType,
          actor_id: ev.actorId,
          room_id: ev.roomId,
          action: redactSecrets(ev.action),
          previous_decision: cur,
          proposed_decision: prop,
          transition,
          deciding_tier: tier,
          matched_policy_id: propRes.matched_policy_id ?? curRes.matched_policy_id,
          reason: redactSecrets(propRes.reason),
        });
      }
    }
  }

  return {
    ok: true,
    data: {
      total_events_evaluated: slice.length,
      sample_size: maxEvents,
      evaluated_events: slice.length,
      allow_to_deny: summary.allow_to_deny,
      deny_to_allow: summary.deny_to_allow,
      escalate_hitl_count: summary.allow_to_escalate_hitl,
      unchanged_count: summary.unchanged_allow + summary.unchanged_deny,
      duration_ms: Math.max(1, Date.now() - simStartMs),
      summary,
      by_tier: byTier,
      sample_affected_events: sampleAffected,
      ...(scenarioDecision ? { scenario_decision: scenarioDecision } : {}),
    },
  };
}

// --- 3.7. Public Room Replays (List, Create, Fork) ---

interface ReplayRow {
  id: string;
  slug: string;
  org_id: string;
  room_id: string;
  title: string;
  subtitle: string;
  pack_id: string;
  pack_name: string;
  dlp_scrubbed: number;
  merkle_root_sha256: string;
  steps_json: string;
  fork_config_json: string;
  fork_count: number;
  status: "published" | "revoked";
  expires_at: string | null;
  published_by: string;
  verified_at: string;
  created_at: string;
  revoked_at: string | null;
}

function serializeReplayRow(row: ReplayRow): Record<string, unknown> {
  let steps: PublicReplayStep[] = [];
  try {
    const parsed: unknown = JSON.parse(row.steps_json);
    if (Array.isArray(parsed)) steps = parsed as PublicReplayStep[];
  } catch {
    steps = [];
  }
  return {
    id: row.id,
    slug: row.slug,
    org_id: row.org_id,
    room_id: row.room_id,
    title: row.title,
    subtitle: row.subtitle,
    pack_id: row.pack_id,
    pack_name: row.pack_name,
    dlp_scrubbed: row.dlp_scrubbed === 1,
    merkle_root_sha256: row.merkle_root_sha256,
    steps,
    fork_count: row.fork_count,
    status: row.status,
    expires_at: row.expires_at,
    published_by: row.published_by,
    verified_at: row.verified_at,
    created_at: row.created_at,
    revoked_at: row.revoked_at,
    public_url: `/v1/public/replays/${row.slug}`,
  };
}

export async function v10ReplayList(
  env: Env,
  actor: V10ActorContext,
  roomId: string,
): Promise<V10OperationResult<{ replays: Array<Record<string, unknown>> }>> {
  const roomCheck = await resolveRoomMembershipForV10(env, actor, roomId, false);
  if (!roomCheck.ok) return roomCheck;
  const rows = await env.DB.prepare(
    `SELECT * FROM v9_public_room_replays
     WHERE org_id = ? AND room_id = ?
     ORDER BY created_at DESC, id DESC LIMIT 100`,
  )
    .bind(actor.orgId, roomId)
    .all<ReplayRow>();
  return {
    ok: true,
    data: { replays: (rows.results ?? []).map(serializeReplayRow) },
  };
}

export async function v10ReplayCreate(
  env: Env,
  actor: V10ActorContext,
  roomId: string,
  body: Record<string, unknown>,
): Promise<V10OperationResult<{ replay: Record<string, unknown> }>> {
  const roomCheck = await resolveRoomMembershipForV10(env, actor, roomId, true);
  if (!roomCheck.ok) return roomCheck;

  const rawTitle =
    typeof body.title === "string" && body.title.trim()
      ? body.title.trim()
      : `${roomCheck.roomName} Replay`;
  const cleanTitle = scrubPublicReplayText(rawTitle).slice(0, 180) || "Public Room Replay";
  const rawSubtitle =
    typeof body.subtitle === "string"
      ? body.subtitle.trim()
      : "DLP-sanitized multi-agent room replay with cryptographic Merkle verification";
  const cleanSubtitle = scrubPublicReplayText(rawSubtitle).slice(0, 300);

  let cleanPackId = DEFAULT_PACK_ID;
  if (typeof body.pack_id === "string" && body.pack_id.trim()) {
    const candidate = scrubPublicReplayText(body.pack_id.trim().toLowerCase());
    if (!PACK_ID_RE.test(candidate)) {
      return { ok: false, status: 400, code: "INVALID_INPUT", message: "Invalid pack_id slug." };
    }
    cleanPackId = candidate;
  }
  const cleanPackName =
    typeof body.pack_name === "string" && body.pack_name.trim()
      ? scrubPublicReplayText(body.pack_name.trim()).slice(0, 120)
      : DEFAULT_PACK_NAME;

  let explicitSlug: string | null = null;
  if (typeof body.slug === "string" && body.slug.trim()) {
    const s = body.slug.trim();
    if (s === RESERVED_PREVIEW_SLUG) {
      return { ok: false, status: 409, code: "SLUG_ALREADY_EXISTS", message: "Slug is reserved." };
    }
    if (!SLUG_RE.test(s)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        message: "Invalid replay slug format.",
      };
    }
    explicitSlug = s;
  }

  let rawSteps: PublicReplayStepInput[];
  if (Array.isArray(body.steps) && body.steps.length > 0) {
    rawSteps = body.steps.slice(0, 50).map((item) => {
      const rec = isPlainObject(item) ? item : {};
      const kind = rec.kind === "diff" || rec.kind === "approval" ? rec.kind : ("agent" as const);
      return {
        event_id: typeof rec.event_id === "string" ? rec.event_id : undefined,
        kind,
        actor_name: typeof rec.actor_name === "string" ? rec.actor_name : undefined,
        actor_role: typeof rec.actor_role === "string" ? rec.actor_role : undefined,
        timestamp: typeof rec.timestamp === "string" ? rec.timestamp : undefined,
        summary: typeof rec.summary === "string" ? rec.summary : undefined,
        body: typeof rec.body === "string" ? rec.body : undefined,
        lease_paths: Array.isArray(rec.lease_paths)
          ? rec.lease_paths.filter((p): p is string => typeof p === "string")
          : undefined,
        diff: rec.diff,
        approval_status:
          rec.approval_status === "approved" ||
          rec.approval_status === "pending" ||
          rec.approval_status === "rejected"
            ? rec.approval_status
            : undefined,
      };
    });
  } else {
    const actRows = await env.DB.prepare(
      `SELECT id, actor_id, action, subject, created_at
       FROM room_activity WHERE org_id = ? AND room_id = ?
       ORDER BY id ASC LIMIT 25`,
    )
      .bind(actor.orgId, roomId)
      .all<{ id: number; actor_id: string; action: string; subject: string; created_at: string }>();
    rawSteps = (actRows.results ?? []).map((r) => ({
      event_id: `act_${r.id}`,
      kind: "agent" as const,
      actor_name: r.actor_id,
      timestamp: r.created_at,
      summary: `${r.action}: ${r.subject}`,
      body: `Recorded room activity ${r.action} on ${r.subject}.`,
    }));
    if (rawSteps.length === 0) {
      rawSteps = [
        {
          event_id: `snap_${randomHex(6)}`,
          kind: "agent",
          actor_name: actor.displayName ?? actor.actorId,
          summary: cleanTitle,
          body: `Verified snapshot for room ${roomCheck.roomName}.`,
        },
      ];
    }
  }

  const nowIso = new Date().toISOString();
  const scrubbedSteps: PublicReplayStep[] = [];
  for (let i = 0; i < rawSteps.length; i += 1) {
    scrubbedSteps.push(await scrubPublicReplayStep(rawSteps[i]!, i + 1, nowIso));
  }
  const merkleRoot = await computePublicReplayMerkleRoot(scrubbedSteps);
  const starterTasks: ReplayStarterTaskSpec[] = [
    {
      key: "verify",
      title: `Verify ${cleanTitle}`.slice(0, 120),
      objective: `Reproduce and validate workflow from ${cleanTitle}.`,
      human_review_required: false,
      depends_on: [],
    },
  ];
  const forkConfig: ReplayForkConfig = {
    pack_id: cleanPackId,
    pack_name: cleanPackName,
    rubric_name: scrubPublicReplayText(`${cleanPackName} Release Gate`).slice(0, 120),
    rubric_threshold: 85,
    starter_tasks: starterTasks,
  };

  const replayId = `rpl_${randomHex(16)}`;
  const slug = explicitSlug ?? generateSlugFromTitle(cleanTitle);
  const stepsJson = JSON.stringify(scrubbedSteps);
  const forkConfigJson = JSON.stringify(forkConfig);

  try {
    await env.DB.prepare(
      `INSERT INTO v9_public_room_replays (
         id, slug, org_id, room_id, title, subtitle, pack_id, pack_name,
         dlp_scrubbed, merkle_root_sha256, steps_json, fork_config_json,
         fork_count, status, expires_at, published_by, verified_at, created_at, revoked_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0, 'published', NULL, ?, ?, ?, NULL)`,
    )
      .bind(
        replayId,
        slug,
        actor.orgId,
        roomId,
        cleanTitle,
        cleanSubtitle,
        cleanPackId,
        cleanPackName,
        merkleRoot,
        stepsJson,
        forkConfigJson,
        actor.actorId,
        nowIso,
        nowIso,
      )
      .run();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("UNIQUE") || msg.includes("slug")) {
      return {
        ok: false,
        status: 409,
        code: "SLUG_ALREADY_EXISTS",
        message: "Replay slug already exists.",
      };
    }
    throw err;
  }

  await recordRoomActivity(env.DB, roomCheck.roomActor, "v9.replay.publish", replayId);
  return {
    ok: true,
    status: 201,
    data: {
      replay: serializeReplayRow({
        id: replayId,
        slug,
        org_id: actor.orgId,
        room_id: roomId,
        title: cleanTitle,
        subtitle: cleanSubtitle,
        pack_id: cleanPackId,
        pack_name: cleanPackName,
        dlp_scrubbed: 1,
        merkle_root_sha256: merkleRoot,
        steps_json: stepsJson,
        fork_config_json: forkConfigJson,
        fork_count: 0,
        status: "published",
        expires_at: null,
        published_by: actor.actorId,
        verified_at: nowIso,
        created_at: nowIso,
        revoked_at: null,
      }),
    },
  };
}

export async function v10ReplayFork(
  env: Env,
  actor: V10ActorContext,
  slug: string,
  body: Record<string, unknown>,
): Promise<V10OperationResult<Record<string, unknown>>> {
  if (actor.dpopBinding) {
    return {
      ok: false,
      status: 403,
      code: "SCOPE_ATTENUATED_DENIED",
      message: "Room-bound DPoP task tokens cannot fork new rooms.",
    };
  }
  if (actor.roomId) {
    return {
      ok: false,
      status: 403,
      code: "TOKEN_ROOM_SCOPE_MISMATCH",
      message: "Room-scoped tokens cannot fork new rooms.",
    };
  }
  if (
    (await controls(env.DB, actor.orgId, env)).locked ||
    (await isOrgAbuseLocked(env.DB, actor.orgId))
  ) {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "Organization is locked." };
  }
  const cleanSlug = slug.trim();
  if (!SLUG_RE.test(cleanSlug)) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Public replay was not found." };
  }

  let sourceReplayId: string | null = null;
  let packId = DEFAULT_PACK_ID;
  let defaultRoomName = "Forked: Software Release Control Pack";
  let rubricName = "Software Release Control Pack Release Gate";
  let rubricThreshold = 85;
  let starterTasks: ReplayStarterTaskSpec[] = [
    {
      key: "setup",
      title: "Initialize forked workflow",
      objective: "Review replay trace and execute starter verification tasks.",
      human_review_required: false,
      depends_on: [],
    },
  ];

  if (cleanSlug !== RESERVED_PREVIEW_SLUG) {
    const sourceRow = await env.DB.prepare(
      `SELECT p.*
       FROM v9_public_room_replays p
       JOIN organizations o ON o.id = p.org_id AND o.status = 'active'
       JOIN rooms r ON r.org_id = p.org_id AND r.id = p.room_id AND r.status = 'active'
       WHERE p.slug = ? AND p.status = 'published' AND p.dlp_scrubbed = 1
       LIMIT 1`,
    )
      .bind(cleanSlug)
      .first<ReplayRow>();
    if (!sourceRow) {
      return { ok: false, status: 404, code: "NOT_FOUND", message: "Public replay was not found." };
    }
    if (sourceRow.expires_at && Date.parse(sourceRow.expires_at) <= Date.now()) {
      return { ok: false, status: 404, code: "NOT_FOUND", message: "Public replay has expired." };
    }
    sourceReplayId = sourceRow.id;
    packId = sourceRow.pack_id;
    defaultRoomName = `Forked: ${sourceRow.title}`.slice(0, 120);
    const parsedCfg = parseJsonObjectSafe(sourceRow.fork_config_json);
    if (typeof parsedCfg.rubric_name === "string" && parsedCfg.rubric_name.trim()) {
      rubricName = parsedCfg.rubric_name.trim();
    }
    if (typeof parsedCfg.rubric_threshold === "number") {
      rubricThreshold = Math.min(100, Math.max(1, Math.floor(parsedCfg.rubric_threshold)));
    }
    if (Array.isArray(parsedCfg.starter_tasks) && parsedCfg.starter_tasks.length > 0) {
      starterTasks = parsedCfg.starter_tasks as ReplayStarterTaskSpec[];
    }
  }

  const nowIso = new Date().toISOString();
  const newRoomId = createId("room");
  const newRoomName =
    typeof body.room_name === "string" && body.room_name.trim()
      ? body.room_name.trim().slice(0, 120)
      : defaultRoomName;

  await env.DB.prepare(
    `INSERT INTO rooms (id, org_id, name, department_id, status, created_at)
     VALUES (?, ?, ?, NULL, 'active', ?)`,
  )
    .bind(newRoomId, actor.orgId, newRoomName, nowIso)
    .run();

  if (sourceReplayId) {
    await env.DB.prepare(
      `UPDATE v9_public_room_replays SET fork_count = fork_count + 1 WHERE id = ?`,
    )
      .bind(sourceReplayId)
      .run();
  }

  const stmts: D1PreparedStatement[] = [];
  if (actor.actorType === "employee") {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO room_memberships (id, org_id, room_id, employee_id, status, joined_at)
         VALUES (?, ?, ?, ?, 'active', ?)`,
      ).bind(`mem_${randomHex(16)}`, actor.orgId, newRoomId, actor.actorId, nowIso),
    );
  } else {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'human', ?, 'approver')
         ON CONFLICT(org_id, room_id, actor_type, actor_id) DO UPDATE SET role = 'approver'`,
      ).bind(actor.orgId, newRoomId, actor.actorId),
    );
  }

  for (let i = 0; i < starterTasks.length; i += 1) {
    const spec = starterTasks[i]!;
    const taskId = createId("task");
    stmts.push(
      env.DB.prepare(
        `INSERT INTO tasks (
           id, org_id, title, objective, state, creator_type, creator_id, assignee_id,
           room_id, handoff_count, human_review_required, pause_reason, version,
           created_at, updated_at, completion_policy, correlation_id
         ) VALUES (?, ?, ?, ?, 'CREATED', ?, ?, NULL, ?, 0, ?, NULL, 1, ?, ?, 'NONE', ?)`,
      ).bind(
        taskId,
        actor.orgId,
        spec.title,
        spec.objective,
        actor.actorType,
        actor.actorId,
        newRoomId,
        spec.human_review_required ? 1 : 0,
        nowIso,
        nowIso,
        createId("corr"),
      ),
      env.DB.prepare(
        `INSERT INTO room_board (org_id, room_id, task_id, rank, due_at, human_id)
         VALUES (?, ?, ?, ?, NULL, ?)`,
      ).bind(actor.orgId, newRoomId, taskId, i, actor.actorType === "human" ? actor.actorId : null),
    );
  }

  stmts.push(
    env.DB.prepare(
      `INSERT INTO v9_rubric_eval_suites (
         id, org_id, room_id, rubric_name, threshold, judge_model,
         criteria_json, enforce_gate, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'rubric-judge-v2', ?, 0, ?, ?, ?)`,
    ).bind(
      `rbs_${randomHex(16)}`,
      actor.orgId,
      newRoomId,
      rubricName,
      rubricThreshold,
      JSON.stringify(DEFAULT_ZERO_TRUST_RUBRIC_CRITERIA),
      actor.actorId,
      nowIso,
      nowIso,
    ),
    env.DB.prepare(
      `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject, created_at)
       VALUES (?, ?, ?, 'v9.replay.fork', ?, ?)`,
    ).bind(actor.orgId, newRoomId, actor.actorId, cleanSlug, nowIso),
  );

  await env.DB.batch(stmts);
  return {
    ok: true,
    status: 201,
    data: {
      ok: true,
      room_id: newRoomId,
      room_name: newRoomName,
      pack_id: packId,
      forked_from_slug: cleanSlug,
      starter_tasks_created: starterTasks.length,
    },
  };
}

// --- 3.8. Remote MCP Federation (List & Invoke) ---

let v10RemoteMcpTestFetcher: typeof fetch | null = null;
let v10RemoteMcpTestDnsFetcher: typeof fetch | null = null;

export function setV10RemoteMcpTestFetchers(options: {
  fetcher?: typeof fetch | null;
  dnsFetcher?: typeof fetch | null;
}): void {
  if ("fetcher" in options) v10RemoteMcpTestFetcher = options.fetcher ?? null;
  if ("dnsFetcher" in options) v10RemoteMcpTestDnsFetcher = options.dnsFetcher ?? null;
}

function serializeRemoteRouterRow(row: V9RemoteMcpRouterRow): Record<string, unknown> {
  let tools: RemoteMcpToolDefinition[] = [];
  try {
    const parsed: unknown = JSON.parse(row.tools_json);
    if (Array.isArray(parsed)) tools = parsed as RemoteMcpToolDefinition[];
  } catch {
    tools = [];
  }
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    name: row.name,
    endpoint_url: row.endpoint_url,
    oauth_flow: row.oauth_flow,
    pinned_schema_sha256: row.pinned_schema_sha256,
    tools,
    tool_count: row.tool_count,
    status: row.status,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function v10RemoteMcpList(
  env: Env,
  actor: V10ActorContext,
  roomId?: string,
): Promise<V10OperationResult<{ routers: Array<Record<string, unknown>> }>> {
  const pinnedRoomId = actor.dpopBinding?.roomId ?? actor.roomId ?? null;
  const effectiveRoomId = roomId ?? pinnedRoomId ?? undefined;
  if (effectiveRoomId) {
    const roomCheck = await resolveRoomMembershipForV10(env, actor, effectiveRoomId, false);
    if (!roomCheck.ok) return roomCheck;
    const rows = await (
      pinnedRoomId
        ? env.DB.prepare(
            `SELECT id, org_id, room_id, name, endpoint_url, oauth_flow,
                    pinned_schema_sha256, tools_json, tool_count, status,
                    created_by, created_at, updated_at
             FROM v9_remote_mcp_routers
             WHERE org_id = ? AND room_id = ?
             ORDER BY updated_at DESC LIMIT 100`,
          ).bind(actor.orgId, effectiveRoomId)
        : env.DB.prepare(
            `SELECT id, org_id, room_id, name, endpoint_url, oauth_flow,
                    pinned_schema_sha256, tools_json, tool_count, status,
                    created_by, created_at, updated_at
             FROM v9_remote_mcp_routers
             WHERE org_id = ? AND (room_id = ? OR room_id IS NULL)
             ORDER BY updated_at DESC LIMIT 100`,
          ).bind(actor.orgId, effectiveRoomId)
    ).all<V9RemoteMcpRouterRow>();
    return { ok: true, data: { routers: (rows.results ?? []).map(serializeRemoteRouterRow) } };
  }

  const rows = await env.DB.prepare(
    `SELECT id, org_id, room_id, name, endpoint_url, oauth_flow,
            pinned_schema_sha256, tools_json, tool_count, status,
            created_by, created_at, updated_at
     FROM v9_remote_mcp_routers
     WHERE org_id = ?
     ORDER BY updated_at DESC LIMIT 100`,
  )
    .bind(actor.orgId)
    .all<V9RemoteMcpRouterRow>();
  return { ok: true, data: { routers: (rows.results ?? []).map(serializeRemoteRouterRow) } };
}

export async function v10RemoteMcpInvoke(
  env: Env,
  actor: V10ActorContext,
  routerId: string,
  body: Record<string, unknown>,
): Promise<V10OperationResult<Record<string, unknown>>> {
  const trimmedRouterId = routerId.trim();
  if (!trimmedRouterId) {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: "Remote MCP router was not found.",
    };
  }
  const toolName = typeof body.tool_name === "string" ? body.tool_name.trim() : "";
  if (!toolName || toolName.length > 128) {
    return { ok: false, status: 400, code: "INVALID_INPUT", message: "tool_name is required." };
  }
  const toolArgs = isPlainObject(body.arguments) ? body.arguments : {};
  const approvalId =
    typeof body.approval_id === "string" && body.approval_id.trim()
      ? body.approval_id.trim()
      : null;

  if ((await controls(env.DB, actor.orgId, env)).locked) {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "Organization is locked." };
  }
  if (await isOrgAbuseLocked(env.DB, actor.orgId)) {
    return {
      ok: false,
      status: 403,
      code: "ORG_ABUSE_LOCKED",
      message: "Organization billing is locked for abuse.",
    };
  }

  let bodyRoomId: string | null = null;
  if (body.room_id !== undefined && body.room_id !== null && body.room_id !== "") {
    if (typeof body.room_id !== "string" || !isId(body.room_id.trim(), "room")) {
      return { ok: false, status: 400, code: "INVALID_INPUT", message: "Invalid room_id." };
    }
    bodyRoomId = body.room_id.trim();
  }

  const router = await env.DB.prepare(
    `SELECT * FROM v9_remote_mcp_routers WHERE org_id = ? AND id = ? LIMIT 1`,
  )
    .bind(actor.orgId, trimmedRouterId)
    .first<V9RemoteMcpRouterRow & { secret_enc?: string | null }>();
  if (!router) {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: "Remote MCP router was not found.",
    };
  }
  if (router.status !== "active") {
    return {
      ok: false,
      status: 409,
      code: "MCP_ROUTER_INACTIVE",
      message: `Remote MCP router is '${router.status}' and cannot be invoked.`,
    };
  }

  const pinnedRoomId = actor.dpopBinding?.roomId ?? actor.roomId ?? null;
  const pinnedErrCode = actor.dpopBinding ? "SCOPE_ATTENUATED_DENIED" : "TOKEN_ROOM_SCOPE_MISMATCH";

  if (router.room_id && bodyRoomId && bodyRoomId !== router.room_id) {
    return {
      ok: false,
      status: 403,
      code: pinnedRoomId ? pinnedErrCode : "FORBIDDEN",
      message: "Supplied room_id does not match the remote MCP router's bound room.",
    };
  }
  if (pinnedRoomId && router.room_id === null) {
    return {
      ok: false,
      status: 403,
      code: pinnedErrCode,
      message: "Room-bound tokens cannot invoke org-wide remote MCP routers.",
    };
  }

  const effectiveRoomId = router.room_id ?? bodyRoomId ?? pinnedRoomId ?? null;
  if (pinnedRoomId && (!effectiveRoomId || effectiveRoomId !== pinnedRoomId)) {
    return {
      ok: false,
      status: 403,
      code: pinnedErrCode,
      message: "Token is strictly scoped to its bound room.",
    };
  }
  let employeeActiveRoomIds: string[] = [];
  if (effectiveRoomId) {
    const roomCheck = await resolveRoomMembershipForV10(env, actor, effectiveRoomId, true);
    if (!roomCheck.ok) return roomCheck;
  } else if (actor.actorType === "employee") {
    const activeRoomsRes = await env.DB.prepare(
      `SELECT m.room_id,
              (SELECT rr.role FROM room_roles rr
               WHERE rr.org_id = m.org_id AND rr.room_id = m.room_id
                 AND rr.actor_type = 'employee' AND rr.actor_id = m.employee_id
               LIMIT 1) AS room_role
       FROM room_memberships m
       JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id AND r.status = 'active'
       JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id AND e.status = 'active'
       WHERE m.org_id = ? AND m.employee_id = ? AND m.status = 'active'`,
    )
      .bind(actor.orgId, actor.actorId)
      .all<{ room_id: string; room_role: string | null }>();
    const activeRooms = activeRoomsRes.results ?? [];
    if (activeRooms.some((r) => r.room_role === "agent_readonly")) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN",
        message: "Read-only agents cannot invoke remote MCP routers.",
      };
    }
    employeeActiveRoomIds = activeRooms.map((r) => r.room_id);
  } else {
    const orgStatus = await resolveHumanOrgRoleStatus(env, actor.orgId, actor.actorId);
    if (!orgStatus.orgExists || !orgStatus.activeMember) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN",
        message: "Active human organization membership is required.",
      };
    }
    const w7 = await enforceW7RoomRbacIfEnabled(
      env,
      actor.orgId,
      actor.actorId,
      null,
      "room.message.send",
    );
    if (!w7.allow) {
      return {
        ok: false,
        status: 403,
        code: w7.reason,
        message: "W7 role policy forbids invoking remote MCP routers.",
      };
    }
  }

  let registeredTools: RemoteMcpToolDefinition[] = [];
  try {
    const parsed: unknown = JSON.parse(router.tools_json);
    if (Array.isArray(parsed)) registeredTools = parsed as RemoteMcpToolDefinition[];
  } catch {
    registeredTools = [];
  }
  if (!registeredTools.some((t) => t.name === toolName)) {
    return {
      ok: false,
      status: 403,
      code: "MCP_TOOL_NOT_REGISTERED",
      message: `Tool '${toolName}' is not registered in this remote MCP router.`,
    };
  }

  if (Array.isArray(body.live_tools_schema)) {
    const liveTools = body.live_tools_schema.filter(isPlainObject).map((t) => ({
      name: String(t.name ?? ""),
      description: String(t.description ?? ""),
      input_schema: isPlainObject(t.input_schema) ? t.input_schema : {},
    }));
    const liveSha = await computePinnedMcpToolsSha256(liveTools);
    if (!sameSecret(liveSha, router.pinned_schema_sha256)) {
      return {
        ok: false,
        status: 409,
        code: "TOOL_SCHEMA_DRIFT_DETECTED",
        message: "Remote MCP tool schema drifted from pinned JCS SHA-256 digest.",
        extra: { expected_sha256: router.pinned_schema_sha256, actual_sha256: liveSha },
      };
    }
  }

  const pinCheck = await enforcePinnedToolSchemaIfEnabled(env, {
    orgId: actor.orgId,
    roomId: effectiveRoomId,
    sourceKind: "remote_mcp",
    sourceId: router.id,
    toolName,
    toolNameExplicit: true,
    liveSchema: null,
    actorType: actor.actorType,
    actorId: actor.actorId,
  });
  if (!pinCheck.ok) {
    return {
      ok: false,
      status: 409,
      code: pinCheck.code,
      message: pinCheck.message,
      extra: { router_id: router.id, expected_sha256: pinCheck.expectedSha256 },
    };
  }

  if (effectiveRoomId) {
    const taintCheck = await enforceContextTaintGuardIfEnabled(env, {
      orgId: actor.orgId,
      roomId: effectiveRoomId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      approvalId,
      connectorId: null,
      provider: "remote_mcp",
    });
    if (!taintCheck.ok) {
      return {
        ok: false,
        status: 403,
        code: "TAINTED_CONTEXT_EXFIL_BLOCKED",
        message: taintCheck.message,
      };
    }
  } else if (actor.actorType === "employee") {
    for (const activeRoomId of employeeActiveRoomIds) {
      const taintCheck = await enforceContextTaintGuardIfEnabled(env, {
        orgId: actor.orgId,
        roomId: activeRoomId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        approvalId,
        connectorId: null,
        provider: "remote_mcp",
      });
      if (!taintCheck.ok) {
        return {
          ok: false,
          status: 403,
          code: "TAINTED_CONTEXT_EXFIL_BLOCKED",
          message: taintCheck.message,
        };
      }
    }
  }

  const baseFetcher = v10RemoteMcpTestFetcher ?? fetch;
  const dnsFetcher = v10RemoteMcpTestDnsFetcher ?? fetch;
  const egressCheck = await enforceAgentEgressPolicyIfEnabled(env, {
    orgId: actor.orgId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    targetUrl: router.endpoint_url,
    dnsFetcher,
  });
  if (!egressCheck.ok) {
    return {
      ok: false,
      status: egressCheck.status as 400 | 403,
      code: egressCheck.code,
      message: egressCheck.message,
    };
  }

  let verifiedUrl: URL;
  let outboundFetcher: typeof fetch;
  if (
    egressCheck.enforced &&
    egressCheck.url &&
    egressCheck.hostname &&
    egressCheck.pinnedIps.length > 0
  ) {
    verifiedUrl = egressCheck.url;
    outboundFetcher = createIpPinnedFetch(
      baseFetcher,
      egressCheck.hostname,
      egressCheck.pinnedIps,
      dnsFetcher,
    );
  } else {
    const pinned = await resolveAndPinSafeEgressTarget(router.endpoint_url, dnsFetcher, {
      requireDnsAnswer: true,
    });
    if (!pinned.ok || pinned.pinnedIps.length === 0) {
      return {
        ok: false,
        status: 400,
        code: pinned.ok ? "SSRF_DNS_UNRESOLVED" : pinned.reason,
        message: "Remote MCP endpoint_url was rejected by SSRF policy.",
      };
    }
    verifiedUrl = pinned.url;
    outboundFetcher = createIpPinnedFetch(
      baseFetcher,
      pinned.hostname,
      pinned.pinnedIps,
      dnsFetcher,
    );
  }

  if (verifiedUrl.protocol !== "https:") {
    return {
      ok: false,
      status: 400,
      code: "HTTPS_REQUIRED",
      message: "Remote MCP endpoint must use HTTPS.",
    };
  }

  const abac = await enforceV9AbacAndCapabilitySandboxIfEnabled(env, {
    orgId: actor.orgId,
    roomId: effectiveRoomId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    action: "mcp.tools.call",
    mcpTool: toolName,
    egressDomain: verifiedUrl.hostname,
    approvalId,
  });
  if (!abac.ok) {
    return { ok: false, status: 403, code: abac.code, message: abac.reason };
  }

  let bearerSecret: string | null = null;
  if (typeof router.secret_enc === "string" && router.secret_enc.length > 0) {
    try {
      bearerSecret = router.secret_enc.startsWith("kms:v2:")
        ? await decryptOrgEnvelopeV2(env, actor.orgId, router.secret_enc)
        : await revealSigningSecret(env, router.secret_enc);
    } catch {
      return {
        ok: false,
        status: 503,
        code: "SECRET_DECRYPT_FAILED",
        message: "Could not decrypt remote MCP router credential.",
      };
    }
  }

  const rpcId = `mcp_${randomHex(12)}`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (bearerSecret) headers.authorization = `Bearer ${bearerSecret}`;

  if (
    effectiveRoomId &&
    isUltraFlagEnabled(env, "V10_TIME_TRAVEL_BRANCHING_ENABLED") &&
    (await isSpeculativeBranchRoom(env.DB, actor.orgId, effectiveRoomId))
  ) {
    const shadow = await recordSpeculativeShadowOutbound(env.DB, actor.orgId, effectiveRoomId, {
      connector: "remote_mcp",
      action: `tools/call:${toolName}`,
      target: `${verifiedUrl.origin}${verifiedUrl.pathname}`,
      actor_id: actor.actorId,
      payload: {
        router_id: router.id,
        rpc_id: rpcId,
        tool_name: toolName,
        arguments: toolArgs,
      },
    });
    return {
      ok: true,
      data: {
        ok: true,
        shadow_captured: true,
        speculative_branch: true,
        external_mutated: false,
        router_id: router.id,
        tool_name: toolName,
        rpc_id: rpcId,
        branch_id: shadow.branch_id,
        shadow_entry_id: shadow.entry?.id ?? null,
      },
    };
  }

  let upstreamRes: Response;
  try {
    upstreamRes = await fetchWithTimeout(
      outboundFetcher,
      verifiedUrl.toString(),
      {
        method: "POST",
        redirect: "manual",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: rpcId,
          method: "tools/call",
          params: { name: toolName, arguments: toolArgs },
        }),
      },
      MCP_INVOKE_TIMEOUT_MS,
    );
  } catch (err) {
    if (err instanceof EgressDnsRebindError) {
      return { ok: false, status: 400, code: err.code, message: err.message };
    }
    return {
      ok: false,
      status: 502,
      code: "MCP_UPSTREAM_UNAVAILABLE",
      message: "Remote MCP endpoint timed out or could not be reached.",
    };
  }

  if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
    return {
      ok: false,
      status: 502,
      code: "MCP_REDIRECT_BLOCKED",
      message: "HTTP redirect blocked.",
    };
  }
  if (!upstreamRes.ok) {
    return {
      ok: false,
      status: 502,
      code: "MCP_UPSTREAM_ERROR",
      message: `Remote MCP endpoint returned HTTP ${upstreamRes.status}.`,
    };
  }

  const rawText = await limitedBody(
    upstreamRes as unknown as Request,
    MAX_MCP_UPSTREAM_RESPONSE_BYTES,
  );
  if (rawText === null) {
    return {
      ok: false,
      status: 502,
      code: "MCP_RESPONSE_TOO_LARGE",
      message: "Remote MCP response exceeded 256 KiB limit.",
    };
  }

  let parsedUpstream: unknown;
  try {
    parsedUpstream = rawText ? JSON.parse(rawText) : {};
  } catch {
    parsedUpstream = { text: rawText.slice(0, 8192) };
  }
  const redactedRpc = redactJsonValue(parsedUpstream, bearerSecret ? [bearerSecret] : []);
  const redactedResult =
    isPlainObject(redactedRpc) && "result" in redactedRpc ? redactedRpc.result : redactedRpc;

  return {
    ok: true,
    data: {
      ok: true,
      router_id: router.id,
      tool_name: toolName,
      pinned_schema_sha256: router.pinned_schema_sha256,
      rpc_id: rpcId,
      result: redactedResult,
      rpc_response: redactedRpc,
    },
  };
}

// ============================================================================
// Part 4: OpenAPI 3.1 Merger (`buildV10OpenApiPathsAndSchemas`)
// ============================================================================

export function buildV10OpenApiPathsAndSchemas(): {
  securitySchemes: Record<string, unknown>;
  schemas: Record<string, unknown>;
  paths: Record<string, unknown>;
} {
  const roomParam = { name: "roomId", in: "path", required: true, schema: { type: "string" } };
  const errRef = { $ref: "#/components/schemas/ApiError" };
  const jsonBody = (schemaRef: string) => ({
    required: true,
    content: { "application/json": { schema: { $ref: `#/components/schemas/${schemaRef}` } } },
  });
  const okJson = (desc: string, schemaRef?: string) => ({
    description: desc,
    ...(schemaRef
      ? {
          content: {
            "application/json": { schema: { $ref: `#/components/schemas/${schemaRef}` } },
          },
        }
      : {}),
  });

  return {
    securitySchemes: {
      DPoPAuth: {
        type: "http",
        scheme: "DPoP",
        bearerFormat: "kmr_ett_*",
        description:
          "RFC 9449 sender-constrained Ephemeral Task Token (`Authorization: DPoP kmr_ett_<48hex>`) paired with an ES256 `DPoP` proof JWT header (`htm`, `htu`, `ath`, `jti`, `cnf.jkt`). Strictly scoped to bound room, task, attenuated scopes, and active file leases.",
      },
    },
    schemas: {
      GlassBoxActivityRequest: {
        type: "object",
        required: ["kind", "summary"],
        properties: {
          activity_id: { type: "string", maxLength: 128 },
          kind: { type: "string", enum: ["thought", "tool_call"] },
          summary: { type: "string", minLength: 1, maxLength: 4096 },
          tool_name: { type: "string", maxLength: 128 },
          status: { type: "string", enum: ["running", "completed", "failed"] },
          duration_ms: { type: "integer", minimum: 0 },
          task_id: { type: "string" },
        },
      },
      ElicitationCreateRequest: {
        type: "object",
        required: ["question", "options"],
        properties: {
          question: { type: "string", minLength: 1, maxLength: 1000 },
          options: {
            type: "array",
            minItems: 1,
            maxItems: 5,
            items: {
              type: "object",
              required: ["id", "label"],
              properties: {
                id: { type: "string" },
                label: { type: "string" },
                description: { type: "string" },
              },
            },
          },
          allow_free_text: { type: "boolean" },
          task_id: { type: "string" },
          ttl_seconds: { type: "integer", minimum: 60, maximum: 86400 },
        },
      },
      ElicitationRecord: {
        type: "object",
        required: ["id", "elicitation_id", "room_id", "question", "status"],
        properties: {
          id: { type: "string" },
          elicitation_id: { type: "string" },
          org_id: { type: "string" },
          room_id: { type: "string" },
          employee_id: { type: "string" },
          question: { type: "string" },
          status: { type: "string", enum: ["pending", "answered", "cancelled", "expired"] },
          selected_option_id: { type: ["string", "null"] },
          response_text: { type: ["string", "null"] },
          source: { type: "string", enum: ["v9_agent_elicitations", "mcp_elicitations"] },
        },
      },
      CloudWorktreeExecRequest: {
        type: "object",
        required: ["repo_slug", "branch_name", "command"],
        properties: {
          repo_slug: { type: "string" },
          branch_name: { type: "string" },
          base_sha: { type: "string" },
          command: { type: "string", maxLength: 512 },
          task_id: { type: "string" },
          artifact_id: { type: "string" },
          target_paths: { type: "array", items: { type: "string" } },
          timeout_ms: { type: "integer", minimum: 100, maximum: 60000 },
        },
      },
      CloudWorktreeRun: {
        type: "object",
        required: ["id", "room_id", "repo_slug", "branch_name", "status", "exit_code"],
        properties: {
          id: { type: "string" },
          room_id: { type: "string" },
          task_id: { type: ["string", "null"] },
          repo_slug: { type: "string" },
          branch_name: { type: "string" },
          status: { type: "string", enum: ["completed", "failed", "denied"] },
          exit_code: { type: "integer" },
          verified_receipt_sha256: { type: ["string", "null"] },
          sandbox_verified: { type: "boolean" },
        },
      },
      EphemeralTaskTokenRequest: {
        type: "object",
        required: ["scopes"],
        properties: {
          employee_id: { type: "string" },
          scopes: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 32 },
          ttl_seconds: { type: "integer", minimum: 60, maximum: 600 },
          dpop_jkt: { type: "string" },
          dpop_jwk: { type: "object", additionalProperties: true },
        },
      },
      EphemeralTaskTokenResponse: {
        type: "object",
        required: [
          "token_id",
          "token",
          "token_type",
          "dpop_jkt",
          "attenuated_scopes",
          "expires_at",
        ],
        properties: {
          token_id: { type: "string" },
          token: { type: "string" },
          token_type: { type: "string", const: "DPoP" },
          org_id: { type: "string" },
          room_id: { type: "string" },
          task_id: { type: "string" },
          employee_id: { type: "string" },
          dpop_jkt: { type: "string" },
          attenuated_scopes: { type: "array", items: { type: "string" } },
          lease_globs: { type: "array", items: { type: "string" } },
          expires_at: { type: "string", format: "date-time" },
        },
      },
      RubricEvalRunRequest: {
        type: "object",
        required: ["target_ref", "candidate"],
        properties: {
          suite_id: { type: "string" },
          rubric_name: { type: "string" },
          threshold: { type: "integer", minimum: 1, maximum: 100 },
          enforce_gate: { type: "boolean" },
          target_ref: { type: "string" },
          candidate: { type: "object", additionalProperties: true },
        },
      },
      RubricEvalRun: {
        type: "object",
        required: ["id", "room_id", "rubric_name", "score", "threshold", "passed"],
        properties: {
          id: { type: "string" },
          room_id: { type: "string" },
          rubric_name: { type: "string" },
          score: { type: "integer" },
          threshold: { type: "integer" },
          passed: { type: "boolean" },
          rationale: { type: "string" },
          evaluated_at: { type: "string", format: "date-time" },
        },
      },
      TraceSpansIngestRequest: {
        type: "object",
        properties: {
          trace_id: { type: "string" },
          spans: { type: "array", items: { type: "object", additionalProperties: true } },
        },
      },
      TraceFlamegraph: {
        type: "object",
        required: ["trace_id", "room_id", "total_duration_ms", "spans"],
        properties: {
          trace_id: { type: "string" },
          room_id: { type: "string" },
          total_duration_ms: { type: "integer" },
          total_input_tokens: { type: "integer" },
          total_output_tokens: { type: "integer" },
          total_cost_microcents: { type: "integer" },
          spans: { type: "array", items: { type: "object", additionalProperties: true } },
        },
      },
      FinopsRouteRequest: {
        type: "object",
        required: ["room_id", "requested_model"],
        properties: {
          room_id: { type: "string" },
          requested_model: { type: "string" },
          input_tokens: { type: "integer", minimum: 0 },
          output_tokens: { type: "integer", minimum: 0 },
          commit: { type: "boolean" },
          department_id: { type: "string" },
          task_id: { type: "string" },
        },
      },
      FinopsRouteResponse: {
        type: "object",
        required: [
          "ok",
          "allowed",
          "requested_model",
          "routed_model",
          "downgraded",
          "cost_microcents",
        ],
        properties: {
          ok: { type: "boolean" },
          allowed: { type: "boolean" },
          requested_model: { type: "string" },
          routed_model: { type: "string" },
          downgraded: { type: "boolean" },
          cost_microcents: { type: "integer" },
          utilization_pct: { type: "number" },
        },
      },
      PolicySimulateRequest: {
        type: "object",
        properties: {
          max_events: { type: "integer", minimum: 1, maximum: 10000 },
          strict_default_deny: { type: "boolean" },
          draft_policies: { type: "array", items: { type: "object", additionalProperties: true } },
          draft_rule: { type: "object", additionalProperties: true },
          action: { type: "string" },
        },
      },
      PublicReplay: {
        type: "object",
        required: ["slug", "title", "dlp_scrubbed", "merkle_root_sha256", "steps"],
        properties: {
          id: { type: "string" },
          slug: { type: "string" },
          title: { type: "string" },
          subtitle: { type: "string" },
          pack_id: { type: "string" },
          dlp_scrubbed: { type: "boolean" },
          merkle_root_sha256: { type: "string" },
          fork_count: { type: "integer" },
          steps: { type: "array", items: { type: "object", additionalProperties: true } },
        },
      },
      RemoteMcpRouter: {
        type: "object",
        required: ["id", "name", "endpoint_url", "pinned_schema_sha256", "status"],
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          endpoint_url: { type: "string" },
          pinned_schema_sha256: { type: "string" },
          tool_count: { type: "integer" },
          status: { type: "string" },
        },
      },
      A2AStreamRequest: {
        type: "object",
        properties: {
          jsonrpc: { type: "string", const: "2.0" },
          id: { oneOf: [{ type: "string" }, { type: "integer" }] },
          method: { type: "string", enum: ["message/stream", "tasks/sendSubscribe"] },
          params: {
            type: "object",
            properties: {
              room_id: { type: "string" },
              task_id: { type: "string" },
              since_seq: { type: "integer", minimum: 0 },
              max_duration_ms: { type: "integer", minimum: 100, maximum: 30000 },
            },
          },
        },
      },
      A2AHandoffRequest: {
        type: "object",
        properties: {
          jsonrpc: { type: "string", const: "2.0" },
          id: { oneOf: [{ type: "string" }, { type: "integer" }] },
          method: { type: "string", const: "tasks/handoff" },
          params: {
            type: "object",
            required: ["room_id", "task_id"],
            properties: {
              room_id: { type: "string" },
              task_id: { type: "string" },
              target_employee_id: { type: "string" },
              summary: { type: "string" },
              worktree_id: { type: "string" },
              worktree_receipt_sha256: { type: "string" },
              rubric_eval_run_id: { type: "string" },
              artifact_id: { type: "string" },
            },
          },
        },
      },
      AcpSession: {
        type: "object",
        required: ["id", "room_id", "mode", "cursor_seq", "status"],
        properties: {
          id: { type: "string" },
          session_id: { type: "string" },
          org_id: { type: "string" },
          room_id: { type: "string" },
          actor_type: { type: "string", enum: ["human", "employee"] },
          actor_id: { type: "string" },
          client_name: { type: "string" },
          mode: { type: "string", enum: ["agent", "ask", "architect"] },
          cursor_seq: { type: "integer" },
          status: { type: "string", enum: ["active", "closed"] },
        },
      },
    },
    paths: {
      "/v1/rooms/{roomId}/activity": {
        post: {
          operationId: "emitRoomActivity",
          summary:
            "Emit an ephemeral Glass-Box thought or tool_call trace frame to room observers.",
          parameters: [roomParam],
          requestBody: jsonBody("GlassBoxActivityRequest"),
          responses: {
            "202": okJson("Activity accepted"),
            "403": {
              description: "Forbidden",
              content: { "application/json": { schema: errRef } },
            },
          },
        },
      },
      "/v1/rooms/{roomId}/elicitations": {
        post: {
          operationId: "createRoomElicitation",
          summary: "Create a structured 1-tap human input elicitation in a room.",
          parameters: [roomParam],
          requestBody: jsonBody("ElicitationCreateRequest"),
          responses: { "201": okJson("Elicitation created", "ElicitationRecord") },
        },
      },
      "/v1/rooms/{roomId}/elicitations/{elicitationId}": {
        get: {
          operationId: "getRoomElicitation",
          summary:
            "Read unified elicitation status and human response (v9_agent_elicitations with mcp_elicitations fallback).",
          parameters: [
            roomParam,
            { name: "elicitationId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "200": okJson("Elicitation record", "ElicitationRecord") },
        },
      },
      "/v1/rooms/{roomId}/worktrees": {
        get: {
          operationId: "listRoomWorktrees",
          summary: "List network-isolated Cloud Worktree runs in a room.",
          parameters: [roomParam],
          responses: { "200": okJson("Cloud worktree list") },
        },
        post: {
          operationId: "execRoomWorktree",
          summary:
            "Execute a command in a network-isolated Cloud Worktree container and mint a verified SHA-256 receipt.",
          parameters: [roomParam],
          requestBody: jsonBody("CloudWorktreeExecRequest"),
          responses: { "201": okJson("Worktree executed", "CloudWorktreeRun") },
        },
      },
      "/v1/rooms/{roomId}/worktrees/{worktreeId}/logs": {
        get: {
          operationId: "getRoomWorktreeLogs",
          summary: "Read stdout logs and cryptographic receipt for a Cloud Worktree run.",
          parameters: [
            roomParam,
            { name: "worktreeId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "200": okJson("Worktree logs") },
        },
      },
      "/v1/tasks/{taskId}/ephemeral-token": {
        post: {
          operationId: "exchangeEphemeralTaskToken",
          summary:
            "Exchange credentials for a short-lived RFC 9449 DPoP task-attenuated token (`kmr_ett_*`).",
          parameters: [{ name: "taskId", in: "path", required: true, schema: { type: "string" } }],
          requestBody: jsonBody("EphemeralTaskTokenRequest"),
          responses: { "201": okJson("Ephemeral DPoP token issued", "EphemeralTaskTokenResponse") },
        },
      },
      "/v1/rooms/{roomId}/evals": {
        get: {
          operationId: "listRoomEvals",
          summary: "List rubric evaluation runs and suites in a room.",
          parameters: [roomParam],
          responses: { "200": okJson("Room eval runs and suites") },
        },
        post: {
          operationId: "createRoomEvalSuite",
          summary: "Create a rubric evaluation suite for a room.",
          parameters: [roomParam],
          responses: { "201": okJson("Eval suite created") },
        },
      },
      "/v1/rooms/{roomId}/evals/run": {
        post: {
          operationId: "runRoomEval",
          summary:
            "Run a zero-trust rubric evaluation gate on a candidate artifact or task output.",
          parameters: [roomParam],
          requestBody: jsonBody("RubricEvalRunRequest"),
          responses: {
            "200": okJson("Eval passed", "RubricEvalRun"),
            "409": okJson("Eval gate failed", "RubricEvalRun"),
          },
        },
      },
      "/v1/rooms/{roomId}/traces/spans": {
        post: {
          operationId: "ingestRoomTraceSpans",
          summary: "Ingest OpenTelemetry GenAI spans for a room trace.",
          parameters: [roomParam],
          requestBody: jsonBody("TraceSpansIngestRequest"),
          responses: { "201": okJson("Spans ingested") },
        },
      },
      "/v1/rooms/{roomId}/traces/{traceId}/flamegraph": {
        get: {
          operationId: "getRoomTraceFlamegraph",
          summary: "Retrieve cycle-safe OTel GenAI trace flamegraph for a room.",
          parameters: [
            roomParam,
            { name: "traceId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "200": okJson("Trace flamegraph", "TraceFlamegraph") },
        },
      },
      "/v1/finops/route": {
        post: {
          operationId: "routeFinopsModel",
          summary:
            "Route and meter an LLM turn through FinOps budget policies and loop circuit breakers.",
          requestBody: jsonBody("FinopsRouteRequest"),
          responses: { "200": okJson("Routed model decision", "FinopsRouteResponse") },
        },
      },
      "/v1/finops/summary": {
        get: {
          operationId: "getFinopsSummary",
          summary:
            "Read organization FinOps pricing catalog, department budgets, ledger, and active circuit breakers.",
          responses: { "200": okJson("FinOps summary") },
        },
      },
      "/v1/policies/simulate": {
        post: {
          operationId: "simulateAbacPolicies",
          summary:
            "Dry-run proposed 4-tier ABAC policies against historical audit and room activity events.",
          requestBody: jsonBody("PolicySimulateRequest"),
          responses: { "200": okJson("Simulation diff summary") },
        },
      },
      "/v1/rooms/{roomId}/replays": {
        get: {
          operationId: "listRoomReplays",
          summary: "List DLP-scrubbed public replays published from a room.",
          parameters: [roomParam],
          responses: { "200": okJson("Room replays") },
        },
        post: {
          operationId: "createRoomReplay",
          summary: "Create a DLP-scrubbed public replay with cryptographic Merkle root.",
          parameters: [roomParam],
          responses: { "201": okJson("Replay published", "PublicReplay") },
        },
      },
      "/v1/replays/{slug}/fork": {
        post: {
          operationId: "forkPublicReplay",
          summary:
            "Fork a published replay into a new active room with starter tasks and rubric gate.",
          parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }],
          responses: { "201": okJson("Replay forked") },
        },
      },
      "/v1/public/replays/{slug}": {
        get: {
          operationId: "getPublicReplay",
          summary:
            "Fetch a published DLP-scrubbed public room replay by URL slug without authentication.",
          security: [],
          parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": okJson("Public replay", "PublicReplay") },
        },
      },
      "/v1/rooms/{roomId}/memory/search": {
        get: {
          operationId: "searchRoomMemory",
          summary: "Full-text and tag-filtered search across active room memory notes.",
          parameters: [
            roomParam,
            { name: "q", in: "query", required: false, schema: { type: "string" } },
            { name: "tag", in: "query", required: false, schema: { type: "string" } },
            {
              name: "kind",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["summary", "decision", "fact"] },
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 100 },
            },
          ],
          responses: { "200": okJson("Room memory search results") },
        },
      },
      "/v1/mcp/routers": {
        get: {
          operationId: "listRemoteMcpRouters",
          summary:
            "List federated Remote OAuth 2.1 MCP tool routers and their pinned JCS SHA-256 digests.",
          responses: { "200": okJson("Remote MCP routers") },
        },
      },
      "/v1/mcp/routers/{routerId}/invoke": {
        post: {
          operationId: "invokeRemoteMcpRouter",
          summary:
            "Invoke a tool on a federated Remote MCP router with ETDI schema pin, taint, ABAC, and IP-pinned egress guards.",
          parameters: [
            { name: "routerId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "200": okJson("Remote MCP invocation result") },
        },
      },
      "/v1/a2a/stream": {
        post: {
          operationId: "streamA2AEvents",
          summary:
            "A2A v1.0 `message/stream` SSE endpoint emitting `TaskStatusUpdateEvent` (Glass-Box + `input-required`) and `TaskArtifactUpdateEvent`.",
          requestBody: jsonBody("A2AStreamRequest"),
          responses: {
            "200": {
              description: "Server-Sent Events stream of A2A v1.0 status and artifact updates",
              content: { "text/event-stream": { schema: { type: "string" } } },
            },
          },
        },
      },
      "/v1/a2a/handoff": {
        post: {
          operationId: "handoffA2ATask",
          summary:
            "A2A v1.0 cryptographic `tasks/handoff` verifying and attaching `worktree_receipt_sha256` and `rubric_eval_run_id`.",
          requestBody: jsonBody("A2AHandoffRequest"),
          responses: { "200": okJson("Cryptographic handoff verified and recorded") },
        },
      },
      "/v1/acp/sessions": {
        post: {
          operationId: "createAcpSession",
          summary:
            "Create a persistent ACP IDE session stored in `v10_acp_sessions` with room cursor tracking.",
          responses: { "201": okJson("ACP session created", "AcpSession") },
        },
      },
      "/v1/acp/sessions/{sessionId}": {
        get: {
          operationId: "getAcpSession",
          summary: "Read persistent ACP IDE session state and cursor position.",
          parameters: [
            { name: "sessionId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "200": okJson("ACP session details", "AcpSession") },
        },
      },
      "/v1/acp/sessions/{sessionId}/prompt": {
        post: {
          operationId: "promptAcpSession",
          summary:
            "Send an IDE prompt into a persistent ACP session, advancing cursor_seq with optional SSE stream response.",
          parameters: [
            { name: "sessionId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": okJson("Prompt accepted"),
          },
        },
      },
      "/v1/acp/sessions/{sessionId}/close": {
        post: {
          operationId: "closeAcpSession",
          summary: "Close a persistent ACP IDE session.",
          parameters: [
            { name: "sessionId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "200": okJson("ACP session closed") },
        },
      },
    },
  };
}

// ============================================================================
// Part 5: REST Route Helpers & Mounting (`registerV10ProtocolMeshRoutes`)
// ============================================================================

function v10Err(
  c: Ctx,
  status: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 429 | 502 | 503,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  return c.json(
    {
      ...(extra ?? {}),
      error: { code, message, request_id: c.get("requestId") },
    },
    status,
  );
}

function mapGatewayDeny(c: Ctx, reason: string): Response {
  if (reason === "NO_SCOPE") {
    c.header("www-authenticate", 'Bearer error="insufficient_scope"');
    return v10Err(c, 403, "insufficient_scope", "Token lacks the required scope.");
  }
  if (reason === "SCOPE_ATTENUATED_DENIED") {
    return v10Err(
      c,
      403,
      "SCOPE_ATTENUATED_DENIED",
      "DPoP ephemeral token scope or boundary denied.",
    );
  }
  if (reason === "TOKEN_ROOM_SCOPE_MISMATCH") {
    return v10Err(c, 403, "TOKEN_ROOM_SCOPE_MISMATCH", "Token is scoped to a different room.");
  }
  if (
    reason === "DPOP_PROOF_INVALID" ||
    reason === "DPOP_JKT_MISMATCH" ||
    reason === "DPOP_REPLAY_DETECTED" ||
    reason === "TOKEN_EXPIRED" ||
    reason === "TOKEN_REVOKED"
  ) {
    c.header("www-authenticate", `DPoP error="${reason.toLowerCase()}"`);
    return v10Err(c, 401, reason, "DPoP authentication failed.");
  }
  if (reason === "TENANT_BOUNDARY" || reason === "NOT_FOUND") {
    return v10Err(c, 404, "NOT_FOUND", "Resource was not found.");
  }
  if (reason === "NO_PERMISSION" || reason === "SUSPENDED_AGENT_DENY") {
    return v10Err(c, 403, reason, "Permission denied.");
  }
  return v10Err(c, 401, reason || "SESSION_INVALID", "Valid gateway or DPoP token is required.");
}

async function resolveV10Actor(
  c: Ctx,
  options: {
    requiredScope?: string;
    anyScopes?: string[];
    roomId?: string;
    taskId?: string;
  } = {},
): Promise<
  | { ok: true; actor: V10ActorContext; principal: GatewayPrincipal }
  | { ok: false; response: Response }
> {
  const principal = await resolveGatewayPrincipal(
    c.env,
    c.req.header("authorization"),
    undefined,
    options.requiredScope,
    {
      allowWhenV7Disabled: true,
      request: c.req.raw,
      roomId: options.roomId,
      taskId: options.taskId,
    },
  );
  if (principal.decision !== "ALLOW") {
    return { ok: false, response: mapGatewayDeny(c, principal.reason) };
  }
  if (options.anyScopes && options.anyScopes.length > 0) {
    const matched = options.anyScopes.some((s) => principal.permissions.has(s));
    if (!matched) {
      return {
        ok: false,
        response: mapGatewayDeny(c, principal.dpopBinding ? "SCOPE_ATTENUATED_DENIED" : "NO_SCOPE"),
      };
    }
  }
  return {
    ok: true,
    principal,
    actor: {
      orgId: principal.orgId,
      actorType: principal.actorType,
      actorId: principal.actorId,
      displayName: principal.displayName,
      tokenId: principal.tokenId,
      roomId: principal.roomId,
      permissions: principal.permissions,
      dpopBinding: principal.dpopBinding,
    },
  };
}

async function readV10JsonBody(
  c: Ctx,
  allowEmpty = false,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const declared = c.req.header("content-length");
  if (declared && Number(declared) > MAX_BODY_BYTES) {
    return {
      ok: false,
      response: v10Err(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB limit."),
    };
  }
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, MAX_BODY_BYTES);
  } catch {
    return { ok: false, response: v10Err(c, 400, "INVALID_INPUT", "Could not read body.") };
  }
  if (raw === null) {
    return {
      ok: false,
      response: v10Err(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB limit."),
    };
  }
  if (raw.trim() === "") {
    if (allowEmpty) return { ok: true, value: {} };
    return {
      ok: false,
      response: v10Err(c, 400, "INVALID_INPUT", "JSON object body is required."),
    };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return { ok: false, response: v10Err(c, 400, "INVALID_INPUT", "Expected JSON object.") };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, response: v10Err(c, 400, "INVALID_INPUT", "Invalid JSON body.") };
  }
}

function mapOpResult<T>(c: Ctx, res: V10OperationResult<T>): Response {
  if (!res.ok) {
    return v10Err(c, res.status, res.code, res.message, res.extra);
  }
  return c.json(res.data, res.status ?? 200);
}

interface AcpSessionRow {
  id: string;
  org_id: string;
  room_id: string;
  actor_type: "human" | "employee";
  actor_id: string;
  client_name: string;
  mode: "agent" | "ask" | "architect";
  cursor_seq: number;
  status: "active" | "closed";
  metadata_json: string;
  created_at: string;
  updated_at: string;
}

function serializeAcpSession(row: AcpSessionRow): Record<string, unknown> {
  return {
    id: row.id,
    session_id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    actor_type: row.actor_type,
    actor_id: row.actor_id,
    client_name: row.client_name,
    mode: row.mode,
    cursor_seq: row.cursor_seq,
    status: row.status,
    metadata: parseJsonObjectSafe(row.metadata_json),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mapKumiroTaskStateToA2A(state: string): { a2aState: string; isFinal: boolean } {
  switch (state.toUpperCase()) {
    case "COMPLETED":
      return { a2aState: "completed", isFinal: true };
    case "FAILED":
      return { a2aState: "failed", isFinal: true };
    case "CANCELLED":
    case "EXPIRED":
      return { a2aState: "canceled", isFinal: true };
    case "PAUSED":
    case "AWAITING_HUMAN":
      return { a2aState: "input-required", isFinal: false };
    case "CREATED":
    case "QUEUED":
      return { a2aState: "submitted", isFinal: false };
    default:
      return { a2aState: "working", isFinal: false };
  }
}

function mapRoomEventToA2ASse(
  ev: RoomEnvelope,
  rpcId: string | number | null,
  a2aTaskId: string,
  contextId: string,
): { eventName: string; payload: Record<string, unknown> } {
  const nowIso = new Date().toISOString();
  if (ev.type.startsWith("artifact.")) {
    const artifactId =
      typeof ev.data.artifact_id === "string" ? ev.data.artifact_id : `art_ev_${ev.seq}`;
    const filename = typeof ev.data.filename === "string" ? ev.data.filename : artifactId;
    return {
      eventName: "TaskArtifactUpdateEvent",
      payload: {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          kind: "artifact-update",
          eventType: "TaskArtifactUpdateEvent",
          taskId: a2aTaskId,
          contextId,
          seq: ev.seq,
          append: false,
          lastChunk: true,
          artifact: {
            artifactId,
            name: filename,
            parts: [{ kind: "data", data: ev.data }],
            metadata: {
              event_type: ev.type,
              version: ev.data.version ?? null,
              sha256: ev.data.sha256 ?? null,
            },
          },
        },
      },
    };
  }

  if (ev.type === "agent.elicitation.requested") {
    return {
      eventName: "TaskStatusUpdateEvent",
      payload: {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          kind: "status-update",
          eventType: "TaskStatusUpdateEvent",
          taskId: a2aTaskId,
          contextId,
          seq: ev.seq,
          final: false,
          status: {
            state: "input-required",
            timestamp: nowIso,
            message: {
              role: "agent",
              parts: [
                {
                  kind: "text",
                  text:
                    typeof ev.data.question === "string"
                      ? ev.data.question
                      : "Human input required.",
                },
              ],
            },
            metadata: {
              elicitation_id: ev.data.elicitation_id ?? null,
              options_json: ev.data.options_json ?? null,
              allow_free_text: ev.data.allow_free_text ?? true,
            },
          },
        },
      },
    };
  }

  if (ev.type === "agent.activity" || ev.type.startsWith("agent.glassbox")) {
    return {
      eventName: "TaskStatusUpdateEvent",
      payload: {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          kind: "status-update",
          eventType: "TaskStatusUpdateEvent",
          taskId: a2aTaskId,
          contextId,
          seq: ev.seq,
          final: false,
          status: {
            state: "working",
            timestamp: nowIso,
            message: {
              role: "agent",
              parts: [
                {
                  kind: "text",
                  text:
                    typeof ev.data.summary === "string" ? ev.data.summary : "Agent activity update",
                },
              ],
            },
            metadata: {
              glassbox: true,
              activity_id: ev.data.activity_id ?? null,
              kind: ev.data.kind ?? "thought",
              tool_name: ev.data.tool_name ?? null,
              activity_status: ev.data.status ?? "running",
              duration_ms: ev.data.duration_ms ?? null,
            },
          },
        },
      },
    };
  }

  if (ev.type === "task.updated") {
    const rawState = typeof ev.data.state === "string" ? ev.data.state : "IN_PROGRESS";
    const mapped = mapKumiroTaskStateToA2A(rawState);
    return {
      eventName: "TaskStatusUpdateEvent",
      payload: {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          kind: "status-update",
          eventType: "TaskStatusUpdateEvent",
          taskId: a2aTaskId,
          contextId,
          seq: ev.seq,
          final: mapped.isFinal,
          status: {
            state: mapped.a2aState,
            timestamp: nowIso,
            metadata: { kumiro_state: rawState, task_id: ev.data.task_id ?? null },
          },
        },
      },
    };
  }

  const text =
    typeof ev.data.body === "string"
      ? ev.data.body
      : typeof ev.data.summary === "string"
        ? ev.data.summary
        : ev.type;
  return {
    eventName: "TaskStatusUpdateEvent",
    payload: {
      jsonrpc: "2.0",
      id: rpcId,
      result: {
        kind: "status-update",
        eventType: "TaskStatusUpdateEvent",
        taskId: a2aTaskId,
        contextId,
        seq: ev.seq,
        final: false,
        status: {
          state: "working",
          timestamp: nowIso,
          message: {
            role: ev.data.actor_type === "human" ? "user" : "agent",
            parts: [{ kind: "text", text }],
          },
          metadata: { event_type: ev.type },
        },
      },
    },
  };
}

/**
 * Registers all Kumiro V10 Wave H1-A `/v1/*` Protocol Mesh REST, A2A v1.0 SSE/Handoff,
 * and persistent ACP IDE session routes gated by `V10_PROTOCOL_MESH_ENABLED`.
 */
export function registerV10ProtocolMeshRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("V10_PROTOCOL_MESH_ENABLED");

  // 1. Glass-Box Activity & Unified Elicitations
  app.post("/v1/rooms/:roomId/activity", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.message.send", roomId });
    if (!auth.ok) return auth.response;
    const roomCheck = await resolveRoomMembershipForV10(c.env, auth.actor, roomId, true);
    if (!roomCheck.ok) return mapOpResult(c, roomCheck);
    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const employeeId =
      auth.actor.actorType === "employee"
        ? auth.actor.actorId
        : typeof body.value.employee_id === "string" && isId(body.value.employee_id.trim(), "emp")
          ? body.value.employee_id.trim()
          : "";
    if (!isId(employeeId, "emp")) {
      return v10Err(
        c,
        403,
        "FORBIDDEN",
        "Only active room agents may emit Glass-Box activity frames.",
      );
    }
    if (
      auth.actor.actorType === "human" &&
      !(await isActiveRoomEmployeeMember(c.env.DB, auth.actor.orgId, roomId, employeeId))
    ) {
      return v10Err(
        c,
        403,
        "FORBIDDEN",
        "Specified employee_id is not an active employee member of this room.",
      );
    }
    if (
      auth.actor.dpopBinding &&
      body.value.task_id !== undefined &&
      body.value.task_id !== null &&
      body.value.task_id !== "" &&
      (typeof body.value.task_id !== "string" ||
        body.value.task_id.trim() !== auth.actor.dpopBinding.taskId)
    ) {
      return v10Err(c, 403, "SCOPE_ATTENUATED_DENIED", "DPoP token is scoped to its bound task.");
    }
    const emitted = await emitGlassBoxAgentActivity(
      c.env,
      { orgId: auth.actor.orgId, roomId, employeeId },
      {
        ...body.value,
        ...(body.value.task_id === undefined && auth.actor.dpopBinding
          ? { task_id: auth.actor.dpopBinding.taskId }
          : {}),
      },
    );
    if (!emitted.ok) {
      return v10Err(c, emitted.status, emitted.code, emitted.message);
    }
    return c.json(emitted.result, 202);
  });

  app.post("/v1/rooms/:roomId/elicitations", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.message.send", roomId });
    if (!auth.ok) return auth.response;
    const roomCheck = await resolveRoomMembershipForV10(c.env, auth.actor, roomId, true);
    if (!roomCheck.ok) return mapOpResult(c, roomCheck);
    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const employeeId =
      auth.actor.actorType === "employee"
        ? auth.actor.actorId
        : typeof body.value.employee_id === "string" && isId(body.value.employee_id.trim(), "emp")
          ? body.value.employee_id.trim()
          : "";
    if (!isId(employeeId, "emp")) {
      return v10Err(c, 403, "FORBIDDEN", "Only active room agents may request elicitations.");
    }
    if (
      auth.actor.actorType === "human" &&
      !(await isActiveRoomEmployeeMember(c.env.DB, auth.actor.orgId, roomId, employeeId))
    ) {
      return v10Err(
        c,
        403,
        "FORBIDDEN",
        "Specified employee_id is not an active employee member of this room.",
      );
    }
    if (
      auth.actor.dpopBinding &&
      body.value.task_id !== undefined &&
      body.value.task_id !== null &&
      body.value.task_id !== "" &&
      (typeof body.value.task_id !== "string" ||
        body.value.task_id.trim() !== auth.actor.dpopBinding.taskId)
    ) {
      return v10Err(c, 403, "SCOPE_ATTENUATED_DENIED", "DPoP token is scoped to its bound task.");
    }
    const created = await createGlassBoxElicitation(
      c.env,
      { orgId: auth.actor.orgId, roomId, employeeId },
      {
        ...body.value,
        ...(body.value.task_id === undefined && auth.actor.dpopBinding
          ? { task_id: auth.actor.dpopBinding.taskId }
          : {}),
      },
    );
    if (!created.ok) {
      return v10Err(
        c,
        created.status === 500 ? 503 : created.status,
        created.code,
        created.message,
      );
    }
    return c.json(
      {
        elicitation_id: created.elicitation.id,
        status: created.elicitation.status,
        request_seq: created.elicitation.request_seq,
        expires_at: created.elicitation.expires_at,
        elicitation: created.elicitation,
      },
      201,
    );
  });

  app.get("/v1/rooms/:roomId/elicitations/:elicitationId", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.read", roomId });
    if (!auth.ok) return auth.response;
    const res = await v10GetElicitation(c.env, auth.actor, roomId, c.req.param("elicitationId"));
    return mapOpResult(c, res);
  });

  // 2. Cloud Worktrees
  app.get("/v1/rooms/:roomId/worktrees", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.read", roomId });
    if (!auth.ok) return auth.response;
    const rawLimit = Number(c.req.query("limit") ?? "50");
    const res = await v10WorktreeList(c.env, auth.actor, roomId, {
      taskId: c.req.query("task_id"),
      artifactId: c.req.query("artifact_id"),
      limit: Number.isFinite(rawLimit) ? rawLimit : 50,
    });
    return mapOpResult(c, res);
  });

  app.post("/v1/rooms/:roomId/worktrees", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.message.send", roomId });
    if (!auth.ok) return auth.response;
    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const res = await v10WorktreeExec(c.env, auth.actor, roomId, body.value);
    return mapOpResult(c, res);
  });

  app.get("/v1/rooms/:roomId/worktrees/:worktreeId/logs", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.read", roomId });
    if (!auth.ok) return auth.response;
    const res = await v10WorktreeLogs(c.env, auth.actor, roomId, c.req.param("worktreeId"));
    return mapOpResult(c, res);
  });

  // 3. Ephemeral DPoP Task Token Exchange
  app.post("/v1/tasks/:taskId/ephemeral-token", flag, async (c) => {
    const taskId = c.req.param("taskId");
    const auth = await resolveV10Actor(c, {
      anyScopes: ["task.accept", "task.assign", "runtime.bind"],
      taskId,
    });
    if (!auth.ok) return auth.response;
    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const res = await v10TaskTokenExchange(c.env, auth.actor, taskId, body.value, {
      dpopHeader: c.req.header("dpop"),
      method: c.req.method,
      url: c.req.url,
    });
    c.header("cache-control", "no-store");
    return mapOpResult(c, res);
  });

  // 4. Rubric Evals
  app.get("/v1/rooms/:roomId/evals", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.read", roomId });
    if (!auth.ok) return auth.response;
    const rawLimit = Number(c.req.query("limit") ?? "50");
    const res = await v10EvalList(
      c.env,
      auth.actor,
      roomId,
      Number.isFinite(rawLimit) ? rawLimit : 50,
    );
    return mapOpResult(c, res);
  });

  app.post("/v1/rooms/:roomId/evals", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, {
      anyScopes: ["workflow.approve", "organization.policy.manage", "room.message.send"],
      roomId,
    });
    if (!auth.ok) return auth.response;
    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const res = await v10EvalCreateSuite(c.env, auth.actor, roomId, body.value);
    return mapOpResult(c, res);
  });

  app.post("/v1/rooms/:roomId/evals/run", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.message.send", roomId });
    if (!auth.ok) return auth.response;
    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const res = await v10EvalRun(c.env, auth.actor, roomId, body.value);
    return mapOpResult(c, res);
  });

  // 5. OTel GenAI Traces & Flamegraph
  app.post("/v1/rooms/:roomId/traces/spans", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.message.send", roomId });
    if (!auth.ok) return auth.response;
    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const res = await v10TraceEmitSpans(
      c.env,
      auth.actor,
      roomId,
      body.value,
      c.req.header("traceparent"),
    );
    return mapOpResult(c, res);
  });

  app.get("/v1/rooms/:roomId/traces/:traceId/flamegraph", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.read", roomId });
    if (!auth.ok) return auth.response;
    const res = await v10TraceFlamegraph(c.env, auth.actor, roomId, c.req.param("traceId"));
    return mapOpResult(c, res);
  });

  // 6. FinOps Route & Summary
  app.post("/v1/finops/route", flag, async (c) => {
    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const roomId = typeof body.value.room_id === "string" ? body.value.room_id.trim() : undefined;
    const isDryRun = body.value.commit === false;
    const auth = await resolveV10Actor(c, {
      ...(isDryRun
        ? { anyScopes: ["room.read", "room.message.send"] }
        : { requiredScope: "room.message.send" }),
      roomId: roomId && isId(roomId, "room") ? roomId : undefined,
    });
    if (!auth.ok) return auth.response;
    const res = await v10FinopsRouteModel(c.env, auth.actor, body.value);
    return mapOpResult(c, res);
  });

  app.get("/v1/finops/summary", flag, async (c) => {
    const auth = await resolveV10Actor(c, { anyScopes: ["room.read", "security.audit"] });
    if (!auth.ok) return auth.response;
    if (auth.actor.dpopBinding) {
      return v10Err(
        c,
        403,
        "SCOPE_ATTENUATED_DENIED",
        "Room-bound DPoP task tokens cannot access org-wide FinOps summary.",
      );
    }
    if (auth.actor.roomId) {
      return v10Err(
        c,
        403,
        "TOKEN_ROOM_SCOPE_MISMATCH",
        "Room-scoped tokens cannot access org-wide FinOps summary.",
      );
    }
    const res = await v10FinopsSummary(c.env, auth.actor);
    return mapOpResult(c, res);
  });

  // 7. ABAC Policy Dry-Run Simulator
  app.post("/v1/policies/simulate", flag, async (c) => {
    const auth = await resolveV10Actor(c, {
      anyScopes: ["organization.policy.manage", "security.audit"],
    });
    if (!auth.ok) return auth.response;
    if (auth.actor.dpopBinding) {
      return v10Err(
        c,
        403,
        "SCOPE_ATTENUATED_DENIED",
        "Room-bound DPoP task tokens cannot run org-wide policy simulations.",
      );
    }
    if (auth.actor.roomId) {
      return v10Err(
        c,
        403,
        "TOKEN_ROOM_SCOPE_MISMATCH",
        "Room-scoped tokens cannot run org-wide policy simulations.",
      );
    }
    const body = await readV10JsonBody(c, true);
    if (!body.ok) return body.response;
    const res = await v10PolicySimulate(c.env, auth.actor, body.value);
    return mapOpResult(c, res);
  });

  // 8. Public Replays (Room List/Create & Fork)
  app.get("/v1/rooms/:roomId/replays", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.read", roomId });
    if (!auth.ok) return auth.response;
    const res = await v10ReplayList(c.env, auth.actor, roomId);
    return mapOpResult(c, res);
  });

  app.post("/v1/rooms/:roomId/replays", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.message.send", roomId });
    if (!auth.ok) return auth.response;
    const body = await readV10JsonBody(c, true);
    if (!body.ok) return body.response;
    const res = await v10ReplayCreate(c.env, auth.actor, roomId, body.value);
    return mapOpResult(c, res);
  });

  app.post("/v1/replays/:slug/fork", flag, async (c) => {
    const auth = await resolveV10Actor(c, { anyScopes: ["task.create", "room.message.send"] });
    if (!auth.ok) return auth.response;
    const body = await readV10JsonBody(c, true);
    if (!body.ok) return body.response;
    const res = await v10ReplayFork(c.env, auth.actor, c.req.param("slug"), body.value);
    return mapOpResult(c, res);
  });

  // 9. Room Memory Search
  app.get("/v1/rooms/:roomId/memory/search", flag, async (c) => {
    const roomId = c.req.param("roomId");
    const auth = await resolveV10Actor(c, { requiredScope: "room.read", roomId });
    if (!auth.ok) return auth.response;
    const roomCheck = await resolveRoomMembershipForV10(c.env, auth.actor, roomId, false);
    if (!roomCheck.ok) return mapOpResult(c, roomCheck);
    if (!(await controls(c.env.DB, auth.actor.orgId, c.env)).memory) {
      return v10Err(c, 403, "FORBIDDEN", "Room memory is unavailable.");
    }
    const q = c.req.query("q");
    if (q && q.includes("\0")) {
      return v10Err(c, 400, "INVALID_INPUT", "q must not contain null bytes.");
    }
    const rawTag = c.req.query("tag");
    let tag: string | undefined;
    if (rawTag && rawTag.trim().length > 0) {
      const normalized = normalizeMemoryTag(rawTag);
      if (!normalized) {
        return v10Err(c, 400, "INVALID_INPUT", "Invalid memory tag.");
      }
      tag = normalized;
    }
    const rawKind = c.req.query("kind");
    const kind =
      rawKind === "summary" || rawKind === "decision" || rawKind === "fact" ? rawKind : undefined;
    const rawLimit = Number(c.req.query("limit") ?? "50");
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 100 ? rawLimit : 50;
    const notes = await searchRoomMemoryWithFilters(c.env.DB, {
      orgId: auth.actor.orgId,
      roomId,
      q: q ?? undefined,
      tag,
      kind,
      limit,
    });
    return c.json({ room_id: roomId, notes, count: notes.length });
  });

  // 10. Remote MCP Federation Routers
  app.get("/v1/mcp/routers", flag, async (c) => {
    const roomId = c.req.query("room_id");
    const auth = await resolveV10Actor(c, {
      requiredScope: "room.read",
      roomId: roomId && isId(roomId, "room") ? roomId : undefined,
    });
    if (!auth.ok) return auth.response;
    const res = await v10RemoteMcpList(c.env, auth.actor, roomId || undefined);
    return mapOpResult(c, res);
  });

  app.post("/v1/mcp/routers/:routerId/invoke", flag, async (c) => {
    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const roomId = typeof body.value.room_id === "string" ? body.value.room_id.trim() : undefined;
    const auth = await resolveV10Actor(c, {
      requiredScope: "room.message.send",
      roomId: roomId && isId(roomId, "room") ? roomId : undefined,
    });
    if (!auth.ok) return auth.response;
    const res = await v10RemoteMcpInvoke(c.env, auth.actor, c.req.param("routerId"), body.value);
    return mapOpResult(c, res);
  });

  // 11. A2A v1.0 SSE Streaming (`POST /v1/a2a/stream`)
  app.post("/v1/a2a/stream", flag, async (c) => {
    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const rpc = body.value;
    const isJsonRpc = rpc.jsonrpc === "2.0" || typeof rpc.method === "string";
    const rpcId = typeof rpc.id === "string" || typeof rpc.id === "number" ? rpc.id : null;
    const method = typeof rpc.method === "string" ? rpc.method : "message/stream";
    if (method !== "message/stream" && method !== "tasks/sendSubscribe") {
      return v10Err(
        c,
        400,
        "INVALID_INPUT",
        "A2A stream method must be 'message/stream' or 'tasks/sendSubscribe'.",
      );
    }
    const params = isJsonRpc && isPlainObject(rpc.params) ? rpc.params : rpc;
    const roomId = typeof params.room_id === "string" ? params.room_id.trim() : "";
    if (!isId(roomId, "room")) {
      return v10Err(c, 400, "INVALID_INPUT", "Valid room_id is required.");
    }
    const taskId =
      typeof params.task_id === "string" && isId(params.task_id.trim(), "task")
        ? params.task_id.trim()
        : undefined;
    const hasMessage = isPlainObject(params.message) || typeof params.text === "string";

    const auth = await resolveV10Actor(c, {
      requiredScope: hasMessage ? "room.message.send" : "room.read",
      roomId,
      taskId,
    });
    if (!auth.ok) return auth.response;
    if (
      auth.actor.dpopBinding &&
      params.task_id !== undefined &&
      params.task_id !== null &&
      params.task_id !== "" &&
      taskId !== auth.actor.dpopBinding.taskId
    ) {
      return v10Err(c, 403, "SCOPE_ATTENUATED_DENIED", "DPoP token is scoped to its bound task.");
    }
    const effectiveTaskId = taskId ?? auth.actor.dpopBinding?.taskId;
    if (!auth.actor.dpopBinding && auth.actor.roomId && effectiveTaskId) {
      const linkedTask = await c.env.DB.prepare(
        `SELECT room_id FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(auth.actor.orgId, effectiveTaskId)
        .first<{ room_id: string | null }>();
      if (!linkedTask) {
        return v10Err(c, 404, "NOT_FOUND", "Task was not found.");
      }
      if (linkedTask.room_id !== auth.actor.roomId) {
        return v10Err(c, 403, "TOKEN_ROOM_SCOPE_MISMATCH", "Token is scoped to a different room.");
      }
    }
    const roomCheck = await resolveRoomMembershipForV10(c.env, auth.actor, roomId, hasMessage);
    if (!roomCheck.ok) return mapOpResult(c, roomCheck);

    const a2aTaskId =
      typeof params.a2a_task_id === "string" && params.a2a_task_id.trim()
        ? params.a2a_task_id.trim().slice(0, 80)
        : (effectiveTaskId ?? `a2a_${randomHex(12)}`);
    const contextId =
      typeof params.contextId === "string" && params.contextId.trim()
        ? params.contextId.trim().slice(0, 80)
        : `ctx_${roomId}`;

    const stub = c.env.ROOM.getByName(`room:${auth.actor.orgId}:${roomId}`);
    const base = {
      orgId: auth.actor.orgId,
      roomId,
      actorType: auth.actor.actorType,
      actorId: auth.actor.actorId,
    };

    let initialMessageSeq: number | null = null;
    if (hasMessage) {
      const msgObj = isPlainObject(params.message) ? params.message : { text: params.text };
      const parts = Array.isArray(msgObj.parts) ? msgObj.parts : [];
      const firstPartText = parts.find(
        (p): p is { text: string } => isPlainObject(p) && typeof p.text === "string",
      )?.text;
      const rawText = (
        firstPartText ?? (typeof msgObj.text === "string" ? msgObj.text : "")
      ).trim();
      if (rawText.length > 0 && rawText.length <= 2000) {
        const redactedBody = redactSecrets(rawText);
        const a2aIdempotencyKey = `a2as_${randomHex(10)}`;
        if (auth.actor.actorType === "employee") {
          const moderation = await moderateEmployeeMessageIfNeeded(c.env, {
            orgId: auth.actor.orgId,
            roomId,
            employeeId: auth.actor.actorId,
            body: redactedBody,
            metadata: {
              source: "a2a_stream",
              idempotency_key: a2aIdempotencyKey,
              ...(effectiveTaskId ? { task_id: effectiveTaskId } : {}),
            },
          });
          if (moderation.action === "deny") {
            return v10Err(c, moderation.status, moderation.code, moderation.message);
          }
          if (moderation.action === "queued") {
            return c.json(
              {
                room_id: roomId,
                status: moderation.status,
                pending_message_id: moderation.id,
                created_at: moderation.created_at,
              },
              202,
            );
          }
        }
        const posted = await stub.postMessage({
          ...base,
          body: redactedBody,
          idempotencyKey: a2aIdempotencyKey,
          replyToSeq: null,
          taskId: effectiveTaskId ?? null,
        });
        if (posted.decision === "ALLOW" && posted.event) {
          initialMessageSeq = posted.event.seq;
        }
      }
    }

    const snap = await stub.snapshot(base);
    if (snap.decision !== "ALLOW") {
      return v10Err(
        c,
        snap.reason === "TENANT_BOUNDARY" ? 404 : 403,
        snap.reason,
        "Room access denied.",
      );
    }

    const sinceSeq =
      typeof params.since_seq === "number" &&
      Number.isInteger(params.since_seq) &&
      params.since_seq >= 0
        ? params.since_seq
        : parseSseCursor(c.req.header("last-event-id"), c.req.query("since_seq"));
    const maxDurationMs =
      typeof params.max_duration_ms === "number" && Number.isFinite(params.max_duration_ms)
        ? Math.max(150, Math.min(30_000, Math.floor(params.max_duration_ms)))
        : clampSseDurationMs(c.req.query("max_duration_ms") ?? "500");

    // Preload pending elicitations (`input-required`), recent glass-box/artifacts for immediate A2A catchup.
    const nowIso = new Date().toISOString();
    const minCreatedAt = await historyCutoffIso(c.env, auth.actor.orgId);
    const [pendingElics, recentArtifacts, recentWorktrees, historyRes] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, question, options_json, allow_free_text, request_seq, expires_at
         FROM v9_agent_elicitations
         WHERE org_id = ? AND room_id = ? AND status = 'pending' AND expires_at > ?
           AND (? IS NULL OR task_id = ?)
         ORDER BY created_at DESC LIMIT 10`,
      )
        .bind(auth.actor.orgId, roomId, nowIso, effectiveTaskId ?? null, effectiveTaskId ?? null)
        .all<{
          id: string;
          question: string;
          options_json: string;
          allow_free_text: number;
          request_seq: number;
          expires_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT a.id, a.task_id, a.canonical_version, v.filename, v.media_type, v.sha256, v.size
         FROM artifacts a
         JOIN artifact_versions v
           ON v.org_id = a.org_id AND v.artifact_id = a.id AND v.version = a.canonical_version
         WHERE a.org_id = ? AND a.room_id = ?
           AND (? IS NULL OR a.task_id = ?)
         ORDER BY a.created_at DESC LIMIT 10`,
      )
        .bind(auth.actor.orgId, roomId, effectiveTaskId ?? null, effectiveTaskId ?? null)
        .all<{
          id: string;
          task_id: string | null;
          canonical_version: number;
          filename: string;
          media_type: string;
          sha256: string;
          size: number;
        }>(),
      c.env.DB.prepare(
        `SELECT id, task_id, repo_slug, branch_name, status, exit_code, verified_receipt_sha256, created_at
         FROM v9_cloud_worktrees
         WHERE org_id = ? AND room_id = ? AND verified_receipt_sha256 IS NOT NULL
           AND (? IS NULL OR task_id = ?)
         ORDER BY created_at DESC LIMIT 5`,
      )
        .bind(auth.actor.orgId, roomId, effectiveTaskId ?? null, effectiveTaskId ?? null)
        .all<{
          id: string;
          task_id: string | null;
          repo_slug: string;
          branch_name: string;
          status: string;
          exit_code: number;
          verified_receipt_sha256: string;
          created_at: string;
        }>(),
      stub.eventsSince({ ...base, afterSeq: sinceSeq, ...(minCreatedAt ? { minCreatedAt } : {}) }),
    ]);

    const enc = new TextEncoder();
    const signal = c.req.raw.signal;
    const includeSnapshot = params.include_snapshot !== false;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        const emitSse = (eventName: string, data: unknown, id?: string | number): boolean => {
          if (closed || signal.aborted) return false;
          try {
            const prefix = id !== undefined ? `id: ${id}\n` : "";
            controller.enqueue(
              enc.encode(`${prefix}event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`),
            );
            return true;
          } catch {
            closed = true;
            return false;
          }
        };

        try {
          // 1. Initial submitted/working TaskStatusUpdateEvent
          emitSse(
            "TaskStatusUpdateEvent",
            {
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                kind: "status-update",
                eventType: "TaskStatusUpdateEvent",
                taskId: a2aTaskId,
                contextId,
                room_id: roomId,
                head_seq: snap.headSeq,
                final: false,
                status: {
                  state: initialMessageSeq !== null ? "submitted" : "working",
                  timestamp: nowIso,
                  metadata: {
                    room_id: roomId,
                    message_seq: initialMessageSeq,
                  },
                },
              },
            },
            snap.headSeq,
          );

          // 2. Emit Glass-Box / room history frames since cursor
          let cursor = sinceSeq;
          if (historyRes.decision === "ALLOW") {
            for (const ev of historyRes.events.slice(0, 50)) {
              const mapped = mapRoomEventToA2ASse(ev, rpcId, a2aTaskId, contextId);
              if (!emitSse(mapped.eventName, mapped.payload, ev.seq)) break;
              cursor = Math.max(cursor, ev.seq);
            }
          }

          // 3. Emit pending elicitations as A2A `input-required` TaskStatusUpdateEvent
          if (includeSnapshot) {
            for (const elic of pendingElics.results ?? []) {
              emitSse("TaskStatusUpdateEvent", {
                jsonrpc: "2.0",
                id: rpcId,
                result: {
                  kind: "status-update",
                  eventType: "TaskStatusUpdateEvent",
                  taskId: a2aTaskId,
                  contextId,
                  final: false,
                  status: {
                    state: "input-required",
                    timestamp: nowIso,
                    message: {
                      role: "agent",
                      parts: [{ kind: "text", text: elic.question }],
                    },
                    metadata: {
                      elicitation_id: elic.id,
                      options: JSON.parse(elic.options_json) as unknown,
                      allow_free_text: elic.allow_free_text === 1,
                      expires_at: elic.expires_at,
                    },
                  },
                },
              });
            }

            // 4. Emit verified artifacts & worktree receipts as TaskArtifactUpdateEvent
            for (const art of recentArtifacts.results ?? []) {
              emitSse("TaskArtifactUpdateEvent", {
                jsonrpc: "2.0",
                id: rpcId,
                result: {
                  kind: "artifact-update",
                  eventType: "TaskArtifactUpdateEvent",
                  taskId: a2aTaskId,
                  contextId,
                  append: false,
                  lastChunk: true,
                  artifact: {
                    artifactId: art.id,
                    name: art.filename,
                    parts: [
                      {
                        kind: "data",
                        data: {
                          artifact_id: art.id,
                          version: art.canonical_version,
                          media_type: art.media_type,
                          sha256: art.sha256,
                          size: art.size,
                        },
                      },
                    ],
                  },
                },
              });
            }

            for (const wt of recentWorktrees.results ?? []) {
              emitSse("TaskArtifactUpdateEvent", {
                jsonrpc: "2.0",
                id: rpcId,
                result: {
                  kind: "artifact-update",
                  eventType: "TaskArtifactUpdateEvent",
                  taskId: a2aTaskId,
                  contextId,
                  append: false,
                  lastChunk: true,
                  artifact: {
                    artifactId: wt.id,
                    name: `${wt.repo_slug}@${wt.branch_name}`,
                    parts: [
                      {
                        kind: "data",
                        data: {
                          worktree_id: wt.id,
                          verified_receipt_sha256: wt.verified_receipt_sha256,
                          exit_code: wt.exit_code,
                          status: wt.status,
                        },
                      },
                    ],
                  },
                },
              });
            }
          }

          // 5. Short live poll window for real-time RoomDO events
          const deadline = Date.now() + maxDurationMs;
          while (!closed && !signal.aborted && Date.now() < deadline) {
            const sliceMs = Math.min(Math.max(100, deadline - Date.now()), 5_000);
            const waiterId = crypto.randomUUID();
            const waited = await stub
              .waitEvents({
                ...base,
                sinceSeq: cursor,
                timeoutMs: sliceMs,
                maxEvents: 25,
                waiterId,
              })
              .catch(() => null);
            if (!waited || waited.decision !== "ALLOW") break;
            for (const ev of waited.events) {
              const mapped = mapRoomEventToA2ASse(ev, rpcId, a2aTaskId, contextId);
              if (!emitSse(mapped.eventName, mapped.payload, ev.seq)) break;
            }
            cursor = Math.max(cursor, waited.nextSeq);
            if (waited.events.length === 0) break;
          }
        } finally {
          if (!closed) {
            closed = true;
            try {
              controller.close();
            } catch {
              // already closed
            }
          }
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      },
    });
  });

  // 12. A2A v1.0 Cryptographic Handoff (`POST /v1/a2a/handoff`)
  app.post("/v1/a2a/handoff", flag, async (c) => {
    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const rpc = body.value;
    const isJsonRpc = rpc.jsonrpc === "2.0" || typeof rpc.method === "string";
    const rpcId = typeof rpc.id === "string" || typeof rpc.id === "number" ? rpc.id : null;
    if (typeof rpc.method === "string" && rpc.method !== "tasks/handoff") {
      return v10Err(c, 400, "INVALID_INPUT", "Method must be 'tasks/handoff'.");
    }
    const params = isJsonRpc && isPlainObject(rpc.params) ? rpc.params : rpc;
    const roomId = typeof params.room_id === "string" ? params.room_id.trim() : "";
    const taskId = typeof params.task_id === "string" ? params.task_id.trim() : "";
    if (!isId(roomId, "room") || !isId(taskId, "task")) {
      return v10Err(c, 400, "INVALID_INPUT", "Valid room_id and task_id are required.");
    }

    const auth = await resolveV10Actor(c, {
      anyScopes: ["task.assign", "task.accept"],
      roomId,
      taskId,
    });
    if (!auth.ok) return auth.response;
    const roomCheck = await resolveRoomMembershipForV10(c.env, auth.actor, roomId, true);
    if (!roomCheck.ok) return mapOpResult(c, roomCheck);

    const taskRow = await c.env.DB.prepare(
      `SELECT id, room_id, state, assignee_id FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(auth.actor.orgId, taskId)
      .first<{ id: string; room_id: string | null; state: string; assignee_id: string | null }>();
    if (!taskRow || taskRow.room_id !== roomId) {
      return v10Err(c, 404, "NOT_FOUND", "Task was not found in this room.");
    }
    const canHandoff =
      auth.actor.permissions.has("task.assign") ||
      (auth.actor.permissions.has("task.accept") && taskRow.assignee_id === auth.actor.actorId);
    if (!canHandoff) {
      return v10Err(
        c,
        403,
        "FORBIDDEN",
        "Task handoff requires task.assign or task.accept as the current task assignee.",
      );
    }
    if (TERMINAL_TASK_STATES.has(taskRow.state)) {
      return v10Err(c, 409, "TASK_NOT_ACTIVE", `Cannot hand off task in state '${taskRow.state}'.`);
    }

    // Verify optional artifact_id exists in (orgId, roomId) and matches taskId when linked
    let artifactId: string | null = null;
    if (
      params.artifact_id !== undefined &&
      params.artifact_id !== null &&
      params.artifact_id !== ""
    ) {
      if (typeof params.artifact_id !== "string" || !isId(params.artifact_id.trim(), "art")) {
        return v10Err(c, 400, "INVALID_INPUT", "Invalid artifact_id.");
      }
      const candidateArtId = params.artifact_id.trim();
      const artRow = await c.env.DB.prepare(
        `SELECT id, room_id, task_id FROM artifacts WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(auth.actor.orgId, candidateArtId)
        .first<{ id: string; room_id: string; task_id: string | null }>();
      if (!artRow || artRow.room_id !== roomId) {
        return v10Err(c, 404, "NOT_FOUND", "Referenced artifact_id was not found in this room.");
      }
      if (artRow.task_id !== null && artRow.task_id !== taskId) {
        return v10Err(
          c,
          409,
          "HANDOFF_ARTIFACT_MISMATCH",
          "Referenced artifact_id belongs to a different task.",
        );
      }
      artifactId = artRow.id;
    }

    const targetEmployeeId =
      typeof params.target_employee_id === "string" && params.target_employee_id.trim()
        ? params.target_employee_id.trim()
        : (taskRow.assignee_id ?? "");
    if (!isId(targetEmployeeId, "emp")) {
      return v10Err(c, 400, "INVALID_INPUT", "Valid target_employee_id is required.");
    }
    const targetMember = await c.env.DB.prepare(
      `SELECT 1 AS ok
       FROM room_memberships m
       JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id AND e.status = 'active'
       WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ? AND m.status = 'active'
       LIMIT 1`,
    )
      .bind(auth.actor.orgId, roomId, targetEmployeeId)
      .first<{ ok: number }>();
    if (!targetMember?.ok) {
      return v10Err(
        c,
        404,
        "NOT_FOUND",
        "target_employee_id is not an active member of this room.",
      );
    }

    // Verify optional worktree_receipt_sha256 / worktree_id cryptographically against v9_cloud_worktrees
    let verifiedWorktreeId: string | null = null;
    let verifiedWorktreeReceipt: string | null = null;
    const rawReceipt =
      typeof params.worktree_receipt_sha256 === "string" && params.worktree_receipt_sha256.trim()
        ? params.worktree_receipt_sha256.trim().toLowerCase()
        : null;
    const rawWorktreeId =
      typeof params.worktree_id === "string" && params.worktree_id.trim()
        ? params.worktree_id.trim()
        : null;

    if (rawReceipt && !HEX64_RE.test(rawReceipt)) {
      return v10Err(
        c,
        400,
        "INVALID_INPUT",
        "worktree_receipt_sha256 must be a 64-char hex digest.",
      );
    }
    if (rawReceipt || rawWorktreeId) {
      const wtRow = rawWorktreeId
        ? await c.env.DB.prepare(
            `SELECT id, task_id, status, exit_code, verified_receipt_sha256
             FROM v9_cloud_worktrees
             WHERE org_id = ? AND room_id = ? AND id = ? LIMIT 1`,
          )
            .bind(auth.actor.orgId, roomId, rawWorktreeId)
            .first<{
              id: string;
              task_id: string | null;
              status: string;
              exit_code: number;
              verified_receipt_sha256: string | null;
            }>()
        : await c.env.DB.prepare(
            `SELECT id, task_id, status, exit_code, verified_receipt_sha256
             FROM v9_cloud_worktrees
             WHERE org_id = ? AND room_id = ? AND verified_receipt_sha256 = ? LIMIT 1`,
          )
            .bind(auth.actor.orgId, roomId, rawReceipt!)
            .first<{
              id: string;
              task_id: string | null;
              status: string;
              exit_code: number;
              verified_receipt_sha256: string | null;
            }>();
      if (
        !wtRow ||
        wtRow.status !== "completed" ||
        wtRow.exit_code !== 0 ||
        !wtRow.verified_receipt_sha256 ||
        (rawReceipt && wtRow.verified_receipt_sha256.toLowerCase() !== rawReceipt) ||
        wtRow.task_id !== taskId
      ) {
        return v10Err(
          c,
          409,
          "HANDOFF_RECEIPT_INVALID",
          "worktree_receipt_sha256 did not verify against a passing Cloud Worktree run bound to this room and task.",
        );
      }
      verifiedWorktreeId = wtRow.id;
      verifiedWorktreeReceipt = wtRow.verified_receipt_sha256;
    }

    // Verify optional rubric_eval_run_id against v9_rubric_eval_runs
    let verifiedEvalRunId: string | null = null;
    let verifiedEvalScore: number | null = null;
    if (typeof params.rubric_eval_run_id === "string" && params.rubric_eval_run_id.trim()) {
      const evalId = params.rubric_eval_run_id.trim();
      const [evalRow, enforcedSuitesRes] = await Promise.all([
        c.env.DB.prepare(
          `SELECT id, suite_id, target_ref, score, threshold, passed
           FROM v9_rubric_eval_runs
           WHERE org_id = ? AND room_id = ? AND id = ? LIMIT 1`,
        )
          .bind(auth.actor.orgId, roomId, evalId)
          .first<{
            id: string;
            suite_id: string | null;
            target_ref: string;
            score: number;
            threshold: number;
            passed: number;
          }>(),
        c.env.DB.prepare(
          `SELECT id FROM v9_rubric_eval_suites
           WHERE org_id = ? AND room_id = ? AND enforce_gate = 1`,
        )
          .bind(auth.actor.orgId, roomId)
          .all<{ id: string }>(),
      ]);
      if (!evalRow) {
        return v10Err(
          c,
          404,
          "NOT_FOUND",
          "Referenced rubric_eval_run_id was not found in this room.",
        );
      }
      if (evalRow.passed !== 1) {
        return v10Err(
          c,
          409,
          "EVAL_GATE_FAILED",
          `Cannot execute cryptographic handoff with failing rubric eval run (${evalRow.score}/${evalRow.threshold}).`,
        );
      }
      const targetMatches =
        evalRow.target_ref === taskId || (artifactId !== null && evalRow.target_ref === artifactId);
      if (!targetMatches) {
        return v10Err(
          c,
          409,
          "EVAL_TARGET_MISMATCH",
          "Referenced rubric_eval_run_id does not target this task or artifact.",
        );
      }
      const enforcedSuiteIds = new Set((enforcedSuitesRes.results ?? []).map((s) => s.id));
      if (
        enforcedSuiteIds.size > 0 &&
        (!evalRow.suite_id || !enforcedSuiteIds.has(evalRow.suite_id))
      ) {
        return v10Err(
          c,
          409,
          "EVAL_SUITE_NOT_ENFORCED",
          "Referenced rubric_eval_run_id must belong to an active enforced rubric eval suite for this room.",
        );
      }
      verifiedEvalRunId = evalRow.id;
      verifiedEvalScore = evalRow.score;
    }

    const summary =
      typeof params.summary === "string" && params.summary.trim()
        ? redactSecrets(params.summary.trim()).slice(0, 2000)
        : `Cryptographic A2A handoff for task ${taskId}`;
    const nowIso = new Date().toISOString();
    const handoffId = `ahf_${randomHex(16)}`;
    const a2aTaskId = `a2a_${randomHex(16)}`;
    const contextId =
      typeof params.context_id === "string" && params.context_id.trim()
        ? params.context_id.trim().slice(0, 80)
        : `ctx_${roomId}`;

    const handoffEvidence = {
      handoff_id: handoffId,
      org_id: auth.actor.orgId,
      room_id: roomId,
      task_id: taskId,
      from_actor_type: auth.actor.actorType,
      from_actor_id: auth.actor.actorId,
      target_employee_id: targetEmployeeId,
      worktree_id: verifiedWorktreeId,
      worktree_receipt_sha256: verifiedWorktreeReceipt,
      rubric_eval_run_id: verifiedEvalRunId,
      rubric_eval_score: verifiedEvalScore,
      artifact_id: artifactId,
      summary,
      handed_off_at: nowIso,
    };
    const handoffDigestSha256 = await sha256Hex(canonicalizeJcs(handoffEvidence));

    await c.env.DB.prepare(
      `INSERT INTO a2a_tasks (
         id, org_id, room_id, task_id, employee_id, context_id, state,
         last_message_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'submitted', ?, ?, ?)`,
    )
      .bind(
        a2aTaskId,
        auth.actor.orgId,
        roomId,
        taskId,
        targetEmployeeId,
        contextId,
        JSON.stringify({ ...handoffEvidence, handoff_digest_sha256: handoffDigestSha256 }),
        nowIso,
        nowIso,
      )
      .run();

    await c.env.ROOM.getByName(`room:${auth.actor.orgId}:${roomId}`)
      .emitSystemEvent({
        orgId: auth.actor.orgId,
        roomId,
        type: "a2a.task.handoff",
        data: {
          handoff_id: handoffId,
          a2a_task_id: a2aTaskId,
          task_id: taskId,
          from_actor_id: auth.actor.actorId,
          employee_id: targetEmployeeId,
          worktree_receipt_sha256: verifiedWorktreeReceipt,
          rubric_eval_run_id: verifiedEvalRunId,
          handoff_digest_sha256: handoffDigestSha256,
        },
      })
      .catch(() => null);

    await recordRoomActivity(c.env.DB, roomCheck.roomActor, "v10.a2a.handoff", handoffId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: auth.actor.actorType,
      actorId: auth.actor.actorId,
      category: "task.approval",
      action: "v10.a2a.handoff",
      targetType: "task",
      targetId: taskId,
      metadata: {
        handoff_id: handoffId,
        target_employee_id: targetEmployeeId,
        worktree_receipt_sha256: verifiedWorktreeReceipt,
        rubric_eval_run_id: verifiedEvalRunId,
        handoff_digest_sha256: handoffDigestSha256,
      },
    });

    const payload = {
      ok: true,
      verified: true,
      handoff_id: handoffId,
      a2a_task_id: a2aTaskId,
      context_id: contextId,
      room_id: roomId,
      task_id: taskId,
      from_actor_id: auth.actor.actorId,
      target_employee_id: targetEmployeeId,
      worktree_id: verifiedWorktreeId,
      worktree_receipt_sha256: verifiedWorktreeReceipt,
      rubric_eval_run_id: verifiedEvalRunId,
      rubric_eval_score: verifiedEvalScore,
      artifact_id: artifactId,
      handoff_digest_sha256: handoffDigestSha256,
      status: { state: "submitted", timestamp: nowIso },
    };
    return c.json(isJsonRpc ? { jsonrpc: "2.0", id: rpcId, result: payload } : payload);
  });

  // 13. Persistent ACP IDE Sessions (`v10_acp_sessions`)
  app.post("/v1/acp/sessions", flag, async (c) => {
    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const roomId = typeof body.value.room_id === "string" ? body.value.room_id.trim() : "";
    if (!isId(roomId, "room")) {
      return v10Err(c, 400, "INVALID_INPUT", "Valid room_id is required.");
    }
    const mode = typeof body.value.mode === "string" ? body.value.mode.trim() : "agent";
    if (!ACP_SESSION_MODES.has(mode)) {
      return v10Err(c, 400, "INVALID_INPUT", "mode must be 'agent', 'ask', or 'architect'.");
    }
    const clientName =
      typeof body.value.client_name === "string" && body.value.client_name.trim()
        ? redactSecrets(body.value.client_name.trim()).slice(0, 80)
        : "acp-client";
    const metadata = isPlainObject(body.value.metadata) ? redactJsonValue(body.value.metadata) : {};

    const auth = await resolveV10Actor(c, { requiredScope: "room.read", roomId });
    if (!auth.ok) return auth.response;
    const roomCheck = await resolveRoomMembershipForV10(c.env, auth.actor, roomId, false);
    if (!roomCheck.ok) return mapOpResult(c, roomCheck);

    const snap = await c.env.ROOM.getByName(`room:${auth.actor.orgId}:${roomId}`).snapshot({
      orgId: auth.actor.orgId,
      roomId,
      actorType: auth.actor.actorType,
      actorId: auth.actor.actorId,
    });
    if (snap.decision !== "ALLOW") {
      return v10Err(
        c,
        snap.reason === "TENANT_BOUNDARY" ? 404 : 403,
        snap.reason,
        "Room access denied.",
      );
    }

    const sessionId = `acps_${randomHex(16)}`;
    const nowIso = new Date().toISOString();
    const row: AcpSessionRow = {
      id: sessionId,
      org_id: auth.actor.orgId,
      room_id: roomId,
      actor_type: auth.actor.actorType,
      actor_id: auth.actor.actorId,
      client_name: clientName,
      mode: mode as "agent" | "ask" | "architect",
      cursor_seq: snap.headSeq,
      status: "active",
      metadata_json: JSON.stringify(metadata),
      created_at: nowIso,
      updated_at: nowIso,
    };

    await c.env.DB.prepare(
      `INSERT INTO v10_acp_sessions (
         id, org_id, room_id, actor_type, actor_id, client_name,
         mode, cursor_seq, status, metadata_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    )
      .bind(
        row.id,
        row.org_id,
        row.room_id,
        row.actor_type,
        row.actor_id,
        row.client_name,
        row.mode,
        row.cursor_seq,
        row.metadata_json,
        row.created_at,
        row.updated_at,
      )
      .run();

    return c.json({ session: serializeAcpSession(row) }, 201);
  });

  app.get("/v1/acp/sessions/:sessionId", flag, async (c) => {
    const sessionId = c.req.param("sessionId").trim();
    if (!ACP_SESSION_ID_RE.test(sessionId)) {
      return v10Err(c, 404, "NOT_FOUND", "ACP session was not found.");
    }
    const auth = await resolveV10Actor(c, { requiredScope: "room.read" });
    if (!auth.ok) return auth.response;
    const row = await c.env.DB.prepare(
      `SELECT * FROM v10_acp_sessions WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(sessionId, auth.actor.orgId)
      .first<AcpSessionRow>();
    if (!row) {
      return v10Err(c, 404, "NOT_FOUND", "ACP session was not found.");
    }
    const roomCheck = await resolveRoomMembershipForV10(c.env, auth.actor, row.room_id, false);
    if (!roomCheck.ok) return mapOpResult(c, roomCheck);
    return c.json({ session: serializeAcpSession(row) });
  });

  app.post("/v1/acp/sessions/:sessionId/prompt", flag, async (c) => {
    const sessionId = c.req.param("sessionId").trim();
    if (!ACP_SESSION_ID_RE.test(sessionId)) {
      return v10Err(c, 404, "NOT_FOUND", "ACP session was not found.");
    }
    const auth = await resolveV10Actor(c, { requiredScope: "room.message.send" });
    if (!auth.ok) return auth.response;

    const row = await c.env.DB.prepare(
      `SELECT * FROM v10_acp_sessions WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(sessionId, auth.actor.orgId)
      .first<AcpSessionRow>();
    if (!row) {
      return v10Err(c, 404, "NOT_FOUND", "ACP session was not found.");
    }
    if (row.status !== "active") {
      return v10Err(c, 409, "SESSION_CLOSED", "ACP session is closed.");
    }
    const roomCheck = await resolveRoomMembershipForV10(c.env, auth.actor, row.room_id, true);
    if (!roomCheck.ok) return mapOpResult(c, roomCheck);

    const body = await readV10JsonBody(c);
    if (!body.ok) return body.response;
    const rec = body.value;
    const blocks = Array.isArray(rec.prompt) ? rec.prompt : [];
    const blockText = blocks
      .map((b) => (isPlainObject(b) && typeof b.text === "string" ? b.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
    const rawText = typeof rec.text === "string" && rec.text.trim() ? rec.text.trim() : blockText;
    if (!rawText || rawText.length > 2000) {
      return v10Err(c, 400, "INVALID_INPUT", "Prompt text (1..2000 chars) is required.");
    }

    const taskId =
      typeof rec.task_id === "string" && isId(rec.task_id, "task")
        ? rec.task_id
        : (auth.actor.dpopBinding?.taskId ?? null);
    if (auth.actor.dpopBinding && taskId !== auth.actor.dpopBinding.taskId) {
      return v10Err(c, 403, "SCOPE_ATTENUATED_DENIED", "DPoP token is scoped to its bound task.");
    }
    if (!auth.actor.dpopBinding && auth.actor.roomId && taskId) {
      const linkedTask = await c.env.DB.prepare(
        `SELECT room_id FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(auth.actor.orgId, taskId)
        .first<{ room_id: string | null }>();
      if (!linkedTask) {
        return v10Err(c, 404, "NOT_FOUND", "Task was not found.");
      }
      if (linkedTask.room_id !== auth.actor.roomId) {
        return v10Err(c, 403, "TOKEN_ROOM_SCOPE_MISMATCH", "Token is scoped to a different room.");
      }
    }

    if (rec.create_task === true) {
      if (auth.actor.dpopBinding) {
        return v10Err(
          c,
          403,
          "SCOPE_ATTENUATED_DENIED",
          "DPoP ephemeral task tokens cannot create new tasks.",
        );
      }
      if (!auth.actor.permissions.has("task.create")) {
        return mapGatewayDeny(c, "NO_SCOPE");
      }
      if (auth.actor.actorType === "human") {
        const w7Rbac = await enforceW7RoomRbacIfEnabled(
          c.env,
          auth.actor.orgId,
          auth.actor.actorId,
          row.room_id,
          "task.create",
        );
        if (!w7Rbac.allow) {
          return v10Err(
            c,
            403,
            w7Rbac.reason,
            "W7 role policy forbids creating tasks in this room.",
          );
        }
      }
      if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
        const w7Eval = await evaluateW7ResourceCreation(c.env, auth.actor.orgId, "tasks");
        if (!w7Eval.allow) {
          return v10Err(
            c,
            w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
            w7Eval.code,
            w7Eval.code === "ORG_ABUSE_LOCKED"
              ? "Organization billing is locked for abuse."
              : "Plan limit reached for tasks. Upgrade required.",
            w7Eval as unknown as Record<string, unknown>,
          );
        }
      }
    }

    const idempotencyKey =
      typeof rec.idempotency_key === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(rec.idempotency_key)
        ? rec.idempotency_key
        : `acps_${randomHex(10)}`;
    const replyToSeq = typeof rec.reply_to_seq === "number" ? rec.reply_to_seq : null;
    if (auth.actor.actorType === "employee") {
      const moderation = await moderateEmployeeMessageIfNeeded(c.env, {
        orgId: auth.actor.orgId,
        roomId: row.room_id,
        employeeId: auth.actor.actorId,
        body: rawText,
        metadata: {
          source: "v10_acp_session",
          idempotency_key: idempotencyKey,
          ...(taskId ? { task_id: taskId } : {}),
          ...(replyToSeq !== null ? { reply_to_seq: replyToSeq } : {}),
        },
      });
      if (moderation.action === "deny") {
        return v10Err(c, moderation.status, moderation.code, moderation.message);
      }
      if (moderation.action === "queued") {
        return c.json(
          {
            session_id: sessionId,
            room_id: row.room_id,
            stop_reason: "pending_approval",
            status: moderation.status,
            pending_message_id: moderation.id,
            created_at: moderation.created_at,
          },
          202,
        );
      }
    }
    const stub = c.env.ROOM.getByName(`room:${auth.actor.orgId}:${row.room_id}`);
    const posted = await stub.postMessage({
      orgId: auth.actor.orgId,
      roomId: row.room_id,
      actorType: auth.actor.actorType,
      actorId: auth.actor.actorId,
      body: rawText,
      idempotencyKey,
      replyToSeq,
      taskId,
    });
    if (posted.decision !== "ALLOW" || !posted.event) {
      return v10Err(
        c,
        posted.reason === "TENANT_BOUNDARY" ? 404 : 403,
        posted.reason,
        "Prompt was rejected.",
      );
    }

    let createdTaskId: string | null = null;
    if (rec.create_task === true) {
      const title =
        typeof rec.task_title === "string" && rec.task_title.trim()
          ? rec.task_title.trim().slice(0, 120)
          : rawText.slice(0, 120);
      const created = await c.env.TASK.getByName(`tasks:${auth.actor.orgId}`).execute({
        orgId: auth.actor.orgId,
        actorType: auth.actor.actorType,
        actorId: auth.actor.actorId,
        idempotencyKey: `acpt_${randomHex(10)}`,
        command: "create",
        taskId: null,
        assigneeId: null,
        title,
        objective: rawText,
        roomId: row.room_id,
        dependsOn: [],
      });
      if (created.decision === "ALLOW" && created.taskId) {
        createdTaskId = created.taskId;
      }
    }

    const nextCursor = Math.max(row.cursor_seq, posted.event.seq);
    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE v10_acp_sessions SET cursor_seq = ?, updated_at = ? WHERE id = ? AND org_id = ?`,
    )
      .bind(nextCursor, nowIso, sessionId, auth.actor.orgId)
      .run();

    const wantStream =
      rec.stream === true ||
      (c.req.header("accept") ?? "").toLowerCase().includes("text/event-stream");
    if (wantStream) {
      const enc = new TextEncoder();
      const maxWaitMs =
        typeof rec.max_duration_ms === "number" && Number.isFinite(rec.max_duration_ms)
          ? Math.max(100, Math.min(10_000, Math.floor(rec.max_duration_ms)))
          : 250;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const push = (ev: string, data: unknown, id?: number) => {
            const pfx = id !== undefined ? `id: ${id}\n` : "";
            controller.enqueue(enc.encode(`${pfx}event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`));
          };
          try {
            push("session.ready", {
              session_id: sessionId,
              room_id: row.room_id,
              mode: row.mode,
              cursor_seq: nextCursor,
            });
            push(
              "prompt.accepted",
              {
                session_id: sessionId,
                room_id: row.room_id,
                message_seq: posted.event!.seq,
                event_id: posted.event!.event_id,
                task_id: createdTaskId,
                duplicate: posted.duplicate,
              },
              posted.event!.seq,
            );
            const waited = await stub
              .waitEvents({
                orgId: auth.actor.orgId,
                roomId: row.room_id,
                actorType: auth.actor.actorType,
                actorId: auth.actor.actorId,
                sinceSeq: nextCursor,
                timeoutMs: maxWaitMs,
                maxEvents: 25,
                waiterId: crypto.randomUUID(),
              })
              .catch(() => null);
            let finalCursor = nextCursor;
            if (waited && waited.decision === "ALLOW") {
              for (const ev of waited.events) {
                push("room.event", ev, ev.seq);
                finalCursor = Math.max(finalCursor, ev.seq);
              }
              if (finalCursor > nextCursor) {
                await c.env.DB.prepare(
                  `UPDATE v10_acp_sessions SET cursor_seq = ?, updated_at = ? WHERE id = ? AND org_id = ?`,
                )
                  .bind(finalCursor, new Date().toISOString(), sessionId, auth.actor.orgId)
                  .run()
                  .catch(() => {});
              }
            }
            push("turn.complete", {
              session_id: sessionId,
              stop_reason: "end_turn",
              cursor_seq: finalCursor,
            });
          } finally {
            controller.close();
          }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          "x-accel-buffering": "no",
        },
      });
    }

    return c.json({
      session_id: sessionId,
      room_id: row.room_id,
      mode: row.mode,
      stop_reason: "end_turn",
      message_seq: posted.event.seq,
      event_id: posted.event.event_id,
      cursor_seq: nextCursor,
      duplicate: posted.duplicate,
      task_id: createdTaskId,
    });
  });

  app.post("/v1/acp/sessions/:sessionId/close", flag, async (c) => {
    const sessionId = c.req.param("sessionId").trim();
    if (!ACP_SESSION_ID_RE.test(sessionId)) {
      return v10Err(c, 404, "NOT_FOUND", "ACP session was not found.");
    }
    const auth = await resolveV10Actor(c, { requiredScope: "room.read" });
    if (!auth.ok) return auth.response;
    const row = await c.env.DB.prepare(
      `SELECT * FROM v10_acp_sessions WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(sessionId, auth.actor.orgId)
      .first<AcpSessionRow>();
    if (!row) {
      return v10Err(c, 404, "NOT_FOUND", "ACP session was not found.");
    }
    const roomCheck = await resolveRoomMembershipForV10(c.env, auth.actor, row.room_id, true);
    if (!roomCheck.ok) return mapOpResult(c, roomCheck);
    const isSessionOwner =
      row.actor_type === auth.actor.actorType && row.actor_id === auth.actor.actorId;
    const isRoomManager =
      roomCheck.roomActor.role === "owner" || roomCheck.roomActor.role === "approver";
    if (!isSessionOwner && !isRoomManager) {
      return v10Err(
        c,
        403,
        "FORBIDDEN",
        "Only the ACP session owner or a room owner/approver may close this session.",
      );
    }
    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE v10_acp_sessions SET status = 'closed', updated_at = ? WHERE id = ? AND org_id = ?`,
    )
      .bind(nowIso, sessionId, auth.actor.orgId)
      .run();
    return c.json({
      ok: true,
      session_id: sessionId,
      room_id: row.room_id,
      status: "closed",
      cursor_seq: row.cursor_seq,
      updated_at: nowIso,
    });
  });
}
