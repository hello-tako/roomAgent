-- Rollback: DROP INDEX IF EXISTS idx_v14_turn_costs_room; DROP TABLE IF EXISTS v14_turn_costs;
-- V14 lane F (F1): per-turn cost record keyed by trace id. Written only when KUMIRO_V14_TURN_TRACE=1.
-- Ids are stored hashed (room_hash/agent_hash); no message content, no credentials.
CREATE TABLE IF NOT EXISTS v14_turn_costs (
  trace_id TEXT PRIMARY KEY,
  room_hash TEXT NOT NULL,
  agent_hash TEXT,
  turn_index INTEGER,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'error', 'capped', 'timeout', 'skipped')),
  duration_ms INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_micros INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_v14_turn_costs_room ON v14_turn_costs (room_hash, created_at);
