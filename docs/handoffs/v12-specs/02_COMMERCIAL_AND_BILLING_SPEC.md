# 02 — Đặc Tả Thương Mại, Billing, Tài Khoản & Vận Hành Doanh Thu

> **Mục tiêu:** Đưa phễu thương mại từ **`16,0%` Prod / `17,5%` Staging (`0–5%` khách trả tiền thật E2E)** lên **vận hành thu tiền thật `$1` đầu tiên an toàn**, không thu trùng, không thu nhầm sau khi xóa org, không quảng cáo sai giới hạn, và không tự khóa tài khoản người dùng.
> **Giá công khai giữ nguyên (Luật cứng A3.7):** `Free` (`$0`), `Pro` (`$8/tháng` hoặc `$80/năm`), `Team` (`$20/seat/tháng` hoặc `$200/seat/năm`), dùng thử **14 ngày**, hoàn tiền **100% trong 14 ngày**, đơn vị **USD**, **Dodo Payments** là Merchant of Record (MoR).

---

## 1. Quyết Định Kiến Trúc Số 1: Chấm Dứt Split-Brain Billing v1 / v2

Hiện tại [billing-route.ts](../../../apps/api/src/billing-route.ts) (`v1`) và [w7-metering-billing.ts](../../../apps/api/src/w7-metering-billing.ts) (`v2`) chạy song song, dùng 2 bảng (`billing_subscriptions` vs `w7_billing_subscriptions_v2`), 2 `min_seats`, 2 metadata schema, và **đụng nhau trên cùng 1 bảng idempotency `billing_webhook_events`**.

**Quyết định chuẩn:**

1. **1 bảng subscription nguồn sự thật duy nhất:** **`billing_subscriptions`** (mở rộng cột còn thiếu qua migration `0131` — _không_ sửa `0001..0130`). `w7_billing_subscriptions_v2` được backfill 1 lần từ `billing_subscriptions` và chỉ giữ read-only mirror (hoặc ngừng ghi, đọc thẳng `billing_subscriptions`).
2. **1 bảng hóa đơn duy nhất:** **`w7_billing_invoices`** (đổi tên logic trong service là `billing_invoices`, mở rộng cột `dodo_payment_id`, `subtotal_cents`, `tax_cents`, `total_cents`, `currency`, `receipt_url`, `invoice_pdf_url`, `line_items_json`, `refunded_cents`, `refund_status`, `dispute_status`).
3. **1 endpoint checkout duy nhất:** `POST /orgs/:orgId/billing/checkout` — **CHỈ** gọi **`POST ${DODO_BASE}/checkouts`** (xóa hoàn toàn lời gọi `POST /subscriptions` deprecated trong `w7-metering-billing.ts:371-386`!).
4. **1 endpoint quản lý vòng đời duy nhất:**
   - `GET /orgs/:orgId/billing` (trả đầy đủ `plan`, `subscription`, `trial`, `usage`, `entitlements`, `invoices_summary`, `portal_available`, `refund_eligible`).
   - `POST /orgs/:orgId/billing/change-plan` (nâng/hạ gói, đổi chu kỳ tháng/năm cho org đã có subscription).
   - `POST /orgs/:orgId/billing/seats` (tăng/giảm seat cho Team).
   - `POST /orgs/:orgId/billing/cancel` (hủy cuối kỳ mặc định `cancel_at_period_end: true`).
   - `POST /orgs/:orgId/billing/reactivate` (bật lại subscription trước khi hết kỳ).
   - `POST /orgs/:orgId/billing/refund` (hoàn tiền 100% trong 14 ngày từ lần thanh toán đầu).
   - `POST /orgs/:orgId/billing/portal` (tạo phiên Dodo Customer Portal).
   - `GET /orgs/:orgId/billing/invoices` (danh sách hóa đơn thật kèm link PDF/receipt & thuế).
   - `GET /orgs/:orgId/metering` (chi tiết đồng hồ sử dụng — đọc cùng nguồn `billing_subscriptions`).
   - _(Các route `/orgs/:orgId/billing/v2/*` giữ tạm alias mỏng gọi **cùng** service hợp nhất hoặc trả `410` sau khi frontend chuyển hết về `v1`.)_
5. **1 endpoint webhook duy nhất:** **`POST /billing/webhook`**. Chỉ đăng ký duy nhất URL này trong Dodo Dashboard. Route `POST /billing/v2/webhook` chuyển tiếp nội bộ sang **cùng 1 hàm xử lý** (nên dù Dodo gọi URL nào, kết quả cũng giống nhau 100% và `billing_webhook_events` chỉ xử lý đúng 1 lần).

