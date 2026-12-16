-- Rollback: DROP TABLE IF EXISTS risky_action_approvals;
CREATE TABLE IF NOT EXISTS risky_action_approvals (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  task_id TEXT,
  action_kind TEXT NOT NULL CHECK (action_kind IN ('merge', 'external_send', 'delete', 'spend')),
  target TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  estimated_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (estimated_cost_cents >= 0),
  requested_by_type TEXT NOT NULL CHECK (requested_by_type IN ('human', 'employee')),
  requested_by_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  channel TEXT NOT NULL DEFAULT 'console' CHECK (channel IN ('console', 'pwa', 'slack', 'telegram')),
  decision_note TEXT,
  decided_by TEXT,
  decided_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
