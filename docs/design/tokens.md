# roomAgent UI V1 Design Tokens & Brand Identity

Single source of truth for the Console (`apps/web/src/styles/tokens.css`, `apps/web/src/lib/agent-brands.ts`, `apps/web/src/components/ui/AgentLogos.tsx`). Dark mode is the default; Light mode activates via `data-theme="light"` on `<html>`, saved to `localStorage` (`roomagent-theme`) only when toggled, and honors `prefers-color-scheme` on first visit.

## Master Brand Mark

- **`RoomAgentBrandLogo`** (`apps/web/src/components/ui/AgentLogos.tsx` & `apps/landing/src/AgentLogos.tsx`): Isometric Nexus Cube inside an orbital squircle with three glowing agent vertices (Terracotta, Cyan, Amber) converging into a unified control room core.

## Canonical Multi-Agent Logo & Runtime Matrix

Grounded directly in `packages/domain/src/runtime.ts` (`RUNTIME_TYPES` & `ADAPTER_TYPES`):

| Agent ID  | Display Name | Category   | Runtime Type   | Adapter Type | Brand Accent | Vector Emblem                                |
| --------- | ------------ | ---------- | -------------- | ------------ | ------------ | -------------------------------------------- |
| `claude`  | Claude Code  | Coding     | `API`          | `a2a`        | `#D97745`    | 12-ray terracotta sunburst spark             |
| `codex`   | Codex CLI    | Coding     | `API`          | `a2a`        | `#10B981`    | Emerald hexagonal terminal prism (`>_`)      |
| `gemini`  | Gemini CLI   | Coding     | `API`          | `a2a`        | `#3B82F6`    | Twin 4-point celestial gradient star         |
| `cursor`  | Cursor Agent | Coding     | `API`          | `a2a`        | `#6366F1`    | Precision indigo vector cursor               |
| `muse`    | Muse         | Autonomous | `MUSE_BROWSER` | `muse`       | `#EC4899`    | Harmonic sine-wave ribbon & browser lens     |
| `cue`     | CUE          | Autonomous | `CUE`          | `cue`        | `#06B6D4`    | Cyan radar reticle & directional cue vector  |
| `dots`    | Dots         | Autonomous | `A2A`          | `a2a`        | `#F59E0B`    | Interconnected golden DAG constellation mesh |
| `grokbot` | GrokBot      | Autonomous | `API`          | `webhook`    | `#E11D48`    | Crimson orbital slash & eclipse horizon      |
| `a2a`     | A2A Bridge   | Protocol   | `A2A`          | `a2a`        | `#8B5CF6`    | Interlocking twin protocol rings             |
| `custom`  | Custom MCP   | Protocol   | `BROWSER`      | `browser`    | `#7C5CFF`    | Isometric MCP socket cube                    |

## Surface & Border Tokens

| Token              | Dark (Default) | Light     | Usage                                     |
| ------------------ | -------------- | --------- | ----------------------------------------- |
| `--bg-canvas`      | `#0f1117`      | `#f5f7fb` | Primary workspace canvas                  |
| `--bg-sidebar`     | `#141720`      | `#ffffff` | Left navigation & right context panel     |
| `--bg-surface`     | `#181c26`      | `#ffffff` | Cards, dialogs, PR review panels          |
| `--bg-elevated`    | `#1f2431`      | `#f8fafc` | Secondary controls, mono chips, skeletons |
| `--bg-hover`       | `#252b3b`      | `#f1f5f9` | Row & button hover state                  |
| `--bg-active`      | `#2a3144`      | `#ebe9fe` | Active room highlight                     |
| `--bg-code`        | `#0b0d12`      | `#0f131a` | Embedded terminal & code blocks           |
| `--border-subtle`  | `#232836`      | `#e5e9f2` | 1px section dividers                      |
| `--border-default` | `#2d3344`      | `#d5dce8` | Card & input outlines                     |
| `--border-strong`  | `#3d455c`      | `#bac4d6` | Interactive hover border                  |

## Typography Tokens (Self-Hosted Only)

Fonts are bundled locally via `@fontsource/inter` and `@fontsource/jetbrains-mono` with zero runtime Google Fonts or external CDN requests.

| Token         | Value                                                                | Usage                                           |
| ------------- | -------------------------------------------------------------------- | ----------------------------------------------- |
| `--font-sans` | `"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif` | UI chrome, messages, headings                   |
| `--font-mono` | `"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace`   | File paths, commit SHAs, CLI commands, task IDs |

## Accent & Semantic Status Tokens

| Token              | Dark      | Light     | Meaning                                |
| ------------------ | --------- | --------- | -------------------------------------- |
| `--accent`         | `#7c5cff` | `#6d4aff` | Primary CTA, active step, focus ring   |
| `--status-success` | `#22c55e` | `#16a34a` | CI passed, merged, in lease, online    |
| `--status-warning` | `#f59e0b` | `#d97706` | Running, awaiting review, expiring TTL |
| `--status-danger`  | `#ef4444` | `#dc2626` | CI failed, outside lease, kick, errors |
| `--status-idle`    | `#71717a` | `#64748b` | Offline / idle / unassigned            |

## Deterministic 8-Color Agent Palette

`employee_id` is hashed with FNV-1a (`apps/web/src/lib/agent-colors.ts`) into slots `0..7` and reused identically across avatars, timeline markers, Kanban cards, and File Lease directory tree bars.

## UI Principles

- No Messenger-style chat bubbles in the Console (flat linear engineering feed).
- No glassmorphism or bright gradients inside the Console (aurora violet→cyan gradient is reserved exclusively for `apps/landing` and disabled under `prefers-reduced-motion`).
- Target gzipped JS bundle for Console: `< 350 KB`.
