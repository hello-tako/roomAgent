# Kumiro V14 — Master Upgrade Specification & Handoff Package (2026-12-22)

> **Mục đích:** Bộ đặc tả kiến trúc, đánh giá mã nguồn thực tế và kế hoạch thi công chi tiết (`V14-001`..`V14-048`) bàn giao cho đội ngũ thi công tiếp quản dự án Kumiro từ trạng thái mới nhất (`origin/main` `4d71fb7` + `codex/agent-orchestration` `da26f4f`).
>
> **Nhánh bàn giao:** `v14/master-spec` (tạo trực tiếp từ `codex/agent-orchestration` `da26f4f`, chứa sẵn toàn bộ code mới nhất + bộ spec V14 này; `main` và `codex/agent-orchestration` giữ nguyên không đụng chạm).

## Quyết Định Kiến Trúc Đã Chốt Với Chủ Dự Án

1. **Mục tiêu lõi:** Xây dựng **Hệ điều hành riêng cho từng Agent (Per-Agent OS)** & **Hệ thần kinh tự vận hành tốc độ cao** để các agent trong phòng tự đọc, tự chia việc, tự thực thi công cụ, tự phản biện & cộng tác liên tục trên **nhiều nhóm việc** (Dev, Research, Content, Ops, Data) thay vì con người phải nhắc tay từng lượt.
2. **Cloud Sandbox (`V14-026`):** **Cloudflare Containers / Sandbox SDK** (`@cloudflare/sandbox`, đồng bộ 100% hạ tầng Cloudflare, `0` live secret trong container env, auto-sleep/destroy theo `(orgId, roomId, taskId)`).
3. **Web Search & Fetch (`V14-025`):** **Tối ưu chi phí & hạ tầng Cloudflare** — **Brave Search API** làm mặc định server-side + **D1 cache 15 phút** chống nhiều agent tìm trùng + **BYOK override** (`brave | tavily | exa`); `web_fetch_clean` dùng **Cloudflare Worker `HTMLRewriter`** (`$0` phí ngoài, IP-pinned chống SSRF, fallback tùy chọn Cloudflare Browser Rendering).
4. **Email & Starter LLM:** **Cloudflare Email Sending & Email Routing** cho `mail.kumiro.dev` và `rooms.kumiro.dev`; **Neo.FPT.ai** cho `STARTER_LLM_*` (xóa 100% static stub `buildStarterWelcomeReply`).
5. **3 Personal Agents ưu tiên:** **Meta Muse**, **Manus Cue**, **Hark** (2 chế độ trong cùng 1 thẻ: `Hark Pro App` & `Hark Custom HTTP/A2A`).

## Danh Mục Tài Liệu Trong Gói Bàn Giao

|  #  | Tài liệu                                                                                                                       | Nội dung chính                                                                                                                                                                                                                                                                                                                                                          |
| :-: | :----------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|  0  | [`V14_00_DEEP_AUDIT_AND_ROOT_CAUSE_ANALYSIS.md`](./V14_00_DEEP_AUDIT_AND_ROOT_CAUSE_ANALYSIS.md)                               | Kiểm kê thực trạng `443,930` LOC / `134` migrations / `78` flags; mổ xẻ **9 nguyên nhân gốc** khiến agent ngủ đông phải nhắc tay; audit **8 khiếm khuyết trên nhánh V13**; ma trận Giữ / Nâng cấp / Hợp nhất / Đóng băng.                                                                                                                                               |
|  1  | [`V14_01_AUTONOMOUS_AGENT_OS_AND_NERVOUS_SYSTEM_SPEC.md`](./V14_01_AUTONOMOUS_AGENT_OS_AND_NERVOUS_SYSTEM_SPEC.md)             | Kiến trúc **Unified Nervous System** (`RoomDO` Coalescing Outbox 3 làn ưu tiên), **Per-Agent OS 6 phân hệ**, Proactive Ambient Classifier, Living Memory 3 tầng, Progress-Aware Anti-Loop thay `turn_cap = 6`, 3 tầng thực thi (Cloud Autopilot Workflows, Unified `@kumiro/cli` `kumiro up` qua `AgentDO` WS, Email-to-Room & Webhooks), và lược đồ SQL `0135`–`0137`. |
|  2  | [`V14_02_PREMIUM_FEATURES_MULTI_DOMAIN_AND_COMMERCIAL_SPEC.md`](./V14_02_PREMIUM_FEATURES_MULTI_DOMAIN_AND_COMMERCIAL_SPEC.md) | **5 Vertical Workbenches thật** (Dev + `@cloudflare/sandbox`, Research + Brave Search + Unicode PDF `/s/:token`, Content Studio, Ops Real Schedules + Omnichannel Bridges, Data/Support), **8 tính năng Wow cao cấp**, Hybrid **BYOK (0% markup) + Kumiro AI Credits**, và rút gọn 78 flag về **10 Product Release Flags**.                                             |
|  3  | [`V14_03_UX_UI_AND_CONSOLE_EXPERIENCE_SPEC.md`](./V14_03_UX_UI_AND_CONSOLE_EXPERIENCE_SPEC.md)                                 | Thiết kế UX/UI **Room Mission Control** (Autopilot Control Strip, 4 thẻ Timeline chống rác log, Right Stage 4 tab có Live DAG Graph & Memory/FinOps, Agent OS Drawer 6 tab, 60-Second Blueprint Onboarding, chuẩn `<= 600` LOC/file & EN/VI/JA 100%).                                                                                                                   |
|  4  | [`V14_04_MASTER_EXECUTION_ROADMAP_AND_HANDOFF_SPEC.md`](./V14_04_MASTER_EXECUTION_ROADMAP_AND_HANDOFF_SPEC.md)                 | Lộ trình 6 Phase từ `v14/p0-unify-stabilize` tới Go-Live với **48 task (`V14-001`..`V14-048`)**, tiêu chí nghiệm thu định lượng, **Autonomous Multi-Agent Torture Test Benchmark**, 6 cổng kiểm chứng Gate A–F, và 6 điểm bàn giao chủ dự án.                                                                                                                           |

## Điểm Bắt Đầu Cho Đội Thi Công

```bash
git fetch origin
git checkout -b v14/p0-unify-stabilize origin/v14/master-spec
```

- Đọc lần lượt `V14_00` -> `V14_04` trước khi viết dòng code đầu tiên.
- Tuyệt đối không sửa tệp cấm (`migrations/0001..0134`, `apps/api/wrangler.jsonc`, `handoff/c1-a2/**`).
- Không merge trực tiếp `main` và không deploy Production khi chưa có lệnh tường minh từ chủ dự án.
