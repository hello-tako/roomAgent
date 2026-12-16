-- Rollback: DROP INDEX IF EXISTS idx_v9_starter_agent_bindings_org_emp; DROP TABLE IF EXISTS v9_starter_agent_bindings;
ALTER TABLE w3_collab_documents ADD COLUMN r2_snapshot_key TEXT;
ALTER TABLE w3_collab_documents ADD COLUMN yjs_byte_length INTEGER NOT NULL DEFAULT 0;
ALTER TABLE w3_collab_documents ADD COLUMN yjs_sha256 TEXT;

ALTER TABLE w3_collab_snapshots ADD COLUMN r2_snapshot_key TEXT;
ALTER TABLE w3_collab_snapshots ADD COLUMN yjs_byte_length INTEGER NOT NULL DEFAULT 0;
ALTER TABLE w3_collab_snapshots ADD COLUMN yjs_sha256 TEXT;

CREATE TABLE IF NOT EXISTS v9_starter_agent_bindings (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  employee_id TEXT NOT NULL REFERENCES employees(id),
  starter_slug TEXT NOT NULL DEFAULT 'kumiro-cloud-starter',
  monthly_free_runs_limit INTEGER NOT NULL DEFAULT 50 CHECK (monthly_free_runs_limit >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked')),
  activated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, room_id)
);

CREATE INDEX IF NOT EXISTS idx_v9_starter_agent_bindings_org_emp
  ON v9_starter_agent_bindings (org_id, employee_id, status);
