# Kế hoạch Đợt R15 — Thống nhất Giao diện Sáng (Unified Light Theme)

- **Nhánh:** `ultra/r15-light-theme` (tách từ `ultra/w8-integration` sau R14 hardening)
- **Mục tiêu:** Quy hoạch toàn bộ hệ thống màu sắc, typography và tài sản giao diện của Kumiro (Landing, Console, Admin, Email W8, PWA Manifest, Service Worker Offline, Worker 404, Brand OG/Icons) về **một nguồn token chuẩn duy nhất** tại `packages/brand/src/tokens.css` + `packages/brand/src/tokens.ts`, với **giao diện sáng (`color-scheme: light`) là mặc định và duy nhất được kích hoạt** (không theo `prefers-color-scheme`).

## 1. Hạng mục và phân vùng file

1. **Nguồn Token Chuẩn & Typography (`packages/brand/src/tokens.css`, `packages/brand/src/tokens.ts`, `packages/brand/fonts/*`, `docs/design/tokens.md`)**
   - Mở rộng đầy đủ bộ biến `:root` (`color-scheme: light`): nền (`--k-bg`, `--k-bg-warm`, `--k-surface`, `--k-bg-elevated`, `--k-surface-glass`, `--k-header-bg`, `--k-hover`, `--k-active`, `--k-backdrop`), viền (`--k-border`, `--k-border-strong`), chữ 3 cấp (`--k-text`, `--k-text-secondary`, `--k-text-muted`), nhấn thương hiệu (`--k-accent`, `--k-accent-hover`, `--k-accent-fg`, `--k-accent-soft`, `--k-accent-border`, `--k-violet*`, `--k-coral*`), trạng thái ngữ nghĩa (`--k-success*`, `--k-warning*`, `--k-danger*`, `--k-info*`), `--k-focus-ring`, bo góc (`--k-radius*`), đổ bóng sáng (`--k-shadow*`), khoảng cách (`--k-space*`), và 3 họ font thống nhất (`Space Grotesk`, `Geist Variable`, `Geist Mono Variable`).
   - Giữ khối biến dark dự phòng ở selector không kích hoạt (`:root[data-future-theme="dark"]`), không dùng `@media (prefers-color-scheme: dark)`.
   - Xuất đồng bộ hằng số TypeScript tại `packages/brand/src/tokens.ts` cho email inline, Worker HTML 404, Three.js canvas và script sinh tài sản thương hiệu.

2. **Stylesheets & Theme Providers (`apps/web/src/shared/tokens.css`, `apps/web/src/v7/studio.css`, `apps/web/src/shared/task-board.css`, `apps/web/src/landing/v8.css`, `apps/web/src/landing/satellites.css`, `apps/web/src/shared/motion/motion.css`, `apps/admin/src/styles.css`, `apps/web/src/shared/theme.tsx`, `apps/admin/src/App.tsx`, `docs/v7/ux/*`)**
   - Import trực tiếp `packages/brand/src/tokens.css`, chỉ tham chiếu `var(--k-*)`.
   - Khóa `ThemeProvider` (Console) và `Admin` ở `light` duy nhất, bỏ tự động đọc `prefers-color-scheme: dark`.

3. **Landing & Console & Admin TSX/TS (`apps/web/src/landing/**`, `apps/web/src/console/**`, `apps/web/src/shared/**`, `apps/web/src/api/w3.ts`, `packages/ui/src/BrandMark.tsx`)**
   - Xóa toàn bộ mã màu `#hex`, `rgb()`, `rgba()` cứng ngoài `packages/brand/src/tokens.{css,ts}` và thay các lớp Tailwind nền tối (`text-white` trên tiêu đề sáng, `bg-[#07080c]`, `border-white/10`, v.v.) bằng token sáng chuẩn đạt WCAG AA.
   - Giữ nguyên `translate="no"` trên landing & console, giữ `VITE_V7_UI_ENABLED`, giữ nhãn `DEMO` trên hoạt cảnh demo của landing, giữ nguyên toàn bộ logic, API, flag, giá và nội dung pháp lý.

4. **Bề mặt Hệ thống (`apps/api/src/w8-status-emails.ts`, `apps/api/src/w3-crdt-collab.ts`, `apps/api/src/public-waitlist.ts`, `packages/domain/src/asset-surface.ts`, `apps/web/index.html`, `apps/admin/index.html`, `apps/web/public/manifest.webmanifest`, `apps/web/public/offline.html`, `apps/web/public/sw.js`, `apps/web/public/*.svg`, `apps/web/public/og/*.svg`, `scripts/generate-brand-assets.mjs`)**
   - Email W8 đọc màu từ `packages/brand/src/tokens.ts`.
   - Mọi `index.html` build/prerender có `<meta name="theme-color" content="#faf8f4">` và `<meta name="color-scheme" content="light">`.
   - `manifest.webmanifest` dùng `theme_color` và `background_color` sáng (`#faf8f4`).
   - Favicon, `apple-touch-icon`, `og-image` chuyển sang nền sáng thương hiệu.
   - Service Worker precache và phục vụ trang `/offline.html` sáng khi mất mạng.
   - Worker `assetSurface` trả trang HTML `404` sáng gọn thay vì plain text `"Not found"`.

## 2. Migration & Feature Flags

- **Migration:** Không tạo migration mới; giữ nguyên từng byte `0001`–`0115`.
- **Feature Flags:** Không đổi flag hay secret; giữ nguyên `VITE_V7_UI_ENABLED` và toàn bộ cờ W1–W8.

## 3. Kiểm chứng & Bằng chứng Hình ảnh

- **3 bài test tự động mới (`apps/web/src/test/r15-light-theme.test.ts`):** chứng minh FAIL trên `8d47ea9` và PASS trên `ultra/r15-light-theme`:
  - `(a)` Quét toàn repo xác nhận 0 mã màu cứng ngoài `packages/brand/src/tokens.{css,ts}` và 0 `prefers-color-scheme: dark`.
  - `(b)` Mọi `index.html` build/prerender của landing, console, admin cùng `manifest.webmanifest` có `theme-color` sáng và `color-scheme: light`.
  - `(c)` Kiểm toán toán học WCAG 2.1 AA (`>= 4.5:1` cho chữ thường, `>= 3.0:1` cho chữ lớn/viền điều khiển/focus ring) trên các cặp token chính.
- **Playwright Screenshots (`390px` và `1440px`):** chụp đầy đủ mọi màn hình Landing, Console (bao gồm empty, loading, error, offline, modal, toast, dropdown, BLOCKED board, flag-off billing), Admin và System 404/offline vào `docs/ultra/r15-screens/` kèm `docs/ultra/r15-screens/index.md`.
