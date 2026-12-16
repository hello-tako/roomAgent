import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collect,
  p50,
  p95,
  percentile,
  renderMarkdownReport,
  series,
  writeReportFiles,
} from "./g7-staging.mjs";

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
  G7_SAMPLES: "50", // Keep the original long-run regressions independent of the default.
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

const common = {
  G7_OBSERVE: "staging",
  G7_API_URL: env.G7_API_URL,
  G7_HUMAN_TOKEN: env.G7_HUMAN_TOKEN,
  G7_ROOM_ID: room,
  G7_ORG_ID: org,
  G7_RUN: run,
};
const wake = {
  ...common,
  G7_PUSH_ID: agents.push,
  G7_STREAM_ID: agents.stream,
  G7_HOSTED_RUNNER_ID: agents.hosted_runner,
  G7_BRIDGE_ID: agents.bridge,
};

test("--gates isolates requests and required settings, including a public console-only run", async () => {
  for (const [selection, options, evidence] of [
    ["5", { G7_OBSERVE: "staging" }, "v7_build"],
    ["3,5", { ...common, G7_HOSTED_RUNNER_ID: agents.hosted_runner }, "board_dependency"],
    [
      "4",
      {
        ...common,
        G7_RUN: undefined,
        G7_SCREENWRITING_ID: env.G7_SCREENWRITING_ID,
        G7_DESIGN_ID: env.G7_DESIGN_ID,
        G7_CONTENT_ID: env.G7_CONTENT_ID,
      },
      "design",
    ],
    [
      "1",
      { ...env, G7_BRIDGE_ID: undefined, G7_SAMPLES: "invalid", G7_HOSTED_RUNNER_ID: undefined },
      "coding",
    ],
  ]) {
    const { io, calls } = mock();
    const report = await collect(options, io, [`--gates=${selection}`]);
    assert.deepEqual(
      report.gates.map((r) => r.gate),
      selection.split(",").map(Number),
    );
    assert.equal(report.gates[0].evidence[evidence], true, report.error);
    assert.equal(io.url, undefined);
    assert.equal(
      calls.filter((r) => r.url.endsWith("/snapshot")).length,
      selection === "5" ? 0 : 1,
    );
    assert.equal(
      calls.filter((r) => r.url.endsWith("/app/")).length,
      Number(selection.includes("5")),
    );
    assert.ok(!report.ok && calls.every((r) => r.method === "GET"));
  }
});

test("bad or conflicting command options fail before IO", async () => {
  for (const args of [
    ["--gates="],
    ["--gates=0"],
    ["--gates=1,1"],
    ["--gates=1, 2"],
    ["--gates=2", "--gates=3"],
    ["--skip-providers=zalo"],
    ["--gates=2", "--skip-providers=slack"],
    ["--seed"],
    ["--prod"],
    ["--gates=4", "--seed"],
  ]) {
    const { io, calls } = mock();
    const result = await collect(env, io, args);
    assert.ok(result.error && !result.ok, args.join(" "));
    assert.equal(calls.length, 0);
  }
});

test("provider skips are explicit SKIPPED, never inferred from missing evidence", async () => {
  for (const skip of [["slack"], ["telegram", "slack", "discord"]]) {
    const { io, calls, data } = mock();
    data.bridges.splice(1, 1);
    const result = await collect(env, io, ["--gates=1", `--skip-providers=${skip}`]);
    const gate = result.gates[0];
    assert.equal(gate.status, "blocked");
    for (const name of skip) assert.equal(gate.evidence[name], "SKIPPED");
    assert.equal(
      calls.some((c) => c.url.endsWith("/chat-bridges")),
      skip.length < 3,
    );
    if (skip.length === 1) assert.equal(gate.evidence.discord, true);
    assert.equal(result.ok, false);
  }
  const { io, data } = mock();
  data.bridges.length = 0;
  const [gate] = (await collect(env, io, ["--gates=1", "--skip-providers=discord"])).gates;
  assert.equal(gate.error, "telegram_inbound");
  assert.equal(gate.evidence.discord, "SKIPPED");
});

test("gate 2 defaults to 30 passive samples from the configured external human", async () => {
  for (const sender of [approver, human]) {
    const { io, calls } = mock((send) =>
      populate(
        (f) => {
          if (f.data.actor_type === "human") f.data.actor_id = sender;
          send(f);
        },
        undefined,
        1,
        30,
      ),
    );
    const report = await collect({ ...wake, G7_SENDER_ID: approver }, io, ["--gates=2"]);
    const gate = report.gates[0];
    if (sender === human) assert.equal(gate.error, "unexpected_trigger");
    else {
      assert.equal(gate.status, "pass", gate.error);
      assert.equal(gate.evidence.triggers.length, 30);
      assert.deepEqual(
        gate.evidence.metrics.map((m) => m.p95_ms),
        [9999, 9999, 9999, 14999],
      );
      assert.equal(gate.evidence.source, "external_human");
    }
    assert.ok(calls.every((c) => c.method === "GET"));
    assert.ok(!JSON.stringify(report).includes(approver));
  }
});

