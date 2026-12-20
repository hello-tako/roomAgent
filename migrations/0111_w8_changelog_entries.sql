-- Rollback: DROP TABLE IF EXISTS w8_changelog_entries;
CREATE TABLE IF NOT EXISTS w8_changelog_entries (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  version_tag TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('feature', 'improvement', 'reliability', 'docs')),
  title_en TEXT NOT NULL,
  title_vi TEXT NOT NULL,
  title_ja TEXT NOT NULL,
  summary_en TEXT NOT NULL,
  summary_vi TEXT NOT NULL,
  summary_ja TEXT NOT NULL,
  pr_number INTEGER,
  published_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
