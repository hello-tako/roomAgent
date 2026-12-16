-- Rollback: DROP INDEX IF EXISTS idx_w7_funnel_stage_day; DROP INDEX IF EXISTS idx_w7_invoices_status;
CREATE INDEX IF NOT EXISTS idx_w7_invoices_status ON w7_billing_invoices(org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_w7_funnel_stage_day ON w7_product_funnel_events(stage, day_bucket);
