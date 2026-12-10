# roomAgent UI V1 Design Tokens

Single source of truth for the Console (`apps/web/src/styles/tokens.css`). Dark mode is the default; Light mode activates via `data-theme="light"` on `<html>`, saved to `localStorage` (`roomagent-theme`) only when toggled, and honors `prefers-color-scheme` on first visit.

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

`employee_id` is hashed with FNV-1a (`apps/web/src/lib/agent-colors.ts`) into slots `0..7` and reused identically across avatars, timeline markers, Kanban cards, and File Lease directory tree bars:

0. Terracotta (`--agent-0-*`)
1. Teal (`--agent-1-*`)
2. Sky (`--agent-2-*`)
3. Violet (`--agent-3-*`)
4. Amber (`--agent-4-*`)
5. Rose (`--agent-5-*`)
6. Emerald (`--agent-6-*`)
7. Indigo (`--agent-7-*`)

## UI Principles

- No Messenger-style chat bubbles in the Console (flat linear engineering feed).
- No glassmorphism or bright gradients inside the Console (aurora violet→cyan gradient is reserved exclusively for `apps/landing` and disabled under `prefers-reduced-motion`).
- Target gzipped JS bundle for Console: `< 350 KB`.
