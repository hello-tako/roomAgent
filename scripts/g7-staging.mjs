import { seedSpecialist } from "./g7-seed.mjs";
import { setTimeout as pause } from "node:timers/promises";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const modes = { push: 10000, stream: 10000, hosted_runner: 10000, bridge: 15000 };
const consoleOrigin = "https://console-staging.kumiro.dev";
const id = (value, prefix) =>
  typeof value === "string" && new RegExp(`^${prefix}_[0-9a-f]{32}$`).test(value);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
class EvidenceError extends Error {}
function check(condition, code) {
  if (!condition) throw new EvidenceError(code);
}
const reason = (error) =>
  error instanceof EvidenceError ? error.message : "transport_or_schema_error";

const providers = ["telegram", "slack", "discord"];
function options(args) {
  let selected,
    skip,
    seed = false;
  for (const arg of args) {
    if (arg.startsWith("--gates=") && !selected) {
      const list = arg.slice(8);
      check(/^[1-5](,[1-5])*$/.test(list), "invalid_gates");
      selected = list.split(",").map(Number);
      check(new Set(selected).size === selected.length, "duplicate_gate");
    } else if (arg.startsWith("--skip-providers=") && !skip) {
      skip = arg.slice("--skip-providers=".length).split(",");
      check(
        skip.every((p) => providers.includes(p)) && new Set(skip).size === skip.length,
        "invalid_providers",
      );
    } else if (arg === "--seed" && !seed) seed = true;
    else throw new EvidenceError("invalid_options");
  }
  selected ??= [1, 2, 3, 4, 5];
  check(!skip || selected.includes(1), "skip_requires_gate_1");
  check(!seed || (selected.length === 1 && selected[0] === 4), "seed_requires_gate_4_only");
  return { selected, skip: skip ?? [], seed };
}

function config(env, { selected, skip, seed }) {
  const needs = (n) => selected.includes(n);
  check(env.G7_OBSERVE === "staging", "set_G7_OBSERVE");
  if (selected.length === 1 && needs(5)) return {};
  const api = env.G7_API_URL;
  check(api === "https://api-staging.kumiro.dev", "invalid_G7_API_URL");
  const org = env.G7_ORG_ID,
    room = env.G7_ROOM_ID,
    run = env.G7_RUN;
  check(id(org, "org") && id(room, "room"), "invalid_org_or_room");
  if (seed || needs(1) || needs(2) || needs(3))
    check(typeof run === "string" && /^[a-z0-9-]{12,48}$/.test(run), "invalid_G7_RUN");
  const tokens = [env.G7_HUMAN_TOKEN];
  if (needs(1)) tokens.push(env.G7_PAT, env.G7_OAUTH_TOKEN, env.G7_MCP_TOKEN);
  const agents = Object.fromEntries(
    Object.keys(modes).map((mode) => [mode, env[`G7_${mode.toUpperCase()}_ID`]]),
  );
  const ids = needs(2)
    ? Object.values(agents)
    : [
        ...(needs(1) ? [agents.push, agents.stream] : []),
        ...(needs(3) ? [agents.hosted_runner] : []),
      ];
  const artifacts = {
    screenwriting: env.G7_SCREENWRITING_ID,
    design: env.G7_DESIGN_ID,
    content: env.G7_CONTENT_ID,
  };
  let team;
  if (seed) {
    check(
      env.G7_SEED === `${room}/${run}` && Object.values(artifacts).every((v) => v === undefined),
      "invalid_G7_SEED",
    );
    team = ["AUTHOR1", "AUTHOR2", "REVIEWER"].map((role) => ({
      id: env[`G7_${role}_ID`],
      token: env[`G7_${role}_TOKEN`],
    }));
    for (const member of team) {
      ids.push(member.id);
      tokens.push(member.token);
    }
  }
  check(
    tokens.every((t) => typeof t === "string" && /^[\w.-]{12,256}$/.test(t)) &&
      new Set(tokens).size === tokens.length,
    "invalid_credentials",
  );
  check(
    ids.every((x) => id(x, "emp")) && new Set(ids).size === ids.length,
    "invalid_or_reused_agents",
  );
  const samples = env.G7_SAMPLES ?? "30";
  const send = needs(2) && env.G7_SEND !== undefined;
  const sender = env.G7_SENDER_ID,
    sourceBridge = env.G7_SOURCE_BRIDGE_ID;
  if (needs(2)) {
    check(/^(?:[2-9]\d|100)$/.test(samples), "invalid_G7_SAMPLES");
    check(!send || env.G7_SEND === `${room}/${run}`, "invalid_G7_SEND");
    check(
      (sender === undefined || id(sender, "usr")) &&
        (sourceBridge === undefined || id(sourceBridge, "chb")) &&
        [send, sender, sourceBridge].filter(Boolean).length <= 1,
      "invalid_source",
    );
  }
  return {
    send,
    sender,
    sourceBridge,
    skip,
    team,
    api,
    org,
    room,
    run,
    human: tokens[0],
    pat: tokens[1],
    oauth: tokens[2],
    mcp: tokens[3],
    agents,
    samples: Number(samples),
    artifacts,
    base: `/orgs/${org}/rooms/${room}`,
  };
}

