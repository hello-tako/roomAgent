-- Rollback: DROP TABLE IF EXISTS w7_scheduled_audit_exports; DROP TABLE IF EXISTS w7_org_residency;
CREATE TABLE IF NOT EXISTS w7_org_residency (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id),
  region TEXT NOT NULL DEFAULT 'auto' CHECK (region IN ('auto', 'apac', 'eu', 'us_east', 'us_west')),
  do_location_hint TEXT NOT NULL DEFAULT 'auto',
  r2_prefix TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS w7_scheduled_audit_exports (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  cadence TEXT NOT NULL CHECK (cadence IN ('daily', 'weekly', 'monthly')),
  format TEXT NOT NULL CHECK (format IN ('csv', 'jsonl')),
  destination_ref TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  last_exported_at TEXT,
  last_row_count INTEGER NOT NULL DEFAULT 0 CHECK (last_row_count >= 0),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
