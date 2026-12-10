import { describe, expect, it } from "vitest";
import {
  createGitHubAppJwt,
  GitHubClient,
  GitHubClientError,
  isGitHubConfigured,
  type GitHubAppEnvironment,
} from "../src/github-client";

const APP_ID = "31415926";

function asPem(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64 = btoa(binary);
  const lines = base64.match(/.{1,64}/g)?.join("\n") ?? base64;
  return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`;
}

async function generatedAppKey(): Promise<{
  privateKey: string;
  publicKey: CryptoKey;
}> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: Uint8Array.from([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
  return { privateKey: asPem(pkcs8), publicKey: pair.publicKey };
}

function decodeJwtPart<T>(value: string): T {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  return JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="))) as T;
}

function makeEnvironment(privateKey: string, appId = APP_ID): GitHubAppEnvironment {
  return {
    GITHUB_APP_ID: appId,
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_WEBHOOK_SECRET: crypto.randomUUID(),
  };
}

function requestUrl(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : String(input);
}

describe("GitHub App client", () => {
  it("creates a valid RS256 App JWT with at most a ten-minute lifetime", async () => {
    const { privateKey, publicKey } = await generatedAppKey();
    const now = Date.now();
    const jwt = await createGitHubAppJwt(APP_ID, privateKey, now);
    const [headerPart, payloadPart, signaturePart] = jwt.split(".");
    expect(headerPart).toBeDefined();
    expect(payloadPart).toBeDefined();
    expect(signaturePart).toBeDefined();
    const header = decodeJwtPart<{ alg: string; typ: string }>(headerPart!);
    const claims = decodeJwtPart<{ iss: string; iat: number; exp: number }>(payloadPart!);
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(claims.iss).toBe(APP_ID);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(claims.iat).toBeLessThanOrEqual(Math.floor(now / 1000));
    const signature = Uint8Array.from(
      atob(
        signaturePart!
          .replaceAll("-", "+")
          .replaceAll("_", "/")
          .padEnd(Math.ceil(signaturePart!.length / 4) * 4, "="),
      ),
      (char) => char.charCodeAt(0),
    );
    const signingInput = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
    expect(
      await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, publicKey, signature, signingInput),
    ).toBe(true);
  });

  it("exchanges and caches installation tokens without returning or logging them", async () => {
    const { privateKey, publicKey } = await generatedAppKey();
    const installationId = `${Date.now()}01`;
    const tokenValue = `ghs_runtime_${crypto.randomUUID()}`;
    let tokenRequests = 0;
    let apiRequests = 0;
    let appJwt: string | null = null;
    const fetcher: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      const headers = new Headers(init?.headers);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      if (url.endsWith(`/app/installations/${installationId}/access_tokens`)) {
        tokenRequests += 1;
        appJwt = headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
        expect(headers.get("x-github-api-version")).toBe("2022-11-28");
        return Response.json({
          token: tokenValue,
          expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
        });
      }
      apiRequests += 1;
      expect(headers.get("authorization")).toBe(`Bearer ${tokenValue}`);
      expect(url).toBe("https://api.github.com/repos/hello-tako/roomAgent");
      return Response.json({ ok: true });
    };
    const client = new GitHubClient(makeEnvironment(privateKey), fetcher);

    const first = await client.request(installationId, "/repos/hello-tako/roomAgent");
    const second = await client.request(installationId, "repos/hello-tako/roomAgent");
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstBody = await first.text();
    const secondBody = await second.text();
    expect(JSON.parse(firstBody)).toEqual({ ok: true });
    expect(tokenRequests).toBe(1);
    expect(apiRequests).toBe(2);
    expect(appJwt).not.toBeNull();
    const jwtParts = appJwt!.split(".");
    const signatureText = jwtParts[2]!.replaceAll("-", "+").replaceAll("_", "/");
    const signature = Uint8Array.from(
      atob(signatureText.padEnd(Math.ceil(signatureText.length / 4) * 4, "=")),
      (char) => char.charCodeAt(0),
    );
    expect(
      await crypto.subtle.verify(
        { name: "RSASSA-PKCS1-v1_5" },
        publicKey,
        signature,
        new TextEncoder().encode(`${jwtParts[0]}.${jwtParts[1]}`),
      ),
    ).toBe(true);
    expect(`${firstBody}${secondBody}`).not.toContain(tokenValue);
  });

  it("refreshes installation tokens inside the five-minute expiry safety window", async () => {
    const { privateKey } = await generatedAppKey();
    const installationId = `${Date.now()}04`;
    let tokenRequests = 0;
    const fetcher: typeof fetch = async (input) => {
      if (requestUrl(input).endsWith(`/app/installations/${installationId}/access_tokens`)) {
        tokenRequests += 1;
        return Response.json({
          token: `ghs_runtime_${crypto.randomUUID()}`,
          expires_at: new Date(Date.now() + 4 * 60_000).toISOString(),
        });
      }
      return Response.json({ ok: true });
    };
    const client = new GitHubClient(makeEnvironment(privateKey), fetcher);

    await client.request(installationId, "/repos/hello-tako/roomAgent");
    await client.request(installationId, "/repos/hello-tako/roomAgent");

    expect(tokenRequests).toBe(2);
  });

  it("retries a secondary rate limit and retries 5xx responses only a bounded number of times", async () => {
    const { privateKey } = await generatedAppKey();
    const installationId = `${Date.now()}02`;
    let apiCalls = 0;
    let tokenCalls = 0;
    const fetcher: typeof fetch = async (input) => {
      const url = requestUrl(input);
      if (url.endsWith(`/app/installations/${installationId}/access_tokens`)) {
        tokenCalls += 1;
        return Response.json({
          token: `ghs_runtime_${crypto.randomUUID()}`,
          expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
        });
      }
      apiCalls += 1;
      if (apiCalls === 1) {
        return new Response(
          JSON.stringify({ message: "You have exceeded a secondary rate limit" }),
          {
            status: 403,
            headers: { "content-type": "application/json", "retry-after": "0.001" },
          },
        );
      }
      return Response.json({ ok: true });
    };
    const client = new GitHubClient(makeEnvironment(privateKey), fetcher);
    const recovered = await client.request(installationId, "/repos/hello-tako/roomAgent");
    expect(recovered.status).toBe(200);
    expect(apiCalls).toBe(2);
    expect(tokenCalls).toBe(1);

    const failingId = `${Date.now()}03`;
    let failingApiCalls = 0;
    let failingTokenCalls = 0;
    const failingFetcher: typeof fetch = async (input) => {
      const url = requestUrl(input);
      if (url.endsWith(`/app/installations/${failingId}/access_tokens`)) {
        failingTokenCalls += 1;
        return Response.json({
          token: `ghs_runtime_${crypto.randomUUID()}`,
          expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
        });
      }
      failingApiCalls += 1;
      return new Response("temporarily unavailable", { status: 503 });
    };
    const failingClient = new GitHubClient(makeEnvironment(privateKey), failingFetcher);
    await expect(
      failingClient.request(failingId, "/repos/hello-tako/roomAgent"),
    ).rejects.toMatchObject({
      code: "GITHUB_API_ERROR",
      status: 503,
    });
    expect(failingTokenCalls).toBe(1);
    expect(failingApiCalls).toBe(3);
  });

  it("fails closed with GITHUB_NOT_CONFIGURED and never makes a request when any secret is missing", async () => {
    const fetcher: typeof fetch = async () => {
      throw new Error("fetch must not be called");
    };
    const incomplete = { GITHUB_APP_ID: APP_ID, GITHUB_APP_PRIVATE_KEY: crypto.randomUUID() };
    expect(isGitHubConfigured(incomplete)).toBe(false);
    const client = new GitHubClient(incomplete, fetcher);
    await expect(client.request(123, "/repos/hello-tako/roomAgent")).rejects.toBeInstanceOf(
      GitHubClientError,
    );
    await expect(client.request(123, "/repos/hello-tako/roomAgent")).rejects.toMatchObject({
      code: "GITHUB_NOT_CONFIGURED",
    });
  });
});