---

## 2. Một Nguồn Sự Thật Duy Nhất Cho Giá & Hạn Mức (`packages/domain/src/plans.ts`)

Cả trang Pricing (EN/VI/JA), Checkout, Billing, `GET /billing/plans`, lẫn `entitlements.ts` **bắt buộc** import từ `packages/domain/src/plans.ts`. Không hardcode con số ở bất kỳ file TSX/i18n nào khác!

| Trường                              |          `free`          |    `pro`    |         `team`          | Ghi chú                                                                                                              |
| :---------------------------------- | :----------------------: | :---------: | :---------------------: | :------------------------------------------------------------------------------------------------------------------- |
| Giá tháng (USD)                     |           `$0`           |    `$8`     |      `$20 / seat`       | `DODO_PRODUCT_PRO_MONTHLY`, `DODO_PRODUCT_TEAM_MONTHLY`                                                              |
| Giá năm (USD)                       |           `$0`           |    `$80`    |      `$200 / seat`      | Tiết kiệm ~17% (`DODO_PRODUCT_PRO_YEARLY`, `DODO_PRODUCT_TEAM_YEARLY`)                                               |
| Dùng thử (lần đầu)                  |         `0` ngày         |  `14` ngày  |        `14` ngày        | `trial_period_days: 14` — **chỉ 1 lần / org (và theo `owner_user_id`)**                                              |
| Hoàn tiền 100%                      |            —             |  `14` ngày  |        `14` ngày        | Tính từ `first_paid_at`                                                                                              |
| `min_seats`                         |           `1`            |     `1`     |         **`2`**         | Thống nhất `2` (đúng `billing-plans.ts:85` và hiển thị rõ trên Pricing!) _(chủ dự án có thể đổi thành `1` nếu muốn)_ |
| `max_seats`                         |           `1`            |     `1`     |          `200`          | Bắt buộc chặn ở server khi mời/thêm/SCIM                                                                             |
| `max_workspaces_per_user`           |           `1`            |     `3`     |          `10`           | Sửa hardcode `1` ở `oauth-route.ts:580`                                                                              |
| `max_active_rooms`                  |           `3`            |  **`10`**   |    **`50 x seats`**     | Khớp chính xác trên Pricing!                                                                                         |
| `max_active_agents`                 |           `3`            |  **`10`**   |    **`25 x seats`**     | Đếm nhất quán theo `active employees` trong org                                                                      |
| `max_repos`                         |           `1`            |     `5`     | `null` (không giới hạn) | Chặn khi nối GitHub repo                                                                                             |
| `history_days`                      |           `14`           |    `90`     |          `365`          | Chặn nhất quán trên **mọi** endpoint + cron xóa theo chính sách (khớp `privacy.md`)                                  |
| `max_tool_calls_per_month`          |         `1,000`          |  `25,000`   |    `100,000 x seats`    | Đếm trên MCP **+** REST **+** ACP                                                                                    |
| `max_storage_bytes`                 |         `100 MB`         |   `5 GB`    |     `25 GB x seats`     | Sửa lỗi fixture `1.0 MB` trên Pro! Đếm cả `artifacts` + `w3_rich_artifacts`                                          |
| `max_byok_runs_per_month`           |          `300`           |   `5,000`   |    `25,000 x seats`     | Khách dùng API key riêng (trần chống lạm dụng Worker CPU, không tính markup token!)                                  |
| `max_starter_agent_turns_per_month` |           `30`           |    `100`    |      `200 x seats`      | Chỉ áp dụng khi `STARTER_LLM_API_KEY` (Neo.FPT.ai) được bật                                                          |
| `feature.room_memory`               |    `true` _(cơ bản)_     |   `true`    |         `true`          | —                                                                                                                    |
| `feature.approve_merge`             | `false` _(hoặc `true`?)_ |   `true`    |         `true`          | **Chốt mặc định `false` trên Free** và ghi đúng trên Pricing là `Pro+` (khớp `github-merge-route.ts:95`)             |
| `feature.audit_log`                 |         `false`          |   `false`   |       **`true`**        | Ghi đúng trên Pricing là `Team` (xóa hứa giả `"30 ngày"` trên Pro!)                                                  |
| `feature.email_to_room`             |       `1` địa chỉ        | `5` địa chỉ |      `25 x seats`       | Khi `V11_EMAIL_ROOM_BRIDGE_ENABLED=1`                                                                                |
| `feature.packs`                     |           `2`            |     `4`     |         `null`          | —                                                                                                                    |
| `feature.integrations`              |           `2`            |    `10`     |         `null`          | —                                                                                                                    |

---

