-- Rollback: DROP TABLE IF EXISTS rate_limit_events; DROP TABLE IF EXISTS rate_limit_policies;
CREATE TABLE IF NOT EXISTS rate_limit_policies (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('org', 'token', 'ip')),
  scope_id TEXT NOT NULL,
  rpm_limit INTEGER NOT NULL CHECK (rpm_limit >= 1 AND rpm_limit <= 100000),
  burst_limit INTEGER NOT NULL CHECK (burst_limit >= 1 AND burst_limit <= 100000),
  blocked_until TEXT,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (scope_type, scope_id)
);

CREATE TABLE IF NOT EXISTS rate_limit_events (
  window_key TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('org', 'token', 'ip')),
  scope_id TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0 CHECK (hits >= 0),
  blocked_hits INTEGER NOT NULL DEFAULT 0 CHECK (blocked_hits >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (window_key, scope_type, scope_id)
);
