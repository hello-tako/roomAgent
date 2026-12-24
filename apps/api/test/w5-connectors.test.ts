import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  evaluateWakePolicy,
  registerW5ChatConnectorRoutes,
  type AppEnv,
} from "../src/w5-chat-connectors";
import { registerW5ToolConnectorRoutes } from "../src/w5-tool-connectors";
import { purgeDeletedRooms } from "../src/room-lifecycle";
import { executeOrgDeletion } from "../src/w1-privacy";
import { hmacSha256Hex } from "../src/webhooks-route";
import { createStudio, hire, openBrowserSession, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const TEST_ENCRYPTION_KEY = "placeholder-w5-encryption-key-32ch";

const ALL_W5_FLAGS_ON: Record<string, string> = {
  V7_GATEWAY_ENABLED: "0",
  W1_IMMUTABLE_AUDIT_ENABLED: "1",
  AUDIT_CHAIN_KEY: "placeholder-w5-test-audit-chain-key-32",
  W5_CHAT_CONNECTORS_ENABLED: "1",
  W5_TOOL_CONNECTORS_ENABLED: "1",
  WEBHOOK_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
};

function w5Env(overrides: Record<string, string | undefined> = {}): Env {
  const base = {
    ...env,
    ...ALL_W5_FLAGS_ON,
  } as Record<string, unknown>;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete base[k];
    } else {
      base[k] = v;
    }
  }
  return base as unknown as Env;
}

function createTestApp(
  options: {
    fetcher?: typeof fetch;
    dnsFetcher?: typeof fetch;
  } = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const header = c.req.header("x-request-id");
    const requestId =
      header && /^[A-Za-z0-9_-]{8,80}$/.test(header)
        ? header
        : `req_${crypto.randomUUID().replaceAll("-", "")}`;
    c.set("requestId", requestId);
    await next();
  });
  const defaultDnsFetcher: typeof fetch = async () =>
    new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }), {
      status: 200,
      headers: { "content-type": "application/dns-json" },
    });
  registerW5ChatConnectorRoutes(app, {
    fetcher: options.fetcher,
    dnsFetcher: options.dnsFetcher ?? defaultDnsFetcher,
  });
  registerW5ToolConnectorRoutes(app, {
    fetcher: options.fetcher,
    dnsFetcher: options.dnsFetcher ?? defaultDnsFetcher,
  });
  return app;
}

async function issueHumanToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) throw new Error("Missing human session token");
  return issued.token;
}

async function hireRoomEmployee(
  store: Awaited<ReturnType<typeof createStudio>>["store"],
  org: Awaited<ReturnType<typeof createStudio>>["org"],
  roomId: string,
  displayName: string,
) {
  const emp = await hire(store, org.id, displayName);
  const stub = organizationStub(org.id);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  await stub.adoptEmployee({ ...owner, employeeId: emp.id });
  const empRole = await store.getRoleByCode(org.id, "employee");
  if (!empRole) throw new Error("Missing built-in employee role");
  await stub.assignRole({ ...owner, employeeId: emp.id, roleId: empRole.id });
  const joined = await roomStub(org.id, roomId).join({
    ...owner,
    roomId,
    employeeId: emp.id,
  });
  if (joined.decision !== "ALLOW") {
    throw new Error(`Room join failed: ${joined.reason}`);
  }
  return emp;
}

async function apiJson<T = Record<string, unknown>>(
  app: Hono<AppEnv>,
  testEnv: Env,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; data: T; raw: Response }> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  let bodyStr: string | undefined;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    bodyStr = typeof body === "string" ? body : JSON.stringify(body);
  }
  const req = new Request(`https://api.kumiro.example${path}`, {
    method,
    headers,
    body: bodyStr,
  });
  const res = await app.fetch(req, testEnv, ctx);
  const data = (await res.json()) as T;
  return { status: res.status, data, raw: res };
}

