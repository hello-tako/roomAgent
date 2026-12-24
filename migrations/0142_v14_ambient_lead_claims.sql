-- V14-018 follow-up: one durable ambient decision per room message.
-- This table governs new evaluations after this migration. Historical evaluation
-- rows remain unchanged so prior multi-wake behavior stays auditable.
CREATE UNIQUE INDEX IF NOT EXISTS rooms_org_id_id_uq ON rooms (org_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS employees_org_id_id_uq ON employees (org_id, id);

CREATE TABLE IF NOT EXISTS v14_ambient_lead_claims (
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  message_seq INTEGER NOT NULL CHECK (message_seq > 0),
  event_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('wake', 'silent')),
  lead_employee_id TEXT,
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  threshold INTEGER NOT NULL CHECK (threshold BETWEEN 1 AND 100),
  reason TEXT,
  model TEXT,
  latency_ms INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, room_id, message_seq),
  FOREIGN KEY (org_id, room_id) REFERENCES rooms (org_id, id),
  FOREIGN KEY (org_id, lead_employee_id) REFERENCES employees (org_id, id),
  CHECK (
    (decision = 'wake' AND lead_employee_id IS NOT NULL)
    OR (decision = 'silent' AND lead_employee_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_v14_ambient_lead_claims_room
  ON v14_ambient_lead_claims (org_id, room_id, created_at);
