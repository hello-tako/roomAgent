-- Rollback: DROP TABLE IF EXISTS v14_audit_chain;
-- V14 lane F (F6): tamper-evident audit hash chain for GitHub-driven actions. Written only when KUMIRO_V14_AUDIT_CHAIN=1.
-- One chain per scope (chain_id); seq is dense from 1, so a concurrent append loses on the primary key and retries.
CREATE TABLE IF NOT EXISTS v14_audit_chain (
  chain_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  at INTEGER NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (chain_id, seq)
);
