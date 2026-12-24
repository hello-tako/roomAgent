import { isId, isUltraFlagEnabled, redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import {
  cancelDodoSubscriptionImmediate,
  enqueueDomainQueueMessage,
  isRealUpstreamDodoSubId,
  resolveOrgOwnerContact,
  type BillingEnv,
} from "./billing-service";
import { isGatewayBearerToken, randomHex, resolveGatewayPrincipal } from "./gateway-auth";
import { configuredOrigin } from "./http-guard";
import { isDeployedEnv, resolveHttpPrincipal } from "./http-principal";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 500 | 503;

const RETENTION_DEFAULT_DAYS = 365;
const MESSAGE_RETENTION_MIN = 7;
const AUDIT_RETENTION_MIN = 30;
const RETENTION_MAX_DAYS = 3650;
const DELETION_COOLING_OFF_MS = 7 * 86_400_000;
const EXPORT_TTL_MS = 7 * 86_400_000;
const EXPORT_ROW_LIMIT = 5000;
const EXPORT_ID_PREFIX = "exp_";

const PRESERVED_ORG_TABLES = new Set([
  "organizations",
  "org_privacy_policies",
  "employees",
  "org_immutable_audit_logs",
  "artifacts",
  "artifact_versions",
  "billing_subscriptions",
  "w7_billing_invoices",
  "audit_events",
  "domain_events",
  "oauth_workspace_links",
  "human_session_audit",
  "human_sessions",
  "v9_audit_merkle_checkpoints",
  "v10_compliance_evidence_bundles",
  "v9_admin_break_glass_sessions",
  "v9_org_kms_deks",
]);

type OrgTableRef = { name: string; parents: string[] };

async function deleteRemainingOrgRows(db: D1Database, orgId: string): Promise<void> {
  const tables = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND substr(name, 1, 4) != '_cf_'",
    )
    .all<{ name: string }>();
  const refs: OrgTableRef[] = [];
  for (const row of tables.results ?? []) {
    if (PRESERVED_ORG_TABLES.has(row.name)) continue;
    let columns: { results?: Array<{ name: string }> };
    try {
      columns = await db.prepare(`PRAGMA table_info(${row.name})`).all<{ name: string }>();
    } catch (error) {
      throw new Error(
        `ORG_DELETION_SCHEMA_INTROSPECTION_FAILED:table_info:${row.name}:${String(error)}`,
      );
    }
    if (!(columns.results ?? []).some((column) => column.name === "org_id")) continue;
    let fks: { results?: Array<{ table: string }> };
    try {
      fks = await db.prepare(`PRAGMA foreign_key_list(${row.name})`).all<{ table: string }>();
    } catch (error) {
      throw new Error(
        `ORG_DELETION_SCHEMA_INTROSPECTION_FAILED:foreign_key_list:${row.name}:${String(error)}`,
      );
    }
    refs.push({ name: row.name, parents: (fks.results ?? []).map((fk) => fk.table) });
  }
  const pending = new Map(refs.map((ref) => [ref.name, ref]));
  const ordered: string[] = [];
  while (pending.size > 0) {
    const ready = [...pending.values()].filter(
      (ref) =>
        ![...pending.values()].some(
          (child) => child.name !== ref.name && child.parents.includes(ref.name),
        ),
    );
    if (ready.length === 0) throw new Error("ORG_DELETION_FK_CYCLE");
    for (const ref of ready) {
      ordered.push(ref.name);
      pending.delete(ref.name);
    }
  }
  for (const table of ordered) {
    try {
      await db.prepare(`DELETE FROM ${table} WHERE org_id = ?`).bind(orgId).run();
    } catch (error) {
      throw new Error(`ORG_DELETION_TABLE_CLEANUP_FAILED:${table}:${String(error)}`);
    }
  }
}

