/**
 * Shared SSRF-safe, DLP-redacted LLM HTTP & SSE client for:
 * - Hosted BYOK Runner (`apps/api/src/hosted-runner.ts`)
 * - Neo.FPT.ai Starter Agent (`apps/api/src/v9-starter-agent.ts`)
 * - Multi-step ReAct `AgentTurnWorkflow` (`apps/api/src/agent-turn-workflow.ts`)
 *
 * Supports OpenAI (incl. `max_completion_tokens` for gpt-5/o1/o3/o4),
 * Anthropic, Gemini, and OpenAI-compatible endpoints (Neo.FPT.ai, DeepSeek,
 * OpenRouter, Groq, Together, custom).
 */
import {
  estimateMultilingualTokens,
  redactSecrets,
  usesMaxCompletionTokens,
  type HostedRunnerProviderKind,
} from "@ai-company/domain";
import {
  createIpPinnedFetch,
  fetchWithTimeout,
  resolveAndAssertSafeWebhookUrl,
  resolveAndPinSafeEgressTarget,
} from "./webhooks-route";

export type RunnerProvider = HostedRunnerProviderKind;

export const STREAM_TTFT_TIMEOUT_MS = 12_000;
export const STREAM_IDLE_TIMEOUT_MS = 15_000;
export const STREAM_TOTAL_TIMEOUT_MS = 120_000;
export const STREAM_COALESCE_MS = 80;
export const STREAM_COALESCE_CHARS = 64;
export const STREAM_MAX_RAW_BUF_CHARS = 262_144;
export const STREAM_MAX_EVENT_DATA_CHARS = 262_144;
export const STREAM_MAX_REPLY_CHARS = 65_536;
const STREAM_MAX_PEM_HOLDBACK_CHARS = 8_192;

const STREAM_PEM_BEGIN_HEAD_RE = /^-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/;
const STREAM_PEM_END_BLOCK_RE = /-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/;
const STREAM_BEARER_TAIL_RE = /\bBearer\s+$/i;
const STREAM_CF_ACCESS_TAIL_RE = /CF-Access-Client-(?:Secret|Id)\s*(?:[:=]\s*)?$/i;
const STREAM_CARD_PREFIX_TAIL_RE = /[0-9][0-9 -]{0,63}$/;

const RESERVED_EXTRA_HEADERS = new Set([
  "authorization",
  "content-type",
  "content-length",
  "host",
  "accept",
  "x-api-key",
  "x-goog-api-key",
  "cookie",
]);

export interface RunnerStreamOptions {
  ttftTimeoutMs?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  coalesceMs?: number;
  coalesceChars?: number;
  extraHeaders?: Record<string, string>;
}

export interface LlmTextResult {
  ok: true;
  status: number;
  reply: string;
  pt: number;
  ct: number;
  error: "";
}

export interface LlmErrorResult {
  ok: false;
  status: number | null;
  reply: "";
  pt: number;
  ct: number;
  error: string;
}

export type LlmCallOutcome = LlmTextResult | LlmErrorResult;

export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type LlmChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: LlmToolCall[] }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

export type LlmToolStepOutcome =
  | {
      ok: true;
      status: number;
      reply: string;
      toolCalls: LlmToolCall[];
      pt: number;
      ct: number;
      error: "";
    }
  | {
      ok: false;
      status: number | null;
      reply: "";
      toolCalls: [];
      pt: number;
      ct: number;
      error: string;
    };

const MAX_LLM_JSON_BODY_BYTES = 262_144;