// Only GETs to fixed staging origins. Never expose a response, a header or a native error.
function reader(c, request) {
  return async (path, token, type = "application/json", extra = {}) => {
    const web = type === "text/html";
    check(!web || !token, "unexpected_console_auth");
    const headers = { accept: type, ...extra };
    if (token) headers.authorization = `Bearer ${token}`;
    const signal = AbortSignal.timeout(10000);
    try {
      const res = await request((web ? consoleOrigin : c.api) + path, {
        method: "GET",
        headers,
        redirect: "error",
        signal,
        cache: "no-store",
      });
      check(res.status === 200 && !res.redirected, `http_${Number(res.status)}`);
      check(res.headers.get("content-type")?.split(";")[0] === type, "unexpected_content_type");
      const data = type === "application/json" ? await res.json() : await res.text();
      check(data && !data.error, "invalid_response");
      return data;
    } catch (error) {
      if (error instanceof EvidenceError) throw error;
      throw new EvidenceError(
        signal.aborted || error?.name === "TimeoutError"
          ? "request_timeout"
          : "request_or_decode_error",
      );
    }
  };
}

function timestamp(value) {
  const ms = Date.parse(value);
  check(Number.isFinite(ms) && new Date(ms).toISOString() === value, "invalid_timestamp");
  return ms;
}

export function p95(values) {
  check(values.length && values.every((x) => Number.isSafeInteger(x) && x >= 0), "invalid_samples");
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
}

function stimulus({ agents, run }, index) {
  return `G7 ${run} ${index} ${Object.values(agents)
    .map((emp) => `@${emp}`)
    .join(" ")}`;
}

