# Kumiro public landing

The public site is generated as independent HTML files, not a hydrated single-page application. English uses the root, Vietnamese uses `/vi`, and Japanese uses `/ja`. Each translated route has a canonical URL and cross-language links. The English repository guides are labeled as original source inside each localized docs shell. Edit the maintained guides or changelog to update their contents on the next build.

From the repository root:

```sh
pnpm --filter @ai-company/landing build
pnpm --filter @ai-company/landing preview
pnpm --filter @ai-company/landing typecheck
pnpm --filter @ai-company/landing test
pnpm --filter @ai-company/landing test:browser
```

The browser check uses the existing workspace Playwright installation, a local Vite server and synthetic responses. Set `CHROMIUM_EXECUTABLE` if using an already installed Chromium binary. No Cloudflare account or secrets are required.

## Environment

- `VITE_BRAND_ENV` (or `BRAND_ENV`): `local`, `staging` (default), or `prod-kumiro`. The source of truth for site and API origins is `packages/domain/src/brand.ts`.
- Optional overrides: `VITE_SITE_URL` / `SITE_URL` and `VITE_API_URL` / `API_URL`; each must be an HTTP(S) origin without a path or credentials.
- `PUBLIC_TURNSTILE_SITE_KEY` (or `VITE_TURNSTILE_SITE_KEY`) is a **public site key** configured during the build. Never provide a secret key to this app. Without a public key, the form is disabled and explicitly says that nothing is sent. With one, the third-party verification script loads only after the visitor requests the check. Reading pages and navigation never require JavaScript.
- Submission uses JSON at `API_URL/public/waitlist`: email, optional company/note, an empty honeypot and a one-time verification token. Only HTTP 202 confirms acceptance. The API must verify the token, enforce origin/rate/length checks, and discard anti-spam fields.

Serve `dist/` with clean, extensionless URLs (drop trailing slashes), real `404.html` responses, and the generated `_headers`. The CSP hashes the inlined critical stylesheet; a separate default CSP that allows only external styles will break layout. Fonts and OFL licenses ship under `/fonts/`. No credentials, signup, payment or account provisioning are part of the public UI.
