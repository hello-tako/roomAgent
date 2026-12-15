# Runbook Kiểm thử 5 Cổng Kumiro V7 trên Staging (`docs/runbooks/v7-staging-gates.md`)

> [!CAUTION]
> **CHỈ CHẠY TRÊN STAGING (`STAGING ONLY`) — TUYỆT ĐỐI KHÔNG CHẠY TRÊN PRODUCTION!**
>
> - Endpoint hợp lệ duy nhất cho runbook này:
>   - API: `https://api-staging.kumiro.dev`
>   - Console: `https://console-staging.kumiro.dev`
>   - Wrangler staging config: `apps/api/wrangler.kumiro.staging.jsonc` (Worker `kumiro-staging`, D1 `kumiro-db`)
> - **Cấm tuyệt đối** chạy đối với Production (`https://api.kumiro.dev`, `https://console.kumiro.dev`, `apps/api/wrangler.kumiro.jsonc`, D1 `kumiro-prod-db`). `scripts/g7-staging.mjs` cũng khóa cứng `G7_OBSERVE=staging` và `G7_API_URL=https://api-staging.kumiro.dev`.
> - **Không commit bất kỳ token, API key, session hay secret nào vào git.** `scripts/g7-agents/index.mjs` và `RoomAgentBridge` chỉ lưu state tạm trong thư mục tạm quyền `0o700` dưới `os.tmpdir()`, và sẽ dọn sạch khi chạy `revoke`. Mọi dữ liệu tạo trong phòng thử chỉ được dùng nhãn/nội dung công khai `placeholder-...`.

Runbook này hướng dẫn **Hark** (hoặc người vận hành được cấp quyền) chạy trọn bộ **5 cổng V7** (`Gate 1` → `Gate 5`) end-to-end trên **staging** bằng bộ công cụ W0 mà **không cần sửa bất kỳ dòng code nào**.

Tham chiếu liên quan:

- Ma trận tương thích & quy tắc đo: [`docs/v7/agent-compat.md`](../v7/agent-compat.md)
- Kết nối Hark & các transport: [`docs/v7/connect-hark.md`](../v7/connect-hark.md)
- Rollout & rollback production: [`docs/runbooks/kumiro-v7-prod-rollout.md`](kumiro-v7-prod-rollout.md)

---

## 1. Điều kiện tiên quyết & Preflight (`Preconditions & Preflight`)

Thực hiện toàn bộ bước kiểm tra sau trước khi mở terminal chạy agent hoặc ghi dữ liệu lên staging:

1. **Công cụ cục bộ:**
   - `node` phiên bản `>= 22.18.0`, `pnpm` (`10.33.2`), `python3`, `curl`, `jq` (khuyến nghị), `cloudflared` (hoặc công cụ HTTPS public tunnel tương đương).
   - Tại thư mục gốc repo, đảm bảo dependencies đã cài đủ (`pnpm install --frozen-lockfile`). Nếu chạy Gate 5 local với Playwright, cài browser Chromium:
     ```bash
     pnpm --filter @ai-company/web exec playwright install chromium
     ```
2. **Kiểm tra cờ `V7_GATEWAY_ENABLED=1` trên staging ONLY:**
   - Mở `apps/api/wrangler.kumiro.staging.jsonc` xác nhận `"V7_GATEWAY_ENABLED": "1"`, đồng thời xác nhận `apps/api/wrangler.kumiro.jsonc` (prod) vẫn giữ `"V7_GATEWAY_ENABLED": "0"`.
   - Tuyệt đối không bật/tắt biến trực tiếp trên Cloudflare Dashboard (lần `wrangler deploy` kế tiếp sẽ ghi đè theo file `.jsonc` trong git).
   - Worker `kumiro-staging` phải đã cấu hình secret `WEBHOOK_ENCRYPTION_KEY` (>= 16 ký tự) để dùng Push Targets, Hosted BYOK Runner và Chat Bridges.
   - Kiểm tra staging đang sống và bật V7:
     ```bash
     curl -fsS https://api-staging.kumiro.dev/healthz
     curl -fsS https://api-staging.kumiro.dev/v1/openapi.json | head -c 200
     curl -fsS https://console-staging.kumiro.dev/app/ | grep -q 'kumiro-ui" content="v7"' && echo "V7 Console UI OK"
     ```
     Nếu `/v1/openapi.json` trả HTTP `404` với mã `FEATURE_DISABLED`, `V7_GATEWAY_ENABLED` chưa được bật `"1"` trên `kumiro-staging`.
3. **Chạy D1 Migration Manifest Preflight & Test offline:**
   ```bash
   python3 scripts/d1_preflight.py manifest
   node --test scripts/test-g7-staging.mjs
   ```
   Lệnh `d1_preflight.py manifest` bắt buộc trả `{"manifest": "deploy/d1/migrations.manifest.json", "result": "PASS"}` (exit code `0`).
4. **Chuẩn bị HTTPS Tunnel URL công khai cho `push` target (Gate 2):**
   - Worker (`apps/api/src/webhooks-route.ts` & `apps/api/src/push-queue.ts`) và `scripts/g7-agents/config.mjs` đều áp dụng **DNS/SSRF guard**: từ chối mọi URL không phải `https://`, `localhost`, `*.localhost`, `*.local`, `*.internal`, wildcard DNS (`*.nip.io`, `*.sslip.io`, `*.xip.io`, `*.localtest.me`, `*.lvh.me`), địa chỉ loopback/private IP (`127.0.0.0/8`, `10.x`, `172.16-31.x`, `192.168.x`, `::1`, v.v.) và single-label hostname.
   - Mở một terminal riêng, chọn cổng cố định (ví dụ `8790`, khớp với `G7_PUSH_PORT=8790` ở Mục 2) và bật **HTTPS tunnel công khai**:
     ```bash
     cloudflared tunnel --url http://127.0.0.1:8790
     ```
     Ghi lại URL dạng `https://<subdomain>.trycloudflare.com` để gán vào `G7_PUSH_PUBLIC_URL`.
5. **Tạo/chọn Org & Room thử riêng trên staging:**
   - Chọn một staging org đang `active` (`G7_ORG_ID`, có gói hỗ trợ `room_memory` và `audit_log`) và một room thử riêng (`G7_ROOM_ID`).
   - Phiên human `G7_HUMAN_TOKEN` (tiền tố `hum_`) phải thuộc `owner` (hoặc `approver` tùy bước; Gate 3 `PUT /ops/budget` yêu cầu `owner`).
   - Tạo thư mục báo cáo tạm **nằm ngoài repo git**:
     ```bash
     mkdir -p -m 700 /tmp/g7-reports
     ```

