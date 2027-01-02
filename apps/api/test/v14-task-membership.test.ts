import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { TaskCommand } from "@ai-company/task";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateGatewayToken, randomHex } from "../src/gateway-auth";
import worker from "../src/index";
import { roomStub, taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

const SHADOW = "task.membership_shadow_deny";
const CONTENT = "membership-canary-content";
const MCP_DENIED = {
  code: "FORBIDDEN",
  message: "Task operation is forbidden.",
  reason: "NOT_MEMBER",
};

const warnings = () => vi.spyOn(console, "warn").mockImplementation(() => {});
const shadowLogs = (warn: ReturnType<typeof warnings>) =>
  warn.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.includes(SHADOW))
    .map((line) => JSON.parse(line) as Record<string, unknown>);

// The worker and TaskDO both read the same var in production; set it on both here.
async function setup(enforce: boolean) {
  const fx = await fixtureWithSession();
  const { orgId, fixture, emp } = fx;
  const flag = { KUMIRO_V14_TASK_MEMBERSHIP: enforce ? "1" : undefined };
  await runInDurableObject(taskStub(orgId), (instance) => {
    const holder = instance as unknown as { env: Record<string, unknown> };
    holder.env = { ...holder.env, ...flag };
  });
  const workerEnv = { ...env, ...flag };
  const owner = fixture.human.user_id;

  const send = async (path: string, headers: Record<string, string>, body: unknown) => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request("https://example.test" + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
      workerEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const { body } = await send(
      "/mcp",
      { ...fx.agentHeaders, accept: "application/json, text/event-stream" },
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    );
    return (body.result as { structuredContent: Record<string, unknown> }).structuredContent;
  };

  const pat = await generateGatewayToken("bot_pat");
  await env.DB.prepare(
    `INSERT INTO gateway_tokens (id, org_id, actor_type, actor_id, token_kind, name, token_hash,
       token_prefix, scopes_json, created_by_user_id, created_at)
     VALUES (?, ?, 'employee', ?, 'bot_pat', 'membership', ?, ?, ?, ?, ?)`,
  )
    .bind(
      `tok_${randomHex(16)}`,
      orgId,
      emp.id,
      pat.hash,
      pat.prefix,
      JSON.stringify(["task.accept", "task.create", "task.read"]),
      owner,
      new Date().toISOString(),
    )
    .run();
  const rest = (path: string, body: unknown) =>
    send(path, { authorization: `Bearer ${pat.raw}` }, body);

  const human = async (command: TaskCommand["command"], fields: Partial<TaskCommand>) => {
    const result = await taskStub(orgId).execute({
      orgId,
      actorType: "human",
      actorId: owner,
      idempotencyKey: `human_${randomHex(12)}`,
      command,
      taskId: null,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
      ...fields,
    });
    expect(result, command).toMatchObject({ decision: "ALLOW" });
    return result;
  };

  return { ...fx, mcp, rest, human };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

const colleagueIn = (f: Fixture, roomId: string) =>
  f.fixture.rooms.find((room) => room.id === roomId)!.member_ids.find((id) => id !== f.emp.id)!;

const createArgs = (roomId: string, key: string) => ({
  room_id: roomId,
  title: CONTENT,
  objective: CONTENT,
  idempotency_key: key,
});

// The agent is a member of rooms[0] only. Two of its tasks sit in a room it may no
// longer act in, each in a state where the next command is otherwise valid.
async function neverJoined(f: Fixture) {
  const roomId = f.fixture.rooms[1]!.id;
  const tasks: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const { taskId } = await f.human("create", { roomId, title: CONTENT, objective: CONTENT });
    await f.human("assign", { taskId, assigneeId: f.emp.id });
    await f.human("deliver", { taskId });
    tasks.push(taskId!);
  }
  return { roomId, tasks, replayKey: null };
}

