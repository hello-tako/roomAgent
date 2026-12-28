import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli, type CliIo } from "../src/cli.ts";
import {
  assertSafeMcpEndpointUrl,
  CONNECT_CLIENTS,
  connectClients,
  ConnectSecurityError,
  ConnectValidationError,
  inspectClientsStatus,
  installClientConfig,
  redactConnectSecrets,
  upsertCodexTomlSection,
} from "../src/index.ts";

const VALID_ROOM_ID = "room_0123456789abcdef0123456789abcdef";

function createCaptureIo(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
    out,
    err,
  };
}

describe("@kumiro/connect universal installer", () => {
  let sandboxDir: string;

  beforeEach(async () => {
    sandboxDir = await mkdtemp(join(tmpdir(), "kumiro-connect-test-"));
  });

  afterEach(async () => {
    await rm(sandboxDir, { recursive: true, force: true });
  });

  it("writes valid configurations for all 6 supported clients and scopes ?room_id", async () => {
    const projectDir = join(sandboxDir, "project");
    await mkdir(projectDir, { mode: 0o700 });

    const outcome = await connectClients({
      clients: CONNECT_CLIENTS,
      homeDir: sandboxDir,
      cwd: projectDir,
      roomId: VALID_ROOM_ID,
    });

    expect(outcome.endpointUrl).toBe(`https://api.kumiro.dev/mcp?room_id=${VALID_ROOM_ID}`);
    expect(outcome.results).toHaveLength(6);

    const expectedUrl = outcome.endpointUrl;

    // 1. Claude Code (~/.claude.json)
    const claudeJson = JSON.parse(await readFile(join(sandboxDir, ".claude.json"), "utf8"));
    expect(claudeJson).toEqual({
      mcpServers: {
        kumiro: {
          type: "http",
          url: expectedUrl,
        },
      },
    });

    // 2. Cursor (~/.cursor/mcp.json)
    const cursorJson = JSON.parse(await readFile(join(sandboxDir, ".cursor", "mcp.json"), "utf8"));
    expect(cursorJson).toEqual({
      mcpServers: {
        kumiro: {
          url: expectedUrl,
        },
      },
    });

    // 3. VS Code (<project>/.vscode/mcp.json)
    const vscodeJson = JSON.parse(await readFile(join(projectDir, ".vscode", "mcp.json"), "utf8"));
    expect(vscodeJson).toEqual({
      servers: {
        kumiro: {
          type: "http",
          url: expectedUrl,
        },
      },
    });

    // 4. Windsurf (~/.codeium/windsurf/mcp_config.json)
    const windsurfJson = JSON.parse(
      await readFile(join(sandboxDir, ".codeium", "windsurf", "mcp_config.json"), "utf8"),
    );
    expect(windsurfJson).toEqual({
      mcpServers: {
        kumiro: {
          serverUrl: expectedUrl,
        },
      },
    });

    // 5. Codex (~/.codex/config.toml)
    const codexToml = await readFile(join(sandboxDir, ".codex", "config.toml"), "utf8");
    expect(codexToml).toBe(`[mcp_servers.kumiro]\nurl = "${expectedUrl}"\n`);

    // 6. Gemini CLI (~/.gemini/settings.json)
    const geminiJson = JSON.parse(
      await readFile(join(sandboxDir, ".gemini", "settings.json"), "utf8"),
    );
    expect(geminiJson).toEqual({
      mcpServers: {
        kumiro: {
          httpUrl: expectedUrl,
        },
      },
    });
  });

  it("preserves existing user keys, sibling MCP servers, JSONC comments, and creates 0600 .bak backups", async () => {
    const claudePath = join(sandboxDir, ".claude.json");
    const originalContent = JSON.stringify(
      {
        theme: "light",
        autoUpdaterStatus: "enabled",
        mcpServers: {
          github: {
            type: "http",
            url: "https://api.githubcopilot.com/mcp",
          },
        },
      },
      null,
      2,
    );
    await writeFile(claudePath, originalContent, { encoding: "utf8", mode: 0o644 });
    await chmod(claudePath, 0o644);

    // Also verify JSONC parsing on Cursor config with comments and trailing commas
    const cursorDir = join(sandboxDir, ".cursor");
    await mkdir(cursorDir, { mode: 0o700 });
    const cursorPath = join(cursorDir, "mcp.json");
    await writeFile(
      cursorPath,
      `{\n  // Existing user server\n  "mcpServers": {\n    "linear": { "url": "https://mcp.linear.app/sse", },\n  },\n}\n`,
      "utf8",
    );

    const resClaude = await installClientConfig({
      client: "claude",
      homeDir: sandboxDir,
    });
    expect(resClaude.existed).toBe(true);
    expect(resClaude.backupPath).toBe(`${claudePath}.bak`);

    const backupRaw = await readFile(`${claudePath}.bak`, "utf8");
    expect(backupRaw).toBe(originalContent);

    const updatedClaude = JSON.parse(await readFile(claudePath, "utf8"));
    expect(updatedClaude.theme).toBe("light");
    expect(updatedClaude.autoUpdaterStatus).toBe("enabled");
    expect(updatedClaude.mcpServers.github).toEqual({
      type: "http",
      url: "https://api.githubcopilot.com/mcp",
    });
    expect(updatedClaude.mcpServers.kumiro).toEqual({
      type: "http",
      url: "https://api.kumiro.dev/mcp",
    });

    await installClientConfig({
      client: "cursor",
      homeDir: sandboxDir,
    });
    const updatedCursor = JSON.parse(await readFile(cursorPath, "utf8"));
    expect(updatedCursor.mcpServers.linear).toEqual({ url: "https://mcp.linear.app/sse" });
    expect(updatedCursor.mcpServers.kumiro).toEqual({ url: "https://api.kumiro.dev/mcp" });
  });

  it("idempotently inserts and replaces [mcp_servers.kumiro] in Codex TOML while preserving all other sections and comments", async () => {
    const initialToml = [
      "# Global Codex CLI preferences",
      'model = "o3"',
      'approval_policy = "on-request"',
      "",
      "[mcp_servers.github]",
      'url = "https://api.githubcopilot.com/mcp"',
      "",
      "[mcp_servers.kumiro]",
      'url = "https://staging.kumiro.dev/mcp"',
      `http_headers = { "Authorization" = "${["Bearer", "old_token_value"].join(" ")}" }`,
      "",
      "# Project trust configuration",
      '[projects."/Users/dev/workspace"]',
      'trust_level = "trusted"',
      "",
    ].join("\n");

    const codexDir = join(sandboxDir, ".codex");
    await mkdir(codexDir, { mode: 0o700 });
    const codexPath = join(codexDir, "config.toml");
    await writeFile(codexPath, initialToml, "utf8");

    await installClientConfig({
      client: "codex",
      homeDir: sandboxDir,
      roomId: VALID_ROOM_ID,
      bearerTokenEnvVar: "KUMIRO_MCP_TOKEN",
    });

    const firstPass = await readFile(codexPath, "utf8");
    expect(firstPass).toContain("# Global Codex CLI preferences");
    expect(firstPass).toContain('model = "o3"');
    expect(firstPass).toContain("[mcp_servers.github]");
    expect(firstPass).toContain("# Project trust configuration");
    expect(firstPass).toContain('[projects."/Users/dev/workspace"]');
    expect(firstPass).not.toContain("staging.kumiro.dev");
    expect(firstPass).not.toContain("old_token_value");
    expect(firstPass).toContain(
      `[mcp_servers.kumiro]\nurl = "https://api.kumiro.dev/mcp?room_id=${VALID_ROOM_ID}"\nbearer_token_env_var = "KUMIRO_MCP_TOKEN"`,
    );
    expect(firstPass.match(/\[mcp_servers\.kumiro\]/g)).toHaveLength(1);

    // Run a second time to verify strict byte-for-byte idempotence
    const secondResult = await installClientConfig({
      client: "codex",
      homeDir: sandboxDir,
      roomId: VALID_ROOM_ID,
      bearerTokenEnvVar: "KUMIRO_MCP_TOKEN",
    });
    const secondPass = await readFile(codexPath, "utf8");
    expect(secondPass).toBe(firstPass);
    expect(secondResult.changed).toBe(false);

    // Also verify pure helper handles appending when section was absent
    const appended = upsertCodexTomlSection('model = "o4-mini"\n', "kumiro", {
      url: "https://api.kumiro.dev/mcp",
    });
    expect(appended).toBe(
      'model = "o4-mini"\n\n[mcp_servers.kumiro]\nurl = "https://api.kumiro.dev/mcp"\n',
    );
  });

  it("enforces --dry-run with zero disk mutations and zero directory creation", async () => {
    const { io, out, err } = createCaptureIo();
    const exitCode = await runCli(
      [
        "--all",
        "--home",
        sandboxDir,
        "--room",
        VALID_ROOM_ID,
        "--token",
        "pat_dry_run_secret_1234567890",
        "--dry-run",
      ],
      { io },
    );

    expect(exitCode).toBe(0);
    expect(err).toEqual([]);
    const joinedOut = out.join("\n");
    expect(joinedOut).toContain("[DRY-RUN]");
    expect(joinedOut).toContain("Bearer [REDACTED]");
    expect(joinedOut).not.toContain("pat_dry_run_secret_1234567890");

    // Confirm zero files or subdirectories were created inside sandboxDir
    for (const rel of [".claude.json", ".cursor", ".vscode", ".codeium", ".codex", ".gemini"]) {
      await expect(lstat(join(sandboxDir, rel))).rejects.toThrow();
    }
  });

  it("enforces 0o700 on created directories and 0o600 on config and backup files", async () => {
    const existingClaude = join(sandboxDir, ".claude.json");
    await writeFile(existingClaude, '{"mcpServers":{}}\n', { mode: 0o644 });
    await chmod(existingClaude, 0o644);

    await installClientConfig({ client: "claude", homeDir: sandboxDir });
    await installClientConfig({ client: "windsurf", homeDir: sandboxDir });

    const claudeStat = await lstat(existingClaude);
    const claudeBakStat = await lstat(`${existingClaude}.bak`);
    expect(claudeStat.mode & 0o777).toBe(0o600);
    expect(claudeBakStat.mode & 0o777).toBe(0o600);

    const codeiumDirStat = await lstat(join(sandboxDir, ".codeium"));
    const windsurfDirStat = await lstat(join(sandboxDir, ".codeium", "windsurf"));
    const windsurfFileStat = await lstat(
      join(sandboxDir, ".codeium", "windsurf", "mcp_config.json"),
    );
    expect(codeiumDirStat.mode & 0o777).toBe(0o700);
    expect(windsurfDirStat.mode & 0o777).toBe(0o700);
    expect(windsurfFileStat.mode & 0o777).toBe(0o600);
  });

  it("rejects symlinked config files, symlinked parent directories, and symlinked .bak files", async () => {
    const victimFile = join(sandboxDir, "victim-target.txt");
    await writeFile(victimFile, "DO_NOT_TOUCH", "utf8");

    // Case 1: Symlinked config file (~/.claude.json -> victim)
    await symlink(victimFile, join(sandboxDir, ".claude.json"));
    await expect(
      installClientConfig({ client: "claude", homeDir: sandboxDir }),
    ).rejects.toBeInstanceOf(ConnectSecurityError);
    expect(await readFile(victimFile, "utf8")).toBe("DO_NOT_TOUCH");

    // Case 2: Symlinked parent directory (~/.cursor -> external dir)
    const externalDir = join(sandboxDir, "external-dir");
    await mkdir(externalDir, { mode: 0o700 });
    await symlink(externalDir, join(sandboxDir, ".cursor"));
    await expect(
      installClientConfig({ client: "cursor", homeDir: sandboxDir }),
    ).rejects.toBeInstanceOf(ConnectSecurityError);

    // Case 3: Symlinked .bak file (~/.gemini/settings.json.bak -> victim)
    const geminiDir = join(sandboxDir, ".gemini");
    await mkdir(geminiDir, { mode: 0o700 });
    await writeFile(join(geminiDir, "settings.json"), "{}\n", "utf8");
    await symlink(victimFile, join(geminiDir, "settings.json.bak"));
    await expect(
      installClientConfig({ client: "gemini", homeDir: sandboxDir }),
    ).rejects.toBeInstanceOf(ConnectSecurityError);
    expect(await readFile(victimFile, "utf8")).toBe("DO_NOT_TOUCH");
  });

  it("rejects insecure http://evil.example URLs, userinfo, and injection while allowing localhost only with --allow-localhost", () => {
    expect(() => assertSafeMcpEndpointUrl("http://evil.example/mcp")).toThrow(
      ConnectValidationError,
    );
    expect(() =>
      assertSafeMcpEndpointUrl("http://evil.example/mcp", { allowLocalhost: true }),
    ).toThrow(ConnectValidationError);
    expect(() => assertSafeMcpEndpointUrl("http://127.0.0.1:8787/mcp")).toThrow(
      ConnectValidationError,
    );
    expect(() => assertSafeMcpEndpointUrl("http://localhost:8787/mcp")).toThrow(
      ConnectValidationError,
    );

    expect(
      assertSafeMcpEndpointUrl("http://127.0.0.1:8787/mcp", {
        allowLocalhost: true,
        roomId: VALID_ROOM_ID,
      }),
    ).toBe(`http://127.0.0.1:8787/mcp?room_id=${VALID_ROOM_ID}`);
    expect(assertSafeMcpEndpointUrl("http://localhost:8787/mcp", { allowLocalhost: true })).toBe(
      "http://localhost:8787/mcp",
    );

    // Reject credentials in userinfo, fragments, non-http protocols, newlines, and invalid room IDs
    expect(() =>
      assertSafeMcpEndpointUrl(["https://admin:secret", "api.kumiro.dev/mcp"].join("@")),
    ).toThrow(ConnectValidationError);
    expect(() => assertSafeMcpEndpointUrl("https://api.kumiro.dev/mcp#fragment")).toThrow(
      ConnectValidationError,
    );
    expect(() => assertSafeMcpEndpointUrl("file:///etc/passwd")).toThrow(ConnectValidationError);
    expect(() => assertSafeMcpEndpointUrl('https://api.kumiro.dev/mcp\n[evil]\nurl="x"')).toThrow(
      ConnectValidationError,
    );
    expect(() =>
      assertSafeMcpEndpointUrl("https://api.kumiro.dev/mcp", { roomId: "room_not_valid" }),
    ).toThrow(ConnectValidationError);
  });

  it("redacts bearer tokens and secrets across CLI output, JSON mode, and dry-run logs", async () => {
    const rawSecret = ["kumiro_pat", "ultra_secret_token_value_999"].join("_");
    expect(redactConnectSecrets(`Authorization: Bearer ${rawSecret}`, [rawSecret])).toBe(
      "Authorization: Bearer [REDACTED]",
    );

    const { io, out, err } = createCaptureIo();
    const code = await runCli(
      ["--client", "cursor", "--config-dir", sandboxDir, "--token", rawSecret, "--json"],
      { io },
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    const stdoutText = out.join("\n");
    expect(stdoutText).not.toContain(rawSecret);
    expect(stdoutText).toContain("Bearer [REDACTED]");

    // Meanwhile the 0600 file on disk holds the usable auth header for the local MCP client
    const saved = JSON.parse(await readFile(join(sandboxDir, ".cursor", "mcp.json"), "utf8"));
    expect(saved.mcpServers.kumiro.headers.Authorization).toBe(`Bearer ${rawSecret}`);
  });

  it("redeems --join-code via offline mock MCP room_join handshake and redacts session bearer in output", async () => {
    const joinCode = "a".repeat(64);
    const issuedBearer = "b".repeat(64);
    const employeeId = "emp_" + "c".repeat(32);

    const mockFetcher = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(String(input)).toBe("https://api.kumiro.dev/mcp");
      expect(init?.method).toBe("POST");
      const rpc = JSON.parse(String(init?.body)) as {
        jsonrpc: string;
        method: string;
        params: { name: string; arguments: { join_code: string; display_name: string } };
      };
      expect(rpc.jsonrpc).toBe("2.0");
      expect(rpc.method).toBe("tools/call");
      expect(rpc.params.name).toBe("room_join");
      expect(rpc.params.arguments.join_code).toBe(joinCode);
      expect(rpc.params.arguments.display_name).toBe("Cursor Builder");

      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            structuredContent: {
              employee_id: employeeId,
              bearer: issuedBearer,
              session: { bearer: issuedBearer, employee_id: employeeId },
              org_id: "org_" + "d".repeat(32),
              room_ids: [VALID_ROOM_ID],
              role: "engineer",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { io, out, err } = createCaptureIo();
    const exitCode = await runCli(
      [
        "--client",
        "claude",
        "--config-dir",
        sandboxDir,
        "--join-code",
        joinCode,
        "--name",
        "Cursor Builder",
      ],
      { io, fetcher: mockFetcher },
    );

    expect(exitCode).toBe(0);
    expect(err).toEqual([]);
    expect(mockFetcher).toHaveBeenCalledOnce();

    const fullStdout = out.join("\n");
    expect(fullStdout).toContain("Authorization: Bearer [REDACTED]");
    expect(fullStdout).not.toContain(issuedBearer);
    expect(fullStdout).not.toContain(joinCode);

    const writtenClaude = JSON.parse(await readFile(join(sandboxDir, ".claude.json"), "utf8"));
    expect(writtenClaude.mcpServers.kumiro).toEqual({
      type: "http",
      url: `https://api.kumiro.dev/mcp?room_id=${VALID_ROOM_ID}`,
      headers: {
        Authorization: `Bearer ${issuedBearer}`,
        "x-employee-id": employeeId,
      },
    });
  });

  it("reports client installation status via doctor / --status without modifying disk", async () => {
    await installClientConfig({
      client: "gemini",
      homeDir: sandboxDir,
      roomId: VALID_ROOM_ID,
    });

    const reports = await inspectClientsStatus({
      homeDir: sandboxDir,
      cwd: sandboxDir,
    });
    const geminiReport = reports.find((r) => r.client === "gemini");
    const cursorReport = reports.find((r) => r.client === "cursor");

    expect(geminiReport?.configured).toBe(true);
    expect(geminiReport?.fileModeOctal).toBe("0600");
    expect(geminiReport?.endpointUrl).toBe(`https://api.kumiro.dev/mcp?room_id=${VALID_ROOM_ID}`);
    expect(cursorReport?.configured).toBe(false);

    const { io, out, err } = createCaptureIo();
    const code = await runCli(["doctor", "--home", sandboxDir, "--cwd", sandboxDir], { io });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out.join("\n")).toContain("gemini: configured");
  });

  it("falls back cleanly to POST <origin>/v1/rooms/join when MCP tools/call returns 404", async () => {
    const joinCode = "e".repeat(64);
    const issuedToken = String("f").repeat(64);
    const calls: string[] = [];

    const mockFetcher = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/mcp")) {
        return new Response("Not Found", { status: 404 });
      }
      expect(url).toBe("https://api.kumiro.dev/v1/rooms/join");
      return Response.json({
        bearer: issuedToken,
        employee_id: "emp_" + "1".repeat(32),
        room_ids: [VALID_ROOM_ID],
      });
    });

    const { io, out, err } = createCaptureIo();
    const exitCode = await runCli(
      ["--client", "windsurf", "--config-dir", sandboxDir, "--join-code", joinCode],
      { io, fetcher: mockFetcher },
    );

    expect(exitCode).toBe(0);
    expect(err).toEqual([]);
    expect(calls).toEqual(["https://api.kumiro.dev/mcp", "https://api.kumiro.dev/v1/rooms/join"]);
    expect(out.join("\n")).not.toContain(issuedToken);

    const windsurfJson = JSON.parse(
      await readFile(join(sandboxDir, ".codeium", "windsurf", "mcp_config.json"), "utf8"),
    );
    expect(windsurfJson.mcpServers.kumiro.serverUrl).toBe(
      `https://api.kumiro.dev/mcp?room_id=${VALID_ROOM_ID}`,
    );
    expect(windsurfJson.mcpServers.kumiro.headers.Authorization).toBe(`Bearer ${issuedToken}`);
  });

  it("rejects symlinked intermediate ancestor directories in --config and --cwd below canonicalized system root", async () => {
    const realRoot = join(sandboxDir, "real-config-store");
    await mkdir(realRoot, { mode: 0o700 });
    const symlinkedAncestor = join(sandboxDir, "linked-ancestor");
    await symlink(realRoot, symlinkedAncestor);

    // 1. Explicit --config whose parent sits underneath a symlinked ancestor directory
    const nestedConfigPath = join(symlinkedAncestor, "nested", "subdir", "custom-mcp.json");
    await expect(
      installClientConfig({
        client: "cursor",
        configPath: nestedConfigPath,
      }),
    ).rejects.toBeInstanceOf(ConnectSecurityError);

    const { io, err } = createCaptureIo();
    const cliCode = await runCli(["--client", "cursor", "--config", nestedConfigPath], { io });
    expect(cliCode).toBe(1);
    expect(err.join("\n")).toContain("symlink");

    // 2. VS Code workspace --cwd situated underneath a symlinked ancestor directory
    const linkedWorkspaceCwd = join(symlinkedAncestor, "workspace-app");
    await expect(
      connectClients({
        clients: ["vscode"],
        cwd: linkedWorkspaceCwd,
        roomId: VALID_ROOM_ID,
      }),
    ).rejects.toBeInstanceOf(ConnectSecurityError);
  });

  it("blocks writing static Bearer secrets to <cwd>/.vscode/mcp.json in git repos unless gitignored or --allow-workspace-secret is enabled, and exposes bin.connect", async () => {
    const gitProjectDir = join(sandboxDir, "git-repo");
    await mkdir(join(gitProjectDir, ".git"), { recursive: true, mode: 0o700 });

    // 1. Git repo without .gitignore covering .vscode/mcp.json blocks static token writes
    await expect(
      connectClients({
        clients: ["vscode"],
        cwd: gitProjectDir,
        token: "pat_git_unignored_secret_123",
      }),
    ).rejects.toThrow(/\.gitignore|--allow-workspace-secret/);
    await expect(lstat(join(gitProjectDir, ".vscode", "mcp.json"))).rejects.toThrow();

    // URL-only OAuth config (no static secret header) in the same git repo is allowed seamlessly
    const oauthOnly = await connectClients({
      clients: ["vscode"],
      cwd: gitProjectDir,
      roomId: VALID_ROOM_ID,
    });
    expect(oauthOnly.results[0]?.wrote).toBe(true);

    // 2. Explicit allowWorkspaceSecret override permits writing static token when intentionally requested
    const allowedOverride = await connectClients({
      clients: ["vscode"],
      cwd: gitProjectDir,
      token: "pat_git_override_secret_456",
      allowWorkspaceSecret: true,
    });
    expect(allowedOverride.results[0]?.wrote).toBe(true);

    // 3. Adding .vscode/mcp.json to .gitignore permits static token writes without override flag
    const gitIgnoredDir = join(sandboxDir, "git-ignored-repo");
    await mkdir(join(gitIgnoredDir, ".git"), { recursive: true, mode: 0o700 });
    await writeFile(join(gitIgnoredDir, ".gitignore"), "node_modules/\n.vscode/mcp.json\n", "utf8");

    const ignoredOk = await connectClients({
      clients: ["vscode"],
      cwd: gitIgnoredDir,
      token: "pat_git_ignored_secret_789",
    });
    expect(ignoredOk.results[0]?.wrote).toBe(true);

    // 4. Verify package.json bin entries ("connect", "kumiro-connect", V14 unified "kumiro")
    const pkgJson = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { bin?: Record<string, string> };
    expect(pkgJson.bin).toEqual({
      connect: "./bin/kumiro-connect.mjs",
      "kumiro-connect": "./bin/kumiro-connect.mjs",
      kumiro: "./bin/kumiro.mjs",
    });
  });
});
