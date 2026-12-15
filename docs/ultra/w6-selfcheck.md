# Biên bản Tự kiểm 9 Cổng — Đợt W6 (`ultra/w6-integration`)

- **Nhánh:** `ultra/w6-integration` (xếp chồng trên `ultra/w3-integration`, 0 migration mới — giữ nguyên `0001..0079`)
- **Commit chính:** `672424a` (`W6-plan`), `fa171fd` (`W6-1..W6-8`), `beff028` (`W6-fix`)
- **Flag mặc định TẮT (`"0"`):** `W6_CONSOLE_V2_ENABLED`, `W6_PACK_ONBOARDING_ENABLED`, `W6_PWA_PUSH_ENABLED`, `W6_PERSONA_LANDING_ENABLED` (gắn cờ cả backend `apps/api/src/ultra-flags.ts` và frontend `apps/web/src/shared/constants.ts`, đăng ký trong `docs/flags.md`).

## 1. Kết quả Cổng Tự Kiểm 1–9

1. **`pnpm test` xanh & tổng test tăng:** **ĐẠT** — Tổng **`860` test pass** (`801` Vitest: `496` API + `97` + `89` web + `74` + `17` + `14` + `12` + `2`; cộng `59` Node test gồm `test-i18n-completeness.mjs` kiểm tra `269` leaf key `en`/`vi`/`ja`). Vượt mốc `768`.
2. **`typecheck`, `lint`, `prettier --check .`:** **ĐẠT** — `pnpm typecheck` (`17` workspace projects `0` lỗi), `pnpm lint` (`eslint .` `0` lỗi), `pnpm format` (`prettier --check .` sạch).
3. **G7 offline, `test-migrations`, `d1-preflight`, `secret-safety`:** **ĐẠT** — `TMPDIR=/private/tmp pnpm test:operator` (`379/379`), `python3 scripts/test-migrations.py` (`19/19 OK`), `python3 scripts/test-d1-preflight.py` (`20/20 OK`), `python3 scripts/d1_preflight.py manifest` (`PASS`), `python3 scripts/d1_preflight.py config` (`PASS`), `node handoff/c1-a2/operator/secret-safety.mjs` (`checked=881 findings=0`), `node scripts/check-deps-security.mjs` (`findings=[]`), `node scripts/smoke-kumiro.mjs --offline` (`7/7`).
4. **Build `landing`, `web`, `admin` & ngân sách bundle:** **ĐẠT** — `node scripts/check-bundle-budget.mjs --build`:
   - `landing`: `184,642 B` gzip (tính cả chunk động `LandingApp-*.js`, dưới ngưỡng `204,800 B` gzip, dư `20,158 B`).
   - `web`: `230,376 B` gzip (tính cả chunk động `ConsoleApp-*.js`, dưới ngưỡng `358,400 B` gzip, dư `128,024 B`).
   - `admin`: `82.27 kB` gzip (`dist/assets/index-*.js`).
5. **Playwright 5 kích thước (`375/390/430/768/1280`) & Axe A11y:** **ĐẠT** —
   - V8 Playwright (`playwright.v8.config.ts`): **`47/47 passed`** (bao gồm `W6 personas`, `W6 console UX + Cmd+K + Onboarding v2 + Design System`, và `W6 Service Worker registration and API exclusion` xác nhận `/sw.js` chỉ cache tài nguyên tĩnh và không cache `/orgs/`).
   - `artifacts/w6/manifest.json`: `25` ảnh chụp tại `375, 390, 430, 768, 1280`, `serious_or_critical: 0`, horizontal overflow `0`.
   - Admin E2E: **`5/5 passed`**.
   - Ghi chú trung thực về Lighthouse (`W6-8`): file cấu hình `.lighthouserc.json` (ngưỡng mobile `0.95` cho 4 hạng mục) và kịch bản audit mobile `scripts/check-mobile-landing-audit.mjs` (gắn vào `.github/workflows/ci.yml`) đã chạy qua `/` và `/for/dev` ở `375px` (`fcpMs: 140ms / 48ms`, `overflow: false`, `imgsWithoutAlt: 0`, `consoleErrors: []`); CLI `@lhci/cli` / `lighthouse` chưa có sẵn trong lockfile offline sandbox.
