export function resolveSiteUrl(siteUrl?: string): string {
  const url = new URL(siteUrl || "https://landing-staging.tungjp.store");
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new Error("VITE_SITE_URL must be an HTTP(S) origin.");
  }
  return url.origin;
}
