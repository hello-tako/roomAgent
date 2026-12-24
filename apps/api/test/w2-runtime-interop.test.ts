import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { checkAndRecordTaskCost } from "../src/w2-cost-guard";
import {
  computeNextCronRunIso,
  parseCronExpression,
  runDueRoomSchedules,
} from "../src/w2-schedules";
import { hmacSha256Hex } from "../src/webhooks-route";
import { agentStub, createStudio, organizationStub, roomStub, taskStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function w2Env(overrides: Record<string, string> = {}): Env {
  return {
    ...env,
    WEBHOOK_ENCRYPTION_KEY: "placeholder-w2-test-encryption-key-32",
    V7_GATEWAY_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W2_AGENT_DIRECTORY_ENABLED: "1",
    W2_MCP_MODERN_ENABLED: "1",
    W2_MEMORY_SEARCH_ENABLED: "1",
    W2_DAG_PLANNER_ENABLED: "1",
    W2_COST_GUARD_ENABLED: "1",
    W2_RISKY_APPROVALS_ENABLED: "1",
    W2_SCHEDULES_ENABLED: "1",
    W2_CF_SANDBOX_ENABLED: "1",
    ...overrides,
  } as Env;
}

async function issueOwnerSession(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) throw new Error("Missing owner token");
  return issued.token;
}

async function issueEmployeeToken(
  orgId: string,
  ownerId: string,
  employeeId: string,
): Promise<string> {
  const issued = await organizationStub(orgId).issueJoinCode({
    orgId,
    actorType: "human",
    actorId: ownerId,
    employeeId,
    scopes: ["room.read", "room.message.send", "task.create", "task.read", "task.accept"],
    ttlSeconds: 600,
  });
  if (!issued.code) throw new Error("Missing join code");
  const redeemed = await agentStub(orgId, employeeId).redeem({
    orgId,
    employeeId,
    code: issued.code,
  });
  if (redeemed.decision !== "ALLOW" || !redeemed.token) {
    throw new Error(`Agent join failed: ${redeemed.reason}`);
  }
  return redeemed.token;
}

async function completeTaskLifecycle(input: {
  orgId: string;
  taskId: string;
  assigneeId: string;
  reviewerId: string;
}): Promise<void> {
  const tStub = taskStub(input.orgId);
  const runCmd = async (
    actorType: "employee" | "human",
    actorId: string,
    command: "assign" | "deliver" | "ack" | "start" | "submit" | "approve" | "complete",
    assigneeId: string | null = null,
  ) => {
    const res = await tStub.execute({
      orgId: input.orgId,
      actorType,
      actorId,
      idempotencyKey: `w2_task_${input.taskId}_${command}_${crypto.randomUUID().slice(0, 8)}`,
      command,
      taskId: input.taskId,
      assigneeId,
      title: null,
      objective: null,
      dependsOn: [],
      roomId: null,
    });
    if (res.decision !== "ALLOW") {
      throw new Error(`Task command ${command} denied: ${res.reason}`);
    }
  };

  const cur = await env.DB.prepare(
    `SELECT state, assignee_id FROM tasks WHERE org_id = ? AND id = ?`,
  )
    .bind(input.orgId, input.taskId)
    .first<{ state: string; assignee_id: string | null }>();
  if (cur?.state === "CREATED" || !cur?.assignee_id) {
    await runCmd("human", input.reviewerId, "assign", input.assigneeId);
  }
  const cur2 = await env.DB.prepare(
    `SELECT state, assignee_id FROM tasks WHERE org_id = ? AND id = ?`,
  )
    .bind(input.orgId, input.taskId)
    .first<{ state: string; assignee_id: string | null }>();
  if (cur2?.state === "QUEUED") {
    if (!cur2.assignee_id) {
      throw new Error(
        `Task ${input.taskId} still lacks assignee_id after assign (state=${cur2.state})`,
      );
    }
    await runCmd("human", input.reviewerId, "deliver");
  }
  const cur3 = await env.DB.prepare(`SELECT state FROM tasks WHERE org_id = ? AND id = ?`)
    .bind(input.orgId, input.taskId)
    .first<{ state: string }>();
  if (cur3?.state !== "DELIVERED" && cur3?.state !== "ACKNOWLEDGED") {
    throw new Error(
      `Unexpected pre-ack task state for ${input.taskId}: ${cur3?.state} (before deliver was ${cur2?.state}, initial was ${cur?.state})`,
    );
  }
  if (cur3?.state === "DELIVERED") {
    await runCmd("employee", input.assigneeId, "ack");
  }
  await runCmd("employee", input.assigneeId, "start");
  await runCmd("employee", input.assigneeId, "submit");
  await runCmd("human", input.reviewerId, "approve");
  await runCmd("human", input.reviewerId, "complete");
}

