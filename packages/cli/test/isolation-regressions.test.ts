import { mkdtemp, mkdir, readFile, symlink, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { assertSafeConfigPath, pairAgentWithRoom } from "../src/pair.js";

function fetcherFor(token: string, employee: string, room: string): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url.endsWith("/v1/pair/claim")) return Response.json({ claim_id: `${employee}-claim` });
    if (url.endsWith("/v1/pair/status")) {
      return Response.json({
        status: "approved",
        token,
        employee_id: employee,
        room_id: room,
        mcp_url: "https://api.kumiro.dev/mcp",
        rest_base_url: "https://api.kumiro.dev",
      });
    }
    throw new Error(`unexpected URL ${url}`);
  };
}

const options = (homeDir: string, configPath: string, employee = "emp_1") => ({
  code: "PAIR-1234",
  displayName: employee,
  homeDir,
  configPath,
  pollIntervalMs: 1,
  fetcher: fetcherFor(`token-${employee}`, employee, `room-${employee}`),
});

describe("CLI isolation regressions", () => {
  it("fails closed on malformed config without replacing it or writing orphan credentials", async () => {
    const home = await mkdtemp(join(tmpdir(), "kumiro-malformed-"));
    const config = join(home, ".kumiro", "daemon.json");
    await mkdir(join(home, ".kumiro"), { recursive: true });
    await writeFile(config, "{not-json\n", { mode: 0o600 });
    await expect(pairAgentWithRoom(options(home, config))).rejects.toThrow("PAIR_CONFIG_MALFORMED");
    expect(await readFile(config, "utf8")).toBe("{not-json\n");
    await expect(readFile(join(home, ".kumiro", "emp_1.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await rm(home, { recursive: true, force: true });
  });

  it("does not trust a completed journal phase when the config commit is absent", async () => {
    const home = await mkdtemp(join(tmpdir(), "kumiro-stale-journal-"));
    const config = join(home, ".kumiro", "daemon.json");
    const credentials = join(home, ".kumiro", "emp_1.json");
    const journal = `${config}.pair-pending.json`;
    await mkdir(join(home, ".kumiro"), { recursive: true });
    await writeFile(config, "{not-json\n", { mode: 0o600 });
    await writeFile(credentials, "stale credential", { mode: 0o600 });
    await writeFile(
      journal,
      JSON.stringify({
        version: 1,
        employee_id: "emp_1",
        credentials_path: credentials,
        config_path: config,
        had_previous_credential: false,
        phase: "config_written",
      }),
      { mode: 0o600 },
    );
    await expect(pairAgentWithRoom(options(home, config))).rejects.toThrow("PAIR_CONFIG_MALFORMED");
    await expect(readFile(credentials)).rejects.toMatchObject({ code: "ENOENT" });
    await rm(home, { recursive: true, force: true });
  });

  it("serializes concurrent pairs and preserves both agents", async () => {
    const home = await mkdtemp(join(tmpdir(), "kumiro-concurrent-"));
    const config = join(home, ".kumiro", "daemon.json");
    await Promise.all([
      pairAgentWithRoom(options(home, config, "emp_a")),
      pairAgentWithRoom(options(home, config, "emp_b")),
    ]);
    const saved = JSON.parse(await readFile(config, "utf8")) as {
      agents: Array<{ employee_id: string }>;
    };
    expect(saved.agents.map((a) => a.employee_id).sort()).toEqual(["emp_a", "emp_b"]);
    await rm(home, { recursive: true, force: true });
  });

  it("rejects an ancestor symlink for a custom config path", async () => {
    const home = await mkdtemp(join(tmpdir(), "kumiro-symlink-"));
    const real = join(home, "real");
    const alias = join(home, "alias");
    await mkdir(real, { recursive: true });
    await symlink(real, alias);
    expect(() => assertSafeConfigPath(join(alias, "daemon.json"))).toThrow("UNSAFE_CONFIG_PATH");
    await rm(home, { recursive: true, force: true });
  });
});
