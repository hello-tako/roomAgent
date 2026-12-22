import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { defaultDaemonConfigPath, defaultKumiroDir } from "./pair.js";

export type KumiroServicePlatform = "darwin" | "linux";

export interface KumiroServiceTemplateInput {
  label?: string;
  nodePath: string;
  cliPath: string;
  configPath: string;
  logPath: string;
  env?: Record<string, string>;
}

const xmlEsc = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const assertNoControlChars = (label: string, s: string) => {
  if (/[\r\n\0]/.test(s)) throw new Error(`${label} cannot contain control characters.`);
};

const LABEL_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function renderKumiroLaunchdPlist(i: KumiroServiceTemplateInput): string {
  const label = i.label ?? "dev.kumiro.cli";
  assertNoControlChars("label", label);
  if (!LABEL_RE.test(label)) throw new Error("Invalid Service Label.");
  assertNoControlChars("nodePath", i.nodePath);
  assertNoControlChars("cliPath", i.cliPath);
  assertNoControlChars("configPath", i.configPath);
  assertNoControlChars("logPath", i.logPath);
  const envs = Object.entries(i.env ?? {})
    .map(([k, v]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error("Invalid Environment name.");
      assertNoControlChars("Environment value", v);
      return `    <key>${xmlEsc(k)}</key><string>${xmlEsc(v)}</string>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xmlEsc(label)}</string>
  <key>ProgramArguments</key><array>
    <string>${xmlEsc(i.nodePath)}</string><string>${xmlEsc(i.cliPath)}</string><string>up</string><string>--config</string><string>${xmlEsc(i.configPath)}</string>
  </array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>${envs ? `\n  <key>EnvironmentVariables</key><dict>\n${envs}\n  </dict>` : ""}
  <key>StandardOutPath</key><string>${xmlEsc(i.logPath)}</string><key>StandardErrorPath</key><string>${xmlEsc(i.logPath)}</string>
</dict></plist>\n`;
}

const systemdLiteral = (s: string) => s.replaceAll("%", "%%");
const systemdQuote = (s: string) =>
  systemdLiteral(s).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
const systemdExecArg = (s: string) => systemdQuote(s).replaceAll("$", () => "$$");

export function renderKumiroSystemdUnit(i: KumiroServiceTemplateInput): string {
  assertNoControlChars("nodePath", i.nodePath);
  assertNoControlChars("cliPath", i.cliPath);
  assertNoControlChars("configPath", i.configPath);
  assertNoControlChars("logPath", i.logPath);
  if (/\s/.test(i.logPath)) {
    throw new Error(
      "Systemd logPath cannot contain whitespace (StandardOutput=append does not support quotes).",
    );
  }
  const envs = Object.entries(i.env ?? {})
    .map(([k, v]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error("Invalid Environment name.");
      assertNoControlChars("Environment value", v);
      return `\nEnvironment="${k}=${systemdQuote(v)}"`;
    })
    .join("");
  return `[Unit]
Description=Kumiro Autonomous Agent Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="${systemdExecArg(i.nodePath)}" "${systemdExecArg(i.cliPath)}" up --config "${systemdExecArg(i.configPath)}"
Restart=always
RestartSec=5
StandardOutput=append:${systemdLiteral(i.logPath)}
StandardError=append:${systemdLiteral(i.logPath)}${envs}

[Install]
WantedBy=default.target\n`;
}

const resolvePlatform = (p?: NodeJS.Platform): KumiroServicePlatform =>
  (p ?? process.platform) === "darwin" ? "darwin" : "linux";

export function kumiroServiceUnitPath(
  platform: KumiroServicePlatform,
  home: string = homedir(),
): string {
  return platform === "darwin"
    ? resolve(home, "Library", "LaunchAgents", "dev.kumiro.cli.plist")
    : resolve(home, ".config", "systemd", "user", "kumiro.service");
}

export interface InstallKumiroServiceOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  configPath?: string;
  nodePath?: string;
  cliPath: string;
  logPath?: string;
  execute?: boolean;
}

export function installKumiroService(opts: InstallKumiroServiceOptions) {
  const plat = resolvePlatform(opts.platform);
  const home = opts.homeDir ?? homedir();
  const configPath = opts.configPath ?? defaultDaemonConfigPath(home);
  const logPath = opts.logPath ?? resolve(defaultKumiroDir(home), "daemon.log");
  const unitPath = kumiroServiceUnitPath(plat, home);
  const nodePath = opts.nodePath ?? process.execPath;

  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(unitPath), { recursive: true });

  const tpl: KumiroServiceTemplateInput = {
    nodePath,
    cliPath: opts.cliPath,
    configPath,
    logPath,
  };
  writeFileSync(
    unitPath,
    plat === "darwin" ? renderKumiroLaunchdPlist(tpl) : renderKumiroSystemdUnit(tpl),
    { mode: 0o644 },
  );

  const shellQuote = (s: string) => `"${s.replace(/(["$`\\])/g, "\\$1")}"`;
  const activateCommand =
    plat === "darwin"
      ? `launchctl unload ${shellQuote(unitPath)} 2>/dev/null || true; launchctl load -w ${shellQuote(unitPath)}`
      : "systemctl --user daemon-reload && systemctl --user enable --now kumiro.service";

  if (opts.execute) {
    if (plat === "darwin") {
      try {
        execFileSync("launchctl", ["unload", unitPath]);
      } catch {
        /* ignore if not loaded */
      }
      execFileSync("launchctl", ["load", "-w", unitPath]);
    } else {
      execFileSync("systemctl", ["--user", "daemon-reload"]);
      execFileSync("systemctl", ["--user", "enable", "--now", "kumiro.service"]);
    }
  }

  return { platform: plat, configPath, unitPath, logPath, activateCommand };
}

export function uninstallKumiroService(
  opts: { platform?: NodeJS.Platform; homeDir?: string; execute?: boolean } = {},
) {
  const plat = resolvePlatform(opts.platform);
  const unitPath = kumiroServiceUnitPath(plat, opts.homeDir ?? homedir());
  if (opts.execute && existsSync(unitPath)) {
    try {
      if (plat === "darwin") execFileSync("launchctl", ["unload", unitPath]);
      else execFileSync("systemctl", ["--user", "disable", "--now", "kumiro.service"]);
    } catch {
      /* ignore */
    }
  }
  const removed = existsSync(unitPath);
  if (removed) rmSync(unitPath, { force: true });
  return { platform: plat, unitPath, removed };
}

export function kumiroServiceStatus(opts: { platform?: NodeJS.Platform; homeDir?: string } = {}) {
  const plat = resolvePlatform(opts.platform);
  const unitPath = kumiroServiceUnitPath(plat, opts.homeDir ?? homedir());
  return { platform: plat, unitPath, installed: existsSync(unitPath) };
}
