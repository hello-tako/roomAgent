import { isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { assertEntitlement, planLimitResponse } from "./entitlements";
import { randomHex } from "./gateway-auth";
import { isDeployedEnv, resolveHttpPrincipal } from "./http-principal";
import {
  LeadEncryptionKeyMissingError,
  encryptLeadEmail,
  loadPrimaryOrgSubscription,
  revokeOrgActiveSockets,
  verifyPlatformAdmin,
} from "./platform-admin";
import { bumped, clearPlatformControlCache, digest, limitedBody } from "./platform-control";
import { readJsonObj } from "./push-queue";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { escapeCsvCell, recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { consumeRateLimit } from "./w1-rate-limit";
import {
  WebhookKeyMissingError,
  fetchWithTimeout,
  hmacSha256Hex,
  protectSigningSecret,
  resolveAndAssertSafeWebhookUrl,
  revealSigningSecret,
} from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
export type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export const W7_HUMAN_ROLES = ["owner", "admin", "member", "guest", "billing"] as const;
export type W7HumanRole = (typeof W7_HUMAN_ROLES)[number];
export type W7OrgRole = W7HumanRole | null;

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

const GUEST_ALLOWED_ROOM_SCOPES = [
  "room.read",
  "room.message.send",
  "task.read",
  "task.create",
  "artifact.read",
  "artifact.comment",
] as const;

const MEMBER_ACTIONS = new Set([
  "room.read",
  "room.message.send",
  "task.read",
  "task.create",
  "task.assign",
  "task.cancel",
  "artifact.read",
  "artifact.comment",
  "artifact.create",
  "artifact.modify",
  "artifact.review",
  "artifact.approve",
  "workflow.approve",
]);

const GUEST_ROOM_SCOPED_ACTIONS = new Set<string>(GUEST_ALLOWED_ROOM_SCOPES);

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
  "enterprise.sso.manage",
  "scim.manage",
  "audit_export.manage",
  "residency.manage",
  "referral.manage",
]);

const SSO_SECRET_KEY_RE = /(?:secret|private[_-]?key|signing[_-]?key|token|password|cert)/i;
const SSO_URL_METADATA_KEYS = new Set([
  "metadata_url",
  "jwks_uri",
  "sso_url",
  "acs_url",
  "token_endpoint",
  "authorization_endpoint",
]);
const AUDIT_EXPORT_R2_RE = /^r2:\/\/[A-Za-z0-9._/-]{1,200}$/;
const FUNNEL_ALLOWED_KEYS = new Set(["org_id", "stage", "locale", "day_bucket"]);
const W7_CONTACT_EMAIL_PEPPER = "w7-contact-sales-email-v1";
const W7_FUNNEL_ORG_PEPPER = "w7-funnel-org-id-v1";
const REFERRAL_STAGE_RANK: Record<"signed_up" | "activated" | "paid", number> = {
  signed_up: 0,
  activated: 1,
  paid: 2,
};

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
  status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 502 | 503,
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

function scimError(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 502 | 503,
  detail: string,
  scimType?: string,
): Response {
  return c.json(
    {
      schemas: [SCIM_ERROR_SCHEMA],
      status: String(status),
      ...(scimType ? { scimType } : {}),
      detail,
    },
    status,
  );
}

type ScimRecoveryKind = "create" | "update" | "delete";
type ScimRecoveryStatus = "pending" | "completed" | "recovery_required" | "failed";

type ScimRecoveryIntent =
  | {
      version: 1;
      kind: "create";
      userName: string;
      displayName: string;
      externalId: string | null;
      active: boolean;
      actorId: string;
      tokenId: string;
      timestamp: string;
    }
  | {
      version: 1;
      kind: "update";
      finalStatus: "active" | "suspended";
      finalDisplayName: string;
      finalUserName: string;
      finalExternalId: string | null;
      writeProfile: boolean;
      updateDisplayName: boolean;
      nextActive: boolean | null;
      restoreRole: "owner" | "admin" | "member" | "viewer";
      actorId: string | null;
      tokenId: string;
      timestamp: string;
    }
  | {
      version: 1;
      kind: "delete";
      actorId: string | null;
      tokenId: string;
      timestamp: string;
    };

type ScimRecoveryBeginResult =
  | { state: "claimed"; claimToken: string }
  | { state: "completed" | "busy" | "recovery_required" | "failed" | "conflict" };

const SCIM_RECOVERY_LEASE_MS = 15 * 60 * 1000;

