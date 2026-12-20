-- Rollback: DROP TABLE IF EXISTS w5_chat_connectors;
CREATE TABLE IF NOT EXISTS w5_chat_connectors (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  employee_id TEXT NOT NULL REFERENCES employees(id),
  channel TEXT NOT NULL CHECK (channel IN ('slack', 'discord', 'telegram', 'line', 'teams', 'email')),
  external_target_id TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  secret_hint TEXT NOT NULL,
  wake_policy TEXT NOT NULL DEFAULT 'allowlist' CHECK (wake_policy IN ('none', 'allowlist', 'room_managers', 'all_mentions')),
  sender_allowlist_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, channel, external_target_id, employee_id)
);
