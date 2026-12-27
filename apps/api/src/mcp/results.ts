import type { McpErrorCode } from "./errors";

export function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  status: number,
  data?: Record<string, unknown>,
  protocolVersion?: string,
): Response {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (protocolVersion) {
    headers["mcp-protocol-version"] = protocolVersion;
  }
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: data ? { code, message, data } : { code, message },
    }),
    { status, headers },
  );
}

export function toolOk(structured: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

export function toolErr(
  code: McpErrorCode,
  message: string,
  retryAfterMs?: number,
  extra?: Record<string, unknown>,
) {
  const structured: Record<string, unknown> = { code, message };
  if (retryAfterMs !== undefined) {
    structured.retry_after_ms = retryAfterMs;
  }
  if (extra) {
    Object.assign(structured, extra);
  }
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}
