-- Billing and social sign-in contract. This migration creates no provider products or secrets.
CREATE TABLE oauth_login_states (
  state_digest TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('google','github')),
  redirect_uri TEXT NOT NULL,
  verifier_digest TEXT NOT NULL,
  return_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX oauth_login_states_expiry ON oauth_login_states(expires_at);

CREATE TABLE oauth_identities (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('google','github')),
  provider_subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES human_users(id),
  email TEXT,
  profile_name TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL,
  UNIQUE(provider, provider_subject),
  UNIQUE(provider, user_id)
);
CREATE INDEX oauth_identities_user ON oauth_identities(user_id);

CREATE TABLE billing_plans (
  code TEXT PRIMARY KEY,
  dodo_product_id TEXT NOT NULL UNIQUE,
  entitlement_code TEXT NOT NULL UNIQUE,
  limits_json TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE billing_customers (
  user_id TEXT PRIMARY KEY REFERENCES human_users(id),
  dodo_customer_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE billing_subscriptions (
  dodo_subscription_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES human_users(id),
  org_id TEXT REFERENCES organizations(id),
  plan_code TEXT NOT NULL REFERENCES billing_plans(code),
  provider_status TEXT NOT NULL,
  entitlement_status TEXT NOT NULL CHECK (entitlement_status IN ('active','grace','revoked')),
  current_period_end TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX billing_subscriptions_user ON billing_subscriptions(user_id, entitlement_status);

CREATE TABLE billing_webhook_events (
  dodo_event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('received','processed','failed')),
  error_code TEXT
);
