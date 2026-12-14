import { isId } from "@ai-company/domain";
import { readJsonObj } from "./push-queue";
import { roomAccess, type ApiApp } from "./room-access";

const ops = "/orgs/:orgId/rooms/:roomId/ops";
const fields = "monthly_budget_cents,approval_threshold_cents,summary_employee_id";
const cents = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function registerRoomBudget(app: ApiApp) {
  app.get(`${ops}/budget`, async (c) => {
    const a = await roomAccess(c);
    if (a instanceof Response) return a;
    const budget = await c.env.DB.prepare(
      `SELECT ${fields} FROM room_budgets WHERE org_id=? AND room_id=?`,
    )
      .bind(a.orgId, a.roomId)
      .first();
    return c.json({ budget });
  });
  app.put(`${ops}/budget`, async (c) => {
    const a = await roomAccess(c, "organization.policy.manage");
    if (a instanceof Response) return a;
    if (a.role !== "owner" || !c.req.header("authorization")?.startsWith("Bearer hum_"))
      return c.json({ error: { code: "FORBIDDEN" } }, 403);
    const body = await readJsonObj(c);
    const cap = body?.monthly_budget_cents,
      threshold = body?.approval_threshold_cents ?? null;
    const employee = body?.summary_employee_id ?? null;
    if (
      !cents(cap) ||
      (threshold !== null && !cents(threshold)) ||
      (employee !== null && (typeof employee !== "string" || !isId(employee, "emp")))
    )
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const budget = await c.env.DB.prepare(
      `INSERT INTO room_budgets(org_id,room_id,${fields},revision,updated_by)
       SELECT ?,?,?,?,?,?,? WHERE ? IS NULL OR EXISTS (SELECT 1 FROM room_memberships
         WHERE org_id=? AND room_id=? AND employee_id=? AND status='active')
       ON CONFLICT(org_id,room_id) DO UPDATE SET monthly_budget_cents=excluded.monthly_budget_cents,
         approval_threshold_cents=excluded.approval_threshold_cents,summary_employee_id=excluded.summary_employee_id,
         revision=excluded.revision,updated_by=excluded.updated_by RETURNING ${fields}`,
    )
      .bind(
        a.orgId,
        a.roomId,
        cap,
        threshold,
        employee,
        crypto.randomUUID(),
        a.actorId,
        employee,
        a.orgId,
        a.roomId,
        employee,
      )
      .first();
    return budget ? c.json({ budget }) : c.json({ error: { code: "NOT_FOUND" } }, 404);
  });
  app.get(`${ops}/usage`, async (c) => {
    const a = await roomAccess(c);
    if (a instanceof Response) return a;
    const period = c.req.query("period_key") ?? new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[012])$/.test(period))
      return c.json({ error: { code: "INVALID_INPUT" } }, 400);
    const totals = `count(*) runs, coalesce(sum(prompt_tokens),0) prompt_tokens,
      coalesce(sum(completion_tokens),0) completion_tokens, round(coalesce(sum(estimated_cost_cents),0),4) cost_cents`;
    const { results } = await c.env.DB.prepare(
      `WITH usage AS (SELECT * FROM hosted_runner_runs WHERE org_id=? AND room_id=? AND period_key=? AND status!='budget_exceeded')
       SELECT NULL employee_id, ${totals} FROM usage UNION ALL SELECT employee_id, ${totals} FROM usage GROUP BY employee_id`,
    )
      .bind(a.orgId, a.roomId, period)
      .all();
    const [room, ...agents] = results;
    return c.json({ period_key: period, room, agents });
  });
}
