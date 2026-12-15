-- Rollback: DROP TABLE IF EXISTS w3_collab_snapshots;
CREATE TABLE IF NOT EXISTS w3_collab_snapshots (
  id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES w3_collab_documents(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  yjs_state_b64 TEXT NOT NULL,
  plain_text TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human', 'employee')),
  actor_id TEXT NOT NULL,
  restored_from_version INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE (doc_id, version)
);
