import test from "node:test";
import assert from "node:assert/strict";
import { collect, p95, series } from "./g7-staging.mjs";

const id = (kind, n) => `${kind}_${n.toString(16).padStart(32, "0")}`;
const human = id("usr", 1),
  approver = id("usr", 2),
  org = id("org", 1),
  room = id("room", 1);
const agents = {
  push: id("emp", 1),
  stream: id("emp", 2),
  hosted_runner: id("emp", 3),
  bridge: id("emp", 4),
};
const connector = id("emp", 5),
  run = "placeholder-run",
  marker = `G7-${run}`;
const env = {
  G7_OBSERVE: "staging",
  G7_API_URL: "https://api-staging.kumiro.dev",
  G7_ORG_ID: org,
  G7_ROOM_ID: room,
  G7_HUMAN_TOKEN: "placeholder-human",
  G7_PAT: "placeholder-pat",
  G7_OAUTH_TOKEN: "placeholder-oauth",
  G7_MCP_TOKEN: "placeholder-mcp",
  G7_RUN: run,
  G7_SCREENWRITING_ID: id("art", 1),
  G7_DESIGN_ID: id("art", 2),
  G7_CONTENT_ID: id("art", 3),
  G7_PUSH_ID: agents.push,
  G7_STREAM_ID: agents.stream,
  G7_HOSTED_RUNNER_ID: agents.hosted_runner,
  G7_BRIDGE_ID: agents.bridge,
};
const at = (ms) => new Date(1800000000000 + ms).toISOString();
const message = (seq, data) => ({
  v: 1,
  type: "message.created",
  seq,
  event_id: id("evt", seq),
  data,
});
const trigger = (n) =>
  message(n * 10, {
    at: at(n * 30000),
    actor_id: human,
    actor_type: "human",
    body: `G7 ${run} ${n} ${Object.values(agents)
      .map((x) => `@${x}`)
      .join(" ")}`,
  });
const receipt = (n, employee_id, ms, status = "seen") => ({
  v: 1,
  type: "delivery.updated",
  seq: n * 10 + 1,
  event_id: id("evt", 10000 + n),
  data: {
    target_seq: n * 10,
    target_event_id: id("evt", n * 10),
    employee_id,
    status,
    at: at(n * 30000 + ms),
  },
});

function populate(
  send,
  latency = (mode, n) => (n === 20 ? 22000 : mode === "bridge" ? 14999 : 9999),
  first = 1,
  last = 50,
) {
  for (let n = first; n <= last; n++) {
    send(trigger(n));
    let offset = 0;
    for (const [mode, emp] of Object.entries(agents)) {
      const ms = latency(mode, n);
      send(receipt(n, emp, 0, "delivered"));
      send(receipt(n, emp, ms));
      send(receipt(n, emp, ms + 1, "working"));
      send(
        message(n * 10 + ++offset, {
          actor_type: "employee",
          actor_id: emp,
          body: "placeholder-reply",
          at: at(n * 30000 + ms + 100),
          ...(mode === "hosted_runner"
            ? { idempotency_key: `hrun_${n * 10}_${emp.slice(-16)}` }
            : {}),
          ...(mode === "bridge"
            ? { idempotency_key: `brg_${n * 10}_${emp.slice(-12)}` }
            : { reply_to_seq: n * 10 }),
        }),
      );
      send(receipt(n, emp, ms + 120, "done"));
    }
  }
}

