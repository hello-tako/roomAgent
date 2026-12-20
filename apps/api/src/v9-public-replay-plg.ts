import { createId, isId, redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Context } from "hono";
import { applyD1BookmarkHeader, openReadDbSession } from "./d1-session";
import {
  checkResourceLimit,
  denialBody,
  effectiveLimit,
  enforcementEnabled,
  resolveEntitlement,
} from "./entitlements";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipalDetails } from "./http-principal";
import { bumped, controls, limitedBody } from "./platform-control";
import { recordRoomActivity, type ApiApp, type RoomActor } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { canonicalizeJcs } from "./v9-agent-firewall";
import { computeMerkleLeafHashHex, computeMerkleTreeHeadHex } from "./v9-dpop-merkle-admin2";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import {
  authorizeW7Action,
  enforceW7RoomRbacIfEnabled,
  isOrgAbuseLocked,
  resolveW7HumanRole,
} from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const MAX_BODY_BYTES = 65_536;
const PUBLIC_REPLAY_RATE_LIMIT_PER_MIN = 120;
const REPLAY_FORK_RATE_LIMIT_PER_MIN = 10;
const MAX_SYNTHESIZED_STEPS = 50;
const MAX_SUPPLIED_STEPS = 100;
const MAX_STARTER_TASKS = 25;
const MAX_EXPIRES_HOURS = 8_760;
const DEFAULT_PACK_ID = "dev-release-pack";
const DEFAULT_PACK_NAME = "Software Release Control Pack";
const DEFAULT_RUBRIC_THRESHOLD = 85;
const RESERVED_PREVIEW_SLUG = "architecture-preview";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,56}[a-z0-9]$/;
const PACK_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const REPLAY_ID_RE = /^rpl_[0-9a-f]{32}$/;
const READONLY_SCOPES = new Set(["room.read", "task.read", "artifact.read"]);

