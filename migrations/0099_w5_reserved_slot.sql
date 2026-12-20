-- Rollback: DROP INDEX IF EXISTS idx_w5_chat_events_org_created;
CREATE INDEX IF NOT EXISTS idx_w5_chat_events_org_created ON w5_chat_connector_events(org_id, woke_agent, created_at DESC);
