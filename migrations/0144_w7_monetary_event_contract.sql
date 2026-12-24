-- Extend the shared W7 event envelope with typed monetary lifecycle fields.
-- Existing rows remain usage events by the new column default; no legacy monetary rows are backfilled.
ALTER TABLE w7_usage_events ADD COLUMN event_kind TEXT NOT NULL DEFAULT 'usage'
  CHECK (event_kind IN ('usage', 'monetary'));
ALTER TABLE w7_usage_events ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1
  CHECK (schema_version >= 1);
ALTER TABLE w7_usage_events ADD COLUMN currency TEXT
  CHECK (currency IS NULL OR currency = 'USD');
ALTER TABLE w7_usage_events ADD COLUMN source_kind TEXT;
ALTER TABLE w7_usage_events ADD COLUMN source_ref_id TEXT;
ALTER TABLE w7_usage_events ADD COLUMN money_status TEXT
  CHECK (money_status IS NULL OR money_status IN (
    'reserved', 'settled', 'refunded', 'manual_review_required', 'settlement_review_required'
  ));
ALTER TABLE w7_usage_events ADD COLUMN room_id TEXT;
ALTER TABLE w7_usage_events ADD COLUMN employee_id TEXT;
ALTER TABLE w7_usage_events ADD COLUMN task_id TEXT;
ALTER TABLE w7_usage_events ADD COLUMN provider TEXT;
ALTER TABLE w7_usage_events ADD COLUMN model TEXT;
ALTER TABLE w7_usage_events ADD COLUMN pricing_version TEXT;
ALTER TABLE w7_usage_events ADD COLUMN estimated_cents REAL
  CHECK (estimated_cents IS NULL OR estimated_cents >= 0);
ALTER TABLE w7_usage_events ADD COLUMN reserved_cents REAL
  CHECK (reserved_cents IS NULL OR reserved_cents >= 0);
ALTER TABLE w7_usage_events ADD COLUMN requested_cents REAL
  CHECK (requested_cents IS NULL OR requested_cents >= 0);
ALTER TABLE w7_usage_events ADD COLUMN accepted_cents REAL
  CHECK (accepted_cents IS NULL OR accepted_cents >= 0);
ALTER TABLE w7_usage_events ADD COLUMN overage_cents REAL
  CHECK (overage_cents IS NULL OR overage_cents >= 0);
ALTER TABLE w7_usage_events ADD COLUMN prompt_tokens INTEGER
  CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0);
ALTER TABLE w7_usage_events ADD COLUMN completion_tokens INTEGER
  CHECK (completion_tokens IS NULL OR completion_tokens >= 0);
ALTER TABLE w7_usage_events ADD COLUMN pricing_unknown INTEGER
  CHECK (pricing_unknown IS NULL OR pricing_unknown IN (0, 1));
ALTER TABLE w7_usage_events ADD COLUMN reason_code TEXT;
ALTER TABLE w7_usage_events ADD COLUMN money_updated_at TEXT;

