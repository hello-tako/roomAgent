CREATE TABLE agent_recovery (
  org_id TEXT NOT NULL REFERENCES organizations(id), employee_id TEXT NOT NULL REFERENCES employees(id),
  last_activity_at TEXT, failure_count INTEGER NOT NULL DEFAULT 0, cooldown_until TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id,employee_id)
);
CREATE INDEX task_stall_scan ON tasks(state,updated_at,org_id,id);
