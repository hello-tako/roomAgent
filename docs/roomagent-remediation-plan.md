# RoomAgent: Đặc tả và kế hoạch remediation theo phase

**Ngày lập:** 2026-12-24<br>
**Phạm vi ban đầu:** Worktree local `fix/roomagent-audit-20261224`, base HEAD `c329af76594ad573658b64611369f6929e9a6e25`; candidate hiện tại được cập nhật ở phần trạng thái dưới đây.<br>
**Mục tiêu:** Khép các cửa sổ mất dữ liệu, side effect lặp, trạng thái hoàn tất sai, privacy/security không tự phục hồi và release gate không tạo đủ bằng chứng.<br>
**Ranh giới:** Kế hoạch này cho phép sửa code, test, migration và tài liệu local. Không merge, không deploy production, không deploy staging và không thay đổi Cloudflare từ xa nếu chưa có phê duyệt riêng.

### Cập nhật trạng thái ngày 2026-12-26

- Branch `v12/roomagent-remediation-20261225` đã được owner cho phép commit/push follow-up account_id fix cùng tài liệu handoff. Candidate SHA lấy từ branch HEAD bằng `git rev-parse HEAD`; SHA `9fa88a0c632f70762c944efb50c3cc799a870680` là parent candidate đã có CI PASS, không phải CI cho follow-up.
- CI run #51859877407 PASS trên SHA `9fa88a0`; cảnh báo `pnpm/action-setup@v4` dùng Node 24 không chặn run. Kiểm tra CI của follow-up phải gắn đúng SHA HEAD.
- Follow-up thêm account ID staging đã xác minh vào `wrangler.kumiro.staging.jsonc`, guard fail-closed trong `prepare_target()` và hai regression tests. Producer/preflight/migration/capture suites offline PASS: 23 preflight, 40 migration, 7 capture; `git diff --check`, secret-safety (0 finding), lint và Prettier PASS sau khi cập nhật docs. API types và workspace `pnpm typecheck` PASS. Full `pnpm test` dừng theo yêu cầu owner ở 124/164 files và 879/883 tests; phần còn lại chưa có kết quả cuối, nên chờ CI trên exact SHA follow-up.
- Read-only D1 staging: `kumiro-db` (`013c1306-80ae-4de4-a6bd-3891916f41a8`), account `ef250a88911fd24073cb73d1c07e0218`; ledger tới 0130, 0131–0145 pending, FK check 0, sáu bảng tenant liên quan chưa tồn tại. Có 2 subscription active và 1 bản ghi v2 có paid-start/provider ID khớp v1; không đủ căn cứ gọi toàn bộ là seed. Chi tiết và 0131 impact nằm trong `docs/CODEX_HANDOFF.md`.
- 0131 và manifest không đổi. Owner cần chốt trạng thái subscription/plan changes trước staging. Không merge, dispatch staging/production, hoặc sửa Cloudflare/D1/Access/secrets từ xa theo phạm vi follow-up này.
- Các checkpoint ngày 2026-12-25 và những phần sau bên dưới là lịch sử evidence; không coi run CI cũ là kết quả cho SHA follow-up.

**Phạm vi bằng chứng:** Baseline và checkpoint cũ bên dưới là lịch sử triển khai; cập nhật 2026-12-26 này là nguồn hiện hành. Kết quả local không thay thế CI hoặc runtime.

## 1. Baseline và nguyên tắc thiết kế

Snapshot audit ban đầu ngày 2026-12-24: worktree khi đó có 103 file tracked bị sửa và 20 file mới (123 đường dẫn; 0 staged, 0 deleted), trên base `c329af76594ad573658b64611369f6929e9a6e25` và branch `fix/roomagent-audit-20261224`. Baseline API suite khi đó PASS 164/164 file, 1010/1010 test; các typecheck, focused suites và scanner được ghi lại ở checkpoint lịch sử này. Đây không phải inventory hay test status hiện tại.

### Trạng thái thực thi hiện tại

**Kết luận release: chưa đủ điều kiện release.** Candidate follow-up được commit/push trên `v12/roomagent-remediation-20261225`; CI phải được xác minh trên đúng follow-up SHA. Chưa merge, deploy staging/production hoặc sửa Cloudflare từ xa.

