-- Rollback: DROP TABLE IF EXISTS w5_tool_connectors;
CREATE TABLE IF NOT EXISTS w5_tool_connectors (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  provider TEXT NOT NULL CHECK (provider IN ('github', 'gitlab', 'linear', 'jira', 'notion', 'gdrive', 'figma', 'webhook', 'zapier', 'make')),
  mode TEXT NOT NULL CHECK (mode IN ('read_only', 'read_write', 'webhook_only')),
  target_ref TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  secret_hint TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (provider != 'figma' OR mode = 'read_only')
);
