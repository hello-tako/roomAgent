-- Rollback: DROP TABLE IF EXISTS w8_system_email_outbox;
CREATE TABLE IF NOT EXISTS w8_system_email_outbox (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  template_code TEXT NOT NULL CHECK (template_code IN ('welcome', 'trial_expiring', 'invoice', 'member_invite', 'budget_alert')),
  locale TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'vi', 'ja')),
  recipient_hash TEXT NOT NULL,
  delivery_mode TEXT NOT NULL DEFAULT 'dry_run' CHECK (delivery_mode IN ('dry_run', 'webhook_dispatched', 'disabled_off', 'failed')),
  provider_name TEXT NOT NULL,
  from_domain TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  body_html TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  error_code TEXT,
  created_at TEXT NOT NULL
);
