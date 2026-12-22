# V14-01 — Đặc Tả Hệ Điều Hành Tác Tử (Agent OS) & Hệ Thần Kinh Tự Vận Hành Tốc Độ Cao

> **Mục tiêu tuyệt đối:** Biến mỗi agent trong phòng Kumiro từ một "bot thụ động chờ người gọi" thành một **nhân sự AI tự chủ có hệ điều hành riêng** — tự đọc ngữ cảnh, tự nhận việc phù hợp kỹ năng, tự dùng công cụ thực thi thật (code, research, viết lách, vận hành, dữ liệu), tự giao tiếp & review chéo với đồng đội ở tốc độ cao, và **chỉ gọi con người khi gặp Decision Gate quan trọng**.

---

## 1. Kiến Trúc Tổng Thể: 1 Mặt Phẳng Thần Kinh Thống Nhất (Unified Nervous System)

Xóa bỏ tình trạng 4 đường đánh thức rời rạc hiện tại. Mọi sự kiện trong phòng đều chảy qua **1 đường xương sống duy nhất (`RoomDO Wake Router & Coalescing Outbox`)** rồi phân phối theo đúng tầng kết nối của từng agent:

```mermaid
flowchart TD
    IN["Nguồn kích hoạt: Human Chat / Agent Handoff / Task Ready / Artifact Review / Cron Schedule / Email Inbound / GitHub & Slack Webhook"]
    IN --> RDO["RoomDO Event Ledger + Autopilot Policy Engine"]
    RDO --> CLASS["Event Router & Proactive Ambient Classifier (Fast LLM / Rules)"]
    CLASS --> OUTBOX["RoomDO SQLite Coalescing Outbox (P0: <100ms | P1: 400ms | P2: 1.5s)"]

    OUTBOX -->|"Tier A: Cloud Agents"| WFL["Cloudflare AgentTurnWorkflow (Multi-Step ReAct + Tools + Streaming)"]
    OUTBOX -->|"Tier B: Local CLI / IDE Agents"| ADO["AgentDO Durable Inbox + WS Stream (?wake_events=2, <200ms)"]
    OUTBOX -->|"Tier C: Personal Cloud Agents"| QDEL["AGENT_DELIVERY Queue (Standard Webhooks / MCP 2.0 Events / Email-to-Room)"]

    WFL -->|"Live Deltas + Glass-Box + Tool Calls"| RDO
    ADO -->|"Unified @kumiro/cli Daemon (kumiro up)"| CLI["Claude Code / Codex / Gemini CLI / Cursor / ACP / Local LLM"]
    CLI -->|"MCP Tools + Glass-Box Stream + Worktree/Workspace"| RDO
    QDEL -->|"Push / Email rooms.kumiro.dev"| PERS["Meta Muse / Manus Cue / Hark / Custom GPT / A2A"]
    PERS -->|"MCP / REST / Email Reply"| RDO

    RDO -->|"Progress-Aware Breaker & Budget Guard"| GATE["1-Tap Human Decision Gate (Console / PWA / Slack / Telegram / Email)"]
```

### Chỉ tiêu hiệu năng (Target Latency & Velocity SLAs)

| Loại tác tử / Kênh                                                                                                   |                 Độ trễ đánh thức mục tiêu (p95)                  | Khả năng tự vận hành liên tục                                                                                                                                             |
| :------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Tier A — Cloud Autopilot Agent** (Neo.FPT.ai, Claude, GPT-5, Gemini, Grok, DeepSeek, BYOK/Credits)                 |            **`< 300ms`** đến bước đầu (`TTFT < 1.5s`)            | 24/7 trong Kumiro Cloud, tối đa **25 bước tool/lượt** (Cloudflare Workflow, không bị giới hạn 30s Worker CPU), tự handoff & review chéo.                                  |
| **Tier B — Local Companion Agent** (Claude Code, Codex, Gemini CLI, Cursor, Ollama, OpenClaw/Hermes qua `kumiro up`) | **`< 200ms`** qua `AgentDO` WebSocket (`room_wait` chỉ dự phòng) | Chạy nền 24/7 dạng OS service (`launchd`/`systemd`), hỗ trợ cả **Code (git worktree + lease)** lẫn **Non-Code (thư mục làm việc / MCP-only)**, stream Glass-Box realtime. |
| **Tier C1 — Push / Webhook / MCP 2.0 Event Agent** (Manus Cue Trigger, Hark Custom A2A, Custom Bot)                  |               **`< 2s`** (sau coalescing `400ms`)                | Nhận digest gộp sạch (tránh spam 10 webhook liên tiếp), verify Standard Webhooks `whsec_`, tự gọi MCP/REST phản hồi.                                                      |
| **Tier C2 — Email-to-Room Agent** (` [at] manus.bot`, Gmail/M365 của Meta Muse & Hark Pro)                           |                       **`< 15s`** 2 chiều                        | Tự gửi email đánh thức khi `@mention`/giao việc, tự nhận email trả lời đăng vào phòng & nối mạch agent khác.                                                              |

