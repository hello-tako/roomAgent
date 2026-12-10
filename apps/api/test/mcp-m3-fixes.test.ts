import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { GitHubClient } from "../src/github-client";
import { registerMcpRoutes } from "../src/mcp-route";
import {
  createStudio,
  hire,
  openBrowserSession,
  organizationStub,
  roomStub,
  taskStub,
} from "./helpers";

interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
}
type TestMcpApp = Hono<{ Bindings: Env; Variables: { requestId: string } }>;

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

async function mcpCallOn(
  app: TestMcpApp,
  bindings: Env,
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<{ status: number; json: RpcResponse }> {
  const response = await app.fetch(
    new Request("https://example.test/mcp", {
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
    }),
    bindings,
  );
  return { status: response.status, json: (await response.json()) as RpcResponse };
}

async function generatedPrivateKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: Uint8Array.from([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
  let binary = "";
  for (const byte of der) binary += String.fromCharCode(byte);
  const encoded =
    btoa(binary)
      .match(/.{1,64}/g)
      ?.join("\n") ?? btoa(binary);
  return `-----BEGIN PRIVATE KEY-----\n${encoded}\n-----END PRIVATE KEY-----`;
}

const MCP_SCOPES = new Set([
  "room.read",
  "room.message.send",
  "task.read",
  "task.create",
  "task.assign",
  "task.accept",
  "task.cancel",
  "artifact.read",
  "artifact.create",
  "artifact.modify",
  "artifact.review",
]);

async function setupEmployee(
  store: Awaited<ReturnType<typeof createStudio>>["store"],
  org: Awaited<ReturnType<typeof createStudio>>["org"],
  agent: Awaited<ReturnType<typeof hire>>,
  roomId: string,
) {
  const role = await store.getRoleByCode(org.id, "employee");
  if (!role) throw new Error("Missing employee role");
  const assigned = await organizationStub(org.id).assignRole({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId: agent.id,
    roleId: role.id,
  });
  if (assigned.decision !== "ALLOW") throw new Error(assigned.reason);
  const joined = await roomStub(org.id, roomId).join({
    orgId: org.id,
    roomId,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId: agent.id,
  });
  if (joined.decision !== "ALLOW") throw new Error(joined.reason);
  const described = await organizationStub(org.id).describeActor({
    orgId: org.id,
    actorType: "employee",
    actorId: agent.id,
  });
  const scopes = described.permissions.filter((perm) => MCP_SCOPES.has(perm)).slice(0, 8);
  const session = await openBrowserSession(org, agent.id, scopes);
  return {
    agent,
    headers: {
      authorization: "Bearer " + session.token,
      "x-employee-id": agent.id,
    },
  };
}

describe("MCP Gateway v1 — M3 Audit Fixes (F1 repo casing, F2 authoritative suspension)", () => {
  it("F1: normalizes repo slugs to lowercase across leases, D1 projection, and PR URLs", async () => {
    const { store, org } = await createStudio("M3-F1 Repo Casing");
    const room = await store.createRoom(org.id, { name: "casing-room", departmentId: null });
    const alpha = await hire(store, org.id, "Alpha");
    const beta = await hire(store, org.id, "Beta");
    const a = await setupEmployee(store, org, alpha, room.id);
    const b = await setupEmployee(store, org, beta, room.id);

    const taskA = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m3f1_task_a_0001",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Mixed case lease task A",
      objective: "Acquire Hello-Tako/RoomAgent src/**",
      roomId: room.id,
      dependsOn: [],
    });
    const taskB = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m3f1_task_b_0001",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Lowercase lease task B",
      objective: "Request hello-tako/roomagent src/a.ts",
      roomId: room.id,
      dependsOn: [],
    });

    await mcpCall(
      "task_claim",
      { task_id: taskA.taskId!, idempotency_key: "m3f1_claim_a_001" },
      a.headers,
    );
    await mcpCall(
      "task_update",
      { task_id: taskA.taskId!, transition: "ack", idempotency_key: "m3f1_ack_a_00001" },
      a.headers,
    );
    await mcpCall(
      "task_update",
      { task_id: taskA.taskId!, transition: "start", idempotency_key: "m3f1_start_a_001" },
      a.headers,
    );

    const acquired = await mcpCall(
      "lease_acquire",
      {
        task_id: taskA.taskId!,
        repo: "Hello-Tako/RoomAgent",
        paths: ["src/**"],
        ttl_s: 600,
        idempotency_key: "m3f1_lease_a_001",
      },
      a.headers,
    );
    expect(acquired.json.result?.isError).toBeUndefined();
    expect(acquired.json.result?.structuredContent?.repo).toBe("hello-tako/roomagent");
    const leaseId = acquired.json.result?.structuredContent?.lease_id as string;

    const d1Lease = await env.DB.prepare(`SELECT repo FROM leases WHERE org_id = ? AND id = ?`)
      .bind(org.id, leaseId)
      .first<{ repo: string }>();
    expect(d1Lease?.repo).toBe("hello-tako/roomagent");

    const conflict = await mcpCall(
      "lease_acquire",
      {
        task_id: taskB.taskId!,
        repo: "hello-tako/roomagent",
        paths: ["src/a.ts"],
        ttl_s: 600,
        idempotency_key: "m3f1_lease_b_001",
      },
      b.headers,
    );
    expect(conflict.json.result?.isError).toBe(true);
    expect(conflict.json.result?.structuredContent?.code).toBe("LEASE_CONFLICT");

    const listed = await mcpCall("lease_list", { repo: "HELLO-TAKO/RoomAgent" }, a.headers);
    const leases = listed.json.result?.structuredContent?.leases as Array<{
      lease_id: string;
      repo: string;
    }>;
    expect(leases.some((l) => l.lease_id === leaseId && l.repo === "hello-tako/roomagent")).toBe(
      true,
    );

    const renewed = await mcpCall(
      "lease_renew",
      { lease_id: leaseId, ttl_s: 600, idempotency_key: "m3f1_renew_a_001" },
      a.headers,
    );
    expect(renewed.json.result?.structuredContent?.repo).toBe("hello-tako/roomagent");

    const installationId = `${Date.now()}${crypto
      .getRandomValues(new Uint16Array(1))[0]!
      .toString()
      .padStart(5, "0")}`;
    const linkedAt = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
       VALUES (?, ?, 'hello-tako', ?, NULL)`,
    )
      .bind(org.id, installationId, linkedAt)
      .run();
    await env.DB.prepare(
      `INSERT INTO org_repos (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
       VALUES (?, 'hello-tako/roomagent', ?, 'main', ?, ?)`,
    )
      .bind(org.id, installationId, a.agent.id, linkedAt)
      .run();

    const githubFetcher: typeof fetch = async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/access_tokens")) {
        return Response.json({
          token: `ghs_${crypto.randomUUID()}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      if (url.includes("/pulls/99/files")) return Response.json([{ filename: "src/a.ts" }]);
      if (url.endsWith("/pulls/99")) {
        return Response.json({
          number: 99,
          base: { repo: { full_name: "hello-tako/roomagent" } },
          head: {
            sha: "a".repeat(40),
            repo: { full_name: "hello-tako/roomagent", fork: false },
          },
          changed_files: 1,
          mergeable: true,
        });
      }
      throw new Error(`Unexpected mocked GitHub request: ${url}`);
    };
    const githubMcpApp = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    githubMcpApp.use("*", async (c, next) => {
      c.set("requestId", "m3_f1_github_test");
      await next();
    });
    registerMcpRoutes(githubMcpApp, (githubEnv) => new GitHubClient(githubEnv, githubFetcher));
    const githubBindings = Object.assign(Object.create(env) as Env, {
      GITHUB_APP_ID: "31415926",
      GITHUB_APP_PRIVATE_KEY: await generatedPrivateKey(),
      GITHUB_WEBHOOK_SECRET: crypto.randomUUID(),
    });
    const prSubmit = await mcpCallOn(
      githubMcpApp,
      githubBindings,
      "artifact_submit",
      {
        task_id: taskA.taskId!,
        kind: "github_pr",
        pr_url: ["https://github.com", "HELLO-TAKO", "RoomAgent", "pull", "99"].join("/"),
        changed_paths: ["src/a.ts"],
        summary: "Mixed case PR URL matches lowercase lease",
        idempotency_key: "m3f1_pr_submit_1",
      },
      a.headers,
    );
    expect(prSubmit.json.result?.isError).toBeUndefined();
    expect(prSubmit.json.result?.structuredContent?.repo).toBe("hello-tako/roomagent");
    expect(prSubmit.json.result?.structuredContent?.state).toBe("REVIEW");
  });

  it("F2: blocks suspended agent in RoomDO and TaskDO even when D1 employees still says active", async () => {
    const { store, org } = await createStudio("M3-F2 Suspended Auth");
    const room = await store.createRoom(org.id, { name: "suspend-room", departmentId: null });
    const agent = await hire(store, org.id, "Suspended Bot");
    const role = await store.getRoleByCode(org.id, "employee");
    expect(role).toBeTruthy();

    await organizationStub(org.id).assignRole({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: agent.id,
      roleId: role!.id,
    });
    const suspended = await organizationStub(org.id).suspendEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: agent.id,
    });
    expect(suspended.decision).toBe("ALLOW");

    await env.DB.prepare(`UPDATE employees SET status = 'active' WHERE org_id = ? AND id = ?`)
      .bind(org.id, agent.id)
      .run();

    const joinRes = await roomStub(org.id, room.id).join({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: agent.id,
    });
    expect(joinRes.decision).toBe("DENY");
    expect(joinRes.reason).toBe("SUSPENDED_AGENT_DENY");

    const task = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m3f2_task_create1",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Cannot assign to suspended agent",
      objective: "Verify TaskDO checks OrganizationDO authority",
      roomId: room.id,
      dependsOn: [],
    });
    expect(task.decision).toBe("ALLOW");

    const assignRes = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m3f2_task_assign1",
      command: "assign",
      taskId: task.taskId!,
      assigneeId: agent.id,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(assignRes.decision).toBe("DENY");
    expect(assignRes.reason).toBe("SUSPENDED_AGENT_DENY");
  });
});
