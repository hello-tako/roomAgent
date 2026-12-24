import { z } from "zod";
import { redactExactSecrets } from "@ai-company/wake-core";
import { HEADER_NAME_RE, RESERVED_LLM_HEADERS } from "../config.js";
import type { AgentRunnerInput } from "../dispatcher.js";
import type { McpClient } from "../mcp-client.js";
import { isLoopbackHostname, postPinnedJson, validateLlmBaseUrl } from "../ssrf.js";

type Obj = Record<string, unknown>;
const list = z.object({
  tools: z.array(z.object({ name: z.string(), inputSchema: z.record(z.unknown()) })),
});
const allowed = new Set(
  "room_say room_history room_context room_note room_memory_search agent_memory_save agent_memory_search task_plan task_create task_list task_claim task_update task_handoff artifact_status artifact_submit artifact_upload review_submit lease_acquire lease_renew lease_release lease_list repo_list".split(
    " ",
  ),
);
const hidden = /^(session|bearer|authorization|x-employee-id)$/i;
const sensitivePrompt =
  /((?:secret|token|password|bearer|authorization|api[_-]?key|private[_-]?key)\s*[:=]\s*)([^\s,}\]]+)/gi;

const compatToolCallSchema = z.object({
  id: z.string().min(1),
  type: z.string().optional(),
  function: z.object({
    name: z.string().min(1),
    arguments: z.unknown(),
  }),
});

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

export function resolveCompatibleCompletionsUrl(baseUrl: string, allowLoopbackHttp = false): URL {
  const u = validateLlmBaseUrl(baseUrl, allowLoopbackHttp);
  const trimmedPath = u.pathname.replace(/\/+$/, "");
  u.pathname = trimmedPath.endsWith("/chat/completions")
    ? trimmedPath
    : `${trimmedPath}/chat/completions`;
  return u;
}

function sanitizeExtraHeaders(extraHeaders?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!extraHeaders) return out;
  for (const [key, value] of Object.entries(extraHeaders)) {
    const lower = key.toLowerCase();
    if (!HEADER_NAME_RE.test(key) || RESERVED_LLM_HEADERS.has(lower)) {
      throw new Error("INVALID_EXTRA_HEADER");
    }
    if (typeof value !== "string" || /[\r\n\0]/.test(value)) {
      throw new Error("INVALID_EXTRA_HEADER");
    }
    out[lower] = value;
  }
  return out;
}

/**
 * Limits inline prose `@handle` tokens outside fenced/inline code spans and emails
 * (matching `@ai-company/domain` `resolveRoomMentions` fence and Unicode boundaries)
 * so prose cannot bypass `maxMentions` wake fan-out limits.
 */
function capInlineProseMentions(text: string, remainingBudget: number): string {
  let allowedCount = Math.max(0, remainingBudget);
  const codeRe = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|(`{1,2})[^`\n]*?\2/gu;
  const replaceProse = (segment: string): string =>
    segment.replace(/(?<![\p{L}\p{M}\p{N}_.+%@-])@+(?=\S)/gu, (match) => {
      if (match.length > 1) return match;
      if (allowedCount > 0) {
        allowedCount -= 1;
        return match;
      }
      return "＠";
    });

  let out = "";
  let lastIndex = 0;
  for (const m of text.matchAll(codeRe)) {
    const idx = m.index ?? 0;
    if (idx > lastIndex) out += replaceProse(text.slice(lastIndex, idx));
    out += m[0];
    lastIndex = idx + m[0].length;
  }
  if (lastIndex < text.length) out += replaceProse(text.slice(lastIndex));
  return out;
}

function parseToolArgs(raw: unknown): Obj {
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return z.record(z.unknown()).parse(clean(parsed));
    } catch {
      throw new Error("INVALID_TOOL_ARGS");
    }
  }
  try {
    return z.record(z.unknown()).parse(clean(raw));
  } catch {
    throw new Error("INVALID_TOOL_ARGS");
  }
}

export interface LlmApiOptions {
  provider: "openai" | "openai_compatible" | "gemini" | "anthropic";
  model: string;
  apiKey: string;
  baseUrl?: string;
  allowLoopbackHttp?: boolean;
  extraHeaders?: Record<string, string>;
  maxToolSteps?: number;
  maxMentions?: number;
  fetchImpl?: typeof fetch;
}

export class LlmApiAdapter {
  private readonly sanitizedExtraHeaders: Record<string, string>;

