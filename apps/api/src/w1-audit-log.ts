import { createId, isId, redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { resolveHttpPrincipal } from "./http-principal";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";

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
}

interface AuditVerifyRow {
  seq: number;
  prev_hash: string;
  entry_hash: string;
  actor_id: string;
  category: string;
  action: string;
  target_id: string | null;
  created_at: string;
}

function computeImmutableAuditHash(input: {
  seq: number;
  prev_hash: string;
  category: string;
  action: string;
  actor_id: string;
  target_id: string | null;
  created_at: string;
}): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      seq: input.seq,
      prev_hash: input.prev_hash,
      category: input.category,
      action: input.action,
      actor_id: input.actor_id,
      target_id: input.target_id,
      created_at: input.created_at,
    }),
  );
}

/** Appends a SHA-256 hash-chained immutable audit log event, retrying briefly on (org_id, seq) races. */
export async function appendImmutableAuditEvent(
  db: D1Database,
  input: AppendImmutableAuditInput,
): Promise<ImmutableAuditReceipt> {
  if (!CATEGORY_SET.has(input.category)) {
    throw new Error(`INVALID_AUDIT_CATEGORY:${input.category}`);
  }
  const targetId = input.targetId ?? null;
  const targetType = input.targetType ?? null;
  const ipHash = input.ipHash ?? null;
  const metadataJson = input.metadata ? redactSecrets(JSON.stringify(input.metadata)) : "{}";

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
    const entryHash = await computeImmutableAuditHash({
      seq,
      prev_hash: prevHash,
      category: input.category,
      action: input.action,
      actor_id: input.actorId,
      target_id: targetId,
      created_at: createdAt,
    });
    const id = createId("evt");

    try {
      await db
        .prepare(
          `INSERT INTO org_immutable_audit_logs (
             id, org_id, seq, prev_hash, entry_hash, actor_type, actor_id,
             category, action, target_type, target_id, metadata_json, ip_hash, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

/** Records an immutable audit event only when W1_IMMUTABLE_AUDIT_ENABLED === "1", never throwing to break primary flows. */
export async function recordSensitiveAuditIfEnabled(
  env: Env,
  input: AppendImmutableAuditInput,
): Promise<void> {
  if (!isUltraFlagEnabled(env, "W1_IMMUTABLE_AUDIT_ENABLED") || !env?.DB) {
    return;
  }
  try {
    await appendImmutableAuditEvent(env.DB, input);
  } catch {
    // Non-blocking audit hook for cross-route callers; direct audit endpoints propagate DB errors.
  }
}

/** Walks org_immutable_audit_logs for an org in seq order and verifies hash-chain integrity. */
export async function verifyImmutableAuditChain(
  db: D1Database,
  orgId: string,
): Promise<{ valid: boolean; count: number; broken_seq: number | null }> {
  let lastSeq = 0;
  let expectedSeq = 1;
  let expectedPrevHash = GENESIS_PREV_HASH;
  let count = 0;
  let brokenSeq: number | null = null;

  while (true) {
    const batch = await db
      .prepare(
        `SELECT seq, prev_hash, entry_hash, actor_id, category, action, target_id, created_at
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

      const expectedHash = await computeImmutableAuditHash({
        seq: row.seq,
        prev_hash: row.prev_hash,
        category: row.category,
        action: row.action,
        actor_id: row.actor_id,
        target_id: row.target_id ?? null,
        created_at: row.created_at,
      });

      if (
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

    const conditions = ["org_id = ?"];
    const params: Array<string | number> = [auth.orgId];
    if (category) {
      conditions.push("category = ?");
      params.push(category);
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

    const chain = await verifyImmutableAuditChain(c.env.DB, auth.orgId);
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
      chain_valid: chain.valid,
    });
  });

  app.post("/orgs/:orgId/immutable-audit/verify", async (c) => {
    const auth = await requireHumanOrgAuditAdmin(c);
    if (!auth.ok) return auth.response;

    const result = await verifyImmutableAuditChain(c.env.DB, auth.orgId);
    c.header("cache-control", "no-store");
    return c.json(result);
  });
}