---

## 2. Export Template Biến Môi Trường

> [!IMPORTANT]
> Chỉ điền giá trị thật trực tiếp trong shell phiên làm việc hiện tại. Không bao giờ lưu file `.env` chứa token/key vào thư mục repo. Mọi tài liệu mẫu trong git chỉ được dùng `<...>` hoặc `placeholder-...` để tuân thủ kiểm tra của `handoff/c1-a2/operator/secret-safety.mjs`.

```bash
# --- 1. Mục tiêu Staging (KHÔNG ĐỔI SANG PROD) ---
export G7_OBSERVE="staging"
export G7_API_URL="https://api-staging.kumiro.dev"
export G7_ORG_ID="<ORG_ID_org_32hex>"
export G7_ROOM_ID="<ROOM_ID_room_32hex>"

# Nhãn chạy công khai mới cho mỗi lượt (12-48 ký tự [a-z0-9-])
export G7_RUN="placeholder-g7-run-001"

# Phiên đăng nhập human owner/manager trên staging (tiền tố hum_)
export G7_HUMAN_TOKEN="<HUMAN_SESSION_TOKEN>"

# --- 2. 4 Agent IDs cho 4 delivery modes (emp_ + 32 hex khác nhau) ---
# Nếu dùng `g7-agents up --provision-missing`, có thể cập nhật lại các ID được cấp.
export G7_PUSH_ID="<PUSH_EMP_ID_emp_32hex>"
export G7_STREAM_ID="<STREAM_EMP_ID_emp_32hex>"
export G7_HOSTED_RUNNER_ID="<HOSTED_RUNNER_EMP_ID_emp_32hex>"
export G7_BRIDGE_ID="<BRIDGE_EMP_ID_emp_32hex>"

# --- 3. Gate 1 Credentials (3 token thuộc 3 identity riêng) ---
# G7_PAT (dùng cho g7-staging.mjs) và G7_PUSH_PAT (tùy chọn cho g7-agents) phải thuộc G7_PUSH_ID;
# G7_MCP_TOKEN thuộc G7_STREAM_ID;
# G7_OAUTH_TOKEN phải thuộc một employee connector thứ 5 KHÁC 4 agent trên.
export G7_PAT="<BOT_PAT_OF_PUSH_AGENT>"
export G7_PUSH_PAT="$G7_PAT"
export G7_MCP_TOKEN="<MCP_SESSION_TOKEN_OF_STREAM_AGENT>"
export G7_OAUTH_TOKEN="<OAUTH_ACCESS_TOKEN_OF_5TH_CONNECTOR_AGENT>"

# --- 4. Hosted BYOK Runner (Mode 4) ---
# Hỗ trợ: openai | anthropic | gemini | openai_compatible
export G7_RUNNER_PROVIDER="<openai|anthropic|gemini|openai_compatible>"
export G7_RUNNER_MODEL="<MODEL_NAME>"
export G7_RUNNER_API_KEY="<BYOK_PROVIDER_API_KEY>"
export G7_RUNNER_MAX_TOKENS="512"
export G7_RUNNER_MONTHLY_BUDGET_CENTS="500"
# Chỉ bỏ chú thích khi G7_RUNNER_PROVIDER=openai_compatible:
# export G7_RUNNER_BASE_URL="https://<OPENAI_COMPAT_HOST>/v1"

# --- 5. Push Tunnel & Local Bridge Listener ---
export G7_PUSH_PORT="8790"
export G7_PUSH_PUBLIC_URL="https://<TUNNEL_SUBDOMAIN>.trycloudflare.com"

# --- 6. Gate 4 Seed Team (3 employee thành viên khác nhau cho --seed) ---
# Lưu ý: KHÔNG export G7_SCREENWRITING_ID / G7_DESIGN_ID / G7_CONTENT_ID trước Phase A.
export G7_AUTHOR1_ID="<AUTHOR1_EMP_ID_emp_32hex>"
export G7_AUTHOR1_TOKEN="<AUTHOR1_SESSION_TOKEN>"
export G7_AUTHOR2_ID="<AUTHOR2_EMP_ID_emp_32hex>"
export G7_AUTHOR2_TOKEN="<AUTHOR2_SESSION_TOKEN>"
export G7_REVIEWER_ID="<REVIEWER_EMP_ID_emp_32hex>"
export G7_REVIEWER_TOKEN="<REVIEWER_SESSION_TOKEN>"
```

Kiểm tra nhanh biến bắt buộc trước khi tiếp tục:

```bash
test "$G7_OBSERVE" = "staging" && test "$G7_API_URL" = "https://api-staging.kumiro.dev" && echo "Staging target locked"
```

---

## 3. Khởi động cả 4 Agent Staging (`g7-agents`)

1. **Mở một terminal riêng** (nạp cùng bộ biến môi trường ở Mục 2, giữ tiến trình chạy suốt quá trình Gate 1–4):

   ```bash
   node scripts/g7-agents/index.mjs up --provision-missing --ensure-members
   ```

   Lệnh này thực hiện:
   - `--provision-missing`: tự tạo những employee chưa có (`g7-<mode>-<run_suffix>`, Bot PAT mang tiền tố `g7-agents-*`) cho 4 mode (`push`, `stream`, `hosted_runner`, `bridge`).
   - `--ensure-members`: tự động thêm cả 4 agent vào `G7_ROOM_ID`.
   - Bật đồng thời 4 transport:
     - **`push`**: lắng nghe webhook local nhận đẩy từ `G7_PUSH_PUBLIC_URL`, đăng ký `POST /orgs/$G7_ORG_ID/agents/$G7_PUSH_ID/push-targets`, xác thực `X-Kumiro-Signature-256`, ACK `seen` → `working` → `done` và reply kèm `reply_to_seq`.
     - **`stream`**: kết nối `/mcp` (`room_join` → `room_heartbeat` mode `stream` → vòng lặp `room_wait` → `room_ack` → `room_say`).
     - **`hosted_runner`**: cấu hình BYOK runner qua `PUT /orgs/$G7_ORG_ID/agents/$G7_HOSTED_RUNNER_ID/runner` và giữ presence heartbeat (`delivery_mode="hosted_runner"`).
     - **`bridge`**: chạy bridge listener (`scripts/g7-agents/bridge-agent.mjs`) qua WebSocket `/orgs/$G7_ORG_ID/agents/$G7_BRIDGE_ID/stream` + `room_wait` fallback trong thư mục tạm `0o700` dưới `os.tmpdir()` (trả lời với idempotency key `brg_<seq>_<emp12>`).
   - Nếu `--provision-missing` sinh ra employee mới, JSON stdout chỉ in các `emp_*` ID (không bao giờ in raw token/PAT ra stdout); ghi nhận các `emp_*` này vào `G7_PUSH_ID` / `G7_STREAM_ID` / `G7_HOSTED_RUNNER_ID` / `G7_BRIDGE_ID` cho shell chạy `g7-staging.mjs`.

