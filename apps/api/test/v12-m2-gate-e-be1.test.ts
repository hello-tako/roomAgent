import { createId, sha256Hex } from "@ai-company/domain";
import type { RoomEnvelope } from "@ai-company/room";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { executeChatBridgeJob, type ChatBridgeQueueJob } from "../src/chat-bridges";
import { executeHostedRunnerJob } from "../src/hosted-runner";
import {
  COOKIE_SESSION_NAME,
  COOKIE_SESSION_PENDING_PREFIX,
  CSRF_COOKIE_NAME,
} from "../src/http-principal";
import worker from "../src/index";
import type { HostedRunnerQueueJob } from "../src/push-queue";
import { sweepPlanHistoryRetention } from "../src/w8-status-emails";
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

async function issueHumanBearer(
  orgId: string,
  userId: string,
): Promise<{
  bearer: string;
  sessionId: string;
}> {
  const res = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (res.decision !== "ALLOW" || !res.token || !res.sessionId) {
    throw new Error(`issueHumanSession failed: ${res.reason}`);
  }
  return { bearer: res.token, sessionId: res.sessionId };
}

async function seedCookieAuth(
  orgId: string,
  userId: string,
  tag: string,
  pending = false,
): Promise<{ cookie: string; csrf: string; headers: Record<string, string> }> {
  const hex = (await sha256Hex(`be1:${orgId}:${userId}:${tag}`)).slice(0, 48);
  const rawCookie = pending
    ? `${COOKIE_SESSION_PENDING_PREFIX}${hex.slice(0, 36)}`
    : ["cses", hex].join("_");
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
  const issued = await issueHumanBearer(orgId, user.id);
  return { user, bearer: issued.bearer, sessionId: issued.sessionId };
}

async function hireAndJoin(
  store: Awaited<ReturnType<typeof createStudio>>["store"],
  orgId: string,
  ownerId: string,
  roomId: string,
  displayName: string,
  roleCode: string,
  perms: string[] = ["room.read", "room.message.send", "task.read"],
) {
  const emp = await hire(store, orgId, displayName);
  const orgStub = organizationStub(orgId);
  expect(
    (
      await orgStub.adoptEmployee({
        orgId,
        actorType: "human",
        actorId: ownerId,
        employeeId: emp.id,
      })
    ).decision,
  ).toBe("ALLOW");
  const role = await store.createRole(orgId, { code: roleCode, name: roleCode });
  for (const perm of perms) {
    await store.assignPermission(orgId, role.id, perm);
  }
  expect(
    (
      await orgStub.adoptRole({
        orgId,
        actorType: "human",
        actorId: ownerId,
        roleId: role.id,
      })
    ).decision,
  ).toBe("ALLOW");
  expect(
    (
      await orgStub.assignRole({
        orgId,
        actorType: "human",
        actorId: ownerId,
        employeeId: emp.id,
        roleId: role.id,
      })
    ).decision,
  ).toBe("ALLOW");
  expect(
    (
      await roomStub(orgId, roomId).join({
        orgId,
        roomId,
        actorType: "human",
        actorId: ownerId,
        employeeId: emp.id,
      })
    ).decision,
  ).toBe("ALLOW");
  return emp;
}

type WsFrame = RoomEnvelope & { data?: Record<string, unknown> };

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

async function openHumanSocket(
  orgId: string,
  roomId: string,
  bearer: string,
): Promise<{ ws: WebSocket; frames: WsFrame[] }> {
  const res = await exports.default.fetch(
    `https://company.local/orgs/${orgId}/rooms/${roomId}/socket`,
    { headers: { Upgrade: "websocket" } },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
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
      data: { actor_type: "human", token: bearer },
    }),
  );
  await until(frames, (list) => list.some((f) => f.type === "session.ready"), "session.ready");
  frames.length = 0;
  return { ws, frames };
}

async function openAgentSocket(
  orgId: string,
  roomId: string,
  employeeId: string,
  bearer: string,
): Promise<{ ws: WebSocket; frames: WsFrame[] }> {
  const res = await exports.default.fetch(
    `https://company.local/orgs/${orgId}/rooms/${roomId}/socket`,
    { headers: { Upgrade: "websocket" } },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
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
      data: { employee_id: employeeId, token: bearer },
    }),
  );
  await until(
    frames,
    (list) => list.some((f) => f.type === "session.ready"),
    "agent session.ready",
  );
  frames.length = 0;
  return { ws, frames };
}

