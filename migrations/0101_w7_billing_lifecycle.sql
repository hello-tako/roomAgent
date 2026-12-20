-- Rollback: DROP TABLE IF EXISTS w7_dodo_webhook_events; DROP TABLE IF EXISTS w7_billing_invoices; DROP TABLE IF EXISTS w7_billing_subscriptions_v2;
CREATE TABLE IF NOT EXISTS w7_billing_subscriptions_v2 (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id),
  dodo_subscription_id TEXT UNIQUE,
  plan_code TEXT NOT NULL DEFAULT 'free' CHECK (plan_code IN ('free', 'pro', 'team', 'business', 'enterprise')),
  billing_interval TEXT NOT NULL DEFAULT 'monthly' CHECK (billing_interval IN ('monthly', 'yearly')),
  seat_quantity INTEGER NOT NULL DEFAULT 1 CHECK (seat_quantity >= 1),
  status TEXT NOT NULL DEFAULT 'free' CHECK (status IN ('free', 'trialing', 'active', 'past_due', 'dunning', 'cancelled', 'refunded')),
  trial_started_at TEXT,
  trial_ends_at TEXT,
  paid_started_at TEXT,
  refundable_until TEXT,
  current_period_start TEXT,
  current_period_end TEXT,
  dunning_attempt INTEGER NOT NULL DEFAULT 0 CHECK (dunning_attempt >= 0),
  next_retry_at TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0 CHECK (cancel_at_period_end IN (0, 1)),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS w7_billing_invoices (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  dodo_invoice_id TEXT NOT NULL UNIQUE,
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

CREATE TABLE IF NOT EXISTS w7_dodo_webhook_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  event_type TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  processed_at TEXT NOT NULL
);
