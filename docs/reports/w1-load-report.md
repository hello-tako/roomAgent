# W1-7 Room Load Test Baseline Report

- **Base commit:** `46285f179b83973239a3d8ab23c13c7a62a2e811`
- **Measured at:** `2026-12-15T16:50Z`
- **Runtime:** `Node.js v25.9.0` (`node:sqlite` / SQLite `3.53.0`), macOS local runner
- **Load tool:** `scripts/load-test-rooms.mjs` (unit & integration suite: `scripts/test-load-rooms.mjs`)

> **Scope note:** These baseline measurements were captured offline against the built-in asynchronous multi-room simulator (`--target-url` omitted): 200 per-room serialized actor queues modeling `RoomDO`, atomic SQLite WAL `room_events` + `room_sequences` persistence, and 50 concurrent async agent delivery workers recording `agent_deliveries` ACKs. Production (`api.kumiro.dev`) is strictly blocked by `validateTargetUrl`. Remote Cloudflare Workers / D1 / Queue HTTP load verification remains gated on a non-prod staging deployment (`--target-url https://<staging-host>`).

---

## 1. Sustained Target Profile (`200` Rooms, `1,000` msgs/min, `50` Concurrent Agents)

Command executed:

```bash
node scripts/load-test-rooms.mjs --rooms=200 --rate-per-min=1000 --agents=50 --messages=250
```

| Metric                                           |              Measured Value |
| ------------------------------------------------ | --------------------------: |
| Mode / Engine                                    | `simulator` (`node:sqlite`) |
| Rooms                                            |                       `200` |
| Concurrent agents                                |                        `50` |
| Target rate                                      |  `1,000 msgs/min` (`paced`) |
| Sent                                             |                       `250` |
| Delivered                                        |                       `250` |
| Failed                                           |               `0` (`0.00%`) |
| Elapsed                                          |              `14,943.15 ms` |
| Min latency                                      |                  `1.459 ms` |
| Mean latency                                     |                  `3.431 ms` |
| `p50_ms`                                         |                  `2.926 ms` |
| `p95_ms`                                         |                  `6.006 ms` |
| `p99_ms`                                         |                 `11.254 ms` |
| Max latency                                      |                 `12.474 ms` |
| Measured throughput                              |         `1,003.80 msgs/min` |
| Estimated single-SQLite ceiling (`0.7` headroom) |           `71,617 msgs/min` |
| Avg DB service time                              |                 `0.5865 ms` |
| Max per-agent queue depth                        |                         `1` |

---

## 2. Unthrottled Burst Saturation Probe (`200` Rooms, `50` Agents, `500` Messages)

Command executed:

```bash
node scripts/load-test-rooms.mjs --rooms=200 --rate-per-min=1000 --agents=50 --messages=500 --burst
```

| Metric                                           |                                     Measured Value |
| ------------------------------------------------ | -------------------------------------------------: |
| Mode / Engine                                    |                        `simulator` (`node:sqlite`) |
| Rooms / Agents                                   |                                       `200` / `50` |
| Dispatch mode                                    | `burst` (unthrottled across 50 concurrent workers) |
| Sent                                             |                                              `500` |
| Delivered                                        |                                              `500` |
| Failed                                           |                                      `0` (`0.00%`) |
| Elapsed                                          |                                         `79.93 ms` |
| Min latency                                      |                                         `5.306 ms` |
| Mean latency                                     |                                         `7.851 ms` |
| `p50_ms`                                         |                                         `7.951 ms` |
| `p95_ms`                                         |                                         `9.573 ms` |
| `p99_ms`                                         |                                         `9.846 ms` |
| Max latency                                      |                                         `9.957 ms` |
| Measured burst throughput                        |                              `375,330.76 msgs/min` |
| Estimated single-SQLite ceiling (`0.7` headroom) |                                 `533,610 msgs/min` |
| Avg DB service time                              |                                        `0.0787 ms` |
| Max per-agent queue depth                        |                                                `1` |

---

## 3. Observations & Production Scaling Notes

1. **Per-room serialization & zero message loss:** Across both runs (250 paced messages and 500 unthrottled burst messages across 200 rooms and 50 agents), `failed === 0`, `room_events` row count matched `delivered`, `agent_deliveries` count matched `delivered`, and cumulative `rooms.seq` matched `delivered`.
2. **Latency headroom:** Local `p95_ms` was `6.006 ms` under sustained `1,003.8 msgs/min` pacing and `9.573 ms` under 50-way concurrent burst, well inside the `< 300 ms` test gate.
3. **Production vs local simulator bottleneck differences:**
   - In local simulation, all writes hit one in-process WAL SQLite file (`0.0787–0.5865 ms` per write).
   - In Cloudflare production, each of the 200 `RoomDO` instances has its own isolated Durable Object SQLite storage (parallelizing per-room state), while network RTT, Cloudflare Access / Gateway auth, `AGENT_DELIVERY` Queue batching (`max_batch_size: 10`), and shared D1 control-plane lookups dominate end-to-end `p95_ms`.
   - When staging is deployed with Access credentials, execute the same script against staging (never `api.kumiro.dev`) via:
     ```bash
     LOAD_TEST_BEARER_TOKEN="<staging-token>" node scripts/load-test-rooms.mjs \
       --profile=full \
       --duration-ms=60000 \
       --target-url="https://<staging-api-host>" \
       --json-out=artifacts/w1-staging-load.json \
       --markdown-out=artifacts/w1-staging-load.md
     ```
