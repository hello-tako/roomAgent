-- Rollback: DROP TABLE IF EXISTS d1_backup_manifests;
CREATE TABLE IF NOT EXISTS d1_backup_manifests (
  id TEXT PRIMARY KEY,
  backup_at TEXT NOT NULL,
  bookmark_hint TEXT,
  tables_json TEXT NOT NULL,
  fts_tables_json TEXT NOT NULL,
  row_counts_json TEXT NOT NULL,
  sha256 TEXT NOT NULL
);
