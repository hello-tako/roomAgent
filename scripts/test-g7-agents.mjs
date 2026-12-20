import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import {
  createApiClient,
  ensureAgentMembership,
  provisionMissingAgents,
} from "./g7-agents/api.mjs";
import { buildBridgeStreamUrl, startBridgeAgent } from "./g7-agents/bridge-agent.mjs";
import {
  ALLOWED_MODES,
  PROD_API_URL,
  STAGING_API_URL,
  collectSecretValues,
  getConfigSecrets,
  parseConfig,
} from "./g7-agents/config.mjs";
import { startHostedRunnerAgent } from "./g7-agents/hosted-runner-agent.mjs";
import { getStatus, runCli, startAgents } from "./g7-agents/index.mjs";
import { startPushAgent, verifyPushSignature } from "./g7-agents/push-agent.mjs";
import { revokeAgents } from "./g7-agents/revoke.mjs";
import { isAddressedRoomMessage, startStreamAgent } from "./g7-agents/stream-agent.mjs";

const mkId = (prefix, n) => `${prefix}_${n.toString(16).padStart(32, "0")}`;
const mkHex64 = (ch) => String(ch).repeat(64);

const ORG_ID = mkId("org", 1);
const ROOM_ID = mkId("room", 1);
const PUSH_ID = mkId("emp", 1);
const STREAM_ID = mkId("emp", 2);
const RUNNER_ID = mkId("emp", 3);
const BRIDGE_ID = mkId("emp", 4);
const HUMAN_ID = mkId("usr", 1);

const SECRET_HUMAN = "placeholder-human-token-0001";
const SECRET_RUNNER_KEY = "placeholder-runner-api-key-0002";
const SECRET_PUSH_PAT = "placeholder-push-pat-0003";
const SECRET_MCP_TOKEN = "placeholder-mcp-token-0004";
const SECRET_BRIDGE_TOKEN = "placeholder-bridge-token-0005";
const SECRET_WEBHOOK = "placeholder-webhook-signing-secret-0006";
const SECRET_JOIN_CODE = mkHex64("a");
const SECRET_SESSION_BEARER = mkHex64("b");

const ALL_CANARIES = [
  SECRET_HUMAN,
  SECRET_RUNNER_KEY,
  SECRET_PUSH_PAT,
  SECRET_MCP_TOKEN,
  SECRET_BRIDGE_TOKEN,
  SECRET_WEBHOOK,
  SECRET_JOIN_CODE,
  SECRET_SESSION_BEARER,
];

function baseEnv(overrides = {}) {
  return {
    G7_OBSERVE: "staging",
    G7_API_URL: STAGING_API_URL,
    G7_ORG_ID: ORG_ID,
    G7_ROOM_ID: ROOM_ID,
    G7_HUMAN_TOKEN: SECRET_HUMAN,
    G7_PUSH_ID: PUSH_ID,
    G7_STREAM_ID: STREAM_ID,
    G7_HOSTED_RUNNER_ID: RUNNER_ID,
    G7_BRIDGE_ID: BRIDGE_ID,
    G7_RUN: "placeholder-run-01",
    G7_PUSH_PUBLIC_URL: "https://tunnel.kumiro.test",
    G7_RUNNER_PROVIDER: "openai",
    G7_RUNNER_MODEL: "gpt-4o-mini",
    G7_RUNNER_API_KEY: SECRET_RUNNER_KEY,
    ...overrides,
  };
}

function assertNoSecrets(value, extra = []) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of [...ALL_CANARIES, ...extra]) {
    assert.equal(text.includes(secret), false, "Secret value leaked into output or error");
  }
}

function signBody(secret, tsSec, rawBody) {
  const mac = createHmac("sha256", secret).update(`${tsSec}.${rawBody}`, "utf8").digest("hex");
  return `t=${tsSec},v1=${mac}`;
}

test("config validates staging origin, never allows prod, and never exposes tokens", () => {
  const cfg = parseConfig(["up"], baseEnv());
  assert.equal(cfg.command, "up");
  assert.equal(cfg.apiUrl, STAGING_API_URL);
  assert.deepEqual(cfg.modes, [...ALLOWED_MODES]);
  assert.equal(cfg.hostedRunner.maxTokens, 512);
  assert.equal(cfg.hostedRunner.monthlyBudgetCents, 500);
  assertNoSecrets(cfg);
  assert.equal(getConfigSecrets(cfg).humanToken, SECRET_HUMAN);
  assert.equal(getConfigSecrets(cfg).runnerApiKey, SECRET_RUNNER_KEY);
  assert.ok(collectSecretValues(cfg).includes(SECRET_HUMAN));

  const autoRunCfg = parseConfig(["status"], baseEnv({ G7_RUN: undefined }));
  assert.match(autoRunCfg.run, /^[a-z0-9-]{12,48}$/);

  const overrideRunCfg = parseConfig(["status", "--run=custom-run-1234"], baseEnv());
  assert.equal(overrideRunCfg.run, "custom-run-1234");

  for (const [argv, envOverrides, opts, expectedCode] of [
    [[], baseEnv(), {}, "INVALID_ARGS"],
    [["unknown"], baseEnv(), {}, "INVALID_ARGS"],
    [["up", "extra"], baseEnv(), {}, "INVALID_ARGS"],
    [["up", "--unknown"], baseEnv(), {}, "INVALID_ARGS"],
    [["status", "--provision-missing"], baseEnv(), {}, "INVALID_ARGS"],
    [["up", "--all-agent-credentials"], baseEnv(), {}, "INVALID_ARGS"],
    [["up", "--keep-alive", "--duration-sec=10"], baseEnv(), {}, "INVALID_ARGS"],
    [["up", "--duration-sec=0"], baseEnv(), {}, "INVALID_CONFIG"],
    [["up", "--modes=push,push"], baseEnv(), {}, "INVALID_ARGS"],
    [["up", "--modes=invalid"], baseEnv(), {}, "INVALID_ARGS"],
    [["up"], baseEnv({ G7_OBSERVE: "prod" }), {}, "INVALID_CONFIG"],
    [["up"], baseEnv({ G7_API_URL: PROD_API_URL }), {}, "FORBIDDEN_ORIGIN"],
    [
      ["up"],
      baseEnv({ G7_API_URL: PROD_API_URL }),
      { allowLocalTestOrigin: true },
      "FORBIDDEN_ORIGIN",
    ],
    [["up"], baseEnv({ G7_API_URL: "http://127.0.0.1:8787" }), {}, "INVALID_CONFIG"],
    [
      ["up"],
      baseEnv({ G7_API_URL: "https://evil.example.com" }),
      { allowLocalTestOrigin: true },
      "INVALID_CONFIG",
    ],
    [["up"], baseEnv({ G7_ORG_ID: "bad" }), {}, "INVALID_CONFIG"],
    [["up"], baseEnv({ G7_ROOM_ID: "bad" }), {}, "INVALID_CONFIG"],
    [["up"], baseEnv({ G7_HUMAN_TOKEN: "   " }), {}, "INVALID_CONFIG"],
    [["up"], baseEnv({ G7_HUMAN_TOKEN: "placeholder bad token" }), {}, "INVALID_CONFIG"],
    [["up"], baseEnv({ G7_STREAM_ID: PUSH_ID }), {}, "INVALID_CONFIG"],
    [["status"], baseEnv({ G7_PUSH_ID: undefined }), {}, "INVALID_CONFIG"],
    [["up"], baseEnv({ G7_RUN: "bad" }), {}, "INVALID_CONFIG"],
    [["up"], baseEnv({ G7_PUSH_PUBLIC_URL: "http://127.0.0.1:9000" }), {}, "INVALID_CONFIG"],
    [["up"], baseEnv({ G7_PUSH_PUBLIC_URL: "https://localhost/hook" }), {}, "INVALID_CONFIG"],
    [["up"], baseEnv({ G7_RUNNER_PROVIDER: "bedrock" }), {}, "INVALID_CONFIG"],
    [["up"], baseEnv({ G7_RUNNER_MODEL: "" }), {}, "INVALID_CONFIG"],
    [["up"], baseEnv({ G7_RUNNER_API_KEY: "" }), {}, "INVALID_CONFIG"],
    [
      ["up"],
      baseEnv({ G7_RUNNER_PROVIDER: "openai_compatible", G7_RUNNER_BASE_URL: undefined }),
      {},
      "INVALID_CONFIG",
    ],
  ]) {
    assert.throws(
      () => parseConfig(argv, envOverrides, opts),
      (err) => {
        assert.equal(err.code, expectedCode);
        assertNoSecrets(err.message);
        return true;
      },
    );
  }

  // --provision-missing on up allows omitted agent IDs without touching network/disk.
  const provCfg = parseConfig(
    ["up", "--provision-missing", "--modes=stream"],
    baseEnv({
      G7_PUSH_ID: undefined,
      G7_STREAM_ID: undefined,
      G7_HOSTED_RUNNER_ID: undefined,
      G7_BRIDGE_ID: undefined,
      G7_PUSH_PUBLIC_URL: undefined,
      G7_RUNNER_API_KEY: undefined,
    }),
  );
  assert.equal(provCfg.agents.stream, null);
  assert.equal(provCfg.provisionMissing, true);
});