## 3. State Machine Vòng Đời Subscription, Trial & Dunning

```mermaid
stateDiagram-v2
    [*] --> free
    free --> trialing : "checkout + trial_eligible (subscription.active/trialing)"
    free --> active : "checkout + trial_used (payment.succeeded / subscription.active)"
    trialing --> active : "payment.succeeded (het 14d)"
    trialing --> past_due : "payment.failed / subscription.on_hold"
    trialing --> canceled : "subscription.cancelled"
    active --> active : "change-plan / seats / cancel_at_period_end toggle"
    active --> past_due : "payment.failed / subscription.on_hold"
    active --> canceled : "subscription.cancelled / subscription.expired"
    active --> refunded : "refund.succeeded (14d) + cancel sub"
    active --> disputed : "dispute.opened"
    past_due --> active : "payment.succeeded (trong 7d grace)"
    past_due --> free : "het grace_until (7d) -> cron/effective downgrade"
    disputed --> active : "dispute.won"
    disputed --> canceled : "dispute.lost + revoke paid features"
    canceled --> free : "het current_period_end"
    refunded --> free : "ngay lap tuc"
```

### Quy tắc chuyển trạng thái bắt buộc

- **Giữ nguyên `trialing`:** `entitlements.ts` **không** được gộp `trialing` thành `active` trong response API `GET /orgs/:orgId/billing` — chỉ coi `trialing` có quyền tương đương gói đang thử trong khi vẫn trả `status: "trialing"` và `trial_ends_at` để UI hiện đúng đồng hồ đếm ngược.
- **Không tự tạo trial "ma" không qua Dodo khi đang bật billing:** Nếu `BILLING_ENABLED="1"` và thiếu `DODO_PAYMENTS_API_KEY`, trả `503 BILLING_PROVIDER_UNCONFIGURED` (không âm thầm tạo dòng local `dodo_subscription_id = NULL`!). Trial có thể chỉ do **Admin** cấp thủ công qua `POST /admin/orgs/:orgId/grant-trial` (có lý do + audit log).
- **Chống lạm dụng trial:** Lưu `trial_used_at` trên cả `organizations` lẫn `human_users` (owner) — nếu đã dùng trial 1 lần, `CheckoutPage` **ẩn** dòng `"14-day free trial"` và `"$0.00 due today"`, hiển thị đúng số tiền sẽ trừ hôm nay, và không gửi `trial_period_days` lên Dodo.
- **Grace period `7 ngày`:** Khi `payment.failed` hoặc `subscription.on_hold`, đặt `status = "past_due"`, `grace_until = now + 7d`. Trong 7 ngày: vẫn giữ quyền gói (không chặn việc đang chạy), hiển thị **banner cảnh báo đỏ/cam** ở đầu Console (không phải badge xanh lá!) kèm ngày `grace_until` và nút `Cập nhật phương thức thanh toán` (mở Dodo Portal), gửi email `payment_failed_dunning` ngày 0 và ngày 5. Hết 7 ngày: cron chuyển về `free` và gửi email thông báo.
- **Hạ về Free:** Đặt `cancel_at_next_billing_date: true` trên Dodo — **giữ quyền tới `current_period_end`** (tuân thủ `docs/legal/terms.md:36` & `refund.md:19`, chấm dứt hủy ngay lập tức!).

---

## 4. Hợp Đồng API Dodo Payments

### 4.1. Outbound Dodo calls (luôn có `Idempotency-Key`, timeout `10s`, host allowlist `*.dodopayments.com`)