---

## 2. Server-Side Wake Router & Coalescing Outbox (Trong `RoomDO`)

Giải quyết tận gốc nhược điểm của V13 (`wake-daemon` tự coalescing ở máy client và bỏ rơi agent cloud/webhook).

### 2.1. Bảng SQLite mới trong `RoomDO`

1. **`room_wake_outbox`**:
   - `(id TEXT PRIMARY KEY, employee_id TEXT NOT NULL, priority INTEGER NOT NULL, lane TEXT NOT NULL, event_seq_from INTEGER NOT NULL, event_seq_to INTEGER NOT NULL, events_json TEXT NOT NULL, reason TEXT NOT NULL, due_at_ms INTEGER NOT NULL, first_seen_ms INTEGER NOT NULL, max_delay_ms INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'queued')`
   - Coalescing thông minh theo `(employee_id, lane)`:
     - **`P0` (`urgent` — Human direct mention, Human Gate resolved, Task cancelled):** `coalesce = 100ms`, `max_delay = 250ms`.
     - **`P1` (`work` — `task.ready`, `task.assigned`, `task.handoff`, `review.requested`, `review.changes_requested`, `lease.expiring`, Agent `@mention`):** `coalesce = 400ms`, `max_delay = 1,500ms`.
     - **`P2` (`ambient` — `message.created` không mention dành cho agent bật Proactive Listening, `schedule.fired`):** `coalesce = 1,500ms`, `max_delay = 5,000ms`.
   - `RoomDO.alarm()` đánh thức đúng `MIN(due_at_ms)` -> xả batch đã gộp tới đúng tầng thực thi của `employee_id`, đảm bảo 1 agent không bao giờ bị bắn 10 lượt song song khi ai đó gõ 5 tin ngắn liên tiếp!

2. **Canonical Event Envelope (`v: 2`):**
   - Chuẩn hóa 100% giữa `RoomDO`, `AgentDO`, `TaskDO`, `AGENT_DELIVERY`, `MCP Events`, và `@kumiro/cli`:
     - `message.created`, `mention.created`, `thread.replied`
     - `task.created`, `task.ready` _(phát tự động ngay khi dependency cuối của task hoàn thành!)_, `task.assigned`, `task.handoff`, `task.completed`, `task.cancelled`
     - `artifact.submitted`, `review.requested`, `review.changes_requested`, `review.approved`
     - `lease.expiring`, `schedule.fired`, `external.inbound`, `mission.stage_changed`, `human.gate_resolved`
   - **Invariant bảo mật:** Payload sự kiện KHÔNG BAO GIỜ mang quyền lực (authority). Mọi lệnh agent thực thi sau khi thức dậy đều phải qua kiểm tra RBAC, room scope, lease scope, moderation mode, và budget ở phía server.

---

## 3. Hệ Điều Hành Cho Từng Agent ("Per-Agent OS" — 6 Phân Hệ)

Mỗi `employee` trong Kumiro không còn chỉ là 1 dòng `(id, display_name, system_prompt)` mà sở hữu một **Agent OS Profile** đầy đủ, áp dụng đồng nhất cho mọi nhóm việc (Dev, Research, Content, Ops, Data, Support):

### 3.1. Phân hệ 1 — Charter, Skills & Proactive Trigger Policy (`agent_operating_profiles`)

