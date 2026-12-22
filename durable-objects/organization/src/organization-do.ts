import { DurableObject } from "cloudflare:workers";
import {
  isUltraFlagEnabled,
  isV7GatewayEnabled,
  DomainError,
  createId,
  isId,
  randomSecret,
  sha256Hex,
} from "@ai-company/domain";
import {
  actorPermissions,
  decideAuthorization,
  isHumanWorkspaceRole,
  isPermissionCode,
  rolesConflict,
  type ActorType,
  type AuthorityBlock,
  type AuthorityDecision,
  type AuthorityEmployee,
  type AuthorityHumanMember,
  type AuthoritySnapshot,
  type HumanWorkspaceRole,
} from "@ai-company/policy";

interface OrganizationEnv {
  DB: D1Database;
  V7_GATEWAY_ENABLED?: string;
  ENV?: string;
  W7_TEAM_RBAC_V2_ENABLED?: string;
}

const LOCAL_TEST_ENVS = new Set(["local", "test", "development", "vitest"]);

function isLocalTestEnv(env: OrganizationEnv): boolean {
  const normalized = typeof env.ENV === "string" ? env.ENV.trim().toLowerCase() : "";
  return normalized.length > 0 && LOCAL_TEST_ENVS.has(normalized);
}

function isNoSuchTableError(error: unknown, tableName: string): boolean {
  const message = storageText(error).toLowerCase();
  return message.includes("no such table") && message.includes(tableName.toLowerCase());
}

export type OrganizationAuthorizeDecision =
  | AuthorityDecision
  | {
      decision: "DENY";
      reason: "RBAC_CHECK_FAILED" | "STORAGE_ERROR";
      policy_version: number;
    };

export async function isRoomReadonly(
  env: OrganizationEnv,
  orgId: string,
  roomId: string,
  employeeId: string,
) {
  if (!isV7GatewayEnabled(env)) return false;
  return !!(await env.DB.prepare(
    `SELECT 1 FROM room_roles WHERE org_id=? AND room_id=? AND actor_type='employee'
     AND actor_id=? AND role='agent_readonly'`,
  )
    .bind(orgId, roomId, employeeId)
    .first());
}

const OWNER_ONLY_PERMISSIONS = new Set([
  "override.security",
  "organization.policy.manage",
  "runtime.bind",
  "runtime.revoke",
  "agent.remove",
]);

const DELEGATED_GUEST_ROLE_CEILING = new Set([
  "room.read",
  "room.message.send",
  "task.read",
  "task.accept",
  "task.create",
  "artifact.read",
  "artifact.create",
  "artifact.modify",
]);

interface ActorCommand {
  orgId: string;
  actorType: ActorType;
  actorId: string;
}

export interface AdoptPairedGuestCommand {
  orgId: string;
  roomId: string;
  actorId: string;
  employeeId: string;
  roleId: string;
}

export interface RemovePairedGuestCommand {
  orgId: string;
  roomId: string;
  actorId: string;
  employeeId: string;
}

export interface AuthorizeCommand extends ActorCommand {
  action: string;
  resourceType: string;
  resourceId: string;
  creatorId?: string | null;
  implementationActorId?: string | null;
  writeRoomId?: string | null;
}

export interface AssignRoleCommand extends ActorCommand {
  employeeId: string;
  roleId: string;
}

export interface SuspendEmployeeCommand extends ActorCommand {
  employeeId: string;
}

export interface SecurityBlockCommand extends ActorCommand {
  resourceType: string;
  resourceId: string;
  severity: string;
  reason: string;
  evidence?: string | null;
}

export interface BlockCommand extends ActorCommand {
  blockId: string;
  reason?: string;
}

export interface IssueJoinCodeCommand extends ActorCommand {
  employeeId: string;
  scopes: string[];
  ttlSeconds: number;
}

export interface IssueJoinCodeResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  joinId: string | null;
  code: string | null;
  expiresAt: string | null;
  joinToken?: string;
  joinPath?: string;
}

export interface RevokeJoinCodeCommand extends ActorCommand {
  joinId: string;
}

export interface RevokeJoinCodeResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  joinId: string | null;
}

export interface ConsumeJoinCodeCommand {
  orgId: string;
  employeeId: string;
  code: string;
}

export interface JoinConsumeResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  joinId: string | null;
  employeeId: string | null;
  scopes: string[];
}

type MetaRow = {
  org_id: string;
  owner_human_id: string;
  policy_version: number;
};

const SEVERITIES = new Set(["low", "medium", "high", "critical"]);
const JOIN_WINDOW_MS = 60_000;
const JOIN_FAILURE_LIMIT = 5;
const HUMAN_ACCESS_SESSION_MAX_SECONDS = 900;
// OAuth console sessions: one sign-in lasts a working day; revocable like every session.
const HUMAN_OAUTH_SESSION_MAX_SECONDS = 8 * 3600;

type JoinRow = {
  id: string;
  employee_id: string;
  status: string;
  expires_at: string;
  scopes: string;
};

type FailureRow = {
  window_started_at: number;
  failures: number;
};

type ClaimKind = "active" | "expired" | "revoked" | "consumed" | "missing";

function deny(reason: AuthorityDecision["reason"], policyVersion: number): AuthorityDecision {
  return { decision: "DENY", reason, policy_version: policyVersion };
}

function allow(policyVersion: number): AuthorityDecision {
  return {
    decision: "ALLOW",
    reason: "ALLOWED",
    policy_version: policyVersion,
  };
}

export class OrganizationDO extends DurableObject<OrganizationEnv> {
  private cachedSnapshot: AuthoritySnapshot | null = null;
  private hydratingPromise: Promise<boolean> | null = null;
  private lockedCache: { value: boolean; expiresAt: number } | null = null;
  private mutationChain: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: OrganizationEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  private invalidateSnapshot(): void {
    this.cachedSnapshot = null;
  }

  invalidateControlCache(): void {
    this.lockedCache = null;
  }

  private async isOrgLocked(orgId: string): Promise<boolean> {
    const now = Date.now();
    if (this.lockedCache && this.lockedCache.expiresAt > now) {
      return this.lockedCache.value;
    }
    const ctl = await this.env.DB.prepare("SELECT locked FROM platform_org_controls WHERE org_id=?")
      .bind(orgId)
      .first<{ locked: number }>();
    const locked = ctl?.locked === 1;
    this.lockedCache = { value: locked, expiresAt: now + 5_000 };
    return locked;
  }

  async purgeRoomBlocks(orgId: string, roomId: string, cutoff: number) {
    if (
      !isV7GatewayEnabled(this.env) ||
      this.boundary(orgId) ||
      !(await this.env.DB.prepare(
        "SELECT 1 FROM claimed_room_purges WHERE org_id=? AND room_id=? AND started_ms<=?+2592000000",
      )
        .bind(orgId, roomId, cutoff)
        .first())
    )
      return false;
    const blocks = await this.env.DB.prepare(
      "SELECT id FROM room_purge_blocks WHERE org_id=? AND room_id=?",
    )
      .bind(orgId, roomId)
      .all<{ id: string }>();
    this.ctx.storage.transactionSync(() => {
      for (const { id } of blocks.results) {
        this.ctx.storage.sql.exec("DELETE FROM security_overrides WHERE block_id=?", id);
        this.ctx.storage.sql.exec("DELETE FROM security_blocks WHERE id=?", id);
      }
    });
    return true;
  }

  async authorize(command: AuthorizeCommand): Promise<OrganizationAuthorizeDecision> {
    const boundary = this.boundary(command.orgId);
    if (boundary) {
      return boundary;
    }
    if (!(await this.ensureHydrated(command.orgId))) {
      return deny("TENANT_BOUNDARY", 0);
    }
    if (await this.isOrgLocked(command.orgId)) {
      return deny("NO_PERMISSION", this.snapshot().policyVersion);
    }
    const { orgId, actorType, actorId, action, resourceType, resourceId } = command;
    if (actorType === "employee" && isV7GatewayEnabled(this.env)) {
      let roomId = command.writeRoomId;
      if (resourceType === "room" && !action.endsWith(".read")) roomId = resourceId;
      // Workflow RPCs only carry a task ID. TaskDO supplies its own canonical room.
      if (resourceType === "task" && roomId === undefined && !action.endsWith(".read")) {
        roomId = await this.env.DB.prepare("SELECT room_id FROM tasks WHERE org_id=? AND id=?")
          .bind(orgId, resourceId)
          .first<string>("room_id");
      }
      if (roomId && (await isRoomReadonly(this.env, orgId, roomId, actorId)))
        return deny("NO_PERMISSION", this.policyVersion());
    }
    const snap = this.snapshot();
    if (
      actorType === "human" &&
      actorId !== snap.ownerHumanId &&
      isUltraFlagEnabled(this.env, "W7_TEAM_RBAC_V2_ENABLED")
    ) {
      let w7Row: { role: string; room_scope_json: string } | null;
      try {
        w7Row = await this.env.DB.prepare(
          `SELECT role, room_scope_json
           FROM w7_org_role_bindings
           WHERE org_id = ? AND user_id = ? AND status = 'active'
           ORDER BY updated_at DESC, id ASC
           LIMIT 1`,
        )
          .bind(orgId, actorId)
          .first<{ role: string; room_scope_json: string }>();
      } catch (error) {
        if (isLocalTestEnv(this.env) && isNoSuchTableError(error, "w7_org_role_bindings")) {
          w7Row = null;
        } else {
          return {
            decision: "DENY",
            reason: "RBAC_CHECK_FAILED",
            policy_version: snap.policyVersion,
          };
        }
      }
      if (w7Row?.role === "billing") {
        return deny("NO_PERMISSION", snap.policyVersion);
      }
      if (w7Row?.role === "guest") {
        const guestAllowedActions = new Set([
          "room.read",
          "room.message.send",
          "task.read",
          "task.create",
          "artifact.read",
          "artifact.comment",
        ]);
        if (!guestAllowedActions.has(action)) {
          return deny("NO_PERMISSION", snap.policyVersion);
        }
        let targetRoomId = command.writeRoomId ?? null;
        if (!targetRoomId && resourceType === "room") {
          targetRoomId = resourceId;
        }
        if (!targetRoomId && resourceType === "task" && resourceId) {
          try {
            targetRoomId =
              (await this.env.DB.prepare("SELECT room_id FROM tasks WHERE org_id=? AND id=?")
                .bind(orgId, resourceId)
                .first<string>("room_id")) ?? null;
          } catch (error) {
            if (isLocalTestEnv(this.env) && isNoSuchTableError(error, "tasks")) {
              targetRoomId = null;
            } else {
              return {
                decision: "DENY",
                reason: "RBAC_CHECK_FAILED",
                policy_version: snap.policyVersion,
              };
            }
          }
        }
        if (!targetRoomId && resourceType === "artifact" && resourceId) {
          try {
            targetRoomId =
              (await this.env.DB.prepare("SELECT room_id FROM artifacts WHERE org_id=? AND id=?")
                .bind(orgId, resourceId)
                .first<string>("room_id")) ?? null;
          } catch (error) {
            if (isLocalTestEnv(this.env) && isNoSuchTableError(error, "artifacts")) {
              targetRoomId = null;
            } else {
              return {
                decision: "DENY",
                reason: "RBAC_CHECK_FAILED",
                policy_version: snap.policyVersion,
              };
            }
          }
        }
        let roomScope: string[] = [];
        try {
          const parsed: unknown = JSON.parse(w7Row.room_scope_json);
          if (Array.isArray(parsed)) {
            roomScope = parsed.filter((v): v is string => typeof v === "string");
          }
        } catch {
          roomScope = [];
        }
        if (!targetRoomId || !roomScope.includes(targetRoomId)) {
          return deny("NO_PERMISSION", snap.policyVersion);
        }
        const member = snap.humanMembers?.get(actorId);
        if (!member || member.status !== "active") {
          return deny("NO_PERMISSION", snap.policyVersion);
        }
        const scopedMembers = new Map(snap.humanMembers);
        scopedMembers.set(actorId, { role: "member", status: "active" });
        return decideAuthorization({ ...snap, humanMembers: scopedMembers }, command);
      }
    }
    return decideAuthorization(snap, command);
  }

  // Trusted RPC bootstrap only; HTTP never accepts a claimed human identity.
  async issueHumanSession(command: ActorCommand & { ttlSeconds: number }) {
    return this.issueSession(command, command.ttlSeconds, 3600, null, "trusted_rpc");
  }

  // Called only after the Worker verified a Cloudflare Access JWT and resolved the
  // operator-provisioned identity mapping server-side.
  async issueAccessHumanSession(command: {
    orgId: string;
    userId: string;
    identityId: string;
    ttlSeconds: number;
  }) {
    if (!/^hid_[0-9a-f]{32}$/.test(command.identityId)) {
      return {
        decision: "DENY" as const,
        reason: "INVALID_INPUT",
        token: null,
        sessionId: null,
      };
    }
    return this.issueSession(
      { orgId: command.orgId, actorType: "human", actorId: command.userId },
      command.ttlSeconds,
      HUMAN_ACCESS_SESSION_MAX_SECONDS,
      command.identityId,
      "cloudflare_access",
    );
  }

  // OAuth sessions require an explicit owner-created workspace link.
  async issueOAuthHumanSession(command: {
    orgId: string;
    userId: string;
    oauthIdentityId: string;
    ttlSeconds: number;
  }) {
    // M5: the explicit tenant boundary check runs before any database read.
    if (this.boundary(command.orgId)) {
      return {
        decision: "DENY" as const,
        reason: "TENANT_BOUNDARY",
        token: null,
        sessionId: null,
      };
    }
    if (!/^oauth_[0-9a-f]{32}$/.test(command.oauthIdentityId)) {
      return {
        decision: "DENY" as const,
        reason: "INVALID_INPUT",
        token: null,
        sessionId: null,
      };
    }
    const link = await this.env.DB.prepare(
      `SELECT 1 AS ok
       FROM oauth_workspace_links l
       JOIN oauth_identities oi ON oi.id = l.oauth_identity_id
       JOIN organizations o ON o.id = l.org_id
       WHERE l.org_id = ? AND l.oauth_identity_id = ? AND oi.user_id = ?
         AND o.created_by_user_id = ? AND o.status = 'active'`,
    )
      .bind(command.orgId, command.oauthIdentityId, command.userId, command.userId)
      .first();
    if (!link) {
      return {
        decision: "DENY" as const,
        reason: "OAUTH_LINK_REQUIRED",
        token: null,
        sessionId: null,
      };
    }
    return this.issueSession(
      { orgId: command.orgId, actorType: "human", actorId: command.userId },
      command.ttlSeconds,
      HUMAN_OAUTH_SESSION_MAX_SECONDS,
      null,
      "trusted_rpc",
      command.oauthIdentityId,
    );
  }

