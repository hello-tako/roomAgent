-- Rollback: DROP INDEX IF EXISTS idx_w2_sandbox_room; DROP INDEX IF EXISTS idx_w2_schedules_due; DROP INDEX IF EXISTS idx_w2_risky_room_status; DROP INDEX IF EXISTS idx_w2_cost_ledger_room; DROP INDEX IF EXISTS idx_w2_dag_plans_room;
CREATE INDEX IF NOT EXISTS idx_w2_dag_plans_room ON room_dag_plans(org_id, room_id, status);
CREATE INDEX IF NOT EXISTS idx_w2_cost_ledger_room ON task_cost_ledger(org_id, room_id, task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_w2_risky_room_status ON risky_action_approvals(org_id, room_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_w2_schedules_due ON room_schedules(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_w2_sandbox_room ON sandbox_execution_runs(org_id, room_id, created_at);
