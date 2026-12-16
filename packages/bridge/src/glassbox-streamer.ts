import { Writable } from "node:stream";
import { redactSecrets } from "@ai-company/domain";

export type GlassBoxCliFormat = "claude" | "codex" | "gemini" | "auto";
export type GlassBoxActivityKind = "thought" | "tool_call";
export type GlassBoxActivityStatus = "running" | "completed" | "failed";

export interface GlassBoxActivityEvent {
  activity_id?: string;
  kind: GlassBoxActivityKind;
  summary: string;
  tool_name?: string;
  status: GlassBoxActivityStatus;
  duration_ms?: number;
  task_id?: string;
  isDelta?: boolean;
}

export interface GlassBoxEmitPayload {
  room_id: string;
  activity_id?: string;
  kind: GlassBoxActivityKind;
  summary: string;
  tool_name?: string;
  status?: GlassBoxActivityStatus;
  duration_ms?: number;
  task_id?: string;
}

export interface GlassBoxEmitTarget {
  roomEmitActivity(input: GlassBoxEmitPayload): Promise<unknown>;
}

export interface GlassBoxStreamerOptions {
  mcpClient: GlassBoxEmitTarget;
  roomId: string;
  taskId?: string;
  format?: GlassBoxCliFormat;
  debounceMs?: number;
  extraSecrets?: readonly string[];
  maxSummaryChars?: number;
  onError?: (err: unknown) => void;
}

export interface GlassBoxStreamerStats {
  parsed: number;
  emitted: number;
  coalesced: number;
  errors: number;
}

const DEFAULT_DEBOUNCE_MS = 250;
const DEFAULT_MAX_SUMMARY_CHARS = 1_000;
const MAX_LINE_BUFFER_CHARS = 256_000;
const ACTIVITY_ID_SAFE_RE = /[^A-Za-z0-9_:-]/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeActivityId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().replace(ACTIVITY_ID_SAFE_RE, "_").slice(0, 128);
  return cleaned.length > 0 ? cleaned : undefined;
}

function sanitizeToolName(raw: unknown, extraSecrets: readonly string[]): string | undefined {
  if (typeof raw !== "string") return undefined;
  const redacted = redactSecrets(raw.trim(), extraSecrets).trim().slice(0, 128);
  return redacted.length > 0 ? redacted : undefined;
}

function sanitizeDurationMs(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.min(3_600_000, Math.trunc(raw));
}

function summarizeUnknown(
  value: unknown,
  extraSecrets: readonly string[] = [],
  maxChars = 240,
): string {
  if (value === undefined || value === null) {
    return "";
  }
  let raw: string;
  if (typeof value === "string") {
    raw = value.trim();
  } else {
    try {
      raw = JSON.stringify(value) ?? String(value);
    } catch {
      raw = String(value);
    }
  }
  if (!raw) {
    return "";
  }
  return redactSecrets(raw, extraSecrets).slice(0, maxChars);
}

function formatToolCallSummary(
  toolName: string,
  input: unknown,
  extraSecrets: readonly string[] = [],
): string {
  if (isRecord(input)) {
    const preferred =
      (typeof input.command === "string" && input.command) ||
      (typeof input.cmd === "string" && input.cmd) ||
      (typeof input.file_path === "string" && input.file_path) ||
      (typeof input.path === "string" && input.path) ||
      (typeof input.pattern === "string" && input.pattern) ||
      (typeof input.query === "string" && input.query);
    if (preferred) {
      return `${toolName}: ${redactSecrets(preferred.trim(), extraSecrets)}`;
    }
  }
  const detail = summarizeUnknown(input, extraSecrets, 200);
  return detail && detail !== "{}" ? `${toolName}: ${detail}` : `Running ${toolName}`;
}

function extractTextFromContent(content: unknown, extraSecrets: readonly string[] = []): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (isRecord(item) && typeof item.text === "string") {
        parts.push(item.text);
      }
    }
    return parts.join("\n").trim();
  }
  return summarizeUnknown(content, extraSecrets, 240);
}