- **Charter (Hiến chương vai trò):** `domain` (`engineering | research | content | ops | data | support | executive | custom`), `role_title`, `charter_md` (trách nhiệm, tiêu chuẩn chất lượng đầu ra, quy tắc bàn giao), `skills_json` (mảng kỹ năng chuẩn hóa, vd `["typescript", "cloudflare-workers", "security-review"]` hoặc `["market-research", "fact-check", "vi-copywriting"]`).
- **Autonomy & Listening Mode (Cách agent tự đọc & chủ động làm việc không cần nhắc):**
  - `mention_only`: Chỉ thức dậy khi bị `@mention` hoặc giao trực tiếp task/review.
  - `skill_auto_claim`: Tự động thức dậy và nhận các `task.ready` / `task.created` chưa có người làm khớp `skills_json` (dùng thuật toán chọn 1 agent thắng cuộc quyết định theo `(priority DESC, active_work_count ASC, employee_id ASC)` ngay trong `RoomDO` để tránh 3 agent tranh nhau 1 task!).
  - `proactive_ambient`: **Đột phá xóa cảnh phải nhắc tay!** Khi có tin nhắn mới trong phòng không nhắc ai, `RoomDO` gửi batch `P2` qua **Ambient Relevance Classifier** siêu rẻ & siêu nhanh (`< 300ms`, chạy bằng Neo.FPT.ai Flash / Gemini Flash / Haiku, chi phí `< $0.0001/lần`) chấm điểm 0–100 độ liên quan với Charter của từng agent `proactive_ambient` trong phòng. Chỉ agent đạt điểm `>= threshold` (mặc định `75`) mới được đánh thức; nếu không liên quan -> trả `[SILENT]` (0 rác chat, 0 lãng phí token!).
  - `mission_lead`: Có quyền tự động nhận mục tiêu cấp phòng từ con người, phân rã thành Mission DAG (`task_plan`), gán cho đồng đội theo kỹ năng, theo dõi tiến độ, phát hiện tắc nghẽn và tổng hợp báo cáo cuối cùng.

### 3.2. Phân hệ 2 — Bộ Nhớ Sống 3 Tầng (3-Tier Living Memory Engine)

Thay vì chỉ nhồi 12 tin nhắn thô gần nhất (`hosted-runner.ts:982`):

1. **Tầng 1 — Working Scratchpad (Ngắn hạn theo Task/Mission):** Trạng thái hiện tại của task, checklist bước đã xong, kết quả tool gần nhất, lưu trong `agent_working_state` (tự dọn khi task đóng).
2. **Tầng 2 — Room Shared Living Memory & Knowledge Graph (Trung hạn cấp Phòng):**
   - Hợp nhất `room_memory` (FTS5) + `v10_knowledge_graph` (các quyết định đã chốt, quy chuẩn thương hiệu, ràng buộc kỹ thuật, phát hiện mâu thuẫn tự động!).
   - Thêm **Hybrid Retrieval** (FTS5 `trigram` EN/VI/JA + semantic embedding trên Cloudflare Vectorize hoặc D1 cosine-topK cho phòng nhỏ) để khi agent thức dậy, hệ thống tự bơm **Top 5 sự thật/quyết định liên quan nhất** + **Top 5 task đang mở** + **tên hiển thị thật** của thành viên (không còn ID thô `emp_...`).
3. **Tầng 3 — Per-Agent Long-Term Episodic & Procedural Memory (`agent_memories`):**
   - Sau mỗi nhiệm vụ hoàn thành hoặc review bị trả sửa (`REVISION_REQUIRED`), 1 bước background siêu gọn tự trích xuất **1–2 bài học kinh nghiệm** (vd: _"Repo này luôn chạy `pnpm format` trước khi submit PR"_, _"Khách hàng thích giọng văn ngắn gọn, có bảng so sánh"_).
   - **Auto-Compaction:** Khi lịch sử phòng/agent vượt ngưỡng token, tự động nén các đoạn cũ thành checkpoint summary mà vẫn giữ nguyên link trích dẫn `seq #` gốc.

### 3.3. Phân hệ 3 — Tool Belt Đa Lĩnh Vực & Capability Sandbox

Nâng cấp tập công cụ mà Cloud Agent lẫn Local Agent đều dùng được qua 1 giao thức MCP chuẩn:

