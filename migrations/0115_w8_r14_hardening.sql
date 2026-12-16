-- Rollback: DROP TRIGGER IF EXISTS immutable_audit_no_delete; CREATE TRIGGER immutable_audit_no_delete BEFORE DELETE ON org_immutable_audit_logs BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_AUDIT_LOG'); END;
DELETE FROM human_cookie_sessions
WHERE session_id LIKE 'cses_%' OR length(session_id) != 64;

DROP TRIGGER IF EXISTS immutable_audit_no_delete;

CREATE TRIGGER immutable_audit_no_delete
BEFORE DELETE ON org_immutable_audit_logs
WHEN OLD.created_at >= strftime(
  '%Y-%m-%dT%H:%M:%fZ',
  'now',
  '-' || CAST(
    MAX(
      30,
      COALESCE(
        (SELECT audit_retention_days FROM org_privacy_policies WHERE org_id = OLD.org_id),
        365
      )
    ) AS TEXT
  ) || ' days'
)
AND NOT EXISTS (
  SELECT 1 FROM org_privacy_policies p
  WHERE p.org_id = OLD.org_id
    AND p.deletion_scheduled_for IS NOT NULL
    AND p.deletion_cancelled_at IS NULL
    AND p.deletion_scheduled_for <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
)
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_AUDIT_LOG');
END;

CREATE TABLE w7_billing_invoices_r14_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  dodo_invoice_id TEXT UNIQUE,
  plan_code TEXT NOT NULL,
  billing_interval TEXT NOT NULL CHECK (billing_interval IN ('monthly', 'yearly')),
  seat_quantity INTEGER NOT NULL CHECK (seat_quantity >= 1),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  status TEXT NOT NULL CHECK (status IN ('trialing', 'paid', 'payment_failed', 'dunning', 'refunded', 'cancelled')),
  reason TEXT NOT NULL DEFAULT 'subscription',
  trial_ends_at TEXT,
  refundable_until TEXT,
  refunded_cents INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO w7_billing_invoices_r14_new (
  id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity,
  amount_cents, currency, status, reason, trial_ends_at, refundable_until,
  refunded_cents, created_at, updated_at
)
SELECT
  id,
  org_id,
  CASE
    WHEN dodo_invoice_id LIKE 'dinv_%' OR dodo_invoice_id LIKE '__null_provider_payment__:%' THEN NULL
    ELSE dodo_invoice_id
  END,
  plan_code,
  billing_interval,
  seat_quantity,
  amount_cents,
  currency,
  status,
  reason,
  trial_ends_at,
  refundable_until,
  refunded_cents,
  created_at,
  updated_at
FROM w7_billing_invoices;

DROP TABLE w7_billing_invoices;
ALTER TABLE w7_billing_invoices_r14_new RENAME TO w7_billing_invoices;

CREATE INDEX IF NOT EXISTS idx_w7_invoices_org ON w7_billing_invoices(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_w7_invoices_status ON w7_billing_invoices(org_id, status, created_at DESC);
