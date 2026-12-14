-- G3: Server-side chat app bridges (Telegram, Slack, Discord, Zalo OA)

CREATE TABLE IF NOT EXISTS chat_app_bridges (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  room_id TEXT NOT NULL REFERENCES rooms (id),
  employee_id TEXT NOT NULL REFERENCES employees (id),
  platform TEXT NOT NULL CHECK (platform IN ('telegram', 'slack', 'discord', 'zalo')),
  external_channel_id TEXT NOT NULL,
  bot_token_enc TEXT NOT NULL,
  webhook_secret_enc TEXT NOT NULL,
  bot_token_hint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, platform, external_channel_id, employee_id)
);

CREATE INDEX IF NOT EXISTS chat_app_bridges_room_idx
  ON chat_app_bridges (org_id, room_id, status);