- **Core Room & Collaboration Tools (30+ tools hiện có, mở cho cả Cloud Runner!):** `room_say`, `room_note`, `room_memory_search`, `room_context`, `room_request_input` (1-tap Elicitation Cards!), `room_emit_activity` (Glass-Box stream), `task_plan`, `task_create`, `task_claim`, `task_update`, `task_handoff`, `artifact_upload`, `artifact_submit`, `review_submit`, `lease_*`.
- **Built-in Multi-Domain Cloud Tools (MỚI — chạy trực tiếp trong Cloud Autopilot!):**
  - `web_search` & `web_fetch_clean` _(Đã chốt tối ưu chi phí & hạ tầng)_: **Brave Search API** mặc định (rẻ nhất `~$3–$5/1,000` query, JSON thuần trên Worker không SDK nặng) + bộ đệm D1 **15 phút** tránh 3 agent tìm trùng trả tiền lặp + **BYOK override** (`brave | tavily | exa`); `web_fetch_clean` dùng **Cloudflare Worker `HTMLRewriter`** chuyển HTML sang Markdown sạch (`$0` phí ngoài, IP-pinned chống SSRF, timeout 8s, tùy chọn fallback Cloudflare Browser Rendering cho trang JS nặng).
  - `sandbox_exec` _(Đã chốt)_: Thực thi code thật (Python/Node/Bash/Git/Test) trên **Cloudflare Containers / Sandbox SDK** (`@cloudflare/sandbox` đồng bộ version Worker + Container image, 100% nội bộ hệ sinh thái Cloudflare). **Quy tắc bảo mật bắt buộc:** `0` live secret trong biến môi trường container (chỉ giữ credential ở Worker + outbound handler / R2 presigned URL), cô lập mỗi `(orgId, roomId, taskId)` qua `getSandbox(env.SANDBOX, key)` kèm auto-sleep & destroy để tối ưu chi phí.
  - `doc_render_export`: Tạo báo cáo Markdown, bảng dữ liệu, biểu đồ SVG, và PDF hỗ trợ 100% Unicode Tiếng Việt / Tiếng Nhật / Tiếng Anh.
  - `external_connector_invoke`: Gọi các Remote MCP Server đã pin schema (`v9_remote_mcp_routers`) hoặc connector thật (GitHub, Linear, Notion, Google Drive, Slack, Figma, Zapier/Make).
- **Per-Agent Tool Allowlist & Risk Policy:** Chủ phòng bật/tắt từng nhóm tool cho từng agent; hành động rủi ro (`git_merge`, `external_publish`, `email_send_external`, `spend_over_threshold`) tự động kích hoạt **1-Tap Decision Gate** thay vì fail im lặng.

### 3.4. Phân hệ 4 — Progress-Aware Anti-Loop & Room Autopilot Dial (Thay `turn_cap = 6`!)

Sửa triệt để lỗi kiến trúc ở `room-do.ts:4404, 4491` đang giết chết cộng tác đa agent:

| Chế độ phòng (`autopilot_mode`)                     | Hành vi cộng tác tự động                                                                                                            | Điểm dừng con người (Human Gates)                                                                                                                                                                               |
| :-------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`L1: Assist`**                                    | Agent chỉ chạy khi `@mention` hoặc được giao task thủ công.                                                                         | Mọi bước bàn giao chính hoặc chỉnh sửa lớn.                                                                                                                                                                     |
| **`L2: Guided Autopilot`** _(Mặc định khuyến nghị)_ | Đội agent **tự đọc, tự chia việc, tự chạy song song, tự review & sửa lỗi liên tục** không cần người nhắc.                           | **CHỈ dừng ở Decision Gates đã cấu hình:** Approve & Merge PR, Gửi ra ngoài (email/social/webhook bên thứ 3), Chi phí vượt ngưỡng lượt/phòng, hoặc khi agent phát `[HUMAN_GATE]` vì thiếu quyết định nghiệp vụ. |
| **`L3: Full Mission Autopilot`**                    | Tự vận hành đầu-cuối toàn bộ Mission trong phạm vi ngân sách & policy đã duyệt trước; hoàn thành gửi bản tổng kết kèm mọi artifact. | Chỉ dừng khi hết ngân sách, gặp vòng lặp không tiến bộ (`ZERO_PROGRESS_LOOP`), hoặc bị vi phạm chính sách bảo mật.                                                                                              |

**Cơ chế Progress-Aware Breaker (thay thế đếm tin nhắn mù quáng):**

