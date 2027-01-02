export type WakeEventType =
  | "message.created"
  | "task.created"
  | "task.assigned"
  | "task.handoff"
  | "task.completed"
  | "artifact.submitted"
  | "review.submitted"
  | "task.updated"
  | "lease.expiring";

export interface WakeEvent {
  type: string;
  seq: number;
  event_id?: string;
  room_id: string;
  actor_id?: string;
  actor_type?: "human" | "employee" | string;
  data: Record<string, unknown>;
}

export interface AgentProfile {
  employee_id: string;
  skills?: string[];
  role?: string;
  status?: "online" | "busy" | "idle" | "offline";
  active_work_count?: number;
  priority?: number;
}

export interface RoomWakeState {
  paused?: boolean;
  agents?: AgentProfile[];
  completed_task_ids?: string[];
  reviewer_employee_id?: string;
  max_handoffs?: number;
}

export interface WakeTarget {
  employee_id: string;
  reason: WakeEventType | "auto_claim";
  event: WakeEvent;
}

export interface WakeBatch {
  room_id: string;
  employee_id: string;
  from_seq: number;
  to_seq: number;
  events: WakeEvent[];
  hop_number: number;
  turn_id: string;
}

export interface ChainState {
  room_id: string;
  active_chain_id: string;
  hop_count: number;
  last_human_seq: number;
  last_state_change_seq: number;
  idle_chat_turns: number;
  tripped_reason?: string;
}

export interface WakeBreakersConfig {
  max_autonomous_hops: number;
  max_idle_pair_turns: number;
  max_review_rounds: number;
  max_wakes_per_minute_per_room: number;
  burst: number;
  /** ROOM_RATE_LIMIT defers the wake instead of tripping the breaker. */
  transient_rate_limit?: boolean;
}

export const DEFAULT_BREAKERS: WakeBreakersConfig = {
  max_autonomous_hops: 8,
  max_idle_pair_turns: 3,
  max_review_rounds: 3,
  max_wakes_per_minute_per_room: 12,
  burst: 4,
};
