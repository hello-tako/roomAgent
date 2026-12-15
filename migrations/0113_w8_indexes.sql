-- Rollback: DROP INDEX IF EXISTS idx_w8_email_outbox_org; DROP INDEX IF EXISTS idx_w8_changelog_published; DROP INDEX IF EXISTS idx_w8_status_incidents_open;
CREATE INDEX IF NOT EXISTS idx_w8_status_incidents_open ON w8_status_incidents(status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_w8_changelog_published ON w8_changelog_entries(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_w8_email_outbox_org ON w8_system_email_outbox(org_id, created_at DESC);
