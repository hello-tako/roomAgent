-- Archived rooms with no deletion timestamp are retained indefinitely.
ALTER TABLE rooms ADD COLUMN deleted_at_ms INTEGER
  CHECK (deleted_at_ms IS NULL OR (status='archived' AND deleted_at_ms >= 0));
CREATE INDEX rooms_purge_due ON rooms(deleted_at_ms) WHERE deleted_at_ms IS NOT NULL;

-- An in-flight sweep may already have removed external data. Never reopen its room.
CREATE TRIGGER rooms_deletion_final BEFORE UPDATE ON rooms
WHEN OLD.deleted_at_ms IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'ROOM_DELETED');
END;

-- Commit projection cleanup together with the guarded room delete. Keep immutable
-- events, artifacts, reviews, approvals, workflows and the runner cost ledger.
CREATE TRIGGER rooms_purge BEFORE DELETE ON rooms WHEN OLD.deleted_at_ms IS NOT NULL
BEGIN
  DELETE FROM push_delivery_dead_letters WHERE org_id=OLD.org_id AND json_valid(payload_json)
    AND (json_extract(payload_json,'$.room_id')=OLD.id OR json_extract(payload_json,'$.payload.room_id')=OLD.id);
  DELETE FROM chat_bridge_inbound_messages WHERE org_id=OLD.org_id AND bridge_id IN
    (SELECT id FROM chat_app_bridges WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM chat_app_bridges WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM inbound_webhook_hooks WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM a2a_tasks WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM leases WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM room_memory WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM room_memberships WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM room_sequences WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM room_participant_modes WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM typed_task_handoffs WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM task_plan_nodes WHERE org_id=OLD.org_id AND room_id=OLD.id;
  DELETE FROM task_dependency_waivers WHERE org_id=OLD.org_id AND task_id IN
    (SELECT id FROM tasks WHERE org_id=OLD.org_id AND room_id=OLD.id);
  DELETE FROM task_dependencies WHERE org_id=OLD.org_id AND task_id IN
    (SELECT id FROM tasks WHERE org_id=OLD.org_id AND room_id=OLD.id);

  -- Keep only the task identities required by governance and surviving DAG edges.
  DELETE FROM tasks WHERE org_id=OLD.org_id AND room_id=OLD.id
    AND NOT EXISTS (SELECT 1 FROM workflow_start_claims WHERE task_id=tasks.id)
    AND NOT EXISTS (SELECT 1 FROM workflow_run_resolutions WHERE task_id=tasks.id)
    AND NOT EXISTS (SELECT 1 FROM github_merge_attempts WHERE task_id=tasks.id)
    AND NOT EXISTS (SELECT 1 FROM github_merge_events WHERE task_id=tasks.id)
    AND NOT EXISTS (SELECT 1 FROM task_dependencies WHERE depends_on=tasks.id);
  UPDATE tasks SET title='[deleted]', objective='', pause_reason=NULL
    WHERE org_id=OLD.org_id AND room_id=OLD.id;
END;

-- V6 quota rollback only updates status and must not generate V7 activity.
CREATE TRIGGER room_closed AFTER UPDATE OF deleted_at_ms ON rooms
WHEN NEW.status='archived' AND OLD.status='active' BEGIN
  INSERT INTO room_activity(org_id,room_id,actor_id,action,subject)
    SELECT NEW.org_id,NEW.id,created_by_user_id,CASE WHEN NEW.deleted_at_ms IS NULL
      THEN 'room.archived' ELSE 'room.deleted' END,NEW.id FROM organizations WHERE id=NEW.org_id;
END;

CREATE VIEW room_summary_runners AS
SELECT b.*, o.created_by_user_id AS owner
FROM room_budgets b
JOIN organizations o ON o.id=b.org_id AND o.status='active'
JOIN rooms r ON r.org_id=b.org_id AND r.id=b.room_id AND r.status='active'
JOIN employees e ON e.org_id=b.org_id AND e.id=b.summary_employee_id AND e.status='active'
JOIN room_memberships m ON m.org_id=b.org_id AND m.room_id=b.room_id AND m.employee_id=e.id AND m.status='active'
JOIN hosted_agent_runners h ON h.org_id=b.org_id AND h.employee_id=e.id AND h.status='active'
LEFT JOIN platform_org_controls p ON p.org_id=b.org_id
WHERE b.monthly_budget_cents>0 AND h.monthly_budget_cents>0
  AND COALESCE(p.locked,0)=0 AND COALESCE(p.memory,1)=1
  AND NOT EXISTS (SELECT 1 FROM room_roles a WHERE a.org_id=b.org_id AND a.room_id=b.room_id
    AND a.actor_type='employee' AND a.actor_id=e.id AND a.role='agent_readonly');