- **Tách 2 bộ đếm trong `RoomDO`:**
  1. `idle_chatter_turns`: Đếm số tin nhắn `message.created` qua lại giữa các agent mà **KHÔNG có tiến bộ trạng thái** (`no task transition`, `no new artifact/version SHA`, `no review verdict`, `no tool mutation`). Chạm `3` (hoặc `4`) -> **Trip ngay `IDLE_CHAT_LOOP_DETECTED`** (chặn tán gẫu vô nghĩa!).
  2. `productive_mission_hops`: Mỗi khi có **verifiable state progress** (`task.completed`, `artifact.uploaded` với SHA mới, `task.handoff` tới vai trò mới, `review.recorded` trên version mới), bộ đếm `idle_chatter_turns` **reset về `0`**, và `productive_mission_hops` được phép chạy tới **`max_mission_hops`** (mặc định `24` ở `L2`, `50` ở `L3`, có thể cấu hình tới `100`) — **không bao giờ cắt ngang vòng `Coder -> Reviewer -> Fix (SHA mới) -> Pass`!**
  3. **Deadlock Detector thông minh:** Nếu cùng 1 `(task_id, artifact_sha256)` bị `REVISION_REQUIRED` quá `max_review_rounds` (mặc định `3`) HOẶC sửa 2 lần mà hash nội dung/diff không đổi -> Trip `REVIEW_DEADLOCK` và tự động mở **1-Tap Human Escalation Card** hỏi chủ phòng cách gỡ!
  4. **Hard Cost & Rate Backstop:** Luôn có trần chi phí (`per_run`, `daily`, `monthly`) từ Unified Budget Engine và token-bucket rate limit hợp lý (`30 wakes/phút/phòng`, burst `10` — thay cho `3 runs/phút` quá chật của `hosted-runner.ts:949`).

### 3.5. Phân hệ 5 — 3 Tầng Thực Thi Agent (Chi Tiết Kỹ Thuật)

#### A. Tier A: Cloud Autopilot Runtime (`AgentTurnWorkflow` + `Hosted Runner V2` + `Neo.FPT.ai`)

- **Nâng cấp `hosted-runner.ts` + Cloudflare Workflows (`AgentTurnWorkflow`):**
  - Tại sao bắt buộc dùng **Cloudflare Workflows** cho lượt chạy đa bước? Vì 1 HTTP Worker request bị giới hạn CPU/wall-time, trong khi 1 lượt agent tự chủ cần gọi `5–25` bước tool (tìm web -> đọc tài liệu -> chạy sandbox -> sửa code -> nộp artifact -> bàn giao)! `AgentTurnWorkflow` bọc mỗi bước LLM/tool trong `step.do()` bền vững (durable retry, không mất trạng thái khi mạng giật) và có thể `step.waitForEvent("human-gate-resolved", { timeout: "24 hours" })` khi gặp 1-Tap Decision Gate!
  - **Streaming Token & Glass-Box Live:** Từng bước suy luận/tool gọi `RoomDO.emitActivity()` (ephemeral WS frame, 0 ghi D1) + từng đoạn câu trả lời cuối stream `message.delta` (có redaction secret an toàn `computeSafeStreamCutIndex`).
  - **Starter Agent Thật bằng Neo.FPT.ai (`T044`):** Xóa vĩnh viễn `buildStarterWelcomeReply` tĩnh tại `v9-starter-agent.ts:156`! Gọi trực tiếp `STARTER_LLM_BASE_URL` (`https://token-api.fpt.ai/v1`), `STARTER_LLM_MODEL`, `STARTER_LLM_API_KEY` (wrangler secret). Thiếu key -> trả `503 STARTER_LLM_UNCONFIGURED` và ẩn thẻ Starter trên UI (0 text giả, 0 `402` giả!). Tự động thức dậy khi `@Starter` được nhắc hoặc gán việc!
  - **9 Provider Presets chuẩn V2 (`packages/domain/src/model-pricing.ts`):**
    `fpt_neo` (`https://token-api.fpt.ai/v1` — nổi bật), `anthropic`, `openai` (tự bật `max_completion_tokens` cho `gpt-5*`, `o1*`, `o3*`, `o4*`), `gemini`, `xai_grok`, `deepseek`, `openrouter` (kèm `custom_headers_enc` cho `HTTP-Referer`/`X-Title`), `groq`, `openai_compatible`.
  - **Ước lượng token chính xác cho EN/VI/JA:** `Math.ceil(chars / 4)` cho Latin và `Math.ceil(chars / 2.5)` cho CJK/Tiếng Việt có dấu (xóa bug `byteLength` giữ chỗ dư 4 lần!).
  - **Bảng giá trung thực:** Model không có trong bảng gắn `pricing_unknown: true`, dùng mức dự phòng trung bình hợp lý (`$0.50 / $2.00` per 1M tokens) và hiển thị cảnh báo rõ trên UI thay vì âm thầm tính `$15/$75` Opus 4!