// delivery.updated is transient. A REST snapshot may already say working/done.
// Keep the first observed seen per (room socket, trigger seq, event ID, employee).
const sampleMs = 30000;
export function series({ agents, run, samples, source, sender }, human, head) {
  let externalSender;
  const rows = Array.from({ length: samples }, () => ({
    seen: {},
    errors: {},
    replies: new Set(),
    done: new Set(),
  }));
  let count = 0,
    lastSeq = head,
    failure;
  function missing(row, mode) {
    if (!row.seq) return "trigger";
    if (row.seen[mode] === undefined) return "seen";
    if (!row.replies.has(mode)) return "reply";
    if (!row.done.has(mode)) return "done";
  }
  function fail(row, mode, code) {
    row.errors[mode] ??= code;
    failure ??= code.startsWith("timeout") ? "incomplete_observation" : `${mode}_${code}`;
  }
  function expire(n) {
    const row = rows[n - 1];
    count = Math.max(count, n);
    for (const mode of Object.keys(modes)) {
      const field = missing(row, mode);
      if (field) fail(row, mode, `timeout_${field}`);
    }
  }
  const target = new Map(Object.entries(agents).map(([mode, emp]) => [emp, mode]));
  const prefix = `G7 ${run} `;
  function confirm(n, event) {
    const row = rows[n - 1];
    if (row.event) check(row.event === event, "unexpected_trigger_id");
    row.expected = event;
  }
  function accept({ type, data, seq, event_id }) {
    let body;
    if (type === "message.created" && data.actor_type === "human" && data.body.startsWith(prefix)) {
      check(!source && data.actor_id === (sender ?? human), "unexpected_trigger");
      body = data.body;
    }
    if (
      source &&
      type === "message.created" &&
      data.actor_type === "external_chat" &&
      data.body.includes(prefix)
    ) {
      const label = `[${source.platform}/${data.external_sender}]: `;
      check(
        data.bridge_id === source.id &&
          data.platform === source.platform &&
          data.actor_id === `bridge:${source.platform}:${source.id}` &&
          data.bridge_employee_id === source.employee_id &&
          data.bridge_allow_agent_trigger === true &&
          typeof data.external_sender === "string" &&
          data.external_sender.trim() &&
          (!externalSender || externalSender === data.external_sender) &&
          data.body.startsWith(label + prefix),
        "unexpected_trigger",
      );
      externalSender = data.external_sender;
      body = data.body.slice(label.length);
    }
    if (body) {
      const index = Number(body.slice(prefix.length).split(" ")[0]);
      const row = rows[index - 1];
      check(row && body === stimulus({ agents, run }, index), "unexpected_trigger");
      if (row.expected) check(row.expected === event_id, "unexpected_trigger_id");
      if (index <= count && !row.seq && row.expected) return; // Expired before socket echo.
      check(index > count, "unexpected_trigger");
      check(
        positive(seq) &&
          seq > lastSeq &&
          id(event_id, "evt") &&
          !rows.some((r) => r.event === event_id),
        "replayed_trigger",
      );
      while (count < index - 1) expire(count + 1);
      Object.assign(row, { seq, event: event_id, at: timestamp(data.at) });
      lastSeq = seq;
      count = index;
      return index;
    }
    if (type === "delivery.updated") {
      const mode = target.get(data.employee_id);
      const row = rows.find((r) => r.seq === data.target_seq);
      if (!row?.seq || !mode) return;
      check(row.event === data.target_event_id, "receipt_event_mismatch");
      if (row.errors[mode] || data.status === "delivered") return;
      if (data.status === "failed") return fail(row, mode, "failed");
      const ms = timestamp(data.at) - row.at;
      check(ms >= 0, "negative_latency");
      if (ms >= sampleMs && missing(row, mode)) return fail(row, mode, "timeout_ack");
      if (data.status === "seen") {
        row.seen[mode] ??= ms;
      } else {
        check(["working", "done"].includes(data.status), "invalid_status");
        if (!(row.seen[mode] <= ms)) return fail(row, mode, "missing_seen");
        if (data.status === "done") row.done.add(mode);
      }
    }
    if (type === "message.created" && data.actor_type === "employee" && target.has(data.actor_id)) {
      const mode = target.get(data.actor_id);
      const row = rows.find((r) =>
        mode === "bridge"
          ? data.idempotency_key === `brg_${r.seq}_${data.actor_id.slice(-12)}`
          : data.reply_to_seq === r.seq,
      );
      if (!row?.seq || row.errors[mode]) return;
      if (row.seen[mode] === undefined) return fail(row, mode, "missing_seen");
      check(
        mode !== "hosted_runner" ||
          data.idempotency_key === `hrun_${row.seq}_${data.actor_id.slice(-16)}`,
        "runner_reply_mismatch",
      );
      const ms = timestamp(data.at) - row.at;
      check(
        positive(seq) &&
          seq > row.seq &&
          id(event_id, "evt") &&
          data.body.trim() &&
          ms >= row.seen[mode],
        "invalid_reply",
      );
      if (ms >= sampleMs && !row.replies.has(mode)) return fail(row, mode, "timeout_reply");
      row.replies.add(mode);
    }
  }
  function summary() {
    return Object.entries(modes).map(([mode, limit_ms]) => {
      const seen_ms = rows.map((r) => r.seen[mode] ?? null);
      const replies = rows.filter((r) => r.replies.has(mode)).length;
      const done = rows.filter((r) => r.done.has(mode)).length;
      const outcomes = rows.map(
        (r) =>
          r.errors[mode] ??
          (missing(r, mode) ? "incomplete" : r.seen[mode] >= limit_ms ? "slow" : "ok"),
      );
      const p95_ms =
        seen_ms.includes(null) || rows.some((r) => r.errors[mode]) ? null : p95(seen_ms);
      return {
        mode,
        limit_ms,
        seen_ms,
        outcomes,
        replies,
        done,
        p95_ms,
        within_limit:
          p95_ms !== null && replies === samples && done === samples && p95_ms < limit_ms,
      };
    });
  }
  return {
    accept,
    summary,
    confirm,
    expire,
    failure: () => failure,
    count: () => count,
    triggers: () =>
      rows
        .slice(0, count)
        .map(({ seq, at }) => (seq ? { seq, at: new Date(at).toISOString() } : null)),
    settled: () =>
      count === samples &&
      rows.every((r) => Object.keys(modes).every((m) => r.errors[m] || !missing(r, m))),
  };
}

