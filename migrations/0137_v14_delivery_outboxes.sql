-- V14 delivery durability: evaluation rows remain pending until RoomDO accepts the wake.
ALTER TABLE v14_ambient_eval_log ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE v14_ambient_eval_log ADD COLUMN delivery_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE v14_ambient_eval_log ADD COLUMN delivery_lease_until_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE v14_ambient_eval_log ADD COLUMN delivery_next_attempt_at_ms INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS v14_ambient_delivery_due_idx
  ON v14_ambient_eval_log (org_id, room_id, delivery_status, delivery_next_attempt_at_ms);
