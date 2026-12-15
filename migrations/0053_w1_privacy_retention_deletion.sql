-- Rollback: DROP TABLE IF EXISTS org_data_exports; DROP TABLE IF EXISTS org_privacy_policies;
CREATE TABLE IF NOT EXISTS org_privacy_policies (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id),
  message_retention_days INTEGER NOT NULL DEFAULT 365 CHECK (message_retention_days >= 7 AND message_retention_days <= 3650),
  audit_retention_days INTEGER NOT NULL DEFAULT 365 CHECK (audit_retention_days >= 30 AND audit_retention_days <= 3650),
  deletion_requested_at TEXT,
  deletion_scheduled_for TEXT,
  deletion_cancelled_at TEXT,
  requested_by_user_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_data_exports (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  requested_by_user_id TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('json', 'bundle')),
  status TEXT NOT NULL CHECK (status IN ('ready', 'expired')),
  manifest_json TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