async function observe(c, head, io, evidence, timeoutMs) {
  const ws = io.socket(c.api.replace("https:", "wss:") + c.base + "/socket");
  const stop = new globalThis.AbortController();
  let tracker,
    timer,
    sent = 0,
    confirmed = 0;
  const deadlines = [];
  async function drive(schedule) {
    for (let n = 1; n <= c.samples; n++) {
      if (n > 1) await io.pause(sampleMs, undefined, { signal: stop.signal });
      if (stop.signal.aborted) return;
      if (n > 1) tracker.expire(n - 1);
      sent = n;
      schedule(n);
      const res = await io.fetch(c.api + c.base + "/messages", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]),
        headers: {
          authorization: `Bearer ${c.human}`,
          "content-type": "application/json",
          "x-idempotency-key": `g7_${c.run}_${n}`,
        },
        body: JSON.stringify({ body: stimulus(c, n) }),
      });
      check(res.status === 201 && !res.redirected, "stimulus_rejected");
      const result = await res.json();
      check(
        result.duplicate === false &&
          result.event?.data?.body === stimulus(c, n) &&
          id(result.event.event_id, "evt"),
        "stimulus_mismatch",
      );
      confirmed = n;
      tracker.confirm(n, result.event.event_id);
    }
  }
  try {
    await new Promise((resolve, reject) => {
      const fail = (code) => reject(new EvidenceError(code));
      const finish = () => {
        if ((!c.send || confirmed === c.samples) && tracker.settled()) resolve();
      };
      function schedule(n) {
        deadlines.push(
          setTimeout(() => {
            tracker.expire(n);
            finish();
          }, io.sampleMs ?? sampleMs),
        );
      }
      timer = setTimeout(() => fail("socket_handshake_timeout"), 10000);
      ws.onclose = ws.onerror = () => fail("socket_lost");
      ws.onopen = () => {
        try {
          ws.send(
            JSON.stringify({
              v: 1,
              type: "session.hello",
              last_seen_seq: head,
              data: { actor_type: "human", token: c.human },
            }),
          );
        } catch {
          fail("hello_failed");
        }
      };
      ws.onmessage = ({ data }) => {
        try {
          const frame = JSON.parse(data);
          check(frame.v === 1 && frame.data && typeof frame.type === "string", "invalid_frame");
          check(!["error", "session.revoked"].includes(frame.type), "socket_rejected");
          if (frame.type === "session.ready") {
            const user = frame.data.user_id;
            check(
              !tracker &&
                frame.data.actor_type === "human" &&
                id(user, "usr") &&
                Number.isSafeInteger(frame.seq) &&
                frame.seq >= head,
              "invalid_ready",
            );
            check(c.sender !== user, "sender_is_observer");
            tracker = series(c, user, frame.seq);
            clearTimeout(timer);
            timer = setTimeout(() => {
              for (let n = 1; n <= c.samples; n++) tracker.expire(n);
              fail(tracker.failure() ?? "incomplete_observation");
            }, timeoutMs);
            io.ready();
            if (c.send) drive(schedule).then(finish, reject);
          } else if (tracker) {
            const index = tracker.accept(frame);
            if (c.send) check(tracker.count() <= sent, "unrequested_trigger");
            else if (index) schedule(index);
            finish();
          }
        } catch (error) {
          fail(reason(error));
        }
      };
    });
  } finally {
    clearTimeout(timer);
    deadlines.forEach(clearTimeout);
    stop.abort();
    ws.onmessage = ws.onopen = ws.onerror = ws.onclose = null;
    ws.close();
    if (tracker) {
      evidence.triggers = tracker.triggers();
      evidence.metrics = tracker.summary();
    }
  }
  if (tracker.failure()) throw new EvidenceError(tracker.failure());
  check(
    evidence.metrics.every((m) => m.within_limit),
    "p95_threshold",
  );
}

