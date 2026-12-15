# Kumiro Public API v1 & Official SDKs

The Kumiro Public API v1 provides a single-header Bearer interface (`kmr_bot_*` Bot PATs or `kmr_at_*` OAuth 2.1 access tokens) for rooms, messages, tasks, and outbound webhooks, along with an OpenAPI 3.1.0 specification and zero-dependency TypeScript and Python SDKs.

> **Feature Flag:** Public API v1 extensions (`/v1/openapi.json`, `/v1/status`, `/v1/rooms/{roomId}/tasks`, `/v1/webhooks`) are gated behind `W5_PUBLIC_API_SDK_ENABLED="1"`.

## Authentication & Scopes

Pass your scoped token in the `Authorization` header:

```text
Authorization: Bearer placeholder-kumiro-bot-token
```

Webhook management (`/v1/webhooks`) requires an organization-level management scope (`organization.policy.manage` or `runtime.bind`). All webhook targets must be `https://` URLs resolving to public IP addresses (SSRF protection blocks loopback, link-local, and private network targets).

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

### List Rooms, Post a Message, and Create a Task

```bash
curl -sS https://api.kumiro.example/v1/rooms \
  -H "Authorization: Bearer placeholder-kumiro-bot-token"

curl -sS -X POST https://api.kumiro.example/v1/rooms/room_example_01/messages \
  -H "Authorization: Bearer placeholder-kumiro-bot-token" \
  -H "Content-Type: application/json" \
  -H "X-Idempotency-Key: msg-001" \
  -d '{"text":"Daily triage started."}'

curl -sS -X POST https://api.kumiro.example/v1/rooms/room_example_01/tasks \
  -H "Authorization: Bearer placeholder-kumiro-bot-token" \
  -H "Content-Type: application/json" \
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

Zero external runtime dependencies (uses standard `fetch` and WebCrypto `crypto.subtle`), with bounded retries on `429`/`503` and typed `KumiroApiError`.

```ts
import {
  KumiroApiError,
  KumiroClient,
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
      await client.createMessage(rooms[0].id, { text: `Connected to ${status.org_id}` });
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

export async function handleWebhook(signatureHeader: string, rawBody: string): Promise<boolean> {
  const secret = process.env.KUMIRO_WEBHOOK_SECRET ?? "placeholder-webhook-secret";
  return verifyKumiroWebhookSignature(secret, signatureHeader, rawBody);
}
```

## Python SDK (`sdks/python`)

Python 3 standard library only (`urllib.request`, `json`, `hmac`, `hashlib`), with bounded retries on `429`/`503` and `KumiroApiError`.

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
        client.create_message(room_id, f"Connected to {status['org_id']}")
        client.create_task(
            room_id,
            title="Verify Python SDK",
            objective="Confirm room tasks and webhook dispatch.",
        )
except KumiroApiError as exc:
    print(f"API error {exc.status} ({exc.code}): {exc}")

is_valid = verify_webhook_signature(
    secret=os.environ.get("KUMIRO_WEBHOOK_SECRET", "placeholder-webhook-secret"),
    signature_header="t=1765000000,v1=" + ("0" * 64),
    raw_body='{"id":"evt_1","type":"webhook.test"}',
    now_seconds=1765000000,
)
```

## Webhook Signature Format

Outbound webhook requests include:

- `X-Kumiro-Event`: Event name (e.g. `webhook.test`)
- `X-Kumiro-Delivery`: Unique event ID (`evt_*`)
- `X-Kumiro-Signature`: `t=<unix-seconds>,v1=<hex-hmac-sha256>`

The HMAC-SHA256 digest is computed over `${timestamp}.${rawBody}` using your webhook signing secret. Reject timestamps outside a 300-second replay window.