function fixtures() {
  const platforms = ["telegram", "slack", "discord"];
  const bridges = platforms.map((platform, i) => ({
    id: `placeholder-${i}`,
    room_id: room,
    platform,
    employee_id: connector,
    status: "active",
  }));
  const events = [agents.stream, connector, agents.push].map((actor_id, i) =>
    message(i + 1, { actor_type: "employee", actor_id, body: marker }),
  );
  for (const b of bridges)
    events.push(
      message(events.length + 1, {
        actor_type: "external_chat",
        platform: b.platform,
        bridge_employee_id: b.employee_id,
        bridge_id: b.id,
        body: `[${b.platform}/placeholder]: ${marker}`,
      }),
    );
  const task = {
    task_id: id("task", 1),
    title: marker,
    rank: 2,
    due_at: at(0),
    assignee_id: agents.push,
    status: "QUEUED",
    depends_on: [id("task", 2)],
    blocked_by: [id("task", 2)],
  };
  const snapshot = {
    room_id: room,
    room: { status: "active" },
    head_seq: 6,
    members: [...Object.values(agents), connector].map((employee_id) => ({ employee_id })),
    presence: Object.entries(agents).map(([delivery_mode, employee_id]) => ({
      delivery_mode,
      employee_id,
    })),
    tasks: [
      { id: task.task_id, state: task.status, assignee_id: task.assignee_id },
      { id: id("task", 2) },
    ],
  };
  const humans = [
    { user_id: human, role: "owner", status: "active" },
    { user_id: approver, role: "member", status: "active" },
  ];
  const audit = [
    { id: 2, actor_id: human, action: "board.update", subject: task.task_id },
    { id: 1, actor_id: human, action: "role.approver", subject: approver },
  ];
  const details = {};
  for (const [i, type] of ["screenwriting", "design", "content"].entries()) {
    const team = [agents.push, agents.stream];
    const version = {
      actor_id: agents.push,
      reviewed_by: agents.hosted_runner,
      approved_by: human,
      approved_role: "owner",
      contributors: [...team],
      proposal_authors: [...team],
      version: 1,
      seq: 3,
      sha256: "a".repeat(64),
      review: "PASS",
    };
    const regions = team.map((id) => ({ id, text: marker }));
    const accepted = (id) => ({ actor_id: id, region_id: id, status: "accepted", after: marker });
    details[id("art", i + 1)] = {
      id: id("art", i + 1),
      type,
      title: marker,
      seq: 3,
      canonical_version: 1,
      approved_version: 1,
      versions: [version],
      regions,
      proposals: team.map(accepted),
    };
  }
  return { snapshot, bridges, events, task, details, humans, audit };
}

