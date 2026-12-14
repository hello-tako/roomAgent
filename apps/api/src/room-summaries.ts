import { flagOn } from "./billing-plans";
import { checkFeature } from "./entitlements";
import type { HostedRunnerQueueJob } from "./push-queue";
import { isV7GatewayEnabled } from "./v7-flag";

export function summariesEnabled(env: Env) {
  return (
    isV7GatewayEnabled(env) &&
    flagOn((env as Env & { V7_DAILY_SUMMARIES_ENABLED?: string }).V7_DAILY_SUMMARIES_ENABLED)
  );
}

// Negative YYYYMMDD keys cannot collide with room delivery sequences.
export async function runDailySummaries(env: Env, nowMs: number) {
  if (!summariesEnabled(env) || !Number.isSafeInteger(nowMs)) return;
  const day = new Date(nowMs - 86_400_000).toISOString().slice(0, 10);
  const { results } = await env.DB.prepare(
    `SELECT org_id,room_id,summary_employee_id,owner,revision FROM room_summary_runners
     WHERE last_summary_day IS NULL OR last_summary_day<? ORDER BY last_summary_day LIMIT 20`,
  )
    .bind(day)
    .all<Record<"org_id" | "room_id" | "summary_employee_id" | "owner" | "revision", string>>();
  for (const { org_id, room_id, summary_employee_id, owner, revision } of results) {
    const claim = await env.DB.prepare(
      `UPDATE room_budgets SET last_summary_day=? WHERE org_id=? AND room_id=?
      AND revision=? AND (last_summary_day IS NULL OR last_summary_day<?)`,
    )
      .bind(day, org_id, room_id, revision, day)
      .run();
    if (!claim.meta.changes) continue;
    try {
      if (await checkFeature(env, org_id, "room_memory")) continue;
      const date = day.replaceAll("-", "");
      await env.AGENT_DELIVERY.send({
        kind: "v7_hosted_runner",
        org_id,
        room_id,
        employee_id: summary_employee_id,
        actor_type: "human",
        actor_id: owner,
        trigger_seq: -Number(date),
        trigger_event_id: `daily_${date}`,
        body: day,
        attempt: 1,
      } satisfies HostedRunnerQueueJob);
    } catch {
      await env.DB.prepare(
        "UPDATE room_budgets SET last_summary_day=NULL WHERE org_id=? AND room_id=? AND last_summary_day=?",
      )
        .bind(org_id, room_id, day)
        .run();
      console.error(JSON.stringify({ event: "summary_enqueue_failed", org_id, room_id }));
    }
  }
}
