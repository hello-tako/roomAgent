-- Rollback: DROP TABLE IF EXISTS room_dag_plans;
CREATE TABLE IF NOT EXISTS room_dag_plans (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  goal TEXT NOT NULL,
  lead_actor_type TEXT NOT NULL CHECK (lead_actor_type IN ('human', 'employee')),
  lead_actor_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'materialized', 'cancelled')),
  nodes_json TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
