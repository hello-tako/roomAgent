import { createId, sha256Hex } from "@ai-company/domain";
import type { RoomEnvelope } from "@ai-company/room";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { COOKIE_SESSION_NAME, CSRF_COOKIE_NAME } from "../src/http-principal";
import worker from "../src/index";
import {
  createStudio,
  hire,
  openBrowserSession,
  organizationStub,
  roomStub,
  taskStub,
} from "./helpers";

const ORIGIN = "https://console.kumiro.dev";
const BASE_URL = "https://api-test.kumiro.invalid";

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    ENV: "test",
    WEB_ORIGIN: ORIGIN,
    W1_SECURITY_HARDENING_ENABLED: "1",
    V7_GATEWAY_ENABLED: "1",
    W3_THREADS_ENABLED: "1",
    ...overrides,
  } as unknown as Env;
}

function makeExecCtx(): ExecutionContext {
  return {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
}

async function api(path: string, init: RequestInit, testEnv = makeEnv()): Promise<Response> {
  return worker.fetch(new Request(`${BASE_URL}${path}`, init), testEnv, makeExecCtx());
}

async function issueHumanToken(orgId: string, userId: string): Promise<string> {
  const res = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (res.decision !== "ALLOW" || !res.token) {
    throw new Error(`issueHumanSession failed: ${res.reason}`);
  }
  return res.token;
}

async function seedCookieAuth(
  orgId: string,
  userId: string,
  tag: string,
): Promise<{ cookie: string; csrf: string; headers: Record<string, string> }> {
  const hex = (await sha256Hex(`cses:${orgId}:${userId}:${tag}`)).slice(0, 48);
  const rawCookie = ["cses", hex].join("_");
  const csrf = `placeholder-csrf-${tag}-${hex.slice(0, 12)}`;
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
      origin: ORIGIN,
      cookie,
      "x-csrf-token": csrf,
      "content-type": "application/json",
    },
  };
}

async function addHumanMember(
  store: Awaited<ReturnType<typeof createStudio>>["store"],
  orgId: string,
  ownerId: string,
  displayName: string,
  role: "admin" | "member" | "viewer",
) {
  const user = await store.createHumanUser({ displayName });
  const res = await organizationStub(orgId).upsertHumanMember({
    orgId,
    actorType: "human",
    actorId: ownerId,
    targetUserId: user.id,
    role,
  });
  expect(res.decision).toBe("ALLOW");
  const token = await issueHumanToken(orgId, user.id);
  return { user, token };
}

async function hireAndJoin(
  store: Awaited<ReturnType<typeof createStudio>>["store"],
  orgId: string,
  ownerId: string,
  roomId: string,
  displayName: string,
  roleCode: string,
) {
  const emp = await hire(store, orgId, displayName);
  const orgStub = organizationStub(orgId);
  const adopted = await orgStub.adoptEmployee({
    orgId,
    actorType: "human",
    actorId: ownerId,
    employeeId: emp.id,
  });
  expect(adopted.decision).toBe("ALLOW");
  const role = await store.createRole(orgId, { code: roleCode, name: roleCode });
  for (const perm of ["room.read", "room.message.send", "task.read"]) {
    await store.assignPermission(orgId, role.id, perm);
  }
  const adoptedRole = await orgStub.adoptRole({
    orgId,
    actorType: "human",
    actorId: ownerId,
    roleId: role.id,
  });
  expect(adoptedRole.decision).toBe("ALLOW");
  const assigned = await orgStub.assignRole({
    orgId,
    actorType: "human",
    actorId: ownerId,
    employeeId: emp.id,
    roleId: role.id,
  });
  expect(assigned.decision).toBe("ALLOW");
  const joined = await roomStub(orgId, roomId).join({
    orgId,
    roomId,
    actorType: "human",
    actorId: ownerId,
    employeeId: emp.id,
  });
  expect(joined.decision).toBe("ALLOW");
  return emp;
}

type WsFrame = RoomEnvelope & { data?: Record<string, unknown> };

