# roomAgent (Kumiro): audit và spec nâng cấp toàn diện (Kiro takeover v2)

> Trạng thái: **bản hoàn chỉnh chờ chủ dự án duyệt**. Đợt này chỉ viết tài liệu, không sửa code.
> Base: `origin/main` = `702dc6a` (PR #232). CI job `check` trên commit này: success (2026-12-31T21:13Z).
> Nhánh: `kiro/takeover-v2-20270101`. Ngày đo: 01/01/2027 (05:14 UTC trở đi, tức 12:14 VN).
> Quy ước: `đường_dẫn:dòng` tính trên `702dc6a`. `#N` là PR. "Chưa kiểm chứng" nghĩa là chưa xác nhận được bằng code hoặc lệnh.

## 0. Tóm tắt

- `main` (#232) xanh CI. Phần lớn công việc V14 lane D mới là module hoặc RPC chưa ai gọi (19 RPC `TaskDO` có 0 caller), và không flag `KUMIRO_V14_*` nào được cấu hình ở staging hay prod.
- P0: merge #222 nguyên trạng làm đỏ `main`; bật `KUMIRO_V14_TASK_REVIEW` chặn mọi `approve`/`complete` qua `TaskDO`; GitHub mesh chưa lọc tenant (đang tiềm ẩn).
- P1 đáng xử lý trước: merge qua GitHub App hoàn tất task mà bỏ qua `completion_policy`, và agent không phải member vẫn tạo, cập nhật task trong room (cả hai đã tái hiện); theo config trong git, prod không có rate limit chung; wake breaker bỏ mất wake.
- Kế hoạch gồm 9 đợt (0–8), 45 lát.
- 20 quyết định cần chủ dự án chốt (mục 4). Q1–Q5 và Q20 cần ngay ngày đầu.

## 1. Hiện trạng thật trên main #232

### 1.1 Số đo

| Hạng mục                                        | Giá trị                                                                                             |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| File được git track                             | 1.831                                                                                               |
| `apps/api` source / test                        | 167 file, 156.116 dòng / 242 file, 128.579 dòng                                                     |
| `apps/web` source / test                        | 138 file, 77.645 dòng / 61 file, 33.368 dòng                                                        |
| `apps/admin` source / test                      | 13 file, 5.558 dòng / 6 file, 3.101 dòng                                                            |
| `durable-objects` source                        | 43 file, 24.683 dòng (test nằm ở `apps/api/test`)                                                   |
| `packages` source / test                        | 113 file, 20.802 dòng / 59 file, 9.403 dòng                                                         |
| Migration                                       | 137 file, mới nhất `0137_v14_github_room_bindings.sql`; số kế tiếp `0138`                           |
| Tên `KUMIRO_V14_*` trong code (không tính test) | 49, gồm 1 tên hằng không phải flag (`KUMIRO_V14_CLI_FLAGS`)                                         |
| File lớn nhất                                   | `v10-protocol-mesh.ts` 7.388, `room-do.ts` 6.681, `task-do.ts` 5.381, `control-plane.ts` 3.858 dòng |

### 1.2 Kiến trúc

```
Agent (MCP / A2A / ACP / CLI) ─┐
Console, landing, admin ───────┼─> apps/api: Cloudflare Worker (Hono)
GitHub App, Dodo webhooks ─────┘     ├─ DO OrganizationDO (quyền)        RoomDO (event log, WS, wake)
                                      │  DO AgentDO (inbox)              TaskDO (1 mỗi org)
                                      │  DO ArtifactDO (1 mỗi org, bytes ở R2)
                                      ├─ D1, R2, 3 Queues (domain-events, agent-delivery, dead-letter)
                                      └─ cron mỗi phút, Workflow ProductionTaskWorkflow
Máy người dùng: packages/connect (`kumiro`), bridge (`kumiro-bridge`), wake-daemon (`kumiro-wake`)
```

- MCP có 44 tool khai quyền trong `apps/api/src/mcp/permissions.ts`: 28 lõi, 1 W2, 2 V9, 13 V10.
- `packages/bridge` tự claim task, tạo git worktree nhánh `agent/<taskId>` (`packages/bridge/src/worktree.ts:135`) và mở PR.
- Tài liệu `docs/architecture/*.md` chủ yếu mô tả Phase 1–10, chưa mô tả gateway token, A2A/ACP, GitHub App, billing hay V14.

**Cấu hình môi trường theo git**

|                             | Prod (`apps/api/wrangler.kumiro.jsonc`)                       | Staging (`apps/api/wrangler.kumiro.staging.jsonc`)   |
| --------------------------- | ------------------------------------------------------------- | ---------------------------------------------------- |
| Flag bật                    | chỉ `W1_SECURITY_HARDENING_ENABLED=1`; `V7_GATEWAY_ENABLED=0` | 71 trên 84 biến `vars` đang bật (W1–W8, V7, V9, V10) |
| `KUMIRO_V14_*`              | không có                                                      | không có                                             |
| Sandbox / container binding | không có                                                      | không có                                             |

Prod khai `keep_vars: true`, nên biến đặt trên Dashboard (runbook bảo bật `OAUTH_ENABLED`, `BILLING_ENABLED` bằng tay) không nằm trong git. Giá trị thực trên Dashboard: chưa kiểm chứng.

### 1.3 Lane V14 trên main

Không có file kế hoạch lane trong repo. Lane suy ra từ tiêu đề commit. V14 master spec (`origin/v14/master-spec`, theo audit đợt trước) chưa vào `main`.

| Lane                               | Đã nối dây (có đường chạy runtime sau flag)                                                                                                | Chỉ là module hoặc RPC, chưa ai gọi                                                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A: tách MCP                        | `apps/api/src/mcp/` (15 file `tools-*.ts`)                                                                                                 | `mcp-route.ts` còn 1.446 dòng                                                                                                                                                         |
| B: Room                            | breaker (`ackDelivery`), thread summary, context budget, targeted wake, turn cap                                                           | Human interrupt chỉ ghi log (`room-do.ts:4934`). Không importer: `collab/task-worktree.ts`, `collab/shared-notes.ts`, `collab/lease-conflict-message.ts`, `collab/doc-crdt.ts`        |
| C: Protocol + GitHub               | idempotency, inbound envelope, negotiation, adapters trong `a2a-route.ts`, `acp-route.ts`, `chat-bridges.ts`; parse + wake mapping tới C19 | Không importer: `github-mesh-apply.ts`, `github-mesh-tasks.ts`; `github-mesh-actions.ts` chỉ được `github-mesh-apply.ts` và test dùng. Dispatch được gọi nhưng không sink nào đăng ký |
| D: Task                            | claim lease (D1) trong `recoverCandidate`; review gate (D3), retry (D6) trong `TaskDO.execute`                                             | 19 RPC không có caller (bảng dưới)                                                                                                                                                    |
| E: Connect CLI                     | `kumiro` unified, adapters, sandbox dry-run, queue list, heartbeat plan, doctor, path-check, whoami, flags                                 | `token-store.ts`, `resume-state.ts`, `OutboundQueue.enqueue` không ai gọi. Nội dung token của `kumiro pair` chỉ `whoami` đọc. Chưa có lệnh `up`                                       |
| F: Security, telemetry, GitHub App | route verify audit chain (`github-audit-route.ts`)                                                                                         | Không caller: `appendAuditRecord`, `recordTurnTrace`, `persistTurnCost`, `gateRoomScopedBearer`, `checkRateLimit`, `evaluateMergeGate`, `bindRepoToRoom`                              |

**19 RPC V14 trong `durable-objects/task/src/task-do.ts` không có caller runtime.** Mỗi RPC chỉ được gọi từ test `apps/api/test/*-wire.test.ts`.

| Nhóm (flag)                                            | RPC                                                              |
| ------------------------------------------------------ | ---------------------------------------------------------------- |
| Handoff (`TASK_HANDOFF`)                               | `recordHandoffChecklist`, `getHandoffChecklist`                  |
| Review (`TASK_REVIEW`)                                 | `recordTaskReview`                                               |
| Budget (`TASK_BUDGET`)                                 | `recordTaskBudget`, `getTaskBudget`                              |
| DAG (`TASK_DAG`)                                       | `setDagPlan`, `setDagNodeStatus`, `getDagView`, `getDagProgress` |
| Artifact review (`ARTIFACT_REVIEW`)                    | `addArtifact`, `reviewArtifact`                                  |
| Template, worktree (`TASK_TEMPLATES`, `TASK_WORKTREE`) | `previewTaskTemplate`, `planWorktree`                            |
| Notes (`SHARED_NOTES`)                                 | `getSharedNotes`, `writeSharedNotes`                             |
| Match (`AGENT_MATCH`)                                  | `rankAgentCandidates`                                            |
| Path lease (`PATH_LEASES`)                             | `acquirePathLease`, `releasePathLease`, `checkPathWrite`         |

Không tìm thấy màn hình nào trong `apps/web`, `apps/landing`, `apps/admin` gọi RPC hay route của các tính năng trên.

### 1.4 PR đã merge #217–#232

| PR   | Commit    | Slice                            | Nối dây đến đâu                                                                                                      |
| ---- | --------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| #217 | `ac2b8da` | E15 `kumiro flags`               | Lệnh chạy được. Danh sách thiếu `KUMIRO_V14_KEYCHAIN`, `KUMIRO_V14_RESUME_SEQ`                                       |
| #218 | `7b5ee71` | B16 RGA doc CRDT                 | Không importer. CRDT thứ hai bên cạnh Yjs                                                                            |
| #219 | `35553e0` | C18 wake khi PR đóng không merge | Không có hiệu lực vì chưa có sink                                                                                    |
| #220 | `d555a73` | D11 artifact review state        | Chỉ RPC của #223 dùng                                                                                                |
| #221 | `5fdbd77` | D12 worktree plan                | Chỉ RPC của #232 dùng. PR viết lại `task-worktree.test.ts`, khiến `collab/task-worktree.ts` (B13) không còn test nào |
| #223 | `47706f4` | D13 artifact review RPC          | RPC, 0 caller                                                                                                        |
| #224 | `13ac05a` | C19 wake khi PR reopen           | Không có hiệu lực vì chưa có sink                                                                                    |
| #225 | `2e5c143` | D14 task template                | Chỉ RPC của #231 dùng                                                                                                |
| #226 | `12af5f7` | E16 `kumiro whoami`              | Lệnh chạy được, đọc `pair.json`                                                                                      |
| #228 | `c2829a0` | D15 shared notes module          | Chỉ RPC của #230 dùng                                                                                                |
| #230 | `2bb72fc` | D16 shared notes RPC             | RPC, 0 caller                                                                                                        |
| #231 | `393dd4f` | D17 template preview RPC         | RPC, 0 caller                                                                                                        |
| #232 | `702dc6a` | D18 worktree plan RPC            | RPC, 0 caller                                                                                                        |

### 1.5 PR đang mở

Nguồn: GitHub REST API (repo đang public) và `git merge-tree` cục bộ lúc 05:15–05:20 UTC 01/01/2027.

| PR                                              | Base                    | CI trên head         | Xung đột với `702dc6a`         | Đánh giá                                                                                                                                                                                                 |
| ----------------------------------------------- | ----------------------- | -------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #229 E17 `kumiro logout` (`75fe168`)            | `main` @ `702dc6a`      | success              | không                          | Merge được. Chỉ xoá file cục bộ, không revoke (xem P2-3)                                                                                                                                                 |
| #227 C20 inline review comment wake (`86b1ea3`) | `main` @ `2bb72fc`      | success              | không                          | Merge được. +11 dòng parser, bot bị bỏ qua. Chưa có hiệu lực vì thiếu sink                                                                                                                               |
| #222 draft takeover K1–K5 (`b40fbc9`)           | `main` @ `d555a73` (cũ) | success trên base cũ | không (cả khi merge thêm #229) | **Không merge nguyên trạng** (P0-1)                                                                                                                                                                      |
| #208 F7 rate-limit guard + KV (`7898c05`)       | `main` @ `393dd4f`      | success              | không                          | Đề xuất đóng: repo không bind KV, native `RL_*` đã có sẵn (mục 4)                                                                                                                                        |
| #72 UI V8 motion (`9c3a5a1`)                    | `v7/g6-room-ui`         | success (15/12)      | base khác `main`               | Đề xuất đóng: 14/36 file đã giống hệt `main`, 11 khác, 11 vắng. Rebase lên `main` sẽ đưa lại `lottie-light.d.ts` và asset Lottie mà `apps/web/src/test/v12-m2-ui-primitives.test.tsx:460` yêu cầu đã xoá |

### 1.6 Backlog K1–K14 của audit đợt trước, kiểm lại trên #232

| Mục                                  | Trạng thái                                   | Bằng chứng                                         |
| ------------------------------------ | -------------------------------------------- | -------------------------------------------------- |
| K1–K5                                | Nằm trong #222, chưa vào `main`              | `docs/flags.md` có 0 dòng V14                      |
| K6 mesh sink mặc định                | Chưa làm                                     | `setGitHubMeshSink`, `setGitHubTaskSink`: 0 caller |
| K7 ghi audit chain                   | Chưa làm                                     | `appendAuditRecord`: 0 caller                      |
| K8 tiến độ plan trên task graph thật | Chưa làm                                     | D7 vẫn dùng `task_dag_nodes` toàn org              |
| K9 path lease theo room              | Chưa làm                                     | `task_path_leases` không có cột room               |
| K10 turn trace và cost               | Chưa làm                                     | `recordTurnTrace`, `persistTurnCost`: 0 caller     |
| K11 runner tôn trọng human interrupt | Chưa làm                                     | `room-do.ts:4934`                                  |
| K12 `kumiro up`                      | Chưa làm                                     | chỉ `whoami` đọc `pair.json`                       |
| K13 gộp module trùng                 | Tệ hơn: #218, #221, #228/#230 thêm bản trùng | P2-6                                               |
| K14 làm mới HANDOFF/STATUS           | Chưa làm                                     | P2-8                                               |
| F2 room token                        | Chưa làm                                     | `gateRoomScopedBearer`: 0 caller; cần secret mới   |
| F7 limiter                           | #208 còn mở                                  | P1-2                                               |

## 2. Audit

Mức độ:

- **P0**: phải xử lý trước bước kế tiếp đã lên kế hoạch (merge, nối dây, bật flag). Bỏ qua sẽ làm đỏ `main`, rò dữ liệu giữa tenant hoặc kẹt toàn bộ task.
- **P1**: lỗi authz hoặc độ tin cậy mức cao trên code đang chạy, hoặc chặn nghiệm thu Gate F.
- **P2**: nợ kỹ thuật, observability, tài liệu, rủi ro thấp.

### 2.1 P0

**P0-1. Merge #222 nguyên trạng sẽ làm `pnpm test` đỏ trên `main`.** (release)

- #222 thêm `scripts/test-v14-flag-registry.mjs` vào script `test` ở `package.json`.
- Chạy script này trên cây kết quả `git merge-tree origin/main b40fbc9` cho 2 pass, 1 fail. Bốn flag thiếu dòng trong `docs/flags.md`: `KUMIRO_V14_DOC_CRDT` (#218), `TASK_TEMPLATES` (#225), `TASK_WORKTREE` (#221), `WHOAMI` (#226). Thêm một báo động giả là hằng `KUMIRO_V14_CLI_FLAGS` (`packages/connect/src/kumiro-cli.ts:295`).
- CI xanh của #222 chạy lúc 14:42Z 31/12 trên base `d555a73`, trước khi các PR trên merge.
- #229 thêm `KUMIRO_V14_LOGOUT`, nên cần thêm một dòng nữa nếu #229 vào trước.

**P0-2. Bật `KUMIRO_V14_TASK_REVIEW` chặn mọi `approve`/`complete` qua `TaskDO.execute`.** (correctness)

- Gate ở `task-do.ts:2897-2907` áp cho mọi actor, kể cả human. Mặc định cần 1 approval (`KUMIRO_V14_TASK_REVIEW_REQUIRED`).
- `recordTaskReview` (`task-do.ts:4196`) không có caller, nên số approval luôn bằng 0.
- `docs/v14/gate-f.md` yêu cầu bật "All merged `KUMIRO_V14_*` flags" trên staging, tức sẽ rơi đúng vào trạng thái này.
- Đường approve-merge GitHub (`completeAfterGitHubMerge`) không đi qua gate này (P1-6). Task có PR vẫn hoàn tất, task không có PR thì kẹt.
- #222 K2 thêm tool `task_review` cho agent. Human vẫn không có đường ghi review.

**P0-3. GitHub mesh fan-out tìm room chỉ theo tên repo, không lọc tenant.** (tenant isolation, đang tiềm ẩn)

- `github-bind-store.ts:62-75` chạy `SELECT room FROM v14_github_room_bindings WHERE repo = ?`. Bảng ở `migrations/0137` không có `org_id`.
- Hôm nay chưa khai thác được vì không có sink và không có route bind. Khi cả hai xuất hiện mà thiếu lọc này, org A bind repo của org B sẽ nhận event của org B.
- #222 K3 sửa bằng cách đối chiếu `org_repos` và installation. Phải vào `main` trước K6.

### 2.2 P1

**P1-1. Agent không phải member vẫn thao tác được task trong room.** (auth, đường MCP lõi không nằm sau flag; phiên bản prod đang deploy chưa kiểm chứng)

- `task_create`: `TaskDO.create` chỉ kiểm room paused, không kiểm `isMember` (`task-do.ts:2736-2750`). Role `employee` mặc định có `task.create` (`packages/policy/src/role-templates.ts:64-76`).
- `task_update`, `task_handoff`: với task không có `work_kind` (task thường và node plan không khai `work_kind`), `execute` bỏ qua membership của actor (`task-do.ts:2868-2884`, điều kiện `typed && !roomCheck.isMember`).
- REST `POST /v1/tasks/{taskId}/commands` chỉ kiểm token pin room và RBAC human (`v1-rest-route.ts:1969`).
- Các đường khác có kiểm membership: `task_list` (`mcp/tools-task.ts:232-250`), claim (`task-do.ts:1431-1441`), plan (`:598-600`), lease (`:1796`), artifact upload (`artifact-do.ts:846-851`). A2A từ chối outsider (`apps/api/test/v11-w1-protocol-security.test.ts:329`).
- Tác động trong một org: agent đã bị xoá khỏi room hoặc chưa từng vào vẫn tạo task ở room đó. Theo `packages/wake-core/src/routing.ts:62-70`, `task.created` không có assignee kích hoạt `auto_claim`, tức một agent trong room được đánh thức để làm objective do người ngoài viết (chưa chạy end-to-end với daemon). `task_update` kèm `note` còn ghi event `task.note` vào room.
- `kick_agent` chỉ thu hồi session của AgentDO (`room-do.ts:1231`). Gateway token vẫn còn hiệu lực.
- **Đã tái hiện** bằng test tạm trên `702dc6a` (xem Phụ lục E): non-member gọi `task_list` nhận `FORBIDDEN` nhưng `task_create` thành công; sau khi bị xoá khỏi room, agent vẫn `task_create` và `task_update` (`ack` kèm note) thành công trên room đó.
- Token pin room (guest qua pairing) chỉ bị chặn khi sang room khác (`mcp-route.ts:1040-1150`). Token resolution không kiểm membership (`gateway-auth.ts:189-320`), nên guest đã bị kick khỏi chính room đó vẫn dùng token được tới khi hết hạn (30 ngày, `v11-knock-pair.ts:60`). Guest không có `task.create` nhưng vẫn cập nhật được task không có `work_kind` mà quyền của token cho phép.

**P1-2. Theo config trong git, prod không có rate limit chung.** (abuse, cost)

- `rateLimitMiddleware` (`apps/api/src/index.ts:309`, `w1-rate-limit.ts:702-716`) bỏ qua khi `W1_RATE_LIMIT_ENABLED` và `V9_DPOP_MERKLE_ADMIN2_ENABLED` đều tắt. Prod không khai hai flag này.
- Với API và MCP, bốn binding `RL_*` chỉ được dùng khi bật thêm `V9_EDGE_PERF_ENABLED` (`w1-rate-limit.ts:338`, `:374-380`); nếu chỉ bật `W1_RATE_LIMIT_ENABLED` thì limiter đếm bằng D1. Riêng `/health` luôn dùng `RL_IP_BURST_10S` (`apps/api/src/index.ts:318-345`).
- Ngoài ra chỉ có limit riêng theo route (OTP, OAuth, join, invite, pairing, MCP events, webhook) và `agent_rate_per_min` trong RoomDO.
- Giá trị trên Dashboard: chưa kiểm chứng.

**P1-3. Wake breaker bỏ mất wake và không tự hồi.** (reliability, wake-daemon)

- `ROOM_RATE_LIMIT` (12 wake/phút, burst 4, `wake-core/src/types.ts:73-79`) đặt `tripped_reason` cố định (`breakers.ts:55`, `:86-93`). Test `wake-core/test/breakers.test.ts:31` xác nhận trip ở wake thứ 5 liên tiếp.
- Daemon đóng batch đang có, event không được chạy lại (`wake-daemon/src/dispatcher.ts:141-145`).
- Chỉ event của human hoặc `breaker.reset` gỡ được (`breakers.ts:30-38`). Không nơi nào phát `breaker.reset`.
- Route `/ops/wake/breaker-reset` (`room-turns.ts:5`) chỉ reset turn cap trong RoomDO (`room-do.ts:1298-1301`), không phát event nên daemon không biết.

**P1-4. RPC V14 chưa an toàn để nối dây.** (auth, tenant, đang tiềm ẩn)

- Không RPC nào ở `task-do.ts:4148-4782` gọi `OrganizationDO.authorize` hay kiểm room membership. Phần lớn chỉ kiểm `orgId` và định dạng id; handoff checklist và budget kiểm thêm assignee hoặc creator, review chặn assignee tự duyệt.
- Shared notes: một dòng `id=1` cho cả org (`task-do.ts:4613-4640`). Nếu nối dây, mọi room trong org đọc chung một bản ghi chú.
- `task_artifacts` không có `task_id`/`room_id`, giới hạn 100 dòng mỗi org và không có lệnh xoá (`task-do.ts:4485-4487`). Sau 100 artifact sẽ trả `TOO_MANY_ARTIFACTS` mãi.
- `setDagPlan` xoá toàn bộ `task_dag_nodes` (`task-do.ts:4392`): plan của room sau đè room trước.
- `task_path_leases` không có cột room (`task-do.ts:5264`): hai room lease cùng glob sẽ xung đột.
- `purgeRoomTasks` (`task-do.ts:3500-3560`) không dọn bốn bảng trên.

**P1-5. Gate F không thể đạt trên code hiện tại.** (acceptance)

- Mesh V14 không có sink, nên event issue, comment và PR chưa gắn artifact không tới room. PR đã gắn artifact vẫn phát `artifact.*` (`github-webhook.ts:298-470`).
- Audit chain không bao giờ được ghi. Chuỗi rỗng verify ra `{ok:true,count:0}` (`github-audit-store.ts:78-97`), nên bước 6 của Gate F sẽ "đạt" mà không có bằng chứng.
- Không cấu hình `KUMIRO_V14_*` nào trên staging.
- Token của `kumiro pair` không được lệnh nào dùng để kết nối.
- Không binding `CF_SANDBOX` hay `CF_WORKTREE_CONTAINER`, nên exec trả lỗi unconfigured trên môi trường deploy (`w2-sandbox-adapter.ts`, `v9-cloud-worktrees.ts`) dù staging bật `W2_CF_SANDBOX_ENABLED` và `V9_CLOUD_WORKTREES_ENABLED`.

**P1-6. Approve-merge qua GitHub App bỏ qua `completion_policy`.** (auth, đang chạy, không liên quan flag V14)

- `completeAfterGitHubMerge` (`task-do.ts:2159-2315`) chuyển thẳng `REVIEW → APPROVED → COMPLETED`, không gọi `completionEvidenceFailure` (`task-do.ts:3745`) mà đường `execute` dùng (`:2908-2913`).
- Route merge (`github-merge-route.ts`) kiểm head SHA, lease, CI, mergeable và quyền `artifact.approve`, không kiểm review hay approval mà policy yêu cầu. Route gọi GitHub merge trước, sau đó mới gọi `TaskDO` (`:683`).
- **Đã tái hiện** (Phụ lục E): task `QA_SECURITY` ở `REVIEW`, `approve` trực tiếp trả `COMPLETION_POLICY_EVIDENCE_REQUIRED`; approve-merge trả `task_completed: true` khi có 0 review và 0 approval.
- Tác động: với `QA_SECURITY` hoặc `HUMAN_FINAL` (đặt qua REST, `control-plane.ts:2528`), một người có `artifact.approve` (gồm role human `member`, `packages/policy/src/authority.ts:57`) bỏ qua được security approval và workflow final. Console tạo mọi task với `ARTIFACT_APPROVED` (`apps/web/src/api/kumiro.ts:589`). Với policy này, thao tác merge của người có quyền gần tương đương final approval, nhưng không để lại bản ghi approval.

### 2.3 P2

| ID    | Vấn đề                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Bằng chứng                                                          |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| P2-1  | Event GitHub xử lý lỗi sẽ mất. Code chờ GitHub retry nhưng [GitHub không tự redeliver](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries). Nếu Worker chết sau khi ghi `github_deliveries`, dòng dedupe còn lại và redeliver cùng GUID bị bỏ qua (chưa thực nghiệm)                                                                                                                                                                        | `github-webhook.ts:132-150`                                         |
| P2-2  | Approval cũ vẫn tính sau khi task được nộp lại (`task_reviews` chỉ xoá khi purge room); human không ghi được review                                                                                                                                                                                                                                                                                                                                                            | `task-do.ts:4227`, `:3528`                                          |
| P2-3  | `kumiro logout` (#229) không gọi `/oauth/mcp/revoke`, refresh token còn sống tới 30 ngày. Sau K4 (#222) token nằm trong keychain, còn `whoami`/`logout` chỉ thao tác với file nên báo "chưa pair"                                                                                                                                                                                                                                                                              | `mcp-oauth-route.ts:39`, `:3029`; diff #222 `kumiro-cli.ts`         |
| P2-4  | Prod chỉ lưu 10% log và trace, gồm cả log lỗi                                                                                                                                                                                                                                                                                                                                                                                                                                  | `apps/api/wrangler.kumiro.jsonc:161-164`                            |
| P2-5  | Flag prod bị quản lý ngoài git. `docs/flags.md` cấm chỉnh Dashboard vì deploy sẽ ghi đè, trong khi `keep_vars: true` giữ lại các var chỉ khai trên Dashboard                                                                                                                                                                                                                                                                                                                   | `wrangler.kumiro.jsonc`; `docs/runbooks/kumiro-billing-oauth.md:79` |
| P2-6  | Module trùng: worktree 3 quy ước (`agent/<id>`, `task/<id>-<slug>`, `kumiro/task/<id>-<slug>`); shared notes 2; CRDT 2 (Yjs, RGA); artifact review 3 (ArtifactDO, `collab/artifact-review-state.ts`, `task-artifact-review.ts`); lease 2 (`leases`, `task_path_leases`); audit chain 2 (W1 HMAC, V14 SHA-256); heartbeat backoff 2; DAG 2 (`dag_nodes`, `task_dag_nodes`); merge gate 2 (route merge hiện có và `github-merge-gate.ts` không ai gọi)                           | các file đã nêu                                                     |
| P2-7  | Khoảng trống test: `collab/task-worktree.ts` không còn test; không test nào cho non-member gọi `task_create`/`task_update`; test RPC V14 không kiểm role hay membership (chỉ có `NOT_HOLDER`, `NO_SELF_APPROVAL`); repo không cấu hình đo coverage                                                                                                                                                                                                                             | `git grep buildTaskWorktree` chỉ ra file định nghĩa                 |
| P2-8  | Tài liệu lệch code: `HANDOFF.md` ghi migration 0001–0029, "Not wired: invites, PAT, workspace delete", "Email OTP backend not built", "sessionStorage" (thực tế có `members-route.ts:934-1107`, `email-otp-route.ts:256`, `w1-privacy.ts:1546`, cookie `__Host-` ở `http-principal.ts:52`); `STATUS.md`/`PLAN.md` dừng ở `11a1cab`; `flags.md` 0 dòng V14; `threat-model.md` không có gateway token, OAuth, A2A, GitHub App, billing, runner; `gate-f.md` yêu cầu bật mọi flag | các file đã nêu                                                     |
| P2-9  | Verify audit chain chỉ đọc 10.000 dòng đầu rồi báo `ok`; chain không có khoá bí mật                                                                                                                                                                                                                                                                                                                                                                                            | `github-audit-store.ts:86`, `github-audit-chain.ts:20-29`           |
| P2-10 | Wake-daemon khi bị `truncated` chỉ gọi `room_context` rồi bỏ kết quả, không đối chiếu task được giao lúc offline                                                                                                                                                                                                                                                                                                                                                               | `wake-daemon/src/poller.ts`                                         |
| P2-11 | `dagProgress([])` trả `stuck` cho plan rỗng                                                                                                                                                                                                                                                                                                                                                                                                                                    | `task-dag-progress.ts:31-34`                                        |
| P2-12 | Repo đang public trong khi `decisions-pending.md` D6 khuyến nghị private trước khi bán Enterprise                                                                                                                                                                                                                                                                                                                                                                              | API `visibility: public`                                            |
| P2-13 | Kiểm SSRF theo DNS là fail-open: DoH lỗi thì `queryDohAnswers` trả mảng rỗng và URL được chấp nhận                                                                                                                                                                                                                                                                                                                                                                             | `webhooks-route.ts:238-300`                                         |

### 2.4 Đã kiểm và không thấy lỗi

- Cookie session: `__Host-`, HttpOnly, SameSite=Lax, kiểm Origin và double-submit CSRF (`http-principal.ts:22-50`, `:306`).
- Webhook billing: verify chữ ký, timestamp, claim idempotent có reclaim khi treo (`billing-webhook.ts:614-660`).
- Outbound webhook: chặn SSRF theo URL và theo IP phân giải từ DNS (`webhooks-route.ts:179-300`), trừ trường hợp DNS lỗi (P2-13).
- Token guest pairing: scope giới hạn và pin room (`v11-knock-pair.ts:35-42`, `:1224-1242`).
- Artifact upload và governance: có kiểm member (`artifact-do.ts:846-851`, `:1335-1357`).

### 2.5 Chưa kiểm chứng

- Giá trị biến và secret thực tế trên Cloudflare, dữ liệu D1 production, hành vi trên môi trường live.
- `control-plane.ts` (3.858 dòng), các module V9/V10 và luồng OAuth chưa được rà từng dòng.
- Không chạy lại full test suite trong đợt này. Bằng chứng baseline là CI success trên `702dc6a`. Chỉ chạy một file test tạm để tái hiện P1-1 (Phụ lục E).

## 3. Kế hoạch nâng cấp theo đợt

### 3.0 Quy tắc chung cho mọi lát

- Một lát là một PR, merge độc lập. Hành vi mới nằm sau flag mặc định tắt (so sánh `=== "1"`), và flag mới phải có dòng trong `docs/flags.md` (sau khi #222 vào `main`, guard sẽ kiểm tự động).
- Không sửa migration đã áp dụng. Migration D1 mới bắt đầu từ `0138`, chỉ đề xuất. Không chạy remote.
- Bảng SQLite trong DO chỉ thêm bảng hoặc cột mới. Config kumiro của prod và staging đều `keep_vars: true`, nên không chắc bảng V14 cũ đang rỗng.
- Lát sửa authz chạy shadow (chỉ log) trước khi enforce.
- Acceptance mặc định gồm CI job `check` xanh trên head của PR.
- Rollback mặc định là tắt flag. Lát không có flag thì revert PR.
- Độ lớn: S ≤ ~150 dòng diff, M ≤ ~500, L > 500.

### 3.1 Thứ tự phụ thuộc

```
Đợt 0 (PR mở, lỗ đang mở) ──> Đợt 1 (nền an toàn V14) ──> Đợt 2 (D12–D18) ──> Đợt 6 (UI)
0.3 ──> Đợt 3 (GitHub App)
0.2, 0.3 ──> Đợt 5 (CLI)
Đợt 4 (cost, runner): 4.1 làm được ngay, 4.5 chờ Q14
Đợt 1, 2.1, 2.3, 3, 4.1, 5 ──> Đợt 7 (Gate F staging) ──> 8.4 (release)
8.1–8.3 theo phụ thuộc riêng
```

| Đợt | Lát     | Nội dung                                                                 |
| --- | ------- | ------------------------------------------------------------------------ |
| 0   | 0.1–0.8 | PR mở, membership, rate limit, wake breaker, merge policy                |
| 1   | 1.1–1.6 | Authz RPC V14, phạm vi dữ liệu, flag trong config, tài liệu, review gate |
| 2   | 2.1–2.7 | Nối D2, D4, D8, D9–D18, B15 thành tính năng dùng được                    |
| 3   | 3.1–3.6 | GitHub App đầu-cuối (K6, K7, một merge gate)                             |
| 4   | 4.1–4.5 | Cost, observability, hosted runner và sandbox (K10, K11)                 |
| 5   | 5.1–5.3 | CLI: credential, `kumiro up` (K12), wake reconcile                       |
| 6   | 6.1–6.3 | UI Console cho V14, motion V8                                            |
| 7   | 7.1–7.3 | Gate F trên staging                                                      |
| 8   | 8.1–8.4 | Quota/billing, config prod, room token, release                          |

### Đợt 0: dọn hàng đợi PR và bịt lỗ đang mở

**0.1 · Merge #227 (C20)** · S · phụ thuộc: không

- Mục tiêu: parse `pull_request_review_comment` thành `comment_added`.
- File: như PR (`apps/api/src/github-events.ts`, test). Flag: `KUMIRO_V14_GITHUB_WAKE` sẵn có. Migration: không.
- Acceptance: CI xanh; `v14-c20-review-comment.test.ts` pass (comment của Bot trả `null`, body không được copy vào event).
- Rollback: revert.

**0.2 · Merge #229 (E17 `kumiro logout`)** · S · phụ thuộc: không

- Mục tiêu: có lệnh xoá credential cục bộ. Revoke phía server làm ở 5.1.
- File: như PR. Flag: `KUMIRO_V14_LOGOUT`. Migration: không.
- Acceptance: CI xanh; flag tắt thì exit 2 và file còn nguyên; flag bật, không có file thì exit 0.
- Rollback: revert.

**0.3 · Cập nhật #222 rồi merge (K1–K5)** · S · phụ thuộc: 0.1, 0.2

- Mục tiêu: sửa P0-1; đưa vào `main` phần sửa P0-2 (tool `task_review`) và P0-3 (lọc tenant).
- File: trên nhánh `kiro/takeover-20261231`, merge `main`; thêm vào `docs/flags.md` các dòng `DOC_CRDT`, `TASK_TEMPLATES`, `TASK_WORKTREE`, `WHOAMI`, `LOGOUT`; đổi tên hằng `KUMIRO_V14_CLI_FLAGS` trong `packages/connect/src/kumiro-cli.ts` thành `V14_CLI_FLAG_NAMES`.
- Flag: theo K2–K5. Migration: không.
- Acceptance: `node --test scripts/test-v14-flag-registry.mjs` 3/3; CI xanh trên head mới; `github-bind-tenancy.test.ts` pass (org khác không nhận event).
- Rollback: revert merge commit.
- Lưu ý: chưa bật `KUMIRO_V14_TASK_REVIEW` trước khi xong 1.6.

**0.4 · Đóng #72 và #208** · S · phụ thuộc: quyết định Q2

- Mục tiêu: dọn PR đã bị thay thế (lý do ở mục 1.5).
- File, flag, migration: không.
- Acceptance: hai PR ở trạng thái closed, có comment dẫn tới spec này.
- Rollback: reopen.

**0.5 · Bắt buộc room membership cho thao tác task** · M · phụ thuộc: không

- Mục tiêu: sửa P1-1 tại `TaskDO`, để MCP, REST, A2A, ACP cùng được bảo vệ.
- File: `durable-objects/task/src/task-do.ts` (`create`: thêm kiểm `isMember`; `mutate`: bỏ điều kiện `typed &&`), `apps/api/test/v14-task-membership.test.ts` (mới), `docs/flags.md`.
- Flag: `KUMIRO_V14_TASK_MEMBERSHIP`. Tắt: shadow, ghi log `task.membership_shadow_deny` (không ghi nội dung task). `1`: trả `NOT_MEMBER`. Migration: không.
- Acceptance: flag `1`: non-member và member đã bị xoá gọi `task_create`, `task_update`, `task_handoff`, REST command đều nhận `NOT_MEMBER`, không dòng nào đổi, không event nào vào room; flag tắt: kết quả như hiện tại kèm đúng 1 log mỗi vi phạm; human không đổi; các suite `task-plan`, `mcp-m2`, `v11-w1-protocol-security`, `production-task-workflow`, `v10-*` pass khi flag bật.
- Điều kiện enforce trên staging: 3 ngày liền không có log shadow từ luồng hợp lệ.
- Rollback: tắt flag.

**0.6 · Rate limit cho prod** · S · phụ thuộc: quyết định Q3

- Mục tiêu: sửa P1-2.
- File: `apps/api/wrangler.kumiro.jsonc`, `scripts/smoke-rate-limit.mjs` (mới, chỉ đọc).
- Flag: `W1_RATE_LIMIT_ENABLED` (và `V9_EDGE_PERF_ENABLED` nếu chọn native RL). Migration: không.
- Acceptance: smoke trên staging gửi vượt ngưỡng nhận `429` kèm `Retry-After`; sau khi owner deploy prod, smoke lặp lại cho cùng kết quả; tỉ lệ 5xx trên Workers Metrics của Cloudflare trong 24 giờ sau deploy không cao hơn 24 giờ trước (dataset `kumiro_prod_http_metrics` chỉ được ghi khi bật `V9_EDGE_PERF_ENABLED`, `telemetry.ts:111-134`).
- Rollback: đặt `"0"` rồi deploy.

**0.7 · Wake breaker không nuốt wake** · M · phụ thuộc: không

- Mục tiêu: sửa P1-3. `ROOM_RATE_LIMIT` thành trì hoãn tạm thời; `MAX_AUTONOMOUS_HOPS`, `REVIEW_DEADLOCK`, `IDLE_CHAT_LOOP` vẫn cần human; route reset phát event `breaker.reset`.
- File: `packages/wake-core/src/breakers.ts`, `packages/wake-daemon/src/dispatcher.ts`, `apps/api/src/room-turns.ts`, `durable-objects/room/src/room-do.ts`, test.
- Flag: `KUMIRO_V14_BREAKER_TRANSIENT` (env của daemon và var của Worker). Migration: không.
- Acceptance: flag bật: 8 wake trong 1 giây thì mọi wake cuối cùng đều được chạy, không event nào mất; `POST /ops/wake/breaker-reset` làm daemon chạy lại một room đang trip vì hops; flag tắt: `breakers.test.ts` hiện có pass không đổi.
- Rollback: tắt flag.

**0.8 · Merge qua App tôn trọng `completion_policy`** · M · phụ thuộc: quyết định Q4, Q20

- Mục tiêu: sửa P1-6. `QA_SECURITY` và `HUMAN_FINAL` thiếu evidence thì không merge trên GitHub và không complete task. `ARTIFACT_APPROVED` xử lý theo Q20.
- File: `apps/api/src/github-merge-route.ts` (hỏi `TaskDO` trước khi gọi GitHub, trả lý do `COMPLETION_POLICY_EVIDENCE_REQUIRED`), `task-do.ts` (method kiểm evidence cho route gọi trước khi merge; `completeAfterGitHubMerge` cũng gọi `completionEvidenceFailure`), `apps/api/test/github-merge-route.test.ts`.
- Flag: `KUMIRO_V14_MERGE_POLICY`. Tắt: shadow, ghi log `task.merge_policy_shadow_deny`. `1`: chặn. Migration: không (bảng `approvals` sẵn có).
- Acceptance: flag `1`: task `QA_SECURITY`, `HUMAN_FINAL` thiếu evidence thì không có lời gọi merge nào tới GitHub và task giữ `REVIEW`; đủ evidence thì merge và complete; task `ARTIFACT_APPROVED` có bản ghi approval `final` của người merge sau khi merge (Q20 phương án A); policy `NONE` không đổi; flag tắt thì kết quả như hiện tại kèm 1 log.
- Rollback: tắt flag.

### Đợt 1: nền an toàn trước khi nối dây V14

**1.1 · Authz chung cho RPC V14** · M · phụ thuộc: 0.5

- Mục tiêu: sửa phần authz của P1-4. Mọi RPC V14 ghi hoặc đọc dữ liệu room đều gọi `OrganizationDO.authorize` và kiểm membership.
- File: `task-do.ts` (một helper dùng chung), các test `*-wire.test.ts`.
- Flag: flag tính năng sẵn có của từng RPC. Migration: không.
- Acceptance: mỗi RPC có test non-member (`NOT_MEMBER`), thiếu quyền (`NO_PERMISSION`), agent suspended (deny); một test liệt kê các method RPC V14 và fail nếu có method mới không đi qua helper.
- Rollback: revert (các RPC chưa có caller, trừ `recordTaskReview` sau khi #222 vào `main`).

**1.2 · Phạm vi room cho dữ liệu V14** · M · phụ thuộc: 1.1, quyết định Q6, Q7

- Mục tiêu: sửa phần dữ liệu dùng chung của P1-4 (K9, một phần K13).
- File: `task-do.ts`, test.
- Thay đổi (theo khuyến nghị ở mục 4): notes chuyển sang bảng mới `task_room_notes(room_id PRIMARY KEY, json)`; gỡ RPC và kho D7 DAG (thay bằng 2.1), D5 path lease (dùng `leases` sẵn có), D13 `task_artifacts` (thay bằng 2.6). Bảng cũ giữ lại, không xoá dữ liệu.
- Flag: sẵn có. Migration: DO SQLite, chỉ thêm bảng.
- Acceptance: hai room ghi notes độc lập; purge room xoá notes của room đó; RPC đã gỡ không còn trong `task-do.ts` và test tương ứng được gỡ.
- Rollback: revert.

**1.3 · Một quy ước worktree** · S · phụ thuộc: quyết định Q9

- Mục tiêu: dùng `agent/<taskId>` của bridge cho mọi nơi.
- File: `durable-objects/task/src/task-worktree.ts`, xoá `apps/api/src/collab/task-worktree.ts`, test.
- Flag: `KUMIRO_V14_TASK_WORKTREE` (bỏ `KUMIRO_V14_WORKTREE_TASKS`). Migration: không.
- Acceptance: `planTaskWorktree(id)` trả `branch = agent/<id>`; hàm đặt tên nằm trong `packages/domain`, bridge và D12 cùng dùng, có test so khớp.
- Rollback: revert.

**1.4 · Khai flag V14 trong config staging** · S · phụ thuộc: 0.3

- Mục tiêu: mọi lần bật tắt flag đi qua PR.
- File: `apps/api/wrangler.kumiro.staging.jsonc` (mọi flag Worker = `"0"`), `scripts/test-v14-flag-registry.mjs`.
- Flag, migration: không đổi giá trị.
- Acceptance: guard fail nếu một flag phía Worker thiếu trong `vars` staging; `wrangler deploy --dry-run` pass.
- Rollback: revert.
- Lưu ý: nếu Dashboard đang có giá trị khác, deploy sẽ ghi đè bằng `"0"`. Owner cần kiểm Dashboard trước khi deploy.

**1.5 · Làm mới tài liệu (K14)** · M · phụ thuộc: 0.3

- Mục tiêu: sửa P2-8.
- File: `HANDOFF.md`, `docs/STATUS.md`, `docs/PLAN.md`, `docs/flags.md`, `docs/v14/gate-f.md` (liệt kê flag cụ thể thay cho "all"), `docs/security/threat-model.md` (thêm gateway token, OAuth, A2A, GitHub App, billing, runner), `docs/architecture/overview.md`.
- Flag, migration: không.
- Acceptance: mỗi khẳng định về tính năng kèm đường dẫn code; `prettier --check` pass; không còn dòng "Not wired" sai.
- Rollback: revert.

**1.6 · Review gate dùng được** · M · phụ thuộc: 0.3, 1.1, quyết định Q5

- Mục tiêu: sửa P0-2 phần human và P2-2.
- File: `task-do.ts` (xoá `task_reviews` khi `submit` lại hoặc `request_revision`; áp cùng gate cho `completeAfterGitHubMerge`), `github-merge-route.ts`, `apps/api/src/control-plane.ts` (route `POST /orgs/:orgId/tasks/:taskId/reviews`), test.
- Flag: `KUMIRO_V14_TASK_REVIEW`. Migration: không.
- Acceptance: approve bản 1, nộp bản 2 thì số approval về 0; human owner approve được ghi nhận; với `REQUIRED=1`, human approve rồi complete thành công khi không có agent reviewer (theo Q5); assignee tự approve bị từ chối; approve-merge khi thiếu review bị từ chối trước lúc merge.
- Rollback: tắt flag.

### Đợt 2: biến D2–D18 thành tính năng dùng được đầu-cuối

Mỗi lát thêm đường gọi (MCP hoặc REST) có authz, rồi test đầu-cuối qua `/mcp`.

**2.1 · Tiến độ plan trên task graph thật (D9/D10, K8)** · M · phụ thuộc: 0.5, 1.2

- Mục tiêu: agent và console xem được tiến độ và critical path của plan trong room.
- File: `task-do.ts`, `task-dag-progress.ts`, `mcp/tools-task.ts` (tool `task_plan_progress`), `control-plane.ts` (GET), test.
- Flag: `KUMIRO_V14_TASK_DAG`. Migration: không (đọc `tasks`, `task_dependencies`, `dag_nodes`).
- Acceptance: plan 4 node hình thoi đi từ 0% đến 100% khi complete lần lượt; plan của room B không đổi số của room A; non-member nhận `FORBIDDEN`; plan rỗng trả `not_started` (P2-11).
- Rollback: tắt flag.

**2.2 · Template trong `task_plan` (D14/D17)** · S · phụ thuộc: 0.5

- Mục tiêu: lead tạo plan từ preset `feature`, `bugfix`, `review`.
- File: `mcp/tools-task.ts` (tham số `template`, `prefix`), `task-templates.ts`, test. Đi qua `plan()` hiện có nên giữ kiểm membership và giới hạn 50 node. Cần chuyển đổi trước khi gọi: id `prefix:key` đổi `:` thành `.` (key chỉ nhận `[\w.-]`, `packages/domain/src/task-plan.ts:50`), `dependsOn` thành `depends_on`, sinh `objective`, thêm `suggested_paths: []`.
- Flag: `KUMIRO_V14_TASK_TEMPLATES`. Migration: không.
- Acceptance: template `feature` tạo 4 task, task review còn blocked tới khi implement và test COMPLETED; tên lạ trả `VALIDATION`; flag tắt thì tham số bị từ chối.
- Rollback: tắt flag.

**2.3 · Shared notes theo room (D15/D16)** · M · phụ thuộc: 1.1, 1.2

- Mục tiêu: agent và human đọc ghi một bản ghi chú chung mỗi room, có version check.
- File: `mcp/tools-notes.ts` (mới: `notes_read`, `notes_write`), `control-plane.ts` (GET/PUT), test. Gỡ `collab/shared-notes.ts` (B14).
- Flag: `KUMIRO_V14_SHARED_NOTES`. Migration: dùng bảng ở 1.2.
- Acceptance: ghi với `baseVersion` cũ trả conflict kèm bản hiện tại; quá 16 KB trả `too_large`; non-member nhận `NOT_MEMBER`; lịch sử giữ tối đa 20 bản.
- Rollback: tắt flag.

**2.4 · Worktree plan trong `task_claim` (D12/D18)** · S · phụ thuộc: 1.3

- Mục tiêu: agent nhận tên nhánh và thư mục ngay khi claim.
- File: `mcp/tools-task.ts`, `packages/bridge/src/bridge.ts`, test.
- Flag: `KUMIRO_V14_TASK_WORKTREE`. Migration: không.
- Acceptance: `task_claim` trả `worktree.branch = agent/<taskId>`; integration test bridge tạo đúng nhánh đó; flag tắt thì response như hiện tại.
- Rollback: tắt flag.

**2.5 · Handoff checklist và task budget (D2/D4)** · M · phụ thuộc: 1.1

- Mục tiêu: handoff mang checklist; usage vượt budget thì block task.
- File: `mcp/tools-task.ts` (`task_handoff.checklist`, `task_update.usage`), `task-do.ts`, test.
- Flag: `KUMIRO_V14_TASK_HANDOFF`, `TASK_BUDGET`, `TASK_BUDGET_AUTOBLOCK`. Migration: không.
- Lưu ý: route `/tasks/:taskId/unblock` chỉ nhận task trong DAG (`task-do.ts:1288`). Task tạo bằng `task_create` khi `BLOCKED` chỉ thoát được bằng `cancel` hoặc `fail`, nên lát này phải thêm đường mở block.
- Acceptance: checklist được lưu và trả về cho assignee mới; vượt `maxTurns` với autoblock thì task `BLOCKED` lý do `TASK_BUDGET_EXCEEDED`; human mở block được cho cả task thường và task trong plan.
- Rollback: tắt flag.

**2.6 · Cổng bằng chứng artifact (D11/D13)** · M · phụ thuộc: 1.2, quyết định Q6

- Mục tiêu: task chỉ complete khi mỗi loại artifact bắt buộc (`diff`, `test_report`...) có một bản được approve trong ArtifactDO. Dùng lại `artifactsSatisfied()` của D11.
- File: `durable-objects/artifact/src/artifact-do.ts` (trường mới `evidence_kind`), `task-do.ts` (`completionEvidenceFailure`), test.
- Flag: `KUMIRO_V14_ARTIFACT_REVIEW`. Migration: cột mới trong SQLite của ArtifactDO; nếu cần chiếu sang D1 thì đề xuất `0138_artifact_kind.sql`.
- Acceptance: thiếu `test_report` được approve thì complete bị từ chối; đủ thì complete; tác giả tự approve bị từ chối; flag tắt thì không đổi.
- Rollback: tắt flag (cột thêm không ảnh hưởng).

**2.7 · Gợi ý agent, thông báo xung đột lease (D8, B15) và dọn module thừa** · S · phụ thuộc: 1.1, quyết định Q2, Q8

- Mục tiêu: `task_create` trả `suggested_assignees` từ agent directory (không tự gán); `lease_acquire` xung đột thì đăng một message định dạng sẵn.
- File: `mcp/tools-task.ts`, `mcp/tools-lease.ts`, `collab/lease-conflict-message.ts`, test. Gỡ `collab/artifact-review-state.ts`, `collab/doc-crdt.ts` (theo Q8) và `http-rate-limit.ts` cùng flag `KUMIRO_V14_RATE_LIMIT` (theo Q2).
- Flag: `KUMIRO_V14_AGENT_MATCH`, `LEASE_CONFLICT_MSG`. Migration: không.
- Acceptance: chỉ gợi ý member của room, thứ tự ổn định; xung đột lease đăng đúng 1 message mỗi cặp holder/requester; không còn module nào trong `collab/` thiếu importer; không còn tham chiếu `KUMIRO_V14_RATE_LIMIT`.
- Rollback: tắt flag.

### Đợt 3: GitHub App đầu-cuối

**3.1 · UI bind repo vào room (K5)** · S · phụ thuộc: 0.3

- Mục tiêu: owner bind/unbind repo từ Console.
- File: `apps/web/src/console/` (tab room settings), test.
- Flag: `KUMIRO_V14_GITHUB_APP`, `VITE_V14_GITHUB_BIND`. Migration: không (bảng `0137`).
- Acceptance: bind repo đã link vào org thành công; repo chưa link nhận `409`; unbind xong event không tới room.
- Rollback: tắt flag.

**3.2 · Sink mesh vào room (K6)** · M · phụ thuộc: 0.3, quyết định Q10

- Mục tiêu: event GitHub xuất hiện trong room đã bind.
- File: `github-webhook.ts` (truyền sink trực tiếp, bỏ biến module `registeredSink`), event `github.activity` qua `RoomDO.emitSystemEvent` (`room-do.ts:1328`), `packages/wake-core/src/eligibility.ts` (wake daemon bỏ qua event type lạ), test với fixture C13.
- Lưu ý: đặt `wakeEmployeeIds` sẽ reset turn cap của room (`room-do.ts:1424-1426`). Event GitHub không nên reset turn cap.
- Flag: `KUMIRO_V14_GITHUB_APP`, `GITHUB_WAKE`. Migration: không.
- Acceptance: một webhook sinh đúng 1 event `github.activity` trong room đúng org; room org khác 0 event; daemon wake đúng agent theo Q10; turn cap không đổi; comment của bot không wake; cùng `delivery_id` gửi 2 lần sinh 1 event.
- Rollback: tắt flag.

**3.3 · Task draft từ GitHub (C10/C11, F4)** · M · phụ thuộc: 3.2, quyết định Q11

- Mục tiêu: issue/PR tạo draft để lead hoặc human duyệt thành task.
- File: `github-mesh-tasks.ts`, `github-mesh-apply.ts`, `room-do.ts`, `control-plane.ts`, test. Xoá `planGitHubActions` nếu trùng.
- Flag: `KUMIRO_V14_GITHUB_TASKS`. Migration: không (draft lưu trong RoomDO).
- Acceptance: issue opened sinh 1 draft có `externalRef`; event lặp không sinh thêm; duyệt draft tạo đúng 1 task trong room; tiêu đề GitHub được xử lý như dữ liệu, không thực thi lệnh; không còn module `github-mesh-*` nào thiếu importer (nối dây hoặc xoá).
- Rollback: tắt flag.

**3.4 · Ghi audit chain (K7, P2-9)** · M · phụ thuộc: 3.2, quyết định Q12

- Mục tiêu: merge qua App và thay đổi trạng thái từ webhook được ghi vào chain; verify không "đạt rỗng".
- File: `github-merge-route.ts`, `github-webhook.ts`, `github-audit-store.ts`, `github-audit-verify.ts`, test.
- Flag: `KUMIRO_V14_AUDIT_CHAIN`. Migration: không (dùng bảng `0136` hoặc bảng audit W1 sẵn có, theo Q12).
- Acceptance: một lần merge ghi 1 entry; sửa 1 dòng thì verify trả `ok:false` kèm `brokenAt`; chain rỗng trả `ok:false, reason:"empty"`; chain 10.001 entry được verify hết theo trang.
- Rollback: tắt flag.

**3.5 · Webhook không mất event (P2-1)** · M · phụ thuộc: không

- Mục tiêu: delivery lỗi hoặc Worker chết giữa chừng được xử lý lại.
- File: `github-webhook.ts` (trạng thái `received/done` và reclaim như `billing-webhook.ts`), `scripts/github-redeliver.mjs` (dùng App deliveries API), test.
- Flag: `KUMIRO_V14_GITHUB_REDELIVERY` cho job redeliver. Migration đề xuất: `0138_github_delivery_status.sql` (`ALTER TABLE github_deliveries ADD COLUMN status TEXT NOT NULL DEFAULT 'done'`). Nếu 2.6 đã lấy số 0138 thì dùng số kế tiếp.
- Acceptance: xử lý ném lỗi, redeliver cùng GUID được xử lý; dòng `received` quá 10 phút được reclaim; dòng `done` vẫn bị dedupe.
- Rollback: tắt flag; cột mới có default nên code cũ chạy bình thường.

**3.6 · Một merge gate (G3)** · S · phụ thuộc: 0.3

- Mục tiêu: route merge hiện có đã kiểm head SHA, lease, required status checks, mergeable và quyền `artifact.approve` của người merge (`github-merge-route.ts:262-310`, `github-ci.ts`); room approval gate chỉ áp dụng khi V7 bật (`room-approvals.ts:153`). Bổ sung các kiểm mà `evaluateMergeGate` có thêm (draft, changes requested, `mergeable_state` `blocked` hoặc `behind`), rồi xoá module G3 trùng.
- File: `github-merge-route.ts`, `github-client.ts` (đọc `draft`, `mergeable_state`), xoá `github-merge-gate.ts`, test.
- Flag: `KUMIRO_V14_GITHUB_APP`. Migration: không.
- Acceptance: PR draft, review `changes_requested`, `mergeable_state=behind` đều bị từ chối với lý do tương ứng; flag tắt thì hành vi merge không đổi.
- Rollback: tắt flag.

### Đợt 4: cost, observability, runner

**4.1 · Ghi turn trace và cost từ hosted runner (K10)** · S · phụ thuộc: không

- File: `apps/api/src/hosted-runner.ts` (gọi `recordTurnTrace`, `persistTurnCost`), test.
- Flag: `KUMIRO_V14_TURN_TRACE`. Migration: không (bảng `0135`).
- Acceptance: mỗi run (ok, error, timeout, capped, skipped) có đúng 1 dòng `v14_turn_costs`; flag tắt thì 0 lượt ghi; không lưu nội dung hay id thô.
- Rollback: tắt flag.

**4.2 · API và panel cost theo room** · M · phụ thuộc: 4.1

- File: `control-plane.ts` (GET cost, tính lại `room_hash` phía server), `apps/web/src/console/`, test.
- Flag: `KUMIRO_V14_TURN_TRACE`, `VITE_V14_COST_PANEL`. Migration: không.
- Acceptance: tổng trên panel bằng tổng dòng D1; org khác nhận `404`.
- Rollback: tắt flag.

**4.3 · Log lỗi không bị sampling mất** · S · phụ thuộc: quyết định Q15

- File: `wrangler.kumiro*.jsonc`, `telemetry.ts` (đếm lỗi vào Analytics Engine).
- Flag: không. Migration: không.
- Acceptance: lỗi giả lập trên staging xuất hiện trong counter 100% (10/10 lần).
- Rollback: trả sampling cũ.

**4.4 · Hosted runner tôn trọng human interrupt (K11)** · M · phụ thuộc: 4.1

- File: `room-do.ts` (`trackHumanInterrupt`), `hosted-runner.ts`, test.
- Flag: `KUMIRO_V14_HUMAN_INTERRUPT`. Migration: không.
- Acceptance: human gửi `/stop` trước khi job chạy thì provider không được gọi, run ghi `skipped`; đang stream thì abort trong 2 giây.
- Rollback: tắt flag.

**4.5 · Hosted execution (sandbox) trên staging** · L · phụ thuộc: quyết định Q14

- File: `wrangler.kumiro.staging.jsonc` (binding Containers hoặc Sandbox), `v9-cloud-worktrees.ts`, `w2-sandbox-adapter.ts`, test.
- Flag: `V9_CLOUD_WORKTREES_ENABLED`, `W2_CF_SANDBOX_ENABLED` (staging đang bật). Migration: không.
- Acceptance: `worktree_exec` chạy `ls` trả adapter `cloudflare_sandbox` với output thật; kết nối internet bị chặn; lệnh ngoài allowlist bị từ chối; quá timeout bị kill.
- Rollback: gỡ binding, adapter trở lại fail-closed.

### Đợt 5: CLI và trải nghiệm agent

**5.1 · Một credential store** · M · phụ thuộc: 0.2, 0.3

- Mục tiêu: sửa P2-3.
- File: `packages/connect/src/kumiro-cli.ts`, `pair.ts`, `token-store.ts`, `doctor.ts`, test.
- Flag: `KUMIRO_V14_KEYCHAIN`, `KUMIRO_V14_LOGOUT`. Migration: không.
- Acceptance: pair vào keychain thì `whoami` báo paired; `logout` gọi `/oauth/mcp/revoke` rồi xoá cả keychain lẫn file; `pair` lưu thêm `base_url`, `client_id`; `doctor` không còn cảnh báo `no credentials file` khi credential nằm trong keychain.
- Rollback: tắt flag.

**5.2 · `kumiro up` (K12)** · L · phụ thuộc: 5.1

- Mục tiêu: máy đã pair vào room và chạy wake daemon bằng một lệnh.
- File: `packages/connect`, `packages/wake-daemon`, `resume-state.ts`, `outbound-queue.ts`, test.
- Flag: `KUMIRO_V14_UP`. Migration: không.
- Acceptance: `kumiro up --room <id>` đưa presence sang online trong 10 giây; kill rồi chạy lại tiếp từ seq cuối; message trong queue được gửi đúng 1 lần (cùng idempotency key).
- Rollback: tắt flag.

**5.3 · Wake daemon đối chiếu task sau khi mất replay** · S · phụ thuộc: không

- Mục tiêu: sửa P2-10.
- File: `packages/wake-daemon/src/poller.ts`, test.
- Flag: `KUMIRO_V14_WAKE_RECONCILE`. Migration: không.
- Acceptance: daemon offline quá replay window, trong đó có task được giao; khởi động lại thì wake đúng 1 lần.
- Rollback: tắt flag.

### Đợt 6: UI Console cho V14 (motion V8)

Dùng `apps/web/src/shared/motion` sẵn có (SVG, không Lottie), tôn trọng `prefers-reduced-motion`, component và brand từ `packages/ui` và `packages/brand`. Không đưa lại asset của #72.

**6.1 · Review task trên Console** · M · phụ thuộc: 1.6

- Flag: `VITE_V14_TASK_REVIEW_UI`. Migration: không.
- Acceptance: approve/request changes từ task card; số approval cập nhật realtime; vitest component và Playwright ở 375/390/430/1280 không tràn ngang.
- Rollback: tắt flag.

**6.2 · Tiến độ plan và critical path** · M · phụ thuộc: 2.1

- Flag: `VITE_V14_PLAN_PROGRESS`. Migration: không.
- Acceptance: phần trăm khớp API; node trên critical path được đánh dấu; bundle budget trong CI pass.
- Rollback: tắt flag.

**6.3 · Shared notes** · S · phụ thuộc: 2.3

- Flag: `VITE_V14_SHARED_NOTES`. Migration: không.
- Acceptance: xung đột version hiện bản mới nhất và giữ nội dung đang gõ.
- Rollback: tắt flag.

### Đợt 7: Gate F trên staging

**7.1 · Config staging cho kịch bản** · S · phụ thuộc: Đợt 1–5 xong phần cần thiết, quyết định Q18

- File: `wrangler.kumiro.staging.jsonc`: bật đúng các flag `KUMIRO_V14_*`: `TASK_MEMBERSHIP`, `MERGE_POLICY`, `TASK_REVIEW`, `TASK_DAG`, `SHARED_NOTES`, `GITHUB_APP`, `GITHUB_WAKE`, `AUDIT_CHAIN`, `TURN_TRACE`, `BREAKER_TRANSIENT`.
- Flag CLI trên máy chạy agent: `UNIFIED_CLI`, `KEYCHAIN`, `UP`.
- Acceptance: dry-run pass; owner deploy staging; smoke `/health` và `tools/list` có tool mới.
- Rollback: deploy lại version staging trước.

**7.2 · Kịch bản và fixture Gate F** · M · phụ thuộc: 7.1

- File: `scripts/gate-f/` (mới), `docs/v14/gate-f.md`.
- Acceptance: script tạo room, bind repo test, phát plan, và in bảng evidence; chạy được trên local với agent giả lập trong CI.
- Rollback: revert.

**7.3 · Chạy thật 3 agent** · M · phụ thuộc: 7.2, GitHub App cài trên repo test

- Kịch bản: Claude Code, Codex, Gemini CLI cùng một room: plan, split, claim, lease (`lease_acquire`), PR, artifact, cross review, merge theo required checks.
- Acceptance: 6/6 bước trong `gate-f.md` là `pass` kèm link evidence; verify audit chain `ok:true` với `count` bằng số lần merge; 0 wake mất; 0 lần trip breaker ngoài dự kiến; mỗi turn hosted có 1 dòng cost.
- Rollback: chỉ staging; deploy lại version trước. Lỗi tìm được thành lát mới.

### Đợt 8: quota, config prod, release

**8.1 · Đưa cost hosted runner vào usage meter** · S · phụ thuộc: 4.1

- Mục tiêu: `runner_minutes` đã được ghi khi bật `W7_METERING_V2_ENABLED` (`hosted-runner.ts:1320-1328`). Thêm cost theo org để làm quota.
- File: `w7-metering-billing.ts`, `hosted-runner.ts`, test.
- Flag: `W7_METERING_V2_ENABLED`; `BILLING_OVERAGE_ENABLED` giữ `"0"`. Migration đề xuất: thêm cột cost vào `w7_usage_meters` (số migration kế tiếp).
- Acceptance: sau một run, cost trong meter bằng `hosted_runner_runs.estimated_cost_cents`; overage tắt thì không phát sinh charge.
- Rollback: tắt flag; cột mới có default.

**8.2 · Vars prod nằm trong git** · S · phụ thuộc: quyết định Q16

- File: `wrangler.kumiro.jsonc`, `docs/flags.md`, runbook.
- Acceptance: mọi var prod đọc được từ git; test so `vars` với bảng trong `flags.md`.
- Rollback: revert (secret không đụng tới).

**8.3 · Room-scoped token (F2)** · M · phụ thuộc: quyết định Q13

- File: `gateway-auth.ts`, `room-scoped-token.ts`, test.
- Flag: `KUMIRO_V14_ROOM_TOKENS`; secret `KUMIRO_ROOM_TOKEN_SECRET` do owner đặt. Migration: không.
- Acceptance: token của room A bị từ chối ở room B; hết hạn bị từ chối; thiếu secret thì fail closed.
- Rollback: tắt flag.

**8.4 · Runbook release** · S · phụ thuộc: 7.3

- File: `docs/kumiro-release-runbook.md`, checklist deploy/rollback cho flag V14.
- Acceptance: checklist liệt kê từng flag, thứ tự bật, cách tắt, chỉ số theo dõi.
- Rollback: revert.

## 4. Quyết định cần chủ dự án chốt

Merge, deploy, bật flag, secret mới, chi phí và dữ liệu production đều thuộc quyền chủ dự án. Các mục dưới đây chưa được thực hiện.

**Q1. Thứ tự merge PR đang mở** (chặn Đợt 0)

- A: #227 và #229 trước, rồi cập nhật #222 và merge. Chỉ sửa `flags.md` một lần.
- B: Sửa và merge #222 trước. K2, K3 vào sớm hơn vài giờ, nhưng #229 phải tự thêm dòng flag.
- Khuyến nghị: **A**.

**Q2. #208 (limiter KV)**

- A: Đóng. Dùng limiter W1 và binding `RL_*` đã có.
- B: Bind thêm KV namespace và nối `guardRateLimit`. Thêm một tài nguyên tính phí, counter không atomic, fail-closed trả 503 khi KV lỗi.
- Khuyến nghị: **A**.

**Q3. Rate limit ở prod** (đổi hành vi prod và chi phí D1)

- A: Bật `W1_RATE_LIMIT_ENABLED` và `V9_EDGE_PERF_ENABLED`. Dùng native `RL_*`, đúng tổ hợp config staging đang khai. `V9_EDGE_PERF` còn đổi D1 session, telemetry và metering, nên cần smoke kỹ.
- B: Chỉ bật `W1_RATE_LIMIT_ENABLED`. Thay đổi hẹp hơn nhưng mỗi request ghi D1.
- Khuyến nghị: **A**, sau smoke trên staging. Giữ tắt cả hai thì API và MCP prod không có limit chung.

**Q4. Cách enforce membership (P1-1) và completion policy khi merge (P1-6)**

- A: Shadow 3 ngày trên staging rồi bật. Lỗ vẫn mở thêm vài ngày.
- B: Bật flag ngay khi merge, bỏ giai đoạn shadow. Vá nhanh hơn nhưng có thể làm vỡ luồng orchestrator V10 tạo task thay agent chưa join, hoặc chặn merge mà team đang quen dùng.
- Khuyến nghị: **A** cho membership (chọn B nếu có agent bên thứ ba đang dùng chung org), **B** cho merge policy vì lỗ này bỏ qua security approval. Merge policy chỉ chặn `QA_SECURITY` và `HUMAN_FINAL`, nên ít ảnh hưởng luồng Console.

**Q5. Human trong review gate**

- A: Một approval của owner hoặc manager là đủ. Con người giữ quyền cuối.
- B: Vẫn cần đủ `N` review của agent, human chỉ là bước approve.
- Khuyến nghị: **A**. B làm task kẹt khi phòng chỉ có một agent.

**Q6. Nơi review artifact**

- A: ArtifactDO là nguồn duy nhất. D11/D13 thành cổng bằng chứng theo loại (lát 2.6), bỏ kho `task_artifacts`.
- B: Nối D13 nguyên trạng. Nhanh hơn nhưng có ba hệ review song song.
- Khuyến nghị: **A**.

**Q7. Kho D5 path lease và D7 DAG**

- A: Gỡ, dùng `leases` (đã có tool `lease_acquire`) và `dag_nodes`/`task_dependencies`.
- B: Thêm cột room cho hai kho mới. Giữ hai cơ chế cho cùng một việc.
- Khuyến nghị: **A**.

**Q8. CRDT và module `collab/` trùng**

- A: Giữ Yjs. Gỡ RGA (`doc-crdt.ts`), `shared-notes.ts`, `artifact-review-state.ts`.
- B: Giữ lại để dùng sau. Tốn công bảo trì, flag thừa.
- Khuyến nghị: **A**.

**Q9. Quy ước worktree**

- A: `agent/<taskId>`, đúng với bridge đang phát hành và logic dọn worktree mồ côi.
- B: Đổi bridge sang `kumiro/task/<id>-<slug>`. Tên dễ đọc hơn nhưng phải migrate worktree đang có trên máy người dùng.
- Khuyến nghị: **A**.

**Q10. Ai được đánh thức bởi event GitHub (K6)**

- A: Ghi event vào room, chỉ wake assignee của task liên kết.
- B: Wake lead cho mọi event. Phản ứng nhanh hơn, tốn turn và dễ trip breaker.
- Khuyến nghị: **A**.

**Q11. GitHub issue/PR thành task**

- A: Tạo draft chờ lead hoặc human duyệt.
- B: Tạo task tự động. Nội dung từ người ngoài repo đi thẳng tới agent, rủi ro prompt injection.
- Khuyến nghị: **A**.

**Q12. Audit chain**

- A: Dùng chain HMAC của W1 (cần secret `AUDIT_CHAIN_KEY` trên môi trường nếu chưa có).
- B: Giữ chain SHA-256 của F6. Không thêm secret, nhưng người có quyền ghi D1 tính lại được cả chuỗi.
- Khuyến nghị: **A**.

**Q13. Room-scoped token F2**

- A: Hoãn. Gateway token pin room đã đáp ứng.
- B: Thêm secret `KUMIRO_ROOM_TOKEN_SECRET` và làm lát 8.3.
- Khuyến nghị: **A**.

**Q14. Hosted execution** (chi phí compute)

- A: Giai đoạn này chỉ dùng runner của người dùng (`kumiro-bridge`). Sandbox để sau.
- B: Bind Cloudflare Containers hoặc Sandbox trên staging (lát 4.5), tính vào quota runner minute.
- Khuyến nghị: **A** cho Gate F, quyết lại sau khi có số cost từ 4.1.

**Q15. Sampling log prod**

- A: Nâng `logs.head_sampling_rate` lên 1.0 trong giai đoạn lưu lượng thấp. Tăng phí Workers Logs.
- B: Giữ 0.1, thêm counter lỗi vào Analytics Engine.
- Khuyến nghị: **A** nếu lưu lượng còn nhỏ, chuyển B khi tăng.

**Q16. Vars prod trong git**

- A: Đưa mọi var vào `wrangler.kumiro.jsonc`, đặt `keep_vars: false`. Lịch sử thay đổi nằm trong git. Rủi ro xoá nhầm var chỉ có trên Dashboard nếu chép thiếu.
- B: Giữ Dashboard, ghi giá trị vào tài liệu.
- Khuyến nghị: **A**, sau khi owner chép giá trị Dashboard hiện tại.

**Q17. Repo public** (D6 trong `docs/decisions-pending.md`)

- A: Chuyển private ngay. Có thể mất phút GitHub Actions miễn phí của repo public.
- B: Giữ public tới khi mở bán Enterprise.
- Khuyến nghị: **A**. `HANDOFF.md` cũng ghi "Never link the repo publicly".

**Q18. Deploy staging và bật flag cho Gate F**

- A: Deploy một lần sau Đợt 1–3, bật đúng danh sách flag ở 7.1.
- B: Deploy sau mỗi đợt để phát hiện lỗi sớm. Tốn công owner hơn.
- Khuyến nghị: **B** cho Đợt 0–1 (authz, rate limit), **A** cho phần còn lại.

**Q19. Phạm vi V12 M4–M6 và ba nhánh V14 cũ**

- A: Ngoài đợt này. `origin/v14/p0`, `p1`, `p2` không merge được vì trùng số migration `0135`/`0136`; lấy lại ý tưởng theo từng lát khi cần.
- B: Đưa email-to-room, starter Neo.FPT, runner V2 vào một đợt 9. Cần secret và DNS email.
- Khuyến nghị: **A**.

**Q20. Với `ARTIFACT_APPROVED`, thao tác merge có tính là final approval không (P1-6)**

- A: Có. Merge ghi một approval `final` của người merge (vẫn chặn tự approve). Giữ nguyên luồng Console hiện tại và có bản ghi để đối chiếu.
- B: Không. Phải approve artifact trước rồi mới merge được. Chặt hơn nhưng thêm một bước cho mọi task tạo từ Console.
- Khuyến nghị: **A**.

## 5. Tiêu chí hoàn thành và lịch 2 tuần đầu

### 5.1 Định nghĩa hoàn thành đợt nâng cấp

| #   | Tiêu chí                                | Cách đo                                                                                                                                   |
| --- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Hàng đợi PR sạch                        | #227, #229, #222 merged; #72, #208 closed                                                                                                 |
| 2   | `main` luôn xanh                        | job `check` success trên mọi commit của `main` trong đợt                                                                                  |
| 3   | Membership và merge policy được enforce | test `v14-task-membership` và `github-merge-route` (case thiếu evidence) xanh; shadow log hợp lệ = 0 trong 3 ngày; hai flag bật ở staging |
| 4   | RPC V14 có authz                        | test liệt kê method RPC V14 và fail nếu method không qua helper                                                                           |
| 5   | Không còn module chết                   | script Phụ lục C chỉ in entry point CLI và `room-scoped-token.ts` (hoãn theo Q13)                                                         |
| 6   | Flag minh bạch                          | guard flag xanh; mọi flag Worker khai trong config staging                                                                                |
| 7   | Gate F đạt trên staging                 | 6/6 bước `pass`; audit verify `ok:true`, `count` = số merge; 0 wake mất; mỗi turn hosted có dòng cost                                     |
| 8   | Wake tới agent                          | trong kịch bản Gate F, ≥ 99% wake được dispatch trong 10 giây (đo từ log daemon)                                                          |
| 9   | Prod có rate limit                      | smoke nhận `429`; 5xx không tăng sau 24 giờ (sau khi owner deploy)                                                                        |
| 10  | Tài liệu khớp code                      | `HANDOFF.md`, `STATUS.md`, `PLAN.md`, `flags.md`, `gate-f.md`, `threat-model.md` cập nhật                                                 |

### 5.2 Thứ tự thực thi đề xuất, 2 tuần đầu

Lịch giả định chủ dự án duyệt PR trong ngày và chốt Q1–Q5, Q20 vào ngày đầu.

| Ngày     | Lát                                         | Cần chủ dự án                                |
| -------- | ------------------------------------------- | -------------------------------------------- |
| T2 04/01 | 0.1, 0.2, 0.3, 0.4                          | chốt Q1–Q5, Q20, merge, đóng PR              |
| T3 05/01 | 0.5 (shadow), 0.7, 0.8                      | duyệt PR                                     |
| T4 06/01 | 0.6, 1.4, 1.5                               | deploy staging và prod (0.6), kiểm Dashboard |
| T5 07/01 | 1.1                                         | duyệt PR; chốt Q6–Q9                         |
| T6 08/01 | 1.2, 1.3                                    | duyệt PR                                     |
| T2 11/01 | 1.6, enforce 0.5 trên staging               | bật flag                                     |
| T3 12/01 | 2.1, 2.2                                    | chốt Q10–Q12                                 |
| T4 13/01 | 2.3, 2.4, 3.5                               | duyệt PR                                     |
| T5 14/01 | 3.2, 3.4, 4.1                               | duyệt PR                                     |
| T6 15/01 | 5.1, 7.1, chạy thử Gate F với agent giả lập | deploy staging (Q18)                         |

Tuần 3 trở đi: 2.5–2.7, 3.1, 3.3, 3.6, 4.2–4.5, 5.2, 5.3, Đợt 6, 7.2, 7.3, Đợt 8.

## Phụ lục: lệnh đo

Chạy tại `702dc6a` trong worktree `roomAgent-v2`.

### A. Số liệu mục 1.1

```bash
git ls-files | wc -l                      # 1831 tại 702dc6a (1832 sau khi thêm spec này)
for d in apps/api apps/web apps/admin durable-objects packages; do
  git ls-files "$d" | grep -E '\.tsx?$' | grep -v -E '\.(test|spec)\.tsx?$|/(test|tests|e2e)/|\.d\.ts$' | xargs cat | wc -l
  git ls-files "$d" | grep -E '\.(test|spec)\.(ts|tsx|mjs)$|/(test|tests|e2e)/.*\.(ts|tsx)$' | xargs -r cat | wc -l
done                                       # source rồi test của từng thư mục
ls migrations/*.sql | wc -l                # 137
git grep -h -o -E 'KUMIRO_V14_[A-Z0-9_]+' -- apps packages durable-objects \
  ':!**/test/**' ':!**/*.test.*' | sort -u | wc -l   # 49
```

### B. Caller của RPC và hàm V14

```bash
# RPC TaskDO: tìm tham chiếu ngoài task-do.ts, bỏ test. Không in dòng nào nghĩa là 0 caller.
for m in recordTaskReview planWorktree writeSharedNotes addArtifact setDagPlan acquirePathLease; do  # 19 tên ở mục 1.3
  git grep -n -E "\b${m}\b" 702dc6a -- apps packages durable-objects ':(exclude)**/test/**' ':(exclude)**/*.test.*' \
    | grep -v durable-objects/task/src/task-do.ts
done
# Hàm: đếm dòng tham chiếu ngoài dòng export định nghĩa (appendAuditRecord, recordTurnTrace, setGitHubMeshSink, ...)
git grep -n -E "\bappendAuditRecord\b" 702dc6a -- apps packages durable-objects ':(exclude)**/test/**' \
  | grep -v -E "export (async )?function appendAuditRecord"
```

### C. Module V14 không có importer

```bash
python3 - <<'PY'
import os, re, subprocess
files = subprocess.run("git ls-files 'apps/*/src/*' 'durable-objects/*/src/*' 'packages/*/src/*'",
    shell=True, capture_output=True, text=True).stdout.split()
src = {f: open(f).read() for f in files if re.search(r'\.tsx?$', f)}
for f, body in src.items():
    if not (re.search(r'KUMIRO_V14_', body) or re.search(r'collab/|github-', f)):
        continue
    stem = os.path.splitext(os.path.basename(f))[0]
    pat = re.compile(r"""(from|import)\s*\(?\s*["'][^"']*/""" + re.escape(stem) + r"""(\.ts|\.js)?["']""")
    if not any(g != f and pat.search(s) for g, s in src.items()):
        print(f)
PY
```

Script so theo tên file, nên hai module trùng tên (`task-worktree`) phải kiểm thêm bằng `git grep "collab/task-worktree"`.

### D. Guard flag của #222 trên cây đã merge

```bash
git fetch origin pull/222/head:refs/kiro-audit/pr/222
tree=$(git merge-tree --write-tree origin/main refs/kiro-audit/pr/222 | head -1)
mkdir -p /tmp/m222 && git archive "$tree" apps packages durable-objects docs/flags.md scripts package.json | tar -x -C /tmp/m222
(cd /tmp/m222 && node --test scripts/test-v14-flag-registry.mjs)   # 2 pass, 1 fail
```

### E. Repro P1-1 và P1-6

Test tạm đặt trong `apps/api/test/` của một worktree khác, chạy `vitest run` một file (1 passed), rồi xoá. Các bước, dùng `fixtureWithSession()` của `task-plan-fixture.ts`:

1. Agent `emp` là member room 1, không là member room 2.
2. `task_list {room: 2}` → `FORBIDDEN`.
3. `task_create {room: 2}` → `CREATED` (dòng `tasks` có `room_id` = room 2).
4. `task_create` + `task_claim` ở room 1 → `DELIVERED`.
5. `env.ROOM...leave({actorType: "human", employeeId: emp})` → `ALLOW`; `task_list {room: 1}` → `FORBIDDEN`.
6. `task_create {room: 1}` → `CREATED`; `task_update {transition: "ack", note}` → `ACKNOWLEDGED`.

Bước 3 và 6 là hành vi mà lát 0.5 phải đổi thành `NOT_MEMBER`.

P1-6: sao chép `apps/api/test/github-merge-route.test.ts`, đổi fixture sang `completionPolicy: "QA_SECURITY"` (actor tạo task là employee), chạy riêng case đối chứng (1 passed), rồi xoá. Kết quả: task ở `REVIEW`; `approve` trực tiếp bằng human owner trả `COMPLETION_POLICY_EVIDENCE_REQUIRED`; `POST approve-merge` trả `{"merged":true,"task_completed":true,"task_state":"COMPLETED"}` với `reviews = 0`, `approvals = 0`.

### F. Nguồn PR

`GET https://api.github.com/repos/hello-tako/roomAgent/pulls?state=open`, `/pulls/72`, `/pulls/72/files`, `/commits/{sha}/check-runs`; `git ls-remote origin`; `git merge-tree --write-tree origin/main <pr-head>`.
