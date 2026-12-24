import { sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { randomHex } from "./gateway-auth";
import { controls, limitedBody } from "./platform-control";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import * as w7TeamEnterpriseGrowth from "./w7-team-enterprise-growth";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import {
  enforceAgentEgressPolicyIfEnabled,
  enforceContextTaintGuardIfEnabled,
  enforcePinnedToolSchemaIfEnabled,
  markRoomTaintedFromExternalInboundIfEnabled,
  registerV9AgentFirewallRoutes,
} from "./v9-agent-firewall";
import {
  isSpeculativeBranchRoom,
  recordSpeculativeShadowOutbound,
} from "./v10-time-travel-branching";
import { enforceV9AbacAndCapabilitySandboxIfEnabled } from "./v9-abac-simulator";
import { registerV9Ecosystem2WayRoutes } from "./v9-ecosystem-2way";
import { decryptOrgEnvelopeV2, KmsEnvelopeError } from "./v9-finops-kms-v2";
import {
  createIpPinnedFetch,
  EgressDnsRebindError,
  fetchWithTimeout,
  hmacSha256Hex,
  protectSigningSecret,
  resolveAndAssertSafeWebhookUrl,
  revealSigningSecret,
  timingSafeEqualHex,
  WebhookKeyMissingError,
} from "./webhooks-route";

export type AppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
  };
};

type Ctx = Context<AppEnv>;