-- New runner rows keep their execution lifecycle in the legacy run table, while accounting_event_id
-- marks that the monetary amount is owned by w7_usage_events and must not be counted twice.
ALTER TABLE hosted_runner_runs ADD COLUMN accounting_event_id TEXT;
ALTER TABLE task_cost_ledger ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_task_cost_ledger_idempotency
  ON task_cost_ledger (org_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_w7_money_source_ref
  ON w7_usage_events (org_id, source_kind, source_ref_id)
  WHERE event_kind = 'monetary' AND source_kind IS NOT NULL AND source_ref_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_w7_money_room_period_status
  ON w7_usage_events (org_id, room_id, period_ym, money_status, source_kind)
  WHERE event_kind = 'monetary';
CREATE INDEX IF NOT EXISTS idx_w7_money_employee_period_status
  ON w7_usage_events (org_id, employee_id, period_ym, money_status, source_kind)
  WHERE event_kind = 'monetary';

-- Budget readers prefer canonical W7 events. Existing V14 rows remain visible until a matching
-- canonical identity exists; new dual-written rows are represented only by W7 in this view.
CREATE VIEW IF NOT EXISTS w7_budget_reservations_compat AS
SELECT event_id AS id, org_id, room_id, employee_id, source_kind, source_ref_id,
       period_ym AS period_key,
       CASE WHEN money_status IN ('settled', 'settlement_review_required') THEN 'settled' ELSE 'reserved' END AS status,
       estimated_cents AS reserved_cents,
       CASE WHEN money_status IN ('settled', 'settlement_review_required') THEN accepted_cents ELSE 0 END AS settled_cents,
       pricing_unknown, created_at
FROM w7_usage_events
WHERE event_kind = 'monetary'
  AND source_kind IN ('hosted_runner', 'agent_turn', 'starter_agent', 'sandbox', 'web_search')
  AND money_status IN ('reserved', 'settled', 'manual_review_required', 'settlement_review_required')
UNION ALL
SELECT r.id, r.org_id, r.room_id, r.employee_id, r.source_kind, r.source_ref_id,
       r.period_key, r.status, r.reserved_cents, r.settled_cents,
       r.pricing_unknown, r.created_at
FROM v14_budget_reservations r
WHERE r.status IN ('reserved', 'settled')
  AND NOT EXISTS (
    SELECT 1 FROM w7_usage_events e
    WHERE e.event_kind = 'monetary' AND e.org_id = r.org_id
      AND e.source_kind = r.source_kind AND e.source_ref_id = r.source_ref_id
  );

-- W2 charges are read from W7 once linked by the caller's stable key; unmatched legacy ledger rows
-- remain visible and are not rewritten or backfilled.
CREATE VIEW IF NOT EXISTS w7_task_cost_ledger_compat AS
SELECT e.event_id AS id, e.org_id, e.room_id, e.task_id, e.employee_id, e.provider, e.model,
       e.estimated_cents, e.accepted_cents AS actual_cents,
       COALESCE(e.prompt_tokens, 0) AS input_tokens,
       COALESCE(e.completion_tokens, 0) AS output_tokens,
       e.created_at, e.source_ref_id AS idempotency_key
FROM w7_usage_events e
WHERE e.event_kind = 'monetary' AND e.source_kind = 'task_cost'
  AND e.money_status IN ('settled', 'settlement_review_required')
UNION ALL
SELECT t.id, t.org_id, t.room_id, t.task_id, t.employee_id, t.provider, t.model,
       t.estimated_cents, t.actual_cents, t.input_tokens, t.output_tokens,
       t.created_at, t.idempotency_key
FROM task_cost_ledger t
WHERE NOT EXISTS (
  SELECT 1 FROM w7_usage_events e
  WHERE e.event_kind = 'monetary' AND e.source_kind = 'task_cost'
    AND e.org_id = t.org_id AND e.source_ref_id = t.idempotency_key
);

CREATE TRIGGER IF NOT EXISTS trg_w7_monetary_event_validate
BEFORE INSERT ON w7_usage_events
WHEN NEW.event_kind = 'monetary'
BEGIN
  SELECT CASE WHEN
    NEW.schema_version < 1 OR NEW.currency IS NULL OR NEW.currency != 'USD'
    OR NEW.source_kind IS NULL OR length(trim(NEW.source_kind)) = 0
    OR NEW.source_ref_id IS NULL OR length(trim(NEW.source_ref_id)) = 0
    OR length(NEW.source_ref_id) > 512
    OR NEW.money_status IS NULL
    OR NEW.room_id IS NULL OR length(trim(NEW.room_id)) = 0
    OR NEW.employee_id IS NULL OR length(trim(NEW.employee_id)) = 0
    OR NEW.provider IS NULL OR length(trim(NEW.provider)) = 0
    OR NEW.model IS NULL OR length(trim(NEW.model)) = 0
    OR NEW.estimated_cents IS NULL OR NEW.reserved_cents IS NULL
    OR NEW.pricing_unknown IS NULL
    OR NEW.money_updated_at IS NULL
  THEN RAISE(ABORT, 'W7_MONEY_EVENT_INVALID') END;
  SELECT CASE WHEN
    NEW.money_status IN ('settled', 'settlement_review_required')
    AND (NEW.requested_cents IS NULL OR NEW.accepted_cents IS NULL OR NEW.overage_cents IS NULL
         OR NEW.prompt_tokens IS NULL OR NEW.completion_tokens IS NULL)
  THEN RAISE(ABORT, 'W7_MONEY_SETTLEMENT_INVALID') END;
  SELECT CASE WHEN
    NEW.money_status = 'manual_review_required'
    AND (NEW.pricing_unknown != 1 OR NEW.reason_code IS NULL OR length(trim(NEW.reason_code)) = 0)
  THEN RAISE(ABORT, 'W7_MONEY_REVIEW_INVALID') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_w7_monetary_event_update_validate
BEFORE UPDATE ON w7_usage_events
WHEN OLD.event_kind = 'monetary' AND NEW.event_kind = 'monetary'
BEGIN
  SELECT CASE WHEN
    NEW.money_status IS NULL OR NEW.currency IS NULL OR NEW.currency != 'USD'
    OR NEW.estimated_cents IS NULL OR NEW.estimated_cents < 0
    OR NEW.reserved_cents IS NULL OR NEW.reserved_cents < 0
    OR NEW.pricing_unknown IS NULL
  THEN RAISE(ABORT, 'W7_MONEY_EVENT_INVALID') END;
  SELECT CASE WHEN
    NEW.money_status IN ('settled', 'settlement_review_required')
    AND (NEW.requested_cents IS NULL OR NEW.accepted_cents IS NULL OR NEW.overage_cents IS NULL
         OR NEW.prompt_tokens IS NULL OR NEW.completion_tokens IS NULL
         OR NEW.accepted_cents > NEW.requested_cents)
  THEN RAISE(ABORT, 'W7_MONEY_SETTLEMENT_INVALID') END;
  SELECT CASE WHEN
    OLD.money_status IN ('settled', 'refunded', 'manual_review_required', 'settlement_review_required')
    AND NEW.money_status != OLD.money_status
  THEN RAISE(ABORT, 'W7_MONEY_TERMINAL_STATE') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_w7_monetary_event_identity_immutable
BEFORE UPDATE ON w7_usage_events
WHEN OLD.event_kind = 'monetary' AND (
  NEW.event_id != OLD.event_id OR NEW.org_id != OLD.org_id OR NEW.event_kind != OLD.event_kind
  OR NEW.source_kind != OLD.source_kind OR NEW.source_ref_id != OLD.source_ref_id
  OR NEW.room_id != OLD.room_id OR NEW.employee_id != OLD.employee_id
  OR COALESCE(NEW.task_id, '') != COALESCE(OLD.task_id, '')
  OR NEW.provider != OLD.provider OR NEW.model != OLD.model
  OR COALESCE(NEW.currency, '') != COALESCE(OLD.currency, '')
)
BEGIN
  SELECT RAISE(ABORT, 'W7_MONEY_IDENTITY_IMMUTABLE');
END;

-- Quota side effects only apply to usage records. Monetary rows are retained in this same
-- canonical event table but must never change quota counters or overage snapshots.
DROP TRIGGER IF EXISTS trg_w7_usage_event_apply;
CREATE TRIGGER trg_w7_usage_event_apply
AFTER INSERT ON w7_usage_events
WHEN NEW.event_kind = 'usage'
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
