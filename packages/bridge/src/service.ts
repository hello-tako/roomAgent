import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { defaultConfigDir, defaultConfigPath } from "./config.js";

export type ServicePlatform = "darwin" | "linux";
export interface ServiceTemplateInput {
  label?: string;
  nodePath: string;
  cliPath: string;
  configPath: string;
  logPath: string;
  env?: Record<string, string>;
}
const esc = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function renderLaunchdPlist(i: ServiceTemplateInput): string {
  const envs = Object.entries(i.env ?? {})
    .map(([k, v]) => `    <key>${esc(k)}</key><string>${esc(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${esc(i.label ?? "dev.kumiro.bridge")}</string>
  <key>ProgramArguments</key><array>
    <string>${esc(i.nodePath)}</string><string>${esc(i.cliPath)}</string><string>run</string><string>--config</string><string>${esc(i.configPath)}</string>
  </array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>${envs ? `\n  <key>EnvironmentVariables</key><dict>\n${envs}\n  </dict>` : ""}
  <key>StandardOutPath</key><string>${esc(i.logPath)}</string><key>StandardErrorPath</key><string>${esc(i.logPath)}</string>
</dict></plist>\n`;
}

const literal = (s: string) => s.replaceAll("%", "%%");
const q = (s: string) => literal(s).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
// Only ExecStart expands environment references. Keep dollars literal elsewhere.
const execArg = (s: string) => q(s).replaceAll("$", () => "$$");
const assertNoControlChars = (label: string, s: string) => {
  if (/[\r\n\0]/.test(s)) throw new Error(`${label} cannot contain control characters.`);
};

export function renderSystemdUnit(i: ServiceTemplateInput): string {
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
      return `\nEnvironment="${k}=${q(v)}"`;
    })
    .join("");
  return `[Unit]
Description=Kumiro Bridge V2.2 Agent Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="${execArg(i.nodePath)}" "${execArg(i.cliPath)}" run --config "${execArg(i.configPath)}"
Restart=always
RestartSec=5
StandardOutput=append:${literal(i.logPath)}
StandardError=append:${literal(i.logPath)}${envs}

[Install]
WantedBy=default.target\n`;
}

export const serviceUnitPath = (platform: ServicePlatform, home: string = homedir()): string =>
  platform === "darwin"
    ? resolve(home, "Library", "LaunchAgents", "dev.kumiro.bridge.plist")
    : resolve(home, ".config", "systemd", "user", "kumiro-bridge.service");

export interface InstallServiceOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  configPath?: string;
  nodePath?: string;
  cliPath: string;
  url?: string;
  agent?: string;
  replyMessages?: boolean;
  replyTrigger?: "mention" | "all";
  executionMode?: "readonly" | "autonomous";
  execute?: boolean;
}

const platOf = (p?: NodeJS.Platform): ServicePlatform =>
  (p ?? process.platform) === "darwin" ? "darwin" : "linux";

export function installBridgeService(opts: InstallServiceOptions) {
  const plat = platOf(opts.platform);
  const home = opts.homeDir ?? homedir();
  const configPath = opts.configPath ?? defaultConfigPath(home);
  const logPath = resolve(defaultConfigDir(home), "bridge.log");
  const unitPath = serviceUnitPath(plat, home);
  const nodePath = opts.nodePath ?? process.execPath;

  const cfg: Record<string, unknown> = existsSync(configPath)
    ? JSON.parse(readFileSync(configPath, "utf8"))
    : {};
  if (opts.url) cfg.url = opts.url;
  if (opts.agent) cfg.agent = opts.agent;
  if (opts.replyMessages !== undefined) cfg.replyToMessages = opts.replyMessages;
  if (opts.replyTrigger) cfg.replyTrigger = opts.replyTrigger;
  if (opts.executionMode) cfg.executionMode = opts.executionMode;
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });

  const tpl = { nodePath, cliPath: opts.cliPath, configPath, logPath };
  mkdirSync(dirname(unitPath), { recursive: true });
  writeFileSync(unitPath, plat === "darwin" ? renderLaunchdPlist(tpl) : renderSystemdUnit(tpl), {
    mode: 0o644,
  });

  const activateCommand =
    plat === "darwin"
      ? `launchctl unload "${unitPath}" 2>/dev/null || true; launchctl load -w "${unitPath}"`
      : `systemctl --user daemon-reload && systemctl --user enable --now kumiro-bridge.service`;

  if (opts.execute) {
    if (plat === "darwin") {
      try {
        execFileSync("launchctl", ["unload", unitPath]);
      } catch {
        /* not loaded */
      }
      execFileSync("launchctl", ["load", "-w", unitPath]);
    } else {
      execFileSync("systemctl", ["--user", "daemon-reload"]);
      execFileSync("systemctl", ["--user", "enable", "--now", "kumiro-bridge.service"]);
    }
  }
  return { platform: plat, configPath, unitPath, logPath, activateCommand };
}

export function uninstallBridgeService(
  opts: { platform?: NodeJS.Platform; homeDir?: string; execute?: boolean } = {},
) {
  const plat = platOf(opts.platform);
  const unitPath = serviceUnitPath(plat, opts.homeDir ?? homedir());
  if (opts.execute && existsSync(unitPath)) {
    try {
      if (plat === "darwin") execFileSync("launchctl", ["unload", unitPath]);
      else execFileSync("systemctl", ["--user", "disable", "--now", "kumiro-bridge.service"]);
    } catch {
      /* ignore */
    }
  }
  const removed = existsSync(unitPath);
  if (removed) rmSync(unitPath, { force: true });
  return { platform: plat, unitPath, removed };
}

export function bridgeServiceStatus(opts: { platform?: NodeJS.Platform; homeDir?: string } = {}) {
  const plat = platOf(opts.platform);
  const unitPath = serviceUnitPath(plat, opts.homeDir ?? homedir());
  return { platform: plat, unitPath, installed: existsSync(unitPath) };
}
