-- Rollback: DROP TABLE IF EXISTS w4_research_reports; DROP TABLE IF EXISTS w4_research_sources;
CREATE TABLE IF NOT EXISTS w4_research_sources (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  claim_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source_url TEXT NOT NULL CHECK (source_url LIKE 'https://%' OR source_url LIKE 'http://%'),
  excerpt TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('unverified', 'verified', 'disputed')),
  verified_by TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS w4_research_reports (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  title TEXT NOT NULL,
  toc_json TEXT NOT NULL DEFAULT '[]',
  body_md TEXT NOT NULL DEFAULT '',
  citation_count INTEGER NOT NULL DEFAULT 0 CHECK (citation_count >= 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'verified', 'approved')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