function parseClaudeRecord(
  obj: Record<string, unknown>,
  extraSecrets: readonly string[],
): GlassBoxActivityEvent[] {
  const events: GlassBoxActivityEvent[] = [];
  const type = typeof obj.type === "string" ? obj.type : "";

  if (type === "assistant" && isRecord(obj.message) && Array.isArray(obj.message.content)) {
    for (const block of obj.message.content) {
      if (!isRecord(block)) continue;
      const blockType = typeof block.type === "string" ? block.type : "";
      if (blockType === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
        events.push({
          kind: "thought",
          summary: block.thinking.trim(),
          status: "running",
        });
      } else if (blockType === "text" && typeof block.text === "string" && block.text.trim()) {
        events.push({
          kind: "thought",
          summary: block.text.trim(),
          status: "running",
        });
      } else if (blockType === "tool_use" && typeof block.name === "string" && block.name.trim()) {
        events.push({
          activity_id: sanitizeActivityId(block.id),
          kind: "tool_call",
          tool_name: block.name.trim(),
          summary: formatToolCallSummary(block.name.trim(), block.input, extraSecrets),
          status: "running",
        });
      }
    }
    return events;
  }

  if (type === "user" && isRecord(obj.message) && Array.isArray(obj.message.content)) {
    for (const block of obj.message.content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const isError = block.is_error === true;
      const output = extractTextFromContent(block.content, extraSecrets);
      events.push({
        activity_id: sanitizeActivityId(block.tool_use_id),
        kind: "tool_call",
        summary: output || (isError ? "Tool execution failed" : "Tool completed"),
        status: isError ? "failed" : "completed",
      });
    }
    return events;
  }

  if (type === "content_block_start" && isRecord(obj.content_block)) {
    const cb = obj.content_block;
    if (cb.type === "tool_use" && typeof cb.name === "string" && cb.name.trim()) {
      events.push({
        activity_id: sanitizeActivityId(cb.id),
        kind: "tool_call",
        tool_name: cb.name.trim(),
        summary: formatToolCallSummary(cb.name.trim(), cb.input, extraSecrets),
        status: "running",
      });
    } else if (cb.type === "thinking" && typeof cb.thinking === "string" && cb.thinking.trim()) {
      events.push({
        kind: "thought",
        summary: cb.thinking.trim(),
        status: "running",
        isDelta: true,
      });
    }
    return events;
  }

  if (type === "content_block_delta" && isRecord(obj.delta)) {
    const delta = obj.delta;
    if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
      events.push({
        kind: "thought",
        summary: delta.thinking,
        status: "running",
        isDelta: true,
      });
    } else if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
      events.push({
        kind: "thought",
        summary: delta.text,
        status: "running",
        isDelta: true,
      });
    }
    return events;
  }

  if (type === "result" && (typeof obj.result === "string" || typeof obj.subtype === "string")) {
    const isError = obj.is_error === true || obj.subtype === "error";
    const summary =
      typeof obj.result === "string" && obj.result.trim()
        ? obj.result.trim()
        : isError
          ? "Agent run failed"
          : "Agent run completed";
    events.push({
      kind: "thought",
      summary,
      status: isError ? "failed" : "completed",
      duration_ms: sanitizeDurationMs(obj.duration_ms),
    });
    return events;
  }

  return events;
}