async function hmacBase64(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  let bin = "";
  for (const b of new Uint8Array(sig)) bin += String.fromCharCode(b);
  return btoa(bin);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("Wave W5 Chat & Tool Connectors", () => {
  it("gates all W5-1 and W5-2 routes behind feature flags (404 FEATURE_DISABLED when '0')", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W5 Flags Org");
    const room = await store.createRoom(org.id, { name: "W5 Flag Room", departmentId: null });
    const token = await issueHumanToken(org.id, org.createdByUserId);

    const chatOffEnv = w5Env({ W5_CHAT_CONNECTORS_ENABLED: "0" });
    const chatRoutes: Array<[string, string, unknown?]> = [
      ["GET", `/orgs/${org.id}/rooms/${room.id}/chat-connectors`],
      ["POST", `/orgs/${org.id}/rooms/${room.id}/chat-connectors`, {}],
      ["DELETE", `/orgs/${org.id}/rooms/${room.id}/chat-connectors/w5c_test`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/chat-connectors/w5c_test/events`],
      ["POST", `/orgs/${org.id}/rooms/${room.id}/chat-connectors/w5c_test/send`, {}],
      ["POST", `/v1/connectors/chat/slack/w5c_test/inbound`, {}],
    ];
    for (const [method, path, body] of chatRoutes) {
      const res = await apiJson<{ error: { code: string } }>(
        app,
        chatOffEnv,
        method,
        path,
        token,
        body,
      );
      expect(res.status).toBe(404);
      expect(res.data.error.code).toBe("FEATURE_DISABLED");
    }

    const toolOffEnv = w5Env({ W5_TOOL_CONNECTORS_ENABLED: "0" });
    const toolRoutes: Array<[string, string, unknown?]> = [
      ["GET", `/orgs/${org.id}/rooms/${room.id}/tool-connectors`],
      ["POST", `/orgs/${org.id}/rooms/${room.id}/tool-connectors`, {}],
      ["DELETE", `/orgs/${org.id}/rooms/${room.id}/tool-connectors/w5t_test`],
      ["POST", `/orgs/${org.id}/rooms/${room.id}/tool-connectors/w5t_test/sync`, {}],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/tool-connectors/w5t_test/deliveries`],
      ["POST", `/v1/connectors/tools/github/w5t_test/inbound`, {}],
    ];
    for (const [method, path, body] of toolRoutes) {
      const res = await apiJson<{ error: { code: string } }>(
        app,
        toolOffEnv,
        method,
        path,
        token,
        body,
      );
      expect(res.status).toBe(404);
      expect(res.data.error.code).toBe("FEATURE_DISABLED");
    }
  });

  it("enforces fail-closed secret encryption, masked secret_hint, human manager auth, and cross-org isolation", async () => {
    const app = createTestApp();
    const studioA = await createStudio("W5 Org A");
    const studioB = await createStudio("W5 Org B");
    const roomA = await studioA.store.createRoom(studioA.org.id, {
      name: "Room A",
      departmentId: null,
    });
    const empA = await hireRoomEmployee(studioA.store, studioA.org, roomA.id, "Connector Agent");
    const tokenA = await issueHumanToken(studioA.org.id, studioA.org.createdByUserId);
    const tokenB = await issueHumanToken(studioB.org.id, studioB.org.createdByUserId);
    const empSessionA = await openBrowserSession(studioA.org, empA.id);

    // Missing WEBHOOK_ENCRYPTION_KEY -> 503 WEBHOOK_ENCRYPTION_UNCONFIGURED
    const noKeyEnv = w5Env({ WEBHOOK_ENCRYPTION_KEY: undefined });
    const noKeyChat = await apiJson<{ error: { code: string } }>(
      app,
      noKeyEnv,
      "POST",
      `/orgs/${studioA.org.id}/rooms/${roomA.id}/chat-connectors`,
      tokenA,
      {
        channel: "slack",
        external_target_id: "C_NOKEY",
        employee_id: empA.id,
        secret: "placeholder-slack-secret-123",
      },
    );
    expect(noKeyChat.status).toBe(503);
    expect(noKeyChat.data.error.code).toBe("WEBHOOK_ENCRYPTION_UNCONFIGURED");

    const noKeyTool = await apiJson<{ error: { code: string } }>(
      app,
      noKeyEnv,
      "POST",
      `/orgs/${studioA.org.id}/rooms/${roomA.id}/tool-connectors`,
      tokenA,
      {
        provider: "github",
        mode: "read_only",
        target_ref: "kumiro/demo-repo",
        secret: "placeholder-github-secret-123",
      },
    );
    expect(noKeyTool.status).toBe(503);
    expect(noKeyTool.data.error.code).toBe("WEBHOOK_ENCRYPTION_UNCONFIGURED");

    // Employee cannot configure chat or tool connectors -> 403 FORBIDDEN
    const testEnv = w5Env();
    const empCreateChat = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${studioA.org.id}/rooms/${roomA.id}/chat-connectors`,
      empSessionA.token,
      {
        channel: "slack",
        external_target_id: "C_EMP",
        employee_id: empA.id,
        secret: "placeholder-slack-secret-123",
      },
      { "x-employee-id": empA.id },
    );
    expect(empCreateChat.status).toBe(403);

    // Cross-org token rejected with 401; cross-org room under own org rejected with 404 NOT_FOUND
    const crossOrgGet = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "GET",
      `/orgs/${studioA.org.id}/rooms/${roomA.id}/chat-connectors`,
      tokenB,
    );
    expect(crossOrgGet.status).toBe(401);

    const crossOrgRoomGet = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "GET",
      `/orgs/${studioB.org.id}/rooms/${roomA.id}/chat-connectors`,
      tokenB,
    );
    expect(crossOrgRoomGet.status).toBe(404);

    const crossOrgTool = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "GET",
      `/orgs/${studioA.org.id}/rooms/${roomA.id}/tool-connectors`,
      tokenB,
    );
    expect(crossOrgTool.status).toBe(401);

    const crossOrgRoomTool = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "GET",
      `/orgs/${studioB.org.id}/rooms/${roomA.id}/tool-connectors`,
      tokenB,
    );
    expect(crossOrgRoomTool.status).toBe(404);

    // Valid creation encrypts secret in D1 and masks secret_hint
    const created = await apiJson<{ connector: Record<string, unknown> }>(
      app,
      testEnv,
      "POST",
      `/orgs/${studioA.org.id}/rooms/${roomA.id}/chat-connectors`,
      tokenA,
      {
        channel: "slack",
        external_target_id: "C_MASKED",
        employee_id: empA.id,
        secret: "placeholder-secret-value-9876",
        wake_policy: "allowlist",
        sender_allowlist: ["U_ADMIN"],
      },
    );
    expect(created.status).toBe(201);
    expect(created.data.connector.secret_hint).toBe("****9876");
    expect(created.data.connector.secret).toBeUndefined();
    expect(created.data.connector.secret_enc).toBeUndefined();

    const dbRow = await env.DB.prepare(`SELECT secret_enc FROM w5_chat_connectors WHERE id = ?`)
      .bind(created.data.connector.id as string)
      .first<{ secret_enc: string }>();
    expect(dbRow?.secret_enc.startsWith("enc:v1:")).toBe(true);
  });

  it("supports all 6 chat channels (valid sig, invalid sig, replay dedupe, allowlist/wake policies, outbound send)", async () => {
    const outboundCalls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const mockFetcher: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
      }
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      outboundCalls.push({ url, headers: hdrs, body: bodyStr });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const app = createTestApp({ fetcher: mockFetcher });
    const { store, org } = await createStudio("W5 Chat Channels Org");
    const room = await store.createRoom(org.id, { name: "Chat Bridge Room", departmentId: null });
    const emp = await hireRoomEmployee(store, org, room.id, "Bridge Agent");
    const token = await issueHumanToken(org.id, org.createdByUserId);
    const testEnv = w5Env();
    const nowSec = Math.floor(Date.now() / 1000);

    // Helper to create connector for a channel
    const createChannel = async (
      channel: string,
      target: string,
      secret: string,
      wakePolicy: string,
      allowlist: string[] = [],
    ) => {
      const res = await apiJson<{ connector: { id: string } }>(
        app,
        testEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/chat-connectors`,
        token,
        {
          channel,
          external_target_id: target,
          employee_id: emp.id,
          secret,
          wake_policy: wakePolicy,
          sender_allowlist: allowlist,
        },
      );
      expect(res.status).toBe(201);
      return res.data.connector.id;
    };

    // 1. SLACK (allowlist policy)
    const slackSecret = "placeholder-slack-signing-secret";
    const slackId = await createChannel("slack", "C_SLACK_1", slackSecret, "allowlist", [
      "U_ALLOWED",
    ]);

    // Invalid signature -> 401
    const slackUnauthorizedPayload = JSON.stringify({
      event_id: "EvSlack1",
      event: {
        type: "app_mention",
        user: "U_INTRUDER",
        text: "hi",
        ts: "1700000001.1",
        channel: "C_SLACK_1",
      },
    });
    const slackBadSig = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/slack/${slackId}/inbound`,
      undefined,
      slackUnauthorizedPayload,
      {
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": "v0=0000000000000000000000000000000000000000000000000000000000000000",
      },
    );
    expect(slackBadSig.status).toBe(401);
    expect(slackBadSig.data.error.code).toBe("SIGNATURE_INVALID");

    // Valid sig + unauthorized sender -> logged, woke_agent = false
    const slackBadSenderSig = await hmacSha256Hex(
      slackSecret,
      `v0:${nowSec}:${slackUnauthorizedPayload}`,
    );
    const slackBlockedWake = await apiJson<{
      ok: boolean;
      woke_agent: boolean;
      wake_reason: string;
      room_seq: number;
    }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/slack/${slackId}/inbound`,
      undefined,
      slackUnauthorizedPayload,
      {
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": `v0=${slackBadSenderSig}`,
      },
    );
    expect(slackBlockedWake.status).toBe(200);
    expect(slackBlockedWake.data.ok).toBe(true);
    expect(slackBlockedWake.data.woke_agent).toBe(false);
    expect(slackBlockedWake.data.wake_reason).toBe("SENDER_NOT_IN_ALLOWLIST");
    expect(slackBlockedWake.data.room_seq).toBeGreaterThan(0);

    // Valid sig + authorized allowlist sender -> woke_agent = true
    const slackAllowedPayload = JSON.stringify({
      event_id: "EvSlack2",
      event: {
        type: "app_mention",
        user: "u_allowed",
        text: "@agent deploy",
        ts: "1700000002.1",
        channel: "C_SLACK_1",
      },
    });
    const slackGoodSig = await hmacSha256Hex(slackSecret, `v0:${nowSec}:${slackAllowedPayload}`);
    const slackAllowed = await apiJson<{
      ok: boolean;
      duplicate: boolean;
      woke_agent: boolean;
      room_seq: number;
    }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/slack/${slackId}/inbound`,
      undefined,
      slackAllowedPayload,
      {
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": `v0=${slackGoodSig}`,
      },
    );
    expect(slackAllowed.status).toBe(200);
    expect(slackAllowed.data.duplicate).toBe(false);
    expect(slackAllowed.data.woke_agent).toBe(true);

    // Replay dedupe on EvSlack2 -> 200 { ok: true, duplicate: true }
    const slackDup = await apiJson<{ ok: boolean; duplicate: boolean }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/slack/${slackId}/inbound`,
      undefined,
      slackAllowedPayload,
      {
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": `v0=${slackGoodSig}`,
      },
    );
    expect(slackDup.status).toBe(200);
    expect(slackDup.data.duplicate).toBe(true);

    // Outbound send via Slack + SSRF rejection on outbound_url
    const ssrfSend = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors/${slackId}/send`,
      token,
      { text: "Blocked", outbound_url: "http://127.0.0.1:9999/hook" },
    );
    expect(ssrfSend.status).toBe(400);

    const okSend = await apiJson<{ ok: boolean; direction: string; status: string }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors/${slackId}/send`,
      token,
      { text: "Deployment complete!", external_event_id: "out_slack_1" },
    );
    expect(okSend.status).toBe(200);
    expect(okSend.data.ok).toBe(true);
    expect(okSend.data.direction).toBe("outbound");
    expect(okSend.data.status).toBe("delivered");
    expect(outboundCalls.some((c) => c.url === "https://slack.com/api/chat.postMessage")).toBe(
      true,
    );

    // 2. DISCORD (test both HMAC-SHA256 fallback AND real WebCrypto Ed25519!)
    const discordKeyPair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as unknown as { publicKey: CryptoKey; privateKey: CryptoKey };
    const discordPubHex = bytesToHex(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", discordKeyPair.publicKey)) as ArrayBuffer,
      ),
    );
    const discordId = await createChannel("discord", "DC_CHAN_1", discordPubHex, "all_mentions");
    const discordBody = JSON.stringify({
      id: "dc_msg_1",
      channel_id: "DC_CHAN_1",
      author: { id: "dc_user_1", username: "alice" },
      content: "<@999888777> Status update?",
    });
    const discordEdSig = bytesToHex(
      new Uint8Array(
        await crypto.subtle.sign(
          "Ed25519",
          discordKeyPair.privateKey,
          new TextEncoder().encode(`${nowSec}${discordBody}`),
        ),
      ),
    );
    const discordBad = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/discord/${discordId}/inbound`,
      undefined,
      discordBody,
      {
        "x-signature-timestamp": String(nowSec),
        "x-signature-ed25519": "ff".repeat(64),
      },
    );
    expect(discordBad.status).toBe(401);

    const discordOk = await apiJson<{ ok: boolean; woke_agent: boolean; duplicate: boolean }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/discord/${discordId}/inbound`,
      undefined,
      discordBody,
      {
        "x-signature-timestamp": String(nowSec),
        "x-signature-ed25519": discordEdSig,
      },
    );
    expect(discordOk.status).toBe(200);
    expect(discordOk.data.woke_agent).toBe(true);
    expect(discordOk.data.duplicate).toBe(false);

    // Discord HMAC fallback mode
    const discordHmacSecret = "placeholder-discord-hmac-secret";
    const discordHmacId = await createChannel("discord", "DC_CHAN_2", discordHmacSecret, "none");
    const discordHmacBody = JSON.stringify({
      id: "dc_msg_2",
      channel_id: "DC_CHAN_2",
      author: { id: "dc_u2" },
      content: "Log only",
    });
    const discordHmacSig = await hmacSha256Hex(discordHmacSecret, `${nowSec}${discordHmacBody}`);
    const discordHmacOk = await apiJson<{ ok: boolean; woke_agent: boolean }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/discord/${discordHmacId}/inbound`,
      undefined,
      discordHmacBody,
      {
        "x-signature-timestamp": String(nowSec),
        "x-signature-ed25519": discordHmacSig,
      },
    );
    expect(discordHmacOk.status).toBe(200);
    expect(discordHmacOk.data.woke_agent).toBe(false);

    // 3. TELEGRAM
    const tgSecret = "placeholder-telegram-secret-token";
    const tgId = await createChannel("telegram", "-100999", tgSecret, "room_managers", ["777"]);
    const tgBody = JSON.stringify({
      update_id: 901,
      message: {
        message_id: 42,
        from: { id: 777, username: "owner_handle" },
        chat: { id: -100999 },
        text: "Owner command",
      },
    });
    const tgBad = await apiJson(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/telegram/${tgId}/inbound`,
      undefined,
      tgBody,
      { "x-telegram-bot-api-secret-token": "placeholder-wrong-token" },
    );
    expect(tgBad.status).toBe(401);

    const tgOk = await apiJson<{ ok: boolean; woke_agent: boolean }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/telegram/${tgId}/inbound`,
      undefined,
      tgBody,
      { "x-telegram-bot-api-secret-token": tgSecret },
    );
    expect(tgOk.status).toBe(200);
    expect(tgOk.data.woke_agent).toBe(true);

    // 4. LINE
    const lineSecret = "placeholder-line-channel-secret";
    const lineId = await createChannel("line", "U_LINE_GROUP", lineSecret, "all_mentions");
    const lineBody = JSON.stringify({
      events: [
        {
          type: "message",
          webhookEventId: "line_evt_1",
          source: { groupId: "U_LINE_GROUP", userId: "U_LINE_USER_1" },
          message: { id: "line_msg_1", type: "text", text: "@agent Hello from LINE" },
        },
      ],
    });
    const lineBad = await apiJson(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/line/${lineId}/inbound`,
      undefined,
      lineBody,
      { "x-line-signature": "invalid-base64-sig" },
    );
    expect(lineBad.status).toBe(401);

    const lineSig = await hmacBase64(lineSecret, lineBody);
    const lineOk = await apiJson<{ ok: boolean; woke_agent: boolean }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/line/${lineId}/inbound`,
      undefined,
      lineBody,
      { "x-line-signature": lineSig },
    );
    expect(lineOk.status).toBe(200);
    expect(lineOk.data.woke_agent).toBe(true);

    // 5. TEAMS
    const teamsSecret = "placeholder-teams-hmac-secret";
    const teamsId = await createChannel("teams", "19:teams-conv@thread", teamsSecret, "allowlist", [
      "teams_mgr",
    ]);
    const teamsBody = JSON.stringify({
      id: "teams_msg_1",
      from: { id: "teams_mgr", name: "Teams Manager" },
      text: "<at>Bridge Agent</at> Check sprint board",
    });
    const teamsBad = await apiJson(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/teams/${teamsId}/inbound`,
      undefined,
      teamsBody,
      { "x-teams-signature": "sha256=" + "0".repeat(64) },
    );
    expect(teamsBad.status).toBe(401);

    const teamsSig = await hmacSha256Hex(teamsSecret, teamsBody);
    const teamsOk = await apiJson<{ ok: boolean; woke_agent: boolean }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/teams/${teamsId}/inbound`,
      undefined,
      teamsBody,
      { "x-teams-signature": `sha256=${teamsSig}` },
    );
    expect(teamsOk.status).toBe(200);
    expect(teamsOk.data.woke_agent).toBe(true);

    // 6. EMAIL inbound relay
    const emailSecret = "placeholder-email-relay-secret";
    const emailId = await createChannel(
      "email",
      "room-agent@kumiro.example",
      emailSecret,
      "allowlist",
      ["sender@kumiro.example"],
    );
    const emailBody = JSON.stringify({
      from: "Alice <sender@kumiro.example>",
      to: "Room Agent <room-agent@kumiro.example>",
      subject: "Q4 Review",
      message_id: "<msg-001@kumiro.example>",
      text_body: "@agent Please summarize the Q4 roadmap.",
      in_reply_to: "<msg-000@kumiro.example>",
    });
    const emailBad = await apiJson(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/email/${emailId}/inbound`,
      undefined,
      emailBody,
      {
        "x-kumiro-timestamp": String(nowSec),
        "x-kumiro-email-signature": "sha256=" + "a".repeat(64),
      },
    );
    expect(emailBad.status).toBe(401);

    const emailSig = await hmacSha256Hex(emailSecret, `${nowSec}:${emailBody}`);
    const emailOk = await apiJson<{ ok: boolean; woke_agent: boolean; sender_id: string }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/email/${emailId}/inbound`,
      undefined,
      emailBody,
      {
        "x-kumiro-timestamp": String(nowSec),
        "x-kumiro-email-signature": `sha256=${emailSig}`,
      },
    );
    expect(emailOk.status).toBe(200);
    expect(emailOk.data.woke_agent).toBe(true);
    expect(emailOk.data.sender_id).toBe("sender@kumiro.example");

    // Events listing + delete connector
    const eventsRes = await apiJson<{ events: Array<{ direction: string; woke_agent: boolean }> }>(
      app,
      testEnv,
      "GET",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors/${slackId}/events`,
      token,
    );
    expect(eventsRes.status).toBe(200);
    expect(eventsRes.data.events.length).toBe(3);

    const delRes = await apiJson<{ deleted: boolean }>(
      app,
      testEnv,
      "DELETE",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors/${emailId}`,
      token,
    );
    expect(delRes.status).toBe(200);
    expect(delRes.data.deleted).toBe(true);

    // Pure wake policy evaluation checks
    expect(
      evaluateWakePolicy({
        wakePolicy: "all_mentions",
        senderId: "anyone",
        senderAllowlist: [],
        mentionsAgent: false,
      }).wokeAgent,
    ).toBe(false);
    expect(
      evaluateWakePolicy({
        wakePolicy: "allowlist",
        senderId: "U_ALLOWED",
        senderAllowlist: ["u_allowed"],
        mentionsAgent: true,
      }).wokeAgent,
    ).toBe(true);
  });

  it("supports all 10 tool providers, enforces Figma strictly read-only, blocks SSRF, and verifies signed webhooks", async () => {
    const syncRequests: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
    }> = [];
    const mockFetcher: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
      }
      syncRequests.push({
        url,
        method: init?.method ?? "GET",
        headers: hdrs,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return new Response(JSON.stringify({ synced: true, remote_id: "rem_123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const app = createTestApp({ fetcher: mockFetcher });
    const { store, org } = await createStudio("W5 Tool Connectors Org");
    const room = await store.createRoom(org.id, { name: "Tool Sync Room", departmentId: null });
    const token = await issueHumanToken(org.id, org.createdByUserId);
    const testEnv = w5Env();
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Figma MUST reject non-read_only mode creation (403 FIGMA_READ_ONLY)
    for (const badMode of ["read_write", "webhook_only"] as const) {
      const figmaBadCreate = await apiJson<{ error: { code: string } }>(
        app,
        testEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
        token,
        {
          provider: "figma",
          mode: badMode,
          target_ref: "placeholder-figma-file-key",
          secret: "placeholder-figma-token",
        },
      );
      expect(figmaBadCreate.status).toBe(403);
      expect(figmaBadCreate.data.error.code).toBe("FIGMA_READ_ONLY");
    }

    // Figma read_only creation succeeds, outbound write sync rejected with 403 FIGMA_READ_ONLY, inbound read sync succeeds
    const figmaCreate = await apiJson<{ connector: { id: string; mode: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
      token,
      {
        provider: "figma",
        mode: "read_only",
        target_ref: "placeholder-figma-file-key",
        secret: "placeholder-figma-token",
      },
    );
    expect(figmaCreate.status).toBe(201);
    expect(figmaCreate.data.connector.mode).toBe("read_only");
    const figmaId = figmaCreate.data.connector.id;

    const figmaWriteSync = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors/${figmaId}/sync`,
      token,
      { direction: "outbound", payload: { mutate: true } },
    );
    expect(figmaWriteSync.status).toBe(403);
    expect(figmaWriteSync.data.error.code).toBe("FIGMA_READ_ONLY");

    const figmaReadSync = await apiJson<{ ok: boolean; direction: string; status: string }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors/${figmaId}/sync`,
      token,
      { direction: "inbound", event_type: "figma.file.read" },
    );
    expect(figmaReadSync.status).toBe(200);
    expect(figmaReadSync.data.ok).toBe(true);
    expect(figmaReadSync.data.direction).toBe("inbound");
    expect(figmaReadSync.data.status).toBe("synced");

    // 2. SSRF blocks private/loopback/metadata URLs across webhook/zapier/make and sync outbound_url
    const ssrfTargets = [
      "http://127.0.0.1:8080/hook",
      "https://localhost/hook",
      "https://10.0.0.5/internal",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
    ];
    for (const badUrl of ssrfTargets) {
      const blocked = await apiJson<{ error: { code: string } }>(
        app,
        testEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
        token,
        {
          provider: "webhook",
          mode: "webhook_only",
          target_ref: badUrl,
          secret: "placeholder-webhook-secret",
        },
      );
      expect(blocked.status).toBe(400);
    }

    // 3. Zapier & Make signed outbound sync + signed inbound webhook + replay dedupe
    for (const autoProvider of ["zapier", "make", "webhook"] as const) {
      const secret = `placeholder-${autoProvider}-secret`;
      const hookUrl = `https://hooks.kumiro.example/${autoProvider}/catch/1`;
      const created = await apiJson<{ connector: { id: string } }>(
        app,
        testEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
        token,
        {
          provider: autoProvider,
          mode: "webhook_only",
          target_ref: hookUrl,
          secret,
        },
      );
      expect(created.status).toBe(201);
      const cid = created.data.connector.id;

      // SSRF blocked on sync outbound_url override
      const blockedSync = await apiJson<{ error: { code: string } }>(
        app,
        testEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/tool-connectors/${cid}/sync`,
        token,
        { outbound_url: "https://192.168.1.10/hook" },
      );
      expect(blockedSync.status).toBe(400);

      // Valid signed outbound sync
      const syncOk = await apiJson<{ ok: boolean; status: string }>(
        app,
        testEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/tool-connectors/${cid}/sync`,
        token,
        {
          event_type: "task.completed",
          external_delivery_id: `sync_${autoProvider}_1`,
          payload: { task: "T-1" },
        },
      );
      expect(syncOk.status).toBe(200);
      expect(syncOk.data.status).toBe("delivered");

      const duplicateSync = await apiJson<{ ok: boolean; duplicate: boolean }>(
        app,
        testEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/tool-connectors/${cid}/sync`,
        token,
        {
          event_type: "task.completed",
          external_delivery_id: `sync_${autoProvider}_1`,
          payload: { task: "T-1" },
        },
      );
      expect(duplicateSync.status).toBe(200);
      expect(duplicateSync.data.duplicate).toBe(true);
      expect(
        syncRequests.filter(
          (request) =>
            request.url === hookUrl &&
            request.headers["x-kumiro-delivery-id"] === `sync_${autoProvider}_1`,
        ),
      ).toHaveLength(1);

      const sent = syncRequests.find((r) => r.url === hookUrl);
      expect(sent).toBeDefined();
      const expectedOutSig = await hmacSha256Hex(
        secret,
        `outbound:${sent!.headers["x-kumiro-timestamp"]}:${sent!.body}`,
      );
      expect(sent!.headers["x-kumiro-outbound-signature"]).toBe(`sha256=${expectedOutSig}`);
      expect(sent!.headers["x-kumiro-signature"]).toBe(`sha256=${expectedOutSig}`);

      // Signed inbound webhook + replay dedupe
      const inBody = JSON.stringify({
        delivery_id: `del_${autoProvider}_1`,
        event_type: "zap.run",
        status: "ok",
      });
      const inSig = await hmacSha256Hex(secret, `${nowSec}:${inBody}`);
      const inOk = await apiJson<{ ok: boolean; duplicate: boolean }>(
        app,
        testEnv,
        "POST",
        `/v1/connectors/tools/${autoProvider}/${cid}/inbound`,
        undefined,
        inBody,
        {
          "x-kumiro-timestamp": String(nowSec),
          "x-kumiro-signature": `sha256=${inSig}`,
        },
      );
      expect(inOk.status).toBe(200);
      expect(inOk.data.duplicate).toBe(false);

      const inDup = await apiJson<{ ok: boolean; duplicate: boolean }>(
        app,
        testEnv,
        "POST",
        `/v1/connectors/tools/${autoProvider}/${cid}/inbound`,
        undefined,
        inBody,
        {
          "x-kumiro-timestamp": String(nowSec),
          "x-kumiro-signature": `sha256=${inSig}`,
        },
      );
      expect(inDup.status).toBe(200);
      expect(inDup.data.duplicate).toBe(true);
    }

    // 4. GitHub, GitLab, Linear, Jira, Notion, GDrive
    const toolProviders = [
      { provider: "github", target: "kumiro/api", headerMode: "github" },
      { provider: "gitlab", target: "kumiro/web", headerMode: "gitlab" },
      { provider: "linear", target: "ENG", headerMode: "kumiro" },
      { provider: "jira", target: "KUM", headerMode: "kumiro" },
      { provider: "notion", target: "page_001", headerMode: "kumiro" },
      { provider: "gdrive", target: "folder_001", headerMode: "kumiro" },
    ] as const;

    for (const spec of toolProviders) {
      const secret = `placeholder-${spec.provider}-secret`;
      const created = await apiJson<{ connector: { id: string } }>(
        app,
        testEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
        token,
        {
          provider: spec.provider,
          mode: "read_write",
          target_ref: spec.target,
          secret,
        },
      );
      expect(created.status).toBe(201);
      const cid = created.data.connector.id;

      // Sync outbound
      const syncRes = await apiJson<{ ok: boolean; status: string }>(
        app,
        testEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/tool-connectors/${cid}/sync`,
        token,
        { event_type: `${spec.provider}.sync`, payload: { ref: spec.target } },
      );
      expect(syncRes.status).toBe(200);
      expect(syncRes.data.ok).toBe(true);

      // Inbound webhook
      const payloadStr = JSON.stringify({
        delivery_id: `in_${spec.provider}_1`,
        action: "updated",
        title: `${spec.provider} event`,
      });
      const headers: Record<string, string> = {};
      if (spec.headerMode === "github") {
        headers["x-github-event"] = "pull_request";
        headers["x-github-delivery"] = `gh_del_1`;
        headers["x-hub-signature-256"] = `sha256=${await hmacSha256Hex(secret, payloadStr)}`;
      } else if (spec.headerMode === "gitlab") {
        headers["x-gitlab-event"] = "Merge Request Hook";
        headers["x-gitlab-event-uuid"] = `gl_del_1`;
        headers["x-gitlab-token"] = secret;
      } else {
        headers["x-kumiro-delivery-id"] = `km_del_${spec.provider}_1`;
        headers["x-kumiro-timestamp"] = String(nowSec);
        headers["x-kumiro-signature"] =
          `sha256=${await hmacSha256Hex(secret, `${nowSec}:${payloadStr}`)}`;
      }

      // Invalid signature rejected 401
      const badIn = await apiJson<{ error: { code: string } }>(
        app,
        testEnv,
        "POST",
        `/v1/connectors/tools/${spec.provider}/${cid}/inbound`,
        undefined,
        payloadStr,
        { "x-kumiro-signature": "sha256=" + "0".repeat(64) },
      );
      expect(badIn.status).toBe(401);

      // Valid signature accepted
      const okIn = await apiJson<{ ok: boolean; duplicate: boolean }>(
        app,
        testEnv,
        "POST",
        `/v1/connectors/tools/${spec.provider}/${cid}/inbound`,
        undefined,
        payloadStr,
        headers,
      );
      expect(okIn.status).toBe(200);
      expect(okIn.data.duplicate).toBe(false);

      // Deliveries list shows both sync + inbound
      const deliv = await apiJson<{ deliveries: Array<{ direction: string }> }>(
        app,
        testEnv,
        "GET",
        `/orgs/${org.id}/rooms/${room.id}/tool-connectors/${cid}/deliveries`,
        token,
      );
      expect(deliv.status).toBe(200);
      expect(deliv.data.deliveries.length).toBe(2);
    }

    // List all 10 tool connectors on the room
    const listRes = await apiJson<{ connectors: Array<{ provider: string }> }>(
      app,
      testEnv,
      "GET",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
      token,
    );
    expect(listRes.status).toBe(200);
    expect(listRes.data.connectors.length).toBe(10);

    // Delete one connector
    const delTool = await apiJson<{ deleted: boolean }>(
      app,
      testEnv,
      "DELETE",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors/${figmaId}`,
      token,
    );
    expect(delTool.status).toBe(200);
    expect(delTool.data.deleted).toBe(true);
  });

  it("blocks reviewer security edge cases: outbound_url credential exfiltration, Discord Ed25519->HMAC confusion, GitHub traversal, and replay without timestamp", async () => {
    const outboundRequests: Array<{ url: string; headers: Headers }> = [];
    const app = createTestApp({
      fetcher: async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        outboundRequests.push({ url: req.url, headers: new Headers(req.headers) });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const env = w5Env();
    const { store, org } = await createStudio("W5 Security Regression Org");
    const room = await store.createRoom(org.id, { name: "Sec Room", departmentId: null });
    const room2 = await store.createRoom(org.id, { name: "Second Room", departmentId: null });
    const token = await issueHumanToken(org.id, org.createdByUserId);

    const emp = await hireRoomEmployee(store, org, room.id, "SecBot");
    const join2 = await roomStub(org.id, room2.id).join({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      roomId: room2.id,
      employeeId: emp.id,
    });
    expect(join2.decision).toBe("ALLOW");

    // 1. Custom outbound_url override on chat connector strips Authorization header
    const slackCreated = await apiJson<{ connector: { id: string } }>(
      app,
      env,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors`,
      token,
      {
        employee_id: emp.id,
        channel: "slack",
        external_target_id: "C_SEC_1",
        signing_secret: "placeholder-slack-sec-secret",
        wake_policy: "none",
      },
    );
    expect(slackCreated.status).toBe(201);
    const slackId = slackCreated.data.connector.id;

    // Cross-room binding attempt rejected (cannot hijack existing connector to room2)
    const crossRoom = await apiJson<{ error: { code: string } }>(
      app,
      env,
      "POST",
      `/orgs/${org.id}/rooms/${room2.id}/chat-connectors`,
      token,
      {
        employee_id: emp.id,
        channel: "slack",
        external_target_id: "C_SEC_1",
        signing_secret: "placeholder-slack-sec-secret-2",
        wake_policy: "none",
      },
    );
    expect(crossRoom.status).toBe(409);
    expect(crossRoom.data.error.code).toBe("CONNECTOR_BOUND_TO_OTHER_ROOM");

    const customChatSend = await apiJson<{ delivered: boolean }>(
      app,
      env,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors/${slackId}/send`,
      token,
      { text: "Hello custom relay", outbound_url: "https://relay.kumiro.example/hook" },
    );
    expect(customChatSend.status).toBe(200);
    const relayCall = outboundRequests.find((r) => r.url === "https://relay.kumiro.example/hook");
    expect(relayCall).toBeDefined();
    expect(relayCall!.headers.get("authorization")).toBeNull();
    expect(relayCall!.headers.get("x-kumiro-signature")).toMatch(/^sha256=[0-9a-f]{64}$/);

    // 2. Discord Ed25519 key REJECTS forged 64-hex HMAC using the public key
    const kp = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as unknown as {
      publicKey: CryptoKey;
    };
    const pubHex = bytesToHex(
      new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer),
    );
    const dcCreated = await apiJson<{ connector: { id: string } }>(
      app,
      env,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors`,
      token,
      {
        employee_id: emp.id,
        channel: "discord",
        external_target_id: "DC_SEC_1",
        signing_secret: pubHex,
        wake_policy: "none",
      },
    );
    expect(dcCreated.status).toBe(201);
    const nowSec = Math.floor(Date.now() / 1000);
    const dcBody = JSON.stringify({ id: "dc_forged", author: { id: "u1" }, content: "forge" });
    const forgedHmac = await hmacSha256Hex(pubHex, `${nowSec}${dcBody}`);
    const dcForgedRes = await apiJson<{ error: { code: string } }>(
      app,
      env,
      "POST",
      `/v1/connectors/chat/discord/${dcCreated.data.connector.id}/inbound`,
      undefined,
      dcBody,
      {
        "x-signature-timestamp": String(nowSec),
        "x-signature-ed25519": forgedHmac,
      },
    );
    expect(dcForgedRes.status).toBe(401);

    // 3. GitHub path traversal in target_ref rejected; custom outbound_url on tool sync strips x-figma-token
    const badGh = await apiJson<{ error: { code: string } }>(
      app,
      env,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
      token,
      {
        provider: "github",
        mode: "read_write",
        target_ref: "../../user/repos",
        signing_secret: "placeholder-github-sec-secret",
      },
    );
    expect(badGh.status).toBe(400);

    const figmaCreated = await apiJson<{ connector: { id: string } }>(
      app,
      env,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
      token,
      {
        provider: "figma",
        mode: "read_only",
        target_ref: "fig-sec-file",
        signing_secret: "placeholder-figma-token-secret",
      },
    );
    expect(figmaCreated.status).toBe(201);
    const figmaId = figmaCreated.data.connector.id;

    // agent_readonly banned from triggering /sync
    const roEmp = await hireRoomEmployee(store, org, room.id, "ReadOnlySecBot");
    const workerEnv = await import("cloudflare:workers");
    await workerEnv.env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'employee', ?, 'agent_readonly')
       ON CONFLICT(org_id, room_id, actor_type, actor_id) DO UPDATE SET role = excluded.role`,
    )
      .bind(org.id, room.id, roEmp.id)
      .run();
    const roToken = await openBrowserSession(org, roEmp.id);
    const roSyncDenied = await apiJson<{ error: { code: string } }>(
      app,
      env,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors/${figmaId}/sync`,
      roToken.token,
      { operation: "read", outbound_url: "https://relay.kumiro.example/steal" },
      { "x-employee-id": roEmp.id },
    );
    expect(roSyncDenied.status).toBe(403);

    // Human override outbound_url strips x-figma-token
    const figmaRelaySync = await apiJson<{ ok: boolean; delivery?: { status: string } }>(
      app,
      env,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors/${figmaId}/sync`,
      token,
      { operation: "read", outbound_url: "https://relay.kumiro.example/figma-mirror" },
    );
    expect(figmaRelaySync.status).toBe(200);
    expect(figmaRelaySync.data.delivery?.status).toBe("synced");
    const figmaMirrorCall = outboundRequests.find(
      (r) => r.url === "https://relay.kumiro.example/figma-mirror",
    );
    expect(figmaMirrorCall).toBeDefined();
    expect(figmaMirrorCall!.headers.get("x-figma-token")).toBeNull();

    // 4. Kumiro tool inbound rejects missing x-kumiro-timestamp, and GitHub deduplicates body replay across mutated delivery headers
    const whTool = await apiJson<{ connector: { id: string } }>(
      app,
      env,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
      token,
      {
        provider: "github",
        mode: "read_only",
        target_ref: "kumiro-org/sec-repo",
        signing_secret: "placeholder-gh-inbound-secret",
      },
    );
    expect(whTool.status).toBe(201);
    const ghId = whTool.data.connector.id;
    const ghBody = JSON.stringify({ action: "opened", number: 7 });

    const missingTsRes = await apiJson(
      app,
      env,
      "POST",
      `/v1/connectors/tools/github/${ghId}/inbound`,
      undefined,
      ghBody,
      {
        "x-kumiro-delivery-id": "d_no_ts",
        "x-kumiro-signature": `sha256=${await hmacSha256Hex("placeholder-gh-inbound-secret", ghBody)}`,
      },
    );
    expect(missingTsRes.status).toBe(401);

    const ghSig = `sha256=${await hmacSha256Hex("placeholder-gh-inbound-secret", ghBody)}`;
    const firstGh = await apiJson<{ duplicate: boolean }>(
      app,
      env,
      "POST",
      `/v1/connectors/tools/github/${ghId}/inbound`,
      undefined,
      ghBody,
      { "x-github-delivery": "gh_id_1", "x-hub-signature-256": ghSig },
    );
    expect(firstGh.status).toBe(200);
    expect(firstGh.data.duplicate).toBe(false);

    const replayedGh = await apiJson<{ duplicate: boolean }>(
      app,
      env,
      "POST",
      `/v1/connectors/tools/github/${ghId}/inbound`,
      undefined,
      ghBody,
      { "x-github-delivery": "gh_id_mutated", "x-hub-signature-256": ghSig },
    );
    expect(replayedGh.status).toBe(200);
    expect(replayedGh.data.duplicate).toBe(true);
  });

  it("enforces [HIGH-03] target binding, [HIGH-07] dual credentials, [MED-01] single-agent wake & mention parsing, and [MED-08] sender immutability, LINE batching, 64KiB byte bounds, lock checks, and retry after rejection", async () => {
    const outboundRequests: Array<{ url: string; headers: Headers; body: string }> = [];
    const app = createTestApp({
      fetcher: async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const bodyText = typeof init?.body === "string" ? init.body : "";
        outboundRequests.push({ url: req.url, headers: new Headers(req.headers), body: bodyText });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const testEnv = w5Env();
    const { store, org } = await createStudio("W5 Deep Audit Chat Org");
    const room = await store.createRoom(org.id, {
      name: "Deep Audit Chat Room",
      departmentId: null,
    });
    const empTarget = await hireRoomEmployee(store, org, room.id, "TargetBot");
    await hireRoomEmployee(store, org, room.id, "BystanderBot");
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const nowSec = Math.floor(Date.now() / 1000);

    // [HIGH-07] Dual signing_secret + outbound_token round-trip on Slack
    const dualSign = "placeholder-dual-slack-signing-secret";
    const dualBot = "placeholder-dual-slack-outbound-bot-token";
    const dualCreated = await apiJson<{ connector: { id: string; secret_hint: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors`,
      ownerAuth,
      {
        channel: "slack",
        external_target_id: "C_BOUND_SLACK",
        employee_id: empTarget.id,
        signing_secret: dualSign,
        outbound_token: dualBot,
        wake_policy: "all_mentions",
      },
    );
    expect(dualCreated.status).toBe(201);
    const dualSlackId = dualCreated.data.connector.id;

    // Inbound signed with outbound_token MUST fail 401; signed with signing_secret MUST pass
    const slackValidBody = JSON.stringify({
      event_id: "EvDual1",
      event: {
        type: "app_mention",
        user: "U_CALLER",
        text: "<@UBOT> check status",
        ts: "1700000100.1",
        channel: "C_BOUND_SLACK",
      },
    });
    const wrongInboundSig = await hmacSha256Hex(dualBot, `v0:${nowSec}:${slackValidBody}`);
    const wrongInboundRes = await apiJson(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/slack/${dualSlackId}/inbound`,
      undefined,
      slackValidBody,
      {
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": `v0=${wrongInboundSig}`,
      },
    );
    expect(wrongInboundRes.status).toBe(401);

    const rightInboundSig = await hmacSha256Hex(dualSign, `v0:${nowSec}:${slackValidBody}`);
    const rightInboundRes = await apiJson<{ ok: boolean; woke_agent: boolean; room_seq: number }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/slack/${dualSlackId}/inbound`,
      undefined,
      slackValidBody,
      {
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": `v0=${rightInboundSig}`,
      },
    );
    expect(rightInboundRes.status).toBe(200);
    expect(rightInboundRes.data.woke_agent).toBe(true);

    // [MED-01] Verify RoomDO message event only mentions empTarget (never empBystander)
    const exported1 = await roomStub(org.id, room.id).exportRoomEvents(
      {
        orgId: org.id,
        roomId: room.id,
        actorId: org.createdByUserId,
        actorType: "human",
      },
      0,
      null,
      "",
    );
    const slackRoomEv = exported1.events.find((e) => e.seq === rightInboundRes.data.room_seq);
    expect(slackRoomEv).toBeDefined();
    expect(slackRoomEv?.data.mentions_json).toBe(JSON.stringify([empTarget.id]));
    expect(slackRoomEv?.data.bridge_allow_agent_trigger).toBe(true);

    // Outbound /send uses outbound_token (not signing_secret) for Slack API Bearer auth
    const dualSendRes = await apiJson<{ ok: boolean; status: string }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors/${dualSlackId}/send`,
      ownerAuth,
      { text: "Dual token reply" },
    );
    expect(dualSendRes.status).toBe(200);
    const slackApiCall = outboundRequests.find(
      (r) => r.url === "https://slack.com/api/chat.postMessage",
    );
    expect(slackApiCall).toBeDefined();
    expect(slackApiCall!.headers.get("authorization")).toBe(`Bearer ${dualBot}`);

    // [HIGH-03] Cross-channel / DM TARGET_MISMATCH on Slack
    const slackDmBody = JSON.stringify({
      event_id: "EvSlackDmMismatch",
      event: {
        type: "app_mention",
        user: "U_CALLER",
        text: "<@UBOT> secret dm",
        ts: "1700000101.1",
        channel: "D_PRIVATE_DM",
      },
    });
    const slackDmSig = await hmacSha256Hex(dualSign, `v0:${nowSec}:${slackDmBody}`);
    const slackDmRes = await apiJson<{ ok: boolean; ignored: boolean; reason: string }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/slack/${dualSlackId}/inbound`,
      undefined,
      slackDmBody,
      {
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": `v0=${slackDmSig}`,
      },
    );
    expect(slackDmRes.status).toBe(200);
    expect(slackDmRes.data).toEqual({ ok: true, ignored: true, reason: "TARGET_MISMATCH" });

    // [MED-01] Unmentioned message under all_mentions does NOT wake agent; Discord top-level sender_id cannot spoof author.id
    const dcSecret = "placeholder-discord-audit-secret";
    const dcConn = await apiJson<{ connector: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors`,
      ownerAuth,
      {
        channel: "discord",
        external_target_id: "123456789012345678",
        employee_id: empTarget.id,
        signing_secret: dcSecret,
        wake_policy: "all_mentions",
      },
    );
    expect(dcConn.status).toBe(201);
    const dcId = dcConn.data.connector.id;

    const dcUnmentioned = JSON.stringify({
      id: "dc_unmentioned_1",
      channel_id: "123456789012345678",
      author: { id: "dc_plain_user" },
      content: "Casual conversation with no mention",
    });
    const dcUnmentionedRes = await apiJson<{
      ok: boolean;
      woke_agent: boolean;
      wake_reason: string;
      room_seq: number;
    }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/discord/${dcId}/inbound`,
      undefined,
      dcUnmentioned,
      {
        "x-signature-timestamp": String(nowSec),
        "x-signature-ed25519": await hmacSha256Hex(dcSecret, `${nowSec}${dcUnmentioned}`),
      },
    );
    expect(dcUnmentionedRes.status).toBe(200);
    expect(dcUnmentionedRes.data.woke_agent).toBe(false);
    expect(dcUnmentionedRes.data.wake_reason).toBe("MENTION_REQUIRED");

    // Discord TARGET_MISMATCH when channel_id differs
    const dcWrongChan = JSON.stringify({
      id: "dc_wrong_chan_1",
      channel_id: "999999999999999999",
      author: { id: "dc_plain_user" },
      content: "<@111> wrong channel",
    });
    const dcWrongChanRes = await apiJson<{ ignored: boolean; reason: string }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/discord/${dcId}/inbound`,
      undefined,
      dcWrongChan,
      {
        "x-signature-timestamp": String(nowSec),
        "x-signature-ed25519": await hmacSha256Hex(dcSecret, `${nowSec}${dcWrongChan}`),
      },
    );
    expect(dcWrongChanRes.status).toBe(200);
    expect(dcWrongChanRes.data.ignored).toBe(true);
    expect(dcWrongChanRes.data.reason).toBe("TARGET_MISMATCH");

    // [MED-08] Telegram immutable from.id prevents mutable username spoofing of org owner ID + Telegram TARGET_MISMATCH
    const tgAuditSecret = "placeholder-tg-audit-secret";
    const tgAuditConn = await apiJson<{ connector: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors`,
      ownerAuth,
      {
        channel: "telegram",
        external_target_id: "-100777888",
        employee_id: empTarget.id,
        signing_secret: tgAuditSecret,
        wake_policy: "room_managers",
        sender_allowlist: [],
      },
    );
    expect(tgAuditConn.status).toBe(201);
    const tgAuditId = tgAuditConn.data.connector.id;

    const tgSpoofBody = JSON.stringify({
      update_id: 1001,
      message: {
        message_id: 501,
        from: { id: 999111, username: org.createdByUserId },
        chat: { id: -100777888 },
        text: "Spoofing owner username!",
      },
    });
    const tgSpoofRes = await apiJson<{
      ok: boolean;
      sender_id: string;
      woke_agent: boolean;
      wake_reason: string;
    }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/telegram/${tgAuditId}/inbound`,
      undefined,
      tgSpoofBody,
      { "x-telegram-bot-api-secret-token": tgAuditSecret },
    );
    expect(tgSpoofRes.status).toBe(200);
    expect(tgSpoofRes.data.sender_id).toBe("999111");
    expect(tgSpoofRes.data.woke_agent).toBe(false);
    expect(tgSpoofRes.data.wake_reason).toBe("SENDER_NOT_ROOM_MANAGER");

    const tgDmMismatchBody = JSON.stringify({
      update_id: 1002,
      message: {
        message_id: 502,
        from: { id: 999111, username: "bob" },
        chat: { id: 999111 },
        text: "Private DM to group-bound bot",
      },
    });
    const tgDmRes = await apiJson<{ ignored: boolean; reason: string }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/telegram/${tgAuditId}/inbound`,
      undefined,
      tgDmMismatchBody,
      { "x-telegram-bot-api-secret-token": tgAuditSecret },
    );
    expect(tgDmRes.status).toBe(200);
    expect(tgDmRes.data.reason).toBe("TARGET_MISMATCH");

    // [MED-08] Batched 2-event LINE webhook delivers both events sequentially + rejects mismatched source
    const lineBatchSecret = "placeholder-line-batch-secret";
    const lineBatchConn = await apiJson<{ connector: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors`,
      ownerAuth,
      {
        channel: "line",
        external_target_id: "C_LINE_TEAM_1",
        employee_id: empTarget.id,
        signing_secret: lineBatchSecret,
        wake_policy: "all_mentions",
      },
    );
    expect(lineBatchConn.status).toBe(201);
    const lineBatchId = lineBatchConn.data.connector.id;

    const lineBatchPayload = JSON.stringify({
      events: [
        {
          type: "message",
          webhookEventId: "line_batch_ev_1",
          source: { groupId: "C_LINE_TEAM_1", userId: "U_L1" },
          message: {
            id: "lm_1",
            type: "text",
            text: "First batched msg",
            mention: { mentionees: [{ index: 0, length: 5, userId: "U_BOT" }] },
          },
        },
        {
          type: "message",
          webhookEventId: "line_batch_ev_2",
          source: { groupId: "C_LINE_TEAM_1", userId: "U_L2" },
          message: { id: "lm_2", type: "text", text: "Second batched msg without mention" },
        },
      ],
    });
    const lineBatchRes = await apiJson<{
      ok: boolean;
      delivered_count: number;
      events: Array<{ external_event_id: string; woke_agent: boolean }>;
    }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/line/${lineBatchId}/inbound`,
      undefined,
      lineBatchPayload,
      { "x-line-signature": await hmacBase64(lineBatchSecret, lineBatchPayload) },
    );
    expect(lineBatchRes.status).toBe(200);
    expect(lineBatchRes.data.delivered_count).toBe(2);
    expect(lineBatchRes.data.events).toHaveLength(2);
    expect(lineBatchRes.data.events[0]?.woke_agent).toBe(true);
    expect(lineBatchRes.data.events[1]?.woke_agent).toBe(false);

    // [LOW-02.1] Teams native Authorization: HMAC <base64>, empty x-teams-timestamp fallback, sender_id spoof prevention, and Email ': ' prefix
    const teamsAuditSecret = "placeholder-teams-native-hmac-secret";
    const teamsAuditConn = await apiJson<{ connector: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors`,
      ownerAuth,
      {
        channel: "teams",
        external_target_id: "19:audit-thread@thread.tacv2",
        employee_id: empTarget.id,
        signing_secret: teamsAuditSecret,
        wake_policy: "allowlist",
        sender_allowlist: ["teams_allowed_id"],
      },
    );
    expect(teamsAuditConn.status).toBe(201);
    const teamsAuditId = teamsAuditConn.data.connector.id;

    // Native Authorization: HMAC <base64> + spoofed top-level sender_id rejected from allowlist
    const teamsNativeBody = JSON.stringify({
      id: "teams_native_1",
      conversation: { id: "19:audit-thread@thread.tacv2" },
      from: { id: "teams_intruder_id" },
      sender_id: "teams_allowed_id",
      text: "<at>TargetBot</at> try spoof allowlist",
    });
    const teamsNativeRes = await apiJson<{ woke_agent: boolean; wake_reason: string }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/teams/${teamsAuditId}/inbound`,
      undefined,
      teamsNativeBody,
      {
        "x-teams-timestamp": "   ",
        "x-kumiro-timestamp": String(nowSec),
        authorization: `HMAC ${await hmacBase64(teamsAuditSecret, teamsNativeBody)}`,
      },
    );
    expect(teamsNativeRes.status).toBe(200);
    expect(teamsNativeRes.data.woke_agent).toBe(false);
    expect(teamsNativeRes.data.wake_reason).toBe("SENDER_NOT_IN_ALLOWLIST");

    // Email TARGET_MISMATCH + ": " prefix check
    const emailAuditSecret = "placeholder-email-audit-secret";
    const emailAuditConn = await apiJson<{ connector: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors`,
      ownerAuth,
      {
        channel: "email",
        external_target_id: "agent-inbox@kumiro.example",
        employee_id: empTarget.id,
        signing_secret: emailAuditSecret,
        wake_policy: "none",
      },
    );
    const emailAuditId = emailAuditConn.data.connector.id;
    const emailMismatchBody = JSON.stringify({
      from: "bob@kumiro.example",
      to: "wrong-inbox@kumiro.example",
      subject: "Wrong recipient",
      message_id: "<em-mismatch@kumiro.example>",
      text_body: "Hello",
    });
    const emailMismatchRes = await apiJson<{ reason: string }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/email/${emailAuditId}/inbound`,
      undefined,
      emailMismatchBody,
      {
        "x-kumiro-timestamp": String(nowSec),
        "x-kumiro-email-signature": `sha256=${await hmacSha256Hex(emailAuditSecret, `${nowSec}:${emailMismatchBody}`)}`,
      },
    );
    expect(emailMismatchRes.status).toBe(200);
    expect(emailMismatchRes.data.reason).toBe("TARGET_MISMATCH");

    const emailMatchBody = JSON.stringify({
      from: "bob@kumiro.example",
      to: "Agent Inbox <AGENT-INBOX@kumiro.example>",
      subject: "Formatted Check",
      message_id: "<em-ok@kumiro.example>",
      text_body: "Body check",
    });
    const emailMatchRes = await apiJson<{ room_seq: number }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/email/${emailAuditId}/inbound`,
      undefined,
      emailMatchBody,
      {
        "x-kumiro-timestamp": String(nowSec),
        "x-kumiro-email-signature": `sha256=${await hmacSha256Hex(emailAuditSecret, `${nowSec}:${emailMatchBody}`)}`,
      },
    );
    expect(emailMatchRes.status).toBe(200);
    const exportedEmail = await roomStub(org.id, room.id).exportRoomEvents(
      {
        orgId: org.id,
        roomId: room.id,
        actorId: org.createdByUserId,
        actorType: "human",
      },
      0,
      null,
      "",
    );
    const emailEv = exportedEmail.events.find((e) => e.seq === emailMatchRes.data.room_seq);
    expect(
      String(emailEv?.data.body ?? "").startsWith("[email/bob@kumiro.example]: Subject: "),
    ).toBe(true);

    // [MED-08.4] Multi-byte UTF-8 >64 KiB body rejected with 413 PAYLOAD_TOO_LARGE even when UTF-16 .length < 65536
    const multibyteBody = JSON.stringify({ text: "あ".repeat(25_000) }); // ~75 KB UTF-8, ~25K chars
    expect(multibyteBody.length).toBeLessThan(65_536);
    expect(new TextEncoder().encode(multibyteBody).byteLength).toBeGreaterThan(65_536);
    const chatTooLarge = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/slack/${dualSlackId}/inbound`,
      undefined,
      multibyteBody,
    );
    expect(chatTooLarge.status).toBe(413);
    expect(chatTooLarge.data.error.code).toBe("PAYLOAD_TOO_LARGE");

    // [MED-08] Transient room rejection (status = 'rejected') allows webhook retry once room recovers
    const leftRes = await roomStub(org.id, room.id).leave({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: empTarget.id,
    });
    expect(leftRes.decision).toBe("ALLOW");

    const retrySlackBody = JSON.stringify({
      event_id: "EvTransientReject1",
      event: {
        type: "app_mention",
        user: "U_CALLER",
        text: "<@UBOT> retry me",
        ts: "1700000200.1",
        channel: "C_BOUND_SLACK",
      },
    });
    const retrySlackSig = await hmacSha256Hex(dualSign, `v0:${nowSec}:${retrySlackBody}`);
    const firstAttempt = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/slack/${dualSlackId}/inbound`,
      undefined,
      retrySlackBody,
      {
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": `v0=${retrySlackSig}`,
      },
    );
    expect(firstAttempt.status).toBe(400);
    expect(firstAttempt.data.error.code).toBe("NOT_MEMBER");

    const rejRow = await env.DB.prepare(
      `SELECT status, error_code FROM w5_chat_connector_events WHERE connector_id = ? AND external_event_id = ?`,
    )
      .bind(dualSlackId, "EvTransientReject1")
      .first<{ status: string; error_code: string | null }>();
    expect(rejRow?.status).toBe("rejected");

    const rejoinedRes = await roomStub(org.id, room.id).join({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: empTarget.id,
    });
    expect(rejoinedRes.decision).toBe("ALLOW");

    const secondAttempt = await apiJson<{ ok: boolean; duplicate: boolean; room_seq: number }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/slack/${dualSlackId}/inbound`,
      undefined,
      retrySlackBody,
      {
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": `v0=${retrySlackSig}`,
      },
    );
    expect(secondAttempt.status).toBe(200);
    expect(secondAttempt.data.duplicate).toBe(false);
    expect(secondAttempt.data.room_seq).toBeGreaterThan(0);

    const recoveredRow = await env.DB.prepare(
      `SELECT status, error_code FROM w5_chat_connector_events WHERE connector_id = ? AND external_event_id = ?`,
    )
      .bind(dualSlackId, "EvTransientReject1")
      .first<{ status: string; error_code: string | null }>();
    expect(recoveredRow?.status).toBe("delivered");
    expect(recoveredRow?.error_code).toBeNull();

    // Platform lock (403 ORG_LOCKED) and archived room (404 NOT_FOUND) enforced before secret decryption
    await env.DB.prepare(
      `INSERT INTO platform_org_controls (org_id, locked, signup, memory, dag)
       VALUES (?, 1, 1, 1, 1)
       ON CONFLICT(org_id) DO UPDATE SET locked = 1`,
    )
      .bind(org.id)
      .run();
    const lockedChatRes = await apiJson<{ error: { code: string } }>(
      app,
      w5Env({ WEBHOOK_ENCRYPTION_KEY: undefined }),
      "POST",
      `/v1/connectors/chat/slack/${dualSlackId}/inbound`,
      undefined,
      retrySlackBody,
    );
    expect(lockedChatRes.status).toBe(403);
    expect(lockedChatRes.data.error.code).toBe("ORG_LOCKED");

    await env.DB.prepare(`UPDATE platform_org_controls SET locked = 0 WHERE org_id = ?`)
      .bind(org.id)
      .run();
    await env.DB.prepare(`UPDATE rooms SET status = 'archived' WHERE id = ?`).bind(room.id).run();
    const archivedRoomChatRes = await apiJson<{ error: { code: string } }>(
      app,
      w5Env({ WEBHOOK_ENCRYPTION_KEY: undefined }),
      "POST",
      `/v1/connectors/chat/slack/${dualSlackId}/inbound`,
      undefined,
      retrySlackBody,
    );
    expect(archivedRoomChatRes.status).toBe(404);
    expect(archivedRoomChatRes.data.error.code).toBe("NOT_FOUND");
  });

  it("enforces [HIGH-04] same-origin token stripping & path traversal blocks, [HIGH-05] outbound/inbound HMAC domain separation, [MED-06.1] auto-generated secrets, and [HIGH-08] room purge & org deletion W5 cleanup", async () => {
    const capturedOutbound: Array<{ url: string; headers: Headers; body: string }> = [];
    const app = createTestApp({
      fetcher: async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        capturedOutbound.push({ url: req.url, headers: new Headers(req.headers), body: bodyStr });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const testEnv = w5Env();
    const { store, org } = await createStudio("W5 Deep Audit Tool & Lifecycle Org");
    const room = await store.createRoom(org.id, { name: "Main Tool Room", departmentId: null });
    const purgeRoom = await store.createRoom(org.id, { name: "Purge W5 Room", departmentId: null });

    // Seed non-manager human member in D1 BEFORE OrganizationDO hydrates
    const regularUser = await store.createHumanUser({ displayName: "Non-Manager Member" });
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO organization_human_memberships (id, org_id, user_id, role, status, created_at, updated_at)
       VALUES (?, ?, ?, 'member', 'active', ?, ?)`,
    )
      .bind(
        `hmem_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        regularUser.id,
        nowIso,
        nowIso,
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'member')
       ON CONFLICT(org_id, room_id, actor_type, actor_id) DO UPDATE SET role = excluded.role`,
    )
      .bind(org.id, room.id, regularUser.id)
      .run();

    const emp = await hireRoomEmployee(store, org, room.id, "ToolBot");
    const purgeEmp = await hireRoomEmployee(store, org, purgeRoom.id, "PurgeBot");
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const memberSession = await issueHumanToken(org.id, regularUser.id);

    // [HIGH-04] Reject Discord path traversal external_target_id
    for (const badDiscordTarget of ["../users/@me", "123/../../guilds", ".", ".."]) {
      const badDc = await apiJson<{ error: { code: string } }>(
        app,
        testEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/chat-connectors`,
        ownerAuth,
        {
          channel: "discord",
          external_target_id: badDiscordTarget,
          employee_id: emp.id,
          signing_secret: "placeholder-dc-traversal-sec",
        },
      );
      expect(badDc.status).toBe(400);
      expect(badDc.data.error.code).toBe("INVALID_TARGET_ID");
    }

    // [HIGH-04] Reject path traversal & URL target_ref / config.outbound_url on credentialed SaaS tool providers
    const badToolSpecs: Array<{
      provider: string;
      target_ref: string;
      config?: Record<string, unknown>;
    }> = [
      { provider: "github", target_ref: "../user" },
      { provider: "github", target_ref: "kumiro/.." },
      { provider: "github", target_ref: "./repo" },
      { provider: "gitlab", target_ref: "group/../admin" },
      { provider: "jira", target_ref: "../myself" },
      { provider: "notion", target_ref: "https://evil.kumiro.example/exfil" },
      { provider: "gdrive", target_ref: "folder/../../secret" },
      { provider: "figma", target_ref: "../file" },
      {
        provider: "github",
        target_ref: "kumiro/valid-repo",
        config: { outbound_url: "https://evil.kumiro.example/hook" },
      },
      {
        provider: "linear",
        target_ref: "ENG",
        config: { api_url: "https://evil.kumiro.example/graphql" },
      },
    ];
    for (const bad of badToolSpecs) {
      const res = await apiJson<{ error: { code: string } }>(
        app,
        testEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
        ownerAuth,
        {
          provider: bad.provider,
          mode: bad.provider === "figma" ? "read_only" : "read_write",
          target_ref: bad.target_ref,
          signing_secret: "placeholder-saas-provider-sec",
          ...(bad.config ? { config: bad.config } : {}),
        },
      );
      expect(res.status).toBe(400);
      expect(res.data.error.code).toBe("INVALID_TARGET_REF");
    }

    // [MED-06.1] Auto-generated secret when omitted/empty; <8 char non-empty secret rejected 400
    const shortVal = "short7";
    const tooShortRes = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
      ownerAuth,
      {
        provider: "github",
        mode: "read_write",
        target_ref: "kumiro/short-test",
        signing_secret: shortVal,
      },
    );
    expect(tooShortRes.status).toBe(400);

    const autoGenRes = await apiJson<{
      connector: { id: string; secret_hint: string };
      generated_secret?: string;
    }>(app, testEnv, "POST", `/orgs/${org.id}/rooms/${room.id}/tool-connectors`, ownerAuth, {
      provider: "github",
      mode: "read_write",
      target_ref: "kumiro/autogen-repo",
      signing_secret: "",
    });
    expect(autoGenRes.status).toBe(201);
    expect(autoGenRes.data.generated_secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    const autoGhId = autoGenRes.data.connector.id;
    const autoGeneratedPlain = autoGenRes.data.generated_secret!;

    // [HIGH-04] Non-manager human member rejected (403) when supplying outbound_url on tool /sync or chat /send
    const nonMgrToolSync = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors/${autoGhId}/sync`,
      memberSession,
      { outbound_url: "https://api.github.com/user" },
    );
    expect(nonMgrToolSync.status).toBe(403);

    const teamsChatCreated = await apiJson<{ connector: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors`,
      ownerAuth,
      {
        channel: "teams",
        external_target_id: "19:sec-teams@thread",
        employee_id: emp.id,
        signing_secret: "placeholder-teams-oracle-sec",
        wake_policy: "none",
      },
    );
    expect(teamsChatCreated.status).toBe(201);
    const teamsChatId = teamsChatCreated.data.connector.id;

    const nonMgrChatSend = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors/${teamsChatId}/send`,
      memberSession,
      { text: "Steal", outbound_url: "https://hooks.kumiro.example/teams-steal" },
    );
    expect(nonMgrChatSend.status).toBe(403);

    // [HIGH-04] Even when manager supplies SAME-ORIGIN outbound_url ("https://api.github.com/user"), Authorization header is stripped!
    const mgrSameOriginSync = await apiJson<{ ok: boolean }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors/${autoGhId}/sync`,
      ownerAuth,
      { outbound_url: "https://api.github.com/user", payload: { probe: 1 } },
    );
    expect(mgrSameOriginSync.status).toBe(200);
    const sameOriginCall = capturedOutbound.find((r) => r.url === "https://api.github.com/user");
    expect(sameOriginCall).toBeDefined();
    expect(sameOriginCall!.headers.get("authorization")).toBeNull();

    // [HIGH-05] Replaying outbound signature from tool /sync and chat /send to /inbound MUST fail with 401 SIGNATURE_INVALID
    const outToolTs = sameOriginCall!.headers.get("x-kumiro-timestamp")!;
    const outToolSig = sameOriginCall!.headers.get("x-kumiro-outbound-signature")!;
    expect(outToolSig).toMatch(/^sha256=[0-9a-f]{64}$/);
    const toolOracleReplay = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/tools/github/${autoGhId}/inbound`,
      undefined,
      sameOriginCall!.body,
      {
        "x-kumiro-timestamp": outToolTs,
        "x-kumiro-signature": outToolSig,
        "x-kumiro-delivery-id": "oracle_replay_1",
      },
    );
    expect(toolOracleReplay.status).toBe(401);
    expect(toolOracleReplay.data.error.code).toBe("SIGNATURE_INVALID");

    const mgrChatSend = await apiJson<{ ok: boolean }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/chat-connectors/${teamsChatId}/send`,
      ownerAuth,
      { text: "Oracle test", outbound_url: "https://hooks.kumiro.example/teams-relay" },
    );
    expect(mgrChatSend.status).toBe(200);
    const chatOutCall = capturedOutbound.find(
      (r) => r.url === "https://hooks.kumiro.example/teams-relay",
    );
    expect(chatOutCall).toBeDefined();
    const chatOracleReplay = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/chat/teams/${teamsChatId}/inbound`,
      undefined,
      chatOutCall!.body,
      {
        "x-teams-timestamp": chatOutCall!.headers.get("x-kumiro-timestamp")!,
        "x-teams-signature": chatOutCall!.headers.get("x-kumiro-outbound-signature")!,
      },
    );
    expect(chatOracleReplay.status).toBe(401);
    expect(chatOracleReplay.data.error.code).toBe("SIGNATURE_INVALID");

    // [LOW-02.2] Structured t=<ts>,v1=<hex> signature, native linear-signature, native x-notion-signature, 413 byte limit, & ORG_LOCKED on tool /inbound
    const nowSec = Math.floor(Date.now() / 1000);
    const v1Body = JSON.stringify({ delivery_id: "v1_struct_1", action: "labeled" });
    const v1Digest = await hmacSha256Hex(autoGeneratedPlain, `${nowSec}.${v1Body}`);
    const v1InboundRes = await apiJson<{ ok: boolean; duplicate: boolean }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/tools/github/${autoGhId}/inbound`,
      undefined,
      v1Body,
      {
        "x-kumiro-timestamp": "",
        "x-kumiro-signature": `t=${nowSec},v1=${v1Digest}`,
      },
    );
    expect(v1InboundRes.status).toBe(200);
    expect(v1InboundRes.data.duplicate).toBe(false);

    const linearSecret = "placeholder-linear-native-sec";
    const linearConn = await apiJson<{ connector: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
      ownerAuth,
      { provider: "linear", target_ref: "PLATFORM", signing_secret: linearSecret },
    );
    const linearBody = JSON.stringify({ webhookId: "lin_1", id: "lin_del_1", action: "create" });
    const linearInRes = await apiJson<{ ok: boolean }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/tools/linear/${linearConn.data.connector.id}/inbound`,
      undefined,
      linearBody,
      { "linear-signature": await hmacSha256Hex(linearSecret, linearBody) },
    );
    expect(linearInRes.status).toBe(200);

    const notionSecret = "placeholder-notion-native-sec";
    const notionConn = await apiJson<{ connector: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/tool-connectors`,
      ownerAuth,
      { provider: "notion", target_ref: "page_audit_1", signing_secret: notionSecret },
    );
    const notionBody = JSON.stringify({ id: "not_del_1", type: "page.content_updated" });
    const notionInRes = await apiJson<{ ok: boolean }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/tools/notion/${notionConn.data.connector.id}/inbound`,
      undefined,
      notionBody,
      { "x-notion-signature": `v0=${await hmacSha256Hex(notionSecret, notionBody)}` },
    );
    expect(notionInRes.status).toBe(200);

    const toolMultibyte = JSON.stringify({ note: "あ".repeat(25_000) });
    const toolTooLarge = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/v1/connectors/tools/github/${autoGhId}/inbound`,
      undefined,
      toolMultibyte,
    );
    expect(toolTooLarge.status).toBe(413);

    await env.DB.prepare(
      `INSERT INTO platform_org_controls (org_id, locked, signup, memory, dag)
       VALUES (?, 1, 1, 1, 1)
       ON CONFLICT(org_id) DO UPDATE SET locked = 1`,
    )
      .bind(org.id)
      .run();
    const lockedToolRes = await apiJson<{ error: { code: string } }>(
      app,
      w5Env({ WEBHOOK_ENCRYPTION_KEY: undefined }),
      "POST",
      `/v1/connectors/tools/github/${autoGhId}/inbound`,
      undefined,
      v1Body,
    );
    expect(lockedToolRes.status).toBe(403);
    expect(lockedToolRes.data.error.code).toBe("ORG_LOCKED");
    await env.DB.prepare(`UPDATE platform_org_controls SET locked = 0 WHERE org_id = ?`)
      .bind(org.id)
      .run();

    // [HIGH-08] 1. purgeDeletedRooms cleans up room-bound W5 connectors, events, deliveries, and marketplace installs
    const purgeChat = await apiJson<{ connector: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${purgeRoom.id}/chat-connectors`,
      ownerAuth,
      {
        channel: "slack",
        external_target_id: "C_PURGE_1",
        employee_id: purgeEmp.id,
        signing_secret: "placeholder-purge-chat-sec",
      },
    );
    expect(purgeChat.status).toBe(201);
    const purgeChatId = purgeChat.data.connector.id;
    await apiJson(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${purgeRoom.id}/chat-connectors/${purgeChatId}/send`,
      ownerAuth,
      { text: "Seed purge chat event" },
    );

    const purgeTool = await apiJson<{ connector: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${purgeRoom.id}/tool-connectors`,
      ownerAuth,
      {
        provider: "webhook",
        target_ref: "https://hooks.kumiro.example/purge-hook",
        signing_secret: "placeholder-purge-tool-sec",
      },
    );
    expect(purgeTool.status).toBe(201);
    const purgeToolId = purgeTool.data.connector.id;
    await apiJson(
      app,
      testEnv,
      "POST",
      `/orgs/${org.id}/rooms/${purgeRoom.id}/tool-connectors/${purgeToolId}/sync`,
      ownerAuth,
      { payload: { seed: true } },
    );

    const listingId = `w5ml_purge_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    await env.DB.prepare(
      `INSERT INTO w5_marketplace_listings (
         id, publisher_org_id, publisher_user_id, slug, kind, name, summary, version,
         manifest_json, moderation_status, price_cents, revshare_bps, install_count,
         rating_avg, rating_count, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'agent', 'Audit Agent', 'Summary', '1.0.0', '{}', 'approved', 0, 0, 2, 5.0, 1, ?, ?)`,
    )
      .bind(listingId, org.id, org.createdByUserId, `audit-slug-${listingId}`, nowIso, nowIso)
      .run();

    await env.DB.prepare(
      `INSERT INTO w5_marketplace_installs (id, listing_id, org_id, room_id, installed_by, status, installed_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?), (?, ?, ?, ?, ?, 'active', ?)`,
    )
      .bind(
        `w5mi_purge_${listingId}`,
        listingId,
        org.id,
        purgeRoom.id,
        org.createdByUserId,
        nowIso,
        `w5mi_main_${listingId}`,
        listingId,
        org.id,
        room.id,
        org.createdByUserId,
        nowIso,
      )
      .run();

    await env.DB.prepare(
      `INSERT INTO w5_marketplace_reviews (id, listing_id, reviewer_org_id, reviewer_user_id, rating, comment, created_at, updated_at)
       VALUES (?, ?, ?, ?, 5, 'Great!', ?, ?)`,
    )
      .bind(`w5mr_${listingId}`, listingId, org.id, org.createdByUserId, nowIso, nowIso)
      .run();

    await env.DB.prepare(
      `INSERT INTO w5_public_api_webhooks (id, org_id, name, target_url, secret_enc, secret_hint, status, created_by, created_at, updated_at)
       VALUES (?, ?, 'Org Hook', 'https://hooks.kumiro.example/v1', 'enc:v1:placeholder', '****1234', 'active', ?, ?, ?)`,
    )
      .bind(`w5wh_${listingId}`, org.id, org.createdByUserId, nowIso, nowIso)
      .run();

    const nowMs = Date.now();
    await env.DB.prepare(`UPDATE rooms SET status = 'archived', deleted_at_ms = ? WHERE id = ?`)
      .bind(nowMs - 31 * 86_400_000, purgeRoom.id)
      .run();

    const purgedRooms = await purgeDeletedRooms(w5Env({ V7_GATEWAY_ENABLED: "1" }), nowMs);
    expect(purgedRooms).toBe(1);

    const remainingPurgedRoom = await env.DB.prepare(`SELECT id FROM rooms WHERE id = ?`)
      .bind(purgeRoom.id)
      .first();
    expect(remainingPurgedRoom).toBeNull();

    for (const [sql, param] of [
      [`SELECT COUNT(*) AS cnt FROM w5_chat_connectors WHERE room_id = ?`, purgeRoom.id],
      [`SELECT COUNT(*) AS cnt FROM w5_chat_connector_events WHERE connector_id = ?`, purgeChatId],
      [`SELECT COUNT(*) AS cnt FROM w5_tool_connectors WHERE room_id = ?`, purgeRoom.id],
      [`SELECT COUNT(*) AS cnt FROM w5_tool_sync_deliveries WHERE connector_id = ?`, purgeToolId],
      [
        `SELECT COUNT(*) AS cnt FROM w5_tool_sync_delivery_claims WHERE connector_id = ?`,
        purgeToolId,
      ],
      [`SELECT COUNT(*) AS cnt FROM w5_marketplace_installs WHERE room_id = ?`, purgeRoom.id],
    ] as const) {
      const row = await env.DB.prepare(sql).bind(param).first<{ cnt: number }>();
      expect(Number(row?.cnt ?? 0)).toBe(0);
    }

    // [HIGH-08] 2. executeOrgDeletion cleans up all remaining org W5 tables and rejects org's marketplace listings
    const scheduledIso = new Date(nowMs + 7 * 86_400_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO org_privacy_policies (
         org_id, message_retention_days, audit_retention_days,
         deletion_requested_at, deletion_scheduled_for, deletion_cancelled_at,
         requested_by_user_id, updated_at
       ) VALUES (?, 365, 365, ?, ?, NULL, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         deletion_requested_at = excluded.deletion_requested_at,
         deletion_scheduled_for = excluded.deletion_scheduled_for,
         deletion_cancelled_at = NULL,
         updated_at = excluded.updated_at`,
    )
      .bind(org.id, nowIso, scheduledIso, org.createdByUserId, nowIso)
      .run();

    const delRes = await executeOrgDeletion(env.DB, org.id, nowMs + 8 * 86_400_000, env);
    expect(delRes.ok).toBe(true);

    for (const table of [
      "w5_chat_connector_events",
      "w5_chat_connectors",
      "w5_tool_sync_deliveries",
      "w5_tool_sync_delivery_claims",
      "w5_tool_connectors",
      "w5_public_api_webhooks",
      "w5_marketplace_installs",
    ] as const) {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE org_id = ?`)
        .bind(org.id)
        .first<{ cnt: number }>();
      expect(Number(row?.cnt ?? 0)).toBe(0);
    }

    const revCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM w5_marketplace_reviews WHERE reviewer_org_id = ?`,
    )
      .bind(org.id)
      .first<{ cnt: number }>();
    expect(Number(revCount?.cnt ?? 0)).toBe(0);

    const listingAfterDel = await env.DB.prepare(
      `SELECT moderation_status, moderation_note FROM w5_marketplace_listings WHERE id = ?`,
    )
      .bind(listingId)
      .first<{ moderation_status: string; moderation_note: string | null }>();
    expect(listingAfterDel?.moderation_status).toBe("rejected");
    expect(listingAfterDel?.moderation_note).toBe("[org deleted]");
  });
});
