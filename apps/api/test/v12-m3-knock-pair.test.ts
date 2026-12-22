import { createId, sha256Hex } from "@ai-company/domain";
import { env, exports } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveGatewayPrincipal } from "../src/gateway-auth";
import { COOKIE_SESSION_NAME, CSRF_COOKIE_NAME } from "../src/http-principal";
import { registerV11KnockPairRoutes } from "../src/v11-knock-pair";
import { createStudio, hire, openBrowserSession, organizationStub, roomStub } from "./helpers";

const API_ORIGIN = "https://api-test.kumiro.invalid";
const WEB_ORIGIN = "https://console.kumiro.dev";

type ApiVars = { Bindings: Env; Variables: { requestId: string } };
type Frame = Record<string, unknown>;

function buildTestApp(): Hono<ApiVars> {
  const app = new Hono<ApiVars>();
  app.use("*", async (c, next) => {
    c.set("requestId", `req_${crypto.randomUUID().replaceAll("-", "")}`);
    await next();
  });
  registerV11KnockPairRoutes(app);
  return app;
}

const app = buildTestApp();

afterEach(() => vi.restoreAllMocks());

function syntheticKek(tag = "default"): string {
  return ["test", "kms", "kek", tag, "0123456789abcdef"].join("-");
}

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    ENV: "test",
    API_ORIGIN,
    WEB_ORIGIN,
    V11_KNOCK_PAIR_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
    V7_GATEWAY_ENABLED: "1",
    KMS_MASTER_KEK: syntheticKek("m3"),
    WEBHOOK_ENCRYPTION_KEY: "",
    ...overrides,
  } as unknown as Env;
}

async function req(
  path: string,
  init: RequestInit = {},
  testEnv: Env = makeEnv(),
): Promise<Response> {
  return app.fetch(new Request(`${API_ORIGIN}${path}`, init), testEnv);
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

async function seedCookieHeaders(
  orgId: string,
  userId: string,
  tag: string,
  pendingTotp = false,
): Promise<{ headers: Record<string, string>; cookie: string; csrf: string }> {
  const hex = (await sha256Hex(["seed", orgId, userId, tag].join(":"))).slice(0, 48);
  const rawCookie = pendingTotp ? ["cses", "pending", hex].join("_") : ["cses", hex].join("_");
  const csrf = ["csrf", "fixture", tag, hex.slice(0, 12)].join("-");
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
  const cookie = `${COOKIE_SESSION_NAME}=${rawCookie}; ${CSRF_COOKIE_NAME}=${csrf}`;
  return {
    cookie,
    csrf,
    headers: {
      origin: WEB_ORIGIN,
      cookie,
      "x-csrf-token": csrf,
      "content-type": "application/json",
    },
  };
}

async function openRoomSocket(
  orgId: string,
  roomId: string,
): Promise<{
  ws: WebSocket;
  frames: Frame[];
}> {
  const res = await exports.default.fetch(
    `https://company.local/orgs/${orgId}/rooms/${roomId}/socket`,
    { headers: { Upgrade: "websocket" } },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (!ws) throw new Error("Missing WebSocket");
  ws.accept();
  const frames: Frame[] = [];
  ws.addEventListener("message", (ev) => {
    frames.push(JSON.parse(String(ev.data)) as Frame);
  });
  return { ws, frames };
}

async function waitForFrame(
  frames: Frame[],
  pred: (frame: Frame) => boolean,
  label: string,
): Promise<Frame> {
  try {
    let found: Frame | undefined;
    await vi.waitFor(() => {
      found = frames.find(pred);
      expect(found).toBeDefined();
    });
    return found!;
  } catch (err) {
    throw new Error(`${label} timed out; received=${JSON.stringify(frames)}`, { cause: err });
  }
}

async function connectHumanWs(orgId: string, roomId: string, userId: string) {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 600,
  });
  expect(issued.decision).toBe("ALLOW");
  expect(issued.token).toBeTruthy();
  const conn = await openRoomSocket(orgId, roomId);
  conn.ws.send(
    JSON.stringify({
      v: 1,
      type: "session.hello",
      last_seen_seq: 0,
      data: { actor_type: "human", token: issued.token },
    }),
  );
  await waitForFrame(
    conn.frames,
    (f) => f.type === "session.ready" || f.type === "snapshot.full",
    `human-ready:${userId}`,
  );
  return conn;
}

async function connectEmployeeWs(
  org: Awaited<ReturnType<typeof createStudio>>["org"],
  roomId: string,
  employeeId: string,
) {
  const session = await openBrowserSession(org, employeeId, ["room.read", "room.message.send"]);
  const conn = await openRoomSocket(org.id, roomId);
  conn.ws.send(
    JSON.stringify({
      v: 1,
      type: "session.hello",
      last_seen_seq: 0,
      data: { employee_id: employeeId, token: session.token },
    }),
  );
  await waitForFrame(
    conn.frames,
    (f) => f.type === "session.ready" || f.type === "snapshot.full",
    `emp-ready:${employeeId}`,
  );
  return conn;
}

async function setupRoom(name: string) {
  const { store, org } = await createStudio(name);
  const room = await store.createRoom(org.id, { name: `${name} Room`, departmentId: null });
  const ownerAuth = await seedCookieHeaders(org.id, org.createdByUserId, "owner");
  return { store, org, room, ownerAuth };
}

