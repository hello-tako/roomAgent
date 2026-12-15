# Quyết định chờ Owner — Phần D (`docs/decisions-pending.md`)

> Trạng thái: **Chờ Owner quyết định.** Gemini Carbon xây dựng code đầy đủ phía sau feature flag **MẶC ĐỊNH TẮT** (`"0"` / `false`), cấu hình hóa toàn bộ giá trị tiền/tỷ lệ và **không** công khai trên landing/bảng giá khi flag chưa bật.
> Giá công khai giữ nguyên theo A3.7: **Free**, **Pro `$8/tháng | $80/năm`**, **Team `$20/seat/tháng | $200/seat/năm`**, thử 14 ngày, hoàn 100% trong 14 ngày, USD, Dodo Merchant of Record.

## D1. Gói Business / Enterprise và Gói Credit dùng Hosted Runner

- **Tình trạng code:** `BILLING_EXTENDED_PLANS_ENABLED="0"`, `W7_ENTERPRISE_ENABLED="0"`, `apps/api/src/billing-plans.ts` & W7 `org_credit_wallets` đọc bảng giá/hạn mức từ cấu hình env/D1.
- **Phương án đề xuất cho Owner:**
  1. **Phương án A (Bảo thủ, ra mắt ngay sau V7):** Chỉ giữ Free + Pro + Team BYOK; tắt hoàn toàn gói credit và Enterprise self-serve, thu Enterprise qua hóa đơn Dodo thủ công (`Contact sales`).
  2. **Phương án B (Khuyến nghị từ W7):** Thêm gói **Business `$49/seat/tháng` (`$490/seat/năm`)** (tăng cap runner/phòng, RBAC nâng cao, SAML/OIDC) + **Hosted Credit Packs** dạng one-time product trên Dodo (`$20 / $50 / $200` prepaid credit + 10% phí điều phối hạ tầng), bật qua `BILLING_EXTENDED_PLANS_ENABLED=1`.
  3. **Phương án C:** Enterprise hợp đồng năm tùy biến (`custom annual contract` trên Dodo) không niêm yết giá cứng.

## D2. Chia doanh thu Marketplace (Agent & Pack)

- **Tình trạng code:** `W5_MARKETPLACE_ENABLED="0"`, `MARKETPLACE_REVSHARE_ENABLED="0"`, `MARKETPLACE_REVSHARE_BPS` (mặc định `0`). Tất cả listing trong W5 đều cài đặt miễn phí `$0`.
- **Phương án đề xuất cho Owner:**
  1. **Phương án A (Ra mắt W5–W6):** `0%` thu phí — 100% Pack và Agent trên Marketplace miễn phí để thu hút cộng đồng sáng tạo Pack.
  2. **Phương án B (Từ W7+ nếu dùng Dodo payouts/MoR):** Creator nhận **80%** / Kumiro giữ **20%** (`2000 bps`), chỉ bật sau khi kiểm tra quy trình thuế & chi trả của Dodo Merchant of Record.
  3. **Phương án C:** Creator nhận **85%** / Kumiro giữ **15%** (`1500 bps`) cho Pack đạt chuẩn kiểm duyệt chính thức.

## D3. Thời điểm bật Overage (tính tiền vượt mức)

- **Tình trạng code:** `BILLING_OVERAGE_ENABLED="0"` (mặc định TẮT); hệ thống đo lường `org_usage_meters` và cảnh báo ngưỡng `80% / 100%` chạy độc lập trong W7-1.
- **Phương án đề xuất cho Owner:**
  1. **Phương án A (Giai đoạn đầu):** Giữ `BILLING_OVERAGE_ENABLED="0"` (hard cap theo plan + gợi ý nâng cấp rõ ràng, không gây hóa đơn bất ngờ cho người mới).
  2. **Phương án B (Sau 60 ngày ổn định billing):** Cho phép khách **opt-in** bật overage trên từng org trong Billing Settings kèm trần chi tiêu tối đa hàng tháng do khách tự đặt.

