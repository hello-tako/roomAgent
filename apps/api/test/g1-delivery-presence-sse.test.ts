import { sha256Hex } from "@ai-company/domain";
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { usagePeriod } from "../src/entitlements";
import worker from "../src/index";
import { createRoomSseResponse, saveParticipantMode } from "../src/sse-stream";
import { createStudio, hire, openBrowserSession, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const v7 = (o: Record<string, string> = {}) => ({ ...env, V7_GATEWAY_ENABLED: "1", ...o }) as Env;
const SSE = { accept: "text/event-stream" };

function api(
  e: Env,
  path: string,
  tok: string,
  method = "GET",
  json?: unknown,
  h?: Record<string, string>,
) {
  const headers: Record<string, string> = { ...h };
  if (tok) headers.authorization = `Bearer ${tok}`;
  if (json !== undefined) headers["content-type"] = "application/json";
  const body = json !== undefined ? JSON.stringify(json) : undefined;
  return worker.fetch(
    new Request(`https://api.kumiro.test${path}`, { method, body, headers }),
    e,
    ctx,
  );
}

const mcp = (
  e: Env,
  pat: string,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) =>
  worker.fetch(
    new Request("https://api.kumiro.test/mcp", {
      method: "POST",
      headers: {
        ...(pat ? { authorization: `Bearer ${pat}` } : {}),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      }),
      ...(signal ? { signal } : {}),
    }),
    e,
    ctx,
  );

async function seed(title: string, names: string[]) {
  const { store, org } = await createStudio(title);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const role = await store.getRoleByCode(org.id, "employee");
  const room = await store.createRoom(org.id, { name: title, departmentId: null });
  const tok = (await organizationStub(org.id).issueHumanSession({ ...owner, ttlSeconds: 3600 }))
    .token!;
  const stub = roomStub(org.id, room.id);
  const orgDo = organizationStub(org.id);
  const agents = [];
  const sql = `INSERT INTO gateway_tokens (id, org_id, actor_type, actor_id, token_kind, name, token_hash, token_prefix, scopes_json, created_by_user_id, created_at) VALUES (?, ?, 'employee', ?, 'bot_pat', ?, ?, ?, '["room.read","room.message.send"]', ?, ?)`;
  for (const n of names) {
    const emp = await hire(store, org.id, n);
    await orgDo.adoptEmployee({ ...owner, employeeId: emp.id });
    await orgDo.assignRole({ ...owner, employeeId: emp.id, roleId: role!.id });
    await stub.join({ ...owner, roomId: room.id, employeeId: emp.id });
    const pat = `kmr_bot_${(await sha256Hex(`${title}_${n}_${emp.id}`)).slice(0, 64)}`;
    const id = `tok_${(await sha256Hex(`id_${title}_${emp.id}`)).slice(0, 32)}`;
    await env.DB.prepare(sql)
      .bind(
        id,
        org.id,
        emp.id,
        n,
        await sha256Hex(pat),
        pat.slice(0, 12),
        org.createdByUserId,
        new Date().toISOString(),
      )
      .run();
    agents.push({ emp, pat });
  }
  const base = { orgId: org.id, roomId: room.id };
  const post = (body: string, idempotencyKey: string, mentions: string | string[]) =>
    stub.postMessage({
      ...owner,
      roomId: room.id,
      body,
      idempotencyKey,
      mentionsJson: JSON.stringify(Array.isArray(mentions) ? mentions : [mentions]),
    });
  return { org, store, owner, room, tok, agents, stub, post, base };
}

