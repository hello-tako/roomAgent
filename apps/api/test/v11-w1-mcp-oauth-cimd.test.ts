import { sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import worker from "../src/index";
import { clearCimdCacheForTests, purgeExpiredMcpOAuthClients } from "../src/mcp-oauth-route";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const API_ORIGIN = "https://api.example.test";
const WEB_ORIGIN = "https://console.example.test";
const LANDING_ORIGIN = "https://landing.example.test";
const ADMIN_ORIGIN = "https://admin.example.test";
const REDIRECT_URI = "https://client.example.test/oauth/callback";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

function withEnv(overrides: Record<string, unknown> = {}): Env {
  const base: Record<string, unknown> = {
    ENV: "test",
    V7_GATEWAY_ENABLED: "1",
    WEB_ORIGIN,
    LANDING_ORIGIN,
    ADMIN_ORIGIN,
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

function apiFetch(
  e: Env,
  path: string,
  options: {
    method?: string;
    token?: string;
    json?: unknown;
    form?: Record<string, string>;
    headers?: Record<string, string>;
    origin?: string;
  } = {},
) {
  const { method = "GET", token, json, form, headers = {}, origin } = options;
  let body: string | undefined;
  const finalHeaders: Record<string, string> = {
    ...(origin ? { origin } : {}),
    ...(token ? { authorization: bearerHeader(token) } : {}),
    ...headers,
  };
  if (json !== undefined) {
    finalHeaders["content-type"] = "application/json";
    body = JSON.stringify(json);
  } else if (form !== undefined) {
    finalHeaders["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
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

async function pkceChallenge(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(hash);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function setupWorkspace(name: string) {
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
  const room = await store.createRoom(org.id, { name: `${name} Room`, departmentId: null });
  await roomStub(org.id, room.id).join({
    orgId: org.id,
    roomId: room.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId: emp.id,
  });
  return { store, org, orgDo, ownerToken: ownerSess.token, emp, room };
}

async function registerClient(e: Env, body: Record<string, unknown>) {
  return apiFetch(e, "/oauth/mcp/register", { method: "POST", json: body });
}

async function mintOAuthPair(
  e: Env,
  ws: Awaited<ReturnType<typeof setupWorkspace>>,
  clientId: string,
  redirectUri: string,
  verifierChar: string,
  extra: { resource?: string } = {},
) {
  const verifier = verifierChar.repeat(48);
  const challenge = await pkceChallenge(verifier);
  const approveRes = await apiFetch(e, "/oauth/mcp/authorize", {
    method: "POST",
    token: ws.ownerToken,
    json: {
      client_id: clientId,
      org_id: ws.org.id,
      employee_id: ws.emp.id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scopes: ["room.read", "room.message.send"],
      decision: "approve",
      ...(extra.resource ? { resource: extra.resource } : {}),
    },
  });
  expect(approveRes.status).toBe(200);
  const { code } = (await approveRes.json()) as { code: string };
  const tokRes = await apiFetch(e, "/oauth/mcp/token", {
    method: "POST",
    json: {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      ...(extra.resource ? { resource: extra.resource } : {}),
    },
  });
  expect(tokRes.status).toBe(200);
  return (await tokRes.json()) as {
    access_token: string;
    refresh_token: string;
    scope: string;
  };
}

function mockCimdFetch(docs: Record<string, Response | (() => Response)>, dnsIp = "203.0.113.10") {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
      return Response.json({
        Answer: url.includes("type=A&") || url.endsWith("type=A") ? [{ type: 1, data: dnsIp }] : [],
      });
    }
    const handler = docs[url];
    if (!handler) {
      return new Response("not found", { status: 404 });
    }
    return typeof handler === "function" ? handler() : handler;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  clearCimdCacheForTests();
});

describe("Wave V11-1: MCP OAuth 2.1, PRM, CIMD, Device Flow, CORS & /j deprecation", () => {
  it("serves path-inserted RFC 9728 PRM matching root (with ?room_id=) and gates behind V7_GATEWAY_ENABLED", async () => {
    const offEnv = withEnv({ V7_GATEWAY_ENABLED: "0" });
    const offRes = await apiFetch(offEnv, "/.well-known/oauth-protected-resource/mcp");
    expect(offRes.status).toBe(404);
    expect(await offRes.json()).toMatchObject({ error: { code: "FEATURE_DISABLED" } });

    const e = withEnv({ V9_ONECLICK_CONNECT_ENABLED: "1" });
    const rootPrm = await apiFetch(e, "/.well-known/oauth-protected-resource");
    const mcpPrm = await apiFetch(e, "/.well-known/oauth-protected-resource/mcp");
    expect(rootPrm.status).toBe(200);
    expect(mcpPrm.status).toBe(200);
    expect(await mcpPrm.json()).toEqual(await rootPrm.json());

    const roomId = `room_${"1".repeat(32)}`;
    const rootRoom = await apiFetch(e, `/.well-known/oauth-protected-resource?room_id=${roomId}`);
    const mcpRoom = await apiFetch(
      e,
      `/.well-known/oauth-protected-resource/mcp?room_id=${roomId}`,
    );
    expect(mcpRoom.status).toBe(200);
    expect(await mcpRoom.json()).toEqual(await rootRoom.json());

    const badRoom = await apiFetch(e, "/.well-known/oauth-protected-resource/mcp?room_id=bad");
    expect(badRoom.status).toBe(400);
  });

  it("advertises revocation_endpoint always and client_id_metadata_document_supported only when flag is on", async () => {
    const asmOff = await apiFetch(
      withEnv({ V11_MCP_2_CIMD_ENABLED: "0" }),
      "/.well-known/oauth-authorization-server",
    );
    expect(asmOff.status).toBe(200);
    const bodyOff = (await asmOff.json()) as Record<string, unknown>;
    expect(bodyOff.revocation_endpoint).toBe(`${API_ORIGIN}/oauth/mcp/revoke`);
    expect(bodyOff.client_id_metadata_document_supported).toBeUndefined();

    const asmOn = await apiFetch(
      withEnv({ V11_MCP_2_CIMD_ENABLED: "1" }),
      "/.well-known/oauth-authorization-server",
    );
    expect(asmOn.status).toBe(200);
    const bodyOn = (await asmOn.json()) as Record<string, unknown>;
    expect(bodyOn.revocation_endpoint).toBe(`${API_ORIGIN}/oauth/mcp/revoke`);
    expect(bodyOn.client_id_metadata_document_supported).toBe(true);
  });

  it("sets WWW-Authenticate on MCP 401s and enforces strict unauth POST /mcp only when V11_MCP_2_CIMD_ENABLED=1", async () => {
    const roomId = `room_${"2".repeat(32)}`;
    const baseEnv = withEnv({
      V9_ONECLICK_CONNECT_ENABLED: "1",
      V11_MCP_2_CIMD_ENABLED: "0",
    });

    // GET /mcp without SSE accept stays 406; PUT stays 405
    expect((await apiFetch(baseEnv, "/mcp")).status).toBe(406);
    expect((await apiFetch(baseEnv, "/mcp", { method: "PUT" })).status).toBe(405);

    // GET /mcp with SSE accept and no token returns 401 + WWW-Authenticate (with room_id)
    const getUnauth = await apiFetch(baseEnv, `/mcp?room_id=${roomId}`, {
      headers: { accept: "text/event-stream" },
    });
    expect(getUnauth.status).toBe(401);
    expect(getUnauth.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${API_ORIGIN}/.well-known/oauth-protected-resource/mcp?room_id=${roomId}"`,
    );

    // OAUTH_REDIRECT_BASE overrides origin (trimmed, no trailing slash)
    const overrideEnv = withEnv({
      OAUTH_REDIRECT_BASE: "  https://public-api.example.test///  ",
      V11_MCP_2_CIMD_ENABLED: "1",
    });
    const unauthStrict = await apiFetch(overrideEnv, "/mcp", {
      method: "POST",
      json: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    expect(unauthStrict.status).toBe(401);
    expect(unauthStrict.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://public-api.example.test/.well-known/oauth-protected-resource/mcp"',
    );
    expect(await unauthStrict.json()).toEqual({
      error: "unauthorized",
      error_description:
        "OAuth 2.1 or Bearer token required. Use ?mode=join_code for legacy room_join.",
    });

    // POST /mcp with invalid token returns 401 JSON-RPC error + WWW-Authenticate
    const fakeToken = ["kmr", "at", "0".repeat(64)].join("_");
    const invalidPost = await apiFetch(baseEnv, "/mcp", {
      method: "POST",
      token: fakeToken,
      json: { jsonrpc: "2.0", id: 7, method: "tools/list", params: {} },
    });
    expect(invalidPost.status).toBe(401);
    expect(invalidPost.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${API_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(await invalidPost.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32001 },
    });

    // V11_MCP_2_CIMD_ENABLED=0 preserves legacy 200 unjoined behavior
    const legacyPost = await apiFetch(baseEnv, "/mcp", {
      method: "POST",
      json: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "room_whoami", arguments: {} },
      },
    });
    expect(legacyPost.status).toBe(200);
    expect(await legacyPost.json()).toMatchObject({
      result: { structuredContent: { joined: false } },
    });

    // V11_MCP_2_CIMD_ENABLED=1 with ?mode=join_code still allows unjoined legacy flow
    const joinModePost = await apiFetch(overrideEnv, "/mcp?mode=join_code", {
      method: "POST",
      json: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "room_whoami", arguments: {} },
      },
    });
    expect(joinModePost.status).toBe(200);
    expect(await joinModePost.json()).toMatchObject({
      result: { structuredContent: { joined: false } },
    });
  });

  it("resolves valid CIMD documents (with FK upsert & caching) and rejects flag-off, mismatch, dot-segments, and SSRF", async () => {
    const ws = await setupWorkspace("CIMD Studio");
    const cimdId = "https://inspector.example.test/oauth/client.json";
    const cimdRedirect = "https://inspector.example.test/callback";
    const fetchSpy = mockCimdFetch({
      [cimdId]: () =>
        Response.json({
          client_id: cimdId,
          client_name: "Inspector\u0000 Client\n",
          redirect_uris: [cimdRedirect],
          grant_types: ["authorization_code", "refresh_token"],
          token_endpoint_auth_method: "none",
        }),
      "https://mismatch.example.test/client.json": () =>
        Response.json({
          client_id: "https://other.example.test/client.json",
          client_name: "Mismatch",
          redirect_uris: [cimdRedirect],
        }),
      "https://wildcard.example.test/client.json": () =>
        Response.json({
          client_id: "https://wildcard.example.test/client.json",
          client_name: "Wildcard",
          redirect_uris: ["https://*.example.test/cb"],
        }),
      "https://secret-auth.example.test/client.json": () =>
        Response.json({
          client_id: "https://secret-auth.example.test/client.json",
          client_name: "Confidential",
          redirect_uris: [cimdRedirect],
          token_endpoint_auth_method: "client_secret_basic",
        }),
      "https://huge.example.test/client.json": () =>
        new Response(JSON.stringify({ pad: "x".repeat(20_000) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const verifier = "m".repeat(48);
    const challenge = await pkceChallenge(verifier);
    const authQuery = (clientId: string, redirectUri = cimdRedirect) =>
      `/oauth/mcp/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString()}`;

    // Flag off rejects HTTPS client_id without fetching
    const offRes = await apiFetch(withEnv({ V11_MCP_2_CIMD_ENABLED: "0" }), authQuery(cimdId));
    expect(offRes.status).toBe(400);
    expect(await offRes.json()).toMatchObject({ error: "invalid_client" });
    expect(fetchSpy).not.toHaveBeenCalled();

    const onEnv = withEnv({ V11_MCP_2_CIMD_ENABLED: "1" });

    // Invalid URLs and private-IP SSRF targets are rejected with invalid_client
    for (const badId of [
      "https://inspector.example.test/",
      "https://inspector.example.test",
      "https://inspector.example.test/a/../client.json",
      "https://inspector.example.test/./client.json",
      "https://user:pass@inspector.example.test/client.json",
      "https://inspector.example.test/client.json#frag",
      `https://inspector.example.test/${"a".repeat(500)}`,
      "https://127.0.0.1/client.json",
      "https://10.0.0.1/client.json",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/client.json",
      "https://[::1]/client.json",
      "https://mismatch.example.test/client.json",
      "https://wildcard.example.test/client.json",
      "https://secret-auth.example.test/client.json",
      "https://huge.example.test/client.json",
    ]) {
      const res = await apiFetch(onEnv, authQuery(badId));
      expect(res.status, `expected 400 for ${badId}`).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_client" });
    }

    // DNS-resolved private IP is also rejected
    vi.restoreAllMocks();
    mockCimdFetch(
      {
        "https://rebind.example.test/client.json": () =>
          Response.json({
            client_id: "https://rebind.example.test/client.json",
            client_name: "Rebind",
            redirect_uris: [cimdRedirect],
          }),
      },
      "10.1.2.3",
    );
    const rebindRes = await apiFetch(onEnv, authQuery("https://rebind.example.test/client.json"));
    expect(rebindRes.status).toBe(400);
    expect(await rebindRes.json()).toMatchObject({ error: "invalid_client" });

    // Valid CIMD flow: GET /authorize -> GET /client-info -> POST /consent -> POST /token (cached after 1st fetch)
    vi.restoreAllMocks();
    const countedSpy = mockCimdFetch({
      [cimdId]: () =>
        Response.json({
          client_id: cimdId,
          client_name: "Inspector\u0007 Client\n",
          redirect_uris: [cimdRedirect],
          grant_types: ["authorization_code", "refresh_token"],
          token_endpoint_auth_method: "none",
        }),
    });

    const getAuth = await apiFetch(onEnv, authQuery(cimdId));
    expect(getAuth.status).toBe(302);

    const clientInfo = await apiFetch(
      onEnv,
      `/oauth/mcp/client-info?${new URLSearchParams({
        client_id: cimdId,
        redirect_uri: cimdRedirect,
      }).toString()}`,
    );
    expect(clientInfo.status).toBe(200);
    expect(await clientInfo.json()).toMatchObject({
      client_id: cimdId,
      client_name: "Inspector Client",
    });

    const pair = await mintOAuthPair(onEnv, ws, cimdId, cimdRedirect, "m");
    expect(pair.access_token).toMatch(/^kmr_at_[0-9a-f]{64}$/);
    expect(pair.refresh_token).toMatch(/^kmr_rt_[0-9a-f]{64}$/);

    // Verify CIMD doc was only fetched once (cached for client-info, consent, and token)
    const cimdDocCalls = countedSpy.mock.calls.filter(([input]) => String(input) === cimdId);
    expect(cimdDocCalls).toHaveLength(1);

    // Verify synthetic mcp_oauth_clients row exists with ~90d expiry
    const storedClient = await env.DB.prepare(
      `SELECT client_name, is_dcr, expires_at FROM mcp_oauth_clients WHERE client_id = ?`,
    )
      .bind(cimdId)
      .first<{ client_name: string; is_dcr: number; expires_at: string }>();
    expect(storedClient?.client_name).toBe("Inspector Client");
    expect(storedClient?.is_dcr).toBe(0);
    const daysUntilExp = (Date.parse(storedClient!.expires_at) - Date.now()) / 86_400_000;
    expect(daysUntilExp).toBeGreaterThan(88);
    expect(daysUntilExp).toBeLessThan(91);
  });

  it("enforces DCR 90d TTL, RFC 8707 resource validation, RFC 7009 revoke, and refresh client_id/reuse revocation", async () => {
    const ws = await setupWorkspace("Security OAuth Studio");
    const e = withEnv({ V9_ONECLICK_CONNECT_ENABLED: "0" });
    const eOneClick = withEnv({ V9_ONECLICK_CONNECT_ENABLED: "1" });

    const dcrRes = await registerClient(e, {
      client_name: "Primary Client",
      redirect_uris: [REDIRECT_URI],
    });
    expect(dcrRes.status).toBe(201);
    const { client_id: clientId } = (await dcrRes.json()) as { client_id: string };
    const dcrRow = await env.DB.prepare(
      `SELECT expires_at FROM mcp_oauth_clients WHERE client_id = ?`,
    )
      .bind(clientId)
      .first<{ expires_at: string }>();
    const dcrDays = (Date.parse(dcrRow!.expires_at) - Date.now()) / 86_400_000;
    expect(dcrDays).toBeGreaterThan(88);
    expect(dcrDays).toBeLessThan(91);

    // RFC 8707 resource validation on GET /authorize, POST /authorize, POST /token
    const verifier = "r".repeat(48);
    const challenge = await pkceChallenge(verifier);
    const badGet = await apiFetch(
      e,
      `/oauth/mcp/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: "https://evil.example/mcp",
      }).toString()}`,
    );
    expect(badGet.status).toBe(400);
    expect(await badGet.json()).toMatchObject({ error: "invalid_target" });

    const queryOffGet = await apiFetch(
      e,
      `/oauth/mcp/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: `${API_ORIGIN}/mcp?room_id=${ws.room.id}`,
      }).toString()}`,
    );
    expect(queryOffGet.status).toBe(400);
    expect(await queryOffGet.json()).toMatchObject({ error: "invalid_target" });

    // Missing matching room_id, arbitrary query param, or mismatched room_id in resource are rejected
    for (const badResource of [
      `${API_ORIGIN}/mcp?room_id=${ws.room.id}`,
      `${API_ORIGIN}/mcp?foo=bar`,
      `${API_ORIGIN}/mcp?room_id=room_bad`,
      `${API_ORIGIN}/mcp?room_id=${ws.room.id}&foo=bar`,
    ]) {
      const badQueryGet = await apiFetch(
        eOneClick,
        `/oauth/mcp/authorize?${new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: badResource,
        }).toString()}`,
      );
      expect(badQueryGet.status, `expected 400 for ${badResource}`).toBe(400);
      expect(await badQueryGet.json()).toMatchObject({ error: "invalid_target" });
    }

    const otherRoom = await ws.store.createRoom(ws.org.id, {
      name: "Other Room",
      departmentId: null,
    });
    const roomChallenge = await pkceChallenge("q".repeat(48));
    const mismatchedRoomResource = await apiFetch(
      eOneClick,
      `/oauth/mcp/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: roomChallenge,
        code_challenge_method: "S256",
        room_id: ws.room.id,
        resource: `${API_ORIGIN}/mcp?room_id=${otherRoom.id}`,
      }).toString()}`,
    );
    expect(mismatchedRoomResource.status).toBe(400);
    expect(await mismatchedRoomResource.json()).toMatchObject({ error: "invalid_target" });

    const queryOnGet = await apiFetch(
      eOneClick,
      `/oauth/mcp/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: roomChallenge,
        code_challenge_method: "S256",
        room_id: ws.room.id,
        resource: `${API_ORIGIN}/mcp?room_id=${ws.room.id}`,
      }).toString()}`,
    );
    expect(queryOnGet.status).toBe(302);

    const badPost = await apiFetch(e, "/oauth/mcp/authorize", {
      method: "POST",
      token: ws.ownerToken,
      json: {
        client_id: clientId,
        org_id: ws.org.id,
        employee_id: ws.emp.id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: `${API_ORIGIN}/other`,
      },
    });
    expect(badPost.status).toBe(400);
    expect(await badPost.json()).toMatchObject({ error: "invalid_target" });

    const badTok = await apiFetch(e, "/oauth/mcp/token", {
      method: "POST",
      json: {
        grant_type: "refresh_token",
        refresh_token: ["kmr", "rt", "a".repeat(64)].join("_"),
        resource: "https://evil.example/",
      },
    });
    expect(badTok.status).toBe(400);
    expect(await badTok.json()).toMatchObject({ error: "invalid_target" });

    // Valid trailing-slash resource passes POST /authorize & POST /token
    const pair1 = await mintOAuthPair(e, ws, clientId, REDIRECT_URI, "r", {
      resource: `${API_ORIGIN}/mcp/`,
    });

    // RFC 7009 revoke: unknown token returns 200 {}
    const unknownRevoke = await apiFetch(e, "/oauth/mcp/revoke", {
      method: "POST",
      form: { token: ["kmr", "at", "f".repeat(64)].join("_") },
    });
    expect(unknownRevoke.status).toBe(200);
    expect(await unknownRevoke.json()).toEqual({});

    // Wrong client_id on revoke does NOT revoke the token (still 200 {})
    const wrongClientRevoke = await apiFetch(e, "/oauth/mcp/revoke", {
      method: "POST",
      json: { token: pair1.access_token, client_id: "cli_v2_wrong" },
    });
    expect(wrongClientRevoke.status).toBe(200);
    expect((await apiFetch(e, "/v1/me", { token: pair1.access_token })).status).toBe(200);

    // Revoking kmr_at_ revokes both access token and linked refresh token
    const revokeAt = await apiFetch(e, "/oauth/mcp/revoke", {
      method: "POST",
      form: { token: pair1.access_token, client_id: clientId },
    });
    expect(revokeAt.status).toBe(200);
    expect(await revokeAt.json()).toEqual({});
    expect((await apiFetch(e, "/v1/me", { token: pair1.access_token })).status).toBe(401);
    const rtAfterAtRevoke = await apiFetch(e, "/oauth/mcp/token", {
      method: "POST",
      json: {
        grant_type: "refresh_token",
        refresh_token: pair1.refresh_token,
        client_id: clientId,
      },
    });
    expect(rtAfterAtRevoke.status).toBe(400);

    // Revoking kmr_rt_ revokes refresh token and its access token
    const pair2 = await mintOAuthPair(e, ws, clientId, REDIRECT_URI, "s", {
      resource: `${API_ORIGIN}/`,
    });
    const revokeRt = await apiFetch(e, "/oauth/mcp/revoke", {
      method: "POST",
      json: { token: pair2.refresh_token, client_id: clientId },
    });
    expect(revokeRt.status).toBe(200);
    expect((await apiFetch(e, "/v1/me", { token: pair2.access_token })).status).toBe(401);

    // Refresh token client_id mismatch rejected with 400 invalid_grant without revoking
    const pair3 = await mintOAuthPair(e, ws, clientId, REDIRECT_URI, "t");
    const mismatchRt = await apiFetch(e, "/oauth/mcp/token", {
      method: "POST",
      json: {
        grant_type: "refresh_token",
        refresh_token: pair3.refresh_token,
        client_id: "cli_v2_other",
      },
    });
    expect(mismatchRt.status).toBe(400);
    expect(await mismatchRt.json()).toMatchObject({ error: "invalid_grant" });
    expect((await apiFetch(e, "/v1/me", { token: pair3.access_token })).status).toBe(200);

    // Rotate pair3 -> pair4, also mint an independent grant pairOther to prove family scoping
    const pairOther = await mintOAuthPair(e, ws, clientId, REDIRECT_URI, "u");
    const rotRes = await apiFetch(e, "/oauth/mcp/token", {
      method: "POST",
      json: {
        grant_type: "refresh_token",
        refresh_token: pair3.refresh_token,
        client_id: clientId,
      },
    });
    expect(rotRes.status).toBe(200);
    const pair4 = (await rotRes.json()) as { access_token: string; refresh_token: string };
    expect((await apiFetch(e, "/v1/me", { token: pair4.access_token })).status).toBe(200);

    // Replay old pair3.refresh_token -> 400 invalid_grant AND revokes pair4 (same grant family), not pairOther
    const replayRes = await apiFetch(e, "/oauth/mcp/token", {
      method: "POST",
      json: {
        grant_type: "refresh_token",
        refresh_token: pair3.refresh_token,
        client_id: clientId,
      },
    });
    expect(replayRes.status).toBe(400);
    expect(await replayRes.json()).toMatchObject({ error: "invalid_grant" });

    expect((await apiFetch(e, "/v1/me", { token: pair4.access_token })).status).toBe(401);
    const pair4RtRes = await apiFetch(e, "/oauth/mcp/token", {
      method: "POST",
      json: {
        grant_type: "refresh_token",
        refresh_token: pair4.refresh_token,
        client_id: clientId,
      },
    });
    expect(pair4RtRes.status).toBe(400);
    expect((await apiFetch(e, "/v1/me", { token: pairOther.access_token })).status).toBe(200);
  });

  it("hardens Device Flow (headless DCR, room_id, cookie+CSRF, auto_create, abuse lock, IP rate limit) and /j/:token deprecation", async () => {
    const ws = await setupWorkspace("Device Flow Studio");
    const e = withEnv({
      V9_ONECLICK_CONNECT_ENABLED: "1",
      W1_SECURITY_HARDENING_ENABLED: "1",
    });

    // DCR with redirect_uris: [] rejected without explicit device_code-only grant_types
    const emptyNoGrant = await registerClient(e, {
      client_name: "Bad Empty",
      redirect_uris: [],
    });
    expect(emptyNoGrant.status).toBe(400);
    expect(await emptyNoGrant.json()).toMatchObject({ error: "invalid_redirect_uri" });

    // DCR with redirect_uris: [] allowed for device_code-only grant_types
    const headlessDcr = await registerClient(e, {
      client_name: "Headless CLI",
      grant_types: [DEVICE_GRANT],
      redirect_uris: [],
    });
    expect(headlessDcr.status).toBe(201);
    const { client_id: headlessId } = (await headlessDcr.json()) as {
      client_id: string;
      redirect_uris: string[];
    };

    // POST /oauth/mcp/device stores room_id when V9_ONECLICK_CONNECT_ENABLED=1
    const devRes = await apiFetch(e, "/oauth/mcp/device", {
      method: "POST",
      json: { client_id: headlessId, room_id: ws.room.id, scope: "room.read" },
    });
    expect(devRes.status).toBe(200);
    const dev = (await devRes.json()) as {
      device_code: string;
      user_code: string;
      room_id?: string;
    };
    expect(dev.room_id).toBe(ws.room.id);

    // Seed cookie session + CSRF token
    const rawSession = ["sess", "e".repeat(48)].join("_");
    const rawCsrf = ["csrf", "f".repeat(48)].join("_");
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
      await env.DB.prepare(`DELETE FROM w7_org_abuse_locks WHERE org_id = ?`).bind(ws.org.id).run();
    });

    const cookieHeader = `__Host-kumiro_session=${rawSession}; __Host-kumiro_csrf=${rawCsrf}`;

    // Cookie without CSRF header -> 403 CSRF_INVALID
    const noCsrf = await apiFetch(e, "/oauth/mcp/device/approve", {
      method: "POST",
      headers: { cookie: cookieHeader },
      json: { user_code: dev.user_code, org_id: ws.org.id, employee_id: "auto" },
    });
    expect(noCsrf.status).toBe(403);
    expect(await noCsrf.json()).toMatchObject({ code: "CSRF_INVALID" });

    // Org abuse lock blocks approval
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at)
       VALUES (?, 1, 'test', 'system', ?)
       ON CONFLICT(org_id) DO UPDATE SET locked = 1`,
    )
      .bind(ws.org.id, new Date().toISOString())
      .run();
    const lockedRes = await apiFetch(e, "/oauth/mcp/device/approve", {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": rawCsrf, origin: WEB_ORIGIN },
      json: {
        user_code: dev.user_code,
        org_id: ws.org.id,
        employee_id: "auto",
        room_id: ws.room.id,
      },
    });
    expect(lockedRes.status).toBe(403);
    expect(await lockedRes.json()).toMatchObject({ code: "ORG_ABUSE_LOCKED" });
    await env.DB.prepare(`DELETE FROM w7_org_abuse_locks WHERE org_id = ?`).bind(ws.org.id).run();

    // GET /oauth/mcp/device/info requires human auth, respects oneClick flag, and reveals target room
    expect(
      (await apiFetch(e, `/oauth/mcp/device/info?user_code=${encodeURIComponent(dev.user_code)}`))
        .status,
    ).toBe(401);
    const infoFlagOff = await apiFetch(
      withEnv({ V9_ONECLICK_CONNECT_ENABLED: "0", W1_SECURITY_HARDENING_ENABLED: "1" }),
      `/oauth/mcp/device/info?user_code=${encodeURIComponent(dev.user_code)}`,
      { headers: { cookie: cookieHeader } },
    );
    expect(infoFlagOff.status).toBe(403);
    const infoUnknown = await apiFetch(e, "/oauth/mcp/device/info?user_code=ZZZZ-9999", {
      headers: { cookie: cookieHeader },
    });
    expect(infoUnknown.status).toBe(404);
    const infoCookieRes = await apiFetch(
      e,
      `/oauth/mcp/device/info?user_code=${encodeURIComponent(dev.user_code)}`,
      { headers: { cookie: cookieHeader } },
    );
    expect(infoCookieRes.status).toBe(200);
    expect(await infoCookieRes.json()).toEqual({
      client_id: headlessId,
      client_name: "Headless CLI",
      scopes: ["room.read"],
      target_room_id: ws.room.id,
      target_room_name: "Device Flow Studio Room",
      expires_at: expect.any(String),
    });
    const infoBearerRes = await apiFetch(
      e,
      `/oauth/mcp/device/info?user_code=${encodeURIComponent(dev.user_code)}`,
      { token: ws.ownerToken },
    );
    expect(infoBearerRes.status).toBe(200);
    expect(await infoBearerRes.json()).toMatchObject({
      client_id: headlessId,
      target_room_id: ws.room.id,
      target_room_name: "Device Flow Studio Room",
    });

    // Device approve rejects omitted or mismatched room_id and flag-off when target_room_id is set
    const omitRoomRes = await apiFetch(e, "/oauth/mcp/device/approve", {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": rawCsrf, origin: WEB_ORIGIN },
      json: { user_code: dev.user_code, org_id: ws.org.id, employee_id: "auto" },
    });
    expect(omitRoomRes.status).toBe(400);
    expect(await omitRoomRes.json()).toMatchObject({ error: "invalid_request" });

    const wrongRoomRes = await apiFetch(e, "/oauth/mcp/device/approve", {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": rawCsrf, origin: WEB_ORIGIN },
      json: {
        user_code: dev.user_code,
        org_id: ws.org.id,
        employee_id: "auto",
        room_id: `room_${"f".repeat(32)}`,
      },
    });
    expect(wrongRoomRes.status).toBe(400);
    expect(await wrongRoomRes.json()).toMatchObject({ error: "invalid_request" });

    const approveFlagOff = await apiFetch(
      withEnv({ V9_ONECLICK_CONNECT_ENABLED: "0", W1_SECURITY_HARDENING_ENABLED: "1" }),
      "/oauth/mcp/device/approve",
      {
        method: "POST",
        headers: { cookie: cookieHeader, "x-csrf-token": rawCsrf, origin: WEB_ORIGIN },
        json: {
          user_code: dev.user_code,
          org_id: ws.org.id,
          employee_id: ws.emp.id,
          room_id: ws.room.id,
        },
      },
    );
    expect(approveFlagOff.status).toBe(403);

    // Valid cookie + CSRF + employee_id: "auto" + matching room_id provisions employee and joins bound room
    const approvedRes = await apiFetch(e, "/oauth/mcp/device/approve", {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": rawCsrf, origin: WEB_ORIGIN },
      json: {
        user_code: dev.user_code,
        org_id: ws.org.id,
        employee_id: "auto",
        room_id: ws.room.id,
      },
    });
    expect(approvedRes.status).toBe(200);
    const approved = (await approvedRes.json()) as {
      ok: boolean;
      employee_id: string;
      auto_created_employee: boolean;
      joined_room_id: string;
    };
    expect(approved.ok).toBe(true);
    expect(approved.employee_id).toMatch(/^emp_/);
    expect(approved.auto_created_employee).toBe(true);
    expect(approved.joined_room_id).toBe(ws.room.id);

    // Token exchange returns room_id
    const devTokRes = await apiFetch(e, "/oauth/mcp/token", {
      method: "POST",
      json: { grant_type: DEVICE_GRANT, client_id: headlessId, device_code: dev.device_code },
    });
    expect(devTokRes.status).toBe(200);
    expect(await devTokRes.json()).toMatchObject({
      room_id: ws.room.id,
      token_type: "Bearer",
    });

    // IP rate limit on POST /oauth/mcp/device (20/min -> 21st returns 429)
    const testIp = "198.51.100.77";
    for (let i = 0; i < 20; i += 1) {
      const r = await apiFetch(e, "/oauth/mcp/device", {
        method: "POST",
        headers: { "cf-connecting-ip": testIp },
        json: { client_id: headlessId },
      });
      expect(r.status).toBe(200);
    }
    const throttled = await apiFetch(e, "/oauth/mcp/device", {
      method: "POST",
      headers: { "cf-connecting-ip": testIp },
      json: { client_id: headlessId },
    });
    expect(throttled.status).toBe(429);
    expect(await throttled.json()).toMatchObject({ error: "too_many_requests" });

    // POST /j/:token: Deprecation header when flag off, 410 when V11_KNOCK_PAIR_ENABLED=1
    const joinIssued = await ws.orgDo.issueJoinCode({
      orgId: ws.org.id,
      actorType: "human",
      actorId: ws.org.createdByUserId,
      employeeId: ws.emp.id,
      scopes: ["room.read"],
      ttlSeconds: 300,
    });
    expect(joinIssued.decision).toBe("ALLOW");
    const joinDep = await apiFetch(
      withEnv({ V11_KNOCK_PAIR_ENABLED: "0" }),
      `/j/${joinIssued.code!}`,
      { method: "POST" },
    );
    expect(joinDep.status).toBe(200);
    expect(joinDep.headers.get("deprecation")).toBe("true");

    const joinGone = await apiFetch(
      withEnv({ V11_KNOCK_PAIR_ENABLED: "1" }),
      `/j/${"9".repeat(64)}`,
      { method: "POST" },
    );
    expect(joinGone.status).toBe(410);
    expect(await joinGone.json()).toEqual({
      error: {
        code: "DEPRECATED_ENDPOINT",
        message: "Path-embedded join tokens are disabled. Use POST /join with a JSON body.",
        request_id: expect.any(String),
      },
    });
  });

  it("enforces CORS rules for discovery, /mcp, OAuth endpoints, and protected routes", async () => {
    const inspector = "https://inspector.example";
    const loopback = "http://127.0.0.1:6274";
    const plainHttp = "http://inspector.example";
    const evil = "https://evil.example";
    const offEnv = withEnv({ V11_MCP_2_CIMD_ENABLED: "0" });
    const onEnv = withEnv({ V11_MCP_2_CIMD_ENABLED: "1" });

    // Public discovery allows https:// and loopback without credentials, rejects http:// non-loopback
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
      "/.well-known/agent-card.json",
      "/v1/openapi.json",
      "/v1/openapi-gpt.json",
      "/skill.md",
      "/llms.txt",
    ]) {
      const opt = await apiFetch(offEnv, path, { method: "OPTIONS", origin: inspector });
      expect(opt.status, `OPTIONS ${path}`).toBe(204);
      expect(opt.headers.get("access-control-allow-origin")).toBe(inspector);
      expect(opt.headers.get("access-control-allow-credentials")).toBeNull();
      expect(opt.headers.get("access-control-expose-headers")).toContain("www-authenticate");
      expect(opt.headers.get("access-control-allow-headers")).toContain("x-mcp-subscription-id");

      const lbOpt = await apiFetch(offEnv, path, { method: "OPTIONS", origin: loopback });
      expect(lbOpt.status, `OPTIONS loopback ${path}`).toBe(204);
      expect(lbOpt.headers.get("access-control-allow-origin")).toBe(loopback);
      expect(lbOpt.headers.get("access-control-allow-credentials")).toBeNull();

      const httpOpt = await apiFetch(offEnv, path, { method: "OPTIONS", origin: plainHttp });
      expect(httpOpt.status, `OPTIONS plain http ${path}`).toBe(403);
    }

    // /mcp and public OAuth endpoints: rejected when flag=0, allowed without credentials when flag=1
    for (const path of [
      "/mcp",
      "/oauth/mcp/register",
      "/oauth/mcp/token",
      "/oauth/mcp/device",
      "/oauth/mcp/revoke",
    ]) {
      const offOpt = await apiFetch(offEnv, path, { method: "OPTIONS", origin: inspector });
      expect(offOpt.status, `flag off OPTIONS ${path}`).toBe(403);

      const onOpt = await apiFetch(onEnv, path, { method: "OPTIONS", origin: inspector });
      expect(onOpt.status, `flag on OPTIONS ${path}`).toBe(204);
      expect(onOpt.headers.get("access-control-allow-origin")).toBe(inspector);
      expect(onOpt.headers.get("access-control-allow-credentials")).toBeNull();

      const httpOpt = await apiFetch(onEnv, path, { method: "OPTIONS", origin: plainHttp });
      expect(httpOpt.status, `flag on http OPTIONS ${path}`).toBe(403);
    }

    // Unauth POST /mcp with flag=1 exposes www-authenticate with CORS header on 401
    const unauthCors = await apiFetch(onEnv, "/mcp", {
      method: "POST",
      origin: inspector,
      json: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    });
    expect(unauthCors.status).toBe(401);
    expect(unauthCors.headers.get("access-control-allow-origin")).toBe(inspector);
    expect(unauthCors.headers.get("access-control-allow-credentials")).toBeNull();
    expect(unauthCors.headers.get("access-control-expose-headers")).toContain("www-authenticate");
    expect(unauthCors.headers.get("www-authenticate")).toContain(
      "/.well-known/oauth-protected-resource/mcp",
    );

    // Protected paths continue to reject evil.example even when V11_MCP_2_CIMD_ENABLED=1
    for (const path of [
      "/orgs/org_00000000000000000000000000000000/rooms",
      "/v1/public/replays/demo",
      "/public/waitlist",
      "/admin/orgs",
      "/oauth/mcp/consent",
      "/oauth/mcp/device/approve",
      "/oauth/mcp/device/info",
    ]) {
      const res = await apiFetch(onEnv, path, { method: "OPTIONS", origin: evil });
      expect(res.status, `protected ${path}`).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }

    // /oauth/mcp/device/info stays restricted to configuredOrigin (rejects arbitrary https, allows WEB_ORIGIN)
    expect(
      (await apiFetch(onEnv, "/oauth/mcp/device/info", { method: "OPTIONS", origin: inspector }))
        .status,
    ).toBe(403);
    const deviceInfoWebOpt = await apiFetch(onEnv, "/oauth/mcp/device/info", {
      method: "OPTIONS",
      origin: WEB_ORIGIN,
    });
    expect(deviceInfoWebOpt.status).toBe(204);
    expect(deviceInfoWebOpt.headers.get("cache-control")).toBe("no-store");
    expect(deviceInfoWebOpt.headers.get("access-control-allow-origin")).toBe(WEB_ORIGIN);
    const varyHeader = (deviceInfoWebOpt.headers.get("vary") ?? "").toLowerCase();
    expect(varyHeader).toContain("origin");
    expect(varyHeader).toContain("access-control-request-method");
    expect(varyHeader).toContain("access-control-request-headers");

    // IPv6 loopback http://[::1] is allowed for public discovery / open CIMD CORS
    const ipv6Loopback = "http://[::1]:6274";
    const ipv6Opt = await apiFetch(onEnv, "/mcp", { method: "OPTIONS", origin: ipv6Loopback });
    expect(ipv6Opt.status).toBe(204);
    expect(ipv6Opt.headers.get("access-control-allow-origin")).toBe(ipv6Loopback);
    expect(ipv6Opt.headers.get("cache-control")).toBe("no-store");
  });

  it("hardens CIMD egress (fail-closed DoH, same-origin, port, content-type, rebind), throttling, negative cache, D1 write skipping, and cleanup", async () => {
    const ws = await setupWorkspace("CIMD Hardening Studio");
    const onEnv = withEnv({ V11_MCP_2_CIMD_ENABLED: "1" });
    const cimdRedirect = "https://client.example.test/cb";
    const challenge = await pkceChallenge("h".repeat(48));
    const authUrl = (clientId: string) =>
      `/oauth/mcp/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: cimdRedirect,
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString()}`;

    const spy = mockCimdFetch({
      [`${API_ORIGIN}/oauth/client.json`]: () =>
        Response.json({
          client_id: `${API_ORIGIN}/oauth/client.json`,
          client_name: "Self",
          redirect_uris: [cimdRedirect],
        }),
      "https://port.example.test:8443/client.json": () =>
        Response.json({
          client_id: "https://port.example.test:8443/client.json",
          client_name: "Port",
          redirect_uris: [cimdRedirect],
        }),
      "https://html.example.test/client.json": () =>
        new Response(
          JSON.stringify({
            client_id: "https://html.example.test/client.json",
            client_name: "Html",
            redirect_uris: [cimdRedirect],
          }),
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        ),
    });

    // Same-origin and non-default port rejected without outbound fetch
    expect((await apiFetch(onEnv, authUrl(`${API_ORIGIN}/oauth/client.json`))).status).toBe(400);
    expect(
      (await apiFetch(onEnv, authUrl("https://port.example.test:8443/client.json"))).status,
    ).toBe(400);
    expect(spy).not.toHaveBeenCalled();

    // Non-JSON content-type rejected AND negative-cached for 30s (no second fetch)
    const htmlId = "https://html.example.test/client.json";
    expect((await apiFetch(onEnv, authUrl(htmlId))).status).toBe(400);
    const htmlCallsAfterFirst = spy.mock.calls.filter(([input]) => String(input) === htmlId).length;
    expect(htmlCallsAfterFirst).toBe(1);
    expect((await apiFetch(onEnv, authUrl(htmlId))).status).toBe(400);
    expect(spy.mock.calls.filter(([input]) => String(input) === htmlId).length).toBe(1);

    // Unauthenticated POST /authorize and invalid-grant POST /token do NOT trigger outbound CIMD fetch
    spy.mockClear();
    const fakeHum = ["hum", "1".repeat(64)].join("_");
    const unauthPost = await apiFetch(onEnv, "/oauth/mcp/authorize", {
      method: "POST",
      token: fakeHum,
      json: {
        client_id: "https://never-fetched-auth.example.test/client.json",
        org_id: ws.org.id,
        employee_id: ws.emp.id,
        redirect_uri: cimdRedirect,
        code_challenge: challenge,
        code_challenge_method: "S256",
      },
    });
    expect(unauthPost.status).toBe(401);
    expect(spy).not.toHaveBeenCalled();

    const badCodeTok = await apiFetch(onEnv, "/oauth/mcp/token", {
      method: "POST",
      json: {
        grant_type: "authorization_code",
        client_id: "https://never-fetched-tok.example.test/client.json",
        code: ["kmr", "code", "2".repeat(48)].join("_"),
        redirect_uri: cimdRedirect,
        code_verifier: "h".repeat(48),
      },
    });
    expect(badCodeTok.status).toBe(400);
    expect(await badCodeTok.json()).toMatchObject({ error: "invalid_grant" });
    expect(spy).not.toHaveBeenCalled();

    const badDevTok = await apiFetch(onEnv, "/oauth/mcp/token", {
      method: "POST",
      json: {
        grant_type: DEVICE_GRANT,
        client_id: "https://never-fetched-dev.example.test/client.json",
        device_code: ["kmr", "dev", "3".repeat(48)].join("_"),
      },
    });
    expect(badDevTok.status).toBe(400);
    expect(await badDevTok.json()).toMatchObject({ error: "invalid_grant" });
    expect(spy).not.toHaveBeenCalled();

    // Fail-closed DoH when Answer is empty
    vi.restoreAllMocks();
    clearCimdCacheForTests();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        return Response.json({ Answer: [] });
      }
      throw new Error("metadata fetch must not execute when DoH has no answers");
    });
    expect((await apiFetch(onEnv, authUrl("https://nodns.example.test/client.json"))).status).toBe(
      400,
    );

    // DNS rebind between initial pin and pre-send check is blocked before metadata fetch
    vi.restoreAllMocks();
    clearCimdCacheForTests();
    let aQueryCount = 0;
    const rebindSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        if (url.endsWith("type=A")) {
          aQueryCount += 1;
          return Response.json({
            Answer: [{ type: 1, data: aQueryCount === 1 ? "203.0.113.10" : "10.0.0.2" }],
          });
        }
        return Response.json({ Answer: [] });
      }
      throw new Error("metadata fetch must not execute after DNS rebind");
    });
    expect(
      (await apiFetch(onEnv, authUrl("https://rebind2.example.test/client.json"))).status,
    ).toBe(400);
    expect(aQueryCount).toBe(2);
    expect(
      rebindSpy.mock.calls.filter(([input]) =>
        String(input).includes("rebind2.example.test/client"),
      ),
    ).toHaveLength(0);

    // Cache hit skips D1 upsert, and cache warmed via /client-info (persist: false) still persists before grant insert
    vi.restoreAllMocks();
    clearCimdCacheForTests();
    const warmId = "https://warm-cache.example.test/client.json";
    const warmSpy = mockCimdFetch({
      [warmId]: () =>
        Response.json({
          client_id: warmId,
          client_name: "Warm Client",
          redirect_uris: [cimdRedirect],
        }),
    });
    const infoRes = await apiFetch(
      onEnv,
      `/oauth/mcp/client-info?${new URLSearchParams({
        client_id: warmId,
        redirect_uri: cimdRedirect,
      }).toString()}`,
    );
    expect(infoRes.status).toBe(200);
    expect(
      await env.DB.prepare(`SELECT client_id FROM mcp_oauth_clients WHERE client_id = ?`)
        .bind(warmId)
        .first(),
    ).toBeNull();

    expect((await apiFetch(onEnv, authUrl(warmId))).status).toBe(302);
    expect(warmSpy.mock.calls.filter(([input]) => String(input) === warmId)).toHaveLength(1);
    const sentinelExp = "2099-01-01T00:00:00.000Z";
    await env.DB.prepare(`UPDATE mcp_oauth_clients SET expires_at = ? WHERE client_id = ?`)
      .bind(sentinelExp, warmId)
      .run();
    const auth2 = await apiFetch(
      onEnv,
      `/oauth/mcp/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: warmId,
        redirect_uri: cimdRedirect,
        code_challenge: await pkceChallenge("z".repeat(48)),
        code_challenge_method: "S256",
      }).toString()}`,
    );
    expect(auth2.status).toBe(302);
    const afterHit = await env.DB.prepare(
      `SELECT expires_at FROM mcp_oauth_clients WHERE client_id = ?`,
    )
      .bind(warmId)
      .first<{ expires_at: string }>();
    expect(afterHit?.expires_at).toBe(sentinelExp);

    // purgeExpiredMcpOAuthClients removes expired DCR & CIMD rows, preserving static non-HTTPS clients
    const pastIso = "2020-01-01T00:00:00.000Z";
    const futureIso = "2099-01-01T00:00:00.000Z";
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT OR REPLACE INTO mcp_oauth_clients (client_id, client_name, is_dcr, expires_at, created_at)
         VALUES ('cli_v2_expired_dcr', 'Exp DCR', 1, ?, ?)`,
      ).bind(pastIso, nowIso),
      env.DB.prepare(
        `INSERT OR REPLACE INTO mcp_oauth_clients (client_id, client_name, is_dcr, expires_at, created_at)
         VALUES ('https://expired-cimd.example.test/c.json', 'Exp CIMD', 0, ?, ?)`,
      ).bind(pastIso, nowIso),
      env.DB.prepare(
        `INSERT OR REPLACE INTO mcp_oauth_clients (client_id, client_name, is_dcr, expires_at, created_at)
         VALUES ('static_keep_client', 'Static Keep', 0, ?, ?)`,
      ).bind(pastIso, nowIso),
      env.DB.prepare(
        `INSERT OR REPLACE INTO mcp_oauth_clients (client_id, client_name, is_dcr, expires_at, created_at)
         VALUES ('https://fresh-cimd.example.test/c.json', 'Fresh CIMD', 0, ?, ?)`,
      ).bind(futureIso, nowIso),
    ]);
    const purged = await purgeExpiredMcpOAuthClients(onEnv);
    expect(purged).toBeGreaterThanOrEqual(2);
    expect(
      await env.DB.prepare(
        `SELECT 1 FROM mcp_oauth_clients WHERE client_id = 'cli_v2_expired_dcr'`,
      ).first(),
    ).toBeNull();
    expect(
      await env.DB.prepare(
        `SELECT 1 FROM mcp_oauth_clients WHERE client_id = 'https://expired-cimd.example.test/c.json'`,
      ).first(),
    ).toBeNull();
    expect(
      await env.DB.prepare(
        `SELECT 1 FROM mcp_oauth_clients WHERE client_id = 'static_keep_client'`,
      ).first(),
    ).not.toBeNull();
    expect(
      await env.DB.prepare(
        `SELECT 1 FROM mcp_oauth_clients WHERE client_id = 'https://fresh-cimd.example.test/c.json'`,
      ).first(),
    ).not.toBeNull();

    // Per-IP CIMD rate limit (60/min/IP -> 61st returns 429)
    vi.restoreAllMocks();
    clearCimdCacheForTests();
    mockCimdFetch({});
    const cimdIp = "198.51.100.91";
    for (let i = 0; i < 60; i += 1) {
      const r = await apiFetch(onEnv, authUrl(`https://rl-${i}.example.test/client.json`), {
        headers: { "cf-connecting-ip": cimdIp },
      });
      expect(r.status).toBe(400);
    }
    const rlBlocked = await apiFetch(onEnv, authUrl("https://rl-60.example.test/client.json"), {
      headers: { "cf-connecting-ip": cimdIp },
    });
    expect(rlBlocked.status).toBe(429);

    // Deployed ENV defaults missing cf-connecting-ip to "unknown" on /revoke (30/min)
    const deployedEnv = withEnv({ ENV: "staging" });
    const fakeTok = ["kmr", "at", "b".repeat(64)].join("_");
    for (let i = 0; i < 30; i += 1) {
      const r = await apiFetch(deployedEnv, "/oauth/mcp/revoke", {
        method: "POST",
        json: { token: fakeTok },
      });
      expect(r.status).toBe(200);
    }
    const revBlocked = await apiFetch(deployedEnv, "/oauth/mcp/revoke", {
      method: "POST",
      json: { token: fakeTok },
    });
    expect(revBlocked.status).toBe(429);
  });

  it("enforces atomic refresh rotation, refresh client_id, revoke contract, grant_types, OAUTH_REDIRECT_BASE parity, and modern MCP 401", async () => {
    const ws = await setupWorkspace("M0A Contract Studio");
    const cimdEnv = withEnv({
      V11_MCP_2_CIMD_ENABLED: "1",
      V9_ONECLICK_CONNECT_ENABLED: "1",
    });

    // DCR allows [device_code, refresh_token] with empty redirect_uris and rejects /authorize
    const devRefreshDcr = await registerClient(cimdEnv, {
      client_name: "Device Refresh CLI",
      grant_types: [DEVICE_GRANT, "refresh_token"],
      redirect_uris: [],
    });
    expect(devRefreshDcr.status).toBe(201);
    const { client_id: devRefreshId } = (await devRefreshDcr.json()) as { client_id: string };
    const authRejected = await apiFetch(
      cimdEnv,
      `/oauth/mcp/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: devRefreshId,
        redirect_uri: REDIRECT_URI,
        code_challenge: await pkceChallenge("d".repeat(48)),
        code_challenge_method: "S256",
      }).toString()}`,
    );
    expect(authRejected.status).toBe(400);
    expect(await authRejected.json()).toMatchObject({ error: "unauthorized_client" });

    // POST /oauth/mcp/device rejects invalid resource and duplicate room_id form param
    const badDevRes = await apiFetch(cimdEnv, "/oauth/mcp/device", {
      method: "POST",
      json: { client_id: devRefreshId, resource: "https://evil.example/mcp" },
    });
    expect(badDevRes.status).toBe(400);
    expect(await badDevRes.json()).toMatchObject({ error: "invalid_target" });

    const dupRoomDev = await worker.fetch(
      new Request(`${API_ORIGIN}/oauth/mcp/device`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `client_id=${encodeURIComponent(devRefreshId)}&room_id=${ws.room.id}&room_id=${ws.room.id}`,
      }),
      cimdEnv,
      ctx,
    );
    expect(dupRoomDev.status).toBe(400);
    expect(await dupRoomDev.json()).toMatchObject({ error: "invalid_request" });

    // Auth-code-only client is rejected on /device and receives NO refresh_token
    const authOnlyDcr = await registerClient(cimdEnv, {
      client_name: "No Refresh Client",
      grant_types: ["authorization_code"],
      redirect_uris: [REDIRECT_URI],
    });
    expect(authOnlyDcr.status).toBe(201);
    const { client_id: authOnlyId } = (await authOnlyDcr.json()) as { client_id: string };
    const devRejected = await apiFetch(cimdEnv, "/oauth/mcp/device", {
      method: "POST",
      json: { client_id: authOnlyId },
    });
    expect(devRejected.status).toBe(400);
    expect(await devRejected.json()).toMatchObject({ error: "unauthorized_client" });

    const noRefPair = await mintOAuthPair(cimdEnv, ws, authOnlyId, REDIRECT_URI, "n");
    expect(noRefPair.access_token).toMatch(/^kmr_at_/);
    expect(noRefPair.refresh_token).toBeUndefined();

    // Standard DCR client with refresh_token
    const stdDcr = await registerClient(cimdEnv, {
      client_name: "Std Client",
      redirect_uris: [REDIRECT_URI],
    });
    expect(stdDcr.status).toBe(201);
    const { client_id: stdId } = (await stdDcr.json()) as { client_id: string };

    const pair = await mintOAuthPair(cimdEnv, ws, stdId, REDIRECT_URI, "p");

    // Non-string JSON client_id -> 400 invalid_request
    for (const badClientId of [null, 123, { a: 1 }]) {
      const r = await apiFetch(cimdEnv, "/oauth/mcp/token", {
        method: "POST",
        json: {
          grant_type: "refresh_token",
          refresh_token: pair.refresh_token,
          client_id: badClientId,
        },
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ error: "invalid_request" });
    }

    // Missing client_id on refresh_token rejected when V11_MCP_2_CIMD_ENABLED=1
    const missingCid = await apiFetch(cimdEnv, "/oauth/mcp/token", {
      method: "POST",
      json: { grant_type: "refresh_token", refresh_token: pair.refresh_token },
    });
    expect(missingCid.status).toBe(400);
    expect(await missingCid.json()).toMatchObject({ error: "invalid_grant" });

    // Mismatched resource room_id rejected on refresh_token
    const badRefResource = await apiFetch(cimdEnv, "/oauth/mcp/token", {
      method: "POST",
      json: {
        grant_type: "refresh_token",
        refresh_token: pair.refresh_token,
        client_id: stdId,
        resource: `${API_ORIGIN}/mcp?room_id=${ws.room.id}`,
      },
    });
    expect(badRefResource.status).toBe(400);
    expect(await badRefResource.json()).toMatchObject({ error: "invalid_target" });

    // Concurrent refresh rotation: exactly one succeeds (200), loser fails (400) and revokes family
    const [r1, r2] = await Promise.all([
      apiFetch(cimdEnv, "/oauth/mcp/token", {
        method: "POST",
        json: { grant_type: "refresh_token", refresh_token: pair.refresh_token, client_id: stdId },
      }),
      apiFetch(cimdEnv, "/oauth/mcp/token", {
        method: "POST",
        json: { grant_type: "refresh_token", refresh_token: pair.refresh_token, client_id: stdId },
      }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 400]);

    // RFC 7009 revoke: missing/empty token -> 400 invalid_request; non-string client_id -> 400; empty client_id -> no-op 200
    expect(
      (await apiFetch(cimdEnv, "/oauth/mcp/revoke", { method: "POST", json: {} })).status,
    ).toBe(400);
    expect(
      (await apiFetch(cimdEnv, "/oauth/mcp/revoke", { method: "POST", json: { token: "   " } }))
        .status,
    ).toBe(400);

    const pairRev = await mintOAuthPair(cimdEnv, ws, stdId, REDIRECT_URI, "v");
    const emptyCidRev = await apiFetch(cimdEnv, "/oauth/mcp/revoke", {
      method: "POST",
      json: { token: pairRev.access_token, client_id: "" },
    });
    expect(emptyCidRev.status).toBe(200);
    expect((await apiFetch(cimdEnv, "/v1/me", { token: pairRev.access_token })).status).toBe(200);

    const nullCidRev = await apiFetch(cimdEnv, "/oauth/mcp/revoke", {
      method: "POST",
      json: { token: pairRev.access_token, client_id: null },
    });
    expect(nullCidRev.status).toBe(400);
    expect((await apiFetch(cimdEnv, "/v1/me", { token: pairRev.access_token })).status).toBe(200);

    // Revoking refresh token batches full grantId family (including rotated sibling)
    const rotRev = await apiFetch(cimdEnv, "/oauth/mcp/token", {
      method: "POST",
      json: { grant_type: "refresh_token", refresh_token: pairRev.refresh_token, client_id: stdId },
    });
    expect(rotRev.status).toBe(200);
    const pairRevNext = (await rotRev.json()) as { access_token: string; refresh_token: string };
    const famRev = await apiFetch(cimdEnv, "/oauth/mcp/revoke", {
      method: "POST",
      json: { token: pairRev.refresh_token, client_id: stdId },
    });
    expect(famRev.status).toBe(200);
    expect((await apiFetch(cimdEnv, "/v1/me", { token: pairRevNext.access_token })).status).toBe(
      401,
    );

    // OAUTH_REDIRECT_BASE parity across PRM, ASM, and resource indicator validation
    const pubBase = "https://public.example.test";
    const pubEnv = withEnv({ OAUTH_REDIRECT_BASE: `${pubBase}/ignored-path/` });
    const pubPrm = (await (
      await apiFetch(pubEnv, "/.well-known/oauth-protected-resource")
    ).json()) as { resource: string; authorization_servers: string[] };
    expect(pubPrm.resource).toBe(`${pubBase}/mcp`);
    expect(pubPrm.authorization_servers).toEqual([pubBase]);
    const pubAsm = (await (
      await apiFetch(pubEnv, "/.well-known/oauth-authorization-server")
    ).json()) as { issuer: string };
    expect(pubAsm.issuer).toBe(pubBase);
    const rawOriginRejected = await apiFetch(
      pubEnv,
      `/oauth/mcp/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: stdId,
        redirect_uri: REDIRECT_URI,
        code_challenge: await pkceChallenge("o".repeat(48)),
        code_challenge_method: "S256",
        resource: `${API_ORIGIN}/mcp`,
      }).toString()}`,
    );
    expect(rawOriginRejected.status).toBe(400);
    expect(await rawOriginRejected.json()).toMatchObject({ error: "invalid_target" });

    // Modern MCP request with invalid Bearer returns 401 + WWW-Authenticate when V7_GATEWAY_ENABLED=1
    const badModernBearer = ["kmr", "at", "c".repeat(64)].join("_");
    const modernInvalid = await apiFetch(withEnv({ V7_GATEWAY_ENABLED: "1" }), "/mcp", {
      method: "POST",
      token: badModernBearer,
      headers: {
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      },
      json: {
        jsonrpc: "2.0",
        id: 42,
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          },
        },
      },
    });
    expect(modernInvalid.status).toBe(401);
    expect(modernInvalid.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${API_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(await modernInvalid.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 42,
      error: { code: -32001 },
    });
  });

  it("enforces Gate E regressions (H3 unset ENV rate limit, H6 device deny isolation & cap, M4/M5/L7 CIMD, M6 legacy refresh, L12 human session codes, M13 MCP auth)", async () => {
    const wsA = await setupWorkspace("GateE Org A");
    const wsB = await setupWorkspace("GateE Org B");
    const e = withEnv({
      ENV: "test",
      V9_ONECLICK_CONNECT_ENABLED: "1",
      V11_MCP_2_CIMD_ENABLED: "1",
      OAUTH_REDIRECT_BASE: "https://api.kumiro.dev",
      API_ORIGIN: "https://internal-api.example.test",
    });

    // H3: unset or blank ENV still enforces IP rate limits when cf-connecting-ip is absent
    await env.DB.prepare(`DELETE FROM platform_rate_window WHERE bucket LIKE 'revoke:%'`).run();
    const unsetEnv = withEnv({ ENV: undefined, ENVIRONMENT: undefined });
    const probeRevokeVal = ["kmr", "at", "5".repeat(64)].join("_");
    for (let i = 0; i < 30; i += 1) {
      const r = await apiFetch(unsetEnv, "/oauth/mcp/revoke", {
        method: "POST",
        json: { token: probeRevokeVal },
      });
      expect(r.status).toBe(200);
    }
    const unsetBlocked = await apiFetch(unsetEnv, "/oauth/mcp/revoke", {
      method: "POST",
      json: { token: probeRevokeVal },
    });
    expect(unsetBlocked.status).toBe(429);
    const blankBlocked = await apiFetch(withEnv({ ENV: "   " }), "/oauth/mcp/revoke", {
      method: "POST",
      json: { token: probeRevokeVal },
    });
    expect(blankBlocked.status).toBe(429);

    // M4: trailing-dot publicOrigin, raw request host, and sibling first-party origins are rejected with 0 fetches
    const m4Spy = mockCimdFetch({});
    const m4Challenge = await pkceChallenge("k".repeat(48));
    for (const blockedClientId of [
      "https://api.kumiro.dev./client.json",
      `${API_ORIGIN}/client.json`,
      `${WEB_ORIGIN}/client.json`,
      `${WEB_ORIGIN}./client.json`,
      `${ADMIN_ORIGIN}/client.json`,
      `${LANDING_ORIGIN}/client.json`,
      "https://internal-api.example.test/client.json",
    ]) {
      const res = await apiFetch(
        e,
        `/oauth/mcp/authorize?${new URLSearchParams({
          response_type: "code",
          client_id: blockedClientId,
          redirect_uri: REDIRECT_URI,
          code_challenge: m4Challenge,
          code_challenge_method: "S256",
        }).toString()}`,
      );
      expect(res.status, `expected 400 for ${blockedClientId}`).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_client" });
    }
    expect(m4Spy).not.toHaveBeenCalled();

    // L7: CIMD document with device_code-only grant_types omitting redirect_uris succeeds
    vi.restoreAllMocks();
    clearCimdCacheForTests();
    const deviceOnlyCimd = "https://headless-cimd.example.test/oauth/client.json";
    const seenDohSignals: Array<AbortSignal | null | undefined> = [];
    const l7Spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        seenDohSignals.push(init?.signal);
        return Response.json({
          Answer: url.endsWith("type=A") ? [{ type: 1, data: "203.0.113.22" }] : [],
        });
      }
      if (url === deviceOnlyCimd) {
        return Response.json({
          client_id: deviceOnlyCimd,
          client_name: "Headless CIMD",
          grant_types: [DEVICE_GRANT],
          token_endpoint_auth_method: "none",
        });
      }
      return new Response("not found", { status: 404 });
    });
    const l7DevRes = await apiFetch(e, "/oauth/mcp/device", {
      method: "POST",
      json: { client_id: deviceOnlyCimd, room_id: wsB.room.id, scope: "room.read" },
    });
    expect(l7DevRes.status).toBe(200);
    const l7Dev = (await l7DevRes.json()) as { device_code: string; user_code: string };
    expect(l7Spy.mock.calls.filter(([input]) => String(input) === deviceOnlyCimd)).toHaveLength(1);
    expect(seenDohSignals.length).toBeGreaterThan(0);
    expect(seenDohSignals.every((s) => s instanceof AbortSignal)).toBe(true);

    // M5: cold isolate (after clearCimdCacheForTests) reads valid fresh D1 CIMD row with 0 outbound fetches
    vi.restoreAllMocks();
    clearCimdCacheForTests();
    const coldSpy = mockCimdFetch({});
    const coldDevRes = await apiFetch(e, "/oauth/mcp/device", {
      method: "POST",
      json: { client_id: deviceOnlyCimd, scope: "room.read" },
    });
    expect(coldDevRes.status).toBe(200);
    expect(coldSpy).not.toHaveBeenCalled();

    // Stale D1 CIMD row (>5 min old) re-fetches on cold isolate
    clearCimdCacheForTests();
    const staleIso = new Date(Date.now() - 6 * 60_000).toISOString();
    await env.DB.prepare(`UPDATE mcp_oauth_clients SET created_at = ? WHERE client_id = ?`)
      .bind(staleIso, deviceOnlyCimd)
      .run();
    const staleSpy = mockCimdFetch({
      [deviceOnlyCimd]: () =>
        Response.json({
          client_id: deviceOnlyCimd,
          client_name: "Headless CIMD Refreshed",
          grant_types: [DEVICE_GRANT],
          token_endpoint_auth_method: "none",
        }),
    });
    const staleDevRes = await apiFetch(e, "/oauth/mcp/device", {
      method: "POST",
      json: { client_id: deviceOnlyCimd, scope: "room.read" },
    });
    expect(staleDevRes.status).toBe(200);
    expect(staleSpy.mock.calls.filter(([input]) => String(input) === deviceOnlyCimd)).toHaveLength(
      1,
    );

    // H6: Org A user with runtime.bind cannot deny Org B's room-bound device grant, and /device/approve is rate-limited
    const flagOffDeny = await apiFetch(
      withEnv({ ENV: "test", V9_ONECLICK_CONNECT_ENABLED: "0" }),
      "/oauth/mcp/device/approve",
      {
        method: "POST",
        token: wsA.ownerToken,
        json: { user_code: l7Dev.user_code, org_id: wsA.org.id, decision: "deny" },
      },
    );
    expect(flagOffDeny.status).toBe(403);

    const crossOrgDeny = await apiFetch(e, "/oauth/mcp/device/approve", {
      method: "POST",
      token: wsA.ownerToken,
      json: { user_code: l7Dev.user_code, org_id: wsA.org.id, decision: "deny" },
    });
    expect([403, 404]).toContain(crossOrgDeny.status);
    const grantAfterDeny = await env.DB.prepare(
      `SELECT status FROM mcp_oauth_grants WHERE grant_kind = 'device_code' AND user_code_hash = ?`,
    )
      .bind(await sha256Hex(l7Dev.user_code))
      .first<{ status: string }>();
    expect(grantAfterDeny?.status).toBe("pending");

    const approveIp = "198.51.100.88";
    for (let i = 0; i < 30; i += 1) {
      const r = await apiFetch(e, "/oauth/mcp/device/approve", {
        method: "POST",
        headers: { "cf-connecting-ip": approveIp },
        json: {},
      });
      expect(r.status).toBe(401);
    }
    const approveLimited = await apiFetch(e, "/oauth/mcp/device/approve", {
      method: "POST",
      headers: { "cf-connecting-ip": approveIp },
      json: {},
    });
    expect(approveLimited.status).toBe(429);
    expect(await approveLimited.json()).toMatchObject({ error: "too_many_requests" });

    // M6a: revoking a legacy oauth_refresh token (without [grantId]) also revokes its sibling oauth_access token
    const legacyDcr = await registerClient(e, {
      client_name: "Legacy Refresh Client",
      redirect_uris: [REDIRECT_URI],
    });
    expect(legacyDcr.status).toBe(201);
    const { client_id: legacyClientId } = (await legacyDcr.json()) as { client_id: string };
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const legAt = ["kmr", "at", "1".repeat(64)].join("_");
    const legRt = ["kmr", "rt", "2".repeat(64)].join("_");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO gateway_tokens
           (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
            scopes_json, client_id, name, expires_at, created_at, created_by_user_id)
         VALUES (?, ?, 'employee', ?, 'oauth_access', ?, ?, ?, ?, 'MCP OAuth Access', ?, ?, ?)`,
      ).bind(
        `tok_${"1".repeat(32)}`,
        wsA.org.id,
        wsA.emp.id,
        legAt.slice(0, 16),
        await sha256Hex(legAt),
        JSON.stringify(["room.read"]),
        legacyClientId,
        futureIso,
        nowIso,
        wsA.org.createdByUserId,
      ),
      env.DB.prepare(
        `INSERT INTO gateway_tokens
           (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
            scopes_json, client_id, name, expires_at, created_at, created_by_user_id)
         VALUES (?, ?, 'employee', ?, 'oauth_refresh', ?, ?, ?, ?, 'MCP OAuth Refresh', ?, ?, ?)`,
      ).bind(
        `tok_${"2".repeat(32)}`,
        wsA.org.id,
        wsA.emp.id,
        legRt.slice(0, 16),
        await sha256Hex(legRt),
        JSON.stringify(["room.read"]),
        legacyClientId,
        futureIso,
        nowIso,
        wsA.org.createdByUserId,
      ),
    ]);
    expect((await apiFetch(e, "/v1/me", { token: legAt })).status).toBe(200);
    const legRevRes = await apiFetch(e, "/oauth/mcp/revoke", {
      method: "POST",
      json: { token: legRt, client_id: legacyClientId },
    });
    expect(legRevRes.status).toBe(200);
    expect((await apiFetch(e, "/v1/me", { token: legAt })).status).toBe(401);

    // M6b: expired refresh token cannot rotate (neither already expired nor expired mid-flight)
    const expRt = ["kmr", "rt", "3".repeat(64)].join("_");
    const pastIso = new Date(Date.now() - 10_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
          scopes_json, client_id, name, expires_at, created_at, created_by_user_id)
       VALUES (?, ?, 'employee', ?, 'oauth_refresh', ?, ?, ?, ?, 'MCP OAuth Refresh', ?, ?, ?)`,
    )
      .bind(
        `tok_${"3".repeat(32)}`,
        wsA.org.id,
        wsA.emp.id,
        expRt.slice(0, 16),
        await sha256Hex(expRt),
        JSON.stringify(["room.read"]),
        legacyClientId,
        pastIso,
        nowIso,
        wsA.org.createdByUserId,
      )
      .run();
    const countBeforeExp = (
      await env.DB.prepare(`SELECT COUNT(*) AS n FROM gateway_tokens WHERE org_id = ?`)
        .bind(wsA.org.id)
        .first<{ n: number }>()
    )?.n;
    const expRes = await apiFetch(e, "/oauth/mcp/token", {
      method: "POST",
      json: { grant_type: "refresh_token", refresh_token: expRt, client_id: legacyClientId },
    });
    expect(expRes.status).toBe(400);
    expect(await expRes.json()).toMatchObject({ error: "invalid_grant" });

    // Simulate mid-flight expiry right before atomic rotation batch executes
    const raceRtId = `tok_${"4".repeat(32)}`;
    const raceRt = ["kmr", "rt", "4".repeat(64)].join("_");
    await env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
          scopes_json, client_id, name, expires_at, created_at, created_by_user_id)
       VALUES (?, ?, 'employee', ?, 'oauth_refresh', ?, ?, ?, ?, 'MCP OAuth Refresh [grt_race1234]', ?, ?, ?)`,
    )
      .bind(
        raceRtId,
        wsA.org.id,
        wsA.emp.id,
        raceRt.slice(0, 16),
        await sha256Hex(raceRt),
        JSON.stringify(["room.read"]),
        legacyClientId,
        futureIso,
        nowIso,
        wsA.org.createdByUserId,
      )
      .run();
    let expiredInFlight = false;
    const realDb = env.DB;
    const racingDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!expiredInFlight && stmts.length === 3) {
              expiredInFlight = true;
              await target
                .prepare(`UPDATE gateway_tokens SET expires_at = ? WHERE id = ?`)
                .bind(pastIso, raceRtId)
                .run();
            }
            return target.batch(stmts);
          };
        }
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const raceRes = await apiFetch(
      withEnv({ ENV: "test", V11_MCP_2_CIMD_ENABLED: "1", DB: racingDb }),
      "/oauth/mcp/token",
      {
        method: "POST",
        json: { grant_type: "refresh_token", refresh_token: raceRt, client_id: legacyClientId },
      },
    );
    expect(raceRes.status).toBe(400);
    expect(await raceRes.json()).toMatchObject({ error: "invalid_grant" });
    const countAfterExp = (
      await env.DB.prepare(`SELECT COUNT(*) AS n FROM gateway_tokens WHERE org_id = ?`)
        .bind(wsA.org.id)
        .first<{ n: number }>()
    )?.n;
    expect(countAfterExp).toBe((countBeforeExp ?? 0) + 1);

    // M6c: NULL client_id rotated child preserves NULL and is revoked on replay of parent refresh token
    const nullCidRt = ["kmr", "rt", "6".repeat(64)].join("_");
    await env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
          scopes_json, client_id, name, expires_at, created_at, created_by_user_id)
       VALUES (?, ?, 'employee', ?, 'oauth_refresh', ?, ?, ?, NULL, 'MCP OAuth Refresh', ?, ?, ?)`,
    )
      .bind(
        `tok_${"6".repeat(32)}`,
        wsA.org.id,
        wsA.emp.id,
        nullCidRt.slice(0, 16),
        await sha256Hex(nullCidRt),
        JSON.stringify(["room.read"]),
        futureIso,
        nowIso,
        wsA.org.createdByUserId,
      )
      .run();
    const legacyModeEnv = withEnv({ ENV: "test", V11_MCP_2_CIMD_ENABLED: "0" });
    const nullRotRes = await apiFetch(legacyModeEnv, "/oauth/mcp/token", {
      method: "POST",
      json: { grant_type: "refresh_token", refresh_token: nullCidRt },
    });
    expect(nullRotRes.status).toBe(200);
    const nullChild = (await nullRotRes.json()) as { access_token: string; refresh_token: string };
    const childRow = await env.DB.prepare(
      `SELECT client_id FROM gateway_tokens WHERE token_hash = ?`,
    )
      .bind(await sha256Hex(nullChild.refresh_token))
      .first<{ client_id: string | null }>();
    expect(childRow?.client_id).toBeNull();
    expect(
      (await apiFetch(legacyModeEnv, "/v1/me", { token: nullChild.access_token })).status,
    ).toBe(200);
    const nullReplay = await apiFetch(legacyModeEnv, "/oauth/mcp/token", {
      method: "POST",
      json: { grant_type: "refresh_token", refresh_token: nullCidRt },
    });
    expect(nullReplay.status).toBe(400);
    expect(
      (await apiFetch(legacyModeEnv, "/v1/me", { token: nullChild.access_token })).status,
    ).toBe(401);

    // L12: authenticateOAuthHumanSession preserves 503 for TOTP_CHECK_FAILED/STORAGE_ERROR and reason on 401
    const stubbedHum = ["hum", "7".repeat(64)].join("_");
    for (const [reason, expectedStatus] of [
      ["TOTP_CHECK_FAILED", 503],
      ["STORAGE_ERROR", 503],
      ["TOTP_REQUIRED", 401],
    ] as const) {
      const fakeOrgNs = {
        getByName: () => ({
          verifyHumanSession: async () => ({
            decision: "DENY" as const,
            reason,
            userId: null,
            sessionId: null,
          }),
        }),
      };
      const l12Res = await apiFetch(
        withEnv({ ENV: "test", ORGANIZATION: fakeOrgNs }),
        "/oauth/mcp/device/approve",
        {
          method: "POST",
          token: stubbedHum,
          json: { user_code: "ABCD-EFGH", org_id: wsA.org.id, decision: "deny" },
        },
      );
      expect(l12Res.status).toBe(expectedStatus);
      expect(await l12Res.json()).toMatchObject({ code: reason });
    }

    // M13: GET /mcp omits WWW-Authenticate when V7_GATEWAY_ENABLED=0; human gateway PAT -> 403; modern POST suspended employee -> 403 without emp.id
    const getOff = await apiFetch(withEnv({ ENV: "test", V7_GATEWAY_ENABLED: "0" }), "/mcp", {
      headers: { accept: "text/event-stream" },
    });
    expect(getOff.headers.get("www-authenticate")).toBeNull();

    const humanPat = ["kmr", "bot", "8".repeat(64)].join("_");
    await env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
          scopes_json, client_id, name, expires_at, created_at, created_by_user_id)
       VALUES (?, ?, 'human', ?, 'bot_pat', ?, ?, ?, NULL, 'Human PAT', ?, ?, ?)`,
    )
      .bind(
        `tok_${"8".repeat(32)}`,
        wsA.org.id,
        wsA.org.createdByUserId,
        humanPat.slice(0, 16),
        await sha256Hex(humanPat),
        JSON.stringify(["room.read"]),
        futureIso,
        nowIso,
        wsA.org.createdByUserId,
      )
      .run();
    const humanMcpPost = await apiFetch(e, "/mcp", {
      method: "POST",
      token: humanPat,
      json: { jsonrpc: "2.0", id: 51, method: "tools/list", params: {} },
    });
    expect(humanMcpPost.status).toBe(403);
    expect(await humanMcpPost.json()).toMatchObject({
      error: { code: -32003, data: { code: "EMPLOYEE_TOKEN_REQUIRED" } },
    });
    const humanMcpModern = await apiFetch(e, "/mcp", {
      method: "POST",
      token: humanPat,
      headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" },
      json: {
        jsonrpc: "2.0",
        id: 52,
        method: "server/discover",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
      },
    });
    expect(humanMcpModern.status).toBe(403);
    expect(await humanMcpModern.json()).toMatchObject({
      error: { code: -32003, data: { code: "EMPLOYEE_TOKEN_REQUIRED" } },
    });

    const empPat = ["kmr", "bot", "9".repeat(64)].join("_");
    await env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
          scopes_json, client_id, name, expires_at, created_at, created_by_user_id)
       VALUES (?, ?, 'employee', ?, 'bot_pat', ?, ?, ?, NULL, 'Emp PAT', ?, ?, ?)`,
    )
      .bind(
        `tok_${"9".repeat(32)}`,
        wsA.org.id,
        wsA.emp.id,
        empPat.slice(0, 16),
        await sha256Hex(empPat),
        JSON.stringify(["room.read"]),
        futureIso,
        nowIso,
        wsA.org.createdByUserId,
      )
      .run();
    await env.DB.prepare(`UPDATE employees SET status = 'suspended' WHERE id = ?`)
      .bind(wsA.emp.id)
      .run();
    const suspendedModern = await apiFetch(e, "/mcp", {
      method: "POST",
      token: empPat,
      headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" },
      json: {
        jsonrpc: "2.0",
        id: 53,
        method: "server/discover",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
      },
    });
    expect(suspendedModern.status).toBe(403);
    const suspendedText = await suspendedModern.text();
    expect(suspendedText).not.toContain(wsA.emp.id);
    expect(JSON.parse(suspendedText)).toMatchObject({
      error: { code: -32003, data: { code: "SUSPENDED_AGENT_DENY" } },
    });
  });
});
