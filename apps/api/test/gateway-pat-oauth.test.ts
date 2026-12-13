import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  assertSafeWebhookUrl,
  dispatchOrgWebhooks,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../src/webhooks-route";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

async function setupWorkspace(name: string) {
  const { store, org } = await createStudio(name);
  const ownerStub = organizationStub(org.id);
  const human = await ownerStub.issueHumanSession({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    ttlSeconds: 3600,
  });
  if (human.decision !== "ALLOW" || !human.token) {
    throw new Error(`Failed to issue human session: ${human.reason}`);
  }

  const emp = await hire(store, org.id, `${name} Bot`);
  await ownerStub.adoptEmployee({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId: emp.id,
  });
  const managerRole = await store.getRoleByCode(org.id, "manager");
  if (!managerRole) throw new Error("Missing manager role");
  await ownerStub.assignRole({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId: emp.id,
    roleId: managerRole.id,
  });

  const room = await store.createRoom(org.id, { name: `${name} General`, departmentId: null });
  await roomStub(org.id, room.id).join({
    orgId: org.id,
    roomId: room.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId: emp.id,
  });

  return { store, org, humanToken: human.token, employee: emp, room };
}

async function pkceChallenge(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(hash);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

describe("Gateway Bot PAT, REST v1, and MCP OAuth 2.1", () => {
  it("supports Scoped Bot PAT on /v1/* and single-header /mcp with scope and revocation checks", async () => {
    const ws = await setupWorkspace("PAT Studio");
    const other = await setupWorkspace("Foreign Studio");

    const createRes = await exports.default.fetch(
      `https://api.kumiro.test/orgs/${ws.org.id}/tokens`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${ws.humanToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          employee_id: ws.employee.id,
          name: "Muse Bot",
          scopes: ["room.read", "room.message.send", "task.read"],
          expires_in_days: 30,
        }),
      },
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      id: string;
      token: string;
      scopes: string[];
    };
    expect(created.token).toMatch(/^kmr_bot_[0-9a-f]{64}$/);

    const oapiRes = await exports.default.fetch("https://api.kumiro.test/v1/openapi.json");
    expect(oapiRes.status).toBe(200);
    const oapi = (await oapiRes.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(oapi.openapi).toBe("3.1.0");
    expect(oapi.paths["/v1/rooms/{roomId}/messages"]).toBeDefined();

    const meRes = await exports.default.fetch("https://api.kumiro.test/v1/me", {
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as { org_id: string; actor_id: string; token_kind: string };
    expect(me.org_id).toBe(ws.org.id);
    expect(me.actor_id).toBe(ws.employee.id);
    expect(me.token_kind).toBe("bot_pat");

    const msgRes = await exports.default.fetch(
      `https://api.kumiro.test/v1/rooms/${ws.room.id}/messages`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${created.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "Hello from Muse Bot over REST v1!" }),
      },
    );
    expect(msgRes.status).toBe(201);

    const denyTask = await exports.default.fetch("https://api.kumiro.test/v1/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${created.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        room_id: ws.room.id,
        title: "Unauthorized task",
        objective: "Should fail",
      }),
    });
    expect(denyTask.status).toBe(403);

    const crossRoom = await exports.default.fetch(
      `https://api.kumiro.test/v1/rooms/${other.room.id}/messages`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${created.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "Cross-tenant check" }),
      },
    );
    expect([403, 404]).toContain(crossRoom.status);

    const mcpRes = await exports.default.fetch("https://api.kumiro.test/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${created.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "room_whoami", arguments: {} },
      }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as {
      result?: { structuredContent?: { joined: boolean; employee_id: string } };
    };
    expect(mcpJson.result?.structuredContent?.joined).toBe(true);
    expect(mcpJson.result?.structuredContent?.employee_id).toBe(ws.employee.id);

    const revRes = await exports.default.fetch(
      `https://api.kumiro.test/orgs/${ws.org.id}/tokens/${created.id}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${ws.humanToken}` },
      },
    );
    expect(revRes.status).toBe(200);

    const afterRevoke = await exports.default.fetch("https://api.kumiro.test/v1/me", {
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(afterRevoke.status).toBe(401);
  });

  it("completes MCP OAuth 2.1 Discovery, DCR, PKCE S256, refresh rotation, and Device Flow", async () => {
    const ws = await setupWorkspace("OAuth Studio");

    const prm = await exports.default.fetch(
      "https://api.kumiro.test/.well-known/oauth-protected-resource",
    );
    expect(prm.status).toBe(200);
    const asm = await exports.default.fetch(
      "https://api.kumiro.test/.well-known/oauth-authorization-server",
    );
    expect(asm.status).toBe(200);

    const dcr = await exports.default.fetch("https://api.kumiro.test/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude Code",
        redirect_uris: ["http://localhost:41234/callback"],
      }),
    });
    expect(dcr.status).toBe(201);
    const client = (await dcr.json()) as { client_id: string };

    const verifier = "v".repeat(48);
    const challenge = await pkceChallenge(verifier);
    const authRes = await exports.default.fetch("https://api.kumiro.test/oauth/mcp/authorize", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ws.humanToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        client_id: client.client_id,
        org_id: ws.org.id,
        employee_id: ws.employee.id,
        redirect_uri: "http://localhost:41234/callback",
        code_challenge: challenge,
        code_challenge_method: "S256",
        scopes: ["room.read", "room.message.send"],
      }),
    });
    expect(authRes.status).toBe(200);
    const authJson = (await authRes.json()) as { code: string };

    const tokRes = await exports.default.fetch("https://api.kumiro.test/oauth/mcp/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code: authJson.code,
        redirect_uri: "http://localhost:41234/callback",
        code_verifier: verifier,
      }),
    });
    expect(tokRes.status).toBe(200);
    const tokens = (await tokRes.json()) as { access_token: string; refresh_token: string };
    expect(tokens.access_token).toMatch(/^kmr_at_[0-9a-f]{64}$/);
    expect(tokens.refresh_token).toMatch(/^kmr_rt_[0-9a-f]{64}$/);

    const rotRes = await exports.default.fetch("https://api.kumiro.test/oauth/mcp/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
      }),
    });
    expect(rotRes.status).toBe(200);
    const replay = await exports.default.fetch("https://api.kumiro.test/oauth/mcp/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
      }),
    });
    expect(replay.status).toBe(400);

    const devRes = await exports.default.fetch("https://api.kumiro.test/oauth/mcp/device", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: client.client_id, scope: "room.read" }),
    });
    expect(devRes.status).toBe(200);
    const dev = (await devRes.json()) as { device_code: string; user_code: string };

    const approveRes = await exports.default.fetch(
      "https://api.kumiro.test/oauth/mcp/device/approve",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${ws.humanToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          user_code: dev.user_code,
          org_id: ws.org.id,
          employee_id: ws.employee.id,
          decision: "approve",
        }),
      },
    );
    expect(approveRes.status).toBe(200);

    const devTokRes = await exports.default.fetch("https://api.kumiro.test/oauth/mcp/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: client.client_id,
        device_code: dev.device_code,
      }),
    });
    expect(devTokRes.status).toBe(200);
    const devTok = (await devTokRes.json()) as { access_token: string };
    expect(devTok.access_token).toMatch(/^kmr_at_[0-9a-f]{64}$/);
  });

  it("enforces webhook URL policy, HMAC signing, circuit breaker, and signed inbound hooks", async () => {
    const ws = await setupWorkspace("Webhook Studio");

    expect(assertSafeWebhookUrl("https://hooks.kumiro.test/events").ok).toBe(true);
    expect(assertSafeWebhookUrl("http://hooks.kumiro.test/events").ok).toBe(false);
    expect(assertSafeWebhookUrl("https://service.internal/events").ok).toBe(false);

    const nowSec = Math.floor(Date.now() / 1000);
    const sampleBody = JSON.stringify({ text: "hello" });
    const sig = await signWebhookPayload("hmac-key-demo", nowSec, sampleBody);
    expect(await verifyWebhookSignature("hmac-key-demo", sig, sampleBody, nowSec)).toBe(true);
    expect(await verifyWebhookSignature("other-key-demo", sig, sampleBody, nowSec)).toBe(false);
    expect(await verifyWebhookSignature("hmac-key-demo", sig, sampleBody, nowSec + 400)).toBe(
      false,
    );

    const regRes = await exports.default.fetch(
      `https://api.kumiro.test/orgs/${ws.org.id}/webhooks`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${ws.humanToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          url: "https://hooks.kumiro.test/events",
          description: "CI Monitor",
          events: ["room.message"],
        }),
      },
    );
    expect(regRes.status).toBe(201);
    const createdHook = (await regRes.json()) as { id: string };

    const failingFetch: typeof fetch = async () => new Response("upstream error", { status: 502 });
    for (let i = 0; i < 5; i += 1) {
      const res = await dispatchOrgWebhooks(
        env,
        ws.org.id,
        "room.message",
        `evt_fail_${i}`,
        { body: "ping" },
        failingFetch,
      );
      expect(res.failed).toBe(1);
    }

    const listRes = await exports.default.fetch(
      `https://api.kumiro.test/orgs/${ws.org.id}/webhooks`,
      { headers: { authorization: `Bearer ${ws.humanToken}` } },
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      webhooks: Array<{ id: string; status: string; consecutive_failures: number }>;
    };
    const tripped = listJson.webhooks.find((w) => w.id === createdHook.id);
    expect(tripped?.status).toBe("disabled_circuit");
    expect(tripped?.consecutive_failures).toBe(5);

    const inbRes = await exports.default.fetch(
      `https://api.kumiro.test/orgs/${ws.org.id}/inbound-hooks`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${ws.humanToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          room_id: ws.room.id,
          name: "Alert Hook",
          target_action: "room.message",
        }),
      },
    );
    expect(inbRes.status).toBe(201);
    const inb = (await inbRes.json()) as {
      id: string;
      signing_secret: string;
      ingest_path: string;
    };

    const rawPayload = JSON.stringify({ text: "Deploy finished cleanly" });
    const badSigRes = await exports.default.fetch(`https://api.kumiro.test${inb.ingest_path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kumiro-signature-256": "t=1700000000,v1=00",
      },
      body: rawPayload,
    });
    expect(badSigRes.status).toBe(401);

    const goodSig = await signWebhookPayload(
      inb.signing_secret,
      Math.floor(Date.now() / 1000),
      rawPayload,
    );
    const goodRes = await exports.default.fetch(`https://api.kumiro.test${inb.ingest_path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kumiro-signature-256": goodSig,
      },
      body: rawPayload,
    });
    expect(goodRes.status).toBe(201);
    const goodJson = (await goodRes.json()) as { ok: boolean; action: string; seq: number };
    expect(goodJson.ok).toBe(true);
    expect(goodJson.action).toBe("room.message");
    expect(goodJson.seq).toBeGreaterThan(0);
  });

  it("supports A2A 1.0 Agent Card, message/send, tasks/get, push config, and tasks/cancel", async () => {
    const ws = await setupWorkspace("A2A Studio");
    const other = await setupWorkspace("A2A Foreign");

    const cardRes = await exports.default.fetch(
      `https://api.kumiro.test/orgs/${ws.org.id}/agents/${ws.employee.id}/.well-known/agent-card.json`,
      { headers: { authorization: `Bearer ${ws.humanToken}` } },
    );
    expect(cardRes.status).toBe(200);
    const card = (await cardRes.json()) as { protocolVersion: string; url: string };
    expect(card.protocolVersion).toBe("1.0");
    expect(card.url).toContain(`/orgs/${ws.org.id}/a2a`);

    const foreignCard = await exports.default.fetch(
      `https://api.kumiro.test/orgs/${other.org.id}/agents/${other.employee.id}/.well-known/agent-card.json`,
      { headers: { authorization: `Bearer ${ws.humanToken}` } },
    );
    expect([401, 403, 404]).toContain(foreignCard.status);

    const sendRes = await exports.default.fetch(`https://api.kumiro.test/orgs/${ws.org.id}/a2a`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ws.humanToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "req-1",
        method: "message/send",
        params: {
          employee_id: ws.employee.id,
          room_id: ws.room.id,
          message: { role: "user", parts: [{ text: "Summarize weekly release notes" }] },
        },
      }),
    });
    expect(sendRes.status).toBe(200);
    const sendJson = (await sendRes.json()) as {
      result: { id: string; status: { state: string } };
    };
    expect(sendJson.result.id).toMatch(/^a2a_/);
    expect(sendJson.result.status.state).toBe("submitted");

    const getRes = await exports.default.fetch(`https://api.kumiro.test/orgs/${ws.org.id}/a2a`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ws.humanToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "req-2",
        method: "tasks/get",
        params: { id: sendJson.result.id },
      }),
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { result: { id: string } };
    expect(getJson.result.id).toBe(sendJson.result.id);

    const badPush = await exports.default.fetch(`https://api.kumiro.test/orgs/${ws.org.id}/a2a`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ws.humanToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "req-3",
        method: "tasks/pushNotificationConfig/set",
        params: {
          id: sendJson.result.id,
          pushNotificationConfig: { url: "http://hooks.kumiro.test/a2a-push" },
        },
      }),
    });
    expect(badPush.status).toBe(400);

    const goodPush = await exports.default.fetch(`https://api.kumiro.test/orgs/${ws.org.id}/a2a`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ws.humanToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "req-4",
        method: "tasks/pushNotificationConfig/set",
        params: {
          id: sendJson.result.id,
          pushNotificationConfig: { url: "https://hooks.kumiro.test/a2a-push" },
        },
      }),
    });
    expect(goodPush.status).toBe(200);

    const cancelRes = await exports.default.fetch(`https://api.kumiro.test/orgs/${ws.org.id}/a2a`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ws.humanToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "req-5",
        method: "tasks/cancel",
        params: { id: sendJson.result.id },
      }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelJson = (await cancelRes.json()) as { result: { status: { state: string } } };
    expect(cancelJson.result.status.state).toBe("canceled");
  });
});
