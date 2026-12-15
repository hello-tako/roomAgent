import { setTimeout as pause } from "node:timers/promises";
import { clearInterval, setInterval } from "node:timers";
import { getConfigSecrets } from "./config.mjs";

const HEARTBEAT_INTERVAL_MS = 20_000;
const DEFAULT_WAIT_TIMEOUT_MS = 25_000;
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

function parseMentions(data) {
  if (Array.isArray(data.mentions)) return data.mentions;
  if (typeof data.mentions_json === "string") {
    try {
      const parsed = JSON.parse(data.mentions_json);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function isAddressedRoomMessage(event, employeeId, ownMessageSeqs = new Set()) {
  if (!event || event.type !== "message.created") return false;
  const data = event.data && typeof event.data === "object" ? event.data : {};
  if (data.agent_turn_paused === true) return false;
  if (data.actor_type === "employee" && data.actor_id === employeeId) return false;

  const mentions = parseMentions(data);
  if (mentions !== null && mentions.includes(employeeId)) {
    return true;
  }

  if (typeof data.reply_to_seq === "number" && ownMessageSeqs.has(data.reply_to_seq)) {
    return true;
  }

  if (mentions !== null) {
    return false;
  }

  const body = typeof data.body === "string" ? data.body : "";
  const escaped = employeeId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_@-])@?${escaped}(?![A-Za-z0-9_@-])`, "i").test(body);
}

export async function startStreamAgent({
  config,
  client,
  employeeId,
  logger = null,
  initialSeq = null,
  waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  mcpSession = null,
}) {
  const secrets = getConfigSecrets(config);
  const { orgId, roomId, run } = config;
  const log = logger ?? { info: () => {}, warn: () => {}, error: () => {} };

  let bearer = mcpSession?.bearer ?? secrets.mcpToken ?? null;
  let ownsSession = false;
  let stopped = false;
  let heartbeatTimer = null;
  let loopPromise = null;
  let stopPromise = null;

  const loopAbort = new globalThis.AbortController();
  const seenSeqs = new Set();
  const ownMessageSeqs = new Set();
  let sinceSeq = Number.isInteger(initialSeq) && initialSeq >= 0 ? initialSeq : 0;

  const mcpCall = (name, args, callOpts = {}) =>
    client.callMcpTool(name, args, {
      token: bearer,
      employeeId,
      ...callOpts,
    });

  async function handleEvent(ev) {
    if (stopped) return;
    if (!isAddressedRoomMessage(ev, employeeId, ownMessageSeqs)) return;
    const seq = Number(ev.seq);
    if (!Number.isInteger(seq) || seq < 1) return;
    if (!trackBounded(seenSeqs, seq)) return;

    let seenAcked = false;
    try {
      await mcpCall(
        "room_ack",
        { room_id: roomId, seq, status: "seen" },
        { signal: loopAbort.signal },
      );
      seenAcked = true;
      await mcpCall(
        "room_ack",
        { room_id: roomId, seq, status: "working" },
        { signal: loopAbort.signal },
      );
      const sent = await mcpCall(
        "room_say",
        {
          room_id: roomId,
          text: `Ack stream seq ${seq}`,
          reply_to_seq: seq,
          idempotency_key: `g7_stream_${run}_${seq}`.slice(0, 80),
        },
        { signal: loopAbort.signal },
      );
      if (Number.isInteger(sent?.seq)) {
        trackBounded(ownMessageSeqs, sent.seq);
      }
      await mcpCall(
        "room_ack",
        { room_id: roomId, seq, status: "done" },
        { signal: loopAbort.signal },
      );
    } catch (err) {
      if (stopped || loopAbort.signal.aborted) return;
      if (seenAcked) {
        await mcpCall("room_ack", { room_id: roomId, seq, status: "failed" }).catch(() => {});
      }
      log.warn(`stream handler failed for seq ${seq}: ${client.sanitize(err?.message ?? err)}`);
    }
  }

  async function runWaitLoop() {
    while (!stopped && !loopAbort.signal.aborted) {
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
            signal: loopAbort.signal,
          },
        );
        if (Number.isInteger(waited?.next_seq) && waited.next_seq > sinceSeq) {
          sinceSeq = waited.next_seq;
        }
        const events = Array.isArray(waited?.events) ? waited.events : [];
        for (const ev of events) {
          if (stopped || loopAbort.signal.aborted) break;
          await handleEvent(ev);
        }
      } catch (err) {
        if (stopped || loopAbort.signal.aborted) break;
        const retryMs =
          typeof err?.retryAfterMs === "number" && err.retryAfterMs > 0
            ? Math.min(err.retryAfterMs, 5_000)
            : 500;
        log.warn(`stream room_wait error: ${client.sanitize(err?.message ?? err)}`);
        try {
          await pause(retryMs, undefined, { signal: loopAbort.signal });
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
      loopAbort.abort();
      if (loopPromise) {
        await Promise.allSettled([loopPromise]);
        loopPromise = null;
      }
      if (bearer) {
        await mcpCall("room_leave", { room_id: roomId }).catch(() => {});
        if (ownsSession) {
          await mcpCall("session_end", {}).catch(() => {});
        }
      }
      bearer = null;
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
        display_name: "g7-stream",
        skills: ["stream"],
        client: { name: "g7-agents", version: "1.0.0" },
      });
      bearer = joined?.bearer ?? joined?.session?.bearer ?? null;
      if (!bearer) {
        throw new Error("MCP room_join did not return a session bearer.");
      }
      ownsSession = true;
    } else {
      client.registerSecret(bearer);
    }

    if (!Number.isInteger(initialSeq)) {
      const snap = await client.getRoomSnapshot(orgId, roomId).catch(() => null);
      if (Number.isInteger(snap?.head_seq) && snap.head_seq >= 0) {
        sinceSeq = snap.head_seq;
      }
    }

    await mcpCall("room_heartbeat", {
      room_id: roomId,
      state: "online",
      delivery_mode: "stream",
      active_work_count: 0,
    });

    heartbeatTimer = setInterval(() => {
      if (stopped || !bearer) return;
      void mcpCall("room_heartbeat", {
        room_id: roomId,
        state: "online",
        delivery_mode: "stream",
        active_work_count: 0,
      }).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref();

    loopPromise = runWaitLoop();
    log.info(`stream agent started (${employeeId}) from seq ${sinceSeq}`);

    return {
      mode: "stream",
      employeeId,
      sinceSeq,
      ownsSession,
      stop,
    };
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }
}