const json = (data) => globalThis.Response.json(data);
const text = (value, type) => new globalThis.Response(value, { headers: { "content-type": type } });
function mock(onReady = (send) => populate(send)) {
  const data = fixtures();
  const { snapshot, bridges, events, task, details } = data;
  const api = env.G7_API_URL;
  const calls = [];
  const io = {
    ready: () => {
      io.readyCount++;
    },
    readyCount: 0,
    closed: false,
    timeoutMs: 100,
    socket(url) {
      io.url = url;
      const send = (frame) => ws.onmessage({ data: JSON.stringify(frame) });
      const ws = {
        close() {
          io.closed = true;
        },
        send(payload) {
          io.hello = JSON.parse(payload);
          send({
            v: 1,
            type: "session.ready",
            seq: 6,
            data: { actor_type: "human", user_id: human },
          });
          onReady(send, ws);
        },
      };
      Promise.resolve().then(() => ws.onopen());
      return ws;
    },
    async fetch(url, options) {
      calls.push({ url, ...options });
      const path = new URL(url).pathname;
      const auth = options.headers.authorization;
      const replacement = io.override?.(path, options);
      if (replacement) return replacement;
      if (path === `/v1/orgs/${org}/members`) return json({ members: data.humans });
      if (path === `/orgs/${org}/rooms/${room}/ops/audit`) {
        const before = Number(new URL(url).searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
        return json({ events: data.audit.filter((e) => e.id < before).slice(0, 100) });
      }
      if (path.endsWith("/snapshot")) return json(snapshot);
      if (path === "/v1/openapi.json")
        return json({
          openapi: "3.1.0",
          servers: [{ url: api }],
          paths: {
            "/v1/rooms/{roomId}/messages": {
              get: { operationId: "listRoomMessages" },
              post: { operationId: "postRoomMessage" },
            },
          },
        });
      if (path.endsWith("authorization-server"))
        return json({ issuer: api, code_challenge_methods_supported: ["S256"] });
      if (path.endsWith("protected-resource")) return json({ resource: api + "/mcp" });
      if (path === "/v1/me") {
        const pat = auth === `Bearer ${env.G7_PAT}`;
        return json({
          org_id: org,
          actor_type: "employee",
          token_kind: pat ? "bot_pat" : "oauth_access",
          actor_id: pat ? agents.push : connector,
        });
      }
      if (path.endsWith("/messages")) return json({ room_id: room, events });
      if (path === "/mcp") {
        const emp = options.headers["x-employee-id"];
        const frames = [
          { room_id: room, since_seq: 0, employee_id: emp },
          ...events.map((event) => ({
            method: "notifications/kumiro.room_event",
            params: { room_id: room, event },
          })),
        ];
        return text(
          frames.map((f) => `data: ${JSON.stringify(f)}\r\n\r\n`).join(""),
          "text/event-stream",
        );
      }
      if (path.endsWith("agent-card.json"))
        return json({
          url: `${api}/orgs/${org}/a2a`,
          protocolVersion: "1.0",
          capabilities: { pushNotifications: true },
        });
      if (path.endsWith("/chat-bridges")) return json({ bridges });
      if (path.endsWith("/budget")) return json({ budget: { monthly_budget_cents: 100 } });
      if (path.endsWith("/usage")) {
        const totals = { runs: 1, prompt_tokens: 100, completion_tokens: 30, cost_cents: 0.125 };
        return json({
          period_key: "2026-12",
          room: totals,
          agents: [{ ...totals, employee_id: agents.hosted_runner }],
        });
      }
      if (path.endsWith("/approvals"))
        return json({
          approvals: [
            {
              actor_id: agents.hosted_runner,
              action: "runner",
              status: "consumed",
              decided_by: human,
            },
          ],
        });
      if (path.endsWith("/notifications"))
        return json({ email: true, web_push: false, telegram: false });
      if (path.includes("/ops/artifacts/")) {
        const [key, , n] = path.split("/ops/artifacts/")[1].split("/");
        const artifact = details[key];
        if (!n) return json({ artifact });
        assert.equal(n, "1");
        const version = artifact.versions[0];
        return json({ ...artifact, version });
      }
      if (path.endsWith("/board")) return json({ tasks: [task] });
      if (path.endsWith("/notes"))
        return json({ notes: [{ id: "placeholder-note", body: marker }] });

      if (path.endsWith("/runner"))
        return json({ runner: { employee_id: agents.hosted_runner, status: "active" } });
      if (path.endsWith("/push-targets"))
        return json({ targets: [{ status: "active", kind: "webhook" }] });
      if (path === "/app/")
        return text(
          '<meta name="viewport" content="width=device-width"><meta name="kumiro-ui" content="v7"><div id="root"></div><script type="module"></script>',
          "text/html",
        );
      throw new Error("unexpected request");
    },
  };
  return { io, data, calls };
}

test("nearest-rank p95 sorts numerically without mutating the sample", () => {
  const a = [1000, ...Array(18).fill(9), 20];
  assert.equal(p95(a), 20);
  assert.equal(p95([...a, 3000]), 1000);
  assert.equal(a[0], 1000);
  for (const values of [[], [-1], [NaN], [Infinity], ["42"], [null]])
    assert.throws(() => p95(values), /invalid_samples/);
});

test("configuration fails before any IO, including production, lookalikes and ambiguous samples", async () => {
  const { io, calls } = mock();
  for (const changes of [
    { G7_OBSERVE: undefined },
    { G7_API_URL: "https://api.kumiro.dev" },
    { G7_API_URL: env.G7_API_URL + ".invalid" },
    { G7_ROOM_ID: "../" },
    { G7_RUN: "x" },
    { G7_PAT: env.G7_HUMAN_TOKEN },
    { G7_MCP_TOKEN: undefined },
    { G7_BRIDGE_ID: agents.stream },
    ...["0", "19", "101", "20.0", "2e1", "20 "].map((G7_SAMPLES) => ({ G7_SAMPLES })),
  ]) {
    const report = await collect({ ...env, ...changes }, io);
    assert.ok(report.error && !report.ok && report.gates.every((g) => g.status === "blocked"));
  }
  assert.equal(calls.length, 0);
  assert.equal(io.url, undefined);
});

test("sending needs the exact room and run, and stops at any failed preflight", async () => {
  const { io, calls } = mock();
  const bad = await collect({ ...env, G7_SEND: "true" }, io);
  assert.equal(bad.error, "invalid_G7_SEND");
  assert.equal(calls.length, 0);
  io.override = (path) => path.endsWith("/budget") && json({ budget: null });
  const failed = await collect({ ...env, G7_SEND: `${room}/${run}` }, io);
  assert.equal(failed.gates[1].error, "send_preflight_failed");
  assert.equal(io.url, undefined);
  assert.ok(calls.every((r) => r.method === "GET"));
});

test("active sampling keeps its cadence through timeouts and failures, never retrying a duplicate", async () => {
  for (const scenario of ["pass", "duplicate", "mixed"]) {
    let emit;
    const { io } = mock((send) => {
      emit = send;
    });
    const read = io.fetch;
    const posts = [];
    io.pause = async (ms) => assert.equal(ms, 30000);
    io.fetch = async (url, options) => {
      if (options.method !== "POST") return read(url, options);
      const n = posts.push(options);
      assert.equal(url, `${env.G7_API_URL}/orgs/${org}/rooms/${room}/messages`);
      assert.equal(options.redirect, "error");
      assert.equal(options.headers["x-idempotency-key"], `g7_${run}_${n}`);
      assert.equal(JSON.parse(options.body).body, trigger(n).data.body);
      if (scenario === "duplicate") return json({ duplicate: true });
      await Promise.resolve(); // Let the mock socket finish its session.ready callback.
      if (scenario === "mixed") {
        if (n === 2) populate(emit, undefined, 1, 1); // Late echo of a confirmed POST.
        if (n === 3) emit(receipt(2, agents.stream, 2));
      }
      populate(
        (frame) => {
          const d = frame.data;
          if (scenario === "mixed") {
            if (n === 1 || (n === 2 && d.employee_id === agents.stream)) return;
            if (n === 3 && d.status === "working" && d.employee_id === agents.push)
              d.status = "failed";
            if (n === 4 && d.actor_id === agents.bridge) return;
            if (n === 20 && d.status === "done" && d.employee_id === agents.hosted_runner) return;
          }
          emit(frame);
        },
        undefined,
        n,
        n,
      );
      return globalThis.Response.json({ event: trigger(n), duplicate: false }, { status: 201 });
    };
    io.sampleMs = 5;
    const options = { ...env, G7_SEND: `${room}/${run}` };
    if (scenario === "mixed") options.G7_SAMPLES = "20";
    const report = await collect(options, io);
    const gate = report.gates[1];
    assert.equal(gate.status, scenario === "pass" ? "pass" : "failed", gate.error);
    assert.equal(posts.length, scenario === "duplicate" ? 1 : scenario === "mixed" ? 20 : 50);
    if (scenario === "mixed") {
      const [push, stream, runner, bridge] = gate.evidence.metrics;
      assert.equal(gate.evidence.triggers[0], null);
      assert.equal(stream.outcomes[0], "timeout_trigger");
      assert.equal(stream.outcomes[1], "missing_seen");
      assert.equal(stream.seen_ms[1], null);
      assert.equal(push.outcomes[2], "failed");
      assert.equal(bridge.outcomes[3], "timeout_reply");
      assert.equal(runner.outcomes[19], "timeout_done");
      assert.equal(push.outcomes[19], "slow");
      assert.ok(gate.evidence.metrics.every((m) => m.p95_ms === null && !m.within_limit));
    }
    assert.ok(!JSON.stringify(report).includes(env.G7_HUMAN_TOKEN));
  }
});

test("all five probes run offline, partial product evidence stays blocked", async () => {
  const { io, calls } = mock();
  const report = await collect(env, io);
  const [one, two, three, four, five] = report.gates;
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.gates.map((g) => g.status),
    ["blocked", "pass", "blocked", "blocked", "blocked"],
  );
  assert.ok(
    one.evidence.discord && one.evidence.coding && one.evidence.connector && one.evidence.a2a_card,
  );
  assert.ok(three.evidence.search && four.evidence.content && five.evidence.v7_build);
  assert.deepEqual(
    two.evidence.metrics.map((m) => m.p95_ms),
    [9999, 9999, 9999, 14999],
  );
  assert.equal(two.evidence.triggers.length, 50);
  assert.ok(
    two.evidence.metrics.every((m) => m.outcomes[19] === "slow" && m.seen_ms[19] === 22000),
  );
  assert.equal(io.readyCount, 1);
  assert.equal(io.closed, true);
  assert.equal(io.url, `wss://api-staging.kumiro.dev/orgs/${org}/rooms/${room}/socket`);
  assert.deepEqual(io.hello, {
    v: 1,
    type: "session.hello",
    last_seen_seq: 6,
    data: { actor_type: "human", token: env.G7_HUMAN_TOKEN },
  });
  for (const call of calls) {
    assert.equal(call.method, "GET");
    assert.equal(call.redirect, "error");
    assert.ok(call.signal);
    assert.ok(!call.url.includes("placeholder-" + "human"));
    if (!call.url.startsWith(env.G7_API_URL + "/"))
      assert.equal(call.headers.authorization, undefined);
  }
  assert.ok(!JSON.stringify(report).includes("placeholder-"));
});

