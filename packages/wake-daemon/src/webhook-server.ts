import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { WakeEvent } from "@ai-company/wake-core";

const MAX_BODY_BYTES = 1_048_576;
const MAX_CLOCK_SKEW_SECONDS = 300;

export interface WakeWebhookPayload {
  wake_id?: string;
  room_id?: string;
  employee_id?: string;
  trigger_events?: WakeEvent[];
  [key: string]: unknown;
}

export function verifyWakeSignature(
  rawBody: string,
  header: string | undefined,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!header || !secret) return false;
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header.trim());
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds - timestamp) > MAX_CLOCK_SKEW_SECONDS)
    return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const suppliedHex = match[2];
  if (!suppliedHex) return false;
  const supplied = Buffer.from(suppliedHex, "hex");
  const calculated = Buffer.from(expected, "hex");
  return supplied.length === calculated.length && timingSafeEqual(supplied, calculated);
}

async function readBody(request: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += value.length;
    if (size > MAX_BODY_BYTES) throw new Error("PAYLOAD_TOO_LARGE");
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function reply(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

export function createWakeWebhookServer(options: {
  secret: string;
  onPayload: (payload: WakeWebhookPayload) => void | Promise<void>;
  host?: string;
  port?: number;
}): Server {
  if (!options.secret) throw new Error("MISSING_WEBHOOK_SECRET");
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || (request.url ?? "/").split("?", 1)[0] !== "/wake") {
      reply(response, 404, { error: "NOT_FOUND" });
      return;
    }
    try {
      const body = await readBody(request);
      const signature = request.headers["x-kumiro-signature"];
      if (
        !verifyWakeSignature(
          body,
          Array.isArray(signature) ? signature[0] : signature,
          options.secret,
        )
      ) {
        reply(response, 401, { error: "INVALID_SIGNATURE" });
        return;
      }
      const parsed: unknown = JSON.parse(body);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        reply(response, 400, { error: "INVALID_PAYLOAD" });
        return;
      }
      const payload = parsed as WakeWebhookPayload;
      if (!Array.isArray(payload.trigger_events)) {
        reply(response, 400, { error: "TRIGGER_EVENTS_REQUIRED" });
        return;
      }
      await options.onPayload(payload);
      reply(response, 202, { accepted: true, wake_id: payload.wake_id ?? null });
    } catch (error) {
      const code = error instanceof Error && error.message === "PAYLOAD_TOO_LARGE" ? 413 : 400;
      reply(response, code, { error: code === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_PAYLOAD" });
    }
  });
  server.listen(options.port ?? 8788, options.host ?? "127.0.0.1");
  return server;
}