test("external sender cannot be the observer or be combined with active sends", async () => {
  const { io, calls } = mock((send) => populate(send, undefined, 1, 30));
  for (const extra of [{ G7_SEND: `${room}/${run}` }, { G7_SOURCE_BRIDGE_ID: id("chb", 1) }]) {
    const report = await collect({ ...wake, G7_SENDER_ID: approver, ...extra }, io, ["--gates=2"]);
    assert.equal(report.error, "invalid_source");
    assert.equal(calls.length, 0);
  }
  const report = await collect({ ...wake, G7_SENDER_ID: human }, io, ["--gates=2"]);
  assert.equal(report.gates[0].error, "sender_is_observer");
  assert.equal(io.readyCount, 0);
});

test("external chat samples bind active trigger-enabled bridge, actor, sender and exact marker", async () => {
  const bridge = id("chb", 1);
  for (const change of [
    "none",
    "disabled",
    "actor_id",
    "bridge_id",
    "bridge_employee_id",
    "platform",
    "external_sender",
    "bridge_allow_agent_trigger",
    "body",
  ]) {
    const { io, data } = mock((send) =>
      populate(
        (f) => {
          const d = f.data;
          if (d.actor_type === "human") {
            Object.assign(d, {
              actor_type: "external_chat",
              actor_id: `bridge:telegram:${bridge}`,
              bridge_id: bridge,
              platform: "telegram",
              bridge_employee_id: connector,
              external_sender: "placeholder-sender",
              bridge_allow_agent_trigger: true,
              body: `[telegram/placeholder-sender]: ${d.body}`,
            });
            if (f.seq === 20 && change in d) {
              d[change] = "placeholder-other";
              if (change === "external_sender")
                d.body = d.body.replace("placeholder-sender", d[change]);
            }
          }
          send(f);
        },
        undefined,
        1,
        30,
      ),
    );
    Object.assign(data.bridges[0], { id: bridge, allow_agent_trigger: change !== "disabled" });
    io.timeoutMs = 15;
    const report = await collect({ ...wake, G7_SOURCE_BRIDGE_ID: bridge }, io, ["--gates=2"]);
    const gate = report.gates[0];
    assert.equal(gate.status, change === "none" ? "pass" : "failed", change);
    if (change === "none") {
      assert.equal(gate.evidence.source, "telegram");
      assert.equal(gate.evidence.metrics[3].p95_ms, 14999);
    }
    if (change === "disabled") assert.equal(io.url, undefined);
    assert.ok(!JSON.stringify(report).includes("placeholder-sender"));
  }
});

const seedEnv = {
  ...common,
  G7_SEED: `${room}/${run}`,
  G7_AUTHOR1_ID: agents.push,
  G7_AUTHOR1_TOKEN: "placeholder-author1",
  G7_AUTHOR2_ID: agents.stream,
  G7_AUTHOR2_TOKEN: "placeholder-author2",
  G7_REVIEWER_ID: agents.hosted_runner,
  G7_REVIEWER_TOKEN: "placeholder-reviewer",
};
const seedArgs = ["--gates=4", "--seed"];

test("seed is scoped to the room/run and four separate principals before writes", async () => {
  for (const changes of [
    { G7_SEED: "yes" },
    { G7_REVIEWER_ID: agents.push },
    { G7_AUTHOR2_TOKEN: seedEnv.G7_REVIEWER_TOKEN },
    { G7_AUTHOR1_TOKEN: undefined },
    { G7_REVIEWER_ID: id("emp", 99) },
    { G7_DESIGN_ID: env.G7_DESIGN_ID },
  ]) {
    const { io, calls } = mock();
    const report = await collect({ ...seedEnv, ...changes }, io, seedArgs);
    assert.ok(report.error || report.gates[0].error);
    assert.ok(calls.every((c) => c.method === "GET"));
  }
});