test("one failed or timed out sample cannot hide behind 49 good samples", async () => {
  const { io } = mock((send) =>
    populate(
      (f) => {
        if (f.data.employee_id === agents.stream && f.seq === 11) f.data.status = "failed";
        send(f);
      },
      (mode, n) => (mode === "bridge" && n === 2 ? 30000 : 1),
    ),
  );
  const gate = (await collect(env, io)).gates[1];
  assert.equal(gate.error, "stream_failed");
  const [push, stream, runner, bridge] = gate.evidence.metrics;
  assert.ok(push.within_limit && runner.within_limit);
  assert.equal(stream.outcomes[0], "failed");
  assert.equal(bridge.outcomes[1], "timeout_ack");
  for (const m of [stream, bridge]) {
    assert.equal(m.outcomes.filter((x) => x === "ok").length, 49);
    assert.equal(m.p95_ms, null);
    assert.equal(m.within_limit, false);
  }
});

test("a skipped passive trigger leaves a gap without shifting later samples", async () => {
  const { io } = mock((send) =>
    populate((f) => {
      if (f.seq !== 20) send(f);
    }),
  );
  const gate = (await collect(env, io)).gates[1];
  assert.equal(gate.error, "incomplete_observation");
  assert.equal(gate.evidence.triggers[1], null);
  for (const m of gate.evidence.metrics) {
    assert.deepEqual(m.outcomes.slice(0, 3), ["ok", "timeout_trigger", "ok"]);
    assert.equal(m.p95_ms, null);
  }
});

