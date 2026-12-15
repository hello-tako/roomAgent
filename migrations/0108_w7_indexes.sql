-- Rollback: DROP INDEX IF EXISTS idx_w7_referrals_code; DROP INDEX IF EXISTS idx_w7_audit_sched_org; DROP INDEX IF EXISTS idx_w7_scim_org; DROP INDEX IF EXISTS idx_w7_transfers_org; DROP INDEX IF EXISTS idx_w7_role_bindings_org; DROP INDEX IF EXISTS idx_w7_invoices_org;
CREATE INDEX IF NOT EXISTS idx_w7_invoices_org ON w7_billing_invoices(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_w7_role_bindings_org ON w7_org_role_bindings(org_id, role, status);
CREATE INDEX IF NOT EXISTS idx_w7_transfers_org ON w7_ownership_transfers(org_id, status);
CREATE INDEX IF NOT EXISTS idx_w7_scim_org ON w7_scim_tokens(org_id, status);
CREATE INDEX IF NOT EXISTS idx_w7_audit_sched_org ON w7_scheduled_audit_exports(org_id, status);
CREATE INDEX IF NOT EXISTS idx_w7_referrals_code ON w7_referral_attributions(code, stage);
