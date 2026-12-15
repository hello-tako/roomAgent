-- Rollback: DROP TABLE IF EXISTS w7_enterprise_leads; DROP TABLE IF EXISTS w7_scim_tokens; DROP TABLE IF EXISTS w7_sso_configs;
CREATE TABLE IF NOT EXISTS w7_sso_configs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL UNIQUE REFERENCES organizations(id),
  protocol TEXT NOT NULL CHECK (protocol IN ('oidc', 'saml')),
  issuer TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  domain_allowlist_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS w7_scim_tokens (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS w7_enterprise_leads (
  id TEXT PRIMARY KEY,
  org_id TEXT REFERENCES organizations(id),
  contact_email_hash TEXT NOT NULL,
  company_name TEXT NOT NULL,
  requested_seats INTEGER NOT NULL CHECK (requested_seats >= 1),
  region_preference TEXT NOT NULL DEFAULT 'auto',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