function members(c, snapshot, allowEmpty = false) {
  check(
    snapshot.room_id === c.room &&
      (positive(snapshot.head_seq) || (allowEmpty && snapshot.head_seq === 0)) &&
      snapshot.room?.status === "active",
    "wrong_room_or_empty",
  );
  check(Array.isArray(snapshot.members) && Array.isArray(snapshot.presence), "missing_membership");
  return new Set(snapshot.members.map((m) => m.employee_id));
}

async function automation(c, get, snapshot, evidence, io) {
  function verify(snap) {
    const joined = members(c, snap);
    for (const [mode, emp] of Object.entries(c.agents)) {
      const rows = snap.presence.filter((p) => p.employee_id === emp);
      check(
        joined.has(emp) && rows.length === 1 && rows[0].delivery_mode === mode,
        `${mode}_membership_or_mode`,
      );
    }
  }
  verify(snapshot);
  const agentBase = `/orgs/${c.org}/agents/`;
  const push = await get(agentBase + c.agents.push + "/push-targets", c.human);
  check(
    push.targets.some((t) => t.status === "active" && t.kind === "webhook"),
    "no_push_target",
  );
  const { runner } = await get(agentBase + c.agents.hosted_runner + "/runner", c.human);
  check(runner?.status === "active" && runner.employee_id === c.agents.hosted_runner, "no_runner");
  if (c.sourceBridge) {
    const { bridges } = await get(c.base + "/chat-bridges", c.human);
    c.source = bridges.find((b) => b.id === c.sourceBridge);
    check(
      c.source?.status === "active" &&
        c.source.room_id === c.room &&
        c.source.allow_agent_trigger === true &&
        providers.includes(c.source.platform) &&
        !c.skip.includes(c.source.platform) &&
        members(c, snapshot).has(c.source.employee_id),
      "invalid_source_bridge",
    );
  }
  evidence.source =
    c.source?.platform ??
    (c.send ? "observer_post" : c.sender ? "external_human" : "passive_human");
  await observe(c, snapshot.head_seq, io, evidence, io.timeoutMs ?? c.samples * 60000);
  verify(await get(c.base + "/snapshot", c.human));
}

async function gateway(c, get, snapshot, evidence) {
  const joined = members(c, snapshot);
  const spec = await get("/v1/openapi.json");
  const path = spec.paths?.["/v1/rooms/{roomId}/messages"];
  check(
    spec.openapi === "3.1.0" &&
      spec.servers?.[0]?.url === c.api &&
      path?.get?.operationId === "listRoomMessages" &&
      path.post?.operationId === "postRoomMessage",
    "openapi_contract",
  );
  const oauth = await get("/.well-known/oauth-authorization-server");
  const resource = await get("/.well-known/oauth-protected-resource");
  check(
    resource.resource === c.api + "/mcp" &&
      oauth.issuer === c.api &&
      oauth.code_challenge_methods_supported?.includes("S256"),
    "oauth_discovery",
  );
  evidence.discovery = true;
  const pat = await get("/v1/me", c.pat);
  const connector = await get("/v1/me", c.oauth);
  for (const [actor, kind] of [
    [pat, "bot_pat"],
    [connector, "oauth_access"],
  ]) {
    check(
      actor.token_kind === kind &&
        actor.org_id === c.org &&
        actor.actor_type === "employee" &&
        joined.has(actor.actor_id),
      `${kind}_membership`,
    );
  }
  const coding = c.agents.stream;
  check(
    pat.actor_id === c.agents.push &&
      id(connector.actor_id, "emp") &&
      !Object.values(c.agents).includes(connector.actor_id),
    "identity_mismatch",
  );
  const history = await get(`/v1/rooms/${c.room}/messages?limit=100`, c.pat);
  check(history.room_id === c.room && Array.isArray(history.events), "history_mismatch");
  const marker = `G7-${c.run}`;
  const messages = history.events.filter(
    (e) => e.type === "message.created" && positive(e.seq) && id(e.event_id, "evt"),
  );
  const sent = [coding, connector.actor_id, pat.actor_id].map((emp) =>
    messages.find(
      (e) => e.data.actor_type === "employee" && e.data.actor_id === emp && e.data.body === marker,
    ),
  );
  check(sent.every(Boolean), "missing_shared_messages");
  evidence.pat_read = true;
  for (const [emp, token, label] of [
    [coding, c.mcp, "coding"],
    [connector.actor_id, c.oauth, "connector"],
  ]) {
    const since = Math.min(...sent.map((e) => e.seq)) - 1;
    const stream = await get(
      `/mcp?room_id=${c.room}&since_seq=${since}&max_duration_ms=500`,
      token,
      "text/event-stream",
      { "x-employee-id": emp },
    );
    const [hello, ...events] = stream
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));
    check(
      hello?.room_id === c.room && hello.employee_id === emp && hello.since_seq === since,
      `${label}_ready`,
    );
    check(
      sent.every((msg) =>
        events.some(
          (e) =>
            e.method === "notifications/kumiro.room_event" &&
            e.params?.room_id === c.room &&
            e.params.event?.event_id === msg.event_id &&
            e.params.event.seq === msg.seq &&
            e.params.event.data.body === marker,
        ),
      ),
      `${label}_read`,
    );
    evidence[label] = true;
  }
  const card = await get(`/orgs/${c.org}/agents/${coding}/.well-known/agent-card.json`, c.pat);
  check(
    card.protocolVersion === "1.0" &&
      card.url === `${c.api}/orgs/${c.org}/a2a` &&
      card.capabilities?.pushNotifications === true,
    "a2a_card",
  );
  evidence.a2a_card = true;
  const required = providers.filter((p) => !c.skip.includes(p));
  if (!required.length) return;
  const { bridges } = await get(c.base + "/chat-bridges", c.human);
  for (const platform of required) {
    check(
      bridges.some(
        (b) =>
          b.room_id === c.room &&
          b.status === "active" &&
          b.platform === platform &&
          joined.has(b.employee_id) &&
          messages.some(
            ({ data: d }) =>
              d.actor_type === "external_chat" &&
              d.bridge_id === b.id &&
              d.platform === platform &&
              d.bridge_employee_id === b.employee_id &&
              d.body.endsWith(`: ${marker}`),
          ),
      ),
      `${platform}_inbound`,
    );
    evidence[platform] = true;
  }
}

