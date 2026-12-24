import { createId } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { purgeDeletedRooms } from "../src/room-lifecycle";
import { executeOrgDeletion, runW1PrivacyLifecycleSweep } from "../src/w1-privacy";
import { createStudio, hire } from "./helpers";

const RETENTION_MS = 30 * 86_400_000;
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

const DELETABLE_V9_V10_TABLES = [
  "v9_taint_approval_redemptions",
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
  "v9_linear_agent_sessions",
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
] as const;

const PRESERVED_OR_UPDATED_V9_V10_TABLES = [
  "v9_org_kms_deks",
  "v9_admin_break_glass_sessions",
  "v9_audit_merkle_checkpoints",
  "v10_compliance_evidence_bundles",
] as const;

const ROOM_SCOPED_V9_V10_TABLES = [
  "v9_taint_approval_redemptions",
  "v9_cloud_worktrees",
  "v9_ephemeral_task_tokens",
  "v9_finops_microcent_ledger",
  "v9_starter_agent_bindings",
  "v9_agent_elicitations",
  "v9_mcp_tool_pins",
  "v9_context_taint_marks",
  "v9_abac_shadow_logs",
  "v9_abac_policies",
  "v9_circuit_breaker_trips",
  "v9_linear_agent_sessions",
  "v9_figma_frame_pins",
  "v9_remote_mcp_routers",
  "v9_otel_genai_spans",
  "v9_rubric_eval_runs",
  "v9_rubric_eval_suites",
  "v9_public_room_replays",
  "v10_room_checkpoints",
  "v10_swarm_branches",
  "v10_swarm_runs",
  "v10_kg_provenance_pins",
  "v10_kg_conflicts",
  "v10_kg_nodes",
  "v10_commerce_webhook_events",
  "v10_commerce_connectors",
  "v10_rich_artifact_versions",
  "v10_acp_sessions",
  "v10_screenplay_cues",
  "v10_spatial_pin_tasks",
  "v10_localization_runs",
  "v10_watchdog_incidents",
] as const;

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

async function countRows(table: string, orgId: string, roomId?: string): Promise<number> {
  const row = roomId
    ? await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE org_id = ? AND room_id = ?`)
        .bind(orgId, roomId)
        .first<{ n: number }>()
    : await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE org_id = ?`)
        .bind(orgId)
        .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function assertForeignKeysClean(): Promise<void> {
  const check = await env.DB.prepare("PRAGMA foreign_key_check").all();
  expect(check.results).toEqual([]);
}

interface RoomSeedIds {
  approvalId: string;
  taskId: string;
  artifactId: string;
  parentWorktreeId: string;
  childWorktreeId: string;
  checkpointId: string;
  branchId: string;
  kgNodeId: string;
  kgNode2Id: string;
}

