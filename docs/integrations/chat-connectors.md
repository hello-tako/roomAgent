# Kumiro Two-Way Chat Connectors (W5-1)

Kumiro chat connectors link a room and an active room agent (`employee_id`) to external messaging channels so authorized participants can converse with agents and receive outbound updates.

All chat connector routes are gated behind `W5_CHAT_CONNECTORS_ENABLED=1` and require `WEBHOOK_ENCRYPTION_KEY` (16+ characters) for fail-closed AES-GCM secret encryption at rest.

## Supported Channels

| Channel    | Inbound Verification Headers                                                       | Outbound Target                                                     |
| :--------- | :--------------------------------------------------------------------------------- | :------------------------------------------------------------------ |
| `slack`    | `x-slack-request-timestamp` (<= 300s) + `x-slack-signature: v0=<hmac-sha256>`      | `https://slack.com/api/chat.postMessage` (or custom `outbound_url`) |
| `discord`  | `x-signature-timestamp` (<= 300s) + `x-signature-ed25519` (Ed25519 or HMAC-SHA256) | `https://discord.com/api/v10/channels/{id}/messages`                |
| `telegram` | `x-telegram-bot-api-secret-token`                                                  | `https://api.telegram.org/bot.../sendMessage`                       |
| `line`     | `x-line-signature: <base64 hmac-sha256>`                                           | `https://api.line.me/v2/bot/message/push`                           |
| `teams`    | `x-teams-signature: sha256=<hmac-sha256>` (+ optional `x-teams-timestamp`)         | HTTPS Teams webhook or `outbound_url`                               |
| `email`    | `x-kumiro-timestamp` (<= 300s) + `x-kumiro-email-signature: sha256=<hmac-sha256>`  | HTTPS relay `outbound_url`                                          |

## Configuration API

Human org/room managers configure connectors for a room:

- `GET /orgs/:orgId/rooms/:roomId/chat-connectors` — List connectors (`secret_hint` masked; plaintext secrets are never returned).
- `POST /orgs/:orgId/rooms/:roomId/chat-connectors` — Create or upsert a connector.
- `DELETE /orgs/:orgId/rooms/:roomId/chat-connectors/:connectorId` — Remove a connector.
- `GET /orgs/:orgId/rooms/:roomId/chat-connectors/:connectorId/events` — Inspect inbound and outbound delivery logs.
- `POST /orgs/:orgId/rooms/:roomId/chat-connectors/:connectorId/send` — Deliver an outbound message (SSRF-checked HTTPS target).

### Example Setup Request

```json
POST /orgs/org_00000000000000000000000000000001/rooms/room_00000000000000000000000000000001/chat-connectors
{
  "channel": "slack",
  "external_target_id": "C0123456789",
  "employee_id": "emp_00000000000000000000000000000001",
  "secret": "placeholder-slack-signing-secret",
  "wake_policy": "allowlist",
  "sender_allowlist": ["U_MANAGER_1"]
}
```

## Wake-Up Policies (`evaluateWakePolicy`)

Inbound messages are deduplicated via `(connector_id, 'inbound', external_event_id)` and evaluated before waking the room agent:

- `none`: `woke_agent = false`; logs the external message in room activity without triggering an agent turn.
- `allowlist` (default): `woke_agent = true` only when the normalized `sender_id` appears in `sender_allowlist` and `mentions_agent !== false`.
- `room_managers`: `woke_agent = true` only when `sender_id` maps to an active org owner/admin or appears in `sender_allowlist`.
- `all_mentions`: `woke_agent = true` whenever `mentions_agent !== false`.

## Channel Setup Notes

### Slack

1. Create a Slack App and enable **Event Subscriptions** pointing to `https://api.kumiro.example/v1/connectors/chat/slack/{connectorId}/inbound`.
2. Copy your Slack Signing Secret (use `placeholder-slack-signing-secret` in local tests) into `secret`.
3. Subscribe to `app_mention` and/or `message.channels`.

### Discord

1. Set your Interactions Endpoint URL to `https://api.kumiro.example/v1/connectors/chat/discord/{connectorId}/inbound`.
2. Configure `secret` with either the 32-byte (64 hex chars) Ed25519 application public key or a shared HMAC test secret (e.g. `placeholder-discord-secret`).

### Telegram

1. Configure a webhook with `secret_token` (`placeholder-telegram-secret-token`) pointing to `https://api.kumiro.example/v1/connectors/chat/telegram/{connectorId}/inbound`.
2. Kumiro verifies `x-telegram-bot-api-secret-token` in constant time.

### LINE

1. Set the LINE Messaging API webhook URL to `https://api.kumiro.example/v1/connectors/chat/line/{connectorId}/inbound`.
2. Store the Channel Secret (e.g. `placeholder-line-channel-secret`); Kumiro validates `x-line-signature` against `base64(HMAC-SHA256(secret, rawBody))`.

### Microsoft Teams

1. Configure your Teams outgoing webhook or Bot relay to send `x-teams-signature: sha256=<hex>` to `https://api.kumiro.example/v1/connectors/chat/teams/{connectorId}/inbound`.
2. Optionally include `x-teams-timestamp` (unix seconds within 300s) signed as `${ts}:${rawBody}`.

### Email Inbound Relay

1. Configure your inbound MX/SMTP relay (e.g. `inbound@kumiro.example`) to POST JSON (`from`, `subject`, `message_id`, `text_body`, optional `in_reply_to`) to `https://api.kumiro.example/v1/connectors/chat/email/{connectorId}/inbound`.
2. Sign `${x-kumiro-timestamp}:${rawBody}` with `placeholder-email-relay-secret` and send `x-kumiro-timestamp` and `x-kumiro-email-signature: sha256=<hex>`.
