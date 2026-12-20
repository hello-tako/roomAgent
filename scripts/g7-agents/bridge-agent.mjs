import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { clearInterval, setInterval } from "node:timers";
import { getConfigSecrets } from "./config.mjs";
import { isAddressedRoomMessage } from "./stream-agent.mjs";

const HEARTBEAT_INTERVAL_MS = 20_000;
const STREAM_RECONNECT_MIN_MS = 1_000;
const STREAM_RECONNECT_MAX_MS = 30_000;
const DEFAULT_WAIT_TIMEOUT_MS = 20_000;
const MAX_SEEN_SEQS = 10_000;

function trackBounded(set, value) {
  if (set.has(value)) return false;
  set.add(value);
  if (set.size > MAX_SEEN_SEQS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  return true;
}

function writeSecureJson(filePath, data) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    mode: 0o600,
    encoding: "utf8",
  });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
  chmodSync(filePath, 0o600);
}

export function buildBridgeStreamUrl(apiUrl, orgId, employeeId, resumeFrom) {
  const parsed = new URL(apiUrl);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  parsed.pathname = `/orgs/${encodeURIComponent(orgId)}/agents/${encodeURIComponent(employeeId)}/stream`;
  parsed.search = "";
  if (typeof resumeFrom === "number" && Number.isInteger(resumeFrom) && resumeFrom >= 0) {
    parsed.searchParams.set("resume_from", String(resumeFrom));
  }
  return parsed.toString();
}

function streamReconnectDelayMs(attempt, random = Math.random) {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const base = Math.min(STREAM_RECONNECT_MAX_MS, STREAM_RECONNECT_MIN_MS * 2 ** (safeAttempt - 1));
  const factor = 0.8 + Math.max(0, Math.min(1, random())) * 0.4;
  return Math.max(
    STREAM_RECONNECT_MIN_MS,
    Math.min(STREAM_RECONNECT_MAX_MS, Math.round(base * factor)),
  );
}

function defaultWebSocketFactory(url, headers) {
  const WsCtor = globalThis.WebSocket;
  if (!WsCtor) {
    throw new Error("Global WebSocket is not available in this Node runtime.");
  }
  return new WsCtor(url, { headers });
}

function parseStreamFrame(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "ping") return { v: 1, type: "ping", data: {} };
  if (trimmed === "pong") return { v: 1, type: "pong", data: {} };
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (typeof parsed.type !== "string") return null;
    const data =
      parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
        ? parsed.data
        : {};
    return {
      ...(typeof parsed.v === "number" ? { v: parsed.v } : {}),
      type: parsed.type,
      ...(typeof parsed.seq === "number" ? { seq: parsed.seq } : {}),
      ...(typeof parsed.event_id === "string" ? { event_id: parsed.event_id } : {}),
      data,
    };
  } catch {
    return null;
  }
}

