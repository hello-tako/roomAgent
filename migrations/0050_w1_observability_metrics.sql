-- Rollback: DROP TABLE IF EXISTS admin_alert_webhooks; DROP TABLE IF EXISTS system_request_metrics;
CREATE TABLE IF NOT EXISTS system_request_metrics (
  bucket_minute TEXT NOT NULL,
  route_group TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  error_5xx_count INTEGER NOT NULL DEFAULT 0 CHECK (error_5xx_count >= 0),
  do_busy_count INTEGER NOT NULL DEFAULT 0 CHECK (do_busy_count >= 0),
  queue_depth INTEGER NOT NULL DEFAULT 0 CHECK (queue_depth >= 0),
  max_latency_ms INTEGER NOT NULL DEFAULT 0 CHECK (max_latency_ms >= 0),
  total_latency_ms INTEGER NOT NULL DEFAULT 0 CHECK (total_latency_ms >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bucket_minute, route_group)
);

CREATE TABLE IF NOT EXISTS admin_alert_webhooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url_enc TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  min_5xx_per_min INTEGER NOT NULL DEFAULT 5 CHECK (min_5xx_per_min >= 1),
  min_p95_ms INTEGER NOT NULL DEFAULT 1000 CHECK (min_p95_ms >= 50),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_by TEXT NOT NULL,
  last_fired_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
