-- V7 G2/G3 Hardening: sweep index on hosted_runner_runs + dedicated chat_bridge dead-letter job_kind
CREATE INDEX IF NOT EXISTS hosted_runner_runs_status_created_idx
  ON hosted_runner_runs (status, created_at);

CREATE TABLE push_delivery_dead_letters_v2 (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  job_kind TEXT NOT NULL CHECK (job_kind IN ('org_webhook', 'a2a_push', 'agent_push', 'hosted_runner', 'chat_bridge')),
  target_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  last_http_status INTEGER,
  last_error TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO push_delivery_dead_letters_v2 (
  id, org_id, job_kind, target_id, event_id, event_type,
  attempts, last_http_status, last_error, payload_json, created_at
)
SELECT
  id, org_id, job_kind, target_id, event_id, event_type,
  attempts, last_http_status, last_error, payload_json, created_at
FROM push_delivery_dead_letters;

DROP TABLE push_delivery_dead_letters;
ALTER TABLE push_delivery_dead_letters_v2 RENAME TO push_delivery_dead_letters;

CREATE INDEX IF NOT EXISTS push_delivery_dead_letters_org_idx
  ON push_delivery_dead_letters (org_id, created_at);
