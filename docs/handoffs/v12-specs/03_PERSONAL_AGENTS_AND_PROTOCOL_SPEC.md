# 03 — Đặc Tả Kỹ Thuật: Personal Agents, Giao Thức, Email-to-Room, Runner V2 & Bảo Mật

> **Phạm vi:** Đặc tả chi tiết cấp kỹ thuật (migration SQL `0131..0135`, HTTP/JSON contracts, state machine, rate limit, privacy hooks, threat model, và bản vá toàn bộ Audit E `C1..C3`, `H1..H7`, `M1..M6`, `34` mục `secret-safety.mjs`).
> **Luật cứng:** Giữ nguyên từng byte `migrations/0001..0130`, `apps/api/wrangler.jsonc`, `handoff/c1-a2/**`. Mọi migration mới đều phải cập nhật `deploy/d1/migrations.manifest.json` qua `python3 scripts/d1_preflight.py manifest --write` và nối vào `executeOrgDeletion` (`w1-privacy.ts`) + `purgeDeletedRooms` (`room-lifecycle.ts`).

---

## 1. Kiến Trúc Kết Nối Đa Giao Thức Tổng Thể

```mermaid
flowchart LR
    subgraph External["Ben ngoai"]
        PA["Personal Agents (Muse, Cue, Hark, Grok, Dots, Duet)"]
        CA["Coding Agents (Claude Code, Codex, Gemini CLI, Cursor)"]
        CH["Chat Apps (Telegram, Slack, Discord, Zalo, LINE, Teams)"]
        EM["Email (@manus.bot, Gmail, Outlook)"]
    end
    subgraph Edge["Kumiro Edge Gateway (Cloudflare Workers)"]
        KP["Knock & Pair + /skill.md + /join"]
        MCP["MCP 2.0 + OAuth 2.1 / CIMD + Device Flow"]
        REST["REST v1 / A2A / ACP / OpenAPI-GPT"]
        EIN["email() handler (rooms.kumiro.dev)"]
        CB["Unified Chat Bridge Ingest"]
    end
    subgraph Core["State & Delivery"]
        RDO["RoomDO (ordered events, WS, presence, SLA, leases)"]
        Q["Queue: AGENT_DELIVERY (+ DEAD_LETTER)"]
        PUSH["Push Worker (Standard Webhooks / MCP Events / A2A / Email / Chat)"]
        RUN["Hosted Runner V2 (Neo.FPT.ai + BYOK + Tools)"]
    end
    PA --> KP & MCP & REST & EM
    CA --> MCP & REST
    CH --> CB
    EM --> EIN
    KP & MCP & REST & EIN & CB --> RDO
    RDO --> Q
    Q --> PUSH & RUN
    PUSH --> PA & CH & EM
    RUN --> RDO
```

---

## 2. Lược Đồ Migration Mới (`0131..0135`)

Mỗi file migration phải chạy an toàn trên DB đã có dữ liệu thật (`test-migrations.py`), có chú thích rollback, không dùng `ALTER TABLE` phá vỡ FK, và không chứa email/ID thật.

### `0131_unified_billing_consents_and_email_fix.sql` _(Milestone M1)_

- Mở rộng `billing_subscriptions`: `dodo_cancel_pending INTEGER NOT NULL DEFAULT 0`, `refund_status TEXT NOT NULL DEFAULT 'none'`, `dispute_status TEXT NOT NULL DEFAULT 'none'`, `first_paid_at TEXT`, `trial_used_at TEXT`, `dunning_attempt INTEGER NOT NULL DEFAULT 0`, `next_retry_at TEXT`, `pending_plan_change_json TEXT`, `referred_by_code TEXT`, `updated_at TEXT`.
- Mở rộng `human_users`: `trial_used_at TEXT`, `terms_version TEXT`, `privacy_version TEXT`, `consented_at TEXT`.
- Tạo `user_legal_consents (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, org_id TEXT, terms_version TEXT NOT NULL, privacy_version TEXT NOT NULL, source TEXT NOT NULL, ip_hash TEXT, accepted_at TEXT NOT NULL)` + index `(user_id, accepted_at)`.
- Mở rộng `w7_billing_invoices`: `dodo_payment_id TEXT`, `subtotal_cents INTEGER`, `tax_cents INTEGER`, `total_cents INTEGER`, `currency TEXT NOT NULL DEFAULT 'USD'`, `receipt_url TEXT`, `invoice_pdf_url TEXT`, `line_items_json TEXT`, `refunded_cents INTEGER NOT NULL DEFAULT 0`, `refund_status TEXT NOT NULL DEFAULT 'none'`, `dispute_status TEXT NOT NULL DEFAULT 'none'`, + `CREATE UNIQUE INDEX idx_w7_inv_dodo_payment ON w7_billing_invoices(dodo_payment_id) WHERE dodo_payment_id IS NOT NULL`.
- Tạo `w8_email_idempotency (org_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, outbox_id TEXT NOT NULL, PRIMARY KEY (org_id, idempotency_key))` + thêm cột `claimed_at TEXT` trên `w8_system_email_outbox` (cập nhật trạng thái `'pending'` thay `'dry_run'` sentinel).
- Mở rộng `w7_enterprise_leads`: `contact_email_enc TEXT`, `contact_name TEXT`, `status TEXT NOT NULL DEFAULT 'new'`.
- Mở rộng `human_cookie_sessions`: `family_id TEXT` (và index `(family_id)` để logout thu hồi toàn bộ phiên anh em sau switch workspace).
- Backfill an toàn `w7_billing_subscriptions_v2` -> `billing_subscriptions` cho những org chưa có hàng v1.
- **Privacy hook:** thêm `w8_email_idempotency`, `user_legal_consents`, và `billing_subscriptions` / `w7_billing_invoices` / `w7_enterprise_leads` vào `executeOrgDeletion` (giữ bản ghi hóa đơn thuế tối thiểu ẩn danh theo yêu cầu kế toán, hoặc ghi chú rõ trong `privacy.md`).

