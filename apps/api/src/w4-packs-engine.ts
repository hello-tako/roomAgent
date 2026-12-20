import { BUILTIN_PACKS } from "../../../packs/index";
import {
  MAX_PACK_JSON_BYTES,
  industryPackSchema,
  parsePackJson,
  type IndustryPackManifest,
} from "../../../packages/schemas/src/pack-schema";
import { createId, isId, redactSecrets } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  checkResourceLimit,
  denialBody,
  effectiveLimit,
  enforcementEnabled,
  resolveEntitlement,
  type LimitDenial,
} from "./entitlements";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import * as w7TeamEnterpriseGrowth from "./w7-team-enterprise-growth";
import {
  enforceW7RoomRbacIfEnabled,
  resolveW7HumanRole,
  type W7HumanRole,
} from "./w7-team-enterprise-growth";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import { registerW4DomainPackRoutes } from "./w4-domain-packs";

export type AppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
  };
};

type Ctx = Context<AppEnv>;
type PackSource = "builtin" | "custom_file";

const ROW_ID_RE = /^[a-z]+_[0-9a-f]{32}$/;
const PACK_ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;

const installPackBodySchema = z.object({
  room_id: z.string().trim().min(1).optional(),
  room_name: z.string().trim().min(1).max(120).optional(),
});

const runStepBodySchema = z.object({
  agent_id: z.string().trim().min(1).optional(),
  input: z.record(z.unknown()).optional(),
  output: z.record(z.unknown()).optional(),
});

const approveStepBodySchema = z.object({
  note: z.string().max(2000).optional(),
});

interface CustomPackManifestRow {
  id: string;
  org_id: string;
  pack_id: string;
  version: string;
  manifest_json: string;
  created_by: string;
  status: "active" | "disabled";
  created_at: string;
  updated_at: string;
}

interface PackInstallationRow {
  id: string;
  org_id: string;
  room_id: string;
  pack_id: string;
  pack_version: string;
  pack_source: PackSource;
  manifest_json: string;
  installed_by: string;
  status: "active" | "archived";
  installed_at: string;
  updated_at: string;
}

interface PackStepRunRow {
  id: string;
  org_id: string;
  room_id: string;
  installation_id: string;
  step_id: string;
  agent_id: string;
  status: "pending_approval" | "completed" | "blocked" | "failed";
  input_json: string;
  output_json: string;
  created_at: string;
  completed_at: string | null;
}

interface RoomRow {
  id: string;
  org_id: string;
  name: string;
  department_id: string | null;
  status: string;
  created_at: string;
}

function makePackId(prefix: string): string {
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

const MAX_STEP_PAYLOAD_BYTES = 32_768;
const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function sanitizeApprovalNote(rawNote: string | undefined): string | null {
  if (typeof rawNote !== "string") return null;
  let stripped = "";
  for (let i = 0; i < rawNote.length; i += 1) {
    const code = rawNote.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) {
      stripped += rawNote[i];
    }
  }
  const cleaned = redactSecrets(stripped.trim());
  return cleaned.length > 0 ? cleaned : null;
}

async function checkTaskPlanLimit(
  env: Env,
  orgId: string,
  incomingTaskCount: number,
): Promise<LimitDenial | null> {
  if (!enforcementEnabled(env)) return null;
  const ent = await resolveEntitlement(env, orgId);
  const planRow = await env.DB.prepare(
    `SELECT limits_json FROM billing_plans WHERE code = ? LIMIT 1`,
  )
    .bind(ent.plan_code)
    .first<{ limits_json: string | null }>()
    .catch(() => null);
  let taskLimit: number | null = null;
  if (typeof planRow?.limits_json === "string") {
    try {
      const parsed = JSON.parse(planRow.limits_json) as Record<string, unknown>;
      const rawTasks = parsed.tasks;
      if (typeof rawTasks === "number" && Number.isFinite(rawTasks) && rawTasks >= 0) {
        taskLimit = parsed.tasks_per_seat === true ? rawTasks * ent.seats : rawTasks;
      }
    } catch {
      taskLimit = null;
    }
  }
  if (taskLimit === null) return null;
  const countRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n
     FROM tasks
     WHERE org_id = ? AND state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')`,
  )
    .bind(orgId)
    .first<{ n: number }>();
  const used = Number(countRow?.n ?? 0);
  return used >= taskLimit || used + incomingTaskCount > taskLimit
    ? {
        code: "PLAN_LIMIT_REACHED",
        resource: "tasks",
        plan_code: ent.plan_code,
        limit: taskLimit,
        used,
      }
    : null;
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 402 | 403 | 404 | 409 | 500,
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

function isPackEnabled(env: Env, pack: IndustryPackManifest, source: PackSource): boolean {
  if (source === "custom_file") {
    return isUltraFlagEnabled(env, "W4_CUSTOM_PACKS_ENABLED");
  }
  return !pack.flag || isUltraFlagEnabled(env, pack.flag);
}

