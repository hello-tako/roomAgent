import { globsOverlap, pathCoveredByGlob, sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { GitHubClient } from "../src/github-client";
import { registerMcpRoutes } from "../src/mcp-route";
import {
  artifactStub,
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
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string; data?: Record<string, unknown> };
}
type TestMcpApp = Hono<{ Bindings: Env; Variables: { requestId: string } }>;

async function mcpCallOn(
  app: TestMcpApp,
  bindings: Env,
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
  id = 1,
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
        id,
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

async function mcpCall(
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
  id = 1,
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
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const json = (await response.json()) as RpcResponse;
  return { status: response.status, json };
}

function authHeaders(token: string, employeeId: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "x-employee-id": employeeId,
  };
}

async function assignRoleAndJoin(
  store: Awaited<ReturnType<typeof createStudio>>["store"],
  org: Awaited<ReturnType<typeof createStudio>>["org"],
  employeeId: string,
  roleCode: "employee" | "qa" | "manager",
  roomId: string,
) {
  const role = await store.getRoleByCode(org.id, roleCode);
  if (!role) throw new Error(`Missing role ${roleCode}`);
  const assigned = await organizationStub(org.id).assignRole({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId,
    roleId: role.id,
  });
  if (assigned.decision !== "ALLOW") throw new Error(assigned.reason);
  const joined = await roomStub(org.id, roomId).join({
    orgId: org.id,
    roomId,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId,
  });
  if (joined.decision !== "ALLOW") throw new Error(joined.reason);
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

async function openRoleSession(
  org: Awaited<ReturnType<typeof createStudio>>["org"],
  employeeId: string,
): Promise<{ token: string; sessionId: string }> {
  const described = await organizationStub(org.id).describeActor({
    orgId: org.id,
    actorType: "employee",
    actorId: employeeId,
  });
  if (described.decision !== "ALLOW") {
    throw new Error(described.reason);
  }
  const scopes = described.permissions.filter((perm) => MCP_SCOPES.has(perm)).slice(0, 8);
  return openBrowserSession(org, employeeId, scopes);
}

async function openHumanToken(
  org: Awaited<ReturnType<typeof createStudio>>["org"],
): Promise<string> {
  const issued = await organizationStub(org.id).issueHumanSession({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    ttlSeconds: 600,
  });
  if (issued.decision !== "ALLOW" || !issued.token) {
    throw new Error(issued.reason);
  }
  return issued.token;
}

describe("MCP Gateway v1 — M3 leases, GitHub PR submission, room controls, and anti-loop", () => {
  it("evaluates 14 conservative glob overlap cases and path coverage accurately", () => {
    const cases: Array<{ left: string; right: string; overlap: boolean }> = [
      { left: "src/**", right: "src/a.ts", overlap: true },
      { left: "src/a/**", right: "src/b/**", overlap: false },
      { left: "**", right: "anything/deep/file.ts", overlap: true },
      { left: "**", right: "src/**", overlap: true },
      { left: "*", right: "README.md", overlap: true },
      { left: "src/*.ts", right: "src/index.ts", overlap: true },
      { left: "src/a?.ts", right: "src/ab.ts", overlap: true },
      { left: "src/[ab].ts", right: "src/a.ts", overlap: true },
      { left: "src/a.ts", right: "src/b.ts", overlap: false },
      { left: "docs/spec.md", right: "src/spec.md", overlap: false },
      { left: "apps/api/**", right: "apps/web/**", overlap: false },
      { left: "apps/api/src/**", right: "apps/api/src/mcp-route.ts", overlap: true },
      {
        left: "packages/domain/src/lease.ts",
        right: "packages/domain/src/lease.ts",
        overlap: true,
      },
      { left: "src/a", right: "src/ab", overlap: true },
    ];

    for (const tc of cases) {
      expect(globsOverlap(tc.left, tc.right), `${tc.left} vs ${tc.right}`).toBe(tc.overlap);
      expect(globsOverlap(tc.right, tc.left), `${tc.right} vs ${tc.left}`).toBe(tc.overlap);
    }

    expect(pathCoveredByGlob("src/x/y.ts", "src/x/**")).toBe(true);
    expect(pathCoveredByGlob("src/x/deep/z.ts", "src/x/**")).toBe(true);
    expect(pathCoveredByGlob("src/other/y.ts", "src/x/**")).toBe(false);
    expect(pathCoveredByGlob("README.md", "**")).toBe(true);
  });

  it("F1: denies task_claim immediately after room kick even when D1 room_memberships projection is stale", async () => {
    const { store, org } = await createStudio("MCP M3 F1 Auth");
    const room = await store.createRoom(org.id, { name: "f1-room", departmentId: null });
    const agent = await hire(store, org.id, "Kicked Agent");
    await assignRoleAndJoin(store, org, agent.id, "employee", room.id);
    const session = await openRoleSession(org, agent.id);
    const headers = authHeaders(session.token, agent.id);

    const task = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "f1_create_task_001",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Protected task",
      objective: "Only active room members may claim",
      roomId: room.id,
      dependsOn: [],
    });
    expect(task.decision).toBe("ALLOW");

    const left = await roomStub(org.id, room.id).leave({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: agent.id,
    });
    expect(left.decision).toBe("ALLOW");

    await env.DB.prepare(
      `UPDATE room_memberships SET status = 'active' WHERE org_id = ? AND room_id = ? AND employee_id = ?`,
    )
      .bind(org.id, room.id, agent.id)
      .run();

    const claim = await mcpCall(
      "task_claim",
      { task_id: task.taskId!, idempotency_key: "f1_stale_claim_001" },
      headers,
    );
    expect(claim.json.result?.isError).toBe(true);
    expect(claim.json.result?.structuredContent?.code).toBe("FORBIDDEN");
  });

  it("F2: purges expired download_capabilities rows in ArtifactDO on token issue and alarm", async () => {
    const { store, org } = await createStudio("MCP M3 F2 Cleanup");
    const room = await store.createRoom(org.id, { name: "f2-room", departmentId: null });
    const agent = await hire(store, org.id, "Artifact Agent");
    await assignRoleAndJoin(store, org, agent.id, "employee", room.id);
    const session = await openRoleSession(org, agent.id);
    const headers = authHeaders(session.token, agent.id);

    const task = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "f2_create_task_001",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Artifact cleanup task",
      objective: "Verify expired download capabilities are purged",
      roomId: room.id,
      dependsOn: [],
    });

    const body = "hello artifact cleanup";
    const sha = await sha256Hex(body);
    const up = await mcpCall(
      "artifact_upload",
      {
        task_id: task.taskId!,
        filename: "note.txt",
        media_type: "text/plain",
        size: new TextEncoder().encode(body).byteLength,
        sha256: sha,
        idempotency_key: "f2_upload_000001",
      },
      headers,
    );
    const art = up.json.result?.structuredContent as {
      artifact_id: string;
      version: number;
      upload_url: string;
      commit_url: string;
    };
    const putRes = await SELF.fetch(art.upload_url, {
      method: "PUT",
      headers: { "content-type": "text/plain", ...headers },
      body,
    });
    expect(putRes.ok).toBe(true);
    const commitRes = await SELF.fetch(art.commit_url, { method: "POST", headers });
    expect(commitRes.ok).toBe(true);

    await mcpCall("artifact_download", { artifact_id: art.artifact_id, version: 1 }, headers);
    await mcpCall("artifact_download", { artifact_id: art.artifact_id, version: 1 }, headers);
    expect(await artifactStub(org.id).downloadCapabilityCountForTest()).toBe(2);

    await artifactStub(org.id).expireDownloadCapabilitiesForTest();
    await mcpCall("artifact_download", { artifact_id: art.artifact_id, version: 1 }, headers);
    expect(await artifactStub(org.id).downloadCapabilityCountForTest()).toBe(1);

    await artifactStub(org.id).expireDownloadCapabilitiesForTest();
    await artifactStub(org.id).runAlarmForTest();
    expect(await artifactStub(org.id).downloadCapabilityCountForTest()).toBe(0);
  });

  it("enforces atomic lease_acquire race, room_context.my_leases, 4h renew cap, and alarm lease.expired", async () => {
    const { store, org } = await createStudio("MCP M3 Leases");
    const room = await store.createRoom(org.id, { name: "leases-room", departmentId: null });
    const agentA = await hire(store, org.id, "Lease Alpha");
    const agentB = await hire(store, org.id, "Lease Beta");
    await assignRoleAndJoin(store, org, agentA.id, "employee", room.id);
    await assignRoleAndJoin(store, org, agentB.id, "employee", room.id);

    const sessionA = await openRoleSession(org, agentA.id);
    const sessionB = await openRoleSession(org, agentB.id);
    const headersA = authHeaders(sessionA.token, agentA.id);
    const headersB = authHeaders(sessionB.token, agentB.id);

    const tA = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m3_lease_task_a1",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Task A",
      objective: "Work on src/core",
      roomId: room.id,
      dependsOn: [],
    });
    const tB = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m3_lease_task_b1",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Task B",
      objective: "Also touch src/core",
      roomId: room.id,
      dependsOn: [],
    });

    const [resA, resB] = await Promise.all([
      mcpCall(
        "lease_acquire",
        {
          task_id: tA.taskId!,
          repo: "example/room-agent",
          paths: ["src/core/**"],
          ttl_s: 600,
          idempotency_key: "m3_race_a_000001",
        },
        headersA,
      ),
      mcpCall(
        "lease_acquire",
        {
          task_id: tB.taskId!,
          repo: "example/room-agent",
          paths: ["src/core/index.ts"],
          ttl_s: 600,
          idempotency_key: "m3_race_b_000001",
        },
        headersB,
      ),
    ]);

    const outcomes = [
      { who: "A", empId: agentA.id, headers: headersA, res: resA },
      { who: "B", empId: agentB.id, headers: headersB, res: resB },
    ];
    const winners = outcomes.filter((o) => !o.res.json.result?.isError);
    const losers = outcomes.filter((o) => o.res.json.result?.isError);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);

    const winner = winners[0]!;
    const loser = losers[0]!;
    const leaseId = winner.res.json.result?.structuredContent?.lease_id as string;
    expect(leaseId).toMatch(/^lse_/);

    expect(loser.res.json.result?.structuredContent?.code).toBe("LEASE_CONFLICT");
    const holders = loser.res.json.result?.structuredContent?.holders as Array<{
      employee_id: string;
      task_id: string;
      paths: string[];
      expires_at: string;
    }>;
    expect(holders).toHaveLength(1);
    expect(holders[0]?.employee_id).toBe(winner.empId);

    const ctxWinner = await mcpCall("room_context", { room_id: room.id }, winner.headers);
    const winnerLeases = ctxWinner.json.result?.structuredContent?.my_leases as Array<{
      lease_id: string;
    }>;
    expect(winnerLeases.map((l) => l.lease_id)).toContain(leaseId);

    const ctxLoser = await mcpCall("room_context", { room_id: room.id }, loser.headers);
    expect(ctxLoser.json.result?.structuredContent?.my_leases).toEqual([]);

    const listByRoom = await mcpCall("lease_list", { room_id: room.id }, winner.headers);
    expect(
      (listByRoom.json.result?.structuredContent?.leases as Array<{ lease_id: string }>).map(
        (l) => l.lease_id,
      ),
    ).toContain(leaseId);

    const listByRepo = await mcpCall("lease_list", { repo: "example/room-agent" }, winner.headers);
    expect(
      (listByRepo.json.result?.structuredContent?.leases as Array<{ lease_id: string }>).map(
        (l) => l.lease_id,
      ),
    ).toContain(leaseId);

    await taskStub(org.id).ageLeaseForTest(leaseId, 4 * 60 * 60 * 1000 + 1000);
    const overRenew = await mcpCall(
      "lease_renew",
      { lease_id: leaseId, ttl_s: 600, idempotency_key: "m3_renew_over_4h" },
      winner.headers,
    );
    expect(overRenew.json.result?.isError).toBe(true);
    expect(overRenew.json.result?.structuredContent?.code).toBe("LEASE_EXPIRED");

    const expired = await taskStub(org.id).expireLeasesNowForTest(leaseId);
    expect(expired.expired).toBeGreaterThanOrEqual(1);

    const waited = await mcpCall(
      "room_wait",
      { room_id: room.id, since_seq: 0, timeout_ms: 1500, only_relevant: true },
      winner.headers,
    );
    const events = waited.json.result?.structuredContent?.events as Array<{
      type: string;
      data: Record<string, unknown>;
    }>;
    const expEv = events.find((e) => e.type === "lease.expired");
    expect(expEv).toBeDefined();
    expect(expEv?.data.lease_id).toBe(leaseId);
    expect(expEv?.data.paths_json).toBeUndefined();
    expect(Array.isArray(expEv?.data.paths)).toBe(true);
  });

  it("verifies the real GitHub PR diff against the exact task lease before review", async () => {
    const { store, org } = await createStudio("MCP M3 GitHub PR");
    const room = await store.createRoom(org.id, { name: "pr-room", departmentId: null });
    const manager = await hire(store, org.id, "PR Manager");
    const agentA = await hire(store, org.id, "PR Author");
    const agentB = await hire(store, org.id, "PR Reviewer");
    await assignRoleAndJoin(store, org, manager.id, "manager", room.id);
    await assignRoleAndJoin(store, org, agentA.id, "employee", room.id);
    await assignRoleAndJoin(store, org, agentB.id, "qa", room.id);

    const sessionA = await openRoleSession(org, agentA.id);
    const sessionB = await openRoleSession(org, agentB.id);
    const headersA = authHeaders(sessionA.token, agentA.id);
    const headersB = authHeaders(sessionB.token, agentB.id);

    const installationId = `${Date.now()}${crypto.getRandomValues(new Uint16Array(1))[0]!.toString().padStart(5, "0")}`;
    const appId = "31415926";
    const githubToken = `ghs_${crypto.randomUUID()}`;
    let prFiles: Array<Record<string, string>> = [
      { filename: "src/x/y.ts" },
      { filename: "README.md" },
    ];
    const githubFetcher: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/access_tokens")) {
        return Response.json({
          token: githubToken,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      if (url.includes("/pulls/42/files")) return Response.json(prFiles);
      if (url.endsWith("/pulls/42")) {
        return Response.json({
          number: 42,
          base: { repo: { full_name: "example/demo" } },
          head: { sha: "a".repeat(40), repo: { full_name: "example/demo", fork: false } },
          changed_files: prFiles.length,
          mergeable: true,
        });
      }
      throw new Error(`Unexpected mocked GitHub request: ${init?.method ?? "GET"} ${url}`);
    };
    const githubMcpApp = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    githubMcpApp.use("*", async (c, next) => {
      c.set("requestId", "mcp_github_pr_test");
      await next();
    });
    registerMcpRoutes(githubMcpApp, (githubEnv) => new GitHubClient(githubEnv, githubFetcher));
    const githubBindings = Object.assign(Object.create(env) as Env, {
      GITHUB_APP_ID: appId,
      GITHUB_APP_PRIVATE_KEY: await generatedPrivateKey(),
      GITHUB_WEBHOOK_SECRET: crypto.randomUUID(),
    });
    const linkedAt = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
       VALUES (?, ?, 'hello-tako', ?, NULL)`,
    )
      .bind(org.id, installationId, linkedAt)
      .run();
    await env.DB.prepare(
      `INSERT INTO org_repos (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
       VALUES (?, 'example/demo', ?, 'main', ?, ?)`,
    )
      .bind(org.id, installationId, agentA.id, linkedAt)
      .run();

    const created = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "employee",
      actorId: manager.id,
      idempotencyKey: "m3_pr_task_00001",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Implement feature X",
      objective: "Ship PR under src/x/**",
      roomId: room.id,
      dependsOn: [],
    });
    const taskId = created.taskId!;

    await mcpCall("task_claim", { task_id: taskId, idempotency_key: "m3_pr_claim_001" }, headersA);
    await mcpCall(
      "task_update",
      { task_id: taskId, transition: "ack", idempotency_key: "m3_pr_ack_00001" },
      headersA,
    );
    await mcpCall(
      "task_update",
      { task_id: taskId, transition: "start", idempotency_key: "m3_pr_start_001" },
      headersA,
    );

    const leaseA = await mcpCall(
      "lease_acquire",
      {
        task_id: taskId,
        repo: "example/demo",
        paths: ["src/x/**"],
        ttl_s: 600,
        idempotency_key: "m3_pr_lease_a01",
      },
      headersA,
    );
    expect(leaseA.json.result?.isError).toBeUndefined();

    const taskOtherLease = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "employee",
      actorId: manager.id,
      idempotencyKey: "m3_pr_task_other_lease",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Separate README task",
      objective: "A separate task lease must not authorize this PR",
      roomId: room.id,
      dependsOn: [],
    });
    const otherLease = await mcpCall(
      "lease_acquire",
      {
        task_id: taskOtherLease.taskId!,
        repo: "example/demo",
        paths: ["README.md"],
        idempotency_key: "m3_pr_other_task_lease",
      },
      headersA,
    );
    expect(otherLease.json.result?.isError).toBeUndefined();

    const taskB = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "employee",
      actorId: manager.id,
      idempotencyKey: "m3_pr_task_b0001",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Conflicting task",
      objective: "Try src/x/y.ts",
      roomId: room.id,
      dependsOn: [],
    });
    const conflictB = await mcpCall(
      "lease_acquire",
      {
        task_id: taskB.taskId!,
        repo: "example/demo",
        paths: ["src/x/y.ts"],
        idempotency_key: "m3_pr_lease_b01",
      },
      headersB,
    );
    expect(conflictB.json.result?.isError).toBe(true);
    expect(conflictB.json.result?.structuredContent?.code).toBe("LEASE_CONFLICT");

    const unleasedPr = await mcpCallOn(
      githubMcpApp,
      githubBindings,
      "artifact_submit",
      {
        task_id: taskId,
        kind: "github_pr",
        pr_url: "https://github.com/example/demo/pull/42",
        changed_paths: ["src/x/y.ts"],
        summary: "Touched unleased README",
        idempotency_key: "m3_pr_bad_path_1",
      },
      headersA,
    );
    expect(unleasedPr.json.result?.isError).toBe(true);
    expect(unleasedPr.json.result?.structuredContent?.code).toBe("LEASE_SCOPE_VIOLATION");
    expect(unleasedPr.json.result?.structuredContent?.violation_paths).toEqual(["README.md"]);
    expect(unleasedPr.json.result?.structuredContent?.total_violation_paths).toBe(1);
    const blockedArtifactId = unleasedPr.json.result?.structuredContent?.artifact_id as string;
    expect(blockedArtifactId).toMatch(/^art_/);

    const violationStatus = await mcpCallOn(
      githubMcpApp,
      githubBindings,
      "artifact_status",
      { task_id: taskId, artifact_id: blockedArtifactId },
      headersA,
    );
    expect(violationStatus.json.result?.isError).toBeUndefined();
    expect(violationStatus.json.result?.structuredContent).toMatchObject({
      artifact_id: blockedArtifactId,
      lease_check: "violation",
      violation_paths: ["README.md"],
      total_violation_paths: 1,
    });

    prFiles = [{ filename: "src/x/y.ts" }];
    const goodPr = await mcpCallOn(
      githubMcpApp,
      githubBindings,
      "artifact_submit",
      {
        task_id: taskId,
        kind: "github_pr",
        pr_url: "https://github.com/example/demo/pull/42",
        artifact_id: blockedArtifactId,
        changed_paths: ["README.md"],
        summary: "Implemented feature X",
        idempotency_key: "m3_pr_good_sub_1",
      },
      headersA,
    );
    expect(goodPr.json.result?.isError).toBeUndefined();
    expect(goodPr.json.result?.structuredContent?.state).toBe("REVIEW");
    const artifactId = goodPr.json.result?.structuredContent?.artifact_id as string;
    const version = goodPr.json.result?.structuredContent?.version as number;
    expect(artifactId).toBe(blockedArtifactId);
    expect(version).toBe(2);

    const statusSessionA = await openBrowserSession(org, agentA.id, ["artifact.read"]);
    const statusA = await mcpCallOn(
      githubMcpApp,
      githubBindings,
      "artifact_status",
      { task_id: taskId, artifact_id: artifactId },
      authHeaders(statusSessionA.token, agentA.id),
    );
    expect(statusA.json.result?.isError).toBeUndefined();
    expect(statusA.json.result?.structuredContent).toMatchObject({
      task_id: taskId,
      artifact_id: artifactId,
      repo: "example/demo",
      pr_number: 42,
      head_sha: "a".repeat(40),
      ci_state: "pending",
      review_state: "unknown",
      lease_check: "ok",
      violation_paths: [],
      total_violation_paths: 0,
    });

    const reviewB = await mcpCall(
      "review_submit",
      {
        artifact_id: artifactId,
        version,
        verdict: "approve",
        notes: "Clean PR within lease scope.",
        idempotency_key: "m3_pr_rev_b_001",
      },
      headersB,
    );
    expect(reviewB.json.result?.isError).toBeUndefined();
    expect(reviewB.json.result?.structuredContent?.result).toBe("PASS");

    const statusSessionB = await openBrowserSession(org, agentB.id, ["artifact.read"]);
    const otherAgentStatus = await mcpCallOn(
      githubMcpApp,
      githubBindings,
      "artifact_status",
      { task_id: taskId, artifact_id: artifactId },
      authHeaders(statusSessionB.token, agentB.id),
    );
    expect(otherAgentStatus.json.result?.isError).toBe(true);
    expect(otherAgentStatus.json.result?.structuredContent?.code).toBe("NOT_FOUND");

    const finalized = await artifactStub(org.id).finalize({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m3_pr_human_fin1",
      artifactId,
      version,
    });
    expect(finalized.decision).toBe("ALLOW");

    const approved = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m3_pr_human_app1",
      command: "approve",
      taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(approved.state).toBe("APPROVED");

    const completed = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m3_pr_human_cmp1",
      command: "complete",
      taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(completed.state).toBe("COMPLETED");
  });

  it("enforces human-only room controls: pause, resume, mute_agent, unmute_agent, and kick_agent", async () => {
    const { store, org } = await createStudio("MCP M3 Controls");
    const room = await store.createRoom(org.id, { name: "gov-room", departmentId: null });
    const agent = await hire(store, org.id, "Governed Bot");
    await assignRoleAndJoin(store, org, agent.id, "employee", room.id);

    const session = await openRoleSession(org, agent.id);
    const agentHeaders = authHeaders(session.token, agent.id);
    const humanToken = await openHumanToken(org);
    const humanHeaders = {
      authorization: `Bearer ${humanToken}`,
      "content-type": "application/json",
    };

    const controlsUrl = `https://example.test/orgs/${org.id}/rooms/${room.id}/controls`;

    const agentControlRes = await SELF.fetch(controlsUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...agentHeaders },
      body: JSON.stringify({ action: "pause" }),
    });
    expect(agentControlRes.status).toBe(403);

    const task = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m3_ctrl_task_001",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Paused room task",
      objective: "Blocked while paused",
      roomId: room.id,
      dependsOn: [],
    });

    const pauseRes = await SELF.fetch(controlsUrl, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ action: "pause", reason: "human review" }),
    });
    expect(pauseRes.status).toBe(200);

    const pausedSay = await mcpCall(
      "room_say",
      { room_id: room.id, text: "Can I talk?", idempotency_key: "m3_paused_say_01" },
      agentHeaders,
    );
    expect(pausedSay.json.result?.structuredContent?.code).toBe("ROOM_PAUSED");

    const pausedClaim = await mcpCall(
      "task_claim",
      { task_id: task.taskId!, idempotency_key: "m3_paused_clm_01" },
      agentHeaders,
    );
    expect(pausedClaim.json.result?.structuredContent?.code).toBe("ROOM_PAUSED");

    const pausedLease = await mcpCall(
      "lease_acquire",
      {
        task_id: task.taskId!,
        repo: "example/demo",
        paths: ["src/**"],
        idempotency_key: "m3_paused_lse_01",
      },
      agentHeaders,
    );
    expect(pausedLease.json.result?.structuredContent?.code).toBe("ROOM_PAUSED");

    const waitPaused = await mcpCall(
      "room_wait",
      { room_id: room.id, since_seq: 0, timeout_ms: 1500 },
      agentHeaders,
    );
    expect(waitPaused.json.result?.isError).toBeUndefined();
    expect(waitPaused.json.result?.structuredContent?.room_state).toBe("paused");
    const pausedEvents = waitPaused.json.result?.structuredContent?.events as Array<{
      type: string;
    }>;
    expect(pausedEvents.some((e) => e.type === "room.paused")).toBe(true);

    const resumeRes = await SELF.fetch(controlsUrl, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ action: "resume" }),
    });
    expect(resumeRes.status).toBe(200);

    const resumedSay = await mcpCall(
      "room_say",
      { room_id: room.id, text: "Back online", idempotency_key: "m3_resumed_say_1" },
      agentHeaders,
    );
    expect(resumedSay.json.result?.isError).toBeUndefined();

    const muteRes = await SELF.fetch(controlsUrl, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ action: "mute_agent", employee_id: agent.id }),
    });
    expect(muteRes.status).toBe(200);

    const mutedSay = await mcpCall(
      "room_say",
      { room_id: room.id, text: "Should fail", idempotency_key: "m3_muted_say_001" },
      agentHeaders,
    );
    expect(mutedSay.json.result?.structuredContent?.code).toBe("AGENT_MUTED");

    const unmuteRes = await SELF.fetch(controlsUrl, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ action: "unmute_agent", employee_id: agent.id }),
    });
    expect(unmuteRes.status).toBe(200);

    const unmutedSay = await mcpCall(
      "room_say",
      { room_id: room.id, text: "Unmuted now", idempotency_key: "m3_unmuted_say_1" },
      agentHeaders,
    );
    expect(unmutedSay.json.result?.isError).toBeUndefined();

    const kickRes = await SELF.fetch(controlsUrl, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ action: "kick_agent", employee_id: agent.id }),
    });
    expect(kickRes.status).toBe(200);

    const afterKick = await mcpCall("room_whoami", {}, agentHeaders);
    expect(afterKick.status).toBe(401);
  });

  it("enforces configured 6-message agent turn cap (reset by human) and 20/min per-agent rate limit", async () => {
    const { store, org } = await createStudio("MCP M3 Anti-Loop");
    const roomTurn = await store.createRoom(org.id, { name: "turn-cap-room", departmentId: null });
    const roomRate = await store.createRoom(org.id, {
      name: "rate-limit-room",
      departmentId: null,
    });
    const agent = await hire(store, org.id, "Chatty Bot");
    await assignRoleAndJoin(store, org, agent.id, "employee", roomTurn.id);
    await assignRoleAndJoin(store, org, agent.id, "employee", roomRate.id);

    await roomStub(org.id, roomTurn.id).configureLimits({
      orgId: org.id,
      roomId: roomTurn.id,
      actorType: "human",
      actorId: org.createdByUserId,
      turnCap: 6,
    });
    const session = await openRoleSession(org, agent.id);
    const headers = authHeaders(session.token, agent.id);

    for (let i = 1; i <= 6; i += 1) {
      const res = await mcpCall(
        "room_say",
        {
          room_id: roomTurn.id,
          text: `Agent turn ${i}`,
          idempotency_key: `m3_turn_msg_${String(i).padStart(4, "0")}`,
        },
        headers,
      );
      expect(res.json.result?.isError).toBeUndefined();
    }

    const seventh = await mcpCall(
      "room_say",
      { room_id: roomTurn.id, text: "Agent turn 7", idempotency_key: "m3_turn_msg_0007" },
      headers,
    );
    expect(seventh.json.result?.isError).toBe(true);
    expect(seventh.json.result?.structuredContent?.code).toBe("TURN_CAP");

    const humanMsg = await roomStub(org.id, roomTurn.id).postMessage({
      orgId: org.id,
      roomId: roomTurn.id,
      actorType: "human",
      actorId: org.createdByUserId,
      body: "Human check-in, please continue.",
      idempotencyKey: "m3_turn_human_01",
    });
    expect(humanMsg.decision).toBe("ALLOW");

    const afterHuman = await mcpCall(
      "room_say",
      {
        room_id: roomTurn.id,
        text: "Agent turn 1 after human",
        idempotency_key: "m3_turn_msg_0008",
      },
      headers,
    );
    expect(afterHuman.json.result?.isError).toBeUndefined();

    const configured = await roomStub(org.id, roomRate.id).configureLimits({
      orgId: org.id,
      roomId: roomRate.id,
      actorType: "human",
      actorId: org.createdByUserId,
      turnCap: 16,
    });
    expect(configured.decision).toBe("ALLOW");

    for (let i = 1; i <= 20; i += 1) {
      if (i === 11) {
        const resetMsg = await roomStub(org.id, roomRate.id).postMessage({
          orgId: org.id,
          roomId: roomRate.id,
          actorType: "human",
          actorId: org.createdByUserId,
          body: "Human check-in to reset consecutive agent turns inside 1-min rate window.",
          idempotencyKey: "m3_rate_human_reset_01",
        });
        expect(resetMsg.decision).toBe("ALLOW");
      }
      const res = await mcpCall(
        "room_say",
        {
          room_id: roomRate.id,
          text: `Rate msg ${i}`,
          idempotency_key: `m3_rate_msg_${String(i).padStart(4, "0")}`,
        },
        headers,
      );
      expect(res.json.result?.isError).toBeUndefined();
    }

    const twentyFirst = await mcpCall(
      "room_say",
      { room_id: roomRate.id, text: "Rate msg 21", idempotency_key: "m3_rate_msg_0021" },
      headers,
    );
    expect(twentyFirst.json.result?.isError).toBe(true);
    expect(twentyFirst.json.result?.structuredContent?.code).toBe("RATE_LIMITED");
    expect(Number(twentyFirst.json.result?.structuredContent?.retry_after_ms ?? 0)).toBeGreaterThan(
      0,
    );
  });
});
