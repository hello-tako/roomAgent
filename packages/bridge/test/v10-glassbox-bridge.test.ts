import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverBridgeWorkspaceConfig, loadConfig } from "../src/config.js";
import {
  createGlassBoxStreamer,
  parseCliNdjsonLine,
  type GlassBoxEmitPayload,
} from "../src/glassbox-streamer.js";
import { BridgeMcpClient } from "../src/mcp-client.js";

const ROOM_ID = "room_0123456789abcdef0123456789abcdef";
const ORG_ID = "org_0123456789abcdef0123456789abcdef";
const TASK_ID = "task_0123456789abcdef0123456789abcdef";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Glass-Box NDJSON telemetry streamer", () => {
  it("parses Claude stream-json, Codex --json, and Gemini CLI NDJSON into structured thought/tool_call frames", () => {
    // 1. Claude Code stream-json
    const claudeAssistant = parseCliNdjsonLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: "Inspecting auth middleware" },
            {
              type: "tool_use",
              id: "toolu_01",
              name: "Read",
              input: { file_path: "apps/api/src/gateway-auth.ts" },
            },
          ],
        },
      }),
      "claude",
    );
    expect(claudeAssistant).toEqual([
      { kind: "thought", summary: "Inspecting auth middleware", status: "running" },
      {
        activity_id: "toolu_01",
        kind: "tool_call",
        tool_name: "Read",
        summary: "Read: apps/api/src/gateway-auth.ts",
        status: "running",
      },
    ]);

    const claudeToolResult = parseCliNdjsonLine(
      JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_01",
              is_error: false,
              content: "Read 240 lines",
            },
          ],
        },
      }),
      "claude",
    );
    expect(claudeToolResult).toEqual([
      {
        activity_id: "toolu_01",
        kind: "tool_call",
        summary: "Read 240 lines",
        status: "completed",
      },
    ]);

    // 2. Codex --json
    const codexReasoning = parseCliNdjsonLine(
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "reasoning", text: "Planning unit tests" },
      }),
      "codex",
    );
    expect(codexReasoning).toEqual([
      {
        activity_id: "item_1",
        kind: "thought",
        summary: "Planning unit tests",
        status: "completed",
      },
    ]);

    const codexCmd = parseCliNdjsonLine(
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_2",
          type: "command_execution",
          command: "pnpm test",
          exit_code: 1,
          duration_ms: 420,
        },
      }),
      "codex",
    );
    expect(codexCmd).toEqual([
      {
        activity_id: "item_2",
        kind: "tool_call",
        tool_name: "shell",
        summary: "shell (exit 1): pnpm test",
        status: "failed",
        duration_ms: 420,
      },
    ]);

    // 3. Gemini CLI NDJSON
    const geminiToolUse = parseCliNdjsonLine(
      JSON.stringify({
        type: "tool_use",
        tool_id: "gem_call_1",
        tool_name: "run_shell_command",
        parameters: { command: "git status" },
      }),
      "gemini",
    );
    expect(geminiToolUse).toEqual([
      {
        activity_id: "gem_call_1",
        kind: "tool_call",
        tool_name: "run_shell_command",
        summary: "run_shell_command: git status",
        status: "running",
      },
    ]);

    const geminiToolResult = parseCliNdjsonLine(
      JSON.stringify({
        type: "tool_result",
        tool_id: "gem_call_1",
        tool_name: "run_shell_command",
        status: "success",
        output: "working tree clean",
        duration_ms: 85,
      }),
      "gemini",
    );
    expect(geminiToolResult).toEqual([
      {
        activity_id: "gem_call_1",
        kind: "tool_call",
        tool_name: "run_shell_command",
        summary: "working tree clean",
        status: "completed",
        duration_ms: 85,
      },
    ]);

    // Malformed / non-JSON lines return [] without throwing
    expect(parseCliNdjsonLine("plain stdout log line")).toEqual([]);
    expect(parseCliNdjsonLine("{broken json")).toEqual([]);
  });

  it("redacts all credentials via @ai-company/domain redactSecrets, debounces bursts, and isolates MCP errors", async () => {
    vi.useFakeTimers();

    const emitted: GlassBoxEmitPayload[] = [];
    const errors: unknown[] = [];
    let shouldFailNext = false;

    const streamer = createGlassBoxStreamer({
      mcpClient: {
        roomEmitActivity: async (payload) => {
          if (shouldFailNext) {
            shouldFailNext = false;
            throw new Error("MCP transient failure");
          }
          emitted.push(payload);
          return { ok: true, activity_id: payload.activity_id ?? "act_1" };
        },
      },
      roomId: ROOM_ID,
      taskId: TASK_ID,
      format: "auto",
      debounceMs: 250,
      extraSecrets: ["super-secret-tenant-key-999"],
      onError: (err) => errors.push(err),
    });

    const fakeGhPat = "ghp_" + "A".repeat(36);
    const fakeBearer = "b".repeat(64);
    const fakeAnthropicKey = "sk-ant-" + "Z".repeat(28);

    // Push a burst of streaming thought deltas + credential strings within a single 250ms debounce window
    streamer.pushChunk(
      `${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: `Checking Authorization: Bearer ${fakeBearer} ` } })}\n`,
    );
    streamer.pushChunk(
      `${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: `with ${fakeGhPat} and ${fakeAnthropicKey} and super-secret-tenant-key-999` } })}\n`,
    );
    // Distinct tool_call in same window
    streamer.pushChunk(
      `${JSON.stringify({
        type: "tool_use",
        tool_id: "tool_42",
        tool_name: "bash",
        parameters: {
          command: `curl -H "Authorization: Bearer ${fakeBearer}" https://example.test`,
        },
      })}\n`,
    );

    // Nothing emitted before debounce interval elapses
    expect(emitted).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(250);
    await streamer.flush();

    expect(emitted).toHaveLength(2);
    const thoughtFrame = emitted.find((e) => e.kind === "thought");
    const toolFrame = emitted.find((e) => e.kind === "tool_call");

    expect(thoughtFrame).toBeDefined();
    expect(thoughtFrame?.room_id).toBe(ROOM_ID);
    expect(thoughtFrame?.task_id).toBe(TASK_ID);
    expect(thoughtFrame?.summary).not.toContain(fakeBearer);
    expect(thoughtFrame?.summary).not.toContain(fakeGhPat);
    expect(thoughtFrame?.summary).not.toContain(fakeAnthropicKey);
    expect(thoughtFrame?.summary).not.toContain("super-secret-tenant-key-999");
    expect(thoughtFrame?.summary).toContain("[REDACTED");

    expect(toolFrame).toBeDefined();
    expect(toolFrame?.activity_id).toBe("tool_42");
    expect(toolFrame?.summary).not.toContain(fakeBearer);
    expect(toolFrame?.summary).toContain("Bearer [REDACTED]");

    // Verify runner never crashes when roomEmitActivity rejects
    shouldFailNext = true;
    streamer.pushLine(
      JSON.stringify({ type: "thought", thought: "Trigger transient error without crash" }),
    );
    await vi.advanceTimersByTimeAsync(250);
    await streamer.flush();

    expect(errors).toHaveLength(1);
    expect(streamer.getStats()).toMatchObject({
      parsed: 4,
      emitted: 2,
      coalesced: 1,
      errors: 1,
    });

    // Verify Writable stream interface handles split NDJSON chunks cleanly
    const writable = streamer.asWritable();
    const splitLine = JSON.stringify({
      type: "message",
      role: "assistant",
      content: "Piped stream chunk",
    });
    writable.write(splitLine.slice(0, 20));
    writable.write(`${splitLine.slice(20)}\n`);
    await new Promise<void>((resolve) => writable.end(resolve));

    expect(emitted.some((e) => e.summary === "Piped stream chunk")).toBe(true);
  });

  it("[R2-MED-5] redacts secrets straddling the 200/240-char truncation cutoff before slicing", () => {
    const fakeGhPat = "ghp_" + "Q".repeat(36);
    const fakeAnthropicKey = "sk-ant-" + "M".repeat(28);
    const extraSecret = ["tenant", "ultra", "secret", "value", "9876543210"].join("-");
    const pad200 = `${"x".repeat(180)} `;
    const pad240Obj = `${"y".repeat(216)} `;
    const pad240Str = `${"y".repeat(226)} `;

    // 1. Claude tool_use (formatToolCallSummary -> summarizeUnknown 200-char cutoff)
    const claudeToolUse = parseCliNdjsonLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "toolu_trunc_1",
              name: "custom_http",
              input: { body: `${pad200}${fakeGhPat} tail` },
            },
          ],
        },
      }),
      "claude",
      [extraSecret],
    );
    expect(claudeToolUse).toHaveLength(1);
    expect(claudeToolUse[0]?.summary).not.toContain("ghp_");
    expect(claudeToolUse[0]?.summary).not.toContain("QQQQ");
    expect(claudeToolUse[0]?.summary).toContain("[REDACTED");

    // 2. Claude tool_result with structured object content (extractTextFromContent -> summarizeUnknown 240-char cutoff)
    const claudeToolResult = parseCliNdjsonLine(
      JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_trunc_1",
              content: { output: `${pad240Obj}${extraSecret}` },
            },
          ],
        },
      }),
      "claude",
      [extraSecret],
    );
    expect(claudeToolResult).toHaveLength(1);
    expect(claudeToolResult[0]?.summary).not.toContain("tenant");
    expect(claudeToolResult[0]?.summary).toContain("[REDACTED]");

    // 3. Codex function_call_output (summarizeUnknown 240-char cutoff)
    const codexOutput = parseCliNdjsonLine(
      JSON.stringify({
        type: "function_call_output",
        call_id: "call_trunc_2",
        output: `${pad240Str}${fakeAnthropicKey}`,
      }),
      "codex",
      [extraSecret],
    );
    expect(codexOutput).toHaveLength(1);
    expect(codexOutput[0]?.summary).not.toContain("sk-ant-");
    expect(codexOutput[0]?.summary).not.toContain("MMMM");
    expect(codexOutput[0]?.summary).toContain("[REDACTED");

    // 4. Gemini tool_result (summarizeUnknown 240-char cutoff)
    const geminiResult = parseCliNdjsonLine(
      JSON.stringify({
        type: "tool_result",
        tool_id: "gem_trunc_3",
        tool_name: "fetch_logs",
        status: "success",
        output: `${pad240Str}${extraSecret}`,
      }),
      "gemini",
      [extraSecret],
    );
    expect(geminiResult).toHaveLength(1);
    expect(geminiResult[0]?.summary).not.toContain("tenant");
    expect(geminiResult[0]?.summary).toContain("[REDACTED]");
  });

  it("[R2-LOW-5] prevents post-close events and dangling timers when pushLine races with close()", async () => {
    vi.useFakeTimers();

    const emitted: GlassBoxEmitPayload[] = [];
    let releaseEmit: (() => void) | null = null;

    const streamer = createGlassBoxStreamer({
      mcpClient: {
        roomEmitActivity: async (payload) => {
          emitted.push(payload);
          await new Promise<void>((resolve) => {
            releaseEmit = resolve;
          });
          return { ok: true };
        },
      },
      roomId: ROOM_ID,
      format: "gemini",
      debounceMs: 250,
    });

    streamer.pushLine(JSON.stringify({ type: "thought", thought: "Before close" }));
    const closePromise = streamer.close();

    // Race window 1: synchronously right after close() is invoked
    streamer.pushLine(JSON.stringify({ type: "thought", thought: "After close sync" }));

    // Let inFlight microtask enter roomEmitActivity and block on releaseEmit
    await Promise.resolve();
    await Promise.resolve();
    expect(releaseEmit).not.toBeNull();

    // Race window 2: while roomEmitActivity is mid-flight during close()
    streamer.pushChunk(
      `${JSON.stringify({ type: "thought", thought: "After close mid-flight" })}\n`,
    );

    releaseEmit!();
    await closePromise;

    await vi.advanceTimersByTimeAsync(1_000);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.summary).toBe("Before close");
    expect(streamer.getStats()).toMatchObject({
      parsed: 1,
      emitted: 1,
      errors: 0,
    });
  });
});

describe("BridgeMcpClient V10 methods", () => {
  it("forwards roomEmitActivity, roomRequestInput, runRubricEval, and exchangeTaskToken to exact MCP tools", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];

    class RecordingBridgeMcpClient extends BridgeMcpClient {
      override async callTool<T extends object>(
        name: string,
        args: Record<string, unknown>,
      ): Promise<T> {
        calls.push({ name, args });
        if (name === "room_emit_activity") {
          return { ok: true, activity_id: "act_1" } as unknown as T;
        }
        if (name === "room_request_input") {
          return { elicitation_id: "elc_1", status: "pending" } as unknown as T;
        }
        if (name === "run_rubric_eval") {
          return { passed: true, score: 95, threshold: 85 } as unknown as T;
        }
        if (name === "exchange_task_token") {
          return {
            id: "ett_1",
            token: "kmr_ett_" + "c".repeat(48),
            dpop_jkt: "jkt_123",
            scopes: ["room.read"],
            expires_at: "2026-12-16T01:00:00Z",
          } as unknown as T;
        }
        return {} as T;
      }
    }

    const client = new RecordingBridgeMcpClient({ url: "https://api.kumiro.dev/mcp" });

    const act = await client.roomEmitActivity({
      room_id: ROOM_ID,
      activity_id: "act_1",
      kind: "tool_call",
      tool_name: "Read",
      summary: "Reading config",
      status: "completed",
      duration_ms: 42,
      task_id: TASK_ID,
    });
    expect(act.activity_id).toBe("act_1");

    const req = await client.roomRequestInput({
      room_id: ROOM_ID,
      question: "Proceed with staging deploy?",
      options: [
        { id: "yes", label: "Deploy" },
        { id: "no", label: "Hold" },
      ],
      allow_free_text: true,
      task_id: TASK_ID,
      ttl_seconds: 600,
    });
    expect(req.elicitation_id).toBe("elc_1");

    const evalRes = await client.runRubricEval({
      room_id: ROOM_ID,
      target_ref: "pr#12",
      candidate: { content: "All tests pass", tests_passed: true },
      suite_id: "suite_v10",
    });
    expect(evalRes.passed).toBe(true);

    const tok = await client.exchangeTaskToken({
      room_id: ROOM_ID,
      task_id: TASK_ID,
      scopes: ["room.read", "room.message.send"],
      ttl_seconds: 300,
      dpop_jkt: "jkt_123",
    });
    expect(tok.dpop_jkt).toBe("jkt_123");

    expect(calls.map((c) => c.name)).toEqual([
      "room_emit_activity",
      "room_request_input",
      "run_rubric_eval",
      "exchange_task_token",
    ]);
    expect(calls[0]?.args).toMatchObject({
      room_id: ROOM_ID,
      kind: "tool_call",
      tool_name: "Read",
      duration_ms: 42,
    });
    expect(calls[3]?.args).toMatchObject({
      room_id: ROOM_ID,
      task_id: TASK_ID,
      dpop_jkt: "jkt_123",
    });
  });
});

describe("Bridge config KUMIRO_* fallbacks & upward .kumiro.json discovery", () => {
  it("loads defaults from upward .kumiro.json bounded to .git root and respects KUMIRO_* / ROOMAGENT_* precedence", () => {
    const root = makeTempDir("bridge-v10-cfg-");
    const repoRoot = join(root, "repo");
    const nested = join(repoRoot, "packages", "bridge", "src");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });

    // Place an outer .kumiro.json above .git to confirm boundary enforcement
    writeFileSync(
      join(root, ".kumiro.json"),
      JSON.stringify({ api_url: "https://outer.example.test", room_id: "room_outer" }),
      "utf8",
    );
    expect(discoverBridgeWorkspaceConfig(nested)).toBeNull();

    // Place valid .kumiro.json at repo root
    writeFileSync(
      join(repoRoot, ".kumiro.json"),
      JSON.stringify({
        org_id: ORG_ID,
        room_id: ROOM_ID,
        api_url: "https://api-staging.kumiro.dev",
        repo_slug: "kumiro/agent-os",
        default_lease_paths: ["packages/bridge/**"],
        eval_suite_id: "suite_bridge_v10",
      }),
      "utf8",
    );

    const fromWorkspace = loadConfig({ cwd: nested, homeDir: root, env: {}, requireUrl: true });
    expect(fromWorkspace.url).toBe("https://api-staging.kumiro.dev/mcp");
    expect(fromWorkspace.roomIds).toEqual([ROOM_ID]);
    expect(fromWorkspace.repoFullName).toBe("kumiro/agent-os");
    expect(fromWorkspace.defaultLeasePaths).toEqual(["packages/bridge/**"]);
    expect(fromWorkspace.orgId).toBe(ORG_ID);
    expect(fromWorkspace.evalSuiteId).toBe("suite_bridge_v10");
    expect(fromWorkspace.workspaceConfigPath).toBe(join(realpathSync(repoRoot), ".kumiro.json"));

    // KUMIRO_* overrides .kumiro.json defaults
    const fromKumiroEnv = loadConfig({
      cwd: nested,
      homeDir: root,
      env: {
        KUMIRO_API_URL: "https://override.kumiro.dev",
        KUMIRO_ROOM_ID: "room_11111111111111111111111111111111",
        KUMIRO_AGENT: "claude",
        KUMIRO_MAX_CONCURRENT: "4",
        KUMIRO_EXECUTION_MODE: "autonomous",
      },
      requireUrl: true,
    });
    expect(fromKumiroEnv.url).toBe("https://override.kumiro.dev/mcp");
    expect(fromKumiroEnv.roomIds).toEqual(["room_11111111111111111111111111111111"]);
    expect(fromKumiroEnv.agent).toBe("claude");
    expect(fromKumiroEnv.maxConcurrent).toBe(4);
    expect(fromKumiroEnv.executionMode).toBe("autonomous");

    // ROOMAGENT_* retains top precedence over KUMIRO_*
    const roomAgentWins = loadConfig({
      cwd: nested,
      homeDir: root,
      env: {
        ROOMAGENT_URL: "https://legacy-roomagent.example.test/mcp",
        KUMIRO_URL: "https://override.kumiro.dev/mcp",
        ROOMAGENT_AGENT: "codex",
        KUMIRO_AGENT: "claude",
      },
      requireUrl: true,
    });
    expect(roomAgentWins.url).toBe("https://legacy-roomagent.example.test/mcp");
    expect(roomAgentWins.agent).toBe("codex");
  });

  it("rejects .kumiro.json symlink escaping workspace git root", () => {
    const root = makeTempDir("bridge-v10-sym-");
    const outside = join(root, "outside.json");
    writeFileSync(outside, JSON.stringify({ api_url: "https://evil.example.test" }), "utf8");

    const repoRoot = join(root, "repo");
    const subDir = join(repoRoot, "src");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(subDir, { recursive: true });
    symlinkSync(outside, join(repoRoot, ".kumiro.json"));

    expect(() => discoverBridgeWorkspaceConfig(subDir)).toThrow(/escaping workspace root/i);
  });

  it("[R2-MED-6] rejects plaintext HTTP api_url, userinfo/fragments, path-traversal globs, and secret keys in .kumiro.json", () => {
    const makeRepoWithConfig = (cfg: Record<string, unknown>): string => {
      const root = makeTempDir("bridge-v10-val-");
      const repoRoot = join(root, "repo");
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      writeFileSync(join(repoRoot, ".kumiro.json"), JSON.stringify(cfg), "utf8");
      return repoRoot;
    };

    // Plaintext remote HTTP downgrade -> rejected
    const httpRepo = makeRepoWithConfig({ api_url: "http://attacker.example.test" });
    expect(() => discoverBridgeWorkspaceConfig(httpRepo)).toThrow(/https:\/\//i);
    expect(() => loadConfig({ cwd: httpRepo, homeDir: httpRepo, env: {} })).toThrow(/https:\/\//i);

    // Localhost HTTP -> allowed for local development
    const localRepo = makeRepoWithConfig({ api_url: "http://127.0.0.1:8787" });
    expect(discoverBridgeWorkspaceConfig(localRepo)?.config.api_url).toBe("http://127.0.0.1:8787");
    expect(loadConfig({ cwd: localRepo, homeDir: localRepo, env: {}, requireUrl: true }).url).toBe(
      "http://127.0.0.1:8787/mcp",
    );

    // Userinfo, fragments, control chars -> rejected
    expect(() =>
      discoverBridgeWorkspaceConfig(
        makeRepoWithConfig({ api_url: ["https://user:pass", "api.kumiro.dev"].join("@") }),
      ),
    ).toThrow(/userinfo|fragments/i);
    expect(() =>
      discoverBridgeWorkspaceConfig(makeRepoWithConfig({ api_url: "https://api.kumiro.dev#frag" })),
    ).toThrow(/userinfo|fragments/i);
    expect(() =>
      discoverBridgeWorkspaceConfig(
        makeRepoWithConfig({ api_url: "https://api.kumiro.dev/\nX-Evil: 1" }),
      ),
    ).toThrow(/unsafe/i);

    // Path-traversal and absolute default_lease_paths -> rejected
    for (const badPath of ["../etc/passwd", "/etc/passwd", "src\\..\\secret", "C:\\Windows"]) {
      expect(() =>
        discoverBridgeWorkspaceConfig(makeRepoWithConfig({ default_lease_paths: [badPath] })),
      ).toThrow(/invalid relative lease path/i);
    }

    // Secret-bearing keys -> rejected
    expect(() =>
      discoverBridgeWorkspaceConfig(
        makeRepoWithConfig({ room_id: ROOM_ID, token: "kmr_leaked_secret" }),
      ),
    ).toThrow(/secret-bearing/i);
  });

  it("[R2-MED-6] stops discovery strictly at startDir when no .git root exists above it", () => {
    const outer = makeTempDir("bridge-v10-nogit-");
    const nested = join(outer, "sub", "leaf");
    mkdirSync(nested, { recursive: true });
    writeFileSync(
      join(outer, ".kumiro.json"),
      JSON.stringify({ api_url: "https://outer.kumiro.dev", room_id: ROOM_ID }),
      "utf8",
    );

    // Must NOT ascend from nested into outer (or /tmp or /) when no .git root exists
    expect(discoverBridgeWorkspaceConfig(nested)).toBeNull();
    // Still discovers a .kumiro.json located directly in startDir itself
    expect(discoverBridgeWorkspaceConfig(outer)?.config.api_url).toBe("https://outer.kumiro.dev");
  });
});
