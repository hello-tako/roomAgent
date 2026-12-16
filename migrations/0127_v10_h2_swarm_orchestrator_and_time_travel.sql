-- Rollback: DROP INDEX IF EXISTS idx_v10_acp_sessions_room; DROP TABLE IF EXISTS v10_acp_sessions; DROP INDEX IF EXISTS idx_v10_rich_art_ver_art; DROP TABLE IF EXISTS v10_rich_artifact_versions; DROP INDEX IF EXISTS idx_v10_room_branches_parent; DROP TABLE IF EXISTS v10_room_branches; DROP INDEX IF EXISTS idx_v10_room_checkpoints_room; DROP TABLE IF EXISTS v10_room_checkpoints; DROP INDEX IF EXISTS idx_v10_swarm_branches_run; DROP TABLE IF EXISTS v10_swarm_branches; DROP INDEX IF EXISTS idx_v10_swarm_runs_room; DROP TABLE IF EXISTS v10_swarm_runs;
-- Wave H1-H2 (0127): Persistent ACP IDE Sessions, Autonomous 5-Stage Swarm Orchestrator,
-- Room Time-Travel Checkpoints, CoW Speculative Branch Rooms, and Immutable Rich Artifact Versions.

CREATE TABLE IF NOT EXISTS v10_swarm_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  goal TEXT NOT NULL,
  topology TEXT NOT NULL DEFAULT 'fan_out_debate_synthesize' CHECK (topology IN ('fan_out_debate_synthesize', 'tournament')),
  stage TEXT NOT NULL DEFAULT 'fan_out' CHECK (stage IN ('fan_out', 'parallel_execute', 'critique_debate', 'synthesize', 'rubric_eval_gate', 'completed', 'failed', 'cancelled')),
  current_round INTEGER NOT NULL DEFAULT 1 CHECK (current_round >= 1 AND current_round <= 10),
  max_rounds INTEGER NOT NULL DEFAULT 3 CHECK (max_rounds >= 1 AND max_rounds <= 10),
  total_budget_microcents INTEGER NOT NULL DEFAULT 50000000 CHECK (total_budget_microcents >= 1000),
  spent_microcents INTEGER NOT NULL DEFAULT 0 CHECK (spent_microcents >= 0),
  eval_suite_id TEXT,
  latest_eval_run_id TEXT,
  latest_eval_score INTEGER,
  synthesis_summary TEXT NOT NULL DEFAULT '',
  synthesis_output_json TEXT NOT NULL DEFAULT '{}',
  created_by_type TEXT NOT NULL CHECK (created_by_type IN ('human', 'employee')),
  created_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v10_swarm_runs_room
  ON v10_swarm_runs (org_id, room_id, created_at DESC);

CREATE TABLE IF NOT EXISTS v10_swarm_branches (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES v10_swarm_runs(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  branch_key TEXT NOT NULL,
  title TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'executor' CHECK (role IN ('executor', 'critic', 'synthesizer')),
  task_id TEXT,
  assignee_employee_id TEXT,
  lease_globs_json TEXT NOT NULL DEFAULT '[]',
  lease_epoch INTEGER NOT NULL DEFAULT 1 CHECK (lease_epoch >= 1),
  allocated_microcents INTEGER NOT NULL DEFAULT 10000000 CHECK (allocated_microcents >= 0),
  spent_microcents INTEGER NOT NULL DEFAULT 0 CHECK (spent_microcents >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'submitted', 'critiqued', 'budget_tripped', 'recovered', 'failed')),
  summary TEXT NOT NULL DEFAULT '',
  critique_notes TEXT NOT NULL DEFAULT '',
  output_json TEXT NOT NULL DEFAULT '{}',
  artifact_id TEXT,
  worktree_receipt_sha256 TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (swarm_id, branch_key)
);

CREATE INDEX IF NOT EXISTS idx_v10_swarm_branches_run
  ON v10_swarm_branches (swarm_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS v10_room_checkpoints (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  label TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  at_seq INTEGER NOT NULL DEFAULT 0 CHECK (at_seq >= 0),
  events_merkle_root TEXT NOT NULL,
  tasks_snapshot_json TEXT NOT NULL DEFAULT '[]',
  memory_snapshot_json TEXT NOT NULL DEFAULT '[]',
  crdt_snapshot_json TEXT NOT NULL DEFAULT '[]',
  artifacts_snapshot_json TEXT NOT NULL DEFAULT '[]',
  worktrees_snapshot_json TEXT NOT NULL DEFAULT '[]',
  tasks_count INTEGER NOT NULL DEFAULT 0 CHECK (tasks_count >= 0),
  memory_count INTEGER NOT NULL DEFAULT 0 CHECK (memory_count >= 0),
  artifacts_count INTEGER NOT NULL DEFAULT 0 CHECK (artifacts_count >= 0),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v10_room_checkpoints_room
  ON v10_room_checkpoints (org_id, room_id, at_seq DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS v10_room_branches (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  parent_room_id TEXT NOT NULL REFERENCES rooms(id),
  branch_room_id TEXT NOT NULL UNIQUE REFERENCES rooms(id),
  checkpoint_id TEXT NOT NULL REFERENCES v10_room_checkpoints(id),
  forked_at_seq INTEGER NOT NULL DEFAULT 0 CHECK (forked_at_seq >= 0),
  name TEXT NOT NULL,
  branch_mode TEXT NOT NULL DEFAULT 'speculative' CHECK (branch_mode IN ('speculative', 'parallel')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'merged', 'abandoned')),
  shadow_outbound_log_json TEXT NOT NULL DEFAULT '[]',
  merge_receipt_sha256 TEXT,
  merged_by TEXT,
  merged_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v10_room_branches_parent
  ON v10_room_branches (org_id, parent_room_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS v10_rich_artifact_versions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  artifact_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  content_json TEXT NOT NULL DEFAULT '{}',
  r2_key TEXT,
  content_sha256 TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, artifact_id, version)
);

CREATE INDEX IF NOT EXISTS idx_v10_rich_art_ver_art
  ON v10_rich_artifact_versions (org_id, room_id, artifact_id, version DESC);

CREATE TABLE IF NOT EXISTS v10_acp_sessions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human', 'employee')),
  actor_id TEXT NOT NULL,
  client_name TEXT NOT NULL DEFAULT 'acp-client',
  mode TEXT NOT NULL DEFAULT 'agent' CHECK (mode IN ('agent', 'ask', 'architect')),
  cursor_seq INTEGER NOT NULL DEFAULT 0 CHECK (cursor_seq >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v10_acp_sessions_room
  ON v10_acp_sessions (org_id, room_id, status, updated_at DESC);
