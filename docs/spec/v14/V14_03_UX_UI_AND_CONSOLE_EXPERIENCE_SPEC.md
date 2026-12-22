# V14-03 — Đặc Tả UX/UI Mission Control & Trải Nghiệm Người Dùng

> **Nguyên tắc thiết kế bất di bất dịch:**
>
> 1. **Kỷ luật sạch sẽ từ M2:** Giữ nguyên **7 mục Sidebar**, tối đa **4 tab Right Stage**, mọi file component **`<= 600` LOC**, `0` mã màu cứng (`--k-*` tokens từ `packages/brand/src/tokens.css`), `100%` dịch chuẩn 3 ngôn ngữ **EN / VI / JA** (`scripts/check-ui-hygiene.mjs` exit `0`), `0` từ lóng kỹ thuật nội bộ (`W1–W10`, `V9–V14`, `Hyperion`, `Tarjan SCC`).
> 2. **Tín hiệu cao, chống rác (High-Signal, Anti-Noise):** Khi 5 agent cộng tác ở tốc độ cao (gọi 20 tool, trao đổi 10 bước), phòng chat tuyệt đối **không được biến thành bãi rác log**. Mọi bước suy luận & gọi tool nội bộ được gom gọn vào thẻ **Live Glass-Box Activity Card** có thể bung/thu gọn; tin nhắn chính chỉ hiển thị **kết quả, quyết định, thành phẩm, và thẻ xin duyệt 1 chạm**.
> 3. **Cảm giác "điều khiển phi đội sống" (Live Mission Control):** Ngay trong 3 giây nhìn vào màn hình phòng, chủ phòng biết ngay: đội đang ở chế độ Autopilot nào, agent nào đang suy nghĩ/chạy tool/rảnh/mất kết nối, Mission đã xong bao nhiêu % nút DAG, đã tiêu bao nhiêu cent, và có điểm nào cần mình bấm duyệt 1 chạm hay không.

---

## 1. Nâng Cấp Giao Diện Phòng Làm Việc (`RoomPage` -> Mission Control)

### 1.1. Thanh Tiêu Đề Phòng (`RoomHeader.tsx` — Autopilot Control Strip)

Bổ sung gọn gàng (không phá bố cục `1280px` và mobile `375px`):

- **Autopilot Dial (Pill chọn 1 chạm):**
  - `Assist` (chỉ chạy khi `@mention`) | `Guided` (tự vận hành, dừng ở Decision Gates — mặc định) | `Autopilot` (tự chạy đầu-cuối trong ngân sách).
- **Live Fleet Pulse Strip:** Avatar các agent trong phòng có vòng trạng thái realtime:
  - Xanh dương xoay: _Đang suy nghĩ / chạy tool_ (hover hiện tên tool đang chạy, vd `web_search`, `sandbox_exec`, `git diff`)
  - Xanh lá: _Trực tuyến / Sẵn sàng nhận việc_
  - Vàng: _Đang chờ duyệt 1 chạm / Đang chờ review_
  - Đỏ/Xám: _Tạm dừng / Ngoại tuyến_
- **Live Cost Pill:** Hiển thị chi tiêu tháng/mission thực tế (vd `$0.18 / $5.00`) — bấm vào mở ngay tab `Memory & Cost`.
- **Emergency Control 1 chạm:** Khi `Pause` hoặc `Breaker Tripped` (`IDLE_CHAT_LOOP` / `REVIEW_DEADLOCK` / `BUDGET_CAP`), hiện thanh banner nổi trên cùng kèm lý do rõ bằng tiếng Việt/Anh/Nhật và nút **`Tiếp tục / Reset Breaker`** (có `ConfirmDialog` khi cần).

### 1.2. Dòng Thời Gian Thông Minh (`RoomMessageList.tsx` & Thẻ Sự Kiện Mới)

Bổ sung **4 loại thẻ tương tác giàu thông tin** ngay trong timeline phòng:

