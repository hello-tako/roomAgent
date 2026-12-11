import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { provisionLocalCompany } from "../src/product-fixture";

interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
}

async function mcpCall(
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<{ status: number; json: RpcResponse }> {
  const response = await SELF.fetch("https://example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return { status: response.status, json: (await response.json()) as RpcResponse };
}

import type { TaskCommand } from "@ai-company/task";
import { taskStub } from "./helpers";
async function fixtureWithSession() {
  const fixture = await provisionLocalCompany(env);
  const orgId = fixture.organization.id;
  const roomId = fixture.rooms[0]!.id;
  const emp = fixture.employees.find(
    (candidate) =>
      fixture.rooms[0]!.member_ids.includes(candidate.id) &&
      !fixture.rooms[1]!.member_ids.includes(candidate.id),
  )!;
  const humanHeaders = { authorization: "Bearer " + fixture.human.token };

  const empDetailRes = await SELF.fetch(`https://example.test/orgs/${orgId}/employees/${emp.id}`, {
    headers: humanHeaders,
  });
  const empDetail = (await empDetailRes.json()) as { permissions: string[] };
  const scopes = [
    "room.read",
    "room.message.send",
    "task.read",
    "task.accept",
    "task.create",
  ].filter((s) => empDetail.permissions.includes(s));

  const joinRes = await SELF.fetch(
    `https://example.test/orgs/${orgId}/employees/${emp.id}/join-codes`,
    {
      method: "POST",
      headers: {
        ...humanHeaders,
        "content-type": "application/json",
        "x-idempotency-key": "m4_leases_join_01",
      },
      body: JSON.stringify({ scopes, ttl_seconds: 600 }),
    },
  );
  expect(joinRes.status).toBe(201);
  const { code } = (await joinRes.json()) as { code: string };

  const joinedRpc = await mcpCall(
    "room_join",
    {
      join_code: code,
      display_name: emp.display_name,
      client: { name: "vitest", version: "1.0.0" },
    },
    {},
  );
  const joined = joinedRpc.json.result?.structuredContent ?? {};
  const agentHeaders = {
    authorization: "Bearer " + String(joined.bearer),
    "x-employee-id": String(joined.employee_id),
  };

  return {
    fixture,
    orgId,
    roomId,
    emp,
    agentHeaders,
    humanHeaders,
    call: async (name: string, args: Record<string, unknown>) =>
      (await mcpCall(name, args, agentHeaders)).json.result?.structuredContent ?? {},
  };
}
const n = (key: string, ...depends_on: string[]) => ({
  key,
  title: key,
  objective: "Implement",
  depends_on,
  suggested_paths: [],
});
describe("task plan protocol", () => {
  it("creates an atomic idempotent diamond, blocks claims, unlocks children, scopes graph and reports failed parents", async () => {
    const { fixture, orgId, roomId, emp, humanHeaders, call } = await fixtureWithSession();
    const args = {
      room_id: roomId,
      idempotency_key: "dag_compile_diamond",
      tasks: [n("d", "b", "c"), n("b", "a"), n("a"), n("c", "a")],
    };
    const plan = await call("task_plan", args);
    expect(plan).toHaveProperty("tasks");
    expect(await call("task_plan", args)).toEqual(plan);
    const nodes = Object.fromEntries(
      (plan.tasks as Array<{ id: string; key: string }>).map((n) => [n.key, n.id]),
    );
    const list = async (ready = false) =>
      (await call("task_list", { room_id: roomId, ready, limit: 50 })).tasks as Array<{
        task_id: string;
        state: string;
        blocked_by: string[];
      }>;
    expect((await list(true)).map((x) => x.task_id)).toEqual([nodes.a]);
    expect((await list()).find((x) => x.task_id === nodes.b)?.blocked_by).toEqual([nodes.a]);
    expect(
      await call("task_claim", { task_id: nodes.b, idempotency_key: "early_claim_b" }),
    ).toMatchObject({ reason: "DEPENDENCY_PENDING", blocked_by: [nodes.a] });
    const url = (id: string) => `https://example.test/orgs/${orgId}/tasks/${id}`;
    const graph = await SELF.fetch(url(nodes.a!) + "/graph", { headers: humanHeaders });
    expect(graph.status).toBe(200);
    const g = (await graph.json()) as { nodes: unknown[]; edges: unknown[] };
    expect(g.nodes).toHaveLength(4);
    expect(g.edges).toHaveLength(4);
    expect((await SELF.fetch(url(nodes.a!) + "/graph")).status).toBe(401);
    const op = async (id: string, command: TaskCommand["command"], human: boolean) =>
      taskStub(orgId).execute({
        orgId,
        actorType: human ? "human" : "employee",
        actorId: human ? fixture.human.user_id : emp.id,
        taskId: id,
        command,
        roomId,
        assigneeId: null,
        title: null,
        objective: null,
        dependsOn: [],
        idempotencyKey: id.slice(-12) + "_" + command,
      });
    const complete = async (id: string) => {
      expect(
        await call("task_claim", { task_id: id, idempotency_key: "claim_" + id }),
      ).toHaveProperty("state", "DELIVERED");
      for (const command of ["ack", "start", "submit", "approve", "complete"] as const)
        expect(
          (await op(id, command, command === "approve" || command === "complete")).decision,
          command,
        ).toBe("ALLOW");
    };
    await complete(nodes.a!);
    expect((await list(true)).map((n) => n.task_id).sort()).toEqual([nodes.b, nodes.c].sort());
    await complete(nodes.b!);
    expect((await list()).find((n) => n.task_id === nodes.d)?.blocked_by).toEqual([nodes.c]);
    await complete(nodes.c!);
    expect((await list(true)).map((n) => n.task_id)).toEqual([nodes.d]);
    const bad = await call("task_plan", {
      ...args,
      idempotency_key: "dag_upstream_failure",
      tasks: [n("first"), n("second", "first"), n("third", "second")],
    });
    const chain = (bad.tasks as Array<{ id: string }>).map((n) => n.id);
    expect((await op(chain[0]!, "cancel", true)).decision).toBe("ALLOW");
    expect((await list()).find((n) => n.task_id === chain[1])).toMatchObject({
      state: "BLOCKED",
      pause_reason: "UPSTREAM_FAILED",
    });
    const post = async (id: string, action: string, key: string) =>
      SELF.fetch(url(id) + "/" + action, {
        method: "POST",
        headers: { ...humanHeaders, "x-idempotency-key": key },
      });
    const unblock = await post(chain[1]!, "unblock", "approve_unblock_1");
    expect(unblock.status).toBe(200);
    expect((await list(true)).map((n) => n.task_id)).toContain(chain[1]);
    const cancel = await post(chain[1]!, "cancel-subtree", "cancel_subtree_1");
    expect(cancel.status).toBe(200);
    const result = await cancel.json();
    expect(await (await post(chain[1]!, "cancel-subtree", "cancel_subtree_1")).json()).toEqual(
      result,
    );
    expect((await list()).find((n) => n.task_id === chain[2])?.state).toBe("CANCELLED");
  });
  it("rejects invalid DAGs and nonmember plans without partial tasks", async () => {
    const { fixture, roomId, call } = await fixtureWithSession();
    const base = { room_id: roomId, idempotency_key: "reject_dag_key" };
    expect(await call("task_plan", { ...base, tasks: [n("a", "b"), n("b", "a")] })).toMatchObject({
      reason: "DAG_CYCLE",
      keys: ["a", "b"],
    });
    expect(await call("task_plan", { ...base, tasks: [n("a", "missing")] })).toMatchObject({
      reason: "DAG_INVALID",
    });
    expect(
      await call("task_plan", { ...base, room_id: fixture.rooms[1]!.id, tasks: [n("a")] }),
    ).toMatchObject({ reason: "NOT_MEMBER" });
    expect((await call("task_list", { room_id: roomId })).tasks).toHaveLength(0);
  });
});