test("strict limits for each mode, including exact equality", async () => {
  for (const name of Object.keys(agents)) {
    const { io } = mock((send) =>
      populate(send, (mode) => (mode === name ? (mode === "bridge" ? 15000 : 10000) : 0)),
    );
    const gate = (await collect(env, io)).gates[1];
    assert.equal(gate.error, "p95_threshold");
    assert.deepEqual(
      gate.evidence.metrics.filter((m) => !m.within_limit).map((m) => m.mode),
      [name],
    );
  }
});

test("only first actual seen for exact event, sequence and employee counts", () => {
  const tracker = series({ agents, run, samples: 1 }, human, 6);
  tracker.accept(trigger(1));
  tracker.accept(receipt(1, agents.push, 1, "delivered"));
  tracker.accept(receipt(2, agents.push, 5));
  tracker.accept(receipt(1, connector, 8));
  assert.equal(tracker.summary()[0].p95_ms, null);
  tracker.accept(receipt(1, agents.push, 50));
  tracker.accept(receipt(1, agents.push, 60));
  tracker.accept(receipt(1, agents.push, 600, "done"));
  assert.equal(tracker.summary()[0].p95_ms, 50);
  assert.equal(tracker.settled(), false);
});

test("missing or malformed receipts, replay, failed and rejected sessions fail closed", async () => {
  const wrong = receipt(1, agents.push, 1);
  wrong.data.target_event_id = id("evt", 99);
  const invalid = receipt(1, agents.stream, 10);
  invalid.data.at = "invalid";
  for (const [frame, error] of [
    [wrong, "receipt_event_mismatch"],
    [invalid, "invalid_timestamp"],
    [trigger(1), "unexpected_trigger"],
    [receipt(1, agents.stream, -5), "negative_latency"],
    [receipt(1, agents.push, 5, "failed"), "push_failed"],
    [receipt(1, agents.bridge, 20, "working"), "bridge_missing_seen"],
    [receipt(1, agents.hosted_runner, 2, "done"), "hosted_runner_missing_seen"],
    [{ v: 1, type: "session.revoked", data: {} }, "socket_rejected"],
  ]) {
    const { io } = mock((send) => {
      send(trigger(1));
      send(frame);
    });
    const gate = (await collect(env, io)).gates[1];
    assert.equal(gate.error, error);
    assert.equal(io.closed, true);
  }
});