async function operations(c, get, snapshot, evidence) {
  const joined = members(c, snapshot);
  const ops = (path) => get(`${c.base}/ops/${path}`, c.human);
  const { tasks } = await ops("board");
  const task = tasks.find((t) => t.title === `G7-${c.run}`);
  check(
    task &&
      id(task.task_id, "task") &&
      joined.has(task.assignee_id) &&
      Number.isFinite(task.rank) &&
      Array.isArray(task.blocked_by) &&
      task.depends_on.some(
        (parent) => task.blocked_by.includes(parent) && snapshot.tasks.some((p) => p.id === parent),
      ) &&
      snapshot.tasks.some(
        (t) =>
          t.id === task.task_id && t.state === task.status && t.assignee_id === task.assignee_id,
      ),
    "board_fixture",
  );
  timestamp(task.due_at);
  evidence.board_dependency = true;
  const { notes } = await ops(`notes?q=G7-${c.run}`);
  check(
    notes.some((n) => n.id && n.body === `G7-${c.run}`),
    "note_search",
  );
  evidence.search = true;
  const audit = await ops("audit");
  check(
    audit.events.some(
      (e) =>
        e.action === "board.update" &&
        e.subject === task.task_id &&
        (id(e.actor_id, "usr") || joined.has(e.actor_id)),
    ),
    "board_audit",
  );
  evidence.board_audit = true;
  const { budget } = await ops("budget");
  const { room, agents, period_key } = await ops("usage");
  const cents = budget?.monthly_budget_cents;
  check(Number.isSafeInteger(cents) && cents > 0, "room_budget_required");
  check(/^\d{4}-(0[1-9]|1[0-2])$/.test(period_key) && Array.isArray(agents), "invalid_usage");
  check(
    agents.some(
      (a) => a.employee_id === c.agents.hosted_runner && a.runs > 0 && a.prompt_tokens > 0,
    ) &&
      agents.every((a) => id(a.employee_id, "emp")) &&
      new Set(agents.map((a) => a.employee_id)).size === agents.length,
    "runner_usage_required",
  );
  for (const field of ["runs", "prompt_tokens", "completion_tokens", "cost_cents"]) {
    const cost = field === "cost_cents";
    check(
      [room, ...agents].every(
        (a) => (cost ? Number.isFinite(a[field]) : Number.isSafeInteger(a[field])) && a[field] >= 0,
      ),
      "invalid_usage",
    );
    const sum = agents.reduce((total, a) => total + a[field], 0);
    // The API rounds room and employee costs independently to four decimal places.
    check(
      Math.abs(sum - room[field]) <= (cost ? (agents.length + 1) * 0.00005 + 1e-9 : 0),
      "usage_mismatch",
    );
  }
  check(room.cost_cents <= cents, "room_budget_exceeded");
  evidence.room_usage = true;
  const { approvals } = await ops("approvals");
  check(
    approvals.some(
      (a) =>
        a.actor_id === c.agents.hosted_runner &&
        a.action === "runner" &&
        a.status === "consumed" &&
        id(a.decided_by, "usr"),
    ),
    "missing_runner_approval",
  );
  evidence.runner_approval = true;
  const prefs = await ops("notifications");
  check(
    typeof prefs.email === "boolean" &&
      typeof prefs.web_push === "boolean" &&
      (prefs.telegram === false || typeof prefs.telegram === "string"),
    "notification_preferences",
  );
  evidence.notification_preferences = true;
}

