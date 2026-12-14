# G5a — Chọn cơ chế cộng tác cho Kumiro

**Đề xuất chọn Yjs làm CRDT cho văn bản trong bản nháp.** Khi kết nối lại, mỗi bên dùng vector trạng thái để chỉ gửi phần còn thiếu. Yjs chạy bằng JavaScript, không cần khởi tạo WebAssembly. Kumiro cần lưu các mốc gửi duyệt, nên khả năng truy vấn lịch sử chi tiết của Automerge ít ảnh hưởng đến quyết định hiện tại. Nên xem xét lại nếu người dùng cần phân nhánh và xem lại từng lần sửa ngoại tuyến giữa các mốc duyệt.

## Bằng chứng và đánh đổi

| Tiêu chí                        | Yjs                                                                                                                                     | Automerge                                                                                                                                                                                                                                                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gói npm sau giải nén            | [yjs 13.6.33](https://registry.npmjs.org/yjs/13.6.33) · 2.308.376 byte                                                                  | [@automerge/automerge 3.5.0](https://registry.npmjs.org/@automerge/automerge/3.5.0) · 47.529.812 byte                                                                                                                                                                                    |
| Tài liệu mã hóa sau phép thử B4 | 159.929 byte                                                                                                                            | 129.116 byte                                                                                                                                                                                                                                                                             |
| Sửa đồng thời                   | [Cập nhật nhị phân](https://docs.yjs.dev/api/document-updates) có thể đến sai thứ tự hoặc lặp. Các bản sao hội tụ khi nhận đủ cập nhật. | [Hợp nhất](https://automerge.org/docs/reference/documents/conflicts/) các ký tự chèn đồng thời. Khi hai bên gán cùng thuộc tính, có thể xem cả các giá trị bị che bằng `getConflicts`.                                                                                                   |
| Lưu và khôi phục                | `encodeStateAsUpdate` lưu toàn trạng thái khi bỏ qua vector đích. `mergeUpdates` không tự thu gom nội dung đã xóa.                      | [`save`](https://automerge.org/automerge/api-docs/js/functions/save.html) tạo bản nén. Có thể [ghi phần tăng thêm](https://automerge.org/automerge/api-docs/js/functions/saveIncremental.html) và [xem lại theo heads](https://automerge.org/automerge/api-docs/js/functions/view.html). |

Số liệu npm lấy từ `dist.unpackedSize` ngày 14/12/2026, gồm các bản đóng gói trong từng gói, chưa tính phụ thuộc cài riêng. Automerge có điểm vào `workerd` cho [WebAssembly](https://automerge.org/docs/reference/library-initialization/). Cần đo riêng dung lượng Worker sau khi đóng gói.

Trong [bảng kết quả B4 đầu tiên](https://github.com/dmonad/crdt-benchmarks#results), Automerge cho tài liệu nhỏ hơn. Phép thử dùng một máy khách với 259.778 thao tác trên Node.js 20.5.0. Mô tả cách gộp giao dịch chưa nhất quán. Không thể suy ra kết quả cho hai phiên bản npm trên hoặc cho nhiều người cùng sửa trên Durable Object (DO).

## Ranh giới dữ liệu và phục hồi

[API hiện tại](../../apps/api/src/artifacts-route.ts) định tuyến `ArtifactDO` theo tổ chức (`artifacts:${orgId}`). Giữ [ArtifactDO](../../durable-objects/artifact/src/artifact-do.ts) làm nơi cấp phiên bản, kiểm quyền duyệt và phát sự kiện qua outbox. Đề xuất một DO bản nháp cho mỗi bộ `(orgId, roomId, artifactId)` để thao tác gõ không dồn vào một DO toàn tổ chức. [RoomDO](../../durable-objects/room/src/room-do.ts) tiếp tục quản lý luồng sự kiện phòng, chỉ nhận thông báo về các mốc cộng tác.

1. **Ghi bản nháp.** Khi mở phiên và khi ghi, kiểm tra tổ chức, phòng của artifact, tư cách thành viên và quyền thao tác. DO ghi cập nhật, số thứ tự `seq` và khóa chống lặp vào [SQLite cục bộ](https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/) trước khi xác nhận. Bộ nhớ có thể mất khi DO ngủ.
2. **Chụp trạng thái.** Khi nhật ký đạt ngưỡng dung lượng hoặc có yêu cầu gửi duyệt, cố định trạng thái tại `seq = n`. Ghi ảnh chụp nhị phân vào khóa R2 riêng theo tổ chức, phòng, artifact, `n` và SHA-256. Kiểm tra mã băm rồi mới cập nhật con trỏ trong SQLite nếu `n` mới hơn. Chỉ khi đó mới bỏ các cập nhật đến `n`. Nếu ghi lỗi, giữ nhật ký để thử lại. Khi khởi động lại, nạp ảnh đã kiểm chứng và phát lại phần sau `n`.
3. **Gửi duyệt.** Kết xuất đúng mốc `n` thành Markdown hoặc JSON theo [loại và giới hạn hiện có](../../packages/domain/src/artifact.ts). Gửi qua `ArtifactDO` với khóa chống lặp gắn với mốc đó. [D1](../../migrations/0008_phase7_artifacts.sql) lưu chỉ mục phiên bản, khóa R2 và mã băm. Ảnh chụp phục hồi nằm ngoài danh sách phiên bản công khai. `canonical_version` có thể tăng trước khi duyệt.

## Quyền sửa theo vùng và quyết định duyệt

Agent xin quyền sửa tạm thời (lease) theo ID vùng ổn định, tách khỏi [lease đường dẫn của TaskDO](../../durable-objects/task/src/task-do.ts). DO bản nháp chỉ cấp lease cho một agent nếu không có agent khác giữ vùng đó, vùng cha hay vùng con. Hai vùng rời nhau có thể sửa song song. Mỗi lần gia hạn hoặc ghi, DO kiểm tra trong cùng giao dịch xem người gửi còn giữ lease, thời hạn theo đồng hồ máy chủ còn hiệu lực và số thế hệ còn khớp hay không. Sau khi trả hoặc hết hạn, lần cấp tiếp theo tăng số thế hệ để chặn lệnh cũ.

Agent gửi đề xuất có cấu trúc gồm vùng, mã băm nội dung gốc và phần thay đổi. DO kiểm tra phạm vi, từ chối cập nhật nhị phân tùy ý từ agent. Người vẫn có thể sửa trong lúc agent làm việc. Nếu đoạn gốc đã đổi, giữ hai bản để đối chiếu và yêu cầu cập nhật đề xuất. Chỉ áp dụng phần được người duyệt chấp nhận.

| Loại          | Vùng sửa                     | Phạm vi duyệt của một phiên bản                                                                                                                   |
| ------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tài liệu      | Đoạn hoặc mục                | Xem phần thêm, xóa theo đoạn rồi duyệt toàn bản kết xuất.                                                                                         |
| Kịch bản      | Cảnh hoặc câu thoại          | Soát thoại theo nhân vật và thứ tự cảnh. Xuất Fountain từ bản đã duyệt.                                                                           |
| Thiết kế      | Thẻ trên bảng hoặc phương án | Ghim nhận xét theo tọa độ chuẩn hóa trên đúng phiên bản ảnh. Ảnh thay thế tạo phiên bản mới. Tệp nằm ở R2, bảng lưu tham chiếu và liên kết Figma. |
| Lịch nội dung | Bài viết theo kênh           | Duyệt cùng nội dung, kênh và giờ đăng. Chỉ đăng đúng phiên bản đã duyệt, ghi nhận kết quả riêng cho từng kênh.                                    |

Chấp nhận một đề xuất chỉ sửa bản nháp. Gắn [kết quả phản biện](../../packages/domain/src/events.ts) (`PASS`, `FAIL`, `REVISION_REQUIRED`) và quyết định duyệt cuối với đúng artifact và phiên bản bất biến. Giữ quy tắc cấm tự duyệt. Bản sửa mới phải được duyệt lại.

**Trước khi triển khai**, cần phê duyệt lựa chọn này. Sau đó kiểm chứng với hai agent và một người cùng sửa, gồm gửi trùng, cấp lại lease, mất phiên khi ghi R2 và từ chối truy cập chéo phòng hoặc tổ chức. Đo dung lượng Worker, số byte đồng bộ lại, kích thước ảnh chụp và thời gian phục hồi p95 trên cùng dữ liệu tiếng Việt.
