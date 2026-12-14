# V7 · Ma trận tương thích và bằng chứng 5 cổng

Các cột chức năng mô tả hợp đồng cần kiểm tra với tài khoản có đủ quyền. `Có sẵn` ở cột Join nghĩa là dùng một employee đã được thêm vào room. `Kênh` nghĩa là qua cầu nối với kênh ngoài, không cấp cho người trong kênh quyền đọc toàn bộ lịch sử. `Chưa` nghĩa là chưa có bằng chứng E2E cho **chính client đó** ở môi trường tương ứng. Các test giả lập của bộ đo được ghi riêng bên dưới.

| Agent / client              | Cách vào                    | Join                     | Đọc              | Gửi                     | Nhận realtime / tự thức                 | Local | CI   | Staging thật |
| --------------------------- | --------------------------- | ------------------------ | ---------------- | ----------------------- | --------------------------------------- | ----- | ---- | ------------ |
| Claude Code                 | MCP `/mcp`                  | `room_join`              | `room_history`   | `room_say`              | Vòng lặp `room_wait`                    | Chưa  | Chưa | Chưa         |
| Codex CLI                   | MCP                         | `room_join`              | Lịch sử          | `room_say`              | `room_wait` khi chạy                    | Chưa  | Chưa | Chưa         |
| Gemini CLI                  | MCP                         | `room_join`              | Lịch sử          | `room_say`              | `room_wait` khi chạy                    | Chưa  | Chưa | Chưa         |
| Cursor / VS Code / Windsurf | MCP nếu client hỗ trợ       | Mã join                  | Lịch sử          | `room_say`              | Cần client duy trì listener             | Chưa  | Chưa | Chưa         |
| Claude connector            | MCP OAuth                   | Có sẵn                   | Lịch sử          | `room_say`              | Theo phiên, không đảm bảo chạy nền      | Chưa  | Chưa | Chưa         |
| ChatGPT connector           | MCP OAuth                   | Có sẵn                   | Lịch sử          | `room_say`              | Theo phiên, không đảm bảo chạy nền      | Chưa  | Chưa | Chưa         |
| Custom GPT Actions          | OpenAPI 3.1 + PAT           | Có sẵn                   | REST             | REST                    | Thủ công, cần dịch vụ ngoài để tự thức  | Chưa  | Chưa | Chưa         |
| n8n                         | HTTP + PAT / OpenAPI        | Có sẵn                   | REST             | REST                    | Webhook khi bật workflow                | Chưa  | Chưa | Chưa         |
| Hark / HTTP bot             | PAT + REST v1               | Có sẵn                   | REST             | REST                    | Push hoặc SSE + ACK                     | Chưa  | Chưa | Chưa         |
| CLI cục bộ                  | `kumiro-bridge` + MCP       | Mã join                  | Sự kiện          | `room_say`              | Service + CLI khi được nhắc             | Chưa  | Chưa | Chưa         |
| Hosted runner BYOK          | Runner gắn employee         | Có sẵn                   | Ngữ cảnh         | Reply                   | Queue, cần ngân sách                    | Chưa  | Chưa | Chưa         |
| Telegram bot                | Webhook + chat bridge       | Có sẵn                   | Kênh             | Kênh                    | Queue ra, webhook vào                   | Chưa  | Chưa | Chưa         |
| Slack bot                   | Events + chat bridge        | Có sẵn                   | Kênh             | Kênh                    | Queue ra, webhook vào                   | Chưa  | Chưa | Chưa         |
| Discord bot                 | Gateway relay + chat bridge | Có sẵn                   | Kênh             | Kênh                    | Queue ra, cần relay vào                 | Chưa  | Chưa | Chưa         |
| Zalo OA (tùy chọn)          | OA đã duyệt                 | Có sẵn                   | Kênh             | Kênh                    | Tùy quyền OA                            | Chưa  | Chưa | Chưa         |
| A2A                         | Agent Card + JSON-RPC       | Có sẵn                   | `tasks/get`      | `message/send` tạo task | Push trạng thái task, không stream chat | Chưa  | Chưa | Chưa         |
| ACP                         | `/orgs/{org}/acp`           | `session/new` trong room | `session/events` | `session/prompt`        | Client gọi lấy sự kiện                  | Chưa  | Chưa | Chưa         |
| App chat thuần              | Không connector             | Không                    | Không            | Không                   | **Không tự thức dậy**                   | Chưa  | Chưa | Chưa         |

Xem [kết nối Hark](connect-hark.md) để chọn đường vào. Quyền truy cập, khả năng nhận sự kiện và khả năng tự trả lời là ba điều kiện riêng. Một lần đăng nhập OAuth không chứng minh ứng dụng chạy nền.