function parseCodexRecord(
  obj: Record<string, unknown>,
  extraSecrets: readonly string[],
): GlassBoxActivityEvent[] {
  const events: GlassBoxActivityEvent[] = [];
  const type = typeof obj.type === "string" ? obj.type : "";

  if (
    (type === "item.started" || type === "item.updated" || type === "item.completed") &&
    isRecord(obj.item)
  ) {
    const item = obj.item;
    const itemType = typeof item.type === "string" ? item.type : "";
    const actId = sanitizeActivityId(item.id);
    const exitCode = typeof item.exit_code === "number" ? item.exit_code : undefined;
    const itemStatus = typeof item.status === "string" ? item.status : "";
    const status: GlassBoxActivityStatus =
      itemStatus === "failed" || (exitCode !== undefined && exitCode !== 0)
        ? "failed"
        : type === "item.completed" || itemStatus === "completed"
          ? "completed"
          : "running";

    if (itemType === "reasoning" || itemType === "agent_message") {
      const text =
        (typeof item.text === "string" && item.text.trim()) ||
        (typeof item.content === "string" && item.content.trim()) ||
        "";
      if (text) {
        events.push({
          activity_id: actId,
          kind: "thought",
          summary: text,
          status,
        });
      }
      return events;
    }

    if (itemType === "command_execution") {
      const cmd = typeof item.command === "string" ? item.command.trim() : "";
      const out = typeof item.aggregated_output === "string" ? item.aggregated_output.trim() : "";
      const summary = cmd
        ? exitCode !== undefined && type === "item.completed"
          ? `shell (exit ${exitCode}): ${cmd}`
          : `shell: ${cmd}`
        : out || "Running shell command";
      events.push({
        activity_id: actId,
        kind: "tool_call",
        tool_name: "shell",
        summary,
        status,
        duration_ms: sanitizeDurationMs(item.duration_ms),
      });
      return events;
    }

    if (itemType === "mcp_tool_call" || itemType === "tool_call" || itemType === "function_call") {
      const toolName =
        (typeof item.tool === "string" && item.tool.trim()) ||
        (typeof item.name === "string" && item.name.trim()) ||
        "mcp_tool";
      events.push({
        activity_id: actId,
        kind: "tool_call",
        tool_name: toolName,
        summary: formatToolCallSummary(toolName, item.arguments ?? item.input, extraSecrets),
        status,
        duration_ms: sanitizeDurationMs(item.duration_ms),
      });
      return events;
    }

    if (itemType === "file_change") {
      const changes = Array.isArray(item.changes)
        ? item.changes
            .map((c) => (isRecord(c) && typeof c.path === "string" ? c.path : ""))
            .filter(Boolean)
            .join(", ")
        : typeof item.path === "string"
          ? item.path
          : "";
      events.push({
        activity_id: actId,
        kind: "tool_call",
        tool_name: "file_change",
        summary: changes ? `file_change: ${changes}` : "Modified workspace files",
        status,
      });
      return events;
    }
  }

  if (type === "reasoning" || type === "agent_message") {
    const text =
      (typeof obj.text === "string" && obj.text.trim()) ||
      (typeof obj.summary === "string" && obj.summary.trim()) ||
      (typeof obj.content === "string" && obj.content.trim()) ||
      "";
    if (text) {
      events.push({
        activity_id: sanitizeActivityId(obj.id),
        kind: "thought",
        summary: text,
        status: "running",
      });
    }
    return events;
  }

  if (type === "function_call" || type === "tool_call") {
    const toolName =
      (typeof obj.tool_name === "string" && obj.tool_name.trim()) ||
      (typeof obj.name === "string" && obj.name.trim()) ||
      "tool";
    events.push({
      activity_id: sanitizeActivityId(obj.call_id ?? obj.id),
      kind: "tool_call",
      tool_name: toolName,
      summary: formatToolCallSummary(toolName, obj.arguments ?? obj.input, extraSecrets),
      status: obj.status === "completed" || obj.status === "failed" ? obj.status : "running",
    });
    return events;
  }

  if (type === "function_call_output") {
    const isError = obj.is_error === true;
    const output = summarizeUnknown(obj.output, extraSecrets, 240);
    events.push({
      activity_id: sanitizeActivityId(obj.call_id ?? obj.id),
      kind: "tool_call",
      summary: output || (isError ? "Tool call failed" : "Tool call completed"),
      status: isError ? "failed" : "completed",
    });
    return events;
  }

  return events;
}

