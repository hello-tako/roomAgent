-- Rollback: DROP TABLE IF EXISTS v9_model_pricing_catalog; CREATE TABLE v9_model_pricing_catalog (model_id TEXT PRIMARY KEY, provider TEXT NOT NULL, tier TEXT NOT NULL CHECK (tier IN ('flagship', 'balanced', 'economy')), input_microcents_per_1m INTEGER NOT NULL CHECK (input_microcents_per_1m >= 0), output_microcents_per_1m INTEGER NOT NULL CHECK (output_microcents_per_1m >= 0), downgrade_model_id TEXT, updated_at TEXT NOT NULL);
-- Wave N5 Security Hardening (0126 / HIGH-01): Isolate v9_model_pricing_catalog overrides strictly per organization
-- with PRIMARY KEY (org_id, model_id) so one tenant can never poison or observe another tenant's model pricing.

DROP TABLE IF EXISTS v9_model_pricing_catalog;

CREATE TABLE IF NOT EXISTS v9_model_pricing_catalog (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  model_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('flagship', 'balanced', 'economy')),
  input_microcents_per_1m INTEGER NOT NULL CHECK (input_microcents_per_1m >= 0),
  output_microcents_per_1m INTEGER NOT NULL CHECK (output_microcents_per_1m >= 0),
  downgrade_model_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, model_id)
);
