import { expect, it } from "vitest";
import * as Y from "yjs";
import {
  createDraft,
  encode,
  materialize,
  packDraft,
  restore,
  sync,
  validate,
} from "../../../durable-objects/room/src/artifact-draft";

const limit = 512 * 1024;
const draft = () => createDraft([{ text: "Chào" }, { text: "" }, { text: "世界" }]);
const first = (doc: Y.Doc) =>
  doc.getMap<Y.Text>("regions").get(doc.getArray<string>("order").get(0))!;

function update(doc: Y.Doc, vector?: Uint8Array) {
  const bytes = Y.encodeStateAsUpdate(doc, vector);
  let value = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    value += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return { update: btoa(value) };
}

it.each(["regions", "order", "unknown"])("rejects live and deleted root text on %s", (root) => {
  const other = new Y.Doc();
  const text = other.getText(root);
  text.insert(0, "hidden");
  for (const deleted of [false, true]) {
    if (deleted) text.delete(0, text.length);
    expect(() => sync(draft(), update(other))).toThrowError(
      expect.objectContaining({ status: 400 }),
    );
    const polluted = draft();
    Y.applyUpdate(polluted, Y.encodeStateAsUpdate(other));
    expect(() => packDraft(polluted)).toThrowError(expect.objectContaining({ status: 400 }));
    expect(() => sync(polluted, {})).toThrowError(expect.objectContaining({ status: 400 }));
  }
});

it("rejects a tombstone whose parent is inherited from an order entry", () => {
  const server = draft();
  const client = new Y.Doc();
  Y.applyUpdate(client, encode(server));
  const hidden = client.getText("order");
  hidden.insert(0, "hidden");
  hidden.delete(0, 6);
  expect(() => sync(server, update(client, Y.encodeStateVector(server)))).toThrowError(
    expect.objectContaining({ status: 400 }),
  );
});

it.each<[string, (doc: Y.Doc) => void]>([
  ["a text attribute", (doc) => first(doc).setAttribute("hidden", "value")],
  ["a nested map", (doc) => first(doc).setAttribute("hidden", new Y.Map())],
  ["an embed", (doc) => first(doc).insertEmbed(0, { hidden: true })],
  ["formatting", (doc) => first(doc).format(0, 1, { bold: true })],
  ["an unordered text", (doc) => doc.getMap("regions").set("extra", new Y.Text("hidden"))],
  [
    "an XML text",
    (doc) => doc.getMap("regions").set(doc.getArray<string>("order").get(0), new Y.XmlText()),
  ],
  [
    "a deleted map key",
    (doc) => {
      const regions = doc.getMap("regions");
      regions.set("extra", "hidden");
      regions.delete("extra");
    },
  ],
])("rejects %s under regions on sync and before saving", (_, edit) => {
  const server = draft();
  const client = restore(encode(server));
  edit(client);
  expect(() => sync(server, update(client, Y.encodeStateVector(server)))).toThrowError(
    expect.objectContaining({ status: 400 }),
  );
  expect(() => packDraft(client)).toThrowError(expect.objectContaining({ status: 400 }));
});

it("converges for reversed independent edits, retries and text tombstones", () => {
  const base = encode(draft());
  const left = restore(base);
  const right = restore(base);
  const vector = Y.encodeStateVector(left);
  first(left).insert(0, "Xin ");
  first(right).insert(4, "!?");
  first(right).delete(5, 1);
  const a = update(left, vector);
  const b = update(right, vector);
  for (const edits of [
    [a, b],
    [b, a],
  ]) {
    const server = restore(base);
    for (const edit of edits) expect(sync(server, edit).changed).toBe(true);
    for (const edit of edits) expect(sync(server, edit).changed).toBe(false);
    expect(first(server).toString()).toBe("Xin Chào!");
    const packed = packDraft(server);
    expect(packed.compacted).toBe(false);
    expect(packed.bytes).toEqual(encode(server));
  }
});

it("requests missing dependencies and accepts a complete resend", () => {
  const server = draft();
  const client = restore(encode(server));
  first(client).insert(0, "a");
  const partial = Y.encodeStateVector(client);
  first(client).insert(1, "b");
  expect(() => sync(restore(encode(server)), update(client, partial))).toThrow("RESYNC_REQUIRED");
  expect(sync(server, update(client, Y.encodeStateVector(server))).changed).toBe(true);
  expect(first(server).toString()).toBe("abChào");
});

// Rotate the Yjs author for each edit inside one transaction to avoid copying
// the full state vector 30,000 times. Each author leaves a letter and a deletion.
function editBatch(doc: Y.Doc, start: number, count: number) {
  const text = first(doc);
  let prefix = "";
  doc.transact(() => {
    for (let i = start; i < start + count; i++) {
      doc.clientID = 0xf0000000 + i;
      // The server's initial or rebuilt document has a random author ID.
      if (doc.store.clients.has(doc.clientID)) doc.clientID = 0xe0000000 + i;
      const letter = String.fromCharCode(97 + (i % 26));
      text.insert(0, letter + "-");
      text.delete(1, 1);
      prefix = letter + prefix;
    }
  });
  return prefix;
}

it("keeps 30,000 distinct client edits continuous through sync, compaction and reload", () => {
  let server = draft();
  const expected = materialize(server);
  let compactions = 0;
  const batch = 1000;
  for (let start = 0; start < 30_000; start += batch) {
    const client = restore(encode(server));
    const before = server.store.clients.size;
    expected[0]!.text = editBatch(client, start, batch) + expected[0]!.text;
    expect(sync(server, update(client, Y.encodeStateVector(server))).changed).toBe(true);
    expect(server.store.clients.size).toBe(before + batch);
    validate("document", materialize(server));
    const raw = Y.encodeStateAsUpdate(server);
    const packed = packDraft(server);
    expect(packed.compacted).toBe(raw.length > limit * 0.6);
    expect(packed.bytes.length).toBeLessThanOrEqual(limit);
    server = restore(packed.bytes);
    expect(materialize(server)).toEqual(expected);
    if (packed.compacted) {
      compactions++;
      expect(packed.bytes.length).toBeLessThan(raw.length);
      expect(server.store.clients.size).toBe(1);
    }
  }
  expect(compactions).toBeGreaterThan(0);
});

it("rebuilds over-limit history before enforcing the hard cap on saved bytes", () => {
  const doc = draft();
  editBatch(doc, 0, 15_000);
  const expected = materialize(doc);
  validate("document", expected);
  expect(() => encode(doc)).toThrow("STATE_TOO_LARGE");
  const packed = packDraft(doc);
  expect(packed.compacted).toBe(true);
  expect(materialize(restore(packed.bytes))).toEqual(expected);
  expect(() => packDraft(createDraft([{ text: "x".repeat(limit) }]))).toThrowError(
    expect.objectContaining({ status: 413, message: "STATE_TOO_LARGE" }),
  );
});
