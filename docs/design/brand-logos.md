# Third-party brand logos

Names and logos are trademarks of their owners; used to identify compatible clients.

Kumiro shows these marks only to identify the agent clients and tools a room works
with. They are never combined into Kumiro's own branding, never animated, and never
recolored or distorted: colored marks keep their published color, monochrome marks are
drawn in a single neutral color (white on dark surfaces, black on light surfaces).
A tinted circle or tile _behind_ a mark is the agent's identity color in the room, not
part of the mark.

| Mark                       | Used for                       | Source                                                                                                   | License / terms                                                                                                                                                          | Files                                                         |
| -------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| Claude (spark)             | Claude Code agent              | simple-icons 16.40.0 `claude.svg` (source listed: https://claude.ai) — https://simpleicons.org/?q=claude | Path data CC0-1.0 (simple-icons). Mark is a trademark of Anthropic, PBC. Color `#D97757` as published.                                                                   | `apps/*/public/brand/agents/claude.svg`, `BRAND_MARKS.claude` |
| Anthropic (wordmark glyph) | reserved, not shown by default | simple-icons 16.40.0 `anthropic.svg` (https://www.anthropic.com)                                         | CC0-1.0 path data; trademark of Anthropic, PBC. Monochrome.                                                                                                              | `agents/anthropic*.svg`                                       |
| OpenAI Blossom             | Codex agent                    | OpenAI Design Guidelines, "Blossom" download (`Blossom_Light.svg`) — https://openai.com/brand/           | OpenAI Marks usage terms (https://openai.com/brand/#usage-terms). Not CC0. Monochrome only (guidelines: do not add colors), never more prominent than Kumiro's own mark. | `agents/openai*.svg`, `BRAND_MARKS.openai`                    |
| Google Gemini (sparkle)    | Gemini CLI agent               | simple-icons 16.40.0 `googlegemini.svg` (https://gemini.google.com)                                      | CC0-1.0 path data; Gemini is a trademark of Google LLC. Color `#8E75B2` as published by simple-icons.                                                                    | `agents/gemini.svg`, `BRAND_MARKS.gemini`                     |
| Cursor                     | Cursor integration             | simple-icons 16.40.0 `cursor.svg` (https://cursor.com/brand)                                             | CC0-1.0 path data; trademark of Anysphere, Inc. Monochrome.                                                                                                              | `agents/cursor*.svg`                                          |
| GitHub (Invertocat)        | GitHub repo / PR links         | simple-icons 16.40.0 `github.svg` (https://github.com/logos)                                             | CC0-1.0 path data; trademark of GitHub, Inc. Monochrome.                                                                                                                 | `agents/github*.svg`                                          |
| Model Context Protocol     | "Custom MCP" client            | simple-icons 16.40.0 `modelcontextprotocol.svg` (https://github.com/modelcontextprotocol)                | CC0-1.0 path data (MIT upstream). Monochrome.                                                                                                                            | `agents/mcp*.svg`                                             |

Not shown on purpose: GitHub Copilot and Mistral (not part of the current mockups);
add them from simple-icons the same way if a client integration ships.

Runtime-only adapters without a public vendor mark (Muse, CUE, Dots, GrokBot, A2A)
keep Kumiro's own neutral glyphs in `apps/web/src/components/ui/AgentLogos.tsx`; those
are generic icons, not imitations of any vendor mark.

## Kumiro mark

`apps/{web,landing}/public/brand/icon.svg` and `KUMIRO_MARK` in
`apps/web/src/components/ui/brand-marks.ts` are a vector trace (potrace) of the approved
"B3 breakout" artwork (blue `#2722D7` tile, cream `#FFF4E6` script K breaking out of the
inner frame, coral `#FF6E55` dot). The UI v2 mockups show a placeholder glyph; B3 was
used as instructed.

## Updating

Regenerate from the pinned simple-icons release (`npm i simple-icons@16.40.0`), copy the
`<path d>` unchanged, and keep the published hex. Never hand-edit a vendor path.
