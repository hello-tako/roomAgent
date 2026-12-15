import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { clearInterval, setInterval } from "node:timers";
import { getConfigSecrets } from "./config.mjs";
import { isAddressedRoomMessage } from "./stream-agent.mjs";

const MAX_REPLAY_SKEW_SEC = 300;
const MAX_BODY_BYTES = 256 * 1024;
const HEARTBEAT_INTERVAL_MS = 20_000;
const MAX_SEEN_KEYS = 10_000;

function trackBounded(set, key) {
  if (set.has(key)) return false;
  set.add(key);
  if (set.size > MAX_SEEN_KEYS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  return true;
}

export function verifyPushSignature(
  signingSecret,
  signatureHeader,
  rawBody,
  nowSec = Math.floor(Date.now() / 1000),
) {
  if (
    typeof signingSecret !== "string" ||
    !signingSecret ||
    typeof signatureHeader !== "string" ||
    !signatureHeader
  ) {
    return false;
  }

  let tsPart = null;
  let v1Part = null;
  for (const part of signatureHeader.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "t" && v) tsPart = v;
    if (k === "v1" && v) v1Part = v;
  }

  if (!tsPart || !v1Part || !/^\d{10,12}$/.test(tsPart) || !/^[0-9a-f]{64}$/i.test(v1Part)) {
    return false;
  }

  const ts = Number(tsPart);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > MAX_REPLAY_SKEW_SEC) {
    return false;
  }

  const expected = createHmac("sha256", signingSecret).update(`${ts}.${rawBody}`, "utf8").digest();
  const actual = Buffer.from(v1Part, "hex");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        reject(new Error("BODY_TOO_LARGE"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

export async function startPushAgent({
  config,
  client,
  employeeId,
  logger = null,
  nowFn = () => Math.floor(Date.now() / 1000),
}) {
  const secrets = getConfigSecrets(config);
  const { orgId, roomId, run } = config;
  const log = logger ?? { info: () => {}, warn: () => {}, error: () => {} };

  let pat = secrets.pushPat ?? null;
  let mintedTokenId = null;
  let targetId = null;
  let signingSecret = null;
  let heartbeatTimer = null;
  let stopped = false;
  let stopPromise = null;

  const seenDeliveries = new Set();
  const seenSeqs = new Set();
  const ownMessageSeqs = new Set();
  const inFlight = new Set();

  async function processPushEvent(payload) {
    if (stopped) return;
    if (!payload || typeof payload !== "object") return;
    if (payload.type !== "room.message.created") return;

    const data = payload.data && typeof payload.data === "object" ? payload.data : {};
    const evRoomId = payload.room_id ?? data.room_id;
    const seq = Number(payload.seq ?? data.seq);
    if (evRoomId !== roomId || !Number.isInteger(seq) || seq < 1) return;
    if (data.agent_turn_paused === true) return;
    if (data.actor_type === "employee" && data.actor_id === employeeId) return;
    if (
      (data.mentions !== undefined || data.mentions_json !== undefined) &&
      !isAddressedRoomMessage({ type: "message.created", seq, data }, employeeId, ownMessageSeqs)
    ) {
      return;
    }
    if (!trackBounded(seenSeqs, seq)) return;

    let seenAcked = false;
    try {
      await client.ackRoomDelivery(roomId, seq, pat, { status: "seen" });
      seenAcked = true;
      await client.ackRoomDelivery(roomId, seq, pat, { status: "working" });
      const posted = await client.postRoomMessage(roomId, pat, {
        body: `Ack push seq ${seq}`,
        reply_to_seq: seq,
        idempotencyKey: `g7_push_${run}_${seq}`.slice(0, 80),
      });
      if (Number.isInteger(posted?.seq)) {
        trackBounded(ownMessageSeqs, posted.seq);
      }
      await client.ackRoomDelivery(roomId, seq, pat, { status: "done" });
    } catch (err) {
      if (seenAcked) {
        await client.ackRoomDelivery(roomId, seq, pat, { status: "failed" }).catch(() => {});
      }
      log.warn(`push handler failed for seq ${seq}: ${client.sanitize(err?.message ?? err)}`);
    }
  }

  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && pathname === "/healthz") {
      sendJson(res, 200, { ok: true, mode: "push" });
      return;
    }
    if (req.method !== "POST" || pathname !== "/webhook/push") {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    let rawBody;
    try {
      rawBody = await readRawBody(req);
    } catch (err) {
      const isTooLarge = err?.message === "BODY_TOO_LARGE";
      sendJson(
        res,
        isTooLarge ? 413 : 400,
        { error: isTooLarge ? "payload_too_large" : "invalid_body" },
        isTooLarge ? { connection: "close" } : {},
      );
      return;
    }

    const sigHeader = req.headers["x-kumiro-signature-256"];
    if (!verifyPushSignature(signingSecret, sigHeader, rawBody, nowFn())) {
      sendJson(res, 401, { error: "invalid_signature" });
      return;
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    const rawDeliveryId = req.headers["x-kumiro-delivery-id"] ?? req.headers["x-kumiro-delivery"];
    const deliveryId =
      typeof rawDeliveryId === "string" && rawDeliveryId.trim() ? rawDeliveryId.trim() : null;
    if (deliveryId && !trackBounded(seenDeliveries, deliveryId)) {
      sendJson(res, 200, { ok: true, duplicate: true });
      return;
    }

    sendJson(res, 200, { ok: true });
    const job = processPushEvent(payload).finally(() => {
      inFlight.delete(job);
    });
    inFlight.add(job);
  });

  async function stop() {
    if (stopPromise) return stopPromise;
    stopped = true;
    stopPromise = (async () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (inFlight.size > 0) {
        await Promise.race([
          Promise.allSettled([...inFlight]),
          new Promise((resolve) => setTimeout(resolve, 3_000).unref()),
        ]);
      }
      if (pat) {
        try {
          await client.postRoomHeartbeat(roomId, pat, {
            state: "offline",
            delivery_mode: "push",
            active_work_count: 0,
          });
        } catch {
          // Best-effort offline heartbeat.
        }
      }
      if (server.listening) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(() => resolve()));
      }
      if (targetId) {
        try {
          await client.deletePushTarget(orgId, employeeId, targetId);
        } catch {
          // Best-effort target cleanup.
        }
        targetId = null;
      }
      if (mintedTokenId) {
        try {
          await client.revokeToken(orgId, mintedTokenId);
        } catch {
          // Best-effort token cleanup.
        }
        mintedTokenId = null;
      }
      signingSecret = null;
      pat = null;
    })();
    return stopPromise;
  }

  try {
    if (!pat) {
      const minted = await client.mintBotPat({
        orgId,
        employeeId,
        run,
        mode: "push",
        scopes: ["room.read", "room.message.send"],
        expiresInDays: 1,
      });
      pat = minted.token;
      mintedTokenId = minted.id;
    } else {
      client.registerSecret(pat);
    }

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.push.port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const address = server.address();
    const localPort = typeof address === "object" && address ? address.port : config.push.port;
    const publicBase = config.push.publicUrl.replace(/\/+$/, "");
    const targetUrl = publicBase.endsWith("/webhook/push")
      ? publicBase
      : `${publicBase}/webhook/push`;

    const registered = await client.registerPushTarget(orgId, employeeId, {
      kind: "webhook",
      url: targetUrl,
    });
    targetId = registered.id;
    signingSecret = registered.signing_secret;

    await client.postRoomHeartbeat(roomId, pat, {
      state: "online",
      delivery_mode: "push",
      active_work_count: 0,
    });

    heartbeatTimer = setInterval(() => {
      if (stopped || !pat) return;
      void client
        .postRoomHeartbeat(roomId, pat, {
          state: "online",
          delivery_mode: "push",
          active_work_count: inFlight.size,
        })
        .catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref();

    log.info(`push agent started (${employeeId}) listening on 127.0.0.1:${localPort}`);

    return {
      mode: "push",
      employeeId,
      localPort,
      localUrl: `http://127.0.0.1:${localPort}/webhook/push`,
      targetId,
      targetUrl,
      stop,
    };
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }
}