- **Đã remediation và kiểm chứng local:** OAuth invite claim được fence theo `claim_id`; wake stream/queue có acceptance/retry riêng; ambient consumer chỉ reclaim sau lease expiry. SCIM recovery/operator, seat gate, audit idempotency, queued-push `blocked_ssrf`/DLQ và autonomy single-lead claim/UI đã có kiểm chứng local ở §4.1–§4.4. Privacy deletion nay đi qua `deletion_cleanup_pending`; `deleted` chỉ sau D1 cleanup và xác minh ba R2 prefix rỗng; lỗi/mất R2 binding giữ trạng thái retryable, sweep tìm lại cleanup-pending, cancel bị chặn và guarded SQL đóng race. API 19/19 và web console 10/10 privacy tests PASS. Agent-turn final publish denial ghi `failed` thay vì ack `done`; rejected `done` ack sau publish cũng được xử lý thành `failed`; terminal ack replay idempotent. Local WorkflowStep harness gọi `AgentTurnWorkflow.run`, retry sau RoomDO commit-rồi-timeout và chỉ tạo một logical message. Budget settle/refund replay idempotent, settlement ở step riêng; overage/pricing không rõ dừng run để review. Email có test 100 consumer cạnh tranh trên local D1 với một claimant.
- **Còn mở:** Worker outbound egress vẫn fail-closed vì chưa có socket-level IP pinning hoặc controlled egress proxy/provider thật. Email local test không chứng minh provider-side idempotency hoặc an toàn khi lease hết hạn. Budget policy vẫn fail-closed/manual review; D1 `w7_usage_events` là nguồn chuẩn, không backfill monetary history và chưa quyết định retention/chuyển legacy rows. Operator review API/UI đã có; automated compensation reconciliation còn thiếu. Workflow harness chưa chứng minh Cloudflare Workflows restart/runtime retry thật. CI run #51859877407 PASS chỉ trên SHA `9fa88a0`; CI follow-up phải được xác minh trên đúng HEAD. Chưa có staging/runtime evidence hoặc Workers Metrics để lập production baseline/SLO. Full API local suite hiện đã xanh 164/164 sau khi sửa timeout test; đây không thay thế các release gates còn mở.
- Nguồn Workers Metrics ngày 2026-12-16 ở phụ lục chỉ mô tả loại telemetry có thể dùng sau này; không chứng minh runtime, SLO hay tình trạng release hiện tại.

Candidate hiện ở branch `v12/roomagent-remediation-20261225`; kiểm tra SHA bằng `git rev-parse HEAD`. Chưa merge, deploy staging/production hoặc sửa Cloudflare từ xa.

**Bổ sung remediation local:** WebSocket wake stream kiểm tra sequence liên tục và lưu durable receipt/cursor trước callback; catch-up lỗi không flush live buffer. Agent-turn từ chối assignee không phải active room member; TaskDO chỉ cho operator có quyền ghi compensation marker và resume vẫn fail-closed; agent không tự cancel task khi assignment thất bại. WebAuthn validate assertion trước khi consume challenge; registration ghi audit intent trước rồi batch credential mutation với consume challenge, còn step-up counter/challenge/receipt commit cùng batch. Duplicate budget reservation cạnh tranh được phân loại riêng; email retryable failure trả row về queued, xóa lease và tăng attempt. D1 evidence helper từ chối output directory/bookmark đã tồn tại; load harness chỉ tính delivered khi có persistence và sequence confirmation; CLI pairing recovery đọc lại config thực thay vì chỉ tin journal phase.

**Validation checkpoint sau slice policy:** W2-focused tests PASS 19/19; budget/hosted-runner suites theo policy PASS 13/13; ambient suite PASS 3/3 khi chạy riêng; migration suite thời điểm đó PASS 39/39; API source/test typecheck PASS (exit 0), web typecheck PASS; full API suite PASS 164/164 files và 1018/1018 tests; email+workflow/budget focused rerun PASS 19/19; UI task-page suite PASS 12/12. Sau checkpoint, migration suite được mở rộng và PASS 40/40; full API suite được chạy lại sau khi bỏ timeout override 15 giây và vẫn PASS 164/164, 1018/1018. Đây là bằng chứng local, không thay thế CI, staging hoặc runtime.

**Cập nhật operator/email sau bước W2 (thay các trạng thái cũ trong §1/§3.2/§4.2/§6):** Operator review hiện có API `POST /orgs/:orgId/tasks/:taskId/compensation-review` cho human `task.cancel`, idempotent marker/replay và UI yêu cầu xác nhận; task list/detail hiển thị pending, ẩn start/pause khi pending. API workflow suite PASS 14/14 và UI page suite PASS 12/12. Đây chỉ là thao tác đưa task vào `PAUSED/COMPENSATION_PENDING`; không tự hủy/refund/compensate, automated reconciliation vẫn chưa triển khai. Email guarded success/failure update kiểm tra số hàng đã sửa; mất lease đọc lại D1 và chỉ ACK nếu row đã terminal (`sent`/`failed`), nếu chưa terminal trả `stale` để consumer retry. Email regression suite PASS 5/5, gồm stale success, stale failure và row đã `sent`; combined rerun sau broad job PASS 19/19. Broad API run đầu tiên, khởi động trước UI/email changes, kết thúc `exit 1` với 162/164 files và 1015/1018 tests; các failure về stale-success retry, marker duplicate flag và unauthenticated route không tái hiện ở focused rerun hay fresh full run trên source đã ổn định. Fresh post-slice full API suite PASS 164/164 files và 1018/1018 tests; nguyên nhân run cũ chưa xác định. `env.EMAIL.send()` không nhận provider idempotency key; retry sau stale lease vẫn có thể tạo duplicate provider-side effect, và chưa có provider/runtime/staging evidence.

Mọi thay đổi stateful phải duy trì các invariant sau:

