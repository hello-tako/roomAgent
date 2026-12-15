-- Rollback: DROP INDEX IF EXISTS idx_w4_agency_clients_hub_room; ALTER TABLE w4_agency_clients DROP COLUMN hub_room_id;
ALTER TABLE w4_agency_clients ADD COLUMN hub_room_id TEXT REFERENCES rooms(id);
CREATE INDEX IF NOT EXISTS idx_w4_agency_clients_hub_room
  ON w4_agency_clients (org_id, hub_room_id, updated_at DESC);
