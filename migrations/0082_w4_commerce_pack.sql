-- Rollback: DROP TABLE IF EXISTS w4_commerce_products;
CREATE TABLE IF NOT EXISTS w4_commerce_products (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  sku TEXT NOT NULL,
  title TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'vi', 'ja')),
  description TEXT NOT NULL DEFAULT '',
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'USD',
  image_url TEXT,
  publish_channel TEXT NOT NULL DEFAULT 'shopify' CHECK (publish_channel IN ('shopify', 'tiktok_shop', 'custom')),
  publish_status TEXT NOT NULL DEFAULT 'draft' CHECK (publish_status IN ('draft', 'pending_approval', 'approved', 'published', 'rejected')),
  approved_by TEXT,
  approved_at TEXT,
  published_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, room_id, sku, locale)
);
