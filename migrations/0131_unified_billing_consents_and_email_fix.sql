-- Rollback: Restore from a pre-0131 D1 Time Travel bookmark (recommended, because 0131 rebuilds w7_billing_invoices and w8_system_email_outbox and backfills rows). Logical reverse: DROP INDEX IF EXISTS idx_human_sessions_family; DROP INDEX IF EXISTS idx_human_cookie_sessions_family; DROP INDEX IF EXISTS idx_w8_email_idempotency_outbox; DROP INDEX IF EXISTS idx_w8_email_outbox_mode_claimed; DROP INDEX IF EXISTS idx_w7_inv_dodo_payment; DROP INDEX IF EXISTS idx_user_legal_consents_org; DROP INDEX IF EXISTS idx_user_legal_consents_user; DROP INDEX IF EXISTS idx_billing_subs_cancel_pending; DROP INDEX IF EXISTS idx_billing_subs_status_grace; DROP INDEX IF EXISTS idx_billing_subs_status_trial; DROP TABLE IF EXISTS w8_email_idempotency; DROP TABLE IF EXISTS user_legal_consents;
-- Rollback notes:
--   SQLite/D1 migrations are forward-only; no BEGIN/COMMIT or PRAGMA foreign_keys statements are used here.
--   To revert on a disposable database without Time Travel:
--   1. Run the DROP INDEX / DROP TABLE statements on the Rollback line above.
--   2. Drop the columns added via ALTER TABLE (SQLite >= 3.35) or rebuild each table:
--      - billing_subscriptions: status, plan_tier, billing_interval, seat_quantity, current_period_start,
--        trial_ends_at, trial_used_at, first_paid_at, dunning_attempt, next_retry_at,
--        pending_plan_change_json, referred_by_code, dodo_cancel_pending, refund_status, dispute_status
--      - organizations: trial_used_at, referred_by_code, deletion_status
--      - human_users: trial_used_at, terms_version, privacy_version, consented_at
--      - w7_enterprise_leads: contact_email_enc, contact_name, status
--      - human_cookie_sessions: family_id
--      - human_sessions: family_id
--   3. Rebuild w7_billing_invoices to restore the 0115 status CHECK constraint and drop the 9 added columns
--      (dodo_payment_id, subtotal_cents, tax_cents, total_cents, receipt_url, invoice_pdf_url,
--       line_items_json, refund_status, dispute_status).
--   4. Rebuild w8_system_email_outbox to restore the 0112 template_code/delivery_mode CHECK constraints,
--      global UNIQUE(idempotency_key), and drop claimed_at.
--   5. Delete any v2-backfilled rows in billing_subscriptions (including dodo_subscription_id LIKE 'legacy_v2:%').
--
-- M1 (0131): Unified billing schema on billing_subscriptions + w7_billing_invoices, trial anti-abuse and
-- legal consent tracking, org-scoped email idempotency + pending/claimed_at outbox lease, enterprise lead
-- encrypted contact columns, and session family_id for cross-workspace logout revocation.

-- 1. billing_subscriptions: add unified lifecycle columns (existing 0025/0028 columns are preserved;
--    entitlement_status CHECK ('active','grace','revoked') remains intact for legacy callers and status is
--    introduced with the full unified lifecycle + v2/Dodo compatibility CHECK constraint).
ALTER TABLE billing_subscriptions ADD COLUMN status TEXT NOT NULL DEFAULT 'free'
  CHECK (status IN (
    'free', 'pending', 'trialing', 'active', 'past_due',
    'dunning', 'canceled', 'cancelled', 'refunded', 'disputed'
  ));
ALTER TABLE billing_subscriptions ADD COLUMN plan_tier TEXT;
ALTER TABLE billing_subscriptions ADD COLUMN billing_interval TEXT NOT NULL DEFAULT 'monthly';
ALTER TABLE billing_subscriptions ADD COLUMN seat_quantity INTEGER NOT NULL DEFAULT 1
  CHECK (seat_quantity >= 1);
