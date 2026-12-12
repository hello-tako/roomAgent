/* global AbortController, AbortSignal, TextDecoder, fetch */
// Independent wire consumer: no fixture imports, peer URLs, redirects, discovery, or retries.
import { randomUUID } from "node:crypto";
export function localClient(port, grant, version = "1.0") {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{64}$/.test(grant))
    throw Error("Invalid local fixture");
  const endpoint = `http://127.0.0.1:${port}/rpc`;
  async function request(method, params, stream = false) {
    const id = randomUUID(),
      controller = new AbortController();
    const res = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      headers: {
        authorization: "Bearer " + grant,
        "a2a-version": version,
        "content-type": "application/json",
        accept: stream ? "text/event-stream, application/json" : "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    if (res.status !== 200) throw Error("HTTP " + res.status);
    function result(msg) {
      if (msg.jsonrpc !== "2.0" || msg.id !== id) throw Error("Uncorrelated response");
      if (msg.error) throw Object.assign(Error("RPC " + msg.error.code), { code: msg.error.code });
      if (!msg.result || typeof msg.result !== "object") throw Error("Invalid result");
      return msg.result;
    }
    if (res.headers.get("content-type")?.startsWith("application/json"))
      return result(await res.json());
    if (!stream || !res.headers.get("content-type")?.startsWith("text/event-stream"))
      throw Error("Unexpected media type");
    const reader = res.body.getReader(),
      decoder = new TextDecoder();
    let buffer = "";
    async function next() {
      while (!buffer.includes("\n\n")) {
        const { value, done } = await reader.read();
        if (done) {
          if (buffer.length) throw Error("Truncated event");
          return null;
        }
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > 16384) {
          controller.abort();
          throw Error("Oversized event");
        }
      }
      const end = buffer.indexOf("\n\n"),
        entry = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (!entry.startsWith("data: ")) throw Error("Invalid fixture SSE frame");
      return result(JSON.parse(entry.slice(6)));
    }
    return { next, disconnect: () => controller.abort() };
  }
  return {
    request,
    send: (messageId, text, immediate) =>
      request("SendMessage", {
        message: { messageId, role: "ROLE_USER", parts: [{ text }] },
        ...(immediate === undefined ? {} : { configuration: { returnImmediately: immediate } }),
      }),
    get: (id) => request("GetTask", { id, historyLength: 0 }),
    subscribe: (id) => request("SubscribeToTask", { id }, true),
  };
}
