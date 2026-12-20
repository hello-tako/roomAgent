import { seedSpecialist } from "./g7-seed.mjs";
import { setTimeout as pause } from "node:timers/promises";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
const repoRoot = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
function isBase64(value) {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  try {
    return globalThis.atob(value).length > 0;
  } catch {
    return false;
  }
}
function resolveWithExistingAncestor(targetPath) {
  let cur = resolve(targetPath);
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ""));
    cur = parent;
  }
  const realBase = existsSync(cur) ? realpathSync(cur) : cur;
  return tail.length > 0 ? resolve(realBase, ...tail) : realBase;
}
function validateOutputPath(rawPath) {
  check(
    typeof rawPath === "string" &&
      rawPath.trim().length > 0 &&
      rawPath === rawPath.trim() &&
      !rawPath.includes("\0") &&
      !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(rawPath) &&
      rawPath.isWellFormed(),
    "invalid_options",
  );
  check(!rawPath.split(/[\\/]+/).includes(".."), "invalid_options");
  const resolved = resolveWithExistingAncestor(rawPath);
  const rel = relative(repoRoot, resolved).replaceAll("\\", "/");
  const insideRepo = rel === "" || (!rel.startsWith("../") && rel !== "..");
  check(!insideRepo || /^artifacts(?:\/|$)/.test(rel), "invalid_options");
  return rawPath;
}
function validateSkipSecrets(skipReasons, env) {
  if (!skipReasons || !Object.keys(skipReasons).length) return;
  const secrets = [
    env.G7_HUMAN_TOKEN,
    env.G7_PAT,
    env.G7_OAUTH_TOKEN,
    env.G7_MCP_TOKEN,
    env.G7_REVIEWER_TOKEN,
    ...Object.entries(env)
      .filter(([k]) => /AUTHOR.*TOKEN/i.test(k))
      .map(([, v]) => v),
  ].filter((v) => typeof v === "string" && v.length > 0);
  for (const text of Object.values(skipReasons)) {
    check(!secrets.some((secret) => text.includes(secret)), "invalid_skip_reason");
  }
}
function options(args) {
  let selected,
    skip,
    seed = false,
    awaitHumanApproval = false,
    verifySpecialist = false,
    jsonOut,
    markdownOut;
  const skipReasons = {};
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
    } else if (arg.startsWith("--skip-reason=")) {
      const value = arg.slice("--skip-reason=".length);
      const sep = value.indexOf(":");
      check(sep > 0, "invalid_skip_reason");
      const provider = value.slice(0, sep);
      const rawReason = value.slice(sep + 1);
      check(
        providers.includes(provider) && !Object.hasOwn(skipReasons, provider),
        "invalid_skip_reason",
      );
      check(
        !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(rawReason) && rawReason.isWellFormed(),
        "invalid_skip_reason",
      );
      const trimmed = rawReason.trim();
      check(
        trimmed.length >= 3 &&
          trimmed.length <= 120 &&
          !trimmed.toLowerCase().includes("undefined"),
        "invalid_skip_reason",
      );
      skipReasons[provider] = trimmed;
    } else if (arg === "--seed" && !seed) seed = true;
    else if (arg === "--await-human-approval" && !awaitHumanApproval) awaitHumanApproval = true;
    else if (arg === "--verify-specialist" && !verifySpecialist) verifySpecialist = true;
    else if (arg.startsWith("--json-out=") && jsonOut === undefined)
      jsonOut = validateOutputPath(arg.slice("--json-out=".length));
    else if (arg.startsWith("--markdown-out=") && markdownOut === undefined)
      markdownOut = validateOutputPath(arg.slice("--markdown-out=".length));
    else throw new EvidenceError("invalid_options");
  }
  selected ??= [1, 2, 3, 4, 5];
  const reasonProviders = Object.keys(skipReasons);
  if (skip) {
    check(
      reasonProviders.every((p) => skip.includes(p)),
      "invalid_skip_reason",
    );
  }
  const effectiveSkip = skip ?? reasonProviders;
  check(effectiveSkip.length === 0 || selected.includes(1), "skip_requires_gate_1");
  check(
    !awaitHumanApproval || (seed && selected.length === 1 && selected[0] === 4),
    "invalid_options",
  );
  check(!seed || (selected.length === 1 && selected[0] === 4), "seed_requires_gate_4_only");
  check(!verifySpecialist || (selected.includes(4) && !seed), "invalid_options");
  return {
    selected,
    skip: effectiveSkip,
    skipReasons,
    seed,
    awaitHumanApproval,
    verifySpecialist,
    jsonOut,
    markdownOut,
  };
}

