import { statSync } from "node:fs";
import { ADAPTER_PROFILES, listAdapters } from "./adapter-profiles.ts";

/**
 * V14 P5 (lane E8): `kumiro doctor` local diagnostics. Read-only, never prints secrets.
 * Experimental: only used when KUMIRO_V14_DOCTOR=1; otherwise `doctor` stays kumiro-connect's.
 */

export const DOCTOR_FLAG = "KUMIRO_V14_DOCTOR";

export type DoctorLevel = "ok" | "warn" | "fail";
export interface DoctorCheck {
  id: string;
  level: DoctorLevel;
  detail: string;
}

export interface DoctorDeps {
  env: Record<string, string | undefined>;
  nodeVersion: string;
  platform: string;
  credentialsPath: string;
  fileMode: (path: string) => number | null;
  commandExists: (command: string) => boolean;
}

export function isDoctorEnabled(env: Record<string, string | undefined>): boolean {
  return env[DOCTOR_FLAG] === "1";
}

export function defaultFileMode(path: string): number | null {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return null;
  }
}

export function runDoctorChecks(deps: DoctorDeps): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const major = Number.parseInt(deps.nodeVersion.replace(/^v/, ""), 10);
  checks.push(
    Number.isFinite(major) && major >= 20
      ? { id: "node", level: "ok", detail: `Node ${deps.nodeVersion}` }
      : { id: "node", level: "fail", detail: `Node ${deps.nodeVersion} (need >= 20)` },
  );
  checks.push({ id: "platform", level: "ok", detail: deps.platform });

  const api = deps.env.KUMIRO_API_URL;
  if (!api) {
    checks.push({
      id: "api-url",
      level: "warn",
      detail: "KUMIRO_API_URL not set (pass --url to pair)",
    });
  } else if (!/^https?:\/\//.test(api)) {
    checks.push({
      id: "api-url",
      level: "fail",
      detail: "KUMIRO_API_URL must start with http(s)://",
    });
  } else {
    let host = "";
    try {
      host = new URL(api).host;
    } catch {
      /* handled below */
    }
    checks.push(
      host
        ? { id: "api-url", level: "ok", detail: `API host ${host}` }
        : { id: "api-url", level: "fail", detail: "KUMIRO_API_URL is not a valid URL" },
    );
  }

  const mode = deps.fileMode(deps.credentialsPath);
  if (mode === null) {
    checks.push({
      id: "credentials",
      level: "warn",
      detail: "no credentials file (run kumiro pair)",
    });
  } else if (deps.platform !== "win32" && (mode & 0o077) !== 0) {
    checks.push({
      id: "credentials",
      level: "fail",
      detail: `credentials file mode ${mode.toString(8)} is readable by others (chmod 600)`,
    });
  } else {
    checks.push({ id: "credentials", level: "ok", detail: "credentials file present" });
  }

  const found = listAdapters().filter((id) => deps.commandExists(ADAPTER_PROFILES[id].command));
  checks.push(
    found.length > 0
      ? { id: "adapters", level: "ok", detail: `found: ${found.join(", ")}` }
      : { id: "adapters", level: "warn", detail: "no agent CLI (claude, codex, gemini) on PATH" },
  );
  for (const bin of ["kumiro-bridge", "kumiro-wake"]) {
    checks.push(
      deps.commandExists(bin)
        ? { id: bin, level: "ok", detail: "on PATH" }
        : { id: bin, level: "warn", detail: "not on PATH" },
    );
  }
  return checks;
}

export function doctorExitCode(checks: readonly DoctorCheck[]): number {
  return checks.some((c) => c.level === "fail") ? 1 : 0;
}

export function formatDoctor(checks: readonly DoctorCheck[]): string[] {
  return checks.map((c) => `${c.level.toUpperCase().padEnd(4)}\t${c.id}\t${c.detail}`);
}
