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

`node scripts/g7-staging.mjs --gates=1,2,3,4,5` chọn các cổng cần chạy. Bỏ `--gates` để chạy cả năm. Có thể chọn một cổng hoặc một tập con như `--gates=3,5`. Không ghi khoảng trắng, lặp số hoặc truyền token qua dòng lệnh. Cấu hình qua môi trường, không đọc file và không có chế độ prod. Chỉ chạy khi đã được phép dùng staging. Dùng dữ liệu công khai `placeholder-` trong room thử riêng.

**Mỗi tin thử có thể gọi model tính phí và chuyển tin ra kênh ngoài.** Mặc định chỉ GET và mở socket với `session.hello` nếu chọn cổng 2. Hai cách ghi có xác nhận riêng là `G7_SEND` cho cổng 2 và `--seed` kèm `G7_SEED` cho cổng 4. Script không ACK thay agent, đổi flag, tạo bot hoặc ghi file. Khi gateway tắt, thiếu route, quyền hoặc mode, không có đường dự phòng sang V6.

### Chọn cổng và cấu hình tối thiểu

Mọi cổng cần `G7_OBSERVE=staging`. Cổng 1–4 dùng thêm `G7_API_URL`, `G7_ORG_ID`, `G7_ROOM_ID`, `G7_HUMAN_TOKEN`. Khi chọn nhiều cổng, cấp hợp các biến của các hàng tương ứng. Mỗi lệnh dưới đây chạy từ thư mục gốc dự án.

| Lệnh                                           | Biến bổ sung và thao tác                                                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `node scripts/g7-staging.mjs --gates=1`        | `G7_RUN`, `G7_PAT`, `G7_MCP_TOKEN`, `G7_OAUTH_TOKEN`, `G7_PUSH_ID`, `G7_STREAM_ID`. Chuẩn bị tin đánh dấu từ từng client và kênh đã chọn. |
| `node scripts/g7-staging.mjs --gates=2`        | `G7_RUN` và bốn ID mode. Chọn nguồn gửi bên dưới. Quan sát đủ 30 mẫu mặc định.                                                            |
| `node scripts/g7-staging.mjs --gates=3`        | `G7_RUN`, `G7_HOSTED_RUNNER_ID`. Chuẩn bị task, ghi chú, ngân sách, lần chạy và audit như mục 3.                                          |
| `node scripts/g7-staging.mjs --gates=4`        | Đọc ba ID artifact đã duyệt trong mục 4. Không cần `G7_RUN` cho chế độ đọc.                                                               |
| `node scripts/g7-staging.mjs --gates=4 --seed` | Tạo bộ ba mới theo quy trình bên dưới, không cấp ba ID artifact cũ.                                                                       |
| `node scripts/g7-staging.mjs --gates=5`        | Chỉ cần `G7_OBSERVE`. Đọc HTML công khai, không gọi API hay mở socket. Kiểm tra trình duyệt riêng theo mục 5.                             |

Khi thiếu token của một hoặc nhiều nhà cung cấp, ví dụ Slack và Discord, chạy `node scripts/g7-staging.mjs --gates=1 --skip-providers=slack,discord`. Danh sách cho phép gồm `telegram`, `slack`, `discord`. Mỗi kênh bỏ qua hiện `"SKIPPED"` trong `evidence` của cổng 1, không bao giờ tính là `pass`. Nếu bỏ cả ba, script không đọc danh sách bridge cho cổng 1. Các kênh còn lại vẫn cần bằng chứng vào phòng. Không tự bỏ qua lỗi, không cần đưa token nhà cung cấp vào script. Tùy chọn này chỉ bỏ kiểm tra, không ngắt bridge và không ngăn chuyển tin ra ngoài.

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
| `G7_SAMPLES`                                                        | Tùy chọn, số nguyên 20–100, mặc định 30 kích thích chung cho cả bốn mode                                                                                                     |

Dùng token riêng cho từng danh tính cần đo, không kèm `Bearer`. Không lưu token, raw frame, header hoặc nội dung tin vào báo cáo. Mỗi yêu cầu HTTP và bắt tay socket có hạn 10 giây. HTTP từ chối chuyển hướng, kể cả trang đăng nhập Access. Dùng môi trường staging đã cấp quyền phù hợp. Không hạ lớp bảo vệ để chạy test.

## Bằng chứng theo cổng

Thay `<run>` bằng `G7_RUN`, ví dụ `placeholder-run`. Chuẩn bị dữ liệu cho các cổng đã chọn. Nếu chọn nhiều cổng, cổng 2 luôn chạy cuối. Các probe báo lỗi độc lập khi có thể.

