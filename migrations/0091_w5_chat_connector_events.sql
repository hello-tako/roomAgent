-- Rollback: DROP TABLE IF EXISTS w5_chat_connector_events;
CREATE TABLE IF NOT EXISTS w5_chat_connector_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  connector_id TEXT NOT NULL REFERENCES w5_chat_connectors(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  external_event_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  woke_agent INTEGER NOT NULL DEFAULT 0 CHECK (woke_agent IN (0, 1)),
  room_seq INTEGER,
  status TEXT NOT NULL CHECK (status IN ('delivered', 'ignored', 'rejected', 'failed')),
  error_code TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (connector_id, direction, external_event_id)
);
