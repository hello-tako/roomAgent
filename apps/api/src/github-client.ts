const GITHUB_API_BASE = "https://api.github.com/";
const GITHUB_API_VERSION = "2022-11-28";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 2;
const TOKEN_CACHE_SAFETY_MS = 5 * 60_000;
const tokenCache = new Map<string, { token: string; expiresAtMs: number }>();

export interface GitHubAppEnvironment {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
}

declare global {
  interface Env {
    GITHUB_APP_ID?: string;
    GITHUB_APP_PRIVATE_KEY?: string;
    GITHUB_WEBHOOK_SECRET?: string;
  }
}

export type GitHubClientErrorCode =
  | "GITHUB_NOT_CONFIGURED"
  | "GITHUB_INVALID_INPUT"
  | "GITHUB_APP_KEY_INVALID"
  | "GITHUB_APP_AUTH_FAILED"
  | "GITHUB_API_ERROR"
  | "GITHUB_RATE_LIMITED"
  | "GITHUB_TIMEOUT"
  | "GITHUB_NETWORK_ERROR";

export class GitHubClientError extends Error {
  constructor(
    readonly code: GitHubClientErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GitHubClientError";
  }
}

export function isGitHubConfigured(env: GitHubAppEnvironment): boolean {
  return Boolean(
    env.GITHUB_APP_ID?.trim() &&
    env.GITHUB_APP_PRIVATE_KEY?.trim() &&
    env.GITHUB_WEBHOOK_SECRET?.trim(),
  );
}

