import { sha256Hex } from "@ai-company/domain";
import { z } from "zod";
import { buildOutboundRequest } from "./chat-bridges";
import { readJsonObj } from "./push-queue";
import { roomAccess, type ApiApp } from "./room-access";
import { isV7GatewayEnabled } from "./v7-flag";
import {
  fetchWithTimeout,
  protectSigningSecret,
  revealSigningSecret,
  WebhookKeyMissingError,
} from "./webhooks-route";

const messages = {
  approval: "Approval requested",
  sla: "Agent overdue",
  completed: "Task completed",
};
type Event = keyof typeof messages;
const subscription = z.object({
  endpoint: z
    .string()
    .max(2048)
    .regex(
      /^https:\/\/(?:fcm\.googleapis\.com\/(?:fcm|wp)\/send|updates\.push\.services\.mozilla\.com\/wpush\/v[12]|web\.push\.apple\.com)\/[\w:=-]+$/,
    ),
  keys: z.object({
    p256dh: z.string().regex(/^[\w-]{87}$/),
    auth: z.string().regex(/^[\w-]{22}$/),
  }),
});
const changes = z
  .object({
    email: z.boolean(),
    web_push: subscription.or(z.literal(false)),
    telegram: z
      .string()
      .regex(/^chb_[a-f0-9]{32}$/)
      .or(z.literal(false)),
  })
  .partial()
  .strict();
const bytes = (s: string) => new TextEncoder().encode(s);
const decode = (s: string) =>
  Uint8Array.from(
    atob(s.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (s.length % 4)) % 4)),
    (c) => c.charCodeAt(0),
  );
const encode = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const ecdh = { name: "ECDH", namedCurve: "P-256" };
const importPeer = (raw: Uint8Array<ArrayBuffer>) =>
  crypto.subtle.importKey("raw", raw, ecdh, false, []);

async function deriveVapidKeyPair(env: Env) {
  const { VAPID_PRIVATE_JWK, VAPID_SUBJECT } = env as Env & {
    VAPID_PRIVATE_JWK?: string;
    VAPID_SUBJECT?: string;
  };
  if (!VAPID_PRIVATE_JWK || !VAPID_SUBJECT || !/^(https:\/\/|mailto:)/.test(VAPID_SUBJECT))
    return null;
  const jwk: JsonWebKey = JSON.parse(VAPID_PRIVATE_JWK);
  if (typeof jwk?.x !== "string" || typeof jwk?.y !== "string") return null;
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const x = decode(jwk.x);
  const y = decode(jwk.y);
  if (x.byteLength !== 32 || y.byteLength !== 32) return null;
  const publicKey = encode(new Uint8Array([4, ...x, ...y]));
  return { key, publicKey, sub: VAPID_SUBJECT };
}

async function vapid(env: Env) {
  const { WEBHOOK_ENCRYPTION_KEY } = env as Env & {
    WEBHOOK_ENCRYPTION_KEY?: string;
  };
  if ((WEBHOOK_ENCRYPTION_KEY?.trim().length ?? 0) < 16) return null;
  return deriveVapidKeyPair(env);
}

export async function isValidP256PublicKey(value: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{87}$/.test(value)) return false;
  try {
    const raw = decode(value);
    if (raw.byteLength !== 65 || raw[0] !== 0x04) return false;
    return Boolean(await importPeer(raw));
  } catch {
    return false;
  }
}

export async function resolveVapidPublicKey(env: Env): Promise<string | null> {
  const derived = await deriveVapidKeyPair(env).catch(() => null);
  if (derived?.publicKey) return derived.publicKey;
  const rawFallback = (env as Env & { WEB_PUSH_PUBLIC_KEY?: string }).WEB_PUSH_PUBLIC_KEY;
  if (typeof rawFallback !== "string") return null;
  const trimmed = rawFallback.trim();
  if (!trimmed) return null;
  return (await isValidP256PublicKey(trimmed)) ? trimmed : null;
}

