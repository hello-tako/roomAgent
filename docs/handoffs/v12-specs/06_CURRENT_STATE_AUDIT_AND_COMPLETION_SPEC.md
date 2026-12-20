# Kumiro V12 — Audit trạng thái hiện tại và đặc tả hoàn thiện toàn diện

> Tài liệu này là source of truth cho lần tiếp quản sau. Nó được lập từ repository tại `v12/m3-protocols`, commit `6bd65275ac589d8c6c8c4affb12df3777c8547a5`, thời điểm commit `2026-12-19T08:31:06+09:00`. Không có staging hoặc production verification trong lần audit này.

## 1. Kết luận điều hành

Kumiro đã có một nền tảng backend, Durable Objects, console, landing, SDK và bộ migration rất lớn. Nhánh hiện tại đã hoàn tất M0, M1 và M2 ở mức kiểm chứng cục bộ theo hồ sơ bàn giao. M3 đang ở checkpoint sửa Gate E, chưa đóng. M4 đến M6 chưa bắt đầu.

Hệ thống chưa sẵn sàng để gọi là production-ready. Lý do quyết định là ba điểm sau.

1. Full test suite hiện đỏ `7/248` test API trên `67` file. Khi chạy riêng `staging-bootstrap.test.ts`, cả `6/6` test pass. Sai khác này cho thấy test isolation hoặc state leakage dưới chế độ chạy toàn suite chưa được giải quyết.
2. Gate F chưa chạy. Chưa có bằng chứng live cho Dodo, email, OAuth provider, Neo.FPT.ai, agent thật, Cloudflare Email Routing, hoặc multi-user realtime.
3. M3 còn các lỗ hổng đã được lập danh sách cụ thể ở backend, Durable Objects và frontend. Handoff hiện tại đã ghi rõ phần đã sửa và phần còn lại, vì vậy không được cắt M4 trước khi M3 đạt Gate E Delta.

Hồ sơ bàn giao trước đó tính tiến độ trung thực là `26.6%`, theo `33` task đạt automated local ở hệ số `0.5` trên tổng `62` task. Chỉ số này chưa bao gồm Gate F live.

## 2. Phạm vi và phương pháp audit

Audit này dùng các nguồn sau.

- Git history, branch graph và commit hiện tại.
- `docs/handoffs/v12-handoff-2026-12-19.md`.
- Toàn bộ hồ sơ `docs/handoffs/v12-specs/00..05`.
- Báo cáo adversarial review M3 cho backend và frontend.
- Source inventory của `apps/api`, `apps/web`, `apps/landing`, `apps/admin`, Durable Objects, packages và SDKs.
- Các lệnh kiểm chứng chạy tại repository hiện tại.

Không có thay đổi hạ tầng, secret, Cloudflare project, production deployment hoặc file cấm sửa trong audit này.

## 3. Bằng chứng kiểm chứng hiện tại

| Hạng mục                     | Kết quả                        | Ý nghĩa                                                         |
| ---------------------------- | ------------------------------ | --------------------------------------------------------------- |
| Git worktree                 | Sạch tại đầu audit             | Không có thay đổi tồn đọng từ người khác                        |
| D1 manifest                  | PASS, 134 migration            | `0131..0134` đã có trong manifest                               |
| Typecheck                    | PASS toàn workspace            | Không có lỗi TypeScript trong các package hiện tại              |
| ESLint                       | PASS                           | Không có lỗi lint                                               |
| Prettier check               | PASS                           | Không có lỗi format                                             |
| Secret safety                | PASS, `1595` file, `0` finding | Không phát hiện secret hoặc PII theo checker hiện hành          |
| UI hygiene                   | PASS, `0` violation            | i18n parity, jargon, preview identifier và dist bundle đều pass |
| Bundle budget                | PASS                           | Landing gzip khoảng `110.7 KB`, web gzip khoảng `135.0 KB`      |
| Migration tests              | PASS, `33/33`                  | Migration hiện tại giữ thứ tự và hash hợp lệ                    |
| Full `pnpm test`             | FAIL, `7/248` API test fail    | CI chưa xanh ở trạng thái hiện tại                              |
| Staging bootstrap chạy riêng | PASS, `6/6`                    | Cần tìm state leakage hoặc concurrency issue trong full suite   |
| Gate F live                  | Chưa chạy                      | Chưa có bằng chứng deploy hoặc dịch vụ thật                     |

Các warning sourcemap của MCP SDK trong test runner không làm test target riêng fail, nhưng nên được xử lý hoặc ghi nhận trong CI để log không che lấp lỗi thật.

## 4. Bản đồ code và rủi ro bảo trì