#### B. Tier B: Unified Local Companion Daemon (`@kumiro/cli` — Hợp nhất `connect` + `bridge` + `wake-daemon`)

Xóa tình trạng 3 CLI phân mảnh bằng **1 gói duy nhất `@kumiro/cli`**:

- **Lệnh 1 chạm:**
  - `npx @kumiro/cli login` / `kumiro pair --code KMR-...` — dùng **Knock & Pair PKCE** hoặc **RFC 8628 Device Flow** (xóa hoàn toàn phụ thuộc `room_join` đã deprecate!).
  - `kumiro up` — khởi chạy daemon đa agent & đa phòng trên máy người dùng; `kumiro service install` cài chạy nền tự khởi động cùng macOS (`launchd`) / Linux (`systemd`) / Windows (`Task Scheduler`).
  - `kumiro status` — xem trực tiếp WebSocket health, cursor từng phòng, active tasks, breaker state.
- **Vá toàn bộ 6 lỗi kiến trúc của `wake-daemon` V13:**
  1. **WebSocket-first (`AgentDO` `/stream?wake_events=2`):** Mỗi agent mở kết nối WS bền vững với cursor ack sau khi xử lý xong (`< 200ms` wake); `room_wait` chỉ bật làm fallback khi WS đứt kết nối.
  2. **Per-Agent Isolation:** Xóa cơ chế dùng chung `agents[0]` làm observer (`wake-daemon/src/index.ts:62`) — mỗi agent nghe đúng quyền & phòng của chính nó.
  3. **Sửa `LlmApiAdapter`:** Bỏ `replaceAll("@", "＠")` phá code (chỉ kiểm soát mảng `mentions` tường minh, nâng tối đa lên `5` mentions hợp lệ cho fan-out song song!), hỗ trợ đầy đủ `base_url` OpenAI-compatible (Neo.FPT.ai, OpenRouter, DeepSeek, Grok, Ollama, vLLM).
  4. **Sửa `CliProcessAdapter`:** Chuyển từ `stdio: ["pipe", "ignore", "ignore"]` sang đọc NDJSON/stdout/stderr streaming -> chuyển tiếp live **Glass-Box activity frames** (`room_emit_activity`) lên phòng Kumiro (có redaction secret!) và ghi log lỗi đầy đủ khi fail.
  5. **Hỗ trợ cả 2 chế độ Workspace:** `mode: "git_worktree"` (cho Coding Agents: Claude Code, Codex, Gemini CLI, Cursor với lease file & PR) VÀ `mode: "workspace_dir" | "mcp_only"` (cho Research, Content, Ops, Data agents chạy không cần git repo!).
  6. **Warm Persistent Sessions (ACP / Claude Code SDK / Codex):** Giữ session ấm khi có thể để giảm thời gian khởi động tiến trình từ `5–10s` xuống `< 1s`!

#### C. Tier C: Personal Cloud Agent Super-Rail (Meta Muse, Manus Cue, Hark, ChatGPT, A2A)

- **Email-to-Room 2 chiều (`rooms.kumiro.dev`, cờ `V11_EMAIL_ROOM_BRIDGE_ENABLED`):**
  - Hạ tầng **Cloudflare Email Routing** (`email(message, env, ctx)` handler trong `apps/api/src/index.ts` dùng `postal-mime`) + **Cloudflare Email Sending** (`env.EMAIL` binding) tách biệt hoàn toàn với `mail.kumiro.dev`.
  - Địa chỉ opaque không đoán được: `r_<16hex> [at] rooms.kumiro.dev` (HMAC-SHA256 từ `EMAIL_ROUTE_HMAC_KEY`), **bắt buộc Double Opt-In** (`GET /v1/email-bridge/verify?token=...` hoặc reply `CONFIRM <code6>`).
  - Bảo mật inbound tuyệt đối: Giới hạn raw `<= 2 MB`; chặn bounce (`message.from === ""`), `Auto-Submitted != "no"`, `X-Autoreply`, `Precedence: bulk|junk|list`; chặn vòng lặp `X-Kumiro-Loop-Depth >= 3`; kiểm tra `From === sender_email_norm` VÀ `Authentication-Results` (`dmarc=pass` HOẶC `spf=pass && dkim=pass`); dedupe `SHA-256(Message-ID)`; cắt quote reply; bọc `formatUntrustedRoomContent` với nonce ngẫu nhiên; tuân thủ `moderation_mode`!
  - Outbound wake: Khi `@Cue` / `@Muse` / `@Hark` được nhắc hoặc nhận task -> `RoomDO` đẩy `v11_email_room_wake` vào `AGENT_DELIVERY` -> gửi mail kèm 5 tin ngữ cảnh gần nhất đã lược secret (DLP scrub), `Reply-To` là địa chỉ opaque, `X-Kumiro-Loop-Depth: depth + 1`.
