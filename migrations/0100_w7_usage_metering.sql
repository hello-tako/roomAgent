-- Rollback: DROP TABLE IF EXISTS w7_overage_ledger; DROP TABLE IF EXISTS w7_usage_meters;
CREATE TABLE IF NOT EXISTS w7_usage_meters (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  period_ym TEXT NOT NULL,
  agent_messages INTEGER NOT NULL DEFAULT 0 CHECK (agent_messages >= 0),
  tasks_completed INTEGER NOT NULL DEFAULT 0 CHECK (tasks_completed >= 0),
  runner_minutes REAL NOT NULL DEFAULT 0 CHECK (runner_minutes >= 0),
  storage_bytes INTEGER NOT NULL DEFAULT 0 CHECK (storage_bytes >= 0),
  packs_installed INTEGER NOT NULL DEFAULT 0 CHECK (packs_installed >= 0),
  integrations_active INTEGER NOT NULL DEFAULT 0 CHECK (integrations_active >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, period_ym)
);

CREATE TABLE IF NOT EXISTS w7_overage_ledger (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  period_ym TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN ('agent_messages', 'tasks_completed', 'runner_minutes', 'storage_bytes')),
  included_units REAL NOT NULL CHECK (included_units >= 0),
  used_units REAL NOT NULL CHECK (used_units >= 0),
  overage_units REAL NOT NULL CHECK (overage_units >= 0),
  unit_rate_cents INTEGER NOT NULL DEFAULT 0 CHECK (unit_rate_cents >= 0),
  estimated_cents INTEGER NOT NULL DEFAULT 0 CHECK (estimated_cents >= 0),
  billed_status TEXT NOT NULL DEFAULT 'disabled_off' CHECK (billed_status IN ('disabled_off', 'recorded_preview', 'invoiced')),
  created_at TEXT NOT NULL
);
