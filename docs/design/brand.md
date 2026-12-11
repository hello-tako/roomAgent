# Kumiro · 組

One room. Many agents. One rhythm. Speak with short, concrete verbs: “Invite an agent” rather than “unleash intelligence.” Vietnamese: “Một phòng, nhiều agent, cùng một nhịp.” Japanese: 「ひとつの部屋で、複数のエージェントが同じリズムで働く。」

The temporary mark is a single K in a rounded room with one coral agent. Leave a quarter of the icon width on each side. Minimum 16 px icon, 96 px horizontal lockup. Never stretch, recolor, or add a shadow. Use the supplied monochrome variant for single-ink use. Hark owns the final artwork; replace the four canonical SVGs in packages/brand/assets, then run `node scripts/generate-brand-assets.mjs` with Playwright Chromium installed. Output includes favicon, touch, maskable, PWA and social images. The landing press kit is at /brand.

Indigo #3B2BE0 is the primary action, coral #FF6B4A marks an active agent, cream #FFF4E6 is the light background and ink #12112A the dark background. Semantic status colors depend on theme; always pair color with a label. Space Grotesk bold is the display font, Inter is body, JetBrains Mono is code. Fonts are local, OFL licensed. Use system Japanese fallback. Design tokens live in a separate brand package to avoid coupling UI styling to the Worker domain library; environment URLs alone belong to domain.
