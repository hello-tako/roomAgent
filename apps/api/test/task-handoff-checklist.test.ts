import { describe, expect, it } from "vitest";
import {
  HANDOFF_MAX_ITEMS,
  HANDOFF_MAX_TEXT,
  normalizeHandoffChecklist,
  openHandoffItems,
  summarizeHandoff,
  taskHandoffEnabled,
} from "../../../durable-objects/task/src/task-handoff-checklist";

describe("task handoff checklist", () => {
  it("flag is on only for '1'", () => {
    expect(taskHandoffEnabled(undefined)).toBe(false);
    expect(taskHandoffEnabled("0")).toBe(false);
    expect(taskHandoffEnabled("true")).toBe(false);
    expect(taskHandoffEnabled("1")).toBe(true);
  });

  it("rejects bad reason, non-array items, and empty checklist", () => {
    expect(normalizeHandoffChecklist({ reason: "nope", items: ["a"] })).toEqual({
      ok: false,
      error: "INVALID_REASON",
    });
    expect(normalizeHandoffChecklist({ reason: "OTHER", items: "a" })).toEqual({
      ok: false,
      error: "INVALID_ITEMS",
    });
    expect(normalizeHandoffChecklist({ reason: "OTHER", items: [42] })).toEqual({
      ok: false,
      error: "INVALID_ITEMS",
    });
    expect(normalizeHandoffChecklist({ reason: "OTHER", items: ["  "], note: "" })).toEqual({
      ok: false,
      error: "EMPTY_CHECKLIST",
    });
  });

  it("caps item count and text length, strips control characters", () => {
    const many = Array.from({ length: HANDOFF_MAX_ITEMS + 1 }, (_, i) => `i${i}`);
    expect(normalizeHandoffChecklist({ reason: "OTHER", items: many })).toEqual({
      ok: false,
      error: "TOO_MANY_ITEMS",
    });
    const r = normalizeHandoffChecklist({
      reason: "NEEDS_INPUT",
      items: ["a\u0000b\n c", "x".repeat(1000)],
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.items[0]).toEqual({ text: "a b c", done: false });
      expect(r.value.items[1]!.text).toHaveLength(HANDOFF_MAX_TEXT);
    }
  });

  it("accepts a note alone and reports open items", () => {
    const r = normalizeHandoffChecklist({
      reason: "WAITING_DEPENDENCY",
      note: "waiting on schema",
      items: [{ text: "run tests", done: true }, { text: "open PR" }],
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(openHandoffItems(r.value)).toEqual(["open PR"]);
      expect(summarizeHandoff(r.value)).toBe("WAITING_DEPENDENCY: 1/2 open - waiting on schema");
    }
    expect(normalizeHandoffChecklist({ reason: "OTHER", note: "just a note" }).ok).toBe(true);
  });
});
