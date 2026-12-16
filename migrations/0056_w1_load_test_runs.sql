-- Rollback: DROP TABLE IF EXISTS system_load_benchmarks;
CREATE TABLE IF NOT EXISTS system_load_benchmarks (
  id TEXT PRIMARY KEY,
  profile TEXT NOT NULL,
  rooms INTEGER NOT NULL CHECK (rooms >= 1),
  msgs_per_min INTEGER NOT NULL CHECK (msgs_per_min >= 1),
  agents INTEGER NOT NULL CHECK (agents >= 1),
  p50_ms INTEGER NOT NULL CHECK (p50_ms >= 0),
  p95_ms INTEGER NOT NULL CHECK (p95_ms >= 0),
  error_rate REAL NOT NULL CHECK (error_rate >= 0),
  recorded_at TEXT NOT NULL
);
