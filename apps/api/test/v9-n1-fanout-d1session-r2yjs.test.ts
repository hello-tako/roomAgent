import { sha256Hex } from "@ai-company/domain";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  type D1DatabaseSessionLike,
  applyD1BookmarkHeader,
  openReadDbSession,
  sanitizeD1Bookmark,
} from "../src/d1-session";
import worker from "../src/index";
import { clearRateLimitPolicyCache, consumeRateLimit } from "../src/w1-rate-limit";
import { gzipCompressYjsBytes } from "../src/w3-crdt-collab";
import {
  invalidateW7LiveAggregateCache,
  recordServerUsageMeters,
} from "../src/w7-metering-billing";
import { createStudio, hire, openBrowserSession, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function issueHumanToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) {
    throw new Error("Failed to issue human session token");
  }
  return issued.token;
}

async function connectRoomSocket(orgId: string, roomId: string): Promise<WebSocket> {
  const res = await exports.default.fetch(
    `https://company.local/orgs/${orgId}/rooms/${roomId}/socket`,
    { headers: { Upgrade: "websocket" } },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  return ws;
}

describe("Wave N1: O(M) Room Fan-Out, D1 Read Replication Sessions, W7 Metering Cache & R2 .yjs.gz Snapshots", () => {
  it("RoomDO.streamMessageDelta broadcasts ephemeral message.delta frames with 0 SQLite/D1 writes and redacts secrets", async () => {
    const { store, org } = await createStudio("V9 N1 Stream Delta Org");
    const room = await store.createRoom(org.id, { name: "Stream Delta Room", departmentId: null });
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const role = await store.getRoleByCode(org.id, "employee");
    const emp = await hire(store, org.id, "Streaming Runner Agent");

    const orgDo = organizationStub(org.id);
    await orgDo.adoptEmployee({ ...owner, employeeId: emp.id });
    await orgDo.assignRole({ ...owner, employeeId: emp.id, roleId: role!.id });

    const stub = roomStub(org.id, room.id);
    await stub.join({ ...owner, roomId: room.id, employeeId: emp.id });

    const humanToken = await issueHumanToken(org.id, org.createdByUserId);
    const ws = await connectRoomSocket(org.id, room.id);
    const frames: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string" && ev.data !== "pong") {
        frames.push(JSON.parse(ev.data) as Record<string, unknown>);
      }
    });

    ws.send(
      JSON.stringify({
        v: 1,
        type: "session.hello",
        last_seen_seq: 0,
        data: { actor_type: "human", token: humanToken },
      }),
    );
    await vi.waitFor(() => {
      expect(frames.some((f) => f.type === "session.ready")).toBe(true);
    });

    const getSqliteEventsCount = () =>
      runInDurableObject(stub, (_instance, state) => {
        const row = state.storage.sql
          .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM events`)
          .toArray()[0];
        return row?.n ?? 0;
      });
    const getD1RoomSeq = async () => {
      const row = await env.DB.prepare(
        `SELECT seq, updated_at FROM room_sequences WHERE org_id = ? AND room_id = ?`,
      )
        .bind(org.id, room.id)
        .first<{ seq: number; updated_at: string }>();
      return row;
    };

    const eventsBefore = await getSqliteEventsCount();
    const d1SeqBefore = await getD1RoomSeq();

    // Mismatched tenant/room rejected
    const mismatch = await stub.streamMessageDelta({
      orgId: org.id,
      roomId: "room_00000000000000000000000000000000",
      streamId: "strm_bad",
      triggerSeq: 1,
      employeeId: emp.id,
      delta: "nope",
      chunkIndex: 0,
    });
    expect(mismatch).toEqual({ ok: false });

    // Empty delta with done=false is a no-op
    const noop = await stub.streamMessageDelta({
      orgId: org.id,
      roomId: room.id,
      streamId: "strm_live_1",
      triggerSeq: 1,
      employeeId: emp.id,
      delta: "",
      chunkIndex: 0,
      done: false,
    });
    expect(noop).toEqual({ ok: true });

    const leakedSecret = ["sk", "proj", "SuperSecretKeyValue1234567890abcd"].join("-");
    const chunk0 = await stub.streamMessageDelta({
      orgId: org.id,
      roomId: room.id,
      streamId: "strm_live_1",
      triggerSeq: 1,
      employeeId: emp.id,
      delta: `Token chunk with ${leakedSecret} inline`,
      chunkIndex: 0,
      done: false,
    });
    expect(chunk0).toEqual({ ok: true });

    const chunk1 = await stub.streamMessageDelta({
      orgId: org.id,
      roomId: room.id,
      streamId: "strm_live_1",
      triggerSeq: 1,
      employeeId: emp.id,
      delta: " — completed.",
      chunkIndex: 1,
      done: true,
    });
    expect(chunk1).toEqual({ ok: true });

    await vi.waitFor(() => {
      const deltas = frames.filter((f) => f.type === "message.delta");
      expect(deltas.length).toBe(2);
    });

    const deltas = frames.filter((f) => f.type === "message.delta") as Array<{
      v: number;
      type: string;
      ts: string;
      data: {
        room_id: string;
        stream_id: string;
        trigger_seq: number;
        actor_type: string;
        actor_id: string;
        delta: string;
        chunk_index: number;
        done: boolean;
      };
    }>;

    expect(deltas[0]?.v).toBe(1);
    expect(deltas[0]?.data).toMatchObject({
      room_id: room.id,
      stream_id: "strm_live_1",
      trigger_seq: 1,
      actor_type: "employee",
      actor_id: emp.id,
      chunk_index: 0,
      done: false,
    });
    expect(deltas[0]?.data.delta).not.toContain("SuperSecretKeyValue1234567890abcd");
    expect(deltas[1]?.data).toMatchObject({
      room_id: room.id,
      stream_id: "strm_live_1",
      trigger_seq: 1,
      actor_type: "employee",
      actor_id: emp.id,
      delta: " — completed.",
      chunk_index: 1,
      done: true,
    });

    const eventsAfter = await getSqliteEventsCount();
    const d1SeqAfter = await getD1RoomSeq();
    expect(eventsAfter).toBe(eventsBefore);
    expect(d1SeqAfter).toEqual(d1SeqBefore);

    ws.close();
  });

  it("broadcasts 1 O(M) deliveries.batch_created frame per socket, broadcasts before D1 projection, and batches wakes via AGENT_DELIVERY.sendBatch under V9_STREAMING_ENABLED='1'", async () => {
    const { store, org } = await createStudio("V9 N1 O(M) Fanout Org");
    const room = await store.createRoom(org.id, { name: "O(M) Fanout Room", departmentId: null });
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const role = await store.getRoleByCode(org.id, "employee");
    const orgDo = organizationStub(org.id);
    const stub = roomStub(org.id, room.id);

    const employees = [];
    for (let i = 0; i < 5; i += 1) {
      const emp = await hire(store, org.id, `Fanout Agent ${i + 1}`);
      await orgDo.adoptEmployee({ ...owner, employeeId: emp.id });
      await orgDo.assignRole({ ...owner, employeeId: emp.id, roleId: role!.id });
      await stub.join({ ...owner, roomId: room.id, employeeId: emp.id });
      employees.push(emp);
    }

    // Configure 2 hosted runners, 2 push targets, and 1 active chat bridge
    const nowIso = new Date().toISOString();
    for (const emp of employees.slice(0, 2)) {
      await env.DB.prepare(
        `INSERT INTO hosted_agent_runners (
           id, org_id, employee_id, provider, model, api_key_enc, api_key_hint,
           system_prompt, max_tokens, monthly_budget_cents, status, created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'openai', 'gpt-4o-mini', 'enc', 'hint', '', 500, 1000, 'active', ?, ?, ?)`,
      )
        .bind(
          `hrun_${crypto.randomUUID().replaceAll("-", "")}`,
          org.id,
          emp.id,
          owner.actorId,
          nowIso,
          nowIso,
        )
        .run();
    }
    for (const emp of employees.slice(2, 4)) {
      await env.DB.prepare(
        `INSERT INTO agent_push_targets (
           id, org_id, employee_id, kind, url, signing_secret, status, created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'webhook', 'https://agent-push.example.test/hook', 'sec', 'active', ?, ?, ?)`,
      )
        .bind(
          `apt_${crypto.randomUUID().replaceAll("-", "")}`,
          org.id,
          emp.id,
          owner.actorId,
          nowIso,
          nowIso,
        )
        .run();
    }
    await env.DB.prepare(
      `INSERT INTO chat_app_bridges (
         id, org_id, room_id, employee_id, platform, external_channel_id,
         bot_token_enc, bot_token_hint, webhook_secret_enc, allow_agent_trigger,
         status, created_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'slack', 'C123456', 'enc_tok', '...tok', 'enc_sec', 1, 'active', ?, ?, ?)`,
    )
      .bind(
        `chb_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        employees[4]!.id,
        owner.actorId,
        nowIso,
        nowIso,
      )
      .run();

    // Connect 2 WebSockets (1 human + 1 employee) to verify O(M) = 1 batch frame per socket
    const humanToken = await issueHumanToken(org.id, org.createdByUserId);
    const empSession = await openBrowserSession(org, employees[0]!.id);

    const wsHuman = await connectRoomSocket(org.id, room.id);
    const wsEmp = await connectRoomSocket(org.id, room.id);
    const humanFrames: Array<Record<string, unknown>> = [];
    const empFrames: Array<Record<string, unknown>> = [];

    const timeline: string[] = [];

    wsHuman.addEventListener("message", (ev) => {
      if (typeof ev.data === "string" && ev.data !== "pong") {
        const parsed = JSON.parse(ev.data) as Record<string, unknown>;
        humanFrames.push(parsed);
        if (parsed.type === "message.created") {
          timeline.push("ws:message.created");
        }
      }
    });
    wsEmp.addEventListener("message", (ev) => {
      if (typeof ev.data === "string" && ev.data !== "pong") {
        empFrames.push(JSON.parse(ev.data) as Record<string, unknown>);
      }
    });

    wsHuman.send(
      JSON.stringify({
        v: 1,
        type: "session.hello",
        last_seen_seq: 0,
        data: { actor_type: "human", token: humanToken },
      }),
    );
    wsEmp.send(
      JSON.stringify({
        v: 1,
        type: "session.hello",
        last_seen_seq: 0,
        data: { employee_id: employees[0]!.id, token: empSession.token },
      }),
    );

    await vi.waitFor(() => {
      expect(humanFrames.some((f) => f.type === "session.ready")).toBe(true);
      expect(empFrames.some((f) => f.type === "session.ready")).toBe(true);
    });

    const batchedCalls: Array<Array<{ body: unknown }>> = [];
    let singleSendCalls = 0;

    await runInDurableObject(stub, (room) => {
      const origBroadcastRaw = (
        room as unknown as { broadcastRaw: (frame: unknown, except?: WebSocket) => void }
      ).broadcastRaw.bind(room);
      (
        room as unknown as { broadcastRaw: (frame: unknown, except?: WebSocket) => void }
      ).broadcastRaw = (frame: unknown, except?: WebSocket) => {
        if ((frame as { type?: string })?.type === "message.created") {
          timeline.push("do:broadcast:message.created");
        }
        origBroadcastRaw(frame, except);
      };
      const original = room["env"];
      const wrappedDb = new Proxy(original.DB, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (sql: string) => {
              if (sql.includes("INSERT INTO room_sequences")) {
                timeline.push("d1:project_room_sequences");
              }
              return target.prepare(sql);
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      Object.defineProperty(room, "env", {
        configurable: true,
        value: Object.create(original, {
          V7_GATEWAY_ENABLED: { value: "1" },
          V9_STREAMING_ENABLED: { value: "1" },
          DB: { value: wrappedDb },
          AGENT_DELIVERY: {
            value: {
              send: async () => {
                singleSendCalls += 1;
              },
              sendBatch: async (messages: Array<{ body: unknown }>) => {
                batchedCalls.push([...messages]);
              },
            },
          },
        }),
      });
    });

    humanFrames.length = 0;
    empFrames.length = 0;
    timeline.length = 0;

    const posted = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "Coordinate all 5 agents in O(M)!",
      idempotencyKey: "v9_n1_om_fanout_1",
      mentionsJson: JSON.stringify(employees.map((e) => e.id)),
    });
    expect(posted.decision).toBe("ALLOW");
    const msgSeq = posted.event!.seq;

    await vi.waitFor(() => {
      expect(humanFrames.some((f) => f.type === "deliveries.batch_created")).toBe(true);
      expect(empFrames.some((f) => f.type === "deliveries.batch_created")).toBe(true);
    });

    // Immediate local-SQLite-first broadcast occurs strictly BEFORE D1 room_sequences projection
    const broadcastIdx = timeline.indexOf("do:broadcast:message.created");
    const projectIdx = timeline.indexOf("d1:project_room_sequences");
    expect(broadcastIdx).toBeGreaterThanOrEqual(0);
    expect(projectIdx).toBeGreaterThan(broadcastIdx);

    // Strictly 1 deliveries.batch_created frame per socket, 0 per-recipient delivery.updated frames!
    expect(humanFrames.filter((f) => f.type === "delivery.updated").length).toBe(0);
    expect(empFrames.filter((f) => f.type === "delivery.updated").length).toBe(0);

    const humanBatchFrames = humanFrames.filter((f) => f.type === "deliveries.batch_created");
    const empBatchFrames = empFrames.filter((f) => f.type === "deliveries.batch_created");
    expect(humanBatchFrames.length).toBe(1);
    expect(empBatchFrames.length).toBe(1);

    const batchFrame = humanBatchFrames[0] as {
      v: number;
      type: string;
      seq: number;
      data: {
        room_id: string;
        target_seq: number;
        status: string;
        recipients: Array<{ employee_id: string; status: string; sla_deadline_at: string | null }>;
      };
    };
    expect(batchFrame.v).toBe(1);
    expect(batchFrame.seq).toBe(msgSeq);
    expect(batchFrame.data.room_id).toBe(room.id);
    expect(batchFrame.data.target_seq).toBe(msgSeq);
    expect(batchFrame.data.status).toBe("delivered");
    expect(batchFrame.data.recipients.map((r) => r.employee_id).sort()).toEqual(
      employees.map((e) => e.id).sort(),
    );

    // Durable delivery rows all persisted atomically
    const storedDeliveries = await stub.listDeliveries({ ...owner, roomId: room.id, seq: msgSeq });
    expect(storedDeliveries.deliveries.length).toBe(5);

    // AGENT_DELIVERY.sendBatch dispatched all 5 outbound jobs (1 bridge + 2 push + 2 hosted_runner) in 1 batch call!
    expect(singleSendCalls).toBe(0);
    expect(batchedCalls.length).toBe(1);
    expect(batchedCalls[0]!.length).toBe(5);
    const kinds = batchedCalls[0]!.map((m) => (m.body as { kind: string }).kind).sort();
    expect(kinds).toEqual([
      "v7_chat_bridge_outbound",
      "v7_hosted_runner",
      "v7_hosted_runner",
      "v7_push_delivery",
      "v7_push_delivery",
    ]);

    wsHuman.close();
    wsEmp.close();
  });

  it("openReadDbSession invokes withSession('first-unconstrained') or sanitized bookmark and emits x-d1-bookmark header under V9_EDGE_PERF_ENABLED='1'", async () => {
    expect(sanitizeD1Bookmark(undefined)).toBe("first-unconstrained");
    expect(sanitizeD1Bookmark(null)).toBe("first-unconstrained");
    expect(sanitizeD1Bookmark("ab")).toBe("first-unconstrained");
    expect(sanitizeD1Bookmark("bad bookmark; DROP TABLE rooms")).toBe("first-unconstrained");
    expect(sanitizeD1Bookmark("00000001-00000002-00000003:replica_a")).toBe(
      "00000001-00000002-00000003:replica_a",
    );

    const sessionConstraints: string[] = [];
    const mockDbWithSession = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "withSession") {
          return (constraint?: string): D1DatabaseSessionLike => {
            sessionConstraints.push(constraint ?? "");
            return {
              prepare: target.prepare.bind(target),
              batch: target.batch.bind(target),
              getBookmark: () => `bmk_after_${constraint}`,
            };
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as D1Database;

    // Flag OFF -> does not invoke withSession
    const offSession = openReadDbSession(
      mockDbWithSession,
      { V9_EDGE_PERF_ENABLED: "0" },
      "00000001-valid",
    );
    expect(offSession.usedSession).toBe(false);
    expect(offSession.getBookmark()).toBeNull();
    expect(sessionConstraints.length).toBe(0);

    // Flag ON + no header -> invokes withSession("first-unconstrained")
    const defaultSession = openReadDbSession(
      mockDbWithSession,
      { V9_EDGE_PERF_ENABLED: "1" },
      null,
    );
    expect(defaultSession.usedSession).toBe(true);
    expect(defaultSession.getBookmark()).toBe("bmk_after_first-unconstrained");
    expect(sessionConstraints).toEqual(["first-unconstrained"]);

    const headersSet: Record<string, string> = {};
    applyD1BookmarkHeader(
      {
        header(name, value) {
          headersSet[name] = value;
        },
      },
      defaultSession,
    );
    expect(headersSet["x-d1-bookmark"]).toBe("bmk_after_first-unconstrained");

    // End-to-end HTTP GET on W7 metering & W3 collab docs sets x-d1-bookmark header
    const { store, org } = await createStudio("V9 N1 D1 Session HTTP Org");
    const room = await store.createRoom(org.id, { name: "D1 Session Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);

    const perfHttpEnv = {
      ...env,
      DB: mockDbWithSession,
      W7_METERING_V2_ENABLED: "1",
      W3_CRDT_COLLAB_ENABLED: "1",
      V9_EDGE_PERF_ENABLED: "1",
    } as unknown as Env;

    const meteringRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/metering`, {
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "x-d1-bookmark": "00000042-00000099-edge-bmk",
        },
      }),
      perfHttpEnv,
      ctx,
    );
    expect(meteringRes.status).toBe(200);
    expect(meteringRes.headers.get("x-d1-bookmark")).toBe("bmk_after_00000042-00000099-edge-bmk");

    const collabListRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs`, {
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "x-d1-bookmark": "unsafe bookmark!!!",
        },
      }),
      perfHttpEnv,
      ctx,
    );
    expect(collabListRes.status).toBe(200);
    expect(collabListRes.headers.get("x-d1-bookmark")).toBe("bmk_after_first-unconstrained");
  });

  it("caches W7 live aggregates for 30s across consecutive agent_messages/runner_minutes increments and invalidates immediately on tasks_completed, packs_installed, or V1 billing_subscriptions webhook updates", async () => {
    const { org } = await createStudio("V9 N1 W7 Cache Org");

    let liveAggregateQueries = 0;
    const aggregateSqlPatterns = [
      "select count(*) as n from rooms",
      "select count(*) as n from tasks",
      "select count(*) as n from w4_pack_installations",
      "select count(*) as n from w5_chat_connectors",
      "select count(*) as n from w5_tool_connectors",
      "select count(*) as n from employees",
      "select count(distinct employee_id) as n from runtime_sessions",
      "select coalesce(sum(size), 0) as bytes from artifact_versions",
    ];

    const countingDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const norm = sql.replace(/\s+/g, " ").trim().toLowerCase();
            if (aggregateSqlPatterns.some((p) => norm.includes(p))) {
              liveAggregateQueries += 1;
            }
            return target.prepare(sql);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as D1Database;

    invalidateW7LiveAggregateCache(countingDb);

    const perfEnv = {
      ...env,
      DB: countingDb,
      W7_METERING_V2_ENABLED: "1",
      V9_EDGE_PERF_ENABLED: "1",
    } as unknown as Env;

    // 1st increment warms the 30s WeakMap cache (8 aggregate queries)
    const r1 = await recordServerUsageMeters(perfEnv, org.id, { agent_messages: 1 });
    expect(r1?.meters.agent_messages).toBe(1);
    expect(liveAggregateQueries).toBe(8);

    // Consecutive non-resource increments (agent_messages, runner_minutes) perform 0 COUNT(*) scans!
    const r2 = await recordServerUsageMeters(perfEnv, org.id, { agent_messages: 4 });
    const r3 = await recordServerUsageMeters(perfEnv, org.id, { runner_minutes: 1.5 });
    expect(r2?.meters.agent_messages).toBe(5);
    expect(r3?.meters.runner_minutes).toBe(1.5);
    expect(liveAggregateQueries).toBe(8);

    // tasks_completed delta immediately invalidates & bypasses cache
    const rTasks = await recordServerUsageMeters(perfEnv, org.id, { tasks_completed: 2 });
    expect(rTasks?.meters.tasks_completed).toBe(2);
    expect(liveAggregateQueries).toBe(16);

    // Next agent_messages re-warms cache once, then hits cache with 0 scans
    await recordServerUsageMeters(perfEnv, org.id, { agent_messages: 1 });
    expect(liveAggregateQueries).toBe(24);
    await recordServerUsageMeters(perfEnv, org.id, { agent_messages: 1 });
    expect(liveAggregateQueries).toBe(24);

    // Resource-mutating packs_installed delta immediately invalidates & bypasses cache
    const rPack = await recordServerUsageMeters(perfEnv, org.id, { packs_installed: 1 });
    expect(rPack?.meters.packs_installed).toBe(1);
    expect(liveAggregateQueries).toBe(32);

    // Next agent_messages re-warms cache once, then hits cache with 0 scans again
    await recordServerUsageMeters(perfEnv, org.id, { agent_messages: 1 });
    expect(liveAggregateQueries).toBe(40);
    await recordServerUsageMeters(perfEnv, org.id, { agent_messages: 1 });
    expect(liveAggregateQueries).toBe(40);

    // V1 /billing/webhook mutation on billing_subscriptions invalidates W7 cache for org.id!
    const webhookSecretBytes = crypto.getRandomValues(new Uint8Array(24));
    const webhookKey = `whsec_${uint8ToBase64(webhookSecretBytes)}`;
    const webhookId = ` msg_v9_n1_${crypto.randomUUID().replaceAll("-", "")}`.trim();
    const webhookTs = String(Math.floor(Date.now() / 1000));
    const webhookPayload = JSON.stringify({
      type: "subscription.active",
      timestamp: new Date().toISOString(),
      data: {
        subscription_id: "sub_v9n1cache001",
        product_id: "pdt_promonthlytest01",
        status: "active",
        quantity: 1,
        metadata: {
          org_id: org.id,
          user_id: org.createdByUserId,
          plan_code: "pro_monthly",
        },
      },
    });
    const hmacKey = await crypto.subtle.importKey(
      "raw",
      webhookSecretBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sigBytes = new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        hmacKey,
        new TextEncoder().encode(`${webhookId}.${webhookTs}.${webhookPayload}`),
      ),
    );
    const webhookRes = await worker.fetch(
      new Request("https://placeholder-api.test/billing/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": webhookId,
          "webhook-timestamp": webhookTs,
          "webhook-signature": `v1,${uint8ToBase64(sigBytes)}`,
        },
        body: webhookPayload,
      }),
      {
        ...perfEnv,
        BILLING_ENABLED: "1",
        DODO_PAYMENTS_WEBHOOK_KEY: webhookKey,
        DODO_PRODUCT_PRO_MONTHLY: "pdt_promonthlytest01",
      } as unknown as Env,
      ctx,
    );
    expect(webhookRes.status).toBe(200);

    // Cache was invalidated by V1 billing webhook -> next agent_messages refreshes aggregates!
    await recordServerUsageMeters(perfEnv, org.id, { agent_messages: 1 });
    expect(liveAggregateQueries).toBe(48);
  });

  it("offloads Yjs CRDT state to gzipped R2 .yjs.gz objects with empty inline D1 yjs_state_b64 and transparently hydrates across sync, cold DO eviction, GET, and restore", async () => {
    const { store, org } = await createStudio("V9 N1 R2 Yjs Offload Org");
    const room = await store.createRoom(org.id, { name: "R2 Yjs Collab Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);

    const streamingCollabEnv = {
      ...env,
      W3_CRDT_COLLAB_ENABLED: "1",
      V9_STREAMING_ENABLED: "1",
    } as unknown as Env;

    const seedText = "Wave N1 R2 Gzip Cold Snapshot Offload :: Initial Document Body";
    const createRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: "R2 Backed Architecture Doc",
          initial_text: seedText,
        }),
      }),
      streamingCollabEnv,
      ctx,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      doc: { id: string; version: number; yjs_state_b64: string; plain_text: string };
      snapshot: { version: number; yjs_state_b64: string; plain_text: string };
    };
    const docId = created.doc.id;
    expect(created.doc.version).toBe(1);
    expect(created.doc.plain_text).toBe(seedText);
    expect(created.doc.yjs_state_b64.length).toBeGreaterThan(10);
    expect(created.snapshot.yjs_state_b64).toBe(created.doc.yjs_state_b64);

    // Inspect raw D1 rows: inline yjs_state_b64 MUST be "" while r2_snapshot_key points to .yjs.gz!
    const expectedV1Key = `w3-collab/${org.id}/${room.id}/${docId}/v1.yjs.gz`;
    const expectedV1Sha = await sha256Hex(created.doc.yjs_state_b64);
    const rawDocV1 = await env.DB.prepare(
      `SELECT yjs_state_b64, r2_snapshot_key, yjs_byte_length, yjs_sha256
       FROM w3_collab_documents WHERE id = ?`,
    )
      .bind(docId)
      .first<{
        yjs_state_b64: string;
        r2_snapshot_key: string | null;
        yjs_byte_length: number;
        yjs_sha256: string | null;
      }>();
    expect(rawDocV1).toEqual({
      yjs_state_b64: "",
      r2_snapshot_key: expectedV1Key,
      yjs_byte_length: base64ToUint8(created.doc.yjs_state_b64).byteLength,
      yjs_sha256: expectedV1Sha,
    });

    const rawSnapV1 = await env.DB.prepare(
      `SELECT yjs_state_b64, r2_snapshot_key, yjs_byte_length, yjs_sha256
       FROM w3_collab_snapshots WHERE doc_id = ? AND version = 1`,
    )
      .bind(docId)
      .first<{
        yjs_state_b64: string;
        r2_snapshot_key: string | null;
        yjs_byte_length: number;
        yjs_sha256: string | null;
      }>();
    expect(rawSnapV1).toEqual(rawDocV1);

    // Verify real gzipped bytes in ARTIFACTS R2 bucket (gzip magic header 0x1f 0x8b)
    const r2ObjV1 = await env.ARTIFACTS.get(expectedV1Key);
    expect(r2ObjV1).not.toBeNull();
    expect(r2ObjV1?.httpMetadata?.contentEncoding).toBe("gzip");
    expect(r2ObjV1?.customMetadata?.sha256).toBe(expectedV1Sha);
    expect(r2ObjV1?.customMetadata?.version).toBe("1");
    const gzBytesV1 = new Uint8Array(await r2ObjV1!.arrayBuffer());
    expect(gzBytesV1[0]).toBe(0x1f);
    expect(gzBytesV1[1]).toBe(0x8b);

    // Evict RoomDO and wipe its local w3_do_crdt_docs cache to prove incremental sync hydrates seedYjsStateB64 from R2!
    const rStub = roomStub(org.id, room.id);
    await runInDurableObject(rStub, (_instance, state) => {
      state.storage.sql.exec(`DROP TABLE IF EXISTS w3_do_crdt_docs`);
    });
    await evictDurableObject(rStub);

    // Incremental Yjs client update built on top of v1
    const clientDoc = new Y.Doc();
    clientDoc.clientID = 777;
    Y.applyUpdate(clientDoc, base64ToUint8(created.doc.yjs_state_b64));
    clientDoc.transact(() => {
      clientDoc.getText("content").insert(seedText.length, " + [Incremental CRDT Edit v2]");
    });
    const updateB64 = uint8ToBase64(Y.encodeStateAsUpdate(clientDoc));

    const syncRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}/sync`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ update_b64: updateB64 }),
        },
      ),
      streamingCollabEnv,
      ctx,
    );
    expect(syncRes.status).toBe(200);
    const syncedV2 = (await syncRes.json()) as {
      doc: { version: number; plain_text: string; yjs_state_b64: string };
    };
    const expectedV2Text = `${seedText} + [Incremental CRDT Edit v2]`;
    expect(syncedV2.doc.version).toBe(2);
    expect(syncedV2.doc.plain_text).toBe(expectedV2Text);

    const rawDocV2 = await env.DB.prepare(
      `SELECT yjs_state_b64, r2_snapshot_key FROM w3_collab_documents WHERE id = ?`,
    )
      .bind(docId)
      .first<{ yjs_state_b64: string; r2_snapshot_key: string | null }>();
    expect(rawDocV2).toEqual({
      yjs_state_b64: "",
      r2_snapshot_key: `w3-collab/${org.id}/${room.id}/${docId}/v2.yjs.gz`,
    });

    // GET detail & versions transparently gunzip and verify SHA-256 from R2
    const getRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      streamingCollabEnv,
      ctx,
    );
    expect(getRes.status).toBe(200);
    const fetched = (await getRes.json()) as {
      doc: { version: number; plain_text: string; yjs_state_b64: string };
    };
    expect(fetched.doc.plain_text).toBe(expectedV2Text);
    const verifyYDoc = new Y.Doc();
    Y.applyUpdate(verifyYDoc, base64ToUint8(fetched.doc.yjs_state_b64));
    expect(verifyYDoc.getText("content").toString()).toBe(expectedV2Text);
    verifyYDoc.destroy();

    const versionsRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}/versions`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      streamingCollabEnv,
      ctx,
    );
    expect(versionsRes.status).toBe(200);
    const versionsJson = (await versionsRes.json()) as {
      versions: Array<{ version: number; yjs_state_b64: string; plain_text: string }>;
    };
    expect(versionsJson.versions.length).toBe(2);
    expect(versionsJson.versions.find((v) => v.version === 1)?.yjs_state_b64).toBe(
      created.doc.yjs_state_b64,
    );

    // Restore v1 -> creates v3 in R2 with 100% text & CRDT fidelity
    const restoreRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}/restore`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ version: 1 }),
        },
      ),
      streamingCollabEnv,
      ctx,
    );
    expect(restoreRes.status).toBe(200);
    const restored = (await restoreRes.json()) as {
      doc: { version: number; plain_text: string; yjs_state_b64: string };
      snapshot: { version: number; restored_from_version: number | null; yjs_state_b64: string };
    };
    expect(restored.doc.version).toBe(3);
    expect(restored.doc.plain_text).toBe(seedText);
    expect(restored.snapshot.restored_from_version).toBe(1);

    const restoredYDoc = new Y.Doc();
    Y.applyUpdate(restoredYDoc, base64ToUint8(restored.doc.yjs_state_b64));
    expect(restoredYDoc.getText("content").toString()).toBe(seedText);
    restoredYDoc.destroy();
    clientDoc.destroy();

    const rawDocV3 = await env.DB.prepare(
      `SELECT yjs_state_b64, r2_snapshot_key FROM w3_collab_documents WHERE id = ?`,
    )
      .bind(docId)
      .first<{ yjs_state_b64: string; r2_snapshot_key: string | null }>();
    expect(rawDocV3).toEqual({
      yjs_state_b64: "",
      r2_snapshot_key: `w3-collab/${org.id}/${room.id}/${docId}/v3.yjs.gz`,
    });

    // SHA-256 integrity mismatch fails closed with 500 SNAPSHOT_INTEGRITY_MISMATCH
    await env.DB.prepare(`UPDATE w3_collab_documents SET yjs_sha256 = ? WHERE id = ?`)
      .bind("0".repeat(64), docId)
      .run();
    const tamperedRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      streamingCollabEnv,
      ctx,
    );
    expect(tamperedRes.status).toBe(500);
    const tamperedBody = (await tamperedRes.json()) as { error: { code: string } };
    expect(tamperedBody.error.code).toBe("SNAPSHOT_INTEGRITY_MISMATCH");
  });

  it("openReadDbSession recovers cleanly when withSession(badBookmark) throws, falling back to 'first-unconstrained' or raw DB without 500", async () => {
    const attemptedConstraints: string[] = [];
    const rejectingBookmarkDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "withSession") {
          return (constraint?: string): D1DatabaseSessionLike => {
            attemptedConstraints.push(constraint ?? "");
            if (constraint !== "first-unconstrained") {
              throw new Error("D1_ERROR: Invalid bookmark constraint rejected by D1");
            }
            return {
              prepare: target.prepare.bind(target),
              batch: target.batch.bind(target),
              getBookmark: () => "bmk_recovered_unconstrained",
            };
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as D1Database;

    const recovered = openReadDbSession(
      rejectingBookmarkDb,
      { V9_EDGE_PERF_ENABLED: "1" },
      "00000001-malformed-d1-bookmark",
    );
    expect(recovered.usedSession).toBe(true);
    expect(recovered.getBookmark()).toBe("bmk_recovered_unconstrained");
    expect(attemptedConstraints).toEqual(["00000001-malformed-d1-bookmark", "first-unconstrained"]);

    // If withSession throws even for "first-unconstrained", falls back cleanly to raw db
    const alwaysThrowingDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "withSession") {
          return (): D1DatabaseSessionLike => {
            throw new Error("D1_ERROR: Sessions temporarily unavailable");
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as D1Database;

    const rawFallback = openReadDbSession(
      alwaysThrowingDb,
      { V9_EDGE_PERF_ENABLED: "1" },
      "00000001-malformed-d1-bookmark",
    );
    expect(rawFallback.usedSession).toBe(false);
    expect(rawFallback.getBookmark()).toBeNull();

    // End-to-end HTTP GET never 500s on a rejected x-d1-bookmark header
    const { store, org } = await createStudio("V9 N1 Bad Bookmark Fallback Org");
    const room = await store.createRoom(org.id, { name: "Fallback Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);

    const res = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs`, {
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "x-d1-bookmark": "00000001-malformed-d1-bookmark",
        },
      }),
      {
        ...env,
        DB: rejectingBookmarkDb,
        W3_CRDT_COLLAB_ENABLED: "1",
        V9_EDGE_PERF_ENABLED: "1",
      } as unknown as Env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-d1-bookmark")).toBe("bmk_recovered_unconstrained");
  });

  it("does not share pending rate_limit_policies Promises across concurrent calls and caches resolved snapshots under V9_EDGE_PERF_ENABLED='1'", async () => {
    clearRateLimitPolicyCache();
    let policyQueries = 0;

    const delayedDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (sql.includes("FROM rate_limit_policies")) {
              policyQueries += 1;
              return new Proxy(stmt, {
                get(sTarget, sProp, sReceiver) {
                  if (sProp === "bind") {
                    return (...args: unknown[]) => {
                      const boundStmt = sTarget.bind(...args);
                      return new Proxy(boundStmt, {
                        get(bTarget, bProp, bReceiver) {
                          if (bProp === "all") {
                            return async <T>() => {
                              await new Promise((r) => setTimeout(r, 15));
                              return bTarget.all<T>();
                            };
                          }
                          const bVal = Reflect.get(bTarget, bProp, bReceiver);
                          return typeof bVal === "function" ? bVal.bind(bTarget) : bVal;
                        },
                      });
                    };
                  }
                  const sVal = Reflect.get(sTarget, sProp, sReceiver);
                  return typeof sVal === "function" ? sVal.bind(sTarget) : sVal;
                },
              });
            }
            return stmt;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as D1Database;

    const rlEnv = {
      V9_EDGE_PERF_ENABLED: "1",
      RL_IP_60S: { limit: async () => ({ success: true }) },
    };

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        consumeRateLimit(
          delayedDb,
          { scopeType: "ip", scopeId: `ip_hash_${idx}`, defaultRpm: 120 },
          rlEnv,
        ),
      ),
    );
    expect(results.every((r) => r.allowed)).toBe(true);
    expect(policyQueries).toBe(12);
    const warm = await consumeRateLimit(
      delayedDb,
      { scopeType: "ip", scopeId: "ip_hash_warm", defaultRpm: 120 },
      rlEnv,
    );
    expect(warm.allowed).toBe(true);
    expect(policyQueries).toBe(12);
  });

  it("w3-crdt-collab fails closed (503) and rolls back RoomDO on ARTIFACTS.put failure, missing ARTIFACTS, missing hash, or >2MB gunzip", async () => {
    const { store, org } = await createStudio("V9 N1 Fail-Closed R2 Collab Org");
    const room = await store.createRoom(org.id, {
      name: "Fail-Closed Collab Room",
      departmentId: null,
    });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);

    const baseEnv = {
      ...env,
      W3_CRDT_COLLAB_ENABLED: "1",
      V9_STREAMING_ENABLED: "1",
    } as unknown as Env;

    // 1. Create v1 document cleanly
    const initialText = "Initial v1 state";
    const createRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Fail-Closed Test Doc", initial_text: initialText }),
      }),
      baseEnv,
      ctx,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      doc: { id: string; version: number; yjs_state_b64: string; plain_text: string };
    };
    const docId = created.doc.id;
    expect(created.doc.version).toBe(1);

    // 2. Simulate ARTIFACTS.put failure during /sync -> returns 503 R2_SNAPSHOT_WRITE_FAILED and rolls back RoomDO!
    const failingPutArtifacts = new Proxy(env.ARTIFACTS, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async () => {
            throw new Error("Simulated R2 put outage");
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as R2Bucket;

    const failedSyncRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}/sync`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            text_delta: { index: initialText.length, insert: " [GHOST EDIT MUST ROLL BACK]" },
          }),
        },
      ),
      { ...baseEnv, ARTIFACTS: failingPutArtifacts } as unknown as Env,
      ctx,
    );
    expect(failedSyncRes.status).toBe(503);
    const failedSyncBody = (await failedSyncRes.json()) as { error: { code: string } };
    expect(failedSyncBody.error.code).toBe("R2_SNAPSHOT_WRITE_FAILED");

    // Verify RoomDO internal SQLite w3_do_crdt_docs rolled back to version 1
    const rStub = roomStub(org.id, room.id);
    const doRowAfterRollback = await runInDurableObject(rStub, (_instance, state) => {
      return state.storage.sql
        .exec<{ version: number; yjs_state_b64: string }>(
          `SELECT version, yjs_state_b64 FROM w3_do_crdt_docs WHERE doc_id = ?`,
          docId,
        )
        .toArray()[0];
    });
    expect(doRowAfterRollback?.version).toBe(1);
    expect(doRowAfterRollback?.yjs_state_b64).toBe(created.doc.yjs_state_b64);

    // Subsequent /sync with working R2 advances cleanly from v1 -> v2 with ZERO ghost edits!
    const goodSyncRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}/sync`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            text_delta: { index: initialText.length, insert: " + clean v2" },
          }),
        },
      ),
      baseEnv,
      ctx,
    );
    expect(goodSyncRes.status).toBe(200);
    const goodSynced = (await goodSyncRes.json()) as {
      doc: { version: number; plain_text: string };
    };
    expect(goodSynced.doc.version).toBe(2);
    expect(goodSynced.doc.plain_text).toBe("Initial v1 state + clean v2");

    // 3. Missing ARTIFACTS binding while r2_snapshot_key exists fails closed with 503 R2_ARTIFACTS_UNAVAILABLE
    const noArtifactsEnv = {
      ...baseEnv,
      ARTIFACTS: undefined,
    } as unknown as Env;
    const missingBucketRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      noArtifactsEnv,
      ctx,
    );
    expect(missingBucketRes.status).toBe(503);
    const missingBucketBody = (await missingBucketRes.json()) as { error: { code: string } };
    expect(missingBucketBody.error.code).toBe("R2_ARTIFACTS_UNAVAILABLE");

    // 4. Gunzip output exceeding 2 MB cap fails closed with 503 R2_SNAPSHOT_TOO_LARGE
    const oversizedRaw = new Uint8Array(2 * 1024 * 1024 + 4096); // > 2 MB of compressible zeros
    const oversizedGz = await gzipCompressYjsBytes(oversizedRaw);
    expect(oversizedGz.byteLength).toBeLessThan(32_768);
    const v2Key = `w3-collab/${org.id}/${room.id}/${docId}/v2.yjs.gz`;
    await env.ARTIFACTS.put(v2Key, oversizedGz);

    const bombRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      baseEnv,
      ctx,
    );
    expect(bombRes.status).toBe(503);
    const bombBody = (await bombRes.json()) as { error: { code: string } };
    expect(bombBody.error.code).toBe("R2_SNAPSHOT_TOO_LARGE");

    // 5. Missing yjs_sha256 metadata fails closed with 503 R2_SNAPSHOT_HASH_MISSING
    await env.DB.prepare(`UPDATE w3_collab_documents SET yjs_sha256 = NULL WHERE id = ?`)
      .bind(docId)
      .run();
    const missingHashRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      baseEnv,
      ctx,
    );
    expect(missingHashRes.status).toBe(503);
    const missingHashBody = (await missingHashRes.json()) as { error: { code: string } };
    expect(missingHashBody.error.code).toBe("R2_SNAPSHOT_HASH_MISSING");
  });

  it("parseRoomSocketFrame parses message.delta without seq as seq=0 and RoomDO.streamMessageDelta rejects unbound rooms and >16KB deltas", async () => {
    (globalThis as Record<string, unknown>).__KUMIRO_ORIGINS__ ??= {
      SITE_URL: "https://kumiro.test",
      CONSOLE_URL: "https://console.kumiro.test",
      ADMIN_URL: "https://admin.kumiro.test",
      API_URL: "https://api.kumiro.test",
    };
    // @ts-expect-error -- query suffix keeps browser/Vite module out of Workers tsc program while Vite resolves it at runtime
    const webRoomSocketMod = await import("../../web/src/console/useRoomSocket?vitest");
    const { parseRoomSocketFrame } = webRoomSocketMod as {
      parseRoomSocketFrame: (
        raw: string,
        roomId: string,
      ) => {
        kind: string;
        event?: {
          id: string;
          seq: number;
          room_id: string;
          type: string;
          actor_type: string;
          actor_id: string;
          payload?: Record<string, unknown>;
        };
      };
    };

    const { store, org } = await createStudio("V9 N1 Delta Validation Org");
    const room = await store.createRoom(org.id, {
      name: "Delta Validation Room",
      departmentId: null,
    });
    const emp = await hire(store, org.id, "Delta Validation Agent");

    // 1. parseRoomSocketFrame parses message.delta without seq as kind: 'event' with seq: 0
    const parsedDelta = parseRoomSocketFrame(
      JSON.stringify({
        v: 1,
        type: "message.delta",
        ts: "2026-12-16T12:00:00.000Z",
        data: {
          room_id: room.id,
          stream_id: "strm_delta_42",
          trigger_seq: 9,
          actor_type: "employee",
          actor_id: emp.id,
          delta: "Hello streaming world",
          chunk_index: 3,
          done: false,
        },
      }),
      room.id,
    );
    expect(parsedDelta.kind).toBe("event");
    expect(parsedDelta.event?.type).toBe("message.delta");
    expect(parsedDelta.event?.seq).toBe(0);
    expect(parsedDelta.event?.actor_type).toBe("agent");
    expect(parsedDelta.event?.actor_id).toBe(emp.id);
    expect(parsedDelta.event?.payload?.delta).toBe("Hello streaming world");
    expect(parsedDelta.event?.payload?.chunk_index).toBe(3);

    // Non-delta frames without seq > 0 are still ignored
    expect(
      parseRoomSocketFrame(JSON.stringify({ v: 1, type: "room.message", data: {} }), room.id).kind,
    ).toBe("ignore");

    // 2. Unnamed / unbound RoomDO fails closed on streamMessageDelta
    const unboundId = env.ROOM.newUniqueId();
    const unboundStub = env.ROOM.get(unboundId);
    const unboundRes = await unboundStub.streamMessageDelta({
      orgId: org.id,
      roomId: room.id,
      streamId: "strm_unbound_1",
      triggerSeq: 1,
      employeeId: emp.id,
      delta: "should fail closed",
      chunkIndex: 0,
      done: false,
    });
    expect(unboundRes).toEqual({ ok: false });

    // 3. Bound RoomDO rejects oversized (>16_384 chars) delta and invalid stream payload
    const boundStub = roomStub(org.id, room.id);
    const oversizedRes = await boundStub.streamMessageDelta({
      orgId: org.id,
      roomId: room.id,
      streamId: "strm_oversized_1",
      triggerSeq: 1,
      employeeId: emp.id,
      delta: "x".repeat(16_385),
      chunkIndex: 0,
      done: false,
    });
    expect(oversizedRes).toEqual({ ok: false });

    const invalidPayloadRes = await boundStub.streamMessageDelta({
      orgId: org.id,
      roomId: room.id,
      streamId: "invalid stream id with spaces!",
      triggerSeq: 1,
      employeeId: emp.id,
      delta: "hi",
      chunkIndex: 0,
      done: false,
    });
    expect(invalidPayloadRes).toEqual({ ok: false });
  });
});
