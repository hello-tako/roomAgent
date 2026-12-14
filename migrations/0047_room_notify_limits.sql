-- Attempts retain their lease expiry even after acknowledgment. Support both
-- the recent rate window and the last turn of each organization without scans.
CREATE INDEX room_notification_recent_lease ON room_notification_jobs(due_ms)
  WHERE attempts > 0;
CREATE INDEX room_notification_org_lease ON room_notification_jobs(org_id,due_ms DESC)
  WHERE attempts > 0;
