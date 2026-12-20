import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import {
  initialChain,
  type ChainTracker,
  type WakeBatch,
  type WakeEvent,
} from "@ai-company/wake-core";

export interface Checkpoint {
  room_id: string;
  employee_id: string;
  last_dispatched_seq: number;
  consecutive_failures: number;
  in_flight_turn_id: string | null;
  in_flight_until_ms: number | null;
  dirty_max_seq: number | null;
  retry_at: number;
  batch: string | null;
}
export class WakeStore {
  readonly db: DatabaseSync;
  constructor(path = ":memory:") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL;
 PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS room_cursors(room_id TEXT,observer_employee_id TEXT,last_seen_seq INTEGER, updated_at TEXT,PRIMARY KEY(room_id,observer_employee_id));
 CREATE TABLE IF NOT EXISTS inbox_events(room_id TEXT,employee_id TEXT,seq INTEGER,event_json TEXT,at INTEGER,PRIMARY KEY(room_id,employee_id,seq));
 CREATE TABLE IF NOT EXISTS agent_checkpoints(room_id TEXT,employee_id TEXT,last_dispatched_seq INTEGER DEFAULT 0,in_flight_turn_id TEXT,in_flight_until_ms INTEGER,dirty_max_seq INTEGER,consecutive_failures INTEGER DEFAULT 0,retry_at INTEGER DEFAULT 0,batch TEXT,PRIMARY KEY(room_id,employee_id));
 CREATE TABLE IF NOT EXISTS chain_states(room_id TEXT PRIMARY KEY, state TEXT, updated_at TEXT);
 CREATE TABLE IF NOT EXISTS wake_audit_log(turn_id TEXT PRIMARY KEY,room_id TEXT,employee_id TEXT,from_seq INTEGER,to_seq INTEGER,trigger_types_json TEXT,hop_number INTEGER,status TEXT,tool_calls_count INTEGER,duration_ms INTEGER,error_code TEXT,created_at TEXT);`);
  }
  atomic<T>(fn: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  cursor(room: string, observer: string) {
    return Number(
      this.db
        .prepare(
          "SELECT last_seen_seq FROM room_cursors WHERE room_id=? AND observer_employee_id=?",
        )
        .get(room, observer)?.last_seen_seq ?? 0,
    );
  }
  setCursor(room: string, observer: string, seq: number) {
    this.db
      .prepare("INSERT OR REPLACE INTO room_cursors VALUES(?,?,?,datetime('now'))")
      .run(room, observer, seq);
  }
  checkpoint(room: string, id: string) {
    this.db
      .prepare("INSERT OR IGNORE INTO agent_checkpoints(room_id,employee_id) VALUES(?,?)")
      .run(room, id);
    return this.db
      .prepare("SELECT * FROM agent_checkpoints WHERE room_id=? AND employee_id=?")
      .get(room, id) as unknown as Checkpoint;
  }
  chain(room: string): ChainTracker {
    const state = this.db
      .prepare("SELECT state FROM chain_states WHERE room_id=?")
      .get(room)?.state;
    return state ? JSON.parse(String(state)) : initialChain();
  }
  setChain(room: string, s: ChainTracker) {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO chain_states(room_id,state,updated_at) VALUES(?,?,datetime('now'))",
      )
      .run(room, JSON.stringify(s));
  }
  append(e: WakeEvent, id: string) {
    const c = this.checkpoint(e.room_id, id);
    if (e.seq <= c.last_dispatched_seq) return;
    this.db
      .prepare("INSERT OR IGNORE INTO inbox_events VALUES(?,?,?,?,?)")
      .run(e.room_id, id, e.seq, JSON.stringify(e), Date.now());
    if (c.in_flight_turn_id)
      this.db
        .prepare(
          "UPDATE agent_checkpoints SET dirty_max_seq=max(coalesce(dirty_max_seq,0),?) WHERE room_id=? AND employee_id=?",
        )
        .run(e.seq, e.room_id, id);
  }
  audit(b: WakeBatch, status: string, ms = 0, n = 0, error: string | null = null) {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO wake_audit_log VALUES(?,?,?,?,?,?,?,?,?,?,?,datetime('now'))",
      )
      .run(
        b.turn_id,
        b.room_id,
        b.employee_id,
        b.from_seq,
        b.to_seq,
        JSON.stringify(b.events.map((e) => e.type)),
        b.hop_number,
        status,
        n,
        ms,
        error,
      );
  }
  finish(b: WakeBatch) {
    this.db
      .prepare("DELETE FROM inbox_events WHERE room_id=? AND employee_id=? AND seq<=?")
      .run(b.room_id, b.employee_id, b.to_seq);
    this.db
      .prepare(
        "UPDATE agent_checkpoints SET last_dispatched_seq=?,in_flight_turn_id=NULL,in_flight_until_ms=NULL,batch=NULL,retry_at=0,dirty_max_seq=NULL,consecutive_failures=0 WHERE room_id=? AND employee_id=?",
      )
      .run(b.to_seq, b.room_id, b.employee_id);
  }
  close() {
    this.db.close();
  }
}
