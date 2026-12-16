-- Rollback: DROP TABLE IF EXISTS v9_admin_tenant_throttles; DROP INDEX IF EXISTS idx_v9_admin_break_glass_org_status; DROP TABLE IF EXISTS v9_admin_break_glass_sessions; DROP INDEX IF EXISTS idx_v9_audit_merkle_org_created; DROP TABLE IF EXISTS v9_audit_merkle_checkpoints; DROP INDEX IF EXISTS idx_v9_dpop_jti_expires; DROP TABLE IF EXISTS v9_dpop_jti_replays; DROP INDEX IF EXISTS idx_v9_ephemeral_task_tokens_lookup; DROP TABLE IF EXISTS v9_ephemeral_task_tokens;
-- Wave N4 (0123): RFC 9449 DPoP Sender-Constrained Tokens, 10-Min Ephemeral Task-Attenuated Tokens,
-- RFC 9162 Merkle Audit Transparency Checkpoints (Ed25519 + R2 WORM), and Platform Admin Control Plane v2.

CREATE TABLE IF NOT EXISTS v9_ephemeral_task_tokens (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  employee_id TEXT NOT NULL REFERENCES employees(id),
  issued_by_user_id TEXT NOT NULL REFERENCES human_users(id),
  token_sha256 TEXT NOT NULL UNIQUE,
  dpop_jkt TEXT NOT NULL,
  attenuated_scopes_json TEXT NOT NULL,
  lease_globs_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_v9_ephemeral_task_tokens_lookup
  ON v9_ephemeral_task_tokens (org_id, employee_id, status, expires_at);

CREATE TABLE IF NOT EXISTS v9_dpop_jti_replays (
  jti_hash TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_dpop_jti_expires
  ON v9_dpop_jti_replays (expires_at);

CREATE TABLE IF NOT EXISTS v9_audit_merkle_checkpoints (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  tree_size INTEGER NOT NULL CHECK (tree_size >= 1),
  last_seq INTEGER NOT NULL CHECK (last_seq >= 1),
  root_hash_hex TEXT NOT NULL,
  ed25519_pub_b64 TEXT NOT NULL,
  sth_sig_b64 TEXT NOT NULL,
  r2_worm_key TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, tree_size)
);

CREATE INDEX IF NOT EXISTS idx_v9_audit_merkle_org_created
  ON v9_audit_merkle_checkpoints (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS v9_admin_break_glass_sessions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  reason TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('metadata_inspect', 'dlq_payload_inspect', 'emergency_unlock')),
  requested_by_admin TEXT NOT NULL,
  countersigned_by_admin TEXT,
  status TEXT NOT NULL DEFAULT 'pending_countersign' CHECK (status IN ('pending_countersign', 'active', 'expired', 'revoked')),
  customer_audit_receipt_id TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  activated_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_v9_admin_break_glass_org_status
  ON v9_admin_break_glass_sessions (org_id, status, expires_at);

CREATE TABLE IF NOT EXISTS v9_admin_tenant_throttles (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id),
  max_rpm INTEGER NOT NULL CHECK (max_rpm >= 1 AND max_rpm <= 100000),
  reason TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  throttled_by_admin TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
