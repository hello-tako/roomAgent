/**
 * V14 P4: shared plan/notes for a task, behind KUMIRO_V14_SHARED_NOTES (default off).
 * Pure, optimistic-concurrency (version check) text notes; no CRDT, code is never merged here.
 */

export function sharedNotesEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export const MAX_NOTE_BYTES = 16_384;
export const MAX_NOTE_HISTORY = 20;

export interface NoteRevision {
  version: number;
  author: string;
  at: number;
  body: string;
}

export interface SharedNotes {
  version: number;
  body: string;
  history: NoteRevision[];
}

export type NoteWrite =
  | { ok: true; notes: SharedNotes }
  | { ok: false; reason: "conflict" | "too_large" | "bad_author"; current: SharedNotes };

export function emptyNotes(): SharedNotes {
  return { version: 0, body: "", history: [] };
}

function byteLen(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** Write notes if `baseVersion` equals the current version; otherwise report conflict. */
export function writeNotes(
  current: SharedNotes,
  input: { baseVersion: number; author: string; body: string; now: number },
): NoteWrite {
  if (!input.author.trim()) return { ok: false, reason: "bad_author", current };
  if (input.baseVersion !== current.version) return { ok: false, reason: "conflict", current };
  if (byteLen(input.body) > MAX_NOTE_BYTES) return { ok: false, reason: "too_large", current };
  const version = current.version + 1;
  const rev: NoteRevision = { version, author: input.author, at: input.now, body: input.body };
  const history = [...current.history, rev].slice(-MAX_NOTE_HISTORY);
  return { ok: true, notes: { version, body: input.body, history } };
}

/** Restore an earlier revision as a new version (never rewrites history). */
export function revertNotes(
  current: SharedNotes,
  toVersion: number,
  author: string,
  now: number,
): NoteWrite {
  const rev = current.history.find((r) => r.version === toVersion);
  if (!rev) return { ok: false, reason: "conflict", current };
  return writeNotes(current, { baseVersion: current.version, author, body: rev.body, now });
}
