import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderLaunchdPlist,
  renderSystemdUnit,
  runChatReplyTurn,
  runCli,
  shouldReplyToRoomMessage,
} from "../src/index.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Bridge V2.2: non-interactive chat reply & service installer", () => {
  it("filters room messages for mentions, non-self, and trigger=all", () => {
    const base = { actorId: "usr_1", employeeId: "emp_01", displayName: "Hark" };
    expect(
      shouldReplyToRoomMessage({
        ...base,
        actorType: "human",
        body: "Hey @Hark please review",
        trigger: "mention",
      }),
    ).toBe(true);
    expect(
      shouldReplyToRoomMessage({
        ...base,
        actorType: "employee",
        actorId: "emp_01",
        body: "Hey @Hark",
        trigger: "all",
      }),
    ).toBe(false);
    expect(
      shouldReplyToRoomMessage({
        ...base,
        actorType: "human",
        body: "Unmentioned human msg",
        trigger: "mention",
      }),
    ).toBe(false);
    expect(
      shouldReplyToRoomMessage({
        ...base,
        actorType: "human",
        body: "All mode human msg",
        trigger: "all",
      }),
    ).toBe(true);
  });

  it("spawns non-interactive CLI, posts room_say reply, and transitions ack seen -> working -> done", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kumiro-brg-v22-"));
    tempDirs.push(dir);
    const acks: string[] = [],
      beats: Array<{ active?: number; mode?: string }> = [],
      says: string[] = [];
    const client = {
      roomAck: async (i: { status: string }) => {
        acks.push(i.status);
        return { ok: true, status: i.status };
      },
      roomHeartbeat: async (i: { active_work_count?: number; delivery_mode?: string }) => {
        beats.push({ active: i.active_work_count, mode: i.delivery_mode });
        return { ok: true, state: "online" };
      },
      roomSay: async (i: { text: string }) => {
        says.push(i.text);
        return { seq: 9, event_id: "evt_9" };
      },
    };
    const res = await runChatReplyTurn({
      client,
      roomId: "room_1",
      seq: 8,
      senderId: "usr_1",
      body: "@Hark check status",
      employeeId: "emp_hark",
      agentTemplate: [
        process.execPath,
        "-e",
        'const fs=require("fs"); const p=fs.readFileSync(0,"utf8"); console.log("CLI_ACK:"+p.split("\\n").pop());',
      ],
      cwd: dir,
      timeoutMs: 10_000,
      promptDir: dir,
    });
    expect(res).toEqual({ replied: true });
    expect(acks).toEqual(["seen", "working", "done"]);
    expect(beats).toEqual([
      { active: 1, mode: "bridge" },
      { active: 0, mode: "bridge" },
    ]);
    expect(says[0]).toContain("CLI_ACK:@Hark check status");
  });

  it("renders launchd & systemd units and handles cli service install/status/uninstall --dry-run", async () => {
    const tpl = {
      nodePath: "/usr/bin/node",
      cliPath: "/opt/kumiro/cli.js",
      configPath: "/tmp/bridge.config.json",
      logPath: "/tmp/bridge.log",
    };
    expect(renderLaunchdPlist(tpl)).toContain("<key>RunAtLoad</key><true/>");
    expect(renderLaunchdPlist(tpl)).toContain("<key>KeepAlive</key><true/>");
    expect(renderSystemdUnit(tpl)).toContain("Restart=always");
    expect(renderSystemdUnit(tpl)).toContain("WantedBy=default.target");

    const home = mkdtempSync(join(tmpdir(), "kumiro-svc-"));
    tempDirs.push(home);
    const out: string[] = [];
    const io = { stdout: (s: string) => void out.push(s), stderr: (s: string) => void out.push(s) };
    const args = [
      "service",
      "install",
      "--home",
      home,
      "--platform",
      "linux",
      "--url",
      "https://api-staging.kumiro.dev/mcp",
      "--agent",
      "claude",
      "--reply-messages",
      "--dry-run",
    ];
    expect(await runCli(args, { io })).toBe(0);
    const installed = JSON.parse(out.pop()!) as { unitPath: string; configPath: string };
    expect(readFileSync(installed.unitPath, "utf8")).toContain("Restart=always");
    expect(JSON.parse(readFileSync(installed.configPath, "utf8"))).toMatchObject({
      agent: "claude",
      replyToMessages: true,
    });

    expect(await runCli(["service", "status", "--home", home, "--platform", "linux"], { io })).toBe(
      0,
    );
    expect(JSON.parse(out.pop()!).installed).toBe(true);
    expect(
      await runCli(["service", "uninstall", "--home", home, "--platform", "linux", "--dry-run"], {
        io,
      }),
    ).toBe(0);
    expect(JSON.parse(out.pop()!).removed).toBe(true);
  });
});
