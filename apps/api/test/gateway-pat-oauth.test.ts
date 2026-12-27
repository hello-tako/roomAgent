import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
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

describe("B3 OAuth scope boundaries", () => {
  const api = "https://api.kumiro.test";
  const redirect_uri = "https://client.example.test/callback";
  const roomScope = "room.read room.message.send";
  type Pair = { access_token: string; refresh_token: string; scope: string };

  function post(path: string, body: Record<string, unknown>, bearer?: string) {
    return exports.default.fetch(`${api}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async function fixture(legacy = false) {
    const ws = await setupWorkspace("Scope Example");
    const client = await post("/oauth/mcp/register", {
      client_name: "Example client",
      redirect_uris: [redirect_uri],
    });
    expect(client.status).toBe(201);
    const registration = await client.json<{ client_id: string }>();
    const client_id = legacy
      ? `cli_${crypto.randomUUID().replaceAll("-", "")}`
      : registration.client_id;
    if (legacy) {
      await env.DB.prepare("UPDATE mcp_oauth_clients SET client_id = ? WHERE client_id = ?")
        .bind(client_id, registration.client_id)
        .run();
    }
    const code_verifier = "v".repeat(48);
    const request = {
      client_id,
      redirect_uri,
      response_type: "code",
      code_challenge: await pkceChallenge(code_verifier),
      code_challenge_method: "S256",
    };
    const identity = { org_id: ws.org.id, employee_id: ws.employee.id, decision: "approve" };
    const start = (scope?: string) => {
      const params = new URLSearchParams(request);
      if (scope !== undefined) params.set("scope", scope);
      return exports.default.fetch(`${api}/oauth/mcp/authorize?${params}`, { redirect: "manual" });
    };
    const approve = (fields: Record<string, unknown>) =>
      post("/oauth/mcp/authorize", { ...request, ...identity, ...fields }, ws.humanToken);
    async function exchange(fields: Record<string, unknown>, scope?: string) {
      const approval = await approve(fields);
      expect(approval.status).toBe(200);
      const { code } = await approval.json<{ code: string }>();
      const res = await post("/oauth/mcp/token", {
        grant_type: "authorization_code",
        client_id,
        redirect_uri,
        code_verifier,
        code,
        scope,
      });
      expect(res.status).toBe(200);
      return res.json<Pair>();
    }
    return { ws, start, approve, exchange, client_id, identity };
  }

  function refresh(pair: Pair, scope?: string) {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: pair.refresh_token,
    });
    if (scope !== undefined) body.set("scope", scope);
    return exports.default.fetch(`${api}/oauth/mcp/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
  }

  async function expectScopes(pair: Pair, scope: string) {
    expect(pair.scope).toBe(scope);
    const me = await exports.default.fetch(`${api}/v1/me`, {
      headers: { authorization: `Bearer ${pair.access_token}` },
    });
    expect(me.status).toBe(200);
    expect((await me.json<{ scopes: string[] }>()).scopes).toEqual(scope.split(" ").sort());
  }

  function tool(pair: Pick<Pair, "access_token">, name: string, args: Record<string, unknown>) {
    return post(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      },
      pair.access_token,
    );
  }

  it("keeps the OAuth scope string exact through consent, /v1/me and refresh", async () => {
    const { exchange, ws } = await fixture();
    const pair = await exchange({ scope: `${roomScope} room.read` });
    await expectScopes(pair, roomScope);
    const say = await tool(pair, "room_say", {
      room_id: ws.room.id,
      text: "Example",
      idempotency_key: "example-say",
    });
    expect(say.status).toBe(200);
    expect(await say.json()).toMatchObject({
      result: { structuredContent: { seq: expect.any(Number) } },
    });
    const rotated = await refresh(pair);
    expect(rotated.status).toBe(200);
    await expectScopes(await rotated.json<Pair>(), roomScope);
  });

  it("bounds browser consent by the original PKCE request even if approval lists more", async () => {
    const { start, exchange } = await fixture();
    expect((await start(roomScope)).status).toBe(302);
    const pair = await exchange({ scopes: ["room.read", "task.create"] });
    await expectScopes(pair, "room.read");
  });

  it("keeps a pending browser request immutable and honors denial", async () => {
    const { start, approve } = await fixture();
    for (const scope of [undefined, roomScope]) {
      const consent = await start(scope);
      expect(consent.status).toBe(302);
      expect(new URL(consent.headers.get("location") ?? "").searchParams.get("scope")).toBe(
        roomScope,
      );
    }
    expect((await start("room.read")).status).toBe(400);
    expect((await approve({ decision: "deny" })).status).toBe(200);
    expect((await approve({ scopes: ["room.read"] })).status).toBe(400);
  });

  it("intersects request, consent and token endpoint scope", async () => {
    const { exchange } = await fixture();
    await expectScopes(
      await exchange({ scope: roomScope, scopes: ["room.read", "task.create"] }, roomScope),
      "room.read",
    );
  });

  it("honors a narrower token request on code exchange", async () => {
    const { exchange } = await fixture();
    await expectScopes(await exchange({ scopes: roomScope.split(" ") }, "room.read"), "room.read");
  });

  it.each([true, false])(
    "retains room_say when a legacy client omits scope (browser=%s)",
    async (browser) => {
      const { ws, start, exchange } = await fixture(true);
      if (browser) expect((await start()).status).toBe(302);
      const pair = await exchange({});
      await expectScopes(pair, roomScope);
      const rotated = await refresh(pair);
      expect(rotated.status).toBe(200);
      const response = await tool(await rotated.json<Pair>(), "room_say", {
        room_id: ws.room.id,
        text: "placeholder-reply",
        idempotency_key: "placeholder-legacy",
      });
      expect(await response.json()).toMatchObject({
        result: { structuredContent: { seq: expect.any(Number) } },
      });
    },
  );

  it("keeps an existing empty OAuth grant empty on access and refresh", async () => {
    const { exchange, client_id, ws } = await fixture(true);
    const pair = await exchange({});
    const updated = await env.DB.prepare(
      "UPDATE gateway_tokens SET scopes_json = '[]' WHERE client_id = ?",
    )
      .bind(client_id)
      .run();
    expect(updated.meta.changes).toBe(2);
    const me = await exports.default.fetch(`${api}/v1/me`, {
      headers: { authorization: `Bearer ${pair.access_token}` },
    });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ scopes: [] });
    const reply = await tool(pair, "room_say", {
      room_id: ws.room.id,
      text: "placeholder-reply",
      idempotency_key: "placeholder-empty",
    });
    expect(reply.status).toBe(403);
    expect(await reply.json()).toMatchObject({ error: { data: { code: "insufficient_scope" } } });
    const rotated = await refresh(pair);
    expect(rotated.status).toBe(400);
    expect(await rotated.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("lets a bridge reply to a room using a PAT issued without scopes", async () => {
    const ws = await setupWorkspace("placeholder-bridge");
    const issued = await post(
      `/orgs/${ws.org.id}/tokens`,
      { employee_id: ws.employee.id, name: "placeholder-bridge" },
      ws.humanToken,
    );
    expect(issued.status).toBe(201);
    const { token } = await issued.json<{ token: string }>();
    const stub = roomStub(ws.org.id, ws.room.id);
    const owner = {
      orgId: ws.org.id,
      roomId: ws.room.id,
      actorType: "human" as const,
      actorId: ws.org.createdByUserId,
    };
    const { event } = await stub.postMessage({
      ...owner,
      body: `@${ws.employee.id}`,
      idempotencyKey: "placeholder-question",
    });
    const wait = await tool({ access_token: token }, "room_wait", {
      room_id: ws.room.id,
      since_seq: event!.seq - 1,
      timeout_ms: 1000,
    });
    expect(await wait.json()).toMatchObject({
      result: {
        structuredContent: {
          events: expect.arrayContaining([expect.objectContaining({ seq: event!.seq })]),
        },
      },
    });
    const reply = await tool({ access_token: token }, "room_say", {
      room_id: ws.room.id,
      text: "placeholder-bridge-reply",
      reply_to_seq: event!.seq,
      idempotency_key: "placeholder-bridge-say",
    });
    expect(await reply.json()).toMatchObject({
      result: { structuredContent: { seq: expect.any(Number) } },
    });
    expect(
      (await stub.history(owner)).events.some(
        (e) => e.data.actor_id === ws.employee.id && e.data.body === "placeholder-bridge-reply",
      ),
    ).toBe(true);
  });

  async function expectRoomOnly(pair: Pair, roomId: string) {
    const reply = await tool(pair, "room_say", {
      room_id: roomId,
      text: "placeholder-message",
      idempotency_key: "placeholder-room-only",
    });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({
      result: { structuredContent: { seq: expect.any(Number) } },
    });
    await expectScopes(pair, roomScope);
    for (const name of ["task_create", "task_handoff", "review_submit"]) {
      const denied = await tool(pair, name, { room_id: roomId });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({
        error: { data: { code: "insufficient_scope" } },
      });
    }
  }

  it("retains supported room permissions when refreshing a mixed legacy grant", async () => {
    const { ws, client_id, exchange } = await fixture(true);
    const pair = await exchange({ scope: roomScope });
    const updated = await env.DB.prepare(
      "UPDATE gateway_tokens SET scopes_json = ? WHERE client_id = ? AND token_kind = 'oauth_refresh'",
    )
      .bind(JSON.stringify(["room.read", "agent.invite", "room.message.send"]), client_id)
      .run();
    expect(updated.meta.changes).toBe(1);
    const rotated = await refresh(pair);
    expect(rotated.status).toBe(200);
    const next = await rotated.json<Pair>();
    await expectRoomOnly(next, ws.room.id);
    for (const scope of ["agent.invite", "task.create"]) {
      const denied = await refresh(next, scope);
      expect(denied.status).toBe(400);
      expect(await denied.json()).toMatchObject({ error: "invalid_scope" });
    }
    await expectScopes(await (await refresh(next)).json<Pair>(), roomScope);
  });

  it.each([true, false])(
    "defaults a new registration to room messaging (browser=%s)",
    async (browser) => {
      const { ws, start, exchange } = await fixture();
      if (browser) expect((await start()).status).toBe(302);
      await expectRoomOnly(await exchange({}), ws.room.id);
    },
  );

  it("rejects unknown, empty and malformed scopes without expanding to role permissions", async () => {
    const { start, approve, client_id } = await fixture();
    const unknown = "room.read example.unknown";
    for (const res of [
      await start(unknown),
      await post("/oauth/mcp/device", { client_id, scope: unknown }),
      await approve({ scope: unknown }),
      await approve({ scopes: ["room.read", null] }),
      await approve({ scopes: [] }),
      await approve({ scope: " " }),
      await approve({ scope: "room.read", scopes: ["task.create"] }),
    ]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_scope" });
    }
  });

  it("keeps device approval inside the stored request", async () => {
    const { ws, client_id, identity } = await fixture();
    const device = await post("/oauth/mcp/device", { client_id, scope: "room.read" });
    const { user_code, device_code } = await device.json<{
      user_code: string;
      device_code: string;
    }>();
    const approval = await post(
      "/oauth/mcp/device/approve",
      {
        ...identity,
        user_code,
        scopes: ["room.read", "task.create"],
      },
      ws.humanToken,
    );
    expect(approval.status).toBe(200);
    const res = await post("/oauth/mcp/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id,
      device_code,
    });
    expect(res.status).toBe(200);
    await expectScopes(await res.json<Pair>(), "room.read");
  });

  it("rejects refresh expansion before rotation and preserves the original refresh grant when narrowing access", async () => {
    const { exchange } = await fixture();
    const pair = await exchange({ scopes: roomScope.split(" ") });
    for (const scope of ["room.read task.create", "example.unknown"]) {
      const denied = await refresh(pair, scope);
      expect(denied.status).toBe(400);
      expect(await denied.json()).toMatchObject({ error: "invalid_scope" });
    }
    const narrowed = await refresh(pair, "room.read");
    expect(narrowed.status).toBe(200);
    const next = await narrowed.json<Pair>();
    await expectScopes(next, "room.read");
    // RFC 6749 §6: narrowing the access token does not permanently shrink the refresh token grant.
    const restored = await refresh(next, roomScope);
    expect(restored.status).toBe(200);
    await expectScopes(await restored.json<Pair>(), roomScope);
  });

  it("drops permissions lost before refresh and reports the effective grant", async () => {
    const { exchange, ws } = await fixture();
    const pair = await exchange({ scopes: ["room.read", "task.assign"] });
    const manager = await ws.store.getRoleByCode(ws.org.id, "manager");
    if (!manager) throw new Error("Missing manager role");
    const stub = organizationStub(ws.org.id);
    const actor = {
      orgId: ws.org.id,
      actorType: "human" as const,
      actorId: ws.org.createdByUserId,
      employeeId: ws.employee.id,
    };
    const auditor = await ws.store.getRoleByCode(ws.org.id, "auditor");
    if (!auditor) throw new Error("Missing auditor role");
    await stub.assignRole({ ...actor, roleId: auditor.id });
    await stub.revokeRole({ ...actor, roleId: manager.id });
    const me = await exports.default.fetch(`${api}/v1/me`, {
      headers: { authorization: `Bearer ${pair.access_token}` },
    });
    expect(await me.json()).toMatchObject({ scopes: ["room.read"] });
    const res = await refresh(pair);
    expect(res.status).toBe(200);
    await expectScopes(await res.json<Pair>(), "room.read");
  });

  it("checks the specific task transition even when another transition is allowed", async () => {
    const { exchange } = await fixture();
    const pair = await exchange({ scopes: ["task.accept"] });
    const denied = await tool(pair, "task_update", {
      task_id: `task_${"a".repeat(32)}`,
      transition: "cancel",
      idempotency_key: "example-cancel",
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
  });

  it("returns 403 insufficient_scope for other REST writes despite the manager role", async () => {
    const { exchange, ws } = await fixture();
    const pair = await exchange({ scopes: roomScope.split(" ") });
    const denied = await post(
      "/v1/tasks",
      {
        room_id: ws.room.id,
        title: "Example",
        objective: "Example",
      },
      pair.access_token,
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: "insufficient_scope" } });
    expect(denied.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
  });

  it("rejects unscoped MCP writes before dispatch, including after refresh", async () => {
    const { exchange, ws } = await fixture();
    const pair = await exchange({ scopes: ["room.read"] });
    for (const current of [pair, await (await refresh(pair)).json<Pair>()]) {
      await expectScopes(current, "room.read");
      for (const name of ["room_say", "task_create", "artifact_submit"]) {
        const denied = await tool(current, name, {
          room_id: ws.room.id,
          text: "Example",
          idempotency_key: "example-denied",
        });
        expect(denied.status).toBe(403);
        expect(denied.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
        expect(await denied.json()).toMatchObject({
          error: { data: { code: "insufficient_scope" } },
        });
      }
    }
  });
});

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

    const testEnv = Object.create(env, { ENV: { value: "test", enumerable: true } }) as Env;
    const origFetch = globalThis.fetch.bind(globalThis);
    const dohSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        const isA = url.includes("type=A&") || url.endsWith("type=A");
        return Response.json(
          { Answer: isA ? [{ type: 1, data: "93.184.216.34" }] : [] },
          { status: 200, headers: { "content-type": "application/dns-json" } },
        );
      }
      return origFetch(input, init);
    });
    let goodPush: Response;
    try {
      goodPush = await worker.fetch(
        new Request(`https://api.kumiro.test/orgs/${ws.org.id}/a2a`, {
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
        }),
        testEnv,
      );
    } finally {
      dohSpy.mockRestore();
    }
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
