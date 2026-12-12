import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { importPrivateKey } from "../src/github-client";
import { registerPlatformAdmin } from "../src/platform-admin";
import { verifyGitHubWebhookSignature } from "../src/github-webhook";

async function call(path: string, bindings: Record<string, unknown>, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request("https://api.example.test" + path, init),
    { ...env, ...bindings } as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

function pem(label: string, der: Uint8Array, escaped = false) {
  const b64 = btoa(String.fromCharCode(...der));
  const nl = escaped ? "\\n" : "\n";
  return `-----BEGIN ${label}-----${nl}${b64.match(/.{1,64}/g)!.join(nl)}${nl}-----END ${label}-----`;
}

/** PKCS#8 RSA = SEQ { INT 0, AlgId, OCTET STRING { PKCS#1 } }: pull out the PKCS#1 body. */
function pkcs1From(pkcs8: Uint8Array): Uint8Array {
  let i = 0;
  const len = () => {
    const first = pkcs8[i++]!;
    if (first < 0x80) return first;
    let n = 0;
    for (let k = 0; k < (first & 0x7f); k++) n = (n << 8) | pkcs8[i++]!;
    return n;
  };
  i++; // outer SEQUENCE
  len();
  i++; // version INTEGER
  const versionLength = len();
  i += versionLength;
  i++; // AlgorithmIdentifier SEQUENCE
  const algorithmLength = len();
  i += algorithmLength;
  i++; // OCTET STRING
  const n = len();
  return pkcs8.slice(i, i + n);
}

describe("A14 GitHub App private key formats", () => {
  it("accepts PKCS#8, PKCS#1 and escaped-newline PEM", async () => {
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
    const message = new TextEncoder().encode("kumiro");
    for (const text of [
      pem("PRIVATE KEY", pkcs8),
      pem("RSA PRIVATE KEY", pkcs1From(pkcs8)),
      pem("PRIVATE KEY", pkcs8, true),
    ]) {
      const key = await importPrivateKey(text).catch((e: unknown) => {
        throw new Error(`import failed for ${text.slice(0, 40)}: ${String(e)}`);
      });
      const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, message);
      expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, sig, message)).toBe(
        true,
      );
    }
    await expect(importPrivateKey("not a key")).rejects.toThrow();
  });
});

describe("A13 platform admin audiences", () => {
  const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
  registerPlatformAdmin(app);
  const base = {
    ...env,
    DB: env.DB,
    ACCESS_TEAM_DOMAIN: "https://kumiro-admin-test.cloudflareaccess.com",
  };
  it("rejects identical console/admin audiences and missing admin audience", async () => {
    const same = await app.request(
      "/admin/me",
      { headers: { "cf-access-jwt-assertion": "x.y.z" } },
      { ...base, ACCESS_AUD: "c".repeat(64), ADMIN_ACCESS_AUD: "c".repeat(64) },
    );
    expect(same.status).toBe(403);
    const none = await app.request(
      "/admin/me",
      { headers: { "cf-access-jwt-assertion": "x.y.z" } },
      { ...base, ACCESS_AUD: "c".repeat(64), ADMIN_ACCESS_AUD: undefined },
    );
    expect(none.status).toBe(403);
  });
  // The positive case with ACCESS_AUD unset (prod shape) is in platform-admin.test.ts.
});

describe("A15/A16 route names and the prod edge gate", () => {
  it("registers /oauth/{github,google}/callback and /github/webhook", async () => {
    for (const provider of ["github", "google"]) {
      const res = await call(`/oauth/${provider}/callback?code=a&state=b`, { OAUTH_ENABLED: "0" });
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("OAUTH_DISABLED");
    }
    const hook = await call("/github/webhook", {}, { method: "POST", body: "{}" });
    expect(hook.status).toBe(503);
    expect(await hook.json()).toEqual({ error: { code: "GITHUB_NOT_CONFIGURED" } });
  });

  it("GitHub signatures need the exact sha256= format", async () => {
    expect(await verifyGitHubWebhookSignature("s", "{}", "sha256=" + "0".repeat(63))).toBe(false);
    expect(await verifyGitHubWebhookSignature("", "{}", "sha256=" + "0".repeat(64))).toBe(false);
  });

  it("prod without a console Access app stays closed until OAuth is on", async () => {
    const orgPath = `/orgs/org_${"1".repeat(32)}/summary`;
    const prod = { ENV: "prod-kumiro", ACCESS_AUD: "" };
    const closed = await call(orgPath, { ...prod, OAUTH_ENABLED: "0" });
    expect(closed.status).toBe(401);
    expect(((await closed.json()) as { error: { code: string } }).error.code).toBe(
      "ACCESS_REQUIRED",
    );
    const open = await call(orgPath, { ...prod, OAUTH_ENABLED: "1" });
    const code = ((await open.json()) as { error?: { code: string } }).error?.code;
    expect(code).not.toBe("ACCESS_REQUIRED");
    // A console Access app, when configured, is still enforced even with OAuth on.
    const gated = await call(orgPath, { ENV: "prod-kumiro", OAUTH_ENABLED: "1" });
    expect(((await gated.json()) as { error: { code: string } }).error.code).toBe(
      "ACCESS_REQUIRED",
    );
  });
});

describe("prod queue names", () => {
  it("the consumer accepts the kumiro-prod-* queues bound in production", async () => {
    const { handleQueue } = await import("../src/events/consumer");
    const ack = vi.fn(),
      retry = vi.fn();
    const msg = {
      id: crypto.randomUUID(),
      timestamp: new Date(),
      attempts: 1,
      body: {},
      ack,
      retry,
    };
    await handleQueue(
      {
        queue: "kumiro-prod-dead-letter",
        messages: [msg],
        retryAll: vi.fn(),
        ackAll: vi.fn(),
      } as unknown as MessageBatch<unknown>,
      env,
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });
});