test("api client enforces redirect error, sanitizes errors, parses MCP SSE, and ensures/provisions memberships", async () => {
  const requests = [];
  const employees = new Map([
    [
      PUSH_ID,
      {
        id: PUSH_ID,
        status: "active",
        roles: [],
        permissions: [],
        runtime_bindings: [],
      },
    ],
  ]);
  const members = new Set();
  let nextEmpCounter = 10;

  const mockFetch = async (url, init) => {
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    const parsed = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ method: init.method, path: parsed.pathname, headers: init.headers, body });

    if (parsed.pathname === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/snapshot`) {
      return globalThis.Response.json({
        room_id: ROOM_ID,
        head_seq: 5,
        room: { status: "active" },
        members: [...members].map((employee_id) => ({ employee_id })),
        presence: [],
      });
    }
    if (init.method === "GET" && parsed.pathname.startsWith(`/orgs/${ORG_ID}/employees/`)) {
      const empId = parsed.pathname.split("/").at(-1);
      const found = employees.get(empId);
      if (!found) {
        return globalThis.Response.json(
          { error: { code: "NOT_FOUND", message: `missing ${SECRET_HUMAN}` } },
          { status: 404 },
        );
      }
      return globalThis.Response.json(found);
    }
    if (init.method === "POST" && parsed.pathname === `/orgs/${ORG_ID}/employees`) {
      assert.ok(init.headers["x-idempotency-key"]);
      const newId = mkId("emp", ++nextEmpCounter);
      const created = {
        id: newId,
        display_name: body.display_name,
        status: "active",
        roles: [],
        permissions: [],
        runtime_bindings: [],
      };
      employees.set(newId, created);
      return globalThis.Response.json(created, { status: 201 });
    }
    if (init.method === "POST" && parsed.pathname.endsWith("/roles")) {
      const empId = parsed.pathname.split("/")[4];
      assert.equal(body.role_code, "employee");
      assert.ok(init.headers["x-idempotency-key"]);
      employees.get(empId).roles.push({ id: "role_1", code: "employee" });
      return globalThis.Response.json({ employee_id: empId, role_code: "employee" });
    }
    if (init.method === "POST" && parsed.pathname.endsWith("/runtime-bindings")) {
      const empId = parsed.pathname.split("/")[4];
      assert.equal(body.runtime_type, "API");
      assert.equal(body.adapter_type, "webhook");
      assert.ok(init.headers["x-idempotency-key"]);
      employees.get(empId).runtime_bindings.push({ id: "rb_1", status: "active" });
      return globalThis.Response.json({ id: "rb_1", status: "active" }, { status: 201 });
    }
    if (init.method === "POST" && parsed.pathname === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/members`) {
      assert.ok(init.headers["x-idempotency-key"]);
      members.add(body.employee_id);
      return globalThis.Response.json({ room_id: ROOM_ID, employee_id: body.employee_id });
    }
    if (parsed.pathname === "/orgs/leak") {
      return globalThis.Response.json(
        { error: { code: "FORBIDDEN", message: `Bearer ${SECRET_HUMAN} rejected` } },
        { status: 403 },
      );
    }
    if (parsed.pathname === "/orgs/redirected") {
      return {
        ok: true,
        status: 200,
        redirected: true,
        headers: new globalThis.Headers(),
        text: async () => "{}",
      };
    }
    if (parsed.pathname === "/mcp") {
      const ssePayload = `data: ${JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { structuredContent: { ok: true, joined: true } },
      })}\n\n`;
      return new globalThis.Response(ssePayload, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return globalThis.Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  };

  const cfg = parseConfig(
    ["up", "--provision-missing", "--modes=push,stream"],
    baseEnv({
      G7_STREAM_ID: undefined,
      G7_HOSTED_RUNNER_ID: undefined,
      G7_BRIDGE_ID: undefined,
      G7_MCP_TOKEN: SECRET_MCP_TOKEN,
      G7_BRIDGE_TOKEN: SECRET_BRIDGE_TOKEN,
    }),
  );
  const client = createApiClient(cfg, { fetch: mockFetch });

  await assert.rejects(
    () => client.requestJson("GET", "/orgs/leak"),
    (err) => {
      assert.equal(err.code, "FORBIDDEN");
      assertNoSecrets(err.message);
      assertNoSecrets(err.toJSON());
      return true;
    },
  );

  await assert.rejects(
    () => client.requestJson("GET", "/orgs/redirected"),
    (err) => err.code === "REDIRECT_BLOCKED",
  );

  const sseRes = await client.callMcpTool(
    "room_whoami",
    {},
    { token: SECRET_MCP_TOKEN, employeeId: STREAM_ID },
  );
  assert.equal(sseRes.joined, true);

  await ensureAgentMembership(client, {
    orgId: ORG_ID,
    roomId: ROOM_ID,
    employeeId: PUSH_ID,
    mode: "push",
  });
  assert.equal(employees.get(PUSH_ID).roles.length, 1);
  assert.equal(employees.get(PUSH_ID).runtime_bindings.length, 1);
  assert.ok(members.has(PUSH_ID));

  // Idempotent second call does not duplicate role or binding.
  await ensureAgentMembership(client, {
    orgId: ORG_ID,
    roomId: ROOM_ID,
    employeeId: PUSH_ID,
    mode: "push",
    memberSet: members,
  });
  assert.equal(requests.filter((r) => r.method === "POST" && r.path.includes(PUSH_ID)).length, 2);

  // provisionMissingAgents creates missing stream employee and keeps existing push employee.
  const resolved = await provisionMissingAgents(client, {
    orgId: ORG_ID,
    roomId: ROOM_ID,
    run: cfg.run,
    agents: cfg.agents,
    modes: cfg.modes,
  });
  assert.equal(resolved.push, PUSH_ID);
  assert.match(resolved.stream, /^emp_[0-9a-f]{32}$/);
  assert.ok(members.has(resolved.stream));
});