  constructor(private readonly options: LlmApiOptions) {
    if (options.provider === "openai_compatible" && !options.baseUrl) {
      throw new Error("MISSING_BASE_URL");
    }
    if ((options.provider === "gemini" || options.provider === "anthropic") && options.baseUrl) {
      throw new Error("UNSUPPORTED_BASE_URL");
    }
    const validatedUrl = options.baseUrl
      ? validateLlmBaseUrl(options.baseUrl, options.allowLoopbackHttp === true)
      : null;
    const canOmitApiKey =
      options.allowLoopbackHttp === true &&
      validatedUrl !== null &&
      isLoopbackHostname(validatedUrl.hostname);
    if (!options.apiKey && !canOmitApiKey) {
      throw new Error("MISSING_API_KEY");
    }
    this.sanitizedExtraHeaders = sanitizeExtraHeaders(options.extraHeaders);
  }

  private tools?: ReturnType<typeof list.parse>["tools"];

  async prepare(client: McpClient) {
    this.tools ??= list
      .parse(clean(await client.toolsList()))
      .tools.filter((t) => allowed.has(t.name));
  }

  private async postJson(
    url: URL,
    headers: Record<string, string>,
    payload: unknown,
  ): Promise<unknown> {
    const body = JSON.stringify(payload);
    const signal = AbortSignal.timeout(120_000);
    if (this.options.fetchImpl) {
      const response = await this.options.fetchImpl(url.toString(), {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal,
      });
      if (!response.ok) throw new Error("LLM_HTTP_" + response.status);
      try {
        return (await response.json()) as unknown;
      } catch {
        throw new Error("LLM_INVALID_JSON");
      }
    }
    const { status, text } = await postPinnedJson(url, body, headers, signal, {
      allowLoopback: this.options.allowLoopbackHttp === true,
    });
    if (status < 200 || status >= 300) throw new Error("LLM_HTTP_" + status);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("LLM_INVALID_JSON");
    }
  }

  async run({ client, prompt, batch }: AgentRunnerInput) {
    if (!this.tools) await this.prepare(client);
    const {
      provider,
      apiKey,
      model,
      baseUrl,
      allowLoopbackHttp = false,
      maxToolSteps = 12,
      maxMentions = 5,
    } = this.options;
    const compat = provider === "openai_compatible" || (provider === "openai" && Boolean(baseUrl));
    const open = provider === "openai" && !compat;
    const gem = provider === "gemini";

    const url = compat
      ? resolveCompatibleCompletionsUrl(baseUrl!, allowLoopbackHttp)
      : open
        ? new URL("https://api.openai.com/v1/responses")
        : gem
          ? new URL(
              "https://generativelanguage.googleapis.com/v1beta/models/" +
                encodeURIComponent(model) +
                ":generateContent",
            )
          : new URL("https://api.anthropic.com/v1/messages");

    const headers: Record<string, string> = {
      ...this.sanitizedExtraHeaders,
      "content-type": "application/json",
    };
    if (compat || open) {
      if (apiKey) headers.authorization = "Bearer " + apiKey;
    } else if (gem) {
      headers["x-goog-api-key"] = apiKey;
    } else {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
    }

    const tools = this.tools!.map(({ name, inputSchema }) =>
      compat
        ? { type: "function", function: { name, parameters: inputSchema } }
        : open
          ? { type: "function", name, parameters: inputSchema, strict: false }
          : gem
            ? { name, parametersJsonSchema: inputSchema }
            : { name, input_schema: inputSchema },
    );

    const safePrompt = redactExactSecrets(prompt.replace(sensitivePrompt, "$1[REDACTED]"), [
      apiKey,
    ]);
    const history: Obj[] = [
      gem ? { role: "user", parts: [{ text: safePrompt }] } : { role: "user", content: safePrompt },
    ];

    let count = 0;
    for (let step = 0; step < maxToolSteps; step++) {
      const payload = compat
        ? { model, messages: history, tools }
        : open
          ? { model, input: history, tools, store: false }
          : gem
            ? { contents: history, tools: [{ functionDeclarations: tools }] }
            : { model, max_tokens: 4096, messages: history, tools };

      const rawBody = await this.postJson(url, headers, payload);
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw new Error("LLM_INVALID_RESPONSE");
      }
      const body = rawBody as {
        output?: Obj[];
        content?: Obj[];
        candidates?: { content?: { parts: Obj[] } }[];
        choices?: {
          finish_reason?: string;
          message?: {
            role?: string;
            content?: string | null;
            tool_calls?: unknown;
          };
        }[];
        status?: string;
        stop_reason?: string;
      };

      let toolCalls: { id: string; name: string; rawArgs: unknown }[] = [];
      if (compat) {
        const choice = Array.isArray(body.choices) ? body.choices[0] : undefined;
        if (
          !choice?.message ||
          typeof choice.message !== "object" ||
          choice.finish_reason === "length"
        ) {
          throw new Error("LLM_INCOMPLETE");
        }
        const assistantMsg: Obj = {
          role: "assistant",
          content: typeof choice.message.content === "string" ? choice.message.content : null,
        };
        if (choice.message.tool_calls !== undefined && choice.message.tool_calls !== null) {
          const parsedCalls = z.array(compatToolCallSchema).safeParse(choice.message.tool_calls);
          if (!parsedCalls.success) {
            throw new Error("LLM_INVALID_RESPONSE");
          }
          if (parsedCalls.data.length > 0) {
            assistantMsg.tool_calls = parsedCalls.data.map((tc) => ({
              id: tc.id,
              type: "function",
              function: {
                name: tc.function.name,
                arguments:
                  typeof tc.function.arguments === "string"
                    ? tc.function.arguments
                    : JSON.stringify(tc.function.arguments ?? {}),
              },
            }));
            toolCalls = parsedCalls.data.map((tc) => ({
              id: tc.id,
              name: tc.function.name,
              rawArgs: tc.function.arguments,
            }));
          }
        }
        history.push(assistantMsg);
      } else {
        const candidate = body.candidates?.[0]?.content;
        const blocks = open ? body.output : gem ? candidate?.parts : body.content;
        if (!blocks || body.status === "incomplete" || body.stop_reason === "max_tokens") {
          throw new Error("LLM_INCOMPLETE");
        }
        if (open) history.push(...blocks);
        else history.push(gem ? candidate! : { role: "assistant", content: blocks });
        for (const block of blocks) {
          if (
            open
              ? block.type !== "function_call"
              : gem
                ? !block.functionCall
                : block.type !== "tool_use"
          ) {
            continue;
          }
          const call = gem ? (block.functionCall as Obj) : block;
          toolCalls.push({
            id: String(open ? call.call_id : (call.id ?? "")),
            name: String(call.name),
            rawArgs: open ? call.arguments : gem ? call.args : call.input,
          });
        }
      }

      const outputs: Obj[] = [];
      for (const call of toolCalls) {
        const name = call.name;
        const tool = this.tools!.find((t) => t.name === name);
        if (!tool || ++count > maxToolSteps) throw new Error("TOOL_DENIED");
        const args = parseToolArgs(call.rawArgs);
        if (args.room_id !== undefined && args.room_id !== batch.room_id) {
          throw new Error("WRONG_ROOM");
        }
        const props = (tool.inputSchema.properties ?? {}) as Obj;
        if ("room_id" in props) args.room_id = batch.room_id;
        if (
          "idempotency_key" in props &&
          !/^[A-Za-z0-9_-]{8,80}$/.test(String(args.idempotency_key ?? ""))
        ) {
          args.idempotency_key = batch.turn_id + "_" + count;
        }
        if (name === "room_say") {
          if (typeof args.text !== "string") {
            throw new Error("INVALID_TOOL_ARGS");
          }
          const rawMentions = z.array(z.string().trim().min(1)).parse(args.mentions ?? []);
          const uniqueMentions = [...new Set(rawMentions)];
          if (uniqueMentions.length > maxMentions) {
            throw new Error("TOO_MANY_MENTIONS");
          }
          const suppressWake =
            args.intent === "ack" || Boolean(args.no_wake) || args.text.includes("[HUMAN_GATE]");
          if (suppressWake) {
            uniqueMentions.length = 0;
            args.text = args.text.replaceAll("@", "＠");
          } else {
            // Preserve code spans, decorators in code, and emails; cap excess inline prose @handles.
            const remainingInlineBudget = Math.max(0, maxMentions - uniqueMentions.length);
            args.text = capInlineProseMentions(args.text, remainingInlineBudget);
          }
          args.mentions = uniqueMentions;
          delete args.intent;
          delete args.no_wake;
        }
        const result = clean(await client.callTool(name, args));
        outputs.push(
          compat
            ? {
                role: "tool",
                tool_call_id: call.id,
                content: JSON.stringify(result),
              }
            : open
              ? {
                  type: "function_call_output",
                  call_id: call.id,
                  output: JSON.stringify(result),
                }
              : gem
                ? { functionResponse: { name, id: call.id, response: { result } } }
                : { type: "tool_result", tool_use_id: call.id, content: JSON.stringify(result) },
        );
        if (
          (name === "review_submit" && args.verdict === "approve") ||
          (name === "room_say" && String(args.text).includes("[HUMAN_GATE]"))
        ) {
          return { tool_calls_count: count };
        }
      }
      if (!outputs.length) return { tool_calls_count: count };
      if (compat) history.push(...outputs);
      else if (open) history.push(...outputs);
      else
        history.push(gem ? { role: "user", parts: outputs } : { role: "user", content: outputs });
    }
    throw new Error("STEP_CAP");
  }
}
