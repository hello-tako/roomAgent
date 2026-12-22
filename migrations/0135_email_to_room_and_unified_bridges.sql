-- Rollback: Restore from a pre-0135 D1 Time Travel bookmark (recommended). Logical reverse: DROP INDEX IF EXISTS idx_v14_budget_res_emp; DROP INDEX IF EXISTS idx_v14_budget_res_room; DROP INDEX IF EXISTS idx_v14_budget_res_org; DROP TABLE IF EXISTS v14_budget_reservations; DROP INDEX IF EXISTS idx_v14_agent_turns_gate; DROP INDEX IF EXISTS idx_v14_agent_turns_emp; DROP INDEX IF EXISTS idx_v14_agent_turns_room; DROP TABLE IF EXISTS v14_agent_turn_runs; DROP INDEX IF EXISTS idx_v11_email_out_chan; DROP INDEX IF EXISTS idx_v11_email_out_room; DROP TABLE IF EXISTS v11_email_outbound_log; DROP INDEX IF EXISTS idx_v11_email_in_chan; DROP TABLE IF EXISTS v11_email_inbound_dedupe; DROP INDEX IF EXISTS idx_v11_email_chan_verify; DROP INDEX IF EXISTS idx_v11_email_chan_route; DROP INDEX IF EXISTS idx_v11_email_chan_emp; DROP INDEX IF EXISTS idx_v11_email_chan_room; DROP TABLE IF EXISTS v11_room_email_channels;
--
-- V14 Phase 1 (0135): Add 2-way Email-to-Room channels/dedupe/outbound tables, durable
-- AgentTurnWorkflow run state, and unified atomic budget reservations.

-- 1. Verified 2-way Email-to-Room channel bindings scoped to (org, room, employee, external_email).
CREATE TABLE IF NOT EXISTS v11_room_email_channels (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL REFERENCES rooms (id),
  employee_id TEXT NOT NULL REFERENCES employees (id),
  route_local_part TEXT NOT NULL UNIQUE,
  route_hmac TEXT NOT NULL,
  external_email TEXT NOT NULL,
  external_email_lower TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'bidirectional'
    CHECK (direction IN ('inbound', 'outbound', 'bidirectional')),
  moderation_mode TEXT NOT NULL DEFAULT 'post_directly'
    CHECK (moderation_mode IN ('post_directly', 'approve_before_post', 'read_only')),
  status TEXT NOT NULL DEFAULT 'pending_verification'
    CHECK (status IN ('pending_verification', 'active', 'paused', 'revoked')),
  verification_token_hash TEXT,
  verification_expires_at TEXT,
  verified_at TEXT,
  max_emails_per_hour INTEGER NOT NULL DEFAULT 30
    CHECK (max_emails_per_hour BETWEEN 1 AND 200),
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revoked_at TEXT,
  UNIQUE (org_id, room_id, employee_id, external_email_lower)
);

CREATE INDEX IF NOT EXISTS idx_v11_email_chan_room
  ON v11_room_email_channels (org_id, room_id, status);
CREATE INDEX IF NOT EXISTS idx_v11_email_chan_emp
  ON v11_room_email_channels (org_id, employee_id, status);
CREATE INDEX IF NOT EXISTS idx_v11_email_chan_route
  ON v11_room_email_channels (route_local_part, status);
CREATE INDEX IF NOT EXISTS idx_v11_email_chan_verify
  ON v11_room_email_channels (verification_token_hash);

-- 2. Inbound email Message-ID deduplication & per-channel hourly rate-limit log.
CREATE TABLE IF NOT EXISTS v11_email_inbound_dedupe (
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL REFERENCES rooms (id),
  channel_id TEXT NOT NULL REFERENCES v11_room_email_channels (id),
  message_id_hash TEXT NOT NULL,
  from_email_lower TEXT NOT NULL,
  subject_preview TEXT,
  status TEXT NOT NULL DEFAULT 'accepted'
    CHECK (status IN ('accepted', 'queued_moderation', 'rejected')),
  received_at TEXT NOT NULL,
  PRIMARY KEY (org_id, room_id, message_id_hash)
);