test("push agent verifies HMAC, rejects bad sig/skew, deduplicates delivery, and acks/replies cleanly", async () => {
  const events = [];
  let deletedTargetId = null;
  let revokedTokenId = null;

  const mockFetch = async (url, init) => {
    const pathname = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    events.push({ method: init.method, pathname, body, headers: init.headers });

    if (init.method === "POST" && pathname === `/orgs/${ORG_ID}/tokens`) {
      assert.deepEqual(body.scopes, ["room.read", "room.message.send"]);
      assert.equal(body.expires_in_days, 1);
      return globalThis.Response.json(
        { id: "tok_push_1", token: SECRET_PUSH_PAT },
        { status: 201 },
      );
    }
    if (init.method === "POST" && pathname === `/orgs/${ORG_ID}/agents/${PUSH_ID}/push-targets`) {
      return globalThis.Response.json(
        { id: "apt_1", kind: "webhook", url: body.url, signing_secret: SECRET_WEBHOOK },
        { status: 201 },
      );
    }
    if (init.method === "POST" && pathname === `/v1/rooms/${ROOM_ID}/heartbeat`) {
      assert.equal(init.headers.authorization, `Bearer ${SECRET_PUSH_PAT}`);
      return globalThis.Response.json({ ok: true, state: body.state });
    }
    if (init.method === "POST" && pathname.endsWith("/ack")) {
      return globalThis.Response.json({ ok: true, status: body.status });
    }
    if (init.method === "POST" && pathname === `/v1/rooms/${ROOM_ID}/messages`) {
      assert.equal(init.headers["x-idempotency-key"], "g7_push_placeholder-run-01_42");
      assert.equal(body.reply_to_seq, 42);
      assert.equal(body.body, "Ack push seq 42");
      return globalThis.Response.json({ seq: 43, event_id: mkId("evt", 43) }, { status: 201 });
    }
    if (
      init.method === "DELETE" &&
      pathname === `/orgs/${ORG_ID}/agents/${PUSH_ID}/push-targets/apt_1`
    ) {
      deletedTargetId = "apt_1";
      return globalThis.Response.json({ ok: true, id: "apt_1" });
    }
    if (init.method === "DELETE" && pathname === `/orgs/${ORG_ID}/tokens/tok_push_1`) {
      revokedTokenId = "tok_push_1";
      return globalThis.Response.json({ id: "tok_push_1", revoked: true });
    }
    return globalThis.Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  };

  const fixedNow = 1_750_000_000;
  const cfg = parseConfig(["up", "--modes=push"], baseEnv({ G7_PUSH_PORT: "0" }));
  const client = createApiClient(cfg, { fetch: mockFetch });
  const handle = await startPushAgent({
    config: cfg,
    client,
    employeeId: PUSH_ID,
    nowFn: () => fixedNow,
  });

  try {
    assert.equal(handle.targetId, "apt_1");
    assert.equal(handle.targetUrl, "https://tunnel.kumiro.test/webhook/push");
    assert.equal(
      verifyPushSignature(SECRET_WEBHOOK, signBody(SECRET_WEBHOOK, fixedNow, "{}"), "{}", fixedNow),
      true,
    );
    assert.equal(
      verifyPushSignature(
        SECRET_WEBHOOK,
        signBody(SECRET_WEBHOOK, fixedNow - 301, "{}"),
        "{}",
        fixedNow,
      ),
      false,
    );

    const webhookBody = JSON.stringify({
      id: mkId("evt", 42),
      type: "room.message.created",
      org_id: ORG_ID,
      room_id: ROOM_ID,
      seq: 42,
      employee_id: PUSH_ID,
      data: { room_id: ROOM_ID, seq: 42, actor_type: "human", actor_id: HUMAN_ID, body: "hi" },
    });

    const badSigRes = await fetch(handle.localUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kumiro-signature-256": `t=${fixedNow},v1=${"0".repeat(64)}`,
        "x-kumiro-delivery-id": "whd_bad",
      },
      body: webhookBody,
    });
    assert.equal(badSigRes.status, 401);

    const skewRes = await fetch(handle.localUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kumiro-signature-256": signBody(SECRET_WEBHOOK, fixedNow - 301, webhookBody),
        "x-kumiro-delivery-id": "whd_skew",
      },
      body: webhookBody,
    });
    assert.equal(skewRes.status, 401);

    // Accept valid signed webhook (supports both x-kumiro-delivery-id and x-kumiro-delivery).
    const okRes = await fetch(handle.localUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kumiro-signature-256": signBody(SECRET_WEBHOOK, fixedNow, webhookBody),
        "x-kumiro-delivery": "whd_42",
      },
      body: webhookBody,
    });
    assert.equal(okRes.status, 200);

    const dupRes = await fetch(handle.localUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kumiro-signature-256": signBody(SECRET_WEBHOOK, fixedNow, webhookBody),
        "x-kumiro-delivery-id": "whd_42",
      },
      body: webhookBody,
    });
    assert.equal(dupRes.status, 200);
    assert.equal((await dupRes.json()).duplicate, true);

    await pause(50);

    const ackAndSay = events
      .filter((e) => e.pathname.includes("/deliveries/42/ack") || e.pathname.endsWith("/messages"))
      .map((e) =>
        e.pathname.endsWith("/messages") ? `say:${e.body.body}` : `ack:${e.body.status}`,
      );
    assert.deepEqual(ackAndSay, ["ack:seen", "ack:working", "say:Ack push seq 42", "ack:done"]);
  } finally {
    await handle.stop();
  }

  assert.equal(deletedTargetId, "apt_1");
  assert.equal(revokedTokenId, "tok_push_1");
  const lastHb = events.filter((e) => e.pathname.endsWith("/heartbeat")).at(-1);
  assert.equal(lastHb.body.state, "offline");
});

