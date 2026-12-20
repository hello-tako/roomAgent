-- Rollback: DROP INDEX IF EXISTS idx_v9_abac_shadow_logs_org_created; DROP TABLE IF EXISTS v9_abac_shadow_logs; DROP TABLE IF EXISTS v9_agent_capability_sandboxes; DROP INDEX IF EXISTS idx_v9_abac_policies_org_mode; DROP TABLE IF EXISTS v9_abac_policies;
-- Wave N4 (0121): 4-Tier ABAC Policy Engine (Org -> Department -> Room -> Agent Capability Sandbox),
-- SHADOW_ENFORCE audit telemetry, and 10,000-event Dry-Run Policy Simulator.

CREATE TABLE IF NOT EXISTS v9_abac_policies (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  scope_tier TEXT NOT NULL CHECK (scope_tier IN ('org', 'department', 'room', 'agent')),
  department_id TEXT REFERENCES departments(id),
  room_id TEXT REFERENCES rooms(id),
  employee_id TEXT REFERENCES employees(id),
  name TEXT NOT NULL,
  effect TEXT NOT NULL CHECK (effect IN ('FORBID', 'ESCALATE_HITL', 'PERMIT')),
  enforcement_mode TEXT NOT NULL DEFAULT 'SHADOW_ENFORCE' CHECK (enforcement_mode IN ('ENFORCE', 'SHADOW_ENFORCE', 'DISABLED')),
  actions_json TEXT NOT NULL DEFAULT '["*"]',
  conditions_json TEXT NOT NULL DEFAULT '{}',
  priority INTEGER NOT NULL DEFAULT 100,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_abac_policies_org_mode
  ON v9_abac_policies (org_id, enforcement_mode, scope_tier);

CREATE TABLE IF NOT EXISTS v9_agent_capability_sandboxes (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  employee_id TEXT NOT NULL REFERENCES employees(id),
  department_id TEXT REFERENCES departments(id),
  max_data_classification TEXT NOT NULL DEFAULT 'internal' CHECK (max_data_classification IN ('public', 'internal', 'confidential', 'restricted')),
  allowed_mcp_tools_json TEXT NOT NULL DEFAULT '["*"]',
  allowed_repo_path_globs_json TEXT NOT NULL DEFAULT '["**"]',
  egress_domain_allowlist_json TEXT NOT NULL DEFAULT '[]',
  can_delegate_to_agents INTEGER NOT NULL DEFAULT 1 CHECK (can_delegate_to_agents IN (0, 1)),
  max_spend_microcents_per_turn INTEGER NOT NULL DEFAULT 50000000 CHECK (max_spend_microcents_per_turn >= 0),
  enforcement_mode TEXT NOT NULL DEFAULT 'ENFORCE' CHECK (enforcement_mode IN ('ENFORCE', 'SHADOW_ENFORCE', 'DISABLED')),
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, employee_id)
);

CREATE TABLE IF NOT EXISTS v9_abac_shadow_logs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  matched_policy_id TEXT,
  would_decision TEXT NOT NULL CHECK (would_decision IN ('FORBID', 'ESCALATE_HITL')),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_abac_shadow_logs_org_created
  ON v9_abac_shadow_logs (org_id, created_at DESC);