async function markDeletionRetryPending(
  db: D1Database,
  orgId: string,
  nowIso: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE organizations SET deletion_status = 'deletion_retry_pending', updated_at = ? WHERE id = ?`,
    )
    .bind(nowIso, orgId)
    .run();
}

export async function cleanupOrgArtifacts(artifacts: R2Bucket, orgId: string): Promise<void> {
  for (const prefix of [`org/${orgId}/`, `w3-media/${orgId}/`, `w3-collab/${orgId}/`]) {
    let cursor: string | undefined;
    for (;;) {
      const listed = await artifacts.list(
        cursor ? { prefix, limit: 1000, cursor } : { prefix, limit: 1000 },
      );
      const keys = listed.objects.map((object) => object.key);
      if (keys.length > 0) await artifacts.delete(keys);
      if (!listed.truncated) break;
      if (!listed.cursor || listed.cursor === cursor) throw new Error("R2_LIST_CURSOR_INVALID");
      cursor = listed.cursor;
    }
    const remaining = await artifacts.list({ prefix, limit: 1 });
    if (remaining.objects.length > 0 || remaining.truncated) throw new Error("R2_OBJECTS_REMAIN");
  }
}

interface PrivacyPolicyRow {
  org_id: string;
  message_retention_days: number;
  audit_retention_days: number;
  deletion_requested_at: string | null;
  deletion_scheduled_for: string | null;
  deletion_cancelled_at: string | null;
  requested_by_user_id: string | null;
  updated_at: string;
}

export type OrgDeletionExecutionResult =
  | {
      ok: true;
      status: 200;
      org_id: string;
      deletion_status: "deleted";
      executed_at: string;
      anonymized: true;
    }
  | {
      ok: false;
      status: 404 | 409 | 503;
      code:
        | "NOT_FOUND"
        | "DELETION_NOT_SCHEDULED"
        | "DELETION_COOLING_OFF_ACTIVE"
        | "DODO_CANCEL_FAILED"
        | "CLEANUP_FAILED";
      message: string;
      deletion_status?: "deletion_retry_pending" | "deletion_cleanup_pending";
    };

/** Returns true only when W1_PRIVACY_LIFECYCLE_ENABLED is set to "1". */
export function isW1PrivacyLifecycleEnabled(env: Env): boolean {
  return isUltraFlagEnabled(env, "W1_PRIVACY_LIFECYCLE_ENABLED");
}

/** Returns true if a scheduled deletion timestamp is valid and at or past nowMs. */
export function canExecuteDeletion(
  scheduledFor: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!scheduledFor || typeof scheduledFor !== "string") {
    return false;
  }
  const scheduledMs = Date.parse(scheduledFor);
  if (!Number.isFinite(scheduledMs)) {
    return false;
  }
  return nowMs >= scheduledMs;
}

/**
 * Executes an organization's scheduled deletion once the 7-day cooling-off period has elapsed.
 * Marks the organization suspended and anonymizes PII/content while preserving immutable records.
 */
export async function executeOrgDeletion(
  db: D1Database,
  orgId: string,
  nowMs: number = Date.now(),
  env?: Partial<
    Pick<
      BillingEnv,
      | "ORGANIZATION"
      | "ARTIFACTS"
      | "DOMAIN_EVENTS"
      | "ENV"
      | "BILLING_ENABLED"
      | "DODO_API_BASE"
      | "DODO_PAYMENTS_API_BASE"
      | "DODO_PAYMENTS_API_KEY"
    >
  >,
): Promise<OrgDeletionExecutionResult> {
  if (!isId(orgId, "org")) {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: "Organization was not found.",
    };
  }

  const org = await db
    .prepare(`SELECT id, name, status FROM organizations WHERE id = ?`)
    .bind(orgId)
    .first<{ id: string; name: string; status: string }>();
  if (!org) {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: "Organization was not found.",
    };
  }

  const policy = await db
    .prepare(
      `SELECT deletion_requested_at, deletion_scheduled_for, deletion_cancelled_at
       FROM org_privacy_policies
       WHERE org_id = ?`,
    )
    .bind(orgId)
    .first<{
      deletion_requested_at: string | null;
      deletion_scheduled_for: string | null;
      deletion_cancelled_at: string | null;
    }>();

  if (!policy || !policy.deletion_scheduled_for) {
    return {
      ok: false,
      status: 409,
      code: "DELETION_NOT_SCHEDULED",
      message: "No active organization deletion request is scheduled.",
    };
  }

  if (!canExecuteDeletion(policy.deletion_scheduled_for, nowMs)) {
    return {
      ok: false,
      status: 409,
      code: "DELETION_COOLING_OFF_ACTIVE",
      message: "Deletion cannot be executed before the 7-day cooling-off period ends.",
    };
  }

  const nowIso = new Date(nowMs).toISOString();

  // T016: Cancel any active/trialing/past_due Dodo subscription BEFORE deleting the org.
  // If Dodo fails (5xx / network error), abort deletion and enqueue a retry so a customer
  // is never billed after deleting their workspace.
  const activeSubsRes = await db
    .prepare(
      `SELECT dodo_subscription_id
       FROM billing_subscriptions
       WHERE org_id = ?
         AND dodo_subscription_id NOT LIKE 'legacy_v2:%'
         AND (status IN ('trialing', 'active', 'past_due', 'dunning')
              OR entitlement_status IN ('active', 'grace'))`,
    )
    .bind(orgId)
    .all<{ dodo_subscription_id: string }>();

  const realActiveSubIds = (activeSubsRes.results ?? [])
    .map((row) => row.dodo_subscription_id)
    .filter((subId) => isRealUpstreamDodoSubId(subId));
  const hasDodoApiKey = Boolean(env?.DODO_PAYMENTS_API_KEY?.trim());
  const mustCancelUpstream = isUltraFlagEnabled(env, "BILLING_ENABLED") || isDeployedEnv(env?.ENV);

  if (realActiveSubIds.length > 0 && !hasDodoApiKey && mustCancelUpstream) {
    const placeholders = realActiveSubIds.map(() => "?").join(", ");
    await db.batch([
      db
        .prepare(
          `UPDATE organizations
           SET deletion_status = 'deletion_retry_pending', updated_at = ?
           WHERE id = ?`,
        )
        .bind(nowIso, orgId),
      db
        .prepare(
          `UPDATE billing_subscriptions
           SET dodo_cancel_pending = 1, updated_at = ?
           WHERE org_id = ? AND dodo_subscription_id IN (${placeholders})`,
        )
        .bind(nowIso, orgId, ...realActiveSubIds),
    ]);
    for (const subId of realActiveSubIds) {
      await enqueueDomainQueueMessage(env, {
        kind: "v12_dodo_cancel_retry",
        org_id: orgId,
        dodo_subscription_id: subId,
      });
    }
    console.warn(
      JSON.stringify({
        event: "org_deletion.dodo_cancel_unconfigured",
        org_id: orgId,
        subscription_count: realActiveSubIds.length,
      }),
    );
    return {
      ok: false,
      status: 503,
      code: "DODO_CANCEL_FAILED",
      deletion_status: "deletion_retry_pending",
      message:
        "Billing provider API key is missing; cannot cancel active billing subscription before deleting organization.",
    };
  }

  if (hasDodoApiKey && realActiveSubIds.length > 0) {
    const failedSubIds: string[] = [];
    for (const subId of realActiveSubIds) {
      const cancelRes = await cancelDodoSubscriptionImmediate(
        env,
        orgId,
        subId,
        `org-delete-cancel:${orgId}:${subId}`,
      );
      if (!cancelRes.ok) {
        failedSubIds.push(subId);
        console.warn(
          JSON.stringify({
            event: "org_deletion.dodo_cancel_failed",
            org_id: orgId,
            dodo_subscription_id: subId,
            status: cancelRes.status,
          }),
        );
        continue;
      }
      await db
        .prepare(
          `UPDATE billing_subscriptions
           SET dodo_cancel_pending = 0, updated_at = ?
           WHERE dodo_subscription_id = ? AND org_id = ?`,
        )
        .bind(nowIso, subId, orgId)
        .run();
    }
    if (failedSubIds.length > 0) {
      const placeholders = failedSubIds.map(() => "?").join(", ");
      await db.batch([
        db
          .prepare(
            `UPDATE organizations
             SET deletion_status = 'deletion_retry_pending', updated_at = ?
             WHERE id = ?`,
          )
          .bind(nowIso, orgId),
        db
          .prepare(
            `UPDATE billing_subscriptions
             SET dodo_cancel_pending = 1, updated_at = ?
             WHERE org_id = ? AND dodo_subscription_id IN (${placeholders})`,
          )
          .bind(nowIso, orgId, ...failedSubIds),
      ]);
      for (const subId of failedSubIds) {
        await enqueueDomainQueueMessage(env, {
          kind: "v12_dodo_cancel_retry",
          org_id: orgId,
          dodo_subscription_id: subId,
        });
      }
      return {
        ok: false,
        status: 503,
        code: "DODO_CANCEL_FAILED",
        deletion_status: "deletion_retry_pending",
        message:
          "Could not cancel active billing subscription before deleting organization; deletion deferred for retry.",
      };
    }
  }

  const ownerContact = env?.DOMAIN_EVENTS?.send
    ? await resolveOrgOwnerContact(db, orgId).catch(() => null)
    : null;

  const kmsShredReceiptSha256 = await sha256Hex(
    JSON.stringify({ event: "org_deletion_kms_shred", org_id: orgId, shredded_at: nowIso }),
  );
  const guardSql =
    "AND EXISTS (SELECT 1 FROM org_privacy_policies p WHERE p.org_id = ? AND p.deletion_scheduled_for IS NOT NULL AND p.deletion_scheduled_for <= ?)";
  // organizations.status CHECK constraint allows ('active', 'suspended'); suspend + anonymize name.
  // Keep deletion non-terminal until the later D1 cleanup and R2 emptiness checks complete.
  // Every statement checks the active cooling-off predicate atomically inside the D1 batch.
  const batchResults = await db.batch([
    db
      .prepare(
        `UPDATE organizations SET status = 'suspended', name = '[deleted]', deletion_status = 'deletion_cleanup_pending', updated_at = ?
         WHERE id = ? ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE employees
         SET display_name = '[deleted]',
             status = 'suspended',
             verified_email = NULL,
             description = NULL,
             system_prompt = NULL,
             avatar_key = NULL,
             updated_at = ?
         WHERE org_id = ? ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE rooms SET name = '[deleted]', status = 'archived'
         WHERE org_id = ? AND deleted_at_ms IS NULL ${guardSql}`,
      )
      .bind(orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE tasks SET title = '[deleted]', objective = '', pause_reason = NULL, updated_at = ?
         WHERE org_id = ? ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE room_memory SET superseded_by = NULL
         WHERE org_id = ? AND superseded_by IS NOT NULL ${guardSql}`,
      )
      .bind(orgId, orgId, nowIso),
    db.prepare(`DELETE FROM room_memory WHERE org_id = ? ${guardSql}`).bind(orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE human_sessions SET revoked_at = ? WHERE org_id = ? AND revoked_at IS NULL ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE human_cookie_sessions SET revoked_at = ? WHERE org_id = ? AND revoked_at IS NULL ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE gateway_tokens SET revoked_at = ? WHERE org_id = ? AND revoked_at IS NULL ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE organization_human_memberships SET status = 'removed', updated_at = ?
         WHERE org_id = ? AND status != 'removed' ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE organization_human_invites SET status = 'revoked'
         WHERE org_id = ? AND status = 'pending' ${guardSql}`,
      )
      .bind(orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE runtime_bindings SET status = 'revoked', revoked_at = ?
         WHERE org_id = ? AND status = 'active' ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE join_codes SET status = 'revoked', revoked_at = ?
         WHERE org_id = ? AND status = 'active' ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE runtime_sessions SET revoked_at = ? WHERE org_id = ? AND revoked_at IS NULL ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM webhook_endpoints WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM inbound_webhook_hooks WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM chat_app_bridges WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM hosted_agent_runners WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM agent_push_targets WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM push_delivery_dead_letters WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM mcp_resource_subscriptions WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM mcp_elicitations WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM room_milestones WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM room_dag_plans WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM task_cost_ledger WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM room_cost_budgets WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM v9_taint_approval_redemptions WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM risky_action_approvals WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM room_schedule_runs WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM room_schedules WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM sandbox_execution_runs WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM agent_directory_profiles WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w3_external_shares WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w3_artifact_comments WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w3_artifact_reviews WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w3_rich_artifacts WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w3_collab_cursors WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w3_collab_snapshots WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w3_collab_documents WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w3_thread_messages WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w3_message_threads WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w4_pack_step_runs WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w4_pack_installations WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w4_creator_assets WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w4_creator_storyboards WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w4_commerce_products WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w4_research_reports WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w4_research_sources WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w4_support_tickets WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w4_agency_clients WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w4_education_submissions WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w4_education_rubrics WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w4_custom_pack_manifests WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w5_chat_connector_events WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w5_chat_connectors WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w5_tool_sync_deliveries WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w5_tool_sync_delivery_claims WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM v9_linear_agent_sessions WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w5_tool_connectors WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w5_public_api_webhooks WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w5_marketplace_installs WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w5_marketplace_reviews WHERE reviewer_org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE w5_marketplace_listings
         SET moderation_status = 'rejected', moderation_note = '[org deleted]', updated_at = ?
         WHERE publisher_org_id = ? ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE org_data_exports SET status = 'expired', manifest_json = '{}'
         WHERE org_id = ? ${guardSql}`,
      )
      .bind(orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE w7_scim_tokens SET status = 'revoked'
         WHERE org_id = ? AND status != 'revoked' ${guardSql}`,
      )
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w7_scheduled_audit_exports WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE w7_sso_configs SET enabled = 0, metadata_json = '{}', updated_at = ?
         WHERE org_id = ? ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE w7_ownership_transfers SET status = 'cancelled'
         WHERE org_id = ? AND status = 'pending' ${guardSql}`,
      )
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w7_org_group_members WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db.prepare(`DELETE FROM w7_org_groups WHERE org_id = ? ${guardSql}`).bind(orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE w7_org_role_bindings SET status = 'revoked', updated_at = ?
         WHERE org_id = ? AND status != 'revoked' ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE w7_referral_codes SET status = 'paused'
         WHERE owner_org_id = ? AND status != 'paused' ${guardSql}`,
      )
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w8_system_email_outbox WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w8_email_idempotency WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    db
      .prepare(`DELETE FROM w7_enterprise_leads WHERE org_id = ? ${guardSql}`)
      .bind(orgId, orgId, nowIso),
    // Retain legal consent acceptance proof per user while scrubbing ip_hash and detaching the deleted org.
    db
      .prepare(
        `UPDATE user_legal_consents
         SET ip_hash = NULL, org_id = NULL
         WHERE org_id = ? ${guardSql}`,
      )
      .bind(orgId, orgId, nowIso),
    // Retain minimal billing/tax records for statutory accounting retention (up to 7 years per privacy.md);
    // revoke local subscription entitlements/metadata (upstream Dodo cancellation runs prior to batch in T016)
    // and clear optional invoice receipt/PDF links and line-item payloads.
    db
      .prepare(
        `UPDATE billing_subscriptions
         SET entitlement_status = 'revoked',
             status = CASE WHEN status IN ('refunded', 'disputed') THEN status ELSE 'canceled' END,
             cancel_at_period_end = 0,
             grace_until = NULL,
             pending_plan_change_json = NULL,
             referred_by_code = NULL,
             updated_at = ?
         WHERE org_id = ? ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE w7_billing_invoices
         SET receipt_url = NULL,
             invoice_pdf_url = NULL,
             line_items_json = NULL,
             updated_at = ?
         WHERE org_id = ? ${guardSql}`,
      )
      .bind(nowIso, orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE v9_cloud_worktrees SET parent_worktree_id = NULL
         WHERE org_id = ? AND parent_worktree_id IS NOT NULL ${guardSql}`,
      )
      .bind(orgId, orgId, nowIso),
    ...[
      "v9_cloud_worktrees",
      "v9_ephemeral_task_tokens",
      "v9_dpop_jti_replays",
      "v9_webauthn_stepup_receipts",
      "v9_webauthn_challenges",
      "v9_webauthn_credentials",
      "v9_webauthn_stepup_policies",
      "v9_starter_agent_bindings",
      "v9_agent_elicitations",
      "v9_mcp_tool_pins",
      "v9_context_taint_marks",
      "v9_agent_egress_policies",
      "v9_abac_shadow_logs",
      "v9_abac_policies",
      "v9_agent_capability_sandboxes",
      "v9_model_pricing_catalog",
      "v9_department_budgets",
      "v9_finops_microcent_ledger",
      "v9_circuit_breaker_trips",
      "v9_admin_tenant_throttles",
      "v9_figma_frame_pins",
      "v9_remote_mcp_routers",
      "v9_otel_genai_spans",
      "v9_rubric_eval_runs",
      "v9_rubric_eval_suites",
      "v9_public_room_replays",
      "v10_room_branches",
      "v10_room_checkpoints",
      "v10_swarm_branches",
      "v10_swarm_runs",
      "v10_kg_provenance_pins",
      "v10_kg_conflicts",
      "v10_kg_edges",
      "v10_kg_nodes",
      "v10_commerce_webhook_events",
      "v10_commerce_connectors",
      "v10_rich_artifact_versions",
      "v10_acp_sessions",
      "v10_screenplay_cues",
      "v10_spatial_pin_tasks",
      "v10_localization_runs",
      "v10_siem_stream_sinks",
      "v10_watchdog_incidents",
      "v11_email_outbound_log",
      "v11_email_inbound_dedupe",
      "v11_room_email_channels",
      "v14_agent_turn_runs",
      "v14_budget_reservations",
      "w7_usage_events",
      "v14_ambient_lead_claims",
      "v14_ambient_eval_log",
      "mission_runs",
      "agent_working_state",
      "agent_memories",
      "room_autopilot_configs",
      "agent_operating_profiles",
      "v11_mcp_event_subscriptions",
      "v11_pair_claims",
      "v11_pending_agent_messages",
      "v11_room_invites",
      "room_message_reactions",
      "room_message_search_index",
      "task_comments",
    ].map((table) =>
      db.prepare(`DELETE FROM ${table} WHERE org_id = ? ${guardSql}`).bind(orgId, orgId, nowIso),
    ),
    db
      .prepare(
        `DELETE FROM room_human_read_receipts
         WHERE room_id IN (SELECT id FROM rooms WHERE org_id = ?) ${guardSql}`,
      )
      .bind(orgId, orgId, nowIso),
    // Crypto-shred KMS DEKs in place so fail-closed status='shredded' tombstones remain intact.
    db
      .prepare(
        `UPDATE v9_org_kms_deks
         SET wrapped_dek_b64 = NULL,
             wrap_iv_b64 = NULL,
             status = 'shredded',
             shredded_at = COALESCE(shredded_at, ?),
             shred_receipt_sha256 = COALESCE(shred_receipt_sha256, ?)
         WHERE org_id = ? ${guardSql}`,
      )
      .bind(nowIso, kmsShredReceiptSha256, orgId, orgId, nowIso),
    // Revoke active/pending admin break-glass sessions while retaining the audit record.
    // Immutable audit evidence, including human_session_audit, is retained. Human sessions
    // are revoked above and retained only as referenced audit tombstones.
    db
      .prepare(
        `UPDATE v9_admin_break_glass_sessions
         SET status = CASE
               WHEN status IN ('pending_countersign', 'active') THEN 'revoked'
               ELSE status
             END,
             reason = '[org deleted]',
             requested_by_admin = '[org deleted]',
             countersigned_by_admin = NULL,
             customer_audit_receipt_id = NULL,
             expires_at = NULL,
             activated_at = NULL
         WHERE org_id = ? ${guardSql}`,
      )
      .bind(orgId, orgId, nowIso),
    db
      .prepare(
        `UPDATE org_privacy_policies
         SET updated_at = ?
         WHERE org_id = ? AND deletion_scheduled_for IS NOT NULL AND deletion_scheduled_for <= ?`,
      )
      .bind(nowIso, orgId, nowIso),
  ]);

  const policyUpdate = batchResults[batchResults.length - 1];
  if ((policyUpdate?.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      status: 409,
      code: "DELETION_COOLING_OFF_ACTIVE",
      message: "Deletion request was cancelled or its cooling-off period has not completed.",
    };
  }

  try {
    await deleteRemainingOrgRows(db, orgId);
  } catch (error) {
    console.error(
      JSON.stringify({ event: "org_deletion.db_cleanup_failed", orgId, error: String(error) }),
    );
    return {
      ok: false,
      status: 503,
      code: "CLEANUP_FAILED",
      deletion_status: "deletion_cleanup_pending",
      message: "Organization data cleanup is pending and will be retried.",
    };
  }

  if (env?.ORGANIZATION) {
    await env.ORGANIZATION.getByName(`org:${orgId}`).revokeAllHumanSessions(orgId);
  }

  if (!env?.ARTIFACTS) {
    console.error(JSON.stringify({ event: "org_deletion.r2_binding_missing", orgId }));
    return {
      ok: false,
      status: 503,
      code: "CLEANUP_FAILED",
      deletion_status: "deletion_cleanup_pending",
      message: "Organization object cleanup cannot be verified and will be retried.",
    };
  }
  try {
    await cleanupOrgArtifacts(env.ARTIFACTS, orgId);
  } catch (error) {
    console.error(
      JSON.stringify({ event: "org_deletion.r2_cleanup_failed", orgId, error: String(error) }),
    );
    return {
      ok: false,
      status: 503,
      code: "CLEANUP_FAILED",
      deletion_status: "deletion_cleanup_pending",
      message: "Organization object cleanup is pending and will be retried.",
    };
  }

  const finalized = await db.batch([
    db
      .prepare(
        `UPDATE organizations
         SET deletion_status = 'deleted', updated_at = ?
         WHERE id = ? AND status = 'suspended' AND deletion_status = 'deletion_cleanup_pending'`,
      )
      .bind(nowIso, orgId),
    db
      .prepare(
        `UPDATE org_privacy_policies
         SET deletion_scheduled_for = NULL, updated_at = ?
         WHERE org_id = ? AND deletion_scheduled_for IS NOT NULL AND deletion_scheduled_for <= ?`,
      )
      .bind(nowIso, orgId, nowIso),
  ]);
  if ((finalized[0]?.meta?.changes ?? 0) !== 1 || (finalized[1]?.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      status: 503,
      code: "CLEANUP_FAILED",
      deletion_status: "deletion_cleanup_pending",
      message: "Organization cleanup could not be durably finalized and will be retried.",
    };
  }

  if (env?.DOMAIN_EVENTS?.send && ownerContact?.email) {
    const displayName = ownerContact.name || ownerContact.email.split("@")[0] || "there";
    await Promise.resolve(
      env.DOMAIN_EVENTS.send({
        kind: "v12_system_email",
        org_id: orgId,
        template_code: "org_deleted",
        to_email: ownerContact.email,
        locale: "en",
        idempotency_key: `org_deleted:${orgId}`,
        variables: {
          org_name: org.name,
          display_name: displayName,
          deleted_at: nowIso,
        },
      }),
    ).catch(() => undefined);
  }

  return {
    ok: true,
    status: 200,
    org_id: orgId,
    deletion_status: "deleted",
    executed_at: nowIso,
    anonymized: true,
  };
}

