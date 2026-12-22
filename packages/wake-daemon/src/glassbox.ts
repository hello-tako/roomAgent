import type { Readable } from "node:stream";
import type { McpClient } from "./mcp-client.js";

export type GlassBoxCliFormat = "auto" | "claude" | "codex" | "gemini" | "acp";
export type GlassBoxActivityKind = "thought" | "tool_call";
export type GlassBoxActivityStatus = "running" | "completed" | "failed";

export interface GlassBoxParsedEvent {
  activity_id?: string;
  kind: GlassBoxActivityKind;
  summary: string;
  tool_name?: string;
  status: GlassBoxActivityStatus;
  duration_ms?: number;
  isDelta?: boolean;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:kmr|hum|tok|sec|pat)_[A-Za-z0-9_-]{12,}/g,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{25,}/g,
  /\bxox[baprs]-[0-9A-Za-z-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(api[_-]?key|secret|token|password|passwd|authorization)\s*[:=]\s*["']?([^\s"',;]{6,})["']?/gi,
];

export function redactDaemonSecrets(text: string, extraSecrets: readonly string[] = []): string {
  let out = text;
  for (const raw of extraSecrets) {
    if (raw && raw.length >= 6) {
      out = out.replaceAll(raw, "[REDACTED]");
    }
  }
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, keyName?: string) => {
      if (typeof keyName === "string" && keyName.length > 0 && /[:=]/.test(match)) {
        return `${keyName}=[REDACTED]`;
      }
      if (/^Bearer\s+/i.test(match)) {
        return "Bearer [REDACTED]";
      }
      return "[REDACTED]";
    });
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function safeId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_:-]/g, "_")
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : undefined;
}

function summarizeInput(tool: string, input: unknown, extraSecrets: readonly string[]): string {
  if (isRecord(input)) {
    const preferred =
      (typeof input.command === "string" && input.command) ||
      (typeof input.cmd === "string" && input.cmd) ||
      (typeof input.file_path === "string" && input.file_path) ||
      (typeof input.path === "string" && input.path) ||
      (typeof input.query === "string" && input.query);
    if (preferred) {
      return `${tool}: ${redactDaemonSecrets(preferred.trim(), extraSecrets)}`.slice(0, 400);
    }
  }
  if (typeof input === "string" && input.trim()) {
    return `${tool}: ${redactDaemonSecrets(input.trim(), extraSecrets)}`.slice(0, 400);
  }
  return `Running ${tool}`;
}

