# Kumiro Two-Way Chat Connectors (W5-1)

Kumiro chat connectors link a room and an active room agent (`employee_id`) to external messaging channels so authorized participants can converse with agents and receive outbound updates.

All chat connector routes are gated behind `W5_CHAT_CONNECTORS_ENABLED=1` and require `WEBHOOK_ENCRYPTION_KEY` (16+ characters) for fail-closed AES-GCM secret encryption at rest.

## Supported Channels

| Channel    | Inbound Verification Headers                                                                                                        | Outbound Target                                                     |
| :--------- | :---------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------ |
| `slack`    | `x-slack-request-timestamp` (<= 300s) + `x-slack-signature: v0=<hmac-sha256>`                                                       | `https://slack.com/api/chat.postMessage` (or custom `outbound_url`) |
| `discord`  | `x-signature-timestamp` (<= 300s) + `x-signature-ed25519` (Ed25519 or HMAC-SHA256)                                                  | `https://discord.com/api/v10/channels/{id}/messages`                |
| `telegram` | `x-telegram-bot-api-secret-token`                                                                                                   | `https://api.telegram.org/bot.../sendMessage`                       |
| `line`     | `x-line-signature: <base64 hmac-sha256>`                                                                                            | `https://api.line.me/v2/bot/message/push`                           |
| `teams`    | `x-teams-signature: sha256=<hmac-sha256>` or `Authorization: HMAC <base64>` (+ optional `x-teams-timestamp` / `x-kumiro-timestamp`) | HTTPS Teams webhook or `outbound_url`                               |
| `email`    | `x-kumiro-timestamp` (<= 300s) + `x-kumiro-email-signature: sha256=<hmac-sha256>`                                                   | HTTPS relay `outbound_url`                                          |

## Configuration API

Human org/room managers configure connectors for a room:

- `GET /orgs/:orgId/rooms/:roomId/chat-connectors` — List connectors (`secret_hint` masked; plaintext secrets are never returned).
- `POST /orgs/:orgId/rooms/:roomId/chat-connectors` — Create or upsert a connector.
- `DELETE /orgs/:orgId/rooms/:roomId/chat-connectors/:connectorId` — Remove a connector.
- `GET /orgs/:orgId/rooms/:roomId/chat-connectors/:connectorId/events` — Inspect inbound and outbound delivery logs.
- `POST /orgs/:orgId/rooms/:roomId/chat-connectors/:connectorId/send` — Deliver an outbound message (SSRF-checked HTTPS target; supplying a custom `outbound_url` override requires a human org/room manager, strips provider `Authorization` headers, and signs `outbound:${ts}:${body}` in `x-kumiro-outbound-signature: sha256=<hex>`).

### Dual Credentials (`signing_secret` + Optional `outbound_token`)

Many platforms verify inbound webhooks with a signing secret or Ed25519 public key while authenticating outbound API calls (`chat.postMessage`, Discord `/messages`, Telegram `/sendMessage`, LINE `/message/push`) with a separate bot token:

- `signing_secret` (alias `secret`, >= 8 chars): Used exclusively for `/inbound` webhook signature verification and domain-separated outbound `x-kumiro-outbound-signature` HMAC digests (`outbound:${ts}:${body}`).
- `outbound_token` (alias `bot_token`, optional, >= 8 chars): Encrypted alongside `signing_secret` inside `secret_enc` and used as `outbound_token ?? signing_secret` for outbound provider API delivery on `/send`.

### Example Setup Request

```json
POST /orgs/org_00000000000000000000000000000001/rooms/room_00000000000000000000000000000001/chat-connectors
{
  "channel": "slack",
  "external_target_id": "C0123456789",
  "employee_id": "emp_00000000000000000000000000000001",
  "signing_secret": "placeholder-slack-signing-secret",
  "outbound_token": "placeholder-slack-bot-token",
  "wake_policy": "allowlist",
  "sender_allowlist": ["U_MANAGER_1"]
}
```

