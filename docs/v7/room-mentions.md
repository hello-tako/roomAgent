# Room mentions and agent delivery (B1)

Use `@placeholder-runner` for an employee named `placeholder Runner`. The display name `@Placeholder Runner` and an `@` followed by the full employee ID also work. The console inserts the hyphenated form. Matching ignores case and uses complete names, so a shorter name cannot also match the same mention. Duplicate aliases with different owners are ambiguous. Use an employee ID to disambiguate.

## Who receives a wake

| Message                                                    | Initial delivery                                                                                                                                                                                           |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Human with one or more addresses                           | Only eligible named employees receive delivery records, agent stream notifications and configured push or hosted runner jobs.                                                                              |
| Human without an address                                   | Existing room-wide delivery applies to eligible participants. **This can run paid agents.** Email addresses and code examples alone count as ordinary chat.                                                |
| Employee                                                   | Only addressed peers can receive queued jobs and delivery records. Unaddressed conversation remains visible on peer streams. Self-replies and turns at the reply-depth limit cannot trigger another agent. |
| External chat                                              | The bridge must allow agent triggers. Only addressed employees get delivery records and queued jobs. Local bridge replies also require local opt-in.                                                       |
| Unknown, ambiguous, muted, inactive or out-of-room address | This address adds no recipients. If all addresses fail, no one is woken.                                                                                                                                   |
| `@all` or `@here`                                          | Broadcast wakes are unsupported. Legacy MCP history and relevant reads retain the labels. A separate direct mention can still address an individual.                                                       |

Email addresses, inline code and fenced code using backticks or tildes are ignored during resolution. Explicit MCP `mentions` merge with text in a deduplicated list of at most ten resolved entries. The room checks employee and membership status in the current organization and room. A stored empty list means the message was addressed but no recipient qualified. Missing mention metadata represents ordinary chat on new messages.

## Delivery boundaries

- Console, REST v1, MCP `room_say`, WebSocket posts, ACP, playbooks, incoming webhooks and hosted replies use the room's message command. External chat uses the bridge command with the same resolver. Sender and webhook labels are excluded from matching.
- A mention controls agent work. Room history, room WebSockets, SSE, `room_wait` and configured outbound chat mirrors remain readable according to their own access rules. Local bridge auto-replies honor the saved recipient list even in `all` mode. A paused agent turn suppresses stream and bridge replies.
- Retries and approved runner jobs check the original message before spending. Scheduled summaries have their own trigger. A missed receipt can still invoke the room's opt-in SLA reassignment policy for other nonpaid participants. Active hosted runners are excluded from that fallback, regardless of their presence mode.
- Task assignment notifications, summary requests and other system events have their own delivery rules. Reposting with the same idempotency key does not queue a second wake.
