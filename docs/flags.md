# Kumiro Feature Flags Registry (`docs/flags.md`)

Tài liệu chuẩn liệt kê toàn bộ feature flag backend (`apps/api`, Durable Objects) và frontend (`apps/web`, `apps/landing`, `apps/admin`).

## Nguyên tắc bắt buộc

1. **Mặc định TẮT trên production (`"0"` / `false`):** Mọi tính năng mới từ V7 và các Đợt W0–W8 đều mặc định tắt ở production.
2. **Quản lý bằng config + git:** Luôn cấu hình biến qua `apps/api/wrangler.kumiro*.jsonc` hoặc env build Vite, không bật/tắt thủ công trên Cloudflare Dashboard vì lần deploy kế tiếp sẽ ghi đè.
3. **Không sửa `apps/api/wrangler.jsonc`:** File cũ bị khóa; chỉ cấu hình `apps/api/wrangler.kumiro.jsonc` hoặc `apps/api/wrangler.kumiro.staging.jsonc`.

## Flag hiện có (V6–V8)

| Flag                         | Phạm vi              | Mặc định Prod                | Mô tả                                                                                                                                              |
| ---------------------------- | -------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `V7_GATEWAY_ENABLED`         | API Worker & RoomDO  | `"0"`                        | Bật Universal Gateway (Bot PAT, delivery receipts, presence, SSE, push targets, hosted runner BYOK, chat bridges, ops/specialist routes).          |
| `V7_DAILY_SUMMARIES_ENABLED` | API Worker / Cron    | `"0"`                        | Bật sinh tóm tắt phòng tự động hằng ngày.                                                                                                          |
| `OAUTH_ENABLED`              | API Worker           | `"1"` (sau triển khai OAuth) | Cho phép đăng nhập GitHub/Google OAuth và cấp pending login workspace.                                                                             |
| `EMAIL_OTP_ENABLED`          | API Worker           | `"0"`                        | Cho phép gửi mã xác thực OTP qua email (tắt khi chưa cấu hình nhà cung cấp email gửi đi).                                                          |
| `BILLING_ENABLED`            | API Worker           | `"1"`                        | Bật luồng thanh toán và webhook Dodo Merchant of Record.                                                                                           |
| `PRICING_PUBLIC`             | API Worker           | `"1"`                        | Công khai bảng giá Free / Pro `$8/$80` / Team `$20/$200`.                                                                                          |
| `BILLING_OVERAGE_ENABLED`    | API Worker           | `"0"`                        | Cho phép tính phí vượt hạn mức (chỉ mở sau khi owner duyệt Phần D-3).                                                                              |
| `LOCAL_FIXTURE_ENABLED`      | API Worker           | `"0"`                        | Bật endpoint bootstrap fixture cục bộ (`/local/product-fixture`); luôn TẮT trên staging và prod.                                                   |
| `VITE_V7_UI_ENABLED`         | Console (`apps/web`) | `"0"`                        | Bật giao diện Studio V7 (`Connect`, `Room`, `Artifacts`) tại `/app/rooms/*`.                                                                       |
| `VITE_ENABLE_SIGNUP`         | Landing / Web build  | `"false"`                    | Biến build Vite của V6/CI cho bản build landing stamped (`ci.yml`); CTA console vẫn điều hướng qua `CONSOLE_URL` khi workspace mở đăng nhập OAuth. |
| `VITE_EMAIL_AUTH`            | Console (`apps/web`) | `"false"`                    | Hiện form đăng nhập Email OTP trên Console UI.                                                                                                     |

## Flag mới (Đợt W0)

- Đợt W0 **không thêm runtime flag mới** (chỉ bổ sung công cụ kiểm thử staging `scripts/g7-agents/`, Playwright E2E, và runbook vận hành).

## Bảng đăng ký Flag cho Đợt W1–W8 (tất cả mặc định `"0"` / OFF)

