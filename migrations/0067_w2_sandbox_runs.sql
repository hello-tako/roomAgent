-- Rollback: DROP TABLE IF EXISTS sandbox_execution_runs;
CREATE TABLE IF NOT EXISTS sandbox_execution_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  task_id TEXT,
  employee_id TEXT NOT NULL,
  adapter TEXT NOT NULL CHECK (adapter IN ('mock', 'cloudflare_sandbox')),
  command TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed', 'failed', 'denied')),
  exit_code INTEGER NOT NULL DEFAULT 0,
  stdout_excerpt TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  created_at TEXT NOT NULL
);