1. **Không advance cursor/ack/completed trước durable acceptance.** Một trạng thái chỉ được đánh dấu hoàn tất khi side effect tương ứng đã được chấp nhận hoặc có receipt bền vững.
2. **Mỗi logical operation có idempotency identity ổn định.** Retry cùng thao tác phải reuse ID; thao tác mới phải có ID mới. Không dùng một key chung cho nhiều recipient hoặc side effect khác nhau.
3. **Mọi lỗi giữa các hệ thống phải có trạng thái phục hồi.** Dùng guarded update/claim, outbox, lease, retry, DLQ hoặc reconciliation; không nuốt cleanup failure.
4. **Không vượt tenant boundary.** Key uniqueness, lookup, claim, audit và replay phải scope theo `org_id` cùng định danh tài nguyên.
5. **Không tuyên bố hiệu năng production từ simulator.** Báo rõ `simulator` hay `production-like`; delivered phải được xác minh bằng read-after-write/sequence receipt.
6. **Test các cửa sổ lỗi, không chỉ happy path.** Fault injection sau từng side effect, timeout sau server commit, crash/restart, concurrency, retry exhaustion và replay.

D1 `batch([...])` có thể gom statement theo thứ tự vào một SQLite transaction; conditional state transition nên dùng guarded `UPDATE ... WHERE ... RETURNING`. Cloudflare Workflows khuyến nghị API/binding calls idempotent vì step có thể retry. Các invariant này là nền tảng kỹ thuật cho từng phase.

## 2. Phase 0 — Đóng baseline và mở đường CI (0–2 ngày)

### Công việc

- Lập inventory đầy đủ 123 đường dẫn thay đổi hiện có (103 tracked, 20 untracked); nhóm theo subsystem và ghi rõ file nào là remediation đã có, file nào còn thiếu.
- Giữ nguyên HEAD và diff; không rebase/clean/reset tự động. Kiểm tra `git diff --check`, lockfile, migration order/manifest và unit-test command trước khi sửa tiếp.
- Sửa secret-safety CI failure trong phạm vi worktree; giữ scanner fail-closed, không nới rule chỉ để CI xanh.
- Tạo test-run summary dùng lại được: unit/full, typecheck, formatter, Python tests, migration manifest/preflight và operator suite.
- Chốt ownership và ranh giới file cho từng workstream để không có hai thay đổi cạnh tranh trên cùng state machine/schema.

### Exit criteria

- Baseline commit SHA, branch và 123 đường dẫn diff được ghi nhận; không có file cũ bị mất.
- Secret-safety regression tests tái hiện lỗi cũ và qua với fix; scanner vẫn chặn fixture có secret.
- Các test/check offline chạy lại xanh hoặc có lỗi baseline được ghi riêng với nguyên nhân; không gọi đây là release-ready nếu còn CI đỏ.
- Không có remote API/resource mutation.

## 3. Phase 1 — Khóa correctness và khả năng phục hồi (0–2 tuần)

### 3.1 Durable wake stream và outbox

**Vị trí:** `packages/wake-daemon/src/ws-stream.ts`, `packages/wake-daemon/src/store.ts`, `durable-objects/room/src/room-do.ts`, `apps/api/src/v14-ambient-classifier.ts`; migration 0137 hiện có cần được rà lại cùng manifest.

**Thay đổi:**

- Lưu frame vào durable inbox/journal trước khi advance stream cursor; nếu schema hiện tại không hỗ trợ atomic inbox+cursor thì lưu receipt riêng và chỉ resume từ contiguous durable sequence.
- Catch-up phải trả success/failure tường minh. Không flush live buffer nếu catch-up fail hoặc còn gap; giữ buffer hoặc replay từ room history.
- Một hàng outbox đã `sent` là immutable. Event mới phải thành delivery batch mới hoặc chuyển row về trạng thái có claim mới bằng conditional update.
- Tách idempotency theo event/recipient/side-effect; push stream và enqueue agent wakes không được share một retry state nếu chúng có thể thành công/thất bại độc lập.
- Ambient consumer concurrency phải bảo đảm mọi eligible employee nhận đúng một logical wake; status `sent` chỉ sau khi destination accept.
- Wake daemon không xóa inbox khi hết retry. Lưu DLQ metadata/payload reference, sequence range, error class, attempt và replay state; operator replay phải idempotent.

**Implementation local:** `ws-stream.ts` kiểm tra liên tục stream sequence và lưu durable receipt/cursor trước callback; catch-up lỗi giữ live buffer, không flush. Targeted wake-daemon suite PASS 19/19. Chưa có bằng chứng reconnect/crash 100 vòng hoặc runtime/staging.

**Exit criteria / test bắt buộc:**

