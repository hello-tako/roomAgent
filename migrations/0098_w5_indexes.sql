-- Rollback: DROP INDEX IF EXISTS idx_w5_mkt_listings_mod; DROP INDEX IF EXISTS idx_w5_webhooks_org; DROP INDEX IF EXISTS idx_w5_tool_sync_org; DROP INDEX IF EXISTS idx_w5_tool_conn_room; DROP INDEX IF EXISTS idx_w5_chat_events_conn; DROP INDEX IF EXISTS idx_w5_chat_conn_room;
CREATE INDEX IF NOT EXISTS idx_w5_chat_conn_room ON w5_chat_connectors(org_id, room_id, status);
CREATE INDEX IF NOT EXISTS idx_w5_chat_events_conn ON w5_chat_connector_events(connector_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_w5_tool_conn_room ON w5_tool_connectors(org_id, room_id, provider);
CREATE INDEX IF NOT EXISTS idx_w5_tool_sync_org ON w5_tool_sync_deliveries(org_id, connector_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_w5_webhooks_org ON w5_public_api_webhooks(org_id, status);
CREATE INDEX IF NOT EXISTS idx_w5_mkt_listings_mod ON w5_marketplace_listings(moderation_status, kind, install_count DESC);