async function telegram(db: D1Database, org: string, room: string, user: string, id: string) {
  const bridge = await db
    .prepare(
      `SELECT b.external_channel_id,b.bot_token_enc FROM chat_app_bridges b
    JOIN room_memberships m ON m.org_id=b.org_id AND m.room_id=b.room_id AND m.employee_id=b.employee_id
    JOIN employees e ON e.org_id=b.org_id AND e.id=b.employee_id
    WHERE b.org_id=? AND b.room_id=? AND b.created_by_user_id=? AND b.id=? AND b.platform='telegram'
    AND b.status='active' AND m.status='active' AND e.status='active' AND b.bot_token_enc LIKE 'enc:v1:%'`,
    )
    .bind(org, room, user, id)
    .first<{ external_channel_id: string; bot_token_enc: string }>();
  // Telegram private chats use positive user IDs. Reject groups, channels and
  // aliases both at opt-in and when revalidating existing subscriptions.
  return bridge &&
    /^[1-9]\d{0,15}$/.test(bridge.external_channel_id) &&
    Number(bridge.external_channel_id) < 2 ** 52
    ? bridge
    : null;
}

export function registerRoomNotifications(app: ApiApp) {
  app.on(["GET", "PUT"], "/orgs/:orgId/rooms/:roomId/ops/notifications", async (c) => {
    const actor = await roomAccess(c);
    if (actor instanceof Response) return actor;
    if (actor.actorType !== "human" || !c.req.header("authorization")?.startsWith("Bearer hum_"))
      return c.json({ error: { code: "FORBIDDEN" } }, 403);
    const scope = [actor.orgId, actor.roomId, actor.actorId] as const;
    const db = c.env.DB;
    const config = await vapid(c.env).catch(() => null);
    const where = "org_id=? AND room_id=? AND user_id=?";
    if (c.req.method === "PUT") {
      const input = changes.safeParse(await readJsonObj(c));
      const invalid = () => c.json({ error: { code: "INVALID_INPUT" } }, 400);
      if (!input.success || !Object.keys(input.data).length) return invalid();
      const writes = [];
      for (const [channel, value] of Object.entries(input.data)) {
        if (!value) {
          writes.push(
            db
              .prepare(`DELETE FROM room_notification_preferences WHERE ${where} AND channel=?`)
              .bind(...scope, channel),
          );
          continue;
        }
        let target = "";
        if (typeof value === "string") {
          if (!(await telegram(db, ...scope, value)))
            return c.json({ error: { code: "NOT_FOUND" } }, 404);
          target = value;
        } else if (typeof value === "object") {
          if (!config) return c.json({ error: { code: "PUSH_UNAVAILABLE" } }, 503);
          const raw = decode(value.keys.p256dh);
          if (raw[0] !== 4 || !(await importPeer(raw).catch(() => null))) return invalid();
          try {
            target = await protectSigningSecret(c.env, JSON.stringify(value));
          } catch (err) {
            if (err instanceof WebhookKeyMissingError) {
              return c.json({ error: { code: "WEBHOOK_ENCRYPTION_KEY_MISSING" } }, 503);
            }
            throw err;
          }
        }
        writes.push(
          db
            .prepare(
              `INSERT INTO room_notification_preferences(org_id,room_id,user_id,channel,target,target_hash,revision)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(org_id,room_id,user_id,channel) DO UPDATE SET
          target=excluded.target, target_hash=excluded.target_hash,
          revision=CASE WHEN target_hash=excluded.target_hash THEN revision ELSE excluded.revision END`,
            )
            .bind(
              ...scope,
              channel,
              target,
              await sha256Hex(JSON.stringify(value)),
              crypto.randomUUID(),
            ),
        );
      }
      await db.batch(writes);
    }
    const { results } = await db
      .prepare(`SELECT channel,target FROM room_notification_preferences WHERE ${where}`)
      .bind(...scope)
      .all<{ channel: string; target: string }>();
    const prefs = new Map(results.map((p) => [p.channel, p.target]));
    return c.json({
      email: prefs.has("email"),
      web_push: prefs.has("web_push"),
      telegram: prefs.get("telegram") ?? false,
      vapid_public_key: config?.publicKey ?? null,
    });
  });
}

