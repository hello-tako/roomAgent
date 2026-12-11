# Kumiro Admin

Internal operations UI. Start it with `pnpm --filter @ai-company/admin dev`.
The API origin comes from `packages/domain/src/brand.ts`; build with
`VITE_BRAND_ENV=prod-kumiro` for the new production configuration.

The app sends credentialed, uncached requests to `/admin/*`. It never stores an
identity token, fetches room messages, or offers a development authorization
bypass. Before rendering a route (including deep links), it checks `/admin/me`
for `platform.admin`. A 401 or 403 removes the workspace. This browser gate is
not a security boundary: the API must independently authorize **every** call, and
the admin hostname must be protected by its owner-only Cloudflare Access policy.

`pnpm --filter @ai-company/admin test` runs transport and component checks.
`pnpm --filter @ai-company/admin test:e2e` runs Chromium with local intercepted
API responses only. If Chromium is installed separately, set
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to that executable. Neither test suite
needs an account, an Access token, nor a live Cloudflare backend.