const actorId = (value) => id(value, "emp") || id(value, "usr");

function sameAuthors(snapshot, history) {
  if (!Array.isArray(snapshot) || !Array.isArray(history)) return false;
  const authors = new Set(snapshot);
  return (
    authors.size === snapshot.length &&
    authors.size === history.length &&
    authors.size === new Set(history).size &&
    history.every((author) => actorId(author) && authors.has(author))
  );
}

function matchesHistory(v, versions) {
  const rows = versions.filter((r) => r.version === v.version);
  if (rows.length !== 1) return false;
  const [row] = rows;
  return (
    ["seq", "sha256", "actor_id", "reviewed_by", "review", "approved_by", "approved_role"].every(
      (key) => row[key] === v[key],
    ) &&
    sameAuthors(v.contributors, row.contributors) &&
    sameAuthors(v.proposal_authors, row.proposal_authors)
  );
}

// Room roles have no list endpoint. Read the newest assignment per human, paging
// backwards only as needed. A template creator starts as a member.
function roomRoles(c, get) {
  const roles = new Map();
  let before = Number.MAX_SAFE_INTEGER;
  return async (user) => {
    while (!roles.has(user) && before) {
      const query = before === Number.MAX_SAFE_INTEGER ? "" : `?before=${before}`;
      const { events } = await get(`${c.base}/ops/audit${query}`, c.human);
      for (const { action, subject, actor_id } of events) {
        if (action === "room.create_from_template" && !roles.has(actor_id))
          roles.set(actor_id, "member");
        if (action.startsWith("role.") && !roles.has(subject)) roles.set(subject, action.slice(5));
      }
      if (events.length < 100) before = 0;
      else {
        const cursor = events.at(-1).id;
        check(positive(cursor) && cursor < before, "invalid_audit_cursor");
        before = cursor;
      }
    }
    return roles.get(user);
  };
}

