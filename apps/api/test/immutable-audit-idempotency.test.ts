import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { appendImmutableAuditEvent, verifyImmutableAuditChain } from "../src/w1-audit-log";
import { createStudio } from "./helpers";

const AUDIT_CHAIN_KEY = "immutable-audit-idempotency-test-key";

function event(orgId: string, action: string, idempotencyKey: string) {
  return {
    orgId,
    actorType: "human" as const,
    actorId: "usr_audit_test",
    category: "auth.login" as const,
    action,
    targetType: "session",
    targetId: "session_audit_test",
    metadata: { source: "idempotency-test" },
    ipHash: "ip_audit_test",
    idempotencyKey,
  };
}

describe("immutable audit idempotency", () => {
  it("appends once, replays the same receipt, rejects payload changes, scopes keys by org, and verifies the chain", async () => {
    const firstOrg = (await createStudio("Audit idempotency first org")).org;
    const secondOrg = (await createStudio("Audit idempotency second org")).org;
    const firstInput = event(firstOrg.id, "login", "replay-key");
    const first = await appendImmutableAuditEvent(env.DB, firstInput, {
      auditChainKey: AUDIT_CHAIN_KEY,
    });
    expect(first.seq).toBe(1);

    const replay = await appendImmutableAuditEvent(env.DB, firstInput, {
      auditChainKey: AUDIT_CHAIN_KEY,
    });
    expect(replay).toEqual(first);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM org_immutable_audit_logs WHERE org_id = ?")
        .bind(firstOrg.id)
        .first<{ n: number }>(),
    ).toEqual({ n: 1 });

    await expect(
      appendImmutableAuditEvent(
        env.DB,
        { ...firstInput, action: "logout" },
        { auditChainKey: AUDIT_CHAIN_KEY },
      ),
    ).rejects.toThrow("IMMUTABLE_AUDIT_IDEMPOTENCY_CONFLICT");

    const otherOrgReceipt = await appendImmutableAuditEvent(
      env.DB,
      event(secondOrg.id, "login", "replay-key"),
      { auditChainKey: AUDIT_CHAIN_KEY },
    );
    expect(otherOrgReceipt.id).not.toBe(first.id);
    expect(otherOrgReceipt.org_id).toBe(secondOrg.id);

    expect(
      await verifyImmutableAuditChain(env.DB, firstOrg.id, {
        auditChainKey: AUDIT_CHAIN_KEY,
      }),
    ).toEqual({ valid: true, count: 1, broken_seq: null });
    expect(
      await verifyImmutableAuditChain(env.DB, secondOrg.id, {
        auditChainKey: AUDIT_CHAIN_KEY,
      }),
    ).toEqual({ valid: true, count: 1, broken_seq: null });

    const stored = await env.DB.prepare(
      "SELECT idempotency_key, metadata_json FROM org_immutable_audit_logs WHERE id = ?",
    )
      .bind(first.id)
      .first<{ idempotency_key: string; metadata_json: string }>();
    expect(stored).toEqual({
      idempotency_key: "replay-key",
      metadata_json: JSON.stringify({
        source: "idempotency-test",
        __idempotency_key: "replay-key",
      }),
    });
  });
});
