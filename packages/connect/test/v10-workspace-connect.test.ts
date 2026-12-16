import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli, type CliIo } from "../src/cli.ts";
import {
  connectClients,
  ConnectSecurityError,
  ConnectValidationError,
  deriveMcpUrlFromApiUrl,
  discoverWorkspaceKumiroConfig,
  parseWorkspaceKumiroConfig,
  resolveClientConfigPath,
  writeWorkspaceKumiroConfig,
} from "../src/index.ts";

const ORG_ID = "org_0123456789abcdef0123456789abcdef";
const ROOM_ID = "room_fedcba9876543210fedcba9876543210";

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

describe("@kumiro/connect V10 .kumiro.json workspace auto-discovery", () => {
  let sandboxDir: string;

  beforeEach(async () => {
    sandboxDir = await mkdtemp(join(tmpdir(), "kumiro-v10-ws-"));
  });

  afterEach(async () => {
    await rm(sandboxDir, { recursive: true, force: true });
  });

  it("walks upward to find .kumiro.json and stops strictly at the .git root boundary", async () => {
    const outerKumiro = join(sandboxDir, ".kumiro.json");
    await writeFile(
      outerKumiro,
      JSON.stringify({ org_id: ORG_ID, room_id: ROOM_ID, api_url: "https://outer.kumiro.dev" }),
      "utf8",
    );

    const repoRoot = join(sandboxDir, "repo-a");
    const nestedDir = join(repoRoot, "apps", "api", "src");
    await mkdir(join(repoRoot, ".git"), { recursive: true, mode: 0o700 });
    await mkdir(nestedDir, { recursive: true, mode: 0o700 });

    // Because repo-a has a .git directory and no .kumiro.json inside it, discovery MUST NOT leak to outer sandboxDir!
    const boundedNone = await discoverWorkspaceKumiroConfig(nestedDir);
    expect(boundedNone).toBeNull();

    // Now place .kumiro.json at repoRoot and verify upward discovery from nestedDir
    await writeWorkspaceKumiroConfig(repoRoot, {
      org_id: ORG_ID,
      room_id: ROOM_ID,
      api_url: "https://staging.kumiro.dev",
      repo_slug: "kumiro/hyperion",
      default_lease_paths: ["apps/api/**", "sdks/**"],
      eval_suite_id: "suite_zero_trust_v10",
    });

    const found = await discoverWorkspaceKumiroConfig(nestedDir);
    expect(found).not.toBeNull();
    expect(found?.workspaceRoot).toBe(await realpath(repoRoot));
    expect(found?.config).toEqual({
      org_id: ORG_ID,
      room_id: ROOM_ID,
      api_url: "https://staging.kumiro.dev",
      repo_slug: "kumiro/hyperion",
      default_lease_paths: ["apps/api/**", "sdks/**"],
      eval_suite_id: "suite_zero_trust_v10",
    });
    expect(deriveMcpUrlFromApiUrl("https://staging.kumiro.dev")).toBe(
      "https://staging.kumiro.dev/mcp",
    );
    expect(deriveMcpUrlFromApiUrl("https://staging.kumiro.dev/mcp")).toBe(
      "https://staging.kumiro.dev/mcp",
    );
  });

  it("rejects .kumiro.json symlinks escaping workspace root, dangling symlinks, and secret fields", async () => {
    const outsideConfig = join(sandboxDir, "outside.json");
    await writeFile(outsideConfig, JSON.stringify({ room_id: ROOM_ID }), "utf8");

    const repoRoot = join(sandboxDir, "repo-symlink");
    const subDir = join(repoRoot, "src");
    await mkdir(join(repoRoot, ".git"), { recursive: true, mode: 0o700 });
    await mkdir(subDir, { recursive: true, mode: 0o700 });

    // 1. Symlink escaping git root -> ConnectSecurityError
    await symlink(outsideConfig, join(repoRoot, ".kumiro.json"));
    await expect(discoverWorkspaceKumiroConfig(subDir)).rejects.toBeInstanceOf(
      ConnectSecurityError,
    );

    // 2. Dangling symlink -> ConnectSecurityError
    await rm(join(repoRoot, ".kumiro.json"));
    await symlink(join(repoRoot, "missing-target.json"), join(repoRoot, ".kumiro.json"));
    await expect(discoverWorkspaceKumiroConfig(subDir)).rejects.toBeInstanceOf(
      ConnectSecurityError,
    );

    // 3. In-repo symlink staying within git root -> allowed
    await rm(join(repoRoot, ".kumiro.json"));
    const internalTarget = join(repoRoot, "config", "workspace.json");
    await mkdir(join(repoRoot, "config"), { recursive: true, mode: 0o700 });
    await writeFile(internalTarget, JSON.stringify({ room_id: ROOM_ID }), "utf8");
    await symlink(internalTarget, join(repoRoot, ".kumiro.json"));
    const safeLink = await discoverWorkspaceKumiroConfig(subDir);
    expect(safeLink?.config.room_id).toBe(ROOM_ID);

    // 4. Secret-bearing keys must be rejected by parseWorkspaceKumiroConfig
    expect(() => parseWorkspaceKumiroConfig({ room_id: ROOM_ID, token: "kmr_bot_leaked" })).toThrow(
      ConnectSecurityError,
    );
    expect(() =>
      parseWorkspaceKumiroConfig({ room_id: ROOM_ID, default_lease_paths: ["../etc/passwd"] }),
    ).toThrow(ConnectValidationError);
  });

  it("resolves workspace-local config paths for Claude, Cursor, VS Code, and Gemini when --workspace or .kumiro.json is present", async () => {
    const repoRoot = join(sandboxDir, "ws-repo");
    const nestedDir = join(repoRoot, "packages", "web");
    const fakeHome = join(sandboxDir, "home");
    await mkdir(join(repoRoot, ".git"), { recursive: true, mode: 0o700 });
    await mkdir(nestedDir, { recursive: true, mode: 0o700 });
    await mkdir(fakeHome, { recursive: true, mode: 0o700 });

    // Direct path resolution check
    expect(resolveClientConfigPath("claude", { workspace: true, cwd: repoRoot }).configPath).toBe(
      join(repoRoot, ".mcp.json"),
    );
    expect(resolveClientConfigPath("cursor", { workspace: true, cwd: repoRoot }).configPath).toBe(
      join(repoRoot, ".cursor", "mcp.json"),
    );
    expect(resolveClientConfigPath("vscode", { workspace: true, cwd: repoRoot }).configPath).toBe(
      join(repoRoot, ".vscode", "mcp.json"),
    );
    expect(resolveClientConfigPath("gemini", { workspace: true, cwd: repoRoot }).configPath).toBe(
      join(repoRoot, ".gemini", "settings.json"),
    );

    // Step 1: Run `init` subcommand to create .kumiro.json (first dry-run, then real)
    const dryIo = createCaptureIo();
    const dryCode = await runCli(
      [
        "init",
        "--cwd",
        repoRoot,
        "--org",
        ORG_ID,
        "--room",
        ROOM_ID,
        "--api-url",
        "https://api-staging.kumiro.dev",
        "--repo",
        "kumiro/platform",
        "--lease-paths",
        "packages/web/**,sdks/**",
        "--eval-suite",
        "suite_release_gate",
        "--dry-run",
      ],
      { io: dryIo.io },
    );
    expect(dryCode).toBe(0);
    expect(dryIo.out.join("\n")).toContain("[DRY-RUN]");
    await expect(lstat(join(repoRoot, ".kumiro.json"))).rejects.toThrow();

    const initIo = createCaptureIo();
    const initCode = await runCli(
      [
        "init",
        "--cwd",
        repoRoot,
        "--org",
        ORG_ID,
        "--room",
        ROOM_ID,
        "--api-url",
        "https://api-staging.kumiro.dev",
        "--repo",
        "kumiro/platform",
        "--lease-paths",
        "packages/web/**,sdks/**",
        "--eval-suite",
        "suite_release_gate",
        "--json",
      ],
      { io: initIo.io },
    );
    expect(initCode).toBe(0);
    const initPayload = JSON.parse(initIo.out.join("\n")) as {
      ok: boolean;
      wrote: boolean;
      config: { room_id: string; api_url: string; default_lease_paths: string[] };
    };
    expect(initPayload.ok).toBe(true);
    expect(initPayload.wrote).toBe(true);
    expect(initPayload.config.default_lease_paths).toEqual(["packages/web/**", "sdks/**"]);

    // Step 2: Run install from nested directory with ZERO --room or --url flags
    const installIo = createCaptureIo();
    const installCode = await runCli(
      ["--client", "claude,cursor,vscode,gemini", "--cwd", nestedDir, "--home", fakeHome, "--json"],
      { io: installIo.io },
    );
    expect(installCode).toBe(0);
    expect(installIo.err).toEqual([]);

    const installPayload = JSON.parse(installIo.out.join("\n")) as {
      ok: boolean;
      workspace_mode: boolean;
      endpoint_url: string;
      results: Array<{ client: string; config_path: string }>;
    };
    expect(installPayload.workspace_mode).toBe(true);
    expect(installPayload.endpoint_url).toBe(
      `https://api-staging.kumiro.dev/mcp?room_id=${ROOM_ID}`,
    );

    const realRepoRoot = await realpath(repoRoot);
    const claudeFile = JSON.parse(await readFile(join(realRepoRoot, ".mcp.json"), "utf8"));
    expect(claudeFile.mcpServers.kumiro.url).toBe(
      `https://api-staging.kumiro.dev/mcp?room_id=${ROOM_ID}`,
    );

    const cursorFile = JSON.parse(
      await readFile(join(realRepoRoot, ".cursor", "mcp.json"), "utf8"),
    );
    expect(cursorFile.mcpServers.kumiro.url).toBe(
      `https://api-staging.kumiro.dev/mcp?room_id=${ROOM_ID}`,
    );

    const vscodeFile = JSON.parse(
      await readFile(join(realRepoRoot, ".vscode", "mcp.json"), "utf8"),
    );
    expect(vscodeFile.servers.kumiro.url).toBe(
      `https://api-staging.kumiro.dev/mcp?room_id=${ROOM_ID}`,
    );

    const geminiFile = JSON.parse(
      await readFile(join(realRepoRoot, ".gemini", "settings.json"), "utf8"),
    );
    expect(geminiFile.mcpServers.kumiro.httpUrl).toBe(
      `https://api-staging.kumiro.dev/mcp?room_id=${ROOM_ID}`,
    );

    // Step 3: Verify --global forces user home config path even when .kumiro.json exists
    const globalIo = createCaptureIo();
    const globalCode = await runCli(
      ["--client", "claude", "--global", "--cwd", nestedDir, "--home", fakeHome],
      { io: globalIo.io },
    );
    expect(globalCode).toBe(0);
    const homeClaude = JSON.parse(await readFile(join(fakeHome, ".claude.json"), "utf8"));
    expect(homeClaude.mcpServers.kumiro.url).toBe(
      `https://api-staging.kumiro.dev/mcp?room_id=${ROOM_ID}`,
    );

    // Step 4: Verify git secret guard blocks writing static Bearer token to .mcp.json without .gitignore
    await expect(
      connectClients({
        clients: ["claude"],
        workspace: true,
        workspaceRoot: repoRoot,
        token: "pat_unignored_workspace_secret",
      }),
    ).rejects.toThrow(/\.gitignore|--allow-workspace-secret/);
  });

  it("[R2-MED-6] stops non-git discovery strictly at startDir unless explicit stopAtDir is provided", async () => {
    const parentDir = join(sandboxDir, "non-git-parent");
    const nestedDir = join(parentDir, "sub", "deep");
    await mkdir(nestedDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(parentDir, ".kumiro.json"),
      JSON.stringify({ org_id: ORG_ID, room_id: ROOM_ID, api_url: "https://parent.kumiro.dev" }),
      "utf8",
    );

    // Without .git or explicit stopAtDir, discovery must NOT ascend past startDir
    expect(await discoverWorkspaceKumiroConfig(nestedDir)).toBeNull();

    // Direct .kumiro.json in startDir itself is still discovered
    const direct = await discoverWorkspaceKumiroConfig(parentDir);
    expect(direct?.config.api_url).toBe("https://parent.kumiro.dev");

    // Explicit stopAtDir permits bounded upward search up to stopAtDir
    const bounded = await discoverWorkspaceKumiroConfig(nestedDir, { stopAtDir: parentDir });
    expect(bounded?.config.api_url).toBe("https://parent.kumiro.dev");

    // Trailing control chars in api_url must be rejected
    expect(() => parseWorkspaceKumiroConfig({ api_url: "https://api.kumiro.dev\n" })).toThrow(
      ConnectValidationError,
    );
  });

  it("[R2-MED-7] enforces .gitignore secret guard in git subdirectories, --config paths, and rejects symlinked .git/.gitignore", async () => {
    const repoRoot = join(sandboxDir, "monorepo");
    const subAppDir = join(repoRoot, "packages", "web");
    await mkdir(join(repoRoot, ".git"), { recursive: true, mode: 0o700 });
    await mkdir(subAppDir, { recursive: true, mode: 0o700 });

    // 1. Subdirectory workspace write without .gitignore coverage -> blocked
    await expect(
      connectClients({
        clients: ["claude"],
        workspace: true,
        cwd: subAppDir,
        token: "pat_subdir_secret_1",
      }),
    ).rejects.toBeInstanceOf(ConnectSecurityError);

    // 2. Subdirectory vscode write without .gitignore coverage -> blocked
    await expect(
      connectClients({
        clients: ["vscode"],
        cwd: subAppDir,
        token: "pat_subdir_secret_2",
      }),
    ).rejects.toBeInstanceOf(ConnectSecurityError);

    // 3. Explicit --config path inside a git subdirectory (without --workspace) -> blocked BEFORE join-code handshake
    let joinCodeFetchCalled = false;
    const explicitConfigPath = join(subAppDir, "custom-claude.json");
    await expect(
      connectClients({
        clients: ["claude"],
        configPath: explicitConfigPath,
        joinCode: "j".repeat(32),
        fetcher: async () => {
          joinCodeFetchCalled = true;
          return Response.json({ bearer: "b".repeat(64) });
        },
      }),
    ).rejects.toBeInstanceOf(ConnectSecurityError);
    expect(joinCodeFetchCalled).toBe(false);

    // 4. Root-anchored `/.mcp.json` does NOT ignore `packages/web/.mcp.json`
    await writeFile(join(repoRoot, ".gitignore"), "/.mcp.json\n", "utf8");
    await expect(
      connectClients({
        clients: ["claude"],
        workspace: true,
        cwd: subAppDir,
        token: "pat_subdir_secret_3",
      }),
    ).rejects.toBeInstanceOf(ConnectSecurityError);

    // 5. Covering the exact relative path in root .gitignore permits the explicit --config write
    await writeFile(
      join(repoRoot, ".gitignore"),
      "/.mcp.json\npackages/web/custom-claude.json\n",
      "utf8",
    );
    const allowedExplicit = await connectClients({
      clients: ["claude"],
      configPath: explicitConfigPath,
      token: "pat_subdir_allowed_4",
    });
    expect(allowedExplicit.results[0]?.wrote).toBe(true);

    // 6. Nested subdirectory .gitignore covering `.mcp.json` permits subdirectory workspace write
    await writeFile(join(subAppDir, ".gitignore"), ".mcp.json\n", "utf8");
    const allowedSubdir = await connectClients({
      clients: ["claude"],
      workspace: true,
      cwd: subAppDir,
      token: "pat_subdir_allowed_5",
    });
    expect(allowedSubdir.results[0]?.wrote).toBe(true);

    // 7. Symlinked .gitignore is rejected
    const fakeIgnoreTarget = join(sandboxDir, "external.gitignore");
    await writeFile(fakeIgnoreTarget, "*\n", "utf8");
    await rm(join(subAppDir, ".gitignore"));
    await symlink(fakeIgnoreTarget, join(subAppDir, ".gitignore"));
    await expect(
      connectClients({
        clients: ["claude"],
        workspace: true,
        cwd: subAppDir,
        token: "pat_symlink_gi_6",
      }),
    ).rejects.toThrow(/symlinked \.gitignore/i);

    // 8. Symlinked .git boundary is rejected
    const symGitRepo = join(sandboxDir, "sym-git-repo");
    const realGitDir = join(sandboxDir, "real-git-dir");
    const symGitSub = join(symGitRepo, "nested");
    await mkdir(realGitDir, { recursive: true, mode: 0o700 });
    await mkdir(symGitSub, { recursive: true, mode: 0o700 });
    await symlink(realGitDir, join(symGitRepo, ".git"));
    await expect(
      connectClients({
        clients: ["claude"],
        configPath: join(symGitSub, "mcp.json"),
        token: "pat_symlink_git_7",
      }),
    ).rejects.toThrow(/symlinked \.git/i);
  });
});
