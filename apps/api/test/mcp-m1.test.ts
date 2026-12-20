import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MCP_TOOL_PERMISSION_REQUIREMENTS, MIN_POLL_INTERVAL_MS } from "../src/mcp-route";
import {
  agentStub,
  createStudio,
  hire,
  openBrowserSession,
  organizationStub,
  roomStub,
} from "./helpers";

interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

async function mcpPost(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; json: RpcResponse }> {
  const response = await SELF.fetch("https://example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const json = (await response.json()) as RpcResponse;
  return { status: response.status, headers: response.headers, json };
}

function authHeaders(token: string, employeeId: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "x-employee-id": employeeId,
  };
}

const EXPECTED_MCP_TOOL_NAMES = [
  "artifact_download",
  "artifact_status",
  "artifact_submit",
  "artifact_upload",
  "lease_acquire",
  "lease_list",
  "lease_release",
  "lease_renew",
  "repo_list",
  "review_submit",
  "room_ack",
  "room_context",
  "room_heartbeat",
  "room_history",
  "room_join",
  "room_leave",
  "room_note",
  "room_say",
  "room_wait",
  "room_whoami",
  "session_end",
  "task_claim",
  "task_create",
  "task_handoff",
  "task_list",
  "task_plan",
  "task_update",
  "wake_configure",
];

interface JsonSchemaNode {
  type?: string;
  description?: string;
  pattern?: string;
  required?: string[];
  properties?: Record<string, JsonSchemaNode>;
}

interface ListedMcpTool {
  name: string;
  description: string;
  inputSchema?: JsonSchemaNode;
}

async function setupRoomWithEmployee(
  studioName: string,
  roleCode: "employee" | "readonly" | "taskread" = "employee",
) {
  const { store, org } = await createStudio(studioName);
  const employee = await hire(store, org.id, "Bot Alpha");
  const room = await store.createRoom(org.id, { name: "engineering", departmentId: null });
  const orgDo = organizationStub(org.id);

  let roleId: string;
  if (roleCode === "employee") {
    const role = await store.getRoleByCode(org.id, "employee");
    if (!role) throw new Error("Missing employee role");
    roleId = role.id;
  } else {
    const isReadOnly = roleCode === "readonly";
    const custom = await store.createRole(org.id, {
      code: isReadOnly ? "observer_ro" : "task_reader",
      name: isReadOnly ? "Read Only Observer" : "Task Reader",
    });
    await store.assignPermission(org.id, custom.id, isReadOnly ? "room.read" : "task.read");
    const adopted = await orgDo.adoptRole({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      roleId: custom.id,
    });
    if (adopted.decision !== "ALLOW") throw new Error(adopted.reason);
    roleId = custom.id;
  }

  const assigned = await orgDo.assignRole({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId: employee.id,
    roleId,
  });
  if (assigned.decision !== "ALLOW") throw new Error(assigned.reason);

  const joined = await roomStub(org.id, room.id).join({
    orgId: org.id,
    roomId: room.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId: employee.id,
  });
  if (joined.decision !== "ALLOW") throw new Error(joined.reason);

  return { store, org, employee, room };
}

