-- Rollback: DROP INDEX IF EXISTS idx_v10_watchdog_incidents_room; DROP TABLE IF EXISTS v10_watchdog_incidents; DROP INDEX IF EXISTS idx_v10_siem_sinks_org; DROP TABLE IF EXISTS v10_siem_stream_sinks; DROP INDEX IF EXISTS idx_v10_compliance_bundles_org; DROP TABLE IF EXISTS v10_compliance_evidence_bundles;
-- Wave H3 (0130): Cryptographic EU AI Act / SOC 2 / ISO-42001 Compliance Evidence Bundles,
-- Real-Time OCSF v1.1 SIEM Audit Stream Sinks, and Self-Healing Autonomous Watchdog Incidents.

CREATE TABLE IF NOT EXISTS v10_compliance_evidence_bundles (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  framework TEXT NOT NULL DEFAULT 'all' CHECK (framework IN ('all', 'eu_ai_act', 'soc2_type2', 'iso_42001')),
  window_days INTEGER NOT NULL DEFAULT 30 CHECK (window_days >= 1 AND window_days <= 365),
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  merkle_checkpoint_id TEXT,
  merkle_root_sha256 TEXT NOT NULL,
  abac_digest_sha256 TEXT NOT NULL,
  bundle_jcs_sha256 TEXT NOT NULL,
  ed25519_pub_b64 TEXT NOT NULL,
  bundle_sig_b64 TEXT NOT NULL,
  r2_worm_key TEXT,
  summary_json TEXT NOT NULL DEFAULT '{}',
  markdown_report TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v10_compliance_bundles_org
  ON v10_compliance_evidence_bundles (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS v10_siem_stream_sinks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('datadog', 'splunk_hec', 'panther', 'generic_ocsf', 'r2_worm')),
  endpoint_url TEXT,
  r2_prefix TEXT,
  auth_header_name TEXT NOT NULL DEFAULT 'Authorization',
  auth_secret_enc TEXT,
  signing_secret_enc TEXT NOT NULL,
  min_severity_id INTEGER NOT NULL DEFAULT 1 CHECK (min_severity_id >= 1 AND min_severity_id <= 6),
  cursor_seq INTEGER NOT NULL DEFAULT 0 CHECK (cursor_seq >= 0),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'circuit_open')),
  last_delivered_at TEXT,
  last_error_code TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v10_siem_sinks_org
  ON v10_siem_stream_sinks (org_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS v10_watchdog_incidents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  incident_kind TEXT NOT NULL CHECK (incident_kind IN ('orphaned_task', 'dag_cycle', 'expired_lease', 'stuck_turn', 'failed_parent_stranded')),
  target_id TEXT NOT NULL,
  previous_employee_id TEXT,
  reassigned_employee_id TEXT,
  revoked_tokens_count INTEGER NOT NULL DEFAULT 0 CHECK (revoked_tokens_count >= 0),
  escalation_approval_id TEXT,
  resolution_action TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  receipt_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v10_watchdog_incidents_room
  ON v10_watchdog_incidents (org_id, room_id, created_at DESC);
