import { describe, expect, it } from "vitest";
import {
  BridgeAcpClient,
  buildAcpPromptRequest,
  formatAcpNdjsonRequest,
  parseAcpNdjsonLine,
} from "../src/acp-adapter.js";

describe("Bridge ACP 2-way adapter", () => {
  it("formats and parses NDJSON JSON-RPC 2.0 ACP frames", () => {
    const req = buildAcpPromptRequest(1, {
      sessionId: "acp_1234",
      roomId: "room_00000000000000000000000000000001",
      taskId: "task_00000000000000000000000000000001",
      prompt: "Implement health check",
      leasePaths: ["src/health.ts"],
      mode: "code",
    });
    const line = formatAcpNdjsonRequest(req);
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      method: "session/prompt",
    });

    const ok = parseAcpNdjsonLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } }),
    );
    expect(ok?.result?.stopReason).toBe("end_turn");

    const err = parseAcpNdjsonLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "Unauthorized" } }),
    );
    expect(err?.error?.code).toBe(-32001);
  });

  it("calls ACP endpoint, redacts token on errors, and checks lease paths", async () => {
    const fakeToken = `kmr_bot_${"a".repeat(64)}`;
    const client = new BridgeAcpClient({
      apiBase: "https://api.kumiro.test",
      orgId: "org_00000000000000000000000000000001",
      token: fakeToken,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; id: string };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2026-01" } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32001, message: `Denied for ${fakeToken}` },
          }),
          { status: 401 },
        );
      },
    });

    const init = await client.initialize();
    expect(init.protocolVersion).toBe("2026-01");

    await expect(client.pollEvents("room_1")).rejects.toThrow(/\[REDACTED\]/);

    const leaseCheck = client.verifyChangedFilesAgainstLease(
      ["src/app.ts", "secrets/prod.env"],
      ["src/**"],
    );
    expect(leaseCheck.ok).toBe(false);
    expect(leaseCheck.outOfLease).toContain("secrets/prod.env");
  });
});
