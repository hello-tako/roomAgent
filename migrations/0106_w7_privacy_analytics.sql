-- Rollback: DROP TABLE IF EXISTS w7_product_funnel_events;
CREATE TABLE IF NOT EXISTS w7_product_funnel_events (
  id TEXT PRIMARY KEY,
  org_id_hash TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('signup', 'activated', 'room_created', 'agent_connected', 'trial_started', 'paid_converted')),
  locale TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'vi', 'ja')),
  day_bucket TEXT NOT NULL,
  created_at TEXT NOT NULL
);
