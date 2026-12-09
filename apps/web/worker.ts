interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

interface WebStagingEnv {
  API: Fetcher;
  ASSETS: Fetcher;
}

const API_PREFIXES = ["/orgs/", "/access/", "/j/", "/mcp"];
const API_EXACT = new Set(["/join", "/health", "/mcp"]);

function isApiPath(pathname: string): boolean {
  if (API_EXACT.has(pathname)) {
    return true;
  }
  return API_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export default {
  async fetch(request: Request, env: WebStagingEnv): Promise<Response> {
    const url = new URL(request.url);
    if (isApiPath(url.pathname)) {
      return env.API.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