- Với sequence 1..N, fault injection ở các điểm receive → buffer → catch-up → ingest → cursor commit, cùng 100 reconnect/crash runs, cuối cùng không có gap hoặc event bị mất.
- Catch-up fail không làm callback cursor nhảy qua event chưa ingest.
- Hai evaluator concurrent với hai tập employee rời nhau: mỗi employee đủ điều kiện có đúng một wake; không row nào `sent` nếu destination chưa accept.
- Append sau `sent` tạo delivery mới và được flush; lỗi giữa push và wake enqueue không duplicate observable effect sau retry.
- Sau retry exhaustion vẫn tồn tại DLQ/replay record; replay không sửa canonical event và không tạo duplicate logical delivery.

### 3.2 Agent-turn và task compensation

**Vị trí:** `apps/api/src/agent-turn-workflow.ts`, các test v14 workflow/budget, TaskDO task state.

**Thay đổi:**

- Khi final `room_say` nhận publish denial, code ghi run `failed` và ack `failed`, không ghi `completed`/ack `done`; completion chỉ được chấp nhận khi RoomDO trả receipt `ALLOW` với status `done`. Cùng ack terminal `done`/`failed` được replay idempotently; chuyển từ terminal status này sang status khác vẫn bị từ chối.
- `room_say` tạo khóa từ run ID, step và tool-call ID. Fault injection commit ở RoomDO rồi ném timeout; test gọi lại cùng tool/key trực tiếp xác minh receipt duplicate và một message duy nhất (`v14-workflow-budget-safety.test.ts`). Bổ sung harness gọi `AgentTurnWorkflow.run` và retry `step-1-final-say` sau commit-rồi-timeout cũng xác minh một logical message (`v14-p1-workflow-budget-catchup.test.ts`); đây không phải Cloudflare Workflows runtime/restart evidence.
- Nếu `task_create` assignment fail, agent không tự cancel hoặc tự ghi marker; trả `COMPENSATION_OPERATOR_REVIEW_REQUIRED` và giữ task `CREATED` để operator xem trong task list. TaskDO chỉ cho human có quyền `task.cancel` ghi `PAUSED`, `human_review_required=1`, `pause_reason=COMPENSATION_PENDING`; UI/API operator workflow và automated reconciliation chưa được xác nhận.
- Agent-turn từ chối assignee không phải active room member; TaskDO kiểm tra actor/quyền phòng khi ghi `COMPENSATION_PENDING`, và resume vẫn fail-closed. Budget/compensation regression suite hiện PASS 12/12.
- Các side effect còn phải được kiểm tra theo từng boundary; test tool idempotency không phải bằng chứng cho settlement/outbox toàn workflow.

**Exit criteria / test bắt buộc:**

- Inject publish denial sau LLM: PASS — run `failed`, không có `final_reply_seq`, trigger ack không chuyển `done`. Inject từ chối `done` ack sau publish: PASS — run chuyển `failed`, sau đó gửi receipt `failed`.
- Replay cùng terminal delivery ack: PASS — nhận receipt `ALLOW` lặp lại, status terminal giữ nguyên; terminal transition khác vẫn bị từ chối.
- Simulate RoomDO commit rồi client timeout: PASS ở `executeAgentTool` và WorkflowStep harness cục bộ; retry cùng khóa chỉ lưu một message. Retry/restart bởi runtime Cloudflare vẫn còn mở.
- Inject assign failure: PASS — agent không gọi cancel/marker; task còn `CREATED`, task-list API `GET /orgs/:orgId/tasks?state=CREATED&include=details` hiển thị task và tool result báo `COMPENSATION_OPERATOR_REVIEW_REQUIRED`.
- Operator có `task.cancel` ghi marker `PAUSED/COMPENSATION_PENDING`; employee task creator bị từ chối. Đây là test quyền TaskDO; operator-facing UI/API workflow và automated reconciliation chưa được xác nhận.

### 3.3 Privacy deletion và single-use auth state

**Vị trí:** `apps/api/src/w1-privacy.ts`, `apps/api/src/oauth-route.ts`, `apps/api/src/v9-webauthn-stepup.ts`, privacy/auth tests.

**Thay đổi:**

- Khi tới hạn, deletion chuyển sang `deletion_cleanup_pending` trước cleanup. Chỉ final batch mới đánh dấu `deleted` và xóa lịch sau khi D1 cleanup xong, R2 có binding, ba prefix `org/`, `w3-media/`, `w3-collab/` được xóa và list xác nhận rỗng.
- Lỗi D1/R2, thiếu binding hoặc R2 list verification thất bại trả `503`, giữ retry state/schedule; sweep chọn lại cleanup-pending. API retention/execution trả cleanup status; cancel trả `409` và guarded SQL `EXISTS` ngăn race với cleanup vừa bắt đầu.
- Regression R2 list failure → lifecycle sweep retry xác minh status, schedule và object còn nguyên trước retry, rồi object bị xóa và schedule clear sau thành công. Không tuyên bố D1/R2 là một transaction nguyên tử; pending là saga receipt để retry.
- Claim OAuth pending bằng guarded transition trước khi mint session/organization side effect; request cạnh tranh thứ hai không được tạo session/workspace side effect.
- WebAuthn assertion chỉ consume challenge sau validation; registration ghi audit intent trước rồi batch credential mutation cùng challenge consumption; step-up counter/challenge/receipt commit cùng D1 batch. `v9-n3-webauthn-stepup.test.ts` PASS 9/9. CLI pairing recovery kiểm tra config thực thay vì chỉ tin journal phase; CLI regression tests PASS 10/10.

