# Kumiro Public API v1 & Official SDKs

The Kumiro Public API v1 provides a single-header Bearer interface (`kmr_bot_*` Bot PATs or `kmr_at_*` OAuth 2.1 access tokens) for rooms, messages, tasks, and outbound webhooks, along with an OpenAPI 3.1.0 specification and zero-dependency TypeScript and Python SDKs.

> **Feature Flag:** Public API v1 endpoints (`/v1/openapi.json`, `/v1/status`, `/v1/me`, `/v1/rooms`, `/v1/rooms/{roomId}/messages`, `/v1/rooms/{roomId}/tasks`, `/v1/webhooks*`) and Bot PAT management (`/orgs/{orgId}/tokens*`) are active when `W5_PUBLIC_API_SDK_ENABLED="1"` (even while `V7_GATEWAY_ENABLED="0"`).

## Authentication & Scopes

Pass your scoped token in the `Authorization` header:

```text
Authorization: Bearer placeholder-kumiro-bot-token
```

Webhook management (`/v1/webhooks`) requires an organization-level management scope (`organization.policy.manage` or `runtime.bind`). All webhook targets must be `https://` URLs resolving to public IP addresses via DNS-over-HTTPS (SSRF protection blocks loopback, link-local, and private network targets).

## OpenAPI 3.1.0 Specification

Fetch the machine-readable schema directly from the API:

```bash
curl -sS https://api.kumiro.example/v1/openapi.json | jq '.openapi, (.paths | keys)'
```

## curl Examples

### Check API Status & Principal

```bash
curl -sS https://api.kumiro.example/v1/status \
  -H "Authorization: Bearer placeholder-kumiro-bot-token"

curl -sS https://api.kumiro.example/v1/me \
  -H "Authorization: Bearer placeholder-kumiro-bot-token"
```

### List Rooms, Read/Post Messages, and Create a Task

```bash
curl -sS https://api.kumiro.example/v1/rooms \
  -H "Authorization: Bearer placeholder-kumiro-bot-token"

curl -sS "https://api.kumiro.example/v1/rooms/room_example_01/messages?limit=20&after_seq=0" \
  -H "Authorization: Bearer placeholder-kumiro-bot-token"

curl -sS -X POST https://api.kumiro.example/v1/rooms/room_example_01/messages \
  -H "Authorization: Bearer placeholder-kumiro-bot-token" \
  -H "Content-Type: application/json" \
  -H "X-Idempotency-Key: msg-001" \
  -d '{"text":"Daily triage started."}'

curl -sS -X POST https://api.kumiro.example/v1/rooms/room_example_01/tasks \
  -H "Authorization: Bearer placeholder-kumiro-bot-token" \
  -H "Content-Type: application/json" \
  -H "X-Idempotency-Key: task-001" \
  -d '{"title":"Audit release notes","objective":"Verify changelog links before tagging."}'
```

### Manage & Test Webhooks

```bash
curl -sS -X POST https://api.kumiro.example/v1/webhooks \
  -H "Authorization: Bearer placeholder-kumiro-bot-token" \
  -H "Content-Type: application/json" \
  -d '{"name":"Release Events","target_url":"https://hooks.kumiro.example/kumiro","events":["room.message","task.updated"]}'

curl -sS -X POST https://api.kumiro.example/v1/webhooks/whk_example_01/test \
  -H "Authorization: Bearer placeholder-kumiro-bot-token"
```

## TypeScript SDK (`sdks/typescript`)

Zero external runtime dependencies (uses standard `fetch` and WebCrypto `crypto.subtle`), with bounded retries on `429`/`503` (automatically attaching a per-call UUID `X-Idempotency-Key` on `createMessage` and `createTask`, and never retrying non-idempotent `POST` calls without `X-Idempotency-Key`), safe `204`/empty-body handling, and typed `KumiroApiError`.