export async function createGitHubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowMs = Date.now(),
): Promise<string> {
  if (!/^\d+$/.test(appId)) {
    throw new GitHubClientError("GITHUB_NOT_CONFIGURED", "GitHub App configuration is incomplete.");
  }
  const signingKey = await importPrivateKey(privateKeyPem);
  const issuedAt = Math.floor(nowMs / 1000);
  const header = encodeJsonBase64Url({ alg: "RS256", typ: "JWT" });
  const payload = encodeJsonBase64Url({ iss: appId, iat: issuedAt - 60, exp: issuedAt + 540 });
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    signingKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${encodeBase64Url(new Uint8Array(signature))}`;
}

export class GitHubClient {
  constructor(
    private readonly env: GitHubAppEnvironment,
    private readonly fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  async request(
    installationId: number | string,
    path: string,
    init: RequestInit & { retry?: boolean } = {},
  ): Promise<Response> {
    const config = readAppConfig(this.env);
    const id = normalizeInstallationId(installationId);
    const url = new URL(path.replace(/^\/+/, ""), GITHUB_API_BASE);
    if (url.origin !== GITHUB_API_BASE.slice(0, -1) || !url.pathname.startsWith("/")) {
      throw new GitHubClientError("GITHUB_INVALID_INPUT", "GitHub API path is not valid.");
    }
    const token = await this.installationToken(config, id);
    const { retry, ...fetchInit } = init;
    const method = (fetchInit.method ?? "GET").toUpperCase();
    const allowRetry = retry ?? (method === "GET" || method === "HEAD");
    const headers = new Headers(fetchInit.headers);
    headers.set("accept", "application/vnd.github+json");
    headers.set("authorization", `Bearer ${token}`);
    headers.set("user-agent", "roomAgent-github-app");
    headers.set("x-github-api-version", GITHUB_API_VERSION);
    return fetchWithRetry(
      this.fetcher,
      url,
      { ...fetchInit, headers },
      allowRetry ? MAX_RETRIES : 0,
    );
  }

  private async installationToken(
    config: { appId: string; privateKey: string },
    installationId: string,
  ): Promise<string> {
    const cacheKey = `${config.appId}:${installationId}`;
    const cached = tokenCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAtMs - TOKEN_CACHE_SAFETY_MS > now) {
      return cached.token;
    }

    const appJwt = await createGitHubAppJwt(config.appId, config.privateKey, now);
    const url = new URL(
      `app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      GITHUB_API_BASE,
    );
    const response = await fetchWithRetry(this.fetcher, url, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${appJwt}`,
        "content-type": "application/json",
        "user-agent": "roomAgent-github-app",
        "x-github-api-version": GITHUB_API_VERSION,
      },
      body: "{}",
    });
    if (!response.ok) {
      const code =
        response.status === 401 || response.status === 403
          ? "GITHUB_APP_AUTH_FAILED"
          : "GITHUB_API_ERROR";
      throw new GitHubClientError(
        code,
        "GitHub installation token request failed.",
        response.status,
      );
    }

    let body: { token?: unknown; expires_at?: unknown };
    try {
      body = (await response.json()) as { token?: unknown; expires_at?: unknown };
    } catch {
      throw new GitHubClientError(
        "GITHUB_API_ERROR",
        "GitHub installation token response was invalid.",
      );
    }
    if (typeof body.token !== "string" || !body.token || typeof body.expires_at !== "string") {
      throw new GitHubClientError(
        "GITHUB_API_ERROR",
        "GitHub installation token response was invalid.",
      );
    }
    const expiresAtMs = Date.parse(body.expires_at);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
      throw new GitHubClientError(
        "GITHUB_API_ERROR",
        "GitHub installation token expiry was invalid.",
      );
    }
    tokenCache.set(cacheKey, { token: body.token, expiresAtMs });
    return body.token;
  }
}

function readAppConfig(env: GitHubAppEnvironment): { appId: string; privateKey: string } {
  const appId = env.GITHUB_APP_ID?.trim();
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
  if (!appId || !privateKey || !env.GITHUB_WEBHOOK_SECRET?.trim()) {
    throw new GitHubClientError("GITHUB_NOT_CONFIGURED", "GitHub features are not configured.");
  }
  if (!/^\d+$/.test(appId)) {
    throw new GitHubClientError("GITHUB_NOT_CONFIGURED", "GitHub App configuration is incomplete.");
  }
  return { appId, privateKey };
}

function normalizeInstallationId(value: number | string): string {
  const id = String(value);
  if (!/^\d{1,20}$/.test(id)) {
    throw new GitHubClientError("GITHUB_INVALID_INPUT", "GitHub installation ID is not valid.");
  }
  return id;
}

async function fetchWithRetry(
  fetcher: typeof fetch,
  url: URL,
  init: RequestInit,
  maxRetries = MAX_RETRIES,
): Promise<Response> {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let response: Response;
    try {
      response = await fetcher(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
      ) {
        throw new GitHubClientError("GITHUB_TIMEOUT", "GitHub request timed out.");
      }
      throw new GitHubClientError("GITHUB_NETWORK_ERROR", "GitHub request could not be completed.");
    }

    const secondaryRateLimit = await isSecondaryRateLimit(response);
    const retryable = response.status >= 500 || secondaryRateLimit;
    if (!retryable) {
      return response;
    }
    if (attempt === maxRetries) {
      throw new GitHubClientError(
        secondaryRateLimit ? "GITHUB_RATE_LIMITED" : "GITHUB_API_ERROR",
        secondaryRateLimit
          ? "GitHub secondary rate limit is active."
          : "GitHub API is temporarily unavailable.",
        response.status,
      );
    }
    await delay(retryDelayMs(response, attempt));
  }
  throw new GitHubClientError("GITHUB_API_ERROR", "GitHub API is temporarily unavailable.");
}

async function isSecondaryRateLimit(response: Response): Promise<boolean> {
  if (response.status !== 403) {
    return false;
  }
  const body = await response
    .clone()
    .text()
    .catch(() => "");
  return (
    /secondary rate limit|abuse detection/i.test(body) ||
    (response.headers.has("retry-after") && response.headers.get("x-ratelimit-remaining") === "0")
  );
}

function retryDelayMs(response: Response, attempt: number): number {
  const retryAfter = Number(response.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(Math.ceil(retryAfter * 1000), 1000);
  }
  return 100 * 2 ** attempt;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function importPrivateKey(input: string): Promise<CryptoKey> {
  // Secrets pasted into a dashboard sometimes keep literal "\n" escapes or CRLF line ends.
  const pem = input.replace(/\\n/g, "\n").replace(/\r/g, "");
  const match =
    /^\s*-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]*?)-----END (?:RSA )?PRIVATE KEY-----\s*$/.exec(
      pem,
    );
  if (!match) {
    throw new GitHubClientError("GITHUB_APP_KEY_INVALID", "GitHub App private key is not valid.");
  }
  const encoded = (match[2] ?? "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new GitHubClientError("GITHUB_APP_KEY_INVALID", "GitHub App private key is not valid.");
  }
  let der: Uint8Array;
  try {
    der = decodeBase64(encoded);
  } catch {
    throw new GitHubClientError("GITHUB_APP_KEY_INVALID", "GitHub App private key is not valid.");
  }
  const pkcs8 = match[1] ? wrapPkcs1PrivateKey(der) : der;
  try {
    return await crypto.subtle.importKey(
      "pkcs8",
      pkcs8,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new GitHubClientError("GITHUB_APP_KEY_INVALID", "GitHub App private key is not valid.");
  }
}

function wrapPkcs1PrivateKey(pkcs1: Uint8Array): Uint8Array {
  const version = Uint8Array.from([0x02, 0x01, 0x00]);
  const rsaEncryptionAlgorithm = Uint8Array.from([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ]);
  const privateKey = derTlv(0x04, pkcs1);
  return derTlv(0x30, concatBytes(version, rsaEncryptionAlgorithm, privateKey));
}

function derTlv(tag: number, content: Uint8Array): Uint8Array {
  const length = encodeDerLength(content.length);
  return concatBytes(Uint8Array.from([tag]), length, content);
}

function encodeDerLength(length: number): Uint8Array {
  if (length < 0x80) {
    return Uint8Array.from([length]);
  }
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return Uint8Array.from([0x80 | bytes.length, ...bytes]);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function encodeJsonBase64Url(value: unknown): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    const slice = bytes.subarray(index, index + 0x8000);
    for (const byte of slice) {
      binary += String.fromCharCode(byte);
    }
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const result = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    result[index] = binary.charCodeAt(index);
  }
  return result;
}