test("a dropped socket or incomplete replies cannot pass even with sufficient receipts", async () => {
  const { io } = mock((send) =>
    populate((f) => {
      if (f.data.actor_id !== agents.bridge) send(f);
    }),
  );
  io.timeoutMs = 5;
  const gate = (await collect(env, io)).gates[1];
  assert.equal(gate.error, "incomplete_observation");
  assert.equal(gate.evidence.metrics[3].replies, 0);
  const lost = mock((send, ws) => {
    send(trigger(1));
    ws.onclose();
  });
  const result = (await collect(env, lost.io)).gates[1];
  assert.equal(result.error, "socket_lost");
  assert.equal(result.evidence.metrics[0].p95_ms, null);
});

test("runner replies require the job key and the original sequence", async () => {
  const { io } = mock((send) =>
    populate((frame) => {
      if (frame.data.actor_id === agents.hosted_runner)
        frame.data.idempotency_key = "placeholder-unrelated";
      send(frame);
    }),
  );
  const gate = (await collect(env, io)).gates[1];
  assert.equal(gate.error, "runner_reply_mismatch");
  assert.equal(gate.status, "failed");
});

test("a snapshot after the last receipt must still confirm all four modes", async () => {
  const { io, data } = mock((send) => {
    populate(send);
    data.snapshot.presence[0].delivery_mode = "manual";
  });
  const gate = (await collect(env, io)).gates[1];
  assert.equal(gate.error, "push_membership_or_mode");
  assert.ok(gate.evidence.metrics.every((m) => m.within_limit));
});

test("identity, mode, cross-version approvals, DAG and chat fixtures are checked", async () => {
  const { io, data } = mock();
  data.bridges[0].room_id = id("room", 2);
  data.snapshot.presence[2].delivery_mode = "manual";
  data.task.blocked_by = [];
  data.details[id("art", 1)].approved_version = 2;
  io.override = (path) => path === "/app/" && text("<html></html>", "text/html");
  const report = await collect(env, io);
  assert.deepEqual(
    report.gates.map((g) => g.error),
    [
      "telegram_inbound",
      "hosted_runner_membership_or_mode",
      "board_fixture",
      "screenwriting_approval",
      "missing_console_shell",
    ],
  );
  assert.equal(io.url, undefined);
});

test("version authors survive more than eight closed proposals and pruning", async () => {
  const { io, data } = mock();
  const screen = data.details[env.G7_SCREENWRITING_ID];
  const design = data.details[env.G7_DESIGN_ID];
  const content = data.details[env.G7_CONTENT_ID];
  const recent = Array.from({ length: 8 }, (_, i) => ({
    ...screen.proposals[0],
    id: `closed-${i}`,
    status: "rejected",
  }));
  screen.proposals.unshift(...recent);
  design.proposals = recent;
  content.proposals = [];
  const v = screen.versions[0];
  v.actor_id = approver;
  v.proposal_authors.push(connector);
  v.contributors.push(connector, agents.bridge);
  io.override = (path) =>
    path.endsWith(`${screen.id}/versions/1`) &&
    json({
      type: screen.type,
      title: screen.title,
      version: {
        ...v,
        contributors: [...v.contributors].reverse(),
        proposal_authors: [...v.proposal_authors].reverse(),
      },
    });
  const gate = (await collect(env, io)).gates[3];
  assert.equal(gate.status, "blocked", gate.error);
  assert.deepEqual(gate.evidence, { screenwriting: true, design: true, content: true });
});

