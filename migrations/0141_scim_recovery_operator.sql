-- Persist only the minimum intent needed while a SCIM saga is unresolved.
-- intent_json is cleared on terminal completion/failure; intent_hash remains for replay fencing.
ALTER TABLE w7_scim_recovery_operations
  ADD COLUMN intent_json TEXT CHECK (intent_json IS NULL OR json_valid(intent_json));
ALTER TABLE w7_scim_recovery_operations
  ADD COLUMN intent_hash TEXT;
ALTER TABLE w7_scim_recovery_operations
  ADD COLUMN claim_token TEXT;
ALTER TABLE w7_scim_recovery_operations
  ADD COLUMN claim_expires_at TEXT;

CREATE INDEX IF NOT EXISTS idx_w7_scim_recovery_claim
  ON w7_scim_recovery_operations (org_id, status, claim_expires_at, updated_at);
