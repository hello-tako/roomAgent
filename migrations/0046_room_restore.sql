-- Supersedes 0044: keep only minimal audit records and a single room.deleted event.
-- An outstanding claim fences restore across retries, including partial R2 deletion.
CREATE TABLE room_purge_jobs (
  org_id TEXT NOT NULL, room_id TEXT NOT NULL, started_ms INTEGER NOT NULL,
  due_ms INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 1,
  after_employee TEXT NOT NULL DEFAULT '', finalizing INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(org_id,room_id),
  FOREIGN KEY(org_id,room_id) REFERENCES rooms(org_id,id) ON DELETE CASCADE
);
CREATE VIEW claimed_room_purges AS
  SELECT j.* FROM room_purge_jobs j JOIN rooms r ON r.org_id=j.org_id AND r.id=j.room_id
  WHERE r.status='archived' AND r.deleted_at_ms<=j.started_ms-2592000000;

DROP TRIGGER rooms_deletion_final;
CREATE TRIGGER rooms_deletion_final BEFORE UPDATE ON rooms
WHEN OLD.deleted_at_ms IS NOT NULL AND NOT (
  NEW.status='active' AND NEW.deleted_at_ms IS NULL AND NEW.id=OLD.id AND NEW.org_id=OLD.org_id
  AND NEW.name=OLD.name AND NEW.department_id IS OLD.department_id AND NEW.created_at=OLD.created_at
  AND OLD.deleted_at_ms>CAST(unixepoch('subsec')*1000 AS INTEGER)-2592000000
  AND NOT EXISTS (SELECT 1 FROM room_purge_jobs WHERE org_id=OLD.org_id AND room_id=OLD.id)
) BEGIN
  SELECT RAISE(ABORT,'ROOM_DELETED');
END;
CREATE TRIGGER room_restored AFTER UPDATE OF deleted_at_ms ON rooms
WHEN OLD.deleted_at_ms IS NOT NULL AND NEW.status='active' BEGIN
  INSERT INTO room_activity(org_id,room_id,actor_id,action,subject)
    SELECT NEW.org_id,NEW.id,created_by_user_id,'room.restored',NEW.id FROM organizations WHERE id=NEW.org_id;
END;

-- Nullable projection columns allow actual erasure without placeholder task/artifact IDs.
-- Keep the original tenant and shape checks for all ordinary event writes.
CREATE TABLE audit_events_v3 (
  event_id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), type TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK(actor_type IN ('human','employee')), actor_id TEXT NOT NULL,
  subject_type TEXT CHECK(subject_type IN ('task','artifact')), subject_id TEXT,
  seq INTEGER CHECK(seq BETWEEN 1 AND 1000000), occurred_at TEXT NOT NULL, recorded_at TEXT,
  authorization_decision TEXT CHECK(authorization_decision IN ('ALLOW','DENY')),
  policy_version INTEGER CHECK(policy_version BETWEEN 1 AND 1000000),
  before_digest TEXT CHECK(length(before_digest)=64 AND before_digest NOT GLOB '*[^0-9a-f]*'),
  after_digest TEXT CHECK(length(after_digest)=64 AND after_digest NOT GLOB '*[^0-9a-f]*'),
  correlation_id TEXT, causation_id TEXT CHECK(length(causation_id) BETWEEN 8 AND 80),
  CHECK ((subject_type IS NOT NULL AND subject_id IS NOT NULL AND seq IS NOT NULL AND recorded_at IS NOT NULL)
    OR (subject_type IS NULL AND subject_id IS NULL AND seq IS NULL AND recorded_at IS NULL
      AND authorization_decision IS NULL AND policy_version IS NULL AND before_digest IS NULL
      AND after_digest IS NULL AND correlation_id IS NULL AND causation_id IS NULL))
);
INSERT INTO audit_events_v3 SELECT * FROM audit_events;
DROP TABLE audit_events;
ALTER TABLE audit_events_v3 RENAME TO audit_events;
CREATE INDEX audit_events_org_idx ON audit_events(org_id,subject_id);
CREATE TRIGGER audit_events_same_org BEFORE INSERT ON audit_events BEGIN
  SELECT RAISE(ABORT,'TENANT_MISMATCH') WHERE NOT EXISTS (SELECT 1 FROM organizations WHERE id=NEW.org_id)
    OR (NEW.subject_type='task' AND (SELECT org_id FROM tasks WHERE id=NEW.subject_id) IS NOT NEW.org_id)
    OR (NEW.subject_type='artifact' AND (SELECT org_id FROM artifacts WHERE id=NEW.subject_id) IS NOT NEW.org_id)
    OR (NEW.subject_type IS NULL AND (NEW.type<>'room.deleted' OR NOT EXISTS
      (SELECT 1 FROM claimed_room_purges WHERE org_id=NEW.org_id AND finalizing=1)));
