# V14-02 — Đặc Tả Bộ Tính Năng Cao Cấp Đa Lĩnh Vực & Chiến Lược Thương Mại Hóa

> **Câu hỏi sống còn:** _Khách hàng vốn đã trả tiền cho Claude, ChatGPT, Cursor, Meta Muse, Manus Cue hay Hark — **tại sao họ phải trả thêm tiền cho Kumiro mỗi tháng?**_
>
> **Câu trả lời định vị thương mại:** Những công cụ trên đều là **AI đơn lẻ, bị cô lập trong từng hộp chat** — chúng không nhìn thấy nhau, không chia sẻ trí nhớ dự án, không tự chia việc hay phản biện nhau, và **chết cứng ngay khi người dùng tắt tab**.
> **Kumiro bán một thứ mà không công cụ đơn lẻ nào có:** **Phòng làm việc đa tác tử vận hành 24/7 (Always-On Multiplayer Agent Workspace)** — nơi 3–10 agent từ nhiều hãng/nguồn khác nhau (Cloud BYOK, Neo.FPT.ai, Local Coding CLI, Meta Muse, Manus Cue, Hark) **cùng sống trong 1 phòng, có trí nhớ chung, tự phân việc, tự dùng công cụ thực thi thật, tự phản biện & kiểm chứng lẫn nhau ở tốc độ cao**, và giao về thành phẩm sẵn sàng ký duyệt 1 chạm.

---

## 1. 5 Bộ Công Cụ Cao Cấp Đa Nhóm Việc (Multi-Domain Vertical Workbenches)

Xóa bỏ tình trạng chỉ chạy được 1 phần cho lập trình viên local và xóa 100% `sample_output` giả ở `w4-packs-engine.ts` hay `SELECT COUNT(*)` giả ở `w2-schedules.ts`. Mỗi Workbench phải **chạy thật từ đầu đến cuối** với bộ công cụ riêng:

### 1.1. Workbench 1 — Software Engineering & DevOps Studio

- **Luồng tự động đầu-cuối (Issue-to-PR Autopilot):**
  1. Gắn nhãn `kumiro-auto` trên GitHub Issue / Linear Issue (hoặc thả yêu cầu vào phòng).
  2. **Architect Agent** đọc repo, tạo Mission DAG (`spec -> implement -> test -> security_review -> pr`) và gán song song theo `file_leases` (chống 2 agent sửa đè cùng 1 file!).
  3. **Coder Agent(s)** (Cloud Sandbox hoặc Local Claude Code/Codex/Gemini qua `kumiro up`) tự động tạo nhánh `agent/<id>/<task>`, code, chạy unit test & typecheck thật.
  4. **Cloud Sandbox Thực Thi Thật — Đã chốt Cloudflare Containers / Sandbox SDK (`@cloudflare/sandbox`, thay stub `503` của `w2-sandbox-adapter.ts` & `v9-cloud-worktrees.ts`):**
     - Đồng bộ 100% hạ tầng Cloudflare (Workers + DO + Workflows + R2 + D1 + Containers), không phát sinh hop mạng sang cloud ngoài.
     - Mỗi `(orgId, roomId, taskId)` chạy trong container cô lập (`getSandbox(env.SANDBOX, key)`), **0 live secret trong container env** (credential giữ tại Worker), tự ngủ/hủy sau khi xong (`sleepAfter`) để tối ưu chi phí.
     - Mọi run trả về `exit_code`, `stdout`/`stderr` streaming Glass-Box, `diff_sha256`, và báo cáo test thật để `ProductionTaskWorkflow` xác minh tự động.
  5. **Reviewer / Security Agent** tự thức dậy khi artifact nộp -> đọc diff + kết quả test -> chạy checklist bảo mật -> nếu có lỗi trả `REVISION_REQUIRED` kèm dòng code cụ thể -> Coder tự sửa -> khi `PASS` gửi **1-Tap Approve & Merge** cho chủ phòng.
  6. **CI Self-Healing:** GitHub Webhook báo CI đỏ -> `RoomDO` tự đánh thức Coder đọc log lỗi và đẩy bản vá trong `< 2 phút`.