| Hành động         | Endpoint Kumiro                         | Endpoint Dodo                                   | Payload & Quy tắc bắt buộc                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| :---------------- | :-------------------------------------- | :---------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tạo checkout mới  | `POST /orgs/:orgId/billing/checkout`    | `POST /checkouts`                               | Chặn `plan=free` (`400`) và org đang có sub `active`/`trialing`/`past_due` (`409 USE_CHANGE_PLAN` kèm `redirect: "/app/billing"`). Gửi `{ product_cart: [{ product_id, quantity }], subscription_data: trialEligible ? { trial_period_days: 14 } : undefined, customer: { email, name }, return_url: "${WEB_ORIGIN}/app/billing?checkout=complete&org=${orgId}", metadata: { org_id, user_id, plan_tier, interval, seats, ref_code } }`. Trả `{ checkout_url, session_id }` — **UI bắt buộc redirect ngay sang `checkout_url`!**                                                                                                         |
| Đổi gói / chu kỳ  | `POST /orgs/:orgId/billing/change-plan` | `POST /subscriptions/{id}/change-plan`          | Bắt buộc gửi `proration_billing_mode: isUpgrade ? "prorated_immediately" : "difference_immediately"` (hoặc `"full_immediately"` theo Dodo spec — xác minh trên Dodo test mode ở M1!). Chấp nhận response `200`/`202` kể cả khi Dodo không trả lại `subscription_id`. Trả `202 { status: "pending_webhook" }`. UI hiện banner `"Đang cập nhật gói..."` và poll 40s (không toast thành công sớm!).                                                                                                                                                                                                                                         |
| Tăng / giảm seat  | `POST /orgs/:orgId/billing/seats`       | `POST /subscriptions/{id}/change-plan`          | Bắt buộc `plan_tier === "team"`, `seats >= Math.max(min_seats, activeMemberCount + pendingInviteCount)`. Nếu giảm dưới số thành viên active -> `409 SEATS_IN_USE` kèm `{ active_members, pending_invites }`. UI phải hiện `<ConfirmDialog>` ghi rõ `effective_at` (`immediately` khi tăng, `next_billing_date` khi giảm).                                                                                                                                                                                                                                                                                                                |
| Hủy gói           | `POST /orgs/:orgId/billing/cancel`      | `PATCH /subscriptions/{id}`                     | Mặc định `cancel_at_period_end: true` (`{ cancel_at_next_billing_date: true }`). Trả `cancel_at_period_end` trong `GET /orgs/:orgId/billing`. UI bắt buộc `<ConfirmDialog>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Kích hoạt lại     | `POST /orgs/:orgId/billing/reactivate`  | `PATCH /subscriptions/{id}`                     | `{ cancel_at_next_billing_date: false }`. Chỉ hợp lệ khi `cancel_at_period_end === true && current_period_end > now`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Hoàn tiền 14 ngày | `POST /orgs/:orgId/billing/refund`      | `POST /refunds` + `PATCH /subscriptions/{id}`   | Chỉ owner. Kiểm tra `now - first_paid_at <= 14d` và chưa từng refund (`refund_status = 'none'`). Tìm hóa đơn paid đầu tiên có `dodo_payment_id` **không null**. Gửi **`Idempotency-Key: refund:${orgId}:${paymentId}`**. **Xử lý lỗi nửa chừng:** ngay sau khi `POST /refunds` trả `2xx`, lưu ngay `refund_status = 'succeeded'`, `status = 'refunded'` vào D1 _trước_ khi gọi hủy Dodo sub; nếu bước hủy sub lỗi, đặt `dodo_cancel_pending = 1`, đẩy retry vào queue `DOMAIN_EVENTS` và cảnh báo Admin — **không** để `status = 'active'` sau khi đã hoàn tiền! UI bắt buộc `<ConfirmDialog>` + vô hiệu hóa nút khi không đủ điều kiện. |
| Billing Portal    | `POST /orgs/:orgId/billing/portal`      | `POST /customers/{cus}/customer-portal/session` | Chỉ owner hoặc role `billing`/`admin`. Nới regex `dodo_customer_id` thành `/^cus_[A-Za-z0-9_-]{4,128}$/`. Ẩn nút trên UI khi `portal_available === false` (Free).                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Xóa org           | `executeOrgDeletion` (`w1-privacy.ts`)  | `DELETE/PATCH /subscriptions/{id}`              | **Bắt buộc:** trước khi xóa/suspend org, nếu có `dodo_subscription_id` đang `trialing`/`active`/`past_due`, gọi hủy ngay trên Dodo (có `Idempotency-Key`). Nếu Dodo lỗi 5xx -> **dừng xóa org**, giữ trạng thái `deletion_retry_pending` để cron/queue thử lại và báo Admin — không bao giờ để khách bị trừ tiền sau khi xóa tài khoản!                                                                                                                                                                                                                                                                                                  |

### 4.2. Ma trận 15 Dodo Webhook Events (`POST /billing/webhook`)

Xác thực chữ ký Standard Webhooks của Dodo (`webhook-id`, `webhook-timestamp`, `webhook-signature` với `DODO_PAYMENTS_WEBHOOK_KEY`, cửa sổ chống replay `±300s`). Ghi `billing_webhook_events(dodo_event_id)` **trong cùng transaction/trạng thái**: nếu handler ném lỗi `5xx` (D1 lỗi), **xóa/rollback** khóa idempotency để Dodo retry được! Nếu `product_id` không khớp bất kỳ env `DODO_PRODUCT_*` nào -> trả **`422 UNKNOWN_PRODUCT_ID`** (để Dodo báo lỗi & retry thay vì nuốt `200 { ignored: true }`!).

| Event                                                                              | Hành động bắt buộc                                                                                                                                                                                                                                                                                                                                                                                     |
| :--------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subscription.created`                                                             | Upsert hàng `billing_subscriptions` ở trạng thái `pending` / `trialing` nếu có `trial_end`; lưu **`dodo_customer_id`**, `dodo_subscription_id`.                                                                                                                                                                                                                                                        |
| `subscription.active`                                                              | Cập nhật `dodo_customer_id`, `plan_tier`, `interval`, `seats`, `current_period_start/end`. **Nếu `data.status === "trialing"` hoặc `trial_end > now && !first_paid_at` -> đặt `status = "trialing"`**, ngược lại `"active"`. Xóa `grace_until`, `dunning_attempt`.                                                                                                                                     |
| `subscription.renewed`                                                             | Cập nhật `current_period_start/end`, đặt `status = "active"`, xóa `grace_until`. _(Hóa đơn ghi ở `payment.succeeded` để lấy đúng `total_amount` & `tax`, tránh ghi trùng!)_                                                                                                                                                                                                                            |
| `subscription.updated`                                                             | Đồng bộ `quantity` (`seats`), `cancel_at_next_billing_date`, `next_billing_date`, `dodo_customer_id`.                                                                                                                                                                                                                                                                                                  |
| `subscription.plan_changed`                                                        | Đồng bộ `plan_tier`, `interval`, `seats`, `current_period_end`, clear trạng thái `pending_plan_change`.                                                                                                                                                                                                                                                                                                |
| `subscription.on_hold`                                                             | Đặt `status = "past_due"`, `grace_until = COALESCE(grace_until, now + 7d)`.                                                                                                                                                                                                                                                                                                                            |
| `subscription.failed`                                                              | Đặt `status = "past_due"` (hoặc giữ `free` nếu chưa từng thanh toán).                                                                                                                                                                                                                                                                                                                                  |
| `subscription.cancelled`                                                           | Nếu `current_period_end > now && !immediate`: giữ `cancel_at_period_end = 1`. Ngược lại: đặt `status = "canceled"` -> quyền hiệu lực về `free`.                                                                                                                                                                                                                                                        |
| `subscription.expired`                                                             | Đặt `status = "canceled"` -> quyền hiệu lực về `free`.                                                                                                                                                                                                                                                                                                                                                 |
| `payment.succeeded`                                                                | **Upsert theo `dodo_payment_id`!** Đọc **`data.total_amount`** (fallback `data.amount`), `data.tax`, `data.currency`, `data.invoice_url`/`receipt_url`. Nếu `subscription.active` chưa tới (out-of-order) -> tạo/cập nhật hóa đơn ở trạng thái `paid` gắn `org_id` từ `metadata` (không trả `422`!). Đặt `first_paid_at` nếu null; nâng stage referral sang `paid`; kích hoạt email `invoice_receipt`. |
| `payment.failed`                                                                   | Ghi/cập nhật hóa đơn `failed`, tăng `dunning_attempt`, đặt `status = "past_due"`, `grace_until = COALESCE(grace_until, now + 7d)`, gửi email `payment_failed_dunning`.                                                                                                                                                                                                                                 |
| `payment.processing` / `payment.cancelled`                                         | Cập nhật trạng thái hóa đơn tương ứng theo `dodo_payment_id`.                                                                                                                                                                                                                                                                                                                                          |
| `refund.succeeded`                                                                 | **Tìm hóa đơn theo `dodo_payment_id = data.payment_id`** (chỉ fallback `dodo_invoice_id = data.invoice_id` — **CẤM** fallback `ORDER BY created_at DESC LIMIT 1`!). Cập nhật `refunded_cents`, `refund_status = 'succeeded'`, `billing_subscriptions.status = 'refunded'`. Nếu không tìm thấy hóa đơn -> trả `404` để cảnh báo/retry (không sửa nhầm hóa đơn khác!).                                   |
| `refund.failed`                                                                    | Cập nhật `refund_status = 'failed'`, ghi audit & cảnh báo Admin.                                                                                                                                                                                                                                                                                                                                       |
| `dispute.opened` / `dispute.won` / `dispute.lost` _(và các sub-event `dispute.*`)_ | Cập nhật `dispute_status` trên hóa đơn & `billing_subscriptions`, ghi audit log bất biến, bắn cảnh báo webhook Admin. Khi `dispute.lost` -> hủy quyền gói trả phí.                                                                                                                                                                                                                                     |

