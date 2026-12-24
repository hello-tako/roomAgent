import { createId, isId, redactSecrets } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { resolveHttpPrincipal } from "./http-principal";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { registerV10ComplianceSiemWatchdogRoutes } from "./v10-compliance-siem-watchdog";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export const IMMUTABLE_AUDIT_CATEGORIES = [
  "auth.login",
  "token.issue",
  "token.revoke",
  "token.rotate",
  "role.change",
  "task.approval",
  "data.export",
  "privacy.delete",
  "billing.event",
] as const;

export type ImmutableAuditCategory = (typeof IMMUTABLE_AUDIT_CATEGORIES)[number];
export type ImmutableAuditActorType = "human" | "employee" | "system";

const CATEGORY_SET = new Set<string>(IMMUTABLE_AUDIT_CATEGORIES);
const GENESIS_PREV_HASH = "0".repeat(64);
const MAX_SEQ_RETRIES = 6;
const DEFAULT_AUDIT_RETENTION_DAYS = 365;
const MIN_AUDIT_RETENTION_DAYS = 30;

async function hmacSha256Hex(keyMaterial: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(keyMaterial),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(payload)));
  let hex = "";
  for (const byte of sig) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** Reads the mandatory AUDIT_CHAIN_KEY from env. */
export function resolveAuditChainKey(
  env?: Partial<Env> | { AUDIT_CHAIN_KEY?: unknown } | null,
  warnOnMissing: boolean = true,
): string | null {
  const raw =
    env && typeof (env as { AUDIT_CHAIN_KEY?: unknown }).AUDIT_CHAIN_KEY === "string"
      ? ((env as { AUDIT_CHAIN_KEY: string }).AUDIT_CHAIN_KEY ?? "").trim()
      : "";
  if (raw.length > 0) {
    return raw;
  }
  if (warnOnMissing)
    console.error(JSON.stringify({ level: "error", event: "audit.chain_key_missing" }));
  return null;
}

async function resolveOrgAuditRetentionDays(db: D1Database, orgId: string): Promise<number> {
  try {
    const row = await db
      .prepare(`SELECT audit_retention_days FROM org_privacy_policies WHERE org_id = ? LIMIT 1`)
      .bind(orgId)
      .first<{ audit_retention_days: number }>();
    if (row && Number.isFinite(row.audit_retention_days)) {
      return Math.max(MIN_AUDIT_RETENTION_DAYS, Math.floor(row.audit_retention_days));
    }
  } catch {
    // Fallback to default retention when privacy policy table or row is absent.
  }
  return DEFAULT_AUDIT_RETENTION_DAYS;
}

export interface AppendImmutableAuditInput {
  orgId: string;
  actorType: ImmutableAuditActorType;
  actorId: string;
  category: ImmutableAuditCategory;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
  ipHash?: string | null;
  idempotencyKey?: string | null;
}

export interface ImmutableAuditReceipt {
  id: string;
  org_id: string;
  seq: number;
  prev_hash: string;
  entry_hash: string;
  created_at: string;
}

interface AuditLogRow {
  id: string;
  org_id: string;
  seq: number;
  prev_hash: string;
  entry_hash: string;
  actor_type: string;
  actor_id: string;
  category: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata_json: string;
  ip_hash: string | null;
  created_at: string;
  idempotency_key: string | null;
}

interface AuditVerifyRow {
  org_id: string;
  seq: number;
  prev_hash: string;
  entry_hash: string;
  actor_type: string;
  actor_id: string;
  category: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata_json: string;
  ip_hash: string | null;
  created_at: string;
}

