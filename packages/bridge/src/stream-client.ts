export type AgentStreamEventType =
  | "task.assigned"
  | "memory.summary_due"
  | "task.updated"
  | "task.cancelled"
  | "room.message"
  | "message.created"
  | "mention.created"
  | "review.requested"
  | "lease.expiring"
  | "artifact.status";

export interface AgentStreamFrame {
  v?: number;
  type: string;
  seq?: number;
  event_id?: string;
  created_at?: string;
  data: Record<string, unknown>;
}

export interface AgentStreamSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code?: number; reason?: string }) => void,
  ): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export type AgentStreamSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => AgentStreamSocket;

export const STREAM_RECONNECT_MIN_MS = 1_000;
export const STREAM_RECONNECT_MAX_MS = 30_000;

/**
 * Returns the durable cursor to persist after an event handler succeeds.
 * Undefined frames never advance the cursor, and reconnects cannot move it
 * backwards. The caller must invoke this only after processing the frame.
 */
export function committedStreamSeq(
  current: number | undefined,
  handledSeq: number | undefined,
): number | undefined {
  if (handledSeq === undefined || !Number.isSafeInteger(handledSeq) || handledSeq < 0) {
    return current;
  }
  return Math.max(current ?? 0, handledSeq);
}

/**
 * Exponential backoff 1s -> 30s with +/-20% jitter, clamped to [1_000, 30_000] ms.
 */
export function streamReconnectDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const base = Math.min(STREAM_RECONNECT_MAX_MS, STREAM_RECONNECT_MIN_MS * 2 ** (safeAttempt - 1));
  const factor = 0.8 + Math.max(0, Math.min(1, random())) * 0.4;
  return Math.max(
    STREAM_RECONNECT_MIN_MS,
    Math.min(STREAM_RECONNECT_MAX_MS, Math.round(base * factor)),
  );
}

/**
 * Derives the AgentDO WebSocket stream URL from the configured MCP endpoint URL.
 */
export function buildAgentStreamUrl(
  mcpUrl: string,
  orgId: string,
  employeeId: string,
  resumeFrom?: number,
): string {
  const parsed = new URL(mcpUrl);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  parsed.pathname = `/orgs/${encodeURIComponent(orgId)}/agents/${encodeURIComponent(employeeId)}/stream`;
  parsed.search = "?wake_events=1";
  if (typeof resumeFrom === "number" && Number.isInteger(resumeFrom) && resumeFrom >= 0) {
    parsed.searchParams.set("resume_from", String(resumeFrom));
  }
  return parsed.toString();
}

export function parseAgentStreamFrame(raw: unknown): AgentStreamFrame | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed === "ping") {
    return { v: 1, type: "ping", data: {} };
  }
  if (trimmed === "pong") {
    return { v: 1, type: "pong", data: {} };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.type !== "string") {
      return null;
    }
    const data =
      rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)
        ? (rec.data as Record<string, unknown>)
        : {};
    return {
      ...(typeof rec.v === "number" ? { v: rec.v } : {}),
      type: rec.type,
      ...(typeof rec.seq === "number" ? { seq: rec.seq } : {}),
      ...(typeof rec.event_id === "string" ? { event_id: rec.event_id } : {}),
      ...(typeof rec.created_at === "string" ? { created_at: rec.created_at } : {}),
      data,
    };
  } catch {
    return null;
  }
}

export function defaultWebSocketFactory(
  url: string,
  headers: Record<string, string>,
): AgentStreamSocket {
  const WsCtor = (
    globalThis as unknown as {
      WebSocket?: new (
        url: string,
        options?: { headers?: Record<string, string> },
      ) => AgentStreamSocket;
    }
  ).WebSocket;
  if (!WsCtor) {
    throw new Error("Global WebSocket is not available in this Node runtime.");
  }
  return new WsCtor(url, { headers });
}
