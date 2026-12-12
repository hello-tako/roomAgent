import { brandUrls, brandEnvironment } from "../../../packages/domain/src/brand";
export function resolveSiteUrl(siteUrl?: string, env?: string, development = false): string {
  const url = new URL(siteUrl || brandUrls(brandEnvironment(env, development)).SITE_URL);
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
