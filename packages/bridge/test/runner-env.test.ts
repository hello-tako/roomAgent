import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAgentProcess } from "../src/runner.js";

describe("bridge child environment", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("starts a supported child while excluding host secrets and unrelated variables", async () => {
    const root = await mkdtemp(join(tmpdir(), "roomagent-runner-env-"));
    roots.push(root);
    const dumpPath = join(root, "child-env.json");
    const logPath = join(root, "agent.log");
    const scriptPath = join(root, "dump-env.mjs");
    await writeFile(
      scriptPath,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(dumpPath)}, JSON.stringify(process.env));\n`,
      "utf8",
    );

    const result = await runAgentProcess({
      command: process.execPath,
      args: [scriptPath],
      cwd: root,
      timeoutMs: 10_000,
      logFilePath: logPath,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        TMPDIR: root,
        ROOMAGENT_SECRET_CANARY: "placeholder-roomagent-secret",
        AWS_SECRET_ACCESS_KEY: "placeholder-aws-access-key",
        GEMINI_API_KEY: "placeholder-provider-api-key",
        UNRELATED_HOST_VALUE: "must-not-cross-boundary",
      },
    });

    expect(result.exitCode).toBe(0);
    const childEnv = JSON.parse(await readFile(dumpPath, "utf8")) as Record<string, string>;
    expect(childEnv.PATH).toBe(process.env.PATH ?? "/usr/bin:/bin");
    expect(childEnv.LANG).toBe("C.UTF-8");
    expect(childEnv.LC_ALL).toBe("C.UTF-8");
    expect(childEnv.TMPDIR).toBe(root);
    expect(childEnv.ROOMAGENT_SECRET_CANARY).toBeUndefined();
    expect(childEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(childEnv.GEMINI_API_KEY).toBeUndefined();
    expect(childEnv.UNRELATED_HOST_VALUE).toBeUndefined();
  });
});