END;
CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events BEGIN
  SELECT RAISE(ABORT,'AUDIT_IMMUTABLE');
END;

-- Only the final room DELETE opens these exceptions, for its own subjects and transaction.
CREATE VIEW room_purge_subjects AS
  SELECT org_id,room_id,'task' AS kind,id FROM tasks
  UNION ALL SELECT org_id,room_id,'artifact',id FROM artifacts;
CREATE VIEW purging_subjects AS
  SELECT s.* FROM room_purge_subjects s JOIN claimed_room_purges p
    ON p.org_id=s.org_id AND p.room_id=s.room_id AND p.finalizing=1;
CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events
WHEN NEW.event_id IS NOT OLD.event_id OR NEW.org_id IS NOT OLD.org_id OR NEW.type IS NOT OLD.type
  OR NEW.actor_type IS NOT OLD.actor_type OR NEW.actor_id IS NOT OLD.actor_id
  OR NEW.occurred_at IS NOT OLD.occurred_at OR NEW.subject_type IS NOT NULL
  OR NOT EXISTS (SELECT 1 FROM purging_subjects WHERE org_id=OLD.org_id AND kind=OLD.subject_type AND id=OLD.subject_id)
BEGIN
  SELECT RAISE(ABORT,'AUDIT_IMMUTABLE');
END;
DROP TRIGGER domain_events_no_delete;
CREATE TRIGGER domain_events_no_delete BEFORE DELETE ON domain_events
WHEN NOT EXISTS (SELECT 1 FROM purging_subjects WHERE org_id=OLD.org_id AND kind=OLD.subject_type AND id=OLD.subject_id)
  AND NOT EXISTS (SELECT 1 FROM claimed_room_purges WHERE org_id=OLD.org_id AND room_id=OLD.room_id AND finalizing=1)
BEGIN
  SELECT RAISE(ABORT,'AUDIT_IMMUTABLE');
END;
DROP TRIGGER artifacts_no_delete;
CREATE TRIGGER artifacts_no_delete BEFORE DELETE ON artifacts
WHEN NOT EXISTS (SELECT 1 FROM claimed_room_purges WHERE org_id=OLD.org_id AND room_id=OLD.room_id AND finalizing=1)
BEGIN
  SELECT RAISE(ABORT,'ARTIFACT_IMMUTABLE');
END;
DROP TRIGGER artifact_versions_no_delete;
CREATE TRIGGER artifact_versions_no_delete BEFORE DELETE ON artifact_versions
WHEN NOT EXISTS (SELECT 1 FROM purging_subjects WHERE org_id=OLD.org_id AND kind='artifact' AND id=OLD.artifact_id)
BEGIN
  SELECT RAISE(ABORT,'ARTIFACT_IMMUTABLE');
END;
DROP TRIGGER reviews_no_delete;
CREATE TRIGGER reviews_no_delete BEFORE DELETE ON reviews
WHEN NOT EXISTS (SELECT 1 FROM purging_subjects WHERE org_id=OLD.org_id AND kind='artifact' AND id=OLD.artifact_id)
BEGIN
  SELECT RAISE(ABORT,'GOVERNANCE_IMMUTABLE');
