-- 0042 created identical rows for role assignments and explicit policy enables.
DROP TRIGGER room_roles_enable_approvals;
ALTER TABLE room_approval_policy ADD COLUMN enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1));
ALTER TABLE room_approval_policy ADD COLUMN had_roles INTEGER NOT NULL DEFAULT 0 CHECK (had_roles IN (0,1));
ALTER TABLE room_approval_policy ADD COLUMN require_outbound_approval INTEGER NOT NULL DEFAULT 0 CHECK (require_outbound_approval IN (0,1));

-- One-time import of legacy settings, including outbound-only rooms without a policy row.
-- Only positive assignments prove history: legacy removals could be no-ops.
INSERT OR IGNORE INTO room_approval_policy(org_id,room_id)
  SELECT org_id,room_id FROM room_roles
  UNION SELECT org_id,room_id FROM room_activity WHERE action IN (
    'approval.policy.enabled','approval.policy.disabled','approval.policy.outbound',
    'role.member','role.approver','role.agent_readonly');

UPDATE room_approval_policy AS p SET
  enabled=COALESCE((SELECT action='approval.policy.enabled' FROM room_activity
    WHERE org_id=p.org_id AND room_id=p.room_id AND action IN ('approval.policy.enabled','approval.policy.disabled')
    ORDER BY id DESC LIMIT 1),0),
  require_outbound_approval=COALESCE((SELECT subject='true' FROM room_activity
    WHERE org_id=p.org_id AND room_id=p.room_id AND action='approval.policy.outbound'
    ORDER BY id DESC LIMIT 1),0),
  had_roles=EXISTS(SELECT 1 FROM room_roles WHERE org_id=p.org_id AND room_id=p.room_id)
    OR EXISTS(SELECT 1 FROM room_activity WHERE org_id=p.org_id AND room_id=p.room_id
      AND action IN ('role.member','role.approver','role.agent_readonly'));

-- Role assignment (including template creation) records history without enabling policy.
CREATE TRIGGER room_roles_track_history AFTER INSERT ON room_roles BEGIN
  INSERT INTO room_approval_policy(org_id,room_id,had_roles)
    VALUES (NEW.org_id,NEW.room_id,1)
    ON CONFLICT(org_id,room_id) DO UPDATE SET had_roles=1;
END;
