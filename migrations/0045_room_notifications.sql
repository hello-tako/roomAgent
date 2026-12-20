CREATE TABLE room_notification_preferences (
  org_id TEXT NOT NULL, room_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES human_users(id),
  channel TEXT NOT NULL CHECK(channel IN ('email','web_push','telegram')),
  target TEXT NOT NULL CHECK(channel <> 'web_push' OR target LIKE 'enc:v1:%'),
  target_hash TEXT NOT NULL, revision TEXT NOT NULL,
  PRIMARY KEY (org_id,room_id,user_id,channel),
  FOREIGN KEY (org_id,room_id) REFERENCES rooms(org_id,id) ON DELETE CASCADE
);

-- Recheck the room-access boundary both at fanout and just before delivery.
CREATE VIEW active_room_notifications AS
SELECT p.* FROM room_notification_preferences p
JOIN rooms r ON r.org_id=p.org_id AND r.id=p.room_id AND r.status='active'
JOIN organizations o ON o.id=p.org_id AND o.status='active'
WHERE NOT EXISTS (SELECT 1 FROM platform_org_controls WHERE org_id=p.org_id AND locked=1)
  AND (o.created_by_user_id=p.user_id OR EXISTS (
    SELECT 1 FROM room_roles rr JOIN organization_human_memberships h
      ON h.org_id=rr.org_id AND h.user_id=rr.actor_id AND h.status='active'
    WHERE rr.org_id=p.org_id AND rr.room_id=p.room_id AND rr.actor_type='human' AND rr.actor_id=p.user_id
  ));

CREATE TABLE room_notification_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL, room_id TEXT NOT NULL,
  user_id TEXT NOT NULL, channel TEXT NOT NULL, revision TEXT NOT NULL,
  event TEXT NOT NULL CHECK(event IN ('approval','sla','completed')),
  key_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','sent','stubbed','cancelled','failed')),
  attempts INTEGER NOT NULL DEFAULT 0, due_ms INTEGER NOT NULL DEFAULT 0,
  UNIQUE (org_id,room_id,event,key_hash,user_id,channel),
  FOREIGN KEY (org_id,room_id) REFERENCES rooms(org_id,id) ON DELETE CASCADE
);
CREATE INDEX room_notification_due ON room_notification_jobs(status,due_ms,id);

-- V7-only approvals. Fan out atomically with the pending request, never its payload.
CREATE TRIGGER approval_notification AFTER INSERT ON room_approvals WHEN NEW.status='pending' BEGIN
  INSERT INTO room_notification_jobs(org_id,room_id,user_id,channel,revision,event,key_hash)
    SELECT org_id,room_id,user_id,channel,revision,'approval',NEW.id FROM active_room_notifications
    WHERE org_id=NEW.org_id AND room_id=NEW.room_id ON CONFLICT DO NOTHING;
END;
