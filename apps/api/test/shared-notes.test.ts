import { describe, expect, it } from "vitest";
import {
  appendNote,
  emptyNotes,
  notesSince,
  renderNotes,
  sharedNotesEnabled,
} from "../src/collab/shared-notes";

const at = "2026-01-01T00:00:00.000Z";

describe("shared notes", () => {
  it("flag defaults off", () => {
    expect(sharedNotesEnabled(undefined)).toBe(false);
    expect(sharedNotesEnabled("0")).toBe(false);
    expect(sharedNotesEnabled("1")).toBe(true);
  });
  it("appends versioned entries without mutating input", () => {
    const d0 = emptyNotes();
    const r1 = appendNote(d0, { author: "a", text: " plan ", at });
    expect(r1.ok).toBe(true);
    expect(d0.entries).toHaveLength(0);
    if (!r1.ok) return;
    expect(r1.entry.version).toBe(1);
    expect(r1.entry.text).toBe("plan");
    const r2 = appendNote(r1.doc, { author: "b", text: "next", at, expectedVersion: 1 });
    expect(r2.ok && r2.doc.version).toBe(2);
  });
  it("rejects empty, long, and stale writes", () => {
    expect(appendNote(emptyNotes(), { author: "a", text: "  ", at })).toEqual({
      ok: false,
      reason: "empty",
    });
    expect(appendNote(emptyNotes(), { author: "a", text: "x".repeat(4001), at })).toEqual({
      ok: false,
      reason: "too_long",
    });
    expect(appendNote(emptyNotes(), { author: "a", text: "x", at, expectedVersion: 3 })).toEqual({
      ok: false,
      reason: "version_conflict",
    });
  });
  it("reads incrementally and renders newest within cap", () => {
    let d = emptyNotes();
    for (const t of ["one", "two", "three"]) {
      const r = appendNote(d, { author: "a", text: t, at });
      if (r.ok) d = r.doc;
    }
    expect(notesSince(d, 1).map((e) => e.text)).toEqual(["two", "three"]);
    expect(renderNotes(d)).toBe("[v1] a: one\n[v2] a: two\n[v3] a: three");
    expect(renderNotes(d, 20)).toBe("[v3] a: three");
  });
});
