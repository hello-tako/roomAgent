CREATE TABLE room_approval_policy (
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  PRIMARY KEY (org_id,room_id),
  FOREIGN KEY (org_id,room_id) REFERENCES rooms(org_id,id) ON DELETE CASCADE
);

-- Removing the last approver must not turn off enforcement.
INSERT INTO room_approval_policy SELECT DISTINCT org_id,room_id FROM room_roles;
CREATE TRIGGER room_roles_enable_approvals AFTER INSERT ON room_roles BEGIN
  INSERT INTO room_approval_policy VALUES (NEW.org_id,NEW.room_id) ON CONFLICT DO NOTHING;
END;

CREATE TABLE room_approvals (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('merge','external','runner','delete')),
  target TEXT NOT NULL,
  job_hash TEXT NOT NULL,
  job_json TEXT CHECK (length(CAST(job_json AS BLOB)) <= 65536),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','consumed')),
  created_at TEXT NOT NULL,
  decided_by TEXT REFERENCES human_users(id),
  decided_at TEXT,
  dispatched_at TEXT,
  retry_attempt INTEGER,
  consumed_at TEXT,
  FOREIGN KEY (org_id,room_id) REFERENCES rooms(org_id,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX room_approvals_open ON room_approvals(org_id,room_id,actor_id,action,target,job_hash)
  WHERE status IN ('pending','approved');
CREATE INDEX room_approvals_recent ON room_approvals(org_id,room_id,created_at DESC);
CREATE INDEX room_approvals_jobs ON room_approvals(org_id,room_id,job_hash,status);

CREATE TRIGGER room_approval_created AFTER INSERT ON room_approvals BEGIN
  INSERT INTO room_activity(org_id,room_id,actor_id,action,subject)
    VALUES(NEW.org_id,NEW.room_id,NEW.actor_id,'approval.'||NEW.action||'.pending',NEW.id);
END;
CREATE TRIGGER room_approval_changed AFTER UPDATE OF status ON room_approvals WHEN OLD.status<>NEW.status BEGIN
  INSERT INTO room_activity(org_id,room_id,actor_id,action,subject)
    VALUES(NEW.org_id,NEW.room_id,CASE WHEN NEW.status='consumed' THEN NEW.actor_id ELSE NEW.decided_by END,
      'approval.'||NEW.action||'.'||NEW.status,NEW.id);
END;
