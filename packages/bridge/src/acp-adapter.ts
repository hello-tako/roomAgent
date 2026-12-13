import { checkDiffAgainstLease, type LeaseCheckResult } from "./lease-guard.js";
import { redactSecrets } from "./redact.js";

export const BRIDGE_ACP_PROTOCOL_VERSION = "2026-01";

export interface AcpJsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface AcpJsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

export interface AcpPromptEnvelopeInput {
  sessionId: string;
  roomId: string;
  taskId: string;
  prompt: string;
  leasePaths: readonly string[];
  mode?: "code" | "architect" | "ask" | "daily";
}

export function formatAcpNdjsonRequest(req: AcpJsonRpcRequest): string {
  return `${JSON.stringify(req)}\n`;
}

export function parseAcpNdjsonLine(line: string): AcpJsonRpcResponse | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.jsonrpc !== "2.0") return null;
  const id =
    typeof rec.id === "string" || typeof rec.id === "number" || rec.id === null ? rec.id : null;
  if (rec.error && typeof rec.error === "object" && !Array.isArray(rec.error)) {
    const err = rec.error as Record<string, unknown>;
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: typeof err.code === "number" ? err.code : -32603,
        message: typeof err.message === "string" ? err.message : "ACP error",
        ...(err.data !== undefined ? { data: err.data } : {}),
      },
    };
  }
  const result =
    rec.result && typeof rec.result === "object" && !Array.isArray(rec.result)
      ? (rec.result as Record<string, unknown>)
      : {};
  return { jsonrpc: "2.0", id, result };
}

export function buildAcpPromptRequest(
  id: string | number,
  input: AcpPromptEnvelopeInput,
): AcpJsonRpcRequest {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: {
      sessionId: input.sessionId,
      room_id: input.roomId,
      task_id: input.taskId,
      mode: input.mode ?? "code",
      lease_paths: [...input.leasePaths],
      prompt: [{ type: "text", text: input.prompt }],
    },
  };
}

export interface AcpHttpClientOptions {
  apiBase: string;
  orgId: string;
  token: string;
  fetchImpl?: typeof fetch;
  secrets?: readonly string[];
}

export class BridgeAcpClient {
  private readonly endpoint: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly secrets: readonly string[];
  private seq = 0;

  constructor(options: AcpHttpClientOptions) {
    this.endpoint = `${options.apiBase.replace(/\/+$/, "")}/orgs/${options.orgId}/acp`;
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.secrets = [options.token, ...(options.secrets ?? [])];
  }

  async rpc(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    this.seq += 1;
    const id = `acp_${this.seq}`;
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      }),
    });
    const text = await response.text();
    const parsed = parseAcpNdjsonLine(text);
    if (!parsed) {
      throw new Error(
        redactSecrets(
          `Invalid ACP response (${response.status}): ${text.slice(0, 200)}`,
          this.secrets,
        ),
      );
    }
    if (parsed.error) {
      throw new Error(
        redactSecrets(
          `ACP ${method} error (${parsed.error.code}): ${parsed.error.message}`,
          this.secrets,
        ),
      );
    }
    return parsed.result ?? {};
  }

  initialize() {
    return this.rpc("initialize", { protocolVersion: BRIDGE_ACP_PROTOCOL_VERSION });
  }

  newSession(roomId: string, mode: "code" | "architect" | "ask" | "daily" = "code") {
    return this.rpc("session/new", { room_id: roomId, mode });
  }

  sendPrompt(input: {
    sessionId: string;
    roomId: string;
    text: string;
    createTask?: boolean;
    taskTitle?: string;
    taskId?: string;
  }) {
    return this.rpc("session/prompt", {
      sessionId: input.sessionId,
      room_id: input.roomId,
      text: input.text,
      create_task: input.createTask ?? false,
      ...(input.taskTitle ? { task_title: input.taskTitle } : {}),
      ...(input.taskId ? { task_id: input.taskId } : {}),
    });
  }

  pollEvents(roomId: string, afterSeq = 0) {
    return this.rpc("session/events", { room_id: roomId, after_seq: afterSeq });
  }

  listLeases(roomId?: string) {
    return this.rpc("fs/list_leases", roomId ? { room_id: roomId } : {});
  }

  verifyChangedFilesAgainstLease(
    changedFiles: readonly string[],
    leasePaths: readonly string[],
  ): LeaseCheckResult {
    return checkDiffAgainstLease([...changedFiles], [...leasePaths]);
  }
}