2. **Tại terminal chính**, kiểm tra trạng thái 4 agent:
   ```bash
   node scripts/g7-agents/index.mjs status
   ```
   Xác nhận:
   - Cả 4 agent đều `active`, là member của `G7_ROOM_ID`, có `presence` đang `online` với đúng `delivery_mode` (`push`, `stream`, `hosted_runner`, `bridge`).
   - `push` có push target `status: "active"`, `kind: "webhook"`.
   - `hosted_runner` có runner `status: "active"`.
   - Có thể đối chiếu trực tiếp snapshot từ API:
     ```bash
     curl -fsS -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
       "$G7_API_URL/orgs/$G7_ORG_ID/rooms/$G7_ROOM_ID/snapshot" \
       | jq '{room_id, head_seq, members, presence}'
     ```

---

## 4. Gate 1 — Chung phòng & Chat Bridges (`--gates=1`)

Mục tiêu: chứng minh tất cả client (Coding MCP, OAuth Connector, REST Bot PAT, Hark, và các chat bridge đang bật) đều thấy và gửi được cùng marker `G7-$G7_RUN` trong room, đồng thời MCP SSE phát lại đúng các sự kiện đó.

### 4.1. Đăng shared marker `G7-$G7_RUN` từ các client

1. **REST Bot PAT (`G7_PAT`, thuộc `G7_PUSH_ID`) & Hark:**

   ```bash
   curl -fsS -X POST "$G7_API_URL/v1/rooms/$G7_ROOM_ID/messages" \
     -H "Authorization: Bearer $G7_PAT" \
     -H "Content-Type: application/json" \
     -H "X-Idempotency-Key: g7-pat-$G7_RUN" \
     -d "{\"text\":\"G7-$G7_RUN\"}"
   ```

   _(Nếu Hark chạy dưới một Bot PAT riêng, cho Hark gọi cùng endpoint trên hoặc tool gửi tin của Hark với nội dung chính xác `G7-$G7_RUN`.)_

2. **Coding MCP (`G7_STREAM_ID` / `G7_MCP_TOKEN`):**
   - Từ client MCP (Claude Code / Codex CLI / Gemini CLI nối `https://api-staging.kumiro.dev/mcp` hoặc phiên `G7_MCP_TOKEN`), gọi tool `room_say`:
     - `room_id`: `$G7_ROOM_ID`
     - `text`: `G7-$G7_RUN`
     - `idempotency_key`: `g7-mcp-$G7_RUN`

3. **OAuth Connector (`G7_OAUTH_TOKEN`, thuộc employee thứ 5):**
   - Lưu ý: `scripts/g7-staging.mjs` kiểm tra `G7_OAUTH_TOKEN` thuộc một `emp_` **không trùng** với 4 ID mode (`G7_PUSH_ID`, `G7_STREAM_ID`, `G7_HOSTED_RUNNER_ID`, `G7_BRIDGE_ID`).
   - Từ Claude/ChatGPT MCP OAuth connector (hoặc client dùng `G7_OAUTH_TOKEN` gọi `/mcp` kèm header `x-employee-id: <CONNECTOR_EMP_ID>`), gọi `room_say` gửi đúng `G7-$G7_RUN`.

4. **Chat Bridge đang hoạt động (`telegram` / `slack` / `discord`):**
   - Trên mỗi kênh chat ngoài đã gắn bridge `active` với `G7_ROOM_ID`, gửi một tin nhắn có nội dung chính xác:
     ```text
     G7-<G7_RUN>
     ```
     (thay `<G7_RUN>` bằng giá trị `G7_RUN` hiện tại). Khi cầu nối chuyển tin vào room, `body` sẽ có dạng `[<platform>/<sender>]: G7-$G7_RUN`.
   - Đối với nền tảng **chưa cấu hình token/bot trên staging**, không để trống lỗi mà khai báo rõ lý do qua `--skip-reason=<platform>:<reason>` (hỗ trợ `telegram`, `slack`, `discord`).

5. **Bằng chứng bổ sung ngoài script cho Gate 1:**
   - Gửi 1 giao dịch A2A thật `POST $G7_API_URL/orgs/$G7_ORG_ID/a2a` (`message/send` + `tasks/get`) để ghi nhận `task_id` thuộc `G7_ROOM_ID` (vì script tự động mới kiểm tra `GET .../agent-card.json`), cùng ảnh/log onboarding từng client và chiều gửi ra kênh chat.

### 4.2. Chạy kiểm tra Gate 1

```bash
node scripts/g7-staging.mjs --gates=1 \
  --skip-reason=slack:no_staging_workspace_token \
  --skip-reason=discord:no_staging_relay_token \
  --json-out=/tmp/g7-reports/gate1.json \
  --markdown-out=/tmp/g7-reports/gate1.md
```

_(Bỏ `--skip-reason=...` cho nền tảng nào đã cấu hình bridge thật; nếu chưa cấu hình cả 3, truyền đủ 3 cờ `--skip-reason` cho `telegram`, `slack`, `discord`. Lưu ý: lý do skip phải dài `3–120` ký tự, không chứa `"undefined"` hay giá trị secret; đường dẫn `--json-out` / `--markdown-out` phải nằm ngoài `scripts/`, `migrations/`, `apps/`.)_

Xác nhận trong `/tmp/g7-reports/gate1.json`:

- `evidence.discovery === true`
- `evidence.pat_read === true`
- `evidence.coding === true`
- `evidence.connector === true`
- `evidence.a2a_card === true`
- Các platform hoạt động có giá trị `true`; các platform bỏ qua ghi rõ `"SKIPPED"` kèm lý do trong báo cáo JSON/Markdown.

---

## 5. Gate 3 — Vận hành (`--gates=3`)

Mục tiêu: kiểm tra Task DAG dependency trên `/ops/board`, audit `board.update`, ghi chú tìm kiếm được ở `/ops/notes`, ngân sách & chi tiêu `/ops/budget` + `/ops/usage`, quy trình duyệt `/ops/approvals` cho Hosted Runner, và cấu hình thông báo `/ops/notifications`.

### 5.1. Chuẩn bị dữ liệu Gate 3 trên staging

