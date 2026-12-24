import { createHmac } from "node:crypto";
import type { AgentRunnerAdapter } from "../dispatcher.js";
import { validateWebhookUrl, postSigned } from "../ssrf.js";
import { redactExactSecrets, sanitizeWakeBatch, sanitizeWakeContext } from "@ai-company/wake-core";
export class WebhookAgentAdapter implements AgentRunnerAdapter {
  private readonly url: string;
  constructor(
    rawUrl: string,
    private readonly secret: string,
    private readonly timeoutMs = 30_000,
    private readonly fetchImpl?: typeof fetch,
  ) {
    if (!secret) throw new Error("MISSING_SIGNING_SECRET");
    this.url = validateWebhookUrl(rawUrl).toString();
  }
  async run({
    batch,
    client,
    context,
  }: Parameters<AgentRunnerAdapter["run"]>[0]): Promise<{ tool_calls_count: number }> {
    const safeBatch = sanitizeWakeBatch(batch);
    const body = redactExactSecrets(
      JSON.stringify({
        wake_id: batch.turn_id,
        room_id: batch.room_id,
        employee_id: batch.employee_id,
        hop_number: batch.hop_number,
        trigger_events: safeBatch.events,
        room_context: sanitizeWakeContext(context),
      }),
      [this.secret],
    );
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", this.secret).update(`${ts}.${body}`).digest("hex");
    const headers = {
      "content-type": "application/json",
      "x-kumiro-signature": `t=${ts},v1=${sig}`,
    };
    const signal = AbortSignal.timeout(this.timeoutMs);
    if (this.fetchImpl) {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        body,
        headers,
        signal,
        redirect: "error",
      });
      if (!response.ok) throw new Error("WEBHOOK_FAILED");
    } else await postSigned(new URL(this.url), body, headers, signal);
    return { tool_calls_count: 0 };
  }
}
