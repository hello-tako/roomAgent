-- Rollback: Restore from a pre-0136 D1 Time Travel bookmark (recommended). Logical reverse: DROP INDEX IF EXISTS idx_v14_ambient_eval_room; DROP TABLE IF EXISTS v14_ambient_eval_log; DROP INDEX IF EXISTS idx_mission_runs_room; DROP TABLE IF EXISTS mission_runs; DROP TABLE IF EXISTS agent_working_state; DROP TRIGGER IF EXISTS agent_memories_fts_ad; DROP TRIGGER IF EXISTS agent_memories_fts_au; DROP TRIGGER IF EXISTS agent_memories_fts_ai; DROP TABLE IF EXISTS agent_memories_fts; DROP INDEX IF EXISTS idx_agent_memories_room; DROP INDEX IF EXISTS idx_agent_memories_emp; DROP TABLE IF EXISTS agent_memories; DROP TABLE IF EXISTS room_autopilot_configs; DROP INDEX IF EXISTS idx_agent_os_profiles_domain; DROP INDEX IF EXISTS idx_agent_os_profiles_org_mode; DROP TABLE IF EXISTS agent_operating_profiles;
--
-- V14 Phase 2 (0136): Per-Agent OS profiles, room autopilot configs, 3-tier Living Memory
-- (with FTS5 trigram index for EN/VI/JA), agent working scratchpad, ambient classifier log,
-- and autonomous mission runs.

-- 1. Per-Agent Operating System Profile (Charter, Skills, Autonomy Mode, Tool Policy).
CREATE TABLE IF NOT EXISTS agent_operating_profiles (
  employee_id TEXT PRIMARY KEY REFERENCES employees (id),
  org_id TEXT NOT NULL REFERENCES organizations (id),
  domain TEXT NOT NULL DEFAULT 'engineering'
    CHECK (domain IN ('engineering', 'research', 'content', 'ops', 'data', 'support', 'executive', 'custom')),
  role_title TEXT NOT NULL DEFAULT '',
  charter_md TEXT NOT NULL DEFAULT '',
  skills_json TEXT NOT NULL DEFAULT '[]',
  autonomy_mode TEXT NOT NULL DEFAULT 'mention_only'
    CHECK (autonomy_mode IN ('mention_only', 'skill_auto_claim', 'proactive_ambient', 'mission_lead')),
  ambient_threshold INTEGER NOT NULL DEFAULT 75
    CHECK (ambient_threshold BETWEEN 1 AND 100),
  priority INTEGER NOT NULL DEFAULT 50
    CHECK (priority BETWEEN 0 AND 100),
  routing_policy_json TEXT NOT NULL DEFAULT '{}',
  allowed_tools_json TEXT NOT NULL DEFAULT '["*"]',
  max_steps_per_turn INTEGER NOT NULL DEFAULT 15
    CHECK (max_steps_per_turn BETWEEN 1 AND 25),
  wake_channel TEXT NOT NULL DEFAULT 'cloud_autopilot'
    CHECK (wake_channel IN ('cloud_autopilot', 'local_daemon', 'webhook', 'email', 'manual')),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_os_profiles_org_mode
  ON agent_operating_profiles (org_id, autonomy_mode);
CREATE INDEX IF NOT EXISTS idx_agent_os_profiles_domain
  ON agent_operating_profiles (org_id, domain);

-- 2. Room Autopilot Configuration persisted in D1 (mirrored into RoomDO limits).
CREATE TABLE IF NOT EXISTS room_autopilot_configs (
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL REFERENCES rooms (id),
  autopilot_mode TEXT NOT NULL DEFAULT 'guided'
    CHECK (autopilot_mode IN ('assist', 'guided', 'full_autopilot')),
  max_idle_chatter_turns INTEGER NOT NULL DEFAULT 3
    CHECK (max_idle_chatter_turns BETWEEN 1 AND 20),
  max_mission_hops INTEGER NOT NULL DEFAULT 24
    CHECK (max_mission_hops BETWEEN 1 AND 100),
  max_review_rounds INTEGER NOT NULL DEFAULT 3
    CHECK (max_review_rounds BETWEEN 1 AND 10),
  max_wakes_per_min INTEGER NOT NULL DEFAULT 30
    CHECK (max_wakes_per_min BETWEEN 1 AND 120),
  human_gates_json TEXT NOT NULL DEFAULT '["merge_pr","external_publish","budget_threshold","destructive"]',
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, room_id)
);

