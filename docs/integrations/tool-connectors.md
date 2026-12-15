# Kumiro Tool & Automation Connectors (W5-2)

Kumiro tool connectors integrate rooms with external engineering, design, knowledge, and automation systems.

All tool connector routes are gated behind `W5_TOOL_CONNECTORS_ENABLED=1` and require `WEBHOOK_ENCRYPTION_KEY` (16+ characters) to store credentials encrypted at rest.

## Supported Providers

| Provider  | Supported Modes                           | Notes                                                                     |
| :-------- | :---------------------------------------- | :------------------------------------------------------------------------ |
| `github`  | `read_only`, `read_write`, `webhook_only` | Verifies `x-hub-signature-256` or `x-kumiro-signature`                    |
| `gitlab`  | `read_only`, `read_write`, `webhook_only` | Verifies `x-gitlab-token` or `x-kumiro-signature`                         |
| `linear`  | `read_only`, `read_write`, `webhook_only` | Verifies `x-kumiro-signature`                                             |
| `jira`    | `read_only`, `read_write`, `webhook_only` | Verifies `x-kumiro-signature`                                             |
| `notion`  | `read_only`, `read_write`, `webhook_only` | Verifies `x-kumiro-signature`                                             |
| `gdrive`  | `read_only`, `read_write`, `webhook_only` | Verifies `x-kumiro-signature`                                             |
| `figma`   | **`read_only` ONLY**                      | Write modes and outbound write syncs are rejected (`403 FIGMA_READ_ONLY`) |
| `webhook` | `read_only`, `read_write`, `webhook_only` | SSRF-protected HTTPS outbound URL                                         |
| `zapier`  | `read_only`, `read_write`, `webhook_only` | SSRF-protected HTTPS Zapier catch hook                                    |
| `make`    | `read_only`, `read_write`, `webhook_only` | SSRF-protected HTTPS Make webhook                                         |

## Security Guarantees

1. **Figma Strictly Read-Only**: Creating a `figma` connector with `mode` other than `read_only`, or invoking `/sync` with `direction: "outbound"` or `operation: "write"`, fails with `403 FIGMA_READ_ONLY`.
2. **SSRF Protection**: Outbound URLs (`target_ref` for webhook/zapier/make, URL `target_ref` on any provider, `config.outbound_url`, or `sync.outbound_url`) must be `https://` and must not target `localhost`, `127.0.0.1`, `10.*`, `172.16-31.*`, `192.168.*`, `169.254.*`, or private IPv6 addresses.
3. **Fail-Closed Secrets**: Secrets are AES-GCM encrypted via `WEBHOOK_ENCRYPTION_KEY` (`503 WEBHOOK_ENCRYPTION_UNCONFIGURED` if missing). Only masked `secret_hint` values are returned.
4. **Replay Deduplication**: Inbound deliveries deduplicate on `(connector_id, 'inbound', external_delivery_id)`.

## API Endpoints

- `GET /orgs/:orgId/rooms/:roomId/tool-connectors` — List connectors for a room.
- `POST /orgs/:orgId/rooms/:roomId/tool-connectors` — Create a tool connector (human manager required).
- `DELETE /orgs/:orgId/rooms/:roomId/tool-connectors/:connectorId` — Delete a tool connector.
- `POST /orgs/:orgId/rooms/:roomId/tool-connectors/:connectorId/sync` — Trigger a read sync (`inbound`) or signed outbound webhook/mutation (`outbound`).
- `GET /orgs/:orgId/rooms/:roomId/tool-connectors/:connectorId/deliveries` — List delivery summaries (`w5_tool_sync_deliveries`).
- `POST /v1/connectors/tools/:provider/:connectorId/inbound` — Unauthenticated signed inbound webhook endpoint.

## Example Setup Payloads

### Zapier / Make Automation Hook

```json
POST /orgs/org_00000000000000000000000000000001/rooms/room_00000000000000000000000000000001/tool-connectors
{
  "provider": "zapier",
  "mode": "webhook_only",
  "target_ref": "https://hooks.kumiro.example/zapier/catch/123",
  "secret": "placeholder-zapier-signing-secret"
}
```

### Figma (Read-Only)

```json
POST /orgs/org_00000000000000000000000000000001/rooms/room_00000000000000000000000000000001/tool-connectors
{
  "provider": "figma",
  "mode": "read_only",
  "target_ref": "placeholder-figma-file-key",
  "secret": "placeholder-figma-readonly-token"
}
```
