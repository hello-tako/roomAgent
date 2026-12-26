# RoomAgent — tài liệu bàn giao cho Codex

## Trạng thái hiện tại

- Repository: `hello-tako/roomAgent`
- Branch: `v12/roomagent-remediation-20261225`
- Base của effort: `c329af76594ad573658b64611369f6929e9a6e25`
- SHA đã có CI PASS trước follow-up: `9fa88a0c632f70762c944efb50c3cc799a870680`
- CI run đó: [GitHub Actions #51859877407](https://github.com/hello-tako/roomAgent/actions/runs/51859877407) — PASS, chỉ xác nhận SHA `9fa88a0`. Có cảnh báo không chặn: `pnpm/action-setup@v4` chạy Node 24 vì Node 20 đã deprecated.
- Follow-up hiện tại thêm account ID staging fail-closed và tài liệu bàn giao; CI của commit follow-up phải được kiểm tra trên đúng SHA mới, không kế thừa kết quả của `9fa88a0`.
- Chuỗi commit từ base trước follow-up:
  1. `26f0aac6ae402bed60ac5f2a65e8fd9a06158964` — `fix(roomagent): harden remediation safety and migrations`
  2. `f87c9f7440336e410839e4af0cf0a4ab2e161c89` — `test(api): give room_wait stress test suite timeout`
  3. `7d9ac2a7de4675fa0ecc2fc4d99d38d3a63ecf34` — `fix: resolve candidate CI lint blockers`
  4. `7c047a68fa0f7ee5de88af7a94bb2df5f481e8f1` — `test(bridge): use placeholder values for secret canaries`
  5. `9fa88a0c632f70762c944efb50c3cc799a870680` — `fix(operator): refresh c1 bundle integrity manifests`
  6. Follow-up hiện tại nằm sau `9fa88a0`; xem SHA đầy đủ của branch HEAD bằng `git rev-parse HEAD` (commit ID của chính file này không thể tự ghi vào nội dung commit chứa nó).

## Thay đổi remediation đã triển khai

Các thay đổi lớn từ base tới candidate đã được commit trên branch:

- **Ambient room và autonomy:** thêm ambient-route single-lead claim bền vững với thứ tự chọn lead ổn định, tenant scope, retry cùng claim và giữ các đường @mention/task/handoff; UI Autonomy là opt-in, lưu chủ động, profile mới mặc định `mention_only`.
- **Idempotency và phục hồi:** durable wake receipt/cursor; không ACK/cursor/completed trước durable acceptance; task/agent-turn final publish bị từ chối chuyển run sang `failed`; retry sau RoomDO commit-rồi-timeout không tạo logical message thứ hai.
- **SCIM và seat fencing:** recovery journal có intent/hash/claim token/lease; reconcile mặc định dry-run, tenant-scoped; create/reactivate bị chặn nếu entitlement/seat không hợp lệ; trường hợp không thể suy diễn an toàn cần operator review.
- **Privacy/auth recovery:** privacy deletion chuyển `deletion_cleanup_pending`, chỉ kết thúc sau D1 cleanup và xác minh ba R2 prefix rỗng; lỗi/thiếu binding giữ retryable state; sweep retry, cancel bị chặn khi cleanup bắt đầu. OAuth/WebAuthn challenge consume sau validation và có guarded/batched transition.
- **Budget và tiền:** fail-closed/manual review khi pricing/overage không chắc chắn; settle/refund idempotent; D1 `w7_usage_events` là nguồn chuẩn theo hợp đồng W7, không backfill lịch sử monetary cũ.
- **Delivery và email:** queue push không có egress provider an toàn thì ghi `blocked_ssrf`/DLQ bền trước ACK; email có claim/lease và xử lý stale lease; provider-side idempotency vẫn chưa được chứng minh.
- **Compensation:** chỉ operator xử lý; hệ thống không tự hủy/refund hay tự động bù trừ khi assignment/budget thất bại.
- **Release evidence:** preflight/capture kiểm tra target identity, ledger, schema/FK và evidence trước/sau; migration tests và manifests; sửa timeout `room_wait`; sửa lint/canary/C1 bundle manifest.
- **Migrations:** 0135/0136 được khôi phục đúng base và giữ bất biến; remediation bổ sung ở append-only 0137–0145. 0144 xác lập W7 monetary event contract; 0145 thêm tenant-scoped integrity indexes/triggers, không rebuild/backfill.

| ID   | File                                     | Nội dung chính                                                   |
| ---- | ---------------------------------------- | ---------------------------------------------------------------- |
| 0137 | `0137_v14_delivery_outboxes.sql`         | Durable delivery outboxes                                        |
| 0138 | `0138_w5_connector_delivery_claims.sql`  | Connector delivery claims                                        |
| 0139 | `0139_privacy_auth_recovery.sql`         | Privacy/auth recovery                                            |
| 0140 | `0140_billing_email_scim_recovery.sql`   | Billing/email/SCIM recovery; email table rebuild/copy            |
| 0141 | `0141_scim_recovery_operator.sql`        | SCIM operator recovery                                           |
| 0142 | `0142_v14_ambient_lead_claims.sql`       | Durable ambient lead claims; parent indexes before composite FKs |
| 0143 | `0143_immutable_audit_idempotency.sql`   | Immutable audit idempotency                                      |
| 0144 | `0144_w7_monetary_event_contract.sql`    | W7 monetary event contract                                       |
| 0145 | `0145_tenant_scoped_agent_integrity.sql` | Tenant-scoped indexes/triggers                                   |

0135 SHA-256: `d73f9ed8ff20521029ad1877247e884017a57ea7d7b32a1aa58c2f5bd646215d`; 0136 SHA-256: `bf4ad11bb0b8124a9e582658dc05db13dcb1701a63d13f94fa96aa1fe3d11801`. Keep both unchanged from base.

## Fix account_id staging ở follow-up

- `apps/api/wrangler.kumiro.staging.jsonc`: khai báo account ID staging đã đối chiếu: `ef250a88911fd24073cb73d1c07e0218`.
- `scripts/d1_preflight.py`: `prepare_target()` fail-closed nếu `account_id` thiếu hoặc không khớp 32 ký tự hex; lỗi `TARGET_ACCOUNT_ID_INVALID`.
- `scripts/test-d1-preflight.py`: regression test xác nhận đúng identity Kumiro staging (`kumiro-db`, database UUID bên dưới) và test thiếu account ID bị từ chối.
- Đây là sửa local/config và kiểm tra offline; không gọi Cloudflare và không sửa D1 từ xa.

## Bằng chứng read-only trên staging D1

Target được kiểm tra: account `ef250a88911fd24073cb73d1c07e0218`, database `kumiro-db`, UUID `013c1306-80ae-4de4-a6bd-3891916f41a8`.

- Migration ledger liên tục tới `0130`; `0131–0145` đang pending tại thời điểm kiểm tra.
- `PRAGMA foreign_key_check`: 0 vi phạm.
- Sáu bảng tenant liên quan chưa tồn tại.
- Số dòng: `w7_billing_invoices` 0; `w8_system_email_outbox` 0; enterprise leads 0; cookie sessions 0; human sessions 21; `billing_subscriptions` 2 active; `w7_billing_subscriptions_v2` 1 active; `billing_customers` 0; `billing_plans` 5.
- Subscription v2 có paid-start timestamp và provider ID, khớp một subscription v1. V1 có customer ID nhưng `billing_customers` hiện 0. Không có invoice transaction history; có subscription/paid history. Vì vậy **không đủ cơ sở gọi toàn bộ dữ liệu là seed hoặc trống**; cần xác minh hai subscription active với owner/operator trước khi migration.
- Không có thay đổi D1 nào được thực hiện trong lần kiểm tra.

## Migration 0131 — blocker cần giữ nguyên cho tới khi có quyết định

File `migrations/0131_unified_billing_consents_and_email_fix.sql` và manifest không được sửa trong follow-up. Hash 0131 trong manifest: `6d2db1997d6a34a5fd0c46f7ebd4f71c6913c0b32292f4872d8099d0428d7e4e`.

0131 tác động billing subscription/backfill, `w7_billing_invoices`, `w8_system_email_outbox`, `w8_email_idempotency`, trial metadata và 5 billing plans. Không có câu `DELETE` thực thi trong SQL đã audit; tuy vậy có copy/rebuild/drop-replace cho invoice/outbox nên cần xác minh pre/post row counts và keys. Với staging hiện tại, invoice/outbox đều 0; backfill subscription dự kiến không thêm dòng nhưng có thể enrich một dòng v1 khớp với v2. Backfill trial tính được 0; email idempotency rows/duplicate groups là 0.

0131 cập nhật cả 5 `billing_plans`; `price_cents` không đổi và `updated_at` chuyển về `2026-12-17T00:00:00.000Z` cho cả 5 dòng. Thay đổi `limits_json`:

| Plan | Thay đổi                                                              |
| ---- | --------------------------------------------------------------------- |
| Free | rooms 2 → 3; history 7 → 14 ngày; tool calls 1.000/ngày → 1.000/tháng |
| Pro  | workspaces 1 → 3; tool calls 30.000 → 25.000                          |
| Team | rooms unlimited/null → 50; `max_seats` 100 → 200; workspaces 1 → 10   |

**Không tự ý chạy/sửa 0131 hoặc manifest.** Owner cần chốt cách xử lý dữ liệu hiện hữu và thay đổi plans trước staging. Giữ nguyên quyết định đã chọn: cutover-only, giữ lịch sử monetary tối thiểu; không backfill/xóa/di chuyển legacy monetary history.

## Quyết định cứng và ranh giới

- Budget: fail-closed, manual review khi không xác định được giá/overage.
- Canonical monetary source: D1 `w7_usage_events`.
- Compensation: operator-only; không tự động refund/compensate.
- Không backfill legacy monetary history; không xóa/di chuyển lịch sử tiền tệ chỉ để làm sạch dữ liệu.
- Không sửa migration lịch sử/manifest tuỳ tiện; migrations mới append-only.
- Không merge nếu chưa có CI xanh trên đúng SHA và duyệt rõ của owner.
- Follow-up hiện được owner cho phép commit/push; việc đó **không** bao gồm merge, staging/production dispatch, Cloudflare/D1/Access/secrets mutation.
- Mọi staging dry-run/live workflow dispatch và production action cần được xem là hành động remote riêng; không tự chạy trong handoff này.
- Không đưa token, secret hay dữ liệu email/khách hàng vào docs/commit. Account/database IDs ở trên là định danh target đã được owner yêu cầu ghi nhận, không phải credential.

## Gate local đã chạy và các lệnh tái kiểm tra

Các gate nhanh sau cập nhật tài liệu đã PASS: secret-safety kiểm tra 1.697 mục với 0 finding; C1 local manifest consistency; `pnpm lint`; `pnpm format`; migration manifest; `test-migrations.py` 40/40; `test-d1-preflight.py` 23/23; `test-capture-d1-evidence.py` 7/7; `git diff --check`. C1 verifier in `BUNDLE_CONSISTENT_NOT_APPROVED`: tính nhất quán local PASS, nhưng không có owner approval.

API types (`pnpm --filter @ai-company/api types`) và workspace `pnpm typecheck` PASS; lệnh tuần tự đã chạy tiếp tới full test. Theo yêu cầu owner, `pnpm test` đã dừng trước khi hoàn tất: tại thời điểm dừng có 124/164 files và 879/883 tests pass; phần còn lại chưa có kết quả cuối. Không được ghi full suite là PASS; để CI GitHub chạy/kiểm tra trên đúng SHA follow-up.

Các lệnh Codex nên chạy từ repo root:

```bash
python3 scripts/d1_preflight.py manifest
python3 scripts/test-migrations.py
python3 scripts/test-d1-preflight.py
python3 scripts/test-capture-d1-evidence.py
node handoff/c1-a2/operator/secret-safety.mjs
node handoff/c1-a2/operator/c1-runner.mjs --verify-bundle
pnpm lint
pnpm format
pnpm typecheck
pnpm test
pnpm test:operator
git diff --check
```

C1 verifier có thể báo `BUNDLE_CONSISTENT_NOT_APPROVED`: consistency của manifest là kiểm chứng integrity cục bộ, không đồng nghĩa owner đã phê duyệt bundle. Không suy diễn trạng thái approval từ JSON verifier.

## Các việc còn mở và thứ tự tiếp tục

1. Checkout đúng branch, chạy `git rev-parse HEAD`, kiểm tra CI trên đúng HEAD. Run #51859877407 chỉ áp dụng cho SHA `9fa88a0`; không dùng thay cho CI follow-up.
2. Owner/operator xác minh hai subscription active là seed hay dữ liệu thật; không suy đoán từ số lượng invoice bằng 0.
3. Owner chốt phương án cho 0131: bảo toàn migration/manifest, xử lý plan entitlement và subscription backfill thế nào. Không tự chọn thay.
4. Chỉ sau khi có phê duyệt staging riêng, chạy dry-run/preflight trên exact SHA; kiểm tra identity/ledger/pending IDs/tenant mismatch/schema/FK/row counts/Time Travel evidence. Nếu lệch hoặc migration bất thường thì dừng, không tự sửa dữ liệu.
5. Trình payload live staging chính xác và chờ duyệt mới trước `dry_run=false`/`DEPLOY_STAGING`. Không dùng payload SHA `9fa88a0` cũ cho HEAD mới.
6. Sau một staging deploy được duyệt, kiểm tra đủ bốn route: `api-staging.kumiro.dev`, `staging.kumiro.dev`, `console-staging.kumiro.dev`, `admin-staging.kumiro.dev`; thu D1 pre/post evidence và Time Travel bookmark; ghi migration IDs thực chạy.
7. Email Routing/plus-addressing test end-to-end trên staging chưa xác nhận; rule thử tạm đã gỡ và catch-all đang tắt. Không kết luận luồng email đã được xác minh.
8. Các gate kỹ thuật dài hạn: Worker socket-level egress pinning/provider an toàn; provider-side email idempotency và expired-lease overlap; Cloudflare Workflow restart/runtime fault evidence; automated compensation reconciliation; staging smoke và production baseline/metrics.
9. Production là bước sau staging và cần payload/rollback/evidence cụ thể cùng approval phù hợp; không nằm trong phạm vi follow-up này.

## Files cần mở đầu tiên

- `docs/roomagent-staging-approval-package.md` — trạng thái candidate và staging gates; SHA `9fa88a0` là candidate cũ, đã bị follow-up supersede.
- `docs/roomagent-remediation-plan.md` — kế hoạch remediation theo phase; phần đầu là status mới, các checkpoint phía dưới có thể là lịch sử.
- `apps/api/wrangler.kumiro.staging.jsonc`, `scripts/d1_preflight.py`, `scripts/test-d1-preflight.py` — account identity/fail-closed guard.
- `migrations/0131_unified_billing_consents_and_email_fix.sql`, `deploy/d1/migrations.manifest.json` — chỉ audit/read; không sửa/dispatch khi chưa có quyết định.
- `migrations/0137`–`0145` và `deploy/d1/migrations.manifest.json` — migration remediation append-only.
- `.github/workflows/deploy-staging.yml` — chỉ đọc và chuẩn bị payload sau approval; không dispatch từ handoff.
