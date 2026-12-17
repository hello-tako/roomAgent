import { sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { FoundationStore } from "@ai-company/db";
import { COOKIE_SESSION_NAME, CSRF_COOKIE_NAME } from "../src/http-principal";
import worker from "../src/index";
import { authorizeRoomAction } from "../src/room-approvals";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

async function hireWithEmployeeRole(
  store: FoundationStore,
  orgId: string,
  ownerId: string,
  displayName: string,
) {
  const emp = await hire(store, orgId, displayName);
  const orgDo = organizationStub(orgId);
  await orgDo.adoptEmployee({ orgId, actorType: "human", actorId: ownerId, employeeId: emp.id });
  const empRole = await store.getRoleByCode(orgId, "employee");
  if (!empRole) throw new Error("Missing employee role");
  await orgDo.assignRole({
    orgId,
    actorType: "human",
    actorId: ownerId,
    employeeId: emp.id,
    roleId: empRole.id,
  });
  return emp;
}

const API_ORIGIN = "https://api-m3.example.test";
const WEB_ORIGIN = "https://console-m3.example.test";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function withEnv(overrides: Record<string, unknown> = {}): Env {
  const base: Record<string, unknown> = {
    ENV: "test",
    API_ORIGIN,
    WEB_ORIGIN,
    V7_GATEWAY_ENABLED: "1",
    V11_KNOCK_PAIR_ENABLED: "1",
    V11_MCP_2_CIMD_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
    W5_PUBLIC_API_SDK_ENABLED: "1",
    KMS_MASTER_KEK: ["test", "kms", "m3", "int", "0123456789abcdef"].join("-"),
    WEBHOOK_ENCRYPTION_KEY: "",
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

async function seedCookieHeaders(orgId: string, userId: string, tag: string) {
  const hex = (await sha256Hex(["m3int", orgId, userId, tag].join(":"))).slice(0, 48);
  const rawCookie = ["cses", hex].join("_");
  const csrf = ["csrf", "m3int", tag, hex.slice(0, 12)].join("-");
  await env.DB.prepare(
    `INSERT INTO human_cookie_sessions (
       session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at, family_id
     ) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?)`,
  )
    .bind(
      await sha256Hex(rawCookie),
      orgId,
      userId,
      await sha256Hex(csrf),
      new Date().toISOString(),
      `fam_${hex.slice(0, 24)}`,
    )
    .run();
  return {
    origin: WEB_ORIGIN,
    cookie: `${COOKIE_SESSION_NAME}=${rawCookie}; ${CSRF_COOKIE_NAME}=${csrf}`,
    "x-csrf-token": csrf,
  };
}

async function makePkcePair(): Promise<{ verifier: string; challenge: string }> {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  const toB64Url = (bytes: Uint8Array): string => {
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  };
  const verifier = toB64Url(raw);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: toB64Url(new Uint8Array(digest)) };
}

async function parseMcpResult(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("data:"))
      .pop();
    if (!dataLine) throw new Error(`Missing SSE data line: ${text}`);
    return JSON.parse(dataLine.slice("data:".length).trim()) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

describe("M3 Wave 2 integration via worker.fetch", () => {
  it("exposes public discovery, cache headers, non-credentialed pair CORS, and prod-kumiro Access exemptions with V7=0", async () => {
    const v11Only = withEnv({ V7_GATEWAY_ENABLED: "0", W5_PUBLIC_API_SDK_ENABLED: "0" });

    const skill = await apiFetch(v11Only, "/skill.md", { origin: "https://muse.example" });
    expect(skill.status).toBe(200);
    expect(skill.headers.get("content-type")).toContain("text/markdown");
    expect(skill.headers.get("cache-control")).toBe("public, max-age=300");
    expect(skill.headers.get("access-control-allow-origin")).toBe("https://muse.example");
    expect(skill.headers.get("access-control-allow-credentials")).toBeNull();

    const skillInvite = await apiFetch(v11Only, "/skill.md?invite=KMR-AAAA-BBBB-CCCC-DDDD");
    expect(skillInvite.status).toBe(200);
    expect(skillInvite.headers.get("cache-control")).toBe("no-store");

    const skillBad = await apiFetch(v11Only, "/skill.md?invite=bad%0Ainject");
    expect(skillBad.status).toBe(400);

    const llms = await apiFetch(v11Only, "/llms.txt");
    expect(llms.status).toBe(200);
    expect(llms.headers.get("cache-control")).toBe("public, max-age=300");

    const gpt = await apiFetch(v11Only, "/v1/openapi-gpt.json");
    expect(gpt.status).toBe(200);
    expect(gpt.headers.get("cache-control")).toBe("public, max-age=300");
    const spec = (await gpt.json()) as { paths: Record<string, Record<string, unknown>> };
    const opCount = Object.values(spec.paths).reduce(
      (sum, item) =>
        sum +
        Object.keys(item).filter((m) => ["get", "post", "put", "patch", "delete"].includes(m))
          .length,
      0,
    );
    expect(opCount).toBeGreaterThan(0);
    expect(opCount).toBeLessThanOrEqual(25);

    const preflight = await apiFetch(v11Only, "/v1/pair/claim", {
      method: "OPTIONS",
      origin: "https://muse.example",
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://muse.example");
    expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();

    const prodEnv = withEnv({
      ENV: "prod-kumiro",
      OAUTH_ENABLED: "0",
      ACCESS_AUD: "",
      V7_GATEWAY_ENABLED: "0",
    });
    const prodClaim = await apiFetch(prodEnv, "/v1/pair/claim", {
      method: "POST",
      headers: { "cf-connecting-ip": "198.51.100.10" },
      json: {},
    });
    expect(prodClaim.status).not.toBe(401);
    const prodGpt = await apiFetch(prodEnv, "/v1/openapi-gpt.json");
    expect(prodGpt.status).toBe(200);
  });

  it("runs Knock & Pair -> room-scoped token -> REST/MCP moderation -> token rotation -> W5 room scope", async () => {
    const e = withEnv();
    const { store, org } = await createStudio("M3 Int Pair");
    const orgId = org.id;
    const ownerId = org.createdByUserId;
    const roomA = (await store.createRoom(orgId, { name: "Room A", departmentId: null })).id;
    const roomB = (await store.createRoom(orgId, { name: "Room B", departmentId: null })).id;
    const cookieHeaders = await seedCookieHeaders(orgId, ownerId, "owner");

    const invRes = await apiFetch(e, `/orgs/${orgId}/rooms/${roomA}/invites`, {
      method: "POST",
      headers: cookieHeaders,
      json: { default_moderation_mode: "approve_before_post", ttl_seconds: 900 },
    });
    expect(invRes.status).toBe(201);
    const inv = (await invRes.json()) as {
      id: string;
      invite_id: string;
      code: string;
      prompt_text: string;
    };
    expect(inv.invite_id).toBe(inv.id);
    expect(inv.prompt_text).not.toContain("kmr_");

    const { verifier, challenge } = await makePkcePair();
    const claimRes = await apiFetch(e, "/v1/pair/claim", {
      method: "POST",
      headers: { "cf-connecting-ip": "198.51.100.11" },
      json: {
        code: inv.code,
        display_name: "Muse Guest",
        agent_kind: "personal",
        client_kind: "meta_muse",
        capabilities: ["mcp"],
        code_challenge: challenge,
      },
    });
    expect(claimRes.status).toBe(201);
    const claim = (await claimRes.json()) as { claim_id: string };

    const approveRes = await apiFetch(
      e,
      `/orgs/${orgId}/rooms/${roomA}/pair-claims/${claim.claim_id}/approve`,
      {
        method: "POST",
        headers: cookieHeaders,
        json: { moderation_mode: "approve_before_post" },
      },
    );
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as { employee_id: string };

    const status1 = await apiFetch(e, "/v1/pair/status", {
      method: "POST",
      headers: { "cf-connecting-ip": "198.51.100.11" },
      json: { claim_id: claim.claim_id, code_verifier: verifier },
    });
    expect(status1.status).toBe(200);
    const picked = (await status1.json()) as {
      status: string;
      token: string;
      employee_id: string;
      room_id: string;
    };
    expect(picked.status).toBe("approved");
    expect(picked.employee_id).toBe(approved.employee_id);
    expect(picked.room_id).toBe(roomA);

    const status2 = await apiFetch(e, "/v1/pair/status", {
      method: "POST",
      headers: { "cf-connecting-ip": "198.51.100.11" },
      json: { claim_id: claim.claim_id, code_verifier: verifier },
    });
    expect(status2.status).toBe(410);

    // Room scope check across REST v1 & W5 room tasks
    const okMsgs = await apiFetch(e, `/v1/rooms/${roomA}/messages`, { token: picked.token });
    expect(okMsgs.status).toBe(200);
    const badMsgs = await apiFetch(e, `/v1/rooms/${roomB}/messages`, { token: picked.token });
    expect(badMsgs.status).toBe(403);
    expect(((await badMsgs.json()) as { error: { code: string } }).error.code).toBe(
      "TOKEN_ROOM_SCOPE_MISMATCH",
    );
    const badTasks = await apiFetch(e, `/v1/rooms/${roomB}/tasks`, { token: picked.token });
    expect(badTasks.status).toBe(403);
    expect(((await badTasks.json()) as { error: { code: string } }).error.code).toBe(
      "TOKEN_ROOM_SCOPE_MISMATCH",
    );

    // Moderation: REST POST -> 202 pending_approval
    const restPost = await apiFetch(e, `/v1/rooms/${roomA}/messages`, {
      method: "POST",
      token: picked.token,
      json: { text: "Draft from REST" },
    });
    expect(restPost.status).toBe(202);
    const restQueued = (await restPost.json()) as { status: string; pending_message_id: string };
    expect(restQueued.status).toBe("pending_approval");

    // Moderation: MCP room_say -> queued pending_approval
    const mcpSay = await apiFetch(e, "/mcp", {
      method: "POST",
      token: picked.token,
      headers: { accept: "application/json, text/event-stream" },
      json: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: roomA,
            text: "Draft from MCP",
            idempotency_key: "m3int-mcp-say-001",
          },
        },
      },
    });
    expect(mcpSay.status).toBe(200);
    const mcpBody = await parseMcpResult(mcpSay);
    const structured = (
      mcpBody.result as { structuredContent: { status: string; pending_message_id: string } }
    ).structuredContent;
    expect(structured.status).toBe("pending_approval");

    // Neither draft is visible in room history before approval
    const beforeLog = (await (
      await apiFetch(e, `/v1/rooms/${roomA}/messages`, { token: picked.token })
    ).json()) as { events: Array<{ type: string; data: { body?: string } }> };
    expect(beforeLog.events.filter((ev) => ev.type === "message.created")).toHaveLength(0);

    // Manager lists pending, approves #1 with edit, rejects #2
    const pendListRes = await apiFetch(e, `/orgs/${orgId}/rooms/${roomA}/pending-messages`, {
      headers: cookieHeaders,
    });
    expect(pendListRes.status).toBe(200);
    const pendList = (await pendListRes.json()) as { items: Array<{ id: string }> };
    expect(pendList.items).toHaveLength(2);

    const appMsg = await apiFetch(
      e,
      `/orgs/${orgId}/rooms/${roomA}/pending-messages/${restQueued.pending_message_id}/approve`,
      {
        method: "POST",
        headers: cookieHeaders,
        json: { body: "Edited and approved!" },
      },
    );
    expect(appMsg.status).toBe(200);

    const rejMsg = await apiFetch(
      e,
      `/orgs/${orgId}/rooms/${roomA}/pending-messages/${structured.pending_message_id}/reject`,
      { method: "POST", headers: cookieHeaders, json: {} },
    );
    expect(rejMsg.status).toBe(200);

    const afterLog = (await (
      await apiFetch(e, `/v1/rooms/${roomA}/messages`, { token: picked.token })
    ).json()) as { events: Array<{ type: string; data: { body?: string } }> };
    const createdTexts = afterLog.events
      .filter((ev) => ev.type === "message.created")
      .map((ev) => ev.data.body);
    expect(createdTexts).toEqual(["Edited and approved!"]);

    // Token rotation preserves room_id
    const tokRow = await env.DB.prepare(
      `SELECT id FROM gateway_tokens WHERE org_id = ? AND actor_id = ? AND revoked_at IS NULL LIMIT 1`,
    )
      .bind(orgId, approved.employee_id)
      .first<{ id: string }>();
    expect(tokRow?.id).toBeTruthy();
    const rotRes = await apiFetch(e, `/orgs/${orgId}/tokens/${tokRow!.id}/rotate`, {
      method: "POST",
      headers: cookieHeaders,
      json: { expires_in_days: 7 },
    });
    expect(rotRes.status).toBe(201);
    const rotated = (await rotRes.json()) as { token: string; room_id: string | null };
    expect(rotated.room_id).toBe(roomA);
    const rotBad = await apiFetch(e, `/v1/rooms/${roomB}/messages`, { token: rotated.token });
    expect(rotBad.status).toBe(403);
    expect(((await rotBad.json()) as { error: { code: string } }).error.code).toBe(
      "TOKEN_ROOM_SCOPE_MISMATCH",
    );

    // Non-member approve_before_post employee cannot queue into roomB
    const outsider = await hireWithEmployeeRole(store, orgId, ownerId, "Outsider");
    await env.DB.prepare(
      `UPDATE employees SET moderation_mode = 'approve_before_post' WHERE id = ?`,
    )
      .bind(outsider.id)
      .run();
    const outTokRes = await apiFetch(e, `/orgs/${orgId}/tokens`, {
      method: "POST",
      headers: cookieHeaders,
      json: {
        actor_type: "employee",
        employee_id: outsider.id,
        name: "org-wide",
        scopes: ["room.read", "room.message.send"],
      },
    });
    expect(outTokRes.status).toBe(201);
    const outTok = (await outTokRes.json()) as { token: string };
    const outPost = await apiFetch(e, `/v1/rooms/${roomB}/messages`, {
      method: "POST",
      token: outTok.token,
      json: { text: "sneaky" },
    });
    expect(outPost.status).toBe(403);
    const outCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM v11_pending_agent_messages WHERE org_id = ? AND employee_id = ?`,
    )
      .bind(orgId, outsider.id)
      .first<{ n: number }>();
    expect(outCount?.n).toBe(0);
  });

  it("handles MCP 2.0 events/*, approval.requested fanout, and deleteEmployee subscription cleanup", async () => {
    const queued: unknown[] = [];
    const e = withEnv({
      AGENT_DELIVERY: {
        send: async (msg: unknown) => {
          queued.push(msg);
        },
        sendBatch: async (batch: Array<{ body: unknown }>) => {
          for (const item of batch) queued.push(item.body);
        },
      },
    });
    const { store, org } = await createStudio("M3 Int Events");
    const orgId = org.id;
    const ownerId = org.createdByUserId;
    const roomA = (await store.createRoom(orgId, { name: "Room A2", departmentId: null })).id;
    const roomB = (await store.createRoom(orgId, { name: "Room B2", departmentId: null })).id;
    const emp = await hireWithEmployeeRole(store, orgId, ownerId, "Events Bot");
    await roomStub(orgId, roomA).join({
      orgId,
      roomId: roomA,
      actorType: "human",
      actorId: ownerId,
      employeeId: emp.id,
    });
    const cookieHeaders = await seedCookieHeaders(orgId, ownerId, "owner-ev");

    const tokARes = await apiFetch(e, `/orgs/${orgId}/tokens`, {
      method: "POST",
      headers: cookieHeaders,
      json: {
        actor_type: "employee",
        employee_id: emp.id,
        room_id: roomA,
        name: "room-a",
        scopes: ["room.read"],
      },
    });
    expect(tokARes.status).toBe(201);
    const tokA = (await tokARes.json()) as { token: string };

    const tokBRes = await apiFetch(e, `/orgs/${orgId}/tokens`, {
      method: "POST",
      headers: cookieHeaders,
      json: {
        actor_type: "employee",
        employee_id: emp.id,
        room_id: roomB,
        name: "room-b",
        scopes: ["room.read"],
      },
    });
    const tokB = (await tokBRes.json()) as { token: string };

    // Unauthenticated events/list -> 401 + WWW-Authenticate
    const unauth = await apiFetch(e, "/mcp", {
      method: "POST",
      json: { jsonrpc: "2.0", id: 1, method: "events/list", params: {} },
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("oauth-protected-resource");

    // Authenticated events/list
    const listRes = await apiFetch(e, "/mcp", {
      method: "POST",
      token: tokA.token,
      json: { jsonrpc: "2.0", id: 2, method: "events/list", params: {} },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { result: { events: string[] } };
    expect(listed.result.events).toContain("room.message.mentioned");
    expect(listed.result.events).toContain("approval.requested");

    // Cross-room subscribe -> 403
    const crossSub = await apiFetch(e, "/mcp", {
      method: "POST",
      token: tokA.token,
      json: {
        jsonrpc: "2.0",
        id: 3,
        method: "events/subscribe",
        params: {
          room_id: roomB,
          events: ["room.message.created"],
          callback_url: "https://hooks.example.org/mcp",
        },
      },
    });
    expect(crossSub.status).toBe(403);

    // Stub globalThis.fetch for DoH + challenge echo
    const origFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (
        url.includes("dns-query") ||
        url.includes("cloudflare-dns.com") ||
        url.includes("dns.google")
      ) {
        return Response.json({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] });
      }
      if (url.startsWith("https://hooks.example.org/mcp")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { challenge?: string };
        return Response.json({ challenge: parsed.challenge });
      }
      return origFetch(input, init);
    });
    onTestFinished(() => spy.mockRestore());

    const subRes = await apiFetch(e, "/mcp", {
      method: "POST",
      token: tokA.token,
      json: {
        jsonrpc: "2.0",
        id: 4,
        method: "events/subscribe",
        params: {
          events: ["approval.requested", "room.message.created"],
          callback_url: "https://hooks.example.org/mcp",
        },
      },
    });
    expect(subRes.status).toBe(200);
    const sub = (await subRes.json()) as { result: { subscription_id: string; secret: string } };
    expect(sub.result.subscription_id).toMatch(/^mcpsub_/);
    expect(sub.result.secret).toMatch(/^whsec_/);

    // authorizeRoomAction creates a new pending approval -> enqueues approval.requested
    const authz = await authorizeRoomAction(e, {
      orgId,
      roomId: roomA,
      actorId: emp.id,
      action: "external",
      target: "https://hooks.example.org/out",
    });
    expect(authz).toBe(false);
    expect(
      queued.some(
        (m) =>
          (m as { kind?: string; event_type?: string; subscription_id?: string }).kind ===
            "v11_mcp_event_delivery" &&
          (m as { event_type?: string }).event_type === "approval.requested" &&
          (m as { subscription_id?: string }).subscription_id === sub.result.subscription_id,
      ),
    ).toBe(true);

    // Cross-room unsubscribe -> 403
    const crossUnsub = await apiFetch(e, "/mcp", {
      method: "POST",
      token: tokB.token,
      json: {
        jsonrpc: "2.0",
        id: 5,
        method: "events/unsubscribe",
        params: { subscription_id: sub.result.subscription_id },
      },
    });
    expect(crossUnsub.status).toBe(403);

    // Matching-room unsubscribe -> 200
    const unsub = await apiFetch(e, "/mcp", {
      method: "POST",
      token: tokA.token,
      json: {
        jsonrpc: "2.0",
        id: 6,
        method: "events/unsubscribe",
        params: { subscription_id: sub.result.subscription_id },
      },
    });
    expect(unsub.status).toBe(200);

    // deleteEmployee removes subscription rows completely
    const delRes = await apiFetch(e, `/orgs/${orgId}/employees/${emp.id}`, {
      method: "DELETE",
      headers: cookieHeaders,
    });
    expect(delRes.status).toBe(200);
    const remaining = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM v11_mcp_event_subscriptions WHERE org_id = ? AND employee_id = ?`,
    )
      .bind(orgId, emp.id)
      .first<{ n: number }>();
    expect(remaining?.n).toBe(0);
  });
});