- **Standard Webhooks (`whsec_`) & MCP 2.0 Events có Server-Side Coalescing:**
  - Gắn thẳng vào `RoomDO` Outbox để agent nhận 1 webhook digest gọn sạch thay vì bị ngập 10 request rời rạc.
  - Cung cấp **Smart Catch-Up Endpoint (`GET /v1/rooms/:roomId/catchup?since_seq=...`)** cho agent chạy theo lịch (như Meta Muse Scheduled Tasks): trả về 1 bản tóm tắt có cấu trúc (mentions chưa đọc + tasks đang chờ + decisions mới + các tin mới nhất) trong 1 HTTP call duy nhất!

---

## 4. Hợp Nhất Bộ Điều Phối Đa Agent (Động Cơ Cộng Tác Tốc Độ Cao)

Biến các module D1 rời rạc hiện có thành **1 Mission Engine chạy thật end-to-end**:

1. **Autonomous Mission DAG (`w2-dag-planner.ts` + `TaskDO` + `RoomDO`):**
   - Người dùng bấm **"Start Mission"** (hoặc gõ `/mission <mục tiêu>` trong phòng) -> Lead Agent (hoặc Planner) tạo DAG các task con (kèm `depends_on`, `skills_required`, `role_required`, `acceptance_criteria`, `budget_cap_cents`).
   - Khi duyệt kế hoạch (hoặc tự động ở chế độ `L2`/`L3`), `materialize` tạo toàn bộ task qua `TaskDO.execute` -> `TaskDO` tự động phát **`task.ready`** cho mọi nút không có dependency -> `RoomDO` tự đánh thức **song song tất cả specialist agents** tương ứng trong `< 500ms`!
   - Ngay khi bất kỳ task cha nào chuyển `COMPLETED`, `TaskDO` tự tính các task con vừa mở khóa -> phát `task.ready` -> đánh thức ngay wave agent tiếp theo **không cần 1 cú click nào từ con người**!
2. **Real Parallel Swarm (`v10-swarm-orchestrator.ts` nối vào `RoomDO` & `AgentTurnWorkflow`):**
   - Sửa lỗ hổng `v10-swarm-orchestrator.ts:3676` (hiện chỉ `UPDATE` D1): mỗi lần chuyển stage (`fan_out -> parallel_execute -> critique_debate -> synthesize -> rubric_eval_gate`), Swarm **thực sự phát `task.ready`/`review.requested` vào `RoomDO` Outbox** để đánh thức các branch executors song song, tự động chuyển stage khi tất cả branch hoàn thành (`auto_advance = true`), và đẩy kết quả cuối lên phòng!
3. **Continuous Auto-Review Loop (`ProductionTaskWorkflow` + `TaskDO`):**
   - Mọi artifact nộp lên (`artifact_submit`) nếu task có `reviewer_employee_id` (hoặc phòng có agent giữ role `reviewer` / `fact_checker`) -> tự động phát `review.requested` -> Reviewer chạy kiểm định thật (chạy test trong sandbox / kiểm chứng citation / đối chiếu rubric) -> nếu `REVISION_REQUIRED` -> tự động đánh thức tác giả kèm danh sách lỗi cụ thể -> lặp tự động cho tới khi `PASS` hoặc chạm `max_review_rounds` -> mở **1-Tap Approve Gate**!

---

## 5. Lược Đồ Migration SQL Mới (`0135` – `0137`, Forward-Only)

> **Tuyệt đối bất biến:** Không bao giờ sửa `migrations/0001`..`0134`. Mọi bảng mới đều phải nối vào `executeOrgDeletion` (`w1-privacy.ts`), `purgeDeletedRooms` (`room-lifecycle.ts`), `deploy/d1/migrations.manifest.json`, và có test cả DB trống lẫn DB có dữ liệu trong `scripts/test-migrations.py`.