export function parseGlassBoxLine(
  line: string,
  format: GlassBoxCliFormat = "auto",
  extraSecrets: readonly string[] = [],
): GlassBoxParsedEvent[] {
  const trimmed = line.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }
    if (isRecord(parsed)) {
      const events: GlassBoxParsedEvent[] = [];
      const type = typeof parsed.type === "string" ? parsed.type : "";
      const method = typeof parsed.method === "string" ? parsed.method : "";

      // 1. Claude Code stream-json
      if (
        (format === "auto" || format === "claude") &&
        type === "assistant" &&
        isRecord(parsed.message) &&
        Array.isArray(parsed.message.content)
      ) {
        for (const block of parsed.message.content) {
          if (!isRecord(block)) continue;
          if (
            block.type === "thinking" &&
            typeof block.thinking === "string" &&
            block.thinking.trim()
          ) {
            events.push({
              kind: "thought",
              summary: redactDaemonSecrets(block.thinking.trim(), extraSecrets).slice(0, 600),
              status: "running",
            });
          } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
            events.push({
              kind: "thought",
              summary: redactDaemonSecrets(block.text.trim(), extraSecrets).slice(0, 600),
              status: "running",
            });
          } else if (
            block.type === "tool_use" &&
            typeof block.name === "string" &&
            block.name.trim()
          ) {
            const toolName = redactDaemonSecrets(block.name.trim(), extraSecrets).slice(0, 120);
            events.push({
              activity_id: safeId(block.id),
              kind: "tool_call",
              tool_name: toolName,
              summary: summarizeInput(toolName, block.input, extraSecrets),
              status: "running",
            });
          }
        }
        if (events.length > 0) return events;
      }

      if (
        (format === "auto" || format === "claude") &&
        type === "user" &&
        isRecord(parsed.message) &&
        Array.isArray(parsed.message.content)
      ) {
        for (const block of parsed.message.content) {
          if (!isRecord(block) || block.type !== "tool_result") continue;
          const isError = block.is_error === true;
          const text =
            typeof block.content === "string"
              ? redactDaemonSecrets(block.content.trim(), extraSecrets).slice(0, 400)
              : isError
                ? "Tool execution failed"
                : "Tool completed";
          events.push({
            activity_id: safeId(block.tool_use_id),
            kind: "tool_call",
            summary: text || (isError ? "Tool execution failed" : "Tool completed"),
            status: isError ? "failed" : "completed",
          });
        }
        if (events.length > 0) return events;
      }

      if (
        (format === "auto" || format === "claude") &&
        type === "content_block_delta" &&
        isRecord(parsed.delta)
      ) {
        const deltaText =
          typeof parsed.delta.thinking === "string"
            ? parsed.delta.thinking
            : typeof parsed.delta.text === "string"
              ? parsed.delta.text
              : "";
        if (deltaText) {
          return [
            {
              kind: "thought",
              summary: redactDaemonSecrets(deltaText, extraSecrets).slice(0, 600),
              status: "running",
              isDelta: true,
            },
          ];
        }
      }

      // 2. Codex CLI JSON events (item.started / item.completed)
      if (
        (format === "auto" || format === "codex") &&
        (type === "item.started" || type === "item.completed") &&
        isRecord(parsed.item)
      ) {
        const item = parsed.item;
        const itemType = typeof item.type === "string" ? item.type : "";
        const status: GlassBoxActivityStatus =
          type === "item.started"
            ? "running"
            : item.status === "failed" ||
                (typeof item.exit_code === "number" && item.exit_code !== 0)
              ? "failed"
              : "completed";
        if (
          itemType === "command_execution" ||
          itemType === "tool_call" ||
          itemType === "mcp_tool_call"
        ) {
          const toolName =
            typeof item.tool === "string"
              ? item.tool
              : typeof item.name === "string"
                ? item.name
                : "shell";
          return [
            {
              activity_id: safeId(item.id),
              kind: "tool_call",
              tool_name: redactDaemonSecrets(toolName, extraSecrets).slice(0, 120),
              summary: summarizeInput(
                toolName,
                item.command ?? item.arguments ?? item.input,
                extraSecrets,
              ),
              status,
            },
          ];
        }
        if (
          (itemType === "reasoning" || itemType === "agent_message") &&
          typeof item.text === "string" &&
          item.text.trim()
        ) {
          return [
            {
              activity_id: safeId(item.id),
              kind: "thought",
              summary: redactDaemonSecrets(item.text.trim(), extraSecrets).slice(0, 600),
              status,
            },
          ];
        }
      }

      // 3. Gemini CLI stream-json
      if (
        (format === "auto" || format === "gemini") &&
        type === "tool_use" &&
        typeof parsed.tool_name === "string"
      ) {
        const toolName = redactDaemonSecrets(parsed.tool_name, extraSecrets).slice(0, 120);
        return [
          {
            activity_id: safeId(parsed.tool_id),
            kind: "tool_call",
            tool_name: toolName,
            summary: summarizeInput(toolName, parsed.parameters, extraSecrets),
            status: "running",
          },
        ];
      }
      if ((format === "auto" || format === "gemini") && type === "tool_result") {
        const isError = parsed.status === "error" || parsed.is_error === true;
        return [
          {
            activity_id: safeId(parsed.tool_id),
            kind: "tool_call",
            summary:
              typeof parsed.output === "string" && parsed.output.trim()
                ? redactDaemonSecrets(parsed.output.trim(), extraSecrets).slice(0, 400)
                : isError
                  ? "Tool execution failed"
                  : "Tool completed",
            status: isError ? "failed" : "completed",
          },
        ];
      }
      if (
        (format === "auto" || format === "gemini") &&
        type === "message" &&
        typeof parsed.content === "string" &&
        parsed.content.trim()
      ) {
        return [
          {
            kind: "thought",
            summary: redactDaemonSecrets(parsed.content.trim(), extraSecrets).slice(0, 600),
            status: "running",
            isDelta: parsed.delta === true,
          },
        ];
      }

      // 4. ACP JSON-RPC notifications (OpenClaw / Hermes / Zed ACP)
      if (
        (format === "auto" || format === "acp") &&
        method === "session/update" &&
        isRecord(parsed.params)
      ) {
        const update = isRecord(parsed.params.update) ? parsed.params.update : parsed.params;
        const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
        if (kind === "tool_call" || kind === "tool_call_update") {
          const toolName =
            typeof update.title === "string"
              ? update.title
              : typeof update.toolName === "string"
                ? update.toolName
                : "tool";
          const st =
            update.status === "failed"
              ? "failed"
              : update.status === "completed"
                ? "completed"
                : "running";
          return [
            {
              activity_id: safeId(update.toolCallId),
              kind: "tool_call",
              tool_name: redactDaemonSecrets(toolName, extraSecrets).slice(0, 120),
              summary: summarizeInput(toolName, update.rawInput ?? update.content, extraSecrets),
              status: st,
            },
          ];
        }
        if (
          (kind === "agent_thought_chunk" || kind === "agent_message_chunk") &&
          isRecord(update.content) &&
          typeof update.content.text === "string" &&
          update.content.text.trim()
        ) {
          return [
            {
              kind: "thought",
              summary: redactDaemonSecrets(update.content.text, extraSecrets).slice(0, 600),
              status: "running",
              isDelta: true,
            },
          ];
        }
      }

      // 5. Generic result event
      if (type === "result" && typeof parsed.result === "string" && parsed.result.trim()) {
        return [
          {
            kind: "thought",
            summary: redactDaemonSecrets(parsed.result.trim(), extraSecrets).slice(0, 600),
            status: parsed.is_error === true ? "failed" : "completed",
            duration_ms:
              typeof parsed.duration_ms === "number" && parsed.duration_ms >= 0
                ? Math.trunc(parsed.duration_ms)
                : undefined,
          },
        ];
      }

      return [];
    }
  }

  // Plain-text fallback (redacted)
  return [
    {
      kind: "thought",
      summary: redactDaemonSecrets(trimmed, extraSecrets).slice(0, 600),
      status: "running",
    },
  ];
}