Repository hiện có 18 workspace project trong scope typecheck. Source TypeScript/TSX của API, web và Durable Objects có khoảng `307` file với tổng khoảng `279,645` dòng theo inventory hiện tại. Một số hotspot lớn nhất là:

- `apps/api/src/v10-protocol-mesh.ts` khoảng 7,388 dòng.
- `durable-objects/room/src/room-do.ts` khoảng 6,566 dòng.
- `apps/api/src/mcp-route.ts` khoảng 5,655 dòng.
- `apps/api/src/w7-team-enterprise-growth.ts` khoảng 5,466 dòng.
- `apps/api/src/v10-compliance-siem-watchdog.ts` khoảng 4,948 dòng.
- `durable-objects/task/src/task-do.ts` khoảng 4,535 dòng.
- `apps/web/src/console/W3CollabPage.tsx` khoảng 3,423 dòng.
- `apps/web/src/console/W4PacksPage.tsx` khoảng 2,686 dòng.

Đây là rủi ro trực tiếp đối với review, authorization consistency, test isolation và khả năng thay đổi UX. Hoàn thiện sản phẩm cần ưu tiên boundary rõ và module hóa theo capability. Không nên tiếp tục thêm route vào các file này khi chưa tách policy, validation, repository và response mapping.

## 5. Đánh giá backend và dữ liệu

### 5.1 Điểm đã có

- D1 có manifest và hash kiểm soát 134 migration.
- Hệ thống có API, Organization DO, Room DO, Agent DO, Task DO và Artifact DO.
- M0-M2 đã bao phủ billing/consent, room UX backend, agent metadata và phần nền chat/runner.
- M3 checkpoint đã vá nhiều đường đi về room-scoped token, read-only, moderation preflight, active room và MCP OAuth refresh backfill.
- API surface đã có billing, entitlements, rooms, agents, MCP, artifacts, webhooks, privacy và admin operations.

### 5.2 Rủi ro còn lại cần đóng trước M4

Các mục sau lấy nguyên tắc từ Gate E M3 và phải được xem là blocker của M3.

- Knock & Pair chưa nối đầy đủ các RPC mới. Cần loại bỏ hoàn toàn impersonation qua `orgOwnerId`, kiểm tra W7 RBAC và tính giao của scope giữa employee, creator và caller.
- Rate limit chưa fail-closed khi deployed request thiếu `cf-connecting-ip`.
- Chưa có org abuse lock và kiểm tra atomic cho `max_active_agents`. Cleanup provisioning phải rollback có điều kiện và ghi audit đúng thứ tự.
- Pair status cần kiểm tra active organization/room và kiểm tra tiền tố `enc:v2:` trước decrypt.
- Moderation cần validate lại metadata khi approve, dedupe idempotency, lưu đúng body của duplicate event, chặn whitespace/control characters, xử lý pause/mute và phát `message.pending_approval.resolved`.
- Các đường ghi ngoài room chat chính như threads, hosted runner, starter agent và MCP room tools phải cùng đi qua moderation và read-only policy.
- MCP event subscribe/unsubscribe, replay fork, lease, task và artifact cần room-scope fail-closed. Cần rate limit, input validation và nhánh MCP 2.0 độc lập với V10 flag.
- Webhook/event queue cần deadline 5 giây xuyên suốt cả đọc response body, delivery ID phải bao gồm `event_type`, speculative branch và active org/room phải được kiểm tra lúc enqueue lẫn replay.
- KMS transient error cần retry policy. Cặp `kind` và `signature_format` xung đột phải bị từ chối.
- `GET /orgs/:orgId/rooms/:roomId` cần trả `my_room_role` và `can_moderate` để frontend không tự suy đoán quyền.

### 5.3 Định hướng kiến trúc backend hoàn thiện

Mọi request đi qua pipeline thống nhất.

1. Parse và validate schema bằng Zod hoặc schema package dùng chung.
2. Resolve principal và room scope một lần.
3. Kiểm tra session, organization, room active, entitlement và feature flag.
4. Kiểm tra role, permission, read-only, moderation và rate limit theo capability.
5. Gọi repository hoặc Durable Object RPC với input đã chuẩn hóa.
6. Ghi audit event có actor, room, request id, result và redaction policy.
7. Trả response schema ổn định cho console, SDK và webhook consumer.

Route không được tự giải mã secret, tự tính quyền hoặc tự query trực tiếp các bảng security nếu policy service đã có capability tương ứng. Các route lớn phải được tách theo `auth`, `policy`, `repository`, `handler` và `transport`.

## 6. Đánh giá frontend, UX và i18n