function parseGeminiRecord(
  obj: Record<string, unknown>,
  extraSecrets: readonly string[],
): GlassBoxActivityEvent[] {
  const events: GlassBoxActivityEvent[] = [];
  const type = typeof obj.type === "string" ? obj.type : "";

  if (type === "thought") {
    const text =
      (typeof obj.thought === "string" && obj.thought.trim()) ||
      (typeof obj.content === "string" && obj.content.trim()) ||
      (typeof obj.text === "string" && obj.text.trim()) ||
      (typeof obj.summary === "string" && obj.summary.trim()) ||
      "";
    if (text) {
      events.push({
        activity_id: sanitizeActivityId(obj.activity_id ?? obj.id),
        kind: "thought",
        summary: text,
        status: obj.status === "completed" || obj.status === "failed" ? obj.status : "running",
        isDelta: obj.delta === true,
      });
    }
    return events;
  }

  if (type === "message" && (obj.role === "assistant" || obj.role === "model")) {
    const text = typeof obj.content === "string" ? obj.content : "";
    if (text.trim() || (obj.delta === true && text.length > 0)) {
      events.push({
        kind: "thought",
        summary: obj.delta === true ? text : text.trim(),
        status: "running",
        isDelta: obj.delta === true,
      });
    }
    return events;
  }

  if (type === "tool_use") {
    const toolName =
      (typeof obj.tool_name === "string" && obj.tool_name.trim()) ||
      (typeof obj.name === "string" && obj.name.trim()) ||
      "tool";
    events.push({
      activity_id: sanitizeActivityId(obj.tool_id ?? obj.id),
      kind: "tool_call",
      tool_name: toolName,
      summary: formatToolCallSummary(
        toolName,
        obj.parameters ?? obj.args ?? obj.input,
        extraSecrets,
      ),
      status: "running",
    });
    return events;
  }

  if (type === "tool_result") {
    const isError =
      obj.status === "error" ||
      obj.status === "failed" ||
      obj.is_error === true ||
      Boolean(obj.error);
    const toolName =
      (typeof obj.tool_name === "string" && obj.tool_name.trim()) ||
      (typeof obj.name === "string" && obj.name.trim()) ||
      undefined;
    const output = summarizeUnknown(obj.error ?? obj.output ?? obj.result, extraSecrets, 240);
    events.push({
      activity_id: sanitizeActivityId(obj.tool_id ?? obj.tool_use_id ?? obj.id),
      kind: "tool_call",
      ...(toolName ? { tool_name: toolName } : {}),
      summary: output || (isError ? "Tool failed" : "Tool completed"),
      status: isError ? "failed" : "completed",
      duration_ms: sanitizeDurationMs(obj.duration_ms),
    });
    return events;
  }

  if (type === "result" && (obj.status !== undefined || isRecord(obj.stats))) {
    const isError = obj.status === "error" || obj.status === "failed";
    const statsDuration = isRecord(obj.stats)
      ? sanitizeDurationMs(obj.stats.duration_ms)
      : undefined;
    const summary =
      typeof obj.response === "string" && obj.response.trim()
        ? obj.response.trim()
        : isError
          ? "Gemini turn failed"
          : "Gemini turn completed";
    events.push({
      kind: "thought",
      summary,
      status: isError ? "failed" : "completed",
      duration_ms: statsDuration ?? sanitizeDurationMs(obj.duration_ms),
    });
    return events;
  }

  return events;
}

/**
 * Parses a single NDJSON output line from Claude (`stream-json`), Codex (`--json`), or
 * Gemini CLI into structured Glass-Box activity events. Never throws on malformed or non-JSON lines.
 */
