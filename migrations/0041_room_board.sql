CREATE TABLE room_roles (
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human','employee')),
  actor_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role = 'member' OR (role='approver' AND actor_type='human') OR (role='agent_readonly' AND actor_type='employee')),
  PRIMARY KEY (org_id,room_id,actor_type,actor_id),
  FOREIGN KEY (org_id,room_id) REFERENCES rooms(org_id,id) ON DELETE CASCADE
);

CREATE TABLE room_board (
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  rank INTEGER NOT NULL DEFAULT 0,
  due_at TEXT,
  human_id TEXT REFERENCES human_users(id),
  PRIMARY KEY (org_id,room_id,task_id),
  FOREIGN KEY (org_id,room_id) REFERENCES rooms(org_id,id) ON DELETE CASCADE
);
CREATE INDEX room_board_order ON room_board(org_id,room_id,rank,task_id);

CREATE VIRTUAL TABLE room_notes_fts USING fts5(body, tokenize='trigram');
INSERT INTO room_notes_fts(rowid,body) SELECT rowid,body FROM room_memory WHERE superseded_by IS NULL;
CREATE TRIGGER room_notes_insert AFTER INSERT ON room_memory WHEN NEW.superseded_by IS NULL BEGIN
  INSERT INTO room_notes_fts(rowid,body) VALUES (NEW.rowid,NEW.body);
END;
CREATE TRIGGER room_notes_update AFTER UPDATE OF body,superseded_by ON room_memory BEGIN
  DELETE FROM room_notes_fts WHERE rowid=OLD.rowid;
  INSERT INTO room_notes_fts(rowid,body) SELECT NEW.rowid,NEW.body WHERE NEW.superseded_by IS NULL;
END;
CREATE TRIGGER room_notes_remove AFTER DELETE ON room_memory BEGIN
  DELETE FROM room_notes_fts WHERE rowid=OLD.rowid;
END;

CREATE TABLE room_activity (
  id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, room_id TEXT NOT NULL,
  actor_id TEXT NOT NULL, action TEXT NOT NULL, subject TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (org_id,room_id) REFERENCES rooms(org_id,id) ON DELETE CASCADE
);
CREATE INDEX room_activity_recent ON room_activity(org_id,room_id,id);
