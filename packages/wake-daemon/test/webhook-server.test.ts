import { afterEach, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { createWakeWebhookServer, verifyWakeSignature } from "../src/webhook-server.js";

const servers: ReturnType<typeof createWakeWebhookServer>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

it("accepts a signed wake payload and rejects stale or forged signatures", async () => {
  const secret = "test-secret";
  const body = JSON.stringify({ wake_id: "w1", room_id: "room_1", trigger_events: [] });
  const now = 1_700_000_000;
  const timestamp = String(now);
  const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  expect(verifyWakeSignature(body, `t=${timestamp},v1=${signature}`, secret, now)).toBe(true);
  expect(verifyWakeSignature(body, `t=${timestamp},v1=${"0".repeat(64)}`, secret, now)).toBe(false);
  expect(verifyWakeSignature(body, `t=${timestamp},v1=${signature}`, secret, now + 301)).toBe(
    false,
  );

  const received: unknown[] = [];
  const server = createWakeWebhookServer({
    port: 18_788,
    secret,
    onPayload: (payload) => {
      received.push(payload);
    },
  });
  servers.push(server);
  const requestTimestamp = Math.floor(Date.now() / 1000);
  const requestSignature = createHmac("sha256", secret)
    .update(`${requestTimestamp}.${body}`)
    .digest("hex");
  const response = await fetch("http://127.0.0.1:18788/wake", {
    method: "POST",
    headers: {
      "x-kumiro-signature": `t=${requestTimestamp},v1=${requestSignature}`,
      "content-type": "application/json",
    },
    body,
  });
  expect(response.status).toBe(202);
  expect(received).toHaveLength(1);
});
