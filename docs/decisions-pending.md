# Quyết định chờ Owner — Phần D (`docs/decisions-pending.md`)

> Trạng thái: **Chờ Owner quyết định.** Toàn bộ tính năng thuộc Phần D (`D1..D7`) được xây dựng phía sau feature flag **MẶC ĐỊNH TẮT** (`"0"` / `false`), cấu hình hóa giá trị tiền/tỷ lệ/nhà cung cấp qua env & D1 và **không** công khai trên landing/bảng giá khi flag chưa bật.
> Giá công khai giữ nguyên theo A3.7: **Free**, **Pro `$8/tháng | $80/năm`**, **Team `$20/seat/tháng | $200/seat/năm`**, thử 14 ngày, hoàn 100% trong 14 ngày, USD, Dodo Merchant of Record.

---

## D1. Gói Business / Enterprise và Gói Credit dùng Hosted Runner

- **Tình trạng code & flag:** `BILLING_EXTENDED_PLANS_ENABLED="0"`, `W7_ENTERPRISE_ENABLED="0"`, `VITE_W7_ENTERPRISE_ENABLED="0"`. Code đọc bảng giá/hạn mức từ env (`BILLING_ENTERPRISE_MONTHLY_CENTS`, `BILLING_ENTERPRISE_YEARLY_CENTS`) và D1 (`apps/api/src/billing-plans.ts`, `apps/api/src/w7-metering-billing.ts`, `apps/api/src/w7-team-enterprise-growth.ts`, migrations `0101` & `0103` cho `w7_billing_subscriptions_v2`, `w7_sso_configs`, `w7_scim_tokens`, `w7_enterprise_leads`).
- **Phương án đề xuất cho Owner:**
  1. **Phương án A (Bảo thủ, ra mắt ngay sau V7):** Chỉ giữ Free + Pro + Team BYOK; tắt hoàn toàn gói mở rộng và Enterprise self-serve, thu Enterprise qua hóa đơn Dodo thủ công (`Contact sales`).
  2. **Phương án B (Khuyến nghị từ W7):** Thêm gói **Business `$49/seat/tháng` (`$490/seat/năm`)** (tăng cap runner/phòng, RBAC nâng cao, SAML/OIDC) + **Hosted Credit Packs** dạng one-time product trên Dodo (`$20 / $50 / $200` prepaid credit + 10% phí điều phối hạ tầng), bật qua `BILLING_EXTENDED_PLANS_ENABLED="1"` (và `W7_ENTERPRISE_ENABLED="1"` sau khi xong D6).
  3. **Phương án C:** Enterprise hợp đồng năm tùy biến (`custom annual contract` trên Dodo) không niêm yết giá cứng.

---

## D2. Chia doanh thu Marketplace (Agent & Pack)

- **Tình trạng code & flag:** `W5_MARKETPLACE_ENABLED="0"`, `MARKETPLACE_REVSHARE_ENABLED="0"` (flag kiểm soát chia doanh thu trong `apps/api/src/ultra-flags.ts` & `apps/api/src/w5-marketplace.ts`), `MARKETPLACE_DEFAULT_REVSHARE_BPS` (mặc định `0`). Khi `MARKETPLACE_REVSHARE_ENABLED="0"`, mọi listing trên Marketplace đều cài đặt miễn phí `$0` và không hiển thị giao diện thu phí/chia doanh thu.
- **Phương án đề xuất cho Owner:**
  1. **Phương án A (Khuyến nghị khi mở W5–W6):** `0%` thu phí (`MARKETPLACE_REVSHARE_ENABLED="0"`) — 100% Pack và Agent trên Marketplace miễn phí để thu hút cộng đồng sáng tạo Pack.
  2. **Phương án B (Từ W7+ nếu dùng Dodo payouts/MoR):** Creator nhận **80%** / Kumiro giữ **20%** (`2000 bps`), chỉ bật `MARKETPLACE_REVSHARE_ENABLED="1"` sau khi kiểm tra quy trình thuế & chi trả của Dodo Merchant of Record.
  3. **Phương án C:** Creator nhận **85%** / Kumiro giữ **15%** (`1500 bps`) cho Pack đạt chuẩn kiểm duyệt chính thức.

---

## D3. Thời điểm bật Overage (tính tiền vượt mức)

- **Tình trạng code & flag:** `BILLING_OVERAGE_ENABLED="0"` (mặc định TẮT); hệ thống đo lường `w7_usage_meters` / `w7_overage_ledger` (`0100_w7_usage_metering.sql`) và đơn giá cấu hình (`OVERAGE_RATE_AGENT_MESSAGE_CENTS`, `OVERAGE_RATE_TASK_COMPLETED_CENTS`, `OVERAGE_RATE_RUNNER_MINUTE_CENTS`, `OVERAGE_RATE_STORAGE_BYTE_CENTS`) đã sẵn sàng trong `apps/api/src/w7-metering-billing.ts` và `apps/api/src/entitlements.ts`. Khi tắt, hệ thống giữ hard cap theo plan và không làm gián đoạn tác vụ đang chạy.
- **Phương án đề xuất cho Owner:**
  1. **Phương án A (Khuyến nghị giai đoạn đầu):** Giữ `BILLING_OVERAGE_ENABLED="0"` (hard cap theo plan + gợi ý nâng cấp rõ ràng, không gây hóa đơn bất ngờ cho người mới).
  2. **Phương án B (Sau 60 ngày ổn định billing):** Cho phép khách **opt-in** bật overage trên từng org trong Billing Settings kèm trần chi tiêu tối đa hàng tháng do khách tự đặt.