END;
DROP TRIGGER approvals_no_delete;
CREATE TRIGGER approvals_no_delete BEFORE DELETE ON approvals
WHEN NOT EXISTS (SELECT 1 FROM purging_subjects WHERE org_id=OLD.org_id AND kind='artifact' AND id=OLD.artifact_id)
BEGIN
  SELECT RAISE(ABORT,'GOVERNANCE_IMMUTABLE');
END;
DROP TRIGGER workflow_start_claims_no_delete;
CREATE TRIGGER workflow_start_claims_no_delete BEFORE DELETE ON workflow_start_claims
WHEN NOT EXISTS (SELECT 1 FROM purging_subjects WHERE org_id=OLD.org_id AND kind='task' AND id=OLD.task_id)
BEGIN
  SELECT RAISE(ABORT,'WORKFLOW_IMMUTABLE');
END;
DROP TRIGGER workflow_run_resolutions_no_delete;
CREATE TRIGGER workflow_run_resolutions_no_delete BEFORE DELETE ON workflow_run_resolutions
WHEN NOT EXISTS (SELECT 1 FROM purging_subjects WHERE org_id=OLD.org_id AND kind='task' AND id=OLD.task_id)
BEGIN
  SELECT RAISE(ABORT,'AUDIT_IMMUTABLE');
END;
DROP TRIGGER workflow_runs_no_delete;
CREATE TRIGGER workflow_runs_no_delete BEFORE DELETE ON workflow_runs
WHEN NOT EXISTS (SELECT 1 FROM purging_subjects WHERE org_id=OLD.org_id AND kind='task' AND id=OLD.task_id)
BEGIN
  SELECT RAISE(ABORT,'WORKFLOW_IMMUTABLE');
END;
DROP TRIGGER github_merge_events_no_delete;
CREATE TRIGGER github_merge_events_no_delete BEFORE DELETE ON github_merge_events
WHEN NOT EXISTS (SELECT 1 FROM purging_subjects WHERE org_id=OLD.org_id AND kind='artifact' AND id=OLD.artifact_id)
BEGIN
  SELECT RAISE(ABORT,'GITHUB_AUDIT_IMMUTABLE');
END;

CREATE VIEW room_purge_blocks AS
  SELECT org_id,resource_id AS room_id,id FROM security_blocks WHERE resource_type='room'
  UNION ALL SELECT b.org_id,s.room_id,b.id FROM security_blocks b JOIN room_purge_subjects s
    ON b.org_id=s.org_id AND b.resource_type=s.kind AND b.resource_id=s.id;
CREATE VIEW room_purge_events AS
  SELECT org_id,room_id,event_id FROM domain_events WHERE room_id IS NOT NULL
  UNION ALL SELECT e.org_id,s.room_id,e.event_id FROM domain_events e JOIN room_purge_subjects s
    ON e.org_id=s.org_id AND e.subject_type=s.kind AND e.subject_id=s.id;

