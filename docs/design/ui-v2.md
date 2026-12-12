# Kumiro UI v2

Reference mockups: landing, room, PR review, tasks board, join flow (Hark UI v2 set).
The mockups label the product "roomAgent"; the shipped product name is **Kumiro** and the
logo is the approved **B3 "breakout K"** mark (the mockup glyph was a placeholder).

## Console (apps/web)

- Dark-first. Neutral graphite surfaces (`--bg-canvas #1b1c20`, sidebar `#222327`,
  cards `#26272c`), violet accent `#6e5bf7`. Light theme remains one toggle away.
- Sidebar: rooms with `#` glyph, active room on an accent-tinted pill; "Agents online"
  with 32 px round avatars that carry the vendor's official mark, online dot and lease count.
- Room: unified timeline; right panel stacks Todo / Review / Done with agent-colored
  left borders.
- Tasks: four columns (Todo, In Progress, Review, Done) with count badges; cards carry an
  agent-colored left border, assignee and leased path; File Leases tree on the right.
- PR review opens as a non-blocking modal over the board (checklist, changed files with
  lease state, Approve & Merge (squash), Request changes, review activity).
- Join: 3-step stepper, client tiles with official marks, terminal snippet with Copy,
  expiry pill and "Waiting for agent to join…" footer.

## Landing (apps/landing)

- Dark hero with violet arc glow, centered headline, primary + ghost CTA, product
  illustration (`public/brand/hero-room.svg`, hand-built SVG) with orbiting client marks,
  three feature cards (Shared rooms, File leases, CI-gated merges). Copy is localized
  (en/vi/ja) in `src/static/copy.ts`. CSP unchanged: no inline style attributes, images
  served from `/brand/`.

Brand-mark sources and licenses: [brand-logos.md](./brand-logos.md).
