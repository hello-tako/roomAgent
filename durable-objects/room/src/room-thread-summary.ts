/** V14 P2: automatic thread summary (behind KUMIRO_V14_THREAD_SUMMARY). Pure, deterministic, no I/O. */

export const THREAD_SUMMARY_MIN_MESSAGES = 8;
export const THREAD_SUMMARY_STEP = 6;
export const THREAD_SUMMARY_LINE_MAX = 160;
export const THREAD_SUMMARY_MAX_LINES = 12;

export interface ThreadSummaryMessage {
  seq: number;
  actorId: string;
  body: string;
}

export function isThreadSummaryEnabled(flag: string | undefined | null): boolean {
  return flag === "1" || flag === "true";
}

/** A summary is due once the thread has MIN messages, then every STEP new messages after the last summary. */
export function threadSummaryDue(messageCount: number, summarizedCount: number): boolean {
  if (!Number.isFinite(messageCount) || messageCount < THREAD_SUMMARY_MIN_MESSAGES) return false;
  const done = Math.max(0, Number.isFinite(summarizedCount) ? summarizedCount : 0);
  if (done === 0) return true;
  return messageCount - done >= THREAD_SUMMARY_STEP;
}

function clip(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > THREAD_SUMMARY_LINE_MAX
    ? one.slice(0, THREAD_SUMMARY_LINE_MAX - 1) + "…"
    : one;
}

/** Extractive summary: first message (topic) + the most recent lines, bounded. */
export function buildThreadSummary(messages: readonly ThreadSummaryMessage[]): string {
  const usable = messages.filter((m) => m.body.trim().length > 0);
  if (usable.length === 0) return "";
  const head = usable[0];
  if (!head) return "";
  const tail = usable.slice(1).slice(-(THREAD_SUMMARY_MAX_LINES - 1));
  const lines = [head, ...tail].map((m) => `#${m.seq} ${m.actorId}: ${clip(m.body)}`);
  return lines.join("\n");
}
