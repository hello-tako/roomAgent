# Đợt W1 — Kế hoạch thực hiện (`ultra/w1-integration`)

- **Nhánh:** `ultra/w1-integration` (base: `ultra/w0-integration`)
- **Mục tiêu:** Nền tảng vững — quan sát, giới hạn tốc độ & chống lạm dụng, audit log bất biến, xuất/xoá/lưu giữ dữ liệu APPI/GDPR, bảo mật (CSP, header, dependency scan, xoay token, HttpOnly cookie, 2FA TOTP), sao lưu FTS5 + Time Travel, kiểm thử tải 200 phòng / 1.000 tin/phút / 50 agent.
- **Migration (`0050..0059`, liên tiếp, có `-- Rollback:`, an toàn trên DB đã có dữ liệu thật):**
  - `0050_w1_observability_metrics.sql`: `system_request_metrics`, `admin_alert_webhooks`
  - `0051_w1_rate_limits.sql`: `rate_limit_policies`, `rate_limit_events`
  - `0052_w1_immutable_audit_log.sql`: `org_immutable_audit_logs` + trigger chặn `UPDATE`/`DELETE` (`IMMUTABLE_AUDIT_LOG`)
  - `0053_w1_privacy_retention_deletion.sql`: `org_privacy_policies`, `org_data_exports`
  - `0054_w1_security_totp_and_cookies.sql`: `human_totp_factors`, `human_cookie_sessions`
  - `0055_w1_backup_manifests.sql`: `d1_backup_manifests`
  - `0056_w1_load_test_runs.sql`: `system_load_benchmarks`
  - `0057_w1_audit_indexes.sql`, `0058_w1_rate_limit_indexes.sql`, `0059_w1_reserved_slot.sql`
- **Feature flag mới (mặc định TẮT `"0"`, quản lý tập trung tại `apps/api/src/ultra-flags.ts` và `docs/flags.md`):**
  - `W1_OBSERVABILITY_ADMIN_ENABLED`
  - `W1_RATE_LIMIT_ENABLED`
  - `W1_IMMUTABLE_AUDIT_ENABLED`
  - `W1_PRIVACY_LIFECYCLE_ENABLED`
  - `W1_SECURITY_HARDENING_ENABLED`

## Hạng mục và phạm vi file

1. **W1-1 — Quan sát & cảnh báo owner:**
   - `apps/api/src/ultra-flags.ts`, `apps/api/src/telemetry.ts`, `apps/api/src/w1-observability.ts`, `apps/api/src/platform-admin.ts` (export `verifyPlatformAdmin`), `apps/api/src/index.ts`.
   - `apps/admin/src/views.tsx`, `apps/admin/src/model.ts` (bảng trạng thái hệ thống nội bộ + quản lý webhook cảnh báo).
2. **W1-2 — Giới hạn tốc độ & chống lạm dụng (429 Retry-After):**
   - `apps/api/src/w1-rate-limit.ts` (rate limit theo org / token / ip_hash, trả 429 kèm `Retry-After` và `X-RateLimit-*`; bảng điều khiển admin `/admin/w1/rate-limits`).
   - `apps/admin/src/views.tsx` (panel cấu hình & theo dõi 429).
3. **W1-3 — Nhật ký kiểm toán bất biến & CSV:**
   - `apps/api/src/w1-audit-log.ts` (hash-chain SHA-256 + DB immutable triggers cho login, token issue/revoke/rotate, đổi quyền, duyệt/huỷ, export dữ liệu, billing; `GET /orgs/:orgId/immutable-audit` + `?format=csv`).
   - `apps/web/src/console/PullRequestsAndGovernancePages.tsx` (bộ lọc + nút xuất CSV bất biến).
4. **W1-4 — Quyền riêng tư (APPI / GDPR cơ bản):**
   - `apps/api/src/w1-privacy.ts` (`POST /orgs/:orgId/privacy/exports`, `POST /orgs/:orgId/privacy/deletion-request` (+7 ngày), `POST .../cancel`, `PUT /orgs/:orgId/privacy/retention`, guard chặn purge sớm trước 7 ngày).
   - `apps/web/src/console/BillingAndSettingsPages.tsx` (giao diện xuất dữ liệu, yêu cầu/huỷ xoá org, chính sách retention — chỉ hiện/gọi API khi khả dụng).
5. **W1-5 — Bảo mật, xoay token, HttpOnly cookie, 2FA TOTP, quét dependency:**
   - `apps/api/src/w1-security.ts` (WebCrypto TOTP RFC 6238 setup/verify/recovery/disable, `/orgs/:orgId/human-sessions/cookie` + CSRF guard, `/orgs/:orgId/tokens/:tokenId/rotate`, tăng cường CSP).
   - `apps/api/src/http-guard.ts` (CSP chặt hơn khi cấu hình/route tương ứng).
   - `scripts/check-deps-security.mjs` + `.github/workflows/ci.yml` (quét license & audit dependency offline trong CI).
6. **W1-6 — Sao lưu D1 hỗ trợ FTS5 & runbook Time Travel:**
   - `scripts/backup-d1-fts5.mjs`, `scripts/test-backup-d1-fts5.mjs`, `docs/runbooks/d1-backup-restore.md`.
7. **W1-7 — Kiểm thử tải & độ bền khi RoomDO khởi động lại:**
   - `scripts/load-test-rooms.mjs`, `scripts/test-load-rooms.mjs`, `apps/api/test/w1-foundation.test.ts` (test tích hợp toàn diện API W1 + restart durability `RoomDO` không mất tin), `docs/reports/w1-load-report.md`.
8. **Test migration trên dữ liệu thật:**
   - Mở rộng `scripts/test-migrations.py` test nâng cấp `0049 -> 0059` trên DB đang có dữ liệu `tasks`, `rooms`, `billing_subscriptions`/`organizations`.

## Rủi ro và kiểm soát

- Không sửa bất kỳ migration nào trong `0001–0049`, giữ nguyên SHA-256.
- Cập nhật `deploy/d1/migrations.manifest.json` qua `python3 scripts/d1_preflight.py manifest --write` để `0001..0059` liên tiếp.
- Mọi endpoint/middleware W1 kiểm tra `W1_*_ENABLED === "1"` trước khi thực thi nên không làm gãy 808 test hiện tại.
- Giữ kích thước bundle ban đầu landing `< 200 KB` gzip.
