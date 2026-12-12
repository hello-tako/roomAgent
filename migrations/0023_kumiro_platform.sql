-- Empty allowlist: only an authorized operator may bootstrap the first administrator.
INSERT OR IGNORE INTO permissions(code, description) VALUES ('platform.admin','Manage platform metadata; requires independent Access identity and platform allowlist');
CREATE TABLE platform_admins(email TEXT PRIMARY KEY COLLATE NOCASE CHECK(email=lower(trim(email))), created_at TEXT NOT NULL);
CREATE TABLE platform_org_controls(org_id TEXT PRIMARY KEY REFERENCES organizations(id), locked INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0,1)), signup INTEGER NOT NULL DEFAULT 1 CHECK(signup IN (0,1)), memory INTEGER NOT NULL DEFAULT 1 CHECK(memory IN (0,1)), dag INTEGER NOT NULL DEFAULT 1 CHECK(dag IN (0,1)));
CREATE TABLE platform_waitlist(id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE COLLATE NOCASE,company TEXT NOT NULL,note TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),created_at TEXT NOT NULL);
CREATE TABLE platform_rate_window(bucket TEXT NOT NULL,window INTEGER NOT NULL,hits INTEGER NOT NULL,PRIMARY KEY(bucket,window));
CREATE INDEX platform_rate_gc ON platform_rate_window(window);
CREATE TABLE platform_audit(id TEXT PRIMARY KEY,org_id TEXT REFERENCES organizations(id),actor TEXT NOT NULL,action TEXT NOT NULL,target TEXT NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL,idem TEXT NOT NULL,payload_hash TEXT NOT NULL,UNIQUE(actor,idem));
CREATE INDEX platform_audit_time ON platform_audit(created_at,id);
CREATE TABLE platform_health_hour(hour INTEGER PRIMARY KEY,signature_errors INTEGER NOT NULL DEFAULT 0,api_errors INTEGER NOT NULL DEFAULT 0);
-- Invited Access identities can create at most one first workspace; role/org creation is atomic.
CREATE TABLE platform_first_workspaces(user_id TEXT PRIMARY KEY REFERENCES human_users(id),org_id TEXT NOT NULL UNIQUE REFERENCES organizations(id));
