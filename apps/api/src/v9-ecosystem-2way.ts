import {
  isChangedPath,
  isId,
  isRepoSlug,
  redactSecrets,
  sameSecret,
  sha256Hex,
} from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { applyD1BookmarkHeader, openReadDbSession } from "./d1-session";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { bumped, controls, limitedBody } from "./platform-control";
import { recordRoomActivity, type RoomActor } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import {
  isSpeculativeBranchRoom,
  recordSpeculativeShadowOutbound,
} from "./v10-time-travel-branching";
import { enforceV9AbacAndCapabilitySandboxIfEnabled } from "./v9-abac-simulator";
import {
  canonicalizeJcs,
  enforceAgentEgressPolicyIfEnabled,
  enforceContextTaintGuardIfEnabled,
  enforcePinnedToolSchemaIfEnabled,
  markRoomTaintedFromExternalInboundIfEnabled,
} from "./v9-agent-firewall";
import { decryptOrgEnvelopeV2, encryptOrgEnvelopeV2, KmsEnvelopeError } from "./v9-finops-kms-v2";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import {
  enforceW7RoomRbacIfEnabled,
  isOrgAbuseLocked,
  resolveW7HumanRole,
} from "./w7-team-enterprise-growth";
import {
  createIpPinnedFetch,
  EgressDnsRebindError,
  fetchWithTimeout,
  hmacSha256Hex,
  resolveAndPinSafeEgressTarget,
} from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;
type EcosystemErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 500 | 502 | 503;

const MAX_MUTATION_BODY_BYTES = 65_536;
const MAX_MCP_UPSTREAM_RESPONSE_BYTES = 262_144;
const MCP_INVOKE_TIMEOUT_MS = 8_000;
const WEBHOOK_RATE_LIMIT_PER_MIN = 120;
const WEBHOOK_REPLAY_WINDOW_MS = 300_000;
const READONLY_SCOPES = new Set(["room.read", "task.read", "artifact.read"]);

const LINEAR_SESSION_STATES = [
  "pending",
  "active",
  "awaiting_input",
  "completed",
  "error",
] as const;
export type V9LinearSessionState = (typeof LINEAR_SESSION_STATES)[number];
const LINEAR_STATE_SET = new Set<string>(LINEAR_SESSION_STATES);

const FIGMA_PIN_STATUSES = ["open", "in_progress", "resolved"] as const;
export type V9FigmaPinStatus = (typeof FIGMA_PIN_STATUSES)[number];
const FIGMA_STATUS_SET = new Set<string>(FIGMA_PIN_STATUSES);

const GITHUB_PR_REVIEW_EVENTS = ["COMMENT", "REQUEST_CHANGES", "APPROVE"] as const;
export type V9GithubPrReviewEvent = (typeof GITHUB_PR_REVIEW_EVENTS)[number];
const GITHUB_REVIEW_EVENT_SET = new Set<string>(GITHUB_PR_REVIEW_EVENTS);

export interface V9LinearAgentSessionRow {
  id: string;
  org_id: string;
  room_id: string;
  connector_id: string | null;
  linear_session_id: string;
  linear_issue_key: string;
  agent_name: string;
  state: V9LinearSessionState;
  last_event_id: string | null;
  summary: string;
  payload_json: string;
  created_at: string;
  updated_at: string;
}

export interface V9FigmaFramePinRow {
  id: string;
  org_id: string;
  room_id: string;
  frame_name: string;
  figma_node_id: string;
  x_pct: number;
  y_pct: number;
  comment: string;
  assignee_agent: string;
  linear_issue_key: string | null;
  status: V9FigmaPinStatus;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface FigmaSpatialPinRecord {
  id: string;
  org_id: string;
  room_id: string;
  frame_name: string;
  figma_node_id: string;
  x_pct: number;
  y_pct: number;
  comment: string;
  assignee_agent: string;
  linear_issue_key: string | null;
  status: V9FigmaPinStatus;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface RemoteMcpToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface V9RemoteMcpRouterRow {
  id: string;
  org_id: string;
  room_id: string | null;
  name: string;
  endpoint_url: string;
  oauth_flow: string;
  secret_enc?: string | null;
  pinned_schema_sha256: string;
  tools_json: string;
  tool_count: number;
  status: "active" | "paused" | "drift_blocked";
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface RemoteMcpRouterRecord {
  id: string;
  org_id: string;
  room_id: string | null;
  name: string;
  endpoint_url: string;
  oauth_flow: string;
  pinned_schema_sha256: string;
  tool_count: number;
  tools: RemoteMcpToolDefinition[];
  status: "active" | "paused" | "drift_blocked";
  created_at: string;
  updated_at: string;
}

interface InboundConnectorLookupRow {
  id: string;
  org_id: string;
  room_id: string;
  provider: string;
  mode: string;
  target_ref: string;
  secret_enc: string;
  status: "active" | "paused";
  org_status: string;
  room_status: string;
}

export interface V9Ecosystem2WayOptions {
  fetcher?: typeof fetch;
  dnsFetcher?: typeof fetch;
}

let testEcosystemFetcher: typeof fetch | null = null;
let testEcosystemDnsFetcher: typeof fetch | null = null;

/** Injects a custom outbound HTTP fetch implementation for V9 N5-A ecosystem tests. */
export function setV9EcosystemFetchForTests(fetcher: typeof fetch | null): void {
  testEcosystemFetcher = fetcher;
}

/** Injects a custom DNS-over-HTTPS fetch implementation for V9 N5-A SSRF/IP-pinning tests. */
export function setV9EcosystemDnsFetchForTests(dnsFetcher: typeof fetch | null): void {
  testEcosystemDnsFetcher = dnsFetcher;
}

function getActiveFetcher(override?: typeof fetch): typeof fetch {
  return testEcosystemFetcher ?? override ?? ((input, init) => globalThis.fetch(input, init));
}

function getActiveDnsFetcher(override?: typeof fetch): typeof fetch {
  return testEcosystemDnsFetcher ?? override ?? ((input, init) => globalThis.fetch(input, init));
}

function jsonErr(
  c: Ctx,
  status: EcosystemErrorStatus,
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
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function redactJsonValue(
  value: unknown,
  extraSecrets: readonly string[] = [],
  depth = 0,
  maxDepth = 8,
): unknown {
  if (typeof value === "string") {
    return redactSecrets(value, extraSecrets);
  }
  if (depth >= maxDepth) {
    if (Array.isArray(value) || isPlainObject(value)) {
      return "[MAX_DEPTH_REDACTED]";
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, extraSecrets, depth + 1, maxDepth));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const cleanKey = redactSecrets(k, extraSecrets);
      out[cleanKey] = redactJsonValue(v, extraSecrets, depth + 1, maxDepth);
    }
    return out;
  }
  return value;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseToolsJsonSafe(raw: string): RemoteMcpToolDefinition[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: RemoteMcpToolDefinition[] = [];
    for (const entry of parsed) {
      if (!isPlainObject(entry) || typeof entry.name !== "string") continue;
      out.push({
        name: entry.name,
        description: typeof entry.description === "string" ? entry.description : "",
        input_schema: isPlainObject(entry.input_schema) ? entry.input_schema : {},
      });
    }
    return out;
  } catch {
    return [];
  }
}

function serializeLinearSession(row: V9LinearAgentSessionRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    connector_id: row.connector_id,
    linear_session_id: row.linear_session_id,
    linear_issue_key: row.linear_issue_key,
    agent_name: row.agent_name,
    state: row.state,
    last_event_id: row.last_event_id,
    summary: row.summary,
    payload: parseJsonObjectSafe(row.payload_json),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serializeFigmaPin(row: V9FigmaFramePinRow): FigmaSpatialPinRecord {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    frame_name: row.frame_name,
    figma_node_id: row.figma_node_id,
    x_pct: row.x_pct,
    y_pct: row.y_pct,
    comment: row.comment,
    assignee_agent: row.assignee_agent,
    linear_issue_key: row.linear_issue_key,
    status: row.status,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serializeRemoteMcpRouter(row: V9RemoteMcpRouterRow): RemoteMcpRouterRecord {
  const tools = parseToolsJsonSafe(row.tools_json);
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    name: row.name,
    endpoint_url: row.endpoint_url,
    oauth_flow: row.oauth_flow,
    pinned_schema_sha256: row.pinned_schema_sha256,
    tool_count: row.tool_count,
    tools,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function readBoundedRawBody(
  c: Ctx,
): Promise<{ ok: true; raw: string } | { ok: false; response: Response }> {
  const declaredLen = c.req.header("content-length");
  if (declaredLen !== undefined && declaredLen.trim() !== "") {
    const parsedLen = Number(declaredLen);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > MAX_MUTATION_BODY_BYTES) {
      return {
        ok: false,
        response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB limit."),
      };
    }
  }
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, MAX_MUTATION_BODY_BYTES);
  } catch {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "Invalid request body."),
    };
  }
  if (raw === null) {
    return {
      ok: false,
      response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB limit."),
    };
  }
  return { ok: true, raw };
}

async function readBoundedJsonObject(
  c: Ctx,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const bodyRes = await readBoundedRawBody(c);
  if (!bodyRes.ok) return bodyRes;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyRes.raw);
  } catch {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "Valid JSON object body is required."),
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

async function enforceOrgGovernanceLocks(c: Ctx, orgId: string): Promise<Response | null> {
  if (await isOrgAbuseLocked(c.env.DB, orgId)) {
    return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
  }
  const orgControls = await controls(c.env.DB, orgId, c.env);
  if (orgControls.locked) {
    return jsonErr(c, 403, "ORG_LOCKED", "Organization is locked.");
  }
  return null;
}

function mapPrincipalDenialResponse(c: Ctx, reason: string, fallbackMessage: string): Response {
  if (reason === "TENANT_BOUNDARY") {
    return jsonErr(c, 404, "NOT_FOUND", "Resource was not found.");
  }
  if (reason === "CSRF_INVALID") {
    return jsonErr(c, 403, "CSRF_INVALID", "Valid CSRF double-submit token is required.");
  }
  if (reason === "SESSION_INVALID" || reason === "SESSION_EXPIRED") {
    return jsonErr(c, 401, reason, "Authentication failed.");
  }
  return jsonErr(c, 403, "FORBIDDEN", fallbackMessage);
}

async function authorizeEcosystemRoom(c: Ctx, scope = "room.read"): Promise<Response | RoomActor> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
  }

  const principal = await resolveHttpPrincipal(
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
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    return mapPrincipalDenialResponse(c, principal.reason, "Permission denied.");
  }

  const actor = await w2RoomAccess(c, scope);
  if (actor instanceof Response) {
    return actor;
  }
  if (actor.role === "agent_readonly" && !READONLY_SCOPES.has(scope)) {
    return jsonErr(c, 403, "FORBIDDEN", "Read-only agents cannot perform mutations.");
  }

  const lockErr = await enforceOrgGovernanceLocks(c, actor.orgId);
  if (lockErr) return lockErr;

  return actor;
}

