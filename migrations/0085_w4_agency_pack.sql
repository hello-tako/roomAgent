-- Rollback: DROP TABLE IF EXISTS w4_agency_clients;
CREATE TABLE IF NOT EXISTS w4_agency_clients (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  client_name TEXT NOT NULL,
  client_slug TEXT NOT NULL,
  workspace_room_id TEXT NOT NULL REFERENCES rooms(id),
  content_calendar_json TEXT NOT NULL DEFAULT '[]',
  report_share_token TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, client_slug)
);