export function parseCliNdjsonLine(
  line: string,
  format: GlassBoxCliFormat = "auto",
  extraSecrets: readonly string[] = [],
  maxSummaryChars = DEFAULT_MAX_SUMMARY_CHARS,
): GlassBoxActivityEvent[] {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  if (!isRecord(parsed)) {
    return [];
  }

  let rawEvents: GlassBoxActivityEvent[];
  if (format === "claude") {
    rawEvents = parseClaudeRecord(parsed, extraSecrets);
  } else if (format === "codex") {
    rawEvents = parseCodexRecord(parsed, extraSecrets);
  } else if (format === "gemini") {
    rawEvents = parseGeminiRecord(parsed, extraSecrets);
  } else {
    rawEvents = parseClaudeRecord(parsed, extraSecrets);
    if (rawEvents.length === 0) {
      rawEvents = parseCodexRecord(parsed, extraSecrets);
    }
    if (rawEvents.length === 0) {
      rawEvents = parseGeminiRecord(parsed, extraSecrets);
    }
  }

  const sanitized: GlassBoxActivityEvent[] = [];
  for (const ev of rawEvents) {
    const redactedSummary = redactSecrets(ev.summary, extraSecrets);
    const finalSummary = ev.isDelta
      ? redactedSummary.slice(0, maxSummaryChars)
      : redactedSummary.trim().slice(0, maxSummaryChars);
    if (!finalSummary) {
      continue;
    }
    const safeTool = sanitizeToolName(ev.tool_name, extraSecrets);
    sanitized.push({
      ...(ev.activity_id ? { activity_id: ev.activity_id } : {}),
      kind: ev.kind,
      summary: finalSummary,
      ...(safeTool ? { tool_name: safeTool } : {}),
      status: ev.status,
      ...(ev.duration_ms !== undefined ? { duration_ms: ev.duration_ms } : {}),
      ...(ev.isDelta ? { isDelta: true } : {}),
    });
  }

  return sanitized;
}

/**
 * Streams live NDJSON output from Claude, Codex, or Gemini CLI into `room_emit_activity`
 * with secret redaction, configurable debouncing (default 250ms), and strict crash isolation.
 */
export class GlassBoxNdjsonStreamer {
  private readonly mcpClient: GlassBoxEmitTarget;
  private readonly roomId: string;
  private readonly taskId: string | undefined;
  private readonly format: GlassBoxCliFormat;
  private readonly debounceMs: number;
  private readonly extraSecrets: readonly string[];
  private readonly maxSummaryChars: number;
  private readonly onError: ((err: unknown) => void) | undefined;

  private lineBuffer = "";
  private pendingQueue = new Map<string, GlassBoxActivityEvent>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> = Promise.resolve();
  private closed = false;
  private stats: GlassBoxStreamerStats = {
    parsed: 0,
    emitted: 0,
    coalesced: 0,
    errors: 0,
  };

  constructor(options: GlassBoxStreamerOptions) {
    this.mcpClient = options.mcpClient;
    this.roomId = options.roomId;
    this.taskId = options.taskId;
    this.format = options.format ?? "auto";
    this.debounceMs =
      options.debounceMs !== undefined &&
      Number.isFinite(options.debounceMs) &&
      options.debounceMs >= 0
        ? Math.trunc(options.debounceMs)
        : DEFAULT_DEBOUNCE_MS;
    this.extraSecrets = [...(options.extraSecrets ?? [])];
    this.maxSummaryChars =
      options.maxSummaryChars !== undefined && options.maxSummaryChars > 0
        ? Math.min(4096, Math.trunc(options.maxSummaryChars))
        : DEFAULT_MAX_SUMMARY_CHARS;
    this.onError = options.onError;
  }

  getStats(): GlassBoxStreamerStats {
    return { ...this.stats };
  }