## D4. Thứ tự ưu tiên Pack ra mắt (Đợt W4)

- **Tình trạng code:** Cả 8 Pack (`dev`, `creator`, `commerce`, `research`, `support`, `agency`, `education`, `localization`) đều được định nghĩa mở qua `packs/<id>/pack.json`, mỗi Pack có cờ bật riêng (`W4_PACK_<NAME>_ENABLED="0"`).
- **Phương án đề xuất cho Owner:**
  1. **Lộ trình của Hark (Khuyến nghị):** Bật theo thứ tự `Dev -> Creator -> Commerce -> Support -> Research -> Agency -> Education`, bảo đảm 4 Pack đầu đạt tiêu chuẩn thương mại ở Phần F trước.
  2. **Theo phân khúc chiến dịch:** Mở cùng lúc `Dev + Support` cho nhóm kỹ thuật & CSKH nhỏ, sau đó mở `Creator + Commerce` cho nhóm bán hàng/nội dung.

## D5. Chọn vùng dữ liệu (Data Residency) cho Enterprise

- **Tình trạng code:** Hỗ trợ cột `org_data_residency (region_hint, r2_jurisdiction)` trong W7-5 và truyền Cloudflare Durable Objects `locationHint` (`wnam`, `enam`, `weur`, `eeur`, `apac`) + R2 jurisdiction bucket mapping khi flag `W7_ENTERPRISE_ENABLED="1"` được bật.
- **Phương án đề xuất cho Owner:**
  1. **Phương án A (Hiệu quả nhất trên Cloudflare):** Control plane metadata lưu ở D1 chính (global/US-West), nhưng toàn bộ dữ liệu phòng, tin nhắn (`RoomDO` `locationHint`) và file media/artifact (`R2` jurisdiction `eu` / `apac` / `wnam`) ghim cứng theo vùng khách chọn (`APAC - Tokyo/Singapore`, `EU`, `US`).
  2. **Phương án B (Cô lập D1 hoàn toàn):** Dựng D1 shard riêng theo vùng cho khách Enterprise trả phí cao (chi phí vận hành migration & routing cao hơn).

## D6. Chuyển repo sang Private trước khi bán Enterprise

- **Khuyến nghị của Hark:** **CÓ — chuyển `hello-tako/roomAgent` sang private** trước khi bật các gói Enterprise/chiến dịch bán hàng B2B ở W7.
- **Phương án tách repo nếu cần cộng đồng:**
  1. Giữ lõi API Worker, Durable Objects, thuật toán điều phối và Pack thương mại trong repo private.
  2. Xuất bản công khai repo riêng cho `packages/sdk-ts`, `packages/sdk-py`, `packs/` mẫu cộng đồng, và tài liệu OpenAPI.

## D7. Dịch vụ email gửi đi và tên miền gửi

- **Tình trạng code:** `EMAIL_OTP_ENABLED="0"`, `W8_SYSTEM_EMAILS_ENABLED="0"`. W8-5 hỗ trợ adapter chuẩn HTTP có thể trỏ qua env `EMAIL_PROVIDER` (`resend` | `postmark` | `cf_email` | `ses`) và `EMAIL_FROM_DOMAIN` (mặc định dùng domain giả lập khi tắt).
- **Phương án đề xuất cho Owner:**
  1. **Resend trên subdomain `mail.kumiro.dev`** (DKIM + SPF + DMARC độc lập khỏi apex `kumiro.dev`, API đơn giản phù hợp Cloudflare Workers `fetch`, chi phí thấp ở quy mô đầu).
  2. **Cloudflare Email Sending / AWS SES** trên `notify.kumiro.dev` (tiết kiệm chi phí khi lượng email giao dịch lớn, cần thiết lập IAM/bounce SNS webhook).