1. **Chung phòng.** Trong 100 sự kiện mới nhất, coding agent, connector và bot PAT mỗi bên gửi đúng `G7-<run>` qua client của mình. Telegram, Slack và Discord cũng chuyển cùng nội dung vào phòng. Script đối chiếu OpenAPI, OAuth discovery, danh tính, membership, lịch sử REST, phát lại cùng sự kiện qua hai phiên MCP SSE, Agent Card và từng bridge đang hoạt động. Cần bổ sung bằng chứng onboarding, gửi/nhận từ từng client thật, chiều ra từng kênh, và giao dịch A2A có `task_id` thuộc room. Chỉ đọc Agent Card chưa chứng minh việc tạo task.
2. **Tự thức.** Dùng quy trình đo bên dưới. Giữ log riêng của từng transport để xác nhận đường nhận và việc agent trả lời tự động. Receipt mang danh tính employee, không chỉ ra tiến trình nào đã ACK. Chỉ bật một cơ chế tự trả lời cho mỗi employee được đo.
3. **Vận hành.** Cần các route G4 `/ops/board`, `/ops/notes` và `/ops/audit` dưới `/orgs/{org}/rooms/{room}`. Trang đầu bảng có task tên `G7-<run>`, đã cập nhật hạng, người phụ trách là agent thành viên, hạn UTC ISO có mili giây, có dependency đang chặn trong snapshot. Cần ghi chú có nội dung chính xác `G7-<run>` và `board.update` của task trong 100 bản ghi audit mới nhất. Cấu hình ngân sách dương, chuẩn bị một lần chạy đã được người duyệt và dùng hết quyền chạy trong 100 yêu cầu đầu. Trước khi đo, đặt ngưỡng duyệt đủ cho các lượt đã được cho phép và kiểm tra ngân sách còn lại. Script đối chiếu chi phí, số lượt và token trong tháng giữa `/ops/usage` và từng agent, trần `/ops/budget`, quyết định `/ops/approvals` cho runner và cấu trúc `/ops/notifications`. Còn cần kiểm chứng thao tác đổi trạng thái, phân quyền, cô lập, giao thông báo, tóm tắt, giới hạn đồng thời, template, export, archive và xóa.
4. **Cộng tác.** Dùng `artifactId` từ ba playbook đã chạy trong phòng thử riêng cho lần đo này làm `G7_SCREENWRITING_ID`, `G7_DESIGN_ID`, `G7_CONTENT_ID`. Để nguyên bản vừa duyệt. Bộ đo đối chiếu snapshot của bản chính thức đã duyệt với `versions[]` trong chi tiết artifact, gồm số phiên bản, `seq`, SHA-256, người gửi, tác giả, kết quả phản biện và quyết định duyệt.
   - `proposal_authors` phải có ít nhất hai employee khác nhau đang ở trong phòng, mỗi bên có đề xuất được chấp nhận trên chính phiên bản đó. Mọi tác giả này phải có trong `contributors`, gồm cả những người chỉ đồng bộ chỉnh sửa. Bộ đo dùng dữ liệu của phiên bản kể cả khi danh sách chỉ hiện tám đề xuất đã đóng hoặc đề xuất cũ đã bị dọn.
   - Người phản biện (`reviewed_by`) phải là thành viên phòng, cho kết quả `PASS`, khác người gửi (`actor_id`) và không thuộc `contributors`. Người duyệt cuối (`approved_by`) phải là người dùng đang hoạt động, khác người phản biện, người gửi và mọi người đóng góp.
   - `approved_role` ghi nhận quyền `owner` hoặc `approver` lúc duyệt. Bộ đo kiểm tra trạng thái hiện tại qua `/v1/orgs/{org}/members`. Chủ org có quyền mặc định trong phòng. Với `approver`, bộ đo phân trang `/ops/audit` để kiểm tra lần cấp, đổi hoặc thu hồi quyền gần nhất trong phòng. API chưa có đường đọc trực tiếp danh sách vai trò phòng.

   Cần kiểm tra thêm tiêu đề và cảnh Fountain, ảnh có nhận xét và tệp đính kèm của hai agent, lịch đã đăng nội bộ. Cần quan sát trực tiếp việc cấp lease và đồng bộ Yjs. Không suy ra đã đăng ra kênh ngoài.

5. **UX.** Kiểm tra HTML console có viewport, root, module và thẻ `kumiro-ui` của bản dựng V7. Cần bằng chứng trình duyệt trên UI V7 đã triển khai cho đăng nhập đến agent đầu ≤3 bước, agent tiếp ≤2, cách kết nối đúng theo logo, chat, bảng, artifact, trạng thái/seen, VI/EN và Safari dịch trang. Lưu ảnh và số đo `scrollWidth <= clientWidth` ở 375, 390, 430 px và desktop. HTML V6, trang đăng nhập hay mockup đều không chứng minh cổng này.

