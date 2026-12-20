-- Rollback: DROP TABLE IF EXISTS w3_rich_artifacts;
CREATE TABLE IF NOT EXISTS w3_rich_artifacts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  kind TEXT NOT NULL CHECK (kind IN ('doc', 'board', 'code', 'canvas', 'media', 'sheet')),
  title TEXT NOT NULL,
  doc_id TEXT REFERENCES w3_collab_documents(id),
  content_json TEXT NOT NULL DEFAULT '{}',
  r2_key TEXT,
  mime_type TEXT,
  byte_size INTEGER CHECK (byte_size IS NULL OR byte_size >= 0),
  sha256 TEXT,
  linked_pr_url TEXT,
  review_status TEXT NOT NULL DEFAULT 'draft' CHECK (
    review_status IN ('draft', 'in_review', 'changes_requested', 'approved', 'published')
  ),
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  created_by_type TEXT NOT NULL CHECK (created_by_type IN ('human', 'employee')),
  created_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
