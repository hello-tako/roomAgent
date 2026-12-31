import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { provisionLocalCompany } from "../src/product-fixture";
import { taskStub } from "./helpers";

// V14 D3 piece 3: task_review MCP tool feeding the TaskDO review gate (KUMIRO_V14_TASK_REVIEW).

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function withEnv(overrides: Record<string, unknown>): Env {
  const descriptors: PropertyDescriptorMap = {};
  for (const [k, value] of Object.entries(overrides)) {
    descriptors[k] = { value, enumerable: true, configurable: true };
  }
  return Object.create(env, descriptors) as Env;
}

interface RpcResponse {
  result?: {
    isError?: boolean;
    tools?: Array<{ name: string }>;
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
}

async function rpc(
  e: Env,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<RpcResponse> {
  const res = await worker.fetch(
    new Request("https://example.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    e,
    ctx,
  );
  return (await res.json()) as RpcResponse;
}

async function call(
  e: Env,
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<Record<string, unknown>> {
  return (
    (await rpc(e, "tools/call", { name, arguments: args }, headers)).result?.structuredContent ?? {}
  );
}

const BASE_SCOPES = ["room.read", "room.message.send", "task.read", "task.accept"];

async function joinAs(
  e: Env,
  orgId: string,
  humanToken: string,
  employee: { id: string; display_name: string },
  scopes: string[],
  tag: string,
): Promise<Record<string, string>> {
  const res = await worker.fetch(
    new Request(`https://example.test/orgs/${orgId}/employees/${employee.id}/join-codes`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${humanToken}`,
        "content-type": "application/json",
        "x-idempotency-key": `d3_review_join_${tag}`,
      },
      body: JSON.stringify({ scopes, ttl_seconds: 600 }),
    }),
    e,
    ctx,
  );
  expect(res.status).toBe(201);
  const { code } = (await res.json()) as { code: string };
  const joined = await call(
    e,
    "room_join",
    {
      join_code: code,
      display_name: employee.display_name,
      client: { name: "vitest", version: "1" },
    },
    {},
  );
  expect(typeof joined.bearer).toBe("string");
  return {
    authorization: `Bearer ${String(joined.bearer)}`,
    "x-employee-id": String(joined.employee_id),
  };
}

async function enableReviewGateInTaskDO(orgId: string, required: string): Promise<void> {
  await runInDurableObject(taskStub(orgId), async (instance) => {
    const holder = instance as unknown as { env: Record<string, unknown> };
    holder.env = {
      ...holder.env,
      KUMIRO_V14_TASK_REVIEW: "1",
      KUMIRO_V14_TASK_REVIEW_REQUIRED: required,
    };
  });
}

function humanApprove(orgId: string, humanId: string, taskId: string, key: string) {
  return taskStub(orgId).execute({
    orgId,
    actorType: "human",
    actorId: humanId,
    idempotencyKey: key,
    command: "approve",
    taskId,
    assigneeId: null,
    title: null,
    objective: null,
    roomId: null,
    dependsOn: [],
  });
}

describe("V14 D3 task_review MCP tool (KUMIRO_V14_TASK_REVIEW)", () => {
  it("is neither listed nor callable while the flag is off", async () => {
    const fixture = await provisionLocalCompany(env);
    const orgId = fixture.organization.id;
    const qa = fixture.employees.find((e) => e.role === "qa")!;
    const off = withEnv({});
    const headers = await joinAs(
      off,
      orgId,
      fixture.human.token,
      qa,
      [...BASE_SCOPES, "artifact.read", "artifact.review"],
      "off_qa",
    );
    const list = await rpc(off, "tools/list", {}, headers);
    expect((list.result?.tools ?? []).map((t) => t.name)).not.toContain("task_review");
    const attempt = await rpc(
      off,
      "tools/call",
      { name: "task_review", arguments: { task_id: "task_x", verdict: "approve" } },
      headers,
    );
    expect(attempt.result?.structuredContent?.approvals).toBeUndefined();
    expect(attempt.error !== undefined || attempt.result?.isError === true).toBe(true);
  });

  it("records distinct reviewer verdicts that the review gate counts", async () => {
    const fixture = await provisionLocalCompany(env);
    const orgId = fixture.organization.id;
    const roomId = fixture.rooms[0]!.id;
    const byRole = (role: string) => fixture.employees.find((e) => e.role === role)!;
    const on = withEnv({ KUMIRO_V14_TASK_REVIEW: "1" });
    await enableReviewGateInTaskDO(orgId, "1");

    const reviewScopes = [...BASE_SCOPES, "artifact.read", "artifact.review"];
    const manager = await joinAs(
      on,
      orgId,
      fixture.human.token,
      byRole("manager"),
      [...reviewScopes, "task.create"],
      "mgr",
    );
    const qa = await joinAs(on, orgId, fixture.human.token, byRole("qa"), reviewScopes, "qa");
    const worker1 = await joinAs(
      on,
      orgId,
      fixture.human.token,
      byRole("employee"),
      BASE_SCOPES,
      "emp",
    );

    const listed = await rpc(on, "tools/list", {}, qa);
    expect((listed.result?.tools ?? []).map((t) => t.name)).toContain("task_review");

    const created = await call(
      on,
      "task_create",
      {
        room_id: roomId,
        title: "Review gate target",
        objective: "Ship a reviewed change",
        idempotency_key: "d3_review_create",
      },
      manager,
    );
    const taskId = String(created.task_id);
    expect(taskId.startsWith("task_")).toBe(true);

    // The QA agent does the work, so it becomes the assignee.
    expect(
      (await call(on, "task_claim", { task_id: taskId, idempotency_key: "d3_review_claim" }, qa))
        .state,
    ).toBe("DELIVERED");
    for (const transition of ["ack", "start", "submit"]) {
      const moved = await call(
        on,
        "task_update",
        { task_id: taskId, transition, idempotency_key: `d3_review_${transition}` },
        qa,
      );
      expect(moved.code).toBeUndefined();
    }

    expect(
      await call(on, "task_review", { task_id: "not-a-task", verdict: "approve" }, manager),
    ).toMatchObject({ code: "VALIDATION" });
    expect(
      await call(
        on,
        "task_review",
        { task_id: `task_${"0".repeat(32)}`, verdict: "approve" },
        manager,
      ),
    ).toMatchObject({ code: "NOT_FOUND" });

    // No artifact.review permission on the employee role.
    expect(
      await call(on, "task_review", { task_id: taskId, verdict: "approve" }, worker1),
    ).toMatchObject({ code: "FORBIDDEN", required_permissions: ["artifact.review"] });
    // The assignee cannot review its own task.
    expect(
      await call(on, "task_review", { task_id: taskId, verdict: "approve" }, qa),
    ).toMatchObject({ code: "SELF_APPROVAL", reason: "NO_SELF_APPROVAL" });

    const humanId = fixture.human.user_id;
    expect(await humanApprove(orgId, humanId, taskId, "d3_review_appr_1")).toMatchObject({
      decision: "DENY",
      reason: "NEEDS_APPROVAL",
    });

    expect(
      await call(on, "task_review", { task_id: taskId, verdict: "request_changes" }, manager),
    ).toMatchObject({ task_id: taskId, room_id: roomId, verdict: "request_changes", approvals: 0 });
    expect(await humanApprove(orgId, humanId, taskId, "d3_review_appr_2")).toMatchObject({
      decision: "DENY",
      reason: "CHANGES_REQUESTED",
    });

    // The latest verdict per reviewer wins.
    expect(
      await call(on, "task_review", { task_id: taskId, verdict: "approve" }, manager),
    ).toMatchObject({ verdict: "approve", approvals: 1 });
    expect(await humanApprove(orgId, humanId, taskId, "d3_review_appr_3")).toMatchObject({
      decision: "ALLOW",
      state: "APPROVED",
    });
  });
});
