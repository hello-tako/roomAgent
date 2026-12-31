import { describe, expect, it } from "vitest";
import {
  MAX_NOTE_BYTES,
  MAX_NOTE_HISTORY,
  emptyNotes,
  revertNotes,
  sharedNotesEnabled,
  writeNotes,
} from "../../../durable-objects/task/src/task-shared-notes";

describe("task shared notes (KUMIRO_V14_SHARED_NOTES)", () => {
  it("flag on only for '1'", () => {
    expect(sharedNotesEnabled(undefined)).toBe(false);
    expect(sharedNotesEnabled("0")).toBe(false);
    expect(sharedNotesEnabled("1")).toBe(true);
  });
  it("writes and bumps version", () => {
    const r = writeNotes(emptyNotes(), { baseVersion: 0, author: "a", body: "plan", now: 1 });
    expect(r.ok && r.notes.version).toBe(1);
  });
  it("detects stale base version", () => {
    const n1 = writeNotes(emptyNotes(), { baseVersion: 0, author: "a", body: "x", now: 1 });
    if (!n1.ok) throw new Error("x");
    const r = writeNotes(n1.notes, { baseVersion: 0, author: "b", body: "y", now: 2 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("conflict");
  });
  it("rejects oversize and blank author", () => {
    const big = "a".repeat(MAX_NOTE_BYTES + 1);
    const r = writeNotes(emptyNotes(), { baseVersion: 0, author: "a", body: big, now: 1 });
    expect(!r.ok && r.reason).toBe("too_large");
    const r2 = writeNotes(emptyNotes(), { baseVersion: 0, author: " ", body: "x", now: 1 });
    expect(!r2.ok && r2.reason).toBe("bad_author");
  });
  it("caps history and reverts as new version", () => {
    let n = emptyNotes();
    for (let i = 0; i < MAX_NOTE_HISTORY + 5; i++) {
      const r = writeNotes(n, { baseVersion: n.version, author: "a", body: `v${i}`, now: i });
      if (!r.ok) throw new Error("x");
      n = r.notes;
    }
    expect(n.history).toHaveLength(MAX_NOTE_HISTORY);
    const target = n.history[0]!;
    const rv = revertNotes(n, target.version, "b", 99);
    expect(rv.ok && rv.notes.body).toBe(target.body);
    expect(rv.ok && rv.notes.version).toBe(n.version + 1);
    expect(revertNotes(n, 1, "b", 99).ok).toBe(false);
  });
});
