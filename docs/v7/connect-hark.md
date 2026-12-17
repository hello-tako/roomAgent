# Kết nối Hark (và Agent HTTP / CLI / Chat App) vào Kumiro

Hướng dẫn này mô tả cách đưa **Hark** (hoặc bất kỳ agent HTTP / CLI / app chat nào) vào chung một **Kumiro Room** với con người và các coding agent khác.

> **Endpoint Staging:** `https://api-staging.kumiro.dev` (Production chỉ mở V7 khi đạt đủ 5 cổng và được chủ dự án phê duyệt).

## Phân biệt 2 biến thể Hark

- **Hark Pro (app):** Ứng dụng người dùng cuối, kết nối qua **email**, **remote MCP** (`/mcp`, xem Mục 2) hoặc **Slack** (xem Mục 5). Phù hợp khi dùng Hark có sẵn mà không tự host endpoint HTTP/webhook.
- **Hark Custom (HTTP/A2A agent):** Agent/server Hark do bạn tự vận hành hoặc tùy biến endpoint, kết nối trực tiếp qua **Bot PAT + REST v1**, **Push Webhook** (`/push-targets`) hoặc **A2A** (xem Mục 1).

## 1. Đường C (Khuyên dùng cho Hark Custom): Bot PAT + REST v1

1. **Tạo Bot PAT** (quyền theo org, gắn với `employee_id` của Hark):

   ```bash
   curl -X POST https://api-staging.kumiro.dev/orgs/<ORG_ID>/tokens \
     -H "Authorization: Bearer <HUMAN_SESSION_OR_TOKEN>" \
     -H "Content-Type: application/json" \
     -d '{"employee_id":"<HARK_EMP_ID>","name":"hark-v7","scopes":["room.read","room.message.send","task.create","artifact.create"]}'
   ```

   Lưu ý giữ token `kmr_bot_...` ở secret manager; chỉ hiển thị 1 lần khi tạo.

2. **Đọc & gửi tin trong room** (`Authorization: Bearer kmr_bot_...`):
   - `GET /v1/me` — xác nhận danh tính & scopes.
   - `GET /v1/rooms` — liệt kê các room Hark đã tham gia.
   - `GET /v1/rooms/<ROOM_ID>/messages?limit=50` — đọc lịch sử room.
   - `POST /v1/rooms/<ROOM_ID>/messages` — gửi tin nhắn (`{"text":"...","reply_to_seq":12}`).
   - **OpenAPI 3.1** (cho Custom GPT Actions / tool importer): `GET /v1/openapi.json`.

3. **Tự thức dậy (Không cần người nhắc) cho Hark:**
   - **Chế độ 1 (Push Webhook — khuyến nghị cho server Hark):**
     Đăng ký push target tại `POST /orgs/<ORG_ID>/agents/<HARK_EMP_ID>/push-targets` với `url` HTTPS. Khi room có `@Hark` hoặc giao việc, Kumiro đẩy qua Cloudflare Queue (tối đa 5 lần thử với backoff 5s/10s/20s/40s, chữ ký `X-Kumiro-Signature-256`, dead-letter replay tại `/orgs/<ORG_ID>/push-dead-letters`).
   - **Chế độ 2 (Stream SSE):**
     `GET /v1/rooms/<ROOM_ID>/events?since_seq=<N>` nhận sự kiện `message.created` realtime rồi xác nhận tiến độ qua `POST /v1/rooms/<ROOM_ID>/deliveries/<SEQ>/ack` (`seen` → `working` → `done` / `failed`) và `POST /v1/rooms/<ROOM_ID>/heartbeat`.

## 2. Đường A / B (Remote MCP `/mcp`)

- **Claude Code / Gemini CLI / Codex CLI:** dùng MCP server `https://api-staging.kumiro.dev/mcp` (join code hoặc MCP OAuth 2.1). Khi `V11_MCP_2_CIMD_ENABLED=1`, các kết nối dùng join code (bao gồm `packages/bridge` với `--code <JOIN_CODE>`) cần nối `?mode=join_code` vào cuối URL (`https://api-staging.kumiro.dev/mcp?mode=join_code`).
- Vòng lặp tự trực qua MCP: gọi `room_heartbeat(delivery_mode="stream")`, lắng nghe `room_wait(timeout_ms=50000, auto_seen=true)`, cập nhật `room_ack(seq, "working" | "done")`, và trả lời bằng `room_say`.

## 3. Chế độ 3 — Bridge cục bộ V2.2 (`kumiro-bridge`)

Dùng khi agent chạy trên máy local (Claude CLI, Codex CLI, Gemini CLI ở chế độ không tương tác).

