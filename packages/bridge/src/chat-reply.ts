import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BridgeMcpClient } from "./mcp-client.js";
import { redactSecrets } from "./redact.js";
import {
  buildAgentArgv,
  runAgentProcess,
  type RunAgentOptions,
  type RunAgentResult,
} from "./runner.js";

export interface ShouldReplyInput {
  body: string;
  actorType: string;
  actorId: string;
  employeeId: string;
  displayName?: string;
  trigger: "mention" | "all";
}

export function shouldReplyToRoomMessage(input: ShouldReplyInput): boolean {
  if (!input.body.trim() || (input.actorType === "employee" && input.actorId === input.employeeId))
    return false;
  if (input.trigger === "all" && input.actorType === "human") return true;
  const lower = input.body.toLowerCase();
  if (lower.includes(input.employeeId.toLowerCase())) return true;
  const name = input.displayName?.trim().toLowerCase();
  return Boolean(name && name.length >= 2 && lower.includes(`@${name}`));
}

export interface ChatReplyTurnOptions {
  client: Pick<BridgeMcpClient, "roomAck" | "roomHeartbeat" | "roomSay">;
  roomId: string;
  seq: number;
  senderId: string;
  body: string;
  employeeId: string;
  agentTemplate: string | readonly string[];
  cwd: string;
  timeoutMs: number;
  secrets?: readonly string[];
  envDenylist?: readonly string[];
  envAllowlist?: readonly string[];
  runProcess?: (opts: RunAgentOptions) => Promise<RunAgentResult>;
  promptDir?: string;
}

export async function runChatReplyTurn(
  opts: ChatReplyTurnOptions,
): Promise<{ replied: boolean; reason?: string }> {
  const secrets = opts.secrets ?? [];
  const baseDir = opts.promptDir ?? join(tmpdir(), "kumiro-bridge-replies");
  mkdirSync(baseDir, { recursive: true });
  const tag = `${opts.roomId}_${opts.seq}_${Date.now()}`;
  const promptPath = join(baseDir, `${tag}.prompt.txt`);
  const logPath = join(baseDir, `${tag}.log`);
  const prompt = `Kumiro room ${opts.roomId} (#${opts.seq} from ${opts.senderId}). Reply concisely:\n\n${opts.body}`;
  writeFileSync(promptPath, prompt, { encoding: "utf8", mode: 0o600 });

  const ack = (status: "seen" | "working" | "done" | "failed", detail?: string) =>
    opts.client
      .roomAck({ room_id: opts.roomId, seq: opts.seq, status, ...(detail ? { detail } : {}) })
      .catch(() => {});
  const beat = (active_work_count: number) =>
    opts.client
      .roomHeartbeat({
        room_id: opts.roomId,
        state: "online",
        active_work_count,
        delivery_mode: "bridge",
      })
      .catch(() => {});

  await beat(1);
  await ack("seen");
  await ack("working", "Running local CLI agent");
  try {
    const argv = buildAgentArgv(opts.agentTemplate, promptPath);
    const res = await (opts.runProcess ?? runAgentProcess)({
      command: argv.command,
      args: argv.args,
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs,
      logFilePath: logPath,
      ...(argv.useStdin ? { stdinContent: prompt } : {}),
      extraSecrets: secrets,
      ...(opts.envDenylist ? { envDenylist: opts.envDenylist } : {}),
      ...(opts.envAllowlist ? { envAllowlist: opts.envAllowlist } : {}),
    });
    if (res.timedOut || res.aborted || res.exitCode !== 0) {
      const reason = res.timedOut
        ? "CLI_TIMEOUT"
        : res.aborted
          ? "CLI_ABORTED"
          : `CLI_EXIT_${String(res.exitCode)}`;
      await ack("failed", reason);
      return { replied: false, reason };
    }
    const raw = readFileSync(res.logFilePath, "utf8")
      .split(/\r?\n/)
      .filter((l) => !l.startsWith("[bridge] "))
      .join("\n")
      .trim();
    const reply = redactSecrets(raw, secrets).slice(0, 1900);
    if (!reply) {
      await ack("failed", "EMPTY_CLI_OUTPUT");
      return { replied: false, reason: "EMPTY_CLI_OUTPUT" };
    }

    const idempotency_key = `brg_${opts.seq}_${opts.employeeId.slice(-12)}`.replace(
      /[^A-Za-z0-9_-]/g,
      "_",
    );
    await opts.client.roomSay({ room_id: opts.roomId, text: reply, idempotency_key });
    await ack("done");
    return { replied: true };
  } catch (err) {
    const reason = redactSecrets(err instanceof Error ? err.message : String(err), secrets).slice(
      0,
      200,
    );
    await ack("failed", reason);
    return { replied: false, reason };
  } finally {
    await beat(0);
    try {
      rmSync(promptPath, { force: true });
    } catch {
      /* ignore */
    }
  }
}
