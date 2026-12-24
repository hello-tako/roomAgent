-- Billing/email/SCIM recovery state. Forward-only; register its SHA-256 in the migration manifest.
CREATE TABLE IF NOT EXISTS w7_usage_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  period_ym TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'metered', 'completed')),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  previous_meter_json TEXT NOT NULL DEFAULT '{}',
  live_snapshot_json TEXT NOT NULL CHECK (json_valid(live_snapshot_json)),
  quota_snapshot_json TEXT NOT NULL CHECK (json_valid(quota_snapshot_json)),
  rate_snapshot_json TEXT NOT NULL CHECK (json_valid(rate_snapshot_json)),
  overage_enabled INTEGER NOT NULL CHECK (overage_enabled IN (0, 1)),
  completed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_w7_usage_events_org_event
  ON w7_usage_events (org_id, event_id);

-- The event insert, previous-meter snapshot, and meter increment are one SQLite transaction.
-- A duplicate insert does not fire this trigger, so event replays cannot double-count usage.
CREATE TRIGGER IF NOT EXISTS trg_w7_usage_event_apply
AFTER INSERT ON w7_usage_events
BEGIN
  UPDATE w7_usage_events
     SET previous_meter_json = COALESCE(
       (SELECT json_object(
          'agent_messages', agent_messages,
          'tasks_completed', tasks_completed,
          'runner_minutes', runner_minutes,
          'storage_bytes', storage_bytes,
          'packs_installed', packs_installed,
          'integrations_active', integrations_active
        )
        FROM w7_usage_meters
        WHERE org_id = NEW.org_id AND period_ym = NEW.period_ym),
       json_object(
         'agent_messages', 0,
         'tasks_completed', 0,
         'runner_minutes', 0,
         'storage_bytes', 0,
         'packs_installed', 0,
         'integrations_active', 0
       )
     )
   WHERE event_id = NEW.event_id;

  INSERT INTO w7_usage_meters (
    org_id, period_ym, agent_messages, tasks_completed, runner_minutes,
    storage_bytes, packs_installed, integrations_active, updated_at
  ) VALUES (
    NEW.org_id,
    NEW.period_ym,
    CAST(json_extract(NEW.payload_json, '$.agent_messages') AS INTEGER),
    CAST(json_extract(NEW.payload_json, '$.tasks_completed') AS INTEGER),
    CAST(json_extract(NEW.payload_json, '$.runner_minutes') AS REAL),
    CAST(json_extract(NEW.payload_json, '$.storage_bytes') AS INTEGER),
    CAST(json_extract(NEW.payload_json, '$.packs_installed') AS INTEGER),
    CAST(json_extract(NEW.payload_json, '$.integrations_active') AS INTEGER),
    NEW.created_at
  )
  ON CONFLICT (org_id, period_ym) DO UPDATE SET
    agent_messages = w7_usage_meters.agent_messages + excluded.agent_messages,
    tasks_completed = w7_usage_meters.tasks_completed + excluded.tasks_completed,
    runner_minutes = w7_usage_meters.runner_minutes + excluded.runner_minutes,
    storage_bytes = w7_usage_meters.storage_bytes + excluded.storage_bytes,
    packs_installed = w7_usage_meters.packs_installed + excluded.packs_installed,
    integrations_active = w7_usage_meters.integrations_active + excluded.integrations_active,
    updated_at = excluded.updated_at;

  UPDATE w7_usage_events
     SET status = 'metered'
   WHERE event_id = NEW.event_id;
END;

ALTER TABLE w7_overage_ledger ADD COLUMN source_event_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_w7_overage_event_metric
  ON w7_overage_ledger (org_id, period_ym, source_event_id, metric);

-- 0135's CHECK did not include the claim state required for a provider lease. Rebuild the
-- table rather than mutating the old migration; all existing rows are copied verbatim.
ALTER TABLE v11_email_outbound_log RENAME TO v11_email_outbound_log_0135;
CREATE TABLE v11_email_outbound_log (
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
  loop_depth INTEGER NOT NULL DEFAULT 1 CHECK (loop_depth >= 0 AND loop_depth <= 10),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'suppressed')),
  error_code TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  provider_idempotency_key TEXT,
  UNIQUE (org_id, channel_id, event_id)
);
INSERT INTO v11_email_outbound_log (
  id, org_id, room_id, channel_id, employee_id, trigger_seq, event_id, to_email, subject,
  provider, provider_message_id, loop_depth, status, error_code, created_at, sent_at,
  attempt_count
)
SELECT id, org_id, room_id, channel_id, employee_id, trigger_seq, event_id, to_email, subject,
  provider, provider_message_id, loop_depth, status, error_code, created_at, sent_at, 0
FROM v11_email_outbound_log_0135;
DROP TABLE v11_email_outbound_log_0135;
CREATE INDEX IF NOT EXISTS idx_v11_email_out_room
  ON v11_email_outbound_log (org_id, room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_v11_email_out_chan
  ON v11_email_outbound_log (channel_id, created_at);
CREATE INDEX IF NOT EXISTS idx_v11_email_out_chan_status
  ON v11_email_outbound_log (channel_id, created_at, status);
CREATE INDEX IF NOT EXISTS idx_v11_email_out_claim
  ON v11_email_outbound_log (org_id, status, lease_expires_at, created_at);

CREATE TABLE IF NOT EXISTS w7_scim_recovery_operations (
  operation_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  -- Create intent must be journaled before the user row exists; operator/reconciler validates it.
  user_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('create', 'update', 'delete')),
  phase TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'recovery_required', 'failed')),
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, operation_id)
);
CREATE INDEX IF NOT EXISTS idx_w7_scim_recovery_org
  ON w7_scim_recovery_operations (org_id, status, updated_at);
