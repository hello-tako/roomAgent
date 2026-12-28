import { describe, expect, it } from "vitest";
import {
  AUDIT_GENESIS,
  appendAudit,
  isAuditChainEnabled,
  verifyAuditChain,
  type AuditEntry,
} from "../src/github-audit-chain";

async function build(n: number): Promise<AuditEntry[]> {
  const out: AuditEntry[] = [];
  let prev: AuditEntry | null = null;
  for (let i = 0; i < n; i++) {
    prev = await appendAudit(prev, { actor: "a", action: "x", target: `t${i}`, at: i });
    out.push(prev);
  }
  return out;
}
describe("audit chain", () => {
  it("flag strict", () => {
    expect(isAuditChainEnabled({})).toBe(false);
    expect(isAuditChainEnabled({ KUMIRO_V14_AUDIT_CHAIN: "true" })).toBe(false);
    expect(isAuditChainEnabled({ KUMIRO_V14_AUDIT_CHAIN: "1" })).toBe(true);
  });
  it("verifies intact chain and genesis", async () => {
    const c = await build(3);
    expect(c[0]!.prevHash).toBe(AUDIT_GENESIS);
    expect(await verifyAuditChain(c)).toBe(-1);
    expect(await verifyAuditChain([])).toBe(-1);
  });
  it("detects tamper, deletion, reorder", async () => {
    const c = await build(3);
    expect(await verifyAuditChain([c[0]!, { ...c[1]!, target: "evil" }, c[2]!])).toBe(1);
    expect(await verifyAuditChain([c[0]!, c[2]!])).toBe(1);
    expect(await verifyAuditChain([c[1]!, c[0]!, c[2]!])).toBe(0);
  });
});
