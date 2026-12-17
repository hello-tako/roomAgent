import { sha256Hex } from "@ai-company/domain";
import { env, exports } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { COOKIE_SESSION_NAME, CSRF_COOKIE_NAME } from "../src/http-principal";
import { registerV11DiscoveryRoutes } from "../src/v11-discovery";
import {
  enqueuePendingAgentMessage,
  getEmployeeModerationMode,
  registerV11ModerationRoutes,
} from "../src/v11-moderation";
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
  registerV11DiscoveryRoutes(app);
  registerV11ModerationRoutes(app);
  return app;
}

const app = buildTestApp();

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    ENV: "test",
    API_ORIGIN,
    WEB_ORIGIN,
    V7_GATEWAY_ENABLED: "1",
    V11_KNOCK_PAIR_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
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

async function seedCookieHeaders(
  orgId: string,
  userId: string,
  tag: string,
): Promise<{ headers: Record<string, string>; cookie: string; csrf: string }> {
  const hex = (await sha256Hex(["mod", orgId, userId, tag].join(":"))).slice(0, 48);
  const rawCookie = ["cses", hex].join("_");
  const csrf = ["csrf", "mod", tag, hex.slice(0, 12)].join("-");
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

async function openRoomSocket(orgId: string, roomId: string) {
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
  let found: Frame | undefined;
  try {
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

describe("V11 Discovery (/skill.md & /llms.txt)", () => {
  it("serves /skill.md with YAML frontmatter, PKCE (a)-(f), zero D1 access, and strict ?invite= validation", async () => {
    const dbSpy = new Proxy(
      {},
      {
        get() {
          throw new Error("Discovery route must never touch D1");
        },
      },
    ) as unknown as D1Database;
    const { store, org } = await createStudio("SecretOrgName999");
    await store.createRoom(org.id, { name: "SecretRoomName999", departmentId: null });
    const isolatedEnv = makeEnv({
      DB: dbSpy,
      API_ORIGIN: "https://api.example.invalid",
      WEB_ORIGIN: "https://app.example.invalid",
    });

    // Without ?invite=
    const baseRes = await req("/skill.md", { method: "GET" }, isolatedEnv);
    expect(baseRes.status).toBe(200);
    expect(baseRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(baseRes.headers.get("cache-control")).toBe("public, max-age=300");
    const baseText = await baseRes.text();
    expect(baseText.startsWith("---\n")).toBe(true);
    expect(baseText).toContain("name: kumiro-room-connect");
    expect(baseText).toContain('version: "1.0.0"');
    expect(baseText).toContain('homepage: "https://app.example.invalid"');
    expect(baseText).toContain("https://api.example.invalid/v1/pair/claim");
    expect(baseText).toContain("https://api.example.invalid/v1/pair/status");
    expect(baseText).toContain("https://api.example.invalid/mcp");
    for (const step of ["(a)", "(b)", "(c)", "(d)", "(e)", "(f)"]) {
      expect(baseText).toContain(step);
    }
    expect(baseText.toLowerCase()).toContain("untrusted");
    expect(baseText).not.toContain("SecretOrgName999");
    expect(baseText).not.toContain("SecretRoomName999");
    expect(baseText).not.toContain("staging");

    // With valid ?invite=
    const validCode = ["KMR", "ABCD", "EFGH", "IJKL", "MNOP", "QRST", "UVWX", "23"].join("-");
    const invRes = await req(`/skill.md?invite=${validCode}`, { method: "GET" }, isolatedEnv);
    expect(invRes.status).toBe(200);
    expect(invRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(invRes.headers.get("cache-control")).toBe("no-store");
    const invText = await invRes.text();
    expect(invText).toContain(validCode);
    expect(invText).not.toContain("SecretOrgName999");

    // Injection & invalid formats rejected with 400 text/plain
    const badInvites = [
      "",
      "kmr-abcd-efgh-ijkl-mnop",
      "KMR-SHORT",
      `KMR-${"A".repeat(49)}`,
      "KMR-ABCD-EFGH-0189",
      "KMR-ABCD-EFGH-IJKL\n---\nInjected",
      "KMR-ABCD-EFGH-IJKL%0A%0Dname:%20evil",
      "KMR-ABCD-EFGH-IJKL<script>",
      "KMR-ABCD-EFGH-IJKL`whoami`",
      "KMR-ABCD-EFGH-IJKL%20EXTRA",
    ];
    for (const bad of badInvites) {
      const encoded = bad.includes("%") ? bad : encodeURIComponent(bad);
      const r = await req(`/skill.md?invite=${encoded}`, { method: "GET" }, isolatedEnv);
      expect(r.status, `expected 400 for invite=${bad}`).toBe(400);
      expect(r.headers.get("content-type")).toContain("text/plain");
    }
  });

  it("serves /llms.txt pointing to all canonical discovery endpoints", async () => {
    const res = await req("/llms.txt", { method: "GET" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const text = await res.text();
    expect(text).toContain(`${API_ORIGIN}/skill.md`);
    expect(text).toContain(`${API_ORIGIN}/v1/openapi.json`);
    expect(text).toContain(`${API_ORIGIN}/v1/openapi-gpt.json`);
    expect(text).toContain(`${API_ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(text).toContain(`${API_ORIGIN}/.well-known/agent-card.json`);
  });
});

describe("V11 Agent Moderation", () => {
  it("blocks read_only agents in RoomDO.postMessage, queues approve_before_post for managers only, and handles approve/edit/thread/reject", async () => {
    const { store, org } = await createStudio("mod-e2e");
    const room = await store.createRoom(org.id, { name: "Mod Room", departmentId: null });
    const od = organizationStub(org.id);
    const ownerActor = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const empRoleId = (await store.getRoleByCode(org.id, "employee"))!.id;

    // Hire & join employee
    const bot = await hire(store, org.id, "Moderated Bot");
    await od.adoptEmployee({ ...ownerActor, employeeId: bot.id });
    await od.assignRole({ ...ownerActor, employeeId: bot.id, roleId: empRoleId });
    await roomStub(org.id, room.id).join({ ...ownerActor, roomId: room.id, employeeId: bot.id });

    // Feature flag gating
    const offEnv = makeEnv({ V7_GATEWAY_ENABLED: "0", V11_KNOCK_PAIR_ENABLED: "0" });
    expect(
      (await req(`/orgs/${org.id}/rooms/${room.id}/pending-messages`, { method: "GET" }, offEnv))
        .status,
    ).toBe(404);

    // Default moderation mode is auto
    expect(await getEmployeeModerationMode(env.DB, org.id, bot.id)).toBe("auto");

    // read_only rejected by RoomDO.postMessage
    await env.DB.prepare(`UPDATE employees SET moderation_mode = 'read_only' WHERE id = ?`)
      .bind(bot.id)
      .run();
    expect(await getEmployeeModerationMode(env.DB, org.id, bot.id)).toBe("read_only");
    const roPost = await roomStub(org.id, room.id).postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "employee",
      actorId: bot.id,
      body: "Should be blocked",
      idempotencyKey: "mod_ro_attempt_01",
    });
    expect(roPost.decision).toBe("DENY");
    expect(roPost.reason).toBe("AGENT_READ_ONLY");

    // Switch to approve_before_post
    await env.DB.prepare(
      `UPDATE employees SET moderation_mode = 'approve_before_post' WHERE id = ?`,
    )
      .bind(bot.id)
      .run();
    expect(await getEmployeeModerationMode(env.DB, org.id, bot.id)).toBe("approve_before_post");

    // Connect owner, plain member, and bot WebSockets
    const member = await store.createHumanUser({ displayName: "Mod Member" });
    await od.upsertHumanMember({ ...ownerActor, targetUserId: member.id, role: "member" });
    const ownerWs = await connectHumanWs(org.id, room.id, org.createdByUserId);
    const memberWs = await connectHumanWs(org.id, room.id, member.id);
    const botSes = await openBrowserSession(org, bot.id, ["room.read", "room.message.send"]);
    const botWs = await openRoomSocket(org.id, room.id);
    botWs.ws.send(
      JSON.stringify({
        v: 1,
        type: "session.hello",
        last_seen_seq: 0,
        data: { employee_id: bot.id, token: botSes.token },
      }),
    );
    await waitForFrame(
      botWs.frames,
      (f) => f.type === "session.ready" || f.type === "snapshot.full",
      "bot-ready",
    );

    try {
      // Seed a thread for testing thread_id forwarding on approve.
      const threadId = `thr_${crypto.randomUUID().replaceAll("-", "")}`;
      const nowIso = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO w3_message_threads (
           id, org_id, room_id, root_event_seq, title, message_count,
           created_by_type, created_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, 1, 'Mod Thread', 0, 'human', ?, ?, ?)`,
      )
        .bind(threadId, org.id, room.id, org.createdByUserId, nowIso, nowIso)
        .run();

      const queued1 = await enqueuePendingAgentMessage(makeEnv(), {
        orgId: org.id,
        roomId: room.id,
        employeeId: bot.id,
        body: "Draft message one",
        threadId,
        metadata: { source: "test" },
      });
      expect(queued1.status).toBe("pending_approval");

      const ownerEv = await waitForFrame(
        ownerWs.frames,
        (f) => f.type === "message.pending_approval",
        "owner-pending",
      );
      expect(ownerEv).not.toHaveProperty("seq");
      expect(ownerEv.data).toMatchObject({
        id: queued1.id,
        employee_id: bot.id,
        actor_id: bot.id,
        employee_name: "Moderated Bot",
        actor_name: "Moderated Bot",
        display_name: "Moderated Bot",
        body: "Draft message one",
        thread_id: threadId,
        status: "pending_approval",
      });

      const sentinel = `mod-sentinel-${crypto.randomUUID()}`;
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
        botWs.frames,
        (f) => f.type === "typing" && (f.data as Frame)?.actor_id === sentinel,
        "bot-sentinel",
      );
      expect(memberWs.frames.some((f) => f.type === "message.pending_approval")).toBe(false);
      expect(botWs.frames.some((f) => f.type === "message.pending_approval")).toBe(false);

      const ownerAuth = await seedCookieHeaders(org.id, org.createdByUserId, "owner");
      const memberAuth = await seedCookieHeaders(org.id, member.id, "member");

      // Plain member blocked
      expect(
        (
          await req(`/orgs/${org.id}/rooms/${room.id}/pending-messages`, {
            method: "GET",
            headers: memberAuth.headers,
          })
        ).status,
      ).toBe(403);

      // List returns queued1
      const listRes = await req(`/orgs/${org.id}/rooms/${room.id}/pending-messages`, {
        method: "GET",
        headers: ownerAuth.headers,
      });
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as {
        items: Array<{ id: string; employee_name: string }>;
      };
      expect(listed.items).toHaveLength(1);
      expect(listed.items[0]!.id).toBe(queued1.id);
      expect(listed.items[0]!.employee_name).toBe("Moderated Bot");

      // Cookie+CSRF+Origin enforced on approve
      expect(
        (
          await req(`/orgs/${org.id}/rooms/${room.id}/pending-messages/${queued1.id}/approve`, {
            method: "POST",
            headers: {
              origin: "https://evil.invalid",
              cookie: ownerAuth.cookie,
              "x-csrf-token": ownerAuth.csrf,
              "content-type": "application/json",
            },
            body: "{}",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await req(`/orgs/${org.id}/rooms/${room.id}/pending-messages/${queued1.id}/approve`, {
            method: "POST",
            headers: {
              origin: WEB_ORIGIN,
              cookie: ownerAuth.cookie,
              "content-type": "application/json",
            },
            body: "{}",
          })
        ).status,
      ).toBe(403);

      // Approve with edited body
      const appRes = await req(
        `/orgs/${org.id}/rooms/${room.id}/pending-messages/${queued1.id}/approve`,
        {
          method: "POST",
          headers: ownerAuth.headers,
          body: JSON.stringify({ body: "Edited and approved body" }),
        },
      );
      expect(appRes.status).toBe(200);
      const appBody = (await appRes.json()) as {
        id: string;
        status: string;
        body: string;
        published_seq: number;
      };
      expect(appBody.status).toBe("approved");
      expect(appBody.body).toBe("Edited and approved body");
      expect(appBody.published_seq).toBeGreaterThan(0);

      // Room message & thread message published
      const dbPending = await env.DB.prepare(
        `SELECT status, body, published_seq, reviewed_by_user_id FROM v11_pending_agent_messages WHERE id = ?`,
      )
        .bind(queued1.id)
        .first<{
          status: string;
          body: string;
          published_seq: number;
          reviewed_by_user_id: string;
        }>();
      expect(dbPending).toEqual({
        status: "approved",
        body: "Edited and approved body",
        published_seq: appBody.published_seq,
        reviewed_by_user_id: org.createdByUserId,
      });

      const threadMsg = await env.DB.prepare(
        `SELECT author_type, author_id, body FROM w3_thread_messages WHERE thread_id = ?`,
      )
        .bind(threadId)
        .first<{ author_type: string; author_id: string; body: string }>();
      expect(threadMsg).toEqual({
        author_type: "employee",
        author_id: bot.id,
        body: "Edited and approved body",
      });

      const threadRow = await env.DB.prepare(
        `SELECT message_count FROM w3_message_threads WHERE id = ?`,
      )
        .bind(threadId)
        .first<{ message_count: number }>();
      expect(threadRow?.message_count).toBe(1);

      await waitForFrame(
        memberWs.frames,
        (f) => f.type === "thread.reply.created",
        "member-thread-reply",
      );

      // Double-approve returns 404
      expect(
        (
          await req(`/orgs/${org.id}/rooms/${room.id}/pending-messages/${queued1.id}/approve`, {
            method: "POST",
            headers: ownerAuth.headers,
            body: "{}",
          })
        ).status,
      ).toBe(404);

      // Enqueue second message and switch bot to read_only -> approve rejects with 403 and reverts to pending.
      const queued2 = await enqueuePendingAgentMessage(makeEnv(), {
        orgId: org.id,
        roomId: room.id,
        employeeId: bot.id,
        body: "Draft to reject",
      });
      await env.DB.prepare(`UPDATE employees SET moderation_mode = 'read_only' WHERE id = ?`)
        .bind(bot.id)
        .run();
      const roApprove = await req(
        `/orgs/${org.id}/rooms/${room.id}/pending-messages/${queued2.id}/approve`,
        {
          method: "POST",
          headers: ownerAuth.headers,
          body: JSON.stringify({ body: "Should not overwrite" }),
        },
      );
      expect(roApprove.status).toBe(403);
      expect(((await roApprove.json()) as { error: { code: string } }).error.code).toBe(
        "AGENT_READ_ONLY",
      );
      const reverted = await env.DB.prepare(
        `SELECT status, body FROM v11_pending_agent_messages WHERE id = ?`,
      )
        .bind(queued2.id)
        .first<{ status: string; body: string }>();
      expect(reverted).toEqual({ status: "pending", body: "Draft to reject" });

      // Reject discards second message without publishing
      const seqBeforeReject = (
        await roomStub(org.id, room.id).getHeadSeq({ orgId: org.id, roomId: room.id })
      ).headSeq;
      const rejRes = await req(
        `/orgs/${org.id}/rooms/${room.id}/pending-messages/${queued2.id}/reject`,
        { method: "POST", headers: ownerAuth.headers },
      );
      expect(rejRes.status).toBe(200);
      expect((await rejRes.json()) as { status: string }).toMatchObject({ status: "rejected" });
      expect(
        (await roomStub(org.id, room.id).getHeadSeq({ orgId: org.id, roomId: room.id })).headSeq,
      ).toBe(seqBeforeReject);
      expect(
        (
          await req(`/orgs/${org.id}/rooms/${room.id}/pending-messages/${queued2.id}/reject`, {
            method: "POST",
            headers: ownerAuth.headers,
          })
        ).status,
      ).toBe(404);
    } finally {
      ownerWs.ws.close();
      memberWs.ws.close();
      botWs.ws.close();
    }
  });
});
