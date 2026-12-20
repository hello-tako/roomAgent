-- Rollback: DROP TABLE IF EXISTS mcp_elicitations; DROP TABLE IF EXISTS mcp_resource_subscriptions;
CREATE TABLE IF NOT EXISTS mcp_resource_subscriptions (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  employee_id TEXT NOT NULL REFERENCES employees(id),
  uri TEXT NOT NULL,
  room_id TEXT REFERENCES rooms(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, employee_id, uri)
);

CREATE TABLE IF NOT EXISTS mcp_elicitations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  employee_id TEXT NOT NULL REFERENCES employees(id),
  prompt TEXT NOT NULL,
  schema_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'rejected', 'expired')),
  response_json TEXT,
  responded_by TEXT,
  created_at TEXT NOT NULL,
  responded_at TEXT
);
