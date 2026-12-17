import { sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished } from "vitest";
import worker from "../src/index";
import { returnToFor } from "../src/oauth-route";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const WEB_ORIGIN = "https://console.kumiro.test";
const REDIRECT_URI = "http://127.0.0.1:43123/oauth/callback";

function withEnv(overrides: Record<string, unknown> = {}): Env {
  const baseOverrides: Record<string, unknown> = {
    V7_GATEWAY_ENABLED: "1",
    V9_ONECLICK_CONNECT_ENABLED: "1",
    WEB_ORIGIN,
    ...overrides,
  };
  const descriptors: PropertyDescriptorMap = {};
  for (const [key, value] of Object.entries(baseOverrides)) {
    descriptors[key] = { value, enumerable: true, configurable: true };
  }
  return Object.create(env, descriptors) as Env;
}

function apiFetch(
  e: Env,
  path: string,
  options: {
    method?: string;
    token?: string;
    json?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const { method = "GET", token, json, headers = {} } = options;
  return worker.fetch(
    new Request(`https://api.kumiro.test${path}`, {
      method,
      redirect: "manual",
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

async function pkceChallenge(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(hash);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function setupOrgWithRoom(name: string) {
  const { store, org } = await createStudio(name);
  const orgDo = organizationStub(org.id);
  const ownerSession = await orgDo.issueHumanSession({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    ttlSeconds: 3600,
  });
  if (ownerSession.decision !== "ALLOW" || !ownerSession.token) {
    throw new Error(`Failed to issue owner session: ${ownerSession.reason}`);
  }
  const room = await store.createRoom(org.id, {
    name: `${name} Engineering`,
    departmentId: null,
  });
  return {
    store,
    org,
    orgDo,
    ownerToken: ownerSession.token,
    room,
  };
}

async function registerDcrClient(e: Env, clientName: string, redirectUri = REDIRECT_URI) {
  const res = await apiFetch(e, "/oauth/mcp/register", {
    method: "POST",
    json: {
      client_name: clientName,
      redirect_uris: [redirectUri],
    },
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string; client_name: string };
}

describe("Wave N2: 1-Click IDE Deep-Link OAuth room_id Propagation & Auto-Employee Room Entry", () => {
  it("propagates room_id through RFC 9728 / 8414, GET /oauth/mcp/authorize, and unauthenticated login next redirect", async () => {
    const e = withEnv();
    const ws = await setupOrgWithRoom("N2 Redirect Studio");
    const client = await registerDcrClient(e, "Cursor IDE");
    const verifier = "a".repeat(52);
    const challenge = await pkceChallenge(verifier);

    // 1. RFC 9728 & RFC 8414 metadata accept valid room_id and reject malformed room_id
    const prmRes = await apiFetch(
      e,
      `/.well-known/oauth-protected-resource?room_id=${encodeURIComponent(ws.room.id)}`,
    );
    expect(prmRes.status).toBe(200);
    expect(await prmRes.json()).toMatchObject({
      resource: `https://api.kumiro.test/mcp?room_id=${ws.room.id}`,
      room_id: ws.room.id,
    });

    const badPrmRes = await apiFetch(e, "/.well-known/oauth-protected-resource?room_id=not_a_room");
    expect(badPrmRes.status).toBe(400);

    const asmRes = await apiFetch(
      e,
      `/.well-known/oauth-authorization-server?room_id=${encodeURIComponent(ws.room.id)}`,
    );
    expect(asmRes.status).toBe(200);
    expect(await asmRes.json()).toMatchObject({
      authorization_endpoint: `https://api.kumiro.test/oauth/mcp/authorize?room_id=${ws.room.id}`,
    });

    // 2. Malformed or duplicate room_id on GET /oauth/mcp/authorize fails closed with 400 invalid_request
    const badRoomParams = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: "S256",
      room_id: "room_invalid_xyz",
    });
    const badAuthRes = await apiFetch(e, `/oauth/mcp/authorize?${badRoomParams.toString()}`);
    expect(badAuthRes.status).toBe(400);
    expect(await badAuthRes.json()).toMatchObject({ error: "invalid_request" });

    // 3. Unauthenticated GET /oauth/mcp/authorize redirects to Console consent preserving room_id
    //    and never echoes untrusted client_name query params.
    const authParams = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "room.read room.message.send",
      state: "ide_state_123",
      room_id: ws.room.id,
      client_name: "Spoofed Evil Name",
    });
    const authRes = await apiFetch(e, `/oauth/mcp/authorize?${authParams.toString()}`);
    expect(authRes.status).toBe(302);
    const consentUrl = new URL(authRes.headers.get("location") ?? "");
    expect(consentUrl.origin).toBe(WEB_ORIGIN);
    expect(consentUrl.pathname).toBe("/app/oauth/mcp/consent");
    expect(consentUrl.searchParams.get("client_id")).toBe(client.client_id);
    expect(consentUrl.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(consentUrl.searchParams.get("code_challenge")).toBe(challenge);
    expect(consentUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(consentUrl.searchParams.get("scope")).toBe("room.read room.message.send");
    expect(consentUrl.searchParams.get("state")).toBe("ide_state_123");
    expect(consentUrl.searchParams.get("room_id")).toBe(ws.room.id);
    expect(consentUrl.searchParams.has("client_name")).toBe(false);

    // 4. Unauthenticated Console login redirect (`/app/login?next=...` -> OAuth callback `return_to`)
    //    preserves exact consent query string including room_id.
    const consentReturnTarget = `${consentUrl.pathname}${consentUrl.search}`;
    const loginUrl = new URL(
      `${WEB_ORIGIN}/app/login?next=${encodeURIComponent(consentReturnTarget)}`,
    );
    const nextFromLogin = loginUrl.searchParams.get("next")!;
    expect(nextFromLogin).toContain(`room_id=${ws.room.id}`);
    const callbackReturnTo = `${WEB_ORIGIN}/auth/callback?next=${encodeURIComponent(nextFromLogin)}`;
    const verifiedReturnTo = returnToFor(
      { ...e, OAUTH_ENABLED: "1" } as Parameters<typeof returnToFor>[0],
      callbackReturnTo,
    );
    expect(verifiedReturnTo).toBe(callbackReturnTo);
    const restoredConsent = new URL(
      `${WEB_ORIGIN}${new URL(verifiedReturnTo!).searchParams.get("next")}`,
    );
    expect(restoredConsent.searchParams.get("room_id")).toBe(ws.room.id);
    expect(restoredConsent.searchParams.get("code_challenge")).toBe(challenge);

    // 5. Flag-off check: V9_ONECLICK_CONNECT_ENABLED="0" does not append room_id
    const darkEnv = withEnv({ V9_ONECLICK_CONNECT_ENABLED: "0" });
    const darkChallenge = await pkceChallenge("b".repeat(52));
    const darkParams = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: darkChallenge,
      code_challenge_method: "S256",
      room_id: ws.room.id,
    });
    const darkRes = await apiFetch(darkEnv, `/oauth/mcp/authorize?${darkParams.toString()}`);
    expect(darkRes.status).toBe(302);
    expect(new URL(darkRes.headers.get("location") ?? "").searchParams.has("room_id")).toBe(false);
  });

  it("returns verified client_name + target_room on /oauth/mcp/client-info for org members and null for unauthenticated or outsider orgs", async () => {
    const e = withEnv();
    const home = await setupOrgWithRoom("Home Org");
    const outsider = await setupOrgWithRoom("Outsider Org");
    const client = await registerDcrClient(e, "VS Code Copilot");

    const baseQuery = `client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&room_id=${encodeURIComponent(home.room.id)}`;

    // 1. Authenticated owner of Home Org gets target_room
    const ownerInfo = await apiFetch(e, `/oauth/mcp/client-info?${baseQuery}`, {
      token: home.ownerToken,
    });
    expect(ownerInfo.status).toBe(200);
    expect(await ownerInfo.json()).toEqual({
      client_id: client.client_id,
      client_name: "VS Code Copilot",
      redirect_uri: REDIRECT_URI,
      oneclick_connect_enabled: true,
      target_room: {
        id: home.room.id,
        org_id: home.org.id,
        name: home.room.name,
      },
    });

    // 2. Active invited intra-org member WITHOUT room_roles in home.room gets target_room: null (MED-4: prevents private room enumeration),
    //    and receives target_room once explicitly granted a room_roles row (or when promoted to org admin).
    const memberUser = await home.store.createHumanUser({ displayName: "Home Contractor" });
    await home.orgDo.upsertHumanMember({
      orgId: home.org.id,
      actorType: "human",
      actorId: home.org.createdByUserId,
      targetUserId: memberUser.id,
      role: "member",
    });
    const memberSession = await home.orgDo.issueHumanSession({
      orgId: home.org.id,
      actorType: "human",
      actorId: memberUser.id,
      ttlSeconds: 3600,
    });
    for (const infoEndpoint of ["/oauth/mcp/client-info", "/v1/oauth/client-info"]) {
      const nonRoomMemberInfo = await apiFetch(
        e,
        `${infoEndpoint}?${baseQuery}&org_id=${encodeURIComponent(home.org.id)}`,
        { token: memberSession.token! },
      );
      expect(nonRoomMemberInfo.status).toBe(200);
      const nonRoomMemberJson = (await nonRoomMemberInfo.json()) as Record<string, unknown>;
      expect(nonRoomMemberJson.client_name).toBe("VS Code Copilot");
      expect(nonRoomMemberJson.target_room).toBeNull();
      expect(JSON.stringify(nonRoomMemberJson)).not.toContain(home.room.name);
    }

    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'member')`,
    )
      .bind(home.org.id, home.room.id, memberUser.id)
      .run();

    for (const infoEndpoint of ["/oauth/mcp/client-info", "/v1/oauth/client-info"]) {
      const memberInfo = await apiFetch(
        e,
        `${infoEndpoint}?${baseQuery}&org_id=${encodeURIComponent(home.org.id)}`,
        { token: memberSession.token! },
      );
      expect(memberInfo.status).toBe(200);
      expect(await memberInfo.json()).toMatchObject({
        client_name: "VS Code Copilot",
        oneclick_connect_enabled: true,
        target_room: {
          id: home.room.id,
          org_id: home.org.id,
          name: home.room.name,
        },
      });
    }

    // 3. Unauthenticated caller gets verified client_name but target_room: null (zero room name leak)
    const anonInfo = await apiFetch(e, `/oauth/mcp/client-info?${baseQuery}`);
    expect(anonInfo.status).toBe(200);
    const anonJson = (await anonInfo.json()) as Record<string, unknown>;
    expect(anonJson.client_name).toBe("VS Code Copilot");
    expect(anonJson.target_room).toBeNull();
    expect(JSON.stringify(anonJson)).not.toContain(home.room.name);

    // 4. Outsider org caller (both without org_id and with outsider org_id) gets target_room: null
    for (const suffix of ["", `&org_id=${encodeURIComponent(outsider.org.id)}`]) {
      const outsiderInfo = await apiFetch(e, `/oauth/mcp/client-info?${baseQuery}${suffix}`, {
        token: outsider.ownerToken,
      });
      expect(outsiderInfo.status).toBe(200);
      const outsiderJson = (await outsiderInfo.json()) as Record<string, unknown>;
      expect(outsiderJson.client_name).toBe("VS Code Copilot");
      expect(outsiderJson.target_room).toBeNull();
      expect(JSON.stringify(outsiderJson)).not.toContain(home.room.name);
    }
  });

  it("auto-creates Employee from server-verified client_name, auto-joins RoomDO, returns room_id on token exchange, and immediately posts to /mcp without room_join", async () => {
    const e = withEnv();
    const ws = await setupOrgWithRoom("1-Click AutoJoin");
    const client = await registerDcrClient(e, "  Claude Code\nIDE  ");

    const verifier = "v".repeat(64);
    const challenge = await pkceChallenge(verifier);

    // Step 1: Start browser PKCE flow with room_id
    const startParams = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "room.read room.message.send",
      state: "st_oneclick",
      room_id: ws.room.id,
    });
    const startRes = await apiFetch(e, `/oauth/mcp/authorize?${startParams.toString()}`);
    expect(startRes.status).toBe(302);

    // Step 2: Approve consent with employee_id: "auto" and room_id
    // Pass untrusted client_name / display_name in body to prove server ignores them!
    const consentRes = await apiFetch(e, "/oauth/mcp/consent", {
      method: "POST",
      token: ws.ownerToken,
      json: {
        decision: "approve",
        client_id: client.client_id,
        org_id: ws.org.id,
        employee_id: "auto",
        auto_create_employee: true,
        room_id: ws.room.id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "room.read room.message.send",
        scopes: ["room.read", "room.message.send"],
        state: "st_oneclick",
        client_name: "Attacker Spoofed Agent",
        display_name: "Attacker Spoofed Agent",
      },
    });
    expect(consentRes.status).toBe(200);
    const consentJson = (await consentRes.json()) as {
      code: string;
      employee_id: string;
      joined_room_id: string;
      auto_created_employee: boolean;
      redirect_url: string;
    };
    expect(consentJson.code).toMatch(/^kmr_code_[0-9a-f]{48}$/);
    expect(consentJson.employee_id).toMatch(/^emp_/);
    expect(consentJson.joined_room_id).toBe(ws.room.id);
    expect(consentJson.auto_created_employee).toBe(true);

    // Verify employee display_name in D1 came strictly from sanitized server-verified client_name
    const empRow = await env.DB.prepare(
      `SELECT display_name, status FROM employees WHERE org_id = ? AND id = ?`,
    )
      .bind(ws.org.id, consentJson.employee_id)
      .first<{ display_name: string; status: string }>();
    expect(empRow).toEqual({
      display_name: "Claude Code IDE",
      status: "active",
    });

    // Verify target_room_id persisted on mcp_oauth_grants
    const grantRow = await env.DB.prepare(
      `SELECT target_room_id, actor_id, status FROM mcp_oauth_grants WHERE code_hash = ?`,
    )
      .bind(await sha256Hex(consentJson.code))
      .first<{ target_room_id: string | null; actor_id: string | null; status: string }>();
    expect(grantRow).toEqual({
      target_room_id: ws.room.id,
      actor_id: consentJson.employee_id,
      status: "approved",
    });

    // Step 3: Exchange authorization code at /oauth/mcp/token -> returns access_token + room_id
    const tokenRes = await apiFetch(e, "/oauth/mcp/token", {
      method: "POST",
      json: {
        grant_type: "authorization_code",
        client_id: client.client_id,
        code: consentJson.code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
      },
    });
    expect(tokenRes.status).toBe(200);
    const tokenPair = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
      room_id?: string;
    };
    expect(tokenPair.access_token).toMatch(/^kmr_at_[0-9a-f]{64}$/);
    expect(tokenPair.refresh_token).toMatch(/^kmr_rt_[0-9a-f]{64}$/);
    expect(tokenPair.scope).toBe("room.read room.message.send");
    expect(tokenPair.room_id).toBe(ws.room.id);

    // Step 4: Newly minted OAuth token immediately posts into target room via /mcp WITHOUT room_join
    const mcpSayRes = await apiFetch(e, "/mcp", {
      method: "POST",
      token: tokenPair.access_token,
      headers: {
        accept: "application/json, text/event-stream",
      },
      json: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: ws.room.id,
            text: "Hello straight from 1-click Cursor deep-link!",
            idempotency_key: "n2_oneclick_immediate_say",
          },
        },
      },
    });
    expect(mcpSayRes.status).toBe(200);
    const mcpSayJson = (await mcpSayRes.json()) as {
      result?: { structuredContent?: { seq?: number } };
    };
    expect(mcpSayJson.result?.structuredContent?.seq).toEqual(expect.any(Number));

    const history = await roomStub(ws.org.id, ws.room.id).history({
      orgId: ws.org.id,
      roomId: ws.room.id,
      actorType: "human",
      actorId: ws.org.createdByUserId,
    });
    expect(
      history.events.some(
        (ev) =>
          ev.type === "message.created" &&
          ev.data.actor_id === consentJson.employee_id &&
          ev.data.body === "Hello straight from 1-click Cursor deep-link!",
      ),
    ).toBe(true);
  });

  it("supports __Host-kumiro_session cookie + double-submit CSRF on POST /oauth/mcp/consent and rejects bad CSRF", async () => {
    const e = withEnv({ W1_SECURITY_HARDENING_ENABLED: "1" });
    const ws = await setupOrgWithRoom("Cookie Consent Org");
    const client = await registerDcrClient(e, "Windsurf Agent");

    const rawSessionCookie = `sess_${"c".repeat(48)}`;
    const rawCsrfCookie = `csrf_${"d".repeat(48)}`;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO human_cookie_sessions
         (session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
      .bind(
        await sha256Hex(rawSessionCookie),
        ws.org.id,
        ws.org.createdByUserId,
        await sha256Hex(rawCsrfCookie),
        nowIso,
      )
      .run();

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM human_cookie_sessions WHERE org_id = ?`)
        .bind(ws.org.id)
        .run();
    });

    const verifier = "k".repeat(56);
    const challenge = await pkceChallenge(verifier);
    const cookieHeader = `__Host-kumiro_session=${rawSessionCookie}; __Host-kumiro_csrf=${rawCsrfCookie}`;

    // 1. Missing x-csrf-token header fails closed with 403 CSRF_INVALID
    const missingCsrf = await apiFetch(e, "/oauth/mcp/consent", {
      method: "POST",
      headers: { cookie: cookieHeader },
      json: {
        decision: "approve",
        client_id: client.client_id,
        org_id: ws.org.id,
        employee_id: "auto",
        room_id: ws.room.id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: "S256",
      },
    });
    expect(missingCsrf.status).toBe(403);
    expect(await missingCsrf.json()).toMatchObject({ code: "CSRF_INVALID" });

    // 2. Valid cookie + matching x-csrf-token succeeds cleanly
    const validCsrf = await apiFetch(e, "/oauth/mcp/consent", {
      method: "POST",
      headers: {
        cookie: cookieHeader,
        "x-csrf-token": rawCsrfCookie,
        origin: WEB_ORIGIN,
      },
      json: {
        decision: "approve",
        client_id: client.client_id,
        org_id: ws.org.id,
        employee_id: "auto",
        room_id: ws.room.id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: "S256",
      },
    });
    expect(validCsrf.status).toBe(200);
    const approved = (await validCsrf.json()) as {
      code: string;
      employee_id: string;
      joined_room_id: string;
    };
    expect(approved.employee_id).toMatch(/^emp_/);
    expect(approved.joined_room_id).toBe(ws.room.id);
  });

  it("enforces agent.invite RBAC, room_roles membership, cross-org 404 isolation, and ORG_ABUSE_LOCKED on POST /oauth/mcp/consent", async () => {
    const e = withEnv();
    const home = await setupOrgWithRoom("RBAC Home");
    const foreign = await setupOrgWithRoom("RBAC Foreign");
    const client = await registerDcrClient(e, "Codex CLI");

    // Pre-create an existing employee so we also test existing-employee room join denials
    const existingEmp = await hire(home.store, home.org.id, "Existing Bot");
    const empRole = await home.store.getRoleByCode(home.org.id, "employee");
    await home.orgDo.adoptEmployee({
      orgId: home.org.id,
      actorType: "human",
      actorId: home.org.createdByUserId,
      employeeId: existingEmp.id,
    });
    await home.orgDo.assignRole({
      orgId: home.org.id,
      actorType: "human",
      actorId: home.org.createdByUserId,
      employeeId: existingEmp.id,
      roleId: empRole!.id,
    });

    // 1. Plain org member (no runtime.bind / no agent.invite) is rejected with 403
    const plainMember = await home.store.createHumanUser({ displayName: "Plain Member" });
    await home.orgDo.upsertHumanMember({
      orgId: home.org.id,
      actorType: "human",
      actorId: home.org.createdByUserId,
      targetUserId: plainMember.id,
      role: "member",
    });
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role) VALUES (?, ?, 'human', ?, 'member')`,
    )
      .bind(home.org.id, home.room.id, plainMember.id)
      .run();
    const memberSess = await home.orgDo.issueHumanSession({
      orgId: home.org.id,
      actorType: "human",
      actorId: plainMember.id,
      ttlSeconds: 3600,
    });

    const memberAttempt = await apiFetch(e, "/oauth/mcp/consent", {
      method: "POST",
      token: memberSess.token!,
      json: {
        decision: "approve",
        client_id: client.client_id,
        org_id: home.org.id,
        employee_id: "auto",
        room_id: home.room.id,
        redirect_uri: REDIRECT_URI,
        code_challenge: await pkceChallenge("m".repeat(52)),
        code_challenge_method: "S256",
      },
    });
    expect(memberAttempt.status).toBe(403);

    // 2. Org admin who is NOT an active member of home.room (`room_roles`) is rejected with 403,
    //    then succeeds once granted active room_roles membership!
    const roomAdmin = await home.store.createHumanUser({ displayName: "Scoped Admin" });
    await home.orgDo.upsertHumanMember({
      orgId: home.org.id,
      actorType: "human",
      actorId: home.org.createdByUserId,
      targetUserId: roomAdmin.id,
      role: "admin",
    });
    const adminSess = await home.orgDo.issueHumanSession({
      orgId: home.org.id,
      actorType: "human",
      actorId: roomAdmin.id,
      ttlSeconds: 3600,
    });

    const unjoinedAdminAttempt = await apiFetch(e, "/oauth/mcp/consent", {
      method: "POST",
      token: adminSess.token!,
      json: {
        decision: "approve",
        client_id: client.client_id,
        org_id: home.org.id,
        employee_id: existingEmp.id,
        room_id: home.room.id,
        redirect_uri: REDIRECT_URI,
        code_challenge: await pkceChallenge("n".repeat(52)),
        code_challenge_method: "S256",
      },
    });
    expect(unjoinedAdminAttempt.status).toBe(403);

    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role) VALUES (?, ?, 'human', ?, 'approver')`,
    )
      .bind(home.org.id, home.room.id, roomAdmin.id)
      .run();

    const joinedAdminAttempt = await apiFetch(e, "/oauth/mcp/consent", {
      method: "POST",
      token: adminSess.token!,
      json: {
        decision: "approve",
        client_id: client.client_id,
        org_id: home.org.id,
        employee_id: existingEmp.id,
        room_id: home.room.id,
        redirect_uri: REDIRECT_URI,
        code_challenge: await pkceChallenge("p".repeat(52)),
        code_challenge_method: "S256",
      },
    });
    expect(joinedAdminAttempt.status).toBe(200);
    expect(await joinedAdminAttempt.json()).toMatchObject({
      employee_id: existingEmp.id,
      joined_room_id: home.room.id,
    });

    // 3. Cross-org room_id returns 404 and does NOT create an orphan employee
    const beforeCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM employees WHERE org_id = ?`,
    )
      .bind(home.org.id)
      .first<{ cnt: number }>();

    const crossOrgAttempt = await apiFetch(e, "/oauth/mcp/consent", {
      method: "POST",
      token: home.ownerToken,
      json: {
        decision: "approve",
        client_id: client.client_id,
        org_id: home.org.id,
        employee_id: "auto",
        room_id: foreign.room.id,
        redirect_uri: REDIRECT_URI,
        code_challenge: await pkceChallenge("x".repeat(52)),
        code_challenge_method: "S256",
      },
    });
    expect(crossOrgAttempt.status).toBe(404);

    const afterCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM employees WHERE org_id = ?`,
    )
      .bind(home.org.id)
      .first<{ cnt: number }>();
    expect(afterCount?.cnt).toBe(beforeCount?.cnt);

    // 4. ORG_ABUSE_LOCKED rejects auto-create / auto-join with 403 ORG_ABUSE_LOCKED
    const lockTime = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at)
       VALUES (?, 1, 'abuse test', 'admin_test', ?)
       ON CONFLICT(org_id) DO UPDATE SET locked = 1, locked_at = excluded.locked_at`,
    )
      .bind(home.org.id, lockTime)
      .run();
    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM w7_org_abuse_locks WHERE org_id = ?`)
        .bind(home.org.id)
        .run();
    });

    const lockedAttempt = await apiFetch(e, "/oauth/mcp/consent", {
      method: "POST",
      token: home.ownerToken,
      json: {
        decision: "approve",
        client_id: client.client_id,
        org_id: home.org.id,
        employee_id: "auto",
        room_id: home.room.id,
        redirect_uri: REDIRECT_URI,
        code_challenge: await pkceChallenge("z".repeat(52)),
        code_challenge_method: "S256",
      },
    });
    expect(lockedAttempt.status).toBe(403);
    expect(await lockedAttempt.json()).toMatchObject({
      error: "ORG_ABUSE_LOCKED",
      code: "ORG_ABUSE_LOCKED",
    });
  });

  it("binds target_room_id across GET /oauth/mcp/authorize -> POST /oauth/mcp/consent and enforces 32 KiB limitedBody caps", async () => {
    const e = withEnv();
    const ws = await setupOrgWithRoom("OAuth Room Binding");
    const secondRoom = await ws.store.createRoom(ws.org.id, {
      name: "Second Private Room",
      departmentId: null,
    });
    const client = await registerDcrClient(e, "Gemini CLI");

    // 1. Initiate /authorize bound to ws.room.id, then tamper with body.room_id = secondRoom.id on /consent -> 400 INVALID_REQUEST
    const challengeSwap = await pkceChallenge("s".repeat(52));
    const startSwap = await apiFetch(
      e,
      `/oauth/mcp/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challengeSwap,
        code_challenge_method: "S256",
        room_id: ws.room.id,
      }).toString()}`,
    );
    expect(startSwap.status).toBe(302);

    const swappedConsent = await apiFetch(e, "/oauth/mcp/consent", {
      method: "POST",
      token: ws.ownerToken,
      json: {
        decision: "approve",
        client_id: client.client_id,
        org_id: ws.org.id,
        employee_id: "auto",
        room_id: secondRoom.id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challengeSwap,
        code_challenge_method: "S256",
      },
    });
    expect(swappedConsent.status).toBe(400);
    expect(await swappedConsent.json()).toMatchObject({
      error: "invalid_request",
      code: "INVALID_REQUEST",
    });

    // 2. Initiate /authorize WITHOUT room_id, then attempt to inject room_id on /consent -> 400 INVALID_REQUEST
    const challengeInject = await pkceChallenge("j".repeat(52));
    const startNoRoom = await apiFetch(
      e,
      `/oauth/mcp/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challengeInject,
        code_challenge_method: "S256",
      }).toString()}`,
    );
    expect(startNoRoom.status).toBe(302);

    const injectedConsent = await apiFetch(e, "/oauth/mcp/consent", {
      method: "POST",
      token: ws.ownerToken,
      json: {
        decision: "approve",
        client_id: client.client_id,
        org_id: ws.org.id,
        employee_id: "auto",
        room_id: secondRoom.id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challengeInject,
        code_challenge_method: "S256",
      },
    });
    expect(injectedConsent.status).toBe(400);
    expect(await injectedConsent.json()).toMatchObject({
      error: "invalid_request",
      code: "INVALID_REQUEST",
    });

    // 3. MED-7: Streaming body >32 KiB on /oauth/mcp/register and /oauth/mcp/consent fails closed with 413 PAYLOAD_TOO_LARGE
    for (const target of [
      { path: "/oauth/mcp/register", headers: { "content-type": "application/json" } },
      {
        path: "/oauth/mcp/consent",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ws.ownerToken}`,
        },
      },
    ]) {
      const oversizedBytes = new TextEncoder().encode(JSON.stringify({ pad: "y".repeat(36_000) }));
      const bodyStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(oversizedBytes);
          controller.close();
        },
      });
      const res = await worker.fetch(
        new Request(`https://api.kumiro.test${target.path}`, {
          method: "POST",
          headers: target.headers,
          body: bodyStream,
          duplex: "half",
        } as RequestInit),
        e,
        ctx,
      );
      expect(res.status).toBe(413);
    }
  });
});