export function computeImmutableAuditHash(
  input: {
    org_id: string;
    seq: number;
    prev_hash: string;
    category: string;
    action: string;
    actor_type: string;
    actor_id: string;
    target_type: string | null;
    target_id: string | null;
    metadata_json: string;
    ip_hash: string | null;
    created_at: string;
  },
  auditChainKey?: string | null,
): Promise<string> {
  const canonical = JSON.stringify({
    org_id: input.org_id,
    seq: input.seq,
    prev_hash: input.prev_hash,
    category: input.category,
    action: input.action,
    actor_type: input.actor_type,
    actor_id: input.actor_id,
    target_type: input.target_type ?? null,
    target_id: input.target_id ?? null,
    metadata_json: input.metadata_json,
    ip_hash: input.ip_hash ?? null,
    created_at: input.created_at,
  });
  const trimmedKey = typeof auditChainKey === "string" ? auditChainKey.trim() : "";
  if (trimmedKey.length === 0) throw new Error("AUDIT_CHAIN_KEY_REQUIRED");
  return hmacSha256Hex(trimmedKey, canonical);
}

/** Appends a keyed HMAC-SHA256 hash-chained immutable audit log event. */
export async function appendImmutableAuditEvent(
  db: D1Database,
  input: AppendImmutableAuditInput,
  options?: { auditChainKey?: string | null },
): Promise<ImmutableAuditReceipt> {
  if (!CATEGORY_SET.has(input.category)) {
    throw new Error(`INVALID_AUDIT_CATEGORY:${input.category}`);
  }
  const auditChainKey = options?.auditChainKey ?? null;
  if (!auditChainKey?.trim()) throw new Error("AUDIT_CHAIN_KEY_REQUIRED");
  const targetId = input.targetId ?? null;
  const targetType = input.targetType ?? null;
  const ipHash = input.ipHash ?? null;
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const metadata = input.metadata ? { ...input.metadata } : {};
  if (idempotencyKey !== null) metadata.__idempotency_key = idempotencyKey;
  const metadataJson = redactSecrets(JSON.stringify(metadata));

  const receiptForExisting = (row: AuditLogRow): ImmutableAuditReceipt => {
    const storedMetadata = safeParseMetadata(row.metadata_json);
    if (
      row.idempotency_key !== idempotencyKey ||
      storedMetadata.__idempotency_key !== idempotencyKey
    ) {
      throw new Error("IMMUTABLE_AUDIT_IDEMPOTENCY_INCONSISTENT");
    }
    const payloadMatches =
      row.org_id === input.orgId &&
      row.actor_type === input.actorType &&
      row.actor_id === input.actorId &&
      row.category === input.category &&
      row.action === input.action &&
      row.target_type === targetType &&
      row.target_id === targetId &&
      row.metadata_json === metadataJson &&
      row.ip_hash === ipHash;
    if (!payloadMatches) throw new Error("IMMUTABLE_AUDIT_IDEMPOTENCY_CONFLICT");
    return {
      id: row.id,
      org_id: row.org_id,
      seq: row.seq,
      prev_hash: row.prev_hash,
      entry_hash: row.entry_hash,
      created_at: row.created_at,
    };
  };

  const findExisting = async (): Promise<ImmutableAuditReceipt | null> => {
    if (idempotencyKey === null) return null;
    const existing = await db
      .prepare(
        `SELECT id, org_id, seq, prev_hash, entry_hash, actor_type, actor_id,
                category, action, target_type, target_id, metadata_json, ip_hash,
                created_at, idempotency_key
         FROM org_immutable_audit_logs
         WHERE org_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .bind(input.orgId, idempotencyKey)
      .first<AuditLogRow>();
    return existing ? receiptForExisting(existing) : null;
  };

  const existingBeforeAppend = await findExisting();
  if (existingBeforeAppend) return existingBeforeAppend;

  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_SEQ_RETRIES; attempt += 1) {
    const latest = await db
      .prepare(
        `SELECT seq, entry_hash
         FROM org_immutable_audit_logs
         WHERE org_id = ?
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .bind(input.orgId)
      .first<{ seq: number; entry_hash: string }>();

    const seq = latest ? latest.seq + 1 : 1;
    const prevHash = latest ? latest.entry_hash : GENESIS_PREV_HASH;
    const createdAt = new Date().toISOString();
    const entryHash = await computeImmutableAuditHash(
      {
        org_id: input.orgId,
        seq,
        prev_hash: prevHash,
        category: input.category,
        action: input.action,
        actor_type: input.actorType,
        actor_id: input.actorId,
        target_type: targetType,
        target_id: targetId,
        metadata_json: metadataJson,
        ip_hash: ipHash,
        created_at: createdAt,
      },
      auditChainKey,
    );
    const id = createId("evt");

    try {
      await db
        .prepare(
          `INSERT INTO org_immutable_audit_logs (
             id, org_id, seq, prev_hash, entry_hash, actor_type, actor_id,
             category, action, target_type, target_id, metadata_json, ip_hash, created_at,
             idempotency_key
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          input.orgId,
          seq,
          prevHash,
          entryHash,
          input.actorType,
          input.actorId,
          input.category,
          input.action,
          targetType,
          targetId,
          metadataJson,
          ipHash,
          createdAt,
          idempotencyKey,
        )
        .run();

      return {
        id,
        org_id: input.orgId,
        seq,
        prev_hash: prevHash,
        entry_hash: entryHash,
        created_at: createdAt,
      };
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (idempotencyKey !== null && message.includes("UNIQUE constraint failed")) {
        const existingAfterRace = await findExisting();
        if (existingAfterRace) return existingAfterRace;
      }
      if (attempt < MAX_SEQ_RETRIES - 1 && message.includes("UNIQUE constraint failed")) {
        continue;
      }
      throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("IMMUTABLE_AUDIT_APPEND_FAILED");
}

/** Escapes a CSV cell and neutralizes leading formula injection characters (=, +, -, @, tab, CR). */
export function escapeCsvCell(v: unknown): string {
  let s = String(v ?? "");
  if (/^\s*[=+@-]/.test(s) || /^[\t\r\n]/.test(s)) {
    s = "'" + s;
  }
  return `"${s.replaceAll('"', '""')}"`;
}

/** Records an immutable audit event only when W1_IMMUTABLE_AUDIT_ENABLED === "1"; failures are retryable. */
export async function recordSensitiveAuditIfEnabled(
  env: Env,
  input: AppendImmutableAuditInput,
): Promise<void> {
  if (!isUltraFlagEnabled(env, "W1_IMMUTABLE_AUDIT_ENABLED") || !env?.DB) {
    return;
  }
  const auditChainKey = resolveAuditChainKey(env, true);
  if (!auditChainKey) throw new Error("AUDIT_CHAIN_KEY_REQUIRED");
  await appendImmutableAuditEvent(env.DB, input, { auditChainKey });
}

/** Walks org_immutable_audit_logs for an org in seq order and verifies hash-chain integrity. */
export async function verifyImmutableAuditChain(
  db: D1Database,
  orgId: string,
  options?: { auditChainKey?: string | null },
): Promise<{ valid: boolean; count: number; broken_seq: number | null }> {
  const auditChainKey = options?.auditChainKey ?? null;
  if (!auditChainKey?.trim()) throw new Error("AUDIT_CHAIN_KEY_REQUIRED");
  let lastSeq = 0;
  let expectedSeq: number | null = null;
  let expectedPrevHash: string | null = null;
  let count = 0;
  let brokenSeq: number | null = null;

  while (true) {
    const batch = await db
      .prepare(
        `SELECT org_id, seq, prev_hash, entry_hash, actor_type, actor_id, category, action,
                 target_type, target_id, metadata_json, ip_hash, created_at
         FROM org_immutable_audit_logs
         WHERE org_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT 1000`,
      )
      .bind(orgId, lastSeq)
      .all<AuditVerifyRow>();

    const rows = batch.results ?? [];
    if (rows.length === 0) break;

    for (const row of rows) {
      count += 1;
      lastSeq = row.seq;
      if (brokenSeq !== null) continue;

      const expectedHash = await computeImmutableAuditHash(
        {
          org_id: row.org_id,
          seq: row.seq,
          prev_hash: row.prev_hash,
          category: row.category,
          action: row.action,
          actor_type: row.actor_type,
          actor_id: row.actor_id,
          target_type: row.target_type ?? null,
          target_id: row.target_id ?? null,
          metadata_json: row.metadata_json,
          ip_hash: row.ip_hash ?? null,
          created_at: row.created_at,
        },
        auditChainKey,
      );

      if (expectedSeq === null) {
        const anchorValid =
          row.seq === 1
            ? row.prev_hash === GENESIS_PREV_HASH
            : row.seq > 1 &&
              row.prev_hash !== GENESIS_PREV_HASH &&
              /^[0-9a-f]{64}$/.test(row.prev_hash);
        if (!anchorValid || row.entry_hash !== expectedHash) {
          brokenSeq = row.seq;
        } else {
          expectedSeq = row.seq + 1;
          expectedPrevHash = row.entry_hash;
        }
      } else if (
        row.seq !== expectedSeq ||
        row.prev_hash !== expectedPrevHash ||
        row.entry_hash !== expectedHash
      ) {
        brokenSeq = row.seq;
      } else {
        expectedSeq = row.seq + 1;
        expectedPrevHash = row.entry_hash;
      }
    }

    if (rows.length < 1000) break;
  }

  return {
    valid: brokenSeq === null,
    count,
    broken_seq: brokenSeq,
  };
}

/**
 * Verifies a descending page window of audit rows in O(rows.length):
 * recomputes entry_hash for each row, enforces seq === 1 => prev_hash === GENESIS_PREV_HASH,
 * and checks contiguous prev_hash linkage across adjacent rows in the slice.
 */
async function verifyImmutableAuditWindow(
  rows: AuditLogRow[],
  hasNonContiguousFilter: boolean,
  auditChainKey?: string | null,
): Promise<boolean> {
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const expectedHash = await computeImmutableAuditHash(
      {
        org_id: row.org_id,
        seq: row.seq,
        prev_hash: row.prev_hash,
        category: row.category,
        action: row.action,
        actor_type: row.actor_type,
        actor_id: row.actor_id,
        target_type: row.target_type ?? null,
        target_id: row.target_id ?? null,
        metadata_json: row.metadata_json,
        ip_hash: row.ip_hash ?? null,
        created_at: row.created_at,
      },
      auditChainKey,
    );
    if (row.entry_hash !== expectedHash) {
      return false;
    }
    if (row.seq === 1 && row.prev_hash !== GENESIS_PREV_HASH) {
      return false;
    }
    if (row.seq > 1 && row.prev_hash === GENESIS_PREV_HASH) {
      return false;
    }
    if (i + 1 < rows.length) {
      const older = rows[i + 1]!;
      if (!hasNonContiguousFilter) {
        if (row.seq !== older.seq + 1 || row.prev_hash !== older.entry_hash) {
          return false;
        }
      } else {
        if (row.seq <= older.seq) {
          return false;
        }
        if (row.seq === older.seq + 1 && row.prev_hash !== older.entry_hash) {
          return false;
        }
      }
    }
  }
  return true;
}

function safeParseMetadata(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to empty object if metadata JSON is malformed.
  }
  return {};
}

async function requireHumanOrgAuditAdmin(
  c: Ctx,
): Promise<{ ok: true; orgId: string; userId: string } | { ok: false; response: Response }> {
  const requestId = c.get("requestId");
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Organization was not found.",
            request_id: requestId,
          },
        },
        404,
      ),
    };
  }

  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "security.audit",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return {
        ok: false,
        response: c.json(
          {
            error: {
              code: "TENANT_BOUNDARY",
              message: "Organization was not found.",
              request_id: requestId,
            },
          },
          404,
        ),
      };
    }
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "FORBIDDEN",
            message: "Active owner or admin human session is required.",
            request_id: requestId,
          },
        },
        403,
      ),
    };
  }

  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "FORBIDDEN",
            message: "Immutable audit log is restricted to human operators.",
            request_id: requestId,
          },
        },
        403,
      ),
    };
  }

  const [orgRow, memberRow, described] = await Promise.all([
    c.env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active'`,
    )
      .bind(orgId)
      .first<{ created_by_user_id: string }>(),
    c.env.DB.prepare(
      `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
    )
      .bind(orgId, principal.actorId)
      .first<{ role: string; status: string }>(),
    c.env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
      orgId,
      actorType: "human",
      actorId: principal.actorId,
    }),
  ]);

  if (!orgRow) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Organization was not found.",
            request_id: requestId,
          },
        },
        404,
      ),
    };
  }

  const isPrimaryOwner = orgRow.created_by_user_id === principal.actorId;
  const memberRoleAllowed =
    memberRow !== null
      ? memberRow.status === "active" && (memberRow.role === "owner" || memberRow.role === "admin")
      : isPrimaryOwner ||
        (described.decision === "ALLOW" &&
          (described.roles[0] === "owner" || described.roles[0] === "admin"));

  const isActiveAdmin = isPrimaryOwner
    ? memberRow === null || memberRow.status === "active"
    : memberRoleAllowed;

  if (!isActiveAdmin) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "FORBIDDEN",
            message: "Active owner or admin role is required.",
            request_id: requestId,
          },
        },
        403,
      ),
    };
  }

  return { ok: true, orgId, userId: principal.actorId };
}

/** Registers W1 immutable hash-chained org audit log routes. */
export function registerW1AuditRoutes(app: ApiApp): void {
  registerV10ComplianceSiemWatchdogRoutes(app);
  app.use("/orgs/:orgId/immutable-audit", requireUltraFlag("W1_IMMUTABLE_AUDIT_ENABLED"));
  app.use("/orgs/:orgId/immutable-audit/*", requireUltraFlag("W1_IMMUTABLE_AUDIT_ENABLED"));

  app.get("/orgs/:orgId/immutable-audit", async (c) => {
    const auth = await requireHumanOrgAuditAdmin(c);
    if (!auth.ok) return auth.response;
    const requestId = c.get("requestId");

    const rawCategory = c.req.query("category");
    const category = rawCategory?.trim() ?? "";
    if (category && !CATEGORY_SET.has(category)) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Invalid immutable audit category.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const rawLimit = c.req.query("limit") ?? "100";
    if (!/^\d+$/.test(rawLimit)) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "limit must be a positive integer.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const parsedLimit = Number(rawLimit);
    if (parsedLimit < 1) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "limit must be at least 1.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const limit = Math.min(parsedLimit, 5000);

    const format = (c.req.query("format") ?? "json").trim().toLowerCase();
    if (format !== "json" && format !== "csv") {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "format must be json or csv.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const retentionDays = await resolveOrgAuditRetentionDays(c.env.DB, auth.orgId);
    const retentionCutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const conditions = ["org_id = ?", "created_at > ?"];
    const params: Array<string | number> = [auth.orgId, retentionCutoffIso];
    if (category) {
      conditions.push("category = ?");
      params.push(category);
    }

    const rawBeforeSeq = c.req.query("before_seq");
    if (rawBeforeSeq !== undefined && rawBeforeSeq.trim() !== "") {
      const trimmedBefore = rawBeforeSeq.trim();
      if (!/^\d+$/.test(trimmedBefore) || Number(trimmedBefore) < 1) {
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "before_seq must be a positive integer.",
              request_id: requestId,
            },
          },
          400,
        );
      }
      conditions.push("seq < ?");
      params.push(Number(trimmedBefore));
    }

    const rawAfter = c.req.query("after");
    if (rawAfter !== undefined && rawAfter.trim() !== "") {
      const trimmedAfter = rawAfter.trim();
      if (/^\d+$/.test(trimmedAfter)) {
        conditions.push("seq > ?");
        params.push(Number(trimmedAfter));
      } else if (isId(trimmedAfter, "evt")) {
        const cursorRow = await c.env.DB.prepare(
          `SELECT seq FROM org_immutable_audit_logs WHERE org_id = ? AND id = ? LIMIT 1`,
        )
          .bind(auth.orgId, trimmedAfter)
          .first<{ seq: number }>();
        if (!cursorRow) {
          return c.json(
            {
              error: {
                code: "INVALID_INPUT",
                message: "after cursor event was not found.",
                request_id: requestId,
              },
            },
            400,
          );
        }
        conditions.push("seq > ?");
        params.push(cursorRow.seq);
      } else if (/^\d{4}-\d{2}-\d{2}/.test(trimmedAfter)) {
        const parsedAfterMs = Date.parse(trimmedAfter);
        if (!Number.isFinite(parsedAfterMs)) {
          return c.json(
            {
              error: {
                code: "INVALID_INPUT",
                message: "after must be a valid sequence, event ID, or ISO timestamp.",
                request_id: requestId,
              },
            },
            400,
          );
        }
        conditions.push("created_at > ?");
        params.push(new Date(parsedAfterMs).toISOString());
      } else {
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "after must be a valid sequence, event ID, or ISO timestamp.",
              request_id: requestId,
            },
          },
          400,
        );
      }
    }

    params.push(limit);

    const rowsRes = await c.env.DB.prepare(
      `SELECT id, org_id, seq, prev_hash, entry_hash, actor_type, actor_id, category, action,
              target_type, target_id, metadata_json, ip_hash, created_at
       FROM org_immutable_audit_logs
       WHERE ${conditions.join(" AND ")}
       ORDER BY seq DESC
       LIMIT ?`,
    )
      .bind(...params)
      .all<AuditLogRow>();

    const rows = rowsRes.results ?? [];

    if (format === "csv") {
      const cols = [
        "seq",
        "id",
        "created_at",
        "category",
        "action",
        "actor_type",
        "actor_id",
        "target_type",
        "target_id",
        "prev_hash",
        "entry_hash",
        "ip_hash",
        "metadata_json",
      ] as const;

      const csv =
        [
          cols.join(","),
          ...rows.map((row) => cols.map((col) => escapeCsvCell(row[col])).join(",")),
        ].join("\r\n") + "\r\n";

      return new Response(csv, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="immutable-audit-${auth.orgId}.csv"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }

    const auditChainKey = resolveAuditChainKey(c.env, rows.length > 0);
    const windowValid = await verifyImmutableAuditWindow(rows, Boolean(category), auditChainKey);
    const nextBeforeSeq = rows.length === limit ? rows[rows.length - 1]!.seq : null;
    c.header("cache-control", "no-store");
    return c.json({
      events: rows.map((row) => ({
        id: row.id,
        org_id: row.org_id,
        seq: row.seq,
        prev_hash: row.prev_hash,
        entry_hash: row.entry_hash,
        actor_type: row.actor_type,
        actor_id: row.actor_id,
        category: row.category,
        action: row.action,
        target_type: row.target_type,
        target_id: row.target_id,
        metadata_json: row.metadata_json,
        metadata: safeParseMetadata(row.metadata_json),
        ip_hash: row.ip_hash,
        created_at: row.created_at,
      })),
      chain_valid: windowValid,
      next_before_seq: nextBeforeSeq,
    });
  });

  app.post("/orgs/:orgId/immutable-audit/verify", async (c) => {
    const auth = await requireHumanOrgAuditAdmin(c);
    if (!auth.ok) return auth.response;

    const auditChainKey = resolveAuditChainKey(c.env, true);
    const result = await verifyImmutableAuditChain(c.env.DB, auth.orgId, { auditChainKey });
    c.header("cache-control", "no-store");
    return c.json(result);
  });
}
