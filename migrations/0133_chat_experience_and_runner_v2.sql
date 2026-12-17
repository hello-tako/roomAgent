-- Rollback: Restore from a pre-0133 D1 Time Travel bookmark (recommended). Logical reverse: DROP INDEX IF EXISTS idx_task_comments_lookup; DROP INDEX IF EXISTS idx_room_human_read_receipts_user; DROP INDEX IF EXISTS idx_room_msg_reactions_lookup; DROP TABLE IF EXISTS task_comments; DROP TABLE IF EXISTS room_message_search_index; DROP TABLE IF EXISTS room_human_read_receipts; DROP TABLE IF EXISTS room_message_reactions;
-- Rollback notes:
--   SQLite/D1 migrations are forward-only; no BEGIN/COMMIT or PRAGMA foreign_keys statements are used here.
--   To revert on a disposable database without Time Travel:
--   1. Run the DROP INDEX / DROP TABLE statements on the Rollback line above.
--   2. Drop the 6 columns added via ALTER TABLE (SQLite >= 3.35) or rebuild hosted_agent_runners
--      (preserving the pre-existing monthly_budget_cents column and room_summary_runners view):
--      - hosted_agent_runners: provider_preset, custom_headers_enc, tools_enabled,
--        allowed_tools_json, use_max_completion_tokens, send_stream_options
--   FTS5 recovery / restore rebuild command (after sanitizing shadow tables via scripts/backup-d1-fts5.mjs):
--      INSERT INTO room_message_search_index(room_message_search_index) VALUES('rebuild');
--
-- M2 (0133): Chat experience tables (message reactions, human read receipts, standalone FTS5 trigram
-- message search index, task comments) and hosted_agent_runners v2 configuration columns.

-- 1. room_message_reactions: emoji reactions keyed per (room_id, seq, actor_id, emoji).
CREATE TABLE IF NOT EXISTS room_message_reactions (
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (room_id, seq, actor_id, emoji)
);

CREATE INDEX IF NOT EXISTS idx_room_msg_reactions_lookup
  ON room_message_reactions(org_id, room_id, seq);

-- 2. room_human_read_receipts: per-user last read message sequence in a room.
CREATE TABLE IF NOT EXISTS room_human_read_receipts (
  room_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  last_read_seq INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (room_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_room_human_read_receipts_user
  ON room_human_read_receipts(user_id, room_id);

-- 3. room_message_search_index: standalone FTS5 trigram index for multilingual room message search.
CREATE VIRTUAL TABLE IF NOT EXISTS room_message_search_index USING fts5(room_id UNINDEXED, org_id UNINDEXED, seq UNINDEXED, body, tokenize = 'trigram');

-- 4. task_comments: threaded discussion comments attached to tasks.
CREATE TABLE IF NOT EXISTS task_comments (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  actor_type TEXT NOT NULL
    CHECK (actor_type IN ('human', 'agent', 'system')),
  actor_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_comments_lookup
  ON task_comments(org_id, task_id, created_at);

-- 5. hosted_agent_runners: v2 provider preset, encrypted custom headers, tool controls, and request flags.
--    Note: monthly_budget_cents already exists (INTEGER NOT NULL DEFAULT 500, no CHECK) and is referenced by
--    the room_summary_runners view and hosted-runner.ts, so it is intentionally left untouched here.
ALTER TABLE hosted_agent_runners ADD COLUMN provider_preset TEXT;
ALTER TABLE hosted_agent_runners ADD COLUMN custom_headers_enc TEXT;
ALTER TABLE hosted_agent_runners ADD COLUMN tools_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (tools_enabled IN (0, 1));
ALTER TABLE hosted_agent_runners ADD COLUMN allowed_tools_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE hosted_agent_runners ADD COLUMN use_max_completion_tokens INTEGER NOT NULL DEFAULT 0
  CHECK (use_max_completion_tokens IN (0, 1));
ALTER TABLE hosted_agent_runners ADD COLUMN send_stream_options INTEGER NOT NULL DEFAULT 1
  CHECK (send_stream_options IN (0, 1));
