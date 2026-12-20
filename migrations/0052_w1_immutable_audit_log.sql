-- Rollback: DROP TRIGGER IF EXISTS immutable_audit_no_delete; DROP TRIGGER IF EXISTS immutable_audit_no_update; DROP TABLE IF EXISTS org_immutable_audit_logs;
CREATE TABLE IF NOT EXISTS org_immutable_audit_logs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human', 'employee', 'system')),
  actor_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('auth.login', 'token.issue', 'token.revoke', 'token.rotate', 'role.change', 'task.approval', 'data.export', 'privacy.delete', 'billing.event')),
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  ip_hash TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, seq)
);

CREATE TRIGGER IF NOT EXISTS immutable_audit_no_update
BEFORE UPDATE ON org_immutable_audit_logs
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_AUDIT_LOG');
END;

CREATE TRIGGER IF NOT EXISTS immutable_audit_no_delete
BEFORE DELETE ON org_immutable_audit_logs
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_AUDIT_LOG');
END;
