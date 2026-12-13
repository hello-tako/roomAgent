-- 0034_v7_v6_compat_and_hardening.sql
-- Forward-only migration (never modifies 0001-0033):
--   1. H1: Make artifact_github_state backward-compatible with V6 Worker (8068e819)
--      INSERT ... ON CONFLICT(repo_full_name, pr_number) without org_id:
--        - Allow org_id to be omitted at INSERT time, then auto-fill org_id from artifacts
--          via AFTER INSERT trigger while preserving tenant isolation via BEFORE INSERT/UPDATE guards.
--        - Add UNIQUE INDEX (repo_full_name, pr_number) alongside UNIQUE (org_id, repo_full_name, pr_number)
--          so both V6 ON CONFLICT(repo_full_name, pr_number) and V7 ON CONFLICT(org_id, repo_full_name, pr_number) succeed.
--   2. M4: Track last_polled_at on mcp_oauth_grants for RFC 8628 device flow slow_down enforcement.

CREATE TABLE artifact_github_state_v6compat (
  artifact_id TEXT PRIMARY KEY REFERENCES artifacts (id),
  org_id TEXT REFERENCES organizations (id),
  repo_full_name TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL,
  ci_state TEXT NOT NULL DEFAULT 'unknown'
    CHECK (ci_state IN ('pending', 'success', 'failure', 'unknown')),
  review_state TEXT NOT NULL DEFAULT 'unknown',
  mergeable INTEGER CHECK (mergeable IS NULL OR mergeable IN (0, 1)),
  lease_check TEXT NOT NULL DEFAULT 'unchecked'
    CHECK (lease_check IN ('ok', 'violation', 'unchecked')),
  violation_paths_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, repo_full_name, pr_number)
);

INSERT INTO artifact_github_state_v6compat (
  artifact_id, org_id, repo_full_name, pr_number, head_sha, ci_state,
  review_state, mergeable, lease_check, violation_paths_json, updated_at
)
SELECT
  s.artifact_id,
  COALESCE(s.org_id, a.org_id),
  s.repo_full_name,
  s.pr_number,
  s.head_sha,
  s.ci_state,
  s.review_state,
  s.mergeable,
  s.lease_check,
  s.violation_paths_json,
  s.updated_at
FROM artifact_github_state s
JOIN artifacts a ON a.id = s.artifact_id;

DROP TRIGGER IF EXISTS artifact_github_state_tenant_guard;
DROP TRIGGER IF EXISTS typed_handoff_validate;
DROP TRIGGER IF EXISTS typed_handoff_gate;
DROP TABLE artifact_github_state;
ALTER TABLE artifact_github_state_v6compat RENAME TO artifact_github_state;

CREATE UNIQUE INDEX artifact_github_state_repo_pr_uq
  ON artifact_github_state (repo_full_name, pr_number);

CREATE INDEX artifact_github_state_org_repo_idx
  ON artifact_github_state (org_id, repo_full_name, pr_number);

CREATE INDEX artifact_github_state_repo_sha_idx
  ON artifact_github_state (repo_full_name, head_sha);

CREATE TRIGGER artifact_github_state_tenant_guard
BEFORE INSERT ON artifact_github_state
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'TENANT_MISMATCH')
  WHERE (SELECT org_id FROM artifacts WHERE id = NEW.artifact_id) IS NULL
     OR (NEW.org_id IS NOT NULL AND (SELECT org_id FROM artifacts WHERE id = NEW.artifact_id) IS NOT NEW.org_id);
END;

CREATE TRIGGER artifact_github_state_fill_org_id
AFTER INSERT ON artifact_github_state
FOR EACH ROW
WHEN NEW.org_id IS NULL
BEGIN
  UPDATE artifact_github_state
  SET org_id = (SELECT org_id FROM artifacts WHERE id = NEW.artifact_id)
  WHERE artifact_id = NEW.artifact_id;
END;

