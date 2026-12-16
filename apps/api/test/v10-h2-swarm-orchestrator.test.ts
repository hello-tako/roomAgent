import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import type {
  V10SwarmBranch,
  V10SwarmLeaseConflict,
  V10SwarmRun,
} from "../src/v10-swarm-orchestrator";
import type { RubricEvalRecord } from "../src/v9-otel-eval-gate";
import { agentStub, createStudio, hire, organizationStub, roomStub, taskStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function v10SwarmEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    V10_SWARM_ORCHESTRATOR_ENABLED: "1",
    W2_DAG_PLANNER_ENABLED: "0",
    V9_OTEL_EVAL_GATE_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    AUDIT_CHAIN_KEY: "v10-h2-swarm-audit-chain-secret-32",
    ...overrides,
  } as Env;
}

async function issueHumanSessionToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) {
    throw new Error(`Failed to issue human session for ${userId}`);
  }
  return issued.token;
}

async function provisionHumanMember(input: {
  store: Awaited<ReturnType<typeof createStudio>>["store"];
  orgId: string;
  ownerId: string;
  displayName: string;
  orgRole: "admin" | "member" | "viewer";
  roomId?: string;
  roomRole?: "approver" | "member";
}): Promise<{ userId: string; token: string }> {
  const user = await input.store.createHumanUser({ displayName: input.displayName });
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO organization_human_memberships
       (org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, ?)`,
  )
    .bind(input.orgId, user.id, input.orgRole, input.ownerId, nowIso, nowIso)
    .run();

  await organizationStub(input.orgId).upsertHumanMember({
    orgId: input.orgId,
    actorType: "human",
    actorId: input.ownerId,
    targetUserId: user.id,
    role: input.orgRole,
  });

  if (input.roomId && input.roomRole) {
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, ?)`,
    )
      .bind(input.orgId, input.roomId, user.id, input.roomRole)
      .run();
  }

  const token = await issueHumanSessionToken(input.orgId, user.id);
  return { userId: user.id, token };
}

