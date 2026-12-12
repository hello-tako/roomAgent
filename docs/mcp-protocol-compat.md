# Experimental read-only MCP profile

Kumiro's legacy SDK and coding tools have not been replaced. The optional
2026-07-28 profile lets a provisioned client discover one read-only tool and
verify **which employee and organization it is connected as**, without asking
for room context, history or any permission to act. The host computes those
opaque IDs for every request; the caller may not select another identity.

## Modes and operations

| Worker setting                                        | Modern behavior                                                               | Legacy behavior          |
| ----------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------ |
| Unset or any value except literal `enabled` (default) | Authorized current requests receive version refusal; no current tool executes | Genuine legacy unchanged |
| `MCP_2026_READONLY=enabled`                           | Authorized 2026-07-28 discovery, listing and own-identity tool                | Genuine legacy unchanged |

Discovery declares only `tools: {}`. The catalog has a single no-argument
tool. Its result is marked complete and contains the caller's `org_id` and
`employee_id` in both text and structured form. These are identity metadata,
not authority to act. No OAuth flow, URL discovery, A2A Agent Card, subscription,
public SSE stream, remote handoff, room read, artifact access, or mutation is
offered through this profile. An unsupported method does not fall through to a
legacy tool. This is implementation and test coverage for the listed subset,
**not a claim of complete protocol or third-party-client certification**.

Each modern request independently carries protocol version, client identity and
client capabilities under `params._meta`, plus `MCP-Protocol-Version`,
`Mcp-Method`, and (for a tool call) `Mcp-Name`. Send JSON with
`Accept: application/json, text/event-stream`. The profile replies with JSON;
it does not require an initialize handshake, create an MCP session, or cache a
user's prior discovery. Modern-only callers must stop if the revision is
unavailable. A deliberately dual-era client may start a separate **read-only**
legacy handshake at its configured origin. Never automatically replay a failed
business call or follow a fallback URL from a response.

The legacy `initialize` probes cover 2025-11-25, 2025-06-18, 2025-03-26,
2024-11-05 and 2024-10-07 against the installed SDK 1.32.2. These are wire
negotiation checks, not certification of every legacy tool at every revision.

## Mounted route and opt-in

The version boundary is mounted on the API Worker's existing `POST /mcp`
after global origin/production Cloudflare Access checks and bounded JSON parsing.
Unambiguously modern calls, even when disabled, cannot enter the original SDK
and accidentally run a business mutation. Legacy initialize and tools still
follow their original authorization path.

Only an operator-supplied Worker binding with the exact literal value
`MCP_2026_READONLY=enabled` turns on the read-only subset. Leave it unset to
disable; there is no UI, RPC argument, package install or credential that enables
it. No checked-in deployment environment enables the experiment. Local example
(in an uncommitted local Worker environment file):

```dotenv
MCP_2026_READONLY=enabled
```

**Every request** requires the verified employee bearer and matching
`x-employee-id` headers, an active employee in an active and unlocked tenant,
the effective `room.read` permission, and a session carrying that scope.
Browser clients must match the configured origin; production retains its
existing Access layer. A token in tool arguments, a human bearer, an alleged
client identity or another employee ID cannot stand in for this session. The
router checks these facts before activity writes or legacy tool dispatch and
only passes two validated IDs into the isolated profile. Response data never
contains an authorization value, token, untrusted arguments, or private room
content. The module itself has no network, database or tool-execution callback.

## Local verification

```sh
pnpm --filter @ai-company/api exec vitest run test/mcp-current-mounted.test.ts test/mcp-current-compat.test.ts test/mcp-m1.test.ts
```

Fixtures exercise current wire requests, unknown revisions, exact tool selection,
revocation and cross-tenant denial using a real local AgentDO, and legacy
handshakes through the real local Worker. They use no live endpoint, real
credential, or hosted LLM. Mounted fixtures exercise the exported Worker in both modes, including allowed and denied origins, authorization, scope, tenant lock, employee suspension, and revocation.

Official references: [version negotiation](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning),
[discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover),
[tool results and errors](https://modelcontextprotocol.io/specification/2026-07-28/server/tools),
[HTTP transport and validation](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http),
[authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization),
[legacy lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle).