### Cổng 4 · Tạo dữ liệu qua API

Chỉ chạy trên bản staging có API specialist G5, trong phòng thử riêng, với quyền ghi và duyệt dữ liệu `placeholder-` đã được cấp. Dùng `--gates=4 --seed` và đặt `G7_SEED` chính xác bằng `<G7_ROOM_ID>/<G7_RUN>` sau khi thay cả hai giá trị. Chọn nhãn mới mỗi lần. Bỏ các biến ID artifact của chế độ đọc. Riêng `G7_SEED` không kích hoạt ghi.

- Dùng `G7_HUMAN_TOKEN` của owner hoặc approver có quyền đọc thành viên org, đọc phòng, tạo, sửa và duyệt artifact. Danh tính này chấp nhận đề xuất, duyệt phiên bản và đăng lịch nội bộ.
- Dùng `G7_AUTHOR1_ID`, `G7_AUTHOR1_TOKEN`, `G7_AUTHOR2_ID`, `G7_AUTHOR2_TOKEN` cho hai employee có `artifact.read` và `artifact.create`. Dùng `G7_REVIEWER_ID`, `G7_REVIEWER_TOKEN` cho employee QA có `artifact.read` và `artifact.review`. Cả ba phải là thành viên khác nhau, ID `emp_` + 32 ký tự hex thường. Script gửi ID employee cùng phiên tương ứng qua `x-employee-id`.
- Sau khi kiểm tra membership, script tạo lần lượt `screenwriting`, `design`, `content` qua `/ops/artifacts`. Mỗi tác giả lấy lease cho một vùng, gửi đề xuất rồi nhả lease. Sau hai quyết định chấp nhận, tác giả đầu gửi phiên bản. Phiên QA đọc lại hai vùng trước khi gửi `PASS`. Phiên người duyệt đọc lại nội dung, tác giả, người phản biện và SHA-256 trước khi duyệt bằng đúng hash.
- Script kiểm tra `/versions/1/fountain` có đủ hai cảnh và lời thoại. Với design, script tải một brief và hai PNG một điểm ảnh qua `/artifacts` của phòng, kiểm tra `/versions/1/board` có đúng tác giả, tệp và ghim nhận xét. Với content, script gọi `/versions/1/publish` cho hai mục đã đến hạn rồi kiểm tra `/versions/1/calendar` có đủ biên nhận `published`, `destination=local`. Không đăng lên mạng xã hội.
- `evidence.seeded` lưu ID từng bản nháp đã tạo. Nếu lỗi, dừng tại bước đó, kiểm tra dữ liệu tạo dở trong phòng trước khi thử lại. Không tự xóa hay tiếp tục bản nháp cũ. Để đọc lại, bỏ `--seed`, cấp ba ID trả về cho các biến tương ứng ở mục 4. Chế độ đọc chỉ kiểm tra lịch sử và bản đã duyệt. Quyết định trong seed do script tạo, vẫn cần bằng chứng con người phản biện, duyệt và đồng bộ trực tiếp.

### Cổng 2 · Đo từ lúc tạo tin đến `seen`

Mặc định script chờ nguồn gửi bên ngoài. Chọn một trong các cách sau cho cả chuỗi, không trộn nguồn giữa các mẫu.

- Đặt `G7_SENDER_ID` bằng ID `usr_` + 32 ký tự hex thường của người gửi độc lập trong phòng. ID này phải khác người quan sát. `evidence.source` là `external_human`. Nếu không đặt biến nguồn nào, có thể dùng client ngoài với cùng danh tính người quan sát (`passive_human`).
- Đặt `G7_SOURCE_BRIDGE_ID` bằng ID `chb_` + 32 ký tự hex thường của một bridge Telegram, Slack hoặc Discord đang hoạt động trong phòng, có `allow_agent_trigger=true`. Dùng một người gửi duy nhất trên kênh đó. Script đối chiếu bridge, platform, employee và giữ cố định người gửi từ tin khớp đầu tiên. Báo cáo chỉ nêu tên platform. Đây là phép đo từ khi phòng nhận tin, không tính thời gian vận chuyển trước khi tin vào phòng.
- Chỉ khi được duyệt chi phí và gửi ra kênh thử, đặt `G7_SEND` bằng `<G7_ROOM_ID>/<G7_RUN>` để chính script gửi (`observer_post`). Không đặt biến nguồn khác, không gửi thủ công. Mỗi POST cách nhau ít nhất 30 giây. Mẫu hết hạn hoặc ACK lỗi vẫn được ghi nhận và tiếp tục. Mất socket, phiên bị từ chối, dữ liệu không khớp hoặc không xác nhận được POST mới sẽ dừng gửi. Không tự thử lại.