async function isW7OrgAbuseLocked(db: D1Database, orgId: string): Promise<boolean> {
  const exportedFn = (
    w7TeamEnterpriseGrowth as {
      isOrgAbuseLocked?: (database: D1Database, organizationId: string) => Promise<boolean>;
    }
  ).isOrgAbuseLocked;
  if (typeof exportedFn === "function") {
    return exportedFn(db, orgId);
  }
  const row = await db
    .prepare(`SELECT locked FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
    .bind(orgId)
    .first<{ locked: number }>()
    .catch(() => null);
  return row?.locked === 1;
}

export const W5_TOOL_PROVIDERS = [
  "github",
  "gitlab",
  "linear",
  "jira",
  "notion",
  "gdrive",
  "figma",
  "webhook",
  "zapier",
  "make",
] as const;

export type W5ToolProvider = (typeof W5_TOOL_PROVIDERS)[number];

export const W5_TOOL_MODES = ["read_only", "read_write", "webhook_only"] as const;
export type W5ToolMode = (typeof W5_TOOL_MODES)[number];

export interface W5ToolConnectorOptions {
  fetcher?: typeof fetch;
  dnsFetcher?: typeof fetch;
}

interface ToolConnectorRow {
  id: string;
  org_id: string;
  room_id: string;
  provider: W5ToolProvider;
  mode: W5ToolMode;
  target_ref: string;
  secret_enc: string;
  secret_hint: string;
  config_json: string;
  status: "active" | "paused";
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface ToolDeliveryRow {
  id: string;
  org_id: string;
  connector_id: string;
  direction: "inbound" | "outbound";
  event_type: string;
  external_delivery_id: string;
  payload_summary_json: string;
  status: "synced" | "delivered" | "rejected" | "failed";
  http_status: number | null;
  created_at: string;
}

const PROVIDER_SET = new Set<string>(W5_TOOL_PROVIDERS);
const WEBHOOK_PROVIDERS = new Set<W5ToolProvider>(["webhook", "zapier", "make"]);
const MAX_INBOUND_BYTES = 65_536;
const OUTBOUND_TIMEOUT_MS = 5_000;
const REPLAY_WINDOW_SECONDS = 300;

const upsertToolConnectorSchema = z.object({
  provider: z.enum(W5_TOOL_PROVIDERS),
  mode: z.enum(W5_TOOL_MODES).optional(),
  target_ref: z.string().trim().min(1).max(2048),
  secret: z.string().trim().max(4096).optional(),
  signing_secret: z.string().trim().max(4096).optional(),
  config: z.record(z.unknown()).optional().default({}),
  status: z.enum(["active", "paused"]).optional().default("active"),
});

const syncLiveToolSchema = z.object({
  name: z.string().trim().min(1).max(128).optional(),
  description: z.string().max(8192).optional(),
  input_schema: z.record(z.unknown()).optional(),
  inputSchema: z.record(z.unknown()).optional(),
});

const syncToolSchema = z.object({
  direction: z.enum(["inbound", "outbound"]).optional(),
  operation: z.enum(["read", "write"]).optional(),
  event_type: z.string().trim().min(1).max(128).optional(),
  external_delivery_id: z.string().trim().min(1).max(256).optional(),
  outbound_url: z.string().trim().min(1).max(2048).optional(),
  approval_id: z.string().trim().min(1).max(128).optional(),
  tool_schema: syncLiveToolSchema.optional(),
  payload: z.record(z.unknown()).optional().default({}),
});

function jsonError(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 502 | 503,
  code: string,
  message: string,
) {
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

async function encryptSecretStrict(env: Env, plaintext: string): Promise<string> {
  if (getEncryptionKey(env).length < 16) {
    throw new WebhookKeyMissingError();
  }
  const encrypted = await protectSigningSecret(env, plaintext);
  if (!encrypted.startsWith("enc:v1:")) {
    throw new WebhookKeyMissingError();
  }
  return encrypted;
}

class ConnectorSecretShreddedError extends Error {
  constructor(
    message = "Organization connector secret has been permanently crypto-shredded.",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ConnectorSecretShreddedError";
  }
}

async function decryptConnectorSecretStrict(
  env: Env,
  orgId: string,
  stored: string,
): Promise<string> {
  if (stored === "shredded:v2") {
    throw new ConnectorSecretShreddedError();
  }
  if (stored.startsWith("enc:v2:")) {
    try {
      return await decryptOrgEnvelopeV2(env, orgId, stored);
    } catch (err) {
      if (err instanceof KmsEnvelopeError) {
        if (err.code === "KMS_KEK_UNCONFIGURED") {
          throw Object.assign(new WebhookKeyMissingError(), { cause: err });
        }
        if (err.code === "KMS_ORG_CRYPTO_SHREDDED") {
          throw new ConnectorSecretShreddedError(err.message, { cause: err });
        }
      }
      throw new Error("WEBHOOK_SECRET_UNAVAILABLE", { cause: err });
    }
  }
  if (getEncryptionKey(env).length < 16) {
    throw new WebhookKeyMissingError();
  }
  if (isUltraFlagEnabled(env, "V9_FINOPS_ROUTER_KMS_V2_ENABLED")) {
    const shreddedRow = await env.DB.prepare(
      `SELECT 1 FROM v9_org_kms_deks WHERE org_id = ? AND status = 'shredded' LIMIT 1`,
    )
      .bind(orgId)
      .first()
      .catch(() => null);
    if (shreddedRow) {
      throw new ConnectorSecretShreddedError();
    }
    try {
      return await decryptOrgEnvelopeV2(env, orgId, stored);
    } catch (err) {
      if (err instanceof KmsEnvelopeError) {
        if (err.code === "KMS_KEK_UNCONFIGURED") {
          throw Object.assign(new WebhookKeyMissingError(), { cause: err });
        }
        if (err.code === "KMS_ORG_CRYPTO_SHREDDED") {
          throw new ConnectorSecretShreddedError(err.message, { cause: err });
        }
      }
      throw new Error("WEBHOOK_SECRET_UNAVAILABLE", { cause: err });
    }
  }
  return revealSigningSecret(env, stored);
}

async function readBoundedUtf8Body(req: Request, maxBytes: number): Promise<string | null> {
  const rawCl = req.headers.get("content-length");
  if (rawCl !== null && rawCl.trim() !== "") {
    const declared = Number(rawCl);
    if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
      return null;
    }
  }
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const decoded = new TextDecoder().decode(merged);
  if (new TextEncoder().encode(decoded).byteLength > maxBytes) {
    return null;
  }
  return decoded;
}

function maskSecretHint(secret: string): string {
  const trimmed = secret.trim();
  return trimmed.length >= 8 ? `****${trimmed.slice(-4)}` : "****";
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function safeOrigin(reqUrl: string): string {
  try {
    return new URL(reqUrl).origin;
  } catch {
    return "";
  }
}

function serializeToolConnector(row: ToolConnectorRow, reqUrl: string) {
  const origin = safeOrigin(reqUrl);
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    provider: row.provider,
    mode: row.mode,
    target_ref: row.target_ref,
    secret_hint: row.secret_hint,
    config: parseJsonObject(row.config_json),
    status: row.status,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    inbound_url: `${origin}/v1/connectors/tools/${row.provider}/${row.id}/inbound`,
  };
}

const GITHUB_REPO_REF_RE = /^(?!\.\.?(?:\/|$))[A-Za-z0-9_.-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;
const SAAS_SAFE_REF_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;

function isValidSaasTargetRef(provider: W5ToolProvider, rawRef: string): boolean {
  const ref = rawRef.trim();
  if (!ref || ref.length > 128) return false;
  if (
    ref.includes("://") ||
    ref.includes("?") ||
    ref.includes("#") ||
    ref.includes("@") ||
    ref.includes("\\")
  ) {
    return false;
  }
  const segments = ref.split("/");
  if (segments.some((s) => s.length === 0 || s === "." || s === "..")) {
    return false;
  }
  if (provider === "github") {
    return segments.length === 2 && GITHUB_REPO_REF_RE.test(ref);
  }
  return SAAS_SAFE_REF_RE.test(ref);
}

async function validateToolUrls(
  provider: W5ToolProvider,
  targetRef: string,
  config: Record<string, unknown>,
  dnsFetcher: typeof fetch,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (WEBHOOK_PROVIDERS.has(provider)) {
    const check = await resolveAndAssertSafeWebhookUrl(targetRef, dnsFetcher);
    if (!check.ok) return { ok: false, reason: check.reason };
    for (const key of ["outbound_url", "callback_url", "webhook_url", "api_url"] as const) {
      const val = config[key];
      if (typeof val === "string" && val.trim().length > 0) {
        const cfgCheck = await resolveAndAssertSafeWebhookUrl(val.trim(), dnsFetcher);
        if (!cfgCheck.ok) return { ok: false, reason: cfgCheck.reason };
      }
    }
    return { ok: true };
  }

  if (!isValidSaasTargetRef(provider, targetRef)) {
    return { ok: false, reason: "INVALID_TARGET_REF" };
  }
  for (const forbiddenKey of ["outbound_url", "api_url"] as const) {
    const val = config[forbiddenKey];
    if (typeof val === "string" && val.trim().length > 0) {
      return { ok: false, reason: "INVALID_TARGET_REF" };
    }
  }
  for (const key of ["callback_url", "webhook_url"] as const) {
    const val = config[key];
    if (typeof val === "string" && val.trim().length > 0) {
      const check = await resolveAndAssertSafeWebhookUrl(val.trim(), dnsFetcher);
      if (!check.ok) return { ok: false, reason: check.reason };
    }
  }
  return { ok: true };
}

function defaultProviderSyncTarget(
  connector: ToolConnectorRow,
  secret: string,
  direction: "inbound" | "outbound",
): { url: string | null; method: "GET" | "POST"; headers: Record<string, string> } {
  const ref = connector.target_ref.trim();
  const headers: Record<string, string> = { "content-type": "application/json" };
  const method: "GET" | "POST" =
    direction === "inbound" && connector.provider !== "linear" ? "GET" : "POST";

  if (WEBHOOK_PROVIDERS.has(connector.provider)) {
    const cfg = parseJsonObject(connector.config_json);
    const configuredUrl =
      typeof cfg.outbound_url === "string" && cfg.outbound_url.trim()
        ? cfg.outbound_url.trim()
        : null;
    return {
      url: configuredUrl ?? ref,
      method,
      headers,
    };
  }

  if (!isValidSaasTargetRef(connector.provider, ref)) {
    return { url: null, method, headers };
  }

  const encoded = encodeURIComponent(ref);
  let url: string;
  if (connector.provider === "github") {
    const [owner, repo] = ref.split("/");
    url = `https://api.github.com/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}`;
  } else if (connector.provider === "gitlab") {
    url = `https://gitlab.com/api/v4/projects/${encoded}`;
  } else if (connector.provider === "linear") {
    url = "https://api.linear.app/graphql";
  } else if (connector.provider === "jira") {
    url = `https://api.atlassian.com/ex/jira/${encoded}/rest/api/3/issue`;
  } else if (connector.provider === "notion") {
    url = `https://api.notion.com/v1/pages/${encoded}`;
  } else if (connector.provider === "gdrive") {
    url = `https://www.googleapis.com/drive/v3/files/${encoded}`;
  } else {
    // figma
    url = `https://api.figma.com/v1/files/${encoded}`;
  }

  if (connector.provider === "figma") {
    headers["x-figma-token"] = secret;
  } else if (connector.provider === "gitlab") {
    headers["private-token"] = secret;
  } else if (connector.provider === "notion") {
    headers.authorization = `Bearer ${secret}`;
    headers["notion-version"] = "2022-06-28";
  } else {
    headers.authorization = `Bearer ${secret}`;
  }

  return { url, method, headers };
}

