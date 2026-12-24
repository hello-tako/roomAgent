-- Privacy/auth recovery state. Forward-only; register its SHA-256 in the migration manifest.
-- A pending OAuth login is claimed before any session, identity, invite, or organization side effect.
ALTER TABLE oauth_pending_logins ADD COLUMN claimed_at TEXT;
ALTER TABLE oauth_pending_logins ADD COLUMN claim_id TEXT;
CREATE INDEX oauth_pending_logins_claim ON oauth_pending_logins(consumed_at, claimed_at, expires_at);