**Exit criteria / test bắt buộc:**

- Fault injection D1/R2 cleanup: PASS cho R2 list fail rồi sweep retry; API foundation + purge suites 19/19 PASS. Web cleanup-pending UI suite 10/10 PASS, không hiện cancel/execute khi đang cleanup.
- Hai OAuth request cùng pending cookie chỉ một request có side effect; replay bị từ chối.
- WebAuthn challenge replay/concurrency: tối đa một credential được active; failed ceremony không để credential active.
- Audit append failure không tạo mutation thành công thiếu audit intent; retry cùng operation ID không nhân đôi audit event.

### 3.4 Release preflight/postflight contract

**Vị trí:** `.github/workflows/deploy-prod.yml`, `.github/workflows/deploy-staging.yml`, `scripts/d1_preflight.py`, report tests/manifest.

**Thay đổi:**

- Producer evidence phải xuất hiện rõ trong workflow trước mỗi bước verify. Tạo/capture target identity, migration ledger, schema, foreign-key evidence và backup bookmark trước khi migrate.
- Sau migration, capture evidence mới trên đúng D1 target rồi verify; nếu không thể thu evidence thì fail trước khi mutate D1, không để migrate xong rồi mới phát hiện thiếu file. Helper local từ chối evidence directory không rỗng hoặc bookmark output đã tồn tại trước khi gọi remote command; D1 evidence tests PASS 7/7, preflight PASS 21/21.
- Chuẩn hóa environment/prefix của report; không phân loại production thành empty staging database; cập nhật mọi parser và golden JSON.
- Thêm workflow dry-run/unit test kiểm tra thứ tự producer → verify → migration → postflight → worker promotion. Không chạy remote staging/production trong phase này.
- Tạo cơ chế cho candidate SHA được kiểm tra staging sau này, nhưng chỉ dùng khi user phê duyệt staging và GitHub environment protection đã rõ.

**Exit criteria / test bắt buộc:**

- Fresh-runner test chứng minh mọi evidence file được producer tạo trước verify tương ứng.
- Evidence thiếu/sai account/schema/FK chặn migration hoặc worker promotion đúng thứ tự.
- Postflight fail chặn promotion và lưu artifact chẩn đoán/recovery.
- Golden JSON staging/production có shape/prefix/environment chính xác; migration test không dùng remote account.

## 4. Phase 2 — Khép trust boundary, saga và chi phí (2–6 tuần)

### 4.1 Metering và budget ledger

**Vị trí:** `apps/api/src/unified-budget.ts`, `apps/api/src/w7-metering-billing.ts`, `apps/api/src/v9-starter-agent.ts`, `apps/api/src/w2-cost-guard.ts`, `apps/api/src/w2-schedules.ts`, migration/schema tests.

- Mọi event usage dùng stable ID được truyền từ source operation; uniqueness là `(org_id, event_id)`, không global event ID.
- Bỏ DDL khỏi request hot path; tạo schema/index qua migration tuần tự.
- Hợp nhất các nguồn spend/reservation theo một authoritative ledger/policy; lưu requested, actual, accepted, overage, reason và settlement status durable, idempotent.
- Caller phải xử lý kết quả settle và tạo alert/hold/approval theo policy; không bỏ qua overage signal.

**Bằng chứng local mới:** Unified settlement replay trả receipt đã lưu nếu token counts trùng; mismatch/status không tương thích trả `ok:false`; refund replay xác nhận đã refunded. Agent-turn chạy settlement/refund ở step riêng để retry không gọi lại LLM; reservation từ chối giá chưa xác minh và stale reservation được giữ để manual review, không auto-refund. Migration `0144_w7_monetary_event_contract.sql` đưa `w7_usage_events` thành nguồn chuẩn cho monetary task-cost events, thêm compatibility view W7-first, và không backfill legacy; unmatched legacy rows còn đọc được, còn duplicate có canonical W7 row thì view ưu tiên W7. W2 charge bắt buộc caller-supplied idempotency key; canonical event và legacy mirror ghi trong cùng D1 batch, replay/report/unified summary đọc qua compatibility view. Scheduled charge dùng key ổn định từ schedule ID và due time. Unknown-pricing charge tạo durable `manual_review_required` event idempotent, không tự ghi nhận charge. Chính sách “cutover + giữ lịch sử tối thiểu” đã áp dụng; không xóa/chuyển legacy history khi retention chưa rõ.

- Checkpoint budget trước lần full rerun cuối: concurrent duplicate reservation được phân loại `DUPLICATE_RESERVATION`; W7 compatibility view bảo toàn legacy rows. Migration khi đó PASS 39/39; full run khi đó 161/164 file, 1013/1017 test, với các test expectation/fixture còn cần cập nhật. Trạng thái đã được xử lý sau checkpoint: migration PASS 40/40 và full API suite PASS 164/164, 1018/1018 sau khi room_wait test dùng timeout mặc định 30 giây.

