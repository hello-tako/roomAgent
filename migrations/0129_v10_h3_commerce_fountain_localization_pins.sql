-- Rollback: DROP INDEX IF EXISTS idx_v10_localization_runs_room; DROP TABLE IF EXISTS v10_localization_runs; DROP INDEX IF EXISTS idx_v10_spatial_pin_tasks_room; DROP TABLE IF EXISTS v10_spatial_pin_tasks; DROP INDEX IF EXISTS idx_v10_screenplay_cues_room; DROP TABLE IF EXISTS v10_screenplay_cues; DROP INDEX IF EXISTS idx_v10_commerce_wh_events_conn; DROP TABLE IF EXISTS v10_commerce_webhook_events; DROP INDEX IF EXISTS idx_v10_commerce_connectors_room; DROP TABLE IF EXISTS v10_commerce_connectors;
-- Wave H3 (0129): Multi-Channel Commerce Connectors & Webhooks (Shopify, TikTok Shop, Stripe Commerce),
-- Lossless Fountain Screenplay & Millisecond Multi-Track Cues, Spatial Pin -> TaskDO Bridge, and Localization ICU Ops.

CREATE TABLE IF NOT EXISTS v10_commerce_connectors (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  provider TEXT NOT NULL CHECK (provider IN ('shopify', 'tiktok_shop', 'stripe_commerce')),
  shop_domain TEXT NOT NULL,
  signing_secret_enc TEXT NOT NULL,
  api_token_enc TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  auto_triage_tasks INTEGER NOT NULL DEFAULT 1 CHECK (auto_triage_tasks IN (0, 1)),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v10_commerce_connectors_room
  ON v10_commerce_connectors (org_id, room_id, provider, status);

CREATE TABLE IF NOT EXISTS v10_commerce_webhook_events (
  id TEXT PRIMARY KEY,
  connector_id TEXT NOT NULL REFERENCES v10_commerce_connectors(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  provider TEXT NOT NULL CHECK (provider IN ('shopify', 'tiktok_shop', 'stripe_commerce')),
  external_event_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  payload_summary_json TEXT NOT NULL DEFAULT '{}',
  spawned_task_id TEXT,
  received_at TEXT NOT NULL,
  UNIQUE (connector_id, external_event_id)
);

CREATE INDEX IF NOT EXISTS idx_v10_commerce_wh_events_conn
  ON v10_commerce_webhook_events (org_id, room_id, received_at DESC);

CREATE TABLE IF NOT EXISTS v10_screenplay_cues (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  script_slug TEXT NOT NULL DEFAULT 'main',
  cue_index INTEGER NOT NULL CHECK (cue_index >= 1),
  scene_heading TEXT NOT NULL DEFAULT '',
  character_name TEXT NOT NULL DEFAULT '',
  parenthetical TEXT NOT NULL DEFAULT '',
  track TEXT NOT NULL DEFAULT 'dialogue' CHECK (track IN ('dialogue', 'action', 'broll', 'sfx', 'caption')),
  start_ms INTEGER NOT NULL DEFAULT 0 CHECK (start_ms >= 0),
  end_ms INTEGER NOT NULL DEFAULT 3000 CHECK (end_ms > start_ms),
  body_text TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, room_id, script_slug, cue_index)
);

CREATE INDEX IF NOT EXISTS idx_v10_screenplay_cues_room
  ON v10_screenplay_cues (org_id, room_id, script_slug, start_ms ASC, cue_index ASC);

CREATE TABLE IF NOT EXISTS v10_spatial_pin_tasks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  pin_source TEXT NOT NULL DEFAULT 'figma' CHECK (pin_source IN ('figma', 'artifact')),
  pin_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  x_pct REAL NOT NULL CHECK (x_pct >= 0 AND x_pct <= 100),
  y_pct REAL NOT NULL CHECK (y_pct >= 0 AND y_pct <= 100),
  width_pct REAL NOT NULL DEFAULT 0 CHECK (width_pct >= 0 AND width_pct <= 100),
  height_pct REAL NOT NULL DEFAULT 0 CHECK (height_pct >= 0 AND height_pct <= 100),
  timestamp_ms INTEGER,
  assignee_employee_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolved_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, pin_source, pin_id)
);

CREATE INDEX IF NOT EXISTS idx_v10_spatial_pin_tasks_room
  ON v10_spatial_pin_tasks (org_id, room_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS v10_localization_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  source_locale TEXT NOT NULL,
  target_locale TEXT NOT NULL,
  entries_count INTEGER NOT NULL DEFAULT 0 CHECK (entries_count >= 0),
  valid INTEGER NOT NULL CHECK (valid IN (0, 1)),
  glossary_hits INTEGER NOT NULL DEFAULT 0 CHECK (glossary_hits >= 0),
  issues_json TEXT NOT NULL DEFAULT '[]',
  bundle_json TEXT NOT NULL DEFAULT '{}',
  approval_status TEXT NOT NULL DEFAULT 'draft' CHECK (approval_status IN ('draft', 'approved', 'exported')),
  approved_by TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v10_localization_runs_room
  ON v10_localization_runs (org_id, room_id, created_at DESC);