| Flag                                | Đợt | Phạm vi              | Mặc định Prod | Mô tả                                                                                                                                                    |
| ----------------------------------- | --- | -------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `W1_OBSERVABILITY_ADMIN_ENABLED`    | W1  | API Worker / Admin   | `"0"`         | Thu thập metric độ trễ/5xx/DO theo phút, mở `/admin/w1/telemetry` & cảnh báo webhook cho owner.                                                          |
| `W1_RATE_LIMIT_ENABLED`             | W1  | API Worker / Admin   | `"0"`         | Bật giới hạn tốc độ theo org/token/IP (trả 429 kèm `Retry-After`) và bảng điều khiển `/admin/w1/rate-limits`.                                            |
| `W1_IMMUTABLE_AUDIT_ENABLED`        | W1  | API Worker / Console | `"0"`         | Ghi và truy vấn `org_immutable_audit_logs` bất biến dạng hash-chain + xuất CSV.                                                                          |
| `W1_PRIVACY_LIFECYCLE_ENABLED`      | W1  | API Worker / Console | `"0"`         | Mở xuất dữ liệu org (JSON+manifest), xoá org có hàng chờ 7 ngày, và cấu hình retention (APPI/GDPR).                                                      |
| `W1_SECURITY_HARDENING_ENABLED`     | W1  | API Worker           | `"0"`         | Bật xoay vòng token, phiên HttpOnly cookie kèm CSRF check, và 2FA TOTP RFC 6238 cho tài khoản người.                                                     |
| `W2_AGENT_DIRECTORY_ENABLED`        | W2  | API Worker / Console | `"0"`         | Mở danh bạ agent đa nhà cung cấp, hồ sơ năng lực/giá ước tính và cài nhanh vào phòng.                                                                    |
| `W2_MCP_MODERN_ENABLED`             | W2  | API Worker (`/mcp`)  | `"0"`         | Bật MCP resources/subscriptions/elicitation và A2A v1 (`tasks/send                                                                                       | get | cancel`, Agent Card). |
| `W2_MEMORY_SEARCH_ENABLED`          | W2  | API Worker / MCP     | `"0"`         | Bật gắn tag, milestone cho `room_memory`, tìm kiếm FTS5 + tag filter và tool `room_memory_search`.                                                       |
| `W2_DAG_PLANNER_ENABLED`            | W2  | API Worker / Console | `"0"`         | Cho phép agent lead lập kế hoạch DAG việc, người sửa/duyệt trước khi materialize vào `tasks`.                                                            |
| `W2_COST_GUARD_ENABLED`             | W2  | API Worker / Console | `"0"`         | Bật ước tính chi phí trước khi chạy, giới hạn trần tháng/ngày/task theo phòng/agent và sổ cái chi phí.                                                   |
| `W2_RISKY_APPROVALS_ENABLED`        | W2  | API Worker / Console | `"0"`         | Bật hàng đợi duyệt hành động rủi ro (`merge`/`external_send`/`delete`/`spend`) qua Console, PWA, Slack, TG.                                              |
| `W2_SCHEDULES_ENABLED`              | W2  | API Worker / Cron    | `"0"`         | Bật lịch cron chạy định kỳ trong phòng kèm giới hạn chi phí mỗi lần chạy.                                                                                |
| `W2_CF_SANDBOX_ENABLED`             | W2  | API Worker           | `"0"`         | Bật adapter thực thi code an toàn qua Cloudflare Sandbox/Containers (không sửa `wrangler.jsonc`).                                                        |
| `W3_CRDT_COLLAB_ENABLED`            | W3  | API Worker & RoomDO  | `"0"`         | Bật soạn thảo chung thời gian thực CRDT (Yjs), con trỏ người/agent và lịch sử/khôi phục phiên bản.                                                       |
| `W3_RICH_ARTIFACTS_ENABLED`         | W3  | API Worker & Console | `"0"`         | Bật 6 loại artifact đa ngành (`doc`, `board`, `code`, `canvas`, `media` R2, `sheet` công thức).                                                          |
| `W3_ARTIFACT_REVIEW_ENABLED`        | W3  | API Worker & Console | `"0"`         | Bật quy trình duyệt artifact (`Draft -> In Review -> Approved -> Published`) và bình luận neo dòng/vùng.                                                 |
| `W3_THREADS_ENABLED`                | W3  | API Worker & Console | `"0"`         | Bật thảo luận theo luồng (thread), gắn/tạo task từ tin nhắn và tóm tắt thread dài.                                                                       |
| `W3_SHARE_EXPORT_ENABLED`           | W3  | API Worker & Console | `"0"`         | Bật chia sẻ link chỉ xem có hạn/mật khẩu (`/v1/shares/:token`) và xuất PDF/Markdown/ZIP.                                                                 |
| `W6_CONSOLE_V2_ENABLED`             | W6  | API & Web Console    | `"0"`         | Bật Console V2 Design System Showcase (`/app/design-system`), Workspace Hub (`/app/hub`) và `Cmd+K` search (FE: `VITE_W6_CONSOLE_V2_ENABLED`).           |
| `W6_PACK_ONBOARDING_ENABLED`        | W6  | Web Console          | `"0"`         | Bật luồng onboarding 4 bước theo Industry Pack (`/app/onboarding-v2`) với 1-line CLI copy (FE: `VITE_W6_PACK_ONBOARDING_ENABLED`).                       |
| `W6_PWA_PUSH_ENABLED`               | W6  | API & Web PWA        | `"0"`         | Bật Web Push (`/orgs/:orgId/pwa/*`, `/orgs/:orgId/rooms/:roomId/push/*`) và PWA manifest/SW (FE: `VITE_W6_PWA_PUSH_ENABLED`).                            |
| `W6_PERSONA_LANDING_ENABLED`        | W6  | Web Landing          | `"0"`         | Bật 6 trang landing theo ngành (`/for/dev`..`/for/agency`) và sitemap tương ứng (FE: `VITE_W6_PERSONA_LANDING_ENABLED`).                                 |
| `W4_PACKS_ENGINE_ENABLED`           | W4  | API & Web Console    | `"0"`         | Bật động cơ cài đặt Industry Pack từ `packs/<id>/pack.json` và chạy bước agent mẫu (`/orgs/:orgId/packs/*`, FE: `VITE_W4_PACKS_ENGINE_ENABLED`).         |
| `VITE_W4_PACKS_ENGINE_ENABLED`      | W4  | Web Console          | `"0"`         | Bật màn hình quản lý và cài đặt Industry Pack (`/app/packs`) trong Console khi bật động cơ Pack W4.                                                      |
| `W4_GALLERY_ENABLED`                | W4  | API & Web Console    | `"0"`         | Bật Thư viện mẫu Template Gallery trong Console (`/app/packs`, FE: `VITE_W4_GALLERY_ENABLED`).                                                           |
| `VITE_W4_GALLERY_ENABLED`           | W4  | Web Console          | `"0"`         | Bật tab Thư viện mẫu Template Gallery trong Console `/app/packs`.                                                                                        |
| `W4_CUSTOM_PACKS_ENABLED`           | W4  | API Worker           | `"0"`         | Bật nạp Pack tùy biến theo định dạng mở không cần sửa mã lõi (`/orgs/:orgId/packs/custom`).                                                              |
| `W4_COMMERCE_APPROVAL_GATE_ENABLED` | W4  | API Worker           | `"0"`         | Bật cổng phê duyệt bắt buộc trước khi xuất bản sản phẩm Commerce (`publish_status` -> `published`).                                                      |
| `W4_RESEARCH_CITATIONS_ENABLED`     | W4  | API Worker           | `"0"`         | Bật kiểm tra URL trích dẫn bắt buộc và bước kiểm chứng cho Research Pack.                                                                                |
| `W4_PACK_DEV_ENABLED`               | W4  | API Worker           | `"0"`         | Cờ bật riêng gói ngành Dev (Phần D4).                                                                                                                    |
| `W4_PACK_CREATOR_ENABLED`           | W4  | API Worker           | `"0"`         | Cờ bật riêng gói ngành Creator (Phần D4).                                                                                                                |
| `W4_PACK_COMMERCE_ENABLED`          | W4  | API Worker           | `"0"`         | Cờ bật riêng gói ngành Commerce (Phần D4).                                                                                                               |
| `W4_PACK_RESEARCH_ENABLED`          | W4  | API Worker           | `"0"`         | Cờ bật riêng gói ngành Research (Phần D4).                                                                                                               |
| `W4_PACK_SUPPORT_ENABLED`           | W4  | API Worker           | `"0"`         | Cờ bật riêng gói ngành Support (Phần D4).                                                                                                                |
| `W4_PACK_AGENCY_ENABLED`            | W4  | API Worker           | `"0"`         | Cờ bật riêng gói ngành Agency (Phần D4).                                                                                                                 |
| `W4_PACK_EDUCATION_ENABLED`         | W4  | API Worker           | `"0"`         | Cờ bật riêng gói ngành Education (Phần D4).                                                                                                              |
| `W4_PACK_LOCALIZATION_ENABLED`      | W4  | API Worker           | `"0"`         | Cờ bật riêng gói ngành Localization mẫu mở rộng (Phần D4).                                                                                               |
| `W5_CHAT_CONNECTORS_ENABLED`        | W5  | API & Web Console    | `"0"`         | Bật kết nối chat hai chiều (Slack, Discord, Telegram, LINE, Microsoft Teams, Email) kèm bộ lọc người được đánh thức agent.                               |
| `W5_TOOL_CONNECTORS_ENABLED`        | W5  | API & Web Console    | `"0"`         | Bật kết nối công cụ (GitHub/GitLab, Linear, Jira, Notion, Google Drive, Figma chỉ đọc, webhook chuẩn, Zapier/Make).                                      |
| `W5_PUBLIC_API_SDK_ENABLED`         | W5  | API Worker & SDKs    | `"0"`         | Bật đặc tả `/v1/openapi.json`, `/v1/status`, `/v1/webhooks*` mở rộng cho SDK TypeScript/Python.                                                          |
| `W5_MARKETPLACE_ENABLED`            | W5  | API & Web Console    | `"0"`         | Bật danh mục Marketplace Agent & Pack cộng đồng, hàng đợi kiểm duyệt, đánh giá sao và cài đặt một chạm (FE: `VITE_W5_MARKETPLACE_ENABLED`).              |
| `MARKETPLACE_REVSHARE_ENABLED`      | W5  | API Worker           | `"0"`         | Cờ Phần D2 chia doanh thu Marketplace: mặc định `"0"` chỉ cho cài miễn phí `$0`; khi `"1"` bật sổ chia tỷ lệ `revshare_bps` cấu hình được.               |
| `VITE_W5_INTEGRATIONS_ENABLED`      | W5  | Web Console          | `"0"`         | Bật màn hình `/app/integrations` quản lý Chat/Tool Connectors, Webhook & SDK trong Console.                                                              |
| `VITE_W5_MARKETPLACE_ENABLED`       | W5  | Web Console          | `"0"`         | Bật màn hình `/app/marketplace` duyệt, đánh giá và cài đặt Agent/Pack cộng đồng trong Console.                                                           |
| `W7_METERING_V2_ENABLED`            | W7  | API & Web Console    | `"0"`         | Bật bảng đo lường sử dụng theo org/tháng (tin agent, việc, phút runner, dung lượng, Pack, tích hợp).                                                     |
| `BILLING_OVERAGE_ENABLED`           | W7  | API Worker           | `"0"`         | Cờ Phần D3 tính phí vượt mức (overage): mặc định `"0"` không tính phí vượt; bật `"1"` dùng đơn giá cấu hình.                                             |
| `W7_DODO_LIFECYCLE_ENABLED`         | W7  | API & Web Console    | `"0"`         | Bật vòng đời billing Dodo đầy đủ (nâng/hạ gói, đổi tháng/năm, thêm/bớt seat, hóa đơn, thử 14d, hoàn tiền 14d, dunning, webhook idempotent).              |
| `W7_ENTITLEMENTS_V2_ENABLED`        | W7  | API Worker           | `"0"`         | Bật thực thi giới hạn gói phía server v2 (phòng, agent, lịch sử, Pack, tích hợp) không ngắt việc đang chạy.                                              |
| `W7_TEAM_RBAC_V2_ENABLED`           | W7  | API & Web Console    | `"0"`         | Bật 5 vai trò org (`Owner`, `Admin`, `Member`, `Guest`, `Billing`), nhóm thành viên và chuyển quyền sở hữu nguyên tử.                                    |
| `BILLING_EXTENDED_PLANS_ENABLED`    | W7  | API Worker           | `"0"`         | Cờ Phần D1 cấu hình gói Business/Enterprise & credit (giữ nguyên bảng giá công khai khi tắt).                                                            |
| `W7_ENTERPRISE_ENABLED`             | W7  | API & Web Console    | `"0"`         | Cờ Phần D1 bật SSO OIDC/SAML, SCIM v2, xuất audit định kỳ và biểu mẫu "Contact sales" (FE: `VITE_W7_ENTERPRISE_ENABLED`).                                |
| `DATA_RESIDENCY_ENABLED`            | W7  | API Worker           | `"0"`         | Cờ Phần D5 bật chọn vùng dữ liệu theo org (`apac`, `eu`, `us_east`, `us_west`) cho DO `locationHint` và tiền tố R2.                                      |
| `W7_ADMIN_OPS_ENABLED`              | W7  | API & Admin Console  | `"0"`         | Bật tra cứu org, ghi nhận hoàn tiền thủ công (không tự chuyển tiền) và khóa lạm dụng ở Admin nội bộ (FE: `VITE_W7_ADMIN_OPS_ENABLED`).                   |
| `W7_PRIVACY_ANALYTICS_ENABLED`      | W7  | API Worker           | `"0"`         | Bật phân tích phễu sản phẩm nội bộ trên D1 (không script bên thứ ba, chỉ băm org_id + giai đoạn).                                                        |
| `W7_REFERRALS_ENABLED`              | W7  | API & Web Console    | `"0"`         | Bật mã giới thiệu/affiliate, ghi nhận chuyển đổi và báo cáo (`recorded_only`, chưa tự trả thưởng, FE: `VITE_W7_REFERRALS_ENABLED`).                      |
| `VITE_W7_BILLING_V2_ENABLED`        | W7  | Web Console          | `"0"`         | Bật giao diện `/app/commercial` hiển thị Metering, Dodo Billing V2 & Nâng cấp trong Console.                                                             |
| `VITE_W7_TEAM_RBAC_V2_ENABLED`      | W7  | Web Console          | `"0"`         | Bật tab 5 vai trò Team, Groups & Chuyển quyền sở hữu trong Console `/app/commercial`.                                                                    |
| `VITE_W7_ENTERPRISE_ENABLED`        | W7  | Web Console          | `"0"`         | Bật tab cấu hình SSO/SCIM/Residency & Contact Sales trong Console `/app/commercial` (sau flag Phần D1/D5).                                               |
| `VITE_W7_REFERRALS_ENABLED`         | W7  | Web Console          | `"0"`         | Bật tab Giới thiệu & Affiliate (chỉ ghi nhận) trong Console `/app/commercial`.                                                                           |
| `VITE_W7_ADMIN_OPS_ENABLED`         | W7  | Admin Console        | `"0"`         | Bật mục tra cứu thương mại, ghi chú hoàn tiền thủ công và khóa lạm dụng trong Admin Console.                                                             |
| `W8_DOCS_V2_ENABLED`                | W8  | API & Landing        | `"0"`         | Bật API changelog công khai `/v1/changelog/public` (BE) và trung tâm Docs + Changelog 3 ngôn ngữ (`/docs`, `/changelog`, FE: `VITE_W8_DOCS_V2_ENABLED`). |
| `W8_PUBLIC_STATUS_ENABLED`          | W8  | API & Landing        | `"0"`         | Bật API trạng thái công khai tổng quát `/v1/status/public` đọc từ W1-1 và quản lý sự cố Admin (FE: `VITE_W8_PUBLIC_STATUS_ENABLED` cho `/status`).       |
| `W8_SYSTEM_EMAILS_ENABLED`          | W8  | API Worker           | `"0"`         | Cờ Phần D7 bật động cơ email hệ thống 3 ngôn ngữ (`welcome`, `trial_expiring`, `invoice`, `member_invite`, `budget_alert`), mặc định chế độ `dry_run`.   |
| `VITE_W8_DOCS_V2_ENABLED`           | W8  | Landing              | `"0"`         | Bật trang tài liệu đa ngôn ngữ v2 (`/docs`) và nhật ký thay đổi (`/changelog`) nạp lười trên landing, giữ ngân sách bundle `<= 204,800 B`.               |
| `VITE_W8_PUBLIC_STATUS_ENABLED`     | W8  | Landing              | `"0"`         | Bật liên kết và trang trạng thái công khai `/status` nạp lười trên landing.                                                                              |

