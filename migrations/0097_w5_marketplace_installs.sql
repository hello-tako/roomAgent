-- Rollback: DROP TABLE IF EXISTS w5_marketplace_installs;
CREATE TABLE IF NOT EXISTS w5_marketplace_installs (
  id TEXT PRIMARY KEY,
  listing_id TEXT NOT NULL REFERENCES w5_marketplace_listings(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT REFERENCES rooms(id),
  installed_by TEXT NOT NULL,
  charged_cents INTEGER NOT NULL DEFAULT 0 CHECK (charged_cents >= 0),
  revshare_ledger_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'uninstalled')),
  installed_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_w5_mkt_installs_unique ON w5_marketplace_installs(listing_id, org_id, COALESCE(room_id, ''));