describe("G1: Delivery receipts, presence heartbeat, SLA, room_wait 50s & SSE", () => {
  it("gates REST, GET/DELETE /mcp, MCP tools, and RoomDO (deliveries, SLA, decay, WS) when V7=0", async () => {
    const { org, owner, room, agents, base } = await seed("G1 Gate", ["GateBot"]);
    const off = v7({ V7_GATEWAY_ENABLED: "0" });
    expect((await api(off, `/v1/rooms/${room.id}/deliveries`, "")).status).toBe(404);
    expect((await api(off, "/mcp", "", "GET", undefined, SSE)).status).toBe(405);
    expect((await api(v7(), "/mcp", "", "DELETE")).status).toBe(405);
    const listText = await (
      await api(
        off,
        "/mcp",
        "",
        "POST",
        { jsonrpc: "2.0", id: "list", method: "tools/list", params: {} },
        { accept: "application/json, text/event-stream" },
      )
    ).text();
    expect(listText).toContain("room_say");
    expect(listText).not.toContain("room_ack");
    expect(listText).not.toContain("room_heartbeat");

    const v6SseMatch = listText.match(/^data: (.+)$/m);
    const listJsonOff = JSON.parse(v6SseMatch?.[1] ?? listText) as {
      result?: {
        tools?: Array<{
          name: string;
          inputSchema?: { properties?: Record<string, { maximum?: number; default?: number }> };
        }>;
      };
    };
    const rwOff = listJsonOff.result?.tools?.find((t) => t.name === "room_wait")?.inputSchema
      ?.properties?.timeout_ms;
    expect(rwOff?.maximum).toBe(25_000);
    expect(rwOff?.default).toBe(20_000);

    const onListText = await (
      await api(
        v7(),
        "/mcp",
        "",
        "POST",
        { jsonrpc: "2.0", id: "list-on", method: "tools/list", params: {} },
        { accept: "application/json, text/event-stream" },
      )
    ).text();
    const v7SseMatch = onListText.match(/^data: (.+)$/m);
    const listJsonOn = JSON.parse(v7SseMatch?.[1] ?? onListText) as {
      result?: {
        tools?: Array<{
          name: string;
          inputSchema?: { properties?: Record<string, { maximum?: number; default?: number }> };
        }>;
      };
    };
    const rwOn = listJsonOn.result?.tools?.find((t) => t.name === "room_wait")?.inputSchema
      ?.properties?.timeout_ms;
    expect(rwOn?.maximum).toBe(50_000);
    expect(rwOn?.default).toBe(25_000);

    const { emp } = agents[0]!;
    const issued = await openBrowserSession(org, emp.id);
    const fakeWs = {
      readyState: WebSocket.OPEN,
      sent: [] as Array<{ type: string; data?: Record<string, unknown> }>,
      deserializeAttachment: () => ({
        authenticated: true,
        authDeadlineAt: 0,
        expiresAt: Date.now() + 60_000,
        employeeId: emp.id,
        sessionId: issued.sessionId,
      }),
      send: (txt: string) =>
        fakeWs.sent.push(JSON.parse(txt) as { type: string; data?: Record<string, unknown> }),
      close: () => {},
    };

    await runInDurableObject(
      env.ROOM.getByName(`room:${org.id}:${room.id}`),
      async (inst, state) => {
        const doEnv = inst as unknown as { env: { V7_GATEWAY_ENABLED?: string } };
        const prevFlag = doEnv.env.V7_GATEWAY_ENABLED;
        doEnv.env.V7_GATEWAY_ENABLED = "0";
        try {
          const instAny = inst as unknown as {
            postMessage: (
              c: unknown,
            ) => Promise<{ decision: string; event: { seq: number } | null }>;
            heartbeat: (c: unknown) => Promise<{ decision: string; reason: string }>;
            ackDelivery: (c: unknown) => Promise<{ decision: string; reason: string }>;
            checkDeliverySla: (i: unknown) => Promise<{ breached: number; reassigned: number }>;
            checkPresenceDecay: (i: unknown) => Promise<{ decayed: number }>;
            snapshot: (
              c: unknown,
            ) => Promise<{ deliveries?: unknown[]; presence: Array<{ deliveryMode?: string }> }>;
            webSocketMessage: (ws: unknown, msg: string) => Promise<void>;
          };
          const res = await instAny.postMessage({
            ...owner,
            roomId: room.id,
            body: "V6 msg only",
            idempotencyKey: "g1_off_001",
            mentionsJson: JSON.stringify([emp.id]),
          });
          expect(res.decision).toBe("ALLOW");
          expect(
            (await instAny.heartbeat({ ...base, actorType: "employee", actorId: emp.id })).reason,
          ).toBe("FEATURE_DISABLED");
          expect(
            (
              await instAny.ackDelivery({
                ...base,
                actorType: "employee",
                actorId: emp.id,
                seq: res.event!.seq,
                status: "seen",
              })
            ).reason,
          ).toBe("FEATURE_DISABLED");
          expect(await instAny.checkDeliverySla({ ...base, nowMs: Date.now() + 120_000 })).toEqual({
            breached: 0,
            reassigned: 0,
          });
          expect(
            await instAny.checkPresenceDecay({ ...base, nowMs: Date.now() + 600_000 }),
          ).toEqual({
            decayed: 0,
          });
          const snap = await instAny.snapshot({ ...base, ...owner });
          expect(snap.deliveries).toEqual([]);
          expect(snap.presence[0]?.deliveryMode).toBeUndefined();
          const rawDeliveries = state.storage.sql
            .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM message_deliveries`)
            .one().n;
          expect(rawDeliveries).toBe(0);

          await instAny.webSocketMessage(
            fakeWs,
            JSON.stringify({ v: 1, type: "presence.heartbeat", data: { state: "online" } }),
          );
          await instAny.webSocketMessage(
            fakeWs,
            JSON.stringify({
              v: 1,
              type: "delivery.ack",
              data: { seq: res.event!.seq, status: "seen" },
            }),
          );
          expect(
            fakeWs.sent.filter((f) => f.type === "error" && f.data?.code === "FEATURE_DISABLED"),
          ).toHaveLength(2);
        } finally {
          doEnv.env.V7_GATEWAY_ENABLED = prevFlag;
        }
      },
    );
  });

  it("enforces one-way strict receipts, done/failed finality, addressee-only ack & presence decay", async () => {
    const { org, owner, room, tok, agents, stub, post, base } = await seed("G1 Life", [
      "Alpha",
      "Beta",
    ]);
    const [{ emp: a, pat: patA }, { pat: patB }] = [agents[0]!, agents[1]!];
    const gw = v7({ BILLING_ENABLED: "0" });
    const ws = await exports.default.fetch(
      `https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/socket`,
      { headers: { upgrade: "WebSocket" } },
    );
    const sock = ws.webSocket!;
    sock.accept();
    const frames: Array<{ type: string; data?: Record<string, unknown> }> = [];
    sock.addEventListener("message", (ev) =>
      frames.push(JSON.parse(String(ev.data)) as { type: string; data?: Record<string, unknown> }),
    );
    sock.send(
      JSON.stringify({
        v: 1,
        type: "session.hello",
        last_seen_seq: 0,
        data: { actor_type: "human", token: tok },
      }),
    );
    await vi.waitFor(() => expect(frames.some((f) => f.type === "session.ready")).toBe(true));

    const hb = await api(gw, `/v1/rooms/${room.id}/heartbeat`, patA, "POST", {
      state: "overloaded",
      active_work_count: 2,
      delivery_mode: "push",
    });
    expect(hb.status).toBe(200);
    const modeRow = await env.DB.prepare(
      `SELECT delivery_mode FROM room_participant_modes WHERE org_id = ? AND room_id = ? AND employee_id = ?`,
    )
      .bind(org.id, room.id, a.id)
      .first<{ delivery_mode: string }>();
    expect(modeRow?.delivery_mode).toBe("push");

    const seq = (await post("Hi @Alpha", "g1_msg_001", [a.id])).event!.seq;
    await vi.waitFor(() =>
      expect(
        frames.some((f) => f.type === "delivery.updated" && f.data?.status === "delivered"),
      ).toBe(true),
    );
    const ackUrl = `/v1/rooms/${room.id}/deliveries/${seq}/ack`;
    expect((await api(gw, ackUrl, patB, "POST", { status: "seen" })).status).toBe(403);
    expect((await api(gw, ackUrl, patA, "POST", { status: "seen" })).status).toBe(200);
    expect(
      (await mcp(gw, patA, "room_ack", { room_id: room.id, seq, status: "working", detail: "Ok" }))
        .status,
    ).toBe(200);
    expect((await api(gw, ackUrl, patA, "POST", { status: "seen" })).status).toBe(409);
    expect((await api(gw, ackUrl, patA, "POST", { status: "done" })).status).toBe(200);
    expect((await api(gw, ackUrl, patA, "POST", { status: "failed" })).status).toBe(409);
    expect((await api(gw, ackUrl, patA, "POST", { status: "done" })).status).toBe(409);

    const seq2 = (await post("Fail check @Alpha", "g1_msg_002", [a.id])).event!.seq;
    expect(
      (
        await api(gw, `/v1/rooms/${room.id}/deliveries/${seq2}/ack`, patA, "POST", {
          status: "failed",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(gw, `/v1/rooms/${room.id}/deliveries/${seq2}/ack`, patA, "POST", {
          status: "done",
        })
      ).status,
    ).toBe(409);

    const t0 = Date.now();
    await stub.heartbeat({
      ...base,
      actorType: "employee",
      actorId: a.id,
      state: "online",
      nowMs: t0,
    });
    expect(await stub.checkPresenceDecay({ ...base, nowMs: t0 + 95_000 })).toEqual({ decayed: 1 });
    expect(
      (await stub.snapshot({ ...base, ...owner })).presence.find((p) => p.employeeId === a.id)
        ?.state,
    ).toBe("idle");
    expect(await stub.checkPresenceDecay({ ...base, nowMs: t0 + 305_000 })).toEqual({ decayed: 1 });
    expect(
      (await stub.snapshot({ ...base, ...owner })).presence.find((p) => p.employeeId === a.id)
        ?.state,
    ).toBe("offline");
    sock.close();
  });

  it("skips SLA for manual/offline/hosted_runner, uses system actor, coalesces 1 event/msg, & picks mode-ranked fallback", async () => {
    const { owner, room, tok, agents, stub, post, base } = await seed("G1 SLA", [
      "Slow1",
      "Slow2",
      "ManualBot",
      "HostedBot",
      "OfflineBot",
      "StreamFb",
      "PushFb",
    ]);
    const [slow1, slow2, manualBot, hostedBot, offlineBot, streamFb, pushFb] = agents.map(
      (x) => x.emp,
    );
    expect(
      (await api(v7(), `/v1/rooms/${room.id}/sla`, agents[0]!.pat, "PUT", { seen_sla_seconds: 10 }))
        .status,
    ).toBe(403);
    expect(
      (
        await api(v7(), `/v1/rooms/${room.id}/sla`, tok, "PUT", {
          seen_sla_seconds: 15,
          auto_reassign: true,
        })
      ).status,
    ).toBe(200);

    await stub.heartbeat({
      ...base,
      actorType: "employee",
      actorId: slow1!.id,
      state: "online",
      deliveryMode: "stream",
    });
    await stub.heartbeat({
      ...base,
      actorType: "employee",
      actorId: slow2!.id,
      state: "online",
      deliveryMode: "bridge",
    });
    await stub.heartbeat({
      ...base,
      actorType: "employee",
      actorId: manualBot!.id,
      state: "online",
      deliveryMode: "manual",
    });
    await stub.heartbeat({
      ...base,
      actorType: "employee",
      actorId: hostedBot!.id,
      state: "online",
      deliveryMode: "hosted_runner",
    });
    await stub.heartbeat({
      ...base,
      actorType: "employee",
      actorId: offlineBot!.id,
      state: "offline",
      deliveryMode: "stream",
    });
    await stub.heartbeat({
      ...base,
      actorType: "employee",
      actorId: streamFb!.id,
      state: "online",
      deliveryMode: "stream",
    });
    await stub.heartbeat({
      ...base,
      actorType: "employee",
      actorId: pushFb!.id,
      state: "idle",
      deliveryMode: "push",
    });

    const seqExempt = (
      await post("No SLA", "g1_sla_ex", [manualBot!.id, hostedBot!.id, offlineBot!.id])
    ).event!.seq;
    expect(await stub.checkDeliverySla({ ...base, nowMs: Date.now() + 20_000 })).toEqual({
      breached: 0,
      reassigned: 0,
    });
    const exRows = (await stub.listDeliveries({ ...base, ...owner, seq: seqExempt })).deliveries;
    expect(exRows.every((r) => r.slaDeadlineAt === null && r.slaBreachedAt === null)).toBe(true);

    const seq = (await post("Ping slow pair", "g1_sla_001", [slow1!.id, slow2!.id, hostedBot!.id]))
      .event!.seq;
    expect(await stub.checkDeliverySla({ ...base, nowMs: Date.now() + 20_000 })).toEqual({
      breached: 2,
      reassigned: 2,
    });
    const d = (await stub.listDeliveries({ ...base, ...owner, seq })).deliveries;
    expect(
      new Set([
        d.find((x) => x.employeeId === slow1!.id)?.reassignedTo,
        d.find((x) => x.employeeId === slow2!.id)?.reassignedTo,
      ]),
    ).toEqual(new Set([pushFb!.id, streamFb!.id]));
    await stub.ackDelivery({
      ...base,
      actorType: "employee",
      actorId: pushFb!.id,
      seq,
      status: "seen",
    });
    await stub.ackDelivery({
      ...base,
      actorType: "employee",
      actorId: streamFb!.id,
      seq,
      status: "seen",
    });
    const seqSingle = (
      await post("Single priority", "g1_sla_002", [slow1!.id, slow2!.id, hostedBot!.id])
    ).event!.seq;
    await stub.ackDelivery({
      ...base,
      actorType: "employee",
      actorId: slow2!.id,
      seq: seqSingle,
      status: "seen",
    });
    expect(await stub.checkDeliverySla({ ...base, nowMs: Date.now() + 40_000 })).toEqual({
      breached: 1,
      reassigned: 1,
    });
    expect(
      (await stub.listDeliveries({ ...base, ...owner, seq: seqSingle })).deliveries.find(
        (x) => x.employeeId === slow1!.id,
      )?.reassignedTo,
    ).toBe(pushFb!.id);
    const slaEvents = (await stub.history({ ...base, ...owner, limit: 20 })).events.filter(
      (ev) => ev.type === "delivery.sla_breached",
    );
    const coalEv = slaEvents.find((ev) => ev.data.target_seq === seq)!;
    expect(slaEvents.filter((ev) => ev.data.target_seq === seq)).toHaveLength(1);
    expect(coalEv.data.actor_type).toBe("system");
    expect(coalEv.data.actor_id).toBe("system");
    expect(JSON.parse(String(coalEv.data.breached_employee_ids_json)).sort()).toEqual(
      [slow1!.id, slow2!.id].sort(),
    );
  });

  it("enforces GET /mcp parity, room_wait 50s cap + AbortSignal, safe SSE close, & mode error propagation", async () => {
    const { org, store, owner, room, agents, stub, post, base } = await seed("G1 SSE", ["SSEBot"]);
    const { emp: bot, pat } = agents[0]!;
    const gw = v7({ BILLING_ENABLED: "1" });
    const badOrig = { ...SSE, origin: "https://evil.example.com" };
    expect((await api(gw, `/mcp?room_id=${room.id}`, pat, "GET", undefined, badOrig)).status).toBe(
      403,
    );
    const other = await store.createRoom(org.id, { name: "Secret", departmentId: null });
    expect(
      (await api(gw, `/mcp?room_id=${other.id}&max_duration_ms=250`, pat, "GET", undefined, SSE))
        .status,
    ).toBe(403);

    const t0 = Date.now();
    await mcp(gw, pat, "room_heartbeat", {
      room_id: room.id,
      state: "online",
      delivery_mode: "stream",
    });
    expect(
      (
        await env.DB.prepare(
          `SELECT used FROM billing_usage WHERE org_id = ? AND metric = 'tool_calls' AND period_key = ?`,
        )
          .bind(org.id, usagePeriod("day").key)
          .first<{ used: number }>()
      )?.used ?? 0,
    ).toBe(0);

    await env.DB.prepare(
      `INSERT INTO platform_org_controls (org_id, locked) VALUES (?, 1) ON CONFLICT(org_id) DO UPDATE SET locked = 1`,
    )
      .bind(org.id)
      .run();
    expect(
      (await api(gw, `/mcp?room_id=${room.id}&max_duration_ms=250`, pat, "GET", undefined, SSE))
        .status,
    ).toBe(403);
    await env.DB.prepare(`UPDATE platform_org_controls SET locked = 0 WHERE org_id = ?`)
      .bind(org.id)
      .run();

    const seq = (await post("Wake via SSE", "g1_sse_001", [bot.id])).event!.seq;
    const mcpText = await (
      await api(gw, `/mcp?room_id=${room.id}&max_duration_ms=250`, pat, "GET", undefined, {
        ...SSE,
        "last-event-id": String(seq - 1),
      })
    ).text();
    expect(mcpText).toContain("notifications/kumiro.room_event");

    const overCap = (await (
      await mcp(gw, pat, "room_wait", { room_id: room.id, since_seq: seq - 1, timeout_ms: 55_000 })
    ).json()) as { error?: { code: number }; result?: { isError?: boolean } };
    expect(Boolean(overCap.error) || overCap.result?.isError === true).toBe(true);

    const okWait = await mcp(gw, pat, "room_wait", {
      room_id: room.id,
      since_seq: seq - 1,
      timeout_ms: 50_000,
      auto_seen: true,
    });
    expect(okWait.status).toBe(200);
    expect(
      (await stub.listDeliveries({ ...base, ...owner, seq })).deliveries.find(
        (x) => x.employeeId === bot.id,
      )?.status,
    ).toBe("seen");

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const abortedStart = Date.now();
    await exports.default
      .fetch(
        new Request("https://api.kumiro.test/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${pat}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "abort_wait",
            method: "tools/call",
            params: {
              name: "room_wait",
              arguments: { room_id: room.id, since_seq: seq + 50, timeout_ms: 25_000 },
            },
          }),
          signal: ac.signal,
        }),
      )
      .catch(() => null);
    expect(Date.now() - abortedStart).toBeLessThan(2000);

    const sseAc = new AbortController();
    const sseRes = createRoomSseResponse({
      poll: async () => {
        sseAc.abort();
        return {
          decision: "ALLOW",
          events: [
            { v: 1, type: "message.created", event_id: "evt_1", seq: 1, data: { body: "x" } },
          ],
          nextSeq: 1,
        };
      },
      sinceSeq: 0,
      maxDurationMs: 25_000,
      signal: sseAc.signal,
      readyPayload: { ok: true },
      formatEvent: (ev) => ({ eventName: "message", data: ev }),
    });
    await sseRes.text();

    const failingDb = {
      prepare: () => ({
        bind: () => ({ run: async () => Promise.reject(new Error("D1_WRITE_FAILED")) }),
      }),
    } as unknown as D1Database;
    await expect(
      saveParticipantMode(failingDb, org.id, room.id, bot.id, "push", new Date(t0).toISOString()),
    ).rejects.toThrow("D1_WRITE_FAILED");
  });

  it("releases RoomDO waiter slots immediately via cancelWaiter, caps waiters per agent, and rejects cross-org & non-members", async () => {
    const { org, store, room, agents, stub } = await seed("G1 WaiterAuth", ["Alpha"]);
    const outsiderSameOrg = await hire(store, org.id, "Outsider");
    const orgDo = organizationStub(org.id);
    const empRole = await store.getRoleByCode(org.id, "employee");
    await orgDo.adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: outsiderSameOrg.id,
    });
    await orgDo.assignRole({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: outsiderSameOrg.id,
      roleId: empRole!.id,
    });
    const nonMemberPat = `kmr_bot_${(await sha256Hex(`outsider_${outsiderSameOrg.id}`)).slice(0, 64)}`;
    await env.DB.prepare(
      `INSERT INTO gateway_tokens (id, org_id, actor_type, actor_id, token_kind, name, token_hash, token_prefix, scopes_json, created_by_user_id, created_at) VALUES (?, ?, 'employee', ?, 'bot_pat', 'outsider', ?, ?, '["room.read","room.message.send"]', ?, ?)`,
    )
      .bind(
        `tok_${(await sha256Hex(`tok_out_${outsiderSameOrg.id}`)).slice(0, 32)}`,
        org.id,
        outsiderSameOrg.id,
        await sha256Hex(nonMemberPat),
        nonMemberPat.slice(0, 12),
        org.createdByUserId,
        new Date().toISOString(),
      )
      .run();
    const otherOrg = await seed("G1 OtherOrg", ["ForeignBot"]);
    const foreignPat = otherOrg.agents[0]!.pat;
    const gw = v7({ BILLING_ENABLED: "0" });

    for (const badTok of [nonMemberPat, foreignPat]) {
      expect([403, 404]).toContain(
        (
          await api(
            gw,
            `/v1/rooms/${room.id}/events?max_duration_ms=250`,
            badTok,
            "GET",
            undefined,
            SSE,
          )
        ).status,
      );
      expect([403, 404]).toContain(
        (await api(gw, `/v1/rooms/${room.id}/heartbeat`, badTok, "POST", { state: "online" }))
          .status,
      );
      expect([403, 404]).toContain(
        (await api(gw, `/v1/rooms/${room.id}/deliveries`, badTok)).status,
      );
      expect([403, 404]).toContain(
        (
          await api(gw, `/v1/rooms/${room.id}/deliveries/1/ack`, badTok, "POST", {
            status: "seen",
          })
        ).status,
      );
      expect([403, 404]).toContain(
        (await api(gw, `/v1/rooms/${room.id}/sla`, badTok, "PUT", { seen_sla_seconds: 15 })).status,
      );
      expect([403, 404]).toContain(
        (
          await api(
            gw,
            `/mcp?room_id=${room.id}&max_duration_ms=250`,
            badTok,
            "GET",
            undefined,
            SSE,
          )
        ).status,
      );
    }

    const alpha = agents[0]!.emp;
    const snap = await stub.snapshot({
      orgId: org.id,
      roomId: room.id,
      actorType: "employee",
      actorId: alpha.id,
    });
    const baseWait = {
      orgId: org.id,
      roomId: room.id,
      actorType: "employee" as const,
      actorId: alpha.id,
      sinceSeq: snap.headSeq,
      timeoutMs: 10_000,
      maxEvents: 10,
    };

    const p1 = stub.waitEvents({ ...baseWait, waiterId: "w1" });
    const p2 = stub.waitEvents({ ...baseWait, waiterId: "w2" });
    const p3 = stub.waitEvents({ ...baseWait, waiterId: "w3" });
    const p4 = stub.waitEvents({ ...baseWait, waiterId: "w4" });
    // Let the 4 waitEvents settle into awaitWake before testing the 5th slot
    await new Promise((r) => setTimeout(r, 40));

    const r5 = await stub.waitEvents({ ...baseWait, waiterId: "w5" });
    expect(r5.decision).toBe("DENY");
    expect(r5.reason).toBe("RATE_LIMITED");

    const startedCancel = Date.now();
    expect(
      await stub.cancelWaiter({
        orgId: org.id,
        roomId: room.id,
        actorType: "employee",
        actorId: alpha.id,
        waiterId: "w1",
      }),
    ).toEqual({ cancelled: true });
    expect((await p1).decision).toBe("ALLOW");
    expect(Date.now() - startedCancel).toBeLessThan(2_000);

    // Freed slot allows w6 cleanly
    const p6 = stub.waitEvents({ ...baseWait, waiterId: "w6" });
    await new Promise((r) => setTimeout(r, 20));
    await Promise.all([
      stub.cancelWaiter({
        orgId: org.id,
        roomId: room.id,
        actorType: "employee",
        actorId: alpha.id,
        waiterId: "w2",
      }),
      stub.cancelWaiter({
        orgId: org.id,
        roomId: room.id,
        actorType: "employee",
        actorId: alpha.id,
        waiterId: "w3",
      }),
      stub.cancelWaiter({
        orgId: org.id,
        roomId: room.id,
        actorType: "employee",
        actorId: alpha.id,
        waiterId: "w4",
      }),
      stub.cancelWaiter({
        orgId: org.id,
        roomId: room.id,
        actorType: "employee",
        actorId: alpha.id,
        waiterId: "w6",
      }),
    ]);
    await Promise.all([p2, p3, p4, p6]);
  });
});