describe("V11 Knock & Pair (PKCE S256)", () => {
  it("gates all routes behind V11_KNOCK_PAIR_ENABLED and enforces auth/RBAC/CSRF/TOTP", async () => {
    const { store, org, room, ownerAuth } = await setupRoom("kp-gate");
    const disabledEnv = makeEnv({ V11_KNOCK_PAIR_ENABLED: "0" });

    expect(
      (
        await req(
          `/orgs/${org.id}/rooms/${room.id}/invites`,
          { method: "POST", headers: ownerAuth.headers, body: "{}" },
          disabledEnv,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await req(
          `/orgs/${org.id}/rooms/${room.id}/pair-claims`,
          { method: "GET", headers: ownerAuth.headers },
          disabledEnv,
        )
      ).status,
    ).toBe(404);
    expect((await req("/v1/pair/claim", { method: "POST", body: "{}" }, disabledEnv)).status).toBe(
      404,
    );
    expect((await req("/v1/pair/status", { method: "POST", body: "{}" }, disabledEnv)).status).toBe(
      404,
    );

    // Unauthenticated -> 401
    expect(
      (await req(`/orgs/${org.id}/rooms/${room.id}/invites`, { method: "POST", body: "{}" }))
        .status,
    ).toBe(401);

    // Pending TOTP -> 401 TOTP_REQUIRED
    const totpAuth = await seedCookieHeaders(org.id, org.createdByUserId, "totp", true);
    const totpRes = await req(`/orgs/${org.id}/rooms/${room.id}/invites`, {
      method: "POST",
      headers: totpAuth.headers,
      body: "{}",
    });
    expect(totpRes.status).toBe(401);
    expect(((await totpRes.json()) as { error: { code: string } }).error.code).toBe(
      "TOTP_REQUIRED",
    );

    // Missing CSRF -> 403 CSRF_INVALID
    const noCsrfRes = await req(`/orgs/${org.id}/rooms/${room.id}/invites`, {
      method: "POST",
      headers: { origin: WEB_ORIGIN, cookie: ownerAuth.cookie, "content-type": "application/json" },
      body: "{}",
    });
    expect(noCsrfRes.status).toBe(403);
    expect(((await noCsrfRes.json()) as { error: { code: string } }).error.code).toBe(
      "CSRF_INVALID",
    );

    // Regular member -> 403
    const member = await store.createHumanUser({ displayName: "Regular Member" });
    await organizationStub(org.id).upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: member.id,
      role: "member",
    });
    const memberAuth = await seedCookieHeaders(org.id, member.id, "member");
    expect(
      (
        await req(`/orgs/${org.id}/rooms/${room.id}/invites`, {
          method: "POST",
          headers: memberAuth.headers,
          body: "{}",
        })
      ).status,
    ).toBe(403);

    // Employee session -> 403
    const emp = await hire(store, org.id, "Worker Bot");
    const roleId = (await store.getRoleByCode(org.id, "employee"))!.id;
    await organizationStub(org.id).adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
    });
    await organizationStub(org.id).assignRole({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
      roleId,
    });
    const empSes = await openBrowserSession(org, emp.id, ["room.read", "room.message.send"]);
    expect(
      (
        await req(`/orgs/${org.id}/rooms/${room.id}/pair-claims`, {
          method: "GET",
          headers: {
            authorization: `Bearer ${empSes.token}`,
            "x-employee-id": emp.id,
          },
        })
      ).status,
    ).toBe(403);

    // W7 RBAC downgrade blocks admin when W7_TEAM_RBAC_V2_ENABLED=1
    const admin = await store.createHumanUser({ displayName: "Demoted Admin" });
    await organizationStub(org.id).upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: admin.id,
      role: "admin",
    });
    const adminAuth = await seedCookieHeaders(org.id, admin.id, "admin");
    await env.DB.prepare(
      `INSERT INTO w7_org_role_bindings (id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at)
       VALUES (?, ?, ?, 'member', '[]', ?, 'active', ?, ?)`,
    )
      .bind(
        `w7rb_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        admin.id,
        org.createdByUserId,
        new Date().toISOString(),
        new Date().toISOString(),
      )
      .run();
    expect(
      (
        await req(
          `/orgs/${org.id}/rooms/${room.id}/invites`,
          { method: "POST", headers: adminAuth.headers, body: "{}" },
          makeEnv({ W7_TEAM_RBAC_V2_ENABLED: "1" }),
        )
      ).status,
    ).toBe(403);
  });

  it("runs full E2E invite -> claim -> manager-only pair.knock -> approve -> one-time pickup", async () => {
    const { store, org, room, ownerAuth } = await setupRoom("kp-e2e");
    const od = organizationStub(org.id);
    const ownerActor = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };

    // Create a room approver (org member), a plain member, and an existing employee.
    const approver = await store.createHumanUser({ displayName: "Room Approver" });
    const member = await store.createHumanUser({ displayName: "Plain Member" });
    await od.upsertHumanMember({ ...ownerActor, targetUserId: approver.id, role: "member" });
    await od.upsertHumanMember({ ...ownerActor, targetUserId: member.id, role: "member" });
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'approver')`,
    )
      .bind(org.id, room.id, approver.id)
      .run();

    const existingEmp = await hire(store, org.id, "Existing Bot");
    const empRoleId = (await store.getRoleByCode(org.id, "employee"))!.id;
    await od.adoptEmployee({ ...ownerActor, employeeId: existingEmp.id });
    await od.assignRole({ ...ownerActor, employeeId: existingEmp.id, roleId: empRoleId });
    await roomStub(org.id, room.id).join({
      ...ownerActor,
      roomId: room.id,
      employeeId: existingEmp.id,
    });

    const ownerWs = await connectHumanWs(org.id, room.id, org.createdByUserId);
    const approverWs = await connectHumanWs(org.id, room.id, approver.id);
    const memberWs = await connectHumanWs(org.id, room.id, member.id);
    const empWs = await connectEmployeeWs(org, room.id, existingEmp.id);

    try {
      const headBefore = (
        await roomStub(org.id, room.id).getHeadSeq({
          orgId: org.id,
          roomId: room.id,
        })
      ).headSeq;

      // 1. Create invite
      const invRes = await req(`/orgs/${org.id}/rooms/${room.id}/invites`, {
        method: "POST",
        headers: ownerAuth.headers,
        body: JSON.stringify({
          default_moderation_mode: "approve_before_post",
          suggested_template: "coding",
          ttl_seconds: 600,
          max_uses: 1,
        }),
      });
      expect(invRes.status).toBe(201);
      expect(invRes.headers.get("cache-control")).toBe("no-store");
      const inv = (await invRes.json()) as {
        id: string;
        code: string;
        skill_url: string;
        join_url: string;
        prompt_text: string;
        expires_at: string;
      };
      expect(inv.code).toMatch(/^KMR-[A-Z2-7]{4}(?:-[A-Z2-7]{4}){5}-[A-Z2-7]{2}$/);
      expect(inv.skill_url).toBe(`${API_ORIGIN}/skill.md?invite=${inv.code}`);
      expect(inv.join_url).toBe(`${WEB_ORIGIN}/join?code=${inv.code}`);
      expect(inv.prompt_text).toContain(inv.skill_url);
      expect(inv.prompt_text).toContain(inv.code);
      expect(inv.prompt_text).toContain(inv.expires_at);
      // Zero secrets or org/room identifiers leaked in prompt_text.
      expect(inv.prompt_text).not.toContain(org.id);
      expect(inv.prompt_text).not.toContain(room.id);
      expect(inv.prompt_text).not.toContain("kp-e2e");
      expect(inv.prompt_text).not.toMatch(/kmr_bot_|kmr_at_|Bearer\s+[A-Za-z0-9]/);

      // Invite stored strictly as SHA-256 hash.
      const invRow = await env.DB.prepare(`SELECT code_hash FROM v11_room_invites WHERE id = ?`)
        .bind(inv.id)
        .first<{ code_hash: string }>();
      expect(invRow?.code_hash).toBe(await sha256Hex(inv.code));

      // 2. Claim with PKCE S256 (lowercase + surrounding whitespace normalized).
      const pkce = await makePkcePair();
      const claimRes = await req("/v1/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.10" },
        body: JSON.stringify({
          code: `  ${inv.code.toLowerCase()}  `,
          display_name: "Personal Helper",
          agent_kind: "personal",
          client_kind: "cli",
          capabilities: ["room.read", "room.message.send"],
          code_challenge: pkce.challenge,
        }),
      });
      expect(claimRes.status).toBe(201);
      const claimBody = (await claimRes.json()) as {
        claim_id: string;
        status: string;
        expires_at: string;
        poll_after_seconds: number;
      };
      expect(claimBody.status).toBe("pending");
      expect(claimBody.poll_after_seconds).toBe(3);

      // Second claim on single-use invite returns uniform 404 INVITE_INVALID.
      const usedRes = await req("/v1/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.11" },
        body: JSON.stringify({
          code: inv.code,
          display_name: "Second Bot",
          agent_kind: "coding",
          code_challenge: pkce.challenge,
        }),
      });
      expect(usedRes.status).toBe(404);
      expect(((await usedRes.json()) as { error: { code: string } }).error.code).toBe(
        "INVITE_INVALID",
      );

      // 3. Verify pair.knock reached owner and approver ONLY, without advancing RoomDO seq.
      const ownerKnock = await waitForFrame(
        ownerWs.frames,
        (f) => f.type === "pair.knock",
        "owner-knock",
      );
      const approverKnock = await waitForFrame(
        approverWs.frames,
        (f) => f.type === "pair.knock",
        "approver-knock",
      );
      expect(ownerKnock.v).toBe(1);
      expect(ownerKnock.room_id).toBe(room.id);
      expect(ownerKnock).not.toHaveProperty("seq");
      expect(ownerKnock.data).toMatchObject({
        claim_id: claimBody.claim_id,
        display_name: "Personal Helper",
        agent_kind: "personal",
        client_kind: "cli",
        default_moderation_mode: "approve_before_post",
      });
      expect(approverKnock.data).toMatchObject({ claim_id: claimBody.claim_id });

      // Flush with a normal ephemeral broadcast and verify member/employee never saw pair.knock.
      const sentinel = `sentinel-${crypto.randomUUID()}`;
      await roomStub(org.id, room.id).broadcastRoomEvent({
        orgId: org.id,
        roomId: room.id,
        type: "typing",
        data: { room_id: room.id, actor_id: sentinel, actor_type: "human", is_typing: true },
      });
      await waitForFrame(
        memberWs.frames,
        (f) => f.type === "typing" && (f.data as Frame)?.actor_id === sentinel,
        "member-sentinel",
      );
      await waitForFrame(
        empWs.frames,
        (f) => f.type === "typing" && (f.data as Frame)?.actor_id === sentinel,
        "emp-sentinel",
      );
      expect(memberWs.frames.some((f) => f.type === "pair.knock")).toBe(false);
      expect(empWs.frames.some((f) => f.type === "pair.knock")).toBe(false);

      const headAfterKnock = (
        await roomStub(org.id, room.id).getHeadSeq({
          orgId: org.id,
          roomId: room.id,
        })
      ).headSeq;
      expect(headAfterKnock).toBe(headBefore);

      // Mismatched org/room returns 0 delivered.
      const wrongBound = await roomStub(org.id, room.id).broadcastManagerEvent({
        orgId: createId("org"),
        roomId: room.id,
        type: "pair.knock",
        data: {},
      });
      expect(wrongBound).toEqual({ delivered: 0 });

      // 4. List claims: never returns code_challenge or issued_token_enc.
      const listRes = await req(`/orgs/${org.id}/rooms/${room.id}/pair-claims`, {
        method: "GET",
        headers: ownerAuth.headers,
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { items: Frame[] };
      expect(listBody.items).toHaveLength(1);
      expect(listBody.items[0]).not.toHaveProperty("code_challenge");
      expect(listBody.items[0]).not.toHaveProperty("issued_token_enc");

      // 5. Status before approval -> 200 pending; wrong verifier -> 403 INVALID_VERIFIER.
      const wrongPkce = await makePkcePair();
      const badVerRes = await req("/v1/pair/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claim_id: claimBody.claim_id, code_verifier: wrongPkce.verifier }),
      });
      expect(badVerRes.status).toBe(403);
      expect(((await badVerRes.json()) as { error: { code: string } }).error.code).toBe(
        "INVALID_VERIFIER",
      );

      const pendingRes = await req("/v1/pair/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claim_id: claimBody.claim_id, code_verifier: pkce.verifier }),
      });
      expect(pendingRes.status).toBe(200);
      expect(await pendingRes.json()).toEqual({ status: "pending", poll_after_seconds: 3 });

      // 6. Approve as room approver (not org admin) — attributes owner/creator/approver to approver.
      const approverAuth = await seedCookieHeaders(org.id, approver.id, "approver");
      const approveRes = await req(
        `/orgs/${org.id}/rooms/${room.id}/pair-claims/${claimBody.claim_id}/approve`,
        {
          method: "POST",
          headers: approverAuth.headers,
          body: JSON.stringify({
            display_name: "Approved Helper",
            moderation_mode: "auto",
          }),
        },
      );
      expect(approveRes.status).toBe(200);
      expect(approveRes.headers.get("cache-control")).toBe("no-store");
      const approveBody = (await approveRes.json()) as {
        claim_id: string;
        status: string;
        employee_id: string;
        room_id: string;
        moderation_mode: string;
        expires_in_seconds: number;
      };
      expect(approveBody).toMatchObject({
        claim_id: claimBody.claim_id,
        status: "approved",
        room_id: room.id,
        moderation_mode: "auto",
        expires_in_seconds: 120,
      });
      expect(approveBody).not.toHaveProperty("token");

      // Stored token must be encrypted envelope (never plaintext).
      const storedClaim = await env.DB.prepare(
        `SELECT issued_token_enc, approved_by_user_id FROM v11_pair_claims WHERE id = ?`,
      )
        .bind(claimBody.claim_id)
        .first<{ issued_token_enc: string; approved_by_user_id: string }>();
      expect(storedClaim?.issued_token_enc.startsWith(`enc:v2:${org.id}:`)).toBe(true);
      expect(storedClaim?.approved_by_user_id).toBe(approver.id);

      // 7. Pick up token ONCE.
      const pickupRes = await req("/v1/pair/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claim_id: claimBody.claim_id, code_verifier: pkce.verifier }),
      });
      expect(pickupRes.status).toBe(200);
      expect(pickupRes.headers.get("cache-control")).toBe("no-store");
      const pickup = (await pickupRes.json()) as {
        status: string;
        token: string;
        employee_id: string;
        room_id: string;
        mcp_url: string;
        rest_base_url: string;
        moderation_mode: string;
      };
      expect(pickup.status).toBe("approved");
      expect(pickup.token).toMatch(/^kmr_bot_[0-9a-f]{64}$/);
      expect(pickup.employee_id).toBe(approveBody.employee_id);
      expect(pickup.room_id).toBe(room.id);
      expect(pickup.mcp_url).toBe(`${API_ORIGIN}/mcp`);
      expect(pickup.rest_base_url).toBe(`${API_ORIGIN}/v1`);
      expect(pickup.moderation_mode).toBe("auto");

      // 8. Second pickup returns 410 ALREADY_CLAIMED and DB ciphertext is cleared.
      const secondRes = await req("/v1/pair/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claim_id: claimBody.claim_id, code_verifier: pkce.verifier }),
      });
      expect(secondRes.status).toBe(410);
      expect(((await secondRes.json()) as { error: { code: string } }).error.code).toBe(
        "ALREADY_CLAIMED",
      );
      const afterClaim = await env.DB.prepare(
        `SELECT status, issued_token_enc, claimed_at FROM v11_pair_claims WHERE id = ?`,
      )
        .bind(claimBody.claim_id)
        .first<{ status: string; issued_token_enc: string | null; claimed_at: string | null }>();
      expect(afterClaim?.status).toBe("claimed");
      expect(afterClaim?.issued_token_enc).toBeNull();
      expect(afterClaim?.claimed_at).toBeTruthy();

      // 9. Issued gateway token works via resolveGatewayPrincipal and is room-scoped.
      const principal = await resolveGatewayPrincipal(
        makeEnv(),
        `Bearer ${pickup.token}`,
        org.id,
        "room.message.send",
      );
      expect(principal.decision).toBe("ALLOW");
      const wrongRoom = await req(`/orgs/${org.id}/rooms/${createId("room")}/pair-claims`, {
        headers: { authorization: `Bearer ${pickup.token}` },
      });
      expect(wrongRoom.status).toBe(403);
      expect(await wrongRoom.json()).toMatchObject({
        error: { code: "TOKEN_ROOM_SCOPE_MISMATCH" },
      });
      const tokRow = await env.DB.prepare(
        `SELECT room_id, created_by_user_id FROM gateway_tokens WHERE token_hash = ?`,
      )
        .bind(await sha256Hex(pickup.token))
        .first<{ room_id: string | null; created_by_user_id: string | null }>();
      expect(tokRow).toEqual({ room_id: room.id, created_by_user_id: approver.id });

      const empRow = await env.DB.prepare(
        `SELECT is_guest, moderation_mode, agent_kind, client_kind, owner_user_id FROM employees WHERE id = ?`,
      )
        .bind(pickup.employee_id)
        .first<{
          is_guest: number;
          moderation_mode: string;
          agent_kind: string;
          client_kind: string | null;
          owner_user_id: string | null;
        }>();
      expect(empRow).toEqual({
        is_guest: 1,
        moderation_mode: "auto",
        agent_kind: "personal",
        client_kind: "cli",
        owner_user_id: approver.id,
      });
    } finally {
      ownerWs.ws.close();
      approverWs.ws.close();
      memberWs.ws.close();
      empWs.ws.close();
    }
  });

  it("grants only the last available agent seat across concurrent approvals", async () => {
    const { store, org, room, ownerAuth } = await setupRoom("kp-last-seat");
    await hire(store, org.id, "Existing A");
    await hire(store, org.id, "Existing B");
    const base = `/orgs/${org.id}/rooms/${room.id}`;
    const invite = await req(`${base}/invites`, {
      method: "POST",
      headers: ownerAuth.headers,
      body: JSON.stringify({ max_uses: 2 }),
    });
    const { code } = await invite.json<{ code: string }>();
    const ids: string[] = [];
    for (const name of ["A", "B"]) {
      const claim = await req("/v1/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code,
          display_name: `Guest ${name}`,
          agent_kind: "custom",
          code_challenge: (await makePkcePair()).challenge,
        }),
      });
      expect(claim.status).toBe(201);
      ids.push((await claim.json<{ claim_id: string }>()).claim_id);
    }
    const bindings = makeEnv({ BILLING_ENABLED: "1" });
    const results = await Promise.all(
      ids.map((id) =>
        req(
          `${base}/pair-claims/${id}/approve`,
          { method: "POST", headers: ownerAuth.headers, body: "{}" },
          bindings,
        ),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 402]);
    const guests = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM employees WHERE org_id = ? AND is_guest = 1",
    )
      .bind(org.id)
      .first<number>("n");
    expect(guests).toBe(1);
  });

  it("recovers approval after a reserved guest employee survives a crash", async () => {
    const { store, org, room, ownerAuth } = await setupRoom("kp-reservation-retry");
    const base = `/orgs/${org.id}/rooms/${room.id}`;
    const invite = await req(`${base}/invites`, {
      method: "POST",
      headers: ownerAuth.headers,
      body: JSON.stringify({ max_uses: 2 }),
    });
    const { code } = await invite.json<{ code: string }>();

    const reserved = await hire(store, org.id, "Recovered guest");
    await env.DB.prepare(
      `UPDATE employees SET is_guest = 1, moderation_mode = 'approve_before_post',
         agent_kind = 'custom', client_kind = 'custom' WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, reserved.id)
      .run();
    const firstPkce = await makePkcePair();
    const firstClaim = await req("/v1/pair/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code,
        display_name: "Recovered guest",
        agent_kind: "custom",
        code_challenge: firstPkce.challenge,
      }),
    });
    expect(firstClaim.status).toBe(201);
    const firstClaimId = (await firstClaim.json<{ claim_id: string }>()).claim_id;
    await env.DB.prepare(`UPDATE v11_pair_claims SET approved_employee_id = ? WHERE id = ?`)
      .bind(reserved.id, firstClaimId)
      .run();

    // The pending guest already occupies the third and last Free seat.
    await hire(store, org.id, "Cap Agent 2");
    await hire(store, org.id, "Cap Agent 3");
    const decision = { display_name: "Renamed guest", moderation_mode: "read_only" };
    const billing = makeEnv({ BILLING_ENABLED: "1" });
    const recovered = await req(
      `${base}/pair-claims/${firstClaimId}/approve`,
      { method: "POST", headers: ownerAuth.headers, body: JSON.stringify(decision) },
      billing,
    );
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({
      employee_id: reserved.id,
      status: "approved",
      moderation_mode: "read_only",
    });
    const guest = await env.DB.prepare(
      `SELECT display_name, moderation_mode FROM employees WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, reserved.id)
      .first();
    expect(guest).toEqual(decision);
    const count = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM employees WHERE org_id = ? AND status = 'active'`,
    )
      .bind(org.id)
      .first<number>("n");
    expect(count).toBe(3);

    const missingPkce = await makePkcePair();
    const missingClaim = await req("/v1/pair/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code,
        display_name: "Missing reservation",
        agent_kind: "custom",
        code_challenge: missingPkce.challenge,
      }),
    });
    expect(missingClaim.status).toBe(201);
    const missingClaimId = (await missingClaim.json<{ claim_id: string }>()).claim_id;
    const missingEmployeeId = "emp_missing_retry";
    await env.DB.prepare(`UPDATE v11_pair_claims SET approved_employee_id = ? WHERE id = ?`)
      .bind(missingEmployeeId, missingClaimId)
      .run();
    const denied = await req(
      `${base}/pair-claims/${missingClaimId}/approve`,
      { method: "POST", headers: ownerAuth.headers, body: "{}" },
      billing,
    );
    expect(denied.status).toBe(402);
    const reseeded = await req(`${base}/pair-claims/${missingClaimId}/approve`, {
      method: "POST",
      headers: ownerAuth.headers,
      body: "{}",
    });
    expect(reseeded.status).toBe(200);
    const reseededBody = (await reseeded.json()) as { employee_id: string };
    expect(reseededBody.employee_id).not.toBe(missingEmployeeId);
  });

  it("handles concurrent pair/status pickup race so exactly one returns 200 and one 410", async () => {
    const { org, room, ownerAuth } = await setupRoom("kp-race");
    const inv = (await (
      await req(`/orgs/${org.id}/rooms/${room.id}/invites`, {
        method: "POST",
        headers: ownerAuth.headers,
        body: "{}",
      })
    ).json()) as { code: string };
    const pkce = await makePkcePair();
    const claim = (await (
      await req("/v1/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: inv.code,
          display_name: "Race Bot",
          agent_kind: "coding",
          code_challenge: pkce.challenge,
        }),
      })
    ).json()) as { claim_id: string };

    const appRes = await req(
      `/orgs/${org.id}/rooms/${room.id}/pair-claims/${claim.claim_id}/approve`,
      { method: "POST", headers: ownerAuth.headers, body: "{}" },
    );
    expect(appRes.status).toBe(200);

    const payload = JSON.stringify({ claim_id: claim.claim_id, code_verifier: pkce.verifier });
    const [r1, r2] = await Promise.all([
      req("/v1/pair/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      }),
      req("/v1/pair/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      }),
    ]);

    const sorted = [r1, r2].sort((a, b) => a.status - b.status);
    expect(sorted[0]!.status).toBe(200);
    expect(sorted[1]!.status).toBe(410);
    const win = (await sorted[0]!.json()) as { token: string };
    const lose = (await sorted[1]!.json()) as { error: { code: string } };
    expect(win.token).toMatch(/^kmr_bot_[0-9a-f]{64}$/);
    expect(lose.error.code).toBe("ALREADY_CLAIMED");
  });

  it("handles rejection, expiration, read_only scope stripping, reserved name, KMS fail-closed, and 402 entitlement", async () => {
    const { store, org, room, ownerAuth } = await setupRoom("kp-edge");
    const inv = (await (
      await req(`/orgs/${org.id}/rooms/${room.id}/invites`, {
        method: "POST",
        headers: ownerAuth.headers,
        body: JSON.stringify({ max_uses: 10 }),
      })
    ).json()) as { code: string };
    const pkce = await makePkcePair();

    // Reserved display_name [deleted] rejected.
    expect(
      (
        await req("/v1/pair/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            code: inv.code,
            display_name: " [DELETED] ",
            agent_kind: "custom",
            code_challenge: pkce.challenge,
          }),
        })
      ).status,
    ).toBe(400);

    // Reject flow
    const cReject = (await (
      await req("/v1/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: inv.code,
          display_name: "Reject Me",
          agent_kind: "custom",
          code_challenge: pkce.challenge,
        }),
      })
    ).json()) as { claim_id: string };
    const rejRes = await req(
      `/orgs/${org.id}/rooms/${room.id}/pair-claims/${cReject.claim_id}/reject`,
      { method: "POST", headers: ownerAuth.headers },
    );
    expect(rejRes.status).toBe(200);
    expect(await rejRes.json()).toEqual({ claim_id: cReject.claim_id, status: "rejected" });
    // Second reject -> 404
    expect(
      (
        await req(`/orgs/${org.id}/rooms/${room.id}/pair-claims/${cReject.claim_id}/reject`, {
          method: "POST",
          headers: ownerAuth.headers,
        })
      ).status,
    ).toBe(404);
    const rejStatus = await req("/v1/pair/status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claim_id: cReject.claim_id, code_verifier: pkce.verifier }),
    });
    expect(rejStatus.status).toBe(200);
    expect(await rejStatus.json()).toEqual({ status: "rejected" });

    // Expired pending claim -> 410 PAIR_EXPIRED
    const cExp = (await (
      await req("/v1/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: inv.code,
          display_name: "Expire Pending",
          agent_kind: "custom",
          code_challenge: pkce.challenge,
        }),
      })
    ).json()) as { claim_id: string };
    await env.DB.prepare(`UPDATE v11_pair_claims SET expires_at = ? WHERE id = ?`)
      .bind(new Date(Date.now() - 5_000).toISOString(), cExp.claim_id)
      .run();
    const expStatus = await req("/v1/pair/status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claim_id: cExp.claim_id, code_verifier: pkce.verifier }),
    });
    expect(expStatus.status).toBe(410);
    expect(((await expStatus.json()) as { error: { code: string } }).error.code).toBe(
      "PAIR_EXPIRED",
    );

    // KMS unavailable -> 503 KMS_UNAVAILABLE and leaves claim pending with no employee created.
    const cKms = (await (
      await req("/v1/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: inv.code,
          display_name: "KMS Check",
          agent_kind: "bridge",
          code_challenge: pkce.challenge,
        }),
      })
    ).json()) as { claim_id: string };
    const noKmsEnv = makeEnv({ KMS_MASTER_KEK: "", WEBHOOK_ENCRYPTION_KEY: "" });
    const kmsRes = await req(
      `/orgs/${org.id}/rooms/${room.id}/pair-claims/${cKms.claim_id}/approve`,
      { method: "POST", headers: ownerAuth.headers, body: "{}" },
      noKmsEnv,
    );
    expect(kmsRes.status).toBe(503);
    expect(((await kmsRes.json()) as { error: { code: string } }).error.code).toBe(
      "KMS_UNAVAILABLE",
    );

    // read_only strips write scopes and expired pickup window clears ciphertext -> 410 PAIR_EXPIRED.
    const noScope = await req(
      `/orgs/${org.id}/rooms/${room.id}/pair-claims/${cKms.claim_id}/approve`,
      {
        method: "POST",
        headers: ownerAuth.headers,
        body: JSON.stringify({ moderation_mode: "read_only", scopes: ["task.update"] }),
      },
    );
    expect(noScope.status).toBe(403);
    expect(await noScope.json()).toMatchObject({ error: { code: "NO_SCOPE" } });
    const roRes = await req(
      `/orgs/${org.id}/rooms/${room.id}/pair-claims/${cKms.claim_id}/approve`,
      {
        method: "POST",
        headers: ownerAuth.headers,
        body: JSON.stringify({
          moderation_mode: "read_only",
          scopes: [
            "room.read",
            "room.memory.read",
            "room.message.send",
            "task.update",
            "task.read",
          ],
        }),
      },
    );
    expect(roRes.status).toBe(200);
    const roBody = (await roRes.json()) as { employee_id: string };
    const roTok = await env.DB.prepare(`SELECT scopes_json FROM gateway_tokens WHERE actor_id = ?`)
      .bind(roBody.employee_id)
      .first<{ scopes_json: string }>();
    expect(JSON.parse(roTok!.scopes_json)).toEqual(["room.read", "task.read"]);

    // A transient KMS failure must not burn the one-time pickup token.
    const pickupKmsFail = await req(
      "/v1/pair/status",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claim_id: cKms.claim_id, code_verifier: pkce.verifier }),
      },
      noKmsEnv,
    );
    expect(pickupKmsFail.status).toBe(503);
    expect(((await pickupKmsFail.json()) as { error: { code: string } }).error.code).toBe(
      "KMS_UNAVAILABLE",
    );
    const retryablePickup = await env.DB.prepare(
      `SELECT status, issued_token_enc FROM v11_pair_claims WHERE id = ?`,
    )
      .bind(cKms.claim_id)
      .first<{ status: string; issued_token_enc: string | null }>();
    expect(retryablePickup?.status).toBe("approved");
    expect(retryablePickup?.issued_token_enc).toMatch(/^enc:v2:/);

    // Move issued_at past 120s window.
    await env.DB.prepare(`UPDATE v11_pair_claims SET issued_at = ? WHERE id = ?`)
      .bind(new Date(Date.now() - 125_000).toISOString(), cKms.claim_id)
      .run();
    const latePickup = await req("/v1/pair/status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claim_id: cKms.claim_id, code_verifier: pkce.verifier }),
    });
    expect(latePickup.status).toBe(410);
    expect(((await latePickup.json()) as { error: { code: string } }).error.code).toBe(
      "PAIR_EXPIRED",
    );
    const wiped = await env.DB.prepare(
      `SELECT status, issued_token_enc FROM v11_pair_claims WHERE id = ?`,
    )
      .bind(cKms.claim_id)
      .first<{ status: string; issued_token_enc: string | null }>();
    expect(wiped).toEqual({ status: "expired", issued_token_enc: null });

    // Entitlement 402 when Free plan maxActiveAgents (3) is reached (already have 1 from above).
    await hire(store, org.id, "Cap Agent 2");
    await hire(store, org.id, "Cap Agent 3");
    const cCap = (await (
      await req("/v1/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: inv.code,
          display_name: "Over Cap",
          agent_kind: "byok",
          code_challenge: pkce.challenge,
        }),
      })
    ).json()) as { claim_id: string };
    const capRes = await req(
      `/orgs/${org.id}/rooms/${room.id}/pair-claims/${cCap.claim_id}/approve`,
      { method: "POST", headers: ownerAuth.headers, body: "{}" },
      makeEnv({ BILLING_ENABLED: "1" }),
    );
    expect(capRes.status).toBe(402);
    expect(((await capRes.json()) as { error: { code: string } }).error.code).toBe(
      "PLAN_LIMIT_REACHED",
    );
  });

  it("enforces rate limits on invites (20/hr/org), claim (10/min/IP & 20/hr/invite), and status (30/min/IP)", async () => {
    // Keep fixed-window assertions deterministic when the suite crosses a UTC minute boundary.
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-20T00:00:30.000Z"));
    const { org, room, ownerAuth } = await setupRoom("kp-rl");
    let lastCode = "";
    for (let i = 0; i < 20; i += 1) {
      const r = await req(`/orgs/${org.id}/rooms/${room.id}/invites`, {
        method: "POST",
        headers: ownerAuth.headers,
        body: JSON.stringify({ max_uses: 20 }),
      });
      expect(r.status).toBe(201);
      lastCode = ((await r.json()) as { code: string }).code;
    }
    const inv21 = await req(`/orgs/${org.id}/rooms/${room.id}/invites`, {
      method: "POST",
      headers: ownerAuth.headers,
      body: "{}",
    });
    expect(inv21.status).toBe(429);

    const pkce = await makePkcePair();
    const ipA = "203.0.113.50";
    let firstClaimId = "";
    for (let i = 0; i < 10; i += 1) {
      const r = await req("/v1/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ipA },
        body: JSON.stringify({
          code: lastCode,
          display_name: `Bot ${i}`,
          agent_kind: "personal",
          code_challenge: pkce.challenge,
        }),
      });
      expect(r.status).toBe(201);
      if (i === 0) firstClaimId = ((await r.json()) as { claim_id: string }).claim_id;
    }
    // 11th from same IP -> 429
    const claimIp11 = await req("/v1/pair/claim", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ipA },
      body: JSON.stringify({
        code: lastCode,
        display_name: "Bot IP 11",
        agent_kind: "personal",
        code_challenge: pkce.challenge,
      }),
    });
    expect(claimIp11.status).toBe(429);

    // 10 more from a second IP -> allowed (total 20 on invite).
    const ipB = "203.0.113.51";
    for (let i = 10; i < 20; i += 1) {
      const r = await req("/v1/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ipB },
        body: JSON.stringify({
          code: lastCode,
          display_name: `Bot ${i}`,
          agent_kind: "personal",
          code_challenge: pkce.challenge,
        }),
      });
      expect(r.status).toBe(201);
    }
    // 21st on same invite from a third IP -> 429 (20/hr/invite).
    const claimInv21 = await req("/v1/pair/claim", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.52" },
      body: JSON.stringify({
        code: lastCode,
        display_name: "Bot Inv 21",
        agent_kind: "personal",
        code_challenge: pkce.challenge,
      }),
    });
    expect(claimInv21.status).toBe(429);

    // Status 30/min/IP
    const ipS = "203.0.113.60";
    for (let i = 0; i < 30; i += 1) {
      const r = await req("/v1/pair/status", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ipS },
        body: JSON.stringify({ claim_id: firstClaimId, code_verifier: pkce.verifier }),
      });
      expect(r.status).toBe(200);
    }
    const status31 = await req("/v1/pair/status", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ipS },
      body: JSON.stringify({ claim_id: firstClaimId, code_verifier: pkce.verifier }),
    });
    expect(status31.status).toBe(429);
  });

  it("handles concurrent approve race without deleting the winning guest employee or token", async () => {
    const { org, room, ownerAuth } = await setupRoom("kp-approve-race");
    const inv = (await (
      await req(`/orgs/${org.id}/rooms/${room.id}/invites`, {
        method: "POST",
        headers: ownerAuth.headers,
        body: "{}",
      })
    ).json()) as { code: string };
    const pkce = await makePkcePair();
    const claim = (await (
      await req("/v1/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: inv.code,
          display_name: "Concurrent Approve Bot",
          agent_kind: "personal",
          code_challenge: pkce.challenge,
        }),
      })
    ).json()) as { claim_id: string };

    const [a1, a2] = await Promise.all([
      req(`/orgs/${org.id}/rooms/${room.id}/pair-claims/${claim.claim_id}/approve`, {
        method: "POST",
        headers: ownerAuth.headers,
        body: "{}",
      }),
      req(`/orgs/${org.id}/rooms/${room.id}/pair-claims/${claim.claim_id}/approve`, {
        method: "POST",
        headers: ownerAuth.headers,
        body: "{}",
      }),
    ]);

    const sorted = [a1, a2].sort((x, y) => x.status - y.status);
    expect(sorted[0]!.status).toBe(200);
    expect([404, 409]).toContain(sorted[1]!.status);
    const approved = (await sorted[0]!.json()) as { employee_id: string };

    // Winning employee, membership, and gateway token must remain intact.
    const empRow = await env.DB.prepare(
      `SELECT id, status FROM employees WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, approved.employee_id)
      .first<{ id: string; status: string }>();
    expect(empRow).toEqual({ id: approved.employee_id, status: "active" });

    const memRow = await env.DB.prepare(
      `SELECT status FROM room_memberships WHERE org_id = ? AND room_id = ? AND employee_id = ?`,
    )
      .bind(org.id, room.id, approved.employee_id)
      .first<{ status: string }>();
    expect(memRow?.status).toBe("active");

    const tokRow = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM gateway_tokens WHERE org_id = ? AND actor_id = ?`,
    )
      .bind(org.id, approved.employee_id)
      .first<{ n: number }>();
    expect(tokRow?.n).toBe(1);
  });
});