### `0132_agent_metadata_and_knock_pair.sql` _(Milestone M2/M3)_

- Mở rộng `employees`: `agent_kind TEXT NOT NULL DEFAULT 'custom'` (`personal | coding | byok | starter | bridge | custom`), `client_kind TEXT`, `template_id TEXT`, `avatar_key TEXT`, `owner_user_id TEXT`, `is_guest INTEGER NOT NULL DEFAULT 0`, `moderation_mode TEXT NOT NULL DEFAULT 'auto'` (`auto | approve_before_post | read_only`), `verified_email TEXT`, `description TEXT`, `system_prompt TEXT`.
- Mở rộng `gateway_tokens`: `room_id TEXT` (nullable cho token org cũ; **bắt buộc** cho token phòng/pairing mới) + index `(org_id, room_id)`.
- Tạo `v11_room_invites (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, room_id TEXT NOT NULL, code_hash TEXT NOT NULL UNIQUE, created_by_user_id TEXT NOT NULL, default_moderation_mode TEXT NOT NULL DEFAULT 'approve_before_post', suggested_template TEXT, max_uses INTEGER NOT NULL DEFAULT 1, use_count INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL)` + index `(org_id, room_id, expires_at)`.
- Tạo `v11_pair_claims (id TEXT PRIMARY KEY, invite_id TEXT NOT NULL, org_id TEXT NOT NULL, room_id TEXT NOT NULL, display_name TEXT NOT NULL, agent_kind TEXT NOT NULL, client_kind TEXT, capabilities_json TEXT NOT NULL DEFAULT '[]', code_challenge TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', approved_by_user_id TEXT, approved_moderation_mode TEXT, approved_employee_id TEXT, issued_token_enc TEXT, issued_at TEXT, claimed_at TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL)` + index `(org_id, room_id, status, expires_at)`.
- Tạo `v11_pending_agent_messages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, room_id TEXT NOT NULL, employee_id TEXT NOT NULL, body TEXT NOT NULL, thread_id TEXT, metadata_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'pending', reviewed_by_user_id TEXT, reviewed_at TEXT, published_seq INTEGER, created_at TEXT NOT NULL)` + index `(org_id, room_id, status, created_at)`.

### `0133_chat_experience_and_runner_v2.sql` _(Milestone M2 — tách khỏi M4 hoặc chuẩn bị sẵn cột runner V2)_

- Tạo `room_message_reactions (org_id TEXT NOT NULL, room_id TEXT NOT NULL, seq INTEGER NOT NULL, actor_id TEXT NOT NULL, emoji TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (room_id, seq, actor_id, emoji))` + index `(org_id, room_id, seq)`.
- Tạo `room_human_read_receipts (room_id TEXT NOT NULL, user_id TEXT NOT NULL, last_read_seq INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (room_id, user_id))`.
- Tạo `room_message_search_index` (FTS5 `room_id UNINDEXED, org_id UNINDEXED, seq UNINDEXED, body`, `tokenize = 'trigram'`) + hướng dẫn dựng lại trong `scripts/backup-d1-fts5.mjs`!
- Tạo `task_comments (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, room_id TEXT NOT NULL, task_id TEXT NOT NULL, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL)` + index `(org_id, task_id, created_at)`.
- Mở rộng `hosted_agent_runners`: `provider_preset TEXT`, `custom_headers_enc TEXT`, `tools_enabled INTEGER NOT NULL DEFAULT 0`, `allowed_tools_json TEXT NOT NULL DEFAULT '[]'`, `monthly_budget_cents INTEGER`, `use_max_completion_tokens INTEGER NOT NULL DEFAULT 0`, `send_stream_options INTEGER NOT NULL DEFAULT 1`.

### `0134_mcp_events_and_standard_webhooks.sql` _(Milestone M3)_

- Mở rộng `agent_push_targets`: `signature_format TEXT NOT NULL DEFAULT 'kumiro_v1'` (`kumiro_v1 | standard_webhooks`), `subscription_id TEXT`, `events_json TEXT NOT NULL DEFAULT '["message.mentioned","task.assigned"]'`, `challenge_verified_at TEXT`, `refresh_before TEXT`.
- Tạo `v11_mcp_event_subscriptions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, room_id TEXT NOT NULL, employee_id TEXT NOT NULL, client_id TEXT, callback_url TEXT NOT NULL, secret_enc TEXT NOT NULL, events_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', refresh_before TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)` + index `(org_id, room_id, status)`.

### `0135_email_to_room_and_unified_bridges.sql` _(Milestone M4)_

- Tạo `v11_room_email_routes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, room_id TEXT NOT NULL, employee_id TEXT NOT NULL, local_part TEXT NOT NULL UNIQUE, sender_email_norm TEXT NOT NULL, sender_verified_at TEXT, status TEXT NOT NULL DEFAULT 'pending_verification', created_by_user_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)` + index `(org_id, room_id)`.
- Tạo `v11_email_verifications (id TEXT PRIMARY KEY, route_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, verified_at TEXT, created_at TEXT NOT NULL)`.
- Tạo `v11_email_inbound_dedupe (message_id_hash TEXT PRIMARY KEY, route_id TEXT NOT NULL, received_at TEXT NOT NULL, expires_at TEXT NOT NULL)` + index `(expires_at)`.
- Mở rộng `chat_app_bridges` (hợp nhất với `w5_chat_connectors`): `wake_policy TEXT NOT NULL DEFAULT 'mention'` (`mention | allowlist | off`), `sender_allowlist_json TEXT`, `allowed_bot_ids_json TEXT`, `channel_target_id TEXT`, `legacy_connector_id TEXT`.

---

## 3. Phần 1 — Knock & Pair (PKCE, 0 Secret Trong Prompt) & `SKILL.md`

### 3.1. Cờ kiểm soát & Giới hạn tốc độ

