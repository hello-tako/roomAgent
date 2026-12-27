import { describe, expect, it } from "vitest";
import { WebhookAgentAdapter } from "../src/adapters/webhook-agent.js";
import { LlmApiAdapter } from "../src/adapters/llm-api.js";
import { validateWebhookUrl } from "../src/ssrf.js";
describe("wake daemon hygiene", () => {
  it("does not expose MCP session fields to the LLM tools payload", async () => {
    let body = "";
    const fetchImpl: typeof fetch = async (_url, init) => {
      body = String(init?.body);
      return new Response(JSON.stringify({ output_text: "done", output: [] }), { status: 200 });
    };
    const client = {
      toolsList: async () => ({
        tools: [{ name: "room_say", inputSchema: { properties: { session: {}, body: {} } } }],
      }),
    } as never;
    const adapter = new LlmApiAdapter({
      provider: "openai",
      model: "x",
      apiKey: "secret",
      fetchImpl,
    });
    await adapter.run({
      client,
      batch: {
        room_id: "r",
        employee_id: "e",
        from_seq: 1,
        to_seq: 1,
        events: [],
        hop_number: 1,
        turn_id: "t",
      },
      prompt: "x",
    });
    expect(body).not.toContain("session");
    expect(body).not.toContain("secret");
  });
  it("signs webhook payloads", async () => {
    let request: RequestInit | undefined;
    const adapter = new WebhookAgentAdapter(
      "https://example.test",
      "secret",
      1000,
      async (_u, i) => {
        request = i;
        return new Response("ok", { status: 200 });
      },
    );
    await adapter.run({
      batch: {
        room_id: "r",
        employee_id: "e",
        from_seq: 1,
        to_seq: 1,
        events: [],
        hop_number: 1,
        turn_id: "t",
      },
      prompt: "x",
      client: {} as never,
    });
    expect(request?.headers).toHaveProperty("x-kumiro-signature");
    expect(String(request?.body)).not.toContain("secret");
  });
  it("rejects insecure and private webhook destinations", () => {
    for (const url of [
      "http://example.test",
      "https://127.0.0.1/hook",
      "https://169.254.169.254",
      "https://[::1]",
    ])
      expect(() => validateWebhookUrl(url)).toThrow();
    expect(validateWebhookUrl("https://agent.example.test/hook").hostname).toBe(
      "agent.example.test",
    );
  });
});
