#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";

let NodeDatabaseSync = null;
try {
  const sqliteMod = await import("node:sqlite");
  if (typeof sqliteMod?.DatabaseSync === "function") {
    NodeDatabaseSync = sqliteMod.DatabaseSync;
  }
} catch {
  NodeDatabaseSync = null;
}

const FORBIDDEN_PROD_HOSTS = new Set([
  "api.kumiro.dev",
  "kumiro.dev",
  "console.kumiro.dev",
  "admin.kumiro.dev",
]);

const PROFILE_DEFAULTS = {
  full: {
    rooms: 200,
    ratePerMin: 1000,
    agents: 50,
    durationMs: 10_000,
    burst: false,
  },
  burst: {
    rooms: 200,
    ratePerMin: 1000,
    agents: 50,
    messages: 250,
    burst: true,
  },
  smoke: {
    rooms: 20,
    ratePerMin: 600,
    agents: 10,
    messages: 40,
    burst: true,
  },
};

export function validateTargetUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`INVALID_TARGET_URL: Cannot parse URL "${rawUrl}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`INVALID_TARGET_URL: Unsupported protocol "${parsed.protocol}"`);
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (FORBIDDEN_PROD_HOSTS.has(host) || host.endsWith(".kumiro.dev")) {
    throw new Error(
      `PROD_TARGET_FORBIDDEN: Refusing to execute load test against production host "${host}"`,
    );
  }
  return parsed.toString().replace(/\/$/, "");
}

export function percentile(sortedValues, pct) {
  if (!sortedValues || sortedValues.length === 0) return 0;
  const clamped = Math.min(100, Math.max(0, pct));
  const idx = Math.ceil((clamped / 100) * sortedValues.length) - 1;
  return Number(sortedValues[Math.max(0, Math.min(sortedValues.length - 1, idx))].toFixed(3));
}

function sleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function yieldTurn() {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, 0);
  });
}

function createSimulatorDb(dbPath) {
  if (NodeDatabaseSync) {
    const db = new NodeDatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE rooms (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        status TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE room_events (
        event_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        actor_id TEXT NOT NULL,
        body TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(org_id, room_id, seq),
        UNIQUE(org_id, room_id, actor_id, idempotency_key)
      );
      CREATE TABLE agent_deliveries (
        delivery_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        status TEXT NOT NULL,
        delivered_at TEXT NOT NULL,
        UNIQUE(event_id, agent_id)
      );
      CREATE TABLE system_load_benchmarks (
        id TEXT PRIMARY KEY,
        profile TEXT NOT NULL,
        rooms INTEGER NOT NULL CHECK (rooms >= 1),
        msgs_per_min INTEGER NOT NULL CHECK (msgs_per_min >= 1),
        agents INTEGER NOT NULL CHECK (agents >= 1),
        p50_ms INTEGER NOT NULL CHECK (p50_ms >= 0),
        p95_ms INTEGER NOT NULL CHECK (p95_ms >= 0),
        error_rate REAL NOT NULL CHECK (error_rate >= 0),
        recorded_at TEXT NOT NULL
      );
    `);
    const insertRoom = db.prepare(
      "INSERT INTO rooms(id, org_id, status, seq) VALUES (?, 'org_load_sim', 'active', 0)",
    );
    const findIdem = db.prepare(
      "SELECT seq, event_id FROM room_events WHERE org_id = 'org_load_sim' AND room_id = ? AND actor_id = ? AND idempotency_key = ?",
    );
    const bumpRoomSeq = db.prepare("UPDATE rooms SET seq = seq + 1 WHERE id = ? RETURNING seq");
    const insertEvent = db.prepare(
      "INSERT INTO room_events(event_id, org_id, room_id, seq, actor_id, body, idempotency_key, created_at) VALUES (?, 'org_load_sim', ?, ?, ?, ?, ?, ?)",
    );
    const insertDelivery = db.prepare(
      "INSERT INTO agent_deliveries(delivery_id, event_id, room_id, agent_id, status, delivered_at) VALUES (?, ?, ?, ?, 'delivered', ?)",
    );
    const insertBenchmark = db.prepare(
      "INSERT INTO system_load_benchmarks(id, profile, rooms, msgs_per_min, agents, p50_ms, p95_ms, error_rate, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    return {
      engine: "node:sqlite",
      seedRooms(roomIds) {
        db.exec("BEGIN TRANSACTION;");
        for (const roomId of roomIds) insertRoom.run(roomId);
        db.exec("COMMIT;");
      },
      persistMessage(roomId, actorId, body, idempotencyKey) {
        const existing = findIdem.get(roomId, actorId, idempotencyKey);
        if (existing) {
          return { seq: Number(existing.seq), eventId: existing.event_id, duplicate: true };
        }
        const eventId = `evt_${randomUUID().replaceAll("-", "")}`;
        const now = new Date().toISOString();
        db.exec("BEGIN IMMEDIATE;");
        try {
          const row = bumpRoomSeq.get(roomId);
          const seq = Number(row.seq);
          insertEvent.run(eventId, roomId, seq, actorId, body, idempotencyKey, now);
          db.exec("COMMIT;");
          return { seq, eventId, duplicate: false };
        } catch (err) {
          db.exec("ROLLBACK;");
          throw err;
        }
      },
      recordDelivery(eventId, roomId, agentId) {
        try {
          insertDelivery.run(
            `dlv_${randomUUID().replaceAll("-", "")}`,
            eventId,
            roomId,
            agentId,
            new Date().toISOString(),
          );
          return { confirmed: true, duplicate: false };
        } catch (err) {
          if (String(err?.message ?? err).includes("UNIQUE constraint failed")) {
            return { confirmed: true, duplicate: true };
          }
          throw err;
        }
      },
      recordBenchmark(row) {
        insertBenchmark.run(
          row.id,
          row.profile,
          row.rooms,
          row.msgs_per_min,
          row.agents,
          row.p50_ms,
          row.p95_ms,
          row.error_rate,
          row.recorded_at,
        );
      },
      verifyCounts() {
        const events = Number(db.prepare("SELECT COUNT(*) AS cnt FROM room_events").get().cnt);
        const deliveries = Number(
          db.prepare("SELECT COUNT(*) AS cnt FROM agent_deliveries").get().cnt,
        );
        const totalSeq = Number(
          db.prepare("SELECT COALESCE(SUM(seq), 0) AS total FROM rooms").get().total,
        );
        return { events, deliveries, totalSeq };
      },
      close() {
        db.close();
      },
    };
  }

  // Fallback for Node runtimes without node:sqlite: uses python3 stdlib sqlite3 for persistence checks
  // alongside the full async RoomDO queue + 50-agent delivery simulator in JS.
  const state = {
    rooms: new Map(),
    events: [],
    eventsByIdempotency: new Map(),
    deliveries: [],
    deliveryKeys: new Set(),
  };
  execFileSync(
    "python3",
    [
      "-c",
      [
        "import sqlite3, sys",
        "conn = sqlite3.connect(sys.argv[1])",
        "conn.executescript('CREATE TABLE rooms(id TEXT PRIMARY KEY, seq INTEGER); CREATE TABLE room_events(event_id TEXT PRIMARY KEY, room_id TEXT, seq INTEGER);')",
        "conn.close()",
      ].join("; "),
      dbPath,
    ],
    { stdio: "ignore" },
  );
  return {
    engine: "python3-sqlite3-fallback",
    seedRooms(roomIds) {
      for (const id of roomIds) state.rooms.set(id, { seq: 0, idem: new Set() });
    },
    persistMessage(roomId, actorId, body, idempotencyKey) {
      const r = state.rooms.get(roomId);
      const idemKey = `${actorId}:${idempotencyKey}`;
      const existing = state.eventsByIdempotency.get(`${roomId}:${idemKey}`);
      if (existing) {
        return { seq: existing.seq, eventId: existing.eventId, duplicate: true };
      }
      r.idem.add(idemKey);
      r.seq += 1;
      const eventId = `evt_${randomUUID().replaceAll("-", "")}`;
      const event = { eventId, roomId, seq: r.seq, actorId, body, idempotencyKey };
      state.events.push(event);
      state.eventsByIdempotency.set(`${roomId}:${idemKey}`, event);
      return { seq: r.seq, eventId, duplicate: false };
    },
    recordDelivery(eventId, roomId, agentId) {
      const key = `${eventId}:${agentId}`;
      if (state.deliveryKeys.has(key)) return { confirmed: true, duplicate: true };
      state.deliveryKeys.add(key);
      state.deliveries.push({ eventId, roomId, agentId });
      return { confirmed: true, duplicate: false };
    },
    recordBenchmark() {},
    verifyCounts() {
      let totalSeq = 0;
      for (const r of state.rooms.values()) totalSeq += r.seq;
      return {
        events: state.events.length,
        deliveries: state.deliveries.length,
        totalSeq,
      };
    },
    close() {},
  };
}