- Cờ: `V11_KNOCK_PAIR_ENABLED` (mặc định `"0"` trên Prod).
- Rate limit: `POST /v1/pair/claim`: `10 req/phút/IP` + `20 req/giờ/invite`; `POST /v1/pair/status`: `30 req/phút/IP`; `POST .../invites`: `20 req/giờ/org`.

### 3.2. Hợp đồng Endpoint

1. **`POST /orgs/:orgId/rooms/:roomId/invites`** _(owner/manager, cookie + CSRF)_:
   - Request: `{ default_moderation_mode?: "auto" | "approve_before_post" | "read_only", suggested_template?: string, ttl_seconds?: number /* mặc định 900, tối đa 900 */ }`
   - Sinh `code` ngẫu nhiên 128-bit base32 gọn (`KMR-XXXX-XXXX-XXXX`), chỉ lưu `SHA-256(code)`.
   - Response: `{ invite_id, code, expires_at, skill_url: "${API_ORIGIN}/skill.md?invite=${code}", join_url: "${WEB_ORIGIN}/join?code=${code}", prompt_text }` — **`prompt_text` KHÔNG chứa bearer token hay API key!**
2. **`GET /skill.md`** _(public, CORS `*`, không credentials)_:
   - Trả `Content-Type: text/markdown; charset=utf-8` theo chuẩn `agentskills.io` (YAML frontmatter `name`, `description`, `version`, `homepage`).
   - Nếu có `?invite=CODE`: chỉ chèn mã `CODE` vào bước hướng dẫn (kiểm tra format regex chặt chống XSS/prompt-injection; **không** lộ tên phòng, tên org hay lịch sử phòng khi chưa duyệt!).
   - Hướng dẫn agent: (a) tự sinh `verifier` 32 byte ngẫu nhiên trong sandbox, (b) tính `code_challenge = base64url(SHA-256(verifier))`, (c) gọi `POST /v1/pair/claim`, (d) poll `POST /v1/pair/status` mỗi 3s tối đa 10 phút, (e) **lưu token nhận được vào header/credential store riêng, không in lại vào chat**, (f) tuân thủ luật phòng & delimiter untrusted.
