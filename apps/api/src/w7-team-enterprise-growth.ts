import { createId, isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { verifyPlatformAdmin } from "./platform-admin";
import { readJsonObj } from "./push-queue";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { escapeCsvCell, recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { consumeRateLimit } from "./w1-rate-limit";
import { assertSafeWebhookUrl } from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
export type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export const W7_HUMAN_ROLES = ["owner", "admin", "member", "guest", "billing"] as const;
export type W7HumanRole = (typeof W7_HUMAN_ROLES)[number];

export const W7_RESIDENCY_REGIONS = ["auto", "apac", "eu", "us_east", "us_west"] as const;
export type W7ResidencyRegion = (typeof W7_RESIDENCY_REGIONS)[number];

export const W7_FUNNEL_STAGES = [
  "signup",
  "activated",
  "room_created",
  "agent_connected",
  "trial_started",
  "paid_converted",
] as const;
export type W7FunnelStage = (typeof W7_FUNNEL_STAGES)[number];

const W7_FUNNEL_LOCALES = new Set(["en", "vi", "ja"]);
const W7_ROLE_SET = new Set<string>(W7_HUMAN_ROLES);
const W7_REGION_SET = new Set<string>(W7_RESIDENCY_REGIONS);
const W7_FUNNEL_STAGE_SET = new Set<string>(W7_FUNNEL_STAGES);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
const REFERRAL_CODE_RE = /^[A-Z0-9_-]{4,32}$/;
const DAY_BUCKET_RE = /^\d{4}-\d{2}-\d{2}$/;
const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCIM_LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
const SCIM_PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const TRANSFER_TTL_MS = 24 * 3600_000;

const PII_FORBIDDEN_KEYS = new Set([
  "ip",
  "ip_address",
  "ipaddress",
  "client_ip",
  "email",
  "user_email",
  "phone",
  "phone_number",
  "user_agent",
  "cookie",
  "cookies",
  "raw_user_id",
]);

const RESIDENCY_DO_HINT: Record<W7ResidencyRegion, string> = {
  auto: "auto",
  apac: "apac",
  eu: "weur",
  us_east: "enam",
  us_west: "wnam",
};

const BILLING_ACTIONS = new Set(["billing.read", "billing.invoices.read", "billing.manage"]);

const MEMBER_ACTIONS = new Set([
  "room.read",
  "room.message.send",
  "task.read",
  "task.create",
  "task.assign",
  "task.cancel",
  "artifact.read",
  "artifact.create",
  "artifact.modify",
  "artifact.review",
  "artifact.approve",
  "workflow.approve",
]);

const GUEST_ROOM_SCOPED_ACTIONS = new Set([
  "room.read",
  "room.message.send",
  "task.read",
  "artifact.read",
]);

const ADMIN_ALLOWED_ACTIONS = new Set([
  ...MEMBER_ACTIONS,
  "billing.read",
  "billing.invoices.read",
  "team.manage",
  "room.admin",
  "agent.invite",
  "agent.remove",
  "agent.role.assign",
  "security.audit",
  "sso.manage",
  "scim.manage",
  "audit_export.manage",
  "residency.manage",
  "referral.manage",
]);

export interface ResolvedW7HumanRole {
  active: boolean;
  role: W7HumanRole | null;
  roomScope: string[];
  isPrimaryOwner: boolean;
  source: "primary_owner" | "w7_binding" | "membership" | null;
}

export interface W7ActionDecision {
  allowed: boolean;
  decision: "ALLOW" | "DENY";
  reason: string;
  role: W7HumanRole | null;
  roomScope: string[];
}

function makeId(prefix: string): string {
  return `${prefix}_${randomHex(16)}`;
}

function w7Err(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 429 | 500 | 502 | 503,
  code: string,
  message: string,
): Response {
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

function adminDenied(): Response {
  return Response.json(
    { error: "Access denied" },
    {
      status: 403,
      headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
    },
  );
}

function scimError(c: Ctx, status: 400 | 401 | 403 | 404 | 409, detail: string): Response {
  return c.json(
    {
      schemas: [SCIM_ERROR_SCHEMA],
      status: String(status),
      detail,
    },
    status,
  );
}

function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function safeParseObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback for malformed stored JSON.
  }
  return {};
}

function normalizeIssuer(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function mapMembershipRoleFromW7(role: W7HumanRole): "owner" | "admin" | "member" | "viewer" {
  switch (role) {
    case "owner":
      return "owner";
    case "admin":
      return "admin";
    case "member":
      return "member";
    case "guest":
    case "billing":
      return "viewer";
  }
}

function mapW7RoleFromMembership(role: string): W7HumanRole {
  switch (role) {
    case "owner":
      return "owner";
    case "admin":
      return "admin";
    case "member":
      return "member";
    default:
      return "guest";
  }
}

export function mapResidencyToCloudflare(
  orgId: string,
  region: W7ResidencyRegion,
): { region: W7ResidencyRegion; do_location_hint: string; r2_prefix: string } {
  return {
    region,
    do_location_hint: RESIDENCY_DO_HINT[region],
    r2_prefix: `org-${orgId}/${region}/`,
  };
}

/** Resolves a human user's effective W7 RBAC role and optional guest room scope within an active organization. */
export async function resolveW7HumanRole(
  env: Env,
  orgId: string,
  userId: string,
): Promise<ResolvedW7HumanRole> {
  if (!isId(orgId, "org") || !isId(userId, "usr")) {
    return { active: false, role: null, roomScope: [], isPrimaryOwner: false, source: null };
  }
  const [orgRow, bindingRow, memberRow] = await Promise.all([
    env.DB.prepare(`SELECT created_by_user_id, status FROM organizations WHERE id = ? LIMIT 1`)
      .bind(orgId)
      .first<{ created_by_user_id: string; status: string }>(),
    env.DB.prepare(
      `SELECT role, room_scope_json, status FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(orgId, userId)
      .first<{ role: string; room_scope_json: string; status: string }>(),
    env.DB.prepare(
      `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(orgId, userId)
      .first<{ role: string; status: string }>(),
  ]);

  if (!orgRow || orgRow.status !== "active") {
    return { active: false, role: null, roomScope: [], isPrimaryOwner: false, source: null };
  }

  const isPrimaryOwner = orgRow.created_by_user_id === userId;
  if (isPrimaryOwner) {
    if (memberRow && memberRow.status !== "active") {
      return { active: false, role: null, roomScope: [], isPrimaryOwner: true, source: null };
    }
    return {
      active: true,
      role: "owner",
      roomScope: [],
      isPrimaryOwner: true,
      source: "primary_owner",
    };
  }

  if (memberRow && memberRow.status !== "active") {
    return { active: false, role: null, roomScope: [], isPrimaryOwner: false, source: null };
  }

  if (bindingRow && bindingRow.status === "active" && W7_ROLE_SET.has(bindingRow.role)) {
    const role = bindingRow.role as W7HumanRole;
    const roomScope = role === "guest" ? safeParseStringArray(bindingRow.room_scope_json) : [];
    return {
      active: true,
      role,
      roomScope,
      isPrimaryOwner: false,
      source: "w7_binding",
    };
  }

  if (memberRow && memberRow.status === "active") {
    return {
      active: true,
      role: mapW7RoleFromMembership(memberRow.role),
      roomScope: [],
      isPrimaryOwner: false,
      source: "membership",
    };
  }

  return { active: false, role: null, roomScope: [], isPrimaryOwner: false, source: null };
}

/** Evaluates W7-4 5-role permissions including billing-only access and guest room_scope isolation. */
export async function authorizeW7Action(
  env: Env,
  orgId: string,
  userId: string,
  action: string,
  resource?: { roomId?: string | null },
): Promise<W7ActionDecision> {
  const resolved = await resolveW7HumanRole(env, orgId, userId);
  if (!resolved.active || !resolved.role) {
    return {
      allowed: false,
      decision: "DENY",
      reason: "NOT_ORG_MEMBER",
      role: null,
      roomScope: [],
    };
  }

  const role = resolved.role;
  const roomScope = resolved.roomScope;
  const roomId = resource?.roomId?.trim() || undefined;

  if (role === "owner") {
    return { allowed: true, decision: "ALLOW", reason: "ALLOWED", role, roomScope };
  }

  if (role === "admin") {
    if (action === "ownership.transfer" || action === "organization.policy.manage") {
      return { allowed: false, decision: "DENY", reason: "NO_PERMISSION", role, roomScope };
    }
    if (ADMIN_ALLOWED_ACTIONS.has(action)) {
      return { allowed: true, decision: "ALLOW", reason: "ALLOWED", role, roomScope };
    }
    return { allowed: false, decision: "DENY", reason: "NO_PERMISSION", role, roomScope };
  }

  if (role === "billing") {
    if (BILLING_ACTIONS.has(action)) {
      return { allowed: true, decision: "ALLOW", reason: "ALLOWED", role, roomScope };
    }
    return { allowed: false, decision: "DENY", reason: "BILLING_ROLE_RESTRICTED", role, roomScope };
  }

  if (role === "member") {
    if (MEMBER_ACTIONS.has(action) || action === "referral.manage") {
      return { allowed: true, decision: "ALLOW", reason: "ALLOWED", role, roomScope };
    }
    return { allowed: false, decision: "DENY", reason: "NO_PERMISSION", role, roomScope };
  }

  // guest: strictly limited to read/basic room actions within explicit room_scope
  if (GUEST_ROOM_SCOPED_ACTIONS.has(action)) {
    if (!roomId || !roomScope.includes(roomId)) {
      return { allowed: false, decision: "DENY", reason: "ROOM_SCOPE_DENIED", role, roomScope };
    }
    return { allowed: true, decision: "ALLOW", reason: "ALLOWED", role, roomScope };
  }
  return { allowed: false, decision: "DENY", reason: "NO_PERMISSION", role, roomScope };
}

const GUEST_ROOM_SCOPED_SCOPES = new Set([
  "room.read",
  "task.read",
  "artifact.read",
  "room.message.send",
  "task.create",
  "artifact.comment",
]);

/** Enforces W7 billing isolation and guest room_scope isolation on existing room routes when W7_TEAM_RBAC_V2_ENABLED="1". */
export async function enforceW7RoomRbacIfEnabled(
  env: Env,
  orgId: string,
  userId: string,
  roomId?: string | null,
  scope?: string,
): Promise<{ allow: true } | { allow: false; reason: string }> {
  if (!isUltraFlagEnabled(env, "W7_TEAM_RBAC_V2_ENABLED")) {
    return { allow: true };
  }
  const resolved = await resolveW7HumanRole(env, orgId, userId);
  if (!resolved.active || !resolved.role) {
    return { allow: false, reason: "NOT_ORG_MEMBER" };
  }
  if (resolved.role === "billing") {
    return { allow: false, reason: "BILLING_ROLE_RESTRICTED" };
  }
  if (resolved.role === "guest") {
    if (!roomId || !resolved.roomScope.includes(roomId)) {
      return { allow: false, reason: "ROOM_SCOPE_DENIED" };
    }
    if (scope && !GUEST_ROOM_SCOPED_SCOPES.has(scope)) {
      return { allow: false, reason: "NO_PERMISSION" };
    }
  }
  return { allow: true };
}

interface HumanOrgContext {
  orgId: string;
  userId: string;
  role: W7HumanRole;
  roomScope: string[];
  isPrimaryOwner: boolean;
  orgOwnerId: string;
}

async function requireHumanOrgMember(
  c: Ctx,
  options: { allowedRoles?: readonly W7HumanRole[]; requirePrimaryOwner?: boolean } = {},
): Promise<{ ok: true; actor: HumanOrgContext } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: w7Err(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "room.read",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
    },
  );
  if (principal.decision !== "ALLOW" || !principal.actorId || !principal.actorType) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return { ok: false, response: w7Err(c, 404, "NOT_FOUND", "Organization was not found.") };
    }
    if (principal.reason === "CSRF_INVALID" || principal.reason === "NO_SCOPE") {
      return { ok: false, response: w7Err(c, 403, principal.reason, "Forbidden.") };
    }
    return {
      ok: false,
      response: w7Err(c, 401, "SESSION_INVALID", "Valid human session is required."),
    };
  }
  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: w7Err(c, 403, "NO_PERMISSION", "Endpoint requires a human session."),
    };
  }

  const orgRow = await c.env.DB.prepare(
    `SELECT created_by_user_id, status FROM organizations WHERE id = ? LIMIT 1`,
  )
    .bind(orgId)
    .first<{ created_by_user_id: string; status: string }>();
  if (!orgRow || orgRow.status !== "active") {
    return { ok: false, response: w7Err(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const resolved = await resolveW7HumanRole(c.env, orgId, principal.actorId);
  if (!resolved.active || !resolved.role) {
    return {
      ok: false,
      response: w7Err(c, 403, "NO_PERMISSION", "Active organization membership is required."),
    };
  }

  if (options.requirePrimaryOwner && !resolved.isPrimaryOwner) {
    return {
      ok: false,
      response: w7Err(
        c,
        403,
        "NO_PERMISSION",
        "Only the primary organization owner can perform this action.",
      ),
    };
  }

  if (options.allowedRoles && !options.allowedRoles.includes(resolved.role)) {
    return {
      ok: false,
      response: w7Err(
        c,
        403,
        "NO_PERMISSION",
        "Your role is not permitted to perform this action.",
      ),
    };
  }

  return {
    ok: true,
    actor: {
      orgId,
      userId: principal.actorId,
      role: resolved.role,
      roomScope: resolved.roomScope,
      isPrimaryOwner: resolved.isPrimaryOwner,
      orgOwnerId: orgRow.created_by_user_id,
    },
  };
}

function formatScimUser(row: {
  user_id: string;
  display_name: string;
  status: string;
  created_at: string;
  updated_at: string;
  user_name?: string;
  external_id?: string;
}): Record<string, unknown> {
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: row.user_id,
    externalId: row.external_id ?? row.user_id,
    userName: row.user_name ?? row.display_name,
    displayName: row.display_name,
    active: row.status === "active",
    meta: {
      resourceType: "User",
      created: row.created_at,
      lastModified: row.updated_at,
    },
  };
}

async function authenticateScimBearer(
  c: Ctx,
): Promise<{ ok: true; orgId: string; tokenId: string } | { ok: false; response: Response }> {
  const authHeader = c.req.header("authorization") ?? "";
  const rawToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!/^kmr_scim_[0-9a-f]{48}$/.test(rawToken)) {
    return {
      ok: false,
      response: scimError(c, 401, "Valid SCIM bearer token is required."),
    };
  }
  const tokenHash = await sha256Hex(rawToken);
  const row = await c.env.DB.prepare(
    `SELECT t.id, t.org_id
     FROM w7_scim_tokens t
     JOIN organizations o ON o.id = t.org_id AND o.status = 'active'
     WHERE t.token_hash = ? AND t.status = 'active'
     LIMIT 1`,
  )
    .bind(tokenHash)
    .first<{ id: string; org_id: string }>();
  if (!row) {
    return {
      ok: false,
      response: scimError(c, 401, "SCIM bearer token is invalid or revoked."),
    };
  }
  await c.env.DB.prepare(`UPDATE w7_scim_tokens SET last_used_at = ? WHERE id = ?`)
    .bind(new Date().toISOString(), row.id)
    .run();
  return { ok: true, orgId: row.org_id, tokenId: row.id };
}

function deriveSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

async function safePlatformAudit(
  db: D1Database,
  orgId: string | null,
  actorEmail: string,
  action: string,
  target: string,
  reason: string,
  payload: unknown,
): Promise<void> {
  try {
    const id = crypto.randomUUID();
    const payloadHash = await sha256Hex(JSON.stringify(payload));
    await db
      .prepare(
        `INSERT INTO platform_audit (id, org_id, actor, action, target, reason, created_at, idem, payload_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        orgId,
        actorEmail,
        action,
        target,
        reason,
        new Date().toISOString(),
        `w7:${id}`,
        payloadHash,
      )
      .run();
  } catch {
    // Keep admin ops resilient if platform_audit isn't targeted in a minimal unit fixture.
  }
}

/** Registers W7-4 (Team RBAC V2 & Groups), W7-5 (Enterprise SSO/SCIM/Audit/Residency/Sales), W7-6 (Admin Ops), W7-7 (Privacy Funnel Analytics), and W7-8 (Referrals). */
export function registerW7TeamEnterpriseGrowthRoutes(app: ApiApp): void {
  // Feature flag gates
  app.use("/orgs/:orgId/team/v2", requireUltraFlag("W7_TEAM_RBAC_V2_ENABLED"));
  app.use("/orgs/:orgId/team/v2/*", requireUltraFlag("W7_TEAM_RBAC_V2_ENABLED"));

  app.use("/orgs/:orgId/enterprise/residency", requireUltraFlag("DATA_RESIDENCY_ENABLED"));
  app.use("/orgs/:orgId/enterprise/residency/*", requireUltraFlag("DATA_RESIDENCY_ENABLED"));

  app.use("/orgs/:orgId/enterprise/sso", requireUltraFlag("W7_ENTERPRISE_ENABLED"));
  app.use("/orgs/:orgId/enterprise/sso/*", requireUltraFlag("W7_ENTERPRISE_ENABLED"));
  app.use("/orgs/:orgId/enterprise/scim/*", requireUltraFlag("W7_ENTERPRISE_ENABLED"));
  app.use("/orgs/:orgId/enterprise/audit-exports", requireUltraFlag("W7_ENTERPRISE_ENABLED"));
  app.use("/orgs/:orgId/enterprise/audit-exports/*", requireUltraFlag("W7_ENTERPRISE_ENABLED"));
  app.use("/v1/scim/*", requireUltraFlag("W7_ENTERPRISE_ENABLED"));
  app.use("/v1/enterprise/contact-sales", requireUltraFlag("W7_ENTERPRISE_ENABLED"));

  app.use("/admin/w7/orgs/*", requireUltraFlag("W7_ADMIN_OPS_ENABLED"));
  app.use("/v1/analytics/funnel", requireUltraFlag("W7_PRIVACY_ANALYTICS_ENABLED"));
  app.use("/admin/w7/analytics/*", requireUltraFlag("W7_PRIVACY_ANALYTICS_ENABLED"));

  app.use("/orgs/:orgId/referrals", requireUltraFlag("W7_REFERRALS_ENABLED"));
  app.use("/orgs/:orgId/referrals/*", requireUltraFlag("W7_REFERRALS_ENABLED"));

  // =========================================================================
  // W7-4: Team RBAC V2, Groups, and 2-Step Atomic Ownership Transfer
  // =========================================================================

  app.get("/orgs/:orgId/team/v2", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin", "member"] });
    if (!auth.ok) return auth.response;
    const { orgId, orgOwnerId } = auth.actor;
    const nowIso = new Date().toISOString();

    const [ownerUser, membershipRows, bindingRows, groupRows, groupMemberRows, transferRows] =
      await Promise.all([
        c.env.DB.prepare(
          `SELECT id, display_name, created_at FROM human_users WHERE id = ? LIMIT 1`,
        )
          .bind(orgOwnerId)
          .first<{ id: string; display_name: string; created_at: string }>(),
        c.env.DB.prepare(
          `SELECT m.user_id, u.display_name, m.role, m.status, m.created_at, m.updated_at
           FROM organization_human_memberships m
           JOIN human_users u ON u.id = m.user_id
           WHERE m.org_id = ?
           ORDER BY m.created_at ASC, m.user_id ASC`,
        )
          .bind(orgId)
          .all<{
            user_id: string;
            display_name: string;
            role: string;
            status: string;
            created_at: string;
            updated_at: string;
          }>(),
        c.env.DB.prepare(
          `SELECT b.user_id, u.display_name, b.role, b.room_scope_json, b.granted_by, b.status, b.created_at, b.updated_at
           FROM w7_org_role_bindings b
           JOIN human_users u ON u.id = b.user_id
           WHERE b.org_id = ?
           ORDER BY b.created_at ASC, b.user_id ASC`,
        )
          .bind(orgId)
          .all<{
            user_id: string;
            display_name: string;
            role: string;
            room_scope_json: string;
            granted_by: string;
            status: string;
            created_at: string;
            updated_at: string;
          }>(),
        c.env.DB.prepare(
          `SELECT id, org_id, name, slug, description, created_by, created_at, updated_at
           FROM w7_org_groups
           WHERE org_id = ?
           ORDER BY created_at ASC, id ASC`,
        )
          .bind(orgId)
          .all<{
            id: string;
            org_id: string;
            name: string;
            slug: string;
            description: string;
            created_by: string;
            created_at: string;
            updated_at: string;
          }>(),
        c.env.DB.prepare(
          `SELECT gm.group_id, gm.user_id, u.display_name, gm.added_by, gm.added_at
           FROM w7_org_group_members gm
           JOIN human_users u ON u.id = gm.user_id
           WHERE gm.org_id = ?
           ORDER BY gm.added_at ASC, gm.user_id ASC`,
        )
          .bind(orgId)
          .all<{
            group_id: string;
            user_id: string;
            display_name: string;
            added_by: string;
            added_at: string;
          }>(),
        c.env.DB.prepare(
          `SELECT id, org_id, from_user_id, to_user_id, status, expires_at, created_at, completed_at
           FROM w7_ownership_transfers
           WHERE org_id = ? AND status = 'pending' AND expires_at > ?
           ORDER BY created_at DESC`,
        )
          .bind(orgId, nowIso)
          .all<{
            id: string;
            org_id: string;
            from_user_id: string;
            to_user_id: string;
            status: string;
            expires_at: string;
            created_at: string;
            completed_at: string | null;
          }>(),
      ]);

    const memberMap = new Map<
      string,
      {
        user_id: string;
        display_name: string;
        role: W7HumanRole;
        room_scope: string[];
        status: string;
        is_primary_owner: boolean;
        created_at: string;
        updated_at: string;
      }
    >();

    if (ownerUser) {
      memberMap.set(ownerUser.id, {
        user_id: ownerUser.id,
        display_name: ownerUser.display_name,
        role: "owner",
        room_scope: [],
        status: "active",
        is_primary_owner: true,
        created_at: ownerUser.created_at,
        updated_at: ownerUser.created_at,
      });
    }

    for (const m of membershipRows.results ?? []) {
      const isPrimary = m.user_id === orgOwnerId;
      memberMap.set(m.user_id, {
        user_id: m.user_id,
        display_name: m.display_name,
        role: isPrimary ? "owner" : mapW7RoleFromMembership(m.role),
        room_scope: [],
        status: m.status,
        is_primary_owner: isPrimary,
        created_at: m.created_at,
        updated_at: m.updated_at,
      });
    }

    for (const b of bindingRows.results ?? []) {
      const existing = memberMap.get(b.user_id);
      const isPrimary = b.user_id === orgOwnerId;
      if (existing && existing.status !== "active") continue;
      if (b.status !== "active" && !isPrimary) continue;
      const effectiveRole: W7HumanRole = isPrimary
        ? "owner"
        : W7_ROLE_SET.has(b.role)
          ? (b.role as W7HumanRole)
          : "member";
      memberMap.set(b.user_id, {
        user_id: b.user_id,
        display_name: b.display_name,
        role: effectiveRole,
        room_scope: effectiveRole === "guest" ? safeParseStringArray(b.room_scope_json) : [],
        status: existing?.status ?? b.status,
        is_primary_owner: isPrimary,
        created_at: existing?.created_at ?? b.created_at,
        updated_at: b.updated_at,
      });
    }

    const groupMembersByGroup = new Map<
      string,
      Array<{ user_id: string; display_name: string; added_by: string; added_at: string }>
    >();
    for (const gm of groupMemberRows.results ?? []) {
      const list = groupMembersByGroup.get(gm.group_id) ?? [];
      list.push({
        user_id: gm.user_id,
        display_name: gm.display_name,
        added_by: gm.added_by,
        added_at: gm.added_at,
      });
      groupMembersByGroup.set(gm.group_id, list);
    }

    const groups = (groupRows.results ?? []).map((g) => {
      const gMembers = groupMembersByGroup.get(g.id) ?? [];
      return {
        ...g,
        member_user_ids: gMembers.map((m) => m.user_id),
        members: gMembers,
      };
    });

    return c.json({
      org_id: orgId,
      primary_owner_user_id: orgOwnerId,
      members: [...memberMap.values()],
      groups,
      pending_ownership_transfers: transferRows.results ?? [],
    });
  });

  app.get("/orgs/:orgId/team/v2/permissions-check", async (c) => {
    const auth = await requireHumanOrgMember(c);
    if (!auth.ok) return auth.response;

    const action = (c.req.query("action") ?? "").trim();
    if (!action) {
      return w7Err(c, 400, "INVALID_INPUT", "Query parameter action is required.");
    }
    const targetUserId = (c.req.query("user_id") ?? auth.actor.userId).trim();
    if (!isId(targetUserId, "usr")) {
      return w7Err(c, 400, "INVALID_INPUT", "Invalid user_id.");
    }
    if (
      targetUserId !== auth.actor.userId &&
      auth.actor.role !== "owner" &&
      auth.actor.role !== "admin"
    ) {
      return w7Err(
        c,
        403,
        "NO_PERMISSION",
        "Only owner or admin can inspect other users' permissions.",
      );
    }
    const roomId = c.req.query("room_id")?.trim() || null;
    if (roomId && !isId(roomId, "room")) {
      return w7Err(c, 400, "INVALID_INPUT", "Invalid room_id.");
    }

    const decision = await authorizeW7Action(c.env, auth.actor.orgId, targetUserId, action, {
      roomId,
    });

    if (c.req.query("enforce") === "1" && !decision.allowed) {
      return w7Err(c, 403, decision.reason, "Permission denied by W7 RBAC policy.");
    }

    return c.json({
      org_id: auth.actor.orgId,
      user_id: targetUserId,
      action,
      room_id: roomId,
      allowed: decision.allowed,
      decision: decision.decision,
      reason: decision.reason,
      role: decision.role,
      room_scope: decision.roomScope,
    });
  });

  app.put("/orgs/:orgId/team/v2/roles/:userId", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const targetUserId = c.req.param("userId");
    if (!isId(targetUserId, "usr")) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid userId is required.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const rawRole = typeof body.role === "string" ? body.role.trim() : "";
    if (!W7_ROLE_SET.has(rawRole)) {
      return w7Err(
        c,
        400,
        "INVALID_INPUT",
        "role must be one of owner, admin, member, guest, billing.",
      );
    }
    const newRole = rawRole as W7HumanRole;

    if (targetUserId === auth.actor.orgOwnerId && newRole !== "owner") {
      return w7Err(
        c,
        409,
        "OWNERSHIP_TRANSFER_REQUIRED",
        "Cannot demote the primary owner directly; use ownership transfer.",
      );
    }

    if (newRole === "owner" && !auth.actor.isPrimaryOwner) {
      return w7Err(c, 403, "NO_PERMISSION", "Only the primary owner can assign the owner role.");
    }

    const targetResolved = await resolveW7HumanRole(c.env, auth.actor.orgId, targetUserId);
    if (auth.actor.role === "admin") {
      if (
        newRole === "admin" ||
        targetResolved.role === "owner" ||
        targetResolved.role === "admin"
      ) {
        return w7Err(c, 403, "NO_PERMISSION", "Admins cannot assign or modify owner/admin roles.");
      }
    }

    let roomScope: string[] = [];
    if (body.room_scope !== undefined) {
      if (!Array.isArray(body.room_scope) || !body.room_scope.every((r) => typeof r === "string")) {
        return w7Err(c, 400, "INVALID_INPUT", "room_scope must be an array of room IDs.");
      }
      const uniqueRooms = [...new Set(body.room_scope.map((r) => r.trim()))];
      if (newRole !== "guest" && uniqueRooms.length > 0) {
        return w7Err(c, 400, "INVALID_INPUT", "room_scope is only supported for the guest role.");
      }
      for (const roomId of uniqueRooms) {
        if (!isId(roomId, "room")) {
          return w7Err(c, 400, "INVALID_INPUT", "Invalid room ID in room_scope.");
        }
        const roomRow = await c.env.DB.prepare(
          `SELECT 1 AS ok FROM rooms WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
        )
          .bind(auth.actor.orgId, roomId)
          .first<{ ok: number }>();
        if (!roomRow) {
          return w7Err(
            c,
            400,
            "INVALID_INPUT",
            "All room_scope rooms must belong to this organization.",
          );
        }
      }
      roomScope = uniqueRooms;
    }

    const [targetUserRow, existingMemberRow, existingBindingRow] = await Promise.all([
      c.env.DB.prepare(`SELECT id FROM human_users WHERE id = ? LIMIT 1`)
        .bind(targetUserId)
        .first<{ id: string }>(),
      c.env.DB.prepare(
        `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
      )
        .bind(auth.actor.orgId, targetUserId)
        .first<{ role: string; status: string }>(),
      c.env.DB.prepare(
        `SELECT role, status FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ? LIMIT 1`,
      )
        .bind(auth.actor.orgId, targetUserId)
        .first<{ role: string; status: string }>(),
    ]);
    if (!targetUserRow) {
      return w7Err(c, 404, "NOT_FOUND", "Target user was not found.");
    }
    if (
      targetUserId !== auth.actor.orgOwnerId &&
      !existingMemberRow &&
      auth.actor.role !== "owner"
    ) {
      return w7Err(
        c,
        404,
        "MEMBER_NOT_IN_ORG",
        "Target user must already belong to this organization.",
      );
    }
    if (existingMemberRow && existingMemberRow.status !== "active") {
      return w7Err(
        c,
        409,
        "MEMBER_INACTIVE",
        "Suspended or removed members cannot be reactivated via role assignment.",
      );
    }
    if (
      auth.actor.role === "admin" &&
      (existingMemberRow?.role === "owner" ||
        existingMemberRow?.role === "admin" ||
        existingBindingRow?.role === "owner" ||
        existingBindingRow?.role === "admin")
    ) {
      return w7Err(c, 403, "NO_PERMISSION", "Admins cannot assign or modify owner/admin roles.");
    }

    const nowIso = new Date().toISOString();
    const mirroredRole = mapMembershipRoleFromW7(newRole);

    const doRes = await c.env.ORGANIZATION.getByName(`org:${auth.actor.orgId}`).upsertHumanMember({
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      targetUserId,
      role: mirroredRole,
    });
    if (doRes.decision !== "ALLOW") {
      return w7Err(
        c,
        doRes.reason === "TENANT_BOUNDARY" ? 404 : 403,
        doRes.reason || "NO_PERMISSION",
        "Organization authority rejected role assignment.",
      );
    }

    await c.env.DB.prepare(
      `INSERT INTO w7_org_role_bindings (
         id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(org_id, user_id) DO UPDATE SET
         role = excluded.role,
         room_scope_json = excluded.room_scope_json,
         granted_by = excluded.granted_by,
         status = 'active',
         updated_at = excluded.updated_at`,
    )
      .bind(
        makeId("w7rb"),
        auth.actor.orgId,
        targetUserId,
        newRole,
        JSON.stringify(roomScope),
        auth.actor.userId,
        nowIso,
        nowIso,
      )
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "role.change",
      action: "w7.role.assign",
      targetType: "user",
      targetId: targetUserId,
      metadata: { role: newRole, mirrored_role: mirroredRole, room_scope: roomScope },
    });

    return c.json({
      ok: true,
      org_id: auth.actor.orgId,
      user_id: targetUserId,
      role: newRole,
      mirrored_membership_role: mirroredRole,
      room_scope: roomScope,
      status: "active",
      updated_at: nowIso,
    });
  });

  app.post("/orgs/:orgId/team/v2/groups", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 2 || name.length > 80) {
      return w7Err(c, 400, "INVALID_INPUT", "Group name must be between 2 and 80 characters.");
    }
    const slug =
      typeof body.slug === "string" && body.slug.trim().length > 0
        ? body.slug.trim().toLowerCase()
        : deriveSlug(name);
    if (!SLUG_RE.test(slug)) {
      return w7Err(
        c,
        400,
        "INVALID_INPUT",
        "Group slug must be 3-64 lowercase alphanumeric or hyphen characters.",
      );
    }
    const description =
      typeof body.description === "string" ? body.description.trim().slice(0, 500) : "";

    const groupId = makeId("grp");
    const nowIso = new Date().toISOString();

    try {
      await c.env.DB.prepare(
        `INSERT INTO w7_org_groups (id, org_id, name, slug, description, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(groupId, auth.actor.orgId, name, slug, description, auth.actor.userId, nowIso, nowIso)
        .run();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("UNIQUE constraint failed")) {
        return w7Err(c, 409, "CONFLICT", "A group with this slug already exists.");
      }
      throw error;
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "role.change",
      action: "w7.group.create",
      targetType: "group",
      targetId: groupId,
      metadata: { slug },
    });

    return c.json(
      {
        group: {
          id: groupId,
          org_id: auth.actor.orgId,
          name,
          slug,
          description,
          created_by: auth.actor.userId,
          created_at: nowIso,
          updated_at: nowIso,
        },
      },
      201,
    );
  });

  app.post("/orgs/:orgId/team/v2/groups/:groupId/members", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const groupId = c.req.param("groupId");
    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const targetUserId = typeof body.user_id === "string" ? body.user_id.trim() : "";
    if (!isId(targetUserId, "usr")) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid user_id is required.");
    }

    const groupRow = await c.env.DB.prepare(
      `SELECT id FROM w7_org_groups WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(groupId, auth.actor.orgId)
      .first<{ id: string }>();
    if (!groupRow) {
      return w7Err(c, 404, "NOT_FOUND", "Group was not found.");
    }

    const targetRole = await resolveW7HumanRole(c.env, auth.actor.orgId, targetUserId);
    if (!targetRole.active) {
      return w7Err(
        c,
        404,
        "NOT_FOUND",
        "Target user is not an active member of this organization.",
      );
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO w7_org_group_members (group_id, org_id, user_id, added_by, added_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(groupId, auth.actor.orgId, targetUserId, auth.actor.userId, nowIso)
      .run();

    return c.json(
      {
        ok: true,
        group_id: groupId,
        org_id: auth.actor.orgId,
        user_id: targetUserId,
        added_at: nowIso,
      },
      201,
    );
  });

  app.delete("/orgs/:orgId/team/v2/groups/:groupId/members/:userId", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const groupId = c.req.param("groupId");
    const targetUserId = c.req.param("userId");
    if (!isId(targetUserId, "usr")) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid userId is required.");
    }

    const groupRow = await c.env.DB.prepare(
      `SELECT id FROM w7_org_groups WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(groupId, auth.actor.orgId)
      .first<{ id: string }>();
    if (!groupRow) {
      return w7Err(c, 404, "NOT_FOUND", "Group was not found.");
    }

    const res = await c.env.DB.prepare(
      `DELETE FROM w7_org_group_members WHERE group_id = ? AND org_id = ? AND user_id = ?`,
    )
      .bind(groupId, auth.actor.orgId, targetUserId)
      .run();

    return c.json({
      ok: true,
      group_id: groupId,
      org_id: auth.actor.orgId,
      user_id: targetUserId,
      removed: (res.meta?.changes ?? 0) > 0,
    });
  });

  app.post("/orgs/:orgId/team/v2/ownership-transfer", async (c) => {
    const auth = await requireHumanOrgMember(c, { requirePrimaryOwner: true });
    if (!auth.ok) return auth.response;

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const toUserId = typeof body.to_user_id === "string" ? body.to_user_id.trim() : "";
    if (!isId(toUserId, "usr")) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid to_user_id is required.");
    }
    if (toUserId === auth.actor.userId) {
      return w7Err(c, 400, "INVALID_INPUT", "Cannot transfer ownership to yourself.");
    }

    const targetMembership = await resolveW7HumanRole(c.env, auth.actor.orgId, toUserId);
    if (!targetMembership.active) {
      return w7Err(
        c,
        404,
        "NOT_FOUND",
        "Target user must be an active human member of this organization.",
      );
    }

    const transferId = makeId("xfer");
    const rawToken = `kmr_xfer_${randomHex(24)}`;
    const tokenHash = await sha256Hex(rawToken);
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + TRANSFER_TTL_MS).toISOString();

    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE w7_ownership_transfers SET status = 'cancelled' WHERE org_id = ? AND status = 'pending'`,
      ).bind(auth.actor.orgId),
      c.env.DB.prepare(
        `INSERT INTO w7_ownership_transfers (
           id, org_id, from_user_id, to_user_id, token_hash, status, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      ).bind(
        transferId,
        auth.actor.orgId,
        auth.actor.userId,
        toUserId,
        tokenHash,
        expiresAt,
        createdAt,
      ),
    ]);

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "role.change",
      action: "w7.ownership_transfer.initiate",
      targetType: "user",
      targetId: toUserId,
      metadata: { transfer_id: transferId },
    });

    c.header("cache-control", "no-store");
    return c.json(
      {
        transfer_id: transferId,
        org_id: auth.actor.orgId,
        from_user_id: auth.actor.userId,
        to_user_id: toUserId,
        status: "pending",
        transfer_token: rawToken,
        expires_at: expiresAt,
      },
      201,
    );
  });

  app.post("/orgs/:orgId/team/v2/ownership-transfer/accept", async (c) => {
    const auth = await requireHumanOrgMember(c);
    if (!auth.ok) return auth.response;

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const rawToken = typeof body.transfer_token === "string" ? body.transfer_token.trim() : "";
    if (!/^kmr_xfer_[0-9a-f]{48}$/.test(rawToken)) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid transfer_token is required.");
    }

    const tokenHash = await sha256Hex(rawToken);
    const transfer = await c.env.DB.prepare(
      `SELECT id, org_id, from_user_id, to_user_id, status, expires_at
       FROM w7_ownership_transfers
       WHERE org_id = ? AND token_hash = ?
       LIMIT 1`,
    )
      .bind(auth.actor.orgId, tokenHash)
      .first<{
        id: string;
        org_id: string;
        from_user_id: string;
        to_user_id: string;
        status: string;
        expires_at: string;
      }>();

    if (!transfer) {
      return w7Err(c, 404, "TRANSFER_INVALID", "Ownership transfer token was not found.");
    }
    if (transfer.to_user_id !== auth.actor.userId) {
      return w7Err(
        c,
        403,
        "NO_PERMISSION",
        "Only the designated target user can accept this ownership transfer.",
      );
    }
    if (transfer.status !== "pending") {
      return w7Err(c, 409, "TRANSFER_NOT_PENDING", "Ownership transfer is no longer pending.");
    }
    const nowIso = new Date().toISOString();
    if (transfer.expires_at <= nowIso) {
      await c.env.DB.prepare(
        `UPDATE w7_ownership_transfers SET status = 'expired' WHERE id = ? AND status = 'pending'`,
      )
        .bind(transfer.id)
        .run();
      return w7Err(c, 400, "TRANSFER_EXPIRED", "Ownership transfer token has expired.");
    }
    if (auth.actor.orgOwnerId !== transfer.from_user_id) {
      return w7Err(c, 409, "TRANSFER_CONFLICT", "Primary owner changed before transfer completed.");
    }

    const claimRes = await c.env.DB.prepare(
      `UPDATE w7_ownership_transfers
       SET status = 'completed', completed_at = ?
       WHERE id = ? AND org_id = ? AND status = 'pending' AND expires_at > ?`,
    )
      .bind(nowIso, transfer.id, auth.actor.orgId, nowIso)
      .run();
    if ((claimRes.meta?.changes ?? 0) !== 1) {
      return w7Err(c, 409, "TRANSFER_CONFLICT", "Ownership transfer could not be finalized.");
    }

    const doXfer = await c.env.ORGANIZATION.getByName(`org:${auth.actor.orgId}`).transferOwnership({
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: transfer.from_user_id,
      targetUserId: transfer.to_user_id,
    });
    if (doXfer.decision !== "ALLOW") {
      await c.env.DB.prepare(
        `UPDATE w7_ownership_transfers SET status = 'pending', completed_at = NULL WHERE id = ? AND org_id = ?`,
      )
        .bind(transfer.id, auth.actor.orgId)
        .run()
        .catch(() => {});
      return w7Err(
        c,
        doXfer.reason === "TENANT_BOUNDARY" ? 404 : 409,
        "TRANSFER_CONFLICT",
        "Organization authority rejected ownership transfer.",
      );
    }

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO w7_org_role_bindings (
           id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at
         ) VALUES (?, ?, ?, 'owner', '[]', ?, 'active', ?, ?)
         ON CONFLICT(org_id, user_id) DO UPDATE SET
           role = 'owner',
           room_scope_json = '[]',
           granted_by = excluded.granted_by,
           status = 'active',
           updated_at = excluded.updated_at`,
      ).bind(
        makeId("w7rb"),
        auth.actor.orgId,
        transfer.to_user_id,
        transfer.from_user_id,
        nowIso,
        nowIso,
      ),
      c.env.DB.prepare(
        `INSERT INTO w7_org_role_bindings (
           id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at
         ) VALUES (?, ?, ?, 'admin', '[]', ?, 'active', ?, ?)
         ON CONFLICT(org_id, user_id) DO UPDATE SET
           role = 'admin',
           room_scope_json = '[]',
           granted_by = excluded.granted_by,
           status = 'active',
           updated_at = excluded.updated_at`,
      ).bind(
        makeId("w7rb"),
        auth.actor.orgId,
        transfer.from_user_id,
        transfer.to_user_id,
        nowIso,
        nowIso,
      ),
    ]);

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "role.change",
      action: "w7.ownership_transfer.accept",
      targetType: "organization",
      targetId: auth.actor.orgId,
      metadata: {
        transfer_id: transfer.id,
        from_user_id: transfer.from_user_id,
        to_user_id: transfer.to_user_id,
      },
    });

    return c.json({
      ok: true,
      transfer_id: transfer.id,
      org_id: auth.actor.orgId,
      from_user_id: transfer.from_user_id,
      to_user_id: transfer.to_user_id,
      status: "completed",
      completed_at: nowIso,
    });
  });

  // =========================================================================
  // W7-5: Enterprise SSO, SCIM v2, Scheduled Audit Exports, Residency, Contact Sales
  // =========================================================================

  app.get("/orgs/:orgId/enterprise/sso", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const row = await c.env.DB.prepare(
      `SELECT id, org_id, protocol, issuer, metadata_json, domain_allowlist_json, enabled, updated_by, created_at, updated_at
       FROM w7_sso_configs
       WHERE org_id = ?
       LIMIT 1`,
    )
      .bind(auth.actor.orgId)
      .first<{
        id: string;
        org_id: string;
        protocol: "oidc" | "saml";
        issuer: string;
        metadata_json: string;
        domain_allowlist_json: string;
        enabled: number;
        updated_by: string;
        created_at: string;
        updated_at: string;
      }>();

    if (!row) {
      return c.json({ org_id: auth.actor.orgId, sso: null });
    }

    return c.json({
      org_id: auth.actor.orgId,
      sso: {
        id: row.id,
        org_id: row.org_id,
        protocol: row.protocol,
        issuer: row.issuer,
        metadata: safeParseObject(row.metadata_json),
        domain_allowlist: safeParseStringArray(row.domain_allowlist_json),
        enabled: row.enabled === 1,
        updated_by: row.updated_by,
        created_at: row.created_at,
        updated_at: row.updated_at,
      },
    });
  });

  app.put("/orgs/:orgId/enterprise/sso", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const protocol = typeof body.protocol === "string" ? body.protocol.trim().toLowerCase() : "";
    if (protocol !== "oidc" && protocol !== "saml") {
      return w7Err(c, 400, "INVALID_INPUT", "protocol must be 'oidc' or 'saml'.");
    }

    const rawIssuer = typeof body.issuer === "string" ? body.issuer.trim() : "";
    const issuerCheck = assertSafeWebhookUrl(rawIssuer);
    if (!issuerCheck.ok) {
      return w7Err(
        c,
        400,
        "INVALID_ISSUER",
        `SSO issuer must be a safe public HTTPS URL (${issuerCheck.reason}).`,
      );
    }
    const issuer = normalizeIssuer(issuerCheck.url.toString());

    const metadata =
      body.metadata !== undefined &&
      body.metadata !== null &&
      typeof body.metadata === "object" &&
      !Array.isArray(body.metadata)
        ? (body.metadata as Record<string, unknown>)
        : {};

    const rawDomains = Array.isArray(body.domain_allowlist) ? body.domain_allowlist : [];
    const domainAllowlist: string[] = [];
    for (const item of rawDomains) {
      if (typeof item !== "string") {
        return w7Err(c, 400, "INVALID_INPUT", "domain_allowlist must contain domain strings.");
      }
      const normalized = item.trim().toLowerCase();
      if (!DOMAIN_RE.test(normalized)) {
        return w7Err(c, 400, "INVALID_INPUT", `Invalid domain in domain_allowlist: ${normalized}`);
      }
      if (!domainAllowlist.includes(normalized)) {
        domainAllowlist.push(normalized);
      }
    }

    const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
    const nowIso = new Date().toISOString();
    const ssoId = makeId("sso");

    await c.env.DB.prepare(
      `INSERT INTO w7_sso_configs (
         id, org_id, protocol, issuer, metadata_json, domain_allowlist_json, enabled, updated_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         protocol = excluded.protocol,
         issuer = excluded.issuer,
         metadata_json = excluded.metadata_json,
         domain_allowlist_json = excluded.domain_allowlist_json,
         enabled = excluded.enabled,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
      .bind(
        ssoId,
        auth.actor.orgId,
        protocol,
        issuer,
        JSON.stringify(metadata),
        JSON.stringify(domainAllowlist),
        enabled ? 1 : 0,
        auth.actor.userId,
        nowIso,
        nowIso,
      )
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "auth.login",
      action: "w7.sso.configure",
      targetType: "organization",
      targetId: auth.actor.orgId,
      metadata: { protocol, issuer, domain_allowlist: domainAllowlist, enabled },
    });

    return c.json({
      org_id: auth.actor.orgId,
      sso: {
        protocol,
        issuer,
        metadata,
        domain_allowlist: domainAllowlist,
        enabled,
        updated_by: auth.actor.userId,
        updated_at: nowIso,
      },
    });
  });

  app.post("/orgs/:orgId/enterprise/sso/verify", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin", "member"] });
    if (!auth.ok) return auth.response;

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const assertedIssuer = typeof body.issuer === "string" ? normalizeIssuer(body.issuer) : "";
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!assertedIssuer || !EMAIL_RE.test(email)) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid issuer and email are required.");
    }

    const config = await c.env.DB.prepare(
      `SELECT id, protocol, issuer, domain_allowlist_json, enabled
       FROM w7_sso_configs
       WHERE org_id = ?
       LIMIT 1`,
    )
      .bind(auth.actor.orgId)
      .first<{
        id: string;
        protocol: "oidc" | "saml";
        issuer: string;
        domain_allowlist_json: string;
        enabled: number;
      }>();

    if (!config || config.enabled !== 1) {
      return w7Err(
        c,
        409,
        "SSO_NOT_ENABLED",
        "SSO is not configured or enabled for this organization.",
      );
    }

    if (normalizeIssuer(config.issuer) !== assertedIssuer) {
      return w7Err(
        c,
        403,
        "SSO_ISSUER_MISMATCH",
        "Assertion issuer does not match configured SSO issuer.",
      );
    }

    const emailDomain = email.split("@")[1] ?? "";
    const allowlist = safeParseStringArray(config.domain_allowlist_json);
    if (!emailDomain || !allowlist.includes(emailDomain)) {
      return w7Err(
        c,
        403,
        "SSO_DOMAIN_NOT_ALLOWED",
        "Email domain is not in the organization SSO domain allowlist.",
      );
    }

    const emailHash = await sha256Hex(email);
    const subject = typeof body.subject === "string" ? body.subject.trim().slice(0, 128) : null;

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "auth.login",
      action: "w7.sso.verify",
      targetType: "sso_config",
      targetId: config.id,
      metadata: { protocol: config.protocol, email_domain: emailDomain, email_hash: emailHash },
    });

    return c.json({
      verified: true,
      org_id: auth.actor.orgId,
      protocol: config.protocol,
      issuer: config.issuer,
      email_domain: emailDomain,
      email_hash: emailHash,
      subject,
    });
  });

  // SCIM v2 Token Management
  app.get("/orgs/:orgId/enterprise/scim/tokens", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const rows = await c.env.DB.prepare(
      `SELECT id, org_id, name, token_hint, status, created_by, created_at, last_used_at
       FROM w7_scim_tokens
       WHERE org_id = ?
       ORDER BY created_at DESC`,
    )
      .bind(auth.actor.orgId)
      .all<{
        id: string;
        org_id: string;
        name: string;
        token_hint: string;
        status: string;
        created_by: string;
        created_at: string;
        last_used_at: string | null;
      }>();

    return c.json({ org_id: auth.actor.orgId, tokens: rows.results ?? [] });
  });

  app.post("/orgs/:orgId/enterprise/scim/tokens", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 2 || name.length > 80) {
      return w7Err(c, 400, "INVALID_INPUT", "SCIM token name must be 2-80 characters.");
    }

    const tokenId = makeId("scim");
    const rawToken = `kmr_scim_${randomHex(24)}`;
    const tokenHash = await sha256Hex(rawToken);
    const tokenHint = `${rawToken.slice(0, 14)}...${rawToken.slice(-4)}`;
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO w7_scim_tokens (
         id, org_id, name, token_hash, token_hint, status, created_by, created_at
       ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
      .bind(tokenId, auth.actor.orgId, name, tokenHash, tokenHint, auth.actor.userId, nowIso)
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "token.issue",
      action: "w7.scim_token.create",
      targetType: "scim_token",
      targetId: tokenId,
      metadata: { name, token_hint: tokenHint },
    });

    c.header("cache-control", "no-store");
    return c.json(
      {
        token: {
          id: tokenId,
          org_id: auth.actor.orgId,
          name,
          token_hint: tokenHint,
          status: "active",
          created_by: auth.actor.userId,
          created_at: nowIso,
        },
        scim_token: rawToken,
      },
      201,
    );
  });

  app.delete("/orgs/:orgId/enterprise/scim/tokens/:tokenId", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const tokenId = c.req.param("tokenId");
    const res = await c.env.DB.prepare(
      `UPDATE w7_scim_tokens SET status = 'revoked' WHERE id = ? AND org_id = ?`,
    )
      .bind(tokenId, auth.actor.orgId)
      .run();

    if ((res.meta?.changes ?? 0) === 0) {
      return w7Err(c, 404, "NOT_FOUND", "SCIM token was not found.");
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "token.revoke",
      action: "w7.scim_token.revoke",
      targetType: "scim_token",
      targetId: tokenId,
    });

    return c.json({ ok: true, id: tokenId, status: "revoked" });
  });

  // SCIM v2 /v1/scim/v2/Users Endpoints
  app.get("/v1/scim/v2/Users", async (c) => {
    const scim = await authenticateScimBearer(c);
    if (!scim.ok) return scim.response;

    const rows = await c.env.DB.prepare(
      `SELECT m.user_id, u.display_name, m.status, m.created_at, m.updated_at
       FROM organization_human_memberships m
       JOIN human_users u ON u.id = m.user_id
       WHERE m.org_id = ?
       ORDER BY m.created_at ASC, m.user_id ASC`,
    )
      .bind(scim.orgId)
      .all<{
        user_id: string;
        display_name: string;
        status: string;
        created_at: string;
        updated_at: string;
      }>();

    const resources = (rows.results ?? []).map((row) => formatScimUser(row));
    return c.json({
      schemas: [SCIM_LIST_SCHEMA],
      totalResults: resources.length,
      startIndex: 1,
      itemsPerPage: resources.length,
      Resources: resources,
    });
  });

  app.post("/v1/scim/v2/Users", async (c) => {
    const scim = await authenticateScimBearer(c);
    if (!scim.ok) return scim.response;

    const body = await readJsonObj(c);
    if (!body) {
      return scimError(c, 400, "Expected SCIM JSON user object.");
    }

    const userName = typeof body.userName === "string" ? body.userName.trim() : "";
    const nameObj =
      body.name && typeof body.name === "object" && !Array.isArray(body.name)
        ? (body.name as Record<string, unknown>)
        : null;
    const formattedName = typeof nameObj?.formatted === "string" ? nameObj.formatted.trim() : "";
    const displayName =
      (typeof body.displayName === "string" ? body.displayName.trim() : "") ||
      formattedName ||
      userName;

    if (!userName || !displayName) {
      return scimError(c, 400, "userName or displayName is required.");
    }

    const active = body.active === undefined ? true : Boolean(body.active);
    const membershipStatus = active ? "active" : "suspended";
    const externalId = typeof body.externalId === "string" ? body.externalId.trim() : undefined;

    const orgRow = await c.env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(scim.orgId)
      .first<{ created_by_user_id: string }>();
    if (!orgRow) {
      return scimError(c, 404, "Organization not found.");
    }

    const userId = createId("usr");
    const nowIso = new Date().toISOString();

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO human_users (id, display_name, created_at) VALUES (?, ?, ?)`,
      ).bind(userId, displayName.slice(0, 120), nowIso),
      c.env.DB.prepare(
        `INSERT INTO organization_human_memberships (
           id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'member', ?, ?, ?, ?)`,
      ).bind(
        makeId("hmem"),
        scim.orgId,
        userId,
        membershipStatus,
        orgRow.created_by_user_id,
        nowIso,
        nowIso,
      ),
      c.env.DB.prepare(
        `INSERT INTO w7_org_role_bindings (
           id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at
         ) VALUES (?, ?, ?, 'member', '[]', ?, ?, ?, ?)`,
      ).bind(
        makeId("w7rb"),
        scim.orgId,
        userId,
        scim.tokenId,
        active ? "active" : "revoked",
        nowIso,
        nowIso,
      ),
    ]);

    if (active) {
      await c.env.ORGANIZATION.getByName(`org:${scim.orgId}`)
        .upsertHumanMember({
          orgId: scim.orgId,
          actorType: "human",
          actorId: orgRow.created_by_user_id,
          targetUserId: userId,
          role: "member",
        })
        .catch(() => {});
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: scim.orgId,
      actorType: "system",
      actorId: scim.tokenId,
      category: "role.change",
      action: "w7.scim.user.create",
      targetType: "user",
      targetId: userId,
      metadata: { active },
    });

    return c.json(
      formatScimUser({
        user_id: userId,
        display_name: displayName.slice(0, 120),
        status: membershipStatus,
        created_at: nowIso,
        updated_at: nowIso,
        user_name: userName,
        external_id: externalId ?? userId,
      }),
      201,
    );
  });

  app.get("/v1/scim/v2/Users/:userId", async (c) => {
    const scim = await authenticateScimBearer(c);
    if (!scim.ok) return scim.response;

    const userId = c.req.param("userId");
    if (!isId(userId, "usr")) {
      return scimError(c, 404, "SCIM user not found.");
    }

    const row = await c.env.DB.prepare(
      `SELECT m.user_id, u.display_name, m.status, m.created_at, m.updated_at
       FROM organization_human_memberships m
       JOIN human_users u ON u.id = m.user_id
       WHERE m.org_id = ? AND m.user_id = ?
       LIMIT 1`,
    )
      .bind(scim.orgId, userId)
      .first<{
        user_id: string;
        display_name: string;
        status: string;
        created_at: string;
        updated_at: string;
      }>();

    if (!row) {
      return scimError(c, 404, "SCIM user not found in this organization.");
    }

    return c.json(formatScimUser(row));
  });

  const handleScimUserUpdate = async (c: Ctx): Promise<Response> => {
    const scim = await authenticateScimBearer(c);
    if (!scim.ok) return scim.response;

    const userId = c.req.param("userId");
    if (!isId(userId, "usr")) {
      return scimError(c, 404, "SCIM user not found.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return scimError(c, 400, "Expected SCIM JSON body.");
    }

    const [existing, orgRow] = await Promise.all([
      c.env.DB.prepare(
        `SELECT m.user_id, u.display_name, m.status, m.created_at, m.updated_at
         FROM organization_human_memberships m
         JOIN human_users u ON u.id = m.user_id
         WHERE m.org_id = ? AND m.user_id = ?
         LIMIT 1`,
      )
        .bind(scim.orgId, userId)
        .first<{
          user_id: string;
          display_name: string;
          status: string;
          created_at: string;
          updated_at: string;
        }>(),
      c.env.DB.prepare(`SELECT created_by_user_id FROM organizations WHERE id = ? LIMIT 1`)
        .bind(scim.orgId)
        .first<{ created_by_user_id: string }>(),
    ]);

    if (!existing) {
      return scimError(c, 404, "SCIM user not found in this organization.");
    }

    let nextActive: boolean | undefined;
    let nextDisplayName: string | undefined;

    if (typeof body.active === "boolean") {
      nextActive = body.active;
    }
    if (typeof body.displayName === "string" && body.displayName.trim().length > 0) {
      nextDisplayName = body.displayName.trim().slice(0, 120);
    }

    // Support SCIM 2.0 PatchOp Operations array
    if (
      Array.isArray(body.Operations) ||
      (Array.isArray(body.schemas) && body.schemas.includes(SCIM_PATCH_SCHEMA))
    ) {
      const ops = Array.isArray(body.Operations) ? body.Operations : [];
      for (const rawOp of ops) {
        if (!rawOp || typeof rawOp !== "object") continue;
        const opObj = rawOp as Record<string, unknown>;
        const opType = typeof opObj.op === "string" ? opObj.op.trim().toLowerCase() : "replace";
        const path = typeof opObj.path === "string" ? opObj.path.trim() : "";
        const val = opObj.value;
        if (opType === "remove") {
          if (path === "active" || (!path && val === "active")) {
            nextActive = false;
          }
          continue;
        }
        if (path === "active" && typeof val === "boolean") {
          nextActive = val;
        } else if (path === "displayName" && typeof val === "string" && val.trim()) {
          nextDisplayName = val.trim().slice(0, 120);
        } else if (!path && val && typeof val === "object" && !Array.isArray(val)) {
          const valRec = val as Record<string, unknown>;
          if (typeof valRec.active === "boolean") nextActive = valRec.active;
          if (typeof valRec.displayName === "string" && valRec.displayName.trim()) {
            nextDisplayName = valRec.displayName.trim().slice(0, 120);
          }
        }
      }
    }

    if (nextActive === false && orgRow?.created_by_user_id === userId) {
      return scimError(c, 403, "Cannot deactivate primary organization owner via SCIM.");
    }

    const nowIso = new Date().toISOString();
    const finalStatus =
      nextActive === undefined ? existing.status : nextActive ? "active" : "suspended";
    const finalDisplayName = nextDisplayName ?? existing.display_name;

    if (nextActive === false && orgRow?.created_by_user_id) {
      await c.env.ORGANIZATION.getByName(`org:${scim.orgId}`).removeHumanMember({
        orgId: scim.orgId,
        actorType: "human",
        actorId: orgRow.created_by_user_id,
        targetUserId: userId,
      });
    } else if (nextActive === true && orgRow?.created_by_user_id) {
      const roleRow = await c.env.DB.prepare(
        `SELECT role FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
      )
        .bind(scim.orgId, userId)
        .first<{ role: string }>();
      const restoreRole =
        roleRow?.role === "admin" || roleRow?.role === "viewer" ? roleRow.role : "member";
      await c.env.ORGANIZATION.getByName(`org:${scim.orgId}`).upsertHumanMember({
        orgId: scim.orgId,
        actorType: "human",
        actorId: orgRow.created_by_user_id,
        targetUserId: userId,
        role: restoreRole,
      });
    }

    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `UPDATE organization_human_memberships SET status = ?, updated_at = ? WHERE org_id = ? AND user_id = ?`,
      ).bind(finalStatus, nowIso, scim.orgId, userId),
    ];

    if (nextDisplayName !== undefined) {
      const multiOrgRow = await c.env.DB.prepare(
        `SELECT COUNT(DISTINCT org_id) AS n FROM organization_human_memberships WHERE user_id = ? AND status = 'active'`,
      )
        .bind(userId)
        .first<{ n: number }>();
      if (Number(multiOrgRow?.n ?? 0) <= 1) {
        stmts.push(
          c.env.DB.prepare(`UPDATE human_users SET display_name = ? WHERE id = ?`).bind(
            finalDisplayName,
            userId,
          ),
        );
      }
    }

    if (nextActive === false) {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE w7_org_role_bindings SET status = 'revoked', updated_at = ? WHERE org_id = ? AND user_id = ?`,
        ).bind(nowIso, scim.orgId, userId),
        c.env.DB.prepare(
          `UPDATE human_sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
        ).bind(nowIso, scim.orgId, userId),
        c.env.DB.prepare(
          `UPDATE human_cookie_sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
        ).bind(nowIso, scim.orgId, userId),
        c.env.DB.prepare(
          `UPDATE gateway_tokens SET revoked_at = ? WHERE org_id = ? AND created_by_user_id = ? AND revoked_at IS NULL`,
        ).bind(nowIso, scim.orgId, userId),
        c.env.DB.prepare(
          `UPDATE mcp_oauth_grants SET status = 'denied' WHERE org_id = ? AND created_by_user_id = ? AND status IN ('pending', 'approved')`,
        ).bind(scim.orgId, userId),
      );
    } else if (nextActive === true) {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE w7_org_role_bindings SET status = 'active', updated_at = ? WHERE org_id = ? AND user_id = ?`,
        ).bind(nowIso, scim.orgId, userId),
      );
    }

    await c.env.DB.batch(stmts);

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: scim.orgId,
      actorType: "system",
      actorId: scim.tokenId,
      category: "role.change",
      action: "w7.scim.user.patch",
      targetType: "user",
      targetId: userId,
      metadata: { active: finalStatus === "active" },
    });

    return c.json(
      formatScimUser({
        user_id: userId,
        display_name: finalDisplayName,
        status: finalStatus,
        created_at: existing.created_at,
        updated_at: nowIso,
      }),
    );
  };

  app.patch("/v1/scim/v2/Users/:userId", handleScimUserUpdate);
  app.put("/v1/scim/v2/Users/:userId", handleScimUserUpdate);

  app.delete("/v1/scim/v2/Users/:userId", async (c) => {
    const scim = await authenticateScimBearer(c);
    if (!scim.ok) return scim.response;

    const userId = c.req.param("userId");
    if (!isId(userId, "usr")) {
      return scimError(c, 404, "SCIM user not found.");
    }

    const [existing, orgRow] = await Promise.all([
      c.env.DB.prepare(
        `SELECT m.user_id, u.display_name, m.status, m.created_at, m.updated_at
         FROM organization_human_memberships m
         JOIN human_users u ON u.id = m.user_id
         WHERE m.org_id = ? AND m.user_id = ?
         LIMIT 1`,
      )
        .bind(scim.orgId, userId)
        .first<{
          user_id: string;
          display_name: string;
          status: string;
          created_at: string;
          updated_at: string;
        }>(),
      c.env.DB.prepare(`SELECT created_by_user_id FROM organizations WHERE id = ? LIMIT 1`)
        .bind(scim.orgId)
        .first<{ created_by_user_id: string }>(),
    ]);

    if (!existing) {
      return scimError(c, 404, "SCIM user not found in this organization.");
    }
    if (orgRow?.created_by_user_id === userId) {
      return scimError(c, 403, "Cannot remove primary organization owner via SCIM.");
    }

    const nowIso = new Date().toISOString();
    if (orgRow?.created_by_user_id) {
      await c.env.ORGANIZATION.getByName(`org:${scim.orgId}`).removeHumanMember({
        orgId: scim.orgId,
        actorType: "human",
        actorId: orgRow.created_by_user_id,
        targetUserId: userId,
      });
    }
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE organization_human_memberships SET status = 'removed', updated_at = ? WHERE org_id = ? AND user_id = ?`,
      ).bind(nowIso, scim.orgId, userId),
      c.env.DB.prepare(
        `UPDATE w7_org_role_bindings SET status = 'revoked', updated_at = ? WHERE org_id = ? AND user_id = ?`,
      ).bind(nowIso, scim.orgId, userId),
      c.env.DB.prepare(
        `UPDATE human_sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
      ).bind(nowIso, scim.orgId, userId),
      c.env.DB.prepare(
        `UPDATE human_cookie_sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
      ).bind(nowIso, scim.orgId, userId),
      c.env.DB.prepare(
        `UPDATE gateway_tokens SET revoked_at = ? WHERE org_id = ? AND created_by_user_id = ? AND revoked_at IS NULL`,
      ).bind(nowIso, scim.orgId, userId),
      c.env.DB.prepare(
        `UPDATE mcp_oauth_grants SET status = 'denied' WHERE org_id = ? AND created_by_user_id = ? AND status IN ('pending', 'approved')`,
      ).bind(scim.orgId, userId),
    ]);

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: scim.orgId,
      actorType: "system",
      actorId: scim.tokenId,
      category: "role.change",
      action: "w7.scim.user.delete",
      targetType: "user",
      targetId: userId,
    });

    return c.json(
      formatScimUser({
        user_id: userId,
        display_name: existing.display_name,
        status: "removed",
        created_at: existing.created_at,
        updated_at: nowIso,
      }),
    );
  });

  // Scheduled Audit Exports
  app.get("/orgs/:orgId/enterprise/audit-exports", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const rows = await c.env.DB.prepare(
      `SELECT id, org_id, cadence, format, destination_ref, status, last_exported_at, last_row_count, created_by, created_at, updated_at
       FROM w7_scheduled_audit_exports
       WHERE org_id = ?
       ORDER BY created_at DESC`,
    )
      .bind(auth.actor.orgId)
      .all();

    return c.json({ org_id: auth.actor.orgId, schedules: rows.results ?? [] });
  });

  app.post("/orgs/:orgId/enterprise/audit-exports", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const cadence = typeof body.cadence === "string" ? body.cadence.trim().toLowerCase() : "";
    if (cadence !== "daily" && cadence !== "weekly" && cadence !== "monthly") {
      return w7Err(c, 400, "INVALID_INPUT", "cadence must be daily, weekly, or monthly.");
    }
    const format = typeof body.format === "string" ? body.format.trim().toLowerCase() : "";
    if (format !== "csv" && format !== "jsonl") {
      return w7Err(c, 400, "INVALID_INPUT", "format must be csv or jsonl.");
    }
    const destinationRef =
      typeof body.destination_ref === "string" ? body.destination_ref.trim() : "";
    if (destinationRef.length < 3 || destinationRef.length > 256) {
      return w7Err(c, 400, "INVALID_INPUT", "destination_ref must be 3-256 characters.");
    }

    const scheduleId = makeId("exp");
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO w7_scheduled_audit_exports (
         id, org_id, cadence, format, destination_ref, status, last_exported_at, last_row_count, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'active', NULL, 0, ?, ?, ?)`,
    )
      .bind(
        scheduleId,
        auth.actor.orgId,
        cadence,
        format,
        destinationRef,
        auth.actor.userId,
        nowIso,
        nowIso,
      )
      .run();

    return c.json(
      {
        schedule: {
          id: scheduleId,
          org_id: auth.actor.orgId,
          cadence,
          format,
          destination_ref: destinationRef,
          status: "active",
          last_exported_at: null,
          last_row_count: 0,
          created_by: auth.actor.userId,
          created_at: nowIso,
          updated_at: nowIso,
        },
      },
      201,
    );
  });

  app.post("/orgs/:orgId/enterprise/audit-exports/:exportId/run", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const exportId = c.req.param("exportId");
    const schedule = await c.env.DB.prepare(
      `SELECT id, org_id, cadence, format, destination_ref, status
       FROM w7_scheduled_audit_exports
       WHERE id = ? AND org_id = ?
       LIMIT 1`,
    )
      .bind(exportId, auth.actor.orgId)
      .first<{
        id: string;
        org_id: string;
        cadence: string;
        format: "csv" | "jsonl";
        destination_ref: string;
        status: string;
      }>();

    if (!schedule) {
      return w7Err(c, 404, "NOT_FOUND", "Audit export schedule was not found.");
    }
    if (schedule.status === "paused") {
      return w7Err(c, 409, "SCHEDULE_PAUSED", "Paused audit export schedules cannot be run.");
    }

    const auditRowsRes = await c.env.DB.prepare(
      `SELECT id, org_id, seq, prev_hash, entry_hash, actor_type, actor_id, category, action,
              target_type, target_id, metadata_json, ip_hash, created_at
       FROM org_immutable_audit_logs
       WHERE org_id = ?
       ORDER BY seq ASC
       LIMIT 5000`,
    )
      .bind(auth.actor.orgId)
      .all<{
        id: string;
        org_id: string;
        seq: number;
        prev_hash: string;
        entry_hash: string;
        actor_type: string;
        actor_id: string;
        category: string;
        action: string;
        target_type: string | null;
        target_id: string | null;
        metadata_json: string;
        ip_hash: string | null;
        created_at: string;
      }>();

    const rows = auditRowsRes.results ?? [];
    const nowIso = new Date().toISOString();

    let content: string;
    if (schedule.format === "csv") {
      const cols = [
        "seq",
        "id",
        "created_at",
        "category",
        "action",
        "actor_type",
        "actor_id",
        "target_type",
        "target_id",
        "prev_hash",
        "entry_hash",
        "ip_hash",
        "metadata_json",
      ] as const;
      content =
        [
          cols.join(","),
          ...rows.map((r) => cols.map((col) => escapeCsvCell(r[col])).join(",")),
        ].join("\r\n") + "\r\n";
    } else {
      content = rows.map((r) => JSON.stringify(r)).join("\n");
    }

    await c.env.DB.prepare(
      `UPDATE w7_scheduled_audit_exports
       SET last_exported_at = ?, last_row_count = ?, updated_at = ?
       WHERE id = ? AND org_id = ?`,
    )
      .bind(nowIso, rows.length, nowIso, exportId, auth.actor.orgId)
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "data.export",
      action: "w7.audit_export.run",
      targetType: "audit_export_schedule",
      targetId: exportId,
      metadata: { format: schedule.format, row_count: rows.length },
    });

    return c.json({
      ok: true,
      export_id: exportId,
      org_id: auth.actor.orgId,
      format: schedule.format,
      destination_ref: schedule.destination_ref,
      row_count: rows.length,
      last_exported_at: nowIso,
      content,
    });
  });

  // Data Residency (isolated under DATA_RESIDENCY_ENABLED)
  app.get("/orgs/:orgId/enterprise/residency", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin", "member"] });
    if (!auth.ok) return auth.response;

    const row = await c.env.DB.prepare(
      `SELECT org_id, region, do_location_hint, r2_prefix, updated_by, updated_at
       FROM w7_org_residency
       WHERE org_id = ?
       LIMIT 1`,
    )
      .bind(auth.actor.orgId)
      .first<{
        org_id: string;
        region: W7ResidencyRegion;
        do_location_hint: string;
        r2_prefix: string;
        updated_by: string;
        updated_at: string;
      }>();

    if (!row) {
      const mapped = mapResidencyToCloudflare(auth.actor.orgId, "auto");
      return c.json({
        org_id: auth.actor.orgId,
        configured: false,
        ...mapped,
      });
    }

    return c.json({
      org_id: row.org_id,
      configured: true,
      region: row.region,
      do_location_hint: row.do_location_hint,
      r2_prefix: row.r2_prefix,
      updated_by: row.updated_by,
      updated_at: row.updated_at,
    });
  });

  app.put("/orgs/:orgId/enterprise/residency", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const region = typeof body.region === "string" ? body.region.trim().toLowerCase() : "";
    if (!W7_REGION_SET.has(region)) {
      return w7Err(
        c,
        400,
        "INVALID_INPUT",
        "region must be one of auto, apac, eu, us_east, us_west.",
      );
    }

    const mapped = mapResidencyToCloudflare(auth.actor.orgId, region as W7ResidencyRegion);
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO w7_org_residency (org_id, region, do_location_hint, r2_prefix, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         region = excluded.region,
         do_location_hint = excluded.do_location_hint,
         r2_prefix = excluded.r2_prefix,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
      .bind(
        auth.actor.orgId,
        mapped.region,
        mapped.do_location_hint,
        mapped.r2_prefix,
        auth.actor.userId,
        nowIso,
      )
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "role.change",
      action: "w7.residency.update",
      targetType: "organization",
      targetId: auth.actor.orgId,
      metadata: mapped,
    });

    return c.json({
      org_id: auth.actor.orgId,
      configured: true,
      ...mapped,
      updated_by: auth.actor.userId,
      updated_at: nowIso,
    });
  });

  // Contact Sales Intake (stores hashed email only; never stores raw email)
  app.post("/v1/enterprise/contact-sales", async (c) => {
    const clientIp = c.req.header("cf-connecting-ip")?.split(",", 1)[0]?.trim() || "local";
    const rl = await consumeRateLimit(c.env.DB, {
      scopeType: "ip",
      scopeId: await sha256Hex(`w7_sales:${clientIp}`),
      defaultRpm: 20,
    });
    if (!rl.allowed) {
      c.header("retry-after", String(rl.retryAfterSeconds));
      return w7Err(c, 429, "RATE_LIMITED", "Too many contact sales submissions. Try again later.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const companyName = typeof body.company_name === "string" ? body.company_name.trim() : "";
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const requestedSeats =
      typeof body.requested_seats === "number" ? body.requested_seats : Number.NaN;
    const regionPreference =
      typeof body.region_preference === "string" && body.region_preference.trim()
        ? body.region_preference.trim().toLowerCase()
        : "auto";
    const notes = typeof body.notes === "string" ? body.notes.trim().slice(0, 2000) : "";
    const rawOrgId =
      typeof body.org_id === "string" && body.org_id.trim() ? body.org_id.trim() : null;

    if (companyName.length < 2 || companyName.length > 120) {
      return w7Err(c, 400, "INVALID_INPUT", "company_name must be 2-120 characters.");
    }
    if (!EMAIL_RE.test(email)) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid email is required.");
    }
    if (!Number.isInteger(requestedSeats) || requestedSeats < 1 || requestedSeats > 100_000) {
      return w7Err(c, 400, "INVALID_INPUT", "requested_seats must be an integer >= 1.");
    }
    if (!W7_REGION_SET.has(regionPreference)) {
      return w7Err(c, 400, "INVALID_INPUT", "Invalid region_preference.");
    }
    let verifiedOrgId: string | null = null;
    if (rawOrgId) {
      if (!isId(rawOrgId, "org")) {
        return w7Err(c, 400, "INVALID_INPUT", "Invalid org_id.");
      }
      const hasCallerAuth = Boolean(c.req.header("authorization") || c.req.header("cookie"));
      const orgExists = await c.env.DB.prepare(
        `SELECT 1 AS ok FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
      )
        .bind(rawOrgId)
        .first<{ ok: number }>();
      if (hasCallerAuth) {
        const authCheck = await resolveHttpPrincipal(
          c.env,
          rawOrgId,
          c.req.header("authorization"),
          c.req.header("x-employee-id"),
          "room.read",
          {
            cookieHeader: c.req.header("cookie"),
            method: c.req.method,
            csrfHeader: c.req.header("x-csrf-token"),
          },
        );
        if (authCheck.decision !== "ALLOW") {
          return w7Err(c, 403, "FORBIDDEN", "Caller is not authorized for the supplied org_id.");
        }
        verifiedOrgId = orgExists ? rawOrgId : null;
      } else if (orgExists) {
        verifiedOrgId = rawOrgId;
      }
      // Unauthenticated callers with unknown org_id store null (no 404 org-existence oracle).
    }

    const leadId = makeId("lead");
    const contactEmailHash = await sha256Hex(email);
    const createdAt = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO w7_enterprise_leads (
         id, org_id, contact_email_hash, company_name, requested_seats, region_preference, notes, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        leadId,
        verifiedOrgId,
        contactEmailHash,
        companyName,
        requestedSeats,
        regionPreference,
        notes,
        createdAt,
      )
      .run();

    return c.json(
      {
        lead_id: leadId,
        org_id: verifiedOrgId,
        company_name: companyName,
        requested_seats: requestedSeats,
        region_preference: regionPreference,
        contact_email_hash: contactEmailHash,
        created_at: createdAt,
      },
      201,
    );
  });

  // =========================================================================
  // W7-6: Internal Admin Commercial Ops
  // =========================================================================

  app.get("/admin/w7/orgs/:orgId", async (c) => {
    const admin = await verifyPlatformAdmin(c);
    if (!admin) return adminDenied();

    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return w7Err(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const org = await c.env.DB.prepare(
      `SELECT id, name, status, created_by_user_id, created_at, updated_at
       FROM organizations WHERE id = ? LIMIT 1`,
    )
      .bind(orgId)
      .first();
    if (!org) {
      return w7Err(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const [subscription, usageMeters, invoices, refundNotes, abuseLock, platformControls] =
      await Promise.all([
        c.env.DB.prepare(`SELECT * FROM w7_billing_subscriptions_v2 WHERE org_id = ? LIMIT 1`)
          .bind(orgId)
          .first(),
        c.env.DB.prepare(
          `SELECT * FROM w7_usage_meters WHERE org_id = ? ORDER BY period_ym DESC LIMIT 6`,
        )
          .bind(orgId)
          .all(),
        c.env.DB.prepare(
          `SELECT * FROM w7_billing_invoices WHERE org_id = ? ORDER BY created_at DESC LIMIT 20`,
        )
          .bind(orgId)
          .all(),
        c.env.DB.prepare(
          `SELECT * FROM w7_admin_manual_refund_notes WHERE org_id = ? ORDER BY created_at DESC LIMIT 20`,
        )
          .bind(orgId)
          .all(),
        c.env.DB.prepare(`SELECT * FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
          .bind(orgId)
          .first(),
        c.env.DB.prepare(`SELECT * FROM platform_org_controls WHERE org_id = ? LIMIT 1`)
          .bind(orgId)
          .first(),
      ]);

    await safePlatformAudit(c.env.DB, orgId, admin.email, "view.w7_org", orgId, "", { orgId });

    c.header("cache-control", "no-store");
    return c.json({
      org,
      subscription: subscription ?? null,
      usage_meters: usageMeters.results ?? [],
      invoices: invoices.results ?? [],
      refund_notes: refundNotes.results ?? [],
      abuse_lock: abuseLock ?? null,
      platform_controls: platformControls ?? null,
    });
  });

  app.post("/admin/w7/orgs/:orgId/refund-notes", async (c) => {
    const admin = await verifyPlatformAdmin(c);
    if (!admin) return adminDenied();

    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return w7Err(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    const org = await c.env.DB.prepare(`SELECT id FROM organizations WHERE id = ? LIMIT 1`)
      .bind(orgId)
      .first<{ id: string }>();
    if (!org) {
      return w7Err(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const invoiceId = typeof body.invoice_id === "string" ? body.invoice_id.trim() : "";
    const dodoRef = typeof body.dodo_reference === "string" ? body.dodo_reference.trim() : "";
    const amountCents = typeof body.amount_cents === "number" ? body.amount_cents : Number.NaN;
    const currency =
      typeof body.currency === "string" && body.currency.trim()
        ? body.currency.trim().toUpperCase()
        : "USD";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";

    if (!invoiceId || invoiceId.length > 128) {
      return w7Err(c, 400, "INVALID_INPUT", "invoice_id is required.");
    }
    if (!dodoRef || dodoRef.length > 128) {
      return w7Err(c, 400, "INVALID_INPUT", "dodo_reference is required.");
    }
    if (!Number.isInteger(amountCents) || amountCents < 0) {
      return w7Err(c, 400, "INVALID_INPUT", "amount_cents must be a non-negative integer.");
    }
    if (!/^[A-Z]{3}$/.test(currency)) {
      return w7Err(c, 400, "INVALID_INPUT", "currency must be a 3-letter ISO code.");
    }
    if (reason.length < 3 || reason.length > 500) {
      return w7Err(c, 400, "INVALID_INPUT", "reason must be 3-500 characters.");
    }

    const invoiceMatch = await c.env.DB.prepare(
      `SELECT id FROM w7_billing_invoices
       WHERE org_id = ? AND (id = ? OR dodo_invoice_id = ?)
       LIMIT 1`,
    )
      .bind(orgId, invoiceId, invoiceId)
      .first<{ id: string }>();
    if (!invoiceMatch) {
      return w7Err(c, 404, "INVOICE_NOT_FOUND", "Invoice was not found in this organization.");
    }

    const idemKey = c.req.header("x-idempotency-key")?.trim();
    const noteId = idemKey
      ? `rfn_${(await sha256Hex(`${orgId}:${idemKey}`)).slice(0, 24)}`
      : makeId("rfn");
    if (idemKey) {
      const existingNote = await c.env.DB.prepare(
        `SELECT id, org_id, invoice_id, dodo_reference, amount_cents, currency, reason, recorded_by, created_at
         FROM w7_admin_manual_refund_notes
         WHERE id = ? AND org_id = ?
         LIMIT 1`,
      )
        .bind(noteId, orgId)
        .first<{
          id: string;
          org_id: string;
          invoice_id: string;
          dodo_reference: string;
          amount_cents: number;
          currency: string;
          reason: string;
          recorded_by: string;
          created_at: string;
        }>();
      if (existingNote) {
        c.header("cache-control", "no-store");
        return c.json({
          execution_mode: "record_only_dodo_manual",
          duplicate: true,
          refund_note: existingNote,
        });
      }
    }
    const createdAt = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO w7_admin_manual_refund_notes (
         id, org_id, invoice_id, dodo_reference, amount_cents, currency, reason, recorded_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        noteId,
        orgId,
        invoiceId,
        dodoRef,
        amountCents,
        currency,
        reason,
        admin.email,
        createdAt,
      )
      .run();

    await Promise.all([
      safePlatformAudit(c.env.DB, orgId, admin.email, "w7.manual_refund_note", invoiceId, reason, {
        noteId,
        dodoRef,
        amountCents,
      }),
      recordSensitiveAuditIfEnabled(c.env, {
        orgId,
        actorType: "system",
        actorId: admin.email,
        category: "billing.event",
        action: "w7.admin.manual_refund_note",
        targetType: "invoice",
        targetId: invoiceId,
        metadata: {
          note_id: noteId,
          dodo_reference: dodoRef,
          amount_cents: amountCents,
          currency,
          execution_mode: "record_only_dodo_manual",
        },
      }),
    ]);

    c.header("cache-control", "no-store");
    return c.json(
      {
        execution_mode: "record_only_dodo_manual",
        refund_note: {
          id: noteId,
          org_id: orgId,
          invoice_id: invoiceId,
          dodo_reference: dodoRef,
          amount_cents: amountCents,
          currency,
          reason,
          recorded_by: admin.email,
          created_at: createdAt,
        },
      },
      201,
    );
  });

  app.post("/admin/w7/orgs/:orgId/abuse-lock", async (c) => {
    const admin = await verifyPlatformAdmin(c);
    if (!admin) return adminDenied();

    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return w7Err(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    const org = await c.env.DB.prepare(`SELECT id FROM organizations WHERE id = ? LIMIT 1`)
      .bind(orgId)
      .first<{ id: string }>();
    if (!org) {
      return w7Err(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const body = await readJsonObj(c);
    if (!body || typeof body.locked !== "boolean") {
      return w7Err(c, 400, "INVALID_INPUT", "locked (boolean) and reason are required.");
    }
    const locked = body.locked;
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (reason.length < 2 || reason.length > 500) {
      return w7Err(c, 400, "INVALID_INPUT", "reason must be 2-500 characters.");
    }

    const nowIso = new Date().toISOString();
    const lockedInt = locked ? 1 : 0;

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at, unlocked_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id) DO UPDATE SET
           locked = excluded.locked,
           reason = excluded.reason,
           locked_by = excluded.locked_by,
           locked_at = CASE WHEN excluded.locked = 1 THEN excluded.locked_at ELSE w7_org_abuse_locks.locked_at END,
           unlocked_at = CASE WHEN excluded.locked = 0 THEN excluded.unlocked_at ELSE NULL END`,
      ).bind(orgId, lockedInt, reason, admin.email, nowIso, locked ? null : nowIso),
      c.env.DB.prepare(
        `INSERT INTO platform_org_controls (org_id, locked, signup, memory, dag)
         VALUES (?, ?, 1, 1, 1)
         ON CONFLICT(org_id) DO UPDATE SET locked = excluded.locked`,
      ).bind(orgId, lockedInt),
    ]);

    try {
      await c.env.ORGANIZATION.getByName(`org:${orgId}`).invalidateControlCache();
    } catch {
      // Best-effort DO control cache invalidation.
    }

    await Promise.all([
      safePlatformAudit(
        c.env.DB,
        orgId,
        admin.email,
        locked ? "w7.abuse_lock" : "w7.abuse_unlock",
        orgId,
        reason,
        { locked },
      ),
      recordSensitiveAuditIfEnabled(c.env, {
        orgId,
        actorType: "system",
        actorId: admin.email,
        category: "role.change",
        action: locked ? "w7.admin.abuse_lock" : "w7.admin.abuse_unlock",
        targetType: "organization",
        targetId: orgId,
        metadata: { locked, reason },
      }),
    ]);

    c.header("cache-control", "no-store");
    return c.json({
      ok: true,
      org_id: orgId,
      locked,
      reason,
      locked_by: admin.email,
      updated_at: nowIso,
    });
  });

  // =========================================================================
  // W7-7: Privacy-First D1 Funnel Analytics
  // =========================================================================

  app.post("/v1/analytics/funnel", async (c) => {
    const clientIp = c.req.header("cf-connecting-ip")?.split(",", 1)[0]?.trim() || "local";
    const rl = await consumeRateLimit(c.env.DB, {
      scopeType: "ip",
      scopeId: await sha256Hex(`w7_funnel:${clientIp}`),
      defaultRpm: 120,
    });
    if (!rl.allowed) {
      c.header("retry-after", String(rl.retryAfterSeconds));
      return w7Err(c, 429, "RATE_LIMITED", "Too many analytics events. Try again later.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    for (const key of Object.keys(body)) {
      if (PII_FORBIDDEN_KEYS.has(key.toLowerCase())) {
        return w7Err(
          c,
          400,
          "PII_FIELDS_FORBIDDEN",
          `PII field '${key}' is not permitted in privacy analytics.`,
        );
      }
    }

    const orgId = typeof body.org_id === "string" ? body.org_id.trim() : "";
    if (!isId(orgId, "org")) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid org_id is required.");
    }
    const orgRow = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId)
      .first<{ ok: number }>();
    if (!orgRow) {
      return w7Err(c, 400, "INVALID_INPUT", "Organization is not active.");
    }
    if (c.req.header("authorization") || c.req.header("cookie")) {
      const principal = await resolveHttpPrincipal(
        c.env,
        orgId,
        c.req.header("authorization"),
        c.req.header("x-employee-id"),
        "room.read",
        {
          cookieHeader: c.req.header("cookie"),
          method: c.req.method,
          csrfHeader: c.req.header("x-csrf-token"),
        },
      );
      if (principal.decision !== "ALLOW") {
        return w7Err(c, 403, "FORBIDDEN", "Not authorized to emit analytics for this org.");
      }
    }
    const stage = typeof body.stage === "string" ? body.stage.trim() : "";
    if (!W7_FUNNEL_STAGE_SET.has(stage)) {
      return w7Err(c, 400, "INVALID_INPUT", "Invalid funnel stage.");
    }
    const locale =
      typeof body.locale === "string" && body.locale.trim()
        ? body.locale.trim().toLowerCase()
        : "en";
    if (!W7_FUNNEL_LOCALES.has(locale)) {
      return w7Err(c, 400, "INVALID_INPUT", "locale must be one of en, vi, ja.");
    }
    const dayBucket =
      typeof body.day_bucket === "string" && body.day_bucket.trim()
        ? body.day_bucket.trim()
        : new Date().toISOString().slice(0, 10);
    if (!DAY_BUCKET_RE.test(dayBucket)) {
      return w7Err(c, 400, "INVALID_INPUT", "day_bucket must be YYYY-MM-DD.");
    }

    const id = makeId("fun");
    const orgIdHash = await sha256Hex(orgId);
    const createdAt = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO w7_product_funnel_events (id, org_id_hash, stage, locale, day_bucket, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, orgIdHash, stage, locale, dayBucket, createdAt)
      .run();

    return c.json(
      {
        ok: true,
        id,
        org_id_hash: orgIdHash,
        stage,
        locale,
        day_bucket: dayBucket,
        created_at: createdAt,
      },
      201,
    );
  });

  app.get("/admin/w7/analytics/funnel", async (c) => {
    const admin = await verifyPlatformAdmin(c);
    if (!admin) return adminDenied();

    const localeFilter = c.req.query("locale")?.trim().toLowerCase();
    const fromDay = c.req.query("from_day")?.trim();
    const toDay = c.req.query("to_day")?.trim();

    if (localeFilter && !W7_FUNNEL_LOCALES.has(localeFilter)) {
      return w7Err(c, 400, "INVALID_INPUT", "Invalid locale filter.");
    }
    if (fromDay && !DAY_BUCKET_RE.test(fromDay)) {
      return w7Err(c, 400, "INVALID_INPUT", "from_day must be YYYY-MM-DD.");
    }
    if (toDay && !DAY_BUCKET_RE.test(toDay)) {
      return w7Err(c, 400, "INVALID_INPUT", "to_day must be YYYY-MM-DD.");
    }

    const conditions: string[] = [];
    const params: string[] = [];
    if (localeFilter) {
      conditions.push("locale = ?");
      params.push(localeFilter);
    }
    if (fromDay) {
      conditions.push("day_bucket >= ?");
      params.push(fromDay);
    }
    if (toDay) {
      conditions.push("day_bucket <= ?");
      params.push(toDay);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const [stageRows, localeRows] = await Promise.all([
      c.env.DB.prepare(
        `SELECT stage, COUNT(*) AS event_count, COUNT(DISTINCT org_id_hash) AS unique_orgs
         FROM w7_product_funnel_events
         ${whereClause}
         GROUP BY stage`,
      )
        .bind(...params)
        .all<{ stage: string; event_count: number; unique_orgs: number }>(),
      c.env.DB.prepare(
        `SELECT locale, COUNT(*) AS event_count, COUNT(DISTINCT org_id_hash) AS unique_orgs
         FROM w7_product_funnel_events
         ${whereClause}
         GROUP BY locale`,
      )
        .bind(...params)
        .all<{ locale: string; event_count: number; unique_orgs: number }>(),
    ]);

    const byStage = new Map<string, { events: number; unique_orgs: number }>();
    for (const row of stageRows.results ?? []) {
      byStage.set(row.stage, {
        events: Number(row.event_count ?? 0),
        unique_orgs: Number(row.unique_orgs ?? 0),
      });
    }

    const signupOrgs = byStage.get("signup")?.unique_orgs ?? 0;
    let prevOrgs = 0;
    let totalEvents = 0;

    const countsByStage: Record<string, { events: number; unique_orgs: number }> = {};
    const stages = W7_FUNNEL_STAGES.map((stage, idx) => {
      const counts = byStage.get(stage) ?? { events: 0, unique_orgs: 0 };
      totalEvents += counts.events;
      countsByStage[stage] = counts;

      const conversionFromPrevPct =
        idx === 0
          ? counts.unique_orgs > 0
            ? 100
            : 0
          : prevOrgs > 0
            ? Math.round((counts.unique_orgs / prevOrgs) * 10000) / 100
            : 0;
      const conversionFromSignupPct =
        signupOrgs > 0 ? Math.round((counts.unique_orgs / signupOrgs) * 10000) / 100 : 0;

      prevOrgs = counts.unique_orgs;
      return {
        stage,
        events: counts.events,
        unique_orgs: counts.unique_orgs,
        conversion_from_prev_pct: conversionFromPrevPct,
        conversion_from_signup_pct: conversionFromSignupPct,
      };
    });

    c.header("cache-control", "no-store");
    return c.json({
      total_events: totalEvents,
      stages,
      counts_by_stage: countsByStage,
      by_locale: localeRows.results ?? [],
    });
  });

  // =========================================================================
  // W7-8: Referrals & Affiliates (recorded_only)
  // =========================================================================

  app.get("/orgs/:orgId/referrals", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin", "member"] });
    if (!auth.ok) return auth.response;

    const [codesRes, attributionsRes, referredBy] = await Promise.all([
      c.env.DB.prepare(
        `SELECT code, owner_org_id, owner_user_id, kind, status, created_at
         FROM w7_referral_codes
         WHERE owner_org_id = ?
         ORDER BY created_at DESC`,
      )
        .bind(auth.actor.orgId)
        .all(),
      c.env.DB.prepare(
        `SELECT a.id, a.code, a.referred_org_id, a.stage, a.reward_note, a.payout_status, a.created_at, a.updated_at
         FROM w7_referral_attributions a
         JOIN w7_referral_codes c ON c.code = a.code
         WHERE c.owner_org_id = ?
         ORDER BY a.created_at DESC`,
      )
        .bind(auth.actor.orgId)
        .all(),
      c.env.DB.prepare(
        `SELECT id, code, referred_org_id, stage, reward_note, payout_status, created_at, updated_at
         FROM w7_referral_attributions
         WHERE referred_org_id = ?
         LIMIT 1`,
      )
        .bind(auth.actor.orgId)
        .first(),
    ]);

    return c.json({
      org_id: auth.actor.orgId,
      payout_mode: "recorded_only",
      codes: codesRes.results ?? [],
      attributions: attributionsRes.results ?? [],
      referred_by: referredBy ?? null,
    });
  });

  app.post("/orgs/:orgId/referrals/code", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin", "member"] });
    if (!auth.ok) return auth.response;

    const body = (await readJsonObj(c)) ?? {};
    const kind =
      typeof body.kind === "string" && body.kind.trim()
        ? body.kind.trim().toLowerCase()
        : "referral";
    if (kind !== "referral" && kind !== "affiliate") {
      return w7Err(c, 400, "INVALID_INPUT", "kind must be 'referral' or 'affiliate'.");
    }

    const customCode =
      typeof body.code === "string" && body.code.trim() ? body.code.trim().toUpperCase() : null;
    const code = customCode ?? `KMR-${randomHex(4).toUpperCase()}`;
    if (!REFERRAL_CODE_RE.test(code)) {
      return w7Err(
        c,
        400,
        "INVALID_INPUT",
        "code must be 4-32 uppercase alphanumeric, hyphen, or underscore characters.",
      );
    }

    const createdAt = new Date().toISOString();
    try {
      await c.env.DB.prepare(
        `INSERT INTO w7_referral_codes (code, owner_org_id, owner_user_id, kind, status, created_at)
         VALUES (?, ?, ?, ?, 'active', ?)`,
      )
        .bind(code, auth.actor.orgId, auth.actor.userId, kind, createdAt)
        .run();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("UNIQUE constraint failed")) {
        return w7Err(c, 409, "CODE_EXISTS", "Referral code already exists.");
      }
      throw error;
    }

    return c.json(
      {
        code: {
          code,
          owner_org_id: auth.actor.orgId,
          owner_user_id: auth.actor.userId,
          kind,
          status: "active",
          created_at: createdAt,
        },
        payout_status: "recorded_only",
      },
      201,
    );
  });

  app.post("/orgs/:orgId/referrals/attribute", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin", "member"] });
    if (!auth.ok) return auth.response;

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
    if (!REFERRAL_CODE_RE.test(code)) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid referral code is required.");
    }
    const requestedStage =
      typeof body.stage === "string" && body.stage.trim()
        ? body.stage.trim().toLowerCase()
        : "signed_up";
    if (
      requestedStage !== "signed_up" &&
      requestedStage !== "activated" &&
      requestedStage !== "paid"
    ) {
      return w7Err(c, 400, "INVALID_INPUT", "stage must be signed_up, activated, or paid.");
    }
    const rewardNote =
      typeof body.reward_note === "string" ? body.reward_note.trim().slice(0, 256) : "";

    const codeRow = await c.env.DB.prepare(
      `SELECT code, owner_org_id, owner_user_id, kind, status FROM w7_referral_codes WHERE code = ? LIMIT 1`,
    )
      .bind(code)
      .first<{
        code: string;
        owner_org_id: string;
        owner_user_id: string;
        kind: string;
        status: string;
      }>();

    if (!codeRow || codeRow.status !== "active") {
      return w7Err(c, 404, "REFERRAL_CODE_NOT_FOUND", "Active referral code was not found.");
    }

    if (codeRow.owner_org_id === auth.actor.orgId || codeRow.owner_user_id === auth.actor.userId) {
      return w7Err(
        c,
        409,
        "SELF_REFERRAL_FORBIDDEN",
        "Organizations and owners cannot attribute their own referral code.",
      );
    }

    // Derive verified conversion stage server-side instead of trusting caller-supplied payment assertions.
    let stage: "signed_up" | "activated" | "paid" = "signed_up";
    if (requestedStage === "paid") {
      const paidSub = await c.env.DB.prepare(
        `SELECT 1 AS ok FROM w7_billing_subscriptions_v2 s
         WHERE s.org_id = ? AND s.status = 'active'
           AND EXISTS (
             SELECT 1 FROM w7_billing_invoices i
             WHERE i.org_id = s.org_id AND i.status = 'paid' AND i.amount_cents > 0
           )
         LIMIT 1`,
      )
        .bind(auth.actor.orgId)
        .first<{ ok: number }>();
      if (paidSub) stage = "paid";
    }
    if (stage === "signed_up" && (requestedStage === "activated" || requestedStage === "paid")) {
      const activeSignal = await c.env.DB.prepare(
        `SELECT (
           (SELECT COUNT(*) FROM rooms WHERE org_id = ? AND status = 'active') +
           (SELECT COUNT(*) FROM w4_pack_installations WHERE org_id = ? AND status = 'active')
         ) AS n`,
      )
        .bind(auth.actor.orgId, auth.actor.orgId)
        .first<{ n: number }>();
      if (Number(activeSignal?.n ?? 0) > 0) stage = "activated";
    }

    const attrId = makeId("ref");
    const nowIso = new Date().toISOString();

    try {
      await c.env.DB.prepare(
        `INSERT INTO w7_referral_attributions (
           id, code, referred_org_id, stage, reward_note, payout_status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'recorded_only', ?, ?)`,
      )
        .bind(attrId, code, auth.actor.orgId, stage, rewardNote, nowIso, nowIso)
        .run();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("UNIQUE constraint failed")) {
        return w7Err(
          c,
          409,
          "ALREADY_ATTRIBUTED",
          "Organization already has a referral attribution.",
        );
      }
      throw error;
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "billing.event",
      action: "w7.referral.attribute",
      targetType: "referral_code",
      targetId: code,
      metadata: {
        attribution_id: attrId,
        owner_org_id: codeRow.owner_org_id,
        stage,
        payout_status: "recorded_only",
      },
    });

    return c.json(
      {
        attribution: {
          id: attrId,
          code,
          owner_org_id: codeRow.owner_org_id,
          referred_org_id: auth.actor.orgId,
          stage,
          reward_note: rewardNote,
          payout_status: "recorded_only",
          created_at: nowIso,
          updated_at: nowIso,
        },
      },
      201,
    );
  });
}