### 6.1 Hiện trạng

Web hiện có 22 page-level files, console đã có nhiều module cho room, agents, collaboration, packs và admin-oriented surfaces. M3 đã thêm Universal Connect Agent Modal, Knock & Pair Radar, drawer và API agents. Landing, web và admin đều có dist bundle được kiểm tra bởi UI hygiene.

Tuy vậy, yêu cầu “dựng lại toàn bộ frontend UX/UI” chưa được chứng minh hoàn tất bằng visual evidence, Lighthouse run hoặc Playwright flow end-to-end. Các thay đổi M3 tập trung vào agent connection và room moderation. Chúng chưa phải là một hệ design system và console information architecture hoàn chỉnh theo phạm vi sản phẩm mới.

### 6.2 M3 frontend blocker

- `RoomPage` cần reset modal theo room, truyền room id hiện tại, tính `canModerate` từ API và guard khi room đổi.
- Pending approval card cần a11y đầy đủ, `maxLength`, landmark hợp lý, `aria-hidden` cho icon và trạng thái `aria-live` dễ thấy.
- Pending approval hydration cần giữ `thread_id`, phân biệt lỗi `403/404 FEATURE_DISABLED` với lỗi thật, lắng nghe event resolved và refresh khi reconnect.
- WebSocket cần parse và kiểm tra `env.room_id`, tách frame parser khỏi hook lớn và sửa reset `lastSeq`.
- `/join` cần SEO entry, main landmark, clipboard handling và mobile spacing.
- MCP OAuth consent cần xử lý `TOTP_REQUIRED`, unauthorized state và disable nút sau submit.
- Bộ test UI M3 cần mở rộng để phủ toàn bộ các case H/M/L đã nêu trong review.

### 6.3 Đặc tả frontend hoàn thiện

Console phải có một shell dùng chung cho desktop và viewport 375px.

- Sidebar thu gọn với Rooms, Tasks, Agents, Artifacts/PR, Approvals, Audit, Billing và Settings.
- Command palette với keyboard navigation, focus return và route-aware actions.
- Workspace switcher, notification center, user menu và light/dark mode.
- Room view ba vùng với agent presence, timeline realtime, task board/DAG và file lease.
- Composer có mention, thread, pending approval và trạng thái offline/reconnect rõ ràng.
- Task list/board có filter theo dữ liệu API hiện có. Không render field backend chưa cung cấp.
- Agent management có join code, session, suspend và breaker reset theo permission.
- Artifact/PR có diff viewer, review state, Approve & Merge và security approval.
- Billing hiển thị plan, trial, seats, entitlement, history và portal link theo shape API hiện tại.
- Settings bao phủ workspace, members/invites, GitHub, API/MCP token và xóa workspace hai bước.
- Empty state, loading skeleton, toast, error boundary, keyboard shortcut và focus ring phải là primitives dùng chung.

Mọi string UI phải đi qua EN, VI và JA. Không dùng literal trong JSX, không chèn email support thô. Token màu, spacing, radius, typography, elevation và motion phải nằm ở `packages/ui`, được landing, web và admin dùng chung. Logo agent phải lấy từ logo thật theo `docs/design/brand-logos.md`.

## 7. Đánh giá bảo mật, riêng tư và compliance

### 7.1 Rủi ro hiện tại

- `ultra-flags.ts` có 78 flag và đa số default là `"0"`. Đây là trạng thái an toàn cho rollout, nhưng cũng có nghĩa nhiều capability chưa được chứng minh trên đường chạy chính.
- Các flag security, rate limit, immutable audit, privacy lifecycle, entitlements và Dodo lifecycle chưa có một release profile duy nhất được ký và kiểm tra.
- Room scope và moderation có nhiều alternate write paths. Một đường bỏ sót là đủ để phá tenant boundary.
- Chưa có Gate F để chứng minh cookie, OAuth callback, Dodo webhook, email delivery, agent join và revoke behavior ngoài môi trường test.
- Chưa có bằng chứng định lượng cho rate limit, slow-loris timeout, replay protection, secret rotation và deletion completion trên dữ liệu lớn.

### 7.2 Security baseline bắt buộc

- Session token chỉ nằm trong HttpOnly, Secure, SameSite=Lax cookie trên `.kumiro.dev`, có refresh và không trả token trong JSON body.
- Mọi room-bound token phải bị từ chối khi room mismatch, archived, suspended hoặc speculative.
- Mọi write từ agent đều chịu moderation, read-only và permission policy tương ứng.
- Secret lưu dạng `enc:v2:` và chỉ decrypt tại boundary đã kiểm soát.
- Audit event có redaction, retention, chain integrity và actor attribution.
- Webhook có deterministic idempotency, bounded body read, signature validation và retry policy.
- Privacy export/delete chạy qua queue với cursor và không khóa worker bằng một batch lớn.
- Không có email thật, PII, secret hoặc repo/self-host link trong landing, satellite, console hay fixture.