export class CliGlassBoxStreamer {
  private stdoutBuf = "";
  private stderrBuf = "";
  private stderrTail = "";
  private pendingDelta = "";
  private inPemBlock = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> = Promise.resolve();
  public emittedCount = 0;

  constructor(
    private readonly options: {
      client: McpClient;
      roomId: string;
      taskId?: string;
      format?: GlassBoxCliFormat;
      extraSecrets?: readonly string[];
      debounceMs?: number;
      enabled?: boolean;
    },
  ) {}

  attach(stdout: Readable | null, stderr: Readable | null): void {
    stdout?.setEncoding("utf8");
    stderr?.setEncoding("utf8");

    stdout?.on("data", (chunk: string) => {
      this.stdoutBuf = (this.stdoutBuf + chunk).slice(-262_144);
      let nl = this.stdoutBuf.indexOf("\n");
      while (nl >= 0) {
        const line = this.stdoutBuf.slice(0, nl);
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        this.handleStdoutLine(line);
        nl = this.stdoutBuf.indexOf("\n");
      }
    });

    stderr?.on("data", (chunk: string) => {
      const redacted = redactDaemonSecrets(chunk, this.options.extraSecrets);
      this.stderrTail = redactDaemonSecrets(
        this.stderrTail + redacted,
        this.options.extraSecrets,
      ).slice(-2048);
      this.stderrBuf = (this.stderrBuf + redacted).slice(-65_536);
      let nl = this.stderrBuf.indexOf("\n");
      while (nl >= 0) {
        this.stderrBuf = this.stderrBuf.slice(nl + 1);
        nl = this.stderrBuf.indexOf("\n");
      }
    });
  }

  private handleStdoutLine(line: string): void {
    // Track multiline PEM private key blocks across stdout lines so split-key output
    // cannot bypass single-line regex redaction.
    const upperLine = line.toUpperCase();
    if (this.inPemBlock) {
      if (/-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/.test(upperLine)) {
        this.inPemBlock = false;
      }
      return;
    }
    if (/-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/.test(upperLine)) {
      if (!/-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/.test(upperLine)) {
        this.inPemBlock = true;
      }
      return;
    }
    if (this.options.enabled === false) return;
    const events = parseGlassBoxLine(
      line,
      this.options.format ?? "auto",
      this.options.extraSecrets ?? [],
    );
    for (const ev of events) {
      if (ev.isDelta && ev.kind === "thought") {
        this.pendingDelta = (this.pendingDelta + ev.summary).slice(-800);
        this.scheduleDeltaFlush();
      } else {
        this.flushDeltaNow();
        this.enqueueEmit(ev);
      }
    }
  }

  private scheduleDeltaFlush(): void {
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.flushDeltaNow();
    }, this.options.debounceMs ?? 250);
  }

  private flushDeltaNow(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const text = this.pendingDelta.trim();
    this.pendingDelta = "";
    if (!text) return;
    this.enqueueEmit({
      kind: "thought",
      summary: redactDaemonSecrets(text, this.options.extraSecrets).slice(0, 600),
      status: "running",
    });
  }

  private enqueueEmit(ev: GlassBoxParsedEvent): void {
    this.inflight = this.inflight.then(async () => {
      try {
        await this.options.client.roomEmitActivity({
          room_id: this.options.roomId,
          ...(ev.activity_id ? { activity_id: ev.activity_id } : {}),
          kind: ev.kind,
          summary: redactDaemonSecrets(ev.summary, this.options.extraSecrets).slice(0, 800),
          ...(ev.tool_name ? { tool_name: ev.tool_name } : {}),
          status: ev.status,
          ...(ev.duration_ms !== undefined ? { duration_ms: ev.duration_ms } : {}),
          ...(this.options.taskId ? { task_id: this.options.taskId } : {}),
        });
        this.emittedCount += 1;
      } catch {
        // Best-effort Glass-Box streaming: never fail agent work if server lacks V9 stream flag.
      }
    });
  }

  get redactedStderrTail(): string {
    return redactDaemonSecrets(this.stderrTail, this.options.extraSecrets).trim();
  }

  async flush(exitError?: string): Promise<void> {
    if (this.stdoutBuf.trim()) {
      this.handleStdoutLine(this.stdoutBuf);
      this.stdoutBuf = "";
    }
    this.flushDeltaNow();
    if (exitError && this.options.enabled !== false) {
      const detail = this.redactedStderrTail
        ? `${exitError}: ${this.redactedStderrTail.slice(-300)}`
        : exitError;
      this.enqueueEmit({
        kind: "thought",
        summary: redactDaemonSecrets(detail, this.options.extraSecrets).slice(0, 600),
        status: "failed",
      });
    }
    await this.inflight;
  }
}
