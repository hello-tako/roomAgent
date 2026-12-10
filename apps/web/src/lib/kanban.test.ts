import { describe, expect, it } from "vitest";
import { KANBAN_COLUMNS, mapTaskStateToColumn } from "./kanban";

describe("kanban task state mapping", () => {
  it("defines exactly 4 columns in workflow order", () => {
    expect(KANBAN_COLUMNS.map((c) => c.id)).toEqual([
      "todo",
      "in_progress",
      "awaiting_review",
      "done",
    ]);
  });

  it("maps authoritative task states via task-views.ts", () => {
    expect(mapTaskStateToColumn("CREATED")).toEqual({
      column: "todo",
      stateNote: null,
      isUnknownState: false,
    });
    expect(mapTaskStateToColumn("QUEUED").column).toBe("todo");
    expect(mapTaskStateToColumn("DELIVERED").column).toBe("todo");

    expect(mapTaskStateToColumn("WORKING")).toEqual({
      column: "in_progress",
      stateNote: null,
      isUnknownState: false,
    });
    expect(mapTaskStateToColumn("REVISION")).toEqual({
      column: "in_progress",
      stateNote: "Revision required",
      isUnknownState: false,
    });
    expect(mapTaskStateToColumn("BLOCKED").stateNote).toBe("Blocked");

    expect(mapTaskStateToColumn("SUBMITTED").column).toBe("awaiting_review");
    expect(mapTaskStateToColumn("REVIEW").column).toBe("awaiting_review");

    expect(mapTaskStateToColumn("COMPLETED")).toEqual({
      column: "done",
      stateNote: null,
      isUnknownState: false,
    });
    expect(mapTaskStateToColumn("FAILED")).toEqual({
      column: "done",
      stateNote: "Failed",
      isUnknownState: false,
    });
  });

  it("places unknown states in the nearest active column with an explicit note", () => {
    const mapped = mapTaskStateToColumn("CUSTOM_FUTURE_STATE");
    expect(mapped.column).toBe("in_progress");
    expect(mapped.isUnknownState).toBe(true);
    expect(mapped.stateNote).toContain("CUSTOM_FUTURE_STATE");
  });
});