function isFreshUnixSeconds(
  raw: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!/^\d{1,12}$/.test(trimmed)) return false;
  const ts = Number(trimmed);
  return Number.isSafeInteger(ts) && Math.abs(nowSec - ts) <= REPLAY_WINDOW_SECONDS;
}

async function constantTimeEqualUtf8(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    hmacSha256Hex("kumiro-tool-ct-compare", a),
    hmacSha256Hex("kumiro-tool-ct-compare", b),
  ]);
  return timingSafeEqualHex(da, db);
}

async function verifySha256Sig(
  secret: string,
  sigHeader: string | undefined,
  rawBody: string,
  timestamp?: string,
  requireTimestamp = false,
): Promise<boolean> {
  const sig = (sigHeader ?? "").trim().toLowerCase();
  if (!sig.startsWith("sha256=")) return false;
  const digest = sig.slice(7);
  if (!/^[0-9a-f]{64}$/.test(digest)) return false;

  const ts = timestamp?.trim();
  if (requireTimestamp && !ts) return false;
  if (ts) {
    if (!isFreshUnixSeconds(ts)) return false;
    const expectedColon = await hmacSha256Hex(secret, `${ts}:${rawBody}`);
    if (timingSafeEqualHex(expectedColon, digest)) return true;
    const expectedDot = await hmacSha256Hex(secret, `${ts}.${rawBody}`);
    return timingSafeEqualHex(expectedDot, digest);
  }
  const expected = await hmacSha256Hex(secret, rawBody);
  return timingSafeEqualHex(expected, digest);
}

async function verifyStructuredV1Sig(
  secret: string,
  sigHeader: string | undefined,
  rawBody: string,
): Promise<boolean> {
  const raw = (sigHeader ?? "").trim();
  if (!raw.includes("t=") || !raw.includes("v1=")) return false;
  let tsVal = "";
  const v1Candidates: string[] = [];
  for (const part of raw.split(",")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim().toLowerCase();
    const v = part.slice(eqIdx + 1).trim();
    if (k === "t" && !tsVal) {
      tsVal = v;
    } else if (k === "v1" && /^[0-9a-f]{64}$/i.test(v)) {
      v1Candidates.push(v.toLowerCase());
    }
  }
  if (!isFreshUnixSeconds(tsVal) || v1Candidates.length === 0) return false;
  const expectedDot = await hmacSha256Hex(secret, `${tsVal}.${rawBody}`);
  for (const candidate of v1Candidates) {
    if (timingSafeEqualHex(expectedDot, candidate)) return true;
  }
  return false;
}

async function verifyRawOrPrefixedHexSig(
  secret: string,
  sigHeader: string | undefined,
  message: string,
  allowedPrefixes: readonly string[],
  allowBareHex: boolean,
): Promise<boolean> {
  const sig = (sigHeader ?? "").trim().toLowerCase();
  if (!sig) return false;
  let digest = "";
  for (const prefix of allowedPrefixes) {
    if (sig.startsWith(prefix)) {
      digest = sig.slice(prefix.length);
      break;
    }
  }
  if (!digest && allowBareHex) {
    digest = sig;
  }
  if (!/^[0-9a-f]{64}$/.test(digest)) return false;
  const expected = await hmacSha256Hex(secret, message);
  return timingSafeEqualHex(expected, digest);
}

async function verifyInboundToolSignature(
  provider: W5ToolProvider,
  secret: string,
  c: Ctx,
  rawBody: string,
): Promise<{ valid: boolean; replayScope: "timestamped" | "body_bound" }> {
  const kumiroSig = c.req.header("x-kumiro-signature")?.trim() || undefined;
  const kumiroTs =
    c.req.header("x-kumiro-timestamp")?.trim() ||
    c.req.header("x-webhook-timestamp")?.trim() ||
    undefined;

  const verifyKumiroFallback = async (): Promise<{
    valid: boolean;
    replayScope: "timestamped";
  }> => {
    if (kumiroSig && kumiroSig.includes("t=") && kumiroSig.includes("v1=")) {
      return {
        valid: await verifyStructuredV1Sig(secret, kumiroSig, rawBody),
        replayScope: "timestamped",
      };
    }
    return {
      valid: await verifySha256Sig(secret, kumiroSig, rawBody, kumiroTs, true),
      replayScope: "timestamped",
    };
  };

  if (provider === "github") {
    const ghSig = c.req.header("x-hub-signature-256")?.trim() || "";
    if (ghSig) {
      return {
        valid: await verifySha256Sig(secret, ghSig, rawBody, undefined, false),
        replayScope: "body_bound",
      };
    }
    return verifyKumiroFallback();
  }

  if (provider === "gitlab") {
    const glToken = c.req.header("x-gitlab-token")?.trim() || "";
    if (glToken) {
      return {
        valid: await constantTimeEqualUtf8(glToken, secret),
        replayScope: "body_bound",
      };
    }
    return verifyKumiroFallback();
  }

  if (provider === "linear") {
    const linearSig = c.req.header("linear-signature")?.trim() || "";
    if (linearSig) {
      return {
        valid: await verifyRawOrPrefixedHexSig(secret, linearSig, rawBody, ["sha256="], true),
        replayScope: "body_bound",
      };
    }
    return verifyKumiroFallback();
  }

  if (provider === "notion") {
    const notionSig = c.req.header("x-notion-signature")?.trim() || "";
    if (notionSig) {
      const notionTs = c.req.header("x-notion-request-timestamp")?.trim() || "";
      if (notionTs) {
        if (!isFreshUnixSeconds(notionTs)) {
          return { valid: false, replayScope: "timestamped" };
        }
        const okTs = await verifyRawOrPrefixedHexSig(
          secret,
          notionSig,
          `v0:${notionTs}:${rawBody}`,
          ["v0=", "sha256="],
          true,
        );
        if (okTs) return { valid: true, replayScope: "timestamped" };
      }
      return {
        valid: await verifyRawOrPrefixedHexSig(
          secret,
          notionSig,
          rawBody,
          ["v0=", "sha256="],
          true,
        ),
        replayScope: "body_bound",
      };
    }
    return verifyKumiroFallback();
  }

  return verifyKumiroFallback();
}

function summarizePayload(
  provider: W5ToolProvider,
  eventType: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    provider,
    event_type: eventType,
    keys: Object.keys(payload).slice(0, 20),
  };
  for (const field of ["action", "ref", "title", "status", "issue_id", "file_key", "repository"]) {
    const v = payload[field];
    if (typeof v === "string" && v.trim()) {
      summary[field] = v.trim().slice(0, 128);
    }
  }
  return summary;
}

