// V14 F6 piece 1: pure tamper-evident audit hash chain helpers (no I/O).
export interface AuditEntryInput {
  actor: string;
  action: string;
  target: string;
  at: number;
}
export interface AuditEntry extends AuditEntryInput {
  seq: number;
  prevHash: string;
  hash: string;
}
export const AUDIT_GENESIS = "0".repeat(64);

export function isAuditChainEnabled(env: { KUMIRO_V14_AUDIT_CHAIN?: string }): boolean {
  return env.KUMIRO_V14_AUDIT_CHAIN === "1";
}

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function canonical(e: AuditEntryInput, seq: number, prevHash: string): string {
  return JSON.stringify([seq, prevHash, e.actor, e.action, e.target, e.at]);
}

export async function appendAudit(
  prev: AuditEntry | null,
  input: AuditEntryInput,
): Promise<AuditEntry> {
  const seq = prev ? prev.seq + 1 : 1;
  const prevHash = prev ? prev.hash : AUDIT_GENESIS;
  return { ...input, seq, prevHash, hash: await sha256Hex(canonical(input, seq, prevHash)) };
}

/** Returns index of first broken entry, or -1 when the chain is intact. */
export async function verifyAuditChain(entries: AuditEntry[]): Promise<number> {
  let prevHash = AUDIT_GENESIS;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.seq !== i + 1 || e.prevHash !== prevHash) return i;
    if (e.hash !== (await sha256Hex(canonical(e, e.seq, prevHash)))) return i;
    prevHash = e.hash;
  }
  return -1;
}