ALTER TABLE billing_subscriptions ADD COLUMN current_period_start TEXT;
ALTER TABLE billing_subscriptions ADD COLUMN trial_ends_at TEXT;
ALTER TABLE billing_subscriptions ADD COLUMN trial_used_at TEXT;
ALTER TABLE billing_subscriptions ADD COLUMN first_paid_at TEXT;
ALTER TABLE billing_subscriptions ADD COLUMN dunning_attempt INTEGER NOT NULL DEFAULT 0
  CHECK (dunning_attempt >= 0);
ALTER TABLE billing_subscriptions ADD COLUMN next_retry_at TEXT;
ALTER TABLE billing_subscriptions ADD COLUMN pending_plan_change_json TEXT;
ALTER TABLE billing_subscriptions ADD COLUMN referred_by_code TEXT;
ALTER TABLE billing_subscriptions ADD COLUMN dodo_cancel_pending INTEGER NOT NULL DEFAULT 0
  CHECK (dodo_cancel_pending IN (0, 1));
ALTER TABLE billing_subscriptions ADD COLUMN refund_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE billing_subscriptions ADD COLUMN dispute_status TEXT NOT NULL DEFAULT 'none';

-- Normalize existing v1 rows onto the new unified columns.
UPDATE billing_subscriptions
SET
  seat_quantity = CASE WHEN seats >= 1 THEN seats ELSE 1 END,
  plan_tier = COALESCE(
    plan_tier,
    CASE
      WHEN plan_code LIKE 'pro%' THEN 'pro'
      WHEN plan_code LIKE 'team%' THEN 'team'
      WHEN plan_code = 'free' THEN 'free'
      ELSE plan_code
    END
  ),
  billing_interval = CASE
    WHEN plan_code LIKE '%_yearly' THEN 'yearly'
    WHEN plan_code LIKE '%_monthly' THEN 'monthly'
    ELSE billing_interval
  END,
  status = CASE
    WHEN entitlement_status = 'active' AND lower(provider_status) = 'trialing' THEN 'trialing'
    WHEN entitlement_status = 'active' THEN 'active'
    WHEN entitlement_status = 'grace' THEN 'past_due'
    WHEN lower(provider_status) = 'refunded' THEN 'refunded'
    WHEN lower(provider_status) = 'disputed' THEN 'disputed'
    WHEN lower(provider_status) = 'pending' THEN 'pending'
    WHEN lower(provider_status) = 'free' THEN 'free'
    ELSE 'canceled'
  END,
  refund_status = CASE
    WHEN lower(provider_status) = 'refunded' THEN 'succeeded'
    ELSE refund_status
  END;

