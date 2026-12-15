import { createId, sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const v7 = (o: Record<string, string> = {}) => ({ ...env, V7_GATEWAY_ENABLED: "1", ...o }) as Env;

function api(
  e: Env,
  path: string,
  tok: string,
  method = "GET",
  json?: unknown,
  h?: Record<string, string>,
) {
  const headers: Record<string, string> = { ...h };
  if (tok) headers.authorization = `Bearer ${tok}`;
  if (json !== undefined) headers["content-type"] = "application/json";
  const body = json !== undefined ? JSON.stringify(json) : undefined;
  return worker.fetch(
    new Request(`https://api.kumiro.test${path}`, { method, body, headers }),
    e,
    ctx,
  );
}

const mcp = (e: Env, pat: string, name: string, args: Record<string, unknown>) =>
  worker.fetch(
    new Request("https://api.kumiro.test/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${pat}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    e,
    ctx,
  );

async function setupRoom(title: string, names: string[], options?: { hostedRunners?: boolean }) {
  const { store, org } = await createStudio(title);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const role = await store.getRoleByCode(org.id, "employee");
  const room = await store.createRoom(org.id, { name: title, departmentId: null });
  const tok = (await organizationStub(org.id).issueHumanSession({ ...owner, ttlSeconds: 3600 }))
    .token!;
  const stub = roomStub(org.id, room.id);
  const orgDo = organizationStub(org.id);
  const agents: Array<{ id: string; displayName: string; pat: string }> = [];

  for (const name of names) {
    const emp = await hire(store, org.id, name);
    await orgDo.adoptEmployee({ ...owner, employeeId: emp.id });
    await orgDo.assignRole({ ...owner, employeeId: emp.id, roleId: role!.id });
    await stub.join({ ...owner, roomId: room.id, employeeId: emp.id });
    const pat = `kmr_bot_${(await sha256Hex(`${title}_${name}_${emp.id}`)).slice(0, 64)}`;
    const id = `tok_${(await sha256Hex(`id_${title}_${emp.id}`)).slice(0, 32)}`;
    await env.DB.prepare(
      `INSERT INTO gateway_tokens (id, org_id, actor_type, actor_id, token_kind, name, token_hash, token_prefix, scopes_json, created_by_user_id, created_at)
       VALUES (?, ?, 'employee', ?, 'bot_pat', ?, ?, ?, '["room.read","room.message.send"]', ?, ?)`,
    )
      .bind(
        id,
        org.id,
        emp.id,
        name,
        await sha256Hex(pat),
        pat.slice(0, 12),
        org.createdByUserId,
        new Date().toISOString(),
      )
      .run();
    if (options?.hostedRunners) {
      await env.DB.prepare(
        `INSERT INTO hosted_agent_runners (id,org_id,employee_id,provider,model,api_key_enc,api_key_hint,system_prompt,max_tokens,monthly_budget_cents,status,created_by_user_id,created_at,updated_at)
         VALUES (?,?,?,'openai','placeholder-model','placeholder-value','placeholder-hint','',500,1000,'active',?,datetime('now'),datetime('now'))`,
      )
        .bind(crypto.randomUUID(), org.id, emp.id, owner.actorId)
        .run();
    }
    agents.push({ id: emp.id, displayName: name, pat });
  }

  const jobs: string[] = [];
  const streams: string[] = [];
  await runInDurableObject(stub, (roomInstance) => {
    const original = roomInstance["env"];
    Object.defineProperty(roomInstance, "env", {
      configurable: true,
      value: Object.create(original, {
        AGENT_DELIVERY: {
          value: {
            send: async (job: { kind: string; employee_id: string }) => {
              jobs.push(`${job.kind}:${job.employee_id}`);
            },
          },
        },
        AGENT: {
          value: {
            getByName: (name: string) => ({
              snapshot: (input: { orgId: string; employeeId: string }) =>
                original.AGENT.getByName(name).snapshot(input),
              pushStreamEvent: async (frame: { type: string; employeeId: string }) => {
                if (frame.type === "room.message") streams.push(frame.employeeId);
              },
            }),
          },
        },
      }),
    });
  });

  const base = { orgId: org.id, roomId: room.id };
  const recipients = async (seq: number) =>
    (await stub.listDeliveries({ ...owner, ...base, seq })).deliveries
      .map((d) => d.employeeId)
      .sort();

  return { org, store, owner, room, tok, stub, orgDo, agents, jobs, streams, base, recipients };
}

describe("A2/A3/A4 room wake policy, mention limit warning, and @all/@here", () => {
  it("A2: unmentioned human message wakes only lead/coordinator when present, and 0 when absent", async () => {
    const s = await setupRoom(
      "placeholder-a2-lead",
      ["RunnerOne", "RunnerTwo", "RunnerThree", "RunnerFour"],
      { hostedRunners: true },
    );

    // No lead yet -> wakes 0 agents
    const noLead = await s.stub.postMessage({
      ...s.owner,
      ...s.base,
      body: "placeholder status update without mentions",
      idempotencyKey: "a2_no_lead_1",
    });
    expect(noLead.decision).toBe("ALLOW");
    expect(await s.recipients(noLead.event!.seq)).toEqual([]);
    expect(s.jobs).toEqual([]);
    expect(s.streams).toEqual([]);

    // Assign a coordinator/lead role to RunnerTwo -> wakes ONLY RunnerTwo
    const leadRoleId = createId("role");
    await env.DB.prepare(
      `INSERT INTO roles (id, org_id, code, name, system_role, created_at)
       VALUES (?, ?, 'lead', 'Lead Coordinator', 0, datetime('now'))`,
    )
      .bind(leadRoleId, s.org.id)
      .run();
    await env.DB.prepare(
      `INSERT INTO employee_roles (org_id, employee_id, role_id, assigned_at)
       VALUES (?, ?, ?, datetime('now'))`,
    )
      .bind(s.org.id, s.agents[1]!.id, leadRoleId)
      .run();

    const withLead = await s.stub.postMessage({
      ...s.owner,
      ...s.base,
      body: "placeholder general question for the room",
      idempotencyKey: "a2_with_lead_1",
    });
    expect(withLead.decision).toBe("ALLOW");
    expect(await s.recipients(withLead.event!.seq)).toEqual([s.agents[1]!.id]);
    expect(s.jobs).toEqual([`v7_hosted_runner:${s.agents[1]!.id}`]);
    expect(s.streams).toEqual([s.agents[1]!.id]);
  });

  it("A2: unmentioned human message referencing a task wakes only its assignee; unmentioned agent message wakes 0", async () => {
    const s = await setupRoom("placeholder-a2-task", ["WorkerA", "WorkerB", "WorkerC", "WorkerD"], {
      hostedRunners: true,
    });
    const taskId = createId("task");
    await env.DB.prepare(
      `INSERT INTO tasks (id, org_id, room_id, title, objective, state, creator_type, creator_id, assignee_id, handoff_count, human_review_required, version, created_at, updated_at)
       VALUES (?, ?, ?, 'placeholder-task', 'placeholder-obj', 'WORKING', 'human', ?, ?, 0, 0, 1, datetime('now'), datetime('now'))`,
    )
      .bind(taskId, s.org.id, s.room.id, s.owner.actorId, s.agents[2]!.id)
      .run();

    const res = await s.stub.postMessage({
      ...s.owner,
      ...s.base,
      body: `Please check progress on ${taskId}`,
      idempotencyKey: "a2_task_ref_1",
    });
    expect(res.decision).toBe("ALLOW");
    expect(await s.recipients(res.event!.seq)).toEqual([s.agents[2]!.id]);
    expect(s.jobs).toEqual([`v7_hosted_runner:${s.agents[2]!.id}`]);

    // Unmentioned employee message wakes 0
    s.jobs.length = 0;
    s.streams.length = 0;
    const empMsg = await s.stub.postMessage({
      ...s.base,
      actorType: "employee",
      actorId: s.agents[0]!.id,
      body: `Unmentioned update about ${taskId}`,
      idempotencyKey: "a2_emp_unmentioned_1",
    });
    expect(empMsg.decision).toBe("ALLOW");
    expect(await s.recipients(empMsg.event!.seq)).toEqual([]);
    expect(s.jobs).toEqual([]);
    expect(s.streams).toEqual([]);
  });

  it("A3: mentioning 12 agents saves the message, wakes first 10, and returns mention_limit warning on DO, HTTP, and MCP", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `Agent${String(i + 1).padStart(2, "0")}`);
    const s = await setupRoom("placeholder-a3-cap", names, { hostedRunners: true });
    const allMentionsText = names.map((n) => `@${n}`).join(" ");

    // 1. Direct DO check
    const doRes = await s.stub.postMessage({
      ...s.owner,
      ...s.base,
      body: `${allMentionsText} please review`,
      idempotencyKey: "a3_do_12",
    });
    expect(doRes.decision).toBe("ALLOW");
    expect(doRes.warnings).toEqual([{ code: "mention_limit", wakeLimit: 10, mentioned: 12 }]);
    const wokenDo = await s.recipients(doRes.event!.seq);
    expect(wokenDo).toHaveLength(10);
    expect(wokenDo).toEqual(
      s.agents
        .slice(0, 10)
        .map((a) => a.id)
        .sort(),
    );
    expect(s.jobs).toHaveLength(10);

    // 2. Control-plane HTTP endpoint
    const httpRes = await api(
      v7(),
      `/orgs/${s.org.id}/rooms/${s.room.id}/messages`,
      s.tok,
      "POST",
      { body: `${allMentionsText} via http` },
      { "x-idempotency-key": "a3_http_12" },
    );
    expect(httpRes.status).toBe(201);
    const httpJson = await httpRes.json<{
      event: { seq: number };
      warnings?: Array<{ code: string; wakeLimit: number; mentioned: number }>;
    }>();
    expect(httpJson.warnings).toEqual([{ code: "mention_limit", wakeLimit: 10, mentioned: 12 }]);
    expect(await s.recipients(httpJson.event.seq)).toHaveLength(10);

    // 3. MCP room_say (sender is Agent12, so 11 other unique targets -> capped at 10)
    const mcpRes = await mcp(v7(), s.agents[11]!.pat, "room_say", {
      room_id: s.room.id,
      text: `${allMentionsText} via mcp`,
      idempotency_key: "a3_mcp_12",
    });
    expect(mcpRes.status).toBe(200);
    const mcpJson = await mcpRes.json<{
      result: {
        structuredContent: {
          seq: number;
          warnings?: Array<{ code: string; wakeLimit: number; mentioned: number }>;
        };
      };
    }>();
    expect(mcpJson.result.structuredContent.warnings).toEqual([
      { code: "mention_limit", wakeLimit: 10, mentioned: 11 },
    ]);
    expect(await s.recipients(mcpJson.result.structuredContent.seq)).toHaveLength(10);
  });

  it("A4: human @here wakes only online agents, human @all wakes all (capped at 10), agent @all/@here wakes 0", async () => {
    const s = await setupRoom("placeholder-a4-here", ["BotA", "BotB", "BotC", "BotD", "BotE"], {
      hostedRunners: true,
    });
    // 3 online, 2 offline
    for (const i of [0, 1, 2]) {
      await s.stub.heartbeat({
        ...s.base,
        actorType: "employee",
        actorId: s.agents[i]!.id,
        state: "online",
      });
    }
    for (const i of [3, 4]) {
      await s.stub.heartbeat({
        ...s.base,
        actorType: "employee",
        actorId: s.agents[i]!.id,
        state: "offline",
      });
    }

    // Human @here -> only 3 online agents
    const hereRes = await s.stub.postMessage({
      ...s.owner,
      ...s.base,
      body: "@here quick check",
      idempotencyKey: "a4_human_here",
    });
    expect(hereRes.decision).toBe("ALLOW");
    expect(await s.recipients(hereRes.event!.seq)).toEqual(
      [s.agents[0]!.id, s.agents[1]!.id, s.agents[2]!.id].sort(),
    );
    expect(s.jobs.sort()).toEqual(
      [
        `v7_hosted_runner:${s.agents[0]!.id}`,
        `v7_hosted_runner:${s.agents[1]!.id}`,
        `v7_hosted_runner:${s.agents[2]!.id}`,
      ].sort(),
    );

    // Human @all -> all 5 agents (including offline)
    s.jobs.length = 0;
    s.streams.length = 0;
    const allRes = await s.stub.postMessage({
      ...s.owner,
      ...s.base,
      body: "@all everyone check in",
      idempotencyKey: "a4_human_all",
    });
    expect(allRes.decision).toBe("ALLOW");
    expect(await s.recipients(allRes.event!.seq)).toEqual(s.agents.map((a) => a.id).sort());
    expect(s.jobs).toHaveLength(5);

    // Agent @all and @here -> 0 wakes
    s.jobs.length = 0;
    s.streams.length = 0;
    for (const [key, body] of [
      ["a4_emp_all", "@all ping"],
      ["a4_emp_here", "@here ping"],
    ] as const) {
      const empRes = await s.stub.postMessage({
        ...s.base,
        actorType: "employee",
        actorId: s.agents[0]!.id,
        body,
        idempotencyKey: key,
      });
      expect(empRes.decision).toBe("ALLOW");
      expect(await s.recipients(empRes.event!.seq)).toEqual([]);
    }
    expect(s.jobs).toEqual([]);
    expect(s.streams).toEqual([]);

    // Human @all in a 12-agent room -> capped at 10 with mention_limit warning
    const bigNames = Array.from({ length: 12 }, (_, i) => `Big${String(i + 1).padStart(2, "0")}`);
    const big = await setupRoom("placeholder-a4-all-12", bigNames, { hostedRunners: true });
    const bigAll = await big.stub.postMessage({
      ...big.owner,
      ...big.base,
      body: "@all rollout notice",
      idempotencyKey: "a4_big_all",
    });
    expect(bigAll.decision).toBe("ALLOW");
    expect(bigAll.warnings).toEqual([{ code: "mention_limit", wakeLimit: 10, mentioned: 12 }]);
    expect(await big.recipients(bigAll.event!.seq)).toHaveLength(10);
  });

  it("R12-1: external bridge messages follow human wake rules when allowAgentTrigger=true and wake 0 when false", async () => {
    const s = await setupRoom("placeholder-r12-bridge", ["BridgeA", "BridgeB", "BridgeC"], {
      hostedRunners: true,
    });
    // Assign lead role to BridgeB
    const leadRoleId = createId("role");
    await env.DB.prepare(
      `INSERT INTO roles (id, org_id, code, name, system_role, created_at)
       VALUES (?, ?, 'lead', 'Lead Coordinator', 0, datetime('now'))`,
    )
      .bind(leadRoleId, s.org.id)
      .run();
    await env.DB.prepare(
      `INSERT INTO employee_roles (org_id, employee_id, role_id, assigned_at)
       VALUES (?, ?, ?, datetime('now'))`,
    )
      .bind(s.org.id, s.agents[1]!.id, leadRoleId)
      .run();

    // (a) bridge, allowAgentTrigger=true, unmentioned, room has lead -> wakes ONLY lead
    const unmentioned = await s.stub.postExternalBridgeMessage({
      ...s.base,
      bridgeId: "placeholder-bridge-1",
      platform: "slack",
      externalSender: "placeholder-user",
      employeeId: s.agents[0]!.id,
      allowAgentTrigger: true,
      body: "[slack/placeholder-user]: status update without mention",
      idempotencyKey: "r12_1_a_unmentioned",
    });
    expect(unmentioned.decision).toBe("ALLOW");
    expect(await s.recipients(unmentioned.event!.seq)).toEqual([s.agents[1]!.id]);
    expect(s.jobs).toEqual([`v7_hosted_runner:${s.agents[1]!.id}`]);
    expect(s.streams).toEqual([s.agents[1]!.id]);

    // (b) bridge @here with 2 online / 1 offline -> wakes 2
    await s.stub.heartbeat({
      ...s.base,
      actorType: "employee",
      actorId: s.agents[0]!.id,
      state: "online",
    });
    await s.stub.heartbeat({
      ...s.base,
      actorType: "employee",
      actorId: s.agents[1]!.id,
      state: "online",
    });
    await s.stub.heartbeat({
      ...s.base,
      actorType: "employee",
      actorId: s.agents[2]!.id,
      state: "offline",
    });
    s.jobs.length = 0;
    s.streams.length = 0;
    const hereBridge = await s.stub.postExternalBridgeMessage({
      ...s.base,
      bridgeId: "placeholder-bridge-1",
      platform: "slack",
      externalSender: "placeholder-user",
      employeeId: s.agents[0]!.id,
      allowAgentTrigger: true,
      body: "[slack/placeholder-user]: @here check in",
      idempotencyKey: "r12_1_b_here",
    });
    expect(hereBridge.decision).toBe("ALLOW");
    expect(await s.recipients(hereBridge.event!.seq)).toEqual(
      [s.agents[0]!.id, s.agents[1]!.id].sort(),
    );
    expect(s.jobs.sort()).toEqual(
      [`v7_hosted_runner:${s.agents[0]!.id}`, `v7_hosted_runner:${s.agents[1]!.id}`].sort(),
    );

    // (c) allowAgentTrigger=false -> wakes 0 (both unmentioned and @here)
    s.jobs.length = 0;
    s.streams.length = 0;
    for (const [key, text] of [
      ["r12_1_c_unmentioned", "[slack/placeholder-user]: quiet note"],
      ["r12_1_c_here", "[slack/placeholder-user]: @here quiet note"],
    ] as const) {
      const noTrigger = await s.stub.postExternalBridgeMessage({
        ...s.base,
        bridgeId: "placeholder-bridge-1",
        platform: "slack",
        externalSender: "placeholder-user",
        employeeId: s.agents[0]!.id,
        allowAgentTrigger: false,
        body: text,
        idempotencyKey: key,
      });
      expect(noTrigger.decision).toBe("ALLOW");
      expect(await s.recipients(noTrigger.event!.seq)).toEqual([]);
    }
    expect(s.jobs).toEqual([]);
    expect(s.streams).toEqual([]);
  });

  it("R12-3: @here wakes online and idle agents while excluding overloaded and offline", async () => {
    const s = await setupRoom(
      "placeholder-r12-here-idle",
      ["OnlineBot", "IdleBot", "OverloadedBot", "OfflineBot"],
      { hostedRunners: true },
    );
    await s.stub.heartbeat({
      ...s.base,
      actorType: "employee",
      actorId: s.agents[0]!.id,
      state: "online",
    });
    await s.stub.heartbeat({
      ...s.base,
      actorType: "employee",
      actorId: s.agents[1]!.id,
      state: "idle",
    });
    await s.stub.heartbeat({
      ...s.base,
      actorType: "employee",
      actorId: s.agents[2]!.id,
      state: "overloaded",
    });
    await s.stub.heartbeat({
      ...s.base,
      actorType: "employee",
      actorId: s.agents[3]!.id,
      state: "offline",
    });

    const res = await s.stub.postMessage({
      ...s.owner,
      ...s.base,
      body: "@here status check",
      idempotencyKey: "r12_3_here_idle",
    });
    expect(res.decision).toBe("ALLOW");
    expect(await s.recipients(res.event!.seq)).toEqual([s.agents[0]!.id, s.agents[1]!.id].sort());
    expect(s.jobs.sort()).toEqual(
      [`v7_hosted_runner:${s.agents[0]!.id}`, `v7_hosted_runner:${s.agents[1]!.id}`].sort(),
    );
  });
});
