-- Rollback: DROP TABLE IF EXISTS room_schedule_runs; DROP TABLE IF EXISTS room_schedules;
CREATE TABLE IF NOT EXISTS room_schedules (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  name TEXT NOT NULL,
  cron_expr TEXT NOT NULL,
  action_kind TEXT NOT NULL CHECK (action_kind IN ('daily_summary', 'weekly_report', 'custom_prompt')),
  prompt TEXT NOT NULL DEFAULT '',
  max_cost_cents INTEGER NOT NULL DEFAULT 50 CHECK (max_cost_cents >= 0),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_run_at TEXT,
  next_run_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS room_schedule_runs (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES room_schedules(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  status TEXT NOT NULL CHECK (status IN ('completed', 'skipped_budget', 'failed')),
  cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (cost_cents >= 0),
  summary TEXT NOT NULL DEFAULT '',
  ran_at TEXT NOT NULL
);