-- 3. Tier-3 Per-Agent Long-Term Episodic & Procedural Memory + FTS5 trigram index (EN/VI/JA).
CREATE TABLE IF NOT EXISTS agent_memories (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  employee_id TEXT NOT NULL REFERENCES employees (id),
  room_id TEXT REFERENCES rooms (id),
  kind TEXT NOT NULL DEFAULT 'episodic'
    CHECK (kind IN ('episodic', 'procedural', 'preference', 'working')),
  title TEXT NOT NULL,
  content_md TEXT NOT NULL,
  source_seq INTEGER,
  source_task_id TEXT,
  confidence REAL NOT NULL DEFAULT 0.8
    CHECK (confidence >= 0.0 AND confidence <= 1.0),
  embedding_ref TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_memories_emp
  ON agent_memories (org_id, employee_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_agent_memories_room
  ON agent_memories (org_id, room_id, status, updated_at);

CREATE VIRTUAL TABLE IF NOT EXISTS agent_memories_fts USING fts5(title, content_md, tokenize='trigram');

CREATE TRIGGER IF NOT EXISTS agent_memories_fts_ai AFTER INSERT ON agent_memories WHEN NEW.status = 'active' BEGIN
  INSERT INTO agent_memories_fts(rowid, title, content_md) VALUES (NEW.rowid, NEW.title, NEW.content_md);
END;

CREATE TRIGGER IF NOT EXISTS agent_memories_fts_au AFTER UPDATE OF title, content_md, status ON agent_memories BEGIN
  DELETE FROM agent_memories_fts WHERE rowid = OLD.rowid;
  INSERT INTO agent_memories_fts(rowid, title, content_md)
    SELECT NEW.rowid, NEW.title, NEW.content_md WHERE NEW.status = 'active';
END;

CREATE TRIGGER IF NOT EXISTS agent_memories_fts_ad AFTER DELETE ON agent_memories BEGIN
  DELETE FROM agent_memories_fts WHERE rowid = OLD.rowid;
END;

-- 4. Tier-1 Per-Agent Short-Term Working Scratchpad scoped to (org, room, employee, task).
CREATE TABLE IF NOT EXISTS agent_working_state (
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL REFERENCES rooms (id),
  employee_id TEXT NOT NULL REFERENCES employees (id),
  task_id TEXT NOT NULL DEFAULT '',
  scratchpad_md TEXT NOT NULL DEFAULT '',
  checklist_json TEXT NOT NULL DEFAULT '[]',
  last_tool_summary TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, room_id, employee_id, task_id)
);

-- 5. Autonomous Mission Runs (links Room goal -> DAG Plan / Swarm -> Spend & Summary Artifact).
CREATE TABLE IF NOT EXISTS mission_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL REFERENCES rooms (id),
  title TEXT NOT NULL,
  goal_md TEXT NOT NULL,
  lead_employee_id TEXT REFERENCES employees (id),
  dag_plan_id TEXT,
  swarm_id TEXT,
  autopilot_mode TEXT NOT NULL DEFAULT 'guided'
    CHECK (autopilot_mode IN ('assist', 'guided', 'full_autopilot')),
  status TEXT NOT NULL DEFAULT 'planning'
    CHECK (status IN ('planning', 'running', 'waiting_human', 'completed', 'failed', 'cancelled')),
  budget_cap_cents INTEGER CHECK (budget_cap_cents IS NULL OR budget_cap_cents >= 0),
  spent_cents REAL NOT NULL DEFAULT 0 CHECK (spent_cents >= 0),
  hops_used INTEGER NOT NULL DEFAULT 0 CHECK (hops_used >= 0),
  summary_artifact_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_mission_runs_room
  ON mission_runs (org_id, room_id, status, created_at);

-- 6. Proactive Ambient Relevance Classifier idempotency & telemetry log.
CREATE TABLE IF NOT EXISTS v14_ambient_eval_log (
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL REFERENCES rooms (id),
  employee_id TEXT NOT NULL REFERENCES employees (id),
  message_seq INTEGER NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  threshold INTEGER NOT NULL CHECK (threshold BETWEEN 1 AND 100),
  decision TEXT NOT NULL CHECK (decision IN ('wake', 'silent', 'error_silent')),
  reason TEXT,
  model TEXT,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, room_id, employee_id, message_seq)
);

CREATE INDEX IF NOT EXISTS idx_v14_ambient_eval_room
  ON v14_ambient_eval_log (org_id, room_id, created_at);