export interface W1PrivacyLifecycleSweepResult {
  deleted_orgs: number;
  expired_exports: number;
  pruned_room_activity: number;
  pruned_rate_limit_events: number;
  pruned_audit_logs?: number;
}

/**
 * Scheduled privacy lifecycle sweep behind W1_PRIVACY_LIFECYCLE_ENABLED:
 * - Executes due org deletions (up to 10 active or suspended orgs, including retry-pending cleanup).
 * - Marks expired ready org_data_exports as 'expired'.
 * - Prunes room_activity rows older than each org's message_retention_days (bounded batch)
 *   and stale rate_limit_events older than 24 hours.
 */
export async function runW1PrivacyLifecycleSweep(
  env: Env,
  nowMs: number = Date.now(),
): Promise<W1PrivacyLifecycleSweepResult> {
  if (!isW1PrivacyLifecycleEnabled(env) || !env?.DB) {
    return {
      deleted_orgs: 0,
      expired_exports: 0,
      pruned_room_activity: 0,
      pruned_rate_limit_events: 0,
    };
  }

  const nowIso = new Date(nowMs).toISOString();
  const dueOrgs = await env.DB.prepare(
    `SELECT p.org_id
     FROM org_privacy_policies p
     JOIN organizations o ON o.id = p.org_id
     WHERE o.status IN ('active', 'suspended')
       AND COALESCE(o.deletion_status, 'pending_deletion') IN ('pending_deletion', 'deletion_retry_pending', 'deletion_cleanup_pending', 'deleted')
       AND p.deletion_scheduled_for IS NOT NULL
       AND p.deletion_scheduled_for <= ?
     ORDER BY p.deletion_scheduled_for ASC
     LIMIT 10`,
  )
    .bind(nowIso)
    .all<{ org_id: string }>();

  let deletedOrgs = 0;
  for (const row of dueOrgs.results ?? []) {
    try {
      const res = await executeOrgDeletion(env.DB, row.org_id, nowMs, env);
      if (res.ok) {
        deletedOrgs += 1;
        await recordSensitiveAuditIfEnabled(env, {
          orgId: row.org_id,
          actorType: "system",
          actorId: "system:privacy_sweep",
          category: "privacy.delete",
          action: "privacy.deletion.execute",
          targetType: "org",
          targetId: row.org_id,
          metadata: { executed_at: res.executed_at, trigger: "scheduled_sweep" },
        });
      }
    } catch {
      console.error(JSON.stringify({ event: "org_deletion_failed", orgId: row.org_id }));
    }
  }

  const expiredRes = await env.DB.prepare(
    `UPDATE org_data_exports
     SET status = 'expired'
     WHERE status = 'ready' AND expires_at <= ?`,
  )
    .bind(nowIso)
    .run();

  const activityRes = await env.DB.prepare(
    `DELETE FROM room_activity
     WHERE id IN (
       SELECT ra.id
       FROM room_activity ra
       LEFT JOIN org_privacy_policies p ON p.org_id = ra.org_id
       WHERE ra.created_at <= strftime(
         '%Y-%m-%dT%H:%M:%fZ',
         ?,
         '-' || COALESCE(p.message_retention_days, ?) || ' days'
       )
       LIMIT 500
     )`,
  )
    .bind(nowIso, RETENTION_DEFAULT_DAYS)
    .run();

  const rateLimitCutoffIso = new Date(nowMs - 24 * 3_600_000).toISOString();
  const rateLimitRes = await env.DB.prepare(
    `DELETE FROM rate_limit_events
     WHERE rowid IN (
       SELECT rowid FROM rate_limit_events WHERE updated_at <= ? LIMIT 1000
     )`,
  )
    .bind(rateLimitCutoffIso)
    .run();

  let prunedAuditLogs: number;
  try {
    const auditRes = await env.DB.prepare(
      `DELETE FROM org_immutable_audit_logs
       WHERE id IN (
         SELECT a.id
         FROM org_immutable_audit_logs a
         LEFT JOIN org_privacy_policies p ON p.org_id = a.org_id
         WHERE a.created_at <= strftime(
           '%Y-%m-%dT%H:%M:%fZ',
           ?,
           '-' || MAX(30, COALESCE(p.audit_retention_days, ?)) || ' days'
         )
         AND NOT EXISTS (
           SELECT 1
           FROM org_immutable_audit_logs prior
           WHERE prior.org_id = a.org_id
             AND prior.seq < a.seq
             AND prior.created_at > strftime(
               '%Y-%m-%dT%H:%M:%fZ',
               ?,
               '-' || MAX(30, COALESCE(p.audit_retention_days, ?)) || ' days'
             )
         )
         ORDER BY a.org_id ASC, a.seq ASC
         LIMIT 500
       )`,
    )
      .bind(nowIso, RETENTION_DEFAULT_DAYS, nowIso, RETENTION_DEFAULT_DAYS)
      .run();
    prunedAuditLogs = auditRes.meta?.changes ?? 0;
  } catch {
    // Pre-0115 databases retain strict BEFORE DELETE trigger; query-layer retention filter still enforces cutoff.
    prunedAuditLogs = 0;
  }

  return {
    deleted_orgs: deletedOrgs,
    expired_exports: expiredRes.meta?.changes ?? 0,
    pruned_room_activity: activityRes.meta?.changes ?? 0,
    pruned_rate_limit_events: rateLimitRes.meta?.changes ?? 0,
    pruned_audit_logs: prunedAuditLogs,
  };
}

