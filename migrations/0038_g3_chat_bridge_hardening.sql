-- V7 G3 Hardening: explicit opt-in for external chat triggering agents + inbound message dedupe
ALTER TABLE chat_app_bridges
  ADD COLUMN allow_agent_trigger INTEGER NOT NULL DEFAULT 0 CHECK (allow_agent_trigger IN (0, 1));

CREATE TABLE IF NOT EXISTS chat_bridge_inbound_messages (
  org_id TEXT NOT NULL,
  bridge_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  external_message_id TEXT NOT NULL,
  room_seq INTEGER,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, bridge_id, external_message_id),
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);