function canonicalScimPayload(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalScimPayload(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left.localeCompare(right),
    );
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalScimPayload(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

async function scimRecoveryIntentHash(intent: ScimRecoveryIntent): Promise<string> {
  const stableIntent = Object.fromEntries(
    Object.entries(intent).filter(([key]) => key !== "timestamp"),
  );
  return sha256Hex(canonicalScimPayload(stableIntent));
}

async function scimRecoveryOperationId(
  orgId: string,
  operation: ScimRecoveryKind,
  userId: string,
  body: unknown,
  idempotencyKey?: string,
): Promise<string> {
  const stableRequestKey = idempotencyKey?.trim();
  const requestIdentity = stableRequestKey
    ? `key:${stableRequestKey}`
    : `body:${canonicalScimPayload(body)}`;
  const digest = await sha256Hex(
    `${orgId}\u001f${operation}\u001f${userId}\u001f${requestIdentity}`,
  );
  return `scimop_${digest}`;
}

async function recordScimActionAudit(
  env: Env,
  input: {
    operationId: string;
    orgId: string;
    userId: string;
    actorId: string;
    operation: ScimRecoveryKind;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    await recordSensitiveAuditIfEnabled(env, {
      orgId: input.orgId,
      actorType: "system",
      actorId: input.actorId,
      category: "role.change",
      action: `w7.scim.user.${input.operation}`,
      targetType: "user",
      targetId: input.userId,
      metadata: input.metadata,
      idempotencyKey: `scim:${input.operationId}:action`,
    });
  } catch {
    throw new Error("SCIM_AUDIT_WRITE_FAILED");
  }
}

async function beginScimRecoveryOperation(
  env: Env,
  input: {
    operationId: string;
    orgId: string;
    userId: string;
    operation: ScimRecoveryKind;
    intent: ScimRecoveryIntent;
  },
): Promise<ScimRecoveryBeginResult> {
  const nowIso = new Date().toISOString();
  const leaseExpiresAt = new Date(Date.now() + SCIM_RECOVERY_LEASE_MS).toISOString();
  const claimToken = randomHex(24);
  const intentJson = canonicalScimPayload(input.intent);
  const intentHash = await scimRecoveryIntentHash(input.intent);
  await env.DB.prepare(
    `INSERT INTO w7_scim_recovery_operations (
       operation_id, org_id, user_id, operation, phase, status, last_error,
       created_at, updated_at, intent_json, intent_hash, claim_token, claim_expires_at
     ) VALUES (?, ?, ?, ?, 'intent', 'pending', NULL, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(operation_id) DO NOTHING`,
  )
    .bind(
      input.operationId,
      input.orgId,
      input.userId,
      input.operation,
      nowIso,
      nowIso,
      intentJson,
      intentHash,
      claimToken,
      leaseExpiresAt,
    )
    .run();

  const row = await env.DB.prepare(
    `SELECT status, intent_hash, claim_token, claim_expires_at
     FROM w7_scim_recovery_operations WHERE operation_id = ? AND org_id = ? LIMIT 1`,
  )
    .bind(input.operationId, input.orgId)
    .first<{
      status: ScimRecoveryStatus;
      intent_hash: string | null;
      claim_token: string | null;
      claim_expires_at: string | null;
    }>();
  if (!row) return { state: "conflict" };
  if (row.intent_hash && row.intent_hash !== intentHash) return { state: "conflict" };
  if (row.claim_token === claimToken) return { state: "claimed", claimToken };
  if (row.status === "completed") return { state: "completed" };
  if (row.status === "failed") return { state: "failed" };
  if (row.claim_expires_at && row.claim_expires_at > nowIso) return { state: "busy" };
  return { state: "recovery_required" };
}

async function advanceScimRecoveryOperation(
  env: Env,
  operationId: string,
  claimToken: string,
  phase: string,
  status: ScimRecoveryStatus = "pending",
  errorCode: string | null = null,
): Promise<void> {
  const nowIso = new Date().toISOString();
  const leaseExpiresAt = new Date(Date.now() + SCIM_RECOVERY_LEASE_MS).toISOString();
  const terminal = status === "completed" || status === "failed";
  const res = await env.DB.prepare(
    `UPDATE w7_scim_recovery_operations
     SET phase = ?, status = ?, last_error = ?, updated_at = ?,
         intent_json = CASE WHEN ? = 1 THEN NULL ELSE intent_json END,
         claim_token = CASE WHEN ? = 1 THEN NULL ELSE claim_token END,
         claim_expires_at = CASE WHEN ? = 1 THEN NULL ELSE ? END
     WHERE operation_id = ? AND claim_token = ?`,
  )
    .bind(
      phase,
      status,
      errorCode,
      nowIso,
      terminal ? 1 : 0,
      status === "pending" ? 0 : 1,
      status === "pending" ? 0 : 1,
      leaseExpiresAt,
      operationId,
      claimToken,
    )
    .run();
  if ((res.meta.changes ?? 0) !== 1) throw new Error("SCIM_RECOVERY_CLAIM_LOST");
}

function parseScimRecoveryIntent(
  raw: string,
  operation: ScimRecoveryKind,
): ScimRecoveryIntent | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const intent = value as Record<string, unknown>;
  if (intent.version !== 1 || intent.kind !== operation) return null;
  if (
    typeof intent.timestamp !== "string" ||
    Number.isNaN(Date.parse(intent.timestamp)) ||
    typeof intent.tokenId !== "string" ||
    !intent.tokenId
  ) {
    return null;
  }
  if (intent.actorId !== null && typeof intent.actorId !== "string") return null;

  if (operation === "create") {
    if (
      typeof intent.userName !== "string" ||
      typeof intent.displayName !== "string" ||
      (intent.externalId !== null && typeof intent.externalId !== "string") ||
      typeof intent.active !== "boolean" ||
      typeof intent.actorId !== "string"
    ) {
      return null;
    }
    return intent as ScimRecoveryIntent;
  }
  if (operation === "update") {
    if (
      (intent.finalStatus !== "active" && intent.finalStatus !== "suspended") ||
      typeof intent.finalDisplayName !== "string" ||
      typeof intent.finalUserName !== "string" ||
      (intent.finalExternalId !== null && typeof intent.finalExternalId !== "string") ||
      typeof intent.writeProfile !== "boolean" ||
      typeof intent.updateDisplayName !== "boolean" ||
      (intent.nextActive !== null && typeof intent.nextActive !== "boolean") ||
      !["owner", "admin", "member", "viewer"].includes(String(intent.restoreRole))
    ) {
      return null;
    }
    return intent as ScimRecoveryIntent;
  }
  return intent as ScimRecoveryIntent;
}

async function executeScimRecoveryIntent(
  env: Env,
  input: {
    operationId: string;
    orgId: string;
    userId: string;
    operation: ScimRecoveryKind;
    claimToken: string;
    intent: ScimRecoveryIntent;
  },
): Promise<{ state: "completed" } | { state: "failed"; code: string }> {
  if (input.intent.kind !== input.operation) throw new Error("SCIM_INTENT_KIND_MISMATCH");
  const orgRow = await env.DB.prepare(
    `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
  )
    .bind(input.orgId)
    .first<{ created_by_user_id: string }>();
  if (!orgRow) throw new Error("SCIM_ORGANIZATION_UNAVAILABLE");
  if (!input.intent.actorId || input.intent.actorId !== orgRow.created_by_user_id) {
    throw new Error("SCIM_PRIMARY_OWNER_CHANGED");
  }

  const orgStub = env.ORGANIZATION.getByName(`org:${input.orgId}`);
  const advance = (
    phase: string,
    status: ScimRecoveryStatus = "pending",
    errorCode: string | null = null,
  ) =>
    advanceScimRecoveryOperation(
      env,
      input.operationId,
      input.claimToken,
      phase,
      status,
      errorCode,
    );
  const nowIso = input.intent.timestamp;
  await advance("reconcile_started");

  if (input.intent.kind === "create") {
    const [existingIdentity, existingMembership, existingProfiles] = await Promise.all([
      env.DB.prepare(`SELECT id FROM human_users WHERE id = ? LIMIT 1`)
        .bind(input.userId)
        .first<{ id: string }>(),
      env.DB.prepare(
        `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
      )
        .bind(input.orgId, input.userId)
        .first<{ status: string }>(),
      orgStub.listScimProfiles(input.orgId),
    ]);
    const existingProfile = existingProfiles.some((profile) => profile.userId === input.userId);
    const profile = await orgStub.upsertScimProfile({
      orgId: input.orgId,
      userId: input.userId,
      userName: input.intent.userName,
      externalId: input.intent.externalId,
    });
    if (!profile.ok) throw new Error("SCIM_USER_NAME_CONFLICT");
    await advance("profile_written");

    await env.DB.prepare(
      `INSERT OR IGNORE INTO human_users (id, display_name, created_at) VALUES (?, ?, ?)`,
    )
      .bind(input.userId, input.intent.displayName, nowIso)
      .run();
    await advance("local_identity_written");

    const membershipWrite = input.intent.active
      ? await env.DB.prepare(
          `INSERT INTO organization_human_memberships (
             id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at
           )
           SELECT ?, ?, ?, 'member', 'active', ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM organization_human_memberships
                         WHERE org_id = ? AND user_id = ? AND status = 'active')
              OR (SELECT COUNT(*) FROM organization_human_memberships
                  WHERE org_id = ? AND status = 'active') <
                 COALESCE((SELECT seat_quantity FROM billing_subscriptions
                           WHERE org_id = ? AND entitlement_status = 'active'
                           ORDER BY updated_at DESC LIMIT 1), 1)
           ON CONFLICT(org_id, user_id) DO UPDATE SET
             role = 'member', status = 'active', updated_at = excluded.updated_at`,
        )
          .bind(
            makeId("hmem"),
            input.orgId,
            input.userId,
            orgRow.created_by_user_id,
            nowIso,
            nowIso,
            input.orgId,
            input.userId,
            input.orgId,
            input.orgId,
          )
          .run()
      : await env.DB.prepare(
          `INSERT OR IGNORE INTO organization_human_memberships (
             id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at
           ) VALUES (?, ?, ?, 'member', 'suspended', ?, ?, ?)`,
        )
          .bind(
            makeId("hmem"),
            input.orgId,
            input.userId,
            orgRow.created_by_user_id,
            nowIso,
            nowIso,
          )
          .run();
    if (input.intent.active && (membershipWrite.meta.changes ?? 0) !== 1) {
      if (!existingIdentity && !existingMembership && !existingProfile) {
        try {
          await orgStub.deleteScimProfile(input.orgId, input.userId);
          await env.DB.prepare(
            `DELETE FROM human_users WHERE id = ?
             AND NOT EXISTS (SELECT 1 FROM organization_human_memberships WHERE user_id = ?)`,
          )
            .bind(input.userId, input.userId)
            .run();
          await advance("seat_limit_compensated");
        } catch {
          throw new Error("SCIM_COMPENSATION_REQUIRED");
        }
      }
      throw new Error("SCIM_SEAT_LIMIT_CHANGED");
    }
    await advance("membership_written");

    await env.DB.prepare(
      `INSERT INTO w7_org_role_bindings (
         id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at
       ) VALUES (?, ?, ?, 'member', '[]', ?, ?, ?, ?)
       ON CONFLICT(org_id, user_id) DO UPDATE SET
         role = 'member', room_scope_json = '[]', granted_by = excluded.granted_by,
         status = excluded.status, updated_at = excluded.updated_at`,
    )
      .bind(
        makeId("w7rb"),
        input.orgId,
        input.userId,
        input.intent.tokenId,
        input.intent.active ? "active" : "revoked",
        nowIso,
        nowIso,
      )
      .run();
    await advance("role_binding_written");

    if (input.intent.active) {
      await advance("organization_membership_write_intent");
      let decision: { decision: "ALLOW" | "DENY"; reason: string };
      try {
        decision = await orgStub.upsertHumanMember({
          orgId: input.orgId,
          actorType: "human",
          actorId: orgRow.created_by_user_id,
          targetUserId: input.userId,
          role: "member",
        });
      } catch {
        try {
          await orgStub.removeHumanMember({
            orgId: input.orgId,
            actorType: "human",
            actorId: orgRow.created_by_user_id,
            targetUserId: input.userId,
          });
          await orgStub.deleteScimProfile(input.orgId, input.userId);
          await env.DB.batch([
            env.DB.prepare(
              `DELETE FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ?`,
            ).bind(input.orgId, input.userId),
            env.DB.prepare(
              `DELETE FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
            ).bind(input.orgId, input.userId),
            env.DB.prepare(`DELETE FROM human_users WHERE id = ?`).bind(input.userId),
          ]);
          return { state: "failed", code: "ORG_AUTHORITY_UNAVAILABLE_COMPENSATED" };
        } catch {
          throw new Error("SCIM_COMPENSATION_REQUIRED");
        }
      }
      if (decision.decision !== "ALLOW") {
        try {
          await orgStub.removeHumanMember({
            orgId: input.orgId,
            actorType: "human",
            actorId: orgRow.created_by_user_id,
            targetUserId: input.userId,
          });
          await orgStub.deleteScimProfile(input.orgId, input.userId);
          await env.DB.batch([
            env.DB.prepare(
              `DELETE FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ?`,
            ).bind(input.orgId, input.userId),
            env.DB.prepare(
              `DELETE FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
            ).bind(input.orgId, input.userId),
            env.DB.prepare(`DELETE FROM human_users WHERE id = ?`).bind(input.userId),
          ]);
          return { state: "failed", code: "ORG_AUTHORITY_REJECTED_COMPENSATED" };
        } catch {
          throw new Error("SCIM_COMPENSATION_REQUIRED");
        }
      }
      await advance("organization_membership_written");
    } else {
      await advance("organization_membership_not_required");
    }
    await recordScimActionAudit(env, {
      operationId: input.operationId,
      orgId: input.orgId,
      userId: input.userId,
      actorId: input.intent.tokenId,
      operation: input.operation,
      metadata: { active: input.intent.active },
    });
    return { state: "completed" };
  }

  if (input.intent.kind === "update") {
    const existing = await env.DB.prepare(
      `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(input.orgId, input.userId)
      .first<{ status: string }>();
    if (!existing || existing.status === "removed") throw new Error("SCIM_TARGET_UNAVAILABLE");

    if (input.intent.nextActive === true && existing.status !== "active") {
      // Atomically reserve an available seat before asking Organization DO to reactivate access.
      const reservation = await env.DB.prepare(
        `UPDATE organization_human_memberships SET status = 'active', updated_at = ?
         WHERE org_id = ? AND user_id = ? AND status NOT IN ('active', 'removed')
           AND (SELECT COUNT(*) FROM organization_human_memberships
                WHERE org_id = ? AND status = 'active') <
               COALESCE((SELECT seat_quantity FROM billing_subscriptions
                         WHERE org_id = ? AND entitlement_status = 'active'
                         ORDER BY updated_at DESC LIMIT 1), 1)`,
      )
        .bind(nowIso, input.orgId, input.userId, input.orgId, input.orgId)
        .run();
      if ((reservation.meta.changes ?? 0) !== 1) {
        const current = await env.DB.prepare(
          `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
        )
          .bind(input.orgId, input.userId)
          .first<{ status: string }>();
        if (!current || current.status === "removed") throw new Error("SCIM_TARGET_UNAVAILABLE");
        if (current.status !== "active") throw new Error("SCIM_SEAT_LIMIT_CHANGED");
      } else {
        await advance("seat_reserved");
      }
    }

    if (input.intent.writeProfile) {
      await advance("profile_write_intent");
      const profile = await orgStub.upsertScimProfile({
        orgId: input.orgId,
        userId: input.userId,
        userName: input.intent.finalUserName,
        externalId: input.intent.finalExternalId,
      });
      if (!profile.ok) throw new Error("SCIM_USER_NAME_CONFLICT");
      await advance("profile_written");
    }

    if (input.intent.nextActive === false) {
      await advance("organization_remove_intent");
      const decision = await orgStub.removeHumanMember({
        orgId: input.orgId,
        actorType: "human",
        actorId: orgRow.created_by_user_id,
        targetUserId: input.userId,
      });
      if (decision.decision !== "ALLOW") throw new Error("ORG_AUTHORITY_REJECTED");
      await advance("organization_member_removed");
    } else if (input.intent.nextActive === true) {
      await advance("organization_upsert_intent");
      const decision = await orgStub.upsertHumanMember({
        orgId: input.orgId,
        actorType: "human",
        actorId: orgRow.created_by_user_id,
        targetUserId: input.userId,
        role: input.intent.restoreRole,
      });
      if (decision.decision !== "ALLOW") throw new Error("ORG_AUTHORITY_REJECTED");
      await advance("organization_member_upserted");
    }

    const statements: D1PreparedStatement[] = [
      env.DB.prepare(
        `UPDATE organization_human_memberships SET status = ?, updated_at = ? WHERE org_id = ? AND user_id = ?`,
      ).bind(input.intent.finalStatus, nowIso, input.orgId, input.userId),
    ];
    if (input.intent.updateDisplayName) {
      const multiOrgRow = await env.DB.prepare(
        `SELECT COUNT(DISTINCT org_id) AS n FROM organization_human_memberships WHERE user_id = ? AND status = 'active'`,
      )
        .bind(input.userId)
        .first<{ n: number }>();
      if (Number(multiOrgRow?.n ?? 0) <= 1) {
        statements.push(
          env.DB.prepare(`UPDATE human_users SET display_name = ? WHERE id = ?`).bind(
            input.intent.finalDisplayName,
            input.userId,
          ),
        );
      }
    }
    if (input.intent.nextActive === false) {
      statements.push(
        env.DB.prepare(
          `UPDATE w7_org_role_bindings SET status = 'revoked', updated_at = ? WHERE org_id = ? AND user_id = ?`,
        ).bind(nowIso, input.orgId, input.userId),
        env.DB.prepare(`DELETE FROM w7_org_group_members WHERE org_id = ? AND user_id = ?`).bind(
          input.orgId,
          input.userId,
        ),
        env.DB.prepare(
          `UPDATE w7_ownership_transfers SET status = 'cancelled' WHERE org_id = ? AND status = 'pending' AND (from_user_id = ? OR to_user_id = ?)`,
        ).bind(input.orgId, input.userId, input.userId),
        env.DB.prepare(
          `DELETE FROM room_roles WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
        ).bind(input.orgId, input.userId),
        env.DB.prepare(
          `UPDATE human_sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
        ).bind(nowIso, input.orgId, input.userId),
        env.DB.prepare(
          `UPDATE human_cookie_sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
        ).bind(nowIso, input.orgId, input.userId),
        env.DB.prepare(
          `UPDATE gateway_tokens SET revoked_at = ? WHERE org_id = ? AND created_by_user_id = ? AND revoked_at IS NULL`,
        ).bind(nowIso, input.orgId, input.userId),
        env.DB.prepare(
          `UPDATE mcp_oauth_grants SET status = 'denied' WHERE org_id = ? AND created_by_user_id = ? AND status IN ('pending', 'approved')`,
        ).bind(input.orgId, input.userId),
      );
    } else if (input.intent.nextActive === true) {
      statements.push(
        env.DB.prepare(
          `UPDATE w7_org_role_bindings SET status = 'active', updated_at = ? WHERE org_id = ? AND user_id = ?`,
        ).bind(nowIso, input.orgId, input.userId),
      );
      const binding = await env.DB.prepare(
        `SELECT role, room_scope_json FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ? LIMIT 1`,
      )
        .bind(input.orgId, input.userId)
        .first<{ role: string; room_scope_json: string }>();
      if (binding?.role === "guest") {
        for (const roomId of safeParseStringArray(binding.room_scope_json)) {
          statements.push(
            env.DB.prepare(
              `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
               VALUES (?, ?, 'human', ?, 'member')
               ON CONFLICT(org_id, room_id, actor_type, actor_id) DO UPDATE SET role = 'member'`,
            ).bind(input.orgId, roomId, input.userId),
          );
        }
      }
    }
    await advance("local_commit_intent");
    await env.DB.batch(statements);
    await advance("local_state_committed");
    await recordScimActionAudit(env, {
      operationId: input.operationId,
      orgId: input.orgId,
      userId: input.userId,
      actorId: input.intent.tokenId,
      operation: input.operation,
      metadata: { active: input.intent.finalStatus === "active" },
    });
    return { state: "completed" };
  }

  await advance("organization_remove_intent");
  const removeDecision = await orgStub.removeHumanMember({
    orgId: input.orgId,
    actorType: "human",
    actorId: orgRow.created_by_user_id,
    targetUserId: input.userId,
  });
  if (removeDecision.decision !== "ALLOW") throw new Error("ORG_AUTHORITY_REJECTED");
  await advance("organization_member_removed");
  await advance("profile_delete_intent");
  await orgStub.deleteScimProfile(input.orgId, input.userId);
  await advance("profile_deleted");
  await advance("local_commit_intent");
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE organization_human_memberships SET status = 'removed', updated_at = ? WHERE org_id = ? AND user_id = ?`,
    ).bind(nowIso, input.orgId, input.userId),
    env.DB.prepare(
      `UPDATE w7_org_role_bindings SET status = 'revoked', updated_at = ? WHERE org_id = ? AND user_id = ?`,
    ).bind(nowIso, input.orgId, input.userId),
    env.DB.prepare(`DELETE FROM w7_org_group_members WHERE org_id = ? AND user_id = ?`).bind(
      input.orgId,
      input.userId,
    ),
    env.DB.prepare(
      `UPDATE w7_ownership_transfers SET status = 'cancelled' WHERE org_id = ? AND status = 'pending' AND (from_user_id = ? OR to_user_id = ?)`,
    ).bind(input.orgId, input.userId, input.userId),
    env.DB.prepare(
      `DELETE FROM room_roles WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
    ).bind(input.orgId, input.userId),
    env.DB.prepare(
      `UPDATE human_sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
    ).bind(nowIso, input.orgId, input.userId),
    env.DB.prepare(
      `UPDATE human_cookie_sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
    ).bind(nowIso, input.orgId, input.userId),
    env.DB.prepare(
      `UPDATE gateway_tokens SET revoked_at = ? WHERE org_id = ? AND created_by_user_id = ? AND revoked_at IS NULL`,
    ).bind(nowIso, input.orgId, input.userId),
    env.DB.prepare(
      `UPDATE mcp_oauth_grants SET status = 'denied' WHERE org_id = ? AND created_by_user_id = ? AND status IN ('pending', 'approved')`,
    ).bind(input.orgId, input.userId),
  ]);
  await advance("local_state_committed");
  await recordScimActionAudit(env, {
    operationId: input.operationId,
    orgId: input.orgId,
    userId: input.userId,
    actorId: input.intent.tokenId,
    operation: input.operation,
  });
  return { state: "completed" };
}

function isValidCalendarDayBucket(dayBucket: string): boolean {
  if (!DAY_BUCKET_RE.test(dayBucket)) return false;
  const parsed = new Date(`${dayBucket}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 10) === dayBucket;
}

function resolveHmacPepper(env: Env, domainLabel: string, fallbackPepper: string): string {
  const configured = (env as Env & { WEBHOOK_ENCRYPTION_KEY?: string }).WEBHOOK_ENCRYPTION_KEY;
  if (configured && configured.trim().length >= 16) {
    return `${domainLabel}:${configured.trim()}`;
  }
  return `${domainLabel}:${fallbackPepper}`;
}

export async function hashW7ContactEmail(env: Env, email: string): Promise<string> {
  const material = resolveHmacPepper(env, "w7_contact_email", W7_CONTACT_EMAIL_PEPPER);
  return hmacSha256Hex(material, email.trim().toLowerCase());
}

export async function hashW7FunnelOrgId(env: Env, orgId: string): Promise<string> {
  const material = resolveHmacPepper(env, "w7_funnel_org", W7_FUNNEL_ORG_PEPPER);
  return hmacSha256Hex(material, orgId.trim());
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

const GUEST_ROOM_SCOPED_SCOPES = new Set<string>(GUEST_ALLOWED_ROOM_SCOPES);

/** Resolves room list filtering scope for W7 5-role RBAC when W7_TEAM_RBAC_V2_ENABLED="1". */
export async function resolveW7RoomScopeFilter(
  env: Env,
  orgId: string,
  userId: string,
): Promise<
  | { restricted: false }
  | { restricted: true; denyAll: boolean; allowedRoomIds: Set<string>; role: W7OrgRole }
> {
  if (!isUltraFlagEnabled(env, "W7_TEAM_RBAC_V2_ENABLED")) {
    return { restricted: false };
  }
  const resolved = await resolveW7HumanRole(env, orgId, userId);
  if (!resolved.active || !resolved.role || resolved.role === "billing") {
    return {
      restricted: true,
      denyAll: true,
      allowedRoomIds: new Set<string>(),
      role: resolved.role,
    };
  }
  if (resolved.role === "guest") {
    return {
      restricted: true,
      denyAll: false,
      allowedRoomIds: new Set<string>(resolved.roomScope),
      role: "guest",
    };
  }
  return { restricted: false };
}

/** Synchronizes active w7_org_role_bindings and room_roles when legacy human membership changes or is removed. */
export async function syncW7RoleBindingFromMembership(
  db: D1Database,
  orgId: string,
  userId: string,
  role: "owner" | "admin" | "member" | "viewer" | "removed" | null,
  grantedBy: string,
  nowIso: string,
): Promise<void> {
  if (role === "removed" || role === null) {
    await db.batch([
      db
        .prepare(
          `UPDATE w7_org_role_bindings
           SET status = 'revoked', updated_at = ?
           WHERE org_id = ? AND user_id = ?`,
        )
        .bind(nowIso, orgId, userId),
      db
        .prepare(
          `DELETE FROM room_roles
           WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
        )
        .bind(orgId, userId),
    ]);
    return;
  }

  const existing = await db
    .prepare(
      `SELECT role, status FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<{ role: string; status: string }>();
  if (!existing || existing.status !== "active") {
    return;
  }

  if (W7_ROLE_SET.has(existing.role)) {
    const mappedCurrent = mapMembershipRoleFromW7(existing.role as W7HumanRole);
    if (mappedCurrent === role) {
      return;
    }
  }

  const nextW7Role = mapW7RoleFromMembership(role);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE w7_org_role_bindings
         SET role = ?, room_scope_json = '[]', granted_by = ?, updated_at = ?
         WHERE org_id = ? AND user_id = ?`,
      )
      .bind(nextW7Role, grantedBy, nowIso, orgId, userId),
  ];
  if (nextW7Role === "guest") {
    stmts.push(
      db
        .prepare(
          `DELETE FROM room_roles
           WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
        )
        .bind(orgId, userId),
    );
  }
  await db.batch(stmts);
}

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
      request: c.req.raw,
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
  user_name?: string | null;
  external_id?: string | null;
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

function parseScimFilter(
  rawFilter: string,
): { ok: true; attr: "userName" | "externalId"; value: string } | { ok: false } {
  const trimmed = rawFilter.trim();
  if (!trimmed) return { ok: false };
  const match = trimmed.match(
    /^(?:urn:ietf:params:scim:schemas:core:2\.0:User:)?(userName|externalId)\s+eq\s+"((?:\\.|[^"\\])*)"$/i,
  );
  if (!match || !match[1] || match[2] === undefined) {
    return { ok: false };
  }
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(`"${match[2]}"`);
  } catch {
    return { ok: false };
  }
  if (typeof parsedValue !== "string") {
    return { ok: false };
  }
  const attr = match[1].toLowerCase() === "username" ? "userName" : "externalId";
  return { ok: true, attr, value: parsedValue };
}

async function encryptSsoSecretFailClosed(env: Env, plaintext: string): Promise<string> {
  if (plaintext.startsWith("enc:v1:")) return plaintext;
  const encryptionMaterial = (env as Env & { WEBHOOK_ENCRYPTION_KEY?: string })
    .WEBHOOK_ENCRYPTION_KEY;
  if (!encryptionMaterial || encryptionMaterial.trim().length < 16) {
    throw new WebhookKeyMissingError();
  }
  const encrypted = await protectSigningSecret(env, plaintext);
  if (!encrypted.startsWith("enc:v1:")) {
    throw new WebhookKeyMissingError();
  }
  return encrypted;
}

function redactSsoMetadata(meta: Record<string, unknown>): {
  redacted: Record<string, unknown>;
  hasSecrets: boolean;
} {
  let hasSecrets = false;
  const redactValue = (key: string, val: unknown): unknown => {
    const isEncryptedStr = typeof val === "string" && val.startsWith("enc:v1:");
    if (SSO_SECRET_KEY_RE.test(key) || isEncryptedStr) {
      if (val !== null && val !== undefined && val !== "") {
        hasSecrets = true;
        return "[REDACTED]";
      }
      return val;
    }
    if (Array.isArray(val)) {
      return val.map((item) =>
        typeof item === "string" && item.startsWith("enc:v1:")
          ? ((hasSecrets = true), "[REDACTED]")
          : item && typeof item === "object" && !Array.isArray(item)
            ? redactObj(item as Record<string, unknown>)
            : item,
      );
    }
    if (val && typeof val === "object") {
      return redactObj(val as Record<string, unknown>);
    }
    return val;
  };
  const redactObj = (obj: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = redactValue(k, v);
    }
    return out;
  };
  return { redacted: redactObj(meta), hasSecrets };
}

function decodeBase64UrlBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padLen = (4 - (input.length % 4)) % 4;
  const b64 = input.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat(padLen);
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function decodeJwtJsonPart(input: string): Record<string, unknown> | null {
  const bytes = decodeBase64UrlBytes(input);
  if (!bytes) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Invalid JSON segment.
  }
  return null;
}

async function validateAuditExportDestination(
  destinationRef: string,
  dnsFetcher: typeof fetch = fetch,
): Promise<{ ok: true; kind: "r2" | "webhook"; normalized: string } | { ok: false }> {
  const trimmed = destinationRef.trim();
  if (trimmed.startsWith("r2://")) {
    if (!AUDIT_EXPORT_R2_RE.test(trimmed)) {
      return { ok: false };
    }
    const keyPath = trimmed.slice("r2://".length);
    const segments = keyPath.split("/");
    if (
      !keyPath ||
      keyPath.startsWith("/") ||
      keyPath.endsWith("/") ||
      segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")
    ) {
      return { ok: false };
    }
    return { ok: true, kind: "r2", normalized: trimmed };
  }
  if (trimmed.startsWith("https://")) {
    const check = await resolveAndAssertSafeWebhookUrl(trimmed, dnsFetcher);
    if (!check.ok) {
      return { ok: false };
    }
    return { ok: true, kind: "webhook", normalized: check.url.toString() };
  }
  return { ok: false };
}

