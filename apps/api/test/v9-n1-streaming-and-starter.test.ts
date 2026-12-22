import { createId } from "@ai-company/domain";
import type { RoomEnvelope } from "@ai-company/room";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  isValidMessageDeltaData,
  type RoomMessageDeltaData,
} from "../../../packages/domain/src/agent-protocol";
import { estimateRunnerCostCents, executeHostedRunnerJob } from "../src/hosted-runner";
import worker from "../src/index";
import type { HostedRunnerQueueJob } from "../src/push-queue";
import {
  evaluateCloudWorktreeEntitlement,
  FREE_STARTER_MONTHLY_RUNS,
  STARTER_AGENT_SLUG,
} from "../src/v9-starter-agent";
import { createStudio, hire, openBrowserSession, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const ENC = "test-webhook-encryption-key-0123456789abcdef";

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
    method?: string;
    json?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const { token, method = "GET", json, headers = {} } = options;
  return worker.fetch(
    new Request(`https://api.kumiro.test${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    }),
    e,
    ctx,
  );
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

function makeSseStream(
  chunks: Array<{ text: string; delayMs?: number }>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (chunk.delayMs && chunk.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, chunk.delayMs));
        }
        controller.enqueue(encoder.encode(chunk.text));
      }
      controller.close();
    },
  });
}

async function seedWorkspace(title: string) {
  const { store, org } = await createStudio(title);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const role = await store.getRoleByCode(org.id, "employee");
  const emp = await hire(store, org.id, `${title} Runner`);
  const orgDo = organizationStub(org.id);
  await orgDo.adoptEmployee({ ...owner, employeeId: emp.id });
  await orgDo.assignRole({ ...owner, employeeId: emp.id, roleId: role!.id });
  const tok = (await orgDo.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;
  const room = await store.createRoom(org.id, { name: `${title} Room`, departmentId: null });
  const stub = roomStub(org.id, room.id);
  await stub.join({ ...owner, roomId: room.id, employeeId: emp.id });

  // Second observer agent for live WebSocket message.delta verification
  const observer = await hire(store, org.id, `${title} Observer`);
  await orgDo.adoptEmployee({ ...owner, employeeId: observer.id });
  await orgDo.assignRole({ ...owner, employeeId: observer.id, roleId: role!.id });
  await stub.join({ ...owner, roomId: room.id, employeeId: observer.id });
  const observerSession = await openBrowserSession(org, observer.id);

  onTestFinished(async () => {
    await env.DB.prepare(`DELETE FROM hosted_runner_runs WHERE org_id = ?`).bind(org.id).run();
  });

  return { store, org, owner, emp, tok, room, stub, observer, observerSession, orgDo };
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
  const frames: Array<RoomEnvelope | { v: number; type: string; data: unknown }> = [];
  ws.addEventListener("message", (ev) => {
    frames.push(JSON.parse(String(ev.data)) as { v: number; type: string; data: unknown });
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
  return { ws, frames };
}

describe("Wave N1: Hosted Runner Native SSE Token Streaming, Cloud Starter Agent & Worktree Tier Gating", () => {
  it("validates RoomMessageDeltaData protocol frames strictly", () => {
    const valid: RoomMessageDeltaData = {
      room_id: createId("room"),
      stream_id: "strm_0123456789abcdef01234567",
      trigger_seq: 4,
      actor_type: "employee",
      actor_id: createId("emp"),
      delta: "Hello team",
      chunk_index: 0,
      done: false,
    };
    expect(isValidMessageDeltaData(valid)).toBe(true);
    expect(isValidMessageDeltaData({ ...valid, delta: "", chunk_index: 3, done: true })).toBe(true);
    expect(isValidMessageDeltaData({ ...valid, room_id: "bad_room" })).toBe(false);
    expect(isValidMessageDeltaData({ ...valid, actor_type: "human" })).toBe(false);
    expect(isValidMessageDeltaData({ ...valid, actor_id: "usr_123" })).toBe(false);
    expect(isValidMessageDeltaData({ ...valid, chunk_index: -1 })).toBe(false);
    expect(isValidMessageDeltaData({ ...valid, trigger_seq: -1 })).toBe(false);
    expect(isValidMessageDeltaData({ ...valid, stream_id: "" })).toBe(false);
    expect(isValidMessageDeltaData(null)).toBe(false);
  });

  it("streams OpenAI SSE chunks incrementally with secret redaction, 80ms coalescing, and exact usage cost settlement", async () => {
    const ws = await seedWorkspace("N1 OpenAI SSE");
    const rEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      V9_STREAMING_ENABLED: "1",
      ENV: "staging-kumiro",
      WEBHOOK_ENCRYPTION_KEY: ENC,
      BILLING_ENABLED: "0",
      AGENT_DELIVERY: { send: async () => {} },
      DEAD_LETTER: { send: async () => {} },
    });

    const socket = await connectObserverSocket(
      rEnv,
      ws.org.id,
      ws.room.id,
      ws.observer.id,
      ws.observerSession.token,
    );

    const triggerMsg = await ws.stub.postMessage({
      ...ws.owner,
      roomId: ws.room.id,
      body: "Stream OpenAI status please",
      idempotencyKey: "n1_openai_1",
      mentionsJson: JSON.stringify([ws.emp.id]),
    });

    const putRes = await api(rEnv, `/orgs/${ws.org.id}/agents/${ws.emp.id}/runner`, {
      token: ws.tok,
      method: "PUT",
      json: {
        provider: "openai",
        model: "gpt-4o-mini",
        api_key: "sk-openai-test-key-1234",
        monthly_budget_cents: 500,
      },
    });
    expect(putRes.status).toBe(200);

    const capturedBodies: Array<Record<string, unknown>> = [];
    let capturedAccept = "";
    const leakedSecret = ["sk", "proj", "1234567890abcdef1234567890abcdef"].join("-");

    const openaiSseFetcher: typeof fetch = async (_input, init) => {
      capturedAccept = new Headers(init?.headers).get("accept") ?? "";
      capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      // Split SSE frames across arbitrary boundaries and \r\n + \n
      const stream = makeSseStream([
        {
          text: 'data: {"choices":[{"delta":{"content":"First chunk. "}}]}\r\n\r',
        },
        {
          text: `\ndata: {"choices":[{"delta":{"content":"Secret ${leakedSecret} "}}]}\n\n`,
          delayMs: 10,
        },
        {
          text: 'data: {"choices":[{"delta":{"content":"and delayed chunk."}}]}\n\n',
          delayMs: 95,
        },
        {
          text: 'data: {"choices":[],"usage":{"prompt_tokens":400,"completion_tokens":200}}\r\n\r\ndata: [DONE]\r\n\r\n',
          delayMs: 5,
        },
      ]);
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    };

    const job: HostedRunnerQueueJob = {
      kind: "v7_hosted_runner",
      org_id: ws.org.id,
      room_id: ws.room.id,
      employee_id: ws.emp.id,
      trigger_seq: triggerMsg.event!.seq,
      trigger_event_id: triggerMsg.event!.event_id,
      actor_type: "human",
      actor_id: ws.org.createdByUserId,
      body: "Stream OpenAI status please",
      attempt: 1,
    };

    const outcome = await executeHostedRunnerJob(rEnv, job, openaiSseFetcher);
    expect(outcome.outcome).toBe("completed");
    expect(capturedAccept).toContain("text/event-stream");
    expect(capturedBodies[0]?.stream).toBe(true);
    expect(capturedBodies[0]?.stream_options).toEqual({ include_usage: true });

    const deltaIndices: number[] = [];
    let createdFrameIdx = -1;
    socket.frames.forEach((f, idx) => {
      if (f.type === "message.delta") deltaIndices.push(idx);
      if (
        f.type === "message.created" &&
        (f.data as { actor_id?: string })?.actor_id === ws.emp.id
      ) {
        createdFrameIdx = idx;
      }
    });

    expect(deltaIndices.length).toBeGreaterThanOrEqual(2);
    expect(createdFrameIdx).toBeGreaterThan(deltaIndices[deltaIndices.length - 1]!);

    const deltaPayloads = socket.frames
      .filter((f) => f.type === "message.delta")
      .map((f) => f.data as RoomMessageDeltaData);
    for (const d of deltaPayloads) {
      expect(isValidMessageDeltaData(d)).toBe(true);
      expect(d.delta).not.toContain(leakedSecret);
      expect(d.trigger_seq).toBe(triggerMsg.event!.seq);
      expect(d.actor_id).toBe(ws.emp.id);
    }
    expect(deltaPayloads[deltaPayloads.length - 1]!.done).toBe(true);

    const createdFrame = socket.frames[createdFrameIdx] as { data: { body: string } };
    expect(createdFrame.data.body).toContain("First chunk.");
    expect(createdFrame.data.body).toContain("and delayed chunk.");
    expect(createdFrame.data.body).not.toContain(leakedSecret);

    const expectedCost = estimateRunnerCostCents("openai", "gpt-4o-mini", 400, 200);
    const runRow = await env.DB.prepare(
      `SELECT status, prompt_tokens, completion_tokens, estimated_cost_cents
       FROM hosted_runner_runs WHERE org_id = ? AND trigger_seq = ?`,
    )
      .bind(ws.org.id, triggerMsg.event!.seq)
      .first<{
        status: string;
        prompt_tokens: number;
        completion_tokens: number;
        estimated_cost_cents: number;
      }>();
    expect(runRow).toEqual({
      status: "completed",
      prompt_tokens: 400,
      completion_tokens: 200,
      estimated_cost_cents: expectedCost,
    });
  });

  it("streams Anthropic and Gemini SSE chunks, supports openai_compatible usage fallback, and preserves non-SSE JSON fallback", async () => {
    const ws = await seedWorkspace("N1 MultiProvider SSE");
    const rEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      V9_STREAMING_ENABLED: "1",
      ENV: "staging-kumiro",
      WEBHOOK_ENCRYPTION_KEY: ENC,
      BILLING_ENABLED: "0",
      AGENT_DELIVERY: { send: async () => {} },
      DEAD_LETTER: { send: async () => {} },
    });

    const socket = await connectObserverSocket(
      rEnv,
      ws.org.id,
      ws.room.id,
      ws.observer.id,
      ws.observerSession.token,
    );

    // Post all trigger messages before enabling hosted_runner participant mode so background queue
    // does not race with deterministic custom SSE fetchers.
    const mAnt = await ws.stub.postMessage({
      ...ws.owner,
      roomId: ws.room.id,
      body: "Anthropic SSE test",
      idempotencyKey: "n1_ant_1",
      mentionsJson: JSON.stringify([ws.emp.id]),
    });
    const mGem = await ws.stub.postMessage({
      ...ws.owner,
      roomId: ws.room.id,
      body: "Gemini SSE test",
      idempotencyKey: "n1_gem_1",
      mentionsJson: JSON.stringify([ws.emp.id]),
    });
    const mJson = await ws.stub.postMessage({
      ...ws.owner,
      roomId: ws.room.id,
      body: "Fallback JSON test",
      idempotencyKey: "n1_json_fb",
      mentionsJson: JSON.stringify([ws.emp.id]),
    });
    const mCompat = await ws.stub.postMessage({
      ...ws.owner,
      roomId: ws.room.id,
      body: "Compat stream without usage",
      idempotencyKey: "n1_compat_1",
      mentionsJson: JSON.stringify([ws.emp.id]),
    });

    // 1. Anthropic SSE streaming
    await api(rEnv, `/orgs/${ws.org.id}/agents/${ws.emp.id}/runner`, {
      token: ws.tok,
      method: "PUT",
      json: {
        provider: "anthropic",
        model: "claude-3-5-haiku",
        api_key: "sk-ant-stream-1234",
        monthly_budget_cents: 500,
      },
    });

    const antBodies: Array<Record<string, unknown>> = [];
    const antSseFetcher: typeof fetch = async (_u, init) => {
      antBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      const stream = makeSseStream([
        {
          text: 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":500,"output_tokens":1}}}\n\n',
        },
        {
          text: 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude streaming "}}\n\n',
        },
        {
          text: 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"reply complete."}}\n\n',
          delayMs: 90,
        },
        {
          text: 'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":250}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        },
      ]);
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const antRes = await executeHostedRunnerJob(
      rEnv,
      {
        kind: "v7_hosted_runner",
        org_id: ws.org.id,
        room_id: ws.room.id,
        employee_id: ws.emp.id,
        trigger_seq: mAnt.event!.seq,
        trigger_event_id: mAnt.event!.event_id,
        actor_type: "human",
        actor_id: ws.org.createdByUserId,
        body: "Anthropic SSE test",
        attempt: 1,
      },
      antSseFetcher,
    );
    expect(antRes.outcome).toBe("completed");
    expect(antBodies[0]?.stream).toBe(true);
    const antRun = await env.DB.prepare(
      `SELECT prompt_tokens, completion_tokens, estimated_cost_cents FROM hosted_runner_runs WHERE org_id = ? AND trigger_seq = ?`,
    )
      .bind(ws.org.id, mAnt.event!.seq)
      .first<{ prompt_tokens: number; completion_tokens: number; estimated_cost_cents: number }>();
    expect(antRun).toEqual({
      prompt_tokens: 500,
      completion_tokens: 250,
      estimated_cost_cents: estimateRunnerCostCents("anthropic", "claude-3-5-haiku", 500, 250),
    });

    // 2. Gemini SSE streaming (:streamGenerateContent?alt=sse)
    await api(rEnv, `/orgs/${ws.org.id}/agents/${ws.emp.id}/runner`, {
      token: ws.tok,
      method: "PUT",
      json: {
        provider: "gemini",
        model: "gemini-2.5-flash",
        api_key: "AIzaSyGeminiTestKey1234",
        monthly_budget_cents: 500,
      },
    });

    let geminiUrl = "";
    const geminiSseFetcher: typeof fetch = async (input) => {
      geminiUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const stream = makeSseStream([
        {
          text: 'data: {"candidates":[{"content":{"parts":[{"text":"Gemini part one, "}]}}],"usageMetadata":{"promptTokenCount":300,"candidatesTokenCount":40}}\r\n\r\n',
        },
        {
          text: 'data: {"candidates":[{"content":{"parts":[{"text":"part two!"}]}}],"usageMetadata":{"promptTokenCount":300,"candidatesTokenCount":120}}\r\n\r\n',
          delayMs: 90,
        },
      ]);
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const gemRes = await executeHostedRunnerJob(
      rEnv,
      {
        kind: "v7_hosted_runner",
        org_id: ws.org.id,
        room_id: ws.room.id,
        employee_id: ws.emp.id,
        trigger_seq: mGem.event!.seq,
        trigger_event_id: mGem.event!.event_id,
        actor_type: "human",
        actor_id: ws.org.createdByUserId,
        body: "Gemini SSE test",
        attempt: 1,
      },
      geminiSseFetcher,
    );
    expect(gemRes.outcome).toBe("completed");
    expect(geminiUrl).toContain(":streamGenerateContent?alt=sse");
    const gemRun = await env.DB.prepare(
      `SELECT prompt_tokens, completion_tokens, estimated_cost_cents FROM hosted_runner_runs WHERE org_id = ? AND trigger_seq = ?`,
    )
      .bind(ws.org.id, mGem.event!.seq)
      .first<{ prompt_tokens: number; completion_tokens: number; estimated_cost_cents: number }>();
    expect(gemRun).toEqual({
      prompt_tokens: 300,
      completion_tokens: 120,
      estimated_cost_cents: estimateRunnerCostCents("gemini", "gemini-2.5-flash", 300, 120),
    });

    // Age prior runs out of the 3-runs/60s rate limit window before testing fallback + openai_compatible
    await env.DB.prepare(
      `UPDATE hosted_runner_runs SET created_at = '2020-01-01T00:00:00Z' WHERE org_id = ?`,
    )
      .bind(ws.org.id)
      .run();

    // 3. JSON non-SSE fallback under V9_STREAMING_ENABLED="1"
    const jsonFallbackFetcher: typeof fetch = async () =>
      Response.json({
        candidates: [{ content: { parts: [{ text: "Fallback JSON Gemini reply." }] } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
      });

    const fbRes = await executeHostedRunnerJob(
      rEnv,
      {
        kind: "v7_hosted_runner",
        org_id: ws.org.id,
        room_id: ws.room.id,
        employee_id: ws.emp.id,
        trigger_seq: mJson.event!.seq,
        trigger_event_id: mJson.event!.event_id,
        actor_type: "human",
        actor_id: ws.org.createdByUserId,
        body: "Fallback JSON test",
        attempt: 1,
      },
      jsonFallbackFetcher,
    );
    expect(fbRes.outcome).toBe("completed");

    // 4. openai_compatible omitting usage in SSE stream estimates deterministic integer tokens
    await api(rEnv, `/orgs/${ws.org.id}/agents/${ws.emp.id}/runner`, {
      token: ws.tok,
      method: "PUT",
      json: {
        provider: "openai_compatible",
        model: "vllm-qwen-coder",
        base_url: "https://llm.public-gateway.example/v1",
        api_key: "sk-vllm-1234",
        monthly_budget_cents: 500,
      },
    });
    const publicDns: typeof fetch = async () =>
      Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    const compatFetcher: typeof fetch = async () =>
      new Response(
        makeSseStream([
          {
            text: 'data: {"choices":[{"delta":{"content":"Compatible response without usage block."}}]}\n\n',
          },
          { text: "data: [DONE]\n\n" },
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );

    const compatRes = await executeHostedRunnerJob(
      rEnv,
      {
        kind: "v7_hosted_runner",
        org_id: ws.org.id,
        room_id: ws.room.id,
        employee_id: ws.emp.id,
        trigger_seq: mCompat.event!.seq,
        trigger_event_id: mCompat.event!.event_id,
        actor_type: "human",
        actor_id: ws.org.createdByUserId,
        body: "Compat stream without usage",
        attempt: 1,
      },
      compatFetcher,
      25_000,
      publicDns,
    );
    expect(compatRes.outcome).toBe("completed");
    const compatRun = await env.DB.prepare(
      `SELECT prompt_tokens, completion_tokens, status FROM hosted_runner_runs WHERE org_id = ? AND trigger_seq = ?`,
    )
      .bind(ws.org.id, mCompat.event!.seq)
      .first<{ prompt_tokens: number; completion_tokens: number; status: string }>();
    expect(compatRun?.status).toBe("completed");
    expect(
      Number.isSafeInteger(compatRun?.prompt_tokens) && (compatRun?.prompt_tokens ?? 0) > 0,
    ).toBe(true);
    expect(
      Number.isSafeInteger(compatRun?.completion_tokens) && (compatRun?.completion_tokens ?? 0) > 0,
    ).toBe(true);

    // Verify WebSocket received message.delta frames for Anthropic, Gemini, and openai_compatible streams
    const allDeltas = socket.frames.filter((f) => f.type === "message.delta");
    expect(allDeltas.length).toBeGreaterThanOrEqual(5);
  });

  it("fails closed 503 when STARTER_LLM_API_KEY is missing, streams real Neo.FPT.ai replies when configured, supports cookie+CSRF & auto-bind, and enforces 50 runs/month Free quota", async () => {
    const ws = await seedWorkspace("N1 Starter Agent");
    const flagOffEnv = withEnv({ V9_STARTER_AGENT_ENABLED: "0" });
    const unconfiguredEnv = withEnv({
      ENV: "test",
      V9_STARTER_AGENT_ENABLED: "1",
      V9_STREAMING_ENABLED: "1",
      W1_SECURITY_HARDENING_ENABLED: "1",
    });
    const starterEnv = withEnv({
      ENV: "test",
      V9_STARTER_AGENT_ENABLED: "1",
      V9_STREAMING_ENABLED: "1",
      W1_SECURITY_HARDENING_ENABLED: "1",
      STARTER_LLM_API_KEY: ["fixture", "starter", "neo", "0001"].join("-"),
      STARTER_LLM_BASE_URL: "https://token-api.fpt.ai/v1",
      STARTER_LLM_MODEL: "Qwen3-32B",
    });

    // 1. Flag off -> 404 FEATURE_DISABLED
    expect(
      (
        await api(flagOffEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent/activate`, {
          token: ws.tok,
          method: "POST",
          json: { prompt: "Hello" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(flagOffEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent`, {
          token: ws.tok,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(flagOffEnv, `/orgs/${ws.org.id}/entitlements/cloud-worktrees`, {
          token: ws.tok,
        })
      ).status,
    ).toBe(404);

    // 1b. Missing STARTER_LLM_API_KEY -> fail-closed 503 STARTER_LLM_UNCONFIGURED (never static text or fake 402)
    const unconfStatusRes = await api(
      unconfiguredEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent`,
      { token: ws.tok },
    );
    expect(unconfStatusRes.status).toBe(200);
    expect(await unconfStatusRes.json()).toMatchObject({
      configured: false,
      available: false,
      bound: false,
    });
    const unconfActRes = await api(
      unconfiguredEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent/activate`,
      {
        token: ws.tok,
        method: "POST",
        json: { prompt: "Should fail closed" },
      },
    );
    expect(unconfActRes.status).toBe(503);
    expect(((await unconfActRes.json()) as { error: { code: string } }).error.code).toBe(
      "STARTER_LLM_UNCONFIGURED",
    );

    // Stub globalThis.fetch for DoH + Neo.FPT.ai OpenAI-compatible SSE streaming
    const origFetch = globalThis.fetch.bind(globalThis);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.startsWith("https://cloudflare-dns.com/dns-query")) {
          return new Response(
            JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }),
            {
              status: 200,
              headers: { "content-type": "application/dns-json" },
            },
          );
        }
        if (urlStr === "https://token-api.fpt.ai/v1/chat/completions") {
          const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
            messages?: Array<{ content?: string }>;
          };
          const userMsg = parsedBody.messages?.[1]?.content ?? "";
          const replyText = userMsg.includes("Plan our V9 edge launch checklist")
            ? "Neo.FPT.ai Launch Checklist: 1) Verify D1 migrations, 2) Run staging smoke."
            : "Neo.FPT.ai real streamed response.";
          const half = Math.ceil(replyText.length / 2);
          return new Response(
            makeSseStream([
              {
                text: `data: ${JSON.stringify({ choices: [{ delta: { content: replyText.slice(0, half) } }] })}\n\n`,
              },
              {
                text: `data: ${JSON.stringify({ choices: [{ delta: { content: replyText.slice(half) } }], usage: { prompt_tokens: 42, completion_tokens: 24 } })}\n\n`,
              },
              { text: "data: [DONE]\n\n" },
            ]),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return origFetch(input, init);
      });
    onTestFinished(() => {
      fetchSpy.mockRestore();
    });

    // Attach WS observer to verify live message.delta streaming from Starter Agent
    const obs = await connectObserverSocket(
      starterEnv,
      ws.org.id,
      ws.room.id,
      ws.observer.id,
      ws.observerSession.token,
    );

    // 2. Activate Starter Agent with initial prompt and verify real Neo.FPT.ai streamed reply
    const t0 = Date.now();
    const actRes = await api(
      starterEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent/activate`,
      {
        token: ws.tok,
        method: "POST",
        json: { prompt: "Plan our V9 edge launch checklist" },
      },
    );
    const elapsedMs = Date.now() - t0;
    expect(actRes.status).toBe(200);
    expect(elapsedMs).toBeLessThan(30_000);
    const actBody = (await actRes.json()) as {
      ok: boolean;
      created_binding: boolean;
      employee_id: string;
      starter_slug: string;
      monthly_free_runs_limit: number;
      used_runs: number;
      remaining_runs: number;
      plan_tier: string;
      reply: { posted: boolean; seq: number; body: string } | null;
    };
    expect(actBody.ok).toBe(true);
    expect(actBody.created_binding).toBe(true);
    expect(actBody.starter_slug).toBe(STARTER_AGENT_SLUG);
    expect(actBody.monthly_free_runs_limit).toBe(FREE_STARTER_MONTHLY_RUNS);
    expect(actBody.used_runs).toBe(1);
    expect(actBody.remaining_runs).toBe(49);
    expect(actBody.plan_tier).toBe("free");
    expect(actBody.reply?.posted).toBe(true);
    expect(actBody.reply?.body).toContain("Neo.FPT.ai Launch Checklist");
    await new Promise((r) => setTimeout(r, 30));
    expect(obs.frames.some((f) => f.type === "message.delta")).toBe(true);

    // Confirm reply actually exists in RoomDO history from starter employee_id
    const hist = await ws.stub.history({ ...ws.owner, roomId: ws.room.id, limit: 10 });
    const starterMsg = hist.events.find(
      (e) => e.type === "message.created" && e.data.actor_id === actBody.employee_id,
    );
    expect(starterMsg).toBeDefined();

    // 3. Idempotent re-activation via __Host-kumiro_session cookie + CSRF
    const cookieLogin = await api(starterEnv, `/orgs/${ws.org.id}/human-sessions/cookie`, {
      token: ws.tok,
      method: "POST",
    });
    expect(cookieLogin.status).toBe(200);
    const { csrf_token: csrf } = (await cookieLogin.json()) as { csrf_token: string };
    const sessionCookie = extractCookieValue(cookieLogin, "__Host-kumiro_session");
    const cookieHeader = `__Host-kumiro_session=${sessionCookie}; __Host-kumiro_csrf=${csrf}`;

    const reactivateRes = await api(
      starterEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent/activate`,
      {
        method: "POST",
        headers: { cookie: cookieHeader, "x-csrf-token": csrf },
        json: {},
      },
    );
    expect(reactivateRes.status).toBe(200);
    const reactivateBody = (await reactivateRes.json()) as typeof actBody;
    expect(reactivateBody.created_binding).toBe(false);
    expect(reactivateBody.employee_id).toBe(actBody.employee_id);
    expect(reactivateBody.used_runs).toBe(1);
    expect(reactivateBody.remaining_runs).toBe(49);

    // GET status endpoint
    const statusRes = await api(
      starterEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent`,
      { headers: { cookie: cookieHeader } },
    );
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      bound: boolean;
      employee_id: string;
      monthly_free_runs_limit: number;
      used_runs: number;
      remaining_runs: number;
      plan_tier: string;
    };
    expect(statusBody).toMatchObject({
      bound: true,
      employee_id: actBody.employee_id,
      monthly_free_runs_limit: 50,
      used_runs: 1,
      remaining_runs: 49,
      plan_tier: "free",
    });

    // 4. Auto-bind on POST /orgs/:orgId/rooms with activate_starter_agent: true
    const createRoomRes = await api(starterEnv, `/orgs/${ws.org.id}/rooms`, {
      token: ws.tok,
      method: "POST",
      headers: { "x-idempotency-key": "n1-room-autobind-01" },
      json: {
        name: "Auto-Bound Starter Room",
        department_id: null,
        activate_starter_agent: true,
      },
    });
    expect(createRoomRes.status).toBe(201);
    const createdRoomBody = (await createRoomRes.json()) as {
      id: string;
      starter_agent?: { employee_id: string; status: string };
    };
    expect(createdRoomBody.starter_agent?.employee_id).toBe(actBody.employee_id);
    expect(createdRoomBody.starter_agent?.status).toBe("active");

    // 5. Abuse lock check -> 403 ORG_ABUSE_LOCKED
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at)
       VALUES (?, 1, 'abuse test', 'ops@kumiro.test', ?)`,
    )
      .bind(ws.org.id, nowIso)
      .run();
    const lockedRes = await api(
      starterEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent/activate`,
      {
        token: ws.tok,
        method: "POST",
        json: { prompt: "Blocked while locked" },
      },
    );
    expect(lockedRes.status).toBe(403);
    expect(((await lockedRes.json()) as { error: { code: string } }).error.code).toBe(
      "ORG_ABUSE_LOCKED",
    );
    await env.DB.prepare(`DELETE FROM w7_org_abuse_locks WHERE org_id = ?`).bind(ws.org.id).run();

    // 6. Enforce 50 runs/month Free quota -> run #50 succeeds, run #51 returns 402 STARTER_FREE_QUOTA_EXCEEDED
    const periodKey = nowIso.slice(0, 7);
    const seedStmts: D1PreparedStatement[] = [];
    for (let i = 2; i <= 49; i += 1) {
      seedStmts.push(
        env.DB.prepare(
          `INSERT INTO hosted_runner_runs (
             id, org_id, room_id, employee_id, trigger_seq, provider, model,
             status, prompt_tokens, completion_tokens, estimated_cost_cents, period_key, created_at, completed_at
           ) VALUES (?, ?, ?, ?, ?, 'kumiro_starter', ?, 'completed', 10, 40, 0, ?, ?, ?)`,
        ).bind(
          `hrun_seed_${ws.org.id.slice(-8)}_${i}`,
          ws.org.id,
          ws.room.id,
          actBody.employee_id,
          10_000 + i,
          STARTER_AGENT_SLUG,
          periodKey,
          nowIso,
          nowIso,
        ),
      );
    }
    await env.DB.batch(seedStmts);

    // Run #50 succeeds
    const run50 = await api(
      starterEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent/activate`,
      {
        token: ws.tok,
        method: "POST",
        json: { prompt: "Run number fifty" },
      },
    );
    expect(run50.status).toBe(200);
    const run50Body = (await run50.json()) as typeof actBody;
    expect(run50Body.used_runs).toBe(50);
    expect(run50Body.remaining_runs).toBe(0);

    // Run #51 returns 402 STARTER_FREE_QUOTA_EXCEEDED
    const run51 = await api(
      starterEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent/activate`,
      {
        token: ws.tok,
        method: "POST",
        json: { prompt: "Run number fifty-one" },
      },
    );
    expect(run51.status).toBe(402);
    const run51Body = (await run51.json()) as {
      error: { code: string; message: string };
      used_runs: number;
      remaining_runs: number;
    };
    expect(run51Body.error.code).toBe("STARTER_FREE_QUOTA_EXCEEDED");
    expect(run51Body.error.message).toMatch(/BYOK|Pro \(\$8\/mo\)/);
    expect(run51Body.used_runs).toBe(50);
    expect(run51Body.remaining_runs).toBe(0);
  });

  it("keeps Starter output private for approve_before_post and blocks read-only runs", async () => {
    const ws = await seedWorkspace("N1 Starter Moderation");
    const starterEnv = withEnv({
      ENV: "test",
      V9_STARTER_AGENT_ENABLED: "1",
      V9_STREAMING_ENABLED: "1",
      W1_SECURITY_HARDENING_ENABLED: "1",
      STARTER_LLM_API_KEY: ["fixture", "starter", "neo", "0002"].join("-"),
      STARTER_LLM_BASE_URL: "https://token-api.fpt.ai/v1",
      STARTER_LLM_MODEL: "Qwen3-32B",
    });
    const origFetch = globalThis.fetch.bind(globalThis);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.startsWith("https://cloudflare-dns.com/dns-query")) {
          return new Response(
            JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }),
            {
              status: 200,
              headers: { "content-type": "application/dns-json" },
            },
          );
        }
        if (urlStr === "https://token-api.fpt.ai/v1/chat/completions") {
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: "Private moderated starter reply" } }],
              usage: { prompt_tokens: 15, completion_tokens: 8 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return origFetch(input, init);
      });
    onTestFinished(() => {
      fetchSpy.mockRestore();
    });
    const bindRes = await api(
      starterEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent/activate`,
      { token: ws.tok, method: "POST", json: {} },
    );
    expect(bindRes.status).toBe(200);
    const binding = (await bindRes.json()) as { employee_id: string };
    await env.DB.prepare(
      `UPDATE employees SET moderation_mode = 'approve_before_post' WHERE id = ?`,
    )
      .bind(binding.employee_id)
      .run();

    const queuedRes = await api(
      starterEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent/activate`,
      { token: ws.tok, method: "POST", json: { prompt: "Queue Starter output" } },
    );
    expect(queuedRes.status).toBe(200);
    const queued = (await queuedRes.json()) as {
      reply: { posted: boolean; pending_approval: boolean; pending_message_id: string };
    };
    expect(queued.reply).toMatchObject({ posted: false, pending_approval: true });
    const pending = await env.DB.prepare(
      `SELECT status FROM v11_pending_agent_messages WHERE id = ? AND employee_id = ?`,
    )
      .bind(queued.reply.pending_message_id, binding.employee_id)
      .first<{ status: string }>();
    expect(pending).toEqual({ status: "pending" });
    expect(
      (await ws.stub.history({ ...ws.owner, roomId: ws.room.id, limit: 20 })).events.some(
        (event) => event.type === "message.created" && event.data.actor_id === binding.employee_id,
      ),
    ).toBe(false);

    await env.DB.prepare(`UPDATE employees SET moderation_mode = 'read_only' WHERE id = ?`)
      .bind(binding.employee_id)
      .run();
    const deniedRes = await api(
      starterEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent/activate`,
      { token: ws.tok, method: "POST", json: { prompt: "Do not run" } },
    );
    expect(deniedRes.status).toBe(403);
    expect(((await deniedRes.json()) as { error: { code: string } }).error.code).toBe(
      "AGENT_READ_ONLY",
    );
  });

  it("gates Cloud Worktree Containers: rejects Free with 402 PLAN_UPGRADE_REQUIRED and allows Pro & Team active and 14-day trialing orgs", async () => {
    const ws = await seedWorkspace("N1 Cloud Worktree Gate");
    const gateEnv = withEnv({
      W2_CF_SANDBOX_ENABLED: "1",
      V9_STARTER_AGENT_ENABLED: "1",
    });

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM billing_subscriptions WHERE org_id = ?`)
        .bind(ws.org.id)
        .run();
    });

    // 1. Free plan: evaluateCloudWorktreeEntitlement & GET entitlements & POST sandbox/runs
    expect(await evaluateCloudWorktreeEntitlement(env.DB, ws.org.id)).toEqual({
      allowed: false,
      planTier: "free",
      starterFreeRunsLimit: 50,
      reason: "PLAN_UPGRADE_REQUIRED",
    });

    const freeEntRes = await api(gateEnv, `/orgs/${ws.org.id}/entitlements/cloud-worktrees`, {
      token: ws.tok,
    });
    expect(freeEntRes.status).toBe(200);
    expect(await freeEntRes.json()).toMatchObject({
      allowed: false,
      plan_tier: "free",
      starter_free_runs_limit: 50,
      reason: "PLAN_UPGRADE_REQUIRED",
    });

    const freeWorktreeRes = await api(
      gateEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/sandbox/runs`,
      {
        token: ws.tok,
        method: "POST",
        json: {
          command: "npm test",
          backend: "cloud_worktree",
        },
      },
    );
    expect(freeWorktreeRes.status).toBe(402);
    expect(await freeWorktreeRes.json()).toMatchObject({
      error: {
        code: "PLAN_UPGRADE_REQUIRED",
        message: "Cloud Worktree Containers require Pro ($8/mo) or Team ($20/seat/mo).",
        required_plans: ["pro", "team"],
      },
    });

    // Default (non-cloud_worktree) sandbox run on Free org remains 100% allowed
    const freeDefaultSandbox = await api(
      gateEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/sandbox/runs`,
      {
        token: ws.tok,
        method: "POST",
        json: { command: "pwd" },
      },
    );
    expect(freeDefaultSandbox.status).toBe(201);

    const futureIso = new Date(Date.now() + 14 * 86_400_000).toISOString();
    const nowIso = new Date().toISOString();

    const upsertW7Sub = async (
      planCode: "pro" | "team",
      status: "trialing" | "active",
      seats = 1,
    ) => {
      await env.DB.prepare(`DELETE FROM billing_subscriptions WHERE org_id = ?`)
        .bind(ws.org.id)
        .run();
      await env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           status, plan_tier, billing_interval, seats, seat_quantity,
           trial_ends_at, current_period_start, current_period_end, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, 'monthly', ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          `sub_${ws.org.id.slice(-12)}_${planCode}_${status}`,
          ws.org.createdByUserId,
          ws.org.id,
          `${planCode}_monthly`,
          status,
          status,
          planCode,
          seats,
          seats,
          status === "trialing" ? futureIso : null,
          nowIso,
          futureIso,
          nowIso,
          nowIso,
        )
        .run();
    };

    // 2. Pro 14-day trialing -> allowed
    await upsertW7Sub("pro", "trialing", 1);
    expect(await evaluateCloudWorktreeEntitlement(env.DB, ws.org.id)).toEqual({
      allowed: true,
      planTier: "pro",
      starterFreeRunsLimit: 50,
    });
    const proTrialRes = await api(gateEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/sandbox/runs`, {
      token: ws.tok,
      method: "POST",
      json: { command: "npm test", backend: "cloud_worktree" },
    });
    expect(proTrialRes.status).toBe(201);

    // 3. Pro active -> allowed
    await upsertW7Sub("pro", "active", 1);
    const proActiveRes = await api(gateEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/sandbox/runs`, {
      token: ws.tok,
      method: "POST",
      json: { command: "pwd", mode: "cloud_worktree" },
    });
    expect(proActiveRes.status).toBe(201);

    // 4. Team 14-day trialing -> allowed
    await upsertW7Sub("team", "trialing", 3);
    expect(await evaluateCloudWorktreeEntitlement(env.DB, ws.org.id)).toEqual({
      allowed: true,
      planTier: "team",
      starterFreeRunsLimit: 50,
    });
    const teamTrialRes = await api(gateEnv, `/orgs/${ws.org.id}/rooms/${ws.room.id}/sandbox/runs`, {
      token: ws.tok,
      method: "POST",
      json: { command: "npm test", backend: "cloud_worktree" },
    });
    expect(teamTrialRes.status).toBe(201);

    // 5. Team active -> allowed
    await upsertW7Sub("team", "active", 3);
    const teamActiveEnt = await api(gateEnv, `/orgs/${ws.org.id}/entitlements/cloud-worktrees`, {
      token: ws.tok,
    });
    expect(teamActiveEnt.status).toBe(200);
    expect(await teamActiveEnt.json()).toMatchObject({
      allowed: true,
      plan_tier: "team",
    });
    const teamActiveRes = await api(
      gateEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/sandbox/runs`,
      {
        token: ws.tok,
        method: "POST",
        json: { command: "ls", backend: "cloud_worktree" },
      },
    );
    expect(teamActiveRes.status).toBe(201);
  });

  it("enforces separate TTFT and inter-chunk idle timeouts without prematurely aborting active multi-chunk streams", async () => {
    const ws = await seedWorkspace("N1 Stream Timeouts");
    const queuedRetries: HostedRunnerQueueJob[] = [];
    const rEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      V9_STREAMING_ENABLED: "1",
      ENV: "staging-kumiro",
      WEBHOOK_ENCRYPTION_KEY: ENC,
      BILLING_ENABLED: "0",
      AGENT_DELIVERY: {
        send: async (b: unknown) => void queuedRetries.push(b as HostedRunnerQueueJob),
      },
      DEAD_LETTER: { send: async () => {} },
    });

    const mActive = await ws.stub.postMessage({
      ...ws.owner,
      roomId: ws.room.id,
      body: "Long active reasoning stream",
      idempotencyKey: "n1_to_active",
      mentionsJson: JSON.stringify([ws.emp.id]),
    });
    const mTtft = await ws.stub.postMessage({
      ...ws.owner,
      roomId: ws.room.id,
      body: "Stalled TTFT stream",
      idempotencyKey: "n1_to_ttft",
      mentionsJson: JSON.stringify([ws.emp.id]),
    });
    const mIdle = await ws.stub.postMessage({
      ...ws.owner,
      roomId: ws.room.id,
      body: "Stalled inter-chunk stream",
      idempotencyKey: "n1_to_idle",
      mentionsJson: JSON.stringify([ws.emp.id]),
    });

    await api(rEnv, `/orgs/${ws.org.id}/agents/${ws.emp.id}/runner`, {
      token: ws.tok,
      method: "PUT",
      json: {
        provider: "openai",
        model: "gpt-4o-mini",
        api_key: "sk-openai-timeout-1234",
        monthly_budget_cents: 500,
      },
    });

    // 1. Active stream taking ~120ms across 4 chunks succeeds even when ttft=60ms and idle=60ms (total=500ms)
    const activeReasoningFetcher: typeof fetch = async () =>
      new Response(
        makeSseStream([
          { text: 'data: {"choices":[{"delta":{"content":"Step 1... "}}]}\n\n', delayMs: 20 },
          { text: 'data: {"choices":[{"delta":{"content":"Step 2... "}}]}\n\n', delayMs: 30 },
          { text: 'data: {"choices":[{"delta":{"content":"Step 3... "}}]}\n\n', delayMs: 30 },
          {
            text: 'data: {"choices":[{"delta":{"content":"Done."}}],"usage":{"prompt_tokens":50,"completion_tokens":25}}\n\ndata: [DONE]\n\n',
            delayMs: 30,
          },
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );

    const activeRes = await executeHostedRunnerJob(
      rEnv,
      {
        kind: "v7_hosted_runner",
        org_id: ws.org.id,
        room_id: ws.room.id,
        employee_id: ws.emp.id,
        trigger_seq: mActive.event!.seq,
        trigger_event_id: mActive.event!.event_id,
        actor_type: "human",
        actor_id: ws.org.createdByUserId,
        body: "Long active reasoning stream",
        attempt: 1,
      },
      activeReasoningFetcher,
      25_000,
      undefined,
      { ttftTimeoutMs: 80, idleTimeoutMs: 80, totalTimeoutMs: 1_000 },
    );
    expect(activeRes.outcome).toBe("completed");

    // 2. Stalled TTFT (headers never arrive within ttftTimeoutMs) aborts with STREAM_TTFT_TIMEOUT
    const stalledTtftFetcher: typeof fetch = async (_u, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("ABORTED")));
      });

    const ttftRes = await executeHostedRunnerJob(
      rEnv,
      {
        kind: "v7_hosted_runner",
        org_id: ws.org.id,
        room_id: ws.room.id,
        employee_id: ws.emp.id,
        trigger_seq: mTtft.event!.seq,
        trigger_event_id: mTtft.event!.event_id,
        actor_type: "human",
        actor_id: ws.org.createdByUserId,
        body: "Stalled TTFT stream",
        attempt: 3,
      },
      stalledTtftFetcher,
      25_000,
      undefined,
      { ttftTimeoutMs: 40, idleTimeoutMs: 200, totalTimeoutMs: 1_000 },
    );
    expect(ttftRes.outcome).toBe("failed");
    const ttftRun = await env.DB.prepare(
      `SELECT error_code FROM hosted_runner_runs WHERE org_id = ? AND trigger_seq = ?`,
    )
      .bind(ws.org.id, mTtft.event!.seq)
      .first<{ error_code: string }>();
    expect(ttftRun?.error_code).toBe("STREAM_TTFT_TIMEOUT");

    // 3. Stalled inter-chunk idle timeout after first token aborts with STREAM_IDLE_TIMEOUT
    const stalledIdleFetcher: typeof fetch = async () =>
      new Response(
        makeSseStream([
          { text: 'data: {"choices":[{"delta":{"content":"First token"}}]}\n\n', delayMs: 5 },
          {
            text: 'data: {"choices":[{"delta":{"content":"Never arrives in time"}}]}\n\n',
            delayMs: 150,
          },
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );

    const idleRes = await executeHostedRunnerJob(
      rEnv,
      {
        kind: "v7_hosted_runner",
        org_id: ws.org.id,
        room_id: ws.room.id,
        employee_id: ws.emp.id,
        trigger_seq: mIdle.event!.seq,
        trigger_event_id: mIdle.event!.event_id,
        actor_type: "human",
        actor_id: ws.org.createdByUserId,
        body: "Stalled inter-chunk stream",
        attempt: 3,
      },
      stalledIdleFetcher,
      25_000,
      undefined,
      { ttftTimeoutMs: 100, idleTimeoutMs: 45, totalTimeoutMs: 1_000 },
    );
    expect(idleRes.outcome).toBe("failed");
    const idleRun = await env.DB.prepare(
      `SELECT error_code FROM hosted_runner_runs WHERE org_id = ? AND trigger_seq = ?`,
    )
      .bind(ws.org.id, mIdle.event!.seq)
      .first<{ error_code: string }>();
    expect(idleRun?.error_code).toBe("STREAM_IDLE_TIMEOUT");
  });

  it("hardens audit regressions: cross-chunk SSE DLP holdback, linear O(N) PEM redaction, non-owner starter RBAC, and trimmed key round-trip", async () => {
    const { redactSecrets } = await import("@ai-company/domain");
    const { protectSigningSecret, revealSigningSecret } = await import("../src/webhooks-route");

    // 1. HIGH-2: 17,000 unclosed PEM headers (~476 KB) must complete linearly in < 150ms without ReDoS
    const pathologicalPem = "-----BEGIN PRIVATE KEY-----\n".repeat(17_000);
    const t0 = Date.now();
    const redactedPem = redactSecrets(pathologicalPem);
    expect(Date.now() - t0).toBeLessThan(150);
    expect(redactedPem).toBe("[REDACTED_PRIVATE_KEY]");

    // 2. MED-4: Trailing newline/whitespace on WEBHOOK_ENCRYPTION_KEY encrypts and decrypts cleanly
    const paddedKeyEnv = withEnv({
      ENV: "staging-kumiro",
      WEBHOOK_ENCRYPTION_KEY: `${ENC}\n  `,
    });
    const encVal = await protectSigningSecret(paddedKeyEnv, "whsec_roundtrip_secret_value_123456");
    expect(encVal.startsWith("enc:v1:")).toBe(true);
    expect(await revealSigningSecret(paddedKeyEnv, encVal)).toBe(
      "whsec_roundtrip_secret_value_123456",
    );

    // 3. HIGH-1: Secret streamed 4 characters per SSE frame across coalesce boundaries never leaks partial plaintext in message.delta
    const ws = await seedWorkspace("N1 Cross-Chunk DLP");
    const rEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      V9_STREAMING_ENABLED: "1",
      V9_STARTER_AGENT_ENABLED: "1",
      ENV: "staging-kumiro",
      WEBHOOK_ENCRYPTION_KEY: ENC,
      BILLING_ENABLED: "0",
      AGENT_DELIVERY: { send: async () => {} },
      DEAD_LETTER: { send: async () => {} },
    });

    await api(rEnv, `/orgs/${ws.org.id}/agents/${ws.emp.id}/runner`, {
      token: ws.tok,
      method: "PUT",
      json: {
        provider: "openai",
        model: "gpt-4o-mini",
        api_key: "sk-openai-dlp-check-1234",
        monthly_budget_cents: 500,
      },
    });

    const obs = await connectObserverSocket(
      rEnv,
      ws.org.id,
      ws.room.id,
      ws.observer.id,
      ws.observerSession.token!,
    );

    const trigger = await ws.stub.postMessage({
      ...ws.owner,
      roomId: ws.room.id,
      body: "Stream split secret check",
      idempotencyKey: "n1_cross_chunk_dlp",
      mentionsJson: JSON.stringify([ws.emp.id]),
    });

    const splitSecret = ["sk", "proj", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("-");
    const fullText = `Safe intro before token ${splitSecret} and safe conclusion.`;
    const tinySseChunks: Array<{ text: string; delayMs?: number }> = [];
    for (let i = 0; i < fullText.length; i += 4) {
      const piece = fullText.slice(i, i + 4);
      tinySseChunks.push({
        text: `data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`,
        delayMs: 2,
      });
    }
    tinySseChunks.push({
      text: 'data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":20}}\n\ndata: [DONE]\n\n',
    });

    const dlpRes = await executeHostedRunnerJob(
      rEnv,
      {
        kind: "v7_hosted_runner",
        org_id: ws.org.id,
        room_id: ws.room.id,
        employee_id: ws.emp.id,
        trigger_seq: trigger.event!.seq,
        trigger_event_id: trigger.event!.event_id,
        actor_type: "human",
        actor_id: ws.org.createdByUserId,
        body: "Stream split secret check",
        attempt: 1,
      },
      async () =>
        new Response(makeSseStream(tinySseChunks), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      25_000,
      undefined,
      { coalesceChars: 8, coalesceMs: 1 },
    );
    expect(dlpRes.outcome).toBe("completed");
    await new Promise((r) => setTimeout(r, 40));

    const deltaFrames = obs.frames.filter((f) => f.type === "message.delta") as Array<{
      v: number;
      type: string;
      data: RoomMessageDeltaData;
    }>;
    expect(deltaFrames.length).toBeGreaterThan(0);
    const joinedDeltas = deltaFrames.map((f) => f.data.delta).join("");
    expect(joinedDeltas).not.toContain("sk-proj-");
    expect(joinedDeltas).not.toContain("ABCDEFGH");
    expect(joinedDeltas).toContain("[REDACTED_KEY]");

    // 4. HIGH-3: Non-member / unauthorized human cannot activate starter agent (403)
    const outsider = await ws.store.createHumanUser({ displayName: "Outsider" });
    const nowTs = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO organization_human_memberships (org_id, user_id, role, status, created_at, updated_at) VALUES (?, ?, 'member', 'active', ?, ?)`,
    )
      .bind(ws.org.id, outsider.id, nowTs, nowTs)
      .run();
    const outsiderTok = (
      await ws.orgDo.issueHumanSession({
        orgId: ws.org.id,
        actorType: "human",
        actorId: outsider.id,
        ttlSeconds: 3600,
      })
    ).token!;

    const unauthStarterRes = await api(
      rEnv,
      `/orgs/${ws.org.id}/rooms/${ws.room.id}/starter-agent/activate`,
      {
        token: outsiderTok,
        method: "POST",
        json: { prompt: "Should be forbidden" },
      },
    );
    expect(unauthStarterRes.status).toBe(403);
  });
});