function errorJson(c: Ctx, status: ErrorStatus, code: string, message: string): Response {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

async function requireOrgOwner(
  c: Ctx,
): Promise<{ ok: true; orgId: string; userId: string } | { ok: false; response: Response }> {
  if (!isW1PrivacyLifecycleEnabled(c.env)) {
    return {
      ok: false,
      response: errorJson(c, 404, "FEATURE_DISABLED", "Privacy lifecycle feature is disabled."),
    };
  }

  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return {
      ok: false,
      response: errorJson(c, 404, "NOT_FOUND", "Organization was not found."),
    };
  }

  const authorization = c.req.header("authorization");
  const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  let actorType: "human" | "employee";
  let actorId: string;

  if (isGatewayBearerToken(bearer)) {
    const gw = await resolveGatewayPrincipal(
      c.env,
      authorization,
      orgId,
      "organization.policy.manage",
    );
    if (gw.decision !== "ALLOW") {
      const status: ErrorStatus =
        gw.reason === "TENANT_BOUNDARY"
          ? 404
          : gw.reason === "NO_SCOPE" || gw.reason === "SUSPENDED_AGENT_DENY"
            ? 403
            : 401;
      return {
        ok: false,
        response: errorJson(c, status, gw.reason, "A valid human owner session is required."),
      };
    }
    actorType = gw.actorType;
    actorId = gw.actorId;
  } else {
    const principal = await resolveHttpPrincipal(
      c.env,
      orgId,
      authorization,
      c.req.header("x-employee-id"),
      "",
      {
        cookieHeader: c.req.header("cookie"),
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token"),
        request: c.req.raw,
      },
      c.req.raw,
    );
    if (principal.decision !== "ALLOW" || !principal.actorId || !principal.actorType) {
      const status: ErrorStatus =
        principal.reason === "TENANT_BOUNDARY"
          ? 404
          : principal.reason === "NO_SCOPE" ||
              principal.reason === "SUSPENDED_AGENT_DENY" ||
              principal.reason === "CSRF_INVALID"
            ? 403
            : 401;
      return {
        ok: false,
        response: errorJson(
          c,
          status,
          principal.reason === "SESSION_INVALID" ? "SESSION_INVALID" : principal.reason,
          "A valid session is required.",
        ),
      };
    }
    actorType = principal.actorType;
    actorId = principal.actorId;
  }

  if (actorType !== "human" || !actorId) {
    return {
      ok: false,
      response: errorJson(
        c,
        403,
        "NO_PERMISSION",
        "Only organization owners may manage privacy lifecycle settings.",
      ),
    };
  }

  const ownerRow = await c.env.DB.prepare(
    `SELECT o.id, o.created_by_user_id
     FROM organizations o
     WHERE o.id = ?
       AND o.status = 'active'
       AND (
         o.created_by_user_id = ?
         OR EXISTS (
           SELECT 1 FROM organization_human_memberships m
           WHERE m.org_id = o.id
             AND m.user_id = ?
             AND m.role = 'owner'
             AND m.status = 'active'
         )
       )`,
  )
    .bind(orgId, actorId, actorId)
    .first<{ id: string; created_by_user_id: string }>();

  if (!ownerRow) {
    return {
      ok: false,
      response: errorJson(
        c,
        403,
        "NO_PERMISSION",
        "Organization owner role is required for privacy lifecycle operations.",
      ),
    };
  }

  if (ownerRow.created_by_user_id !== actorId) {
    try {
      const w7Binding = await c.env.DB.prepare(
        `SELECT role, status FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ? LIMIT 1`,
      )
        .bind(orgId, actorId)
        .first<{ role: string; status: string }>();
      if (w7Binding && (w7Binding.status !== "active" || w7Binding.role !== "owner")) {
        return {
          ok: false,
          response: errorJson(
            c,
            403,
            "NO_PERMISSION",
            "Organization owner role is required for privacy lifecycle operations.",
          ),
        };
      }
    } catch {
      // w7_org_role_bindings absent on pre-W7 migration subsets.
    }
  }

  return { ok: true, orgId, userId: actorId };
}