---

## D4. Thứ tự ưu tiên Pack ra mắt (Đợt W4)

- **Tình trạng code & flag:** Cả 8 Pack (`dev`, `creator`, `commerce`, `research`, `support`, `agency`, `education`, `localization`) được định nghĩa qua `packs/<id>/pack.json`, điều phối bởi `W4_PACKS_ENGINE_ENABLED="0"`, `W4_GALLERY_ENABLED="0"`, `W4_CUSTOM_PACKS_ENABLED="0"`, và mỗi Pack có cờ bật riêng (`W4_PACK_DEV_ENABLED`, `W4_PACK_CREATOR_ENABLED`, `W4_PACK_COMMERCE_ENABLED`, `W4_PACK_RESEARCH_ENABLED`, `W4_PACK_SUPPORT_ENABLED`, `W4_PACK_AGENCY_ENABLED`, `W4_PACK_EDUCATION_ENABLED`, `W4_PACK_LOCALIZATION_ENABLED` — tất cả mặc định `"0"`).
- **Phương án đề xuất cho Owner:**
  1. **Lộ trình của Hark (Khuyến nghị):** Bật theo thứ tự `Dev -> Creator -> Commerce -> Support -> Research -> Agency -> Education -> Localization`, bảo đảm 4 Pack đầu đạt tiêu chuẩn thương mại trước.
  2. **Theo phân khúc chiến dịch:** Mở cùng lúc `Dev + Support` cho nhóm kỹ thuật & CSKH nhỏ, sau đó mở `Creator + Commerce` cho nhóm bán hàng/nội dung.

---

## D5. Chọn vùng dữ liệu (Data Residency) cho Enterprise

- **Tình trạng code & flag:** `DATA_RESIDENCY_ENABLED="0"`, `W7_ENTERPRISE_ENABLED="0"`. Bảng `w7_org_residency (org_id, region, do_location_hint, r2_prefix, updated_by, updated_at)` (`0104_w7_data_residency_audit_schedules.sql`) trong `apps/api/src/w7-team-enterprise-growth.ts` hỗ trợ ánh xạ vùng (`apac`, `eu`, `us_east`, `us_west`) sang Durable Objects `locationHint` và tiền tố bucket `r2_prefix`.
- **Phương án đề xuất cho Owner:**
  1. **Phương án A (Khuyến nghị — hiệu quả nhất trên Cloudflare):** Control plane metadata lưu ở D1 chính, nhưng toàn bộ dữ liệu phòng, tin nhắn (`RoomDO` `locationHint`) và file media/artifact (`R2` prefix/jurisdiction `eu` / `apac` / `wnam`) ghim theo vùng khách chọn.
  2. **Phương án B (Cô lập D1 hoàn toàn):** Dựng D1 shard riêng theo vùng cho khách Enterprise trả phí cao (chi phí vận hành migration & routing cao hơn).

---

## D6. Chuyển repo sang Private trước khi bán Enterprise

- **Khuyến nghị của Hark:** **CÓ — chuyển `hello-tako/roomAgent` sang private** trước khi bật các gói Enterprise (`W7_ENTERPRISE_ENABLED="1"`) hoặc chiến dịch bán hàng B2B ở W7.
- **Phương án tách repo nếu cần cộng đồng:**
  1. Giữ lõi API Worker (`apps/api`), Durable Objects (`durable-objects/*`), thuật toán điều phối và Pack thương mại trong repo private.
  2. Xuất bản công khai repo riêng cho `sdks/typescript`, `sdks/python`, `packs/` mẫu cộng đồng, và đặc tả OpenAPI (`/v1/openapi.json`).

---

## D7. Dịch vụ email gửi đi, tên miền gửi & xác thực DNS (W7 & W8)