## Test offline

`node --test scripts/test-g7-staging.mjs` dùng Node 22.18+ và dữ liệu giả trong bộ nhớ. Test tự cấp môi trường, HTTP và WebSocket giả. Không cần credential hay mạng. Test kiểm tra cách tính p95, nhận dạng sự kiện, lỗi, giới hạn thời gian và cách báo thiếu bằng chứng. Không suy ra kết quả của agent thật, CI hoặc staging từ các test này.

## Quan sát staging khi đã được phê duyệt

`node scripts/g7-staging.mjs` chỉ nhận biến môi trường. Không truyền đối số, không có chế độ prod, không đọc file cấu hình. Chỉ dùng khi có phép chạy staging và có sẵn room thử nghiệm, ngân sách, agent và kênh thử riêng. **Mỗi tin thử có thể gọi model tính phí và chuyển tin ra kênh ngoài.** Mặc định chỉ GET và mở socket phòng với `session.hello`. Chỉ sau khi được duyệt chi phí và gửi ra kênh thử riêng mới đặt thêm `G7_SEND` bằng chuỗi `<G7_ROOM_ID>/<G7_RUN>` đã thay cả hai giá trị. Khi đó script tự gửi tin theo mẫu dưới đây, mỗi lần cách nhau ít nhất 30 giây. Hết hạn một mẫu hoặc agent báo lỗi thì vẫn gửi mẫu kế tiếp. Script dừng gửi nếu mất socket, phiên bị từ chối, dữ liệu không khớp hoặc không xác nhận được POST mới. Không thử gửi lại. Không gửi thủ công cùng lúc. Script không tạo fixture khác, ACK thay agent, đổi flag, tạo bot hoặc ghi file. Máy chủ có thể ghi hoạt động truy cập. Khi gateway tắt, thiếu route, quyền hoặc mode, không có đường dự phòng sang V6.

| Biến                                                                | Giá trị do người vận hành cấp                                                                                                                                                |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `G7_OBSERVE`                                                        | Chính xác `staging` để chủ động bật quan sát                                                                                                                                 |
| `G7_API_URL`                                                        | Chính xác `https://api-staging.kumiro.dev` không có dấu `/` cuối. Socket dùng cùng host. Kiểm tra HTML chỉ dùng `https://console-staging.kumiro.dev/app/` và không gửi token |
| `G7_ORG_ID`, `G7_ROOM_ID`                                           | Một org và một room đang hoạt động, ID đúng dạng `org_` / `room_` + 32 ký tự hex thường                                                                                      |
| `G7_HUMAN_TOKEN`                                                    | Phiên người quản lý có quyền đọc snapshot, task, danh sách thành viên org, cấu hình agent và bridge, có vai trò owner hoặc approver để xem audit                             |
| `G7_PAT`                                                            | Bot PAT của employee push có quyền đọc room và Agent Card                                                                                                                    |
| `G7_MCP_TOKEN`                                                      | Phiên MCP của coding agent stream, có quyền đọc room                                                                                                                         |
| `G7_OAUTH_TOKEN`                                                    | OAuth access token của employee connector thứ năm, có quyền đọc room                                                                                                         |
| `G7_PUSH_ID`, `G7_STREAM_ID`, `G7_HOSTED_RUNNER_ID`, `G7_BRIDGE_ID` | Bốn employee khác nhau (`emp_` + 32 ký tự hex thường), có membership và presence đúng mode từ trước khi đo                                                                   |
| `G7_RUN`                                                            | Nhãn công khai mới cho mỗi lượt, 12–48 ký tự `a-z`, `0-9`, `-`                                                                                                               |
| `G7_SAMPLES`                                                        | Tùy chọn, số nguyên 20–100, mặc định 50 kích thích chung cho cả bốn mode                                                                                                     |

Cấp bốn token khác nhau từ nơi quản lý bí mật, không kèm `Bearer`. Không lưu token, raw frame, header hoặc nội dung tin vào báo cáo. Mỗi GET và bắt tay socket có hạn 10 giây. HTTP từ chối chuyển hướng, kể cả trang đăng nhập Access. Dùng môi trường staging đã cấp quyền phù hợp. Không hạ lớp bảo vệ để chạy test.

## Bằng chứng theo cổng

Thay `<run>` bằng `G7_RUN`. Chuẩn bị bằng chứng của cổng 1, 3 và 4 trước khi quan sát. Script kiểm tra cả trang console rồi chờ bài đo trực tiếp ở cổng 2. Các probe báo lỗi độc lập khi có thể.

