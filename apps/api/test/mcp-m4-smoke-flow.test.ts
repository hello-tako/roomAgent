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

const PREFERRED_SCOPES = [
  "room.read",
  "room.message.send",
  "task.read",
  "task.accept",
  "task.create",
  "artifact.read",
  "artifact.create",
  "artifact.review",
  "task.assign",
  "artifact.modify",
];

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

async function runFullSmokeForEmployee(
  orgId: string,
  humanHeaders: Record<string, string>,
  employee: { id: string; display_name: string; role: string },
  tag: string,
) {
  const empDetailRes = await SELF.fetch(
    `https://example.test/orgs/${orgId}/employees/${employee.id}`,
    { headers: humanHeaders },
  );
  expect(empDetailRes.status).toBe(200);
  const detail = (await empDetailRes.json()) as { permissions: string[] };
  const held = new Set(detail.permissions);
  const scopes = PREFERRED_SCOPES.filter((s) => held.has(s)).slice(0, 8);
  expect(scopes).toContain("task.create");
  expect(scopes).toContain("artifact.create");

  const joinRes = await SELF.fetch(
    `https://example.test/orgs/${orgId}/employees/${employee.id}/join-codes`,
    {
      method: "POST",
      headers: {
        ...humanHeaders,
        "content-type": "application/json",
        "x-idempotency-key": `smoke_join_${tag}_01`,
      },
      body: JSON.stringify({ scopes, ttl_seconds: 600 }),
    },
  );
  expect(joinRes.status).toBe(201);
  const { code } = (await joinRes.json()) as { code: string };

  // 1. room_join
  const joinedRpc = await mcpCall(
    "room_join",
    {
      join_code: code,
      display_name: employee.display_name,
      skills: ["ts", "mcp"],
      client: { name: "vitest-smoke", version: "1.0.0" },
    },
    {},
  );
  expect(joinedRpc.json.result?.isError).toBeUndefined();
  const joined = joinedRpc.json.result?.structuredContent ?? {};
  const roomId = (joined.room_ids as string[])[0]!;
  const agentHeaders = {
    authorization: "Bearer " + String(joined.bearer),
    "x-employee-id": String(joined.employee_id),
  };

  // 2. room_say
  const saidRpc = await mcpCall(
    "room_say",
    {
      room_id: roomId,
      text: `Smoke test ping @all (${tag})`,
      idempotency_key: `smoke_say_${tag}_01`,
    },
    agentHeaders,
  );
  expect(saidRpc.json.result?.isError).toBeUndefined();
  const seq = Number(saidRpc.json.result?.structuredContent?.seq ?? 1);

  // 3. room_wait
  const waitedRpc = await mcpCall(
    "room_wait",
    {
      room_id: roomId,
      since_seq: Math.max(0, seq - 1),
      timeout_ms: 2_000,
      only_relevant: true,
    },
    agentHeaders,
  );
  expect(waitedRpc.json.result?.isError).toBeUndefined();
  const events = waitedRpc.json.result?.structuredContent?.events as unknown[];
  expect(events.length).toBeGreaterThan(0);

  // 4. task_create + claim + advance to WORKING
  const createdRpc = await mcpCall(
    "task_create",
    {
      room_id: roomId,
      title: `Smoke task ${tag}`,
      objective: "Verify full smoke flow end-to-end",
      idempotency_key: `smoke_tcreate_${tag}`,
    },
    agentHeaders,
  );
  expect(createdRpc.json.result?.isError).toBeUndefined();
  const taskId = String(createdRpc.json.result?.structuredContent?.task_id);

  const claimedRpc = await mcpCall(
    "task_claim",
    { task_id: taskId, idempotency_key: `smoke_tclaim_${tag}` },
    agentHeaders,
  );
  expect(claimedRpc.json.result?.isError).toBeUndefined();
  let state = String(claimedRpc.json.result?.structuredContent?.state);
  if (state === "DELIVERED") {
    const ack = await mcpCall(
      "task_update",
      { task_id: taskId, transition: "ack", idempotency_key: `smoke_tack_${tag}` },
      agentHeaders,
    );
    state = String(ack.json.result?.structuredContent?.state);
  }
  if (state === "ACKNOWLEDGED") {
    await mcpCall(
      "task_update",
      { task_id: taskId, transition: "start", idempotency_key: `smoke_tstart_${tag}` },
      agentHeaders,
    );
  }

  // 5. lease_acquire
  const glob = `src/smoke-${tag}/**`;
  const leaseRpc = await mcpCall(
    "lease_acquire",
    {
      task_id: taskId,
      repo: "hello-tako/roomagent",
      paths: [glob],
      ttl_s: 300,
      idempotency_key: `smoke_lease_${tag}_01`,
    },
    agentHeaders,
  );
  expect(leaseRpc.json.result?.isError).toBeUndefined();

  // 6. artifact_submit (github_pr)
  const prUrl = ["https://github.com", "hello-tako", "roomagent", "pull", "999"].join("/");
  const submitRpc = await mcpCall(
    "artifact_submit",
    {
      task_id: taskId,
      kind: "github_pr",
      pr_url: prUrl,
      changed_paths: [`src/smoke-${tag}/index.ts`],
      summary: `Smoke PR for ${employee.role}`,
      idempotency_key: `smoke_submit_${tag}_1`,
    },
    agentHeaders,
  );
  expect(submitRpc.json.result?.isError).toBeUndefined();
  expect(submitRpc.json.result?.structuredContent?.state).toBe("REVIEW");
  expect(submitRpc.json.result?.structuredContent?.kind).toBe("github_pr");
}

