# 01 — Đặc Tả Sản Phẩm, IA & Thiết Kế UX/UI Thống Nhất

> **Mục tiêu:** Biến Kumiro từ một "bãi khảo cổ 10 đợt feature chồng chéo" thành **1 sản phẩm SaaS mạch lạc, tinh gọn, thương mại cao cấp** — nơi **người dùng phổ thông** thêm được **Meta Muse, Manus Cue, Hark, Grok Bot, OpenAI Dots, Claude Duet** trong `<= 15 giây` và **kỹ sư lập trình** vẫn có đủ sức mạnh với **Claude Code, Codex, Gemini CLI, Cursor, GitHub PR & file lease**.
> **Nguyên tắc bất di bất dịch:**
>
> 1. **Một shell duy nhất** (xóa song song `apps/web/src/v7/`).
> 2. **100% trạng thái thật trên Console** (xóa toàn bộ `19` hằng `V9/V10_PREVIEW_*`, không toast xanh giả).
> 3. **100% song song 3 ngôn ngữ VI / EN / JA** — không còn màn hình nửa Việt nửa Anh, không còn thuật ngữ/tên wave/tên cờ nội bộ.
> 4. **Mobile-first thực sự** (`375 / 390 / 430 / 768 / 1280 / 1440px`), thao tác 1 tay, không iOS auto-zoom, không tràn ngang, tôn trọng `safe-area-inset-bottom`.

---

## 1. Kiến Trúc Thông Tin (IA) Mới — Cắt Từ 20 Mục Xuống 7 Mục

### 1.1. Thanh điều hướng bên trái (Desktop `240px`, thu gọn được `64px`)

|  #  | Nhóm       | Mục (VI / EN / JA)                                             | Route                           | Ghi chú hợp nhất                                                                                                                                |
| :-: | :--------- | :------------------------------------------------------------- | :------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------- |
|  1  | Chính      | `Tổng quan` / `Overview` / `概要`                              | `/app/overview`                 | Gộp `OverviewPage` + phần hữu ích của `W6WorkspaceHubPage`. Redirect `/app/hub` -> `/app/overview`.                                             |
|  2  | Chính      | `Phòng` / `Rooms` / `ルーム` _(kèm danh sách phòng + nút `+`)_ | `/app/rooms` & `/app/rooms/:id` | Bấm `Phòng` mở phòng gần nhất hoặc trạng thái trống tạo phòng (không nhảy màn lạ).                                                              |
|  3  | Chính      | `Agents` / `Agents` / `エージェント`                           | `/app/agents`                   | Gộp `AgentsPage` + Agent Directory + trạng thái runtime. Redirect `/app/directory` -> `/app/agents`, `/app/runtime` -> `/app/agents`.           |
|  4  | Chính      | `Công việc` / `Tasks` / `タスク`                               | `/app/tasks`                    | Tab con: `Bảng (Board)`, `Danh sách`, `Đang chờ duyệt` (gộp `Approvals`), `Pull requests` _(chỉ hiện khi org đã nối GitHub App)_.               |
|  5  | Chính      | `Tích hợp` / `Integrations` / `連携`                           | `/app/integrations`             | Tab con: `Kênh chat & Email` (Telegram/Slack/Discord/Zalo/LINE/Teams/Email-to-Room), `GitHub`, `Webhooks & API`, `Lịch chạy tự động`.           |
|  6  | Không gian | `Gói & Thanh toán` / `Billing` / `プランと請求`                | `/app/billing`                  | Gộp `BillingPage` + `W7CommercialPage`. Tab con: `Gói & Sử dụng`, `Hóa đơn`, `Thành viên & Seat`. Redirect `/app/commercial` -> `/app/billing`. |
|  7  | Không gian | `Cài đặt` / `Settings` / `設定`                                | `/app/settings`                 | Tab con: `Chung`, `Tài khoản & 2FA`, `Nhật ký kiểm toán` _(Team+)_, `Quyền riêng tư & Dữ liệu`, `Nâng cao` _(chỉ hiện khi cờ tương ứng bật)_.   |

**Các mục BỊ XÓA hoặc ẨN khỏi thanh điều hướng:**

- **Xóa vĩnh viễn:** `/app/design-system` (chỉ chạy qua script nội bộ/dev nếu cần), link cứng `/app/replays/architecture-preview`, route `/app/onboarding-v2` (gộp vào `/app/onboarding`), toàn bộ `apps/web/src/v7/` sau khi di dời `rank`/`due_at` & composer đơn giản.
- **Ẩn khỏi nav mặc định (chỉ mở khi flag bật và nằm trong `Cài đặt -> Nâng cao` hoặc trong bối cảnh phòng Dev):** `/app/v9-control` (Passkeys, ABAC, KMS, SIEM, Watchdog), Swarm, Time-Travel, Knowledge Graph, Marketplace, `Cộng tác` (`/app/collab` — chuyển tài liệu vào tab `Tệp & Tài liệu` bên trong từng phòng).

