-- Rollback: DROP TABLE IF EXISTS v14_github_room_bindings;
-- V14 lane F (F3): binds a GitHub repo (lowercase owner/repo) to a room. Written only when KUMIRO_V14_GITHUB_APP=1.
CREATE TABLE IF NOT EXISTS v14_github_room_bindings (
  room TEXT NOT NULL,
  repo TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (room, repo)
);
CREATE INDEX IF NOT EXISTS idx_v14_github_room_bindings_repo ON v14_github_room_bindings (repo);