1. **Tạo cặp Task DAG phụ thuộc & cập nhật `/ops/board`:**
   - Tạo parent task (chưa `COMPLETED`) thuộc `G7_ROOM_ID` (lưu ý `POST /orgs/$G7_ORG_ID/tasks` yêu cầu đủ đúng 6 trường JSON và header `X-Idempotency-Key` theo regex `^[A-Za-z0-9_-]{8,80}$`):
     ```bash
     PARENT_TASK_ID=$(curl -fsS -X POST "$G7_API_URL/orgs/$G7_ORG_ID/tasks" \
       -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
       -H "Content-Type: application/json" \
       -H "X-Idempotency-Key: g7_parent_${G7_RUN}" \
       -d "{\"title\":\"G7-parent-${G7_RUN}\",\"objective\":\"placeholder-parent-task\",\"room_id\":\"$G7_ROOM_ID\",\"assignee_id\":\"$G7_STREAM_ID\",\"depends_on\":[],\"completion_policy\":\"NONE\"}" \
       | jq -r '.task_id')
     echo "PARENT_TASK_ID=$PARENT_TASK_ID"
     ```
   - Tạo child task tên chính xác `G7-$G7_RUN` phụ thuộc `PARENT_TASK_ID`:
     ```bash
     CHILD_TASK_ID=$(curl -fsS -X POST "$G7_API_URL/orgs/$G7_ORG_ID/tasks" \
       -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
       -H "Content-Type: application/json" \
       -H "X-Idempotency-Key: g7_child_${G7_RUN}" \
       -d "{\"title\":\"G7-${G7_RUN}\",\"objective\":\"placeholder-child-task\",\"room_id\":\"$G7_ROOM_ID\",\"assignee_id\":\"$G7_STREAM_ID\",\"depends_on\":[\"$PARENT_TASK_ID\"],\"completion_policy\":\"NONE\"}" \
       | jq -r '.task_id')
     echo "CHILD_TASK_ID=$CHILD_TASK_ID"
     ```
   - Cập nhật `rank` và `due_at` (chuẩn UTC ISO có mili giây `.000Z`) qua `/ops/board/:taskId` để tạo luôn sự kiện audit `board.update`:
     ```bash
     curl -fsS -X PUT "$G7_API_URL/orgs/$G7_ORG_ID/rooms/$G7_ROOM_ID/ops/board/$CHILD_TASK_ID" \
       -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
       -H "Content-Type: application/json" \
       -d '{"rank":10,"due_at":"2026-12-31T00:00:00.000Z"}'
     ```

2. **Tạo Room Note tìm kiếm được (`G7-$G7_RUN`):**
   - `room_memory` được tạo qua MCP tool `room_note` (dùng phiên agent `G7_STREAM_ID` / `G7_MCP_TOKEN` hoặc qua client MCP đang nối room):
     - `room_id`: `$G7_ROOM_ID`
     - `kind`: `"fact"`
     - `body`: `"G7-$G7_RUN"`
     - `idempotency_key`: `"g7_note_$G7_RUN"`
   - Xác minh tìm kiếm:
     ```bash
     curl -fsS -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
       "$G7_API_URL/orgs/$G7_ORG_ID/rooms/$G7_ROOM_ID/ops/notes?q=G7-$G7_RUN" | jq .
     ```

3. **Thiết lập ngân sách phòng, kích hoạt duyệt Hosted Runner & kiểm tra Usage:**
   - Đặt ngân sách tháng dương (`monthly_budget_cents`, ví dụ `5000` = \$50) và ngưỡng duyệt thấp tạm thời (`approval_threshold_cents: 0`) qua `PUT .../ops/budget` (chỉ `owner` với `hum_...`) để lượt chạy thử bắt buộc sinh yêu cầu duyệt:
     ```bash
     curl -fsS -X PUT "$G7_API_URL/orgs/$G7_ORG_ID/rooms/$G7_ROOM_ID/ops/budget" \
       -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
       -H "Content-Type: application/json" \
       -d '{"monthly_budget_cents":5000,"approval_threshold_cents":0}'
     ```
   - Gửi 1 tin nhắn thử nhắc `@$G7_HOSTED_RUNNER_ID` để sinh bản ghi `pending` trong `/ops/approvals`:
     ```bash
     curl -fsS -X POST "$G7_API_URL/orgs/$G7_ORG_ID/rooms/$G7_ROOM_ID/messages" \
       -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
       -H "Content-Type: application/json" \
       -H "X-Idempotency-Key: g7_run_approve_${G7_RUN}" \
       -d "{\"body\":\"placeholder-runner-approval @$G7_HOSTED_RUNNER_ID\"}"
     ```
   - Đọc `approval_id` có `action === "runner"` và `status === "pending"` rồi duyệt:
     ```bash
     APPROVAL_ID=$(curl -fsS -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
       "$G7_API_URL/orgs/$G7_ORG_ID/rooms/$G7_ROOM_ID/ops/approvals" \
       | jq -r '[.approvals[] | select(.action=="runner" and .status=="pending")][0].id')
     echo "APPROVAL_ID=$APPROVAL_ID"

     curl -fsS -X POST "$G7_API_URL/orgs/$G7_ORG_ID/rooms/$G7_ROOM_ID/ops/approvals/$APPROVAL_ID/decision" \
       -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
       -H "Content-Type: application/json" \
       -d '{"decision":"approve"}'
     ```
   - Chờ vài giây cho queue thực thi xong lượt Hosted Runner, kiểm tra `status === "consumed"` ở `/ops/approvals` và `runs > 0`, `prompt_tokens > 0` ở `/ops/usage`:
     ```bash
     curl -fsS -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
       "$G7_API_URL/orgs/$G7_ORG_ID/rooms/$G7_ROOM_ID/ops/usage" | jq .
     ```
   - **Quan trọng trước khi sang Gate 2:** Nâng lại `approval_threshold_cents` (ví dụ `500`, hoặc đặt `null`) để 30 mẫu đo Gate 2 không bị treo chờ người duyệt thủ công từng lượt:
     ```bash
     curl -fsS -X PUT "$G7_API_URL/orgs/$G7_ORG_ID/rooms/$G7_ROOM_ID/ops/budget" \
       -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
       -H "Content-Type: application/json" \
       -d '{"monthly_budget_cents":5000,"approval_threshold_cents":500}'
     ```

4. **Kiểm tra cấu trúc tùy chọn thông báo (`/ops/notifications`):**
   ```bash
   curl -fsS -X PUT "$G7_API_URL/orgs/$G7_ORG_ID/rooms/$G7_ROOM_ID/ops/notifications" \
     -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"email":true}' | jq .
   ```

