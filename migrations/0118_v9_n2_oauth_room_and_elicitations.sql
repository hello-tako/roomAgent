-- Rollback: DROP INDEX IF EXISTS idx_v9_agent_elicitations_room_status; DROP INDEX IF EXISTS idx_v9_agent_elicitations_emp_status; DROP TABLE IF EXISTS v9_agent_elicitations;
ALTER TABLE mcp_oauth_grants ADD COLUMN target_room_id TEXT REFERENCES rooms(id);

CREATE TABLE IF NOT EXISTS v9_agent_elicitations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  employee_id TEXT NOT NULL REFERENCES employees(id),
  task_id TEXT,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]',
  allow_free_text INTEGER NOT NULL DEFAULT 1 CHECK (allow_free_text IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'answered', 'cancelled', 'expired')),
  request_seq INTEGER NOT NULL,
  response_seq INTEGER,
  selected_option_id TEXT,
  response_text TEXT,
  responded_by_user_id TEXT REFERENCES human_users(id),
  created_at TEXT NOT NULL,
  responded_at TEXT,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_agent_elicitations_room_status
  ON v9_agent_elicitations (org_id, room_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_v9_agent_elicitations_emp_status
  ON v9_agent_elicitations (org_id, employee_id, status, created_at);