-- Enrich dual-written v1 rows with nullable lifecycle timestamps from matching v2 rows.
UPDATE billing_subscriptions
SET
  current_period_start = COALESCE(
    current_period_start,
    (
      SELECT v2.current_period_start
      FROM w7_billing_subscriptions_v2 v2
      WHERE v2.org_id = billing_subscriptions.org_id
        AND v2.dodo_subscription_id = billing_subscriptions.dodo_subscription_id
      LIMIT 1
    )
  ),
  trial_ends_at = COALESCE(
    trial_ends_at,
    (
      SELECT v2.trial_ends_at
      FROM w7_billing_subscriptions_v2 v2
      WHERE v2.org_id = billing_subscriptions.org_id
        AND v2.dodo_subscription_id = billing_subscriptions.dodo_subscription_id
      LIMIT 1
    )
  ),
  trial_used_at = COALESCE(
    trial_used_at,
    (
      SELECT v2.trial_started_at
      FROM w7_billing_subscriptions_v2 v2
      WHERE v2.org_id = billing_subscriptions.org_id
        AND v2.dodo_subscription_id = billing_subscriptions.dodo_subscription_id
      LIMIT 1
    )
  ),
  first_paid_at = COALESCE(
    first_paid_at,
    (
      SELECT v2.paid_started_at
      FROM w7_billing_subscriptions_v2 v2
      WHERE v2.org_id = billing_subscriptions.org_id
        AND v2.dodo_subscription_id = billing_subscriptions.dodo_subscription_id
      LIMIT 1
    )
  ),
  next_retry_at = COALESCE(
    next_retry_at,
    (
      SELECT v2.next_retry_at
      FROM w7_billing_subscriptions_v2 v2
      WHERE v2.org_id = billing_subscriptions.org_id
        AND v2.dodo_subscription_id = billing_subscriptions.dodo_subscription_id
      LIMIT 1
    )
  ),
  dunning_attempt = COALESCE(
    (
      SELECT MAX(billing_subscriptions.dunning_attempt, v2.dunning_attempt)
      FROM w7_billing_subscriptions_v2 v2
      WHERE v2.org_id = billing_subscriptions.org_id
        AND v2.dodo_subscription_id = billing_subscriptions.dodo_subscription_id
      LIMIT 1
    ),
    dunning_attempt
  )
WHERE EXISTS (
  SELECT 1
  FROM w7_billing_subscriptions_v2 v2
  WHERE v2.org_id = billing_subscriptions.org_id
    AND v2.dodo_subscription_id = billing_subscriptions.dodo_subscription_id
);

-- Safe 1-time backfill from w7_billing_subscriptions_v2 -> billing_subscriptions for orgs without a v1 row.
-- Pristine free rows (no provider id, no trial/paid history) are skipped so trial eligibility is preserved.
INSERT OR IGNORE INTO billing_subscriptions (
  dodo_subscription_id,
  user_id,
  org_id,
  plan_code,
  provider_status,
  entitlement_status,
  current_period_end,
  created_at,
  updated_at,
  seats,
  product_id,
  dodo_customer_id,
  last_event_at,
  grace_until,
  cancel_at_period_end,
  status,
  plan_tier,
  billing_interval,
  seat_quantity,
  current_period_start,
  trial_ends_at,
  trial_used_at,
  first_paid_at,
  dunning_attempt,
  next_retry_at,
  refund_status
)
SELECT
  CASE
    WHEN v2.dodo_subscription_id IS NOT NULL AND length(trim(v2.dodo_subscription_id)) > 0
      THEN trim(v2.dodo_subscription_id)
    ELSE 'legacy_v2:' || v2.org_id
  END,
  o.created_by_user_id,
  v2.org_id,
  CASE
    WHEN v2.plan_code = 'free' THEN 'free'
    WHEN v2.plan_code = 'pro' AND v2.billing_interval = 'yearly' THEN 'pro_yearly'
    WHEN v2.plan_code = 'pro' THEN 'pro_monthly'
    WHEN v2.billing_interval = 'yearly' THEN 'team_yearly'
    ELSE 'team_monthly'
  END,
  v2.status,
  CASE
    WHEN v2.status IN ('active', 'trialing') THEN 'active'
    WHEN v2.status IN ('past_due', 'dunning') THEN 'grace'
    ELSE 'revoked'
  END,
  v2.current_period_end,
  COALESCE(v2.trial_started_at, v2.paid_started_at, v2.current_period_start, v2.updated_at),
  v2.updated_at,
  CASE WHEN v2.seat_quantity >= 1 THEN v2.seat_quantity ELSE 1 END,
  NULL,
  bc.dodo_customer_id,
  v2.updated_at,
  CASE
    WHEN v2.status IN ('past_due', 'dunning') THEN COALESCE(
      v2.next_retry_at,
      CASE
        WHEN v2.current_period_end IS NOT NULL
          AND strftime('%Y-%m-%dT%H:%M:%fZ', v2.current_period_end, '+7 days') IS NOT NULL
          THEN strftime('%Y-%m-%dT%H:%M:%fZ', v2.current_period_end, '+7 days')
        ELSE NULL
      END
    )
    ELSE NULL
  END,
  CASE WHEN v2.cancel_at_period_end = 1 THEN 1 ELSE 0 END,
  CASE
    WHEN v2.status = 'cancelled' THEN 'canceled'
    WHEN v2.status = 'dunning' THEN 'past_due'
    ELSE v2.status
  END,
  v2.plan_code,
  v2.billing_interval,
  CASE WHEN v2.seat_quantity >= 1 THEN v2.seat_quantity ELSE 1 END,
  v2.current_period_start,
  v2.trial_ends_at,
  v2.trial_started_at,
  v2.paid_started_at,
  CASE WHEN v2.dunning_attempt >= 0 THEN v2.dunning_attempt ELSE 0 END,
  v2.next_retry_at,
  CASE WHEN v2.status = 'refunded' THEN 'succeeded' ELSE 'none' END
