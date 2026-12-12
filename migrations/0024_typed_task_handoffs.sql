-- NULL denotes a legacy plan; no old task acquires a new completion requirement.
ALTER TABLE task_plan_nodes ADD COLUMN work_kind TEXT CHECK (work_kind IN ('coding','media','support'));
CREATE TABLE typed_task_handoffs (
  org_id TEXT NOT NULL, room_id TEXT NOT NULL, task_id TEXT NOT NULL, task_version INTEGER NOT NULL,
  artifact_id TEXT NOT NULL, artifact_version INTEGER NOT NULL, sha256 TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('file','github_pr')), submitter TEXT NOT NULL,
  pr_head TEXT, submit_key TEXT NOT NULL, approve_key TEXT, approved_by TEXT, approved_at TEXT,
  PRIMARY KEY(org_id,task_id,task_version),
  FOREIGN KEY(org_id,task_id) REFERENCES task_plan_nodes(org_id,task_id),
  FOREIGN KEY(org_id,artifact_id,artifact_version) REFERENCES artifact_versions(org_id,artifact_id,version)
);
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
