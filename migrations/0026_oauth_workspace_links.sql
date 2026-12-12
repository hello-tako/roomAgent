-- Explicit OAuth-to-workspace linking and session provenance.
-- Forward-only. OAuth never links by email and never creates a session without an owner link.
ALTER TABLE human_sessions ADD COLUMN oauth_identity_id TEXT REFERENCES oauth_identities(id);
ALTER TABLE human_sessions ADD COLUMN auth_source TEXT NOT NULL DEFAULT 'trusted_rpc'
  CHECK (auth_source IN ('trusted_rpc','cloudflare_access','oauth'));
CREATE UNIQUE INDEX human_sessions_oauth_identity
  ON human_sessions (oauth_identity_id) WHERE oauth_identity_id IS NOT NULL;

ALTER TABLE human_session_audit ADD COLUMN auth_source TEXT NOT NULL DEFAULT 'legacy'
  CHECK (auth_source IN ('legacy','trusted_rpc','cloudflare_access','oauth'));

CREATE TABLE oauth_workspace_links (
  oauth_identity_id TEXT NOT NULL REFERENCES oauth_identities(id),
  org_id TEXT NOT NULL REFERENCES organizations(id),
  linked_by_user_id TEXT NOT NULL REFERENCES human_users(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (oauth_identity_id, org_id)
);

CREATE TRIGGER oauth_workspace_links_owner
BEFORE INSERT ON oauth_workspace_links
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'OAUTH_LINK_DENIED')
  WHERE NOT EXISTS (
    SELECT 1
    FROM oauth_identities oi
    JOIN organizations o ON o.id = NEW.org_id
    WHERE oi.id = NEW.oauth_identity_id
      AND oi.user_id = NEW.linked_by_user_id
      AND o.created_by_user_id = NEW.linked_by_user_id
      AND o.status = 'active'
  );
END;

CREATE TRIGGER oauth_workspace_links_immutable
BEFORE UPDATE ON oauth_workspace_links
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'AUDIT_IMMUTABLE');
END;

CREATE TRIGGER oauth_workspace_links_no_delete
BEFORE DELETE ON oauth_workspace_links
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'AUDIT_IMMUTABLE');
END;
