/** V14 P4: minimal RGA text CRDT for shared docs only, never code (behind KUMIRO_V14_DOC_CRDT). Pure, no I/O. */

export function docCrdtEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export const DOC_CRDT_MAX_CHARS = 100_000;

/** Unique id: lamport counter + site. Total order: counter, then site. */
export interface CharId {
  c: number;
  s: string;
}

export interface CrdtNode {
  id: CharId;
  after: CharId | null; // null = document start
  ch: string; // one code point
  del: boolean;
}

export type CrdtOp =
  { t: "ins"; id: CharId; after: CharId | null; ch: string } | { t: "del"; id: CharId };

export interface CrdtDoc {
  nodes: CrdtNode[]; // sequence order, tombstones kept
  clock: number;
}

export function emptyCrdt(): CrdtDoc {
  return { nodes: [], clock: 0 };
}

const same = (a: CharId | null, b: CharId | null): boolean =>
  a === null || b === null ? a === b : a.c === b.c && a.s === b.s;

/** true if a sorts after b (newer wins the earlier slot) */
const newer = (a: CharId, b: CharId): boolean => a.c > b.c || (a.c === b.c && a.s > b.s);

function indexOfId(doc: CrdtDoc, id: CharId): number {
  return doc.nodes.findIndex((n) => same(n.id, id));
}

/** Apply one op. Idempotent; returns false when it cannot apply yet (missing causal dependency). */
export function applyOp(doc: CrdtDoc, op: CrdtOp): boolean {
  if (op.t === "del") {
    const i = indexOfId(doc, op.id);
    if (i < 0) return false;
    doc.nodes[i]!.del = true;
    return true;
  }
  if (indexOfId(doc, op.id) >= 0) return true;
  if (doc.nodes.length >= DOC_CRDT_MAX_CHARS) return false;
  let pos = 0;
  if (op.after !== null) {
    const a = indexOfId(doc, op.after);
    if (a < 0) return false;
    pos = a + 1;
  }
  // skip siblings/descendants that are newer than the new node
  while (pos < doc.nodes.length && newer(doc.nodes[pos]!.id, op.id)) pos++;
  doc.nodes.splice(pos, 0, { id: op.id, after: op.after, ch: op.ch, del: false });
  if (op.id.c > doc.clock) doc.clock = op.id.c;
  return true;
}

export function text(doc: CrdtDoc): string {
  return doc.nodes
    .filter((n) => !n.del)
    .map((n) => n.ch)
    .join("");
}

function visible(doc: CrdtDoc): CrdtNode[] {
  return doc.nodes.filter((n) => !n.del);
}

/** Local insert of a string at visible offset; returns ops to broadcast. */
export function localInsert(doc: CrdtDoc, site: string, offset: number, s: string): CrdtOp[] {
  const vis = visible(doc);
  const off = Math.max(0, Math.min(offset, vis.length));
  let after: CharId | null = off === 0 ? null : vis[off - 1]!.id;
  const ops: CrdtOp[] = [];
  for (const ch of Array.from(s)) {
    const id: CharId = { c: doc.clock + 1, s: site };
    const op: CrdtOp = { t: "ins", id, after, ch };
    applyOp(doc, op);
    ops.push(op);
    after = id;
  }
  return ops;
}

/** Local delete of `len` visible chars from offset; returns ops to broadcast. */
export function localDelete(doc: CrdtDoc, offset: number, len: number): CrdtOp[] {
  const vis = visible(doc);
  const ops: CrdtOp[] = [];
  for (const n of vis.slice(Math.max(0, offset), Math.max(0, offset) + Math.max(0, len))) {
    const op: CrdtOp = { t: "del", id: n.id };
    applyOp(doc, op);
    ops.push(op);
  }
  return ops;
}

/** Apply a batch, retrying ops whose dependency arrives later in the same batch. Returns ops still pending. */
export function applyBatch(doc: CrdtDoc, ops: CrdtOp[]): CrdtOp[] {
  let pending = ops.slice();
  for (;;) {
    const next = pending.filter((o) => !applyOp(doc, o));
    if (next.length === pending.length) return next;
    pending = next;
    if (pending.length === 0) return pending;
  }
}
