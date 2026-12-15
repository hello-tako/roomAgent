-- Rollback: DROP TABLE IF EXISTS agent_directory_profiles;
CREATE TABLE IF NOT EXISTS agent_directory_profiles (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  slug TEXT NOT NULL,
  display_name TEXT NOT NULL,
  provider TEXT NOT NULL,
  logo_slug TEXT NOT NULL,
  transport_mode TEXT NOT NULL CHECK (transport_mode IN ('mcp_oauth', 'a2a', 'webhook', 'cli_bridge', 'hosted_runner')),
  skills_json TEXT NOT NULL DEFAULT '[]',
  tools_json TEXT NOT NULL DEFAULT '[]',
  est_cost_per_1k_cents INTEGER NOT NULL DEFAULT 1 CHECK (est_cost_per_1k_cents >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  endpoint_url TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, slug)
);