## 8. Đánh giá thương mại và billing

`packages/domain/src/plans.ts` là nguồn sự thật cần giữ duy nhất cho Free, Pro và Team.

| Plan | Giá                                   | Entitlement cần chứng minh                                                    |
| ---- | ------------------------------------- | ----------------------------------------------------------------------------- |
| Free | `$0`                                  | 3 rooms, 3 agents, 14 ngày history, 100 MB, room memory, không merge approval |
| Pro  | `$8/tháng` hoặc `$80/năm`             | Merge approval và giới hạn theo domain plan                                   |
| Team | `$20/seat/tháng` hoặc `$200/seat/năm` | Tối thiểu 2 seat, tối đa 200 seat, audit log                                  |

Cần hoàn thiện các điểm sau trước khi mở bán.

- Dodo product mapping, checkout, return, webhook lifecycle, cancellation, refund và portal phải cùng một entitlement state machine.
- Query `?plan=` và `?next=` phải tồn tại xuyên suốt signup, onboarding và checkout mà không cho phép open redirect.
- Trial 14 ngày, hoàn tiền 14 ngày, seat quantity, upgrade, downgrade, failed payment và grace period phải có test riêng.
- Console Billing phải dùng đúng API shape. Không tính entitlement ở client.
- Mọi copy giá và legal link phải có EN, VI, JA, Terms, Privacy, Refund, Commerce và support email từ build environment.
- Dodo live test `$1` chỉ nằm trong Gate F và cần người sở hữu tài khoản xác nhận.

## 9. Rào cản ngoài code

Sáu điểm phụ thuộc người sở hữu sản phẩm đã được handoff và không thể thay bằng mock nếu muốn go-live.

1. Neo.FPT.ai API key và credit nhỏ cho starter runner.
2. Cloudflare Email Sending, Email Routing, SPF, DKIM và DMARC cho `mail.kumiro.dev` và `rooms.kumiro.dev`.
3. Dodo approval, OAuth callback, Turnstile keys và redirect validation.
4. Production secrets, KMS material, audit keys và quyết định keep-vars.
5. Tài khoản thật của Meta Muse, Manus Cue và Hark cho live pairing.
6. Duyệt merge chuỗi branch và lệnh rõ ràng `lên prod`.

Không tự động hóa các điểm này bằng secret giả, không ghi secret vào repository và không deploy thay chủ dự án.

## 10. Kế hoạch xây dựng hoàn thiện

### Phase 0 — Khóa baseline và test determinism

**Mục tiêu:** làm full suite xanh trước khi thêm feature.

- Tách test Cloudflare state theo file hoặc reset database/DO state giữa file.
- Chạy lại full suite ở single worker và multi-worker để xác định race.
- Thêm assertion về test isolation, cleanup và unique namespace.
- Giữ targeted test pass như regression test, không dùng nó thay full suite.

**Exit:** `pnpm test` pass lặp lại ít nhất 3 lần, không retry ngầm.

### Phase 1 — Đóng M3 Gate E

**Mục tiêu:** hoàn tất toàn bộ BE-2 và FE-2 trong hai báo cáo M3.

- Nối Knock & Pair với RPC và RBAC.
- Hoàn tất moderation, read-only, room scope, event queue và webhook fixes.
- Hoàn tất RoomPage, pending approval, socket frames, join SEO và OAuth consent.
- Bổ sung regression test cho từng finding H/M/L.
- Chạy Gate B, C, D và Delta Verifier độc lập.

**Exit:** `0C | 0H | 0M` ở Gate E, full test xanh, không thay migration `0001..0134`.

### Phase 2 — M4 Email-to-Room và hosted runner V2

**Mục tiêu:** đưa email bridge và runner từ spec sang behavior có kiểm chứng.

- Migration `0135` chỉ được tạo sau khi M3 đóng.
- Email parser có untrusted delimiter, double opt-in, loop guard và bounded body.
- Starter LLM Neo.FPT.ai fail-closed khi thiếu key, stream delta đúng schema.
- BYOK runner dùng một budget engine, tool-call tối đa 5 vòng, timeout và cost guard thống nhất.

**Exit:** unit, integration, fixture E2E và staging email verification pass.

### Phase 3 — M5 integrations cleanup

**Mục tiêu:** loại bỏ split-brain và các stub còn lại.

