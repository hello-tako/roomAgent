-- Rollback: DROP TABLE IF EXISTS w5_tool_sync_deliveries;
CREATE TABLE IF NOT EXISTS w5_tool_sync_deliveries (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  connector_id TEXT NOT NULL REFERENCES w5_tool_connectors(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  event_type TEXT NOT NULL,
  external_delivery_id TEXT NOT NULL,
  payload_summary_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('synced', 'delivered', 'rejected', 'failed')),
  http_status INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE (connector_id, direction, external_delivery_id)
);
