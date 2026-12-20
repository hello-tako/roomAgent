-- Rollback: DROP TABLE IF EXISTS w5_public_api_webhooks;
CREATE TABLE IF NOT EXISTS w5_public_api_webhooks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  target_url TEXT NOT NULL CHECK (target_url LIKE 'https://%'),
  secret_enc TEXT NOT NULL,
  secret_hint TEXT NOT NULL,
  events_json TEXT NOT NULL DEFAULT '["room.message","task.updated"]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
