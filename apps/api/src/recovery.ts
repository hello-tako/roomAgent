import { RECOVERY } from "@ai-company/policy";
// Only the scheduled binding may invoke this sweep. Never expose a public sweeper.
export async function sweepRecovery(env: Env, now = Date.now()) {
  const at = new Date(now).toISOString(),
    before = new Date(now - RECOVERY.stallMs).toISOString();
  const rows = (
    await env.DB.prepare(
      `SELECT kind,id,org_id FROM (
    SELECT 'lease' AS kind,id,org_id,expires_at AS due FROM leases WHERE status='active' AND expires_at<=?
    UNION ALL SELECT 'task' AS kind,t.id,t.org_id,t.updated_at AS due FROM tasks t
    LEFT JOIN agent_recovery a ON a.org_id=t.org_id AND a.employee_id=t.assignee_id
    WHERE t.state IN ('WORKING','ACKNOWLEDGED') AND t.assignee_id IS NOT NULL AND t.updated_at<? AND (a.last_activity_at IS NULL OR a.last_activity_at<?)
  ) ORDER BY due,org_id,id LIMIT ?`,
    )
      .bind(at, before, before, RECOVERY.batchSize)
      .all<{ kind: "lease" | "task"; org_id: string; id: string }>()
  ).results;
  let changed = 0;
  for (const row of rows) {
    const res = await env.TASK.getByName(`tasks:${row.org_id}`).recoverCandidate({
      orgId: row.org_id,
      kind: row.kind,
      id: row.id,
      now,
    });
    if (res.changed) changed++;
  }
  return { examined: rows.length, changed };
}
