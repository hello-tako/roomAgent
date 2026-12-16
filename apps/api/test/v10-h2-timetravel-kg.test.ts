import { createId, sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import {
  isSpeculativeBranchRoom,
  recordSpeculativeShadowOutbound,
} from "../src/v10-time-travel-branching";
import { agentStub, createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function v10Env(overrides: Record<string, string> = {}): Env {
  return {
    ...env,
    V7_GATEWAY_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W3_CRDT_COLLAB_ENABLED: "1",
    W3_RICH_ARTIFACTS_ENABLED: "1",
    W7_TEAM_RBAC_V2_ENABLED: "1",
    V10_TIME_TRAVEL_BRANCHING_ENABLED: "1",
    V10_KNOWLEDGE_GRAPH_V2_ENABLED: "1",
    ...overrides,
  } as Env;
}

async function issueHumanToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) throw new Error("Missing human session token");
  return issued.token;
}

async function issueAgentToken(
  orgId: string,
  ownerId: string,
  employeeId: string,
): Promise<string> {
  const issued = await organizationStub(orgId).issueJoinCode({
    orgId,
    actorType: "human",
    actorId: ownerId,
    employeeId,
    scopes: [
      "room.read",
      "room.message.send",
      "task.create",
      "task.read",
      "artifact.read",
      "artifact.create",
      "artifact.modify",
    ],
    ttlSeconds: 600,
  });
  if (!issued.code) throw new Error("Missing join code");
  const redeemed = await agentStub(orgId, employeeId).redeem({
    orgId,
    employeeId,
    code: issued.code,
  });
  if (redeemed.decision !== "ALLOW" || !redeemed.token) {
    throw new Error(`Agent redeem failed: ${redeemed.reason}`);
  }
  return redeemed.token;
}

async function setupAgentInRoom(input: {
  store: Awaited<ReturnType<typeof createStudio>>["store"];
  orgId: string;
  ownerId: string;
  roomId: string;
  displayName: string;
}) {
  const emp = await hire(input.store, input.orgId, input.displayName);
  const empRole = await input.store.getRoleByCode(input.orgId, "employee");
  const orgStub = organizationStub(input.orgId);
  await orgStub.adoptEmployee({
    orgId: input.orgId,
    actorType: "human",
    actorId: input.ownerId,
    employeeId: emp.id,
  });
  if (empRole) {
    await orgStub.assignRole({
      orgId: input.orgId,
      actorType: "human",
      actorId: input.ownerId,
      employeeId: emp.id,
      roleId: empRole.id,
    });
  }
  await roomStub(input.orgId, input.roomId).join({
    orgId: input.orgId,
    roomId: input.roomId,
    actorType: "human",
    actorId: input.ownerId,
    employeeId: emp.id,
  });
  const token = await issueAgentToken(input.orgId, input.ownerId, emp.id);
  return { emp, token };
}

async function addHumanMember(input: {
  store: Awaited<ReturnType<typeof createStudio>>["store"];
  orgId: string;
  ownerId: string;
  roomId: string;
  displayName: string;
  orgRole: "admin" | "member";
  roomRole: "member" | "approver";
}): Promise<{ userId: string; token: string }> {
  const human = await input.store.createHumanUser({ displayName: input.displayName });
  const added = await organizationStub(input.orgId).upsertHumanMember({
    orgId: input.orgId,
    actorType: "human",
    actorId: input.ownerId,
    targetUserId: human.id,
    role: input.orgRole,
  });
  if (added.decision !== "ALLOW") {
    throw new Error(`upsertHumanMember failed: ${added.reason}`);
  }
  await env.DB.prepare(
    `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
     VALUES (?, ?, 'human', ?, ?)`,
  )
    .bind(input.orgId, input.roomId, human.id, input.roomRole)
    .run();
  const token = await issueHumanToken(input.orgId, human.id);
  return { userId: human.id, token };
}

