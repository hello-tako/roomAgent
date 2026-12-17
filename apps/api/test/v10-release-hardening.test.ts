import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { setTestOtpDeliveryHook } from "../src/email-otp-route";
import worker from "../src/index";
import {
  buildSignedPasskeyDeepLink,
  decodeBase64Url,
  encodeBase64,
  encodeBase64Url,
  verifySignedPasskeyDeepLink,
} from "../src/v9-webauthn-stepup";
import { createStudio, organizationStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const ACCESS_ISSUER = "https://kumiro-v10-hardening-test.cloudflareaccess.com";
const ADMIN_AUD = "e".repeat(64);
const CONSOLE_AUD = "f".repeat(64);
const ADMIN1_EMAIL = "hardening-admin-1@example.invalid";
const ADMIN2_EMAIL = "hardening-admin-2@example.invalid";

let accessSigningKey: CryptoKey;
let admin1Jwt: string;
let admin2Jwt: string;

function encodeJsonB64Url(value: unknown): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

async function signAccessJwt(audience: string, actorEmail: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const message =
    encodeJsonB64Url({ alg: "RS256", kid: "v10-hardening-local" }) +
    "." +
    encodeJsonB64Url({
      iss: ACCESS_ISSUER,
      aud: [audience],
      sub: `sub-${actorEmail}`,
      email: actorEmail,
      exp: now + 600,
      iat: now,
      type: "app",
    });
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    accessSigningKey,
    new TextEncoder().encode(message),
  );
  return `${message}.${encodeBase64Url(new Uint8Array(sig))}`;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function cborHead(majorType: number, value: number): Uint8Array {
  const mt = majorType << 5;
  if (value < 24) return new Uint8Array([mt | value]);
  if (value < 0x100) return new Uint8Array([mt | 24, value]);
  if (value < 0x10000) return new Uint8Array([mt | 25, (value >> 8) & 0xff, value & 0xff]);
  return new Uint8Array([
    mt | 26,
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function cborInt(n: number): Uint8Array {
  return n >= 0 ? cborHead(0, n) : cborHead(1, -1 - n);
}

function cborBytes(data: Uint8Array): Uint8Array {
  return concatBytes(cborHead(2, data.byteLength), data);
}

function cborText(text: string): Uint8Array {
  const encoded = new TextEncoder().encode(text);
  return concatBytes(cborHead(3, encoded.byteLength), encoded);
}

function cborMap(entries: Array<[Uint8Array, Uint8Array]>): Uint8Array {
  return concatBytes(cborHead(5, entries.length), ...entries.flatMap(([k, v]) => [k, v]));
}

async function generateP256CoseAndSpki(): Promise<{
  credentialIdBytes: Uint8Array;
  credentialIdB64Url: string;
  spkiB64: string;
  coseBytes: Uint8Array;
}> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const spki = new Uint8Array(
    (await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer,
  );
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const x = decodeBase64Url(jwk.x!);
  const y = decodeBase64Url(jwk.y!);
  if (!x || !y) throw new Error("Failed to decode P-256 JWK coordinates");
  const credentialIdBytes = new Uint8Array(32);
  crypto.getRandomValues(credentialIdBytes);
  const coseBytes = cborMap([
    [cborInt(1), cborInt(2)],
    [cborInt(3), cborInt(-7)],
    [cborInt(-1), cborInt(1)],
    [cborInt(-2), cborBytes(x)],
    [cborInt(-3), cborBytes(y)],
  ]);
  return {
    credentialIdBytes,
    credentialIdB64Url: encodeBase64Url(credentialIdBytes),
    spkiB64: encodeBase64(spki),
    coseBytes,
  };
}

async function generateEd25519CoseAndSpki(): Promise<{
  credentialIdBytes: Uint8Array;
  credentialIdB64Url: string;
  spkiB64: string;
  coseBytes: Uint8Array;
}> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const spki = new Uint8Array(
    (await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer,
  );
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const x = decodeBase64Url(jwk.x!);
  if (!x) throw new Error("Failed to decode Ed25519 JWK x");
  const credentialIdBytes = new Uint8Array(32);
  crypto.getRandomValues(credentialIdBytes);
  const coseBytes = cborMap([
    [cborInt(1), cborInt(1)],
    [cborInt(3), cborInt(-8)],
    [cborInt(-1), cborInt(6)],
    [cborInt(-2), cborBytes(x)],
  ]);
  return {
    credentialIdBytes,
    credentialIdB64Url: encodeBase64Url(credentialIdBytes),
    spkiB64: encodeBase64(spki),
    coseBytes,
  };
}

async function buildAttestationAuthData(input: {
  rpId: string;
  flags: number;
  signCount: number;
  credentialIdBytes: Uint8Array;
  coseBytes: Uint8Array;
  extensions?: Uint8Array;
}): Promise<Uint8Array> {
  const rpIdHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input.rpId)),
  );
  const header = new Uint8Array(5);
  header[0] = input.flags;
  new DataView(header.buffer).setUint32(1, input.signCount, false);
  const aaguid = new Uint8Array(16);
  const credLen = new Uint8Array(2);
  new DataView(credLen.buffer).setUint16(0, input.credentialIdBytes.byteLength, false);
  return concatBytes(
    rpIdHash,
    header,
    aaguid,
    credLen,
    input.credentialIdBytes,
    input.coseBytes,
    ...(input.extensions ? [input.extensions] : []),
  );
}

function buildAttestationObjectB64Url(
  authData: Uint8Array,
  fmt = "none",
  attStmt: Uint8Array = cborMap([]),
): string {
  const obj = cborMap([
    [cborText("fmt"), cborText(fmt)],
    [cborText("attStmt"), attStmt],
    [cborText("authData"), cborBytes(authData)],
  ]);
  return encodeBase64Url(obj);
}

function buildEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    ACCESS_TEAM_DOMAIN: ACCESS_ISSUER,
    ACCESS_AUD: CONSOLE_AUD,
    ADMIN_ACCESS_AUD: ADMIN_AUD,
    ...overrides,
  } as Env;
}

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)),
  );
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function createOrgWithOwnerToken(label: string) {
  const { org } = await createStudio(label);
  const session = await organizationStub(org.id).issueHumanSession({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    ttlSeconds: 3600,
  });
  if (!session.token) {
    throw new Error("Failed to issue owner human session");
  }
  return { org, ownerToken: session.token };
}

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  accessSigningKey = pair.privateKey;
  const pubJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${ACCESS_ISSUER}/cdn-cgi/access/certs`) {
      return Response.json({ keys: [{ ...pubJwk, kid: "v10-hardening-local", alg: "RS256" }] });
    }
    throw new Error(`Unexpected outbound fetch in v10-release-hardening test: ${url}`);
  });
  admin1Jwt = await signAccessJwt(ADMIN_AUD, ADMIN1_EMAIL);
  admin2Jwt = await signAccessJwt(ADMIN_AUD, ADMIN2_EMAIL);
});

afterAll(() => {
  setTestOtpDeliveryHook(null);
  vi.restoreAllMocks();
});

describe("v10 release hardening regressions", () => {
  it("gates GET /.well-known/agent-card.json and serves a tenant-free A2A v1.0 card when enabled", async () => {
    const { org } = await createOrgWithOwnerToken("V10 A2A Root Discovery Org");

    const offRes = await worker.fetch(
      new Request("https://api.kumiro.dev/.well-known/agent-card.json"),
      buildEnv({ V7_GATEWAY_ENABLED: "0", V10_PROTOCOL_MESH_ENABLED: "0" }),
      ctx,
    );
    expect(offRes.status).toBe(404);
    expect(((await offRes.json()) as { error: { code: string } }).error.code).toBe(
      "FEATURE_DISABLED",
    );

    for (const flags of [
      { V7_GATEWAY_ENABLED: "1", V10_PROTOCOL_MESH_ENABLED: "0" },
      { V7_GATEWAY_ENABLED: "0", V10_PROTOCOL_MESH_ENABLED: "1" },
    ]) {
      const onRes = await worker.fetch(
        new Request("https://api.kumiro.dev/.well-known/agent-card.json"),
        buildEnv(flags),
        ctx,
      );
      expect(onRes.status).toBe(200);
      const rawText = await onRes.text();
      expect(rawText).not.toContain(org.id);
      expect(rawText).not.toContain("@");
      expect(rawText).not.toContain("whsec_");
      const card = JSON.parse(rawText) as {
        protocolVersion: string;
        name: string;
        url: string;
        agentCardUrlTemplate: string;
        authentication: { schemes: string[] };
      };
      expect(card.protocolVersion).toBe("1.0");
      expect(card.agentCardUrlTemplate).toBe(
        "https://api.kumiro.dev/orgs/{orgId}/agents/{employeeId}/.well-known/agent-card.json",
      );
      expect(card.authentication.schemes).toContain("Bearer");
    }
  });

  it("fails closed with 503 MERKLE_SIGNING_KEY_UNCONFIGURED on ENV='dark' and other deployed envs", async () => {
    const { org, ownerToken } = await createOrgWithOwnerToken("V10 Merkle Dark Env Org");

    for (const deployedEnv of ["dark", "staging-kumiro", "prod-kumiro"]) {
      const res = await worker.fetch(
        new Request(`https://api.kumiro.test/orgs/${org.id}/audit/merkle/checkpoint`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        }),
        buildEnv({
          V9_DPOP_MERKLE_ADMIN2_ENABLED: "1",
          ENV: deployedEnv,
          ENVIRONMENT: "",
          MERKLE_SIGNING_KEY_PKCS8_B64: "",
          OAUTH_ENABLED: "1",
          ACCESS_TEAM_DOMAIN: "",
          ACCESS_AUD: "",
        }),
        ctx,
      );
      expect(res.status, `ENV=${deployedEnv} must fail closed`).toBe(503);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "MERKLE_SIGNING_KEY_UNCONFIGURED",
      );
    }
  });

  it("rejects rp_id='localhost' on ENV='staging-kumiro' and verifies user_id_b64url + attestation: 'none' registration", async () => {
    const { org, ownerToken } = await createOrgWithOwnerToken("V10 WebAuthn L2 Org");
    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM v9_webauthn_credentials WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_challenges WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_policies WHERE org_id = ?`)
        .bind(org.id)
        .run();
    });

    const stagingEnv = buildEnv({
      V9_WEBAUTHN_STEPUP_ENABLED: "1",
      ENV: "staging-kumiro",
      OAUTH_ENABLED: "1",
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
    });
    const localhostPolicyRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/security/webauthn/policy`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ rp_id: "localhost" }),
      }),
      stagingEnv,
      ctx,
    );
    expect(localhostPolicyRes.status).toBe(400);
    expect(((await localhostPolicyRes.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_RP_ID",
    );

    const webauthnEnv = buildEnv({ V9_WEBAUTHN_STEPUP_ENABLED: "1" });
    const requestOptions = async () => {
      const res = await worker.fetch(
        new Request(`https://api.kumiro.test/orgs/${org.id}/security/webauthn/register/options`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        }),
        webauthnEnv,
        ctx,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as {
        challenge_id: string;
        challenge_b64url: string;
        rp_id: string;
        user_id: string;
        user_id_b64url: string;
      };
    };

    const opts = await requestOptions();
    expect(opts.user_id).toBe(org.createdByUserId);
    expect(opts.user_id_b64url).toBe(
      encodeBase64Url(new TextEncoder().encode(org.createdByUserId)),
    );

    const p256 = await generateP256CoseAndSpki();
    const p256AuthData = await buildAttestationAuthData({
      rpId: opts.rp_id,
      flags: 0x45, // UP | UV | AT
      signCount: 7,
      credentialIdBytes: p256.credentialIdBytes,
      coseBytes: p256.coseBytes,
    });
    const clientDataB64Url = encodeJsonB64Url({
      type: "webauthn.create",
      challenge: opts.challenge_b64url,
      origin: "https://console.kumiro.dev",
      crossOrigin: false,
    });

    // Missing BOTH signature_b64url and attestation_object_b64url -> 400 WEBAUTHN_PROOF_OF_POSSESSION_REQUIRED
    const neitherRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/security/webauthn/register/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          challenge_id: opts.challenge_id,
          credential_id_b64url: p256.credentialIdB64Url,
          public_key_spki_b64: p256.spkiB64,
          alg: -7,
          authenticator_data_b64url: encodeBase64Url(p256AuthData),
          client_data_json_b64url: clientDataB64Url,
        }),
      }),
      webauthnEnv,
      ctx,
    );
    expect(neitherRes.status).toBe(400);
    expect(((await neitherRes.json()) as { error: { code: string } }).error.code).toBe(
      "WEBAUTHN_PROOF_OF_POSSESSION_REQUIRED",
    );

    // Valid P-256 attestation_object_b64url (attestation: "none") without signature_b64url -> 201
    const p256AttRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/security/webauthn/register/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          challenge_id: opts.challenge_id,
          credential_id_b64url: p256.credentialIdB64Url,
          public_key_spki_b64: p256.spkiB64,
          alg: -7,
          authenticator_data_b64url: encodeBase64Url(p256AuthData),
          client_data_json_b64url: clientDataB64Url,
          attestation_object_b64url: buildAttestationObjectB64Url(p256AuthData),
          transports: ["internal"],
          label: "Touch ID P-256",
        }),
      }),
      webauthnEnv,
      ctx,
    );
    expect(p256AttRes.status).toBe(201);
    expect(await p256AttRes.json()).toMatchObject({
      credential: {
        credential_id_b64url: p256.credentialIdB64Url,
        sign_count: 7,
        label: "Touch ID P-256",
        status: "active",
      },
    });

    // Valid Ed25519 attestation_object_b64url with ED extension map -> 201
    const edOpts = await requestOptions();
    const ed = await generateEd25519CoseAndSpki();
    const extBytes = cborMap([
      [cborText("credProps"), cborMap([[cborText("rk"), new Uint8Array([0xf5])]])],
    ]);
    const edAuthData = await buildAttestationAuthData({
      rpId: edOpts.rp_id,
      flags: 0xc5, // UP | UV | AT | ED
      signCount: 0,
      credentialIdBytes: ed.credentialIdBytes,
      coseBytes: ed.coseBytes,
      extensions: extBytes,
    });
    const edClientData = encodeJsonB64Url({
      type: "webauthn.create",
      challenge: edOpts.challenge_b64url,
      origin: "https://console.kumiro.dev",
    });
    const edRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/security/webauthn/register/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          challenge_id: edOpts.challenge_id,
          credential_id_b64url: ed.credentialIdB64Url,
          public_key_spki_b64: ed.spkiB64,
          alg: -8,
          client_data_json_b64url: edClientData,
          attestation_object_b64url: buildAttestationObjectB64Url(edAuthData),
          label: "Ed25519 Key",
        }),
      }),
      webauthnEnv,
      ctx,
    );
    expect(edRes.status).toBe(201);

    // Mismatched public_key_spki_b64 -> 401 WEBAUTHN_ATTESTATION_INVALID
    const badKeyOpts = await requestOptions();
    const otherP256 = await generateP256CoseAndSpki();
    const badKeyAuthData = await buildAttestationAuthData({
      rpId: badKeyOpts.rp_id,
      flags: 0x45,
      signCount: 1,
      credentialIdBytes: otherP256.credentialIdBytes,
      coseBytes: otherP256.coseBytes,
    });
    const badKeyRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/security/webauthn/register/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          challenge_id: badKeyOpts.challenge_id,
          credential_id_b64url: otherP256.credentialIdB64Url,
          public_key_spki_b64: p256.spkiB64,
          alg: -7,
          client_data_json_b64url: encodeJsonB64Url({
            type: "webauthn.create",
            challenge: badKeyOpts.challenge_b64url,
            origin: "https://console.kumiro.dev",
          }),
          attestation_object_b64url: buildAttestationObjectB64Url(badKeyAuthData),
        }),
      }),
      webauthnEnv,
      ctx,
    );
    expect(badKeyRes.status).toBe(401);
    expect(((await badKeyRes.json()) as { error: { code: string } }).error.code).toBe(
      "WEBAUTHN_ATTESTATION_INVALID",
    );

    // Missing AT flag -> 401 WEBAUTHN_ATTESTATION_INVALID
    const noAtOpts = await requestOptions();
    const noAtAuthData = await buildAttestationAuthData({
      rpId: noAtOpts.rp_id,
      flags: 0x05,
      signCount: 1,
      credentialIdBytes: otherP256.credentialIdBytes,
      coseBytes: otherP256.coseBytes,
    });
    const noAtRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/security/webauthn/register/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          challenge_id: noAtOpts.challenge_id,
          credential_id_b64url: otherP256.credentialIdB64Url,
          public_key_spki_b64: otherP256.spkiB64,
          alg: -7,
          client_data_json_b64url: encodeJsonB64Url({
            type: "webauthn.create",
            challenge: noAtOpts.challenge_b64url,
            origin: "https://console.kumiro.dev",
          }),
          attestation_object_b64url: buildAttestationObjectB64Url(noAtAuthData),
        }),
      }),
      webauthnEnv,
      ctx,
    );
    expect(noAtRes.status).toBe(401);
    expect(((await noAtRes.json()) as { error: { code: string } }).error.code).toBe(
      "WEBAUTHN_ATTESTATION_INVALID",
    );

    // Mismatched credential_id_b64url -> 401 WEBAUTHN_ATTESTATION_INVALID
    const badCredOpts = await requestOptions();
    const badCredRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/security/webauthn/register/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          challenge_id: badCredOpts.challenge_id,
          credential_id_b64url: p256.credentialIdB64Url,
          public_key_spki_b64: otherP256.spkiB64,
          alg: -7,
          client_data_json_b64url: encodeJsonB64Url({
            type: "webauthn.create",
            challenge: badCredOpts.challenge_b64url,
            origin: "https://console.kumiro.dev",
          }),
          attestation_object_b64url: buildAttestationObjectB64Url(badKeyAuthData),
        }),
      }),
      webauthnEnv,
      ctx,
    );
    expect(badCredRes.status).toBe(401);

    // Passkey deep-link respects configured WEB_ORIGIN and defaults when unset
    const customEnv = buildEnv({ WEB_ORIGIN: "https://staging.console.kumiro.dev" });
    const linkParams = {
      orgId: org.id,
      roomId: "room_0123456789abcdef0123456789abcdef",
      approvalId: "apr_0123456789abcdef0123456789abcdef",
      deciderUserId: org.createdByUserId,
    };
    const customLink = await buildSignedPasskeyDeepLink("test-secret-key", linkParams, customEnv);
    expect(customLink.startsWith("https://staging.console.kumiro.dev/app/runtime?tab=cost")).toBe(
      true,
    );
    expect(
      await verifySignedPasskeyDeepLink("test-secret-key", customLink, linkParams, customEnv),
    ).toBe(true);
    expect(await verifySignedPasskeyDeepLink("test-secret-key", customLink, linkParams)).toBe(
      false,
    );
  });

  it("enforces deployed-env guards on email-otp, oauth, and github-webhook for staging-kumiro and dark", async () => {
    setTestOtpDeliveryHook(() => {});
    onTestFinished(() => setTestOtpDeliveryHook(null));

    const otpSecret = String("s").repeat(40);
    // Reject http:// webhook URL on staging-kumiro
    const httpOtpRes = await worker.fetch(
      new Request("https://api.kumiro.test/auth/email-otp/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "user@example.invalid" }),
      }),
      buildEnv({
        ENV: "staging-kumiro",
        EMAIL_OTP_ENABLED: "1",
        EMAIL_OTP_HMAC_SECRET: otpSecret,
        EMAIL_OTP_WEBHOOK_URL: "http://127.0.0.1:9999/send",
      }),
      ctx,
    );
    expect(httpOtpRes.status).toBe(503);
    expect(((await httpOtpRes.json()) as { error: { code: string } }).error.code).toBe(
      "OTP_DELIVERY_NOT_CONFIGURED",
    );

    // Reject testDeliveryHook fallback on dark
    const hookOtpRes = await worker.fetch(
      new Request("https://api.kumiro.test/auth/email-otp/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "user@example.invalid" }),
      }),
      buildEnv({
        ENV: "dark",
        EMAIL_OTP_ENABLED: "1",
        EMAIL_OTP_HMAC_SECRET: otpSecret,
        EMAIL_OTP_WEBHOOK_URL: "",
      }),
      ctx,
    );
    expect(hookOtpRes.status).toBe(503);
    expect(((await hookOtpRes.json()) as { error: { code: string } }).error.code).toBe(
      "OTP_DELIVERY_NOT_CONFIGURED",
    );

    // OAuth ignores spoofed x-forwarded-for on staging-kumiro when rate-limiting
    const oauthEnv = buildEnv({ ENV: "staging-kumiro", OAUTH_ENABLED: "1" });
    const sharedCfIp = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
    let lastStatus = 0;
    for (let i = 0; i < 11; i += 1) {
      const res = await worker.fetch(
        new Request("https://api.kumiro.test/oauth/google/start", {
          headers: {
            "cf-connecting-ip": sharedCfIp,
            "x-forwarded-for": `203.0.113.${i + 1}`,
          },
        }),
        oauthEnv,
        ctx,
      );
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(429);

    // GitHub webhook enforces rate-limit salt check on staging-kumiro and dark
    const webhookSecret = ["whsec", "v10_hardening_test_secret"].join("_");
    const body = JSON.stringify({ action: "opened" });
    const sig = await hmacSha256Hex(webhookSecret, body);
    const ghRes = await worker.fetch(
      new Request("https://api.kumiro.test/github/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": `sha256=${sig}`,
          "x-github-delivery": "deliv-v10-hardening-1",
          "x-github-event": "ping",
        },
        body,
      }),
      buildEnv({
        ENV: "dark",
        GITHUB_APP_ID: "12345",
        GITHUB_APP_PRIVATE_KEY: ["dummy", "pem"].join("-"),
        GITHUB_WEBHOOK_SECRET: webhookSecret,
        WAITLIST_RATE_SALT: "",
      }),
      ctx,
    );
    expect(ghRes.status).toBe(503);
    expect(((await ghRes.json()) as { error: { code: string } }).error.code).toBe(
      "WEBHOOK_NOT_CONFIGURED",
    );
  });

  it("allows LANDING_ORIGIN on GET /v1/public/replays/test without credentials and exposes dpop header", async () => {
    const landingOrigin = "https://kumiro.dev";
    const corsEnv = buildEnv({
      LANDING_ORIGIN: landingOrigin,
      WEB_ORIGIN: "https://console.kumiro.dev",
      V9_PUBLIC_REPLAY_PLG_ENABLED: "1",
    });

    const getRes = await worker.fetch(
      new Request("https://api.kumiro.dev/v1/public/replays/test", {
        method: "GET",
        headers: { origin: landingOrigin },
      }),
      corsEnv,
      ctx,
    );
    expect(getRes.status).not.toBe(403);
    expect(getRes.headers.get("access-control-allow-origin")).toBe(landingOrigin);
    expect(getRes.headers.get("access-control-allow-credentials")).toBeNull();
    expect(getRes.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("dpop");

    const preflightRes = await worker.fetch(
      new Request("https://api.kumiro.dev/v1/public/replays/test", {
        method: "OPTIONS",
        headers: {
          origin: landingOrigin,
          "access-control-request-method": "GET",
          "access-control-request-headers": "dpop",
        },
      }),
      corsEnv,
      ctx,
    );
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get("access-control-allow-origin")).toBe(landingOrigin);
    expect(preflightRes.headers.get("access-control-allow-credentials")).toBeNull();
    expect(preflightRes.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
      "dpop",
    );
  });

  it("returns ordered components on /admin/v2/status-outbox, honest rpm/queue_share_pct on /admin/v2/noisy-neighbors, and omits raw admin emails on /admin/v2/break-glass", async () => {
    const nowIso = new Date().toISOString();
    for (const email of [ADMIN1_EMAIL, ADMIN2_EMAIL]) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO platform_admins (email, created_at) VALUES (?, ?)`,
      )
        .bind(email, nowIso)
        .run();
    }
    const { org: org1 } = await createOrgWithOwnerToken("V10 Admin2 Org 1");
    const { org: org2 } = await createOrgWithOwnerToken("V10 Admin2 Org 2");

    const compAId = `cmp_a_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const compBId = `cmp_b_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const compASlug = `v10-api-${compAId.slice(-6)}`;
    const compBSlug = `v10-rooms-${compBId.slice(-6)}`;
    const bgId = `bgs_${crypto.randomUUID().replaceAll("-", "")}`;
    const windowKey = nowIso.slice(0, 16);

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM w8_status_components WHERE id IN (?, ?)`)
        .bind(compAId, compBId)
        .run();
      await env.DB.prepare(`DELETE FROM v9_admin_break_glass_sessions WHERE id = ?`)
        .bind(bgId)
        .run();
      await env.DB.prepare(`DELETE FROM rate_limit_events WHERE scope_id IN (?, ?)`)
        .bind(org1.id, org2.id)
        .run();
    });

    await env.DB.prepare(
      `INSERT INTO w8_status_components (id, slug, name_en, name_vi, name_ja, status, display_order, updated_at)
       VALUES (?, ?, 'Realtime Rooms', 'Phong', 'Rooms', 'degraded', 20, ?),
              (?, ?, 'Core API', 'API', 'API', 'operational', 10, ?)`,
    )
      .bind(compBId, compBSlug, nowIso, compAId, compASlug, nowIso)
      .run();

    const adminEnv = buildEnv({ V9_DPOP_MERKLE_ADMIN2_ENABLED: "1" });

    const statusRes = await worker.fetch(
      new Request("https://api.kumiro.test/admin/v2/status-outbox", {
        headers: { "cf-access-jwt-assertion": admin1Jwt },
      }),
      adminEnv,
      ctx,
    );
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      components: Array<{ slug: string; name: string; status: string; display_order: number }>;
    };
    const idxA = statusBody.components.findIndex((c) => c.slug === compASlug);
    const idxB = statusBody.components.findIndex((c) => c.slug === compBSlug);
    expect(idxA).toBeGreaterThanOrEqual(0);
    expect(idxB).toBeGreaterThan(idxA);
    expect(statusBody.components[idxA]?.name).toBe("Core API");
    expect(statusBody.components[idxB]?.status).toBe("degraded");

    await env.DB.prepare(
      `INSERT INTO rate_limit_events (window_key, scope_type, scope_id, hits, blocked_hits, updated_at)
       VALUES (?, 'org', ?, 1440, 10, ?), (?, 'org', ?, 720, 0, ?)
       ON CONFLICT(window_key, scope_type, scope_id) DO UPDATE SET hits = excluded.hits, updated_at = excluded.updated_at`,
    )
      .bind(windowKey, org1.id, nowIso, windowKey, org2.id, nowIso)
      .run();

    const noisyRes = await worker.fetch(
      new Request("https://api.kumiro.test/admin/v2/noisy-neighbors", {
        headers: { "cf-access-jwt-assertion": admin1Jwt },
      }),
      adminEnv,
      ctx,
    );
    expect(noisyRes.status).toBe(200);
    const noisyBody = (await noisyRes.json()) as {
      top_tenants: Array<{
        org_id: string;
        rpm: number;
        hits_24h: number;
        do_busy_count: number | null;
        error_rate_pct: number | null;
        queue_share_pct: number;
      }>;
    };
    const t1 = noisyBody.top_tenants.find((t) => t.org_id === org1.id);
    const t2 = noisyBody.top_tenants.find((t) => t.org_id === org2.id);
    expect(t1).toMatchObject({
      rpm: 1,
      hits_24h: 1440,
      do_busy_count: null,
      error_rate_pct: null,
    });
    expect(t2?.rpm).toBe(0.5);
    const totalReturnedHits = noisyBody.top_tenants.reduce((sum, t) => sum + t.hits_24h, 0);
    expect(totalReturnedHits).toBeGreaterThanOrEqual(2160);
    expect(t1!.queue_share_pct).toBe(Math.round((1440 / totalReturnedHits) * 10_000) / 100);
    expect(t1!.queue_share_pct).toBeGreaterThan(t2!.queue_share_pct);

    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO v9_admin_break_glass_sessions (
         id, org_id, reason, scope, requested_by_admin, countersigned_by_admin,
         status, customer_audit_receipt_id, expires_at, created_at, activated_at
       ) VALUES (?, ?, 'Investigate incident receipt', 'metadata_inspect', ?, ?, 'active', NULL, ?, ?, ?)`,
    )
      .bind(bgId, org1.id, ADMIN1_EMAIL, ADMIN2_EMAIL, expiresAt, nowIso, nowIso)
      .run();

    const bgRes = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/break-glass?org_id=${org1.id}`, {
        headers: { "cf-access-jwt-assertion": admin2Jwt },
      }),
      adminEnv,
      ctx,
    );
    expect(bgRes.status).toBe(200);
    const bgRaw = await bgRes.text();
    expect(bgRaw).not.toContain(ADMIN1_EMAIL);
    expect(bgRaw).not.toContain(ADMIN2_EMAIL);
    const bgBody = JSON.parse(bgRaw) as {
      sessions: Array<Record<string, unknown>>;
    };
    const session = bgBody.sessions.find((s) => s.id === bgId);
    expect(session).toBeDefined();
    expect(session).not.toHaveProperty("requested_by_admin");
    expect(session).not.toHaveProperty("countersigned_by_admin");
    expect(String(session?.requester_hash)).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(String(session?.countersigner_hash)).toMatch(/^sha256:[0-9a-f]{16}$/);
  });
});
