CREATE TABLE IF NOT EXISTS leases (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  room_id TEXT,
  task_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  paths_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'released', 'expired')),
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT,
  FOREIGN KEY (org_id) REFERENCES organizations(id)
);

CREATE INDEX IF NOT EXISTS idx_leases_org_repo_status
  ON leases (org_id, repo, status);

CREATE INDEX IF NOT EXISTS idx_leases_org_room_status
  ON leases (org_id, room_id, status);

CREATE INDEX IF NOT EXISTS idx_leases_org_employee_status
  ON leases (org_id, employee_id, status);