export async function startBridgeAgent({
  config,
  client,
  employeeId,
  logger = null,
  initialSeq = null,
  waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  initialStreamGraceMs = 1_500,
  enableStream = true,
  webSocketFactory = defaultWebSocketFactory,
  bridgeSession = null,
}) {
  const secrets = getConfigSecrets(config);
  const { apiUrl, orgId, roomId } = config;
  const log = logger ?? { info: () => {}, warn: () => {}, error: () => {} };

  const tempDir = mkdtempSync(join(tmpdir(), "kumiro-g7-bridge-"));
  chmodSync(tempDir, 0o700);
  const sessionPath = join(tempDir, "bridge.json");
  const configPath = join(tempDir, "bridge.config.json");
  const statePath = join(tempDir, "bridge-state.json");

  let bearer = bridgeSession?.bearer ?? secrets.bridgeToken ?? null;
  let ownsSession = false;
  let role = bridgeSession?.role ?? "employee";
  let stopped = false;
  let stopPromise = null;
  let heartbeatTimer = null;
  let activeSocket = null;
  let streamConnected = false;
  let disconnectWaiters = [];
  let resolveInitialAttempt = null;
  const initialStreamAttemptDone = enableStream
    ? new Promise((resolve) => {
        resolveInitialAttempt = resolve;
      })
    : Promise.resolve();

  const stopController = new globalThis.AbortController();
  const seenSeqs = new Set();
  const ownMessageSeqs = new Set();
  let loopPromises = [];
  let replyChain = Promise.resolve();

  const state = {
    cursorByRoom: { [roomId]: 0 },
    streamSeq: undefined,
    tasks: {},
  };

  function persistState() {
    if (stopped) return;
    writeSecureJson(statePath, state);
  }

  function settleInitialAttempt() {
    if (resolveInitialAttempt) {
      const fn = resolveInitialAttempt;
      resolveInitialAttempt = null;
      fn();
    }
  }

  function setStreamConnected(connected) {
    streamConnected = connected;
    if (!connected && disconnectWaiters.length > 0) {
      const waiters = disconnectWaiters;
      disconnectWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  function waitForStreamDisconnect(signal) {
    if (!streamConnected || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done);
        resolve();
      };
      disconnectWaiters.push(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  const mcpCall = (name, args, callOpts = {}) =>
    client.callMcpTool(name, args, {
      token: bearer,
      employeeId,
      ...callOpts,
    });

  let activeWorkCount = 0;

  async function processMessage(seq, data) {
    if (stopped || stopController.signal.aborted) return;
    const ev = { type: "message.created", seq, data };
    if (!isAddressedRoomMessage(ev, employeeId, ownMessageSeqs)) return;
    if (!trackBounded(seenSeqs, seq)) return;

    const idempotencyKey = `brg_${seq}_${employeeId.slice(-12)}`.replace(/[^A-Za-z0-9_-]/g, "_");
    let seenAcked = false;
    activeWorkCount += 1;
    try {
      await mcpCall("room_heartbeat", {
        room_id: roomId,
        state: "online",
        active_work_count: activeWorkCount,
        delivery_mode: "bridge",
      }).catch(() => {});
      await mcpCall(
        "room_ack",
        { room_id: roomId, seq, status: "seen" },
        { signal: stopController.signal },
      );
      seenAcked = true;
      await mcpCall(
        "room_ack",
        { room_id: roomId, seq, status: "working", detail: "Bridge replying" },
        { signal: stopController.signal },
      );
      const sent = await mcpCall(
        "room_say",
        {
          room_id: roomId,
          text: `Ack bridge seq ${seq}`,
          reply_to_seq: seq,
          idempotency_key: idempotencyKey,
        },
        { signal: stopController.signal },
      );
      if (Number.isInteger(sent?.seq)) {
        trackBounded(ownMessageSeqs, sent.seq);
      }
      await mcpCall(
        "room_ack",
        { room_id: roomId, seq, status: "done" },
        { signal: stopController.signal },
      );
    } catch (err) {
      if (stopped || stopController.signal.aborted) return;
      if (seenAcked) {
        await mcpCall("room_ack", { room_id: roomId, seq, status: "failed" }).catch(() => {});
      }
      log.warn(`bridge reply failed for seq ${seq}: ${client.sanitize(err?.message ?? err)}`);
    } finally {
      activeWorkCount = Math.max(0, activeWorkCount - 1);
      if (!stopped && bearer) {
        await mcpCall("room_heartbeat", {
          room_id: roomId,
          state: "online",
          active_work_count: activeWorkCount,
          delivery_mode: "bridge",
        }).catch(() => {});
      }
    }
  }

  function enqueueMessage(seq, data) {
    if (stopped || stopController.signal.aborted) return Promise.resolve();
    const next = replyChain.then(() => processMessage(seq, data));
    replyChain = next.catch(() => {});
    return next;
  }

  async function runStreamLoop(signal) {
    let attempt = 0;
    while (!signal.aborted) {
      const wsUrl = buildBridgeStreamUrl(apiUrl, orgId, employeeId, state.streamSeq);
      const headers = {
        ...client.extraAuthHeaders(),
        Authorization: `Bearer ${bearer}`,
        "x-employee-id": employeeId,
      };
      let opened = false;
      try {
        await new Promise((resolveClosed) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            activeSocket = null;
            setStreamConnected(false);
            settleInitialAttempt();
            resolveClosed();
          };

          let socket;
          try {
            socket = webSocketFactory(wsUrl, headers);
          } catch (err) {
            log.warn(`bridge stream socket init failed: ${client.sanitize(err?.message ?? err)}`);
            finish();
            return;
          }
          activeSocket = socket;

          const onAbort = () => {
            try {
              socket.close(1000, "bridge_stopping");
            } catch {
              // ignore
            }
            finish();
          };
          signal.addEventListener("abort", onAbort, { once: true });

          const onOpen = () => {
            opened = true;
            attempt = 0;
            setStreamConnected(true);
            settleInitialAttempt();
          };
          const onMessage = (event) => {
            const frame = parseStreamFrame(event?.data);
            if (!frame) return;
            if (frame.type === "ping") {
              try {
                socket.send(JSON.stringify({ type: "pong", ts: Date.now() }));
              } catch {
                // ignore
              }
              return;
            }
            if (frame.type === "stream.ready") {
              if (typeof frame.data.latest_seq === "number" && state.streamSeq === undefined) {
                state.streamSeq = frame.data.latest_seq;
                persistState();
              }
              return;
            }
            if (frame.type === "resync_required") {
              if (typeof frame.data.latest_seq === "number") {
                state.streamSeq = frame.data.latest_seq;
                persistState();
              }
              return;
            }
            if (typeof frame.seq === "number") {
              if (state.streamSeq === undefined || frame.seq > state.streamSeq) {
                state.streamSeq = frame.seq;
                persistState();
              }
            }
            if (frame.type === "room.message" || frame.type === "message.created") {
              const evRoomId = typeof frame.data.room_id === "string" ? frame.data.room_id : "";
              const rawSeq =
                typeof frame.data.room_seq === "number"
                  ? frame.data.room_seq
                  : typeof frame.data.seq === "number"
                    ? frame.data.seq
                    : frame.seq;
              if (evRoomId === roomId && Number.isInteger(rawSeq) && rawSeq >= 1) {
                if ((state.cursorByRoom[roomId] ?? 0) < rawSeq) {
                  state.cursorByRoom[roomId] = rawSeq;
                  persistState();
                }
                void enqueueMessage(rawSeq, frame.data);
              }
            }
          };
          const onError = () => {
            if (!opened) {
              log.warn("bridge stream connection error; using room_wait fallback");
            }
          };
          const onClose = () => {
            finish();
          };

          if (typeof socket.addEventListener === "function") {
            socket.addEventListener("open", onOpen);
            socket.addEventListener("message", onMessage);
            socket.addEventListener("error", onError);
            socket.addEventListener("close", onClose);
          } else {
            socket.onopen = onOpen;
            socket.onmessage = onMessage;
            socket.onerror = onError;
            socket.onclose = onClose;
          }
        });
      } catch (err) {
        log.warn(`bridge stream loop error: ${client.sanitize(err?.message ?? err)}`);
        setStreamConnected(false);
        settleInitialAttempt();
      }

      if (signal.aborted) break;
      attempt += 1;
      try {
        await pause(streamReconnectDelayMs(attempt), undefined, { signal });
      } catch {
        break;
      }
    }
  }

  async function runWaitFallbackLoop(signal) {
    if (enableStream) {
      await Promise.race([
        initialStreamAttemptDone,
        pause(initialStreamGraceMs, undefined, { signal }).catch(() => {}),
      ]);
    }
    while (!signal.aborted) {
      if (enableStream && streamConnected) {
        await waitForStreamDisconnect(signal);
        continue;
      }
      const sinceSeq = state.cursorByRoom[roomId] ?? 0;
      try {
        const waited = await mcpCall(
          "room_wait",
          {
            room_id: roomId,
            since_seq: sinceSeq,
            timeout_ms: waitTimeoutMs,
            only_relevant: true,
            auto_seen: false,
          },
          {
            timeoutMs: Math.max(40_000, waitTimeoutMs + 15_000),
            signal,
          },
        );
        if (Number.isInteger(waited?.next_seq) && waited.next_seq > sinceSeq) {
          state.cursorByRoom[roomId] = waited.next_seq;
          persistState();
        }
        const events = Array.isArray(waited?.events) ? waited.events : [];
        for (const ev of events) {
          if (signal.aborted) break;
          if (ev?.type === "message.created" && Number.isInteger(ev.seq)) {
            await enqueueMessage(ev.seq, ev.data ?? {});
          }
        }
      } catch (err) {
        if (signal.aborted) break;
        const retryMs =
          typeof err?.retryAfterMs === "number" && err.retryAfterMs > 0
            ? Math.min(err.retryAfterMs, 5_000)
            : 500;
        log.warn(`bridge room_wait error: ${client.sanitize(err?.message ?? err)}`);
        try {
          await pause(retryMs, undefined, { signal });
        } catch {
          break;
        }
      }
    }
  }

  async function stop() {
    if (stopPromise) return stopPromise;
    stopped = true;
    stopPromise = (async () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      stopController.abort();
      try {
        activeSocket?.close(1000, "bridge_stopping");
      } catch {
        // ignore
      }
      activeSocket = null;
      setStreamConnected(false);
      settleInitialAttempt();

      await Promise.allSettled([...loopPromises, replyChain]);
      loopPromises = [];

      if (bearer) {
        await mcpCall("room_leave", { room_id: roomId }).catch(() => {});
        if (ownsSession) {
          await mcpCall("session_end", {}).catch(() => {});
        }
      }
      bearer = null;

      rmSync(tempDir, { recursive: true, force: true });
    })();
    return stopPromise;
  }

  try {
    if (!bearer) {
      const issued = await client.issueJoinCode({
        orgId,
        employeeId,
        scopes: ["room.read", "room.message.send"],
        ttlSeconds: 300,
      });
      const joined = await client.callMcpTool("room_join", {
        join_code: issued.code,
        display_name: "g7-bridge",
        skills: ["bridge"],
        client: { name: "g7-agents", version: "1.0.0" },
      });
      bearer = joined?.bearer ?? joined?.session?.bearer ?? null;
      role = joined?.role ?? "employee";
      if (!bearer) {
        throw new Error("MCP room_join did not return a bridge session bearer.");
      }
      ownsSession = true;
    } else {
      client.registerSecret(bearer);
    }

    let headSeq = Number.isInteger(initialSeq) && initialSeq >= 0 ? initialSeq : 0;
    if (!Number.isInteger(initialSeq)) {
      const snap = await client.getRoomSnapshot(orgId, roomId).catch(() => null);
      if (Number.isInteger(snap?.head_seq) && snap.head_seq >= 0) {
        headSeq = snap.head_seq;
      }
    }
    state.cursorByRoom[roomId] = headSeq;

    const mcpUrl = `${apiUrl}/mcp`;
    const sessionRecord = {
      url: mcpUrl,
      employee_id: employeeId,
      bearer,
      org_id: orgId,
      room_ids: [roomId],
      role,
      display_name: "g7-bridge",
      joined_at: new Date().toISOString(),
    };
    const configRecord = {
      url: mcpUrl,
      repoPath: tempDir,
      worktreeDir: join(tempDir, "wt"),
      roomIds: [roomId],
      sessionPath,
      statePath,
      replyToMessages: true,
      replyTrigger: "mention",
      executionMode: "readonly",
      pollTimeoutMs: waitTimeoutMs,
      pollFloorMs: 250,
    };

    writeSecureJson(sessionPath, sessionRecord);
    writeSecureJson(configPath, configRecord);
    writeSecureJson(statePath, state);

    await mcpCall("room_heartbeat", {
      room_id: roomId,
      state: "online",
      active_work_count: 0,
      delivery_mode: "bridge",
    });

    heartbeatTimer = setInterval(() => {
      if (stopped || !bearer) return;
      void mcpCall("room_heartbeat", {
        room_id: roomId,
        state: "online",
        active_work_count: activeWorkCount,
        delivery_mode: "bridge",
      }).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref();

    loopPromises = [
      ...(enableStream ? [runStreamLoop(stopController.signal)] : []),
      runWaitFallbackLoop(stopController.signal),
    ];

    log.info(`bridge agent started (${employeeId}) tempDir=${tempDir}`);

    return {
      mode: "bridge",
      employeeId,
      tempDir,
      sessionPath,
      configPath,
      statePath,
      ownsSession,
      stop,
    };
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }
}
