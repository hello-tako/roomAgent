-- Rollback: DROP TABLE IF EXISTS w3_thread_messages; DROP TABLE IF EXISTS w3_message_threads;
CREATE TABLE IF NOT EXISTS w3_message_threads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  root_event_seq INTEGER,
  title TEXT NOT NULL,
  linked_task_id TEXT,
  summary_text TEXT,
  summarized_at TEXT,
  message_count INTEGER NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  created_by_type TEXT NOT NULL CHECK (created_by_type IN ('human', 'employee')),
  created_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS w3_thread_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES w3_message_threads(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  author_type TEXT NOT NULL CHECK (author_type IN ('human', 'employee')),
  author_id TEXT NOT NULL,
  body TEXT NOT NULL,
  linked_task_id TEXT,
  created_at TEXT NOT NULL
);
