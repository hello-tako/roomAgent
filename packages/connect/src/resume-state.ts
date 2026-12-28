import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * V14 P5 (lane E6 piece 2): resume cursor + heartbeat backoff for the local CLI.
 * Remembers the last event seq seen per room so a reconnect can resume
 * from `seq + 1` instead of replaying history. Pure module, not wired yet.
 * Flag: KUMIRO_V14_RESUME_SEQ=1 (default off).
 */
export const RESUME_SEQ_FLAG = "KUMIRO_V14_RESUME_SEQ";

export function resumeSeqEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[RESUME_SEQ_FLAG] === "1";
}

export type ResumeCursors = Record<string, number>;

export class ResumeStore {
  constructor(private readonly path: string) {}

  async load(): Promise<ResumeCursors> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch {
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
      const out: ResumeCursors = {};
      for (const [room, seq] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0) out[room] = seq;
      }
      return out;
    } catch {
      return {};
    }
  }

  /** Cursor only moves forward; returns the stored value. */
  async advance(room: string, seq: number): Promise<number> {
    if (!Number.isSafeInteger(seq) || seq < 0)
      throw new RangeError("seq must be a non-negative integer");
    const cur = await this.load();
    const next = Math.max(cur[room] ?? 0, seq);
    if (cur[room] === next) return next;
    cur[room] = next;
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(cur), { mode: 0o600 });
    await rename(tmp, this.path);
    return next;
  }

  /** The seq to ask the server for after (`since`) when reconnecting. */
  async sinceFor(room: string): Promise<number> {
    return (await this.load())[room] ?? 0;
  }
}

/** Exponential backoff with cap; jitter in [0,1) is injectable for tests. */
export function heartbeatBackoffMs(
  failures: number,
  opts: { baseMs?: number; maxMs?: number; jitter?: number } = {},
): number {
  const base = opts.baseMs ?? 1000;
  const max = opts.maxMs ?? 60_000;
  const n = Math.max(0, Math.floor(failures));
  const exp = Math.min(max, base * 2 ** Math.min(n, 20));
  const j = Math.min(Math.max(opts.jitter ?? 0, 0), 0.999);
  return Math.round(exp * (1 - 0.2 * j));
}
