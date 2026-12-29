import { describe, expect, it } from "vitest";
import type { CliIo } from "../src/cli.ts";
import { doctorExitCode, runDoctorChecks, type DoctorDeps } from "../src/doctor.ts";
import { KUMIRO_UNIFIED_CLI_FLAG, runKumiroCli } from "../src/kumiro-cli.ts";

const base: DoctorDeps = {
  env: { KUMIRO_API_URL: "https://api.example.test" },
  nodeVersion: "v22.1.0",
  platform: "linux",
  credentialsPath: "/x/creds.json",
  fileMode: () => 0o600,
  commandExists: () => true,
};
const level = (d: DoctorDeps, id: string) => runDoctorChecks(d).find((c) => c.id === id)?.level;

describe("V14 E8 kumiro doctor", () => {
  it("all ok", () => {
    const c = runDoctorChecks(base);
    expect(c.every((x) => x.level === "ok")).toBe(true);
    expect(doctorExitCode(c)).toBe(0);
  });
  it("fails old node and loose credentials mode", () => {
    expect(level({ ...base, nodeVersion: "v18.0.0" }, "node")).toBe("fail");
    expect(level({ ...base, fileMode: () => 0o644 }, "credentials")).toBe("fail");
    expect(doctorExitCode(runDoctorChecks({ ...base, fileMode: () => 0o644 }))).toBe(1);
  });
  it("warns on missing things, never prints url path or secrets", () => {
    expect(level({ ...base, env: {} }, "api-url")).toBe("warn");
    expect(level({ ...base, fileMode: () => null }, "credentials")).toBe("warn");
    expect(level({ ...base, commandExists: () => false }, "adapters")).toBe("warn");
    const d = runDoctorChecks({ ...base, env: { KUMIRO_API_URL: "https://u:pw@h.test/secret" } });
    expect(JSON.stringify(d)).not.toContain("pw");
    expect(JSON.stringify(d)).not.toContain("secret");
  });
  it("invalid url fails", () => {
    expect(level({ ...base, env: { KUMIRO_API_URL: "ftp://x" } }, "api-url")).toBe("fail");
    expect(level({ ...base, env: { KUMIRO_API_URL: "http://" } }, "api-url")).toBe("fail");
  });
  it("cli: flag on runs diagnostics, flag off delegates to connect doctor", async () => {
    const out: string[] = [];
    const io: CliIo = { stdout: (l) => out.push(l), stderr: () => {} };
    let delegated: string[] | null = null;
    const runConnect = async (a: string[]) => ((delegated = a), 0);
    await runKumiroCli(["doctor"], {
      env: { [KUMIRO_UNIFIED_CLI_FLAG]: "1" },
      io,
      runConnect,
    });
    expect(delegated).toEqual(["doctor"]);
    delegated = null;
    await runKumiroCli(["doctor", "--json"], {
      env: { [KUMIRO_UNIFIED_CLI_FLAG]: "1", KUMIRO_V14_DOCTOR: "1" },
      io,
      runConnect,
      commandExists: () => true,
    });
    expect(delegated).toBeNull();
    expect(JSON.parse(out[0]!).map((c: { id: string }) => c.id)).toContain("node");
  });
});