function serializePackSummary(
  env: Env,
  pack: IndustryPackManifest,
  source: PackSource,
  includeDocs: boolean,
) {
  const base = {
    id: pack.id,
    version: pack.version,
    name: pack.name,
    category: pack.category,
    flag: pack.flag ?? null,
    source,
    enabled: isPackEnabled(env, pack, source),
    summary: pack.summary,
    room_template: pack.room_template,
    suggested_roles: pack.suggested_roles,
    tools: pack.tools,
    approval_gates: pack.approval_gates,
    workflow_steps: pack.workflow_steps,
    starter_prompts: pack.starter_prompts,
  };
  return includeDocs ? { ...base, docs_md: pack.docs_md } : base;
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to empty object when persisted JSON is malformed.
  }
  return {};
}

function serializeInstallation(row: PackInstallationRow) {
  let manifest: IndustryPackManifest | null;
  try {
    manifest = parsePackJson(row.manifest_json);
  } catch {
    manifest = null;
  }
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    pack_id: row.pack_id,
    pack_version: row.pack_version,
    pack_source: row.pack_source,
    manifest,
    installed_by: row.installed_by,
    status: row.status,
    installed_at: row.installed_at,
    updated_at: row.updated_at,
  };
}

function serializeStepRun(row: PackStepRunRow) {
  const output = parseJsonRecord(row.output_json);
  const approvalNote =
    typeof output.approval_note === "string" && output.approval_note.length > 0
      ? output.approval_note
      : null;
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    installation_id: row.installation_id,
    step_id: row.step_id,
    agent_id: row.agent_id,
    status: row.status,
    input: parseJsonRecord(row.input_json),
    output,
    approval_note: approvalNote,
    created_at: row.created_at,
    completed_at: row.completed_at,
  };
}

/**
 * Resolves organization membership and RBAC for W4 org-level Pack endpoints
 * without coupling access to `V7_GATEWAY_ENABLED`.
 */
export async function requireOrgPackActor(
  c: Ctx,
  scope = "room.read",
): Promise<
  | Response
  | {
      orgId: string;
      actorType: "human" | "employee";
      actorId: string;
      w7Role?: W7HumanRole | null;
      w7RoomScope?: string[];
    }
> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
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
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    if (auth.reason === "SESSION_INVALID" || auth.reason === "SESSION_EXPIRED") {
      return jsonErr(c, 401, "SESSION_INVALID", "Authentication failed.");
    }
    return jsonErr(c, 403, "FORBIDDEN", "Permission denied.");
  }

  const orgRow = await c.env.DB.prepare(
    `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
  )
    .bind(orgId)
    .first<{ created_by_user_id: string }>();
  if (!orgRow) {
    return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
  }

  let resolvedW7Role: W7HumanRole | null = null;
  let resolvedW7RoomScope: string[] | undefined;
  if (auth.actorType === "human") {
    if (orgRow.created_by_user_id !== auth.actorId) {
      const member = await c.env.DB.prepare(
        `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
      )
        .bind(orgId, auth.actorId)
        .first<{ status: string }>();
      if (!member || member.status !== "active") {
        return jsonErr(c, 403, "FORBIDDEN", "Actor does not have access to this organization.");
      }
    }
    if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
      const w7Role = await resolveW7HumanRole(c.env, orgId, auth.actorId);
      if (!w7Role.active || !w7Role.role || w7Role.role === "billing") {
        return jsonErr(
          c,
          403,
          w7Role.role === "billing" ? "BILLING_ROLE_RESTRICTED" : "NO_PERMISSION",
          "W7 role policy forbids pack access.",
        );
      }
      resolvedW7Role = w7Role.role;
      resolvedW7RoomScope = w7Role.roomScope;
      if (w7Role.role === "guest" && scope !== "room.read") {
        if (c.req.path.endsWith("/packs/custom")) {
          return jsonErr(c, 403, "NO_PERMISSION", "Guest role cannot upload custom packs.");
        }
        return {
          orgId,
          actorType: "human",
          actorId: auth.actorId,
          w7Role: "guest",
          w7RoomScope: w7Role.roomScope,
        };
      }
    }
  } else {
    const emp = await c.env.DB.prepare(
      `SELECT status FROM employees WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId, auth.actorId)
      .first<{ status: string }>();
    if (!emp) {
      return jsonErr(c, 403, "FORBIDDEN", "Employee is inactive.");
    }
  }

  const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    action: scope,
    resourceType: "organization",
    resourceId: orgId,
  });
  if (permission.decision !== "ALLOW") {
    if (permission.reason === "TENANT_BOUNDARY") {
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    return jsonErr(c, 403, "FORBIDDEN", "Permission denied.");
  }

  return {
    orgId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    ...(resolvedW7Role ? { w7Role: resolvedW7Role, w7RoomScope: resolvedW7RoomScope } : {}),
  };
}

async function resolvePackForOrg(
  db: D1Database,
  orgId: string,
  packId: string,
): Promise<{ manifest: IndustryPackManifest; source: PackSource } | null> {
  const builtin = BUILTIN_PACKS.find((p) => p.id === packId);
  if (builtin) {
    return { manifest: builtin, source: "builtin" };
  }
  if (!PACK_ID_RE.test(packId)) {
    return null;
  }
  const customRow = await db
    .prepare(
      `SELECT manifest_json
       FROM w4_custom_pack_manifests
       WHERE org_id = ? AND pack_id = ? AND status = 'active'
       LIMIT 1`,
    )
    .bind(orgId, packId)
    .first<{ manifest_json: string }>();
  if (!customRow) {
    return null;
  }
  try {
    return { manifest: parsePackJson(customRow.manifest_json), source: "custom_file" };
  } catch {
    return null;
  }
}

/** Registers Wave W4 Industry Packs Engine routes and delegates domain-pack operations. */
export function registerW4PacksRoutes(app: Hono<AppEnv>): void {
  const engineFlag = requireUltraFlag("W4_PACKS_ENGINE_ENABLED");
  app.use("/orgs/:orgId/packs", engineFlag);
  app.use("/orgs/:orgId/packs/*", engineFlag);
  app.use("/orgs/:orgId/rooms/:roomId/packs", engineFlag);
  app.use("/orgs/:orgId/rooms/:roomId/packs/*", engineFlag);

  app.get("/orgs/:orgId/packs", async (c) => {
    const actor = await requireOrgPackActor(c, "room.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT manifest_json
       FROM w4_custom_pack_manifests
       WHERE org_id = ? AND status = 'active'
       ORDER BY updated_at DESC
       LIMIT 50`,
    )
      .bind(actor.orgId)
      .all<{ manifest_json: string }>();

    const packs = BUILTIN_PACKS.map((pack) => serializePackSummary(c.env, pack, "builtin", false));
    for (const row of results ?? []) {
      try {
        const parsed = parsePackJson(row.manifest_json);
        if (BUILTIN_PACKS.some((b) => b.id === parsed.id)) continue;
        packs.push(serializePackSummary(c.env, parsed, "custom_file", false));
      } catch {
        // Ignore malformed custom pack manifest rows.
      }
    }

    return c.json({ ok: true, packs });
  });

  app.post("/orgs/:orgId/packs/custom", requireUltraFlag("W4_CUSTOM_PACKS_ENABLED"), async (c) => {
    const actor = await requireOrgPackActor(c, "room.message.send");
    if (actor instanceof Response) return actor;

    if (actor.actorType !== "human") {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only human organization members can upload custom packs.",
      );
    }
    if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const rawBytesLen = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(rawBytesLen) && rawBytesLen > 80_000) {
      return jsonErr(c, 400, "INVALID_PACK_MANIFEST", "Custom pack payload exceeds 64 KB limit.");
    }
    const raw = await readJsonObj(c);
    if (!raw) {
      return jsonErr(c, 400, "INVALID_PACK_MANIFEST", "Invalid JSON body.");
    }
    if (
      typeof raw.manifest_json !== "string" &&
      utf8ByteLength(JSON.stringify(raw)) > MAX_PACK_JSON_BYTES
    ) {
      return jsonErr(c, 400, "INVALID_PACK_MANIFEST", "Pack JSON exceeds 64 KB limit.");
    }

    let manifest: IndustryPackManifest;
    try {
      if (typeof raw.manifest_json === "string") {
        manifest = parsePackJson(raw.manifest_json);
      } else if (raw.manifest && typeof raw.manifest === "object" && !Array.isArray(raw.manifest)) {
        if (utf8ByteLength(JSON.stringify(raw.manifest)) > MAX_PACK_JSON_BYTES) {
          return jsonErr(c, 400, "INVALID_PACK_MANIFEST", "Pack JSON exceeds 64 KB limit.");
        }
        manifest = industryPackSchema.parse(raw.manifest);
      } else {
        manifest = industryPackSchema.parse(raw);
      }
    } catch (error) {
      return jsonErr(
        c,
        400,
        "INVALID_PACK_MANIFEST",
        error instanceof Error ? error.message : "Invalid pack manifest.",
      );
    }

    const manifestJson = JSON.stringify(manifest);
    if (utf8ByteLength(manifestJson) > MAX_PACK_JSON_BYTES) {
      return jsonErr(c, 400, "INVALID_PACK_MANIFEST", "Pack JSON exceeds 64 KB limit.");
    }

    if (BUILTIN_PACKS.some((b) => b.id === manifest.id)) {
      return jsonErr(
        c,
        409,
        "PACK_ID_RESERVED",
        `Pack id '${manifest.id}' is reserved by a built-in pack.`,
      );
    }

    const orgRoleRow = await c.env.DB.prepare(
      `SELECT o.created_by_user_id AS owner_id,
              (SELECT m.role
               FROM organization_human_memberships m
               WHERE m.org_id = o.id AND m.user_id = ? AND m.status = 'active'
               LIMIT 1) AS member_role
       FROM organizations o
       WHERE o.id = ? AND o.status = 'active'
       LIMIT 1`,
    )
      .bind(actor.actorId, actor.orgId)
      .first<{ owner_id: string; member_role: string | null }>();
    const isOrgOwnerOrAdmin = isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")
      ? actor.w7Role === "owner" || actor.w7Role === "admin"
      : Boolean(orgRoleRow) &&
        (orgRoleRow!.owner_id === actor.actorId ||
          orgRoleRow!.member_role === "owner" ||
          orgRoleRow!.member_role === "admin");

    const existingCustom = await c.env.DB.prepare(
      `SELECT id, created_by, status
       FROM w4_custom_pack_manifests
       WHERE org_id = ? AND pack_id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, manifest.id)
      .first<{ id: string; created_by: string; status: "active" | "disabled" }>();

    if (existingCustom) {
      if (existingCustom.status === "disabled") {
        if (!isOrgOwnerOrAdmin) {
          return jsonErr(
            c,
            403,
            "FORBIDDEN",
            "Only an organization owner or admin can re-enable a disabled custom pack.",
          );
        }
      } else if (!isOrgOwnerOrAdmin && existingCustom.created_by !== actor.actorId) {
        return jsonErr(
          c,
          403,
          "FORBIDDEN",
          "Only the original author or an organization owner or admin can overwrite this custom pack.",
        );
      }
    }

    const id = makePackId("cpkm");
    const now = new Date().toISOString();

    const record = await c.env.DB.prepare(
      `INSERT INTO w4_custom_pack_manifests (
         id, org_id, pack_id, version, manifest_json, created_by, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(org_id, pack_id) DO UPDATE SET
         version = excluded.version,
         manifest_json = excluded.manifest_json,
         status = 'active',
         updated_at = excluded.updated_at
       WHERE (? = 1 OR (w4_custom_pack_manifests.status = 'active' AND w4_custom_pack_manifests.created_by = ?))
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        manifest.id,
        manifest.version,
        manifestJson,
        actor.actorId,
        now,
        now,
        isOrgOwnerOrAdmin ? 1 : 0,
        actor.actorId,
      )
      .first<CustomPackManifestRow>();

    if (!record) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Permission denied to overwrite or re-enable this custom pack.",
      );
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: "w4.pack.custom_registered",
      targetType: "w4_custom_pack_manifest",
      targetId: record?.id ?? id,
      metadata: { pack_id: manifest.id, version: manifest.version },
    });

    return c.json(
      {
        ok: true,
        pack: serializePackSummary(c.env, manifest, "custom_file", true),
        custom_manifest: record,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/packs/:packId", async (c) => {
    const actor = await requireOrgPackActor(c, "room.read");
    if (actor instanceof Response) return actor;

    const packId = c.req.param("packId");
    const resolved = await resolvePackForOrg(c.env.DB, actor.orgId, packId);
    if (!resolved) {
      return jsonErr(c, 404, "PACK_NOT_FOUND", `Pack '${packId}' was not found.`);
    }

    return c.json({
      ok: true,
      pack: serializePackSummary(c.env, resolved.manifest, resolved.source, true),
    });
  });

  app.post("/orgs/:orgId/packs/:packId/install", async (c) => {
    const actor = await requireOrgPackActor(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const packId = c.req.param("packId");
    const resolved = await resolvePackForOrg(c.env.DB, actor.orgId, packId);
    if (!resolved) {
      return jsonErr(c, 404, "PACK_NOT_FOUND", `Pack '${packId}' was not found.`);
    }

    if (!isPackEnabled(c.env, resolved.manifest, resolved.source)) {
      return jsonErr(c, 404, "FEATURE_DISABLED", `Pack '${packId}' is disabled by feature flag.`);
    }

    const rawBody = await readJsonObj(c);
    const parsedBody = installPackBodySchema.safeParse(rawBody ?? {});
    if (!parsedBody.success) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        parsedBody.error.issues[0]?.message ?? "Invalid install payload.",
      );
    }

    const useW7Entitlements = isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED");
    const now = new Date().toISOString();
    const statements: D1PreparedStatement[] = [];
    let targetRoom: RoomRow;

    if (parsedBody.data.room_id) {
      if (!isId(parsedBody.data.room_id, "room")) {
        return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
      }
      const accessRow = await c.env.DB.prepare(
        `SELECT r.id, r.org_id, r.name, r.department_id, r.status, r.created_at,
                o.created_by_user_id AS owner, rr.role,
                EXISTS(SELECT 1 FROM room_memberships m WHERE m.org_id=r.org_id AND m.room_id=r.id AND m.employee_id=? AND m.status='active') AS joined,
                EXISTS(SELECT 1 FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active') AS active,
                (SELECT h.role FROM organization_human_memberships h WHERE h.org_id=r.org_id AND h.user_id=? AND h.status='active' LIMIT 1) AS org_role
         FROM rooms r
         JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
         LEFT JOIN room_roles rr ON rr.org_id = r.org_id AND rr.room_id = r.id AND rr.actor_type = ? AND rr.actor_id = ?
         WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'
         LIMIT 1`,
      )
        .bind(
          actor.actorId,
          actor.actorId,
          actor.actorId,
          actor.actorType,
          actor.actorId,
          actor.orgId,
          parsedBody.data.room_id,
        )
        .first<
          RoomRow & {
            owner: string;
            role: "owner" | "approver" | "member" | "agent_readonly" | null;
            joined: number;
            active: number;
            org_role: string | null;
          }
        >();
      if (!accessRow) {
        return jsonErr(c, 404, "NOT_FOUND", "Room was not found.");
      }
      if (actor.actorType === "human") {
        const w7Rbac = await enforceW7RoomRbacIfEnabled(
          c.env,
          actor.orgId,
          actor.actorId,
          accessRow.id,
          "pack.install",
        );
        if (!w7Rbac.allow) {
          return jsonErr(
            c,
            403,
            w7Rbac.reason,
            "W7 role policy forbids installing packs in this room.",
          );
        }
      }
      const isRoomOwner =
        actor.actorType === "human" &&
        (actor.actorId === accessRow.owner || accessRow.org_role === "owner");
      if (
        actor.actorType === "employee"
          ? !accessRow.joined
          : !isRoomOwner && !(accessRow.active && accessRow.role)
      ) {
        return jsonErr(c, 403, "FORBIDDEN", "Actor does not have access to this room.");
      }
      const resolvedRoomRole = isRoomOwner ? "owner" : (accessRow.role ?? "member");
      if (resolvedRoomRole === "agent_readonly") {
        return jsonErr(c, 403, "FORBIDDEN", "Read-only agents cannot install packs into rooms.");
      }
      const roomPerm = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).authorize({
        orgId: actor.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room.message.send",
        resourceType: "room",
        resourceId: accessRow.id,
      });
      if (roomPerm.decision !== "ALLOW") {
        return jsonErr(c, 403, "FORBIDDEN", "Permission denied for target room.");
      }
      if (!useW7Entitlements && (await isW7OrgAbuseLocked(c.env.DB, actor.orgId))) {
        return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
      }
      if (useW7Entitlements && (await isW7OrgAbuseLocked(c.env.DB, actor.orgId))) {
        return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
      }
      targetRoom = {
        id: accessRow.id,
        org_id: accessRow.org_id,
        name: accessRow.name,
        department_id: accessRow.department_id,
        status: accessRow.status,
        created_at: accessRow.created_at,
      };

      const existingInstallation = await c.env.DB.prepare(
        `SELECT * FROM w4_pack_installations
         WHERE org_id = ? AND room_id = ? AND pack_id = ? AND status = 'active'
         ORDER BY installed_at DESC
         LIMIT 1`,
      )
        .bind(actor.orgId, targetRoom.id, resolved.manifest.id)
        .first<PackInstallationRow>();

      if (existingInstallation) {
        return c.json(
          {
            ok: true,
            deduplicated: true,
            installation: serializeInstallation(existingInstallation),
            room: targetRoom,
            seeded_tasks: 0,
            scaffolded_tasks: [],
          },
          200,
        );
      }

      if (useW7Entitlements) {
        const w7PacksEval = await evaluateW7ResourceCreation(c.env, actor.orgId, "packs");
        if (!w7PacksEval.allow) {
          const status = w7PacksEval.code === "ORG_ABUSE_LOCKED" ? 403 : 402;
          return c.json(
            {
              ...w7PacksEval,
              error: {
                code: w7PacksEval.code,
                message:
                  w7PacksEval.code === "ORG_ABUSE_LOCKED"
                    ? "Organization billing is locked for abuse."
                    : "Plan limit reached for packs. Upgrade required.",
                request_id: c.get("requestId"),
              },
            },
            status,
          );
        }
      } else {
        const taskQuota = await checkTaskPlanLimit(
          c.env,
          actor.orgId,
          resolved.manifest.workflow_steps.length,
        );
        if (taskQuota) {
          return c.json(denialBody(c.get("requestId"), taskQuota), 402);
        }
      }
    } else {
      if (actor.actorType !== "human") {
        return jsonErr(
          c,
          403,
          "FORBIDDEN",
          "Only human operators may create new rooms when installing a pack.",
        );
      }
      const w7RoomCreateRbac = await enforceW7RoomRbacIfEnabled(
        c.env,
        actor.orgId,
        actor.actorId,
        null,
        "room.create",
      );
      if (!w7RoomCreateRbac.allow) {
        return jsonErr(
          c,
          403,
          w7RoomCreateRbac.reason,
          "Guest or restricted role cannot create new rooms when installing a pack.",
        );
      }
      let roomLimit: number | null;
      if (useW7Entitlements) {
        const w7RoomsEval = await evaluateW7ResourceCreation(c.env, actor.orgId, "rooms");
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
        const w7PacksEval = await evaluateW7ResourceCreation(c.env, actor.orgId, "packs");
        if (!w7PacksEval.allow) {
          const status = w7PacksEval.code === "ORG_ABUSE_LOCKED" ? 403 : 402;
          return c.json(
            {
              ...w7PacksEval,
              error: {
                code: w7PacksEval.code,
                message:
                  w7PacksEval.code === "ORG_ABUSE_LOCKED"
                    ? "Organization billing is locked for abuse."
                    : "Plan limit reached for packs. Upgrade required.",
                request_id: c.get("requestId"),
              },
            },
            status,
          );
        }
        roomLimit = w7RoomsEval.limit;
      } else {
        if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
          return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
        }
        const roomQuota = await checkResourceLimit(c.env, actor.orgId, "rooms");
        if (roomQuota) {
          return c.json(denialBody(c.get("requestId"), roomQuota), 402);
        }
        const taskQuota = await checkTaskPlanLimit(
          c.env,
          actor.orgId,
          resolved.manifest.workflow_steps.length,
        );
        if (taskQuota) {
          return c.json(denialBody(c.get("requestId"), taskQuota), 402);
        }
        const plan = enforcementEnabled(c.env)
          ? await resolveEntitlement(c.env, actor.orgId)
          : null;
        roomLimit = plan ? effectiveLimit(plan, "rooms") : null;
      }
      const newRoomId = createId("room");
      const newRoomName = parsedBody.data.room_name ?? resolved.manifest.room_template.default_name;
      const roomInsert = await c.env.DB.prepare(
        `INSERT INTO rooms (id, org_id, name, department_id, status, created_at)
         SELECT ?, id, ?, NULL, 'active', ?
         FROM organizations
         WHERE id = ? AND status = 'active'
           AND (? IS NULL OR (SELECT COUNT(*) FROM rooms WHERE org_id = ? AND status = 'active') < ?)`,
      )
        .bind(newRoomId, newRoomName, now, actor.orgId, roomLimit, actor.orgId, roomLimit)
        .run();
      if ((roomInsert.meta?.changes ?? 0) === 0) {
        if (useW7Entitlements) {
          const reEval = await evaluateW7ResourceCreation(c.env, actor.orgId, "rooms");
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
          return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
        }
        const quota = enforcementEnabled(c.env)
          ? await checkResourceLimit(c.env, actor.orgId, "rooms")
          : null;
        if (quota) {
          return c.json(denialBody(c.get("requestId"), quota), 402);
        }
        return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
      }
      targetRoom = {
        id: newRoomId,
        org_id: actor.orgId,
        name: newRoomName,
        department_id: null,
        status: "active",
        created_at: now,
      };
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
           SELECT r.org_id, r.id, 'human', ?, 'member'
           FROM rooms r
           JOIN organizations o ON o.id = r.org_id
           WHERE r.org_id = ? AND r.id = ? AND o.created_by_user_id <> ?`,
        ).bind(actor.actorId, actor.orgId, newRoomId, actor.actorId),
      );
    }

    const gatedStepIds = new Set(
      resolved.manifest.approval_gates
        .filter((gate) => gate.requires_human_approval)
        .map((gate) => gate.step_id),
    );

    const scaffoldedTasks: Array<{
      id: string;
      step_id: string;
      title: string;
      human_review_required: boolean;
    }> = [];

    for (let idx = 0; idx < resolved.manifest.workflow_steps.length; idx += 1) {
      const step = resolved.manifest.workflow_steps[idx]!;
      const taskId = createId("task");
      const corrId = createId("corr");
      const humanReviewRequired = gatedStepIds.has(step.id) ? 1 : 0;
      const objective = `[${resolved.manifest.id}:${step.id}] ${step.title} (${step.owner_role}) -> ${step.output_kind}: ${step.sample_output}`;

      statements.push(
        c.env.DB.prepare(
          `INSERT INTO tasks (
             id, org_id, title, objective, state, creator_type, creator_id, assignee_id,
             room_id, handoff_count, human_review_required, pause_reason, version,
             created_at, updated_at, completion_policy, correlation_id
           ) VALUES (?, ?, ?, ?, 'CREATED', ?, ?, NULL, ?, 0, ?, NULL, 1, ?, ?, 'NONE', ?)`,
        ).bind(
          taskId,
          actor.orgId,
          step.title,
          objective,
          actor.actorType,
          actor.actorId,
          targetRoom.id,
          humanReviewRequired,
          now,
          now,
          corrId,
        ),
        c.env.DB.prepare(
          `INSERT INTO room_board (org_id, room_id, task_id, rank, due_at, human_id)
           VALUES (?, ?, ?, ?, NULL, ?)`,
        ).bind(
          actor.orgId,
          targetRoom.id,
          taskId,
          idx,
          actor.actorType === "human" ? actor.actorId : null,
        ),
      );

      scaffoldedTasks.push({
        id: taskId,
        step_id: step.id,
        title: step.title,
        human_review_required: humanReviewRequired === 1,
      });
    }

    const installationId = makePackId("pins");
    const manifestJson = JSON.stringify(resolved.manifest);
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO w4_pack_installations (
           id, org_id, room_id, pack_id, pack_version, pack_source, manifest_json,
           installed_by, status, installed_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      ).bind(
        installationId,
        actor.orgId,
        targetRoom.id,
        resolved.manifest.id,
        resolved.manifest.version,
        resolved.source,
        manifestJson,
        actor.actorId,
        now,
        now,
      ),
    );

    await c.env.DB.batch(statements);

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "task.approval",
      action: "w4.pack.installed",
      targetType: "w4_pack_installation",
      targetId: installationId,
      metadata: {
        pack_id: resolved.manifest.id,
        pack_version: resolved.manifest.version,
        pack_source: resolved.source,
        room_id: targetRoom.id,
        scaffolded_task_count: scaffoldedTasks.length,
      },
    });

    const installationRow = await c.env.DB.prepare(
      `SELECT * FROM w4_pack_installations WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(installationId, actor.orgId)
      .first<PackInstallationRow>();

    return c.json(
      {
        ok: true,
        installation: installationRow ? serializeInstallation(installationRow) : null,
        room: targetRoom,
        scaffolded_tasks: scaffoldedTasks,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/rooms/:roomId/packs", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const [instResult, runsResult] = await Promise.all([
      c.env.DB.prepare(
        `SELECT * FROM w4_pack_installations
         WHERE org_id = ? AND room_id = ?
         ORDER BY installed_at DESC
         LIMIT 50`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<PackInstallationRow>(),
      c.env.DB.prepare(
        `SELECT * FROM w4_pack_step_runs
         WHERE org_id = ? AND room_id = ?
         ORDER BY created_at DESC
         LIMIT 50`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<PackStepRunRow>(),
    ]);

    return c.json({
      ok: true,
      installations: (instResult.results ?? []).map(serializeInstallation),
      step_runs: (runsResult.results ?? []).map(serializeStepRun),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/packs/steps/:runId/approve", async (c) => {
    const actor = await w2RoomAccess(c, "workflow.approve");
    if (actor instanceof Response) return actor;

    if (actor.actorType !== "human" || (actor.role !== "owner" && actor.role !== "approver")) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Human owner or approver role is required to approve pack steps.",
      );
    }

    const runId = c.req.param("runId");
    if (!ROW_ID_RE.test(runId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Pack step run was not found.");
    }

    const rawBody = await readJsonObj(c);
    const parsedBody = approveStepBodySchema.safeParse(rawBody ?? {});
    if (!parsedBody.success) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        parsedBody.error.issues[0]?.message ?? "Invalid approval payload.",
      );
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM w4_pack_step_runs
       WHERE id = ? AND org_id = ? AND room_id = ?
       LIMIT 1`,
    )
      .bind(runId, actor.orgId, actor.roomId)
      .first<PackStepRunRow>();

    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Pack step run was not found.");
    }
    if (existing.status !== "pending_approval") {
      return jsonErr(
        c,
        409,
        "INVALID_STATE",
        `Step run is in '${existing.status}' state and cannot be approved.`,
      );
    }

    const now = new Date().toISOString();
    const approvalNote = sanitizeApprovalNote(parsedBody.data.note);
    const mergedOutput = {
      ...parseJsonRecord(existing.output_json),
      awaiting_human_approval: false,
      approved_by: actor.actorId,
      approved_at: now,
      approval_note: approvalNote,
    };
    const mergedOutputJson = JSON.stringify(mergedOutput);
    if (utf8ByteLength(mergedOutputJson) > MAX_STEP_PAYLOAD_BYTES) {
      return jsonErr(c, 400, "INVALID_INPUT", "Approved step output exceeds 32 KB limit.");
    }

    const updated = await c.env.DB.prepare(
      `UPDATE w4_pack_step_runs
       SET status = 'completed',
           completed_at = ?,
           output_json = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending_approval'
       RETURNING *`,
    )
      .bind(now, mergedOutputJson, runId, actor.orgId, actor.roomId)
      .first<PackStepRunRow>();

    if (!updated) {
      return jsonErr(c, 409, "INVALID_STATE", "Step run state changed concurrently.");
    }

    await recordRoomActivity(c.env.DB, actor, "w4.pack.step_approved", runId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: "w4.pack.step_approved",
      targetType: "w4_pack_step_run",
      targetId: runId,
      metadata: {
        room_id: actor.roomId,
        installation_id: updated.installation_id,
        step_id: updated.step_id,
        approval_note: approvalNote,
      },
    });

    return c.json({ ok: true, step_run: serializeStepRun(updated) });
  });

  app.post("/orgs/:orgId/rooms/:roomId/packs/:installationId/steps/:stepId/run", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const installationId = c.req.param("installationId");
    const stepId = c.req.param("stepId");
    if (!ROW_ID_RE.test(installationId)) {
      return jsonErr(c, 404, "INSTALLATION_NOT_FOUND", "Pack installation was not found.");
    }

    const installation = await c.env.DB.prepare(
      `SELECT * FROM w4_pack_installations
         WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'active'
         LIMIT 1`,
    )
      .bind(installationId, actor.orgId, actor.roomId)
      .first<PackInstallationRow>();

    if (!installation) {
      return jsonErr(c, 404, "INSTALLATION_NOT_FOUND", "Pack installation was not found.");
    }

    let manifest: IndustryPackManifest;
    try {
      manifest = parsePackJson(installation.manifest_json);
    } catch {
      return jsonErr(c, 500, "CORRUPT_MANIFEST", "Installed pack manifest is invalid.");
    }

    const flagManifest =
      installation.pack_source === "builtin"
        ? (BUILTIN_PACKS.find((p) => p.id === installation.pack_id) ?? manifest)
        : manifest;
    if (!isPackEnabled(c.env, flagManifest, installation.pack_source)) {
      return jsonErr(
        c,
        404,
        "FEATURE_DISABLED",
        `Pack '${installation.pack_id}' is disabled by feature flag.`,
      );
    }
    if (installation.pack_source === "custom_file") {
      const disabledCustom = await c.env.DB.prepare(
        `SELECT 1 AS disabled
         FROM w4_custom_pack_manifests
         WHERE org_id = ? AND pack_id = ? AND status = 'disabled'
         LIMIT 1`,
      )
        .bind(actor.orgId, installation.pack_id)
        .first<{ disabled: number }>();
      if (disabledCustom) {
        return jsonErr(
          c,
          404,
          "FEATURE_DISABLED",
          `Custom pack '${installation.pack_id}' has been disabled.`,
        );
      }
    }

    const step = manifest.workflow_steps.find((s) => s.id === stepId);
    if (!step) {
      return jsonErr(
        c,
        404,
        "STEP_NOT_FOUND",
        `Workflow step '${stepId}' does not exist in pack '${manifest.id}'.`,
      );
    }

    const rawBody = await readJsonObj(c);
    const parsedBody = runStepBodySchema.safeParse(rawBody ?? {});
    if (!parsedBody.success) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        parsedBody.error.issues[0]?.message ?? "Invalid step run payload.",
      );
    }

    let effectiveAgentId = actor.actorId;
    if (parsedBody.data.agent_id) {
      if (!isId(parsedBody.data.agent_id, "emp")) {
        return jsonErr(c, 404, "NOT_FOUND", "Agent employee was not found.");
      }
      const emp = await c.env.DB.prepare(
        `SELECT e.status,
                m.status AS room_member_status,
                rr.role AS room_role
         FROM employees e
         LEFT JOIN room_memberships m
           ON m.org_id = e.org_id
          AND m.employee_id = e.id
          AND m.room_id = ?
          AND m.status = 'active'
         LEFT JOIN room_roles rr
           ON rr.org_id = e.org_id
          AND rr.room_id = ?
          AND rr.actor_type = 'employee'
          AND rr.actor_id = e.id
         WHERE e.org_id = ? AND e.id = ?
         LIMIT 1`,
      )
        .bind(actor.roomId, actor.roomId, actor.orgId, parsedBody.data.agent_id)
        .first<{ status: string; room_member_status: string | null; room_role: string | null }>();
      if (!emp) {
        return jsonErr(c, 404, "NOT_FOUND", "Agent employee was not found in this organization.");
      }
      if (emp.status !== "active") {
        return jsonErr(c, 403, "FORBIDDEN", "Agent employee is not active.");
      }
      if (emp.room_member_status !== "active") {
        return jsonErr(c, 403, "FORBIDDEN", "Agent employee is not an active member of this room.");
      }
      if (emp.room_role === "agent_readonly") {
        return jsonErr(c, 403, "FORBIDDEN", "Read-only agents cannot execute pack workflow steps.");
      }
      effectiveAgentId = parsedBody.data.agent_id;
    }

    const requiresHumanApproval = manifest.approval_gates.some(
      (gate) => gate.step_id === stepId && gate.requires_human_approval === true,
    );

    const runId = makePackId("psrn");
    const now = new Date().toISOString();
    const status: PackStepRunRow["status"] = requiresHumanApproval
      ? "pending_approval"
      : "completed";
    const completedAt = requiresHumanApproval ? null : now;
    const inputJson = JSON.stringify(parsedBody.data.input ?? {});
    const callerOutput = { ...(parsedBody.data.output ?? {}) };
    delete callerOutput.approved_by;
    delete callerOutput.approved_at;
    delete callerOutput.approval_note;
    const outputJson = JSON.stringify({
      ...callerOutput,
      step_title: step.title,
      owner_role: step.owner_role,
      output_kind: step.output_kind,
      sample_output: step.sample_output,
      awaiting_human_approval: requiresHumanApproval,
    });
    if (
      utf8ByteLength(inputJson) > MAX_STEP_PAYLOAD_BYTES ||
      utf8ByteLength(outputJson) > MAX_STEP_PAYLOAD_BYTES
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Step input or output exceeds 32 KB limit.");
    }

    const inserted = await c.env.DB.prepare(
      `INSERT INTO w4_pack_step_runs (
           id, org_id, room_id, installation_id, step_id, agent_id, status,
           input_json, output_json, created_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
    )
      .bind(
        runId,
        actor.orgId,
        actor.roomId,
        installation.id,
        step.id,
        effectiveAgentId,
        status,
        inputJson,
        outputJson,
        now,
        completedAt,
      )
      .first<PackStepRunRow>();

    await recordRoomActivity(c.env.DB, actor, "w4.pack.step_run", `${manifest.id}:${step.id}`);

    return c.json(
      {
        ok: true,
        step_run: inserted ? serializeStepRun(inserted) : null,
      },
      201,
    );
  });

  registerW4DomainPackRoutes(app);
}