---

## 5. Hợp Đồng Entitlements & Modal Nâng Cấp 402

### 5.1. Đóng toàn bộ lỗ hổng chặn phía server

- **Dùng 1 hàm duy nhất** `assertEntitlement(env, orgId, check)` tại `apps/api/src/entitlements.ts` (đọc `billing_subscriptions` + `plans.ts`).
- Bịt 6 lỗ hổng đã phát hiện:
  1. `seats`: chặn ở `POST /v1/orgs/:orgId/invites`, `POST /v1/orgs/:orgId/invites/accept`, `POST /orgs/:orgId/members`, và `POST /v1/scim/v2/Users`.
  2. `workspaces`: đọc `max_workspaces_per_user` (theo gói cao nhất của user) tại `oauth-route.ts:580`.
  3. `history_days`: áp dụng tại `RoomDO.history()`, `RoomDO.tasks()`, `acp-route.ts:379`, `v1-rest-route.ts:658`, `v10-protocol-mesh.ts:6312` (thêm vào 2 điểm đã có). Thêm cron dọn lịch sử quá `history_days` khớp `docs/legal/privacy.md:35`.
  4. `tool_calls`: đếm & chặn trên `v1-rest-route.ts` và `acp-route.ts` (không chỉ `mcp-route.ts`).
  5. `agents`: nối kiểm tra vào join redemption (`index.ts:675,768,1163`), `mcp-route.ts`, và `room-lifecycle.ts`.
  6. `storage_bytes`: cộng tổng cả `artifacts` + `w3_rich_artifacts` (khớp giữa console và admin).