FROM w7_billing_subscriptions_v2 v2
JOIN organizations o ON o.id = v2.org_id
LEFT JOIN billing_customers bc ON bc.user_id = o.created_by_user_id
WHERE NOT EXISTS (
  SELECT 1 FROM billing_subscriptions bs WHERE bs.org_id = v2.org_id
)
AND (
  (v2.dodo_subscription_id IS NOT NULL AND length(trim(v2.dodo_subscription_id)) > 0)
  OR v2.status != 'free'
  OR v2.plan_code != 'free'
  OR v2.trial_started_at IS NOT NULL
  OR v2.paid_started_at IS NOT NULL
)
AND EXISTS (
  SELECT 1
  FROM billing_plans bp
  WHERE bp.code = CASE
    WHEN v2.plan_code = 'free' THEN 'free'
    WHEN v2.plan_code = 'pro' AND v2.billing_interval = 'yearly' THEN 'pro_yearly'
    WHEN v2.plan_code = 'pro' THEN 'pro_monthly'
    WHEN v2.billing_interval = 'yearly' THEN 'team_yearly'
    ELSE 'team_monthly'
  END
);

CREATE INDEX IF NOT EXISTS idx_billing_subs_status_trial
  ON billing_subscriptions(status, trial_ends_at);
CREATE INDEX IF NOT EXISTS idx_billing_subs_status_grace
  ON billing_subscriptions(status, grace_until);
CREATE INDEX IF NOT EXISTS idx_billing_subs_cancel_pending
  ON billing_subscriptions(dodo_cancel_pending);

-- Backfill trial_used_at on pre-existing v1-only billing_subscriptions rows that had a trial (BE-L5).
UPDATE billing_subscriptions
SET trial_used_at = COALESCE(trial_used_at, created_at, updated_at)
WHERE trial_used_at IS NULL
  AND (lower(provider_status) = 'trialing' OR trial_ends_at IS NOT NULL);

-- 2. organizations: anti-trial-abuse, referral attribution, and org deletion retry tracking.
ALTER TABLE organizations ADD COLUMN trial_used_at TEXT;
ALTER TABLE organizations ADD COLUMN referred_by_code TEXT;
ALTER TABLE organizations ADD COLUMN deletion_status TEXT;

UPDATE organizations
SET trial_used_at = (
  SELECT v2.trial_started_at
  FROM w7_billing_subscriptions_v2 v2
  WHERE v2.org_id = organizations.id
    AND v2.trial_started_at IS NOT NULL
  LIMIT 1
)
WHERE trial_used_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM w7_billing_subscriptions_v2 v2
    WHERE v2.org_id = organizations.id
      AND v2.trial_started_at IS NOT NULL
  );