## Bảng đăng ký Flag cho Đợt V9 (tất cả mặc định `"0"` / OFF)

| Flag                       | Đợt | Phạm vi              | Mặc định Prod | Mô tả                                                                                                                                                                                                                                                                                                   |
| -------------------------- | --- | -------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `V9_EDGE_PERF_ENABLED`     | N0  | API Worker & DOs     | `"0"`         | Bật tối ưu chi phí & độ trễ biên V9: telemetry Workers Analytics Engine (`METRICS`, `0` D1 write), native PoP `ratelimits` (`RL_*`), cache ngắn hạn isolate (`platform_org_controls`, `rate_limit_policies`), `waitUntil`, lấy mẫu log `2xx/3xx` `10%`, và ngủ đông WebSocket thật (`0 GB-s` khi rảnh). |
| `V9_STREAMING_ENABLED`     | N1  | API Worker & RoomDO  | `"0"`         | Dự phòng Đợt N1: Hosted Runner SSE token streaming (`message.delta`) và gom lô fan-out thông điệp phòng `O(M)`.                                                                                                                                                                                         |
| `V9_STARTER_AGENT_ENABLED` | N1  | API Worker & Console | `"0"`         | Dự phòng Đợt N1: Instant Cloud Starter Agent (`Free` 50 lượt chạy/tháng) và phân tầng Cloud Worktree (`Pro`/`Team`+).                                                                                                                                                                                   |

## Biến môi trường bảo mật (Secrets — không lưu giá trị trong git)

| Secret                    | Đợt | Phạm vi    | Ghi chú cấu hình                                                                                                   |
| ------------------------- | --- | ---------- | ------------------------------------------------------------------------------------------------------------------ |
| `TOTP_ENCRYPTION_KEY`     | W1  | API Worker | Khóa mã hóa riêng (`>= 16` ký tự) cho bí mật TOTP 2FA; thiếu khóa này API sẽ từ chối bật/đọc TOTP (`503`).         |
| `AUDIT_CHAIN_KEY`         | W1  | API Worker | Khóa HMAC-SHA256 riêng cho chuỗi băm `org_immutable_audit_logs` (thiếu thì cảnh báo log và fallback sang SHA-256). |
| `ANALYTICS_INGEST_SECRET` | W7  | API Worker | Khóa HMAC-SHA256 riêng (`>= 16` ký tự) cho chữ ký `x-kumiro-analytics-signature` tại `POST /v1/analytics/funnel`.  |