### 5.2. Định dạng lỗi HTTP `402` chuẩn & UX

```json
{
  "error": {
    "code": "PLAN_LIMIT_REACHED",
    "message": "Your Free plan allows up to 3 active rooms.",
    "details": {
      "resource": "rooms",
      "current": 3,
      "limit": 3,
      "current_plan": "free",
      "recommended_plan": "pro_yearly",
      "upgrade_url": "/app/billing?upgrade=pro_yearly&reason=rooms"
    },
    "request_id": "req_..."
  }
}
```

- **Tác vụ đang chạy (`in-flight`):** không bị gián đoạn giữa chừng (chỉ chặn tạo mới).
- **Frontend global interceptor:** `requestJson` bắt mọi `402` (`PLAN_LIMIT_REACHED`, `FEATURE_NOT_IN_PLAN`, `UPGRADE_REQUIRED`) và mở `<UpgradeRequiredModal />` (so sánh nhanh gói hiện tại vs gói gợi ý + 1 nút `Nâng cấp ngay`). Bắt `403 ORG_ABUSE_LOCKED` và hiện màn hình khóa rõ ràng kèm link hỗ trợ.

---

## 6. Phiên Đăng Nhập, Team Invites & Email Giao Dịch Thật

### 6.1. Một cookie `HttpOnly` duy nhất (Bỏ `sessionStorage` bearer!)

- **Vấn đề gốc:** `api.kumiro.dev` và `console.kumiro.dev` khác host nên `__Host-kumiro_csrf` không đọc được từ JS trên `console.kumiro.dev`, còn `sessionStorage` bị mất khi đóng tab và dễ bị XSS đánh cắp.
- **Giải pháp sạch nhất (same-origin BFF proxy trên `console.kumiro.dev`):**
  - Worker của `apps/web` (`console.kumiro.dev`) proxy mọi request `/api/*` sang `api.kumiro.dev` (via Cloudflare **Service Binding** tới `kumiro-api` / `kumiro-staging` — nhanh hơn, 0 CORS preflight, 0 chi phí mạng!).
  - Đặt cookie **`__Host-kumiro_session`** (`HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000` [30 ngày sliding, hoặc 7 ngày]) và **`__Host-kumiro_csrf`** (`Secure; SameSite=Lax; Path=/`, JS đọc được để gắn header `X-CSRF-Token` trên mọi mutation `POST/PUT/PATCH/DELETE`).
  - **Không** trả raw `hum_` token về JSON cho trình duyệt và **không** lưu token vào `sessionStorage`!
  - `POST /auth/logout` thu hồi `human_sessions` (cả `family_id` nếu người dùng đã switch workspace!), đóng WebSocket đang mở, và xóa sạch mọi cookie (`__Host-kumiro_session`, `__Host-kumiro_csrf`, `kumiro_human_session` cũ).
  - `POST /auth/switch-workspace` thu hồi `hum_` cũ (hoặc đổi `active_org_id` trong cùng session family), không để lại phiên mồ côi 8h.
  - Trên `LandingLayout` (`kumiro.dev`): gọi lightweight `GET https://api.kumiro.dev/auth/hint` hoặc giữ cookie trạng thái không nhạy cảm `kumiro_signed_in=1; Domain=.kumiro.dev; Secure; SameSite=Lax` (chỉ chứa `"1"`, không chứa token!) để hiện nút `Mở Console` thay vì `Đăng nhập` khi đã đăng nhập.
  - `COOP: same-origin-allow-popups` cho OAuth/Dodo nếu cần, hoặc giữ `same-origin` vì dùng full-page redirect.

