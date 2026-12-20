-- Rollback: Restore from a pre-0132 D1 Time Travel bookmark (recommended). Logical reverse: DROP INDEX IF EXISTS idx_v11_pending_msgs_lookup; DROP INDEX IF EXISTS idx_v11_pair_claims_lookup; DROP INDEX IF EXISTS idx_v11_room_invites_lookup; DROP INDEX IF EXISTS idx_gateway_tokens_org_room; DROP TABLE IF EXISTS v11_pending_agent_messages; DROP TABLE IF EXISTS v11_pair_claims; DROP TABLE IF EXISTS v11_room_invites;
-- Rollback notes:
--   SQLite/D1 migrations are forward-only; no BEGIN/COMMIT or PRAGMA foreign_keys statements are used here.
--   To revert on a disposable database without Time Travel:
--   1. Run the DROP INDEX / DROP TABLE statements on the Rollback line above.
--   2. Drop the columns added via ALTER TABLE (SQLite >= 3.35) or rebuild each table:
--      - employees: agent_kind, client_kind, template_id, avatar_key, owner_user_id,
--        is_guest, moderation_mode, verified_email, description, system_prompt
--      - gateway_tokens: room_id (after dropping idx_gateway_tokens_org_room)
--
-- M2 (0132): Agent metadata and moderation columns on employees, optional room_id scope on
-- gateway_tokens, and knock/pair invite, claim, and pending-agent-message tables.

-- 1. employees: agent classification, ownership, moderation, and profile metadata.
ALTER TABLE employees ADD COLUMN agent_kind TEXT NOT NULL DEFAULT 'custom'
  CHECK (agent_kind IN ('personal', 'coding', 'byok', 'starter', 'bridge', 'custom'));
ALTER TABLE employees ADD COLUMN client_kind TEXT;
ALTER TABLE employees ADD COLUMN template_id TEXT;
ALTER TABLE employees ADD COLUMN avatar_key TEXT;
ALTER TABLE employees ADD COLUMN owner_user_id TEXT;
ALTER TABLE employees ADD COLUMN is_guest INTEGER NOT NULL DEFAULT 0
  CHECK (is_guest IN (0, 1));
ALTER TABLE employees ADD COLUMN moderation_mode TEXT NOT NULL DEFAULT 'auto'
  CHECK (moderation_mode IN ('auto', 'approve_before_post', 'read_only'));
ALTER TABLE employees ADD COLUMN verified_email TEXT;
ALTER TABLE employees ADD COLUMN description TEXT;
ALTER TABLE employees ADD COLUMN system_prompt TEXT;

-- 2. gateway_tokens: nullable room_id for legacy org tokens; populated on new room/pairing tokens.
ALTER TABLE gateway_tokens ADD COLUMN room_id TEXT;
CREATE INDEX IF NOT EXISTS idx_gateway_tokens_org_room
  ON gateway_tokens(org_id, room_id);

-- 3. v11_room_invites: knock/pair invite codes scoped to an org room.
CREATE TABLE IF NOT EXISTS v11_room_invites (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  created_by_user_id TEXT NOT NULL,
  default_moderation_mode TEXT NOT NULL DEFAULT 'approve_before_post'
    CHECK (default_moderation_mode IN ('auto', 'approve_before_post', 'read_only')),
  suggested_template TEXT,
  max_uses INTEGER NOT NULL DEFAULT 1
    CHECK (max_uses >= 1 AND max_uses <= 100),
  use_count INTEGER NOT NULL DEFAULT 0
    CHECK (use_count >= 0),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v11_room_invites_lookup
  ON v11_room_invites(org_id, room_id, expires_at);

-- 4. v11_pair_claims: PKCE-bound pairing requests awaiting human approval and token pickup.
CREATE TABLE IF NOT EXISTS v11_pair_claims (
  id TEXT PRIMARY KEY,
  invite_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  agent_kind TEXT NOT NULL,
  client_kind TEXT,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  code_challenge TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'claimed', 'expired')),
  approved_by_user_id TEXT,
  approved_moderation_mode TEXT
    CHECK (
      approved_moderation_mode IS NULL
      OR approved_moderation_mode IN ('auto', 'approve_before_post', 'read_only')
    ),
  approved_employee_id TEXT,
  issued_token_enc TEXT,
  issued_at TEXT,
  claimed_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v11_pair_claims_lookup
  ON v11_pair_claims(org_id, room_id, status, expires_at);

-- 5. v11_pending_agent_messages: moderation queue for approve_before_post agents.
CREATE TABLE IF NOT EXISTS v11_pending_agent_messages (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  body TEXT NOT NULL,
  thread_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by_user_id TEXT,
  reviewed_at TEXT,
  published_seq INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v11_pending_msgs_lookup
  ON v11_pending_agent_messages(org_id, room_id, status, created_at);
