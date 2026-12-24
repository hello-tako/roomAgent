export type W7MonetaryStatus =
  "reserved" | "settled" | "refunded" | "manual_review_required" | "settlement_review_required";

export interface W7MonetaryEventInput {
  orgId: string;
  sourceKind: string;
  sourceRefId: string;
  periodYm: string;
  createdAt: string;
  roomId: string;
  employeeId: string;
  taskId?: string | null;
  provider: string;
  model: string;
  pricingVersion?: string | null;
  currency?: "USD";
  moneyStatus: W7MonetaryStatus;
  estimatedCents: number;
  reservedCents: number;
  requestedCents?: number | null;
  acceptedCents?: number | null;
  overageCents?: number | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  pricingUnknown: boolean;
  reasonCode?: string | null;
  moneyUpdatedAt?: string;
}

/** Stable tenant-scoped identity for one logical monetary operation. */
export function makeW7MonetaryEventId(
  orgId: string,
  sourceKind: string,
  sourceRefId: string,
): string {
  return `w7money:${encodeURIComponent(orgId)}:${encodeURIComponent(sourceKind)}:${encodeURIComponent(sourceRefId)}`;
}

/** Builds an INSERT statement so callers can batch the canonical event with a guarded state write. */
export function prepareW7MonetaryEventInsert(
  db: D1Database,
  input: W7MonetaryEventInput,
  guardSql?: string,
  guardParams: unknown[] = [],
  ignoreConflicts = false,
): { eventId: string; statement: D1PreparedStatement } {
  const eventId = makeW7MonetaryEventId(input.orgId, input.sourceKind, input.sourceRefId);
  const values: unknown[] = [
    eventId,
    input.orgId,
    input.periodYm,
    input.createdAt,
    "completed",
    JSON.stringify({ kind: "monetary", schema_version: 1 }),
    "{}",
    "{}",
    "{}",
    0,
    input.createdAt,
    "monetary",
    1,
    input.currency ?? "USD",
    input.sourceKind,
    input.sourceRefId,
    input.moneyStatus,
    input.roomId,
    input.employeeId,
    input.taskId ?? null,
    input.provider.trim() || "default",
    input.model.trim() || "default",
    input.pricingVersion ?? null,
    input.estimatedCents,
    input.reservedCents,
    input.requestedCents ?? null,
    input.acceptedCents ?? null,
    input.overageCents ?? null,
    input.promptTokens ?? null,
    input.completionTokens ?? null,
    input.pricingUnknown ? 1 : 0,
    input.reasonCode ?? null,
    input.moneyUpdatedAt ?? input.createdAt,
  ];
  const columns = `event_id, org_id, period_ym, created_at, status, payload_json,
    live_snapshot_json, quota_snapshot_json, rate_snapshot_json, overage_enabled, completed_at,
    event_kind, schema_version, currency, source_kind, source_ref_id, money_status, room_id,
    employee_id, task_id, provider, model, pricing_version, estimated_cents, reserved_cents,
    requested_cents, accepted_cents, overage_cents, prompt_tokens, completion_tokens,
    pricing_unknown, reason_code, money_updated_at`;
  const placeholders = values.map(() => "?").join(", ");
  const insertVerb = ignoreConflicts ? "INSERT OR IGNORE" : "INSERT";
  const sql = guardSql
    ? `${insertVerb} INTO w7_usage_events (${columns}) SELECT ${placeholders} WHERE ${guardSql}`
    : `${insertVerb} INTO w7_usage_events (${columns}) VALUES (${placeholders})`;
  return {
    eventId,
    statement: db.prepare(sql).bind(...values, ...guardParams),
  };
}