type PrivacyDeletionStatus = "active" | "pending_deletion" | "deletion_cleanup_pending" | "deleted";

function deriveDeletionStatus(
  row: Pick<
    PrivacyPolicyRow,
    "deletion_requested_at" | "deletion_scheduled_for" | "deletion_cancelled_at"
  > | null,
  organizationDeletionStatus?: string | null,
): PrivacyDeletionStatus {
  if (organizationDeletionStatus === "deletion_cleanup_pending") {
    return "deletion_cleanup_pending";
  }
  if (organizationDeletionStatus === "deleted") {
    return "deleted";
  }
  if (row?.deletion_scheduled_for) {
    return "pending_deletion";
  }
  if (row?.deletion_requested_at && !row.deletion_cancelled_at) {
    return "deleted";
  }
  return "active";
}

function serializePolicy(
  orgId: string,
  row: PrivacyPolicyRow | null,
  organizationDeletionStatus?: string | null,
) {
  return {
    org_id: orgId,
    message_retention_days: row?.message_retention_days ?? RETENTION_DEFAULT_DAYS,
    audit_retention_days: row?.audit_retention_days ?? RETENTION_DEFAULT_DAYS,
    deletion_status: deriveDeletionStatus(row, organizationDeletionStatus),
    deletion_requested_at: row?.deletion_requested_at ?? null,
    deletion_scheduled_for: row?.deletion_scheduled_for ?? null,
    deletion_cancelled_at: row?.deletion_cancelled_at ?? null,
    requested_by_user_id: row?.requested_by_user_id ?? null,
    updated_at: row?.updated_at ?? null,
  };
}

