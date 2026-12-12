# roomAgent SaaS Information Architecture, SEO & GEO Strategy

## 1. SaaS Page Topology

### Operator Console (`apps/web`, marked `noindex, nofollow`)

- `/login` — Split-screen Enterprise Sign In (Cloudflare Access SSO, Local Fixture Demo, Work Email tab)
- `/signup` — 2-step Workspace Provisioning flow (Org/Operator + Primary Repo & 8-Agent Stack Picker)
- `/forgot-password` — Access & Password Recovery flow + Cloudflare Access IdP guidance
- `/onboarding` — Interactive 4-step Workspace Onboarding Wizard connected to live org/room/join-code APIs
- `/rooms/:roomId` — Primary Control Room Timeline, Kanban Task Board, File Lease Map & PR Review Gate
- `/admin` — Admin Control Center (Overview KPIs, Members & live RBAC Inspector, Room Circuit Breakers, Organization File Leases, Audit Event Stream, Plan & Quotas)
- `/settings` — Detailed Console Settings (Workspace Profile, Theme & Keyboard Shortcuts, GitHub Merge Gate, MCP Runtimes, Notifications & Webhooks, Active Session Security)

### Public Marketing & Satellite Hub (`apps/landing`, fully indexable)

- `/` — Core Landing Page with 3D Console Showcase, 8-Agent Interactive Runtime Matrix, Satellite Resource Cluster, Pricing & FAQ
- `/agents` — Master Agent Integration Directory
- `/agents/claude`, `/agents/codex`, `/agents/gemini`, `/agents/cursor`, `/agents/muse`, `/agents/cue`, `/agents/dots`, `/agents/grokbot` — 8 Programmatic SEO/GEO Integration Pages
- `/compare` — High-intent comparison matrix: roomAgent vs Git Worktrees, Single-Agent Sandboxes (Devin), and LLM Frameworks (LangGraph / CrewAI)
- `/use-cases` — Engineering workflow blueprints (Parallel Monorepo Delivery, Autonomous QA with Muse/CUE/GrokBot, Enterprise Zero-Trust Governance, Large-Scale Refactoring)
- `/security` — Zero-Trust Security Architecture (Memory-only tokens, 64-hex SHA-256 join codes, 8-scope cap, Durable Object isolation, No-Self-Approval)
- `/docs` — Quickstart, Durable Object Topology & `llms.txt` developer hub
- `/changelog` — Product release timeline
- `/privacy` & `/terms` — SaaS Legal compliance pages

## 2. Technical SEO & GEO (Generative Engine Optimization)

- **Crawler & AI Bot Access (`apps/landing/public/robots.txt`)**: Explicitly allows `Googlebot`, `Bingbot`, `OAI-SearchBot`, `GPTBot`, `PerplexityBot`, `ClaudeBot`, and `Google-Extended`.
- **LLM Knowledge Endpoints (`llms.txt` & `llms-full.txt`)**: Structured, citation-ready Markdown specs describing exact `RUNTIME_TYPES`, `ADAPTER_TYPES`, security invariants, and canonical URLs.
- **Structured Schema Graph (`index.html` + `src/seo.ts`)**:
  - Static initial HTML graph (`Organization`, `WebSite`, `SoftwareApplication`, `FAQPage`) readable without JS execution.
  - Dynamic per-route head sync (`title`, `meta[name="description"]`, `canonical`, `og:*`, `twitter:*`, `BreadcrumbList`, `TechArticle`, `CollectionPage`).
- **GEO Direct-Answer Blocks**: Concise `<aside>` + `<dl>` entity fact boxes on satellite hubs engineered for clean snippet extraction and accurate AI citations.
- **Complete XML Sitemap (`apps/landing/public/sitemap.xml`)**: Covers `/` and all 16 satellite URLs with bilingual `hreflang` annotations.
