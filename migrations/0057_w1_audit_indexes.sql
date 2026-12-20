-- Rollback: DROP INDEX IF EXISTS org_immutable_audit_category_idx; DROP INDEX IF EXISTS org_immutable_audit_org_created_idx;
CREATE INDEX IF NOT EXISTS org_immutable_audit_org_created_idx
ON org_immutable_audit_logs (org_id, created_at DESC, seq DESC);

CREATE INDEX IF NOT EXISTS org_immutable_audit_category_idx
ON org_immutable_audit_logs (org_id, category, seq DESC);