async function collaboration(c, get, snapshot, evidence, io) {
  const joined = members(c, snapshot, true);
  const { members: humans } = await get(`/v1/orgs/${c.org}/members`, c.human);
  const active = new Map(
    humans.filter((m) => m.status === "active").map((m) => [m.user_id, m.role]),
  );
  const role = roomRoles(c, get);
  const employee = (author) => id(author, "emp") && joined.has(author);
  async function reviewer(user) {
    if (employee(user)) return true;
    if (!id(user, "usr") || !active.has(user)) return false;
    return active.get(user) === "owner" || ["member", "approver"].includes(await role(user));
  }
  if (c.team) {
    check(
      c.team.every(({ id }) => employee(id)),
      "seed_membership",
    );
    evidence.seeded = {};
  }
  for (const kind of Object.keys(c.artifacts)) {
    const artifactId = c.team
      ? await seedSpecialist(
          c,
          kind,
          { get, request: io.fetch, check, id, sameAuthors },
          evidence.seeded,
        )
      : c.artifacts[kind];
    check(id(artifactId, "art"), `${kind}_id`);
    const path = `${c.base}/ops/artifacts/${artifactId}`;
    const { artifact: a } = await get(path, c.human);
    const n = a.canonical_version;
    check(
      a.id === artifactId && a.type === kind && positive(n) && a.approved_version === n,
      `${kind}_approval`,
    );
    const revision = `${path}/versions/${n}`;
    const { version: v, type, title } = await get(revision, c.human);
    // Closed proposals can be truncated or pruned. Only the immutable version
    // attributes accepted work and sync edits to this specific submission.
    check(
      type === kind &&
        title === a.title &&
        v.version === n &&
        v.seq === a.seq &&
        v.review === "PASS" &&
        /^[a-f0-9]{64}$/.test(v.sha256) &&
        matchesHistory(v, a.versions) &&
        actorId(v.actor_id) &&
        v.proposal_authors.every((author) => v.contributors.includes(author)) &&
        v.proposal_authors.filter(employee).length >= 2 &&
        v.reviewed_by !== v.actor_id &&
        !v.contributors.includes(v.reviewed_by) &&
        (await reviewer(v.reviewed_by)) &&
        id(v.approved_by, "usr") &&
        v.approved_by !== v.reviewed_by &&
        v.approved_by !== v.actor_id &&
        !v.contributors.includes(v.approved_by) &&
        active.has(v.approved_by) &&
        (v.approved_role === "owner"
          ? active.get(v.approved_by) === "owner"
          : v.approved_role === "approver" && (await role(v.approved_by)) === "approver"),
      `${kind}_version_review_approval`,
    );
    evidence[kind] = true;
  }
}

async function consoleShell(c, get, snapshot, evidence) {
  const html = await get("/app/", null, "text/html");
  check(
    /<meta\s+name="viewport"[^>]*width=device-width/i.test(html) &&
      /<div\s+id="root"/i.test(html) &&
      /<script\s+type="module"/i.test(html),
    "missing_console_shell",
  );
  check(/<meta name="kumiro-ui" content="v7"\s*\/?>/.test(html), "missing_v7_build");
  evidence.v7_build = true;
}

const gates = [
  ["agents", gateway, "client_onboarding_outbound_chat_and_a2a_roundtrip_unverified"],
  ["wake", automation, null],
  ["operations", operations, "operations_mutations_notifications_budget_and_lifecycle_unverified"],
  ["collaboration", collaboration, "live_lease_sync_and_specialist_views_unverified"],
  ["ux", consoleShell, "v7_onboarding_layout_and_browser_checks_pending"],
];

export async function collect(env, io, args = []) {
  const report = { ok: false, gates: [] };
  let c;
  try {
    const opts = options(args);
    report.gates = gates.flatMap(([name, , blocker], i) =>
      opts.selected.includes(i + 1)
        ? [
            {
              gate: i + 1,
              name,
              status: "blocked",
              blocker,
              evidence: i === 0 ? Object.fromEntries(opts.skip.map((p) => [p, "SKIPPED"])) : {},
            },
          ]
        : [],
    );
    c = config(env, opts);
  } catch (error) {
    return { ...report, error: reason(error) };
  }
  const results = report.gates;
  const get = reader(c, io.fetch);
  let snapshot;
  if (results.some((r) => r.gate !== 5)) {
    try {
      snapshot = await get(c.base + "/snapshot", c.human);
    } catch (error) {
      report.snapshot_error = reason(error);
    }
  }
  for (const i of [0, 2, 3, 4, 1]) {
    const result = results.find((r) => r.gate === i + 1);
    if (!result || (!snapshot && i !== 4)) continue;
    try {
      if (i === 1 && c.send)
        check(!results.some((g) => g.status === "failed"), "send_preflight_failed");
      const probe = gates[i][1];
      await probe(c, get, snapshot, result.evidence, io);
      if (c.team) result.blocker = "live_sync_and_human_review_unverified";
      if (!result.blocker) result.status = "pass";
    } catch (error) {
      result.status = "failed";
      result.error = reason(error);
    }
  }
  report.ok = results.every((r) => r.status === "pass");
  return report;
}

if (
  import.meta.main ??
  (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
) {
  const report = await collect(
    process.env,
    {
      fetch,
      pause,
      socket: (url) => new globalThis.WebSocket(url),
      ready: () => console.error("G7 observer ready"),
    },
    process.argv.slice(2),
  );
  console.log(JSON.stringify(report));
  process.exitCode = report.ok ? 0 : 1;
}
