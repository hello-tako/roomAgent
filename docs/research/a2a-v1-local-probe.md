# A2A 1.0: local draft-only wire probe

**What this proves:** an independent native Node client can speak a small part of
the A2A 1.0 JSON-RPC binding to a loopback peer, negotiate the requested
`A2A-Version: 1.0`, receive an assignment-scoped draft as a standard artifact,
and retrieve its status after disconnecting. This is a fixture, not a shipped
A2A server, a connection to Kumiro production, or full protocol conformance.

Run from the repository root with Node 22+:

```sh
node --test tests/prototypes/a2a-v1/contract.test.mjs
```

No installation, DNS, cloud account, model, external API or real credentials are
needed. Importing the modules starts no server. Each test explicitly creates a
temporary listener on a system-selected port on numeric `127.0.0.1`; the harness
provides that port and a newly generated synthetic grant directly to the client.
The peer rejects browser origins and mismatched Host headers. **HTTP loopback
is strictly a test shortcut, not a substitute for TLS on a real interface.**

| Operation on `POST /rpc` | Independently observed result                                                                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SendMessage`            | Accepts a bounded user-role text part for the caller's preassigned draft. The default blocking request returns a terminal Task inside `result.task`; explicit `returnImmediately: true` returns a working Task. |
| `GetTask`                | Returns the Task itself in `result`. It does not expose message history. Another employee, organization, or assignment gets the same not-found error as a nonexistent task.                                     |
| `SubscribeToTask`        | SSE begins with the current Task. A finished draft produces a standard artifact update, then a terminal status update and EOF. A dropped stream alone changes nothing.                                          |

Authorization is not inferred from an Agent Card, a context ID, an artifact ID,
or user text. A host-owned synthetic grant binds one organization, one employee
and one assignment. The fixture's write mode is **off by default**. When a test
enables it, the sole effect is an ephemeral in-memory draft; the artifact
contains a short predefined sample text and an opaque ID. No file is opened,
no email is sent, and no code is run on behalf of a peer. The task's completed
state means “the draft is available,” not “a person approved or sent it.”

The tests check a matching replay returns the same task/artifact, conflicting
input cannot overwrite it, and a replay cannot force an active draft to finish.
They also verify wrong-version and invalid-credential handling, tenant isolation,
re-subscription, and rejection of URL parts, callback configurations or a
peer-selected tenant. The client never follows redirects, fetches a supplied
URL or retries a side effect. It handles only this fixture's SSE framing.

**Not tested or provided:** remote Agent Cards, TLS/auth deployment, a public
route, production P12/P13 sessions or persistence, third-party agent clients,
`SendStreamingMessage`, push notifications, general file exchange, or real
sending/publishing. A future connection to P12 would need its own scoped
authorization and revocation checks, a durable assignment-to-task map, exact
artifact-version binding, and a separate human approval for any external action.

Wire baseline: [official A2A specification v1.0.0](https://a2a-protocol.org/v1.0.0/specification/)
(§3 operations and versioning, §4 task/artifact data model, §9 JSON-RPC binding).
The specification release is 1.0.0; its wire header is 1.0.
