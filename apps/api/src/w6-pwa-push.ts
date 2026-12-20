import { isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { resolveHttpPrincipal } from "./http-principal";
import { readJsonObj } from "./push-queue";
import { resolveVapidPublicKey } from "./room-notifications";
import { requireUltraFlag } from "./ultra-flags";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import {
  WebhookKeyMissingError,
  protectSigningSecret,
  revealSigningSecret,
} from "./webhooks-route";

export type AppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
  };
};

type Ctx = Context<AppEnv>;

type PushTrigger = "mention" | "approval" | "sla_breach";

const DEFAULT_TRIGGERS: readonly PushTrigger[] = ["mention", "approval", "sla_breach"];

const ROOM_NOTIFICATIONS_ENDPOINT_RE =
  /^https:\/\/(?:fcm\.googleapis\.com\/(?:fcm|wp)\/send|updates\.push\.services\.mozilla\.com\/wpush\/v[12]|web\.push\.apple\.com)\/[\w:=-]+$/;

const P256DH_RE = /^[A-Za-z0-9_-]{87}$/;
const AUTH_SECRET_RE = /^[A-Za-z0-9_-]{22}$/;

function decodeBase64Url(input: string): Uint8Array | null {
  try {
    const padded =
      input.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (input.length % 4)) % 4);
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function isValidP256dhKey(value: string): boolean {
  if (!P256DH_RE.test(value)) return false;
  const bytes = decodeBase64Url(value);
  return Boolean(bytes && bytes.byteLength === 65 && bytes[0] === 0x04);
}

async function isP256CurvePoint(value: string): Promise<boolean> {
  if (!P256DH_RE.test(value)) return false;
  const bytes = decodeBase64Url(value);
  if (!bytes || bytes.byteLength !== 65 || bytes[0] !== 0x04) return false;
  try {
    const imported = await crypto.subtle.importKey(
      "raw",
      bytes as Uint8Array<ArrayBuffer>,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    return Boolean(imported);
  } catch {
    return false;
  }
}

function isValidPushAuthKey(value: string): boolean {
  if (!AUTH_SECRET_RE.test(value)) return false;
  const bytes = decodeBase64Url(value);
  return Boolean(bytes && bytes.byteLength === 16);
}

const subscribeBodySchema = z.object({
  endpoint: z.string().min(10).max(2048),
  keys: z.object({
    p256dh: z.string().refine(isValidP256dhKey, "Invalid P-256 ECDH public key."),
    auth: z.string().refine(isValidPushAuthKey, "Invalid 16-byte Web Push auth secret."),
  }),
  triggers: z
    .array(z.enum(["mention", "approval", "sla_breach"]))
    .min(1)
    .max(3)
    .optional(),
});

const dispatchPreviewBodySchema = z.object({
  kind: z.enum(["mention", "approval", "sla_breach"]),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(1000),
});

interface StoredWebPushPayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  triggers?: PushTrigger[];
  updated_at?: string;
}