UPDATE organizations
SET trial_used_at = (
  SELECT MIN(COALESCE(bs.trial_used_at, bs.created_at, bs.updated_at))
  FROM billing_subscriptions bs
  WHERE bs.org_id = organizations.id
    AND (lower(bs.provider_status) = 'trialing' OR bs.trial_ends_at IS NOT NULL)
)
WHERE trial_used_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM billing_subscriptions bs
    WHERE bs.org_id = organizations.id
      AND (lower(bs.provider_status) = 'trialing' OR bs.trial_ends_at IS NOT NULL)
  );

-- 3. human_users: anti-trial-abuse and latest accepted legal versions.
ALTER TABLE human_users ADD COLUMN trial_used_at TEXT;
ALTER TABLE human_users ADD COLUMN terms_version TEXT;
ALTER TABLE human_users ADD COLUMN privacy_version TEXT;
ALTER TABLE human_users ADD COLUMN consented_at TEXT;

UPDATE human_users
SET trial_used_at = (
  SELECT MIN(v2.trial_started_at)
  FROM w7_billing_subscriptions_v2 v2
  JOIN organizations o ON o.id = v2.org_id
  WHERE o.created_by_user_id = human_users.id
    AND v2.trial_started_at IS NOT NULL
)
WHERE trial_used_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM w7_billing_subscriptions_v2 v2
    JOIN organizations o ON o.id = v2.org_id
    WHERE o.created_by_user_id = human_users.id
      AND v2.trial_started_at IS NOT NULL
  );

UPDATE human_users
SET trial_used_at = (
  SELECT MIN(COALESCE(bs.trial_used_at, bs.created_at, bs.updated_at))
  FROM billing_subscriptions bs
  LEFT JOIN organizations o ON o.id = bs.org_id
  WHERE (bs.user_id = human_users.id OR o.created_by_user_id = human_users.id)
    AND (lower(bs.provider_status) = 'trialing' OR bs.trial_ends_at IS NOT NULL)
)
WHERE trial_used_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM billing_subscriptions bs
    LEFT JOIN organizations o ON o.id = bs.org_id
    WHERE (bs.user_id = human_users.id OR o.created_by_user_id = human_users.id)
      AND (lower(bs.provider_status) = 'trialing' OR bs.trial_ends_at IS NOT NULL)
  );

-- 4. user_legal_consents: immutable acceptance log per user/org.
CREATE TABLE IF NOT EXISTS user_legal_consents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  org_id TEXT,
  terms_version TEXT NOT NULL,
  privacy_version TEXT NOT NULL,
  source TEXT NOT NULL,
  ip_hash TEXT,
  accepted_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_user_legal_consents_user
  ON user_legal_consents(user_id, accepted_at);
CREATE INDEX IF NOT EXISTS idx_user_legal_consents_org
  ON user_legal_consents(org_id);

-- 5. w7_billing_invoices: rebuild (following 0115 pattern; zero inbound FKs/triggers/views) to add the
--    9 missing Dodo payment/tax/refund/dispute columns (currency and refunded_cents already exist) and
--    widen the status CHECK constraint for payment.processing / payment.failed / canceled / disputed.
CREATE TABLE w7_billing_invoices_v12_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  dodo_invoice_id TEXT UNIQUE,
  plan_code TEXT NOT NULL,
  billing_interval TEXT NOT NULL CHECK (billing_interval IN ('monthly', 'yearly')),
  seat_quantity INTEGER NOT NULL CHECK (seat_quantity >= 1),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (length(currency) = 3 AND currency = upper(currency)),
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'processing', 'trialing', 'paid', 'failed', 'payment_failed',
    'dunning', 'refunded', 'partially_refunded', 'cancelled', 'canceled', 'disputed'
  )),
  reason TEXT NOT NULL DEFAULT 'subscription',
  trial_ends_at TEXT,
  refundable_until TEXT,
  refunded_cents INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  dodo_payment_id TEXT,
  subtotal_cents INTEGER,
  tax_cents INTEGER,
  total_cents INTEGER,
  receipt_url TEXT,
  invoice_pdf_url TEXT,
  line_items_json TEXT,
  refund_status TEXT NOT NULL DEFAULT 'none',
  dispute_status TEXT NOT NULL DEFAULT 'none'
);