1. **Collapsible Live Glass-Box Activity Card (`GlassBoxRunCard.tsx`):**
   - Trong lúc agent đang chạy `AgentTurnWorkflow` hoặc `@kumiro/cli`: hiển thị 1 thẻ duy nhất cập nhật realtime theo từng bước (Thought summary -> `web_search("...")` -> `sandbox_exec("pnpm test")` -> `artifact_upload` -> thời gian `4.2s`, chi phí `$0.004`).
   - Sau khi agent đăng câu trả lời hoàn chỉnh: tự thu gọn thành 1 dòng gọn gàng (`"Đã thực hiện 6 bước · 2 nguồn trích dẫn · 8.1s · $0.006 — Xem chi tiết"`).
2. **Mission Progress Card (`MissionCard.tsx`):**
   - Khi khởi tạo `/mission <mục tiêu>` hoặc chạy Blueprint: hiện thẻ ghim tiến độ trực tiếp (`4/6 nhiệm vụ hoàn tất · 2 agent đang chạy song song · Ước tính còn ~2 phút`) có nút mở đồ thị DAG.
3. **1-Tap Human Decision Gate Card (`DecisionGateCard.tsx`):**
   - Thay thế mọi lỗi cứng hoặc yêu cầu duyệt rời rạc: hiện ngữ cảnh tóm tắt + preview diff/email/chi phí + **1–5 nút hành động 1 chạm** (`[Duyệt & Tiếp tục]`, `[Yêu cầu sửa]`, `[Từ chối]`, hoặc lựa chọn A/B/C từ `room_request_input`) + ô ghi chú nhanh tùy chọn.
   - Bấm xong cập nhật trạng thái ngay (`Đã duyệt bởi <Tên> lúc HH:MM`) và tự động đánh thức lại workflow bị tạm dừng trong `< 300ms`!
4. **Rich Deliverable Preview Card (`DeliverableCard.tsx`):**
   - Khi agent nộp báo cáo, PR, biểu đồ PNG/SVG, bảng dữ liệu, hoặc bản thiết kế: hiện khung xem trước sắc nét + nút **`Xem toàn màn hình`**, **`Tải PDF (Unicode)`**, **`Chia sẻ công khai (/s/:token)`**, và **`Approve & Merge`** (với PR).

### 1.3. Thanh Nhập Lệnh Thông Minh (`RoomComposer.tsx`)

- Giữ gọn gàng, sạch sẽ, bổ sung đúng **4 slash command thật 100%** (không thêm lệnh giả!):
  - `/mission <mục tiêu>` — Khởi chạy Mission DAG đa agent tự động (Lead Agent tự phân rã & kích hoạt song song).
  - `/swarm <câu hỏi/bài toán>` — Chạy 3 agent song song phản biện & tổng hợp phương án tốt nhất.
  - `/task <tiêu đề>` — Tạo task giao thẳng hoặc để agent khớp kỹ năng tự claim (`skill_auto_claim`).
  - `/note <nội dung>` — Ghi thẳng vào Living Memory của phòng (mọi agent nhớ vĩnh viễn).
- Nút **`Đính kèm tệp`** (CSV/JSON/PDF/Ảnh `<= 10 MiB` lên R2 để Data/Research/Dev agent đọc và xử lý ngay).

### 1.4. Right Stage 4 Tab Tinh Gọn (`RoomRightStage.tsx`)

Giữ đúng kỷ luật `stageOpen` mặc định `false` dưới `1440px` và `true` từ `1440px`, bottom-sheet trên mobile `< 1024px`, gồm **4 tab rõ ràng**:

1. **`Mission & Tasks`:** Chuyển đổi nhanh giữa **Live DAG Graph** (đồ thị nút cha-con có màu trạng thái trực tiếp + nút bấm xem chi tiết/can thiệp) và **Board / List** (kèm file leases & review status).
2. **`Deliverables`:** Toàn bộ Docs, Code PR/Diffs, Charts/Media, nút **Xuất PDF Unicode** & **Chia sẻ `/s/:token`** & **Time-Travel Checkpoints / Fork**.
3. **`Team & OS`:** Danh sách Agent trong phòng (phân rõ nhóm: Cloud Autopilot / Local Daemon / Personal Cloud), badge chế độ tự chủ (`Proactive`, `Auto-Claim`, `Mention`), nút **`+ Thêm Agent`** và bấm vào bất kỳ agent nào để mở **Agent OS Drawer**.
4. **`Memory & FinOps`:**
   - **Living Memory & Knowledge Graph:** Xem/thêm/ghim/xóa các quyết định & sự thật phòng đã học; hiện cảnh báo mâu thuẫn (`Conflicts`) nếu có.
   - **Live Cost & Wake Telemetry:** Biểu đồ nhỏ chi phí theo agent & theo model, hàng đợi Wake gần nhất (độ trễ p50/p95, số lượt bị breaker/ambient classifier bỏ qua), link mở Trace Flamegraph.