const ZERO_WIDTH_BIDI_SCRUB_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const URL_QUERY_SECRET_SCRUB_RE =
  /([?&](?:access_token|api_key|apikey|token|secret|password|code|sig|signature|x-amz-signature|x-amz-security-token)=)[^&#\s"']+/gi;
const EMAIL_SCRUB_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const INTERNAL_ID_SCRUB_RE =
  /\b(?:usr|hum|sess|pat|ett|kmr_ett|org|emp|room|task|whk|w5t|dek|cbt|mkc|bgs|v9ap|v9cs)_[A-Za-z0-9_-]{8,}\b/g;
const SUPPLEMENTAL_SECRET_SCRUB_RE =
  /\b(?:sk-[A-Za-z0-9_-]{10,}|(?:sk|pk)_(?:live|test)_[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{12,}|kmr_(?!ett_)[A-Za-z0-9_-]{8,})\b/g;
const IPV4_OCTET_RE_SRC = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const PRIVATE_IPV4_SCRUB_RE = new RegExp(
  `(?<![A-Za-z0-9.])(?:` +
    `10\\.${IPV4_OCTET_RE_SRC}\\.${IPV4_OCTET_RE_SRC}\\.${IPV4_OCTET_RE_SRC}|` +
    `127\\.${IPV4_OCTET_RE_SRC}\\.${IPV4_OCTET_RE_SRC}\\.${IPV4_OCTET_RE_SRC}|` +
    `169\\.254\\.${IPV4_OCTET_RE_SRC}\\.${IPV4_OCTET_RE_SRC}|` +
    `192\\.168\\.${IPV4_OCTET_RE_SRC}\\.${IPV4_OCTET_RE_SRC}|` +
    `172\\.(?:1[6-9]|2\\d|3[01])\\.${IPV4_OCTET_RE_SRC}\\.${IPV4_OCTET_RE_SRC}|` +
    `100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.${IPV4_OCTET_RE_SRC}\\.${IPV4_OCTET_RE_SRC}` +
    `)(?![0-9.])`,
  "g",
);
const PRIVATE_IPV6_SCRUB_RE =
  /(?<![0-9A-Za-z:])(?:::ffff:(?:127|10|192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){1,3}|::1|0{1,4}::1|(?:0{1,4}:){7}0{0,3}1|(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]+(?:%[0-9A-Za-z._-]+)?)(?![0-9A-Za-z])/gi;
const INTERNAL_HOST_SCRUB_RE = /\b[a-z0-9.-]+\.(?:svc\.cluster\.local|internal|local|corp|lan)\b/gi;

export type PublicReplayStepKind = "agent" | "diff" | "approval";
export type PublicReplayApprovalStatus = "approved" | "pending" | "rejected";

export interface PublicReplayStepInput {
  seq?: number;
  event_id?: string;
  kind?: PublicReplayStepKind;
  actor_name?: string;
  actor_role?: string;
  timestamp?: string;
  summary?: string;
  body?: string;
  lease_paths?: string[];
  diff?: unknown;
  approval_status?: PublicReplayApprovalStatus;
}

export interface PublicReplayStep {
  seq: number;
  event_id: string;
  kind: PublicReplayStepKind;
  actor_name: string;
  actor_role: string;
  timestamp: string;
  summary: string;
  body: string;
  sha256: string;
  lease_paths?: string[];
  diff?: unknown;
  approval_status?: PublicReplayApprovalStatus;
}

export interface ReplayStarterTaskSpec {
  key: string;
  title: string;
  objective: string;
  human_review_required: boolean;
  depends_on: string[];
}

export interface ReplayForkConfig {
  pack_id: string;
  pack_name: string;
  rubric_name: string;
  rubric_threshold: number;
  starter_tasks: ReplayStarterTaskSpec[];
}

interface PublicRoomReplayRow {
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

const ARCHITECTURE_PREVIEW_FORK_CONFIG: ReplayForkConfig = {
  pack_id: DEFAULT_PACK_ID,
  pack_name: DEFAULT_PACK_NAME,
  rubric_name: "Software Release Control Gate",
  rubric_threshold: 90,
  starter_tasks: [
    {
      key: "scope_and_lease",
      title: "Scope Release & Acquire File Leases",
      objective:
        "Define scoped target paths, acquire exclusive file leases, and confirm clean workspace baseline.",
      human_review_required: false,
      depends_on: [],
    },
    {
      key: "implement_and_verify",
      title: "Implement Patch & Pass Automated Rubric Gate",
      objective:
        "Implement minimal well-tested changes, execute verification checks, and satisfy the rubric evaluation threshold.",
      human_review_required: false,
      depends_on: ["scope_and_lease"],
    },
    {
      key: "human_release_approval",
      title: "Human Approval & Production Merge Gate",
      objective:
        "Review DLP-sanitized diff, rubric score receipt, and rollback plan prior to final human release approval.",
      human_review_required: true,
      depends_on: ["implement_and_verify"],
    },
  ],
};

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 429 | 500,
  code: string,
  message: string,
): Response {
  c.header("cache-control", "no-store");
  c.header("x-content-type-options", "nosniff");
  return c.json(
    {
      error: {
        code,
        message,
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}

function applyNoStoreHeaders(c: Ctx): void {
  c.header("cache-control", "no-store");
  c.header("x-content-type-options", "nosniff");
}

function extractClientIp(c: Ctx): string {
  const cfIp = c.req.header("cf-connecting-ip")?.split(",", 1)[0]?.trim();
  if (cfIp) return cfIp;
  const xff = c.req.header("x-forwarded-for")?.split(",", 1)[0]?.trim();
  if (xff) return xff;
  return "local";
}

async function readLimitedJsonObject(
  c: Ctx,
  options?: { allowEmpty?: boolean },
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const declared = c.req.header("content-length");
  if (declared !== undefined && declared.trim() !== "") {
    const parsedLen = Number(declared);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > MAX_BODY_BYTES) {
      return {
        ok: false,
        response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB limit."),
      };
    }
  }
  let raw: string | null;
  try {
    raw = await limitedBody(c.req.raw, MAX_BODY_BYTES);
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
  if (raw.trim() === "") {
    if (options?.allowEmpty) {
      return { ok: true, value: {} };
    }
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "JSON object body is required."),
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
      response: jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object."),
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/**
 * Multi-pass DLP text sanitizer for public room replays.
 * Scrubs secrets (`redactSecrets` + supplemental provider/Kumiro tokens), email addresses,
 * internal user/human/session/PAT/ephemeral identifiers, and RFC 1918 private IPv4 literals.
 */
export function scrubPublicReplayText(input: string): string {
  let current = input.replace(ZERO_WIDTH_BIDI_SCRUB_RE, "");
  for (let pass = 0; pass < 2; pass += 1) {
    current = redactSecrets(
      current
        .replace(URL_QUERY_SECRET_SCRUB_RE, "$1[query-secret-redacted]")
        .replace(INTERNAL_ID_SCRUB_RE, "[id-redacted]"),
    )
      .replace(EMAIL_SCRUB_RE, "[email-redacted]")
      .replace(INTERNAL_ID_SCRUB_RE, "[id-redacted]")
      .replace(SUPPLEMENTAL_SECRET_SCRUB_RE, "[REDACTED_SECRET]")
      .replace(PRIVATE_IPV6_SCRUB_RE, "[ip-redacted]")
      .replace(PRIVATE_IPV4_SCRUB_RE, "[ip-redacted]")
      .replace(INTERNAL_HOST_SCRUB_RE, "[internal-host-redacted]");
  }
  return current;
}

function scrubPublicReplayValue(value: unknown, depth = 0): unknown {
  if (depth > 8) {
    return null;
  }
  if (typeof value === "string") {
    return scrubPublicReplayText(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "boolean" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => scrubPublicReplayValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 64)) {
      if (v !== undefined) {
        out[scrubPublicReplayText(k)] = scrubPublicReplayValue(v, depth + 1);
      }
    }
    return out;
  }
  return undefined;
}

function isStepKind(value: unknown): value is PublicReplayStepKind {
  return value === "agent" || value === "diff" || value === "approval";
}

function isApprovalStatus(value: unknown): value is PublicReplayApprovalStatus {
  return value === "approved" || value === "pending" || value === "rejected";
}

/**
 * Scrubs all fields of a replay step and computes its deterministic JCS SHA-256 receipt
 * (`sha256: "sha256:" + sha256Hex(canonicalizeJcs(stepWithoutHash))`).
 */
export async function scrubPublicReplayStep(
  rawStep: PublicReplayStepInput,
  seq: number,
  fallbackTimestamp: string,
): Promise<PublicReplayStep> {
  const kind: PublicReplayStepKind = isStepKind(rawStep.kind) ? rawStep.kind : "agent";
  const defaultActorName =
    kind === "approval" ? "Human Approver" : kind === "diff" ? "Code Agent" : "Room Agent";
  const defaultActorRole =
    kind === "approval" ? "approver" : kind === "diff" ? "engineer" : "agent";

  const eventId =
    typeof rawStep.event_id === "string" && rawStep.event_id.trim().length > 0
      ? scrubPublicReplayText(rawStep.event_id.trim()).slice(0, 120)
      : `evt_replay_${String(seq).padStart(3, "0")}`;

  const actorName =
    typeof rawStep.actor_name === "string" && rawStep.actor_name.trim().length > 0
      ? scrubPublicReplayText(rawStep.actor_name.trim()).slice(0, 120)
      : defaultActorName;

  const actorRole =
    typeof rawStep.actor_role === "string" && rawStep.actor_role.trim().length > 0
      ? scrubPublicReplayText(rawStep.actor_role.trim()).slice(0, 80)
      : defaultActorRole;

  const timestamp =
    typeof rawStep.timestamp === "string" && rawStep.timestamp.trim().length > 0
      ? scrubPublicReplayText(rawStep.timestamp.trim()).slice(0, 64)
      : fallbackTimestamp;

  const scrubbedFullBody =
    typeof rawStep.body === "string" ? scrubPublicReplayText(rawStep.body.trim()) : "";
  const body = scrubbedFullBody.slice(0, 8_000);

  const summary =
    typeof rawStep.summary === "string" && rawStep.summary.trim().length > 0
      ? scrubPublicReplayText(rawStep.summary.trim()).slice(0, 400)
      : scrubbedFullBody.slice(0, 160) || `${defaultActorName} ${kind} step #${seq}`;

  let leasePaths: string[] | undefined;
  if (Array.isArray(rawStep.lease_paths)) {
    leasePaths = rawStep.lease_paths
      .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      .slice(0, 32)
      .map((p) => scrubPublicReplayText(p.trim()).slice(0, 240));
  }

  let diff: unknown;
  if (rawStep.diff !== undefined && rawStep.diff !== null) {
    diff = scrubPublicReplayValue(rawStep.diff);
  }

  let approvalStatus: PublicReplayApprovalStatus | undefined;
  if (isApprovalStatus(rawStep.approval_status)) {
    approvalStatus = rawStep.approval_status;
  } else if (kind === "approval") {
    approvalStatus = "approved";
  }

  const stepWithoutHash: Omit<PublicReplayStep, "sha256"> = {
    seq,
    event_id: eventId,
    kind,
    actor_name: actorName,
    actor_role: actorRole,
    timestamp,
    summary,
    body,
    ...(leasePaths !== undefined ? { lease_paths: leasePaths } : {}),
    ...(diff !== undefined ? { diff } : {}),
    ...(approvalStatus !== undefined ? { approval_status: approvalStatus } : {}),
  };

  const stepDigestHex = await sha256Hex(canonicalizeJcs(stepWithoutHash));
  return {
    ...stepWithoutHash,
    sha256: `sha256:${stepDigestHex}`,
  };
}

/**
 * Computes the RFC 9162 Merkle Tree Head (`"sha256:" + rootHex`) over ordered replay steps.
 */
export async function computePublicReplayMerkleRoot(
  steps: readonly PublicReplayStep[],
): Promise<string> {
  const leafHashesHex = await Promise.all(
    steps.map((step) => {
      const rawHex = step.sha256.startsWith("sha256:")
        ? step.sha256.slice("sha256:".length)
        : step.sha256;
      return computeMerkleLeafHashHex(step.seq, rawHex);
    }),
  );
  const rootHex = await computeMerkleTreeHeadHex(leafHashesHex);
  return `sha256:${rootHex}`;
}

function slugBaseFromTitle(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/\[[a-z0-9_-]+\]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  const base = cleaned.length >= 3 ? cleaned.slice(0, 44).replace(/-+$/g, "") : "room-replay";
  return base.length >= 3 ? base : "room-replay";
}

function generateCandidateSlug(title: string): string {
  const base = slugBaseFromTitle(title);
  return `${base}-${randomHex(4)}`;
}

function buildDefaultStarterTasks(packName: string, replayTitle: string): ReplayStarterTaskSpec[] {
  const safePack = scrubPublicReplayText(packName).slice(0, 80) || DEFAULT_PACK_NAME;
  const safeTitle = scrubPublicReplayText(replayTitle).slice(0, 100) || "Room Replay";
  return [
    {
      key: "plan_and_scope",
      title: `Scope ${safePack} Workflow`,
      objective: `Initialize room plan forked from "${safeTitle}" and acquire scoped file leases.`,
      human_review_required: false,
      depends_on: [],
    },
    {
      key: "execute_and_eval",
      title: "Execute Implementation & Verify Rubric Gate",
      objective: `Run multi-agent implementation steps and verify automated rubric evaluation for ${safePack}.`,
      human_review_required: false,
      depends_on: ["plan_and_scope"],
    },
    {
      key: "human_signoff",
      title: "Human Approval & Release Sign-Off",
      objective: `Complete final human review and approval gate for ${safePack}.`,
      human_review_required: true,
      depends_on: ["execute_and_eval"],
    },
  ];
}

function parseAndScrubStarterTasks(
  rawStarterTasks: unknown,
  packName: string,
  replayTitle: string,
): { ok: true; tasks: ReplayStarterTaskSpec[] } | { ok: false; message: string } {
  if (rawStarterTasks === undefined || rawStarterTasks === null) {
    return { ok: true, tasks: buildDefaultStarterTasks(packName, replayTitle) };
  }
  if (!Array.isArray(rawStarterTasks)) {
    return { ok: false, message: "starter_tasks must be an array." };
  }
  if (rawStarterTasks.length > MAX_STARTER_TASKS) {
    return {
      ok: false,
      message: `starter_tasks must contain at most ${MAX_STARTER_TASKS} items.`,
    };
  }
  if (rawStarterTasks.length === 0) {
    return { ok: true, tasks: buildDefaultStarterTasks(packName, replayTitle) };
  }

  const seenKeys = new Set<string>();
  const normalized: ReplayStarterTaskSpec[] = [];

  for (let i = 0; i < rawStarterTasks.length; i += 1) {
    const item = rawStarterTasks[i];
    const defaultKey = `step_${i + 1}`;
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (!trimmed) {
        return { ok: false, message: `starter_tasks[${i}] must not be empty.` };
      }
      const cleanTitle = scrubPublicReplayText(trimmed).slice(0, 140);
      seenKeys.add(defaultKey);
      normalized.push({
        key: defaultKey,
        title: cleanTitle,
        objective: cleanTitle,
        human_review_required: false,
        depends_on: i > 0 ? [`step_${i}`] : [],
      });
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {
        ok: false,
        message: `starter_tasks[${i}] must be a string or task specification object.`,
      };
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.title !== "string" || rec.title.trim().length === 0) {
      return { ok: false, message: `starter_tasks[${i}].title must be a non-empty string.` };
    }
    const rawKey =
      typeof rec.key === "string" && /^[A-Za-z0-9_-]{1,48}$/.test(rec.key.trim())
        ? rec.key.trim()
        : defaultKey;
    const key = seenKeys.has(rawKey) ? `${rawKey}_${i + 1}` : rawKey;
    const cleanTitle = scrubPublicReplayText(rec.title.trim()).slice(0, 140);
    const cleanObjective =
      typeof rec.objective === "string" && rec.objective.trim().length > 0
        ? scrubPublicReplayText(rec.objective.trim()).slice(0, 600)
        : cleanTitle;
    const humanReviewRequired = rec.human_review_required === true;
    const rawDeps = Array.isArray(rec.depends_on)
      ? rec.depends_on.filter((d): d is string => typeof d === "string" && seenKeys.has(d.trim()))
      : [];
    const dependsOn = [...new Set(rawDeps.map((d) => d.trim()))];

    seenKeys.add(key);
    normalized.push({
      key,
      title: cleanTitle,
      objective: cleanObjective,
      human_review_required: humanReviewRequired,
      depends_on: dependsOn,
    });
  }

  return { ok: true, tasks: normalized };
}

async function checkOrgGovernanceLocks(c: Ctx, orgId: string): Promise<Response | null> {
  const [ctrl, abuseLocked] = await Promise.all([
    controls(c.env.DB, orgId, c.env),
    isOrgAbuseLocked(c.env.DB, orgId),
  ]);
  if (ctrl.locked) {
    return jsonErr(c, 403, "ORG_LOCKED", "Organization is locked by platform policy.");
  }
  if (abuseLocked) {
    return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
  }
  return null;
}

async function authorizeHumanReplayManager(c: Ctx): Promise<
  | {
      ok: true;
      orgId: string;
      roomId: string;
      roomName: string;
      userId: string;
      actor: RoomActor;
    }
  | { ok: false; response: Response }
> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Room was not found.") };
  }

  const principal = await resolveHttpPrincipalDetails(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );

  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Room was not found.") };
    }
    if (principal.reason === "CSRF_INVALID") {
      return {
        ok: false,
        response: jsonErr(c, 403, "CSRF_INVALID", "Valid CSRF double-submit token is required."),
      };
    }
    if (principal.reason === "SESSION_INVALID" || principal.reason === "SESSION_EXPIRED") {
      return {
        ok: false,
        response: jsonErr(c, 401, principal.reason, "Valid authentication is required."),
      };
    }
    return { ok: false, response: jsonErr(c, 403, "FORBIDDEN", "Permission denied.") };
  }

  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Agents are forbidden from publishing or revoking public room replays.",
      ),
    };
  }

  if (
    principal.effectivePermissions &&
    !principal.effectivePermissions.has("room.message.send") &&
    !principal.effectivePermissions.has("artifact.approve") &&
    !principal.effectivePermissions.has("security.audit")
  ) {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Token lacks required room management scope."),
    };
  }

  const lockErr = await checkOrgGovernanceLocks(c, orgId);
  if (lockErr) {
    return { ok: false, response: lockErr };
  }

  const roomRow = await c.env.DB.prepare(
    `SELECT r.name AS room_name,
            o.created_by_user_id AS org_creator_id,
            rr.role AS room_role,
            EXISTS(
              SELECT 1 FROM organization_human_memberships h
              WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
            ) AS active_org_member,
            (
              SELECT h.role FROM organization_human_memberships h
              WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
              LIMIT 1
            ) AS org_role
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     LEFT JOIN room_roles rr
       ON rr.org_id = r.org_id AND rr.room_id = r.id
      AND rr.actor_type = 'human' AND rr.actor_id = ?
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'
     LIMIT 1`,
  )
    .bind(principal.actorId, principal.actorId, principal.actorId, orgId, roomId)
    .first<{
      room_name: string;
      org_creator_id: string;
      room_role: "approver" | "member" | null;
      active_org_member: number;
      org_role: string | null;
    }>();

  if (!roomRow) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Room was not found.") };
  }

  const isPrimaryOrgOwner = principal.actorId === roomRow.org_creator_id;
  const isActiveOrgOwnerOrAdmin =
    roomRow.active_org_member === 1 &&
    (roomRow.org_role === "owner" || roomRow.org_role === "admin");
  const isActiveRoomApprover = roomRow.active_org_member === 1 && roomRow.room_role === "approver";

  if (!isPrimaryOrgOwner && !isActiveOrgOwnerOrAdmin && !isActiveRoomApprover) {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Publishing or revoking a public replay requires a human room owner, room approver, org owner, or org admin.",
      ),
    };
  }

  if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(c.env, orgId, principal.actorId);
    if (!w7Role.active || w7Role.role === "guest" || w7Role.role === "billing") {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "W7 role policy forbids public replay publishing."),
      };
    }
    if (w7Role.role !== "owner" && w7Role.role !== "admin" && !isActiveRoomApprover) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "Manager authority is required to publish replays."),
      };
    }
    const w7Rbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      orgId,
      principal.actorId,
      roomId,
      "room.message.send",
    );
    if (!w7Rbac.allow) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "W7 room RBAC denied replay mutation."),
      };
    }
  }

  const orgPermission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: "human",
    actorId: principal.actorId,
    action: "room.message.send",
    resourceType: "room",
    resourceId: roomId,
  });
  if (orgPermission.decision !== "ALLOW") {
    return {
      ok: false,
      response: jsonErr(
        c,
        orgPermission.reason === "TENANT_BOUNDARY" ? 404 : 403,
        orgPermission.reason === "TENANT_BOUNDARY" ? "NOT_FOUND" : "FORBIDDEN",
        "Permission denied.",
      ),
    };
  }

  const effectiveRoomRole: RoomActor["role"] =
    isPrimaryOrgOwner || roomRow.org_role === "owner" ? "owner" : "approver";

  return {
    ok: true,
    orgId,
    roomId,
    roomName: roomRow.room_name,
    userId: principal.actorId,
    actor: {
      orgId,
      roomId,
      actorType: "human",
      actorId: principal.actorId,
      role: effectiveRoomRole,
    },
  };
}

