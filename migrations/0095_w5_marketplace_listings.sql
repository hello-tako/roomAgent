-- Rollback: DROP TABLE IF EXISTS w5_marketplace_listings;
CREATE TABLE IF NOT EXISTS w5_marketplace_listings (
  id TEXT PRIMARY KEY,
  publisher_org_id TEXT NOT NULL REFERENCES organizations(id),
  publisher_user_id TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('agent', 'pack')),
  name TEXT NOT NULL,
  summary TEXT NOT NULL,
  version TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  moderation_status TEXT NOT NULL DEFAULT 'pending' CHECK (moderation_status IN ('pending', 'approved', 'rejected')),
  moderation_note TEXT,
  moderated_by TEXT,
  price_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  revshare_bps INTEGER NOT NULL DEFAULT 0 CHECK (revshare_bps BETWEEN 0 AND 10000),
  install_count INTEGER NOT NULL DEFAULT 0 CHECK (install_count >= 0),
  rating_avg REAL NOT NULL DEFAULT 0,
  rating_count INTEGER NOT NULL DEFAULT 0 CHECK (rating_count >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