// RFC 8291: a single final aes128gcm record, with a fresh ephemeral sender key.
async function encryptPush(keys: z.infer<typeof subscription>["keys"], text: string) {
  const subtle = crypto.subtle;
  const pair = (await subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
  const sender = new Uint8Array((await subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const peer = decode(keys.p256dh);
  const exchange = { name: "ECDH", public: await importPeer(peer) };
  const shared = await subtle.deriveBits(exchange, pair.privateKey, 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  async function hkdf(
    ikm: ArrayBuffer,
    salt: Uint8Array<ArrayBuffer>,
    info: Uint8Array,
    length: number,
  ) {
    const base = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    return subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, base, length);
  }
  const info = new Uint8Array([...bytes("WebPush: info\0"), ...peer, ...sender]);
  const ikm = await hkdf(shared, decode(keys.auth), info, 256);
  const cek = await hkdf(ikm, salt, bytes("Content-Encoding: aes128gcm\0"), 128);
  const iv = await hkdf(ikm, salt, bytes("Content-Encoding: nonce\0"), 96);
  const key = await subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const record = await subtle.encrypt({ name: "AES-GCM", iv }, key, bytes(text + "\x02"));
  return new Uint8Array([...salt, 0, 0, 16, 0, 65, ...sender, ...new Uint8Array(record)]);
}

function allowsWebPushEvent(triggers: unknown, event: Event): boolean {
  if (!Array.isArray(triggers)) return true;
  if (event === "approval") return triggers.includes("approval");
  if (event === "sla") return triggers.includes("sla_breach") || triggers.includes("sla");
  return true;
}

async function pushRequest(env: Env, rawSubscription: unknown, text: string) {
  const { endpoint, keys } = subscription.parse(rawSubscription);
  const config = await vapid(env);
  if (!config) throw new Error("PUSH_UNAVAILABLE");
  const claims = {
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 3600,
    sub: config.sub,
  };
  const jwt = [{ typ: "JWT", alg: "ES256" }, claims]
    .map((v) => encode(bytes(JSON.stringify(v))))
    .join(".");
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    config.key,
    bytes(jwt),
  );
  return {
    url: endpoint,
    headers: {
      authorization: `vapid t=${jwt}.${encode(new Uint8Array(signature))}, k=${config.publicKey}`,
      TTL: "3600",
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
    },
    body: await encryptPush(keys, text),
  };
}

type Job = {
  id: number;
  attempts: number;
  org_id: string;
  room_id: string;
  user_id: string;
  channel: string;
  event: Event;
};
async function deliver(env: Env, job: Job) {
  const row = await env.DB.prepare(
    `SELECT p.target FROM room_notification_jobs j JOIN active_room_notifications p
    USING(org_id,room_id,user_id,channel,revision) WHERE j.id=? AND j.attempts=? AND j.status='queued'`,
  )
    .bind(job.id, job.attempts)
    .first<{ target: string }>();
  if (!row) return "cancelled";
  if (job.channel === "email") return "stubbed";
  const text = `Kumiro · ${messages[job.event]} · ${job.room_id}`;
  let request;
  if (job.channel === "telegram") {
    const b = await telegram(env.DB, job.org_id, job.room_id, job.user_id, row.target);
    if (!b) return "cancelled";
    request = buildOutboundRequest(
      "telegram",
      b.external_channel_id,
      await revealSigningSecret(env, b.bot_token_enc),
      text,
    );
  } else {
    const parsedTarget = JSON.parse(await revealSigningSecret(env, row.target)) as {
      triggers?: unknown;
    };
    if (
      parsedTarget &&
      typeof parsedTarget === "object" &&
      !allowsWebPushEvent(parsedTarget.triggers, job.event)
    ) {
      return "cancelled";
    }
    request = await pushRequest(env, parsedTarget, text);
  }
  const { url, headers, body } = request;
  const res = await fetchWithTimeout(
    fetch,
    url,
    { method: "POST", redirect: "manual", headers, body },
    5000,
  );
  await res.body?.cancel();
  if (res.ok) return "sent";
  if (job.channel === "web_push" && [404, 410].includes(res.status)) {
    // A replacement subscription can arrive while this request is in flight.
    await env.DB.prepare(
      `DELETE FROM room_notification_preferences WHERE org_id=? AND room_id=?
      AND user_id=? AND channel='web_push' AND revision=(SELECT revision FROM room_notification_jobs WHERE id=?)`,
    )
      .bind(job.org_id, job.room_id, job.user_id, job.id)
      .run();
  }
  return res.status >= 500 || [408, 429].includes(res.status) ? "queued" : "failed";
}

const leaseMs = 120_000;
const retentionMs = 7 * 86_400_000;
const perUser = 4;
const perRoom = 8;

export async function dispatchRoomNotifications(env: Env, nowMs: number) {
  if (!isV7GatewayEnabled(env) || !Number.isSafeInteger(nowMs)) return;
  // Acknowledgments preserve due_ms = lease start + 2 minutes. A retry cannot
  // overwrite an attempt inside the rolling minute. Count in-flight leases too.
  // Rank eligible jobs before LIMIT, taking one turn per org per round and
  // preferring the least recently served orgs when a page can't fit them all.
  const { results } = await env.DB.prepare(
    `WITH recent AS MATERIALIZED (
       SELECT user_id,room_id FROM room_notification_jobs WHERE attempts>0 AND due_ms>?1
     ), users AS (
       SELECT id,org_id,room_id,
         ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY id) + COALESCE(u.used,0) AS user_slot
       FROM room_notification_jobs
       LEFT JOIN (SELECT user_id,COUNT(*) AS used FROM recent GROUP BY user_id) u USING(user_id)
       WHERE status='queued' AND due_ms<=?2
     ), rooms_due AS (
       SELECT id,org_id,
         ROW_NUMBER() OVER (PARTITION BY room_id ORDER BY id) + COALESCE(r.used,0) AS room_slot
       FROM users
       LEFT JOIN (SELECT room_id,COUNT(*) AS used FROM recent GROUP BY room_id) r USING(room_id)
       WHERE user_slot<=?3
     ), turns AS (
       SELECT id,org_id,ROW_NUMBER() OVER (PARTITION BY org_id ORDER BY id) AS turn
       FROM rooms_due WHERE room_slot<=?4
     )
     UPDATE room_notification_jobs SET attempts=attempts+1,due_ms=?5
     WHERE id IN (SELECT id FROM turns t ORDER BY turn,
       (SELECT MAX(j.due_ms) FROM room_notification_jobs j WHERE j.org_id=t.org_id AND j.attempts>0),
       id LIMIT 12)
     RETURNING id,attempts,org_id,room_id,user_id,channel,event`,
  )
    .bind(nowMs + leaseMs - 60_000, nowMs, perUser, perRoom, nowMs + leaseMs)
    .all<Job>();
  for (const job of results) {
    const status = job.attempts > 3 ? "failed" : await deliver(env, job).catch(() => "queued");
    await env.DB.prepare(`UPDATE room_notification_jobs SET status=? WHERE id=? AND attempts=?`)
      .bind(status === "queued" && job.attempts >= 3 ? "failed" : status, job.id, job.attempts)
      .run();
  }
  // Preserve recent deduplication keys and never sweep a queued retry or lease.
  await env.DB.prepare(
    `DELETE FROM room_notification_jobs WHERE id IN (
       SELECT id FROM room_notification_jobs
       WHERE status IN ('sent','stubbed','cancelled','failed') AND due_ms<=?
       ORDER BY status,due_ms,id LIMIT 100)`,
  )
    .bind(nowMs - retentionMs)
    .run();
}
