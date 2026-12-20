# Kế hoạch Đợt W2 — Runtime Agent và Khả năng Tương tác (`ultra/w2-integration`)

- **Nhánh tích hợp:** `ultra/w2-integration` (xếp chồng trên `ultra/w1-integration`)
- **Dải migration dự trữ:** `0060`–`0069` (bắt buộc liền mạch, có `-- Rollback:`, không sửa `0001`–`0059`).
- **Nguyên tắc:** Mọi tính năng mới nằm sau flag mặc định TẮT (`"0"`), kiểm tra qua `isUltraFlagEnabled` / `requireUltraFlag` (404 `FEATURE_DISABLED` khi tắt), tuân thủ nghiêm multi-tenant `org_id` + RBAC.

## Hạng mục triển khai (`W2-1` → `W2-8`)

1. **`W2-1` Danh bạ Agent (`Agent Directory`):**
   - Backend: `apps/api/src/w2-agent-directory.ts` (`W2_AGENT_DIRECTORY_ENABLED`). Catalog mẫu >= 12 hồ sơ theo vai trò & nhà cung cấp (Claude / Codex / Gemini / OpenAI / Groq / Custom — tên, logo slug thật, kỹ năng, công cụ, giá ước tính/1k token, trạng thái, chế độ kết nối `mcp_oauth`, `a2a`, `webhook`, `cli_bridge`, `hosted_runner`) + profile tuỳ chỉnh theo org + cài nhanh agent vào room.
   - Frontend: Lazy page/drawer `AgentDirectoryPage` trên Console (`apps/web/src/console/AgentDirectoryPage.tsx`) kèm tìm kiếm, lọc kỹ năng/phương thức kết nối và thêm agent vào room.
2. **`W2-2` MCP mới nhất & A2A đầy đủ:**
   - Backend: `apps/api/src/w2-mcp-a2a.ts` + hook `apps/api/src/mcp-route.ts` (`W2_MCP_MODERN_ENABLED`): hỗ trợ JSON-RPC `resources/list`, `resources/read`, `resources/subscribe`, `resources/unsubscribe`, `elicitation/create` và API trả lời elicitation từ Console; A2A `/.well-known/agent.json` & `/v1/rooms/:roomId/a2a` (`tasks/send`, `tasks/get`, `tasks/cancel`, artifacts, chữ ký HMAC + push SSRF-safe).
   - Kiểm thử tương thích bằng SDK `@modelcontextprotocol/sdk` trong `apps/api/test/w2-runtime-interop.test.ts`.
3. **`W2-3` Bộ nhớ phòng nâng cao (FTS5 + tag + milestone + tool `room_memory_search`):**
   - Backend: `apps/api/src/w2-memory-search.ts` (`W2_MEMORY_SEARCH_ENABLED`). Gắn/lọc tag trên `room_memory`, tạo milestone tóm tắt theo khoảng seq, tìm kiếm FTS5 + fallback AN toàn + lọc tag/kind, đăng ký tool MCP `room_memory_search`.
4. **`W2-4` Kế hoạch & điều phối DAG bởi Agent Lead:**
   - Backend: `apps/api/src/w2-dag-planner.ts` (`W2_DAG_PLANNER_ENABLED`). Đề xuất kế hoạch DAG từ mục tiêu + năng lực agent, cho phép người sửa/duyệt kế hoạch trước khi chạy, materialize thành `tasks` DAG thật, mở khoá task phụ thuộc khi xong và gợi ý/chuyển giao khi task fail.
5. **`W2-5` Kiểm soát chi phí (Cost Guard):**
   - Backend: `apps/api/src/w2-cost-guard.ts` (`W2_COST_GUARD_ENABLED`). Ước tính chi phí trước khi chạy, cấu hình trần chi phí theo tháng/ngày/mỗi việc (theo phòng & agent), chặn cứng khi vượt trần (402/409), ghi sổ chi phí từng task.
6. **`W2-6` Duyệt hành động rủi ro đa kênh (`merge`, `external_send`, `delete`, `spend`):**
   - Backend: `apps/api/src/w2-risky-approvals.ts` (`W2_RISKY_APPROVALS_ENABLED`). Tạo yêu cầu duyệt kèm chi phí ước tính & hạn, duyệt/từ chối từ Console, payload PWA push, hoặc callback Slack/Telegram có xác minh chữ ký HMAC-SHA256 + ghi immutable audit log khi bật W1.
7. **`W2-7` Lịch & tác vụ định kỳ trong phòng:**
   - Backend: `apps/api/src/w2-schedules.ts` (`W2_SCHEDULES_ENABLED`). Parser/evaluator cron 5 trường (`min hour dom month dow`), lịch chạy (`daily_summary`, `weekly_report`, `custom_prompt`) có trần chi phí + tích hợp `runDueRoomSchedules` trong `scheduled()`.
8. **`W2-8` Sandbox chạy code qua adapter Cloudflare an toàn:**
   - Backend: `apps/api/src/w2-sandbox-adapter.ts` (`W2_CF_SANDBOX_ENABLED`). Interface `SandboxExecutionAdapter` cho phép plug binding Cloudflare Sandbox/Containers hoặc mock cục bộ có kiểm tra command/allowlist khi chạy test (không chỉnh `apps/api/wrangler.jsonc`).

## Rủi ro & kiểm soát

- Không sửa `migrations/0001..0059`, giữ nguyên hành vi legacy của `/mcp` và `/a2a` khi các flag W2 tắt.
- Test tích hợp phải chứng minh 3 agent từ 3 nhà cung cấp khác nhau hoàn thành một DAG 5 việc kèm tính chi phí, duyệt rủi ro, lịch và MCP SDK chính thức; chạy Playwright 5 kích thước (`375/390/430/768/1280`, axe `0` lỗi nghiêm trọng) lưu tại `artifacts/w2/`.
