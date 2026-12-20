-- Rollback: DROP INDEX IF EXISTS idx_v9_remote_mcp_routers_org; DROP TABLE IF EXISTS v9_remote_mcp_routers; DROP INDEX IF EXISTS idx_v9_figma_pins_room; DROP TABLE IF EXISTS v9_figma_frame_pins; DROP INDEX IF EXISTS idx_v9_linear_sessions_room; DROP TABLE IF EXISTS v9_linear_agent_sessions;
-- Wave N5 (0124): 2-Way Ecosystem (Linear Agent Interaction SDK Sessions, Bidirectional Figma Spatial Pins)
-- and Remote OAuth 2.1 MCP Tool Routers with ETDI Schema Pinning.

CREATE TABLE IF NOT EXISTS v9_linear_agent_sessions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  connector_id TEXT REFERENCES w5_tool_connectors(id) ON DELETE SET NULL,
  linear_session_id TEXT NOT NULL,
  linear_issue_key TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('pending', 'active', 'awaiting_input', 'completed', 'error')),
  last_event_id TEXT,
  summary TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, linear_session_id)
);

CREATE INDEX IF NOT EXISTS idx_v9_linear_sessions_room
  ON v9_linear_agent_sessions (org_id, room_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS v9_figma_frame_pins (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  frame_name TEXT NOT NULL,
  figma_node_id TEXT NOT NULL,
  x_pct REAL NOT NULL CHECK (x_pct >= 0 AND x_pct <= 100),
  y_pct REAL NOT NULL CHECK (y_pct >= 0 AND y_pct <= 100),
  comment TEXT NOT NULL,
  assignee_agent TEXT NOT NULL DEFAULT 'Claude Code',
  linear_issue_key TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_figma_pins_room
  ON v9_figma_frame_pins (org_id, room_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS v9_remote_mcp_routers (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  endpoint_url TEXT NOT NULL,
  oauth_flow TEXT NOT NULL DEFAULT 'OAuth 2.1 PKCE + DPoP',
  secret_enc TEXT,
  pinned_schema_sha256 TEXT NOT NULL,
  tools_json TEXT NOT NULL DEFAULT '[]',
  tool_count INTEGER NOT NULL DEFAULT 0 CHECK (tool_count >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'drift_blocked')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v9_remote_mcp_routers_org
  ON v9_remote_mcp_routers (org_id, status, updated_at DESC);
