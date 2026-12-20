-- Rollback: DROP TABLE IF EXISTS w4_creator_assets; DROP TABLE IF EXISTS w4_creator_storyboards;
CREATE TABLE IF NOT EXISTS w4_creator_storyboards (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  title TEXT NOT NULL,
  scene_no INTEGER NOT NULL CHECK (scene_no >= 1),
  speaker TEXT NOT NULL DEFAULT '',
  dialogue TEXT NOT NULL DEFAULT '',
  visual_note TEXT NOT NULL DEFAULT '',
  duration_sec INTEGER NOT NULL DEFAULT 5 CHECK (duration_sec >= 1 AND duration_sec <= 3600),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'fact_checked', 'approved', 'exported')),
  approved_by TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS w4_creator_assets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  asset_type TEXT NOT NULL CHECK (asset_type IN ('image', 'font', 'audio', 'video')),
  title TEXT NOT NULL,
  license_name TEXT NOT NULL,
  license_url TEXT,
  asset_uri TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
