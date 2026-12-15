-- Rollback: DROP TABLE IF EXISTS room_milestones; DROP TABLE IF EXISTS room_memory_tags;
CREATE TABLE IF NOT EXISTS room_memory_tags (
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, room_id, memory_id, tag),
  FOREIGN KEY (org_id, room_id, memory_id) REFERENCES room_memory(org_id, room_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS room_milestones (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  from_seq INTEGER,
  to_seq INTEGER,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (org_id, room_id) REFERENCES rooms(org_id, id) ON DELETE CASCADE
);
