-- Existing task_dependencies edges remain authoritative. These columns live in a
-- companion table so historical task rows and migration 0006 remain unchanged.
CREATE TABLE task_plan_nodes (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  plan_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  node_key TEXT NOT NULL,
  suggested_paths_json TEXT NOT NULL,
  PRIMARY KEY (org_id,task_id),
  UNIQUE (org_id,plan_id,node_key)
);
CREATE INDEX task_plan_nodes_lookup ON task_plan_nodes(org_id,room_id,plan_id);
CREATE INDEX task_dependencies_parent ON task_dependencies(org_id,depends_on);
CREATE TABLE task_dependency_waivers (
  org_id TEXT NOT NULL, task_id TEXT NOT NULL, parent_id TEXT NOT NULL,
  PRIMARY KEY(org_id,task_id,parent_id),
  FOREIGN KEY(org_id,task_id,parent_id) REFERENCES task_dependencies(org_id,task_id,depends_on)
);
