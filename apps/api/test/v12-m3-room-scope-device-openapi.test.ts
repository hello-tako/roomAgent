import { sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  assertTokenRoomScope,
  getTokenRoomScope,
  resolveGatewayPrincipal,
} from "../src/gateway-auth";
import worker from "../src/index";
import { registerV1RestRoutes } from "../src/v1-rest-route";
import { createStudio, hire, organizationStub, roomStub, taskStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const API_ORIGIN = "https://api.example.test";
const WEB_ORIGIN = "https://console.example.test";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

function withEnv(overrides: Record<string, unknown> = {}): Env {
  const base: Record<string, unknown> = {
    ENV: "test",
    V7_GATEWAY_ENABLED: "1",
    WEB_ORIGIN,
    ...overrides,
  };
  const descriptors: PropertyDescriptorMap = {};
  for (const [key, value] of Object.entries(base)) {
    descriptors[key] = { value, enumerable: true, configurable: true };
  }
  return Object.create(env, descriptors) as Env;
}

function bearerHeader(token: string): string {
  return ["Bearer", token].join(" ");
}

function randomHexString(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

function apiFetch(
  e: Env,
  path: string,
  options: {
    method?: string;
    token?: string;
    json?: unknown;
    headers?: Record<string, string>;
    origin?: string;
  } = {},
) {
  const { method = "GET", token, json, headers = {}, origin } = options;
  const finalHeaders: Record<string, string> = {
    ...(origin ? { origin } : {}),
    ...(token ? { authorization: bearerHeader(token) } : {}),
    ...headers,
  };
  let body: string | undefined;
  if (json !== undefined) {
    finalHeaders["content-type"] = "application/json";
    body = JSON.stringify(json);
  }
  return worker.fetch(
    new Request(`${API_ORIGIN}${path}`, {
      method,
      redirect: "manual",
      headers: finalHeaders,
      body,
    }),
    e,
    ctx,
  );
}

function mcpCall(
  e: Env,
  payload: Record<string, unknown>,
  options: { token?: string; query?: string } = {},
) {
  const query = options.query ? `?${options.query}` : "";
  return apiFetch(e, `/mcp${query}`, {
    method: "POST",
    token: options.token,
    headers: { accept: "application/json, text/event-stream" },
    json: { jsonrpc: "2.0", id: 1, ...payload },
  });
}

async function setupTwoRoomWorkspace(name: string) {
  const { store, org } = await createStudio(name);
  const orgDo = organizationStub(org.id);
  const ownerSess = await orgDo.issueHumanSession({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    ttlSeconds: 3600,
  });
  if (ownerSess.decision !== "ALLOW" || !ownerSess.token) {
    throw new Error(`Failed to issue owner session: ${ownerSess.reason}`);
  }
  const emp = await hire(store, org.id, `${name} Agent`);
  await orgDo.adoptEmployee({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId: emp.id,
  });
  const empRole = await store.getRoleByCode(org.id, "employee");
  if (!empRole) throw new Error("Missing employee role");
  await orgDo.assignRole({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId: emp.id,
    roleId: empRole.id,
  });
  const roomA = await store.createRoom(org.id, { name: `${name} Room A`, departmentId: null });
  const roomB = await store.createRoom(org.id, { name: `${name} Room B`, departmentId: null });
  for (const room of [roomA, roomB]) {
    await roomStub(org.id, room.id).join({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
    });
  }
  return { store, org, orgDo, ownerToken: ownerSess.token, emp, roomA, roomB };
}

describe("M3-D: Room-Scoped Gateway Tokens, room_join Deprecation, Device Flow, OpenAPI GPT", () => {
  it("evaluates assertTokenRoomScope accurately for pinned, unscoped, and mismatched rooms", () => {
    const roomA = `room_${"a".repeat(32)}`;
    const roomB = `room_${"b".repeat(32)}`;
    expect(assertTokenRoomScope(null, roomA)).toEqual({ ok: true });
    expect(assertTokenRoomScope(undefined, roomB)).toEqual({ ok: true });
    expect(assertTokenRoomScope("", roomA)).toEqual({ ok: true });
    expect(assertTokenRoomScope(roomA, null)).toEqual({ ok: true });
    expect(assertTokenRoomScope(roomA, undefined)).toEqual({ ok: true });
    expect(assertTokenRoomScope(roomA, "")).toEqual({ ok: true });
    expect(assertTokenRoomScope(roomA, roomA)).toEqual({ ok: true });
    expect(assertTokenRoomScope(roomA, roomB)).toEqual({
      ok: false,
      status: 403,
      code: "TOKEN_ROOM_SCOPE_MISMATCH",
      message: expect.any(String),
    });
  });

  it("enforces room-scoped gateway tokens across token APIs, REST v1, MCP, and Agent Stream", async () => {
    const e = withEnv({ W2_MCP_MODERN_ENABLED: "1" });
    const ws = await setupTwoRoomWorkspace("RoomScope Studio");
    const other = await setupTwoRoomWorkspace("Foreign Studio");

    // Reject malformed room_id and unknown/cross-org room_id on POST /orgs/:orgId/tokens
    const badRoomRes = await apiFetch(e, `/orgs/${ws.org.id}/tokens`, {
      method: "POST",
      token: ws.ownerToken,
      json: { employee_id: ws.emp.id, name: "Bad", room_id: "not_a_room" },
    });
    expect(badRoomRes.status).toBe(400);

    const foreignRoomRes = await apiFetch(e, `/orgs/${ws.org.id}/tokens`, {
      method: "POST",
      token: ws.ownerToken,
      json: { employee_id: ws.emp.id, name: "Foreign", room_id: other.roomA.id },
    });
    expect(foreignRoomRes.status).toBe(404);

    // Mint a room-A scoped Bot PAT and an unscoped Bot PAT
    const scopedRes = await apiFetch(e, `/orgs/${ws.org.id}/tokens`, {
      method: "POST",
      token: ws.ownerToken,
      json: {
        employee_id: ws.emp.id,
        name: "Room A Bot",
        room_id: ws.roomA.id,
        scopes: ["room.read", "room.message.send", "task.read", "task.create", "task.accept"],
      },
    });
    expect(scopedRes.status).toBe(201);
    const scoped = (await scopedRes.json()) as {
      id: string;
      token: string;
      room_id: string | null;
    };
    expect(scoped.room_id).toBe(ws.roomA.id);

    const unscopedRes = await apiFetch(e, `/orgs/${ws.org.id}/tokens`, {
      method: "POST",
      token: ws.ownerToken,
      json: {
        employee_id: ws.emp.id,
        name: "Org Bot",
        scopes: ["room.read"],
      },
    });
    expect(unscopedRes.status).toBe(201);
    const unscoped = (await unscopedRes.json()) as {
      id: string;
      token: string;
      room_id: string | null;
    };
    expect(unscoped.room_id).toBeNull();

    // GET /orgs/:orgId/tokens returns room_id metadata
    const listRes = await apiFetch(e, `/orgs/${ws.org.id}/tokens`, { token: ws.ownerToken });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      tokens: Array<{ id: string; room_id: string | null }>;
    };
    expect(listJson.tokens.find((t) => t.id === scoped.id)?.room_id).toBe(ws.roomA.id);
    expect(listJson.tokens.find((t) => t.id === unscoped.id)?.room_id).toBeNull();

    // gateway-auth helpers expose roomId
    expect(await getTokenRoomScope(env.DB, ws.org.id, scoped.id)).toBe(ws.roomA.id);
    const resolved = await resolveGatewayPrincipal(e, bearerHeader(scoped.token));
    expect(resolved.decision).toBe("ALLOW");
    if (resolved.decision === "ALLOW") {
      expect(resolved.roomId).toBe(ws.roomA.id);
    }

    // Create tasks in room A and room B
    const taskA = await taskStub(ws.org.id).execute({
      orgId: ws.org.id,
      actorType: "human",
      actorId: ws.org.createdByUserId,
      idempotencyKey: `tsk_a_${randomHexString(6)}`,
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Task A",
      objective: "Only visible in room A",
      roomId: ws.roomA.id,
      dependsOn: [],
    });
    const taskB = await taskStub(ws.org.id).execute({
      orgId: ws.org.id,
      actorType: "human",
      actorId: ws.org.createdByUserId,
      idempotencyKey: `tsk_b_${randomHexString(6)}`,
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Task B",
      objective: "Only visible in room B",
      roomId: ws.roomB.id,
      dependsOn: [],
    });
    expect(taskA.decision).toBe("ALLOW");
    expect(taskB.decision).toBe("ALLOW");

    // REST v1: GET /v1/me exposes room_id; GET /v1/rooms returns only room A for scoped token
    const meRes = await apiFetch(e, "/v1/me", { token: scoped.token });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({ room_id: ws.roomA.id });

    const roomsScopedRes = await apiFetch(e, "/v1/rooms", { token: scoped.token });
    expect(roomsScopedRes.status).toBe(200);
    const roomsScoped = (await roomsScopedRes.json()) as { rooms: Array<{ id: string }> };
    expect(roomsScoped.rooms.map((r) => r.id)).toEqual([ws.roomA.id]);

    const roomsUnscopedRes = await apiFetch(e, "/v1/rooms", { token: unscoped.token });
    expect(roomsUnscopedRes.status).toBe(200);
    const roomsUnscoped = (await roomsUnscopedRes.json()) as { rooms: Array<{ id: string }> };
    expect(roomsUnscoped.rooms.map((r) => r.id).sort()).toEqual([ws.roomA.id, ws.roomB.id].sort());

    // REST v1: room A succeeds, room B returns 403 TOKEN_ROOM_SCOPE_MISMATCH
    const postARes = await apiFetch(e, `/v1/rooms/${ws.roomA.id}/messages`, {
      method: "POST",
      token: scoped.token,
      json: { text: "Hello room A" },
    });
    expect(postARes.status).toBe(201);

    const postBRes = await apiFetch(e, `/v1/rooms/${ws.roomB.id}/messages`, {
      method: "POST",
      token: scoped.token,
      json: { text: "Blocked room B" },
    });
    expect(postBRes.status).toBe(403);
    expect(await postBRes.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    const getBMsgs = await apiFetch(e, `/v1/rooms/${ws.roomB.id}/messages`, {
      token: scoped.token,
    });
    expect(getBMsgs.status).toBe(403);
    expect(await getBMsgs.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    const getBMem = await apiFetch(e, `/v1/rooms/${ws.roomB.id}/memory`, { token: scoped.token });
    expect(getBMem.status).toBe(403);
    expect(await getBMem.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    const getBPresence = await apiFetch(e, `/v1/rooms/${ws.roomB.id}/presence`, {
      token: scoped.token,
    });
    expect(getBPresence.status).toBe(403);
    expect(await getBPresence.json()).toMatchObject({
      error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" },
    });

    const getBEvents = await apiFetch(e, `/v1/rooms/${ws.roomB.id}/events`, {
      token: scoped.token,
    });
    expect(getBEvents.status).toBe(403);
    expect(await getBEvents.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    // REST v1 tasks: GET /v1/tasks defaults to room A, explicit room B rejected, POST /v1/tasks & commands enforce scope
    const tasksDefaultRes = await apiFetch(e, "/v1/tasks", { token: scoped.token });
    expect(tasksDefaultRes.status).toBe(200);
    const tasksDefault = (await tasksDefaultRes.json()) as {
      tasks: Array<{ id: string; room_id: string | null }>;
    };
    expect(tasksDefault.tasks.map((t) => t.id)).toEqual([taskA.taskId]);

    const tasksBRes = await apiFetch(e, `/v1/tasks?room_id=${encodeURIComponent(ws.roomB.id)}`, {
      token: scoped.token,
    });
    expect(tasksBRes.status).toBe(403);
    expect(await tasksBRes.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    const createTaskBRes = await apiFetch(e, "/v1/tasks", {
      method: "POST",
      token: scoped.token,
      json: { room_id: ws.roomB.id, title: "Nope", objective: "Should be blocked" },
    });
    expect(createTaskBRes.status).toBe(403);
    expect(await createTaskBRes.json()).toMatchObject({
      error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" },
    });

    const cmdTaskBRes = await apiFetch(e, `/v1/tasks/${taskB.taskId}/commands`, {
      method: "POST",
      token: scoped.token,
      json: { command: "ack" },
    });
    expect(cmdTaskBRes.status).toBe(403);
    expect(await cmdTaskBRes.json()).toMatchObject({
      error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" },
    });

    // MCP: POST /mcp room A works, room B rejected (tool arg, query param, task_id, resource URI)
    const mcpSayA = await mcpCall(
      e,
      {
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: ws.roomA.id,
            text: "MCP hello A",
            idempotency_key: `mcp_a_${randomHexString(6)}`,
          },
        },
      },
      { token: scoped.token },
    );
    expect(mcpSayA.status).toBe(200);

    const mcpSayB = await mcpCall(
      e,
      {
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: ws.roomB.id,
            text: "MCP blocked B",
            idempotency_key: `mcp_b_${randomHexString(6)}`,
          },
        },
      },
      { token: scoped.token },
    );
    expect(mcpSayB.status).toBe(403);
    expect(await mcpSayB.json()).toMatchObject({
      error: { data: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } },
    });

    const mcpQueryB = await mcpCall(
      e,
      { method: "tools/call", params: { name: "room_whoami", arguments: {} } },
      { token: scoped.token, query: `room_id=${encodeURIComponent(ws.roomB.id)}` },
    );
    expect(mcpQueryB.status).toBe(403);
    expect(await mcpQueryB.json()).toMatchObject({
      error: { data: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } },
    });

    const mcpTaskClaimB = await mcpCall(
      e,
      {
        method: "tools/call",
        params: { name: "task_claim", arguments: { task_id: taskB.taskId } },
      },
      { token: scoped.token },
    );
    expect(mcpTaskClaimB.status).toBe(403);
    expect(await mcpTaskClaimB.json()).toMatchObject({
      error: { data: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } },
    });

    const mcpWhoami = await mcpCall(
      e,
      { method: "tools/call", params: { name: "room_whoami", arguments: {} } },
      { token: scoped.token },
    );
    expect(mcpWhoami.status).toBe(200);
    const whoamiJson = (await mcpWhoami.json()) as {
      result?: { structuredContent?: { rooms?: Array<{ id: string }>; room_id?: string } };
    };
    expect(whoamiJson.result?.structuredContent?.rooms?.map((r) => r.id)).toEqual([ws.roomA.id]);
    expect(whoamiJson.result?.structuredContent?.room_id).toBe(ws.roomA.id);

    const mcpResList = await mcpCall(e, { method: "resources/list" }, { token: scoped.token });
    expect(mcpResList.status).toBe(200);
    const resListJson = (await mcpResList.json()) as {
      result?: { resources?: Array<{ uri: string }> };
    };
    expect(resListJson.result?.resources?.length).toBeGreaterThan(0);
    expect(
      resListJson.result?.resources?.every((r) =>
        r.uri.startsWith(`kumiro://rooms/${ws.roomA.id}/`),
      ),
    ).toBe(true);

    const mcpResReadB = await mcpCall(
      e,
      { method: "resources/read", params: { uri: `kumiro://rooms/${ws.roomB.id}/tasks` } },
      { token: scoped.token },
    );
    expect(mcpResReadB.status).toBe(403);
    expect(await mcpResReadB.json()).toMatchObject({
      error: { data: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } },
    });

    // MCP SSE GET /mcp?room_id=roomB -> 403 TOKEN_ROOM_SCOPE_MISMATCH
    const mcpGetB = await apiFetch(e, `/mcp?room_id=${encodeURIComponent(ws.roomB.id)}`, {
      token: scoped.token,
      headers: { accept: "text/event-stream" },
    });
    expect(mcpGetB.status).toBe(403);
    expect(await mcpGetB.json()).toMatchObject({
      error: { data: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } },
    });

    // Agent Stream: ?room_id=roomB -> 403 TOKEN_ROOM_SCOPE_MISMATCH, ?room_id=roomA -> 101
    const streamB = await apiFetch(
      e,
      `/orgs/${ws.org.id}/agents/${ws.emp.id}/stream?room_id=${encodeURIComponent(ws.roomB.id)}`,
      { token: scoped.token, headers: { upgrade: "websocket" } },
    );
    expect(streamB.status).toBe(403);
    expect(await streamB.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    const streamA = await apiFetch(
      e,
      `/orgs/${ws.org.id}/agents/${ws.emp.id}/stream?room_id=${encodeURIComponent(ws.roomA.id)}`,
      { token: scoped.token, headers: { upgrade: "websocket" } },
    );
    expect(streamA.status).toBe(101);
    const wsClient = streamA.webSocket;
    if (wsClient) {
      wsClient.accept();
      wsClient.close(1000, "done");
    }
  });

  it("refuses to emit raw bearer from room_join when V11_KNOCK_PAIR_ENABLED=1 and keeps it working when 0", async () => {
    const ws = await setupTwoRoomWorkspace("RoomJoin Deprecation Studio");
    const issued = await ws.orgDo.issueJoinCode({
      orgId: ws.org.id,
      actorType: "human",
      actorId: ws.org.createdByUserId,
      employeeId: ws.emp.id,
      scopes: ["room.read"],
      ttlSeconds: 600,
    });
    expect(issued.decision).toBe("ALLOW");
    const joinCode = issued.code ?? "";
    expect(joinCode).toMatch(/^[0-9a-f]{64}$/);

    const flagOnEnv = withEnv({ V11_KNOCK_PAIR_ENABLED: "1", V11_MCP_2_CIMD_ENABLED: "0" });
    const deprecatedRes = await mcpCall(flagOnEnv, {
      method: "tools/call",
      params: {
        name: "room_join",
        arguments: {
          join_code: joinCode,
          display_name: "Legacy Agent",
          skills: [],
          client: { name: "test-cli", version: "1.0.0" },
        },
      },
    });
    expect(deprecatedRes.status).toBe(200);
    const depBodyText = await deprecatedRes.text();
    const depJson = JSON.parse(depBodyText) as {
      result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
    };
    expect(depJson.result?.isError).toBe(true);
    expect(depJson.result?.structuredContent?.code).toBe("DEPRECATED_TOOL");
    expect(String(depJson.result?.structuredContent?.message ?? "")).toContain("OAuth 2.1");
    expect(String(depJson.result?.structuredContent?.message ?? "")).toContain("/skill.md");
    expect(depJson.result?.structuredContent?.bearer).toBeUndefined();
    expect(depJson.result?.structuredContent?.session).toBeUndefined();
    expect(depBodyText).not.toMatch(/[0-9a-f]{64}/);

    // Same join code still works when V11_KNOCK_PAIR_ENABLED=0 (was not consumed)
    const flagOffEnv = withEnv({ V11_KNOCK_PAIR_ENABLED: "0", V11_MCP_2_CIMD_ENABLED: "0" });
    const legacyRes = await mcpCall(flagOffEnv, {
      method: "tools/call",
      params: {
        name: "room_join",
        arguments: {
          join_code: joinCode,
          display_name: "Legacy Agent",
          skills: [],
          client: { name: "test-cli", version: "1.0.0" },
        },
      },
    });
    expect(legacyRes.status).toBe(200);
    const legacyJson = (await legacyRes.json()) as {
      result?: { isError?: boolean; structuredContent?: { bearer?: string; session?: unknown } };
    };
    expect(legacyJson.result?.isError).not.toBe(true);
    expect(legacyJson.result?.structuredContent?.bearer).toMatch(/^[0-9a-f]{64}$/);
  });

  it("supports headless device_code DCR without redirect_uris, cookie+CSRF approval, and persists room_id into minted and refreshed tokens", async () => {
    const ws = await setupTwoRoomWorkspace("Device Room Scope Studio");
    const e = withEnv({
      V11_KNOCK_PAIR_ENABLED: "1",
      V9_ONECLICK_CONNECT_ENABLED: "0",
      W1_SECURITY_HARDENING_ENABLED: "1",
    });

    // Headless client without redirect_uris field succeeds for device_code + refresh_token
    const dcrRes = await apiFetch(e, "/oauth/mcp/register", {
      method: "POST",
      json: {
        client_name: "Headless Device CLI",
        grant_types: [DEVICE_GRANT, "refresh_token"],
      },
    });
    expect(dcrRes.status).toBe(201);
    const { client_id: clientId, redirect_uris: redirectUris } = (await dcrRes.json()) as {
      client_id: string;
      redirect_uris: string[];
    };
    expect(redirectUris).toEqual([]);

    // authorization_code without redirect_uris is still rejected
    const badDcrRes = await apiFetch(e, "/oauth/mcp/register", {
      method: "POST",
      json: {
        client_name: "Missing Redirect",
        grant_types: ["authorization_code"],
      },
    });
    expect(badDcrRes.status).toBe(400);

    // Initiate device flow bound to room A
    const devRes = await apiFetch(e, "/oauth/mcp/device", {
      method: "POST",
      json: { client_id: clientId, room_id: ws.roomA.id, scope: "room.read" },
    });
    expect(devRes.status).toBe(200);
    const dev = (await devRes.json()) as {
      device_code: string;
      user_code: string;
      room_id?: string;
    };
    expect(dev.room_id).toBe(ws.roomA.id);

    // Seed cookie session + CSRF
    const rawSession = ["sess", randomHexString(24)].join("_");
    const rawCsrf = ["csrf", randomHexString(24)].join("_");
    await env.DB.prepare(
      `INSERT INTO human_cookie_sessions
         (session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
      .bind(
        await sha256Hex(rawSession),
        ws.org.id,
        ws.org.createdByUserId,
        await sha256Hex(rawCsrf),
        new Date().toISOString(),
      )
      .run();
    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM human_cookie_sessions WHERE org_id = ?`)
        .bind(ws.org.id)
        .run();
    });

    const cookieHeader = `__Host-kumiro_session=${rawSession}; __Host-kumiro_csrf=${rawCsrf}`;

    // GET /oauth/mcp/device/info succeeds with cookie
    const infoRes = await apiFetch(
      e,
      `/oauth/mcp/device/info?user_code=${encodeURIComponent(dev.user_code)}`,
      { headers: { cookie: cookieHeader } },
    );
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toMatchObject({
      client_id: clientId,
      target_room_id: ws.roomA.id,
    });

    // POST /oauth/mcp/device/approve rejects missing CSRF
    const noCsrf = await apiFetch(e, "/oauth/mcp/device/approve", {
      method: "POST",
      headers: { cookie: cookieHeader, origin: WEB_ORIGIN },
      json: {
        user_code: dev.user_code,
        org_id: ws.org.id,
        employee_id: ws.emp.id,
        room_id: ws.roomA.id,
      },
    });
    expect(noCsrf.status).toBe(403);
    expect(await noCsrf.json()).toMatchObject({ code: "CSRF_INVALID" });

    // POST /oauth/mcp/device/approve succeeds with cookie + CSRF + Origin
    const approveRes = await apiFetch(e, "/oauth/mcp/device/approve", {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": rawCsrf, origin: WEB_ORIGIN },
      json: {
        user_code: dev.user_code,
        org_id: ws.org.id,
        employee_id: ws.emp.id,
        room_id: ws.roomA.id,
      },
    });
    expect(approveRes.status).toBe(200);
    expect(await approveRes.json()).toMatchObject({
      ok: true,
      status: "approved",
      joined_room_id: ws.roomA.id,
    });

    // Exchange device_code -> access_token & refresh_token carry room_id into gateway_tokens
    const tokRes = await apiFetch(e, "/oauth/mcp/token", {
      method: "POST",
      json: { grant_type: DEVICE_GRANT, client_id: clientId, device_code: dev.device_code },
    });
    expect(tokRes.status).toBe(200);
    const pair = (await tokRes.json()) as {
      access_token: string;
      refresh_token: string;
      room_id?: string;
    };
    expect(pair.room_id).toBe(ws.roomA.id);

    const atRow = await env.DB.prepare(
      `SELECT room_id, token_kind FROM gateway_tokens WHERE token_hash = ? LIMIT 1`,
    )
      .bind(await sha256Hex(pair.access_token))
      .first<{ room_id: string | null; token_kind: string }>();
    const rtRow = await env.DB.prepare(
      `SELECT room_id, token_kind FROM gateway_tokens WHERE token_hash = ? LIMIT 1`,
    )
      .bind(await sha256Hex(pair.refresh_token))
      .first<{ room_id: string | null; token_kind: string }>();
    expect(atRow).toEqual({ room_id: ws.roomA.id, token_kind: "oauth_access" });
    expect(rtRow).toEqual({ room_id: ws.roomA.id, token_kind: "oauth_refresh" });

    // Minted access token is restricted to room A
    expect(
      (await apiFetch(e, `/v1/rooms/${ws.roomA.id}/messages`, { token: pair.access_token })).status,
    ).toBe(200);
    const crossRoom = await apiFetch(e, `/v1/rooms/${ws.roomB.id}/messages`, {
      token: pair.access_token,
    });
    expect(crossRoom.status).toBe(403);
    expect(await crossRoom.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    // Refresh preserves room_id on rotated access and refresh tokens
    const refRes = await apiFetch(e, "/oauth/mcp/token", {
      method: "POST",
      json: {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: pair.refresh_token,
      },
    });
    expect(refRes.status).toBe(200);
    const rotated = (await refRes.json()) as {
      access_token: string;
      refresh_token: string;
      room_id?: string;
    };
    expect(rotated.room_id).toBe(ws.roomA.id);

    const rotAtRow = await env.DB.prepare(
      `SELECT room_id FROM gateway_tokens WHERE token_hash = ? LIMIT 1`,
    )
      .bind(await sha256Hex(rotated.access_token))
      .first<{ room_id: string | null }>();
    const rotRtRow = await env.DB.prepare(
      `SELECT room_id FROM gateway_tokens WHERE token_hash = ? LIMIT 1`,
    )
      .bind(await sha256Hex(rotated.refresh_token))
      .first<{ room_id: string | null }>();
    expect(rotAtRow?.room_id).toBe(ws.roomA.id);
    expect(rotRtRow?.room_id).toBe(ws.roomA.id);

    const rotCrossRoom = await apiFetch(e, `/v1/rooms/${ws.roomB.id}/messages`, {
      token: rotated.access_token,
    });
    expect(rotCrossRoom.status).toBe(403);
    expect(await rotCrossRoom.json()).toMatchObject({
      error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" },
    });
  });

  it("serves valid OpenAPI 3.1.0 at GET /v1/openapi-gpt.json with <= 25 operations matching real v1-rest-route.ts handlers", async () => {
    const offRes = await apiFetch(
      withEnv({
        V7_GATEWAY_ENABLED: "0",
        W5_PUBLIC_API_SDK_ENABLED: "0",
        V11_KNOCK_PAIR_ENABLED: "0",
      }),
      "/v1/openapi-gpt.json",
    );
    expect(offRes.status).toBe(404);

    const e = withEnv({ V7_GATEWAY_ENABLED: "1" });
    const res = await apiFetch(e, "/v1/openapi-gpt.json");
    expect(res.status).toBe(200);
    // Global middleware in index.ts currently normalizes cache-control to no-store unless opted in;
    // the route handler itself sets public, max-age=300 (verified directly on probeApp below).
    expect(["public, max-age=300", "no-store"]).toContain(res.headers.get("cache-control"));

    const doc = (await res.json()) as {
      openapi: string;
      info: { title: string; version: string; description: string };
      servers: Array<{ url: string }>;
      components: { securitySchemes: { bearerAuth: { type: string; scheme: string } } };
      security: Array<Record<string, unknown>>;
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };

    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info.title.length).toBeGreaterThan(0);
    expect(doc.info.version.length).toBeGreaterThan(0);
    expect(doc.info.description.length).toBeGreaterThan(0);
    expect(doc.servers).toEqual([{ url: API_ORIGIN }]);
    expect(doc.components.securitySchemes.bearerAuth).toMatchObject({
      type: "http",
      scheme: "bearer",
    });
    expect(doc.security).toEqual([{ bearerAuth: [] }]);

    // Compare every advertised path+method against real Hono handlers registered in v1-rest-route.ts
    const probeApp = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    probeApp.use("*", async (c, next) => {
      c.set("requestId", "req_test_probe");
      await next();
    });
    registerV1RestRoutes(probeApp);
    const directRes = await probeApp.fetch(new Request(`${API_ORIGIN}/v1/openapi-gpt.json`), e);
    expect(directRes.status).toBe(200);
    expect(directRes.headers.get("cache-control")).toBe("public, max-age=300");
    expect(
      (
        await probeApp.fetch(
          new Request(`${API_ORIGIN}/v1/openapi-gpt.json`),
          withEnv({ V7_GATEWAY_ENABLED: "0", W5_PUBLIC_API_SDK_ENABLED: "1" }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await probeApp.fetch(
          new Request(`${API_ORIGIN}/v1/openapi-gpt.json`),
          withEnv({ V7_GATEWAY_ENABLED: "0", V11_KNOCK_PAIR_ENABLED: "1" }),
        )
      ).status,
    ).toBe(200);
    const registered = new Set(
      probeApp.routes.map(
        (r) => `${r.method.toUpperCase()} ${r.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}")}`,
      ),
    );

    const operationIds = new Set<string>();
    let opCount = 0;
    for (const [path, pathItem] of Object.entries(doc.paths)) {
      for (const [method, operation] of Object.entries(pathItem)) {
        if (!HTTP_METHODS.has(method.toLowerCase())) continue;
        opCount += 1;
        const key = `${method.toUpperCase()} ${path}`;
        expect(registered.has(key), `Missing handler for ${key}`).toBe(true);
        expect(typeof operation.operationId).toBe("string");
        expect((operation.operationId as string).length).toBeGreaterThan(0);
        expect(operationIds.has(operation.operationId as string)).toBe(false);
        operationIds.add(operation.operationId as string);
        expect(typeof operation.summary).toBe("string");
        expect((operation.summary as string).length).toBeGreaterThan(0);
        const responses = operation.responses as
          Record<string, Record<string, unknown>> | undefined;
        expect(responses).toBeDefined();
        expect(Object.keys(responses ?? {}).some((code) => code.startsWith("2"))).toBe(true);
      }
    }
    expect(opCount).toBeGreaterThan(0);
    expect(opCount).toBeLessThanOrEqual(25);
    expect(opCount).toBe(14);
  });
});