async function authorizeRoomReplayReader(
  c: Ctx,
): Promise<{ ok: true; orgId: string; roomId: string } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Room was not found.") };
  }

  const principal = await resolveHttpPrincipalDetails(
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

  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Room was not found.") };
    }
    if (principal.reason === "SESSION_INVALID" || principal.reason === "SESSION_EXPIRED") {
      return {
        ok: false,
        response: jsonErr(c, 401, principal.reason, "Valid authentication is required."),
      };
    }
    return { ok: false, response: jsonErr(c, 403, "FORBIDDEN", "Permission denied.") };
  }

  const lockErr = await checkOrgGovernanceLocks(c, orgId);
  if (lockErr) {
    return { ok: false, response: lockErr };
  }

  const row = await c.env.DB.prepare(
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
      principal.actorId,
      principal.actorId,
      principal.actorId,
      principal.actorType,
      principal.actorId,
      orgId,
      roomId,
    )
    .first<{
      owner: string;
      room_role: RoomActor["role"] | null;
      joined: number;
      active_human: number;
      org_role: string | null;
    }>();

  if (!row) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Room was not found.") };
  }

  if (principal.actorType === "employee") {
    if (!row.joined) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "Employee is not an active member of this room."),
      };
    }
    if (row.room_role === "agent_readonly" && !READONLY_SCOPES.has("room.read")) {
      return { ok: false, response: jsonErr(c, 403, "FORBIDDEN", "Permission denied.") };
    }
  } else {
    const isOrgManager =
      principal.actorId === row.owner || row.org_role === "owner" || row.org_role === "admin";
    if (!isOrgManager && !(row.active_human === 1 && row.room_role)) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "Caller does not have access to this room."),
      };
    }
    const w7Rbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      orgId,
      principal.actorId,
      roomId,
      "room.read",
    );
    if (!w7Rbac.allow) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "W7 room RBAC denied read access."),
      };
    }
  }

  const orgPerm = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: principal.actorType,
    actorId: principal.actorId,
    action: "room.read",
    resourceType: "room",
    resourceId: roomId,
  });
  if (orgPerm.decision !== "ALLOW") {
    return { ok: false, response: jsonErr(c, 403, "FORBIDDEN", "Permission denied.") };
  }

  return { ok: true, orgId, roomId };
}

