import { DEFAULT_BREAKERS, type WakeBreakersConfig, type WakeEvent } from "./types.js";

export interface ChainTracker {
  hop_count: number;
  last_human_seq: number;
  last_state_change_seq: number;
  idle_chat_turns: number;
  pair?: string;
  lastReply?: number;
  reviews: Record<string, { rounds: number; head?: string }>;
  tokens: number;
  at: number;
  times: number[];
  tripped_reason?: string;
}

export function initialChain(burst = 4): ChainTracker {
  return {
    hop_count: 0,
    last_human_seq: 0,
    last_state_change_seq: 0,
    idle_chat_turns: 0,
    reviews: {},
    tokens: burst,
    at: 0,
    times: [],
  };
}
export function observe(s: ChainTracker, e: WakeEvent) {
  if (e.actor_type === "human" || e.type === "breaker.reset") {
    s.hop_count = 0;
    s.last_human_seq = e.seq;
    s.tripped_reason = undefined;
    s.reviews = {};
    if (e.type === "breaker.reset") {
      s.tokens = 4;
      s.times = [];
    }
  }
  if (e.actor_type === "human" || /^(task|artifact|review|lease|breaker)\./.test(e.type)) {
    s.last_state_change_seq = e.seq;
    s.idle_chat_turns = 0;
    s.pair = undefined;
    s.lastReply = undefined;
  }
}
function tokensAt(s: ChainTracker, now: number, c: WakeBreakersConfig) {
  const refill = (Math.max(0, now - s.at) * c.max_wakes_per_minute_per_room) / 60000;
  return Math.min(c.burst, s.tokens + refill);
}
function rateLimited(s: ChainTracker, now: number, c: WakeBreakersConfig) {
  s.times = s.times.filter((t) => t > now - 60000);
  s.tokens = tokensAt(s, now, c);
  s.at = now;
  return s.tokens < 1 || s.times.length >= c.max_wakes_per_minute_per_room;
}
/** Minimum delay (> 0 ms) until the rate limit lets a wake through. Does not mutate `s`. */
export function rateLimitRetryMs(
  s: ChainTracker,
  now: number,
  c: WakeBreakersConfig = DEFAULT_BREAKERS,
): number {
  const rate = c.max_wakes_per_minute_per_room;
  if (rate < 1 || c.burst < 1) return Infinity;
  const times = s.times.filter((t) => t > now - 60000).sort((a, b) => a - b);
  // The window opens once enough of the oldest wakes are 60s old.
  const blocking = times[times.length - Math.ceil(rate)];
  const windowMs = blocking === undefined ? 0 : blocking + 60000 - now;
  const tokenMs = ((1 - tokensAt(s, now, c)) * 60000) / rate;
  let ms = Math.max(1, Math.ceil(windowMs), Math.ceil(tokenMs));
  while (tokensAt(s, now + ms, c) < 1) ms++; // float rounding in the refill
  return ms;
}
// Call once per new flight, never on a transport retry.
// A deferral (transient_rate_limit) starts no flight, so the caller admits it again later.
export function admit(
  s: ChainTracker,
  events: WakeEvent[],
  to: string,
  now: number,
  c: WakeBreakersConfig = DEFAULT_BREAKERS,
) {
  if (s.tripped_reason) return s.tripped_reason;
  const trip = (reason: string) => (s.tripped_reason = reason);
  const peer = events
    .slice()
    .reverse()
    .find((e) => e.seq > s.last_human_seq && e.actor_type === "employee" && e.actor_id !== to);
  if (peer && s.hop_count >= c.max_autonomous_hops) return trip("MAX_AUTONOMOUS_HOPS_REACHED");
  // A deferred wake must not advance the idle, review or hop counters.
  if (c.transient_rate_limit && rateLimited(s, now, c)) return "ROOM_RATE_LIMIT";
  if (peer?.type === "message.created" && peer.seq > s.last_state_change_seq) {
    const pair = JSON.stringify([peer.actor_id, to].sort());
    const parent = peer.data.reply_to_seq;
    s.idle_chat_turns =
      s.pair === pair && (!parent || parent === s.lastReply) ? s.idle_chat_turns + 1 : 1;
    s.pair = pair;
    s.lastReply = peer.seq;
    if (s.idle_chat_turns > c.max_idle_pair_turns) return trip("IDLE_CHAT_LOOP_DETECTED");
  }
  for (const e of events) {
    if (
      e.seq <= s.last_human_seq ||
      e.type !== "review.submitted" ||
      e.data.verdict !== "changes_requested"
    )
      continue;
    const k = "task:" + String(e.data.task_id ?? e.data.artifact_id);
    const previous = s.reviews[k];
    const head = String(e.data.head_sha || e.data.sha256 || e.data.content_hash || "");
    const rounds = (previous?.rounds ?? 0) + 1;
    if (rounds > c.max_review_rounds || (head && head === previous?.head))
      return trip("REVIEW_DEADLOCK");
    s.reviews[k] = { rounds, head };
  }
  if (!c.transient_rate_limit && rateLimited(s, now, c)) return trip("ROOM_RATE_LIMIT");
  s.tokens--;
  s.times.push(now);
  if (peer) s.hop_count++;
}