async function seedRoomScopedV9V10(opts: {
  orgId: string;
  userId: string;
  employeeId: string;
  deptId: string;
  roomId: string;
  branchRoomId: string;
  nowIso: string;
  futureIso: string;
}): Promise<RoomSeedIds> {
  const { orgId, userId, employeeId, deptId, roomId, branchRoomId, nowIso, futureIso } = opts;
  const db = env.DB;

  const taskId = createId("task");
  const artifactId = createId("art");
  const approvalId = uid("rap");
  const connectorId = uid("wtc");
  const parentWorktreeId = uid("wt");
  const childWorktreeId = uid("wt");
  const policyId = uid("abac");
  const suiteId = uid("evals");
  const swarmId = uid("swm");
  const checkpointId = uid("chk");
  const branchId = uid("br");
  const kgNodeId = uid("kgn");
  const kgNode2Id = uid("kgn");
  const commerceConnId = uid("cc");
  const richArtId = uid("rart");

  await db.batch([
    db
      .prepare(
        `INSERT INTO tasks (
           id, org_id, title, objective, state, creator_type, creator_id,
           assignee_id, room_id, handoff_count, human_review_required, version, created_at, updated_at
         ) VALUES (?, ?, 'Placeholder task', 'Objective', 'CREATED', 'human', ?, ?, ?, 0, 0, 1, ?, ?)`,
      )
      .bind(taskId, orgId, userId, employeeId, roomId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO artifacts (
           id, org_id, room_id, task_id, creator_type, creator_id, canonical_version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'human', ?, 1, ?, ?)`,
      )
      .bind(artifactId, orgId, roomId, taskId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO risky_action_approvals (
           id, org_id, room_id, task_id, action_kind, target,
           requested_by_type, requested_by_id, status, expires_at, created_at
         ) VALUES (?, ?, ?, ?, 'external_send', 'webhook', 'employee', ?, 'approved', ?, ?)`,
      )
      .bind(approvalId, orgId, roomId, taskId, employeeId, futureIso, nowIso),
    db
      .prepare(
        `INSERT INTO w5_tool_connectors (
           id, org_id, room_id, provider, mode, target_ref, secret_enc, secret_hint, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'linear', 'read_write', 'team/eng', 'enc:v1:placeholder', '****', ?, ?, ?)`,
      )
      .bind(connectorId, orgId, roomId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_taint_approval_redemptions (
           approval_id, org_id, room_id, redeemed_kind, target_ref, redeemed_by, redeemed_at
         ) VALUES (?, ?, ?, 'outbound_sync', 'linear:1', ?, ?)`,
      )
      .bind(approvalId, orgId, roomId, userId, nowIso),
    db
      .prepare(
        `INSERT INTO v9_starter_agent_bindings (
           org_id, room_id, employee_id, activated_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(orgId, roomId, employeeId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_agent_elicitations (
           id, org_id, room_id, employee_id, task_id, question, request_seq,
           responded_by_user_id, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, 'Proceed?', 1, ?, ?, ?)`,
      )
      .bind(uid("elc"), orgId, roomId, employeeId, taskId, userId, nowIso, futureIso),
    db
      .prepare(
        `INSERT INTO v9_mcp_tool_pins (
           id, org_id, room_id, source_kind, source_id, tool_name,
           schema_jcs_sha256, pinned_schema_json, pinned_by, last_verified_at, created_at, updated_at
         ) VALUES (?, ?, ?, 'remote_mcp', 'srv_1', 'search', ?, '{}', ?, ?, ?, ?)`,
      )
      .bind(uid("pin"), orgId, roomId, HASH_A, userId, nowIso, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_context_taint_marks (
           id, org_id, room_id, employee_id, source_kind, source_ref, expires_at, created_at
         ) VALUES (?, ?, ?, ?, 'untrusted_url', 'https://example.invalid', ?, ?)`,
      )
      .bind(uid("tnt"), orgId, roomId, employeeId, futureIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_cloud_worktrees (
           id, org_id, room_id, task_id, artifact_id, employee_id, repo_slug, branch_name,
           command, adapter, plan_tier, lease_status, status, exit_code,
           parent_worktree_id, triggered_by_type, triggered_by_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'org/repo', 'main', 'pnpm test', 'mock', 'team', 'verified', 'completed', 0, NULL, 'human', ?, ?)`,
      )
      .bind(parentWorktreeId, orgId, roomId, taskId, artifactId, employeeId, userId, nowIso),
    db
      .prepare(
        `INSERT INTO v9_cloud_worktrees (
           id, org_id, room_id, task_id, artifact_id, employee_id, repo_slug, branch_name,
           command, adapter, plan_tier, lease_status, status, exit_code,
           parent_worktree_id, triggered_by_type, triggered_by_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'org/repo', 'feat', 'pnpm test', 'mock', 'team', 'verified', 'completed', 0, ?, 'employee', ?, ?)`,
      )
      .bind(
        childWorktreeId,
        orgId,
        roomId,
        taskId,
        artifactId,
        employeeId,
        parentWorktreeId,
        employeeId,
        nowIso,
      ),
    db
      .prepare(
        `INSERT INTO v9_abac_policies (
           id, org_id, scope_tier, department_id, room_id, employee_id, name,
           effect, created_by, created_at, updated_at
         ) VALUES (?, ?, 'room', ?, ?, ?, 'Room Policy', 'FORBID', ?, ?, ?)`,
      )
      .bind(policyId, orgId, deptId, roomId, employeeId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_abac_shadow_logs (
           id, org_id, room_id, actor_type, actor_id, action, matched_policy_id,
           would_decision, reason, created_at
         ) VALUES (?, ?, ?, 'employee', ?, 'tool.exec', ?, 'FORBID', 'shadow', ?)`,
      )
      .bind(uid("shd"), orgId, roomId, employeeId, policyId, nowIso),
    db
      .prepare(
        `INSERT INTO v9_finops_microcent_ledger (
           id, org_id, department_id, room_id, task_id, employee_id, provider,
           requested_model, routed_model, attestation_kind, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'openai', 'gpt-4o', 'gpt-4o-mini', 'gateway_verified', ?)`,
      )
      .bind(uid("fin"), orgId, deptId, roomId, taskId, employeeId, nowIso),
    db
      .prepare(
        `INSERT INTO v9_circuit_breaker_trips (
           id, org_id, room_id, employee_id, trip_reason, tripped_at
         ) VALUES (?, ?, ?, ?, 'budget_hard_cap', ?)`,
      )
      .bind(uid("cbt"), orgId, roomId, employeeId, nowIso),
    db
      .prepare(
        `INSERT INTO v9_ephemeral_task_tokens (
           id, org_id, room_id, task_id, employee_id, issued_by_user_id,
           token_sha256, dpop_jkt, attenuated_scopes_json, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'jkt_placeholder', '["task.read"]', ?, ?)`,
      )
      .bind(
        uid("ett"),
        orgId,
        roomId,
        taskId,
        employeeId,
        userId,
        uid("tokhash"),
        futureIso,
        nowIso,
      ),
    db
      .prepare(
        `INSERT INTO v9_linear_agent_sessions (
           id, org_id, room_id, connector_id, linear_session_id, linear_issue_key,
           agent_name, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'ENG-1', 'Coder', ?, ?)`,
      )
      .bind(uid("lin"), orgId, roomId, connectorId, uid("lsess"), nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_figma_frame_pins (
           id, org_id, room_id, frame_name, figma_node_id, x_pct, y_pct,
           comment, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'Hero', '1:2', 10, 20, 'Fix spacing', ?, ?, ?)`,
      )
      .bind(uid("fig"), orgId, roomId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_remote_mcp_routers (
           id, org_id, room_id, name, endpoint_url, secret_enc,
           pinned_schema_sha256, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'Room Router', 'https://mcp.example.invalid', 'enc:v2:secret', ?, ?, ?, ?)`,
      )
      .bind(uid("rmcp"), orgId, roomId, HASH_A, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_otel_genai_spans (
           id, org_id, room_id, trace_id, span_id, name, operation, model, created_at
         ) VALUES (?, ?, ?, ?, 'span_1', 'chat', 'generate', 'gpt-4o', ?)`,
      )
      .bind(uid("spn"), orgId, roomId, uid("tr"), nowIso),
    db
      .prepare(
        `INSERT INTO v9_rubric_eval_suites (
           id, org_id, room_id, rubric_name, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'Quality', ?, ?, ?)`,
      )
      .bind(suiteId, orgId, roomId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_rubric_eval_runs (
           id, org_id, room_id, suite_id, rubric_name, score, threshold, passed,
           judge_model, target_ref, rationale, evaluated_at
         ) VALUES (?, ?, ?, ?, 'Quality', 92, 85, 1, 'judge', 'art_1', 'Solid', ?)`,
      )
      .bind(uid("evalr"), orgId, roomId, suiteId, nowIso),
    db
      .prepare(
        `INSERT INTO v9_public_room_replays (
           id, slug, org_id, room_id, title, merkle_root_sha256, published_by, verified_at, created_at
         ) VALUES (?, ?, ?, ?, 'Replay', ?, ?, ?, ?)`,
      )
      .bind(uid("rep"), uid("slug"), orgId, roomId, HASH_A, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v10_swarm_runs (
           id, org_id, room_id, goal, created_by_type, created_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'Ship release', 'human', ?, ?, ?)`,
      )
      .bind(swarmId, orgId, roomId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v10_swarm_branches (
           id, swarm_id, org_id, room_id, branch_key, title, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'b1', 'Branch 1', ?, ?)`,
      )
      .bind(uid("swb"), swarmId, orgId, roomId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v10_room_checkpoints (
           id, org_id, room_id, label, events_merkle_root, created_by, created_at
         ) VALUES (?, ?, ?, 'cp-1', ?, ?, ?)`,
      )
      .bind(checkpointId, orgId, roomId, HASH_A, userId, nowIso),
    db
      .prepare(
        `INSERT INTO v10_room_branches (
           id, org_id, parent_room_id, branch_room_id, checkpoint_id, name,
           created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'spec-branch', ?, ?, ?)`,
      )
      .bind(branchId, orgId, roomId, branchRoomId, checkpointId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v10_rich_artifact_versions (
           id, org_id, room_id, artifact_id, version, title, kind, content_sha256, created_by, created_at
         ) VALUES (?, ?, ?, ?, 1, 'Spec v1', 'doc', ?, ?, ?)`,
      )
      .bind(uid("rav"), orgId, roomId, richArtId, HASH_A, userId, nowIso),
    db
      .prepare(
        `INSERT INTO v10_acp_sessions (
           id, org_id, room_id, actor_type, actor_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'human', ?, ?, ?)`,
      )
      .bind(uid("acp"), orgId, roomId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v10_kg_nodes (
           id, org_id, room_id, kind, key_slug, title, content, valid_from,
           created_by_type, created_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'decision', 'use-d1', 'Use D1', 'Body', ?, 'human', ?, ?, ?)`,
      )
      .bind(kgNodeId, orgId, roomId, nowIso, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v10_kg_nodes (
           id, org_id, room_id, kind, key_slug, title, content, valid_from,
           created_by_type, created_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'fact', 'use-d1-alt', 'Alt', 'Body', ?, 'human', ?, ?, ?)`,
      )
      .bind(kgNode2Id, orgId, roomId, nowIso, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v10_kg_edges (
           id, org_id, src_node_id, predicate, dst_node_id, valid_from, created_by, created_at
         ) VALUES (?, ?, ?, 'supersedes', ?, ?, ?, ?)`,
      )
      .bind(uid("kge"), orgId, kgNodeId, kgNode2Id, nowIso, userId, nowIso),
    db
      .prepare(
        `INSERT INTO v10_kg_conflicts (
           id, org_id, room_id, existing_node_id, challenger_node_id, conflict_kind, reason, created_at
         ) VALUES (?, ?, ?, ?, ?, 'key_collision', 'Conflict', ?)`,
      )
      .bind(uid("kgc"), orgId, roomId, kgNodeId, kgNode2Id, nowIso),
    db
      .prepare(
        `INSERT INTO v10_kg_provenance_pins (
           id, org_id, node_id, room_id, pin_digest_sha256, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(uid("kgp"), orgId, kgNodeId, roomId, HASH_A, nowIso),
    db
      .prepare(
        `INSERT INTO v10_commerce_connectors (
           id, org_id, room_id, provider, shop_domain, signing_secret_enc,
           created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'shopify', 'shop.example.invalid', 'enc:v2:sig', ?, ?, ?)`,
      )
      .bind(commerceConnId, orgId, roomId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v10_commerce_webhook_events (
           id, connector_id, org_id, room_id, provider, external_event_id, topic, received_at
         ) VALUES (?, ?, ?, ?, 'shopify', ?, 'orders/create', ?)`,
      )
      .bind(uid("cwe"), commerceConnId, orgId, roomId, uid("ext"), nowIso),
    db
      .prepare(
        `INSERT INTO v10_screenplay_cues (
           id, org_id, room_id, cue_index, body_text, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 1, 'Hello world', ?, ?, ?)`,
      )
      .bind(uid("cue"), orgId, roomId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v10_spatial_pin_tasks (
           id, org_id, room_id, pin_id, task_id, x_pct, y_pct, created_by, created_at
         ) VALUES (?, ?, ?, ?, ?, 12, 34, ?, ?)`,
      )
      .bind(uid("spt"), orgId, roomId, uid("fp"), taskId, userId, nowIso),
    db
      .prepare(
        `INSERT INTO v10_localization_runs (
           id, org_id, room_id, source_locale, target_locale, valid, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'en-US', 'ja-JP', 1, ?, ?, ?)`,
      )
      .bind(uid("loc"), orgId, roomId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v10_watchdog_incidents (
           id, org_id, room_id, incident_kind, target_id, resolution_action, receipt_sha256, created_at
         ) VALUES (?, ?, ?, 'orphaned_task', ?, 'reassigned', ?, ?)`,
      )
      .bind(uid("wdi"), orgId, roomId, taskId, HASH_A, nowIso),
  ]);

  return {
    approvalId,
    taskId,
    artifactId,
    parentWorktreeId,
    childWorktreeId,
    checkpointId,
    branchId,
    kgNodeId,
    kgNode2Id,
  };
}

async function seedOrgOnlyV9V10(opts: {
  orgId: string;
  userId: string;
  employeeId: string;
  deptId: string;
  nowIso: string;
  futureIso: string;
}): Promise<{ credId: string; chalId: string; receiptId: string; orgRouterId: string }> {
  const { orgId, userId, employeeId, deptId, nowIso, futureIso } = opts;
  const db = env.DB;
  const credId = uid("wcred");
  const chalId = uid("wchal");
  const receiptId = uid("wrcpt");
  const orgRouterId = uid("rmcp_org");

  await db.batch([
    db
      .prepare(
        `INSERT INTO v9_webauthn_credentials (
           id, org_id, user_id, credential_id_b64url, public_key_spki_b64, created_at
         ) VALUES (?, ?, ?, ?, 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEplaceholder', ?)`,
      )
      .bind(credId, orgId, userId, uid("cred"), nowIso),
    db
      .prepare(
        `INSERT INTO v9_webauthn_stepup_policies (
           org_id, updated_by, updated_at
         ) VALUES (?, ?, ?)`,
      )
      .bind(orgId, userId, nowIso),
    db
      .prepare(
        `INSERT INTO v9_webauthn_challenges (
           id, org_id, user_id, ceremony, challenge_b64url, rp_id, expires_at, created_at
         ) VALUES (?, ?, ?, 'step_up', ?, 'kumiro.test', ?, ?)`,
      )
      .bind(chalId, orgId, userId, uid("chal"), futureIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_webauthn_stepup_receipts (
           id, org_id, user_id, credential_id, challenge_id, action_scope,
           target_id, tx_digest_sha256, receipt_token_sha256, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, 'merge', 'art_1', ?, ?, ?, ?)`,
      )
      .bind(receiptId, orgId, userId, credId, chalId, HASH_A, uid("rcpthash"), futureIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_agent_egress_policies (
           id, org_id, employee_id, updated_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(uid("egr"), orgId, employeeId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_agent_capability_sandboxes (
           id, org_id, employee_id, department_id, updated_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(uid("csb"), orgId, employeeId, deptId, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO v9_model_pricing_catalog (
           org_id, model_id, provider, tier, input_microcents_per_1m, output_microcents_per_1m, updated_at
         ) VALUES (?, 'gpt-4o', 'openai', 'flagship', 1000, 2000, ?)`,
      )
      .bind(orgId, nowIso),
    db
      .prepare(
        `INSERT INTO v9_department_budgets (
           id, org_id, department_id, monthly_limit_microcents, daily_limit_microcents,
           month_key, day_key, updated_by, updated_at
         ) VALUES (?, ?, ?, 100000, 10000, '2026-12', '2026-12-17', ?, ?)`,
      )
      .bind(uid("dbud"), orgId, deptId, userId, nowIso),
    db
      .prepare(
        `INSERT INTO v9_org_kms_deks (
           id, org_id, dek_version, wrapped_dek_b64, wrap_iv_b64, status, rotate_due_at, created_at
         ) VALUES (?, ?, 1, 'wrapped-secret-dek', 'iv-placeholder', 'active', ?, ?)`,
      )
      .bind(uid("dek"), orgId, futureIso, nowIso),
    db
      .prepare(`INSERT INTO v9_dpop_jti_replays (jti_hash, org_id, expires_at) VALUES (?, ?, ?)`)
      .bind(uid("jti"), orgId, futureIso),
    db
      .prepare(
        `INSERT INTO v9_audit_merkle_checkpoints (
           id, org_id, tree_size, last_seq, root_hash_hex, ed25519_pub_b64, sth_sig_b64, r2_worm_key, created_at
         ) VALUES (?, ?, 1, 1, ?, 'pub', 'sig', ?, ?)`,
      )
      .bind(uid("mrk"), orgId, HASH_A, `audit-worm/${orgId}/sth-1.json`, nowIso),
    db
      .prepare(
        `INSERT INTO v9_admin_break_glass_sessions (
           id, org_id, reason, scope, requested_by_admin, status, created_at
         ) VALUES (?, ?, 'Incident triage', 'metadata_inspect', 'admin@kumiro.test', 'active', ?)`,
      )
      .bind(uid("bgs"), orgId, nowIso),
    db
      .prepare(
        `INSERT INTO v9_admin_tenant_throttles (
           org_id, max_rpm, reason, expires_at, throttled_by_admin, updated_at
         ) VALUES (?, 600, 'Burst', ?, 'admin@kumiro.test', ?)`,
      )
      .bind(orgId, futureIso, nowIso),
    db
      .prepare(
        `INSERT INTO v10_compliance_evidence_bundles (
           id, org_id, window_start, window_end, merkle_root_sha256, abac_digest_sha256,
           bundle_jcs_sha256, ed25519_pub_b64, bundle_sig_b64, r2_worm_key, created_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pub', 'sig', ?, ?, ?)`,
      )
      .bind(
        uid("ceb"),
        orgId,
        nowIso,
        futureIso,
        HASH_A,
        HASH_B,
        HASH_A,
        `compliance-worm/${orgId}/bundle-1.json`,
        userId,
        nowIso,
      ),
    db
      .prepare(
        `INSERT INTO v10_siem_stream_sinks (
           id, org_id, name, provider, endpoint_url, auth_secret_enc, signing_secret_enc,
           created_by, created_at, updated_at
         ) VALUES (?, ?, 'Datadog', 'datadog', 'https://siem.example.invalid', 'enc:v2:auth', 'enc:v2:sig', ?, ?, ?)`,
      )
      .bind(uid("siem"), orgId, userId, nowIso, nowIso),
    // Org-wide remote MCP router (room_id IS NULL) to verify room purge preserves it while org deletion deletes it.
    db
      .prepare(
        `INSERT INTO v9_remote_mcp_routers (
           id, org_id, room_id, name, endpoint_url, secret_enc,
           pinned_schema_sha256, created_by, created_at, updated_at
         ) VALUES (?, ?, NULL, 'Org Router', 'https://org-mcp.example.invalid', 'enc:v2:org-secret', ?, ?, ?, ?)`,
      )
      .bind(orgRouterId, orgId, HASH_B, userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT INTO org_immutable_audit_logs (
           id, org_id, seq, prev_hash, entry_hash, actor_type, actor_id, category, action, created_at
         ) VALUES (?, ?, 1, ?, ?, 'human', ?, 'privacy.delete', 'privacy.deletion.request', ?)`,
      )
      .bind(uid("ial"), orgId, "0".repeat(64), HASH_A, userId, nowIso),
  ]);

  return { credId, chalId, receiptId, orgRouterId };
}

async function scheduleOrgDeletion(orgId: string, userId: string, scheduledIso: string) {
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO org_privacy_policies (
       org_id, message_retention_days, audit_retention_days,
       deletion_requested_at, deletion_scheduled_for, deletion_cancelled_at,
       requested_by_user_id, updated_at
     ) VALUES (?, 365, 365, ?, ?, NULL, ?, ?)
     ON CONFLICT(org_id) DO UPDATE SET
       deletion_requested_at = excluded.deletion_requested_at,
       deletion_scheduled_for = excluded.deletion_scheduled_for,
       deletion_cancelled_at = NULL,
       updated_at = excluded.updated_at`,
  )
    .bind(orgId, nowIso, scheduledIso, userId, nowIso)
    .run();
}

describe("v10 privacy org deletion & room purge FK integrity", () => {
  it("covers every v9_*/v10_* table across purgeDeletedRooms and executeOrgDeletion with zero FK errors", async () => {
    const schemaTables = (
      await env.DB.prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'v9_%' OR name LIKE 'v10_%') ORDER BY name`,
      ).all<{ name: string }>()
    ).results.map((r) => r.name);
    const catalogTables = [
      ...DELETABLE_V9_V10_TABLES,
      ...PRESERVED_OR_UPDATED_V9_V10_TABLES,
    ].sort();
    expect(catalogTables).toEqual(schemaTables);
    expect(schemaTables.length).toBe(49);

    const { org, store } = await createStudio("v10-fk-target");
    const { org: otherOrg } = await createStudio("v10-fk-other");
    const orgId = org.id;
    const userId = org.createdByUserId;
    const employeeId = (await hire(store, orgId, "v10-fk-agent")).id;
    const deptId = uid("dept");
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const futureIso = new Date(nowMs + 86_400_000).toISOString();

    await env.DB.prepare(
      `INSERT INTO departments (id, org_id, name, created_at) VALUES (?, ?, 'Engineering', ?)`,
    )
      .bind(deptId, orgId, nowIso)
      .run();

    const primaryRoom = (await store.createRoom(orgId, { name: "primary", departmentId: deptId }))
      .id;
    const branchRoom = (await store.createRoom(orgId, { name: "branch", departmentId: deptId })).id;
    const siblingRoom = (await store.createRoom(orgId, { name: "sibling", departmentId: deptId }))
      .id;
    const siblingBranchRoom = (
      await store.createRoom(orgId, { name: "sibling-branch", departmentId: deptId })
    ).id;

    // Seed an unrelated tenant row to verify strict tenant isolation during org deletion.
    await env.DB.prepare(
      `INSERT INTO v10_siem_stream_sinks (
         id, org_id, name, provider, endpoint_url, signing_secret_enc, created_by, created_at, updated_at
       ) VALUES (?, ?, 'Other Sink', 'generic_ocsf', 'https://other.example.invalid', 'enc:other', ?, ?, ?)`,
    )
      .bind(uid("siem_other"), otherOrg.id, otherOrg.createdByUserId, nowIso, nowIso)
      .run();

    const primaryIds = await seedRoomScopedV9V10({
      orgId,
      userId,
      employeeId,
      deptId,
      roomId: primaryRoom,
      branchRoomId: branchRoom,
      nowIso,
      futureIso,
    });
    const { orgRouterId } = await seedOrgOnlyV9V10({
      orgId,
      userId,
      employeeId,
      deptId,
      nowIso,
      futureIso,
    });

    // Cross-room references targeting primaryRoom's task/artifact/worktree/KG node.
    const crossApprovalId = uid("rap_x");
    const crossChildWorktreeId = uid("wt_x");
    const crossTaskWorktreeId = uid("wt_xt");
    const crossTokenId = uid("ett_xt");
    const crossFinopsId = uid("fin_xt");
    const siblingKgNodeId = uid("kgn_sib");
    const crossKgEdgeId = uid("kge_x");
    const crossKgConflictId = uid("kgc_x");
    const crossKgPinId = uid("kgp_x");
    const oauthClientId = uid("mclient");
    const approvedGrantId = uid("mgrant_app");
    const pendingGrantId = uid("mgrant_pend");
    const consumedGrantId = uid("mgrant_cons");

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO risky_action_approvals (
           id, org_id, room_id, task_id, action_kind, target,
           requested_by_type, requested_by_id, status, expires_at, created_at
         ) VALUES (?, ?, ?, ?, 'delete', 'branch', 'employee', ?, 'approved', ?, ?)`,
      ).bind(crossApprovalId, orgId, primaryRoom, primaryIds.taskId, employeeId, futureIso, nowIso),
      env.DB.prepare(
        `INSERT INTO v9_taint_approval_redemptions (
           approval_id, org_id, room_id, redeemed_kind, target_ref, redeemed_by, redeemed_at
         ) VALUES (?, ?, ?, 'taint_clear', 'cross-room', ?, ?)`,
      ).bind(crossApprovalId, orgId, siblingRoom, userId, nowIso),
      env.DB.prepare(
        `INSERT INTO v9_cloud_worktrees (
           id, org_id, room_id, employee_id, repo_slug, branch_name, command, adapter,
           plan_tier, lease_status, status, exit_code, parent_worktree_id,
           triggered_by_type, triggered_by_id, created_at
         ) VALUES (?, ?, ?, ?, 'org/repo', 'sib', 'echo ok', 'mock', 'team', 'not_required', 'completed', 0, ?, 'human', ?, ?)`,
      ).bind(
        crossChildWorktreeId,
        orgId,
        siblingRoom,
        employeeId,
        primaryIds.parentWorktreeId,
        userId,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO v9_cloud_worktrees (
           id, org_id, room_id, task_id, employee_id, repo_slug, branch_name, command, adapter,
           plan_tier, lease_status, status, exit_code, triggered_by_type, triggered_by_id, created_at
         ) VALUES (?, ?, ?, ?, ?, 'org/repo', 'sib-t', 'echo ok', 'mock', 'team', 'not_required', 'completed', 0, 'human', ?, ?)`,
      ).bind(
        crossTaskWorktreeId,
        orgId,
        siblingRoom,
        primaryIds.taskId,
        employeeId,
        userId,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO v9_ephemeral_task_tokens (
           id, org_id, room_id, task_id, employee_id, issued_by_user_id,
           token_sha256, dpop_jkt, attenuated_scopes_json, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'jkt_x', '["task.read"]', ?, ?)`,
      ).bind(
        crossTokenId,
        orgId,
        siblingRoom,
        primaryIds.taskId,
        employeeId,
        userId,
        uid("xtok"),
        futureIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO v9_finops_microcent_ledger (
           id, org_id, room_id, task_id, employee_id, provider,
           requested_model, routed_model, attestation_kind, created_at
         ) VALUES (?, ?, ?, ?, ?, 'openai', 'gpt-4o', 'gpt-4o', 'gateway_verified', ?)`,
      ).bind(crossFinopsId, orgId, siblingRoom, primaryIds.taskId, employeeId, nowIso),
      env.DB.prepare(
        `INSERT INTO v10_kg_nodes (
           id, org_id, room_id, kind, key_slug, title, content, valid_from,
           created_by_type, created_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'fact', 'sib-fact', 'Sib', 'Body', ?, 'human', ?, ?, ?)`,
      ).bind(siblingKgNodeId, orgId, siblingRoom, nowIso, userId, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO v10_kg_edges (
           id, org_id, src_node_id, predicate, dst_node_id, valid_from, created_by, created_at
         ) VALUES (?, ?, ?, 'derived_from', ?, ?, ?, ?)`,
      ).bind(crossKgEdgeId, orgId, siblingKgNodeId, primaryIds.kgNodeId, nowIso, userId, nowIso),
      env.DB.prepare(
        `INSERT INTO v10_kg_conflicts (
           id, org_id, room_id, existing_node_id, challenger_node_id, conflict_kind, reason, created_at
         ) VALUES (?, ?, ?, ?, ?, 'polarity_inversion', 'Cross', ?)`,
      ).bind(crossKgConflictId, orgId, siblingRoom, siblingKgNodeId, primaryIds.kgNodeId, nowIso),
      env.DB.prepare(
        `INSERT INTO v10_kg_provenance_pins (
           id, org_id, node_id, room_id, pin_digest_sha256, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(crossKgPinId, orgId, primaryIds.kgNodeId, siblingRoom, HASH_B, nowIso),
      env.DB.prepare(
        `INSERT INTO mcp_oauth_clients (client_id, client_name, created_at) VALUES (?, 'Test Client', ?)`,
      ).bind(oauthClientId, nowIso),
      env.DB.prepare(
        `INSERT INTO mcp_oauth_grants (
           id, grant_kind, client_id, org_id, code_hash, status, expires_at, created_at, target_room_id
         ) VALUES (?, 'auth_code', ?, ?, ?, 'approved', ?, ?, ?)`,
      ).bind(approvedGrantId, oauthClientId, orgId, uid("ch"), futureIso, nowIso, primaryRoom),
      // Pending pre-consent grant with org_id IS NULL still referencing target_room_id.
      env.DB.prepare(
        `INSERT INTO mcp_oauth_grants (
           id, grant_kind, client_id, org_id, code_hash, status, expires_at, created_at, target_room_id
         ) VALUES (?, 'auth_code', ?, NULL, ?, 'pending', ?, ?, ?)`,
      ).bind(pendingGrantId, oauthClientId, uid("ch"), futureIso, nowIso, primaryRoom),
      env.DB.prepare(
        `INSERT INTO mcp_oauth_grants (
           id, grant_kind, client_id, org_id, code_hash, status, expires_at, created_at, target_room_id
         ) VALUES (?, 'auth_code', ?, ?, ?, 'consumed', ?, ?, ?)`,
      ).bind(consumedGrantId, oauthClientId, orgId, uid("ch"), futureIso, nowIso, primaryRoom),
    ]);

    // R2 objects for primaryRoom (deleted on room purge) and siblingRoom (preserved until org deletion).
    const primaryCollabKey = `w3-collab/${orgId}/${primaryRoom}/doc_1/v1.yjs.gz`;
    const primaryMediaKey = `w3-media/${orgId}/${primaryRoom}/art_1/blob.bin`;
    const siblingCollabKey = `w3-collab/${orgId}/${siblingRoom}/doc_2/v1.yjs.gz`;
    const siblingMediaKey = `w3-media/${orgId}/${siblingRoom}/art_2/blob.bin`;
    const wormKey = `audit-worm/${orgId}/sth-1.json`;
    const otherCollabKey = `w3-collab/${otherOrg.id}/room_keep/doc_1/v1.yjs.gz`;
    await Promise.all([
      env.ARTIFACTS.put(primaryCollabKey, "collab-primary"),
      env.ARTIFACTS.put(primaryMediaKey, "media-primary"),
      env.ARTIFACTS.put(siblingCollabKey, "collab-sibling"),
      env.ARTIFACTS.put(siblingMediaKey, "media-sibling"),
      env.ARTIFACTS.put(wormKey, '{"sth":"worm"}'),
      env.ARTIFACTS.put(otherCollabKey, "collab-other"),
    ]);

    // Confirm all 49 v9_*/v10_* tables are populated before purgeDeletedRooms.
    for (const table of schemaTables) {
      expect(await countRows(table, orgId), `pre-purge ${table}`).toBeGreaterThanOrEqual(1);
    }

    // 1. Purge primaryRoom.
    await env.DB.prepare(
      `UPDATE rooms SET status = 'archived', deleted_at_ms = ? WHERE org_id = ? AND id = ?`,
    )
      .bind(nowMs - RETENTION_MS, orgId, primaryRoom)
      .run();

    expect(await purgeDeletedRooms(env, nowMs)).toBe(1);
    await assertForeignKeysClean();

    expect(
      await env.DB.prepare(`SELECT 1 FROM rooms WHERE id = ?`).bind(primaryRoom).first(),
    ).toBeNull();
    for (const table of ROOM_SCOPED_V9_V10_TABLES) {
      expect(await countRows(table, orgId, primaryRoom), `post-purge ${table}`).toBe(0);
    }
    expect(await countRows("v10_room_branches", orgId)).toBe(0);

    // Cross-room sibling worktree stayed intact with parent_worktree_id cleared; task-linked rows deleted.
    expect(
      await env.DB.prepare(`SELECT parent_worktree_id FROM v9_cloud_worktrees WHERE id = ?`)
        .bind(crossChildWorktreeId)
        .first<{ parent_worktree_id: string | null }>(),
    ).toEqual({ parent_worktree_id: null });
    for (const [table, id] of [
      ["v9_cloud_worktrees", crossTaskWorktreeId],
      ["v9_ephemeral_task_tokens", crossTokenId],
      ["v9_finops_microcent_ledger", crossFinopsId],
      ["v10_kg_edges", crossKgEdgeId],
      ["v10_kg_conflicts", crossKgConflictId],
      ["v10_kg_provenance_pins", crossKgPinId],
    ] as const) {
      expect(
        await env.DB.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).bind(id).first(),
        `cross-room ${table}`,
      ).toBeNull();
    }

    expect(
      await env.DB.prepare(`SELECT 1 FROM v9_taint_approval_redemptions WHERE approval_id = ?`)
        .bind(crossApprovalId)
        .first(),
      "cross-room v9_taint_approval_redemptions",
    ).toBeNull();
    // OAuth grants had target_room_id nulled; active/pending grants were denied, consumed stayed consumed.
    expect(
      await env.DB.prepare(`SELECT status, target_room_id FROM mcp_oauth_grants WHERE id = ?`)
        .bind(approvedGrantId)
        .first(),
    ).toEqual({ status: "denied", target_room_id: null });
    expect(
      await env.DB.prepare(`SELECT status, target_room_id FROM mcp_oauth_grants WHERE id = ?`)
        .bind(pendingGrantId)
        .first(),
    ).toEqual({ status: "denied", target_room_id: null });
    expect(
      await env.DB.prepare(`SELECT status, target_room_id FROM mcp_oauth_grants WHERE id = ?`)
        .bind(consumedGrantId)
        .first(),
    ).toEqual({ status: "consumed", target_room_id: null });

    // Org-wide MCP router survived room purge; room-scoped one was removed (not widened).
    const routersAfterPurge = (
      await env.DB.prepare(`SELECT id, room_id FROM v9_remote_mcp_routers WHERE org_id = ?`)
        .bind(orgId)
        .all<{ id: string; room_id: string | null }>()
    ).results;
    expect(routersAfterPurge).toEqual([{ id: orgRouterId, room_id: null }]);

    // R2 cleanup scoped strictly to primaryRoom.
    expect(await env.ARTIFACTS.head(primaryCollabKey)).toBeNull();
    expect(await env.ARTIFACTS.head(primaryMediaKey)).toBeNull();
    expect(await env.ARTIFACTS.head(siblingCollabKey)).toBeTruthy();
    expect(await env.ARTIFACTS.head(siblingMediaKey)).toBeTruthy();

    // 2. Also verify purging a branch room deletes its v10_room_branches row via branch_room_id.
    const branchParentCheck = await seedRoomScopedV9V10({
      orgId,
      userId,
      employeeId,
      deptId,
      roomId: siblingRoom,
      branchRoomId: siblingBranchRoom,
      nowIso,
      futureIso,
    });
    expect(branchParentCheck.branchId).toBeTruthy();
    await env.DB.prepare(
      `UPDATE rooms SET status = 'archived', deleted_at_ms = ? WHERE org_id = ? AND id = ?`,
    )
      .bind(nowMs - RETENTION_MS, orgId, siblingBranchRoom)
      .run();
    expect(await purgeDeletedRooms(env, nowMs)).toBe(1);
    await assertForeignKeysClean();
    expect(await countRows("v10_room_branches", orgId)).toBe(0);

    // Re-insert a v10_room_branches row pointing to surviving branchRoom so all 49 tables are non-empty for org deletion.
    await env.DB.prepare(
      `INSERT INTO v10_room_branches (
         id, org_id, parent_room_id, branch_room_id, checkpoint_id, name,
         created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'org-del-branch', ?, ?, ?)`,
    )
      .bind(
        uid("br"),
        orgId,
        siblingRoom,
        branchRoom,
        branchParentCheck.checkpointId,
        userId,
        nowIso,
        nowIso,
      )
      .run();

    for (const table of schemaTables) {
      expect(await countRows(table, orgId), `pre-org-delete ${table}`).toBeGreaterThanOrEqual(1);
    }

    // 3. Execute org deletion: blocked before cooling-off, succeeds once elapsed.
    const scheduledMs = nowMs + 7 * 86_400_000;
    await scheduleOrgDeletion(orgId, userId, new Date(scheduledMs).toISOString());

    const early = await executeOrgDeletion(env.DB, orgId, scheduledMs - 1000, env);
    expect(early.ok).toBe(false);
    expect(early.status).toBe(409);
    expect(await countRows("v9_taint_approval_redemptions", orgId)).toBe(1);

    const deleted = await executeOrgDeletion(env.DB, orgId, scheduledMs, env);
    expect(deleted).toEqual({
      ok: true,
      status: 200,
      org_id: orgId,
      deletion_status: "deleted",
      executed_at: new Date(scheduledMs).toISOString(),
      anonymized: true,
    });
    await assertForeignKeysClean();

    for (const table of DELETABLE_V9_V10_TABLES) {
      expect(await countRows(table, orgId), `post-org-delete ${table}`).toBe(0);
    }
    expect(await countRows("risky_action_approvals", orgId)).toBe(0);

    // KMS DEKs are crypto-shredded in place with fail-closed tombstone preserved.
    const dekRow = await env.DB.prepare(
      `SELECT status, wrapped_dek_b64, wrap_iv_b64, shredded_at, shred_receipt_sha256
       FROM v9_org_kms_deks WHERE org_id = ?`,
    )
      .bind(orgId)
      .first<{
        status: string;
        wrapped_dek_b64: string | null;
        wrap_iv_b64: string | null;
        shredded_at: string | null;
        shred_receipt_sha256: string | null;
      }>();
    expect(dekRow).toMatchObject({
      status: "shredded",
      wrapped_dek_b64: null,
      wrap_iv_b64: null,
      shredded_at: new Date(scheduledMs).toISOString(),
    });
    expect(dekRow?.shred_receipt_sha256).toMatch(/^[0-9a-f]{64}$/);

    // Break-glass session revoked; WORM compliance/merkle/immutable audit preserved.
    expect(
      await env.DB.prepare(
        `SELECT status, reason, requested_by_admin, countersigned_by_admin
         FROM v9_admin_break_glass_sessions WHERE org_id = ?`,
      )
        .bind(orgId)
        .first(),
    ).toEqual({
      status: "revoked",
      reason: "[org deleted]",
      requested_by_admin: "[org deleted]",
      countersigned_by_admin: null,
    });
    expect(await countRows("org_immutable_audit_logs", orgId)).toBe(1);
    expect(await countRows("v9_audit_merkle_checkpoints", orgId)).toBe(1);
    expect(await countRows("v10_compliance_evidence_bundles", orgId)).toBe(1);

    // R2 w3-collab & w3-media removed for deleted org; WORM and other tenant preserved.
    expect(await env.ARTIFACTS.head(siblingCollabKey)).toBeNull();
    expect(await env.ARTIFACTS.head(siblingMediaKey)).toBeNull();
    expect(await env.ARTIFACTS.head(wormKey)).toBeTruthy();
    expect(await env.ARTIFACTS.head(otherCollabKey)).toBeTruthy();

    // Unrelated tenant unaffected.
    expect(await countRows("v10_siem_stream_sinks", otherOrg.id)).toBe(1);
  });

  it("keeps deletion cleanup-pending after R2 failure and finalizes only after a successful retry", async () => {
    const { org } = await createStudio("v10-r2-retry");
    const scheduledMs = Date.now() - 1_000;
    const objectKey = `org/${org.id}/retry/evidence.json`;
    await env.ARTIFACTS.put(objectKey, "retry-me");
    await scheduleOrgDeletion(org.id, org.createdByUserId, new Date(scheduledMs).toISOString());

    let failList = true;
    const faultyArtifacts = new Proxy(env.ARTIFACTS, {
      get(target, prop) {
        if (prop === "list" && failList) {
          return async () => {
            throw new Error("simulated R2 list failure");
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const failed = await executeOrgDeletion(env.DB, org.id, scheduledMs, {
      ...env,
      ARTIFACTS: faultyArtifacts,
    } as Env);

    expect(failed).toMatchObject({
      ok: false,
      status: 503,
      code: "CLEANUP_FAILED",
      deletion_status: "deletion_cleanup_pending",
    });
    expect(
      await env.DB.prepare(`SELECT deletion_status FROM organizations WHERE id = ?`)
        .bind(org.id)
        .first(),
    ).toEqual({ deletion_status: "deletion_cleanup_pending" });
    expect(
      await env.DB.prepare(
        `SELECT deletion_scheduled_for FROM org_privacy_policies WHERE org_id = ?`,
      )
        .bind(org.id)
        .first(),
    ).toEqual({ deletion_scheduled_for: new Date(scheduledMs).toISOString() });
    expect(await env.ARTIFACTS.head(objectKey)).toBeTruthy();

    failList = false;
    const retrySweep = await runW1PrivacyLifecycleSweep(
      { ...env, W1_PRIVACY_LIFECYCLE_ENABLED: "1" } as Env,
      scheduledMs + 1,
    );
    expect(retrySweep.deleted_orgs).toBe(1);
    expect(await env.ARTIFACTS.head(objectKey)).toBeNull();
    expect(
      await env.DB.prepare(
        `SELECT deletion_scheduled_for FROM org_privacy_policies WHERE org_id = ?`,
      )
        .bind(org.id)
        .first(),
    ).toEqual({ deletion_scheduled_for: null });
  });

  it("continues processing remaining orgs, export expiration, and retention pruning when one org throws", async () => {
    const { org: badOrg } = await createStudio("v10-sweep-bad");
    const { org: goodOrg } = await createStudio("v10-sweep-good");
    const { org: exportOrg } = await createStudio("v10-sweep-export");
    const nowMs = Date.now();
    const sweepMs = nowMs + 8 * 86_400_000;
    const nowIso = new Date(nowMs).toISOString();

    // Schedule badOrg earlier than goodOrg so it is processed first.
    await scheduleOrgDeletion(
      badOrg.id,
      badOrg.createdByUserId,
      new Date(nowMs + 7 * 86_400_000).toISOString(),
    );
    await scheduleOrgDeletion(
      goodOrg.id,
      goodOrg.createdByUserId,
      new Date(nowMs + 7 * 86_400_000 + 60_000).toISOString(),
    );

    const exportId = uid("exp");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO org_data_exports (
           id, org_id, requested_by_user_id, format, status, manifest_json, sha256, created_at, expires_at
         ) VALUES (?, ?, ?, 'json', 'ready', '{}', ?, ?, ?)`,
      ).bind(exportId, exportOrg.id, exportOrg.createdByUserId, HASH_A, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO rate_limit_events (window_key, scope_type, scope_id, hits, blocked_hits, updated_at)
         VALUES ('2020-01-01T00:00', 'org', ?, 1, 0, ?)`,
      ).bind(goodOrg.id, new Date(nowMs - 48 * 3_600_000).toISOString()),
    ]);

    let failedOnce = false;
    const faultyDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!failedOnce) {
              failedOnce = true;
              throw new Error("simulated org deletion failure");
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const sweepEnv = {
      ...env,
      DB: faultyDb,
      W1_PRIVACY_LIFECYCLE_ENABLED: "1",
    } as Env;

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let result;
    try {
      result = await runW1PrivacyLifecycleSweep(sweepEnv, sweepMs);
      expect(errSpy).toHaveBeenCalledWith(
        JSON.stringify({ event: "org_deletion_failed", orgId: badOrg.id }),
      );
    } finally {
      errSpy.mockRestore();
    }

    expect(result.deleted_orgs).toBe(1);
    expect(result.expired_exports).toBeGreaterThanOrEqual(1);
    expect(result.pruned_rate_limit_events).toBeGreaterThanOrEqual(1);

    expect(
      await env.DB.prepare(`SELECT status FROM organizations WHERE id = ?`).bind(badOrg.id).first(),
    ).toEqual({ status: "active" });
    expect(
      await env.DB.prepare(`SELECT status, name FROM organizations WHERE id = ?`)
        .bind(goodOrg.id)
        .first(),
    ).toEqual({ status: "suspended", name: "[deleted]" });
    expect(
      await env.DB.prepare(`SELECT status FROM org_data_exports WHERE id = ?`)
        .bind(exportId)
        .first(),
    ).toEqual({ status: "expired" });
  });

  it("cleans up or anonymizes 0131 email idempotency, consents, leads, subscriptions, and invoices on org deletion", async () => {
    const { org } = await createStudio("m1-0131-del-target");
    const { org: otherOrg } = await createStudio("m1-0131-del-other");
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const scheduledMs = nowMs + 7 * 86_400_000;
    const outboxId = uid("eml");
    const consentId = uid("ulc");
    const userLevelConsentId = uid("ulc_user");
    const otherConsentId = uid("ulc_other");
    const leadId = uid("lead");
    const subId = uid("sub");
    const invId = uid("inv");
    const otherInvId = uid("inv_other");

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO w8_system_email_outbox (
           id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
           from_domain, subject, body_text, body_html, idempotency_key, created_at
         ) VALUES (?, ?, 'welcome', 'en', ?, 'pending', 'cloudflare', 'mail.kumiro.example', 'Hi', 'Hi', '<p>Hi</p>', 'idem_shared_0131', ?)`,
      ).bind(outboxId, org.id, HASH_A, nowIso),
      env.DB.prepare(
        `INSERT INTO w8_email_idempotency (org_id, idempotency_key, outbox_id, created_at)
         VALUES (?, 'idem_shared_0131', ?, ?)`,
      ).bind(org.id, outboxId, nowIso),
      env.DB.prepare(
        `INSERT INTO w8_email_idempotency (org_id, idempotency_key, outbox_id, created_at)
         VALUES (?, 'idem_shared_0131', ?, ?)`,
      ).bind(otherOrg.id, uid("eml_other"), nowIso),
      env.DB.prepare(
        `INSERT INTO user_legal_consents (id, user_id, org_id, terms_version, privacy_version, source, ip_hash, accepted_at)
         VALUES (?, ?, ?, '2026-12-01', '2026-12-01', 'signup', ?, ?)`,
      ).bind(consentId, org.createdByUserId, org.id, HASH_A, nowIso),
      env.DB.prepare(
        `INSERT INTO user_legal_consents (id, user_id, org_id, terms_version, privacy_version, source, ip_hash, accepted_at)
         VALUES (?, ?, NULL, '2026-12-01', '2026-12-01', 'account', ?, ?)`,
      ).bind(userLevelConsentId, org.createdByUserId, HASH_B, nowIso),
      env.DB.prepare(
        `INSERT INTO user_legal_consents (id, user_id, org_id, terms_version, privacy_version, source, ip_hash, accepted_at)
         VALUES (?, ?, ?, '2026-12-01', '2026-12-01', 'signup', ?, ?)`,
      ).bind(otherConsentId, otherOrg.createdByUserId, otherOrg.id, HASH_A, nowIso),
      env.DB.prepare(
        `INSERT INTO w7_enterprise_leads (
           id, org_id, contact_email_hash, contact_email_enc, contact_name, company_name, requested_seats, status, created_at
         ) VALUES (?, ?, ?, 'enc:v2:placeholder', 'Placeholder Buyer', 'Example Corp', 25, 'new', ?)`,
      ).bind(leadId, org.id, HASH_A, nowIso),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           created_at, updated_at, seats, status, plan_tier, seat_quantity,
           cancel_at_period_end, grace_until, pending_plan_change_json, referred_by_code, trial_used_at
         ) VALUES (?, ?, ?, 'team_monthly', 'active', 'active', ?, ?, 3, 'active', 'team', 3, 1, ?, '{"target":"pro"}', 'REF1', ?)`,
      ).bind(subId, org.createdByUserId, org.id, nowIso, nowIso, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO w7_billing_invoices (
           id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity, amount_cents,
           currency, status, reason, refunded_cents, created_at, updated_at,
           dodo_payment_id, subtotal_cents, tax_cents, total_cents, receipt_url, invoice_pdf_url, line_items_json
         ) VALUES (?, ?, ?, 'team', 'monthly', 3, 6000, 'USD', 'paid', 'subscription', 0, ?, ?, ?, 5500, 500, 6000, 'https://receipt.example.invalid/1', 'https://pdf.example.invalid/1', '[{"desc":"Team"}]')`,
      ).bind(invId, org.id, uid("dinv"), nowIso, nowIso, uid("pay")),
      env.DB.prepare(
        `INSERT INTO w7_billing_invoices (
           id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity, amount_cents,
           currency, status, reason, refunded_cents, created_at, updated_at, receipt_url
         ) VALUES (?, ?, ?, 'pro', 'monthly', 1, 800, 'USD', 'paid', 'subscription', 0, ?, ?, 'https://receipt.example.invalid/other')`,
      ).bind(otherInvId, otherOrg.id, uid("dinv"), nowIso, nowIso),
    ]);

    await scheduleOrgDeletion(org.id, org.createdByUserId, new Date(scheduledMs).toISOString());
    const result = await executeOrgDeletion(env.DB, org.id, scheduledMs, {
      ...env,
      ENV: "test",
    } as unknown as Env);
    expect(result.ok).toBe(true);
    await assertForeignKeysClean();

    expect(
      await env.DB.prepare(`SELECT status, name, deletion_status FROM organizations WHERE id = ?`)
        .bind(org.id)
        .first(),
    ).toEqual({ status: "suspended", name: "[deleted]", deletion_status: "deleted" });
    expect(await countRows("w8_system_email_outbox", org.id)).toBe(0);
    expect(await countRows("w8_email_idempotency", org.id)).toBe(0);
    expect(await countRows("w8_email_idempotency", otherOrg.id)).toBe(1);
    expect(await countRows("w7_enterprise_leads", org.id)).toBe(0);
    expect(await countRows("user_legal_consents", org.id)).toBe(0);
    expect(
      await env.DB.prepare(
        `SELECT user_id, org_id, ip_hash, terms_version FROM user_legal_consents WHERE id = ?`,
      )
        .bind(consentId)
        .first(),
    ).toEqual({
      user_id: org.createdByUserId,
      org_id: null,
      ip_hash: null,
      terms_version: "2026-12-01",
    });
    expect(
      await env.DB.prepare(`SELECT ip_hash FROM user_legal_consents WHERE id = ?`)
        .bind(userLevelConsentId)
        .first(),
    ).toEqual({ ip_hash: HASH_B });
    expect(
      await env.DB.prepare(`SELECT org_id, ip_hash FROM user_legal_consents WHERE id = ?`)
        .bind(otherConsentId)
        .first(),
    ).toEqual({ org_id: otherOrg.id, ip_hash: HASH_A });

    expect(
      await env.DB.prepare(
        `SELECT entitlement_status, status, cancel_at_period_end, grace_until,
                pending_plan_change_json, referred_by_code, trial_used_at
         FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(subId)
        .first(),
    ).toEqual({
      entitlement_status: "revoked",
      status: "canceled",
      cancel_at_period_end: 0,
      grace_until: null,
      pending_plan_change_json: null,
      referred_by_code: null,
      trial_used_at: nowIso,
    });

    expect(
      await env.DB.prepare(
        `SELECT total_cents, tax_cents, receipt_url, invoice_pdf_url, line_items_json
         FROM w7_billing_invoices WHERE id = ?`,
      )
        .bind(invId)
        .first(),
    ).toEqual({
      total_cents: 6000,
      tax_cents: 500,
      receipt_url: null,
      invoice_pdf_url: null,
      line_items_json: null,
    });
    expect(
      await env.DB.prepare(`SELECT receipt_url FROM w7_billing_invoices WHERE id = ?`)
        .bind(otherInvId)
        .first(),
    ).toEqual({ receipt_url: "https://receipt.example.invalid/other" });
  });
});
