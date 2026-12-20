-- Rollback: DROP INDEX IF EXISTS idx_v9_org_kms_deks_org_status; DROP TABLE IF EXISTS v9_org_kms_deks; DROP INDEX IF EXISTS idx_v9_circuit_breaker_org_room; DROP TABLE IF EXISTS v9_circuit_breaker_trips; DROP INDEX IF EXISTS idx_v9_finops_ledger_room_emp; DROP INDEX IF EXISTS idx_v9_finops_ledger_org_created; DROP TABLE IF EXISTS v9_finops_microcent_ledger; DROP TABLE IF EXISTS v9_department_budgets; DROP TABLE IF EXISTS v9_model_pricing_catalog;
-- Wave N4 (0122): FinOps Microcent Ledger, Department Budgets, Real-Time Model Router,
-- EWMA Velocity & 6-Turn Loop Circuit-Breaker, and 2-Tier KMS Envelope Encryption v2 (enc:v2: & Crypto-Shredding).

CREATE TABLE IF NOT EXISTS v9_model_pricing_catalog (
  model_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('flagship', 'balanced', 'economy')),
  input_microcents_per_1m INTEGER NOT NULL CHECK (input_microcents_per_1m >= 0),
  output_microcents_per_1m INTEGER NOT NULL CHECK (output_microcents_per_1m >= 0),
  downgrade_model_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS v9_department_budgets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  department_id TEXT NOT NULL REFERENCES departments(id),
  monthly_limit_microcents INTEGER NOT NULL CHECK (monthly_limit_microcents >= 0),
  daily_limit_microcents INTEGER NOT NULL CHECK (daily_limit_microcents >= 0),
  soft_downgrade_pct INTEGER NOT NULL DEFAULT 70 CHECK (soft_downgrade_pct BETWEEN 10 AND 99),
  hard_stop_pct INTEGER NOT NULL DEFAULT 100 CHECK (hard_stop_pct BETWEEN 50 AND 100),
  spent_month_microcents INTEGER NOT NULL DEFAULT 0 CHECK (spent_month_microcents >= 0),
  spent_day_microcents INTEGER NOT NULL DEFAULT 0 CHECK (spent_day_microcents >= 0),
  month_key TEXT NOT NULL,
  day_key TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, department_id)
);

CREATE TABLE IF NOT EXISTS v9_finops_microcent_ledger (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  department_id TEXT REFERENCES departments(id),
  room_id TEXT REFERENCES rooms(id),
  task_id TEXT REFERENCES tasks(id),
  employee_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  requested_model TEXT NOT NULL,
  routed_model TEXT NOT NULL,
  attestation_kind TEXT NOT NULL CHECK (attestation_kind IN ('gateway_verified', 'self_reported_byok')),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_microcents INTEGER NOT NULL DEFAULT 0 CHECK (cost_microcents >= 0),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_finops_ledger_org_created
  ON v9_finops_microcent_ledger (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_v9_finops_ledger_room_emp
  ON v9_finops_microcent_ledger (org_id, room_id, employee_id, created_at DESC);

CREATE TABLE IF NOT EXISTS v9_circuit_breaker_trips (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  employee_id TEXT,
  trip_reason TEXT NOT NULL CHECK (trip_reason IN ('ewma_velocity_spike', 'a2a_ping_pong_6turn', 'budget_hard_cap')),
  status TEXT NOT NULL DEFAULT 'tripped' CHECK (status IN ('tripped', 'reset')),
  details_json TEXT NOT NULL DEFAULT '{}',
  tripped_at TEXT NOT NULL,
  reset_by TEXT,
  reset_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_v9_circuit_breaker_org_room
  ON v9_circuit_breaker_trips (org_id, room_id, status);

CREATE TABLE IF NOT EXISTS v9_org_kms_deks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  dek_version INTEGER NOT NULL CHECK (dek_version >= 1),
  wrapped_dek_b64 TEXT,
  wrap_iv_b64 TEXT,
  kek_id TEXT NOT NULL DEFAULT 'kek_v1',
  status TEXT NOT NULL CHECK (status IN ('active', 'retiring', 'shredded')),
  rotate_due_at TEXT NOT NULL,
  shredded_at TEXT,
  shred_receipt_sha256 TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, dek_version)
);

CREATE INDEX IF NOT EXISTS idx_v9_org_kms_deks_org_status
  ON v9_org_kms_deks (org_id, status);