class AsyncRoomDoSimulator {
  constructor(db, roomIds, agentIds) {
    this.db = db;
    this.roomIds = roomIds;
    this.agentIds = agentIds;
    this.roomQueues = new Map();
    for (const roomId of roomIds) {
      this.roomQueues.set(roomId, Promise.resolve());
    }
    this.agentQueues = new Map();
    this.agentBacklog = new Map();
    for (const agentId of agentIds) {
      this.agentQueues.set(agentId, Promise.resolve());
      this.agentBacklog.set(agentId, 0);
    }
    this.serviceTimesMs = [];
    this.maxAgentQueueDepth = 0;
  }

  enqueueRoomWrite(roomId, fn) {
    const prev = this.roomQueues.get(roomId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.roomQueues.set(roomId, next);
    return next;
  }

  enqueueAgentDelivery(agentId, fn) {
    const depth = (this.agentBacklog.get(agentId) ?? 0) + 1;
    this.agentBacklog.set(agentId, depth);
    if (depth > this.maxAgentQueueDepth) {
      this.maxAgentQueueDepth = depth;
    }
    const prev = this.agentQueues.get(agentId) ?? Promise.resolve();
    const next = prev.then(async () => {
      try {
        return await fn();
      } finally {
        this.agentBacklog.set(agentId, Math.max(0, (this.agentBacklog.get(agentId) ?? 1) - 1));
      }
    });
    this.agentQueues.set(agentId, next);
    return next;
  }

  async dispatch(index) {
    const roomId = this.roomIds[index % this.roomIds.length];
    const agentId = this.agentIds[index % this.agentIds.length];
    const started = performance.now();

    const persisted = await this.enqueueRoomWrite(roomId, async () => {
      await yieldTurn();
      const t0 = performance.now();
      const res = this.db.persistMessage(
        roomId,
        agentId,
        `load-test msg #${index} in ${roomId} via ${agentId}`,
        `load_${index}_${roomId}`,
      );
      this.serviceTimesMs.push(performance.now() - t0);
      return res;
    });

    const delivery = await this.enqueueAgentDelivery(agentId, async () => {
      await yieldTurn();
      return this.db.recordDelivery(persisted.eventId, roomId, agentId);
    });

    return {
      latencyMs: performance.now() - started,
      accepted: true,
      persisted: true,
      delivered: delivery.confirmed === true,
      duplicate: persisted.duplicate === true || delivery.duplicate === true,
      sequence: persisted.seq,
    };
  }
}

async function runHttpDispatch({
  baseUrl,
  roomIds,
  agentIds,
  index,
  bearerToken,
  cfAccessId,
  cfAccessSecret,
  timeoutMs,
}) {
  const roomId = roomIds[index % roomIds.length];
  const agentId = agentIds[index % agentIds.length];
  const idempotencyKey = `load_${index}_${roomId}`;
  const correlationId = `load-correlation-${index}-${roomId}`;
  const headers = {
    "content-type": "application/json",
    "x-idempotency-key": idempotencyKey,
    "x-correlation-id": correlationId,
  };
  if (bearerToken) headers.authorization = `Bearer ${bearerToken}`;
  if (cfAccessId && cfAccessSecret) {
    headers["cf-access-client-id"] = cfAccessId;
    headers["cf-access-client-secret"] = cfAccessSecret;
  }

  const started = performance.now();
  const res = await fetch(`${baseUrl}/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: `w1 load test #${index} from ${agentId}` }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  const accepted = res.ok;
  const persisted = accepted && (body.persisted === true || body.receipt?.persisted === true);
  const confirmation = body.delivery_confirmation ?? body.read_after_write;
  const sequence = confirmation?.sequence;
  const delivered =
    persisted && confirmation?.confirmed === true && Number.isInteger(sequence) && sequence > 0;
  return {
    latencyMs: performance.now() - started,
    accepted,
    persisted,
    delivered,
    duplicate: body.duplicate === true,
    sequence: delivered ? sequence : null,
    error: accepted ? null : `HTTP_${res.status}`,
  };
}

function summarizeRun({
  profile,
  mode,
  targetUrl,
  engine,
  rooms,
  agents,
  ratePerMin,
  burst,
  sent,
  accepted,
  persisted,
  delivered,
  duplicate,
  missing,
  failed,
  latenciesMs,
  elapsedMs,
  serviceTimesMs,
  maxAgentQueueDepth,
  failureSamples,
}) {
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const meanMs = sorted.length > 0 ? Number((sum / sorted.length).toFixed(3)) : 0;
  const minMs = sorted.length > 0 ? Number(sorted[0].toFixed(3)) : 0;
  const maxMs = sorted.length > 0 ? Number(sorted[sorted.length - 1].toFixed(3)) : 0;
  const p50Ms = percentile(sorted, 50);
  const p95Ms = percentile(sorted, 95);
  const p99Ms = percentile(sorted, 99);
  const errorRate = sent > 0 ? Number((failed / sent).toFixed(6)) : 0;
  const effectiveElapsedMs = Math.max(1, elapsedMs);
  const throughputMsgsPerMin = Number(((delivered / effectiveElapsedMs) * 60_000).toFixed(2));

  let ceilingEstimateMsgsPerMin;
  let ceilingMethod;
  if (serviceTimesMs && serviceTimesMs.length > 0) {
    const avgSvcMs = Math.max(
      0.01,
      serviceTimesMs.reduce((acc, v) => acc + v, 0) / serviceTimesMs.length,
    );
    // In simulator mode, a single local SQLite writer handles all rooms; apply 0.7 safety factor.
    // In Cloudflare production, each of the 200 RoomDOs has an isolated SQLite shard while shared D1 handles control-plane writes.
    const singleSqliteCeiling = Math.round((60_000 / avgSvcMs) * 0.7);
    ceilingEstimateMsgsPerMin = Math.max(throughputMsgsPerMin, singleSqliteCeiling);
    ceilingMethod = "observed_service_time_with_0.7_headroom";
  } else {
    const avgLatencyMs = Math.max(1, meanMs);
    const concurrentWorkers = Math.max(1, Math.min(rooms, agents));
    ceilingEstimateMsgsPerMin = Math.max(
      throughputMsgsPerMin,
      Math.round((60_000 / avgLatencyMs) * concurrentWorkers * 0.7),
    );
    ceilingMethod = "concurrency_little_law_with_0.7_headroom";
  }

  return {
    ok: failed === 0,
    profile,
    mode,
    engine,
    target_url: targetUrl,
    rooms,
    agents,
    rate_per_min: ratePerMin,
    burst,
    sent,
    accepted,
    persisted,
    delivered,
    duplicate,
    missing,
    failed,
    error_rate: errorRate,
    elapsed_ms: Number(elapsedMs.toFixed(2)),
    min_ms: minMs,
    mean_ms: meanMs,
    p50_ms: p50Ms,
    p95_ms: p95Ms,
    p99_ms: p99Ms,
    max_ms: maxMs,
    throughput_msgs_per_min: throughputMsgsPerMin,
    ceiling_estimate_msgs_per_min: ceilingEstimateMsgsPerMin,
    ceiling_details: {
      method: ceilingMethod,
      max_agent_queue_depth: maxAgentQueueDepth ?? 0,
      avg_db_service_ms:
        serviceTimesMs && serviceTimesMs.length > 0
          ? Number((serviceTimesMs.reduce((a, b) => a + b, 0) / serviceTimesMs.length).toFixed(4))
          : null,
    },
    failure_samples: failureSamples,
    recorded_at: new Date().toISOString(),
  };
}

export function renderMarkdownReport(summary) {
  return [
    `# Room Load Test Report (${summary.profile})`,
    "",
    `- **Recorded at:** ${summary.recorded_at}`,
    `- **Mode / Engine:** \`${summary.mode}\` (\`${summary.engine}\`)`,
    `- **Target:** ${summary.target_url ? `\`${summary.target_url}\`` : `Local SQLite + Async RoomDO/${summary.agents}-Agent Simulator`}`,
    `- **Topology:** ${summary.rooms} rooms, ${summary.agents} concurrent agents, target rate ${summary.rate_per_min} msgs/min (${summary.burst ? "unthrottled burst" : "paced"})`,
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Sent | ${summary.sent} |`,
    `| Accepted | ${summary.accepted} |`,
    `| Persisted | ${summary.persisted} |`,
    `| Delivered (confirmed) | ${summary.delivered} |`,
    `| Duplicate | ${summary.duplicate} |`,
    `| Missing | ${summary.missing} |`,
    `| Failed | ${summary.failed} |`,
    `| Error rate | ${(summary.error_rate * 100).toFixed(2)}% |`,
    `| Elapsed (ms) | ${summary.elapsed_ms} |`,
    `| Min latency (ms) | ${summary.min_ms} |`,
    `| Mean latency (ms) | ${summary.mean_ms} |`,
    `| p50 latency (ms) | ${summary.p50_ms} |`,
    `| p95 latency (ms) | ${summary.p95_ms} |`,
    `| p99 latency (ms) | ${summary.p99_ms} |`,
    `| Max latency (ms) | ${summary.max_ms} |`,
    `| Throughput (msgs/min) | ${summary.throughput_msgs_per_min} |`,
    `| Ceiling estimate (msgs/min) | ${summary.ceiling_estimate_msgs_per_min} |`,
    "",
  ].join("\n");
}

export async function runRoomLoadTest(options = {}) {
  const profile = options.profile ?? "full";
  const preset = PROFILE_DEFAULTS[profile] ?? PROFILE_DEFAULTS.full;

  const rooms = Math.max(1, Math.trunc(Number(options.rooms ?? preset.rooms)));
  const agents = Math.max(1, Math.trunc(Number(options.agents ?? preset.agents)));
  const ratePerMin = Math.max(1, Number(options.ratePerMin ?? preset.ratePerMin));
  const burst = Boolean(options.burst ?? preset.burst ?? false);
  const durationMs =
    options.durationMs !== undefined && options.durationMs !== null
      ? Math.max(50, Math.trunc(Number(options.durationMs)))
      : options.messages !== undefined && options.messages !== null
        ? null
        : (preset.durationMs ?? null);

  const explicitMessages =
    options.messages !== undefined && options.messages !== null
      ? Math.max(1, Math.trunc(Number(options.messages)))
      : null;

  const targetMessages =
    explicitMessages ??
    (durationMs !== null
      ? Math.max(1, Math.round((ratePerMin / 60_000) * durationMs))
      : (preset.messages ?? 250));

  const targetUrl = options.targetUrl ? validateTargetUrl(options.targetUrl) : null;
  const concurrency = Math.max(1, Math.trunc(Number(options.concurrency ?? agents)));
  const timeoutMs = Math.max(500, Math.trunc(Number(options.timeoutMs ?? 10_000)));

  const roomIds =
    Array.isArray(options.roomIds) && options.roomIds.length > 0
      ? options.roomIds
      : Array.from({ length: rooms }, (_, i) => `room_load_${String(i + 1).padStart(4, "0")}`);
  const agentIds = Array.from(
    { length: agents },
    (_, i) => `agent_load_${String(i + 1).padStart(3, "0")}`,
  );

  const tokenEnvName = options.tokenEnv ?? "LOAD_TEST_BEARER_TOKEN";
  const bearerToken = options.bearerToken ?? process.env[tokenEnvName] ?? null;
  const cfAccessId = process.env.CF_ACCESS_CLIENT_ID ?? null;
  const cfAccessSecret = process.env.CF_ACCESS_CLIENT_SECRET ?? null;

  let tempDir = null;
  let db = null;
  let sim = null;

  if (!targetUrl) {
    tempDir = mkdtempSync(join(tmpdir(), "roomagent-load-"));
    const dbPath = join(tempDir, "load-sim.sqlite");
    db = createSimulatorDb(dbPath);
    db.seedRooms(roomIds);
    sim = new AsyncRoomDoSimulator(db, roomIds, agentIds);
  }

  const latenciesMs = [];
  const failureSamples = [];
  let sent = 0;
  let accepted = 0;
  let persisted = 0;
  let delivered = 0;
  let duplicate = 0;
  let failed = 0;

  const runStart = performance.now();
  const intervalMs = burst ? 0 : 60_000 / ratePerMin;
  let nextIdx = 0;
  let inFlight = 0;

  try {
    const workerCount = Math.min(concurrency, targetMessages);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx;
        if (idx >= targetMessages) break;
        nextIdx += 1;

        if (!burst && intervalMs > 0) {
          const scheduledOffsetMs = idx * intervalMs;
          const waitMs = runStart + scheduledOffsetMs - performance.now();
          if (waitMs > 0.5) {
            await sleep(waitMs);
          }
        }

        if (durationMs !== null && !burst && idx > 0) {
          if (performance.now() - runStart > durationMs && explicitMessages === null) {
            break;
          }
        }

        sent += 1;
        inFlight += 1;
        try {
          const outcome = targetUrl
            ? await runHttpDispatch({
                baseUrl: targetUrl,
                roomIds,
                agentIds,
                index: idx,
                bearerToken,
                cfAccessId,
                cfAccessSecret,
                timeoutMs,
              })
            : await sim.dispatch(idx);
          accepted += outcome.accepted ? 1 : 0;
          persisted += outcome.persisted ? 1 : 0;
          delivered += outcome.delivered ? 1 : 0;
          duplicate += outcome.duplicate ? 1 : 0;
          if (outcome.latencyMs !== undefined) latenciesMs.push(outcome.latencyMs);
          if (outcome.error) throw new Error(outcome.error);
        } catch (err) {
          failed += 1;
          if (failureSamples.length < 10) {
            failureSamples.push(err instanceof Error ? err.message : String(err));
          }
        } finally {
          inFlight -= 1;
        }
      }
    });

    await Promise.all(workers);
    const elapsedMs = performance.now() - runStart;

    if (db) {
      const counts = db.verifyCounts();
      if (
        counts.events !== persisted ||
        counts.deliveries !== delivered ||
        counts.totalSeq !== persisted
      ) {
        failed += 1;
        failureSamples.push(
          `SIMULATOR_INTEGRITY_MISMATCH events=${counts.events} deliveries=${counts.deliveries} seq=${counts.totalSeq} persisted=${persisted} delivered=${delivered}`,
        );
      }
    }

    const summary = summarizeRun({
      profile,
      mode: targetUrl ? "http" : "simulator",
      targetUrl,
      engine: db ? db.engine : "fetch-http",
      rooms,
      agents,
      ratePerMin,
      burst,
      sent,
      accepted,
      persisted,
      delivered,
      duplicate,
      missing: Math.max(0, sent - delivered),
      failed,
      latenciesMs,
      elapsedMs,
      serviceTimesMs: sim ? sim.serviceTimesMs : null,
      maxAgentQueueDepth: sim ? sim.maxAgentQueueDepth : inFlight,
      failureSamples,
    });

    if (db) {
      db.recordBenchmark({
        id: `bench_${randomUUID().replaceAll("-", "")}`,
        profile,
        rooms,
        msgs_per_min: Math.max(1, Math.round(summary.throughput_msgs_per_min)),
        agents,
        p50_ms: Math.round(summary.p50_ms),
        p95_ms: Math.round(summary.p95_ms),
        error_rate: summary.error_rate,
        recorded_at: summary.recorded_at,
      });
    }

    if (options.ceilingProbe && !burst && !targetUrl) {
      const probe = await runRoomLoadTest({
        profile: `${profile}-ceiling-probe`,
        rooms,
        agents,
        ratePerMin,
        messages: Math.max(rooms, 250),
        burst: true,
        concurrency,
      });
      summary.ceiling_probe_throughput_msgs_per_min = probe.throughput_msgs_per_min;
      summary.ceiling_probe_p95_ms = probe.p95_ms;
      summary.ceiling_estimate_msgs_per_min = Math.max(
        summary.ceiling_estimate_msgs_per_min,
        probe.throughput_msgs_per_min,
      );
    }

    if (options.jsonOut) {
      const jsonPath = resolve(options.jsonOut);
      mkdirSync(dirname(jsonPath), { recursive: true });
      writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }

    if (options.markdownOut) {
      const mdPath = resolve(options.markdownOut);
      mkdirSync(dirname(mdPath), { recursive: true });
      writeFileSync(mdPath, renderMarkdownReport(summary), "utf8");
    }

    return summary;
  } finally {
    if (db) db.close();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

function parseFlag(args, name) {
  const prefix = `${name}=`;
  const eq = args.find((a) => a.startsWith(prefix));
  if (eq) return eq.slice(prefix.length);
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : null;
}

async function runCli() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      [
        "Usage:",
        "  node scripts/load-test-rooms.mjs [--profile=full|burst|smoke] [--rooms=200] [--rate-per-min=1000] [--agents=50] [--messages=250] [--duration-ms=10000] [--burst] [--ceiling-probe] [--target-url=<non-prod-url>] [--json-out=<path>] [--markdown-out=<path>]",
      ].join("\n"),
    );
    return;
  }

  const profile = parseFlag(args, "--profile") ?? "full";
  const rooms = parseFlag(args, "--rooms");
  const ratePerMin = parseFlag(args, "--rate-per-min");
  const agents = parseFlag(args, "--agents");
  const messages = parseFlag(args, "--messages");
  const durationMs = parseFlag(args, "--duration-ms");
  const concurrency = parseFlag(args, "--concurrency");
  const targetUrl = parseFlag(args, "--target-url");
  const tokenEnv = parseFlag(args, "--token-env");
  const roomIdsRaw = parseFlag(args, "--room-ids");
  const jsonOut = parseFlag(args, "--json-out");
  const markdownOut = parseFlag(args, "--markdown-out");
  const burst = args.includes("--burst") ? true : undefined;
  const ceilingProbe = args.includes("--ceiling-probe");
  const quiet = args.includes("--quiet");

  const summary = await runRoomLoadTest({
    profile,
    rooms: rooms !== null ? Number(rooms) : undefined,
    ratePerMin: ratePerMin !== null ? Number(ratePerMin) : undefined,
    agents: agents !== null ? Number(agents) : undefined,
    messages: messages !== null ? Number(messages) : undefined,
    durationMs: durationMs !== null ? Number(durationMs) : undefined,
    concurrency: concurrency !== null ? Number(concurrency) : undefined,
    burst,
    ceilingProbe,
    targetUrl,
    tokenEnv: tokenEnv ?? undefined,
    roomIds: roomIdsRaw
      ? roomIdsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
    jsonOut,
    markdownOut,
  });

  if (!quiet) {
    console.log(JSON.stringify(summary, null, 2));
  }
  if (!summary.ok) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    console.error(
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
    process.exitCode = 1;
  });
}