async function isActiveHumanOrgOwnerOrAdmin(
  env: Env,
  orgId: string,
  userId: string,
): Promise<{ exists: boolean; allowed: boolean }> {
  const [orgRow, memberRow, described] = await Promise.all([
    env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active'`,
    )
      .bind(orgId)
      .first<{ created_by_user_id: string }>(),
    env.DB.prepare(
      `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
    )
      .bind(orgId, userId)
      .first<{ role: string; status: string }>(),
    env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
      orgId,
      actorType: "human",
      actorId: userId,
    }),
  ]);

  if (!orgRow) {
    return { exists: false, allowed: false };
  }

  const isPrimaryOwner = orgRow.created_by_user_id === userId;
  const memberRoleAllowed =
    memberRow !== null
      ? memberRow.status === "active" && (memberRow.role === "owner" || memberRow.role === "admin")
      : isPrimaryOwner ||
        (described.decision === "ALLOW" &&
          (described.roles[0] === "owner" || described.roles[0] === "admin"));
  const isActiveAdmin = isPrimaryOwner
    ? memberRow === null || memberRow.status === "active"
    : memberRoleAllowed;

  if (!isActiveAdmin) {
    return { exists: true, allowed: false };
  }

  if (isUltraFlagEnabled(env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(env, orgId, userId);
    if (!w7Role.active || (w7Role.role !== "owner" && w7Role.role !== "admin")) {
      return { exists: true, allowed: false };
    }
  }

  return { exists: true, allowed: true };
}

async function requireHumanRoomManagerOrApprover(c: Ctx): Promise<Response | RoomActor> {
  const actor = await authorizeEcosystemRoom(c, "room.read");
  if (actor instanceof Response) return actor;
  if (actor.actorType !== "human") {
    return jsonErr(
      c,
      403,
      "FORBIDDEN",
      "Human room owner, approver, or organization admin is required.",
    );
  }
  if (actor.role === "owner" || actor.role === "approver") {
    return actor;
  }
  const orgAdmin = await isActiveHumanOrgOwnerOrAdmin(c.env, actor.orgId, actor.actorId);
  if (!orgAdmin.allowed) {
    return jsonErr(
      c,
      403,
      "FORBIDDEN",
      "Human room owner, approver, or organization admin permission is required.",
    );
  }
  return actor;
}

async function requireHumanOrgOwnerOrAdmin(
  c: Ctx,
): Promise<{ ok: true; orgId: string; userId: string } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  let principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "organization.policy.manage",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" && principal.reason === "NO_SCOPE") {
    principal = await resolveHttpPrincipal(
      c.env,
      orgId,
      c.req.header("authorization"),
      c.req.header("x-employee-id"),
      "security.audit",
      {
        cookieHeader: c.req.header("cookie"),
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token"),
        request: c.req.raw,
      },
    );
  }

  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    return {
      ok: false,
      response: mapPrincipalDenialResponse(
        c,
        principal.reason,
        "Active organization owner or admin human session is required.",
      ),
    };
  }
  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Human owner or admin operator is required."),
    };
  }

  const check = await isActiveHumanOrgOwnerOrAdmin(c.env, orgId, principal.actorId);
  if (!check.exists) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }
  if (!check.allowed) {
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

  const lockErr = await enforceOrgGovernanceLocks(c, orgId);
  if (lockErr) {
    return { ok: false, response: lockErr };
  }

  return { ok: true, orgId, userId: principal.actorId };
}

async function authorizeEcosystemOrgMemberOrAgent(
  c: Ctx,
  scope: "room.read" | "room.message.send",
): Promise<
  | { ok: true; orgId: string; actorType: "human" | "employee"; actorId: string }
  | { ok: false; response: Response }
> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const principal = await resolveHttpPrincipal(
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
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    return {
      ok: false,
      response: mapPrincipalDenialResponse(c, principal.reason, "Permission denied."),
    };
  }

  const orgRow = await c.env.DB.prepare(
    `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
  )
    .bind(orgId)
    .first<{ created_by_user_id: string }>();
  if (!orgRow) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  if (principal.actorType === "human") {
    const memberRow = await c.env.DB.prepare(
      `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(orgId, principal.actorId)
      .first<{ status: string }>();
    const activeMember = memberRow
      ? memberRow.status === "active"
      : orgRow.created_by_user_id === principal.actorId;
    if (!activeMember) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "Active organization membership is required."),
      };
    }
    if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
      const w7Role = await resolveW7HumanRole(c.env, orgId, principal.actorId);
      if (!w7Role.active) {
        return {
          ok: false,
          response: jsonErr(c, 403, "FORBIDDEN", "Active W7 organization membership is required."),
        };
      }
    }
  } else {
    const empRow = await c.env.DB.prepare(
      `SELECT id FROM employees WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId, principal.actorId)
      .first<{ id: string }>();
    if (!empRow) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "Active employee membership is required."),
      };
    }
    const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
      orgId,
      actorType: "employee",
      actorId: principal.actorId,
      action: scope,
      resourceType: "organization",
      resourceId: orgId,
    });
    if (permission.decision !== "ALLOW") {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "Permission denied."),
      };
    }
  }

  const lockErr = await enforceOrgGovernanceLocks(c, orgId);
  if (lockErr) {
    return { ok: false, response: lockErr };
  }

  return {
    ok: true,
    orgId,
    actorType: principal.actorType,
    actorId: principal.actorId,
  };
}

async function verifyConstantTimeHmacSha256(
  secret: string,
  sigHeader: string,
  rawBody: string,
): Promise<boolean> {
  const normalized = sigHeader.trim().toLowerCase();
  if (!normalized) return false;
  const candidateHex = normalized.startsWith("sha256=") ? normalized.slice(7) : normalized;
  if (!/^[0-9a-f]{64}$/.test(candidateHex)) {
    return false;
  }
  const expectedHex = (await hmacSha256Hex(secret, rawBody)).toLowerCase();
  return sameSecret(expectedHex, candidateHex);
}

async function decryptEcosystemSecret(env: Env, orgId: string, stored: string): Promise<string> {
  if (stored === "shredded:v2") {
    throw new KmsEnvelopeError(
      "KMS_ORG_CRYPTO_SHREDDED",
      "Organization secret has been permanently crypto-shredded.",
      410,
    );
  }
  if (stored.startsWith("enc:v1:") && isUltraFlagEnabled(env, "V9_FINOPS_ROUTER_KMS_V2_ENABLED")) {
    const shredded = await env.DB.prepare(
      `SELECT 1 FROM v9_org_kms_deks WHERE org_id = ? AND status = 'shredded' LIMIT 1`,
    )
      .bind(orgId)
      .first()
      .catch(() => null);
    if (shredded) {
      throw new KmsEnvelopeError(
        "KMS_ORG_CRYPTO_SHREDDED",
        "Organization DEKs have been permanently crypto-shredded.",
        410,
      );
    }
  }
  return decryptOrgEnvelopeV2(env, orgId, stored);
}

function areWebhookTimestampsFresh(candidates: readonly unknown[], nowMs = Date.now()): boolean {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) {
      continue;
    }
    if (typeof candidate === "string" && candidate.trim() === "") {
      continue;
    }
    let epochMs: number;
    if (typeof candidate === "number") {
      if (!Number.isFinite(candidate) || candidate <= 0) {
        return false;
      }
      epochMs = candidate >= 1e11 ? candidate : candidate * 1000;
    } else if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (!Number.isFinite(num) || num <= 0) {
          return false;
        }
        epochMs = num >= 1e11 ? num : num * 1000;
      } else {
        const parsedMs = Date.parse(trimmed);
        if (!Number.isFinite(parsedMs)) {
          return false;
        }
        epochMs = parsedMs;
      }
    } else {
      return false;
    }
    if (Math.abs(nowMs - epochMs) > WEBHOOK_REPLAY_WINDOW_MS) {
      return false;
    }
  }
  return true;
}

function mapKmsDecryptError(c: Ctx, err: unknown): Response {
  if (err instanceof KmsEnvelopeError) {
    if (err.code === "KMS_KEK_UNCONFIGURED") {
      return jsonErr(
        c,
        503,
        "WEBHOOK_ENCRYPTION_UNCONFIGURED",
        "Master KEK or WEBHOOK_ENCRYPTION_KEY (>=16 chars) is required.",
      );
    }
    const status: EcosystemErrorStatus =
      err.httpStatus === 400 ||
      err.httpStatus === 403 ||
      err.httpStatus === 404 ||
      err.httpStatus === 410 ||
      err.httpStatus === 503
        ? err.httpStatus
        : 500;
    return jsonErr(c, status, err.code, err.message);
  }
  return jsonErr(c, 503, "WEBHOOK_SECRET_UNAVAILABLE", "Secret decryption failed.");
}

function extractLinearFieldsFromPayload(payload: Record<string, unknown>): {
  linearSessionId: string | null;
  linearIssueKey: string | null;
  agentName: string;
  state: string;
  summary: string;
} {
  const dataObj = isPlainObject(payload.data) ? payload.data : null;
  const sessionObj = isPlainObject(payload.agentSession)
    ? payload.agentSession
    : dataObj && isPlainObject(dataObj.agentSession)
      ? dataObj.agentSession
      : null;
  const issueObj = isPlainObject(payload.issue)
    ? payload.issue
    : dataObj && isPlainObject(dataObj.issue)
      ? dataObj.issue
      : sessionObj && isPlainObject(sessionObj.issue)
        ? sessionObj.issue
        : null;

  const pickNonEmpty = (...candidates: unknown[]): string | null => {
    for (const c of candidates) {
      if (typeof c === "string" && c.trim().length > 0) {
        return c.trim();
      }
    }
    return null;
  };

  const linearSessionId = pickNonEmpty(
    payload.linear_session_id,
    payload.agentSessionId,
    sessionObj?.id,
    dataObj?.linear_session_id,
    dataObj?.agentSessionId,
    dataObj?.id,
  );

  const linearIssueKey = pickNonEmpty(
    payload.linear_issue_key,
    payload.issue_key,
    payload.issueIdentifier,
    issueObj?.identifier,
    sessionObj?.issueIdentifier,
    dataObj?.linear_issue_key,
    dataObj?.issueIdentifier,
  );

  const agentName =
    pickNonEmpty(
      payload.agent_name,
      payload.agentName,
      sessionObj?.agentName,
      dataObj?.agent_name,
      dataObj?.agentName,
    ) ?? "Kumiro Agent";

  const state =
    pickNonEmpty(payload.state, sessionObj?.state, dataObj?.state)?.toLowerCase() ?? "active";

  const summary =
    pickNonEmpty(payload.summary, sessionObj?.summary, dataObj?.summary, payload.prompt) ?? "";

  return {
    linearSessionId,
    linearIssueKey,
    agentName,
    state,
    summary,
  };
}

function extractFigmaCommentText(rawComment: unknown): string | null {
  if (typeof rawComment === "string") {
    const trimmed = rawComment.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(rawComment)) {
    const parts: string[] = [];
    for (const fragment of rawComment) {
      if (typeof fragment === "string" && fragment.trim()) {
        parts.push(fragment.trim());
      } else if (
        isPlainObject(fragment) &&
        typeof fragment.text === "string" &&
        fragment.text.trim()
      ) {
        parts.push(fragment.text.trim());
      }
    }
    const joined = parts.join(" ").trim();
    return joined.length > 0 ? joined : null;
  }
  return null;
}

function validateAndNormalizeMcpTools(
  rawTools: unknown,
  options: { allowEmpty?: boolean } = {},
): { ok: true; tools: RemoteMcpToolDefinition[] } | { ok: false; message: string } {
  if (!Array.isArray(rawTools)) {
    return { ok: false, message: "tools must be an array of MCP tool definitions." };
  }
  const minLen = options.allowEmpty ? 0 : 1;
  if (rawTools.length < minLen || rawTools.length > 64) {
    return {
      ok: false,
      message: options.allowEmpty
        ? "live_tools_schema must contain between 0 and 64 tools."
        : "tools must contain between 1 and 64 tool definitions.",
    };
  }

  const seenNames = new Set<string>();
  const normalized: RemoteMcpToolDefinition[] = [];
  for (const item of rawTools) {
    if (!isPlainObject(item)) {
      return { ok: false, message: "Each MCP tool definition must be a JSON object." };
    }
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name || name.length > 128) {
      return { ok: false, message: "Each MCP tool must have a name between 1 and 128 characters." };
    }
    if (seenNames.has(name)) {
      return { ok: false, message: `Duplicate MCP tool name '${name}' is not allowed.` };
    }
    seenNames.add(name);

    if (item.description !== undefined && typeof item.description !== "string") {
      return { ok: false, message: `Tool '${name}' description must be a string.` };
    }
    const description = typeof item.description === "string" ? item.description : "";
    if (description.length > 4096) {
      return { ok: false, message: `Tool '${name}' description exceeds 4096 character limit.` };
    }

    const rawSchema =
      item.input_schema !== undefined
        ? item.input_schema
        : item.inputSchema !== undefined
          ? item.inputSchema
          : {};
    if (!isPlainObject(rawSchema)) {
      return { ok: false, message: `Tool '${name}' input_schema must be a JSON object.` };
    }

    try {
      canonicalizeJcs(rawSchema);
    } catch {
      return { ok: false, message: `Tool '${name}' input_schema contains invalid JSON values.` };
    }

    normalized.push({
      name,
      description,
      input_schema: rawSchema,
    });
  }

  normalized.sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, tools: normalized };
}

