import { isId, sameSecret } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  MAX_PACK_JSON_BYTES,
  industryPackSchema,
  type IndustryPackManifest,
} from "../../../packages/schemas/src/pack-schema";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { verifyPlatformAdmin } from "./platform-admin";
import { readJsonObj } from "./push-queue";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import * as w7TeamEnterpriseGrowth from "./w7-team-enterprise-growth";
import {
  enforceW7RoomRbacIfEnabled,
  resolveW7HumanRole,
  type W7HumanRole,
} from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
export type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

const LISTING_ID_RE = /^[a-z]+_[0-9a-f]{32}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,60}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

function sanitizeText(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      continue;
    }
    out += raw[i];
  }
  return out.trim();
}

const sanitizedString = (min: number, max: number) =>
  z.string().transform(sanitizeText).pipe(z.string().min(min).max(max));

const sanitizedOptionalMax = (max: number) =>
  z.string().transform(sanitizeText).pipe(z.string().max(max)).optional();

const agentManifestSchema = z.object({
  role: sanitizedString(1, 80).optional(),
  instructions: sanitizedString(5, 4000),
  recommended_clients: z.array(sanitizedString(1, 64)).max(20).optional(),
  tools: z.array(sanitizedString(1, 80)).max(30).optional(),
  capabilities: z.array(sanitizedString(1, 80)).max(30).optional(),
});

const submitListingSchema = z.object({
  slug: z.string().trim().regex(SLUG_RE, "Slug must be 3-61 lowercase alphanumeric/hyphen chars."),
  kind: z.enum(["agent", "pack"]),
  name: sanitizedString(2, 80),
  summary: sanitizedString(10, 400),
  version: z.string().trim().regex(SEMVER_RE, "Version must be semver (e.g. 1.0.0)."),
  manifest: z.record(z.unknown()),
  price_cents: z.number().int().min(0).max(10_000_000).optional(),
  revshare_bps: z.number().int().min(0).max(10_000).optional(),
});

const moderateListingSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  note: sanitizedOptionalMax(500),
});

const reviewListingSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: sanitizedOptionalMax(2000),
});

const installListingSchema = z.object({
  room_id: z.string().trim().min(1).optional(),
});

interface ListingRow {
  id: string;
  publisher_org_id: string;
  publisher_user_id: string;
  slug: string;
  kind: "agent" | "pack";
  name: string;
  summary: string;
  version: string;
  manifest_json: string;
  moderation_status: "pending" | "approved" | "rejected";
  moderation_note: string | null;
  moderated_by: string | null;
  price_cents: number;
  revshare_bps: number;
  install_count: number;
  rating_avg: number;
  rating_count: number;
  created_at: string;
  updated_at: string;
}

interface ReviewRow {
  id: string;
  listing_id: string;
  reviewer_org_id: string;
  reviewer_user_id: string;
  rating: number;
  comment: string;
  created_at: string;
  updated_at: string;
}

interface InstallRow {
  id: string;
  listing_id: string;
  org_id: string;
  room_id: string | null;
  installed_by: string;
  charged_cents: number;
  revshare_ledger_json: string;
  status: "active" | "uninstalled";
  installed_at: string;
}

interface MarketplaceActor {
  orgId: string;
  actorType: "human" | "employee";
  actorId: string;
  roles: string[];
  isOrgOwnerOrAdmin: boolean;
  w7Role?: W7HumanRole | null;
  w7RoomScope?: string[];
}

function makeMktId(prefix: string): string {
  return `${prefix}_${randomHex(16)}`;
}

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