INSERT INTO w7_billing_invoices_v12_new (
  id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity,
  amount_cents, currency, status, reason, trial_ends_at, refundable_until,
  refunded_cents, created_at, updated_at, refund_status, dispute_status
)
SELECT
  id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity,
  amount_cents, currency, status, reason, trial_ends_at, refundable_until,
  refunded_cents, created_at, updated_at,
  CASE
    WHEN status = 'refunded' THEN 'succeeded'
    WHEN refunded_cents > 0 THEN 'partial'
    ELSE 'none'
  END,
  'none'
FROM w7_billing_invoices;

DROP TABLE w7_billing_invoices;
ALTER TABLE w7_billing_invoices_v12_new RENAME TO w7_billing_invoices;

CREATE INDEX IF NOT EXISTS idx_w7_invoices_org
  ON w7_billing_invoices(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_w7_invoices_status
  ON w7_billing_invoices(org_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_w7_inv_dodo_payment
  ON w7_billing_invoices(dodo_payment_id) WHERE dodo_payment_id IS NOT NULL;

-- 6. w8_system_email_outbox & w8_email_idempotency: rebuild outbox (following 0115 pattern; zero inbound
--    FKs/triggers/views) to add claimed_at, widen delivery_mode (the table's delivery state column; allows
--    'pending' and transactional transport states) and template_code CHECK constraints, and replace the
--    global UNIQUE(idempotency_key) with org-scoped UNIQUE(org_id, idempotency_key).
CREATE TABLE w8_system_email_outbox_v12_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  template_code TEXT NOT NULL CHECK (template_code IN (
    'welcome', 'trial_expiring', 'trial_expired', 'invoice', 'invoice_receipt',
    'payment_failed_dunning', 'member_invite', 'budget_alert',
    'org_deletion_scheduled', 'org_deleted'
  )),
  locale TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'vi', 'ja')),
  recipient_hash TEXT NOT NULL,
  delivery_mode TEXT NOT NULL DEFAULT 'dry_run' CHECK (delivery_mode IN (
    'pending', 'dry_run', 'sent', 'cloudflare', 'cloudflare_sent',
    'resend', 'resend_sent', 'webhook_dispatched', 'disabled_off', 'failed'
  )),
  provider_name TEXT NOT NULL,
  from_domain TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  body_html TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  error_code TEXT,
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  UNIQUE (org_id, idempotency_key)
);

INSERT INTO w8_system_email_outbox_v12_new (
  id, org_id, template_code, locale, recipient_hash, delivery_mode,
  provider_name, from_domain, subject, body_text, body_html,
  idempotency_key, error_code, created_at, claimed_at
)
SELECT
  id, org_id, template_code, locale, recipient_hash, delivery_mode,
  provider_name, from_domain, subject, body_text, body_html,
  idempotency_key, error_code, created_at, NULL
FROM w8_system_email_outbox;

DROP TABLE w8_system_email_outbox;
ALTER TABLE w8_system_email_outbox_v12_new RENAME TO w8_system_email_outbox;

