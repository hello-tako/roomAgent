-- Wave 6: Multi-human workspace memberships (owner/admin/member/viewer) and hardened Email OTP.
-- Forward-only. Never rewrites 0001-0031.

CREATE TABLE organization_human_memberships (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  user_id TEXT NOT NULL REFERENCES human_users (id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'removed')),
  invited_by_user_id TEXT REFERENCES human_users (id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, user_id)
);

CREATE INDEX org_human_memberships_org_status
  ON organization_human_memberships (org_id, status);

CREATE INDEX org_human_memberships_user_status
  ON organization_human_memberships (user_id, status);

-- Backfill existing workspace owners as active 'owner' memberships.
INSERT OR IGNORE INTO organization_human_memberships (
  id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at
)
SELECT
  'hmem_' || substr(id, 5),
  id,
  created_by_user_id,
  'owner',
  'active',
  created_by_user_id,
  created_at,
  updated_at
FROM organizations;

-- Allow human sessions for both workspace owners and active human members.
DROP TRIGGER IF EXISTS human_session_owner;

CREATE TRIGGER human_session_member_guard
BEFORE INSERT ON human_sessions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'TENANT_MISMATCH')
  WHERE NOT EXISTS (
    SELECT 1 FROM organizations
    WHERE id = NEW.org_id AND created_by_user_id = NEW.user_id AND status = 'active'
  )
  AND NOT EXISTS (
    SELECT 1 FROM organization_human_memberships m
    JOIN organizations o ON o.id = m.org_id
    WHERE m.org_id = NEW.org_id
      AND m.user_id = NEW.user_id
      AND m.status = 'active'
      AND o.status = 'active'
  );
END;

-- Verified email identities for Email OTP (never auto-merges unverified OAuth/Access accounts).
CREATE TABLE email_verified_identities (
  email TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES human_users (id),
  verified_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE INDEX email_verified_identities_user
  ON email_verified_identities (user_id);

-- Single-use HMAC-SHA256 Email OTP challenges with atomic attempt tracking.
CREATE TABLE email_otp_challenges (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hmac TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'login' CHECK (purpose IN ('login', 'invite_accept')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  ip_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);

CREATE INDEX email_otp_challenges_email_created
  ON email_otp_challenges (email, created_at);

CREATE INDEX email_otp_challenges_expires
  ON email_otp_challenges (expires_at);
