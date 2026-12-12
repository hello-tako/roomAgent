CREATE UNIQUE INDEX IF NOT EXISTS rooms_org_id_unique ON rooms(org_id,id);
CREATE TABLE room_memory (
 id TEXT PRIMARY KEY,org_id TEXT NOT NULL,room_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('summary','decision','fact')),
 body TEXT NOT NULL CHECK(length(CAST(body AS BLOB)) BETWEEN 1 AND 4096),
 source_event_from INTEGER,source_event_to INTEGER,created_by TEXT NOT NULL,created_at TEXT NOT NULL,
 superseded_by TEXT,command_key TEXT NOT NULL, supersedes TEXT,
 UNIQUE(org_id,room_id,id), UNIQUE(org_id,room_id,created_by,command_key),
 FOREIGN KEY(org_id,room_id) REFERENCES rooms(org_id,id),
 FOREIGN KEY(org_id,room_id,superseded_by) REFERENCES room_memory(org_id,room_id,id),
 CHECK(source_event_from IS NULL OR source_event_from >= 0),
 CHECK(source_event_to IS NULL OR source_event_to >= COALESCE(source_event_from,0))
);
CREATE INDEX room_memory_active ON room_memory(org_id,room_id,superseded_by,kind,created_at);