describe("Wave H2-B: V10 Room Time-Travel Branching & Bi-Temporal Knowledge Graph v2", () => {
  it("gates all Time-Travel and Knowledge Graph routes behind default-OFF flags (404 FEATURE_DISABLED)", async () => {
    const { store, org } = await createStudio("V10 H2B Flags Off");
    const room = await store.createRoom(org.id, { name: "Flags Off Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const offEnv = v10Env({
      V10_TIME_TRAVEL_BRANCHING_ENABLED: "0",
      V10_KNOWLEDGE_GRAPH_V2_ENABLED: "0",
    });

    const requests = [
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/checkpoints`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/checkpoints`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ label: "ckpt" }),
      }),
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/checkpoints/chk_${"a".repeat(32)}/branch`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "branch" }),
        },
      ),
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/branches/${room.id}/diff`,
        {
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/branches/${room.id}/merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        },
      ),
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/kg/query`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "decision",
          key_slug: "test",
          title: "Test",
          content: "Test body",
        }),
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/kg/edges`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/kg/conflicts`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/kg/conflicts/kgc_${"b".repeat(32)}/resolve`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        },
      ),
    ];

    for (const req of requests) {
      const res = await worker.fetch(req, offEnv, ctx);
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("FEATURE_DISABLED");
    }
  });

  it("supports atomic checkpoints, CoW speculative branch hydration, shadow outbound capture, 4-plane diff, merge conflict 409, and prefer_branch merge with audit receipt", async () => {
    const { store, org } = await createStudio("V10 TimeTravel Org");
    const room = await store.createRoom(org.id, { name: "Release War Room", departmentId: null });
    const { emp, token: empToken } = await setupAgentInRoom({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Speculative Agent",
    });

    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const memberHuman = await addHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Regular Member",
      orgRole: "member",
      roomRole: "member",
    });
    const testEnv = v10Env();

    // Advance RoomDO seq and seed active room_memory via RoomDO.note().
    const noteRes = await roomStub(org.id, room.id).note({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      kind: "decision",
      body: "Keep zero-downtime migration order",
      idempotencyKey: `kickoff_${room.id}`,
    });
    expect(noteRes.decision).toBe("ALLOW");

    // Seed CRDT doc (with R2 snapshot key), rich artifact, non-terminal + terminal tasks,
    // room KG node, and worktree receipt.
    const nowIso = new Date().toISOString();
    const docId = `doc_${"1".repeat(32)}`;
    const r2Key = `w3-collab/${org.id}/${room.id}/${docId}/v1.yjs.gz`;
    const artId = createId("art");
    const artV1Content = JSON.stringify({ summary: "v1 architecture spec", risk: "low" });
    const openTaskId = createId("task");
    const doneTaskId = createId("task");
    const worktreeId = `wkt_${"9".repeat(32)}`;

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO w3_collab_documents (
           id, org_id, room_id, title, yjs_state_b64, yjs_sv_b64, plain_text,
           version, r2_snapshot_key, yjs_byte_length, yjs_sha256,
           updated_by_type, updated_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'Release Runbook', '', '', 'Step 1: Build', 1, ?, 128, ?, 'human', ?, ?, ?)`,
      ).bind(docId, org.id, room.id, r2Key, "a".repeat(64), org.createdByUserId, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO w3_rich_artifacts (
           id, org_id, room_id, kind, title, doc_id, content_json,
           r2_key, mime_type, byte_size, sha256, linked_pr_url,
           review_status, current_version, created_by_type, created_by_id,
           created_at, updated_at
         ) VALUES (?, ?, ?, 'doc', 'Migration Plan', ?, ?, NULL, NULL, NULL, NULL, NULL, 'draft', 1, 'human', ?, ?, ?)`,
      ).bind(artId, org.id, room.id, docId, artV1Content, org.createdByUserId, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO tasks (
           id, org_id, title, objective, state, creator_type, creator_id, assignee_id,
           room_id, handoff_count, human_review_required, pause_reason, version,
           created_at, updated_at, completion_policy, correlation_id
         ) VALUES (?, ?, 'Implement retry guard', 'Add exponential backoff', 'WORKING', 'human', ?, ?, ?, 0, 0, NULL, 1, ?, ?, 'NONE', ?)`,
      ).bind(
        openTaskId,
        org.id,
        org.createdByUserId,
        emp.id,
        room.id,
        nowIso,
        nowIso,
        createId("corr"),
      ),
      env.DB.prepare(
        `INSERT INTO tasks (
           id, org_id, title, objective, state, creator_type, creator_id, assignee_id,
           room_id, handoff_count, human_review_required, pause_reason, version,
           created_at, updated_at, completion_policy, correlation_id
         ) VALUES (?, ?, 'Old finished task', 'Already done', 'COMPLETED', 'human', ?, ?, ?, 0, 0, NULL, 2, ?, ?, 'NONE', ?)`,
      ).bind(
        doneTaskId,
        org.id,
        org.createdByUserId,
        emp.id,
        room.id,
        nowIso,
        nowIso,
        createId("corr"),
      ),
      env.DB.prepare(
        `INSERT INTO v9_cloud_worktrees (
           id, org_id, room_id, task_id, artifact_id, employee_id, repo_slug, branch_name,
           base_sha, target_paths_json, command, network_policy, adapter, plan_tier,
           lease_status, status, exit_code, stdout_log, duration_ms, verified_receipt_sha256,
           parent_worktree_id, triggered_by_type, triggered_by_id, created_at
         ) VALUES (?, ?, ?, ?, NULL, ?, 'acme/core', 'feat/backoff', ?, '["src/**"]', 'pnpm test', 'isolated_no_internet', 'mock', 'pro', 'verified', 'completed', 0, 'ok', 42, ?, NULL, 'human', ?, ?)`,
      ).bind(
        worktreeId,
        org.id,
        room.id,
        openTaskId,
        emp.id,
        "c".repeat(40),
        "d".repeat(64),
        org.createdByUserId,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO v9_rubric_eval_runs (
           id, org_id, room_id, suite_id, rubric_name, score, threshold, passed,
           judge_model, target_ref, rationale, details_json, evaluated_at
         ) VALUES (?, ?, ?, NULL, 'release-gate', 78, 85, 0, 'rubric-judge-v2', 'parent-run', 'baseline', '{}', ?)`,
      ).bind(`rer_${"1".repeat(32)}`, org.id, room.id, nowIso),
    ]);

    // Also add one room-scoped KG node before checkpoint.
    const seedKgRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "decision",
          scope_level: "room",
          key_slug: "retry-strategy",
          title: "Retry Strategy",
          content: "Use jittered exponential backoff with max 3 attempts.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(seedKgRes.status).toBe(201);

    // 1. Create Checkpoint
    const ckptRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/checkpoints`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          label: "Pre-speculative baseline",
          description: "Captured before parallel experiment",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(ckptRes.status).toBe(201);
    const ckptBody = (await ckptRes.json()) as {
      checkpoint: {
        id: string;
        at_seq: number;
        events_merkle_root: string;
        tasks_count: number;
        memory_count: number;
        artifacts_count: number;
      };
    };
    expect(ckptBody.checkpoint.id).toMatch(/^chk_[0-9a-f]{32}$/);
    expect(ckptBody.checkpoint.at_seq).toBeGreaterThanOrEqual(1);
    expect(ckptBody.checkpoint.events_merkle_root).toMatch(/^[0-9a-f]{64}$/);
    expect(ckptBody.checkpoint.tasks_count).toBe(2);
    expect(ckptBody.checkpoint.memory_count).toBe(2);
    expect(ckptBody.checkpoint.artifacts_count).toBe(1);

    // Verify immutable artifact version v1 was recorded in v10_rich_artifact_versions.
    const artVer1 = await env.DB.prepare(
      `SELECT version, content_sha256 FROM v10_rich_artifact_versions WHERE org_id = ? AND artifact_id = ? AND version = 1`,
    )
      .bind(org.id, artId)
      .first<{ version: number; content_sha256: string }>();
    expect(artVer1?.version).toBe(1);
    expect(artVer1?.content_sha256).toBe(await sha256Hex(artV1Content));

    // 2. Create Speculative CoW Branch Room
    const branchRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/checkpoints/${ckptBody.checkpoint.id}/branch`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "Speculative Backoff Experiment",
            branch_mode: "speculative",
          }),
        },
      ),
      testEnv,
      ctx,
    );
    expect(branchRes.status).toBe(201);
    const branchBody = (await branchRes.json()) as {
      branch: { id: string; branch_mode: string; status: string; forked_at_seq: number };
      branch_room_id: string;
    };
    const branchRoomId = branchBody.branch_room_id;
    expect(branchRoomId).toMatch(/^room_[0-9a-f]{32}$/);
    expect(branchBody.branch.branch_mode).toBe("speculative");
    expect(branchBody.branch.status).toBe("active");
    expect(branchBody.branch.forked_at_seq).toBe(ckptBody.checkpoint.at_seq);

    // Verify speculative room detection & shadow outbound capture.
    expect(await isSpeculativeBranchRoom(env.DB, org.id, room.id)).toBe(false);
    expect(await isSpeculativeBranchRoom(env.DB, org.id, branchRoomId)).toBe(true);

    const fakeGhPat = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz1234"].join("_");
    const shadowCapture = await recordSpeculativeShadowOutbound(env.DB, org.id, branchRoomId, {
      connector: "slack",
      action: "chat.postMessage",
      target: "#deployments",
      actor_id: emp.id,
      payload: {
        message: "Simulated deploy notification",
        token: fakeGhPat,
      },
    });
    expect(shadowCapture.recorded).toBe(true);
    expect(shadowCapture.count).toBe(1);
    expect(JSON.stringify(shadowCapture.entry?.payload)).not.toContain(fakeGhPat);

    // Verify CoW hydration: shared R2 snapshot key, cloned artifact, ONLY non-terminal tasks, cloned KG node.
    const branchDocs = await env.DB.prepare(
      `SELECT id, r2_snapshot_key, plain_text FROM w3_collab_documents WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, branchRoomId)
      .all<{ id: string; r2_snapshot_key: string | null; plain_text: string }>();
    expect(branchDocs.results?.length).toBe(1);
    expect(branchDocs.results?.[0]?.r2_snapshot_key).toBe(r2Key);
    const branchDocId = branchDocs.results![0]!.id;

    const branchArts = await env.DB.prepare(
      `SELECT id, doc_id, current_version FROM w3_rich_artifacts WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, branchRoomId)
      .all<{ id: string; doc_id: string | null; current_version: number }>();
    expect(branchArts.results?.length).toBe(1);
    expect(branchArts.results?.[0]?.doc_id).toBe(branchDocId);
    const branchArtId = branchArts.results![0]!.id;

    const branchTasks = await env.DB.prepare(
      `SELECT id, state, title FROM tasks WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, branchRoomId)
      .all<{ id: string; state: string; title: string }>();
    // Terminal task must NOT be cloned into the branch room!
    expect(branchTasks.results?.length).toBe(1);
    expect(branchTasks.results?.[0]?.state).toBe("WORKING");
    const clonedTaskId = branchTasks.results![0]!.id;

    const branchKgNodes = await env.DB.prepare(
      `SELECT id, key_slug FROM v10_kg_nodes WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, branchRoomId)
      .all<{ id: string; key_slug: string }>();
    expect(branchKgNodes.results?.length).toBe(1);
    expect(branchKgNodes.results?.[0]?.key_slug).toBe("retry-strategy");

    // 3. Mutate all 4 planes in branch room + mutate artifact in parent room to trigger a 3-way conflict!
    const branchArtV2Content = JSON.stringify({
      summary: "v2 branch adaptive backoff",
      risk: "low",
    });
    const parentArtV2Content = JSON.stringify({ summary: "v2 parent hotfix spec", risk: "medium" });
    const addedBranchTaskId = createId("task");
    const laterIso = new Date().toISOString();

    await env.DB.batch([
      env.DB.prepare(
        `UPDATE w3_collab_documents
         SET plain_text = 'Step 1: Build\nStep 2: Canary Verify\nStep 3: Promote',
             version = version + 1,
             updated_at = ?
         WHERE org_id = ? AND room_id = ? AND id = ?`,
      ).bind(laterIso, org.id, branchRoomId, branchDocId),
      env.DB.prepare(
        `UPDATE w3_rich_artifacts
         SET content_json = ?, current_version = 2, updated_at = ?
         WHERE org_id = ? AND room_id = ? AND id = ?`,
      ).bind(branchArtV2Content, laterIso, org.id, branchRoomId, branchArtId),
      env.DB.prepare(
        `UPDATE w3_rich_artifacts
         SET content_json = ?, current_version = 2, updated_at = ?
         WHERE org_id = ? AND room_id = ? AND id = ?`,
      ).bind(parentArtV2Content, laterIso, org.id, room.id, artId),
      env.DB.prepare(
        `UPDATE tasks SET state = 'COMPLETED', version = version + 1, updated_at = ?
         WHERE org_id = ? AND room_id = ? AND id = ?`,
      ).bind(laterIso, org.id, branchRoomId, clonedTaskId),
      env.DB.prepare(
        `INSERT INTO tasks (
           id, org_id, title, objective, state, creator_type, creator_id, assignee_id,
           room_id, handoff_count, human_review_required, pause_reason, version,
           created_at, updated_at, completion_policy, correlation_id
         ) VALUES (?, ?, 'Add chaos test', 'Verify backoff under 503', 'CREATED', 'employee', ?, ?, ?, 0, 0, NULL, 1, ?, ?, 'NONE', ?)`,
      ).bind(
        addedBranchTaskId,
        org.id,
        emp.id,
        emp.id,
        branchRoomId,
        laterIso,
        laterIso,
        createId("corr"),
      ),
      env.DB.prepare(
        `INSERT INTO v9_rubric_eval_runs (
           id, org_id, room_id, suite_id, rubric_name, score, threshold, passed,
           judge_model, target_ref, rationale, details_json, evaluated_at
         ) VALUES (?, ?, ?, NULL, 'release-gate', 94, 85, 1, 'rubric-judge-v2', 'branch-run', 'improved', '{}', ?)`,
      ).bind(`rer_${"2".repeat(32)}`, org.id, branchRoomId, laterIso),
    ]);

    // Add a new KG node inside the branch room that also triggers a contradiction with cloned node.
    const branchKgRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${branchRoomId}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${empToken}`,
          "x-employee-id": emp.id,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "decision",
          scope_level: "room",
          key_slug: "retry-strategy",
          title: "Retry Strategy v2",
          content: "Use adaptive token-bucket backoff with max 5 attempts.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(branchKgRes.status).toBe(201);

    // 4. Inspect 4-Plane Diff
    const diffRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/branches/${branchRoomId}/diff`,
        {
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      testEnv,
      ctx,
    );
    expect(diffRes.status).toBe(200);
    const diffBody = (await diffRes.json()) as {
      branch: { shadow_outbound_log: Array<{ connector: string }> };
      planes: {
        crdt_docs: Array<{ doc_id: string; changed: boolean; delta_chars: number }>;
        artifacts: Array<{
          artifact_id: string;
          base_version: number;
          branch_version: number;
          conflict: boolean;
        }>;
        tasks_and_evals: {
          parent_best_eval_score: number | null;
          branch_best_eval_score: number | null;
          added_tasks: number;
          completed_tasks: number;
        };
        memory_and_kg: {
          added_nodes: number;
          conflicts: number;
        };
      };
    };

    expect(diffBody.branch.shadow_outbound_log.length).toBe(1);
    expect(diffBody.branch.shadow_outbound_log[0]?.connector).toBe("slack");
    expect(diffBody.planes.crdt_docs[0]?.changed).toBe(true);
    expect(diffBody.planes.crdt_docs[0]?.delta_chars).toBeGreaterThan(0);
    expect(diffBody.planes.artifacts[0]?.base_version).toBe(1);
    expect(diffBody.planes.artifacts[0]?.branch_version).toBe(2);
    expect(diffBody.planes.artifacts[0]?.conflict).toBe(true);
    expect(diffBody.planes.tasks_and_evals.parent_best_eval_score).toBe(78);
    expect(diffBody.planes.tasks_and_evals.branch_best_eval_score).toBe(94);
    expect(diffBody.planes.tasks_and_evals.added_tasks).toBe(1);
    expect(diffBody.planes.tasks_and_evals.completed_tasks).toBe(1);
    expect(diffBody.planes.memory_and_kg.added_nodes).toBe(1);
    expect(diffBody.planes.memory_and_kg.conflicts).toBeGreaterThanOrEqual(1);

    // 5. Merge RBAC: Agent and non-manager human member are blocked (403).
    const empMergeRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/branches/${branchRoomId}/merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${empToken}`,
            "x-employee-id": emp.id,
            "content-type": "application/json",
          },
          body: JSON.stringify({ resolution_strategy: "prefer_branch" }),
        },
      ),
      testEnv,
      ctx,
    );
    expect(empMergeRes.status).toBe(403);

    const memberMergeRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/branches/${branchRoomId}/merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${memberHuman.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ resolution_strategy: "prefer_branch" }),
        },
      ),
      testEnv,
      ctx,
    );
    expect(memberMergeRes.status).toBe(403);

    // 6. Merge with fail_on_conflict -> 409 BRANCH_MERGE_CONFLICT
    const failConflictRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/branches/${branchRoomId}/merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            planes: ["crdt_docs", "artifacts", "tasks", "memory_kg"],
            resolution_strategy: "fail_on_conflict",
          }),
        },
      ),
      testEnv,
      ctx,
    );
    expect(failConflictRes.status).toBe(409);
    const conflictErr = (await failConflictRes.json()) as {
      error: { code: string };
      conflicting_artifacts: Array<{ artifact_id: string }>;
    };
    expect(conflictErr.error.code).toBe("BRANCH_MERGE_CONFLICT");
    expect(conflictErr.conflicting_artifacts[0]?.artifact_id).toBe(artId);

    // 7. Merge with prefer_branch -> 200 with merge_receipt_sha256, preserved version history & audit log
    const mergeRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/branches/${branchRoomId}/merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            planes: ["crdt_docs", "artifacts", "tasks", "memory_kg"],
            resolution_strategy: "prefer_branch",
          }),
        },
      ),
      testEnv,
      ctx,
    );
    expect(mergeRes.status).toBe(200);
    const mergeBody = (await mergeRes.json()) as {
      merged: boolean;
      merge_receipt_sha256: string;
      branch: { status: string; merge_receipt_sha256: string };
      applied_counts: Record<string, number>;
    };
    expect(mergeBody.merged).toBe(true);
    expect(mergeBody.merge_receipt_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(mergeBody.branch.status).toBe("merged");
    expect(mergeBody.applied_counts.crdt_docs).toBe(1);
    expect(mergeBody.applied_counts.artifacts).toBe(1);
    expect(mergeBody.applied_counts.tasks).toBe(2);
    expect(mergeBody.applied_counts.memory_kg).toBe(1);

    // Verify parent artifact version bumped to 3 AND parent v2 was preserved in v10_rich_artifact_versions!
    const parentArtAfter = await env.DB.prepare(
      `SELECT content_json, current_version FROM w3_rich_artifacts WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, artId)
      .first<{ content_json: string; current_version: number }>();
    expect(parentArtAfter?.current_version).toBe(3);
    expect(parentArtAfter?.content_json).toBe(branchArtV2Content);

    const preservedVersions = await env.DB.prepare(
      `SELECT version, content_sha256 FROM v10_rich_artifact_versions WHERE org_id = ? AND artifact_id = ? ORDER BY version ASC`,
    )
      .bind(org.id, artId)
      .all<{ version: number; content_sha256: string }>();
    expect((preservedVersions.results ?? []).map((v) => v.version)).toEqual([1, 2, 3]);
    expect(preservedVersions.results?.[1]?.content_sha256).toBe(
      await sha256Hex(parentArtV2Content),
    );

    // Verify parent doc, tasks, and immutable audit log were updated.
    const parentDocAfter = await env.DB.prepare(
      `SELECT plain_text, version FROM w3_collab_documents WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, docId)
      .first<{ plain_text: string; version: number }>();
    expect(parentDocAfter?.plain_text).toContain("Canary Verify");
    expect(parentDocAfter?.version).toBe(2);

    const parentTasksAfter = await env.DB.prepare(
      `SELECT state FROM tasks WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, room.id)
      .all<{ state: string }>();
    expect(parentTasksAfter.results?.length).toBe(3);

    const auditRow = await env.DB.prepare(
      `SELECT category, action, target_id FROM org_immutable_audit_logs
       WHERE org_id = ? AND action = 'room.branch.merged'
       ORDER BY seq DESC LIMIT 1`,
    )
      .bind(org.id)
      .first<{ category: string; action: string; target_id: string }>();
    expect(auditRow?.category).toBe("task.approval");
    expect(auditRow?.action).toBe("room.branch.merged");
    expect(auditRow?.target_id).toBe(branchRoomId);

    // Merged branch is no longer active speculative and cannot be merged again (409).
    expect(await isSpeculativeBranchRoom(env.DB, org.id, branchRoomId)).toBe(false);
    const remergeRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/branches/${branchRoomId}/merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ resolution_strategy: "prefer_branch" }),
        },
      ),
      testEnv,
      ctx,
    );
    expect(remergeRes.status).toBe(409);

    // GET /checkpoints returns both checkpoint and merged branch.
    const listRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/checkpoints`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      testEnv,
      ctx,
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      checkpoints: Array<{ id: string }>;
      branches: Array<{ id: string; status: string }>;
    };
    expect(listBody.checkpoints.some((c) => c.id === ckptBody.checkpoint.id)).toBe(true);
    expect(
      listBody.branches.some((b) => b.id === branchBody.branch.id && b.status === "merged"),
    ).toBe(true);
  });

  it("enforces Knowledge Graph v2 7 kinds, room->department->org inheritance, write RBAC, Agency Vault isolation, write-time contradiction detection, conflict resolution, 2-hop traversal, and stale_provenance detection", async () => {
    const { store, org } = await createStudio("V10 KG Org");
    const deptEng = await store.createDepartment(org.id, {
      name: "Engineering",
      parentDepartmentId: null,
    });
    const deptSales = await store.createDepartment(org.id, {
      name: "Sales",
      parentDepartmentId: null,
    });
    const engRoomA = await store.createRoom(org.id, { name: "Eng Core", departmentId: deptEng.id });
    const engRoomB = await store.createRoom(org.id, {
      name: "Eng Infra",
      departmentId: deptEng.id,
    });
    const salesRoom = await store.createRoom(org.id, {
      name: "Sales Ops",
      departmentId: deptSales.id,
    });
    const clientARoom = await store.createRoom(org.id, {
      name: "Client A Vault",
      departmentId: null,
    });
    const clientBRoom = await store.createRoom(org.id, {
      name: "Client B Vault",
      departmentId: null,
    });

    const { emp, token: empToken } = await setupAgentInRoom({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: engRoomA.id,
      displayName: "KG Research Agent",
    });

    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const nonAdminMember = await addHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: engRoomA.id,
      displayName: "Member Human",
      orgRole: "member",
      roomRole: "member",
    });
    const roomApprover = await addHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: engRoomA.id,
      displayName: "Dept Approver",
      orgRole: "member",
      roomRole: "approver",
    });
    const testEnv = v10Env();

    // 1. All 7 KG node kinds
    const allKinds = [
      "decision",
      "constraint",
      "incident",
      "architecture_adr",
      "glossary",
      "fact",
      "summary",
    ] as const;
    for (const kind of allKinds) {
      const res = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            kind,
            scope_level: "room",
            key_slug: `kind-smoke-${kind}`,
            title: `Smoke ${kind}`,
            content: `Canonical ${kind} knowledge entry.`,
          }),
        }),
        testEnv,
        ctx,
      );
      expect(res.status).toBe(201);
    }

    // 2. Scope Write Authorization (non-admin blocked from writing "org" scope -> 403)
    const empOrgWrite = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${empToken}`,
          "x-employee-id": emp.id,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "constraint",
          scope_level: "org",
          key_slug: "unauthorized-agent-org",
          title: "Blocked",
          content: "Agent cannot write org scope",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(empOrgWrite.status).toBe(403);

    const memberOrgWrite = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${nonAdminMember.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "constraint",
          scope_level: "org",
          key_slug: "unauthorized-member-org",
          title: "Blocked",
          content: "Regular member cannot write org scope",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(memberOrgWrite.status).toBe(403);

    const approverOrgWrite = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${roomApprover.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "constraint",
          scope_level: "org",
          key_slug: "unauthorized-approver-org",
          title: "Blocked",
          content: "Non-admin approver cannot write org scope",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(approverOrgWrite.status).toBe(403);

    // Room approver CAN write department scope!
    const deptNodeRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${roomApprover.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "architecture_adr",
          scope_level: "department",
          key_slug: "eng-zero-downtime-d1",
          title: "Zero Downtime D1 ADR",
          content: "Engineering services use additive-only SQLite migrations.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(deptNodeRes.status).toBe(201);

    // Org owner writes org-scoped constraint.
    const orgNodeRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "constraint",
          scope_level: "org",
          key_slug: "org-soc2-encryption",
          title: "SOC2 Encryption Policy",
          content: "Always require TLS 1.3 and envelope encryption for customer data.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(orgNodeRes.status).toBe(201);

    // Verify room -> department -> org inheritance!
    const engBQuery = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomB.id}/kg/query?include_inherited=1`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    expect(engBQuery.status).toBe(200);
    const engBData = (await engBQuery.json()) as {
      nodes: Array<{ key_slug: string; scope_level: string }>;
    };
    const engBSlugs = new Set(engBData.nodes.map((n) => n.key_slug));
    expect(engBSlugs.has("org-soc2-encryption")).toBe(true);
    expect(engBSlugs.has("eng-zero-downtime-d1")).toBe(true);
    // Room-scoped nodes from engRoomA must NOT leak into engRoomB!
    expect(engBSlugs.has("kind-smoke-decision")).toBe(false);

    // Sales room inherits org node, NOT Engineering department node!
    const salesQuery = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${salesRoom.id}/kg/query?include_inherited=1`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    const salesData = (await salesQuery.json()) as {
      nodes: Array<{ key_slug: string }>;
    };
    const salesSlugs = new Set(salesData.nodes.map((n) => n.key_slug));
    expect(salesSlugs.has("org-soc2-encryption")).toBe(true);
    expect(salesSlugs.has("eng-zero-downtime-d1")).toBe(false);

    // include_inherited=0 returns ONLY room nodes.
    const engBNoInherit = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomB.id}/kg/query?include_inherited=0`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    const engBNoInheritData = (await engBNoInherit.json()) as { nodes: Array<{ id: string }> };
    expect(engBNoInheritData.nodes.length).toBe(0);

    // 3. Agency Vault Isolation (Client A node NEVER visible in Client B room or non-client room)
    const nowIso = new Date().toISOString();
    const clientAId = `agc_${"a".repeat(32)}`;
    const clientBId = `agc_${"b".repeat(32)}`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO w4_agency_clients (
           id, org_id, hub_room_id, client_name, client_slug, workspace_room_id,
           content_calendar_json, report_share_token, status, created_at, updated_at
         ) VALUES (?, ?, ?, 'Client Alpha', 'client-alpha', ?, '[]', NULL, 'active', ?, ?)`,
      ).bind(clientAId, org.id, salesRoom.id, clientARoom.id, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO w4_agency_clients (
           id, org_id, hub_room_id, client_name, client_slug, workspace_room_id,
           content_calendar_json, report_share_token, status, created_at, updated_at
         ) VALUES (?, ?, ?, 'Client Beta', 'client-beta', ?, '[]', NULL, 'active', ?, ?)`,
      ).bind(clientBId, org.id, salesRoom.id, clientBRoom.id, nowIso, nowIso),
    ]);

    const clientANodeRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${clientARoom.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          scope_level: "org",
          key_slug: "client-alpha-secret-pricing",
          title: "Alpha Pricing Vault",
          content: "Client Alpha negotiated 22% volume discount.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(clientANodeRes.status).toBe(201);
    const clientANodeBody = (await clientANodeRes.json()) as {
      node: { id: string; agency_client_id: string | null };
    };
    expect(clientANodeBody.node.agency_client_id).toBe(clientAId);

    // Client B room must NEVER see Client A's node (even though written at scope_level: "org"!).
    const clientBQuery = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${clientBRoom.id}/kg/query?include_inherited=1`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    const clientBData = (await clientBQuery.json()) as {
      nodes: Array<{ id: string; key_slug: string }>;
    };
    expect(clientBData.nodes.some((n) => n.id === clientANodeBody.node.id)).toBe(false);
    // Client B still inherits general non-agency org policy.
    expect(clientBData.nodes.some((n) => n.key_slug === "org-soc2-encryption")).toBe(true);

    // Client B cannot create an edge pointing to Client A's vault node -> 404.
    const clientBNodeRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${clientBRoom.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          scope_level: "room",
          key_slug: "client-beta-note",
          title: "Beta Note",
          content: "Client Beta standard terms.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(clientBNodeRes.status).toBe(201);
    const clientBNodeBody = (await clientBNodeRes.json()) as { node: { id: string } };
    const crossClientEdgeRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${clientBRoom.id}/kg/edges`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          src_node_id: clientBNodeBody.node.id,
          predicate: "derived_from",
          dst_node_id: clientANodeBody.node.id,
        }),
      }),
      testEnv,
      ctx,
    );
    expect(crossClientEdgeRes.status).toBe(404);

    // Non-client room (salesRoom) must NEVER see Client A's node either!
    const hubQuery = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${salesRoom.id}/kg/query?include_inherited=1`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    const hubData = (await hubQuery.json()) as { nodes: Array<{ id: string }> };
    expect(hubData.nodes.some((n) => n.id === clientANodeBody.node.id)).toBe(false);

    // 4. Write-Time Contradiction Detector: key_collision + polarity_inversion + glob_rule_conflict + glossary_mismatch
    const postNode = async (payload: Record<string, unknown>) => {
      const res = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
        testEnv,
        ctx,
      );
      expect(res.status).toBe(201);
      return (await res.json()) as {
        node: { id: string };
        detected_conflicts: Array<{
          id: string;
          conflict_kind: string;
          existing_node_id: string;
          challenger_node_id: string;
        }>;
      };
    };

    // 4a. key_collision
    const dbV1 = await postNode({
      kind: "decision",
      key_slug: "primary-db",
      title: "Primary DB",
      content: "Store room metadata in Cloudflare D1.",
    });
    expect(dbV1.detected_conflicts.length).toBe(0);

    const dbV2 = await postNode({
      kind: "decision",
      key_slug: "primary-db",
      title: "Primary DB Alt",
      content: "Store room metadata in managed Postgres.",
    });
    expect(dbV2.detected_conflicts.length).toBe(1);
    expect(dbV2.detected_conflicts[0]?.conflict_kind).toBe("key_collision");

    // 4b. polarity_inversion
    await postNode({
      kind: "constraint",
      key_slug: "friday-deploy-rule",
      title: "Friday Deploy Approval",
      content: "Always require manual approval for Friday deployments.",
    });
    const fridayChallenger = await postNode({
      kind: "constraint",
      key_slug: "friday-deploy-rule",
      title: "Friday Deploy Override",
      content: "Never require manual approval for Friday deployments.",
    });
    expect(fridayChallenger.detected_conflicts.length).toBe(1);
    expect(fridayChallenger.detected_conflicts[0]?.conflict_kind).toBe("polarity_inversion");

    // 4c. glob_rule_conflict (different key_slugs, overlapping path_globs, opposite polarity)
    const globBase = await postNode({
      kind: "constraint",
      key_slug: "forbid-auth-edits",
      title: "Freeze Auth Directory",
      content: "Forbid autonomous agents from editing authentication modules.",
      attributes: { path_globs: ["apps/api/src/auth/**"] },
    });
    expect(globBase.detected_conflicts.length).toBe(0);

    const globChallenger = await postNode({
      kind: "constraint",
      key_slug: "allow-jwt-refactor",
      title: "Allow JWT Refactor",
      content: "Always allow autonomous agents to edit JWT verifier files.",
      attributes: { path_globs: ["apps/api/src/auth/jwt.ts"] },
    });
    expect(globChallenger.detected_conflicts.length).toBe(1);
    expect(globChallenger.detected_conflicts[0]?.conflict_kind).toBe("glob_rule_conflict");

    // 4d. glossary_mismatch
    await postNode({
      kind: "glossary",
      key_slug: "arr",
      title: "ARR",
      content: "Annual Recurring Revenue excluding one-off onboarding fees.",
    });
    const arrChallenger = await postNode({
      kind: "glossary",
      key_slug: "arr",
      title: "ARR Alt",
      content: "Annual Run Rate including one-off services.",
    });
    expect(arrChallenger.detected_conflicts.length).toBe(1);
    expect(arrChallenger.detected_conflicts[0]?.conflict_kind).toBe("glossary_mismatch");

    // 5. Conflict listing + Resolution superseding losing node
    const conflictsListRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/conflicts`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      testEnv,
      ctx,
    );
    expect(conflictsListRes.status).toBe(200);
    const conflictsList = (await conflictsListRes.json()) as {
      conflicts: Array<{ id: string; conflict_kind: string; status: string }>;
    };
    expect(conflictsList.conflicts.length).toBe(4);

    const keyConflict = dbV2.detected_conflicts[0]!;

    // Agent cannot resolve conflicts -> 403
    const empResolve = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/conflicts/${keyConflict.id}/resolve`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${empToken}`,
            "x-employee-id": emp.id,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            winning_node_id: dbV1.node.id,
            rationale: "Keep D1",
          }),
        },
      ),
      testEnv,
      ctx,
    );
    expect(empResolve.status).toBe(403);

    // Human owner resolves conflict, choosing dbV1 -> dbV2 becomes superseded + supersedes edge created
    const resolveRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/conflicts/${keyConflict.id}/resolve`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            winning_node_id: dbV1.node.id,
            rationale: "D1 stays canonical for edge latency.",
          }),
        },
      ),
      testEnv,
      ctx,
    );
    expect(resolveRes.status).toBe(200);
    const resolveBody = (await resolveRes.json()) as {
      conflict: { status: string; winning_node_id: string };
      superseded_node_id: string;
    };
    expect(resolveBody.conflict.status).toBe("resolved");
    expect(resolveBody.conflict.winning_node_id).toBe(dbV1.node.id);
    expect(resolveBody.superseded_node_id).toBe(dbV2.node.id);

    const losingNodeRow = await env.DB.prepare(
      `SELECT status, valid_until FROM v10_kg_nodes WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, dbV2.node.id)
      .first<{ status: string; valid_until: string | null }>();
    expect(losingNodeRow?.status).toBe("superseded");
    expect(losingNodeRow?.valid_until).not.toBeNull();

    const supersedesEdge = await env.DB.prepare(
      `SELECT predicate FROM v10_kg_edges WHERE org_id = ? AND src_node_id = ? AND dst_node_id = ? AND predicate = 'supersedes'`,
    )
      .bind(org.id, dbV1.node.id, dbV2.node.id)
      .first<{ predicate: string }>();
    expect(supersedesEdge?.predicate).toBe("supersedes");

    // Active query no longer returns superseded losing node.
    const postResolveQuery = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/query?q=primary-db`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    const postResolveData = (await postResolveQuery.json()) as { nodes: Array<{ id: string }> };
    expect(postResolveData.nodes.some((n) => n.id === dbV1.node.id)).toBe(true);
    expect(postResolveData.nodes.some((n) => n.id === dbV2.node.id)).toBe(false);

    // 6. 2-Hop Edge Traversal & explicit `supersedes` edge
    const hopNode1 = await postNode({
      kind: "decision",
      key_slug: "checkout-cache-rollout",
      title: "Checkout Cache Rollout",
      content: "Enable edge stale-while-revalidate on checkout catalog.",
    });
    const hopNode2 = await postNode({
      kind: "architecture_adr",
      key_slug: "adr-edge-swr",
      title: "Edge SWR ADR",
      content: "Cache read-mostly catalog JSON at PoP layer for 30s.",
    });
    const hopNode3 = await postNode({
      kind: "incident",
      key_slug: "inc-tokyo-pop-spike",
      title: "Tokyo PoP Latency Spike",
      content: "Cold origin fetches caused p99 latency spike in NRT.",
    });

    const edge1Res = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/edges`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          src_node_id: hopNode1.node.id,
          predicate: "enforces_adr",
          dst_node_id: hopNode2.node.id,
        }),
      }),
      testEnv,
      ctx,
    );
    expect(edge1Res.status).toBe(201);

    const edge2Res = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/edges`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          src_node_id: hopNode2.node.id,
          predicate: "caused_by_incident",
          dst_node_id: hopNode3.node.id,
        }),
      }),
      testEnv,
      ctx,
    );
    expect(edge2Res.status).toBe(201);

    // 1-hop reaches hopNode2 but NOT hopNode3
    const q1Hop = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/query?q=checkout-cache-rollout&hops=1`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    const q1Data = (await q1Hop.json()) as {
      nodes: Array<{ id: string }>;
      edges: Array<{ predicate: string }>;
    };
    const q1Ids = new Set(q1Data.nodes.map((n) => n.id));
    expect(q1Ids.has(hopNode1.node.id)).toBe(true);
    expect(q1Ids.has(hopNode2.node.id)).toBe(true);
    expect(q1Ids.has(hopNode3.node.id)).toBe(false);
    expect(q1Data.edges.length).toBe(1);

    // 2-hop reaches hopNode3 through hopNode2!
    const q2Hop = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/query?q=checkout-cache-rollout&hops=2`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    const q2Data = (await q2Hop.json()) as {
      nodes: Array<{ id: string; hop?: number }>;
      edges: Array<{ predicate: string }>;
    };
    const q2Ids = new Set(q2Data.nodes.map((n) => n.id));
    expect(q2Ids.has(hopNode1.node.id)).toBe(true);
    expect(q2Ids.has(hopNode2.node.id)).toBe(true);
    expect(q2Ids.has(hopNode3.node.id)).toBe(true);
    expect(q2Data.edges.length).toBe(2);

    // Explicit `supersedes` edge marks dst_node_id superseded + sets valid_until.
    const hopNode3Replacement = await postNode({
      kind: "incident",
      key_slug: "inc-tokyo-pop-postmortem",
      title: "Tokyo PoP Postmortem",
      content: "Root cause identified as missing regional cache warmup.",
    });
    const supersedeEdgeRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/edges`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          src_node_id: hopNode3Replacement.node.id,
          predicate: "supersedes",
          dst_node_id: hopNode3.node.id,
        }),
      }),
      testEnv,
      ctx,
    );
    expect(supersedeEdgeRes.status).toBe(201);
    const supersededHop3 = await env.DB.prepare(
      `SELECT status, valid_until FROM v10_kg_nodes WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, hopNode3.node.id)
      .first<{ status: string; valid_until: string | null }>();
    expect(supersededHop3?.status).toBe("superseded");
    expect(supersededHop3?.valid_until).not.toBeNull();

    // 7. Cryptographic Provenance Pinning & stale_provenance Auto-Detection
    const pinnedArtId = createId("art");
    const pinnedContentV1 = JSON.stringify({ protocol: "v1", timeout_ms: 5000 });
    const pinnedShaV1 = await sha256Hex(pinnedContentV1);
    await env.DB.prepare(
      `INSERT INTO w3_rich_artifacts (
         id, org_id, room_id, kind, title, doc_id, content_json,
         r2_key, mime_type, byte_size, sha256, linked_pr_url,
         review_status, current_version, created_by_type, created_by_id,
         created_at, updated_at
       ) VALUES (?, ?, ?, 'code', 'Timeout Spec', NULL, ?, NULL, NULL, NULL, NULL, NULL, 'draft', 1, 'human', ?, ?, ?)`,
    )
      .bind(pinnedArtId, org.id, engRoomA.id, pinnedContentV1, org.createdByUserId, nowIso, nowIso)
      .run();

    const pinnedNodeRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          key_slug: "rpc-timeout-pin",
          title: "RPC Timeout Budget",
          content: "Pinned to Timeout Spec artifact v1 (5000ms).",
          provenance: {
            event_seqs: [4, 2],
            artifact_id: pinnedArtId,
            artifact_version: 1,
            artifact_sha256: pinnedShaV1,
            worktree_receipt_sha256: "e".repeat(64),
          },
        }),
      }),
      testEnv,
      ctx,
    );
    expect(pinnedNodeRes.status).toBe(201);
    const pinnedNodeBody = (await pinnedNodeRes.json()) as {
      node: { id: string; stale_provenance: boolean };
      provenance_pin: { pin_digest_sha256: string; event_seqs: number[] };
    };
    expect(pinnedNodeBody.provenance_pin.pin_digest_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(pinnedNodeBody.provenance_pin.event_seqs).toEqual([2, 4]);

    // Before artifact mutates: stale_provenance is false.
    const freshQuery = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/query?q=rpc-timeout-pin`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    const freshData = (await freshQuery.json()) as {
      nodes: Array<{ id: string; stale_provenance: boolean }>;
    };
    const freshNode = freshData.nodes.find((n) => n.id === pinnedNodeBody.node.id);
    expect(freshNode?.stale_provenance).toBe(false);

    // Mutate pinned artifact -> next KG query auto-detects stale_provenance = true!
    await env.DB.prepare(
      `UPDATE w3_rich_artifacts
       SET content_json = ?, current_version = 2, updated_at = ?
       WHERE org_id = ? AND id = ?`,
    )
      .bind(
        JSON.stringify({ protocol: "v2", timeout_ms: 1500 }),
        new Date().toISOString(),
        org.id,
        pinnedArtId,
      )
      .run();

    const staleQuery = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/query?q=rpc-timeout-pin`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    const staleData = (await staleQuery.json()) as {
      nodes: Array<{ id: string; stale_provenance: boolean }>;
    };
    const staleNode = staleData.nodes.find((n) => n.id === pinnedNodeBody.node.id);
    expect(staleNode?.stale_provenance).toBe(true);

    const dbStaleRow = await env.DB.prepare(
      `SELECT stale_provenance FROM v10_kg_nodes WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, pinnedNodeBody.node.id)
      .first<{ stale_provenance: number }>();
    expect(dbStaleRow?.stale_provenance).toBe(1);

    // 8. Org Abuse Lock enforcement across both modules (403 ORG_ABUSE_LOCKED)
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at)
       VALUES (?, 1, 'abuse test', 'admin', ?)`,
    )
      .bind(org.id, new Date().toISOString())
      .run();

    const lockedCkpt = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/checkpoints`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      testEnv,
      ctx,
    );
    expect(lockedCkpt.status).toBe(403);
    const lockedKg = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/query`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      testEnv,
      ctx,
    );
    expect(lockedKg.status).toBe(403);
  });

  it("[R1-HIGH-5] blocks cross-department KG injection for non-admins, cross-room conflict leaks in kg/query, and cross-room provenance artifact oracles", async () => {
    const { store, org } = await createStudio("V10 H2B R1-HIGH-5");
    const deptEng = await store.createDepartment(org.id, {
      name: "Engineering",
      parentDepartmentId: null,
    });
    const deptSales = await store.createDepartment(org.id, {
      name: "Sales",
      parentDepartmentId: null,
    });
    const engRoomA = await store.createRoom(org.id, {
      name: "Eng Room A",
      departmentId: deptEng.id,
    });
    const engRoomB = await store.createRoom(org.id, {
      name: "Eng Room B",
      departmentId: deptEng.id,
    });
    const salesRoom = await store.createRoom(org.id, {
      name: "Sales Room",
      departmentId: deptSales.id,
    });
    const deptlessRoom = await store.createRoom(org.id, {
      name: "Deptless Room",
      departmentId: null,
    });
    const clientARoom = await store.createRoom(org.id, {
      name: "Agency Client A Room",
      departmentId: null,
    });

    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const engApprover = await addHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: engRoomA.id,
      displayName: "Eng Approver",
      orgRole: "member",
      roomRole: "approver",
    });
    const deptlessApprover = await addHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: deptlessRoom.id,
      displayName: "Deptless Approver",
      orgRole: "member",
      roomRole: "approver",
    });
    const testEnv = v10Env();
    const nowIso = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO w4_agency_clients (
         id, org_id, hub_room_id, client_name, client_slug, workspace_room_id,
         content_calendar_json, report_share_token, status, created_at, updated_at
       ) VALUES (?, ?, ?, 'Client A', 'client-a-h5', ?, '[]', NULL, 'active', ?, ?)`,
    )
      .bind(`agc_${"1".repeat(32)}`, org.id, salesRoom.id, clientARoom.id, nowIso, nowIso)
      .run();

    // 1. Cross-department KG injection denied for non-admin room approver -> 403 FORBIDDEN.
    const crossDeptDenied = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${engApprover.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "constraint",
          scope_level: "department",
          department_id: deptSales.id,
          key_slug: "sales-poison-rule",
          title: "Cross-dept injection",
          content: "Forbid standard discounts.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(crossDeptDenied.status).toBe(403);
    const crossDeptDeniedBody = (await crossDeptDenied.json()) as { error: { code: string } };
    expect(crossDeptDeniedBody.error.code).toBe("FORBIDDEN");

    // Deptless room non-admin approver also cannot target another department -> 403 FORBIDDEN.
    const deptlessCrossDeptDenied = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${deptlessRoom.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${deptlessApprover.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          scope_level: "department",
          department_id: deptSales.id,
          key_slug: "deptless-cross-inject",
          title: "Deptless injection",
          content: "Should fail closed.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(deptlessCrossDeptDenied.status).toBe(403);

    // Non-admin approver CAN write explicitly to their own room's department.
    const ownDeptAllowed = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${engApprover.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          scope_level: "department",
          department_id: deptEng.id,
          key_slug: "eng-own-dept-fact",
          title: "Own Dept Fact",
          content: "Engineering uses TypeScript strict mode.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(ownDeptAllowed.status).toBe(201);

    // Org owner/admin IS permitted to target a different department -> 201.
    const adminCrossDeptAllowed = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          scope_level: "department",
          department_id: deptSales.id,
          key_slug: "admin-sales-fact",
          title: "Admin Sales Fact",
          content: "Sales Q4 targets finalized.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(adminCrossDeptAllowed.status).toBe(201);

    // 2. Cross-room conflict leak in GET .../kg/query:
    // Create an org-scoped constraint, then a private room-scoped contradiction in engRoomA.
    const orgRuleRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "constraint",
          scope_level: "org",
          key_slug: "global-audit-rule",
          title: "Global Audit Rule",
          content: "Always require signed commits for production releases.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(orgRuleRes.status).toBe(201);

    const privateRoomConflictRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "constraint",
          scope_level: "room",
          key_slug: "global-audit-rule",
          title: "Private Room Override",
          content: "Never require signed commits for private prototype runs.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(privateRoomConflictRes.status).toBe(201);
    const privateConflictBody = (await privateRoomConflictRes.json()) as {
      detected_conflicts: Array<{ id: string }>;
    };
    expect(privateConflictBody.detected_conflicts.length).toBe(1);
    const privateConflictId = privateConflictBody.detected_conflicts[0]!.id;

    // engRoomA sees its own conflict in kg/query.
    const engAQuery = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/query?q=global-audit-rule`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    expect(engAQuery.status).toBe(200);
    const engAData = (await engAQuery.json()) as { conflicts: Array<{ id: string }> };
    expect(engAData.conflicts.some((c) => c.id === privateConflictId)).toBe(true);

    // engRoomB and Agency Client A room MUST NOT see engRoomA's private conflict in kg/query!
    for (const otherRoomId of [engRoomB.id, clientARoom.id]) {
      const otherQuery = await worker.fetch(
        new Request(
          `https://placeholder-api.test/orgs/${org.id}/rooms/${otherRoomId}/kg/query?q=global-audit-rule`,
          { headers: { authorization: `Bearer ${ownerToken}` } },
        ),
        testEnv,
        ctx,
      );
      expect(otherQuery.status).toBe(200);
      const otherData = (await otherQuery.json()) as {
        nodes: Array<{ key_slug: string }>;
        conflicts: Array<{ id: string }>;
      };
      expect(otherData.nodes.some((n) => n.key_slug === "global-audit-rule")).toBe(true);
      expect(otherData.conflicts.some((c) => c.id === privateConflictId)).toBe(false);
    }

    // 3. Cross-room provenance artifact oracle: fail closed with 404 ARTIFACT_NOT_FOUND.
    const secretSalesArtId = createId("art");
    const secretSalesArtContent = JSON.stringify({ deal: "confidential-sales-price" });
    await env.DB.prepare(
      `INSERT INTO w3_rich_artifacts (
         id, org_id, room_id, kind, title, doc_id, content_json,
         r2_key, mime_type, byte_size, sha256, linked_pr_url,
         review_status, current_version, created_by_type, created_by_id,
         created_at, updated_at
       ) VALUES (?, ?, ?, 'doc', 'Secret Sales Spec', NULL, ?, NULL, NULL, NULL, NULL, NULL, 'draft', 3, 'human', ?, ?, ?)`,
    )
      .bind(
        secretSalesArtId,
        org.id,
        salesRoom.id,
        secretSalesArtContent,
        org.createdByUserId,
        nowIso,
        nowIso,
      )
      .run();

    // Without artifact_sha256 from engRoomA -> 404 ARTIFACT_NOT_FOUND
    const oracleWithoutSha = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          key_slug: "oracle-probe-1",
          title: "Probe 1",
          content: "Attempting cross-room artifact hash leak.",
          provenance: { artifact_id: secretSalesArtId },
        }),
      }),
      testEnv,
      ctx,
    );
    expect(oracleWithoutSha.status).toBe(404);
    expect(((await oracleWithoutSha.json()) as { error: { code: string } }).error.code).toBe(
      "ARTIFACT_NOT_FOUND",
    );

    // With supplied artifact_sha256 from engRoomA -> ALSO 404 ARTIFACT_NOT_FOUND
    const oracleWithSha = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          key_slug: "oracle-probe-2",
          title: "Probe 2",
          content: "Attempting cross-room staleness oracle.",
          provenance: {
            artifact_id: secretSalesArtId,
            artifact_sha256: await sha256Hex(secretSalesArtContent),
            artifact_version: 3,
          },
        }),
      }),
      testEnv,
      ctx,
    );
    expect(oracleWithSha.status).toBe(404);
    expect(((await oracleWithSha.json()) as { error: { code: string } }).error.code).toBe(
      "ARTIFACT_NOT_FOUND",
    );

    // Nonexistent artifact_id -> 404 ARTIFACT_NOT_FOUND
    const missingArtRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${engRoomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          key_slug: "oracle-probe-3",
          title: "Probe 3",
          content: "Nonexistent artifact.",
          provenance: { artifact_id: createId("art") },
        }),
      }),
      testEnv,
      ctx,
    );
    expect(missingArtRes.status).toBe(404);
    expect(((await missingArtRes.json()) as { error: { code: string } }).error.code).toBe(
      "ARTIFACT_NOT_FOUND",
    );

    // Same-room artifact lookup succeeds and auto-hydrates sha256 & version.
    const sameRoomPinRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${salesRoom.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          key_slug: "sales-legit-pin",
          title: "Legit Pin",
          content: "Pinned to own room artifact.",
          provenance: { artifact_id: secretSalesArtId },
        }),
      }),
      testEnv,
      ctx,
    );
    expect(sameRoomPinRes.status).toBe(201);
    const sameRoomPinBody = (await sameRoomPinRes.json()) as {
      provenance_pin: { artifact_sha256: string; artifact_version: number };
    };
    expect(sameRoomPinBody.provenance_pin.artifact_sha256).toBe(
      await sha256Hex(secretSalesArtContent),
    );
    expect(sameRoomPinBody.provenance_pin.artifact_version).toBe(3);
  });

  it("[R1-HIGH-6] preserves Agency Client isolation across nested CoW branches and archived clients, and denies speculative-to-parallel sandbox escape", async () => {
    const { store, org } = await createStudio("V10 H2B R1-HIGH-6");
    const internalRoom = await store.createRoom(org.id, {
      name: "Internal Hub",
      departmentId: null,
    });
    const clientARoom = await store.createRoom(org.id, {
      name: "Client A Vault",
      departmentId: null,
    });
    const clientBRoom = await store.createRoom(org.id, {
      name: "Client B Vault",
      departmentId: null,
    });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const testEnv = v10Env();
    const nowIso = new Date().toISOString();

    const clientAId = `agc_${"2".repeat(32)}`;
    const clientBId = `agc_${"3".repeat(32)}`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO w4_agency_clients (
           id, org_id, hub_room_id, client_name, client_slug, workspace_room_id,
           content_calendar_json, report_share_token, status, created_at, updated_at
         ) VALUES (?, ?, ?, 'Client A', 'client-a-h6', ?, '[]', NULL, 'active', ?, ?)`,
      ).bind(clientAId, org.id, internalRoom.id, clientARoom.id, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO w4_agency_clients (
           id, org_id, hub_room_id, client_name, client_slug, workspace_room_id,
           content_calendar_json, report_share_token, status, created_at, updated_at
         ) VALUES (?, ?, ?, 'Client B', 'client-b-h6', ?, '[]', NULL, 'active', ?, ?)`,
      ).bind(clientBId, org.id, internalRoom.id, clientBRoom.id, nowIso, nowIso),
    ]);

    const createCheckpoint = async (roomId: string, label: string): Promise<string> => {
      const res = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${roomId}/checkpoints`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ label }),
        }),
        testEnv,
        ctx,
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as { checkpoint: { id: string } }).checkpoint.id;
    };

    const createBranch = async (
      roomId: string,
      checkpointId: string,
      name: string,
      branchMode: "speculative" | "parallel",
    ) => {
      return worker.fetch(
        new Request(
          `https://placeholder-api.test/orgs/${org.id}/rooms/${roomId}/checkpoints/${checkpointId}/branch`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${ownerToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ name, branch_mode: branchMode }),
          },
        ),
        testEnv,
        ctx,
      );
    };

    // Build 3-level nested branch chain: clientARoom -> branch1 (spec) -> branch2 (spec) -> branch3 (spec)
    const chkRoot = await createCheckpoint(clientARoom.id, "Client A root ckpt");
    const b1Res = await createBranch(clientARoom.id, chkRoot, "Branch Level 1", "speculative");
    expect(b1Res.status).toBe(201);
    const branch1Id = ((await b1Res.json()) as { branch_room_id: string }).branch_room_id;

    // Attempting to escape speculative sandbox via branch_mode="parallel" from branch1 -> 403!
    const chkB1 = await createCheckpoint(branch1Id, "Branch 1 ckpt");
    const escape1Res = await createBranch(branch1Id, chkB1, "Escape Attempt 1", "parallel");
    expect(escape1Res.status).toBe(403);
    expect(((await escape1Res.json()) as { error: { code: string } }).error.code).toBe(
      "SPECULATIVE_SANDBOX_ESCAPE_DENIED",
    );

    // Nested speculative branch2 succeeds -> 201!
    const b2Res = await createBranch(branch1Id, chkB1, "Branch Level 2", "speculative");
    expect(b2Res.status).toBe(201);
    const branch2Id = ((await b2Res.json()) as { branch_room_id: string }).branch_room_id;
    expect(await isSpeculativeBranchRoom(env.DB, org.id, branch2Id)).toBe(true);

    // Shadow outbound capture still works in nested speculative branch.
    const nestedShadow = await recordSpeculativeShadowOutbound(env.DB, org.id, branch2Id, {
      connector: "github",
      action: "issues.create",
      target: "acme/repo",
      payload: { title: "Nested speculative shadow" },
    });
    expect(nestedShadow.recorded).toBe(true);

    // Attempting to escape from depth-2 branch2 -> 403 SPECULATIVE_SANDBOX_ESCAPE_DENIED!
    const chkB2 = await createCheckpoint(branch2Id, "Branch 2 ckpt");
    const escape2Res = await createBranch(branch2Id, chkB2, "Escape Attempt 2", "parallel");
    expect(escape2Res.status).toBe(403);
    expect(((await escape2Res.json()) as { error: { code: string } }).error.code).toBe(
      "SPECULATIVE_SANDBOX_ESCAPE_DENIED",
    );

    const b3Res = await createBranch(branch2Id, chkB2, "Branch Level 3", "speculative");
    expect(b3Res.status).toBe(201);
    const branch3Id = ((await b3Res.json()) as { branch_room_id: string }).branch_room_id;

    // Even at depth 3, writing an org-scoped KG node preserves Client A's agency_client_id!
    const deepNodeRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${branch3Id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          scope_level: "org",
          key_slug: "client-a-depth3-secret",
          title: "Client A Deep Secret",
          content: "Client A merger timeline Q3.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(deepNodeRes.status).toBe(201);
    const deepNodeBody = (await deepNodeRes.json()) as {
      node: { id: string; agency_client_id: string | null };
    };
    expect(deepNodeBody.node.agency_client_id).toBe(clientAId);

    // Neither Client B nor internal hub can see depth-3 Client A node!
    for (const isolatedRoomId of [clientBRoom.id, internalRoom.id]) {
      const qRes = await worker.fetch(
        new Request(
          `https://placeholder-api.test/orgs/${org.id}/rooms/${isolatedRoomId}/kg/query?include_inherited=1`,
          { headers: { authorization: `Bearer ${ownerToken}` } },
        ),
        testEnv,
        ctx,
      );
      const qData = (await qRes.json()) as { nodes: Array<{ id: string }> };
      expect(qData.nodes.some((n) => n.id === deepNodeBody.node.id)).toBe(false);
    }

    // Archiving Client A MUST still retain agency_client_id isolation!
    await env.DB.prepare(
      `UPDATE w4_agency_clients SET status = 'archived', updated_at = ? WHERE org_id = ? AND id = ?`,
    )
      .bind(new Date().toISOString(), org.id, clientAId)
      .run();

    const archivedNodeRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${branch3Id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          scope_level: "org",
          key_slug: "client-a-archived-secret",
          title: "Archived Client Secret",
          content: "Archived Client A retention data.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(archivedNodeRes.status).toBe(201);
    const archivedNodeBody = (await archivedNodeRes.json()) as {
      node: { id: string; agency_client_id: string | null };
    };
    expect(archivedNodeBody.node.agency_client_id).toBe(clientAId);

    // Internal room still cannot see archived Client A's node.
    const internalPostArchiveQ = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${internalRoom.id}/kg/query?include_inherited=1`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    const internalPostArchiveData = (await internalPostArchiveQ.json()) as {
      nodes: Array<{ id: string }>;
    };
    expect(internalPostArchiveData.nodes.some((n) => n.id === archivedNodeBody.node.id)).toBe(
      false,
    );

    // Legitimate non-speculative parallel branch from a non-speculative root still works.
    const chkInternal = await createCheckpoint(internalRoom.id, "Internal ckpt");
    const parallelRes = await createBranch(
      internalRoom.id,
      chkInternal,
      "Parallel Branch",
      "parallel",
    );
    expect(parallelRes.status).toBe(201);
  });

  it("[R1-MED-6] enforces memory_kg fail_on_conflict and prevents concurrent double-merge and concurrent double-resolve state corruption", async () => {
    const { store, org } = await createStudio("V10 H2B R1-MED-6");
    const room = await store.createRoom(org.id, { name: "Concurrency Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const testEnv = v10Env();
    const nowIso = new Date().toISOString();

    // Seed a CRDT doc and a KG node before checkpoint.
    const docId = `doc_${"5".repeat(32)}`;
    await env.DB.prepare(
      `INSERT INTO w3_collab_documents (
         id, org_id, room_id, title, yjs_state_b64, yjs_sv_b64, plain_text,
         version, r2_snapshot_key, yjs_byte_length, yjs_sha256,
         updated_by_type, updated_by_id, created_at, updated_at
       ) VALUES (?, ?, ?, 'Concurrency Doc', '', '', 'Initial text', 1, NULL, 12, ?, 'human', ?, ?, ?)`,
    )
      .bind(docId, org.id, room.id, "f".repeat(64), org.createdByUserId, nowIso, nowIso)
      .run();

    const baseKgRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "decision",
          scope_level: "room",
          key_slug: "cache-ttl",
          title: "Cache TTL",
          content: "Set cache TTL to 60 seconds.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(baseKgRes.status).toBe(201);

    // Checkpoint & branch.
    const ckptRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/checkpoints`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ label: "Before KG conflict" }),
      }),
      testEnv,
      ctx,
    );
    const checkpointId = ((await ckptRes.json()) as { checkpoint: { id: string } }).checkpoint.id;

    const brRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/checkpoints/${checkpointId}/branch`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "KG Conflict Branch", branch_mode: "speculative" }),
        },
      ),
      testEnv,
      ctx,
    );
    const branchRoomId = ((await brRes.json()) as { branch_room_id: string }).branch_room_id;

    // Mutate cloned CRDT doc and add conflicting KG node inside branch (NO artifact conflict!).
    await env.DB.prepare(
      `UPDATE w3_collab_documents SET plain_text = 'Branch updated text', version = 2, updated_at = ?
       WHERE org_id = ? AND room_id = ?`,
    )
      .bind(new Date().toISOString(), org.id, branchRoomId)
      .run();

    const branchConflictNodeRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${branchRoomId}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "decision",
          scope_level: "room",
          key_slug: "cache-ttl",
          title: "Cache TTL Alt",
          content: "Set cache TTL to 300 seconds.",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(branchConflictNodeRes.status).toBe(201);

    // 1. fail_on_conflict on memory_kg plane MUST return 409 BRANCH_MERGE_CONFLICT!
    const kgFailConflictRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/branches/${branchRoomId}/merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            planes: ["memory_kg"],
            resolution_strategy: "fail_on_conflict",
          }),
        },
      ),
      testEnv,
      ctx,
    );
    expect(kgFailConflictRes.status).toBe(409);
    const kgConflictErr = (await kgFailConflictRes.json()) as {
      error: { code: string };
      conflicting_kg_count: number;
    };
    expect(kgConflictErr.error.code).toBe("BRANCH_MERGE_CONFLICT");
    expect(kgConflictErr.conflicting_kg_count).toBeGreaterThanOrEqual(1);

    // 2. Concurrent double-merge -> exactly one 200 and one 409 BRANCH_ALREADY_MERGED!
    const makeMergeReq = () =>
      worker.fetch(
        new Request(
          `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/branches/${branchRoomId}/merge`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${ownerToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              planes: ["crdt_docs", "memory_kg"],
              resolution_strategy: "prefer_branch",
            }),
          },
        ),
        testEnv,
        ctx,
      );

    const [m1, m2] = await Promise.all([makeMergeReq(), makeMergeReq()]);
    const mergeStatuses = [m1.status, m2.status].sort((a, b) => a - b);
    expect(mergeStatuses).toEqual([200, 409]);
    const loserMerge = m1.status === 409 ? m1 : m2;
    const loserMergeBody = (await loserMerge.json()) as { error: { code: string } };
    expect(loserMergeBody.error.code).toBe("BRANCH_ALREADY_MERGED");

    // Parent CRDT doc version must have bumped ONCE (1 -> 2), never twice (3)!
    const parentDoc = await env.DB.prepare(
      `SELECT version FROM w3_collab_documents WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, docId)
      .first<{ version: number }>();
    expect(parentDoc?.version).toBe(2);

    const mergeAuditCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM org_immutable_audit_logs
       WHERE org_id = ? AND action = 'room.branch.merged' AND target_id = ?`,
    )
      .bind(org.id, branchRoomId)
      .first<{ cnt: number }>();
    expect(mergeAuditCount?.cnt).toBe(1);

    // 3. Concurrent double-resolve of a KG conflict with opposite winners -> exactly one 200 and one 409!
    const n1Res = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "constraint",
          scope_level: "room",
          key_slug: "race-rule",
          title: "Race Rule A",
          content: "Always require dual signoff.",
        }),
      }),
      testEnv,
      ctx,
    );
    const nodeAId = ((await n1Res.json()) as { node: { id: string } }).node.id;

    const n2Res = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "constraint",
          scope_level: "room",
          key_slug: "race-rule",
          title: "Race Rule B",
          content: "Never require dual signoff.",
        }),
      }),
      testEnv,
      ctx,
    );
    const n2Body = (await n2Res.json()) as {
      node: { id: string };
      detected_conflicts: Array<{ id: string }>;
    };
    const nodeBId = n2Body.node.id;
    const raceConflictId = n2Body.detected_conflicts[0]!.id;

    const resolveWithWinner = (winningNodeId: string, rationale: string) =>
      worker.fetch(
        new Request(
          `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/kg/conflicts/${raceConflictId}/resolve`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${ownerToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ winning_node_id: winningNodeId, rationale }),
          },
        ),
        testEnv,
        ctx,
      );

    const [r1, r2] = await Promise.all([
      resolveWithWinner(nodeAId, "Choose A"),
      resolveWithWinner(nodeBId, "Choose B"),
    ]);
    expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 409]);
    const loserResolve = r1.status === 409 ? r1 : r2;
    expect(((await loserResolve.json()) as { error: { code: string } }).error.code).toBe(
      "CONFLICT_ALREADY_RESOLVED",
    );

    const finalConflict = await env.DB.prepare(
      `SELECT status, winning_node_id FROM v10_kg_conflicts WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, raceConflictId)
      .first<{ status: string; winning_node_id: string }>();
    expect(finalConflict?.status).toBe("resolved");
    const expectedWinner = finalConflict!.winning_node_id;
    const expectedLoser = expectedWinner === nodeAId ? nodeBId : nodeAId;

    const winnerRow = await env.DB.prepare(
      `SELECT status FROM v10_kg_nodes WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, expectedWinner)
      .first<{ status: string }>();
    const loserRow = await env.DB.prepare(
      `SELECT status FROM v10_kg_nodes WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, expectedLoser)
      .first<{ status: string }>();
    expect(winnerRow?.status).toBe("active");
    expect(loserRow?.status).toBe("superseded");
  });

  it("[R1-MED-7][R1-LOW-3][R1-LOW-5] chunks >100-node KG queries under D1 100-bind limit, prevents LIMIT 200 conflict starvation, and caps JSON redaction depth while redacting object keys", async () => {
    const { store, org } = await createStudio("V10 H2B Scale & Redact");
    const roomA = await store.createRoom(org.id, { name: "Scale Room A", departmentId: null });
    const roomB = await store.createRoom(org.id, { name: "Noisy Room B", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const testEnv = v10Env();
    const nowIso = new Date().toISOString();

    // 1. [R1-MED-7] Seed 100 seed nodes + 85 1-hop neighbor nodes = 185 total nodes,
    // plus 90 artifacts, 90 provenance pins, 85 edges, and 2 open conflicts in roomA,
    // exercising multi-chunk splitting across every single-IN (<=80) and dual-IN (<=40) query.
    const seedIds: string[] = [];
    const neighborIds: string[] = [];
    const batchStmts: D1PreparedStatement[] = [];

    for (let i = 0; i < 100; i += 1) {
      const hex = i.toString(16).padStart(32, "0");
      const nodeId = `kgn_${hex}`;
      seedIds.push(nodeId);
      batchStmts.push(
        env.DB.prepare(
          `INSERT INTO v10_kg_nodes (
             id, org_id, department_id, room_id, scope_level, kind, key_slug, title, content,
             attributes_json, data_classification, agency_client_id, status, stale_provenance,
             valid_from, valid_until, created_by_type, created_by_id, created_at, updated_at
           ) VALUES (?, ?, NULL, ?, 'room', 'fact', ?, ?, 'bulkscale seed content', '{}', 'internal', NULL, 'active', 0, ?, NULL, 'human', ?, ?, ?)`,
        ).bind(
          nodeId,
          org.id,
          roomA.id,
          `bulkscale-seed-${i}`,
          `Bulkscale Seed ${i}`,
          nowIso,
          org.createdByUserId,
          nowIso,
          nowIso,
        ),
      );
      if (i < 90) {
        const artId = `art_${hex}`;
        const contentJson = JSON.stringify({ idx: i });
        batchStmts.push(
          env.DB.prepare(
            `INSERT INTO w3_rich_artifacts (
               id, org_id, room_id, kind, title, doc_id, content_json,
               r2_key, mime_type, byte_size, sha256, linked_pr_url,
               review_status, current_version, created_by_type, created_by_id,
               created_at, updated_at
             ) VALUES (?, ?, ?, 'doc', ?, NULL, ?, NULL, NULL, NULL, NULL, NULL, 'draft', 1, 'human', ?, ?, ?)`,
          ).bind(
            artId,
            org.id,
            roomA.id,
            `Art ${i}`,
            contentJson,
            org.createdByUserId,
            nowIso,
            nowIso,
          ),
          env.DB.prepare(
            `INSERT INTO v10_kg_provenance_pins (
               id, org_id, node_id, room_id, event_seqs_json, task_id, artifact_id,
               artifact_version, artifact_sha256, worktree_receipt_sha256,
               research_source_id, pin_digest_sha256, created_at
             ) VALUES (?, ?, ?, ?, '[]', NULL, ?, 1, NULL, NULL, NULL, ?, ?)`,
          ).bind(`kgp_${hex}`, org.id, nodeId, roomA.id, artId, "a".repeat(64), nowIso),
        );
      }
    }

    for (let j = 0; j < 85; j += 1) {
      const hex = (1000 + j).toString(16).padStart(32, "0");
      const neighborId = `kgn_${hex}`;
      neighborIds.push(neighborId);
      batchStmts.push(
        env.DB.prepare(
          `INSERT INTO v10_kg_nodes (
             id, org_id, department_id, room_id, scope_level, kind, key_slug, title, content,
             attributes_json, data_classification, agency_client_id, status, stale_provenance,
             valid_from, valid_until, created_by_type, created_by_id, created_at, updated_at
           ) VALUES (?, ?, NULL, ?, 'room', 'fact', ?, ?, 'neighbor-only payload', '{}', 'internal', NULL, 'active', 0, ?, NULL, 'human', ?, ?, ?)`,
        ).bind(
          neighborId,
          org.id,
          roomA.id,
          `neighbor-node-${j}`,
          `Neighbor ${j}`,
          nowIso,
          org.createdByUserId,
          nowIso,
          nowIso,
        ),
        env.DB.prepare(
          `INSERT INTO v10_kg_edges (
             id, org_id, src_node_id, predicate, dst_node_id, confidence, metadata_json,
             valid_from, valid_until, created_by, created_at
           ) VALUES (?, ?, ?, 'derived_from', ?, 90, '{}', ?, NULL, ?, ?)`,
        ).bind(`kge_${hex}`, org.id, seedIds[j]!, neighborId, nowIso, org.createdByUserId, nowIso),
      );
    }

    // Add 2 older open conflicts in roomA.
    const olderTs = "2026-01-01T00:00:00.000Z";
    const roomAConflict1 = `kgc_${"1".repeat(32)}`;
    const roomAConflict2 = `kgc_${"2".repeat(32)}`;
    batchStmts.push(
      env.DB.prepare(
        `INSERT INTO v10_kg_conflicts (
           id, org_id, room_id, existing_node_id, challenger_node_id, conflict_kind,
           reason, status, winning_node_id, resolution_rationale, resolved_by,
           resolved_at, created_at
         ) VALUES (?, ?, ?, ?, ?, 'key_collision', 'Older roomA conflict 1', 'open', NULL, NULL, NULL, NULL, ?)`,
      ).bind(roomAConflict1, org.id, roomA.id, seedIds[0]!, seedIds[1]!, olderTs),
      env.DB.prepare(
        `INSERT INTO v10_kg_conflicts (
           id, org_id, room_id, existing_node_id, challenger_node_id, conflict_kind,
           reason, status, winning_node_id, resolution_rationale, resolved_by,
           resolved_at, created_at
         ) VALUES (?, ?, ?, ?, ?, 'key_collision', 'Older roomA conflict 2', 'open', NULL, NULL, NULL, NULL, ?)`,
      ).bind(roomAConflict2, org.id, roomA.id, seedIds[2]!, seedIds[3]!, olderTs),
    );

    // Execute seeding in safe batch chunks.
    for (let i = 0; i < batchStmts.length; i += 50) {
      await env.DB.batch(batchStmts.slice(i, i + 50));
    }

    // Query with limit=100 & hops=1 -> >100 nodes in frontier/finalNodes/artifacts MUST NOT crash D1!
    const bulkQueryRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${roomA.id}/kg/query?q=bulkscale&limit=100&hops=1`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    expect(bulkQueryRes.status).toBe(200);
    const bulkData = (await bulkQueryRes.json()) as {
      nodes: Array<{ id: string }>;
      edges: Array<{ id: string }>;
      conflicts: Array<{ id: string }>;
    };
    expect(bulkData.nodes.length).toBe(185);
    expect(bulkData.edges.length).toBe(85);
    expect(bulkData.conflicts.map((c) => c.id).sort()).toEqual([roomAConflict1, roomAConflict2]);

    // 2. [R1-LOW-3] Seed 210 newer open conflicts in roomB; roomA must NOT be starved by global LIMIT 200!
    const roomBNode1 = `kgn_${"b".repeat(31)}1`;
    const roomBNode2 = `kgn_${"b".repeat(31)}2`;
    const newerTs = "2026-06-01T00:00:00.000Z";
    const roomBStmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO v10_kg_nodes (
           id, org_id, department_id, room_id, scope_level, kind, key_slug, title, content,
           attributes_json, data_classification, agency_client_id, status, stale_provenance,
           valid_from, valid_until, created_by_type, created_by_id, created_at, updated_at
         ) VALUES (?, ?, NULL, ?, 'room', 'fact', 'room-b-n1', 'B1', 'Room B 1', '{}', 'internal', NULL, 'active', 0, ?, NULL, 'human', ?, ?, ?)`,
      ).bind(roomBNode1, org.id, roomB.id, newerTs, org.createdByUserId, newerTs, newerTs),
      env.DB.prepare(
        `INSERT INTO v10_kg_nodes (
           id, org_id, department_id, room_id, scope_level, kind, key_slug, title, content,
           attributes_json, data_classification, agency_client_id, status, stale_provenance,
           valid_from, valid_until, created_by_type, created_by_id, created_at, updated_at
         ) VALUES (?, ?, NULL, ?, 'room', 'fact', 'room-b-n2', 'B2', 'Room B 2', '{}', 'internal', NULL, 'active', 0, ?, NULL, 'human', ?, ?, ?)`,
      ).bind(roomBNode2, org.id, roomB.id, newerTs, org.createdByUserId, newerTs, newerTs),
    ];
    for (let k = 0; k < 210; k += 1) {
      const cHex = (2000 + k).toString(16).padStart(32, "0");
      roomBStmts.push(
        env.DB.prepare(
          `INSERT INTO v10_kg_conflicts (
             id, org_id, room_id, existing_node_id, challenger_node_id, conflict_kind,
             reason, status, winning_node_id, resolution_rationale, resolved_by,
             resolved_at, created_at
           ) VALUES (?, ?, ?, ?, ?, 'key_collision', 'Room B flood conflict', 'open', NULL, NULL, NULL, NULL, ?)`,
        ).bind(`kgc_${cHex}`, org.id, roomB.id, roomBNode1, roomBNode2, newerTs),
      );
    }
    for (let i = 0; i < roomBStmts.length; i += 50) {
      await env.DB.batch(roomBStmts.slice(i, i + 50));
    }

    const roomAConflictsRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${roomA.id}/kg/conflicts?status=open`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      testEnv,
      ctx,
    );
    expect(roomAConflictsRes.status).toBe(200);
    const roomAConflictsData = (await roomAConflictsRes.json()) as {
      conflicts: Array<{ id: string }>;
    };
    expect(roomAConflictsData.conflicts.map((c) => c.id).sort()).toEqual([
      roomAConflict1,
      roomAConflict2,
    ]);

    // 3. [R1-LOW-5] JSON redactors cap depth at <= 6 and redact secret object keys.
    const fakePat = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz1234"].join("_");
    let deepNested: Record<string, unknown> = { secret_leaf: fakePat };
    for (let d = 0; d < 9; d += 1) {
      deepNested = { [`lvl_${d}`]: deepNested };
    }
    const hostileObj: Record<string, unknown> = {
      [fakePat]: "harmless-value",
      nested: deepNested,
    };

    // 3a. Knowledge Graph redactJsonValue (attributes)
    const redactNodeRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${roomA.id}/kg/nodes`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "fact",
          key_slug: "redact-depth-key-test",
          title: "Redact Test",
          content: "Verify deep JSON and secret keys are redacted.",
          attributes: hostileObj,
        }),
      }),
      testEnv,
      ctx,
    );
    expect(redactNodeRes.status).toBe(201);
    const redactNodeBody = (await redactNodeRes.json()) as {
      node: { attributes: Record<string, unknown> };
    };
    const serializedNodeAttrs = JSON.stringify(redactNodeBody.node.attributes);
    expect(serializedNodeAttrs).not.toContain(fakePat);
    expect(redactNodeBody.node.attributes["[REDACTED_GITHUB_TOKEN]"]).toBe("harmless-value");
    expect(serializedNodeAttrs).toContain("[REDACTED_MAX_DEPTH]");

    // 3b. Time-Travel redactUnknownValue (shadow outbound payload)
    const ckptRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${roomA.id}/checkpoints`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ label: "Redact ckpt" }),
      }),
      testEnv,
      ctx,
    );
    const ckptId = ((await ckptRes.json()) as { checkpoint: { id: string } }).checkpoint.id;
    const brRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${roomA.id}/checkpoints/${ckptId}/branch`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "Redact Spec Branch", branch_mode: "speculative" }),
        },
      ),
      testEnv,
      ctx,
    );
    const specBranchRoomId = ((await brRes.json()) as { branch_room_id: string }).branch_room_id;

    const shadowRes = await recordSpeculativeShadowOutbound(env.DB, org.id, specBranchRoomId, {
      connector: "webhook",
      action: "post",
      payload: hostileObj,
    });
    expect(shadowRes.recorded).toBe(true);
    const serializedPayload = JSON.stringify(shadowRes.entry?.payload);
    expect(serializedPayload).not.toContain(fakePat);
    expect(shadowRes.entry?.payload["[REDACTED_GITHUB_TOKEN]"]).toBe("harmless-value");
    expect(serializedPayload).toContain("[REDACTED_MAX_DEPTH]");
  });
});
