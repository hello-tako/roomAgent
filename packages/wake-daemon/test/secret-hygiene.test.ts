import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { WebhookAgentAdapter } from "../src/adapters/webhook-agent.js";
import { LlmApiAdapter, resolveCompatibleCompletionsUrl } from "../src/adapters/llm-api.js";
import { loadConfig } from "../src/config.js";
import {
  isLoopbackHostname,
  postPinnedJson,
  validateLlmBaseUrl,
  validateWebhookUrl,
} from "../src/ssrf.js";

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

  it("preserves @ in code/emails and allows parallel multi-mentions on room_say", async () => {
    const sent: Record<string, unknown>[] = [];
    let callNum = 0;
    const fetchImpl: typeof fetch = async (url, init) => {
      expect(String(url)).toBe("https://token-api.example.test/v1/chat/completions?api-version=1");
      const req = JSON.parse(String(init?.body)) as { messages: unknown[] };
      callNum += 1;
      if (callNum === 1) {
        return Response.json({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "tc_1",
                    type: "function",
                    function: {
                      name: "room_say",
                      arguments: JSON.stringify({
                        text: "Use @decorator and @kumiro/cli, contact dev@example.test",
                        mentions: ["emp_a", "emp_b", "emp_c", "emp_a"],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      expect(req.messages.length).toBeGreaterThan(2);
      return Response.json({
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }],
      });
    };
    const client = {
      toolsList: async () => ({
        tools: [
          {
            name: "room_say",
            inputSchema: {
              properties: { room_id: {}, text: {}, mentions: {}, idempotency_key: {} },
            },
          },
        ],
      }),
      callTool: async (_name: string, args: Record<string, unknown>) => {
        sent.push(args);
        return { ok: true };
      },
    } as never;
    const adapter = new LlmApiAdapter({
      provider: "openai_compatible",
      baseUrl: "https://token-api.example.test/v1/?api-version=1",
      model: "neo-pro",
      apiKey: "test-key",
      fetchImpl,
    });
    const res = await adapter.run({
      client,
      batch: {
        room_id: "room_1",
        employee_id: "emp_lead",
        from_seq: 1,
        to_seq: 1,
        events: [],
        hop_number: 1,
        turn_id: "turn_0001",
      },
      prompt: "coordinate three agents",
    });
    expect(res.tool_calls_count).toBe(1);
    expect(sent[0]?.text).toBe("Use @decorator and @kumiro/cli, contact dev@example.test");
    expect(sent[0]?.mentions).toEqual(["emp_a", "emp_b", "emp_c"]);
  });

  it("neutralizes @ and strips mentions only when wake suppression triggers", async () => {
    const sent: Record<string, unknown>[] = [];
    const fetchImpl: typeof fetch = async () =>
      Response.json({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tc_gate",
                  type: "function",
                  function: {
                    name: "room_say",
                    arguments: JSON.stringify({
                      text: "[HUMAN_GATE] Please review @owner",
                      mentions: ["emp_a"],
                    }),
                  },
                },
              ],
            },
          },
        ],
      });
    const client = {
      toolsList: async () => ({
        tools: [
          {
            name: "room_say",
            inputSchema: { properties: { room_id: {}, text: {}, mentions: {} } },
          },
        ],
      }),
      callTool: async (_name: string, args: Record<string, unknown>) => {
        sent.push(args);
        return { ok: true };
      },
    } as never;
    const adapter = new LlmApiAdapter({
      provider: "openai_compatible",
      baseUrl: "https://token-api.example.test/v1",
      model: "neo-pro",
      apiKey: "test-key",
      fetchImpl,
    });
    await adapter.run({
      client,
      batch: {
        room_id: "room_1",
        employee_id: "emp_lead",
        from_seq: 1,
        to_seq: 1,
        events: [],
        hop_number: 1,
        turn_id: "turn_0002",
      },
      prompt: "escalate",
    });
    expect(sent[0]?.mentions).toEqual([]);
    expect(sent[0]?.text).toBe("[HUMAN_GATE] Please review ＠owner");
  });

  it("rejects malformed tool JSON arguments cleanly with INVALID_TOOL_ARGS", async () => {
    const fetchImpl: typeof fetch = async () =>
      Response.json({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tc_bad",
                  type: "function",
                  function: { name: "room_say", arguments: "{not valid json" },
                },
              ],
            },
          },
        ],
      });
    const client = {
      toolsList: async () => ({
        tools: [{ name: "room_say", inputSchema: { properties: { text: {} } } }],
      }),
      callTool: async () => ({ ok: true }),
    } as never;
    const adapter = new LlmApiAdapter({
      provider: "openai_compatible",
      baseUrl: "https://token-api.example.test/v1",
      model: "neo-pro",
      apiKey: "test-key",
      fetchImpl,
    });
    await expect(
      adapter.run({
        client,
        batch: {
          room_id: "room_1",
          employee_id: "emp_lead",
          from_seq: 1,
          to_seq: 1,
          events: [],
          hop_number: 1,
          turn_id: "turn_0003",
        },
        prompt: "bad args",
      }),
    ).rejects.toThrow("INVALID_TOOL_ARGS");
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

  it("rejects insecure and private webhook and LLM base URLs while allowing explicit loopback", () => {
    for (const url of [
      "http://example.test",
      "https://127.0.0.1/hook",
      "https://169.254.169.254",
      "https://[::1]",
    ]) {
      expect(() => validateWebhookUrl(url)).toThrow();
      expect(() => validateLlmBaseUrl(url, false)).toThrow();
    }
    expect(validateWebhookUrl("https://agent.example.test/hook").hostname).toBe(
      "agent.example.test",
    );
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
    expect(isLoopbackHostname("169.254.169.254")).toBe(false);

    expect(resolveCompatibleCompletionsUrl("http://127.0.0.1:11434/v1?x=1", true).toString()).toBe(
      "http://127.0.0.1:11434/v1/chat/completions?x=1",
    );
    expect(() => validateLlmBaseUrl("http://user:pass@127.0.0.1:11434/v1", true)).toThrow();
    expect(() => validateLlmBaseUrl("http://127.0.0.1:11434/v1#frag", true)).toThrow();

    const cfg = loadConfig({
      mcp_url: "https://api.example.test/mcp",
      state_db_path: ":memory:",
      agents: [
        {
          name: "Ollama Local",
          employee_id: "emp_local",
          bearer_env: "KUMIRO_BEARER",
          rooms: ["room_1"],
          adapter: {
            kind: "llm_api",
            provider: "openai_compatible",
            model: "qwen2.5-coder",
            base_url: "http://127.0.0.1:11434/v1",
            allow_loopback_http: true,
          },
        },
      ],
    });
    expect(cfg.agents[0]?.adapter.kind).toBe("llm_api");
  });

  it("blocks 3xx redirects and oversized bodies in postPinnedJson", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/redirect") {
        res.statusCode = 302;
        res.setHeader("location", "http://169.254.169.254/latest/meta-data/");
        res.end();
        return;
      }
      if (req.url === "/big") {
        res.statusCode = 200;
        res.end("x".repeat(2048));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(
        postPinnedJson(
          new URL(`http://127.0.0.1:${port}/redirect`),
          "{}",
          { "content-type": "application/json" },
          AbortSignal.timeout(5000),
          { allowLoopback: true },
        ),
      ).rejects.toThrow("LLM_REDIRECT_BLOCKED");

      await expect(
        postPinnedJson(
          new URL(`http://127.0.0.1:${port}/big`),
          "{}",
          { "content-type": "application/json" },
          AbortSignal.timeout(5000),
          { allowLoopback: true, maxBytes: 1024 },
        ),
      ).rejects.toThrow("LLM_RESPONSE_TOO_LARGE");

      const ok = await postPinnedJson(
        new URL(`http://127.0.0.1:${port}/ok`),
        "{}",
        { "content-type": "application/json" },
        AbortSignal.timeout(5000),
        { allowLoopback: true },
      );
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.text)).toEqual({ ok: true });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("blocks reserved/malformed extra_headers, unsupported provider base_url, and remote key-less configs", () => {
    expect(
      () =>
        new LlmApiAdapter({
          provider: "openai_compatible",
          model: "m",
          apiKey: "k",
          baseUrl: "https://llm.example.test/v1",
          extraHeaders: { Host: "evil.internal" },
        }),
    ).toThrow("INVALID_EXTRA_HEADER");

    expect(
      () =>
        new LlmApiAdapter({
          provider: "openai_compatible",
          model: "m",
          apiKey: "k",
          baseUrl: "https://llm.example.test/v1",
          extraHeaders: { "Content-Type": "text/plain" },
        }),
    ).toThrow("INVALID_EXTRA_HEADER");

    expect(
      () =>
        new LlmApiAdapter({
          provider: "openai_compatible",
          model: "m",
          apiKey: "k",
          baseUrl: "https://llm.example.test/v1",
          extraHeaders: { "X-Custom": "ok\r\nX-Injected: 1" },
        }),
    ).toThrow("INVALID_EXTRA_HEADER");

    expect(
      () =>
        new LlmApiAdapter({
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          apiKey: "k",
          baseUrl: "https://proxy.example.test/v1",
        }),
    ).toThrow("UNSUPPORTED_BASE_URL");

    expect(
      () =>
        new LlmApiAdapter({
          provider: "openai_compatible",
          model: "m",
          apiKey: "",
          baseUrl: "https://remote.example.test/v1",
          allowLoopbackHttp: true,
        }),
    ).toThrow("MISSING_API_KEY");

    expect(() =>
      loadConfig({
        mcp_url: "https://api.example.test/mcp",
        state_db_path: ":memory:",
        agents: [
          {
            name: "Bad",
            employee_id: "emp_bad",
            bearer_env: "KUMIRO_BEARER",
            rooms: ["room_1"],
            adapter: {
              kind: "llm_api",
              provider: "openai_compatible",
              model: "m",
              base_url: "https://remote.example.test/v1",
              allow_loopback_http: true,
              extra_headers: Object.fromEntries([["X-Api-Key", "test-value"]]),
            },
          },
        ],
      }),
    ).toThrow();
  });

  it("caps excess inline prose @mentions while keeping code/emails, validates text type, and handles malformed LLM JSON/tool_calls", async () => {
    const sent: Record<string, unknown>[] = [];
    let mode: "inline_cap" | "bad_text" | "bad_json" | "bad_tool_call" = "inline_cap";
    let step = 0;
    const fetchImpl: typeof fetch = async () => {
      if (mode === "bad_json") {
        return new Response("<html>502</html>", { status: 200 });
      }
      if (mode === "bad_tool_call") {
        return Response.json({
          choices: [
            { finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{}] } },
          ],
        });
      }
      step += 1;
      if (step > 1) {
        return Response.json({
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        });
      }
      const args =
        mode === "bad_text"
          ? { mentions: ["emp_a"] }
          : {
              text: "Ping @a @b @c @d and keep `@code` + dev@example.test",
              mentions: ["emp_1", "emp_1"],
            };
      return Response.json({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tc_cap",
                  type: "function",
                  function: { name: "room_say", arguments: JSON.stringify(args) },
                },
              ],
            },
          },
        ],
      });
    };
    const client = {
      toolsList: async () => ({
        tools: [
          {
            name: "room_say",
            inputSchema: { properties: { room_id: {}, text: {}, mentions: {} } },
          },
        ],
      }),
      callTool: async (_name: string, args: Record<string, unknown>) => {
        sent.push(args);
        return { ok: true };
      },
    } as never;
    const batch = {
      room_id: "room_1",
      employee_id: "emp_lead",
      from_seq: 1,
      to_seq: 1,
      events: [],
      hop_number: 1,
      turn_id: "turn_cap",
    };
    const adapter = new LlmApiAdapter({
      provider: "openai_compatible",
      baseUrl: "https://token-api.example.test/v1",
      model: "neo-pro",
      apiKey: "test-key",
      maxMentions: 3,
      fetchImpl,
    });

    await adapter.run({ client, batch, prompt: "test cap" });
    expect(sent[0]?.mentions).toEqual(["emp_1"]);
    // maxMentions=3, 1 explicit mention => 2 inline mentions kept (@a, @b), @c & @d neutralized; code & email preserved
    expect(sent[0]?.text).toBe("Ping @a @b ＠c ＠d and keep `@code` + dev@example.test");

    mode = "bad_text";
    step = 0;
    await expect(adapter.run({ client, batch, prompt: "missing text" })).rejects.toThrow(
      "INVALID_TOOL_ARGS",
    );

    mode = "bad_json";
    await expect(adapter.run({ client, batch, prompt: "bad json" })).rejects.toThrow(
      "LLM_INVALID_JSON",
    );

    mode = "bad_tool_call";
    await expect(adapter.run({ client, batch, prompt: "bad tc" })).rejects.toThrow(
      "LLM_INVALID_RESPONSE",
    );

    // L-1 IPv4-mapped IPv6 hex form & narrowed 2001: IPv6 blocking
    expect(isLoopbackHostname("[::ffff:7f00:1]")).toBe(true);
    expect(() => validateLlmBaseUrl("https://[2001:db8::1]/v1", false)).toThrow("LLM_URL_BLOCKED");
    expect(validateLlmBaseUrl("https://[2001:4860:4860::8888]/v1", false).hostname).toBe(
      "[2001:4860:4860::8888]",
    );
  });

  it("caps multi-word display names sharing a first word and emoji-prefixed inline @mentions", async () => {
    const sent: Record<string, unknown>[] = [];
    let callIdx = 0;
    const payloads = [
      { text: "@Agent 1 @Agent 2 @Agent 3 @Agent 4", mentions: [] },
      { text: "@🤖1 @🤖2 @🤖3 @@Agent 5", mentions: ["emp_1"] },
    ];
    const fetchImpl: typeof fetch = async () => {
      const idx = callIdx;
      callIdx += 1;
      if (idx % 2 === 1) {
        return Response.json({
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        });
      }
      const p = payloads[Math.floor(idx / 2)]!;
      return Response.json({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: `tc_mw_${idx}`,
                  type: "function",
                  function: { name: "room_say", arguments: JSON.stringify(p) },
                },
              ],
            },
          },
        ],
      });
    };
    const client = {
      toolsList: async () => ({
        tools: [
          {
            name: "room_say",
            inputSchema: { properties: { room_id: {}, text: {}, mentions: {} } },
          },
        ],
      }),
      callTool: async (_name: string, args: Record<string, unknown>) => {
        sent.push(args);
        return { ok: true };
      },
    } as never;
    const batch = {
      room_id: "room_1",
      employee_id: "emp_lead",
      from_seq: 1,
      to_seq: 1,
      events: [],
      hop_number: 1,
      turn_id: "turn_mw",
    };
    const adapter = new LlmApiAdapter({
      provider: "openai_compatible",
      baseUrl: "https://token-api.example.test/v1",
      model: "neo-pro",
      apiKey: "test-key",
      maxMentions: 2,
      fetchImpl,
    });
    await adapter.run({ client, batch, prompt: "multiword" });
    expect(sent[0]?.text).toBe("@Agent 1 @Agent 2 ＠Agent 3 ＠Agent 4");

    await adapter.run({ client, batch: { ...batch, turn_id: "turn_emoji" }, prompt: "emoji" });
    // maxMentions=2, 1 explicit mention => 1 inline mention kept (@🤖1), @🤖2/@🤖3 neutralized, @@ preserved intact
    expect(sent[1]?.text).toBe("@🤖1 ＠🤖2 ＠🤖3 @@Agent 5");
  });
});
