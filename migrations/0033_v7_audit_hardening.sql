-- V7 Audit Hardening (forward-only; never modifies 0001-0032):
--   1. Restore (repo_full_name, pr_number) lookup index on artifact_github_state (H1/L10).
--   2. Track created_by_user_id on gateway_tokens and mcp_oauth_grants for member-removal/demotion revocation (M2).
--   3. Rolling hourly/daily Email OTP failure ledger (H3).
--   4. Invite-accept workspace invitations with hashed email/token (L4).

CREATE INDEX IF NOT EXISTS artifact_github_state_repo_pr_idx
  ON artifact_github_state (repo_full_name, pr_number);

ALTER TABLE gateway_tokens
  ADD COLUMN created_by_user_id TEXT REFERENCES human_users (id);

CREATE INDEX IF NOT EXISTS gateway_tokens_org_creator_idx
  ON gateway_tokens (org_id, created_by_user_id)
  WHERE revoked_at IS NULL;

ALTER TABLE mcp_oauth_grants
  ADD COLUMN created_by_user_id TEXT REFERENCES human_users (id);

CREATE TABLE IF NOT EXISTS email_otp_failures (
  id TEXT PRIMARY KEY,
  email_hash TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS email_otp_failures_email_time_idx
  ON email_otp_failures (email_hash, created_at);

CREATE INDEX IF NOT EXISTS email_otp_failures_ip_time_idx
  ON email_otp_failures (ip_hash, created_at);

CREATE TABLE IF NOT EXISTS organization_human_invites (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  email_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  invited_by_user_id TEXT NOT NULL REFERENCES human_users (id),
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  expires_at TEXT NOT NULL,
  accepted_by_user_id TEXT REFERENCES human_users (id),
  accepted_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS org_human_invites_org_status_idx
  ON organization_human_invites (org_id, status);

CREATE INDEX IF NOT EXISTS org_human_invites_email_status_idx
  ON organization_human_invites (email_hash, status);