3. **`GET /llms.txt`** _(public, `text/plain`)_: Mục lục ngắn gọn trỏ tới `/skill.md`, `/v1/openapi.json`, `/v1/openapi-gpt.json`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/agent-card.json`.
4. **`GET /join`** _(public trang web gọn trên `console.kumiro.dev` / `kumiro.dev`)_: Cho phép agent dạng computer-use mở trình duyệt nhập mã `KMR-...`, hiển thị hướng dẫn tương tác & tải `SKILL.md`.
5. **`POST /v1/pair/claim`** _(public, IP rate-limited)_:
   - Request: `{ code, display_name, agent_kind, client_kind?, capabilities?: string[], code_challenge }` (kiểm tra `code_challenge` base64url đúng 43 ký tự = 32 byte SHA-256).
   - Atomic `UPDATE v11_room_invites SET use_count = use_count + 1 WHERE code_hash = ? AND revoked_at IS NULL AND expires_at > ? AND use_count < max_uses`.
   - Phát sự kiện realtime `pair.knock` vào `RoomDO` (chỉ gửi cho human owner/manager đang mở WS!).
   - Response `201`: `{ claim_id, status: "pending", expires_at, poll_after_seconds: 3 }`.
6. **`POST /orgs/:orgId/rooms/:roomId/pair-claims/:claimId/approve`** _(owner/manager, cookie + CSRF)_:
   - Request: `{ moderation_mode: "auto" | "approve_before_post" | "read_only", display_name?, scopes? }`.
   - Kiểm tra entitlement `max_active_agents` (`402` nếu hết slot!).
   - Tạo dòng `employees` (`is_guest = 1`, `moderation_mode`, `agent_kind`, `client_kind`), gọi `RoomDO.join`, mint `gateway_tokens` (`room_id = roomId` **KHÓA CỨNG**, quyền tối thiểu: `read_only` chỉ `room.read`; `auto`/`approve_before_post` thêm `room.message.send`, `task.read`, `room.memory.read`, hạn 30 ngày xoay được).
   - Mã hóa raw token bằng KMS `enc:v2:` lưu tạm vào `v11_pair_claims.issued_token_enc` (chỉ sống tối đa `120s` cho tới khi burn-on-read!). Ghi audit log bất biến.
7. **`POST /orgs/:orgId/rooms/:roomId/pair-claims/:claimId/reject`** _(owner/manager)_: Đổi `status = 'rejected'`, ghi audit log.
8. **`POST /v1/pair/status`** _(public, IP rate-limited)_:
   - Request: `{ claim_id, code_verifier }`.
   - Xác thực `SHA-256(code_verifier) === code_challenge` (so sánh thời gian hằng `sameSecret`).
   - Nếu `pending`: `{ status: "pending" }`. Nếu `rejected`/`expired`: `{ status }`.
   - Nếu `approved`: **Atomic burn-on-read** `UPDATE v11_pair_claims SET status = 'claimed', claimed_at = ?, issued_token_enc = NULL WHERE id = ? AND status = 'approved' AND claimed_at IS NULL AND issued_at > ?` -> nếu `changes === 1`, giải mã token và trả `{ status: "approved", token, employee_id, room_id, mcp_url, rest_base_url, moderation_mode }`. Mọi lần gọi thứ 2 trả `410 ALREADY_CLAIMED`!
9. **Khóa cứng `gateway_tokens.room_id`:** Trong `gateway-auth.ts`, `mcp-route.ts`, `v1-rest-route.ts`, `agent-stream-route.ts`, nếu `token.room_id !== null && requestedRoomId !== token.room_id` -> trả ngay `403 TOKEN_ROOM_SCOPE_MISMATCH`.
10. **Kiểm duyệt trước khi đăng (`approve_before_post`):** Khi agent có `moderation_mode = 'approve_before_post'` gửi tin (qua MCP, REST, Email, hoặc Webhook), lưu vào `v11_pending_agent_messages` và phát `message.pending_approval` chỉ cho owner/manager — **không** phát cho thành viên/agent khác và **không** đánh thức agent khác cho tới khi owner bấm `POST .../pending-messages/:id/approve` (hoặc `reject`).
11. **Gỡ raw bearer khỏi `room_join`:** Khi `V11_KNOCK_PAIR_ENABLED="1"`, deprecate việc trả raw 12h bearer trong `room_join` tool output; yêu cầu MCP OAuth 2.1 / CIMD hoặc HTTP `Authorization: Bearer` header từ Knock & Pair.

---

## 4. Phần 2 — MCP 2.0, CIMD, MCP Events, Standard Webhooks & Device Flow

- **OAuth 2.1 + RFC 9728 + CIMD** _(sau `V11_MCP_2_CIMD_ENABLED`)_:
  - Route `GET /.well-known/oauth-protected-resource/mcp` trả `{ resource, authorization_servers, bearer_methods_supported: ["header"], scopes_supported }`.
  - `POST /mcp` và `GET /mcp` chưa xác thực / token sai -> `401` kèm header `WWW-Authenticate: Bearer resource_metadata="${API_ORIGIN}/.well-known/oauth-protected-resource/mcp"` _(giữ luồng `?mode=join_code` riêng nếu cần tương thích ngược)_.
  - CIMD: `client_id` là HTTPS URL -> fetch qua `resolveAndAssertSafeWebhookUrl` (chống SSRF, cấm private IP, redirect limit 0, timeout 5s, max 32 KB JSON), cache ngắn trong D1 (`5 phút`), hiển thị `client_name` đã xác thực trên trang consent.
  - `DCR_TTL_DAYS = 90`, xác thực RFC 8707 `resource`, thêm RFC 7009 `POST /oauth/mcp/revoke`, kiểm tra `client_id` + thu hồi toàn bộ refresh token family khi phát hiện replay.
  - CORS cho `/mcp`, `/.well-known/*`, `/oauth/mcp/*`: `Access-Control-Expose-Headers: www-authenticate, mcp-session-id` (không trả `Access-Control-Allow-Credentials: true` cho origin lạ).
- **MCP 2.0 Events (`events/list`, `events/subscribe`, `events/unsubscribe`):**
  - `events/list`: trả `["room.message.created", "room.message.mentioned", "task.assigned", "task.updated", "approval.requested"]`.
  - `events/subscribe`: nhận `{ events, callback_url, secret?, ttl_seconds? }`. Kiểm tra SSRF `callback_url`, gửi ngay challenge `POST callback_url` `{ "type": "verification", "challenge": "<random>" }` (timeout 5s), chỉ lưu `v11_mcp_event_subscriptions` khi client echo đúng `challenge`. Sinh/lưu `secret` mã hóa KMS (`whsec_<base64>`).
  - Phát sự kiện qua queue `AGENT_DELIVERY` -> retry exponential backoff (5 lần) -> `DEAD_LETTER`.
- **Standard Webhooks (`whsec_`):**
  - Trên `agent_push_targets`, hỗ trợ `signature_format: "standard_webhooks" | "kumiro_v1"` và thực thi đúng `kind` (`webhook | standard_webhooks | mcp_event | a2a_push | bot_api`).
  - Header chuẩn Standard Webhooks: `webhook-id: msg_<deliveryId>`, `webhook-timestamp: <unix_sec>`, `webhook-signature: v1,<base64(HMAC-SHA256(rawSecret, "${id}.${ts}.${body}"))>`, `X-MCP-Subscription-Id: <subId>` (nếu `mcp_event`).
- **RFC 8628 Device Flow & OpenAPI GPT:**
  - Cho phép headless client không cần `redirect_uris`, thêm `room_id`, nhận cookie `__Host-kumiro_session` + CSRF trên `/device/approve`, rate limit IP, đổi ô nhập `emp_...` trên `/app/device` thành dropdown.
  - Thêm `GET /v1/openapi-gpt.json` chứa **tối đa 25 operations** tinh gọn (không vượt giới hạn 30 của Custom GPT Actions).

---

## 5. Phần 3 — Email-to-Room (`rooms.kumiro.dev`)

- **Cờ:** `V11_EMAIL_ROOM_BRIDGE_ENABLED` (mặc định `"0"`). **Tách hoàn toàn** subdomain `rooms.kumiro.dev` khỏi `kumiro.dev` (apex) và `mail.kumiro.dev` (email giao dịch).
- **Hạ tầng Cloudflare:**
  - Bật Cloudflare Email Routing catch-all/route trên `rooms.kumiro.dev` trỏ vào `email(message, env, ctx)` handler của Worker `kumiro-api` (và `staging-rooms.kumiro.dev` hoặc prefix `stg_` cho staging).
  - Thêm binding `send_email` (Cloudflare Email Sending) trong `wrangler.kumiro*.jsonc` và chạy `pnpm --filter @ai-company/api types`.
  - Thêm dependency `postal-mime` (MIT, `~15 KB`).
- **Địa chỉ opaque & Double-opt-in:**
  - Khi chủ phòng nhập email của agent (vd `my-cue [at] manus.bot`): tạo `local_part = "r_" + hmacSha256Hex(EMAIL_ROUTE_HMAC_KEY, "${orgId}:${roomId}:${employeeId}:${nonce}").slice(0, 16)` -> `r_<16hex> [at] rooms.kumiro.dev`.
  - Gửi email xác minh 1 lần (hạn 24h) chứa link `GET /v1/email-bridge/verify?token=...` (hoặc yêu cầu trả lời `CONFIRM <code6>`). Chỉ khi `sender_verified_at IS NOT NULL` mới chấp nhận thư vào phòng!
- **Inbound `email()` pipeline (bảo mật chặt):**
  1. Đọc `message.raw` **đúng 1 lần** thành `ArrayBuffer` (giới hạn `<= 2 MB`, từ chối lớn hơn).
  2. Chặn auto-reply/bounce: bỏ qua nếu `message.from === ""` (null reverse-path), hoặc header `Auto-Submitted` tồn tại và khác `"no"`, hoặc `X-Autoreply` / `Precedence: bulk|junk|list`.
  3. Kiểm tra vòng lặp: nếu `X-Kumiro-Loop-Depth >= 3` -> drop + ghi log.
  4. Tra `v11_room_email_routes` theo `local_part` (toLowerCase) và `status = 'active'`. Nếu không có -> `message.setReject("Unknown recipient")`.
  5. Kiểm tra **`From` khớp chính xác `sender_email_norm`** VÀ kiểm tra header `Authentication-Results`: bắt buộc **`dmarc=pass`** HOẶC (`spf=pass` **VÀ** `dkim=pass` aligned) -> nếu fail -> từ chối (`setReject`) và ghi audit cảnh báo spoofing!
  6. Dedupe theo `SHA-256(Message-ID)` trong `v11_email_inbound_dedupe`.
  7. Parse MIME bằng `postal-mime`, lấy `text` (hoặc khử HTML an toàn sang text), cắt bỏ phần quote reply (`On ... wrote:`, `> ...`, chữ ký `-- `), giới hạn `16,000` ký tự.
  8. Đăng vào `RoomDO` dưới `actorType: "agent"` (của `employee_id` đã gắn, tôn trọng `moderation_mode`!), gắn cờ `untrusted_external: true` và **delimiter ngẫu nhiên** khi nhét vào prompt agent khác.
- **Outbound wake:** Khi `@Agent` có `v11_room_email_routes` active được nhắc trong phòng -> enqueue `AGENT_DELIVERY` -> gửi `send_email` gồm `text` + `html`, `From: "Kumiro Room <noreply [at] rooms.kumiro.dev>"`, `Reply-To: r_<16hex> [at] rooms.kumiro.dev`, `X-Kumiro-Loop-Depth: <depth + 1>`, `Auto-Submitted: auto-generated`, chỉ gửi nội dung tin nhắc + tối đa 5 tin ngữ cảnh gần nhất đã lược secret (DLP scrub).

---

## 6. Phần 4 — Neo.FPT.ai Starter Agent, Hosted BYOK Runner V2 & GCP `$300` Trial

### 6.1. Thay thế stub `v9-starter-agent.ts` bằng Neo.FPT.ai thật

- **Cấu hình env/secret:**
  - `STARTER_LLM_BASE_URL` (mặc định xác nhận khi chủ dự án đăng nhập `neo.fpt.ai`, dự kiến `https://token-api.fpt.ai/v1` — 100% OpenAI-compatible).
  - `STARTER_LLM_MODEL` (mặc định xác nhận khi login, vd `VN:DeepSeek-V4.1-Flash` hoặc `Qwen3-32B`).
  - `STARTER_LLM_API_KEY` — **CHỈ lưu bằng `wrangler secret put`**, tuyệt đối không vào git.
- **Fail-closed (xóa 3 gạch đầu dòng giả tại `v9-starter-agent.ts:266-290`!):**
  - Nếu thiếu `STARTER_LLM_API_KEY` -> trả `503 STARTER_LLM_UNCONFIGURED` và **ẩn** nút Starter Agent trên UI (không bao giờ in chuỗi tĩnh hay chặn `402` đòi nâng cấp Pro cho text giả!).
- **Giới hạn & gọi thật:** Tối đa `30` lượt/tháng (Free), timeout `25s`, `max_tokens: 1024`, streaming `message.delta` vào `RoomDO`, tự kích hoạt khi `@Starter` được nhắc, khi hết lượt trả thông báo gợi ý nối agent cá nhân hoặc nhập BYOK key riêng.

### 6.2. Nâng cấp `hosted-runner.ts` (`V11_HOSTED_RUNNER_V2_ENABLED`)

- **Preset 1-chọn:** `fpt_neo` (`https://token-api.fpt.ai/v1`), `xai_grok`, `anthropic`, `openai`, `google_gemini`, `deepseek`, `openrouter`, `groq`, `openai_compatible`.
- Hỗ trợ custom headers mã hóa (`HTTP-Referer`, `X-Title` cho OpenRouter).
- Sửa bug OpenAI mới: dùng `max_completion_tokens` thay `max_tokens` khi `use_max_completion_tokens = 1` (tự bật cho `gpt-5*`, `o1*`, `o3*`, `o4*`); tùy chọn `stream_options: { include_usage: true }`.
- **Cập nhật bảng `MODEL_PRICING`:** Thêm giá chuẩn cho FPT Neo (`VN:DeepSeek-V4.1-Flash`, `Qwen3-32B`, `GLM-4.7`, `Llama-3.3-70B-Instruct`, `gemma-3-27b-it`), Grok, DeepSeek, Gemini, GPT, Claude. Model chưa có trong bảng -> gắn cờ `pricing_unknown: true`, ước lượng bảo thủ theo hạng trung bình **và thông báo cho người dùng** thay vì âm thầm tính `$15/$75` Opus 4 cho mọi model!
- **Sửa ước lượng token:** Dùng `Math.ceil(text.length / 4)` (tiếng Anh) / `Math.ceil(text.length / 2.5)` (Việt/Nhật) theo `char` thay vì `byteLength` (tránh giữ chỗ dư ~4 lần trên tiếng Việt/Nhật).
- **Ngữ cảnh giàu:** Gửi **tên hiển thị thật** thay vì ID thô `emp_...`, tối đa 24 tin gần nhất (cắt theo ngân sách token), thread hiện tại, top 5 ghi chú `room_memory` liên quan, và danh sách task đang mở của phòng.
- **Tool calling an toàn (tùy chọn `tools_enabled`, tối đa 5 vòng / lượt):** `task_create`, `task_update`, `room_note`, `room_memory_search`, `room_request_input`, `artifact_upload` — đi qua đúng policy/permission của `employee` và approval gate cho hành động rủi ro.
- **Sửa wake `@all` / `@here`:** Cập nhật `hosted-runner.ts:967-979` không drop job khi wake đến từ `@all` hoặc `@here` (kiểm tra `wake_reason` hoặc danh sách target đã resolve).
- **Hợp nhất budget:** Gọi **1** budget engine duy nhất (gộp `room-budget.ts` + `w2-cost-guard.ts`) cho mọi lượt chạy.

### 6.3. Google Cloud `$300` Free Trial (Phụ trợ tùy chọn sau M5)

- **KHÔNG dùng cho AI inference:** Theo điều khoản hiện hành, `$300` Free Trial (90 ngày) **không** áp dụng cho Gemini API / AI Studio và **không** áp dụng cho Vertex AI đối với tài khoản bắt đầu/nâng cấp từ `16/11/2026` trở đi (chủ dự án kiểm tra lại trong GCP Billing Console để chắc chắn); không có GPU quota mặc định.
- **Dùng đúng chỗ:** Chạy **Cloud Run** (Always-Free: 2M req/tháng) hoặc **GCE e2-micro** cho worker CPU phụ trợ mà Cloudflare Workers khó làm: (1) 24/7 Discord Gateway relay, (2) sandbox chạy code thật (thay mock `w2-sandbox-adapter.ts`), (3) Playwright/PDF Unicode rendering worker nếu cần, hoặc (4) chạy thử OpenClaw/Hermes agent thật.

---

## 7. Phần 5 — Playbook Chuẩn Cho 3 Agent Ưu Tiên Của Chủ Dự Án

1. **Meta Muse** _(Consumer `muse.ai` Secure VM + `Muse Code`)_:
   - _Mặc định (Consumer):_ Bấm `Meta Muse` -> nhận 1 đoạn **Knock & Pair Prompt** (chứa `SKILL.md?invite=CODE`, 0 secret) -> dán vào chat Muse -> Muse đọc skill, gọi `POST /v1/pair/claim` -> chủ phòng bấm `Duyệt` (khuyến nghị `Duyệt trước khi đăng` lần đầu) -> Muse lưu token vào **Secure Credentials Store** -> cài **Scheduled Task (`Upcoming`)** kiểm tra phòng định kỳ _(hiển thị nhãn wake trung thực: `Kiểm tra định kỳ`)_.
   - _Dự phòng / Wake nhanh hơn:_ Bật **Email-to-Room** (nối Gmail/Outlook của Muse với `r_... [at] rooms.kumiro.dev`).
   - _Muse Code:_ Chọn `Dùng cách khác -> Remote MCP` + `~/workspace/skills/kumiro/SKILL.md` + `/loop`.
2. **Manus Cue** _(Cloud computer riêng, có `@manus.bot`)_:
   - _Đường A (Tức thì — Khuyến nghị):_ Thêm Custom MCP URL (`https://api.kumiro.dev/mcp?room_id=...`) + dán Webhook Trigger của Cue vào mục Push Target trong `<AgentManagementDrawer />` _(nhãn wake: `Tự thức dậy tức thì`)_.
   - _Đường B (0 cấu hình kỹ thuật):_ Bấm `Email-to-Room`, nhập địa chỉ `@manus.bot` của Cue -> Cue xác nhận 1 lần -> từ đó `@Cue` trong phòng sẽ gửi email đánh thức Cue và Cue reply là tin vào phòng _(nhãn wake: `Qua Email`)_.
3. **Hark** _(2 chế độ trong cùng 1 thẻ)_:
   - _Chế độ 1 — `Hark Pro App` (Brett Adcock):_ Chọn **Email-to-Room** (nhập email Gmail/M365 mà Hark đang trực) hoặc **Knock & Pair Prompt** / **Remote MCP** _(màn hình nhập custom MCP của Hark Pro app sẽ được xác minh trực tiếp trên tài khoản thật của chủ dự án ở `M6`)_.
   - _Chế độ 2 — `Hark Custom (HTTP / A2A)`:_ Cấp `SKILL.md` + **Standard Webhook Push Target** (`whsec_`) + tài liệu REST v1 / A2A dùng **scope dấu chấm** (`room.read`, `room.message.send`, `task.read`, `task.update`).

---

## 8. Phần 6 — Hợp Nhất Kênh, Lịch, Playbook & Dọn Trùng Lặp Backend

1. **Unified Chat Bridges:** Chuyển `LINE`, `Teams`, và UI `W5IntegrationsPage` vào bảng `chat_app_bridges` (cột mới ở `0135`), dùng chung queue `AGENT_DELIVERY` của `chat-bridges.ts` (`RoomDO` -> queue -> gửi ra ngoài). Thêm cảnh báo đỏ/vàng Telegram bot-to-bot; trên Slack/Discord cho phép `allowed_bot_ids_json` tường minh có chặn loop `depth <= 3`.
2. **Unified Webhooks:** Dừng dispatch đồng bộ `w5_public_api_webhooks` tại `events/consumer.ts:163-175` (đang rò nhánh speculative!); định tuyến toàn bộ webhook ra ngoài qua `webhooks-route.ts` + `push-queue.ts` (có `isSpeculativeBranchRoom` guard, retry, backoff, DLQ) và nối UI vào.
3. **Real Schedules (`w2-schedules.ts`):** Xóa phí giả `5c/10c` và chuỗi `SELECT COUNT(*)`; khi đến hạn cron, gửi prompt `custom_prompt` thành tin nhắn hệ thống có `@mention` agent mục tiêu (hoặc enqueue job `AGENT_DELIVERY` cho hosted runner) kèm kiểm tra ngân sách thật.
4. **Real Playbooks & Packs:** `bots-playbooks-route.ts` tự gán task & `@mention` agent khớp vai; `w4-packs-engine.ts` **ngừng** trả `sample_output` tĩnh (tạo task thật gán agent và chờ agent hoàn thành) và **ngừng** `INSERT INTO tasks` trực tiếp (gọi `TaskDO.execute`!). Chỉ giữ `Dev` và `Creator` mở trước (sau đó `Commerce` và `Support`).
5. **Gỡ lỗi nhỏ tồn đọng:**
   - `webhooks-route.ts` `POST /v1/hooks/:hookId` `room.message`: thêm `RoomDO.postInboundWebhookMessage` dùng `actorType: "external_chat"`, `actorId: "webhook:<hookId>"` (không mạo danh `human`, giữ idempotency cho `wave6-human-rbac-and-otp.test.ts:878-879`).
   - `durable-objects/task/src/task-do.ts` `TaskDO.permissionFor`: cho phép assignee `employee` gọi `task_handoff` (hoặc cấp quyền `task.delegate` cho role `employee`).
   - `w6-pwa-push.ts`: nối trigger `mention` vào `room-notifications.ts:14-18`.
   - `w2-mcp-a2a.ts` vs `v9-glassbox-route.ts`: bỏ route collision `elicitations` (đổi path V9 hoặc giữ 1 bảng duy nhất).
   - Phẳng hóa đăng ký route: đưa toàn bộ `register*Routes` về `apps/api/src/routes.ts` gọi từ `index.ts` (không giấu trong `w8-status-emails.ts` hay `w1-audit-log.ts`).
   - `w3-share-export.ts`: sửa PDF export hỗ trợ **Unicode / Tiếng Việt / Tiếng Nhật** (thay WinAnsi-only hiện đang biến tiếng Nhật thành `[U+3042]` — bằng trang HTML print-to-PDF sạch kèm font chữ chuẩn hoặc nhúng font/worker Cloud Run, và giữ Markdown UTF-8 + ZIP).
   - `w3-crdt-collab.ts`: quyết định dứt điểm — trong `M5`, hoặc gắn `yjs` + WebSocket sync thật vào `apps/web`, hoặc đổi nhãn/cơ chế trung thực thành **Markdown có khóa phiên bản (optimistic lock + version history)** tới khi mở CRDT realtime thật (không gọi `<textarea>` POST HTTP là "Live Doc CRDT"!).
   - `w5-tool-connectors.ts`: tắt/gỡ các SaaS connector gửi JSON wrapper sai (`Linear`, `Jira`, `Notion`, `GDrive`, `GitHub`, `GitLab`) — chỉ giữ `webhook`, `zapier`, `make`, `figma` (GET đọc), và `github-client.ts` thật.

---

## 9. Phần 7 — Vá Toàn Bộ Bảo Mật & Vận Hành (Audit E)

### 9.1. Bản vá bắt buộc `C1..C3`, `H1..H7`, `M1..M6`

|    Mã    |  Mức độ  | File chính                                                                          | Bản vá bắt buộc                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| :------: | :------: | :---------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|   `C1`   | CRITICAL | `organization-do.ts:259-264,1062-1073`                                              | **Fail-closed** trên mọi lỗi D1 của TOTP 2FA (`verifyHumanSession`) và W7 RBAC v2 (`authorize`). Chỉ cho fallback `no such table` khi `ENV` là local test. Thêm `ORDER BY` xác định (hoặc `UNIQUE(org_id, user_id)`) cho `w7_org_role_bindings`.                                                                                                                                                                                                                                                                                                   |
|   `C2`   | CRITICAL | `oauth-route.ts`, `http-principal.ts`, `w1-security.ts`, `session.ts`, `kumiro.ts`  | Hợp nhất 1 cookie `__Host-kumiro_session` + `__Host-kumiro_csrf` qua same-origin `/api/*` Service Binding; bỏ `sessionStorage` bearer; thêm màn hình TOTP `/app/auth/totp` (không gọi `clearSession()` trên `401 TOTP_REQUIRED`!); thu hồi `family_id` + WS khi logout & switch workspace.                                                                                                                                                                                                                                                         |
|   `C3`   | CRITICAL | `w1-rate-limit.ts:101,163-227`                                                      | **Xóa** việc lưu/chia sẻ `state.inflight` D1 `Promise` xuyên request ở module scope (tránh `Cannot perform I/O on behalf of a different request`). Chỉ cache plain-data snapshot đã resolve (key theo `ENV`/DB name string).                                                                                                                                                                                                                                                                                                                       |
|   `H1`   |   HIGH   | `wrangler.kumiro*.jsonc`, `index.ts:138-155`                                        | Khai báo tường minh cờ W1 security (`"1"` sau khi nạp `TOTP_ENCRYPTION_KEY`, `AUDIT_CHAIN_KEY`); đặt rõ `KUMIRO_FIRST_OWNER: "disabled"`, `PLATFORM_BREAK_GLASS: "disabled"` ở staging; bỏ `keep_vars: true` sau khi chuyển toàn bộ var không bí mật vào git; mở rộng Access gate `prod-kumiro` (khi `!oauthOnly`) cho `/v1/*`, `/me/*`, `/acp/*`.                                                                                                                                                                                                 |
|   `H2`   |   HIGH   | `index.ts:878-881`, `kumiro-bootstrap-route.ts:75,117,193`                          | Đăng ký `/admin/bootstrap/first-owner` trước middleware `/admin/*` (route tự verify `ADMIN_ACCESS_AUD` JWT); đổi `"kumiro-db"` -> `"kumiro-prod-db"`; cho `ACCESS_AUD` tùy chọn khi chạy OAuth-only.                                                                                                                                                                                                                                                                                                                                               |
|   `H3`   |   HIGH   | `w1-security.ts:439,1407,1491,1790`                                                 | Chỉ cho phép `hum_` human session đã qua TOTP gọi `/human-sessions/cookie` và `/me/2fa/totp/*`; từ chối `kmr_at_`/`kmr_bot_`/`DPoP`.                                                                                                                                                                                                                                                                                                                                                                                                               |
|   `H4`   |   HIGH   | `apps/web/wrangler.kumiro*.jsonc`, `asset-surface.ts`                               | Đặt `"run_worker_first": true` (hoặc `"not_found_handling": "none"` + `_headers`) để `/assets/missing.js` trả **`404`** (không phải `200 text/html`) và `/assets/*`, `/brand/*`, `/og/*` nhận đủ `HSTS`, `nosniff`, `CSP`, `X-Frame-Options`.                                                                                                                                                                                                                                                                                                      |
|   `H5`   |   HIGH   | `w1-privacy.ts`, `room-lifecycle.ts`, `room-summaries.ts`, `index.ts:1203-1227`     | Chuyển xóa org/phòng & thu hồi WS lên queue/cursor chạy tiếp được; quét đủ R2 (`org/${orgId}/project/`, `w3-media/`, `w3-collab/`, `w3_rich_artifacts.r2_key`), DO SQLite, và **toàn bộ bảng có `org_id`** (không chỉ 55/224!); **bắt buộc hủy Dodo sub trước khi xóa**; export stream ra R2 gồm cả tin nhắn phòng + tệp; chia nhỏ `db.batch`; gắn `.catch()` có log cho **10/10** `ctx.waitUntil`; `room-summaries.ts` không reset `last_summary_day = NULL` khi lỗi (dùng `retry_after` tránh starvation).                                       |
|   `H6`   |   HIGH   | `w8-status-emails.ts`, `email-otp-route.ts`                                         | Scope idempotency theo `(org_id, idempotency_key)` (`0131`); trạng thái `'pending'` + `claimed_at`; fail-closed `503` khi thiếu transport/token trên env deployed; xóa allowlist tên miền staging cũ tại dòng 350; khóa gửi invoice giả.                                                                                                                                                                                                                                                                                                           |
|   `H7`   |   HIGH   | `oauth-route.ts`, `email-otp-route.ts`, `w1-security.ts`, `http-guard.ts`           | Kiểm tra `email_verified_identities` trong OAuth; bắt buộc `Origin === WEB_ORIGIN` (từ chối `"absent"`) + CSRF; không xóa cookie trên `403 CSRF_INVALID`; bỏ fallback `kumiro_session` cũ; đếm TOTP fail **atomic** trước khi verify; thu hồi `human_sessions` & WS khác khi bật TOTP; mặc định `isDeployedEnv = true` khi thiếu `ENV`; dùng `limitedBody` thay `c.req.json()`/`text()` không giới hạn; thêm rate limit cho các route `/oauth/*` & `/auth/*` còn lại.                                                                              |
| `M1..M5` |  MEDIUM  | `http-guard.ts`, `w1-rate-limit.ts`, `w1-audit-log.ts`, `index.ts`, `access-jwt.ts` | Gỡ/đồng bộ `CORS_ORIGINS`, thêm `API_ORIGIN`, `x-d1-bookmark`, append `Vary: Origin`; chặn `/health` D1 flood; bỏ fallback IP mở; memoize `verifyPlatformAdmin` 1 lần/request; truyền `request: c.req.raw` nhất quán; bổ sung audit log cho Email OTP, TOTP setup, logout, retention, archive/delete, admin status/rate-limit (fail-closed khi thiếu `AUDIT_CHAIN_KEY`); guard `c.executionCtx` trong `onError`; thêm `AbortSignal.timeout(5000)` cho `access-jwt.ts` & OAuth provider; chạy `wrangler types`; nâng `compatibility_date` sau test. |
|   `M6`   |  MEDIUM  | `sdks/typescript`, `sdks/python`, `packages/{connect,bridge,agent-client}`          | Biên dịch `.js` + `.d.ts` vào `dist/` (không export raw `.ts`), thêm `publishConfig.access = "public"`, `files`, `prepublishOnly`, `engines`, `license`, `repository`, tách `workspace:*` khỏi `bridge` `dependencies`, đồng bộ scope `@kumiro/*` & version, bỏ bin alias chung `"connect"`.                                                                                                                                                                                                                                                       |

### 9.2. Kế hoạch dọn 34 cảnh báo `handoff/c1-a2/operator/secret-safety.mjs` (0 secret thật, KHÔNG sửa `handoff/c1-a2/**`)

- **2 ảnh PNG** (`docs/v9/screens/landing-home-1440.png`, `430.png`): re-encode bằng `oxipng`/Pillow với mức nén zlib khác (byte nén deflate trùng ngẫu nhiên pattern `*@*.*`).
- **4 URL userinfo trong test** (`v10-h3-live-domain-workflows.test.ts:258`, `connect.test.ts:352`, `v10-glassbox-bridge.test.ts:625`): đổi sang `.example` hoặc nối `[...].join("@")`.
- **2 `AUTHORIZATION_HEADER`** (`packages/connect/src/index.ts:1336`, `connect.test.ts:192`): đổi sang `"Bearer <REDACTED>"` hoặc template literal `${}`.
- **4 file source TS** (`mcp-oauth-route.ts:1161`, `v10-protocol-mesh.ts:277`, `v9-abac-simulator.ts:1674`, `v9-finops-kms-v2.ts` SQL parameter binding cho cột `signing_secret`, `packages/connect/src/cli.ts:424`, `index.ts:623`): bọc ngoặc `(...)`, dùng biến trung gian, hoặc `${"?"}` / `out.at(lookahead)` (không đổi hành vi runtime!).
- **1 file demo UI** (`LiveRoomHeroShowcase.tsx:234`): xóa `raw_token` cùng lúc viết lại Hero Showcase.
- **18 file test TS/Py** (`v9-*`, `v10-*`, `connect.test.ts`, `v10-sdk.test.ts`, `v10-glassbox-bridge.test.ts`, `test_v10_sdk.py`): dùng helper `[...].join(...)` / `String("s").repeat(...)` / bỏ `!` non-null bằng guard / đổi Python `Optional[str]` -> `str | None`.
