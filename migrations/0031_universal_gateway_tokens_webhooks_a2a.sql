-- Wave 3: Universal Agent Gateway (Scoped Bot PATs, MCP OAuth 2.1 + DCR + Device Flow,
-- Outbound/Inbound Signed Webhooks, and A2A 1.0 Task Bridge).
-- Every table is strictly tenant-scoped by org_id (except global pre-bind OAuth clients/grants).

CREATE TABLE gateway_tokens (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human', 'employee')),
  actor_id TEXT NOT NULL,
  token_kind TEXT NOT NULL CHECK (token_kind IN ('bot_pat', 'oauth_access', 'oauth_refresh')),
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  client_id TEXT,
  name TEXT NOT NULL DEFAULT '',
  expires_at TEXT,
  revoked_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX gateway_tokens_org_actor_idx
  ON gateway_tokens (org_id, actor_type, actor_id, token_kind);
CREATE INDEX gateway_tokens_prefix_idx
  ON gateway_tokens (token_prefix);
CREATE INDEX gateway_tokens_active_expires_idx
  ON gateway_tokens (expires_at)
  WHERE revoked_at IS NULL;

CREATE TABLE mcp_oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  client_type TEXT NOT NULL DEFAULT 'public' CHECK (client_type IN ('public', 'confidential')),
  redirect_uris_json TEXT NOT NULL DEFAULT '[]',
  grant_types_json TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]',
  is_dcr INTEGER NOT NULL DEFAULT 0 CHECK (is_dcr IN (0, 1)),
  dcr_ip_hash TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX mcp_oauth_clients_dcr_exp_idx
  ON mcp_oauth_clients (is_dcr, expires_at);

CREATE TABLE mcp_oauth_grants (
  id TEXT PRIMARY KEY,
  grant_kind TEXT NOT NULL CHECK (grant_kind IN ('auth_code', 'device_code')),
  client_id TEXT NOT NULL REFERENCES mcp_oauth_clients (client_id) ON DELETE CASCADE,
  org_id TEXT REFERENCES organizations (id),
  actor_type TEXT CHECK (actor_type IS NULL OR actor_type IN ('human', 'employee')),
  actor_id TEXT,
  code_hash TEXT NOT NULL UNIQUE,
  user_code_hash TEXT UNIQUE,
  code_challenge TEXT,
  code_challenge_method TEXT CHECK (code_challenge_method IS NULL OR code_challenge_method = 'S256'),
  redirect_uri TEXT,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'denied', 'consumed', 'expired')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX mcp_oauth_grants_status_exp_idx
  ON mcp_oauth_grants (status, expires_at);

CREATE TABLE webhook_endpoints (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  url TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  signing_secret TEXT NOT NULL,
  events_json TEXT NOT NULL DEFAULT '["*"]',
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused', 'disabled_circuit')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX webhook_endpoints_org_status_idx
  ON webhook_endpoints (org_id, status);

CREATE TABLE webhook_deliveries (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints (id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('delivered', 'failed', 'blocked_ssrf')),
  attempt_count INTEGER NOT NULL DEFAULT 1,
  last_http_status INTEGER,
  last_error TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX webhook_deliveries_org_created_idx
  ON webhook_deliveries (org_id, created_at);
CREATE INDEX webhook_deliveries_endpoint_idx
  ON webhook_deliveries (endpoint_id, created_at);

CREATE TABLE inbound_webhook_hooks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL,
  name TEXT NOT NULL,
  signing_secret TEXT NOT NULL,
  target_action TEXT NOT NULL DEFAULT 'room.message'
    CHECK (target_action IN ('room.message', 'task.create')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX inbound_webhook_hooks_org_idx
  ON inbound_webhook_hooks (org_id, status);

CREATE TABLE a2a_tasks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT,
  task_id TEXT,
  employee_id TEXT NOT NULL,
  context_id TEXT,
  state TEXT NOT NULL
    CHECK (state IN ('submitted', 'working', 'input-required', 'completed', 'canceled', 'failed', 'rejected')),
  push_url TEXT,
  push_token_hash TEXT,
  last_message_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX a2a_tasks_org_state_idx
  ON a2a_tasks (org_id, state, updated_at);
CREATE INDEX a2a_tasks_org_employee_idx
  ON a2a_tasks (org_id, employee_id);