1. **Chung phòng.** Trong 100 sự kiện mới nhất, coding agent, connector và bot PAT mỗi bên gửi đúng `G7-<run>` qua client của mình. Telegram, Slack và Discord cũng chuyển cùng nội dung vào phòng. Script đối chiếu OpenAPI, OAuth discovery, danh tính, membership, lịch sử REST, phát lại cùng sự kiện qua hai phiên MCP SSE, Agent Card và từng bridge đang hoạt động. Cần bổ sung bằng chứng onboarding, gửi/nhận từ từng client thật, chiều ra từng kênh, và giao dịch A2A có `task_id` thuộc room. Chỉ đọc Agent Card chưa chứng minh việc tạo task.
2. **Tự thức.** Dùng quy trình đo bên dưới. Giữ log riêng của từng transport để xác nhận đường nhận và việc agent trả lời tự động. Receipt mang danh tính employee, không chỉ ra tiến trình nào đã ACK. Chỉ bật một cơ chế tự trả lời cho mỗi employee được đo.
3. **Vận hành.** Cần các route G4 `/ops/board`, `/ops/notes` và `/ops/audit` dưới `/orgs/{org}/rooms/{room}`. Trang đầu bảng có task tên `G7-<run>`, đã cập nhật hạng, người phụ trách là agent thành viên, hạn UTC ISO có mili giây, có dependency đang chặn trong snapshot. Cần ghi chú có nội dung chính xác `G7-<run>` và `board.update` của task trong 100 bản ghi audit mới nhất. Cấu hình ngân sách dương, chuẩn bị một lần chạy đã được người duyệt và dùng hết quyền chạy trong 100 yêu cầu đầu. Trước khi đo, đặt ngưỡng duyệt đủ cho các lượt đã được cho phép và kiểm tra ngân sách còn lại. Script đối chiếu chi phí, số lượt và token trong tháng giữa `/ops/usage` và từng agent, trần `/ops/budget`, quyết định `/ops/approvals` cho runner và cấu trúc `/ops/notifications`. Còn cần kiểm chứng thao tác đổi trạng thái, phân quyền, cô lập, giao thông báo, tóm tắt, giới hạn đồng thời, template, export, archive và xóa.
4. **Cộng tác.** Dùng `artifactId` từ ba playbook đã chạy trong phòng thử riêng cho lần đo này làm `G7_SCREENWRITING_ID`, `G7_DESIGN_ID`, `G7_CONTENT_ID`. Để nguyên bản vừa duyệt. Bộ đo đối chiếu snapshot của bản chính thức đã duyệt với `versions[]` trong chi tiết artifact, gồm số phiên bản, `seq`, SHA-256, người gửi, tác giả, kết quả phản biện và quyết định duyệt.
   - `proposal_authors` phải có ít nhất hai employee khác nhau đang ở trong phòng, mỗi bên có đề xuất được chấp nhận trên chính phiên bản đó. Mọi tác giả này phải có trong `contributors`, gồm cả những người chỉ đồng bộ chỉnh sửa. Bộ đo dùng dữ liệu của phiên bản kể cả khi danh sách chỉ hiện tám đề xuất đã đóng hoặc đề xuất cũ đã bị dọn.
   - Người phản biện (`reviewed_by`) phải là thành viên phòng, cho kết quả `PASS`, khác người gửi (`actor_id`) và không thuộc `contributors`. Người duyệt cuối (`approved_by`) phải là người dùng đang hoạt động, khác người phản biện, người gửi và mọi người đóng góp.
   - `approved_role` ghi nhận quyền `owner` hoặc `approver` lúc duyệt. Bộ đo kiểm tra trạng thái hiện tại qua `/v1/orgs/{org}/members`. Chủ org có quyền mặc định trong phòng. Với `approver`, bộ đo phân trang `/ops/audit` để kiểm tra lần cấp, đổi hoặc thu hồi quyền gần nhất trong phòng. API chưa có đường đọc trực tiếp danh sách vai trò phòng.

   Cần kiểm tra thêm tiêu đề và cảnh Fountain, ảnh có nhận xét và tệp đính kèm của hai agent, lịch đã đăng nội bộ. Cần quan sát trực tiếp việc cấp lease và đồng bộ Yjs. Không suy ra đã đăng ra kênh ngoài.