async function authorizeHumanOrgForkCaller(c: Ctx): Promise<
  | {
      ok: true;
      orgId: string;
      userId: string;
      isOrgOwner: boolean;
    }
  | { ok: false; response: Response }
> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const principal = await resolveHttpPrincipalDetails(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "",
    {
      cookieHeader: c.req.header("cookie"),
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
    if (principal.reason === "SESSION_INVALID" || principal.reason === "SESSION_EXPIRED") {
      return {
        ok: false,
        response: jsonErr(c, 401, principal.reason, "Valid human authentication is required."),
      };
    }
    return { ok: false, response: jsonErr(c, 403, "FORBIDDEN", "Permission denied.") };
  }

  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only human organization members may fork public replay packs.",
      ),
    };
  }

  if (
    principal.effectivePermissions &&
    !principal.effectivePermissions.has("room.create") &&
    !principal.effectivePermissions.has("agent.invite")
  ) {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Token lacks required room.create or agent.invite scope.",
      ),
    };
  }

  const lockErr = await checkOrgGovernanceLocks(c, orgId);
  if (lockErr) {
    return { ok: false, response: lockErr };
  }

  const orgRow = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner_id,
            (
              SELECT h.role FROM organization_human_memberships h
              WHERE h.org_id = o.id AND h.user_id = ? AND h.status = 'active'
              LIMIT 1
            ) AS member_role
     FROM organizations o
     WHERE o.id = ? AND o.status = 'active'
     LIMIT 1`,
  )
    .bind(principal.actorId, orgId)
    .first<{ owner_id: string; member_role: string | null }>();

  if (!orgRow) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const isPrimaryOwner = orgRow.owner_id === principal.actorId;
  const w7Enabled = isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED");
  let w7ForkPermitted = false;

  if (w7Enabled) {
    const w7Rbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      orgId,
      principal.actorId,
      null,
      "room.create",
    );
    if (!w7Rbac.allow) {
      return {
        ok: false,
        response: jsonErr(
          c,
          403,
          "FORBIDDEN",
          "Role policy does not permit creating rooms from replay packs.",
        ),
      };
    }
    const w7Invite = await authorizeW7Action(c.env, orgId, principal.actorId, "agent.invite");
    if (!w7Invite.allowed) {
      return {
        ok: false,
        response: jsonErr(
          c,
          403,
          "FORBIDDEN",
          "Role policy does not permit creating rooms from replay packs.",
        ),
      };
    }
    w7ForkPermitted = true;
  } else {
    const hasManagerRole =
      isPrimaryOwner || orgRow.member_role === "owner" || orgRow.member_role === "admin";
    if (!hasManagerRole) {
      return {
        ok: false,
        response: jsonErr(
          c,
          403,
          "FORBIDDEN",
          "Active organization owner or admin permission is required to create forked rooms.",
        ),
      };
    }
  }

  const orgPerm = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: "human",
    actorId: principal.actorId,
    action: "agent.invite",
    resourceType: "organization",
    resourceId: orgId,
  });
  if (orgPerm.decision !== "ALLOW") {
    const allowedViaW7Binding = orgPerm.reason === "NO_PERMISSION" && w7ForkPermitted;
    if (!allowedViaW7Binding) {
      return {
        ok: false,
        response: jsonErr(
          c,
          orgPerm.reason === "TENANT_BOUNDARY" ? 404 : 403,
          orgPerm.reason === "TENANT_BOUNDARY" ? "NOT_FOUND" : "FORBIDDEN",
          "Permission denied.",
        ),
      };
    }
  }

  return {
    ok: true,
    orgId,
    userId: principal.actorId,
    isOrgOwner: isPrimaryOwner || orgRow.member_role === "owner",
  };
}

function extractArtifactPreviewBody(kind: string, contentJson: string): string {
  try {
    const parsed: unknown = JSON.parse(contentJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return "";
    }
    const rec = parsed as Record<string, unknown>;
    if (kind === "code") {
      const filePart = typeof rec.file_path === "string" ? `File: ${rec.file_path}\n` : "";
      const textPart =
        typeof rec.diff === "string"
          ? rec.diff
          : typeof rec.patch === "string"
            ? rec.patch
            : typeof rec.code === "string"
              ? rec.code
              : "";
      return scrubPublicReplayText(`${filePart}${textPart}`.trim()).slice(0, 4_000);
    }
    for (const candidate of [rec.markdown, rec.text, rec.body, rec.content, rec.summary]) {
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return scrubPublicReplayText(candidate.trim()).slice(0, 4_000);
      }
    }
    return scrubPublicReplayText(JSON.stringify(rec)).slice(0, 2_000);
  } catch {
    return "";
  }
}

async function synthesizeReplayStepsFromRoomHistory(
  db: D1Database,
  orgId: string,
  roomId: string,
): Promise<PublicReplayStepInput[]> {
  const [activityRes, artifactsRes, employeesRes] = await Promise.all([
    db
      .prepare(
        `SELECT id, actor_id, action, subject, created_at
         FROM room_activity
         WHERE org_id = ? AND room_id = ?
         ORDER BY id ASC
         LIMIT 35`,
      )
      .bind(orgId, roomId)
      .all<{
        id: number;
        actor_id: string;
        action: string;
        subject: string;
        created_at: string;
      }>(),
    db
      .prepare(
        `SELECT id, kind, title, content_json, review_status, current_version,
                created_by_type, created_by_id, created_at, updated_at
         FROM w3_rich_artifacts
         WHERE org_id = ? AND room_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT 25`,
      )
      .bind(orgId, roomId)
      .all<{
        id: string;
        kind: string;
        title: string;
        content_json: string;
        review_status: string;
        current_version: number;
        created_by_type: "human" | "employee";
        created_by_id: string;
        created_at: string;
        updated_at: string;
      }>()
      .catch(() => ({ results: [] })),
    db
      .prepare(`SELECT id, display_name FROM employees WHERE org_id = ? LIMIT 100`)
      .bind(orgId)
      .all<{ id: string; display_name: string }>()
      .catch(() => ({ results: [] })),
  ]);

  const empNames = new Map<string, string>();
  for (const emp of employeesRes.results ?? []) {
    empNames.set(emp.id, emp.display_name);
  }

  const entries: Array<{ sortTs: string; sortTie: number; step: PublicReplayStepInput }> = [];
  let tie = 0;

  for (const act of activityRes.results ?? []) {
    tie += 1;
    const isApproval = act.action.startsWith("approval.");
    const approvalStatus: PublicReplayApprovalStatus | undefined = isApproval
      ? act.action.endsWith(".rejected")
        ? "rejected"
        : act.action.endsWith(".pending")
          ? "pending"
          : "approved"
      : undefined;
    const isEmp = act.actor_id.startsWith("emp_");
    const actorName = isEmp
      ? (empNames.get(act.actor_id) ?? "Room Agent")
      : isApproval
        ? "Human Approver"
        : "Workspace Operator";

    entries.push({
      sortTs: act.created_at,
      sortTie: tie,
      step: {
        event_id: `evt_act_${act.id}`,
        kind: isApproval ? "approval" : "agent",
        actor_name: actorName,
        actor_role: isApproval ? "approver" : isEmp ? "agent" : "operator",
        timestamp: act.created_at,
        summary: `Room action: ${act.action}`,
        body: `Executed ${act.action} on ${act.subject}`,
        ...(approvalStatus ? { approval_status: approvalStatus } : {}),
      },
    });
  }

  for (const art of artifactsRes.results ?? []) {
    tie += 1;
    const isCode = art.kind === "code";
    const isApproved = art.review_status === "approved" || art.review_status === "published";
    const kind: PublicReplayStepKind = isCode ? "diff" : isApproved ? "approval" : "agent";
    const actorName =
      art.created_by_type === "employee"
        ? (empNames.get(art.created_by_id) ?? "Artifact Agent")
        : isApproved
          ? "Human Reviewer"
          : "Workspace Author";
    const previewBody = extractArtifactPreviewBody(art.kind, art.content_json);

    entries.push({
      sortTs: art.updated_at || art.created_at,
      sortTie: tie,
      step: {
        event_id: `evt_art_${art.id}`,
        kind,
        actor_name: actorName,
        actor_role: art.created_by_type === "employee" ? "engineer" : "reviewer",
        timestamp: art.updated_at || art.created_at,
        summary: `${art.title} (v${art.current_version}, ${art.review_status})`,
        body: previewBody || `${art.kind} artifact ${art.title}`,
        ...(kind === "approval" ? { approval_status: "approved" } : {}),
      },
    });
  }

  entries.sort((a, b) => {
    if (a.sortTs !== b.sortTs) {
      return a.sortTs.localeCompare(b.sortTs);
    }
    return a.sortTie - b.sortTie;
  });

  return entries.slice(0, MAX_SYNTHESIZED_STEPS).map((item) => item.step);
}

function parseStoredSteps(rawJson: string): PublicReplayStep[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (Array.isArray(parsed)) {
      return parsed as PublicReplayStep[];
    }
  } catch {
    // Ignore malformed JSON fallback.
  }
  return [];
}

function parseStoredForkConfig(
  rawJson: string,
  fallbackPackId: string,
  fallbackPackName: string,
  fallbackTitle: string,
): ReplayForkConfig {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const packId =
        typeof rec.pack_id === "string" && PACK_ID_RE.test(rec.pack_id)
          ? rec.pack_id
          : fallbackPackId;
      const packName =
        typeof rec.pack_name === "string" && rec.pack_name.trim().length > 0
          ? rec.pack_name
          : fallbackPackName;
      const rubricName =
        typeof rec.rubric_name === "string" && rec.rubric_name.trim().length > 0
          ? rec.rubric_name
          : `${packName} Release Gate`;
      const rubricThreshold =
        typeof rec.rubric_threshold === "number" &&
        Number.isInteger(rec.rubric_threshold) &&
        rec.rubric_threshold >= 1 &&
        rec.rubric_threshold <= 100
          ? rec.rubric_threshold
          : DEFAULT_RUBRIC_THRESHOLD;
      const parsedTasks = parseAndScrubStarterTasks(rec.starter_tasks, packName, fallbackTitle);
      return {
        pack_id: packId,
        pack_name: packName,
        rubric_name: rubricName,
        rubric_threshold: rubricThreshold,
        starter_tasks: parsedTasks.ok
          ? parsedTasks.tasks
          : buildDefaultStarterTasks(packName, fallbackTitle),
      };
    }
  } catch {
    // Ignore malformed JSON fallback.
  }
  return {
    pack_id: fallbackPackId,
    pack_name: fallbackPackName,
    rubric_name: `${fallbackPackName} Release Gate`,
    rubric_threshold: DEFAULT_RUBRIC_THRESHOLD,
    starter_tasks: buildDefaultStarterTasks(fallbackPackName, fallbackTitle),
  };
}

function serializeManagedReplay(row: PublicRoomReplayRow) {
  const steps = parseStoredSteps(row.steps_json);
  const forkConfig = parseStoredForkConfig(
    row.fork_config_json,
    row.pack_id,
    row.pack_name,
    row.title,
  );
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
    fork_count: row.fork_count,
    status: row.status,
    expires_at: row.expires_at,
    published_by: row.published_by,
    verified_at: row.verified_at,
    created_at: row.created_at,
    revoked_at: row.revoked_at,
    public_url: `/replay/${row.slug}`,
    steps,
    fork_config: forkConfig,
  };
}

/**
 * Registers Kumiro V9 Wave N5-C DLP-Sanitized Public Room Replay & `1-Click Fork Pack` PLG routes.
 */
export function registerV9PublicReplayPlgRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("V9_PUBLIC_REPLAY_PLG_ENABLED");

  app.post("/orgs/:orgId/rooms/:roomId/replays", flag, async (c) => {
    applyNoStoreHeaders(c);
    const auth = await authorizeHumanReplayManager(c);
    if (!auth.ok) return auth.response;

    const bodyRes = await readLimitedJsonObject(c, { allowEmpty: true });
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.value;

    if (
      body.title !== undefined &&
      (typeof body.title !== "string" || body.title.trim().length === 0 || body.title.length > 200)
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "title must be a string between 1 and 200 chars.");
    }
    if (
      body.subtitle !== undefined &&
      (typeof body.subtitle !== "string" || body.subtitle.length > 320)
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "subtitle must be a string up to 320 chars.");
    }

    const rawTitle = typeof body.title === "string" ? body.title.trim() : `${auth.roomName} Replay`;
    const cleanTitle = scrubPublicReplayText(rawTitle).slice(0, 180) || "Public Room Replay";

    const rawSubtitle =
      typeof body.subtitle === "string"
        ? body.subtitle.trim()
        : "DLP-sanitized multi-agent room replay with cryptographic Merkle verification";
    const cleanSubtitle = scrubPublicReplayText(rawSubtitle).slice(0, 300);

    let cleanPackId = DEFAULT_PACK_ID;
    if (body.pack_id !== undefined && body.pack_id !== null) {
      if (typeof body.pack_id !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "pack_id must be a valid slug identifier.");
      }
      const candidatePackId = scrubPublicReplayText(body.pack_id.trim().toLowerCase());
      if (!PACK_ID_RE.test(candidatePackId)) {
        return jsonErr(c, 400, "INVALID_INPUT", "pack_id must match ^[a-z0-9][a-z0-9-]{1,62}$.");
      }
      cleanPackId = candidatePackId;
    }

    let cleanPackName = DEFAULT_PACK_NAME;
    if (body.pack_name !== undefined && body.pack_name !== null) {
      if (
        typeof body.pack_name !== "string" ||
        body.pack_name.trim().length === 0 ||
        body.pack_name.length > 120
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "pack_name must be a non-empty string up to 120 chars.",
        );
      }
      cleanPackName = scrubPublicReplayText(body.pack_name.trim()).slice(0, 120);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let expiresAt: string | null = null;
    if (body.expires_in_hours !== undefined && body.expires_in_hours !== null) {
      if (
        typeof body.expires_in_hours !== "number" ||
        !Number.isFinite(body.expires_in_hours) ||
        body.expires_in_hours <= 0 ||
        body.expires_in_hours > MAX_EXPIRES_HOURS
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `expires_in_hours must be a positive number up to ${MAX_EXPIRES_HOURS}.`,
        );
      }
      const ttlMs = Math.max(1, Math.round(body.expires_in_hours * 3_600_000));
      expiresAt = new Date(nowMs + ttlMs).toISOString();
    }

    let explicitSlug: string | null = null;
    if (body.slug !== undefined && body.slug !== null) {
      if (typeof body.slug !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "slug must be a lowercase URL slug string.");
      }
      const trimmedSlug = body.slug.trim();
      if (trimmedSlug === RESERVED_PREVIEW_SLUG) {
        return jsonErr(
          c,
          409,
          "SLUG_ALREADY_EXISTS",
          `Slug '${RESERVED_PREVIEW_SLUG}' is reserved.`,
        );
      }
      if (!SLUG_RE.test(trimmedSlug)) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "slug must match ^[a-z0-9][a-z0-9-]{2,56}[a-z0-9]$.",
        );
      }
      const existingSlug = await c.env.DB.prepare(
        `SELECT id FROM v9_public_room_replays WHERE slug = ? LIMIT 1`,
      )
        .bind(trimmedSlug)
        .first<{ id: string }>();
      if (existingSlug) {
        return jsonErr(
          c,
          409,
          "SLUG_ALREADY_EXISTS",
          `Replay slug '${trimmedSlug}' already exists.`,
        );
      }
      explicitSlug = trimmedSlug;
    }

    let rawStepsInput: PublicReplayStepInput[];
    if (body.steps !== undefined && body.steps !== null) {
      if (!Array.isArray(body.steps)) {
        return jsonErr(c, 400, "INVALID_INPUT", "steps must be an array.");
      }
      if (body.steps.length > MAX_SUPPLIED_STEPS) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `steps must contain at most ${MAX_SUPPLIED_STEPS} items.`,
        );
      }
      if (body.steps.length === 0) {
        rawStepsInput = await synthesizeReplayStepsFromRoomHistory(
          c.env.DB,
          auth.orgId,
          auth.roomId,
        );
      } else {
        const validated: PublicReplayStepInput[] = [];
        for (let i = 0; i < body.steps.length; i += 1) {
          const item = body.steps[i];
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            return jsonErr(c, 400, "INVALID_INPUT", `steps[${i}] must be an object.`);
          }
          const rec = item as Record<string, unknown>;
          if (rec.kind !== undefined && !isStepKind(rec.kind)) {
            return jsonErr(
              c,
              400,
              "INVALID_INPUT",
              `steps[${i}].kind must be one of 'agent', 'diff', or 'approval'.`,
            );
          }
          if (rec.approval_status !== undefined && !isApprovalStatus(rec.approval_status)) {
            return jsonErr(
              c,
              400,
              "INVALID_INPUT",
              `steps[${i}].approval_status must be one of 'approved', 'pending', or 'rejected'.`,
            );
          }
          if (rec.lease_paths !== undefined && !Array.isArray(rec.lease_paths)) {
            return jsonErr(c, 400, "INVALID_INPUT", `steps[${i}].lease_paths must be an array.`);
          }
          validated.push({
            event_id: typeof rec.event_id === "string" ? rec.event_id : undefined,
            kind: isStepKind(rec.kind) ? rec.kind : "agent",
            actor_name: typeof rec.actor_name === "string" ? rec.actor_name : undefined,
            actor_role: typeof rec.actor_role === "string" ? rec.actor_role : undefined,
            timestamp: typeof rec.timestamp === "string" ? rec.timestamp : undefined,
            summary: typeof rec.summary === "string" ? rec.summary : undefined,
            body: typeof rec.body === "string" ? rec.body : undefined,
            lease_paths: Array.isArray(rec.lease_paths)
              ? rec.lease_paths.filter((p): p is string => typeof p === "string")
              : undefined,
            diff: rec.diff,
            approval_status: isApprovalStatus(rec.approval_status)
              ? rec.approval_status
              : undefined,
          });
        }
        rawStepsInput = validated;
      }
    } else {
      rawStepsInput = await synthesizeReplayStepsFromRoomHistory(c.env.DB, auth.orgId, auth.roomId);
    }

    if (rawStepsInput.length === 0) {
      return jsonErr(
        c,
        400,
        "EMPTY_REPLAY_STEPS",
        "Cannot publish an empty replay: supply steps or record room activity/artifacts first.",
      );
    }

    let rubricThreshold = DEFAULT_RUBRIC_THRESHOLD;
    if (body.rubric_threshold !== undefined && body.rubric_threshold !== null) {
      if (
        typeof body.rubric_threshold !== "number" ||
        !Number.isInteger(body.rubric_threshold) ||
        body.rubric_threshold < 1 ||
        body.rubric_threshold > 100
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "rubric_threshold must be an integer between 1 and 100.",
        );
      }
      rubricThreshold = body.rubric_threshold;
    }

    const starterTasksRes = parseAndScrubStarterTasks(
      body.starter_tasks,
      cleanPackName,
      cleanTitle,
    );
    if (!starterTasksRes.ok) {
      return jsonErr(c, 400, "INVALID_INPUT", starterTasksRes.message);
    }

    const scrubbedSteps: PublicReplayStep[] = [];
    for (let i = 0; i < rawStepsInput.length; i += 1) {
      const scrubbed = await scrubPublicReplayStep(rawStepsInput[i]!, i + 1, nowIso);
      scrubbedSteps.push(scrubbed);
    }

    const merkleRootSha256 = await computePublicReplayMerkleRoot(scrubbedSteps);
    const forkConfig: ReplayForkConfig = {
      pack_id: cleanPackId,
      pack_name: cleanPackName,
      rubric_name: scrubPublicReplayText(`${cleanPackName} Release Gate`).slice(0, 120),
      rubric_threshold: rubricThreshold,
      starter_tasks: starterTasksRes.tasks,
    };

    const replayId = `rpl_${randomHex(16)}`;
    const stepsJson = JSON.stringify(scrubbedSteps);
    const forkConfigJson = JSON.stringify(forkConfig);

    let persistedSlug: string | null = null;
    const maxAttempts = explicitSlug ? 1 : 5;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const candidateSlug = explicitSlug ?? generateCandidateSlug(cleanTitle);
      if (candidateSlug === RESERVED_PREVIEW_SLUG || !SLUG_RE.test(candidateSlug)) {
        continue;
      }
      try {
        await c.env.DB.prepare(
          `INSERT INTO v9_public_room_replays (
             id, slug, org_id, room_id, title, subtitle, pack_id, pack_name,
             dlp_scrubbed, merkle_root_sha256, steps_json, fork_config_json,
             fork_count, status, expires_at, published_by, verified_at, created_at, revoked_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0, 'published', ?, ?, ?, ?, NULL)`,
        )
          .bind(
            replayId,
            candidateSlug,
            auth.orgId,
            auth.roomId,
            cleanTitle,
            cleanSubtitle,
            cleanPackId,
            cleanPackName,
            merkleRootSha256,
            stepsJson,
            forkConfigJson,
            expiresAt,
            auth.userId,
            nowIso,
            nowIso,
          )
          .run();
        persistedSlug = candidateSlug;
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("UNIQUE") || msg.includes("slug")) {
          if (explicitSlug) {
            return jsonErr(
              c,
              409,
              "SLUG_ALREADY_EXISTS",
              `Replay slug '${explicitSlug}' already exists.`,
            );
          }
          continue;
        }
        throw err;
      }
    }

    if (!persistedSlug) {
      return jsonErr(c, 409, "SLUG_ALREADY_EXISTS", "Unable to allocate a unique replay slug.");
    }

    await recordRoomActivity(c.env.DB, auth.actor, "v9.replay.publish", replayId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "data.export",
      action: "v9.public_replay.published",
      targetType: "v9_public_room_replay",
      targetId: replayId,
      metadata: {
        room_id: auth.roomId,
        slug: persistedSlug,
        pack_id: cleanPackId,
        step_count: scrubbedSteps.length,
        merkle_root_sha256: merkleRootSha256,
        expires_at: expiresAt,
      },
    });

    const createdRow: PublicRoomReplayRow = {
      id: replayId,
      slug: persistedSlug,
      org_id: auth.orgId,
      room_id: auth.roomId,
      title: cleanTitle,
      subtitle: cleanSubtitle,
      pack_id: cleanPackId,
      pack_name: cleanPackName,
      dlp_scrubbed: 1,
      merkle_root_sha256: merkleRootSha256,
      steps_json: stepsJson,
      fork_config_json: forkConfigJson,
      fork_count: 0,
      status: "published",
      expires_at: expiresAt,
      published_by: auth.userId,
      verified_at: nowIso,
      created_at: nowIso,
      revoked_at: null,
    };

    return c.json({ replay: serializeManagedReplay(createdRow) }, 201);
  });

  app.get("/orgs/:orgId/rooms/:roomId/replays", flag, async (c) => {
    applyNoStoreHeaders(c);
    const auth = await authorizeRoomReplayReader(c);
    if (!auth.ok) return auth.response;

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const rows = await readSession.db
      .prepare(
        `SELECT id, slug, org_id, room_id, title, subtitle, pack_id, pack_name,
                dlp_scrubbed, merkle_root_sha256, steps_json, fork_config_json,
                fork_count, status, expires_at, published_by, verified_at, created_at, revoked_at
         FROM v9_public_room_replays
         WHERE org_id = ? AND room_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 100`,
      )
      .bind(auth.orgId, auth.roomId)
      .all<PublicRoomReplayRow>();

    applyD1BookmarkHeader(c, readSession);
    return c.json({
      replays: (rows.results ?? []).map((row) => serializeManagedReplay(row)),
    });
  });

  app.delete("/orgs/:orgId/rooms/:roomId/replays/:replayId", flag, async (c) => {
    applyNoStoreHeaders(c);
    const auth = await authorizeHumanReplayManager(c);
    if (!auth.ok) return auth.response;

    const bodyRes = await readLimitedJsonObject(c, { allowEmpty: true });
    if (!bodyRes.ok) return bodyRes.response;

    const replayId = c.req.param("replayId");
    if (!REPLAY_ID_RE.test(replayId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Replay was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT id, slug, status, revoked_at
       FROM v9_public_room_replays
       WHERE org_id = ? AND room_id = ? AND id = ?
       LIMIT 1`,
    )
      .bind(auth.orgId, auth.roomId, replayId)
      .first<{
        id: string;
        slug: string;
        status: "published" | "revoked";
        revoked_at: string | null;
      }>();

    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Replay was not found.");
    }

    const nowIso = new Date().toISOString();
    const revokedAt = existing.revoked_at ?? nowIso;

    if (existing.status !== "revoked") {
      await c.env.DB.prepare(
        `UPDATE v9_public_room_replays
         SET status = 'revoked', revoked_at = ?
         WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(revokedAt, auth.orgId, auth.roomId, replayId)
        .run();

      await recordRoomActivity(c.env.DB, auth.actor, "v9.replay.revoke", replayId);
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: auth.orgId,
        actorType: "human",
        actorId: auth.userId,
        category: "data.export",
        action: "v9.public_replay.revoked",
        targetType: "v9_public_room_replay",
        targetId: replayId,
        metadata: {
          room_id: auth.roomId,
          slug: existing.slug,
          revoked_at: revokedAt,
        },
      });
    }

    return c.json({
      ok: true,
      id: replayId,
      status: "revoked",
    });
  });

  app.get("/v1/public/replays/:slug", flag, async (c) => {
    applyNoStoreHeaders(c);

    const ipHash = await sha256Hex(extractClientIp(c));
    if (await bumped(c.env.DB, `pub_replay:${ipHash}`, PUBLIC_REPLAY_RATE_LIMIT_PER_MIN, 1)) {
      return jsonErr(c, 429, "RATE_LIMITED", "Too many public replay requests.");
    }

    const slug = c.req.param("slug");
    if (!SLUG_RE.test(slug)) {
      return jsonErr(c, 404, "NOT_FOUND", "Public replay was not found.");
    }

    const row = await c.env.DB.prepare(
      `SELECT p.id, p.slug, p.org_id, p.room_id, p.title, p.subtitle,
              p.pack_id, p.pack_name, p.dlp_scrubbed, p.merkle_root_sha256,
              p.steps_json, p.fork_config_json, p.fork_count, p.status,
              p.expires_at, p.published_by, p.verified_at, p.created_at, p.revoked_at
       FROM v9_public_room_replays p
       JOIN organizations o ON o.id = p.org_id AND o.status = 'active'
       JOIN rooms r ON r.org_id = p.org_id AND r.id = p.room_id AND r.status = 'active'
       WHERE p.slug = ? AND p.status = 'published'
       LIMIT 1`,
    )
      .bind(slug)
      .first<PublicRoomReplayRow>();

    if (!row || row.dlp_scrubbed !== 1) {
      return jsonErr(c, 404, "NOT_FOUND", "Public replay was not found.");
    }

    const [sourceCtrl, sourceAbuseLocked] = await Promise.all([
      controls(c.env.DB, row.org_id, c.env),
      isOrgAbuseLocked(c.env.DB, row.org_id),
    ]);
    if (sourceCtrl.locked || sourceAbuseLocked) {
      return jsonErr(c, 404, "NOT_FOUND", "Public replay was not found.");
    }

    if (row.expires_at !== null) {
      const expiresMs = Date.parse(row.expires_at);
      if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
        return jsonErr(c, 404, "NOT_FOUND", "Public replay was not found.");
      }
    }

    const steps = parseStoredSteps(row.steps_json);

    return c.json({
      replay: {
        slug: row.slug,
        title: row.title,
        subtitle: row.subtitle,
        pack_id: row.pack_id,
        pack_name: row.pack_name,
        dlp_scrubbed: true,
        merkle_root_sha256: row.merkle_root_sha256,
        verified_at: row.verified_at,
        fork_count: row.fork_count,
        steps,
      },
    });
  });

  app.post("/orgs/:orgId/replays/:slug/fork", flag, async (c) => {
    applyNoStoreHeaders(c);
    const caller = await authorizeHumanOrgForkCaller(c);
    if (!caller.ok) return caller.response;

    if (await bumped(c.env.DB, `replay_fork:${caller.orgId}`, REPLAY_FORK_RATE_LIMIT_PER_MIN, 1)) {
      return jsonErr(
        c,
        429,
        "RATE_LIMITED",
        "Too many replay fork requests for this organization.",
      );
    }

    const bodyRes = await readLimitedJsonObject(c, { allowEmpty: true });
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.value;

    if (
      body.room_name !== undefined &&
      body.room_name !== null &&
      (typeof body.room_name !== "string" ||
        body.room_name.trim().length === 0 ||
        body.room_name.length > 120)
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "room_name must be a non-empty string up to 120 chars.",
      );
    }

    const slug = c.req.param("slug");
    if (!SLUG_RE.test(slug)) {
      return jsonErr(c, 404, "NOT_FOUND", "Public replay was not found.");
    }

    let sourceReplayId: string | null = null;
    let resolvedForkConfig: ReplayForkConfig;
    let defaultRoomName: string;

    if (slug === RESERVED_PREVIEW_SLUG) {
      resolvedForkConfig = ARCHITECTURE_PREVIEW_FORK_CONFIG;
      defaultRoomName = "Forked: Software Release Control Pack";
    } else {
      const sourceRow = await c.env.DB.prepare(
        `SELECT p.id, p.slug, p.org_id, p.room_id, p.title, p.subtitle,
                p.pack_id, p.pack_name, p.dlp_scrubbed, p.merkle_root_sha256,
                p.steps_json, p.fork_config_json, p.fork_count, p.status,
                p.expires_at, p.published_by, p.verified_at, p.created_at, p.revoked_at
         FROM v9_public_room_replays p
         JOIN organizations o ON o.id = p.org_id AND o.status = 'active'
         JOIN rooms r ON r.org_id = p.org_id AND r.id = p.room_id AND r.status = 'active'
         WHERE p.slug = ? AND p.status = 'published'
         LIMIT 1`,
      )
        .bind(slug)
        .first<PublicRoomReplayRow>();

      if (!sourceRow || sourceRow.dlp_scrubbed !== 1) {
        return jsonErr(c, 404, "NOT_FOUND", "Public replay was not found.");
      }

      const [sourceCtrl, sourceAbuseLocked] = await Promise.all([
        controls(c.env.DB, sourceRow.org_id, c.env),
        isOrgAbuseLocked(c.env.DB, sourceRow.org_id),
      ]);
      if (sourceCtrl.locked || sourceAbuseLocked) {
        return jsonErr(c, 404, "NOT_FOUND", "Public replay was not found.");
      }

      if (sourceRow.expires_at !== null) {
        const expiresMs = Date.parse(sourceRow.expires_at);
        if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
          return jsonErr(c, 404, "NOT_FOUND", "Public replay was not found.");
        }
      }

      sourceReplayId = sourceRow.id;
      resolvedForkConfig = parseStoredForkConfig(
        sourceRow.fork_config_json,
        sourceRow.pack_id,
        sourceRow.pack_name,
        sourceRow.title,
      );
      defaultRoomName = `Forked: ${sourceRow.title}`.slice(0, 120);
    }

    const useW7Entitlements = isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED");
    let roomLimit: number | null;
    if (useW7Entitlements) {
      const w7RoomsEval = await evaluateW7ResourceCreation(c.env, caller.orgId, "rooms");
      if (!w7RoomsEval.allow) {
        const status = w7RoomsEval.code === "ORG_ABUSE_LOCKED" ? 403 : 402;
        return c.json(
          {
            ...w7RoomsEval,
            error: {
              code: w7RoomsEval.code,
              message:
                w7RoomsEval.code === "ORG_ABUSE_LOCKED"
                  ? "Organization billing is locked for abuse."
                  : "Plan limit reached for rooms. Upgrade required.",
              request_id: c.get("requestId"),
            },
          },
          status,
        );
      }
      roomLimit = w7RoomsEval.limit;
    } else {
      const roomQuota = await checkResourceLimit(c.env, caller.orgId, "rooms");
      if (roomQuota) {
        return c.json(denialBody(c.get("requestId"), roomQuota), 402);
      }
      const plan = enforcementEnabled(c.env) ? await resolveEntitlement(c.env, caller.orgId) : null;
      roomLimit = plan ? effectiveLimit(plan, "rooms") : null;
    }

    const nowIso = new Date().toISOString();
    const newRoomId = createId("room");
    const newRoomName =
      typeof body.room_name === "string" ? body.room_name.trim().slice(0, 120) : defaultRoomName;

    const roomInsert = await c.env.DB.prepare(
      `INSERT INTO rooms (id, org_id, name, department_id, status, created_at)
       SELECT ?, id, ?, NULL, 'active', ?
       FROM organizations
       WHERE id = ? AND status = 'active'
         AND (? IS NULL OR (SELECT COUNT(*) FROM rooms WHERE org_id = ? AND status = 'active') < ?)`,
    )
      .bind(newRoomId, newRoomName, nowIso, caller.orgId, roomLimit, caller.orgId, roomLimit)
      .run();

    if ((roomInsert.meta?.changes ?? 0) === 0) {
      if (useW7Entitlements) {
        const reEval = await evaluateW7ResourceCreation(c.env, caller.orgId, "rooms");
        if (!reEval.allow) {
          return c.json(
            {
              ...reEval,
              error: {
                code: reEval.code,
                message:
                  reEval.code === "ORG_ABUSE_LOCKED"
                    ? "Organization billing is locked for abuse."
                    : "Plan limit reached for rooms. Upgrade required.",
                request_id: c.get("requestId"),
              },
            },
            reEval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
          );
        }
      } else if (enforcementEnabled(c.env)) {
        const quota = await checkResourceLimit(c.env, caller.orgId, "rooms");
        if (quota) {
          return c.json(denialBody(c.get("requestId"), quota), 402);
        }
      }
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    if (sourceReplayId !== null) {
      const incremented = await c.env.DB.prepare(
        `UPDATE v9_public_room_replays
         SET fork_count = fork_count + 1
         WHERE id = ?
           AND status = 'published'
           AND (expires_at IS NULL OR expires_at > ?)
         RETURNING fork_count`,
      )
        .bind(sourceReplayId, nowIso)
        .first<{ fork_count: number }>();

      if (!incremented) {
        await c.env.DB.prepare(`DELETE FROM rooms WHERE org_id = ? AND id = ?`)
          .bind(caller.orgId, newRoomId)
          .run()
          .catch(() => undefined);
        return jsonErr(c, 404, "NOT_FOUND", "Public replay was not found.");
      }
    }

    const statements: D1PreparedStatement[] = [
      // Assign caller explicit room manager ('approver') role in room_roles; org owners also
      // resolve as room 'owner' across w2RoomAccess / roomAccess.
      c.env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'human', ?, 'approver')
         ON CONFLICT(org_id, room_id, actor_type, actor_id) DO UPDATE SET role = 'approver'`,
      ).bind(caller.orgId, newRoomId, caller.userId),
    ];

    const keyToTaskId = new Map<string, string>();
    const pendingDeps: Array<{ taskId: string; depKey: string }> = [];

    for (let idx = 0; idx < resolvedForkConfig.starter_tasks.length; idx += 1) {
      const spec = resolvedForkConfig.starter_tasks[idx]!;
      const taskId = createId("task");
      const corrId = createId("corr");
      keyToTaskId.set(spec.key, taskId);

      for (const depKey of spec.depends_on) {
        pendingDeps.push({ taskId, depKey });
      }

      statements.push(
        c.env.DB.prepare(
          `INSERT INTO tasks (
             id, org_id, title, objective, state, creator_type, creator_id, assignee_id,
             room_id, handoff_count, human_review_required, pause_reason, version,
             created_at, updated_at, completion_policy, correlation_id
           ) VALUES (?, ?, ?, ?, 'CREATED', 'human', ?, NULL, ?, 0, ?, NULL, 1, ?, ?, 'NONE', ?)`,
        ).bind(
          taskId,
          caller.orgId,
          spec.title,
          spec.objective,
          caller.userId,
          newRoomId,
          spec.human_review_required ? 1 : 0,
          nowIso,
          nowIso,
          corrId,
        ),
        c.env.DB.prepare(
          `INSERT INTO room_board (org_id, room_id, task_id, rank, due_at, human_id)
           VALUES (?, ?, ?, ?, NULL, ?)`,
        ).bind(caller.orgId, newRoomId, taskId, idx, caller.userId),
      );
    }

    for (const dep of pendingDeps) {
      const dependsOnTaskId = keyToTaskId.get(dep.depKey);
      if (dependsOnTaskId && dependsOnTaskId !== dep.taskId) {
        statements.push(
          c.env.DB.prepare(
            `INSERT INTO task_dependencies (org_id, task_id, depends_on)
             VALUES (?, ?, ?)`,
          ).bind(caller.orgId, dep.taskId, dependsOnTaskId),
        );
      }
    }

    const suiteId = `rbs_${randomHex(16)}`;
    const defaultCriteriaJson = JSON.stringify([
      { id: "correctness", label: "Functional & test correctness", weight: 45 },
      { id: "security_dlp", label: "Zero secret or tenant boundary leaks", weight: 35 },
      { id: "rollback_readiness", label: "Rollback & release safety notes", weight: 20 },
    ]);
    const enforceEvalGate = isUltraFlagEnabled(c.env, "V9_OTEL_EVAL_GATE_ENABLED") ? 1 : 0;
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO v9_rubric_eval_suites (
           id, org_id, room_id, rubric_name, threshold, judge_model,
           criteria_json, enforce_gate, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'rubric-judge-v2', ?, ?, ?, ?, ?)`,
      ).bind(
        suiteId,
        caller.orgId,
        newRoomId,
        resolvedForkConfig.rubric_name,
        resolvedForkConfig.rubric_threshold,
        defaultCriteriaJson,
        enforceEvalGate,
        caller.userId,
        nowIso,
        nowIso,
      ),
      c.env.DB.prepare(
        `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject, created_at)
         VALUES (?, ?, ?, 'v9.replay.fork', ?, ?)`,
      ).bind(caller.orgId, newRoomId, caller.userId, slug, nowIso),
    );

    await c.env.DB.batch(statements);

    // Warm RoomDO state for the newly forked room without failing if DO warmup is unavailable.
    await c.env.ROOM.getByName(`room:${caller.orgId}:${newRoomId}`)
      .snapshot({
        orgId: caller.orgId,
        roomId: newRoomId,
        actorType: "human",
        actorId: caller.userId,
      })
      .catch(() => null);

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: caller.orgId,
      actorType: "human",
      actorId: caller.userId,
      category: "data.export",
      action: "v9.public_replay.forked",
      targetType: "room",
      targetId: newRoomId,
      metadata: {
        forked_from_slug: slug,
        source_replay_id: sourceReplayId,
        pack_id: resolvedForkConfig.pack_id,
        starter_tasks_created: resolvedForkConfig.starter_tasks.length,
        rubric_suite_id: suiteId,
        caller_is_org_owner: caller.isOrgOwner,
      },
    });

    return c.json(
      {
        ok: true,
        room_id: newRoomId,
        room_name: newRoomName,
        pack_id: resolvedForkConfig.pack_id,
        forked_from_slug: slug,
        starter_tasks_created: resolvedForkConfig.starter_tasks.length,
      },
      201,
    );
  });
}
