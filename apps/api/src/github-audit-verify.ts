import { isAuditChainEnabled } from "./github-audit-chain";
import { verifyStoredAuditChain } from "./github-audit-store";

export interface AuditVerifyResult {
  status: 200 | 400 | 404 | 503;
  body: { ok?: boolean; count?: number; brokenAt?: number; error?: string };
}

const CHAIN_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Pure handler for GET audit-chain verify. Flag KUMIRO_V14_AUDIT_CHAIN must be "1"; otherwise 404. */
export async function handleAuditVerify(
  env: { KUMIRO_V14_AUDIT_CHAIN?: string },
  chainId: string,
): Promise<AuditVerifyResult> {
  if (!isAuditChainEnabled(env)) return { status: 404, body: { error: "not_found" } };
  if (!CHAIN_ID.test(chainId)) return { status: 400, body: { error: "invalid_chain_id" } };
  const r = await verifyStoredAuditChain(env, chainId);
  if (!r) return { status: 503, body: { error: "audit_store_unavailable" } };
  return { status: 200, body: r };
}