function config(env, { selected, skip, skipReasons, seed, awaitHumanApproval, verifySpecialist }) {
  validateSkipSecrets(skipReasons, env);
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
    awaitHumanApproval,
    verifySpecialist,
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

export function percentile(values, p) {
  check(
    Array.isArray(values) &&
      values.length > 0 &&
      values.every((x) => Number.isSafeInteger(x) && x >= 0) &&
      typeof p === "number" &&
      Number.isFinite(p) &&
      p > 0 &&
      p <= 1,
    "invalid_samples",
  );
  const index = Math.max(0, Math.min(values.length - 1, Math.ceil(values.length * p) - 1));
  return [...values].sort((a, b) => a - b)[index];
}

export function p50(values) {
  return percentile(values, 0.5);
}

export function p95(values) {
  return percentile(values, 0.95);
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
    reply: {},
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
      const ms = timestamp(data.at ?? data.created_at) - row.at;
      check(
        positive(seq) &&
          seq > row.seq &&
          id(event_id, "evt") &&
          data.body.trim() &&
          ms >= row.seen[mode],
        "invalid_reply",
      );
      if (ms >= sampleMs && !row.replies.has(mode)) return fail(row, mode, "timeout_reply");
      row.reply[mode] ??= ms;
      row.replies.add(mode);
    }
  }
  function summary() {
    return Object.entries(modes).map(([mode, limit_ms]) => {
      const seen_ms = rows.map((r) => r.seen[mode] ?? null);
      const reply_ms = rows.flatMap((r) => (r.reply[mode] === undefined ? [] : [r.reply[mode]]));
      const replies = rows.filter((r) => r.replies.has(mode)).length;
      const done = rows.filter((r) => r.done.has(mode)).length;
      const outcomes = rows.map(
        (r) =>
          r.errors[mode] ??
          (missing(r, mode) ? "incomplete" : r.seen[mode] >= limit_ms ? "slow" : "ok"),
      );
      const value =
        seen_ms.includes(null) || rows.some((r) => r.errors[mode]) ? null : p95(seen_ms);
      const seen_p50_ms = value === null ? null : p50(seen_ms);
      const reply_p50_ms = reply_ms.length === samples ? p50(reply_ms) : null;
      const reply_p95_ms = reply_ms.length === samples ? p95(reply_ms) : null;
      return {
        mode,
        limit_ms,
        seen_ms,
        outcomes,
        replies,
        done,
        p95_ms: value,
        seen_p50_ms,
        seen_p95_ms: value,
        reply_ms,
        reply_p50_ms,
        reply_p95_ms,
        within_limit: value !== null && replies === samples && done === samples && value < limit_ms,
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
  async function postJson(path, token, body) {
    const signal = AbortSignal.timeout(10000);
    try {
      const res = await io.fetch(c.api + path, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      check(res.status === 200 && !res.redirected, `http_${Number(res.status)}`);
      check(
        res.headers.get("content-type")?.split(";")[0] === "application/json",
        "unexpected_content_type",
      );
      const data = await res.json();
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
  }
  if (c.team) {
    check(
      c.team.every(({ id }) => employee(id)),
      "seed_membership",
    );
    evidence.seeded = {};
  }
  const specialistViews = {};
  const humanApprovedBy = {};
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
      a.id === artifactId &&
        a.type === kind &&
        positive(n) &&
        (c.awaitHumanApproval
          ? a.approved_version === null || a.approved_version === undefined
          : a.approved_version === n),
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
        (c.awaitHumanApproval
          ? v.approved_by === null && v.approved_role === null
          : id(v.approved_by, "usr") &&
            v.approved_by !== v.reviewed_by &&
            v.approved_by !== v.actor_id &&
            !v.contributors.includes(v.approved_by) &&
            active.has(v.approved_by) &&
            (v.approved_role === "owner"
              ? active.get(v.approved_by) === "owner"
              : v.approved_role === "approver" && (await role(v.approved_by)) === "approver")),
      `${kind}_version_review_approval`,
    );
    if (c.verifySpecialist) {
      const syncRes = await postJson(`${path}/sync`, c.human, {});
      check(
        syncRes.changed !== true &&
          syncRes.reset !== true &&
          Number.isSafeInteger(syncRes.seq) &&
          syncRes.seq >= a.seq &&
          (syncRes.epoch === undefined ||
            (Number.isSafeInteger(syncRes.epoch) && syncRes.epoch >= 0)) &&
          isBase64(syncRes.state_vector) &&
          isBase64(syncRes.update),
        `${kind}_live_sync`,
      );
      if (kind === "screenwriting") {
        const script = await get(`${revision}/fountain`, c.human, "text/plain");
        check(
          typeof script === "string" && script.startsWith(`Title: ${a.title}\n\n`),
          "screenwriting_view",
        );
      } else if (kind === "design") {
        const board = await get(`${revision}/board`, c.human);
        check(
          (board.title === undefined || board.title === a.title) &&
            board.version?.version === n &&
            (board.version?.sha256 === undefined || board.version.sha256 === v.sha256) &&
            Array.isArray(board.cards) &&
            board.cards.length >= 1 &&
            board.cards.every(
              (card) =>
                card?.image &&
                !card.image.missing &&
                (card.image.artifact_id === undefined || id(card.image.artifact_id, "art")) &&
                (card.image.version === undefined || positive(card.image.version)) &&
                (!card.image.media_type || card.image.media_type.startsWith("image/")) &&
                (!card.attachments ||
                  (Array.isArray(card.attachments) &&
                    card.attachments.every((att) => att && !att.missing))),
            ),
          "design_view",
        );
      } else {
        const cal = await get(`${revision}/calendar`, c.human);
        check(
          (cal.title === undefined || cal.title === a.title) &&
            cal.version?.version === n &&
            (cal.version?.sha256 === undefined || cal.version.sha256 === v.sha256) &&
            cal.destination === "local" &&
            Array.isArray(cal.posts) &&
            cal.posts.length >= 1 &&
            cal.posts.every(
              (post) =>
                post?.status === "published" &&
                id(post.publication?.actor_id, "usr") &&
                (post.publication?.region_id === undefined ||
                  post.region_id === undefined ||
                  post.publication.region_id === post.region_id),
            ),
          "content_view",
        );
      }
      specialistViews[kind] = true;
      humanApprovedBy[kind] = v.approved_by;
    }
    evidence[kind] = true;
  }
  if (c.awaitHumanApproval) {
    evidence.awaiting_human_approval = true;
    evidence.live_sync_handshake = true;
    evidence.pre_approval_gate = true;
  } else if (c.verifySpecialist) {
    evidence.live_sync = true;
    evidence.specialist_views = specialistViews;
    evidence.human_approved_by = humanApprovedBy;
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

const mdCell = (value) =>
  String(value ?? "-")
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replaceAll("|", "\\|");

export function renderMarkdownReport(report, meta = {}) {
  const lines = ["# Kumiro V7 Staging Gate Report", ""];
  const metaRows = [];
  if (typeof meta?.run === "string" && meta.run.trim()) metaRows.push(["run", meta.run.trim()]);
  if (typeof meta?.environment === "string" && meta.environment.trim())
    metaRows.push(["environment", meta.environment.trim()]);
  const generatedAt = meta?.generatedAt ?? meta?.generated_at;
  if (typeof generatedAt === "string" && generatedAt.trim())
    metaRows.push(["generated_at", generatedAt.trim()]);
  if (metaRows.length) {
    lines.push("| Metadata | Value |", "| --- | --- |");
    for (const [k, v] of metaRows) lines.push(`| ${mdCell(k)} | ${mdCell(v)} |`);
    lines.push("");
  }

  lines.push(
    "## Overall Status",
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| ok | \`${report?.ok === true ? "true" : "false"}\` |`,
    `| snapshot_error | ${report?.snapshot_error ? `\`${mdCell(report.snapshot_error)}\`` : "-"} |`,
    `| error | ${report?.error ? `\`${mdCell(report.error)}\`` : "-"} |`,
    "",
    "## Gate Summary",
    "",
    "| Gate | Name | Status | Blocker / Error |",
    "| --- | --- | --- | --- |",
  );

  const reportGates = Array.isArray(report?.gates) ? report.gates : [];
  if (!reportGates.length) {
    lines.push("| - | - | - | No gates executed |");
  } else {
    for (const g of reportGates) {
      const detail =
        g.error && g.blocker ? `${g.error} (${g.blocker})` : (g.error ?? g.blocker ?? "-");
      lines.push(
        `| ${mdCell(g.gate)} | ${mdCell(g.name)} | ${mdCell(g.status)} | ${mdCell(detail)} |`,
      );
    }
  }
  lines.push("");

  const gateByNum = new Map(reportGates.map((g) => [g.gate, g]));
  const gate1 = gateByNum.get(1);
  if (gate1) {
    const ev = gate1.evidence ?? {};
    lines.push(
      "## Gate 1: Agent Connectivity & Chat Platforms",
      "",
      "| Check | Status |",
      "| --- | --- |",
    );
    for (const key of ["discovery", "pat_read", "coding", "connector", "a2a_card"]) {
      lines.push(`| ${key} | ${ev[key] === true ? "pass" : "not_verified"} |`);
    }
    lines.push("", "| Platform | Status | Skip Reason |", "| --- | --- | --- |");
    for (const p of providers) {
      const status = ev[p] === "SKIPPED" ? "SKIPPED" : ev[p] === true ? "pass" : "not_verified";
      const skipReason = ev.skip_reasons?.[p] ?? "-";
      lines.push(`| ${p} | ${status} | ${mdCell(skipReason)} |`);
    }
    lines.push("");
  }

  const gate2 = gateByNum.get(2);
  if (gate2) {
    const ev = gate2.evidence ?? {};
    const sampleCount = Array.isArray(ev.triggers) ? ev.triggers.length : "-";
    lines.push(
      "## Gate 2: Wake Latency",
      "",
      `Source: \`${mdCell(ev.source ?? "-")}\` | Samples: ${mdCell(sampleCount)}`,
      "",
      "| Mode | Limit (ms) | Seen p50 | Seen p95 | Reply p50 | Reply p95 | Done | Within SLA |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const m of ev.metrics ?? []) {
      const seenP50 = m.seen_p50_ms ?? "-";
      const seenP95 = m.seen_p95_ms ?? m.p95_ms ?? "-";
      const replyP50 = m.reply_p50_ms ?? "-";
      const replyP95 = m.reply_p95_ms ?? "-";
      const done = Array.isArray(m.seen_ms)
        ? `${m.done ?? 0}/${m.seen_ms.length}`
        : (m.done ?? "-");
      const within = m.within_limit ? "yes" : "no";
      lines.push(
        `| ${mdCell(m.mode)} | ${mdCell(m.limit_ms)} | ${mdCell(seenP50)} | ${mdCell(seenP95)} | ${mdCell(replyP50)} | ${mdCell(replyP95)} | ${mdCell(done)} | ${within} |`,
      );
    }
    lines.push("");
  }

  const gate3 = gateByNum.get(3);
  if (gate3) {
    const ev = gate3.evidence ?? {};
    lines.push("## Gate 3: Operations", "", "| Check | Status |", "| --- | --- |");
    for (const key of [
      "board_dependency",
      "search",
      "board_audit",
      "room_usage",
      "runner_approval",
      "notification_preferences",
    ]) {
      lines.push(`| ${key} | ${ev[key] === true ? "pass" : "not_verified"} |`);
    }
    lines.push("");
  }

  const gate4 = gateByNum.get(4);
  if (gate4) {
    const ev = gate4.evidence ?? {};
    const seededText = ev.seeded
      ? Object.entries(ev.seeded)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ")
      : "-";
    const viewsText = ev.specialist_views
      ? Object.entries(ev.specialist_views)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ")
      : "-";
    const approvedByText = ev.human_approved_by
      ? Object.entries(ev.human_approved_by)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ")
      : "-";
    lines.push(
      "## Gate 4: Collaboration & Specialist Views",
      "",
      "| Field | Value |",
      "| --- | --- |",
      `| seeded | ${mdCell(seededText)} |`,
      `| awaiting_human_approval | ${mdCell(ev.awaiting_human_approval ?? false)} |`,
      `| specialist_views | ${mdCell(viewsText)} |`,
      `| human_approved_by | ${mdCell(approvedByText)} |`,
      `| live_sync | ${mdCell(ev.live_sync ?? ev.live_sync_handshake ?? "-")} |`,
      `| pre_approval_gate | ${mdCell(ev.pre_approval_gate ?? "-")} |`,
      "",
      "| Specialist | Artifact Check | Seeded ID | Specialist View | Human Approved By |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const kind of ["screenwriting", "design", "content"]) {
      lines.push(
        `| ${kind} | ${ev[kind] === true ? "pass" : "not_verified"} | ${mdCell(ev.seeded?.[kind] ?? "-")} | ${mdCell(ev.specialist_views?.[kind] === true ? "pass" : "-")} | ${mdCell(ev.human_approved_by?.[kind] ?? "-")} |`,
      );
    }
    lines.push("");
  }

  const gate5 = gateByNum.get(5);
  if (gate5) {
    const ev = gate5.evidence ?? {};
    lines.push(
      "## Gate 5: Console UX",
      "",
      "| Check | Status |",
      "| --- | --- |",
      `| v7_build | ${ev.v7_build === true ? "pass" : "not_verified"} |`,
      "",
    );
  }

  return lines.join("\n");
}

export function writeReportFiles(report, opts = {}, io = {}) {
  const mkdir = io.mkdirSync ?? mkdirSync;
  const write = io.writeFileSync ?? writeFileSync;
  const jsonOut = opts?.jsonOut ?? opts?.json_out;
  const markdownOut = opts?.markdownOut ?? opts?.markdown_out;
  const written = {};
  if (jsonOut) {
    mkdir(dirname(jsonOut), { recursive: true });
    write(jsonOut, JSON.stringify(report, null, 2) + "\n", "utf8");
    written.jsonOut = jsonOut;
  }
  if (markdownOut) {
    mkdir(dirname(markdownOut), { recursive: true });
    write(markdownOut, renderMarkdownReport(report, opts?.meta), "utf8");
    written.markdownOut = markdownOut;
  }
  return written;
}

export async function collect(env, io, args = []) {
  const report = { ok: false, gates: [] };
  let c;
  try {
    const opts = options(args);
    validateSkipSecrets(opts.skipReasons, env);
    report.gates = gates.flatMap(([name, , blocker], i) =>
      opts.selected.includes(i + 1)
        ? [
            {
              gate: i + 1,
              name,
              status: "blocked",
              blocker,
              evidence:
                i === 0
                  ? {
                      ...Object.fromEntries(opts.skip.map((p) => [p, "SKIPPED"])),
                      ...(Object.keys(opts.skipReasons).length
                        ? { skip_reasons: { ...opts.skipReasons } }
                        : {}),
                    }
                  : {},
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
      if (c.awaitHumanApproval) result.blocker = "awaiting_human_approval";
      else if (c.team) result.blocker = "live_sync_and_human_review_unverified";
      else if (i === 3 && c.verifySpecialist) result.blocker = null;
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
  const args = process.argv.slice(2);
  let opts;
  try {
    opts = options(args);
  } catch {
    opts = {};
  }
  const report = await collect(
    process.env,
    {
      fetch,
      pause,
      socket: (url) => new globalThis.WebSocket(url),
      ready: () => console.error("G7 observer ready"),
    },
    args,
  );
  const runMeta =
    typeof process.env.G7_RUN === "string" && /^[a-z0-9-]{12,48}$/.test(process.env.G7_RUN)
      ? { run: process.env.G7_RUN }
      : {};
  writeReportFiles(report, { ...opts, meta: runMeta });
  console.log(JSON.stringify(report));
  process.exitCode = report.ok ? 0 : 1;
}