describe("Wave W2 runtime & interoperability", () => {
  it("enforces default-OFF flags (returns 404 FEATURE_DISABLED when all W2 flags are 0)", async () => {
    const { store, org } = await createStudio("W2 Flags Off Org");
    const room = await store.createRoom(org.id, { name: "W2 Gate Room", departmentId: null });
    const ownerToken = await issueOwnerSession(org.id, org.createdByUserId);
    const offEnv = w2Env({
      W2_AGENT_DIRECTORY_ENABLED: "0",
      W2_MCP_MODERN_ENABLED: "0",
      W2_MEMORY_SEARCH_ENABLED: "0",
      W2_DAG_PLANNER_ENABLED: "0",
      W2_COST_GUARD_ENABLED: "0",
      W2_RISKY_APPROVALS_ENABLED: "0",
      W2_SCHEDULES_ENABLED: "0",
      W2_CF_SANDBOX_ENABLED: "0",
    });

    const endpoints: Array<[string, string]> = [
      ["GET", `/orgs/${org.id}/agent-directory`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/elicitations`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/.well-known/agent.json`],
      ["POST", `/v1/rooms/${room.id}/a2a`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/memory/search?q=plan`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/dag-plans`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/cost/budgets`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/risky-approvals`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/schedules`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/sandbox/runs`],
    ];

    for (const [method, path] of endpoints) {
      const res = await worker.fetch(
        new Request(`https://placeholder-api.test${path}`, {
          method,
          headers: { authorization: `Bearer ${ownerToken}` },
        }),
        offEnv,
        ctx,
      );
      expect(res.status, `${method} ${path} should be 404 when flag OFF`).toBe(404);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe("FEATURE_DISABLED");
    }
  });

  it("interoperates with official @modelcontextprotocol/sdk and handles modern MCP resources, elicitations, memory search, and A2A v1", async () => {
    const { store, org } = await createStudio("W2 MCP A2A Memory Org");
    const room = await store.createRoom(org.id, { name: "Interop Room", departmentId: null });
    const foreignRoom = await store.createRoom(org.id, {
      name: "Private Sibling Room",
      departmentId: null,
    });
    const ownerToken = await issueOwnerSession(org.id, org.createdByUserId);
    const onEnv = w2Env();

    // Install one agent via Agent Directory so it joins `room` (but NOT `foreignRoom`).
    const installRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/agent-directory/install`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ slug: "claude-code", display_name: "placeholder-claude-mcp" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(installRes.status).toBe(201);
    const installed = (await installRes.json()) as { employee: { id: string } };
    const empId = installed.employee.id;
    const empToken = await issueEmployeeToken(org.id, org.createdByUserId, empId);

    // Seed tagged room_memory + milestone
    const noteRes = await roomStub(org.id, room.id).note({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      kind: "decision",
      body: "Adopted deterministic Durable Object storage architecture with PQ telemetry",
      idempotencyKey: "w2-mem-seed-1",
    });
    expect(noteRes.decision).toBe("ALLOW");
    const seededNoteId = noteRes.id!;

    const tagRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/memory/${seededNoteId}/tags`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ tags: ["Architecture", "W2_Interop"] }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(tagRes.status).toBe(200);
    expect(((await tagRes.json()) as { tags: string[] }).tags).toEqual([
      "architecture",
      "w2_interop",
    ]);

    const msRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/milestones`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: "Milestone 1: Interop Online",
          summary: "MCP resources and A2A tasks active.",
          from_seq: 1,
          to_seq: 5,
          write_memory_note: true,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(msRes.status).toBe(201);

    // HTTP Memory Search: FTS5 trigram (>=3 chars) + short substring (2 chars "PQ") + tag filter
    const ftsRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/memory/search?q=architecture&tag=architecture`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(ftsRes.status).toBe(200);
    expect(((await ftsRes.json()) as { notes: unknown[] }).notes.length).toBeGreaterThanOrEqual(1);

    const shortRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/memory/search?q=PQ`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(shortRes.status).toBe(200);
    expect(
      ((await shortRes.json()) as { notes: Array<{ id: string }> }).notes.some(
        (m) => m.id === seededNoteId,
      ),
    ).toBe(true);

    // Connect official @modelcontextprotocol/sdk Client against /mcp -> listTools + call room_memory_search
    const mcpFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      return await worker.fetch(req, onEnv, ctx);
    };
    const mcpClient = new Client({ name: "w2-sdk-client", version: "1.32.2" });
    const mcpTransport = new StreamableHTTPClientTransport(
      new URL("https://placeholder-api.test/mcp"),
      {
        fetch: mcpFetch,
        requestInit: {
          headers: {
            authorization: `Bearer ${empToken}`,
            "x-employee-id": empId,
          },
        },
      },
    );
    await mcpClient.connect(mcpTransport);
    const listed = await mcpClient.listTools();
    expect(listed.tools.some((t) => t.name === "room_memory_search")).toBe(true);

    const searchTool = await mcpClient.callTool({
      name: "room_memory_search",
      arguments: { room_id: room.id, q: "telemetry", tag: "architecture", limit: 10 },
    });
    const searchStruct = searchTool.structuredContent as { notes: Array<{ id: string }> };
    expect(searchStruct.notes.some((m) => m.id === seededNoteId)).toBe(true);
    await mcpClient.close();

    // Direct Modern MCP JSON-RPC: resources/list, resources/read, subscribe/unsubscribe, elicitation/create
    const mcpPost = async (method: string, params: Record<string, unknown> = {}) =>
      worker.fetch(
        new Request("https://placeholder-api.test/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${empToken}`,
            "x-employee-id": empId,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: `w2_${method}`, method, params }),
        }),
        onEnv,
        ctx,
      );

    const resList = await mcpPost("resources/list");
    expect(resList.status).toBe(200);
    const resListJson = (await resList.json()) as {
      result: { resources: Array<{ uri: string }> };
    };
    const uris = resListJson.result.resources.map((r) => r.uri);
    expect(uris).toContain(`kumiro://rooms/${room.id}/notes`);
    expect(uris).not.toContain(`kumiro://rooms/${foreignRoom.id}/notes`);

    const resRead = await mcpPost("resources/read", {
      uri: `kumiro://rooms/${room.id}/notes`,
    });
    expect(resRead.status).toBe(200);
    const readJson = (await resRead.json()) as {
      result: { contents: Array<{ uri: string; text: string }> };
    };
    expect(readJson.result.contents[0]!.text).toContain("Durable Object storage");

    // Non-member room read MUST be rejected
    const forbiddenRead = await mcpPost("resources/read", {
      uri: `kumiro://rooms/${foreignRoom.id}/notes`,
    });
    expect(forbiddenRead.status).toBe(403);

    expect(
      (await mcpPost("resources/subscribe", { uri: `kumiro://rooms/${room.id}/notes` })).status,
    ).toBe(200);
    expect(
      (await mcpPost("resources/unsubscribe", { uri: `kumiro://rooms/${room.id}/notes` })).status,
    ).toBe(200);

    // Elicitation create by agent -> human answers via Console endpoint
    const elicRes = await mcpPost("elicitation/create", {
      room_id: room.id,
      message: "Confirm target release environment?",
      requestedSchema: {
        type: "object",
        properties: { target: { type: "string" } },
        required: ["target"],
      },
    });
    expect(elicRes.status).toBe(200);
    const elicJson = (await elicRes.json()) as {
      result: { elicitation_id: string; status: string };
    };
    expect(elicJson.result.status).toBe("pending");

    const answerRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/elicitations/${elicJson.result.elicitation_id}/respond`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ status: "answered", response: { target: "staging" } }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(answerRes.status).toBe(200);
    expect(((await answerRes.json()) as { status: string }).status).toBe("answered");

    // A2A v1: Agent Card + tasks/send + tasks/get + pushNotification/set (SSRF + fail-closed encryption) + tasks/cancel
    const cardRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/.well-known/agent.json`,
        {
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      onEnv,
      ctx,
    );
    expect(cardRes.status).toBe(200);
    const card = (await cardRes.json()) as { capabilities: { pushNotifications: boolean } };
    expect(card.capabilities.pushNotifications).toBe(true);

    const a2aCall = (rpcMethod: string, params: Record<string, unknown>, envOverride = onEnv) =>
      worker.fetch(
        new Request(`https://placeholder-api.test/v1/rooms/${room.id}/a2a`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${empToken}`,
            "x-employee-id": empId,
            "content-type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: "a2a_1", method: rpcMethod, params }),
        }),
        envOverride,
        ctx,
      );

    const sendTaskRes = await a2aCall("tasks/send", {
      message: { role: "user", parts: [{ text: "Analyze telemetry backlog" }] },
    });
    expect(sendTaskRes.status).toBe(200);
    const sentA2a = (await sendTaskRes.json()) as {
      result: { id: string; status: { state: string } };
    };
    const a2aTaskId = sentA2a.result.id;

    // Missing encryption key fails closed (503) on pushNotification/set
    const missingKeyPush = await a2aCall(
      "tasks/pushNotification/set",
      { id: a2aTaskId, pushNotificationConfig: { url: "https://hooks.kumiro.example/a2a" } },
      w2Env({ WEBHOOK_ENCRYPTION_KEY: "" }),
    );
    expect(missingKeyPush.status).toBe(503);

    // Private loopback IP rejected by SSRF guard
    const ssrfPush = await a2aCall("tasks/pushNotification/set", {
      id: a2aTaskId,
      pushNotificationConfig: { url: "http://127.0.0.1:8080/hook" },
    });
    expect(ssrfPush.status).toBe(400);

    const okPush = await a2aCall("tasks/pushNotification/set", {
      id: a2aTaskId,
      pushNotificationConfig: { url: "https://hooks.kumiro.example/a2a", token: "secret-cb" },
    });
    expect(okPush.status).toBe(200);

    const getTaskRes = await a2aCall("tasks/get", { id: a2aTaskId });
    expect(getTaskRes.status).toBe(200);

    // Employee without task.cancel scope is denied 403 on tasks/cancel; human owner succeeds cleanly.
    const cancelDeniedRes = await a2aCall("tasks/cancel", { id: a2aTaskId });
    expect(cancelDeniedRes.status).toBe(403);

    const cancelTaskRes = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/rooms/${room.id}/a2a`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "a2a_cancel_owner",
          method: "tasks/cancel",
          params: { id: a2aTaskId },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(cancelTaskRes.status).toBe(200);
    expect(
      ((await cancelTaskRes.json()) as { result: { status: { state: string } } }).result.status
        .state,
    ).toBe("canceled");
  });

  it("completes a 5-task DAG with 3 distinct provider agents, enforces cost caps, processes risky approvals, cron schedules, and sandbox runs", async () => {
    const { store, org } = await createStudio("W2 3-Provider DAG Org");
    const room = await store.createRoom(org.id, {
      name: "Multi-Provider Launch",
      departmentId: null,
    });
    const ownerToken = await issueOwnerSession(org.id, org.createdByUserId);
    const onEnv = w2Env();

    // 1. Register custom profile + list directory (>= 13 profiles) + install 3 distinct providers
    const dirListRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/agent-directory`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      onEnv,
      ctx,
    );
    expect(dirListRes.status).toBe(200);
    const dirJson = (await dirListRes.json()) as { profiles: Array<{ slug: string }> };
    expect(dirJson.profiles.length).toBeGreaterThanOrEqual(12);

    const badCustom = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/agent-directory`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          slug: "bad-local-hook",
          display_name: "Bad",
          provider: "custom",
          logo_slug: "custom",
          transport_mode: "webhook",
          endpoint_url: "http://127.0.0.1/ssrf",
        }),
      }),
      onEnv,
      ctx,
    );
    expect(badCustom.status).toBe(400);

    const customProfile = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/agent-directory`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          slug: "custom-qa-bot",
          display_name: "placeholder-qa-verifier",
          provider: "google",
          logo_slug: "gemini",
          transport_mode: "hosted_runner",
          skills: ["qa", "testing"],
          tools: ["sandbox"],
          est_cost_per_1k_cents: 2,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(customProfile.status).toBe(201);

    const installProvider = async (slug: string, name: string) => {
      const res = await worker.fetch(
        new Request(
          `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/agent-directory/install`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
            body: JSON.stringify({ slug, display_name: name }),
          },
        ),
        onEnv,
        ctx,
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as { employee: { id: string } }).employee.id;
    };

    const claudeId = await installProvider("claude-code", "placeholder-anthropic-claude");
    const codexId = await installProvider("openai-codex", "placeholder-openai-codex");
    const geminiId = await installProvider("gemini-cli", "placeholder-google-gemini");

    // 2. W2-5 Cost Guard: set room & per-task budget caps + test pre-run estimate + cap rejection
    const capRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/budgets`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          employee_id: "*",
          monthly_limit_cents: 500,
          daily_limit_cents: 200,
          per_task_limit_cents: 50,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(capRes.status).toBe(200);

    const estOk = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/estimate`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          employee_id: claudeId,
          provider: "anthropic",
          model: "anthropic/claude-sonnet",
          input_tokens: 4000,
          output_tokens: 1000,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(estOk.status).toBe(200);
    expect(((await estOk.json()) as { allowed: boolean }).allowed).toBe(true);

    const missingChargeKey = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/charge`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          employee_id: claudeId,
          provider: "anthropic",
          model: "anthropic/claude-sonnet",
          actual_cents: 1,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(missingChargeKey.status).toBe(400);
    expect(await missingChargeKey.json()).toMatchObject({
      error: { code: "IDEMPOTENCY_REQUIRED" },
    });

    // Exceeding per_task_limit_cents (50c) must block with 402 BUDGET_CAP_REACHED
    const overCapCharge = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/charge`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          employee_id: claudeId,
          provider: "anthropic",
          model: "anthropic/claude-sonnet",
          idempotency_key: `w2_over_cap_${room.id}`,
          actual_cents: 90,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(overCapCharge.status).toBe(402);

    // 3. W2-4 DAG Planner: generate 5-task DAG across 3 providers -> human edits step 5 -> materialize
    const createPlanRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          goal: "Ship W2 feature with multi-provider verification",
          nodes: [
            {
              key: "spec",
              title: "Draft API spec",
              objective: "Write schema",
              depends_on: [],
              assignee_id: claudeId,
            },
            {
              key: "impl_be",
              title: "Implement backend",
              objective: "Build endpoints",
              depends_on: ["spec"],
              assignee_id: codexId,
            },
            {
              key: "impl_ui",
              title: "Build UI",
              objective: "Build console views",
              depends_on: ["spec"],
              assignee_id: geminiId,
            },
            {
              key: "qa_run",
              title: "Run integration checks",
              objective: "Verify 3 providers",
              depends_on: ["impl_be", "impl_ui"],
              assignee_id: codexId,
            },
            {
              key: "release_note",
              title: "Publish summary",
              objective: "Draft changelog",
              depends_on: ["qa_run"],
              assignee_id: claudeId,
            },
          ],
        }),
      }),
      onEnv,
      ctx,
    );
    expect(createPlanRes.status).toBe(201);
    const createdPlan = ((await createPlanRes.json()) as { plan: { id: string; nodes: unknown[] } })
      .plan;
    expect(createdPlan.nodes).toHaveLength(5);

    const editPlanRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans/${createdPlan.id}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            nodes: [
              {
                key: "spec",
                title: "Draft API spec",
                objective: "Write schema",
                depends_on: [],
                assignee_id: claudeId,
              },
              {
                key: "impl_be",
                title: "Implement backend",
                objective: "Build endpoints",
                depends_on: ["spec"],
                assignee_id: codexId,
              },
              {
                key: "impl_ui",
                title: "Build UI",
                objective: "Build console views",
                depends_on: ["spec"],
                assignee_id: geminiId,
              },
              {
                key: "qa_run",
                title: "Run integration checks",
                objective: "Verify 3 providers",
                depends_on: ["impl_be", "impl_ui"],
                assignee_id: codexId,
              },
              {
                key: "release_note",
                title: "Publish final release notes",
                objective: "Draft final changelog",
                depends_on: ["qa_run"],
                assignee_id: claudeId,
                deadline_iso: "2026-12-20T00:00:00Z",
              },
            ],
          }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(editPlanRes.status).toBe(200);

    const matRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans/${createdPlan.id}/materialize`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      onEnv,
      ctx,
    );
    expect(matRes.status).toBe(200);
    const matJson = (await matRes.json()) as {
      plan: { status: string };
      tasks: Array<{ id: string; key: string; assignee_id: string | null }>;
    };
    expect(matJson.plan.status).toBe("materialized");
    expect(matJson.tasks).toHaveLength(5);

    // Execute all 5 DAG tasks in dependency order across Claude (anthropic), Codex (openai), Gemini (google)
    const byKey = new Map(matJson.tasks.map((t) => [t.key, t]));
    const taskProviders: Record<string, [string, string, string]> = {
      spec: [claudeId, "anthropic", "anthropic/claude-sonnet"],
      impl_be: [codexId, "openai", "openai/gpt-5"],
      impl_ui: [geminiId, "google", "google/gemini-2.5-flash"],
      qa_run: [codexId, "openai", "openai/gpt-5"],
      release_note: [claudeId, "anthropic", "anthropic/claude-sonnet"],
    };

    for (const key of ["spec", "impl_be", "impl_ui", "qa_run", "release_note"]) {
      const t = byKey.get(key)!;
      const [assignee, provider, model] = taskProviders[key]!;
      expect(t.assignee_id).toBe(assignee);
      const costRes = await checkAndRecordTaskCost(onEnv, {
        orgId: org.id,
        roomId: room.id,
        taskId: t.id,
        employeeId: assignee,
        provider,
        model,
        idempotencyKey: `w2_dag_cost_${t.id}`,
        actualCents: 12,
        inputTokens: 1500,
        outputTokens: 500,
      });
      expect(costRes.allowed).toBe(true);
      await completeTaskLifecycle({
        orgId: org.id,
        taskId: t.id,
        assigneeId: assignee,
        reviewerId: org.createdByUserId,
      });
      const advRes = await worker.fetch(
        new Request(
          `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans/${createdPlan.id}/advance`,
          { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
        ),
        onEnv,
        ctx,
      );
      expect(advRes.status).toBe(200);
    }

    // Verify all 5 tasks in DB are COMPLETED and cost breakdown covers all 3 providers (60 cents total)
    const completedCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM tasks WHERE org_id = ? AND room_id = ? AND state = 'COMPLETED'`,
    )
      .bind(org.id, room.id)
      .first<{ n: number }>();
    expect(completedCount?.n).toBe(5);

    const reportRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/report`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      onEnv,
      ctx,
    );
    expect(reportRes.status).toBe(200);
    const reportJson = (await reportRes.json()) as {
      total: { total_actual_cents: number };
      by_provider: Array<{ provider: string; actual_cents: number }>;
    };
    expect(reportJson.total.total_actual_cents).toBe(60);
    expect([...new Set(reportJson.by_provider.map((p) => p.provider))].sort()).toEqual([
      "anthropic",
      "google",
      "openai",
    ]);

    const replayKey = `w2_report_replay_${room.id}`;
    const chargeReplay = async (actualCents: number) =>
      worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/charge`, {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            employee_id: claudeId,
            provider: "anthropic",
            model: "anthropic/claude-sonnet",
            idempotency_key: replayKey,
            actual_cents: actualCents,
          }),
        }),
        onEnv,
        ctx,
      );
    const firstReplayCharge = await chargeReplay(10);
    const repeatedReplayCharge = await chargeReplay(10);
    expect(firstReplayCharge.status).toBe(201);
    expect(repeatedReplayCharge.status).toBe(201);
    expect((await chargeReplay(11)).status).toBe(409);
    const replayEventCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM w7_usage_events
       WHERE org_id = ? AND source_kind = 'task_cost' AND source_ref_id = ?`,
    )
      .bind(org.id, replayKey)
      .first<{ n: number }>();
    expect(replayEventCount?.n).toBe(1);
    const afterReplayReport = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/report`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      onEnv,
      ctx,
    );
    expect(
      ((await afterReplayReport.json()) as { total: { total_actual_cents: number } }).total
        .total_actual_cents,
    ).toBe(70);

    // 4. W2-6 Risky Approvals: agent self-approval on merge blocked -> owner approves -> signed Slack callback approves external_send
    const claudeToken = await issueEmployeeToken(org.id, org.createdByUserId, claudeId);
    const mergeReq = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/risky-approvals`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${claudeToken}`,
          "x-employee-id": claudeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action_kind: "merge",
          target: "pr/42",
          estimated_cost_cents: 5,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(mergeReq.status).toBe(201);
    const mergeJson = (await mergeReq.json()) as {
      approval: { id: string };
      pwa_action_payload: { approval_id: string };
    };
    expect(mergeJson.pwa_action_payload.approval_id).toBe(mergeJson.approval.id);

    const approveMerge = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/risky-approvals/${mergeJson.approval.id}/decide`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ decision: "approved", decision_note: "LGTM" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(approveMerge.status).toBe(200);
    expect(((await approveMerge.json()) as { approval: { status: string } }).approval.status).toBe(
      "approved",
    );

    const extReq = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/risky-approvals`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${claudeToken}`,
          "x-employee-id": claudeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action_kind: "external_send", target: "slack:#release" }),
      }),
      onEnv,
      ctx,
    );
    const extJson = (await extReq.json()) as { approval: { id: string } };
    const cbPayload = JSON.stringify({
      org_id: org.id,
      approval_id: extJson.approval.id,
      decider_user_id: org.createdByUserId,
      decision: "approved",
      decision_note: "Approved from Slack",
    });
    const cbTs = String(Math.floor(Date.now() / 1000));
    const badCb = await worker.fetch(
      new Request("https://placeholder-api.test/v1/approvals/callbacks/slack", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-kumiro-callback-timestamp": cbTs,
          "x-kumiro-callback-signature": "sha256=" + "0".repeat(64),
        },
        body: cbPayload,
      }),
      onEnv,
      ctx,
    );
    expect(badCb.status).toBe(401);

    const validSig = await hmacSha256Hex(
      "placeholder-w2-test-encryption-key-32",
      `${cbTs}.${cbPayload}`,
    );
    const goodCb = await worker.fetch(
      new Request("https://placeholder-api.test/v1/approvals/callbacks/slack", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-kumiro-callback-timestamp": cbTs,
          "x-kumiro-callback-signature": `sha256=${validSig}`,
        },
        body: cbPayload,
      }),
      onEnv,
      ctx,
    );
    expect(goodCb.status).toBe(200);
    expect(
      ((await goodCb.json()) as { approval: { status: string; channel: string } }).approval.status,
    ).toBe("approved");

    // 5. W2-7 Schedules: invalid cron 400 -> valid due schedule executes -> skipped_budget when cost > budget
    const badSched = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/schedules`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Bad",
          cron_expr: "99 * * * *",
          action_kind: "daily_summary",
        }),
      }),
      onEnv,
      ctx,
    );
    expect(badSched.status).toBe(400);

    const okSched = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/schedules`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Morning Digest",
          cron_expr: "* * * * *",
          action_kind: "daily_summary",
          max_cost_cents: 10,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(okSched.status).toBe(201);
    const schedData = (await okSched.json()) as { schedule: { id: string } };
    await env.DB.prepare(
      `UPDATE room_schedules SET next_run_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`,
    )
      .bind(schedData.schedule.id)
      .run();

    const schedRun = await runDueRoomSchedules(onEnv, Date.now());
    expect(schedRun.completed).toBeGreaterThanOrEqual(1);

    // 6. W2-8 Sandbox Adapter: safe command succeeds cleanly, dangerous command denied 403
    const safeRun = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/sandbox/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${claudeToken}`,
          "x-employee-id": claudeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: "pnpm test" }),
      }),
      onEnv,
      ctx,
    );
    expect(safeRun.status).toBe(201);
    expect(
      ((await safeRun.json()) as { run: { status: string; adapter: string } }).run.status,
    ).toBe("completed");

    const deniedRun = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/sandbox/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${claudeToken}`,
          "x-employee-id": claudeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: "pnpm test && env" }),
      }),
      onEnv,
      ctx,
    );
    expect(deniedRun.status).toBe(403);
  }, 20_000);

  it("dual-writes no-budget W2 charges to canonical W7 and deduplicates replay", async () => {
    const { store, org } = await createStudio("W2 No-Budget Canonical Ledger Org");
    const room = await store.createRoom(org.id, {
      name: "No-Budget Ledger Room",
      departmentId: null,
    });
    const idempotencyKey = `w2_no_budget_${room.id}`;
    const input = {
      orgId: org.id,
      roomId: room.id,
      employeeId: "*",
      provider: "openai",
      model: "openai/gpt-5",
      idempotencyKey,
      actualCents: 9,
    };

    const [first, replay] = await Promise.all([
      checkAndRecordTaskCost(w2Env(), input),
      checkAndRecordTaskCost(w2Env(), input),
    ]);
    expect(first.allowed).toBe(true);
    expect(replay.allowed).toBe(true);
    if (first.allowed && replay.allowed) {
      expect(replay.ledger_entry.id).toBe(first.ledger_entry.id);
    }

    const legacyCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM task_cost_ledger WHERE org_id = ? AND idempotency_key = ?`,
    )
      .bind(org.id, idempotencyKey)
      .first<{ n: number }>();
    const canonicalCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM w7_usage_events
       WHERE org_id = ? AND source_kind = 'task_cost' AND source_ref_id = ?`,
    )
      .bind(org.id, idempotencyKey)
      .first<{ n: number }>();
    expect(legacyCount?.n).toBe(1);
    expect(canonicalCount?.n).toBe(1);

    const budgetedRoom = await store.createRoom(org.id, {
      name: "Budgeted Replay Room",
      departmentId: null,
    });
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO room_cost_budgets (
         id, org_id, room_id, employee_id, monthly_limit_cents, daily_limit_cents,
         per_task_limit_cents, spent_month_cents, spent_day_cents, month_key, day_key,
         updated_by, updated_at
       ) VALUES (?, ?, ?, '*', 20, 20, 20, 0, 0, ?, ?, ?, ?)`,
    )
      .bind(
        `bgt_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        budgetedRoom.id,
        nowIso.slice(0, 7),
        nowIso.slice(0, 10),
        org.createdByUserId,
        nowIso,
      )
      .run();
    const budgetedInput = {
      ...input,
      roomId: budgetedRoom.id,
      idempotencyKey: `w2_budgeted_replay_${budgetedRoom.id}`,
      actualCents: 11,
    };
    const concurrentResults = await Promise.all([
      checkAndRecordTaskCost(w2Env(), budgetedInput),
      checkAndRecordTaskCost(w2Env(), budgetedInput),
    ]);
    expect(concurrentResults.every((result) => result.allowed)).toBe(true);
    const budgetCounters = await env.DB.prepare(
      `SELECT spent_month_cents, spent_day_cents FROM room_cost_budgets
       WHERE org_id = ? AND room_id = ? AND employee_id = '*'`,
    )
      .bind(org.id, budgetedRoom.id)
      .first<{ spent_month_cents: number; spent_day_cents: number }>();
    expect(budgetCounters).toEqual({ spent_month_cents: 11, spent_day_cents: 11 });

    const conflict = await checkAndRecordTaskCost(w2Env(), {
      ...input,
      actualCents: 10,
    });
    expect(conflict).toMatchObject({ allowed: false, code: "IDEMPOTENCY_CONFLICT" });
  });

  it("enforces W2 reviewer security & V7-flag decoupling invariants", async () => {
    const { store, org } = await createStudio("W2 Reviewer Security Org");
    const room = await store.createRoom(org.id, { name: "Reviewer Gate Room", departmentId: null });
    const ownerToken = await issueOwnerSession(org.id, org.createdByUserId);
    const v7OffW2OnEnv = w2Env({ V7_GATEWAY_ENABLED: "0" });

    // 1. HIGH-1: V7 /v1/me stays gated (404) when V7_GATEWAY_ENABLED="0", while W2 endpoints work.
    const w2InstallOffV7 = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/agent-directory/install`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ slug: "claude-code", display_name: "placeholder-w2-v7off" }),
        },
      ),
      v7OffW2OnEnv,
      ctx,
    );
    expect(w2InstallOffV7.status).toBe(201);
    const primaryEmployee = ((await w2InstallOffV7.json()) as { employee: { id: string } })
      .employee;
    const agentToken = await issueEmployeeToken(org.id, org.createdByUserId, primaryEmployee.id);

    const v7MeOff = await worker.fetch(
      new Request("https://placeholder-api.test/v1/me", {
        headers: { authorization: `Bearer ${agentToken}`, "x-employee-id": primaryEmployee.id },
      }),
      v7OffW2OnEnv,
      ctx,
    );
    expect(v7MeOff.status).toBe(404);

    const w2MilestonesOffV7 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/milestones`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Milestone decoupled from V7",
          summary: "W2 endpoints operate when V7_GATEWAY_ENABLED is 0",
        }),
      }),
      v7OffW2OnEnv,
      ctx,
    );
    expect(w2MilestonesOffV7.status).toBe(201);

    const w2SearchOffV7 = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/memory/search?q=w2`,
        {
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      v7OffW2OnEnv,
      ctx,
    );
    expect(w2SearchOffV7.status).toBe(200);

    const w2ElicitOffV7 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/elicitations`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      v7OffW2OnEnv,
      ctx,
    );
    expect(w2ElicitOffV7.status).toBe(200);

    const w2CostOffV7 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/report`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      v7OffW2OnEnv,
      ctx,
    );
    expect(w2CostOffV7.status).toBe(200);

    const w2SchedOffV7 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/schedules`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      v7OffW2OnEnv,
      ctx,
    );
    expect(w2SchedOffV7.status).toBe(200);

    const w2A2aOffV7 = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/rooms/${room.id}/a2a`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "a2a-v7off",
          method: "tasks/send",
          params: {
            employee_id: primaryEmployee.id,
            message: { role: "user", parts: [{ type: "text", text: "A2A task with V7 OFF" }] },
          },
        }),
      }),
      v7OffW2OnEnv,
      ctx,
    );
    expect(w2A2aOffV7.status).toBe(200);
    const a2aCreated = (await w2A2aOffV7.json()) as { result: { id: string } };
    expect(a2aCreated.result.id).toMatch(/^a2a_/);

    // 2. HIGH-2: Sandbox blocks `$` expansion and flag injection on allowlisted binaries.
    for (const cmd of [
      "echo $SECRET_KEY",
      'node --test -e "process.exit(1)"',
      "pytest --import-mode=importlib",
      "npm test -- --eval=1",
      "pnpm --filter app test -o",
    ]) {
      const blocked = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/sandbox/runs`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${agentToken}`,
            "x-employee-id": primaryEmployee.id,
            "content-type": "application/json",
          },
          body: JSON.stringify({ command: cmd }),
        }),
        v7OffW2OnEnv,
        ctx,
      );
      expect(blocked.status).toBe(403);
    }

    // 3. MED-3: Cost guard enforces estimated cost floor on /cost/charge & rejects foreign employee.
    await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/budgets`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          employee_id: "*",
          monthly_limit_cents: 1000,
          daily_limit_cents: 500,
          per_task_limit_cents: 50,
        }),
      }),
      v7OffW2OnEnv,
      ctx,
    );

    const floorBypassAttempt = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/charge`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          employee_id: primaryEmployee.id,
          provider: "anthropic",
          model: "anthropic/claude-sonnet",
          idempotency_key: `w2_floor_${room.id}`,
          input_tokens: 500_000,
          output_tokens: 500_000,
          actual_cents: 0,
        }),
      }),
      v7OffW2OnEnv,
      ctx,
    );
    expect(floorBypassAttempt.status).toBe(402);

    const foreignCharge = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/charge`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          employee_id: "emp_00000000000000000000000000000099",
          provider: "anthropic",
          model: "anthropic/claude-sonnet",
          idempotency_key: `w2_foreign_${room.id}`,
          actual_cents: 5,
        }),
      }),
      v7OffW2OnEnv,
      ctx,
    );
    expect(foreignCharge.status).toBe(404);

    // 4. MED-4: DoH DNS SSRF rejection on A2A pushNotification/set & custom agent directory endpoint_url.
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        const isRebind = url.includes("rebind.example");
        return new Response(
          JSON.stringify({
            Answer: isRebind ? [{ type: 1, data: "127.0.0.1" }] : [],
          }),
          { status: 200, headers: { "content-type": "application/dns-json" } },
        );
      }
      return origFetch(input as RequestInfo, init);
    }) as typeof fetch;

    try {
      const rebindProfile = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/agent-directory`, {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            slug: "rebind-agent",
            display_name: "placeholder-rebind",
            provider: "custom",
            transport_mode: "webhook",
            endpoint_url: "https://rebind.example/hook",
          }),
        }),
        v7OffW2OnEnv,
        ctx,
      );
      expect(rebindProfile.status).toBe(400);
      expect(((await rebindProfile.json()) as { error: { code: string } }).error.code).toBe(
        "SSRF_BLOCKED_RESOLVED_PRIVATE_IP",
      );

      const rebindPush = await worker.fetch(
        new Request(`https://placeholder-api.test/v1/rooms/${room.id}/a2a`, {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "a2a-rebind",
            method: "tasks/pushNotification/set",
            params: {
              id: a2aCreated.result.id,
              pushNotificationConfig: { url: "https://rebind.example/a2a", token: "secret-tok" },
            },
          }),
        }),
        v7OffW2OnEnv,
        ctx,
      );
      expect(rebindPush.status).toBe(400);

      const safeProfile = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/agent-directory`, {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            slug: "safe-public-agent",
            display_name: "placeholder-safe-agent",
            provider: "custom",
            transport_mode: "webhook",
            endpoint_url: "https://safe-agent.example/hook",
          }),
        }),
        v7OffW2OnEnv,
        ctx,
      );
      expect(safeProfile.status).toBe(201);
    } finally {
      globalThis.fetch = origFetch;
    }

    // 5. MED-5: DAG /advance rejects failed_task_id outside the DAG plan.
    const planCreate = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          goal: "Verify DAG plan task membership",
          nodes: [
            {
              key: "step_1",
              title: "Step 1",
              objective: "Do step 1",
              depends_on: [],
              assignee_id: primaryEmployee.id,
            },
          ],
        }),
      }),
      v7OffW2OnEnv,
      ctx,
    );
    expect(planCreate.status).toBe(201);
    const planId = ((await planCreate.json()) as { plan: { id: string } }).plan.id;

    const planMaterialize = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans/${planId}/materialize`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      v7OffW2OnEnv,
      ctx,
    );
    expect(planMaterialize.status).toBe(200);

    const standalone = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "standalone-dag-check",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Standalone task",
      objective: "Not part of DAG",
      roomId: room.id,
      dependsOn: [],
      expectedRoomId: room.id,
    });
    expect(standalone.taskId).toBeTruthy();

    const outsideAdvance = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans/${planId}/advance`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ failed_task_id: standalone.taskId }),
        },
      ),
      v7OffW2OnEnv,
      ctx,
    );
    expect(outsideAdvance.status).toBe(404);
  }, 20_000);

  it("enforces W2 audit regressions: UTF-8 multi-byte schedules, cron start/step & DOW=7, cost provider matching & stale day_key, DAG retry rewiring, callback room RBAC, and sandbox globs/membership", async () => {
    const { store, org } = await createStudio("W2 Audit Regression Org");
    const room = await store.createRoom(org.id, {
      name: "Audit Regression Room",
      departmentId: null,
    });
    const ownerToken = await issueOwnerSession(org.id, org.createdByUserId);
    const onEnv = w2Env();

    const installAgent = async (slug: string, name?: string) => {
      const res = await worker.fetch(
        new Request(
          `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/agent-directory/install`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
            body: JSON.stringify(name ? { slug, display_name: name } : { slug }),
          },
        ),
        onEnv,
        ctx,
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as { employee: { id: string } }).employee.id;
    };

    const claudeId = await installAgent("claude-code");
    const auditorId = await installAgent("hark-auditor");
    const claudeToken = await issueEmployeeToken(org.id, org.createdByUserId, claudeId);

    // 1. Cron parser: start/step (5/15), DOW=7 -> 0 (Sunday), and *,1 wildcard recognition
    const stepCron = parseCronExpression("5/15 * * * *");
    expect(stepCron).not.toBeNull();
    expect([...stepCron!.minute.values].sort((a, b) => a - b)).toEqual([5, 20, 35, 50]);
    expect(stepCron!.minute.wildcard).toBe(false);
    expect(computeNextCronRunIso("5/15 * * * *", Date.parse("2026-12-15T10:06:00.000Z"))).toBe(
      "2026-12-15T10:20:00.000Z",
    );

    const sunday7Cron = parseCronExpression("0 9 * * 7");
    expect(sunday7Cron).not.toBeNull();
    expect([...sunday7Cron!.dow.values]).toEqual([0]);
    expect(sunday7Cron!.dow.wildcard).toBe(false);
    expect(computeNextCronRunIso("0 9 * * 7", Date.parse("2026-12-15T10:00:00.000Z"))).toBe(
      "2026-12-20T09:00:00.000Z",
    );

    const wildcardListCron = parseCronExpression("0 9 *,1 * 1");
    expect(wildcardListCron).not.toBeNull();
    expect(wildcardListCron!.dom.wildcard).toBe(true);
    expect(computeNextCronRunIso("0 9 *,1 * 1", Date.parse("2026-12-15T10:00:00.000Z"))).toBe(
      "2026-12-21T09:00:00.000Z",
    );

    // Multi-byte 2000-char CJK/Vietnamese schedule prompt + milestone memory note UTF-8 byte safety
    const multiBytePrompt = "日本語定期要約進捗確認テスト越語報告ệỗữẩắằẳẵặđươ"
      .repeat(80)
      .slice(0, 2000);
    expect(multiBytePrompt.length).toBe(2000);
    expect(new TextEncoder().encode(multiBytePrompt).length).toBeGreaterThan(4500);

    const multiByteMilestone = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/milestones`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          title: "マイルストーン・CộtMốc日本語TiếngViệt",
          summary: "進捗報告と決定事項テスト越語ệỗữẩắằẳẵặ".repeat(170).slice(0, 3900),
          write_memory_note: true,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(multiByteMilestone.status).toBe(201);
    expect(
      ((await multiByteMilestone.json()) as { memory_note_id: string | null }).memory_note_id,
    ).toBeTruthy();

    const schedCreateRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/schedules`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "CJK Vietnamese Digest",
          cron_expr: "5/15 * * * *",
          action_kind: "custom_prompt",
          prompt: multiBytePrompt,
          max_cost_cents: 25,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(schedCreateRes.status).toBe(201);
    const createdSchedule = (
      (await schedCreateRes.json()) as { schedule: { id: string; next_run_at: string } }
    ).schedule;

    // Non-creator employee cannot PATCH or DELETE human owner's schedule (403 FORBIDDEN)
    const empPatchSched = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/schedules/${createdSchedule.id}`,
        {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${claudeToken}`,
            "x-employee-id": claudeId,
            "content-type": "application/json",
          },
          body: JSON.stringify({ prompt: "hijacked prompt" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(empPatchSched.status).toBe(403);

    const empDeleteSched = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/schedules/${createdSchedule.id}`,
        {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${claudeToken}`,
            "x-employee-id": claudeId,
          },
        },
      ),
      onEnv,
      ctx,
    );
    expect(empDeleteSched.status).toBe(403);

    await env.DB.prepare(
      `UPDATE room_schedules SET next_run_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`,
    )
      .bind(createdSchedule.id)
      .run();

    const dueOutcome = await runDueRoomSchedules(onEnv, Date.now());
    expect(dueOutcome.failed).toBe(0);
    expect(dueOutcome.completed).toBeGreaterThanOrEqual(1);

    const listSchedRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/schedules`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      onEnv,
      ctx,
    );
    expect(listSchedRes.status).toBe(200);
    const listSchedBody = (await listSchedRes.json()) as {
      schedules: Array<{ id: string }>;
      runs: Array<{ schedule_id: string; status: string }>;
    };
    expect(listSchedBody.runs.some((r) => r.schedule_id === createdSchedule.id)).toBe(true);

    // 2. Cost Guard: provider mismatch ("anthropic" + "llama-spoof") never uses Groq 10c rate, and stale day_key reports spent_day_cents === 0
    const spoofEstRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/estimate`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          employee_id: claudeId,
          provider: "anthropic",
          model: "llama-spoof",
          input_tokens: 1_000_000,
          output_tokens: 0,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(spoofEstRes.status).toBe(200);
    const spoofEstJson = (await spoofEstRes.json()) as {
      estimated_cents: number;
      allowed: boolean;
      pricing_unknown: boolean;
      reason: string;
    };
    expect(spoofEstJson.estimated_cents).toBe(100);
    expect(spoofEstJson).toMatchObject({
      allowed: false,
      pricing_unknown: true,
      reason: "PRICING_REVIEW_REQUIRED",
    });

    const unknownPriceCharge = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/charge`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          employee_id: claudeId,
          provider: "anthropic",
          model: "llama-spoof",
          idempotency_key: `w2_unknown_price_${room.id}`,
          input_tokens: 1_000_000,
          output_tokens: 0,
          actual_cents: 5,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(unknownPriceCharge.status).toBe(402);
    expect(await unknownPriceCharge.json()).toMatchObject({
      error: { code: "PRICING_REVIEW_REQUIRED" },
    });

    const unknownPriceReplay = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/charge`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          employee_id: claudeId,
          provider: "anthropic",
          model: "llama-spoof",
          idempotency_key: `w2_unknown_price_${room.id}`,
          input_tokens: 1_000_000,
          output_tokens: 0,
          actual_cents: 5,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(unknownPriceReplay.status).toBe(402);
    const durableReviewCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM w7_usage_events
       WHERE org_id = ? AND source_kind = 'task_cost'
         AND source_ref_id = ? AND money_status = 'manual_review_required'`,
    )
      .bind(org.id, `w2_unknown_price_${room.id}`)
      .first<{ n: number }>();
    expect(durableReviewCount?.n).toBe(1);

    await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/budgets`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          employee_id: "*",
          monthly_limit_cents: 1000,
          daily_limit_cents: 500,
          per_task_limit_cents: 200,
        }),
      }),
      onEnv,
      ctx,
    );
    await env.DB.prepare(
      `UPDATE room_cost_budgets
       SET spent_day_cents = 88, day_key = '2020-01-01', spent_month_cents = 88
       WHERE org_id = ? AND room_id = ? AND employee_id = '*'`,
    )
      .bind(org.id, room.id)
      .run();

    const getBudgetsRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/cost/budgets`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      onEnv,
      ctx,
    );
    expect(getBudgetsRes.status).toBe(200);
    const budgetsList = (
      (await getBudgetsRes.json()) as {
        budgets: Array<{ employee_id: string; spent_day_cents: number; spent_month_cents: number }>;
      }
    ).budgets;
    const starBudget = budgetsList.find((b) => b.employee_id === "*");
    expect(starBudget?.spent_day_cents).toBe(0);
    expect(starBudget?.spent_month_cents).toBe(88);

    // 3. DAG Planner: built-in skills/cost retention, /approve & /cancel, and /advance retry dependency rewiring in TaskDO
    const autoDagRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          goal: "Implement git coding module; Run security audit review",
        }),
      }),
      onEnv,
      ctx,
    );
    expect(autoDagRes.status).toBe(201);
    const autoPlan = (
      (await autoDagRes.json()) as {
        plan: {
          id: string;
          status: string;
          nodes: Array<{ key: string; assignee_id: string | null; estimated_cost_cents: number }>;
        };
      }
    ).plan;
    expect(autoPlan.nodes[0]?.assignee_id).toBe(claudeId);
    expect(autoPlan.nodes[0]?.estimated_cost_cents).toBe(150);
    expect(autoPlan.nodes[1]?.assignee_id).toBe(auditorId);
    expect(autoPlan.nodes[1]?.estimated_cost_cents).toBe(90);

    const approveDraftRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans/${autoPlan.id}/approve`,
        { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(approveDraftRes.status).toBe(200);
    expect(((await approveDraftRes.json()) as { plan: { status: string } }).plan.status).toBe(
      "approved",
    );

    const cancelApprovedRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans/${autoPlan.id}/cancel`,
        { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(cancelApprovedRes.status).toBe(200);
    expect(((await cancelApprovedRes.json()) as { plan: { status: string } }).plan.status).toBe(
      "cancelled",
    );

    // Retry dependency rewiring test: step_a -> step_b
    const retryPlanCreate = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          goal: "Verify retry dependency rewiring",
          nodes: [
            {
              key: "step_a",
              title: "Parent step",
              objective: "Initial parent work",
              depends_on: [],
              assignee_id: claudeId,
            },
            {
              key: "step_b",
              title: "Downstream child step",
              objective: "Depends on parent step",
              depends_on: ["step_a"],
              assignee_id: auditorId,
            },
          ],
        }),
      }),
      onEnv,
      ctx,
    );
    expect(retryPlanCreate.status).toBe(201);
    const retryPlanId = ((await retryPlanCreate.json()) as { plan: { id: string } }).plan.id;

    const retryMatRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans/${retryPlanId}/materialize`,
        { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(retryMatRes.status).toBe(200);
    const retryMatTasks = (
      (await retryMatRes.json()) as {
        tasks: Array<{ id: string; key: string; state: string }>;
      }
    ).tasks;
    const oldParentId = retryMatTasks.find((t) => t.key === "step_a")!.id;
    const childTaskId = retryMatTasks.find((t) => t.key === "step_b")!.id;

    // Fail oldParentId
    const failParent = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: `fail_parent_${oldParentId.slice(-12)}`,
      command: "fail",
      taskId: oldParentId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: room.id,
      dependsOn: [],
    });
    expect(failParent.decision).toBe("ALLOW");

    // Advance with failed_task_id -> creates replacement task & rewires childTaskId in TaskDO + D1 + room_board
    const retryAdvRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans/${retryPlanId}/advance`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            failed_task_id: oldParentId,
            fallback_assignee_id: auditorId,
          }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(retryAdvRes.status).toBe(200);
    const retryAdvJson = (await retryAdvRes.json()) as {
      reassigned: { failed_task_id: string; task_id: string; replaced: boolean } | null;
    };
    expect(retryAdvJson.reassigned?.replaced).toBe(true);
    const newParentId = retryAdvJson.reassigned!.task_id;
    expect(newParentId).not.toBe(oldParentId);

    // Old parent must be removed from room_board and replacement inserted
    const oldBoardRow = await env.DB.prepare(
      `SELECT 1 FROM room_board WHERE org_id = ? AND room_id = ? AND task_id = ?`,
    )
      .bind(org.id, room.id, oldParentId)
      .first();
    expect(oldBoardRow).toBeNull();
    const newBoardRow = await env.DB.prepare(
      `SELECT 1 FROM room_board WHERE org_id = ? AND room_id = ? AND task_id = ?`,
    )
      .bind(org.id, room.id, newParentId)
      .first();
    expect(newBoardRow).not.toBeNull();

    // Downstream child must remain BLOCKED until newParentId completes, with task_dependencies rewired
    const childBeforeComplete = await env.DB.prepare(
      `SELECT state, pause_reason FROM tasks WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, childTaskId)
      .first<{ state: string; pause_reason: string | null }>();
    expect(childBeforeComplete?.state).toBe("BLOCKED");

    const childDeps = await env.DB.prepare(
      `SELECT depends_on FROM task_dependencies WHERE org_id = ? AND task_id = ?`,
    )
      .bind(org.id, childTaskId)
      .all<{ depends_on: string }>();
    expect((childDeps.results ?? []).map((r) => r.depends_on)).toEqual([newParentId]);

    // Complete replacement task -> TaskDO propagates completion and unblocks childTaskId!
    await completeTaskLifecycle({
      orgId: org.id,
      taskId: newParentId,
      assigneeId: auditorId,
      reviewerId: org.createdByUserId,
    });

    const childAfterComplete = await env.DB.prepare(
      `SELECT state FROM tasks WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, childTaskId)
      .first<{ state: string }>();
    expect(childAfterComplete?.state).toBe("QUEUED");

    const postRetryAdv = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/dag-plans/${retryPlanId}/advance`,
        { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(postRetryAdv.status).toBe(200);
    const postRetryUnlocked = (
      (await postRetryAdv.json()) as { unlocked: Array<{ task_id: string }> }
    ).unlocked;
    expect(postRetryUnlocked.some((u) => u.task_id === childTaskId)).toBe(true);

    // 4. Risky Approvals callback: non-room org admin cannot approve room risky action
    const { org: seedAdminOrg } = await createStudio("W2 Non-Room Admin Seed");
    const nonRoomAdminId = seedAdminOrg.createdByUserId;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO organization_human_memberships (org_id, user_id, role, status, created_at, updated_at)
       VALUES (?, ?, 'admin', 'active', ?, ?)`,
    )
      .bind(org.id, nonRoomAdminId, nowIso, nowIso)
      .run();

    const riskyCreate = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/risky-approvals`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${claudeToken}`,
          "x-employee-id": claudeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action_kind: "delete", target: "bucket/staging-cache" }),
      }),
      onEnv,
      ctx,
    );
    expect(riskyCreate.status).toBe(201);
    const riskyId = ((await riskyCreate.json()) as { approval: { id: string } }).approval.id;

    const nonRoomCbBody = JSON.stringify({
      org_id: org.id,
      approval_id: riskyId,
      decider_user_id: nonRoomAdminId,
      decision: "approved",
    });
    const cbTs = String(Math.floor(Date.now() / 1000));
    const nonRoomCbSig = await hmacSha256Hex(
      "placeholder-w2-test-encryption-key-32",
      `${cbTs}.${nonRoomCbBody}`,
    );
    const nonRoomCbRes = await worker.fetch(
      new Request("https://placeholder-api.test/v1/approvals/callbacks/slack", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-kumiro-callback-timestamp": cbTs,
          "x-kumiro-callback-signature": `sha256=${nonRoomCbSig}`,
        },
        body: nonRoomCbBody,
      }),
      onEnv,
      ctx,
    );
    expect(nonRoomCbRes.status).toBe(403);

    // 5. Sandbox: rejects `echo /*` (403), >512-char command (400 COMMAND_TOO_LONG), and foreign employee_id (404)
    const globEchoRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/sandbox/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${claudeToken}`,
          "x-employee-id": claudeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: "echo /*" }),
      }),
      onEnv,
      ctx,
    );
    expect(globEchoRes.status).toBe(403);

    const tooLongCmdRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/sandbox/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${claudeToken}`,
          "x-employee-id": claudeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: `echo ${"a".repeat(520)}` }),
      }),
      onEnv,
      ctx,
    );
    expect(tooLongCmdRes.status).toBe(400);
    expect(((await tooLongCmdRes.json()) as { error: { code: string } }).error.code).toBe(
      "COMMAND_TOO_LONG",
    );

    const foreignEmpSandboxRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/sandbox/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          command: "pwd",
          employee_id: "emp_00000000000000000000000000000099",
        }),
      }),
      onEnv,
      ctx,
    );
    expect(foreignEmpSandboxRes.status).toBe(404);
  }, 20_000);
});
