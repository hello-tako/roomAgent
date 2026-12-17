-- Rollback: Restore from a pre-0134 D1 Time Travel bookmark (recommended, because 0134 rebuilds agent_push_targets). Logical reverse: DROP INDEX IF EXISTS idx_v11_mcp_event_subs_emp; DROP INDEX IF EXISTS idx_v11_mcp_event_subs_lookup; DROP TABLE IF EXISTS v11_mcp_event_subscriptions;
-- Rollback notes:
--   SQLite/D1 migrations are forward-only; no BEGIN/COMMIT or PRAGMA foreign_keys statements are used here.
--   To revert on a disposable database without Time Travel:
--   1. Run the DROP INDEX / DROP TABLE statements on the Rollback line above.
--   2. Delete any agent_push_targets rows whose kind is 'standard_webhooks' or 'mcp_event' (or migrate them
--      back to 'webhook'), then rebuild agent_push_targets to restore the 0036 kind CHECK constraint
--      ('webhook', 'a2a_push', 'bot_api'), drop the 5 added columns (signature_format, subscription_id,
--      events_json, challenge_verified_at, refresh_before), preserve UNIQUE (org_id, employee_id, url),
--      and recreate agent_push_targets_emp_idx on (org_id, employee_id, status).
--
-- M3 (0134): Widen agent_push_targets for Standard Webhooks and MCP Events delivery metadata, and add
-- v11_mcp_event_subscriptions for verified MCP 2.0 event callback subscriptions.

-- 1. agent_push_targets: rebuild (verified zero inbound FKs, views, or triggers across migrations 0001..0133)
--    to widen kind CHECK and add signature_format, subscription_id, events_json, challenge_verified_at, and
--    refresh_before while preserving all existing rows, columns, FKs, and UNIQUE (org_id, employee_id, url).
CREATE TABLE agent_push_targets_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  employee_id TEXT NOT NULL REFERENCES employees (id),
  kind TEXT NOT NULL CHECK (kind IN ('webhook', 'standard_webhooks', 'mcp_event', 'a2a_push', 'bot_api')),
  url TEXT NOT NULL,
  signing_secret TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'disabled_circuit')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  signature_format TEXT NOT NULL DEFAULT 'kumiro_v1'
    CHECK (signature_format IN ('kumiro_v1', 'standard_webhooks')),
  subscription_id TEXT,
  events_json TEXT NOT NULL DEFAULT '["message.mentioned","task.assigned"]',
  challenge_verified_at TEXT,
  refresh_before TEXT,
  UNIQUE (org_id, employee_id, url)
);

INSERT INTO agent_push_targets_new (
  id, org_id, employee_id, kind, url, signing_secret, status,
  consecutive_failures, created_by_user_id, created_at, updated_at
)
SELECT
  id, org_id, employee_id, kind, url, signing_secret, status,
  consecutive_failures, created_by_user_id, created_at, updated_at
FROM agent_push_targets;

DROP TABLE agent_push_targets;
ALTER TABLE agent_push_targets_new RENAME TO agent_push_targets;

CREATE INDEX IF NOT EXISTS agent_push_targets_emp_idx
  ON agent_push_targets (org_id, employee_id, status);

-- 2. v11_mcp_event_subscriptions: verified MCP 2.0 event callback subscriptions scoped to org/room/employee.
CREATE TABLE IF NOT EXISTS v11_mcp_event_subscriptions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  client_id TEXT,
  callback_url TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  events_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused', 'revoked', 'expired')),
  refresh_before TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v11_mcp_event_subs_lookup
  ON v11_mcp_event_subscriptions(org_id, room_id, status);
CREATE INDEX IF NOT EXISTS idx_v11_mcp_event_subs_emp
  ON v11_mcp_event_subscriptions(org_id, employee_id, status);
