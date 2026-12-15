-- Rollback: DROP TABLE IF EXISTS w5_marketplace_reviews;
CREATE TABLE IF NOT EXISTS w5_marketplace_reviews (
  id TEXT PRIMARY KEY,
  listing_id TEXT NOT NULL REFERENCES w5_marketplace_listings(id) ON DELETE CASCADE,
  reviewer_org_id TEXT NOT NULL REFERENCES organizations(id),
  reviewer_user_id TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (listing_id, reviewer_org_id, reviewer_user_id)
);
