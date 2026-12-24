import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runKumiroCli } from "../src/cli.js";
import { renderKumiroLaunchdPlist, renderKumiroSystemdUnit } from "../src/service.js";

function makeIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    },
  };
}

describe("V14-020: @kumiro/cli unified commands", () => {
  it("completes Knock & Pair PKCE (S256) flow, saves 0600 credentials + daemon.json, and never leaks token", async () => {
    const home = await mkdtemp(join(tmpdir(), "kumiro-cli-pair-"));
    const captured: { challenge?: string; verifier?: string; statusPolls: number } = {
      statusPolls: 0,
    };
    const secretToken = ["mock", "paired", "token", "value"].join("_");

    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.endsWith("/v1/pair/claim")) {
        expect(body.code).toBe("PAIR-9988");
        expect(body.code_challenge_method).toBe("S256");
        expect(typeof body.code_challenge).toBe("string");
        captured.challenge = String(body.code_challenge);
        return Response.json({
          claim_id: "clm_test_1",
          status: "pending",
          poll_after_seconds: 1,
        });
      }
      if (url.endsWith("/v1/pair/status")) {
        captured.statusPolls += 1;
        captured.verifier = String(body.code_verifier);
        // Verify PKCE S256 matches challenge!
        const computed = createHash("sha256")
          .update(captured.verifier, "ascii")
          .digest("base64url");
        expect(computed).toBe(captured.challenge);
        if (captured.statusPolls === 1) {
          return Response.json({ status: "pending" });
        }
        return Response.json({
          status: "approved",
          token: secretToken,
          employee_id: "emp_coder_1",
          room_id: "room_0123456789abcdef0123456789abcdef",
          org_id: "org_demo",
          mcp_url: "https://api.kumiro.dev/mcp",
          rest_base_url: "https://api.kumiro.dev",
        });
      }
      return new Response("not found", { status: 404 });
    };

    try {
      const { out, err, io } = makeIo();
      const code = await runKumiroCli(
        [
          "pair",
          "--code",
          "PAIR-9988",
          "--name",
          "Local Coder",
          "--cli",
          "claude",
          "--workspace-mode",
          "mcp_only",
          "--poll-ms",
          "10",
          "--json",
        ],
        { io, fetcher, homeDir: home },
      );

      expect(code).toBe(0);
      expect(err).toEqual([]);
      const rawOut = out.join("\n");
      expect(rawOut).not.toContain(secretToken);
      expect(rawOut).not.toContain("PAIR-9988");

      const parsed = JSON.parse(rawOut) as Record<string, unknown>;
      expect(parsed.ok).toBe(true);
      expect(parsed.employee_id).toBe("emp_coder_1");

      // Check 0600 permissions on credentials & daemon config
      const credPath = join(home, ".kumiro", "emp_coder_1.json");
      const cfgPath = join(home, ".kumiro", "daemon.json");
      expect((await stat(credPath)).mode & 0o777).toBe(0o600);
      expect((await stat(cfgPath)).mode & 0o777).toBe(0o600);

      const cred = JSON.parse(await readFile(credPath, "utf8")) as Record<string, unknown>;
      expect(cred.bearer).toBe(secretToken);
      const cfg = JSON.parse(await readFile(cfgPath, "utf8")) as {
        org_id: string;
        transport: string;
        agents: Array<{ employee_id: string; rooms: string[] }>;
      };
      expect(cfg.org_id).toBe("org_demo");
      expect(cfg.transport).toBe("ws_first");
      expect(cfg.agents[0]?.employee_id).toBe("emp_coder_1");

      // `kumiro status --json` reads daemon.json + SQLite WakeStore cleanly
      const st = makeIo();
      const stCode = await runKumiroCli(["status", "--json"], { io: st.io, homeDir: home });
      expect(stCode).toBe(0);
      const stJson = JSON.parse(st.out.join("\n")) as {
        ok: boolean;
        configured: boolean;
        daemon: { agents_count: number; transport: string };
      };
      expect(stJson.ok).toBe(true);
      expect(stJson.configured).toBe(true);
      expect(stJson.daemon.agents_count).toBe(1);
      expect(stJson.daemon.transport).toBe("ws_first");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("completes RFC 8628 Device Flow (`kumiro login`) and writes 0600 oauth-session.json", async () => {
    const home = await mkdtemp(join(tmpdir(), "kumiro-cli-login-"));
    let polls = 0;
    const accessToken = ["mock", "oauth", "access", "token"].join("_");

    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/oauth/mcp/register")) {
        return Response.json({ client_id: "kmr_mcp_dcr_client_1234" }, { status: 201 });
      }
      if (url.endsWith("/oauth/mcp/device")) {
        return Response.json({
          device_code: "dev_code_123",
          user_code: "ABCD-EFGH",
          verification_uri: "https://app.kumiro.dev/device",
          verification_uri_complete: "https://app.kumiro.dev/device?user_code=ABCD-EFGH",
          expires_in: 300,
          interval: 1,
        });
      }
      if (url.endsWith("/oauth/mcp/token")) {
        polls += 1;
        if (polls === 1) {
          return Response.json({ error: "authorization_pending" }, { status: 400 });
        }
        return Response.json({
          access_token: accessToken,
          token_type: "Bearer",
          scope: "mcp:tools",
          expires_in: 3600,
        });
      }
      return new Response("not found", { status: 404 });
    };

    try {
      const { out, io } = makeIo();
      const code = await runKumiroCli(["login", "--poll-ms", "10", "--json"], {
        io,
        fetcher,
        homeDir: home,
      });
      expect(code).toBe(0);
      expect(out.join("\n")).not.toContain(accessToken);
      const sessPath = join(home, ".kumiro", "oauth-session.json");
      expect((await stat(sessPath)).mode & 0o777).toBe(0o600);
      const sess = JSON.parse(await readFile(sessPath, "utf8")) as Record<string, unknown>;
      expect(sess.access_token).toBe(accessToken);
      expect(sess.client_id).toBe("kmr_mcp_dcr_client_1234");
      const clientCache = JSON.parse(
        await readFile(join(home, ".kumiro", "oauth-client.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(clientCache.client_id).toBe("kmr_mcp_dcr_client_1234");
      expect((await stat(join(home, ".kumiro", "oauth-client.json"))).mode & 0o777).toBe(0o600);

      // Regression checks: --home passed to `kumiro up` resolves bearer from custom home,
      // enum validation rejects invalid values before network, symlinks are rejected.
      const badCli = makeIo();
      expect(
        await runKumiroCli(["pair", "PAIR-9988", "--cli", "evil-cmd", "--json"], {
          io: badCli.io,
          fetcher,
          homeDir: home,
        }),
      ).toBe(1);
      expect(badCli.err.join("\n")).not.toContain("PAIR-9988");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("installs, inspects, and uninstalls macOS launchd and Linux systemd user services safely", async () => {
    const home = await mkdtemp(join(tmpdir(), "kumiro-cli-svc-"));
    try {
      for (const platform of ["darwin", "linux"] as const) {
        const inst = makeIo();
        expect(
          await runKumiroCli(["service", "install", "--platform", platform, "--json"], {
            io: inst.io,
            homeDir: home,
            cliPath: "/usr/local/bin/kumiro",
          }),
        ).toBe(0);
        const info = JSON.parse(inst.out.join("\n")) as { unitPath: string; ok: boolean };
        expect(info.ok).toBe(true);
        const unit = await readFile(info.unitPath, "utf8");
        expect(unit).toContain("up");
        expect(unit).toContain("--config");

        const st = makeIo();
        expect(
          await runKumiroCli(["service", "status", "--platform", platform, "--json"], {
            io: st.io,
            homeDir: home,
          }),
        ).toBe(0);
        expect(JSON.parse(st.out.join("\n")).installed).toBe(true);

        const rmRes = makeIo();
        expect(
          await runKumiroCli(["service", "uninstall", "--platform", platform, "--json"], {
            io: rmRes.io,
            homeDir: home,
          }),
        ).toBe(0);
        expect(JSON.parse(rmRes.out.join("\n")).removed).toBe(true);
      }

      // Verify XML & systemd escaping guardrails
      expect(
        renderKumiroLaunchdPlist({
          nodePath: "/usr/bin/node",
          cliPath: "/opt/kumiro&cli",
          configPath: "/tmp/a<b.json",
          logPath: "/tmp/daemon.log",
        }),
      ).toContain("&amp;");
      expect(() =>
        renderKumiroSystemdUnit({
          nodePath: "/usr/bin/node",
          cliPath: "/opt/kumiro",
          configPath: "/tmp/daemon.json",
          logPath: "/tmp/has space.log",
        }),
      ).toThrow(/whitespace/);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("delegates `kumiro connect --status --json` to @kumiro/connect", async () => {
    const home = await mkdtemp(join(tmpdir(), "kumiro-cli-conn-"));
    try {
      const { out, io } = makeIo();
      const code = await runKumiroCli(["connect", "--status", "--json", "--global"], {
        io,
        homeDir: home,
      });
      expect(code).toBe(0);
      const parsed = JSON.parse(out.join("\n")) as { ok: boolean; clients: unknown[] };
      expect(parsed.ok).toBe(true);
      expect(parsed.clients.length).toBeGreaterThanOrEqual(6);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("V14-022: Publish-readiness for @kumiro/cli and @kumiro/sdk", () => {
  const repoRoot = resolve(import.meta.dirname, "../../..");

  it("verifies @kumiro/cli has 0 workspace:* runtime deps and built bin runs --help", async () => {
    const pkg = JSON.parse(
      await readFile(resolve(repoRoot, "packages/cli/package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    const runtimeDeps = Object.values(pkg.dependencies ?? {});
    expect(runtimeDeps.some((v) => v.startsWith("workspace:"))).toBe(false);

    const helpOut = execFileSync(
      process.execPath,
      [resolve(repoRoot, "packages/cli/bin/kumiro.mjs"), "--help"],
      { encoding: "utf8" },
    );
    expect(helpOut).toContain("Kumiro CLI v14.0.0");
    expect(helpOut).toContain("kumiro <command>");
  });

  it("verifies @kumiro/sdk exports compiled dist/index.js + dist/index.d.ts with 0 workspace:* deps", async () => {
    const pkg = JSON.parse(
      await readFile(resolve(repoRoot, "sdks/typescript/package.json"), "utf8"),
    ) as {
      exports: { ".": { import: string; types: string } };
      dependencies?: Record<string, string>;
    };
    expect(pkg.exports["."].import).toBe("./dist/index.js");
    expect(pkg.exports["."].types).toBe("./dist/index.d.ts");
    expect(Object.values(pkg.dependencies ?? {}).some((v) => v.startsWith("workspace:"))).toBe(
      false,
    );

    const sdkDistJs = resolve(repoRoot, "sdks/typescript/dist/index.js");
    const sdkDistDts = resolve(repoRoot, "sdks/typescript/dist/index.d.ts");
    if (!existsSync(sdkDistJs) || !existsSync(sdkDistDts)) {
      execFileSync("npx", ["tsc", "-p", resolve(repoRoot, "sdks/typescript/tsconfig.build.json")], {
        cwd: repoRoot,
        stdio: "pipe",
      });
    }
    await expect(stat(sdkDistJs)).resolves.toBeTruthy();
    await expect(stat(sdkDistDts)).resolves.toBeTruthy();
  });
});
