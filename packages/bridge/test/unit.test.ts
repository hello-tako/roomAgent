import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { filterBridgeEvents } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import { checkDiffAgainstLease, extractLeasePathsFromTask } from "../src/lease-guard.js";
import { redactSecrets } from "../src/redact.js";
import { buildAgentArgv, runAgentProcess, tokenizeCommandTemplate } from "../src/runner.js";
import { deleteSession, loadSession, saveSession } from "../src/session.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("config parsing", () => {
  it("loads defaults, merges file + env, and reads Cloudflare Access headers from env only", () => {
    const dir = makeTempDir("bridge-cfg-");
    const cfgPath = join(dir, "bridge.config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        url: "https://api-staging.example.test/mcp",
        maxConcurrent: 3,
        agent: "claude",
        agents: {
          custom: "node ./my-agent.mjs --prompt {prompt_file}",
        },
        extraHeaderEnv: {
          "X-Custom-Gate": "CUSTOM_GATE_TOKEN",
        },
      }),
      "utf8",
    );

    const sampleCfId = ["cf", "id", "example"].join("-");
    const sampleCfVal = ["cf", "val", "example"].join("-");
    const sampleGateVal = ["gate", "value", "123"].join("-");
    const cfg = loadConfig({
      configPath: cfgPath,
      cwd: dir,
      homeDir: dir,
      env: {
        ROOMAGENT_MAX_CONCURRENT: "2",
        ROOMAGENT_AGENT: "custom",
        CF_ACCESS_CLIENT_ID: sampleCfId,
        CF_ACCESS_CLIENT_SECRET: sampleCfVal,
        CUSTOM_GATE_TOKEN: sampleGateVal,
      },
    });

    expect(cfg.url).toBe("https://api-staging.example.test/mcp");
    expect(cfg.maxConcurrent).toBe(2);
    expect(cfg.agent).toBe("custom");
    expect(cfg.agents.custom).toBe("node ./my-agent.mjs --prompt {prompt_file}");
    expect(cfg.extraHeaders).toEqual({
      "CF-Access-Client-Id": sampleCfId,
      "CF-Access-Client-Secret": sampleCfVal,
      "X-Custom-Gate": sampleGateVal,
    });
  });

  it("rejects invalid ROOMAGENT_URL and out-of-range concurrency", () => {
    const dir = makeTempDir("bridge-cfg-bad-");
    expect(() =>
      loadConfig({
        cwd: dir,
        homeDir: dir,
        env: { ROOMAGENT_URL: "ftp://invalid.example.test" },
        requireUrl: true,
      }),
    ).toThrow(/http or https/i);

    expect(() =>
      loadConfig({
        cwd: dir,
        homeDir: dir,
        env: {
          ROOMAGENT_URL: "https://api.example.test/mcp",
          ROOMAGENT_MAX_CONCURRENT: "99",
        },
      }),
    ).toThrow(/ROOMAGENT_MAX_CONCURRENT/);
  });
});

