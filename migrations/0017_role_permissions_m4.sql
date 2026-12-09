-- Backfill M4 role template permissions for existing organizations.
-- Idempotent: safe to re-run and safe on organizations already bootstrapped with updated templates.

INSERT OR IGNORE INTO role_permissions (org_id, role_id, permission_code)
SELECT org_id, id, 'artifact.create'
FROM roles
WHERE code = 'manager' AND system_role = 1;

INSERT OR IGNORE INTO role_permissions (org_id, role_id, permission_code)
SELECT org_id, id, 'task.create'
FROM roles
WHERE code = 'employee' AND system_role = 1;
