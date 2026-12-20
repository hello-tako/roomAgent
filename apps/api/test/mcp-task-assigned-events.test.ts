import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isMcpWakeEventType } from "@ai-company/room";
import { provisionLocalCompany } from "../src/product-fixture";

interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
}

interface McpEvent {
  type: string;
  seq: number;
  data: Record<string, unknown>;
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

async function joinEmployee(
  orgId: string,
  humanHeaders: Record<string, string>,
  employee: { id: string; display_name: string },
  tag: string,
) {
  const joinRes = await SELF.fetch(
    `https://example.test/orgs/${orgId}/employees/${employee.id}/join-codes`,
    {
      method: "POST",
      headers: {
        ...humanHeaders,
        "content-type": "application/json",
        "x-idempotency-key": `v22_join_${tag}_01`,
      },
      body: JSON.stringify({
        scopes: [
          "room.read",
          "room.message.send",
          "task.read",
          "task.accept",
          "task.create",
          "artifact.read",
        ],
        ttl_seconds: 600,
      }),
    },
  );
  expect(joinRes.status).toBe(201);
  const { code } = (await joinRes.json()) as { code: string };
  const joinedRpc = await mcpCall(
    "room_join",
    {
      join_code: code,
      display_name: employee.display_name,
      skills: ["ts"],
      client: { name: "roomagent-bridge-test", version: "1.0.0" },
    },
    {},
  );
  expect(joinedRpc.json.result?.isError).toBeUndefined();
  const joined = joinedRpc.json.result?.structuredContent ?? {};
  return {
    employeeId: String(joined.employee_id),
    roomId: (joined.room_ids as string[])[0]!,
    headers: {
      authorization: "Bearer " + String(joined.bearer),
      "x-employee-id": String(joined.employee_id),
    },
  };
}

describe("V2.2 room_wait task.assigned, cancel, and artifact.merged events", () => {
  it("keeps the native system-event wake contract explicit", () => {
    expect(
      [
        "task.created",
        "task.assigned",
        "task.updated",
        "review.requested",
        "lease.expiring",
        "approval.requested",
      ].every(isMcpWakeEventType),
    ).toBe(true);
    expect(isMcpWakeEventType("room.internal.note")).toBe(false);
  });

  it("delivers task.assigned, task.updated(CANCELLED), and artifact.merged to the assignee via room_wait", async () => {
    const fixture = await provisionLocalCompany(env);
    const orgId = fixture.organization.id;
    const humanHeaders = { authorization: "Bearer " + fixture.human.token };

    const worker = fixture.employees.find((e) => e.role === "employee");
    const manager = fixture.employees.find((e) => e.role === "manager");
    expect(worker).toBeDefined();
    expect(manager).toBeDefined();

    const workerSession = await joinEmployee(orgId, humanHeaders, worker!, "worker");
    const managerSession = await joinEmployee(orgId, humanHeaders, manager!, "mgr");
    const roomId = workerSession.roomId;

    // Baseline seq
    const initWait = await mcpCall(
      "room_wait",
      { room_id: roomId, since_seq: 0, timeout_ms: 1000, only_relevant: true },
      workerSession.headers,
    );
    const seq0 = Number(initWait.json.result?.structuredContent?.next_seq ?? 0);

    // Human creates a task in the room and assigns it to worker
    const createRes = await SELF.fetch(`https://example.test/orgs/${orgId}/tasks`, {
      method: "POST",
      headers: {
        ...humanHeaders,
        "content-type": "application/json",
        "x-idempotency-key": "v22_task_create_01",
      },
      body: JSON.stringify({
        title: "Bridge task alpha",
        objective: "Implement widget under src/alpha/**",
        room_id: roomId,
        assignee_id: null,
        depends_on: [],
        completion_policy: null,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { task_id: string };

    const assignRes = await SELF.fetch(
      `https://example.test/orgs/${orgId}/tasks/${created.task_id}/commands`,
      {
        method: "POST",
        headers: {
          ...humanHeaders,
          "content-type": "application/json",
          "x-idempotency-key": "v22_task_assign_01",
        },
        body: JSON.stringify({
          command: "assign",
          assignee_id: workerSession.employeeId,
        }),
      },
    );
    expect(assignRes.status).toBe(201);

    // Worker receives task.assigned via room_wait(only_relevant: true)
    const afterAssign = await mcpCall(
      "room_wait",
      { room_id: roomId, since_seq: seq0, timeout_ms: 1000, only_relevant: true },
      workerSession.headers,
    );
    expect(afterAssign.json.result?.isError).toBeUndefined();
    const assignedEvents = (afterAssign.json.result?.structuredContent?.events ?? []) as McpEvent[];
    const assignedEv = assignedEvents.find(
      (ev) => ev.type === "task.assigned" && ev.data.task_id === created.task_id,
    );
    expect(assignedEv).toBeDefined();
    expect(assignedEv?.data.assignee_id).toBe(workerSession.employeeId);
    expect(assignedEv?.data.state).toBe("QUEUED");

    // Manager (not the assignee) does not receive worker's task.assigned when only_relevant=true
    const mgrWait = await mcpCall(
      "room_wait",
      { room_id: roomId, since_seq: seq0, timeout_ms: 1000, only_relevant: true },
      managerSession.headers,
    );
    const mgrEvents = (mgrWait.json.result?.structuredContent?.events ?? []) as McpEvent[];
    expect(mgrEvents.some((ev) => ev.type === "task.assigned")).toBe(false);

    const seq1 = Number(afterAssign.json.result?.structuredContent?.next_seq ?? seq0);

    // Emit artifact.merged system event on RoomDO for this task
    await env.ROOM.getByName(`room:${orgId}:${roomId}`).emitSystemEvent({
      orgId,
      roomId,
      type: "artifact.merged",
      data: {
        artifact_id: "art_" + "a".repeat(32),
        task_id: created.task_id,
        pr_number: 42,
        head_sha: "b".repeat(40),
        source: "console",
      },
    });

    // Human cancels the task
    const cancelRes = await SELF.fetch(
      `https://example.test/orgs/${orgId}/tasks/${created.task_id}/commands`,
      {
        method: "POST",
        headers: {
          ...humanHeaders,
          "content-type": "application/json",
          "x-idempotency-key": "v22_task_cancel_01",
        },
        body: JSON.stringify({ command: "cancel", assignee_id: null }),
      },
    );
    expect(cancelRes.status).toBe(201);

    const afterEvents = await mcpCall(
      "room_wait",
      { room_id: roomId, since_seq: seq1, timeout_ms: 1000, only_relevant: true },
      workerSession.headers,
    );
    expect(afterEvents.json.result?.isError).toBeUndefined();
    const laterEvents = (afterEvents.json.result?.structuredContent?.events ?? []) as McpEvent[];
    expect(
      laterEvents.some(
        (ev) => ev.type === "artifact.merged" && ev.data.task_id === created.task_id,
      ),
    ).toBe(true);
    expect(
      laterEvents.some(
        (ev) =>
          ev.type === "task.updated" &&
          ev.data.task_id === created.task_id &&
          ev.data.state === "CANCELLED",
      ),
    ).toBe(true);
  });
});