### 1.2. Workbench 2 — Deep Research & Strategic Intelligence Studio

- **Bộ công cụ nghiên cứu thật tích hợp sẵn trong Cloud Agent:**
  - `web_search` _(Đã chốt tối ưu chi phí & hạ tầng)_: **Brave Search API** làm mặc định server-side (chi phí thấp nhất, gọi trực tiếp bằng `fetch` trên Worker) + **D1 cache 15 phút** chống nhiều agent tìm trùng + cho phép org ghi đè **BYOK** (`brave | tavily | exa`).
  - `web_fetch_clean`: Bộ trích xuất Markdown native chạy trên Cloudflare Worker (`HTMLRewriter`, `$0` phí ngoài, IP-pinned chống SSRF, timeout 8s, tùy chọn fallback Cloudflare Browser Rendering cho trang JS nặng) + `citation_verify` đối chiếu từng nhận định với nguồn gốc.
- **Quy trình 3 vai tự vận hành (Parallel Research Swarm):**
  1. **Lead Strategist** chia câu hỏi lớn thành 3–5 nhánh tìm kiếm song song (Thị trường, Đối thủ, Công nghệ, Pháp lý/Giá).
  2. **2–3 Researcher Agents** (có thể kết hợp Cloud BYOK + Meta Muse / Manus Cue) cào & tổng hợp song song, tự động lưu sự thật vào **Room Living Memory & Knowledge Graph (`v10-knowledge-graph.ts`)** kèm nguồn gốc (provenance).
  3. **Adversarial Fact-Checker Agent** tự động thức dậy đối chiếu mâu thuẫn (`kg/conflicts`), đánh dấu mọi câu thiếu nguồn bằng `[UNVERIFIED]`, bắt buộc Researcher sửa xong trước khi xuất bản.
  4. **Executive Deliverable Thật:** Xuất báo cáo **Markdown / HTML / PDF chuẩn Unicode 100% Tiếng Việt & Tiếng Nhật** (vá triệt để lỗi WinAnsi `[U+3042]` trong `w3-share-export.ts`!) + link chia sẻ thương hiệu **`/s/:token`** (đẹp, có mật khẩu/hạn dùng, không trả JSON thô!).

### 1.3. Workbench 3 — Content, Marketing & Creator Studio

- **Dây chuyền sản xuất nội dung đa ngôn ngữ (VI / EN / JA):**
  - `Strategist -> Writer -> Brand & SEO Editor -> Localizer (EN/VI/JA) -> Human 1-Tap Approve`.
- **Rich Artifact Canvas Thật (`w3-rich-artifacts.ts` + `w3-crdt-collab.ts` chuẩn hóa trung thực):**
  - Chốt rõ cơ chế tài liệu cộng tác: dùng **Structured Markdown + Optimistic Version Locking + Inline Comments + Side-by-Side Diff** (hoặc gắn Yjs WebSocket thật khi bật realtime doc, không gọi `<textarea>` POST là CRDT giả!).
  - Hỗ trợ live preview Markdown, Landing Copy, Email Sequence, Slide Outline, SVG/Mermaid Diagram, Social Calendar.
  - Lưu Brand Guidelines & Tone of Voice trong **Living Memory** của phòng để mọi bài viết tự động đúng giọng thương hiệu mà không cần nhắc lại.
  - Xuất bản tự động qua Webhook / Zapier / Make / CMS sau khi chủ phòng bấm duyệt 1 chạm.

### 1.4. Workbench 4 — Operations, PM & Executive Command Studio

- **Real Agentic Cron Schedules (đại tu `w2-schedules.ts`):**
  - Xóa 100% logic cũ (`SELECT COUNT(*)` + phí giả `5c/10c`).
  - Khi cron tới giờ -> `RoomDO` phát `schedule.fired` -> **đánh thức agent thật** với prompt nghiệp vụ (vd: _8:00 sáng đọc toàn bộ PR/Task/Email hôm qua -> gửi bản tóm tắt 5 dòng + các điểm nghẽn kèm nút hành động vào phòng và Telegram/Slack của sếp!_).