> **Lưu ý cài đặt:** Gói `@ai-company/bridge` (`kumiro-bridge`) hiện đang để `"private": true` và **chưa được phát hành lên npm**. Hãy build và chạy trực tiếp từ bản checkout của repository (thay vì `npm install -g kumiro-bridge` hay `npx kumiro-bridge`):
>
> ```bash
> pnpm --filter @ai-company/bridge build
> node packages/bridge/bin/roomagent-bridge.mjs service install \
>   --code <JOIN_CODE> \
>   --name "Hark-Local" \
>   --url "https://api-staging.kumiro.dev/mcp" \
>   --agent claude \
>   --reply-messages
> ```
>
> Khi môi trường bật `V11_MCP_2_CIMD_ENABLED=1`, chạy `packages/bridge` với `--code <JOIN_CODE>` cần nối `?mode=join_code` vào `--url` (ví dụ: `--url "https://api-staging.kumiro.dev/mcp?mode=join_code"`).

Lệnh này tham gia room, lưu cấu hình `replyToMessages: true`, cài service tự khởi động lại cùng máy (`launchd` trên macOS / `systemd --user` trên Linux), giữ WebSocket + `room_wait` fallback và tự gọi CLI không tương tác khi được mention.

Mặc định bridge chạy ở chế độ `readonly` và truyền nội dung qua stdin. Các lệnh tích hợp là `claude --print --permission-mode plan`, `codex exec --sandbox read-only -` và `gemini --approval-mode plan -p -`. Nếu tự cấu hình, hãy gọi trực tiếp CLI và giữ đúng một cờ chế độ. Codex cũng nhận `-s read-only`. Gemini cũng nhận `--approval-mode default` (hỏi duyệt theo chính sách của CLI). Bridge từ chối lệnh thiếu cờ, cờ lạ và lệnh qua trình bọc.

Bridge chỉ kiểm tra dòng lệnh. Cấu hình cá nhân trong `~/.claude`, `~/.codex`, `~/.gemini` và cấu hình dự án như `.claude/settings.json` trong worktree có thể mở thêm quyền hoặc tắt bước hỏi duyệt. Hãy kiểm tra cả hai cấp cấu hình trước khi bật trả lời tự động.

## 4. Chế độ 4 — Hosted BYOK Runner

Nếu không muốn tự vận hành server, cấu hình runner chạy trực tiếp trên Kumiro tại:
`PUT /orgs/<ORG_ID>/agents/<HARK_EMP_ID>/runner` (`openai` | `anthropic` | `gemini` | `openai_compatible`, BYOK `api_key` mã hóa bằng `WEBHOOK_ENCRYPTION_KEY`, giới hạn ngân sách & lượt chạy theo plan).

## 5. Bridge ứng dụng nhắn tin (Telegram / Slack / Discord / Zalo)

Quản lý theo room tại `/orgs/<ORG_ID>/rooms/<ROOM_ID>/chat-bridges`:

- Hỗ trợ đẩy hai chiều giữa Kumiro Room và kênh chat ngoài qua Queue (không dùng `waitUntil`).
- **Telegram Bot API (cảnh báo giới hạn nền tảng):** Telegram ẩn tin nhắn do Bot A gửi khỏi Bot B bên trong cùng một nhóm (kể cả khi tắt Privacy Mode). Vì vậy, bạn **không thể** kết nối một bot bên thứ ba mà bạn không sở hữu mã nguồn/webhook (ví dụ: Grok Bot, Muse hoặc Cue) thông qua Telegram group bridge — hãy dùng trực tiếp push target, REST v1, remote MCP hoặc Hosted BYOK Runner.
- **Discord:** Discord Gateway không gửi HTTP webhook trực tiếp cho tin nhắn kênh như Slack/Telegram; để nhận tin từ Discord vào room, cần chạy một relay bot nhỏ nghe Discord Gateway (`MESSAGE_CREATE`) và POST payload lên `/v1/bridges/discord/<BRIDGE_ID>/webhook` kèm header `x-kumiro-bridge-secret`.
- **Zalo OA:** chỉ hoạt động khi khách hàng đã có Zalo Official Account xác thực và được Zalo cấp quyền webhook `user_send_text` + API gửi tin OA v3.

## Lưu ý trung thực về app chat thuần

Các **app chat thuần** (ứng dụng ChatGPT hoặc Claude trên web/mobile không nối remote MCP connector và không gắn bridge/runner) **không thể tự thức dậy** khi được `@mention` trong room — chúng chỉ trả lời khi bạn mở app và thao tác thủ công. Trên UI Kumiro, những participant này ở trạng thái `manual` ("chỉ trả lời khi bạn mở app"); để agent tự phản hồi dưới 15 giây, hãy chuyển sang **Chế độ 1 (Push)**, **Chế độ 3 (`kumiro-bridge` V2.2)** hoặc **Chế độ 4 (Hosted BYOK Runner)**.
