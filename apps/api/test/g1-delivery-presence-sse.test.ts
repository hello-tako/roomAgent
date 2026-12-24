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

describe("B1 room mention routing", () => {
  async function fixture() {
    const s = await seed("placeholder-routing", [
      "placeholder Runner",
      "placeholder Push",
      "placeholder Stream",
    ]);
    const [runner, push, stream] = s.agents.map((a) => a.emp.id) as [string, string, string];
    await env.DB.prepare(
      `INSERT INTO hosted_agent_runners (id,org_id,employee_id,provider,model,api_key_enc,api_key_hint,system_prompt,max_tokens,monthly_budget_cents,status,created_by_user_id,created_at,updated_at)
      VALUES (?,?,?,'openai','placeholder-model','placeholder-value','placeholder-hint','',500,1000,'active',?,datetime('now'),datetime('now'))`,
    )
      .bind(crypto.randomUUID(), s.org.id, runner, s.owner.actorId)
      .run();
    await env.DB.prepare(
      `INSERT INTO agent_push_targets (id,org_id,employee_id,kind,url,signing_secret,status,created_by_user_id,created_at,updated_at)
      VALUES (?,?,?,'webhook','https://placeholder-agent.test','placeholder-value','active',?,datetime('now'),datetime('now'))`,
    )
      .bind(crypto.randomUUID(), s.org.id, push, s.owner.actorId)
      .run();
    const jobs: string[] = [],
      streams: string[] = [];
    // Observe the room's own bindings. Replacing the HTTP worker's queue misses DO sends.
    await runInDurableObject(s.stub, (room) => {
      const original = room["env"];
      Object.defineProperty(room, "env", {
        configurable: true,
        value: Object.create(original, {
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
                  original.AGENT.getByName(name).snapshot(input),
                pushStreamEvent: async (frame: { type: string; employeeId: string }) => {
                  if (frame.type === "room.message") streams.push(frame.employeeId);
                },
              }),
            },
          },
        }),
      });
    });
    const recipients = async (seq: number) =>
      (await s.stub.listDeliveries({ ...s.owner, ...s.base, seq })).deliveries
        .map((d) => d.employeeId)
        .sort();
    return { ...s, runner, push, stream, jobs, streams, recipients };
  }

  it.each(["console", "REST human", "REST employee"])(
    "%s queues only the addressed runner and excludes other agent streams",
    async (route) => {
      const s = await fixture();
      const consolePost = route === "console";
      const path = `${consolePost ? `/orgs/${s.org.id}` : "/v1"}/rooms/${s.room.id}/messages`;
      let gateway = s.agents[2]!.pat;
      if (route === "REST human") {
        gateway = `kmr_at_${await sha256Hex(`placeholder-${s.org.id}`)}`;
        await env.DB.prepare(
          `INSERT INTO gateway_tokens (id,org_id,actor_type,actor_id,token_kind,name,token_hash,token_prefix,scopes_json,created_by_user_id,created_at)
          VALUES (?,?,'human',?,'oauth_access','placeholder-human',?,?,'["room.message.send"]',?,datetime('now'))`,
        )
          .bind(
            crypto.randomUUID(),
            s.org.id,
            s.owner.actorId,
            await sha256Hex(gateway),
            gateway.slice(0, 12),
            s.owner.actorId,
          )
          .run();
      }
      const response = await api(
        v7(),
        path,
        consolePost ? s.tok : gateway,
        "POST",
        consolePost
          ? { body: "@PLACEHOLDER-runner, placeholder-text" }
          : { text: "(@placeholder RUNNER) `@placeholder-push`" },
        { "x-idempotency-key": "placeholder-route" },
      );
      expect(response.status).toBe(201);
      const result = await response.json<{ event?: { seq: number }; seq: number }>();
      const seq = result.event?.seq ?? result.seq;
      expect.soft(s.jobs).toEqual([`v7_hosted_runner:${s.runner}`]);
      expect.soft(s.streams).toEqual([s.runner]);
      expect.soft(await s.recipients(seq)).toEqual([s.runner]);
      const message = (await s.stub.history({ ...s.owner, ...s.base })).events.find(
        (e) => e.seq === seq,
      );
      expect(message?.data.mentions_json).toBe(JSON.stringify([s.runner]));
    },
  );

  it("never widens unknown, cross-organization, muted or reserved addresses", async () => {
    const s = await fixture();
    const other = await createStudio("placeholder-other");
    const outsider = await hire(other.store, other.org.id, "placeholder-away");
    await s.stub.applyControl({
      ...s.owner,
      ...s.base,
      action: "mute_agent",
      employeeId: s.runner,
    });
    for (const body of [
      "@placeholder-away",
      `@${outsider.id}`,
      "@all",
      "@HERE",
      "@placeholder-runner",
    ]) {
      const result = await s.stub.postMessage({
        ...s.owner,
        ...s.base,
        body,
        idempotencyKey: crypto.randomUUID(),
      });
      expect(result.decision).toBe("ALLOW");
      expect.soft(await s.recipients(result.event!.seq)).toEqual([]);
    }
    expect.soft(s.jobs).toEqual([]);
    expect(s.streams).toEqual([]);
  });

  it("keeps a missed explicit mention from escalating to a paid runner", async () => {
    const s = await fixture();
    await s.stub.configureSla({ ...s.owner, ...s.base, autoReassign: true, seenSlaSeconds: 15 });
    for (const [actorId, deliveryMode] of [
      [s.stream, "stream"],
      [s.runner, "hosted_runner"],
    ] as const) {
      await s.stub.heartbeat({
        ...s.base,
        actorType: "employee",
        actorId,
        deliveryMode,
        state: "online",
      });
    }
    await s.stub.postMessage({
      ...s.base,
      ...s.owner,
      body: "@placeholder-stream",
      idempotencyKey: "placeholder-sla",
    });
    expect(await s.stub.checkDeliverySla({ ...s.base, nowMs: Date.now() + 20_000 })).toEqual({
      breached: 1,
      reassigned: 0,
    });
    expect(s.jobs).toEqual([]);
    expect(s.streams).toEqual([s.stream]);
  });

  it("suppresses agent streams when the published turn pauses the room", async () => {
    const s = await fixture();
    const { event } = await s.stub.postMessage({
      ...s.owner,
      ...s.base,
      body: "@placeholder-unknown",
      idempotencyKey: "placeholder-paused",
    });
    await runInDurableObject(s.stub, async (room) => {
      await room["pushRoomMessageToMembers"](
        s.org.id,
        s.room.id,
        "employee",
        s.stream,
        { ...event!, data: { body: "@placeholder-runner", agent_turn_paused: true } },
        [s.runner],
      );
    });
    expect(s.streams).toEqual([]);
  });

  it("preserves ordinary human fanout and idempotency", async () => {
    const s = await fixture();
    const input = {
      ...s.owner,
      ...s.base,
      body: "placeholder-chat",
      idempotencyKey: "placeholder-duplicate",
    };
    const first = await s.stub.postMessage(input);
    expect((await s.stub.postMessage(input)).duplicate).toBe(true);
    const all = [s.runner, s.push, s.stream].sort();
    expect(await s.recipients(first.event!.seq)).toEqual(all);
    expect(s.streams.sort()).toEqual(all);
    expect(s.jobs.sort()).toEqual([`v7_hosted_runner:${s.runner}`, `v7_push_delivery:${s.push}`]);
  });

  it("merges MCP aliases with validated explicit IDs and ignores code and email", async () => {
    const s = await fixture();
    const response = await mcp(v7(), s.agents[2]!.pat, "room_say", {
      room_id: s.room.id,
      text: "@placeholder-Runner placeholder@placeholder-push.test ```\n@placeholder Push\n```",
      mentions: ["placeholder-Runner", `emp_${"0".repeat(32)}`],
      idempotency_key: "placeholder-mcp",
    });
    const result = await response.json<{ result: { structuredContent: { mentions: string[] } } }>();
    expect.soft(result.result.structuredContent.mentions).toEqual([s.runner]);
    expect.soft(s.jobs).toEqual([`v7_hosted_runner:${s.runner}`]);
    expect(s.streams).toEqual([s.runner]);
  });

  it("respects external trigger opt-in and ignores the decorated sender", async () => {
    const s = await fixture();
    const input = {
      ...s.base,
      bridgeId: "placeholder-bridge",
      employeeId: s.stream,
      platform: "discord" as const,
      externalSender: "@placeholder-push",
      body: "[discord/@placeholder-push]: @placeholder-RUNNER",
    };
    for (const allowAgentTrigger of [false, true]) {
      const result = await s.stub.postExternalBridgeMessage({
        ...input,
        allowAgentTrigger,
        idempotencyKey: crypto.randomUUID(),
      });
      expect
        .soft(await s.recipients(result.event!.seq))
        .toEqual(allowAgentTrigger ? [s.runner] : []);
    }
    expect.soft(s.jobs).toEqual([`v7_hosted_runner:${s.runner}`]);
    expect(s.streams).toEqual([s.runner]);
  });
});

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

  it("enforces strict receipts, idempotent terminal replay, addressee-only ack & presence decay", async () => {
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
    expect((await api(gw, ackUrl, patA, "POST", { status: "done" })).status).toBe(200);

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

  it("allows five concurrent waits from one agent with V7 off", async () => {
    const { stub, base, agents } = await seed("placeholder-v6-wait", ["placeholder-agent"]);
    const actor = { ...base, actorType: "employee" as const, actorId: agents[0]!.emp.id };
    const { headSeq } = await stub.snapshot(actor);
    await runInDurableObject(stub, async (inst) => {
      const bindings = (inst as unknown as { env: { V7_GATEWAY_ENABLED?: string } }).env;
      const previous = bindings.V7_GATEWAY_ENABLED;
      bindings.V7_GATEWAY_ENABLED = "0";
      try {
        const waits = await Promise.all(
          Array.from({ length: 5 }, (_, i) =>
            inst.waitEvents({
              ...actor,
              sinceSeq: headSeq,
              timeoutMs: 500,
              maxEvents: 10,
              waiterId: `placeholder-v6-${i}`,
            }),
          ),
        );
        expect(waits.map((w) => w.decision)).toEqual(Array(5).fill("ALLOW"));
      } finally {
        bindings.V7_GATEWAY_ENABLED = previous;
      }
    });
  });

  it("returns immediately when cancellation precedes waiter registration", async () => {
    const { stub, base, agents } = await seed("placeholder-early-wait", ["placeholder-agent"]);
    const actor = { ...base, actorType: "employee" as const, actorId: agents[0]!.emp.id };
    const { headSeq } = await stub.snapshot(actor);
    const request = { ...actor, waiterId: "placeholder-early" };
    await stub.cancelWaiter(request);
    const start = Date.now();
    const result = await stub.waitEvents({
      ...request,
      sinceSeq: headSeq,
      timeoutMs: 4000,
      maxEvents: 10,
    });
    expect(result).toMatchObject({ decision: "ALLOW", events: [], nextSeq: headSeq });
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("bounds early cancellations per room and keeps the most recently refreshed IDs", async () => {
    const { stub, base, agents } = await seed("placeholder-burst", ["placeholder-agent"]);
    const actor = { ...base, actorType: "employee" as const, actorId: agents[0]!.emp.id };
    await runInDurableObject(stub, async (inst) => {
      const cancel = (waiterId: string) => inst.cancelWaiter({ ...actor, waiterId });
      const cache = inst["cancelledWaiters"];
      for (let i = 0; i < 256; i++) await cancel(`placeholder-${i}`);
      expect(cache.size).toBe(256);
      await cancel("placeholder-0");
      await cancel("placeholder-256");
      await cancel("placeholder-".repeat(256));
      expect(cache.size).toBe(256);
      const prefix = `employee:${actor.actorId}:placeholder-`;
      expect(cache.has(`${prefix}0`)).toBe(true);
      expect(cache.has(`${prefix}1`)).toBe(false);
      expect(cache.has(`${prefix}2`)).toBe(true);
      expect(cache.has(`${prefix}256`)).toBe(true);
    });
  });

  it("scopes early cancellation to the actor and expires it after 60 seconds", async () => {
    const { stub, base, agents } = await seed("placeholder-ttl", [
      "placeholder-a",
      "placeholder-b",
    ]);
    const actor = { ...base, actorType: "employee" as const, actorId: agents[0]!.emp.id };
    const { headSeq } = await stub.snapshot(actor);
    const request = { ...actor, waiterId: "placeholder-shared" };
    await runInDurableObject(stub, async (inst) => {
      const realNow = Date.now.bind(Date);
      const now = realNow();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        await inst.cancelWaiter(request);
        const wait = { ...request, sinceSeq: headSeq, timeoutMs: 200, maxEvents: 10 };
        clock.mockReturnValue(now + 59_000);
        const start = realNow();
        const other = await inst.waitEvents({ ...wait, actorId: agents[1]!.emp.id });
        expect(other.decision).toBe("ALLOW");
        expect(realNow() - start).toBeGreaterThanOrEqual(190);
        const beforeExpiry = realNow();
        await inst.waitEvents({ ...wait, timeoutMs: 4000 });
        expect(realNow() - beforeExpiry).toBeLessThan(1000);
        clock.mockReturnValue(now + 61_000);
        const afterExpiry = realNow();
        const expired = await inst.waitEvents(wait);
        expect(expired.decision).toBe("ALLOW");
        expect(realNow() - afterExpiry).toBeGreaterThanOrEqual(190);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("logs a structured warning without raw errors when SSE cancellation fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const ac = new AbortController();
      const response = createRoomSseResponse({
        poll: async () => {
          ac.abort();
          return { decision: "ALLOW", events: [], nextSeq: 0 };
        },
        onCancelWaiter: async () => {
          throw new Error("placeholder-private-detail");
        },
        sinceSeq: 0,
        maxDurationMs: 250,
        signal: ac.signal,
        readyPayload: {},
        formatEvent: (ev) => ({ eventName: ev.type, data: ev }),
      });
      await response.text();
      expect(warn).toHaveBeenCalledTimes(1);
      const line = warn.mock.calls[0]![0];
      expect(JSON.parse(line)).toEqual({
        level: "warn",
        event: "room.cancel_waiter_failed",
        source: "sse",
        waiter_id: expect.any(String),
      });
      expect(line).not.toContain("placeholder-private-detail");
    } finally {
      warn.mockRestore();
    }
  });

  it("returns 404 across organizations and 403 for same-org non-members", async () => {
    const { org, store, room } = await seed("G1 WaiterAuth", ["Alpha"]);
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

    for (const [token, expected] of [
      [nonMemberPat, 403],
      [foreignPat, 404],
    ] as const) {
      const path = `/v1/rooms/${room.id}`;
      const events = await api(
        gw,
        `${path}/events?max_duration_ms=250`,
        token,
        "GET",
        undefined,
        SSE,
      );
      expect(events.status).toBe(expected);
      expect((await api(gw, `${path}/presence`, token)).status).toBe(expected);
      expect((await api(gw, `${path}/deliveries`, token)).status).toBe(expected);
      const ack = await api(gw, `${path}/deliveries/1/ack`, token, "POST", { status: "seen" });
      expect(ack.status).toBe(expected);
      const heartbeat = await api(gw, `${path}/heartbeat`, token, "POST", { state: "online" });
      expect(heartbeat.status).toBe(expected);
      const sla = await api(gw, `${path}/sla`, token, "PUT", { seen_sla_seconds: 15 });
      expect(sla.status).toBe(expected);
      const stream = await api(
        gw,
        `/mcp?room_id=${room.id}&max_duration_ms=250`,
        token,
        "GET",
        undefined,
        SSE,
      );
      expect(stream.status).toBe(expected);
    }
  });

  it("caps V7 waits at four per agent and releases slots on cancellation", async () => {
    const { base, agents, stub } = await seed("placeholder-v7-wait", ["placeholder-agent"]);
    const actor = { ...base, actorType: "employee" as const, actorId: agents[0]!.emp.id };
    const { headSeq } = await stub.snapshot(actor);
    const wait = (waiterId: string) =>
      stub.waitEvents({ ...actor, sinceSeq: headSeq, timeoutMs: 10_000, maxEvents: 10, waiterId });
    const cancel = (waiterId: string) => stub.cancelWaiter({ ...actor, waiterId });
    const ids = Array.from({ length: 4 }, (_, i) => `placeholder-active-${i}`);
    const pending = ids.map(wait);
    const expectFull = () =>
      vi.waitFor(async () => {
        const size = await runInDurableObject(stub, (inst) => inst["waiters"].size);
        expect(size).toBe(4);
      });
    await expectFull();
    expect(await wait("placeholder-over-limit")).toMatchObject({
      decision: "DENY",
      reason: "RATE_LIMITED",
    });
    const startedCancel = Date.now();
    expect(await cancel(ids[0]!)).toEqual({ cancelled: true });
    expect((await pending[0]!).decision).toBe("ALLOW");
    expect(Date.now() - startedCancel).toBeLessThan(2000);

    ids[0] = "placeholder-replacement";
    pending[0] = wait(ids[0]);
    await expectFull();
    await Promise.all(ids.map(cancel));
    const results = await Promise.all(pending);
    expect(results.map((w) => w.decision)).toEqual(Array(4).fill("ALLOW"));
  });

  it("accepts idempotent replay of a terminal delivery acknowledgement", async () => {
    const { owner, agents, stub, post, base } = await seed("G1 terminal ack replay", ["AckBot"]);
    const bot = agents[0]!.emp;
    const message = await post("Terminal ack replay", "g1_terminal_ack_001", bot.id);
    expect(message.decision).toBe("ALLOW");
    const actor = {
      ...base,
      actorType: "employee" as const,
      actorId: bot.id,
      seq: message.event!.seq,
      status: "done" as const,
    };
    const result = await runInDurableObject(stub, async (inst) => {
      const instance = inst as unknown as {
        env: { V7_GATEWAY_ENABLED?: string };
        ackDelivery: (input: typeof actor) => Promise<{ decision: string; status: string }>;
      };
      const previous = instance.env.V7_GATEWAY_ENABLED;
      instance.env.V7_GATEWAY_ENABLED = "1";
      try {
        return [await instance.ackDelivery(actor), await instance.ackDelivery(actor)];
      } finally {
        instance.env.V7_GATEWAY_ENABLED = previous;
      }
    });
    expect(result).toEqual([
      expect.objectContaining({ decision: "ALLOW", status: "done" }),
      expect.objectContaining({ decision: "ALLOW", status: "done" }),
    ]);
    expect(
      (await stub.listDeliveries({ ...base, ...owner, seq: message.event!.seq })).deliveries.find(
        (delivery) => delivery.employeeId === bot.id,
      )?.status,
    ).toBe("done");
  });
});