async function removed(f: Fixture) {
  const roomId = f.roomId;
  const tasks: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const created = await f.mcp("task_create", createArgs(roomId, `member_create_${i}`));
    expect(created).toMatchObject({ state: "CREATED" });
    const taskId = String(created.task_id);
    expect(
      await f.mcp("task_claim", { task_id: taskId, idempotency_key: `member_claim_${i}` }),
    ).toMatchObject({ state: "DELIVERED" });
    tasks.push(taskId);
  }
  expect(
    await roomStub(f.orgId, roomId).leave({
      orgId: f.orgId,
      roomId,
      actorType: "human",
      actorId: f.fixture.human.user_id,
      employeeId: f.emp.id,
    }),
  ).toMatchObject({ decision: "ALLOW" });
  expect(await f.mcp("task_list", { room_id: roomId })).toMatchObject({ code: "FORBIDDEN" });
  return { roomId, tasks, replayKey: "member_create_0" };
}

// Task rows (TaskDO and D1), staged events and the room log.
async function snapshot(orgId: string, roomId: string) {
  const local = await runInDurableObject(taskStub(orgId), (_, state) =>
    [
      "SELECT * FROM tasks ORDER BY id",
      "SELECT * FROM task_dependencies ORDER BY task_id, depends_on",
      "SELECT actor_id, idempotency_key FROM task_commands ORDER BY actor_id, idempotency_key",
      "SELECT event_id FROM event_outbox ORDER BY event_id",
    ].map((query) => state.storage.sql.exec(query).toArray()),
  );
  const projected = await env.DB.batch([
    env.DB.prepare("SELECT * FROM tasks WHERE org_id = ? ORDER BY id").bind(orgId),
    env.DB.prepare(
      "SELECT * FROM task_dependencies WHERE org_id = ? ORDER BY task_id, depends_on",
    ).bind(orgId),
  ]);
  const roomEvents = await runInDurableObject(roomStub(orgId, roomId), (_, state) =>
    state.storage.sql.exec("SELECT seq, type FROM events ORDER BY seq").toArray(),
  );
  return { local, projected: projected.map((result) => result.results), roomEvents };
}

// Every guarded entry point, each paired with the TaskDO command it runs.
function attempts(f: Fixture, target: Awaited<ReturnType<typeof removed | typeof neverJoined>>) {
  const { roomId, tasks, replayKey } = target;
  const [first, second] = tasks as [string, string];
  return {
    create: () => f.mcp("task_create", createArgs(roomId, "outsider_create")),
    update: () =>
      f.mcp("task_update", {
        task_id: first,
        transition: "ack",
        note: CONTENT,
        idempotency_key: "outsider_update",
      }),
    handoff: () =>
      f.mcp("task_handoff", {
        task_id: first,
        to_employee_id: colleagueIn(f, roomId),
        reason: CONTENT,
        idempotency_key: "outsider_handoff",
      }),
    restCommand: () => f.rest(`/v1/tasks/${second}/commands`, { command: "ack" }),
    restCreate: () => f.rest("/v1/tasks", { room_id: roomId, title: CONTENT, objective: CONTENT }),
    replay: replayKey ? () => f.mcp("task_create", createArgs(roomId, replayKey)) : null,
  };
}