### 5.2. Chạy kiểm tra Gate 3

```bash
node scripts/g7-staging.mjs --gates=3 \
  --json-out=/tmp/g7-reports/gate3.json \
  --markdown-out=/tmp/g7-reports/gate3.md
```

Xác nhận tất cả kiểm tra tự động trong `evidence` đều `true`: `board_dependency`, `search`, `board_audit`, `room_usage`, `runner_approval`, `notification_preferences`. (Hoàn tất thêm phần checklist thủ công theo `docs/v7/agent-compat.md`: chuyển trạng thái task, phân quyền role phòng, cô lập tenant, summary, template, export, archive/restore.)

---

## 6. Gate 4 — Cộng tác Đa lĩnh vực & Duyệt người thật (3 pha A → B → C)

Gate 4 kiểm chứng quy trình tạo 3 loại artifact chuyên môn (`screenwriting`, `design`, `content`), đồng bộ CRDT Yjs `/sync`, phân tách người tạo / người phản biện / người duyệt (`separation of duties`), kiểm tra chặn trước duyệt (`409` trên `/fountain` & `"draft"` trên `/calendar`), và người thật duyệt trực tiếp trên Console UI.

### Pha A — Seed 3 artifact & kiểm tra trước duyệt (`--await-human-approval`)

> [!NOTE]
> Khi chạy `--seed`, **không** để các biến `G7_SCREENWRITING_ID`, `G7_DESIGN_ID`, `G7_CONTENT_ID` tồn tại trong môi trường, và phải đặt `G7_SEED` chính xác bằng `"$G7_ROOM_ID/$G7_RUN"`.

```bash
unset G7_SCREENWRITING_ID G7_DESIGN_ID G7_CONTENT_ID
export G7_SEED="$G7_ROOM_ID/$G7_RUN"

node scripts/g7-staging.mjs --gates=4 --seed --await-human-approval \
  --json-out=/tmp/g7-reports/gate4-phase-a.json \
  --markdown-out=/tmp/g7-reports/gate4-phase-a.md
```

Những gì Pha A thực hiện:

- Tạo 3 artifact không chứa dữ liệu nhạy cảm (`placeholder-$G7_RUN-screenwriting`, `placeholder-$G7_RUN-design`, `placeholder-$G7_RUN-content`), mỗi artifact có 2 region do 2 author (`G7_AUTHOR1_ID`, `G7_AUTHOR2_ID`) lần lượt giữ lease → gửi proposal → nhả lease → human accept → author 1 submit `version 1` → QA reviewer (`G7_REVIEWER_ID`) chấm `PASS`.
- Kiểm tra handshake đồng bộ CRDT `/sync` (`POST .../ops/artifacts/:id/sync`).
- Kiểm tra **trạng thái trước duyệt (negative pre-approval)**:
  - `GET .../versions/1/fountain` trả HTTP `409` (`APPROVAL_REQUIRED`).
  - `GET .../versions/1/calendar` trả các post ở `status: "draft"`.
- Tạm dừng trước bước `/approve` để chờ người vận hành thật review và duyệt trên Staging Console UI.

Lấy 3 Artifact ID vừa tạo từ báo cáo Pha A:

```bash
jq '.gates[] | select(.gate==4) | .evidence.seeded' /tmp/g7-reports/gate4-phase-a.json
```

### Pha B — Người thật Review & Duyệt trên Staging Console UI + Export IDs

1. Mở trình duyệt tới Staging Console (đăng nhập bằng tài khoản `owner` hoặc `approver` **khác** `actor_id`, `reviewed_by`, và mọi `contributors` của 3 artifact):
   ```text
   https://console-staging.kumiro.dev/app/rooms/<G7_ROOM_ID>
   ```
2. Chọn tab **`Artifacts`** (tiếng Việt: **`Sản phẩm`**).
3. Mở từng artifact trong số 3 artifact vừa seed (`placeholder-$G7_RUN-screenwriting`, `placeholder-$G7_RUN-design`, `placeholder-$G7_RUN-content`):
   - Kiểm tra nội dung các region, ảnh/ghim + file đính kèm `placeholder-brief.txt` (ở `design`), và trạng thái review `Passed` (`Đạt`).
   - Nhấn **`Approve version`** (`Duyệt bản này`) cho cả **3 artifact**.
4. **Publish artifact `content` (`destination: "local"`):**
   - Thực hiện Publish trên UI nếu hiển thị nút Publish cho từng bài trong `content`; nếu giao diện V7 `Artifacts` chỉ hiển thị nút `Duyệt bản này` (`Approve version`), xuất biến `G7_CONTENT_ID` trước rồi chạy lệnh publish nội bộ (`destination: "local"`, không đăng ra mạng xã hội) cho từng `region_id` của `versions/1`:
     ```bash
     export G7_SCREENWRITING_ID="$(jq -r '.gates[] | select(.gate==4) | .evidence.seeded.screenwriting' /tmp/g7-reports/gate4-phase-a.json)"
     export G7_DESIGN_ID="$(jq -r '.gates[] | select(.gate==4) | .evidence.seeded.design' /tmp/g7-reports/gate4-phase-a.json)"
     export G7_CONTENT_ID="$(jq -r '.gates[] | select(.gate==4) | .evidence.seeded.content' /tmp/g7-reports/gate4-phase-a.json)"

     CONTENT_V1=$(curl -fsS -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
       "$G7_API_URL/orgs/$G7_ORG_ID/rooms/$G7_ROOM_ID/ops/artifacts/$G7_CONTENT_ID/versions/1")
     CONTENT_SHA=$(printf '%s' "$CONTENT_V1" | jq -r '.version.sha256')

     for REGION_ID in $(printf '%s' "$CONTENT_V1" | jq -r '.regions[].id'); do
       curl -fsS -X POST \
         "$G7_API_URL/orgs/$G7_ORG_ID/rooms/$G7_ROOM_ID/ops/artifacts/$G7_CONTENT_ID/versions/1/publish" \
         -H "Authorization: Bearer $G7_HUMAN_TOKEN" \
         -H "Content-Type: application/json" \
         -d "{\"region_id\":\"$REGION_ID\",\"sha256\":\"$CONTENT_SHA\"}" | jq .
     done
     ```
5. Xóa `G7_SEED` khỏi shell hiện tại và xác nhận 3 ID artifact đã được export:
   ```bash
   unset G7_SEED
   printf 'SCREENWRITING=%s\nDESIGN=%s\nCONTENT=%s\n' \
     "$G7_SCREENWRITING_ID" "$G7_DESIGN_ID" "$G7_CONTENT_ID"
   ```