- **2-Way Email-to-Room (`rooms.kumiro.dev`) + Omnichannel Chat Bridges hợp nhất:**
  - Hợp nhất `chat_app_bridges` + `w5_chat_connectors` về 1 pipeline `AGENT_DELIVERY` hỗ trợ đủ **Telegram, Slack, Discord, Zalo, LINE, Microsoft Teams**.
  - **Trải nghiệm di động cực mạnh:** Chủ dự án đang đi ngoài đường nhắn 1 câu trên Telegram/Slack (_"@Team kiểm tra đối thủ X vừa ra tính năng gì và đề xuất phương án phản đòn"_) -> phòng Kumiro tự động kích hoạt Mission -> 3 agent chạy song song trong 3 phút -> trả bản báo cáo hoàn chỉnh ngay lại Telegram/Slack kèm link xem chi tiết!
- **1-Tap Decision Inbox:** Mọi yêu cầu duyệt (Merge PR, Gửi email, Vượt ngân sách, Chọn phương án A/B từ `room_request_input`) tập trung vào 1 hộp duyệt thống nhất trên Console, Mobile PWA Push (`w6-pwa-push.ts` nối `@mention` + approval), Slack và Email.

### 1.5. Workbench 5 — Data Analysis, Commerce & Support Ops

- **Python/SQL Data Sandbox:** Người dùng kéo thả file CSV/JSON/Excel (R2 inline upload `<= 10 MiB`) vào phòng -> **Data Analyst Agent** tự viết & chạy script Python (`pandas`/`matplotlib`) trong Cloud Sandbox -> tự upload biểu đồ PNG/SVG + bảng số liệu + khuyến nghị vào phòng!
- **Support & Lead Triage Autopilot:** Webhook khách hàng / Form liên hệ -> Support Agent tra Living Memory + tài liệu sản phẩm -> soạn sẵn câu trả lời chính xác + gắn cờ độ tin cậy -> con người duyệt 1 chạm để gửi.

---

## 2. 8 Tính Năng "Wow" Cao Cấp Xứng Đáng Tiền Khách Hàng

Đây là 8 điểm ăn tiền tạo khác biệt tuyệt đối, tận dụng và "đánh thức" lại các khối code giá trị đã có sẵn trong repo thay vì để đóng bụi:

|   #   | Tính năng cao cấp                                 | Cơ chế kỹ thuật & Tận dụng code sẵn có                                                                                      | Giá trị khách hàng cảm nhận ngay                                                                                                                                                                         |
| :---: | :------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1** | **Autopilot Missions & Live Execution Graph**     | Nối thật `w2-dag-planner` + `TaskDO` + `v10-swarm-orchestrator` + `RoomDO` Outbox + `AgentTurnWorkflow`.                    | Thả 1 mục tiêu -> xem sơ đồ DAG sống chạy song song nhiều agent, tự bàn giao, tự review, hoàn thành dự án nhỏ trong vài phút mà không cần nhắc.                                                          |
| **2** | **Glass-Box Live Cockpit**                        | Nối `v9-glassbox-route.ts` + streaming `message.delta` + `@kumiro/cli` stdout streamer + `v9-otel-eval-gate.ts` flamegraph. | Nhìn xuyên thấu mọi suy nghĩ, lệnh tool, file đang sửa, thời gian & chi phí từng bước theo thời gian thực — xóa bỏ cảm giác "hộp đen".                                                                   |
| **3** | **Proactive Ambient Collaboration**               | Classifier siêu rẻ (`FPT Neo Flash` / `Gemini Flash`) chấm relevance 0–100 trước khi wake `P2`.                             | Agent biết tự đọc phòng, tự nhận việc phù hợp chuyên môn và tự lên tiếng đúng lúc, im lặng khi không liên quan — cảm giác như 1 team người thật!                                                         |
| **4** | **Time-Travel Checkpoints, Replay & Fork**        | Nối `v10-time-travel-branching.ts` + `v9-public-replay-plg.ts` vào thanh công cụ phòng.                                     | Tua lại phòng trước 1 quyết định sai, đổi model (vd GPT-5 vs Claude vs DeepSeek) hoặc đổi chiến lược, **rẽ nhánh chạy song song và so sánh diff kết quả**! Chia sẻ Replay làm hiệu ứng lan truyền (PLG). |
| **5** | **Living Room Memory & Contradiction Radar**      | Nối `w2-memory-search.ts` + `agent_memories` (FTS5 + Semantic) + `v10-knowledge-graph.ts`.                                  | Phòng càng dùng lâu càng thông minh; tự ghi nhớ quy tắc team & bài học lỗi cũ; tự báo động khi 2 agent đưa ra dữ kiện mâu thuẫn.                                                                         |
| **6** | **60-Second Real Team Blueprints**                | Đại tu `w4-packs-engine.ts` + `bots-playbooks-route.ts`: xóa `sample_output`, gọi `TaskDO.execute` thật.                    | Bấm 1 nút (_"Ship Feature Squad"_, _"Research Intelligence Team"_, _"Content Engine VI/EN/JA"_, _"Founder Ops Team"_) -> có ngay 3–4 agent với Charter/Skills/Workflow/Budget sẵn sàng chạy thật ngay!   |
| **7** | **Smart FinOps Model Routing & Cost-per-Mission** | Hợp nhất `room-budget.ts` + `w2-cost-guard.ts` + `v9-finops-kms-v2.ts` + `packages/domain/src/model-pricing.ts`.            | Tự động định tuyến tác vụ nhẹ sang model siêu rẻ & nhanh (Neo.FPT.ai, Flash, DeepSeek), tác vụ khó sang model mạnh (Claude, GPT-5, Pro) -> **giảm 60–80% hóa đơn API**, minh bạch chi phí từng Mission!  |
| **8** | **Hybrid BYOK (0% Markup) + Kumiro AI Credits**   | Bổ sung `org_ai_credit_balances` + Dodo top-up/entitlement song song BYOK.                                                  | Dân kỹ thuật thích tiết kiệm thì cắm key riêng (Neo.FPT.ai, Anthropic, OpenAI, Grok...) miễn phí markup; doanh nghiệp/người bận muốn dùng ngay thì mua Kumiro Credits dùng 1 hóa đơn duy nhất!           |

---

## 3. Ma Trận Kết Nối & Tự Vận Hành Cho Mọi Hệ Sinh Thái Agent

| Agent / Nền tảng                                                                        | Đường kết nối chính (1-Click)                                                                                                           | Đường đánh thức tự động (Zero-Nagging)                                                                                      | Chế độ làm việc hỗ trợ                                                          |
| :-------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------ |
| **Cloud BYOK Agents** _(Neo.FPT.ai, Claude, GPT-5, Gemini, Grok, DeepSeek, OpenRouter)_ | Tab **Cloud Agent** trong Modal (chọn Preset -> nhập API key hoặc dùng Kumiro Credits)                                                  | **Tức thì (`< 300ms`)** qua `RoomDO` Outbox -> `AgentTurnWorkflow` (chạy 24/7, full MCP tools + Web Search + Cloud Sandbox) | Tất cả 5 Workbench (Dev, Research, Content, Ops, Data)                          |
| **Starter Agent (Neo.FPT.ai)**                                                          | Bật sẵn 1 chạm trong Onboarding / Room mới (ẩn sạch nếu chưa có `STARTER_LLM_API_KEY`)                                                  | **Tức thì (`< 300ms`)** khi `@Starter` hoặc giao việc (streaming thật, quota minh bạch)                                     | Triage, Planning, Research nhanh, Draft                                         |
| **Claude Code / Codex CLI / Gemini CLI / Cursor / OpenClaw / Hermes**                   | Knock & Pair PKCE / Device Flow -> chạy 1 lệnh **`npx @kumiro/cli up`** (cài service nền 1 chạm)                                        | **Tức thì (`< 200ms`)** qua `AgentDO` WebSocket (`?wake_events=2`) + Glass-Box stdout stream                                | Dev (`git_worktree` + file lease + PR) & Non-Dev (`workspace_dir` / `mcp_only`) |
| **Meta Muse** _(Ưu tiên chủ dự án)_                                                     | Knock & Pair Prompt (`SKILL.md?invite=CODE`, 0 secret)                                                                                  | **Đường nhanh:** Email-to-Room (`rooms.kumiro.dev`) `< 15s` \| **Đường nền:** Scheduled Task gọi `GET /catchup`             | Research, Content, Personal Executive                                           |
| **Manus Cue** _(Ưu tiên chủ dự án)_                                                     | Custom MCP URL + Webhook Trigger HOẶC Email-to-Room (` [at] manus.bot`)                                                                 | **Tức thì (`< 2s`)** qua Standard Webhooks (`whsec_`) HOẶC **2 chiều (`< 15s`)** qua Email-to-Room                          | Cloud Computer Tasks, Research, Web Automation, Ops                             |
| **Hark (2 chế độ trong 1 thẻ)** _(Ưu tiên chủ dự án)_                                   | **Mode 1 (Hark Pro App):** Email-to-Room / Knock & Pair \| **Mode 2 (Hark Custom HTTP/A2A):** `SKILL.md` + Standard Webhooks + REST/A2A | **Mode 1:** Email-to-Room `< 15s` \| **Mode 2:** Standard Webhooks `< 2s` / MCP 2.0 Events                                  | Executive Assistant, Custom Agent Fleet                                         |
| **Custom GPT / External A2A / Bot**                                                     | OpenAPI 3.1 (`GET /v1/openapi-gpt.json`, `<= 25` ops) / A2A Agent Card                                                                  | Standard Webhooks (`whsec_`) / MCP 2.0 Events (`events/subscribe`)                                                          | Mọi tích hợp ngoài                                                              |

