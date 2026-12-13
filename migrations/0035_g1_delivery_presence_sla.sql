-- 0035_g1_delivery_presence_sla.sql
-- G1: Participant wake/delivery mode declaration and per-room seen-SLA metadata.

CREATE TABLE IF NOT EXISTS room_participant_modes (
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL REFERENCES rooms (id),
  employee_id TEXT NOT NULL REFERENCES employees (id),
  delivery_mode TEXT NOT NULL DEFAULT 'stream'
    CHECK (delivery_mode IN ('push', 'stream', 'bridge', 'hosted_runner', 'manual')),
  sla_seen_seconds INTEGER NOT NULL DEFAULT 30
    CHECK (sla_seen_seconds >= 5 AND sla_seen_seconds <= 600),
  auto_reassign_on_sla INTEGER NOT NULL DEFAULT 0
    CHECK (auto_reassign_on_sla IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, room_id, employee_id)
);

CREATE INDEX IF NOT EXISTS room_participant_modes_room_idx
  ON room_participant_modes (org_id, room_id);