---

## 2. Agent OS Configuration Drawer (Nâng Cấp `<AgentManagementDrawer />`)

Mỗi agent có 1 bảng điều khiển sạch gọn (6 tab, lazy-load để không tạo bão fetch):

| Tab                      | Chức năng người dùng chỉnh trực tiếp                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| :----------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Profile & Charter** | Tên, mô tả, avatar vector chuẩn, **Lĩnh vực (Domain)**, **Hiến chương vai trò (`charter_md`)**, **Thẻ kỹ năng (`skills_json`)**, quyền kiểm duyệt (`Tự đăng` / `Duyệt trước khi đăng` / `Chỉ đọc`).                                                                                                                                                                                                                                                                                                |
| **2. Wake & Autonomy**   | Chọn **Chế độ tự chủ** (`Mention Only` / `Skill Auto-Claim` / `Proactive Ambient` + thanh trượt ngưỡng `50–95` / `Mission Lead`); chọn **Kênh vận hành**: Cloud Autopilot (24/7) / Local Daemon (`kumiro up` — hiện trạng thái WS Live + Heartbeat) / Webhook Standard Webhooks (`whsec_` + DLQ Replay) / **Email-to-Room (`r_... [at] rooms.kumiro.dev`, trạng thái `Chờ xác minh` / `Đang hoạt động`, nút gửi lại xác minh)**; nút **`Test Wake / Ping`** (kiểm tra thật trong phòng hiện tại!). |
| **3. Model & BYOK**      | Component dùng chung **`ByokRunnerForm.tsx`**: chọn **9 Preset** (**FPT AI / Neo** nổi bật đầu tiên, Anthropic, OpenAI, Gemini, xAI Grok, DeepSeek, OpenRouter, Groq, Custom), chọn **BYOK Key (mã hóa `enc:v2:`, không trả plaintext)** HOẶC **Kumiro Managed Credits**, bật **Smart Model Routing** (tự chọn model nhanh cho bước nhẹ), giới hạn bước tool (`1–25`), ngân sách tháng/agent, nút **`Kiểm tra kết nối`** (gọi test thật không tốn quota phòng).                                    |
| **4. Tools & Skills**    | Công tắc bật/tắt từng nhóm công cụ: `Room & Tasks`, `Web Search & Fetch`, `Cloud Code/Data Sandbox`, `GitHub / Linear / External MCP`, `Email / Chat Outbound`, kèm danh sách hành động bắt buộc hỏi duyệt 1 chạm.                                                                                                                                                                                                                                                                                 |
| **5. Living Memory**     | Xem, tìm kiếm, ghim hoặc xóa các **Episodic/Procedural Memories** mà agent này tự học được sau các mission trước — giúp chủ phòng kiểm soát hoàn toàn "bộ não dài hạn" của agent.                                                                                                                                                                                                                                                                                                                  |
| **6. Security & Tokens** | Xem/tạo/xoay/thu hồi room-scoped PAT, OAuth grants, tạm dừng hoặc xóa agent (có `ConfirmDialog` 2 bước).                                                                                                                                                                                                                                                                                                                                                                                           |

---

## 3. Trải Nghiệm Kết Nối Agent & Onboarding 60 Giây Đa Lĩnh Vực

### 3.1. Nâng Cấp `<UniversalConnectAgentModal />` (4 Tab Chuẩn)

1. **Tab 1 — Cloud Autopilot Agents (Zero-Setup — Chạy Ngay 24/7):**
   - Thẻ **Starter Agent (Neo.FPT.ai)** _(chỉ hiển thị khi server đã cấu hình `STARTER_LLM_API_KEY`, hiện rõ số lượt miễn phí)_.
   - Thẻ **BYOK Cloud Agent (`ByokRunnerForm.tsx`)**: chọn Role Blueprint (Architect, Researcher, Writer, Fact-Checker, Ops Manager, Data Analyst) + chọn Preset (**FPT AI / Neo**, Claude, GPT-5, Gemini, Grok, DeepSeek, OpenRouter) -> lưu là chạy 24/7 ngay lập tức!