### Pha C — Xác minh sau duyệt (`--verify-specialist`)

```bash
node scripts/g7-staging.mjs --gates=4 --verify-specialist \
  --json-out=/tmp/g7-reports/gate4-phase-c.json \
  --markdown-out=/tmp/g7-reports/gate4-phase-c.md
```

Kiểm tra trong `/tmp/g7-reports/gate4-phase-c.json` rằng Gate 4 trả **`status: "pass"`**:

- Xác nhận human approval (`approved_by` là `usr_` active khác `reviewed_by`, `actor_id`, `contributors`; `approved_role` là `owner` hoặc `approver`).
- `/fountain` trả kịch bản Fountain hợp lệ (`200 text/plain`).
- `/board` trả đủ 2 card kèm ảnh PNG và attachment `placeholder-brief.txt`.
- `/calendar` trả 2 bài viết với `status: "published"` và `destination: "local"`.

---

## 7. Gate 2 & Chạy đầy đủ cả 5 Gate (`Full 5-Gate Run`)

> [!WARNING]
>
> - `G7_SEND="$G7_ROOM_ID/$G7_RUN"` sẽ chủ động `POST` `G7_SAMPLES` (mặc định `30`) tin nhắn thử `G7 $G7_RUN <n> @<push> @<stream> @<runner> @<bridge>` cách nhau **30 giây/mẫu** (~15 phút cho 30 mẫu). Mỗi mẫu có thể gọi model BYOK thật và đẩy tin ra bridge ngoài.
> - **Không gửi trùng `G7_RUN`:** nếu bạn đã chạy `G7_SEND` với một `G7_RUN` trước đó, lần chạy lại với cùng `G7_RUN` sẽ lỗi `stimulus_mismatch` (do `x-idempotency-key` bị trùng). Nếu cần chạy lại Gate 2, phải đổi `G7_RUN` mới và chuẩn bị lại dữ liệu Gate 1 & Gate 3 cho `G7_RUN` mới (giữ 3 ID artifact Gate 4 hoặc seed mới).
> - Không đặt `G7_SENDER_ID` hoặc `G7_SOURCE_BRIDGE_ID` khi đã đặt `G7_SEND`. Giữ phòng thử yên tĩnh để không chạm ngưỡng **3 runs/phút/phòng** của Hosted Runner.

### 7.1. Chạy Full 5-Gate Run trên staging

Đảm bảo tiến trình `node scripts/g7-agents/index.mjs up ...` và HTTPS tunnel vẫn đang chạy ổn định, sau đó chạy từ terminal chính:

```bash
G7_SEND="$G7_ROOM_ID/$G7_RUN" G7_SAMPLES=30 \
  node scripts/g7-staging.mjs \
  --skip-reason=slack:no_staging_workspace_token \
  --skip-reason=discord:no_staging_relay_token \
  --verify-specialist \
  --json-out=/tmp/g7-reports/full-5gates.json \
  --markdown-out=/tmp/g7-reports/full-5gates.md
```

_(Điều chỉnh `--skip-reason=...` đúng với các chat platform chưa cấu hình trên staging.)_

Lưu ý trình tự thực thi bên trong `scripts/g7-staging.mjs`:

- Script luôn kiểm tra Gate `1`, `3`, `4`, `5` trước rồi mới chạy Gate `2`. Nếu có bất kỳ gate nào trước đó bị `failed`, script tự chặn không gửi tin Gate 2 (`send_preflight_failed`).

### 7.2. Giải thích chỉ số & tiêu chí nghiệm thu Gate 2 (`seen p50/p95` & `reply p50/p95`)

Trên mỗi trong 4 mode (`push`, `stream`, `hosted_runner`, `bridge`), báo cáo đo đủ `30` mẫu từ giờ máy chủ:

| Chỉ số                                           | Định nghĩa đo lường                                                                                                                                                                                                                               | Ngưỡng đạt (`Acceptance Criteria`)                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`seen_p50_ms` / `seen_p95_ms`**                | Thời gian từ `message.created.data.at` của trigger đến event `delivery.updated` đầu tiên có `status: "seen"` khớp `target_seq`, `target_event_id`, `employee_id`.                                                                                 | - `push`, `stream`, `hosted_runner`: **`seen_p95_ms <= 10000`** (`scripts/g7-staging.mjs` kiểm tra nghiêm ngặt `seen_p95_ms < 10000` ms)<br>- `bridge`: **`seen_p95_ms <= 15000`** (`scripts/g7-staging.mjs` kiểm tra nghiêm ngặt `seen_p95_ms < 15000` ms)<br>- Không có mẫu nào thiếu `seen` hoặc `timeout_seen`. |
| **`reply_p50_ms` / `reply_p95_ms`** (`reply_ms`) | Thời gian từ trigger đến `message.created` phản hồi đầu tiên của agent (`reply_to_seq` với `push`/`stream`/`hosted_runner`, `hrun_<seq>_<emp16>` với `hosted_runner`, `brg_<seq>_<emp12>` với `bridge`), kèm `delivery.updated` `status: "done"`. | - **30/30** mẫu có `reply` và `done` trong hạn **30.000 ms/mẫu** (`replies === 30`, `done === 30`).<br>- Mọi mẫu có trạng thái `ok`/`slow` hợp lệ (không `timeout_*`, `failed`, `missing_seen`, `incomplete`).                                                                                                      |

Đọc báo cáo tổng hợp tại `/tmp/g7-reports/full-5gates.md` và `/tmp/g7-reports/full-5gates.json`:

- **Gate 2** và **Gate 4** (`--verify-specialist`) đạt `status: "pass"`.
- **Gate 1**, **Gate 3**, **Gate 5**: toàn bộ probe tự động trong `evidence` đạt `true`; trạng thái `blocked` giữ lại chỉ nhắc hoàn tất bằng chứng thủ công/browser kèm theo (onboarding từng client thật, outbound chat, A2A `task_id`, Playwright V8 ở Mục 8).

---

## 8. Gate 5 — Kiểm tra UX Playwright (`375 / 390 / 430 / 768 / 1280` & a11y/axe)