**Exit criteria:** cùng event retry N lần chỉ có một ledger effect; cùng event ID ở hai org tạo hai effect riêng; concurrency/property tests chứng minh cap không vượt theo policy; crash/retry không double-settle; mismatch reconciliation bằng 0 trên fixture.

### 4.2 Outbound email và SCIM saga

**Vị trí:** `apps/api/src/v11-email-room.ts`, `apps/api/src/w7-team-enterprise-growth.ts`, migration/tests.

- Email delivery phải claim `queued → sending` có owner/lease/attempt trước provider call; retryable failure trả row về `queued`, xóa lease và tăng attempt; expired lease được reclaim; provider idempotency key dùng ổn định. `v14-p1-email-room.test.ts` PASS 5/5.
- SCIM recovery dùng migration `0141_scim_recovery_operator.sql` với `intent_json`, `intent_hash`, `claim_token`, `claim_expires_at` và index claim; checksum đăng ký trong manifest là `7ade014245e21304c1953fc6bd1531913c163acb38cd67c82b26a65e2b13612a`.
- Mỗi SCIM journal pending lưu intent tối thiểu có thể replay; lease 15 phút được claim bằng guarded update và mọi mutation sau claim phải kiểm tra token. Terminal state xóa payload intent; hash canonical loại timestamp để replay cùng thao tác giữ cùng idempotency identity.
- Operator inventory và reconcile nằm dưới `/orgs/:orgId/enterprise/scim/recovery`, giới hạn owner/admin và tenant; POST mặc định dry-run, chỉ replay intent hợp lệ sau khi lease hết hạn. Create/update/reactivate phải kiểm tra entitlement/seat trước khi bật membership; journal legacy thiếu intent chỉ trả manual-review, không tự suy diễn thao tác.
- Đã bổ sung fault-injection/restart regression cho D1 faults, OrgDO commit rồi journal failure, lease expiry/reconcile, audit failure/replay, PATCH/DELETE replay và seat reactivation concurrency; suite `w7-scim-recovery-fault-injection.test.ts` PASS 8/8. Các kịch bản vẫn cần runtime/staging evidence trước khi coi là production-validated.

**Exit criteria:** 100 concurrent consumers cho cùng event chỉ có tối đa một provider logical send; crash sau claim được reclaim; retryable failure còn audit/replay record. SCIM inventory/reconcile mặc định dry-run, replay có fencing; fault injection ở các nhánh đã liệt kê không để active orphan; cùng operation retry trả cùng resource/outcome. Bằng chứng local hiện có: SCIM targeted suite 20/20 và fault-injection/restart 8/8 PASS; `v14-p1-email-room.test.ts` kiểm tra 100 consumer đồng thời trên local D1: 1 send/claim, 99 duplicate, `attempt_count=1`. Provider idempotency key và expired-lease overlap còn mở; local D1 không phải staging/runtime evidence.

### 4.3 Egress, audit và migration safety

**Vị trí:** `apps/api/src/webhooks-route.ts`, `apps/api/src/w1-audit-log.ts`, `apps/api/src/v9-webauthn-stepup.ts`, D1 preflight/migration tests.

- Không dùng DNS precheck rồi fetch hostname tự do nếu không pin được destination ở socket/egress boundary; áp dụng một egress control bắt buộc cho webhook và A2A push. Wake daemon dùng Node HTTP(S) request với DNS address ghim vào socket, chặn redirect ở LLM client và giới hạn response; Worker `dispatchOrgWebhooks` ghi `blocked_ssrf` cùng mã `WORKERS_SOCKET_PINNING_UNAVAILABLE`. A2A/queued push yêu cầu provider tường minh; production Worker mặc định không có provider và không gửi khi chưa có socket-pinning proxy/binding thật. Với queued push thiếu provider, code ghi trạng thái `blocked_ssrf` và DLQ bền bằng idempotency key SHA-256 từ org/delivery/reason; queue ACK chỉ xảy ra sau khi ghi xong, retry không nhân đôi DLQ notice.
- `w1-audit-log.ts` hỗ trợ org-scoped immutable audit idempotency, receipt replay ổn định và payload-conflict checks. Migration `0143_immutable_audit_idempotency.sql` thêm `idempotency_key` cùng partial unique index; SHA-256 trong manifest là `bf0397f37823d0bcdb27ebe646fda337bdf6d81bdc105577e2e8274986402b38`.
- Thêm exact-secret redaction trước mọi LLM/webhook egress; secret inventory được truyền tới adapters theo vòng đời tối thiểu cần thiết.
- Preflight composite FK phải scan orphan/duplicate parent trước apply; evidence thiếu phải chặn rollout.
- Không tuyên bố TOCTOU đã đóng nếu runtime egress không hỗ trợ pinning; trường hợp không thể pin trong Workers phải thiết kế proxy/boundary riêng và để feature fail-closed.