test("stream agent joins via join code, loops room_wait, acks/says, and cleans up session", async () => {
  const mcpCalls = [];
  let waitPollCount = 0;

  assert.equal(
    isAddressedRoomMessage(
      {
        type: "message.created",
        seq: 5,
        data: { actor_type: "human", actor_id: HUMAN_ID, reply_to_seq: 4, body: "follow up" },
      },
      STREAM_ID,
      new Set([4]),
    ),
    true,
  );
  assert.equal(
    isAddressedRoomMessage(
      {
        type: "message.created",
        seq: 6,
        data: { actor_type: "employee", actor_id: STREAM_ID, mentions: [STREAM_ID], body: "self" },
      },
      STREAM_ID,
    ),
    false,
  );

  const mockFetch = async (url, init) => {
    const pathname = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;

    if (
      init.method === "POST" &&
      pathname === `/orgs/${ORG_ID}/employees/${STREAM_ID}/join-codes`
    ) {
      assert.ok(body.ttl_seconds <= 600);
      return globalThis.Response.json(
        { join_id: "join_1", code: SECRET_JOIN_CODE, expires_at: "2026-12-16T00:00:00Z" },
        { status: 201 },
      );
    }
    if (init.method === "GET" && pathname === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/snapshot`) {
      return globalThis.Response.json({
        room_id: ROOM_ID,
        head_seq: 10,
        members: [],
        presence: [],
      });
    }
    if (init.method === "POST" && pathname === "/mcp") {
      const toolName = body.params.name;
      const args = body.params.arguments;
      mcpCalls.push({ toolName, args, headers: init.headers });

      if (toolName === "room_join") {
        assert.equal(args.join_code, SECRET_JOIN_CODE);
        return globalThis.Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              employee_id: STREAM_ID,
              bearer: SECRET_SESSION_BEARER,
              org_id: ORG_ID,
              room_ids: [ROOM_ID],
              role: "employee",
            },
          },
        });
      }

      assert.equal(init.headers.authorization, `Bearer ${SECRET_SESSION_BEARER}`);
      assert.equal(init.headers["x-employee-id"], STREAM_ID);

      if (toolName === "room_wait") {
        waitPollCount += 1;
        if (waitPollCount === 1) {
          assert.equal(args.since_seq, 10);
          assert.equal(args.only_relevant, true);
          assert.equal(args.auto_seen, false);
          return globalThis.Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                events: [
                  {
                    v: 1,
                    type: "message.created",
                    seq: 11,
                    event_id: mkId("evt", 11),
                    data: {
                      actor_type: "human",
                      actor_id: HUMAN_ID,
                      mentions: [PUSH_ID],
                      body: "other",
                    },
                  },
                  {
                    v: 1,
                    type: "message.created",
                    seq: 12,
                    event_id: mkId("evt", 12),
                    data: {
                      actor_type: "human",
                      actor_id: HUMAN_ID,
                      mentions: [STREAM_ID],
                      body: `G7 placeholder-run-01 1 @${STREAM_ID}`,
                    },
                  },
                ],
                next_seq: 12,
                room_state: "active",
                truncated: false,
              },
            },
          });
        }
        return await new Promise((resolve) => {
          init.signal.addEventListener(
            "abort",
            () => {
              resolve(
                globalThis.Response.json({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: { structuredContent: { events: [], next_seq: 12 } },
                }),
              );
            },
            { once: true },
          );
        });
      }

      if (toolName === "room_say") {
        return globalThis.Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { seq: 13, event_id: mkId("evt", 13) } },
        });
      }

      return globalThis.Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { structuredContent: { ok: true } },
      });
    }
    return globalThis.Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  };

  const cfg = parseConfig(["up", "--modes=stream"], baseEnv());
  const client = createApiClient(cfg, { fetch: mockFetch });
  const handle = await startStreamAgent({ config: cfg, client, employeeId: STREAM_ID });

  await pause(50);
  await handle.stop();

  const sequence = mcpCalls
    .filter((c) => c.toolName !== "room_wait")
    .map((c) =>
      c.toolName === "room_ack"
        ? `ack:${c.args.seq}:${c.args.status}`
        : c.toolName === "room_say"
          ? `say:${c.args.text}:${c.args.reply_to_seq}:${c.args.idempotency_key}`
          : c.toolName,
    );

  assert.deepEqual(sequence, [
    "room_join",
    "room_heartbeat",
    "ack:12:seen",
    "ack:12:working",
    "say:Ack stream seq 12:12:g7_stream_placeholder-run-01_12",
    "ack:12:done",
    "room_leave",
    "session_end",
  ]);
});

test("hosted runner agent puts BYOK config, beats presence, deletes runner, and writes zero repo files", async () => {
  const beforeCwdFiles = readdirSync(process.cwd()).sort();
  const calls = [];

  const mockFetch = async (url, init) => {
    const pathname = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, pathname, body, headers: init.headers });

    if (init.method === "PUT" && pathname === `/orgs/${ORG_ID}/agents/${RUNNER_ID}/runner`) {
      assert.equal(body.provider, "openai");
      assert.equal(body.model, "gpt-4o-mini");
      assert.equal(body.api_key, SECRET_RUNNER_KEY);
      assert.equal(body.max_tokens, 512);
      assert.equal(body.monthly_budget_cents, 500);
      return globalThis.Response.json({
        id: "hrunr_1",
        employee_id: RUNNER_ID,
        provider: "openai",
        model: "gpt-4o-mini",
        api_key_hint: "...0002",
        status: "active",
      });
    }
    if (init.method === "POST" && pathname === `/orgs/${ORG_ID}/tokens`) {
      assert.equal(body.name, "g7-agents-placeholder-run-01-hosted-hb");
      return globalThis.Response.json({ id: "tok_hb_1", token: SECRET_PUSH_PAT }, { status: 201 });
    }
    if (init.method === "POST" && pathname === `/v1/rooms/${ROOM_ID}/heartbeat`) {
      assert.equal(body.delivery_mode, "hosted_runner");
      return globalThis.Response.json({ ok: true });
    }
    if (init.method === "DELETE" && pathname === `/orgs/${ORG_ID}/agents/${RUNNER_ID}/runner`) {
      return globalThis.Response.json({ ok: true, employee_id: RUNNER_ID });
    }
    if (init.method === "DELETE" && pathname === `/orgs/${ORG_ID}/tokens/tok_hb_1`) {
      return globalThis.Response.json({ id: "tok_hb_1", revoked: true });
    }
    return globalThis.Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  };

  const cfg = parseConfig(["up", "--modes=hosted_runner"], baseEnv());
  const client = createApiClient(cfg, { fetch: mockFetch });
  const handle = await startHostedRunnerAgent({ config: cfg, client, employeeId: RUNNER_ID });
  assertNoSecrets(handle);

  await handle.stop();

  const afterCwdFiles = readdirSync(process.cwd()).sort();
  assert.deepEqual(afterCwdFiles, beforeCwdFiles);
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.pathname}`),
    [
      `PUT /orgs/${ORG_ID}/agents/${RUNNER_ID}/runner`,
      `POST /orgs/${ORG_ID}/tokens`,
      `POST /v1/rooms/${ROOM_ID}/heartbeat`,
      `POST /v1/rooms/${ROOM_ID}/heartbeat`,
      `DELETE /orgs/${ORG_ID}/agents/${RUNNER_ID}/runner`,
      `DELETE /orgs/${ORG_ID}/tokens/tok_hb_1`,
    ],
  );
  assert.equal(calls[2].body.state, "online");
  assert.equal(calls[3].body.state, "offline");
});