- **Tình trạng code & flag:**
  - Backend flags: `EMAIL_OTP_ENABLED="0"` (V7 OTP đăng nhập) và `W8_SYSTEM_EMAILS_ENABLED="0"` (W8-5 động cơ email hệ thống 3 ngôn ngữ `en` / `vi` / `ja` cho 5 mẫu `welcome`, `trial_expiring`, `invoice`, `member_invite`, `budget_alert`).
  - Frontend flag: `VITE_EMAIL_AUTH="false"`.
  - Lược đồ D1 (`migrations/0112_w8_system_email_outbox.sql`): bảng `w8_system_email_outbox` lưu `template_code`, `locale`, `recipient_hash` (không lưu email thô khi không cần thiết), `provider_name`, `from_domain`, `idempotency_key`, và `delivery_mode` mặc định **`'dry_run'`** (`'dry_run' | 'webhook_dispatched' | 'disabled_off' | 'failed'`).
  - Cấu hình env thực tế trong runtime (`apps/api/src/w8-status-emails.ts` & `apps/api/src/email-otp-route.ts`):
    - Email hệ thống W8 (`W8_SYSTEM_EMAILS_ENABLED`): `SYSTEM_EMAIL_DELIVERY_MODE` (`"dry_run"` mặc định | `"webhook"`), `SYSTEM_EMAIL_WEBHOOK_URL`, `SYSTEM_EMAIL_WEBHOOK_TOKEN`, `SYSTEM_EMAIL_FROM_DOMAIN` (mặc định `mail.kumiro.example` khi thử nghiệm).
    - Email OTP đăng nhập (`EMAIL_OTP_ENABLED`): `EMAIL_OTP_HMAC_SECRET`, `EMAIL_OTP_WEBHOOK_URL`, `EMAIL_OTP_WEBHOOK_TOKEN`.

- **So sánh kỹ thuật, chi phí & vận hành các phương án:**

| Phương án                                                      | Cơ chế tích hợp từ Cloudflare Workers                                                                                      | Chi phí & Hạn mức                                                | Độ phức tạp vận hành & Rủi ro deliverability                                                       |
| :------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------- | :------------------------------------------------------------------------------------------------- |
| **1. Resend (hoặc Postmark) HTTP Bridge trên subdomain riêng** | Gọi HTTPS REST API chuẩn bằng `fetch()` kèm webhook HMAC cho bounce/complaint                                              | Thấp ở giai đoạn đầu (free tier ~3.000 mail/tháng hoặc gói thấp) | Thấp: tự động quản lý IP pool, dashboard log gửi/bounce rõ ràng, tách biệt uy tín khỏi apex domain |
| **2. Cloudflare Email Routing / Email Sending Workers**        | Binding/Worker native trên Cloudflare (Email Routing chỉ xử lý inbound; outbound cần Cloudflare Email Sending hoặc bridge) | Rất thấp / gộp trong hệ sinh thái Cloudflare khi được cấp quyền  | Trung bình–Cao: phụ thuộc khả năng kích hoạt Email Sending trên tài khoản và tự xây webhook bounce |
| **3. AWS SES HTTP / Webhook Bridge**                           | Ký SigV4 hoặc đi qua webhook bridge tới SES API                                                                            | Rẻ nhất ở quy mô hàng trăm nghìn email/tháng                     | Cao hơn: phải cấu hình IAM, SNS topic xử lý bounce/complaint và xin thoát sandbox SES              |

- **Yêu cầu bắt buộc trước khi bật `W8_SYSTEM_EMAILS_ENABLED="1"` hoặc `EMAIL_OTP_ENABLED="1"`:**
  1. **Tên miền gửi tách biệt (Dedicated Subdomain):** dùng `mail.kumiro.dev` hoặc `notify.kumiro.dev`, **không** gửi email tự động từ apex `kumiro.dev` để bảo vệ uy tín domain chính.
  2. **Xác thực DNS đầy đủ:** cấu hình và kiểm tra đạt bản ghi **SPF** (`TXT`), **DKIM** (`CNAME`/`TXT` của nhà cung cấp), và **DMARC** (`_dmarc.<subdomain>` từ `p=quarantine` tiến tới `p=reject` kèm địa chỉ nhận báo cáo tổng hợp).
  3. **Kiểm soát an toàn & chống trùng lặp:** giữ `delivery_mode = 'dry_run'` cho tới khi secret API key của nhà cung cấp (`WRANGLER` secret ngoài git) và webhook bounce được kiểm tra thành công trên staging (`placeholder_*` / `@kumiro.example` trong test).

- **Khuyến nghị cho Owner:**
  - **Chọn Phương án 1 (Resend HTTP/Webhook Bridge trên subdomain `mail.kumiro.dev`)** làm đích gửi mặc định thông qua `SYSTEM_EMAIL_DELIVERY_MODE="webhook"`, `SYSTEM_EMAIL_WEBHOOK_URL`, `SYSTEM_EMAIL_WEBHOOK_TOKEN`, `SYSTEM_EMAIL_FROM_DOMAIN="mail.kumiro.dev"` (và `EMAIL_OTP_HMAC_SECRET`, `EMAIL_OTP_WEBHOOK_URL`, `EMAIL_OTP_WEBHOOK_TOKEN` cho OTP) để triển khai nhanh trên Cloudflare Workers với chi phí khởi điểm tối thiểu và bounce handling sẵn có. Chỉ chuyển bridge sang **Cloudflare Email Sending** hoặc **AWS SES** khi sản lượng giao dịch vượt ngưỡng gói cơ bản.