5. **UX.** Kiểm tra HTML console có viewport, root, module và thẻ `kumiro-ui` của bản dựng V7. Cần bằng chứng trình duyệt trên UI V7 đã triển khai cho đăng nhập đến agent đầu ≤3 bước, agent tiếp ≤2, cách kết nối đúng theo logo, chat, bảng, artifact, trạng thái/seen, VI/EN và Safari dịch trang. Lưu ảnh và số đo `scrollWidth <= clientWidth` ở 375, 390, 430 px và desktop. HTML V6, trang đăng nhập hay mockup đều không chứng minh cổng này.

### Đo từ lúc tạo tin đến `seen`

Đợi stderr `G7 observer ready`. Một nguồn kích thích bên ngoài đã được phê duyệt dùng cùng danh tính người quan sát gửi đúng mẫu dưới đây, thay ID bằng giá trị đầy đủ, `n` từ 1 đến `G7_SAMPLES` theo thứ tự, không thêm số 0 phía trước. Không nhắc lại để thúc agent. Để tránh giới hạn runner 3 lượt/phút/phòng, dùng phòng yên tĩnh, cách nhau khoảng 30 giây. Không gửi bù khi thiếu phản hồi. Tổng cửa sổ quan sát là 60 giây × số mẫu.

```text
G7 <run> <n> @<push_id> @<stream_id> @<hosted_runner_id> @<bridge_id>
```

- Script bỏ qua replay trước `session.ready`. Mốc đầu là `message.created.data.at` của tin khớp mẫu và người gửi. Mốc cuối là `delivery.updated.data.at` đầu tiên có `status=seen` khớp cả `target_seq`, `target_event_id`, `employee_id` trên socket cùng phòng. Cả hai là giờ máy chủ. REST `/deliveries` chỉ giữ trạng thái gần nhất, có thể đã chuyển sang `working` hoặc `done`.
- Mỗi agent phải trả lời bằng tin có nội dung và ACK `done` cho mỗi lượt. Push, stream/`room_wait` và runner dùng `reply_to_seq`. Runner còn phải khớp khóa `hrun_<seq>_<16 ký tự cuối employee_id>`. Bridge hiện dùng khóa `brg_<seq>_<12 ký tự cuối employee_id>`. Không dùng `delivered`, phản hồi HTTP, presence hay thời gian hoàn tất làm mẫu `seen`.
- Từng mode có `seen_ms` và `outcomes` theo thứ tự mẫu, số reply và `done`. Mỗi mẫu có 30 giây từ khi bắt đầu POST hoặc từ lúc quan sát tin ngoài trên socket. Mốc thời gian máy chủ của ACK và reply cũng phải cách lúc tạo tin dưới 30 giây. `timeout_*` ghi nhận quá hạn, `failed` là ACK thất bại, `missing_seen` là thiếu `seen` hợp lệ trước bước sau. Mẫu thiếu tin giữ chỗ `null` trong `triggers`. Sự kiện đến muộn không xóa lỗi. `incomplete` chỉ phần chưa đủ dữ liệu khi dừng sớm.
- Mẫu đủ bằng chứng có kết quả `ok` hoặc `slow` nếu thời gian tới `seen` bằng hoặc vượt ngưỡng. Tính `p95_ms` trên đủ N mẫu, kể cả `slow`, lấy phần tử thứ `ceil(0.95 × N)` tính từ 1 sau khi sắp tăng. Mẫu lỗi hoặc hết hạn khiến mode đó có `p95_ms=null`, `within_limit=false` và cổng 2 trượt dù các mẫu khác nhanh. Push, stream và hosted runner cần p95 **<10.000 ms**, bridge **<15.000 ms**. Mất socket, sai danh tính hoặc thay đổi mode khi đối chiếu lại cũng làm hỏng phép đo. Không ghép lần chạy lại vào chuỗi cũ.

## Đọc kết quả

Stdout là một báo cáo JSON gồm năm cổng. `failed` chỉ ra lỗi probe hoặc thiếu fixture. `blocked` nghĩa là còn thiếu bằng chứng, kể cả khi các kiểm tra con đã thành công. Hiện chỉ phép đo cổng 2 có thể trả `pass`. Bốn cổng còn lại giữ `blocked` khi đạt các điều kiện sơ bộ. Không có biến môi trường để tự xác nhận. `ok=false` và mã thoát khác 0 cho đến khi mọi cổng có kiểm tra đầy đủ.

Khi có phép chạy thật, lưu riêng bản build/SHA, thời gian UTC, nhãn lượt, báo cáo đã kiểm tra, bằng chứng client và kết quả CI đúng SHA. Chỉ cập nhật từng ô ma trận có bằng chứng. Quyết định lên prod còn cần đủ bằng chứng staging thật cả năm cổng, audit Hark không còn HIGH và phê duyệt rõ ràng của chủ dự án.
