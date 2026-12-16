import { createId } from "@ai-company/domain";
import type { RoomEnvelope } from "@ai-company/room";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  isValidAgentActivityData,
  isValidElicitationOption,
  isValidElicitationOptions,
  type RoomAgentActivityData,
} from "../../../packages/domain/src/agent-protocol";
import worker from "../src/index";
import { createStudio, hire, openBrowserSession, organizationStub, roomStub } from "./helpers";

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

function api(
  e: Env,
  path: string,
  options: {
    token?: string;
    employeeId?: string;
    method?: string;
    json?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const { token, employeeId, method = "GET", json, headers = {} } = options;
  return worker.fetch(
    new Request(`https://api.kumiro.test${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(employeeId ? { "x-employee-id": employeeId } : {}),
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    }),
    e,
    ctx,
  );
}

interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    isError?: boolean;
    tools?: Array<{ name: string }>;
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type: string; text: string }>;
  };
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

async function mcpRpc(
  e: Env,
  body: Record<string, unknown>,
  auth?: { token: string; employeeId: string },
): Promise<{ status: number; json: RpcResponse }> {
  const res = await worker.fetch(
    new Request("https://api.kumiro.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(auth
          ? {
              authorization: `Bearer ${auth.token}`,
              "x-employee-id": auth.employeeId,
            }
          : {}),
      },
      body: JSON.stringify(body),
    }),
    e,
    ctx,
  );
  const json = (await res.json()) as RpcResponse;
  return { status: res.status, json };
}

function extractCookieValue(res: Response, name: string): string {
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  for (const header of setCookies) {
    for (const part of header.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0 && part.slice(0, eq).trim() === name) {
        return part.slice(eq + 1).trim();
      }
    }
  }
  throw new Error(`Cookie ${name} not found`);
}

async function seedGlassBoxWorkspace(title: string) {
  const { store, org } = await createStudio(title);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const role = await store.getRoleByCode(org.id, "employee");
  const orgDo = organizationStub(org.id);

  const agent = await hire(store, org.id, `${title} Builder`);
  await orgDo.adoptEmployee({ ...owner, employeeId: agent.id });
  await orgDo.assignRole({ ...owner, employeeId: agent.id, roleId: role!.id });

  const observer = await hire(store, org.id, `${title} Observer`);
  await orgDo.adoptEmployee({ ...owner, employeeId: observer.id });
  await orgDo.assignRole({ ...owner, employeeId: observer.id, roleId: role!.id });

  const outsider = await hire(store, org.id, `${title} Outsider`);
  await orgDo.adoptEmployee({ ...owner, employeeId: outsider.id });
  await orgDo.assignRole({ ...owner, employeeId: outsider.id, roleId: role!.id });

  const humanToken = (await orgDo.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;
  const room = await store.createRoom(org.id, { name: `${title} Room`, departmentId: null });
  const stub = roomStub(org.id, room.id);
  await stub.join({ ...owner, roomId: room.id, employeeId: agent.id });
  await stub.join({ ...owner, roomId: room.id, employeeId: observer.id });

  const agentSession = await openBrowserSession(org, agent.id);
  const observerSession = await openBrowserSession(org, observer.id);
  const outsiderSession = await openBrowserSession(org, outsider.id);

  onTestFinished(async () => {
    await env.DB.prepare(`DELETE FROM v9_agent_elicitations WHERE org_id = ?`).bind(org.id).run();
    await env.DB.prepare(`DELETE FROM w7_org_abuse_locks WHERE org_id = ?`)
      .bind(org.id)
      .run()
      .catch(() => undefined);
  });

  return {
    store,
    org,
    owner,
    room,
    stub,
    orgDo,
    humanToken,
    agent,
    agentSession,
    observer,
    observerSession,
    outsider,
    outsiderSession,
  };
}

async function connectObserverSocket(
  e: Env,
  orgId: string,
  roomId: string,
  employeeId: string,
  token: string,
) {
  const res = await worker.fetch(
    new Request(`https://api.kumiro.test/orgs/${orgId}/rooms/${roomId}/socket`, {
      headers: { Upgrade: "websocket" },
    }),
    e,
    ctx,
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const rawFrames: string[] = [];
  const frames: Array<RoomEnvelope | { v: number; type: string; ts?: string; data: unknown }> = [];
  ws.addEventListener("message", (ev) => {
    const raw = String(ev.data);
    rawFrames.push(raw);
    frames.push(JSON.parse(raw) as { v: number; type: string; ts?: string; data: unknown });
  });
  ws.send(
    JSON.stringify({
      v: 1,
      type: "session.hello",
      last_seen_seq: 0,
      data: { employee_id: employeeId, token },
    }),
  );
  const deadline = Date.now() + 3_000;
  while (!frames.some((f) => f.type === "session.ready") && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(frames.some((f) => f.type === "session.ready")).toBe(true);
  onTestFinished(() => {
    try {
      ws.close();
    } catch {
      // already closed
    }
  });
  return { ws, frames, rawFrames };
}

describe("Wave N2: Glass-Box Agent Thought, Tool-Call & 1-Tap Human Elicitation Stream", () => {
  it("validates RoomAgentActivityData and ElicitationOption protocol types strictly", () => {
    const validActivity: RoomAgentActivityData = {
      room_id: createId("room"),
      activity_id: "act_trace_01",
      actor_type: "employee",
      actor_id: createId("emp"),
      kind: "tool_call",
      summary: "Inspecting authentication middleware",
      tool_name: "read_file",
      status: "completed",
      duration_ms: 245,
      task_id: createId("task"),
    };
    expect(isValidAgentActivityData(validActivity)).toBe(true);
    expect(
      isValidAgentActivityData({
        room_id: validActivity.room_id,
        activity_id: "act_thought_01",
        actor_type: "employee",
        actor_id: validActivity.actor_id,
        kind: "thought",
        summary: "x",
        status: "running",
      }),
    ).toBe(true);
    expect(isValidAgentActivityData({ ...validActivity, summary: "" })).toBe(false);
    expect(isValidAgentActivityData({ ...validActivity, summary: "a".repeat(4097) })).toBe(false);
    expect(isValidAgentActivityData({ ...validActivity, room_id: "bad_room" })).toBe(false);
    expect(isValidAgentActivityData({ ...validActivity, actor_id: "usr_123" })).toBe(false);
    expect(isValidAgentActivityData({ ...validActivity, duration_ms: -1 })).toBe(false);
    expect(isValidAgentActivityData({ ...validActivity, duration_ms: 3_600_001 })).toBe(false);
    expect(isValidAgentActivityData({ ...validActivity, duration_ms: 12.5 })).toBe(false);
    expect(isValidAgentActivityData({ ...validActivity, task_id: "bad_task" })).toBe(false);

    expect(isValidElicitationOption({ id: "opt_1", label: "Deploy to staging" })).toBe(true);
    expect(isValidElicitationOption({ id: "bad id!", label: "Deploy" })).toBe(false);
    expect(isValidElicitationOption({ id: "opt_1", label: "" })).toBe(false);
    expect(isValidElicitationOption({ id: "opt_1", label: "x".repeat(121) })).toBe(false);
    expect(isValidElicitationOptions([])).toBe(false);
    expect(
      isValidElicitationOptions([
        { id: "dup", label: "One" },
        { id: "dup", label: "Two" },
      ]),
    ).toBe(false);
    expect(
      isValidElicitationOptions([
        { id: "o1", label: "1" },
        { id: "o2", label: "2" },
        { id: "o3", label: "3" },
        { id: "o4", label: "4" },
        { id: "o5", label: "5" },
        { id: "o6", label: "6" },
      ]),
    ).toBe(false);
  });

  it("returns 404 FEATURE_DISABLED across Glass-Box REST routes and hides MCP tools when V9_GLASSBOX_STREAM_ENABLED=0", async () => {
    const ws = await seedGlassBoxWorkspace("N2 Flag Off");
    const offEnv = withEnv({ V9_GLASSBOX_STREAM_ENABLED: "0" });

    const actRes = await api(offEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/activity`, {
      token: ws.agentSession.token,
      employeeId: ws.agent.id,
      method: "POST",
      json: { kind: "thought", summary: "Checking flag" },
    });
    expect(actRes.status).toBe(404);

    const createElicRes = await api(offEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations`, {
      token: ws.agentSession.token,
      employeeId: ws.agent.id,
      method: "POST",
      json: { question: "Proceed?", options: [{ id: "yes", label: "Yes" }] },
    });
    expect(createElicRes.status).toBe(404);

    const listElicRes = await api(offEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations`, {
      token: ws.humanToken,
    });
    expect(listElicRes.status).toBe(404);

    const respondRes = await api(
      offEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations/elc_${"0".repeat(32)}/respond`,
      {
        token: ws.humanToken,
        method: "POST",
        json: { selected_option_id: "yes" },
      },
    );
    expect(respondRes.status).toBe(404);

    const mcpOffList = await mcpRpc(offEnv, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    const offTools = (mcpOffList.json.result?.tools ?? []).map((t) => t.name);
    expect(offTools).not.toContain("room_emit_activity");
    expect(offTools).not.toContain("room_request_input");
  });

  it("streams ephemeral agent.activity.thought and agent.activity.tool_call via REST and MCP with secret redaction, 0 DB rows, and seq: 0 in parseRoomSocketFrame", async () => {
    const ws = await seedGlassBoxWorkspace("N2 Ephemeral Stream");
    const gbEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      V9_GLASSBOX_STREAM_ENABLED: "1",
    });

    const mcpOnList = await mcpRpc(gbEnv, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    const onTools = (mcpOnList.json.result?.tools ?? []).map((t) => t.name);
    expect(onTools).toContain("room_emit_activity");
    expect(onTools).toContain("room_request_input");

    const socket = await connectObserverSocket(
      gbEnv,
      ws.org.id,
      ws.room.id,
      ws.observer.id,
      ws.observerSession.token,
    );

    const beforeHistory = await ws.stub.history({ ...ws.owner, roomId: ws.room.id, limit: 100 });
    const beforeSeqRow = await env.DB.prepare(
      `SELECT seq FROM room_sequences WHERE org_id = ? AND room_id = ?`,
    )
      .bind(ws.org.id, ws.room.id)
      .first<{ seq: number }>();
    const beforeEventCount = beforeHistory.events.length;
    const beforeD1Seq = beforeSeqRow?.seq ?? 0;

    const leakedKey = "sk-proj-1234567890abcdef1234567890abcdef";
    const taskId = createId("task");

    // 1. Emit thought via REST
    const thoughtRes = await api(gbEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/activity`, {
      token: ws.agentSession.token,
      employeeId: ws.agent.id,
      method: "POST",
      json: {
        activity_id: "act_thought_rest_1",
        kind: "thought",
        summary: `Evaluating auth token ${leakedKey} rotation plan`,
        status: "running",
        task_id: taskId,
      },
    });
    expect(thoughtRes.status).toBe(200);

    // 2. Emit tool_call via MCP room_emit_activity
    const mcpEmit = await mcpRpc(
      gbEnv,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "room_emit_activity",
          arguments: {
            room_id: ws.room.id,
            activity_id: "act_tool_mcp_1",
            kind: "tool_call",
            tool_name: "grep_search",
            summary: `Searched config with key ${leakedKey}`,
            status: "completed",
            duration_ms: 138,
            task_id: taskId,
          },
        },
      },
      { token: ws.agentSession.token, employeeId: ws.agent.id },
    );
    expect(mcpEmit.status).toBe(200);
    expect(mcpEmit.json.result?.isError).toBeUndefined();
    expect(mcpEmit.json.result?.structuredContent).toMatchObject({
      ok: true,
      room_id: ws.room.id,
      activity_id: "act_tool_mcp_1",
      kind: "tool_call",
      status: "completed",
    });

    // Wait briefly for WebSocket delivery
    const deadline = Date.now() + 2_000;
    while (
      (!socket.frames.some((f) => f.type === "agent.activity.thought") ||
        !socket.frames.some((f) => f.type === "agent.activity.tool_call")) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const thoughtIdx = socket.frames.findIndex((f) => f.type === "agent.activity.thought");
    const toolIdx = socket.frames.findIndex((f) => f.type === "agent.activity.tool_call");
    expect(thoughtIdx).toBeGreaterThanOrEqual(0);
    expect(toolIdx).toBeGreaterThanOrEqual(0);

    const thoughtData = socket.frames[thoughtIdx]!.data as RoomAgentActivityData;
    const toolData = socket.frames[toolIdx]!.data as RoomAgentActivityData;
    expect(isValidAgentActivityData(thoughtData)).toBe(true);
    expect(isValidAgentActivityData(toolData)).toBe(true);
    expect(thoughtData.summary).not.toContain(leakedKey);
    expect(toolData.summary).not.toContain(leakedKey);
    expect(toolData.tool_name).toBe("grep_search");
    expect(toolData.duration_ms).toBe(138);

    // Verify parseRoomSocketFrame parses both ephemeral frames with seq: 0
    (globalThis as Record<string, unknown>).__KUMIRO_ORIGINS__ ??= {
      SITE_URL: "https://kumiro.test",
      CONSOLE_URL: "https://console.kumiro.test",
      ADMIN_URL: "https://admin.kumiro.test",
      API_URL: "https://api.kumiro.test",
    };
    // @ts-expect-error -- query suffix keeps browser/Vite module out of Workers tsc program while Vite resolves it at runtime
    const webRoomSocketMod = await import("../../web/src/console/useRoomSocket?vitest");
    const { parseRoomSocketFrame } = webRoomSocketMod as {
      parseRoomSocketFrame: (
        raw: string,
        roomId: string,
      ) => {
        kind: string;
        event?: { seq: number; type: string; payload?: Record<string, unknown> };
      };
    };
    const parsedThought = parseRoomSocketFrame(socket.rawFrames[thoughtIdx]!, ws.room.id);
    const parsedTool = parseRoomSocketFrame(socket.rawFrames[toolIdx]!, ws.room.id);
    expect(parsedThought.kind).toBe("event");
    expect(parsedThought.event?.seq).toBe(0);
    expect(parsedThought.event?.type).toBe("agent.activity.thought");
    expect(parsedTool.kind).toBe("event");
    expect(parsedTool.event?.seq).toBe(0);
    expect(parsedTool.event?.type).toBe("agent.activity.tool_call");
    expect(parsedTool.event?.payload?.tool_name).toBe("grep_search");

    // Verify ZERO new rows in RoomDO SQLite events and ZERO change in D1 room_sequences
    const afterHistory = await ws.stub.history({ ...ws.owner, roomId: ws.room.id, limit: 100 });
    const afterSeqRow = await env.DB.prepare(
      `SELECT seq FROM room_sequences WHERE org_id = ? AND room_id = ?`,
    )
      .bind(ws.org.id, ws.room.id)
      .first<{ seq: number }>();
    expect(afterHistory.events.length).toBe(beforeEventCount);
    expect(afterSeqRow?.seq ?? 0).toBe(beforeD1Seq);

    // Non-member employee and human actor are rejected
    const outsiderRes = await api(gbEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/activity`, {
      token: ws.outsiderSession.token,
      employeeId: ws.outsider.id,
      method: "POST",
      json: { kind: "thought", summary: "Outsider probe" },
    });
    expect(outsiderRes.status).toBe(403);

    const humanActRes = await api(gbEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/activity`, {
      token: ws.humanToken,
      method: "POST",
      json: { kind: "thought", summary: "Human cannot spoof agent activity" },
    });
    expect(humanActRes.status).toBe(403);

    // Direct RoomDO RPC fails closed for non-member and mismatched roomId
    const directDenied = await ws.stub.streamAgentActivity({
      orgId: ws.org.id,
      roomId: ws.room.id,
      activityId: "act_outsider",
      employeeId: ws.outsider.id,
      kind: "thought",
      summary: "Should fail closed",
      status: "running",
    });
    expect(directDenied.ok).toBe(false);
  });

  it("handles durable agent.elicitation.requested (REST & MCP), human 1-tap respond (cookie+CSRF & Bearer hum_), wakes room_wait, blocks agent self-approval (403), double-answer (409), expiry (410), and abuse lock (403)", async () => {
    const ws = await seedGlassBoxWorkspace("N2 Elicitation Flow");
    const gbEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      W1_SECURITY_HARDENING_ENABLED: "1",
      V9_EDGE_PERF_ENABLED: "1",
      V9_GLASSBOX_STREAM_ENABLED: "1",
    });

    // Establish __Host-kumiro_session cookie + CSRF for human owner
    const cookieLogin = await api(gbEnv, `/orgs/${ws.org.id}/human-sessions/cookie`, {
      token: ws.humanToken,
      method: "POST",
    });
    expect(cookieLogin.status).toBe(200);
    const { csrf_token: csrf } = (await cookieLogin.json()) as { csrf_token: string };
    const sessionCookie = extractCookieValue(cookieLogin, "__Host-kumiro_session");
    const cookieHeader = `__Host-kumiro_session=${sessionCookie}; __Host-kumiro_csrf=${csrf}`;

    // 1. Create durable elicitation via REST
    const leakedSecret = "sk-proj-abcdef0123456789abcdef0123456789";
    const createRes = await api(gbEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations`, {
      token: ws.agentSession.token,
      employeeId: ws.agent.id,
      method: "POST",
      json: {
        question: `Which rollout strategy should we use for ${leakedSecret}?`,
        options: [
          { id: "canary_10", label: "10% Canary", description: "Gradual traffic shift" },
          { id: "blue_green", label: "Blue/Green", description: "Instant cutover" },
          { id: "abort", label: "Hold Release" },
        ],
        allow_free_text: false,
        ttl_seconds: 3600,
      },
    });
    expect(createRes.status).toBe(201);
    const createBody = (await createRes.json()) as {
      elicitation_id: string;
      elicitation: {
        id: string;
        question: string;
        status: string;
        request_seq: number;
        allow_free_text: boolean;
        options: Array<{ id: string; label: string }>;
      };
    };
    const elic1Id = createBody.elicitation.id;
    expect(createBody.elicitation.status).toBe("pending");
    expect(createBody.elicitation.request_seq).toBeGreaterThan(0);
    expect(createBody.elicitation.question).not.toContain(leakedSecret);
    expect(createBody.elicitation.options).toHaveLength(3);

    // List pending elicitations via cookie session
    const listPendingRes = await api(
      gbEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations?status=pending`,
      { headers: { cookie: cookieHeader } },
    );
    expect(listPendingRes.status).toBe(200);
    const listPendingBody = (await listPendingRes.json()) as {
      elicitations: Array<{ id: string; status: string }>;
    };
    expect(listPendingBody.elicitations.map((e) => e.id)).toContain(elic1Id);

    // Agent self-approval AND sibling agent approval must be rejected with 403 FORBIDDEN
    const selfRespondRes = await api(
      gbEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations/${elic1Id}/respond`,
      {
        token: ws.agentSession.token,
        employeeId: ws.agent.id,
        method: "POST",
        json: { selected_option_id: "canary_10" },
      },
    );
    expect(selfRespondRes.status).toBe(403);

    const peerAgentRespondRes = await api(
      gbEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations/${elic1Id}/respond`,
      {
        token: ws.observerSession.token,
        employeeId: ws.observer.id,
        method: "POST",
        json: { selected_option_id: "canary_10" },
      },
    );
    expect(peerAgentRespondRes.status).toBe(403);

    // Cookie respond without CSRF header must fail with 403 CSRF_INVALID
    const missingCsrfRes = await api(
      gbEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations/${elic1Id}/respond`,
      {
        method: "POST",
        headers: { cookie: cookieHeader },
        json: { selected_option_id: "canary_10" },
      },
    );
    expect(missingCsrfRes.status).toBe(403);

    // Free-text when allow_free_text=false and invalid option ID must fail with 400
    const badOptRes = await api(
      gbEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations/${elic1Id}/respond`,
      {
        method: "POST",
        headers: { cookie: cookieHeader, "x-csrf-token": csrf },
        json: { selected_option_id: "nonexistent_opt" },
      },
    );
    expect(badOptRes.status).toBe(400);

    const disallowedTextRes = await api(
      gbEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations/${elic1Id}/respond`,
      {
        method: "POST",
        headers: { cookie: cookieHeader, "x-csrf-token": csrf },
        json: { response_text: "Not allowed when allow_free_text is false" },
      },
    );
    expect(disallowedTextRes.status).toBe(400);

    // Human 1-tap respond via __Host-kumiro_session cookie + CSRF
    const cookieAnswerRes = await api(
      gbEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations/${elic1Id}/respond`,
      {
        method: "POST",
        headers: { cookie: cookieHeader, "x-csrf-token": csrf },
        json: { selected_option_id: "canary_10" },
      },
    );
    expect(cookieAnswerRes.status).toBe(200);
    const cookieAnswerBody = (await cookieAnswerRes.json()) as {
      elicitation: {
        id: string;
        status: string;
        selected_option_id: string;
        response_seq: number;
        responded_by_user_id: string;
      };
    };
    expect(cookieAnswerBody.elicitation).toMatchObject({
      id: elic1Id,
      status: "answered",
      selected_option_id: "canary_10",
      responded_by_user_id: ws.org.createdByUserId,
    });
    expect(cookieAnswerBody.elicitation.response_seq).toBeGreaterThan(
      createBody.elicitation.request_seq,
    );

    // Double-respond is rejected with 409 ELICITATION_ALREADY_ANSWERED
    const doubleAnswerRes = await api(
      gbEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations/${elic1Id}/respond`,
      {
        token: ws.humanToken,
        method: "POST",
        json: { selected_option_id: "blue_green" },
      },
    );
    expect(doubleAnswerRes.status).toBe(409);
    const doubleErr = (await doubleAnswerRes.json()) as { error?: { code?: string } };
    expect(doubleErr.error?.code).toBe("ELICITATION_ALREADY_ANSWERED");

    // 2. Request input via MCP room_request_input, launch concurrent room_wait, and respond via Bearer hum_
    const mcpReq = await mcpRpc(
      gbEnv,
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "room_request_input",
          arguments: {
            room_id: ws.room.id,
            question: "Approve database index creation?",
            options: [
              { id: "create_concurrently", label: "Create Concurrently" },
              { id: "skip_index", label: "Skip for Now" },
            ],
            allow_free_text: true,
            ttl_seconds: 1800,
          },
        },
      },
      { token: ws.agentSession.token, employeeId: ws.agent.id },
    );
    expect(mcpReq.status).toBe(200);
    expect(mcpReq.json.result?.isError).toBeUndefined();
    const elic2Id = String(mcpReq.json.result?.structuredContent?.elicitation_id ?? "");
    const elic2ReqSeq = Number(mcpReq.json.result?.structuredContent?.request_seq ?? 0);
    expect(elic2Id).toMatch(/^elc_[0-9a-f]{32}$/);
    expect(elic2ReqSeq).toBeGreaterThan(0);

    // Start room_wait from the requesting agent starting at elic2ReqSeq
    const waitPromise = mcpRpc(
      gbEnv,
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "room_wait",
          arguments: {
            room_id: ws.room.id,
            since_seq: elic2ReqSeq,
            timeout_ms: 4_000,
            only_relevant: true,
          },
        },
      },
      { token: ws.agentSession.token, employeeId: ws.agent.id },
    );

    await new Promise((r) => setTimeout(r, 40));

    // Human answers via Bearer hum_ token
    const bearerAnswerRes = await api(
      gbEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations/${elic2Id}/respond`,
      {
        token: ws.humanToken,
        method: "POST",
        json: {
          selected_option_id: "create_concurrently",
          response_text: "Run during low-traffic window",
        },
      },
    );
    expect(bearerAnswerRes.status).toBe(200);

    const waitResult = await waitPromise;
    expect(waitResult.status).toBe(200);
    const waitedEvents =
      (waitResult.json.result?.structuredContent?.events as Array<{
        type: string;
        seq: number;
        data: Record<string, unknown>;
      }>) ?? [];
    const respondedEvt = waitedEvents.find((ev) => ev.type === "agent.elicitation.responded");
    expect(respondedEvt).toBeDefined();
    expect(respondedEvt?.data).toMatchObject({
      elicitation_id: elic2Id,
      employee_id: ws.agent.id,
      selected_option_id: "create_concurrently",
      selected_option_label: "Create Concurrently",
      response_text: "Run during low-traffic window",
      responded_by_user_id: ws.org.createdByUserId,
    });

    // Verify ?status=answered returns both answered elicitations
    const answeredListRes = await api(
      gbEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations?status=answered`,
      { token: ws.humanToken },
    );
    expect(answeredListRes.status).toBe(200);
    const answeredList = (await answeredListRes.json()) as {
      elicitations: Array<{ id: string; status: string }>;
    };
    expect(answeredList.elicitations.map((e) => e.id)).toEqual(
      expect.arrayContaining([elic1Id, elic2Id]),
    );

    // 3. Expired elicitation returns 410 ELICITATION_EXPIRED and updates status to 'expired'
    const expCreateRes = await api(gbEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations`, {
      token: ws.agentSession.token,
      employeeId: ws.agent.id,
      method: "POST",
      json: {
        question: "Short-lived check?",
        options: [{ id: "ack", label: "Acknowledge" }],
        ttl_seconds: 60,
      },
    });
    expect(expCreateRes.status).toBe(201);
    const expId = ((await expCreateRes.json()) as { elicitation_id: string }).elicitation_id;
    await env.DB.prepare(`UPDATE v9_agent_elicitations SET expires_at = ? WHERE id = ?`)
      .bind("2020-01-01T00:00:00.000Z", expId)
      .run();

    const expiredRespondRes = await api(
      gbEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations/${expId}/respond`,
      {
        token: ws.humanToken,
        method: "POST",
        json: { selected_option_id: "ack" },
      },
    );
    expect(expiredRespondRes.status).toBe(410);
    const expErr = (await expiredRespondRes.json()) as { error?: { code?: string } };
    expect(expErr.error?.code).toBe("ELICITATION_EXPIRED");

    const expRow = await env.DB.prepare(`SELECT status FROM v9_agent_elicitations WHERE id = ?`)
      .bind(expId)
      .first<{ status: string }>();
    expect(expRow?.status).toBe("expired");

    // 4. Concurrent race-condition double-answer yields exactly one 200 and one 409 ELICITATION_ALREADY_ANSWERED
    const raceCreateRes = await api(gbEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations`, {
      token: ws.agentSession.token,
      employeeId: ws.agent.id,
      method: "POST",
      json: {
        question: "Race condition check?",
        options: [
          { id: "left", label: "Left" },
          { id: "right", label: "Right" },
        ],
        ttl_seconds: 600,
      },
    });
    expect(raceCreateRes.status).toBe(201);
    const raceId = ((await raceCreateRes.json()) as { elicitation_id: string }).elicitation_id;
    const [r1, r2] = await Promise.all([
      api(gbEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations/${raceId}/respond`, {
        token: ws.humanToken,
        method: "POST",
        json: { selected_option_id: "left" },
      }),
      api(gbEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations/${raceId}/respond`, {
        token: ws.humanToken,
        method: "POST",
        json: { selected_option_id: "right" },
      }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);

    // 5. Org abuse lock returns 403 ORG_ABUSE_LOCKED
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at)
       VALUES (?, 1, 'test abuse lock', 'admin', ?)
       ON CONFLICT(org_id) DO UPDATE SET locked = 1`,
    )
      .bind(ws.org.id, new Date().toISOString())
      .run();

    const lockedRes = await api(gbEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/elicitations`, {
      token: ws.humanToken,
    });
    expect(lockedRes.status).toBe(403);
    const lockedBody = (await lockedRes.json()) as { error?: { code?: string } };
    expect(lockedBody.error?.code).toBe("ORG_ABUSE_LOCKED");
  });
});