// Stateful room facade. The only way to populate version history is through the API writes.
function seedRoom(fault) {
  const { io, calls, data } = mock();
  if (fault === "empty") data.snapshot.head_seq = 0;
  const base = `/orgs/${org}/rooms/${room}`;
  const drafts = [],
    files = new Map(),
    publications = [],
    releases = [],
    approvals = [];
  const team = [agents.push, agents.stream, agents.hosted_runner];
  const uuid = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const resolve = (ref) => files.get(ref.artifact_id);
  io.override = (path, options) => {
    const { headers, method, body } = options;
    const emp = headers["x-employee-id"];
    const token =
      [seedEnv.G7_AUTHOR1_TOKEN, seedEnv.G7_AUTHOR2_TOKEN, seedEnv.G7_REVIEWER_TOKEN][
        team.indexOf(emp)
      ] ?? common.G7_HUMAN_TOKEN;
    assert.equal(headers.authorization, `Bearer ${token}`);
    assert.equal(options.redirect, "error");
    assert.ok(options.signal);
    if (path === `${base}/artifacts`) {
      assert.equal(method, "POST");
      assert.ok(headers["x-idempotency-key"] && headers["x-filename"].startsWith("placeholder-"));
      const media_type = headers["content-type"];
      if (emp) {
        assert.equal(media_type, "image/png");
        assert.equal(Buffer.from(body).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      } else assert.equal(media_type, "text/plain");
      const ref = { artifact_id: id("art", 100 + files.size), version: 1 };
      files.set(ref.artifact_id, {
        ...ref,
        media_type,
        creator_type: emp ? "employee" : "human",
        creator_id: emp ?? human,
      });
      return globalThis.Response.json({ ...ref, canonical_version: 1 }, { status: 201 });
    }
    if (!path.startsWith(`${base}/ops/artifacts`)) return;
    const [, key, op, num, action] = path.slice(`${base}/ops/artifacts`.length).split("/");
    const input = method === "POST" ? JSON.parse(body) : undefined;
    if (!key) {
      if (!input) return json({ artifacts: [] });
      assert.equal(emp, undefined);
      const draft = {
        ...input,
        id: id("art", drafts.length + 1),
        seq: 1,
        versions: [],
        proposals: [],
        canonical_version: 0,
        regions: input.regions.map((r, i) => ({ ...r, id: uuid(i + 1) })),
      };
      drafts.push(draft);
      return json({ artifact: draft });
    }
    const a = drafts.find((d) => d.id === key);
    if (!op) return json({ artifact: a });
    const { regions, type, title } = a;
    if (op === "lease") {
      assert.equal(emp, team[regions.findIndex((r) => r.id === input.region_id)]);
      if (input.action === "release") releases.push(input.generation);
      return json({ lease: { ...input, actor_id: emp, generation: 7 } });
    }
    if (op === "proposals" && !num) {
      assert.equal(input.generation, 7);
      assert.equal(input.before, regions.find((r) => r.id === input.region_id).text);
      if (fault === "proposal")
        return new globalThis.Response(seedEnv.G7_AUTHOR1_TOKEN, { status: 409 });
      const proposal = {
        ...input,
        id: uuid(10 + a.proposals.length),
        actor_id: emp,
        status: "pending",
      };
      a.proposals.push(proposal);
      return json({ proposal });
    }
    if (op === "proposals" && action === "decision") {
      assert.equal(emp, undefined);
      assert.deepEqual(input, { decision: "accept" });
      const p = a.proposals.find((p) => p.id === num);
      p.status = "accepted";
      regions.find((r) => r.id === p.region_id).text = p.after;
      a.seq++;
      return json({ artifact: a });
    }
    assert.equal(op, "versions");
    if (!num) {
      assert.equal(emp, team[0]);
      assert.deepEqual(input, { seq: 3 });
      const authors = a.proposals.map((p) => p.actor_id);
      a.canonical_version = 1;
      a.versions.push({
        seq: a.seq,
        actor_id: emp,
        version: 1,
        sha256: "a".repeat(64),
        contributors: authors,
        proposal_authors: authors,
        approved_by: null,
        reviewed_by: null,
        review: null,
        approved_role: null,
      });
      return json({ version: a.versions[0] });
    }
    assert.equal(num, "1");
    const [version] = a.versions;
    if (!action) {
      if (fault === "snapshot") return json({ type, title, version, regions: [] });
      return json({ type, title, version, regions });
    }
    if (action === "review") {
      assert.equal(emp, team[2]);
      assert.equal(input.verdict, "PASS");
      Object.assign(version, {
        review: input.verdict,
        reviewed_by: fault === "review" ? team[0] : emp,
        comment: input.comment,
      });
      return json({ version });
    }
    assert.equal(emp, undefined);
    if (action === "approve") {
      assert.deepEqual(input, { sha256: version.sha256 });
      approvals.push(type);
      a.approved_version = 1;
      Object.assign(version, { approved_by: human, approved_role: "owner" });
      return json({ version });
    }
    assert.equal(version.approved_by, human);
    const rows = regions.map((r) => ({ ...JSON.parse(r.text), region_id: r.id }));
    if (action === "fountain") {
      const lines = rows.flatMap((r) => [
        r.heading.toUpperCase(),
        `!${r.action}`,
        ...r.dialogue.map((d) => `@${d.character.toUpperCase()}\n${d.line}`),
      ]);
      return text(
        fault === "fountain"
          ? "placeholder-empty"
          : [`Title: ${title}`, ...lines].join("\n\n") + "\n",
        "text/plain",
      );
    }
    if (action === "board") {
      const cards = rows.map((r) => ({
        ...r,
        image: resolve(r.image),
        attachments: r.attachments.map(resolve),
      }));
      if (fault === "board") cards[1].comments = [];
      return json({ title, version, cards });
    }
    if (action === "publish") {
      assert.equal(input.sha256, version.sha256);
      const row = rows.find((r) => r.region_id === input.region_id);
      assert.ok(Date.parse(row.scheduled_at) < Date.now());
      const publication = {
        region_id: row.region_id,
        channel: row.channel,
        actor_id: human,
        published_at: at(0),
      };
      publications.push(publication);
      return json({ destination: "local", version: 1, sha256: version.sha256, publication });
    }
    assert.equal(action, "calendar");
    return json({
      title,
      version,
      destination: "local",
      posts: rows.map((r) => ({
        ...r,
        status: fault === "calendar" ? "approved" : "published",
        publication: publications.find((p) => p.region_id === r.region_id),
      })),
    });
  };
  return { io, calls, drafts, files, approvals, releases, publications };
}

test("seed works in a fresh room without a chat event and tracks remaining evidence", async () => {
  const { io } = seedRoom("empty");
  const [gate] = (await collect(seedEnv, io, seedArgs)).gates;
  assert.ok(gate.evidence.content, gate.error);
  assert.equal(gate.blocker, "live_sync_and_human_review_unverified");
});

test("API seed creates and reads all three approved specialist views with separate identities", async () => {
  const { io, calls, drafts, files, approvals, releases, publications } = seedRoom();
  const result = await collect(seedEnv, io, seedArgs);
  const [gate] = result.gates;
  assert.equal(gate.status, "blocked", gate.error ?? result.error);
  assert.deepEqual(approvals, ["screenwriting", "design", "content"]);
  assert.equal(files.size, 3);
  assert.equal(publications.length, 2);
  assert.deepEqual(releases, Array(6).fill(7));
  for (const d of drafts) {
    assert.equal(gate.evidence[d.type], true);
    assert.equal(gate.evidence.seeded[d.type], d.id);
    assert.ok(calls.some((c) => c.url.endsWith(`/ops/artifacts/${d.id}`) && c.method === "GET"));
  }
  assert.ok(!JSON.stringify(result).includes("placeholder-"));
});

test("seed releases leases on failure and stops before unsafe approval or false view evidence", async () => {
  for (const fault of ["proposal", "snapshot", "review", "fountain", "board", "calendar"]) {
    const { io, approvals, releases } = seedRoom(fault);
    const result = await collect(seedEnv, io, seedArgs);
    assert.equal(result.gates[0].status, "failed", fault);
    if (fault === "proposal") assert.deepEqual(releases, [7]);
    if (["proposal", "snapshot", "review"].includes(fault)) assert.equal(approvals.length, 0);
    assert.ok(!JSON.stringify(result).includes("placeholder-"));
  }
});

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

test("skip-reason validates provider, format, uniqueness, and secret safety before IO", async () => {
  const secretEnv = {
    ...env,
    G7_AUTHOR1_TOKEN: "placeholder-author1",
    G7_REVIEWER_TOKEN: "placeholder-reviewer",
  };
  for (const args of [
    ["--gates=1", "--skip-reason=zalo:no_workspace"],
    ["--gates=1", "--skip-reason=slack"],
    ["--gates=1", "--skip-reason=:no_workspace"],
    ["--gates=1", "--skip-reason=slack:ab"],
    ["--gates=1", "--skip-reason=slack:  ab  "],
    ["--gates=1", `--skip-reason=slack:${"x".repeat(121)}`],
    ["--gates=1", "--skip-reason=slack:line1\nline2"],
    ["--gates=1", "--skip-reason=slack:bad\tchar"],
    ["--gates=1", "--skip-reason=slack:bad\0char"],
    ["--gates=1", "--skip-reason=slack:undefined"],
    ["--gates=1", "--skip-reason=slack:reason_undefined_here"],
    ["--gates=1", "--skip-reason=slack:one", "--skip-reason=slack:two"],
    ["--gates=1", `--skip-reason=slack:${secretEnv.G7_HUMAN_TOKEN}`],
    ["--gates=1", `--skip-reason=slack:using_${secretEnv.G7_PAT}`],
    ["--gates=1", `--skip-reason=slack:${secretEnv.G7_OAUTH_TOKEN}`],
    ["--gates=1", `--skip-reason=slack:${secretEnv.G7_MCP_TOKEN}`],
    ["--gates=1", `--skip-reason=slack:${secretEnv.G7_AUTHOR1_TOKEN}`],
    ["--gates=1", `--skip-reason=slack:${secretEnv.G7_REVIEWER_TOKEN}`],
    ["--gates=2", "--skip-reason=slack:no_staging_workspace"],
    ["--gates=1", "--skip-providers=slack", "--skip-reason=discord:relay_offline"],
    ["--gates=1", "--skip-reason=discord:relay_offline", "--skip-providers=slack"],
  ]) {
    const { io, calls } = mock();
    const report = await collect(secretEnv, io, args);
    assert.ok(report.error && !report.ok, args.join(" "));
    assert.equal(calls.length, 0);
    for (const secret of [
      secretEnv.G7_HUMAN_TOKEN,
      secretEnv.G7_PAT,
      secretEnv.G7_OAUTH_TOKEN,
      secretEnv.G7_MCP_TOKEN,
      secretEnv.G7_AUTHOR1_TOKEN,
      secretEnv.G7_REVIEWER_TOKEN,
    ]) {
      assert.ok(!JSON.stringify(report).includes(secret));
    }
  }
});

test("skip-reason composes with skip-providers, trims reason, and preserves SKIPPED evidence", async () => {
  const { io, data } = mock();
  data.bridges.splice(1, 2);
  const report = await collect(env, io, [
    "--gates=1",
    "--skip-reason=slack:  no_staging_workspace  ",
    "--skip-reason=discord:relay:offline_v2",
  ]);
  const [gate] = report.gates;
  assert.equal(gate.status, "blocked");
  assert.equal(gate.error, undefined);
  assert.equal(gate.evidence.telegram, true);
  assert.equal(gate.evidence.slack, "SKIPPED");
  assert.equal(gate.evidence.discord, "SKIPPED");
  assert.deepEqual(gate.evidence.skip_reasons, {
    slack: "no_staging_workspace",
    discord: "relay:offline_v2",
  });

  const allSkipped = mock();
  allSkipped.data.bridges.length = 0;
  const allReport = await collect(env, allSkipped.io, [
    "--gates=1",
    "--skip-providers=telegram,slack,discord",
    "--skip-reason=slack:Chưa có workspace",
  ]);
  assert.equal(allReport.gates[0].evidence.telegram, "SKIPPED");
  assert.equal(allReport.gates[0].evidence.slack, "SKIPPED");
  assert.equal(allReport.gates[0].evidence.discord, "SKIPPED");
  assert.deepEqual(allReport.gates[0].evidence.skip_reasons, {
    slack: "Chưa có workspace",
  });
  assert.equal(
    allSkipped.calls.some((c) => c.url.endsWith("/chat-bridges")),
    false,
  );
});

test("percentile, p50, and Gate 2 seen/reply p50 and p95 compute accurately", async () => {
  const sample = [1000, ...Array(18).fill(9), 20];
  assert.equal(percentile(sample, 0.5), 9);
  assert.equal(p50(sample), 9);
  assert.equal(percentile(sample, 0.95), 20);
  assert.equal(p50([10, 20, 30, 40]), 20);
  assert.equal(sample[0], 1000);
  for (const p of [0, -0.1, 1.1, NaN, "0.5"])
    assert.throws(() => percentile(sample, p), /invalid_samples/);

  const tracker = series({ agents, run, samples: 2 }, human, 6);
  tracker.accept(trigger(1));
  tracker.accept(receipt(1, agents.push, 100));
  tracker.accept(
    message(12, {
      actor_type: "employee",
      actor_id: agents.push,
      body: "placeholder-first-reply",
      at: at(30000 + 250),
      reply_to_seq: 10,
    }),
  );
  tracker.accept(
    message(13, {
      actor_type: "employee",
      actor_id: agents.push,
      body: "placeholder-second-reply",
      at: at(30000 + 900),
      reply_to_seq: 10,
    }),
  );
  tracker.accept(receipt(1, agents.push, 300, "done"));
  assert.equal(tracker.summary()[0].seen_p50_ms, null);
  assert.equal(tracker.summary()[0].reply_p50_ms, null);
  assert.deepEqual(tracker.summary()[0].reply_ms, [250]);

  const { io } = mock((send) =>
    populate(
      (f) => send(f),
      (mode, n) => (mode === "bridge" ? n * 100 : n * 50),
      1,
      20,
    ),
  );
  const gate = (await collect({ ...env, G7_SAMPLES: "20" }, io, ["--gates=2"])).gates[0];
  assert.equal(gate.status, "pass", gate.error);
  const [push, , , bridge] = gate.evidence.metrics;
  assert.equal(push.seen_p50_ms, 500);
  assert.equal(push.seen_p95_ms, 950);
  assert.equal(push.p95_ms, 950);
  assert.equal(push.reply_ms.length, 20);
  assert.equal(push.reply_p50_ms, 600);
  assert.equal(push.reply_p95_ms, 1050);
  assert.equal(bridge.seen_p50_ms, 1000);
  assert.equal(bridge.seen_p95_ms, 1900);
  assert.equal(bridge.reply_p50_ms, 1100);
  assert.equal(bridge.reply_p95_ms, 2000);

  const partial = mock((send) =>
    populate(
      (f) => {
        if (f.data.actor_id === agents.bridge && f.seq > 20) return;
        send(f);
      },
      undefined,
      1,
      20,
    ),
  );
  partial.io.timeoutMs = 5;
  const partialGate = (await collect({ ...env, G7_SAMPLES: "20" }, partial.io, ["--gates=2"]))
    .gates[0];
  const partialBridge = partialGate.evidence.metrics[3];
  assert.equal(partialBridge.reply_ms.length, 1);
  assert.equal(partialBridge.reply_p50_ms, null);
  assert.equal(partialBridge.reply_p95_ms, null);
  assert.equal(partialBridge.seen_p50_ms, null);
  assert.equal(partialBridge.seen_p95_ms, null);
});

test("report output flags validate before IO, writeReportFiles writes via mock IO, and CLI writes files", async () => {
  for (const args of [
    ["--gates=5", "--json-out="],
    ["--gates=5", "--markdown-out=   "],
    ["--gates=5", "--json-out=../outside.json"],
    ["--gates=5", "--markdown-out=a/../b.md"],
    ["--gates=5", "--json-out=bad\0.json"],
    ["--gates=5", "--json-out=scripts/report.json"],
    ["--gates=5", "--markdown-out=migrations/report.md"],
    ["--gates=5", "--json-out=apps/api/report.json"],
    ["--gates=5", "--json-out=package.json"],
    ["--gates=5", "--json-out=packages/domain/report.json"],
    ["--gates=5", "--markdown-out=handoff/c1-a2/report.md"],
    ["--gates=5", "--markdown-out=docs/report.md"],
    ["--gates=5", "--json-out=/tmp/a.json", "--json-out=/tmp/b.json"],
    ["--gates=5", "--markdown-out=/tmp/a.md", "--markdown-out=/tmp/b.md"],
  ]) {
    const { io, calls } = mock();
    const res = await collect(env, io, args);
    assert.equal(res.error, "invalid_options", args.join(" "));
    assert.equal(calls.length, 0);
  }

  const { io } = mock((send) => populate(send, undefined, 1, 20));
  const report = await collect({ ...env, G7_SAMPLES: "20" }, io, [
    "--skip-reason=slack:no|pipe_workspace",
    "--json-out=/tmp/g7-report.json",
    "--markdown-out=/tmp/g7-report.md",
  ]);
  const md = renderMarkdownReport(report, { run, generatedAt: "2026-12-15T00:00:00Z" });
  assert.match(md, /\| Gate \| Name \| Status \| Blocker \/ Error \|/);
  assert.match(md, /\| slack \| SKIPPED \| no\\\|pipe_workspace \|/);
  assert.match(
    md,
    /\| Mode \| Limit \(ms\) \| Seen p50 \| Seen p95 \| Reply p50 \| Reply p95 \| Done \| Within SLA \|/,
  );
  assert.match(md, /\| push \| 10000 \| 9999 \| 9999 \| 10099 \| 10099 \| 20\/20 \| yes \|/);
  assert.match(md, /awaiting_human_approval/);
  assert.match(md, /specialist_views/);
  assert.match(md, /human_approved_by/);

  const writes = [];
  const dirs = [];
  writeReportFiles(
    report,
    { jsonOut: "/tmp/nested/r.json", markdownOut: "/tmp/nested/r.md", meta: { run } },
    {
      mkdirSync: (dir, opts) => dirs.push({ dir, opts }),
      writeFileSync: (filePath, body, enc) => writes.push({ filePath, body, enc }),
    },
  );
  assert.deepEqual(dirs, [
    { dir: "/tmp/nested", opts: { recursive: true } },
    { dir: "/tmp/nested", opts: { recursive: true } },
  ]);
  assert.equal(writes.length, 2);
  assert.deepEqual(JSON.parse(writes[0].body), report);
  assert.ok(writes[1].body.includes("Gate Summary"));

  const emptyMd = renderMarkdownReport({ ok: false, gates: [], error: "invalid_options" });
  assert.match(emptyMd, /`invalid_options`/);
  assert.match(emptyMd, /No gates executed/);

  const dir = mkdtempSync(join(tmpdir(), "g7-cli-out-"));
  try {
    const jsonPath = join(dir, "sub", "report.json");
    const mdPath = join(dir, "sub", "report.md");
    let stdout = "";
    try {
      stdout = execFileSync(
        process.execPath,
        [
          "scripts/g7-staging.mjs",
          "--gates=5",
          `--json-out=${jsonPath}`,
          `--markdown-out=${mdPath}`,
        ],
        {
          env: { ...process.env, G7_OBSERVE: "invalid" },
          encoding: "utf8",
        },
      );
      assert.fail("expected non-zero exit");
    } catch (err) {
      assert.equal(err.status, 1);
      stdout = err.stdout;
    }
    const printed = JSON.parse(stdout);
    assert.equal(printed.error, "set_G7_OBSERVE");
    assert.deepEqual(JSON.parse(readFileSync(jsonPath, "utf8")), printed);
    assert.match(readFileSync(mdPath, "utf8"), /set_G7_OBSERVE/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W0-3 flags validate combinations before any IO", async () => {
  for (const args of [
    ["--await-human-approval"],
    ["--gates=4", "--await-human-approval"],
    ["--gates=1", "--seed", "--await-human-approval"],
    ["--gates=4", "--seed", "--await-human-approval", "--await-human-approval"],
    ["--gates=1", "--verify-specialist"],
    ["--gates=4", "--seed", "--verify-specialist"],
    ["--gates=4", "--seed", "--await-human-approval", "--verify-specialist"],
    ["--gates=4", "--verify-specialist", "--verify-specialist"],
  ]) {
    const { io, calls } = mock();
    const res = await collect(seedEnv, io, args);
    assert.equal(res.error, "invalid_options", args.join(" "));
    assert.equal(calls.length, 0);
  }
});

function withSpecialistRoutes(baseMock, drafts, opts = {}) {
  const prev = baseMock.io.override;
  const base = `/orgs/${org}/rooms/${room}`;
  const syncCalls = [];
  baseMock.io.override = (path, options) => {
    const upstream = prev?.(path, options);
    if (upstream) return upstream;
    if (!path.startsWith(`${base}/ops/artifacts/`)) return;
    const [, key, op, num, action] = path.slice(`${base}/ops/artifacts`.length).split("/");
    const a = Array.isArray(drafts) ? drafts.find((d) => d.id === key) : drafts[key];
    if (!a) return;
    if (op === "sync") {
      assert.equal(options.method, "POST");
      assert.equal(options.headers.authorization, `Bearer ${env.G7_HUMAN_TOKEN}`);
      assert.equal(options.headers["x-employee-id"], undefined);
      assert.deepEqual(JSON.parse(options.body), {});
      syncCalls.push(key);
      if (opts.syncFault === "changed")
        return json({
          changed: true,
          state_vector: "AA==",
          update: "AAA=",
          epoch: 0,
          seq: a.seq,
        });
      if (opts.syncFault === "bad_base64")
        return json({ state_vector: "not-base64!", update: "AAA=", epoch: 0, seq: a.seq });
      if (opts.syncFault === "stale_seq")
        return json({ state_vector: "AA==", update: "AAA=", epoch: 0, seq: a.seq - 1 });
      return json({ state_vector: "AA==", update: "AAA=", epoch: 0, seq: a.seq });
    }
    if (op === "versions" && num === "1") {
      const version = a.versions[0];
      if (action === "fountain") {
        if (opts.fountainFault === "leak")
          return text(`Title: ${a.title}\n\nINT. LEAK\n`, "text/plain");
        if (!version.approved_by || version.review !== "PASS")
          return globalThis.Response.json(
            { error: { code: "APPROVAL_REQUIRED" } },
            { status: 409 },
          );
        if (opts.fountainFault === "wrong_title")
          return text("Title: placeholder-wrong\n\n", "text/plain");
        return text(`Title: ${a.title}\n\nINT. PLACEHOLDER 1 - DAY\n`, "text/plain");
      }
      if (action === "board") {
        const missing = opts.boardFault === "missing_image";
        const cards =
          opts.boardFault === "empty"
            ? []
            : [
                {
                  option: "placeholder-1-option",
                  image: {
                    artifact_id: id("art", 101),
                    version: 1,
                    media_type: "image/png",
                    ...(missing ? { missing: true } : {}),
                  },
                  attachments: [{ artifact_id: id("art", 100), version: 1 }],
                },
              ];
        return json({
          title: a.title,
          version: opts.boardFault === "wrong_version" ? { ...version, version: 2 } : version,
          cards,
        });
      }
      if (action === "calendar") {
        const status = opts.calendarFault ?? (version.approved_by ? "published" : "draft");
        return json({
          title: a.title,
          version,
          destination: opts.destinationFault ?? "local",
          posts: [
            {
              region_id: a.regions[0].id,
              channel: "placeholder-1",
              scheduled_at: "2020-01-01T00:00:00Z",
              body: "placeholder-1-post",
              status,
              ...(status === "published"
                ? {
                    publication: {
                      region_id: a.regions[0].id,
                      channel: "placeholder-1",
                      actor_id: opts.pubActorFault ?? human,
                    },
                  }
                : {}),
            },
          ],
        });
      }
    }
  };
  return syncCalls;
}

test("--await-human-approval seeds, verifies sync + negative pre-approval gates, and stops before approve/publish", async () => {
  const roomMock = seedRoom();
  const prev = roomMock.io.override;
  const syncCalls = [];
  roomMock.io.override = (path, options) => {
    if (path.endsWith("/sync")) {
      const key = path.split("/ops/artifacts/")[1].split("/")[0];
      const draft = roomMock.drafts.find((d) => d.id === key);
      assert.equal(options.method, "POST");
      assert.equal(options.headers["x-employee-id"], undefined);
      assert.deepEqual(JSON.parse(options.body), {});
      syncCalls.push(key);
      return json({ state_vector: "AA==", update: "AAA=", epoch: 0, seq: draft.seq });
    }
    if (path.endsWith("/versions/1/fountain"))
      return globalThis.Response.json({ error: { code: "APPROVAL_REQUIRED" } }, { status: 409 });
    if (path.endsWith("/versions/1/calendar")) {
      const key = path.split("/ops/artifacts/")[1].split("/")[0];
      const draft = roomMock.drafts.find((d) => d.id === key);
      const rows = draft.regions.map((r) => ({ ...JSON.parse(r.text), region_id: r.id }));
      return json({
        title: draft.title,
        version: draft.versions[0],
        destination: "local",
        posts: rows.map((r) => ({ ...r, status: "draft" })),
      });
    }
    return prev(path, options);
  };

  const report = await collect(seedEnv, roomMock.io, [
    "--gates=4",
    "--seed",
    "--await-human-approval",
  ]);
  const [gate] = report.gates;
  assert.equal(report.ok, false);
  assert.equal(gate.status, "blocked", gate.error ?? report.error);
  assert.equal(gate.blocker, "awaiting_human_approval");
  assert.equal(roomMock.approvals.length, 0);
  assert.equal(roomMock.publications.length, 0);
  assert.deepEqual(roomMock.releases, Array(6).fill(7));
  assert.equal(syncCalls.length, 3);
  assert.equal(gate.evidence.awaiting_human_approval, true);
  assert.equal(gate.evidence.live_sync_handshake, true);
  assert.equal(gate.evidence.pre_approval_gate, true);
  assert.deepEqual(Object.keys(gate.evidence.seeded), ["screenwriting", "design", "content"]);
  for (const kind of ["screenwriting", "design", "content"]) {
    assert.equal(gate.evidence[kind], true);
  }
  const md = renderMarkdownReport(report);
  assert.match(md, /\| awaiting_human_approval \| true \|/);
  assert.match(md, /\| live_sync \| true \|/);

  for (const [faultKind, patch] of [
    [
      "seed_pre_approval_fountain",
      (p) => p.endsWith("/fountain") && text("Title: leaked\n\n", "text/plain"),
    ],
    [
      "seed_pre_approval_calendar",
      (p) =>
        p.endsWith("/calendar") &&
        json({
          title: `placeholder-${run}-content`,
          version: { version: 1, approved_by: null },
          destination: "local",
          posts: [{ status: "published" }, { status: "published" }],
        }),
    ],
    [
      "seed_sync",
      (p) =>
        p.endsWith("/sync") &&
        json({ changed: true, state_vector: "AA==", update: "AAA=", epoch: 0, seq: 3 }),
    ],
  ]) {
    const faulty = seedRoom();
    const orig = faulty.io.override;
    faulty.io.override = (path, options) => {
      const patched = patch(path, options);
      if (patched) return patched;
      if (path.endsWith("/sync"))
        return json({ state_vector: "AA==", update: "AAA=", epoch: 0, seq: 3 });
      if (path.endsWith("/fountain"))
        return globalThis.Response.json({ error: { code: "APPROVAL_REQUIRED" } }, { status: 409 });
      return orig(path, options);
    };
    const res = await collect(seedEnv, faulty.io, [
      "--gates=4",
      "--seed",
      "--await-human-approval",
    ]);
    assert.equal(res.gates[0].status, "failed", faultKind);
    assert.equal(res.gates[0].error, faultKind);
    assert.equal(faulty.approvals.length, 0);
  }
});

test("--verify-specialist checks live /sync and specialist views and promotes Gate 4 to pass", async () => {
  const m = mock();
  const syncCalls = withSpecialistRoutes(m, m.data.details);
  const report = await collect(env, m.io, ["--gates=4", "--verify-specialist"]);
  const [gate] = report.gates;
  assert.equal(report.ok, true, gate.error);
  assert.equal(gate.status, "pass");
  assert.equal(gate.blocker, null);
  assert.equal(syncCalls.length, 3);
  assert.equal(gate.evidence.live_sync, true);
  assert.deepEqual(gate.evidence.specialist_views, {
    screenwriting: true,
    design: true,
    content: true,
  });
  assert.deepEqual(gate.evidence.human_approved_by, {
    screenwriting: human,
    design: human,
    content: human,
  });
  const md = renderMarkdownReport(report);
  assert.match(md, /\| 4 \| collaboration \| pass \| - \|/);
  assert.match(md, /\| specialist_views \| screenwriting=true, design=true, content=true \|/);
  assert.match(md, new RegExp(`screenwriting=${human}`));

  for (const [faultOpts, expectedError] of [
    [{ syncFault: "changed" }, "screenwriting_live_sync"],
    [{ syncFault: "bad_base64" }, "screenwriting_live_sync"],
    [{ syncFault: "stale_seq" }, "screenwriting_live_sync"],
    [{ fountainFault: "wrong_title" }, "screenwriting_view"],
    [{ boardFault: "missing_image" }, "design_view"],
    [{ boardFault: "empty" }, "design_view"],
    [{ boardFault: "wrong_version" }, "design_view"],
    [{ calendarFault: "approved" }, "content_view"],
    [{ destinationFault: "remote" }, "content_view"],
    [{ pubActorFault: agents.push }, "content_view"],
  ]) {
    const bad = mock();
    withSpecialistRoutes(bad, bad.data.details, faultOpts);
    const failed = await collect(env, bad.io, ["--gates=4", "--verify-specialist"]);
    assert.equal(failed.ok, false);
    assert.equal(failed.gates[0].status, "failed");
    assert.equal(failed.gates[0].error, expectedError, JSON.stringify(faultOpts));
    assert.equal(failed.gates[0].evidence.live_sync, undefined);
  }
});