async function provisionRoomEmployee(input: {
  store: Awaited<ReturnType<typeof createStudio>>["store"];
  orgId: string;
  ownerId: string;
  roomId: string;
  displayName: string;
  roomRole?: "member" | "agent_readonly";
}): Promise<{ employeeId: string; token: string }> {
  const owner = { orgId: input.orgId, actorType: "human" as const, actorId: input.ownerId };
  const emp = await hire(input.store, input.orgId, input.displayName);
  const empRole = await input.store.getRoleByCode(input.orgId, "employee");
  await organizationStub(input.orgId).adoptEmployee({
    ...owner,
    employeeId: emp.id,
  });
  await organizationStub(input.orgId).assignRole({
    ...owner,
    employeeId: emp.id,
    roleId: empRole!.id,
  });

  const joined = await roomStub(input.orgId, input.roomId).join({
    ...owner,
    roomId: input.roomId,
    employeeId: emp.id,
  });
  if (joined.decision !== "ALLOW") {
    throw new Error(`Room join failed: ${joined.reason}`);
  }

  if (input.roomRole === "agent_readonly") {
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'employee', ?, 'agent_readonly')
       ON CONFLICT(org_id, room_id, actor_type, actor_id) DO UPDATE SET role = 'agent_readonly'`,
    )
      .bind(input.orgId, input.roomId, emp.id)
      .run();
  }

  const issued = await organizationStub(input.orgId).issueJoinCode({
    ...owner,
    employeeId: emp.id,
    scopes: ["room.read", "room.message.send", "task.create", "task.read", "task.accept"],
    ttlSeconds: 600,
  });
  if (!issued.code) {
    throw new Error("Missing join code");
  }
  const redeemed = await agentStub(input.orgId, emp.id).redeem({
    orgId: input.orgId,
    employeeId: emp.id,
    code: issued.code,
  });
  if (redeemed.decision !== "ALLOW" || !redeemed.token) {
    throw new Error(`Agent redeem failed: ${redeemed.reason}`);
  }
  return { employeeId: emp.id, token: redeemed.token };
}

async function apiJson<T>(
  testEnv: Env,
  method: string,
  path: string,
  auth: string | { token: string; employeeId: string },
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; data: T }> {
  const token = typeof auth === "string" ? auth : auth.token;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    ...(extraHeaders ?? {}),
  };
  if (typeof auth !== "string") {
    headers["x-employee-id"] = auth.employeeId;
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const res = await worker.fetch(
    new Request(`https://placeholder-api.test${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    testEnv,
    ctx,
  );
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function insertEnforcedRubricSuite(input: {
  orgId: string;
  roomId: string;
  createdBy: string;
  rubricName: string;
  threshold: number;
  criteria: Array<{ id: string; kind: string; weight: number; params?: Record<string, unknown> }>;
  enforceGate?: boolean;
}): Promise<string> {
  const suiteId = `res_${crypto.randomUUID().replaceAll("-", "")}`;
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO v9_rubric_eval_suites (
       id, org_id, room_id, rubric_name, threshold, judge_model,
       criteria_json, enforce_gate, created_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'rubric-judge-v2', ?, ?, ?, ?, ?)`,
  )
    .bind(
      suiteId,
      input.orgId,
      input.roomId,
      input.rubricName,
      input.threshold,
      JSON.stringify(input.criteria),
      input.enforceGate === false ? 0 : 1,
      input.createdBy,
      nowIso,
      nowIso,
    )
    .run();
  return suiteId;
}

describe("Wave H2-A: 5-Stage Autonomous Swarm Orchestrator", () => {
  it("returns 404 FEATURE_DISABLED across all swarm routes when V10_SWARM_ORCHESTRATOR_ENABLED='0'", async () => {
    const { store, org } = await createStudio("V10 Swarm Flag Off Org");
    const room = await store.createRoom(org.id, { name: "Flag Off Room", departmentId: null });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);
    const offEnv = v10SwarmEnv({
      V10_SWARM_ORCHESTRATOR_ENABLED: "0",
      W2_DAG_PLANNER_ENABLED: "1",
    });

    const fakeSwarmId = `swm_${"a".repeat(32)}`;
    const fakeBranchId = `swb_${"b".repeat(32)}`;

    const endpoints: Array<[string, string, unknown?]> = [
      ["GET", `/orgs/${org.id}/rooms/${room.id}/swarms`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/swarms/${fakeSwarmId}`],
      [
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/swarms`,
        {
          goal: "Blocked when flag off",
          branches: [{ branch_key: "exec_1", title: "Exec 1", lease_globs: ["apps/**"] }],
        },
      ],
      [
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/swarms/${fakeSwarmId}/branches/${fakeBranchId}/submit`,
        { summary: "Blocked" },
      ],
      ["POST", `/orgs/${org.id}/rooms/${room.id}/swarms/${fakeSwarmId}/advance`, {}],
      ["POST", `/orgs/${org.id}/rooms/${room.id}/swarms/${fakeSwarmId}/cancel`, {}],
    ];

    for (const [method, path, payload] of endpoints) {
      const { status, data } = await apiJson<{ error?: { code?: string } }>(
        offEnv,
        method,
        path,
        ownerToken,
        payload,
      );
      expect(status, `${method} ${path} should return 404 when flag OFF`).toBe(404);
      expect(data.error?.code).toBe("FEATURE_DISABLED");
    }
  });

  it("rejects overlapping executor lease_globs with 409 SWARM_LEASE_OVERLAP, allows tournament overlap with isolated worktree labels, and enforces budget envelopes", async () => {
    const { store, org } = await createStudio("V10 Swarm Lease & Budget Org");
    const room = await store.createRoom(org.id, { name: "Partition Room", departmentId: null });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);
    const empA = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Agent Alpha",
    });
    const empB = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Agent Beta",
    });
    const testEnv = v10SwarmEnv();

    // 1. Overlapping parallel executor globs in fan_out_debate_synthesize -> 409 SWARM_LEASE_OVERLAP.
    const overlapRes = await apiJson<{
      error?: { code?: string; message?: string };
      conflicts?: V10SwarmLeaseConflict[];
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms`, ownerToken, {
      goal: "Parallel refactor with conflicting globs",
      topology: "fan_out_debate_synthesize",
      total_budget_microcents: 20_000_000,
      branches: [
        {
          branch_key: "exec_api",
          title: "Refactor API routes",
          role: "executor",
          assignee_employee_id: empA.employeeId,
          lease_globs: ["apps/api/**"],
        },
        {
          branch_key: "exec_auth",
          title: "Refactor API auth",
          role: "executor",
          assignee_employee_id: empB.employeeId,
          lease_globs: ["apps/api/src/auth.ts"],
        },
      ],
    });
    expect(overlapRes.status).toBe(409);
    expect(overlapRes.data.error?.code).toBe("SWARM_LEASE_OVERLAP");
    expect(overlapRes.data.conflicts).toHaveLength(1);
    expect(overlapRes.data.conflicts?.[0]).toMatchObject({
      left_branch_key: "exec_api",
      right_branch_key: "exec_auth",
    });
    expect(overlapRes.data.conflicts?.[0]?.overlapping_pairs).toEqual([
      { left_glob: "apps/api/**", right_glob: "apps/api/src/auth.ts" },
    ]);

    // 2. Budget overallocation -> 400 SWARM_BUDGET_OVERALLOCATED.
    const overBudgetRes = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Overallocated budget test",
        topology: "fan_out_debate_synthesize",
        total_budget_microcents: 10_000,
        branches: [
          {
            branch_key: "exec_1",
            title: "Branch 1",
            lease_globs: ["apps/api/**"],
            allocated_microcents: 6_000,
          },
          {
            branch_key: "exec_2",
            title: "Branch 2",
            lease_globs: ["apps/web/**"],
            allocated_microcents: 5_000,
          },
        ],
      },
    );
    expect(overBudgetRes.status).toBe(400);
    expect(overBudgetRes.data.error?.code).toBe("SWARM_BUDGET_OVERALLOCATED");

    // 3. Tournament mode explicitly allows overlapping globs on isolated swarm/<runId>/<branchKey> worktrees + defaults unassigned budgets evenly.
    const tournamentRes = await apiJson<{
      swarm: V10SwarmRun;
      branches: V10SwarmBranch[];
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms`, ownerToken, {
      goal: "Competing optimization approaches on same files",
      topology: "tournament",
      total_budget_microcents: 10_001,
      branches: [
        {
          branch_key: "variant_a",
          title: "SIMD parser variant",
          role: "executor",
          assignee_employee_id: empA.employeeId,
          lease_globs: ["apps/api/src/parser.ts"],
        },
        {
          branch_key: "variant_b",
          title: "Streaming parser variant",
          role: "executor",
          assignee_employee_id: empB.employeeId,
          lease_globs: ["apps/api/src/parser.ts"],
        },
      ],
    });
    expect(tournamentRes.status).toBe(201);
    expect(tournamentRes.data.swarm.topology).toBe("tournament");
    expect(tournamentRes.data.swarm.stage).toBe("parallel_execute");
    expect(tournamentRes.data.branches).toHaveLength(2);

    const varA = tournamentRes.data.branches.find((b) => b.branch_key === "variant_a")!;
    const varB = tournamentRes.data.branches.find((b) => b.branch_key === "variant_b")!;
    expect(varA.worktree_label).toBe(`swarm/${tournamentRes.data.swarm.id}/variant_a`);
    expect(varB.worktree_label).toBe(`swarm/${tournamentRes.data.swarm.id}/variant_b`);
    expect(varA.allocated_microcents + varB.allocated_microcents).toBe(10_001);
    expect(Math.abs(varA.allocated_microcents - varB.allocated_microcents)).toBeLessThanOrEqual(1);
  });

  it("isolates per-branch 402 SWARM_BRANCH_BUDGET_TRIPPED without killing healthy sibling branches and computes FinOps model costs", async () => {
    const { store, org } = await createStudio("V10 Swarm Budget Isolation Org");
    const room = await store.createRoom(org.id, { name: "Budget Room", departmentId: null });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);
    const empA = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Expensive Agent",
    });
    const empB = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Efficient Agent",
    });
    const testEnv = v10SwarmEnv();

    const createRes = await apiJson<{
      swarm: V10SwarmRun;
      branches: V10SwarmBranch[];
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms`, ownerToken, {
      goal: "Build isolated backend and docs slices",
      total_budget_microcents: 10_000_000,
      branches: [
        {
          branch_key: "exec_expensive",
          title: "Heavy computation branch",
          assignee_employee_id: empA.employeeId,
          lease_globs: ["apps/api/**"],
          allocated_microcents: 4_000_000,
        },
        {
          branch_key: "exec_healthy",
          title: "Clean sibling branch",
          assignee_employee_id: empB.employeeId,
          lease_globs: ["docs/**"],
          allocated_microcents: 6_000_000,
        },
      ],
    });
    expect(createRes.status).toBe(201);
    const swarmId = createRes.data.swarm.id;
    const expensiveBranch = createRes.data.branches.find((b) => b.branch_key === "exec_expensive")!;
    const healthyBranch = createRes.data.branches.find((b) => b.branch_key === "exec_healthy")!;

    // Branch A breaches its 4,000,000 slice -> 402 SWARM_BRANCH_BUDGET_TRIPPED.
    const trippedRes = await apiJson<{
      error?: { code?: string };
      swarm?: V10SwarmRun;
      branch?: V10SwarmBranch;
    }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${expensiveBranch.id}/submit`,
      empA,
      {
        summary: "Runaway inference attempt",
        spent_microcents: 4_500_000,
      },
    );
    expect(trippedRes.status).toBe(402);
    expect(trippedRes.data.error?.code).toBe("SWARM_BRANCH_BUDGET_TRIPPED");
    expect(trippedRes.data.branch?.status).toBe("budget_tripped");
    expect(trippedRes.data.swarm?.stage).toBe("parallel_execute");
    expect(trippedRes.data.swarm?.spent_microcents).toBe(0);

    // Sibling Branch B submits cleanly with FinOps pricing calculation (claude-sonnet-4-6:
    // 1000 input * 300_000_000/1M = 300_000 + 500 output * 1_500_000_000/1M = 750_000 -> 1_050_000 microcents).
    const siblingRes = await apiJson<{
      swarm: V10SwarmRun;
      branch: V10SwarmBranch;
    }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${healthyBranch.id}/submit`,
      empB,
      {
        summary: "Delivered clean documentation updates within budget",
        model_id: "claude-sonnet-4-6",
        input_tokens: 1000,
        output_tokens: 500,
        output_json: { files_updated: ["docs/swarm.md"] },
      },
    );
    expect(siblingRes.status).toBe(200);
    expect(siblingRes.data.branch.status).toBe("submitted");
    expect(siblingRes.data.branch.spent_microcents).toBe(1_050_000);
    expect(siblingRes.data.swarm.spent_microcents).toBe(1_050_000);

    // Swarm still advances cleanly because all non-tripped executor branches submitted!
    const toSynth = await apiJson<{ swarm: V10SwarmRun }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      ownerToken,
      {},
    );
    expect(toSynth.status).toBe(200);
    expect(toSynth.data.swarm.stage).toBe("synthesize");

    const toComplete = await apiJson<{ swarm: V10SwarmRun }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      ownerToken,
      { synthesis_summary: "Synthesized healthy sibling deliverables." },
    );
    expect(toComplete.status).toBe(200);
    expect(toComplete.data.swarm.stage).toBe("completed");
  });

  it("executes the full 5-stage happy path fan_out -> parallel_execute -> critique_debate -> synthesize -> rubric_eval_gate -> completed with TaskDO tasks and audit receipt", async () => {
    const { store, org } = await createStudio("V10 Swarm 5-Stage Happy Path Org");
    const room = await store.createRoom(org.id, {
      name: "Hyperion Swarm Room",
      departmentId: null,
    });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);
    const empApi = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Backend Builder",
    });
    const empUi = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Frontend Builder",
    });
    const empCritic = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Security Critic",
    });
    const empSynth = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Lead Synthesizer",
    });

    const suiteId = await insertEnforcedRubricSuite({
      orgId: org.id,
      roomId: room.id,
      createdBy: org.createdByUserId,
      rubricName: "V10 Release Gate",
      threshold: 85,
      criteria: [
        { id: "dlp", kind: "no_secrets_dlp", weight: 40 },
        { id: "tests", kind: "tests_passed_receipt", weight: 40 },
        { id: "kw", kind: "required_keywords", weight: 20, params: { keywords: ["approved"] } },
      ],
    });
    const testEnv = v10SwarmEnv();

    // Stage 1: Create in fan_out (auto_start: false) with TaskDO minting enabled.
    const createRes = await apiJson<{
      swarm: V10SwarmRun;
      branches: V10SwarmBranch[];
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms`, ownerToken, {
      goal: "Ship V10 swarm orchestrator end-to-end",
      topology: "fan_out_debate_synthesize",
      total_budget_microcents: 40_000_000,
      max_rounds: 3,
      eval_suite_id: suiteId,
      auto_start: false,
      mint_tasks: true,
      branches: [
        {
          branch_key: "exec_api",
          title: "Implement API routes",
          role: "executor",
          assignee_employee_id: empApi.employeeId,
          lease_globs: ["apps/api/src/**"],
        },
        {
          branch_key: "exec_ui",
          title: "Implement UI studio",
          role: "executor",
          assignee_employee_id: empUi.employeeId,
          lease_globs: ["apps/web/src/**"],
        },
        {
          branch_key: "critic_sec",
          title: "Security and edge-case critique",
          role: "critic",
          assignee_employee_id: empCritic.employeeId,
          lease_globs: [],
        },
        {
          branch_key: "synth_lead",
          title: "Merge and synthesize final release",
          role: "synthesizer",
          assignee_employee_id: empSynth.employeeId,
          lease_globs: [],
        },
      ],
    });
    expect(createRes.status).toBe(201);
    expect(createRes.data.swarm.stage).toBe("fan_out");
    expect(createRes.data.branches).toHaveLength(4);

    const swarmId = createRes.data.swarm.id;
    const bApi = createRes.data.branches.find((b) => b.branch_key === "exec_api")!;
    const bUi = createRes.data.branches.find((b) => b.branch_key === "exec_ui")!;
    const bCritic = createRes.data.branches.find((b) => b.branch_key === "critic_sec")!;
    const bSynth = createRes.data.branches.find((b) => b.branch_key === "synth_lead")!;

    expect(bApi.task_id).toMatch(/^task_[0-9a-f]{32}$/);
    expect(bUi.task_id).toMatch(/^task_[0-9a-f]{32}$/);

    // Stage 1 -> 2: fan_out -> parallel_execute
    const step2 = await apiJson<{ swarm: V10SwarmRun; branches: V10SwarmBranch[] }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      ownerToken,
      {},
    );
    expect(step2.status).toBe(200);
    expect(step2.data.swarm.stage).toBe("parallel_execute");
    expect(step2.data.branches.find((b) => b.id === bApi.id)?.status).toBe("running");
    expect(step2.data.branches.find((b) => b.id === bCritic.id)?.status).toBe("pending");

    // Submit only exec_api -> premature advance must return 409 SWARM_STAGE_NOT_READY.
    const receiptHash = "a".repeat(64);
    const subApi = await apiJson<{ branch: V10SwarmBranch }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${bApi.id}/submit`,
      empApi,
      {
        summary: "API endpoints implemented with BigInt budget safety",
        spent_microcents: 500_000,
        worktree_receipt_sha256: receiptHash,
        output_json: { routes: 6 },
      },
    );
    expect(subApi.status).toBe(200);
    expect(subApi.data.branch.worktree_receipt_sha256).toBe(receiptHash);

    const earlyAdvance = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      ownerToken,
      {},
    );
    expect(earlyAdvance.status).toBe(409);
    expect(earlyAdvance.data.error?.code).toBe("SWARM_STAGE_NOT_READY");

    // Submit exec_ui -> advance parallel_execute -> critique_debate.
    const subUi = await apiJson<{ branch: V10SwarmBranch }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${bUi.id}/submit`,
      empUi,
      {
        summary: "UI Swarm stage wired cleanly",
        spent_microcents: 400_000,
      },
    );
    expect(subUi.status).toBe(200);

    const step3 = await apiJson<{ swarm: V10SwarmRun; branches: V10SwarmBranch[] }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      ownerToken,
      {},
    );
    expect(step3.status).toBe(200);
    expect(step3.data.swarm.stage).toBe("critique_debate");
    expect(step3.data.branches.find((b) => b.id === bCritic.id)?.status).toBe("running");

    // Critic submits critique -> advance critique_debate -> synthesize.
    const subCritic = await apiJson<{ branch: V10SwarmBranch }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${bCritic.id}/submit`,
      empCritic,
      {
        summary: "Zero-trust review completed",
        critique_notes: "Verified org-lock, lease isolation, and atomic microcent checks.",
        spent_microcents: 250_000,
      },
    );
    expect(subCritic.status).toBe(200);

    const step4 = await apiJson<{ swarm: V10SwarmRun; branches: V10SwarmBranch[] }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      ownerToken,
      {},
    );
    expect(step4.status).toBe(200);
    expect(step4.data.swarm.stage).toBe("synthesize");
    expect(step4.data.branches.find((b) => b.id === bSynth.id)?.status).toBe("running");

    // Synthesizer submits draft, then advance triggers synthesize -> rubric_eval_gate -> completed.
    const subSynth = await apiJson<{ branch: V10SwarmBranch }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${bSynth.id}/submit`,
      empSynth,
      {
        summary: "Release candidate approved after full API, UI, and security critique.",
        spent_microcents: 150_000,
      },
    );
    expect(subSynth.status).toBe(200);

    const step5 = await apiJson<{
      swarm: V10SwarmRun;
      branches: V10SwarmBranch[];
      eval_result: RubricEvalRecord;
      backtracked: boolean;
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`, ownerToken, {
      synthesis_summary: "Release candidate approved with passing tests.",
      candidate: {
        content: "Release candidate approved with passing tests.",
        tests_passed: true,
      },
    });
    expect(step5.status).toBe(200);
    expect(step5.data.backtracked).toBe(false);
    expect(step5.data.swarm.stage).toBe("completed");
    expect(step5.data.swarm.spent_microcents).toBe(1_300_000);
    expect(step5.data.eval_result.passed).toBe(true);
    expect(step5.data.eval_result.score).toBe(100);
    expect(step5.data.swarm.latest_eval_run_id).toBe(step5.data.eval_result.id);
    expect(step5.data.swarm.latest_eval_score).toBe(100);

    // Verify GET list and GET detail return nested branches & branch_counts.
    const listRes = await apiJson<{ swarms: V10SwarmRun[] }>(
      testEnv,
      "GET",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
    );
    expect(listRes.status).toBe(200);
    expect(listRes.data.swarms).toHaveLength(1);
    expect(listRes.data.swarms[0]?.branches).toHaveLength(4);
    expect(listRes.data.swarms[0]?.branch_counts.submitted).toBe(4);

    const detailRes = await apiJson<{ swarm: V10SwarmRun; branches: V10SwarmBranch[] }>(
      testEnv,
      "GET",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}`,
      ownerToken,
    );
    expect(detailRes.status).toBe(200);
    expect(detailRes.data.swarm.id).toBe(swarmId);
    expect(detailRes.data.branches).toHaveLength(4);

    // Verify v9_rubric_eval_runs row & immutable audit receipt were recorded.
    const evalRow = await env.DB.prepare(
      `SELECT id, passed, score, suite_id FROM v9_rubric_eval_runs WHERE id = ?`,
    )
      .bind(step5.data.eval_result.id)
      .first<{ id: string; passed: number; score: number; suite_id: string }>();
    expect(evalRow).toEqual({
      id: step5.data.eval_result.id,
      passed: 1,
      score: 100,
      suite_id: suiteId,
    });

    const auditRow = await env.DB.prepare(
      `SELECT category, action, target_id FROM org_immutable_audit_logs
       WHERE org_id = ? AND target_id = ? AND action = 'swarm.run.completed' LIMIT 1`,
    )
      .bind(org.id, swarmId)
      .first<{ category: string; action: string; target_id: string }>();
    expect(auditRow).toEqual({
      category: "task.approval",
      action: "swarm.run.completed",
      target_id: swarmId,
    });
  });

  it("supports bounded auto-backtrack on failing rubric score -> passing round 2, and fails with 409 EVAL_GATE_FAILED after max_rounds", async () => {
    const { store, org } = await createStudio("V10 Swarm Backtrack Org");
    const room = await store.createRoom(org.id, {
      name: "Eval Backtrack Room",
      departmentId: null,
    });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);
    const emp = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Worker One",
    });

    // Room has an active enforced rubric suite (picked up automatically even without eval_suite_id).
    await insertEnforcedRubricSuite({
      orgId: org.id,
      roomId: room.id,
      createdBy: org.createdByUserId,
      rubricName: "Strict Security & Tests Gate",
      threshold: 90,
      criteria: [
        { id: "dlp", kind: "no_secrets_dlp", weight: 50 },
        { id: "tests", kind: "tests_passed_receipt", weight: 50 },
      ],
    });
    const testEnv = v10SwarmEnv();

    // --- Scenario A: Round 1 fails DLP + tests -> backtracks to round 2 -> Round 2 passes! ---
    const swarmA = await apiJson<{ swarm: V10SwarmRun; branches: V10SwarmBranch[] }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Recover via bounded auto-backtrack",
        max_rounds: 2,
        total_budget_microcents: 20_000_000,
        branches: [
          {
            branch_key: "exec_1",
            title: "Build patch",
            assignee_employee_id: emp.employeeId,
            lease_globs: ["apps/api/**"],
          },
        ],
      },
    );
    expect(swarmA.status).toBe(201);
    const swarmAId = swarmA.data.swarm.id;
    const branchA = swarmA.data.branches[0]!;

    await apiJson(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmAId}/branches/${branchA.id}/submit`,
      emp,
      { summary: "Patch ready", spent_microcents: 100_000 },
    );

    // No critic branch -> skips directly from parallel_execute -> synthesize.
    const toSynthA = await apiJson<{ swarm: V10SwarmRun }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmAId}/advance`,
      ownerToken,
      {},
    );
    expect(toSynthA.status).toBe(200);
    expect(toSynthA.data.swarm.stage).toBe("synthesize");

    // Round 1 fails rubric (leaked secret + tests_passed: false) -> backtracks cleanly with 200!
    const round1Fail = await apiJson<{
      swarm: V10SwarmRun;
      eval_result: RubricEvalRecord;
      backtracked: boolean;
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmAId}/advance`, ownerToken, {
      synthesis_summary: "Draft with api_key=SuperSecretValue1234567890",
      candidate: {
        content: "Draft with api_key=SuperSecretValue1234567890",
        tests_passed: false,
      },
    });
    expect(round1Fail.status).toBe(200);
    expect(round1Fail.data.backtracked).toBe(true);
    expect(round1Fail.data.eval_result.passed).toBe(false);
    expect(round1Fail.data.eval_result.score).toBe(0);
    expect(round1Fail.data.swarm.stage).toBe("synthesize");
    expect(round1Fail.data.swarm.current_round).toBe(2);

    // Round 2 fixes DLP & passes tests -> completed!
    const round2Pass = await apiJson<{
      swarm: V10SwarmRun;
      eval_result: RubricEvalRecord;
      backtracked: boolean;
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmAId}/advance`, ownerToken, {
      synthesis_summary: "Sanitized synthesis with green CI verification.",
      candidate: {
        content: "Sanitized synthesis with green CI verification.",
        tests_passed: true,
      },
    });
    expect(round2Pass.status).toBe(200);
    expect(round2Pass.data.backtracked).toBe(false);
    expect(round2Pass.data.eval_result.passed).toBe(true);
    expect(round2Pass.data.eval_result.score).toBe(100);
    expect(round2Pass.data.swarm.stage).toBe("completed");
    expect(round2Pass.data.swarm.current_round).toBe(2);

    // --- Scenario B: Exhausts max_rounds -> marks failed & returns 409 EVAL_GATE_FAILED! ---
    const swarmB = await apiJson<{ swarm: V10SwarmRun; branches: V10SwarmBranch[] }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Fail after max rounds reached",
        max_rounds: 2,
        total_budget_microcents: 20_000_000,
        branches: [
          {
            branch_key: "exec_1",
            title: "Build broken patch",
            assignee_employee_id: emp.employeeId,
            lease_globs: ["packages/**"],
          },
        ],
      },
    );
    const swarmBId = swarmB.data.swarm.id;
    const branchB = swarmB.data.branches[0]!;

    await apiJson(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmBId}/branches/${branchB.id}/submit`,
      emp,
      { summary: "Still broken", spent_microcents: 100_000 },
    );
    await apiJson(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmBId}/advance`,
      ownerToken,
      {},
    );

    // Round 1 fails -> backtracks to round 2.
    const bRound1 = await apiJson<{ swarm: V10SwarmRun; backtracked: boolean }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmBId}/advance`,
      ownerToken,
      {
        synthesis_summary: "Attempt 1 without tests",
        candidate: { content: "Clean text", tests_passed: false },
      },
    );
    expect(bRound1.status).toBe(200);
    expect(bRound1.data.backtracked).toBe(true);
    expect(bRound1.data.swarm.current_round).toBe(2);

    // Round 2 fails -> max_rounds reached -> 409 EVAL_GATE_FAILED & stage='failed'.
    const bRound2 = await apiJson<{
      error?: { code?: string };
      swarm: V10SwarmRun;
      eval_result: RubricEvalRecord;
      backtracked: boolean;
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmBId}/advance`, ownerToken, {
      synthesis_summary: "Attempt 2 still without tests",
      candidate: { content: "Clean text again", tests_passed: false },
    });
    expect(bRound2.status).toBe(409);
    expect(bRound2.data.error?.code).toBe("EVAL_GATE_FAILED");
    expect(bRound2.data.backtracked).toBe(false);
    expect(bRound2.data.eval_result.passed).toBe(false);
    expect(bRound2.data.swarm.stage).toBe("failed");
  });

  it("recovers stale leases onto healthy standby room agents (excluding circuit-breaker tripped agents) and enforces lease_epoch fencing", async () => {
    const { store, org } = await createStudio("V10 Swarm Stale Recovery Org");
    const room = await store.createRoom(org.id, { name: "Failover Room", departmentId: null });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);

    const empFailed = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Primary Stalled Agent",
    });
    const empTripped = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Tripped Breaker Agent",
    });
    const empStandby = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Healthy Standby Agent",
    });

    // Trip circuit breaker on empTripped so recovery MUST skip it.
    await env.DB.prepare(
      `INSERT INTO v9_circuit_breaker_trips (
         id, org_id, room_id, employee_id, trip_reason, status, details_json, tripped_at
       ) VALUES (?, ?, ?, ?, 'ewma_velocity_spike', 'tripped', '{}', ?)`,
    )
      .bind(
        `cbt_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        empTripped.employeeId,
        new Date().toISOString(),
      )
      .run();

    const testEnv = v10SwarmEnv();

    const createRes = await apiJson<{ swarm: V10SwarmRun; branches: V10SwarmBranch[] }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Recover stalled branch onto standby agent",
        branches: [
          {
            branch_key: "exec_primary",
            title: "Primary execution slice",
            assignee_employee_id: empFailed.employeeId,
            lease_globs: ["apps/api/**"],
          },
        ],
      },
    );
    expect(createRes.status).toBe(201);
    const swarmId = createRes.data.swarm.id;
    const branch = createRes.data.branches[0]!;
    expect(branch.lease_epoch).toBe(1);

    // Expire branch lease in the past.
    await env.DB.prepare(`UPDATE v10_swarm_branches SET lease_expires_at = ? WHERE id = ?`)
      .bind("2020-01-01T00:00:00.000Z", branch.id)
      .run();

    const recoverRes = await apiJson<{
      swarm: V10SwarmRun;
      branches: V10SwarmBranch[];
      recovered_branches: string[];
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`, ownerToken, {
      recover_stale: true,
    });
    expect(recoverRes.status).toBe(200);
    expect(recoverRes.data.recovered_branches).toEqual([branch.id]);

    const recovered = recoverRes.data.branches.find((b) => b.id === branch.id)!;
    expect(recovered.lease_epoch).toBe(2);
    expect(recovered.status).toBe("recovered");
    expect(recovered.assignee_employee_id).toBe(empStandby.employeeId);
    expect(Date.parse(recovered.lease_expires_at!)).toBeGreaterThan(Date.now());

    // Old failed agent is now unauthorized (403 FORBIDDEN).
    const oldAgentSubmit = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${branch.id}/submit`,
      empFailed,
      { summary: "Late zombie submission" },
    );
    expect(oldAgentSubmit.status).toBe(403);
    expect(oldAgentSubmit.data.error?.code).toBe("FORBIDDEN");

    // Standby agent submitting with stale epoch 1 -> 409 SWARM_STALE_LEASE_EPOCH.
    const staleEpochSubmit = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${branch.id}/submit`,
      empStandby,
      { summary: "Stale epoch submit", lease_epoch: 1 },
    );
    expect(staleEpochSubmit.status).toBe(409);
    expect(staleEpochSubmit.data.error?.code).toBe("SWARM_STALE_LEASE_EPOCH");

    // Standby agent submitting with epoch 2 -> 200 OK.
    const validTakeoverSubmit = await apiJson<{ branch: V10SwarmBranch }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${branch.id}/submit`,
      empStandby,
      { summary: "Standby completed takeover cleanly", lease_epoch: 2, spent_microcents: 50_000 },
    );
    expect(validTakeoverSubmit.status).toBe(200);
    expect(validTakeoverSubmit.data.branch.status).toBe("submitted");
    expect(validTakeoverSubmit.data.branch.lease_epoch).toBe(2);
  });

  it("enforces cross-employee submit denial (403), cross-org isolation (404), readonly denial, and human manager cancellation", async () => {
    const { store, org } = await createStudio("V10 Swarm Security Org");
    const room = await store.createRoom(org.id, { name: "Secure Room", departmentId: null });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);

    const { org: foreignOrg } = await createStudio("V10 Foreign Org");
    const foreignOwnerToken = await issueHumanSessionToken(
      foreignOrg.id,
      foreignOrg.createdByUserId,
    );

    const empOwnerOfBranch = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Assigned Agent",
    });
    const empIntruder = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Other Employee",
    });
    const empReadOnly = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Readonly Observer",
      roomRole: "agent_readonly",
    });
    const plainHumanMember = await provisionHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      displayName: "Non-Manager Human",
      orgRole: "member",
      roomId: room.id,
      roomRole: "member",
    });
    const humanApprover = await provisionHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      displayName: "Room Approver Manager",
      orgRole: "member",
      roomId: room.id,
      roomRole: "approver",
    });

    const testEnv = v10SwarmEnv();

    // Readonly agent cannot create a swarm.
    const roCreate = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      empReadOnly,
      {
        goal: "Unauthorized readonly swarm",
        branches: [{ branch_key: "exec_1", title: "Exec", lease_globs: ["apps/**"] }],
      },
    );
    expect(roCreate.status).toBe(403);

    // Owner creates swarm with branch assigned to empOwnerOfBranch.
    const createRes = await apiJson<{ swarm: V10SwarmRun; branches: V10SwarmBranch[] }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Authorization boundary check",
        branches: [
          {
            branch_key: "exec_owned",
            title: "Owned branch",
            assignee_employee_id: empOwnerOfBranch.employeeId,
            lease_globs: ["apps/api/**"],
          },
        ],
      },
    );
    expect(createRes.status).toBe(201);
    const swarmId = createRes.data.swarm.id;
    const branchId = createRes.data.branches[0]!.id;

    // Cross-employee submit denial -> 403 FORBIDDEN.
    const crossEmpSubmit = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${branchId}/submit`,
      empIntruder,
      { summary: "Hijack attempt" },
    );
    expect(crossEmpSubmit.status).toBe(403);
    expect(crossEmpSubmit.data.error?.code).toBe("FORBIDDEN");

    // Non-manager human room member cannot submit someone else's branch -> 403 FORBIDDEN.
    const plainHumanSubmit = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${branchId}/submit`,
      plainHumanMember.token,
      { summary: "Non-manager submit attempt" },
    );
    expect(plainHumanSubmit.status).toBe(403);
    expect(plainHumanSubmit.data.error?.code).toBe("FORBIDDEN");

    // Cross-org isolation:
    // (a) Foreign org token against victim orgId fails org-scoped session verification (401).
    const crossOrgTokenRes = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "GET",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}`,
      foreignOwnerToken,
    );
    expect(crossOrgTokenRes.status).toBe(401);

    // (b) Foreign org owner querying victim roomId under foreignOrg.id gets 404 NOT_FOUND.
    const crossOrgRoomRes = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "GET",
      `/orgs/${foreignOrg.id}/rooms/${room.id}/swarms/${swarmId}`,
      foreignOwnerToken,
    );
    expect(crossOrgRoomRes.status).toBe(404);

    // (c) Sibling room in the same org cannot read another room's swarm (404 NOT_FOUND).
    const siblingRoom = await store.createRoom(org.id, {
      name: "Sibling Room",
      departmentId: null,
    });
    const crossRoomGet = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "GET",
      `/orgs/${org.id}/rooms/${siblingRoom.id}/swarms/${swarmId}`,
      ownerToken,
    );
    expect(crossRoomGet.status).toBe(404);

    // W7 RBAC parity: billing-role human member is denied when W7_TEAM_RBAC_V2_ENABLED='1'.
    const billingHuman = await provisionHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      displayName: "Billing Only User",
      orgRole: "member",
      roomId: room.id,
      roomRole: "approver",
    });
    await env.DB.prepare(
      `INSERT INTO w7_org_role_bindings (
         id, org_id, user_id, role, room_scope_json, status, granted_by, created_at, updated_at
       ) VALUES (?, ?, ?, 'billing', '[]', 'active', ?, ?, ?)`,
    )
      .bind(
        `w7rb_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        billingHuman.userId,
        org.createdByUserId,
        new Date().toISOString(),
        new Date().toISOString(),
      )
      .run();
    const w7Env = v10SwarmEnv({ W7_TEAM_RBAC_V2_ENABLED: "1" });
    const billingDenied = await apiJson<{ error?: { code?: string } }>(
      w7Env,
      "GET",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      billingHuman.token,
    );
    expect(billingDenied.status).toBe(403);

    // Employee cannot cancel swarm -> 403 FORBIDDEN.
    const empCancel = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/cancel`,
      empOwnerOfBranch,
      { reason: "Agent should not cancel" },
    );
    expect(empCancel.status).toBe(403);

    // Non-manager human member cannot cancel swarm -> 403 FORBIDDEN.
    const plainHumanCancel = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/cancel`,
      plainHumanMember.token,
      { reason: "Non-manager should not cancel" },
    );
    expect(plainHumanCancel.status).toBe(403);

    // Human room manager (approver) cancels swarm cleanly -> stage = 'cancelled'.
    const cancelRes = await apiJson<{ swarm: V10SwarmRun }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/cancel`,
      humanApprover.token,
      { reason: "Human manager halted run" },
    );
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.data.swarm.stage).toBe("cancelled");

    // Submitting to a cancelled swarm returns 409 SWARM_TERMINAL_STATE.
    const submitAfterCancel = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${branchId}/submit`,
      empOwnerOfBranch,
      { summary: "After cancellation" },
    );
    expect(submitAfterCancel.status).toBe(409);
    expect(submitAfterCancel.data.error?.code).toBe("SWARM_TERMINAL_STATE");
  });

  it("[R1-HIGH-3] blocks unauthorized advance overrides, rejects unverified/unrelated worktree spoofing, scans branch DLP outputs, and verifies real active TaskDO leases when modified_paths is omitted", async () => {
    const { store, org } = await createStudio("V10 Swarm R1-HIGH-3 Org");
    const room = await store.createRoom(org.id, {
      name: "Zero Trust Gate Room",
      departmentId: null,
    });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);

    const empParticipant = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Swarm Participant",
    });
    const empUnrelated = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Unrelated Room Employee",
    });
    const plainHumanMember = await provisionHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      displayName: "Plain Human Member",
      orgRole: "member",
      roomId: room.id,
      roomRole: "member",
    });

    await insertEnforcedRubricSuite({
      orgId: org.id,
      roomId: room.id,
      createdBy: org.createdByUserId,
      rubricName: "Strict Zero-Trust Swarm Gate",
      threshold: 100,
      criteria: [
        { id: "dlp", kind: "no_secrets_dlp", weight: 34 },
        { id: "tests", kind: "tests_passed_receipt", weight: 33 },
        { id: "lease", kind: "active_lease_coverage", weight: 33 },
      ],
    });

    const testEnv = v10SwarmEnv({ V9_CLOUD_WORKTREES_ENABLED: "0" });

    // Create a passing Cloud Worktree for an UNRELATED task in the same room.
    const unrelatedTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: `unrel_wt_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Unrelated Room Task",
      objective: "Different task in same room",
      roomId: room.id,
      dependsOn: [],
      expectedRoomId: room.id,
    });
    expect(unrelatedTask.decision).toBe("ALLOW");
    const unrelatedWorktreeId = `cwt_${crypto.randomUUID().replaceAll("-", "")}`;
    const unrelatedReceipt = "b".repeat(64);
    await env.DB.prepare(
      `INSERT INTO v9_cloud_worktrees (
         id, org_id, room_id, task_id, artifact_id, employee_id, repo_slug, branch_name,
         base_sha, target_paths_json, command, network_policy, adapter, plan_tier,
         lease_status, status, exit_code, stdout_log, duration_ms, verified_receipt_sha256,
         parent_worktree_id, triggered_by_type, triggered_by_id, created_at
       ) VALUES (?, ?, ?, ?, NULL, ?, 'acme/unrelated', 'main', NULL, '["apps/api/src/ok.ts"]',
                 'pnpm test', 'isolated_no_internet', 'mock', 'team', 'verified', 'completed', 0,
                 'all passed', 120, ?, NULL, 'employee', ?, ?)`,
    )
      .bind(
        unrelatedWorktreeId,
        org.id,
        room.id,
        unrelatedTask.taskId,
        empUnrelated.employeeId,
        unrelatedReceipt,
        empUnrelated.employeeId,
        new Date().toISOString(),
      )
      .run();

    // Launch swarm assigned to empParticipant with declared lease_globs.
    const createRes = await apiJson<{
      swarm: V10SwarmRun;
      branches: V10SwarmBranch[];
      lease_acquisitions?: Array<{ lease_id: string | null }>;
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms`, ownerToken, {
      goal: "Verify zero-trust rubric controls",
      max_rounds: 6,
      repo: "acme/swarm-h3",
      branches: [
        {
          branch_key: "exec_1",
          title: "Primary implementation branch",
          assignee_employee_id: empParticipant.employeeId,
          lease_globs: ["apps/api/**"],
        },
      ],
    });
    expect(createRes.status).toBe(201);
    const swarmId = createRes.data.swarm.id;
    const branch = createRes.data.branches[0]!;
    const acquiredLeaseId = createRes.data.lease_acquisitions?.[0]?.lease_id ?? null;
    expect(branch.task_id).toMatch(/^task_/);
    expect(acquiredLeaseId).toMatch(/^lse_/);

    // 1. Unrelated employee & non-manager human CANNOT call POST .../advance -> 403 FORBIDDEN.
    const unrelatedAdv = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      empUnrelated,
      { synthesis_summary: "Hijacked synthesis" },
    );
    expect(unrelatedAdv.status).toBe(403);
    expect(unrelatedAdv.data.error?.code).toBe("FORBIDDEN");

    const plainHumanAdv = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      plainHumanMember.token,
      { synthesis_summary: "Non-manager override" },
    );
    expect(plainHumanAdv.status).toBe(403);
    expect(plainHumanAdv.data.error?.code).toBe("FORBIDDEN");

    // 2. Branch submits content containing a secret -> later clean synthesis_summary MUST NOT mask it.
    const leakSub = await apiJson<{ branch: V10SwarmBranch }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${branch.id}/submit`,
      empParticipant,
      {
        summary: `Implemented route with token ${["ghp", "1234567890abcdef1234567890abcdef1234"].join("_")}`,
        spent_microcents: 10_000,
      },
    );
    expect(leakSub.status).toBe(200);

    // Advance parallel_execute -> synthesize as assigned participant.
    const toSynth = await apiJson<{ swarm: V10SwarmRun }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      empParticipant,
      {},
    );
    expect(toSynth.status).toBe(200);
    expect(toSynth.data.swarm.stage).toBe("synthesize");

    // Round 1: Clean body.synthesis_summary + fake 64-hex receipt + unrelated room worktree present ->
    // MUST fail BOTH no_secrets_dlp (branch leak) AND tests_passed_receipt (unverified 64-hex with flag=0).
    const round1 = await apiJson<{
      swarm: V10SwarmRun;
      eval_result: RubricEvalRecord;
      backtracked: boolean;
    }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      empParticipant,
      {
        synthesis_summary: "Completely clean synthesis summary trying to mask branch leak",
        candidate: {
          content: "Completely clean synthesis summary trying to mask branch leak",
          tests_passed: true,
          worktree_receipt_sha256: "f".repeat(64),
          test_output: "42 passed, 0 failed",
        },
      },
    );
    expect(round1.status).toBe(200);
    expect(round1.data.backtracked).toBe(true);
    expect(round1.data.eval_result.passed).toBe(false);
    expect(round1.data.eval_result.details.failed_criteria).toEqual(
      expect.arrayContaining(["dlp", "tests"]),
    );

    // Clean branch submission so DLP can pass on subsequent rounds.
    const cleanSub = await apiJson<{ branch: V10SwarmBranch }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${branch.id}/submit`,
      empParticipant,
      {
        summary: "Sanitized route implementation without credentials",
        spent_microcents: 5_000,
      },
    );
    expect(cleanSub.status).toBe(200);

    // Round 2: Employee omits worktree_id/worktree_receipt_sha256 while ONLY an unrelated room worktree exists ->
    // MUST NOT blindly fall back to roomWorktrees[0]!
    const round2 = await apiJson<{
      eval_result: RubricEvalRecord;
      backtracked: boolean;
    }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      empParticipant,
      {
        synthesis_summary: "Clean synthesis relying on unrelated room worktree",
        candidate: {
          content: "Clean synthesis relying on unrelated room worktree",
          tests_passed: true,
        },
      },
    );
    expect(round2.status).toBe(200);
    expect(round2.data.backtracked).toBe(true);
    expect(round2.data.eval_result.details.failed_criteria).toEqual(["tests"]);

    // Round 3: Employee explicitly passes the UNRELATED worktree_id -> MUST be rejected as not belonging to swarm!
    const round3 = await apiJson<{
      eval_result: RubricEvalRecord;
      backtracked: boolean;
    }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      empParticipant,
      {
        synthesis_summary: "Clean synthesis spoofing unrelated worktree_id",
        candidate: {
          content: "Clean synthesis spoofing unrelated worktree_id",
          tests_passed: true,
          worktree_id: unrelatedWorktreeId,
          worktree_receipt_sha256: unrelatedReceipt,
        },
      },
    );
    expect(round3.status).toBe(200);
    expect(round3.data.backtracked).toBe(true);
    expect(round3.data.eval_result.details.failed_criteria).toEqual(["tests"]);

    // Now insert a REAL passing Cloud Worktree belonging to THIS swarm's branch task_id.
    const swarmWorktreeId = `cwt_${crypto.randomUUID().replaceAll("-", "")}`;
    const swarmReceipt = "c".repeat(64);
    await env.DB.prepare(
      `INSERT INTO v9_cloud_worktrees (
         id, org_id, room_id, task_id, artifact_id, employee_id, repo_slug, branch_name,
         base_sha, target_paths_json, command, network_policy, adapter, plan_tier,
         lease_status, status, exit_code, stdout_log, duration_ms, verified_receipt_sha256,
         parent_worktree_id, triggered_by_type, triggered_by_id, created_at
       ) VALUES (?, ?, ?, ?, NULL, ?, 'acme/swarm-h3', ?, NULL, '[]',
                 'pnpm test', 'isolated_no_internet', 'mock', 'team', 'verified', 'completed', 0,
                 'all passed', 150, ?, NULL, 'employee', ?, ?)`,
    )
      .bind(
        swarmWorktreeId,
        org.id,
        room.id,
        branch.task_id,
        empParticipant.employeeId,
        `swarm/${swarmId}/exec_1`,
        swarmReceipt,
        empParticipant.employeeId,
        new Date().toISOString(),
      )
      .run();

    // Release the employee's TaskDO lease so NO real active lease covers declared lease_globs.
    const relRes = await taskStub(org.id).releaseLease({
      orgId: org.id,
      employeeId: empParticipant.employeeId,
      leaseId: acquiredLeaseId!,
      idempotencyKey: `rel_h3_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
    });
    expect(relRes.decision).toBe("ALLOW");

    // Round 4: Employee omits modified_paths (and tries to spoof active_lease_globs: ["**"]) ->
    // MUST NOT vacuously pass active_lease_coverage when branch declared lease_globs!
    const round4 = await apiJson<{
      eval_result: RubricEvalRecord;
      backtracked: boolean;
    }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      empParticipant,
      {
        synthesis_summary: "Clean synthesis with missing lease and omitted modified_paths",
        candidate: {
          content: "Clean synthesis with missing lease and omitted modified_paths",
          tests_passed: true,
          worktree_id: swarmWorktreeId,
          worktree_receipt_sha256: swarmReceipt,
          active_lease_globs: ["**"],
        },
      },
    );
    expect(round4.status).toBe(200);
    expect(round4.data.backtracked).toBe(true);
    expect(round4.data.eval_result.details.failed_criteria).toEqual(["lease"]);

    // Re-acquire real active TaskDO lease for branch.task_id covering apps/api/** -> Round 5 PASSES 100%!
    const reacquire = await taskStub(org.id).acquireLease({
      orgId: org.id,
      employeeId: empParticipant.employeeId,
      taskId: branch.task_id!,
      repo: "acme/swarm-h3",
      paths: ["apps/api/**"],
      ttlS: 600,
      idempotencyKey: `acq_h3_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
    });
    expect(reacquire.decision).toBe("ALLOW");

    const round5 = await apiJson<{
      swarm: V10SwarmRun;
      eval_result: RubricEvalRecord;
      backtracked: boolean;
    }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      empParticipant,
      {
        synthesis_summary: "Verified clean synthesis with swarm worktree and active TaskDO lease",
        candidate: {
          content: "Verified clean synthesis with swarm worktree and active TaskDO lease",
          tests_passed: true,
          worktree_id: swarmWorktreeId,
          worktree_receipt_sha256: swarmReceipt,
        },
      },
    );
    expect(round5.status).toBe(200);
    expect(round5.data.backtracked).toBe(false);
    expect(round5.data.eval_result.passed).toBe(true);
    expect(round5.data.eval_result.score).toBe(100);
    expect(round5.data.swarm.stage).toBe("completed");
  });

  it("[R1-MED-1] redacts secrets before persisting branch summary, critique_notes, and output_json while still flagging DLP eval violations", async () => {
    const { store, org } = await createStudio("V10 Swarm R1-MED-1 Org");
    const room = await store.createRoom(org.id, {
      name: "DLP Persistence Room",
      departmentId: null,
    });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);
    const emp = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Leaky Builder",
    });

    await insertEnforcedRubricSuite({
      orgId: org.id,
      roomId: room.id,
      createdBy: org.createdByUserId,
      rubricName: "DLP Only Gate",
      threshold: 100,
      criteria: [{ id: "dlp", kind: "no_secrets_dlp", weight: 100 }],
    });

    const testEnv = v10SwarmEnv();
    const createRes = await apiJson<{ swarm: V10SwarmRun; branches: V10SwarmBranch[] }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Check secret redaction in D1 persistence",
        max_rounds: 2,
        branches: [
          {
            branch_key: "exec_dlp",
            title: "Branch with secrets",
            assignee_employee_id: emp.employeeId,
            lease_globs: ["apps/api/**"],
          },
        ],
      },
    );
    expect(createRes.status).toBe(201);
    const swarmId = createRes.data.swarm.id;
    const branchId = createRes.data.branches[0]!.id;

    const ghSecret = ["ghp", "abcdef1234567890abcdef1234567890abcd"].join("_");
    const apiSecretVal = "SuperSecretApiKeyValue987654321";
    const passSecretVal = "UltraSecretPassword123456789!";

    const subRes = await apiJson<{ branch: V10SwarmBranch }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/branches/${branchId}/submit`,
      emp,
      {
        summary: `Connected with ${ghSecret} and api_key=${apiSecretVal}`,
        critique_notes: `Reviewed password=${passSecretVal}`,
        output_json: { api_key: apiSecretVal, safe_note: "ok" },
      },
    );
    expect(subRes.status).toBe(200);
    // API response must not leak raw secrets OR internal DLP bookkeeping fields.
    expect(subRes.data.branch.summary).not.toContain(ghSecret);
    expect(subRes.data.branch.summary).not.toContain(apiSecretVal);
    expect(subRes.data.branch.critique_notes).not.toContain(passSecretVal);
    expect(JSON.stringify(subRes.data.branch.output_json)).not.toContain(apiSecretVal);
    expect("__v10_dlp_flags" in subRes.data.branch.output_json).toBe(false);

    // Raw D1 row must NEVER store plaintext credentials.
    const rawRow = await env.DB.prepare(
      `SELECT summary, critique_notes, output_json FROM v10_swarm_branches WHERE id = ?`,
    )
      .bind(branchId)
      .first<{ summary: string; critique_notes: string; output_json: string }>();
    expect(rawRow).toBeTruthy();
    expect(rawRow!.summary).not.toContain(ghSecret);
    expect(rawRow!.summary).not.toContain(apiSecretVal);
    expect(rawRow!.critique_notes).not.toContain(passSecretVal);
    expect(rawRow!.output_json).not.toContain(apiSecretVal);

    // Advance to synthesize, then attempt to complete with a clean synthesis_summary -> DLP MUST still fail!
    await apiJson(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      ownerToken,
      {},
    );
    const evalFail = await apiJson<{ eval_result: RubricEvalRecord; backtracked: boolean }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      ownerToken,
      {
        synthesis_summary: "Clean manager synthesis after branch leak",
        candidate: { content: "Clean manager synthesis after branch leak" },
      },
    );
    expect(evalFail.status).toBe(200);
    expect(evalFail.data.backtracked).toBe(true);
    expect(evalFail.data.eval_result.passed).toBe(false);
    expect(evalFail.data.eval_result.score).toBe(0);
  });

  it("[R1-MED-2] fences advance stage transitions against concurrent cancellation and fences submit against omitted-lease_epoch stale assignee overwrites", async () => {
    const { store, org } = await createStudio("V10 Swarm R1-MED-2 Org");
    const room = await store.createRoom(org.id, { name: "Concurrency Room", departmentId: null });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);
    const empA = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Agent A",
    });
    const empB = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Agent B",
    });

    await insertEnforcedRubricSuite({
      orgId: org.id,
      roomId: room.id,
      createdBy: org.createdByUserId,
      rubricName: "CAS Race Gate",
      threshold: 100,
      criteria: [{ id: "dlp", kind: "no_secrets_dlp", weight: 100 }],
    });

    const baseEnv = v10SwarmEnv();

    // Helper: create a D1 proxy that runs an injected hook right before matching SQL statements execute.
    function makeRacingDb(
      db: D1Database,
      predicate: (sql: string) => boolean,
      onBeforeRun: () => Promise<void>,
    ): D1Database {
      let fired = false;
      const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement =>
        new Proxy(stmt, {
          get(target, prop, receiver) {
            const orig = Reflect.get(target, prop, receiver) as unknown;
            if (typeof orig !== "function") return orig;
            if (prop === "bind") {
              return (...args: unknown[]) =>
                wrapStmt(
                  (orig as (...a: unknown[]) => D1PreparedStatement).apply(target, args),
                  sql,
                );
            }
            if (prop === "first" || prop === "run" || prop === "all") {
              return async (...args: unknown[]) => {
                if (!fired && predicate(sql)) {
                  fired = true;
                  await onBeforeRun();
                }
                return (orig as (...a: unknown[]) => Promise<unknown>).apply(target, args);
              };
            }
            return (...args: unknown[]) =>
              (orig as (...a: unknown[]) => unknown).apply(target, args);
          },
        });

      return new Proxy(db, {
        get(target, prop, receiver) {
          const orig = Reflect.get(target, prop, receiver) as unknown;
          if (prop === "prepare" && typeof orig === "function") {
            return (sql: string) =>
              wrapStmt((orig as (q: string) => D1PreparedStatement).call(target, sql), sql);
          }
          return typeof orig === "function"
            ? (...args: unknown[]) => (orig as (...a: unknown[]) => unknown).apply(target, args)
            : orig;
        },
      });
    }

    // --- Race 1: POST .../submit WITHOUT body.lease_epoch races with stale takeover reassigning empA -> empB ---
    const swarm1Res = await apiJson<{ swarm: V10SwarmRun; branches: V10SwarmBranch[] }>(
      baseEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Test submit CAS fencing",
        branches: [
          {
            branch_key: "exec_race",
            title: "Contested branch",
            assignee_employee_id: empA.employeeId,
            lease_globs: ["apps/api/**"],
          },
        ],
      },
    );
    expect(swarm1Res.status).toBe(201);
    const swarm1Id = swarm1Res.data.swarm.id;
    const branch1Id = swarm1Res.data.branches[0]!.id;

    const racingSubmitDb = makeRacingDb(
      env.DB,
      (sql) => sql.includes("UPDATE v10_swarm_branches") && sql.includes("status = 'submitted'"),
      async () => {
        // Simulate concurrent stale takeover bumping lease_epoch to 2 and assigning empB.
        await env.DB.prepare(
          `UPDATE v10_swarm_branches
           SET assignee_employee_id = ?, lease_epoch = 2, status = 'recovered'
           WHERE id = ?`,
        )
          .bind(empB.employeeId, branch1Id)
          .run();
      },
    );

    const racedSubmit = await apiJson<{ error?: { code?: string } }>(
      v10SwarmEnv({ DB: racingSubmitDb }),
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarm1Id}/branches/${branch1Id}/submit`,
      empA,
      {
        // Note: lease_epoch intentionally OMITTED!
        summary: "Stale empA overwrite attempt",
        spent_microcents: 250_000,
      },
    );
    expect(racedSubmit.status).toBe(409);
    expect(racedSubmit.data.error?.code).toBe("SWARM_STALE_LEASE_EPOCH");

    // Verify empB's branch state was NOT overwritten and swarm spend was compensated back to 0.
    const branchAfterRace = await env.DB.prepare(
      `SELECT assignee_employee_id, lease_epoch, status, summary FROM v10_swarm_branches WHERE id = ?`,
    )
      .bind(branch1Id)
      .first<{
        assignee_employee_id: string;
        lease_epoch: number;
        status: string;
        summary: string;
      }>();
    expect(branchAfterRace).toEqual({
      assignee_employee_id: empB.employeeId,
      lease_epoch: 2,
      status: "recovered",
      summary: "",
    });
    const swarm1AfterRace = await env.DB.prepare(
      `SELECT spent_microcents FROM v10_swarm_runs WHERE id = ?`,
    )
      .bind(swarm1Id)
      .first<{ spent_microcents: number }>();
    expect(swarm1AfterRace?.spent_microcents).toBe(0);

    // --- Race 2: POST .../advance races with POST .../cancel during rubric evaluation -> NO resurrection! ---
    await apiJson(
      baseEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarm1Id}/branches/${branch1Id}/submit`,
      empB,
      { summary: "Clean standby delivery", lease_epoch: 2 },
    );
    await apiJson(
      baseEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarm1Id}/advance`,
      ownerToken,
      {},
    );

    const racingAdvanceDb = makeRacingDb(
      env.DB,
      (sql) => sql.includes("UPDATE v10_swarm_runs") && sql.includes("SET stage = 'completed'"),
      async () => {
        // Concurrent human cancellation wins while rubric eval was running!
        const cancelRes = await apiJson<{ swarm: V10SwarmRun }>(
          baseEnv,
          "POST",
          `/orgs/${org.id}/rooms/${room.id}/swarms/${swarm1Id}/cancel`,
          ownerToken,
          { reason: "Cancelled mid-evaluation" },
        );
        expect(cancelRes.status).toBe(200);
        expect(cancelRes.data.swarm.stage).toBe("cancelled");
      },
    );

    const racedAdvance = await apiJson<{ error?: { code?: string } }>(
      v10SwarmEnv({ DB: racingAdvanceDb }),
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarm1Id}/advance`,
      ownerToken,
      {
        synthesis_summary: "Attempting completion after concurrent cancel",
        candidate: { content: "Attempting completion after concurrent cancel" },
      },
    );
    expect(racedAdvance.status).toBe(409);
    expect(racedAdvance.data.error?.code).toBe("SWARM_CONCURRENT_MODIFICATION");

    const finalStage = await env.DB.prepare(`SELECT stage FROM v10_swarm_runs WHERE id = ?`)
      .bind(swarm1Id)
      .first<{ stage: string }>();
    expect(finalStage?.stage).toBe("cancelled");
  });

  it("[R1-MED-5] enforces employee & room-wide circuit breakers on swarm creation/recovery and syncs TaskDO leases and assignment on employee-triggered takeover", async () => {
    const { store, org } = await createStudio("V10 Swarm R1-MED-5 Org");
    const room = await store.createRoom(org.id, {
      name: "Breaker & Sync Room",
      departmentId: null,
    });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);

    const empFailed = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Primary Agent",
    });
    const empPeer = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Peer Participant Agent",
    });
    const empTripped = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Tripped Agent",
    });
    const empStandby = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Standby Agent",
    });
    const testEnv = v10SwarmEnv();

    // 1. Employee-specific circuit breaker blocks initial assignment in POST .../swarms -> 409 AGENT_CIRCUIT_BREAKER_TRIPPED.
    await env.DB.prepare(
      `INSERT INTO v9_circuit_breaker_trips (
         id, org_id, room_id, employee_id, trip_reason, status, details_json, tripped_at
       ) VALUES (?, ?, ?, ?, 'ewma_velocity_spike', 'tripped', '{}', ?)`,
    )
      .bind(
        `cbt_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        empTripped.employeeId,
        new Date().toISOString(),
      )
      .run();

    const assignTrippedRes = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Attempt to assign tripped employee",
        branches: [
          {
            branch_key: "exec_tripped",
            title: "Tripped slice",
            assignee_employee_id: empTripped.employeeId,
            lease_globs: ["apps/api/**"],
          },
        ],
      },
    );
    expect(assignTrippedRes.status).toBe(409);
    expect(assignTrippedRes.data.error?.code).toBe("AGENT_CIRCUIT_BREAKER_TRIPPED");

    // 2. Create healthy swarm with explicit repo so we can verify TaskDO lease/assign transfer on takeover.
    const createRes = await apiJson<{ swarm: V10SwarmRun; branches: V10SwarmBranch[] }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Verify TaskDO sync on employee-triggered stale takeover",
        repo: "acme/takeover-sync",
        branches: [
          {
            branch_key: "exec_primary",
            title: "Stallable slice",
            assignee_employee_id: empFailed.employeeId,
            lease_globs: ["apps/api/**"],
          },
          {
            branch_key: "exec_peer",
            title: "Peer participant slice",
            assignee_employee_id: empPeer.employeeId,
            lease_globs: ["apps/web/**"],
          },
        ],
      },
    );
    expect(createRes.status).toBe(201);
    const swarmId = createRes.data.swarm.id;
    const primaryBranch = createRes.data.branches.find((b) => b.branch_key === "exec_primary")!;
    expect(primaryBranch.task_id).toMatch(/^task_/);

    // Confirm empFailed currently holds the active TaskDO lease for primaryBranch.task_id.
    const beforeFailedLeases = await taskStub(org.id).listLeases({
      orgId: org.id,
      employeeId: empFailed.employeeId,
      roomId: room.id,
      onlyMine: true,
    });
    expect(beforeFailedLeases.leases.some((l) => l.taskId === primaryBranch.task_id)).toBe(true);

    // 3. Insert a ROOM-WIDE circuit breaker trip (employee_id IS NULL) -> blocks both POST .../swarms AND recover_stale!
    const roomTripId = `cbt_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO v9_circuit_breaker_trips (
         id, org_id, room_id, employee_id, trip_reason, status, details_json, tripped_at
       ) VALUES (?, ?, ?, NULL, 'a2a_ping_pong_6turn', 'tripped', '{}', ?)`,
    )
      .bind(roomTripId, org.id, room.id, new Date().toISOString())
      .run();

    const roomTrippedCreate = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Blocked by room-wide circuit breaker",
        branches: [
          {
            branch_key: "exec_blocked",
            title: "Blocked slice",
            assignee_employee_id: empStandby.employeeId,
            lease_globs: ["docs/**"],
          },
        ],
      },
    );
    expect(roomTrippedCreate.status).toBe(409);
    expect(roomTrippedCreate.data.error?.code).toBe("AGENT_CIRCUIT_BREAKER_TRIPPED");

    // Expire primaryBranch in v10_swarm_branches while room-wide breaker is tripped -> recovery must skip ALL agents!
    await env.DB.prepare(`UPDATE v10_swarm_branches SET lease_expires_at = ? WHERE id = ?`)
      .bind("2020-01-01T00:00:00.000Z", primaryBranch.id)
      .run();

    const blockedRecover = await apiJson<{ recovered_branches: string[] }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`,
      empPeer,
      { recover_stale: true },
    );
    expect(blockedRecover.status).toBe(200);
    expect(blockedRecover.data.recovered_branches).toEqual([]);

    // 4. Reset the room-wide circuit breaker -> now EMPLOYEE participant (empPeer) triggers recover_stale!
    await env.DB.prepare(
      `UPDATE v9_circuit_breaker_trips SET status = 'reset', reset_by = ?, reset_at = ? WHERE id = ?`,
    )
      .bind(org.createdByUserId, new Date().toISOString(), roomTripId)
      .run();

    const empRecover = await apiJson<{
      branches: V10SwarmBranch[];
      recovered_branches: string[];
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms/${swarmId}/advance`, empPeer, {
      recover_stale: true,
    });
    expect(empRecover.status).toBe(200);
    expect(empRecover.data.recovered_branches).toEqual([primaryBranch.id]);

    const recoveredBranch = empRecover.data.branches.find((b) => b.id === primaryBranch.id)!;
    expect(recoveredBranch.assignee_employee_id).toBe(empStandby.employeeId);
    expect(recoveredBranch.lease_epoch).toBe(2);
    expect(recoveredBranch.status).toBe("recovered");

    // Verify TaskDO task assignment was synchronized to empStandby even though caller was an EMPLOYEE!
    const projectedTask = await env.DB.prepare(
      `SELECT assignee_id, state FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(org.id, primaryBranch.task_id)
      .first<{ assignee_id: string | null; state: string }>();
    expect(projectedTask?.assignee_id).toBe(empStandby.employeeId);

    // Verify failed agent's TaskDO lease was released AND standby agent holds a fresh active TaskDO lease!
    const afterFailedLeases = await taskStub(org.id).listLeases({
      orgId: org.id,
      employeeId: empFailed.employeeId,
      roomId: room.id,
      onlyMine: true,
    });
    expect(afterFailedLeases.leases.some((l) => l.taskId === primaryBranch.task_id)).toBe(false);

    const standbyLeases = await taskStub(org.id).listLeases({
      orgId: org.id,
      employeeId: empStandby.employeeId,
      roomId: room.id,
      onlyMine: true,
    });
    const transferredLease = standbyLeases.leases.find((l) => l.taskId === primaryBranch.task_id);
    expect(transferredLease).toBeDefined();
    expect(transferredLease?.repo).toBe("acme/takeover-sync");
    expect(transferredLease?.paths).toEqual(["apps/api/**"]);
  });

  it("[R1-LOW-4] detects compile-time lease overlap across critic/synthesizer roles and fails closed with 409 WORKTREE_LEASE_CONFLICT + rollback on TaskDO acquireLease conflict", async () => {
    const { store, org } = await createStudio("V10 Swarm R1-LOW-4 Org");
    const room = await store.createRoom(org.id, {
      name: "Lease Conflict Room",
      departmentId: null,
    });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);

    const empA = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Agent One",
    });
    const empB = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      displayName: "Agent Two",
    });
    const testEnv = v10SwarmEnv();

    // 1. Compile-time overlap between executor and critic -> 409 SWARM_LEASE_OVERLAP.
    const execCriticOverlap = await apiJson<{
      error?: { code?: string };
      conflicts?: V10SwarmLeaseConflict[];
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms`, ownerToken, {
      goal: "Executor vs Critic glob overlap",
      topology: "fan_out_debate_synthesize",
      branches: [
        {
          branch_key: "exec_1",
          title: "Executor slice",
          role: "executor",
          assignee_employee_id: empA.employeeId,
          lease_globs: ["apps/api/**"],
        },
        {
          branch_key: "critic_1",
          title: "Critic with conflicting glob",
          role: "critic",
          assignee_employee_id: empB.employeeId,
          lease_globs: ["apps/api/src/index.ts"],
        },
      ],
    });
    expect(execCriticOverlap.status).toBe(409);
    expect(execCriticOverlap.data.error?.code).toBe("SWARM_LEASE_OVERLAP");
    expect(execCriticOverlap.data.conflicts).toHaveLength(1);

    // 2. Compile-time overlap between critic and synthesizer -> 409 SWARM_LEASE_OVERLAP.
    const criticSynthOverlap = await apiJson<{ error?: { code?: string } }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Critic vs Synthesizer glob overlap",
        topology: "fan_out_debate_synthesize",
        branches: [
          {
            branch_key: "critic_docs",
            title: "Critic docs",
            role: "critic",
            assignee_employee_id: empA.employeeId,
            lease_globs: ["docs/**"],
          },
          {
            branch_key: "synth_docs",
            title: "Synthesizer docs",
            role: "synthesizer",
            assignee_employee_id: empB.employeeId,
            lease_globs: ["docs/architecture.md"],
          },
        ],
      },
    );
    expect(criticSynthOverlap.status).toBe(409);
    expect(criticSynthOverlap.data.error?.code).toBe("SWARM_LEASE_OVERLAP");

    // 3. Live TaskDO lease conflict across two swarms on the same repo -> fail closed 409 WORKTREE_LEASE_CONFLICT + rollback!
    const swarm1 = await apiJson<{ swarm: V10SwarmRun }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Swarm 1 acquires apps/api/** on acme/shared-repo",
        topology: "fan_out_debate_synthesize",
        repo: "acme/shared-repo",
        branches: [
          {
            branch_key: "exec_api",
            title: "API holder",
            assignee_employee_id: empA.employeeId,
            lease_globs: ["apps/api/**"],
          },
        ],
      },
    );
    expect(swarm1.status).toBe(201);

    const swarm2Conflict = await apiJson<{
      error?: { code?: string };
      branch_key?: string;
      lease_reason?: string;
    }>(testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/swarms`, ownerToken, {
      goal: "Swarm 2 tries docs/** then conflicts on apps/api/src/routes.ts",
      topology: "fan_out_debate_synthesize",
      repo: "acme/shared-repo",
      branches: [
        {
          branch_key: "exec_docs",
          title: "Non-conflicting branch acquired first",
          assignee_employee_id: empB.employeeId,
          lease_globs: ["docs/**"],
        },
        {
          branch_key: "exec_conflict",
          title: "Conflicting API branch",
          assignee_employee_id: empA.employeeId,
          lease_globs: ["apps/api/src/routes.ts"],
        },
      ],
    });
    expect(swarm2Conflict.status).toBe(409);
    expect(swarm2Conflict.data.error?.code).toBe("WORKTREE_LEASE_CONFLICT");
    expect(swarm2Conflict.data.branch_key).toBe("exec_conflict");
    expect(swarm2Conflict.data.lease_reason).toBe("LEASE_CONFLICT");

    // Verify Swarm 2 was NOT persisted in D1 and exec_docs's lease was rolled back so Swarm 3 can lease docs/**!
    const swarmCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM v10_swarm_runs WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, room.id)
      .first<{ cnt: number }>();
    expect(swarmCount?.cnt).toBe(1);

    const swarm3Docs = await apiJson<{ swarm: V10SwarmRun }>(
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/swarms`,
      ownerToken,
      {
        goal: "Swarm 3 claims rolled-back docs/** cleanly",
        topology: "fan_out_debate_synthesize",
        repo: "acme/shared-repo",
        branches: [
          {
            branch_key: "exec_docs_clean",
            title: "Clean docs branch",
            assignee_employee_id: empB.employeeId,
            lease_globs: ["docs/**"],
          },
        ],
      },
    );
    expect(swarm3Docs.status).toBe(201);
  });

  it("[R1-MED-7] chunks the IN (...) branch query in GET .../swarms so limit=100 never exceeds D1's 100-bind-parameter limit", async () => {
    const { store, org } = await createStudio("V10 Swarm R1-MED-7 Org");
    const room = await store.createRoom(org.id, { name: "Large Listing Room", departmentId: null });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);
    const testEnv = v10SwarmEnv();

    // Seed 100 swarm runs + 100 branches directly in D1 so GET ?limit=100 spans multiple <=80 chunks.
    const runStmts: D1PreparedStatement[] = [];
    const branchStmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 100; i += 1) {
      const hex = i.toString(16).padStart(32, "0");
      const swarmId = `swm_${hex}`;
      const branchId = `swb_${hex}`;
      const ts = new Date(Date.UTC(2026, 0, 1, 0, Math.floor(i / 60), i % 60)).toISOString();
      runStmts.push(
        env.DB.prepare(
          `INSERT INTO v10_swarm_runs (
             id, org_id, room_id, goal, topology, stage, current_round, max_rounds,
             total_budget_microcents, spent_microcents, eval_suite_id,
             latest_eval_run_id, latest_eval_score, synthesis_summary, synthesis_output_json,
             created_by_type, created_by_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'fan_out_debate_synthesize', 'parallel_execute', 1, 3,
                     50000000, 0, NULL, NULL, NULL, '', '{}', 'human', ?, ?, ?)`,
        ).bind(swarmId, org.id, room.id, `Swarm #${i}`, org.createdByUserId, ts, ts),
      );
      branchStmts.push(
        env.DB.prepare(
          `INSERT INTO v10_swarm_branches (
             id, swarm_id, org_id, room_id, branch_key, title, role, task_id,
             assignee_employee_id, lease_globs_json, lease_epoch, allocated_microcents,
             spent_microcents, status, summary, critique_notes, output_json,
             artifact_id, worktree_receipt_sha256, lease_expires_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'exec_1', ?, 'executor', NULL, NULL, '[]', 1, 50000000,
                     0, 'running', '', '', '{}', NULL, NULL, NULL, ?, ?)`,
        ).bind(branchId, swarmId, org.id, room.id, `Branch #${i}`, ts, ts),
      );
    }
    await env.DB.batch(runStmts);
    await env.DB.batch(branchStmts);

    const listRes = await apiJson<{ swarms: V10SwarmRun[] }>(
      testEnv,
      "GET",
      `/orgs/${org.id}/rooms/${room.id}/swarms?limit=100`,
      ownerToken,
    );
    expect(listRes.status).toBe(200);
    expect(listRes.data.swarms).toHaveLength(100);
    for (const s of listRes.data.swarms) {
      expect(s.branches).toHaveLength(1);
      expect(s.branch_counts.total).toBe(1);
    }
  });
});
