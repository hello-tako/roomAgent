-- Durable idempotency claims for connector side effects.
-- A claim is finalized even when the remote response is ambiguous; retrying the same
-- delivery ID must not issue a second external request. A new delivery ID is required
-- for an intentional retry after a failed or uncertain attempt.
CREATE UNIQUE INDEX IF NOT EXISTS uq_w5_connectors_org_id_id
  ON w5_tool_connectors(org_id, id);

CREATE TABLE IF NOT EXISTS w5_tool_sync_delivery_claims (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  connector_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  external_delivery_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('processing', 'finished', 'uncertain')),
  owner_token TEXT NOT NULL,
  lease_until_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (connector_id, direction, external_delivery_id),
  FOREIGN KEY (org_id, connector_id)
    REFERENCES w5_tool_connectors(org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_w5_sync_claim_org_state
  ON w5_tool_sync_delivery_claims(org_id, state, lease_until_ms);
