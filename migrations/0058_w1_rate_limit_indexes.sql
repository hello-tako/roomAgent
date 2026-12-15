-- Rollback: DROP INDEX IF EXISTS org_data_exports_org_idx; DROP INDEX IF EXISTS rate_limit_events_updated_idx;
CREATE INDEX IF NOT EXISTS rate_limit_events_updated_idx
ON rate_limit_events (updated_at DESC);

CREATE INDEX IF NOT EXISTS org_data_exports_org_idx
ON org_data_exports (org_id, created_at DESC);
