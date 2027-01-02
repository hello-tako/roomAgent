import {
  admit,
  observe,
  DEFAULT_BREAKERS,
  rateLimitRetryMs,
  buildWakePrompt,
  routeWakeTargets,
  type WakeBatch,
  type WakeEvent,
  type RoomWakeState,
  type WakeBreakersConfig,
} from "@ai-company/wake-core";
import type { McpClient } from "./mcp-client.js";
import type { WakeStore } from "./store.js";
export interface AgentRunnerInput {
  batch: WakeBatch;
  prompt: string;
  client: McpClient;
  context?: unknown;
}
export interface AgentRunnerAdapter {
  run(input: AgentRunnerInput): Promise<{ tool_calls_count?: number }>;
}
export interface Runner {
  client: McpClient;
  adapter: AgentRunnerAdapter;
  name?: string;
}
export class WakeDispatcher {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private active = new Map<string, Promise<void>>();
  private closed = false;
  constructor(
    readonly store: WakeStore,
    readonly room: string,
    readonly runners: Map<string, Runner>,
    readonly config: {
      coalesce_window_ms?: number;
      max_coalesce_delay_ms?: number;
      breakers?: WakeBreakersConfig;
      /** ROOM_RATE_LIMIT keeps events queued and retries instead of tripping. */
      breaker_transient?: boolean;
    } = {},
  ) {
    for (const id of runners.keys()) this.schedule(id);
  }
  ingest(
    events: WakeEvent[],
    state: RoomWakeState = {},
    observer = "local",
    next = events.at(-1)?.seq ?? 0,
  ) {
    const s = this.store;
    s.atomic(() => {
      let cursor = s.cursor(this.room, observer);
      const chain = s.chain(this.room);
      for (const e of events) {
        if (e.room_id !== this.room || !Number.isSafeInteger(e.seq) || e.seq > next)
          throw new Error("INVALID_SEQ");
        if (e.seq <= cursor) continue;
        cursor = e.seq;
        const wasTripped = !!chain.tripped_reason;
        observe(chain, e);
        for (const t of routeWakeTargets(e, state))
          if (this.runners.has(t.employee_id)) s.append(e, t.employee_id);
        // The tripped batch was already finished, so the reset itself has to wake the runners.
        if (e.type === "breaker.reset" && wasTripped)
          for (const id of this.runners.keys()) s.append(e, id);
      }
      s.setChain(this.room, chain);
      s.setCursor(this.room, observer, Math.max(cursor, next));
    });
    for (const id of this.runners.keys()) this.schedule(id);
  }
  private due(id: string) {
    const row = this.store.db
      .prepare(
        "SELECT min(at) AS first,max(at) AS last FROM inbox_events WHERE room_id=? AND employee_id=?",
      )
      .get(this.room, id)!;
    if (row.first === null) return;
    const c = this.store.checkpoint(this.room, id);
    return Math.max(
      c.in_flight_until_ms ?? 0,
      c.retry_at,
      c.batch
        ? 0
        : Math.min(
            Number(row.first) + (this.config.max_coalesce_delay_ms ?? 5000),
            Number(row.last) + (this.config.coalesce_window_ms ?? 1500),
          ),
    );
  }
  private schedule(id: string) {
    if (this.closed || this.active.has(id)) return;
    clearTimeout(this.timers.get(id));
    const due = this.due(id);
    if (due === undefined) return;
    this.timers.set(
      id,
      setTimeout(
        () => {
          const flight = this.flush(id).finally(() => {
            this.active.delete(id);
            this.schedule(id);
          });
          this.active.set(id, flight);
        },
        Math.max(0, due - Date.now()),
      ),
    );
  }
  async stop() {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    await Promise.all(this.active.values());
  }
  private async flush(id: string) {
    const { store: s, room } = this,
      { client, adapter, name } = this.runners.get(id)!;
    const transient = this.config.breaker_transient;
    const breakers = this.config.breakers ?? DEFAULT_BREAKERS;
    const limits = transient ? { ...breakers, transient_rate_limit: true } : breakers;
    const started = Date.now(),
      owner = crypto.randomUUID();
    const claim = s.atomic(() => {
      if ((this.due(id) ?? Infinity) > started) return;
      const cp = s.checkpoint(room, id);
      const chain = s.chain(room);
      const events = s.db
        .prepare(
          "SELECT event_json FROM inbox_events WHERE room_id=? AND employee_id=? ORDER BY seq",
        )
        .all(room, id)
        .map((r) => JSON.parse(String(r.event_json)) as WakeEvent);
      // Heal a rate-limit trip persisted before the flag was turned on.
      if (transient && chain.tripped_reason === "ROOM_RATE_LIMIT") chain.tripped_reason = undefined;
      const already = chain.tripped_reason;
      const reason = already ?? (cp.batch ? undefined : admit(chain, events, id, started, limits));
      s.setChain(room, chain);
      if (transient && reason === "ROOM_RATE_LIMIT") {
        // No claim: events stay in the inbox and schedule() re-arms from retry_at.
        s.db
          .prepare("UPDATE agent_checkpoints SET retry_at=? WHERE room_id=? AND employee_id=?")
          .run(started + rateLimitRetryMs(chain, started, limits), room, id);
        return;
      }
      const batch: WakeBatch = cp.batch
        ? JSON.parse(cp.batch)
        : {
            room_id: room,
            employee_id: id,
            turn_id: owner,
            from_seq: cp.last_dispatched_seq + 1,
            to_seq: events.at(-1)!.seq,
            events,
            hop_number: chain.hop_count,
          };
      if (reason) {
        s.audit(batch, "TRIPPED", 0, 0, reason);
        s.finish(batch);
        return { batch, reason, already };
      }
      s.db
        .prepare(
          "UPDATE agent_checkpoints SET batch=?,in_flight_turn_id=?,in_flight_until_ms=? WHERE room_id=? AND employee_id=?",
        )
        .run(JSON.stringify(batch), owner, started + 180000, room, id);
      s.audit(batch, "IN_FLIGHT");
      return { batch };
    });
    if (!claim) return;
    const { batch, reason, already } = claim;
    if (reason) {
      if (!already)
        await client
          .callTool("room_note", {
            room_id: room,
            kind: "summary",
            body: "[HUMAN_GATE] breaker.tripped " + reason,
            idempotency_key: batch.turn_id,
          })
          .catch(() => console.warn("WAKE_NOTIFICATION_FAILED"));
      return;
    }
    const heartbeat = setInterval(
      () =>
        s.db
          .prepare("UPDATE agent_checkpoints SET in_flight_until_ms=? WHERE in_flight_turn_id=?")
          .run(Date.now() + 180000, owner),
      30000,
    );
    let result: { tool_calls_count?: number } | undefined;
    try {
      const context = await client.roomContext(room);
      result = await adapter.run({
        batch,
        client,
        context,
        prompt: buildWakePrompt({
          ...batch,
          display_name: name,
          context,
          max_autonomous_hops: limits.max_autonomous_hops,
        }),
      });
    } catch {
      console.warn("WAKE_TURN_FAILED", batch.turn_id);
    } finally {
      clearInterval(heartbeat);
    }
    s.atomic(() => {
      const cp = s.checkpoint(room, id);
      if (cp.in_flight_turn_id !== owner) return;
      const n = cp.consecutive_failures + 1;
      s.audit(
        batch,
        result ? "COMPLETED" : n >= 3 ? "TRIPPED" : "RETRY",
        Date.now() - started,
        result?.tool_calls_count,
        result ? null : "TURN_FAILED",
      );
      if (result || n >= 3) s.finish(batch);
      else
        s.db
          .prepare(
            "UPDATE agent_checkpoints SET in_flight_turn_id=NULL,in_flight_until_ms=NULL,consecutive_failures=?,retry_at=? WHERE room_id=? AND employee_id=?",
          )
          .run(n, Date.now() + 1000 * 2 ** (n - 1), room, id);
    });
  }
}