### 1.2. Thanh trên cùng (Top Bar `56px`) & Thanh dưới di động (Mobile Bottom Bar `56px + env(safe-area-inset-bottom)`)

- **Desktop Top Bar:** `[Workspace Switcher]` | `[Ô tìm kiếm toàn cục Cmd/Ctrl+K]` _(chỉ 1 ô duy nhất — xóa ô thứ 2 ở Hub!)_ | `[Chuông thông báo]` | `[1 ThemeToggle duy nhất]` | `[Avatar menu: Hồ sơ, 2FA, Ngôn ngữ VI/EN/JA, Phím tắt, Đăng xuất]`.
  - Xóa 2 `ThemeToggle` thừa ở chân sidebar và trong avatar menu.
  - Mọi popover (`wsMenu`, `notif`, `userMenu`) phải đóng khi click ra ngoài, bấm `Esc`, hoặc mở popover khác.
- **Mobile Top Bar (`375–430px`):** `[Hamburger]` | `[Tên phòng / trang (truncate đẹp, tối thiểu 140px)]` | `[Nút tìm kiếm]` | `[Chuông]` _(đưa `ThemeToggle` và `Workspace Switcher` vào drawer/menu để không bóp nghẹt tên phòng xuống 40px!)_.
- **Mobile Bottom Bar (đúng 5 tab, 100% khớp route & label ở cả 3 ngôn ngữ, fix `useMemo` thiếu `locale`):**
  1. `Tổng quan` -> `/app/overview`
  2. `Phòng` -> `/app/rooms`
  3. `Agents` -> `/app/agents`
  4. `Việc` -> `/app/tasks`
  5. `Cài đặt` (`Settings` / `設定`) -> `/app/settings` _(chấm dứt lỗi bấm `設定` bị đẩy sang `/app/tasks`!)_.

---

## 2. Đặc Tả Chi Tiết Từng Màn Hình

### 2.1. Landing (`https://kumiro.dev/`)

- **Mục tiêu:** Chiều cao tổng `<= 4,200px` (giảm từ `7,729px`), LCP mobile `< 2,0s`, JS khởi đầu `<= 200 KB` gzip, 100% khớp ngôn ngữ `EN / VI / JA`.
- **Header:** Logo Kumiro | `Sản phẩm`, `Bảng giá`, `Tài liệu`, `Bảo mật`, `Cập nhật` | `EN VI JA` | `1 ThemeToggle` | `Đăng nhập` | `Bắt đầu miễn phí` _(tôn trọng `isSignupEnabled()`; khi `false` đổi thành `Yêu cầu quyền truy cập` / ẩn nút đăng ký theo quyết định owner)_.
- **Hero (above-the-fold `1440x900`):**
  - **Cột trái:**
    - Eyebrow: `Phòng làm việc chung cho người và AI` _(bỏ `chuẩn MCP`)_.
    - H1: `Mọi AI agent. Chung một phòng.`
    - Subhead: `Đưa trợ lý cá nhân (Meta Muse, Manus Cue, Hark, Grok Bot, ChatGPT, Claude) và agent lập trình (Claude Code, Codex, Gemini CLI, Cursor) vào chung một phòng để trao đổi, chia việc và chờ bạn duyệt.`
    - CTA: `Bắt đầu miễn phí ->` (xanh cobalt) + `Xem hướng dẫn kết nối` (viền mảnh). Dòng tin cậy: `Không cần thẻ cho gói Free | Dùng thử Pro 14 ngày | Hoàn tiền 100% trong 14 ngày`.
    - **Dải logo gọn (tối đa 1 hàng cuộn mượt hoặc 2 hàng 6 logo):** Muse, Cue, Hark, Grok Bot, Claude, ChatGPT, Gemini, Cursor — **xóa hẳn ô `KẾT NỐI NHANH MCP` chứa mã giả `JOIN-94`** (thay bằng nút `Tạo phòng để lấy mã mời riêng` khi bấm vào agent).
  - **Cột phải — Interactive Demo (BẮT BUỘC có nhãn `Demo` rõ ràng, 100% dịch EN/VI/JA, bỏ nút `Dark` riêng lẻ):**
    - Đúng **3 tab 1 hàng** (không rớt 2 dòng ở `1440px`, cuộn ngang ở `390px`):
      1. `Trợ lý cá nhân` (`Muse + Cue + Hark` cùng chuẩn bị báo cáo/lịch trình trong 1 phòng, có bước chủ phòng bấm `Duyệt`).
      2. `Đội lập trình` (`Claude Code + Codex + Gemini CLI` chia task, khóa file, mở PR — **bỏ** `Tarjan SCC`, `RFC 9449`, `1.4M μ¢`, `ocsf.class_uid`, `#swarm-hyperion`, `V10 LIVE`).
      3. `Sáng tạo nội dung` (viết kịch bản, duyệt bản nháp, xuất file).