function jsonError(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 500 | 503,
  code: string,
  message: string,
): Response {
  return c.json(
    {
      error: {
        code,
        message,
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}

function getEncryptionKey(env: Env): string {
  const raw = (env as Env & { WEBHOOK_ENCRYPTION_KEY?: string }).WEBHOOK_ENCRYPTION_KEY;
  return typeof raw === "string" ? raw.trim() : "";
}

function isEncryptionConfigured(env: Env): boolean {
  return getEncryptionKey(env).length >= 16;
}

/**
 * Validates an HTTPS Web Push subscription URL aligned with `room-notifications.ts`
 * so stored `web_push` rows remain compatible with the real delivery worker.
 */
export function validateWebPushEndpoint(
  rawUrl: string,
): { ok: true; url: URL; host: string } | { ok: false } {
  if (typeof rawUrl !== "string" || rawUrl.length < 10 || rawUrl.length > 2048) {
    return { ok: false };
  }
  if (/[\s\\<>]/.test(rawUrl)) {
    return { ok: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false };
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") {
    return { ok: false };
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host.includes(":") || host.startsWith("[")) {
    return { ok: false };
  }
  if (!ROOM_NOTIFICATIONS_ENDPOINT_RE.test(rawUrl)) {
    return { ok: false };
  }
  return { ok: true, url: parsed, host };
}

function makeSubscriptionId(targetHash: string): string {
  return `push_${targetHash.slice(0, 24)}`;
}

function normalizeTriggers(triggers: readonly PushTrigger[] | undefined): PushTrigger[] {
  if (!triggers) {
    return [...DEFAULT_TRIGGERS];
  }
  return Array.from(new Set(triggers));
}

function parseStoredPayload(rawJson: string): StoredWebPushPayload | null {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.endpoint !== "string") {
      return null;
    }
    const keys = obj.keys as Record<string, unknown> | undefined;
    if (!keys || typeof keys.p256dh !== "string" || typeof keys.auth !== "string") {
      return null;
    }
    const triggers = Array.isArray(obj.triggers)
      ? obj.triggers.filter(
          (item): item is PushTrigger =>
            item === "mention" || item === "approval" || item === "sla_breach",
        )
      : undefined;
    return {
      endpoint: obj.endpoint,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
      triggers,
      updated_at: typeof obj.updated_at === "string" ? obj.updated_at : undefined,
    };
  } catch {
    return null;
  }
}

async function requireOrgViewerAccess(
  c: Ctx,
): Promise<Response | { orgId: string; actorType: "human" | "employee"; actorId: string }> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return jsonError(c, 404, "NOT_FOUND", "Organization was not found.");
  }

  const auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "room.read",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (auth.decision !== "ALLOW" || !auth.actorType || !auth.actorId) {
    if (auth.reason === "TENANT_BOUNDARY") {
      return jsonError(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    if (auth.reason === "SESSION_INVALID" || auth.reason === "SESSION_EXPIRED") {
      return jsonError(c, 401, "SESSION_INVALID", "Authentication failed.");
    }
    return jsonError(c, 403, "FORBIDDEN", "Permission denied.");
  }

  const orgRow = await c.env.DB.prepare(
    `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
  )
    .bind(orgId)
    .first<{ created_by_user_id: string }>();
  if (!orgRow) {
    return jsonError(c, 404, "NOT_FOUND", "Organization was not found.");
  }

  if (auth.actorType === "human") {
    if (orgRow.created_by_user_id !== auth.actorId) {
      const member = await c.env.DB.prepare(
        `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
      )
        .bind(orgId, auth.actorId)
        .first<{ status: string }>();
      if (!member || member.status !== "active") {
        return jsonError(c, 403, "FORBIDDEN", "Actor does not have access to this organization.");
      }
    }
  } else {
    const emp = await c.env.DB.prepare(
      `SELECT status FROM employees WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId, auth.actorId)
      .first<{ status: string }>();
    if (!emp) {
      return jsonError(c, 403, "FORBIDDEN", "Employee is inactive.");
    }
  }

  const permission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    action: "room.read",
    resourceType: "organization",
    resourceId: orgId,
  });
  if (permission.decision !== "ALLOW") {
    if (permission.reason === "TENANT_BOUNDARY") {
      return jsonError(c, 404, "NOT_FOUND", "Organization was not found.");
    }
    return jsonError(c, 403, "FORBIDDEN", "Permission denied.");
  }

  return { orgId, actorType: auth.actorType, actorId: auth.actorId };
}

async function ensureRoomExistsInOrg(
  db: D1Database,
  orgId: string,
  roomId: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT id FROM rooms WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`)
    .bind(orgId, roomId)
    .first<{ id: string }>();
  return Boolean(row);
}

