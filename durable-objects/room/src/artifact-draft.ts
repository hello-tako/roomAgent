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
  const doc = new Y.Doc();
  const regions = doc.getMap<Y.Text>("regions");
  const order = doc.getArray<string>("order");
  doc.transact(() => {
    for (const region of input) {
      check(typeof region?.text === "string");
      const id = crypto.randomUUID();
      regions.set(id, new Y.Text(region.text));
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

export function materialize(doc: Y.Doc): Region[] {
  const regions = doc.getMap<Y.Text>("regions");
  return doc
    .getArray<string>("order")
    .toArray()
    .map((id) => ({ id, text: regions.get(id)!.toString() }));
}

export function encode(doc: Y.Doc) {
  const bytes = Y.encodeStateAsUpdate(doc);
  if (bytes.length > 512 * 1024) throw new ArtifactError(413, "STATE_TOO_LARGE");
  return bytes;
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
    if (body.update !== undefined) {
      const regions = doc.getMap<Y.Text>("regions");
      const originals = new Map(regions.entries());
      const order = doc.getArray<string>("order");
      const ids = order.toArray();
      const update = fromBase64(body.update, 262144);
      const decoded = Y.decodeUpdate(update);
      check(
        decoded.structs.length <= 4096 &&
          decoded.structs.every(
            (s) =>
              s instanceof Y.Item &&
              s.parentSub === null &&
              (s.content instanceof Y.ContentString || s.content instanceof Y.ContentDeleted),
          ),
      );
      doc.on("update", () => {
        changed = true;
      });
      Y.applyUpdate(doc, update);
      if (doc.store.pendingStructs || doc.store.pendingDs) conflict("RESYNC_REQUIRED");
      check(doc.share.size === 2 && regions.size === ids.length && order.length === ids.length);
      for (const [index, id] of ids.entries()) {
        const text = regions.get(id);
        check(order.get(index) === id && text && text === originals.get(id));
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