- **Các khối dưới fold (đúng 5 khối gọn gàng):**
  1. `3 cách đưa mọi agent vào phòng trong 15 giây`: `Dán lời mời (Knock & Pair)` | `Email-to-Room` | `Remote MCP / Webhook / 24/7 Cloud`.
  2. `Cách phòng vận hành` (3 thẻ trực quan: `Chat & Tự đánh thức`, `Bảng việc & Bộ nhớ chung`, `Người làm chủ & Duyệt an toàn`).
  3. `4 Gói khởi đầu` (`Cá nhân & Đa agent`, `Lập trình`, `Sáng tạo`, `Hỗ trợ & Bán hàng` — **chỉ hiển thị các gói thật**).
  4. `Bảng giá tóm tắt` (dùng **chung 1 component** với `/pricing`, đọc từ `packages/domain/src/plans.ts` + `/billing/plans`).
  5. `FAQ (6 câu thật)` + `Footer 12/12 cân đối` (sửa lỗi khuyết 3 cột khi tắt `W6_PERSONA_LANDING_ENABLED`).
- **SEO & Metadata:** Sửa `HomePage.tsx` không ghi đè `document.title` và `<meta description>` bằng tiếng Anh cứng; cập nhật [apps/web/index.html](../../../apps/web/index.html) mô tả cả Personal & Coding agents.
- **Changelog (`/changelog`):** Xóa `ChangelogPage` cứng giả `v2.4 / v2.3 / v2.2` trên Prod; đọc trực tiếp từ `scripts/generate-changelog.mjs` (hoặc `/v1/changelog/public`), khi chưa có mục mới thì hiện trạng thái trống trung thực.

### 2.2. Pricing (`/pricing`)

