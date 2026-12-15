-- Rollback: DROP TABLE IF EXISTS w4_education_submissions; DROP TABLE IF EXISTS w4_education_rubrics;
CREATE TABLE IF NOT EXISTS w4_education_rubrics (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  title TEXT NOT NULL,
  max_score INTEGER NOT NULL CHECK (max_score >= 1 AND max_score <= 1000),
  criteria_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS w4_education_submissions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  rubric_id TEXT NOT NULL REFERENCES w4_education_rubrics(id) ON DELETE CASCADE,
  learner_ref TEXT NOT NULL,
  submission_text TEXT NOT NULL,
  draft_score INTEGER CHECK (draft_score IS NULL OR draft_score >= 0),
  draft_feedback TEXT NOT NULL DEFAULT '',
  review_status TEXT NOT NULL DEFAULT 'draft_graded' CHECK (review_status IN ('draft_graded', 'pending_review', 'approved', 'returned')),
  reviewed_by TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL
);