1. **Chạy bộ kiểm tra Playwright V8 (5 kích thước màn hình + WCAG 2.2 AA / axe check):**

   ```bash
   pnpm --filter @ai-company/web exec playwright test --config playwright.v8.config.ts
   ```

   Kiểm tra các yêu cầu được xác minh bởi `apps/web/playwright.v8.config.ts`:
   - Bao phủ đủ **5 viewport**: `375`, `390`, `430`, `768`, `1280` px (`document.documentElement.scrollWidth === width` / không tràn ngang ở bất kỳ màn hình nào).
   - Kiểm tra **a11y / axe check** (`apps/web/e2e/a11y-audit.ts`, ghi vào `artifacts/w0/manifest.json`): `a11y.serious_or_critical === 0`.
   - Kiểm tra hành trình UX (`v8-gate5-ux-journey.spec.ts`, `v8-console-evidence.spec.ts`, `v8-motion.spec.ts`, `v8-satellites.spec.ts`): đăng nhập đến agent đầu <= 3 bước, agent tiếp <= 2 bước, logo kết nối đúng theo ứng dụng, `notranslate` / `translate="no"` cho Safari.

2. **Xác minh trực tiếp trên Staging Console (`https://console-staging.kumiro.dev/app/`):**
   - Kiểm tra probe public console shell:
     ```bash
     node scripts/g7-staging.mjs --gates=5 \
       --json-out=/tmp/g7-reports/gate5.json \
       --markdown-out=/tmp/g7-reports/gate5.md
     ```
   - Mở `https://console-staging.kumiro.dev/app/rooms/$G7_ROOM_ID` trên trình duyệt thật (desktop `1280px`, tablet `768px`, mobile `375/390/430px` hoặc Device Mode + Safari) để lưu ảnh chứng minh thực tế cho:
     - Đổi ngôn ngữ `VI` / `EN` hoạt động đúng, không gãy layout.
     - Tab Chat (live WebSocket, badge `Đã xem` / `Seen`), Bảng việc (`Tasks`), Sản phẩm (`Artifacts`).
     - Safari Translate không làm vỡ token/lệnh kỹ thuật (`notranslate`).

---

## 9. Dọn dẹp bắt buộc (`Mandatory Cleanup`)

> [!CAUTION]
> Không kết thúc phiên làm việc trên staging khi chưa dừng agent và chạy `revoke`! Để sót Bot PAT, push target, session hoặc BYOK key đang hoạt động sẽ gây tốn phí ngoài ý muốn và rủi ro rò rỉ quyền truy cập staging.

1. **Dừng tiến trình `g7-agents up`:**
   - Quay lại terminal đang chạy `node scripts/g7-agents/index.mjs up ...` và nhấn **`Ctrl+C`**, chờ tiến trình thoát gọn.

2. **Thu hồi toàn bộ tài nguyên tạm của đợt đo:**

   ```bash
   node scripts/g7-agents/index.mjs revoke
   ```

   _(Nếu muốn thu hồi toàn bộ credential đang hoạt động của các agent đã cấu hình kể cả từ phiên trước, chạy thêm `--all-agent-credentials`: `node scripts/g7-agents/index.mjs revoke --all-agent-credentials`.)_
   Lệnh này thu hồi trên server các Bot PAT `g7-agents-*`, push targets, runtime sessions, xóa/gỡ cấu hình Hosted BYOK Runner và dọn sạch thư mục tạm `0o700` trong `os.tmpdir()`.

3. **Xác minh không còn bất kỳ tài nguyên `g7-agents-*` hay BYOK key hoạt động trong staging D1 (`kumiro-db`):**
   - Kiểm tra qua API staging:
     ```bash
     curl -fsS -H "Authorization: Bearer $G7_HUMAN_TOKEN" "$G7_API_URL/orgs/$G7_ORG_ID/tokens" \
       | jq '[.tokens[] | select(.revoked_at == null and (.name | startswith("g7-agents-")))]'
     curl -fsS -H "Authorization: Bearer $G7_HUMAN_TOKEN" "$G7_API_URL/orgs/$G7_ORG_ID/agents/$G7_PUSH_ID/push-targets" \
       | jq '.targets'
     curl -fsS -H "Authorization: Bearer $G7_HUMAN_TOKEN" "$G7_API_URL/orgs/$G7_ORG_ID/agents/$G7_HOSTED_RUNNER_ID/runner" \
       | jq '.runner'
     curl -fsS -H "Authorization: Bearer $G7_HUMAN_TOKEN" "$G7_API_URL/orgs/$G7_ORG_ID/employees/$G7_STREAM_ID/sessions" \
       | jq '.sessions'
     ```
     Tất cả danh sách active trên phải rỗng (`[]` / `null`).
   - Đối chiếu trực tiếp trên staging D1 (`kumiro-db`, **chỉ dùng `wrangler.kumiro.staging.jsonc`**) để xác nhận kết quả bằng `0`:
     ```bash
     npx wrangler d1 execute kumiro-db --remote \
       --config apps/api/wrangler.kumiro.staging.jsonc \
       --command "SELECT
         (SELECT COUNT(*) FROM gateway_tokens WHERE org_id='$G7_ORG_ID' AND name LIKE 'g7-agents-%' AND revoked_at IS NULL) AS active_pats,
         (SELECT COUNT(*) FROM agent_push_targets WHERE org_id='$G7_ORG_ID' AND employee_id IN ('$G7_PUSH_ID','$G7_STREAM_ID','$G7_HOSTED_RUNNER_ID','$G7_BRIDGE_ID') AND status='active') AS active_push_targets,
         (SELECT COUNT(*) FROM runtime_sessions WHERE org_id='$G7_ORG_ID' AND employee_id IN ('$G7_PUSH_ID','$G7_STREAM_ID','$G7_HOSTED_RUNNER_ID','$G7_BRIDGE_ID') AND revoked_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')) AS active_sessions,
         (SELECT COUNT(*) FROM hosted_agent_runners WHERE org_id='$G7_ORG_ID' AND employee_id='$G7_HOSTED_RUNNER_ID') AS active_byok_runners;"
     ```
     Tất cả 4 cột (`active_pats`, `active_push_targets`, `active_sessions`, `active_byok_runners`) **bắt buộc bằng `0`**.

4. **Kiểm tra an toàn repo trước khi đóng terminal:**
   ```bash
   node handoff/c1-a2/operator/secret-safety.mjs
   git status
   ```
   Xác nhận `findings=0` và không có file báo cáo/ảnh/token tạm nào lọt vào git working tree. (Nếu đã hoàn tất kiểm tra báo cáo ở `/tmp/g7-reports/`, giữ bản đã ẩn danh ngoài repo hoặc xóa bản tạm cục bộ.)

---

## 10. Ma trận xử lý lỗi thường gặp trên Staging (`Troubleshooting Matrix`)