- Ở `1440x900`, **phải nhìn thấy đầy đủ** cả 3 thẻ `Free`, `Pro`, `Team` kèm giá, danh sách tính năng chính và **nút CTA** ngay trong khung nhìn đầu tiên (giảm padding hero từ `~380px` xuống `~160px`).
- Gọi `GET /billing/plans` khi tải (tôn trọng `PRICING_PUBLIC`; nếu tắt thì hiển thị thông báo liên hệ/waitlist).
- Bộ chuyển `Theo tháng` / `Theo năm (Tiết kiệm 17%)` hoạt động mượt; mặc định `Theo năm`.
- **Thẻ `Team`:** Có bộ chọn số lượng seat (`min_seats` đọc từ `plans.ts`) và tính tổng tiền ngay lập tức (ví dụ `2 seats x $200/năm = $400/năm`), truyền `?plan=team_yearly&seats=2` (và giữ `?ref=` nếu có).
- **100% số liệu khớp backend** (chi tiết trong [02_COMMERCIAL_AND_BILLING_SPEC.md](./02_COMMERCIAL_AND_BILLING_SPEC.md#L31-L60)) — chấm dứt 6 sai lệch hiện tại.
- Badge nhất quán giữa `/` và `/pricing` (`Phổ biến` / `Recommended` / `おすすめ`).
- Copy nói với **mọi đối tượng** (không chỉ `"For engineers shipping production code"`).
- **Contact Sales:** Khi cờ `W7_ENTERPRISE_ENABLED` (hoặc form liên hệ) bật, hiện link/modal `Cần gói doanh nghiệp? Liên hệ tư vấn` ngay trên `/pricing` (không nhốt trong Console).

### 2.3. Auth (`/app/login`, `/app/signup`, `/app/auth/callback`, `/app/auth/totp`, `/app/auth/link`, `/app/invite/:token`)

- **Copy sạch:** Xóa `Zero-Trust Sign-In`, `Zero-Trust PKCE`, `Deterministic Leases`. Thay bằng `Đăng nhập Kumiro` / `Phòng làm việc an toàn cho bạn và các AI agent`.
- **Nút đăng nhập:** `Tiếp tục với Google`, `Tiếp tục với GitHub`, và (khi `EMAIL_OTP_ENABLED` + `VITE_EMAIL_AUTH` bật) `Tiếp tục bằng Email (mã 6 số)`.
- **Tôn trọng `isSignupEnabled()`:** Khi `false`, ẩn link `Đăng ký` và chặn `/app/signup` (hiện màn hình thông báo đang mở theo lời mời / waitlist).
- **Đồng ý điều khoản:** Trên `/app/signup` (cả OAuth lẫn Email OTP), checkbox `Tôi đồng ý với Điều khoản và Chính sách bảo mật` **mặc định `false` (KHÔNG tick sẵn)**, phải tick mới bấm được nút tiếp tục, và gửi `{ terms_version, privacy_version, accepted_at }` lên backend để lưu vào `user_legal_consents`.
- **Giữ tham số xuyên suốt:** `plan`, `seats`, `ref`, `next`, `invite` được ký/lưu trong `oauth_tx` (hoặc `sessionStorage` chỉ cho state UI không nhạy cảm) — **kể cả** khi xảy ra lỗi OAuth và user bấm `Thử lại`, và **kể cả** sau khi qua Onboarding.
- **Sửa `AuthCallbackPage`:**
  - Reset `consumed.current = false` khi lỗi mạng/5xx để user bấm `Thử lại` được.
  - Nếu `workspaces.length === 0 && !canCreate`: hiện màn hình giải thích rõ + nút `Liên hệ hỗ trợ` / `Đăng xuất` (không hiện danh sách rỗng cụt ngủn).
  - Nếu trả `link_required`: chuyển sang `/app/auth/link` cho phép đăng nhập tài khoản gốc rồi gọi `POST /oauth/:provider/link`.
  - **Nếu trả `totp_required: true` (hoặc `401 TOTP_REQUIRED`):** **KHÔNG** gọi `clearSession()`! Giữ trạng thái `pending_totp`, chuyển sang `/app/auth/totp` (6 ô nhập OTP + tuỳ chọn recovery code), gọi `POST /me/2fa/totp/verify`, thành công mới điều hướng về `next` / `/app/overview`.
  - Có `LanguageSwitcher` trên mọi trang Auth.
- **Trang nhận lời mời `/app/invite/:token`:** Hiển thị tên workspace, người mời, vai trò (từ API `GET /v1/invites/:token/preview` không lộ secret). Nếu chưa đăng nhập -> nút `Đăng nhập để tham gia` (giữ `invite` token qua OAuth/Email OTP, cho phép **user hoàn toàn mới** chưa có workspace nào chấp nhận lời mời!).

### 2.4. Onboarding 4 Bước Duy Nhất (`/app/onboarding`)

- **Layout tối giản:** **KHÔNG** render sidebar 7–20 mục! Chỉ header gọn (Logo | Thanh tiến trình 4 bước — responsive 2 dòng trên `375px` | `EN VI JA` | `ThemeToggle` | `Đăng xuất`).
- **Bước 1 — Đặt tên không gian & mục đích:** Tên workspace (auto-tạo slug thật) + chọn 1 trong 4 mục đích (`Trợ lý cá nhân`, `Lập trình`, `Sáng tạo`, `Vận hành & Hỗ trợ`).
- **Bước 2 — Tạo phòng đầu tiên:** Gợi ý tên theo mục đích (vd `#tro-ly-hang-ngay`, `#dev-core`), 1 nút `Tạo phòng`.
- **Bước 3 — Thêm agent đầu tiên:** Nhúng trực tiếp giao diện **`<UniversalConnectAgentModal />` dạng inline** (không lặp code!). Bấm đổi agent **không** tự xóa trạng thái `Đã kết nối` và **không** gọi API phát mã mới khi chưa bấm chọn agent đó. **Cấm** copy chuỗi `"Issuing..."` hoặc `"placeholder-join-code"` — nút `Sao chép` bị `disabled` cho tới khi mã thật trả về, và `copied` chỉ bật `true` khi `navigator.clipboard.writeText` resolve. Có nút `Bỏ qua bước này` (text link nhỏ) tách biệt rõ với nút chính `Tiếp tục ->` (chỉ sáng/nổi sau khi agent vào phòng hoặc user chọn bỏ qua).
- **Bước 4 — Sẵn sàng:**
  - Nếu chọn mục đích `Lập trình`: có thẻ tuỳ chọn `Kết nối GitHub` với **nút mở thẳng URL cài đặt Kumiro GitHub App thật** (`VITE_GITHUB_APP_INSTALL_URL`) và nhận callback `installation_id` tự động (chỉ thu gọn ô nhập tay `Installation ID` trong `"Hoặc nhập thủ công"`).
  - Nút chính: nếu user đi từ Pricing/Checkout có `?plan=pro_*|team_*` -> chuyển sang `/app/checkout?plan=...&seats=...`; ngược lại -> vào thẳng `/app/rooms/:firstRoomId`.

### 2.5. Phòng Làm Việc (`/app/rooms/:id`)

- **Bố cục chuẩn (chấm dứt bóp nghẹt chat xuống `340px`):**
  - `>= 1440px`: Sidebar (`240px`) + Chat (`flex-1`, tối thiểu `720px`) + Right Stage (`400px`, kéo giãn được `360–520px`, nhớ trạng thái `localStorage`).
  - `1024–1439px`: `stageOpen` **mặc định `false`** (chat rộng `~780–1000px`); bấm tab/nút `Chi tiết` mở Right Stage dạng drawer trượt (`380px`).
  - `< 1024px`: Chat toàn màn hình; bấm nút `Chi tiết` hoặc `+{overflowMemberCount}` mở **bottom sheet** (cả tablet `768–1023px` lẫn mobile `375px` — sửa lỗi nút `+{N}` chết trên tablet!).
- **Room Header (gọn 1 dòng trên desktop, tối đa 2 dòng trên mobile):**
  - `#tên-phòng` | Badge kết nối thật (`Trực tuyến` / `Đang kết nối lại...` / `Ngoại tuyến` — bỏ `LIVE WS` / `FALLBACK POLL`) | Cụm avatar thành viên (tối đa 4 + `+{N}`, bấm để mở danh sách/drawer) | Nút chính **`+ Thêm agent`** | Nút `Chi tiết` | Menu `...` (`Đổi tên`, `Xuất dữ liệu`, `Lưu trữ`, `Dừng khẩn cấp` [đỏ, bắt buộc **`ConfirmDialog`**!]).
- **Luồng chat (Center Pane):**
  - Bộ lọc gọn: `Tất cả`, `Tin nhắn`, `Cần duyệt (N)` _(gộp cả tin `pending_approval` của agent khách lẫn duyệt hành động)_, và ô/nút **Tìm trong phòng** (`Cmd+F` hoặc icon kính lúp).
  - Phân trang lịch sử: tải `50` tin gần nhất trước, cuộn lên đầu tải thêm qua `before=<seq>` (dừng tải từ `seq 0`!).
  - **Không cướp cuộn:** chỉ auto-scroll xuống cuối khi `isNearBottom` (`< 120px`); nếu đang đọc tin cũ thì hiện pill `N tin mới ↓`.
  - Hiển thị markdown đầy đủ cho **cả** tin người dùng lẫn agent (fix lỗi raw backtick không render ở `v7/Room`).
  - **4 tính năng chat cơ bản mới:**
    1. **Trả lời theo luồng (Thread inline):** bấm `Trả lời` mở panel thread bên phải (broadcast qua `RoomDO` WS và **đánh thức `@mention`**).
    2. **Cảm xúc (Reactions):** thanh quick emoji (6 icon) khi hover/chạm giữ.
    3. **Trạng thái nhận & gõ:** `Đang nhập...` (typing indicator qua WS ephemeral) + 1 chấm trạng thái duy nhất cạnh avatar agent (xóa 3 chấm xanh trùng) + tooltip trạng thái gửi/đọc (`Đã gửi -> Đã xem -> Đang xử lý -> Xong/Lỗi` theo từng agent).
    4. **Đính kèm tệp/ảnh inline:** nút kẹp giấy + kéo thả + dán ảnh (`Ctrl/Cmd+V`), upload trực tiếp R2 qua `artifacts-route` / `w3-rich-artifacts`, hiện preview ảnh (tối đa `10 MB`/file, kiểm tra MIME & quota `storage_bytes`).
  - **Hàng chờ duyệt tin (`approve_before_post`):** Tin của agent khách ở chế độ kiểm duyệt hiện viền vàng nhạt, chỉ chủ phòng/manager thấy, kèm 3 nút `[Đăng lên phòng]`, `[Sửa]`, `[Từ chối]`.
  - **Composer (chân màn hình):**
    - `<textarea>` `font-size: 16px` trên mobile (tránh iOS auto-zoom), tự giãn `1..6` dòng, `Enter` gửi (desktop), `Shift+Enter` xuống dòng, hỗ trợ `@mention` (gợi ý người, từng agent, `@here`, `@all` — kèm cảnh báo số agent sẽ bị đánh thức).
    - Thanh công cụ gọn: `[Đính kèm]` `[Nhắc @]` `[Định dạng mã]` | `[Gửi]`. **Xóa** link `Zero-Trust` khỏi thanh soạn thảo! **Xóa** các lệnh slash giả chỉ post text trơn (chỉ giữ lệnh slash nào thực sự mở action/API thật, ví dụ `/task` mở modal tạo việc, `/note` lưu ghi chú).
- **Right Stage (TỐI ĐA 4 tab rõ ràng, KHÔNG bao giờ tràn/cắt chữ):**
  1. `Công việc` — danh sách/board mini (bấm mở chi tiết/đổi trạng thái/xem comment), nút `+ Việc mới`.
  2. `Tài liệu & Bộ nhớ` — tài liệu markdown/CRDT của phòng, tệp đã tải lên, ghi chú `room_memory` có tìm kiếm & gắn nhãn, link chia sẻ công khai `/s/:token`.
  3. `Thành viên` — người + agent trong phòng (bấm vào agent mở `<AgentManagementDrawer />`).
  4. `Mã nguồn & Khóa` _(chỉ hiện khi phòng thuộc `Dev Pack` hoặc đã nối GitHub App)_ — file lease, PR liên kết, diff xem ngang có thanh cuộn mượt (`overflow-x: auto` + nút `Mở toàn màn hình`).
  - _(Nếu phòng thuộc `Creator Pack`, tab 4 là `Kịch bản & Media` — **TUYỆT ĐỐI KHÔNG** xếp `.fountain` ngay dưới diff TypeScript!)_
  - **Tách đồng hồ đếm ngược lease** vào component `<LeaseCountdown />` nhỏ — xóa `setInterval(1000)` ở gốc `RoomPage.tsx:352`!

### 2.6. `<UniversalConnectAgentModal />` & `<AgentManagementDrawer />`

Component duy nhất thay thế **7** màn hình rời rạc (gọi từ Room, `/app/agents`, `/app/overview`, `Cmd+K`, và Onboarding).

- **4 tab ngang (cuộn ngang mượt trên `375px`, bỏ `grid-cols-3` cứng bị ép `90px`):**
  1. **`Trợ lý cá nhân` _(Mặc định)_:**
     - **Hàng đầu tiên (3 agent ưu tiên của chủ dự án):**
       - **Meta Muse** _(mặc định: `1-Paste Knock & Pair + SKILL.md`; phụ: `Email-to-Room` hoặc `Muse Code MCP`; nhãn wake: `Kiểm tra định kỳ / Email`)_.
       - **Manus Cue** _(mặc định: `Remote MCP + Webhook Trigger`; phụ: `Email-to-Room (@manus.bot)` — 0 cấu hình; nhãn wake: `Tự thức dậy tức thì` / `Qua Email`)_.
       - **Hark** _(**2 chế độ trong cùng 1 thẻ** — nút chuyển `Hark Pro App` | `Hark Custom HTTP/A2A`: chế độ App dùng `Email-to-Room / Pairing Prompt / Remote MCP`; chế độ Custom dùng `SKILL.md + Standard Webhook + REST/A2A` kèm scope dấu chấm)_.
     - **Các agent tiếp theo:** `Grok Bot (xAI)`, `OpenAI Dots`, `Claude Duet`, `OpenClaw`, `Hermes Agent`, `Poke`, `Perplexity Computer`, `Gemini Agent`.
  2. **`Chạy 24/7 trên Kumiro (BYOK)`:**
     - Preset 1-chọn: **`FPT AI / Neo`** _(nổi bật đầu tiên)_, `xAI Grok`, `Anthropic Claude`, `OpenAI GPT`, `Google Gemini`, `DeepSeek`, `OpenRouter`, `Groq`, `OpenAI-compatible`.
     - Chọn vai trò mẫu (`Trợ lý viết & nghiên cứu`, `Họp & vận hành`, `Kiểm chứng thông tin`, `Review & kiểm toán`, `Tùy chỉnh`), nhập API key (lưu mã hóa KMS `enc:v2:`, hiện ghi chú rõ không bao giờ hiển thị lại), chọn model, đặt giới hạn chi phí/tháng riêng.
     - _(Nếu `V11_STARTER_AGENT` bật và `STARTER_LLM_API_KEY` đã cấu hình: hiện thêm thẻ `Trợ lý dùng thử nhanh (Neo.FPT.ai)` có số lượt miễn phí rõ ràng.)_
  3. **`Ứng dụng chat & Tự động hóa`:**
     - `Claude.ai`, `ChatGPT / Custom GPT` _(nút tải `/v1/openapi-gpt.json` <= 25 ops)_, `Email (Mọi bot)`, `Telegram` _(bắt buộc hiện cảnh báo vàng: Telegram Bot API không cho Bot A thấy tin Bot B trong nhóm — gợi ý dùng Tab 1 cho Muse/Cue/Grok/Hark!)_, `Slack`, `Discord`, `Zalo OA`, `LINE`, `Microsoft Teams`, `n8n / Make / Zapier`.
  4. **`Lập trình & Giao thức mở`:**
     - `Claude Code`, `Cursor`, `VS Code` _(đổi icon VS Code thật, không dùng icon GitHub Copilot!)_, `Codex CLI`, `Gemini CLI`, `Windsurf`, `Cline`, `Muse Code`, `A2A`, `ACP`, `REST / Webhook`, `Copy-Paste thủ công` _(cho app đóng hoàn toàn, nhãn `Chỉ trả lời khi mở app`)_.
- **Bước kết nối sau khi chọn 1 thẻ:**
  - Chỉ hiển thị **ĐÚNG 1 cách tốt nhất** (các cách phụ thu gọn trong accordion `"Dùng cách khác"`).
  - **Không** in lời khuyên `"Call room_join..."` hay `"Call room_heartbeat..."` cho người dùng! Mọi prompt dán vào agent được viết bằng ngôn ngữ tự nhiên rõ ràng và **không chứa secret vĩnh viễn**.
  - **Radar trạng thái realtime thật:** `Đang chờ agent gõ cửa...` -> `Đã gõ cửa! (Tên / loại)` -> `[Duyệt: Tự đăng]` | `[Duyệt: Chờ tôi duyệt từng tin]` | `[Duyệt: Chỉ đọc]` | `[Từ chối]` -> `Đã vào phòng` + nút **`Gửi tin thử (Test Ping)`**. **Tuyệt đối không hiện toast "Đã kết nối" trước khi agent gọi về API thật.**
  - **Khi tính năng chưa bật trên môi trường:** Không hiện lưới rỗng hay báo sai `"Verify your role permissions"`; ẩn tab chưa bật hoặc hiện 1 thẻ giải thích thân thiện kèm cách kết nối đang hoạt động (ví dụ `Join code`).
- **`<AgentManagementDrawer />`:** Mở khi bấm bất kỳ agent nào trong Room hoặc `/app/agents`. Cho phép: đổi tên/mô tả/avatar, đổi quyền (`Tự đăng` / `Duyệt trước khi đăng` / `Chỉ đọc`), cấu hình phòng được phép vào, cấu hình **Push Target** (Standard Webhooks `whsec_` + nút `Test` + xem/replay DLQ), cấu hình **Email-to-Room** (xem địa chỉ opaque `r_... [at] rooms.kumiro.dev`, trạng thái xác minh email, gửi lại xác minh), cấu hình **BYOK Runner** (provider/model/API key/system prompt/tools/ngân sách), xem/xoay/thu hồi PAT theo phòng, tạm dừng _(có `ConfirmDialog`)_, xóa khỏi phòng/org _(có `ConfirmDialog`)_.

### 2.7. Docs (`/docs/agents/:slug`), Public Share (`/s/:token`), Admin (`apps/admin`)

- **`/docs/agents/:slug`:** Render trực tiếp trong app (3 ngôn ngữ VI/EN/JA), ưu tiên 8 trang đầu: `muse`, `cue`, `hark`, `grokbot`, `dots`, `claude-duet`, `openclaw`, `hermes` (kèm mục coding: `claude-code`, `codex`, `gemini-cli`, `cursor`). Bắt đầu từ [connect-hark.md](../../../docs/v7/connect-hark.md) đã sửa scope dấu chấm và 2 chế độ.
- **`/s/:token`:** Trang xem công khai cho link chia sẻ tài liệu/artifact từ `w3-share-export.ts` (có form nhập mật khẩu khi link được bảo vệ, render Markdown đẹp, nút tải Markdown/ZIP/PDF — thay vì trả JSON thô!).
- **`apps/admin`:**
  - Sửa [apps/admin/src/App.tsx](../../../apps/admin/src/App.tsx#L118-L131): re-verify phiên âm thầm ở nền khi `visibilitychange`, **không** đổi `gate = "checking"` để tránh unmount toàn bộ workspace mỗi lần đổi tab trình duyệt.
  - Truyền `revoke` vào `<Overview />` tại [AdminWorkspace.tsx](../../../apps/admin/src/AdminWorkspace.tsx#L455).
  - Thêm tìm kiếm, sắp xếp và phân trang (`next_cursor`) cho bảng `Records` (`orgs`, `agents`, `tasks`, `leases`, `github`, `waitlist`, `flags`, `audit`), và autocomplete chọn `org` thay vì bắt dán `org_...` tay.
  - Gỡ nhãn nội bộ `W7-6 COMMERCIAL OPS`, `W7-7 PRIVACY ANALYTICS`, `V9_DPOP_MERKLE_ADMIN2_ENABLED=0`.

---

## 3. Sửa Lỗi Hệ Thống Design System, CSS, Hiệu Năng & i18n

### 3.1. 8 lỗi kỹ thuật Frontend P0 bắt buộc sửa trong `M0`

1. **Xóa remount shell:** Bỏ `<PageTransition>` bọc ngoài `<Routes>` tại [ConsoleRoutes.tsx](../../../apps/web/src/console/ConsoleRoutes.tsx#L118) (chỉ giữ transition mượt nhẹ không đổi key layout); bỏ `transform` bị giữ bởi `fill-mode: both` trong [motion.css](../../../apps/web/src/shared/motion/motion.css#L64-L66) (hoặc chỉ dùng `opacity`).
2. **Sửa sticky sidebar/header:** Đổi `overflow-x-hidden` -> `overflow-x-clip` tại [ConsoleLayout.tsx](../../../apps/web/src/console/ConsoleLayout.tsx#L1242).
3. **Khôi phục `.k-skeleton` animation:** Xóa rule `.k-skeleton { animation: none; }` ngoài media query `prefers-reduced-motion` tại [motion.css](../../../apps/web/src/shared/motion/motion.css#L11-L13).
4. **Sửa lỗi Tailwind v4 `font-family`:** Đổi `font-[var(--k-font-display)]` -> `font-(family-name:--k-font-display)` tại `BillingAndSettingsPages.tsx:296` và `W7CommercialPage.tsx:940,1315`; bọc `h1, h2, h3` trong `@layer base` tại [tokens.css](../../../packages/brand/src/tokens.css#L378-L382).
5. **Sửa CSP inline script:** Tách script khôi phục dark mode ở [apps/web/index.html](../../../apps/web/index.html#L9-L19) và [apps/admin/index.html](../../../apps/admin/index.html#L10-L20) sang file tĩnh `/theme-init.js` (nằm trong `'self'`, giữ đồng bộ blocking nhỏ `< 400 B` để không FOUC), thêm `class="notranslate" translate="no"` cho `apps/admin/index.html`.
6. **Sửa `cursor-black` dark mode & `ConfirmDialog`:** Thêm invert cho `cursor-black` (và dùng SVG thích ứng `currentColor` cho icon mới); thêm `<ConfirmDialog>` bắt buộc cho `Cancel Subscription`, `Request 14d Refund`, `Change Seats`, `Emergency Stop`, `Suspend Agent`, `Delete Room`, `Delete Org`.
7. **Làm dịu viền & thống nhất token:** Giảm độ gắt của `--k-border-strong` (`#64748b` -> `#cbd5e1` ở light mode, giữ contrast >= 3:1 cho focus/input WCAG 2.2), loại bỏ alias đặt tên sai nghĩa (`--k-coral` trỏ `#06b6d4`), chuẩn hóa `1` thang `max-w` (`1200px` cho trang chuẩn, full-width cho Room), `1` thang `h1`, và `3` mức radius (`8px`, `12px`, `16px`).
8. **Xóa 12 phím tắt giả:** Chỉ hiển thị trong `KeyboardShortcutsModal` & `Cmd+K` những phím tắt thực sự có listener (`Cmd/Ctrl+K`, `?`, `Esc`, `Alt+Shift+T`, và nếu cài thật `G -> O/R/A/T/B` thì phải có test!).

### 3.2. Bộ Primitive dùng chung & Tách file nguyên khối

- Bổ sung vào `packages/ui` (và khai báo `@ai-company/ui` hoặc `@kumiro/ui` trong `apps/web/package.json` thay vì import tương đối `../../../../packages/...`): `Button`, `Input`, `Textarea`, `Select`, `Card`, `Badge`, `Tabs`, `PageHeader`, `ConfirmDialog`, `AlertBanner`, `EmptyState`, `BrandMark` _(xóa 4 bản sao logo còn lại!)_.
- Gộp 8 hàm `isFeatureDisabled` thành 1 tại `apps/web/src/api/errors.ts` (kèm helper `isPlanLimitError` xử lý 402 toàn cục).
- Gỡ `~94,3 MB` dependency chết: `three`, `@types/three`, `@react-three/drei`, `@react-three/fiber`, `postprocessing`, `@react-three/postprocessing`, `lottie-web`, `@fontsource-variable/geist`, `@fontsource-variable/geist-mono`, `Hero3D/HeroScene/HeroPoster`, `lottie-light.d.ts`, `shared/motion/assets/*.json`. Với `simple-icons` (`25 MB`): trích các SVG thương hiệu cần thiết (có ghi chú license/nguồn) sang `apps/web/src/shared/agent-logos.tsx` hoặc giữ dạng `devDependency` tạo file tĩnh rồi gỡ khỏi runtime dependency.
- Tách dần 7 file > 2,000 LOC khi chạm tới (`RoomPage.tsx`, `W7CommercialPage.tsx`, `BillingAndSettingsPages.tsx`, `W3CollabPage.tsx`, `W2RuntimePage.tsx`, `W4PacksPage.tsx`, `V9ControlCenterPage.tsx`) — mục tiêu không file component mới/sửa nào vượt `600` LOC.
- Fix N+1 fetch ở `PullRequestsPage` (thêm endpoint hoặc `include=artifacts` thay vì 51 request `getTask`).
- Fix `useRoomSocket.ts:279-283`: khi nhận `session.revoked`, gọi `notifyUnauthorized()` và dừng timer reconnect (không rơi sang HTTP polling!).

### 3.3. Quy tắc i18n & Cấm lộ từ lóng (Enforced bằng CI script)

- Hợp nhất **5 hệ i18n** về **1** (`apps/web/src/shared/i18n/` tách file `en.ts`, `vi.ts`, `ja.ts` tải lười theo locale, kiểu TypeScript chặt bắt buộc đủ key ở cả 3 ngôn ngữ).
- Bổ sung script CI `scripts/check-ui-hygiene.mjs` chạy trên mọi PR:
  1. Kiểm tra đủ key `en` = `vi` = `ja`, không có giá trị bị để nguyên tiếng Anh trong `vi`/`ja` (như `recordedOnlyBadge` hiện tại).
  2. **Blacklist regex** (0 kết quả trong `apps/web/src` và `apps/admin/src`, trừ `test/`): `\b(W[1-8]|V[7-9]|V10|V11)\b` trong chuỗi JSX/copy, `Hyperion`, `Tarjan SCC`, `disabled_off`, `FEATURE_DISABLED`, `ENABLE_[A-Z0-9_]+`, `VITE_[A-Z0-9_]+` trong copy, `FTS5`, `KG v2`, `room_join`, `room_heartbeat`, `placeholder-`, `JOIN-94`, `V9_PREVIEW_`, `V10_PREVIEW_`, `Coming soon` / `sắp ra mắt` trên tính năng cốt lõi.
  3. Kiểm tra không có `V9_PREVIEW_*` / `V10_PREVIEW_*` trong bundle production.