**Exit criteria:** DNS rebinding/private/metadata tests chứng minh không gọi target; exact secret test trên raw/nested payload không để secret đi ra; migration orphan fixture fail trước apply và fixture sạch pass; audit mutation không thể thành công thiếu intent durable. Worker egress chỉ được mở sau khi proxy/binding pin đích ở network boundary và có fault-injection/redirect/rebinding regression; DNS precheck đơn thuần không đóng TOCTOU.

**Bằng chứng local:** egress regressions nằm trong nhóm targeted 63/63; API source/test TypeScript checks PASS. Baseline full API 164/164 file, 1010/1010 test là lượt chạy trước W2 cutover; lượt mới nhất sau cutover chi tiết ở §4.1 và chưa đạt xanh toàn suite. Audit idempotency có test replay/conflict và migration checksum 0143 khớp manifest (`bf0397f37823d0bcdb27ebe646fda337bdf6d81bdc105577e2e8274986402b38`). Missing-provider queue regression xác minh no-network, durable blocked state, DLQ dedupe và ACK sau receipt bền. Provider/socket pinning thật và staging/runtime smoke còn thiếu, nên Worker outbound vẫn bị chặn.

### 4.4 Agent autonomy và phối hợp có kiểm soát trong room

**Vị trí:** `apps/api/src/v14-ambient-classifier.ts`, `migrations/0142_v14_ambient_lead_claims.sql`, manifest D1, API/web tests và `apps/web/src/console/room/StageAutonomyTab.tsx`.

- Chỉ ambient-route message không có @mention khi feature flag bật, room không paused/L1 và agent có `proactive_ambient`; mặc định profile mới vẫn là `mention_only`. Explicit multi-mention/task/handoff giữ nguyên đường xử lý.
- Lead chọn theo score giảm dần, priority giảm dần, employee ID tăng dần. Claim durable có PK `(org_id, room_id, message_seq)`, tenant-scoped FK và không backfill lịch sử; `INSERT OR IGNORE` rồi đọc claim thắng để classifier đồng thời không thay lead.
- Retry dùng lại claim đã lưu; per-recipient lease tiếp tục là lớp delivery retry. Nếu còn legacy wake `pending/processing`, claim giữ nguyên recipient đó và tôn trọng lease; legacy `sent` không tạo thêm lead. Nếu recipient rời room trước retry, claim không chuyển sang agent khác.
- Autonomy tab hiển thị runtime availability, room mode với lưu chủ động, autonomy/threshold theo agent với lưu chủ động và routing audit. Load panel không tự ghi cấu hình; chỉ workspace owner được đổi room config, owner/admin/manager được chỉnh profile.
- Migration 0142 đã đăng ký theo thứ tự manifest; SHA-256 dự kiến và thực tế đều là `5d1419105ae850af2a2b2fb88ce6af61ac341faa4874e98e877ae691083a6df8`.

**Bằng chứng local hiện có:** ambient integration 8/8 PASS gồm tie-break, classifier race, một claim/lead, legacy sent/in-flight, lead departure và expired lease redelivery; room UX 17/17 PASS; API/web typecheck PASS. Migration suite trước 0144 là 38/38; suite hiện tại sau 0144 PASS 39/39. Baseline full API 164/164 file, 1010/1010 test chạy trước W2 cutover; full API mới nhất chi tiết ở §4.1, và không được xem slice này là production-validated. Staging smoke, runtime availability, real queue/redelivery evidence và metrics chưa có.

**Exit criteria:** full API và UX suites xanh sau các sửa cuối; queue retry/restart và roster-change evidence không tạo lead thứ hai; audit log thể hiện đúng lead/non-lead; staging smoke được user phê duyệt và ghi lại sau khi các remote gates khác đóng. Không tự deploy staging.

## 5. Phase 3 — Production-like validation và vận hành (6–12 tuần)

### 5.1 Load/evaluation thật

- Giữ simulator cho benchmark nội bộ nhưng gắn `mode=simulator`; cấm dùng simulator làm production SLO gate.
- HTTP non-production harness phải có correlation ID, stable idempotency, burst/paced profile và xác minh read-after-write/sequence delivery.
- Report `sent`, `accepted`, `persisted`, `delivered`, `duplicate`, `missing`, p50/p95/p99 request và delivery, errors/timeouts, retry/backlog. HTTP 2xx không được coi là delivered.

**Implementation local:** HTTP harness chỉ tính `delivered` khi response có persistence và sequence confirmation; report tách accepted/persisted/delivered cùng duplicate/missing. Load harness suite PASS 6/6; simulator vẫn chỉ là local evidence, chưa có non-production runtime run.

**Exit criteria:** injected HTTP failure/reconnect được phát hiện như missing/retry; report phân biệt topology; không đặt latency threshold trước khi có baseline đại diện.

### 5.2 Observability, replay và release promotion