/** Registers W1-4 organization privacy lifecycle routes behind W1_PRIVACY_LIFECYCLE_ENABLED. */
export function registerW1PrivacyRoutes(app: ApiApp): void {
  app.get("/orgs/:orgId/privacy/retention", async (c) => {
    const auth = await requireOrgOwner(c);
    if (!auth.ok) return auth.response;

    const row = await c.env.DB.prepare(
      `SELECT org_id, message_retention_days, audit_retention_days,
              deletion_requested_at, deletion_scheduled_for, deletion_cancelled_at,
              requested_by_user_id, updated_at
       FROM org_privacy_policies
       WHERE org_id = ?`,
    )
      .bind(auth.orgId)
      .first<PrivacyPolicyRow>();

    const organizationState = await c.env.DB.prepare(
      `SELECT deletion_status FROM organizations WHERE id = ?`,
    )
      .bind(auth.orgId)
      .first<{ deletion_status: string | null }>();

    return c.json(
      serializePolicy(auth.orgId, row ?? null, organizationState?.deletion_status ?? null),
      200,
    );
  });

  app.put("/orgs/:orgId/privacy/retention", async (c) => {
    const auth = await requireOrgOwner(c);
    if (!auth.ok) return auth.response;

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return errorJson(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorJson(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const rec = body as Record<string, unknown>;
    const hasMsg = rec.message_retention_days !== undefined;
    const hasAudit = rec.audit_retention_days !== undefined;
    if (!hasMsg && !hasAudit) {
      return errorJson(
        c,
        400,
        "INVALID_INPUT",
        "At least one of message_retention_days or audit_retention_days is required.",
      );
    }

    if (
      hasMsg &&
      (typeof rec.message_retention_days !== "number" ||
        !Number.isInteger(rec.message_retention_days) ||
        rec.message_retention_days < MESSAGE_RETENTION_MIN ||
        rec.message_retention_days > RETENTION_MAX_DAYS)
    ) {
      return errorJson(
        c,
        400,
        "INVALID_INPUT",
        `message_retention_days must be an integer between ${MESSAGE_RETENTION_MIN} and ${RETENTION_MAX_DAYS}.`,
      );
    }

    if (
      hasAudit &&
      (typeof rec.audit_retention_days !== "number" ||
        !Number.isInteger(rec.audit_retention_days) ||
        rec.audit_retention_days < AUDIT_RETENTION_MIN ||
        rec.audit_retention_days > RETENTION_MAX_DAYS)
    ) {
      return errorJson(
        c,
        400,
        "INVALID_INPUT",
        `audit_retention_days must be an integer between ${AUDIT_RETENTION_MIN} and ${RETENTION_MAX_DAYS}.`,
      );
    }

    const existing = await c.env.DB.prepare(
      `SELECT org_id, message_retention_days, audit_retention_days,
              deletion_requested_at, deletion_scheduled_for, deletion_cancelled_at,
              requested_by_user_id, updated_at
       FROM org_privacy_policies
       WHERE org_id = ?`,
    )
      .bind(auth.orgId)
      .first<PrivacyPolicyRow>();

    const messageRetentionDays = hasMsg
      ? (rec.message_retention_days as number)
      : (existing?.message_retention_days ?? RETENTION_DEFAULT_DAYS);
    const auditRetentionDays = hasAudit
      ? (rec.audit_retention_days as number)
      : (existing?.audit_retention_days ?? RETENTION_DEFAULT_DAYS);
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO org_privacy_policies (
         org_id, message_retention_days, audit_retention_days, updated_at
       ) VALUES (?, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         message_retention_days = excluded.message_retention_days,
         audit_retention_days = excluded.audit_retention_days,
         updated_at = excluded.updated_at`,
    )
      .bind(auth.orgId, messageRetentionDays, auditRetentionDays, nowIso)
      .run();

    const updated = await c.env.DB.prepare(
      `SELECT org_id, message_retention_days, audit_retention_days,
              deletion_requested_at, deletion_scheduled_for, deletion_cancelled_at,
              requested_by_user_id, updated_at
       FROM org_privacy_policies
       WHERE org_id = ?`,
    )
      .bind(auth.orgId)
      .first<PrivacyPolicyRow>();

    return c.json(serializePolicy(auth.orgId, updated ?? null), 200);
  });

  app.post("/orgs/:orgId/privacy/exports", async (c) => {
    const auth = await requireOrgOwner(c);
    if (!auth.ok) return auth.response;

    let format: "json" | "bundle" = "json";
    let rowLimit = EXPORT_ROW_LIMIT;
    const rawBody = await c.req.text().catch(() => "");
    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return errorJson(c, 400, "INVALID_INPUT", "Invalid JSON body.");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return errorJson(c, 400, "INVALID_INPUT", "Expected JSON object.");
      }
      const reqRecord = parsed as Record<string, unknown>;
      const reqFormat = reqRecord.format;
      if (reqFormat !== undefined) {
        if (reqFormat !== "json" && reqFormat !== "bundle") {
          return errorJson(c, 400, "INVALID_INPUT", "format must be 'json' or 'bundle'.");
        }
        format = reqFormat;
      }
      if (reqRecord.row_limit !== undefined) {
        if (
          typeof reqRecord.row_limit !== "number" ||
          !Number.isInteger(reqRecord.row_limit) ||
          reqRecord.row_limit < 1 ||
          reqRecord.row_limit > EXPORT_ROW_LIMIT
        ) {
          return errorJson(
            c,
            400,
            "INVALID_INPUT",
            `row_limit must be an integer between 1 and ${EXPORT_ROW_LIMIT}.`,
          );
        }
        rowLimit = reqRecord.row_limit;
      }
    }

    const queryLimit = rowLimit + 1;
    const [
      orgRow,
      roomsRes,
      employeesRes,
      tasksRes,
      memoryRes,
      artifactsRes,
      emailChannelsRes,
      emailInboundRes,
      emailOutboundRes,
      agentTurnsRes,
      budgetReservationsRes,
      agentOsProfilesRes,
      roomAutopilotRes,
      agentMemoriesRes,
      agentWorkingStateRes,
      missionRunsRes,
    ] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, name, status, created_by_user_id, created_at, updated_at
         FROM organizations
         WHERE id = ?`,
      )
        .bind(auth.orgId)
        .first<{
          id: string;
          name: string;
          status: string;
          created_by_user_id: string;
          created_at: string;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT id, name, department_id, status, created_at
         FROM rooms
         WHERE org_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          id: string;
          name: string;
          department_id: string | null;
          status: string;
          created_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT id, display_name, status, created_at, updated_at
         FROM employees
         WHERE org_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          id: string;
          display_name: string;
          status: string;
          created_at: string;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT id, title, objective, state, creator_type, creator_id, assignee_id,
                room_id, handoff_count, human_review_required, version, created_at, updated_at
         FROM tasks
         WHERE org_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          id: string;
          title: string;
          objective: string;
          state: string;
          creator_type: string;
          creator_id: string;
          assignee_id: string | null;
          room_id: string | null;
          handoff_count: number;
          human_review_required: number;
          version: number;
          created_at: string;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT id, room_id, kind, body, source_event_from, source_event_to,
                created_by, created_at, superseded_by
         FROM room_memory
         WHERE org_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          id: string;
          room_id: string;
          kind: string;
          body: string;
          source_event_from: number | null;
          source_event_to: number | null;
          created_by: string;
          created_at: string;
          superseded_by: string | null;
        }>(),
      c.env.DB.prepare(
        `SELECT a.id, a.room_id, a.task_id, a.creator_type, a.creator_id,
                a.canonical_version, a.created_at, a.updated_at,
                v.filename, v.media_type, v.size, v.sha256
         FROM artifacts a
         LEFT JOIN artifact_versions v
           ON v.org_id = a.org_id AND v.artifact_id = a.id AND v.version = a.canonical_version
         WHERE a.org_id = ?
         ORDER BY a.created_at ASC, a.id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          id: string;
          room_id: string;
          task_id: string | null;
          creator_type: string;
          creator_id: string;
          canonical_version: number;
          created_at: string;
          updated_at: string;
          filename: string | null;
          media_type: string | null;
          size: number | null;
          sha256: string | null;
        }>(),
      c.env.DB.prepare(
        `SELECT id, room_id, employee_id, external_email, direction, moderation_mode,
                status, verified_at, max_emails_per_hour, created_by_user_id, created_at, updated_at, revoked_at
         FROM v11_room_email_channels
         WHERE org_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          id: string;
          room_id: string;
          employee_id: string;
          external_email: string;
          direction: string;
          moderation_mode: string;
          status: string;
          verified_at: string | null;
          max_emails_per_hour: number;
          created_by_user_id: string;
          created_at: string;
          updated_at: string;
          revoked_at: string | null;
        }>(),
      c.env.DB.prepare(
        `SELECT room_id, channel_id, from_email_lower, subject_preview, status, received_at
         FROM v11_email_inbound_dedupe
         WHERE org_id = ?
         ORDER BY received_at ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          room_id: string;
          channel_id: string;
          from_email_lower: string;
          subject_preview: string | null;
          status: string;
          received_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT id, room_id, channel_id, employee_id, trigger_seq, event_id,
                to_email, subject, provider, loop_depth, status, created_at, sent_at
         FROM v11_email_outbound_log
         WHERE org_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          id: string;
          room_id: string;
          channel_id: string;
          employee_id: string;
          trigger_seq: number;
          event_id: string;
          to_email: string;
          subject: string;
          provider: string;
          loop_depth: number;
          status: string;
          created_at: string;
          sent_at: string | null;
        }>(),
      c.env.DB.prepare(
        `SELECT id, room_id, employee_id, trigger_seq, status, step_count,
                prompt_tokens, completion_tokens, estimated_cost_cents, provider, model,
                decision_gate_id, created_at, completed_at
         FROM v14_agent_turn_runs
         WHERE org_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          id: string;
          room_id: string;
          employee_id: string;
          trigger_seq: number;
          status: string;
          step_count: number;
          prompt_tokens: number;
          completion_tokens: number;
          estimated_cost_cents: number;
          provider: string | null;
          model: string | null;
          decision_gate_id: string | null;
          created_at: string;
          completed_at: string | null;
        }>(),
      c.env.DB.prepare(
        `SELECT id, room_id, employee_id, source_kind, source_ref_id, period_key,
                provider, model, pricing_unknown, reserved_cents, settled_cents,
                prompt_tokens, completion_tokens, status, created_at, updated_at
         FROM v14_budget_reservations
         WHERE org_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          id: string;
          room_id: string;
          employee_id: string;
          source_kind: string;
          source_ref_id: string;
          period_key: string;
          provider: string;
          model: string;
          pricing_unknown: number;
          reserved_cents: number;
          settled_cents: number;
          prompt_tokens: number;
          completion_tokens: number;
          status: string;
          created_at: string;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT employee_id, domain, role_title, charter_md, skills_json, autonomy_mode,
                ambient_threshold, priority, allowed_tools_json, max_steps_per_turn,
                wake_channel, updated_by, updated_at
         FROM agent_operating_profiles
         WHERE org_id = ?
         ORDER BY employee_id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          employee_id: string;
          domain: string;
          role_title: string;
          charter_md: string;
          skills_json: string;
          autonomy_mode: string;
          ambient_threshold: number;
          priority: number;
          allowed_tools_json: string;
          max_steps_per_turn: number;
          wake_channel: string;
          updated_by: string;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT room_id, autopilot_mode, max_idle_chatter_turns, max_mission_hops,
                max_review_rounds, max_wakes_per_min, human_gates_json, updated_by, updated_at
         FROM room_autopilot_configs
         WHERE org_id = ?
         ORDER BY room_id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          room_id: string;
          autopilot_mode: string;
          max_idle_chatter_turns: number;
          max_mission_hops: number;
          max_review_rounds: number;
          max_wakes_per_min: number;
          human_gates_json: string;
          updated_by: string;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT id, employee_id, room_id, kind, title, content_md, source_seq,
                source_task_id, confidence, status, created_at, updated_at
         FROM agent_memories
         WHERE org_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          id: string;
          employee_id: string;
          room_id: string | null;
          kind: string;
          title: string;
          content_md: string;
          source_seq: number | null;
          source_task_id: string | null;
          confidence: number;
          status: string;
          created_at: string;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT room_id, employee_id, task_id, scratchpad_md, checklist_json,
                last_tool_summary, updated_at
         FROM agent_working_state
         WHERE org_id = ?
         ORDER BY updated_at ASC, room_id ASC, employee_id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          room_id: string;
          employee_id: string;
          task_id: string;
          scratchpad_md: string;
          checklist_json: string;
          last_tool_summary: string | null;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT id, room_id, title, goal_md, lead_employee_id, dag_plan_id, swarm_id,
                autopilot_mode, status, budget_cap_cents, spent_cents, hops_used,
                summary_artifact_id, created_by, created_at, updated_at, completed_at
         FROM mission_runs
         WHERE org_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, queryLimit)
        .all<{
          id: string;
          room_id: string;
          title: string;
          goal_md: string;
          lead_employee_id: string | null;
          dag_plan_id: string | null;
          swarm_id: string | null;
          autopilot_mode: string;
          status: string;
          budget_cap_cents: number | null;
          spent_cents: number;
          hops_used: number;
          summary_artifact_id: string | null;
          created_by: string;
          created_at: string;
          updated_at: string;
          completed_at: string | null;
        }>(),
    ]);

    if (!orgRow) {
      return errorJson(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + EXPORT_TTL_MS).toISOString();
    const exportId = `${EXPORT_ID_PREFIX}${randomHex(16)}`;

    const rawRooms = roomsRes.results ?? [];
    const rawEmployees = employeesRes.results ?? [];
    const rawTasks = tasksRes.results ?? [];
    const rawMemory = memoryRes.results ?? [];
    const rawArtifacts = artifactsRes.results ?? [];
    const rawEmailChannels = emailChannelsRes.results ?? [];
    const rawEmailInbound = emailInboundRes.results ?? [];
    const rawEmailOutbound = emailOutboundRes.results ?? [];
    const rawAgentTurns = agentTurnsRes.results ?? [];
    const rawBudgetReservations = budgetReservationsRes.results ?? [];
    const rawAgentOsProfiles = agentOsProfilesRes.results ?? [];
    const rawRoomAutopilot = roomAutopilotRes.results ?? [];
    const rawAgentMemories = agentMemoriesRes.results ?? [];
    const rawAgentWorkingState = agentWorkingStateRes.results ?? [];
    const rawMissionRuns = missionRunsRes.results ?? [];

    const truncated: Record<string, boolean> = {
      rooms: rawRooms.length > rowLimit,
      employees: rawEmployees.length > rowLimit,
      tasks: rawTasks.length > rowLimit,
      room_memory: rawMemory.length > rowLimit,
      artifacts: rawArtifacts.length > rowLimit,
      v11_room_email_channels: rawEmailChannels.length > rowLimit,
      v11_email_inbound_dedupe: rawEmailInbound.length > rowLimit,
      v11_email_outbound_log: rawEmailOutbound.length > rowLimit,
      v14_agent_turn_runs: rawAgentTurns.length > rowLimit,
      v14_budget_reservations: rawBudgetReservations.length > rowLimit,
      agent_operating_profiles: rawAgentOsProfiles.length > rowLimit,
      room_autopilot_configs: rawRoomAutopilot.length > rowLimit,
      agent_memories: rawAgentMemories.length > rowLimit,
      agent_working_state: rawAgentWorkingState.length > rowLimit,
      mission_runs: rawMissionRuns.length > rowLimit,
    };
    const anyTruncated = Object.values(truncated).some(Boolean);

    const data = {
      export_version: 1,
      org_id: auth.orgId,
      generated_at: createdAt,
      organization: {
        id: orgRow.id,
        name: orgRow.name,
        status: orgRow.status,
        created_by_user_id: orgRow.created_by_user_id,
        created_at: orgRow.created_at,
        updated_at: orgRow.updated_at,
      },
      rooms: truncated.rooms ? rawRooms.slice(0, rowLimit) : rawRooms,
      employees: truncated.employees ? rawEmployees.slice(0, rowLimit) : rawEmployees,
      tasks: (truncated.tasks ? rawTasks.slice(0, rowLimit) : rawTasks).map((t) => ({
        ...t,
        title: redactSecrets(t.title),
        objective: redactSecrets(t.objective),
      })),
      room_memory: (truncated.room_memory ? rawMemory.slice(0, rowLimit) : rawMemory).map((m) => ({
        ...m,
        body: redactSecrets(m.body),
      })),
      artifacts: truncated.artifacts ? rawArtifacts.slice(0, rowLimit) : rawArtifacts,
      email_channels: truncated.v11_room_email_channels
        ? rawEmailChannels.slice(0, rowLimit)
        : rawEmailChannels,
      email_inbound_log: (truncated.v11_email_inbound_dedupe
        ? rawEmailInbound.slice(0, rowLimit)
        : rawEmailInbound
      ).map((r) => ({ ...r, subject_preview: redactSecrets(r.subject_preview ?? "") })),
      email_outbound_log: (truncated.v11_email_outbound_log
        ? rawEmailOutbound.slice(0, rowLimit)
        : rawEmailOutbound
      ).map((r) => ({ ...r, subject: redactSecrets(r.subject) })),
      agent_turn_runs: truncated.v14_agent_turn_runs
        ? rawAgentTurns.slice(0, rowLimit)
        : rawAgentTurns,
      budget_reservations: truncated.v14_budget_reservations
        ? rawBudgetReservations.slice(0, rowLimit)
        : rawBudgetReservations,
      agent_operating_profiles: (truncated.agent_operating_profiles
        ? rawAgentOsProfiles.slice(0, rowLimit)
        : rawAgentOsProfiles
      ).map((p) => ({ ...p, charter_md: redactSecrets(p.charter_md) })),
      room_autopilot_configs: truncated.room_autopilot_configs
        ? rawRoomAutopilot.slice(0, rowLimit)
        : rawRoomAutopilot,
      agent_memories: (truncated.agent_memories
        ? rawAgentMemories.slice(0, rowLimit)
        : rawAgentMemories
      ).map((m) => ({
        ...m,
        title: redactSecrets(m.title),
        content_md: redactSecrets(m.content_md),
      })),
      agent_working_state: (truncated.agent_working_state
        ? rawAgentWorkingState.slice(0, rowLimit)
        : rawAgentWorkingState
      ).map((w) => ({
        ...w,
        scratchpad_md: redactSecrets(w.scratchpad_md),
        last_tool_summary: w.last_tool_summary ? redactSecrets(w.last_tool_summary) : null,
      })),
      mission_runs: (truncated.mission_runs
        ? rawMissionRuns.slice(0, rowLimit)
        : rawMissionRuns
      ).map((m) => ({
        ...m,
        title: redactSecrets(m.title),
        goal_md: redactSecrets(m.goal_md),
      })),
    };

    const sha256 = await sha256Hex(JSON.stringify(data));
    const manifest = {
      export_id: exportId,
      org_id: auth.orgId,
      format,
      sha256,
      created_at: createdAt,
      expires_at: expiresAt,
      row_limit: rowLimit,
      any_truncated: anyTruncated,
      truncated,
      counts: {
        rooms: data.rooms.length,
        employees: data.employees.length,
        tasks: data.tasks.length,
        room_memory: data.room_memory.length,
        artifacts: data.artifacts.length,
      },
    };

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "data.export",
      action: "privacy.export.requested",
      targetType: "org",
      targetId: auth.orgId,
      metadata: { export_id: exportId, format, sha256 },
    });

    await c.env.DB.prepare(
      `INSERT INTO org_data_exports (
         id, org_id, requested_by_user_id, format, status, manifest_json, sha256, created_at, expires_at
       ) VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, ?)`,
    )
      .bind(
        exportId,
        auth.orgId,
        auth.userId,
        format,
        JSON.stringify(manifest),
        sha256,
        createdAt,
        expiresAt,
      )
      .run();

    c.header("cache-control", "no-store");
    return c.json(
      {
        export_id: exportId,
        org_id: auth.orgId,
        format,
        status: "ready",
        sha256,
        created_at: createdAt,
        expires_at: expiresAt,
        manifest,
        data,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/privacy/exports", async (c) => {
    const auth = await requireOrgOwner(c);
    if (!auth.ok) return auth.response;

    const rows = await c.env.DB.prepare(
      `SELECT id, format, status, manifest_json, sha256, created_at, expires_at
       FROM org_data_exports
       WHERE org_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 100`,
    )
      .bind(auth.orgId)
      .all<{
        id: string;
        format: string;
        status: string;
        manifest_json: string;
        sha256: string;
        created_at: string;
        expires_at: string;
      }>();

    const nowIso = new Date().toISOString();
    return c.json(
      {
        exports: (rows.results ?? []).map((row) => {
          let manifest: unknown;
          try {
            manifest = JSON.parse(row.manifest_json);
          } catch {
            manifest = {};
          }
          return {
            id: row.id,
            format: row.format,
            status: row.expires_at <= nowIso ? "expired" : row.status,
            manifest,
            sha256: row.sha256,
            created_at: row.created_at,
            expires_at: row.expires_at,
          };
        }),
      },
      200,
    );
  });

  app.post("/orgs/:orgId/privacy/deletion-request", async (c) => {
    const auth = await requireOrgOwner(c);
    if (!auth.ok) return auth.response;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const scheduledFor = new Date(nowMs + DELETION_COOLING_OFF_MS).toISOString();

    await c.env.DB.prepare(
      `INSERT INTO org_privacy_policies (
         org_id, message_retention_days, audit_retention_days,
         deletion_requested_at, deletion_scheduled_for, deletion_cancelled_at,
         requested_by_user_id, updated_at
       ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         deletion_requested_at = excluded.deletion_requested_at,
         deletion_scheduled_for = excluded.deletion_scheduled_for,
         deletion_cancelled_at = NULL,
         requested_by_user_id = excluded.requested_by_user_id,
         updated_at = excluded.updated_at`,
    )
      .bind(
        auth.orgId,
        RETENTION_DEFAULT_DAYS,
        RETENTION_DEFAULT_DAYS,
        nowIso,
        scheduledFor,
        auth.userId,
        nowIso,
      )
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "privacy.delete",
      action: "privacy.deletion.schedule",
      targetType: "org",
      targetId: auth.orgId,
      metadata: { deletion_scheduled_for: scheduledFor },
    });

    if (c.env.DOMAIN_EVENTS?.send) {
      const [orgRow, ownerContact] = await Promise.all([
        c.env.DB.prepare(`SELECT name FROM organizations WHERE id = ? LIMIT 1`)
          .bind(auth.orgId)
          .first<{ name: string }>()
          .catch(() => null),
        resolveOrgOwnerContact(c.env.DB, auth.orgId).catch(() => null),
      ]);
      if (ownerContact?.email) {
        const displayName = ownerContact.name || ownerContact.email.split("@")[0] || "there";
        const webOrigin = configuredOrigin(c.env) ?? "https://kumiro.dev";
        await Promise.resolve(
          c.env.DOMAIN_EVENTS.send({
            kind: "v12_system_email",
            org_id: auth.orgId,
            template_code: "org_deletion_scheduled",
            to_email: ownerContact.email,
            locale: "en",
            idempotency_key: `org_deletion_scheduled:${auth.orgId}:${scheduledFor}`,
            variables: {
              org_name: orgRow?.name || "Kumiro Workspace",
              display_name: displayName,
              scheduled_for: scheduledFor,
              settings_url: `${webOrigin}/app/settings`,
            },
          }),
        ).catch(() => undefined);
      }
    }

    const updated = await c.env.DB.prepare(
      `SELECT org_id, message_retention_days, audit_retention_days,
              deletion_requested_at, deletion_scheduled_for, deletion_cancelled_at,
              requested_by_user_id, updated_at
       FROM org_privacy_policies
       WHERE org_id = ?`,
    )
      .bind(auth.orgId)
      .first<PrivacyPolicyRow>();

    return c.json(
      {
        ...serializePolicy(auth.orgId, updated ?? null),
        status: "scheduled",
      },
      202,
    );
  });

  app.post("/orgs/:orgId/privacy/deletion-cancel", async (c) => {
    const auth = await requireOrgOwner(c);
    if (!auth.ok) return auth.response;

    const existing = await c.env.DB.prepare(
      `SELECT org_id, message_retention_days, audit_retention_days,
              deletion_requested_at, deletion_scheduled_for, deletion_cancelled_at,
              requested_by_user_id, updated_at
       FROM org_privacy_policies
       WHERE org_id = ?`,
    )
      .bind(auth.orgId)
      .first<PrivacyPolicyRow>();

    const organizationState = await c.env.DB.prepare(
      `SELECT deletion_status FROM organizations WHERE id = ?`,
    )
      .bind(auth.orgId)
      .first<{ deletion_status: string | null }>();
    if (
      organizationState?.deletion_status === "deletion_cleanup_pending" ||
      organizationState?.deletion_status === "deleted"
    ) {
      return errorJson(
        c,
        409,
        "INVALID_STATE",
        "Organization deletion cannot be cancelled after destructive cleanup has started.",
      );
    }

    if (deriveDeletionStatus(existing ?? null) !== "pending_deletion") {
      return errorJson(
        c,
        409,
        "INVALID_STATE",
        "Organization deletion can only be cancelled while pending_deletion.",
      );
    }

    const nowIso = new Date().toISOString();
    const cancelRes = await c.env.DB.prepare(
      `UPDATE org_privacy_policies
       SET deletion_scheduled_for = NULL,
           deletion_cancelled_at = ?,
           updated_at = ?
       WHERE org_id = ? AND deletion_scheduled_for IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM organizations o
           WHERE o.id = ? AND COALESCE(o.deletion_status, '') NOT IN ('deletion_cleanup_pending', 'deleted')
         )`,
    )
      .bind(nowIso, nowIso, auth.orgId, auth.orgId)
      .run();

    if ((cancelRes.meta?.changes ?? 0) !== 1) {
      return errorJson(
        c,
        409,
        "INVALID_STATE",
        "Organization deletion can only be cancelled while pending_deletion.",
      );
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "privacy.delete",
      action: "privacy.deletion.cancel",
      targetType: "org",
      targetId: auth.orgId,
      metadata: {
        deletion_cancelled_at: nowIso,
        previous_scheduled_for: existing?.deletion_scheduled_for ?? null,
      },
    });

    const updated = await c.env.DB.prepare(
      `SELECT org_id, message_retention_days, audit_retention_days,
              deletion_requested_at, deletion_scheduled_for, deletion_cancelled_at,
              requested_by_user_id, updated_at
       FROM org_privacy_policies
       WHERE org_id = ?`,
    )
      .bind(auth.orgId)
      .first<PrivacyPolicyRow>();

    return c.json(
      {
        ...serializePolicy(auth.orgId, updated ?? null),
        status: "cancelled",
      },
      200,
    );
  });

  app.post("/orgs/:orgId/privacy/deletion-execute", async (c) => {
    const auth = await requireOrgOwner(c);
    if (!auth.ok) return auth.response;

    const result = await executeOrgDeletion(c.env.DB, auth.orgId, Date.now(), c.env);
    if (!result.ok) {
      return c.json(
        {
          error: {
            code: result.code,
            message: result.message,
            request_id: c.get("requestId"),
          },
          ...(result.deletion_status ? { deletion_status: result.deletion_status } : {}),
        },
        result.status,
      );
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: "privacy.delete",
      action: "privacy.deletion.execute",
      targetType: "org",
      targetId: auth.orgId,
      metadata: { executed_at: result.executed_at },
    });

    return c.json(
      {
        ok: true,
        org_id: result.org_id,
        status: result.deletion_status,
        executed_at: result.executed_at,
        anonymized: result.anonymized,
      },
      200,
    );
  });
}
