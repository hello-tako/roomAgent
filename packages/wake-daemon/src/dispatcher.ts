import {
  admit,
  observe,
  DEFAULT_BREAKERS,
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
      const chain = s.chain(this.room) as ReturnType<WakeStore["chain"]> & {
        last_observed_seq?: number;
      };
      let observedSeq = typeof chain.last_observed_seq === "number" ? chain.last_observed_seq : 0;
      for (const e of events) {
        if (e.room_id !== this.room || !Number.isSafeInteger(e.seq) || e.seq > next)
          throw new Error("INVALID_SEQ");
        if (e.seq <= cursor) continue;
        if (cursor !== 0 && e.seq !== cursor + 1) break;
        cursor = e.seq;
        if (e.seq > observedSeq) {
          observe(chain, e);
          observedSeq = e.seq;
          chain.last_observed_seq = observedSeq;
        }
        for (const t of routeWakeTargets(e, state))
          if (this.runners.has(t.employee_id)) s.append(e, t.employee_id);
      }
      s.setChain(this.room, chain);
      s.setCursor(this.room, observer, cursor);
    });
    for (const id of this.runners.keys()) this.schedule(id);
  }
  private due(id: string) {
    const row = this.store.db
      .prepare(
        "SELECT min(i.at) AS first,max(i.at) AS last FROM inbox_events i WHERE i.room_id=? AND i.employee_id=? AND NOT EXISTS (SELECT 1 FROM wake_dlq d WHERE d.room_id=i.room_id AND d.employee_id=i.employee_id AND d.status='pending' AND i.seq BETWEEN d.from_seq AND d.to_seq)",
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
    const limits = this.config.breakers ?? DEFAULT_BREAKERS;
    const started = Date.now(),
      owner = crypto.randomUUID();
    const claim = s.atomic(() => {
      if ((this.due(id) ?? Infinity) > started) return;
      const cp = s.checkpoint(room, id);
      const chain = s.chain(room);
      const events = s.db
        .prepare(
          "SELECT i.event_json FROM inbox_events i WHERE i.room_id=? AND i.employee_id=? AND NOT EXISTS (SELECT 1 FROM wake_dlq d WHERE d.room_id=i.room_id AND d.employee_id=i.employee_id AND d.status='pending' AND i.seq BETWEEN d.from_seq AND d.to_seq) ORDER BY i.seq",
        )
        .all(room, id)
        .map((r) => JSON.parse(String(r.event_json)) as WakeEvent);
      const already = chain.tripped_reason;
      const reason = already ?? (cp.batch ? undefined : admit(chain, events, id, started, limits));
      s.setChain(room, chain);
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
      if (result) s.finish(batch);
      else if (n >= 3) s.deadLetter(batch, n, "TURN_FAILED");
      else
        s.db
          .prepare(
            "UPDATE agent_checkpoints SET in_flight_turn_id=NULL,in_flight_until_ms=NULL,consecutive_failures=?,retry_at=? WHERE room_id=? AND employee_id=?",
          )
          .run(n, Date.now() + 1000 * 2 ** (n - 1), room, id);
    });
  }
}