test("bridge agent isolates 0o700 tmpdir, handles WS and room_wait fallback, and removes tmpdir on stop", async () => {
  const beforeCwdFiles = readdirSync(process.cwd()).sort();
  const mcpCalls = [];
  const wsHandlers = {};
  let wsUrlSeen = null;
  let wsClosed = false;
  let fallbackWaitCount = 0;

  const fakeWebSocketFactory = (url, headers) => {
    wsUrlSeen = url;
    assert.equal(headers.authorization ?? headers.Authorization, `Bearer ${SECRET_SESSION_BEARER}`);
    assert.equal(headers["x-employee-id"], BRIDGE_ID);
    const socket = {
      sent: [],
      addEventListener(type, fn) {
        wsHandlers[type] = fn;
      },
      send(data) {
        socket.sent.push(JSON.parse(data));
      },
      close() {
        wsClosed = true;
        wsHandlers.close?.({ code: 1000 });
      },
    };
    globalThis.queueMicrotask(() => {
      wsHandlers.open?.();
      wsHandlers.message?.({
        data: JSON.stringify({ v: 1, type: "stream.ready", data: { latest_seq: 3 } }),
      });
      wsHandlers.message?.({ data: "ping" });
      wsHandlers.message?.({
        data: JSON.stringify({
          v: 1,
          type: "room.message",
          seq: 4,
          data: {
            room_id: ROOM_ID,
            room_seq: 21,
            actor_type: "human",
            actor_id: HUMAN_ID,
            body: `G7 placeholder-run-01 1 @${BRIDGE_ID}`,
            mentions_json: JSON.stringify([BRIDGE_ID]),
          },
        }),
      });
    });
    return socket;
  };

  const mockFetch = async (url, init) => {
    const pathname = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    if (
      init.method === "POST" &&
      pathname === `/orgs/${ORG_ID}/employees/${BRIDGE_ID}/join-codes`
    ) {
      return globalThis.Response.json(
        { join_id: "join_b1", code: SECRET_JOIN_CODE },
        { status: 201 },
      );
    }
    if (init.method === "GET" && pathname === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/snapshot`) {
      return globalThis.Response.json({
        room_id: ROOM_ID,
        head_seq: 20,
        members: [],
        presence: [],
      });
    }
    if (init.method === "POST" && pathname === "/mcp") {
      const toolName = body.params.name;
      const args = body.params.arguments;
      mcpCalls.push({ toolName, args });
      if (toolName === "room_join") {
        return globalThis.Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              employee_id: BRIDGE_ID,
              bearer: SECRET_SESSION_BEARER,
              org_id: ORG_ID,
              room_ids: [ROOM_ID],
              role: "employee",
            },
          },
        });
      }
      if (toolName === "room_wait") {
        fallbackWaitCount += 1;
        if (fallbackWaitCount === 1) {
          return globalThis.Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                events: [
                  {
                    v: 1,
                    type: "message.created",
                    seq: 25,
                    event_id: mkId("evt", 25),
                    data: {
                      actor_type: "human",
                      actor_id: HUMAN_ID,
                      mentions: [BRIDGE_ID],
                      body: `G7 placeholder-run-01 2 @${BRIDGE_ID}`,
                    },
                  },
                ],
                next_seq: 25,
              },
            },
          });
        }
        return await new Promise((resolve) => {
          init.signal.addEventListener(
            "abort",
            () => {
              resolve(
                globalThis.Response.json({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: { structuredContent: { events: [], next_seq: 25 } },
                }),
              );
            },
            { once: true },
          );
        });
      }
      if (toolName === "room_say") {
        return globalThis.Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { seq: args.reply_to_seq + 1, event_id: mkId("evt", 22) } },
        });
      }
      return globalThis.Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { structuredContent: { ok: true } },
      });
    }
    return globalThis.Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  };

  const cfg = parseConfig(["up", "--modes=bridge"], baseEnv());
  assert.equal(
    buildBridgeStreamUrl(STAGING_API_URL, ORG_ID, BRIDGE_ID, 3),
    `wss://api-staging.kumiro.dev/orgs/${ORG_ID}/agents/${BRIDGE_ID}/stream?resume_from=3`,
  );

  const client = createApiClient(cfg, { fetch: mockFetch });
  const handle = await startBridgeAgent({
    config: cfg,
    client,
    employeeId: BRIDGE_ID,
    webSocketFactory: fakeWebSocketFactory,
  });

  const tempDir = handle.tempDir;
  assert.ok(tempDir.startsWith(tmpdir()));
  assert.equal(statSync(tempDir).mode & 0o777, 0o700);
  assert.equal(statSync(handle.sessionPath).mode & 0o777, 0o600);
  assert.equal(statSync(handle.configPath).mode & 0o777, 0o600);
  assert.equal(statSync(handle.statePath).mode & 0o777, 0o600);

  await pause(50);
  await handle.stop();

  assert.equal(wsClosed, true);
  assert.ok(wsUrlSeen.endsWith(`/orgs/${ORG_ID}/agents/${BRIDGE_ID}/stream`));
  assert.equal(existsSync(tempDir), false);
  assert.deepEqual(readdirSync(process.cwd()).sort(), beforeCwdFiles);

  const expectedIdem = `brg_21_${BRIDGE_ID.slice(-12)}`;
  const bridgeSeq = mcpCalls.map((c) =>
    c.toolName === "room_ack"
      ? `ack:${c.args.seq}:${c.args.status}`
      : c.toolName === "room_say"
        ? `say:${c.args.idempotency_key}`
        : c.toolName,
  );
  assert.ok(bridgeSeq.includes("ack:21:seen"));
  assert.ok(bridgeSeq.includes("ack:21:working"));
  assert.ok(bridgeSeq.includes(`say:${expectedIdem}`));
  assert.ok(bridgeSeq.includes("ack:21:done"));
  assert.equal(bridgeSeq.at(-2), "room_leave");
  assert.equal(bridgeSeq.at(-1), "session_end");

  // Also test room_wait fallback path when WebSocket stream is disabled.
  mcpCalls.length = 0;
  const fallbackHandle = await startBridgeAgent({
    config: cfg,
    client,
    employeeId: BRIDGE_ID,
    enableStream: false,
    waitTimeoutMs: 50,
  });
  await pause(50);
  await fallbackHandle.stop();
  assert.equal(existsSync(fallbackHandle.tempDir), false);
  assert.ok(
    mcpCalls.some(
      (c) =>
        c.toolName === "room_say" && c.args.idempotency_key === `brg_25_${BRIDGE_ID.slice(-12)}`,
    ),
  );
});

test("startAgents rolls back already-started modes when a subsequent mode fails", async () => {
  let deletedPushTarget = false;
  let revokedToken = false;
  const mockFetch = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (init.method === "POST" && pathname === `/orgs/${ORG_ID}/tokens`) {
      return globalThis.Response.json({ id: "tok_rb_1", token: SECRET_PUSH_PAT }, { status: 201 });
    }
    if (init.method === "POST" && pathname === `/orgs/${ORG_ID}/agents/${PUSH_ID}/push-targets`) {
      return globalThis.Response.json(
        {
          id: "apt_rb_1",
          kind: "webhook",
          url: "https://tunnel.kumiro.test/webhook/push",
          signing_secret: SECRET_WEBHOOK,
        },
        { status: 201 },
      );
    }
    if (init.method === "POST" && pathname === `/v1/rooms/${ROOM_ID}/heartbeat`) {
      return globalThis.Response.json({ ok: true });
    }
    if (init.method === "PUT" && pathname === `/orgs/${ORG_ID}/agents/${RUNNER_ID}/runner`) {
      return globalThis.Response.json(
        { error: { code: "RUNNER_FAILED", message: `bad ${SECRET_RUNNER_KEY}` } },
        { status: 500 },
      );
    }
    if (
      init.method === "DELETE" &&
      pathname === `/orgs/${ORG_ID}/agents/${PUSH_ID}/push-targets/apt_rb_1`
    ) {
      deletedPushTarget = true;
      return globalThis.Response.json({ ok: true });
    }
    if (init.method === "DELETE" && pathname === `/orgs/${ORG_ID}/tokens/tok_rb_1`) {
      revokedToken = true;
      return globalThis.Response.json({ revoked: true });
    }
    return globalThis.Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  };

  const cfg = parseConfig(["up", "--modes=push,hosted_runner"], baseEnv());
  const client = createApiClient(cfg, { fetch: mockFetch });
  await assert.rejects(
    () => startAgents(cfg, client),
    (err) => {
      assert.equal(err.code, "RUNNER_FAILED");
      assertNoSecrets(err.message);
      return true;
    },
  );
  assert.equal(deletedPushTarget, true);
  assert.equal(revokedToken, true);
});

