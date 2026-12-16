-- Rollback: DROP TABLE IF EXISTS v9_taint_approval_redemptions; DROP TABLE IF EXISTS v9_agent_egress_policies; DROP INDEX IF EXISTS idx_v9_context_taint_room_status; DROP TABLE IF EXISTS v9_context_taint_marks; DROP INDEX IF EXISTS idx_v9_mcp_tool_pins_org_room; DROP TABLE IF EXISTS v9_mcp_tool_pins; DROP INDEX IF EXISTS idx_v9_webauthn_receipts_lookup; DROP TABLE IF EXISTS v9_webauthn_stepup_receipts; DROP INDEX IF EXISTS idx_v9_webauthn_challenges_org_user_status; DROP TABLE IF EXISTS v9_webauthn_challenges; DROP TABLE IF EXISTS v9_webauthn_stepup_policies; DROP INDEX IF EXISTS idx_v9_webauthn_credentials_org_user; DROP TABLE IF EXISTS v9_webauthn_credentials;
-- Wave N3 (0119): FIDO2/WebAuthn Hardware-Backed Transaction Step-Up (RFC 9470)
-- and 4-Layer Zero-Trust Multi-Agent Firewall (ETDI Tool-Schema Pinning, Context Taint Guard, Per-Agent Egress Policy).

CREATE TABLE IF NOT EXISTS v9_webauthn_credentials (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  user_id TEXT NOT NULL REFERENCES human_users(id),
  credential_id_b64url TEXT NOT NULL,
  public_key_spki_b64 TEXT NOT NULL,
  alg INTEGER NOT NULL DEFAULT -7 CHECK (alg IN (-7, -8)),
  sign_count INTEGER NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  transports_json TEXT NOT NULL DEFAULT '[]',
  label TEXT NOT NULL DEFAULT 'Passkey',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  UNIQUE (org_id, credential_id_b64url)
);

CREATE INDEX IF NOT EXISTS idx_v9_webauthn_credentials_org_user
  ON v9_webauthn_credentials (org_id, user_id, status);

CREATE TABLE IF NOT EXISTS v9_webauthn_stepup_policies (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id),
  require_for_merge INTEGER NOT NULL DEFAULT 0 CHECK (require_for_merge IN (0, 1)),
  require_for_risky_approval INTEGER NOT NULL DEFAULT 0 CHECK (require_for_risky_approval IN (0, 1)),
  require_for_critical_spend_cents INTEGER NOT NULL DEFAULT 5000 CHECK (require_for_critical_spend_cents >= 0),
  rp_id TEXT,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS v9_webauthn_challenges (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  user_id TEXT NOT NULL REFERENCES human_users(id),
  ceremony TEXT NOT NULL CHECK (ceremony IN ('registration', 'step_up')),
  challenge_b64url TEXT NOT NULL UNIQUE,
  rp_id TEXT NOT NULL,
  action_scope TEXT,
  target_id TEXT,
  tx_digest_sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'consumed', 'expired')),
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_webauthn_challenges_org_user_status
  ON v9_webauthn_challenges (org_id, user_id, status, expires_at);

CREATE TABLE IF NOT EXISTS v9_webauthn_stepup_receipts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  user_id TEXT NOT NULL REFERENCES human_users(id),
  credential_id TEXT NOT NULL REFERENCES v9_webauthn_credentials(id),
  challenge_id TEXT NOT NULL UNIQUE REFERENCES v9_webauthn_challenges(id),
  action_scope TEXT NOT NULL,
  target_id TEXT NOT NULL,
  tx_digest_sha256 TEXT NOT NULL,
  receipt_token_sha256 TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'redeemed', 'expired')),
  expires_at TEXT NOT NULL,
  redeemed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_webauthn_receipts_lookup
  ON v9_webauthn_stepup_receipts (org_id, user_id, action_scope, target_id, status);

CREATE TABLE IF NOT EXISTS v9_mcp_tool_pins (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT REFERENCES rooms(id),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('remote_mcp', 'tool_connector')),
  source_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  schema_jcs_sha256 TEXT NOT NULL,
  publisher_ed25519_pub_b64 TEXT,
  publisher_sig_b64 TEXT,
  pinned_schema_json TEXT NOT NULL,
  pinned_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'drift_blocked', 'revoked')),
  drift_detected_at TEXT,
  last_verified_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, source_kind, source_id, tool_name)
);

CREATE INDEX IF NOT EXISTS idx_v9_mcp_tool_pins_org_room
  ON v9_mcp_tool_pins (org_id, room_id, status);

CREATE TABLE IF NOT EXISTS v9_context_taint_marks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  employee_id TEXT REFERENCES employees(id),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('external_chat', 'inbound_webhook', 'untrusted_url', 'manual')),
  source_ref TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'untrusted' CHECK (severity IN ('untrusted', 'high_risk')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cleared_by_hitl', 'expired')),
  cleared_by_approval_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_context_taint_room_status
  ON v9_context_taint_marks (org_id, room_id, status, expires_at);

CREATE TABLE IF NOT EXISTS v9_taint_approval_redemptions (
  approval_id TEXT PRIMARY KEY REFERENCES risky_action_approvals(id),
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  redeemed_kind TEXT NOT NULL CHECK (redeemed_kind IN ('outbound_sync', 'taint_clear')),
  target_ref TEXT NOT NULL,
  redeemed_by TEXT NOT NULL,
  redeemed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS v9_agent_egress_policies (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  employee_id TEXT NOT NULL REFERENCES employees(id),
  mode TEXT NOT NULL DEFAULT 'allowlist' CHECK (mode IN ('allowlist', 'deny_all')),
  allowed_domains_json TEXT NOT NULL DEFAULT '[]',
  require_ip_pinning INTEGER NOT NULL DEFAULT 1 CHECK (require_ip_pinning IN (0, 1)),
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, employee_id)
);