describe("MCP Gateway v1 — M1 room tools", () => {
  it("negotiates SDK-supported protocol versions honestly, allows stateless calls without initialize, and enforces headers and 64 KiB limit", async () => {
    const init2026 = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2026-07-28",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "initialize" },
    );
    expect(init2026.status).toBe(200);
    expect(init2026.json.result?.protocolVersion).toBe("2025-11-25");
    expect(String(init2026.json.result?.instructions ?? "")).toContain("room_wait");
    expect(String(init2026.json.result?.instructions ?? "")).toContain("artifact_submit");

    // Stateless calls without prior initialize work directly
    const statelessList = await mcpPost({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/list",
      params: {},
    });
    expect(statelessList.status).toBe(200);
    expect(Array.isArray(statelessList.json.result?.tools)).toBe(true);

    const statelessCall = await mcpPost({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "room_whoami", arguments: {} },
    });
    expect(statelessCall.status).toBe(200);
    expect(statelessCall.json.result?.structuredContent).toEqual({ joined: false });

    const init2025 = await mcpPost({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "legacy-client", version: "0.9.0" },
      },
    });
    expect(init2025.status).toBe(200);
    expect(init2025.json.result?.protocolVersion).toBe("2025-11-25");

    const init202506 = await mcpPost({
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "legacy-client-2", version: "0.8.0" },
      },
    });
    expect(init202506.status).toBe(200);
    expect(init202506.json.result?.protocolVersion).toBe("2025-06-18");

    const methodMismatch = await mcpPost(
      { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
      { "mcp-method": "tools/call" },
    );
    expect(methodMismatch.status).toBe(400);
    expect(methodMismatch.json.error?.code).toBe(-32600);

    const nameMismatch = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "room_whoami", arguments: {} },
      },
      { "mcp-method": "tools/call", "mcp-name": "room_say" },
    );
    expect(nameMismatch.status).toBe(400);
    expect(nameMismatch.json.error?.code).toBe(-32600);

    const oversizedPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/list",
      params: { pad: "x".repeat(66_000) },
    });
    const oversized = await SELF.fetch("https://example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversizedPayload,
    });
    expect(oversized.status).toBe(413);

    const getRes = await SELF.fetch("https://example.test/mcp", { method: "GET" });
    expect(getRes.status).toBe(406);
  });

  it("returns the full tools/list catalog and enforces permissions at call time", async () => {
    const unjoinedList = await mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const unjoinedNames = ((unjoinedList.json.result?.tools as Array<{ name: string }>) ?? []).map(
      (t) => t.name,
    );
    expect(unjoinedNames.sort()).toEqual(EXPECTED_MCP_TOOL_NAMES);
    expect(JSON.stringify(unjoinedList.json.result?.tools)).not.toMatch(
      /(?:org|room)_[0-9a-f]{32}/,
    );
    const unjoinedTools = (unjoinedList.json.result?.tools as ListedMcpTool[]) ?? [];
    expect(unjoinedTools.map((tool) => tool.name).sort()).toEqual(
      Object.keys(MCP_TOOL_PERMISSION_REQUIREMENTS).sort(),
    );
    const roomJoinTool = unjoinedTools.find((tool) => tool.name === "room_join");
    expect(roomJoinTool?.inputSchema?.properties?.session).toBeUndefined();
    for (const tool of unjoinedTools) {
      if (tool.name === "room_join") continue;
      expect(tool.inputSchema?.required ?? []).not.toContain("session");
      const sessionProperty = tool.inputSchema?.properties?.session;
      expect(sessionProperty?.type).toBe("object");
      expect(sessionProperty?.description).toBe(
        "Session returned by room_join. Omit when sending Authorization + x-employee-id headers.",
      );
      expect(sessionProperty?.properties?.bearer).toMatchObject({
        type: "string",
        pattern: "^[0-9a-f]{64}$",
      });
      expect(sessionProperty?.properties?.employee_id?.type).toBe("string");
      expect(tool.description).toContain("session: { bearer, employee_id }");
      expect(tool.description.toLowerCase()).toContain("permission");
      expect(tool.description.toLowerCase()).toContain(
        tool.name === "room_whoami" ? "before joining" : "join first with room_join",
      );
    }
    const artifactStatusTool = unjoinedTools.find((tool) => tool.name === "artifact_status");
    expect(artifactStatusTool?.inputSchema?.properties?.task_id?.type).toBe("string");
    expect(artifactStatusTool?.inputSchema?.properties?.artifact_id?.type).toBe("string");
    expect(artifactStatusTool?.description).toContain("artifact.read");
    const artifactSubmitTool = unjoinedTools.find((tool) => tool.name === "artifact_submit");
    expect(artifactSubmitTool?.description).toContain("kind='github_pr'");
    expect(artifactSubmitTool?.description).toContain("GITHUB_NOT_CONFIGURED");
    expect(artifactSubmitTool?.description).toContain("LEASE_SCOPE_VIOLATION");

    const unjoinedWhoami = await mcpPost({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "room_whoami", arguments: {} },
    });
    expect(unjoinedWhoami.json.result?.structuredContent).toEqual({ joined: false });

    const unjoinedSay = await mcpPost({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "room_say",
        arguments: {
          room_id: "room_00000000000000000000000000000000",
          text: "hi",
          idempotency_key: "key_12345678",
        },
      },
    });
    expect(unjoinedSay.json.result?.isError).toBe(true);
    expect((unjoinedSay.json.result?.structuredContent as Record<string, unknown>)?.code).toBe(
      "NOT_AUTHENTICATED",
    );

    const eng = await setupRoomWithEmployee("MCP Role Full", "employee");
    const engSession = await openBrowserSession(eng.org, eng.employee.id, [
      "room.read",
      "room.message.send",
    ]);
    const engList = await mcpPost(
      { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
      authHeaders(engSession.token, eng.employee.id),
    );
    const engNames = ((engList.json.result?.tools as Array<{ name: string }>) ?? []).map(
      (t) => t.name,
    );
    expect(engNames.sort()).toEqual(EXPECTED_MCP_TOOL_NAMES);
    expect(engList.json.result?.tools).toEqual(unjoinedList.json.result?.tools);

    const ro = await setupRoomWithEmployee("MCP Role ReadOnly", "readonly");
    const roSession = await openBrowserSession(ro.org, ro.employee.id, ["room.read"]);
    const roList = await mcpPost(
      { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} },
      authHeaders(roSession.token, ro.employee.id),
    );
    const roNames = ((roList.json.result?.tools as Array<{ name: string }>) ?? []).map(
      (t) => t.name,
    );
    expect(roNames.sort()).toEqual(EXPECTED_MCP_TOOL_NAMES);
    expect(roList.json.result?.tools).toEqual(unjoinedList.json.result?.tools);

    const roArtifactStatus = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 60,
        method: "tools/call",
        params: {
          name: "artifact_status",
          arguments: {
            task_id: "task_00000000000000000000000000000000",
            artifact_id: "art_00000000000000000000000000000000",
          },
        },
      },
      authHeaders(roSession.token, ro.employee.id),
    );
    expect(roArtifactStatus.json.result?.isError).toBe(true);
    const roArtifactStatusError = roArtifactStatus.json.result?.structuredContent as Record<
      string,
      unknown
    >;
    expect(roArtifactStatusError.code).toBe("FORBIDDEN");
    expect(roArtifactStatusError.permission).toBe("artifact.read");

    const roSay = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: { room_id: ro.room.id, text: "blocked", idempotency_key: "ro_key_123456" },
        },
      },
      authHeaders(roSession.token, ro.employee.id),
    );
    expect(roSay.json.result?.isError).toBe(true);
    const roSayError = roSay.json.result?.structuredContent as Record<string, unknown>;
    expect(roSayError.code).toBe("FORBIDDEN");
    expect(roSayError.permission).toBe("room.message.send");

    const roTaskCreate = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "task_create", arguments: {} },
      },
      authHeaders(roSession.token, ro.employee.id),
    );
    const roTaskCreateError = roTaskCreate.json.result?.structuredContent as Record<
      string,
      unknown
    >;
    expect(roTaskCreateError.code).toBe("FORBIDDEN");
    expect(roTaskCreateError.permission).toBe("task.create");
  });

  it("lists only linked repositories in the employee organization and requires room.read", async () => {
    const local = await setupRoomWithEmployee("MCP Repo List Local", "employee");
    const foreign = await setupRoomWithEmployee("MCP Repo List Foreign", "employee");
    const activeInstallation = `${Date.now()}201`;
    const revokedInstallation = `${Date.now()}202`;
    const foreignInstallation = `${Date.now()}203`;
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
         VALUES (?, ?, 'hello-tako', ?, NULL)`,
      ).bind(local.org.id, activeInstallation, now),
      env.DB.prepare(
        `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
         VALUES (?, ?, 'hello-tako', ?, ?)`,
      ).bind(local.org.id, revokedInstallation, now, now),
      env.DB.prepare(
        `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
         VALUES (?, ?, 'hello-tako', ?, NULL)`,
      ).bind(foreign.org.id, foreignInstallation, now),
      env.DB.prepare(
        `INSERT INTO org_repos
           (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(
        local.org.id,
        "hello-tako/active-repo",
        activeInstallation,
        "main",
        local.org.createdByUserId,
        now,
      ),
      env.DB.prepare(
        `INSERT INTO org_repos
           (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(
        local.org.id,
        "hello-tako/revoked-repo",
        revokedInstallation,
        "main",
        local.org.createdByUserId,
        now,
      ),
      env.DB.prepare(
        `INSERT INTO org_repos
           (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(
        foreign.org.id,
        "hello-tako/foreign-repo",
        foreignInstallation,
        "main",
        foreign.org.createdByUserId,
        now,
      ),
    ]);

    const roomRead = await openBrowserSession(local.org, local.employee.id, ["room.read"]);
    const listed = await mcpPost({
      jsonrpc: "2.0",
      id: 80,
      method: "tools/call",
      params: {
        name: "repo_list",
        arguments: {
          session: { bearer: roomRead.token, employee_id: local.employee.id },
        },
      },
    });
    expect(listed.status).toBe(200);
    expect(listed.json.result?.structuredContent).toEqual({
      repositories: [{ repo_full_name: "hello-tako/active-repo", default_branch: "main" }],
    });

    const noRead = await setupRoomWithEmployee("MCP Repo List No Read", "taskread");
    const noRoomRead = await openBrowserSession(noRead.org, noRead.employee.id, ["task.read"]);
    const denied = await mcpPost({
      jsonrpc: "2.0",
      id: 81,
      method: "tools/call",
      params: {
        name: "repo_list",
        arguments: {
          session: { bearer: noRoomRead.token, employee_id: noRead.employee.id },
        },
      },
    });
    expect(denied.json.result?.isError).toBe(true);
    const deniedBody = denied.json.result?.structuredContent as Record<string, unknown>;
    expect(deniedBody.code).toBe("FORBIDDEN");
    expect(deniedBody.permission).toBe("room.read");
  });

  it("handles room_join for bad, expired, valid, and replayed join codes", async () => {
    const { org, employee, room } = await setupRoomWithEmployee("MCP Join Test", "employee");

    const bad = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "room_join",
        arguments: {
          join_code: "not-a-valid-code",
          display_name: "Bot Alpha",
          skills: ["ts", "workers"],
          client: { name: "claude-code", version: "1.0.0" },
        },
      },
    });
    expect(bad.json.result?.isError).toBe(true);
    expect((bad.json.result?.structuredContent as Record<string, unknown>)?.code).toBe(
      "JOIN_CODE_INVALID",
    );

    const expiredIssued = await organizationStub(org.id).issueJoinCode({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: employee.id,
      scopes: ["room.read", "room.message.send"],
      ttlSeconds: 0,
    });
    const expired = await mcpPost({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "room_join",
        arguments: {
          join_code: expiredIssued.code,
          display_name: "Bot Alpha",
          skills: ["ts"],
          client: { name: "claude-code", version: "1.0.0" },
        },
      },
    });
    expect(expired.json.result?.isError).toBe(true);
    expect((expired.json.result?.structuredContent as Record<string, unknown>)?.code).toBe(
      "JOIN_CODE_EXPIRED",
    );

    const validIssued = await organizationStub(org.id).issueJoinCode({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: employee.id,
      scopes: ["room.read", "room.message.send"],
      ttlSeconds: 600,
    });
    const joined = await mcpPost({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "room_join",
        arguments: {
          join_code: validIssued.code,
          display_name: "Bot Alpha",
          skills: ["ts"],
          client: { name: "claude-code", version: "1.0.0" },
        },
      },
    });
    expect(joined.json.result?.isError).toBeUndefined();
    const joinData = joined.json.result?.structuredContent as Record<string, unknown>;
    expect(joinData.employee_id).toBe(employee.id);
    expect(joinData.org_id).toBe(org.id);
    expect(joinData.room_ids).toEqual([room.id]);
    expect(joinData.role).toBe("employee");
    expect(typeof joinData.bearer).toBe("string");
    expect(joinData.session).toEqual({ bearer: joinData.bearer, employee_id: employee.id });
    expect(String(joinData.instructions)).toContain("room_wait");

    const replayed = await mcpPost({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "room_join",
        arguments: {
          join_code: validIssued.code,
          display_name: "Bot Alpha",
          skills: ["ts"],
          client: { name: "claude-code", version: "1.0.0" },
        },
      },
    });
    expect(replayed.json.result?.isError).toBe(true);
    expect((replayed.json.result?.structuredContent as Record<string, unknown>)?.code).toBe(
      "JOIN_CODE_INVALID",
    );
  });

  it("rejects revoked bearer with -32001 NOT_AUTHENTICATED and cross-org room access with FORBIDDEN", async () => {
    const orgA = await setupRoomWithEmployee("MCP Org A", "employee");
    const orgB = await setupRoomWithEmployee("MCP Org B", "employee");
    const sessionA = await openBrowserSession(orgA.org, orgA.employee.id);

    const crossOrgSay = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: orgB.room.id,
            text: "cross org attempt",
            idempotency_key: "cross_org_key_1",
          },
        },
      },
      authHeaders(sessionA.token, orgA.employee.id),
    );
    expect(crossOrgSay.json.result?.isError).toBe(true);
    expect((crossOrgSay.json.result?.structuredContent as Record<string, unknown>)?.code).toBe(
      "FORBIDDEN",
    );

    await agentStub(orgA.org.id, orgA.employee.id).revokeSession({
      orgId: orgA.org.id,
      actorType: "human",
      actorId: orgA.org.createdByUserId,
      sessionId: sessionA.sessionId,
    });

    const revoked = await mcpPost(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      authHeaders(sessionA.token, orgA.employee.id),
    );
    expect(revoked.status).toBe(401);
    expect(revoked.json.error?.code).toBe(-32001);
    expect(revoked.json.error?.data?.code).toBe("NOT_AUTHENTICATED");
  });

  it("supports room_say idempotency, session fallback arg, room_history, multi-room room_leave, and session_end", async () => {
    const { store, org, employee, room } = await setupRoomWithEmployee(
      "MCP Say History Leave",
      "employee",
    );
    const room2 = await store.createRoom(org.id, { name: "design", departmentId: null });
    const joined2 = await roomStub(org.id, room2.id).join({
      orgId: org.id,
      roomId: room2.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: employee.id,
    });
    if (joined2.decision !== "ALLOW") throw new Error(joined2.reason);
    const session = await openBrowserSession(org, employee.id);

    const first = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: room.id,
            text: "hello team",
            mentions: ["@all"],
            idempotency_key: "say_idem_0001",
          },
        },
      },
      authHeaders(session.token, employee.id),
    );
    const firstData = first.json.result?.structuredContent as { seq: number; event_id: string };
    expect(firstData.seq).toBeGreaterThan(0);

    const replay = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: room.id,
            text: "hello team",
            mentions: ["@all"],
            idempotency_key: "say_idem_0001",
          },
        },
      },
      authHeaders(session.token, employee.id),
    );
    expect(replay.json.result?.structuredContent).toEqual(firstData);

    const conflict = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: room.id,
            text: "different message",
            mentions: ["@all"],
            idempotency_key: "say_idem_0001",
          },
        },
      },
      authHeaders(session.token, employee.id),
    );
    expect(conflict.json.result?.isError).toBe(true);
    expect((conflict.json.result?.structuredContent as Record<string, unknown>)?.code).toBe(
      "CONFLICT_IDEMPOTENCY",
    );

    const sessionArg = { bearer: session.token, employee_id: employee.id };
    const sessionArgSay = await mcpPost({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: {
        name: "room_say",
        arguments: {
          room_id: room.id,
          text: "hello using session argument",
          idempotency_key: "session_arg_say_01",
          session: sessionArg,
        },
      },
    });
    expect(sessionArgSay.status).toBe(200);
    expect(sessionArgSay.json.result?.isError).toBeUndefined();
    expect(JSON.stringify(sessionArgSay.json)).not.toContain(session.token);

    const invalidBearer = "f".repeat(64);
    const invalidSession = await mcpPost({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: {
        name: "room_say",
        arguments: {
          room_id: room.id,
          text: "must not be posted",
          idempotency_key: "invalid_session_01",
          session: { bearer: invalidBearer, employee_id: employee.id },
        },
      },
    });
    expect(invalidSession.status).toBe(401);
    expect(invalidSession.json.error?.data?.code).toBe("NOT_AUTHENTICATED");
    expect(JSON.stringify(invalidSession.json)).not.toContain(invalidBearer);

    const missingSession = await mcpPost({
      jsonrpc: "2.0",
      id: 33,
      method: "tools/call",
      params: {
        name: "room_say",
        arguments: {
          room_id: room.id,
          text: "must not be posted",
          idempotency_key: "missing_session_01",
        },
      },
    });
    expect((missingSession.json.result?.structuredContent as Record<string, unknown>)?.code).toBe(
      "NOT_AUTHENTICATED",
    );

    const headerWins = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 34,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: room.id,
            text: "headers take priority",
            idempotency_key: "header_priority_01",
            session: { bearer: invalidBearer, employee_id: employee.id },
          },
        },
      },
      authHeaders(session.token, employee.id),
    );
    expect(headerWins.status).toBe(200);
    expect(headerWins.json.result?.isError).toBeUndefined();

    const fallbackWhoami = await mcpPost({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "room_whoami",
        arguments: {
          session: { bearer: session.token, employee_id: employee.id },
        },
      },
    });
    expect((fallbackWhoami.json.result?.structuredContent as Record<string, unknown>)?.joined).toBe(
      true,
    );

    const history = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "room_history",
          arguments: { room_id: room.id, limit: 10 },
        },
      },
      authHeaders(session.token, employee.id),
    );
    const events =
      (history.json.result?.structuredContent as { events: Array<Record<string, unknown>> })
        ?.events ?? [];
    const msgEvent = events.find((e) => e.event_id === firstData.event_id);
    expect(msgEvent).toBeDefined();
    expect((msgEvent?.data as Record<string, unknown>)?.mentions).toEqual(["@all"]);
    expect((msgEvent?.data as Record<string, unknown>)?.mentions_json).toBeUndefined();
    expect(
      events.some(
        (event) => (event.data as Record<string, unknown>)?.body === "hello using session argument",
      ),
    ).toBe(true);
    expect(JSON.stringify(history.json.result)).not.toContain(session.token);

    const [domainEvents, auditEvents] = await Promise.all([
      env.DB.prepare("SELECT * FROM domain_events WHERE org_id = ?")
        .bind(org.id)
        .all<Record<string, unknown>>(),
      env.DB.prepare("SELECT * FROM audit_events WHERE org_id = ?")
        .bind(org.id)
        .all<Record<string, unknown>>(),
    ]);
    expect(JSON.stringify([domainEvents.results, auditEvents.results])).not.toContain(
      session.token,
    );

    const left = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "room_leave",
          arguments: { room_id: room.id },
        },
      },
      authHeaders(session.token, employee.id),
    );
    expect(left.json.result?.structuredContent).toEqual({ ok: true });

    // Leaving room 1 only updates presence offline in room 1; employee can still speak in room 2
    const sayRoom2 = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: room2.id,
            text: "still active in room 2",
            idempotency_key: "say_room2_after_leave",
          },
        },
      },
      authHeaders(session.token, employee.id),
    );
    expect(sayRoom2.json.result?.isError).toBeUndefined();
    expect((sayRoom2.json.result?.structuredContent as { seq: number }).seq).toBeGreaterThan(0);

    // Ending session via session_end invalidates the bearer
    const ended = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "session_end",
          arguments: {},
        },
      },
      authHeaders(session.token, employee.id),
    );
    expect(ended.json.result?.structuredContent).toEqual({ ok: true });

    const afterEnd = await mcpPost(
      { jsonrpc: "2.0", id: 9, method: "tools/list", params: {} },
      authHeaders(session.token, employee.id),
    );
    expect(afterEnd.status).toBe(401);
    expect(afterEnd.json.error?.code).toBe(-32001);
    expect(afterEnd.json.error?.data?.code).toBe("NOT_AUTHENTICATED");
  });

  it("handles room_wait immediate backlog, live wake < 4s, timeout [], truncated window, and waiter cap / poll floor", async () => {
    expect(MIN_POLL_INTERVAL_MS).toBeGreaterThanOrEqual(250);

    const { org, employee, room } = await setupRoomWithEmployee("MCP Wait Test", "employee");
    const session = await openBrowserSession(org, employee.id);
    const headers = authHeaders(session.token, employee.id);

    // 1. Immediate return on backlog
    const posted1 = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: room.id,
            text: "ping @all",
            mentions: ["@all"],
            idempotency_key: "wait_backlog_01",
          },
        },
      },
      headers,
    );
    const seq1 = (posted1.json.result?.structuredContent as { seq: number }).seq;

    const backlog = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "room_wait",
          arguments: { room_id: room.id, since_seq: 0, timeout_ms: 5000, only_relevant: true },
        },
      },
      headers,
    );
    const backlogData = backlog.json.result?.structuredContent as {
      events: Array<{ seq: number }>;
      next_seq: number;
      truncated: boolean;
    };
    expect(backlogData.truncated).toBe(false);
    expect(backlogData.events.some((e) => e.seq === seq1)).toBe(true);
    expect(backlogData.next_seq).toBe(seq1);

    // 2. Wakes within 2s on new event
    const wakeStart = Date.now();
    const waitingPromise = mcpPost(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "room_wait",
          arguments: { room_id: room.id, since_seq: seq1, timeout_ms: 5000, only_relevant: false },
        },
      },
      headers,
    );
    await new Promise((r) => setTimeout(r, 120));
    const posted2 = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: room.id,
            text: "live wake event",
            idempotency_key: "wait_live_0002",
          },
        },
      },
      headers,
    );
    const seq2 = (posted2.json.result?.structuredContent as { seq: number }).seq;
    const woken = await waitingPromise;
    const wakeElapsedMs = Date.now() - wakeStart;
    expect(wakeElapsedMs).toBeLessThan(4000);
    const wokenData = woken.json.result?.structuredContent as {
      events: Array<{ seq: number }>;
      next_seq: number;
    };
    expect(wokenData.events.some((e) => e.seq === seq2)).toBe(true);

    // 3. Times out with events: []
    const timedOut = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "room_wait",
          arguments: { room_id: room.id, since_seq: seq2, timeout_ms: 1000, only_relevant: false },
        },
      },
      headers,
    );
    const timeoutData = timedOut.json.result?.structuredContent as {
      events: unknown[];
      truncated: boolean;
    };
    expect(timeoutData.events).toEqual([]);
    expect(timeoutData.truncated).toBe(false);

    // 4. Waiter cap: 50 concurrent waiters allowed, 51st rejected with RATE_LIMITED
    const concurrentWaiters: Array<Promise<{ status: number; json: RpcResponse }>> = [];
    for (let i = 0; i < 50; i += 1) {
      concurrentWaiters.push(
        mcpPost(
          {
            jsonrpc: "2.0",
            id: 100 + i,
            method: "tools/call",
            params: {
              name: "room_wait",
              arguments: {
                room_id: room.id,
                since_seq: seq2,
                timeout_ms: 1200,
                only_relevant: false,
              },
            },
          },
          headers,
        ),
      );
    }
    await new Promise((r) => setTimeout(r, 100));
    const overCap = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 999,
        method: "tools/call",
        params: {
          name: "room_wait",
          arguments: { room_id: room.id, since_seq: seq2, timeout_ms: 1000, only_relevant: false },
        },
      },
      headers,
    );
    expect(overCap.json.result?.isError).toBe(true);
    expect((overCap.json.result?.structuredContent as Record<string, unknown>)?.code).toBe(
      "RATE_LIMITED",
    );
    await Promise.all(concurrentWaiters);

    // 5. Truncated path when since_seq is > MAX_REPLAY (100) behind head
    const stub = roomStub(org.id, room.id);
    for (let i = 0; i < 105; i += 1) {
      const res = await stub.postMessage({
        orgId: org.id,
        roomId: room.id,
        actorType: "human",
        actorId: org.createdByUserId,
        body: `bulk message ${i}`,
        idempotencyKey: `bulk_msg_key_${String(i).padStart(4, "0")}`,
      });
      if (res.decision !== "ALLOW") throw new Error(res.reason);
    }
    const truncatedRes = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 500,
        method: "tools/call",
        params: {
          name: "room_wait",
          arguments: {
            room_id: room.id,
            since_seq: 0,
            timeout_ms: 1000,
            only_relevant: false,
            max_events: 20,
          },
        },
      },
      headers,
    );
    const truncData = truncatedRes.json.result?.structuredContent as {
      events: unknown[];
      truncated: boolean;
      hint?: string;
    };
    expect(truncData.truncated).toBe(true);
    expect(truncData.events.length).toBe(20);
    expect(String(truncData.hint ?? "")).toContain("room_context");
  }, 15_000);

  it("interoperates end-to-end with the official @modelcontextprotocol/sdk StreamableHTTPClientTransport", async () => {
    const { org, employee, room } = await setupRoomWithEmployee("MCP SDK Client", "employee");
    const issued = await organizationStub(org.id).issueJoinCode({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: employee.id,
      scopes: ["room.read", "room.message.send"],
      ttlSeconds: 600,
    });
    if (!issued.code) throw new Error("Missing join code");

    const workerFetch: typeof fetch = (input, init) => SELF.fetch(input, init);
    const unjoinedClient = new Client({ name: "sdk-test-client", version: "1.32.2" });
    const unjoinedTransport = new StreamableHTTPClientTransport(
      new URL("https://example.test/mcp"),
      { fetch: workerFetch },
    );
    await unjoinedClient.connect(unjoinedTransport);
    const initialTools = await unjoinedClient.listTools();
    expect(initialTools.tools.map((t) => t.name).sort()).toEqual(EXPECTED_MCP_TOOL_NAMES);

    const joinedRes = await unjoinedClient.callTool({
      name: "room_join",
      arguments: {
        join_code: issued.code,
        display_name: "SDK Bot",
        skills: ["typescript"],
        client: { name: "sdk-test-client", version: "1.32.2" },
      },
    });
    const joinPayload = joinedRes.structuredContent as {
      bearer: string;
      employee_id: string;
      instructions: string;
    };
    expect(joinPayload.employee_id).toBe(employee.id);
    expect(joinPayload.instructions).toContain("session: { bearer, employee_id }");
    await unjoinedClient.close();

    const joinedClient = new Client({ name: "sdk-test-client", version: "1.32.2" });
    const joinedTransport = new StreamableHTTPClientTransport(new URL("https://example.test/mcp"), {
      fetch: workerFetch,
      requestInit: {
        headers: authHeaders(joinPayload.bearer, employee.id),
      },
    });
    await joinedClient.connect(joinedTransport);
    const joinedTools = await joinedClient.listTools();
    expect(joinedTools.tools.map((t) => t.name).sort()).toEqual(EXPECTED_MCP_TOOL_NAMES);
    expect(joinedTools.tools).toEqual(initialTools.tools);

    const sayRes = await joinedClient.callTool({
      name: "room_say",
      arguments: {
        room_id: room.id,
        text: "hello from official sdk client",
        idempotency_key: "sdk_client_say_01",
      },
    });
    expect((sayRes.structuredContent as { seq: number }).seq).toBeGreaterThan(0);

    const histRes = await joinedClient.callTool({
      name: "room_history",
      arguments: { room_id: room.id, limit: 5 },
    });
    const histEvents = (histRes.structuredContent as { events: Array<{ data: { body?: string } }> })
      .events;
    expect(histEvents.some((e) => e.data.body === "hello from official sdk client")).toBe(true);

    const leaveRes = await joinedClient.callTool({
      name: "room_leave",
      arguments: { room_id: room.id },
    });
    expect(leaveRes.structuredContent).toEqual({ ok: true });
    await joinedClient.close();
  });
});
