import { createId, sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import {
  detectTarjanSccCycles,
  globsPotentiallyOverlap,
  mapAuditEventToOcsfV1_1,
  type AuditLogOcsfInput,
} from "../src/v10-compliance-siem-watchdog";
import { canonicalizeJcs } from "../src/v9-agent-firewall";
import { computeMerkleLeafHashHex, computeMerkleTreeHeadHex } from "../src/v9-dpop-merkle-admin2";
import {
  appendImmutableAuditEvent as appendImmutableAuditEventImpl,
  verifyImmutableAuditChain,
} from "../src/w1-audit-log";
import { verifyWebhookSignature } from "../src/webhooks-route";
import { createStudio, hire, openBrowserSession, organizationStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const TEST_KMS_KEK = "v10-h3b-test-master-kek-material-0123456789abcdef";
const TEST_AUDIT_CHAIN_KEY = "v10-h3-test-audit-chain-key-material";

const appendImmutableAuditEvent = (
  db: D1Database,
  input: Parameters<typeof appendImmutableAuditEventImpl>[1],
) => appendImmutableAuditEventImpl(db, input, { auditChainKey: TEST_AUDIT_CHAIN_KEY });

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin);
}

function v10Env(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    AUDIT_CHAIN_KEY: TEST_AUDIT_CHAIN_KEY,
    KMS_MASTER_KEK: TEST_KMS_KEK,
    WEBHOOK_ENCRYPTION_KEY: TEST_KMS_KEK,
    ...overrides,
  } as Env;
}

async function setupOrgFixture(label: string) {
  const { store, org } = await createStudio(label);
  const orgDo = organizationStub(org.id);
  const ownerSession = await orgDo.issueHumanSession({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    ttlSeconds: 3600,
  });
  if (!ownerSession.token) {
    throw new Error("Failed to issue owner human session");
  }
  const room = await store.createRoom(org.id, {
    name: `${label} Room`,
    departmentId: null,
  });
  return {
    store,
    org,
    room,
    ownerToken: ownerSession.token,
    ownerUserId: org.createdByUserId,
  };
}