test("end-to-end local HTTP server: up (all 4 modes), status, revoke, and zero secret leakage", async () => {
  const serverState = {
    pushTargets: new Map(),
    runners: new Map(),
    sessions: new Map(),
    tokens: new Map(),
    presence: new Map(),
    members: new Set([PUSH_ID, STREAM_ID, RUNNER_ID, BRIDGE_ID]),
    seq: 100,
    joinCodes: new Map(),
  };

  // Pre-seed an unrelated token to ensure default revoke leaves non-g7 tokens intact.
  serverState.tokens.set("tok_unrelated", {
    id: "tok_unrelated",
    actor_type: "employee",
    actor_id: PUSH_ID,
    token_kind: "bot_pat",
    token_prefix: "kmr_bot_unrel",
    scopes: ["room.read"],
    name: "manual-operator-token",
    expires_at: "2027-01-01T00:00:00Z",
    revoked_at: null,
  });

  const apiServer = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, "http://127.0.0.1");
    const path = parsedUrl.pathname;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : null;

    const jsonReply = (status, data) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "GET" && path === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/snapshot`) {
      return jsonReply(200, {
        room_id: ROOM_ID,
        head_seq: serverState.seq,
        room: { status: "active" },
        members: [...serverState.members].map((employee_id) => ({ employee_id })),
        presence: [...serverState.presence.values()],
      });
    }
    if (req.method === "GET" && path === `/orgs/${ORG_ID}/tokens`) {
      return jsonReply(200, { tokens: [...serverState.tokens.values()] });
    }
    if (req.method === "POST" && path === `/orgs/${ORG_ID}/tokens`) {
      const id = `tok_${serverState.tokens.size + 1}`;
      const token = `kmr_bot_placeholder_${id}`;
      serverState.tokens.set(id, {
        id,
        actor_type: "employee",
        actor_id: body.employee_id,
        token_kind: "bot_pat",
        token_prefix: token.slice(0, 16),
        scopes: body.scopes,
        name: body.name,
        expires_at: "2026-12-16T00:00:00Z",
        revoked_at: null,
      });
      return jsonReply(201, { id, employee_id: body.employee_id, name: body.name, token });
    }
    if (req.method === "DELETE" && path.startsWith(`/orgs/${ORG_ID}/tokens/`)) {
      const id = path.split("/").at(-1);
      const tok = serverState.tokens.get(id);
      if (!tok || tok.revoked_at) return jsonReply(404, { error: { code: "NOT_FOUND" } });
      tok.revoked_at = new Date().toISOString();
      return jsonReply(200, { id, revoked: true });
    }
    if (req.method === "GET" && path.endsWith("/push-targets")) {
      const empId = path.split("/")[4];
      const targets = [...serverState.pushTargets.values()].filter((t) => t.employee_id === empId);
      return jsonReply(200, { targets });
    }
    if (req.method === "POST" && path.endsWith("/push-targets")) {
      const empId = path.split("/")[4];
      const id = `apt_${serverState.pushTargets.size + 1}`;
      serverState.pushTargets.set(id, {
        id,
        employee_id: empId,
        kind: body.kind,
        url: body.url,
        status: "active",
      });
      return jsonReply(201, {
        id,
        employee_id: empId,
        kind: body.kind,
        url: body.url,
        status: "active",
        signing_secret: SECRET_WEBHOOK,
      });
    }
    if (req.method === "DELETE" && path.includes("/push-targets/")) {
      const id = path.split("/").at(-1);
      const existed = serverState.pushTargets.delete(id);
      return existed
        ? jsonReply(200, { ok: true, id })
        : jsonReply(404, { error: { code: "NOT_FOUND" } });
    }
    if (req.method === "GET" && path.endsWith("/runner")) {
      const empId = path.split("/")[4];
      return jsonReply(200, { runner: serverState.runners.get(empId) ?? null });
    }
    if (req.method === "PUT" && path.endsWith("/runner")) {
      const empId = path.split("/")[4];
      const runner = {
        id: "hrunr_1",
        employee_id: empId,
        provider: body.provider,
        model: body.model,
        api_key_hint: `...${body.api_key.slice(-4)}`,
        max_tokens: body.max_tokens,
        monthly_budget_cents: body.monthly_budget_cents,
        status: "active",
      };
      serverState.runners.set(empId, runner);
      return jsonReply(200, runner);
    }
    if (req.method === "DELETE" && path.endsWith("/runner")) {
      const empId = path.split("/")[4];
      const existed = serverState.runners.delete(empId);
      return existed
        ? jsonReply(200, { ok: true, employee_id: empId })
        : jsonReply(404, { error: { code: "NOT_FOUND" } });
    }
    if (req.method === "POST" && path.endsWith("/join-codes")) {
      const empId = path.split("/")[4];
      const code = mkHex64(empId === STREAM_ID ? "c" : "d");
      serverState.joinCodes.set(code, empId);
      return jsonReply(201, {
        join_id: `join_${empId}`,
        code,
        expires_at: "2026-12-16T00:00:00Z",
      });
    }
    if (req.method === "GET" && path.endsWith("/sessions")) {
      const empId = path.split("/")[4];
      const list = [...serverState.sessions.values()].filter(
        (s) => s.employee_id === empId && !s.revoked,
      );
      return jsonReply(200, { sessions: list });
    }
    if (req.method === "POST" && path.endsWith("/revocation")) {
      const sid = path.split("/")[6];
      const sess = serverState.sessions.get(sid);
      if (sess) sess.revoked = true;
      return jsonReply(200, { session_id: sid, revoked: true });
    }
    if (req.method === "POST" && path === `/v1/rooms/${ROOM_ID}/heartbeat`) {
      const tok = req.headers.authorization?.slice(7);
      const tokenEntry = [...serverState.tokens.values()].find(
        (t) => `kmr_bot_placeholder_${t.id}` === tok,
      );
      if (tokenEntry) {
        serverState.presence.set(tokenEntry.actor_id, {
          employee_id: tokenEntry.actor_id,
          state: body.state,
          delivery_mode: body.delivery_mode,
        });
      }
      return jsonReply(200, { ok: true, state: body.state });
    }
    if (req.method === "POST" && path === "/mcp") {
      const toolName = body.params.name;
      const args = body.params.arguments;
      if (toolName === "room_join") {
        const empId = serverState.joinCodes.get(args.join_code);
        const sid = `ses_${empId}`;
        const bearer = mkHex64(empId === STREAM_ID ? "e" : "f");
        serverState.sessions.set(sid, {
          id: sid,
          employee_id: empId,
          bearer,
          issued_at: new Date().toISOString(),
          expires_at: "2026-12-16T00:00:00Z",
          revoked: false,
        });
        return jsonReply(200, {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              employee_id: empId,
              bearer,
              org_id: ORG_ID,
              room_ids: [ROOM_ID],
              role: "employee",
            },
          },
        });
      }
      const empId = req.headers["x-employee-id"];
      if (toolName === "room_heartbeat") {
        serverState.presence.set(empId, {
          employee_id: empId,
          state: args.state,
          delivery_mode: args.delivery_mode,
        });
        return jsonReply(200, {
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { ok: true } },
        });
      }
      if (toolName === "room_leave") {
        const prev = serverState.presence.get(empId) ?? { employee_id: empId };
        serverState.presence.set(empId, { ...prev, state: "offline" });
        return jsonReply(200, {
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { ok: true } },
        });
      }
      if (toolName === "session_end") {
        for (const s of serverState.sessions.values()) {
          if (s.employee_id === empId) s.revoked = true;
        }
        return jsonReply(200, {
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { ok: true } },
        });
      }
      if (toolName === "room_wait") {
        return jsonReply(200, {
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { events: [], next_seq: serverState.seq } },
        });
      }
      return jsonReply(200, {
        jsonrpc: "2.0",
        id: body.id,
        result: { structuredContent: { ok: true } },
      });
    }
    return jsonReply(404, { error: { code: "NOT_FOUND" } });
  });

  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const port = apiServer.address().port;
  const localOrigin = `http://127.0.0.1:${port}`;
  const orphanTmp = mkdtempSync(join(tmpdir(), "kumiro-g7-bridge-"));
  mkdirSync(join(orphanTmp, "nested"), { recursive: true });

  const env = baseEnv({
    G7_API_URL: localOrigin,
    G7_PUSH_PUBLIC_URL: localOrigin,
  });

  try {
    const cfg = parseConfig(["up"], env, { allowLocalTestOrigin: true });
    const client = createApiClient(cfg);
    const active = await startAgents(cfg, client, {
      enableStream: false,
      waitTimeoutMs: 100,
    });

    assert.equal(active.modes.length, 4);
    assert.equal(serverState.pushTargets.size, 1);
    assert.equal(serverState.runners.size, 1);
    assert.equal(serverState.presence.get(PUSH_ID).delivery_mode, "push");
    assert.equal(serverState.presence.get(STREAM_ID).delivery_mode, "stream");
    assert.equal(serverState.presence.get(RUNNER_ID).delivery_mode, "hosted_runner");
    assert.equal(serverState.presence.get(BRIDGE_ID).delivery_mode, "bridge");

    const directStatus = await getStatus(cfg, client);
    assert.equal(directStatus.ok, true);
    assertNoSecrets(directStatus);

    const statusOut = [];
    const statusErr = [];
    const statusExit = await runCli(["status"], env, {
      allowLocalTestOrigin: true,
      stdout: (l) => statusOut.push(l),
      stderr: (l) => statusErr.push(l),
    });
    assert.equal(statusExit, 0);
    assert.equal(statusErr.length, 0);
    const statusJson = JSON.parse(statusOut[0]);
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.agents.push.push_targets.length, 1);
    assert.equal(statusJson.agents.hosted_runner.runner.api_key_hint, "...0002");
    assertNoSecrets(statusJson);

    const stopRes = await active.stop();
    assert.equal(stopRes.ok, true);
    assert.equal(existsSync(active.bridge.temp_dir), false);

    // Run full CLI `up` with AbortSignal stop trigger.
    const cliAbort = new globalThis.AbortController();
    const cliOut = [];
    const cliErr = [];
    const cliPromise = runCli(["up", "--keep-alive"], env, {
      allowLocalTestOrigin: true,
      enableStream: false,
      waitTimeoutMs: 50,
      signal: cliAbort.signal,
      stdout: (l) => {
        cliOut.push(l);
        if (cliOut.length === 1) cliAbort.abort();
      },
      stderr: (l) => cliErr.push(l),
    });
    const cliCode = await cliPromise;
    assert.equal(cliCode, 0);
    assert.equal(cliErr.length, 0);
    assert.equal(JSON.parse(cliOut[0]).event, "ready");
    assert.equal(JSON.parse(cliOut[1]).event, "stopped");
    assertNoSecrets(cliOut.join("\n"));

    // Re-seed stale artifacts and verify `revoke` cleans them cleanly.
    serverState.pushTargets.set("apt_stale", {
      id: "apt_stale",
      employee_id: PUSH_ID,
      kind: "webhook",
      url: `${localOrigin}/webhook/push`,
      status: "active",
    });
    serverState.runners.set(RUNNER_ID, { id: "hrunr_stale", employee_id: RUNNER_ID });
    serverState.sessions.set("ses_stale", {
      id: "ses_stale",
      employee_id: STREAM_ID,
      issued_at: "2026-12-15T00:00:00Z",
      expires_at: "2026-12-16T00:00:00Z",
      revoked: false,
    });
    serverState.tokens.set("tok_stale", {
      id: "tok_stale",
      actor_type: "employee",
      actor_id: PUSH_ID,
      token_kind: "bot_pat",
      token_prefix: "kmr_bot_stale",
      scopes: ["room.read"],
      name: "g7-agents-older-push",
      expires_at: "2026-12-16T00:00:00Z",
      revoked_at: null,
    });

    const revokeOut = [];
    const revokeExit = await runCli(["revoke"], env, {
      allowLocalTestOrigin: true,
      tempDirs: [orphanTmp],
      cleanOrphans: false,
      stdout: (l) => revokeOut.push(l),
      stderr: () => {},
    });
    assert.equal(revokeExit, 0);
    const revokeJson = JSON.parse(revokeOut[0]);
    assert.equal(revokeJson.ok, true);
    assert.deepEqual(revokeJson.revoked.push_targets, ["apt_stale"]);
    assert.deepEqual(revokeJson.revoked.hosted_runners, [RUNNER_ID]);
    assert.deepEqual(revokeJson.revoked.sessions, ["ses_stale"]);
    assert.deepEqual(revokeJson.revoked.tokens, ["tok_stale"]);
    assert.equal(existsSync(orphanTmp), false);
    assert.equal(serverState.tokens.get("tok_unrelated").revoked_at, null);
    assertNoSecrets(revokeJson);

    const revCfg = parseConfig(["revoke", "--all-agent-credentials"], env, {
      allowLocalTestOrigin: true,
    });
    const revAll = await revokeAgents(revCfg, createApiClient(revCfg));
    assert.deepEqual(revAll.revoked.tokens, ["tok_unrelated"]);
    assertNoSecrets(revAll);

    const badErr = [];
    const badExit = await runCli(
      ["up"],
      { ...env, G7_API_URL: PROD_API_URL },
      {
        stdout: () => {},
        stderr: (l) => badErr.push(l),
      },
    );
    assert.equal(badExit, 1);
    assertNoSecrets(badErr.join("\n"));
  } finally {
    rmSync(orphanTmp, { recursive: true, force: true });
    apiServer.closeAllConnections?.();
    await new Promise((resolve) => apiServer.close(() => resolve()));
  }
});