CREATE INDEX IF NOT EXISTS idx_v11_email_in_chan
  ON v11_email_inbound_dedupe (channel_id, received_at);

-- 3. Outbound Email-to-Room wake delivery audit & idempotency ledger.
CREATE TABLE IF NOT EXISTS v11_email_outbound_log (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL REFERENCES rooms (id),
  channel_id TEXT NOT NULL REFERENCES v11_room_email_channels (id),
  employee_id TEXT NOT NULL REFERENCES employees (id),
  trigger_seq INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  provider TEXT,
  provider_message_id TEXT,
  loop_depth INTEGER NOT NULL DEFAULT 1
    CHECK (loop_depth >= 0 AND loop_depth <= 10),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'sent', 'failed', 'suppressed')),
  error_code TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  UNIQUE (org_id, channel_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_v11_email_out_room
  ON v11_email_outbound_log (org_id, room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_v11_email_out_chan
  ON v11_email_outbound_log (channel_id, created_at);

-- 4. Durable Cloud Autopilot AgentTurnWorkflow state, Glass-Box step trace, and Decision Gates.
CREATE TABLE IF NOT EXISTS v14_agent_turn_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL REFERENCES rooms (id),
  employee_id TEXT NOT NULL REFERENCES employees (id),
  trigger_seq INTEGER NOT NULL,
  trigger_event_id TEXT NOT NULL,
  workflow_instance_id TEXT,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'waiting_decision', 'completed', 'failed', 'cancelled')),
  autopilot_mode TEXT NOT NULL DEFAULT 'L2'
    CHECK (autopilot_mode IN ('L1', 'L2', 'L3')),
  step_count INTEGER NOT NULL DEFAULT 0,
  max_steps INTEGER NOT NULL DEFAULT 15
    CHECK (max_steps BETWEEN 1 AND 25),
  provider TEXT,
  model TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_cents REAL NOT NULL DEFAULT 0,
  decision_gate_id TEXT,
  decision_prompt TEXT,
  decision_options_json TEXT,
  decision_resolution TEXT,
  decision_resolved_by TEXT,
  decision_resolved_at TEXT,
  steps_json TEXT NOT NULL DEFAULT '[]',
  final_reply_seq INTEGER,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_v14_agent_turns_room
  ON v14_agent_turn_runs (org_id, room_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_v14_agent_turns_emp
  ON v14_agent_turn_runs (org_id, employee_id, created_at);
CREATE INDEX IF NOT EXISTS idx_v14_agent_turns_gate
  ON v14_agent_turn_runs (decision_gate_id);

-- 5. Unified atomic budget reservation & settlement ledger across runners, workflows, and sandboxes.
CREATE TABLE IF NOT EXISTS v14_budget_reservations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL REFERENCES rooms (id),
  employee_id TEXT NOT NULL REFERENCES employees (id),
  source_kind TEXT NOT NULL
    CHECK (source_kind IN ('hosted_runner', 'agent_turn', 'starter_agent', 'sandbox', 'web_search')),
  source_ref_id TEXT NOT NULL,
  period_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  pricing_unknown INTEGER NOT NULL DEFAULT 0
    CHECK (pricing_unknown IN (0, 1)),
  reserved_cents REAL NOT NULL CHECK (reserved_cents >= 0),
  settled_cents REAL NOT NULL DEFAULT 0 CHECK (settled_cents >= 0),
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved', 'settled', 'refunded')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, source_kind, source_ref_id)
);

CREATE INDEX IF NOT EXISTS idx_v14_budget_res_org
  ON v14_budget_reservations (org_id, period_key, status);
CREATE INDEX IF NOT EXISTS idx_v14_budget_res_room
  ON v14_budget_reservations (org_id, room_id, period_key, status);
CREATE INDEX IF NOT EXISTS idx_v14_budget_res_emp
  ON v14_budget_reservations (org_id, employee_id, period_key, status);