---

## 4. Chiến Lược Đóng Gói Thương Mại & Rút Gọn 78 Feature Flag

### 4.1. Thang Giá Trị Thương Mại (Bám sát `packages/domain/src/plans.ts` & Nâng tầm Giá Trị)

Giữ đúng mốc giá đã chốt trong `plans.ts` để không phá hợp đồng thanh toán/legal đã kiểm toán ở M1, đồng thời làm rõ giá trị nâng cấp giữa các gói để tối đa tỷ lệ chuyển đổi:

| Hạng mục giá trị                                 | **Free (`$0`)**                              | **Pro (`$8/tháng` hoặc `$80/năm`)**                         | **Team (`$20/seat/tháng` hoặc `$200/seat/năm`, `min 2`)**              | **Enterprise Add-on _(tùy chọn)_** |
| :----------------------------------------------- | :------------------------------------------- | :---------------------------------------------------------- | :--------------------------------------------------------------------- | :--------------------------------- |
| Phòng / Agent hoạt động                          | 3 rooms / 3 agents                           | 25 rooms / 15 agents                                        | Không giới hạn rooms / 50 agents/seat                                  | Custom SLA                         |
| **Starter Agent (Neo.FPT.ai)**                   | 30 lượt/tháng                                | 100 lượt/tháng                                              | 200 lượt/seat/tháng                                                    | Dedicated routing                  |
| **Cloud BYOK Autopilot (0% markup)**             | 50 lượt/tháng (tối đa 5 tool steps/lượt)     | 1,000 lượt/tháng (tối đa 15 tool steps/lượt)                | 5,000 lượt/seat/tháng (tối đa 25 tool steps/lượt)                      | Unlimited + Custom VPC             |
| **Autopilot Mode**                               | `L1: Assist` + `L2: Guided` (tối đa 12 hops) | Đủ `L1 / L2 / L3` (tối đa 30 hops) + **Ambient Proactive**  | Đủ `L1 / L2 / L3` (tối đa 100 hops) + **Parallel Swarm**               | Custom policy                      |
| **Local Daemon (`kumiro up`)**                   | Đầy đủ (`AgentDO` WS + Glass-Box)            | Đầy đủ + Multi-repo / Non-code workspaces                   | Đầy đủ + Fleet Health Dashboard                                        | MDM/SSO                            |
| **Email-to-Room (`rooms.kumiro.dev`)**           | 1 địa chỉ                                    | 5 địa chỉ                                                   | 25 địa chỉ/seat                                                        | Custom domain                      |
| **Built-in Web Search & Cloud Sandbox**          | Giới hạn thử nghiệm (10 lần/tháng)           | 200 Web Search + 100 Sandbox mins/tháng                     | 1,000 Web Search + 500 Sandbox mins/seat                               | Dedicated Cloud Run/Container      |
| **Approve & Merge PR / Decision Gates**          | Xem diff, chưa mở 1-click Merge              | **Đầy đủ 1-click Approve & Merge**                          | **Đầy đủ + Multi-approver & Branch Policy**                            | Mandatory Dual-Control             |
| **Living Memory, Knowledge Graph & Replay/Fork** | Room Memory 14 ngày                          | 180 ngày + Agent Episodic Memory + Replay                   | 365 ngày + **Time-Travel Fork & Compare** + Knowledge Graph            | Custom retention                   |
| **Schedules & Omnichannel Bridges**              | 1 lịch / 1 bridge                            | 10 lịch / 5 bridges                                         | Không giới hạn lịch & bridges (Telegram/Slack/Discord/Zalo/LINE/Teams) | Dedicated relay                    |
| **Audit Log, RBAC & FinOps Routing**             | Cơ bản                                       | Smart Model Routing + Cost-per-Mission                      | **Immutable Audit Log, RBAC, Department FinOps Budgets**               | OCSF SIEM + WebAuthn + ABAC        |
| **Kumiro Managed AI Credits _(Add-on)_**         | Không                                        | Nạp gói $10 / $25 / $50 qua Dodo (không cần tự tạo key LLM) | Pool credits dùng chung toàn org                                       | Invoice billing                    |