test("only distinct joined employee proposal authors count, even with matching visible proposals", async () => {
  for (const changes of [
    { proposal_authors: [agents.push] },
    { proposal_authors: [agents.push, agents.push] },
    { proposal_authors: [agents.push, approver], contributors: [agents.push, approver] },
    { proposal_authors: [agents.push, id("emp", 99)], contributors: [agents.push, id("emp", 99)] },
    { contributors: [agents.push] },
    { contributors: undefined },
    { proposal_authors: undefined },
    { review: "FAIL" },
  ]) {
    const { io, data } = mock();
    Object.assign(data.details[env.G7_DESIGN_ID].versions[0], changes);
    const gate = (await collect(env, io)).gates[3];
    assert.equal(gate.error, "design_version_review_approval", JSON.stringify(changes));
  }
});

test("review and approval are independent of the submitter, all contributors and each other", async () => {
  const authors = [agents.push, agents.stream];
  for (const changes of [
    { reviewed_by: agents.stream },
    { contributors: [...authors, agents.hosted_runner] },
    { actor_id: agents.hosted_runner },
    { reviewed_by: id("emp", 99) },
    { reviewed_by: id("usr", 99) },
    { reviewed_by: human },
    { actor_id: human },
    { contributors: [...authors, human] },
    { approved_by: agents.bridge },
    { approved_role: null },
    { approved_role: "member" },
    { approved_role: undefined },
    { approved_by: approver, approved_role: "owner" },
    { approved_by: id("usr", 99) },
  ]) {
    const { io, data } = mock();
    Object.assign(data.details[env.G7_CONTENT_ID].versions[0], changes);
    const gate = (await collect(env, io)).gates[3];
    assert.equal(gate.error, "content_version_review_approval", JSON.stringify(changes));
  }
});

test("version history must agree with the snapshot on authors, edits and approval role", async () => {
  for (const changes of [
    { contributors: [agents.push, agents.stream, agents.bridge] },
    { proposal_authors: [agents.push, agents.bridge] },
    { proposal_authors: [agents.push, agents.push] },
    { approved_role: "approver" },
    { approved_by: approver },
    { sha256: "b".repeat(64) },
  ]) {
    const { io, data } = mock();
    const a = data.details[env.G7_SCREENWRITING_ID];
    const version = { ...a.versions[0] };
    Object.assign(a.versions[0], changes);
    a.versions.push({ ...version, version: 2 });
    io.override = (path) =>
      path.endsWith(`${a.id}/versions/1`) && json({ type: a.type, title: a.title, version });
    const gate = (await collect(env, io)).gates[3];
    assert.equal(gate.error, "screenwriting_version_review_approval", JSON.stringify(changes));
  }
});

test("active room approvers and human reviewers use the latest role across audit pages", async () => {
  const { io, data, calls } = mock();
  data.audit.unshift(...Array.from({ length: 100 }, (_, i) => ({ ...data.audit[0], id: 102 - i })));
  data.audit.unshift({ id: 103, actor_id: human, action: "role.member", subject: human });
  Object.assign(data.details[env.G7_SCREENWRITING_ID].versions[0], {
    approved_by: approver,
    approved_role: "approver",
  });
  data.details[env.G7_CONTENT_ID].versions[0].reviewed_by = approver;
  const gate = (await collect(env, io)).gates[3];
  assert.equal(gate.status, "blocked", gate.error);
  assert.ok(gate.evidence.content);
  assert.ok(calls.some((call) => call.url.endsWith("/ops/audit?before=4")));
  assert.equal(
    calls.find((call) => call.url.endsWith(`/v1/orgs/${org}/members`)).headers.authorization,
    `Bearer ${env.G7_HUMAN_TOKEN}`,
  );
});

