# Danh sách hạng mục bị chặn / chưa thực thi môi trường thật (`docs/ultra/blocked.md`)

Tài liệu này ghi nhận trung thực mọi hạng mục bị chặn trong quá trình phát triển cục bộ (sau 2 lần thử) và các hạng mục **chủ động chưa thực thi** trên môi trường từ xa do tuân thủ Luật cứng (Hard Rules 2–3).

## 1. Hạng mục chặn code cục bộ (`W0..W8`)

- **Hiện tại: `0` hạng mục code bị chặn (`zero local code blockers`).**
- Toàn bộ cổng tự kiểm 9 bước cục bộ (`pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm format`, `scripts/test-migrations.py`, `scripts/d1_preflight.py`, `scripts/check-bundle-budget.mjs`, `scripts/check-mobile-landing-audit.mjs`, `playwright.v8.config.ts` trên 5 viewport, và `handoff/c1-a2/operator/secret-safety.mjs`) được thiết kế để chạy offline/mock đầy đủ.
- _(Ghi chú kỹ thuật đã xử lý từ W0: npm store trong sandbox không cho cài package mới từ registry khi store path khác môi trường gốc; đã giải quyết bằng trình kiểm tra DOM WCAG 2.2 AA zero-dependency trong `apps/web/e2e/a11y-audit.ts`.)_

## 2. Hạng mục từ xa chủ động chưa thực thi (Chờ Hark & Owner phê duyệt)

Theo Luật cứng 2–3 (cấm tự ý chạm hạ tầng staging/production từ xa, cấm giao dịch tiền thật và cấm lưu thông tin xác thực trong repo), các hạng mục sau **chưa chạy** và đang chờ phiên vận hành của **Hark + Owner**:

1. **Kiểm thử 5 Gate trực tiếp trên Staging (`scripts/g7-staging.mjs`):**
   - Chưa chạy `Gate 1..Gate 5` trực tiếp với `https://api-staging.kumiro.dev` và `https://console-staging.kumiro.dev` theo [`docs/runbooks/v7-staging-gates.md`](../runbooks/v7-staging-gates.md).
   - Trạng thái: chờ Hark cấp tunnel HTTPS, phiên đăng nhập staging và thực thi đủ 30 mẫu Gate 2 + duyệt người thật Gate 4.
2. **Thanh toán Dodo Merchant of Record thật:**
   - Các luồng nâng/hạ gói, đổi chu kỳ tháng/năm, hoàn tiền 14 ngày và webhook chữ ký Dodo trong W7 mới kiểm chứng qua HTTP client mock và HMAC unit test.
   - Chưa thực thi checkout/refund/payout thật trên tài khoản Dodo live hoặc staging webhook công khai.
3. **Chạy migration D1 từ xa (`0030..0113`):**
   - Lược đồ `0001..0113` mới kiểm tra bằng `scripts/test-migrations.py`, `scripts/d1_preflight.py`, và `scripts/backup-d1-fts5.mjs` trên SQLite cục bộ.
   - Chưa chạy `wrangler d1 migrations apply ... --remote` trên staging (`kumiro-db`) hay production (`kumiro-prod-db`).
4. **Deploy Worker / Frontend & bật flag trên Production:**
   - Chưa chạy `wrangler deploy` lên `kumiro-staging` / `kumiro-api` hoặc xuất bản build lên `kumiro.dev`, `console.kumiro.dev`, `admin.kumiro.dev`.
   - Mọi flag `W1..W8` giữ mặc định `"0"` (`false` trên Vite build) và chỉ được bật theo trình tự trong [`docs/runbooks/prod-release-v8-ultra.md`](../runbooks/prod-release-v8-ultra.md) sau khi staging đạt và có phê duyệt của Owner.
5. **Quyết định Phần D (`D1..D7`) & Email gửi đi thật:**
   - Các flag thuộc [`docs/decisions-pending.md`](../decisions-pending.md) (`BILLING_EXTENDED_PLANS_ENABLED`, `W7_ENTERPRISE_ENABLED`, `MARKETPLACE_REVSHARE_ENABLED`, `BILLING_OVERAGE_ENABLED`, `W4_PACK_*_ENABLED`, `DATA_RESIDENCY_ENABLED`, `W8_SYSTEM_EMAILS_ENABLED`, `EMAIL_OTP_ENABLED`) bắt buộc giữ `"0"`, và outbox email hệ thống giữ chế độ `dry_run` cho tới khi Owner chọn nhà cung cấp và xác thực DNS SPF/DKIM/DMARC.