async function insertTaskRow(input: {
  orgId: string;
  roomId: string;
  creatorId: string;
  title: string;
  state: string;
  assigneeId?: string | null;
  version?: number;
  createdAt?: string;
  updatedAt?: string;
}): Promise<string> {
  const taskId = createId("task");
  const now = input.createdAt ?? new Date().toISOString();
  const updatedAt = input.updatedAt ?? now;
  await env.DB.prepare(
    `INSERT INTO tasks (
       id, org_id, title, objective, state, creator_type, creator_id,
       assignee_id, room_id, handoff_count, human_review_required,
       pause_reason, version, created_at, updated_at, completion_policy, correlation_id
     ) VALUES (?, ?, ?, ?, ?, 'human', ?, ?, ?, 0, 0, NULL, ?, ?, ?, 'NONE', ?)`,
  )
    .bind(
      taskId,
      input.orgId,
      input.title,
      `Objective for ${input.title}`,
      input.state,
      input.creatorId,
      input.assigneeId ?? null,
      input.roomId,
      input.version ?? 1,
      now,
      updatedAt,
      createId("corr"),
    )
    .run();
  return taskId;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Wave H3-B: Compliance Evidence Exporter, OCSF v1.1 SIEM & Self-Healing Watchdog", () => {
  // --------------------------------------------------------------------------
  // 0. Feature Flag Gating
  // --------------------------------------------------------------------------
  it("returns 404 FEATURE_DISABLED across all H3-B routes when V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED is off", async () => {
    const { org, room, ownerToken } = await setupOrgFixture("H3B FlagOff");
    const offEnv = v10Env({ V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED: "0" });
    const headers = { authorization: `Bearer ${ownerToken}` };

    const checks: Array<[string, string]> = [
      ["GET", `/orgs/${org.id}/compliance/evidence-bundles`],
      ["POST", `/orgs/${org.id}/compliance/evidence-bundles`],
      ["POST", `/orgs/${org.id}/compliance/evidence-bundles/verify`],
      ["GET", `/orgs/${org.id}/enterprise/siem-sinks`],
      ["GET", `/orgs/${org.id}/enterprise/siem-sinks/ocsf-preview`],
      ["POST", `/orgs/${org.id}/enterprise/siem-sinks`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/watchdog/incidents`],
      ["POST", `/orgs/${org.id}/rooms/${room.id}/watchdog/scan`],
    ];

    for (const [method, path] of checks) {
      const res = await worker.fetch(
        new Request(`https://api.example.test${path}`, { method, headers }),
        offEnv,
        ctx,
      );
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("FEATURE_DISABLED");
    }
  });

  // --------------------------------------------------------------------------
  // 1. Cryptographic Compliance Evidence Bundle Exporter
  // --------------------------------------------------------------------------
  it("generates, anchors to R2 WORM, verifies Ed25519+JCS+Merkle proofs, detects 1-byte tamper, and leaks zero DEK material", async () => {
    const { store, org, room, ownerToken, ownerUserId } = await setupOrgFixture("H3B Compliance");
    const emp = await hire(store, org.id, "Compliance Analyst Bot");
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 86_400_000 * 90).toISOString();

    // Seed all 6 cryptographically grounded compliance sections
    await appendImmutableAuditEvent(env.DB, {
      orgId: org.id,
      actorType: "human",
      actorId: ownerUserId,
      category: "auth.login",
      action: "human.login.succeeded",
    });
    await appendImmutableAuditEvent(env.DB, {
      orgId: org.id,
      actorType: "human",
      actorId: ownerUserId,
      category: "role.change",
      action: "room.role.approver",
      targetType: "human",
      targetId: ownerUserId,
    });
    await appendImmutableAuditEvent(env.DB, {
      orgId: org.id,
      actorType: "employee",
      actorId: emp.id,
      category: "task.approval",
      action: "firewall.egress_policy.blocked",
      targetType: "room",
      targetId: room.id,
    });

    // Section 2: ABAC policy + capability sandbox + shadow log
    await env.DB.prepare(
      `INSERT INTO v9_abac_policies (
         id, org_id, scope_tier, name, effect, enforcement_mode, actions_json,
         conditions_json, priority, created_by, created_at, updated_at
       ) VALUES (?, ?, 'org', 'Deny Prod Export', 'FORBID', 'ENFORCE', '["data.export"]', '{}', 10, ?, ?, ?)`,
    )
      .bind(`abp_${crypto.randomUUID().replaceAll("-", "")}`, org.id, ownerUserId, nowIso, nowIso)
      .run();
    await env.DB.prepare(
      `INSERT INTO v9_agent_capability_sandboxes (
         id, org_id, employee_id, max_data_classification, allowed_mcp_tools_json,
         allowed_repo_path_globs_json, egress_domain_allowlist_json, can_delegate_to_agents,
         max_spend_microcents_per_turn, enforcement_mode, updated_by, created_at, updated_at
       ) VALUES (?, ?, ?, 'confidential', '["search"]', '["src/**"]', '["api.github.com"]', 1, 1000000, 'ENFORCE', ?, ?, ?)`,
    )
      .bind(
        `acs_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        emp.id,
        ownerUserId,
        nowIso,
        nowIso,
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO v9_abac_shadow_logs (
         id, org_id, room_id, actor_type, actor_id, action, matched_policy_id,
         would_decision, reason, created_at
       ) VALUES (?, ?, ?, 'employee', ?, 'data.export', NULL, 'FORBID', 'Shadow test', ?)`,
    )
      .bind(`asl_${crypto.randomUUID().replaceAll("-", "")}`, org.id, room.id, emp.id, nowIso)
      .run();

    // Section 3: KMS v2 DEK with sensitive sentinel values that MUST NEVER leak
    const wrappedDekSentinel = "SUPER_SECRET_WRAPPED_DEK_MATERIAL_DO_NOT_LEAK_999";
    const wrapIvSentinel = "SUPER_SECRET_WRAP_IV_SENTINEL_888";
    await env.DB.prepare(
      `INSERT INTO v9_org_kms_deks (
         id, org_id, dek_version, wrapped_dek_b64, wrap_iv_b64, kek_id,
         status, rotate_due_at, shredded_at, shred_receipt_sha256, created_at
       ) VALUES (?, ?, 1, ?, ?, 'kek_master_v2', 'active', ?, NULL, NULL, ?)`,
    )
      .bind(
        `dek_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        wrappedDekSentinel,
        wrapIvSentinel,
        futureIso,
        nowIso,
      )
      .run();

    // Section 4: WebAuthn hardware step-up policy, active passkey, redeemed receipt
    const credId = `wac_${crypto.randomUUID().replaceAll("-", "")}`;
    const chalId = `wch_${crypto.randomUUID().replaceAll("-", "")}`;
    const rcptId = `war_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO v9_webauthn_stepup_policies (
         org_id, require_for_merge, require_for_risky_approval,
         require_for_critical_spend_cents, rp_id, updated_by, updated_at
       ) VALUES (?, 1, 1, 2500, 'kumiro.ai', ?, ?)`,
    )
      .bind(org.id, ownerUserId, nowIso)
      .run();
    await env.DB.prepare(
      `INSERT INTO v9_webauthn_credentials (
         id, org_id, user_id, credential_id_b64url, public_key_spki_b64, alg,
         sign_count, transports_json, label, status, last_used_at, created_at, revoked_at
       ) VALUES (?, ?, ?, 'cred-test-1', 'c3BraQ==', -7, 1, '["usb"]', 'YubiKey 5', 'active', ?, ?, NULL)`,
    )
      .bind(credId, org.id, ownerUserId, nowIso, nowIso)
      .run();
    await env.DB.prepare(
      `INSERT INTO v9_webauthn_challenges (
         id, org_id, user_id, ceremony, challenge_b64url, rp_id,
         action_scope, target_id, tx_digest_sha256, status, expires_at, consumed_at, created_at
       ) VALUES (?, ?, ?, 'step_up', ?, 'kumiro.ai', 'merge', 'pr_1', ?, 'consumed', ?, ?, ?)`,
    )
      .bind(
        chalId,
        org.id,
        ownerUserId,
        `chal_${crypto.randomUUID()}`,
        "a".repeat(64),
        futureIso,
        nowIso,
        nowIso,
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO v9_webauthn_stepup_receipts (
         id, org_id, user_id, credential_id, challenge_id, action_scope,
         target_id, tx_digest_sha256, receipt_token_sha256, status,
         expires_at, redeemed_at, created_at
       ) VALUES (?, ?, ?, ?, ?, 'merge', 'pr_1', ?, ?, 'redeemed', ?, ?, ?)`,
    )
      .bind(
        rcptId,
        org.id,
        ownerUserId,
        credId,
        chalId,
        "a".repeat(64),
        await sha256Hex(`tok_${rcptId}`),
        futureIso,
        nowIso,
        nowIso,
      )
      .run();

    // Section 5: Firewall tool pins, taint marks, egress policies, DLP public replay
    await env.DB.prepare(
      `INSERT INTO v9_mcp_tool_pins (
         id, org_id, room_id, source_kind, source_id, tool_name, schema_jcs_sha256,
         pinned_schema_json, pinned_by, status, last_verified_at, created_at, updated_at
       ) VALUES (?, ?, ?, 'remote_mcp', 'src_1', 'deploy_prod', ?, '{}', ?, 'active', ?, ?, ?)`,
    )
      .bind(
        `mtp_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        "b".repeat(64),
        ownerUserId,
        nowIso,
        nowIso,
        nowIso,
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO v9_context_taint_marks (
         id, org_id, room_id, employee_id, source_kind, source_ref, severity,
         status, expires_at, created_at
       ) VALUES (?, ?, ?, ?, 'inbound_webhook', 'wh_1', 'high_risk', 'active', ?, ?)`,
    )
      .bind(
        `ctm_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        emp.id,
        futureIso,
        nowIso,
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO v9_agent_egress_policies (
         id, org_id, employee_id, mode, allowed_domains_json, require_ip_pinning,
         updated_by, created_at, updated_at
       ) VALUES (?, ?, ?, 'allowlist', '["api.github.com"]', 1, ?, ?, ?)`,
    )
      .bind(
        `aep_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        emp.id,
        ownerUserId,
        nowIso,
        nowIso,
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO v9_public_room_replays (
         id, slug, org_id, room_id, title, dlp_scrubbed, merkle_root_sha256,
         published_by, verified_at, created_at
       ) VALUES (?, ?, ?, ?, 'Clean Replay', 1, ?, ?, ?, ?)`,
    )
      .bind(
        `rpl_${crypto.randomUUID().replaceAll("-", "")}`,
        `clean-replay-${crypto.randomUUID().slice(0, 8)}`,
        org.id,
        room.id,
        "c".repeat(64),
        ownerUserId,
        nowIso,
        nowIso,
      )
      .run();

    // Section 6: Rubric eval suites & runs
    const suiteId = `res_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO v9_rubric_eval_suites (
         id, org_id, room_id, rubric_name, threshold, judge_model,
         criteria_json, enforce_gate, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, 'Release Safety Gate', 85, 'rubric-judge-v2', '[]', 1, ?, ?, ?)`,
    )
      .bind(suiteId, org.id, room.id, ownerUserId, nowIso, nowIso)
      .run();
    await env.DB.prepare(
      `INSERT INTO v9_rubric_eval_runs (
         id, org_id, room_id, suite_id, rubric_name, score, threshold,
         passed, judge_model, target_ref, rationale, details_json, evaluated_at
       ) VALUES (?, ?, ?, ?, 'Release Safety Gate', 94, 85, 1, 'rubric-judge-v2', 'art_1', 'Strong', '{}', ?)`,
    )
      .bind(`rer_${crypto.randomUUID().replaceAll("-", "")}`, org.id, room.id, suiteId, nowIso)
      .run();
    await env.DB.prepare(
      `INSERT INTO v9_rubric_eval_runs (
         id, org_id, room_id, suite_id, rubric_name, score, threshold,
         passed, judge_model, target_ref, rationale, details_json, evaluated_at
       ) VALUES (?, ?, ?, ?, 'Release Safety Gate', 76, 85, 0, 'rubric-judge-v2', 'art_2', 'Needs fix', '{}', ?)`,
    )
      .bind(`rer_${crypto.randomUUID().replaceAll("-", "")}`, org.id, room.id, suiteId, nowIso)
      .run();

    // Generate configured Ed25519 signing key to test key pinning as well
    const edPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pkcs8B64 = bytesToBase64(
      new Uint8Array((await crypto.subtle.exportKey("pkcs8", edPair.privateKey)) as ArrayBuffer),
    );
    const activeEnv = v10Env({ MERKLE_SIGNING_KEY_PKCS8_B64: pkcs8B64 });

    // Prod fail-closed check when MERKLE_SIGNING_KEY_PKCS8_B64 is unset
    const prodFailRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ framework: "all", window_days: 30, format: "both" }),
      }),
      v10Env({ ENVIRONMENT: "production", MERKLE_SIGNING_KEY_PKCS8_B64: "" }),
      ctx,
    );
    expect(prodFailRes.status).toBe(503);

    // Generate bundle (201)
    const genRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ framework: "all", window_days: 30, format: "both" }),
      }),
      activeEnv,
      ctx,
    );
    expect(genRes.status).toBe(201);
    const genBody = (await genRes.json()) as {
      bundle: {
        id: string;
        bundle_jcs_sha256: string;
        merkle_root_sha256: string;
        abac_digest_sha256: string;
        ed25519_pub_b64: string;
        bundle_sig_b64: string;
        r2_worm_key: string | null;
      };
      payload_json: Record<string, unknown>;
      markdown_report: string;
    };

    expect(genBody.bundle.id).toMatch(/^ceb_[0-9a-f]{32}$/);
    expect(genBody.bundle.r2_worm_key).toBe(
      `compliance-worm/${org.id}/bundle-${genBody.bundle.id}.json`,
    );
    expect(genBody.markdown_report).toContain("Kumiro Cryptographic Compliance Evidence Report");

    // Verify ZERO DEK key material leaked anywhere in response or R2 WORM copy
    const fullSerialized = JSON.stringify(genBody);
    expect(fullSerialized).not.toContain("wrapped_dek_b64");
    expect(fullSerialized).not.toContain("wrap_iv_b64");
    expect(fullSerialized).not.toContain(wrappedDekSentinel);
    expect(fullSerialized).not.toContain(wrapIvSentinel);

    const r2Obj = await env.ARTIFACTS.get(genBody.bundle.r2_worm_key!);
    expect(r2Obj).not.toBeNull();
    const r2Text = await r2Obj!.text();
    expect(r2Text).not.toContain(wrappedDekSentinel);
    expect(r2Text).toContain(genBody.bundle.bundle_jcs_sha256);

    // Check aggregated metrics across all 6 sections
    const sections = genBody.payload_json.sections as Record<string, Record<string, unknown>>;
    expect(sections.audit_merkle_transparency?.chain_valid).toBe(true);
    expect(sections.audit_merkle_transparency?.tree_size).toBe(3);
    expect(
      (sections.audit_merkle_transparency?.inclusion_proofs as Array<Record<string, unknown>>)
        .length,
    ).toBe(3);
    expect(sections.abac_and_capability_sandboxes?.policies_total).toBe(1);
    expect(sections.abac_and_capability_sandboxes?.sandboxes_total).toBe(1);
    expect(sections.abac_and_capability_sandboxes?.shadow_logs_in_window).toBe(1);
    expect(sections.kms_v2_dek_lifecycle?.active_dek_version).toBe(1);
    expect(sections.hardware_human_oversight?.active_passkeys_count).toBe(1);
    expect(sections.hardware_human_oversight?.redeemed_stepup_receipts_total).toBe(1);
    expect(
      (sections.zero_trust_firewall_taint_dlp?.public_room_replays as Record<string, unknown>)
        ?.dlp_scrubbed_invariant_holds,
    ).toBe(true);
    expect(sections.rubric_eval_gate_accuracy?.suites_total).toBe(1);
    expect(sections.rubric_eval_gate_accuracy?.pass_rate_pct).toBe(50);
    expect(sections.rubric_eval_gate_accuracy?.mean_score).toBe(85);

    // Verify immutable audit log appended & chain still valid
    const chainAfter = await verifyImmutableAuditChain(env.DB, org.id, {
      auditChainKey: TEST_AUDIT_CHAIN_KEY,
    });
    expect(chainAfter.valid).toBe(true);
    expect(chainAfter.count).toBe(4);

    // List and GET single bundle
    const listRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { bundles: Array<{ id: string }> };
    expect(listBody.bundles.some((b) => b.id === genBody.bundle.id)).toBe(true);

    const getRes = await worker.fetch(
      new Request(
        `https://api.example.test/orgs/${org.id}/compliance/evidence-bundles/${genBody.bundle.id}`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(getRes.status).toBe(200);

    // Stateless cryptographic verify -> verified: true
    const verifyOkRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          payload_json: genBody.payload_json,
          bundle_jcs_sha256: genBody.bundle.bundle_jcs_sha256,
          ed25519_pub_b64: genBody.bundle.ed25519_pub_b64,
          bundle_sig_b64: genBody.bundle.bundle_sig_b64,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(verifyOkRes.status).toBe(200);
    const verifyOk = (await verifyOkRes.json()) as {
      verified: boolean;
      bundle_jcs_sha256: string;
      checks: Record<string, boolean>;
    };
    expect(verifyOk.verified).toBe(true);
    expect(verifyOk.bundle_jcs_sha256).toBe(genBody.bundle.bundle_jcs_sha256);
    expect(verifyOk.checks).toEqual({
      jcs_sha256_valid: true,
      ed25519_signature_valid: true,
      key_pinned_valid: true,
      merkle_proofs_valid: true,
      org_match: true,
      no_dek_material_leaked: true,
    });

    // 1-byte tamper detection -> verified: false
    const tamperedPayload = JSON.parse(JSON.stringify(genBody.payload_json)) as Record<
      string,
      unknown
    >;
    tamperedPayload.window_days = 31;
    const verifyTamperRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          payload_json: tamperedPayload,
          bundle_jcs_sha256: genBody.bundle.bundle_jcs_sha256,
          ed25519_pub_b64: genBody.bundle.ed25519_pub_b64,
          bundle_sig_b64: genBody.bundle.bundle_sig_b64,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(verifyTamperRes.status).toBe(200);
    const verifyTamper = (await verifyTamperRes.json()) as {
      verified: boolean;
      checks: Record<string, boolean>;
    };
    expect(verifyTamper.verified).toBe(false);
    expect(verifyTamper.checks.jcs_sha256_valid).toBe(false);
    expect(verifyTamper.checks.ed25519_signature_valid).toBe(false);

    // Rate limit enforcement: 6/min per org (already used 2 calls above -> calls 3..6 succeed, 7th returns 429)
    for (let i = 0; i < 4; i += 1) {
      const r = await worker.fetch(
        new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ framework: "soc2_type2", window_days: 7 }),
        }),
        activeEnv,
        ctx,
      );
      expect(r.status).toBe(201);
    }
    const rateLimitedRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ framework: "iso_42001", window_days: 7 }),
      }),
      activeEnv,
      ctx,
    );
    expect(rateLimitedRes.status).toBe(429);
  });

  // --------------------------------------------------------------------------
  // 2. OCSF v1.1 Mapping + SIEM Sinks (KMS v2, IP-Pinned Flush, R2 WORM, Circuit Open)
  // --------------------------------------------------------------------------
  it("maps every audit category into OCSF v1.1 (3001, 3002, 3003, 6003, 2006) with chain integrity metadata", () => {
    const base: Omit<AuditLogOcsfInput, "category" | "action" | "seq"> = {
      id: "evt_00000000000000000000000000000001",
      org_id: "org_00000000000000000000000000000001",
      prev_hash: "0".repeat(64),
      entry_hash: "f".repeat(64),
      actor_type: "human",
      actor_id: "usr_00000000000000000000000000000001",
      target_type: "room",
      target_id: "room_00000000000000000000000000000001",
      metadata_json: '{"detail":"ok"}',
      ip_hash: "abc123",
      created_at: "2026-12-16T20:00:00.000Z",
    };

    const cases: Array<{
      category: string;
      action: string;
      classUid: number;
      categoryUid: number;
    }> = [
      { category: "auth.login", action: "human.login", classUid: 3002, categoryUid: 3 },
      { category: "role.change", action: "room.role.admin", classUid: 3001, categoryUid: 3 },
      { category: "token.issue", action: "gateway.token.issue", classUid: 3003, categoryUid: 3 },
      { category: "token.revoke", action: "gateway.token.revoke", classUid: 3003, categoryUid: 3 },
      { category: "token.rotate", action: "gateway.token.rotate", classUid: 3003, categoryUid: 3 },
      {
        category: "task.approval",
        action: "firewall.egress.blocked",
        classUid: 2006,
        categoryUid: 2,
      },
      {
        category: "task.approval",
        action: "v9.firewall.tool_pin.drift_blocked",
        classUid: 2006,
        categoryUid: 2,
      },
      { category: "data.export", action: "taint.marked", classUid: 2006, categoryUid: 2 },
      { category: "data.export", action: "drift.detected", classUid: 2006, categoryUid: 2 },
      { category: "task.approval", action: "approval.approved", classUid: 6003, categoryUid: 6 },
      {
        category: "data.export",
        action: "compliance.evidence_bundle.generated",
        classUid: 6003,
        categoryUid: 6,
      },
      {
        category: "privacy.delete",
        action: "org.delete.requested",
        classUid: 6003,
        categoryUid: 6,
      },
      { category: "billing.event", action: "plan.upgraded", classUid: 6003, categoryUid: 6 },
    ];

    cases.forEach((tc, idx) => {
      const mapped = mapAuditEventToOcsfV1_1({
        ...base,
        seq: idx + 1,
        category: tc.category,
        action: tc.action,
      });
      expect(mapped.version).toBe("1.1.0");
      expect(mapped.metadata.version).toBe("1.1.0");
      expect(mapped.class_uid).toBe(tc.classUid);
      expect(mapped.category_uid).toBe(tc.categoryUid);
      expect(mapped.unmapped.kumiro_audit.seq).toBe(idx + 1);
      expect(mapped.unmapped.kumiro_audit.prev_hash).toBe(base.prev_hash);
      expect(mapped.unmapped.kumiro_audit.entry_hash).toBe(base.entry_hash);
    });
  });

  it("encrypts SIEM secrets with KMS v2, flushes via IP-pinned signed HTTP & R2 WORM, trips circuit_open at 5 failures, and fails closed 410 on shred", async () => {
    const { org, ownerToken, ownerUserId } = await setupOrgFixture("H3B SIEM");
    const activeEnv = v10Env();

    // Seed audit events across multiple categories
    await appendImmutableAuditEvent(env.DB, {
      orgId: org.id,
      actorType: "human",
      actorId: ownerUserId,
      category: "auth.login",
      action: "human.login",
    });
    await appendImmutableAuditEvent(env.DB, {
      orgId: org.id,
      actorType: "human",
      actorId: ownerUserId,
      category: "role.change",
      action: "org.role.updated",
    });

    // Preview OCSF without advancing cursors
    const previewRes = await worker.fetch(
      new Request(
        `https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/ocsf-preview?since_seq=0&limit=50`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as {
      ocsf_version: string;
      events: Array<{ class_uid: number }>;
    };
    expect(previewBody.ocsf_version).toBe("1.1.0");
    expect(previewBody.events.length).toBe(2);
    expect(previewBody.events[0]?.class_uid).toBe(3002);
    expect(previewBody.events[1]?.class_uid).toBe(3001);

    // Mock DoH + SIEM HTTP endpoint
    const siemHost = "siem-collector.example.com";
    const siemUrl = `https://${siemHost}/ocsf/ingest`;
    const capturedRequests: Array<{
      url: string;
      headers: Record<string, string>;
      body: string;
      redirect?: string;
    }> = [];
    let upstreamStatus = 200;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        if (url.includes("private.internal")) {
          return Response.json({ Answer: [{ type: 1, data: "169.254.169.254" }] });
        }
        if (url.includes("type=A&") || url.endsWith("type=A")) {
          return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
        }
        return Response.json({ Answer: [] });
      }
      if (url === siemUrl) {
        const hdrs: Record<string, string> = {};
        const hObj = new Headers(init?.headers);
        hObj.forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
        capturedRequests.push({
          url,
          headers: hdrs,
          body: typeof init?.body === "string" ? init.body : "",
          redirect: init?.redirect,
        });
        return new Response(upstreamStatus === 200 ? '{"ok":true}' : "upstream error", {
          status: upstreamStatus,
        });
      }
      throw new Error(`Unexpected fetch URL in SIEM test: ${url}`);
    });

    // Reject SSRF private DNS resolution
    const ssrfRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/enterprise/siem-sinks`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Bad SSRF Sink",
          provider: "generic_ocsf",
          endpoint_url: "https://private.internal/ingest",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(ssrfRes.status).toBe(400);

    // Create HTTP SIEM sink with KMS v2 encrypted auth & signing secrets
    const rawAuthSecret = ["dd_api", "secret_value_do_not_expose_123"].join("_");
    const rawSigningSecret = ["siem_hmac", "signing_secret_xyz_987654"].join("_");
    const createHttpRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/enterprise/siem-sinks`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Datadog Production OCSF",
          provider: "datadog",
          endpoint_url: siemUrl,
          auth_header_name: "DD-API-KEY",
          auth_secret: rawAuthSecret,
          signing_secret: rawSigningSecret,
          min_severity_id: 1,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(createHttpRes.status).toBe(201);
    const createdHttp = (await createHttpRes.json()) as {
      sink: { id: string; has_auth_secret: boolean; has_signing_secret: boolean };
    };
    const httpSinkId = createdHttp.sink.id;
    expect(createdHttp.sink.has_auth_secret).toBe(true);
    expect(createdHttp.sink.has_signing_secret).toBe(true);

    // Verify DB stores enc:v2 envelopes and GET NEVER leaks raw or encrypted secrets
    const dbSink = await env.DB.prepare(
      `SELECT auth_secret_enc, signing_secret_enc FROM v10_siem_stream_sinks WHERE id = ?`,
    )
      .bind(httpSinkId)
      .first<{ auth_secret_enc: string; signing_secret_enc: string }>();
    expect(dbSink?.auth_secret_enc).toMatch(new RegExp(`^enc:v2:${org.id}:`));
    expect(dbSink?.signing_secret_enc).toMatch(new RegExp(`^enc:v2:${org.id}:`));

    const listSinksRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/enterprise/siem-sinks`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(listSinksRes.status).toBe(200);
    const listSinksText = await listSinksRes.text();
    expect(listSinksText).not.toContain(rawAuthSecret);
    expect(listSinksText).not.toContain(rawSigningSecret);
    expect(listSinksText).not.toContain("enc:v2:");

    // Flush HTTP sink -> verify HMAC signature, headers, redirect: manual, cursor advancement
    const flushOkRes = await worker.fetch(
      new Request(
        `https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/${httpSinkId}/flush`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(flushOkRes.status).toBe(200);
    const flushOk = (await flushOkRes.json()) as {
      delivered: boolean;
      events_count: number;
      from_seq: number;
      to_seq: number;
      cursor_seq: number;
    };
    expect(flushOk.delivered).toBe(true);
    expect(flushOk.events_count).toBe(3); // 2 seeded + 1 siem.sink.created
    expect(flushOk.cursor_seq).toBe(flushOk.to_seq);
    expect(capturedRequests.length).toBe(1);

    const sentReq = capturedRequests[0]!;
    expect(sentReq.redirect).toBe("manual");
    expect(sentReq.headers["x-kumiro-ocsf-version"]).toBe("1.1.0");
    expect(sentReq.headers["x-kumiro-cursor-range"]).toBe(`${flushOk.from_seq}-${flushOk.to_seq}`);
    expect(sentReq.headers["dd-api-key"]).toBe(rawAuthSecret);
    const sigValid = await verifyWebhookSignature(
      rawSigningSecret,
      sentReq.headers["x-kumiro-signature-256"],
      sentReq.body,
    );
    expect(sigValid).toBe(true);

    // R2 WORM sink creation & NDJSON flush
    const createR2Res = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/enterprise/siem-sinks`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Immutable R2 Archive",
          provider: "r2_worm",
          min_severity_id: 1,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(createR2Res.status).toBe(201);
    const createdR2 = (await createR2Res.json()) as { sink: { id: string } };
    const r2SinkId = createdR2.sink.id;

    const flushR2Res = await worker.fetch(
      new Request(
        `https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/${r2SinkId}/flush`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(flushR2Res.status).toBe(200);
    const flushR2 = (await flushR2Res.json()) as {
      delivered: boolean;
      from_seq: number;
      to_seq: number;
      r2_worm_key: string;
      events_count: number;
    };
    expect(flushR2.delivered).toBe(true);
    expect(flushR2.r2_worm_key).toBe(
      `siem-ocsf/${org.id}/${r2SinkId}/${flushR2.from_seq}-${flushR2.to_seq}.ndjson`,
    );
    const ndjsonObj = await env.ARTIFACTS.get(flushR2.r2_worm_key);
    expect(ndjsonObj).not.toBeNull();
    const ndjsonLines = (await ndjsonObj!.text()).trim().split("\n");
    expect(ndjsonLines.length).toBe(flushR2.events_count);
    expect((JSON.parse(ndjsonLines[0]!) as { version: string }).version).toBe("1.1.0");

    // 5 consecutive HTTP failures -> circuit_open + scrubbed dead-letter with ZERO secrets
    await appendImmutableAuditEvent(env.DB, {
      orgId: org.id,
      actorType: "human",
      actorId: ownerUserId,
      category: "token.revoke",
      action: "gateway.token.revoked",
    });
    upstreamStatus = 500;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const failRes = await worker.fetch(
        new Request(
          `https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/${httpSinkId}/flush`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${ownerToken}` },
          },
        ),
        activeEnv,
        ctx,
      );
      expect(failRes.status).toBe(502);
      const failBody = (await failRes.json()) as {
        delivered: boolean;
        consecutive_failures: number;
        sink_status: string;
      };
      expect(failBody.delivered).toBe(false);
      expect(failBody.consecutive_failures).toBe(attempt);
      expect(failBody.sink_status).toBe(attempt < 5 ? "active" : "circuit_open");
    }

    // 6th flush fails closed 409 SIEM_CIRCUIT_OPEN without calling upstream
    const callsBeforeBlocked = capturedRequests.length;
    const blockedRes = await worker.fetch(
      new Request(
        `https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/${httpSinkId}/flush`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(blockedRes.status).toBe(409);
    const blockedBody = (await blockedRes.json()) as { error: { code: string } };
    expect(blockedBody.error.code).toBe("SIEM_CIRCUIT_OPEN");
    expect(capturedRequests.length).toBe(callsBeforeBlocked);

    // Dead-letter rows recorded & contain zero raw secrets
    const dlqRows = await env.DB.prepare(
      `SELECT payload_json, last_error FROM push_delivery_dead_letters WHERE org_id = ? AND target_id = ?`,
    )
      .bind(org.id, httpSinkId)
      .all<{ payload_json: string; last_error: string }>();
    expect((dlqRows.results ?? []).length).toBe(5);
    const dlqText = JSON.stringify(dlqRows.results);
    expect(dlqText).not.toContain(rawAuthSecret);
    expect(dlqText).not.toContain(rawSigningSecret);

    // Reset circuit via PATCH then shred org KMS DEK -> flush MUST fail closed 410!
    const patchRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/${httpSinkId}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "active" }),
      }),
      activeEnv,
      ctx,
    );
    expect(patchRes.status).toBe(200);

    await env.DB.prepare(
      `UPDATE v9_org_kms_deks
       SET status = 'shredded', wrapped_dek_b64 = NULL, wrap_iv_b64 = NULL, shredded_at = ?
       WHERE org_id = ?`,
    )
      .bind(new Date().toISOString(), org.id)
      .run();

    const callsBeforeShred = capturedRequests.length;
    const shredRes = await worker.fetch(
      new Request(
        `https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/${httpSinkId}/flush`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(shredRes.status).toBe(410);
    const shredBody = (await shredRes.json()) as { error: { code: string } };
    expect(shredBody.error.code).toBe("KMS_ORG_CRYPTO_SHREDDED");
    expect(capturedRequests.length).toBe(callsBeforeShred);
  });

  // --------------------------------------------------------------------------
  // 3. Self-Healing Autonomous Watchdog & Chaos Resilience Simulator
  // --------------------------------------------------------------------------
  it("detects SCC cycles deterministically in O(V+E) using Tarjan's algorithm", () => {
    expect(
      detectTarjanSccCycles([
        { from: "a", to: "b" },
        { from: "b", to: "c" },
        { from: "a", to: "c" },
      ]),
    ).toEqual([]);

    expect(
      detectTarjanSccCycles([
        { from: "t1", to: "t2" },
        { from: "t2", to: "t3" },
        { from: "t3", to: "t1" },
        { from: "t0", to: "t1" },
        { from: "t4", to: "t4" },
      ]),
    ).toEqual([["t1", "t2", "t3"], ["t4"]]);
  });

  it("heals DAG cycles, fences expired leases + revokes ephemeral tokens, reassigns orphaned tasks excluding tripped circuit-breaker agents, and keeps dry_run mutation-free", async () => {
    const { store, org } = await createStudio("H3B Watchdog");
    const ownerUserId = org.createdByUserId;
    const activeEnv = v10Env();
    const nowIso = new Date().toISOString();
    const pastIso = new Date(Date.now() - 3_600_000).toISOString();
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();

    // Hire 3 agents BEFORE hydrating OrganizationDO so the authority snapshot includes them:
    // empSuspended (will be suspended), empTripped (circuit breaker tripped), empHealthy (standby)
    const empSuspended = await hire(store, org.id, "Suspended Worker");
    const empTripped = await hire(store, org.id, "Tripped Worker");
    const empHealthy = await hire(store, org.id, "Healthy Standby");
    const room = await store.createRoom(org.id, {
      name: "H3B Watchdog Room",
      departmentId: null,
    });
    for (const emp of [empSuspended, empTripped, empHealthy]) {
      await store.addRoomMember(org.id, room.id, emp.id);
    }

    const orgDo = organizationStub(org.id);
    const ownerSession = await orgDo.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: ownerUserId,
      ttlSeconds: 3600,
    });
    if (!ownerSession.token) {
      throw new Error("Failed to issue owner human session");
    }
    const ownerToken = ownerSession.token;

    const employeeRole = await store.getRoleByCode(org.id, "employee");
    expect(employeeRole).not.toBeNull();
    const roleAssign = await orgDo.assignRole({
      orgId: org.id,
      actorType: "human",
      actorId: ownerUserId,
      employeeId: empHealthy.id,
      roleId: employeeRole!.id,
    });
    expect(roleAssign.decision).toBe("ALLOW");

    // RBAC check: room employee can GET incidents (200) but cannot POST scan (403)
    const empSession = await openBrowserSession(org, empHealthy.id, [
      "room.read",
      "room.message.send",
    ]);
    const empGetRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/rooms/${room.id}/watchdog/incidents`, {
        headers: {
          authorization: `Bearer ${empSession.token}`,
          "x-employee-id": empHealthy.id,
        },
      }),
      activeEnv,
      ctx,
    );
    expect(empGetRes.status).toBe(200);
    const empScanRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/rooms/${room.id}/watchdog/scan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${empSession.token}`,
          "x-employee-id": empHealthy.id,
        },
      }),
      activeEnv,
      ctx,
    );
    expect(empScanRes.status).toBe(403);

    // Suspend empSuspended and trip circuit breaker on empTripped
    await env.DB.prepare(`UPDATE employees SET status = 'suspended' WHERE id = ? AND org_id = ?`)
      .bind(empSuspended.id, org.id)
      .run();
    await env.DB.prepare(
      `INSERT INTO v9_circuit_breaker_trips (
         id, org_id, room_id, employee_id, trip_reason, status, details_json, tripped_at
       ) VALUES (?, ?, ?, ?, 'a2a_ping_pong_6turn', 'tripped', '{}', ?)`,
    )
      .bind(
        `cbt_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        empTripped.id,
        nowIso,
      )
      .run();

    // Seed Fault 1: Orphaned task assigned to suspended employee
    const orphanedTaskId = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Orphaned Task",
      state: "WORKING",
      assigneeId: empSuspended.id,
    });

    // Seed Fault 2: DAG Cycle (cycleTaskA v1 <-> cycleTaskB v4) with active lease on victim cycleTaskB
    const cycleTaskA = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Cycle Node A",
      state: "BLOCKED",
      assigneeId: empHealthy.id,
      version: 1,
    });
    const cycleTaskB = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Cycle Node B",
      state: "BLOCKED",
      assigneeId: empHealthy.id,
      version: 4,
    });
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO task_dependencies (org_id, task_id, depends_on) VALUES (?, ?, ?)`,
      ).bind(org.id, cycleTaskA, cycleTaskB),
      env.DB.prepare(
        `INSERT INTO task_dependencies (org_id, task_id, depends_on) VALUES (?, ?, ?)`,
      ).bind(org.id, cycleTaskB, cycleTaskA),
    ]);
    const cycleLeaseId = createId("lse");
    await env.DB.prepare(
      `INSERT INTO leases (
         id, org_id, room_id, task_id, employee_id, repo, paths_json,
         status, acquired_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, 'kumiro/core', '["apps/api/**"]', 'active', ?, ?)`,
    )
      .bind(cycleLeaseId, org.id, room.id, cycleTaskB, empHealthy.id, nowIso, futureIso)
      .run();

    // Seed Fault 3: Expired lease + 2 active v9_ephemeral_task_tokens bound to zombie agent
    const leasedTaskId = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Expired Lease Task",
      state: "WORKING",
      assigneeId: empHealthy.id,
    });
    const expiredLeaseId = createId("lse");
    await env.DB.prepare(
      `INSERT INTO leases (
         id, org_id, room_id, task_id, employee_id, repo, paths_json,
         status, acquired_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, 'kumiro/web', '["apps/web/**"]', 'active', ?, ?)`,
    )
      .bind(expiredLeaseId, org.id, room.id, leasedTaskId, empHealthy.id, pastIso, pastIso)
      .run();
    const token1Id = `ett_${crypto.randomUUID().replaceAll("-", "")}`;
    const token2Id = `ett_${crypto.randomUUID().replaceAll("-", "")}`;
    for (const [idx, tid] of [token1Id, token2Id].entries()) {
      await env.DB.prepare(
        `INSERT INTO v9_ephemeral_task_tokens (
           id, org_id, room_id, task_id, employee_id, issued_by_user_id,
           token_sha256, dpop_jkt, attenuated_scopes_json, lease_globs_json,
           status, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '["room.read"]', '["apps/web/**"]', 'active', ?, ?)`,
      )
        .bind(
          tid,
          org.id,
          room.id,
          leasedTaskId,
          empHealthy.id,
          ownerUserId,
          await sha256Hex(`token_${idx}_${tid}`),
          `jkt_${idx}`,
          futureIso,
          nowIso,
        )
        .run();
    }

    // Seed Fault 4: Stalled hosted_runner_runs
    const stalledRunId = `run_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO hosted_runner_runs (
         id, org_id, room_id, employee_id, trigger_seq, provider, model,
         status, period_key, created_at
       ) VALUES (?, ?, ?, ?, 1, 'gemini', 'gemini-2.5-pro', 'running', '2026-12', ?)`,
    )
      .bind(stalledRunId, org.id, room.id, empTripped.id, pastIso)
      .run();

    // --- Step A: Chaos Drill Simulator with dry_run: true -> ZERO D1 mutations! ---
    const snapshotBefore = async () => {
      const [tasks, leases, tokens, runs, incidents, audits] = await Promise.all([
        env.DB.prepare(
          `SELECT id, state, assignee_id, version FROM tasks WHERE org_id = ? ORDER BY id`,
        )
          .bind(org.id)
          .all(),
        env.DB.prepare(`SELECT id, status FROM leases WHERE org_id = ? ORDER BY id`)
          .bind(org.id)
          .all(),
        env.DB.prepare(
          `SELECT id, status FROM v9_ephemeral_task_tokens WHERE org_id = ? ORDER BY id`,
        )
          .bind(org.id)
          .all(),
        env.DB.prepare(`SELECT id, status FROM hosted_runner_runs WHERE org_id = ? ORDER BY id`)
          .bind(org.id)
          .all(),
        env.DB.prepare(`SELECT COUNT(*) AS n FROM v10_watchdog_incidents WHERE org_id = ?`)
          .bind(org.id)
          .first<{ n: number }>(),
        env.DB.prepare(`SELECT COUNT(*) AS n FROM org_immutable_audit_logs WHERE org_id = ?`)
          .bind(org.id)
          .first<{ n: number }>(),
      ]);
      return JSON.stringify({
        tasks: tasks.results,
        leases: leases.results,
        tokens: tokens.results,
        runs: runs.results,
        incidents: incidents?.n ?? 0,
        audits: audits?.n ?? 0,
      });
    };

    const beforeDryRun = await snapshotBefore();
    const dryRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/rooms/${room.id}/watchdog/scan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dry_run: true, simulate_fault: "dag_cycle" }),
      }),
      activeEnv,
      ctx,
    );
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as {
      resilience_score: number;
      dry_run: boolean;
      findings: Array<{ incident_kind: string; synthetic: boolean; healed: boolean }>;
      incidents_created: unknown[];
    };
    expect(dryBody.dry_run).toBe(true);
    expect(dryBody.incidents_created).toEqual([]);
    expect(dryBody.resilience_score).toBeLessThan(100);
    expect(dryBody.findings.some((f) => f.synthetic && f.incident_kind === "dag_cycle")).toBe(true);
    expect(dryBody.findings.every((f) => f.healed === false)).toBe(true);

    const afterDryRun = await snapshotBefore();
    expect(afterDryRun).toBe(beforeDryRun);

    // --- Step B: Live Watchdog Self-Heal Scan (dry_run: false) ---
    const liveRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/rooms/${room.id}/watchdog/scan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dry_run: false }),
      }),
      activeEnv,
      ctx,
    );
    expect(liveRes.status).toBe(200);
    const liveBody = (await liveRes.json()) as {
      resilience_score: number;
      dry_run: boolean;
      findings: Array<Record<string, unknown>>;
      incidents_created: Array<{
        id: string;
        incident_kind: string;
        target_id: string;
        reassigned_employee_id: string | null;
        revoked_tokens_count: number;
        receipt_sha256: string;
      }>;
    };
    expect(liveBody.dry_run).toBe(false);
    expect(liveBody.incidents_created.length).toBe(4);
    expect(liveBody.incidents_created.every((i) => /^[0-9a-f]{64}$/.test(i.receipt_sha256))).toBe(
      true,
    );

    // 1. Verify DAG cycle broken: cycleTaskB (higher version=4) paused & its lease released
    const taskBAfter = await env.DB.prepare(`SELECT state, pause_reason FROM tasks WHERE id = ?`)
      .bind(cycleTaskB)
      .first<{ state: string; pause_reason: string | null }>();
    expect(taskBAfter?.state).toBe("PAUSED");
    expect(taskBAfter?.pause_reason).toBe("watchdog_dag_cycle_broken");
    const cycleLeaseAfter = await env.DB.prepare(`SELECT status FROM leases WHERE id = ?`)
      .bind(cycleLeaseId)
      .first<{ status: string }>();
    expect(cycleLeaseAfter?.status).toBe("released");

    // 2. Verify expired lease fenced & BOTH v9_ephemeral_task_tokens revoked
    const expiredLeaseAfter = await env.DB.prepare(`SELECT status FROM leases WHERE id = ?`)
      .bind(expiredLeaseId)
      .first<{ status: string }>();
    expect(expiredLeaseAfter?.status).toBe("expired");
    const revokedTokensAfter = await env.DB.prepare(
      `SELECT status, revoked_at FROM v9_ephemeral_task_tokens WHERE id IN (?, ?)`,
    )
      .bind(token1Id, token2Id)
      .all<{ status: string; revoked_at: string | null }>();
    expect((revokedTokensAfter.results ?? []).length).toBe(2);
    expect(
      (revokedTokensAfter.results ?? []).every(
        (t) => t.status === "revoked" && t.revoked_at !== null,
      ),
    ).toBe(true);
    const leaseIncident = liveBody.incidents_created.find(
      (i) => i.incident_kind === "expired_lease",
    );
    expect(leaseIncident?.revoked_tokens_count).toBe(2);

    // 3. Verify orphaned task reassigned to empHealthy (EXCLUDING empTripped!)
    const orphanAfter = await env.DB.prepare(`SELECT state, assignee_id FROM tasks WHERE id = ?`)
      .bind(orphanedTaskId)
      .first<{ state: string; assignee_id: string | null }>();
    expect(orphanAfter?.state).toBe("QUEUED");
    expect(orphanAfter?.assignee_id).toBe(empHealthy.id);
    const orphanIncident = liveBody.incidents_created.find(
      (i) => i.incident_kind === "orphaned_task",
    );
    expect(orphanIncident?.reassigned_employee_id).toBe(empHealthy.id);

    // 4. Verify stalled hosted_runner_runs failed & fallback chosen excluding empTripped
    const stalledRunAfter = await env.DB.prepare(
      `SELECT status, error_code FROM hosted_runner_runs WHERE id = ?`,
    )
      .bind(stalledRunId)
      .first<{ status: string; error_code: string | null }>();
    expect(stalledRunAfter?.status).toBe("failed");
    expect(stalledRunAfter?.error_code).toBe("WATCHDOG_STUCK_TURN_TIMEOUT");

    // 5. Verify GET /watchdog/incidents lists all 4 persisted incidents & audit event logged
    const incidentsRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/rooms/${room.id}/watchdog/incidents`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(incidentsRes.status).toBe(200);
    const incidentsBody = (await incidentsRes.json()) as { incidents: Array<{ id: string }> };
    expect(incidentsBody.incidents.length).toBe(4);

    const auditRow = await env.DB.prepare(
      `SELECT category, action FROM org_immutable_audit_logs WHERE org_id = ? ORDER BY seq DESC LIMIT 1`,
    )
      .bind(org.id)
      .first<{ category: string; action: string }>();
    expect(auditRow).toEqual({
      category: "task.approval",
      action: "watchdog.self_heal.executed",
    });

    // Second live scan on now-healthy room reports resilience_score = 100 and 0 new incidents
    const cleanScanRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/rooms/${room.id}/watchdog/scan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dry_run: false }),
      }),
      activeEnv,
      ctx,
    );
    expect(cleanScanRes.status).toBe(200);
    const cleanScan = (await cleanScanRes.json()) as {
      resilience_score: number;
      findings: unknown[];
      incidents_created: unknown[];
    };
    expect(cleanScan.resilience_score).toBe(100);
    expect(cleanScan.findings).toEqual([]);
    expect(cleanScan.incidents_created).toEqual([]);
  });

  it("verifies Merkle proof tamper rejection, Ed25519 key-pinning mismatch, failed_parent_stranded escalation, and SIEM sink DELETE", async () => {
    const { store, org, room, ownerToken, ownerUserId } = await setupOrgFixture("H3B EdgeCases");

    await appendImmutableAuditEvent(env.DB, {
      orgId: org.id,
      actorType: "human",
      actorId: ownerUserId,
      category: "privacy.delete",
      action: "gdpr.export.verified",
    });

    // Generate two distinct Ed25519 keys to verify key pinning enforcement
    const keyA = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const keyB = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pkcs8A = bytesToBase64(
      new Uint8Array((await crypto.subtle.exportKey("pkcs8", keyA.privateKey)) as ArrayBuffer),
    );
    const pkcs8B = bytesToBase64(
      new Uint8Array((await crypto.subtle.exportKey("pkcs8", keyB.privateKey)) as ArrayBuffer),
    );

    const envKeyA = v10Env({ MERKLE_SIGNING_KEY_PKCS8_B64: pkcs8A });
    const envKeyB = v10Env({ MERKLE_SIGNING_KEY_PKCS8_B64: pkcs8B });

    const genRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ framework: "eu_ai_act", window_days: 14, format: "json" }),
      }),
      envKeyA,
      ctx,
    );
    expect(genRes.status).toBe(201);
    const genBody = (await genRes.json()) as {
      bundle: {
        bundle_jcs_sha256: string;
        ed25519_pub_b64: string;
        bundle_sig_b64: string;
      };
      payload_json: Record<string, unknown>;
    };

    // Verifying bundle signed by Key A against Env pinned to Key B -> key_pinned_valid: false!
    const mismatchPinRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          payload_json: genBody.payload_json,
          bundle_jcs_sha256: genBody.bundle.bundle_jcs_sha256,
          ed25519_pub_b64: genBody.bundle.ed25519_pub_b64,
          bundle_sig_b64: genBody.bundle.bundle_sig_b64,
        }),
      }),
      envKeyB,
      ctx,
    );
    expect(mismatchPinRes.status).toBe(200);
    const mismatchPin = (await mismatchPinRes.json()) as {
      verified: boolean;
      checks: Record<string, boolean>;
    };
    expect(mismatchPin.verified).toBe(false);
    expect(mismatchPin.checks.ed25519_signature_valid).toBe(true);
    expect(mismatchPin.checks.key_pinned_valid).toBe(false);

    // Tamper 1 byte inside embedded Merkle inclusion proof -> merkle_proofs_valid: false!
    const tamperedMerkle = JSON.parse(JSON.stringify(genBody.payload_json)) as {
      sections: {
        audit_merkle_transparency: {
          inclusion_proofs: Array<{ entry_hash: string }>;
        };
      };
    };
    const origEntryHash =
      tamperedMerkle.sections.audit_merkle_transparency.inclusion_proofs[0]!.entry_hash;
    tamperedMerkle.sections.audit_merkle_transparency.inclusion_proofs[0]!.entry_hash =
      (origEntryHash.startsWith("0") ? "1" : "0") + origEntryHash.slice(1);

    const merkleTamperRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          payload_json: tamperedMerkle,
          ed25519_pub_b64: genBody.bundle.ed25519_pub_b64,
          bundle_sig_b64: genBody.bundle.bundle_sig_b64,
        }),
      }),
      envKeyA,
      ctx,
    );
    expect(merkleTamperRes.status).toBe(200);
    const merkleTamper = (await merkleTamperRes.json()) as {
      verified: boolean;
      checks: Record<string, boolean>;
    };
    expect(merkleTamper.verified).toBe(false);
    expect(merkleTamper.checks.merkle_proofs_valid).toBe(false);

    // SIEM sink create + delete lifecycle
    const createSinkRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/enterprise/siem-sinks`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Temp R2 Sink", provider: "r2_worm" }),
      }),
      envKeyA,
      ctx,
    );
    expect(createSinkRes.status).toBe(201);
    const createdSink = (await createSinkRes.json()) as { sink: { id: string } };
    const delSinkRes = await worker.fetch(
      new Request(
        `https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/${createdSink.sink.id}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      envKeyA,
      ctx,
    );
    expect(delSinkRes.status).toBe(200);

    // Watchdog failed_parent_stranded + human escalation approval receipt when no standby exists
    const emp = await hire(store, org.id, "Solo Agent");
    await store.addRoomMember(org.id, room.id, emp.id);
    const failedParentId = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Failed Parent",
      state: "FAILED",
      assigneeId: emp.id,
    });
    const strandedChildId = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Stranded Blocked Child",
      state: "BLOCKED",
      assigneeId: emp.id,
    });
    await env.DB.prepare(
      `INSERT INTO task_dependencies (org_id, task_id, depends_on) VALUES (?, ?, ?)`,
    )
      .bind(org.id, strandedChildId, failedParentId)
      .run();

    const scanRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/rooms/${room.id}/watchdog/scan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dry_run: false }),
      }),
      envKeyA,
      ctx,
    );
    expect(scanRes.status).toBe(200);
    const scanBody = (await scanRes.json()) as {
      incidents_created: Array<{
        incident_kind: string;
        target_id: string;
        escalation_approval_id: string | null;
      }>;
    };
    const stranded = scanBody.incidents_created.find(
      (i) => i.incident_kind === "failed_parent_stranded",
    );
    expect(stranded?.target_id).toBe(strandedChildId);
    expect(stranded?.escalation_approval_id).toMatch(/^rap_[0-9a-f]{32}$/);

    const approvalRow = await env.DB.prepare(
      `SELECT status FROM risky_action_approvals WHERE id = ? AND org_id = ?`,
    )
      .bind(stranded!.escalation_approval_id!, org.id)
      .first<{ status: string }>();
    expect(approvalRow?.status).toBe("pending");
  });

  // --------------------------------------------------------------------------
  // 4. R2 Audit Remediation Regression Tests
  // --------------------------------------------------------------------------
  it("[R2-HIGH-3] blocks cross-tenant r2_prefix escapes in POST, PATCH, and defensively in flush", async () => {
    const { org, ownerToken, ownerUserId } = await setupOrgFixture("H3B R2 Prefix Tenant A");
    const { org: victimOrg } = await setupOrgFixture("H3B R2 Prefix Tenant B");
    const activeEnv = v10Env();

    await appendImmutableAuditEvent(env.DB, {
      orgId: org.id,
      actorType: "human",
      actorId: ownerUserId,
      category: "auth.login",
      action: "human.login.succeeded",
    });

    const forbiddenPrefixes = [
      `siem-ocsf/${victimOrg.id}`,
      `siem-ocsf/${victimOrg.id}/nested`,
      `siem-ocsf/${org.id}2`,
      `compliance-worm/${org.id}`,
      "other-prefix/logs",
    ];
    for (const badPrefix of forbiddenPrefixes) {
      const res = await worker.fetch(
        new Request(`https://api.example.test/orgs/${org.id}/enterprise/siem-sinks`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "Cross Tenant Attempt",
            provider: "r2_worm",
            r2_prefix: badPrefix,
          }),
        }),
        activeEnv,
        ctx,
      );
      expect(res.status).toBe(403);
      const errBody = (await res.json()) as { error: { code: string } };
      expect(errBody.error.code).toBe("FORBIDDEN");
    }

    const invalidSyntaxPrefixes = [
      `siem-ocsf/${org.id}/../${victimOrg.id}`,
      `siem-ocsf/${org.id}//sub`,
      `/siem-ocsf/${org.id}`,
    ];
    for (const badPrefix of invalidSyntaxPrefixes) {
      const res = await worker.fetch(
        new Request(`https://api.example.test/orgs/${org.id}/enterprise/siem-sinks`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "Traversal Attempt",
            provider: "r2_worm",
            r2_prefix: badPrefix,
          }),
        }),
        activeEnv,
        ctx,
      );
      expect(res.status).toBe(400);
      const errBody = (await res.json()) as { error: { code: string } };
      expect(errBody.error.code).toBe("INVALID_INPUT");
    }

    // Valid tenant-scoped sub-prefix succeeds in POST and PATCH
    const createOkRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/enterprise/siem-sinks`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Scoped R2 Sink",
          provider: "r2_worm",
          r2_prefix: `siem-ocsf/${org.id}/prod-archive/`,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(createOkRes.status).toBe(201);
    const created = (await createOkRes.json()) as { sink: { id: string; r2_prefix: string } };
    expect(created.sink.r2_prefix).toBe(`siem-ocsf/${org.id}/prod-archive`);

    // PATCH rejects cross-tenant prefix and traversal
    const patchCrossRes = await worker.fetch(
      new Request(
        `https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/${created.sink.id}`,
        {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ r2_prefix: `siem-ocsf/${victimOrg.id}/hijack` }),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(patchCrossRes.status).toBe(403);

    const patchTraversalRes = await worker.fetch(
      new Request(
        `https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/${created.sink.id}`,
        {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ r2_prefix: `siem-ocsf/${org.id}/../${victimOrg.id}` }),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(patchTraversalRes.status).toBe(400);

    // Defensive flush check: even if DB row is poisoned, flush rejects 403 and writes nothing to R2
    await env.DB.prepare(`UPDATE v10_siem_stream_sinks SET r2_prefix = ? WHERE id = ?`)
      .bind(`siem-ocsf/${victimOrg.id}/poison`, created.sink.id)
      .run();

    const flushPoisonRes = await worker.fetch(
      new Request(
        `https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/${created.sink.id}/flush`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(flushPoisonRes.status).toBe(403);
    const listedVictimR2 = await env.ARTIFACTS.list({
      prefix: `siem-ocsf/${victimOrg.id}/poison`,
    });
    expect(listedVictimR2.objects.length).toBe(0);
    const sinkRowAfter = await env.DB.prepare(
      `SELECT cursor_seq FROM v10_siem_stream_sinks WHERE id = ?`,
    )
      .bind(created.sink.id)
      .first<{ cursor_seq: number }>();
    expect(sinkRowAfter?.cursor_seq).toBe(0);
  });

  it("[R2-MED-4] rejects reserved, hop-by-hop, x-kumiro-*, and cf-* auth_header_name in POST, PATCH, and flush", async () => {
    const { org, ownerToken, ownerUserId } = await setupOrgFixture("H3B AuthHeader Guard");
    const activeEnv = v10Env();
    const siemUrl = "https://siem-headers.example.com/ingest";
    let outboundCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        if (url.includes("type=A&") || url.endsWith("type=A")) {
          return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
        }
        return Response.json({ Answer: [] });
      }
      outboundCalls += 1;
      return new Response('{"ok":true}', { status: 200 });
    });

    await appendImmutableAuditEvent(env.DB, {
      orgId: org.id,
      actorType: "human",
      actorId: ownerUserId,
      category: "auth.login",
      action: "human.login.succeeded",
    });

    const forbiddenHeaders = [
      "Host",
      "host",
      "Content-Type",
      "content-length",
      "Transfer-Encoding",
      "Connection",
      "Keep-Alive",
      "Upgrade",
      "TE",
      "Trailer",
      "X-Kumiro-Signature-256",
      "x-kumiro-ocsf-version",
      "CF-Connecting-IP",
      "cf-ray",
    ];

    for (const hdr of forbiddenHeaders) {
      const res = await worker.fetch(
        new Request(`https://api.example.test/orgs/${org.id}/enterprise/siem-sinks`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: `Bad Header ${hdr}`,
            provider: "generic_ocsf",
            endpoint_url: siemUrl,
            auth_header_name: hdr,
            auth_secret: ["secret", "token", "val"].join("_"),
          }),
        }),
        activeEnv,
        ctx,
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("INVALID_INPUT");
    }

    // Create a valid sink, then verify PATCH rejects reserved headers
    const createOk = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/enterprise/siem-sinks`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Valid SIEM Sink",
          provider: "generic_ocsf",
          endpoint_url: siemUrl,
          auth_header_name: "X-API-Key",
          auth_secret: ["valid", "api_key_value"].join("_"),
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(createOk.status).toBe(201);
    const { sink } = (await createOk.json()) as { sink: { id: string } };

    for (const badHdr of ["Host", "X-Kumiro-Signature-256", "CF-Access-Client-Id"]) {
      const patchRes = await worker.fetch(
        new Request(`https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/${sink.id}`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ auth_header_name: badHdr }),
        }),
        activeEnv,
        ctx,
      );
      expect(patchRes.status).toBe(400);
    }

    // Defensive flush check: poisoned DB row with reserved auth_header_name fails 400 with 0 outbound calls
    for (const poisonedHdr of ["X-Kumiro-Signature-256", "Host"]) {
      await env.DB.prepare(`UPDATE v10_siem_stream_sinks SET auth_header_name = ? WHERE id = ?`)
        .bind(poisonedHdr, sink.id)
        .run();

      const flushRes = await worker.fetch(
        new Request(
          `https://api.example.test/orgs/${org.id}/enterprise/siem-sinks/${sink.id}/flush`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${ownerToken}` },
          },
        ),
        activeEnv,
        ctx,
      );
      expect(flushRes.status).toBe(400);
      const errBody = (await flushRes.json()) as { error: { code: string } };
      expect(errBody.error.code).toBe("INVALID_INPUT");
    }
    expect(outboundCalls).toBe(0);
  });

  it("[R2-MED-3] clears stale merkle_checkpoint_id, blocks missing/empty/mismatched inclusion_proofs, and pins Ed25519 keys even in dev/test", async () => {
    const { org, ownerToken, ownerUserId } = await setupOrgFixture("H3B Verify Hardening");
    // Explicitly test with MERKLE_SIGNING_KEY_PKCS8_B64 unset (dev/test deterministic signer)
    const devEnv = v10Env({ MERKLE_SIGNING_KEY_PKCS8_B64: "" });

    // 0-audit-event org bundle should verify cleanly (tree_size === 0, empty root, [] proofs)
    const emptyGenRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ framework: "soc2_type2", window_days: 7, format: "json" }),
      }),
      devEnv,
      ctx,
    );
    expect(emptyGenRes.status).toBe(201);
    const emptyGen = (await emptyGenRes.json()) as {
      bundle: {
        bundle_jcs_sha256: string;
        ed25519_pub_b64: string;
        bundle_sig_b64: string;
        merkle_checkpoint_id: string | null;
      };
      payload_json: Record<string, unknown>;
    };
    const emptyVerifyRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          payload_json: emptyGen.payload_json,
          bundle_jcs_sha256: emptyGen.bundle.bundle_jcs_sha256,
          ed25519_pub_b64: emptyGen.bundle.ed25519_pub_b64,
          bundle_sig_b64: emptyGen.bundle.bundle_sig_b64,
        }),
      }),
      devEnv,
      ctx,
    );
    expect(emptyVerifyRes.status).toBe(200);
    const emptyVerify = (await emptyVerifyRes.json()) as {
      verified: boolean;
      checks: Record<string, boolean>;
    };
    expect(emptyVerify.verified).toBe(true);
    expect(emptyVerify.checks.key_pinned_valid).toBe(true);
    expect(emptyVerify.checks.merkle_proofs_valid).toBe(true);

    // Seed a stale Merkle checkpoint (tree_size = 1 while live tree_size will be 2 after appending another event)
    await appendImmutableAuditEvent(env.DB, {
      orgId: org.id,
      actorType: "human",
      actorId: ownerUserId,
      category: "role.change",
      action: "org.role.admin",
    });
    const staleCheckpointId = `mcp_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO v9_audit_merkle_checkpoints (
         id, org_id, tree_size, last_seq, root_hash_hex, ed25519_pub_b64, sth_sig_b64, r2_worm_key, created_at
       ) VALUES (?, ?, 1, 1, ?, 'c3BraQ==', 'c2ln', NULL, ?)`,
    )
      .bind(staleCheckpointId, org.id, "1".repeat(64), new Date().toISOString())
      .run();

    // Generate bundle -> stale checkpoint MUST NOT be assigned as merkle_checkpoint_id!
    const staleGenRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ framework: "all", window_days: 30, format: "json" }),
      }),
      devEnv,
      ctx,
    );
    expect(staleGenRes.status).toBe(201);
    const staleGen = (await staleGenRes.json()) as {
      bundle: {
        merkle_checkpoint_id: string | null;
        merkle_root_sha256: string;
        bundle_jcs_sha256: string;
        ed25519_pub_b64: string;
        bundle_sig_b64: string;
      };
      payload_json: Record<string, unknown>;
    };
    expect(staleGen.bundle.merkle_checkpoint_id).toBeNull();
    expect(staleGen.payload_json.merkle_checkpoint_id).toBeNull();
    const staleAuditSec = (
      staleGen.payload_json.sections as Record<string, Record<string, unknown>>
    ).audit_merkle_transparency!;
    expect(staleAuditSec.merkle_checkpoint_id).toBeNull();

    // Now insert an exact matching checkpoint for current live audit log and confirm merkle_checkpoint_id IS set
    const currentAuditRows = await env.DB.prepare(
      `SELECT seq, entry_hash FROM org_immutable_audit_logs WHERE org_id = ? ORDER BY seq ASC`,
    )
      .bind(org.id)
      .all<{ seq: number; entry_hash: string }>();
    const liveRows = currentAuditRows.results ?? [];
    const liveLeaves = await Promise.all(
      liveRows.map((r) => computeMerkleLeafHashHex(r.seq, r.entry_hash)),
    );
    const liveRoot = await computeMerkleTreeHeadHex(liveLeaves);
    const matchingCheckpointId = `mcp_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO v9_audit_merkle_checkpoints (
         id, org_id, tree_size, last_seq, root_hash_hex, ed25519_pub_b64, sth_sig_b64, r2_worm_key, created_at
       ) VALUES (?, ?, ?, ?, ?, 'c3BraQ==', 'c2ln', NULL, ?)`,
    )
      .bind(
        matchingCheckpointId,
        org.id,
        liveRows.length,
        liveRows[liveRows.length - 1]!.seq,
        liveRoot,
        new Date().toISOString(),
      )
      .run();

    const matchedGenRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ framework: "all", window_days: 30, format: "json" }),
      }),
      devEnv,
      ctx,
    );
    expect(matchedGenRes.status).toBe(201);
    const matchedGen = (await matchedGenRes.json()) as {
      bundle: {
        merkle_checkpoint_id: string | null;
        bundle_jcs_sha256: string;
        ed25519_pub_b64: string;
        bundle_sig_b64: string;
      };
      payload_json: Record<string, unknown>;
    };
    expect(matchedGen.bundle.merkle_checkpoint_id).toBe(matchingCheckpointId);

    // Helper to sign arbitrary payload with attacker's own self-signed Ed25519 keypair
    const attackerPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const attackerPubB64 = bytesToBase64(
      new Uint8Array(
        (await crypto.subtle.exportKey("spki", attackerPair.publicKey)) as ArrayBuffer,
      ),
    );
    const signAsAttacker = async (payload: Record<string, unknown>) => {
      const canonical = canonicalizeJcs(payload);
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          { name: "Ed25519" },
          attackerPair.privateKey,
          new TextEncoder().encode(canonical) as BufferSource,
        ),
      );
      return bytesToBase64(sig);
    };

    // 1. Self-signed attacker keypair in dev/test MUST fail key_pinned_valid even with valid JCS+Ed25519+Merkle!
    const forgedSig = await signAsAttacker(matchedGen.payload_json);
    const selfSignedRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          payload_json: matchedGen.payload_json,
          ed25519_pub_b64: attackerPubB64,
          bundle_sig_b64: forgedSig,
        }),
      }),
      devEnv,
      ctx,
    );
    expect(selfSignedRes.status).toBe(200);
    const selfSignedBody = (await selfSignedRes.json()) as {
      verified: boolean;
      checks: Record<string, boolean>;
    };
    expect(selfSignedBody.verified).toBe(false);
    expect(selfSignedBody.checks.ed25519_signature_valid).toBe(true);
    expect(selfSignedBody.checks.merkle_proofs_valid).toBe(true);
    expect(selfSignedBody.checks.key_pinned_valid).toBe(false);

    // 2. Missing auditSection -> merkle_proofs_valid: false
    const missingAudit = JSON.parse(JSON.stringify(matchedGen.payload_json)) as Record<
      string,
      unknown
    >;
    delete (missingAudit.sections as Record<string, unknown>).audit_merkle_transparency;
    const missingAuditRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          payload_json: missingAudit,
          ed25519_pub_b64: matchedGen.bundle.ed25519_pub_b64,
          bundle_sig_b64: matchedGen.bundle.bundle_sig_b64,
        }),
      }),
      devEnv,
      ctx,
    );
    const missingAuditBody = (await missingAuditRes.json()) as {
      verified: boolean;
      checks: Record<string, boolean>;
    };
    expect(missingAuditBody.verified).toBe(false);
    expect(missingAuditBody.checks.merkle_proofs_valid).toBe(false);

    // 3. Missing inclusion_proofs when tree_size > 0 -> merkle_proofs_valid: false
    const missingProofs = JSON.parse(JSON.stringify(matchedGen.payload_json)) as {
      sections: { audit_merkle_transparency: Record<string, unknown> };
    };
    delete missingProofs.sections.audit_merkle_transparency.inclusion_proofs;
    const missingProofsRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          payload_json: missingProofs,
          ed25519_pub_b64: matchedGen.bundle.ed25519_pub_b64,
          bundle_sig_b64: matchedGen.bundle.bundle_sig_b64,
        }),
      }),
      devEnv,
      ctx,
    );
    const missingProofsBody = (await missingProofsRes.json()) as {
      verified: boolean;
      checks: Record<string, boolean>;
    };
    expect(missingProofsBody.verified).toBe(false);
    expect(missingProofsBody.checks.merkle_proofs_valid).toBe(false);

    // 4. Empty inclusion_proofs: [] when tree_size > 0 -> merkle_proofs_valid: false
    const emptyProofs = JSON.parse(JSON.stringify(matchedGen.payload_json)) as {
      sections: { audit_merkle_transparency: Record<string, unknown> };
    };
    emptyProofs.sections.audit_merkle_transparency.inclusion_proofs = [];
    const emptyProofsRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          payload_json: emptyProofs,
          ed25519_pub_b64: matchedGen.bundle.ed25519_pub_b64,
          bundle_sig_b64: matchedGen.bundle.bundle_sig_b64,
        }),
      }),
      devEnv,
      ctx,
    );
    const emptyProofsBody = (await emptyProofsRes.json()) as {
      verified: boolean;
      checks: Record<string, boolean>;
    };
    expect(emptyProofsBody.verified).toBe(false);
    expect(emptyProofsBody.checks.merkle_proofs_valid).toBe(false);

    // 5. Mismatched proof.tree_size vs auditSection.tree_size -> merkle_proofs_valid: false
    const mismatchedTreeSize = JSON.parse(JSON.stringify(matchedGen.payload_json)) as {
      sections: {
        audit_merkle_transparency: {
          tree_size: number;
          inclusion_proofs: Array<{ tree_size: number }>;
        };
      };
    };
    mismatchedTreeSize.sections.audit_merkle_transparency.tree_size += 1;
    const mismatchTreeRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          payload_json: mismatchedTreeSize,
          ed25519_pub_b64: matchedGen.bundle.ed25519_pub_b64,
          bundle_sig_b64: matchedGen.bundle.bundle_sig_b64,
        }),
      }),
      devEnv,
      ctx,
    );
    const mismatchTreeBody = (await mismatchTreeRes.json()) as {
      verified: boolean;
      checks: Record<string, boolean>;
    };
    expect(mismatchTreeBody.verified).toBe(false);
    expect(mismatchTreeBody.checks.merkle_proofs_valid).toBe(false);

    // 6. Invalid non-64-hex topMerkleRoot / sectionMerkleRoot -> merkle_proofs_valid: false
    const badRoot = JSON.parse(JSON.stringify(matchedGen.payload_json)) as {
      merkle_root_sha256: string;
      sections: { audit_merkle_transparency: { merkle_root_sha256: string } };
    };
    badRoot.merkle_root_sha256 = "not-a-valid-hex-root";
    badRoot.sections.audit_merkle_transparency.merkle_root_sha256 = "not-a-valid-hex-root";
    const badRootRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/compliance/evidence-bundles/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          payload_json: badRoot,
          ed25519_pub_b64: matchedGen.bundle.ed25519_pub_b64,
          bundle_sig_b64: matchedGen.bundle.bundle_sig_b64,
        }),
      }),
      devEnv,
      ctx,
    );
    const badRootBody = (await badRootRes.json()) as {
      verified: boolean;
      checks: Record<string, boolean>;
    };
    expect(badRootBody.verified).toBe(false);
    expect(badRootBody.checks.merkle_proofs_valid).toBe(false);
  });

  it("[R2-MED-2] excludes agent_readonly fallback, fences expired leases before DAG detection, and atomically revokes tokens + leases across all fault classes", async () => {
    const { store, org, room, ownerToken, ownerUserId } =
      await setupOrgFixture("H3B Watchdog Security");
    const activeEnv = v10Env();
    const nowIso = new Date().toISOString();
    const pastIso = new Date(Date.now() - 3_600_000).toISOString();
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();

    const empSuspended = await hire(store, org.id, "Suspended Agent");
    const empReadonly = await hire(store, org.id, "Readonly Observer");
    await store.addRoomMember(org.id, room.id, empSuspended.id);
    await store.addRoomMember(org.id, room.id, empReadonly.id);

    // Mark empReadonly as agent_readonly in room_roles and suspend empSuspended
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'employee', ?, 'agent_readonly')`,
    )
      .bind(org.id, room.id, empReadonly.id)
      .run();
    await env.DB.prepare(`UPDATE employees SET status = 'suspended' WHERE id = ? AND org_id = ?`)
      .bind(empSuspended.id, org.id)
      .run();

    const insertEphemeralToken = async (taskId: string, employeeId: string): Promise<string> => {
      const tokenId = `ett_${crypto.randomUUID().replaceAll("-", "")}`;
      await env.DB.prepare(
        `INSERT INTO v9_ephemeral_task_tokens (
           id, org_id, room_id, task_id, employee_id, issued_by_user_id,
           token_sha256, dpop_jkt, attenuated_scopes_json, lease_globs_json,
           status, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '["room.read"]', '["apps/api/**"]', 'active', ?, ?)`,
      )
        .bind(
          tokenId,
          org.id,
          room.id,
          taskId,
          employeeId,
          ownerUserId,
          await sha256Hex(`tok_${tokenId}`),
          `jkt_${tokenId}`,
          futureIso,
          nowIso,
        )
        .run();
      return tokenId;
    };

    const insertLease = async (
      taskId: string,
      employeeId: string,
      repo: string,
      paths: string[],
      expiresAt: string,
    ): Promise<string> => {
      const leaseId = createId("lse");
      await env.DB.prepare(
        `INSERT INTO leases (
           id, org_id, room_id, task_id, employee_id, repo, paths_json,
           status, acquired_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
        .bind(
          leaseId,
          org.id,
          room.id,
          taskId,
          employeeId,
          repo,
          JSON.stringify(paths),
          nowIso,
          expiresAt,
        )
        .run();
      return leaseId;
    };

    // --- Scenario A: Only remaining active agent is agent_readonly -> MUST NOT reassign to it! ---
    const orphanNoWritableTask = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Orphan No Writable Standby",
      state: "WORKING",
      assigneeId: empSuspended.id,
    });
    const orphanNoWritableLease = await insertLease(
      orphanNoWritableTask,
      empSuspended.id,
      "kumiro/orphan-ro",
      ["apps/ro/**"],
      futureIso,
    );
    const orphanNoWritableToken = await insertEphemeralToken(orphanNoWritableTask, empSuspended.id);

    const scanARes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/rooms/${room.id}/watchdog/scan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dry_run: false }),
      }),
      activeEnv,
      ctx,
    );
    expect(scanARes.status).toBe(200);
    const scanA = (await scanARes.json()) as {
      incidents_created: Array<{
        incident_kind: string;
        target_id: string;
        reassigned_employee_id: string | null;
        revoked_tokens_count: number;
        escalation_approval_id: string | null;
      }>;
    };
    const orphanA = scanA.incidents_created.find((i) => i.target_id === orphanNoWritableTask);
    expect(orphanA?.reassigned_employee_id).toBeNull();
    expect(orphanA?.escalation_approval_id).toMatch(/^rap_[0-9a-f]{32}$/);
    expect(orphanA?.revoked_tokens_count).toBe(1);

    const taskAAfter = await env.DB.prepare(`SELECT state, assignee_id FROM tasks WHERE id = ?`)
      .bind(orphanNoWritableTask)
      .first<{ state: string; assignee_id: string | null }>();
    expect(taskAAfter?.state).toBe("PAUSED");
    expect(taskAAfter?.assignee_id).not.toBe(empReadonly.id);
    const leaseAAfter = await env.DB.prepare(`SELECT status FROM leases WHERE id = ?`)
      .bind(orphanNoWritableLease)
      .first<{ status: string }>();
    expect(leaseAAfter?.status).toBe("released");
    const tokenAAfter = await env.DB.prepare(
      `SELECT status, revoked_at FROM v9_ephemeral_task_tokens WHERE id = ?`,
    )
      .bind(orphanNoWritableToken)
      .first<{ status: string; revoked_at: string | null }>();
    expect(tokenAAfter?.status).toBe("revoked");
    expect(tokenAAfter?.revoked_at).not.toBeNull();

    // --- Scenario B: Add writable standby agent + test fault ordering & atomic revocations ---
    const empWritable = await hire(store, org.id, "Writable Standby");
    const empStuck = await hire(store, org.id, "Stuck Worker");
    const empStale = await hire(store, org.id, "Stale Worker");
    for (const emp of [empWritable, empStuck, empStale]) {
      await store.addRoomMember(org.id, room.id, emp.id);
    }

    // B1: Expired zombie lease overlapping a healthy task's unexpired lease -> MUST NOT trigger false DAG cycle!
    const healthyTaskId = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Healthy Task High Version",
      state: "WORKING",
      assigneeId: empWritable.id,
      version: 9,
    });
    const zombieTaskId = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Zombie Expired Lease Task",
      state: "WORKING",
      assigneeId: empWritable.id,
      version: 1,
    });
    const healthyLeaseId = await insertLease(
      healthyTaskId,
      empWritable.id,
      "kumiro/shared",
      ["apps/shared/**"],
      futureIso,
    );
    const zombieExpiredLeaseId = await insertLease(
      zombieTaskId,
      empWritable.id,
      "kumiro/shared",
      ["apps/shared/**"],
      pastIso,
    );

    // B2: True DAG cycle (cycleX <-> cycleY v5) with active lease + active ephemeral token on victim cycleY
    const cycleX = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Cycle X",
      state: "BLOCKED",
      assigneeId: empWritable.id,
      version: 1,
    });
    const cycleY = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Cycle Y Victim",
      state: "BLOCKED",
      assigneeId: empWritable.id,
      version: 5,
    });
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO task_dependencies (org_id, task_id, depends_on) VALUES (?, ?, ?)`,
      ).bind(org.id, cycleX, cycleY),
      env.DB.prepare(
        `INSERT INTO task_dependencies (org_id, task_id, depends_on) VALUES (?, ?, ?)`,
      ).bind(org.id, cycleY, cycleX),
    ]);
    const cycleYLease = await insertLease(
      cycleY,
      empWritable.id,
      "kumiro/cycle",
      ["apps/cycle/**"],
      futureIso,
    );
    const cycleYToken = await insertEphemeralToken(cycleY, empWritable.id);

    // B3: Orphaned task reassignment with active lease + active ephemeral token
    const orphanReassignTask = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Orphan Reassign Task",
      state: "WORKING",
      assigneeId: empSuspended.id,
    });
    const orphanReassignLease = await insertLease(
      orphanReassignTask,
      empSuspended.id,
      "kumiro/orphan",
      ["apps/orphan/**"],
      futureIso,
    );
    const orphanReassignToken = await insertEphemeralToken(orphanReassignTask, empSuspended.id);

    // B4: Stuck hosted_runner_runs reassignment with active lease + active ephemeral token
    const stuckRunTask = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Stuck Runner Task",
      state: "WORKING",
      assigneeId: empStuck.id,
    });
    const stuckRunLease = await insertLease(
      stuckRunTask,
      empStuck.id,
      "kumiro/stuck-run",
      ["apps/stuck-run/**"],
      futureIso,
    );
    const stuckRunToken = await insertEphemeralToken(stuckRunTask, empStuck.id);
    const stuckRunId = `run_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO hosted_runner_runs (
         id, org_id, room_id, employee_id, trigger_seq, provider, model,
         status, period_key, created_at
       ) VALUES (?, ?, ?, ?, 2, 'gemini', 'gemini-2.5-pro', 'running', '2026-12', ?)`,
    )
      .bind(stuckRunId, org.id, room.id, empStuck.id, pastIso)
      .run();

    // B5: Stale WORKING task (without hosted_runner_run) reassignment with active lease + active ephemeral token
    const staleTask = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Stale Working Task",
      state: "WORKING",
      assigneeId: empStale.id,
      createdAt: pastIso,
      updatedAt: pastIso,
    });
    const staleLease = await insertLease(
      staleTask,
      empStale.id,
      "kumiro/stale",
      ["apps/stale/**"],
      futureIso,
    );
    const staleToken = await insertEphemeralToken(staleTask, empStale.id);

    const scanBRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/rooms/${room.id}/watchdog/scan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dry_run: false }),
      }),
      activeEnv,
      ctx,
    );
    expect(scanBRes.status).toBe(200);
    const scanB = (await scanBRes.json()) as {
      incidents_created: Array<{
        incident_kind: string;
        target_id: string;
        reassigned_employee_id: string | null;
        revoked_tokens_count: number;
      }>;
    };

    // B1 assertions: Healthy task was NOT falsely paused by expired zombie lease!
    expect(
      scanB.incidents_created.some(
        (i) => i.incident_kind === "dag_cycle" && i.target_id === healthyTaskId,
      ),
    ).toBe(false);
    const healthyTaskAfter = await env.DB.prepare(`SELECT state FROM tasks WHERE id = ?`)
      .bind(healthyTaskId)
      .first<{ state: string }>();
    expect(healthyTaskAfter?.state).toBe("WORKING");
    const healthyLeaseAfter = await env.DB.prepare(`SELECT status FROM leases WHERE id = ?`)
      .bind(healthyLeaseId)
      .first<{ status: string }>();
    expect(healthyLeaseAfter?.status).toBe("active");
    const zombieLeaseAfter = await env.DB.prepare(`SELECT status FROM leases WHERE id = ?`)
      .bind(zombieExpiredLeaseId)
      .first<{ status: string }>();
    expect(zombieLeaseAfter?.status).toBe("expired");

    // B2 assertions: DAG cycle victim paused, lease released, AND ephemeral token revoked
    const cycleIncident = scanB.incidents_created.find(
      (i) => i.incident_kind === "dag_cycle" && i.target_id === cycleY,
    );
    expect(cycleIncident?.revoked_tokens_count).toBe(1);
    const cycleYLeaseAfter = await env.DB.prepare(`SELECT status FROM leases WHERE id = ?`)
      .bind(cycleYLease)
      .first<{ status: string }>();
    expect(cycleYLeaseAfter?.status).toBe("released");
    const cycleYTokenAfter = await env.DB.prepare(
      `SELECT status FROM v9_ephemeral_task_tokens WHERE id = ?`,
    )
      .bind(cycleYToken)
      .first<{ status: string }>();
    expect(cycleYTokenAfter?.status).toBe("revoked");

    // B3 assertions: Orphaned task reassigned to writable (never readonly), lease released, token revoked
    const orphanInc = scanB.incidents_created.find(
      (i) => i.incident_kind === "orphaned_task" && i.target_id === orphanReassignTask,
    );
    expect(orphanInc?.reassigned_employee_id).not.toBeNull();
    expect(orphanInc?.reassigned_employee_id).not.toBe(empReadonly.id);
    expect(orphanInc?.revoked_tokens_count).toBe(1);
    const orphanLeaseAfter = await env.DB.prepare(`SELECT status FROM leases WHERE id = ?`)
      .bind(orphanReassignLease)
      .first<{ status: string }>();
    expect(orphanLeaseAfter?.status).toBe("released");
    const orphanTokenAfter = await env.DB.prepare(
      `SELECT status FROM v9_ephemeral_task_tokens WHERE id = ?`,
    )
      .bind(orphanReassignToken)
      .first<{ status: string }>();
    expect(orphanTokenAfter?.status).toBe("revoked");

    // B4 assertions: Stuck hosted_runner_runs reassigned, lease released, token revoked
    const stuckRunInc = scanB.incidents_created.find(
      (i) => i.incident_kind === "stuck_turn" && i.target_id === stuckRunId,
    );
    expect(stuckRunInc?.reassigned_employee_id).not.toBeNull();
    expect(stuckRunInc?.reassigned_employee_id).not.toBe(empReadonly.id);
    expect(stuckRunInc?.revoked_tokens_count).toBe(1);
    const stuckRunLeaseAfter = await env.DB.prepare(`SELECT status FROM leases WHERE id = ?`)
      .bind(stuckRunLease)
      .first<{ status: string }>();
    expect(stuckRunLeaseAfter?.status).toBe("released");
    const stuckRunTokenAfter = await env.DB.prepare(
      `SELECT status FROM v9_ephemeral_task_tokens WHERE id = ?`,
    )
      .bind(stuckRunToken)
      .first<{ status: string }>();
    expect(stuckRunTokenAfter?.status).toBe("revoked");

    // B5 assertions: Stale WORKING task reassigned, lease released, token revoked
    const staleInc = scanB.incidents_created.find(
      (i) => i.incident_kind === "stuck_turn" && i.target_id === staleTask,
    );
    expect(staleInc?.reassigned_employee_id).not.toBeNull();
    expect(staleInc?.reassigned_employee_id).not.toBe(empReadonly.id);
    expect(staleInc?.revoked_tokens_count).toBe(1);
    const staleLeaseAfter = await env.DB.prepare(`SELECT status FROM leases WHERE id = ?`)
      .bind(staleLease)
      .first<{ status: string }>();
    expect(staleLeaseAfter?.status).toBe("released");
    const staleTokenAfter = await env.DB.prepare(
      `SELECT status FROM v9_ephemeral_task_tokens WHERE id = ?`,
    )
      .bind(staleToken)
      .first<{ status: string }>();
    expect(staleTokenAfter?.status).toBe("revoked");
  });

  it("[R2-LOW-3] avoids prefix false positives and detects leading-wildcard overlaps in globsPotentiallyOverlap and watchdog DAG scan", async () => {
    // Prefix false positives MUST return false
    expect(globsPotentiallyOverlap(["apps/api"], ["apps/api2"])).toBe(false);
    expect(globsPotentiallyOverlap(["apps/api/a.ts"], ["apps/api/a.tsx"])).toBe(false);
    expect(globsPotentiallyOverlap(["apps/api"], ["apps/api2/**"])).toBe(false);
    expect(globsPotentiallyOverlap(["apps/api/**"], ["apps/api-v2/**"])).toBe(false);
    expect(globsPotentiallyOverlap(["apps/api*"], ["apps/api2/index.ts"])).toBe(false);

    // Exact & segment-boundary-valid overlaps MUST return true
    expect(globsPotentiallyOverlap(["apps/api/a.ts"], ["apps/api/a.ts"])).toBe(true);
    expect(globsPotentiallyOverlap(["apps/api/**"], ["apps/api/src/index.ts"])).toBe(true);
    expect(globsPotentiallyOverlap(["apps/api/**"], ["apps/api/sub/**"])).toBe(true);
    expect(globsPotentiallyOverlap(["apps/api*"], ["apps/api-v2"])).toBe(true);

    // Leading wildcards MUST conservatively return true
    expect(globsPotentiallyOverlap(["**/*.ts"], ["apps/api/src/index.ts"])).toBe(true);
    expect(globsPotentiallyOverlap(["**/*.ts"], ["apps/web/**"])).toBe(true);
    expect(globsPotentiallyOverlap(["*.json"], ["package.json"])).toBe(true);

    // End-to-end watchdog check: prefix-similar literal leases do NOT trigger false cycle,
    // while leading-wildcard lease overlapping concrete path DOES trigger cycle!
    const { store, org, room, ownerToken, ownerUserId } =
      await setupOrgFixture("H3B Watchdog Globs");
    const activeEnv = v10Env();
    const emp = await hire(store, org.id, "Glob Worker");
    await store.addRoomMember(org.id, room.id, emp.id);
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();

    const tNoOverlapA = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Literal Path A",
      state: "WORKING",
      assigneeId: emp.id,
    });
    const tNoOverlapB = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Literal Path A2",
      state: "WORKING",
      assigneeId: emp.id,
    });
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO leases (id, org_id, room_id, task_id, employee_id, repo, paths_json, status, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 'kumiro/globs', '["apps/api"]', 'active', ?, ?)`,
      ).bind(createId("lse"), org.id, room.id, tNoOverlapA, emp.id, nowIso, futureIso),
      env.DB.prepare(
        `INSERT INTO leases (id, org_id, room_id, task_id, employee_id, repo, paths_json, status, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 'kumiro/globs', '["apps/api2"]', 'active', ?, ?)`,
      ).bind(createId("lse"), org.id, room.id, tNoOverlapB, emp.id, nowIso, futureIso),
    ]);

    const noCycleRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/rooms/${room.id}/watchdog/scan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dry_run: true }),
      }),
      activeEnv,
      ctx,
    );
    expect(noCycleRes.status).toBe(200);
    const noCycleBody = (await noCycleRes.json()) as {
      findings: Array<{ incident_kind: string }>;
    };
    expect(noCycleBody.findings.filter((f) => f.incident_kind === "dag_cycle")).toEqual([]);

    // Now add a leading-wildcard lease on the same repo -> MUST detect cycle!
    const tLeadingWild = await insertTaskRow({
      orgId: org.id,
      roomId: room.id,
      creatorId: ownerUserId,
      title: "Leading Wildcard Task",
      state: "WORKING",
      assigneeId: emp.id,
    });
    await env.DB.prepare(
      `INSERT INTO leases (id, org_id, room_id, task_id, employee_id, repo, paths_json, status, acquired_at, expires_at)
       VALUES (?, ?, ?, ?, ?, 'kumiro/globs', '["**/*.ts"]', 'active', ?, ?)`,
    )
      .bind(createId("lse"), org.id, room.id, tLeadingWild, emp.id, nowIso, futureIso)
      .run();

    const wildCycleRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/rooms/${room.id}/watchdog/scan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dry_run: true }),
      }),
      activeEnv,
      ctx,
    );
    expect(wildCycleRes.status).toBe(200);
    const wildCycleBody = (await wildCycleRes.json()) as {
      findings: Array<{ incident_kind: string }>;
    };
    expect(wildCycleBody.findings.some((f) => f.incident_kind === "dag_cycle")).toBe(true);
  });
});
