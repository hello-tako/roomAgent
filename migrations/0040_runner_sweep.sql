CREATE INDEX IF NOT EXISTS hosted_runner_runs_status_created_idx
  ON hosted_runner_runs (status, created_at);
