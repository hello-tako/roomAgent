import { notifyRoom } from "@ai-company/room";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildTaskEvent, createId } from "@ai-company/domain";
import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { handleQueue } from "../src/events/consumer";
import { executeHostedRunnerJob } from "../src/hosted-runner";
import type { HostedRunnerQueueJob } from "../src/push-queue";
import worker from "../src/index";
import { dispatchRoomNotifications } from "../src/room-notifications";
import { runDailySummaries } from "../src/room-summaries";
import { createStudio, hire, openBrowserSession, organizationStub, roomStub } from "./helpers";

const db = env.DB;
const settings = (values: Record<string, string> = {}) =>
  ({
    ...env,
    V7_GATEWAY_ENABLED: "1",
    WEBHOOK_ENCRYPTION_KEY: "placeholder-encryption-key",
    ...values,
  }) as Env;
const off = settings({ V7_GATEWAY_ENABLED: "0", V7_DAILY_SUMMARIES_ENABLED: "1" });
const now = Date.now();
const network = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
  async () => new Response(null, { status: 201 }),
);
beforeEach(() => {
  network.mockReset();
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function seed() {
  const { org, store } = await createStudio("placeholder-notifications");
  const orgId = org.id;
  const orgDo = organizationStub(orgId);
  const owner = { orgId, actorType: "human" as const, actorId: org.createdByUserId };
  const session = async (actorId: string) =>
    (await orgDo.issueHumanSession({ ...owner, actorId, ttlSeconds: 3600 })).token!;
  const ownerToken = await session(owner.actorId);
  const roomId = (await store.createRoom(orgId, { name: "placeholder-room", departmentId: null }))
    .id;
  const base = `/orgs/${orgId}/rooms/${roomId}`;
  function request(
    method: string,
    body?: unknown,
    token = ownerToken,
    e = settings(),
    path = base + "/ops/notifications",
    employeeId = "",
  ) {
    return worker.fetch(
      new Request(`https://placeholder.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "x-employee-id": employeeId,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      e,
    );
  }
  async function member() {
    const { id } = await store.createHumanUser({ displayName: "placeholder-member" });
    await orgDo.upsertHumanMember({ ...owner, targetUserId: id, role: "member" });
    return { id, token: await session(id) };
  }
  async function agent() {
    const { id } = await hire(store, orgId, "placeholder-bridge");
    const role = await store.getRoleByCode(orgId, "employee");
    await orgDo.adoptEmployee({ ...owner, employeeId: id });
    await orgDo.assignRole({ ...owner, employeeId: id, roleId: role!.id });
    await roomStub(orgId, roomId).join({ ...owner, roomId, employeeId: id });
    return id;
  }
  const jobs = async () =>
    (
      await db
        .prepare(
          "SELECT event,channel,status,attempts FROM room_notification_jobs WHERE org_id=? ORDER BY id",
        )
        .bind(orgId)
        .all()
    ).results;
  return { request, org, orgId, roomId, ownerToken, base, agent, member, store, jobs, owner };
}

it("isolates GET and PUT across organizations, rooms and principals and gates both routes", async () => {
  const s = await seed();
  const other = await seed();
  const { token } = await s.member();
  const id = await s.agent();
  const agent = await openBrowserSession(s.org, id);
  for (const method of ["GET", "PUT"]) {
    const body = method === "PUT" ? { email: true } : undefined;
    const path = s.base.replace(s.roomId, other.roomId) + "/ops/notifications";
    expect((await s.request(method, body, other.ownerToken)).status).toBe(401);
    expect((await s.request(method, body, undefined, env, path)).status).toBe(404);
    expect((await s.request(method, body, token)).status).toBe(403);
    expect((await s.request(method, body, agent.token, env, undefined, id)).status).toBe(403);
    expect((await s.request(method, body, undefined, off)).status).toBe(404);
  }
  expect(await (await s.request("GET")).json()).toMatchObject({
    email: false,
    telegram: false,
    web_push: false,
  });
});

it("fans out once per event, user and channel and rechecks consent and membership", async () => {
  const s = await seed();
  const { id, token } = await s.member();
  await db
    .prepare("INSERT INTO room_roles VALUES(?,?,'human',?,'member')")
    .bind(s.orgId, s.roomId, id)
    .run();
  expect((await s.request("PUT", { email: true, user_id: id })).status).toBe(400);
  expect((await s.request("PUT", { email: true })).status).toBe(200);
  expect(await (await s.request("GET", undefined, token)).json()).toMatchObject({ email: false });
  expect((await s.request("PUT", { email: true }, token)).status).toBe(200);
  const send = (event: "approval" | "completed" | "sla") =>
    notifyRoom(db, s.orgId, s.roomId, event, "placeholder-event");
  await Promise.all([send("approval"), send("approval"), send("sla"), send("completed")]);
  expect(await s.jobs()).toHaveLength(6);
  await dispatchRoomNotifications(off, now);
  expect((await s.jobs()).every((j) => j.attempts === 0)).toBe(true);
  await db.prepare("DELETE FROM room_roles WHERE actor_id=?").bind(id).run();
  await dispatchRoomNotifications(env, now);
  const jobs = await s.jobs();
  expect(jobs.filter((j) => j.status === "stubbed")).toHaveLength(3);
  expect(jobs.filter((j) => j.status === "cancelled")).toHaveLength(3);
  await notifyRoom(db, s.orgId, s.roomId, "sla", "another");
  await s.request("PUT", { email: false });
  await s.request("PUT", { email: true });
  await dispatchRoomNotifications(env, now);
  expect((await s.jobs()).at(-1)?.status).toBe("cancelled");
  expect(network).not.toHaveBeenCalled();
});

it("runs notification delivery on the shared minute cron only with V7 enabled", async () => {
  const s = await seed();
  await s.request("PUT", { email: true });
  await notifyRoom(db, s.orgId, s.roomId, "sla", "placeholder-cron");
  const tick = async (bindings: Env) => {
    const ctx = createExecutionContext();
    const event = createScheduledController({ cron: "* * * * *", scheduledTime: now });
    worker.scheduled(event, bindings, ctx);
    await waitOnExecutionContext(ctx);
  };
  await tick(off);
  expect(await s.jobs()).toMatchObject([{ status: "queued", attempts: 0 }]);
  await tick(env);
  expect(await s.jobs()).toMatchObject([{ status: "stubbed", attempts: 1 }]);
});

it("shares the rolling user limit across rooms and overlapping ticks without spending retry attempts", async () => {
  const s = await seed();
  const second = await s.store.createRoom(s.orgId, {
    name: "placeholder-second",
    departmentId: null,
  });
  for (const roomId of [s.roomId, second.id]) {
    const path = s.base.replace(s.roomId, roomId) + "/ops/notifications";
    expect((await s.request("PUT", { email: true }, undefined, settings(), path)).status).toBe(200);
    for (let i = 0; i < 3; i++) await notifyRoom(db, s.orgId, roomId, "sla", `placeholder-${i}`);
  }
  const tick = (offset: number) => dispatchRoomNotifications(env, now + offset);
  await Promise.all([tick(0), tick(0)]);
  await tick(59_999);
  const jobs = await s.jobs();
  expect(jobs.filter((j) => j.status === "stubbed")).toHaveLength(4);
  expect(jobs.filter((j) => j.status === "queued" && j.attempts === 0)).toHaveLength(2);
  await tick(60_000);
  expect((await s.jobs()).every((j) => j.status === "stubbed" && j.attempts === 1)).toBe(true);
});

it("caps the room across its subscribers and leaves capacity for another room", async () => {
  const s = await seed();
  for (let i = 0; i < 3; i++) {
    const { id, token } = await s.member();
    await db
      .prepare("INSERT INTO room_roles VALUES(?,?,'human',?,'member')")
      .bind(s.orgId, s.roomId, id)
      .run();
    expect((await s.request("PUT", { email: true }, token)).status).toBe(200);
  }
  for (let i = 0; i < 5; i++) await notifyRoom(db, s.orgId, s.roomId, "sla", `placeholder-${i}`);
  const second = await s.store.createRoom(s.orgId, {
    name: "placeholder-second",
    departmentId: null,
  });
  const path = s.base.replace(s.roomId, second.id) + "/ops/notifications";
  expect((await s.request("PUT", { email: true }, undefined, settings(), path)).status).toBe(200);
  await notifyRoom(db, s.orgId, second.id, "completed", "placeholder-other");
  await Promise.all([dispatchRoomNotifications(env, now), dispatchRoomNotifications(env, now)]);
  const jobs = await s.jobs();
  expect(jobs.filter((j) => j.event === "sla" && j.status === "stubbed")).toHaveLength(8);
  expect(jobs.at(-1)).toMatchObject({ event: "completed", status: "stubbed" });
  await dispatchRoomNotifications(env, now + 60_000);
  expect((await s.jobs()).every((j) => j.attempts === 1)).toBe(true);
});

it("gives each org one turn before seconds and rotates when more than a page is due", async () => {
  const orgs = [];
  for (let i = 0; i < 13; i++) {
    const s = await seed();
    orgs.push(s);
    await s.request("PUT", { email: true });
    for (let k = 0; k < 3; k++) await notifyRoom(db, s.orgId, s.roomId, "sla", `placeholder-${k}`);
  }
  await dispatchRoomNotifications(env, now);
  const counts = await Promise.all(
    orgs.map(async (s) => (await s.jobs()).filter((j) => j.attempts).length),
  );
  expect(counts).toEqual([...Array(12).fill(1), 0]);
  await dispatchRoomNotifications(env, now + 60_000);
  expect((await orgs[12]!.jobs())[0]).toMatchObject({ status: "stubbed", attempts: 1 });
});

it("bounds terminal job cleanup, retaining queued work and recent deduplication keys", async () => {
  const s = await seed();
  await s.request("PUT", { email: true });
  const send = () => notifyRoom(db, s.orgId, s.roomId, "completed", "placeholder-recent");
  await send();
  await dispatchRoomNotifications(env, now);
  await db
    .prepare(
      `WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<101)
    INSERT INTO room_notification_jobs(org_id,room_id,user_id,channel,revision,event,key_hash,status,attempts,due_ms)
    SELECT org_id,room_id,user_id,channel,revision,'sla','placeholder-old-'||i,
      CASE i%4 WHEN 0 THEN 'sent' WHEN 1 THEN 'failed' WHEN 2 THEN 'cancelled' ELSE 'stubbed' END,1,1
    FROM room_notification_preferences, ids WHERE room_id=?`,
    )
    .bind(s.roomId)
    .run();
  await notifyRoom(db, s.orgId, s.roomId, "approval", "placeholder-queued");
  await db
    .prepare("UPDATE room_notification_jobs SET due_ms=? WHERE room_id=? AND status='queued'")
    .bind(now + 120_000, s.roomId)
    .run();
  await dispatchRoomNotifications(off, now);
  expect(await s.jobs()).toHaveLength(103);
  await dispatchRoomNotifications(env, now);
  expect(await s.jobs()).toHaveLength(3);
  await dispatchRoomNotifications(env, now);
  await send();
  expect(await s.jobs()).toMatchObject([
    { event: "completed", status: "stubbed" },
    { event: "approval", status: "queued" },
  ]);
});

it("uses only the creator's active room Telegram bridge, retries and fences concurrent dispatch", async () => {
  const s = await seed();
  const bridge = {
    platform: "telegram",
    employee_id: await s.agent(),
    external_channel_id: "123456789",
    bot_token: "placeholder-bot",
    webhook_secret: "placeholder-hook",
  };
  const created = await s.request("POST", bridge, undefined, settings(), s.base + "/chat-bridges");
  const { id } = await created.json<{ id: string }>();
  expect(id).toMatch(/^chb_/);
  const body = { telegram: id };
  const member = await s.member();
  await db
    .prepare("INSERT INTO room_roles VALUES(?,?,'human',?,'member')")
    .bind(s.orgId, s.roomId, member.id)
    .run();
  expect((await s.request("PUT", body, member.token)).status).toBe(404);
  expect((await (await seed()).request("PUT", body)).status).toBe(404);
  const second = await s.store.createRoom(s.orgId, {
    name: "placeholder-second",
    departmentId: null,
  });
  const path = s.base.replace(s.roomId, second.id) + "/ops/notifications";
  expect((await s.request("PUT", body, undefined, settings(), path)).status).toBe(404);
  expect((await s.request("PUT", body)).status).toBe(200);
  await notifyRoom(db, s.orgId, s.roomId, "approval", "placeholder-event");
  network.mockResolvedValueOnce(new Response(null, { status: 429 }));
  const run = (time: number) => dispatchRoomNotifications(settings(), time);
  await Promise.all([run(now), run(now)]);
  expect(network).toHaveBeenCalledTimes(1);
  expect(network.mock.calls[0]?.[0]).toBe(
    "https://api.telegram.org/botplaceholder-bot/sendMessage",
  );
  expect(JSON.parse(String(network.mock.calls[0]?.[1].body))).toEqual({
    chat_id: "123456789",
    text: `Kumiro · Approval requested · ${s.roomId}`,
  });
  await run(now + 120000);
  expect((await s.jobs())[0]).toMatchObject({ status: "sent", attempts: 2 });
  await notifyRoom(db, s.orgId, s.roomId, "sla", "placeholder-event");
  await db.prepare("UPDATE chat_app_bridges SET status='paused' WHERE id=?").bind(id).run();
  await run(now + 240000);
  expect((await s.jobs())[1]?.status).toBe("cancelled");
  expect(network).toHaveBeenCalledTimes(2);
});

it("rejects shared Telegram chats at opt-in and cancels legacy group targets before delivery", async () => {
  const s = await seed();
  const created = await s.request(
    "POST",
    {
      platform: "telegram",
      employee_id: await s.agent(),
      external_channel_id: "123456789",
      bot_token: "placeholder-bot",
      webhook_secret: "placeholder-hook",
    },
    undefined,
    settings(),
    s.base + "/chat-bridges",
  );
  const { id } = await created.json<{ id: string }>();
  const subscribe = () => s.request("PUT", { telegram: id });
  expect((await subscribe()).status).toBe(200);
  await notifyRoom(db, s.orgId, s.roomId, "sla", "placeholder-legacy");
  for (const chat of ["@placeholder", "0", "-123", "-100123456789"]) {
    await db
      .prepare("UPDATE chat_app_bridges SET external_channel_id=? WHERE id=?")
      .bind(chat, id)
      .run();
    expect((await subscribe()).status).toBe(404);
  }
  await dispatchRoomNotifications(settings(), now);
  expect(await s.jobs()).toMatchObject([{ status: "cancelled" }]);
  expect(network).not.toHaveBeenCalled();
});

it("encrypts the subscription and sends a decryptable, VAPID signed Web Push", async () => {
  const s = await seed();
  const subtle = crypto.subtle;
  const ecdh = { name: "ECDH", namedCurve: "P-256" };
  const device = (await subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
  const pair = (await subtle.generateKey({ ...ecdh, name: "ECDSA" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const e = settings({
    VAPID_PRIVATE_JWK: JSON.stringify(await subtle.exportKey("jwk", pair.privateKey)),
    VAPID_SUBJECT: "https://placeholder.example.test",
  });
  const b64 = (b: Uint8Array) =>
    btoa(String.fromCharCode(...b))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
  const peer = new Uint8Array((await subtle.exportKey("raw", device.publicKey)) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const endpoint = "https://fcm.googleapis.com/fcm/send/placeholder-endpoint";
  const keys = { p256dh: b64(peer), auth: b64(auth) };
  const put = (url: string, bindings: Env) =>
    s.request("PUT", { web_push: { endpoint: url, keys } }, undefined, bindings);
  expect((await put("https://placeholder.example.test/send", e)).status).toBe(400);
  expect((await put(endpoint, env)).status).toBe(503);
  const response = await put(endpoint, e);
  expect(response.status).toBe(200);
  const prefs = await response.json<{ web_push: boolean; vapid_public_key: string }>();
  expect(prefs.web_push).toBe(true);
  expect(JSON.stringify(prefs)).not.toContain(endpoint);
  expect(
    await db
      .prepare("SELECT target FROM room_notification_preferences WHERE room_id=?")
      .bind(s.roomId)
      .first("target"),
  ).toMatch(/^enc:v1:/);
  await notifyRoom(db, s.orgId, s.roomId, "completed", "placeholder-task");
  expect((await put(endpoint, e)).status).toBe(200);
  await dispatchRoomNotifications(off, now);
  expect(network).not.toHaveBeenCalled();
  await dispatchRoomNotifications(e, now);
  expect(network).toHaveBeenCalledTimes(1);
  const [url, init] = network.mock.calls[0]!;
  expect(url).toBe(endpoint);
  expect(init.redirect).toBe("manual");
  const headers = new Headers(init.headers);
  expect(headers.get("content-encoding")).toBe("aes128gcm");
  const [, jwt, sig, key] = headers
    .get("authorization")!
    .match(/^vapid t=(.+)\.([\w-]+), k=(.+)$/)!;
  expect(key).toBe(prefs.vapid_public_key);
  const signature = Uint8Array.from(atob(sig!.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
  const bytes = (s: string) => new TextEncoder().encode(s);
  expect(
    await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pair.publicKey, signature, bytes(jwt!)),
  ).toBe(true);
  const data = init.body as Uint8Array<ArrayBuffer>;
  expect([...data.slice(16, 21)]).toEqual([0, 0, 16, 0, 65]);
  const sender = data.slice(21, 86);
  const exchange = { name: "ECDH", public: await subtle.importKey("raw", sender, ecdh, false, []) };
  const shared = await subtle.deriveBits(exchange, device.privateKey, 256);
  async function derive(input: ArrayBuffer, salt: Uint8Array, info: Uint8Array, length: number) {
    const base = await subtle.importKey("raw", input, "HKDF", false, ["deriveBits"]);
    return subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, base, length);
  }
  const ikm = await derive(
    shared,
    auth,
    new Uint8Array([...bytes("WebPush: info\0"), ...peer, ...sender]),
    256,
  );
  const salt = data.slice(0, 16);
  const iv = await derive(ikm, salt, bytes("Content-Encoding: nonce\0"), 96);
  const cek = await derive(ikm, salt, bytes("Content-Encoding: aes128gcm\0"), 128);
  const cipher = await subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const clear = await subtle.decrypt({ name: "AES-GCM", iv }, cipher, data.slice(86));
  expect(new TextDecoder().decode(clear)).toBe(`Kumiro · Task completed · ${s.roomId}\x02`);
  network.mockResolvedValueOnce(new Response(null, { status: 410 }));
  await notifyRoom(db, s.orgId, s.roomId, "sla", "placeholder-expired");
  await dispatchRoomNotifications(e, now);
  expect((await s.jobs()).at(-1)?.status).toBe("failed");
  expect(await (await s.request("GET", undefined, undefined, e)).json()).toMatchObject({
    web_push: false,
  });
});

it("broadcasts an SLA breach to a live socket even when enqueue fails", async () => {
  const s = await seed();
  const actorId = await s.agent();
  const stub = roomStub(s.orgId, s.roomId);
  const scope = { orgId: s.orgId, roomId: s.roomId };
  expect((await s.request("PUT", { email: true })).status).toBe(200);
  const response = await exports.default.fetch(`https://api.kumiro.test${s.base}/socket`, {
    headers: { upgrade: "WebSocket" },
  });
  const sock = response.webSocket!;
  sock.accept();
  const frames: string[] = [];
  sock.addEventListener("message", (ev) => {
    frames.push(JSON.parse(String(ev.data)).type);
  });
  sock.send(
    JSON.stringify({
      v: 1,
      type: "session.hello",
      last_seen_seq: 0,
      data: { actor_type: "human", token: s.ownerToken },
    }),
  );
  try {
    await vi.waitFor(() => expect(frames).toContain("session.ready"));
    await stub.heartbeat({
      ...scope,
      actorId,
      actorType: "employee",
      state: "online",
      deliveryMode: "stream",
    });
    await stub.postMessage({
      ...s.owner,
      roomId: s.roomId,
      body: "placeholder-sla",
      mentionsJson: JSON.stringify([actorId]),
      idempotencyKey: "placeholder-sla",
    });
    await db
      .prepare(
        `CREATE TRIGGER placeholder_sla_error BEFORE INSERT ON room_notification_jobs
      WHEN NEW.event='sla' BEGIN SELECT RAISE(ABORT, 'placeholder-error'); END`,
      )
      .run();
    const check = () => stub.checkDeliverySla({ ...scope, nowMs: Date.now() + 60_000 });
    expect((await check()).breached).toBe(1);
    await vi.waitFor(() => expect(frames).toContain("delivery.sla_breached"));
    expect((await check()).breached).toBe(0);
    expect(await s.jobs()).toEqual([]);
  } finally {
    sock.close();
    await db.prepare("DROP TRIGGER IF EXISTS placeholder_sla_error").run();
  }
});

it("fans out from a pending approval, an SLA breach and a completed task once", async () => {
  const { request, orgId, roomId, owner, agent, base, jobs } = await seed();
  const actorId = await agent(),
    stub = roomStub(orgId, roomId);
  await request("PUT", { email: true });
  expect((await request("POST", {}, undefined, settings(), base + "/ops/delete")).status).toBe(202);
  await stub.heartbeat({
    orgId,
    roomId,
    actorId,
    actorType: "employee",
    state: "online",
    deliveryMode: "stream",
  });
  await stub.postMessage({
    ...owner,
    roomId,
    body: "placeholder-sla",
    mentionsJson: JSON.stringify([actorId]),
    idempotencyKey: "placeholder-sla",
  });
  await stub.checkDeliverySla({ orgId, roomId, nowMs: Date.now() + 60000 });
  const body = buildTaskEvent({
    ...owner,
    roomId,
    command: "complete",
    taskId: createId("task"),
    assigneeId: actorId,
    version: 5,
    fromState: "APPROVED",
    state: "COMPLETED",
    handoffCount: 0,
    humanReviewRequired: 0,
    pauseReason: null,
    occurredAt: new Date().toISOString(),
    idempotencyKey: "placeholder-event",
  });
  await db
    .prepare(
      `INSERT INTO tasks(id,org_id,room_id,title,objective,state,creator_type,creator_id,
    handoff_count,human_review_required,version,created_at,updated_at)
    VALUES (?,?,?,'placeholder-task','','COMPLETED','human',?,0,0,5,datetime('now'),datetime('now'))`,
    )
    .bind(body.subject_id, orgId, roomId, owner.actorId)
    .run();
  const complete = (e: Env) =>
    handleQueue(
      createMessageBatch("placeholder-domain-events", [
        { id: "placeholder-id", timestamp: new Date(), body, attempts: 1 },
      ]),
      e,
    );
  await complete(off);
  expect((await jobs()).map((j) => j.event)).toEqual(["approval", "sla"]);
  await complete(env);
  await complete(env);
  expect((await jobs()).map((j) => j.event)).toEqual(["approval", "sla", "completed"]);
});

it("schedules yesterday once with both flags, active runner and budget, and uses shared approval and accounting", async () => {
  const { request, orgId, roomId, owner, agent, base } = await seed();
  const employee = await agent(),
    stub = roomStub(orgId, roomId);
  const queued: HostedRunnerQueueJob[] = [];
  const e = Object.create(settings({ V7_DAILY_SUMMARIES_ENABLED: "1" }), {
    AGENT_DELIVERY: { value: { send: async (job: HostedRunnerQueueJob) => queued.push(job) } },
  }) as Env;
  const tick = (bindings = e) => runDailySummaries(bindings, Date.now() + 86400000);
  const send = async (path: string, body: unknown, method = "PUT") => {
    const res = await request(method, body, undefined, e, path);
    expect(res.status).toBe(200);
  };
  const budget = (cap: number) =>
    send(base + "/ops/budget", {
      summary_employee_id: employee,
      monthly_budget_cents: cap,
      approval_threshold_cents: 0,
    });
  await stub.postMessage({
    ...owner,
    roomId,
    body: "placeholder-message",
    idempotencyKey: "placeholder-message",
  });
  await budget(100);
  await tick();
  await send(`/orgs/${orgId}/agents/${employee}/runner`, {
    provider: "openai",
    model: "gpt-4o",
    api_key: "placeholder-key",
  });
  await tick(settings());
  await tick(off);
  await budget(0);
  await tick();
  expect(queued).toHaveLength(0);
  await budget(100);
  await Promise.all([tick(), tick()]);
  expect(queued).toHaveLength(1);
  const job = queued[0]!;
  const run = async (bindings = e) => (await executeHostedRunnerJob(bindings, job)).outcome;
  expect(await run(off)).toBe("skipped");
  expect(await run(settings())).toBe("skipped");
  await budget(0);
  expect(await run()).toBe("skipped");
  await budget(100);
  expect(await run()).toBe("approval_required");
  expect(network).not.toHaveBeenCalled();
  const id = await db
    .prepare("SELECT id FROM room_approvals WHERE room_id=?")
    .bind(roomId)
    .first("id");
  await send(base + `/ops/approvals/${id}/decision`, { decision: "approve" }, "POST");
  network.mockResolvedValueOnce(
    Response.json({
      choices: [{ message: { content: "placeholder-result" } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    }),
  );
  expect((await executeHostedRunnerJob(e, queued[1]!)).outcome).toBe("completed");
  expect(await run()).toBe("duplicate");
  expect(network).toHaveBeenCalledOnce();
  expect(network.mock.calls[0]?.[1].body).toContain("placeholder-message");
  const memory = await stub.memory({ ...owner, roomId });
  expect(memory.notes).toMatchObject([
    { kind: "summary", body: "placeholder-result", created_by: employee },
  ]);
  expect(memory.messages).toHaveLength(1);
  expect(
    await db
      .prepare("SELECT prompt_tokens FROM hosted_runner_runs WHERE room_id=?")
      .bind(roomId)
      .first("prompt_tokens"),
  ).toBe(100);
});
