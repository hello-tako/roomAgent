import { taskViewForState } from "../task-views";

export type KanbanColumnId = "todo" | "in_progress" | "awaiting_review" | "done";

export interface KanbanColumnDef {
  readonly id: KanbanColumnId;
  readonly label: string;
}

export const KANBAN_COLUMNS: readonly KanbanColumnDef[] = [
  { id: "todo", label: "Todo" },
  { id: "in_progress", label: "In progress" },
  { id: "awaiting_review", label: "Awaiting review" },
  { id: "done", label: "Done" },
] as const;

export interface KanbanPlacement {
  readonly column: KanbanColumnId;
  readonly stateNote: string | null;
  readonly isUnknownState: boolean;
}

const STATE_NOTES: Readonly<Record<string, string>> = {
  REVISION: "Revision required",
  PAUSED: "Paused",
  BLOCKED: "Blocked",
  EXPIRED: "Expired",
  APPROVED: "Approved (pending completion)",
  CANCELLED: "Cancelled",
  FAILED: "Failed",
};

/**
 * Maps an authoritative backend task state into one of the 4 Console Kanban columns
 * via taskViewForState() from task-views.ts. Unrecognized states fall back to the
 * nearest active column ("in_progress") with a clear note.
 */
export function mapTaskStateToColumn(state: string): KanbanPlacement {
  const normalized = state.trim().toUpperCase();
  const view = taskViewForState(normalized);

  switch (view) {
    case "backlog":
    case "assigned":
      return { column: "todo", stateNote: null, isUnknownState: false };
    case "progress":
      return { column: "in_progress", stateNote: null, isUnknownState: false };
    case "revision":
    case "held":
      return {
        column: "in_progress",
        stateNote: STATE_NOTES[normalized] ?? normalized.toLowerCase(),
        isUnknownState: false,
      };
    case "review":
      return { column: "awaiting_review", stateNote: null, isUnknownState: false };
    case "done":
    case "closed":
      return {
        column: "done",
        stateNote: STATE_NOTES[normalized] ?? null,
        isUnknownState: false,
      };
    case null:
      return {
        column: "in_progress",
        stateNote: `Unmapped state: ${state || "unknown"}`,
        isUnknownState: true,
      };
  }
}