  async issueOtpHumanSession(command: { orgId: string; userId: string; ttlSeconds: number }) {
    if (this.boundary(command.orgId) || !isId(command.userId, "usr")) {
      return {
        decision: "DENY" as const,
        reason: "TENANT_BOUNDARY",
        token: null,
        sessionId: null,
      };
    }
    return this.issueSession(
      { orgId: command.orgId, actorType: "human", actorId: command.userId },
      command.ttlSeconds,
      HUMAN_OAUTH_SESSION_MAX_SECONDS,
      null,
      "trusted_rpc",
    );
  }

  async upsertHumanMember(command: {
    orgId: string;
    actorType: ActorType;
    actorId: string;
    targetUserId: string;
    role: HumanWorkspaceRole;
  }): Promise<AuthorityDecision> {
    const boundary = this.boundary(command.orgId);
    if (boundary) return boundary;
    if (!(await this.ensureHydrated(command.orgId))) return deny("TENANT_BOUNDARY", 0);
    if (
      command.actorType !== "human" ||
      !isId(command.targetUserId, "usr") ||
      !isHumanWorkspaceRole(command.role)
    ) {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    const snap = this.snapshot();
    const callerRole = this.humanRoleOf(snap, command.actorId);
    if (callerRole !== "owner" && callerRole !== "admin") {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    // L5: Only the primary organization owner may assign the 'owner' role to another user.
    if (command.role === "owner" && command.actorId !== snap.ownerHumanId) {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    if (command.targetUserId === snap.ownerHumanId && command.role !== "owner") {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    const existingTargetRole = this.humanRoleOf(snap, command.targetUserId);
    if (callerRole === "admin") {
      if (
        command.role === "owner" ||
        command.role === "admin" ||
        existingTargetRole === "owner" ||
        existingTargetRole === "admin"
      ) {
        return deny("NO_PERMISSION", this.policyVersion());
      }
    }
    const ROLE_RANK: Record<HumanWorkspaceRole, number> = {
      viewer: 1,
      member: 2,
      admin: 3,
      owner: 4,
    };
    const isDemotion =
      existingTargetRole !== null && ROLE_RANK[command.role] < ROLE_RANK[existingTargetRole];
    const userExists = await this.env.DB.prepare(`SELECT id FROM human_users WHERE id = ?`)
      .bind(command.targetUserId)
      .first<{ id: string }>();
    if (!userExists) {
      return deny("TENANT_BOUNDARY", this.policyVersion());
    }
    const prev = this.ctx.storage.sql
      .exec<{ role: string; status: string }>(
        `SELECT role, status FROM human_memberships WHERE user_id = ?`,
        command.targetUserId,
      )
      .toArray()[0];
    const applied = this.apply(() =>
      this.withVersion(() => {
        this.ctx.storage.sql.exec(
          `INSERT INTO human_memberships (user_id, role, status) VALUES (?, ?, 'active')
           ON CONFLICT(user_id) DO UPDATE SET role = excluded.role, status = 'active'`,
          command.targetUserId,
          command.role,
        );
        return () => {
          if (prev) {
            this.ctx.storage.sql.exec(
              `UPDATE human_memberships SET role = ?, status = ? WHERE user_id = ?`,
              prev.role,
              prev.status,
              command.targetUserId,
            );
          } else {
            this.ctx.storage.sql.exec(
              `DELETE FROM human_memberships WHERE user_id = ?`,
              command.targetUserId,
            );
          }
        };
      }),
    );
    if (!applied) return allow(this.policyVersion());
    const at = this.now();
    const statements: D1PreparedStatement[] = [
      this.env.DB.prepare(
        `INSERT INTO organization_human_memberships
           (id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
         ON CONFLICT(org_id, user_id) DO UPDATE SET
           role = excluded.role,
           status = 'active',
           updated_at = excluded.updated_at`,
      ).bind(
        `hmem_${crypto.randomUUID().replaceAll("-", "")}`,
        command.orgId,
        command.targetUserId,
        command.role,
        command.actorId,
        at,
        at,
      ),
      this.policyProjection(command.orgId, applied.version),
    ];
    // M2: Demoting a member revokes all PATs and OAuth tokens they created in this org.
    if (isDemotion) {
      statements.push(
        this.env.DB.prepare(
          `UPDATE gateway_tokens SET revoked_at = ?
           WHERE org_id = ? AND created_by_user_id = ? AND revoked_at IS NULL`,
        ).bind(at, command.orgId, command.targetUserId),
        this.env.DB.prepare(
          `UPDATE mcp_oauth_grants SET status = 'denied'
           WHERE org_id = ? AND created_by_user_id = ? AND status IN ('pending', 'approved')`,
        ).bind(command.orgId, command.targetUserId),
      );
    }
    await this.project(applied, statements);
    return allow(applied.version);
  }

  async transferOwnership(command: {
    orgId: string;
    actorType: ActorType;
    actorId: string;
    targetUserId: string;
  }): Promise<AuthorityDecision> {
    const boundary = this.boundary(command.orgId);
    if (boundary) return boundary;
    if (!(await this.ensureHydrated(command.orgId))) return deny("TENANT_BOUNDARY", 0);
    if (command.actorType !== "human" || !isId(command.targetUserId, "usr")) {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    const snap = this.snapshot();
    if (command.actorId !== snap.ownerHumanId || command.targetUserId === snap.ownerHumanId) {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    const prevOwnerId = snap.ownerHumanId;
    let targetRow =
      this.ctx.storage.sql
        .exec<{ role: string; status: string }>(
          `SELECT role, status FROM human_memberships WHERE user_id = ?`,
          command.targetUserId,
        )
        .toArray()[0] ?? null;
    if (!targetRow || targetRow.status !== "active") {
      targetRow = await this.syncHumanMemberFromD1IfMissing(command.orgId, command.targetUserId);
    }
    if (!targetRow || targetRow.status !== "active") {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    const hadPriorTargetRow = Boolean(snap.humanMembers?.has(command.targetUserId));
    const d1TargetRow = await this.env.DB.prepare(
      `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(command.orgId, command.targetUserId)
      .first<{ status: string }>();
    if (d1TargetRow && d1TargetRow.status !== "active") {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    const prevOwnerRow =
      this.ctx.storage.sql
        .exec<{ role: string; status: string }>(
          `SELECT role, status FROM human_memberships WHERE user_id = ?`,
          prevOwnerId,
        )
        .toArray()[0] ?? null;

    const applied = this.apply(() =>
      this.withVersion(() => {
        this.ctx.storage.sql.exec(`UPDATE meta SET owner_human_id = ?`, command.targetUserId);
        this.ctx.storage.sql.exec(
          `INSERT INTO human_memberships (user_id, role, status) VALUES (?, 'owner', 'active')
           ON CONFLICT(user_id) DO UPDATE SET role = 'owner', status = 'active'`,
          command.targetUserId,
        );
        this.ctx.storage.sql.exec(
          `INSERT INTO human_memberships (user_id, role, status) VALUES (?, 'admin', 'active')
           ON CONFLICT(user_id) DO UPDATE SET role = 'admin', status = 'active'`,
          prevOwnerId,
        );
        return () => {
          this.ctx.storage.sql.exec(`UPDATE meta SET owner_human_id = ?`, prevOwnerId);
          if (hadPriorTargetRow) {
            this.ctx.storage.sql.exec(
              `UPDATE human_memberships SET role = ?, status = ? WHERE user_id = ?`,
              targetRow.role,
              targetRow.status,
              command.targetUserId,
            );
          } else {
            this.ctx.storage.sql.exec(
              `DELETE FROM human_memberships WHERE user_id = ?`,
              command.targetUserId,
            );
          }
          if (prevOwnerRow) {
            this.ctx.storage.sql.exec(
              `UPDATE human_memberships SET role = ?, status = ? WHERE user_id = ?`,
              prevOwnerRow.role,
              prevOwnerRow.status,
              prevOwnerId,
            );
          } else {
            this.ctx.storage.sql.exec(
              `DELETE FROM human_memberships WHERE user_id = ?`,
              prevOwnerId,
            );
          }
        };
      }),
    );
    if (!applied) return allow(this.policyVersion());

    const at = this.now();
    const statements: D1PreparedStatement[] = [
      this.env.DB.prepare(
        `UPDATE organizations
         SET created_by_user_id = ?, updated_at = ?
         WHERE id = ? AND created_by_user_id = ? AND status = 'active'`,
      ).bind(command.targetUserId, at, command.orgId, prevOwnerId),
      this.env.DB.prepare(
        `UPDATE billing_subscriptions
         SET user_id = ?, updated_at = ?
         WHERE org_id = ? AND user_id = ?`,
      ).bind(command.targetUserId, at, command.orgId, prevOwnerId),
      this.env.DB.prepare(
        `UPDATE human_cookie_sessions
         SET revoked_at = ?
         WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
      ).bind(at, command.orgId, prevOwnerId),
      this.env.DB.prepare(
        `INSERT INTO oauth_workspace_links (oauth_identity_id, org_id, linked_by_user_id, created_at)
         SELECT oi.id, ?, ?, ?
         FROM oauth_identities oi
         WHERE oi.user_id = ?
         ON CONFLICT(oauth_identity_id, org_id) DO NOTHING`,
      ).bind(command.orgId, command.targetUserId, at, command.targetUserId),
      this.env.DB.prepare(
        `INSERT INTO organization_human_memberships
           (id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'owner', 'active', ?, ?, ?)
         ON CONFLICT(org_id, user_id) DO UPDATE SET
           role = 'owner',
           status = 'active',
           updated_at = excluded.updated_at`,
      ).bind(
        `hmem_${crypto.randomUUID().replaceAll("-", "")}`,
        command.orgId,
        command.targetUserId,
        prevOwnerId,
        at,
        at,
      ),
      this.env.DB.prepare(
        `INSERT INTO organization_human_memberships
           (id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'admin', 'active', ?, ?, ?)
         ON CONFLICT(org_id, user_id) DO UPDATE SET
           role = 'admin',
           status = 'active',
           updated_at = excluded.updated_at`,
      ).bind(
        `hmem_${crypto.randomUUID().replaceAll("-", "")}`,
        command.orgId,
        prevOwnerId,
        command.targetUserId,
        at,
        at,
      ),
      this.env.DB.prepare(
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
        `w7rb_${crypto.randomUUID().replaceAll("-", "")}`,
        command.orgId,
        command.targetUserId,
        prevOwnerId,
        at,
        at,
      ),
      this.env.DB.prepare(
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
        `w7rb_${crypto.randomUUID().replaceAll("-", "")}`,
        command.orgId,
        prevOwnerId,
        command.targetUserId,
        at,
        at,
      ),
      this.env.DB.prepare(
        `UPDATE gateway_tokens SET revoked_at = ?
         WHERE org_id = ? AND created_by_user_id = ? AND revoked_at IS NULL`,
      ).bind(at, command.orgId, prevOwnerId),
      this.env.DB.prepare(
        `UPDATE mcp_oauth_grants SET status = 'denied'
         WHERE org_id = ? AND created_by_user_id = ? AND status IN ('pending', 'approved')`,
      ).bind(command.orgId, prevOwnerId),
      this.policyProjection(command.orgId, applied.version),
    ];

    await this.project(applied, statements);
    return allow(applied.version);
  }

  async removeHumanMember(command: {
    orgId: string;
    actorType: ActorType;
    actorId: string;
    targetUserId: string;
  }): Promise<AuthorityDecision> {
    const boundary = this.boundary(command.orgId);
    if (boundary) return boundary;
    if (!(await this.ensureHydrated(command.orgId))) return deny("TENANT_BOUNDARY", 0);
    if (command.actorType !== "human" || !isId(command.targetUserId, "usr")) {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    const snap = this.snapshot();
    if (command.targetUserId === snap.ownerHumanId) {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    const callerRole = this.humanRoleOf(snap, command.actorId);
    const targetRole = this.humanRoleOf(snap, command.targetUserId);
    if (callerRole !== "owner" && callerRole !== "admin") {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    if (callerRole === "admin" && (targetRole === "owner" || targetRole === "admin")) {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    const prev = this.ctx.storage.sql
      .exec<{ role: string; status: string }>(
        `SELECT role, status FROM human_memberships WHERE user_id = ?`,
        command.targetUserId,
      )
      .toArray()[0];
    if (!prev || prev.status === "removed") {
      return allow(this.policyVersion());
    }
    const applied = this.apply(() =>
      this.withVersion(() => {
        this.ctx.storage.sql.exec(
          `UPDATE human_memberships SET status = 'removed' WHERE user_id = ?`,
          command.targetUserId,
        );
        return () => {
          this.ctx.storage.sql.exec(
            `UPDATE human_memberships SET role = ?, status = ? WHERE user_id = ?`,
            prev.role,
            prev.status,
            command.targetUserId,
          );
        };
      }),
    );
    if (!applied) return allow(this.policyVersion());
    const at = this.now();
    await this.project(applied, [
      this.env.DB.prepare(
        `UPDATE organization_human_memberships
         SET status = 'removed', updated_at = ?
         WHERE org_id = ? AND user_id = ?`,
      ).bind(at, command.orgId, command.targetUserId),
      this.env.DB.prepare(
        `UPDATE human_sessions SET revoked_at = ?
         WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
      ).bind(at, command.orgId, command.targetUserId),
      this.env.DB.prepare(
        `UPDATE human_cookie_sessions SET revoked_at = ?
         WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
      ).bind(at, command.orgId, command.targetUserId),
      // M2: Removing a member immediately revokes all PATs and OAuth tokens they created.
      this.env.DB.prepare(
        `UPDATE gateway_tokens SET revoked_at = ?
         WHERE org_id = ? AND created_by_user_id = ? AND revoked_at IS NULL`,
      ).bind(at, command.orgId, command.targetUserId),
      this.env.DB.prepare(
        `UPDATE mcp_oauth_grants SET status = 'denied'
         WHERE org_id = ? AND created_by_user_id = ? AND status IN ('pending', 'approved')`,
      ).bind(command.orgId, command.targetUserId),
      this.env.DB.prepare(
        `UPDATE w7_org_role_bindings
         SET status = 'revoked', updated_at = ?
         WHERE org_id = ? AND user_id = ?`,
      ).bind(at, command.orgId, command.targetUserId),
      this.env.DB.prepare(
        `DELETE FROM w7_org_group_members
         WHERE org_id = ? AND user_id = ?`,
      ).bind(command.orgId, command.targetUserId),
      this.env.DB.prepare(
        `UPDATE w7_ownership_transfers
         SET status = 'cancelled'
         WHERE org_id = ? AND status = 'pending' AND (from_user_id = ? OR to_user_id = ?)`,
      ).bind(command.orgId, command.targetUserId, command.targetUserId),
      this.env.DB.prepare(
        `DELETE FROM room_roles
         WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
      ).bind(command.orgId, command.targetUserId),
      this.policyProjection(command.orgId, applied.version),
    ]);
    return allow(applied.version);
  }

  async upsertScimProfile(input: {
    orgId: string;
    userId: string;
    userName: string;
    externalId: string | null;
  }): Promise<{ ok: true } | { ok: false; reason: "USER_NAME_CONFLICT" }> {
    if (this.boundary(input.orgId)) {
      throw new DomainError("FORBIDDEN", "Tenant boundary mismatch.");
    }
    const normalizedName = input.userName.trim();
    const normalizedLower = normalizedName.toLowerCase();
    const normalizedExternalId =
      input.externalId !== null && input.externalId.trim().length > 0
        ? input.externalId.trim()
        : null;

    const existingByName =
      this.ctx.storage.sql
        .exec<{ user_id: string }>(
          `SELECT user_id FROM w7_scim_profiles WHERE org_id = ? AND user_name_lower = ? LIMIT 1`,
          input.orgId,
          normalizedLower,
        )
        .toArray()[0] ?? null;

    let staleConflictUserId: string | null = null;
    if (existingByName && existingByName.user_id !== input.userId) {
      const [orgOwner, memberRow] = await Promise.all([
        this.env.DB.prepare(
          `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
        )
          .bind(input.orgId)
          .first<{ created_by_user_id: string }>(),
        this.env.DB.prepare(
          `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
        )
          .bind(input.orgId, existingByName.user_id)
          .first<{ status: string }>(),
      ]);
      const isPrimary = orgOwner?.created_by_user_id === existingByName.user_id;
      const isNonRemoved =
        (isPrimary && (!memberRow || memberRow.status !== "removed")) ||
        (memberRow !== null && memberRow.status !== "removed");
      if (isNonRemoved) {
        return { ok: false, reason: "USER_NAME_CONFLICT" };
      }
      staleConflictUserId = existingByName.user_id;
    }

    if (!staleConflictUserId && (!existingByName || existingByName.user_id === input.userId)) {
      const fallbackRows = await this.env.DB.prepare(
        `SELECT m.user_id
         FROM organization_human_memberships m
         JOIN human_users u ON u.id = m.user_id
         WHERE m.org_id = ? AND m.status != 'removed' AND m.user_id != ? AND lower(u.display_name) = ?`,
      )
        .bind(input.orgId, input.userId, normalizedLower)
        .all<{ user_id: string }>();
      for (const row of fallbackRows.results ?? []) {
        const customProfile =
          this.ctx.storage.sql
            .exec<{ user_name_lower: string }>(
              `SELECT user_name_lower FROM w7_scim_profiles WHERE org_id = ? AND user_id = ? LIMIT 1`,
              input.orgId,
              row.user_id,
            )
            .toArray()[0] ?? null;
        if (!customProfile || customProfile.user_name_lower === normalizedLower) {
          return { ok: false, reason: "USER_NAME_CONFLICT" };
        }
      }
    }

    const updatedAt = this.now();
    this.ctx.storage.transactionSync(() => {
      if (staleConflictUserId) {
        this.ctx.storage.sql.exec(
          `DELETE FROM w7_scim_profiles WHERE org_id = ? AND user_id = ?`,
          input.orgId,
          staleConflictUserId,
        );
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO w7_scim_profiles (org_id, user_id, user_name, user_name_lower, external_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id, user_id) DO UPDATE SET
           user_name = excluded.user_name,
           user_name_lower = excluded.user_name_lower,
           external_id = excluded.external_id,
           updated_at = excluded.updated_at`,
        input.orgId,
        input.userId,
        normalizedName,
        normalizedLower,
        normalizedExternalId,
        updatedAt,
      );
    });
    return { ok: true };
  }

  async listScimProfiles(
    orgId: string,
  ): Promise<Array<{ userId: string; userName: string; externalId: string | null }>> {
    if (this.boundary(orgId)) {
      return [];
    }
    return this.ctx.storage.sql
      .exec<{ user_id: string; user_name: string; external_id: string | null }>(
        `SELECT user_id, user_name, external_id FROM w7_scim_profiles WHERE org_id = ?`,
        orgId,
      )
      .toArray()
      .map((row) => ({
        userId: row.user_id,
        userName: row.user_name,
        externalId: row.external_id,
      }));
  }

  async deleteScimProfile(orgId: string, userId: string): Promise<void> {
    if (this.boundary(orgId)) {
      return;
    }
    this.ctx.storage.sql.exec(
      `DELETE FROM w7_scim_profiles WHERE org_id = ? AND user_id = ?`,
      orgId,
      userId,
    );
  }

  async getAuditExportCursor(orgId: string, exportId: string): Promise<number | null> {
    if (this.boundary(orgId)) {
      return null;
    }
    const row =
      this.ctx.storage.sql
        .exec<{ last_seq: number }>(
          `SELECT last_seq FROM w7_audit_export_cursors WHERE org_id = ? AND export_id = ? LIMIT 1`,
          orgId,
          exportId,
        )
        .toArray()[0] ?? null;
    return row ? Number(row.last_seq) : null;
  }

  async setAuditExportCursor(orgId: string, exportId: string, lastSeq: number): Promise<void> {
    if (this.boundary(orgId)) {
      return;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO w7_audit_export_cursors (org_id, export_id, last_seq, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(org_id, export_id) DO UPDATE SET
         last_seq = excluded.last_seq,
         updated_at = excluded.updated_at`,
      orgId,
      exportId,
      lastSeq,
      this.now(),
    );
  }

  async deleteAuditExportCursor(orgId: string, exportId: string): Promise<void> {
    if (this.boundary(orgId)) {
      return;
    }
    this.ctx.storage.sql.exec(
      `DELETE FROM w7_audit_export_cursors WHERE org_id = ? AND export_id = ?`,
      orgId,
      exportId,
    );
  }

  private humanRoleOf(snapshot: AuthoritySnapshot, userId: string): HumanWorkspaceRole | null {
    if (userId === snapshot.ownerHumanId) return "owner";
    const m = snapshot.humanMembers?.get(userId);
    return m && m.status === "active" ? m.role : null;
  }

  async verifyHumanSession(command: { orgId: string; token: string; allowTotpPending?: boolean }) {
    if (this.boundary(command.orgId) || !/^hum_[0-9a-f]{64}$/.test(command.token)) {
      return {
        decision: "DENY" as const,
        reason: "SESSION_INVALID",
        userId: null,
        sessionId: null,
        expiresAt: null as string | null,
        totpVerified: false,
      };
    }
    let row: { id: string; user_id: string; expires_at: string; created_at: string } | null;
    try {
      row = await this.env.DB.prepare(
        `SELECT s.id, s.user_id, s.expires_at, s.created_at FROM human_sessions s
         JOIN organizations o ON o.id = s.org_id AND o.status = 'active'
         LEFT JOIN human_identities i ON i.id = s.identity_id
         WHERE s.org_id = ? AND s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
           AND (o.created_by_user_id = s.user_id OR EXISTS (
             SELECT 1 FROM organization_human_memberships m
             WHERE m.org_id = s.org_id AND m.user_id = s.user_id AND m.status = 'active'
           ))
           AND (s.identity_id IS NULL OR (i.status = 'active' AND i.user_id = s.user_id))
           AND (s.oauth_identity_id IS NULL OR EXISTS (
             SELECT 1 FROM oauth_workspace_links l
             JOIN oauth_identities oi ON oi.id = l.oauth_identity_id
             WHERE l.org_id = s.org_id AND l.oauth_identity_id = s.oauth_identity_id
               AND oi.user_id = s.user_id
           ))`,
      )
        .bind(command.orgId, await sha256Hex(command.token), this.now())
        .first<{ id: string; user_id: string; expires_at: string; created_at: string }>();
    } catch {
      return {
        decision: "DENY" as const,
        reason: "STORAGE_ERROR",
        userId: null,
        sessionId: null,
        expiresAt: null as string | null,
        totpVerified: false,
      };
    }
    if (!row || this.isSessionSupersededByRevocation(row.user_id, row.id, row.created_at)) {
      return {
        decision: "DENY" as const,
        reason: "SESSION_INVALID",
        userId: null,
        sessionId: null,
        expiresAt: null as string | null,
        totpVerified: false,
      };
    }

    let totpVerified = false;
    if (!command.allowTotpPending) {
      let hasActiveTotp: boolean;
      try {
        const factor = await this.env.DB.prepare(
          `SELECT 1 AS active FROM human_totp_factors WHERE user_id = ? AND status = 'active' LIMIT 1`,
        )
          .bind(row.user_id)
          .first<{ active: number }>();
        hasActiveTotp = Boolean(factor?.active);
      } catch (error) {
        if (isLocalTestEnv(this.env) && isNoSuchTableError(error, "human_totp_factors")) {
          hasActiveTotp = false;
        } else {
          return {
            decision: "DENY" as const,
            reason: "TOTP_CHECK_FAILED",
            userId: null,
            sessionId: null,
            expiresAt: null as string | null,
            totpVerified: false,
          };
        }
      }
      if (hasActiveTotp) {
        const verifiedRow =
          this.ctx.storage.sql
            .exec<{ session_id: string }>(
              `SELECT session_id FROM totp_verified_sessions WHERE session_id = ? AND user_id = ? LIMIT 1`,
              row.id,
              row.user_id,
            )
            .toArray()[0] ?? null;
        if (!verifiedRow) {
          return {
            decision: "DENY" as const,
            reason: "TOTP_REQUIRED",
            userId: null,
            sessionId: null,
            expiresAt: null as string | null,
            totpVerified: false,
          };
        }
        totpVerified = true;
      }
    }

    return {
      decision: "ALLOW" as const,
      reason: "ALLOWED",
      userId: row.user_id,
      sessionId: row.id,
      expiresAt: row.expires_at,
      totpVerified,
    };
  }

  async markHumanSessionTotpVerified(command: {
    orgId: string;
    sessionId: string;
    userId: string;
  }): Promise<{ ok: boolean }> {
    if (this.boundary(command.orgId) || !command.sessionId || !isId(command.userId, "usr")) {
      return { ok: false };
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO totp_verified_sessions (session_id, user_id, verified_at)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         user_id = excluded.user_id,
         verified_at = excluded.verified_at`,
      command.sessionId,
      command.userId,
      this.now(),
    );
    return { ok: true };
  }

  private getUserRevocation(
    userId: string,
  ): { revoked_before: string; exempt_session_id: string | null } | null {
    return (
      this.ctx.storage.sql
        .exec<{ revoked_before: string; exempt_session_id: string | null }>(
          `SELECT revoked_before, exempt_session_id
           FROM user_session_revocations
           WHERE user_id = ?
           LIMIT 1`,
          userId,
        )
        .toArray()[0] ?? null
    );
  }

  private isSessionSupersededByRevocation(
    userId: string,
    sessionId: string,
    createdAt: string,
  ): boolean {
    const revocation = this.getUserRevocation(userId);
    if (!revocation) return false;
    if (revocation.exempt_session_id && revocation.exempt_session_id === sessionId) {
      return false;
    }
    return createdAt <= revocation.revoked_before;
  }

  // Revokes all other human sessions' TOTP verification state and bumps the per-user revocation timestamp.
  async revokeOtherHumanSessions(command: {
    orgId: string;
    userId: string;
    keepSessionId?: string | null;
    revokedAt?: string;
  }): Promise<{ ok: boolean; revokedBefore: string | null }> {
    if (this.boundary(command.orgId) || !isId(command.userId, "usr")) {
      return { ok: false, revokedBefore: null };
    }
    const requestedMs = command.revokedAt ? Date.parse(command.revokedAt) : Number.NaN;
    const baseMs = Number.isFinite(requestedMs) ? requestedMs : Date.now();
    const keepSessionId =
      typeof command.keepSessionId === "string" && command.keepSessionId.trim().length > 0
        ? command.keepSessionId.trim()
        : null;
    let effectiveIso = new Date(baseMs).toISOString();
    this.ctx.storage.transactionSync(() => {
      const existing = this.getUserRevocation(command.userId);
      const prevMs = existing ? Date.parse(existing.revoked_before) : Number.NaN;
      const nextMs = Number.isFinite(prevMs) && prevMs >= baseMs ? prevMs + 1 : baseMs;
      effectiveIso = new Date(nextMs).toISOString();
      if (keepSessionId) {
        this.ctx.storage.sql.exec(
          `DELETE FROM totp_verified_sessions WHERE user_id = ? AND session_id != ?`,
          command.userId,
          keepSessionId,
        );
      } else {
        this.ctx.storage.sql.exec(
          `DELETE FROM totp_verified_sessions WHERE user_id = ?`,
          command.userId,
        );
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO user_session_revocations (user_id, revoked_before, exempt_session_id)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           revoked_before = excluded.revoked_before,
           exempt_session_id = excluded.exempt_session_id`,
        command.userId,
        effectiveIso,
        keepSessionId,
      );
    });
    return { ok: true, revokedBefore: effectiveIso };
  }

  async revokeHumanSession(command: ActorCommand & { sessionId: string }) {
    const gate = await this.gate(command, "runtime.bind");
    if (gate.decision === "DENY") return gate;
    if (command.actorType !== "human") return deny("NO_PERMISSION", gate.policy_version);
    this.ctx.storage.sql.exec(
      `DELETE FROM totp_verified_sessions WHERE session_id = ?`,
      command.sessionId,
    );
    await this.revokeSession(command.orgId, command.sessionId, command.actorId);
    return gate;
  }

  // Self-revocation by bearer token; a session can always end itself.
  async revokeHumanSessionToken(command: { orgId: string; token: string }) {
    const verified = await this.verifyHumanSession({ ...command, allowTotpPending: true });
    if (verified.decision === "DENY" || !verified.sessionId || !verified.userId) {
      return {
        decision: "DENY" as const,
        reason: "SESSION_INVALID",
        sessionId: null,
      };
    }
    this.ctx.storage.sql.exec(
      `DELETE FROM totp_verified_sessions WHERE session_id = ?`,
      verified.sessionId,
    );
    await this.revokeSession(command.orgId, verified.sessionId, verified.userId);
    return {
      decision: "ALLOW" as const,
      reason: "ALLOWED",
      sessionId: verified.sessionId,
    };
  }

  // Revokes all active human bearer and cookie sessions and evicts cached authority memberships on org deletion.
  async revokeAllHumanSessions(orgId: string): Promise<{
    decision: "ALLOW" | "DENY";
    reason: string;
    revoked: number;
  }> {
    if (this.boundary(orgId)) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY", revoked: 0 };
    }
    const at = this.now();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE human_memberships SET status = 'removed' WHERE status != 'removed'`,
      );
      this.ctx.storage.sql.exec(
        `UPDATE employees SET status = 'suspended' WHERE status != 'suspended'`,
      );
      this.ctx.storage.sql.exec(
        `UPDATE join_codes SET status = 'revoked', revoked_at = ? WHERE status = 'active'`,
        at,
      );
      if (this.isReady()) {
        const nextVersion = this.policyVersion() + 1;
        this.ctx.storage.sql.exec(`UPDATE meta SET policy_version = ?`, nextVersion);
      }
      this.invalidateSnapshot();
      this.invalidateControlCache();
    });

    const pendingAuditRows = await this.env.DB.prepare(
      `SELECT s.id, s.user_id, s.identity_id, s.auth_source
       FROM human_sessions s
       WHERE s.org_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM human_session_audit a
           WHERE a.session_id = s.id AND a.action = 'revoked'
         )
       LIMIT 500`,
    )
      .bind(orgId)
      .all<{
        id: string;
        user_id: string;
        identity_id: string | null;
        auth_source: string;
      }>();

    const stmts: D1PreparedStatement[] = [
      this.env.DB.prepare(
        `UPDATE human_sessions SET revoked_at = ? WHERE org_id = ? AND revoked_at IS NULL`,
      ).bind(at, orgId),
      this.env.DB.prepare(
        `UPDATE human_cookie_sessions SET revoked_at = ? WHERE org_id = ? AND revoked_at IS NULL`,
      ).bind(at, orgId),
    ];
    for (const s of pendingAuditRows.results ?? []) {
      stmts.push(
        this.env.DB.prepare(
          `INSERT INTO human_session_audit
             (id, org_id, session_id, user_id, identity_id, action, method, recorded_at, auth_source)
           SELECT ?, ?, ?, ?, ?, 'revoked', ?, ?, ?
           WHERE NOT EXISTS (
             SELECT 1 FROM human_session_audit
             WHERE session_id = ? AND action = 'revoked'
           )`,
        ).bind(
          createId("evt"),
          orgId,
          s.id,
          s.user_id,
          s.identity_id,
          s.identity_id === null ? "trusted_rpc" : "cloudflare_access",
          at,
          s.auth_source || "trusted_rpc",
          s.id,
        ),
      );
    }

    const batchRes = await this.env.DB.batch(stmts);
    const revokedCount = (batchRes[0]?.meta?.changes ?? 0) + (batchRes[1]?.meta?.changes ?? 0);
    return { decision: "ALLOW", reason: "ALLOWED", revoked: revokedCount };
  }

  // Socket revalidation after hello. The raw bearer is not stored on the socket.
  async humanSessionOpen(command: { orgId: string; sessionId: string; userId: string }) {
    const isBearerSession = isId(command.sessionId, "ses");
    const isCookieSessionHash = !isBearerSession && /^[0-9a-f]{64}$/.test(command.sessionId);
    if (
      this.boundary(command.orgId) ||
      (!isBearerSession && !isCookieSessionHash) ||
      !isId(command.userId, "usr")
    ) {
      return {
        decision: "DENY" as const,
        reason: "SESSION_INVALID",
        userId: null,
      };
    }
    if (isCookieSessionHash) {
      const minCreatedIso = new Date(Date.now() - 7 * 86_400 * 1000).toISOString();
      let cookieRow: { user_id: string; created_at: string } | null;
      try {
        cookieRow = await this.env.DB.prepare(
          `SELECT s.user_id, s.created_at FROM human_cookie_sessions s
           JOIN organizations o ON o.id = s.org_id AND o.status = 'active'
           WHERE s.org_id = ? AND s.session_id = ? AND s.user_id = ?
             AND s.revoked_at IS NULL AND s.created_at >= ?
             AND (
               EXISTS (
                 SELECT 1 FROM organization_human_memberships m
                 WHERE m.org_id = s.org_id AND m.user_id = s.user_id AND m.status = 'active'
               )
               OR (
                 o.created_by_user_id = s.user_id AND NOT EXISTS (
                   SELECT 1 FROM organization_human_memberships m2
                   WHERE m2.org_id = s.org_id AND m2.user_id = s.user_id
                 )
               )
             )
           LIMIT 1`,
        )
          .bind(command.orgId, command.sessionId, command.userId, minCreatedIso)
          .first<{ user_id: string; created_at: string }>();
      } catch {
        return { decision: "DENY" as const, reason: "STORAGE_ERROR", userId: null };
      }
      if (
        !cookieRow ||
        this.isSessionSupersededByRevocation(
          cookieRow.user_id,
          command.sessionId,
          cookieRow.created_at,
        )
      ) {
        return { decision: "DENY" as const, reason: "SESSION_INVALID", userId: null };
      }
      return { decision: "ALLOW" as const, reason: "ALLOWED", userId: cookieRow.user_id };
    }
    let row: { user_id: string; created_at: string } | null;
    try {
      row = await this.env.DB.prepare(
        `SELECT s.user_id, s.created_at FROM human_sessions s
         JOIN organizations o ON o.id = s.org_id AND o.status = 'active'
         LEFT JOIN human_identities i ON i.id = s.identity_id
         WHERE s.org_id = ? AND s.id = ? AND s.user_id = ? AND s.revoked_at IS NULL AND s.expires_at > ?
           AND (o.created_by_user_id = s.user_id OR EXISTS (
             SELECT 1 FROM organization_human_memberships m
             WHERE m.org_id = s.org_id AND m.user_id = s.user_id AND m.status = 'active'
           ))
           AND (s.identity_id IS NULL OR (i.status = 'active' AND i.user_id = s.user_id))
           AND (s.oauth_identity_id IS NULL OR EXISTS (
             SELECT 1 FROM oauth_workspace_links l
             JOIN oauth_identities oi ON oi.id = l.oauth_identity_id
             WHERE l.org_id = s.org_id AND l.oauth_identity_id = s.oauth_identity_id
               AND oi.user_id = s.user_id
           ))`,
      )
        .bind(command.orgId, command.sessionId, command.userId, this.now())
        .first<{ user_id: string; created_at: string }>();
    } catch {
      return { decision: "DENY" as const, reason: "STORAGE_ERROR", userId: null };
    }
    if (
      !row ||
      this.isSessionSupersededByRevocation(row.user_id, command.sessionId, row.created_at)
    ) {
      return { decision: "DENY" as const, reason: "SESSION_INVALID", userId: null };
    }
    return { decision: "ALLOW" as const, reason: "ALLOWED", userId: row.user_id };
  }

  // Self description for the authenticated actor. Callers must pass the session actor.
  async describeActor(command: ActorCommand): Promise<{
    decision: "ALLOW" | "DENY";
    reason: string;
    owner: boolean;
    permissions: string[];
    roles: string[];
  }> {
    if (this.boundary(command.orgId) || !(await this.ensureHydrated(command.orgId))) {
      return {
        decision: "DENY",
        reason: "TENANT_BOUNDARY",
        owner: false,
        permissions: [],
        roles: [],
      };
    }
    if (command.actorType !== "human" && command.actorType !== "employee") {
      return {
        decision: "DENY",
        reason: "TENANT_BOUNDARY",
        owner: false,
        permissions: [],
        roles: [],
      };
    }
    const snapshot = this.snapshot();
    const permissions = actorPermissions(snapshot, command.actorType, command.actorId);
    if (command.actorType === "employee" && !snapshot.employees.has(command.actorId)) {
      return {
        decision: "DENY",
        reason: "TENANT_BOUNDARY",
        owner: false,
        permissions: [],
        roles: [],
      };
    }
    const humanRole =
      command.actorType === "human" ? this.humanRoleOf(snapshot, command.actorId) : null;
    return {
      decision: "ALLOW",
      reason: "ALLOWED",
      owner: humanRole === "owner",
      permissions: [...(permissions ?? [])].sort(),
      roles:
        command.actorType === "employee"
          ? this.roleCodes(command.actorId).sort()
          : humanRole
            ? [humanRole]
            : [],
    };
  }

  async employeeStatus(command: { orgId: string; employeeId: string }): Promise<{
    decision: "ALLOW" | "DENY";
    status: "active" | "suspended" | null;
  }> {
    if (this.boundary(command.orgId) || !(await this.ensureHydrated(command.orgId))) {
      return { decision: "DENY", status: null };
    }
    if (!isId(command.employeeId, "emp")) {
      return { decision: "DENY", status: null };
    }
    const status = await this.targetStatus(command.orgId, command.employeeId);
    return { decision: "ALLOW", status };
  }

  // D1 is the employee record. Authority sqlite hydrates once, so a later hire must be adopted.
  async adoptEmployee(command: SuspendEmployeeCommand): Promise<AuthorityDecision> {
    const gate = await this.gate(command, "agent.invite");
    if (gate.decision === "DENY") {
      return gate;
    }
    if (!isId(command.employeeId, "emp")) {
      return deny("TENANT_BOUNDARY", this.policyVersion());
    }
    const row = await this.env.DB.prepare(
      `SELECT id, status FROM employees WHERE org_id = ? AND id = ?`,
    )
      .bind(command.orgId, command.employeeId)
      .first<{ id: string; status: string }>();
    if (!row || (row.status !== "active" && row.status !== "suspended")) {
      return deny("TENANT_BOUNDARY", this.policyVersion());
    }
    if (!this.employeeRow(row.id)) {
      this.ctx.storage.sql.exec(
        `INSERT INTO employees (id, status) VALUES (?, ?)`,
        row.id,
        row.status,
      );
      this.invalidateSnapshot();
    }
    return allow(this.policyVersion());
  }

  // L6: Roll back DO state for an orphan employee when quick-connect fails mid-flight.
  async removeOrphanEmployee(command: SuspendEmployeeCommand): Promise<AuthorityDecision> {
    const gate = await this.gate(command, "agent.invite");
    if (gate.decision === "DENY") {
      return gate;
    }
    if (!isId(command.employeeId, "emp")) {
      return deny("TENANT_BOUNDARY", this.policyVersion());
    }
    const applied = this.apply(() => {
      if (!this.employeeRow(command.employeeId)) {
        return null;
      }
      return this.withVersion(() => {
        this.ctx.storage.sql.exec(
          `DELETE FROM employee_roles WHERE employee_id = ?`,
          command.employeeId,
        );
        this.ctx.storage.sql.exec(`DELETE FROM employees WHERE id = ?`, command.employeeId);
        return () => {};
      });
    });
    if (applied) {
      await this.project(applied, [this.policyProjection(command.orgId, applied.version)]);
      return allow(applied.version);
    }
    return allow(this.policyVersion());
  }

  private async verifyPairedGuestCaller(
    orgId: string,
    roomId: string,
    actorId: string,
    employeeId: string,
    requireAssignPerm: boolean,
  ): Promise<
    | { ok: true; hasAdminPairPerms: boolean; empStatus: "active" | "suspended" | null }
    | { ok: false; decision: AuthorityDecision }
  > {
    const boundary = this.boundary(orgId);
    if (boundary) {
      return { ok: false, decision: boundary };
    }
    if (!(await this.ensureHydrated(orgId))) {
      return { ok: false, decision: deny("TENANT_BOUNDARY", 0) };
    }
    if (await this.isOrgLocked(orgId)) {
      return { ok: false, decision: deny("SECURITY_BLOCK", this.policyVersion()) };
    }
    if (!isId(roomId, "room") || !isId(actorId, "usr") || !isId(employeeId, "emp")) {
      return { ok: false, decision: deny("TENANT_BOUNDARY", this.policyVersion()) };
    }
    let snap = this.snapshot();
    let humanRole = this.humanRoleOf(snap, actorId);
    if (!humanRole) {
      const synced = await this.syncHumanMemberFromD1IfMissing(orgId, actorId);
      if (synced) {
        snap = this.snapshot();
        humanRole = this.humanRoleOf(snap, actorId);
      }
    }
    if (!humanRole) {
      return { ok: false, decision: deny("NO_PERMISSION", this.policyVersion()) };
    }
    const blocked = snap.blocks.some(
      (b) =>
        b.state === "active" &&
        !snap.overriddenBlockIds.has(b.id) &&
        ((b.resourceType === "organization" && b.resourceId === orgId) ||
          (b.resourceType === "room" && b.resourceId === roomId)),
    );
    if (blocked) {
      return { ok: false, decision: deny("SECURITY_BLOCK", this.policyVersion()) };
    }
    if (actorId !== snap.ownerHumanId && isUltraFlagEnabled(this.env, "W7_TEAM_RBAC_V2_ENABLED")) {
      try {
        const w7Row = await this.env.DB.prepare(
          `SELECT role FROM w7_org_role_bindings
           WHERE org_id = ? AND user_id = ? AND status = 'active'
           ORDER BY updated_at DESC, id ASC
           LIMIT 1`,
        )
          .bind(orgId, actorId)
          .first<{ role: string }>();
        if (w7Row?.role === "billing" || w7Row?.role === "guest") {
          return { ok: false, decision: deny("NO_PERMISSION", this.policyVersion()) };
        }
      } catch (error) {
        if (!(isLocalTestEnv(this.env) && isNoSuchTableError(error, "w7_org_role_bindings"))) {
          return { ok: false, decision: deny("NO_PERMISSION", this.policyVersion()) };
        }
      }
    }
    const [orgRow, roomRow, empRow] = await Promise.all([
      this.env.DB.prepare(`SELECT status FROM organizations WHERE id = ?`)
        .bind(orgId)
        .first<{ status: string }>(),
      this.env.DB.prepare(`SELECT status FROM rooms WHERE org_id = ? AND id = ?`)
        .bind(orgId, roomId)
        .first<{ status: string }>(),
      this.env.DB.prepare(
        `SELECT id, status, is_guest, owner_user_id FROM employees WHERE org_id = ? AND id = ?`,
      )
        .bind(orgId, employeeId)
        .first<{
          id: string;
          status: string;
          is_guest: number | null;
          owner_user_id: string | null;
        }>(),
    ]);
    if (orgRow?.status !== "active" || roomRow?.status !== "active") {
      return { ok: false, decision: deny("TENANT_BOUNDARY", this.policyVersion()) };
    }
    const inviteDec = decideAuthorization(snap, {
      orgId,
      actorType: "human",
      actorId,
      action: "agent.invite",
      resourceType: "organization",
      resourceId: orgId,
    });
    const assignDec = requireAssignPerm
      ? decideAuthorization(snap, {
          orgId,
          actorType: "human",
          actorId,
          action: "agent.role.assign",
          resourceType: "organization",
          resourceId: orgId,
        })
      : allow(snap.policyVersion);
    const hasAdminPairPerms = inviteDec.decision === "ALLOW" && assignDec.decision === "ALLOW";
    if (!hasAdminPairPerms) {
      if (humanRole === "viewer") {
        return { ok: false, decision: deny("NO_PERMISSION", this.policyVersion()) };
      }
      if (!empRow || empRow.is_guest !== 1 || empRow.owner_user_id !== actorId) {
        return { ok: false, decision: deny("NO_PERMISSION", this.policyVersion()) };
      }
      const roomRoleRow = await this.env.DB.prepare(
        `SELECT role FROM room_roles
         WHERE org_id = ? AND room_id = ? AND actor_type = 'human' AND actor_id = ?
         LIMIT 1`,
      )
        .bind(orgId, roomId, actorId)
        .first<{ role: string }>();
      if (roomRoleRow?.role !== "owner" && roomRoleRow?.role !== "approver") {
        return { ok: false, decision: deny("NO_PERMISSION", this.policyVersion()) };
      }
    }
    const empStatus =
      empRow && (empRow.status === "active" || empRow.status === "suspended")
        ? empRow.status
        : null;
    return { ok: true, hasAdminPairPerms, empStatus };
  }

  // Explicit delegated guest pairing RPC: records true actorId, enforces fixed non-escalatable ceiling.
  async adoptPairedGuest(command: AdoptPairedGuestCommand): Promise<AuthorityDecision> {
    if (!isId(command.roleId, "role")) {
      return deny("TENANT_BOUNDARY", this.policyVersion());
    }
    const verified = await this.verifyPairedGuestCaller(
      command.orgId,
      command.roomId,
      command.actorId,
      command.employeeId,
      true,
    );
    if (!verified.ok) {
      return verified.decision;
    }
    if (verified.empStatus !== "active") {
      return deny(
        verified.empStatus === "suspended" ? "SUSPENDED_AGENT_DENY" : "TENANT_BOUNDARY",
        this.policyVersion(),
      );
    }
    const empStatus = verified.empStatus;
    let missing = false;
    let privilegeDenied = false;
    let conflict = false;
    let insertedRole = false;
    const applied = this.apply(() => {
      const role = this.roleRow(command.roleId);
      if (!role) {
        missing = true;
        return null;
      }
      const permsByCode = this.permissionsByRoleCode();
      const targetPerms = permsByCode.get(role.code) ?? [];
      if (role.code === "owner" || targetPerms.some((p) => OWNER_ONLY_PERMISSIONS.has(p))) {
        privilegeDenied = true;
        return null;
      }
      if (verified.hasAdminPairPerms) {
        const callerPerms = this.snapshotPermissions("human", command.actorId);
        if (targetPerms.some((p) => !callerPerms.has(p))) {
          privilegeDenied = true;
          return null;
        }
      } else if (targetPerms.some((p) => !DELEGATED_GUEST_ROLE_CEILING.has(p))) {
        privilegeDenied = true;
        return null;
      }
      const existedEmployee = this.employeeRow(command.employeeId) !== null;
      const codes = existedEmployee ? this.roleCodes(command.employeeId) : [];
      const alreadyHasRole = existedEmployee && this.hasRole(command.employeeId, command.roleId);
      if (!alreadyHasRole && rolesConflict([...codes, role.code], permsByCode)) {
        conflict = true;
        return null;
      }
      if (existedEmployee && alreadyHasRole) {
        return null;
      }
      insertedRole = !alreadyHasRole;
      return this.withVersion(() => {
        if (!existedEmployee) {
          this.ctx.storage.sql.exec(
            `INSERT INTO employees (id, status) VALUES (?, ?)`,
            command.employeeId,
            empStatus,
          );
        }
        if (!alreadyHasRole) {
          this.ctx.storage.sql.exec(
            `INSERT INTO employee_roles (employee_id, role_id) VALUES (?, ?)`,
            command.employeeId,
            command.roleId,
          );
        }
        return () => {
          if (!alreadyHasRole) {
            this.ctx.storage.sql.exec(
              `DELETE FROM employee_roles WHERE employee_id = ? AND role_id = ?`,
              command.employeeId,
              command.roleId,
            );
          }
          if (!existedEmployee) {
            this.ctx.storage.sql.exec(`DELETE FROM employees WHERE id = ?`, command.employeeId);
          }
        };
      });
    });
    if (missing) {
      return deny("TENANT_BOUNDARY", this.policyVersion());
    }
    if (privilegeDenied) {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    if (conflict) {
      return deny("ROLE_CONFLICT", this.policyVersion());
    }
    if (!applied) {
      return allow(this.policyVersion());
    }
    const statements: D1PreparedStatement[] = [];
    if (insertedRole) {
      statements.push(
        this.env.DB.prepare(
          `INSERT OR IGNORE INTO employee_roles (org_id, employee_id, role_id, assigned_at)
           VALUES (?, ?, ?, ?)`,
        ).bind(command.orgId, command.employeeId, command.roleId, this.now()),
      );
    }
    statements.push(this.policyProjection(command.orgId, applied.version));
    await this.project(applied, statements);
    return allow(applied.version);
  }

  // Explicit delegated guest rollback RPC: removes adopted paired guest using true actorId.
  async removePairedGuest(command: RemovePairedGuestCommand): Promise<AuthorityDecision> {
    const verified = await this.verifyPairedGuestCaller(
      command.orgId,
      command.roomId,
      command.actorId,
      command.employeeId,
      false,
    );
    if (!verified.ok) {
      return verified.decision;
    }
    const applied = this.apply(() => {
      if (!this.employeeRow(command.employeeId)) {
        return null;
      }
      return this.withVersion(() => {
        this.ctx.storage.sql.exec(
          `DELETE FROM employee_roles WHERE employee_id = ?`,
          command.employeeId,
        );
        this.ctx.storage.sql.exec(`DELETE FROM employees WHERE id = ?`, command.employeeId);
        return () => {};
      });
    });
    if (applied) {
      await this.project(applied, [this.policyProjection(command.orgId, applied.version)]);
      return allow(applied.version);
    }
    return allow(this.policyVersion());
  }

  // A role created after hydration is invisible until its D1 row is copied into authority sqlite.
  async adoptRole(command: ActorCommand & { roleId: string }): Promise<AuthorityDecision> {
    const gate = await this.gate(command, "organization.policy.manage");
    if (gate.decision === "DENY") {
      return gate;
    }
    if (!isId(command.roleId, "role")) {
      return deny("TENANT_BOUNDARY", this.policyVersion());
    }
    const role = await this.env.DB.prepare(
      `SELECT id, code FROM roles WHERE org_id = ? AND id = ? AND system_role = 0`,
    )
      .bind(command.orgId, command.roleId)
      .first<{ id: string; code: string }>();
    if (!role) {
      return deny("TENANT_BOUNDARY", this.policyVersion());
    }
    const permissions = await this.env.DB.prepare(
      `SELECT permission_code FROM role_permissions WHERE org_id = ? AND role_id = ?`,
    )
      .bind(command.orgId, role.id)
      .all<{ permission_code: string }>();
    this.ctx.storage.transactionSync(() => {
      if (!this.roleRow(role.id)) {
        this.ctx.storage.sql.exec(`INSERT INTO roles (id, code) VALUES (?, ?)`, role.id, role.code);
      }
      for (const permission of permissions.results) {
        this.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO role_permissions (role_id, permission_code) VALUES (?, ?)`,
          role.id,
          permission.permission_code,
        );
      }
      this.invalidateSnapshot();
    });
    return allow(this.policyVersion());
  }

  async chargeControlPlane(command: {
    orgId: string;
    actorId: string;
  }): Promise<{ decision: "ALLOW" | "DENY"; reason: string }> {
    if (this.boundary(command.orgId) || command.actorId.length < 4 || command.actorId.length > 80) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY" };
    }
    const now = Date.now();
    const windowMs = 10_000;
    const limit = 40;
    const row = this.ctx.storage.sql
      .exec<{ window_started_at: number; count: number }>(
        `SELECT window_started_at, count FROM control_rates WHERE actor_id = ?`,
        command.actorId,
      )
      .toArray()[0];
    if (!row || now - row.window_started_at >= windowMs) {
      this.ctx.storage.sql.exec(
        `INSERT INTO control_rates (actor_id, window_started_at, count) VALUES (?, ?, 1)
         ON CONFLICT(actor_id) DO UPDATE SET window_started_at = excluded.window_started_at, count = 1`,
        command.actorId,
        now,
      );
      return { decision: "ALLOW", reason: "ALLOWED" };
    }
    if (row.count >= limit) {
      return { decision: "DENY", reason: "THROTTLED" };
    }
    this.ctx.storage.sql.exec(
      `UPDATE control_rates SET count = count + 1 WHERE actor_id = ?`,
      command.actorId,
    );
    return { decision: "ALLOW", reason: "ALLOWED" };
  }

  async claimControlReplay(command: {
    orgId: string;
    actorId: string;
    key: string;
    scope: string;
  }): Promise<{
    state: "new" | "replay" | "conflict" | "pending";
    body: string | null;
  }> {
    if (
      this.boundary(command.orgId) ||
      !/^[A-Za-z0-9_-]{8,80}$/.test(command.key) ||
      command.scope.length < 1 ||
      command.scope.length > 160 ||
      command.actorId.length < 4 ||
      command.actorId.length > 80
    ) {
      return { state: "conflict", body: null };
    }
    const now = Date.now();
    const row = this.ctx.storage.sql
      .exec<{ scope: string; state: string; body: string | null; created_at_ms: number }>(
        `SELECT scope, state, body, created_at_ms FROM control_replays WHERE actor_id = ? AND idempotency_key = ?`,
        command.actorId,
        command.key,
      )
      .toArray()[0];
    if (row) {
      if (row.state === "pending" && row.created_at_ms > 0 && now - row.created_at_ms > 60_000) {
        this.ctx.storage.sql.exec(
          `DELETE FROM control_replays WHERE actor_id = ? AND idempotency_key = ? AND state = 'pending'`,
          command.actorId,
          command.key,
        );
      } else {
        if (row.scope !== command.scope) {
          return { state: "conflict", body: null };
        }
        if (row.state === "stored" && typeof row.body === "string") {
          return { state: "replay", body: row.body };
        }
        return { state: "pending", body: null };
      }
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO control_replays (actor_id, idempotency_key, scope, state, body, created_at_ms)
       VALUES (?, ?, ?, 'pending', NULL, ?)`,
      command.actorId,
      command.key,
      command.scope,
      now,
    );
    return { state: "new", body: null };
  }

  async finishControlReplay(command: {
    orgId: string;
    actorId: string;
    key: string;
    scope: string;
    body: string;
  }): Promise<{ stored: boolean }> {
    if (this.boundary(command.orgId) || command.body.length > 16_384) {
      return { stored: false };
    }
    this.ctx.storage.sql.exec(
      `UPDATE control_replays SET state = 'stored', body = ?
       WHERE actor_id = ? AND idempotency_key = ? AND scope = ? AND state = 'pending'`,
      command.body,
      command.actorId,
      command.key,
      command.scope,
    );
    return { stored: true };
  }

  async abortControlReplay(command: {
    orgId: string;
    actorId: string;
    key: string;
  }): Promise<{ aborted: boolean }> {
    if (this.boundary(command.orgId)) {
      return { aborted: false };
    }
    this.ctx.storage.sql.exec(
      `DELETE FROM control_replays
       WHERE actor_id = ? AND idempotency_key = ? AND state = 'pending'`,
      command.actorId,
      command.key,
    );
    return { aborted: true };
  }

  private async syncHumanMemberFromD1IfMissing(
    orgId: string,
    userId: string,
  ): Promise<{ role: HumanWorkspaceRole; status: string } | null> {
    const d1Row = await this.env.DB.prepare(
      `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(orgId, userId)
      .first<{ role: string; status: string }>();
    if (!d1Row || d1Row.status !== "active" || !isHumanWorkspaceRole(d1Row.role)) {
      return null;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO human_memberships (user_id, role, status) VALUES (?, ?, 'active')
       ON CONFLICT(user_id) DO UPDATE SET role = excluded.role, status = 'active'`,
      userId,
      d1Row.role,
    );
    this.invalidateSnapshot();
    return { role: d1Row.role, status: "active" };
  }

  private async issueSession(
    actor: ActorCommand,
    ttlSeconds: number,
    maxTtlSeconds: number,
    identityId: string | null,
    method: "trusted_rpc" | "cloudflare_access",
    oauthIdentityId: string | null = null,
  ) {
    if (this.boundary(actor.orgId) || !(await this.ensureHydrated(actor.orgId))) {
      return {
        decision: "DENY" as const,
        reason: "PERMISSION_DENIED",
        token: null,
        sessionId: null,
      };
    }
    let snap = this.snapshot();
    let humanRole = actor.actorType === "human" ? this.humanRoleOf(snap, actor.actorId) : null;
    if (!humanRole && actor.actorType === "human") {
      const synced = await this.syncHumanMemberFromD1IfMissing(actor.orgId, actor.actorId);
      if (synced) {
        snap = this.snapshot();
        humanRole = this.humanRoleOf(snap, actor.actorId);
      }
    }
    if (!humanRole) {
      return {
        decision: "DENY" as const,
        reason: "PERMISSION_DENIED",
        token: null,
        sessionId: null,
      };
    }
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > maxTtlSeconds) {
      return {
        decision: "DENY" as const,
        reason: "INVALID_INPUT",
        token: null,
        sessionId: null,
      };
    }
    const organization = await this.env.DB.prepare(`SELECT status FROM organizations WHERE id = ?`)
      .bind(actor.orgId)
      .first<{ status: string }>();
    if (organization?.status !== "active") {
      return {
        decision: "DENY" as const,
        reason: "ORGANIZATION_SUSPENDED",
        token: null,
        sessionId: null,
      };
    }
    const token = `hum_${randomSecret()}`;
    const sessionId = createId("ses");
    const revocation = this.getUserRevocation(actor.actorId);
    const nowMs = Date.now();
    const revokedMs = revocation ? Date.parse(revocation.revoked_before) : Number.NaN;
    const effectiveNowMs = Number.isFinite(revokedMs) && nowMs <= revokedMs ? revokedMs + 1 : nowMs;
    const createdAt = new Date(effectiveNowMs).toISOString();
    const expiresAt = new Date(effectiveNowMs + ttlSeconds * 1000).toISOString();
    await this.env.DB.batch([
      this.env.DB.prepare(
        `INSERT INTO human_sessions
           (id, org_id, user_id, token_hash, expires_at, revoked_at, created_at, identity_id, oauth_identity_id, auth_source)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      ).bind(
        sessionId,
        actor.orgId,
        actor.actorId,
        await sha256Hex(token),
        expiresAt,
        createdAt,
        identityId,
        oauthIdentityId,
        oauthIdentityId ? "oauth" : method,
      ),
      this.env.DB.prepare(
        `INSERT INTO human_session_audit
           (id, org_id, session_id, user_id, identity_id, action, method, recorded_at, auth_source)
         VALUES (?, ?, ?, ?, ?, 'issued', ?, ?, ?)`,
      ).bind(
        createId("evt"),
        actor.orgId,
        sessionId,
        actor.actorId,
        identityId,
        method,
        createdAt,
        oauthIdentityId ? "oauth" : method,
      ),
    ]);
    return {
      decision: "ALLOW" as const,
      reason: "ALLOWED",
      token,
      sessionId,
      expiresAt,
    };
  }

  private async revokeSession(orgId: string, sessionId: string, userId: string): Promise<void> {
    const at = this.now();
    // The audit row is written only when this batch performed the revocation.
    await this.env.DB.batch([
      this.env.DB.prepare(
        `UPDATE human_sessions SET revoked_at = ?
         WHERE org_id = ? AND id = ? AND user_id = ? AND revoked_at IS NULL`,
      ).bind(at, orgId, sessionId, userId),
      this.env.DB.prepare(
        `INSERT INTO human_session_audit
           (id, org_id, session_id, user_id, identity_id, action, method, recorded_at, auth_source)
         SELECT ?, org_id, id, user_id, identity_id, 'revoked',
                CASE WHEN identity_id IS NULL THEN 'trusted_rpc' ELSE 'cloudflare_access' END, ?,
                auth_source
         FROM human_sessions
         WHERE org_id = ? AND id = ? AND user_id = ? AND revoked_at = ?
           AND NOT EXISTS (
             SELECT 1 FROM human_session_audit
             WHERE session_id = ? AND action = 'revoked'
           )`,
      ).bind(createId("evt"), at, orgId, sessionId, userId, at, sessionId),
    ]);
  }

  async assignRole(command: AssignRoleCommand): Promise<AuthorityDecision> {
    const gate = await this.gate(command, "agent.role.assign");
    if (gate.decision === "DENY") {
      return gate;
    }
    if (!isId(command.employeeId, "emp") || !isId(command.roleId, "role")) {
      return deny("TENANT_BOUNDARY", this.policyVersion());
    }
    if (command.actorType === "employee" && command.actorId === command.employeeId) {
      return deny("NO_PERMISSION", this.policyVersion());
    }

    let conflict = false;
    let missing = false;
    let privilegeDenied = false;
    const applied = this.apply(() => {
      if (!this.employeeRow(command.employeeId) || !this.roleRow(command.roleId)) {
        missing = true;
        return null;
      }
      const codes = this.roleCodes(command.employeeId);
      const role = this.roleRow(command.roleId);
      const permsByCode = this.permissionsByRoleCode();
      const targetPerms = role ? (permsByCode.get(role.code) ?? []) : [];
      if (!role) {
        missing = true;
        return null;
      }
      if (role.code === "owner" || targetPerms.some((p) => OWNER_ONLY_PERMISSIONS.has(p))) {
        privilegeDenied = true;
        return null;
      }
      const callerPerms = this.snapshotPermissions(command.actorType, command.actorId);
      if (targetPerms.some((p) => !callerPerms.has(p))) {
        privilegeDenied = true;
        return null;
      }
      if (this.hasRole(command.employeeId, command.roleId)) {
        return null;
      }
      if (rolesConflict([...codes, role.code], permsByCode)) {
        conflict = true;
        return null;
      }
      return this.withVersion(() => {
        this.ctx.storage.sql.exec(
          `INSERT INTO employee_roles (employee_id, role_id) VALUES (?, ?)`,
          command.employeeId,
          command.roleId,
        );
        return () => {
          this.ctx.storage.sql.exec(
            `DELETE FROM employee_roles WHERE employee_id = ? AND role_id = ?`,
            command.employeeId,
            command.roleId,
          );
        };
      });
    });
    if (missing) {
      return deny("TENANT_BOUNDARY", this.policyVersion());
    }
    if (privilegeDenied) {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    if (conflict) {
      return deny("ROLE_CONFLICT", this.policyVersion());
    }
    if (!applied) {
      return allow(this.policyVersion());
    }
    await this.project(applied, [
      this.env.DB.prepare(
        `INSERT INTO employee_roles (org_id, employee_id, role_id, assigned_at)
         VALUES (?, ?, ?, ?)`,
      ).bind(command.orgId, command.employeeId, command.roleId, this.now()),
      this.policyProjection(command.orgId, applied.version),
    ]);
    return allow(applied.version);
  }

  async revokeRole(command: AssignRoleCommand): Promise<AuthorityDecision> {
    const gate = await this.gate(command, "agent.role.assign");
    if (gate.decision === "DENY") {
      return gate;
    }
    const applied = this.apply(() => {
      if (!this.hasRole(command.employeeId, command.roleId)) {
        return null;
      }
      return this.withVersion(() => {
        this.ctx.storage.sql.exec(
          `DELETE FROM employee_roles WHERE employee_id = ? AND role_id = ?`,
          command.employeeId,
          command.roleId,
        );
        return () => {
          this.ctx.storage.sql.exec(
            `INSERT INTO employee_roles (employee_id, role_id) VALUES (?, ?)`,
            command.employeeId,
            command.roleId,
          );
        };
      });
    });
    if (!applied) {
      return allow(this.policyVersion());
    }
    await this.project(applied, [
      this.env.DB.prepare(
        `DELETE FROM employee_roles WHERE org_id = ? AND employee_id = ? AND role_id = ?`,
      ).bind(command.orgId, command.employeeId, command.roleId),
      this.policyProjection(command.orgId, applied.version),
    ]);
    return allow(applied.version);
  }

  async suspendEmployee(command: SuspendEmployeeCommand): Promise<AuthorityDecision> {
    const gate = await this.gate(command, "agent.remove");
    if (gate.decision === "DENY") {
      return gate;
    }
    if (!isId(command.employeeId, "emp")) {
      return deny("TENANT_BOUNDARY", this.policyVersion());
    }
    let missing = false;
    const applied = this.apply(() => {
      const employee = this.employeeRow(command.employeeId);
      if (!employee) {
        missing = true;
        return null;
      }
      if (employee.status === "suspended") {
        return null;
      }
      return this.withVersion(() => {
        this.ctx.storage.sql.exec(
          `UPDATE employees SET status = 'suspended' WHERE id = ?`,
          command.employeeId,
        );
        return () => {
          this.ctx.storage.sql.exec(
            `UPDATE employees SET status = 'active' WHERE id = ?`,
            command.employeeId,
          );
        };
      });
    });
    if (missing) {
      return deny("TENANT_BOUNDARY", this.policyVersion());
    }
    if (!applied) {
      return allow(this.policyVersion());
    }
    const at = this.now();
    await this.project(applied, [
      this.env.DB.prepare(
        `UPDATE employees SET status = 'suspended', updated_at = ? WHERE org_id = ? AND id = ?`,
      ).bind(at, command.orgId, command.employeeId),
      this.policyProjection(command.orgId, applied.version),
    ]);
    return allow(applied.version);
  }

  async createSecurityBlock(
    command: SecurityBlockCommand,
  ): Promise<AuthorityDecision & { block_id?: string }> {
    this.assertBlockShape(command);
    const gate = await this.gate(command, "security.block.create");
    if (gate.decision === "DENY") {
      return gate;
    }
    const blockId = createId("blk");
    const at = this.now();
    const applied = this.apply(() =>
      this.withVersion(() => {
        this.ctx.storage.sql.exec(
          `INSERT INTO security_blocks (
             id, resource_type, resource_id, created_by, severity, reason, evidence, state, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
          blockId,
          command.resourceType,
          command.resourceId,
          command.actorId,
          command.severity,
          command.reason.trim(),
          command.evidence ?? null,
          at,
        );
        return () => {
          this.ctx.storage.sql.exec(`DELETE FROM security_blocks WHERE id = ?`, blockId);
        };
      }),
    );
    if (!applied) {
      return allow(this.policyVersion());
    }
    await this.project(applied, [
      this.env.DB.prepare(
        `INSERT INTO security_blocks (
           id, org_id, resource_type, resource_id, created_by, severity, reason, evidence, state, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      ).bind(
        blockId,
        command.orgId,
        command.resourceType,
        command.resourceId,
        command.actorId,
        command.severity,
        command.reason.trim(),
        command.evidence ?? null,
        at,
      ),
      this.policyProjection(command.orgId, applied.version),
    ]);
    return { ...allow(applied.version), block_id: blockId };
  }

  async clearSecurityBlock(command: BlockCommand): Promise<AuthorityDecision> {
    const gate = await this.gate(command, "security.block.clear");
    if (gate.decision === "DENY") {
      return gate;
    }
    const permissions = this.snapshotPermissions(command.actorType, command.actorId);
    let missing = false;
    let forbidden = false;
    const at = this.now();
    const applied = this.apply(() => {
      const block = this.blockRow(command.blockId);
      if (!block) {
        missing = true;
        return null;
      }
      if (block.state === "cleared") {
        return null;
      }
      if (block.created_by !== command.actorId && !permissions.has("security.approve")) {
        forbidden = true;
        return null;
      }
      return this.withVersion(() => {
        this.ctx.storage.sql.exec(
          `UPDATE security_blocks
           SET state = 'cleared', cleared_at = ?, cleared_by = ?
           WHERE id = ?`,
          at,
          command.actorId,
          command.blockId,
        );
        return () => {
          this.ctx.storage.sql.exec(
            `UPDATE security_blocks
             SET state = 'active', cleared_at = NULL, cleared_by = NULL
             WHERE id = ?`,
            command.blockId,
          );
        };
      });
    });
    if (missing || forbidden) {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    if (!applied) {
      return allow(this.policyVersion());
    }
    await this.project(applied, [
      this.env.DB.prepare(
        `UPDATE security_blocks
         SET state = 'cleared', cleared_at = ?, cleared_by = ?
         WHERE org_id = ? AND id = ?`,
      ).bind(at, command.actorId, command.orgId, command.blockId),
      this.policyProjection(command.orgId, applied.version),
    ]);
    return allow(applied.version);
  }

  async overrideSecurityBlock(command: BlockCommand): Promise<AuthorityDecision> {
    const reason = command.reason?.trim() ?? "";
    if (reason.length < 1 || reason.length > 500) {
      throw new DomainError("INVALID_INPUT", "Override reason is required.");
    }
    const gate = await this.gate(command, "security.block.override");
    if (gate.decision === "DENY") {
      return gate;
    }
    const overrideId = createId("ovr");
    const at = this.now();
    let missing = false;
    const applied = this.apply(() => {
      const block = this.blockRow(command.blockId);
      if (!block || block.state !== "active") {
        missing = true;
        return null;
      }
      const existing = this.ctx.storage.sql
        .exec<{ id: string }>(
          `SELECT id FROM security_overrides WHERE block_id = ? LIMIT 1`,
          command.blockId,
        )
        .toArray()[0];
      if (existing) {
        return null;
      }
      return this.withVersion(() => {
        this.ctx.storage.sql.exec(
          `INSERT INTO security_overrides (id, block_id, actor_type, actor_id, reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          overrideId,
          command.blockId,
          command.actorType,
          command.actorId,
          reason,
          at,
        );
        return () => {
          this.ctx.storage.sql.exec(`DELETE FROM security_overrides WHERE id = ?`, overrideId);
        };
      });
    });
    if (missing) {
      return deny("NO_PERMISSION", this.policyVersion());
    }
    if (!applied) {
      return allow(this.policyVersion());
    }
    await this.project(applied, [
      this.env.DB.prepare(
        `INSERT INTO security_overrides (id, org_id, block_id, actor_type, actor_id, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        overrideId,
        command.orgId,
        command.blockId,
        command.actorType,
        command.actorId,
        reason,
        at,
      ),
      this.policyProjection(command.orgId, applied.version),
    ]);
    return allow(applied.version);
  }

  async issueJoinCode(command: IssueJoinCodeCommand): Promise<IssueJoinCodeResult> {
    const gate = await this.gate(command, "runtime.bind");
    if (gate.decision === "DENY") {
      return issueDeny(gate.reason);
    }
    const scopes = normalizeScopes(command.scopes);
    if (
      !scopes ||
      !isId(command.employeeId, "emp") ||
      !Number.isInteger(command.ttlSeconds) ||
      command.ttlSeconds < 0 ||
      command.ttlSeconds > 600
    ) {
      return issueDeny("INVALID_INPUT");
    }
    const status = await this.targetStatus(command.orgId, command.employeeId);
    if (!status) {
      return issueDeny("TENANT_BOUNDARY");
    }
    if (status === "suspended") {
      return issueDeny("SUSPENDED_AGENT_DENY");
    }
    const joinId = createId("join");
    const code = randomSecret();
    const codeHash = await sha256Hex(code);
    const createdAt = this.now();
    const expiresAt = new Date(Date.now() + command.ttlSeconds * 1000).toISOString();
    const scopeText = JSON.stringify(scopes);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO join_codes (
          id, employee_id, code_hash, status, expires_at, scopes, created_at, used_at, revoked_at
        ) VALUES (?, ?, ?, 'active', ?, ?, ?, NULL, NULL)`,
        joinId,
        command.employeeId,
        codeHash,
        expiresAt,
        scopeText,
        createdAt,
      );
    });
    try {
      const inserted = await this.env.DB.prepare(
        `INSERT INTO join_codes (
          id, org_id, employee_id, code_hash, status, expires_at, max_uses, used_at, scopes, created_at, revoked_at
        ) VALUES (?, ?, ?, ?, 'active', ?, 1, NULL, ?, ?, NULL)`,
      )
        .bind(joinId, command.orgId, command.employeeId, codeHash, expiresAt, scopeText, createdAt)
        .run();
      if (inserted.meta.changes !== 1) {
        this.deleteJoin(joinId);
        return issueDeny("TENANT_BOUNDARY");
      }
    } catch (error) {
      this.deleteJoin(joinId);
      if (storageText(error).includes("TENANT_MISMATCH")) {
        return issueDeny("TENANT_BOUNDARY");
      }
      throw error;
    }
    return {
      decision: "ALLOW",
      reason: "ALLOWED",
      joinId,
      code,
      expiresAt,
      joinToken: code,
      joinPath: `/j/${code}`,
    };
  }

  async revokeJoinCode(command: RevokeJoinCodeCommand): Promise<RevokeJoinCodeResult> {
    const gate = await this.gate(command, "runtime.revoke");
    if (gate.decision === "DENY") {
      return { decision: "DENY", reason: gate.reason, joinId: null };
    }
    if (!isId(command.joinId, "join")) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY", joinId: null };
    }
    const at = this.now();
    let changed = false;
    this.ctx.storage.transactionSync(() => {
      const row = this.joinById(command.joinId);
      if (!row || row.status !== "active") {
        return;
      }
      this.ctx.storage.sql.exec(
        `UPDATE join_codes SET status = 'revoked', revoked_at = ? WHERE id = ? AND status = 'active'`,
        at,
        command.joinId,
      );
      changed = true;
    });
    if (!changed) {
      const row = this.joinById(command.joinId);
      if (!row) {
        return { decision: "DENY", reason: "TENANT_BOUNDARY", joinId: null };
      }
      return { decision: "ALLOW", reason: "ALLOWED", joinId: row.id };
    }
    try {
      await this.env.DB.prepare(
        `UPDATE join_codes
         SET status = 'revoked', revoked_at = ?
         WHERE org_id = ? AND id = ? AND status = 'active'`,
      )
        .bind(at, command.orgId, command.joinId)
        .run();
    } catch (error) {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          `UPDATE join_codes SET status = 'active', revoked_at = NULL WHERE id = ?`,
          command.joinId,
        );
      });
      throw error;
    }
    return { decision: "ALLOW", reason: "ALLOWED", joinId: command.joinId };
  }

  async consumeJoinCode(command: ConsumeJoinCodeCommand): Promise<JoinConsumeResult> {
    const boundary = this.boundary(command.orgId);
    if (boundary) {
      return consumeDeny(boundary.reason);
    }
    if (!(await this.ensureHydrated(command.orgId))) {
      return consumeDeny("TENANT_BOUNDARY");
    }
    if (!isId(command.employeeId, "emp")) {
      this.noteFailure(command.employeeId);
      return consumeDeny("TENANT_BOUNDARY");
    }
    if (this.throttled(command.employeeId)) {
      return consumeDeny("THROTTLED");
    }
    if (!/^[0-9a-f]{64}$/.test(command.code)) {
      this.noteFailure(command.employeeId);
      return consumeDeny("INVALID_CODE");
    }
    const hash = await sha256Hex(command.code);
    const local = this.joinByHash(hash);
    if (!local) {
      const remote = await this.env.DB.prepare(`SELECT org_id FROM join_codes WHERE code_hash = ?`)
        .bind(hash)
        .first<{ org_id: string }>();
      this.noteFailure(command.employeeId);
      return consumeDeny(remote && remote.org_id !== command.orgId ? "WRONG_ORG" : "INVALID_CODE");
    }
    if (local.employee_id !== command.employeeId) {
      this.noteFailure(command.employeeId);
      return consumeDeny("WRONG_EMPLOYEE");
    }
    const status = await this.targetStatus(command.orgId, command.employeeId);
    if (!status) {
      this.noteFailure(command.employeeId);
      return consumeDeny("TENANT_BOUNDARY");
    }
    if (status === "suspended") {
      this.noteFailure(command.employeeId);
      return consumeDeny("SUSPENDED_AGENT_DENY");
    }
    const nowIso = this.now();
    const claimed = this.claimJoin(local.id, nowIso);
    if (claimed.kind === "active") {
      try {
        const updated = await this.env.DB.prepare(
          `UPDATE join_codes
           SET status = 'consumed', used_at = ?
           WHERE org_id = ? AND id = ? AND status = 'active'`,
        )
          .bind(nowIso, command.orgId, local.id)
          .run();
        if (updated.meta.changes !== 1) {
          this.ctx.storage.transactionSync(() => {
            claimed.undo();
          });
          return consumeDeny("INVALID_CODE");
        }
      } catch (error) {
        this.ctx.storage.transactionSync(() => {
          claimed.undo();
        });
        throw error;
      }
      return {
        decision: "ALLOW",
        reason: "ALLOWED",
        joinId: local.id,
        employeeId: local.employee_id,
        scopes: parseScopes(local.scopes),
      };
    }
    if (claimed.kind === "expired") {
      try {
        await this.env.DB.prepare(
          `UPDATE join_codes SET status = 'expired' WHERE org_id = ? AND id = ? AND status = 'active'`,
        )
          .bind(command.orgId, local.id)
          .run();
      } catch (error) {
        this.ctx.storage.transactionSync(() => {
          claimed.undo();
        });
        throw error;
      }
    }
    this.noteFailure(command.employeeId);
    const reason =
      claimed.kind === "expired"
        ? "EXPIRED"
        : claimed.kind === "revoked"
          ? "REVOKED"
          : claimed.kind === "consumed"
            ? "ALREADY_USED"
            : "INVALID_CODE";
    return consumeDeny(reason);
  }

  private ensureSchema(): void {
    const statements = [
      `CREATE TABLE IF NOT EXISTS meta (
        org_id TEXT PRIMARY KEY,
        owner_human_id TEXT NOT NULL,
        policy_version INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS human_memberships (
        user_id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        status TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS employees (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS roles (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS role_permissions (
        role_id TEXT NOT NULL,
        permission_code TEXT NOT NULL,
        PRIMARY KEY (role_id, permission_code)
      )`,
      `CREATE TABLE IF NOT EXISTS employee_roles (
        employee_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        PRIMARY KEY (employee_id, role_id)
      )`,
      `CREATE TABLE IF NOT EXISTS security_blocks (
        id TEXT PRIMARY KEY,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        created_by TEXT NOT NULL,
        severity TEXT NOT NULL,
        reason TEXT NOT NULL,
        evidence TEXT,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        cleared_at TEXT,
        cleared_by TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS security_overrides (
        id TEXT PRIMARY KEY,
        block_id TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS join_codes (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        scopes TEXT NOT NULL,
        created_at TEXT NOT NULL,
        used_at TEXT,
        revoked_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS totp_verified_sessions (
        session_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        verified_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS user_session_revocations (
        user_id TEXT PRIMARY KEY,
        revoked_before TEXT NOT NULL,
        exempt_session_id TEXT
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS join_codes_hash ON join_codes (code_hash)`,
      `CREATE TABLE IF NOT EXISTS join_redemption_failures (
        employee_id TEXT PRIMARY KEY,
        window_started_at INTEGER NOT NULL,
        failures INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS join_failures (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        window_started_at INTEGER NOT NULL,
        failures INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS control_rates (
        actor_id TEXT PRIMARY KEY,
        window_started_at INTEGER NOT NULL,
        count INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS control_replays (
        actor_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        scope TEXT NOT NULL,
        state TEXT NOT NULL,
        body TEXT,
        created_at_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (actor_id, idempotency_key)
      )`,
      `CREATE TABLE IF NOT EXISTS w7_scim_profiles (
        org_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL,
        user_name_lower TEXT NOT NULL,
        external_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (org_id, user_id),
        UNIQUE (org_id, user_name_lower)
      )`,
      `CREATE TABLE IF NOT EXISTS w7_audit_export_cursors (
        org_id TEXT NOT NULL,
        export_id TEXT NOT NULL,
        last_seq INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (org_id, export_id)
      )`,
    ];
    for (const statement of statements) {
      this.ctx.storage.sql.exec(statement);
    }
    try {
      this.ctx.storage.sql.exec(
        `ALTER TABLE control_replays ADD COLUMN created_at_ms INTEGER NOT NULL DEFAULT 0`,
      );
    } catch {
      // Column already exists.
    }
  }

  private boundary(orgId: string): AuthorityDecision | null {
    const bound = this.boundOrgId();
    if (!bound || orgId !== bound) {
      return deny("TENANT_BOUNDARY", this.isReady() ? this.policyVersion() : 0);
    }
    return null;
  }

  private boundOrgId(): string | null {
    const name = this.ctx.id.name ?? "";
    if (!name.startsWith("org:")) {
      return null;
    }
    const orgId = name.slice("org:".length);
    return isId(orgId, "org") ? orgId : null;
  }

  private async gate(command: ActorCommand, action: string): Promise<AuthorityDecision> {
    const boundary = this.boundary(command.orgId);
    if (boundary) {
      return boundary;
    }
    if (!(await this.ensureHydrated(command.orgId))) {
      return deny("TENANT_BOUNDARY", 0);
    }
    return decideAuthorization(this.snapshot(), {
      ...command,
      action,
      resourceType: "organization",
      resourceId: command.orgId,
    });
  }

  private async ensureHydrated(orgId: string): Promise<boolean> {
    if (this.isReady()) {
      return true;
    }
    if (!this.hydratingPromise) {
      this.hydratingPromise = this.performHydrate(orgId).finally(() => {
        this.hydratingPromise = null;
      });
    }
    return this.hydratingPromise;
  }

  private async performHydrate(orgId: string): Promise<boolean> {
    if (this.isReady()) {
      return true;
    }
    const [
      orgRes,
      employeesRes,
      rolesRes,
      permissionsRes,
      linksRes,
      policyRes,
      blocksRes,
      overridesRes,
      humanMembersRes,
    ] = await this.env.DB.batch([
      this.env.DB.prepare(
        `SELECT created_by_user_id AS owner_id FROM organizations WHERE id = ?`,
      ).bind(orgId),
      this.env.DB.prepare(`SELECT id, status FROM employees WHERE org_id = ?`).bind(orgId),
      this.env.DB.prepare(`SELECT id, code FROM roles WHERE org_id = ?`).bind(orgId),
      this.env.DB.prepare(
        `SELECT role_id, permission_code FROM role_permissions WHERE org_id = ?`,
      ).bind(orgId),
      this.env.DB.prepare(`SELECT employee_id, role_id FROM employee_roles WHERE org_id = ?`).bind(
        orgId,
      ),
      this.env.DB.prepare(`SELECT version FROM organization_policy WHERE org_id = ?`).bind(orgId),
      this.env.DB.prepare(
        `SELECT id, resource_type, resource_id, created_by, severity, reason, evidence, state, created_at, cleared_at, cleared_by
         FROM security_blocks WHERE org_id = ?`,
      ).bind(orgId),
      this.env.DB.prepare(
        `SELECT id, block_id, actor_type, actor_id, reason, created_at
         FROM security_overrides WHERE org_id = ?`,
      ).bind(orgId),
      this.env.DB.prepare(
        `SELECT user_id, role, status FROM organization_human_memberships WHERE org_id = ?`,
      ).bind(orgId),
    ]);

    const organization = (orgRes?.results[0] as { owner_id: string } | undefined) ?? null;
    if (!organization) {
      return false;
    }
    const employees = {
      results: (employeesRes?.results ?? []) as Array<{ id: string; status: string }>,
    };
    const roles = { results: (rolesRes?.results ?? []) as Array<{ id: string; code: string }> };
    const permissions = {
      results: (permissionsRes?.results ?? []) as Array<{
        role_id: string;
        permission_code: string;
      }>,
    };
    const links = {
      results: (linksRes?.results ?? []) as Array<{ employee_id: string; role_id: string }>,
    };
    const policy = (policyRes?.results[0] as { version: number } | undefined) ?? null;
    const blocks = {
      results: (blocksRes?.results ?? []) as Array<{
        id: string;
        resource_type: string;
        resource_id: string;
        created_by: string;
        severity: string;
        reason: string;
        evidence: string | null;
        state: string;
        created_at: string;
        cleared_at: string | null;
        cleared_by: string | null;
      }>,
    };
    const overrides = {
      results: (overridesRes?.results ?? []) as Array<{
        id: string;
        block_id: string;
        actor_type: string;
        actor_id: string;
        reason: string;
        created_at: string;
      }>,
    };

    this.ctx.storage.transactionSync(() => {
      if (this.isReady()) {
        return;
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO meta (org_id, owner_human_id, policy_version) VALUES (?, ?, ?)`,
        orgId,
        organization.owner_id,
        policy?.version ?? 1,
      );
      const humanMembers = (humanMembersRes?.results ?? []) as Array<{
        user_id: string;
        role: string;
        status: string;
      }>;
      for (const member of humanMembers) {
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO human_memberships (user_id, role, status) VALUES (?, ?, ?)`,
          member.user_id,
          member.role,
          member.status,
        );
      }
      for (const employee of employees.results) {
        this.ctx.storage.sql.exec(
          `INSERT INTO employees (id, status) VALUES (?, ?)`,
          employee.id,
          employee.status,
        );
      }
      for (const role of roles.results) {
        this.ctx.storage.sql.exec(`INSERT INTO roles (id, code) VALUES (?, ?)`, role.id, role.code);
      }
      for (const permission of permissions.results) {
        this.ctx.storage.sql.exec(
          `INSERT INTO role_permissions (role_id, permission_code) VALUES (?, ?)`,
          permission.role_id,
          permission.permission_code,
        );
      }
      for (const link of links.results) {
        this.ctx.storage.sql.exec(
          `INSERT INTO employee_roles (employee_id, role_id) VALUES (?, ?)`,
          link.employee_id,
          link.role_id,
        );
      }
      for (const block of blocks.results) {
        this.ctx.storage.sql.exec(
          `INSERT INTO security_blocks (
             id, resource_type, resource_id, created_by, severity, reason, evidence, state, created_at, cleared_at, cleared_by
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          block.id,
          block.resource_type,
          block.resource_id,
          block.created_by,
          block.severity,
          block.reason,
          block.evidence,
          block.state,
          block.created_at,
          block.cleared_at,
          block.cleared_by,
        );
      }
      for (const override of overrides.results) {
        this.ctx.storage.sql.exec(
          `INSERT INTO security_overrides (id, block_id, actor_type, actor_id, reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          override.id,
          override.block_id,
          override.actor_type,
          override.actor_id,
          override.reason,
          override.created_at,
        );
      }
      this.invalidateSnapshot();
    });
    return true;
  }

  private isReady(): boolean {
    const row = this.ctx.storage.sql
      .exec<{ org_id: string }>(`SELECT org_id FROM meta LIMIT 1`)
      .toArray()[0];
    return row !== undefined;
  }

  private meta(): MetaRow {
    const row = this.ctx.storage.sql
      .exec<MetaRow>(`SELECT org_id, owner_human_id, policy_version FROM meta`)
      .toArray()[0];
    if (!row) {
      throw new DomainError("NOT_FOUND", "Organization authority is not hydrated.");
    }
    return row;
  }

  private policyVersion(): number {
    if (!this.isReady()) {
      return 0;
    }
    return this.meta().policy_version;
  }

  private snapshot(): AuthoritySnapshot {
    if (this.cachedSnapshot) {
      return this.cachedSnapshot;
    }
    const meta = this.meta();
    const permissionsByRole = this.permissionsByRoleId();
    const employees = new Map<string, AuthorityEmployee>();
    for (const employee of this.ctx.storage.sql
      .exec<{ id: string; status: string }>(`SELECT id, status FROM employees`)
      .toArray()) {
      const permissions = new Set<string>();
      for (const link of this.ctx.storage.sql
        .exec<{ role_id: string }>(
          `SELECT role_id FROM employee_roles WHERE employee_id = ?`,
          employee.id,
        )
        .toArray()) {
        for (const permission of permissionsByRole.get(link.role_id) ?? []) {
          permissions.add(permission);
        }
      }
      employees.set(employee.id, {
        status: employee.status === "suspended" ? "suspended" : "active",
        permissions,
      });
    }
    const blocks: AuthorityBlock[] = this.ctx.storage.sql
      .exec<{
        id: string;
        resource_type: string;
        resource_id: string;
        state: string;
      }>(`SELECT id, resource_type, resource_id, state FROM security_blocks`)
      .toArray()
      .flatMap((block) =>
        block.state === "active" || block.state === "cleared"
          ? [
              {
                id: block.id,
                resourceType: block.resource_type,
                resourceId: block.resource_id,
                state: block.state,
              },
            ]
          : [],
      );
    const overriddenBlockIds = new Set(
      this.ctx.storage.sql
        .exec<{ block_id: string }>(`SELECT block_id FROM security_overrides`)
        .toArray()
        .map((row) => row.block_id),
    );
    const humanMembers = new Map<string, AuthorityHumanMember>();
    for (const member of this.ctx.storage.sql
      .exec<{ user_id: string; role: string; status: string }>(
        `SELECT user_id, role, status FROM human_memberships`,
      )
      .toArray()) {
      if (isHumanWorkspaceRole(member.role)) {
        const status =
          member.status === "suspended" || member.status === "removed" ? member.status : "active";
        humanMembers.set(member.user_id, { role: member.role, status });
      }
    }
    const computed: AuthoritySnapshot = {
      orgId: meta.org_id,
      policyVersion: meta.policy_version,
      ownerHumanId: meta.owner_human_id,
      humanMembers,
      employees,
      blocks,
      overriddenBlockIds,
    };
    this.cachedSnapshot = computed;
    return computed;
  }

  private snapshotPermissions(actorType: ActorType, actorId: string): ReadonlySet<string> {
    return actorPermissions(this.snapshot(), actorType, actorId) ?? new Set();
  }

  private permissionsByRoleId(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const row of this.ctx.storage.sql
      .exec<{ role_id: string; permission_code: string }>(
        `SELECT role_id, permission_code FROM role_permissions`,
      )
      .toArray()) {
      const list = map.get(row.role_id) ?? [];
      list.push(row.permission_code);
      map.set(row.role_id, list);
    }
    return map;
  }

  private permissionsByRoleCode(): Map<string, string[]> {
    const roles = new Map(
      this.ctx.storage.sql
        .exec<{ id: string; code: string }>(`SELECT id, code FROM roles`)
        .toArray()
        .map((role) => [role.id, role.code]),
    );
    const map = new Map<string, string[]>();
    for (const [roleId, permissions] of this.permissionsByRoleId()) {
      const code = roles.get(roleId);
      if (!code) {
        continue;
      }
      map.set(code, permissions);
    }
    return map;
  }

  private roleCodes(employeeId: string): string[] {
    return this.ctx.storage.sql
      .exec<{ code: string }>(
        `SELECT roles.code AS code
         FROM employee_roles
         JOIN roles ON roles.id = employee_roles.role_id
         WHERE employee_roles.employee_id = ?`,
        employeeId,
      )
      .toArray()
      .map((row) => row.code);
  }

  private employeeRow(employeeId: string): { id: string; status: string } | null {
    return (
      this.ctx.storage.sql
        .exec<{ id: string; status: string }>(
          `SELECT id, status FROM employees WHERE id = ?`,
          employeeId,
        )
        .toArray()[0] ?? null
    );
  }

  private roleRow(roleId: string): { id: string; code: string } | null {
    return (
      this.ctx.storage.sql
        .exec<{ id: string; code: string }>(`SELECT id, code FROM roles WHERE id = ?`, roleId)
        .toArray()[0] ?? null
    );
  }

  private blockRow(blockId: string): { id: string; created_by: string; state: string } | null {
    return (
      this.ctx.storage.sql
        .exec<{ id: string; created_by: string; state: string }>(
          `SELECT id, created_by, state FROM security_blocks WHERE id = ?`,
          blockId,
        )
        .toArray()[0] ?? null
    );
  }

  private hasRole(employeeId: string, roleId: string): boolean {
    return (
      this.ctx.storage.sql
        .exec(
          `SELECT 1 AS ok FROM employee_roles WHERE employee_id = ? AND role_id = ?`,
          employeeId,
          roleId,
        )
        .toArray().length > 0
    );
  }

  private withVersion(change: () => () => void): AppliedMutation {
    const next = this.policyVersion() + 1;
    const undoChange = change();
    this.ctx.storage.sql.exec(`UPDATE meta SET policy_version = ?`, next);
    this.invalidateSnapshot();
    return {
      version: next,
      undo: () => {
        undoChange();
        // Never rewind monotonic policy_version downward; bump it to invalidate stale caches.
        const bumped = this.policyVersion() + 1;
        this.ctx.storage.sql.exec(`UPDATE meta SET policy_version = ?`, bumped);
        this.invalidateSnapshot();
      },
    };
  }

  private apply(change: () => AppliedMutation | null): AppliedMutation | null {
    let applied: AppliedMutation | null = null;
    this.ctx.storage.transactionSync(() => {
      applied = change();
    });
    return applied;
  }

  private async project(
    applied: AppliedMutation,
    statements: D1PreparedStatement[],
  ): Promise<void> {
    const run = async () => {
      try {
        await this.env.DB.batch(statements);
      } catch (error) {
        this.ctx.storage.transactionSync(() => {
          applied.undo();
        });
        throw error;
      }
    };
    const queued = this.mutationChain.then(run, run);
    this.mutationChain = queued.catch(() => {});
    await queued;
  }

  private policyProjection(orgId: string, version: number): D1PreparedStatement {
    return this.env.DB.prepare(
      `INSERT INTO organization_policy (org_id, version, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         version = MAX(organization_policy.version, excluded.version),
         updated_at = CASE
           WHEN excluded.version >= organization_policy.version THEN excluded.updated_at
           ELSE organization_policy.updated_at
         END`,
    ).bind(orgId, version, this.now());
  }

  private assertBlockShape(command: SecurityBlockCommand): void {
    const reason = command.reason.trim();
    if (!SEVERITIES.has(command.severity) || reason.length < 1 || reason.length > 500) {
      throw new DomainError("INVALID_INPUT", "Security block is not valid.");
    }
    if (command.resourceType.trim().length < 1 || command.resourceId.trim().length < 1) {
      throw new DomainError("INVALID_INPUT", "Security block resource is not valid.");
    }
    if ((command.evidence ?? "").length > 2000) {
      throw new DomainError("INVALID_INPUT", "Security block evidence is too large.");
    }
  }

  private now(): string {
    return new Date().toISOString();
  }

  private async targetStatus(
    orgId: string,
    employeeId: string,
  ): Promise<"active" | "suspended" | null> {
    const local = this.employeeRow(employeeId);
    if (local) {
      return local.status === "suspended" ? "suspended" : "active";
    }
    const row = await this.env.DB.prepare(
      `SELECT status FROM employees WHERE org_id = ? AND id = ?`,
    )
      .bind(orgId, employeeId)
      .first<{ status: string }>();
    if (!row) {
      return null;
    }
    const normalized = row.status === "suspended" ? "suspended" : "active";
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO employees (id, status) VALUES (?, ?)`,
      employeeId,
      normalized,
    );
    return normalized;
  }

  private joinByHash(hash: string): JoinRow | null {
    return (
      this.ctx.storage.sql
        .exec<JoinRow>(
          `SELECT id, employee_id, status, expires_at, scopes FROM join_codes WHERE code_hash = ?`,
          hash,
        )
        .toArray()[0] ?? null
    );
  }

  private joinById(id: string): JoinRow | null {
    return (
      this.ctx.storage.sql
        .exec<JoinRow>(
          `SELECT id, employee_id, status, expires_at, scopes FROM join_codes WHERE id = ?`,
          id,
        )
        .toArray()[0] ?? null
    );
  }

  private deleteJoin(id: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`DELETE FROM join_codes WHERE id = ?`, id);
    });
  }

  private failureRow(employeeId: string): FailureRow | null {
    return (
      this.ctx.storage.sql
        .exec<FailureRow>(
          `SELECT window_started_at, failures FROM join_redemption_failures WHERE employee_id = ?`,
          employeeId,
        )
        .toArray()[0] ?? null
    );
  }

  private throttled(employeeId: string): boolean {
    const row = this.failureRow(employeeId);
    return (
      !!row &&
      Date.now() - row.window_started_at < JOIN_WINDOW_MS &&
      row.failures >= JOIN_FAILURE_LIMIT
    );
  }

  private noteFailure(employeeId: string): void {
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      this.ctx.storage.sql.exec(
        `DELETE FROM join_redemption_failures WHERE window_started_at <= ?`,
        now - JOIN_WINDOW_MS,
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO join_redemption_failures (employee_id, window_started_at, failures)
         VALUES (?, ?, 1)
         ON CONFLICT(employee_id) DO UPDATE SET failures = MIN(failures + 1, ?)`,
        employeeId,
        now,
        JOIN_FAILURE_LIMIT,
      );
    });
  }

  private claimJoin(id: string, nowIso: string): { kind: ClaimKind; undo: () => void } {
    let kind: ClaimKind = "missing";
    let undo = (): void => {};
    this.ctx.storage.transactionSync(() => {
      const row = this.joinById(id);
      if (!row) {
        kind = "missing";
        return;
      }
      if (row.status === "consumed") {
        kind = "consumed";
        return;
      }
      if (row.status === "revoked") {
        kind = "revoked";
        return;
      }
      if (row.status !== "active") {
        kind = "missing";
        return;
      }
      if (row.expires_at <= nowIso) {
        this.ctx.storage.sql.exec(`UPDATE join_codes SET status = 'expired' WHERE id = ?`, id);
        kind = "expired";
        undo = () => {
          this.ctx.storage.sql.exec(`UPDATE join_codes SET status = 'active' WHERE id = ?`, id);
        };
        return;
      }
      this.ctx.storage.sql.exec(
        `UPDATE join_codes SET status = 'consumed', used_at = ? WHERE id = ?`,
        nowIso,
        id,
      );
      kind = "active";
      undo = () => {
        this.ctx.storage.sql.exec(
          `UPDATE join_codes SET status = 'active', used_at = NULL WHERE id = ?`,
          id,
        );
      };
    });
    return { kind, undo };
  }
}

function issueDeny(reason: string): IssueJoinCodeResult {
  return {
    decision: "DENY",
    reason,
    joinId: null,
    code: null,
    expiresAt: null,
  };
}

function consumeDeny(reason: string): JoinConsumeResult {
  return {
    decision: "DENY",
    reason,
    joinId: null,
    employeeId: null,
    scopes: [],
  };
}

function normalizeScopes(scopes: string[]): string[] | null {
  if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > 8) {
    return null;
  }
  const unique = [...new Set(scopes)];
  if (unique.length !== scopes.length || !unique.every((scope) => isPermissionCode(scope))) {
    return null;
  }
  return unique;
}

function parseScopes(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      return [];
    }
    return parsed;
  } catch {
    return [];
  }
}

function storageText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface AppliedMutation {
  version: number;
  undo: () => void;
}