  pushChunk(chunk: string | Buffer): void {
    if (this.closed) return;
    try {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.lineBuffer += text;

      let newlineIdx = this.lineBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = this.lineBuffer.slice(0, newlineIdx);
        this.lineBuffer = this.lineBuffer.slice(newlineIdx + 1);
        this.pushLine(line);
        newlineIdx = this.lineBuffer.indexOf("\n");
      }

      if (this.lineBuffer.length > MAX_LINE_BUFFER_CHARS) {
        this.lineBuffer = this.lineBuffer.slice(-MAX_LINE_BUFFER_CHARS);
      }
    } catch (err) {
      this.recordError(err);
    }
  }

  pushLine(line: string): void {
    if (this.closed) return;
    try {
      const events = parseCliNdjsonLine(line, this.format, this.extraSecrets, this.maxSummaryChars);
      for (const ev of events) {
        this.stats.parsed += 1;
        this.enqueueEvent(ev);
      }
    } catch (err) {
      this.recordError(err);
    }
  }

  private enqueueEvent(ev: GlassBoxActivityEvent): void {
    const slotKey =
      ev.kind === "thought"
        ? `thought:${ev.activity_id ?? "default"}`
        : `tool:${ev.activity_id ?? ev.tool_name ?? "default"}`;

    const existing = this.pendingQueue.get(slotKey);
    if (existing) {
      this.stats.coalesced += 1;
      if (ev.isDelta && existing.kind === "thought" && ev.kind === "thought") {
        const combined = redactSecrets(`${existing.summary}${ev.summary}`, this.extraSecrets).slice(
          0,
          this.maxSummaryChars,
        );
        this.pendingQueue.set(slotKey, {
          ...existing,
          ...ev,
          summary: combined,
          tool_name: ev.tool_name ?? existing.tool_name,
        });
      } else {
        this.pendingQueue.set(slotKey, {
          ...existing,
          ...ev,
          tool_name: ev.tool_name ?? existing.tool_name,
        });
      }
    } else {
      this.pendingQueue.set(slotKey, ev);
    }

    if (this.debounceMs === 0) {
      this.scheduleDrainNow();
    } else if (!this.closed && this.flushTimer === null) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.scheduleDrainNow();
      }, this.debounceMs);
    }
  }

  private scheduleDrainNow(): void {
    const batch = Array.from(this.pendingQueue.values());
    this.pendingQueue.clear();
    if (batch.length === 0) {
      return;
    }

    this.inFlight = this.inFlight.then(async () => {
      for (const ev of batch) {
        await this.emitSafely(ev);
      }
    });
  }

  private async emitSafely(ev: GlassBoxActivityEvent): Promise<void> {
    try {
      const finalSummary = redactSecrets(ev.summary, this.extraSecrets)
        .trim()
        .slice(0, this.maxSummaryChars);
      if (!finalSummary) {
        return;
      }
      const safeTool = sanitizeToolName(ev.tool_name, this.extraSecrets);
      const payload: GlassBoxEmitPayload = {
        room_id: this.roomId,
        ...(ev.activity_id ? { activity_id: ev.activity_id } : {}),
        kind: ev.kind,
        summary: finalSummary,
        ...(safeTool ? { tool_name: safeTool } : {}),
        status: ev.status,
        ...(ev.duration_ms !== undefined ? { duration_ms: ev.duration_ms } : {}),
        ...(this.taskId ? { task_id: this.taskId } : {}),
      };
      await this.mcpClient.roomEmitActivity(payload);
      this.stats.emitted += 1;
    } catch (err) {
      this.recordError(err);
    }
  }

  private recordError(err: unknown): void {
    this.stats.errors += 1;
    if (this.onError) {
      try {
        this.onError(err);
      } catch {
        // Never allow error handler exceptions to crash the bridge runner.
      }
    }
  }

  async flush(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.lineBuffer.trim().length > 0) {
      const tail = this.lineBuffer;
      this.lineBuffer = "";
      try {
        const events = parseCliNdjsonLine(
          tail,
          this.format,
          this.extraSecrets,
          this.maxSummaryChars,
        );
        for (const ev of events) {
          this.stats.parsed += 1;
          this.enqueueEvent(ev);
        }
      } catch (err) {
        this.recordError(err);
      }
    }
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.scheduleDrainNow();
    await this.inFlight;
  }

  async close(): Promise<void> {
    this.closed = true;
    try {
      await this.flush();
    } finally {
      if (this.flushTimer !== null) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
    }
  }

  asWritable(): Writable {
    return new Writable({
      write: (chunk: Buffer | string, _encoding, callback) => {
        this.pushChunk(chunk);
        callback();
      },
      final: (callback) => {
        void this.close().then(
          () => callback(),
          () => callback(),
        );
      },
    });
  }
}

export function createGlassBoxStreamer(options: GlassBoxStreamerOptions): GlassBoxNdjsonStreamer {
  return new GlassBoxNdjsonStreamer(options);
}
