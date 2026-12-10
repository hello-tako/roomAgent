-- GitHub App installation/link state, webhook replay protection, and artifact gate projection.

CREATE TABLE github_installations (
  org_id TEXT NOT NULL REFERENCES organizations (id),
  installation_id TEXT NOT NULL,
  account_login TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (org_id, installation_id),
  UNIQUE (installation_id)
);

CREATE INDEX github_installations_org_idx
  ON github_installations (org_id, revoked_at);

CREATE TABLE org_repos (
  org_id TEXT NOT NULL REFERENCES organizations (id),
  repo_full_name TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  default_branch TEXT NOT NULL,
  linked_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, repo_full_name),
  FOREIGN KEY (org_id, installation_id)
    REFERENCES github_installations (org_id, installation_id)
);

CREATE INDEX org_repos_installation_idx
  ON org_repos (org_id, installation_id);

CREATE TABLE github_deliveries (
  delivery_id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE INDEX github_deliveries_received_idx
  ON github_deliveries (received_at);

CREATE TABLE artifact_github_state (
  artifact_id TEXT PRIMARY KEY REFERENCES artifacts (id),
  repo_full_name TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL,
  ci_state TEXT NOT NULL DEFAULT 'unknown'
    CHECK (ci_state IN ('pending', 'success', 'failure', 'unknown')),
  review_state TEXT NOT NULL DEFAULT 'unknown',
  mergeable INTEGER CHECK (mergeable IS NULL OR mergeable IN (0, 1)),
  lease_check TEXT NOT NULL DEFAULT 'unchecked'
    CHECK (lease_check IN ('ok', 'violation', 'unchecked')),
  violation_paths_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  UNIQUE (repo_full_name, pr_number)
);

CREATE INDEX artifact_github_state_repo_idx
  ON artifact_github_state (repo_full_name, pr_number);

CREATE TABLE github_audit_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human', 'employee')),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('repo.linked', 'repo.unlinked')),
  repo_full_name TEXT NOT NULL,
  installation_id TEXT,
  occurred_at TEXT NOT NULL
);

CREATE INDEX github_audit_events_org_idx
  ON github_audit_events (org_id, occurred_at, event_id);

CREATE TABLE github_merge_attempts (
  artifact_id TEXT PRIMARY KEY REFERENCES artifacts (id),
  org_id TEXT NOT NULL REFERENCES organizations (id),
  task_id TEXT NOT NULL REFERENCES tasks (id),
  repo_full_name TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'merged')),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human', 'employee')),
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX github_merge_attempts_org_idx
  ON github_merge_attempts (org_id, state, updated_at);

CREATE TRIGGER github_merge_attempts_same_org
BEFORE INSERT ON github_merge_attempts
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'TENANT_MISMATCH')
  WHERE (SELECT org_id FROM artifacts WHERE id = NEW.artifact_id) IS NOT NEW.org_id
     OR (SELECT org_id FROM tasks WHERE id = NEW.task_id) IS NOT NEW.org_id
     OR (
       NEW.actor_type = 'employee'
       AND (SELECT org_id FROM employees WHERE id = NEW.actor_id) IS NOT NEW.org_id
     )
     OR (
       NEW.actor_type = 'human'
       AND (SELECT id FROM human_users WHERE id = NEW.actor_id) IS NULL
     );
END;

CREATE TABLE github_merge_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  artifact_id TEXT NOT NULL REFERENCES artifacts (id),
  task_id TEXT NOT NULL REFERENCES tasks (id),
  repo_full_name TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human', 'employee')),
  actor_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  UNIQUE (artifact_id)
);

CREATE INDEX github_merge_events_org_idx
  ON github_merge_events (org_id, occurred_at, event_id);

CREATE TRIGGER github_merge_events_same_org
BEFORE INSERT ON github_merge_events
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'TENANT_MISMATCH')
  WHERE (SELECT org_id FROM artifacts WHERE id = NEW.artifact_id) IS NOT NEW.org_id
     OR (SELECT org_id FROM tasks WHERE id = NEW.task_id) IS NOT NEW.org_id
     OR (
       NEW.actor_type = 'employee'
       AND (SELECT org_id FROM employees WHERE id = NEW.actor_id) IS NOT NEW.org_id
     )
     OR (
       NEW.actor_type = 'human'
       AND (SELECT id FROM human_users WHERE id = NEW.actor_id) IS NULL
     );
END;

CREATE TRIGGER github_merge_events_no_update
BEFORE UPDATE ON github_merge_events
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'GITHUB_AUDIT_IMMUTABLE');
END;

CREATE TRIGGER github_merge_events_no_delete
BEFORE DELETE ON github_merge_events
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'GITHUB_AUDIT_IMMUTABLE');
END;

CREATE TRIGGER github_audit_events_same_org
BEFORE INSERT ON github_audit_events
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'TENANT_MISMATCH')
  WHERE (SELECT id FROM organizations WHERE id = NEW.org_id) IS NULL
     OR (
       NEW.actor_type = 'employee'
       AND (SELECT org_id FROM employees WHERE id = NEW.actor_id) IS NOT NEW.org_id
     )
     OR (
       NEW.actor_type = 'human'
       AND (SELECT id FROM human_users WHERE id = NEW.actor_id) IS NULL
     );
END;

CREATE TRIGGER github_audit_events_no_update
BEFORE UPDATE ON github_audit_events
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'GITHUB_AUDIT_IMMUTABLE');
END;

CREATE TRIGGER github_audit_events_no_delete
BEFORE DELETE ON github_audit_events
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'GITHUB_AUDIT_IMMUTABLE');
END;