CREATE INDEX IF NOT EXISTS idx_w8_email_outbox_org
  ON w8_system_email_outbox(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_w8_email_outbox_mode_claimed
  ON w8_system_email_outbox(delivery_mode, claimed_at);

CREATE TABLE IF NOT EXISTS w8_email_idempotency (
  org_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  outbox_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (org_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_w8_email_idempotency_outbox
  ON w8_email_idempotency(outbox_id);

INSERT OR IGNORE INTO w8_email_idempotency (org_id, idempotency_key, outbox_id, created_at)
SELECT org_id, idempotency_key, id, created_at
FROM w8_system_email_outbox
WHERE org_id IS NOT NULL
  AND idempotency_key IS NOT NULL
  AND length(trim(idempotency_key)) > 0;

-- 7. w7_enterprise_leads: encrypted contact email (KMS enc:v2), contact name, and lead status.
ALTER TABLE w7_enterprise_leads ADD COLUMN contact_email_enc TEXT;
ALTER TABLE w7_enterprise_leads ADD COLUMN contact_name TEXT;
ALTER TABLE w7_enterprise_leads ADD COLUMN status TEXT NOT NULL DEFAULT 'new';

-- 8. human_cookie_sessions & human_sessions: session family_id for revoking sibling sessions on logout.
ALTER TABLE human_cookie_sessions ADD COLUMN family_id TEXT;
CREATE INDEX IF NOT EXISTS idx_human_cookie_sessions_family
  ON human_cookie_sessions(family_id);

ALTER TABLE human_sessions ADD COLUMN family_id TEXT;
CREATE INDEX IF NOT EXISTS idx_human_sessions_family
  ON human_sessions(family_id);

-- ---------------------------------------------------------------------------
-- 9. Sync billing_plans rows to canonical packages/domain/src/plans.ts (T013)
--    without modifying immutable migration 0028_billing_plans.sql.
-- ---------------------------------------------------------------------------
UPDATE billing_plans
SET limits_json = '{"workspaces":1,"rooms":3,"rooms_per_seat":false,"agents":3,"agents_per_seat":false,"repos":1,"history_days":14,"tool_calls":1000,"tool_calls_period":"month","tool_calls_per_seat":false,"storage_bytes":104857600,"storage_bytes_per_seat":false,"byok_runs_per_month":300,"byok_runs_per_seat":false,"starter_agent_turns_per_month":30,"starter_agent_turns_per_seat":false,"email_to_room_addresses":1,"email_to_room_addresses_per_seat":false,"packs":2,"integrations":2,"features":["room_memory"]}',
    min_seats = 1,
    max_seats = 1,
    trial_days = 0,
    updated_at = '2026-12-17T00:00:00.000Z'
WHERE code = 'free';

UPDATE billing_plans
SET limits_json = '{"workspaces":3,"rooms":10,"rooms_per_seat":false,"agents":10,"agents_per_seat":false,"repos":5,"history_days":90,"tool_calls":25000,"tool_calls_period":"month","tool_calls_per_seat":false,"storage_bytes":5368709120,"storage_bytes_per_seat":false,"byok_runs_per_month":5000,"byok_runs_per_seat":false,"starter_agent_turns_per_month":100,"starter_agent_turns_per_seat":false,"email_to_room_addresses":5,"email_to_room_addresses_per_seat":false,"packs":4,"integrations":10,"features":["approve_merge","room_memory"]}',
    min_seats = 1,
    max_seats = 1,
    trial_days = 14,
    updated_at = '2026-12-17T00:00:00.000Z'
WHERE code IN ('pro_monthly', 'pro_yearly');

UPDATE billing_plans
SET limits_json = '{"workspaces":10,"rooms":50,"rooms_per_seat":true,"agents":25,"agents_per_seat":true,"repos":null,"history_days":365,"tool_calls":100000,"tool_calls_period":"month","tool_calls_per_seat":true,"storage_bytes":26843545600,"storage_bytes_per_seat":true,"byok_runs_per_month":25000,"byok_runs_per_seat":true,"starter_agent_turns_per_month":200,"starter_agent_turns_per_seat":true,"email_to_room_addresses":25,"email_to_room_addresses_per_seat":true,"packs":null,"integrations":null,"features":["approve_merge","room_memory","roles","audit_log"]}',
    min_seats = 2,
    max_seats = 200,
    trial_days = 14,
    updated_at = '2026-12-17T00:00:00.000Z'
WHERE code IN ('team_monthly', 'team_yearly');
