import * as Y from "yjs";
import { validArtifactRegions, type ArtifactType } from "./artifact-types";

export class ArtifactError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 413 | 503,
    code: string,
  ) {
    super(code);
  }
}
export function check(condition: unknown, code = "INVALID_INPUT"): asserts condition {
  if (!condition) throw new ArtifactError(400, code);
}
export function conflict(code: string): never {
  throw new ArtifactError(409, code);
}

const encoder = new TextEncoder();
export const size = (s: string) => encoder.encode(s).length;
export type Region = { id: string; text: string };

export function validate(type: ArtifactType, regions: Region[]) {
  let total = 0;
  for (const { text } of regions) {
    const length = size(text);
    total += length;
    if (length > 32768 || total > 131072) throw new ArtifactError(413, "DOCUMENT_TOO_LARGE");
  }
  check(validArtifactRegions(type, regions), "INVALID_REGIONS");
}

export function createDraft(input: unknown) {
  check(Array.isArray(input) && input.length > 0 && input.length <= 128);
  return buildDraft(
    Array.from(input, (region) => {
      check(typeof region?.text === "string");
      return { id: crypto.randomUUID(), text: region.text };
    }),
  );
}

function buildDraft(values: Region[]) {
  const doc = new Y.Doc();
  const regions = doc.getMap<Y.Text>("regions");
  const order = doc.getArray<string>("order");
  doc.transact(() => {
    for (const { id, text } of values) {
      regions.set(id, new Y.Text(text));
      order.push([id]);
    }
  });
  return doc;
}

export function restore(bytes: Uint8Array) {
  const doc = new Y.Doc();
  doc.getMap("regions");
  doc.getArray("order");
  Y.applyUpdate(doc, bytes);
  return doc;
}

// Public map entries and Text.toString() omit other Yjs content. Check the
// integrated items, including parents inherited from neighboring items on sync.
function draftTexts(doc: Y.Doc) {
  if (doc.store.pendingStructs || doc.store.pendingDs) conflict("RESYNC_REQUIRED");
  check(doc.share.size === 2 && doc.share.has("regions") && doc.share.has("order"));
  const regions = doc.getMap<Y.Text>("regions");
  const order = doc.getArray<string>("order");
  check(order.length > 0 && order.length <= 128 && regions.size === order.length);
  const texts = new Map<string, Y.Text>();
  for (const id of order) {
    const text = regions.get(id);
    check(typeof id === "string" && !texts.has(id) && text?.constructor === Y.Text);
    texts.set(id, text);
  }
  const allowed = new Set(texts.values());
  for (const structs of doc.store.clients.values()) {
    for (const item of structs) {
      check(item instanceof Y.Item && item.length > 0);
      const { parent, parentSub, content, deleted } = item;
      if (parent === regions) {
        check(!deleted && parentSub !== null && texts.get(parentSub)?._item === item);
      } else if (parent === order) {
        check(!deleted && parentSub === null && content instanceof Y.ContentAny);
      } else {
        check(parent instanceof Y.Text && allowed.has(parent) && parentSub === null);
        check(deleted ? content instanceof Y.ContentDeleted : content instanceof Y.ContentString);
      }
    }
  }
  return texts;
}

function visible(texts: Map<string, Y.Text>): Region[] {
  return Array.from(texts, ([id, text]) => ({ id, text: text.toString() }));
}

export function materialize(doc: Y.Doc): Region[] {
  return visible(draftTexts(doc));
}

const stateLimit = 512 * 1024;

export function encode(doc: Y.Doc) {
  const bytes = Y.encodeStateAsUpdate(doc);
  if (bytes.length > stateLimit) throw new ArtifactError(413, "STATE_TOO_LARGE");
  return bytes;
}

export function packDraft(doc: Y.Doc): { bytes: Uint8Array; compacted: boolean } {
  const texts = draftTexts(doc);
  const bytes = Y.encodeStateAsUpdate(doc);
  if (bytes.length <= stateLimit * 0.6) return { bytes, compacted: false };
  // Even an over-limit history can fit once rebuilt. Only cap the saved state.
  return { bytes: encode(buildDraft(visible(texts))), compacted: true };
}

function toBase64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}

function fromBase64(value: unknown, limit: number) {
  check(typeof value === "string" && value.length > 0 && value.length <= limit);
  return Uint8Array.from(atob(value), (ch) => ch.charCodeAt(0));
}

// Apply to a disposable copy. Clients may edit text, never replace the shared
// types or reorder IDs. Require missing dependencies to be resent before ACK.
export function sync(doc: Y.Doc, body: Record<string, unknown>) {
  let changed = false;
  try {
    const vector =
      body.state_vector === undefined ? undefined : fromBase64(body.state_vector, 65536);
    const originals = draftTexts(doc);
    if (body.update !== undefined) {
      const update = fromBase64(body.update, 262144);
      const decoded = Y.decodeUpdate(update);
      check(
        decoded.structs.length <= 4096 &&
          decoded.structs.every(
            (s) =>
              s instanceof Y.Item &&
              s.length > 0 &&
              typeof s.parent !== "string" &&
              s.parentSub === null &&
              (s.content instanceof Y.ContentString || s.content instanceof Y.ContentDeleted),
          ),
      );
      const markChanged = () => {
        changed = true;
      };
      doc.on("update", markChanged);
      try {
        Y.applyUpdate(doc, update);
      } finally {
        doc.off("update", markChanged);
      }
      const current = draftTexts(doc);
      check(current.size === originals.size);
      const ids = originals.keys();
      for (const [id, text] of current) {
        check(ids.next().value === id && originals.get(id) === text);
      }
    }
    return {
      changed,
      state_vector: toBase64(Y.encodeStateVector(doc)),
      update: toBase64(Y.encodeStateAsUpdate(doc, vector)),
    };
  } catch (e) {
    if (e instanceof ArtifactError) throw e;
    throw new ArtifactError(400, "INVALID_SYNC");
  }
}