DROP TRIGGER rooms_purge;
CREATE TRIGGER rooms_purge BEFORE DELETE ON rooms WHEN OLD.deleted_at_ms IS NOT NULL BEGIN
  SELECT RAISE(ABORT,'ROOM_DELETED') WHERE NOT EXISTS
    (SELECT 1 FROM claimed_room_purges WHERE org_id=OLD.org_id AND room_id=OLD.id);
  UPDATE room_purge_jobs SET finalizing=1 WHERE org_id=OLD.org_id AND room_id=OLD.id;
  UPDATE audit_events SET subject_type=NULL,subject_id=NULL,seq=NULL,recorded_at=NULL,
    authorization_decision=NULL,policy_version=NULL,before_digest=NULL,after_digest=NULL,
    correlation_id=NULL,causation_id=NULL WHERE org_id=OLD.org_id AND (subject_type,subject_id) IN
    (SELECT kind,id FROM room_purge_subjects WHERE org_id=OLD.org_id AND room_id=OLD.id);
  INSERT INTO audit_events(event_id,org_id,type,actor_type,actor_id,occurred_at)
    SELECT 'evt_'||lower(hex(randomblob(16))),OLD.org_id,'room.deleted','human',created_by_user_id,
      strftime('%Y-%m-%dT%H:%M:%fZ',OLD.deleted_at_ms/1000.0,'unixepoch') FROM organizations WHERE id=OLD.org_id;

  DELETE FROM push_delivery_dead_letters WHERE org_id=OLD.org_id AND (
    event_id IN (SELECT event_id FROM room_purge_events WHERE org_id=OLD.org_id AND room_id=OLD.id)
    OR (json_valid(payload_json) AND (json_extract(payload_json,'$.room_id')=OLD.id OR json_extract(payload_json,'$.payload.room_id')=OLD.id)));
  DELETE FROM webhook_deliveries WHERE org_id=OLD.org_id AND event_id IN
    (SELECT event_id FROM room_purge_events WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM dead_letters WHERE org_id=OLD.org_id AND event_id IN
    (SELECT event_id FROM room_purge_events WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM domain_events WHERE org_id=OLD.org_id AND event_id IN
    (SELECT event_id FROM room_purge_events WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM security_overrides WHERE org_id=OLD.org_id AND block_id IN
    (SELECT id FROM room_purge_blocks WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM security_blocks WHERE org_id=OLD.org_id AND id IN
    (SELECT id FROM room_purge_blocks WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM chat_bridge_inbound_messages WHERE org_id=OLD.org_id AND bridge_id IN
    (SELECT id FROM chat_app_bridges WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM chat_app_bridges WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM inbound_webhook_hooks WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM a2a_tasks WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM hosted_runner_runs WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM leases WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM room_memory WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM room_memberships WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM room_sequences WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM room_participant_modes WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM typed_task_handoffs WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM task_plan_nodes WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM task_dependency_waivers WHERE org_id=OLD.org_id AND
    (task_id IN (SELECT id FROM tasks WHERE org_id=OLD.org_id AND room_id=OLD.id)
     OR parent_id IN (SELECT id FROM tasks WHERE org_id=OLD.org_id AND room_id=OLD.id));
  DELETE FROM task_dependencies WHERE org_id=OLD.org_id AND
    (task_id IN (SELECT id FROM tasks WHERE org_id=OLD.org_id AND room_id=OLD.id)
     OR depends_on IN (SELECT id FROM tasks WHERE org_id=OLD.org_id AND room_id=OLD.id));
  DELETE FROM workflow_run_resolutions WHERE org_id=OLD.org_id AND task_id IN
    (SELECT id FROM tasks WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM workflow_runs WHERE org_id=OLD.org_id AND task_id IN
    (SELECT id FROM tasks WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM workflow_start_claims WHERE org_id=OLD.org_id AND task_id IN
    (SELECT id FROM tasks WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM github_merge_events WHERE org_id=OLD.org_id AND artifact_id IN
    (SELECT id FROM artifacts WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM github_merge_attempts WHERE org_id=OLD.org_id AND artifact_id IN
    (SELECT id FROM artifacts WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM artifact_github_state WHERE org_id=OLD.org_id AND artifact_id IN
    (SELECT id FROM artifacts WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM reviews WHERE org_id=OLD.org_id AND artifact_id IN
    (SELECT id FROM artifacts WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM approvals WHERE org_id=OLD.org_id AND artifact_id IN
    (SELECT id FROM artifacts WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM artifact_versions WHERE org_id=OLD.org_id AND artifact_id IN
    (SELECT id FROM artifacts WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM artifacts WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM tasks WHERE org_id=OLD.org_id AND room_id=OLD.id;
END;