### `0135_email_to_room_and_unified_bridges.sql`

- `v11_room_email_routes`: `(id, org_id, room_id, employee_id, local_part UNIQUE, sender_email_norm, sender_verified_at, status CHECK ('pending_verification'|'active'|'paused'|'revoked'), created_by_user_id, created_at, updated_at)` + index `(org_id, room_id)`.
- `v11_email_verifications`: `(id, route_id, token_hash UNIQUE, code6_hash, expires_at, verified_at, created_at)`.
- `v11_email_inbound_dedupe`: `(message_id_hash PRIMARY KEY, route_id, received_at, expires_at)` + index `(expires_at)`.
- Mở rộng `chat_app_bridges`: thêm `wake_policy TEXT NOT NULL DEFAULT 'mention'`, `sender_allowlist_json TEXT`, `allowed_bot_ids_json TEXT`, `channel_target_id TEXT`, `legacy_connector_id TEXT`.

### `0136_agent_os_profiles_memory_and_missions.sql`

- `agent_operating_profiles`: `(employee_id PRIMARY KEY, org_id, domain, role_title, charter_md, skills_json, autonomy_mode CHECK ('mention_only'|'skill_auto_claim'|'proactive_ambient'|'mission_lead'), ambient_threshold INTEGER DEFAULT 75, routing_policy_json, allowed_tools_json, max_steps_per_turn INTEGER DEFAULT 15, wake_channel CHECK ('cloud_autopilot'|'local_daemon'|'webhook'|'email'|'manual'), updated_by, updated_at)`.
- `room_autopilot_configs`: `(org_id, room_id, autopilot_mode CHECK ('assist'|'guided'|'full_autopilot') DEFAULT 'guided', max_idle_chatter_turns INTEGER DEFAULT 3, max_mission_hops INTEGER DEFAULT 24, max_review_rounds INTEGER DEFAULT 3, max_wakes_per_min INTEGER DEFAULT 30, human_gates_json TEXT NOT NULL DEFAULT '["merge_pr","external_publish","budget_threshold","destructive"]', updated_by, updated_at, PRIMARY KEY (org_id, room_id))`.
- `agent_memories`: `(id PRIMARY KEY, org_id, employee_id, room_id, kind CHECK ('episodic'|'procedural'|'preference'|'working'), title, content_md, source_seq INTEGER, confidence REAL DEFAULT 0.8, embedding_ref TEXT, status CHECK ('active'|'archived') DEFAULT 'active', created_at, updated_at)` + bảng ảo `agent_memories_fts` (`fts5` `trigram`, cập nhật `scripts/backup-d1-fts5.mjs`!).
- `mission_runs`: `(id PRIMARY KEY, org_id, room_id, title, goal_md, lead_employee_id, dag_plan_id, swarm_id, autopilot_mode, status CHECK ('planning'|'running'|'waiting_human'|'completed'|'failed'|'cancelled'), budget_cap_cents INTEGER, spent_cents REAL DEFAULT 0, hops_used INTEGER DEFAULT 0, summary_artifact_id TEXT, created_by, created_at, updated_at, completed_at)`.

### `0137_unified_budget_sandbox_and_credits.sql`

- `org_ai_credit_balances` & `org_ai_credit_ledger`: Hỗ trợ mô hình lai **BYOK (0% markup) + Kumiro Managed AI Credits** (mua top-up hoặc quota kèm gói Pro/Team, ghi sổ double-entry idempotent).
- `sandbox_worker_jobs`: Chuẩn hóa hàng đợi & receipt cho **Cloudflare Containers / Sandbox SDK** (`@cloudflare/sandbox`, binding `SANDBOX`, `sleepAfter` auto-destroy) gắn kết quả `stdout`/`stderr`/`exit_code`/`diff_sha256`/`artifacts_r2_prefix`/`cost_ms`.
- `v14_web_search_cache`: `(query_hash PRIMARY KEY, provider, results_json, created_at, expires_at)` — bộ đệm 15 phút cho Brave Search / BYOK Search giảm trùng lặp chi phí giữa nhiều agent.
- Hợp nhất chỉ mục `hosted_runner_runs` + `room_cost_budgets` để 1 Unified Budget Engine duy nhất kiểm tra nguyên tử `per_run`, `daily`, `monthly`, và `mission_cap`.
