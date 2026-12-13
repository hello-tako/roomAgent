import { sha256Hex } from "@ai-company/domain";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { usagePeriod } from "../src/entitlements";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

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

const mcp = (e: Env, pat: string, name: string, args: Record<string, unknown>) =>
  api(
    e,
    "/mcp",
    pat,
    "POST",
    { jsonrpc: "2.0", id: name, method: "tools/call", params: { name, arguments: args } },
    { accept: "application/json, text/event-stream" },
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
  const post = (body: string, idempotencyKey: string, empId: string) =>
    stub.postMessage({
      ...owner,
      roomId: room.id,
      body,
      idempotencyKey,
      mentionsJson: JSON.stringify([empId]),
    });
  return { org, store, owner, room, tok, agents, stub, post, base };
}

describe("G1: Delivery receipts, presence heartbeat, 30s seen SLA, room_wait 55s & SSE", () => {
  it("gates G1 REST, GET /mcp, and room_ack behind V7_GATEWAY_ENABLED", async () => {
    const { room } = await seed("G1 Gate", []);
    const off = v7({ V7_GATEWAY_ENABLED: "0" });
    expect((await api(off, `/v1/rooms/${room.id}/deliveries`, "")).status).toBe(404);
    expect((await api(off, "/mcp", "", "GET", undefined, SSE)).status).toBe(405);
    const list = await api(
      off,
      "/mcp",
      "",
      "POST",
      { jsonrpc: "2.0", id: "list", method: "tools/list", params: {} },
      { accept: "application/json, text/event-stream" },
    );
    const listText = await list.text();
    expect(listText).toContain("room_say");
    expect(listText).not.toContain("room_ack");
    expect(listText).not.toContain("room_heartbeat");
  });

  it("tracks delivery lifecycle, rejects backward ack, broadcasts WS, decays presence", async () => {
    const { org, owner, room, tok, agents, stub, post, base } = await seed("G1 Life", ["Alpha"]);
    const { emp: a, pat: patA } = agents[0]!;
    const gw = v7({ BILLING_ENABLED: "0" });
    const ws = await exports.default.fetch(
      `https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/socket`,
      { headers: { upgrade: "WebSocket" } },
    );
    expect(ws.status).toBe(101);
    const sock = ws.webSocket!;
    sock.accept();
    const frames: Array<{ type: string; data?: Record<string, unknown> }> = [];
    sock.addEventListener("message", (ev) =>
      frames.push(JSON.parse(String(ev.data)) as { type: string }),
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
      delivery_mode: "stream",
    });
    expect(hb.status).toBe(200);
    expect(await hb.json()).toMatchObject({ state: "overloaded", active_work_count: 2 });

    const seq = (await post("Hi @Alpha", "g1_msg_001", a.id)).event!.seq;
    await vi.waitFor(() =>
      expect(
        frames.some((f) => f.type === "delivery.updated" && f.data?.status === "delivered"),
      ).toBe(true),
    );
    const ackUrl = `/v1/rooms/${room.id}/deliveries/${seq}/ack`;
    expect((await api(gw, ackUrl, patA, "POST", { status: "seen" })).status).toBe(200);
    expect(
      (await mcp(gw, patA, "room_ack", { room_id: room.id, seq, status: "working", detail: "Ok" }))
        .status,
    ).toBe(200);
    expect((await api(gw, ackUrl, patA, "POST", { status: "seen" })).status).toBe(409);
    expect((await api(gw, ackUrl, patA, "POST", { status: "done" })).status).toBe(200);

    const dRes = (await (
      await api(gw, `/v1/rooms/${room.id}/deliveries?seq=${seq}`, tok)
    ).json()) as { deliveries: Array<Record<string, unknown>> };
    expect(dRes.deliveries[0]).toMatchObject({ employee_id: a.id, status: "done", detail: "Ok" });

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

  it("enforces SLA admin RBAC and fires 30s SLA breach with fallback reassignment", async () => {
    const { owner, room, tok, agents, stub, post, base } = await seed("G1 SLA", ["Slow", "Fast"]);
    const [slow, fast] = [agents[0]!.emp, agents[1]!.emp];
    const slaUrl = `/v1/rooms/${room.id}/sla`;
    expect((await api(v7(), slaUrl, agents[0]!.pat, "PUT", { seen_sla_seconds: 10 })).status).toBe(
      403,
    );
    expect(
      (await api(v7(), slaUrl, tok, "PUT", { seen_sla_seconds: 15, auto_reassign: true })).status,
    ).toBe(200);
    await stub.heartbeat({ ...base, actorType: "employee", actorId: fast.id, state: "online" });
    const seq = (await post("Ping @Slow", "g1_sla_001", slow.id)).event!.seq;
    expect(await stub.checkDeliverySla({ ...base, nowMs: Date.now() + 20_000 })).toEqual({
      breached: 1,
      reassigned: 1,
    });
    const d = (await stub.listDeliveries({ ...base, ...owner, seq })).deliveries;
    expect(d.find((x) => x.employeeId === slow.id)?.reassignedTo).toBe(fast.id);
    expect(d.find((x) => x.employeeId === fast.id)?.status).toBe("delivered");
    expect(
      (await stub.history({ ...base, ...owner, limit: 10 })).events.some(
        (ev) => ev.type === "delivery.sla_breached",
      ),
    ).toBe(true);
  });

  it("supports room_wait 55s/auto_seen quota exemption, membership check on GET /mcp, SSE", async () => {
    const { org, store, owner, room, agents, stub, post, base } = await seed("G1 SSE", ["SSEBot"]);
    const { emp: bot, pat } = agents[0]!;
    const gw = v7({ BILLING_ENABLED: "1" });
    const other = await store.createRoom(org.id, { name: "Secret", departmentId: null });
    expect(
      (await api(gw, `/mcp?room_id=${other.id}&max_duration_ms=250`, pat, "GET", undefined, SSE))
        .status,
    ).toBe(403);
    expect(
      (
        await mcp(gw, pat, "room_heartbeat", {
          room_id: room.id,
          state: "online",
          delivery_mode: "stream",
        })
      ).status,
    ).toBe(200);
    const qSql = `SELECT used FROM billing_usage WHERE org_id = ? AND metric = 'tool_calls' AND period_key = ?`;
    expect(
      (await env.DB.prepare(qSql).bind(org.id, usagePeriod("day").key).first<{ used: number }>())
        ?.used ?? 0,
    ).toBe(0);

    const seq = (await post("Wake via SSE", "g1_sse_001", bot.id)).event!.seq;
    const restText = await (
      await api(gw, `/v1/rooms/${room.id}/events?since_seq=${seq - 1}&max_duration_ms=250`, pat)
    ).text();
    expect(restText).toContain("event: ready");
    expect(restText).toContain("Wake via SSE");
    const mcpH = { ...SSE, "last-event-id": String(seq - 1) };
    const mcpText = await (
      await api(gw, `/mcp?room_id=${room.id}&max_duration_ms=250`, pat, "GET", undefined, mcpH)
    ).text();
    expect(mcpText).toContain("notifications/kumiro.room_event");
    expect(mcpText).toContain("Wake via SSE");

    expect(
      (
        await mcp(gw, pat, "room_wait", {
          room_id: room.id,
          since_seq: seq - 1,
          timeout_ms: 55_000,
          auto_seen: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (await stub.listDeliveries({ ...base, ...owner, seq })).deliveries.find(
        (x) => x.employeeId === bot.id,
      )?.status,
    ).toBe("seen");
  });
});
