import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * V14 P5 (lane E4): offline outbound queue for the local CLI.
 * Messages that cannot be delivered (network down) are appended to a JSONL
 * file and flushed later, in order, with dedup by client id.
 * Flag: KUMIRO_V14_OUTBOUND_QUEUE=1 (default off). Pure module, not wired yet.
 */
export const OUTBOUND_QUEUE_FLAG = "KUMIRO_V14_OUTBOUND_QUEUE";

export interface QueuedMessage {
  id: string;
  room: string;
  body: string;
  queuedAt: number;
  attempts: number;
}

export function outboundQueueEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[OUTBOUND_QUEUE_FLAG] === "1";
}

export class OutboundQueue {
  constructor(
    private readonly path: string,
    private readonly maxItems = 1000,
  ) {}

  async list(): Promise<QueuedMessage[]> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch {
      return [];
    }
    const out: QueuedMessage[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line) as QueuedMessage;
        if (typeof m.id === "string" && typeof m.room === "string" && typeof m.body === "string")
          out.push(m);
      } catch {
        // skip a torn line
      }
    }
    return out;
  }

  /** Returns false when the id is already queued or the queue is full. */
  async enqueue(
    msg: { id: string; room: string; body: string },
    now = Date.now(),
  ): Promise<boolean> {
    const cur = await this.list();
    if (cur.length >= this.maxItems || cur.some((m) => m.id === msg.id)) return false;
    await mkdir(dirname(this.path), { recursive: true });
    const item: QueuedMessage = { ...msg, queuedAt: now, attempts: 0 };
    await appendFile(this.path, JSON.stringify(item) + "\n", { mode: 0o600 });
    return true;
  }

  /** Send in order; stop at first failure. Sent items are removed. */
  async flush(
    send: (m: QueuedMessage) => Promise<void>,
  ): Promise<{ sent: number; remaining: number }> {
    const cur = await this.list();
    let sent = 0;
    const rest: QueuedMessage[] = [];
    let failed = false;
    for (const m of cur) {
      if (failed) {
        rest.push(m);
        continue;
      }
      try {
        await send(m);
        sent++;
      } catch {
        failed = true;
        rest.push({ ...m, attempts: m.attempts + 1 });
      }
    }
    const tmp = `${this.path}.tmp`;
    await writeFile(
      tmp,
      rest.map((m) => JSON.stringify(m)).join("\n") + (rest.length ? "\n" : ""),
      { mode: 0o600 },
    );
    await rename(tmp, this.path);
    return { sent, remaining: rest.length };
  }
}
