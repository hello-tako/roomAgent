-- Rollback: DROP TABLE IF EXISTS task_cost_ledger; DROP TABLE IF EXISTS room_cost_budgets;
CREATE TABLE IF NOT EXISTS room_cost_budgets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  employee_id TEXT NOT NULL DEFAULT '*',
  monthly_limit_cents INTEGER NOT NULL CHECK (monthly_limit_cents >= 0),
  daily_limit_cents INTEGER NOT NULL CHECK (daily_limit_cents >= 0),
  per_task_limit_cents INTEGER NOT NULL CHECK (per_task_limit_cents >= 0),
  spent_month_cents INTEGER NOT NULL DEFAULT 0 CHECK (spent_month_cents >= 0),
  spent_day_cents INTEGER NOT NULL DEFAULT 0 CHECK (spent_day_cents >= 0),
  month_key TEXT NOT NULL,
  day_key TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, room_id, employee_id)
);

CREATE TABLE IF NOT EXISTS task_cost_ledger (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  task_id TEXT,
  employee_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  estimated_cents INTEGER NOT NULL CHECK (estimated_cents >= 0),
  actual_cents INTEGER NOT NULL CHECK (actual_cents >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  created_at TEXT NOT NULL
);
