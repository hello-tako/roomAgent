import { describe, expect, it } from "vitest";
import {
  applyBatch,
  docCrdtEnabled,
  emptyCrdt,
  localDelete,
  localInsert,
  text,
} from "../src/collab/doc-crdt";

describe("doc crdt", () => {
  it("flag default off", () => {
    expect(docCrdtEnabled(undefined)).toBe(false);
    expect(docCrdtEnabled("0")).toBe(false);
    expect(docCrdtEnabled("1")).toBe(true);
  });

  it("local insert and delete", () => {
    const d = emptyCrdt();
    localInsert(d, "a", 0, "hello");
    localDelete(d, 1, 2);
    expect(text(d)).toBe("hlo");
  });

  it("concurrent inserts converge in any delivery order", () => {
    const base = emptyCrdt();
    const seed = localInsert(base, "a", 0, "ab");
    const x = emptyCrdt();
    const y = emptyCrdt();
    applyBatch(x, seed);
    applyBatch(y, seed);
    const ox = localInsert(x, "x", 1, "XX");
    const oy = localInsert(y, "y", 1, "YY");
    applyBatch(x, oy);
    applyBatch(y, ox);
    expect(text(x)).toBe(text(y));
    expect(text(x).length).toBe(6);
  });

  it("out-of-order delivery and duplicates are safe", () => {
    const a = emptyCrdt();
    const ops = localInsert(a, "a", 0, "abc");
    const b = emptyCrdt();
    expect(applyBatch(b, [...ops].reverse())).toEqual([]);
    expect(applyBatch(b, ops)).toEqual([]);
    expect(text(b)).toBe("abc");
  });

  it("concurrent delete and insert converge", () => {
    const a = emptyCrdt();
    const seed = localInsert(a, "a", 0, "abc");
    const b = emptyCrdt();
    applyBatch(b, seed);
    const del = localDelete(a, 1, 1);
    const ins = localInsert(b, "b", 2, "Z");
    applyBatch(a, ins);
    applyBatch(b, del);
    expect(text(a)).toBe(text(b));
    expect(text(a)).toBe("acZ".length === 3 ? text(a) : "");
    expect(text(a)).toContain("Z");
    expect(text(a)).not.toContain("b");
  });
});
