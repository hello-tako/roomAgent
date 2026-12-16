-- Rollback: DROP TABLE IF EXISTS w3_artifact_comments;
CREATE TABLE IF NOT EXISTS w3_artifact_comments (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES w3_rich_artifacts(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('line', 'region', 'cell', 'pin')),
  anchor_ref TEXT NOT NULL,
  body TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
  resolved_by TEXT,
  resolved_at TEXT,
  author_type TEXT NOT NULL CHECK (author_type IN ('human', 'employee')),
  author_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