async function installRoomQueueSpy(
  orgId: string,
  roomId: string,
): Promise<{
  jobs: Array<Record<string, unknown>>;
  streams: string[];
}> {
  const jobs: Array<Record<string, unknown>> = [];
  const streams: string[] = [];
  await runInDurableObject(roomStub(orgId, roomId), (instance) => {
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
            send: async (job: Record<string, unknown>) => {
              jobs.push(job);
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
  return { jobs, streams };
}

describe("V12 M2 Gate C & Gate E BE-1 regressions", () => {
  it("Gate C NO_COOKIE + L-02: roomAccess accepts cookie auth with CSRF/Origin and maps TOTP_REQUIRED to 401", async () => {
    const { store, org } = await createStudio("BE1 Cookie Access Org");
    const ownerId = org.createdByUserId;
    const room = await store.createRoom(org.id, { name: "ops", departmentId: null });
    const { user: member } = await addHumanMember(store, org.id, ownerId, "Member", "member");
    const cookieAuth = await seedCookieAuth(org.id, ownerId, "ops_ok");
    const pendingAuth = await seedCookieAuth(org.id, ownerId, "ops_totp", true);

    const auditRes = await api(`/orgs/${org.id}/rooms/${room.id}/ops/audit`, {
      headers: { cookie: cookieAuth.cookie },
    });
    expect(auditRes.status).toBe(200);

    const boardRes = await api(`/orgs/${org.id}/rooms/${room.id}/ops/board`, {
      headers: { cookie: cookieAuth.cookie },
    });
    expect(boardRes.status).toBe(200);

    // Cookie mutation without CSRF -> 403 CSRF_INVALID
    const noCsrf = await api(`/orgs/${org.id}/rooms/${room.id}/ops/roles/${member.id}`, {
      method: "PUT",
      headers: { origin: ORIGIN, cookie: cookieAuth.cookie, "content-type": "application/json" },
      body: JSON.stringify({ role: "approver" }),
    });
    expect(noCsrf.status).toBe(403);
    expect(((await noCsrf.json()) as { error: { code: string } }).error.code).toBe("CSRF_INVALID");

    // Cookie mutation with wrong Origin -> 403
    const badOrigin = await api(`/orgs/${org.id}/rooms/${room.id}/ops/roles/${member.id}`, {
      method: "PUT",
      headers: { ...cookieAuth.headers, origin: "https://evil.invalid" },
      body: JSON.stringify({ role: "approver" }),
    });
    expect(badOrigin.status).toBe(403);

    // Cookie mutation with valid CSRF + Origin -> 200
    const roleOk = await api(`/orgs/${org.id}/rooms/${room.id}/ops/roles/${member.id}`, {
      method: "PUT",
      headers: cookieAuth.headers,
      body: JSON.stringify({ role: "approver" }),
    });
    expect(roleOk.status).toBe(200);

    // TOTP_REQUIRED returns 401 on both roomAccess and room-chat-route (L-02)
    const totpOps = await api(`/orgs/${org.id}/rooms/${room.id}/ops/audit`, {
      headers: { cookie: pendingAuth.cookie },
    });
    expect(totpOps.status).toBe(401);
    expect(((await totpOps.json()) as { error: { code: string } }).error.code).toBe(
      "TOTP_REQUIRED",
    );

    const totpChat = await api(`/orgs/${org.id}/rooms/${room.id}/messages/search?q=hello`, {
      headers: { cookie: pendingAuth.cookie },
    });
    expect(totpChat.status).toBe(401);
    expect(((await totpChat.json()) as { error: { code: string } }).error.code).toBe(
      "TOTP_REQUIRED",
    );
  });

  it("H-02: blocks outbound chat bridges when employee is suspended, deleted, or left room", async () => {
    const { store, org } = await createStudio("BE1 Bridge H02 Org");
    const ownerId = org.createdByUserId;
    const room = await store.createRoom(org.id, { name: "bridge-room", departmentId: null });
    const bot = await hireAndJoin(store, org.id, ownerId, room.id, "BridgeBot", "br_bot");
    const bridgeId = `chb_${createId("evt").slice(4)}`;
    await env.DB.prepare(
      `INSERT INTO chat_app_bridges
         (id, org_id, room_id, employee_id, platform, external_channel_id, bot_token_enc, webhook_secret_enc, bot_token_hint, status, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'telegram', '-999', 'placeholder-val', 'placeholder-val', '...0', 'active', ?, datetime('now'), datetime('now'))`,
    )
      .bind(bridgeId, org.id, room.id, bot.id, ownerId)
      .run();

    const { jobs } = await installRoomQueueSpy(org.id, room.id);
    const baseJob: ChatBridgeQueueJob = {
      kind: "v7_chat_bridge_outbound",
      org_id: org.id,
      room_id: room.id,
      bridge_id: bridgeId,
      employee_id: bot.id,
      seq: 1,
      event_id: createId("evt"),
      actor_type: "human",
      actor_id: ownerId,
      body: "hello bridge",
      attempt: 1,
    };
    const fetcher = vi.fn(
      async () => new Response("ok", { status: 200 }),
    ) as unknown as typeof fetch;

    // 1. Deleted display_name
    await env.DB.prepare(`UPDATE employees SET display_name = '[deleted]' WHERE id = ?`)
      .bind(bot.id)
      .run();
    await roomStub(org.id, room.id).postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      body: "msg after delete name",
      idempotencyKey: "be1_h02_msg_001",
    });
    expect(jobs.filter((j) => j.kind === "v7_chat_bridge_outbound")).toHaveLength(0);
    expect((await executeChatBridgeJob(makeEnv(), baseJob, fetcher)).outcome).toBe("skipped");

    // 2. Suspended status
    await env.DB.prepare(
      `UPDATE employees SET display_name = 'BridgeBot', status = 'suspended' WHERE id = ?`,
    )
      .bind(bot.id)
      .run();
    await roomStub(org.id, room.id).postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      body: "msg after suspend",
      idempotencyKey: "be1_h02_msg_002",
    });
    expect(jobs.filter((j) => j.kind === "v7_chat_bridge_outbound")).toHaveLength(0);
    expect((await executeChatBridgeJob(makeEnv(), baseJob, fetcher)).outcome).toBe("skipped");

    // 3. Left room_memberships
    await env.DB.prepare(`UPDATE employees SET status = 'active' WHERE id = ?`).bind(bot.id).run();
    await env.DB.prepare(
      `UPDATE room_memberships SET status = 'left' WHERE org_id = ? AND room_id = ? AND employee_id = ?`,
    )
      .bind(org.id, room.id, bot.id)
      .run();
    await roomStub(org.id, room.id).postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      body: "msg after leave",
      idempotencyKey: "be1_h02_msg_003",
    });
    expect(jobs.filter((j) => j.kind === "v7_chat_bridge_outbound")).toHaveLength(0);
    expect((await executeChatBridgeJob(makeEnv(), baseJob, fetcher)).outcome).toBe("skipped");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("H-03 + L-04: suppresses thread bridge leaks, enforces pause/mute/rate/turn-cap/mention limits, resets on human reply, and indexes/wakes on POST /threads", async () => {
    const { store, org } = await createStudio("BE1 Thread Loop Org");
    const ownerId = org.createdByUserId;
    const { bearer: ownerBearer } = await issueHumanBearer(org.id, ownerId);
    const room = await store.createRoom(org.id, { name: "thr-loop", departmentId: null });
    const alpha = await hireAndJoin(store, org.id, ownerId, room.id, "Alpha", "be1_alpha");
    const beta = await hireAndJoin(store, org.id, ownerId, room.id, "Beta", "be1_beta");
    const alphaSess = await openBrowserSession(org, alpha.id, ["room.read", "room.message.send"]);
    const betaSess = await openBrowserSession(org, beta.id, ["room.read", "room.message.send"]);

    // Active bridge + push targets
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO chat_app_bridges
           (id, org_id, room_id, employee_id, platform, external_channel_id, bot_token_enc, webhook_secret_enc, bot_token_hint, status, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'slack', 'C1', 'placeholder-val', 'placeholder-val', '...1', 'active', ?, datetime('now'), datetime('now'))`,
      ).bind(`chb_${createId("evt").slice(4)}`, org.id, room.id, beta.id, ownerId),
      env.DB.prepare(
        `INSERT INTO agent_push_targets
           (id, org_id, employee_id, kind, url, signing_secret, status, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'webhook', 'https://placeholder.invalid/a', 'placeholder-val', 'active', ?, datetime('now'), datetime('now'))`,
      ).bind(createId("whk"), org.id, alpha.id, ownerId),
      env.DB.prepare(
        `INSERT INTO agent_push_targets
           (id, org_id, employee_id, kind, url, signing_secret, status, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'webhook', 'https://placeholder.invalid/b', 'placeholder-val', 'active', ?, datetime('now'), datetime('now'))`,
      ).bind(createId("whk"), org.id, beta.id, ownerId),
    ]);

    const root = await roomStub(org.id, room.id).postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      body: "Root note",
      idempotencyKey: "be1_h03_root_001",
    });
    const parentSeq = root.event!.seq;
    const { jobs, streams } = await installRoomQueueSpy(org.id, room.id);

    // L-04: POST /threads with initial body indexes into FTS5, wakes @Alpha, and never leaks to chat bridge
    const createRes = await api(`/orgs/${org.id}/rooms/${room.id}/threads`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Initial wake",
        root_event_seq: parentSeq,
        body: "Hello @Alpha quartz-init-marker",
      }),
    });
    expect(createRes.status).toBe(201);
    const threadId = ((await createRes.json()) as { thread: { id: string } }).thread.id;
    expect(streams).toEqual([alpha.id]);
    expect(jobs.filter((j) => j.kind === "v7_chat_bridge_outbound")).toHaveLength(0);

    const searchInit = (await (
      await api(`/orgs/${org.id}/rooms/${room.id}/messages/search?q=quartz-init-marker`, {
        headers: { authorization: `Bearer ${ownerBearer}` },
      })
    ).json()) as { items: Array<{ seq: number }> };
    expect(searchInit.items.some((item) => item.seq === parentSeq)).toBe(true);

    // Configure turn cap = 2 and test TURN_CAP suppression + human reset
    await roomStub(org.id, room.id).configureLimits({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      turnCap: 2,
      agentRatePerMin: 20,
    });

    const replyAs = (bearer: string, body: string, empId?: string) =>
      api(`/orgs/${org.id}/rooms/${room.id}/threads/${threadId}/replies`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          ...(empId ? { "x-employee-id": empId } : {}),
          "content-type": "application/json",
        },
        body: JSON.stringify({ body }),
      });

    // Turn 1: Alpha -> Beta (wakes Beta)
    streams.length = 0;
    jobs.length = 0;
    expect((await replyAs(alphaSess.token, "Ping @Beta 1", alpha.id)).status).toBe(201);
    expect(streams).toEqual([beta.id]);
    expect(jobs.filter((j) => j.kind === "v7_chat_bridge_outbound")).toHaveLength(0);

    // Turn 2: Beta -> Alpha (hits turnCap = 2 -> trips, suppresses wake)
    streams.length = 0;
    expect((await replyAs(betaSess.token, "Ping @Alpha 2", beta.id)).status).toBe(201);
    expect(streams).toEqual([]);

    // Turn 3 while tripped: suppressed
    streams.length = 0;
    expect((await replyAs(alphaSess.token, "Ping @Beta 3", alpha.id)).status).toBe(201);
    expect(streams).toEqual([]);

    // Human reply resets consecutive agent turns
    expect((await replyAs(ownerBearer, "Human check-in")).status).toBe(201);
    streams.length = 0;
    expect((await replyAs(alphaSess.token, "Ping @Beta after reset", alpha.id)).status).toBe(201);
    expect(streams).toEqual([beta.id]);

    // Paused room suppresses agent wake
    await runInDurableObject(roomStub(org.id, room.id), (_inst, state) => {
      state.storage.sql.exec(
        `UPDATE room_state SET state = 'paused', consecutive_agent_turns = 0, turn_cap_tripped_at = NULL WHERE id = 1`,
      );
    });
    streams.length = 0;
    expect((await replyAs(alphaSess.token, "Ping @Beta paused", alpha.id)).status).toBe(201);
    expect(streams).toEqual([]);

    // Muted agent suppresses wake
    await runInDurableObject(roomStub(org.id, room.id), (_inst, state) => {
      state.storage.sql.exec(`UPDATE room_state SET state = 'active' WHERE id = 1`);
      state.storage.sql.exec(
        `INSERT OR IGNORE INTO muted_agents (employee_id, muted_by, muted_at) VALUES (?, ?, datetime('now'))`,
        alpha.id,
        ownerId,
      );
    });
    streams.length = 0;
    expect((await replyAs(alphaSess.token, "Ping @Beta muted", alpha.id)).status).toBe(201);
    expect(streams).toEqual([]);

    // Rate limit suppresses wake
    await runInDurableObject(roomStub(org.id, room.id), (_inst, state) => {
      state.storage.sql.exec(`DELETE FROM muted_agents`);
      state.storage.sql.exec(
        `UPDATE room_state SET consecutive_agent_turns = 0, turn_cap_tripped_at = NULL WHERE id = 1`,
      );
    });
    await roomStub(org.id, room.id).configureLimits({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      turnCap: 20,
      agentRatePerMin: 1,
    });
    streams.length = 0;
    expect((await replyAs(alphaSess.token, "Ping @Beta rate limited", alpha.id)).status).toBe(201);
    expect(streams).toEqual([]);

    // Mention limit > 10 returns 0 wakes
    const extras: string[] = [];
    for (let i = 0; i < 11; i += 1) {
      const e = await hireAndJoin(store, org.id, ownerId, room.id, `Extra${i}`, `be1_ex_${i}`);
      extras.push(`@Extra${i}`);
      void e;
    }
    streams.length = 0;
    expect((await replyAs(ownerBearer, `Ping ${extras.join(" ")}`)).status).toBe(201);
    expect(streams).toEqual([]);
  });

  it("H-04: executes hosted runner on thread replies against reply body, distinct negative trigger_seq, thread context, and skips ackDelivery", async () => {
    const { store, org } = await createStudio("BE1 Runner Thread Org");
    const ownerId = org.createdByUserId;
    const room = await store.createRoom(org.id, { name: "runner-thr", departmentId: null });
    const alpha = await hireAndJoin(store, org.id, ownerId, room.id, "AlphaRun", "be1_ralpha");
    const beta = await hireAndJoin(store, org.id, ownerId, room.id, "BetaRun", "be1_rbeta");
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO hosted_agent_runners
           (id, org_id, employee_id, provider, model, api_key_enc, api_key_hint, system_prompt, max_tokens, monthly_budget_cents, status, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'openai', 'gpt-4o-mini', 'placeholder-key-alpha', '...a', 'Be brief.', 120, 500, 'active', ?, ?, ?)`,
      ).bind(`hrun_${createId("evt").slice(4)}`, org.id, alpha.id, ownerId, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO hosted_agent_runners
           (id, org_id, employee_id, provider, model, api_key_enc, api_key_hint, system_prompt, max_tokens, monthly_budget_cents, status, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'openai', 'gpt-4o-mini', 'placeholder-key-beta', '...b', 'Be brief.', 120, 500, 'active', ?, ?, ?)`,
      ).bind(`hrun_${createId("evt").slice(4)}`, org.id, beta.id, ownerId, nowIso, nowIso),
    ]);

    // Root room message mentions ONLY BetaRun
    const root = await roomStub(org.id, room.id).postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      body: "Root @BetaRun only",
      idempotencyKey: "be1_h04_root_001",
    });
    const parentSeq = root.event!.seq;
    const threadId = `thr_${createId("evt").slice(4)}`;
    const msg1Id = `tmsg_${createId("evt").slice(4)}`;
    const msg2Id = `tmsg_${createId("evt").slice(4)}`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO w3_message_threads
           (id, org_id, room_id, root_event_seq, title, message_count, created_by_type, created_by_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'T', 1, 'human', ?, ?, ?)`,
      ).bind(threadId, org.id, room.id, parentSeq, ownerId, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO w3_thread_messages
           (id, thread_id, org_id, room_id, author_type, author_id, body, created_at)
         VALUES (?, ?, ?, ?, 'human', ?, 'Hey @AlphaRun canary-thread-reply-one', ?)`,
      ).bind(msg1Id, threadId, org.id, room.id, ownerId, nowIso),
    ]);

    const { jobs } = await installRoomQueueSpy(org.id, room.id);
    await roomStub(org.id, room.id).notifyThreadReply({
      orgId: org.id,
      roomId: room.id,
      threadId,
      parentSeq,
      message: { id: msg1Id },
      messageId: msg1Id,
      actorType: "human",
      actorId: ownerId,
      body: "Hey @AlphaRun canary-thread-reply-one",
      messageCount: 1,
    });
    const queued = jobs.find((j) => j.kind === "v7_hosted_runner" && j.employee_id === alpha.id) as
      HostedRunnerQueueJob | undefined;
    expect(queued).toBeDefined();
    expect(queued?.thread_id).toBe(threadId);
    expect(queued?.trigger_message_id).toBe(msg1Id);

    // Wrap ROOM stub to verify ackDelivery is never called for thread replies
    const ackCalls: unknown[] = [];
    const baseRoom = roomStub(org.id, room.id);
    const wrappedRoom = {
      ackDelivery: async (arg: unknown) => {
        ackCalls.push(arg);
        return baseRoom.ackDelivery(arg as never);
      },
      history: (arg: unknown) => baseRoom.history(arg as never),
      summaryMessages: (a: unknown, b: unknown) => baseRoom.summaryMessages(a as never, b as never),
      listDeliveries: (arg: unknown) => baseRoom.listDeliveries(arg as never),
      heartbeat: (arg: unknown) => baseRoom.heartbeat(arg as never),
      postMessage: (arg: unknown) => baseRoom.postMessage(arg as never),
      note: (arg: unknown) => baseRoom.note(arg as never),
      emitSystemEvent: (arg: unknown) => baseRoom.emitSystemEvent(arg as never),
      streamMessageDelta: (arg: unknown) => baseRoom.streamMessageDelta(arg as never),
    };
    const runnerEnv = makeEnv({
      ROOM: { getByName: () => wrappedRoom },
    });

    const prompts: string[] = [];
    const okOpenAi = (async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: string }>;
      };
      prompts.push(parsed.messages.map((m) => m.content).join("\n"));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `Ack ${prompts.length}` } }],
          usage: { prompt_tokens: 50, completion_tokens: 10 },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    // BetaRun (mentioned in root, NOT in thread reply) must be skipped
    const betaRes = await executeHostedRunnerJob(
      runnerEnv,
      { ...queued!, employee_id: beta.id },
      okOpenAi,
      2000,
    );
    expect(betaRes).toEqual({ outcome: "skipped", reason: "NOT_ADDRESSED" });

    // AlphaRun runs on reply 1
    const r1 = await executeHostedRunnerJob(runnerEnv, queued!, okOpenAi, 2000);
    expect(r1.outcome).toBe("completed");
    expect(prompts[0]).toContain("canary-thread-reply-one");
    expect(ackCalls).toHaveLength(0);

    // Re-running reply 1 is deterministic duplicate
    const r1Dup = await executeHostedRunnerJob(runnerEnv, queued!, okOpenAi, 2000);
    expect(r1Dup.outcome).toBe("duplicate");

    // Second reply (even before D1 insert, unrooted trigger_seq=0) does not collide and appends job.body
    const r2 = await executeHostedRunnerJob(
      runnerEnv,
      {
        ...queued!,
        trigger_seq: 0,
        trigger_event_id: msg2Id,
        trigger_message_id: msg2Id,
        body: "Follow-up @AlphaRun canary-thread-reply-two",
      },
      okOpenAi,
      2000,
    );
    expect(r2.outcome).toBe("completed");
    expect(prompts[1]).toContain("canary-thread-reply-two");
    expect(ackCalls).toHaveLength(0);

    const runSeqs = (
      await env.DB.prepare(
        `SELECT trigger_seq FROM hosted_runner_runs WHERE org_id = ? AND employee_id = ? ORDER BY trigger_seq ASC`,
      )
        .bind(org.id, alpha.id)
        .all<{ trigger_seq: number }>()
    ).results.map((r) => r.trigger_seq);
    expect(runSeqs).toHaveLength(2);
    expect(runSeqs[0]).not.toBe(runSeqs[1]);
    expect(runSeqs.every((s) => s <= -1_000_000_000)).toBe(true);
  });

  it("M-02: fails closed on empty room search/reactions, enforces cutoff on reactions & PRs, validates root_event_seq, and prunes in sweepPlanHistoryRetention", async () => {
    const { store, org } = await createStudio("BE1 Retention M02 Org");
    const ownerId = org.createdByUserId;
    const { bearer } = await issueHumanBearer(org.id, ownerId);
    const emptyRoom = await store.createRoom(org.id, { name: "empty", departmentId: null });
    const room = await store.createRoom(org.id, { name: "aged", departmentId: null });
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 400 * 86_400_000).toISOString();
    const billedEnv = makeEnv({ BILLING_ENABLED: "1" });

    // Seed stale rows in empty room (DO head = 0 -> minSeq = null -> must fail closed!)
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO room_message_search_index (room_id, org_id, seq, body) VALUES (?, ?, 1, 'orphan stale secret')`,
      ).bind(emptyRoom.id, org.id),
      env.DB.prepare(
        `INSERT INTO room_message_reactions (org_id, room_id, seq, actor_id, emoji, created_at) VALUES (?, ?, 1, ?, '👍', ?)`,
      ).bind(org.id, emptyRoom.id, ownerId, oldIso),
    ]);
    const emptySearch = (await (
      await api(
        `/orgs/${org.id}/rooms/${emptyRoom.id}/messages/search?q=orphan`,
        { headers: { authorization: `Bearer ${bearer}` } },
        billedEnv,
      )
    ).json()) as { items: unknown[] };
    expect(emptySearch.items).toEqual([]);
    const emptyReactSeqs = (await (
      await api(
        `/orgs/${org.id}/rooms/${emptyRoom.id}/reactions?seqs=1`,
        { headers: { authorization: `Bearer ${bearer}` } },
        billedEnv,
      )
    ).json()) as { items: unknown[] };
    expect(emptyReactSeqs.items).toEqual([]);
    const emptyReactSince = (await (
      await api(
        `/orgs/${org.id}/rooms/${emptyRoom.id}/reactions?since_seq=0`,
        { headers: { authorization: `Bearer ${bearer}` } },
        billedEnv,
      )
    ).json()) as { items: unknown[] };
    expect(emptyReactSince.items).toEqual([]);

    // Aged vs fresh messages
    const m1 = await roomStub(org.id, room.id).postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      body: "aged-retention-marker",
      idempotencyKey: "be1_m02_001",
    });
    const m2 = await roomStub(org.id, room.id).postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      body: "fresh-retention-marker",
      idempotencyKey: "be1_m02_002",
    });
    const s1 = m1.event!.seq;
    const s2 = m2.event!.seq;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO room_message_reactions (org_id, room_id, seq, actor_id, emoji, created_at) VALUES (?, ?, ?, ?, '👍', ?)`,
      ).bind(org.id, room.id, s1, ownerId, nowIso),
      env.DB.prepare(
        `INSERT INTO room_message_reactions (org_id, room_id, seq, actor_id, emoji, created_at) VALUES (?, ?, ?, ?, '🎉', ?)`,
      ).bind(org.id, room.id, s2, ownerId, nowIso),
    ]);
    await runInDurableObject(roomStub(org.id, room.id), (_inst, state) => {
      state.storage.sql.exec(`UPDATE events SET created_at = ? WHERE seq = ?`, oldIso, s1);
    });

    const rSeqs = (await (
      await api(
        `/orgs/${org.id}/rooms/${room.id}/reactions?seqs=${s1},${s2}`,
        { headers: { authorization: `Bearer ${bearer}` } },
        billedEnv,
      )
    ).json()) as { items: Array<{ seq: number }> };
    expect(rSeqs.items.map((x) => x.seq)).toEqual([s2]);

    const rSince = (await (
      await api(
        `/orgs/${org.id}/rooms/${room.id}/reactions?since_seq=${s1}`,
        { headers: { authorization: `Bearer ${bearer}` } },
        billedEnv,
      )
    ).json()) as { items: Array<{ seq: number }> };
    expect(rSince.items.map((x) => x.seq)).toEqual([s2]);

    // POST reaction to expired seq -> 404
    const reactExpired = await api(
      `/orgs/${org.id}/rooms/${room.id}/messages/${s1}/reactions`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ emoji: "🚀" }),
      },
      billedEnv,
    );
    expect(reactExpired.status).toBe(404);

    // POST /threads rejects future root_event_seq
    const futureThread = await api(`/orgs/${org.id}/rooms/${room.id}/threads`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Future", root_event_seq: s2 + 5 }),
    });
    expect(futureThread.status).toBe(400);
    const unrootedThread = await api(`/orgs/${org.id}/rooms/${room.id}/threads`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Unrooted", root_event_seq: 0 }),
    });
    expect(unrootedThread.status).toBe(201);

    // sweepPlanHistoryRetention prunes aged search index & reactions while preserving fresh rows
    const swept = await sweepPlanHistoryRetention(billedEnv, Date.now());
    expect(swept.pruned_search_index).toBeGreaterThanOrEqual(1);
    expect(swept.pruned_reactions).toBeGreaterThanOrEqual(1);
    const leftSearch = (
      await env.DB.prepare(
        `SELECT seq FROM room_message_search_index WHERE org_id = ? AND room_id = ?`,
      )
        .bind(org.id, room.id)
        .all<{ seq: number }>()
    ).results.map((r) => Number(r.seq));
    expect(leftSearch).toEqual([s2]);
    const leftReact = (
      await env.DB.prepare(
        `SELECT seq FROM room_message_reactions WHERE org_id = ? AND room_id = ?`,
      )
        .bind(org.id, room.id)
        .all<{ seq: number }>()
    ).results.map((r) => Number(r.seq));
    expect(leftReact).toEqual([s2]);
    await env.DB.prepare(
      `INSERT INTO room_message_search_index(room_message_search_index) VALUES('integrity-check')`,
    ).run();

    // GET /pull-requests filters out old orphan (task_id IS NULL) PRs
    const oldArt = createId("art");
    const newArt = createId("art");
    for (const [artId, ts, prNum] of [
      [oldArt, oldIso, 201],
      [newArt, nowIso, 202],
    ] as const) {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO artifacts (id, org_id, room_id, task_id, creator_type, creator_id, canonical_version, created_at, updated_at)
           VALUES (?, ?, ?, NULL, 'human', ?, 1, ?, ?)`,
        ).bind(artId, org.id, room.id, ownerId, ts, ts),
        env.DB.prepare(
          `INSERT INTO artifact_versions (org_id, artifact_id, version, r2_key, sha256, media_type, size, filename, created_at)
           VALUES (?, ?, 1, ?, ?, 'text/plain', 10, 'p.diff', ?)`,
        ).bind(
          org.id,
          artId,
          `org/${org.id}/project/${room.id}/artifact/${artId}/v1`,
          "a".repeat(64),
          ts,
        ),
        env.DB.prepare(
          `INSERT INTO artifact_github_state (artifact_id, org_id, repo_full_name, pr_number, head_sha, ci_state, review_state, mergeable, lease_check, violation_paths_json, updated_at)
           VALUES (?, ?, 'acme/app', ?, ?, 'success', 'approved', 1, 'ok', '{"paths":[],"total":0}', ?)`,
        ).bind(artId, org.id, prNum, "b".repeat(40), ts),
      ]);
    }
    const prRes = (await (
      await api(
        `/orgs/${org.id}/pull-requests`,
        { headers: { authorization: `Bearer ${bearer}` } },
        makeEnv({ W7_ENTITLEMENTS_V2_ENABLED: "1" }),
      )
    ).json()) as { items: Array<{ artifact: { id: string } }> };
    expect(prRes.items.map((x) => x.artifact.id)).toEqual([newArt]);
  });

  it("M-03: throttles is_typing=false and blocks viewer, agent_readonly, and revoked WS typing frames", async () => {
    const { store, org } = await createStudio("BE1 Typing M03 Org");
    const ownerId = org.createdByUserId;
    const { bearer: ownerBearer } = await issueHumanBearer(org.id, ownerId);
    const { bearer: viewerBearer } = await addHumanMember(
      store,
      org.id,
      ownerId,
      "Viewer",
      "viewer",
    );
    const { bearer: revokedBearer } = await addHumanMember(
      store,
      org.id,
      ownerId,
      "Revoked",
      "member",
    );
    const room = await store.createRoom(org.id, { name: "type-guard", departmentId: null });
    const roEmp = await hireAndJoin(store, org.id, ownerId, room.id, "RoBot", "be1_ro");
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'employee', ?, 'agent_readonly')`,
    )
      .bind(org.id, room.id, roEmp.id)
      .run();
    const roSess = await openBrowserSession(org, roEmp.id, ["room.read", "room.message.send"]);

    // emitTyping throttles BOTH true and false
    const t1 = await roomStub(org.id, room.id).emitTyping({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      isTyping: true,
    });
    const t2 = await roomStub(org.id, room.id).emitTyping({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      isTyping: false,
    });
    const t3 = await roomStub(org.id, room.id).emitTyping({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      isTyping: true,
    });
    expect(t1).toEqual({ ok: true, throttled: false });
    expect(t2).toEqual({ ok: true, throttled: true });
    expect(t3).toEqual({ ok: true, throttled: true });

    const { ws: wsPeer, frames: peerFrames } = await openHumanSocket(org.id, room.id, ownerBearer);
    const { ws: wsViewer, frames: viewerFrames } = await openHumanSocket(
      org.id,
      room.id,
      viewerBearer,
    );
    const { ws: wsRo, frames: roFrames } = await openAgentSocket(
      org.id,
      room.id,
      roEmp.id,
      roSess.token,
    );
    const { ws: wsRevoked, frames: revokedFrames } = await openHumanSocket(
      org.id,
      room.id,
      revokedBearer,
    );
    try {
      wsViewer.send(JSON.stringify({ type: "typing", is_typing: true }));
      await until(viewerFrames, (l) => l.some((f) => f.type === "error"), "viewer rejected");

      wsRo.send(JSON.stringify({ type: "typing", is_typing: true }));
      await until(roFrames, (l) => l.some((f) => f.type === "error"), "readonly agent rejected");

      const revoked = await organizationStub(org.id).revokeHumanSessionToken({
        orgId: org.id,
        token: revokedBearer,
      });
      expect(revoked.decision).toBe("ALLOW");
      wsRevoked.send(JSON.stringify({ type: "typing", is_typing: true }));
      await until(
        revokedFrames,
        (l) => l.some((f) => f.type === "session.revoked"),
        "revoked session closed",
      );

      expect(peerFrames.filter((f) => f.type === "typing")).toHaveLength(0);
    } finally {
      wsPeer.close();
      wsViewer.close();
      wsRo.close();
      wsRevoked.close();
    }
  });

  it("M-04: DELETE task comment requires room.message.send scope", async () => {
    const { store, org } = await createStudio("BE1 Comment M04 Org");
    const ownerId = org.createdByUserId;
    const room = await store.createRoom(org.id, { name: "cmt", departmentId: null });
    const emp = await hireAndJoin(store, org.id, ownerId, room.id, "CmtBot", "be1_cmt");
    const writeSess = await openBrowserSession(org, emp.id, [
      "room.read",
      "room.message.send",
      "task.read",
    ]);
    const createdTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      idempotencyKey: "be1_m04_task_01",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Check comment delete",
      objective: "Scope test",
      roomId: room.id,
      dependsOn: [],
    });
    const taskId = createdTask.taskId!;
    const postRes = await api(`/orgs/${org.id}/tasks/${taskId}/comments`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${writeSess.token}`,
        "x-employee-id": emp.id,
        "content-type": "application/json",
      },
      body: JSON.stringify({ body: "Author comment" }),
    });
    expect(postRes.status).toBe(201);
    const commentId = ((await postRes.json()) as { comment: { id: string } }).comment.id;

    // Even as the author, lacking room.message.send must fail with 403
    const readOnlySess = await openBrowserSession(org, emp.id, ["room.read", "task.read"]);
    const delReadOnly = await api(`/orgs/${org.id}/tasks/${taskId}/comments/${commentId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${readOnlySess.token}`, "x-employee-id": emp.id },
    });
    expect(delReadOnly.status).toBe(403);

    const writeSess2 = await openBrowserSession(org, emp.id, [
      "room.read",
      "room.message.send",
      "task.read",
    ]);
    const delWrite = await api(`/orgs/${org.id}/tasks/${taskId}/comments/${commentId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${writeSess2.token}`, "x-employee-id": emp.id },
    });
    expect(delWrite.status).toBe(200);
  });

  it("M-05 + L-01 + L-05: validates emojis, caps reactions, rejects future seq & double-encoded DELETE, and clamps/deduplicates read receipts", async () => {
    const { store, org } = await createStudio("BE1 React M05 Org");
    const ownerId = org.createdByUserId;
    const { bearer: ownerBearer } = await issueHumanBearer(org.id, ownerId);
    const { bearer: peerBearer } = await addHumanMember(store, org.id, ownerId, "Peer", "member");
    const room = await store.createRoom(org.id, { name: "react", departmentId: null });
    const m1 = await roomStub(org.id, room.id).postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      body: "one",
      idempotencyKey: "be1_m05_001",
    });
    const m2 = await roomStub(org.id, room.id).postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      body: "two",
      idempotencyKey: "be1_m05_002",
    });
    const seq1 = m1.event!.seq;
    const seq2 = m2.event!.seq;

    const addReact = (seq: number, emoji: string, tok = ownerBearer) =>
      api(`/orgs/${org.id}/rooms/${room.id}/messages/${seq}/reactions`, {
        method: "POST",
        headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
        body: JSON.stringify({ emoji }),
      });

    // Future seq rejected
    expect((await addReact(999, "👍")).status).toBe(404);

    // Invalid non-emoji strings rejected
    for (const bad of ["a1", "<script>", "100%", "1", "*"]) {
      expect((await addReact(seq1, bad)).status).toBe(400);
    }

    // Valid emojis including all 6 quick reactions + keycap + flag + ZWJ (12 total for owner)
    const first12 = ["👍", "❤️", "🎉", "🚀", "👀", "😂", "1️⃣", "🇯🇵", "👨‍👩‍👧", "🔥", "✅", "💡"];
    for (const e of first12) {
      expect((await addReact(seq1, e, ownerBearer)).status).toBe(200);
    }
    // 13th distinct emoji for same actor -> 409 REACTION_LIMIT_REACHED
    const r13 = await addReact(seq1, "🎯", ownerBearer);
    expect(r13.status).toBe(409);
    expect(((await r13.json()) as { error: { code: string } }).error.code).toBe(
      "REACTION_LIMIT_REACHED",
    );
    // Re-adding existing emoji by same actor stays idempotent 200
    expect((await addReact(seq1, "👍", ownerBearer)).status).toBe(200);

    // Peer adds 8 more distinct emojis (total 20 on seq1)
    const next8 = ["🎯", "🙌", "👏", "🤔", "😎", "🥳", "⚡", "🧠"];
    for (const e of next8) {
      expect((await addReact(seq1, e, peerBearer)).status).toBe(200);
    }
    // 21st distinct emoji on seq1 -> 409 REACTION_LIMIT_REACHED
    const r21 = await addReact(seq1, "🌟", peerBearer);
    expect(r21.status).toBe(409);
    // Peer can still add an already-present emoji on seq1
    expect((await addReact(seq1, "👍", peerBearer)).status).toBe(200);

    // L-01: double-encoded DELETE rejected with 400 and does not remove reaction
    const doubleEnc = encodeURIComponent(encodeURIComponent("❤️"));
    expect(
      (
        await api(`/orgs/${org.id}/rooms/${room.id}/messages/${seq1}/reactions/${doubleEnc}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${ownerBearer}` },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(
          `/orgs/${org.id}/rooms/${room.id}/messages/${seq1}/reactions/${encodeURIComponent("❤️")}`,
          {
            method: "DELETE",
            headers: { authorization: `Bearer ${ownerBearer}` },
          },
        )
      ).status,
    ).toBe(200);

    // L-05: read-receipt clamps to head_seq and only broadcasts when advancing
    const { ws, frames } = await openHumanSocket(org.id, room.id, peerBearer);
    try {
      const rr1 = await api(`/orgs/${org.id}/rooms/${room.id}/read-receipt`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ last_read_seq: 999 }),
      });
      expect(rr1.status).toBe(200);
      expect(((await rr1.json()) as { last_read_seq: number }).last_read_seq).toBe(seq2);
      await until(
        frames,
        (l) => l.some((f) => f.type === "read_receipt.updated" && f.data?.last_read_seq === seq2),
        "clamped receipt broadcast",
      );

      frames.length = 0;
      const rrSame = await api(`/orgs/${org.id}/rooms/${room.id}/read-receipt`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ last_read_seq: 999 }),
      });
      expect(rrSame.status).toBe(200);
      expect(((await rrSame.json()) as { last_read_seq: number }).last_read_seq).toBe(seq2);

      const rrLower = await api(`/orgs/${org.id}/rooms/${room.id}/read-receipt`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ last_read_seq: seq1 }),
      });
      expect(rrLower.status).toBe(200);
      expect(((await rrLower.json()) as { last_read_seq: number }).last_read_seq).toBe(seq2);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(frames.filter((f) => f.type === "read_receipt.updated")).toHaveLength(0);
    } finally {
      ws.close();
    }
  });

  it("M-08 part A: chunks >80 guestRoomScope rooms, caps task_artifacts at 50 per task, and scopes task_artifacts by guestRoomScope", async () => {
    const { store, org } = await createStudio("BE1 PR M08 Org");
    const ownerId = org.createdByUserId;
    const { bearer: ownerBearer } = await issueHumanBearer(org.id, ownerId);
    const { user: guest, bearer: guestBearer } = await addHumanMember(
      store,
      org.id,
      ownerId,
      "Guest",
      "member",
    );
    const allowedRoom = await store.createRoom(org.id, { name: "allowed", departmentId: null });
    const hiddenRoom = await store.createRoom(org.id, { name: "hidden", departmentId: null });
    const createdTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      idempotencyKey: "be1_m08_task_01",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Big task",
      objective: "Many artifacts",
      roomId: allowedRoom.id,
      dependsOn: [],
    });
    const taskId = createdTask.taskId!;
    const nowMs = Date.now();
    const prArtId = createId("art");
    const hiddenArtId = createId("art");

    // Insert 1 PR artifact in allowedRoom, 1 extra artifact in hiddenRoom (same task), plus 54 more in allowedRoom (total 56)
    const insertArt = async (artId: string, rId: string, ts: string, prNum?: number) => {
      const stmts: D1PreparedStatement[] = [
        env.DB.prepare(
          `INSERT INTO artifacts (id, org_id, room_id, task_id, creator_type, creator_id, canonical_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'human', ?, 1, ?, ?)`,
        ).bind(artId, org.id, rId, taskId, ownerId, ts, ts),
        env.DB.prepare(
          `INSERT INTO artifact_versions (org_id, artifact_id, version, r2_key, sha256, media_type, size, filename, created_at)
           VALUES (?, ?, 1, ?, ?, 'text/plain', 5, 'f.txt', ?)`,
        ).bind(
          org.id,
          artId,
          `org/${org.id}/project/${rId}/artifact/${artId}/v1`,
          "c".repeat(64),
          ts,
        ),
      ];
      if (prNum !== undefined) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO artifact_github_state (artifact_id, org_id, repo_full_name, pr_number, head_sha, ci_state, review_state, mergeable, lease_check, violation_paths_json, updated_at)
             VALUES (?, ?, 'acme/app', ?, ?, 'success', 'approved', 1, 'ok', '{"paths":[],"total":0}', ?)`,
          ).bind(artId, org.id, prNum, "d".repeat(40), ts),
        );
      }
      await env.DB.batch(stmts);
    };

    await insertArt(prArtId, allowedRoom.id, new Date(nowMs + 1000).toISOString(), 301);
    // Simulate a cross-room artifact linked to the same task (e.g. pre-trigger/moved task) + a PR in hiddenRoom
    const hiddenTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      idempotencyKey: "be1_m08_task_02",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Hidden task",
      objective: "Out of guest scope",
      roomId: hiddenRoom.id,
      dependsOn: [],
    });
    const hiddenPrArtId = createId("art");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO artifacts (id, org_id, room_id, task_id, creator_type, creator_id, canonical_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'human', ?, 1, ?, ?)`,
      ).bind(
        hiddenPrArtId,
        org.id,
        hiddenRoom.id,
        hiddenTask.taskId!,
        ownerId,
        new Date(nowMs + 1500).toISOString(),
        new Date(nowMs + 1500).toISOString(),
      ),
      env.DB.prepare(
        `INSERT INTO artifact_versions (org_id, artifact_id, version, r2_key, sha256, media_type, size, filename, created_at)
         VALUES (?, ?, 1, ?, ?, 'text/plain', 5, 'h.diff', ?)`,
      ).bind(
        org.id,
        hiddenPrArtId,
        `org/${org.id}/project/${hiddenRoom.id}/artifact/${hiddenPrArtId}/v1`,
        "e".repeat(64),
        new Date(nowMs + 1500).toISOString(),
      ),
      env.DB.prepare(
        `INSERT INTO artifact_github_state (artifact_id, org_id, repo_full_name, pr_number, head_sha, ci_state, review_state, mergeable, lease_check, violation_paths_json, updated_at)
         VALUES (?, ?, 'acme/app', 302, ?, 'success', 'approved', 1, 'ok', '{"paths":[],"total":0}', ?)`,
      ).bind(hiddenPrArtId, org.id, "f".repeat(40), new Date(nowMs + 1500).toISOString()),
    ]);
    await env.DB.prepare(`UPDATE tasks SET room_id = ? WHERE org_id = ? AND id = ?`)
      .bind(hiddenRoom.id, org.id, taskId)
      .run();
    await insertArt(hiddenArtId, hiddenRoom.id, new Date(nowMs + 2000).toISOString());
    await env.DB.prepare(`UPDATE tasks SET room_id = ? WHERE org_id = ? AND id = ?`)
      .bind(allowedRoom.id, org.id, taskId)
      .run();
    for (let i = 0; i < 54; i += 1) {
      await insertArt(createId("art"), allowedRoom.id, new Date(nowMs - i * 1000).toISOString());
    }

    // Owner gets both PRs and taskId's task_artifacts is capped at 50 (including newest hiddenArtId)
    const ownerRes = await api(`/orgs/${org.id}/pull-requests?include=artifacts`, {
      headers: { authorization: `Bearer ${ownerBearer}` },
    });
    expect(ownerRes.status).toBe(200);
    const ownerBody = (await ownerRes.json()) as {
      items: Array<{ artifact: { id: string }; task_artifacts: Array<{ id: string }> }>;
    };
    expect(ownerBody.items).toHaveLength(2);
    const ownerMain = ownerBody.items.find((x) => x.artifact.id === prArtId)!;
    expect(ownerMain.task_artifacts).toHaveLength(50);
    expect(ownerMain.task_artifacts[0]!.id).toBe(hiddenArtId);

    // Guest with 95 rooms (> BATCH_IN_CHUNK 80) including allowedRoom but NOT hiddenRoom
    const wideScope = [allowedRoom.id, ...Array.from({ length: 94 }, () => createId("room"))];
    await env.DB.prepare(
      `INSERT INTO w7_org_role_bindings
         (id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at)
       VALUES (?, ?, ?, 'guest', ?, ?, 'active', datetime('now'), datetime('now'))`,
    )
      .bind(`wrb_${createId("evt").slice(4)}`, org.id, guest.id, JSON.stringify(wideScope), ownerId)
      .run();

    const guestRes = await api(
      `/orgs/${org.id}/pull-requests?include=artifacts`,
      { headers: { authorization: `Bearer ${guestBearer}` } },
      makeEnv({ W7_TEAM_RBAC_V2_ENABLED: "1" }),
    );
    expect(guestRes.status).toBe(200);
    const guestBody = (await guestRes.json()) as {
      items: Array<{ artifact: { id: string }; task_artifacts: Array<{ id: string }> }>;
    };
    expect(guestBody.items.map((x) => x.artifact.id)).toEqual([prArtId]);
    expect(guestBody.items[0]!.task_artifacts).toHaveLength(50);
    expect(guestBody.items[0]!.task_artifacts.some((a) => a.id === hiddenArtId)).toBe(false);
  });
});