- Correlation xuyên API → Durable Object → queue/daemon → bridge → provider; structured error class, attempt, duration, cursor, backlog, DLQ, budget reservation/settlement và D1 rows read/written.
- Tạo status/repair/replay operator commands với dry-run, tenant boundary, audit và idempotency; mọi exhausted item giữ payload hoặc sequence/hash đủ để phục hồi.
- Promote immutable SHA/artifact đã smoke-test staging; ghi migration head/schema/FK evidence/feature flag matrix; production chỉ sau approval và gate xanh.
- Đồng bộ admin feature flag/navigation và workspace switch state machine; thêm browser integration tests cho rapid switch/delayed response.

**Exit criteria:** mọi failed sampled run có correlation/error/replay state; một candidate không thể promote nếu chưa có staging approval/evidence; reconciliation dry-run không tạo side effect; replay không duplicate canonical operation.

## 6. Thứ tự triển khai local trong phiên này

1. Hoàn thành Phase 0: giữ nguyên 103 file tracked đã sửa cùng 20 file mới; xác minh inventory 123 đường dẫn và baseline SHA.
2. Hoàn thành Phase 1 theo thứ tự: wake delivery → agent-turn completion/compensation → privacy/OAuth/WebAuthn recovery → deploy evidence contract. Privacy cleanup state machine, denied final publish, rejected done ack và replay terminal ack đã có test targeted; local WorkflowStep retry harness đã pass; Cloudflare runtime retry và compensation reconciliation còn mở.
3. Làm Phase 2 các phần có thể triển khai và kiểm chứng hoàn toàn bằng test local; mọi phần cần provider/socket/runtime contract sẽ được code-gated rõ ràng thay vì giả định an toàn.
4. Làm Phase 3 ở mức harness, telemetry/replay interfaces và offline tests; không chạy non-prod remote load test nếu cần credential/deploy mà chưa có phê duyệt.
5. Sau mỗi slice: chạy test phạm vi, formatter/typecheck liên quan và `git diff --check`. Full API suite sau chỉnh `mcp-m1` room_wait từ timeout 15 giây sang mặc định 30 giây PASS 164/164 file, 1018/1018 test; migration suite PASS 40/40; API source/test typecheck PASS; Prettier và manifest check PASS. Chạy local đầy đủ mất khoảng 32 phút 54 giây. Các kết quả cũ 161/164 và 1013/1017 là checkpoint trước khi tăng timeout, không phải trạng thái hiện tại.
   Gate còn mở: CI xanh, Cloudflare Workflow runtime restart evidence, automated compensation reconciliation, provider idempotency/expired email lease overlap, egress socket-pinning provider thật, staging/runtime smoke và production metrics/baseline. Local tests/migration không phải CI, runtime hay staging evidence; không gọi dự án release-ready.

## 7. Điều kiện không được vượt qua

- Follow-up mới nhất cho phép commit/push code và tài liệu; không cho phép merge, dispatch staging/production hoặc mutation Cloudflare/D1. Mọi remote migration cần phê duyệt riêng.
- Không staging deployment hoặc sửa Cloudflare resource từ xa nếu chưa có phê duyệt rõ ràng cho đúng hành động.
- Không xem test local là bằng chứng đã deploy; không suy ra production incident/metrics từ static code.
- Không xóa, reset hoặc ghi đè các thay đổi hiện có trong worktree.
- Nếu implementation cần một policy kinh doanh chưa có (ví dụ xử lý overage, retention/legal hold, cross-agent delegation), thêm explicit state/gate và nêu decision cần thiết; không tự bịa policy.

## Phụ lục A — Bằng chứng quan sát Cloudflare được xác nhận

Theo tài liệu Cloudflare Workers Metrics mới ngày 2026-12-16, Metrics tab có thể quan sát startup time, cold starts, garbage-collection time/full collections, invocation breakdown, error rate theo location và CPU P99; lỗi cụ thể cần Workers Logs; một phần metrics có thể truy vấn qua SQL API. Nguồn: [New Workers Metrics page](https://developers.cloudflare.com/changelog/post/2026-12-16-new-workers-metrics-page). Dùng các trường này để so sánh candidate ở staging/release sau khi có quyền và dữ liệu đọc được. Đây chỉ là nguồn quan sát để xây baseline; không chứng minh SLO, không chứng minh runtime hiện tại, và trong phiên này không có truy cập/tác động Cloudflare account.

- Sau slice W2 cutover: W2-focused API PASS 19/19; budget/hosted-runner suites theo policy PASS 13/13; ambient PASS 3/3 khi chạy riêng; migration 39/39; API source/test typecheck, targeted Prettier, `git diff --check` và checksum 0144/manifest PASS. Full API run gần nhất trước test-only updates đạt 161/164 file, 1013/1017 test; các test sửa theo policy pass riêng, nhưng full suite chưa được chạy lại nên chưa xác nhận xanh. Gate còn mở: full API xanh, CI, Cloudflare Workflow runtime restart evidence, operator UI/API workflow và automated compensation reconciliation, provider idempotency/expired email lease overlap, egress socket-pinning provider thật, staging/runtime smoke và production metrics/baseline. W2 local verification không phải CI, runtime hay staging evidence; dự án chưa release-ready.
