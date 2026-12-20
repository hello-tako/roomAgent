# Wave W3 Implementation Plan: Real-Time CRDT Collaboration, Rich Artifacts & External Sharing

- **Branch:** `ultra/w3-integration` (stacked on `ultra/w2-integration`)
- **Migrations Range:** `0070..0079` (10 contiguous slots, `-- Rollback:` headers, zero edits to `0001..0069`)
- **Default-OFF Flags (`"0"`):**
  - `W3_CRDT_COLLAB_ENABLED`
  - `W3_RICH_ARTIFACTS_ENABLED`
  - `W3_ARTIFACT_REVIEW_ENABLED`
  - `W3_THREADS_ENABLED`
  - `W3_SHARE_EXPORT_ENABLED`

## 1. Scope & Items (`W3-1..W3-5`)

### W3-1 Real-Time Yjs CRDT Editing (`w3-crdt-collab.ts` + `RoomDO.w3CollabSync`)

- Backed by `yjs@13.6.33` in both `durable-objects/room` and `apps/api`.
- Durable Object SQLite serialization (`w3_do_crdt_docs` inside `RoomDO`) guarantees two humans and two agents sending concurrent updates (`Y.encodeStateAsUpdate` base64) merge deterministically via `Y.applyUpdate` inside `RoomDO` single-threaded state without losing any characters.
- Endpoints under `/orgs/:orgId/rooms/:roomId/collab/docs/*`:
  - `POST /docs` (create Yjs document with initial plain text / markdown)
  - `GET /docs` and `GET /docs/:docId` (metadata, merged binary state base64, state vector base64, plain text projection from `Y.Text("content")`, active awareness cursors)
  - `POST /docs/:docId/sync` (apply client/agent base64 `update` OR structured `insert_text`/`replace_text` Yjs delta using `Y.Doc`, bump `version`, persist snapshot, return merged state & text)
  - `POST /docs/:docId/awareness` (update human/agent cursor anchor, head, color, status)
  - `GET /docs/:docId/versions` & `POST /docs/:docId/restore` (monotonic version snapshots in `w3_collab_snapshots`, restore applies text/delta as a new CRDT generation so live peers converge cleanly)

### W3-2 Rich Artifact Engines (`w3-rich-artifacts.ts`)

- Unified `w3_rich_artifacts` supporting 6 artifact kinds:
  - `doc`: rich Markdown (optionally linked to a `w3_collab_documents` CRDT doc)
  - `board`: Kanban columns + cards JSON
  - `code`: file path + unified diff + linked GitHub PR URL (`https://github.com/...`)
  - `canvas`: nodes (`rect`, `note`, `image`, `diagram`), connectors/edges, viewport metadata
  - `media`: binary upload (`image/png`, `image/jpeg`, `image/webp`, `image/svg+xml` sanitized or raster-only `png/jpeg/webp/gif/mp3/wav/mp4/webm`), stored in R2 `c.env.ARTIFACTS` under `w3/<orgId>/<roomId>/<artifactId>/<filename>` with SHA-256 checksum & size limit (`<= 10 MB`), streamed back via `GET .../media`
  - `sheet`: tabular grid cells + safe deterministic formula evaluator supporting `SUM`, `AVG`, `MIN`, `MAX`, arithmetic refs (`A1:B3`) without `eval`

### W3-3 Artifact Review Workflow (`w3-rich-artifacts.ts`)

- Transitions: `draft -> in_review -> approved -> published`, plus `in_review -> changes_requested -> in_review`.
- `POST /collab/artifacts/:id/review`: submit `in_review`, request `changes_requested`, `approve`, or `publish`. Only human `owner` or `approver` room members may `approve`/`publish`; agents and `agent_readonly` actors are denied.
- Line / region / cell / pin anchored comments (`w3_artifact_comments`) with create + resolve (`POST .../comments`, `POST .../comments/:commentId/resolve`).
- Writes W1 immutable audit logs when `W1_IMMUTABLE_AUDIT_ENABLED === "1"`.

### W3-4 Message Threads & Task Linking (`w3-threads.ts`)

- Threaded discussions scoped to a room (`w3_message_threads`, `w3_thread_messages`) anchored to optional `root_event_seq`.
- Attach existing room task (`task_id`) or auto-create a linked `TaskDO` task directly from any thread message.
- Deterministic long-thread summarization (`POST /threads/:threadId/summarize`) extracting participants, key decisions/mentions, linked task IDs, and action items with zero paid API calls.

### W3-5 Expiring External Shares & Real PDF/MD/ZIP Exports (`w3-share-export.ts`)

- Share links (`w3_external_shares`): raw token returned once (`shr_...`), stored as SHA-256 `token_hash`, configurable expiration, optional salted SHA-256 password verified constant-time, revocation endpoint, read-only `/v1/shares/:token` public endpoint (exempted in `isUltraOwnedV1Path`, zero secret/internal org leakage).
- Deterministic exports (`GET .../artifacts/:id/export?format=pdf|md|zip` and `POST/GET /v1/shares/:token/export`):
  - `pdf`: real valid `%PDF-1.4` binary with Catalog, Pages, Page, Helvetica Font, Contents stream, exact byte-offset `xref`, `trailer`, `startxref`, `%%EOF`.
  - `md`: UTF-8 Markdown with YAML frontmatter, body/type projection, review history, and comments.
  - `zip`: real uncompressed stored `PK\x03\x04` archive with IEEE CRC-32 checksums, central directory (`PK\x01\x02`), and EOCD (`PK\x05\x06`) containing `artifact.md`, `artifact.pdf`, and `metadata.json`.

## 2. File Ownership & Non-Overlapping Plan

- **Backend Group A:** `durable-objects/room/src/room-do.ts` (additive `w3CollabSync` + SQLite table), `apps/api/src/w3-crdt-collab.ts`, `apps/api/src/w3-rich-artifacts.ts`
- **Backend Group B:** `apps/api/src/w3-threads.ts`, `apps/api/src/w3-share-export.ts`
- **Frontend Group C:** `apps/web/src/api/w3.ts`, `apps/web/src/console/W3CollabPage.tsx` (lazy loaded), `apps/web/src/console/ConsoleRoutes.tsx`, `apps/web/src/console/ConsoleLayout.tsx` (nav link under feature flag / clean nav), `apps/web/src/test/w3-console.test.tsx`, `apps/web/e2e/w3-collab-artifacts.spec.ts`, `apps/web/playwright.v8.config.ts`
- **Wiring & Integration Tests (Coordinator):** `apps/api/src/index.ts`, `apps/api/test/w3-collab-artifacts.test.ts`

## 3. Risks & Mitigations

- **V7 Regression Risk:** Keep existing V7 `room-artifacts.ts` and `RoomDO.collaborate()` completely untouched. Only add W3 DO storage/RPC and separate `/collab/*`, `/threads/*`, `/shares/*`, `/v1/shares/*` routes.
- **Bundle Size Risk:** Keep `W3CollabPage.tsx` lazy-loaded in `apps/web` and touch zero code in `apps/landing` so landing entry JS stays well below `200 KB` gzip.
- **Concurrent Yjs Race Risk:** Serialize Yjs binary merges inside `RoomDO` single-threaded SQLite storage via `ctx.storage.sql` + `blockConcurrencyWhile` / synchronous transaction.
