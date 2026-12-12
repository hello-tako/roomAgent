-- OAuth onboarding and explicit account linking. Forward-only.
-- 0026 made oauth_identity_id unique across all sessions, so a second sign-in with the same
-- identity failed. Sessions are per sign-in; keep a plain lookup index instead.
DROP INDEX IF EXISTS human_sessions_oauth_identity;
CREATE INDEX human_sessions_oauth_identity_lookup
  ON human_sessions (oauth_identity_id) WHERE oauth_identity_id IS NOT NULL;

-- Where the browser returns after the provider callback (validated against an allowlist).
ALTER TABLE oauth_login_states ADD COLUMN return_to TEXT;

-- Single-use pending sign-in created by the provider callback and consumed exactly once by
-- workspace selection, onboarding, or explicit linking. Only the token digest is stored.
CREATE TABLE oauth_pending_logins (
  token_digest TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('google','github')),
  provider_subject TEXT NOT NULL,
  email TEXT NOT NULL,
  profile_name TEXT,
  oauth_identity_id TEXT REFERENCES oauth_identities(id),
  user_id TEXT REFERENCES human_users(id),
  link_required INTEGER NOT NULL DEFAULT 0 CHECK (link_required IN (0,1)),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX oauth_pending_logins_expiry ON oauth_pending_logins(expires_at);