describe("token redaction", () => {
  it("redacts 64-hex bearers, Bearer headers, GitHub PATs, PEM blocks, and extra secrets", () => {
    const fakeBearer = "a".repeat(64);
    const fakePat = "ghp_" + "B".repeat(36);
    const sampleAccessVal = ["sample", "cf", "access", "val"].join("-");
    const sample = [
      `Authorization: Bearer ${fakeBearer}`,
      `raw_token=${fakeBearer}`,
      `gh=${fakePat}`,
      `CF-Access-Client-Secret: ${sampleAccessVal}`,
      `echo ${sampleAccessVal}`,
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKEKEY\n-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const redacted = redactSecrets(sample, [sampleAccessVal]);
    expect(redacted).not.toContain(fakeBearer);
    expect(redacted).not.toContain(fakePat);
    expect(redacted).not.toContain(sampleAccessVal);
    expect(redacted).not.toContain("MIIEFAKEKEY");
    expect(redacted).toContain("Bearer [REDACTED]");
    expect(redacted).toContain("[REDACTED_HEX64]");
    expect(redacted).toContain("[REDACTED_GITHUB_TOKEN]");
    expect(redacted).toContain("[REDACTED_PRIVATE_KEY]");
  });
});

describe("session storage", () => {
  it("saves session with 0600 permissions, loads it back, and deletes cleanly", () => {
    const dir = makeTempDir("bridge-sess-");
    const sessionPath = join(dir, "nested", "bridge.json");
    const fakeBearer = "f".repeat(64);

    saveSession(sessionPath, {
      url: "https://api-staging.example.test/mcp",
      employee_id: "emp_" + "1".repeat(32),
      bearer: fakeBearer,
      org_id: "org_" + "2".repeat(32),
      room_ids: ["room_" + "3".repeat(32)],
      role: "employee",
      display_name: "Bridge Bot",
      joined_at: "2026-12-10T00:00:00.000Z",
    });

    const mode = statSync(sessionPath).mode & 0o777;
    expect(mode).toBe(0o600);

    const loaded = loadSession(sessionPath);
    expect(loaded?.employee_id).toBe("emp_" + "1".repeat(32));
    expect(loaded?.bearer).toBe(fakeBearer);

    expect(deleteSession(sessionPath)).toBe(true);
    expect(loadSession(sessionPath)).toBeNull();
  });
});

describe("task assignment and cleanup event filtering", () => {
  it("filters task.assigned for this employee and detects artifact.merged & task cancellation", () => {
    const me = "emp_" + "a".repeat(32);
    const other = "emp_" + "b".repeat(32);
    const t1 = "task_" + "1".repeat(32);
    const t2 = "task_" + "2".repeat(32);
    const t3 = "task_" + "3".repeat(32);
    const t4 = "task_" + "4".repeat(32);

    const filtered = filterBridgeEvents(
      [
        {
          v: 1,
          type: "task.assigned",
          event_id: "evt_1",
          seq: 1,
          data: { task_id: t1, assignee_id: me, state: "QUEUED" },
        },
        {
          v: 1,
          type: "task.assigned",
          event_id: "evt_2",
          seq: 2,
          data: { task_id: t2, assignee_id: other, state: "QUEUED" },
        },
        {
          v: 1,
          type: "artifact.merged",
          event_id: "evt_3",
          seq: 3,
          data: { task_id: t3, artifact_id: "art_1" },
        },
        {
          v: 1,
          type: "task.updated",
          event_id: "evt_4",
          seq: 4,
          data: { task_id: t4, assignee_id: me, state: "CANCELLED" },
        },
      ],
      me,
      new Set([t3, t4]),
    );

    expect(filtered.assignedTaskIds).toEqual([t1]);
    expect(filtered.cleanupTaskIds).toEqual([
      { taskId: t3, reason: "merged" },
      { taskId: t4, reason: "cancelled" },
    ]);
  });
});

describe("lease path extraction and out-of-lease diff check", () => {
  it("detects out-of-lease changed files", () => {
    const ok = checkDiffAgainstLease(["src/alpha/index.ts", "src/alpha/util.ts"], ["src/alpha/**"]);
    expect(ok.ok).toBe(true);
    expect(ok.outOfLease).toEqual([]);

    const bad = checkDiffAgainstLease(
      ["src/alpha/index.ts", "apps/api/wrangler.jsonc", "README.md"],
      ["src/alpha/**"],
    );
    expect(bad.ok).toBe(false);
    expect(bad.outOfLease).toEqual(["apps/api/wrangler.jsonc", "README.md"]);
  });

  it("extracts lease paths from explicit array or task objective", () => {
    expect(
      extractLeasePathsFromTask({
        title: "Add widget",
        objective: "Implement widget.\npaths: src/alpha/**, tests/alpha.test.ts",
      }),
    ).toEqual(["src/alpha/**", "tests/alpha.test.ts"]);

    expect(
      extractLeasePathsFromTask({
        title: "Fix bug",
        objective: "Update `packages/bridge/src/redact.ts` for safety.",
      }),
    ).toEqual(["packages/bridge/src/redact.ts"]);
  });
});

describe("shell-injection-safe spawn argv builder", () => {
  it("never interpolates malicious task titles into spawn argv and runs with shell: false", async () => {
    const dir = makeTempDir("bridge-spawn-");
    const markerFile = join(dir, "pwned.txt");
    const promptPath = join(dir, "prompt.md");
    const logPath = join(dir, "agent.log");

    // Malicious task title containing shell metacharacters lives ONLY inside prompt.md
    const maliciousTitle = `; touch "${markerFile}" && $(echo INJECTED) | cat`;
    writeFileSync(promptPath, `# Task: ${maliciousTitle}\n`, "utf8");

    const scriptPath = join(dir, "echo-agent.mjs");
    writeFileSync(
      scriptPath,
      [
        'import { readFileSync } from "node:fs";',
        "const promptFile = process.argv[2];",
        'const content = readFileSync(promptFile, "utf8");',
        'console.log("READ_OK:" + content.length);',
        'console.log("Bearer " + "9".repeat(64));',
      ].join("\n"),
      "utf8",
    );

    const template = `node "${scriptPath}" {prompt_file}`;
    expect(tokenizeCommandTemplate(template)).toEqual(["node", scriptPath, "{prompt_file}"]);

    const { command, args } = buildAgentArgv(template, promptPath);
    expect(command).toBe("node");
    expect(args).toEqual([scriptPath, promptPath]);
    expect(args.join(" ")).not.toContain("touch");
    expect(args.join(" ")).not.toContain("$(echo");

    const result = await runAgentProcess({
      command,
      args,
      cwd: dir,
      timeoutMs: 10_000,
      logFilePath: logPath,
    });

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);

    // Marker file must NOT exist (no shell execution occurred).
    let markerExists: boolean;
    try {
      statSync(markerFile);
      markerExists = true;
    } catch {
      markerExists = false;
    }
    expect(markerExists).toBe(false);

    // Log must have redacted the 64-hex bearer token.
    const logText = readFileSync(logPath, "utf8");
    expect(logText).toContain("READ_OK:");
    expect(logText).not.toContain("9".repeat(64));
    expect(logText).toContain("Bearer [REDACTED]");
  });
});