Với nguồn ngoài, đợi stderr `G7 observer ready` rồi gửi đúng mẫu dưới đây, thay ID bằng giá trị đầy đủ, `n` từ 1 đến `G7_SAMPLES` theo thứ tự, không thêm số 0 phía trước. Không tự thêm tiền tố kênh. Để tránh giới hạn runner 3 lượt/phút/phòng, dùng phòng yên tĩnh, cách nhau khoảng 30 giây. Không gửi bù khi thiếu phản hồi. Tổng cửa sổ quan sát là 60 giây × số mẫu.

```text
G7 <run> <n> @<push_id> @<stream_id> @<hosted_runner_id> @<bridge_id>
```

- Script bỏ qua replay trước `session.ready`. Mốc đầu là `message.created.data.at` của tin khớp mẫu và người gửi. Mốc cuối là `delivery.updated.data.at` đầu tiên có `status=seen` khớp cả `target_seq`, `target_event_id`, `employee_id` trên socket cùng phòng. Cả hai là giờ máy chủ. REST `/deliveries` chỉ giữ trạng thái gần nhất, có thể đã chuyển sang `working` hoặc `done`.
- Mỗi agent phải trả lời bằng tin có nội dung và ACK `done` cho mỗi lượt. Push, stream/`room_wait` và runner dùng `reply_to_seq`. Runner còn phải khớp khóa `hrun_<seq>_<16 ký tự cuối employee_id>`. Bridge hiện dùng khóa `brg_<seq>_<12 ký tự cuối employee_id>`. Không dùng `delivered`, phản hồi HTTP, presence hay thời gian hoàn tất làm mẫu `seen`.
- Từng mode có `seen_ms` và `outcomes` theo thứ tự mẫu, số reply và `done`. Mỗi mẫu có 30 giây từ khi bắt đầu POST hoặc từ lúc quan sát tin ngoài trên socket. Mốc thời gian máy chủ của ACK và reply cũng phải cách lúc tạo tin dưới 30 giây. `timeout_*` ghi nhận quá hạn, `failed` là ACK thất bại, `missing_seen` là thiếu `seen` hợp lệ trước bước sau. Mẫu thiếu tin giữ chỗ `null` trong `triggers`. Sự kiện đến muộn không xóa lỗi. `incomplete` chỉ phần chưa đủ dữ liệu khi dừng sớm.
- Mẫu đủ bằng chứng có kết quả `ok` hoặc `slow` nếu thời gian tới `seen` bằng hoặc vượt ngưỡng. Tính `p95_ms` trên đủ N mẫu, kể cả `slow`, lấy phần tử thứ `ceil(0.95 × N)` tính từ 1 sau khi sắp tăng. Mẫu lỗi hoặc hết hạn khiến mode đó có `p95_ms=null`, `within_limit=false` và cổng 2 trượt dù các mẫu khác nhanh. Push, stream và hosted runner cần p95 **<10.000 ms**, bridge **<15.000 ms**. Mất socket, sai danh tính hoặc thay đổi mode khi đối chiếu lại cũng làm hỏng phép đo. Không ghép lần chạy lại vào chuỗi cũ.

## Đọc kết quả

Stdout là một báo cáo JSON chỉ gồm các cổng được chọn, xếp theo số cổng. `failed` chỉ ra lỗi probe hoặc thiếu fixture. `blocked` nghĩa là còn thiếu bằng chứng, kể cả khi các kiểm tra con đã thành công. Hiện chỉ phép đo cổng 2 có thể trả `pass`. Bốn cổng còn lại giữ `blocked` khi đạt các điều kiện sơ bộ. Không có biến môi trường để tự xác nhận. `ok=true` và mã thoát 0 chỉ khi mọi cổng được chọn đều `pass`. Kết quả riêng cổng 2 không chứng minh cả năm cổng.

Khi có phép chạy thật, lưu riêng bản build/SHA, thời gian UTC, nhãn lượt, báo cáo đã kiểm tra, bằng chứng client và kết quả CI đúng SHA. Chỉ cập nhật từng ô ma trận có bằng chứng. Quyết định lên prod còn cần đủ bằng chứng staging thật cả năm cổng, audit Hark không còn HIGH và phê duyệt rõ ràng của chủ dự án.