interface ScheduledExportRecord {
  id: string;
  org_id: string;
  cadence: "daily" | "weekly" | "monthly";
  format: "csv" | "jsonl";
  destination_ref: string;
  status: string;
  last_exported_at: string | null;
}

interface AuditLogExportRow {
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
}

async function executeScheduledAuditExport(
  env: Env,
  schedule: ScheduledExportRecord,
  options: {
    nowIso?: string;
    dnsFetcher?: typeof fetch;
    webhookFetcher?: typeof fetch;
    actorType?: "human" | "system";
    actorId?: string;
  } = {},
): Promise<{
  rowCount: number;
  lastExportedAt: string;
  content: string;
  r2Key: string | null;
  lastSeq: number;
}> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const dnsFetcher = options.dnsFetcher ?? ((input, init) => globalThis.fetch(input, init));
  const webhookFetcher = options.webhookFetcher ?? ((input, init) => globalThis.fetch(input, init));
  const orgStub = env.ORGANIZATION.getByName(`org:${schedule.org_id}`);

  const cursorSeq =
    schedule.last_exported_at !== null
      ? await orgStub.getAuditExportCursor(schedule.org_id, schedule.id)
      : 0;

  let rows: AuditLogExportRow[];
  if (cursorSeq !== null) {
    const res = await env.DB.prepare(
      `SELECT id, org_id, seq, prev_hash, entry_hash, actor_type, actor_id, category, action,
              target_type, target_id, metadata_json, ip_hash, created_at
       FROM org_immutable_audit_logs
       WHERE org_id = ? AND seq > ?
       ORDER BY seq ASC
       LIMIT 5000`,
    )
      .bind(schedule.org_id, cursorSeq)
      .all<AuditLogExportRow>();
    rows = res.results ?? [];
  } else {
    const res = await env.DB.prepare(
      `SELECT id, org_id, seq, prev_hash, entry_hash, actor_type, actor_id, category, action,
              target_type, target_id, metadata_json, ip_hash, created_at
       FROM org_immutable_audit_logs
       WHERE org_id = ? AND created_at > ?
       ORDER BY seq ASC
       LIMIT 5000`,
    )
      .bind(schedule.org_id, schedule.last_exported_at ?? "1970-01-01T00:00:00.000Z")
      .all<AuditLogExportRow>();
    rows = res.results ?? [];
  }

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
      [cols.join(","), ...rows.map((r) => cols.map((col) => escapeCsvCell(r[col])).join(","))].join(
        "\r\n",
      ) + "\r\n";
  } else {
    content = rows.map((r) => JSON.stringify(r)).join("\n");
  }

  const prevSeq = cursorSeq ?? 0;
  const nextSeq = rows.length > 0 ? rows[rows.length - 1]!.seq : prevSeq;
  let r2Key: string | null = null;

  if (schedule.destination_ref.startsWith("r2://")) {
    const destValidation = await validateAuditExportDestination(
      schedule.destination_ref,
      dnsFetcher,
    );
    if (!destValidation.ok) {
      throw new Error("INVALID_DESTINATION");
    }
    let basePrefix = `org-${schedule.org_id}/`;
    if (isUltraFlagEnabled(env, "DATA_RESIDENCY_ENABLED")) {
      const resRow = await env.DB.prepare(
        `SELECT r2_prefix FROM w7_org_residency WHERE org_id = ? LIMIT 1`,
      )
        .bind(schedule.org_id)
        .first<{ r2_prefix: string }>();
      basePrefix = resRow?.r2_prefix ?? mapResidencyToCloudflare(schedule.org_id, "auto").r2_prefix;
    }
    if (!basePrefix.endsWith("/")) basePrefix += "/";
    const destSubpath = schedule.destination_ref.slice("r2://".length);
    const firstSeq = rows.length > 0 ? rows[0]!.seq : nextSeq;
    const ext = schedule.format === "csv" ? "csv" : "jsonl";
    const safeStamp = nowIso.replaceAll(":", "-").replaceAll(".", "-");
    r2Key = `${basePrefix}audit-exports/${destSubpath}/${schedule.id}/${safeStamp}_seq_${firstSeq}_${nextSeq}.${ext}`;

    const r2Bucket = (env as Env & { ARTIFACTS?: R2Bucket }).ARTIFACTS;
    if (r2Bucket && typeof r2Bucket.put === "function") {
      await r2Bucket.put(r2Key, content, {
        httpMetadata: {
          contentType:
            schedule.format === "csv"
              ? "text/csv; charset=utf-8"
              : "application/x-ndjson; charset=utf-8",
        },
        customMetadata: {
          org_id: schedule.org_id,
          export_id: schedule.id,
          row_count: String(rows.length),
          last_seq: String(nextSeq),
        },
      });
    }
  } else if (schedule.destination_ref.startsWith("https://")) {
    const safeUrl = await resolveAndAssertSafeWebhookUrl(schedule.destination_ref, dnsFetcher);
    if (!safeUrl.ok) {
      throw new Error(`INVALID_DESTINATION:${safeUrl.reason}`);
    }
    const resp = await fetchWithTimeout(
      webhookFetcher,
      safeUrl.url.toString(),
      {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type":
            schedule.format === "csv"
              ? "text/csv; charset=utf-8"
              : "application/x-ndjson; charset=utf-8",
          "x-kumiro-org-id": schedule.org_id,
          "x-kumiro-export-id": schedule.id,
        },
        body: content,
      },
      5_000,
    );
    if (!resp.ok) {
      throw new Error(`EXPORT_DELIVERY_FAILED:${resp.status}`);
    }
  } else {
    throw new Error("INVALID_DESTINATION");
  }

  await orgStub.setAuditExportCursor(schedule.org_id, schedule.id, nextSeq);
  await env.DB.prepare(
    `UPDATE w7_scheduled_audit_exports
     SET last_exported_at = ?, last_row_count = ?, updated_at = ?
     WHERE id = ? AND org_id = ?`,
  )
    .bind(nowIso, rows.length, nowIso, schedule.id, schedule.org_id)
    .run();

  await recordSensitiveAuditIfEnabled(env, {
    orgId: schedule.org_id,
    actorType: options.actorType ?? "system",
    actorId: options.actorId ?? `audit_export:${schedule.id}`,
    category: "data.export",
    action: "w7.audit_export.run",
    targetType: "audit_export_schedule",
    targetId: schedule.id,
    metadata: {
      format: schedule.format,
      row_count: rows.length,
      last_seq: nextSeq,
      ...(r2Key ? { r2_key: r2Key } : {}),
    },
  });

  return {
    rowCount: rows.length,
    lastExportedAt: nowIso,
    content,
    r2Key,
    lastSeq: nextSeq,
  };
}

function cadenceWindowMs(cadence: string): number {
  switch (cadence) {
    case "weekly":
      return 7 * 24 * 3600_000;
    case "monthly":
      return 30 * 24 * 3600_000;
    case "daily":
    default:
      return 24 * 3600_000;
  }
}

