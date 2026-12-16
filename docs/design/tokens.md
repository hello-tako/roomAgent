# Kumiro Design Tokens & Unified Light Theme (`R15`)

Tài liệu này mô tả hệ thống design token chuẩn duy nhất của Kumiro tại `packages/brand/src/tokens.css` (CSS Custom Properties) và `packages/brand/src/tokens.ts` (TypeScript constants cho email inline, Worker HTML 404, WebGL/Three.js và script sinh tài sản thương hiệu).

## 1. Nguyên tắc chủ đạo

1. **Một nguồn sự thật duy nhất (`Single Source of Truth`):** Mọi ứng dụng giao diện (`apps/landing`, `apps/web` Console & V7 Studio, `apps/admin`) và mọi bề mặt hệ thống (Email W8, PWA `manifest.webmanifest`, Service Worker `offline.html`, Worker `assetSurface` 404, OG images, favicons) đều kế thừa từ `packages/brand/src/tokens.css` và `packages/brand/src/tokens.ts`.
2. **Giao diện sáng duy nhất (`color-scheme: light`):** Giao diện sáng là chế độ mặc định và duy nhất được kích hoạt trên `:root`. Hệ thống **không** tự chuyển sang tối theo `@media (prefers-color-scheme: dark)`. Khối biến màu tối dự phòng được giữ ở selector không kích hoạt (`:root[data-future-theme="dark"]`) cho định hướng tương lai mà không ảnh hưởng runtime.
3. **Không mã màu cứng ngoài file token:** Mọi file `.tsx`, `.ts`, `.css` ngoài `packages/brand/src/tokens.{css,ts}` bắt buộc dùng `var(--k-*)` hoặc hằng số xuất từ `packages/brand/src/tokens.ts`, được kiểm chứng tự động trong CI (`R15-a`).

## 2. Hệ màu thương hiệu & Tương phản WCAG 2.1 AA

| Nhóm            | Biến CSS               | Giá trị chuẩn         | Vai trò & Tương phản trên nền sáng                                                |
| --------------- | ---------------------- | --------------------- | --------------------------------------------------------------------------------- |
| Thương hiệu     | `--k-indigo`           | `#3b2be0`             | Màu nhấn chính (Indigo); tương phản `7.59:1` trên `#faf8f4`, `8.05:1` / `#ffffff` |
| Thương hiệu     | `--k-coral`            | `#ff6b4a`             | Điểm nhấn phụ (Coral) cho tín hiệu trực quan, badge hoạt động                     |
| Thương hiệu     | `--k-cream`            | `#fff4e6`             | Nền kem ấm thương hiệu (Hero tint, OG backdrop, print surface)                    |
| Thương hiệu     | `--k-ink`              | `#12112a`             | Mực chính (Ink); tương phản `17.38:1` trên `#faf8f4`, `18.43:1` trên `#ffffff`    |
| Nền             | `--k-bg`               | `#faf8f4`             | Canvas giấy kem dịu mắt cho phiên làm việc dài trên Landing, Console, Admin       |
| Nền nổi         | `--k-surface`          | `#ffffff`             | Bề mặt thẻ, bảng, hộp thoại, khung soạn thảo                                      |
| Nền tầng phụ    | `--k-bg-elevated`      | `#fffaf3`             | Vùng lồng bên trong thẻ, thanh công cụ, cột Kanban, khối mã                       |
| Chữ 3 cấp       | `--k-text`             | `#12112a`             | Chữ cấp 1 (`>= 16.9:1` AAA)                                                       |
| Chữ 3 cấp       | `--k-text-secondary`   | `#373552`             | Chữ cấp 2 (`>= 10.7:1` AAA)                                                       |
| Chữ 3 cấp       | `--k-text-muted`       | `#5c5975`             | Chữ cấp 3 / chú thích (`>= 6.1:1` AA+)                                            |
| Viền & Focus    | `--k-border`           | `#dfd9ce`             | Đường chia vùng và khung thẻ tinh tế                                              |
| Viền điều khiển | `--k-border-strong`    | `#8a859e`             | Viền input, select, button phụ (`>= 3.26:1` đạt WCAG 1.4.11 Non-text AA)          |
| Focus Ring      | `--k-focus-ring`       | `#3b2be0`             | Vòng focus bàn phím rõ nét (`>= 7.41:1` trên nền sáng)                            |
| Trạng thái      | `--k-success` / `soft` | `#09633d` / `#e6f6ef` | Thành công / trực tuyến (`6.56:1` trên nền soft)                                  |
| Trạng thái      | `--k-warning` / `soft` | `#774600` / `#fff3db` | Cảnh báo / chờ duyệt (`7.18:1` trên nền soft)                                     |
| Trạng thái      | `--k-danger` / `soft`  | `#af2540` / `#fdecef` | Lỗi / khóa / cảnh báo nghiêm trọng (`5.83:1` trên nền soft)                       |

## 3. Lựa chọn Typography & Lý do kỹ thuật

Kumiro chuẩn hóa đúng **3 họ font tự lưu trữ (`font-src 'self'`)** từ `packages/brand/fonts/`, dùng đồng nhất trên **Landing, Console và Admin**:

1. **Tiêu đề (`--k-font-display` / `--k-display`):** `"Space Grotesk", "Geist Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`
   - **Lý do:** Nét hình học sắc gọn tạo bản sắc thị giác đặc trưng của Kumiro ở các tiêu đề lớn (`h1`, `h2`, `h3`), wordmark và số liệu KPI, giữ nhịp biên tập rõ ràng trên nền giấy sáng.
2. **Thân chữ Sans (`--k-font-sans` / `--k-body`):** `"Geist Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif`
   - **Lý do:** Variable font (`100..900`) tự lưu trữ theo giấy phép SIL OFL 1.1 kèm đầy đủ subset **`vietnamese`** và **`latin-ext`**, có chiều cao chữ thường (`x-height`) thoáng giúp đọc rõ ở cỡ `12px–15px` trong bảng việc, luồng chat đa agent và biểu mẫu quản trị, đồng thời fallback mượt sang hệ font CJK bản địa cho tiếng Nhật (`ja`) và giữ nguyên tính ổn định bố cục cùng `translate="no"`.
3. **Mã nguồn & Định danh (`--k-font-mono` / `--k-mono`):** `"Geist Mono Variable", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
   - **Lý do:** Phân biệt tức thì các cặp ký tự dễ nhầm (`0`/`O`, `1`/`l`/`I`) trong lệnh cài MCP một chạm, mã phiên, SHA kiểm toán, diff code và log runtime; đồng bộ chiều cao dòng với `Geist Variable` và hỗ trợ sẵn dấu tiếng Việt trong chú thích lệnh.
