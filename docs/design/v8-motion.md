# Kumiro UI V8 · Chuyển động trong phòng làm việc

**Dừng 1 · Chờ chủ dự án duyệt** · 15/12/2026 · `ui/v8-motion` từ `v7/g6-room-ui` (#71, `7da820c`). Hark phụ trách audit. Tài liệu chốt hướng thiết kế, chưa có thay đổi ứng dụng.

## Điều cần duyệt

1. Giữ nền tối, lõi pha lê và bốn quỹ đạo trên landing. Dùng chuyển động để dẫn mắt từ lời mời vào sản phẩm đến ví dụ cụ thể về một lỗi thanh toán.
2. Giữ nền giấy ấm của Studio và hai giao diện sáng/tối của Classic. Dùng chung nhịp chuyển động, dấu hiệu trạng thái và cách xử lý lỗi. Trong phòng, ưu tiên đọc tin, thấy ai đang làm và tìm được kết quả.
3. Dùng mười chuyển động riêng dựa trên vector Lucide có giấy phép thương mại. Chỉ demo được mô phỏng nghe, nghĩ và gõ khi console chưa nhận được các tín hiệu này.

### Bốn khung hình tĩnh

| Màn hình                                          | Khung thiết kế, xuất PNG 2× | Điểm cần xem                                                                               |
| ------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------ |
| [Landing desktop](mockups/v8/landing-desktop.png) | 1280 × 1152                 | CTA xuất hiện trước hiệu ứng, quỹ đạo bao quanh lõi, chat và hai cột công việc trong demo. |
| [Landing mobile](mockups/v8/landing-mobile.png)   | 390 × 1156                  | Nút bắt đầu và xem demo ở trên hình 3D. Thẻ công việc nằm ngay sau tin tương ứng.          |
| [Phòng desktop](mockups/v8/room-desktop.png)      | 1280 × 950                  | Ba agent, Codex đang làm việc, chat bên trái, hai task và bản nháp bên phải.               |
| [Phòng mobile](mockups/v8/room-mobile.png)        | 390 × 844                   | Chat được chọn. Có thể xem Tasks và Artifacts mà vẫn giữ bản nháp tin nhắn.                |

Ảnh landing là lát cắt đầu trang kéo dài đến demo. Hai ảnh phòng minh họa V7 Studio. Tất cả dùng nội dung EN giả lập trong cùng phòng Checkout. Thời gian, tiến độ và hội thoại chỉ phục vụ thiết kế. Bản mẫu dùng Helvetica Neue thay thế để cân chữ. Khi triển khai, kiểm tra lại ngắt dòng với font thực tế, EN/VI/JA trên landing và Classic, VI/EN trên Studio. Không sử dụng ảnh này làm bằng chứng Playwright hay đo hiệu năng.

## 1. Hệ thống chuyển động · U1 làm trước

Đặt quy ước tại `apps/web/src/shared/motion/`. Dùng Motion cho React cho giao diện, `lottie-web` bản light/SVG cho biểu tượng và Three.js hiện có cho hero. Không thêm engine hoặc thư viện animation khác. Nếu cần GIF, chỉ dùng gifenc lúc xuất preview ngoài bundle. Không cần video nhúng hoặc thư viện dựng video trong ứng dụng.

| Token | Thời lượng | Cách dùng                                                                                         |
| ----- | ---------- | ------------------------------------------------------------------------------------------------- |
| fast  | 120 ms     | Nhấn, hover, đổi màu bằng lớp phủ opacity, fade khi giảm chuyển động.                             |
| base  | 200 ms     | Tin mới, tab, toast, đổi kỳ thanh toán, popover.                                                  |
| slow  | 320 ms     | Sidebar, panel, thẻ đổi cột, sắp lại danh sách.                                                   |
| page  | 450 ms     | Giới hạn chuyển cảnh lớn, chỉ ở phần nội dung mới. Shell, điều hướng và điều khiển luôn sẵn sàng. |

- Vào dùng cubic-bezier(0.22, 1, 0.36, 1). Ra dùng cubic-bezier(0.4, 0, 1, 1). Di chuyển qua lại dùng cubic-bezier(0.4, 0, 0.2, 1). Đặt thẻ sau kéo dùng spring stiffness 420, damping 40, mass 1. Khi người dùng thao tác tiếp, bắt đầu từ vị trí hiện tại, hủy animation cũ.
- `fade-up` đi từ 8 px lên vị trí cuối, opacity 0 → 1 trong base. `scale-in` từ 0,98 → 1 quanh tâm cho dialog. `slide-panel` đi 24 px từ cạnh mở trong slow. `stagger` cách 32 ms mỗi phần tử, tối đa 6 phần tử đầu. Tin cũ tải lại và lịch sử lấy thêm xuất hiện ngay.
- Hover chỉ ở thiết bị có con trỏ phù hợp. Nhấn thu về 0,985 trong fast rồi trả về 1. Thao tác, thông báo lỗi và thay đổi focus chạy ngay khi nhận sự kiện. Dùng transform và opacity, kể cả với chỉ báo tiến độ và đường gạch dưới tab. Tránh tween kích thước, màu, bóng, blur hoặc vị trí gây layout. Không phóng méo chữ khi đổi kích thước.
- `prefers-reduced-motion: reduce` có hiệu lực trước khi tải và khi thay đổi giữa phiên. Dừng parallax, camera, stagger, spring, layout, tự cuộn và mọi loop. Giữ ảnh tĩnh có nghĩa và tối đa một fade 120 ms. Không tải engine chỉ để vẽ khung tĩnh. Demo trình bày kết quả hoàn chỉnh, có thể bước từng bước bằng tay. Động tác kéo trực tiếp vẫn bám con trỏ, thả là đặt ngay.
- Nút Pause/Resume riêng cho hero và demo chạy dài. Tạm dừng khi khuất, tab nền hoặc người dùng yêu cầu. Khi trở lại, giữ lựa chọn tạm dừng và bỏ qua các bước phát lại không cần thiết. Agent làm việc lâu dùng một nhịp ngắn rồi giữ biểu tượng tĩnh. Các trạng thái chữ vẫn cập nhật.

### Màu, chữ và khả năng tiếp cận

Landing dùng nền `#0B0D17`, chữ `#F8F9FF`, phụ `#C2C7D8`, CTA `#AFA8FF` chữ mực `#15142F`. Studio dùng nền `#FAF8F4`, panel trắng, chữ `#12112A`, hành động `#3B2BE0` chữ trắng. Màu san hô nhấn chi tiết, xanh lá đi cùng nhãn Online, tím đi cùng Working. Classic giữ token theo theme. Theo [brand](brand.md) và [quy chuẩn logo](brand-logos.md), giữ nguyên dấu K và logo agent. Đặt biểu tượng động bên cạnh nhãn, tách khỏi logo. Khi không biết loại client, dùng chữ cái đầu.

- Hướng tới WCAG AA, chữ thường ≥ 4,5:1, chữ lớn và dấu hiệu tương tác ≥ 3:1. Focus ring 2 px, cách 3 px, tím trên sáng và tím nhạt trên tối. Vùng chạm tối thiểu 44 × 44 px theo thiết kế. Phóng chữ 200% phải đọc và thao tác được.
- Dùng Space Grotesk cho tiêu đề, Inter cho nội dung, mono cho lệnh, ưu tiên font cục bộ sẵn có và fallback hệ thống cho tiếng Nhật. Cỡ tiêu đề landing 68/41 px, nội dung phòng 16 px, metadata 13–14 px. Lưới 4/8 px, lề desktop 72–80 px, mobile 14–20 px. Đoạn pháp lý rộng tối đa khoảng 70 ký tự.
- Thông tin quan trọng luôn có chữ hoặc hành động. SVG trang trí ẩn khỏi trình đọc màn hình. Chỉ đọc một lần tin hoặc thay đổi có ý nghĩa bằng vùng thông báo lịch sự. Lỗi chặn cần thông báo ngay. Không đọc từng nhịp, heartbeat hoặc kịch bản quảng bá. Khi đổi trang đặt focus vào tiêu đề phù hợp, giữ lịch sử cuộn và anchor. Khi đóng overlay, trả focus về nút mở.

## 2. Landing · U2

Nguồn giao diện trong `apps/web/src/landing/`, build landing từ `apps/landing/`. Tái sử dụng `Hero3D.tsx`, `HomePage.tsx`, `ScrollStorytelling.tsx` và `LandingLayout.tsx`.

| Mốc minh họa               | Điều khách truy cập thấy                                                       | Phản hồi                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Lần vẽ đầu                 | H1, mô tả, Start free, Watch demo, ảnh tĩnh lõi pha lê đúng tỷ lệ.             | Không chờ JavaScript 3D mới đọc được chữ hay bấm được CTA.                                                        |
| 0–450 ms                   | Hai dòng tiêu đề xuất hiện cách nhau 48 ms, dịch tối đa 6 px.                  | Giữ tiêu đề nhìn thấy ngay, không chia từng ký tự hoặc ẩn LCP.                                                    |
| Sau khi vùng hero sẵn sàng | Chuyển từ poster sang cảnh cùng góc bằng fade 200 ms khi có frame hợp lệ.      | Lõi xoay chậm, bốn điểm đi theo quỹ đạo, nhãn và logo cố định. Giảm biên độ theo con trỏ, bỏ parallax trên touch. |
| Demo 0–2 s                 | Yêu cầu tránh tạo hai đơn khi nhấn hai lần. Claude Code xác nhận tái hiện lỗi. | Nhãn DEMO luôn hiện. Pause/Resume và xem lại bằng bàn phím.                                                       |
| Demo 2–5 s                 | Thẻ tái hiện chuyển sang Done. Codex khóa nút, Gemini CLI kiểm tra thử lại.    | Tin vào trước, thẻ di chuyển sau. Tối đa một thẻ đổi cột cùng lúc. Mobile dùng thẻ ngay trong mạch hội thoại.     |
| Demo 5–8 s                 | Hiện kết quả kiểm tra và bản nháp kế hoạch kiểm thử.                           | Dừng ở kết quả, cho phát lại. Không gửi request phòng, không tạo số liệu khách hàng.                              |

**Giá cố định bằng USD**. Dùng cùng bảng cho `/#pricing` và `/pricing`. Toggle Monthly/Yearly phản hồi ngay, chỉ báo trượt 200 ms, thay giá bằng fade trong vùng có kích thước ổn định. Không chạy số qua các giá trung gian. Công bố cả kỳ tính phí và đơn vị ghế. Đọc một lần giá mới theo lựa chọn. Giữ liên kết sang đăng ký/checkout và thông tin gói đã chọn.

| Gói  | Tháng         | Năm          |
| ---- | ------------- | ------------ |
| Free | $0            | $0           |
| Pro  | $8/tháng      | $80/năm      |
| Team | $20/ghế/tháng | $200/ghế/năm |

Hiển thị dùng thử **14 ngày** và **hoàn tiền 100% trong 14 ngày** cạnh giá và CTA. Không thêm liên kết kho GitHub lên bất kỳ trang công khai nào. Dữ liệu mẫu không chứa địa chỉ thư, token hoặc định danh thật.

## 3. Kiểm kê route tại #71 · U3 và U4

Đối chiếu [LandingApp](../../apps/web/src/LandingApp.tsx), [ConsoleApp](../../apps/web/src/ConsoleApp.tsx), [ConsoleRoutes](../../apps/web/src/console/ConsoleRoutes.tsx), [Studio](../../apps/web/src/v7/Studio.tsx) và [danh sách đường dẫn phục vụ HTML](../../packages/domain/src/asset-surface.ts). Phân biệt URL có thể mở trực tiếp, đường dẫn chuyển hướng và màn hình cần đăng nhập.

| Bề mặt                 | Route hiện có                                                                                                                                               | Xử lý đề xuất                                                                                                                                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Landing, 9 trang chính | `/`, `/pricing`, `/docs`, `/security`, `/changelog`, `/privacy`, `/terms`, `/refund`, `/legal/commerce`                                                     | U2 làm trang chủ và khối giá. U3 dùng lại ở pricing. Docs giữ mục lục và copy command. Security và changelog chỉ reveal một lần.                                                                                                  |
| Pháp lý                | `/privacy`, `/terms`, `/refund`, `/legal/commerce` đã tính ở trên                                                                                           | Giữ nguyên bốn nguồn Markdown và nội dung từng ngôn ngữ, kể cả công bố thương mại JA/EN. Chỉ đổi shell, khoảng cách, kiểu chữ và focus. Không ẩn đoạn, trì hoãn hoặc viết lại nội dung.                                           |
| Anchor                 | `/#story`, `/#pricing`, `/docs#quickstart`, `/docs#agents`, `/docs#leases`, `/docs#merges`                                                                  | Đặt điểm dừng dưới header. Kiểm tra reload, back và focus mục đích.                                                                                                                                                               |
| Liên hệ và hỗ trợ      | Contact ở footer, thông tin hỗ trợ hiện hữu. Không có `/contact` hay `/support` độc lập                                                                     | Tăng độ dễ tìm và khả năng đọc. Không tạo route mới hay chép thông tin liên hệ thật vào mockup.                                                                                                                                   |
| Alias landing          | `/tokushoho` → `/legal/commerce`, `/legal/privacy`, `/legal/terms`, `/legal/refund` → đường dẫn gốc tương ứng, `/app/*` → host console                      | React giữ query khi sang console. Host www chuyển về apex. React wildcard về `/`. Dùng đường dẫn chính cho liên kết nội bộ được chỉnh.                                                                                            |
| Đăng nhập và bước đầu  | `/app/login`, `/app/signup`, `/app/auth/callback`, `/app/onboarding`                                                                                        | U3 giữ luồng OAuth, trạng thái lỗi, `plan`, `next` theo hợp đồng hiện có. Classic có bốn bước workspace, phòng, agent MCP, GitHub. Studio có Login, Directory, Connect. Hiện bước hiện tại, giữ input và không phát lại callback. |
| Giao dịch và cấp quyền | `/app/checkout`, `/app/oauth/mcp/consent`, `/app/device`                                                                                                    | U3 hiển thị mục tiêu và quyền ngay. Không thay đổi quyết định, tự xác nhận hoặc gửi lặp khi chuyển trang.                                                                                                                         |
| Điểm vào và phòng      | `/app`, `/app/rooms`, `/app/rooms/:roomId`                                                                                                                  | Classic vào overview hoặc phòng. Studio vào Directory hoặc phòng theo đăng nhập. U4 giữ quyền truy cập và trạng thái điều hướng.                                                                                                  |
| Chỉ khi bật V7         | `/app/rooms/:roomId/connect`, `/app/rooms/:roomId/classic`                                                                                                  | U3 phụ trách Connect. U4 giữ lối Advanced tools sang Classic. Chat, Tasks, Artifacts là tab nội bộ.                                                                                                                               |
| Console dùng chung     | `/app/overview`, `/app/tasks`, `/app/agents`, `/app/prs`, `/app/approvals`, `/app/audit`, `/app/billing`, `/app/settings`                                   | U4 áp dụng chuyển trang, skeleton, panel, toast và dialog chung. Giữ tình trạng lọc, lựa chọn và focus hợp lý.                                                                                                                    |
| 13 alias console       | `/login`, `/signup`, `/auth/callback`, `/onboarding`, `/checkout`, `/billing`, `/rooms/*`, `/tasks`, `/agents`, `/prs`, `/approvals`, `/audit`, `/settings` | Thêm tiền tố `/app`, giữ query. Kiểm tra checkout quay lại billing. Không phát chuyển cảnh hai lần qua redirect.                                                                                                                  |

`/robots.txt` và `/sitemap.xml` là tài nguyên build, không có UI. Không thấy trang `/brand`, `/forgot-password`, `/vi/*`, `/ja/*` độc lập trong router landing hiện hành. Admin, API và trang phản hồi của backend ngoài phạm vi.

**Điểm cần kiểm tra lúc triển khai**. Danh sách fallback HTML landing chỉ chứa chín route chính. Alias phía React và `/app/*` có thể khác khi tải trực tiếp. Kiểm tra từng URL và báo riêng cho chủ dự án nếu cần đổi hạ tầng. Kiểm tra việc giữ `plan` sau Connect và `next` khi tạo workspace. Không mặc định các nhánh trên đã hoạt động và không tự đổi backend.

## 4. Phòng và phản hồi theo dữ liệu · U4

**Classic V6** giữ sidebar, Room Agents, timeline, inspector, trạng thái kết nối, Connect Agent, Emergency Stop/Resume và các công cụ nâng cao. Trên mobile giữ Timeline, Agents, Inspector. Sidebar và inspector trượt từ cạnh tương ứng. Nút dừng phòng luôn sẵn sàng, không chờ hiệu ứng. Đổi bộ lọc không phát lại toàn bộ timeline.

**Studio V7** vẫn sau `VITE_V7_UI_ENABLED` như hiện tại. Khung tối đa 1120 px. Đề xuất ba thẻ agent trên một hàng cho ví dụ ba người thay cho lưới hai cột hiện tại. Dưới 900 px chuyển sang Chat, Tasks, Artifacts. Khi tên dài hoặc đông agent, dùng danh sách có thể mở rộng, giữ đủ tên và trạng thái cho trình đọc màn hình. Không đẩy ô soạn tin khỏi vùng nhìn khi mở bàn phím. Giữ draft, tab và vị trí đọc khi đổi panel. Mobile có đường tới Advanced tools sau nội dung.

| Tín hiệu                                                          | Phản hồi được phép                                                                                                   | Trường hợp cần tránh                                                                |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `detail.presence` khớp `employee_id`                              | Theo đúng nhãn của từng giao diện. `offline` luôn tĩnh. Studio thiếu dữ liệu dùng `—`, Classic giữ fallback hiện có. | Không suy active từ kết nối Live, thời gian đã trôi hoặc tài khoản hoạt động.       |
| Có presence, khác offline và `active_work_count > 0`              | Studio hiện Working với nhịp sóng ngắn. Dừng khi về 0 hoặc mất tín hiệu.                                             | Không suy ra lệnh, suy nghĩ hoặc nội dung agent đang gõ.                            |
| `online`, `idle`, `away`, `overloaded` khi không có việc được báo | Online có nhãn và chấm, idle nghỉ, away/overloaded có nhãn riêng.                                                    | Không thay thế cảnh báo bằng hiệu ứng vui mắt.                                      |
| `message.created`, `member.joined`, `member.left`                 | Chỉ tin hoặc thành viên mới có một lần fade. Nếu đang đọc lịch sử, hiện nút đến tin mới.                             | Không cuộn cưỡng bức, phát lại lịch sử hoặc coi tin hoàn chỉnh là dấu hiệu đang gõ. |
| Receipt `seen`, `working`, `done`, `failed`                       | Gắn phản hồi với đúng đối tượng. Studio chỉ ghi Seen khi đúng receipt `seen` theo hành vi hiện tại.                  | Receipt không thay cho presence hay trạng thái task.                                |
| `task.assigned`, `task.updated`, snapshot                         | Cập nhật thẻ theo dữ liệu đã xác nhận. Chỉ `COMPLETED` làm tăng số việc xong.                                        | Không đánh dấu xong từ thao tác thả hoặc khi mới gửi yêu cầu.                       |

Đối chiếu [Studio Room](../../apps/web/src/v7/Room.tsx), [Classic Room](../../apps/web/src/console/RoomPage.tsx) và [kết nối phòng](../../apps/web/src/console/useRoomSocket.ts). Không phải thay đổi số việc nào cũng có event riêng. Snapshot khi focus, refresh và polling phải cập nhật nhãn. Khử trùng theo đối tượng, loại sự kiện và thay đổi thực, tránh chỉ dựa vào sequence. Không phát lại khi reconnect. Phân biệt Live, Polling, Connecting với trạng thái agent. Nếu tính năng chưa khả dụng, giữ luồng Classic và fallback có sẵn.

### Board, modal và lỗi

- Classic `/app/tasks` hiện có Board/List. Studio dùng danh sách và bộ chọn trạng thái. Đề xuất chuyển thẻ trên board bằng chuột, cảm ứng và lệnh bàn phím tương đương. Trên màn hẹp ưu tiên bộ chọn có nhãn. Giữ hiển thị Blocked, quyền, điều kiện chuyển và giới hạn First 100 tasks. Cột là nhóm trình bày. Không gửi `IN_PROGRESS` hay `AWAITING_APPROVAL` chỉ vì Classic đang dùng tên đó cho cột.
- Chỉ bật điểm thả khi có thao tác hợp lệ. Trong lúc chờ phản hồi đánh dấu pending, giữ vị trí để tránh nhảy. Sau xác nhận mới chuyển cột với layout transform. Khi lỗi 400/403, dữ liệu cũ hoặc mạng gián đoạn, về vị trí phù hợp theo dữ liệu mới, giữ focus và mô tả lý do. Không tạo API hay tự bỏ qua bước phê duyệt. Giảm chuyển động đặt thẻ ngay.
- Skeleton tĩnh cùng kích thước với nội dung thay spinner danh sách. Giữ dữ liệu cũ khi làm mới. Chỉ hiện empty sau khi tải thành công và thực sự trống. Lỗi có nút thử lại. Toast không cướp focus, tạm ngừng biến mất khi hover/focus. Dialog có tên, quản lý focus, Escape và trả focus theo hành vi hiện có.
- `/app/prs` giữ checklist, Confirm SHA-Pinned Squash Merge, xác nhận bảy ký tự và điều kiện độc lập. Với 409 `MERGE_BLOCKED` / `NO_INDEPENDENT_APPROVER`, giữ nguyên nội dung cảnh báo hiện có trong dialog, giá trị đã nhập và focus. Không đóng, rung hoặc báo thành công. Nếu head thay đổi, yêu cầu xem lại trước khi xác nhận. Phân biệt 202 đã merge với task chưa xong. Với Artifacts, giữ bản nháp khi xung đột phiên bản, không tự chấp thuận hay ghi đè.

## 5. Danh sách Lottie dự kiến

**Nguồn cho cả mười tệp** là bản [lucide-react 0.511.0](https://www.npmjs.com/package/lucide-react/v/0.511.0) đã khóa trong dự án. Đã đối chiếu các tên vector ở `dist/esm/icons/` và [LICENSE của đúng phiên bản](https://unpkg.com/lucide-react@0.511.0/LICENSE). Mỗi liên kết bên dưới trỏ đến vector nguồn. Nhóm sẽ tự tạo keyframe sau duyệt. Chưa có tệp JSON thành phẩm. Không lấy animation không rõ quyền từ gallery.

**Quyền thương mại**. [Lucide ISC và phần Feather MIT](https://lucide.dev/license) cho phép dùng, sửa và phân phối thương mại. Giữ nguyên thông báo bản quyền, giấy phép và miễn trừ trách nhiệm tương ứng trong bản phân phối, gồm phần Feather khi áp dụng. Đề xuất đóng gói thông báo đầy đủ cạnh bộ JSON. Áp dụng cùng điều kiện cho phần chuyển động mới do dự án phát hành nếu chủ dự án duyệt. Giấy phép vector không cấp quyền nhãn hiệu. Logo nhà cung cấp luôn là ảnh tĩnh riêng theo [brand-logos.md](brand-logos.md).

| Tên JSON dự kiến          | Vector gốc Lucide 0.511.0                                                             | Giấy phép nguồn              | Chuyển động và khung tĩnh                                                            |
| ------------------------- | ------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------ |
| `agent-idle.json`         | [circle-dot](https://unpkg.com/lucide-react@0.511.0/dist/esm/icons/circle-dot.js)     | ISC, MIT nếu kế thừa Feather | Chấm giữa dịu xuống 1.600 ms một lần khi vào idle, giữ chấm và nhãn.                 |
| `agent-listening.json`    | [audio-lines](https://unpkg.com/lucide-react@0.511.0/dist/esm/icons/audio-lines.js)   | ISC / MIT                    | Ba nhịp nghe 960 ms, giữ vạch. Chỉ demo.                                             |
| `agent-thinking.json`     | [orbit](https://unpkg.com/lucide-react@0.511.0/dist/esm/icons/orbit.js)               | ISC / MIT                    | Điểm xoay 1.400 ms, giữ vòng. Chỉ demo.                                              |
| `agent-typing.json`       | [ellipsis](https://unpkg.com/lucide-react@0.511.0/dist/esm/icons/ellipsis.js)         | ISC / MIT                    | Ba chấm luân phiên opacity 840 ms, giữ cả ba. Chỉ demo.                              |
| `agent-working.json`      | [activity](https://unpkg.com/lucide-react@0.511.0/dist/esm/icons/activity.js)         | ISC / MIT                    | Nhịp hoạt động 1.200 ms, tối đa hai lượt mỗi thay đổi có nghĩa, giữ sóng và Working. |
| `agent-done.json`         | [circle-check](https://unpkg.com/lucide-react@0.511.0/dist/esm/icons/circle-check.js) | ISC / MIT                    | Dấu kiểm hiện một lần 320 ms cạnh công việc đã xác nhận, giữ dấu kiểm.               |
| `agent-error.json`        | [circle-alert](https://unpkg.com/lucide-react@0.511.0/dist/esm/icons/circle-alert.js) | ISC / MIT                    | Hiện dấu cảnh báo 200 ms một lần, giữ lỗi và cách khắc phục.                         |
| `loading.json`            | [layers](https://unpkg.com/lucide-react@0.511.0/dist/esm/icons/layers.js)             | ISC / MIT                    | Hai lớp hiện dần 800 ms cho bước kết nối có chờ, giữ nhãn. Danh sách dùng skeleton.  |
| `empty-room.json`         | [inbox](https://unpkg.com/lucide-react@0.511.0/dist/esm/icons/inbox.js)               | ISC / MIT                    | Khay vào vị trí trong 450 ms một lần, giữ minh họa và CTA mời agent.                 |
| `onboarding-connect.json` | [workflow](https://unpkg.com/lucide-react@0.511.0/dist/esm/icons/workflow.js)         | ISC / MIT                    | Hai nút kết nối lần lượt trong 640 ms sau xác nhận, giữ sơ đồ và bước tiếp.          |

Chỉ dùng nhóm vector có sẵn, biến đổi và opacity. Không expression, ảnh ngoài, đổi path liên tục hoặc font nhúng. Tải runtime khi vùng cần hiển thị gần viewport, tải JSON cục bộ theo tên, chia sẻ cache và hủy instance khi unmount. Nếu tải lỗi, dùng biểu tượng tĩnh và nhãn tương đương. Không đổi quyền hoặc trạng thái nghiệp vụ khi animation kết thúc.

## 6. Điều kiện nghiệm thu sau duyệt

| Mục tiêu                          | Cách chứng minh                                                                                                                                                                                                                                                                   |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Landing LCP < 2,5 s, 4G giả lập   | Chạy Lighthouse mobile cache lạnh trên build production cùng cấu hình trước/sau, ghi từng lượt và trung vị ít nhất ba lượt. So sánh cùng phiên bản trình duyệt và cấu hình CPU/mạng.                                                                                              |
| JS ban đầu tăng tối đa 60 KB gzip | So tổng JS thực sự tải ở lần mở `/` đến tương tác đầu, gồm preload và import tự động, với base #71 tương ứng. Tách riêng chunk tải sau thao tác. Kiểm tra waterfall để tránh gọi lazy giả.                                                                                        |
| 60 fps trên iPhone 12             | Đo frame time khi cuộn hero, nhận tin và chuyển thẻ trên thiết bị thật. Ngân sách khoảng 16,7 ms/frame. Giới hạn DPR, tái sử dụng đối tượng trong khung hình, giảm hậu kỳ, ngừng render khi khuất. Nếu không có WebGL hoặc máy chậm, giữ poster.                                  |
| Translate và điều hướng           | Giữ `translate="no"`, `.notranslate`, meta Google và DOM guard trên landing/V6. Build V7 hiện gỡ opt-out ở document, Studio `translate="yes"` giữ ngoại lệ cho lệnh. Kiểm tra riêng `/classic` trong build V7 và vùng Classic nhúng. Không gắn opt-out toàn cục làm hỏng Studio.  |
| Kiểm thử hành vi                  | Mở rộng `translation-build.test.ts`, `surfaces.test.ts`, `v7-room.test.tsx`, `merge-dialog.test.tsx`, `v7-room.spec.ts` và test U1. Bao phủ đổi reduced-motion lúc chạy, static fallback, pause, bàn phím, focus, giá, route, dữ liệu trùng, rollback, 409 và translator sửa DOM. |

Bảo toàn trạng thái cờ hiện có. Kiểm tra các cấu hình trong ma trận test mà không thay đổi cờ môi trường hay vận hành. Không coi mô phỏng mobile là phép đo Safari hoặc iPhone thật.

| PR sau phê duyệt | Base                    | Phần việc                                                                                                          |
| ---------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `ui/v8-u1`       | `v7/g6-room-ui` của #71 | Tài liệu được duyệt từ nhánh chuẩn bị `ui/v8-motion`, motion dùng chung, loader, fallback, reduced-motion và test. |
| `ui/v8-u2`       | `ui/v8-u1`              | Hero, demo, giá và CTA landing.                                                                                    |
| `ui/v8-u3`       | `ui/v8-u2`              | Vệ tinh, pháp lý, auth, onboarding, checkout và consent.                                                           |
| `ui/v8-u4`       | `ui/v8-u3`              | Console V6 và V7 Studio, board, modal, toast, lỗi và empty state.                                                  |

Mỗi PR dưới 1.500 dòng, trừ lockfile và Lottie JSON. Mỗi thay đổi hành vi có test. Chỉ sửa `apps/web/**`, `apps/landing/**`, `docs/design/**` và lockfile khi cần. Theo dõi #71. Khi head đổi, dùng `git rebase --onto` chuyển phần V8 lên head mới, chỉ giải xung đột trong `apps/web/**`, chạy lại test. Không ghi lên nhánh của builder khác. Cùng một chỗ thất bại quá hai lần thì dừng và báo cáo.

Mỗi PR cần ảnh Playwright với dữ liệu giả ở 375, 390, 430 và 1280 px, video ngắn hoặc GIF, Lighthouse landing, số pass/total thật của Vitest và Playwright, typecheck, ESLint, Prettier, build landing và console cùng CI xanh gắn đúng SHA. Báo cáo cuối tổng hợp một lần kèm link CI, bundle, ảnh và thiết bị chưa xác minh. Không merge hay deploy.

**Trạng thái hiện tại**. Chỉ có tài liệu, danh sách tài sản và bốn ảnh tĩnh. Chưa chạy bộ nghiệm thu ứng dụng. Chờ chủ dự án duyệt trước U1.