/** Runs all due active W7 scheduled audit exports across active organizations when W7_ENTERPRISE_ENABLED="1". */
export async function runDueW7ScheduledAuditExports(
  env: Env,
  nowMs: number = Date.now(),
): Promise<number> {
  if (!isUltraFlagEnabled(env, "W7_ENTERPRISE_ENABLED")) {
    return 0;
  }
  const activeSchedules = await env.DB.prepare(
    `SELECT s.id, s.org_id, s.cadence, s.format, s.destination_ref, s.status, s.last_exported_at
     FROM w7_scheduled_audit_exports s
     JOIN organizations o ON o.id = s.org_id AND o.status = 'active'
     WHERE s.status = 'active'
     ORDER BY s.created_at ASC
     LIMIT 200`,
  ).all<ScheduledExportRecord>();

  const nowIso = new Date(nowMs).toISOString();
  let executed = 0;

  for (const schedule of activeSchedules.results ?? []) {
    if (schedule.last_exported_at !== null) {
      const lastMs = Date.parse(schedule.last_exported_at);
      if (Number.isFinite(lastMs) && nowMs - lastMs < cadenceWindowMs(schedule.cadence)) {
        continue;
      }
    }
    try {
      await executeScheduledAuditExport(env, schedule, {
        nowIso,
        actorType: "system",
        actorId: "w7_cron_scheduler",
      });
      executed += 1;
    } catch {
      // Isolate per-schedule delivery failures so remaining due schedules still execute.
    }
  }

  return executed;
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

  const requirePlatformAdminGuard: MiddlewareHandler<EnvVars> = async (c, next) => {
    const admin = await verifyPlatformAdmin(c);
    if (!admin) return adminDenied();
    await next();
  };

  app.use("/admin/w7/*", requirePlatformAdminGuard);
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
      }
      if (uniqueRooms.length > 0) {
        const placeholders = uniqueRooms.map(() => "?").join(", ");
        const validRooms = await c.env.DB.prepare(
          `SELECT id FROM rooms WHERE org_id = ? AND status = 'active' AND id IN (${placeholders})`,
        )
          .bind(auth.actor.orgId, ...uniqueRooms)
          .all<{ id: string }>();
        const foundRoomIds = new Set((validRooms.results ?? []).map((r) => r.id));
        if (foundRoomIds.size !== uniqueRooms.length) {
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

    const roleSyncStmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO w7_org_role_bindings (
           id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
         ON CONFLICT(org_id, user_id) DO UPDATE SET
           role = excluded.role,
           room_scope_json = excluded.room_scope_json,
           granted_by = excluded.granted_by,
           status = 'active',
           updated_at = excluded.updated_at`,
      ).bind(
        makeId("w7rb"),
        auth.actor.orgId,
        targetUserId,
        newRole,
        JSON.stringify(roomScope),
        auth.actor.userId,
        nowIso,
        nowIso,
      ),
    ];

    if (newRole === "guest") {
      for (const scopedRoomId of roomScope) {
        roleSyncStmts.push(
          c.env.DB.prepare(
            `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
             VALUES (?, ?, 'human', ?, 'member')
             ON CONFLICT(org_id, room_id, actor_type, actor_id) DO UPDATE SET role = 'member'`,
          ).bind(auth.actor.orgId, scopedRoomId, targetUserId),
        );
      }
      if (roomScope.length === 0) {
        roleSyncStmts.push(
          c.env.DB.prepare(
            `DELETE FROM room_roles
             WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
          ).bind(auth.actor.orgId, targetUserId),
        );
      } else {
        const placeholders = roomScope.map(() => "?").join(", ");
        roleSyncStmts.push(
          c.env.DB.prepare(
            `DELETE FROM room_roles
             WHERE org_id = ? AND actor_type = 'human' AND actor_id = ? AND room_id NOT IN (${placeholders})`,
          ).bind(auth.actor.orgId, targetUserId, ...roomScope),
        );
      }
    } else if (newRole === "billing") {
      roleSyncStmts.push(
        c.env.DB.prepare(
          `DELETE FROM room_roles
           WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
        ).bind(auth.actor.orgId, targetUserId),
      );
    }

    await c.env.DB.batch(roleSyncStmts);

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

  app.post("/orgs/:orgId/team/v2/ownership-transfer/:transferId/cancel", async (c) => {
    const auth = await requireHumanOrgMember(c);
    if (!auth.ok) return auth.response;

    const transferId = c.req.param("transferId");
    const transfer = await c.env.DB.prepare(
      `SELECT id, org_id, from_user_id, to_user_id, status
       FROM w7_ownership_transfers
       WHERE id = ? AND org_id = ?
       LIMIT 1`,
    )
      .bind(transferId, auth.actor.orgId)
      .first<{
        id: string;
        org_id: string;
        from_user_id: string;
        to_user_id: string;
        status: string;
      }>();

    if (!transfer) {
      return w7Err(c, 404, "NOT_FOUND", "Ownership transfer was not found.");
    }
    if (
      auth.actor.role !== "owner" &&
      !auth.actor.isPrimaryOwner &&
      transfer.from_user_id !== auth.actor.userId
    ) {
      return w7Err(
        c,
        403,
        "NO_PERMISSION",
        "Only an organization owner or the initiating user can cancel an ownership transfer.",
      );
    }
    if (transfer.status !== "pending") {
      return w7Err(c, 409, "TRANSFER_NOT_PENDING", "Ownership transfer is no longer pending.");
    }

    const cancelRes = await c.env.DB.prepare(
      `UPDATE w7_ownership_transfers
       SET status = 'cancelled'
       WHERE id = ? AND org_id = ? AND status = 'pending'`,
    )
      .bind(transfer.id, auth.actor.orgId)
      .run();
    if ((cancelRes.meta?.changes ?? 0) !== 1) {
      return w7Err(c, 409, "TRANSFER_NOT_PENDING", "Ownership transfer is no longer pending.");
    }

    const nowIso = new Date().toISOString();
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "role.change",
      action: "w7.ownership_transfer.cancel",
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
      status: "cancelled",
      cancelled_at: nowIso,
    });
  });

  const handleOwnershipTransferAccept = async (c: Ctx): Promise<Response> => {
    const auth = await requireHumanOrgMember(c);
    if (!auth.ok) return auth.response;

    const paramTransferId = c.req.param("transferId")?.trim();
    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const rawXferBearer = typeof body.transfer_token === "string" ? body.transfer_token.trim() : "";
    if (!/^kmr_xfer_[0-9a-f]{48}$/.test(rawXferBearer)) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid transfer_token is required.");
    }

    const xferDigest = await sha256Hex(rawXferBearer);
    const transfer = await c.env.DB.prepare(
      `SELECT id, org_id, from_user_id, to_user_id, status, expires_at
       FROM w7_ownership_transfers
       WHERE org_id = ? AND token_hash = ?
       LIMIT 1`,
    )
      .bind(auth.actor.orgId, xferDigest)
      .first<{
        id: string;
        org_id: string;
        from_user_id: string;
        to_user_id: string;
        status: string;
        expires_at: string;
      }>();

    if (!transfer || (paramTransferId && transfer.id !== paramTransferId)) {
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
    const targetMemberRow = await c.env.DB.prepare(
      `SELECT status FROM organization_human_memberships
       WHERE org_id = ? AND user_id = ?
       LIMIT 1`,
    )
      .bind(auth.actor.orgId, transfer.to_user_id)
      .first<{ status: string }>();
    if (!targetMemberRow || targetMemberRow.status !== "active") {
      return w7Err(
        c,
        403,
        "MEMBER_INACTIVE",
        "Target user must remain an active member of this organization to accept ownership transfer.",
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
        .run();
      return w7Err(
        c,
        doXfer.reason === "TENANT_BOUNDARY" ? 404 : 409,
        "TRANSFER_CONFLICT",
        "Organization authority rejected ownership transfer.",
      );
    }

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
  };

  app.post("/orgs/:orgId/team/v2/ownership-transfer/accept", handleOwnershipTransferAccept);
  app.post(
    "/orgs/:orgId/team/v2/ownership-transfer/:transferId/accept",
    handleOwnershipTransferAccept,
  );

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

    const parsedMeta = safeParseObject(row.metadata_json);
    const { redacted, hasSecrets } = redactSsoMetadata(parsedMeta);

    return c.json({
      org_id: auth.actor.orgId,
      sso: {
        id: row.id,
        org_id: row.org_id,
        protocol: row.protocol,
        issuer: row.issuer,
        metadata: redacted,
        has_secrets: hasSecrets,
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

    const dnsFetcher: typeof fetch = (input, init) => globalThis.fetch(input, init);
    const rawIssuer = typeof body.issuer === "string" ? body.issuer.trim() : "";
    const issuerCheck = await resolveAndAssertSafeWebhookUrl(rawIssuer, dnsFetcher);
    if (!issuerCheck.ok) {
      return w7Err(
        c,
        400,
        "INVALID_ISSUER",
        `SSO issuer must be a safe public HTTPS URL (${issuerCheck.reason}).`,
      );
    }
    const issuer = normalizeIssuer(issuerCheck.url.toString());

    const rawMetadata =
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
    if (enabled && domainAllowlist.length === 0) {
      return w7Err(
        c,
        400,
        "INVALID_INPUT",
        "domain_allowlist must contain at least one verified domain when SSO is enabled.",
      );
    }

    const existingSsoRow = await c.env.DB.prepare(
      `SELECT metadata_json FROM w7_sso_configs WHERE org_id = ? LIMIT 1`,
    )
      .bind(auth.actor.orgId)
      .first<{ metadata_json: string }>();
    const existingMeta = safeParseObject(existingSsoRow?.metadata_json);

    const processMetadataObject = async (
      inputObj: Record<string, unknown>,
      priorObj: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(inputObj)) {
        const keyLower = key.toLowerCase();
        if (SSO_SECRET_KEY_RE.test(key)) {
          if (val === null || val === undefined || val === "") {
            out[key] = val;
            continue;
          }
          const strVal = String(val);
          if (strVal === "[REDACTED]") {
            const priorVal = priorObj[key];
            if (typeof priorVal === "string" && priorVal.startsWith("enc:v1:")) {
              out[key] = priorVal;
              continue;
            }
            throw new Error("INVALID_REDACTED_PLACEHOLDER");
          }
          out[key] = await encryptSsoSecretFailClosed(c.env, strVal);
          continue;
        }

        if (SSO_URL_METADATA_KEYS.has(keyLower)) {
          if (typeof val !== "string" || !val.trim()) {
            throw new Error(`INVALID_METADATA_URL:${key}`);
          }
          const urlCheck = await resolveAndAssertSafeWebhookUrl(val.trim(), dnsFetcher);
          if (!urlCheck.ok) {
            throw new Error(`INVALID_METADATA_URL:${key}:${urlCheck.reason}`);
          }
          out[key] = urlCheck.url.toString();
          continue;
        }

        if (typeof val === "string" && /^\s*https?:\/\//i.test(val)) {
          const urlCheck = await resolveAndAssertSafeWebhookUrl(val.trim(), dnsFetcher);
          if (!urlCheck.ok) {
            throw new Error(`INVALID_METADATA_URL:${key}:${urlCheck.reason}`);
          }
          out[key] = urlCheck.url.toString();
          continue;
        }

        if (Array.isArray(val)) {
          const arrOut: unknown[] = [];
          for (const elem of val) {
            if (typeof elem === "string" && /^\s*https?:\/\//i.test(elem)) {
              const urlCheck = await resolveAndAssertSafeWebhookUrl(elem.trim(), dnsFetcher);
              if (!urlCheck.ok) {
                throw new Error(`INVALID_METADATA_URL:${key}:${urlCheck.reason}`);
              }
              arrOut.push(urlCheck.url.toString());
            } else if (elem && typeof elem === "object" && !Array.isArray(elem)) {
              arrOut.push(await processMetadataObject(elem as Record<string, unknown>, {}));
            } else {
              arrOut.push(elem);
            }
          }
          out[key] = arrOut;
          continue;
        }

        if (val && typeof val === "object") {
          const priorNested =
            priorObj[key] && typeof priorObj[key] === "object" && !Array.isArray(priorObj[key])
              ? (priorObj[key] as Record<string, unknown>)
              : {};
          out[key] = await processMetadataObject(val as Record<string, unknown>, priorNested);
          continue;
        }

        out[key] = val;
      }
      return out;
    };

    let storedMetadata: Record<string, unknown>;
    try {
      storedMetadata = await processMetadataObject(rawMetadata, existingMeta);
    } catch (error) {
      if (error instanceof WebhookKeyMissingError) {
        return w7Err(
          c,
          503,
          "WEBHOOK_ENCRYPTION_KEY_MISSING",
          "WEBHOOK_ENCRYPTION_KEY must be configured to store SSO secrets.",
        );
      }
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.startsWith("INVALID_METADATA_URL:")) {
        return w7Err(
          c,
          400,
          "INVALID_METADATA_URL",
          `Unsafe or invalid URL in SSO metadata (${msg}).`,
        );
      }
      return w7Err(c, 400, "INVALID_INPUT", "Invalid SSO metadata.");
    }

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
        JSON.stringify(storedMetadata),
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
      category: "role.change",
      action: "w7.sso.configure",
      targetType: "organization",
      targetId: auth.actor.orgId,
      metadata: { protocol, issuer, domain_allowlist: domainAllowlist, enabled },
    });

    const { redacted, hasSecrets } = redactSsoMetadata(storedMetadata);

    return c.json({
      org_id: auth.actor.orgId,
      sso: {
        protocol,
        issuer,
        metadata: redacted,
        has_secrets: hasSecrets,
        domain_allowlist: domainAllowlist,
        enabled,
        updated_by: auth.actor.userId,
        updated_at: nowIso,
      },
    });
  });

  app.post("/orgs/:orgId/enterprise/sso/verify", async (c) => {
    const auth = await requireHumanOrgMember(c);
    if (!auth.ok) return auth.response;

    const authz = await authorizeW7Action(
      c.env,
      auth.actor.orgId,
      auth.actor.userId,
      "enterprise.sso.manage",
    );
    if (!authz.allowed) {
      return w7Err(
        c,
        403,
        authz.reason,
        "Only organization owner or admin can verify SSO configuration.",
      );
    }

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const config = await c.env.DB.prepare(
      `SELECT id, protocol, issuer, metadata_json, domain_allowlist_json, enabled
       FROM w7_sso_configs
       WHERE org_id = ?
       LIMIT 1`,
    )
      .bind(auth.actor.orgId)
      .first<{
        id: string;
        protocol: "oidc" | "saml";
        issuer: string;
        metadata_json: string;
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

    const storedMeta = safeParseObject(config.metadata_json);
    const allowlist = safeParseStringArray(config.domain_allowlist_json);
    const rawIdAssertion = typeof body.id_token === "string" ? body.id_token.trim() : "";
    const hasClientSecret =
      typeof storedMeta.client_secret === "string" && storedMeta.client_secret.length > 0;
    const hasPublicJwk =
      storedMeta.public_key_jwk !== null &&
      typeof storedMeta.public_key_jwk === "object" &&
      !Array.isArray(storedMeta.public_key_jwk);

    if (rawIdAssertion && (hasClientSecret || hasPublicJwk)) {
      const parts = rawIdAssertion.split(".");
      if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
        return w7Err(c, 403, "SSO_TOKEN_INVALID", "Malformed id_token JWT.");
      }
      const header = decodeJwtJsonPart(parts[0]);
      const payload = decodeJwtJsonPart(parts[1]);
      const sigBytes = decodeBase64UrlBytes(parts[2]);
      if (!header || !payload || !sigBytes) {
        return w7Err(c, 403, "SSO_TOKEN_INVALID", "Invalid id_token encoding.");
      }

      const alg = typeof header.alg === "string" ? header.alg : "";
      const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
      let signatureValid = false;

      if (alg === "HS256" && hasClientSecret) {
        let revealedClientMaterial: string;
        try {
          revealedClientMaterial = await revealSigningSecret(
            c.env,
            storedMeta.client_secret as string,
          );
        } catch (error) {
          if (error instanceof WebhookKeyMissingError) {
            return w7Err(
              c,
              503,
              "WEBHOOK_ENCRYPTION_KEY_MISSING",
              "WEBHOOK_ENCRYPTION_KEY is required to decrypt SSO secret metadata.",
            );
          }
          return w7Err(c, 500, "SSO_SECRET_CORRUPT", "Stored SSO secret could not be decrypted.");
        }
        const hmacKey = await crypto.subtle.importKey(
          "raw",
          new TextEncoder().encode(revealedClientMaterial),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["verify"],
        );
        signatureValid = await crypto.subtle.verify(
          "HMAC",
          hmacKey,
          sigBytes as BufferSource,
          signingInput,
        );
      } else if ((alg === "RS256" || alg === "ES256") && hasPublicJwk) {
        const jwk = storedMeta.public_key_jwk as JsonWebKey;
        try {
          if (alg === "RS256" && jwk.kty === "RSA") {
            const rsaKey = await crypto.subtle.importKey(
              "jwk",
              jwk,
              { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
              false,
              ["verify"],
            );
            signatureValid = await crypto.subtle.verify(
              "RSASSA-PKCS1-v1_5",
              rsaKey,
              sigBytes as BufferSource,
              signingInput,
            );
          } else if (alg === "ES256" && jwk.kty === "EC" && jwk.crv === "P-256") {
            const ecKey = await crypto.subtle.importKey(
              "jwk",
              jwk,
              { name: "ECDSA", namedCurve: "P-256" },
              false,
              ["verify"],
            );
            signatureValid = await crypto.subtle.verify(
              { name: "ECDSA", hash: "SHA-256" },
              ecKey,
              sigBytes as BufferSource,
              signingInput,
            );
          }
        } catch {
          signatureValid = false;
        }
      }

      if (!signatureValid) {
        return w7Err(c, 403, "SSO_SIGNATURE_INVALID", "id_token signature verification failed.");
      }

      const tokenIssuer = typeof payload.iss === "string" ? normalizeIssuer(payload.iss) : "";
      const bodyIssuer = typeof body.issuer === "string" ? normalizeIssuer(body.issuer) : "";
      const expectedIssuer = normalizeIssuer(config.issuer);
      if (tokenIssuer !== expectedIssuer || (bodyIssuer && bodyIssuer !== expectedIssuer)) {
        return w7Err(
          c,
          403,
          "SSO_ISSUER_MISMATCH",
          "id_token issuer does not match configured SSO issuer.",
        );
      }

      const nowSec = Math.floor(Date.now() / 1000);
      if (
        typeof payload.exp !== "number" ||
        !Number.isFinite(payload.exp) ||
        payload.exp <= nowSec
      ) {
        return w7Err(c, 403, "SSO_TOKEN_EXPIRED", "id_token has expired.");
      }
      if (typeof payload.nbf === "number" && payload.nbf > nowSec + 60) {
        return w7Err(c, 403, "SSO_TOKEN_INVALID", "id_token is not yet valid.");
      }

      const claimEmail =
        typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
      const bodyEmail = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (claimEmail && bodyEmail && claimEmail !== bodyEmail) {
        return w7Err(c, 403, "SSO_EMAIL_MISMATCH", "Asserted email does not match id_token claim.");
      }
      const email = claimEmail || bodyEmail;
      if (!EMAIL_RE.test(email)) {
        return w7Err(c, 400, "INVALID_INPUT", "Valid email claim is required.");
      }

      const emailDomain = email.split("@")[1] ?? "";
      if (!emailDomain || !allowlist.includes(emailDomain)) {
        return w7Err(
          c,
          403,
          "SSO_DOMAIN_NOT_ALLOWED",
          "Email domain is not in the organization SSO domain allowlist.",
        );
      }

      const emailHash = await hashW7ContactEmail(c.env, email);
      const subject =
        typeof payload.sub === "string"
          ? payload.sub.trim().slice(0, 128)
          : typeof body.subject === "string"
            ? body.subject.trim().slice(0, 128)
            : null;

      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: auth.actor.orgId,
        actorType: "human",
        actorId: auth.actor.userId,
        category: "auth.login",
        action: "w7.sso.verify",
        targetType: "sso_config",
        targetId: config.id,
        metadata: {
          protocol: config.protocol,
          email_domain: emailDomain,
          email_hash: emailHash,
          verified_cryptographically: true,
        },
      });

      return c.json({
        verified: true,
        dry_run: false,
        verified_cryptographically: true,
        org_id: auth.actor.orgId,
        protocol: config.protocol,
        issuer: config.issuer,
        email_domain: emailDomain,
        email_hash: emailHash,
        subject,
      });
    }

    const assertedIssuer = typeof body.issuer === "string" ? normalizeIssuer(body.issuer) : "";
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!assertedIssuer || !EMAIL_RE.test(email)) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid issuer and email are required.");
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
    if (!emailDomain || !allowlist.includes(emailDomain)) {
      return w7Err(
        c,
        403,
        "SSO_DOMAIN_NOT_ALLOWED",
        "Email domain is not in the organization SSO domain allowlist.",
      );
    }

    const emailHash = await hashW7ContactEmail(c.env, email);
    const subject = typeof body.subject === "string" ? body.subject.trim().slice(0, 128) : null;

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "role.change",
      action: "w7.sso.config_test",
      targetType: "sso_config",
      targetId: config.id,
      metadata: {
        protocol: config.protocol,
        email_domain: emailDomain,
        email_hash: emailHash,
        dry_run: true,
        verified_cryptographically: false,
      },
    });

    return c.json({
      verified: true,
      dry_run: true,
      verified_cryptographically: false,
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

  app.get("/orgs/:orgId/enterprise/scim/recovery", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;
    const rows = await c.env.DB.prepare(
      `SELECT operation_id, org_id, user_id, operation, phase, status, last_error,
              created_at, updated_at, claim_expires_at,
              CASE WHEN intent_json IS NULL THEN 0 ELSE 1 END AS intent_available
       FROM w7_scim_recovery_operations
       WHERE org_id = ? AND status != 'completed'
       ORDER BY updated_at ASC LIMIT 100`,
    )
      .bind(auth.actor.orgId)
      .all<{
        operation_id: string;
        org_id: string;
        user_id: string;
        operation: ScimRecoveryKind;
        phase: string;
        status: ScimRecoveryStatus;
        last_error: string | null;
        created_at: string;
        updated_at: string;
        claim_expires_at: string | null;
        intent_available: number;
      }>();
    const nowIso = new Date().toISOString();
    return c.json({
      org_id: auth.actor.orgId,
      operations: (rows.results ?? []).map((row) => ({
        ...row,
        intent_available: row.intent_available === 1,
        claim_active: Boolean(row.claim_expires_at && row.claim_expires_at > nowIso),
      })),
    });
  });

  app.post("/orgs/:orgId/enterprise/scim/recovery/:operationId/reconcile", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;
    const operationId = c.req.param("operationId");
    if (!/^scimop_[a-f0-9]{64}$/.test(operationId)) {
      return w7Err(c, 400, "INVALID_INPUT", "Invalid SCIM recovery operation ID.");
    }
    const body = await readJsonObj(c);
    if (!body || (body.dry_run !== undefined && typeof body.dry_run !== "boolean")) {
      return w7Err(c, 400, "INVALID_INPUT", "Provide dry_run as a boolean.");
    }
    const dryRun = body.dry_run !== false;
    const row = await c.env.DB.prepare(
      `SELECT operation_id, org_id, user_id, operation, phase, status, last_error,
              intent_json, intent_hash, claim_expires_at
       FROM w7_scim_recovery_operations WHERE org_id = ? AND operation_id = ? LIMIT 1`,
    )
      .bind(auth.actor.orgId, operationId)
      .first<{
        operation_id: string;
        org_id: string;
        user_id: string;
        operation: ScimRecoveryKind;
        phase: string;
        status: ScimRecoveryStatus;
        last_error: string | null;
        intent_json: string | null;
        intent_hash: string | null;
        claim_expires_at: string | null;
      }>();
    if (!row) return w7Err(c, 404, "NOT_FOUND", "SCIM recovery operation was not found.");
    if (row.status === "completed" || row.status === "failed") {
      return w7Err(c, 409, "NOT_RECOVERABLE", "SCIM operation is already terminal.");
    }
    if (!row.intent_json) {
      return w7Err(
        c,
        409,
        "MANUAL_REVIEW_REQUIRED",
        "This legacy SCIM journal has no replayable intent; inspect it without automatic replay.",
      );
    }
    const intent = parseScimRecoveryIntent(row.intent_json, row.operation);
    if (!intent || !row.intent_hash || (await scimRecoveryIntentHash(intent)) !== row.intent_hash) {
      return w7Err(c, 409, "INVALID_RECOVERY_INTENT", "Persisted SCIM intent failed validation.");
    }
    const nowIso = new Date().toISOString();
    if (row.claim_expires_at && row.claim_expires_at > nowIso) {
      return w7Err(c, 409, "RECOVERY_CLAIMED", "SCIM operation still has an active claim.");
    }
    if (dryRun) {
      const steps =
        intent.kind === "create"
          ? [
              "upsert_scim_profile",
              "ensure_human_identity_and_membership",
              "ensure_org_role_binding",
              ...(intent.active ? ["upsert_organization_authority_member"] : []),
            ]
          : intent.kind === "update"
            ? [
                ...(intent.writeProfile ? ["upsert_scim_profile"] : []),
                ...(intent.nextActive === false
                  ? ["remove_organization_authority_member"]
                  : intent.nextActive === true
                    ? ["upsert_organization_authority_member"]
                    : []),
                "commit_local_membership_and_security_state",
              ]
            : [
                "remove_organization_authority_member",
                "delete_scim_profile",
                "commit_local_removal_and_security_state",
              ];
      return c.json({
        org_id: auth.actor.orgId,
        operation_id: row.operation_id,
        operation: row.operation,
        status: row.status,
        phase: row.phase,
        dry_run: true,
        replayable: true,
        steps,
      });
    }

    const claimToken = randomHex(24);
    const leaseExpiresAt = new Date(Date.now() + SCIM_RECOVERY_LEASE_MS).toISOString();
    const claim = await c.env.DB.prepare(
      `UPDATE w7_scim_recovery_operations
       SET claim_token = ?, claim_expires_at = ?, status = 'pending', phase = 'reconcile_claimed',
           last_error = NULL, updated_at = ?
       WHERE operation_id = ? AND org_id = ? AND status IN ('pending', 'recovery_required')
         AND intent_json = ? AND (claim_expires_at IS NULL OR claim_expires_at <= ?)`,
    )
      .bind(
        claimToken,
        leaseExpiresAt,
        nowIso,
        operationId,
        auth.actor.orgId,
        row.intent_json,
        nowIso,
      )
      .run();
    if ((claim.meta.changes ?? 0) !== 1) {
      return w7Err(c, 409, "RECOVERY_CLAIMED", "Another request claimed this SCIM operation.");
    }
    const advanceJournal = (
      phase: string,
      status: ScimRecoveryStatus = "pending",
      errorCode: string | null = null,
    ) => advanceScimRecoveryOperation(c.env, operationId, claimToken, phase, status, errorCode);

    try {
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: auth.actor.orgId,
        actorType: "human",
        actorId: auth.actor.userId,
        category: "role.change",
        action: "w7.scim.recovery.reconcile",
        targetType: "scim_operation",
        targetId: operationId,
        metadata: { operation: row.operation, user_id: row.user_id, dry_run: false },
      });
    } catch {
      await advanceJournal("reconcile_audit_failed", "recovery_required", "AUDIT_WRITE_FAILED");
      return w7Err(
        c,
        502,
        "AUDIT_UNAVAILABLE",
        "SCIM recovery audit intent could not be recorded.",
      );
    }

    try {
      const result = await executeScimRecoveryIntent(c.env, {
        operationId,
        orgId: auth.actor.orgId,
        userId: row.user_id,
        operation: row.operation,
        claimToken,
        intent,
      });
      if (result.state === "failed") {
        await advanceJournal("reconcile_compensated", "failed", result.code);
        return w7Err(
          c,
          409,
          "SCIM_RECONCILE_COMPENSATED",
          "SCIM create was compensated and marked failed.",
        );
      }
      await advanceJournal("reconciled", "completed");
      return c.json({
        org_id: auth.actor.orgId,
        operation_id: operationId,
        operation: row.operation,
        status: "completed",
        dry_run: false,
        reconciled_by: auth.actor.userId,
      });
    } catch (error) {
      const candidate = error instanceof Error ? error.message : "";
      const errorCode = /^(SCIM|ORG)_[A-Z0-9_]+$/.test(candidate)
        ? candidate
        : "SCIM_RECONCILE_FAILED";
      try {
        await advanceJournal("reconcile_failed", "recovery_required", errorCode);
      } catch (journalError) {
        const journalCode = journalError instanceof Error ? journalError.message : "";
        if (journalCode === "SCIM_RECOVERY_CLAIM_LOST") {
          return w7Err(
            c,
            409,
            "RECOVERY_CLAIM_LOST",
            "SCIM recovery claim was lost; reload the operation.",
          );
        }
        return w7Err(
          c,
          503,
          "RECOVERY_JOURNAL_UNAVAILABLE",
          "SCIM state may be partially applied; retry reconciliation after the journal is available.",
        );
      }
      return w7Err(
        c,
        502,
        "RECOVERY_REQUIRED",
        "SCIM reconciliation stopped and remains recoverable.",
      );
    }
  });

  // SCIM v2 /v1/scim/v2/Users Endpoints
  app.get("/v1/scim/v2/Users", async (c) => {
    const scim = await authenticateScimBearer(c);
    if (!scim.ok) return scim.response;

    const rawFilter = c.req.query("filter");
    let parsedFilter: { attr: "userName" | "externalId"; value: string } | null = null;
    if (rawFilter !== undefined) {
      const f = parseScimFilter(rawFilter);
      if (!f.ok) {
        return scimError(
          c,
          400,
          "Unsupported or malformed SCIM filter expression.",
          "invalidFilter",
        );
      }
      parsedFilter = { attr: f.attr, value: f.value };
    }

    const rawStartIndex = c.req.query("startIndex");
    let startIndex = 1;
    if (rawStartIndex !== undefined) {
      if (!/^-?\d+$/.test(rawStartIndex.trim())) {
        return scimError(c, 400, "startIndex must be an integer.", "invalidValue");
      }
      startIndex = Math.max(1, Number.parseInt(rawStartIndex.trim(), 10));
    }

    const rawCount = c.req.query("count");
    let count = 100;
    if (rawCount !== undefined) {
      if (!/^-?\d+$/.test(rawCount.trim())) {
        return scimError(c, 400, "count must be an integer.", "invalidValue");
      }
      count = Math.min(200, Math.max(0, Number.parseInt(rawCount.trim(), 10)));
    }

    const orgStub = c.env.ORGANIZATION.getByName(`org:${scim.orgId}`);
    const [rows, scimProfiles] = await Promise.all([
      c.env.DB.prepare(
        `SELECT m.user_id, u.display_name, m.status, m.created_at, m.updated_at
         FROM organization_human_memberships m
         JOIN human_users u ON u.id = m.user_id
         WHERE m.org_id = ? AND m.status != 'removed'
         ORDER BY m.created_at ASC, m.user_id ASC`,
      )
        .bind(scim.orgId)
        .all<{
          user_id: string;
          display_name: string;
          status: string;
          created_at: string;
          updated_at: string;
        }>(),
      orgStub.listScimProfiles(scim.orgId),
    ]);

    const profileMap = new Map(scimProfiles.map((p) => [p.userId, p]));
    const matchedResources: Array<Record<string, unknown>> = [];

    for (const row of rows.results ?? []) {
      const profile = profileMap.get(row.user_id);
      const effectiveUserName = profile?.userName ?? row.display_name;
      const effectiveExternalId = profile?.externalId ?? row.user_id;

      if (parsedFilter) {
        if (parsedFilter.attr === "userName") {
          if (effectiveUserName.toLowerCase() !== parsedFilter.value.toLowerCase()) {
            continue;
          }
        } else if (effectiveExternalId !== parsedFilter.value) {
          continue;
        }
      }

      matchedResources.push(
        formatScimUser({
          ...row,
          user_name: effectiveUserName,
          external_id: effectiveExternalId,
        }),
      );
    }

    const totalResults = matchedResources.length;
    const offset = startIndex - 1;
    const page = count === 0 ? [] : matchedResources.slice(offset, offset + count);

    return c.json({
      schemas: [SCIM_LIST_SCHEMA],
      totalResults,
      startIndex,
      itemsPerPage: page.length,
      Resources: page,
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
    const externalId =
      typeof body.externalId === "string" && body.externalId.trim().length > 0
        ? body.externalId.trim()
        : null;

    const orgRow = await c.env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(scim.orgId)
      .first<{ created_by_user_id: string }>();
    if (!orgRow) {
      return scimError(c, 404, "Organization not found.");
    }

    if (active) {
      const seatCheck = await assertEntitlement(c.env, scim.orgId, { kind: "seats" });
      if (!seatCheck.ok) {
        return planLimitResponse(c, seatCheck.denial);
      }
    }

    const operationId = await scimRecoveryOperationId(
      scim.orgId,
      "create",
      "new-user",
      body,
      c.req.header("idempotency-key"),
    );
    const userId = `usr_${operationId.slice("scimop_".length, "scimop_".length + 32)}`;
    const nowIso = new Date().toISOString();
    const orgStub = c.env.ORGANIZATION.getByName(`org:${scim.orgId}`);
    let begin: ScimRecoveryBeginResult;
    try {
      begin = await beginScimRecoveryOperation(c.env, {
        operationId,
        orgId: scim.orgId,
        userId,
        operation: "create",
        intent: {
          version: 1,
          kind: "create",
          userName,
          displayName: displayName.slice(0, 120),
          externalId,
          active,
          actorId: orgRow.created_by_user_id,
          tokenId: scim.tokenId,
          timestamp: nowIso,
        },
      });
    } catch {
      return scimError(c, 502, "SCIM recovery journal is unavailable.");
    }
    if (begin.state === "completed") {
      const [existing, profiles] = await Promise.all([
        c.env.DB.prepare(
          `SELECT m.user_id, u.display_name, m.status, m.created_at, m.updated_at
           FROM organization_human_memberships m JOIN human_users u ON u.id = m.user_id
           WHERE m.org_id = ? AND m.user_id = ? LIMIT 1`,
        )
          .bind(scim.orgId, userId)
          .first<{
            user_id: string;
            display_name: string;
            status: string;
            created_at: string;
            updated_at: string;
          }>(),
        orgStub.listScimProfiles(scim.orgId),
      ]);
      if (!existing || existing.status === "removed") {
        return scimError(c, 404, "SCIM user not found in this organization.");
      }
      const profile = profiles.find((item) => item.userId === userId);
      return c.json(
        formatScimUser({
          ...existing,
          user_name: profile?.userName ?? existing.display_name,
          external_id: profile?.externalId ?? userId,
        }),
        201,
      );
    }
    if (begin.state !== "claimed") {
      const message =
        begin.state === "busy"
          ? "SCIM operation is already in progress."
          : begin.state === "recovery_required"
            ? "SCIM operation requires operator recovery."
            : begin.state === "failed"
              ? "SCIM operation already failed; submit a new request identity."
              : "Idempotency identity conflicts with a different SCIM intent.";
      return scimError(c, 409, message);
    }
    const advanceJournal = (
      phase: string,
      status: ScimRecoveryStatus = "pending",
      errorCode: string | null = null,
    ) =>
      advanceScimRecoveryOperation(c.env, operationId, begin.claimToken, phase, status, errorCode);

    try {
      let profileSaved: { ok: true } | { ok: false; reason: "USER_NAME_CONFLICT" };
      await advanceJournal("profile_write_intent");
      try {
        profileSaved = await orgStub.upsertScimProfile({
          orgId: scim.orgId,
          userId,
          userName,
          externalId,
        });
      } catch {
        await advanceJournal("profile_write", "recovery_required", "ORG_AUTHORITY_UNAVAILABLE");
        return scimError(c, 502, "Organization authority unavailable.");
      }
      if (!profileSaved.ok) {
        await advanceJournal("profile_conflict", "failed");
        return scimError(
          c,
          409,
          "A user with this userName already exists in this organization.",
          "uniqueness",
        );
      }
      await advanceJournal("profile_written");

      await c.env.DB.prepare(
        `INSERT OR IGNORE INTO human_users (id, display_name, created_at) VALUES (?, ?, ?)`,
      )
        .bind(userId, displayName.slice(0, 120), nowIso)
        .run();
      await advanceJournal("local_identity_written");

      // The seat predicate and membership write are one SQLite statement. A prior
      // entitlement read is advisory only; concurrent SCIM creates cannot both pass
      // this cap check between read and write.
      const membershipWrite = active
        ? await c.env.DB.prepare(
            `INSERT INTO organization_human_memberships (
             id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at
           )
           SELECT ?, ?, ?, 'member', 'active', ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM organization_human_memberships
                         WHERE org_id = ? AND user_id = ? AND status = 'active')
              OR (SELECT COUNT(*) FROM organization_human_memberships
                  WHERE org_id = ? AND status = 'active') <
                 COALESCE((SELECT seat_quantity FROM billing_subscriptions
                           WHERE org_id = ? AND entitlement_status = 'active'
                           ORDER BY updated_at DESC LIMIT 1), 1)
           ON CONFLICT(org_id, user_id) DO UPDATE SET
             role = 'member', status = 'active', updated_at = excluded.updated_at`,
          )
            .bind(
              makeId("hmem"),
              scim.orgId,
              userId,
              orgRow.created_by_user_id,
              nowIso,
              nowIso,
              scim.orgId,
              userId,
              scim.orgId,
              scim.orgId,
            )
            .run()
        : await c.env.DB.prepare(
            `INSERT OR IGNORE INTO organization_human_memberships (
             id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at
           ) VALUES (?, ?, ?, 'member', 'suspended', ?, ?, ?)`,
          )
            .bind(makeId("hmem"), scim.orgId, userId, orgRow.created_by_user_id, nowIso, nowIso)
            .run();

      if (active && (membershipWrite.meta.changes ?? 0) !== 1) {
        let profileRemoved = false;
        try {
          await orgStub.deleteScimProfile(scim.orgId, userId);
          profileRemoved = true;
        } catch {
          // Leave a durable recovery marker if the profile compensation cannot be confirmed.
        }
        await c.env.DB.prepare(`DELETE FROM human_users WHERE id = ?`).bind(userId).run();
        await advanceJournal(
          profileRemoved ? "seat_limit_compensated" : "profile_cleanup_required",
          profileRemoved ? "failed" : "recovery_required",
          profileRemoved ? null : "PROFILE_COMPENSATION_FAILED",
        );
        return scimError(c, 409, "Organization seat limit reached.", "tooMany");
      }
      await advanceJournal("membership_written");

      await c.env.DB.prepare(
        `INSERT INTO w7_org_role_bindings (
         id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at
       ) VALUES (?, ?, ?, 'member', '[]', ?, ?, ?, ?)
       ON CONFLICT(org_id, user_id) DO UPDATE SET
         role = 'member', room_scope_json = '[]', granted_by = excluded.granted_by,
         status = excluded.status, updated_at = excluded.updated_at`,
      )
        .bind(
          makeId("w7rb"),
          scim.orgId,
          userId,
          scim.tokenId,
          active ? "active" : "revoked",
          nowIso,
          nowIso,
        )
        .run();
      await advanceJournal("role_binding_written");

      if (active) {
        let doDecision: { decision: "ALLOW" | "DENY"; reason: string };
        await advanceJournal("organization_membership_write_intent");
        try {
          doDecision = await orgStub.upsertHumanMember({
            orgId: scim.orgId,
            actorType: "human",
            actorId: orgRow.created_by_user_id,
            targetUserId: userId,
            role: "member",
          });
        } catch {
          try {
            await orgStub.deleteScimProfile(scim.orgId, userId);
            await c.env.DB.batch([
              c.env.DB.prepare(
                `DELETE FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ?`,
              ).bind(scim.orgId, userId),
              c.env.DB.prepare(
                `DELETE FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
              ).bind(scim.orgId, userId),
              c.env.DB.prepare(`DELETE FROM human_users WHERE id = ?`).bind(userId),
            ]);
            await advanceJournal(
              "compensated_after_authority_failure",
              "failed",
              "ORG_AUTHORITY_UNAVAILABLE",
            );
          } catch {
            await advanceJournal(
              "compensation_required",
              "recovery_required",
              "COMPENSATION_FAILED",
            );
          }
          return scimError(c, 502, "Organization authority failed during SCIM provisioning.");
        }
        if (doDecision.decision !== "ALLOW") {
          try {
            await orgStub.deleteScimProfile(scim.orgId, userId);
            await c.env.DB.batch([
              c.env.DB.prepare(
                `DELETE FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ?`,
              ).bind(scim.orgId, userId),
              c.env.DB.prepare(
                `DELETE FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
              ).bind(scim.orgId, userId),
              c.env.DB.prepare(`DELETE FROM human_users WHERE id = ?`).bind(userId),
            ]);
            await advanceJournal(
              "compensated_after_authority_rejection",
              "failed",
              "ORG_AUTHORITY_REJECTED",
            );
          } catch {
            await advanceJournal(
              "compensation_required",
              "recovery_required",
              "COMPENSATION_FAILED",
            );
          }
          return scimError(c, 409, "Organization authority rejected SCIM user provisioning.");
        }
        await advanceJournal("organization_membership_written");
      } else {
        await advanceJournal("organization_membership_not_required");
      }

      await recordScimActionAudit(c.env, {
        operationId,
        orgId: scim.orgId,
        userId,
        actorId: scim.tokenId,
        operation: "create",
        metadata: { active },
      });
      await advanceJournal("completed", "completed");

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
    } catch (error) {
      const candidate = error instanceof Error ? error.message : "";
      const errorCode = /^(SCIM|ORG|AUDIT)_[A-Z0-9_]+$/.test(candidate)
        ? candidate
        : "SCIM_OPERATION_FAILED";
      try {
        await advanceJournal("live_operation_interrupted", "recovery_required", errorCode);
      } catch (journalError) {
        const journalCode = journalError instanceof Error ? journalError.message : "";
        if (journalCode === "SCIM_RECOVERY_CLAIM_LOST") {
          return scimError(c, 409, "SCIM operation claim changed; reload the operation.");
        }
        return scimError(
          c,
          503,
          "SCIM state may be partially applied; recovery journal is temporarily unavailable.",
        );
      }
      return scimError(c, 502, "SCIM operation stopped and requires recovery.");
    }
  });

  app.get("/v1/scim/v2/Users/:userId", async (c) => {
    const scim = await authenticateScimBearer(c);
    if (!scim.ok) return scim.response;

    const userId = c.req.param("userId");
    if (!isId(userId, "usr")) {
      return scimError(c, 404, "SCIM user not found.");
    }

    const orgStub = c.env.ORGANIZATION.getByName(`org:${scim.orgId}`);
    const [row, scimProfiles] = await Promise.all([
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
      orgStub.listScimProfiles(scim.orgId),
    ]);

    if (!row || row.status === "removed") {
      return scimError(c, 404, "SCIM user not found in this organization.");
    }

    const profile = scimProfiles.find((p) => p.userId === userId);

    return c.json(
      formatScimUser({
        ...row,
        user_name: profile?.userName ?? row.display_name,
        external_id: profile?.externalId ?? row.user_id,
      }),
    );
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

    const orgStub = c.env.ORGANIZATION.getByName(`org:${scim.orgId}`);
    const [existing, orgRow, scimProfiles] = await Promise.all([
      c.env.DB.prepare(
        `SELECT m.user_id, u.display_name, m.role, m.status, m.created_at, m.updated_at
         FROM organization_human_memberships m
         JOIN human_users u ON u.id = m.user_id
         WHERE m.org_id = ? AND m.user_id = ?
         LIMIT 1`,
      )
        .bind(scim.orgId, userId)
        .first<{
          user_id: string;
          display_name: string;
          role: string;
          status: string;
          created_at: string;
          updated_at: string;
        }>(),
      c.env.DB.prepare(`SELECT created_by_user_id FROM organizations WHERE id = ? LIMIT 1`)
        .bind(scim.orgId)
        .first<{ created_by_user_id: string }>(),
      orgStub.listScimProfiles(scim.orgId),
    ]);

    if (!existing || existing.status === "removed") {
      return scimError(c, 404, "SCIM user not found in this organization.");
    }

    const existingProfile = scimProfiles.find((p) => p.userId === userId);

    let nextActive: boolean | undefined;
    let nextDisplayName: string | undefined;
    let nextUserName: string | undefined;
    let nextExternalId: string | null | undefined;

    if (typeof body.active === "boolean") {
      nextActive = body.active;
    }
    if (typeof body.displayName === "string" && body.displayName.trim().length > 0) {
      nextDisplayName = body.displayName.trim().slice(0, 120);
    }
    if (typeof body.userName === "string" && body.userName.trim().length > 0) {
      nextUserName = body.userName.trim();
    }
    if (typeof body.externalId === "string") {
      nextExternalId = body.externalId.trim() || null;
    } else if (body.externalId === null) {
      nextExternalId = null;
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
        const pathLower = path.toLowerCase();
        const val = opObj.value;
        if (opType === "remove") {
          if (pathLower === "active" || (!path && val === "active")) {
            nextActive = false;
          } else if (pathLower === "externalid") {
            nextExternalId = null;
          }
          continue;
        }
        if (pathLower === "active" && typeof val === "boolean") {
          nextActive = val;
        } else if (pathLower === "displayname" && typeof val === "string" && val.trim()) {
          nextDisplayName = val.trim().slice(0, 120);
        } else if (pathLower === "username" && typeof val === "string" && val.trim()) {
          nextUserName = val.trim();
        } else if (pathLower === "externalid" && typeof val === "string") {
          nextExternalId = val.trim() || null;
        } else if (!path && val && typeof val === "object" && !Array.isArray(val)) {
          const valRec = val as Record<string, unknown>;
          if (typeof valRec.active === "boolean") nextActive = valRec.active;
          if (typeof valRec.displayName === "string" && valRec.displayName.trim()) {
            nextDisplayName = valRec.displayName.trim().slice(0, 120);
          }
          if (typeof valRec.userName === "string" && valRec.userName.trim()) {
            nextUserName = valRec.userName.trim();
          }
          if (typeof valRec.externalId === "string") {
            nextExternalId = valRec.externalId.trim() || null;
          }
        }
      }
    }

    if (nextActive === false && orgRow?.created_by_user_id === userId) {
      return scimError(c, 403, "Cannot deactivate primary organization owner via SCIM.");
    }
    if (nextActive === true && existing.status !== "active") {
      const seatCheck = await assertEntitlement(c.env, scim.orgId, {
        kind: "seats",
        targetUserId: userId,
      });
      if (!seatCheck.ok) {
        return planLimitResponse(c, seatCheck.denial);
      }
    }

    const nowIso = new Date().toISOString();
    const finalStatus: "active" | "suspended" =
      nextActive === undefined
        ? existing.status === "active"
          ? "active"
          : "suspended"
        : nextActive
          ? "active"
          : "suspended";
    const finalDisplayName = nextDisplayName ?? existing.display_name;

    const finalUserName = nextUserName ?? existingProfile?.userName ?? finalDisplayName;
    const finalExternalId =
      nextExternalId !== undefined ? nextExternalId : (existingProfile?.externalId ?? null);
    const restoreRole: "owner" | "admin" | "member" | "viewer" =
      existing.role === "owner" || existing.role === "admin" || existing.role === "viewer"
        ? existing.role
        : "member";
    const operationId = await scimRecoveryOperationId(
      scim.orgId,
      "update",
      userId,
      body,
      c.req.header("idempotency-key"),
    );
    let begin: ScimRecoveryBeginResult;
    try {
      begin = await beginScimRecoveryOperation(c.env, {
        operationId,
        orgId: scim.orgId,
        userId,
        operation: "update",
        intent: {
          version: 1,
          kind: "update",
          finalStatus,
          finalDisplayName,
          finalUserName,
          finalExternalId,
          writeProfile:
            nextUserName !== undefined ||
            nextExternalId !== undefined ||
            existingProfile !== undefined,
          updateDisplayName: nextDisplayName !== undefined,
          nextActive: nextActive ?? null,
          restoreRole,
          actorId: orgRow?.created_by_user_id ?? null,
          tokenId: scim.tokenId,
          timestamp: nowIso,
        },
      });
    } catch {
      return scimError(c, 502, "SCIM recovery journal is unavailable.");
    }
    if (begin.state === "completed") {
      return c.json(
        formatScimUser({
          user_id: existing.user_id,
          display_name: existing.display_name,
          status: existing.status,
          created_at: existing.created_at,
          updated_at: existing.updated_at,
          user_name: existingProfile?.userName ?? existing.display_name,
          external_id: existingProfile?.externalId ?? userId,
        }),
      );
    }
    if (begin.state !== "claimed") {
      const message =
        begin.state === "busy"
          ? "SCIM operation is already in progress."
          : begin.state === "recovery_required"
            ? "SCIM operation requires operator recovery."
            : begin.state === "failed"
              ? "SCIM operation already failed; submit a new request identity."
              : "Idempotency identity conflicts with a different SCIM intent.";
      return scimError(c, 409, message);
    }
    const advanceJournal = (
      phase: string,
      status: ScimRecoveryStatus = "pending",
      errorCode: string | null = null,
    ) =>
      advanceScimRecoveryOperation(c.env, operationId, begin.claimToken, phase, status, errorCode);

    try {
      if (
        nextUserName !== undefined ||
        nextExternalId !== undefined ||
        existingProfile !== undefined
      ) {
        let profileRes: { ok: true } | { ok: false; reason: "USER_NAME_CONFLICT" };
        await advanceJournal("profile_write_intent");
        try {
          profileRes = await orgStub.upsertScimProfile({
            orgId: scim.orgId,
            userId,
            userName: finalUserName,
            externalId: finalExternalId,
          });
        } catch {
          await advanceJournal("profile_write", "recovery_required", "ORG_AUTHORITY_UNAVAILABLE");
          return scimError(c, 502, "Organization authority unavailable.");
        }
        if (!profileRes.ok) {
          await advanceJournal("profile_conflict", "failed");
          return scimError(
            c,
            409,
            "A user with this userName already exists in this organization.",
            "uniqueness",
          );
        }
        await advanceJournal("profile_written");
      }

      if (nextActive === true && existing.status !== "active") {
        const reservation = await c.env.DB.prepare(
          `UPDATE organization_human_memberships SET status = 'active', updated_at = ?
         WHERE org_id = ? AND user_id = ? AND status NOT IN ('active', 'removed')
           AND (SELECT COUNT(*) FROM organization_human_memberships
                WHERE org_id = ? AND status = 'active') <
               COALESCE((SELECT seat_quantity FROM billing_subscriptions
                         WHERE org_id = ? AND entitlement_status = 'active'
                         ORDER BY updated_at DESC LIMIT 1), 1)`,
        )
          .bind(nowIso, scim.orgId, userId, scim.orgId, scim.orgId)
          .run();
        if ((reservation.meta.changes ?? 0) !== 1) {
          const current = await c.env.DB.prepare(
            `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
          )
            .bind(scim.orgId, userId)
            .first<{ status: string }>();
          if (!current || current.status === "removed") {
            await advanceJournal("target_removed", "failed", "SCIM_TARGET_UNAVAILABLE");
            return scimError(c, 404, "SCIM user not found in this organization.");
          }
          if (current.status !== "active") {
            await advanceJournal(
              "seat_limit_changed",
              "recovery_required",
              "SCIM_SEAT_LIMIT_CHANGED",
            );
            return scimError(c, 409, "Organization seat limit reached.", "tooMany");
          }
        } else {
          await advanceJournal("seat_reserved");
        }
      }

      if (nextActive === false && orgRow?.created_by_user_id) {
        let doRes: { decision: "ALLOW" | "DENY"; reason: string };
        await advanceJournal("organization_remove_intent");
        try {
          doRes = await orgStub.removeHumanMember({
            orgId: scim.orgId,
            actorType: "human",
            actorId: orgRow.created_by_user_id,
            targetUserId: userId,
          });
        } catch {
          await advanceJournal(
            "organization_remove",
            "recovery_required",
            "ORG_AUTHORITY_UNAVAILABLE",
          );
          return scimError(c, 502, "Organization authority unavailable.");
        }
        if (doRes.decision !== "ALLOW") {
          await advanceJournal(
            "organization_remove_rejected",
            "recovery_required",
            "ORG_AUTHORITY_REJECTED",
          );
          return scimError(c, 409, "Organization authority rejected SCIM user deactivation.");
        }
        await advanceJournal("organization_member_removed");
      } else if (nextActive === true && orgRow?.created_by_user_id) {
        let doRes: { decision: "ALLOW" | "DENY"; reason: string };
        await advanceJournal("organization_upsert_intent");
        try {
          doRes = await orgStub.upsertHumanMember({
            orgId: scim.orgId,
            actorType: "human",
            actorId: orgRow.created_by_user_id,
            targetUserId: userId,
            role: restoreRole,
          });
        } catch {
          await advanceJournal(
            "organization_upsert",
            "recovery_required",
            "ORG_AUTHORITY_UNAVAILABLE",
          );
          return scimError(c, 502, "Organization authority unavailable.");
        }
        if (doRes.decision !== "ALLOW") {
          await advanceJournal(
            "organization_upsert_rejected",
            "recovery_required",
            "ORG_AUTHORITY_REJECTED",
          );
          return scimError(c, 409, "Organization authority rejected SCIM user reactivation.");
        }
        await advanceJournal("organization_member_upserted");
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
            `DELETE FROM w7_org_group_members WHERE org_id = ? AND user_id = ?`,
          ).bind(scim.orgId, userId),
          c.env.DB.prepare(
            `UPDATE w7_ownership_transfers SET status = 'cancelled' WHERE org_id = ? AND status = 'pending' AND (from_user_id = ? OR to_user_id = ?)`,
          ).bind(scim.orgId, userId, userId),
          c.env.DB.prepare(
            `DELETE FROM room_roles WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
          ).bind(scim.orgId, userId),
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
        const bindingRow = await c.env.DB.prepare(
          `SELECT role, room_scope_json FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ? LIMIT 1`,
        )
          .bind(scim.orgId, userId)
          .first<{ role: string; room_scope_json: string }>();
        if (bindingRow?.role === "guest") {
          for (const scopedRoomId of safeParseStringArray(bindingRow.room_scope_json)) {
            stmts.push(
              c.env.DB.prepare(
                `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
               VALUES (?, ?, 'human', ?, 'member')
               ON CONFLICT(org_id, room_id, actor_type, actor_id) DO UPDATE SET role = 'member'`,
              ).bind(scim.orgId, scopedRoomId, userId),
            );
          }
        }
      }

      await advanceJournal("local_commit_intent");
      try {
        await c.env.DB.batch(stmts);
      } catch {
        await advanceJournal("local_commit", "recovery_required", "D1_COMMIT_FAILED");
        return scimError(c, 502, "SCIM membership update needs recovery.");
      }
      await advanceJournal("local_state_committed");

      await recordScimActionAudit(c.env, {
        operationId,
        orgId: scim.orgId,
        userId,
        actorId: scim.tokenId,
        operation: "update",
        metadata: { active: finalStatus === "active" },
      });
      await advanceJournal("completed", "completed");

      return c.json(
        formatScimUser({
          user_id: userId,
          display_name: finalDisplayName,
          status: finalStatus,
          created_at: existing.created_at,
          updated_at: nowIso,
          user_name: finalUserName,
          external_id: finalExternalId ?? userId,
        }),
      );
    } catch (error) {
      const candidate = error instanceof Error ? error.message : "";
      const errorCode = /^(SCIM|ORG|AUDIT)_[A-Z0-9_]+$/.test(candidate)
        ? candidate
        : "SCIM_OPERATION_FAILED";
      try {
        await advanceJournal("live_operation_interrupted", "recovery_required", errorCode);
      } catch (journalError) {
        const journalCode = journalError instanceof Error ? journalError.message : "";
        if (journalCode === "SCIM_RECOVERY_CLAIM_LOST") {
          return scimError(c, 409, "SCIM operation claim changed; reload the operation.");
        }
        return scimError(
          c,
          503,
          "SCIM state may be partially applied; recovery journal is temporarily unavailable.",
        );
      }
      return scimError(c, 502, "SCIM operation stopped and requires recovery.");
    }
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

    const orgStub = c.env.ORGANIZATION.getByName(`org:${scim.orgId}`);
    const [existing, orgRow, scimProfiles] = await Promise.all([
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
      orgStub.listScimProfiles(scim.orgId),
    ]);

    if (!existing || existing.status === "removed") {
      return scimError(c, 404, "SCIM user not found in this organization.");
    }
    if (orgRow?.created_by_user_id === userId) {
      return scimError(c, 403, "Cannot remove primary organization owner via SCIM.");
    }

    const existingProfile = scimProfiles.find((p) => p.userId === userId);
    const nowIso = new Date().toISOString();
    const operationId = await scimRecoveryOperationId(
      scim.orgId,
      "delete",
      userId,
      {},
      c.req.header("idempotency-key"),
    );
    let begin: ScimRecoveryBeginResult;
    try {
      begin = await beginScimRecoveryOperation(c.env, {
        operationId,
        orgId: scim.orgId,
        userId,
        operation: "delete",
        intent: {
          version: 1,
          kind: "delete",
          actorId: orgRow?.created_by_user_id ?? null,
          tokenId: scim.tokenId,
          timestamp: nowIso,
        },
      });
    } catch {
      return scimError(c, 502, "SCIM recovery journal is unavailable.");
    }
    if (begin.state === "completed") {
      return c.json(
        formatScimUser({
          user_id: userId,
          display_name: existing.display_name,
          status: "removed",
          created_at: existing.created_at,
          updated_at: existing.updated_at,
          user_name: existingProfile?.userName ?? existing.display_name,
          external_id: existingProfile?.externalId ?? userId,
        }),
      );
    }
    if (begin.state !== "claimed") {
      const message =
        begin.state === "busy"
          ? "SCIM operation is already in progress."
          : begin.state === "recovery_required"
            ? "SCIM operation requires operator recovery."
            : begin.state === "failed"
              ? "SCIM operation already failed; submit a new request identity."
              : "Idempotency identity conflicts with a different SCIM intent.";
      return scimError(c, 409, message);
    }
    const advanceJournal = (
      phase: string,
      status: ScimRecoveryStatus = "pending",
      errorCode: string | null = null,
    ) =>
      advanceScimRecoveryOperation(c.env, operationId, begin.claimToken, phase, status, errorCode);

    try {
      if (orgRow?.created_by_user_id) {
        let doRes: { decision: "ALLOW" | "DENY"; reason: string };
        await advanceJournal("organization_remove_intent");
        try {
          doRes = await orgStub.removeHumanMember({
            orgId: scim.orgId,
            actorType: "human",
            actorId: orgRow.created_by_user_id,
            targetUserId: userId,
          });
        } catch {
          await advanceJournal(
            "organization_remove",
            "recovery_required",
            "ORG_AUTHORITY_UNAVAILABLE",
          );
          return scimError(c, 502, "Organization authority unavailable.");
        }
        if (doRes.decision !== "ALLOW") {
          await advanceJournal(
            "organization_remove_rejected",
            "recovery_required",
            "ORG_AUTHORITY_REJECTED",
          );
          return scimError(c, 409, "Organization authority rejected SCIM user removal.");
        }
        await advanceJournal("organization_member_removed");
      }

      await advanceJournal("profile_delete_intent");
      try {
        await orgStub.deleteScimProfile(scim.orgId, userId);
      } catch {
        await advanceJournal("profile_delete", "recovery_required", "ORG_AUTHORITY_UNAVAILABLE");
        return scimError(c, 502, "SCIM profile removal needs recovery.");
      }
      await advanceJournal("profile_deleted");

      await advanceJournal("local_commit_intent");
      try {
        await c.env.DB.batch([
          c.env.DB.prepare(
            `UPDATE organization_human_memberships SET status = 'removed', updated_at = ? WHERE org_id = ? AND user_id = ?`,
          ).bind(nowIso, scim.orgId, userId),
          c.env.DB.prepare(
            `UPDATE w7_org_role_bindings SET status = 'revoked', updated_at = ? WHERE org_id = ? AND user_id = ?`,
          ).bind(nowIso, scim.orgId, userId),
          c.env.DB.prepare(
            `DELETE FROM w7_org_group_members WHERE org_id = ? AND user_id = ?`,
          ).bind(scim.orgId, userId),
          c.env.DB.prepare(
            `UPDATE w7_ownership_transfers SET status = 'cancelled' WHERE org_id = ? AND status = 'pending' AND (from_user_id = ? OR to_user_id = ?)`,
          ).bind(scim.orgId, userId, userId),
          c.env.DB.prepare(
            `DELETE FROM room_roles WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
          ).bind(scim.orgId, userId),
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
      } catch {
        await advanceJournal("local_commit", "recovery_required", "D1_COMMIT_FAILED");
        return scimError(c, 502, "SCIM membership removal needs recovery.");
      }
      await advanceJournal("local_state_committed");

      await recordScimActionAudit(c.env, {
        operationId,
        orgId: scim.orgId,
        userId,
        actorId: scim.tokenId,
        operation: "delete",
      });
      await advanceJournal("completed", "completed");

      return c.json(
        formatScimUser({
          user_id: userId,
          display_name: existing.display_name,
          status: "removed",
          created_at: existing.created_at,
          updated_at: nowIso,
          user_name: existingProfile?.userName ?? existing.display_name,
          external_id: existingProfile?.externalId ?? userId,
        }),
      );
    } catch (error) {
      const candidate = error instanceof Error ? error.message : "";
      const errorCode = /^(SCIM|ORG|AUDIT)_[A-Z0-9_]+$/.test(candidate)
        ? candidate
        : "SCIM_OPERATION_FAILED";
      try {
        await advanceJournal("live_operation_interrupted", "recovery_required", errorCode);
      } catch (journalError) {
        const journalCode = journalError instanceof Error ? journalError.message : "";
        if (journalCode === "SCIM_RECOVERY_CLAIM_LOST") {
          return scimError(c, 409, "SCIM operation claim changed; reload the operation.");
        }
        return scimError(
          c,
          503,
          "SCIM state may be partially applied; recovery journal is temporarily unavailable.",
        );
      }
      return scimError(c, 502, "SCIM operation stopped and requires recovery.");
    }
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
    const rawStatus =
      body.status === undefined
        ? "active"
        : typeof body.status === "string"
          ? body.status.trim().toLowerCase()
          : "";
    if (rawStatus !== "active" && rawStatus !== "paused") {
      return w7Err(c, 400, "INVALID_INPUT", "status must be active or paused.");
    }

    const rawDest = typeof body.destination_ref === "string" ? body.destination_ref.trim() : "";
    const dnsFetcher: typeof fetch = (input, init) => globalThis.fetch(input, init);
    const destCheck = await validateAuditExportDestination(rawDest, dnsFetcher);
    if (!destCheck.ok) {
      return w7Err(
        c,
        400,
        "INVALID_DESTINATION",
        "destination_ref must be a safe r2:// key prefix or public https:// webhook URL.",
      );
    }
    const destinationRef = destCheck.normalized;

    const scheduleId = makeId("exp");
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO w7_scheduled_audit_exports (
         id, org_id, cadence, format, destination_ref, status, last_exported_at, last_row_count, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
    )
      .bind(
        scheduleId,
        auth.actor.orgId,
        cadence,
        format,
        destinationRef,
        rawStatus,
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
          status: rawStatus,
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

  app.patch("/orgs/:orgId/enterprise/audit-exports/:exportId", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const exportId = c.req.param("exportId");
    const existing = await c.env.DB.prepare(
      `SELECT id, org_id, cadence, format, destination_ref, status, last_exported_at, last_row_count, created_by, created_at, updated_at
       FROM w7_scheduled_audit_exports
       WHERE id = ? AND org_id = ?
       LIMIT 1`,
    )
      .bind(exportId, auth.actor.orgId)
      .first<{
        id: string;
        org_id: string;
        cadence: string;
        format: string;
        destination_ref: string;
        status: string;
        last_exported_at: string | null;
        last_row_count: number;
        created_by: string;
        created_at: string;
        updated_at: string;
      }>();

    if (!existing) {
      return w7Err(c, 404, "NOT_FOUND", "Audit export schedule was not found.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    let nextStatus = existing.status;
    if (body.status !== undefined) {
      const candidate = typeof body.status === "string" ? body.status.trim().toLowerCase() : "";
      if (candidate !== "active" && candidate !== "paused") {
        return w7Err(c, 400, "INVALID_INPUT", "status must be active or paused.");
      }
      nextStatus = candidate;
    }

    let nextCadence = existing.cadence;
    if (body.cadence !== undefined) {
      const candidate = typeof body.cadence === "string" ? body.cadence.trim().toLowerCase() : "";
      if (candidate !== "daily" && candidate !== "weekly" && candidate !== "monthly") {
        return w7Err(c, 400, "INVALID_INPUT", "cadence must be daily, weekly, or monthly.");
      }
      nextCadence = candidate;
    }

    let nextDestinationRef = existing.destination_ref;
    if (body.destination_ref !== undefined) {
      const rawDest = typeof body.destination_ref === "string" ? body.destination_ref.trim() : "";
      const dnsFetcher: typeof fetch = (input, init) => globalThis.fetch(input, init);
      const destCheck = await validateAuditExportDestination(rawDest, dnsFetcher);
      if (!destCheck.ok) {
        return w7Err(
          c,
          400,
          "INVALID_DESTINATION",
          "destination_ref must be a safe r2:// key prefix or public https:// webhook URL.",
        );
      }
      nextDestinationRef = destCheck.normalized;
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE w7_scheduled_audit_exports
       SET status = ?, cadence = ?, destination_ref = ?, updated_at = ?
       WHERE id = ? AND org_id = ?`,
    )
      .bind(nextStatus, nextCadence, nextDestinationRef, nowIso, exportId, auth.actor.orgId)
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "data.export",
      action: "w7.audit_export.update",
      targetType: "audit_export_schedule",
      targetId: exportId,
      metadata: { status: nextStatus, cadence: nextCadence },
    });

    return c.json({
      ok: true,
      schedule: {
        ...existing,
        status: nextStatus,
        cadence: nextCadence,
        destination_ref: nextDestinationRef,
        updated_at: nowIso,
      },
    });
  });

  app.delete("/orgs/:orgId/enterprise/audit-exports/:exportId", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const exportId = c.req.param("exportId");
    const delRes = await c.env.DB.prepare(
      `DELETE FROM w7_scheduled_audit_exports WHERE id = ? AND org_id = ?`,
    )
      .bind(exportId, auth.actor.orgId)
      .run();

    if ((delRes.meta?.changes ?? 0) === 0) {
      return w7Err(c, 404, "NOT_FOUND", "Audit export schedule was not found.");
    }

    await c.env.ORGANIZATION.getByName(`org:${auth.actor.orgId}`).deleteAuditExportCursor(
      auth.actor.orgId,
      exportId,
    );

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.actor.orgId,
      actorType: "human",
      actorId: auth.actor.userId,
      category: "data.export",
      action: "w7.audit_export.delete",
      targetType: "audit_export_schedule",
      targetId: exportId,
    });

    return c.json({ ok: true, deleted: true, id: exportId });
  });

  app.post("/orgs/:orgId/enterprise/audit-exports/:exportId/run", async (c) => {
    const auth = await requireHumanOrgMember(c, { allowedRoles: ["owner", "admin"] });
    if (!auth.ok) return auth.response;

    const exportId = c.req.param("exportId");
    const schedule = await c.env.DB.prepare(
      `SELECT id, org_id, cadence, format, destination_ref, status, last_exported_at
       FROM w7_scheduled_audit_exports
       WHERE id = ? AND org_id = ?
       LIMIT 1`,
    )
      .bind(exportId, auth.actor.orgId)
      .first<ScheduledExportRecord>();

    if (!schedule) {
      return w7Err(c, 404, "NOT_FOUND", "Audit export schedule was not found.");
    }
    if (schedule.status === "paused") {
      return w7Err(c, 409, "SCHEDULE_PAUSED", "Paused audit export schedules cannot be run.");
    }

    let result: Awaited<ReturnType<typeof executeScheduledAuditExport>>;
    try {
      result = await executeScheduledAuditExport(c.env, schedule, {
        actorType: "human",
        actorId: auth.actor.userId,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.startsWith("INVALID_DESTINATION")) {
        return w7Err(
          c,
          400,
          "INVALID_DESTINATION",
          "Audit export destination_ref is invalid or blocked.",
        );
      }
      return w7Err(c, 502, "EXPORT_DELIVERY_FAILED", "Audit export delivery failed.");
    }

    return c.json({
      ok: true,
      export_id: exportId,
      org_id: auth.actor.orgId,
      format: schedule.format,
      destination_ref: schedule.destination_ref,
      row_count: result.rowCount,
      last_seq: result.lastSeq,
      last_exported_at: result.lastExportedAt,
      ...(result.r2Key ? { r2_key: result.r2Key } : {}),
      content: result.content,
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

  // Public Contact Sales Intake (unauthenticated; encrypts contact_email at rest, fail-closed on missing key)
  app.post("/v1/public/contact-sales", async (c) => {
    const raw = await limitedBody(c.req.raw, 8_192);
    if (raw === null) {
      return w7Err(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds 8192 bytes.");
    }

    const pubEnv = c.env as Env & {
      ENV?: unknown;
      TURNSTILE_SECRET_KEY?: unknown;
      TURNSTILE_ENABLED?: unknown;
      LANDING_ORIGIN?: unknown;
      WEB_ORIGIN?: unknown;
      WAITLIST_RATE_SALT?: unknown;
      WEBHOOK_ENCRYPTION_KEY?: unknown;
      OWNER_NOTIFICATION_EMAIL?: unknown;
      SUPPORT_EMAIL?: unknown;
    };
    const clientIp = c.req.header("cf-connecting-ip")?.split(",", 1)[0]?.trim() || "local";
    const rateSalt =
      (typeof pubEnv.WAITLIST_RATE_SALT === "string" && pubEnv.WAITLIST_RATE_SALT.trim()) ||
      (typeof pubEnv.WEBHOOK_ENCRYPTION_KEY === "string" && pubEnv.WEBHOOK_ENCRYPTION_KEY.trim()) ||
      "contact-sales-v1";
    const rateKey = `sales:${await digest(`${rateSalt}:${clientIp}`)}`;
    if (
      (await bumped(c.env.DB, rateKey, 10, 60)) ||
      (await bumped(c.env.DB, "contact-sales:global", 200, 60))
    ) {
      const minute = Math.floor(Date.now() / 60_000);
      const remainingMinutes = Math.max(1, 60 - (minute % 60));
      c.header("retry-after", String(remainingMinutes * 60));
      return w7Err(c, 429, "RATE_LIMITED", "Too many contact sales submissions. Try again later.");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const body = parsed as Record<string, unknown>;

    const cleanField = (val: unknown, max: number, allowNewlines = false): string | null => {
      if (typeof val !== "string") return null;
      for (const ch of val) {
        const code = ch.charCodeAt(0);
        if (
          code === 127 ||
          (code < 32 && !(allowNewlines && (code === 9 || code === 10 || code === 13)))
        ) {
          return null;
        }
      }
      const trimmed = val.trim();
      return trimmed.length <= max ? trimmed : null;
    };

    const contactEmail = cleanField(body.contact_email, 254)?.toLowerCase() ?? null;
    const contactName = cleanField(body.contact_name, 120);
    const company =
      body.company === undefined || body.company === null ? "" : cleanField(body.company, 120);
    const message = cleanField(body.message, 2_000, true);
    const rawTurnstile = body.turnstile_token ?? body["cf-turnstile-response"];
    const turnstileToken =
      rawTurnstile === undefined || rawTurnstile === null ? "" : cleanField(rawTurnstile, 2_048);

    if (!contactEmail || !EMAIL_RE.test(contactEmail)) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid contact_email is required.");
    }
    if (!contactName || contactName.length < 1) {
      return w7Err(c, 400, "INVALID_INPUT", "contact_name must be 1-120 characters.");
    }
    if (company === null) {
      return w7Err(c, 400, "INVALID_INPUT", "company must be at most 120 characters.");
    }
    if (!message || message.length < 1) {
      return w7Err(c, 400, "INVALID_INPUT", "message must be 1-2000 characters.");
    }
    if (turnstileToken === null) {
      return w7Err(c, 400, "INVALID_INPUT", "Invalid turnstile_token.");
    }

    let requestedSeats = 1;
    if (body.team_size !== undefined && body.team_size !== null && body.team_size !== "") {
      if (typeof body.team_size === "number") {
        if (!Number.isInteger(body.team_size) || body.team_size < 1 || body.team_size > 100_000) {
          return w7Err(c, 400, "INVALID_INPUT", "team_size must be between 1 and 100000.");
        }
        requestedSeats = body.team_size;
      } else {
        const cleanedSize = cleanField(body.team_size, 40);
        if (cleanedSize === null) {
          return w7Err(c, 400, "INVALID_INPUT", "Invalid team_size.");
        }
        const nums = cleanedSize.match(/\d+/g);
        if (nums && nums.length > 0) {
          const parsedNum = Number.parseInt(nums[nums.length - 1] ?? "1", 10);
          if (Number.isFinite(parsedNum) && parsedNum >= 1) {
            requestedSeats = Math.min(parsedNum, 100_000);
          }
        }
      }
    }

    const deployed = isDeployedEnv(pubEnv.ENV);
    const turnstileSecret =
      typeof pubEnv.TURNSTILE_SECRET_KEY === "string" ? pubEnv.TURNSTILE_SECRET_KEY.trim() : "";
    const turnstileEnabled =
      typeof pubEnv.TURNSTILE_ENABLED === "string" ? pubEnv.TURNSTILE_ENABLED.trim() : "";
    if (turnstileSecret.length > 0) {
      if (!turnstileToken) {
        return w7Err(c, 403, "VERIFICATION_REQUIRED", "Verification required.");
      }
      const allowedHostnames = new Set<string>();
      for (const rawOrigin of [pubEnv.LANDING_ORIGIN, pubEnv.WEB_ORIGIN]) {
        if (typeof rawOrigin !== "string" || !rawOrigin.trim()) continue;
        try {
          const parsedOrigin = new URL(rawOrigin.trim());
          if (parsedOrigin.hostname) {
            allowedHostnames.add(parsedOrigin.hostname.toLowerCase());
          }
        } catch {
          // Ignore malformed origin values.
        }
      }
      if (!deployed) {
        allowedHostnames.add("localhost");
        allowedHostnames.add("127.0.0.1");
      }
      let verified: boolean;
      try {
        const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
          method: "POST",
          body: new URLSearchParams({
            secret: turnstileSecret,
            response: turnstileToken,
            ...(clientIp === "local" ? {} : { remoteip: clientIp }),
          }),
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return w7Err(c, 503, "VERIFICATION_UNAVAILABLE", "Verification unavailable.");
        }
        const data = (await res.json()) as {
          success?: boolean;
          hostname?: unknown;
          action?: unknown;
        };
        const respHostname =
          typeof data.hostname === "string" ? data.hostname.trim().toLowerCase() : "";
        const hostnameOk = respHostname.length > 0 && allowedHostnames.has(respHostname);
        const actionOk = data.action === "contact_sales";
        verified = data.success === true && hostnameOk && actionOk;
      } catch {
        return w7Err(c, 503, "VERIFICATION_UNAVAILABLE", "Verification unavailable.");
      }
      if (!verified) {
        return w7Err(c, 403, "VERIFICATION_FAILED", "Verification failed.");
      }
    } else if (deployed || turnstileEnabled === "1") {
      return w7Err(c, 503, "TURNSTILE_UNCONFIGURED", "Verification is not configured.");
    }

    let contactEmailEnc: string;
    try {
      contactEmailEnc = await encryptLeadEmail(c.env, null, contactEmail);
    } catch (err) {
      if (err instanceof LeadEncryptionKeyMissingError) {
        return w7Err(
          c,
          503,
          "ENCRYPTION_KEY_UNCONFIGURED",
          "Encryption key is not configured for contact sales submissions.",
        );
      }
      throw err;
    }

    const leadId = makeId("lead");
    const contactEmailHash = await hashW7ContactEmail(c.env, contactEmail);
    const createdAt = new Date().toISOString();

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO w7_enterprise_leads (
           id, org_id, contact_email_hash, contact_email_enc, contact_name,
           company_name, requested_seats, region_preference, notes, status, created_at
         ) VALUES (?, NULL, ?, ?, ?, ?, ?, 'auto', ?, 'new', ?)`,
      ).bind(
        leadId,
        contactEmailHash,
        contactEmailEnc,
        contactName,
        company,
        requestedSeats,
        message,
        createdAt,
      ),
      c.env.DB.prepare("DELETE FROM platform_rate_window WHERE window < ?").bind(
        Math.floor(Date.now() / 60_000) - 180,
      ),
    ]);

    let notified = false;
    const notifyEmail =
      (typeof pubEnv.OWNER_NOTIFICATION_EMAIL === "string"
        ? pubEnv.OWNER_NOTIFICATION_EMAIL.trim()
        : "") || (typeof pubEnv.SUPPORT_EMAIL === "string" ? pubEnv.SUPPORT_EMAIL.trim() : "");
    if (
      notifyEmail &&
      notifyEmail.length <= 254 &&
      !/[\r\n\0]/.test(notifyEmail) &&
      EMAIL_RE.test(notifyEmail)
    ) {
      try {
        const [{ resolveEmailTransport }, { escapeHtml, sanitizeHeaderInput }] = await Promise.all([
          import("./email-transport"),
          import("./email-templates"),
        ]);
        const resolved = await resolveEmailTransport(pubEnv);
        if (resolved.ok) {
          const safeCompany = company || "Unspecified";
          const subject = sanitizeHeaderInput(
            `New Kumiro Contact Sales lead: ${safeCompany} (${leadId})`,
            `New Kumiro Contact Sales lead (${leadId})`,
            180,
          );
          const text = [
            "A new Contact Sales inquiry was submitted on Kumiro.",
            "",
            `Lead ID: ${leadId}`,
            `Contact name: ${contactName}`,
            `Company: ${safeCompany}`,
            `Team size: ${requestedSeats}`,
            "",
            "Open Admin Commercial Ops -> Contact Sales Leads to reveal the encrypted email address (audit logged).",
          ].join("\n");
          const html = [
            '<!doctype html><html><body style="font-family:sans-serif;line-height:1.5;">',
            "<p>A new Contact Sales inquiry was submitted on Kumiro.</p>",
            "<ul>",
            `<li><strong>Lead ID:</strong> ${escapeHtml(leadId)}</li>`,
            `<li><strong>Contact name:</strong> ${escapeHtml(contactName)}</li>`,
            `<li><strong>Company:</strong> ${escapeHtml(safeCompany)}</li>`,
            `<li><strong>Team size:</strong> ${escapeHtml(requestedSeats)}</li>`,
            "</ul>",
            "<p>Open Admin Commercial Ops &rarr; Contact Sales Leads to reveal the encrypted email address (audit logged).</p>",
            "</body></html>",
          ].join("");
          const outcome = await resolved.transport.send({
            to: notifyEmail,
            subject,
            text,
            html,
            idempotencyKey: `contact-sales:${leadId}`,
          });
          notified = outcome.ok;
        }
      } catch {
        notified = false;
      }
    }

    c.header("cache-control", "no-store");
    return c.json(
      {
        ok: true,
        id: leadId,
        lead_id: leadId,
        status: "new",
        notified,
        created_at: createdAt,
      },
      201,
    );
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
            request: c.req.raw,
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
    const contactEmailHash = await hashW7ContactEmail(c.env, email);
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

    const nowIso = new Date().toISOString();
    const currentPeriodYm = nowIso.slice(0, 7);

    const [
      subscription,
      usageMeters,
      invoices,
      refundNotes,
      abuseLock,
      platformControls,
      liveTasksRow,
      artifactBytesRow,
      richArtifactBytesRow,
      packsRow,
      chatConnectorsRow,
      toolConnectorsRow,
    ] = await Promise.all([
      loadPrimaryOrgSubscription(c.env.DB, orgId),
      c.env.DB.prepare(
        `SELECT * FROM w7_usage_meters WHERE org_id = ? ORDER BY period_ym DESC LIMIT 6`,
      )
        .bind(orgId)
        .all<{
          org_id: string;
          period_ym: string;
          agent_messages: number;
          tasks_completed: number;
          runner_minutes: number;
          storage_bytes: number;
          packs_installed: number;
          integrations_active: number;
          updated_at: string;
        }>(),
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
      c.env.DB.prepare(
        `SELECT COUNT(*) AS n FROM tasks WHERE org_id = ? AND state = 'COMPLETED' AND substr(updated_at, 1, 7) = ?`,
      )
        .bind(orgId, currentPeriodYm)
        .first<{ n: number }>(),
      c.env.DB.prepare(
        `SELECT COALESCE(SUM(size), 0) AS bytes FROM artifact_versions WHERE org_id = ?`,
      )
        .bind(orgId)
        .first<{ bytes: number }>(),
      c.env.DB.prepare(
        `SELECT COALESCE(SUM(
           CASE
             WHEN byte_size IS NOT NULL THEN byte_size
             WHEN content_json IS NOT NULL AND content_json != '{}' THEN length(CAST(content_json AS BLOB))
             ELSE 0
           END
         ), 0) AS bytes
         FROM w3_rich_artifacts
         WHERE org_id = ?`,
      )
        .bind(orgId)
        .first<{ bytes: number }>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS n FROM w4_pack_installations WHERE org_id = ? AND status = 'active'`,
      )
        .bind(orgId)
        .first<{ n: number }>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS n FROM w5_chat_connectors WHERE org_id = ? AND status = 'active'`,
      )
        .bind(orgId)
        .first<{ n: number }>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS n FROM w5_tool_connectors WHERE org_id = ? AND status = 'active'`,
      )
        .bind(orgId)
        .first<{ n: number }>(),
    ]);

    const liveTasksCompleted = Number(liveTasksRow?.n ?? 0);
    const liveStorageBytes =
      Number(artifactBytesRow?.bytes ?? 0) + Number(richArtifactBytesRow?.bytes ?? 0);
    const livePacksInstalled = Number(packsRow?.n ?? 0);
    const liveIntegrationsActive =
      Number(chatConnectorsRow?.n ?? 0) + Number(toolConnectorsRow?.n ?? 0);
    const hasNonZeroLiveUsage =
      liveTasksCompleted > 0 ||
      liveStorageBytes > 0 ||
      livePacksInstalled > 0 ||
      liveIntegrationsActive > 0;

    const storedMeters = usageMeters.results ?? [];
    let hasCurrentPeriodRow = false;
    const mergedMeters = storedMeters.map((row, idx) => {
      const isCurrent = row.period_ym === currentPeriodYm;
      if (isCurrent) hasCurrentPeriodRow = true;
      const isLatest = idx === 0;
      return {
        ...row,
        tasks_completed: isCurrent
          ? Math.max(Number(row.tasks_completed ?? 0), liveTasksCompleted)
          : Number(row.tasks_completed ?? 0),
        storage_bytes:
          isCurrent || isLatest
            ? Math.max(Number(row.storage_bytes ?? 0), liveStorageBytes)
            : Number(row.storage_bytes ?? 0),
        packs_installed:
          isCurrent || isLatest
            ? Math.max(Number(row.packs_installed ?? 0), livePacksInstalled)
            : Number(row.packs_installed ?? 0),
        integrations_active:
          isCurrent || isLatest
            ? Math.max(Number(row.integrations_active ?? 0), liveIntegrationsActive)
            : Number(row.integrations_active ?? 0),
      };
    });

    if (!hasCurrentPeriodRow && (mergedMeters.length === 0 || hasNonZeroLiveUsage)) {
      mergedMeters.push({
        org_id: orgId,
        period_ym: currentPeriodYm,
        agent_messages: 0,
        tasks_completed: liveTasksCompleted,
        runner_minutes: 0,
        storage_bytes: liveStorageBytes,
        packs_installed: livePacksInstalled,
        integrations_active: liveIntegrationsActive,
        updated_at: nowIso,
      });
      mergedMeters.sort((a, b) => b.period_ym.localeCompare(a.period_ym));
    }

    await safePlatformAudit(c.env.DB, orgId, admin.email, "view.w7_org", orgId, "", { orgId });

    c.header("cache-control", "no-store");
    return c.json({
      org,
      subscription: subscription ?? null,
      usage_meters: mergedMeters.slice(0, 6),
      live_usage: {
        period_ym: currentPeriodYm,
        tasks_completed: liveTasksCompleted,
        storage_bytes: liveStorageBytes,
        packs_installed: livePacksInstalled,
        integrations_active: liveIntegrationsActive,
      },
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
    if (!Number.isInteger(amountCents) || amountCents < 1) {
      return w7Err(c, 400, "INVALID_REFUND_AMOUNT", "amount_cents must be an integer >= 1.");
    }
    if (currency !== "USD") {
      return w7Err(c, 400, "INVALID_INPUT", "currency must be USD.");
    }
    if (reason.length < 3 || reason.length > 500) {
      return w7Err(c, 400, "INVALID_INPUT", "reason must be 3-500 characters.");
    }

    const invoiceMatch = await c.env.DB.prepare(
      `SELECT id, amount_cents, refunded_cents
       FROM w7_billing_invoices
       WHERE org_id = ? AND (id = ? OR dodo_invoice_id = ?)
       LIMIT 1`,
    )
      .bind(orgId, invoiceId, invoiceId)
      .first<{ id: string; amount_cents: number; refunded_cents: number }>();
    if (!invoiceMatch) {
      return w7Err(c, 404, "INVOICE_NOT_FOUND", "Invoice was not found in this organization.");
    }

    const canonicalInvoiceId = invoiceMatch.id;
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

    const priorNotesRow = await c.env.DB.prepare(
      `SELECT COALESCE(SUM(amount_cents), 0) AS total
       FROM w7_admin_manual_refund_notes
       WHERE org_id = ? AND invoice_id = ?`,
    )
      .bind(orgId, canonicalInvoiceId)
      .first<{ total: number }>();

    const alreadyRefunded = Math.max(
      Number(invoiceMatch.refunded_cents ?? 0),
      Number(priorNotesRow?.total ?? 0),
    );
    const maxRefundableCents = Math.max(0, Number(invoiceMatch.amount_cents) - alreadyRefunded);
    if (amountCents > maxRefundableCents) {
      return w7Err(
        c,
        400,
        "INVALID_REFUND_AMOUNT",
        "amount_cents exceeds the remaining refundable invoice balance.",
      );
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
        canonicalInvoiceId,
        dodoRef,
        amountCents,
        currency,
        reason,
        admin.email,
        createdAt,
      )
      .run();

    await Promise.all([
      safePlatformAudit(
        c.env.DB,
        orgId,
        admin.email,
        "w7.manual_refund_note",
        canonicalInvoiceId,
        reason,
        {
          noteId,
          dodoRef,
          amountCents,
        },
      ),
      recordSensitiveAuditIfEnabled(c.env, {
        orgId,
        actorType: "system",
        actorId: admin.email,
        category: "billing.event",
        action: "w7.admin.manual_refund_note",
        targetType: "invoice",
        targetId: canonicalInvoiceId,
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
          invoice_id: canonicalInvoiceId,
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

    clearPlatformControlCache(orgId);
    try {
      await c.env.ORGANIZATION.getByName(`org:${orgId}`).invalidateControlCache();
    } catch {
      // Best-effort DO control cache invalidation.
    }
    if (locked) {
      await revokeOrgActiveSockets(c.env, orgId);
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

  async function verifyFunnelAnalyticsSignature(
    env: Env,
    sigHeader: string | undefined,
    rawBody: string,
  ): Promise<boolean> {
    if (!sigHeader) return false;
    const rec = env as unknown as Record<string, unknown>;
    const secret =
      typeof rec.ANALYTICS_INGEST_SECRET === "string" ? rec.ANALYTICS_INGEST_SECRET.trim() : "";
    if (secret.length < 16) return false;
    let ts = "";
    let v1 = "";
    for (const part of sigHeader.split(",")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k === "t") ts = v;
      if (k === "v1") v1 = v.toLowerCase();
    }
    if (!/^\d{1,12}$/.test(ts) || !/^[0-9a-f]{64}$/.test(v1)) {
      return false;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - Number(ts)) > 300) {
      return false;
    }
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, enc.encode(`${ts}.${rawBody}`)),
    );
    let expectedHex = "";
    for (const b of mac) {
      expectedHex += b.toString(16).padStart(2, "0");
    }
    if (expectedHex.length !== v1.length) return false;
    let diff = 0;
    for (let i = 0; i < expectedHex.length; i += 1) {
      diff |= expectedHex.charCodeAt(i) ^ v1.charCodeAt(i);
    }
    return diff === 0;
  }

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

    const rawText = await c.req.text();
    if (!rawText || rawText.length > 65_536) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(rawText);
    } catch {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
      return w7Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const body = parsedRaw as Record<string, unknown>;

    for (const key of Object.keys(body)) {
      if (PII_FORBIDDEN_KEYS.has(key.toLowerCase())) {
        return w7Err(
          c,
          400,
          "PII_FIELDS_FORBIDDEN",
          `PII field '${key}' is not permitted in privacy analytics.`,
        );
      }
      if (!FUNNEL_ALLOWED_KEYS.has(key)) {
        return w7Err(
          c,
          400,
          "INVALID_INPUT",
          `Unexpected field '${key}' in privacy analytics payload.`,
        );
      }
    }

    const orgId = typeof body.org_id === "string" ? body.org_id.trim() : "";
    if (!isId(orgId, "org")) {
      return w7Err(c, 400, "INVALID_INPUT", "Valid org_id is required.");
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
    if (!isValidCalendarDayBucket(dayBucket)) {
      return w7Err(c, 400, "INVALID_INPUT", "day_bucket must be a valid calendar YYYY-MM-DD date.");
    }

    const sigHeader = c.req.header("x-kumiro-analytics-signature");
    const hasCallerAuth = Boolean(c.req.header("authorization") || c.req.header("cookie"));
    let authorizedBySig = false;
    if (sigHeader) {
      authorizedBySig = await verifyFunnelAnalyticsSignature(c.env, sigHeader, rawText);
      if (!authorizedBySig && !hasCallerAuth) {
        return w7Err(c, 401, "SIGNATURE_INVALID", "Analytics signature verification failed.");
      }
    }

    if (!authorizedBySig) {
      if (!hasCallerAuth) {
        return w7Err(
          c,
          401,
          "AUTH_REQUIRED",
          "Valid authentication token or analytics signature is required.",
        );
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
          request: c.req.raw,
        },
      );
      if (principal.decision !== "ALLOW") {
        if (principal.reason === "TENANT_BOUNDARY") {
          return w7Err(c, 404, "NOT_FOUND", "Organization was not found.");
        }
        if (
          principal.reason === "SESSION_INVALID" ||
          principal.reason === "SESSION_EXPIRED" ||
          principal.reason === "TOTP_REQUIRED"
        ) {
          return w7Err(c, 401, principal.reason, "Valid authentication is required.");
        }
        return w7Err(c, 403, "FORBIDDEN", "Not authorized to emit analytics for this org.");
      }
    }

    const orgRow = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId)
      .first<{ ok: number }>();
    if (!orgRow) {
      return w7Err(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const id = makeId("fun");
    const orgIdHash = await hashW7FunnelOrgId(c.env, orgId);
    const createdAt = new Date().toISOString();

    if (orgRow) {
      await c.env.DB.prepare(
        `INSERT INTO w7_product_funnel_events (id, org_id_hash, stage, locale, day_bucket, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
        .bind(id, orgIdHash, stage, locale, dayBucket, createdAt)
        .run();
    }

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
    if (fromDay && !isValidCalendarDayBucket(fromDay)) {
      return w7Err(c, 400, "INVALID_INPUT", "from_day must be a valid calendar YYYY-MM-DD date.");
    }
    if (toDay && !isValidCalendarDayBucket(toDay)) {
      return w7Err(c, 400, "INVALID_INPUT", "to_day must be a valid calendar YYYY-MM-DD date.");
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

    const [codeOwnerMembership, codeOrgRow] = await Promise.all([
      c.env.DB.prepare(
        `SELECT 1 AS ok FROM organization_human_memberships
         WHERE org_id = ? AND user_id = ? AND status != 'removed'
         LIMIT 1`,
      )
        .bind(auth.actor.orgId, codeRow.owner_user_id)
        .first<{ ok: number }>(),
      c.env.DB.prepare(`SELECT created_by_user_id FROM organizations WHERE id = ? LIMIT 1`)
        .bind(codeRow.owner_org_id)
        .first<{ created_by_user_id: string }>(),
    ]);

    if (
      codeRow.owner_org_id === auth.actor.orgId ||
      codeRow.owner_user_id === auth.actor.userId ||
      codeRow.owner_user_id === auth.actor.orgOwnerId ||
      Boolean(codeOwnerMembership) ||
      codeOrgRow?.created_by_user_id === auth.actor.userId ||
      codeOrgRow?.created_by_user_id === auth.actor.orgOwnerId
    ) {
      return w7Err(
        c,
        409,
        "SELF_REFERRAL_FORBIDDEN",
        "Organizations and members cannot attribute their own referral code.",
      );
    }

    // Derive verified conversion stage server-side instead of trusting caller-supplied payment assertions.
    let stage: "signed_up" | "activated" | "paid" = "signed_up";
    if (requestedStage === "paid") {
      const paidSub = await c.env.DB.prepare(
        `SELECT 1 AS ok FROM billing_subscriptions s
         WHERE s.org_id = ?
           AND (
             lower(s.status) = 'active'
             OR (
               s.entitlement_status = 'active'
               AND lower(s.provider_status) NOT IN ('trialing', 'cancelled', 'canceled', 'refunded')
             )
           )
           AND lower(s.refund_status) != 'succeeded'
           AND lower(s.dispute_status) != 'lost'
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

    const nowIso = new Date().toISOString();
    const existingAttr = await c.env.DB.prepare(
      `SELECT id, code, referred_org_id, stage, reward_note, payout_status, created_at, updated_at
       FROM w7_referral_attributions
       WHERE referred_org_id = ?
       LIMIT 1`,
    )
      .bind(auth.actor.orgId)
      .first<{
        id: string;
        code: string;
        referred_org_id: string;
        stage: "signed_up" | "activated" | "paid";
        reward_note: string;
        payout_status: string;
        created_at: string;
        updated_at: string;
      }>();

    if (existingAttr) {
      if (existingAttr.code !== code) {
        return w7Err(
          c,
          409,
          "ALREADY_ATTRIBUTED",
          "Organization already has a referral attribution.",
        );
      }

      const nextStage =
        REFERRAL_STAGE_RANK[stage] > REFERRAL_STAGE_RANK[existingAttr.stage]
          ? stage
          : existingAttr.stage;
      const stageAdvanced = nextStage !== existingAttr.stage;
      const nextRewardNote = rewardNote || existingAttr.reward_note;
      const updatedAt =
        stageAdvanced || nextRewardNote !== existingAttr.reward_note
          ? nowIso
          : existingAttr.updated_at;

      if (stageAdvanced || nextRewardNote !== existingAttr.reward_note) {
        await c.env.DB.prepare(
          `UPDATE w7_referral_attributions
           SET stage = ?, reward_note = ?, updated_at = ?
           WHERE id = ? AND referred_org_id = ?`,
        )
          .bind(nextStage, nextRewardNote, updatedAt, existingAttr.id, auth.actor.orgId)
          .run();

        if (stageAdvanced) {
          await recordSensitiveAuditIfEnabled(c.env, {
            orgId: auth.actor.orgId,
            actorType: "human",
            actorId: auth.actor.userId,
            category: "billing.event",
            action: "w7.referral.stage_advance",
            targetType: "referral_code",
            targetId: code,
            metadata: {
              attribution_id: existingAttr.id,
              owner_org_id: codeRow.owner_org_id,
              previous_stage: existingAttr.stage,
              stage: nextStage,
              payout_status: "recorded_only",
            },
          });
        }
      }

      return c.json({
        ok: true,
        stage_advanced: stageAdvanced,
        attribution: {
          id: existingAttr.id,
          code: existingAttr.code,
          owner_org_id: codeRow.owner_org_id,
          referred_org_id: existingAttr.referred_org_id,
          stage: nextStage,
          reward_note: nextRewardNote,
          payout_status: "recorded_only",
          created_at: existingAttr.created_at,
          updated_at: updatedAt,
        },
      });
    }

    const attrId = makeId("ref");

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

/** Checks whether an organization is currently locked in w7_org_abuse_locks. */
export async function isOrgAbuseLocked(
  db: Pick<D1Database, "prepare">,
  orgId: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT locked FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
    .bind(orgId)
    .first<{ locked: number }>()
    .catch(() => null);
  return row?.locked === 1;
}
