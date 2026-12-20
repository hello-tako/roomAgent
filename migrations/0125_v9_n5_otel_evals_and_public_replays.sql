-- Rollback: DROP INDEX IF EXISTS idx_v9_public_replays_room; DROP TABLE IF EXISTS v9_public_room_replays; DROP INDEX IF EXISTS idx_v9_rubric_runs_room; DROP TABLE IF EXISTS v9_rubric_eval_runs; DROP INDEX IF EXISTS idx_v9_rubric_suites_room; DROP TABLE IF EXISTS v9_rubric_eval_suites; DROP INDEX IF EXISTS idx_v9_otel_spans_room_trace; DROP TABLE IF EXISTS v9_otel_genai_spans;
-- Wave N5 (0125): OpenTelemetry GenAI Trace Flamegraph Spans, Automated Rubric Eval Suites & Gate,
-- and DLP-Sanitized Public Room Replay with 1-Click Fork Pack Viral PLG.

CREATE TABLE IF NOT EXISTS v9_otel_genai_spans (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  parent_span_id TEXT,
  depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0 AND depth <= 32),
  name TEXT NOT NULL,
  operation TEXT NOT NULL,
  model TEXT NOT NULL,
  start_offset_ms INTEGER NOT NULL DEFAULT 0 CHECK (start_offset_ms >= 0),
  duration_ms INTEGER NOT NULL DEFAULT 1 CHECK (duration_ms >= 1),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_microcents INTEGER NOT NULL DEFAULT 0 CHECK (cost_microcents >= 0),
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'hitl_paused')),
  attributes_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE (org_id, trace_id, span_id)
);

CREATE INDEX IF NOT EXISTS idx_v9_otel_spans_room_trace
  ON v9_otel_genai_spans (org_id, room_id, trace_id, start_offset_ms ASC);

CREATE TABLE IF NOT EXISTS v9_rubric_eval_suites (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  rubric_name TEXT NOT NULL,
  threshold INTEGER NOT NULL DEFAULT 85 CHECK (threshold >= 1 AND threshold <= 100),
  judge_model TEXT NOT NULL DEFAULT 'rubric-judge-v2',
  criteria_json TEXT NOT NULL DEFAULT '[]',
  enforce_gate INTEGER NOT NULL DEFAULT 1 CHECK (enforce_gate IN (0, 1)),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_rubric_suites_room
  ON v9_rubric_eval_suites (org_id, room_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS v9_rubric_eval_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  suite_id TEXT REFERENCES v9_rubric_eval_suites(id) ON DELETE SET NULL,
  rubric_name TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score >= 0 AND score <= 100),
  threshold INTEGER NOT NULL CHECK (threshold >= 1 AND threshold <= 100),
  passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
  judge_model TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  rationale TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  evaluated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_rubric_runs_room
  ON v9_rubric_eval_runs (org_id, room_id, evaluated_at DESC);

CREATE TABLE IF NOT EXISTS v9_public_room_replays (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  pack_id TEXT NOT NULL DEFAULT 'dev-release-pack',
  pack_name TEXT NOT NULL DEFAULT 'Software Release Control Pack',
  dlp_scrubbed INTEGER NOT NULL DEFAULT 1 CHECK (dlp_scrubbed IN (0, 1)),
  merkle_root_sha256 TEXT NOT NULL,
  steps_json TEXT NOT NULL DEFAULT '[]',
  fork_config_json TEXT NOT NULL DEFAULT '{}',
  fork_count INTEGER NOT NULL DEFAULT 0 CHECK (fork_count >= 0),
  status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'revoked')),
  expires_at TEXT,
  published_by TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_v9_public_replays_room
  ON v9_public_room_replays (org_id, room_id, status, created_at DESC);
