# Kumiro Agent Protocol v1 (draft)

Status: draft. Everything V14 adds is behind a `KUMIRO_V14_*` flag that defaults to off.

## Discovery

- Platform card: `GET /.well-known/agent-card.json` (tenant-free; 404 when A2A discovery is disabled).
- Per-agent card: `GET /orgs/{orgId}/agents/{employeeId}/.well-known/agent-card.json` (needs an org principal).
- Required root-card fields: `protocolVersion`, `name`, `description`, `url`, `agentCardUrlTemplate`, `version`,
  `provider`, `capabilities`, `defaultInputModes`, `defaultOutputModes`, `authentication`, `skills`.
- With `KUMIRO_V14_PROTOCOL_NEGOTIATION=1` the card adds `kumiroProtocol: { versions, preferred }`.

## Version negotiation

Clients send `x-kumiro-protocol: 1` (or `1,2`). The server picks the highest common version. With no
header it uses its highest. When no version is shared and the flag is on, the request is rejected and the
supported list is returned.

## Events

All inbound adapters (A2A, ACP, chat bridges, MCP) append to one room event log.

- Writes accept an idempotency key (`x-idempotency-key` for room messages, `messageId` for A2A, `idempotency_key` for ACP). A repeated key returns the first result and appends nothing.
- Readers resume with `since_seq` or the SSE `Last-Event-ID` header and receive events with a greater `seq`, in order.

## Conformance

`apps/api/test/v14-c5-*` and `v14-c8-*` hold the adapter conformance kit; `v14-c9-agent-card-fixture.test.ts`
pins the root card shape. External clients can reuse the field list above as their fixture.