/** Computes deterministic RFC 8785 JCS SHA-256 (`sha256:<64hex>`) over normalized MCP tool schemas. */
export async function computePinnedMcpToolsSha256(
  tools: readonly RemoteMcpToolDefinition[],
): Promise<string> {
  const sortedTools = [...tools]
    .map((tool) => ({
      name: tool.name.trim(),
      description: tool.description ?? "",
      input_schema: tool.input_schema ?? {},
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const jcs = canonicalizeJcs(sortedTools);
  const digest = await sha256Hex(jcs);
  return `sha256:${digest}`;
}

async function upsertLinearAgentSession(
  db: D1Database,
  input: {
    orgId: string;
    roomId: string;
    connectorId: string | null;
    linearSessionId: string;
    linearIssueKey: string;
    agentName: string;
    state: V9LinearSessionState;
    lastEventId: string | null;
    summary: string;
    payloadJson: string;
  },
): Promise<
  | { ok: true; created: boolean; row: V9LinearAgentSessionRow }
  | { ok: false; code: "LINEAR_SESSION_ROOM_CONFLICT" }
> {
  const existing = await db
    .prepare(
      `SELECT * FROM v9_linear_agent_sessions
       WHERE org_id = ? AND linear_session_id = ?
       LIMIT 1`,
    )
    .bind(input.orgId, input.linearSessionId)
    .first<V9LinearAgentSessionRow>();

  if (existing && existing.room_id !== input.roomId) {
    return { ok: false, code: "LINEAR_SESSION_ROOM_CONFLICT" };
  }

  const nowIso = new Date().toISOString();
  const id = existing?.id ?? `v9ls_${randomHex(16)}`;
  const saved = await db
    .prepare(
      `INSERT INTO v9_linear_agent_sessions (
         id, org_id, room_id, connector_id, linear_session_id, linear_issue_key,
         agent_name, state, last_event_id, summary, payload_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id, linear_session_id) DO UPDATE SET
         connector_id = COALESCE(excluded.connector_id, v9_linear_agent_sessions.connector_id),
         linear_issue_key = excluded.linear_issue_key,
         agent_name = excluded.agent_name,
         state = excluded.state,
         last_event_id = COALESCE(excluded.last_event_id, v9_linear_agent_sessions.last_event_id),
         summary = excluded.summary,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at
       WHERE v9_linear_agent_sessions.room_id = excluded.room_id
       RETURNING *`,
    )
    .bind(
      id,
      input.orgId,
      input.roomId,
      input.connectorId,
      input.linearSessionId,
      input.linearIssueKey,
      input.agentName,
      input.state,
      input.lastEventId,
      input.summary,
      input.payloadJson,
      nowIso,
      nowIso,
    )
    .first<V9LinearAgentSessionRow>();

  if (!saved) {
    return { ok: false, code: "LINEAR_SESSION_ROOM_CONFLICT" };
  }

  return { ok: true, created: !existing, row: saved };
}

async function handleCreateMcpRouter(
  c: Ctx,
  input: {
    orgId: string;
    forcedRoomId: string | null;
    actorId: string;
    roomActor: RoomActor | null;
    dnsFetcher: typeof fetch;
  },
): Promise<Response> {
  const parsedBody = await readBoundedJsonObject(c);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.value;

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length < 1 || name.length > 120) {
    return jsonErr(c, 400, "INVALID_INPUT", "name must be between 1 and 120 characters.");
  }

  const endpointUrl = typeof body.endpoint_url === "string" ? body.endpoint_url.trim() : "";
  if (!endpointUrl || endpointUrl.length > 2048) {
    return jsonErr(c, 400, "INVALID_INPUT", "endpoint_url is required.");
  }
  const urlCheck = await resolveAndPinSafeEgressTarget(endpointUrl, input.dnsFetcher, {
    requireDnsAnswer: true,
  });
  if (!urlCheck.ok) {
    return jsonErr(
      c,
      400,
      urlCheck.reason,
      "MCP router endpoint_url was rejected by HTTPS/SSRF security policy.",
    );
  }
  if (urlCheck.pinnedIps.length === 0) {
    return jsonErr(
      c,
      400,
      "SSRF_DNS_UNRESOLVED",
      "MCP router endpoint_url could not be resolved to a safe public IP address.",
    );
  }

  let resolvedRoomId = input.forcedRoomId;
  if (resolvedRoomId === null && body.room_id !== undefined && body.room_id !== null) {
    if (typeof body.room_id !== "string" || !isId(body.room_id.trim(), "room")) {
      return jsonErr(c, 400, "INVALID_INPUT", "room_id must be a valid room ID when provided.");
    }
    const candidateRoomId = body.room_id.trim();
    const roomRow = await c.env.DB.prepare(
      `SELECT id FROM rooms WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(input.orgId, candidateRoomId)
      .first<{ id: string }>();
    if (!roomRow) {
      return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
    }
    resolvedRoomId = candidateRoomId;
  }

  let oauthFlow = "OAuth 2.1 PKCE + DPoP";
  if (body.oauth_flow !== undefined) {
    if (typeof body.oauth_flow !== "string") {
      return jsonErr(c, 400, "INVALID_INPUT", "oauth_flow must be a string.");
    }
    const trimmedFlow = body.oauth_flow.trim();
    if (trimmedFlow.length < 1 || trimmedFlow.length > 120) {
      return jsonErr(c, 400, "INVALID_INPUT", "oauth_flow must be between 1 and 120 characters.");
    }
    oauthFlow = trimmedFlow;
  }

  const toolsCheck = validateAndNormalizeMcpTools(body.tools);
  if (!toolsCheck.ok) {
    return jsonErr(c, 400, "INVALID_INPUT", toolsCheck.message);
  }

  let secretEnc: string | null = null;
  if (body.bearer_secret !== undefined && body.bearer_secret !== null) {
    if (typeof body.bearer_secret !== "string") {
      return jsonErr(c, 400, "INVALID_INPUT", "bearer_secret must be a string when provided.");
    }
    const trimmedSecret = body.bearer_secret.trim();
    if (trimmedSecret.length === 0 || trimmedSecret.length > 4096) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "bearer_secret must be between 1 and 4096 characters when provided.",
      );
    }
    try {
      secretEnc = await encryptOrgEnvelopeV2(c.env, input.orgId, trimmedSecret);
    } catch (err) {
      return mapKmsDecryptError(c, err);
    }
  }

  const pinnedSchemaSha256 = await computePinnedMcpToolsSha256(toolsCheck.tools);
  const id = `v9mcp_${randomHex(16)}`;
  const nowIso = new Date().toISOString();

  const saved = await c.env.DB.prepare(
    `INSERT INTO v9_remote_mcp_routers (
       id, org_id, room_id, name, endpoint_url, oauth_flow, secret_enc,
       pinned_schema_sha256, tools_json, tool_count, status, created_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
     RETURNING id, org_id, room_id, name, endpoint_url, oauth_flow, pinned_schema_sha256,
               tools_json, tool_count, status, created_by, created_at, updated_at`,
  )
    .bind(
      id,
      input.orgId,
      resolvedRoomId,
      redactSecrets(name),
      urlCheck.url.toString(),
      oauthFlow,
      secretEnc,
      pinnedSchemaSha256,
      JSON.stringify(toolsCheck.tools),
      toolsCheck.tools.length,
      input.actorId,
      nowIso,
      nowIso,
    )
    .first<V9RemoteMcpRouterRow>();

  if (input.roomActor) {
    await recordRoomActivity(
      c.env.DB,
      input.roomActor,
      "v9.mcp.router.created",
      `${saved!.id}:${saved!.name}`,
    );
  }
  await recordSensitiveAuditIfEnabled(c.env, {
    orgId: input.orgId,
    actorType: "human",
    actorId: input.actorId,
    category: "role.change",
    action: "v9.mcp.router.created",
    targetType: "v9_remote_mcp_router",
    targetId: saved!.id,
    metadata: {
      room_id: resolvedRoomId,
      name: saved!.name,
      endpoint_url: saved!.endpoint_url,
      oauth_flow: saved!.oauth_flow,
      pinned_schema_sha256: pinnedSchemaSha256,
      tool_count: toolsCheck.tools.length,
      has_bearer_secret: secretEnc !== null,
    },
  });

  c.header("cache-control", "no-store");
  return c.json({ router: serializeRemoteMcpRouter(saved!) }, 201);
}

async function handleInvokeMcpRouter(
  c: Ctx,
  input: {
    orgId: string;
    routeRoomId: string | null;
    actorType: "human" | "employee";
    actorId: string;
    roomActor: RoomActor | null;
    baseFetcher: typeof fetch;
    dnsFetcher: typeof fetch;
  },
): Promise<Response> {
  const routerId = c.req.param("routerId").trim();
  if (!routerId) {
    return jsonErr(c, 404, "NOT_FOUND", "Remote MCP router was not found.");
  }

  const parsedBody = await readBoundedJsonObject(c);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.value;

  const router = await (
    input.routeRoomId
      ? c.env.DB.prepare(
          `SELECT * FROM v9_remote_mcp_routers
           WHERE org_id = ? AND id = ? AND (room_id = ? OR room_id IS NULL)
           LIMIT 1`,
        ).bind(input.orgId, routerId, input.routeRoomId)
      : c.env.DB.prepare(
          `SELECT * FROM v9_remote_mcp_routers
           WHERE org_id = ? AND id = ?
           LIMIT 1`,
        ).bind(input.orgId, routerId)
  ).first<V9RemoteMcpRouterRow>();

  if (!router) {
    return jsonErr(c, 404, "NOT_FOUND", "Remote MCP router was not found.");
  }

  let suppliedRoomId: string | null = null;
  if (body.room_id !== undefined && body.room_id !== null) {
    if (typeof body.room_id !== "string" || !isId(body.room_id.trim(), "room")) {
      return jsonErr(c, 400, "INVALID_INPUT", "room_id must be a valid room ID when provided.");
    }
    suppliedRoomId = body.room_id.trim();
    if (input.routeRoomId && suppliedRoomId !== input.routeRoomId) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "body.room_id must match route roomId when invoking via a room-scoped endpoint.",
      );
    }
    if (router.room_id && suppliedRoomId !== router.room_id) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "body.room_id does not match the router's assigned room_id.",
      );
    }
    const roomAccessRow = await c.env.DB.prepare(
      `SELECT o.created_by_user_id AS owner,
              rr.role AS room_role,
              EXISTS(
                SELECT 1 FROM room_memberships m
                WHERE m.org_id = r.org_id AND m.room_id = r.id
                  AND m.employee_id = ? AND m.status = 'active'
              ) AS joined,
              EXISTS(
                SELECT 1 FROM organization_human_memberships h
                WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
              ) AS active_human,
              (
                SELECT h.role FROM organization_human_memberships h
                WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
                LIMIT 1
              ) AS org_role
       FROM rooms r
       JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
       LEFT JOIN room_roles rr
         ON rr.org_id = r.org_id AND rr.room_id = r.id
        AND rr.actor_type = ? AND rr.actor_id = ?
       WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'
       LIMIT 1`,
    )
      .bind(
        input.actorId,
        input.actorId,
        input.actorId,
        input.actorType,
        input.actorId,
        input.orgId,
        suppliedRoomId,
      )
      .first<{
        owner: string;
        room_role: RoomActor["role"] | null;
        joined: number;
        active_human: number;
        org_role: string | null;
      }>();
    if (!roomAccessRow) {
      return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
    }
    if (input.actorType === "employee") {
      if (!roomAccessRow.joined || roomAccessRow.room_role === "agent_readonly") {
        return jsonErr(c, 403, "FORBIDDEN", "Employee does not have write access to room_id.");
      }
    } else {
      const isOrgManager =
        input.actorId === roomAccessRow.owner ||
        roomAccessRow.org_role === "owner" ||
        roomAccessRow.org_role === "admin";
      if (!isOrgManager && !(roomAccessRow.active_human === 1 && roomAccessRow.room_role)) {
        return jsonErr(c, 403, "FORBIDDEN", "Caller does not have access to room_id.");
      }
      const w7Rbac = await enforceW7RoomRbacIfEnabled(
        c.env,
        input.orgId,
        input.actorId,
        suppliedRoomId,
        "room.message.send",
      );
      if (!w7Rbac.allow) {
        return jsonErr(c, 403, "FORBIDDEN", "W7 room RBAC denied access to room_id.");
      }
    }
  }

  if (!input.routeRoomId && !suppliedRoomId && router.room_id && input.actorType === "employee") {
    const membership = await c.env.DB.prepare(
      `SELECT m.status AS member_status,
              (SELECT rr.role FROM room_roles rr
               WHERE rr.org_id = m.org_id AND rr.room_id = m.room_id
                 AND rr.actor_type = 'employee' AND rr.actor_id = m.employee_id
               LIMIT 1) AS room_role
       FROM room_memberships m
       JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id AND r.status = 'active'
       WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ? AND m.status = 'active'
       LIMIT 1`,
    )
      .bind(input.orgId, router.room_id, input.actorId)
      .first<{ member_status: string; room_role: string | null }>();
    if (!membership || membership.room_role === "agent_readonly") {
      return jsonErr(c, 403, "FORBIDDEN", "Employee does not have write access to router room.");
    }
  }

  if (router.status === "paused") {
    return jsonErr(c, 409, "ROUTER_PAUSED", "Remote MCP router is paused.");
  }
  if (router.status === "drift_blocked") {
    return jsonErr(
      c,
      409,
      "TOOL_SCHEMA_DRIFT_DETECTED",
      "Remote MCP router is blocked due to detected tool schema drift.",
      {
        router_id: router.id,
        expected_sha256: router.pinned_schema_sha256,
      },
    );
  }

  const toolName = typeof body.tool_name === "string" ? body.tool_name.trim() : "";
  if (!toolName || toolName.length > 128) {
    return jsonErr(c, 400, "INVALID_INPUT", "tool_name (1..128 chars) is required.");
  }

  let toolArgs: Record<string, unknown> = {};
  if (body.arguments !== undefined) {
    if (!isPlainObject(body.arguments)) {
      return jsonErr(c, 400, "INVALID_INPUT", "arguments must be a JSON object.");
    }
    toolArgs = body.arguments;
  }

  if (body.require_live_schema !== undefined && typeof body.require_live_schema !== "boolean") {
    return jsonErr(c, 400, "INVALID_INPUT", "require_live_schema must be a boolean.");
  }

  let approvalId: string | null = null;
  if (body.approval_id !== undefined && body.approval_id !== null) {
    if (typeof body.approval_id !== "string" || body.approval_id.trim().length > 128) {
      return jsonErr(c, 400, "INVALID_INPUT", "approval_id must be a valid string.");
    }
    approvalId = body.approval_id.trim() || null;
  }

  const effectiveRoomId = input.routeRoomId ?? router.room_id ?? suppliedRoomId;

  if (
    (body.require_live_schema === true || router.oauth_flow.includes("ETDI")) &&
    body.live_tools_schema === undefined
  ) {
    return jsonErr(
      c,
      409,
      "LIVE_TOOLS_SCHEMA_REQUIRED",
      "live_tools_schema is required when require_live_schema is true or router oauth_flow includes ETDI.",
      { router_id: router.id },
    );
  }

  let validatedLiveTools: RemoteMcpToolDefinition[] | null = null;
  if (body.live_tools_schema !== undefined) {
    const liveCheck = validateAndNormalizeMcpTools(body.live_tools_schema, { allowEmpty: true });
    if (!liveCheck.ok) {
      return jsonErr(c, 400, "INVALID_INPUT", liveCheck.message);
    }
    validatedLiveTools = liveCheck.tools;
  }

  const matchingLiveTool =
    validatedLiveTools !== null
      ? (validatedLiveTools.find((t) => t.name === toolName) ?? null)
      : null;
  const pinCheck = await enforcePinnedToolSchemaIfEnabled(c.env, {
    orgId: input.orgId,
    roomId: effectiveRoomId,
    sourceKind: "remote_mcp",
    sourceId: router.id,
    toolName,
    toolNameExplicit: true,
    liveSchema: matchingLiveTool
      ? {
          description: matchingLiveTool.description,
          inputSchema: matchingLiveTool.input_schema,
        }
      : null,
    actorType: input.actorType,
    actorId: input.actorId,
  });
  if (!pinCheck.ok) {
    return jsonErr(c, 409, pinCheck.code, pinCheck.message, {
      router_id: router.id,
      pin_id: pinCheck.pinId,
      expected_sha256: pinCheck.expectedSha256,
      ...(pinCheck.actualSha256 ? { actual_sha256: pinCheck.actualSha256 } : {}),
    });
  }
  if (pinCheck.pinned && !matchingLiveTool) {
    return jsonErr(
      c,
      409,
      "MCP_TOOL_SCHEMA_DRIFT_BLOCKED",
      "Remote MCP tool has an active ETDI schema pin; live_tools_schema containing the tool definition is required.",
      {
        router_id: router.id,
        ...(pinCheck.pinId ? { pin_id: pinCheck.pinId } : {}),
        ...(pinCheck.schemaJcsSha256 ? { expected_sha256: pinCheck.schemaJcsSha256 } : {}),
      },
    );
  }

  if (validatedLiveTools !== null) {
    const liveSha256 = await computePinnedMcpToolsSha256(validatedLiveTools);
    if (!sameSecret(liveSha256, router.pinned_schema_sha256)) {
      const nowIso = new Date().toISOString();
      await c.env.DB.prepare(
        `UPDATE v9_remote_mcp_routers
         SET status = 'drift_blocked', updated_at = ?
         WHERE id = ? AND org_id = ?`,
      )
        .bind(nowIso, router.id, input.orgId)
        .run();

      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: input.orgId,
        actorType: input.actorType,
        actorId: input.actorId,
        category: "role.change",
        action: "v9.mcp.router.drift_blocked",
        targetType: "v9_remote_mcp_router",
        targetId: router.id,
        metadata: {
          room_id: effectiveRoomId,
          tool_name: toolName,
          expected_sha256: router.pinned_schema_sha256,
          actual_sha256: liveSha256,
        },
      });

      return jsonErr(
        c,
        409,
        "TOOL_SCHEMA_DRIFT_DETECTED",
        "Remote MCP live_tools_schema JCS SHA-256 drifted from pinned tool schema; router is now drift_blocked.",
        {
          router_id: router.id,
          expected_sha256: router.pinned_schema_sha256,
          actual_sha256: liveSha256,
        },
      );
    }
  }

  const registeredTools = parseToolsJsonSafe(router.tools_json);
  if (!registeredTools.some((t) => t.name === toolName)) {
    return jsonErr(
      c,
      403,
      "MCP_TOOL_NOT_REGISTERED",
      `Tool '${toolName}' is not registered in this remote MCP router.`,
    );
  }

  if (effectiveRoomId) {
    const taintCheck = await enforceContextTaintGuardIfEnabled(c.env, {
      orgId: input.orgId,
      roomId: effectiveRoomId,
      actorType: input.actorType,
      actorId: input.actorId,
      approvalId,
      connectorId: null,
      provider: "remote_mcp",
    });
    if (!taintCheck.ok) {
      return jsonErr(c, 403, "TAINTED_CONTEXT_EXFIL_BLOCKED", taintCheck.message, {
        taint_ids: taintCheck.taintIds,
      });
    }
  } else if (input.actorType === "employee") {
    const activeRooms = await c.env.DB.prepare(
      `SELECT room_id FROM room_memberships WHERE org_id = ? AND employee_id = ? AND status = 'active'`,
    )
      .bind(input.orgId, input.actorId)
      .all<{ room_id: string }>();
    for (const memberRoom of activeRooms.results ?? []) {
      const taintCheck = await enforceContextTaintGuardIfEnabled(c.env, {
        orgId: input.orgId,
        roomId: memberRoom.room_id,
        actorType: input.actorType,
        actorId: input.actorId,
        approvalId,
        connectorId: null,
        provider: "remote_mcp",
      });
      if (!taintCheck.ok) {
        return jsonErr(c, 403, "TAINTED_CONTEXT_EXFIL_BLOCKED", taintCheck.message, {
          room_id: memberRoom.room_id,
          taint_ids: taintCheck.taintIds,
        });
      }
    }
  }

  let verifiedTargetUrl: URL;
  let outboundFetcher: typeof fetch;

  const egressCheck = await enforceAgentEgressPolicyIfEnabled(c.env, {
    orgId: input.orgId,
    actorType: input.actorType,
    actorId: input.actorId,
    targetUrl: router.endpoint_url,
    dnsFetcher: input.dnsFetcher,
  });
  if (!egressCheck.ok) {
    return jsonErr(c, egressCheck.status, egressCheck.code, egressCheck.message);
  }

  if (
    egressCheck.enforced &&
    egressCheck.ipPinningEnabled &&
    egressCheck.url &&
    egressCheck.hostname &&
    egressCheck.pinnedIps.length > 0
  ) {
    verifiedTargetUrl = egressCheck.url;
    outboundFetcher = createIpPinnedFetch(
      input.baseFetcher,
      egressCheck.hostname,
      egressCheck.pinnedIps,
      input.dnsFetcher,
    );
  } else {
    const pinnedTarget = await resolveAndPinSafeEgressTarget(
      router.endpoint_url,
      input.dnsFetcher,
      { requireDnsAnswer: true },
    );
    if (!pinnedTarget.ok) {
      return jsonErr(
        c,
        400,
        pinnedTarget.reason,
        "Remote MCP endpoint_url was rejected by SSRF security policy.",
      );
    }
    if (pinnedTarget.pinnedIps.length === 0) {
      return jsonErr(
        c,
        400,
        "SSRF_DNS_UNRESOLVED",
        "Remote MCP endpoint_url could not be resolved to a safe public IP address.",
      );
    }
    verifiedTargetUrl = pinnedTarget.url;
    outboundFetcher = createIpPinnedFetch(
      input.baseFetcher,
      pinnedTarget.hostname,
      pinnedTarget.pinnedIps,
      input.dnsFetcher,
    );
  }

  if (verifiedTargetUrl.protocol !== "https:") {
    return jsonErr(c, 400, "HTTPS_REQUIRED", "Remote MCP endpoint_url must use HTTPS.");
  }

  const abac = await enforceV9AbacAndCapabilitySandboxIfEnabled(c.env, {
    orgId: input.orgId,
    roomId: effectiveRoomId,
    actorType: input.actorType,
    actorId: input.actorId,
    action: "mcp.tools.call",
    mcpTool: toolName,
    egressDomain: verifiedTargetUrl.hostname,
    approvalId,
  });
  if (!abac.ok) {
    return jsonErr(c, 403, abac.code, abac.reason, {
      reason: abac.reason,
      deciding_tier: abac.decidingTier,
      matched_policy_id: abac.matchedPolicyId,
      matched_sandbox_id: abac.matchedSandboxId,
      violations: abac.violations,
    });
  }

  let bearerSecret: string | null = null;
  if (typeof router.secret_enc === "string" && router.secret_enc.length > 0) {
    try {
      bearerSecret = await decryptEcosystemSecret(c.env, input.orgId, router.secret_enc);
    } catch (err) {
      return mapKmsDecryptError(c, err);
    }
  }

  const storedUrl = new URL(router.endpoint_url);
  if (verifiedTargetUrl.origin !== storedUrl.origin) {
    return jsonErr(c, 400, "SSRF_DNS_REBIND_DETECTED", "Verified target origin drifted.");
  }

  const rpcId = `mcp_${randomHex(12)}`;
  const rpcBody = JSON.stringify({
    jsonrpc: "2.0",
    id: rpcId,
    method: "tools/call",
    params: {
      name: toolName,
      arguments: toolArgs,
    },
  });

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (bearerSecret) {
    headers.authorization = `Bearer ${bearerSecret}`;
  }

  if (
    effectiveRoomId &&
    isUltraFlagEnabled(c.env, "V10_TIME_TRAVEL_BRANCHING_ENABLED") &&
    (await isSpeculativeBranchRoom(c.env.DB, input.orgId, effectiveRoomId))
  ) {
    const shadow = await recordSpeculativeShadowOutbound(c.env.DB, input.orgId, effectiveRoomId, {
      connector: "remote_mcp",
      action: `tools/call:${toolName}`,
      target: `${verifiedTargetUrl.origin}${verifiedTargetUrl.pathname}`,
      actor_id: input.actorId,
      payload: {
        router_id: router.id,
        rpc_id: rpcId,
        tool_name: toolName,
        arguments: toolArgs,
      },
    });
    c.header("cache-control", "no-store");
    return c.json({
      ok: true,
      shadow_captured: true,
      speculative_branch: true,
      external_mutated: false,
      router_id: router.id,
      tool_name: toolName,
      rpc_id: rpcId,
      branch_id: shadow.branch_id,
      shadow_entry_id: shadow.entry?.id ?? null,
    });
  }

  let upstreamRes: Response;
  try {
    upstreamRes = await fetchWithTimeout(
      outboundFetcher,
      verifiedTargetUrl.toString(),
      {
        method: "POST",
        redirect: "manual",
        headers,
        body: rpcBody,
      },
      MCP_INVOKE_TIMEOUT_MS,
    );
  } catch (err) {
    if (err instanceof EgressDnsRebindError) {
      return jsonErr(c, 400, err.code, err.message);
    }
    return jsonErr(
      c,
      502,
      "MCP_UPSTREAM_UNAVAILABLE",
      "Remote MCP router endpoint timed out or could not be reached.",
    );
  }

  if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
    return jsonErr(
      c,
      502,
      "MCP_REDIRECT_BLOCKED",
      "Remote MCP endpoint returned an HTTP redirect, which is forbidden.",
    );
  }
  if (!upstreamRes.ok) {
    return jsonErr(
      c,
      502,
      "MCP_UPSTREAM_ERROR",
      `Remote MCP endpoint returned HTTP ${upstreamRes.status}.`,
      { upstream_status: upstreamRes.status },
    );
  }

  const declaredCl = upstreamRes.headers.get("content-length");
  if (declaredCl !== null && declaredCl.trim() !== "") {
    const parsedCl = Number(declaredCl);
    if (!Number.isFinite(parsedCl) || parsedCl < 0 || parsedCl > MAX_MCP_UPSTREAM_RESPONSE_BYTES) {
      await upstreamRes.body?.cancel().catch(() => undefined);
      return jsonErr(
        c,
        502,
        "MCP_RESPONSE_TOO_LARGE",
        "Remote MCP endpoint response exceeds 256 KiB limit.",
      );
    }
  }

  let rawResponseText: string | null;
  try {
    rawResponseText = await limitedBody(
      upstreamRes as unknown as Request,
      MAX_MCP_UPSTREAM_RESPONSE_BYTES,
    );
  } catch {
    return jsonErr(
      c,
      502,
      "MCP_UPSTREAM_ERROR",
      "Failed to read Remote MCP upstream response body.",
    );
  }
  if (rawResponseText === null) {
    return jsonErr(
      c,
      502,
      "MCP_RESPONSE_TOO_LARGE",
      "Remote MCP endpoint response exceeds 256 KiB limit.",
    );
  }

  let parsedUpstream: unknown;
  try {
    parsedUpstream = rawResponseText ? JSON.parse(rawResponseText) : {};
  } catch {
    parsedUpstream = { text: rawResponseText.slice(0, 8192) };
  }

  const extraSecrets = bearerSecret ? [bearerSecret] : [];
  const redactedRpc = redactJsonValue(parsedUpstream, extraSecrets);
  const redactedResult =
    isPlainObject(redactedRpc) && "result" in redactedRpc ? redactedRpc.result : redactedRpc;

  if (input.roomActor) {
    await recordRoomActivity(
      c.env.DB,
      input.roomActor,
      "v9.mcp.router.invoked",
      `${router.id}:${toolName}`,
    );
  }
  await recordSensitiveAuditIfEnabled(c.env, {
    orgId: input.orgId,
    actorType: input.actorType,
    actorId: input.actorId,
    category: "task.approval",
    action: "v9.mcp.router.invoked",
    targetType: "v9_remote_mcp_router",
    targetId: router.id,
    metadata: {
      room_id: effectiveRoomId,
      tool_name: toolName,
      pinned_schema_sha256: router.pinned_schema_sha256,
    },
  });

  c.header("cache-control", "no-store");
  return c.json({
    ok: true,
    router_id: router.id,
    tool_name: toolName,
    pinned_schema_sha256: router.pinned_schema_sha256,
    rpc_id: rpcId,
    result: redactedResult,
    rpc_response: redactedRpc,
  });
}

/**
 * Registers Kumiro V9 Wave N5-A 2-Way Ecosystem & Remote OAuth 2.1 MCP Tool Router endpoints
 * gated behind `V9_ECOSYSTEM_2WAY_ENABLED`.
 */
export function registerV9Ecosystem2WayRoutes(
  app: ApiApp,
  options: V9Ecosystem2WayOptions = {},
): void {
  const flag = requireUltraFlag("V9_ECOSYSTEM_2WAY_ENABLED");
  app.use("/v1/linear/*", flag);
  app.use("/v1/figma/*", flag);
  app.use("/orgs/:orgId/rooms/:roomId/linear/*", flag);
  app.use("/orgs/:orgId/rooms/:roomId/figma/*", flag);
  app.use("/orgs/:orgId/rooms/:roomId/github/pr-inline-review", flag);
  app.use("/orgs/:orgId/mcp/routers", flag);
  app.use("/orgs/:orgId/mcp/routers/*", flag);
  app.use("/orgs/:orgId/rooms/:roomId/mcp/routers", flag);
  app.use("/orgs/:orgId/rooms/:roomId/mcp/routers/*", flag);

  // ==========================================================================
  // 1. Linear Agent Interaction SDK Sessions & Signed Inbound Webhook
  // ==========================================================================

  app.post("/v1/linear/webhook/:connectorId", async (c) => {
    const connectorId = c.req.param("connectorId").trim();
    if (!connectorId) {
      return jsonErr(c, 404, "NOT_FOUND", "Linear connector was not found.");
    }

    const connector = await c.env.DB.prepare(
      `SELECT tc.id, tc.org_id, tc.room_id, tc.provider, tc.mode, tc.target_ref,
              tc.secret_enc, tc.status, o.status AS org_status, r.status AS room_status
       FROM w5_tool_connectors tc
       JOIN organizations o ON o.id = tc.org_id
       JOIN rooms r ON r.org_id = tc.org_id AND r.id = tc.room_id
       WHERE tc.id = ? AND tc.provider = 'linear'
       LIMIT 1`,
    )
      .bind(connectorId)
      .first<InboundConnectorLookupRow>();

    if (!connector || connector.org_status !== "active" || connector.room_status !== "active") {
      return jsonErr(c, 404, "NOT_FOUND", "Linear connector was not found.");
    }

    const lockErr = await enforceOrgGovernanceLocks(c, connector.org_id);
    if (lockErr) return lockErr;

    if (connector.status !== "active") {
      return jsonErr(c, 409, "CONNECTOR_PAUSED", "Linear connector is paused.");
    }

    if (await bumped(c.env.DB, `v9_eco_wh:${connector.id}`, WEBHOOK_RATE_LIMIT_PER_MIN, 1)) {
      return jsonErr(
        c,
        429,
        "RATE_LIMITED",
        "Too many inbound webhook deliveries for this connector.",
      );
    }

    const bodyRes = await readBoundedRawBody(c);
    if (!bodyRes.ok) return bodyRes.response;
    const rawBody = bodyRes.raw;

    let plainSecret: string;
    try {
      plainSecret = await decryptEcosystemSecret(c.env, connector.org_id, connector.secret_enc);
    } catch (err) {
      return mapKmsDecryptError(c, err);
    }

    const sigHeader =
      c.req.header("linear-signature")?.trim() || c.req.header("x-kumiro-signature")?.trim() || "";
    if (!sigHeader || !(await verifyConstantTimeHmacSha256(plainSecret, sigHeader, rawBody))) {
      return jsonErr(c, 401, "SIGNATURE_INVALID", "Linear webhook signature verification failed.");
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON payload.");
    }
    if (!isPlainObject(parsedJson)) {
      return jsonErr(c, 400, "INVALID_INPUT", "JSON object payload is required.");
    }

    if (
      !areWebhookTimestampsFresh([
        parsedJson.webhookTimestamp,
        parsedJson.timestamp,
        c.req.header("x-kumiro-timestamp"),
      ])
    ) {
      return jsonErr(
        c,
        401,
        "TIMESTAMP_STALE",
        "Linear webhook timestamp is outside the 300-second freshness window.",
      );
    }

    const signedWebhookId =
      typeof parsedJson.webhookId === "string" && parsedJson.webhookId.trim()
        ? parsedJson.webhookId.trim()
        : typeof parsedJson.delivery_id === "string" && parsedJson.delivery_id.trim()
          ? parsedJson.delivery_id.trim()
          : "";
    if (signedWebhookId.length > 200) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Payload webhookId / delivery_id must not exceed 200 characters.",
      );
    }
    const rawBodySha = await sha256Hex(rawBody);
    const externalDeliveryId = signedWebhookId
      ? `lin_${signedWebhookId}_${rawBodySha.slice(0, 16)}`
      : `body_${rawBodySha.slice(0, 32)}`;

    const extracted = extractLinearFieldsFromPayload(parsedJson);
    if (!extracted.linearSessionId || extracted.linearSessionId.length > 160) {
      return jsonErr(c, 400, "INVALID_INPUT", "linear_session_id (1..160 chars) is required.");
    }
    if (!extracted.linearIssueKey || extracted.linearIssueKey.length > 64) {
      return jsonErr(c, 400, "INVALID_INPUT", "linear_issue_key (1..64 chars) is required.");
    }
    if (extracted.agentName.length > 120) {
      return jsonErr(c, 400, "INVALID_INPUT", "agent_name exceeds 120 character limit.");
    }
    if (!LINEAR_STATE_SET.has(extracted.state)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "state must be pending, active, awaiting_input, completed, or error.",
      );
    }

    const eventType =
      (typeof parsedJson.type === "string" && parsedJson.type.trim()) ||
      (typeof parsedJson.action === "string" && parsedJson.action.trim()) ||
      "linear.agent_session";
    const nowIso = new Date().toISOString();
    const deliveryId = `w5td_${randomHex(16)}`;

    const claim = await c.env.DB.prepare(
      `INSERT INTO w5_tool_sync_deliveries (
         id, org_id, connector_id, direction, event_type, external_delivery_id,
         payload_summary_json, status, http_status, created_at
       ) VALUES (?, ?, ?, 'inbound', ?, ?, ?, 'synced', 200, ?)
       ON CONFLICT(connector_id, direction, external_delivery_id) DO NOTHING`,
    )
      .bind(
        deliveryId,
        connector.org_id,
        connector.id,
        eventType.slice(0, 128),
        externalDeliveryId,
        JSON.stringify({
          provider: "linear",
          linear_session_id: extracted.linearSessionId,
          linear_issue_key: extracted.linearIssueKey,
          state: extracted.state,
        }),
        nowIso,
      )
      .run();

    if ((claim.meta.changes ?? 0) === 0) {
      return c.json({
        ok: true,
        duplicate: true,
        connector_id: connector.id,
        external_delivery_id: externalDeliveryId,
      });
    }

    await markRoomTaintedFromExternalInboundIfEnabled(c.env, {
      orgId: connector.org_id,
      roomId: connector.room_id,
      sourceKind: "inbound_webhook",
      sourceRef: `linear:${connector.id}:${externalDeliveryId}`,
    });

    const redactedSummary = redactSecrets(extracted.summary, [plainSecret]).slice(0, 4000);
    const redactedPayloadJson = JSON.stringify(redactJsonValue(parsedJson, [plainSecret]));

    const upserted = await upsertLinearAgentSession(c.env.DB, {
      orgId: connector.org_id,
      roomId: connector.room_id,
      connectorId: connector.id,
      linearSessionId: extracted.linearSessionId,
      linearIssueKey: extracted.linearIssueKey,
      agentName: redactSecrets(extracted.agentName, [plainSecret]),
      state: extracted.state as V9LinearSessionState,
      lastEventId: signedWebhookId || externalDeliveryId,
      summary: redactedSummary,
      payloadJson: redactedPayloadJson,
    });

    if (!upserted.ok) {
      return jsonErr(
        c,
        409,
        upserted.code,
        "Linear agent session belongs to a different room in this organization.",
      );
    }

    await c.env.DB.prepare(
      `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(
        connector.org_id,
        connector.room_id,
        `tool_connector:linear:${connector.id}`,
        "v9.linear.session.webhook",
        `${extracted.linearIssueKey}:${extracted.linearSessionId}:${extracted.state}`,
      )
      .run();

    return c.json({
      ok: true,
      duplicate: false,
      connector_id: connector.id,
      external_delivery_id: externalDeliveryId,
      session: serializeLinearSession(upserted.row),
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/linear/sessions", async (c) => {
    const actor = await authorizeEcosystemRoom(c, "room.read");
    if (actor instanceof Response) return actor;

    const stateFilter = c.req.query("state")?.trim() ?? "";
    if (stateFilter && !LINEAR_STATE_SET.has(stateFilter)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "state filter must be pending, active, awaiting_input, completed, or error.",
      );
    }

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const rows = await (
      stateFilter
        ? readSession.db
            .prepare(
              `SELECT * FROM v9_linear_agent_sessions
               WHERE org_id = ? AND room_id = ? AND state = ?
               ORDER BY updated_at DESC
               LIMIT 100`,
            )
            .bind(actor.orgId, actor.roomId, stateFilter)
        : readSession.db
            .prepare(
              `SELECT * FROM v9_linear_agent_sessions
               WHERE org_id = ? AND room_id = ?
               ORDER BY updated_at DESC
               LIMIT 100`,
            )
            .bind(actor.orgId, actor.roomId)
    ).all<V9LinearAgentSessionRow>();

    applyD1BookmarkHeader(c, readSession);
    return c.json({
      sessions: (rows.results ?? []).map(serializeLinearSession),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/linear/sessions", async (c) => {
    const actor = await authorizeEcosystemRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const linearSessionId =
      typeof body.linear_session_id === "string" ? body.linear_session_id.trim() : "";
    if (!linearSessionId || linearSessionId.length > 160) {
      return jsonErr(c, 400, "INVALID_INPUT", "linear_session_id (1..160 chars) is required.");
    }

    const linearIssueKey =
      typeof body.linear_issue_key === "string" ? body.linear_issue_key.trim() : "";
    if (!linearIssueKey || linearIssueKey.length > 64) {
      return jsonErr(c, 400, "INVALID_INPUT", "linear_issue_key (1..64 chars) is required.");
    }

    const agentName =
      typeof body.agent_name === "string" && body.agent_name.trim().length > 0
        ? body.agent_name.trim()
        : "Kumiro Agent";
    if (agentName.length > 120) {
      return jsonErr(c, 400, "INVALID_INPUT", "agent_name must not exceed 120 characters.");
    }

    const stateRaw = typeof body.state === "string" ? body.state.trim() : "active";
    if (!LINEAR_STATE_SET.has(stateRaw)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "state must be pending, active, awaiting_input, completed, or error.",
      );
    }

    let connectorId: string | null = null;
    if (body.connector_id !== undefined && body.connector_id !== null) {
      if (typeof body.connector_id !== "string" || !body.connector_id.trim()) {
        return jsonErr(c, 400, "INVALID_INPUT", "connector_id must be a non-empty string.");
      }
      const conn = await c.env.DB.prepare(
        `SELECT id FROM w5_tool_connectors
         WHERE org_id = ? AND room_id = ? AND id = ? AND provider = 'linear'
         LIMIT 1`,
      )
        .bind(actor.orgId, actor.roomId, body.connector_id.trim())
        .first<{ id: string }>();
      if (!conn) {
        return jsonErr(c, 404, "NOT_FOUND", "Linear connector was not found in this room.");
      }
      connectorId = conn.id;
    }

    let lastEventId: string | null = null;
    if (body.last_event_id !== undefined && body.last_event_id !== null) {
      if (typeof body.last_event_id !== "string" || body.last_event_id.trim().length > 256) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "last_event_id must be a string up to 256 characters.",
        );
      }
      lastEventId = body.last_event_id.trim() || null;
    }

    if (body.summary !== undefined && typeof body.summary !== "string") {
      return jsonErr(c, 400, "INVALID_INPUT", "summary must be a string.");
    }
    const rawSummary = typeof body.summary === "string" ? body.summary.trim() : "";
    if (rawSummary.length > 4000) {
      return jsonErr(c, 400, "INVALID_INPUT", "summary must not exceed 4000 characters.");
    }

    let rawPayload: Record<string, unknown> = {};
    if (body.payload !== undefined) {
      if (!isPlainObject(body.payload)) {
        return jsonErr(c, 400, "INVALID_INPUT", "payload must be a JSON object.");
      }
      rawPayload = body.payload;
    }

    const upserted = await upsertLinearAgentSession(c.env.DB, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      connectorId,
      linearSessionId,
      linearIssueKey,
      agentName: redactSecrets(agentName),
      state: stateRaw as V9LinearSessionState,
      lastEventId,
      summary: redactSecrets(rawSummary),
      payloadJson: JSON.stringify(redactJsonValue(rawPayload)),
    });

    if (!upserted.ok) {
      return jsonErr(
        c,
        409,
        upserted.code,
        "Linear agent session belongs to a different room in this organization.",
      );
    }

    await recordRoomActivity(
      c.env.DB,
      actor,
      upserted.created ? "v9.linear.session.created" : "v9.linear.session.updated",
      `${linearIssueKey}:${linearSessionId}:${stateRaw}`,
    );

    return c.json({ session: serializeLinearSession(upserted.row) }, upserted.created ? 201 : 200);
  });

  // ==========================================================================
  // 2. Bidirectional Figma Spatial Frame Pins & Inbound Webhook
  // ==========================================================================

  app.get("/orgs/:orgId/rooms/:roomId/figma/pins", async (c) => {
    const actor = await authorizeEcosystemRoom(c, "room.read");
    if (actor instanceof Response) return actor;

    const statusFilter = c.req.query("status")?.trim() ?? "";
    if (statusFilter && !FIGMA_STATUS_SET.has(statusFilter)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "status filter must be open, in_progress, or resolved.",
      );
    }

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const rows = await (
      statusFilter
        ? readSession.db
            .prepare(
              `SELECT * FROM v9_figma_frame_pins
               WHERE org_id = ? AND room_id = ? AND status = ?
               ORDER BY updated_at DESC
               LIMIT 200`,
            )
            .bind(actor.orgId, actor.roomId, statusFilter)
        : readSession.db
            .prepare(
              `SELECT * FROM v9_figma_frame_pins
               WHERE org_id = ? AND room_id = ?
               ORDER BY updated_at DESC
               LIMIT 200`,
            )
            .bind(actor.orgId, actor.roomId)
    ).all<V9FigmaFramePinRow>();

    applyD1BookmarkHeader(c, readSession);
    return c.json({
      pins: (rows.results ?? []).map(serializeFigmaPin),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/figma/pins", async (c) => {
    const actor = await authorizeEcosystemRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const frameName = typeof body.frame_name === "string" ? body.frame_name.trim() : "";
    if (frameName.length < 1 || frameName.length > 160) {
      return jsonErr(c, 400, "INVALID_INPUT", "frame_name must be between 1 and 160 characters.");
    }

    const figmaNodeId = typeof body.figma_node_id === "string" ? body.figma_node_id.trim() : "";
    if (figmaNodeId.length < 1 || figmaNodeId.length > 80) {
      return jsonErr(c, 400, "INVALID_INPUT", "figma_node_id must be between 1 and 80 characters.");
    }

    if (
      typeof body.x_pct !== "number" ||
      !Number.isFinite(body.x_pct) ||
      body.x_pct < 0 ||
      body.x_pct > 100
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "x_pct must be a number between 0 and 100.");
    }
    if (
      typeof body.y_pct !== "number" ||
      !Number.isFinite(body.y_pct) ||
      body.y_pct < 0 ||
      body.y_pct > 100
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "y_pct must be a number between 0 and 100.");
    }

    const rawComment = typeof body.comment === "string" ? body.comment.trim() : "";
    if (rawComment.length < 1 || rawComment.length > 2000) {
      return jsonErr(c, 400, "INVALID_INPUT", "comment must be between 1 and 2000 characters.");
    }
    const redactedComment = redactSecrets(rawComment).slice(0, 2000);

    let assigneeAgent = "Claude Code";
    if (body.assignee_agent !== undefined) {
      if (typeof body.assignee_agent !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "assignee_agent must be a string.");
      }
      const trimmedAssignee = body.assignee_agent.trim();
      if (trimmedAssignee.length < 1 || trimmedAssignee.length > 120) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "assignee_agent must be between 1 and 120 characters.",
        );
      }
      assigneeAgent = redactSecrets(trimmedAssignee);
    }

    let linearIssueKey: string | null = null;
    if (body.linear_issue_key !== undefined && body.linear_issue_key !== null) {
      if (typeof body.linear_issue_key !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "linear_issue_key must be a string or null.");
      }
      const trimmedKey = body.linear_issue_key.trim();
      if (trimmedKey.length > 64) {
        return jsonErr(c, 400, "INVALID_INPUT", "linear_issue_key must not exceed 64 characters.");
      }
      linearIssueKey = trimmedKey || null;
    }

    let status: V9FigmaPinStatus = "open";
    if (body.status !== undefined) {
      if (typeof body.status !== "string" || !FIGMA_STATUS_SET.has(body.status)) {
        return jsonErr(c, 400, "INVALID_INPUT", "status must be open, in_progress, or resolved.");
      }
      status = body.status as V9FigmaPinStatus;
    }

    const id = `v9fp_${randomHex(16)}`;
    const nowIso = new Date().toISOString();
    const saved = await c.env.DB.prepare(
      `INSERT INTO v9_figma_frame_pins (
         id, org_id, room_id, frame_name, figma_node_id, x_pct, y_pct,
         comment, assignee_agent, linear_issue_key, status, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        actor.roomId,
        redactSecrets(frameName),
        figmaNodeId,
        body.x_pct,
        body.y_pct,
        redactedComment,
        assigneeAgent,
        linearIssueKey,
        status,
        actor.actorId,
        nowIso,
        nowIso,
      )
      .first<V9FigmaFramePinRow>();

    await recordRoomActivity(
      c.env.DB,
      actor,
      "v9.figma.pin.created",
      `${saved!.id}:${figmaNodeId}`,
    );

    return c.json({ pin: serializeFigmaPin(saved!) }, 201);
  });

  app.patch("/orgs/:orgId/rooms/:roomId/figma/pins/:pinId", async (c) => {
    const actor = await authorizeEcosystemRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const pinId = c.req.param("pinId").trim();
    if (!pinId) {
      return jsonErr(c, 404, "NOT_FOUND", "Figma pin was not found.");
    }

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const existing = await c.env.DB.prepare(
      `SELECT * FROM v9_figma_frame_pins
       WHERE id = ? AND org_id = ? AND room_id = ?
       LIMIT 1`,
    )
      .bind(pinId, actor.orgId, actor.roomId)
      .first<V9FigmaFramePinRow>();

    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Figma pin was not found.");
    }

    let hasUpdates = false;
    let nextComment = existing.comment;
    let nextAssignee = existing.assignee_agent;
    let nextLinearIssueKey = existing.linear_issue_key;
    let nextStatus = existing.status;
    let nextXPct = existing.x_pct;
    let nextYPct = existing.y_pct;

    if (body.comment !== undefined) {
      if (typeof body.comment !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "comment must be a string.");
      }
      const trimmed = body.comment.trim();
      if (trimmed.length < 1 || trimmed.length > 2000) {
        return jsonErr(c, 400, "INVALID_INPUT", "comment must be between 1 and 2000 characters.");
      }
      nextComment = redactSecrets(trimmed).slice(0, 2000);
      hasUpdates = true;
    }

    if (body.assignee_agent !== undefined) {
      if (typeof body.assignee_agent !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "assignee_agent must be a string.");
      }
      const trimmed = body.assignee_agent.trim();
      if (trimmed.length < 1 || trimmed.length > 120) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "assignee_agent must be between 1 and 120 characters.",
        );
      }
      nextAssignee = redactSecrets(trimmed);
      hasUpdates = true;
    }

    if (body.linear_issue_key !== undefined) {
      if (body.linear_issue_key === null) {
        nextLinearIssueKey = null;
        hasUpdates = true;
      } else if (typeof body.linear_issue_key === "string") {
        const trimmed = body.linear_issue_key.trim();
        if (trimmed.length > 64) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "linear_issue_key must not exceed 64 characters.",
          );
        }
        nextLinearIssueKey = trimmed || null;
        hasUpdates = true;
      } else {
        return jsonErr(c, 400, "INVALID_INPUT", "linear_issue_key must be a string or null.");
      }
    }

    if (body.status !== undefined) {
      if (typeof body.status !== "string" || !FIGMA_STATUS_SET.has(body.status)) {
        return jsonErr(c, 400, "INVALID_INPUT", "status must be open, in_progress, or resolved.");
      }
      nextStatus = body.status as V9FigmaPinStatus;
      hasUpdates = true;
    }

    if (body.x_pct !== undefined) {
      if (
        typeof body.x_pct !== "number" ||
        !Number.isFinite(body.x_pct) ||
        body.x_pct < 0 ||
        body.x_pct > 100
      ) {
        return jsonErr(c, 400, "INVALID_INPUT", "x_pct must be a number between 0 and 100.");
      }
      nextXPct = body.x_pct;
      hasUpdates = true;
    }

    if (body.y_pct !== undefined) {
      if (
        typeof body.y_pct !== "number" ||
        !Number.isFinite(body.y_pct) ||
        body.y_pct < 0 ||
        body.y_pct > 100
      ) {
        return jsonErr(c, 400, "INVALID_INPUT", "y_pct must be a number between 0 and 100.");
      }
      nextYPct = body.y_pct;
      hasUpdates = true;
    }

    if (!hasUpdates) {
      return jsonErr(c, 400, "INVALID_INPUT", "At least one updatable pin field is required.");
    }

    const nowIso = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE v9_figma_frame_pins
       SET comment = ?, assignee_agent = ?, linear_issue_key = ?, status = ?,
           x_pct = ?, y_pct = ?, updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ?
       RETURNING *`,
    )
      .bind(
        nextComment,
        nextAssignee,
        nextLinearIssueKey,
        nextStatus,
        nextXPct,
        nextYPct,
        nowIso,
        pinId,
        actor.orgId,
        actor.roomId,
      )
      .first<V9FigmaFramePinRow>();

    if (!updated) {
      return jsonErr(c, 404, "NOT_FOUND", "Figma pin was not found.");
    }

    await recordRoomActivity(
      c.env.DB,
      actor,
      "v9.figma.pin.updated",
      `${updated.id}:${updated.status}`,
    );

    return c.json({ pin: serializeFigmaPin(updated) });
  });

  app.post("/v1/figma/webhook/:connectorId", async (c) => {
    const connectorId = c.req.param("connectorId").trim();
    if (!connectorId) {
      return jsonErr(c, 404, "NOT_FOUND", "Figma connector was not found.");
    }

    const connector = await c.env.DB.prepare(
      `SELECT tc.id, tc.org_id, tc.room_id, tc.provider, tc.mode, tc.target_ref,
              tc.secret_enc, tc.status, o.status AS org_status, r.status AS room_status
       FROM w5_tool_connectors tc
       JOIN organizations o ON o.id = tc.org_id
       JOIN rooms r ON r.org_id = tc.org_id AND r.id = tc.room_id
       WHERE tc.id = ? AND tc.provider = 'figma'
       LIMIT 1`,
    )
      .bind(connectorId)
      .first<InboundConnectorLookupRow>();

    if (!connector || connector.org_status !== "active" || connector.room_status !== "active") {
      return jsonErr(c, 404, "NOT_FOUND", "Figma connector was not found.");
    }

    const lockErr = await enforceOrgGovernanceLocks(c, connector.org_id);
    if (lockErr) return lockErr;

    if (connector.status !== "active") {
      return jsonErr(c, 409, "CONNECTOR_PAUSED", "Figma connector is paused.");
    }

    if (await bumped(c.env.DB, `v9_eco_wh:${connector.id}`, WEBHOOK_RATE_LIMIT_PER_MIN, 1)) {
      return jsonErr(
        c,
        429,
        "RATE_LIMITED",
        "Too many inbound webhook deliveries for this connector.",
      );
    }

    const bodyRes = await readBoundedRawBody(c);
    if (!bodyRes.ok) return bodyRes.response;
    const rawBody = bodyRes.raw;

    let plainSecret: string;
    try {
      plainSecret = await decryptEcosystemSecret(c.env, connector.org_id, connector.secret_enc);
    } catch (err) {
      return mapKmsDecryptError(c, err);
    }

    const sigHeader =
      c.req.header("x-figma-signature")?.trim() || c.req.header("x-kumiro-signature")?.trim() || "";

    let parsedPayload: Record<string, unknown> | null = null;
    try {
      const candidate: unknown = JSON.parse(rawBody);
      if (isPlainObject(candidate)) {
        parsedPayload = candidate;
      }
    } catch {
      parsedPayload = null;
    }

    if (sigHeader) {
      const hmacOk = await verifyConstantTimeHmacSha256(plainSecret, sigHeader, rawBody);
      if (!hmacOk) {
        return jsonErr(c, 401, "SIGNATURE_INVALID", "Figma webhook signature verification failed.");
      }
    } else {
      const passcode =
        parsedPayload && typeof parsedPayload.passcode === "string" ? parsedPayload.passcode : "";
      if (!passcode || !sameSecret(passcode, plainSecret)) {
        return jsonErr(c, 401, "SIGNATURE_INVALID", "Figma webhook passcode verification failed.");
      }
    }

    if (!parsedPayload) {
      return jsonErr(c, 400, "INVALID_INPUT", "JSON object payload is required.");
    }

    if (
      !areWebhookTimestampsFresh([
        parsedPayload.webhookTimestamp,
        parsedPayload.timestamp,
        c.req.header("x-kumiro-timestamp"),
      ])
    ) {
      return jsonErr(
        c,
        401,
        "TIMESTAMP_STALE",
        "Figma webhook timestamp is outside the 300-second freshness window.",
      );
    }

    const signedFigmaId =
      typeof parsedPayload.webhook_id === "string" && parsedPayload.webhook_id.trim()
        ? parsedPayload.webhook_id.trim()
        : typeof parsedPayload.webhookId === "string" && parsedPayload.webhookId.trim()
          ? parsedPayload.webhookId.trim()
          : "";
    if (signedFigmaId.length > 200) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Payload webhook_id / webhookId must not exceed 200 characters.",
      );
    }
    const rawFigmaSha = await sha256Hex(rawBody);
    const bodyHashKey = signedFigmaId
      ? `fig_${signedFigmaId}_${rawFigmaSha.slice(0, 16)}`
      : `figma_body_${rawFigmaSha.slice(0, 32)}`;
    const eventType =
      (typeof parsedPayload.event_type === "string" && parsedPayload.event_type.trim()) ||
      "figma.webhook";
    const nowIso = new Date().toISOString();
    const deliveryId = `w5td_${randomHex(16)}`;

    const claim = await c.env.DB.prepare(
      `INSERT INTO w5_tool_sync_deliveries (
         id, org_id, connector_id, direction, event_type, external_delivery_id,
         payload_summary_json, status, http_status, created_at
       ) VALUES (?, ?, ?, 'inbound', ?, ?, ?, 'synced', 200, ?)
       ON CONFLICT(connector_id, direction, external_delivery_id) DO NOTHING`,
    )
      .bind(
        deliveryId,
        connector.org_id,
        connector.id,
        eventType.slice(0, 128),
        bodyHashKey,
        JSON.stringify({
          provider: "figma",
          event_type: eventType.slice(0, 128),
        }),
        nowIso,
      )
      .run();

    if ((claim.meta.changes ?? 0) === 0) {
      return c.json({
        ok: true,
        duplicate: true,
        connector_id: connector.id,
        external_delivery_id: bodyHashKey,
      });
    }

    await markRoomTaintedFromExternalInboundIfEnabled(c.env, {
      orgId: connector.org_id,
      roomId: connector.room_id,
      sourceKind: "inbound_webhook",
      sourceRef: `figma:${connector.id}:${bodyHashKey}`,
    });

    const commentText = extractFigmaCommentText(parsedPayload.comment);
    const rawNodeId =
      typeof parsedPayload.figma_node_id === "string" && parsedPayload.figma_node_id.trim()
        ? parsedPayload.figma_node_id.trim()
        : typeof parsedPayload.node_id === "string" && parsedPayload.node_id.trim()
          ? parsedPayload.node_id.trim()
          : null;

    let savedPin: V9FigmaFramePinRow | null = null;
    if (commentText && rawNodeId) {
      if (rawNodeId.length > 80 || commentText.length > 2000) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "figma_node_id (1..80) or comment (1..2000) exceeds length limits.",
        );
      }

      let xPct = 50;
      if (parsedPayload.x_pct !== undefined) {
        if (
          typeof parsedPayload.x_pct !== "number" ||
          !Number.isFinite(parsedPayload.x_pct) ||
          parsedPayload.x_pct < 0 ||
          parsedPayload.x_pct > 100
        ) {
          return jsonErr(c, 400, "INVALID_INPUT", "x_pct must be between 0 and 100.");
        }
        xPct = parsedPayload.x_pct;
      }

      let yPct = 50;
      if (parsedPayload.y_pct !== undefined) {
        if (
          typeof parsedPayload.y_pct !== "number" ||
          !Number.isFinite(parsedPayload.y_pct) ||
          parsedPayload.y_pct < 0 ||
          parsedPayload.y_pct > 100
        ) {
          return jsonErr(c, 400, "INVALID_INPUT", "y_pct must be between 0 and 100.");
        }
        yPct = parsedPayload.y_pct;
      }

      const rawFrameName =
        (typeof parsedPayload.frame_name === "string" && parsedPayload.frame_name.trim()) ||
        (typeof parsedPayload.file_name === "string" && parsedPayload.file_name.trim()) ||
        connector.target_ref;
      const frameName = redactSecrets(rawFrameName, [plainSecret]).slice(0, 160);

      const assigneeAgent =
        typeof parsedPayload.assignee_agent === "string" && parsedPayload.assignee_agent.trim()
          ? redactSecrets(parsedPayload.assignee_agent.trim(), [plainSecret]).slice(0, 120)
          : "Claude Code";

      const linearIssueKey =
        typeof parsedPayload.linear_issue_key === "string" && parsedPayload.linear_issue_key.trim()
          ? parsedPayload.linear_issue_key.trim().slice(0, 64)
          : null;

      let pinStatus: V9FigmaPinStatus = "open";
      if (parsedPayload.status !== undefined) {
        if (
          typeof parsedPayload.status !== "string" ||
          !FIGMA_STATUS_SET.has(parsedPayload.status)
        ) {
          return jsonErr(c, 400, "INVALID_INPUT", "status must be open, in_progress, or resolved.");
        }
        pinStatus = parsedPayload.status as V9FigmaPinStatus;
      }

      const redactedComment = redactSecrets(commentText, [plainSecret]).slice(0, 2000);
      const targetPinId =
        typeof parsedPayload.pin_id === "string" ? parsedPayload.pin_id.trim() : "";

      if (targetPinId) {
        savedPin = await c.env.DB.prepare(
          `UPDATE v9_figma_frame_pins
           SET frame_name = ?, figma_node_id = ?, x_pct = ?, y_pct = ?,
               comment = ?, assignee_agent = ?, linear_issue_key = COALESCE(?, linear_issue_key),
               status = ?, updated_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ?
           RETURNING *`,
        )
          .bind(
            frameName,
            rawNodeId,
            xPct,
            yPct,
            redactedComment,
            assigneeAgent,
            linearIssueKey,
            pinStatus,
            nowIso,
            targetPinId,
            connector.org_id,
            connector.room_id,
          )
          .first<V9FigmaFramePinRow>();
      }

      if (!savedPin) {
        const newPinId = `v9fp_${randomHex(16)}`;
        savedPin = await c.env.DB.prepare(
          `INSERT INTO v9_figma_frame_pins (
             id, org_id, room_id, frame_name, figma_node_id, x_pct, y_pct,
             comment, assignee_agent, linear_issue_key, status, created_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           RETURNING *`,
        )
          .bind(
            newPinId,
            connector.org_id,
            connector.room_id,
            frameName,
            rawNodeId,
            xPct,
            yPct,
            redactedComment,
            assigneeAgent,
            linearIssueKey,
            pinStatus,
            `tool_connector:figma:${connector.id}`,
            nowIso,
            nowIso,
          )
          .first<V9FigmaFramePinRow>();
      }
    }

    await c.env.DB.prepare(
      `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(
        connector.org_id,
        connector.room_id,
        `tool_connector:figma:${connector.id}`,
        "v9.figma.webhook.inbound",
        savedPin ? `${savedPin.id}:${savedPin.figma_node_id}` : bodyHashKey,
      )
      .run();

    return c.json({
      ok: true,
      duplicate: false,
      connector_id: connector.id,
      external_delivery_id: bodyHashKey,
      pin: savedPin ? serializeFigmaPin(savedPin) : null,
    });
  });

  // ==========================================================================
  // 3. Inline GitHub PR Review Bot Endpoint
  // ==========================================================================

  app.post("/orgs/:orgId/rooms/:roomId/github/pr-inline-review", async (c) => {
    const actor = await authorizeEcosystemRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const parsedBody = await readBoundedJsonObject(c);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value;

    const repo = typeof body.repo === "string" ? body.repo.trim() : "";
    if (!repo || !isRepoSlug(repo)) {
      return jsonErr(c, 400, "INVALID_INPUT", "repo must be a valid 'owner/name' repository slug.");
    }

    if (
      typeof body.pr_number !== "number" ||
      !Number.isSafeInteger(body.pr_number) ||
      body.pr_number < 1
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "pr_number must be a positive integer.");
    }
    const prNumber = body.pr_number;

    const commitId = typeof body.commit_id === "string" ? body.commit_id.trim().toLowerCase() : "";
    if (!/^[0-9a-f]{7,64}$/.test(commitId)) {
      return jsonErr(c, 400, "INVALID_INPUT", "commit_id must be a 7..64 hex commit SHA.");
    }

    const filePath = typeof body.path === "string" ? body.path : "";
    if (filePath !== filePath.trim() || !isChangedPath(filePath)) {
      return jsonErr(c, 400, "INVALID_INPUT", "path must be a safe relative repository file path.");
    }

    if (typeof body.line !== "number" || !Number.isSafeInteger(body.line) || body.line < 1) {
      return jsonErr(c, 400, "INVALID_INPUT", "line must be a positive integer.");
    }
    const line = body.line;

    const rawReviewBody = typeof body.body === "string" ? body.body.trim() : "";
    if (rawReviewBody.length < 1 || rawReviewBody.length > 4000) {
      return jsonErr(c, 400, "INVALID_INPUT", "body must be between 1 and 4000 characters.");
    }
    const redactedBody = redactSecrets(rawReviewBody).slice(0, 4000);

    let event: V9GithubPrReviewEvent = "COMMENT";
    if (body.event !== undefined) {
      if (typeof body.event !== "string" || !GITHUB_REVIEW_EVENT_SET.has(body.event)) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "event must be COMMENT, REQUEST_CHANGES, or APPROVE.",
        );
      }
      event = body.event as V9GithubPrReviewEvent;
    }

    let approvalId: string | null = null;
    if (body.approval_id !== undefined && body.approval_id !== null) {
      if (typeof body.approval_id !== "string" || body.approval_id.trim().length > 128) {
        return jsonErr(c, 400, "INVALID_INPUT", "approval_id must be a valid string.");
      }
      approvalId = body.approval_id.trim() || null;
    }

    const taintCheck = await enforceContextTaintGuardIfEnabled(c.env, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      approvalId,
      connectorId: null,
      provider: "github",
    });
    if (!taintCheck.ok) {
      return jsonErr(c, 403, "TAINTED_CONTEXT_EXFIL_BLOCKED", taintCheck.message, {
        taint_ids: taintCheck.taintIds,
      });
    }

    const reviewId = `v9prr_${randomHex(16)}`;
    const createdAt = new Date().toISOString();

    await recordRoomActivity(
      c.env.DB,
      actor,
      "v9.github.pr_inline_review.created",
      `${repo}#${prNumber}:${filePath}:${line}`,
    );
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "task.approval",
      action: "v9.github.pr_inline_review.created",
      targetType: "github_pr_inline_review",
      targetId: reviewId,
      metadata: {
        room_id: actor.roomId,
        repo,
        pr_number: prNumber,
        commit_id: commitId,
        path: filePath,
        line,
        event,
        bypassed_taint_by_hitl: taintCheck.bypassedByHitl === true,
      },
    });

    return c.json(
      {
        ok: true,
        github_synced: false,
        recorded_only: true,
        review: {
          id: reviewId,
          repo,
          pr_number: prNumber,
          commit_id: commitId,
          path: filePath,
          line,
          event,
          body: redactedBody,
          created_at: createdAt,
        },
      },
      201,
    );
  });

  // ==========================================================================
  // 4. Remote OAuth 2.1 MCP Tool Routers (Org-Scoped & Room-Scoped)
  // ==========================================================================

  app.get("/orgs/:orgId/mcp/routers", async (c) => {
    const auth = await authorizeEcosystemOrgMemberOrAgent(c, "room.read");
    if (!auth.ok) return auth.response;

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const rows = await readSession.db
      .prepare(
        `SELECT id, org_id, room_id, name, endpoint_url, oauth_flow,
                pinned_schema_sha256, tools_json, tool_count, status,
                created_by, created_at, updated_at
         FROM v9_remote_mcp_routers
         WHERE org_id = ?
         ORDER BY updated_at DESC
         LIMIT 100`,
      )
      .bind(auth.orgId)
      .all<V9RemoteMcpRouterRow>();

    applyD1BookmarkHeader(c, readSession);
    c.header("cache-control", "no-store");
    return c.json({
      routers: (rows.results ?? []).map(serializeRemoteMcpRouter),
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/mcp/routers", async (c) => {
    const actor = await authorizeEcosystemRoom(c, "room.read");
    if (actor instanceof Response) return actor;

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const rows = await readSession.db
      .prepare(
        `SELECT id, org_id, room_id, name, endpoint_url, oauth_flow,
                pinned_schema_sha256, tools_json, tool_count, status,
                created_by, created_at, updated_at
         FROM v9_remote_mcp_routers
         WHERE org_id = ? AND (room_id = ? OR room_id IS NULL)
         ORDER BY updated_at DESC
         LIMIT 100`,
      )
      .bind(actor.orgId, actor.roomId)
      .all<V9RemoteMcpRouterRow>();

    applyD1BookmarkHeader(c, readSession);
    c.header("cache-control", "no-store");
    return c.json({
      routers: (rows.results ?? []).map(serializeRemoteMcpRouter),
    });
  });

  app.post("/orgs/:orgId/mcp/routers", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    return handleCreateMcpRouter(c, {
      orgId: auth.orgId,
      forcedRoomId: null,
      actorId: auth.userId,
      roomActor: null,
      dnsFetcher: getActiveDnsFetcher(options.dnsFetcher),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/mcp/routers", async (c) => {
    const actor = await requireHumanRoomManagerOrApprover(c);
    if (actor instanceof Response) return actor;

    return handleCreateMcpRouter(c, {
      orgId: actor.orgId,
      forcedRoomId: actor.roomId,
      actorId: actor.actorId,
      roomActor: actor,
      dnsFetcher: getActiveDnsFetcher(options.dnsFetcher),
    });
  });

  app.delete("/orgs/:orgId/mcp/routers/:routerId", async (c) => {
    const auth = await requireHumanOrgOwnerOrAdmin(c);
    if (!auth.ok) return auth.response;

    const routerId = c.req.param("routerId").trim();
    if (!routerId) {
      return jsonErr(c, 404, "NOT_FOUND", "Remote MCP router was not found.");
    }

    const deleted = await c.env.DB.prepare(
      `DELETE FROM v9_remote_mcp_routers
       WHERE org_id = ? AND id = ?
       RETURNING id, room_id, name`,
    )
      .bind(auth.orgId, routerId)
      .first<{ id: string; room_id: string | null; name: string }>();

    if (!deleted) {
      return jsonErr(c, 404, "NOT_FOUND", "Remote MCP router was not found.");
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "role.change",
      action: "v9.mcp.router.deleted",
      targetType: "v9_remote_mcp_router",
      targetId: deleted.id,
      metadata: {
        room_id: deleted.room_id,
        name: deleted.name,
      },
    });

    return c.json({ ok: true, deleted: true, id: deleted.id });
  });

  app.delete("/orgs/:orgId/rooms/:roomId/mcp/routers/:routerId", async (c) => {
    const actor = await requireHumanRoomManagerOrApprover(c);
    if (actor instanceof Response) return actor;

    const routerId = c.req.param("routerId").trim();
    if (!routerId) {
      return jsonErr(c, 404, "NOT_FOUND", "Remote MCP router was not found.");
    }

    const deleted = await c.env.DB.prepare(
      `DELETE FROM v9_remote_mcp_routers
       WHERE org_id = ? AND room_id = ? AND id = ?
       RETURNING id, name`,
    )
      .bind(actor.orgId, actor.roomId, routerId)
      .first<{ id: string; name: string }>();

    if (!deleted) {
      return jsonErr(c, 404, "NOT_FOUND", "Remote MCP router was not found.");
    }

    await recordRoomActivity(
      c.env.DB,
      actor,
      "v9.mcp.router.deleted",
      `${deleted.id}:${deleted.name}`,
    );
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "role.change",
      action: "v9.mcp.router.deleted",
      targetType: "v9_remote_mcp_router",
      targetId: deleted.id,
      metadata: {
        room_id: actor.roomId,
        name: deleted.name,
      },
    });

    return c.json({ ok: true, deleted: true, id: deleted.id });
  });

  app.post("/orgs/:orgId/mcp/routers/:routerId/invoke", async (c) => {
    const auth = await authorizeEcosystemOrgMemberOrAgent(c, "room.message.send");
    if (!auth.ok) return auth.response;

    return handleInvokeMcpRouter(c, {
      orgId: auth.orgId,
      routeRoomId: null,
      actorType: auth.actorType,
      actorId: auth.actorId,
      roomActor: null,
      baseFetcher: getActiveFetcher(options.fetcher),
      dnsFetcher: getActiveDnsFetcher(options.dnsFetcher),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/mcp/routers/:routerId/invoke", async (c) => {
    const actor = await authorizeEcosystemRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;

    return handleInvokeMcpRouter(c, {
      orgId: actor.orgId,
      routeRoomId: actor.roomId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      roomActor: actor,
      baseFetcher: getActiveFetcher(options.fetcher),
      dnsFetcher: getActiveDnsFetcher(options.dnsFetcher),
    });
  });
}