## Target Binding & Wake-Up Policies (`evaluateWakePolicy`)

Inbound webhooks enforce active organization/room status, platform lock state (`403 ORG_LOCKED`), a strict 64 KiB UTF-8 byte body cap (`413 PAYLOAD_TOO_LARGE`), and `external_target_id` channel/chat/recipient binding (cross-channel or unauthorized DM events return `200 { "ok": true, "ignored": true, "reason": "TARGET_MISMATCH" }` without posting to the room).

Valid messages are deduplicated via `(connector_id, 'inbound', external_event_id)` (allowing webhook retries when a prior room delivery recorded `status = 'rejected'`) and evaluated before waking ONLY the bound `employee_id` (`mentionsJson: [employee_id]`):

- `none`: `woke_agent = false`; logs the external message in room activity without triggering any agent turn.
- `allowlist` (default): `woke_agent = true` only when the immutable normalized `sender_id` appears in `sender_allowlist` and the message mentions the agent (or sets `mentions_agent: true`).
- `room_managers`: `woke_agent = true` only when `sender_id` maps to an active org owner/admin or appears in `sender_allowlist`.
- `all_mentions`: `woke_agent = true` only when an explicit mention signal is present (`mentionsAgent === true`).

## Channel Setup Notes

### Slack

1. Create a Slack App and enable **Event Subscriptions** pointing to `https://api.kumiro.example/v1/connectors/chat/slack/{connectorId}/inbound`.
2. Copy your Slack Signing Secret (use `placeholder-slack-signing-secret` in local tests) into `secret`.
3. Subscribe to `app_mention` and/or `message.channels`.

### Discord

1. Set your Interactions Endpoint URL to `https://api.kumiro.example/v1/connectors/chat/discord/{connectorId}/inbound`.
2. Configure `secret` with either the 32-byte (64 hex chars) Ed25519 application public key or a shared HMAC test secret (e.g. `placeholder-discord-secret`).

### Telegram

1. Configure a webhook with `secret_token` (`placeholder-telegram-secret-token`) pointing to `https://api.kumiro.example/v1/connectors/chat/telegram/{connectorId}/inbound`, and supply your Telegram Bot token via `outbound_token` (`placeholder-telegram-bot-token`) for outbound `/sendMessage` delivery.
2. Kumiro verifies `x-telegram-bot-api-secret-token` in constant time, verifies `message.chat.id` against `external_target_id`, and matches `sender_allowlist` strictly against immutable numeric `message.from.id` when present.

### LINE

1. Set the LINE Messaging API webhook URL to `https://api.kumiro.example/v1/connectors/chat/line/{connectorId}/inbound`.
2. Store the Channel Secret in `signing_secret` (e.g. `placeholder-line-channel-secret`) and optional Channel Access Token in `outbound_token` (e.g. `placeholder-line-access-token`); Kumiro validates `x-line-signature` against `base64(HMAC-SHA256(signing_secret, rawBody))` and processes all batched `events[]` sequentially.

### Microsoft Teams

1. Configure your Teams outgoing webhook or Bot relay to send either native `Authorization: HMAC <base64>` or `x-teams-signature: sha256=<hex>` to `https://api.kumiro.example/v1/connectors/chat/teams/{connectorId}/inbound`.
2. Optionally include `x-teams-timestamp` (or `x-kumiro-timestamp`, unix seconds within 300s) signed as `${ts}:${rawBody}`.

### Email Inbound Relay

1. Configure your inbound MX/SMTP relay (e.g. `inbound@kumiro.example`) to POST JSON (`from`, `subject`, `message_id`, `text_body`, optional `in_reply_to`) to `https://api.kumiro.example/v1/connectors/chat/email/{connectorId}/inbound`.
2. Sign `${x-kumiro-timestamp}:${rawBody}` with `placeholder-email-relay-secret` and send `x-kumiro-timestamp` and `x-kumiro-email-signature: sha256=<hex>`.