async function requireHumanRoomManager(c: Ctx) {
  const actor = await w2RoomAccess(c, "room.read");
  if (actor instanceof Response) return actor;
  if (actor.actorType !== "human") {
    return jsonError(c, 403, "FORBIDDEN", "Only human managers can configure tool connectors.");
  }
  const permission = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).authorize({
    orgId: actor.orgId,
    actorType: "human",
    actorId: actor.actorId,
    action: "organization.policy.manage",
    resourceType: "organization",
    resourceId: actor.orgId,
  });
  if (permission.decision !== "ALLOW" && actor.role !== "owner") {
    return jsonError(c, 403, "FORBIDDEN", "Manager permission is required.");
  }
  return actor;
}

/** Registers Wave W5-2 tool and automation connector routes. */
export function registerW5ToolConnectorRoutes(
  app: Hono<AppEnv>,
  options: W5ToolConnectorOptions = {},
): void {
  const flag = requireUltraFlag("W5_TOOL_CONNECTORS_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/tool-connectors", flag);
  app.use("/orgs/:orgId/rooms/:roomId/tool-connectors/*", flag);
  app.use("/v1/connectors/tools/*", flag);

  const getFetcher = (): typeof fetch =>
    options.fetcher ?? ((input, init) => globalThis.fetch(input, init));
  const getDnsFetcher = (): typeof fetch =>
    options.dnsFetcher ?? ((input, init) => globalThis.fetch(input, init));

  app.get("/orgs/:orgId/rooms/:roomId/tool-connectors", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const rows = await c.env.DB.prepare(
      `SELECT id, org_id, room_id, provider, mode, target_ref, secret_enc,
              secret_hint, config_json, status, created_by, created_at, updated_at
       FROM w5_tool_connectors
       WHERE org_id = ? AND room_id = ?
       ORDER BY created_at DESC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<ToolConnectorRow>();

    return c.json({
      connectors: (rows.results ?? []).map((r) => serializeToolConnector(r, c.req.url)),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/tool-connectors", async (c) => {
    const actor = await requireHumanRoomManager(c);
    if (actor instanceof Response) return actor;

    const rawBody = await readJsonObj(c);
    if (!rawBody) {
      return jsonError(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    }
    const parsed = upsertToolConnectorSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonError(
        c,
        400,
        "INVALID_INPUT",
        parsed.error.issues[0]?.message ?? "Invalid tool connector payload.",
      );
    }

    const input = parsed.data;
    const resolvedMode: W5ToolMode =
      input.mode ??
      (input.provider === "figma"
        ? "read_only"
        : WEBHOOK_PROVIDERS.has(input.provider)
          ? "webhook_only"
          : "read_write");

    if (input.provider === "figma" && resolvedMode !== "read_only") {
      return jsonError(
        c,
        403,
        "FIGMA_READ_ONLY",
        "Figma connector is strictly read-only; mode must be 'read_only'.",
      );
    }

    if (
      (input.secret !== undefined && input.secret.length > 0 && input.secret.length < 8) ||
      (input.signing_secret !== undefined &&
        input.signing_secret.length > 0 &&
        input.signing_secret.length < 8)
    ) {
      return jsonError(
        c,
        400,
        "INVALID_INPUT",
        "secret (or signing_secret) must be at least 8 characters when provided.",
      );
    }

    const providedSecret =
      input.secret && input.secret.length > 0
        ? input.secret
        : input.signing_secret && input.signing_secret.length > 0
          ? input.signing_secret
          : "";
    const autoGenerated = providedSecret.length === 0 ? `whsec_${randomHex(24)}` : undefined;
    const rawSecret = autoGenerated ?? providedSecret;

    const urlCheck = await validateToolUrls(
      input.provider,
      input.target_ref,
      input.config,
      getDnsFetcher(),
    );
    if (!urlCheck.ok) {
      return jsonError(
        c,
        400,
        urlCheck.reason,
        urlCheck.reason === "INVALID_TARGET_REF"
          ? "Invalid target_ref or forbidden URL override for provider."
          : "Target URL was rejected by SSRF security policy.",
      );
    }

    if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
      if ((input.status ?? "active") === "active") {
        const w7Eval = await evaluateW7ResourceCreation(c.env, actor.orgId, "integrations");
        if (!w7Eval.allow) {
          const status = w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402;
          return c.json(
            {
              ...w7Eval,
              error: {
                code: w7Eval.code,
                message:
                  w7Eval.code === "ORG_ABUSE_LOCKED"
                    ? "Organization billing is locked for abuse."
                    : "Plan limit reached for integrations. Upgrade required.",
                request_id: c.get("requestId"),
              },
            },
            status,
          );
        }
      } else if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
        return jsonError(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
      }
    } else if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonError(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    let secretEnc: string;
    try {
      secretEnc = await encryptSecretStrict(c.env, rawSecret);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        return jsonError(
          c,
          503,
          "WEBHOOK_ENCRYPTION_UNCONFIGURED",
          "WEBHOOK_ENCRYPTION_KEY (>=16 chars) is required to store connector secrets.",
        );
      }
      throw err;
    }

    const id = `w5t_${randomHex(16)}`;
    const hint = maskSecretHint(rawSecret);
    const now = new Date().toISOString();

    const row = await c.env.DB.prepare(
      `INSERT INTO w5_tool_connectors (
         id, org_id, room_id, provider, mode, target_ref,
         secret_enc, secret_hint, config_json, status, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        actor.roomId,
        input.provider,
        resolvedMode,
        input.target_ref,
        secretEnc,
        hint,
        JSON.stringify(input.config),
        input.status,
        actor.actorId,
        now,
        now,
      )
      .first<ToolConnectorRow>();

    const connector = row!;
    await recordRoomActivity(
      c.env.DB,
      actor,
      "w5.tool_connector.created",
      `${connector.provider}:${connector.id}`,
    );
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "role.change",
      action: "w5.tool_connector.created",
      targetType: "w5_tool_connector",
      targetId: connector.id,
      metadata: {
        room_id: actor.roomId,
        provider: connector.provider,
        mode: connector.mode,
      },
    });

    c.header("cache-control", "no-store");
    return c.json(
      {
        connector: serializeToolConnector(connector, c.req.url),
        ...(autoGenerated ? { generated_secret: autoGenerated } : {}),
      },
      201,
    );
  });

  app.delete("/orgs/:orgId/rooms/:roomId/tool-connectors/:connectorId", async (c) => {
    const actor = await requireHumanRoomManager(c);
    if (actor instanceof Response) return actor;

    const connectorId = c.req.param("connectorId");
    const deleted = await c.env.DB.prepare(
      `DELETE FROM w5_tool_connectors WHERE org_id = ? AND room_id = ? AND id = ? RETURNING id`,
    )
      .bind(actor.orgId, actor.roomId, connectorId)
      .first<{ id: string }>();

    if (!deleted) {
      return jsonError(c, 404, "NOT_FOUND", "Tool connector was not found.");
    }

    await recordRoomActivity(c.env.DB, actor, "w5.tool_connector.deleted", connectorId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "role.change",
      action: "w5.tool_connector.deleted",
      targetType: "w5_tool_connector",
      targetId: connectorId,
      metadata: { room_id: actor.roomId },
    });

    return c.json({ ok: true, deleted: true, id: connectorId });
  });

  app.post("/orgs/:orgId/rooms/:roomId/tool-connectors/:connectorId/sync", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    if (actor.role === "agent_readonly") {
      return jsonError(c, 403, "FORBIDDEN", "Read-only agents cannot trigger connector syncs.");
    }
    if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonError(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const connectorId = c.req.param("connectorId");
    const connector = await c.env.DB.prepare(
      `SELECT * FROM w5_tool_connectors WHERE org_id = ? AND room_id = ? AND id = ? LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, connectorId)
      .first<ToolConnectorRow>();

    if (!connector) {
      return jsonError(c, 404, "NOT_FOUND", "Tool connector was not found.");
    }
    if (connector.status !== "active") {
      return jsonError(c, 409, "CONNECTOR_PAUSED", "Tool connector is paused.");
    }

    const declaredLen = c.req.header("content-length");
    if (declaredLen !== undefined && declaredLen.trim() !== "") {
      const parsedLen = Number(declaredLen);
      if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > MAX_INBOUND_BYTES) {
        return jsonError(c, 413, "PAYLOAD_TOO_LARGE", "Sync request body exceeds 64 KiB limit.");
      }
    }
    let rawText: string | null;
    try {
      rawText = await limitedBody(c.req.raw, MAX_INBOUND_BYTES);
    } catch {
      return jsonError(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    }
    if (rawText === null) {
      return jsonError(c, 413, "PAYLOAD_TOO_LARGE", "Sync request body exceeds 64 KiB limit.");
    }
    let bodyObj: Record<string, unknown> = {};
    if (rawText.trim().length > 0) {
      try {
        const parsedJson = JSON.parse(rawText);
        if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
          return jsonError(c, 400, "INVALID_INPUT", "Invalid JSON body.");
        }
        bodyObj = parsedJson as Record<string, unknown>;
      } catch {
        return jsonError(c, 400, "INVALID_INPUT", "Invalid JSON body.");
      }
    }

    const parsed = syncToolSchema.safeParse(bodyObj);
    if (!parsed.success) {
      return jsonError(
        c,
        400,
        "INVALID_INPUT",
        parsed.error.issues[0]?.message ?? "Invalid sync payload.",
      );
    }

    const input = parsed.data;
    const direction: "inbound" | "outbound" =
      input.direction ??
      (input.operation === "write"
        ? "outbound"
        : input.operation === "read"
          ? "inbound"
          : connector.provider === "figma" || connector.mode === "read_only"
            ? "inbound"
            : "outbound");

    if (
      connector.provider === "figma" &&
      (direction === "outbound" || input.operation === "write")
    ) {
      return jsonError(
        c,
        403,
        "FIGMA_READ_ONLY",
        "Figma connector is strictly read-only; outbound write sync is forbidden.",
      );
    }
    if (
      connector.mode === "read_only" &&
      (direction === "outbound" || input.operation === "write")
    ) {
      return jsonError(
        c,
        403,
        "CONNECTOR_READ_ONLY",
        "Tool connector is configured in read_only mode.",
      );
    }

    if (direction === "outbound") {
      const permission = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).authorize({
        orgId: actor.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room.message.send",
        resourceType: "room",
        resourceId: actor.roomId,
      });
      if (permission.decision !== "ALLOW") {
        return jsonError(c, 403, "FORBIDDEN", "Permission denied for outbound sync.");
      }
    }

    const hasCustomOutbound =
      typeof input.outbound_url === "string" && input.outbound_url.trim().length > 0;
    if (hasCustomOutbound) {
      const mgr = await requireHumanRoomManager(c);
      if (mgr instanceof Response) return mgr;
    }

    const pinCheck = await enforcePinnedToolSchemaIfEnabled(c.env, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      sourceKind: "tool_connector",
      sourceId: connector.id,
      toolName: input.tool_schema?.name ?? input.event_type ?? connector.provider,
      toolNameExplicit: Boolean(input.tool_schema?.name),
      liveSchema: input.tool_schema
        ? {
            description: input.tool_schema.description,
            inputSchema: input.tool_schema.input_schema ?? input.tool_schema.inputSchema ?? {},
          }
        : null,
      actorType: actor.actorType,
      actorId: actor.actorId,
    });
    if (!pinCheck.ok) {
      return c.json(
        {
          pin_id: pinCheck.pinId,
          expected_sha256: pinCheck.expectedSha256,
          ...(pinCheck.actualSha256 ? { actual_sha256: pinCheck.actualSha256 } : {}),
          error: {
            code: pinCheck.code,
            message: pinCheck.message,
            request_id: c.get("requestId"),
          },
        },
        409,
      );
    }

    if (direction === "outbound") {
      const taintCheck = await enforceContextTaintGuardIfEnabled(c.env, {
        orgId: actor.orgId,
        roomId: actor.roomId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        approvalId: input.approval_id ?? null,
        connectorId: connector.id,
        provider: connector.provider,
      });
      if (!taintCheck.ok) {
        return c.json(
          {
            taint_ids: taintCheck.taintIds,
            error: {
              code: taintCheck.code,
              message: taintCheck.message,
              request_id: c.get("requestId"),
            },
          },
          403,
        );
      }
    }

    let plainSecret: string;
    try {
      plainSecret = await decryptConnectorSecretStrict(c.env, actor.orgId, connector.secret_enc);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        return jsonError(
          c,
          503,
          "WEBHOOK_ENCRYPTION_UNCONFIGURED",
          "WEBHOOK_ENCRYPTION_KEY is not configured.",
        );
      }
      if (err instanceof ConnectorSecretShreddedError) {
        return jsonError(c, 410, "WEBHOOK_SECRET_UNAVAILABLE", err.message);
      }
      return jsonError(c, 503, "WEBHOOK_SECRET_UNAVAILABLE", "Secret decryption failed.");
    }

    const plan = defaultProviderSyncTarget(connector, plainSecret, direction);
    const targetUrl = hasCustomOutbound ? input.outbound_url! : plan.url;
    if (!targetUrl) {
      return jsonError(
        c,
        400,
        "INVALID_TARGET_REF",
        "Connector target_ref is invalid for this provider.",
      );
    }

    let verifiedTargetUrl: URL;
    let outboundFetcher: typeof fetch = getFetcher();
    const egressCheck = await enforceAgentEgressPolicyIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      targetUrl,
      dnsFetcher: getDnsFetcher(),
    });
    if (!egressCheck.ok) {
      return jsonError(c, egressCheck.status, egressCheck.code, egressCheck.message);
    }
    if (egressCheck.enforced && egressCheck.url && egressCheck.hostname) {
      verifiedTargetUrl = egressCheck.url;
      if (egressCheck.ipPinningEnabled) {
        outboundFetcher = createIpPinnedFetch(
          getFetcher(),
          egressCheck.hostname,
          egressCheck.pinnedIps,
          getDnsFetcher(),
        );
      }
    } else {
      const urlCheck = await resolveAndAssertSafeWebhookUrl(targetUrl, getDnsFetcher());
      if (!urlCheck.ok) {
        return jsonError(
          c,
          400,
          urlCheck.reason,
          "Sync target URL was rejected by SSRF security policy.",
        );
      }
      verifiedTargetUrl = urlCheck.url;
    }

    const abac = await enforceV9AbacAndCapabilitySandboxIfEnabled(c.env, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "connector.sync",
      mcpTool: connector.provider,
      egressDomain: verifiedTargetUrl.hostname,
      approvalId: input.approval_id ?? null,
    });
    if (!abac.ok) {
      return c.json(
        {
          reason: abac.reason,
          deciding_tier: abac.decidingTier,
          matched_policy_id: abac.matchedPolicyId,
          matched_sandbox_id: abac.matchedSandboxId,
          violations: abac.violations,
          error: {
            code: abac.code,
            message: abac.reason,
            request_id: c.get("requestId"),
          },
        },
        403,
      );
    }

    // Never forward provider API credentials to ANY caller-supplied outbound_url override.
    const syncHeaders: Record<string, string> = hasCustomOutbound
      ? { "content-type": "application/json" }
      : { ...plan.headers };

    const eventType =
      input.event_type ?? (direction === "inbound" ? "tool.read_sync" : "tool.outbound_sync");
    const externalDeliveryId = input.external_delivery_id ?? `sync_${randomHex(12)}`;
    const now = new Date().toISOString();
    const tsSec = Math.floor(Date.now() / 1000);
    const requestBody =
      plan.method === "POST"
        ? JSON.stringify({
            connector_id: connector.id,
            provider: connector.provider,
            room_id: connector.room_id,
            event_type: eventType,
            delivery_id: externalDeliveryId,
            payload: input.payload,
          })
        : undefined;
    const sigHex =
      requestBody !== undefined
        ? await hmacSha256Hex(plainSecret, `outbound:${tsSec}:${requestBody}`)
        : await hmacSha256Hex(plainSecret, `outbound:${tsSec}:GET:${verifiedTargetUrl.pathname}`);
    let remoteSummary: Record<string, unknown> = summarizePayload(
      connector.provider,
      eventType,
      input.payload,
    );

    if (
      connector.room_id &&
      isUltraFlagEnabled(c.env, "V10_TIME_TRAVEL_BRANCHING_ENABLED") &&
      (await isSpeculativeBranchRoom(c.env.DB, actor.orgId, connector.room_id))
    ) {
      const shadow = await recordSpeculativeShadowOutbound(
        c.env.DB,
        actor.orgId,
        connector.room_id,
        {
          connector: connector.provider,
          action: `${direction}:${eventType}`,
          target: `${verifiedTargetUrl.origin}${verifiedTargetUrl.pathname}`,
          actor_id: actor.actorId,
          timestamp: now,
          payload: {
            connector_id: connector.id,
            direction,
            event_type: eventType,
            external_delivery_id: externalDeliveryId,
            method: plan.method,
            payload: input.payload,
          },
        },
      );
      return c.json({
        ok: true,
        shadow_captured: true,
        speculative_branch: true,
        external_mutated: false,
        connector_id: connector.id,
        provider: connector.provider,
        direction,
        event_type: eventType,
        external_delivery_id: externalDeliveryId,
        branch_id: shadow.branch_id,
        shadow_entry_id: shadow.entry?.id ?? null,
      });
    }

    const ownerToken = `w5claim_${randomHex(16)}`;
    const claimNowMs = Date.now();
    const claimLeaseUntilMs = claimNowMs + Math.max(120_000, OUTBOUND_TIMEOUT_MS + 60_000);
    const claim = await c.env.DB.prepare(
      `INSERT INTO w5_tool_sync_delivery_claims (
         org_id, connector_id, direction, external_delivery_id, state,
         owner_token, lease_until_ms, updated_at
       ) VALUES (?, ?, ?, ?, 'processing', ?, ?, ?)
       ON CONFLICT(connector_id, direction, external_delivery_id) DO NOTHING`,
    )
      .bind(
        actor.orgId,
        connector.id,
        direction,
        externalDeliveryId,
        ownerToken,
        claimLeaseUntilMs,
        now,
      )
      .run();

    if (claim.meta.changes === 0) {
      let priorClaim = await c.env.DB.prepare(
        `SELECT state, lease_until_ms FROM w5_tool_sync_delivery_claims
         WHERE org_id = ? AND connector_id = ? AND direction = ? AND external_delivery_id = ?`,
      )
        .bind(actor.orgId, connector.id, direction, externalDeliveryId)
        .first<{ state: string; lease_until_ms: number }>();
      if (priorClaim?.state === "processing" && priorClaim.lease_until_ms <= claimNowMs) {
        await c.env.DB.prepare(
          `UPDATE w5_tool_sync_delivery_claims
           SET state = 'uncertain', lease_until_ms = 0, updated_at = ?
           WHERE org_id = ? AND connector_id = ? AND direction = ? AND external_delivery_id = ?
             AND state = 'processing' AND lease_until_ms <= ?`,
        )
          .bind(now, actor.orgId, connector.id, direction, externalDeliveryId, claimNowMs)
          .run();
        priorClaim = await c.env.DB.prepare(
          `SELECT state, lease_until_ms FROM w5_tool_sync_delivery_claims
           WHERE org_id = ? AND connector_id = ? AND direction = ? AND external_delivery_id = ?`,
        )
          .bind(actor.orgId, connector.id, direction, externalDeliveryId)
          .first<{ state: string; lease_until_ms: number }>();
      }
      if (priorClaim?.state === "processing") {
        return c.json(
          {
            ok: false,
            duplicate: false,
            connector_id: connector.id,
            external_delivery_id: externalDeliveryId,
            status: "processing",
            error: {
              code: "SYNC_ALREADY_IN_PROGRESS",
              message: "A sync with this delivery ID is already in progress.",
              request_id: c.get("requestId"),
            },
          },
          409,
        );
      }
      const priorDelivery = await c.env.DB.prepare(
        `SELECT status FROM w5_tool_sync_deliveries
         WHERE org_id = ? AND connector_id = ? AND direction = ? AND external_delivery_id = ?`,
      )
        .bind(actor.orgId, connector.id, direction, externalDeliveryId)
        .first<{ status: string }>();
      return c.json({
        ok: true,
        duplicate: true,
        connector_id: connector.id,
        external_delivery_id: externalDeliveryId,
        status: priorDelivery?.status ?? priorClaim?.state ?? "unknown",
      });
    }

    const deliveryId = `w5td_${randomHex(16)}`;
    const insertedDelivery = await c.env.DB.prepare(
      `INSERT INTO w5_tool_sync_deliveries (
         id, org_id, connector_id, direction, event_type, external_delivery_id,
         payload_summary_json, status, http_status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'failed', NULL, ?)
       ON CONFLICT(connector_id, direction, external_delivery_id) DO NOTHING`,
    )
      .bind(
        deliveryId,
        actor.orgId,
        connector.id,
        direction,
        eventType,
        externalDeliveryId,
        JSON.stringify(remoteSummary),
        now,
      )
      .run();
    if (insertedDelivery.meta.changes === 0) {
      const priorDelivery = await c.env.DB.prepare(
        `SELECT id, status FROM w5_tool_sync_deliveries
         WHERE org_id = ? AND connector_id = ? AND direction = ? AND external_delivery_id = ?`,
      )
        .bind(actor.orgId, connector.id, direction, externalDeliveryId)
        .first<{ id: string; status: string }>();
      await c.env.DB.prepare(
        `UPDATE w5_tool_sync_delivery_claims
         SET state = 'finished', lease_until_ms = 0, updated_at = ?
         WHERE org_id = ? AND connector_id = ? AND direction = ? AND external_delivery_id = ?
           AND owner_token = ? AND state = 'processing'`,
      )
        .bind(now, actor.orgId, connector.id, direction, externalDeliveryId, ownerToken)
        .run();
      return c.json({
        ok: true,
        duplicate: true,
        connector_id: connector.id,
        external_delivery_id: externalDeliveryId,
        status: priorDelivery?.status ?? "unknown",
      });
    }

    let httpStatus: number | null = null;
    let ok: boolean;
    let egressError: EgressDnsRebindError | null = null;
    try {
      const res = await fetchWithTimeout(
        outboundFetcher,
        verifiedTargetUrl.toString(),
        {
          method: plan.method,
          redirect: "manual",
          headers: {
            ...syncHeaders,
            "x-kumiro-timestamp": String(tsSec),
            "x-kumiro-delivery-id": externalDeliveryId,
            "x-kumiro-outbound-signature": `sha256=${sigHex}`,
            "x-kumiro-signature": `sha256=${sigHex}`,
          },
          ...(requestBody !== undefined ? { body: requestBody } : {}),
        },
        OUTBOUND_TIMEOUT_MS,
      );
      httpStatus = res.status;
      ok = res.ok;
      const responseObj = await res.json().catch(() => null);
      if (responseObj && typeof responseObj === "object" && !Array.isArray(responseObj)) {
        remoteSummary = {
          ...remoteSummary,
          remote_keys: Object.keys(responseObj as Record<string, unknown>).slice(0, 15),
        };
      }
    } catch (err) {
      if (err instanceof EgressDnsRebindError) egressError = err;
      ok = false;
    }

    const finalStatus = ok ? (direction === "outbound" ? "delivered" : "synced") : "failed";
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE w5_tool_sync_deliveries
         SET status = ?, http_status = ?, payload_summary_json = ?
         WHERE id = ? AND org_id = ? AND connector_id = ? AND direction = ? AND external_delivery_id = ?`,
      ).bind(
        finalStatus,
        httpStatus,
        JSON.stringify(remoteSummary),
        deliveryId,
        actor.orgId,
        connector.id,
        direction,
        externalDeliveryId,
      ),
      c.env.DB.prepare(
        `UPDATE w5_tool_sync_delivery_claims
         SET state = 'finished', lease_until_ms = 0, updated_at = ?
         WHERE org_id = ? AND connector_id = ? AND direction = ? AND external_delivery_id = ?
           AND owner_token = ? AND state = 'processing'`,
      ).bind(now, actor.orgId, connector.id, direction, externalDeliveryId, ownerToken),
    ]);
    await recordRoomActivity(
      c.env.DB,
      actor,
      ok ? `w5.tool.sync.${direction}` : "w5.tool.sync.failed",
      `${connector.provider}:${externalDeliveryId}`,
    );

    if (egressError) {
      return jsonError(c, 400, egressError.code, egressError.message);
    }

    if (!ok) {
      return c.json(
        {
          ok: false,
          delivery_id: deliveryId,
          connector_id: connector.id,
          provider: connector.provider,
          direction,
          event_type: eventType,
          external_delivery_id: externalDeliveryId,
          status: "failed",
          http_status: httpStatus,
          error: {
            code: httpStatus ? `HTTP_${httpStatus}` : "TOOL_SYNC_FAILED",
            message: "Tool connector sync failed.",
            request_id: c.get("requestId"),
          },
        },
        502,
      );
    }

    return c.json({
      ok: true,
      delivery_id: deliveryId,
      connector_id: connector.id,
      provider: connector.provider,
      mode: connector.mode,
      direction,
      event_type: eventType,
      external_delivery_id: externalDeliveryId,
      status: finalStatus,
      http_status: httpStatus,
      payload_summary: remoteSummary,
      delivery: {
        id: deliveryId,
        org_id: connector.org_id,
        connector_id: connector.id,
        direction,
        event_type: eventType,
        external_delivery_id: externalDeliveryId,
        status: finalStatus,
        http_status: httpStatus,
        created_at: now,
      },
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/tool-connectors/:connectorId/deliveries", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const connectorId = c.req.param("connectorId");
    const connector = await c.env.DB.prepare(
      `SELECT id FROM w5_tool_connectors WHERE org_id = ? AND room_id = ? AND id = ? LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, connectorId)
      .first<{ id: string }>();

    if (!connector) {
      return jsonError(c, 404, "NOT_FOUND", "Tool connector was not found.");
    }

    const rawLimit = Number(c.req.query("limit") ?? 50);
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 200 ? rawLimit : 50;

    const rows = await c.env.DB.prepare(
      `SELECT id, org_id, connector_id, direction, event_type, external_delivery_id,
              payload_summary_json, status, http_status, created_at
       FROM w5_tool_sync_deliveries
       WHERE org_id = ? AND connector_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
      .bind(actor.orgId, connectorId, limit)
      .all<ToolDeliveryRow>();

    return c.json({
      connector_id: connectorId,
      deliveries: (rows.results ?? []).map((d) => ({
        id: d.id,
        org_id: d.org_id,
        connector_id: d.connector_id,
        direction: d.direction,
        event_type: d.event_type,
        external_delivery_id: d.external_delivery_id,
        payload_summary: parseJsonObject(d.payload_summary_json),
        status: d.status,
        http_status: d.http_status,
        created_at: d.created_at,
      })),
    });
  });

  app.post("/v1/connectors/tools/:provider/:connectorId/inbound", async (c) => {
    const providerParam = c.req.param("provider");
    const connectorId = c.req.param("connectorId");
    if (!PROVIDER_SET.has(providerParam)) {
      return jsonError(c, 404, "NOT_FOUND", "Tool connector was not found.");
    }
    const provider = providerParam as W5ToolProvider;

    const connector = await c.env.DB.prepare(
      `SELECT tc.*, o.status AS org_status, r.status AS room_status
       FROM w5_tool_connectors tc
       JOIN organizations o ON o.id = tc.org_id
       JOIN rooms r ON r.org_id = tc.org_id AND r.id = tc.room_id
       WHERE tc.id = ? AND tc.provider = ?
       LIMIT 1`,
    )
      .bind(connectorId, provider)
      .first<ToolConnectorRow & { org_status: string; room_status: string }>();

    if (!connector || connector.org_status !== "active" || connector.room_status !== "active") {
      return jsonError(c, 404, "NOT_FOUND", "Tool connector was not found.");
    }

    const orgControls = await controls(c.env.DB, connector.org_id);
    if (orgControls.locked || (await isW7OrgAbuseLocked(c.env.DB, connector.org_id))) {
      return jsonError(c, 403, "ORG_LOCKED", "Organization is locked.");
    }

    if (connector.status !== "active") {
      return jsonError(c, 409, "CONNECTOR_PAUSED", "Tool connector is paused.");
    }

    const rawBody = await readBoundedUtf8Body(c.req.raw, MAX_INBOUND_BYTES);
    if (rawBody === null) {
      return jsonError(c, 413, "PAYLOAD_TOO_LARGE", "Inbound payload exceeds 64 KiB limit.");
    }

    let plainSecret: string;
    try {
      plainSecret = await decryptConnectorSecretStrict(
        c.env,
        connector.org_id,
        connector.secret_enc,
      );
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        return jsonError(
          c,
          503,
          "WEBHOOK_ENCRYPTION_UNCONFIGURED",
          "WEBHOOK_ENCRYPTION_KEY is not configured.",
        );
      }
      if (err instanceof ConnectorSecretShreddedError) {
        return jsonError(c, 410, "WEBHOOK_SECRET_UNAVAILABLE", err.message);
      }
      return jsonError(c, 503, "WEBHOOK_SECRET_UNAVAILABLE", "Secret decryption failed.");
    }

    const verified = await verifyInboundToolSignature(provider, plainSecret, c, rawBody);
    if (!verified.valid) {
      return jsonError(c, 401, "SIGNATURE_INVALID", "Tool webhook signature verification failed.");
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return jsonError(c, 400, "INVALID_INPUT", "Invalid JSON payload.");
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      return jsonError(c, 400, "INVALID_INPUT", "Expected JSON object payload.");
    }
    const payload = parsedJson as Record<string, unknown>;

    const deliveryHeader =
      c.req.header("x-github-delivery")?.trim() ||
      c.req.header("x-kumiro-delivery-id")?.trim() ||
      c.req.header("x-gitlab-event-uuid")?.trim() ||
      (typeof payload.delivery_id === "string" ? payload.delivery_id.trim() : "") ||
      (typeof payload.event_id === "string" ? payload.event_id.trim() : "") ||
      (typeof payload.id === "string" ? payload.id.trim() : "");

    if (!deliveryHeader) {
      return jsonError(
        c,
        400,
        "INVALID_INPUT",
        "An external delivery ID header or payload delivery_id/event_id/id is required.",
      );
    }

    const eventType =
      c.req.header("x-github-event")?.trim() ||
      c.req.header("x-gitlab-event")?.trim() ||
      (typeof payload.event_type === "string" && payload.event_type.trim()) ||
      (typeof payload.type === "string" && payload.type.trim()) ||
      (typeof payload.action === "string" && payload.action.trim()) ||
      "webhook.event";

    const summary = summarizePayload(provider, eventType, payload);
    const deliveryId = `w5td_${randomHex(16)}`;
    const now = new Date().toISOString();

    // For static-token / non-timestamped signatures, bind dedupe to body digest so unsigned header mutation cannot replay.
    const effectiveDeliveryKey =
      verified.replayScope === "body_bound"
        ? `body_${(await sha256Hex(rawBody)).slice(0, 32)}`
        : deliveryHeader;

    const claim = await c.env.DB.prepare(
      `INSERT INTO w5_tool_sync_deliveries (
         id, org_id, connector_id, direction, event_type, external_delivery_id,
         payload_summary_json, status, http_status, created_at
       ) VALUES (?, ?, ?, 'inbound', ?, ?, ?, 'synced', 200, ?)
       ON CONFLICT(connector_id, direction, external_delivery_id) DO NOTHING`,
    )
      .bind(
        deliveryId,
        connector.org_id,
        connector.id,
        eventType,
        effectiveDeliveryKey,
        JSON.stringify(summary),
        now,
      )
      .run();

    if (claim.meta.changes === 0) {
      return c.json({
        ok: true,
        duplicate: true,
        connector_id: connector.id,
        provider,
        external_delivery_id: deliveryHeader,
      });
    }

    await c.env.DB.prepare(
      `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject) VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(
        connector.org_id,
        connector.room_id,
        `tool_connector:${provider}:${connector.id}`,
        "w5.tool.inbound",
        `${eventType}:${deliveryHeader}`,
      )
      .run();

    await markRoomTaintedFromExternalInboundIfEnabled(c.env, {
      orgId: connector.org_id,
      roomId: connector.room_id,
      sourceKind: "inbound_webhook",
      sourceRef: `${provider}:${connector.id}:${deliveryHeader}`,
    });

    return c.json({
      ok: true,
      duplicate: false,
      delivery_id: deliveryId,
      connector_id: connector.id,
      provider,
      direction: "inbound",
      event_type: eventType,
      external_delivery_id: deliveryHeader,
      status: "synced",
      payload_summary: summary,
    });
  });

  registerV9AgentFirewallRoutes(app);
  registerV9Ecosystem2WayRoutes(app);
}
