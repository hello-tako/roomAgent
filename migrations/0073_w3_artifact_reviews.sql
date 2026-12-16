-- Rollback: DROP TABLE IF EXISTS w3_artifact_reviews;
CREATE TABLE IF NOT EXISTS w3_artifact_reviews (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES w3_rich_artifacts(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  action TEXT NOT NULL CHECK (action IN ('submit_review', 'request_changes', 'approve', 'publish')),
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  reviewer_type TEXT NOT NULL CHECK (reviewer_type IN ('human', 'employee')),
  reviewer_id TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
