-- Kumiro billing model v1 (owner-approved 2026-12-12). Forward-only.
-- Provider product ids are NOT stored here: the Worker maps plan codes to Dodo products
-- through DODO_PRODUCT_<CODE> environment variables. dodo_product_id keeps a non-secret
-- placeholder only because 0025 declared it NOT NULL UNIQUE.
ALTER TABLE billing_plans ADD COLUMN tier TEXT NOT NULL DEFAULT 'free'
  CHECK (tier IN ('free','pro','team'));
ALTER TABLE billing_plans ADD COLUMN billing_interval TEXT NOT NULL DEFAULT 'none'
  CHECK (billing_interval IN ('none','month','year'));
ALTER TABLE billing_plans ADD COLUMN seat_based INTEGER NOT NULL DEFAULT 0
  CHECK (seat_based IN (0,1));
ALTER TABLE billing_plans ADD COLUMN min_seats INTEGER NOT NULL DEFAULT 1;
ALTER TABLE billing_plans ADD COLUMN max_seats INTEGER NOT NULL DEFAULT 1;
ALTER TABLE billing_plans ADD COLUMN price_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE billing_plans ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD';
ALTER TABLE billing_plans ADD COLUMN trial_days INTEGER NOT NULL DEFAULT 0;

INSERT INTO billing_plans
  (code, dodo_product_id, entitlement_code, limits_json, active, created_at, updated_at,
   tier, billing_interval, seat_based, min_seats, max_seats, price_cents, currency, trial_days)
VALUES
  ('free', 'env:free', 'free',
   '{"workspaces":1,"rooms":2,"agents":3,"agents_per_seat":false,"repos":1,"history_days":7,"tool_calls":1000,"tool_calls_period":"day","tool_calls_per_seat":false,"features":[]}',
   1, '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z', 'free', 'none', 0, 1, 1, 0, 'USD', 0),
  ('pro_monthly', 'env:pro_monthly', 'pro_monthly',
   '{"workspaces":1,"rooms":10,"agents":10,"agents_per_seat":false,"repos":5,"history_days":90,"tool_calls":30000,"tool_calls_period":"month","tool_calls_per_seat":false,"features":["approve_merge","room_memory"]}',
   1, '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z', 'pro', 'month', 0, 1, 1, 800, 'USD', 14),
  ('pro_yearly', 'env:pro_yearly', 'pro_yearly',
   '{"workspaces":1,"rooms":10,"agents":10,"agents_per_seat":false,"repos":5,"history_days":90,"tool_calls":30000,"tool_calls_period":"month","tool_calls_per_seat":false,"features":["approve_merge","room_memory"]}',
   1, '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z', 'pro', 'year', 0, 1, 1, 8000, 'USD', 14),
  ('team_monthly', 'env:team_monthly', 'team_monthly',
   '{"workspaces":1,"rooms":null,"agents":25,"agents_per_seat":true,"repos":null,"history_days":365,"tool_calls":100000,"tool_calls_period":"month","tool_calls_per_seat":true,"features":["approve_merge","room_memory","roles","audit_log"]}',
   1, '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z', 'team', 'month', 1, 2, 100, 2000, 'USD', 14),
  ('team_yearly', 'env:team_yearly', 'team_yearly',
   '{"workspaces":1,"rooms":null,"agents":25,"agents_per_seat":true,"repos":null,"history_days":365,"tool_calls":100000,"tool_calls_period":"month","tool_calls_per_seat":true,"features":["approve_merge","room_memory","roles","audit_log"]}',
   1, '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z', 'team', 'year', 1, 2, 100, 20000, 'USD', 14)
ON CONFLICT(code) DO UPDATE SET
  dodo_product_id = excluded.dodo_product_id,
  entitlement_code = excluded.entitlement_code,
  limits_json = excluded.limits_json,
  active = excluded.active,
  updated_at = excluded.updated_at,
  tier = excluded.tier,
  billing_interval = excluded.billing_interval,
  seat_based = excluded.seat_based,
  min_seats = excluded.min_seats,
  max_seats = excluded.max_seats,
  price_cents = excluded.price_cents,
  currency = excluded.currency,
  trial_days = excluded.trial_days;

-- Subscription state the webhook owns. seats always comes from the provider payload quantity.
ALTER TABLE billing_subscriptions ADD COLUMN seats INTEGER NOT NULL DEFAULT 1 CHECK (seats >= 1);
ALTER TABLE billing_subscriptions ADD COLUMN product_id TEXT;
ALTER TABLE billing_subscriptions ADD COLUMN dodo_customer_id TEXT;
ALTER TABLE billing_subscriptions ADD COLUMN last_event_at TEXT;
ALTER TABLE billing_subscriptions ADD COLUMN grace_until TEXT;
ALTER TABLE billing_subscriptions ADD COLUMN cancel_at_period_end INTEGER NOT NULL DEFAULT 0
  CHECK (cancel_at_period_end IN (0,1));
CREATE INDEX billing_subscriptions_org ON billing_subscriptions(org_id, entitlement_status);

ALTER TABLE billing_checkout_requests ADD COLUMN seats INTEGER NOT NULL DEFAULT 1 CHECK (seats >= 1);

-- Metered usage (MCP tool calls) per workspace and period.
CREATE TABLE billing_usage (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  metric TEXT NOT NULL CHECK (metric IN ('tool_calls')),
  period_key TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, metric, period_key)
);