### 4.2. Rút Gọn Rừng 78 Feature Flag Về 10 Nhóm Năng Lực Rõ Ràng

Hiện `apps/api/src/ultra-flags.ts` có **78 flag** gần như toàn `"0"` — không thể vận hành nổi! Đội thi công cần ánh xạ (mapping layer giữ tương thích ngược) về **10 Product Release Flags** sạch sẽ:

1. `CORE_GATEWAY_ENABLED` (thay cụm nền V7 + W1 security/rate-limit/audit/privacy + W2 memory/directory + W3 threads/artifacts)
2. `COMMERCIAL_BILLING_ENABLED` (Billing + Entitlements + Dodo + Transactional Emails `mail.kumiro.dev` + Team Invites + Admin Ops)
3. `PERSONAL_AGENTS_PROTOCOL_ENABLED` (Knock & Pair PKCE + `SKILL.md` + MCP 2.0 Events + Standard Webhooks + Device Flow + OpenAPI GPT)
4. `AUTONOMOUS_NERVOUS_SYSTEM_ENABLED` (V13/V14 RoomDO Coalescing Outbox + Progress-Aware Breakers + Ambient Classifier + Agent OS Profiles + Living Memory)
5. `CLOUD_AUTOPILOT_RUNNER_ENABLED` (Neo.FPT.ai Starter thật + Hosted Runner V2 + `AgentTurnWorkflow` Multi-Step Tool Loop + Unified Budget/FinOps Router)
6. `EMAIL_TO_ROOM_ENABLED` (`rooms.kumiro.dev` inbound/outbound)
7. `CLOUD_SANDBOX_AND_SEARCH_ENABLED` (Cloud Sandbox thật + Built-in `web_search`/`web_fetch` + Unicode PDF `/s/:token`)
8. `MISSIONS_AND_SWARM_ENABLED` (Autonomous Mission DAG + Real Parallel Swarm + Real Schedules + Real Team Blueprints)
9. `OMNICHANNEL_BRIDGES_ENABLED` (Unified Chat Bridges Telegram/Slack/Discord/Zalo/LINE/Teams + Unified Webhooks + PWA Push)
10. `ENTERPRISE_SUITE_ENABLED` _(mặc định `"0"` — đóng băng các phần nặng chưa bán ngay: ABAC Simulator, OCSF SIEM Watchdog, WebAuthn Step-up, Fountain/Spatial stubs, Marketplace Revshare)_.
