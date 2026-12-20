# Đợt W0 — Kế hoạch thực hiện (`ultra/w0-integration`)

- **Nhánh:** `ultra/w0-integration` (base: `neon/v8-final-ui` @ `a4923e6`)
- **Mục tiêu:** Chốt V7/V8 và bộ chạy E2E thật cho 5 cổng V7 + runbook để Hark chạy trực tiếp trên staging mà không phải sửa code.
- **Migration mới:** Không có (giữ nguyên nguyên vẹn `0001–0049`).
- **Flag mới:** Không có flag runtime mới; khởi tạo danh mục chuẩn [docs/flags.md](../flags.md) cho toàn bộ hệ thống (tất cả flag V7/overage/tính năng mới mặc định TẮT trên prod).
- **Dependency mới:** Không thêm dependency npm nào (tự viết deterministic WCAG 2.2 AA DOM auditor [a11y-audit.ts](../../apps/web/e2e/a11y-audit.ts) thay vì cài `@axe-core/playwright` do sandboxed pnpm store).

## Hạng mục và phạm vi file

1. **W0-1 — Bộ khởi động 4 kiểu agent cho staging:**
   - Tạo `scripts/g7-agents/` (`config.mjs`, `api.mjs`, `push-agent.mjs`, `stream-agent.mjs`, `hosted-runner-agent.mjs`, `bridge-agent.mjs`, `revoke.mjs`, `index.mjs`).
   - Bật `push` (webhook HMAC-SHA256 + `reply_to_seq`), `stream` (MCP `room_join` -> `room_heartbeat` -> `room_wait` -> `room_ack` -> `room_say`), `hosted_runner` (BYOK `PUT .../runner` + presence heartbeat), `bridge` (`RoomAgentBridge` chạy trong thư mục tạm `0o700` dưới `os.tmpdir()`).
   - Lệnh `status` và `revoke` thu hồi token/session/push-target/BYOK runner sạch trên server; không ghi bất kỳ secret nào ra file trong repo.
   - Tạo `scripts/test-g7-agents.mjs` và nối vào `package.json` `"test"`.
2. **W0-2 — Nâng cấp `scripts/g7-staging.mjs` + `scripts/test-g7-staging.mjs`:**
   - Thêm `--skip-reason=<provider>:<reason>` (giữ nguyên tương thích ngược 100% cho `--skip-providers`), ghi lý do rõ vào JSON + Markdown.
   - Xuất báo cáo JSON + Markdown (`renderMarkdownReport`, `--json-out=<path>`, `--markdown-out=<path>`).
   - Đo và báo cáo cả `p50` và `p95` cho `time-to-seen` và `time-to-first-reply` ở Gate 2 (`seen_p50_ms`, `seen_p95_ms`, `reply_ms`, `reply_p50_ms`, `reply_p95_ms`).
3. **W0-3 — Gate 4 đa lĩnh vực & duyệt người:**
   - Cập nhật `scripts/g7-seed.mjs` và `scripts/g7-staging.mjs` + test mới trong `scripts/test-g7-staging.mjs`.
   - Hỗ trợ `--await-human-approval` (seed 3 artifact `placeholder-...` cho `screenwriting`/`design`/`content`, kiểm tra `/sync` handshake và negative pre-approval `409` trên `/fountain` + `"draft"` trên `/calendar`, dừng trước `/approve` để người thật duyệt) và `--verify-specialist` (kiểm tra human approval, separation of duties, `/sync`, `/fountain`, `/board`, `/calendar` published).
4. **W0-4 — Gate 5 UX Playwright 5 kích thước + a11y:**
   - Tạo `apps/web/e2e/a11y-audit.ts` (WCAG 2.2 AA checks, `0` serious/critical errors).
   - Tạo `apps/web/e2e/v8-gate5-ux-journey.spec.ts` chạy luồng đăng ký fixture -> OAuth callback -> onboarding -> tạo phòng & mời agent 1 -> nhận trả lời live WS -> mời agent 2; chụp ảnh từng bước vào `artifacts/w0/` + `artifacts/w0/manifest.json`; đếm số bước (`<= 4`).
   - Mở rộng `v8-motion.spec.ts`, `v8-satellites.spec.ts`, `v8-console-evidence.spec.ts` ra đủ 5 kích thước `375 / 390 / 430 / 768 / 1280`; cập nhật `apps/web/playwright.v8.config.ts` và `.github/workflows/v8-playwright-evidence.yml`.
5. **W0-5 — Runbook staging & tài liệu Phần D:**
   - Tạo `docs/runbooks/v7-staging-gates.md` để Hark chạy 5 gate trên staging không cần sửa code.
   - Tạo `docs/decisions-pending.md` trình bày phương án Phần D (D1–D7) cho owner.

## Rủi ro và kiểm soát

- Không sửa bất kỳ test cũ nào trong `scripts/test-g7-staging.mjs` (34 test giữ nguyên).
- Không commit file `.png` nhị phân để tránh lỗi giải mã UTF-8 trong `secret-safety.mjs`; lưu ảnh thực tế trong `artifacts/w0/` (đã ignore nhị phân) kèm `artifacts/w0/manifest.json` được theo dõi.
- Ghi rõ trong `docs/ultra/w0-selfcheck.md`: `"5 gate staging CHƯA chạy, chờ Hark"`.
