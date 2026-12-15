-- Rollback: DROP TABLE IF EXISTS human_cookie_sessions; DROP TABLE IF EXISTS human_totp_factors;
CREATE TABLE IF NOT EXISTS human_totp_factors (
  user_id TEXT PRIMARY KEY REFERENCES human_users(id),
  secret_enc TEXT NOT NULL,
  recovery_codes_hash_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'disabled')),
  verified_at TEXT,
  last_used_step INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS human_cookie_sessions (
  session_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  user_id TEXT NOT NULL REFERENCES human_users(id),
  csrf_token_hash TEXT NOT NULL,
  rotated_from_id TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