```ts
import {
  KumiroApiError,
  KumiroClient,
  verifyKumiroConnectorSignature,
  verifyKumiroWebhookSignature,
} from "../../sdks/typescript/src/index";

const client = new KumiroClient({
  baseUrl: "https://api.kumiro.example",
  token: process.env.KUMIRO_API_TOKEN ?? "placeholder-kumiro-bot-token",
  maxRetries: 2,
});

async function main() {
  try {
    const status = await client.getStatus();
    const { rooms } = await client.listRooms();
    if (rooms[0]) {
      const history = await client.listRoomMessages(rooms[0].id, { limit: 25, afterSeq: 0 });
      await client.createMessage(rooms[0].id, {
        text: `Connected to ${status.org_id} (${history.events.length} events)`,
      });
      await client.createTask(rooms[0].id, {
        title: "Verify SDK integration",
        objective: "Confirm task creation and webhook signatures.",
      });
    }
  } catch (err) {
    if (err instanceof KumiroApiError) {
      console.error(`API error ${err.status} (${err.code}): ${err.message}`);
    }
    throw err;
  }
}

export async function handlePublicWebhook(
  signatureHeader: string,
  rawBody: string,
): Promise<boolean> {
  const secret = process.env.KUMIRO_WEBHOOK_SECRET ?? "placeholder-webhook-secret";
  return verifyKumiroWebhookSignature(secret, signatureHeader, rawBody);
}

export async function handleConnectorOutbound(
  signatureHeader: string,
  timestampHeader: string,
  rawBody: string,
): Promise<boolean> {
  const secret = process.env.KUMIRO_CONNECTOR_SECRET ?? "placeholder-connector-secret";
  return verifyKumiroConnectorSignature(secret, signatureHeader, timestampHeader, rawBody);
}
```

## Python SDK (`sdks/python`)

Python 3 standard library only (`urllib.request`, `json`, `hmac`, `hashlib`, `uuid`), with bounded idempotent retries on `429`/`503` and `KumiroApiError`.

```python
import os
from kumiro_sdk import KumiroApiError, KumiroClient, verify_webhook_signature

client = KumiroClient(
    base_url="https://api.kumiro.example",
    token=os.environ.get("KUMIRO_API_TOKEN", "placeholder-kumiro-bot-token"),
    max_retries=2,
)

try:
    status = client.get_status()
    rooms = client.list_rooms()["rooms"]
    if rooms:
        room_id = rooms[0]["id"]
        history = client.list_room_messages(room_id, limit=25, after_seq=0)
        client.create_message(room_id, f"Connected to {status['org_id']} ({len(history['events'])} events)")
        client.create_task(
            room_id,
            title="Verify Python SDK",
            objective="Confirm room tasks and webhook dispatch.",
        )
except KumiroApiError as exc:
    print(f"API error {exc.status} ({exc.code}): {exc}")

is_valid_webhook = verify_webhook_signature(
    secret=os.environ.get("KUMIRO_WEBHOOK_SECRET", "placeholder-webhook-secret"),
    signature_header="t=1765000000,v1=" + ("0" * 64),
    raw_body='{"id":"evt_1","type":"webhook.test"}',
    now_seconds=1765000000,
)

is_valid_connector = verify_webhook_signature(
    secret=os.environ.get("KUMIRO_CONNECTOR_SECRET", "placeholder-connector-secret"),
    signature_header="sha256=" + ("0" * 64),
    timestamp_header="1765000000",
    raw_body='{"text":"hello"}',
    now_seconds=1765000000,
)
```

## Webhook & Connector Signature Formats

### Public API v1 Webhooks (`/v1/webhooks`)

Outbound Public API webhook requests include:

- `X-Kumiro-Event`: Event name (e.g. `room.message`, `task.updated`, `task.completed`, `webhook.test`)
- `X-Kumiro-Delivery`: Unique event ID (`evt_*`)
- `X-Kumiro-Signature`: `t=<unix-seconds>,v1=<hex-hmac-sha256>`

The HMAC-SHA256 digest is computed over `${timestamp}.${rawBody}` using your webhook signing secret. Verify with `verifyKumiroWebhookSignature(secret, sigHeader, rawBody)` (TS) or `verify_webhook_signature(secret, sig_header, raw_body)` (Python).

### Chat & Tool Connector Outbound Syncs

Outbound chat and tool connector requests include:

- `X-Kumiro-Timestamp`: `<unix-seconds>`
- `X-Kumiro-Signature`: `sha256=<hex-hmac-sha256>`

Verify with `verifyKumiroConnectorSignature(secret, sigHeader, tsHeader, rawBody)` (or `verifyKumiroWebhookSignature(secret, sigHeader, rawBody, { timestampHeader: tsHeader })`) in TypeScript, and `verify_webhook_signature(secret, sig_header, raw_body, timestamp_header=ts_header)` (or `kumiro_sdk.client.verify_connector_signature`) in Python. Timestamps outside the 300-second replay window (or non-finite tolerances/timestamps) are rejected.
