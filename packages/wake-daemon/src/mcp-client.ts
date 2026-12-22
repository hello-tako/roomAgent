export interface McpClientOptions {
  mcpUrl: string;
  bearer: string;
  employeeId: string;
  fetchImpl?: typeof fetch;
}
export interface McpCallResult {
  result?: { isError?: boolean; structuredContent?: unknown; content?: unknown[] };
  error?: { code: number; message: string; data?: unknown };
}
export class McpClient {
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly options: McpClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }
  get endpoint(): string {
    return this.options.mcpUrl;
  }
  headers() {
    return {
      authorization: "Bearer " + this.options.bearer,
      "x-employee-id": this.options.employeeId,
    };
  }
  async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const response = await this.fetchImpl(this.options.mcpUrl, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(35_000),
      headers: {
        ...(this.options.bearer ? this.headers() : {}),
        "mcp-protocol-version": "2025-03-26",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }),
    });
    if (!response.ok) throw new Error(`MCP_HTTP_${response.status}`);
    const text = await response.text();
    const json =
      text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice(6) ?? text;
    const parsed = JSON.parse(
      this.options.bearer ? json.replaceAll(this.options.bearer, "[REDACTED]") : json,
    ) as McpCallResult;
    if (parsed.error) throw new Error(`MCP_${parsed.error.code}:${parsed.error.message}`);
    if (!parsed.result || parsed.result.isError) throw new Error("MCP_TOOL_FAILED");
    return parsed.result.structuredContent ?? parsed.result.content ?? parsed.result;
  }
  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.call("tools/call", { name, arguments: args });
  }
  async toolsList(): Promise<unknown> {
    return this.call("tools/list");
  }
  async roomWait(
    roomId: string,
    sinceSeq: number,
    timeoutMs = 20_000,
  ): Promise<{
    events: Array<Record<string, unknown>>;
    next_seq: number;
    room_state?: string;
    truncated?: boolean;
  }> {
    return (await this.callTool("room_wait", {
      room_id: roomId,
      since_seq: sinceSeq,
      timeout_ms: Math.min(timeoutMs, 25_000),
      only_relevant: false,
      max_events: 100,
    })) as {
      events: Array<Record<string, unknown>>;
      next_seq: number;
      room_state?: string;
      truncated?: boolean;
    };
  }
  async roomContext(roomId: string): Promise<unknown> {
    const context = await this.callTool("room_context", { room_id: roomId });
    const json = JSON.stringify(context);
    return Buffer.byteLength(json) <= 16_384
      ? context
      : { truncated: true, summary: json.slice(0, 2_400) };
  }
  async roomEmitActivity(input: {
    room_id: string;
    activity_id?: string;
    kind: "thought" | "tool_call";
    summary: string;
    tool_name?: string;
    status?: "running" | "completed" | "failed";
    duration_ms?: number;
    task_id?: string;
  }): Promise<unknown> {
    return this.callTool("room_emit_activity", input as Record<string, unknown>);
  }
  async whoami(): Promise<{ org_id?: string; employee_id?: string } | null> {
    const res = await this.callTool("room_whoami", {});
    if (!res || typeof res !== "object") return null;
    const rec = res as Record<string, unknown>;
    return {
      org_id: typeof rec.org_id === "string" ? rec.org_id : undefined,
      employee_id: typeof rec.employee_id === "string" ? rec.employee_id : undefined,
    };
  }
  async renew(roomId: string): Promise<void> {
    const value = (await this.callTool("lease_list", { room_id: roomId })) as {
      leases?: Array<{ employee_id?: string; lease_id?: string; acquired_at?: string }>;
    };
    for (const lease of value.leases ?? []) {
      if (lease.employee_id !== this.options.employeeId || !lease.lease_id || !lease.acquired_at)
        continue;
      const ttl_s = Math.min(
        180,
        14_400 - Math.ceil((Date.now() - Date.parse(lease.acquired_at)) / 1_000),
      );
      if (!(ttl_s >= 60)) throw new Error("LEASE_LIMIT");
      await this.callTool("lease_renew", {
        lease_id: lease.lease_id,
        ttl_s,
        idempotency_key: crypto.randomUUID(),
      });
    }
  }
}