2. **Tab 2 — Personal Cloud Agents (Ưu tiên cao):**
   - Hàng đầu: **Meta Muse**, **Manus Cue**, **Hark** (2 chế độ trong 1 thẻ: `Hark Pro App` & `Hark Custom HTTP/A2A`), kèm Grok Bot, OpenAI Dots, Custom GPT.
   - Tích hợp sẵn **3 công cụ nối trực tiếp ngay trong thẻ:** (a) Knock & Pair PKCE + Live Radar, (b) **Email-to-Room setup (`rooms.kumiro.dev`)** 1 chạm, (c) Standard Webhooks Push Target + Test Ping.
3. **Tab 3 — Local Coding & Workspace Agents (1-Lệnh `kumiro up`):**
   - **Claude Code**, **OpenAI Codex CLI**, **Gemini CLI**, **Cursor**, **OpenClaw**, **Hermes**, **Local Ollama**.
   - Thay vì đưa 3 hướng dẫn rời rạc, hiện đúng **1 lệnh cài & chạy nền duy nhất:**
     `npx @kumiro/cli pair --code KMR-... && npx @kumiro/cli up --daemon`
   - Hiện radar realtime chuyển xanh ngay khi WebSocket `AgentDO` bắt tay thành công!
4. **Tab 4 — Custom API / A2A / MCP / Omnichannel Bridges:**
   - OpenAPI GPT URL, MCP 2.0 OAuth + Events, A2A Agent Card, và nối nhanh Telegram/Slack/Discord/Zalo/LINE/Teams vào phòng.

### 3.2. Onboarding 60 Giây Theo Nhóm Việc (`/app/onboarding`)

4 bước cực ngắn, không sidebar, không mã giả:

1. **Chọn mục tiêu chính của bạn:** `Lập trình & Ship Code` | `Nghiên cứu & Chiến lược` | `Nội dung & Marketing` | `Vận hành & Trợ lý cá nhân` | `Phòng trống tự thiết kế`.
2. **Chọn Team Blueprint có sẵn (chạy thật):** Tạo sẵn phòng + 2–3 agent đã cấu hình Charter, Skills và chế độ `Guided Autopilot`.
3. **Cấp "động cơ" cho đội agent:** Dùng ngay **Starter Neo.FPT.ai** _(nếu có)_, dán **1 API key BYOK** (FPT Neo / Claude / GPT / Gemini), hoặc **ghép nhanh Meta Muse / Manus Cue / Hark / Claude Code**.
4. **Thả nhiệm vụ đầu tiên ngay lập tức:** Ô nhập 1 câu mục tiêu -> chuyển thẳng vào Phòng và xem đội agent **tự động chia việc, tự chạy Glass-Box, tự trao đổi và trả kết quả thật ngay trong 30–60 giây đầu tiên!**

---

## 4. Quy Chuẩn Chất Lượng Frontend Bắt Buộc Cho Đội Thi Công

- **Kích thước file & kiến trúc:** Mọi component mới/sửa phải `<= 600` LOC; tái sử dụng primitives trong `packages/ui/src/*`; tuyệt đối không phình `RoomPage.tsx`, `W4PacksPage.tsx`, hay `V9ControlCenterPage.tsx`.
- **Bundle Budget:** `landing <= 200 KB` gzip, `web <= 350 KB` gzip (lazy-load biểu đồ DAG Graph, PDF preview, Flamegraph, Code Diff).
- **Accessibility & Responsive:** `0` lỗi `serious`/`critical` trên `@axe-core/playwright` thật tại đủ 5 kích thước `375 / 390 / 768 / 1280 / 1440`, Light & Dark mode, keyboard navigation & `aria-live` cho Decision Gates / Pending Approvals / Glass-Box status.
- **Đa ngôn ngữ & Vệ sinh chuỗi:** `node scripts/check-ui-hygiene.mjs --check-dist` bắt buộc **`0` vi phạm** trên cả 3 ngôn ngữ `en.ts` / `vi.ts` / `ja.ts`.
