import { describe, expect, it } from "vitest";
import { appendAuditRecord, verifyStoredAuditChain } from "../src/github-audit-store";

function fakeD1() {
  const rows: Record<string, unknown>[] = [];
  const prepare = (sql: string) => {
    let args: unknown[] = [];
    const st = {
      bind(...v: unknown[]) {
        args = v;
        return st;
      },
      async run() {
        const [chain_id, seq, actor, action, target, at, prev_hash, hash] = args;
        if (rows.some((r) => r.chain_id === chain_id && r.seq === seq)) throw new Error("dup");
        rows.push({ chain_id, seq, actor, action, target, at, prev_hash, hash });
      },
      async first() {
        const m = rows.filter((r) => r.chain_id === args[0]).sort((a, b) => +b.seq! - +a.seq!);
        return m[0] ?? null;
      },
      async all() {
        return {
          results: rows.filter((r) => r.chain_id === args[0]).sort((a, b) => +a.seq! - +b.seq!),
        };
      },
    };
    void sql;
    return st;
  };
  return { rows, DB: { prepare } };
}
const input = (n: number) => ({ actor: "a", action: "merge", target: `pr-${n}`, at: n });

describe("github audit store (KUMIRO_V14_AUDIT_CHAIN)", () => {
  it("does nothing when the flag is off", async () => {
    const f = fakeD1();
    expect(await appendAuditRecord({ DB: f.DB }, "c1", input(1))).toBeNull();
    expect(await verifyStoredAuditChain({ DB: f.DB }, "c1")).toBeNull();
    expect(f.rows).toHaveLength(0);
  });
  it("appends a dense chain and verifies it", async () => {
    const f = fakeD1();
    const env = { KUMIRO_V14_AUDIT_CHAIN: "1", DB: f.DB };
    for (let i = 1; i <= 3; i++) await appendAuditRecord(env, "c1", input(i));
    await appendAuditRecord(env, "c2", input(9));
    expect(f.rows.filter((r) => r.chain_id === "c1").map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(await verifyStoredAuditChain(env, "c1")).toEqual({ ok: true, count: 3, brokenAt: -1 });
    expect(await verifyStoredAuditChain(env, "c2")).toEqual({ ok: true, count: 1, brokenAt: -1 });
  });
  it("detects tampering", async () => {
    const f = fakeD1();
    const env = { KUMIRO_V14_AUDIT_CHAIN: "1", DB: f.DB };
    for (let i = 1; i <= 3; i++) await appendAuditRecord(env, "c1", input(i));
    f.rows[1]!.target = "forged";
    expect(await verifyStoredAuditChain(env, "c1")).toEqual({ ok: false, count: 3, brokenAt: 1 });
  });
  it("returns null instead of throwing when D1 fails", async () => {
    const env = {
      KUMIRO_V14_AUDIT_CHAIN: "1",
      DB: {
        prepare: () => {
          throw new Error("down");
        },
      },
    };
    expect(await appendAuditRecord(env, "c1", input(1))).toBeNull();
    expect(await verifyStoredAuditChain(env, "c1")).toBeNull();
  });
});