test("inactive humans, missing room grants, demotions and revocations invalidate approval", async () => {
  for (const scenario of [
    "owner inactive",
    "approver inactive",
    "no grant",
    "role.member",
    "role.removed",
  ]) {
    const { io, data } = mock();
    const v = data.details[env.G7_SCREENWRITING_ID].versions[0];
    if (scenario === "owner inactive") data.humans[0].status = "removed";
    else {
      Object.assign(v, { approved_by: approver, approved_role: "approver" });
      if (scenario === "approver inactive") data.humans[1].status = "removed";
      else if (scenario === "no grant") data.audit.pop();
      else data.audit.unshift({ id: 3, actor_id: human, action: scenario, subject: approver });
    }
    const gate = (await collect(env, io)).gates[3];
    assert.equal(gate.error, "screenwriting_version_review_approval", scenario);
  }
});

test("a mismatched review and a classic console cannot stand in for V7 evidence", async () => {
  const { io, data } = mock();
  const { title, type, regions, versions } = data.details[env.G7_DESIGN_ID];
  const version = { ...versions[0], reviewed_by: agents.bridge };
  data.details[env.G7_DESIGN_ID].proposals[1].actor_id = agents.bridge;
  io.override = (path) => {
    if (path.endsWith(`${env.G7_DESIGN_ID}/versions/1`))
      return json({ title, type, regions, version });
    if (path === "/app/")
      return text(
        '<meta name="viewport" content="width=device-width"><div id="root"></div><script type="module"></script>',
        "text/html",
      );
  };
  const { gates } = await collect(env, io);
  assert.equal(gates[3].error, "design_version_review_approval");
  assert.equal(gates[4].error, "missing_v7_build");
});

test("operations require matching cost totals, runner approval and notification settings", async () => {
  const totals = { runs: 1, prompt_tokens: 100, completion_tokens: 10, cost_cents: 1 };
  for (const [name, response, error] of [
    ["budget", { budget: null }, "room_budget_required"],
    [
      "usage",
      {
        period_key: "2026-12",
        room: totals,
        agents: [{ ...totals, employee_id: agents.hosted_runner, cost_cents: 2 }],
      },
      "usage_mismatch",
    ],
    [
      "approvals",
      { approvals: [{ actor_id: agents.hosted_runner, action: "runner", status: "pending" }] },
      "missing_runner_approval",
    ],
    ["notifications", { email: true }, "notification_preferences"],
  ]) {
    const { io } = mock();
    io.override = (path) => path.endsWith(`/ops/${name}`) && json(response);
    const gate = (await collect(env, io)).gates[2];
    assert.equal(gate.status, "failed");
    assert.equal(gate.error, error);
  }
});

test("V6 snapshot with no modes and disabled V7 routes never starts a socket", async () => {
  const { io, data } = mock();
  for (const p of data.snapshot.presence) delete p.delivery_mode;
  io.override = (path) =>
    (path.startsWith("/v1/") || path.includes("/ops/")) &&
    new globalThis.Response(null, { status: 404 });
  const report = await collect(env, io);
  assert.equal(report.gates[0].error, "http_404");
  assert.equal(report.gates[1].error, "push_membership_or_mode");
  assert.equal(report.gates[2].error, "http_404");
  assert.ok(report.gates.every((g) => g.status !== "pass"));
  assert.equal(io.url, undefined);
});

test("native errors, invalid JSON, redirects, HTTP failures and timeouts stay sanitized", async () => {
  for (const [response, code] of [
    [
      () => {
        throw new Error(env.G7_PAT);
      },
      "request_or_decode_error",
    ],
    [
      () => {
        throw Object.assign(new Error(env.G7_PAT), { name: "TimeoutError" });
      },
      "request_timeout",
    ],
    [() => text(env.G7_PAT, "application/json"), "request_or_decode_error"],
    [() => text(env.G7_PAT, "text/html"), "unexpected_content_type"],
    ...[302, 401, 403, 404, 429, 500].map((status) => [
      () => new globalThis.Response(env.G7_PAT, { status }),
      `http_${status}`,
    ]),
  ]) {
    const { io } = mock();
    io.override = response;
    const report = await collect(env, io);
    assert.equal(report.snapshot_error, code);
    assert.ok(report.gates.every((g) => g.status !== "pass"));
    assert.ok(!JSON.stringify(report).includes(env.G7_PAT));
    assert.equal(io.url, undefined);
  }
});