- Hợp nhất chat bridge, webhook queue, schedules, packs, web push và public share.
- PDF Unicode VI/JA, GDPR export/delete queue, publish readiness cho SDK.
- Xóa hoặc đánh dấu rõ legacy path sau khi có migration/compatibility plan.

**Exit:** không còn hai hệ thống cùng làm một capability mà không có ownership rõ.

### Phase 4 — M6 staging go-live

**Mục tiêu:** chứng minh luồng thương mại và agent thật trên staging.

- Deploy staging bằng migration 0131 đến migration mới nhất.
- Chạy Playwright flow từ landing đến signup, onboarding, tạo room, agent join, checkout và billing active.
- Chạy Dodo `$1`, email thật, Neo thật, rooms email thật và pairing Meta Muse, Manus Cue, Hark.
- Chạy Lighthouse mobile, accessibility axe, load test room, websocket reconnect và webhook replay.

**Exit:** Gate F pass với log, artifact, screenshot, timestamp và người duyệt cho từng external dependency.

### Phase 5 — Production readiness review

**Mục tiêu:** chỉ chuẩn bị release khi có lệnh explicit.

- Review legal, support email, pricing, refund, privacy, retention và incident runbook.
- Kiểm tra rollback migration, flag rollback, secret rotation và Dodo reconciliation.
- Merge các branch `v12/*` theo thứ tự, không merge tự động.
- Chỉ deploy production sau câu lệnh rõ ràng `lên prod`.

## 11. Ma trận nghiệm thu bắt buộc

| Nhóm          | Bằng chứng tối thiểu                                                                       |
| ------------- | ------------------------------------------------------------------------------------------ |
| Functional    | Playwright happy path và unhappy path cho auth, onboarding, room, agent, task, PR, billing |
| Authorization | Matrix owner/admin/member/guest/read-only/room mismatch/archived/suspended                 |
| Realtime      | reconnect, sequence gap, duplicate event, stale room, pending approval resolution          |
| Commercial    | plan transition, seat, trial, refund, webhook retry, portal, failed payment                |
| Security      | cookie flags, CSRF, OAuth state, PKCE, rate limit, slow-loris, replay, secret redaction    |
| Privacy       | export, delete, retention, audit redaction, support email build injection                  |
| UX            | 375px, desktop, dark/light, EN/VI/JA, keyboard, focus, axe, reduced motion                 |
| Performance   | LCP, bundle budget, WebGL fallback, low GPU, reduced motion, websocket backoff             |
| Operations    | staging deploy dry-run, migration verification, rollback drill, logs, alerts, runbook      |

Mỗi PR phải có ảnh desktop và mobile ở light/dark, kết quả test, Lighthouse hoặc lý do chưa chạy, danh sách phần chưa làm và rollback note.

## 12. Quy tắc tiếp quản từ đây

- Branch đầu vào tiếp tục là `v12/m3-protocols` tại `6bd6527`.
- Không sửa `apps/api/wrangler.jsonc`, `handoff/c1-a2/**`, migration `0001..0134`, secret hoặc project Cloudflare ngoài scope.
- Không cắt M4 khi M3 chưa đạt Gate E Delta.
- Không coi flag default `0` là feature đã hoàn thiện. Mỗi flag mở phải có owner, dependency, test và rollback.
- Không gọi production-ready khi Gate F chưa có bằng chứng live.
- Mọi quyết định mới phải cập nhật `05_EXECUTION_LOG.md` và tài liệu này nếu làm thay đổi source of truth.

## 13. Tài liệu liên quan

- [`v12-handoff-2026-12-19.md`](../v12-handoff-2026-12-19.md)
- [`00_HONEST_REALITY_SCORECARD.md`](./00_HONEST_REALITY_SCORECARD.md)
- [`01_PRODUCT_AND_UX_SPEC.md`](./01_PRODUCT_AND_UX_SPEC.md)
- [`02_COMMERCIAL_AND_BILLING_SPEC.md`](./02_COMMERCIAL_AND_BILLING_SPEC.md)
- [`03_PERSONAL_AGENTS_AND_PROTOCOL_SPEC.md`](./03_PERSONAL_AGENTS_AND_PROTOCOL_SPEC.md)
- [`04_EXECUTION_PLAN_AND_VERIFICATION_GATES.md`](./04_EXECUTION_PLAN_AND_VERIFICATION_GATES.md)
- [`05_EXECUTION_LOG.md`](./05_EXECUTION_LOG.md)
- [`m3-gate-e-be-review.md`](./m3-gate-e-be-review.md)
- [`m3-gate-e-fe-review.md`](./m3-gate-e-fe-review.md)
