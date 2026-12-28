// V14 F6 piece 2: D1 store for the audit hash chain (flag KUMIRO_V14_AUDIT_CHAIN, default off).
import {
  appendAudit,
  isAuditChainEnabled,
  verifyAuditChain,
  type AuditEntry,
  type AuditEntryInput,
} from "./github-audit-chain";

interface Stmt {
  bind(...v: unknown[]): Stmt;
  run(): Promise<unknown>;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results?: T[] }>;
}
interface D1Like {
  prepare(sql: string): Stmt;
}

interface Row {
  seq: number;
  actor: string;
  action: string;
  target: string;
  at: number;
  prev_hash: string;
  hash: string;
}

const toEntry = (r: Row): AuditEntry => ({
  seq: r.seq,
  actor: r.actor,
  action: r.action,
  target: r.target,
  at: r.at,
  prevHash: r.prev_hash,
  hash: r.hash,
});

function dbOf(env: unknown): D1Like | null {
  if (!isAuditChainEnabled((env ?? {}) as { KUMIRO_V14_AUDIT_CHAIN?: string })) return null;
  return (env as { DB?: D1Like }).DB ?? null;
}

/** Appends one entry to the chain; best-effort, retries once on a seq race. Returns null when off or failed. */
export async function appendAuditRecord(
  env: unknown,
  chainId: string,
  input: AuditEntryInput,
): Promise<AuditEntry | null> {
  const db = dbOf(env);
  if (!db) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const last = await db
        .prepare(
          "SELECT seq, actor, action, target, at, prev_hash, hash FROM v14_audit_chain WHERE chain_id = ? ORDER BY seq DESC LIMIT 1",
        )
        .bind(chainId)
        .first<Row>();
      const e = await appendAudit(last ? toEntry(last) : null, input);
      await db
        .prepare(
          "INSERT INTO v14_audit_chain (chain_id, seq, actor, action, target, at, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(chainId, e.seq, e.actor, e.action, e.target, e.at, e.prevHash, e.hash)
        .run();
      return e;
    } catch {
      // seq collision or transient D1 error: re-read the tail and try once more
    }
  }
  return null;
}

/** Verifies the stored chain. brokenAt is the 0-based index of the first bad entry, or -1 when intact. */
export async function verifyStoredAuditChain(
  env: unknown,
  chainId: string,
): Promise<{ ok: boolean; count: number; brokenAt: number } | null> {
  const db = dbOf(env);
  if (!db) return null;
  try {
    const res = await db
      .prepare(
        "SELECT seq, actor, action, target, at, prev_hash, hash FROM v14_audit_chain WHERE chain_id = ? ORDER BY seq ASC LIMIT 10000",
      )
      .bind(chainId)
      .all<Row>();
    const entries = (res.results ?? []).map(toEntry);
    const brokenAt = await verifyAuditChain(entries);
    return { ok: brokenAt === -1, count: entries.length, brokenAt };
  } catch {
    return null;
  }
}
