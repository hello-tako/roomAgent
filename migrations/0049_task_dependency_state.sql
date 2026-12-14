-- Repair pre-work states formerly reachable before the start guard. Preserve
-- task versions (owned by TaskDO), assignments, pauses, history and all edges.
WITH pending AS (
  SELECT d.org_id, d.task_id, MAX(p.state IN ('FAILED','CANCELLED')) AS failed
  FROM task_dependencies d
  JOIN tasks p ON p.org_id=d.org_id AND p.id=d.depends_on
  LEFT JOIN task_dependency_waivers w
    ON w.org_id=d.org_id AND w.task_id=d.task_id AND w.parent_id=d.depends_on
  WHERE p.state!='COMPLETED' AND w.parent_id IS NULL
  GROUP BY d.org_id, d.task_id
)
UPDATE tasks
SET state='BLOCKED',
    pause_reason=CASE WHEN pending.failed THEN 'UPSTREAM_FAILED' ELSE 'DEPENDENCY_PENDING' END
FROM pending
WHERE tasks.org_id=pending.org_id AND tasks.id=pending.task_id
  AND tasks.state IN ('CREATED','QUEUED','DELIVERED','ACKNOWLEDGED');
