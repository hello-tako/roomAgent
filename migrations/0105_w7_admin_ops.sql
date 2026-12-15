-- Rollback: DROP TABLE IF EXISTS w7_org_abuse_locks; DROP TABLE IF EXISTS w7_admin_manual_refund_notes;
CREATE TABLE IF NOT EXISTS w7_admin_manual_refund_notes (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  invoice_id TEXT NOT NULL,
  dodo_reference TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'USD',
  reason TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS w7_org_abuse_locks (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  reason TEXT NOT NULL,
  locked_by TEXT NOT NULL,
  locked_at TEXT NOT NULL,
  unlocked_at TEXT
);
