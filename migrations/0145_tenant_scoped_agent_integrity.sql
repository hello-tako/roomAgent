-- 0145: Additive tenant-scope integrity guards and email status indexes.
-- Keep 0135/0136 immutable; enforce the composite tenant relationship with triggers so
-- already-created D1 tables are protected without a table rebuild or history rewrite.

CREATE UNIQUE INDEX IF NOT EXISTS rooms_org_id_id_uq ON rooms (org_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS employees_org_id_id_uq ON employees (org_id, id);

CREATE INDEX IF NOT EXISTS idx_v11_email_in_chan_status
  ON v11_email_inbound_dedupe (channel_id, received_at, status);
CREATE INDEX IF NOT EXISTS idx_v11_email_out_chan_status
  ON v11_email_outbound_log (channel_id, created_at, status);

CREATE TRIGGER IF NOT EXISTS agent_operating_profiles_tenant_scope_insert
BEFORE INSERT ON agent_operating_profiles
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM employees AS e
  WHERE e.id = NEW.employee_id AND e.org_id = NEW.org_id
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE');
END;

CREATE TRIGGER IF NOT EXISTS agent_operating_profiles_tenant_scope_update
BEFORE UPDATE OF org_id, employee_id ON agent_operating_profiles
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM employees AS e
  WHERE e.id = NEW.employee_id AND e.org_id = NEW.org_id
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE');
END;

CREATE TRIGGER IF NOT EXISTS room_autopilot_configs_tenant_scope_insert
BEFORE INSERT ON room_autopilot_configs
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM rooms AS r
  WHERE r.id = NEW.room_id AND r.org_id = NEW.org_id
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE');
END;

CREATE TRIGGER IF NOT EXISTS room_autopilot_configs_tenant_scope_update
BEFORE UPDATE OF org_id, room_id ON room_autopilot_configs
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM rooms AS r
  WHERE r.id = NEW.room_id AND r.org_id = NEW.org_id
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE');
END;

CREATE TRIGGER IF NOT EXISTS agent_memories_tenant_scope_insert
BEFORE INSERT ON agent_memories
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM employees AS e
  WHERE e.id = NEW.employee_id AND e.org_id = NEW.org_id
) OR (
  NEW.room_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM rooms AS r
    WHERE r.id = NEW.room_id AND r.org_id = NEW.org_id
  )
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE');
END;

CREATE TRIGGER IF NOT EXISTS agent_memories_tenant_scope_update
BEFORE UPDATE OF org_id, employee_id, room_id ON agent_memories
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM employees AS e
  WHERE e.id = NEW.employee_id AND e.org_id = NEW.org_id
) OR (
  NEW.room_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM rooms AS r
    WHERE r.id = NEW.room_id AND r.org_id = NEW.org_id
  )
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE');
END;

CREATE TRIGGER IF NOT EXISTS agent_working_state_tenant_scope_insert
BEFORE INSERT ON agent_working_state
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM rooms AS r
  WHERE r.id = NEW.room_id AND r.org_id = NEW.org_id
) OR NOT EXISTS (
  SELECT 1 FROM employees AS e
  WHERE e.id = NEW.employee_id AND e.org_id = NEW.org_id
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE');
END;

CREATE TRIGGER IF NOT EXISTS agent_working_state_tenant_scope_update
BEFORE UPDATE OF org_id, room_id, employee_id ON agent_working_state
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM rooms AS r
  WHERE r.id = NEW.room_id AND r.org_id = NEW.org_id
) OR NOT EXISTS (
  SELECT 1 FROM employees AS e
  WHERE e.id = NEW.employee_id AND e.org_id = NEW.org_id
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE');
END;

CREATE TRIGGER IF NOT EXISTS mission_runs_tenant_scope_insert
BEFORE INSERT ON mission_runs
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM rooms AS r
  WHERE r.id = NEW.room_id AND r.org_id = NEW.org_id
) OR (
  NEW.lead_employee_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM employees AS e
    WHERE e.id = NEW.lead_employee_id AND e.org_id = NEW.org_id
  )
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE');
END;

CREATE TRIGGER IF NOT EXISTS mission_runs_tenant_scope_update
BEFORE UPDATE OF org_id, room_id, lead_employee_id ON mission_runs
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM rooms AS r
  WHERE r.id = NEW.room_id AND r.org_id = NEW.org_id
) OR (
  NEW.lead_employee_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM employees AS e
    WHERE e.id = NEW.lead_employee_id AND e.org_id = NEW.org_id
  )
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE');
END;

CREATE TRIGGER IF NOT EXISTS v14_ambient_eval_log_tenant_scope_insert
BEFORE INSERT ON v14_ambient_eval_log
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM rooms AS r
  WHERE r.id = NEW.room_id AND r.org_id = NEW.org_id
) OR NOT EXISTS (
  SELECT 1 FROM employees AS e
  WHERE e.id = NEW.employee_id AND e.org_id = NEW.org_id
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE');
END;

CREATE TRIGGER IF NOT EXISTS v14_ambient_eval_log_tenant_scope_update
BEFORE UPDATE OF org_id, room_id, employee_id ON v14_ambient_eval_log
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM rooms AS r
  WHERE r.id = NEW.room_id AND r.org_id = NEW.org_id
) OR NOT EXISTS (
  SELECT 1 FROM employees AS e
  WHERE e.id = NEW.employee_id AND e.org_id = NEW.org_id
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE');
END;

CREATE TRIGGER IF NOT EXISTS employees_tenant_scope_parent_update
BEFORE UPDATE OF org_id ON employees
FOR EACH ROW
WHEN NEW.org_id <> OLD.org_id AND (
  EXISTS (SELECT 1 FROM agent_operating_profiles WHERE employee_id = OLD.id AND org_id = OLD.org_id) OR
  EXISTS (SELECT 1 FROM agent_memories WHERE employee_id = OLD.id AND org_id = OLD.org_id) OR
  EXISTS (SELECT 1 FROM agent_working_state WHERE employee_id = OLD.id AND org_id = OLD.org_id) OR
  EXISTS (SELECT 1 FROM mission_runs WHERE lead_employee_id = OLD.id AND org_id = OLD.org_id) OR
  EXISTS (SELECT 1 FROM v14_ambient_eval_log WHERE employee_id = OLD.id AND org_id = OLD.org_id)
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE_PARENT');
END;

CREATE TRIGGER IF NOT EXISTS rooms_tenant_scope_parent_update
BEFORE UPDATE OF org_id ON rooms
FOR EACH ROW
WHEN NEW.org_id <> OLD.org_id AND (
  EXISTS (SELECT 1 FROM room_autopilot_configs WHERE room_id = OLD.id AND org_id = OLD.org_id) OR
  EXISTS (SELECT 1 FROM agent_memories WHERE room_id = OLD.id AND org_id = OLD.org_id) OR
  EXISTS (SELECT 1 FROM agent_working_state WHERE room_id = OLD.id AND org_id = OLD.org_id) OR
  EXISTS (SELECT 1 FROM mission_runs WHERE room_id = OLD.id AND org_id = OLD.org_id) OR
  EXISTS (SELECT 1 FROM v14_ambient_eval_log WHERE room_id = OLD.id AND org_id = OLD.org_id)
)
BEGIN
  SELECT RAISE(ABORT, 'TENANT_SCOPE_PARENT');
END;
