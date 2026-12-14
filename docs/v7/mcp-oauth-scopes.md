# MCP OAuth scope policy

## Request and consent

The authorization server **rejects unknown scopes** with HTTP 400 `invalid_scope`.
A typo in a mixed request such as `room.read example.unknown` fails the whole
request so clients can correct it. Scope names are case-sensitive and come from
`scopes_supported` in discovery. Wildcards are unsupported. Duplicate names count
once. New OAuth registrations default to `room.read` when initial scope is omitted.
Pre-patch registrations retain `room.read room.message.send` for omitted scope,
subject to consent and current permissions. Existing explicit grants remain binding.
PAT issuance and hosted runner authorization retain their own permission checks.
An explicit empty scope
or empty consent selection fails. See [RFC 6749 §3.3](https://www.rfc-editor.org/rfc/rfc6749#section-3.3)
and [§5.2](https://www.rfc-editor.org/rfc/rfc6749#section-5.2).

For browser authorization the server keeps the original request in a pending
grant bound to the client, S256 challenge and redirect URI. Use a fresh PKCE
verifier for each authorization. Device authorization stores the request with
the device code. Approval can only narrow either request. The console sends
`scope` as a space-delimited request and `scopes` as the approved list. Direct
authenticated approvals that provide only the list use it for both. Approving
without a separate list accepts the requested set.

The grant is the intersection of requested, approved, employee and approver
permissions. Exchange rechecks both actors and can narrow further if the client
supplies `scope`. An empty intersection fails. The token response reports the
actual grant in `scope`. Both tokens store that grant.

## Refresh and use

Omitting `scope` on refresh retains the previous grant subject to current
permissions. An explicit subset narrows both tokens for subsequent rotations.
A request outside the previous grant fails with `invalid_scope` before rotation,
so the client can retry with the same refresh token. See
[RFC 6749 §6](https://www.rfc-editor.org/rfc/rfc6749#section-6).

`GET /v1/me` returns the effective scopes as a sorted array after applying current
actor permissions. For example, `room.read room.message.send` allows `room_say`
but excludes `task_create`. A valid bearer without a required scope receives
HTTP 403 and `WWW-Authenticate: Bearer error="insufficient_scope"` under
[RFC 6750 §3.1](https://www.rfc-editor.org/rfc/rfc6750#section-3.1). REST exposes
`error.code` and MCP uses JSON-RPC `error.data.code` for the same error name.
