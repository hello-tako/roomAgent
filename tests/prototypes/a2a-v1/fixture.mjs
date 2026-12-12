/* global Buffer */
// Test-only synthetic peer. No network client, files, model, subprocess or production bindings.
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";

const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const keys = (v, ...allowed) => object(v) && Object.keys(v).every((k) => allowed.includes(k));
const uuid = (v) =>
  typeof v === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);
const denied = { code: -32001, message: "Task not found" };
const invalid = { code: -32602, message: "Invalid parameters" };
const unsupported = { code: -32004, message: "Unsupported operation" };
const frame = (res, id, result) =>
  res.write("data: " + JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n\n");
function grant(org, employee) {
  return { key: randomBytes(32).toString("hex"), org, employee, assignment: randomUUID() };
}

export async function startDraftFixture({ enableDrafts = false } = {}) {
  const org = randomUUID(),
    alice = grant(org, randomUUID()),
    bob = grant(org, randomUUID()),
    elsewhere = grant(randomUUID(), alice.employee),
    differentAssignment = grant(org, alice.employee);
  const grants = new Map(
    [alice, bob, elsewhere, differentAssignment].map((x) => ["Bearer " + x.key, x]),
  );
  const records = new Map(),
    byAssignment = new Map();
  const view = (r) => ({
    id: r.id,
    contextId: r.context,
    status: { state: r.state },
    ...(r.artifact ? { artifacts: [r.artifact] } : {}),
  });
  const scope = (a) => [a.org, a.employee, a.assignment].join(":");
  const sockets = new Set();
  const waitingReplay = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    const json = (status, obj) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(obj));
    };
    let id = null;
    const fail = (e) => json(200, { jsonrpc: "2.0", id, error: e });
    try {
      if (
        req.headers.host !== `127.0.0.1:${server.address()?.port}` ||
        req.headers.origin !== undefined
      )
        return json(403, { error: "Local native client required" });
      if (req.method !== "POST" || req.url !== "/rpc") return json(404, { error: "Not found" });
      const actor = grants.get(req.headers.authorization);
      if (!actor) {
        res.setHeader("www-authenticate", 'Bearer realm="local-fixture"');
        return json(401, { error: "Unauthorized" });
      }
      if (req.headers["content-type"] !== "application/json")
        return json(415, { error: "JSON required" });
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > 8192) return json(413, { error: "Too large" });
        chunks.push(chunk);
      }
      let rpc;
      try {
        rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return fail({ code: -32700, message: "Invalid JSON" });
      }
      if (
        !object(rpc) ||
        rpc.jsonrpc !== "2.0" ||
        !(typeof rpc.id === "string" || Number.isSafeInteger(rpc.id))
      )
        return fail({ code: -32600, message: "Invalid request" });
      id = rpc.id;
      if (req.headers["a2a-version"] !== "1.0")
        return fail({ code: -32009, message: "Version not supported" });
      const method = rpc.method,
        p = rpc.params;
      if (method === "SendMessage") {
        if (enableDrafts !== true) return fail(unsupported);
        if (!keys(p, "message", "configuration") || !keys(p.message, "messageId", "role", "parts"))
          return fail(invalid);
        const m = p.message,
          cfg = p.configuration ?? {};
        if (
          !keys(cfg, "returnImmediately") ||
          (Object.hasOwn(cfg, "returnImmediately") && typeof cfg.returnImmediately !== "boolean")
        )
          return fail(unsupported);
        if (
          !uuid(m.messageId) ||
          m.role !== "ROLE_USER" ||
          !Array.isArray(m.parts) ||
          m.parts.length !== 1
        )
          return fail(invalid);
        const part = m.parts[0];
        if (
          !keys(part, "text") ||
          typeof part.text !== "string" ||
          !part.text.length ||
          part.text.length > 128
        )
          return fail({ code: -32005, message: "Only one bounded text part is supported" });
        // The text is never executed, fetched, transmitted or inserted into the draft.
        const owner = scope(actor);
        let r = byAssignment.get(owner);
        const isNew = !r;
        if (r && (r.message !== m.messageId || r.text !== part.text)) return fail(invalid);
        if (!r) {
          r = {
            id: randomUUID(),
            context: randomUUID(),
            owner,
            message: m.messageId,
            text: part.text,
            state: "TASK_STATE_WORKING",
            streams: new Map(),
          };
          r.done = new Promise((ok) => {
            r.settle = ok;
          });
          byAssignment.set(owner, r);
          records.set(r.id, r);
        }
        // Synchronous fixture mode produces the draft locally; default SendMessage must not
        // return a nonterminal task. Async mode advances only via the host-side test clock.
        if (!cfg.returnImmediately) {
          if (isNew) finish(r.id);
          else {
            if (!r.artifact) waitingReplay.resolve();
            await r.done;
          }
        }
        return json(200, { jsonrpc: "2.0", id, result: { task: view(r) } });
      }
      if (!["GetTask", "SubscribeToTask"].includes(method))
        return fail(
          [
            "SendStreamingMessage",
            "ListTasks",
            "CancelTask",
            "CreateTaskPushNotificationConfig",
            "GetExtendedAgentCard",
          ].includes(method)
            ? unsupported
            : { code: -32601, message: "Method not found" },
        );
      if (
        !keys(p, "id", ...(method === "GetTask" ? ["historyLength"] : [])) ||
        !uuid(p.id) ||
        (Object.hasOwn(p, "historyLength") &&
          (!Number.isSafeInteger(p.historyLength) || p.historyLength < 0))
      )
        return fail(invalid);
      const r = records.get(p.id);
      if (!r || r.owner !== scope(actor)) return fail(denied);
      if (method === "GetTask") return json(200, { jsonrpc: "2.0", id, result: view(r) });
      if (r.state === "TASK_STATE_COMPLETED") return fail(unsupported);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      r.streams.set(res, id);
      res.on("close", () => r.streams.delete(res));
      frame(res, id, { task: view(r) });
    } catch {
      if (!res.headersSent) json(500, { error: "Fixture failed" });
      else res.destroy();
    }
  });
  function finish(taskId) {
    const r = records.get(taskId);
    if (!r || r.artifact) return;
    r.artifact = {
      artifactId: randomUUID(),
      name: "Unsent sample reply",
      parts: [{ text: "Draft only: we will review the sample request.", mediaType: "text/plain" }],
    };
    r.state = "TASK_STATE_COMPLETED";
    r.settle();
    for (const [res, id] of r.streams) {
      if (res.destroyed) continue;
      const ref = { taskId: r.id, contextId: r.context };
      frame(res, id, { artifactUpdate: { ...ref, artifact: r.artifact, lastChunk: true } });
      frame(res, id, { statusUpdate: { ...ref, status: { state: r.state } } });
      res.end();
    }
  }
  server.requestTimeout = 5000;
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise((ok, no) => {
    server.once("error", no);
    server.listen(0, "127.0.0.1", ok);
  });
  return {
    port: server.address().port,
    alice: alice.key,
    bob: bob.key,
    elsewhere: elsewhere.key,
    differentAssignment: differentAssignment.key,
    finishDraft: finish,
    count: () => records.size,
    whenReplayIsWaiting: () => waitingReplay.promise,
    close: () =>
      new Promise((ok) => {
        server.close(ok);
        for (const s of sockets) s.destroy();
      }),
  };
}
