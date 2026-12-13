/** Room timeline event as the console renders it (normalized from the API's `{type, seq, data}`). */
export interface RoomEvent {
  id: string;
  seq: number;
  room_id: string;
  type: string;
  actor_type: "human" | "agent" | "system";
  actor_id: string;
  actor_name?: string;
  body?: string;
  payload?: Record<string, unknown>;
  created_at: string;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  actor_type: "human" | "agent" | "system";
  actor_name: string;
  action: string;
  target: string;
  outcome: "allowed" | "blocked" | "tripped";
  metadata: string;
}

export interface Invoice {
  id: string;
  date: string;
  plan_label: string;
  amount_label: string;
  status: "paid" | "trial" | "refunded";
}

export interface WorkspaceMember {
  id: string;
  name: string;
  email: string;
  role: "owner" | "admin" | "reviewer";
  status: "active" | "invited";
}

export interface McpToken {
  id: string;
  label: string;
  prefix: string;
  scopes: string[];
  created_at: string;
  last_used_at: string;
}

export interface AgentSession {
  id: string;
  employee_id: string;
  client: string;
  room_id: string;
  connected_at: string;
  scopes: string[];
}

export interface ConsoleNotification {
  id: string;
  title: string;
  body: string;
  time: string;
  read: boolean;
  href: string;
}