### 6.2. Sửa Team Invites & OAuth Membership

- `oauth-route.ts` `ownedWorkspaces` & `session()` phải query **tất cả org** mà user có dòng active trong `organization_human_memberships` (không chỉ `WHERE created_by_user_id = ?`!).
- `oauth-route.ts` `resolveIdentity` phải kiểm tra cả `email_verified_identities` (tránh tạo 2 `human_users` khi đăng nhập Email OTP rồi Google).
- Xóa stub `listWorkspaceMembers` & `inviteWorkspaceMember` trong `apps/web/src/api/kumiro.ts:1226-1248`; nối thẳng sang `members-route.ts` (`/v1/orgs/:orgId/members`, `/invites`, `/invites/:id`, `/invites/accept`, `DELETE /members/:userId`).
- Cho phép **user mới** (chưa có workspace) chấp nhận invite token tại `/app/invite/:token` ngay sau khi hoàn tất OAuth/Email OTP.
- Xóa giao diện dán tay `usr_...` trong `W7CommercialPage.tsx:1486-1549`; thay bằng danh sách thành viên + nút `Mời bằng email` + dropdown đổi vai trò (`owner`, `admin`, `billing`, `member`, `guest`) + nút `Xóa` (có `ConfirmDialog`).

### 6.3. Email giao dịch thật (Subdomain riêng `mail.kumiro.dev`)

- **Nhà cung cấp đã chốt (D7):** **Cloudflare Email Sending** (Workers `send_email` binding) trên subdomain `mail.kumiro.dev` _(tách khỏi `kumiro.dev` và tách khỏi `rooms.kumiro.dev` dành cho Email-to-Room)_ — hỗ trợ thêm adapter dự phòng `resend` và `webhook` chung một interface `EmailTransport`.
- **Fail-closed:** Trên `ENV` deployed, nếu `W8_SYSTEM_EMAILS_ENABLED="1"` (hoặc `EMAIL_OTP_ENABLED="1"`) mà thiếu binding `EMAIL` (`send_email`) / API key transport hoặc `SYSTEM_EMAIL_DELIVERY_MODE !== "cloudflare"|"resend"|"webhook"` -> trả **`503 EMAIL_PROVIDER_UNCONFIGURED`**, **không** mặc định `dry_run` và **không** dùng `mail.kumiro.example`!
- **Tự động kích hoạt 6 email (3 ngôn ngữ EN/VI/JA, đẩy qua queue `DOMAIN_EVENTS` với retry/DLQ):**
  1. `welcome` — sau khi tạo workspace đầu tiên.
  2. `member_invite` — khi gọi `POST /v1/orgs/:orgId/invites` (chứa link `/app/invite/:token`).
  3. `trial_expiring` — cron hằng ngày tìm sub `trialing` còn `<= 3 ngày` (idempotent theo `(org_id, sub_id, 'trial_3d')`).
  4. `invoice_receipt` — khi `payment.succeeded` (kèm số tiền, thuế, link receipt Dodo).
  5. `payment_failed_dunning` — khi `payment.failed` (ngày 0) và cron ngày 5 của grace period.
  6. `org_deletion_scheduled` — khi yêu cầu xóa org (chờ 7 ngày) và khi đã xóa xong.
- **Vá `w8-status-emails.ts` (Audit E H6):** Scope unique `idempotency_key` theo `(org_id, idempotency_key)`; dùng trạng thái `'pending'` + `claimed_at` lease (không dùng `'dry_run'` làm sentinel!); rate-limit theo org; **khóa** `/orgs/:orgId/emails/v2/send` không cho org admin gửi `invoice` giả tới email bất kỳ; giới hạn `sanitizeSafeActionUrl` chỉ cho phép `kumiro.dev` / `*.kumiro.dev` trên Prod (**xóa** allowlist tên miền staging cũ tại dòng 350!).

---

## 7. Contact Sales, Legal, Referrals & Admin Commercial Ops

