# Kumiro V7 UI preview

Isolated frontend experiment based on V6 main at `dc63961a`.

## Implemented

- Content-first responsive landing hero with the existing localized copy, 3D room visualization and agent brand cards.
- Authenticated workspace overview at `/app/overview`, now the console entry route.
- Overview navigation, three workspace metrics, room links, agent presence, recent tasks, and existing create-room modal.
- English, Vietnamese and Japanese overview copy; existing dark and light tokens.
- Read-only overview API calls with loading, failure, empty and pagination-limit states. No demo counters or fabricated events.

## Boundaries

Existing auth, onboarding, room timeline, DAG, lease, approvals, billing, legal content, and pricing flows remain intact. No API, dependency, migration, Cloudflare, or payment changes.

## Review checklist

- Run repository format, lint, typecheck, tests and builds.
- Check landing and console locally at 375, 390, 430, 768 and 1440 px, in both themes.
- Verify session handling and switching workspace: overview never renders another workspace's snapshot.
- Verify empty and populated workspaces, failed API responses, refresh and create-room flow.
- Verify existing direct room links, OAuth, onboarding, and checkout still work.

Preview only. Do not merge or deploy without explicit owner approval.
