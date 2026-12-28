/**
 * V14 P3 (S12): BLOCKED reasons and the handoff checklist, behind KUMIRO_V14_TASK_HANDOFF (default off).
 *
 * When a task is blocked or handed to another agent, the outgoing agent leaves a short checklist so
 * the next one does not start cold. This module is pure: it validates and normalizes, the TaskDO applies it.
 */

export const TASK_BLOCKED_REASONS = [
  "NEEDS_INPUT",
  "NEEDS_APPROVAL",
  "WAITING_DEPENDENCY",
  "CLAIM_LEASE_EXHAUSTED",
  "EXTERNAL_ERROR",
  "OTHER",
] as const;

export type TaskBlockedReason = (typeof TASK_BLOCKED_REASONS)[number];

export const HANDOFF_MAX_ITEMS = 12;
export const HANDOFF_MAX_TEXT = 280;
export const HANDOFF_MAX_NOTE = 1000;

export interface HandoffItem {
  text: string;
  done: boolean;
}

export interface HandoffChecklist {
  reason: TaskBlockedReason;
  note: string;
  items: HandoffItem[];
}

export type HandoffResult =
  | { ok: true; value: HandoffChecklist }
  | { ok: false; error: "INVALID_REASON" | "INVALID_ITEMS" | "TOO_MANY_ITEMS" | "EMPTY_CHECKLIST" };

export function taskHandoffEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export function isTaskBlockedReason(value: unknown): value is TaskBlockedReason {
  return typeof value === "string" && (TASK_BLOCKED_REASONS as readonly string[]).includes(value);
}

function clean(text: string, max: number): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max)
  );
}

/** Validate raw input. A checklist needs a reason and at least one non-empty item or a note. */
export function normalizeHandoffChecklist(input: {
  reason?: unknown;
  note?: unknown;
  items?: unknown;
}): HandoffResult {
  if (!isTaskBlockedReason(input.reason)) return { ok: false, error: "INVALID_REASON" };
  const rawItems = input.items ?? [];
  if (!Array.isArray(rawItems)) return { ok: false, error: "INVALID_ITEMS" };
  if (rawItems.length > HANDOFF_MAX_ITEMS) return { ok: false, error: "TOO_MANY_ITEMS" };
  const items: HandoffItem[] = [];
  for (const raw of rawItems) {
    if (typeof raw === "string") {
      const text = clean(raw, HANDOFF_MAX_TEXT);
      if (text) items.push({ text, done: false });
    } else if (raw && typeof raw === "object" && typeof (raw as HandoffItem).text === "string") {
      const text = clean((raw as HandoffItem).text, HANDOFF_MAX_TEXT);
      if (text) items.push({ text, done: (raw as HandoffItem).done === true });
    } else {
      return { ok: false, error: "INVALID_ITEMS" };
    }
  }
  const note = typeof input.note === "string" ? clean(input.note, HANDOFF_MAX_NOTE) : "";
  if (items.length === 0 && note === "") return { ok: false, error: "EMPTY_CHECKLIST" };
  return { ok: true, value: { reason: input.reason, note, items } };
}

/** Items still open, for the next assignee's prompt. */
export function openHandoffItems(list: HandoffChecklist): string[] {
  return list.items.filter((i) => !i.done).map((i) => i.text);
}

/** One-line summary for event logs and wake text. */
export function summarizeHandoff(list: HandoffChecklist): string {
  const open = list.items.filter((i) => !i.done).length;
  return `${list.reason}: ${open}/${list.items.length} open${list.note ? ` - ${list.note.slice(0, 120)}` : ""}`;
}
