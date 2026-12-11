import { Transform } from "node:stream";

import { redactSecrets } from "@ai-company/domain";
export { redactSecrets };

export function createRedactingTransform(extraSecrets: readonly string[] = []): Transform {
  let buffer = "";
  return new Transform({
    decodeStrings: false,
    transform(chunk: Buffer | string, _encoding, callback) {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      buffer += text;
      const lastNewline = buffer.lastIndexOf("\n");
      if (lastNewline >= 0) {
        const complete = buffer.slice(0, lastNewline + 1);
        buffer = buffer.slice(lastNewline + 1);
        callback(null, redactSecrets(complete, extraSecrets));
      } else if (buffer.length > 4096) {
        const flush = buffer;
        buffer = "";
        callback(null, redactSecrets(flush, extraSecrets));
      } else {
        callback();
      }
    },
    flush(callback) {
      if (buffer.length > 0) {
        const tail = buffer;
        buffer = "";
        callback(null, redactSecrets(tail, extraSecrets));
      } else {
        callback();
      }
    },
  });
}