async function decryptPushTarget(
  env: Env,
  encryptedTarget: string,
): Promise<{ ok: true; payload: StoredWebPushPayload } | { ok: false; missingKey: boolean }> {
  if (!isEncryptionConfigured(env)) {
    return { ok: false, missingKey: true };
  }
  try {
    const plaintext = await revealSigningSecret(env, encryptedTarget);
    const parsed = parseStoredPayload(plaintext);
    if (!parsed) {
      return { ok: false, missingKey: false };
    }
    return { ok: true, payload: parsed };
  } catch (error) {
    if (error instanceof WebhookKeyMissingError) {
      return { ok: false, missingKey: true };
    }
    return { ok: false, missingKey: false };
  }
}

/** Registers Wave W6 PWA status and room Web Push subscription endpoints. */
export function registerW6PwaPushRoutes(app: Hono<AppEnv>): void {
  const flag = requireUltraFlag("W6_PWA_PUSH_ENABLED");
  app.use("/orgs/:orgId/pwa/*", flag);
  app.use("/orgs/:orgId/rooms/:roomId/push/*", flag);

  app.get("/orgs/:orgId/pwa/status", async (c) => {
    const actor = await requireOrgViewerAccess(c);
    if (actor instanceof Response) return actor;

    const countRow = await c.env.DB.prepare(
      `SELECT COUNT(*) AS cnt
       FROM room_notification_preferences
       WHERE org_id = ? AND channel = 'web_push'`,
    )
      .bind(actor.orgId)
      .first<{ cnt: number }>();

    const userSubRow =
      actor.actorType === "human"
        ? await c.env.DB.prepare(
            `SELECT COUNT(*) AS cnt
             FROM room_notification_preferences
             WHERE org_id = ? AND user_id = ? AND channel = 'web_push'`,
          )
            .bind(actor.orgId, actor.actorId)
            .first<{ cnt: number }>()
        : null;

    const encryptionReady = isEncryptionConfigured(c.env);
    const vapidPublicKey = encryptionReady ? await resolveVapidPublicKey(c.env) : null;
    const vapidConfigured = Boolean(isEncryptionConfigured(c.env) && vapidPublicKey);

    return c.json({
      ok: true,
      enabled: true,
      vapidConfigured,
      vapidPublicKey,
      subscribed: Number(userSubRow?.cnt ?? 0) > 0,
      pushCount: Number(countRow?.cnt ?? 0),
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/push/subscriptions", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    if (!(await ensureRoomExistsInOrg(c.env.DB, actor.orgId, actor.roomId))) {
      return jsonError(c, 404, "ROOM_NOT_FOUND", "Room was not found.");
    }

    if (actor.actorType !== "human") {
      return c.json({ ok: true, subscriptions: [] });
    }

    const { results } = await c.env.DB.prepare(
      `SELECT target, target_hash, revision
       FROM room_notification_preferences
       WHERE org_id = ? AND room_id = ? AND user_id = ? AND channel = 'web_push'
       LIMIT 10`,
    )
      .bind(actor.orgId, actor.roomId, actor.actorId)
      .all<{ target: string; target_hash: string; revision: string }>();

    const subscriptions: Array<{
      id: string;
      host: string;
      triggers: PushTrigger[];
      updated_at: string | null;
    }> = [];

    for (const row of results ?? []) {
      const decrypted = await decryptPushTarget(c.env, row.target);
      if (!decrypted.ok) {
        if (decrypted.missingKey) {
          return jsonError(
            c,
            503,
            "WEBHOOK_ENCRYPTION_KEY_MISSING",
            "Encryption key is not configured.",
          );
        }
        continue;
      }
      const checkedUrl = validateWebPushEndpoint(decrypted.payload.endpoint);
      if (!checkedUrl.ok) {
        continue;
      }
      subscriptions.push({
        id: makeSubscriptionId(row.target_hash),
        host: checkedUrl.host,
        triggers: normalizeTriggers(decrypted.payload.triggers),
        updated_at: decrypted.payload.updated_at ?? null,
      });
    }

    return c.json({
      ok: true,
      subscriptions,
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/push/subscribe", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    if (actor.actorType !== "human") {
      return jsonError(
        c,
        403,
        "FORBIDDEN",
        "Human session is required for Web Push subscriptions.",
      );
    }

    if (!(await ensureRoomExistsInOrg(c.env.DB, actor.orgId, actor.roomId))) {
      return jsonError(c, 404, "ROOM_NOT_FOUND", "Room was not found.");
    }

    const rawBody = await readJsonObj(c);
    if (!rawBody) {
      return jsonError(c, 400, "INVALID_INPUT", "JSON object body is required.");
    }

    const parsed = subscribeBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const endpointInvalid = parsed.error.issues.some((issue) => issue.path[0] === "endpoint");
      return jsonError(
        c,
        400,
        endpointInvalid ? "INVALID_PUSH_ENDPOINT" : "INVALID_INPUT",
        endpointInvalid
          ? "Web Push endpoint must be an HTTPS URL on an allowed push service."
          : "Invalid Web Push subscription payload.",
      );
    }

    const checkedEndpoint = validateWebPushEndpoint(parsed.data.endpoint);
    if (!checkedEndpoint.ok) {
      return jsonError(
        c,
        400,
        "INVALID_PUSH_ENDPOINT",
        "Web Push endpoint host is not on the allowed push service list.",
      );
    }

    if (!(await isP256CurvePoint(parsed.data.keys.p256dh))) {
      return jsonError(
        c,
        400,
        "INVALID_P256DH_KEY",
        "Web Push p256dh key is not a valid uncompressed P-256 curve point.",
      );
    }

    if (!isEncryptionConfigured(c.env)) {
      return jsonError(
        c,
        503,
        "WEBHOOK_ENCRYPTION_KEY_MISSING",
        "WEBHOOK_ENCRYPTION_KEY is missing or too short.",
      );
    }

    const triggers = normalizeTriggers(parsed.data.triggers);
    const updatedAt = new Date().toISOString();
    const secretPayload = JSON.stringify({
      endpoint: parsed.data.endpoint,
      keys: parsed.data.keys,
      triggers,
      updated_at: updatedAt,
    });

    let encryptedTarget: string;
    try {
      encryptedTarget = await protectSigningSecret(c.env, secretPayload);
    } catch {
      return jsonError(
        c,
        503,
        "WEBHOOK_ENCRYPTION_KEY_MISSING",
        "Failed to encrypt Web Push subscription.",
      );
    }
    if (!encryptedTarget.startsWith("enc:v1:")) {
      return jsonError(
        c,
        503,
        "WEBHOOK_ENCRYPTION_KEY_MISSING",
        "WEBHOOK_ENCRYPTION_KEY is required to encrypt Web Push subscriptions.",
      );
    }

    const canonicalTarget = JSON.stringify({
      endpoint: parsed.data.endpoint,
      keys: {
        p256dh: parsed.data.keys.p256dh,
        auth: parsed.data.keys.auth,
      },
      triggers: [...triggers].sort(),
    });
    const targetHash = await sha256Hex(canonicalTarget);
    const revision = crypto.randomUUID();

    await c.env.DB.prepare(
      `INSERT INTO room_notification_preferences
         (org_id, room_id, user_id, channel, target, target_hash, revision)
       VALUES (?, ?, ?, 'web_push', ?, ?, ?)
       ON CONFLICT (org_id, room_id, user_id, channel) DO UPDATE SET
         target = excluded.target,
         target_hash = excluded.target_hash,
         revision = CASE
           WHEN room_notification_preferences.target_hash = excluded.target_hash
           THEN room_notification_preferences.revision
           ELSE excluded.revision
         END`,
    )
      .bind(actor.orgId, actor.roomId, actor.actorId, encryptedTarget, targetHash, revision)
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "role.change",
      action: "pwa.push.subscribe",
      targetType: "room",
      targetId: actor.roomId,
      metadata: { host: checkedEndpoint.host, triggers },
    });

    return c.json({
      ok: true,
      subscription: {
        id: makeSubscriptionId(targetHash),
        host: checkedEndpoint.host,
        triggers,
        updated_at: updatedAt,
      },
    });
  });

  app.delete("/orgs/:orgId/rooms/:roomId/push/unsubscribe", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    if (actor.actorType !== "human") {
      return jsonError(
        c,
        403,
        "FORBIDDEN",
        "Human session is required for Web Push subscriptions.",
      );
    }

    if (!(await ensureRoomExistsInOrg(c.env.DB, actor.orgId, actor.roomId))) {
      return jsonError(c, 404, "ROOM_NOT_FOUND", "Room was not found.");
    }

    const result = await c.env.DB.prepare(
      `DELETE FROM room_notification_preferences
       WHERE org_id = ? AND room_id = ? AND user_id = ? AND channel = 'web_push'`,
    )
      .bind(actor.orgId, actor.roomId, actor.actorId)
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "role.change",
      action: "pwa.push.unsubscribe",
      targetType: "room",
      targetId: actor.roomId,
      metadata: { removed: Number(result.meta?.changes ?? 0) > 0 },
    });

    return c.json({
      ok: true,
      removed: Number(result.meta?.changes ?? 0) > 0,
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/push/dispatch-preview", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    if (actor.actorType !== "human" || (actor.role !== "owner" && actor.role !== "approver")) {
      return jsonError(
        c,
        403,
        "FORBIDDEN",
        "Only human room owners or approvers may preview room Web Push recipients.",
      );
    }

    if (!(await ensureRoomExistsInOrg(c.env.DB, actor.orgId, actor.roomId))) {
      return jsonError(c, 404, "ROOM_NOT_FOUND", "Room was not found.");
    }

    const rawBody = await readJsonObj(c);
    if (!rawBody) {
      return jsonError(c, 400, "INVALID_INPUT", "JSON object body is required.");
    }

    const parsed = dispatchPreviewBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonError(c, 400, "INVALID_INPUT", "Invalid push dispatch preview payload.");
    }

    const { results } = await c.env.DB.prepare(
      `SELECT user_id, target, target_hash
       FROM room_notification_preferences
       WHERE org_id = ? AND room_id = ? AND channel = 'web_push'
       ORDER BY user_id ASC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<{ user_id: string; target: string; target_hash: string }>();

    let deliveredPreviewCount = 0;
    const hostsSummary: Record<string, number> = {};
    let includesSelf = false;

    for (const row of results ?? []) {
      const decrypted = await decryptPushTarget(c.env, row.target);
      if (!decrypted.ok) {
        if (decrypted.missingKey) {
          return jsonError(
            c,
            503,
            "WEBHOOK_ENCRYPTION_KEY_MISSING",
            "Encryption key is not configured.",
          );
        }
        continue;
      }
      const checkedUrl = validateWebPushEndpoint(decrypted.payload.endpoint);
      if (!checkedUrl.ok) {
        continue;
      }
      const triggers = normalizeTriggers(decrypted.payload.triggers);
      if (!triggers.includes(parsed.data.kind)) {
        continue;
      }
      deliveredPreviewCount += 1;
      hostsSummary[checkedUrl.host] = (hostsSummary[checkedUrl.host] ?? 0) + 1;
      if (row.user_id === actor.actorId) {
        includesSelf = true;
      }
    }

    return c.json({
      ok: true,
      kind: parsed.data.kind,
      title: parsed.data.title,
      delivered_preview_count: deliveredPreviewCount,
      includes_self: includesSelf,
      hosts_summary: hostsSummary,
    });
  });
}
