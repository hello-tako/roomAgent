import { sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished } from "vitest";
import worker from "../src/index";
import {
  verifyLatestRoomEvalGateIfEnabled,
  type OTelTraceFlamegraph,
  type OTelTraceSummary,
  type RubricEvalRecord,
  type SerializedRubricEvalSuite,
} from "../src/v9-otel-eval-gate";
import {
  agentStub,
  artifactStub,
  createStudio,
  hire,
  organizationStub,
  roomStub,
  taskStub,
} from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function n5OtelEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    V9_OTEL_EVAL_GATE_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    AUDIT_CHAIN_KEY: "n5b-test-audit-hmac-chain-secret-key-32",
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
  orgRole: "admin" | "member";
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
  roomId?: string;
  roomRole?: "member" | "agent_readonly";
  displayName: string;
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

  if (input.roomId) {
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

describe("Wave N5-B: OpenTelemetry GenAI Trace Flamegraph & Automated Rubric Eval Gate", () => {
  it("returns 404 FEATURE_DISABLED across all traces and evals routes when V9_OTEL_EVAL_GATE_ENABLED='0'", async () => {
    const { store, org } = await createStudio("N5-B Flag Off Org");
    const room = await store.createRoom(org.id, { name: "OTel Gate Off Room", departmentId: null });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);
    const offEnv = n5OtelEnv({ V9_OTEL_EVAL_GATE_ENABLED: "0" });

    const endpoints: Array<[string, string, Record<string, unknown>?]> = [
      [
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/traces/spans`,
        { trace_id: "trace_flag_off_01", span_id: "span_01", name: "gen_ai.chat", duration_ms: 10 },
      ],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/traces`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/traces/trace_flag_off_01/flamegraph`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/evals/suites`],
      [
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/evals/suites`,
        { rubric_name: "Disabled Suite", threshold: 85 },
      ],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/evals`],
      [
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/evals/run`,
        { target_ref: "pr/1", candidate: { content: "clean", tests_passed: true } },
      ],
    ];

    for (const [method, path, payload] of endpoints) {
      const res = await worker.fetch(
        new Request(`https://placeholder-api.test${path}`, {
          method,
          headers: {
            authorization: `Bearer ${ownerToken}`,
            ...(payload ? { "content-type": "application/json" } : {}),
          },
          ...(payload ? { body: JSON.stringify(payload) } : {}),
        }),
        offEnv,
        ctx,
      );
      expect(res.status, `${method} ${path} should return 404 when flag is 0`).toBe(404);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe("FEATURE_DISABLED");
    }

    const helperOff = await verifyLatestRoomEvalGateIfEnabled(offEnv, org.id, room.id, "pr/1");
    expect(helperOff).toEqual({ ok: true });
  });

  it("ingests W3C GenAI span batches, redacts secrets, auto-computes microcent pricing, resolves cycle-safe depths, and serves OTelTraceFlamegraph", async () => {
    const onEnv = n5OtelEnv({ V9_EDGE_PERF_ENABLED: "1" });
    const { store, org } = await createStudio("N5-B OTel Flamegraph Org");
    const room = await store.createRoom(org.id, { name: "Flamegraph Room", departmentId: null });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);
    const agent = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      roomRole: "member",
      displayName: "Tracer Agent",
    });

    const w3cTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const traceparent = `00-${w3cTraceId}-00f067aa0ba902b7-01`;
    const leakedOpenAiKey = "sk-proj-supersecretkeyvalue1234567890abcdef";
    const leakedGithubPat = ["ghp_", "abcdefghijklmnopqrstuvwxyz123456"].join("");

    // 1. Batch ingestion using W3C traceparent header (trace_id omitted from JSON body)
    const ingestRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/traces/spans`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent.token}`,
          "x-employee-id": agent.employeeId,
          traceparent,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          spans: [
            {
              span_id: "span_hitl",
              parent_span_id: "span_root",
              name: "Await human approval",
              operation: "gen_ai.hitl_gate",
              model: "custom-unlisted-model",
              start_offset_ms: 210,
              duration_ms: 90,
              input_tokens: 100,
              output_tokens: 50,
              status: "hitl_paused",
              attributes: {
                approval_required: true,
                step_index: 2,
              },
            },
            {
              span_id: "span_sub_llm",
              parent_span_id: "span_tool_call",
              name: "Summarize diff with Bearer secretbearer987654321",
              operation: "gen_ai.chat",
              model: "gpt-5.4-mini",
              start_offset_ms: 60,
              duration_ms: 80,
              input_tokens: 1000,
              output_tokens: 500,
              status: "ok",
              attributes: {
                provider_token: leakedGithubPat,
                cached: false,
              },
            },
            {
              span_id: "span_root",
              parent_span_id: null,
              name: "Orchestrate PR review",
              operation: "gen_ai.invoke_agent",
              model: "claude-sonnet-4-6",
              start_offset_ms: 0,
              duration_ms: 320,
              input_tokens: 2000,
              output_tokens: 1000,
              status: "ok",
              attributes: {
                "gen_ai.system": "anthropic",
                api_key_debug: leakedOpenAiKey,
                temperature: 0.2,
              },
            },
            {
              span_id: "span_tool_call",
              parent_span_id: "span_root",
              name: "mcp.github.get_pull_request",
              operation: "gen_ai.execute_tool",
              model: "claude-sonnet-4-6",
              start_offset_ms: 35,
              duration_ms: 140,
              input_tokens: 0,
              output_tokens: 0,
              cost_microcents: 125,
              status: "error",
              attributes: {
                http_status: 502,
                retried: true,
              },
            },
          ],
        }),
      }),
      onEnv,
      ctx,
    );

    expect(ingestRes.status).toBe(201);
    const ingestJson = (await ingestRes.json()) as {
      ok: boolean;
      trace_id: string;
      ingested_count: number;
    };
    expect(ingestJson).toEqual({
      ok: true,
      trace_id: w3cTraceId,
      ingested_count: 4,
    });

    // Verify raw secrets were scrubbed BEFORE persistence in D1
    const rawDbRows = await env.DB.prepare(
      `SELECT name, attributes_json FROM v9_otel_genai_spans WHERE org_id = ? AND trace_id = ?`,
    )
      .bind(org.id, w3cTraceId)
      .all<{ name: string; attributes_json: string }>();
    const serializedDbDump = JSON.stringify(rawDbRows.results ?? []);
    expect(serializedDbDump).not.toContain(leakedOpenAiKey);
    expect(serializedDbDump).not.toContain(leakedGithubPat);
    expect(serializedDbDump).not.toContain("secretbearer987654321");

    // 2. Single-span upsert updates span_hitl without duplicating rows
    const upsertSingleRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/traces/spans`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent.token}`,
          "x-employee-id": agent.employeeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          trace_id: w3cTraceId,
          span_id: "span_hitl",
          parent_span_id: "span_root",
          name: "Await human approval (approved)",
          operation: "gen_ai.hitl_gate",
          model: "custom-unlisted-model",
          start_offset_ms: 210,
          duration_ms: 110,
          input_tokens: 100,
          output_tokens: 50,
          status: "hitl_paused",
          attributes: {
            approval_required: true,
            approved: true,
          },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(upsertSingleRes.status).toBe(201);

    // 3. Query Flamegraph: verify deterministic waterfall DFS order, depth, redaction, and auto-cost
    // claude-sonnet-4-6: 2000 * 300M / 1M + 1000 * 1500M / 1M = 600_000 + 1_500_000 = 2_100_000 microcents
    // gpt-5.4-mini: 1000 * 15M / 1M + 500 * 60M / 1M = 15_000 + 30_000 = 45_000 microcents
    // span_tool_call explicit: 125 microcents; custom-unlisted-model: 0 microcents -> total = 2_145_125
    const flameRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/traces/${w3cTraceId}/flamegraph`,
        {
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      onEnv,
      ctx,
    );
    expect(flameRes.status).toBe(200);
    const flame = (await flameRes.json()) as OTelTraceFlamegraph;
    expect(flame.trace_id).toBe(w3cTraceId);
    expect(flame.room_id).toBe(room.id);
    expect(flame.total_duration_ms).toBe(320);
    expect(flame.total_input_tokens).toBe(3100);
    expect(flame.total_output_tokens).toBe(1550);
    expect(flame.total_cost_microcents).toBe(2_145_125);

    expect(flame.spans.map((s) => [s.span_id, s.depth])).toEqual([
      ["span_root", 0],
      ["span_tool_call", 1],
      ["span_sub_llm", 2],
      ["span_hitl", 1],
    ]);

    const rootSpan = flame.spans[0]!;
    expect(rootSpan.cost_microcents).toBe(2_100_000);
    expect(rootSpan.attributes.api_key_debug).toBe("[REDACTED_KEY]");

    const subSpan = flame.spans[2]!;
    expect(subSpan.cost_microcents).toBe(45_000);
    expect(subSpan.name).toContain("Bearer [REDACTED]");
    expect(subSpan.attributes.provider_token).toBe("[REDACTED_GITHUB_TOKEN]");

    const hitlSpan = flame.spans[3]!;
    expect(hitlSpan.duration_ms).toBe(110);
    expect(hitlSpan.cost_microcents).toBe(0);
    expect(hitlSpan.attributes.approved).toBe(true);

    // 4. List recent room traces
    const listTracesRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/traces`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      onEnv,
      ctx,
    );
    expect(listTracesRes.status).toBe(200);
    const listTracesJson = (await listTracesRes.json()) as {
      traces: OTelTraceSummary[];
      items: OTelTraceSummary[];
    };
    expect(listTracesJson.traces).toHaveLength(1);
    expect(listTracesJson.items).toEqual(listTracesJson.traces);
    expect(listTracesJson.traces[0]).toMatchObject({
      trace_id: w3cTraceId,
      span_count: 4,
      total_duration_ms: 320,
      total_input_tokens: 3100,
      total_output_tokens: 1550,
      total_cost_microcents: 2_145_125,
      has_error: true,
    });

    // 5. Cycle-safe parent->child depth computation & 0..32 clamping
    const cycleTraceId = "trace_cycle_clamp_test_01";
    const deepChainSpans = Array.from({ length: 36 }, (_, idx) => ({
      span_id: `chain_${String(idx).padStart(2, "0")}`,
      parent_span_id: idx === 0 ? null : `chain_${String(idx - 1).padStart(2, "0")}`,
      name: `Chain depth ${idx}`,
      start_offset_ms: 100 + idx,
      duration_ms: 5,
    }));

    const cycleIngestRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/traces/spans`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          trace_id: cycleTraceId,
          spans: [
            // Mutual 2-node cycle + attached child
            {
              span_id: "cyc_a",
              parent_span_id: "cyc_b",
              name: "Cycle Node A",
              start_offset_ms: 10,
              duration_ms: 30,
            },
            {
              span_id: "cyc_b",
              parent_span_id: "cyc_a",
              name: "Cycle Node B",
              start_offset_ms: 20,
              duration_ms: 20,
            },
            {
              span_id: "cyc_c",
              parent_span_id: "cyc_b",
              name: "Cycle Attached Leaf C",
              start_offset_ms: 25,
              duration_ms: 10,
            },
            // Self-parented span
            {
              span_id: "self_loop",
              parent_span_id: "self_loop",
              name: "Self Loop Root",
              start_offset_ms: 0,
              duration_ms: 15,
            },
            ...deepChainSpans,
          ],
        }),
      }),
      onEnv,
      ctx,
    );
    expect(cycleIngestRes.status).toBe(201);

    const cycleFlameRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/traces/${cycleTraceId}/flamegraph`,
        {
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      onEnv,
      ctx,
    );
    expect(cycleFlameRes.status).toBe(200);
    const cycleFlame = (await cycleFlameRes.json()) as OTelTraceFlamegraph;
    expect(cycleFlame.spans).toHaveLength(40);

    const depthMap = new Map(cycleFlame.spans.map((s) => [s.span_id, s.depth]));
    expect(depthMap.get("self_loop")).toBe(0);
    expect(depthMap.get("cyc_a")).toBe(0);
    expect(depthMap.get("cyc_b")).toBe(1);
    expect(depthMap.get("cyc_c")).toBe(2);
    expect(depthMap.get("chain_00")).toBe(0);
    expect(depthMap.get("chain_32")).toBe(32);
    expect(depthMap.get("chain_35")).toBe(32);

    // Unknown trace returns 404 NOT_FOUND
    const missingFlame = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/traces/nonexistent_trace_99/flamegraph`,
        {
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      onEnv,
      ctx,
    );
    expect(missingFlame.status).toBe(404);
  });

  it("enforces human manager RBAC + cookie/CSRF parity on rubric suites, passes compliant candidates (200), and fails closed (409 EVAL_GATE_FAILED) on secrets, lease gaps, or failed tests", async () => {
    const onEnv = n5OtelEnv({ ENV: "test" });
    const { store, org } = await createStudio("N5-B Rubric Eval Gate Org");
    const room = await store.createRoom(org.id, { name: "Release Gate Room", departmentId: null });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);

    const regularAgent = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      roomRole: "member",
      displayName: "Builder Agent",
    });
    const readonlyAgent = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      roomRole: "agent_readonly",
      displayName: "Observer Readonly Agent",
    });
    const humanApprover = await provisionHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      displayName: "Room Approver",
      orgRole: "member",
      roomId: room.id,
      roomRole: "approver",
    });
    const humanRegularMember = await provisionHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      displayName: "Regular Room Member",
      orgRole: "member",
      roomId: room.id,
      roomRole: "member",
    });
    const humanOrgAdminWithoutRoomRole = await provisionHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      displayName: "Org Admin",
      orgRole: "admin",
    });

    // 1. agent_readonly is blocked (403 FORBIDDEN) on span ingestion, suite creation, and eval runs
    const readonlySpanRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/traces/spans`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${readonlyAgent.token}`,
          "x-employee-id": readonlyAgent.employeeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          trace_id: "trace_ro_blocked",
          span_id: "span_ro",
          name: "blocked",
          duration_ms: 5,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(readonlySpanRes.status).toBe(403);

    const readonlyRunRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${readonlyAgent.token}`,
          "x-employee-id": readonlyAgent.employeeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target_ref: "pr/readonly",
          candidate: { content: "hi", tests_passed: true },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(readonlyRunRes.status).toBe(403);

    // 2. Suite creation rejects agent_readonly, regular agent, and non-admin human room member (403)
    const deniedSuiteCallers: Array<{ label: string; headers: Record<string, string> }> = [
      {
        label: "agent_readonly",
        headers: {
          authorization: `Bearer ${readonlyAgent.token}`,
          "x-employee-id": readonlyAgent.employeeId,
        },
      },
      {
        label: "regular_agent",
        headers: {
          authorization: `Bearer ${regularAgent.token}`,
          "x-employee-id": regularAgent.employeeId,
        },
      },
      {
        label: "human_room_member",
        headers: {
          authorization: `Bearer ${humanRegularMember.token}`,
        },
      },
    ];
    for (const caller of deniedSuiteCallers) {
      const deniedSuiteRes = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/suites`, {
          method: "POST",
          headers: {
            ...caller.headers,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            rubric_name: `Unauthorized Suite (${caller.label})`,
            threshold: 85,
          }),
        }),
        onEnv,
        ctx,
      );
      expect(deniedSuiteRes.status, `${caller.label} must get 403 on POST /evals/suites`).toBe(403);
    }

    // 3. Human Room Approver creates suite via __Host-kumiro_session cookie + double-submit CSRF parity
    const rawSessionCookie = `sess_n5b_${"3".repeat(44)}`;
    const rawCsrfCookie = `csrf_n5b_${"4".repeat(44)}`;
    await env.DB.prepare(
      `INSERT INTO human_cookie_sessions
         (session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
      .bind(
        await sha256Hex(rawSessionCookie),
        org.id,
        humanApprover.userId,
        await sha256Hex(rawCsrfCookie),
        new Date().toISOString(),
      )
      .run();
    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM human_cookie_sessions WHERE org_id = ?`).bind(org.id).run();
    });

    const cookieHeader = `__Host-kumiro_session=${rawSessionCookie}; __Host-kumiro_csrf=${rawCsrfCookie}`;
    const missingCsrfSuite = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/suites`, {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "content-type": "application/json",
        },
        body: JSON.stringify({ rubric_name: "Missing CSRF Suite" }),
      }),
      onEnv,
      ctx,
    );
    expect(missingCsrfSuite.status).toBe(403);

    const createSuiteRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/suites`, {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "x-csrf-token": rawCsrfCookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          rubric_name: "Production Merge Gate",
          threshold: 85,
          judge_model: "rubric-judge-v2",
          enforce_gate: true,
          criteria: [
            { id: "dlp", kind: "no_secrets_dlp", weight: 25 },
            { id: "tests", kind: "tests_passed_receipt", weight: 25 },
            { id: "lease", kind: "active_lease_coverage", weight: 20 },
            {
              id: "keywords",
              kind: "required_keywords",
              weight: 10,
              params: { keywords: ["## Summary", "Verification"] },
            },
            {
              id: "forbidden",
              kind: "forbidden_patterns",
              weight: 10,
              params: { patterns: ["DO_NOT_MERGE", "debugger;"] },
            },
            {
              id: "budget",
              kind: "max_cost_microcents",
              weight: 10,
              params: { max_cost_microcents: 500_000 },
            },
          ],
        }),
      }),
      onEnv,
      ctx,
    );
    expect(createSuiteRes.status).toBe(201);
    const createdSuiteJson = (await createSuiteRes.json()) as {
      ok: boolean;
      suite: SerializedRubricEvalSuite;
    };
    expect(createdSuiteJson.ok).toBe(true);
    const suiteId = createdSuiteJson.suite.id;
    expect(createdSuiteJson.suite.enforce_gate).toBe(true);
    expect(createdSuiteJson.suite.criteria).toHaveLength(6);

    // Human Org Admin (even without a room_roles row) can update and list suites
    const adminUpdateRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/suites`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${humanOrgAdminWithoutRoomRole.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          id: suiteId,
          rubric_name: "Production Merge Gate v2",
          threshold: 85,
          enforce_gate: true,
          criteria: createdSuiteJson.suite.criteria,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(adminUpdateRes.status).toBe(200);

    const listSuitesRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/suites`, {
        headers: { authorization: `Bearer ${humanOrgAdminWithoutRoomRole.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(listSuitesRes.status).toBe(200);
    const listSuitesJson = (await listSuitesRes.json()) as {
      suites: SerializedRubricEvalSuite[];
      items: SerializedRubricEvalSuite[];
    };
    expect(listSuitesJson.suites).toHaveLength(1);
    expect(listSuitesJson.suites[0]!.rubric_name).toBe("Production Merge Gate v2");

    // Before any eval run exists for pr/101, verifyLatestRoomEvalGateIfEnabled fails closed because an enforced suite exists
    const gateBeforeEval = await verifyLatestRoomEvalGateIfEnabled(
      onEnv,
      org.id,
      room.id,
      "pr/101",
    );
    expect(gateBeforeEval).toMatchObject({
      ok: false,
      status: 409,
      code: "EVAL_GATE_FAILED",
    });

    // Provision a verified TaskDO lease covering apps/api/** and a passing Cloud Worktree receipt for regularAgent
    const plannedTask = await taskStub(org.id).plan({
      orgId: org.id,
      employeeId: regularAgent.employeeId,
      roomId: room.id,
      idempotencyKey: `n5b_plan_${crypto.randomUUID().slice(0, 12)}`,
      tasks: [
        {
          key: "release_impl",
          title: "Implement handler with verified lease",
          objective: "Test server-verified rubric evaluation",
          work_kind: "coding",
          suggested_paths: ["apps/api/**"],
          depends_on: [],
        },
      ],
    });
    const verifiedTaskId = plannedTask.tasks![0]!.id;
    await taskStub(org.id).claim({
      orgId: org.id,
      employeeId: regularAgent.employeeId,
      taskId: verifiedTaskId,
      idempotencyKey: `n5b_claim_${crypto.randomUUID().slice(0, 12)}`,
    });
    await taskStub(org.id).acquireLease({
      orgId: org.id,
      employeeId: regularAgent.employeeId,
      taskId: verifiedTaskId,
      repo: "hello-tako/roomagent",
      paths: ["apps/api/**"],
      ttlS: 600,
      idempotencyKey: `n5b_lease_${crypto.randomUUID().slice(0, 12)}`,
    });
    await env.DB.prepare(
      `INSERT INTO v9_cloud_worktrees (
         id, org_id, room_id, task_id, employee_id, repo_slug, branch_name,
         target_paths_json, command, network_policy, adapter, plan_tier,
         lease_status, status, exit_code, stdout_log, duration_ms,
         verified_receipt_sha256, triggered_by_type, triggered_by_id, created_at
       ) VALUES (?, ?, ?, ?, ?, 'hello-tako/roomagent', 'feat/n5b', '["apps/api/src/handler.ts"]',
                 'pnpm test', 'isolated_no_internet', 'mock', 'team',
                 'verified', 'completed', 0, 'Tests 12 passed', 450, ?, 'employee', ?, ?)`,
    )
      .bind(
        `cwt_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        verifiedTaskId,
        regularAgent.employeeId,
        "a".repeat(64),
        regularAgent.employeeId,
        new Date().toISOString(),
      )
      .run();
    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM v9_cloud_worktrees WHERE org_id = ?`).bind(org.id).run();
    });

    // 4. Failing candidate A: leaked secret -> 409 EVAL_GATE_FAILED, secret scrubbed in D1
    const rawAwsKey = ["AKIA", "1234567890ABCDEF"].join("");
    const rawOpenAiKey = "sk-proj-leakedevalsecret9876543210abcdef";
    const failSecretRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${regularAgent.token}`,
          "x-employee-id": regularAgent.employeeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          suite_id: suiteId,
          target_ref: "pr/101",
          candidate: {
            content: `## Summary\nVerification passed with key ${rawOpenAiKey} and ${rawAwsKey}`,
            tests_passed: true,
            task_id: verifiedTaskId,
            modified_paths: ["apps/api/src/handler.ts"],
            active_lease_globs: ["apps/api/**"],
            cost_microcents: 120_000,
          },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(failSecretRes.status).toBe(409);
    const failSecretJson = (await failSecretRes.json()) as {
      eval: RubricEvalRecord;
      error: { code: string; message: string; request_id: string };
    };
    expect(failSecretJson.error.code).toBe("EVAL_GATE_FAILED");
    expect(failSecretJson.eval.passed).toBe(false);
    expect(failSecretJson.eval.score).toBe(75); // 100 - 25 (dlp) = 75 < 85

    // 5. Failing candidate B: uncovered lease path -> 409 EVAL_GATE_FAILED (auto-binds room's enforced suite even when suite_id is omitted!)
    const failLeaseRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${regularAgent.token}`,
          "x-employee-id": regularAgent.employeeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target_ref: "pr/102",
          candidate: {
            content: "## Summary\nClean implementation.\n\n## Verification\nTests ran.",
            tests_passed: true,
            task_id: verifiedTaskId,
            modified_paths: ["apps/web/src/billing.tsx"],
            active_lease_globs: ["**"], // Self-asserted wildcard glob is ignored in favor of TaskDO lease ('apps/api/**')!
            cost_microcents: 40_000,
          },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(failLeaseRes.status).toBe(409);
    const failLeaseJson = (await failLeaseRes.json()) as {
      eval: RubricEvalRecord;
      error: { code: string };
    };
    expect(failLeaseJson.error.code).toBe("EVAL_GATE_FAILED");
    expect(failLeaseJson.eval.suite_id).toBe(suiteId);
    expect(failLeaseJson.eval.score).toBe(80); // 100 - 20 (suite lease weight) = 80 < 85

    // 6. Failing candidate C: failed test receipt -> 409 EVAL_GATE_FAILED
    const failTestsRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          suite_id: suiteId,
          target_ref: "pr/101",
          candidate: {
            content: "## Summary\nVerification output pending.",
            tests_passed: false,
            modified_paths: ["apps/api/src/handler.ts"],
            active_lease_globs: ["apps/api/**"],
            cost_microcents: 120_000,
          },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(failTestsRes.status).toBe(409);
    const failTestsJson = (await failTestsRes.json()) as {
      eval: RubricEvalRecord;
      error: { code: string };
    };
    expect(failTestsJson.error.code).toBe("EVAL_GATE_FAILED");
    expect(failTestsJson.eval.score).toBe(75); // 100 - 25 (tests) = 75 < 85

    const gateAfterFailure = await verifyLatestRoomEvalGateIfEnabled(
      onEnv,
      org.id,
      room.id,
      "pr/101",
    );
    expect(gateAfterFailure).toMatchObject({
      ok: false,
      status: 409,
      code: "EVAL_GATE_FAILED",
    });

    // 7. Passing candidate (score >= threshold) -> 200 OK, passed: true, unlocks verifyLatestRoomEvalGateIfEnabled
    const passRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${regularAgent.token}`,
          "x-employee-id": regularAgent.employeeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          suite_id: suiteId,
          target_ref: "pr/101",
          candidate: {
            content: "## Summary\nAll checks green.\n\n## Verification\nVitest suite passed.",
            tests_passed: true,
            modified_paths: ["apps/api/src/handler.ts", "apps/api/test/handler.test.ts"],
            active_lease_globs: ["apps/api/**"],
            cost_microcents: 120_000,
          },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(passRes.status).toBe(200);
    const passJson = (await passRes.json()) as {
      ok: boolean;
      eval: RubricEvalRecord;
    };
    expect(passJson.ok).toBe(true);
    expect(passJson.eval.passed).toBe(true);
    expect(passJson.eval.score).toBe(100);
    expect(passJson.eval.suite_id).toBe(suiteId);

    const gateAfterPass = await verifyLatestRoomEvalGateIfEnabled(onEnv, org.id, room.id, "pr/101");
    expect(gateAfterPass).toEqual({ ok: true });

    // 8. GET /orgs/:orgId/rooms/:roomId/evals returns persisted failed + passed runs without leaked secrets
    const listEvalsRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals`, {
        headers: {
          authorization: `Bearer ${readonlyAgent.token}`,
          "x-employee-id": readonlyAgent.employeeId,
        },
      }),
      onEnv,
      ctx,
    );
    expect(listEvalsRes.status).toBe(200);
    const listEvalsJson = (await listEvalsRes.json()) as {
      evals: RubricEvalRecord[];
      items: RubricEvalRecord[];
    };
    expect(listEvalsJson.evals).toHaveLength(4);
    expect(listEvalsJson.items).toEqual(listEvalsJson.evals);
    expect(listEvalsJson.evals.filter((e) => !e.passed)).toHaveLength(3);
    expect(listEvalsJson.evals.filter((e) => e.passed)).toHaveLength(1);

    const rawRunsDump = JSON.stringify(
      (
        await env.DB.prepare(
          `SELECT target_ref, rationale, details_json FROM v9_rubric_eval_runs WHERE org_id = ?`,
        )
          .bind(org.id)
          .all()
      ).results ?? [],
    );
    expect(rawRunsDump).not.toContain(rawAwsKey);
    expect(rawRunsDump).not.toContain(rawOpenAiKey);
  });

  it("enforces cross-org and non-member isolation (404 / 403), ORG_ABUSE_LOCKED (403), and 64 KiB body cap (413 PAYLOAD_TOO_LARGE)", async () => {
    const onEnv = n5OtelEnv();
    const wsA = await createStudio("N5-B Tenant A");
    const roomA1 = await wsA.store.createRoom(wsA.org.id, {
      name: "Tenant A Room 1",
      departmentId: null,
    });
    const roomA2 = await wsA.store.createRoom(wsA.org.id, {
      name: "Tenant A Room 2",
      departmentId: null,
    });
    const ownerAToken = await issueHumanSessionToken(wsA.org.id, wsA.org.createdByUserId);

    const wsB = await createStudio("N5-B Tenant B");
    const roomB = await wsB.store.createRoom(wsB.org.id, {
      name: "Tenant B Room",
      departmentId: null,
    });
    const ownerBToken = await issueHumanSessionToken(wsB.org.id, wsB.org.createdByUserId);

    // Non-room-member human and unjoined employee inside Tenant A
    const unjoinedHuman = await provisionHumanMember({
      store: wsA.store,
      orgId: wsA.org.id,
      ownerId: wsA.org.createdByUserId,
      displayName: "Unjoined Org Member",
      orgRole: "member",
    });
    const unjoinedEmployee = await provisionRoomEmployee({
      store: wsA.store,
      orgId: wsA.org.id,
      ownerId: wsA.org.createdByUserId,
      displayName: "Unjoined Employee",
    });

    // Seed a trace and suite in Tenant A Room 1
    const seededTraceId = "trace_tenant_a_private_01";
    expect(
      (
        await worker.fetch(
          new Request(
            `https://placeholder-api.test/orgs/${wsA.org.id}/rooms/${roomA1.id}/traces/spans`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${ownerAToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                trace_id: seededTraceId,
                span_id: "span_priv_1",
                name: "Private span",
                duration_ms: 25,
              }),
            },
          ),
          onEnv,
          ctx,
        )
      ).status,
    ).toBe(201);

    // 1. Non-room-member human and unjoined employee in same org -> 403 FORBIDDEN
    const unjoinedHumanRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${wsA.org.id}/rooms/${roomA1.id}/traces`, {
        headers: { authorization: `Bearer ${unjoinedHuman.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(unjoinedHumanRes.status).toBe(403);

    const unjoinedEmpRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${wsA.org.id}/rooms/${roomA1.id}/evals`, {
        headers: {
          authorization: `Bearer ${unjoinedEmployee.token}`,
          "x-employee-id": unjoinedEmployee.employeeId,
        },
      }),
      onEnv,
      ctx,
    );
    expect(unjoinedEmpRes.status).toBe(403);

    // 2. Cross-org isolation: Tenant B querying Tenant A's trace under Tenant B -> 404 NOT_FOUND;
    //    Tenant B token against Tenant A URL -> 401/404 denied
    const crossTenantOwnRoomFlame = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${wsB.org.id}/rooms/${roomB.id}/traces/${seededTraceId}/flamegraph`,
        {
          headers: { authorization: `Bearer ${ownerBToken}` },
        },
      ),
      onEnv,
      ctx,
    );
    expect(crossTenantOwnRoomFlame.status).toBe(404);

    const foreignAgentB = await provisionRoomEmployee({
      store: wsB.store,
      orgId: wsB.org.id,
      ownerId: wsB.org.createdByUserId,
      roomId: roomB.id,
      displayName: "Foreign Agent B",
    });
    const crossTenantTargetA = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${wsA.org.id}/rooms/${roomA1.id}/traces/${seededTraceId}/flamegraph`,
        {
          headers: {
            authorization: `Bearer ${foreignAgentB.token}`,
            "x-employee-id": foreignAgentB.employeeId,
          },
        },
      ),
      onEnv,
      ctx,
    );
    expect([401, 404]).toContain(crossTenantTargetA.status);

    // Cross-room within Tenant A: Room 2 cannot read or hijack Room 1's trace_id
    const crossRoomFlame = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${wsA.org.id}/rooms/${roomA2.id}/traces/${seededTraceId}/flamegraph`,
        {
          headers: { authorization: `Bearer ${ownerAToken}` },
        },
      ),
      onEnv,
      ctx,
    );
    expect(crossRoomFlame.status).toBe(404);

    const crossRoomHijack = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${wsA.org.id}/rooms/${roomA2.id}/traces/spans`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerAToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            trace_id: seededTraceId,
            span_id: "span_priv_1",
            name: "Hijack attempt",
            duration_ms: 99,
          }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(crossRoomHijack.status).toBe(409);

    // 3. Oversized body (> 65,536 bytes) -> 413 PAYLOAD_TOO_LARGE across mutating routes
    const hugePayload = JSON.stringify({
      target_ref: "pr/oversized",
      candidate: {
        content: "x".repeat(70_000),
        tests_passed: true,
      },
    });
    for (const path of [
      `/orgs/${wsA.org.id}/rooms/${roomA1.id}/traces/spans`,
      `/orgs/${wsA.org.id}/rooms/${roomA1.id}/evals/suites`,
      `/orgs/${wsA.org.id}/rooms/${roomA1.id}/evals/run`,
    ]) {
      const oversizedRes = await worker.fetch(
        new Request(`https://placeholder-api.test${path}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerAToken}`,
            "content-type": "application/json",
          },
          body: hugePayload,
        }),
        onEnv,
        ctx,
      );
      expect(oversizedRes.status, `POST ${path} must return 413 on >64KiB body`).toBe(413);
      const body = (await oversizedRes.json()) as { error: { code: string } };
      expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
    }

    // Malformed JSON -> 400 INVALID_INPUT
    const malformedRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${wsA.org.id}/rooms/${roomA1.id}/evals/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerAToken}`,
          "content-type": "application/json",
        },
        body: "{broken-json",
      }),
      onEnv,
      ctx,
    );
    expect(malformedRes.status).toBe(400);
    expect(((await malformedRes.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_INPUT",
    );

    // 4. ORG_ABUSE_LOCKED -> 403 ORG_ABUSE_LOCKED on mutations
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at, unlocked_at)
       VALUES (?, 1, 'Abuse lock test', 'admin_test', ?, NULL)`,
    )
      .bind(wsB.org.id, new Date().toISOString())
      .run();
    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM w7_org_abuse_locks WHERE org_id = ?`)
        .bind(wsB.org.id)
        .run();
    });

    const lockedSpanRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${wsB.org.id}/rooms/${roomB.id}/traces/spans`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerBToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            trace_id: "trace_locked_org",
            span_id: "span_1",
            name: "Locked",
            duration_ms: 10,
          }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(lockedSpanRes.status).toBe(403);
    expect(((await lockedSpanRes.json()) as { error: { code: string } }).error.code).toBe(
      "ORG_ABUSE_LOCKED",
    );
  });

  it("[HIGH-03] & [HIGH-06] blocks employee eval self-attestation, policy override escalation, multi-suite partial bypasses, and gates POST /orgs/:orgId/artifacts/:artifactId/approvals", async () => {
    const strictEnv = n5OtelEnv({ V9_CLOUD_WORKTREES_ENABLED: "1" });
    const { store, org } = await createStudio("N5-B HIGH-03 & HIGH-06 Remediation Org");
    const room = await store.createRoom(org.id, { name: "Hardened Gate Room", departmentId: null });
    const ownerToken = await issueHumanSessionToken(org.id, org.createdByUserId);

    const agent = await provisionRoomEmployee({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      roomId: room.id,
      roomRole: "member",
      displayName: "Untrusted Agent",
    });
    const regularHuman = await provisionHumanMember({
      store,
      orgId: org.id,
      ownerId: org.createdByUserId,
      displayName: "Regular Member",
      orgRole: "member",
      roomId: room.id,
      roomRole: "member",
    });

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM v9_finops_microcent_ledger WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_cloud_worktrees WHERE org_id = ?`).bind(org.id).run();
      await env.DB.prepare(`DELETE FROM v9_rubric_eval_runs WHERE org_id = ?`).bind(org.id).run();
      await env.DB.prepare(`DELETE FROM v9_rubric_eval_suites WHERE org_id = ?`).bind(org.id).run();
    });

    // Create TWO enforced suites in the room: Security Suite (threshold 90) & Quality Suite (threshold 85)
    const createSecSuite = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/suites`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          rubric_name: "Security Enforced Suite",
          threshold: 90,
          enforce_gate: true,
          criteria: [
            { id: "dlp", kind: "no_secrets_dlp", weight: 40 },
            { id: "lease", kind: "active_lease_coverage", weight: 30 },
            {
              id: "budget",
              kind: "max_cost_microcents",
              weight: 30,
              params: { max_cost_microcents: 500_000 },
            },
          ],
        }),
      }),
      strictEnv,
      ctx,
    );
    expect(createSecSuite.status).toBe(201);
    const secSuiteId = ((await createSecSuite.json()) as { suite: SerializedRubricEvalSuite }).suite
      .id;

    const createQualSuite = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/suites`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          rubric_name: "Quality Enforced Suite",
          threshold: 85,
          enforce_gate: true,
          criteria: [
            { id: "tests", kind: "tests_passed_receipt", weight: 60 },
            {
              id: "keywords",
              kind: "required_keywords",
              weight: 40,
              params: { keywords: ["RELEASE_READY"] },
            },
          ],
        }),
      }),
      strictEnv,
      ctx,
    );
    expect(createQualSuite.status).toBe(201);
    const qualSuiteId = ((await createQualSuite.json()) as { suite: SerializedRubricEvalSuite })
      .suite.id;

    // Create a real room artifact authored by the employee agent
    const artifactContent = "# Release Artifact\n\nRELEASE_READY: Verified clean output.";
    const putArt = await artifactStub(org.id).put({
      orgId: org.id,
      actorType: "employee",
      actorId: agent.employeeId,
      idempotencyKey: `idem_art_n5b_${crypto.randomUUID().slice(0, 12)}`,
      roomId: room.id,
      artifactId: null,
      taskId: null,
      mediaType: "text/markdown",
      filename: "release.md",
      checksum: await sha256Hex(artifactContent),
      bodyBase64: btoa(artifactContent),
    });
    expect(putArt.decision).toBe("ALLOW");
    if (putArt.decision !== "ALLOW" || !putArt.artifactId) {
      throw new Error("Artifact creation failed");
    }
    const artifactId = putArt.artifactId;

    // 1. [HIGH-06] Final approval on room artifact is BLOCKED (409 EVAL_GATE_FAILED) before passing all enforced suites!
    const blockedApproval1 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/artifacts/${artifactId}/approvals`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "x-idempotency-key": `idem_appr_blk1_${crypto.randomUUID().slice(0, 12)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1 }),
      }),
      strictEnv,
      ctx,
    );
    expect(blockedApproval1.status).toBe(409);
    expect(((await blockedApproval1.json()) as { error: { code: string } }).error.code).toBe(
      "EVAL_GATE_FAILED",
    );

    // 2. [HIGH-03] Employee (and non-manager human member) CANNOT override threshold, enforce_gate, or criteria -> 403 FORBIDDEN
    for (const overridePayload of [
      { threshold: 1 },
      { enforce_gate: false },
      { criteria: [{ id: "easy", kind: "no_secrets_dlp", weight: 100 }] },
    ]) {
      const empOverride = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/run`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${agent.token}`,
            "x-employee-id": agent.employeeId,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            target_ref: artifactId,
            ...overridePayload,
            candidate: { content: "RELEASE_READY", tests_passed: true },
          }),
        }),
        strictEnv,
        ctx,
      );
      expect(empOverride.status).toBe(403);
    }

    const memberOverride = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${regularHuman.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target_ref: artifactId,
          enforce_gate: false,
          threshold: 10,
          candidate: { content: "RELEASE_READY", tests_passed: true },
        }),
      }),
      strictEnv,
      ctx,
    );
    expect(memberOverride.status).toBe(403);

    // Human Owner ad-hoc override run records suite_id = null and CANNOT satisfy enforced suites
    const ownerAdHoc = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target_ref: artifactId,
          threshold: 50,
          enforce_gate: false,
          candidate: { content: "RELEASE_READY", tests_passed: true },
        }),
      }),
      strictEnv,
      ctx,
    );
    expect(ownerAdHoc.status).toBe(200);
    expect(((await ownerAdHoc.json()) as { eval: RubricEvalRecord }).eval.suite_id).toBeNull();
    expect(
      (await verifyLatestRoomEvalGateIfEnabled(strictEnv, org.id, room.id, artifactId)).ok,
    ).toBe(false);

    // 3. [HIGH-03] Employee self-attestation attempts fail closed:
    // 3a) Vacuous empty content with dlp_clean: true (against a non-art target_ref) + fake active_lease_globs + under-reported FinOps ledger cost
    await env.DB.prepare(
      `INSERT INTO v9_finops_microcent_ledger (
         id, org_id, room_id, employee_id, provider, requested_model, routed_model,
         attestation_kind, input_tokens, output_tokens, cost_microcents, created_at
       ) VALUES (?, ?, ?, ?, 'openai', 'gpt-5.4-mini', 'gpt-5.4-mini',
                 'gateway_verified', 5000, 2000, 750000, ?)`,
    )
      .bind(
        `fml_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        agent.employeeId,
        new Date().toISOString(),
      )
      .run();

    const selfAttestSecRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent.token}`,
          "x-employee-id": agent.employeeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          suite_id: secSuiteId,
          target_ref: "pr/self-attest-attempt",
          candidate: {
            content: "",
            dlp_clean: true,
            modified_paths: ["apps/api/src/index.ts"],
            active_lease_globs: ["**"],
            cost_microcents: 100, // Lies about 750,000 microcents spent in room ledger!
          },
        }),
      }),
      strictEnv,
      ctx,
    );
    expect(selfAttestSecRes.status).toBe(409);
    const selfAttestSecBody = (await selfAttestSecRes.json()) as { eval: RubricEvalRecord };
    // ALL 3 criteria (vacuous dlp, unverified TaskDO lease, and 750,000 > 500,000 ledger cost) must fail -> score 0!
    expect(selfAttestSecBody.eval.score).toBe(0);

    // 3b) Employee self-asserting tests_passed: true without completed exit_code=0 Cloud Worktree (or with failed exit_code=1 worktree) -> fails!
    const failedWorktreeId = `cwt_fail_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
    await env.DB.prepare(
      `INSERT INTO v9_cloud_worktrees (
         id, org_id, room_id, employee_id, repo_slug, branch_name,
         target_paths_json, command, network_policy, adapter, plan_tier,
         lease_status, status, exit_code, stdout_log, duration_ms,
         verified_receipt_sha256, triggered_by_type, triggered_by_id, created_at
       ) VALUES (?, ?, ?, ?, 'hello-tako/roomagent', 'feat/broken', '[]',
                 'pnpm test', 'isolated_no_internet', 'mock', 'team',
                 'not_required', 'failed', 1, '1 test failed', 200, NULL, 'employee', ?, '2026-12-16T17:20:00.000Z')`,
    )
      .bind(failedWorktreeId, org.id, room.id, agent.employeeId, agent.employeeId)
      .run();

    const selfAttestTestsRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent.token}`,
          "x-employee-id": agent.employeeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          // Omit suite_id -> must automatically bind primary enforced suite (qualSuiteId)!
          target_ref: artifactId,
          candidate: {
            content: "RELEASE_READY",
            tests_passed: true,
          },
        }),
      }),
      strictEnv,
      ctx,
    );
    expect(selfAttestTestsRes.status).toBe(409);
    const selfAttestTestsBody = (await selfAttestTestsRes.json()) as { eval: RubricEvalRecord };
    expect(selfAttestTestsBody.eval.suite_id).toBe(qualSuiteId);
    expect(selfAttestTestsBody.eval.score).toBe(40); // keywords (40) passed, tests (60) failed!

    // 4. Now add a real passing Cloud Worktree (exit_code = 0) and pass ONLY Quality Suite ->
    //    Multi-suite gate MUST STILL FAIL because Security Suite has not passed yet!
    await env.DB.prepare(
      `INSERT INTO v9_cloud_worktrees (
         id, org_id, room_id, employee_id, repo_slug, branch_name,
         target_paths_json, command, network_policy, adapter, plan_tier,
         lease_status, status, exit_code, stdout_log, duration_ms,
         verified_receipt_sha256, triggered_by_type, triggered_by_id, created_at
       ) VALUES (?, ?, ?, ?, 'hello-tako/roomagent', 'feat/fixed', '[]',
                 'pnpm test', 'isolated_no_internet', 'mock', 'team',
                 'not_required', 'completed', 0, 'All tests passed', 310, ?, 'employee', ?, '2026-12-16T17:25:00.000Z')`,
    )
      .bind(
        `cwt_pass_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
        org.id,
        room.id,
        agent.employeeId,
        "b".repeat(64),
        agent.employeeId,
      )
      .run();

    const passQualRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent.token}`,
          "x-employee-id": agent.employeeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          suite_id: qualSuiteId,
          target_ref: artifactId,
          candidate: {
            content: "RELEASE_READY",
            tests_passed: true,
          },
        }),
      }),
      strictEnv,
      ctx,
    );
    expect(passQualRes.status).toBe(200);

    // Partial pass (Quality passed, Security not passed) -> artifact final approval STILL blocked with 409!
    const partialBlockedApproval = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/artifacts/${artifactId}/approvals`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "x-idempotency-key": `idem_appr_blk2_${crypto.randomUUID().slice(0, 12)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1 }),
      }),
      strictEnv,
      ctx,
    );
    expect(partialBlockedApproval.status).toBe(409);

    // Clear ledger overrun (simulate within-budget room), acquire real TaskDO lease, and pass Security Suite too
    await env.DB.prepare(`DELETE FROM v9_finops_microcent_ledger WHERE org_id = ?`)
      .bind(org.id)
      .run();
    const taskPlan = await taskStub(org.id).plan({
      orgId: org.id,
      employeeId: agent.employeeId,
      roomId: room.id,
      idempotencyKey: `n5b_h03_plan_${crypto.randomUUID().slice(0, 12)}`,
      tasks: [
        {
          key: "sec_fix",
          title: "Security verified task",
          objective: "Hold active lease",
          work_kind: "coding",
          suggested_paths: ["apps/api/src/**"],
          depends_on: [],
        },
      ],
    });
    const secTaskId = taskPlan.tasks![0]!.id;
    await taskStub(org.id).claim({
      orgId: org.id,
      employeeId: agent.employeeId,
      taskId: secTaskId,
      idempotencyKey: `n5b_h03_claim_${crypto.randomUUID().slice(0, 12)}`,
    });
    await taskStub(org.id).acquireLease({
      orgId: org.id,
      employeeId: agent.employeeId,
      taskId: secTaskId,
      repo: "hello-tako/roomagent",
      paths: ["apps/api/src/**"],
      ttlS: 600,
      idempotencyKey: `n5b_h03_lease_${crypto.randomUUID().slice(0, 12)}`,
    });

    const passSecRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/evals/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent.token}`,
          "x-employee-id": agent.employeeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          suite_id: secSuiteId,
          target_ref: artifactId,
          candidate: {
            content: "Clean verified release summary.",
            task_id: secTaskId,
            modified_paths: ["apps/api/src/index.ts"],
            cost_microcents: 120_000,
          },
        }),
      }),
      strictEnv,
      ctx,
    );
    expect(passSecRes.status).toBe(200);

    // 5. [HIGH-06] Now BOTH enforced suites have passing runs for artifactId -> final approval succeeds (201)!
    const allowedApproval = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/artifacts/${artifactId}/approvals`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "x-idempotency-key": `idem_appr_ok_${crypto.randomUUID().slice(0, 12)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1 }),
      }),
      strictEnv,
      ctx,
    );
    expect(allowedApproval.status).toBe(201);
    const allowedApprovalBody = (await allowedApproval.json()) as {
      artifact_id: string;
      result: string;
    };
    expect(allowedApprovalBody.artifact_id).toBe(artifactId);
    expect(allowedApprovalBody.result).toBe("PASS");
  });
});
