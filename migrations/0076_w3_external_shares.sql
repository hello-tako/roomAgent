-- Rollback: DROP TABLE IF EXISTS w3_external_shares;
CREATE TABLE IF NOT EXISTS w3_external_shares (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  artifact_id TEXT NOT NULL REFERENCES w3_rich_artifacts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  password_salt TEXT,
  password_hash TEXT,
  allow_export INTEGER NOT NULL DEFAULT 1 CHECK (allow_export IN (0, 1)),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  view_count INTEGER NOT NULL DEFAULT 0 CHECK (view_count >= 0),
  last_viewed_at TEXT,
  created_by_type TEXT NOT NULL CHECK (created_by_type IN ('human', 'employee')),
  created_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
