# RoomAgent — trạng thái candidate và staging gates

**Cập nhật 2026-12-26.** Candidate `9fa88a0c632f70762c944efb50c3cc799a870680` đã có CI PASS nhưng bị follow-up account_id và tài liệu mới supersede. Kết quả CI cũ không áp dụng cho SHA follow-up. Gói này là hồ sơ trạng thái và checklist; không phải lệnh chạy workflow. Yêu cầu mới nhất cho phép commit/push, nhưng không cho merge, dispatch staging/production hoặc sửa Cloudflare/D1 từ xa.

Ủy quyền production đã được nói cho effort này sau khi hoàn tất, nhưng chưa phải phê duyệt hành động production. Không thực hiện staging/production remote action trong phạm vi gói hiện tại.

## 1. Repository và candidate

| Trường                  | Giá trị                                                                                       |
| ----------------------- | --------------------------------------------------------------------------------------------- |
| Repository              | `hello-tako/roomAgent`                                                                        |
| Branch                  | `v12/roomagent-remediation-20261225`                                                          |
| Base SHA                | `c329af76594ad573658b64611369f6929e9a6e25`                                                    |
| SHA gần nhất có CI PASS | `9fa88a0c632f70762c944efb50c3cc799a870680`                                                    |
| CI của SHA trên         | [Run #51859877407 — PASS](https://github.com/hello-tako/roomAgent/actions/runs/51859877407)   |
| Candidate follow-up     | Branch HEAD sau commit account_id fix và handoff; lấy SHA chính xác bằng `git rev-parse HEAD` |
| CI follow-up            | Phải kiểm tra workflow trên đúng SHA HEAD; không kế thừa CI của `9fa88a0`                     |

Chuỗi lịch sử từ base trước follow-up: `26f0aac6ae402bed60ac5f2a65e8fd9a06158964` → `f87c9f7440336e410839e4af0cf0a4ab2e161c89` → `7d9ac2a7de4675fa0ecc2fc4d99d38d3a63ecf34` → `7c047a68fa0f7ee5de88af7a94bb2df5f481e8f1` → `9fa88a0c632f70762c944efb50c3cc799a870680` → follow-up HEAD.

CI run #51859877407 đã PASS lint, typecheck, `pnpm test`, `pnpm test:operator`, secret-safety, C1 bundle consistency và migration/preflight trên `9fa88a0`. Có cảnh báo không chặn: `pnpm/action-setup@v4` dùng Node 24 do Node 20 bị deprecated. Lần push follow-up sẽ khởi chạy hoặc cần kiểm tra CI riêng.

## 2. Trạng thái staging và ranh giới

Payload live staging cũ từng được ghi cho SHA `9fa88a0`; sau follow-up, payload đó **đã hết hiệu lực cho branch HEAD mới**. Không dùng `candidate_sha=9fa88a0` để deploy phiên bản mới. Không có payload staging mới được owner duyệt trong lượt này.

Các surface nếu sau này có payload `all` được duyệt:

| Surface     | Worker                   | Route                        |
| ----------- | ------------------------ | ---------------------------- |
| API         | `kumiro-staging`         | `api-staging.kumiro.dev`     |
| Landing     | `kumiro-landing-staging` | `staging.kumiro.dev`         |
| Web console | `kumiro-console-staging` | `console-staging.kumiro.dev` |
| Admin       | `kumiro-admin-staging`   | `admin-staging.kumiro.dev`   |

Việc dùng `all` sẽ redeploy cả landing. Workflow staging có thể capture evidence trên D1 và cập nhật Worker/config/bindings staging khai báo; không tự sửa Access hoặc Worker secrets. Mọi workflow dispatch, kể cả dry-run dispatch, cần đúng phê duyệt remote riêng.

## 3. Read-only preflight D1 đã có

Target staging: account `ef250a88911fd24073cb73d1c07e0218`, database `kumiro-db`, UUID `013c1306-80ae-4de4-a6bd-3891916f41a8`.

- Ledger liên tục tới `0130`; `0131–0145` pending.
- `PRAGMA foreign_key_check`: 0 vi phạm; sáu bảng tenant liên quan chưa tồn tại.
- Số dòng: `w7_billing_invoices` 0; `w8_system_email_outbox` 0; enterprise leads 0; cookie sessions 0; human sessions 21; `billing_subscriptions` 2 active; `w7_billing_subscriptions_v2` 1 active; `billing_customers` 0; `billing_plans` 5.
- Bản ghi v2 có paid-start timestamp/provider ID khớp một dòng v1. V1 có customer ID dù bảng `billing_customers` hiện 0. Không có invoice transaction history nhưng có subscription/paid history; chưa thể kết luận dữ liệu toàn bộ là seed/trống.
- Không có D1 mutation.

## 4. Migration 0131 và dữ liệu cần quyết định

`migrations/0131_unified_billing_consents_and_email_fix.sql` chưa được sửa; manifest hash giữ nguyên `6d2db1997d6a34a5fd0c46f7ebd4f71c6913c0b32292f4872d8099d0428d7e4e`.

0131 tác động subscriptions/backfill, `w7_billing_invoices`, `w8_system_email_outbox`, `w8_email_idempotency`, trial metadata và 5 billing plans. Không có câu `DELETE` thực thi trong SQL đã audit; vẫn có copy/rebuild/drop-replace cho invoice/outbox. Dữ liệu hiện tại: invoice/outbox 0; subscription v2 có một dòng active khớp v1, nên migration dự kiến không thêm subscription nhưng có thể enrich một dòng v1; backfill trial = 0; email idempotency rows/duplicate groups = 0.

Các thay đổi 0131 trên plans:

| Plan | `limits_json` thay đổi                                                |
| ---- | --------------------------------------------------------------------- |
| Free | rooms 2 → 3; history 7 → 14 ngày; tool calls 1.000/ngày → 1.000/tháng |
| Pro  | workspaces 1 → 3; tool calls 30.000 → 25.000                          |
| Team | rooms unlimited/null → 50; `max_seats` 100 → 200; workspaces 1 → 10   |

`price_cents` không đổi; `updated_at` của cả 5 dòng đặt thành `2026-12-17T00:00:00.000Z`. Owner/operator cần xác minh 2 subscription active là seed hay dữ liệu thật và chốt cách xử lý plan changes/backfill trước khi xem xét staging. Không tự chọn phương án.

Policy đã chốt: cutover-only, giữ lịch sử monetary tối thiểu; D1 `w7_usage_events` là nguồn chuẩn; không backfill/xóa/di chuyển legacy monetary history. Compensation chỉ operator. Không sửa migration/manifest lịch sử tùy tiện. Giữ nguyên 0135/0136; remediation append-only 0137–0145.

## 5. Local gates và account_id fix

- `apps/api/wrangler.kumiro.staging.jsonc` khai báo account ID đã xác minh.
- `scripts/d1_preflight.py` từ chối `account_id` thiếu/sai định dạng 32 hex bằng `TARGET_ACCOUNT_ID_INVALID`.
- `scripts/test-d1-preflight.py` kiểm tra đúng target Kumiro (`kumiro-db`/UUID) và fail-closed khi thiếu account.
- Target producer/preflight/migration/capture tests đã PASS offline; migration 40/40, preflight 23/23, capture 7/7. `git diff --check` PASS.
- Secret-safety PASS (`checked=1697`, `findings=0`); lint và Prettier PASS sau khi format docs.
- C1 verifier `BUNDLE_CONSISTENT_NOT_APPROVED` nghĩa là manifest consistency đã được kiểm tra nhưng chưa có owner approval; không coi đây là lỗi hoặc phê duyệt.
- API types và workspace `pnpm typecheck` PASS. Full `pnpm test` đã dừng theo yêu cầu owner khi đang chạy: 124/164 files và 879/883 tests pass tại thời điểm dừng; full suite chưa hoàn tất, CI phải kiểm tra đúng SHA follow-up.

## 6. Thứ tự trước khi có thể xem xét staging

1. Kiểm tra CI trên exact SHA hiện tại; run #51859877407 chỉ áp dụng cho `9fa88a0`.
2. Owner/operator xác minh trạng thái hai subscription và chốt cách xử lý 0131/5 billing plans; không sửa 0131/manifest trong lúc chờ.
3. Chỉ sau phê duyệt staging mới chạy dry-run/preflight trên exact SHA; kiểm tra database identity, ledger, tenant mismatch, schema/FK, counts và bookmark/evidence. Bất thường thì dừng, không tự sửa dữ liệu.
4. Trình payload live chính xác (workflow/ref/SHA/surfaces/dry_run/confirmation) để owner duyệt riêng; không dispatch trước approval.
5. Sau staging deploy đã duyệt, kiểm chứng bốn route, pre/post D1 evidence, Time Travel bookmark, migration IDs và các smoke test đã định.
6. Email Routing/plus-addressing staging E2E chưa xác nhận; rule thử tạm đã gỡ, catch-all đang tắt. Ghi nhận là gate chưa hoàn tất.
7. Production chỉ xem xét sau staging evidence và payload/rollback cụ thể; không phải hành động của gói hiện tại.
