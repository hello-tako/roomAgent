-- Rollback: DROP TABLE IF EXISTS w4_pack_step_runs; DROP TABLE IF EXISTS w4_pack_installations;
CREATE TABLE IF NOT EXISTS w4_pack_installations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  pack_id TEXT NOT NULL,
  pack_version TEXT NOT NULL,
  pack_source TEXT NOT NULL CHECK (pack_source IN ('builtin', 'custom_file')),
  manifest_json TEXT NOT NULL,
  installed_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS w4_pack_step_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  installation_id TEXT NOT NULL REFERENCES w4_pack_installations(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_approval', 'completed', 'blocked', 'failed')),
  input_json TEXT NOT NULL DEFAULT '{}',
  output_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  completed_at TEXT
);
