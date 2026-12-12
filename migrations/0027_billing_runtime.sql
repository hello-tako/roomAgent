-- Runtime billing idempotency receipts. Provider products remain operator-seeded.
CREATE TABLE billing_checkout_requests (
  user_id TEXT NOT NULL REFERENCES human_users(id),
  org_id TEXT NOT NULL REFERENCES organizations(id),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 80),
  plan_code TEXT NOT NULL REFERENCES billing_plans(code),
  status TEXT NOT NULL CHECK (status IN ('pending','created','failed')),
  checkout_url TEXT,
  provider_checkout_id TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, idempotency_key)
);
CREATE INDEX billing_checkout_org ON billing_checkout_requests(org_id, created_at);
