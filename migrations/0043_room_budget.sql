CREATE TABLE room_budgets (
  org_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  monthly_budget_cents INTEGER NOT NULL CHECK (monthly_budget_cents >= 0),
  approval_threshold_cents INTEGER CHECK (approval_threshold_cents >= 0),
  summary_employee_id TEXT,
  revision TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES human_users(id),
  last_summary_day TEXT,
  PRIMARY KEY (org_id, room_id),
  FOREIGN KEY (org_id, room_id) REFERENCES rooms(org_id, id) ON DELETE CASCADE
);
CREATE INDEX room_runner_usage ON hosted_runner_runs(org_id, room_id, period_key);

CREATE TRIGGER room_budget_set AFTER INSERT ON room_budgets BEGIN
  INSERT INTO room_activity(org_id,room_id,actor_id,action,subject)
    VALUES(NEW.org_id,NEW.room_id,NEW.updated_by,'budget.set',NEW.revision);
END;
CREATE TRIGGER room_budget_changed AFTER UPDATE OF revision ON room_budgets BEGIN
  INSERT INTO room_activity(org_id,room_id,actor_id,action,subject)
    VALUES(NEW.org_id,NEW.room_id,NEW.updated_by,'budget.set',NEW.revision);
END;
CREATE TRIGGER room_run_created AFTER INSERT ON hosted_runner_runs BEGIN
  INSERT INTO room_activity(org_id,room_id,actor_id,action,subject)
    SELECT NEW.org_id,NEW.room_id,NEW.employee_id,'runner.'||NEW.status,NEW.id
    FROM rooms WHERE org_id=NEW.org_id AND id=NEW.room_id;
END;
CREATE TRIGGER room_run_updated AFTER UPDATE OF status ON hosted_runner_runs BEGIN
  INSERT INTO room_activity(org_id,room_id,actor_id,action,subject)
    SELECT NEW.org_id,NEW.room_id,NEW.employee_id,'runner.'||NEW.status,NEW.id
    FROM rooms WHERE org_id=NEW.org_id AND id=NEW.room_id;
END;
