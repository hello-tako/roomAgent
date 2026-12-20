-- Rollback: DROP INDEX IF EXISTS idx_rate_limit_policies_scope_active; DROP INDEX IF EXISTS idx_hosted_runner_runs_org_emp_period; DROP INDEX IF EXISTS idx_hosted_runner_runs_org_room_period;
CREATE INDEX IF NOT EXISTS idx_hosted_runner_runs_org_room_period
  ON hosted_runner_runs(org_id, room_id, period_key);

CREATE INDEX IF NOT EXISTS idx_hosted_runner_runs_org_emp_period
  ON hosted_runner_runs(org_id, employee_id, period_key);

CREATE INDEX IF NOT EXISTS idx_rate_limit_policies_scope_active
  ON rate_limit_policies(scope_type, scope_id);