- **Enterprise Contact Sales:** Chuyển sang công khai `POST /v1/public/contact-sales` (bảo vệ bằng Turnstile + rate limit IP). **Mã hóa `contact_email`** bằng KMS `enc:v2:` (có thể giải mã trong Admin có audit log — không băm 1 chiều rồi vứt!), gửi email/webhook thông báo owner, và thêm màn hình xem danh sách leads trong `apps/admin`.
- **SSO / Data Residency / Marketplace:**
  - **SSO:** Ẩn hoàn toàn nút `"Enforce SSO"` và badge `"Enforced"` cho tới khi xây xong OIDC login/callback + SAML ACS thật.
  - **Data Residency:** Giữ `DATA_RESIDENCY_ENABLED="0"`, sửa `docs/flags.md:86` cho trung thực (chưa nối `locationHint`).
  - **Marketplace:** Giữ `MARKETPLACE_REVSHARE_ENABLED="0"` (`$0` miễn phí) tới khi owner duyệt D2 & tích hợp Dodo checkout.
- **Referrals:** Bắt `?ref=` trên Landing -> Signup -> OAuth -> lưu `referred_by_code` trên `organizations`; tự động nâng stage `signed_up -> activated` (khi agent đầu tiên vào phòng) -> `paid` (khi `payment.succeeded`). Giữ `recorded_only` (chưa tự chi trả tiền thật).
- **Legal (`docs/legal/*.md`):** Xóa file nháp chưa điền `docs/legal/kumiro-commercial-draft.md` (hoặc đánh dấu draft rõ ngoài build); sửa các mâu thuẫn đã phát hiện trong `privacy.md` / `terms.md` / `refund.md` (avatar, access form, xóa lịch sử, email notice 14d); thêm bản dịch `vi` và `ja` (chủ dự án kiểm duyệt trước khi lên Prod). Chủ dự án xác nhận tên người chịu trách nhiệm trong `commerce.md` (Tokushoho) và hộp thư `SUPPORT_EMAIL` có đang nhận thư thật không.
- **Admin Commercial Ops (`apps/admin`):**
  - Bật hiển thị trên Prod (sau Cloudflare Access `ADMIN_ACCESS_AUD`).
  - Đọc từ bảng `billing_subscriptions` + `w7_billing_invoices` hợp nhất.
  - Thêm: **tìm org theo tên / email / slug / `org_...`**, bộ lọc `Đang trả phí / Trialing / Past due / Free`, nút **Cấp/Gia hạn Trial** (`POST /admin/orgs/:orgId/grant-trial`, tối đa 90 ngày, bắt buộc ghi lý do + audit log), **Ghi đè gói thủ công** (comped plan), **Xem danh sách Contact Sales leads** (giải mã email có audit log), **Chạy retry `dodo_cancel_pending`**.
  - Sửa W7 abuse lock: gọi chung hàm `lockOrganization` revoking cả `RoomDO`/`AgentDO` WebSockets (hiện đang bỏ sót!).
  - Gắn phát sự kiện thật cho phễu sản phẩm (`signup`, `workspace_created`, `first_agent_connected`, `checkout_started`, `subscription_paid`) để biểu đồ `apps/admin` không còn bằng `0`.

---

## 8. Bảng Quyết Định Phần D (`D1..D7`) — Giữ Sau Cờ Tắt

|  Mã  | Nội dung                              |       Trạng thái mặc định       | Phương án khuyến nghị cho chủ dự án                                                                                                                                             |
| :--: | :------------------------------------ | :-----------------------------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `D1` | Gói Business/Enterprise & Credit Pack |              `OFF`              | Giữ `Free / Pro / Team` khi ra mắt; thu Enterprise qua Contact Sales + hóa đơn Dodo thủ công.                                                                                   |
| `D2` | Chia doanh thu Marketplace            |          `OFF` (`0%`)           | Miễn phí `0%` ở giai đoạn đầu.                                                                                                                                                  |
| `D3` | Overage (tính tiền vượt mức)          |              `OFF`              | Giữ hard cap + modal nâng cấp (không gây hóa đơn bất ngờ).                                                                                                                      |
| `D4` | Thứ tự Pack ra mắt                    | Chỉ `Dev` + `Creator` bật trước | `Dev -> Creator -> Commerce -> Support` (chỉ bật khi chạy thật).                                                                                                                |
| `D5` | Data Residency                        |              `OFF`              | Lùi sau khi có khách Enterprise (cần nối `locationHint` + R2 jurisdiction thật).                                                                                                |
| `D6` | Chuyển repo sang Private              |           Đang PUBLIC           | Khuyến nghị **chuyển Private** trước khi bán Team/Enterprise rộng rãi.                                                                                                          |
| `D7` | Email gửi đi & domain                 |             Đã chốt             | **`mail.kumiro.dev` qua Cloudflare Email Sending** (`send_email` binding) cho email giao dịch; **`rooms.kumiro.dev` qua Cloudflare Email Routing + Sending** cho Email-to-Room. |
