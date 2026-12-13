-- G2: Push delivery targets (Mode 1), queue dead-letters, and hosted BYOK agent runner (Mode 4)

CREATE TABLE IF NOT EXISTS agent_push_targets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  employee_id TEXT NOT NULL REFERENCES employees (id),
  kind TEXT NOT NULL CHECK (kind IN ('webhook', 'a2a_push', 'bot_api')),
  url TEXT NOT NULL,
  signing_secret TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'disabled_circuit')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, employee_id, url)
);

CREATE INDEX IF NOT EXISTS agent_push_targets_emp_idx
  ON agent_push_targets (org_id, employee_id, status);

CREATE TABLE IF NOT EXISTS push_delivery_dead_letters (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  job_kind TEXT NOT NULL CHECK (job_kind IN ('org_webhook', 'a2a_push', 'agent_push', 'hosted_runner')),
  target_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  last_http_status INTEGER,
  last_error TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS push_delivery_dead_letters_org_idx
  ON push_delivery_dead_letters (org_id, created_at);

CREATE TABLE IF NOT EXISTS hosted_agent_runners (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  employee_id TEXT NOT NULL REFERENCES employees (id),
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic', 'gemini', 'openai_compatible')),
  model TEXT NOT NULL,
  base_url TEXT,
  api_key_enc TEXT NOT NULL,
  api_key_hint TEXT NOT NULL,
  system_prompt TEXT NOT NULL DEFAULT '',
  max_tokens INTEGER NOT NULL DEFAULT 1024,
  monthly_budget_cents INTEGER NOT NULL DEFAULT 500,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, employee_id)
);

CREATE INDEX IF NOT EXISTS hosted_agent_runners_org_idx
  ON hosted_agent_runners (org_id, status);

CREATE TABLE IF NOT EXISTS hosted_runner_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  trigger_seq INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'budget_exceeded')),
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_cents REAL NOT NULL DEFAULT 0,
  period_key TEXT NOT NULL,
  error_code TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (org_id, room_id, employee_id, trigger_seq)
);

CREATE INDEX IF NOT EXISTS hosted_runner_runs_period_idx
  ON hosted_runner_runs (org_id, period_key);