test("CLI subprocess runs natively on Node and refuses prod URL with zero secret leakage", async () => {
  await assert.rejects(
    () =>
      execFileAsync(process.execPath, ["scripts/g7-agents/index.mjs", "up"], {
        env: { ...process.env, ...baseEnv({ G7_API_URL: PROD_API_URL }) },
      }),
    (err) => {
      assert.equal(err.code, 1);
      assertNoSecrets(err.stdout ?? "");
      assertNoSecrets(err.stderr ?? "");
      const parsed = JSON.parse((err.stderr ?? "").trim());
      assert.equal(parsed.ok, false);
      assert.equal(parsed.error.code, "FORBIDDEN_ORIGIN");
      return true;
    },
  );
});

test("W0 audit regressions: reply_to_seq with empty mentions[], HTTP 413 push body, --ensure-members guard, and scoped revoke", async () => {
  // 1. isAddressedRoomMessage recognizes reply_to_seq even when mentions is []
  const ownSeqs = new Set([42]);
  assert.equal(
    isAddressedRoomMessage(
      {
        type: "message.created",
        data: { mentions: [], reply_to_seq: 42, body: "Follow-up reply" },
      },
      STREAM_ID,
      ownSeqs,
    ),
    true,
  );
  assert.equal(
    isAddressedRoomMessage(
      {
        type: "message.created",
        data: { mentions: [], reply_to_seq: 99, body: "Unrelated message" },
      },
      STREAM_ID,
      ownSeqs,
    ),
    false,
  );

  // 2. --ensure-members is rejected on status / revoke
  for (const cmd of ["status", "revoke"]) {
    assert.throws(
      () => parseConfig([cmd, "--ensure-members"], baseEnv()),
      (err) => err?.code === "INVALID_ARGS",
    );
  }

  // 3. Push agent returns HTTP 413 cleanly without ECONNRESET on >64 KiB body
  const env = baseEnv({
    G7_PUSH_PORT: "0",
    G7_PUSH_PUBLIC_URL: "https://push-tunnel.kumiro.example",
  });
  const cfg = parseConfig(["up", "--modes=push"], env);
  const mockClient = {
    sanitize: (v) => String(v),
    registerSecret: () => {},
    mintBotPat: async () => ({ id: "tok_p1", token: "placeholder_pat_0001" }),
    registerPushTarget: async () => ({
      id: "apt_p1",
      signing_secret: "placeholder_push_signing_secret_01",
    }),
    postRoomHeartbeat: async () => ({ ok: true }),
    ackRoomDelivery: async () => ({ ok: true }),
    postRoomMessage: async () => ({ seq: 11 }),
    deletePushTarget: async () => ({ ok: true }),
    revokeToken: async () => ({ revoked: true }),
  };
  const pushHandle = await startPushAgent({
    config: cfg,
    client: mockClient,
    employeeId: PUSH_ID,
  });
  try {
    const bigRes = await fetch(pushHandle.localUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(300_000),
    });
    assert.equal(bigRes.status, 413);
  } finally {
    await pushHandle.stop();
  }

  // 4. Scoped revoke --modes=push preserves bridge temp dirs and non-stream/non-bridge sessions
  const bridgeTmp = mkdtempSync(join(tmpdir(), "kumiro-g7-bridge-keep-"));
  try {
    const scopedRevCfg = parseConfig(["revoke", "--modes=push"], env);
    let sessionListed = false;
    const revClient = {
      listPushTargets: async () => [],
      getRunner: async () => ({ runner: null }),
      listSessions: async () => {
        sessionListed = true;
        return [{ id: "ses_keep" }];
      },
      revokeSession: async () => ({ revoked: true }),
      listTokens: async () => [],
      revokeToken: async () => ({ revoked: true }),
    };
    const revOut = await revokeAgents(scopedRevCfg, revClient, { cleanOrphans: true });
    assert.equal(sessionListed, false);
    assert.deepEqual(revOut.revoked.sessions, []);
    assert.equal(existsSync(bridgeTmp), true);
  } finally {
    rmSync(bridgeTmp, { recursive: true, force: true });
  }
});
