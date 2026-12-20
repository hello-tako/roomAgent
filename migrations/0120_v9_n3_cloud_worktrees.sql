-- Rollback: DROP INDEX IF EXISTS idx_v9_cloud_worktrees_org_artifact_created; DROP INDEX IF EXISTS idx_v9_cloud_worktrees_org_task_created; DROP INDEX IF EXISTS idx_v9_cloud_worktrees_org_room_created; DROP TABLE IF EXISTS v9_cloud_worktrees;
-- Wave N3 (0120): Kumiro Cloud Worktrees (Network-Isolated Sandboxes + File Lease Guard + Sandbox Verified SHA-256 Receipts).

CREATE TABLE IF NOT EXISTS v9_cloud_worktrees (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  task_id TEXT REFERENCES tasks(id),
  artifact_id TEXT REFERENCES artifacts(id),
  employee_id TEXT NOT NULL,
  repo_slug TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  base_sha TEXT,
  target_paths_json TEXT NOT NULL DEFAULT '[]',
  command TEXT NOT NULL,
  network_policy TEXT NOT NULL DEFAULT 'isolated_no_internet' CHECK (network_policy IN ('isolated_no_internet')),
  adapter TEXT NOT NULL CHECK (adapter IN ('cloudflare_container', 'cloudflare_sandbox', 'mock')),
  plan_tier TEXT NOT NULL CHECK (plan_tier IN ('pro', 'team')),
  lease_status TEXT NOT NULL CHECK (lease_status IN ('verified', 'not_required', 'conflict')),
  status TEXT NOT NULL CHECK (status IN ('completed', 'failed', 'denied')),
  exit_code INTEGER NOT NULL,
  stdout_log TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  verified_receipt_sha256 TEXT,
  parent_worktree_id TEXT REFERENCES v9_cloud_worktrees(id),
  triggered_by_type TEXT NOT NULL CHECK (triggered_by_type IN ('human', 'employee')),
  triggered_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_cloud_worktrees_org_room_created
  ON v9_cloud_worktrees (org_id, room_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_v9_cloud_worktrees_org_task_created
  ON v9_cloud_worktrees (org_id, task_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_v9_cloud_worktrees_org_artifact_created
  ON v9_cloud_worktrees (org_id, artifact_id, created_at DESC);
