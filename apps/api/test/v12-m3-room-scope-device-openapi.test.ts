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
    expect(opCount).toBe(15);
    expect(doc.paths["/v1/rooms/{roomId}/catchup"]?.get).toBeDefined();
    const postMsgResponses = doc.paths["/v1/rooms/{roomId}/messages"]?.post?.responses as
      Record<string, unknown> | undefined;
    expect(postMsgResponses?.["202"]).toBeDefined();

    // Respects configured API_ORIGIN when set
    const customOriginRes = await apiFetch(
      withEnv({ V7_GATEWAY_ENABLED: "1", API_ORIGIN: "https://api.kumiro.dev" }),
      "/v1/openapi-gpt.json",
    );
    expect(customOriginRes.status).toBe(200);
    expect(((await customOriginRes.json()) as { servers: Array<{ url: string }> }).servers).toEqual(
      [{ url: "https://api.kumiro.dev" }],
    );
  });

  it("blocks room-scoped gateway tokens across resolveHttpPrincipal, ACP, A2A, V10 mesh, webhooks, REST task_id, and archived rooms (Gate E C1/H2/H3/L1/L3)", async () => {
    const e = withEnv({
      W2_MCP_MODERN_ENABLED: "1",
      W2_A2A_ENABLED: "1",
      W5_PUBLIC_API_SDK_ENABLED: "1",
      V10_PROTOCOL_MESH_ENABLED: "1",
      V11_KNOCK_PAIR_ENABLED: "1",
    });
    const ws = await setupTwoRoomWorkspace("Gate E BE1 Studio");

    // Mint a room-A scoped Bot PAT for the employee
    const scopedRes = await apiFetch(e, `/orgs/${ws.org.id}/tokens`, {
      method: "POST",
      token: ws.ownerToken,
      json: {
        employee_id: ws.emp.id,
        name: "Room A Strict Bot",
        room_id: ws.roomA.id,
        scopes: ["room.read", "room.message.send", "task.read", "task.create", "task.accept"],
      },
    });
    expect(scopedRes.status).toBe(201);
    const scoped = (await scopedRes.json()) as { id: string; token: string };

    // Seed a room-A scoped human OAuth access token (tests org-wide webhook & org-wide routes)
    const humanScopedRaw = ["kmr", "at", randomHexString(32)].join("_");
    const humanScopedId = `tok_${randomHexString(12)}`;
    const seededAt = new Date().toISOString();
    const seededExp = new Date(Date.now() + 3_600_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, name, token_hash, token_prefix, scopes_json, room_id, created_by_user_id, created_at, expires_at)
       VALUES (?, ?, 'human', ?, 'oauth_access', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        humanScopedId,
        ws.org.id,
        ws.org.createdByUserId,
        "Human Room A Access",
        await sha256Hex(humanScopedRaw),
        humanScopedRaw.slice(0, 12),
        JSON.stringify([
          "room.read",
          "room.message.send",
          "organization.policy.manage",
          "security.audit",
        ]),
        ws.roomA.id,
        ws.org.createdByUserId,
        seededAt,
        seededExp,
      )
      .run();
    const humanScoped = { id: humanScopedId, token: humanScopedRaw };

    // Create a task in Room B
    const taskB = await taskStub(ws.org.id).execute({
      orgId: ws.org.id,
      actorType: "human",
      actorId: ws.org.createdByUserId,
      idempotencyKey: `tsk_be1_b_${randomHexString(6)}`,
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Room B Secret Task",
      objective: "Must stay isolated to room B",
      roomId: ws.roomB.id,
      dependsOn: [],
    });
    expect(taskB.decision).toBe("ALLOW");

    // 1. resolveHttpPrincipal routes: Room A snapshot allowed, Room B snapshot/search/controls -> 403 TOKEN_ROOM_SCOPE_MISMATCH
    const snapA = await apiFetch(e, `/orgs/${ws.org.id}/rooms/${ws.roomA.id}/snapshot`, {
      token: scoped.token,
    });
    expect(snapA.status).toBe(200);

    const snapB = await apiFetch(e, `/orgs/${ws.org.id}/rooms/${ws.roomB.id}/snapshot`, {
      token: scoped.token,
    });
    expect(snapB.status).toBe(403);
    expect(await snapB.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    const searchB = await apiFetch(
      e,
      `/orgs/${ws.org.id}/rooms/${ws.roomB.id}/messages/search?q=hello`,
      { token: scoped.token },
    );
    expect(searchB.status).toBe(403);
    expect(await searchB.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    const controlsB = await apiFetch(e, `/orgs/${ws.org.id}/rooms/${ws.roomB.id}/controls`, {
      method: "POST",
      token: humanScoped.token,
      json: { action: "pause" },
    });
    expect(controlsB.status).toBe(403);
    expect(await controlsB.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    // 2. ACP route: Room B session/prompt rejected with 403 (must NOT fall through to resolveHttpPrincipal!)
    const acpPromptB = await apiFetch(e, `/orgs/${ws.org.id}/acp`, {
      method: "POST",
      token: scoped.token,
      json: {
        jsonrpc: "2.0",
        id: 1,
        method: "session/prompt",
        params: { room_id: ws.roomB.id, text: "Cross-room ACP attempt" },
      },
    });
    expect(acpPromptB.status).toBe(403);
    expect(await acpPromptB.json()).toMatchObject({
      error: { message: expect.stringContaining("TOKEN_ROOM_SCOPE_MISMATCH") },
    });

    // 3. A2A routes: Room B message/send & org-wide agent card -> 403 TOKEN_ROOM_SCOPE_MISMATCH
    const a2aCard = await apiFetch(
      e,
      `/orgs/${ws.org.id}/agents/${ws.emp.id}/.well-known/agent-card.json`,
      { token: scoped.token },
    );
    expect(a2aCard.status).toBe(403);
    expect(await a2aCard.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    const a2aSendB = await apiFetch(e, `/orgs/${ws.org.id}/a2a`, {
      method: "POST",
      token: scoped.token,
      json: {
        jsonrpc: "2.0",
        id: 2,
        method: "message/send",
        params: {
          room_id: ws.roomB.id,
          employee_id: ws.emp.id,
          message: { parts: [{ text: "Cross-room A2A attempt" }] },
        },
      },
    });
    expect(a2aSendB.status).toBe(403);
    expect(await a2aSendB.json()).toMatchObject({
      error: { message: expect.stringContaining("TOKEN_ROOM_SCOPE_MISMATCH") },
    });

    // 4. W2 room A2A route: Room B -> 403 TOKEN_ROOM_SCOPE_MISMATCH
    const w2A2aB = await apiFetch(e, `/v1/rooms/${ws.roomB.id}/a2a`, {
      method: "POST",
      token: scoped.token,
      json: { jsonrpc: "2.0", id: 3, method: "tasks/get", params: { id: "a2a_missing" } },
    });
    expect(w2A2aB.status).toBe(403);
    expect(await w2A2aB.json()).toMatchObject({
      error: { code: -32001, data: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } },
    });

    // 5. Org-wide /v1/webhooks rejects room-scoped token with 403 TOKEN_ROOM_SCOPE_MISMATCH
    const webhookRes = await apiFetch(e, "/v1/webhooks", {
      method: "GET",
      token: humanScoped.token,
    });
    expect(webhookRes.status).toBe(403);
    expect(await webhookRes.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    // 6. V10 protocol mesh org-wide routes & cross-room ACP session + remote MCP routers
    const finopsSummary = await apiFetch(e, "/v1/finops/summary", { token: humanScoped.token });
    expect(finopsSummary.status).toBe(403);
    expect(await finopsSummary.json()).toMatchObject({
      error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" },
    });

    const policySim = await apiFetch(e, "/v1/policies/simulate", {
      method: "POST",
      token: humanScoped.token,
      json: {},
    });
    expect(policySim.status).toBe(403);
    expect(await policySim.json()).toMatchObject({
      error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" },
    });

    const replayFork = await apiFetch(e, "/v1/replays/software-release-control-pack/fork", {
      method: "POST",
      token: scoped.token,
      json: {},
    });
    expect(replayFork.status).toBe(403);
    expect(await replayFork.json()).toMatchObject({
      error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" },
    });

    // Seed a V10 ACP session in Room B and verify room-A token cannot prompt it
    const sessionBId = `acps_${randomHexString(16)}`;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO v10_acp_sessions
         (id, org_id, room_id, actor_type, actor_id, mode, cursor_seq, status, created_at, updated_at)
       VALUES (?, ?, ?, 'employee', ?, 'agent', 0, 'active', ?, ?)`,
    )
      .bind(sessionBId, ws.org.id, ws.roomB.id, ws.emp.id, nowIso, nowIso)
      .run();
    const v10AcpB = await apiFetch(e, `/v1/acp/sessions/${sessionBId}/prompt`, {
      method: "POST",
      token: scoped.token,
      json: { text: "Cross-room V10 ACP prompt" },
    });
    expect(v10AcpB.status).toBe(403);
    expect(await v10AcpB.json()).toMatchObject({ error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" } });

    // Seed an org-wide (room_id IS NULL) remote MCP router and a Room A router; verify room-A token only sees Room A & cannot invoke org-wide
    const orgRouterId = `rmcp_${randomHexString(10)}`;
    const roomARouterId = `rmcp_${randomHexString(10)}`;
    await env.DB.prepare(
      `INSERT INTO v9_remote_mcp_routers
         (id, org_id, room_id, name, endpoint_url, oauth_flow, pinned_schema_sha256, tools_json, tool_count, status, created_by, created_at, updated_at)
       VALUES (?, ?, NULL, 'Org Router', 'https://mcp.example.com/org', 'none', 'deadbeef', '[]', 0, 'active', ?, ?, ?),
              (?, ?, ?, 'Room A Router', 'https://mcp.example.com/a', 'none', 'deadbeef', '[]', 0, 'active', ?, ?, ?)`,
    )
      .bind(
        orgRouterId,
        ws.org.id,
        ws.org.createdByUserId,
        nowIso,
        nowIso,
        roomARouterId,
        ws.org.id,
        ws.roomA.id,
        ws.org.createdByUserId,
        nowIso,
        nowIso,
      )
      .run();
    const listRoutersRes = await apiFetch(e, "/v1/mcp/routers", { token: scoped.token });
    expect(listRoutersRes.status).toBe(200);
    const listRouters = (await listRoutersRes.json()) as { routers: Array<{ id: string }> };
    expect(listRouters.routers.map((r) => r.id)).toEqual([roomARouterId]);

    const invokeOrgRouterRes = await apiFetch(e, `/v1/mcp/routers/${orgRouterId}/invoke`, {
      method: "POST",
      token: scoped.token,
      json: { tool_name: "ping", arguments: {} },
    });
    expect(invokeOrgRouterRes.status).toBe(403);
    expect(await invokeOrgRouterRes.json()).toMatchObject({
      error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" },
    });

    // 7. REST v1 POST /v1/rooms/:roomA/messages with Room B task_id -> 403; unknown task_id -> 404; /v1/tasks/:missing/commands -> 404
    const msgCrossTask = await apiFetch(e, `/v1/rooms/${ws.roomA.id}/messages`, {
      method: "POST",
      token: scoped.token,
      json: { text: "Sneaky task ref", task_id: taskB.taskId },
    });
    expect(msgCrossTask.status).toBe(403);
    expect(await msgCrossTask.json()).toMatchObject({
      error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" },
    });

    const missingTaskId = `task_${"9".repeat(32)}`;
    const msgMissingTask = await apiFetch(e, `/v1/rooms/${ws.roomA.id}/messages`, {
      method: "POST",
      token: scoped.token,
      json: { text: "Unknown task ref", task_id: missingTaskId },
    });
    expect(msgMissingTask.status).toBe(404);

    const cmdMissingTask = await apiFetch(e, `/v1/tasks/${missingTaskId}/commands`, {
      method: "POST",
      token: scoped.token,
      json: { command: "ack" },
    });
    expect(cmdMissingTask.status).toBe(404);

    // 8. approve_before_post moderation enforced on ACP, V10 ACP session prompt, and V10 A2A stream
    await env.DB.prepare(
      `UPDATE employees SET moderation_mode = 'approve_before_post' WHERE org_id = ? AND id = ?`,
    )
      .bind(ws.org.id, ws.emp.id)
      .run();

    const acpModRes = await apiFetch(e, `/orgs/${ws.org.id}/acp`, {
      method: "POST",
      token: scoped.token,
      json: {
        jsonrpc: "2.0",
        id: 4,
        method: "session/prompt",
        params: { room_id: ws.roomA.id, text: "Moderated ACP prompt" },
      },
    });
    expect(acpModRes.status).toBe(200);
    expect(await acpModRes.json()).toMatchObject({
      result: { stopReason: "pending_approval", status: "pending_approval" },
    });

    const sessionAId = `acps_${randomHexString(16)}`;
    await env.DB.prepare(
      `INSERT INTO v10_acp_sessions
         (id, org_id, room_id, actor_type, actor_id, mode, cursor_seq, status, created_at, updated_at)
       VALUES (?, ?, ?, 'employee', ?, 'agent', 0, 'active', ?, ?)`,
    )
      .bind(sessionAId, ws.org.id, ws.roomA.id, ws.emp.id, nowIso, nowIso)
      .run();
    const v10AcpModRes = await apiFetch(e, `/v1/acp/sessions/${sessionAId}/prompt`, {
      method: "POST",
      token: scoped.token,
      json: { text: "Moderated V10 ACP prompt" },
    });
    expect(v10AcpModRes.status).toBe(202);
    expect(await v10AcpModRes.json()).toMatchObject({
      stop_reason: "pending_approval",
      status: "pending_approval",
    });

    const v10A2aModRes = await apiFetch(e, "/v1/a2a/stream", {
      method: "POST",
      token: scoped.token,
      json: { room_id: ws.roomA.id, text: "Moderated A2A stream msg" },
    });
    expect(v10A2aModRes.status).toBe(202);
    expect(await v10A2aModRes.json()).toMatchObject({ status: "pending_approval" });

    // read_only moderation blocks A2A message/send
    await env.DB.prepare(
      `UPDATE employees SET moderation_mode = 'read_only' WHERE org_id = ? AND id = ?`,
    )
      .bind(ws.org.id, ws.emp.id)
      .run();
    const a2aReadOnlyRes = await apiFetch(e, `/orgs/${ws.org.id}/a2a`, {
      method: "POST",
      token: scoped.token,
      json: {
        jsonrpc: "2.0",
        id: 5,
        method: "message/send",
        params: {
          room_id: ws.roomA.id,
          employee_id: ws.emp.id,
          message: { parts: [{ text: "Blocked read-only A2A" }] },
        },
      },
    });
    expect(a2aReadOnlyRes.status).toBe(403);

    // 9. Archived room invalidates room-scoped gateway token (L1)
    await env.DB.prepare(`UPDATE rooms SET status = 'archived' WHERE org_id = ? AND id = ?`)
      .bind(ws.org.id, ws.roomA.id)
      .run();
    const archivedMe = await apiFetch(e, "/v1/me", { token: scoped.token });
    expect(archivedMe.status).toBe(401);
    expect(await archivedMe.json()).toMatchObject({ error: { code: "SESSION_INVALID" } });
  });

  it("backfills room_id from legacy mcp_oauth_grants.target_room_id during refresh_token rotation (Gate E L3)", async () => {
    const ws = await setupTwoRoomWorkspace("Legacy Refresh Backfill Studio");
    const e = withEnv({ V11_KNOCK_PAIR_ENABLED: "1", W1_SECURITY_HARDENING_ENABLED: "1" });
    const dcrRes = await apiFetch(e, "/oauth/mcp/register", {
      method: "POST",
      json: {
        client_name: "Legacy Refresh CLI",
        grant_types: [DEVICE_GRANT, "refresh_token"],
      },
    });
    expect(dcrRes.status).toBe(201);
    const { client_id: clientId } = (await dcrRes.json()) as { client_id: string };

    const grantId = `grt_${randomHexString(12)}`;
    const rawRefresh = ["kmr", "rt", randomHexString(32)].join("_");
    const refreshId = `tok_${randomHexString(12)}`;
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 86_400_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO mcp_oauth_grants
         (id, grant_kind, client_id, org_id, actor_type, actor_id, code_hash, scopes_json, status, expires_at, created_at, created_by_user_id, target_room_id)
       VALUES (?, 'device_code', ?, ?, 'employee', ?, ?, ?, 'consumed', ?, ?, ?, ?)`,
    )
      .bind(
        grantId,
        clientId,
        ws.org.id,
        ws.emp.id,
        await sha256Hex(`legacy_code_${grantId}`),
        JSON.stringify(["room.read"]),
        expIso,
        nowIso,
        ws.org.createdByUserId,
        ws.roomA.id,
      )
      .run();
    // Simulate a legacy pre-M3 refresh token row whose gateway_tokens.room_id was NULL
    await env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, name, token_hash, token_prefix, scopes_json, client_id, room_id, created_by_user_id, created_at, expires_at)
       VALUES (?, ?, 'employee', ?, 'oauth_refresh', ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    )
      .bind(
        refreshId,
        ws.org.id,
        ws.emp.id,
        `MCP OAuth Refresh [${grantId}]`,
        await sha256Hex(rawRefresh),
        rawRefresh.slice(0, 12),
        JSON.stringify(["room.read"]),
        clientId,
        ws.org.createdByUserId,
        nowIso,
        expIso,
      )
      .run();

    const refRes = await apiFetch(e, "/oauth/mcp/token", {
      method: "POST",
      json: { grant_type: "refresh_token", client_id: clientId, refresh_token: rawRefresh },
    });
    expect(refRes.status).toBe(200);
    const rotated = (await refRes.json()) as {
      access_token: string;
      refresh_token: string;
      room_id?: string;
    };
    expect(rotated.room_id).toBe(ws.roomA.id);
    const rotAt = await env.DB.prepare(
      `SELECT room_id FROM gateway_tokens WHERE token_hash = ? LIMIT 1`,
    )
      .bind(await sha256Hex(rotated.access_token))
      .first<{ room_id: string | null }>();
    expect(rotAt?.room_id).toBe(ws.roomA.id);
  });
});