CREATE TRIGGER artifact_github_state_org_update_guard
BEFORE UPDATE OF org_id ON artifact_github_state
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'TENANT_MISMATCH')
  WHERE NEW.org_id IS NULL
     OR (SELECT org_id FROM artifacts WHERE id = NEW.artifact_id) IS NOT NEW.org_id;
END;

CREATE TRIGGER typed_handoff_validate BEFORE INSERT ON typed_task_handoffs BEGIN
  SELECT RAISE(ABORT,'HANDOFF_EVIDENCE_INVALID') WHERE NOT EXISTS (
    SELECT 1 FROM task_plan_nodes n
    JOIN tasks t ON (t.org_id,t.id,t.room_id)=(n.org_id,n.task_id,n.room_id)
    JOIN artifacts a ON (a.org_id,a.task_id,a.room_id)=(t.org_id,t.id,t.room_id)
    JOIN artifact_versions v ON (v.org_id,v.artifact_id,v.version)=(a.org_id,a.id,a.canonical_version)
    WHERE (t.org_id,t.id,t.room_id)=(NEW.org_id,NEW.task_id,NEW.room_id) AND t.assignee_id=NEW.submitter
      AND t.state='WORKING' AND t.version+1=NEW.task_version AND a.creator_type='employee' AND a.creator_id=NEW.submitter
      AND (a.id,v.version,v.sha256)=(NEW.artifact_id,NEW.artifact_version,NEW.sha256)
      AND (
        (NEW.kind='file' AND NOT EXISTS(SELECT 1 FROM artifact_github_state g WHERE g.artifact_id=a.id)
         AND ((n.work_kind='coding' AND v.media_type IN ('text/plain','text/markdown','application/json'))
         OR (n.work_kind='media' AND v.media_type IN ('image/png','image/jpeg','image/webp','audio/mpeg','video/mp4'))
         OR (n.work_kind='support' AND v.media_type IN ('text/plain','text/markdown'))))
        OR (NEW.kind='github_pr' AND n.work_kind='coding' AND EXISTS(
          SELECT 1 FROM artifact_github_state g WHERE g.artifact_id=a.id AND g.lease_check='ok' AND g.head_sha=NEW.pr_head))
      )
  );
END;

CREATE TRIGGER typed_handoff_gate BEFORE UPDATE OF state ON tasks
WHEN NEW.state IN ('REVIEW','APPROVED','COMPLETED') AND OLD.state!=NEW.state
  AND EXISTS(SELECT 1 FROM task_plan_nodes n WHERE n.org_id=NEW.org_id AND n.task_id=NEW.id AND n.work_kind IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT,'HANDOFF_EVIDENCE_INVALID') WHERE NOT EXISTS (
    SELECT 1 FROM typed_task_handoffs h JOIN artifacts a ON a.org_id=h.org_id AND a.id=h.artifact_id
    JOIN artifact_versions v ON (v.org_id,v.artifact_id,v.version)=(a.org_id,a.id,a.canonical_version)
    WHERE (h.org_id,h.task_id,h.room_id)=(NEW.org_id,NEW.id,NEW.room_id)
      AND h.task_version=(SELECT max(x.task_version) FROM typed_task_handoffs x WHERE x.org_id=h.org_id AND x.task_id=h.task_id)
      AND h.submitter=NEW.assignee_id AND h.artifact_version=v.version AND h.sha256=v.sha256
      AND (h.kind='file' OR EXISTS(SELECT 1 FROM artifact_github_state g WHERE g.artifact_id=a.id AND g.head_sha=h.pr_head AND g.lease_check='ok' AND (NEW.state='REVIEW' OR g.ci_state='success')))
      AND ((NEW.state='REVIEW' AND h.task_version=NEW.version AND h.approved_by IS NULL)
           OR (NEW.state!='REVIEW' AND h.approved_by IS NOT NULL))
  );
END;

ALTER TABLE mcp_oauth_grants
  ADD COLUMN last_polled_at TEXT;
