-- Rollback: DROP TABLE IF EXISTS w3_collab_cursors; DROP TABLE IF EXISTS w3_collab_documents;
CREATE TABLE IF NOT EXISTS w3_collab_documents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  title TEXT NOT NULL,
  yjs_state_b64 TEXT NOT NULL,
  yjs_sv_b64 TEXT NOT NULL,
  plain_text TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  updated_by_type TEXT NOT NULL CHECK (updated_by_type IN ('human', 'employee')),
  updated_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS w3_collab_cursors (
  doc_id TEXT NOT NULL REFERENCES w3_collab_documents(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human', 'employee')),
  actor_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  color TEXT NOT NULL,
  anchor INTEGER NOT NULL DEFAULT 0 CHECK (anchor >= 0),
  head INTEGER NOT NULL DEFAULT 0 CHECK (head >= 0),
  status TEXT NOT NULL DEFAULT 'editing' CHECK (status IN ('viewing', 'editing', 'idle')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (doc_id, actor_type, actor_id)
);