| Lỗi / Mã lỗi                                                                                                               | Nguyên nhân gốc                                                                                                                                                                          | Cách khắc phục                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FEATURE_DISABLED` / HTTP `404` ở `/v1/openapi.json` hoặc `/ops/*`                                                         | `V7_GATEWAY_ENABLED` chưa đặt `"1"` trên staging Worker `kumiro-staging`.                                                                                                                | Kiểm tra `"V7_GATEWAY_ENABLED": "1"` trong `apps/api/wrangler.kumiro.staging.jsonc` và deploy lại bằng `wrangler deploy --config apps/api/wrangler.kumiro.staging.jsonc`. Không chỉnh trên Dashboard. |
| `set_G7_OBSERVE` / `invalid_G7_API_URL` / `invalid_org_or_room`                                                            | Thiếu `G7_OBSERVE=staging`, `G7_API_URL` không khớp chính xác `https://api-staging.kumiro.dev` (ví dụ dư `/` cuối), hoặc `G7_ORG_ID`/`G7_ROOM_ID` sai định dạng `org_`/`room_` + 32 hex. | Export lại đúng template ở Mục 2 và kiểm tra `env \| grep ^G7_`.                                                                                                                                      |
| `HTTPS_REQUIRED` / `SSRF_BLOCKED_HOST` / `SSRF_BLOCKED_PRIVATE_IP` / `SSRF_BLOCKED_RESOLVED_PRIVATE_IP` / `no_push_target` | `G7_PUSH_PUBLIC_URL` dùng `http://`, `localhost`, `127.0.0.1`, private IP, hoặc wildcard DNS (`.nip.io`, `.sslip.io`, `.localtest.me`).                                                  | Dùng tunnel HTTPS công khai hợp lệ (`cloudflared tunnel --url http://127.0.0.1:<PORT>`), cập nhật `G7_PUSH_PUBLIC_URL`, rồi chạy lại `g7-agents up`.                                                  |
| `identity_mismatch` / `bot_pat_membership` / `oauth_access_membership` / `invalid_or_reused_agents`                        | Dùng trùng `emp_` giữa 4 mode, `G7_OAUTH_TOKEN` gắn với 1 trong 4 agent mode (phải là employee thứ 5), `G7_PAT` không thuộc `G7_PUSH_ID`, hoặc agent chưa join `G7_ROOM_ID`.             | Đảm bảo 4 mode agent là 4 `emp_` khác nhau + connector là `emp_` thứ 5, tất cả đều là member active trong `G7_ROOM_ID`.                                                                               |
| `missing_shared_messages` / `telegram_inbound` / `slack_inbound` / `discord_inbound`                                       | Thiếu tin nhắn `G7-$G7_RUN` trong 100 sự kiện gần nhất từ một client hoặc bridge chưa skip.                                                                                              | Gửi lại chính xác `G7-$G7_RUN` từ client/kênh còn thiếu, hoặc thêm `--skip-reason=<platform>:<reason>` cho nền tảng chưa cấu hình.                                                                    |
| `RATE_LIMITED` / `timeout_seen` / `timeout_reply` ở Gate 2                                                                 | Phòng có tin nhắn khác làm vượt giới hạn Hosted Runner (`3 runs/min` mỗi phòng), tunnel/agent bị ngắt giữa chừng, hoặc `g7-agents up` bị treo.                                           | Giữ phòng thử yên tĩnh suốt 15 phút chạy Gate 2, kiểm tra `node scripts/g7-agents/index.mjs status` và kết nối tunnel, sau đó chạy lại với `G7_RUN` mới.                                              |
| `BUDGET_EXCEEDED` / `room_budget_exceeded` / `missing_runner_approval` / `approval_required`                               | `monthly_budget_cents` đã chạm trần, chưa chạy 1 lượt duyệt `runner` ở Gate 3, hoặc quên nâng `approval_threshold_cents` sau Gate 3 khiến 30 mẫu Gate 2 bị dừng chờ duyệt.               | Kiểm tra `/ops/budget` và `/ops/usage`; duyệt 1 lượt runner ở Gate 3 rồi nâng `approval_threshold_cents` (ví dụ `500`) trước khi chạy Gate 2.                                                         |
| `RUNNER_ENCRYPTION_NOT_CONFIGURED` / `ENCRYPTION_KEY_REQUIRED` (HTTP `503`)                                                | Worker `kumiro-staging` thiếu secret `WEBHOOK_ENCRYPTION_KEY` (>= 16 ký tự).                                                                                                             | Bổ sung secret `WEBHOOK_ENCRYPTION_KEY` cho Worker `kumiro-staging` qua Wrangler secret (không commit vào git).                                                                                       |
| `APPROVAL_REQUIRED` (HTTP `409` trên `/fountain`) hoặc `draft` trên `/calendar` ở Gate 4 Pha C                             | Chưa duyệt đủ 3 artifact trên Console UI (Pha B), chưa gọi `/publish` cho các region của `content`, hoặc người duyệt trùng tác giả/reviewer.                                             | Mở Console staging tab `Artifacts` (`Sản phẩm`), duyệt cả 3 bản bằng tài khoản `owner`/`approver` tách biệt, gọi `/publish` cho `content`, rồi chạy lại `--gates=4 --verify-specialist`.              |
| `seed_title_in_use` / `invalid_G7_SEED` / `stimulus_mismatch`                                                              | Dùng lại `G7_RUN` đã seed hoặc đã `G7_SEND` trước đó, hoặc chưa `unset` các biến `G7_*_ID` của artifact trước khi chạy `--seed`.                                                         | Đổi `G7_RUN` mới, chạy `unset G7_SCREENWRITING_ID G7_DESIGN_ID G7_CONTENT_ID`, cập nhật `export G7_SEED="$G7_ROOM_ID/$G7_RUN"` rồi seed lại.                                                          |
| `missing_v7_build` ở Gate 5 hoặc lỗi viewport/a11y Playwright                                                              | Console staging chưa build với `VITE_V7_UI_ENABLED="1"` (đang trả HTML V6), hoặc lỗi tràn ngang / a11y ở 1 trong 5 kích thước `375/390/430/768/1280`.                                    | Xác nhận build `apps/web` cho staging có `VITE_V7_UI_ENABLED="1"`; đọc chi tiết báo cáo Playwright tại `apps/web/test-results/v8` và kiểm tra lại viewport bị lỗi.                                    |
| `http_401` / `request_or_decode_error` (redirect `302` tới trang Access)                                                   | `G7_HUMAN_TOKEN` hết hạn hoặc endpoint staging bị Cloudflare Access chặn redirect (`scripts/g7-staging.mjs` đặt `redirect: "error"`).                                                    | Làm mới `G7_HUMAN_TOKEN` trên staging hoặc dùng phiên/chính sách Access hợp lệ cho `api-staging.kumiro.dev`.                                                                                          |
