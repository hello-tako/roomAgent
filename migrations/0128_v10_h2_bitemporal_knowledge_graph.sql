-- Rollback: DROP INDEX IF EXISTS idx_v10_kg_pins_node; DROP TABLE IF EXISTS v10_kg_provenance_pins; DROP INDEX IF EXISTS idx_v10_kg_conflicts_org_room; DROP TABLE IF EXISTS v10_kg_conflicts; DROP INDEX IF EXISTS idx_v10_kg_edges_dst; DROP INDEX IF EXISTS idx_v10_kg_edges_src; DROP TABLE IF EXISTS v10_kg_edges; DROP INDEX IF EXISTS idx_v10_kg_nodes_scope; DROP TABLE IF EXISTS v10_kg_nodes;
-- Wave H2 (0128): Bi-Temporal Scoped Knowledge Graph Memory v2, Directed Semantic Triples,
-- Write-Time Contradiction Detection, and Cryptographic Provenance Pinning.

CREATE TABLE IF NOT EXISTS v10_kg_nodes (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  department_id TEXT,
  room_id TEXT REFERENCES rooms(id),
  scope_level TEXT NOT NULL DEFAULT 'room' CHECK (scope_level IN ('room', 'department', 'org')),
  kind TEXT NOT NULL CHECK (kind IN ('decision', 'constraint', 'incident', 'architecture_adr', 'glossary', 'fact', 'summary')),
  key_slug TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  attributes_json TEXT NOT NULL DEFAULT '{}',
  data_classification TEXT NOT NULL DEFAULT 'internal' CHECK (data_classification IN ('public', 'internal', 'confidential', 'restricted')),
  agency_client_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'disputed', 'archived')),
  stale_provenance INTEGER NOT NULL DEFAULT 0 CHECK (stale_provenance IN (0, 1)),
  valid_from TEXT NOT NULL,
  valid_until TEXT,
  created_by_type TEXT NOT NULL CHECK (created_by_type IN ('human', 'employee', 'system')),
  created_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v10_kg_nodes_scope
  ON v10_kg_nodes (org_id, scope_level, status, kind, key_slug);

CREATE TABLE IF NOT EXISTS v10_kg_edges (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  src_node_id TEXT NOT NULL REFERENCES v10_kg_nodes(id) ON DELETE CASCADE,
  predicate TEXT NOT NULL CHECK (predicate IN ('supersedes', 'contradicts', 'enforces_adr', 'caused_by_incident', 'blocks', 'defines_term', 'derived_from')),
  dst_node_id TEXT NOT NULL REFERENCES v10_kg_nodes(id) ON DELETE CASCADE,
  confidence INTEGER NOT NULL DEFAULT 100 CHECK (confidence >= 1 AND confidence <= 100),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  valid_from TEXT NOT NULL,
  valid_until TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, src_node_id, predicate, dst_node_id)
);

CREATE INDEX IF NOT EXISTS idx_v10_kg_edges_src
  ON v10_kg_edges (org_id, src_node_id, predicate);

CREATE INDEX IF NOT EXISTS idx_v10_kg_edges_dst
  ON v10_kg_edges (org_id, dst_node_id, predicate);

CREATE TABLE IF NOT EXISTS v10_kg_conflicts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT REFERENCES rooms(id),
  existing_node_id TEXT NOT NULL REFERENCES v10_kg_nodes(id) ON DELETE CASCADE,
  challenger_node_id TEXT NOT NULL REFERENCES v10_kg_nodes(id) ON DELETE CASCADE,
  conflict_kind TEXT NOT NULL CHECK (conflict_kind IN ('polarity_inversion', 'key_collision', 'glob_rule_conflict', 'glossary_mismatch')),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  winning_node_id TEXT,
  resolution_rationale TEXT,
  resolved_by TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v10_kg_conflicts_org_room
  ON v10_kg_conflicts (org_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS v10_kg_provenance_pins (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  node_id TEXT NOT NULL REFERENCES v10_kg_nodes(id) ON DELETE CASCADE,
  room_id TEXT REFERENCES rooms(id),
  event_seqs_json TEXT NOT NULL DEFAULT '[]',
  task_id TEXT,
  artifact_id TEXT,
  artifact_version INTEGER,
  artifact_sha256 TEXT,
  worktree_receipt_sha256 TEXT,
  research_source_id TEXT,
  pin_digest_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v10_kg_pins_node
  ON v10_kg_provenance_pins (org_id, node_id, created_at DESC);
