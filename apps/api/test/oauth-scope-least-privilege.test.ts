import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const v7 = () => ({ ...env, V7_GATEWAY_ENABLED: "1" }) as Env;

async function pkceS256(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  let binary = "";
  for (const b of new Uint8Array(hash)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function setupWorkspace(title: string) {
  const { store, org } = await createStudio(title);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const role = await store.getRoleByCode(org.id, "employee");
  const room = await store.createRoom(org.id, { name: title, departmentId: null });
  const emp = await hire(store, org.id, "PlaceholderOAuthBot");
  const orgDo = organizationStub(org.id);
  await orgDo.adoptEmployee({ ...owner, employeeId: emp.id });
  await orgDo.assignRole({ ...owner, employeeId: emp.id, roleId: role!.id });
  await roomStub(org.id, room.id).join({ ...owner, roomId: room.id, employeeId: emp.id });
  const humanToken = (await orgDo.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;
  return { org, room, emp, humanToken };
}

async function registerClient(e: Env, redirectUri: string): Promise<string> {
  const res = await worker.fetch(
    new Request("https://api.kumiro.test/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Placeholder OAuth Client",
        redirect_uris: [redirectUri],
      }),
    }),
    e,
    ctx,
  );
  expect(res.status).toBe(201);
  const json = (await res.json()) as { client_id: string };
  expect(json.client_id).toMatch(/^cli_v2_/);
  return json.client_id;
}

async function callMcp(e: Env, token: string, name: string, args: Record<string, unknown>) {
  return worker.fetch(
    new Request("https://api.kumiro.test/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    e,
    ctx,
  );
}

describe("A5 & A6: OAuth least-privilege default scope and refresh grant preservation", () => {
  it("A5: omits scope on authorize+token -> least-privilege default room.read room.message.send; room_say OK, task_create denied", async () => {
    const e = v7();
    const ws = await setupWorkspace("placeholder-a5-oauth");
    const redirectUri = "https://placeholder-client.test/cb";
    const clientId = await registerClient(e, redirectUri);
    const verifier = "placeholder_verifier_a5_0123456789abcdefghijklmnopqrstuvwxyz";
    const challenge = await pkceS256(verifier);

    // GET /oauth/mcp/authorize WITHOUT scope parameter
    const getAuth = await worker.fetch(
      new Request(
        `https://api.kumiro.test/oauth/mcp/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
        { method: "GET" },
      ),
      e,
      ctx,
    );
    expect(getAuth.status).toBe(302);

    // POST /oauth/mcp/authorize approval WITHOUT scope/scopes
    const approveRes = await worker.fetch(
      new Request("https://api.kumiro.test/oauth/mcp/authorize", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ws.humanToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          client_id: clientId,
          org_id: ws.org.id,
          employee_id: ws.emp.id,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          decision: "approve",
        }),
      }),
      e,
      ctx,
    );
    expect(approveRes.status).toBe(200);
    const { code } = (await approveRes.json()) as { code: string };

    // POST /oauth/mcp/token WITHOUT scope
    const tokRes = await worker.fetch(
      new Request("https://api.kumiro.test/oauth/mcp/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      }),
      e,
      ctx,
    );
    expect(tokRes.status).toBe(200);
    const tokJson = (await tokRes.json()) as { access_token: string; scope: string };
    expect(tokJson.scope).toBe("room.read room.message.send");

    // room_say succeeds
    const sayRes = await callMcp(e, tokJson.access_token, "room_say", {
      room_id: ws.room.id,
      text: "placeholder hello from least-privilege token",
      idempotency_key: "a5_say_001",
    });
    expect(sayRes.status).toBe(200);
    const sayJson = (await sayRes.json()) as { result?: { isError?: boolean } };
    expect(sayJson.result?.isError).not.toBe(true);

    // task_create is denied (FORBIDDEN)
    const taskRes = await callMcp(e, tokJson.access_token, "task_create", {
      room_id: ws.room.id,
      title: "placeholder unauthorized task",
      objective: "should be denied by OAuth scope",
      idempotency_key: "a5_task_001",
    });
    const taskBody = await taskRes.text();
    const denied =
      taskRes.status === 403 ||
      taskBody.includes("FORBIDDEN") ||
      taskBody.includes("isError\":true");
    expect(denied).toBe(true);
  });

  it("A6: narrowing scope on refresh_token does not shrink the rotated refresh grant", async () => {
    const e = v7();
    const ws = await setupWorkspace("placeholder-a6-refresh");
    const redirectUri = "https://placeholder-client.test/cb";
    const clientId = await registerClient(e, redirectUri);
    const verifier = "placeholder_verifier_a6_0123456789abcdefghijklmnopqrstuvwxyz";
    const challenge = await pkceS256(verifier);

    // Authorize with room.read + room.message.send
    const approveRes = await worker.fetch(
      new Request("https://api.kumiro.test/oauth/mcp/authorize", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ws.humanToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          client_id: clientId,
          org_id: ws.org.id,
          employee_id: ws.emp.id,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          scope: "room.read room.message.send",
          decision: "approve",
        }),
      }),
      e,
      ctx,
    );
    expect(approveRes.status).toBe(200);
    const { code } = (await approveRes.json()) as { code: string };

    const tok1Res = await worker.fetch(
      new Request("https://api.kumiro.test/oauth/mcp/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      }),
      e,
      ctx,
    );
    expect(tok1Res.status).toBe(200);
    const tok1 = (await tok1Res.json()) as { refresh_token: string; scope: string };
    expect(tok1.scope).toBe("room.read room.message.send");

    // Refresh #1: narrow access_token to room.read only
    const ref1Res = await worker.fetch(
      new Request("https://api.kumiro.test/oauth/mcp/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tok1.refresh_token,
          scope: "room.read",
        }),
      }),
      e,
      ctx,
    );
    expect(ref1Res.status).toBe(200);
    const ref1 = (await ref1Res.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
    };
    expect(ref1.scope).toBe("room.read");

    // Refresh #2: request full original grant again (room.read room.message.send) -> must succeed!
    const ref2Res = await worker.fetch(
      new Request("https://api.kumiro.test/oauth/mcp/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: ref1.refresh_token,
          scope: "room.read room.message.send",
        }),
      }),
      e,
      ctx,
    );
    expect(ref2Res.status).toBe(200);
    const ref2 = (await ref2Res.json()) as { scope: string };
    expect(ref2.scope).toBe("room.read room.message.send");
  });
});
