import { z } from "zod";
import type { AgentRunnerInput } from "../dispatcher.js";
import type { McpClient } from "../mcp-client.js";

type Obj = Record<string, unknown>;
const list = z.object({
  tools: z.array(z.object({ name: z.string(), inputSchema: z.record(z.unknown()) })),
});
const allowed = new Set(
  "room_say room_history room_context room_note task_plan task_create task_list task_claim task_update task_handoff artifact_status artifact_submit artifact_upload review_submit lease_acquire lease_renew lease_release lease_list repo_list".split(
    " ",
  ),
);
const hidden = /^(session|bearer|authorization|x-employee-id)$/i;
export function clean(value: unknown): unknown {
  if (Array.isArray(value))
    return value.filter((x) => typeof x !== "string" || !hidden.test(x)).map(clean);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => !hidden.test(k))
      .map(([k, v]) => [k, clean(v)]),
  );
}
interface LlmApiOptions {
  provider: "openai" | "gemini" | "anthropic";
  model: string;
  apiKey: string;
  maxToolSteps?: number;
  fetchImpl?: typeof fetch;
}
export class LlmApiAdapter {
  constructor(private readonly options: LlmApiOptions) {
    if (!options.apiKey) throw new Error("MISSING_API_KEY");
  }
  private tools?: ReturnType<typeof list.parse>["tools"];
  async prepare(client: McpClient) {
    this.tools ??= list
      .parse(clean(await client.toolsList()))
      .tools.filter((t) => allowed.has(t.name));
  }
  async run({ client, prompt, batch }: AgentRunnerInput) {
    if (!this.tools) await this.prepare(client);
    const { provider, apiKey, model, maxToolSteps = 12 } = this.options;
    const open = provider === "openai",
      gem = provider === "gemini";
    const url = open
      ? "https://api.openai.com/v1/responses"
      : gem
        ? "https://generativelanguage.googleapis.com/v1beta/models/" +
          encodeURIComponent(model) +
          ":generateContent"
        : "https://api.anthropic.com/v1/messages";
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (open) headers.authorization = "Bearer " + apiKey;
    else if (gem) headers["x-goog-api-key"] = apiKey;
    else {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
    }
    const tools = this.tools!.map(({ name, inputSchema }) =>
      open
        ? { type: "function", name, parameters: inputSchema, strict: false }
        : gem
          ? { name, parametersJsonSchema: inputSchema }
          : { name, input_schema: inputSchema },
    );
    const history: Obj[] = [
      gem ? { role: "user", parts: [{ text: prompt }] } : { role: "user", content: prompt },
    ];
    let count = 0;
    for (let step = 0; step < maxToolSteps; step++) {
      const payload = open
        ? { model, input: history, tools, store: false }
        : gem
          ? { contents: history, tools: [{ functionDeclarations: tools }] }
          : { model, max_tokens: 4096, messages: history, tools };
      const response = await (this.options.fetchImpl ?? fetch)(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(120000),
      });
      if (!response.ok) throw new Error("LLM_HTTP_" + response.status);
      const body = (await response.json()) as {
        output?: Obj[];
        content?: Obj[];
        candidates?: { content?: { parts: Obj[] } }[];
        status?: string;
        stop_reason?: string;
      };
      const candidate = body.candidates?.[0]?.content;
      const blocks = open ? body.output : gem ? candidate?.parts : body.content;
      if (!blocks || body.status === "incomplete" || body.stop_reason === "max_tokens")
        throw new Error("LLM_INCOMPLETE");
      if (open) history.push(...blocks);
      else history.push(gem ? candidate! : { role: "assistant", content: blocks });
      const outputs: Obj[] = [];
      for (const block of blocks) {
        if (
          open
            ? block.type !== "function_call"
            : gem
              ? !block.functionCall
              : block.type !== "tool_use"
        )
          continue;
        const call = gem ? (block.functionCall as Obj) : block;
        const name = String(call.name);
        const tool = this.tools!.find((t) => t.name === name);
        if (!tool || ++count > maxToolSteps) throw new Error("TOOL_DENIED");
        const args = z
          .record(z.unknown())
          .parse(clean(open ? JSON.parse(String(call.arguments)) : gem ? call.args : call.input));
        if (args.room_id !== undefined && args.room_id !== batch.room_id)
          throw new Error("WRONG_ROOM");
        const props = (tool.inputSchema.properties ?? {}) as Obj;
        if ("room_id" in props) args.room_id = batch.room_id;
        if (
          "idempotency_key" in props &&
          !/^[A-Za-z0-9_-]{8,80}$/.test(String(args.idempotency_key ?? ""))
        )
          args.idempotency_key = batch.turn_id + "_" + count;
        if (name === "room_say") {
          const mentions = z
            .array(z.string())
            .max(1)
            .parse(args.mentions ?? []);
          if (args.intent === "ack" || args.no_wake || String(args.text).includes("[HUMAN_GATE]"))
            mentions.length = 0;
          args.mentions = mentions;
          args.text = String(args.text).replaceAll("@", "＠");
          delete args.intent;
          delete args.no_wake;
        }
        const result = clean(await client.callTool(name, args));
        outputs.push(
          open
            ? {
                type: "function_call_output",
                call_id: call.call_id,
                output: JSON.stringify(result),
              }
            : gem
              ? { functionResponse: { name, id: call.id, response: { result } } }
              : { type: "tool_result", tool_use_id: call.id, content: JSON.stringify(result) },
        );
        if (
          (name === "review_submit" && args.verdict === "approve") ||
          (name === "room_say" && String(args.text).includes("[HUMAN_GATE]"))
        )
          return { tool_calls_count: count };
      }
      if (!outputs.length) return { tool_calls_count: count };
      if (open) history.push(...outputs);
      else
        history.push(gem ? { role: "user", parts: outputs } : { role: "user", content: outputs });
    }
    throw new Error("TOOL_LIMIT");
  }
}
