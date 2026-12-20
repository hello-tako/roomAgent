-- Rollback: DROP TABLE IF EXISTS w4_support_tickets;
CREATE TABLE IF NOT EXISTS w4_support_tickets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  channel TEXT NOT NULL CHECK (channel IN ('slack', 'discord', 'telegram', 'line', 'email', 'web')),
  requester_ref TEXT NOT NULL,
  subject TEXT NOT NULL,
  draft_reply TEXT NOT NULL DEFAULT '',
  final_reply TEXT,
  approval_status TEXT NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('pending', 'approved', 'rejected', 'sent')),
  approved_by TEXT,
  sla_due_at TEXT NOT NULL,
  sla_breached INTEGER NOT NULL DEFAULT 0 CHECK (sla_breached IN (0, 1)),
  assigned_employee_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