function mktErr(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409,
  code: string,
  message: string,
  details?: unknown,
): Response {
  return c.json(
    {
      error: {
        code,
        message,
        ...(details !== undefined ? { details } : {}),
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function resolveDefaultRevshareBps(env: Env): number {
  const raw = (env as Env & { MARKETPLACE_DEFAULT_REVSHARE_BPS?: string })
    .MARKETPLACE_DEFAULT_REVSHARE_BPS;
  if (!raw) return 2000;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 10_000 ? n : 2000;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to empty object if stored JSON is malformed.
  }
  return {};
}

function serializeListing(row: ListingRow, revshareEnabled: boolean) {
  return {
    id: row.id,
    publisher_org_id: row.publisher_org_id,
    publisher_user_id: row.publisher_user_id,
    slug: row.slug,
    kind: row.kind,
    name: row.name,
    summary: row.summary,
    version: row.version,
    manifest: parseJsonObject(row.manifest_json),
    moderation_status: row.moderation_status,
    moderation_note: row.moderation_note,
    moderated_by: row.moderated_by,
    price_cents: row.price_cents,
    ...(revshareEnabled ? { revshare_bps: row.revshare_bps } : {}),
    install_count: row.install_count,
    rating_avg: row.rating_avg,
    rating_count: row.rating_count,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serializeInstall(row: InstallRow, revshareEnabled: boolean) {
  return {
    id: row.id,
    listing_id: row.listing_id,
    org_id: row.org_id,
    room_id: row.room_id,
    installed_by: row.installed_by,
    charged_cents: row.charged_cents,
    ...(revshareEnabled ? { revshare_ledger: parseJsonObject(row.revshare_ledger_json) } : {}),
    status: row.status,
    installed_at: row.installed_at,
  };
}

async function resolveMarketplaceActor(
  c: Ctx,
  requiredPermission: string,
  options: { requireHuman?: boolean } = {},
): Promise<MarketplaceActor | Response> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return mktErr(c, 404, "NOT_FOUND", "Organization was not found.");
  }

  const auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    requiredPermission,
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (auth.decision !== "ALLOW" || !auth.actorType || !auth.actorId) {
    if (auth.reason === "TENANT_BOUNDARY") {
      return mktErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    if (auth.reason === "SESSION_INVALID" || auth.reason === "SESSION_EXPIRED") {
      return mktErr(c, 401, "SESSION_INVALID", "Authentication failed.");
    }
    return mktErr(c, 403, "FORBIDDEN", "Permission denied.");
  }

  if (options.requireHuman && auth.actorType !== "human") {
    return mktErr(c, 403, "FORBIDDEN", "Human member authentication is required.");
  }

  const orgRow = await c.env.DB.prepare(
    `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
  )
    .bind(orgId)
    .first<{ created_by_user_id: string }>();
  if (!orgRow) {
    return mktErr(c, 404, "NOT_FOUND", "Organization was not found.");
  }

  let roles: string[] = [];
  let isOrgOwnerOrAdmin = false;
  let resolvedW7Role: W7HumanRole | null = null;
  let resolvedW7RoomScope: string[] | undefined;

  if (auth.actorType === "human") {
    const isPrimaryOwner = orgRow.created_by_user_id === auth.actorId;
    const member = await c.env.DB.prepare(
      `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(orgId, auth.actorId)
      .first<{ role: string; status: string }>();
    if (!isPrimaryOwner && (!member || member.status !== "active")) {
      return mktErr(c, 403, "FORBIDDEN", "Actor is not an active member of this organization.");
    }
    const described = await c.env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
      orgId,
      actorType: "human",
      actorId: auth.actorId,
    });
    if (described.decision !== "ALLOW") {
      return mktErr(c, 403, "FORBIDDEN", "Permission denied.");
    }
    roles = described.roles;
    isOrgOwnerOrAdmin = isPrimaryOwner || roles.includes("owner") || roles.includes("admin");
    if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
      const w7Role = await resolveW7HumanRole(c.env, orgId, auth.actorId);
      if (!w7Role.active || !w7Role.role || w7Role.role === "billing") {
        return mktErr(
          c,
          403,
          w7Role.role === "billing" ? "BILLING_ROLE_RESTRICTED" : "NO_PERMISSION",
          "W7 role policy forbids marketplace access.",
        );
      }
      if (w7Role.role === "guest" && requiredPermission !== "room.read") {
        return mktErr(
          c,
          403,
          "NO_PERMISSION",
          "Guest role cannot publish, moderate, review, or install marketplace listings.",
        );
      }
      resolvedW7Role = w7Role.role;
      resolvedW7RoomScope = w7Role.roomScope;
      isOrgOwnerOrAdmin = w7Role.role === "owner" || w7Role.role === "admin";
    }
  } else {
    const emp = await c.env.DB.prepare(
      `SELECT status FROM employees WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId, auth.actorId)
      .first<{ status: string }>();
    if (!emp) {
      return mktErr(c, 403, "FORBIDDEN", "Employee is inactive.");
    }
  }

  const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    action: requiredPermission,
    resourceType: "organization",
    resourceId: orgId,
  });
  if (permission.decision !== "ALLOW") {
    if (permission.reason === "TENANT_BOUNDARY") {
      return mktErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    return mktErr(c, 403, "FORBIDDEN", "Permission denied.");
  }

  return {
    orgId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    roles,
    isOrgOwnerOrAdmin,
    ...(resolvedW7Role ? { w7Role: resolvedW7Role, w7RoomScope: resolvedW7RoomScope } : {}),
  };
}

function isAllowlistedModeratorToken(c: Ctx): boolean {
  const configured = (c.env as Env & { MARKETPLACE_MODERATOR_TOKEN?: string })
    .MARKETPLACE_MODERATOR_TOKEN;
  if (!configured || configured.length < 16) return false;
  const supplied = c.req.header("x-marketplace-moderator-token")?.trim() ?? "";
  if (!supplied) return false;
  return sameSecret(configured, supplied);
}

function isAllowlistedModeratorUser(env: Env, userId: string): boolean {
  const raw = (env as Env & { MARKETPLACE_MODERATOR_USER_IDS?: string })
    .MARKETPLACE_MODERATOR_USER_IDS;
  if (!raw) return false;
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .includes(userId);
}

async function isModerator(c: Ctx, actor?: MarketplaceActor): Promise<boolean> {
  if (isAllowlistedModeratorToken(c)) {
    return true;
  }
  const platformAdmin = await verifyPlatformAdmin(c);
  if (platformAdmin) {
    return true;
  }
  if (actor?.actorType === "human" && isAllowlistedModeratorUser(c.env, actor.actorId)) {
    return true;
  }
  return false;
}

async function verifyMarketplaceRoomAccess(
  c: Ctx,
  actor: MarketplaceActor,
  roomId: string,
  mode: "read" | "install",
): Promise<Response | string> {
  if (!isId(roomId, "room")) {
    return mktErr(
      c,
      mode === "install" ? 404 : 400,
      mode === "install" ? "NOT_FOUND" : "INVALID_INPUT",
      mode === "install" ? "Room was not found." : "room_id must be a valid room identifier.",
    );
  }

  const row = await c.env.DB.prepare(
    `SELECT r.id,
            o.created_by_user_id AS primary_owner_id,
            rr.role AS room_role,
            EXISTS(
              SELECT 1 FROM room_memberships m
              WHERE m.org_id = r.org_id AND m.room_id = r.id
                AND m.employee_id = ? AND m.status = 'active'
            ) AS employee_joined,
            (
              SELECT h.role FROM organization_human_memberships h
              WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
              LIMIT 1
            ) AS human_org_role
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     LEFT JOIN room_roles rr
       ON rr.org_id = r.org_id AND rr.room_id = r.id
      AND rr.actor_type = ? AND rr.actor_id = ?
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'
     LIMIT 1`,
  )
    .bind(actor.actorId, actor.actorId, actor.actorType, actor.actorId, actor.orgId, roomId)
    .first<{
      id: string;
      primary_owner_id: string;
      room_role: string | null;
      employee_joined: number;
      human_org_role: string | null;
    }>();

  if (!row) {
    return mktErr(c, 404, "NOT_FOUND", "Room was not found.");
  }

  if (actor.actorType === "employee") {
    if (mode === "install" || !row.employee_joined) {
      return mktErr(c, 403, "FORBIDDEN", "Actor does not have access to this room.");
    }
    return row.id;
  }

  if (actor.actorId !== "platform_moderator") {
    const w7Rbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      actor.orgId,
      actor.actorId,
      roomId,
      mode === "install" ? "room.admin" : "room.read",
    );
    if (!w7Rbac.allow) {
      return mktErr(c, 403, w7Rbac.reason, "W7 role policy forbids access to this room.");
    }
    if (mode === "read" && actor.w7Role === "guest" && (actor.w7RoomScope ?? []).includes(roomId)) {
      return row.id;
    }
  }

  const isOrgOwner =
    actor.actorId === row.primary_owner_id ||
    row.human_org_role === "owner" ||
    actor.roles.includes("owner");
  if (isOrgOwner) {
    return row.id;
  }

  const hasValidHumanRoomRole = Boolean(
    row.human_org_role &&
    (row.room_role === "owner" || row.room_role === "approver" || row.room_role === "member"),
  );
  if (!hasValidHumanRoomRole) {
    return mktErr(c, 403, "FORBIDDEN", "Actor does not have access to this room.");
  }
  return row.id;
}

/** Registers Wave W5-4 Community Marketplace routes. */
export function registerW5MarketplaceRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("W5_MARKETPLACE_ENABLED");
  app.use("/orgs/:orgId/marketplace", flag);
  app.use("/orgs/:orgId/marketplace/*", flag);

  app.get("/orgs/:orgId/marketplace/listings", async (c) => {
    const orgIdParam = c.req.param("orgId");
    if (!isId(orgIdParam, "org")) {
      return mktErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    let actor: MarketplaceActor;
    const hasOrgAuth = Boolean(
      c.req.header("authorization")?.trim() || c.req.header("cookie")?.trim(),
    );
    if (!hasOrgAuth && (isAllowlistedModeratorToken(c) || (await verifyPlatformAdmin(c)))) {
      const orgExists = await c.env.DB.prepare(
        `SELECT id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
      )
        .bind(orgIdParam)
        .first<{ id: string }>();
      if (!orgExists) {
        return mktErr(c, 404, "NOT_FOUND", "Organization was not found.");
      }
      actor = {
        orgId: orgIdParam,
        actorType: "human",
        actorId: "platform_moderator",
        roles: [],
        isOrgOwnerOrAdmin: false,
      };
    } else {
      const resolved = await resolveMarketplaceActor(c, "room.read");
      if (resolved instanceof Response) return resolved;
      actor = resolved;
    }

    const canModerate = await isModerator(c, actor);

    const kind = c.req.query("kind")?.trim();
    if (kind && kind !== "agent" && kind !== "pack") {
      return mktErr(c, 400, "INVALID_INPUT", "kind must be 'agent' or 'pack'.");
    }

    const status = c.req.query("status")?.trim();
    if (status && status !== "pending" && status !== "approved" && status !== "rejected") {
      return mktErr(c, 400, "INVALID_INPUT", "status must be pending, approved, or rejected.");
    }

    const rawRoomId = c.req.query("room_id")?.trim();
    let targetRoomId: string | null = null;
    if (rawRoomId) {
      const verifiedRoom = await verifyMarketplaceRoomAccess(c, actor, rawRoomId, "read");
      if (verifiedRoom instanceof Response) return verifiedRoom;
      targetRoomId = verifiedRoom;
    }

    const q = c.req.query("q")?.trim().toLowerCase() ?? "";
    const revshareEnabled = isUltraFlagEnabled(c.env, "MARKETPLACE_REVSHARE_ENABLED");

    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (status === "approved") {
      clauses.push(`moderation_status = 'approved'`);
    } else if (status === "pending" || status === "rejected") {
      if (canModerate) {
        clauses.push(`moderation_status = ?`);
        params.push(status);
      } else {
        // Private drafts (pending/rejected) are strictly scoped to the publisher organization.
        clauses.push(`moderation_status = ? AND publisher_org_id = ?`);
        params.push(status, actor.orgId);
      }
    } else if (canModerate) {
      clauses.push(`(moderation_status IN ('approved', 'pending') OR publisher_org_id = ?)`);
      params.push(actor.orgId);
    } else {
      clauses.push(`(moderation_status = 'approved' OR publisher_org_id = ?)`);
      params.push(actor.orgId);
    }

    if (!revshareEnabled) {
      clauses.push(`price_cents = 0`);
    }

    if (kind) {
      clauses.push(`kind = ?`);
      params.push(kind);
    }

    if (q) {
      const pattern = `%${escapeLikePattern(q.slice(0, 100))}%`;
      clauses.push(
        `(LOWER(name) LIKE ? ESCAPE '\\' OR LOWER(summary) LIKE ? ESCAPE '\\' OR LOWER(slug) LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern);
    }

    const sql = `SELECT id, publisher_org_id, publisher_user_id, slug, kind, name, summary, version,
                        manifest_json, moderation_status, moderation_note, moderated_by,
                        price_cents, revshare_bps, install_count, rating_avg, rating_count,
                        created_at, updated_at
                 FROM w5_marketplace_listings
                 WHERE ${clauses.join(" AND ")}
                 ORDER BY install_count DESC, updated_at DESC
                 LIMIT 100`;

    const [rows, installRows] = await Promise.all([
      c.env.DB.prepare(sql)
        .bind(...params)
        .all<ListingRow>(),
      c.env.DB.prepare(
        `SELECT listing_id
         FROM w5_marketplace_installs
         WHERE org_id = ? AND COALESCE(room_id, '') = ? AND status = 'active'
         ORDER BY installed_at DESC`,
      )
        .bind(actor.orgId, targetRoomId ?? "")
        .all<{ listing_id: string }>(),
    ]);

    const installedListingIds = [...new Set(installRows.results.map((r) => r.listing_id))];
    const installedSet = new Set(installedListingIds);

    return c.json({
      ok: true,
      can_moderate: canModerate,
      installed_listing_ids: installedListingIds,
      listings: rows.results.map((row) => ({
        ...serializeListing(row, revshareEnabled),
        ...(targetRoomId ? { installed: installedSet.has(row.id) } : {}),
      })),
    });
  });

  app.get("/orgs/:orgId/marketplace/installs", async (c) => {
    const actor = await resolveMarketplaceActor(c, "room.read");
    if (actor instanceof Response) return actor;

    const rawRoomId = c.req.query("room_id")?.trim();
    const revshareEnabled = isUltraFlagEnabled(c.env, "MARKETPLACE_REVSHARE_ENABLED");

    let rows: { results: InstallRow[] };
    if (rawRoomId) {
      const verifiedRoom = await verifyMarketplaceRoomAccess(c, actor, rawRoomId, "read");
      if (verifiedRoom instanceof Response) return verifiedRoom;
      rows = await c.env.DB.prepare(
        `SELECT id, listing_id, org_id, room_id, installed_by, charged_cents, revshare_ledger_json, status, installed_at
         FROM w5_marketplace_installs
         WHERE org_id = ? AND room_id = ? AND status = 'active'
         ORDER BY installed_at DESC
         LIMIT 100`,
      )
        .bind(actor.orgId, verifiedRoom)
        .all<InstallRow>();
    } else if (actor.w7Role === "guest") {
      const scopedRooms = [...new Set(actor.w7RoomScope ?? [])];
      if (scopedRooms.length === 0) {
        rows = { results: [] };
      } else {
        const placeholders = scopedRooms.map(() => "?").join(", ");
        rows = await c.env.DB.prepare(
          `SELECT id, listing_id, org_id, room_id, installed_by, charged_cents, revshare_ledger_json, status, installed_at
           FROM w5_marketplace_installs
           WHERE org_id = ? AND room_id IN (${placeholders}) AND status = 'active'
           ORDER BY installed_at DESC
           LIMIT 100`,
        )
          .bind(actor.orgId, ...scopedRooms)
          .all<InstallRow>();
      }
    } else if (actor.isOrgOwnerOrAdmin) {
      rows = await c.env.DB.prepare(
        `SELECT id, listing_id, org_id, room_id, installed_by, charged_cents, revshare_ledger_json, status, installed_at
         FROM w5_marketplace_installs
         WHERE org_id = ? AND status = 'active'
         ORDER BY installed_at DESC
         LIMIT 100`,
      )
        .bind(actor.orgId)
        .all<InstallRow>();
    } else {
      rows = await c.env.DB.prepare(
        `SELECT i.id, i.listing_id, i.org_id, i.room_id, i.installed_by, i.charged_cents,
                i.revshare_ledger_json, i.status, i.installed_at
         FROM w5_marketplace_installs i
         WHERE i.org_id = ? AND i.status = 'active'
           AND (
             i.room_id IS NULL
             OR (? = 'employee' AND EXISTS (
               SELECT 1 FROM room_memberships m
               WHERE m.org_id = i.org_id AND m.room_id = i.room_id
                 AND m.employee_id = ? AND m.status = 'active'
             ))
             OR (? = 'human' AND EXISTS (
               SELECT 1 FROM room_roles rr
               WHERE rr.org_id = i.org_id AND rr.room_id = i.room_id
                 AND rr.actor_type = 'human' AND rr.actor_id = ?
             ))
           )
         ORDER BY i.installed_at DESC
         LIMIT 100`,
      )
        .bind(actor.orgId, actor.actorType, actor.actorId, actor.actorType, actor.actorId)
        .all<InstallRow>();
    }

    const installedListingIds = [...new Set(rows.results.map((r) => r.listing_id))];
    return c.json({
      ok: true,
      installed_listing_ids: installedListingIds,
      installs: rows.results.map((row) => serializeInstall(row, revshareEnabled)),
    });
  });

  app.post("/orgs/:orgId/marketplace/listings", async (c) => {
    const actor = await resolveMarketplaceActor(c, "task.create", { requireHuman: true });
    if (actor instanceof Response) return actor;
    if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
      return mktErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const rawBody = await readJsonObj(c);
    if (!rawBody) {
      return mktErr(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const parsed = submitListingSchema.safeParse(rawBody);
    if (!parsed.success) {
      return mktErr(
        c,
        400,
        "INVALID_INPUT",
        parsed.error.issues[0]?.message ?? "Invalid listing payload.",
        parsed.error.issues,
      );
    }

    const revshareEnabled = isUltraFlagEnabled(c.env, "MARKETPLACE_REVSHARE_ENABLED");
    const priceCents = parsed.data.price_cents ?? 0;
    if (!revshareEnabled && priceCents > 0) {
      return mktErr(
        c,
        409,
        "PAID_LISTINGS_DISABLED",
        "Paid marketplace listings are disabled; price_cents must be 0.",
      );
    }

    const manifestJson = JSON.stringify(parsed.data.manifest);
    if (manifestJson.length > MAX_PACK_JSON_BYTES) {
      return mktErr(
        c,
        400,
        "INVALID_INPUT",
        `Manifest JSON exceeds ${MAX_PACK_JSON_BYTES} byte limit.`,
      );
    }

    let normalizedManifest: Record<string, unknown>;
    if (parsed.data.kind === "pack") {
      const packCheck = industryPackSchema.safeParse(parsed.data.manifest);
      if (!packCheck.success) {
        return mktErr(
          c,
          400,
          "INVALID_PACK_MANIFEST",
          packCheck.error.issues[0]?.message ?? "Invalid pack manifest.",
          packCheck.error.issues,
        );
      }
      normalizedManifest = packCheck.data as unknown as Record<string, unknown>;
    } else {
      const agentCheck = agentManifestSchema.safeParse(parsed.data.manifest);
      if (!agentCheck.success) {
        return mktErr(
          c,
          400,
          "INVALID_AGENT_MANIFEST",
          agentCheck.error.issues[0]?.message ?? "Invalid agent manifest.",
          agentCheck.error.issues,
        );
      }
      normalizedManifest = agentCheck.data as unknown as Record<string, unknown>;
    }

    const existingSlug = await c.env.DB.prepare(
      `SELECT id FROM w5_marketplace_listings WHERE slug = ? LIMIT 1`,
    )
      .bind(parsed.data.slug)
      .first<{ id: string }>();
    if (existingSlug) {
      return mktErr(
        c,
        409,
        "SLUG_CONFLICT",
        "A marketplace listing with this slug already exists.",
      );
    }

    const revshareBps = revshareEnabled
      ? (parsed.data.revshare_bps ?? resolveDefaultRevshareBps(c.env))
      : 0;

    const id = makeMktId("mktl");
    const now = new Date().toISOString();
    const row: ListingRow = {
      id,
      publisher_org_id: actor.orgId,
      publisher_user_id: actor.actorId,
      slug: parsed.data.slug,
      kind: parsed.data.kind,
      name: sanitizeText(parsed.data.name),
      summary: sanitizeText(parsed.data.summary),
      version: parsed.data.version,
      manifest_json: JSON.stringify(normalizedManifest),
      moderation_status: "pending",
      moderation_note: null,
      moderated_by: null,
      price_cents: priceCents,
      revshare_bps: revshareBps,
      install_count: 0,
      rating_avg: 0,
      rating_count: 0,
      created_at: now,
      updated_at: now,
    };

    await c.env.DB.prepare(
      `INSERT INTO w5_marketplace_listings (
         id, publisher_org_id, publisher_user_id, slug, kind, name, summary, version,
         manifest_json, moderation_status, moderation_note, moderated_by,
         price_cents, revshare_bps, install_count, rating_avg, rating_count,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, 0, 0, 0, ?, ?)`,
    )
      .bind(
        row.id,
        row.publisher_org_id,
        row.publisher_user_id,
        row.slug,
        row.kind,
        row.name,
        row.summary,
        row.version,
        row.manifest_json,
        row.price_cents,
        row.revshare_bps,
        row.created_at,
        row.updated_at,
      )
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: "w5.marketplace.listing_submitted",
      targetType: "w5_marketplace_listing",
      targetId: row.id,
      metadata: { slug: row.slug, kind: row.kind, version: row.version },
    });

    return c.json(
      {
        ok: true,
        listing: serializeListing(row, revshareEnabled),
      },
      201,
    );
  });

  app.post("/orgs/:orgId/marketplace/listings/:listingId/moderate", async (c) => {
    const orgId = c.req.param("orgId");
    const listingId = c.req.param("listingId");
    if (!isId(orgId, "org") || !LISTING_ID_RE.test(listingId)) {
      return mktErr(c, 404, "NOT_FOUND", "Listing was not found.");
    }

    const platformAdmin = await verifyPlatformAdmin(c);
    const tokenMod = isAllowlistedModeratorToken(c);

    let isPlatformModerator = Boolean(platformAdmin || tokenMod);
    let moderatorActorId = platformAdmin?.email ?? (tokenMod ? "platform_moderator_token" : "");
    let callerOrgId = orgId;

    if (!isPlatformModerator) {
      const actor = await resolveMarketplaceActor(c, "runtime.bind", { requireHuman: true });
      if (actor instanceof Response) return actor;

      const userAllowlisted = isAllowlistedModeratorUser(c.env, actor.actorId);
      if (!actor.isOrgOwnerOrAdmin && !userAllowlisted) {
        return mktErr(
          c,
          403,
          "FORBIDDEN",
          "Organization owner/admin or platform moderator privilege is required.",
        );
      }
      isPlatformModerator = userAllowlisted;
      moderatorActorId = actor.actorId;
      callerOrgId = actor.orgId;
    }

    const rawBody = await readJsonObj(c);
    if (!rawBody) {
      return mktErr(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const normalizedBody =
      rawBody.decision === undefined && typeof rawBody.status === "string"
        ? { ...rawBody, decision: rawBody.status }
        : rawBody;
    const parsed = moderateListingSchema.safeParse(normalizedBody);
    if (!parsed.success) {
      return mktErr(
        c,
        400,
        "INVALID_INPUT",
        parsed.error.issues[0]?.message ?? "decision must be 'approved' or 'rejected'.",
      );
    }

    const listing = await c.env.DB.prepare(
      `SELECT id, publisher_org_id, publisher_user_id, slug, kind, name, summary, version,
              manifest_json, moderation_status, moderation_note, moderated_by,
              price_cents, revshare_bps, install_count, rating_avg, rating_count,
              created_at, updated_at
       FROM w5_marketplace_listings
       WHERE id = ?
       LIMIT 1`,
    )
      .bind(listingId)
      .first<ListingRow>();

    if (!listing) {
      return mktErr(c, 404, "NOT_FOUND", "Listing was not found.");
    }

    if (!isPlatformModerator && listing.publisher_org_id !== callerOrgId) {
      if (listing.moderation_status !== "approved") {
        return mktErr(c, 404, "NOT_FOUND", "Listing was not found.");
      }
      return mktErr(c, 403, "FORBIDDEN", "Cannot moderate another organization's listing.");
    }

    if (parsed.data.decision === "approved" && !isPlatformModerator) {
      return mktErr(
        c,
        403,
        "MODERATOR_PRIVILEGE_REQUIRED",
        "Only platform moderators can approve listings for public marketplace distribution.",
      );
    }

    if (listing.moderation_status !== "pending") {
      return mktErr(
        c,
        409,
        "INVALID_TRANSITION",
        `Listing is already '${listing.moderation_status}' and cannot be moderated again.`,
      );
    }

    const now = new Date().toISOString();
    const note = parsed.data.note ? sanitizeText(parsed.data.note) : null;
    const updated = await c.env.DB.prepare(
      `UPDATE w5_marketplace_listings
       SET moderation_status = ?, moderation_note = ?, moderated_by = ?, updated_at = ?
       WHERE id = ? AND moderation_status = 'pending'`,
    )
      .bind(parsed.data.decision, note, moderatorActorId, now, listing.id)
      .run();

    if ((updated.meta?.changes ?? 0) !== 1) {
      return mktErr(c, 409, "INVALID_TRANSITION", "Listing moderation state changed concurrently.");
    }

    const updatedRow: ListingRow = {
      ...listing,
      moderation_status: parsed.data.decision,
      moderation_note: note,
      moderated_by: moderatorActorId,
      updated_at: now,
    };

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: listing.publisher_org_id,
      actorType: "human",
      actorId: moderatorActorId,
      category: "task.approval",
      action:
        parsed.data.decision === "approved"
          ? "w5.marketplace.listing_approved"
          : "w5.marketplace.listing_rejected",
      targetType: "w5_marketplace_listing",
      targetId: listing.id,
      metadata: {
        slug: listing.slug,
        kind: listing.kind,
        decision: parsed.data.decision,
        moderation_note: note,
      },
    });

    const revshareEnabled = isUltraFlagEnabled(c.env, "MARKETPLACE_REVSHARE_ENABLED");
    return c.json({
      ok: true,
      listing: serializeListing(updatedRow, revshareEnabled),
    });
  });

  app.post("/orgs/:orgId/marketplace/listings/:listingId/reviews", async (c) => {
    const actor = await resolveMarketplaceActor(c, "task.create", { requireHuman: true });
    if (actor instanceof Response) return actor;
    if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
      return mktErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const listingId = c.req.param("listingId");
    if (!LISTING_ID_RE.test(listingId)) {
      return mktErr(c, 404, "NOT_FOUND", "Listing was not found.");
    }

    const rawBody = await readJsonObj(c);
    if (!rawBody) {
      return mktErr(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const parsed = reviewListingSchema.safeParse(rawBody);
    if (!parsed.success) {
      return mktErr(
        c,
        400,
        "INVALID_INPUT",
        parsed.error.issues[0]?.message ?? "rating must be an integer between 1 and 5.",
      );
    }

    const listing = await c.env.DB.prepare(
      `SELECT id, publisher_org_id, publisher_user_id, moderation_status
       FROM w5_marketplace_listings
       WHERE id = ?
       LIMIT 1`,
    )
      .bind(listingId)
      .first<{
        id: string;
        publisher_org_id: string;
        publisher_user_id: string;
        moderation_status: string;
      }>();

    if (!listing) {
      return mktErr(c, 404, "NOT_FOUND", "Listing was not found.");
    }
    if (listing.moderation_status !== "approved") {
      if (listing.publisher_org_id !== actor.orgId) {
        return mktErr(c, 404, "NOT_FOUND", "Listing was not found.");
      }
      return mktErr(c, 409, "LISTING_NOT_APPROVED", "Only approved listings can be reviewed.");
    }
    if (listing.publisher_org_id === actor.orgId || listing.publisher_user_id === actor.actorId) {
      return mktErr(
        c,
        403,
        "SELF_REVIEW_FORBIDDEN",
        "Publishers cannot review their own marketplace listings.",
      );
    }

    const reviewId = makeMktId("mktr");
    const comment = sanitizeText(parsed.data.comment ?? "");
    const now = new Date().toISOString();

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO w5_marketplace_reviews (
           id, listing_id, reviewer_org_id, reviewer_user_id, rating, comment, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (listing_id, reviewer_org_id, reviewer_user_id)
         DO UPDATE SET
           rating = excluded.rating,
           comment = excluded.comment,
           updated_at = excluded.updated_at`,
      ).bind(
        reviewId,
        listing.id,
        actor.orgId,
        actor.actorId,
        parsed.data.rating,
        comment,
        now,
        now,
      ),
      c.env.DB.prepare(
        `UPDATE w5_marketplace_listings
         SET rating_count = (SELECT COUNT(*) FROM w5_marketplace_reviews WHERE listing_id = ?),
             rating_avg = COALESCE((SELECT ROUND(AVG(rating), 4) FROM w5_marketplace_reviews WHERE listing_id = ?), 0),
             updated_at = ?
         WHERE id = ?`,
      ).bind(listing.id, listing.id, now, listing.id),
    ]);

    const [savedReview, updatedListing] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, listing_id, reviewer_org_id, reviewer_user_id, rating, comment, created_at, updated_at
         FROM w5_marketplace_reviews
         WHERE listing_id = ? AND reviewer_org_id = ? AND reviewer_user_id = ?
         LIMIT 1`,
      )
        .bind(listing.id, actor.orgId, actor.actorId)
        .first<ReviewRow>(),
      c.env.DB.prepare(
        `SELECT id, publisher_org_id, publisher_user_id, slug, kind, name, summary, version,
                manifest_json, moderation_status, moderation_note, moderated_by,
                price_cents, revshare_bps, install_count, rating_avg, rating_count,
                created_at, updated_at
         FROM w5_marketplace_listings
         WHERE id = ?
         LIMIT 1`,
      )
        .bind(listing.id)
        .first<ListingRow>(),
    ]);

    const revshareEnabled = isUltraFlagEnabled(c.env, "MARKETPLACE_REVSHARE_ENABLED");
    return c.json({
      ok: true,
      review: savedReview,
      listing: updatedListing ? serializeListing(updatedListing, revshareEnabled) : null,
    });
  });

  app.post("/orgs/:orgId/marketplace/listings/:listingId/install", async (c) => {
    const actor = await resolveMarketplaceActor(c, "room.message.send", { requireHuman: true });
    if (actor instanceof Response) return actor;

    const listingId = c.req.param("listingId");
    if (!LISTING_ID_RE.test(listingId)) {
      return mktErr(c, 404, "NOT_FOUND", "Listing was not found.");
    }

    const rawBody = await readJsonObj(c);
    const parsed = installListingSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      return mktErr(
        c,
        400,
        "INVALID_INPUT",
        parsed.error.issues[0]?.message ?? "Invalid install payload.",
      );
    }

    const listing = await c.env.DB.prepare(
      `SELECT id, publisher_org_id, publisher_user_id, slug, kind, name, summary, version,
              manifest_json, moderation_status, moderation_note, moderated_by,
              price_cents, revshare_bps, install_count, rating_avg, rating_count,
              created_at, updated_at
       FROM w5_marketplace_listings
       WHERE id = ?
       LIMIT 1`,
    )
      .bind(listingId)
      .first<ListingRow>();

    if (!listing) {
      return mktErr(c, 404, "NOT_FOUND", "Listing was not found.");
    }
    if (listing.moderation_status !== "approved") {
      if (listing.publisher_org_id !== actor.orgId) {
        return mktErr(c, 404, "NOT_FOUND", "Listing was not found.");
      }
      return mktErr(c, 409, "LISTING_NOT_APPROVED", "Only approved listings can be installed.");
    }

    const revshareEnabled = isUltraFlagEnabled(c.env, "MARKETPLACE_REVSHARE_ENABLED");
    if (!revshareEnabled && listing.price_cents > 0) {
      return mktErr(
        c,
        409,
        "PAID_LISTINGS_DISABLED",
        "Paid marketplace listings are disabled; only $0 listings can be installed.",
      );
    }

    const chargedCents = revshareEnabled ? listing.price_cents : 0;

    let targetRoomId: string | null = null;
    if (parsed.data.room_id) {
      const verifiedRoom = await verifyMarketplaceRoomAccess(
        c,
        actor,
        parsed.data.room_id,
        "install",
      );
      if (verifiedRoom instanceof Response) return verifiedRoom;
      targetRoomId = verifiedRoom;
    }

    if ((!targetRoomId || chargedCents > 0) && !actor.isOrgOwnerOrAdmin) {
      return mktErr(
        c,
        403,
        "FORBIDDEN",
        "Organization owner or admin permission is required for org-wide or paid marketplace installations.",
      );
    }

    const existingInstall = await c.env.DB.prepare(
      `SELECT id, status FROM w5_marketplace_installs
       WHERE listing_id = ? AND org_id = ? AND COALESCE(room_id, '') = COALESCE(?, '')
       LIMIT 1`,
    )
      .bind(listing.id, actor.orgId, targetRoomId)
      .first<{ id: string; status: "active" | "uninstalled" }>();

    if (existingInstall?.status === "active") {
      return mktErr(c, 409, "ALREADY_INSTALLED", "Listing is already installed for this target.");
    }

    if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
      if (listing.kind === "pack") {
        const w7Eval = await evaluateW7ResourceCreation(c.env, actor.orgId, "packs");
        if (!w7Eval.allow) {
          return c.json(
            {
              ...w7Eval,
              error: {
                code: w7Eval.code,
                message:
                  w7Eval.code === "ORG_ABUSE_LOCKED"
                    ? "Organization billing is locked for abuse."
                    : "Plan limit reached for packs. Upgrade required.",
                request_id: c.get("requestId"),
              },
            },
            w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
          );
        }
      } else if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
        return mktErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
      }
    } else if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
      return mktErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const revshareBps = revshareEnabled ? listing.revshare_bps : 0;
    const platformFeeCents = Math.round((chargedCents * revshareBps) / 10_000);
    const publisherNetCents = chargedCents - platformFeeCents;
    const revshareLedger = revshareEnabled
      ? {
          mode: "ledger_only",
          currency: "usd",
          gross_cents: chargedCents,
          revshare_bps: revshareBps,
          platform_fee_cents: platformFeeCents,
          publisher_net_cents: publisherNetCents,
          settled: false,
        }
      : {
          mode: "free_tier",
          gross_cents: 0,
          revshare_bps: 0,
          platform_fee_cents: 0,
          publisher_net_cents: 0,
        };
    const revshareLedgerJson = JSON.stringify(revshareLedger);
    const now = new Date().toISOString();
    const installId = existingInstall?.id ?? makeMktId("mkti");

    const mutateInstallStmt = existingInstall
      ? c.env.DB.prepare(
          `UPDATE w5_marketplace_installs
           SET installed_by = ?, charged_cents = ?, revshare_ledger_json = ?, status = 'active', installed_at = ?
           WHERE id = ?`,
        ).bind(actor.actorId, chargedCents, revshareLedgerJson, now, installId)
      : c.env.DB.prepare(
          `INSERT INTO w5_marketplace_installs (
             id, listing_id, org_id, room_id, installed_by, charged_cents, revshare_ledger_json, status, installed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
        ).bind(
          installId,
          listing.id,
          actor.orgId,
          targetRoomId,
          actor.actorId,
          chargedCents,
          revshareLedgerJson,
          now,
        );

    await c.env.DB.batch([
      mutateInstallStmt,
      c.env.DB.prepare(
        `UPDATE w5_marketplace_listings
         SET install_count = install_count + 1, updated_at = ?
         WHERE id = ?`,
      ).bind(now, listing.id),
    ]);

    const installRow: InstallRow = {
      id: installId,
      listing_id: listing.id,
      org_id: actor.orgId,
      room_id: targetRoomId,
      installed_by: actor.actorId,
      charged_cents: chargedCents,
      revshare_ledger_json: revshareLedgerJson,
      status: "active",
      installed_at: now,
    };

    const updatedListingRow: ListingRow = {
      ...listing,
      install_count: listing.install_count + 1,
      updated_at: now,
    };

    let packReadiness: Record<string, unknown> | undefined;
    if (listing.kind === "pack") {
      const parsedPack = industryPackSchema.safeParse(parseJsonObject(listing.manifest_json));
      if (parsedPack.success) {
        const pack: IndustryPackManifest = parsedPack.data;
        let w4InstallationId: string | null = null;
        if (targetRoomId && isUltraFlagEnabled(c.env, "W4_PACKS_ENGINE_ENABLED")) {
          const existingW4 = await c.env.DB.prepare(
            `SELECT id, status FROM w4_pack_installations
             WHERE org_id = ? AND room_id = ? AND pack_id = ?
             ORDER BY installed_at DESC
             LIMIT 1`,
          )
            .bind(actor.orgId, targetRoomId, pack.id)
            .first<{ id: string; status: "active" | "archived" }>();

          if (!existingW4) {
            w4InstallationId = makeMktId("pins");
            await c.env.DB.prepare(
              `INSERT INTO w4_pack_installations (
                 id, org_id, room_id, pack_id, pack_version, pack_source, manifest_json,
                 installed_by, status, installed_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, 'custom_file', ?, ?, 'active', ?, ?)`,
            )
              .bind(
                w4InstallationId,
                actor.orgId,
                targetRoomId,
                pack.id,
                pack.version,
                JSON.stringify(pack),
                actor.actorId,
                now,
                now,
              )
              .run();
          } else if (existingW4.status !== "active") {
            w4InstallationId = existingW4.id;
            await c.env.DB.prepare(
              `UPDATE w4_pack_installations
               SET pack_version = ?, manifest_json = ?, installed_by = ?, status = 'active', updated_at = ?
               WHERE id = ?`,
            )
              .bind(pack.version, JSON.stringify(pack), actor.actorId, now, existingW4.id)
              .run();
          } else {
            w4InstallationId = existingW4.id;
          }
        }
        packReadiness = {
          pack_id: pack.id,
          category: pack.category,
          room_id: targetRoomId,
          suggested_roles: pack.suggested_roles.map((r) => r.role_id),
          workflow_steps_count: pack.workflow_steps.length,
          approval_gates_count: pack.approval_gates.length,
          ...(w4InstallationId ? { w4_installation_id: w4InstallationId } : {}),
        };
      }
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: "w5.marketplace.listing_installed",
      targetType: "w5_marketplace_install",
      targetId: installId,
      metadata: {
        listing_id: listing.id,
        slug: listing.slug,
        kind: listing.kind,
        room_id: targetRoomId,
        charged_cents: chargedCents,
      },
    });

    return c.json(
      {
        ok: true,
        install: serializeInstall(installRow, revshareEnabled),
        listing: serializeListing(updatedListingRow, revshareEnabled),
        ...(packReadiness ? { pack_readiness: packReadiness } : {}),
      },
      201,
    );
  });
}