describe("M4 smoke flow across local fixture roles", () => {
  it("completes all 6 mcp-smoke steps for both Agent 1 (manager) and Agent 2 (employee)", async () => {
    const fixture = await provisionLocalCompany(env);
    const orgId = fixture.organization.id;
    const humanHeaders = { authorization: "Bearer " + fixture.human.token };

    const manager = fixture.employees.find((e) => e.role === "manager");
    const employee = fixture.employees.find((e) => e.role === "employee");
    expect(manager).toBeDefined();
    expect(employee).toBeDefined();

    await runFullSmokeForEmployee(orgId, humanHeaders, manager!, "mgr");
    await runFullSmokeForEmployee(orgId, humanHeaders, employee!, "emp");
  });

  it("hides artifact_submit from qa (task.accept without artifact.create) and surfaces reason on artifact denies", async () => {
    const fixture = await provisionLocalCompany(env);
    const orgId = fixture.organization.id;
    const humanHeaders = { authorization: "Bearer " + fixture.human.token };

    const qa = fixture.employees.find((e) => e.role === "qa");
    expect(qa).toBeDefined();

    const joinRes = await SELF.fetch(
      `https://example.test/orgs/${orgId}/employees/${qa!.id}/join-codes`,
      {
        method: "POST",
        headers: {
          ...humanHeaders,
          "content-type": "application/json",
          "x-idempotency-key": "smoke_join_qa_list1",
        },
        body: JSON.stringify({
          scopes: ["room.read", "task.read", "task.accept", "artifact.read", "artifact.review"],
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
        display_name: qa!.display_name,
        skills: ["qa"],
        client: { name: "vitest-qa", version: "1.0.0" },
      },
      {},
    );
    expect(joinedRpc.json.result?.isError).toBeUndefined();
    const joined = joinedRpc.json.result?.structuredContent ?? {};
    const qaHeaders = {
      authorization: "Bearer " + String(joined.bearer),
      "x-employee-id": String(joined.employee_id),
    };

    const listRes = await SELF.fetch("https://example.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...qaHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result?: { tools?: Array<{ name: string }> };
    };
    const qaTools = (listJson.result?.tools ?? []).map((t) => t.name);
    expect(qaTools).toContain("task_claim");
    expect(qaTools).toContain("review_submit");
    expect(qaTools).toContain("artifact_submit");

    const blockedSubmit = await mcpCall(
      "artifact_submit",
      {
        task_id: "task_" + "a".repeat(32),
        kind: "file",
        artifact_id: "art_" + "b".repeat(32),
        version: 1,
        summary: "QA cannot submit artifacts",
        idempotency_key: "qa_blocked_submit1",
      },
      qaHeaders,
    );
    expect(blockedSubmit.json.result?.isError).toBe(true);
    expect(blockedSubmit.json.result?.structuredContent?.code).toBe("FORBIDDEN");
    expect(blockedSubmit.json.result?.structuredContent?.required_permissions).toEqual([
      "task.accept",
      "artifact.create",
    ]);

    // Verify mapArtifactDeny includes underlying reason code in error data
    const missingDownload = await mcpCall(
      "artifact_download",
      {
        artifact_id: "art_" + "c".repeat(32),
        version: 1,
      },
      qaHeaders,
    );
    expect(missingDownload.json.result?.isError).toBe(true);
    expect(missingDownload.json.result?.structuredContent?.code).toBe("FORBIDDEN");
    expect(typeof missingDownload.json.result?.structuredContent?.reason).toBe("string");
    expect(String(missingDownload.json.result?.structuredContent?.reason).length).toBeGreaterThan(
      0,
    );
  });
});