async function readTextLimited(res: Response, maxBytes: number): Promise<string | null> {
  const cl = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) {
    const text = await res.text();
    return new TextEncoder().encode(text).byteLength <= maxBytes ? text : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function errRes(error: string, status: number | null = null, pt = 0, ct = 0): LlmErrorResult {
  return { ok: false, status, reply: "", pt, ct, error };
}

function applySafeExtraHeaders(
  target: Record<string, string>,
  extra?: Record<string, string>,
): void {
  if (!extra) return;
  for (const [k, v] of Object.entries(extra)) {
    const key = k.trim();
    const val = typeof v === "string" ? v.trim() : "";
    if (!key || !val) continue;
    if (RESERVED_EXTRA_HEADERS.has(key.toLowerCase())) continue;
    if (/[\r\n\0]/.test(key) || /[\r\n\0]/.test(val)) continue;
    target[key] = val.slice(0, 512);
  }
}

function buildOpenAiTokenLimitField(model: string, maxTokens: number): Record<string, number> {
  return usesMaxCompletionTokens(model)
    ? { max_completion_tokens: maxTokens }
    : { max_tokens: maxTokens };
}

export function computeSafeStreamCutIndex(fullReply: string): number {
  if (fullReply.length === 0) return 0;

  let cut = fullReply.length;
  while (cut > 0 && !/\s/.test(fullReply.charAt(cut - 1))) {
    cut -= 1;
  }
  if (cut === 0) return 0;

  let prefix = fullReply.slice(0, cut);
  const cardMatch = STREAM_CARD_PREFIX_TAIL_RE.exec(prefix);
  if (cardMatch) {
    cut = cardMatch.index;
    while (cut > 0 && !/\s/.test(fullReply.charAt(cut - 1))) cut -= 1;
    prefix = fullReply.slice(0, cut);
  }
  const bearerMatch = STREAM_BEARER_TAIL_RE.exec(prefix);
  if (bearerMatch) {
    cut = bearerMatch.index;
    while (cut > 0 && !/\s/.test(fullReply.charAt(cut - 1))) cut -= 1;
    prefix = fullReply.slice(0, cut);
  }
  const cfMatch = STREAM_CF_ACCESS_TAIL_RE.exec(prefix);
  if (cfMatch) {
    cut = cfMatch.index;
    while (cut > 0 && !/\s/.test(fullReply.charAt(cut - 1))) cut -= 1;
  }
  if (cut === 0) return 0;

  const pemScanStart = Math.max(0, fullReply.length - STREAM_MAX_PEM_HOLDBACK_CHARS);
  let pos = pemScanStart;
  while (pos < cut) {
    const bIdx = fullReply.indexOf("-----BEGIN", pos);
    if (bIdx === -1 || bIdx >= cut) break;
    const candidate = fullReply.slice(bIdx, cut);
    const closingDashesOnHeader = candidate.indexOf("-----", 10);
    if (closingDashesOnHeader === -1) {
      if (candidate.length < 64 && /^-----BEGIN[A-Z0-9 -]*$/.test(candidate)) {
        cut = bIdx;
        break;
      }
      pos = bIdx + 10;
      continue;
    }
    const beginHeader = STREAM_PEM_BEGIN_HEAD_RE.exec(candidate.slice(0, 64));
    if (beginHeader) {
      const afterHeader = candidate.slice(beginHeader[0].length);
      const endMatch = STREAM_PEM_END_BLOCK_RE.exec(afterHeader);
      if (!endMatch) {
        cut = bIdx;
        break;
      }
      pos = bIdx + beginHeader[0].length + endMatch.index + endMatch[0].length;
      continue;
    }
    pos = bIdx + 10;
  }

  return cut;
}

function parseProvider(provider: RunnerProvider, j: Record<string, unknown>) {
  if (provider === "anthropic") {
    const blocks = (Array.isArray(j.content) ? j.content : []) as Array<{ text?: string }>;
    const u = (j.usage ?? {}) as { input_tokens?: number; output_tokens?: number };
    return {
      reply: blocks
        .map((b) => b?.text ?? "")
        .filter(Boolean)
        .join("\n")
        .trim(),
      pt: Number(u.input_tokens ?? 0),
      ct: Number(u.output_tokens ?? 0),
    };
  }
  if (provider === "gemini") {
    const cands = (Array.isArray(j.candidates) ? j.candidates : []) as Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
    const m = (j.usageMetadata ?? {}) as {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
    };
    return {
      reply: (cands[0]?.content?.parts ?? [])
        .map((p) => p.text ?? "")
        .join("")
        .trim(),
      pt: Number(m.promptTokenCount ?? 0),
      ct: Number(m.candidatesTokenCount ?? 0),
    };
  }
  const ch = (Array.isArray(j.choices) ? j.choices : []) as Array<{
    message?: { content?: string };
  }>;
  const u = (j.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number };
  return {
    reply: typeof ch[0]?.message?.content === "string" ? ch[0].message.content.trim() : "",
    pt: Number(u.prompt_tokens ?? 0),
    ct: Number(u.completion_tokens ?? 0),
  };
}

async function raceWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  timeoutCode: string,
  onTimeout?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            onTimeout?.();
            reject(new Error(timeoutCode));
          },
          Math.max(1, timeoutMs),
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function callByok(
  provider: RunnerProvider,
  model: string,
  baseUrl: string | null,
  apiKey: string,
  sysPrompt: string,
  userPrompt: string,
  maxTokens: number,
  fetcher: typeof fetch,
  timeoutMs: number,
  dnsFetcher: typeof fetch,
  extraHeaders?: Record<string, string>,
): Promise<LlmCallOutcome> {
  const sys =
    sysPrompt.trim() || "You are an AI team agent in a Kumiro room. Reply concisely and helpfully.";
  try {
    let url = "https://api.openai.com/v1/chat/completions";
    let outboundFetcher = fetcher;
    const headers: Record<string, string> = { "content-type": "application/json" };
    let body: unknown = {
      model,
      ...buildOpenAiTokenLimitField(model, maxTokens),
      messages: [
        { role: "system", content: sys },
        { role: "user", content: userPrompt },
      ],
    };
    if (provider === "anthropic") {
      url = "https://api.anthropic.com/v1/messages";
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
      body = {
        model,
        max_tokens: maxTokens,
        system: sys,
        messages: [{ role: "user", content: userPrompt }],
      };
    } else if (provider === "gemini") {
      url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      headers["x-goog-api-key"] = apiKey;
      body = {
        systemInstruction: { parts: [{ text: sys }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: { maxOutputTokens: maxTokens },
      };
    } else {
      if (provider === "openai_compatible") {
        const safe = !baseUrl
          ? { ok: false as const, reason: "MISSING_BASE_URL" }
          : await resolveAndPinSafeEgressTarget(baseUrl, dnsFetcher, { requireDnsAnswer: true });
        if (!safe.ok) return errRes(safe.reason);
        url = `${safe.url.toString().replace(/\/$/, "")}/chat/completions`;
        outboundFetcher = createIpPinnedFetch(fetcher, safe.hostname, safe.pinnedIps, dnsFetcher);
      }
      headers.authorization = `Bearer ${apiKey}`;
    }
    applySafeExtraHeaders(headers, extraHeaders);
    const res = await fetchWithTimeout(
      outboundFetcher,
      url,
      { method: "POST", redirect: "manual", headers, body: JSON.stringify(body) },
      timeoutMs,
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return errRes(`PROVIDER_HTTP_${res.status}`, res.status);
    }
    const rawBody = await readTextLimited(res, MAX_LLM_JSON_BODY_BYTES);
    if (rawBody === null) return errRes("PROVIDER_RESPONSE_TOO_LARGE", res.status);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return errRes("INVALID_PROVIDER_JSON", res.status);
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      return errRes("INVALID_PROVIDER_JSON", res.status);
    }
    const parsed = parseProvider(provider, parsedJson as Record<string, unknown>);
    if (![parsed.pt, parsed.ct].every((n) => Number.isSafeInteger(n) && n >= 0))
      return errRes("INVALID_USAGE", res.status);
    return parsed.reply
      ? { ok: true, status: res.status, ...parsed, error: "" }
      : errRes("EMPTY_MODEL_RESPONSE", res.status, parsed.pt, parsed.ct);
  } catch (err) {
    return errRes(
      err instanceof Error ? redactSecrets(err.message).slice(0, 120) : "PROVIDER_ERROR",
    );
  }
}

export async function callByokStreaming(
  provider: RunnerProvider,
  model: string,
  baseUrl: string | null,
  apiKey: string,
  sysPrompt: string,
  userPrompt: string,
  maxTokens: number,
  fetcher: typeof fetch,
  dnsFetcher: typeof fetch,
  onDeltaFlush?: (chunkText: string, chunkIndex: number, done: boolean) => Promise<void>,
  streamOpts?: RunnerStreamOptions,
): Promise<LlmCallOutcome> {
  const sys =
    sysPrompt.trim() || "You are an AI team agent in a Kumiro room. Reply concisely and helpfully.";
  const ttftMs = streamOpts?.ttftTimeoutMs ?? STREAM_TTFT_TIMEOUT_MS;
  const idleMs = streamOpts?.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  const totalMs = streamOpts?.totalTimeoutMs ?? STREAM_TOTAL_TIMEOUT_MS;
  const coalesceMs = streamOpts?.coalesceMs ?? STREAM_COALESCE_MS;
  const coalesceChars = streamOpts?.coalesceChars ?? STREAM_COALESCE_CHARS;

  const controller = new AbortController();
  try {
    let url = "https://api.openai.com/v1/chat/completions";
    let outboundFetcher = fetcher;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
    };
    let body: unknown = {
      model,
      ...buildOpenAiTokenLimitField(model, maxTokens),
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: "system", content: sys },
        { role: "user", content: userPrompt },
      ],
    };
    if (provider === "anthropic") {
      url = "https://api.anthropic.com/v1/messages";
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
      body = {
        model,
        max_tokens: maxTokens,
        stream: true,
        system: sys,
        messages: [{ role: "user", content: userPrompt }],
      };
    } else if (provider === "gemini") {
      url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
      headers["x-goog-api-key"] = apiKey;
      body = {
        systemInstruction: { parts: [{ text: sys }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: { maxOutputTokens: maxTokens },
      };
    } else {
      if (provider === "openai_compatible") {
        const safe = !baseUrl
          ? { ok: false as const, reason: "MISSING_BASE_URL" }
          : await resolveAndPinSafeEgressTarget(baseUrl, dnsFetcher, { requireDnsAnswer: true });
        if (!safe.ok) return errRes(safe.reason);
        url = `${safe.url.toString().replace(/\/$/, "")}/chat/completions`;
        outboundFetcher = createIpPinnedFetch(fetcher, safe.hostname, safe.pinnedIps, dnsFetcher);
      }
      headers.authorization = `Bearer ${apiKey}`;
    }
    applySafeExtraHeaders(headers, streamOpts?.extraHeaders);

    const startedAtMs = Date.now();
    const res = await raceWithTimeout(
      outboundFetcher(url, {
        method: "POST",
        redirect: "manual",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      }),
      Math.min(ttftMs, totalMs),
      "STREAM_TTFT_TIMEOUT",
      () => controller.abort(),
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return errRes(`PROVIDER_HTTP_${res.status}`, res.status);
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/event-stream") || !res.body) {
      const jsonPayload = (await raceWithTimeout(
        res.json(),
        Math.min(idleMs, Math.max(1, totalMs - (Date.now() - startedAtMs))),
        "STREAM_IDLE_TIMEOUT",
        () => controller.abort(),
      )) as Record<string, unknown>;
      const parsed = parseProvider(provider, jsonPayload);
      if (![parsed.pt, parsed.ct].every((n) => Number.isSafeInteger(n) && n >= 0))
        return errRes("INVALID_USAGE", res.status);
      return parsed.reply
        ? { ok: true, status: res.status, ...parsed, error: "" }
        : errRes("EMPTY_MODEL_RESPONSE", res.status, parsed.pt, parsed.ct);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let receivedFirstByte = false;
    let rawBuf = "";
    let currentEventType = "";
    let currentDataLines: string[] = [];
    let currentDataChars = 0;
    let fullReply = "";
    let pt = 0;
    let ct = 0;
    let sawPromptUsage = false;
    let sawCompletionUsage = false;
    let stopRequested = false;
    let payloadTooLarge = false;
    let providerStreamError: string | null = null;

    let emittedRedactedLen = 0;
    let safeRawFlushedLen = 0;
    let chunkIndex = 0;
    let lastFlushAtMs = 0;

    const flushDelta = async (done: boolean) => {
      if (!onDeltaFlush) return;
      const cut = done ? fullReply.length : computeSafeStreamCutIndex(fullReply);
      if (!done && cut <= safeRawFlushedLen) return;
      const redactedPrefix = redactSecrets(done ? fullReply : fullReply.slice(0, cut));
      const clampedOffset = Math.min(emittedRedactedLen, redactedPrefix.length);
      const chunkText = redactedPrefix.slice(clampedOffset);
      if (!done && chunkText.length === 0) {
        safeRawFlushedLen = Math.max(safeRawFlushedLen, cut);
        return;
      }
      if (done && chunkText.length === 0 && chunkIndex === 0) return;
      emittedRedactedLen = redactedPrefix.length;
      safeRawFlushedLen = Math.max(safeRawFlushedLen, cut);
      const idx = chunkIndex;
      chunkIndex += 1;
      lastFlushAtMs = Date.now();
      await onDeltaFlush(chunkText, idx, done);
    };

    const appendDelta = async (deltaText: string) => {
      if (!deltaText || stopRequested) return;
      if (fullReply.length + deltaText.length > STREAM_MAX_REPLY_CHARS) {
        payloadTooLarge = true;
        stopRequested = true;
        controller.abort();
        return;
      }
      fullReply += deltaText;
      const safeCut = computeSafeStreamCutIndex(fullReply);
      if (safeCut > safeRawFlushedLen) {
        const now = Date.now();
        if (safeCut - safeRawFlushedLen >= coalesceChars || now - lastFlushAtMs >= coalesceMs) {
          await flushDelta(false);
        }
      }
    };

    const handleSseEvent = async (eventType: string, dataPayload: string) => {
      const trimmed = dataPayload.trim();
      if (!trimmed) return;
      if (provider === "openai" || provider === "openai_compatible") {
        if (trimmed === "[DONE]") {
          stopRequested = true;
          return;
        }
        let j: Record<string, unknown>;
        try {
          j = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (j.error && typeof j.error === "object") {
          const msg = (j.error as { message?: unknown }).message;
          providerStreamError =
            typeof msg === "string" && msg.trim()
              ? redactSecrets(msg.trim()).slice(0, 120)
              : "PROVIDER_ERROR";
          stopRequested = true;
          return;
        }
        const choices = Array.isArray(j.choices)
          ? (j.choices as Array<{ delta?: { content?: unknown } }>)
          : [];
        const deltaContent = choices[0]?.delta?.content;
        if (typeof deltaContent === "string" && deltaContent.length > 0) {
          await appendDelta(deltaContent);
        }
        if (j.usage && typeof j.usage === "object") {
          const u = j.usage as { prompt_tokens?: unknown; completion_tokens?: unknown };
          if (typeof u.prompt_tokens === "number") {
            pt = u.prompt_tokens;
            sawPromptUsage = true;
          }
          if (typeof u.completion_tokens === "number") {
            ct = u.completion_tokens;
            sawCompletionUsage = true;
          }
        }
        return;
      }

      if (provider === "anthropic") {
        if (trimmed === "[DONE]") {
          stopRequested = true;
          return;
        }
        let j: Record<string, unknown>;
        try {
          j = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        const kind = typeof j.type === "string" ? j.type : eventType;
        if (kind === "error") {
          const errObj = (j.error ?? {}) as { message?: unknown };
          providerStreamError =
            typeof errObj.message === "string" && errObj.message.trim()
              ? redactSecrets(errObj.message.trim()).slice(0, 120)
              : "PROVIDER_ERROR";
          stopRequested = true;
          return;
        }
        if (kind === "message_start") {
          const msg = (j.message ?? {}) as {
            usage?: { input_tokens?: unknown; output_tokens?: unknown };
          };
          if (typeof msg.usage?.input_tokens === "number") {
            pt = msg.usage.input_tokens;
            sawPromptUsage = true;
          }
          if (typeof msg.usage?.output_tokens === "number") {
            ct = msg.usage.output_tokens;
            sawCompletionUsage = true;
          }
        } else if (kind === "content_block_delta") {
          const delta = (j.delta ?? {}) as { text?: unknown };
          if (typeof delta.text === "string" && delta.text.length > 0) {
            await appendDelta(delta.text);
          }
        } else if (kind === "message_delta") {
          const u = (j.usage ?? {}) as { input_tokens?: unknown; output_tokens?: unknown };
          if (typeof u.input_tokens === "number") {
            pt = u.input_tokens;
            sawPromptUsage = true;
          }
          if (typeof u.output_tokens === "number") {
            ct = u.output_tokens;
            sawCompletionUsage = true;
          }
        } else if (kind === "message_stop") {
          stopRequested = true;
        }
        return;
      }

      // Gemini SSE (:streamGenerateContent?alt=sse)
      if (trimmed === "[DONE]") {
        stopRequested = true;
        return;
      }
      let j: Record<string, unknown>;
      try {
        j = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      if (j.error && typeof j.error === "object") {
        const msg = (j.error as { message?: unknown }).message;
        providerStreamError =
          typeof msg === "string" && msg.trim()
            ? redactSecrets(msg.trim()).slice(0, 120)
            : "PROVIDER_ERROR";
        stopRequested = true;
        return;
      }
      const cands = Array.isArray(j.candidates)
        ? (j.candidates as Array<{ content?: { parts?: Array<{ text?: unknown }> } }>)
        : [];
      const parts = cands[0]?.content?.parts ?? [];
      let chunkText = "";
      for (const p of parts) {
        if (typeof p?.text === "string") chunkText += p.text;
      }
      if (chunkText.length > 0) {
        await appendDelta(chunkText);
      }
      if (j.usageMetadata && typeof j.usageMetadata === "object") {
        const m = j.usageMetadata as {
          promptTokenCount?: unknown;
          candidatesTokenCount?: unknown;
        };
        if (typeof m.promptTokenCount === "number") {
          pt = m.promptTokenCount;
          sawPromptUsage = true;
        }
        if (typeof m.candidatesTokenCount === "number") {
          ct = m.candidatesTokenCount;
          sawCompletionUsage = true;
        }
      }
    };

    const processDecodedChunk = async (decoded: string, streamDone: boolean) => {
      if (rawBuf.length + decoded.length > STREAM_MAX_RAW_BUF_CHARS) {
        payloadTooLarge = true;
        stopRequested = true;
        controller.abort();
        return;
      }
      rawBuf += decoded;
      let working = rawBuf;
      let trailingCr = "";
      if (!streamDone && working.endsWith("\r")) {
        working = working.slice(0, -1);
        trailingCr = "\r";
      }
      working = working.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const lines = working.split("\n");
      const incompleteLine = streamDone ? "" : (lines.pop() ?? "");
      rawBuf = incompleteLine + trailingCr;

      for (const line of lines) {
        if (stopRequested) break;
        if (line === "") {
          if (currentDataLines.length > 0) {
            const payload = currentDataLines.join("\n");
            const evType = currentEventType;
            currentDataLines = [];
            currentDataChars = 0;
            currentEventType = "";
            await handleSseEvent(evType, payload);
          } else {
            currentEventType = "";
          }
          continue;
        }
        if (line.startsWith(":")) continue;
        const colonIdx = line.indexOf(":");
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let val = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
        if (val.startsWith(" ")) val = val.slice(1);
        if (field === "event") {
          currentEventType = val;
        } else if (field === "data") {
          const addedChars = (currentDataLines.length > 0 ? 1 : 0) + val.length;
          if (currentDataChars + addedChars > STREAM_MAX_EVENT_DATA_CHARS) {
            payloadTooLarge = true;
            stopRequested = true;
            controller.abort();
            break;
          }
          currentDataLines.push(val);
          currentDataChars += addedChars;
        }
      }

      if (streamDone && !stopRequested && currentDataLines.length > 0) {
        const payload = currentDataLines.join("\n");
        const evType = currentEventType;
        currentDataLines = [];
        currentDataChars = 0;
        currentEventType = "";
        await handleSseEvent(evType, payload);
      }
    };

    try {
      while (!stopRequested) {
        const elapsedMs = Date.now() - startedAtMs;
        const remainingTotalMs = totalMs - elapsedMs;
        if (remainingTotalMs <= 0) {
          controller.abort();
          return errRes("STREAM_TOTAL_TIMEOUT", null);
        }
        const waitMs = !receivedFirstByte
          ? Math.min(Math.max(1, ttftMs - elapsedMs), remainingTotalMs)
          : Math.min(idleMs, remainingTotalMs);
        const timeoutCode = !receivedFirstByte
          ? "STREAM_TTFT_TIMEOUT"
          : remainingTotalMs <= idleMs
            ? "STREAM_TOTAL_TIMEOUT"
            : "STREAM_IDLE_TIMEOUT";

        const step = await raceWithTimeout(reader.read(), waitMs, timeoutCode, () =>
          controller.abort(),
        );
        if (step.done) {
          const tail = decoder.decode();
          await processDecodedChunk(tail, true);
          break;
        }
        if (step.value && step.value.byteLength > 0) {
          receivedFirstByte = true;
          const decoded = decoder.decode(step.value, { stream: true });
          await processDecodedChunk(decoded, false);
        }
      }
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
      try {
        reader.releaseLock();
      } catch {
        // Lock may already be released.
      }
    }

    if (payloadTooLarge) {
      return errRes("STREAM_PAYLOAD_TOO_LARGE", res.status);
    }

    if (providerStreamError) {
      return errRes(providerStreamError, res.status);
    }

    await flushDelta(true);

    const reply = fullReply.trim();
    if (provider === "openai_compatible" && reply.length > 0) {
      if (!sawPromptUsage) {
        pt = estimateMultilingualTokens(`${sys}\n${userPrompt}`);
      }
      if (!sawCompletionUsage) {
        ct = estimateMultilingualTokens(reply);
      }
    }

    if (![pt, ct].every((n) => Number.isSafeInteger(n) && n >= 0)) {
      return errRes("INVALID_USAGE", res.status);
    }
    return reply
      ? { ok: true, status: res.status, reply, pt, ct, error: "" }
      : errRes("EMPTY_MODEL_RESPONSE", res.status, pt, ct);
  } catch (err) {
    return errRes(
      err instanceof Error ? redactSecrets(err.message).slice(0, 120) : "PROVIDER_ERROR",
    );
  }
}

function safeParseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Multi-turn tool-calling step for `AgentTurnWorkflow` (V14-013).
 * Normalizes OpenAI / OpenAI-compatible / Anthropic / Gemini function calling into
 * a single `{ reply, toolCalls, pt, ct }` envelope.
 */
export async function callLlmWithTools(input: {
  provider: RunnerProvider;
  model: string;
  baseUrl: string | null;
  apiKey: string;
  messages: LlmChatMessage[];
  tools: LlmToolDefinition[];
  maxTokens: number;
  fetcher: typeof fetch;
  dnsFetcher: typeof fetch;
  timeoutMs?: number;
  extraHeaders?: Record<string, string>;
}): Promise<LlmToolStepOutcome> {
  const timeoutMs = input.timeoutMs ?? 30_000;
  try {
    let url = "https://api.openai.com/v1/chat/completions";
    let outboundFetcher = input.fetcher;
    const headers: Record<string, string> = { "content-type": "application/json" };
    let body: unknown;

    if (input.provider === "anthropic") {
      url = "https://api.anthropic.com/v1/messages";
      headers["x-api-key"] = input.apiKey;
      headers["anthropic-version"] = "2023-06-01";
      const systemParts = input.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n\n");
      const anthropicMsgs: Array<Record<string, unknown>> = [];
      for (const m of input.messages) {
        if (m.role === "system") continue;
        if (m.role === "user") {
          anthropicMsgs.push({ role: "user", content: m.content });
        } else if (m.role === "assistant") {
          const blocks: Array<Record<string, unknown>> = [];
          if (m.content) blocks.push({ type: "text", text: m.content });
          for (const tc of m.tool_calls ?? []) {
            blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
          }
          anthropicMsgs.push({
            role: "assistant",
            content: blocks.length > 0 ? blocks : m.content,
          });
        } else if (m.role === "tool") {
          const toolResultBlock = {
            type: "tool_result",
            tool_use_id: m.tool_call_id,
            content: m.content,
          };
          const prev = anthropicMsgs[anthropicMsgs.length - 1];
          if (prev && prev.role === "user" && Array.isArray(prev.content)) {
            (prev.content as Array<Record<string, unknown>>).push(toolResultBlock);
          } else {
            anthropicMsgs.push({ role: "user", content: [toolResultBlock] });
          }
        }
      }
      body = {
        model: input.model,
        max_tokens: input.maxTokens,
        ...(systemParts ? { system: systemParts } : {}),
        messages: anthropicMsgs,
        ...(input.tools.length > 0
          ? {
              tools: input.tools.map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: t.parameters,
              })),
            }
          : {}),
      };
    } else if (input.provider === "gemini") {
      url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(input.model)}:generateContent`;
      headers["x-goog-api-key"] = input.apiKey;
      const systemParts = input.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n\n");
      const contents: Array<Record<string, unknown>> = [];
      for (const m of input.messages) {
        if (m.role === "system") continue;
        if (m.role === "user") {
          contents.push({ role: "user", parts: [{ text: m.content }] });
        } else if (m.role === "assistant") {
          const parts: Array<Record<string, unknown>> = [];
          if (m.content) parts.push({ text: m.content });
          for (const tc of m.tool_calls ?? []) {
            parts.push({ functionCall: { name: tc.name, args: tc.arguments } });
          }
          contents.push({ role: "model", parts });
        } else if (m.role === "tool") {
          const fnRespPart = {
            functionResponse: { name: m.name, response: { output: m.content } },
          };
          const prev = contents[contents.length - 1];
          if (
            prev &&
            prev.role === "user" &&
            Array.isArray(prev.parts) &&
            (prev.parts as Array<Record<string, unknown>>).every((p) => "functionResponse" in p)
          ) {
            (prev.parts as Array<Record<string, unknown>>).push(fnRespPart);
          } else {
            contents.push({ role: "user", parts: [fnRespPart] });
          }
        }
      }
      body = {
        ...(systemParts ? { systemInstruction: { parts: [{ text: systemParts }] } } : {}),
        contents,
        generationConfig: { maxOutputTokens: input.maxTokens },
        ...(input.tools.length > 0
          ? {
              tools: [
                {
                  functionDeclarations: input.tools.map((t) => ({
                    name: t.name,
                    description: t.description,
                    parameters: t.parameters,
                  })),
                },
              ],
            }
          : {}),
      };
    } else {
      if (input.provider === "openai_compatible") {
        const safe = !input.baseUrl
          ? { ok: false as const, reason: "MISSING_BASE_URL" }
          : await resolveAndPinSafeEgressTarget(input.baseUrl, input.dnsFetcher, {
              requireDnsAnswer: true,
            });
        if (!safe.ok) {
          return {
            ok: false,
            status: null,
            reply: "",
            toolCalls: [],
            pt: 0,
            ct: 0,
            error: safe.reason,
          };
        }
        url = `${safe.url.toString().replace(/\/$/, "")}/chat/completions`;
        outboundFetcher = createIpPinnedFetch(
          input.fetcher,
          safe.hostname,
          safe.pinnedIps,
          input.dnsFetcher,
        );
      }
      headers.authorization = `Bearer ${input.apiKey}`;
      const openAiMsgs = input.messages.map((m) => {
        if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
          return {
            role: "assistant",
            content: m.content || null,
            tool_calls: m.tool_calls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
            })),
          };
        }
        if (m.role === "tool") {
          return { role: "tool", tool_call_id: m.tool_call_id, content: m.content };
        }
        return { role: m.role, content: m.content };
      });
      body = {
        model: input.model,
        ...buildOpenAiTokenLimitField(input.model, input.maxTokens),
        messages: openAiMsgs,
        ...(input.tools.length > 0
          ? {
              tools: input.tools.map((t) => ({
                type: "function",
                function: {
                  name: t.name,
                  description: t.description,
                  parameters: t.parameters,
                },
              })),
            }
          : {}),
      };
    }

    applySafeExtraHeaders(headers, input.extraHeaders);
    const res = await fetchWithTimeout(
      outboundFetcher,
      url,
      { method: "POST", redirect: "manual", headers, body: JSON.stringify(body) },
      timeoutMs,
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        status: res.status,
        reply: "",
        toolCalls: [],
        pt: 0,
        ct: 0,
        error: `PROVIDER_HTTP_${res.status}`,
      };
    }

    const rawBody = await readTextLimited(res, MAX_LLM_JSON_BODY_BYTES);
    if (rawBody === null) {
      return {
        ok: false,
        status: res.status,
        reply: "",
        toolCalls: [],
        pt: 0,
        ct: 0,
        error: "PROVIDER_RESPONSE_TOO_LARGE",
      };
    }
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          ok: false,
          status: res.status,
          reply: "",
          toolCalls: [],
          pt: 0,
          ct: 0,
          error: "INVALID_PROVIDER_JSON",
        };
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return {
        ok: false,
        status: res.status,
        reply: "",
        toolCalls: [],
        pt: 0,
        ct: 0,
        error: "INVALID_PROVIDER_JSON",
      };
    }
    const toolCalls: LlmToolCall[] = [];
    let reply = "";
    let pt = 0;
    let ct = 0;

    if (input.provider === "anthropic") {
      const blocks = Array.isArray(payload.content)
        ? (payload.content as Array<{
            type?: string;
            text?: string;
            id?: string;
            name?: string;
            input?: unknown;
          }>)
        : [];
      const texts: string[] = [];
      for (const b of blocks) {
        if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
        if (b.type === "tool_use" && typeof b.name === "string") {
          toolCalls.push({
            id: typeof b.id === "string" && b.id ? b.id : `tc_${toolCalls.length + 1}`,
            name: b.name,
            arguments: safeParseToolArgs(b.input),
          });
        }
      }
      reply = texts.join("\n").trim();
      const u = (payload.usage ?? {}) as { input_tokens?: number; output_tokens?: number };
      pt = Number(u.input_tokens ?? 0);
      ct = Number(u.output_tokens ?? 0);
    } else if (input.provider === "gemini") {
      const cands = Array.isArray(payload.candidates)
        ? (payload.candidates as Array<{
            content?: {
              parts?: Array<{
                text?: string;
                functionCall?: { name?: string; args?: unknown };
              }>;
            };
          }>)
        : [];
      const parts = cands[0]?.content?.parts ?? [];
      const texts: string[] = [];
      for (const p of parts) {
        if (typeof p.text === "string") texts.push(p.text);
        if (p.functionCall && typeof p.functionCall.name === "string") {
          toolCalls.push({
            id: `tc_${toolCalls.length + 1}`,
            name: p.functionCall.name,
            arguments: safeParseToolArgs(p.functionCall.args),
          });
        }
      }
      reply = texts.join("").trim();
      const m = (payload.usageMetadata ?? {}) as {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
      };
      pt = Number(m.promptTokenCount ?? 0);
      ct = Number(m.candidatesTokenCount ?? 0);
    } else {
      const choices = Array.isArray(payload.choices)
        ? (payload.choices as Array<{
            message?: {
              content?: string | null;
              tool_calls?: Array<{
                id?: string;
                function?: { name?: string; arguments?: unknown };
              }>;
            };
          }>)
        : [];
      const msg = choices[0]?.message;
      reply = typeof msg?.content === "string" ? msg.content.trim() : "";
      for (const tc of msg?.tool_calls ?? []) {
        if (typeof tc.function?.name === "string" && tc.function.name) {
          toolCalls.push({
            id: typeof tc.id === "string" && tc.id ? tc.id : `tc_${toolCalls.length + 1}`,
            name: tc.function.name,
            arguments: safeParseToolArgs(tc.function.arguments),
          });
        }
      }
      const u = (payload.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number };
      pt = Number(u.prompt_tokens ?? 0);
      ct = Number(u.completion_tokens ?? 0);
    }

    if (input.provider === "openai_compatible" && pt === 0 && ct === 0) {
      pt = estimateMultilingualTokens(input.messages.map((m) => m.content).join("\n"));
      ct = estimateMultilingualTokens(reply || JSON.stringify(toolCalls));
    }

    if (![pt, ct].every((n) => Number.isSafeInteger(n) && n >= 0)) {
      return {
        ok: false,
        status: res.status,
        reply: "",
        toolCalls: [],
        pt: 0,
        ct: 0,
        error: "INVALID_USAGE",
      };
    }

    if (!reply && toolCalls.length === 0) {
      return {
        ok: false,
        status: res.status,
        reply: "",
        toolCalls: [],
        pt,
        ct,
        error: "EMPTY_MODEL_RESPONSE",
      };
    }

    return { ok: true, status: res.status, reply, toolCalls, pt, ct, error: "" };
  } catch (err) {
    return {
      ok: false,
      status: null,
      reply: "",
      toolCalls: [],
      pt: 0,
      ct: 0,
      error: err instanceof Error ? redactSecrets(err.message).slice(0, 120) : "PROVIDER_ERROR",
    };
  }
}