describe("TaskDO room membership (KUMIRO_V14_TASK_MEMBERSHIP)", () => {
  afterEach(() => vi.restoreAllMocks());

  describe.each([
    ["an agent that never joined the room", neverJoined],
    ["an agent removed from the room", removed],
  ])("%s", (_, arrange) => {
    it("is refused with NOT_MEMBER when enforced, changing no row and no room event", async () => {
      const warn = warnings();
      const f = await setup(true);
      const target = await arrange(f);
      const run = attempts(f, target);
      const before = await snapshot(f.orgId, target.roomId);

      expect(await run.create()).toEqual(MCP_DENIED);
      expect(await run.update()).toEqual(MCP_DENIED);
      expect(await run.handoff()).toEqual(MCP_DENIED);
      for (const call of [run.restCommand, run.restCreate]) {
        expect(await call()).toMatchObject({
          status: 403,
          body: { error: { code: "NOT_MEMBER" } },
        });
      }
      if (run.replay) expect(await run.replay()).toEqual(MCP_DENIED);

      expect(await snapshot(f.orgId, target.roomId)).toEqual(before);
      expect(shadowLogs(warn)).toEqual([]);
    });

    it("keeps today's results in shadow mode and logs each violation once, ids only", async () => {
      const warn = warnings();
      const f = await setup(false);
      const target = await arrange(f);
      const run = attempts(f, target);
      const [first, second] = target.tasks;
      expect(shadowLogs(warn)).toEqual([]);

      const logged = async <T>(command: string, taskId: string | null, call: () => Promise<T>) => {
        const seen = shadowLogs(warn).length;
        const result = await call();
        expect(shadowLogs(warn).slice(seen), command).toEqual([
          {
            event: SHADOW,
            org_id: f.orgId,
            room_id: target.roomId,
            task_id: taskId,
            actor_id: f.emp.id,
            command,
          },
        ]);
        return result;
      };

      expect(await logged("create", null, run.create)).toMatchObject({ state: "CREATED" });
      expect(await logged("ack", first!, run.update)).toMatchObject({ state: "ACKNOWLEDGED" });
      expect(await logged("assign", first!, run.handoff)).toMatchObject({ state: "QUEUED" });
      expect(await logged("ack", second!, run.restCommand)).toMatchObject({
        status: 200,
        body: { state: "ACKNOWLEDGED" },
      });
      expect(await logged("create", null, run.restCreate)).toMatchObject({ status: 201 });
      if (run.replay) {
        expect(await logged("create", null, run.replay)).toMatchObject({
          task_id: first,
          duplicate: true,
        });
      }
      expect(JSON.stringify(shadowLogs(warn))).not.toContain(CONTENT);
    });
  });

  it("does not change what members and humans can do when enforced", async () => {
    const warn = warnings();
    const f = await setup(true);
    const created = await f.mcp("task_create", createArgs(f.roomId, "member_create"));
    expect(created).toMatchObject({ state: "CREATED" });
    const task_id = String(created.task_id);
    expect(await f.mcp("task_claim", { task_id, idempotency_key: "member_claim" })).toMatchObject({
      state: "DELIVERED",
    });
    expect(
      await f.mcp("task_update", { task_id, transition: "ack", idempotency_key: "member_ack" }),
    ).toMatchObject({ state: "ACKNOWLEDGED" });
    expect(await f.rest(`/v1/tasks/${task_id}/commands`, { command: "start" })).toMatchObject({
      status: 200,
      body: { state: "WORKING" },
    });
    expect(
      await f.mcp("task_handoff", {
        task_id,
        to_employee_id: colleagueIn(f, f.roomId),
        reason: "Handing over",
        idempotency_key: "member_handoff",
      }),
    ).toMatchObject({ state: "QUEUED" });
    // The human owner holds no employee membership in either room.
    const { taskId } = await f.human("create", {
      roomId: f.fixture.rooms[1]!.id,
      title: "Human task",
      objective: "Human task",
    });
    await f.human("cancel", { taskId });
    expect(shadowLogs(warn)).toEqual([]);
  });

  it("keeps typed plan tasks closed to removed members while in shadow mode", async () => {
    const warn = warnings();
    const f = await setup(false);
    const plan = await f.mcp("task_plan", {
      room_id: f.roomId,
      idempotency_key: "typed_plan_0",
      tasks: [
        {
          key: "build",
          title: "Build",
          objective: "Build",
          depends_on: [],
          suggested_paths: [],
          work_kind: "coding",
        },
      ],
    });
    const task_id = (plan.tasks as Array<{ id: string }>)[0]!.id;
    expect(await f.mcp("task_claim", { task_id, idempotency_key: "typed_claim" })).toMatchObject({
      state: "DELIVERED",
    });
    await roomStub(f.orgId, f.roomId).leave({
      orgId: f.orgId,
      roomId: f.roomId,
      actorType: "human",
      actorId: f.fixture.human.user_id,
      employeeId: f.emp.id,
    });

    const refused = await f.mcp("task_update", {
      task_id,
      transition: "ack",
      idempotency_key: "typed_ack",
    });
    expect(refused).toEqual({ code: "FORBIDDEN", message: "Task operation is forbidden." });
    expect(shadowLogs(warn)).toEqual([]);
  });
});
