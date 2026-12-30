/** V14 P4: shared room plan/notes doc, append-only and versioned (behind KUMIRO_V14_SHARED_NOTES). Pure helpers. */

export function sharedNotesEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export const SHARED_NOTES_MAX_ENTRY_CHARS = 4000;
export const SHARED_NOTES_MAX_ENTRIES = 500;

export interface SharedNoteEntry {
  version: number;
  author: string;
  text: string;
  at: string;
}

export interface SharedNotesDoc {
  version: number;
  entries: SharedNoteEntry[];
}

export type AppendResult =
  | { ok: true; doc: SharedNotesDoc; entry: SharedNoteEntry }
  | { ok: false; reason: "empty" | "too_long" | "too_many" | "version_conflict" };

export function emptyNotes(): SharedNotesDoc {
  return { version: 0, entries: [] };
}

/**
 * Append one entry. `expectedVersion` (optional) gives optimistic concurrency:
 * if set and not equal to the current version, nothing is appended.
 * Never mutates the input doc; existing entries are never edited.
 */
export function appendNote(
  doc: SharedNotesDoc,
  input: { author: string; text: string; at: string; expectedVersion?: number },
): AppendResult {
  const text = input.text.trim();
  if (!text) return { ok: false, reason: "empty" };
  if (text.length > SHARED_NOTES_MAX_ENTRY_CHARS) return { ok: false, reason: "too_long" };
  if (doc.entries.length >= SHARED_NOTES_MAX_ENTRIES) return { ok: false, reason: "too_many" };
  if (input.expectedVersion !== undefined && input.expectedVersion !== doc.version) {
    return { ok: false, reason: "version_conflict" };
  }
  const entry: SharedNoteEntry = {
    version: doc.version + 1,
    author: input.author,
    text,
    at: input.at,
  };
  return { ok: true, entry, doc: { version: entry.version, entries: [...doc.entries, entry] } };
}

/** Entries added after `sinceVersion` (for incremental reads). */
export function notesSince(doc: SharedNotesDoc, sinceVersion: number): SharedNoteEntry[] {
  return doc.entries.filter((e) => e.version > sinceVersion);
}

/** Plain-text rendering for an agent prompt, newest last, capped by chars (keeps the newest). */
export function renderNotes(doc: SharedNotesDoc, maxChars = 6000): string {
  const lines = doc.entries.map((e) => `[v${e.version}] ${e.author}: ${e.text}`);
  let out = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const next = out ? `${lines[i]}\n${out}` : lines[i]!;
    if (next.length > maxChars) break;
    out = next;
  }
  return out;
}
