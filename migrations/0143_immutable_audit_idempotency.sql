-- Add replay-safe idempotency keys without changing existing audit rows or hashes.
ALTER TABLE org_immutable_audit_logs ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_immutable_audit_idempotency
  ON org_immutable_audit_logs (org_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