6. **Không đụng file cấm & `0001..0079` bất biến:** **ĐẠT** — `git diff --stat ultra/w3-integration..HEAD -- migrations apps/api/wrangler.jsonc handoff/c1-a2` trống hoàn toàn (0 migration mới, 0 thay đổi cấu hình cấm).
7. **Grep diff tìm secret/email/ID thật:** **ĐẠT** — `secret-safety.mjs` báo `checked=881 findings=0`.
8. **Independent Reviewer (`be41da8d-bf62-4d2a-876c-74cdc469d777`):** **ĐẠT** — Đã rà soát toàn bộ `ultra/w3-integration..HEAD`, phát hiện `2 HIGH`, `6 MED`, `5 LOW`; tất cả đã được khắc phục trong commit `beff028` (đồng bộ schema/endpoint Web Push & P-256 ECDH với `room-notifications.ts`, `start_url: "/app/hub"`, manifest chỉ bơm vào Console build, `sw.js` bỏ qua `Authorization`/`/auth/`/`no-store`, khóa cờ frontend `VITE_W6_*`, giới hạn `dispatch-preview` cho owner/approver dạng tổng hợp không rò PII, tính cả `LandingApp-*` vào ngân sách bundle, khóa race `manifest.json` và test Service Worker thật) kèm hồi quy pass 100%.

## 2. Đối chiếu tiêu chí Đợt W6 (Masterplan)

| Hạng mục                                    | Trạng thái                     | Bằng chứng                                                                                                                                                         |
| :------------------------------------------ | :----------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W6-1 Design system & showcase               | **ĐẠT**                        | `apps/web/src/console/W6DesignSystemPage.tsx`, `AgentState.tsx`, `w6-console.test.tsx` (`6/6`)                                                                     |
| W6-2 Console v2 (`Cmd+K`, search, Hub)      | **ĐẠT**                        | `ConsoleLayout.tsx`, `W6WorkspaceHubPage.tsx`, `Cmd+K` listbox ARIA + slug filter (`6/6`, V8 Playwright)                                                           |
| W6-3 Onboarding 4 bước + checklist          | **ĐẠT**                        | `W6PackOnboardingPage.tsx` (1-line MCP copy, seat selector, launch checklist)                                                                                      |
| W6-4 Mobile 375px, PWA & Web Push           | **ĐẠT**                        | `w6-pwa-push.ts` (`5/5`), `sw.js` (`ServiceWorker` E2E test), `manifest.webmanifest` (`start_url: /app/hub`), 375px `0` tràn                                       |
| W6-5 Persona landing truth-only             | **ĐẠT**                        | `W6PersonaPages.tsx` (`/for/dev`..`/for/agency`), cập nhật `canonical`, `0` nội dung giả                                                                           |
| W6-6 Motion & reduced-motion                | **ĐẠT**                        | `AgentState` tôn trọng `reducedMotion`, test toggle trên `DesignSystemPage`                                                                                        |
| W6-7 Đa ngôn ngữ `vi`/`en`/`ja` + mail keys | **ĐẠT**                        | `apps/web/src/shared/i18n.tsx` (`w6` + `systemEmails`), `scripts/test-i18n-completeness.mjs` (`269` leaf keys khớp 100%)                                           |
| W6-8 Budget CI & A11y 5 kích thước          | **ĐẠT** (ghi chú offline LHCI) | `check-bundle-budget.mjs` (`184,642 B` landing gzip), `check-mobile-landing-audit.mjs`, `.lighthouserc.json`, `47/47` V8 Playwright (`0` lỗi axe serious/critical) |