async function openHumanSocket(
  orgId: string,
  roomId: string,
  token: string,
): Promise<{ ws: WebSocket; frames: WsFrame[] }> {
  const res = await exports.default.fetch(
    `https://company.local/orgs/${orgId}/rooms/${roomId}/socket`,
    { headers: { Upgrade: "websocket" } },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (!ws) throw new Error("Missing WebSocket");
  ws.accept();
  const frames: WsFrame[] = [];
  ws.addEventListener("message", (ev) => {
    frames.push(JSON.parse(String(ev.data)) as WsFrame);
  });
  ws.send(
    JSON.stringify({
      v: 1,
      type: "session.hello",
      last_seen_seq: 0,
      data: { actor_type: "human", token },
    }),
  );
  await until(frames, (list) => list.some((f) => f.type === "session.ready"), "session.ready");
  frames.length = 0;
  return { ws, frames };
}

async function until(
  frames: WsFrame[],
  pred: (list: WsFrame[]) => boolean,
  label: string,
): Promise<void> {
  await vi.waitFor(
    () => {
      if (!pred(frames)) {
        throw new Error(`${label} not met; saw ${JSON.stringify(frames)}`);
      }
    },
    { timeout: 4000 },
  );
}

describe("M2 Room Chat UX, T033b PR N+1, and T027-BE Agent Metadata", () => {
  it("indexes messages across languages, escapes FTS5 syntax, supports <3-char LIKE, enforces history_days & tenant isolation", async () => {
    const { store, org } = await createStudio("M2 Search Org");
    const { store: otherStore, org: otherOrg } = await createStudio("M2 Other Org");
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const otherToken = await issueHumanToken(otherOrg.id, otherOrg.createdByUserId);
    const room1 = await store.createRoom(org.id, { name: "general", departmentId: null });
    const room2 = await store.createRoom(org.id, { name: "private", departmentId: null });
    const otherRoom = await otherStore.createRoom(otherOrg.id, {
      name: "foreign",
      departmentId: null,
    });

    const post = (roomId: string, body: string, key: string, token = ownerToken, orgId = org.id) =>
      api(`/orgs/${orgId}/rooms/${roomId}/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-idempotency-key": key,
        },
        body: JSON.stringify({ body }),
      });

    const m1 = await post(room1.id, "Xin chào team, deploy v12 PR ready", "m2_srch_001");
    expect(m1.status).toBe(201);
    const seq1 = ((await m1.json()) as { event: { seq: number } }).event.seq;
    // Duplicate idempotency key (HTTP replay & direct RoomDO replay) must not duplicate search index rows.
    const m1Dup = await post(room1.id, "Xin chào team, deploy v12 PR ready", "m2_srch_001");
    expect(m1Dup.status).toBe(201);
    const m1DoDup = await roomStub(org.id, room1.id).postMessage({
      orgId: org.id,
      roomId: room1.id,
      actorType: "human",
      actorId: ownerId,
      body: "Xin chào team, deploy v12 PR ready",
      idempotencyKey: "m2_srch_001",
    });
    expect(m1DoDup.duplicate).toBe(true);

    expect((await post(room1.id, "日本語と東京タワーのテスト", "m2_srch_002")).status).toBe(201);
    expect((await post(room1.id, "Check 100%_done marker", "m2_srch_003")).status).toBe(201);
    expect((await post(room2.id, "Secret deploy in room2", "m2_srch_004")).status).toBe(201);
    expect(
      (await post(otherRoom.id, "Foreign deploy note", "m2_srch_005", otherToken, otherOrg.id))
        .status,
    ).toBe(201);

    const search = (q: string, extra = "", testEnv = makeEnv()) =>
      api(
        `/orgs/${org.id}/rooms/${room1.id}/messages/search?q=${encodeURIComponent(q)}${extra}`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
        testEnv,
      );

    // EN, VI, JA trigram (>= 3 code points)
    const en = (await (await search("deploy")).json()) as {
      items: Array<{ seq: number; body: string; snippet: string }>;
      query: string;
    };
    expect(en.query).toBe("deploy");
    expect(en.items).toHaveLength(1);
    expect(en.items[0]!.seq).toBe(seq1);

    const viRes = (await (await search("Xin chào")).json()) as { items: Array<{ seq: number }> };
    expect(viRes.items).toHaveLength(1);
    expect(viRes.items[0]!.seq).toBe(seq1);

    const jaRes = (await (await search("日本語")).json()) as { items: Array<{ seq: number }> };
    expect(jaRes.items).toHaveLength(1);

    // < 3 code points LIKE fallback (CJK 2 chars, ASCII 2 chars, escaped %/_)
    const cjkShort = (await (await search("東京")).json()) as { items: Array<{ body: string }> };
    expect(cjkShort.items).toHaveLength(1);
    expect(cjkShort.items[0]!.body).toContain("東京");

    const prShort = (await (await search("PR")).json()) as { items: Array<{ seq: number }> };
    expect(prShort.items).toHaveLength(1);

    const wildShort = (await (await search("%_")).json()) as { items: Array<{ body: string }> };
    expect(wildShort.items).toHaveLength(1);
    expect(wildShort.items[0]!.body).toContain("100%_done");

    // Escaped FTS5 operators must not trigger SQLite/FTS5 errors or wildcard matches
    for (const tricky of [
      '"unclosed',
      "deploy*",
      "NEAR(deploy, team)",
      "foo OR bar",
      "foo AND bar",
      "NOT deploy",
      "(deploy)",
      "body:deploy",
      "^deploy",
      '"""',
      "OR",
      "%",
    ]) {
      const res = await search(tricky);
      expect(res.status).toBe(200);
      const data = (await res.json()) as { items: unknown[] };
      if (tricky !== "%") {
        expect(data.items).toEqual([]);
      } else {
        expect(data.items).toHaveLength(1);
      }
    }

    // Cross-org room returns 404
    const crossRoom = await api(`/orgs/${org.id}/rooms/${otherRoom.id}/messages/search?q=deploy`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(crossRoom.status).toBe(404);

    // Validation
    expect((await search("")).status).toBe(400);
    expect((await search("a".repeat(201))).status).toBe(400);

    // history_days cutoff hides aged messages when billing enforcement is enabled
    const oldIso = new Date(Date.now() - 400 * 86_400_000).toISOString();
    await runInDurableObject(roomStub(org.id, room1.id), (_instance, state) => {
      state.storage.sql.exec(`UPDATE events SET created_at = ? WHERE seq = ?`, oldIso, seq1);
    });
    const enforcedEnv = makeEnv({ BILLING_ENABLED: "1" });
    const afterCutoff = (await (await search("deploy", "", enforcedEnv)).json()) as {
      items: unknown[];
    };
    expect(afterCutoff.items).toEqual([]);
    const recentAfterCutoff = (await (await search("日本語", "", enforcedEnv)).json()) as {
      items: unknown[];
    };
    expect(recentAfterCutoff.items).toHaveLength(1);

    // FTS5 table integrity
    await env.DB.prepare(
      `INSERT INTO room_message_search_index(room_message_search_index) VALUES('integrity-check')`,
    ).run();
  });

  it("handles reactions, read receipts, cookie+CSRF+Origin parity, limitedBody, and WS broadcasts", async () => {
    const { store, org } = await createStudio("M2 Reactions Org");
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const { user: member, token: memberToken } = await addHumanMember(
      store,
      org.id,
      ownerId,
      "Alice Member",
      "member",
    );
    const room = await store.createRoom(org.id, { name: "chat", departmentId: null });
    const emp = await hireAndJoin(store, org.id, ownerId, room.id, "ReactBot", "react_bot");
    for (let i = 1; i <= 9; i += 1) {
      await roomStub(org.id, room.id).postMessage({
        orgId: org.id,
        roomId: room.id,
        actorType: "human",
        actorId: ownerId,
        body: `seed-${i}`,
        idempotencyKey: `m2_react_seed_00${i}`,
      });
    }
    const empSess = await openBrowserSession(org, emp.id, ["room.read", "room.message.send"]);
    const cookieAuth = await seedCookieAuth(org.id, ownerId, "react");

    const { ws, frames } = await openHumanSocket(org.id, room.id, memberToken);
    try {
      // Cookie without CSRF -> 403 CSRF_INVALID
      const noCsrf = await api(`/orgs/${org.id}/rooms/${room.id}/messages/1/reactions`, {
        method: "POST",
        headers: { origin: ORIGIN, cookie: cookieAuth.cookie, "content-type": "application/json" },
        body: JSON.stringify({ emoji: "👍" }),
      });
      expect(noCsrf.status).toBe(403);
      expect(((await noCsrf.json()) as { error: { code: string } }).error.code).toBe(
        "CSRF_INVALID",
      );

      // Oversized payload -> 413
      const huge = await api(`/orgs/${org.id}/rooms/${room.id}/messages/1/reactions`, {
        method: "POST",
        headers: cookieAuth.headers,
        body: JSON.stringify({ emoji: "👍", pad: "x".repeat(5000) }),
      });
      expect(huge.status).toBe(413);

      // Invalid emojis -> 400
      for (const bad of ["", "a b", "👍\n", "x".repeat(17), 123]) {
        const res = await api(`/orgs/${org.id}/rooms/${room.id}/messages/1/reactions`, {
          method: "POST",
          headers: cookieAuth.headers,
          body: JSON.stringify({ emoji: bad }),
        });
        expect(res.status).toBe(400);
      }

      // Add reaction via cookie+CSRF -> broadcasts reaction.updated
      const add1 = await api(`/orgs/${org.id}/rooms/${room.id}/messages/1/reactions`, {
        method: "POST",
        headers: cookieAuth.headers,
        body: JSON.stringify({ emoji: "❤️" }),
      });
      expect(add1.status).toBe(200);
      await until(
        frames,
        (list) => list.some((f) => f.type === "reaction.updated" && f.data?.action === "add"),
        "reaction add broadcast",
      );

      // Duplicate add is idempotent
      expect(
        (
          await api(`/orgs/${org.id}/rooms/${room.id}/messages/1/reactions`, {
            method: "POST",
            headers: cookieAuth.headers,
            body: JSON.stringify({ emoji: "❤️" }),
          })
        ).status,
      ).toBe(200);

      // Second actor adds same emoji + another emoji
      expect(
        (
          await api(`/orgs/${org.id}/rooms/${room.id}/messages/1/reactions`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${memberToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ emoji: "❤️" }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await api(`/orgs/${org.id}/rooms/${room.id}/messages/2/reactions`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${ownerToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ emoji: "🚀" }),
          })
        ).status,
      ).toBe(200);

      // GET reactions?seqs=1,2
      const listRes = await api(`/orgs/${org.id}/rooms/${room.id}/reactions?seqs=1,2`, {
        headers: { authorization: `Bearer ${memberToken}` },
      });
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as {
        items: Array<{
          seq: number;
          emoji: string;
          count: number;
          actor_ids: string[];
          reacted: boolean;
        }>;
      };
      expect(list.items).toHaveLength(2);
      expect(list.items[0]).toMatchObject({ seq: 1, emoji: "❤️", count: 2, reacted: true });
      expect([...list.items[0]!.actor_ids].sort()).toEqual([ownerId, member.id].sort());
      expect(list.items[1]).toEqual({
        seq: 2,
        emoji: "🚀",
        count: 1,
        actor_ids: [ownerId],
        reacted: false,
      });

      // since_seq query mode
      const sinceRes = (await (
        await api(`/orgs/${org.id}/rooms/${room.id}/reactions?since_seq=2`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).json()) as { items: Array<{ seq: number; emoji: string }> };
      expect(sinceRes.items).toHaveLength(1);
      expect(sinceRes.items[0]).toMatchObject({ seq: 2, emoji: "🚀" });

      // seqs cap > 200 -> 400
      const tooMany = Array.from({ length: 201 }, (_, i) => i + 1).join(",");
      expect(
        (
          await api(`/orgs/${org.id}/rooms/${room.id}/reactions?seqs=${tooMany}`, {
            headers: { authorization: `Bearer ${ownerToken}` },
          })
        ).status,
      ).toBe(400);

      // DELETE URL-encoded emoji -> removes only caller's reaction and broadcasts
      frames.length = 0;
      const del = await api(
        `/orgs/${org.id}/rooms/${room.id}/messages/1/reactions/${encodeURIComponent("❤️")}`,
        {
          method: "DELETE",
          headers: { origin: ORIGIN, cookie: cookieAuth.cookie, "x-csrf-token": cookieAuth.csrf },
        },
      );
      expect(del.status).toBe(200);
      await until(
        frames,
        (l) => l.some((f) => f.type === "reaction.updated" && f.data?.action === "remove"),
        "reaction remove broadcast",
      );

      // Human read receipts: monotonic MAX & human-only & WS broadcast
      const empReceipt = await api(`/orgs/${org.id}/rooms/${room.id}/read-receipt`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${empSess.token}`,
          "x-employee-id": emp.id,
          "content-type": "application/json",
        },
        body: JSON.stringify({ last_read_seq: 5 }),
      });
      expect(empReceipt.status).toBe(403);

      const rrNoCsrf = await api(`/orgs/${org.id}/rooms/${room.id}/read-receipt`, {
        method: "PUT",
        headers: { origin: ORIGIN, cookie: cookieAuth.cookie, "content-type": "application/json" },
        body: JSON.stringify({ last_read_seq: 10 }),
      });
      expect(rrNoCsrf.status).toBe(403);

      frames.length = 0;
      const rr1 = await api(`/orgs/${org.id}/rooms/${room.id}/read-receipt`, {
        method: "PUT",
        headers: cookieAuth.headers,
        body: JSON.stringify({ last_read_seq: 10 }),
      });
      expect(rr1.status).toBe(200);
      expect(await rr1.json()).toEqual({
        ok: true,
        room_id: room.id,
        user_id: ownerId,
        last_read_seq: 10,
      });
      await until(
        frames,
        (l) => l.some((f) => f.type === "read_receipt.updated" && f.data?.last_read_seq === 10),
        "read receipt broadcast",
      );

      // Lower seq does not regress MAX
      const rr2 = await api(`/orgs/${org.id}/rooms/${room.id}/read-receipt`, {
        method: "PUT",
        headers: cookieAuth.headers,
        body: JSON.stringify({ last_read_seq: 4 }),
      });
      expect(rr2.status).toBe(200);
      expect(((await rr2.json()) as { last_read_seq: number }).last_read_seq).toBe(10);

      // GET read-receipts exposes display_name without email
      const rrList = await api(`/orgs/${org.id}/rooms/${room.id}/read-receipts`, {
        headers: { authorization: `Bearer ${memberToken}` },
      });
      expect(rrList.status).toBe(200);
      const rrItems = (await rrList.json()) as { items: Array<Record<string, unknown>> };
      expect(rrItems.items).toHaveLength(1);
      expect(rrItems.items[0]).toMatchObject({
        user_id: ownerId,
        display_name: "M2 Reactions Org owner",
        last_read_seq: 10,
      });
      expect("email" in rrItems.items[0]!).toBe(false);
    } finally {
      ws.close();
    }
  });

  it("supports task comments CRUD, employee->agent mapping, cursor pagination, RBAC, redaction, and WS broadcast", async () => {
    const { store, org } = await createStudio("M2 Comments Org");
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const { token: aliceToken } = await addHumanMember(store, org.id, ownerId, "Alice", "member");
    const { token: bobToken } = await addHumanMember(store, org.id, ownerId, "Bob", "member");
    const { token: viewerToken } = await addHumanMember(store, org.id, ownerId, "Vic", "viewer");
    const room = await store.createRoom(org.id, { name: "work", departmentId: null });
    const emp = await hireAndJoin(store, org.id, ownerId, room.id, "CoderBot", "coder_bot");
    const empSess = await openBrowserSession(org, emp.id, [
      "room.read",
      "room.message.send",
      "task.read",
    ]);

    const createdTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      idempotencyKey: "m2_cmt_task_001",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Fix login",
      objective: "Investigate redirect",
      roomId: room.id,
      dependsOn: [],
    });
    expect(createdTask.decision).toBe("ALLOW");
    const taskId = createdTask.taskId!;

    const { ws, frames } = await openHumanSocket(org.id, room.id, ownerToken);
    try {
      // Viewer cannot post comments
      expect(
        (
          await api(`/orgs/${org.id}/tasks/${taskId}/comments`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${viewerToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ body: "hi" }),
          })
        ).status,
      ).toBe(403);

      // Oversized comment (> 4000 chars) -> 400
      expect(
        (
          await api(`/orgs/${org.id}/tasks/${taskId}/comments`, {
            method: "POST",
            headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
            body: JSON.stringify({ body: "a".repeat(4001) }),
          })
        ).status,
      ).toBe(400);

      // Alice posts a comment containing a secret-like token (must be redacted)
      const synthTok = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
      const c1Res = await api(`/orgs/${org.id}/tasks/${taskId}/comments`, {
        method: "POST",
        headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ body: `Looking at ${synthTok}` }),
      });
      expect(c1Res.status).toBe(201);
      const c1 = (
        (await c1Res.json()) as {
          comment: { id: string; actor_type: string; actor_name: string; body: string };
        }
      ).comment;
      expect(c1.actor_type).toBe("human");
      expect(c1.actor_name).toBe("Alice");
      expect(c1.body).not.toContain(synthTok);
      await until(
        frames,
        (l) => l.some((f) => f.type === "task.comment.created" && f.data?.task_id === taskId),
        "task comment broadcast",
      );

      // Agent posts a comment (verifies employee -> agent CHECK constraint)
      const c2Res = await api(`/orgs/${org.id}/tasks/${taskId}/comments`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${empSess.token}`,
          "x-employee-id": emp.id,
          "content-type": "application/json",
        },
        body: JSON.stringify({ body: "Patch pushed" }),
      });
      expect(c2Res.status).toBe(201);
      const c2 = (
        (await c2Res.json()) as {
          comment: { id: string; actor_type: string; actor_name: string };
        }
      ).comment;
      expect(c2.actor_type).toBe("agent");
      expect(c2.actor_name).toBe("CoderBot");

      // Paginated GET with cursor
      const p1 = (await (
        await api(`/orgs/${org.id}/tasks/${taskId}/comments?limit=1`, {
          headers: { authorization: `Bearer ${viewerToken}` },
        })
      ).json()) as { items: Array<{ id: string }>; next_cursor: string | null };
      expect(p1.items).toHaveLength(1);
      expect(p1.items[0]!.id).toBe(c1.id);
      expect(p1.next_cursor).toBe(c1.id);

      const p2 = (await (
        await api(`/orgs/${org.id}/tasks/${taskId}/comments?limit=10&cursor=${p1.next_cursor}`, {
          headers: { authorization: `Bearer ${viewerToken}` },
        })
      ).json()) as { items: Array<{ id: string }>; next_cursor: string | null };
      expect(p2.items.map((x) => x.id)).toEqual([c2.id]);
      expect(p2.next_cursor).toBeNull();

      // Non-author Bob cannot delete Alice's comment
      expect(
        (
          await api(`/orgs/${org.id}/tasks/${taskId}/comments/${c1.id}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${bobToken}` },
          })
        ).status,
      ).toBe(403);

      // Author Alice deletes her own comment
      expect(
        (
          await api(`/orgs/${org.id}/tasks/${taskId}/comments/${c1.id}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${aliceToken}` },
          })
        ).status,
      ).toBe(200);

      // Org owner can delete the agent's comment
      expect(
        (
          await api(`/orgs/${org.id}/tasks/${taskId}/comments/${c2.id}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${ownerToken}` },
          })
        ).status,
      ).toBe(200);

      // Read-only agent cannot post comments
      await env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'employee', ?, 'agent_readonly')`,
      )
        .bind(org.id, room.id, emp.id)
        .run();
      expect(
        (
          await api(`/orgs/${org.id}/tasks/${taskId}/comments`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${empSess.token}`,
              "x-employee-id": emp.id,
              "content-type": "application/json",
            },
            body: JSON.stringify({ body: "should be blocked" }),
          })
        ).status,
      ).toBe(403);

      // Unknown task -> 404
      expect(
        (
          await api(`/orgs/${org.id}/tasks/${createId("task")}/comments`, {
            headers: { authorization: `Bearer ${ownerToken}` },
          })
        ).status,
      ).toBe(404);

      // Deleting again -> 404
      expect(
        (
          await api(`/orgs/${org.id}/tasks/${taskId}/comments/${c2.id}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${ownerToken}` },
          })
        ).status,
      ).toBe(404);
    } finally {
      ws.close();
    }
  });

  it("broadcasts and throttles ephemeral WS typing without persisting to SQLite, and paginates backward with before=<seq>", async () => {
    const { store, org } = await createStudio("M2 Typing Org");
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const { token: memberToken } = await addHumanMember(store, org.id, ownerId, "Peer", "member");
    const room = await store.createRoom(org.id, { name: "live", departmentId: null });

    // Post 5 messages for backward pagination
    const seqs: number[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const posted = await roomStub(org.id, room.id).postMessage({
        orgId: org.id,
        roomId: room.id,
        actorType: "human",
        actorId: ownerId,
        body: `msg-${i}`,
        idempotencyKey: `m2_page_00${i}`,
      });
      expect(posted.decision).toBe("ALLOW");
      seqs.push(posted.event!.seq);
    }

    const page1 = (await (
      await api(`/orgs/${org.id}/rooms/${room.id}/messages?before=${seqs[4]}&limit=2`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json()) as { head_seq: number; events: Array<{ seq: number }>; has_more: boolean };
    expect(page1.head_seq).toBe(seqs[4]);
    expect(page1.events.map((e) => e.seq)).toEqual([seqs[2], seqs[3]]);
    expect(page1.has_more).toBe(true);

    const page2 = (await (
      await api(`/orgs/${org.id}/rooms/${room.id}/messages?before=${seqs[2]}&limit=2`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json()) as { events: Array<{ seq: number }>; has_more: boolean };
    expect(page2.events.map((e) => e.seq)).toEqual([seqs[0], seqs[1]]);
    expect(page2.has_more).toBe(false);

    // /events?before= parity
    const evPage = (await (
      await api(`/orgs/${org.id}/rooms/${room.id}/events?before=${seqs[3]}&limit=2`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json()) as { events: Array<{ seq: number }>; has_more: boolean };
    expect(evPage.events.map((e) => e.seq)).toEqual([seqs[1], seqs[2]]);
    expect(evPage.has_more).toBe(true);

    // since_seq forward pagination
    const fwd = (await (
      await api(`/orgs/${org.id}/rooms/${room.id}/messages?since_seq=${seqs[2]}&limit=10`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json()) as { events: Array<{ seq: number }>; has_more: boolean };
    expect(fwd.events.map((e) => e.seq)).toEqual([seqs[3], seqs[4]]);
    expect(fwd.has_more).toBe(false);

    // before + since_seq -> 400
    expect(
      (
        await api(`/orgs/${org.id}/rooms/${room.id}/messages?before=3&since_seq=1`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).status,
    ).toBe(400);

    // WebSocket typing (ephemeral, throttled, excludes sender, rejects unauthenticated)
    const { ws: wsSender, frames: senderFrames } = await openHumanSocket(
      org.id,
      room.id,
      ownerToken,
    );
    const { ws: wsPeer, frames: peerFrames } = await openHumanSocket(org.id, room.id, memberToken);
    const unauthRes = await exports.default.fetch(
      `https://company.local/orgs/${org.id}/rooms/${room.id}/socket`,
      { headers: { Upgrade: "websocket" } },
    );
    const wsUnauth = unauthRes.webSocket!;
    wsUnauth.accept();
    const unauthFrames: WsFrame[] = [];
    wsUnauth.addEventListener("message", (ev) =>
      unauthFrames.push(JSON.parse(String(ev.data)) as WsFrame),
    );
    try {
      wsUnauth.send(JSON.stringify({ type: "typing", is_typing: true }));
      await until(
        unauthFrames,
        (l) => l.some((f) => f.type === "error" && f.data?.code === "NOT_READY"),
        "unauth typing rejected",
      );
      expect(peerFrames).toHaveLength(0);

      // First is_typing: true passes
      wsSender.send(JSON.stringify({ type: "typing", is_typing: true }));
      await until(
        peerFrames,
        (l) => l.some((f) => f.type === "typing" && f.data?.is_typing === true),
        "typing true received",
      );
      expect(peerFrames[0]!.data).toMatchObject({
        room_id: room.id,
        actor_id: ownerId,
        actor_type: "human",
        is_typing: true,
      });
      expect(typeof peerFrames[0]!.data?.expires_at).toBe("string");

      // Immediate second is_typing: true AND immediate is_typing: false are both throttled (M-03)
      wsSender.send(JSON.stringify({ v: 1, type: "typing", data: { is_typing: true } }));
      wsSender.send(JSON.stringify({ type: "typing", is_typing: false }));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(peerFrames.filter((f) => f.type === "typing")).toHaveLength(1);
      expect(senderFrames.filter((f) => f.type === "typing")).toHaveLength(0);

      // After cooldown (800ms), is_typing: false broadcasts
      await new Promise((resolve) => setTimeout(resolve, 750));
      wsSender.send(JSON.stringify({ type: "typing", is_typing: false }));
      await until(
        peerFrames,
        (l) => l.some((f) => f.type === "typing" && f.data?.is_typing === false),
        "typing false received after cooldown",
      );
      expect(peerFrames.filter((f) => f.type === "typing")).toHaveLength(2);
      expect(senderFrames.filter((f) => f.type === "typing")).toHaveLength(0);

      // HTTP typing trigger also broadcasts after cooldown without persisting
      await new Promise((resolve) => setTimeout(resolve, 850));
      peerFrames.length = 0;
      const httpTyping = await api(`/orgs/${org.id}/rooms/${room.id}/typing`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ is_typing: true }),
      });
      expect(httpTyping.status).toBe(200);
      await until(
        peerFrames,
        (l) => l.some((f) => f.type === "typing" && f.data?.is_typing === true),
        "http typing broadcast",
      );

      // head_seq unchanged (never persisted to SQLite)
      const afterHead = (await (
        await api(`/orgs/${org.id}/rooms/${room.id}/events?after=0`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).json()) as { head_seq: number };
      expect(afterHead.head_seq).toBe(seqs[4]);
    } finally {
      wsSender.close();
      wsPeer.close();
      wsUnauth.close();
    }
  });

  it("broadcasts thread.reply.created, indexes replies, and wakes only @mentioned non-self agents", async () => {
    const { store, org } = await createStudio("M2 Threads Org");
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const room = await store.createRoom(org.id, { name: "threads", departmentId: null });
    const alpha = await hireAndJoin(store, org.id, ownerId, room.id, "AlphaBot", "thr_alpha");
    const beta = await hireAndJoin(store, org.id, ownerId, room.id, "BetaBot", "thr_beta");
    const alphaSess = await openBrowserSession(org, alpha.id, ["room.read", "room.message.send"]);

    const rootMsg = await roomStub(org.id, room.id).postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      body: "Root discussion message",
      idempotencyKey: "m2_thr_root_01",
    });
    const parentSeq = rootMsg.event!.seq;

    await env.DB.prepare(
      `INSERT INTO agent_push_targets
         (id, org_id, employee_id, kind, url, signing_secret, status, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'webhook', 'https://placeholder-agent.invalid/hook', 'placeholder-val', 'active', ?, datetime('now'), datetime('now'))`,
    )
      .bind(createId("whk"), org.id, alpha.id, ownerId)
      .run();

    const jobs: string[] = [];
    const streams: string[] = [];
    await runInDurableObject(roomStub(org.id, room.id), (instance) => {
      const rec = instance as unknown as { env: Env };
      const base = Object.getPrototypeOf(rec.env)?.DB
        ? (Object.getPrototypeOf(rec.env) as Env)
        : rec.env;
      Object.defineProperty(instance, "env", {
        configurable: true,
        value: Object.create(base, {
          V7_GATEWAY_ENABLED: { value: "1", enumerable: true },
          AGENT_DELIVERY: {
            value: {
              send: async (job: { kind: string; employee_id: string }) => {
                jobs.push(`${job.kind}:${job.employee_id}`);
              },
            },
          },
          AGENT: {
            value: {
              getByName: (name: string) => ({
                snapshot: (input: { orgId: string; employeeId: string }) =>
                  base.AGENT.getByName(name).snapshot(input),
                sessionOpen: (input: {
                  orgId: string;
                  employeeId: string;
                  sessionId: string;
                  scope: string;
                }) => base.AGENT.getByName(name).sessionOpen(input),
                pushStreamEvent: async (frame: {
                  type: string;
                  employeeId: string;
                  data?: Record<string, unknown>;
                }) => {
                  if (
                    frame.type === "room.message" &&
                    frame.data?.event_type === "thread.reply.created"
                  ) {
                    streams.push(frame.employeeId);
                  }
                },
              }),
            },
          },
        }),
      });
    });

    const thrRes = await api(`/orgs/${org.id}/rooms/${room.id}/threads`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Release", root_event_seq: parentSeq }),
    });
    expect(thrRes.status).toBe(201);
    const threadId = ((await thrRes.json()) as { thread: { id: string } }).thread.id;

    const { ws, frames } = await openHumanSocket(org.id, room.id, ownerToken);
    try {
      const r1 = await api(`/orgs/${org.id}/rooms/${room.id}/threads/${threadId}/replies`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ body: "Hey @AlphaBot check zebra-canary deploy" }),
      });
      expect(r1.status).toBe(201);
      await until(
        frames,
        (l) =>
          l.some(
            (f) =>
              f.type === "thread.reply.created" &&
              f.data?.thread_id === threadId &&
              f.data?.parent_seq === parentSeq,
          ),
        "thread.reply.created broadcast",
      );
      expect(streams).toEqual([alpha.id]);
      expect(jobs).toContain(`v7_push_delivery:${alpha.id}`);
      expect(streams).not.toContain(beta.id);

      // Indexed into room_message_search_index
      const found = (await (
        await api(
          `/orgs/${org.id}/rooms/${room.id}/messages/search?q=${encodeURIComponent("zebra-canary")}`,
          { headers: { authorization: `Bearer ${ownerToken}` } },
        )
      ).json()) as { items: Array<{ seq: number }> };
      expect(found.items.some((item) => item.seq === parentSeq)).toBe(true);

      // Agent self-mention must NOT wake itself
      jobs.length = 0;
      streams.length = 0;
      const r2 = await api(`/orgs/${org.id}/rooms/${room.id}/threads/${threadId}/replies`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${alphaSess.token}`,
          "x-employee-id": alpha.id,
          "content-type": "application/json",
        },
        body: JSON.stringify({ body: "Note to @AlphaBot self" }),
      });
      expect(r2.status).toBe(201);
      expect(streams).toEqual([]);
      expect(jobs).toEqual([]);
    } finally {
      ws.close();
    }
  });

  it("eliminates PR/task N+1 with GET /tasks?include=artifacts,approvals,details and GET /pull-requests (T033b)", async () => {
    const { store, org } = await createStudio("M2 Batch PR Org");
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const room = await store.createRoom(org.id, { name: "prs", departmentId: null });
    const emp = await hireAndJoin(store, org.id, ownerId, room.id, "PrBot", "pr_bot");

    const taskIds: string[] = [];
    const nowIso = new Date().toISOString();
    for (let i = 1; i <= 4; i += 1) {
      const created = await taskStub(org.id).execute({
        orgId: org.id,
        actorType: "human",
        actorId: ownerId,
        idempotencyKey: `m2_pr_task_00${i}`,
        command: "create",
        taskId: null,
        assigneeId: null,
        title: `Task ${i}`,
        objective: `Ship change ${i}`,
        roomId: room.id,
        dependsOn: [],
      });
      const tid = created.taskId!;
      taskIds.push(tid);
      const artId = createId("art");
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO artifacts (id, org_id, room_id, task_id, creator_type, creator_id, canonical_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'employee', ?, 1, ?, ?)`,
        ).bind(artId, org.id, room.id, tid, emp.id, nowIso, nowIso),
        env.DB.prepare(
          `INSERT INTO artifact_versions (org_id, artifact_id, version, r2_key, sha256, media_type, size, filename, created_at)
           VALUES (?, ?, 1, ?, ?, 'text/plain', 120, 'diff.patch', ?)`,
        ).bind(
          org.id,
          artId,
          `org/${org.id}/project/${room.id}/artifact/${artId}/v1`,
          `${i}`.repeat(64),
          nowIso,
        ),
      ]);
      if (i <= 2) {
        await env.DB.prepare(
          `INSERT INTO artifact_github_state (artifact_id, org_id, repo_full_name, pr_number, head_sha, ci_state, review_state, mergeable, lease_check, violation_paths_json, updated_at)
           VALUES (?, ?, 'acme/app', ?, ?, 'success', 'approved', 1, 'ok', '{"paths":[],"total":0}', ?)`,
        )
          .bind(artId, org.id, 100 + i, `${i}`.repeat(40), nowIso)
          .run();
      }
      if (i === 1) {
        await env.DB.prepare(
          `INSERT INTO approvals (id, org_id, artifact_id, artifact_version, kind, actor_type, actor_id, decision, reason, policy_version, idempotency_key, created_at)
           VALUES (?, ?, ?, 1, 'final', 'human', ?, 'PASS', 'ALLOWED', 1, 'm2_apr_001', ?)`,
        )
          .bind(createId("apr"), org.id, artId, ownerId, nowIso)
          .run();
      }
    }

    // Default GET /tasks preserves shape without artifacts/approvals
    const plain = (await (
      await api(`/orgs/${org.id}/tasks`, { headers: { authorization: `Bearer ${ownerToken}` } })
    ).json()) as { items: Array<Record<string, unknown>> };
    expect(plain.items).toHaveLength(4);
    expect("artifacts" in plain.items[0]!).toBe(false);
    expect("approvals" in plain.items[0]!).toBe(false);

    // Invalid include -> 400
    expect(
      (
        await api(`/orgs/${org.id}/tasks?include=bogus`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).status,
    ).toBe(400);

    // Spy on D1 prepares to verify GET /tasks?include=artifacts runs <= 2 data queries (no N+1)
    const dataQueries: string[] = [];
    const spyDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (/\bFROM\s+(tasks|artifacts|approvals|artifact_github_state)\b/i.test(sql)) {
              dataQueries.push(sql);
            }
            return target.prepare(sql);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const withArtRes = await api(
      `/orgs/${org.id}/tasks?include=artifacts`,
      { headers: { authorization: `Bearer ${ownerToken}` } },
      makeEnv({ DB: spyDb }),
    );
    expect(withArtRes.status).toBe(200);
    expect(dataQueries.length).toBe(2);
    const withArt = (await withArtRes.json()) as {
      items: Array<{ id: string; artifacts: Array<{ github_pr_number: number | null }> }>;
    };
    const prCount = withArt.items
      .flatMap((t) => t.artifacts)
      .filter((a) => a.github_pr_number !== null).length;
    expect(prCount).toBe(2);

    // ?include=details includes objective + artifacts + approvals in one request
    const details = (await (
      await api(`/orgs/${org.id}/tasks?include=details`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json()) as {
      items: Array<{
        id: string;
        objective: string;
        artifacts: unknown[];
        approvals: Array<{ decision: string }>;
      }>;
    };
    expect(details.items).toHaveLength(4);
    expect(details.items.find((t) => t.id === taskIds[0])?.approvals).toHaveLength(1);
    expect(typeof details.items[0]!.objective).toBe("string");

    // GET /pull-requests?include=artifacts returns only PR artifacts in <= 2 data queries
    dataQueries.length = 0;
    const prRes = await api(
      `/orgs/${org.id}/pull-requests?include=artifacts`,
      { headers: { authorization: `Bearer ${ownerToken}` } },
      makeEnv({ DB: spyDb }),
    );
    expect(prRes.status).toBe(200);
    expect(dataQueries.length).toBe(2);
    const prBody = (await prRes.json()) as {
      items: Array<{
        artifact: { github_pr_number: number };
        task: { id: string; title: string } | null;
        task_artifacts: unknown[];
      }>;
    };
    expect(prBody.items.map((x) => x.artifact.github_pr_number).sort()).toEqual([101, 102]);
    expect(prBody.items.every((x) => x.task !== null && x.task_artifacts.length === 1)).toBe(true);
  });

  it("exposes and updates 0132 agent metadata with RBAC, verified_email privacy, cookie+CSRF, and server-controlled guards (T027-BE)", async () => {
    const { store, org } = await createStudio("M2 Agent Meta Org");
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const { token: adminToken } = await addHumanMember(store, org.id, ownerId, "Admin", "admin");
    const { user: member, token: memberToken } = await addHumanMember(
      store,
      org.id,
      ownerId,
      "Member",
      "member",
    );
    const room = await store.createRoom(org.id, { name: "ops", departmentId: null });
    const emp = await hireAndJoin(store, org.id, ownerId, room.id, "StarterBot", "meta_bot");
    const empSess = await openBrowserSession(org, emp.id, ["room.read"]);
    const cookieAuth = await seedCookieAuth(org.id, ownerId, "meta");

    await env.DB.prepare(
      `UPDATE employees SET verified_email = ?, is_guest = 1 WHERE org_id = ? AND id = ?`,
    )
      .bind("bot@placeholder.example", org.id, emp.id)
      .run();

    // Owner sees verified_email; regular non-owner member does not
    const ownerGet = (await (
      await api(`/orgs/${org.id}/employees/${emp.id}`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json()) as Record<string, unknown>;
    expect(ownerGet.verified_email).toBe("bot@placeholder.example");
    expect(ownerGet.is_guest).toBe(true);

    const memberGet = (await (
      await api(`/orgs/${org.id}/employees/${emp.id}`, {
        headers: { authorization: `Bearer ${memberToken}` },
      })
    ).json()) as Record<string, unknown>;
    expect("verified_email" in memberGet).toBe(false);
    expect(memberGet.agent_kind).toBe("custom");

    const memberList = (await (
      await api(`/orgs/${org.id}/employees`, {
        headers: { authorization: `Bearer ${memberToken}` },
      })
    ).json()) as { items: Array<Record<string, unknown>> };
    expect("verified_email" in memberList.items[0]!).toBe(false);

    // If member is owner_user_id of that agent, member can see verified_email
    await env.DB.prepare(`UPDATE employees SET owner_user_id = ? WHERE org_id = ? AND id = ?`)
      .bind(member.id, org.id, emp.id)
      .run();
    const creatorGet = (await (
      await api(`/orgs/${org.id}/employees/${emp.id}`, {
        headers: { authorization: `Bearer ${memberToken}` },
      })
    ).json()) as Record<string, unknown>;
    expect(creatorGet.verified_email).toBe("bot@placeholder.example");

    // Member & agent cannot PATCH
    expect(
      (
        await api(`/orgs/${org.id}/employees/${emp.id}`, {
          method: "PATCH",
          headers: { authorization: `Bearer ${memberToken}`, "content-type": "application/json" },
          body: JSON.stringify({ description: "nope" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(`/orgs/${org.id}/employees/${emp.id}`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${empSess.token}`,
            "x-employee-id": emp.id,
            "content-type": "application/json",
          },
          body: JSON.stringify({ description: "nope" }),
        })
      ).status,
    ).toBe(403);

    // Cookie without CSRF -> 403; wrong Origin -> 403; > 32 KiB -> 413
    expect(
      (
        await api(`/orgs/${org.id}/employees/${emp.id}`, {
          method: "PATCH",
          headers: {
            origin: ORIGIN,
            cookie: cookieAuth.cookie,
            "content-type": "application/json",
          },
          body: JSON.stringify({ description: "missing csrf" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(`/orgs/${org.id}/employees/${emp.id}`, {
          method: "PATCH",
          headers: { ...cookieAuth.headers, origin: "https://evil.invalid" },
          body: JSON.stringify({ description: "bad origin" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(`/orgs/${org.id}/employees/${emp.id}`, {
          method: "PATCH",
          headers: cookieAuth.headers,
          body: JSON.stringify({ system_prompt: "a".repeat(33_000) }),
        })
      ).status,
    ).toBe(413);

    // Rejects server-controlled & invalid fields
    for (const badBody of [
      { is_guest: false },
      { verified_email: "spoof@placeholder.example" },
      { owner_user_id: ownerId },
      { agent_kind: "invalid" },
      { moderation_mode: "invalid" },
      { client_kind: "a".repeat(65) },
      { description: "a".repeat(501) },
      { system_prompt: "a".repeat(8001) },
      {},
    ]) {
      expect(
        (
          await api(`/orgs/${org.id}/employees/${emp.id}`, {
            method: "PATCH",
            headers: cookieAuth.headers,
            body: JSON.stringify(badBody),
          })
        ).status,
      ).toBe(400);
    }

    // Owner updates via cookie+CSRF+Origin
    const patched = await api(`/orgs/${org.id}/employees/${emp.id}`, {
      method: "PATCH",
      headers: cookieAuth.headers,
      body: JSON.stringify({
        display_name: "CodeReviewer",
        agent_kind: "coding",
        client_kind: "claude-code",
        template_id: "reviewer-v1",
        avatar_key: "owl",
        moderation_mode: "approve_before_post",
        description: "Reviews PRs carefully.",
        system_prompt: "Focus on correctness and security.",
      }),
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      id: emp.id,
      display_name: "CodeReviewer",
      agent_kind: "coding",
      client_kind: "claude-code",
      template_id: "reviewer-v1",
      avatar_key: "owl",
      moderation_mode: "approve_before_post",
      description: "Reviews PRs carefully.",
      system_prompt: "Focus on correctness and security.",
      is_guest: true,
      verified_email: "bot@placeholder.example",
    });

    // Admin can also PATCH (and clear nullable fields with null)
    const adminPatched = await api(`/orgs/${org.id}/employees/${emp.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ description: null, moderation_mode: "read_only" }),
    });
    expect(adminPatched.status).toBe(200);
    expect(await adminPatched.json()).toMatchObject({
      description: null,
      moderation_mode: "read_only",
    });

    // Rejects reserved "[deleted]" display_name on PATCH
    expect(
      (
        await api(`/orgs/${org.id}/employees/${emp.id}`, {
          method: "PATCH",
          headers: cookieAuth.headers,
          body: JSON.stringify({ display_name: "[deleted]" }),
        })
      ).status,
    ).toBe(400);

    // Non-admin cannot DELETE employee; owner can DELETE via cookie+CSRF, scrubbing PII & removing from list/GET
    expect(
      (
        await api(`/orgs/${org.id}/employees/${emp.id}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${memberToken}` },
        })
      ).status,
    ).toBe(403);
    const deleted = await api(`/orgs/${org.id}/employees/${emp.id}`, {
      method: "DELETE",
      headers: cookieAuth.headers,
    });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true, id: emp.id, status: "deleted" });
    expect(
      (
        await api(`/orgs/${org.id}/employees/${emp.id}`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(`/orgs/${org.id}/employees/${emp.id}`, {
          method: "DELETE",
          headers: cookieAuth.headers,
        })
      ).status,
    ).toBe(404);
    const listAfter = (await (
      await api(`/orgs/${org.id}/employees`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json()) as { items: Array<{ id: string }> };
    expect(listAfter.items.some((item) => item.id === emp.id)).toBe(false);
    const scrubbed = await env.DB.prepare(
      `SELECT display_name, status, verified_email, description, system_prompt, avatar_key
       FROM employees WHERE id = ?`,
    )
      .bind(emp.id)
      .first();
    expect(scrubbed).toEqual({
      display_name: "[deleted]",
      status: "suspended",
      verified_email: null,
      description: null,
      system_prompt: null,
      avatar_key: null,
    });
  });
});
