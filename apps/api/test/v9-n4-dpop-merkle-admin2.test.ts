import { sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import worker from "../src/index";
import {
  canonicalizeMerkleSthJcs,
  computeDpopAccessTokenHashB64Url,
  computeEcP256JwkThumbprintB64Url,
  computeMerkleInclusionProof,
  computeMerkleLeafHashHex,
  computeMerkleTreeHeadHex,
  getActiveBreakGlassSession,
  normalizeDpopHtu,
  verifyDpopProofJwt,
  verifyMerkleInclusionProof,
  verifyMerkleSthEd25519Signature,
  type EcP256PublicJwk,
} from "../src/v9-dpop-merkle-admin2";
import {
  appendImmutableAuditEvent as appendImmutableAuditEventImpl,
  verifyImmutableAuditChain,
} from "../src/w1-audit-log";
import { createStudio, hire, organizationStub, roomStub, taskStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const ACCESS_ISSUER = "https://kumiro-admin-n4c-test.cloudflareaccess.com";
const ADMIN_AUD = "d".repeat(64);
const CONSOLE_AUD = "c".repeat(64);
const ADMIN1_EMAIL = "admin-one@example.invalid";
const ADMIN2_EMAIL = "admin-two@example.invalid";
const NON_ADMIN_EMAIL = "intruder@example.invalid";
const TEST_AUDIT_CHAIN_KEY = "v9-n4-dpop-test-audit-chain-key-material";
const appendImmutableAuditEvent = (
  db: D1Database,
  input: Parameters<typeof appendImmutableAuditEventImpl>[1],
) => appendImmutableAuditEventImpl(db, input, { auditChainKey: TEST_AUDIT_CHAIN_KEY });

let accessSigningKey: CryptoKey;
let admin1Jwt: string;
let admin2Jwt: string;
let consoleJwt: string;
let nonAdminJwt: string;

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function encodeJsonB64Url(value: unknown): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

async function signAccessJwt(audience: string, actorEmail: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const message =
    encodeJsonB64Url({ alg: "RS256", kid: "n4c-local" }) +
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
  return `${message}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

async function generateDpopKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicJwk: EcP256PublicJwk;
  privateJwk: JsonWebKey;
  jkt: string;
}> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const pubRaw = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const privRaw = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  const publicJwk: EcP256PublicJwk = {
    kty: "EC",
    crv: "P-256",
    x: pubRaw.x!,
    y: pubRaw.y!,
  };
  const jkt = await computeEcP256JwkThumbprintB64Url(publicJwk);
  return {
    privateKey: pair.privateKey,
    publicJwk,
    privateJwk: privRaw,
    jkt,
  };
}

async function signDpopProof(input: {
  privateKey: CryptoKey;
  headerJwk: Record<string, unknown>;
  htm: string;
  htu: string;
  jti?: string;
  iat?: number;
  accessToken?: string;
  athOverride?: string;
  typ?: string;
  alg?: string;
}): Promise<string> {
  const header = {
    typ: input.typ ?? "dpop+jwt",
    alg: input.alg ?? "ES256",
    jwk: input.headerJwk,
  };
  const payload: Record<string, unknown> = {
    htm: input.htm,
    htu: input.htu,
    jti: input.jti ?? `jti_${crypto.randomUUID()}`,
    iat: input.iat ?? Math.floor(Date.now() / 1000),
  };
  if (input.athOverride !== undefined) {
    payload.ath = input.athOverride;
  } else if (input.accessToken !== undefined) {
    payload.ath = await computeDpopAccessTokenHashB64Url(input.accessToken);
  }
  const signingInput = `${encodeJsonB64Url(header)}.${encodeJsonB64Url(payload)}`;
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    input.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

function n4cEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    V9_DPOP_MERKLE_ADMIN2_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    AUDIT_CHAIN_KEY: TEST_AUDIT_CHAIN_KEY,
    ACCESS_TEAM_DOMAIN: ACCESS_ISSUER,
    ACCESS_AUD: CONSOLE_AUD,
    ADMIN_ACCESS_AUD: ADMIN_AUD,
    ...overrides,
  } as Env;
}

async function seedPlatformAdmins(): Promise<void> {
  const nowIso = new Date().toISOString();
  for (const adminEmail of [ADMIN1_EMAIL, ADMIN2_EMAIL]) {
    await env.DB.prepare(`INSERT OR IGNORE INTO platform_admins (email, created_at) VALUES (?, ?)`)
      .bind(adminEmail, nowIso)
      .run();
  }
}

async function setupTaskRoomFixture(label: string, leasePaths = ["apps/api/src/**"]) {
  const { store, org } = await createStudio(label);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const orgDo = organizationStub(org.id);

  const ownerSession = await orgDo.issueHumanSession({
    ...owner,
    ttlSeconds: 3600,
  });
  if (!ownerSession.token) {
    throw new Error("Failed to issue owner human session");
  }

  const room = await store.createRoom(org.id, {
    name: `${label} Room`,
    departmentId: null,
  });

  const agent = await hire(store, org.id, `${label} Agent`);
  await orgDo.adoptEmployee({ ...owner, employeeId: agent.id });
  const empRole = await store.getRoleByCode(org.id, "employee");
  await orgDo.assignRole({
    ...owner,
    employeeId: agent.id,
    roleId: empRole!.id,
  });
  const joined = await roomStub(org.id, room.id).join({
    ...owner,
    roomId: room.id,
    employeeId: agent.id,
  });
  if (joined.decision !== "ALLOW") {
    throw new Error(`Room join failed: ${joined.reason}`);
  }

  const plan = await taskStub(org.id).plan({
    orgId: org.id,
    employeeId: agent.id,
    roomId: room.id,
    idempotencyKey: `n4c_plan_${crypto.randomUUID().slice(0, 12)}`,
    tasks: [
      {
        key: "impl",
        title: "Implement DPoP sender constraint",
        objective: "Bind task token to P-256 key and file lease",
        work_kind: "coding",
        suggested_paths: leasePaths,
        depends_on: [],
      },
    ],
  });
  if (plan.reason !== "ALLOWED" || !plan.tasks?.[0]) {
    throw new Error(`Task plan failed: ${plan.reason}`);
  }
  const taskId = plan.tasks[0].id;

  const claimed = await taskStub(org.id).claim({
    orgId: org.id,
    employeeId: agent.id,
    taskId,
    idempotencyKey: `n4c_claim_${crypto.randomUUID().slice(0, 12)}`,
  });
  if (claimed.decision !== "ALLOW") {
    throw new Error(`Task claim failed: ${claimed.reason}`);
  }

  for (const cmd of ["ack", "start"] as const) {
    const res = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "employee",
      actorId: agent.id,
      idempotencyKey: `n4c_${cmd}_${crypto.randomUUID().slice(0, 12)}`,
      command: cmd,
      taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    if (res.decision !== "ALLOW") {
      throw new Error(`Task ${cmd} failed: ${res.reason}`);
    }
  }

  if (leasePaths.length > 0) {
    const lease = await taskStub(org.id).acquireLease({
      orgId: org.id,
      employeeId: agent.id,
      taskId,
      repo: "hello-tako/roomagent",
      paths: leasePaths,
      ttlS: 600,
      idempotencyKey: `n4c_lease_${crypto.randomUUID().slice(0, 12)}`,
    });
    if (lease.decision !== "ALLOW") {
      throw new Error(`Acquire lease failed: ${lease.reason}`);
    }
  }

  onTestFinished(async () => {
    await env.DB.prepare(`DELETE FROM v9_ephemeral_task_tokens WHERE org_id = ?`)
      .bind(org.id)
      .run();
    await env.DB.prepare(`DELETE FROM v9_dpop_jti_replays WHERE org_id = ?`).bind(org.id).run();
    await env.DB.prepare(`DELETE FROM v9_audit_merkle_checkpoints WHERE org_id = ?`)
      .bind(org.id)
      .run();
    await env.DB.prepare(`DELETE FROM v9_admin_break_glass_sessions WHERE org_id = ?`)
      .bind(org.id)
      .run();
    await env.DB.prepare(`DELETE FROM v9_admin_tenant_throttles WHERE org_id = ?`)
      .bind(org.id)
      .run();
    await env.DB.prepare(`DELETE FROM v9_agent_capability_sandboxes WHERE org_id = ?`)
      .bind(org.id)
      .run();
    await env.DB.prepare(`DELETE FROM w7_org_abuse_locks WHERE org_id = ?`)
      .bind(org.id)
      .run()
      .catch(() => undefined);
  });

  return {
    store,
    org,
    room,
    agent,
    taskId,
    ownerToken: ownerSession.token,
  };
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
      return Response.json({ keys: [{ ...pubJwk, kid: "n4c-local", alg: "RS256" }] });
    }
    throw new Error(`Unexpected outbound fetch in N4-C test: ${url}`);
  });
  admin1Jwt = await signAccessJwt(ADMIN_AUD, ADMIN1_EMAIL);
  admin2Jwt = await signAccessJwt(ADMIN_AUD, ADMIN2_EMAIL);
  consoleJwt = await signAccessJwt(CONSOLE_AUD, ADMIN1_EMAIL);
  nonAdminJwt = await signAccessJwt(ADMIN_AUD, NON_ADMIN_EMAIL);
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("Wave N4-C: RFC 9449 DPoP + Ephemeral Task Tokens, RFC 9162 Merkle WORM Audit & Admin v2", () => {
  it("returns 404 FEATURE_DISABLED across all N4-C routes when V9_DPOP_MERKLE_ADMIN2_ENABLED='0' (after 403 admin gate on /admin/v2/*)", async () => {
    await seedPlatformAdmins();
    const fx = await setupTaskRoomFixture("N4-C Flag Off");
    const offEnv = n4cEnv({ V9_DPOP_MERKLE_ADMIN2_ENABLED: "0" });

    const orgRoutes: Array<[string, string]> = [
      ["POST", `/orgs/${fx.org.id}/rooms/${fx.room.id}/tasks/${fx.taskId}/ephemeral-token`],
      ["POST", `/orgs/${fx.org.id}/rooms/${fx.room.id}/tasks/${fx.taskId}/ephemeral-token/verify`],
      [
        "DELETE",
        `/orgs/${fx.org.id}/rooms/${fx.room.id}/tasks/${fx.taskId}/ephemeral-token/ett_${"a".repeat(32)}`,
      ],
      ["POST", `/orgs/${fx.org.id}/audit/merkle/checkpoint`],
      ["GET", `/orgs/${fx.org.id}/audit/merkle/checkpoints`],
      ["GET", `/orgs/${fx.org.id}/audit/merkle/proof/1`],
    ];

    for (const [method, path] of orgRoutes) {
      const res = await worker.fetch(
        new Request(`https://api.kumiro.test${path}`, {
          method,
          headers: {
            authorization: `Bearer ${fx.ownerToken}`,
            ...(method === "POST" ? { "content-type": "application/json" } : {}),
          },
          ...(method === "POST" ? { body: JSON.stringify({}) } : {}),
        }),
        offEnv,
        ctx,
      );
      expect(res.status, `${method} ${path} should be 404 when flag=0`).toBe(404);
      const json = (await res.json()) as { error?: { code?: string } };
      expect(json.error?.code).toBe("FEATURE_DISABLED");
    }

    const adminRoutes: Array<[string, string]> = [
      ["GET", "/admin/v2/status-outbox"],
      ["GET", "/admin/v2/dlq"],
      ["POST", "/admin/v2/dlq/replay-batch"],
      ["GET", "/admin/v2/noisy-neighbors"],
      ["POST", `/admin/v2/tenants/${fx.org.id}/throttle`],
      ["GET", `/admin/v2/orgs/${fx.org.id}/merkle-verify`],
      ["GET", "/admin/v2/break-glass"],
      ["POST", "/admin/v2/break-glass/request"],
      ["POST", `/admin/v2/break-glass/bgs_${"a".repeat(32)}/countersign`],
      ["POST", `/admin/v2/break-glass/bgs_${"a".repeat(32)}/revoke`],
    ];

    for (const [method, path] of adminRoutes) {
      // Unauthenticated caller -> 403 Access denied BEFORE flag check
      const unauthRes = await worker.fetch(
        new Request(`https://api.kumiro.test${path}`, {
          method,
          ...(method === "POST"
            ? {
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
              }
            : {}),
        }),
        offEnv,
        ctx,
      );
      expect(unauthRes.status, `Unauthenticated ${method} ${path} must return 403`).toBe(403);

      // Authenticated Platform Admin with flag='0' -> 404 FEATURE_DISABLED
      const adminOffRes = await worker.fetch(
        new Request(`https://api.kumiro.test${path}`, {
          method,
          headers: {
            "cf-access-jwt-assertion": admin1Jwt,
            ...(method === "POST" ? { "content-type": "application/json" } : {}),
          },
          ...(method === "POST" ? { body: JSON.stringify({}) } : {}),
        }),
        offEnv,
        ctx,
      );
      expect(adminOffRes.status, `Flag=0 ${method} ${path} must return 404`).toBe(404);
      const body = (await adminOffRes.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe("FEATURE_DISABLED");
    }
  });

  it("verifies real Web Crypto ECDSA P-256 RFC 9449 DPoP proofs, blocks >10-min TTL, jkt mismatch, jti replay, oversize bodies, abuse locks, and cookie+CSRF parity", async () => {
    const fx = await setupTaskRoomFixture("N4-C DPoP Proof Suite", [
      "apps/api/src/**",
      "packages/domain/src/lease.ts",
    ]);
    const activeEnv = n4cEnv({ ENV: "test" });
    const dpopKey1 = await generateDpopKeyPair();
    const dpopKey2 = await generateDpopKeyPair();

    // Private JWK rejected by computeEcP256JwkThumbprintB64Url
    await expect(
      computeEcP256JwkThumbprintB64Url({
        kty: "EC",
        crv: "P-256",
        x: dpopKey1.publicJwk.x,
        y: dpopKey1.publicJwk.y,
        d: dpopKey1.privateJwk.d,
      }),
    ).rejects.toThrow("INVALID_EC_P256_PUBLIC_JWK");

    const mintUrl = `https://api.kumiro.test/orgs/${fx.org.id}/rooms/${fx.room.id}/tasks/${fx.taskId}/ephemeral-token`;
    const verifyUrl = `${mintUrl}/verify`;

    // 1. Rejects >10-minute (601s) and <60s TTL
    for (const badTtl of [59, 601, 3600]) {
      const ttlRes = await worker.fetch(
        new Request(mintUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${fx.ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            employee_id: fx.agent.id,
            ttl_seconds: badTtl,
            dpop_jkt: dpopKey1.jkt,
            scopes: ["room.read", "task.read"],
          }),
        }),
        activeEnv,
        ctx,
      );
      expect(ttlRes.status).toBe(400);
      expect(((await ttlRes.json()) as { error: { code: string } }).error.code).toBe("INVALID_TTL");
    }

    // 2. Rejects >64 KiB payload via limitedBody (413 PAYLOAD_TOO_LARGE)
    const hugeRes = await worker.fetch(
      new Request(mintUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fx.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          employee_id: fx.agent.id,
          dpop_jkt: dpopKey1.jkt,
          scopes: ["room.read"],
          pad: "x".repeat(70_000),
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(hugeRes.status).toBe(413);

    // 3. Enforces isOrgAbuseLocked -> 403 ORG_ABUSE_LOCKED
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at, unlocked_at)
       VALUES (?, 1, 'Abuse hold test', 'ops', ?, NULL)`,
    )
      .bind(fx.org.id, nowIso)
      .run();
    const lockedRes = await worker.fetch(
      new Request(mintUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fx.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          employee_id: fx.agent.id,
          dpop_jkt: dpopKey1.jkt,
          scopes: ["room.read"],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(lockedRes.status).toBe(403);
    expect(((await lockedRes.json()) as { error: { code: string } }).error.code).toBe(
      "ORG_ABUSE_LOCKED",
    );
    await env.DB.prepare(`DELETE FROM w7_org_abuse_locks WHERE org_id = ?`).bind(fx.org.id).run();

    // 4. Cookie + Double-Submit CSRF parity on minting with DPoP proof header extraction
    const rawCookieSession = `sess_${crypto.randomUUID().replaceAll("-", "")}`;
    const rawCsrf = `csrf_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO human_cookie_sessions (
         session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at
       ) VALUES (?, ?, ?, ?, ?, NULL)`,
    )
      .bind(
        await sha256Hex(rawCookieSession),
        fx.org.id,
        fx.org.createdByUserId,
        await sha256Hex(rawCsrf),
        nowIso,
      )
      .run();

    const badCsrfRes = await worker.fetch(
      new Request(mintUrl, {
        method: "POST",
        headers: {
          cookie: `__Host-kumiro_session=${rawCookieSession}; __Host-kumiro_csrf=${rawCsrf}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          employee_id: fx.agent.id,
          dpop_jkt: dpopKey1.jkt,
          scopes: ["room.read"],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(badCsrfRes.status).toBe(403);
    expect(((await badCsrfRes.json()) as { error: { code: string } }).error.code).toBe(
      "CSRF_INVALID",
    );

    // Mint via valid Cookie + CSRF AND extract dpop_jkt directly from DPoP proof header (with query string stripped in htu)
    const mintProof = await signDpopProof({
      privateKey: dpopKey1.privateKey,
      headerJwk: { ...dpopKey1.publicJwk },
      htm: "POST",
      htu: mintUrl,
    });
    const mintRes = await worker.fetch(
      new Request(`${mintUrl}?source=console`, {
        method: "POST",
        headers: {
          cookie: `__Host-kumiro_session=${rawCookieSession}; __Host-kumiro_csrf=${rawCsrf}`,
          "x-csrf-token": rawCsrf,
          dpop: mintProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          employee_id: fx.agent.id,
          ttl_seconds: 600,
          scopes: [
            "room.read",
            "room.message.send",
            "task.read",
            "artifact.modify",
            "security.block",
          ],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(mintRes.status).toBe(201);
    const minted = (await mintRes.json()) as {
      token_id: string;
      token: string;
      token_type: string;
      dpop_jkt: string;
      attenuated_scopes: string[];
      lease_globs: string[];
      ttl_seconds: number;
    };
    expect(minted.token).toMatch(/^kmr_ett_[0-9a-f]{48}$/);
    expect(minted.token_type).toBe("DPoP");
    expect(minted.dpop_jkt).toBe(dpopKey1.jkt);
    expect(minted.ttl_seconds).toBe(600);
    // 'security.block' is NOT in employee role permissions, so strict intersection strips it!
    expect(minted.attenuated_scopes).toEqual([
      "room.read",
      "room.message.send",
      "task.read",
      "artifact.modify",
    ]);
    expect(minted.lease_globs).toEqual(["apps/api/src/**", "packages/domain/src/lease.ts"]);

    // Confirm raw token is NEVER stored in D1 (only SHA-256 hex)
    const storedRow = await env.DB.prepare(
      `SELECT token_sha256 FROM v9_ephemeral_task_tokens WHERE id = ?`,
    )
      .bind(minted.token_id)
      .first<{ token_sha256: string }>();
    expect(storedRow?.token_sha256).toBe(await sha256Hex(minted.token));

    // 5. Valid DPoP-bound execution verification (with query param on request URL to test htu normalization)
    const sharedJti = `jti_replay_check_${crypto.randomUUID()}`;
    const validVerifyProof = await signDpopProof({
      privateKey: dpopKey1.privateKey,
      headerJwk: { ...dpopKey1.publicJwk },
      htm: "POST",
      htu: verifyUrl,
      jti: sharedJti,
      accessToken: minted.token,
    });
    const okVerify = await worker.fetch(
      new Request(`${verifyUrl}?trace=1`, {
        method: "POST",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: validVerifyProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scope: "artifact.modify",
          repo_path: "apps/api/src/w8-status-emails.ts",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(okVerify.status).toBe(200);
    const okVerifyBody = (await okVerify.json()) as { valid: boolean; employee_id: string };
    expect(okVerifyBody.valid).toBe(true);
    expect(okVerifyBody.employee_id).toBe(fx.agent.id);

    // 6. Replaying the exact same DPoP proof (same jti) -> 401 DPOP_REPLAY_DETECTED
    const replayVerify = await worker.fetch(
      new Request(verifyUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: validVerifyProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({ scope: "room.read" }),
      }),
      activeEnv,
      ctx,
    );
    expect(replayVerify.status).toBe(401);
    expect(((await replayVerify.json()) as { error: { code: string } }).error.code).toBe(
      "DPOP_REPLAY_DETECTED",
    );

    // 7. Wrong keypair (jkt mismatch) -> 401 DPOP_JKT_MISMATCH
    const wrongKeyProof = await signDpopProof({
      privateKey: dpopKey2.privateKey,
      headerJwk: { ...dpopKey2.publicJwk },
      htm: "POST",
      htu: verifyUrl,
      accessToken: minted.token,
    });
    const jktMismatchRes = await worker.fetch(
      new Request(verifyUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: wrongKeyProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({ scope: "room.read" }),
      }),
      activeEnv,
      ctx,
    );
    expect(jktMismatchRes.status).toBe(401);
    expect(((await jktMismatchRes.json()) as { error: { code: string } }).error.code).toBe(
      "DPOP_JKT_MISMATCH",
    );

    // 8. Invalid htm, htu, ath, stale iat, and private 'd' field in header.jwk -> 401 DPOP_PROOF_INVALID
    const invalidProofs = await Promise.all([
      signDpopProof({
        privateKey: dpopKey1.privateKey,
        headerJwk: { ...dpopKey1.publicJwk },
        htm: "GET", // mismatch (expected POST)
        htu: verifyUrl,
        accessToken: minted.token,
      }),
      signDpopProof({
        privateKey: dpopKey1.privateKey,
        headerJwk: { ...dpopKey1.publicJwk },
        htm: "POST",
        htu: "https://api.kumiro.test/orgs/other/path", // htu mismatch
        accessToken: minted.token,
      }),
      signDpopProof({
        privateKey: dpopKey1.privateKey,
        headerJwk: { ...dpopKey1.publicJwk },
        htm: "POST",
        htu: verifyUrl,
        athOverride: await computeDpopAccessTokenHashB64Url("kmr_ett_" + "f".repeat(48)), // ath mismatch
      }),
      signDpopProof({
        privateKey: dpopKey1.privateKey,
        headerJwk: { ...dpopKey1.publicJwk },
        htm: "POST",
        htu: verifyUrl,
        iat: Math.floor(Date.now() / 1000) - 300, // outside ±120s window
        accessToken: minted.token,
      }),
      signDpopProof({
        privateKey: dpopKey1.privateKey,
        headerJwk: { ...dpopKey1.publicJwk, d: dpopKey1.privateJwk.d }, // forbidden private 'd'
        htm: "POST",
        htu: verifyUrl,
        accessToken: minted.token,
      }),
    ]);

    for (const badProof of invalidProofs) {
      const badRes = await worker.fetch(
        new Request(verifyUrl, {
          method: "POST",
          headers: {
            authorization: `DPoP ${minted.token}`,
            dpop: badProof,
            "content-type": "application/json",
          },
          body: JSON.stringify({ scope: "room.read" }),
        }),
        activeEnv,
        ctx,
      );
      expect(badRes.status).toBe(401);
      expect(((await badRes.json()) as { error: { code: string } }).error.code).toBe(
        "DPOP_PROOF_INVALID",
      );
    }

    // 9. Repo path outside task lease_globs -> 403 SCOPE_ATTENUATED_DENIED
    const outOfLeaseProof = await signDpopProof({
      privateKey: dpopKey1.privateKey,
      headerJwk: { ...dpopKey1.publicJwk },
      htm: "POST",
      htu: verifyUrl,
      accessToken: minted.token,
    });
    const outOfLeaseRes = await worker.fetch(
      new Request(verifyUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: outOfLeaseProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scope: "artifact.modify",
          repo_path: "apps/web/src/App.tsx",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(outOfLeaseRes.status).toBe(403);
    expect(((await outOfLeaseRes.json()) as { error: { code: string } }).error.code).toBe(
      "SCOPE_ATTENUATED_DENIED",
    );

    // 10. Immediate revocation via DELETE .../ephemeral-token/:tokenId
    const revokeRes = await worker.fetch(
      new Request(`${mintUrl}/${minted.token_id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${fx.ownerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(revokeRes.status).toBe(200);
    expect(((await revokeRes.json()) as { status: string }).status).toBe("revoked");

    const afterRevokeProof = await signDpopProof({
      privateKey: dpopKey1.privateKey,
      headerJwk: { ...dpopKey1.publicJwk },
      htm: "POST",
      htu: verifyUrl,
      accessToken: minted.token,
    });
    const revokedVerifyRes = await worker.fetch(
      new Request(verifyUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: afterRevokeProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({ scope: "room.read" }),
      }),
      activeEnv,
      ctx,
    );
    expect(revokedVerifyRes.status).toBe(401);
    expect(((await revokedVerifyRes.json()) as { error: { code: string } }).error.code).toBe(
      "TOKEN_REVOKED",
    );
  });

  it("enforces agent_readonly room scope attenuation, agent capability sandbox intersection, and TOKEN_EXPIRED", async () => {
    const fx = await setupTaskRoomFixture("N4-C Readonly & Sandbox", ["packages/ui/src/**"]);
    const activeEnv = n4cEnv();
    const dpopKey = await generateDpopKeyPair();
    const mintUrl = `https://api.kumiro.test/orgs/${fx.org.id}/rooms/${fx.room.id}/tasks/${fx.taskId}/ephemeral-token`;
    const verifyUrl = `${mintUrl}/verify`;
    const nowIso = new Date().toISOString();

    // Configure v9_agent_capability_sandboxes restricting delegation & MCP tools
    await env.DB.prepare(
      `INSERT INTO v9_agent_capability_sandboxes (
         id, org_id, employee_id, max_data_classification, allowed_mcp_tools_json,
         allowed_repo_path_globs_json, egress_domain_allowlist_json, can_delegate_to_agents,
         max_spend_microcents_per_turn, enforcement_mode, updated_by, created_at, updated_at
       ) VALUES (?, ?, ?, 'internal', '["github.read"]', '["packages/ui/src/**"]', '[]', 0, 5000000, 'ENFORCE', ?, ?, ?)`,
    )
      .bind(
        `acs_${crypto.randomUUID().replaceAll("-", "")}`,
        fx.org.id,
        fx.agent.id,
        fx.org.createdByUserId,
        nowIso,
        nowIso,
      )
      .run();

    // First mint while agent is normal member -> delegation & unallowed mcp tools stripped
    const sandboxMintRes = await worker.fetch(
      new Request(mintUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fx.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          employee_id: fx.agent.id,
          ttl_seconds: 120,
          dpop_jkt: dpopKey.jkt,
          scopes: [
            "room.read",
            "room.message.send",
            "task.create",
            "mcp:github.read",
            "mcp:github.write",
          ],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(sandboxMintRes.status).toBe(201);
    const sandboxMinted = (await sandboxMintRes.json()) as {
      token_id: string;
      token: string;
      attenuated_scopes: string[];
    };
    expect(sandboxMinted.attenuated_scopes).toEqual([
      "room.read",
      "room.message.send",
      "mcp:github.read",
    ]);

    // Now set employee room role to agent_readonly -> ALL write scopes stripped!
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'employee', ?, 'agent_readonly')
       ON CONFLICT(org_id, room_id, actor_type, actor_id) DO UPDATE SET role = 'agent_readonly'`,
    )
      .bind(fx.org.id, fx.room.id, fx.agent.id)
      .run();

    const readonlyMintRes = await worker.fetch(
      new Request(mintUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fx.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          employee_id: fx.agent.id,
          ttl_seconds: 180,
          dpop_jkt: dpopKey.jkt,
          scopes: [
            "room.read",
            "task.read",
            "artifact.read",
            "room.message.send",
            "task.accept",
            "artifact.create",
            "artifact.modify",
          ],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(readonlyMintRes.status).toBe(201);
    const readonlyMinted = (await readonlyMintRes.json()) as {
      token_id: string;
      token: string;
      attenuated_scopes: string[];
    };
    expect(readonlyMinted.attenuated_scopes).toEqual(["room.read", "task.read", "artifact.read"]);

    // Verify read scope succeeds
    const readProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      headerJwk: { ...dpopKey.publicJwk },
      htm: "POST",
      htu: verifyUrl,
      accessToken: readonlyMinted.token,
    });
    const readOk = await worker.fetch(
      new Request(verifyUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${readonlyMinted.token}`,
          dpop: readProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scope: "room.read",
          repo_path: "packages/ui/src/BrandMark.tsx",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(readOk.status).toBe(200);

    // Verify write scope is denied with 403 SCOPE_ATTENUATED_DENIED
    const writeProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      headerJwk: { ...dpopKey.publicJwk },
      htm: "POST",
      htu: verifyUrl,
      accessToken: readonlyMinted.token,
    });
    const writeDenied = await worker.fetch(
      new Request(verifyUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${readonlyMinted.token}`,
          dpop: writeProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({ scope: "artifact.modify" }),
      }),
      activeEnv,
      ctx,
    );
    expect(writeDenied.status).toBe(403);
    expect(((await writeDenied.json()) as { error: { code: string } }).error.code).toBe(
      "SCOPE_ATTENUATED_DENIED",
    );

    // Expire token and confirm 401 TOKEN_EXPIRED
    await env.DB.prepare(`UPDATE v9_ephemeral_task_tokens SET expires_at = ? WHERE id = ?`)
      .bind(new Date(Date.now() - 5_000).toISOString(), readonlyMinted.token_id)
      .run();

    const expiredProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      headerJwk: { ...dpopKey.publicJwk },
      htm: "POST",
      htu: verifyUrl,
      accessToken: readonlyMinted.token,
    });
    const expiredRes = await worker.fetch(
      new Request(verifyUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${readonlyMinted.token}`,
          dpop: expiredProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({ scope: "room.read" }),
      }),
      activeEnv,
      ctx,
    );
    expect(expiredRes.status).toBe(401);
    expect(((await expiredRes.json()) as { error: { code: string } }).error.code).toBe(
      "TOKEN_EXPIRED",
    );
  });

  it("builds RFC 9162 Merkle Audit Checkpoints, signs Ed25519 STH, anchors WORM JSON to R2, verifies inclusion proofs across tree sizes, and detects historical tampering", async () => {
    await seedPlatformAdmins();
    const { org } = await createStudio("N4-C Merkle Transparency Org");
    const ownerIssued = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    if (!ownerIssued.token) throw new Error("Expected owner token");
    const ownerToken = ownerIssued.token;

    // Unit-verify RFC 9162 MTH + PATH + inclusion proof across tree sizes 1..7 (including unbalanced 3, 5, 7)
    for (const size of [1, 2, 3, 4, 5, 7]) {
      const leaves: string[] = [];
      for (let i = 1; i <= size; i += 1) {
        leaves.push(await computeMerkleLeafHashHex(i, await sha256Hex(`entry-${size}-${i}`)));
      }
      const root = await computeMerkleTreeHeadHex(leaves);
      for (let idx = 0; idx < size; idx += 1) {
        const path = await computeMerkleInclusionProof(leaves, idx);
        expect(
          await verifyMerkleInclusionProof({
            leafHashHex: leaves[idx]!,
            leafIndex: idx,
            treeSize: size,
            rootHashHex: root,
            auditPathHex: path,
          }),
        ).toBe(true);
        // Wrong index or mutated leaf fails verification
        const tamperedLeaf = (leaves[idx]![0] === "a" ? "b" : "a") + leaves[idx]!.slice(1);
        expect(
          await verifyMerkleInclusionProof({
            leafHashHex: tamperedLeaf,
            leafIndex: idx,
            treeSize: size,
            rootHashHex: root,
            auditPathHex: path,
          }),
        ).toBe(false);
      }
    }

    // Configure an explicit Web Crypto Ed25519 PKCS#8 signing key to test MERKLE_SIGNING_KEY_PKCS8_B64 import
    const edPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pkcs8B64 = bytesToBase64(
      new Uint8Array((await crypto.subtle.exportKey("pkcs8", edPair.privateKey)) as ArrayBuffer),
    );
    const activeEnv = n4cEnv({ MERKLE_SIGNING_KEY_PKCS8_B64: pkcs8B64 });

    // Append 5 immutable audit events (unbalanced RFC 9162 tree: k = 4, n = 5)
    for (let i = 1; i <= 5; i += 1) {
      await appendImmutableAuditEvent(env.DB, {
        orgId: org.id,
        actorType: "human",
        actorId: org.createdByUserId,
        category: "auth.login",
        action: `merkle.test.event_${i}`,
        metadata: { step: i },
      });
    }

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM v9_audit_merkle_checkpoints WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.ARTIFACTS.delete(`audit-worm/${org.id}/sth-5.json`).catch(() => undefined);
    });

    // 1. Create checkpoint
    const cpRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/audit/merkle/checkpoint`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      activeEnv,
      ctx,
    );
    expect(cpRes.status).toBe(201);
    const cpBody = (await cpRes.json()) as {
      deduplicated: boolean;
      checkpoint: {
        id: string;
        org_id: string;
        tree_size: number;
        last_seq: number;
        root_hash_hex: string;
        ed25519_pub_b64: string;
        sth_sig_b64: string;
        r2_worm_key: string;
        created_at: string;
      };
    };
    expect(cpBody.deduplicated).toBe(false);
    expect(cpBody.checkpoint.tree_size).toBe(5);
    expect(cpBody.checkpoint.last_seq).toBe(5);
    expect(cpBody.checkpoint.r2_worm_key).toBe(`audit-worm/${org.id}/sth-5.json`);

    // Verify Ed25519 STH signature directly with Web Crypto
    const expectedSthJcs = canonicalizeMerkleSthJcs({
      last_seq: 5,
      org_id: org.id,
      root_hash_hex: cpBody.checkpoint.root_hash_hex,
      timestamp: cpBody.checkpoint.created_at,
      tree_size: 5,
    });
    expect(
      await verifyMerkleSthEd25519Signature(
        cpBody.checkpoint.ed25519_pub_b64,
        cpBody.checkpoint.sth_sig_b64,
        expectedSthJcs,
      ),
    ).toBe(true);

    // Verify R2 WORM anchor object and customMetadata
    const wormObj = await env.ARTIFACTS.get(`audit-worm/${org.id}/sth-5.json`);
    expect(wormObj).not.toBeNull();
    expect(wormObj!.customMetadata?.worm_retention).toBe("immutable");
    expect(wormObj!.customMetadata?.root_hash_hex).toBe(cpBody.checkpoint.root_hash_hex);
    const wormJson = JSON.parse(await wormObj!.text()) as {
      root_hash_hex: string;
      tree_size: number;
    };
    expect(wormJson.root_hash_hex).toBe(cpBody.checkpoint.root_hash_hex);
    expect(wormJson.tree_size).toBe(5);

    // 2. List checkpoints via GET /orgs/:orgId/audit/merkle/checkpoints
    const listRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/audit/merkle/checkpoints`, {
        method: "GET",
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { checkpoints: Array<{ id: string }> };
    expect(listBody.checkpoints).toHaveLength(1);
    expect(listBody.checkpoints[0]?.id).toBe(cpBody.checkpoint.id);

    // 3. Verify inclusion proof for every seq 1..5 via GET /orgs/:orgId/audit/merkle/proof/:seq
    for (let seq = 1; seq <= 5; seq += 1) {
      const proofRes = await worker.fetch(
        new Request(`https://api.kumiro.test/orgs/${org.id}/audit/merkle/proof/${seq}`, {
          method: "GET",
          headers: { authorization: `Bearer ${ownerToken}` },
        }),
        activeEnv,
        ctx,
      );
      expect(proofRes.status).toBe(200);
      const proof = (await proofRes.json()) as {
        seq: number;
        entry_hash: string;
        leaf_hash_hex: string;
        leaf_index: number;
        tree_size: number;
        root_hash_hex: string;
        audit_path: string[];
        ed25519_pub_b64: string;
        sth_sig_b64: string;
        r2_worm_key: string;
        verified: boolean;
      };
      expect(proof.seq).toBe(seq);
      expect(proof.leaf_index).toBe(seq - 1);
      expect(proof.tree_size).toBe(5);
      expect(proof.root_hash_hex).toBe(cpBody.checkpoint.root_hash_hex);
      expect(proof.r2_worm_key).toBe(`audit-worm/${org.id}/sth-5.json`);
      expect(proof.verified).toBe(true);
      expect(
        await verifyMerkleInclusionProof({
          leafHashHex: proof.leaf_hash_hex,
          leafIndex: proof.leaf_index,
          treeSize: proof.tree_size,
          rootHashHex: proof.root_hash_hex,
          auditPathHex: proof.audit_path,
        }),
      ).toBe(true);
    }

    // 4. Platform Admin v2 GET /admin/v2/orgs/:orgId/merkle-verify confirms full integrity
    const adminVerifyClean = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/orgs/${org.id}/merkle-verify`, {
        method: "GET",
        headers: { "cf-access-jwt-assertion": admin1Jwt },
      }),
      activeEnv,
      ctx,
    );
    expect(adminVerifyClean.status).toBe(200);
    const cleanReport = (await adminVerifyClean.json()) as {
      verified: boolean;
      linear_chain: { valid: boolean; count: number; broken_seq: number | null };
      merkle_checkpoint: {
        root_matches: boolean;
        sth_signature_valid: boolean;
        r2_worm_present: boolean;
        r2_worm_verified: boolean;
      };
    };
    expect(cleanReport.verified).toBe(true);
    expect(cleanReport.linear_chain).toEqual({ valid: true, count: 5, broken_seq: null });
    expect(cleanReport.merkle_checkpoint.root_matches).toBe(true);
    expect(cleanReport.merkle_checkpoint.sth_signature_valid).toBe(true);
    expect(cleanReport.merkle_checkpoint.r2_worm_present).toBe(true);
    expect(cleanReport.merkle_checkpoint.r2_worm_verified).toBe(true);

    // 5. Confirm SQLite trigger blocks ordinary UPDATE, then simulate storage-level tampering on historical row seq=2
    await expect(
      env.DB.prepare(
        `UPDATE org_immutable_audit_logs SET entry_hash = ? WHERE org_id = ? AND seq = 2`,
      )
        .bind("f".repeat(64), org.id)
        .run(),
    ).rejects.toThrow(/IMMUTABLE_AUDIT_LOG/);

    const tamperedDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!sql.includes("org_immutable_audit_logs")) {
              return stmt;
            }
            const wrapStmt = (s: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(s, {
                get(stTarget, stProp, stReceiver) {
                  if (stProp === "bind") {
                    return (...args: unknown[]) => wrapStmt(stTarget.bind(...args));
                  }
                  if (stProp === "all") {
                    return async <T>() => {
                      const res = await stTarget.all<Record<string, unknown>>();
                      return {
                        ...res,
                        results: (res.results ?? []).map((row) =>
                          row.seq === 2 ? { ...row, entry_hash: "f".repeat(64) } : row,
                        ) as unknown as T[],
                      };
                    };
                  }
                  return Reflect.get(stTarget, stProp, stReceiver);
                },
              });
            return wrapStmt(stmt);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const tamperedEnv = n4cEnv({
      MERKLE_SIGNING_KEY_PKCS8_B64: pkcs8B64,
      DB: tamperedDb,
    });

    const tamperedProofRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/audit/merkle/proof/2`, {
        method: "GET",
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      tamperedEnv,
      ctx,
    );
    expect(tamperedProofRes.status).toBe(200);
    const tamperedProof = (await tamperedProofRes.json()) as {
      leaf_hash_hex: string;
      leaf_index: number;
      tree_size: number;
      root_hash_hex: string;
      audit_path: string[];
      verified: boolean;
    };
    expect(tamperedProof.verified).toBe(false);
    expect(
      await verifyMerkleInclusionProof({
        leafHashHex: tamperedProof.leaf_hash_hex,
        leafIndex: tamperedProof.leaf_index,
        treeSize: tamperedProof.tree_size,
        rootHashHex: tamperedProof.root_hash_hex,
        auditPathHex: tamperedProof.audit_path,
      }),
    ).toBe(false);

    const adminVerifyTampered = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/orgs/${org.id}/merkle-verify`, {
        method: "GET",
        headers: { "cf-access-jwt-assertion": admin1Jwt },
      }),
      tamperedEnv,
      ctx,
    );
    expect(adminVerifyTampered.status).toBe(200);
    const tamperedReport = (await adminVerifyTampered.json()) as {
      verified: boolean;
      linear_chain: { valid: boolean; broken_seq: number | null };
      merkle_checkpoint: { root_matches: boolean };
    };
    expect(tamperedReport.verified).toBe(false);
    expect(tamperedReport.linear_chain.valid).toBe(false);
    expect(tamperedReport.linear_chain.broken_seq).toBe(2);
    expect(tamperedReport.merkle_checkpoint.root_matches).toBe(false);
  });

  it("exercises all 5 Platform Admin Control Plane v2 modules including 2-Admin Dual-Control Break-Glass and customer-visible immutable receipt", async () => {
    await seedPlatformAdmins();
    const { org } = await createStudio("N4-C Admin Control Plane v2 Org");
    const deliveredJobs: unknown[] = [];
    const activeEnv = n4cEnv({
      AGENT_DELIVERY: {
        send: async (msg: unknown) => {
          deliveredJobs.push(msg);
        },
      } as unknown as Queue,
    });
    const nowIso = new Date().toISOString();

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM w8_status_incidents WHERE id LIKE 'inc_n4c_%'`).run();
      await env.DB.prepare(`DELETE FROM w8_system_email_outbox WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM push_delivery_dead_letters WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM rate_limit_events WHERE scope_id = ?`).bind(org.id).run();
      await env.DB.prepare(`DELETE FROM v9_admin_tenant_throttles WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_admin_break_glass_sessions WHERE org_id = ?`)
        .bind(org.id)
        .run();
    });

    // 0. Non-admin and console audience tokens are strictly rejected with 403
    for (const badToken of [undefined, consoleJwt, nonAdminJwt]) {
      const headers = new Headers();
      if (badToken) headers.set("cf-access-jwt-assertion", badToken);
      const res = await worker.fetch(
        new Request("https://api.kumiro.test/admin/v2/break-glass", { headers }),
        activeEnv,
        ctx,
      );
      expect(res.status).toBe(403);
    }

    // 1. Module 1: GET /admin/v2/status-outbox (redacting personal emails, zero raw email body)
    const incId = `inc_n4c_${crypto.randomUUID().slice(0, 12)}`;
    await env.DB.prepare(
      `INSERT INTO w8_status_incidents (
         id, title, severity, status, affected_components_json, started_at, resolved_at, created_by, updated_at
       ) VALUES (?, ?, 'major', 'investigating', '["api-gateway"]', ?, NULL, ?, ?)`,
    )
      .bind(
        incId,
        "Elevated latency reported by customer.person@acme.example",
        nowIso,
        ADMIN1_EMAIL,
        nowIso,
      )
      .run();

    const recipientHash = await sha256Hex("vip.customer@tenant.example");
    await env.DB.prepare(
      `INSERT INTO w8_system_email_outbox (
         id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
         from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at
       ) VALUES
         (?, ?, 'welcome', 'en', ?, 'webhook_dispatched', 'webhook_bridge', 'kumiro.dev', 'Welcome vip.customer@tenant.example', 'SECRET_BODY_TEXT', '<p>SECRET_HTML</p>', ?, NULL, ?),
         (?, ?, 'invoice', 'en', ?, 'dry_run', 'dry_run', 'kumiro.dev', 'Invoice inv_1', 'SECRET_BODY_2', '<p>SECRET_2</p>', ?, NULL, ?),
         (?, ?, 'budget_alert', 'en', ?, 'failed', 'webhook_bridge', 'kumiro.dev', 'Budget alert', 'SECRET_BODY_3', '<p>SECRET_3</p>', ?, 'HTTP_502', ?)`,
    )
      .bind(
        `eml_n4c_1_${crypto.randomUUID().slice(0, 8)}`,
        org.id,
        recipientHash,
        `idem_n4c_1_${crypto.randomUUID().slice(0, 12)}`,
        nowIso,
        `eml_n4c_2_${crypto.randomUUID().slice(0, 8)}`,
        org.id,
        recipientHash,
        `idem_n4c_2_${crypto.randomUUID().slice(0, 12)}`,
        nowIso,
        `eml_n4c_3_${crypto.randomUUID().slice(0, 8)}`,
        org.id,
        recipientHash,
        `idem_n4c_3_${crypto.randomUUID().slice(0, 12)}`,
        nowIso,
      )
      .run();

    const outboxRes = await worker.fetch(
      new Request("https://api.kumiro.test/admin/v2/status-outbox", {
        headers: { "cf-access-jwt-assertion": admin1Jwt },
      }),
      activeEnv,
      ctx,
    );
    expect(outboxRes.status).toBe(200);
    const outboxRawText = await outboxRes.text();
    expect(outboxRawText).not.toContain("vip.customer@tenant.example");
    expect(outboxRawText).not.toContain("customer.person@acme.example");
    expect(outboxRawText).not.toContain("SECRET_BODY_TEXT");
    const outboxData = JSON.parse(outboxRawText) as {
      active_incidents: Array<{ id: string; title: string }>;
      outbox_counts: { sent: number; dry_run: number; failed: number; queued: number };
      outbox: Array<{ subject: string; recipient_summary: string }>;
    };
    expect(outboxData.active_incidents.some((i) => i.id === incId)).toBe(true);
    expect(outboxData.active_incidents.find((i) => i.id === incId)?.title).toContain(
      "[redacted]@acme.example",
    );
    expect(outboxData.outbox_counts.sent).toBeGreaterThanOrEqual(1);
    expect(outboxData.outbox_counts.dry_run).toBeGreaterThanOrEqual(1);
    expect(outboxData.outbox_counts.failed).toBeGreaterThanOrEqual(1);

    // 2. Module 2: GET /admin/v2/dlq & POST /admin/v2/dlq/replay-batch (max 25 IDs, zero raw payload leak)
    const dlqId1 = `pdl_n4c_1_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const dlqId2 = `pdl_n4c_2_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    await env.DB.prepare(
      `INSERT INTO push_delivery_dead_letters (
         id, org_id, job_kind, target_id, event_id, event_type,
         attempts, last_http_status, last_error, payload_json, created_at
       ) VALUES
         (?, ?, 'org_webhook', 'whk_1', 'evt_1', 'room.message.created', 5, 503, 'HTTP_503', ?, ?),
         (?, ?, 'a2a_push', 'a2a_1', 'evt_2', 'task.updated', 5, null, 'TIMEOUT_ERROR', ?, ?)`,
    )
      .bind(
        dlqId1,
        org.id,
        JSON.stringify({
          kind: "v7_push_delivery",
          job_kind: "org_webhook",
          org_id: org.id,
          target_id: "whk_1",
          delivery_id: "whd_1",
          event_id: "evt_1",
          event_type: "room.message.created",
          payload: { secret_body_probe: "DO_NOT_EXPOSE_IN_DLQ_GET" },
          attempt: 5,
        }),
        nowIso,
        dlqId2,
        org.id,
        JSON.stringify({ payload_ref: true, original_bytes: 32000 }),
        nowIso,
      )
      .run();

    const dlqGetRes = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/dlq?org_id=${org.id}`, {
        headers: { "cf-access-jwt-assertion": admin1Jwt },
      }),
      activeEnv,
      ctx,
    );
    expect(dlqGetRes.status).toBe(200);
    const dlqText = await dlqGetRes.text();
    expect(dlqText).not.toContain("DO_NOT_EXPOSE_IN_DLQ_GET");
    const dlqBody = JSON.parse(dlqText) as {
      dead_letters: Array<{ id: string; kind: string; status: string; error_code: string }>;
    };
    expect(dlqBody.dead_letters).toHaveLength(2);

    // Rejects > 25 IDs in replay-batch
    const tooManyIds = Array.from({ length: 26 }, (_, idx) => `pdl_over_${idx}`);
    const overBatchRes = await worker.fetch(
      new Request("https://api.kumiro.test/admin/v2/dlq/replay-batch", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": admin1Jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ids: tooManyIds }),
      }),
      activeEnv,
      ctx,
    );
    expect(overBatchRes.status).toBe(400);
    expect(((await overBatchRes.json()) as { error: { code: string } }).error.code).toBe(
      "BATCH_LIMIT_EXCEEDED",
    );

    const replayBatchRes = await worker.fetch(
      new Request("https://api.kumiro.test/admin/v2/dlq/replay-batch", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": admin1Jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ids: [dlqId1, dlqId2],
          reason: "Recover transient webhook outage",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(replayBatchRes.status).toBe(200);
    const replayBatchBody = (await replayBatchRes.json()) as {
      replayed_count: number;
      replayed_ids: string[];
      skipped: Array<{ id: string; reason: string }>;
    };
    expect(replayBatchBody.replayed_count).toBe(1);
    expect(replayBatchBody.replayed_ids).toEqual([dlqId1]);
    expect(replayBatchBody.skipped).toEqual([{ id: dlqId2, reason: "PAYLOAD_REF_NOT_REPLAYABLE" }]);
    expect(deliveredJobs).toHaveLength(1);

    // 3. Module 3: GET /admin/v2/noisy-neighbors & POST /admin/v2/tenants/:orgId/throttle
    const windowKey = nowIso.slice(0, 16);
    await env.DB.prepare(
      `INSERT INTO rate_limit_events (window_key, scope_type, scope_id, hits, blocked_hits, updated_at)
       VALUES (?, 'org', ?, 450, 95, ?)
       ON CONFLICT(window_key, scope_type, scope_id) DO UPDATE SET hits = 450, blocked_hits = 95, updated_at = excluded.updated_at`,
    )
      .bind(windowKey, org.id, nowIso)
      .run();
    await env.DB.prepare(
      `INSERT INTO system_request_metrics (
         bucket_minute, route_group, request_count, error_5xx_count, do_busy_count, queue_depth, max_latency_ms, total_latency_ms, updated_at
       ) VALUES (?, 'rooms.messages', 800, 2, 1, 4, 180, 24000, ?)
       ON CONFLICT(bucket_minute, route_group) DO UPDATE SET request_count = 800, updated_at = excluded.updated_at`,
    )
      .bind(windowKey, nowIso)
      .run();

    // Reject invalid ttl_minutes (> 1440)
    const badThrottleRes = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/tenants/${org.id}/throttle`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": admin1Jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          max_rpm: 30,
          ttl_minutes: 1441,
          reason: "Noisy polling loop",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(badThrottleRes.status).toBe(400);

    // Apply surgical throttle
    const applyThrottleRes = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/tenants/${org.id}/throttle`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": admin1Jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          max_rpm: 30,
          ttl_minutes: 60,
          reason: "Noisy polling loop mitigation",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(applyThrottleRes.status).toBe(200);
    const appliedThrottle = (await applyThrottleRes.json()) as {
      active: boolean;
      throttle: { max_rpm: number; ttl_minutes: number };
    };
    expect(appliedThrottle.active).toBe(true);
    expect(appliedThrottle.throttle.max_rpm).toBe(30);

    const noisyRes = await worker.fetch(
      new Request("https://api.kumiro.test/admin/v2/noisy-neighbors", {
        headers: { "cf-access-jwt-assertion": admin1Jwt },
      }),
      activeEnv,
      ctx,
    );
    expect(noisyRes.status).toBe(200);
    const noisyBody = (await noisyRes.json()) as {
      top_tenants: Array<{ org_id: string; throttled: boolean; active_max_rpm: number | null }>;
      active_throttles: Array<{ org_id: string; max_rpm: number }>;
      route_metrics: Array<{ route_group: string }>;
    };
    const matchedTenant = noisyBody.top_tenants.find((t) => t.org_id === org.id);
    expect(matchedTenant?.throttled).toBe(true);
    expect(matchedTenant?.active_max_rpm).toBe(30);
    expect(noisyBody.active_throttles.some((t) => t.org_id === org.id && t.max_rpm === 30)).toBe(
      true,
    );
    expect(noisyBody.route_metrics.length).toBeGreaterThanOrEqual(1);

    // Clear surgical throttle
    const clearThrottleRes = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/tenants/${org.id}/throttle`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": admin1Jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          clear: true,
          reason: "Polling loop resolved by tenant",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(clearThrottleRes.status).toBe(200);
    expect(((await clearThrottleRes.json()) as { active: boolean }).active).toBe(false);

    // 4. Module 5: Dual-Control Break-Glass (Admin #1 request -> Admin #1 self-countersign 403 DUAL_CONTROL_VIOLATION -> Admin #2 countersign 15-min TTL + customer immutable receipt -> revoke)
    const shortReasonRes = await worker.fetch(
      new Request("https://api.kumiro.test/admin/v2/break-glass/request", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": admin1Jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          org_id: org.id,
          scope: "metadata_inspect",
          reason: "too short",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(shortReasonRes.status).toBe(400);

    const bgReqRes = await worker.fetch(
      new Request("https://api.kumiro.test/admin/v2/break-glass/request", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": admin1Jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          org_id: org.id,
          scope: "dlq_payload_inspect",
          reason: "INC-9042: Investigate stuck webhook dead-letter delivery",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(bgReqRes.status).toBe(201);
    const bgCreated = (await bgReqRes.json()) as {
      session: {
        id: string;
        status: string;
        requested_by_admin: string;
        countersigned_by_admin: string | null;
      };
    };
    expect(bgCreated.session.status).toBe("pending_countersign");
    expect(bgCreated.session.requested_by_admin).toBe(ADMIN1_EMAIL);
    expect(bgCreated.session.countersigned_by_admin).toBeNull();

    // Admin #1 attempting to countersign their own break-glass session -> 403 DUAL_CONTROL_VIOLATION
    const selfSignRes = await worker.fetch(
      new Request(
        `https://api.kumiro.test/admin/v2/break-glass/${bgCreated.session.id}/countersign`,
        {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": admin1Jwt,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(selfSignRes.status).toBe(403);
    expect(((await selfSignRes.json()) as { error: { code: string } }).error.code).toBe(
      "DUAL_CONTROL_VIOLATION",
    );

    // Admin #2 (distinct Platform Admin!) countersigns -> activates strict 15-min TTL + writes customer receipt
    const countersignRes = await worker.fetch(
      new Request(
        `https://api.kumiro.test/admin/v2/break-glass/${bgCreated.session.id}/countersign`,
        {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": admin2Jwt,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(countersignRes.status).toBe(200);
    const activated = (await countersignRes.json()) as {
      ttl_seconds: number;
      session: {
        id: string;
        status: string;
        countersigned_by_admin: string;
        customer_audit_receipt_id: string;
        activated_at: string;
        expires_at: string;
      };
      customer_audit_receipt: { id: string; seq: number; entry_hash: string };
    };
    expect(activated.ttl_seconds).toBe(900);
    expect(activated.session.status).toBe("active");
    expect(activated.session.countersigned_by_admin).toBe(ADMIN2_EMAIL);
    expect(activated.session.customer_audit_receipt_id).toBe(activated.customer_audit_receipt.id);
    const ttlDeltaMs =
      Date.parse(activated.session.expires_at) - Date.parse(activated.session.activated_at);
    expect(ttlDeltaMs).toBe(15 * 60_000);

    // Verify customer-visible receipt in org_immutable_audit_logs (omitting personal operator email strings!)
    const customerAuditRow = await env.DB.prepare(
      `SELECT id, actor_type, actor_id, category, action, target_id, metadata_json
       FROM org_immutable_audit_logs
       WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, activated.session.customer_audit_receipt_id)
      .first<{
        id: string;
        actor_type: string;
        actor_id: string;
        category: string;
        action: string;
        target_id: string;
        metadata_json: string;
      }>();
    expect(customerAuditRow).not.toBeNull();
    expect(customerAuditRow!.actor_type).toBe("system");
    expect(customerAuditRow!.actor_id).toBe("kumiro_platform_dual_control");
    expect(customerAuditRow!.category).toBe("data.export");
    expect(customerAuditRow!.action).toBe("platform.break_glass.activated");
    expect(customerAuditRow!.target_id).toBe(bgCreated.session.id);
    expect(customerAuditRow!.metadata_json).not.toContain(ADMIN1_EMAIL);
    expect(customerAuditRow!.metadata_json).not.toContain(ADMIN2_EMAIL);
    expect(customerAuditRow!.metadata_json).not.toContain("@");
    const parsedMeta = JSON.parse(customerAuditRow!.metadata_json) as {
      session_id: string;
      scope: string;
      dual_control_verified: boolean;
      expires_at: string;
    };
    expect(parsedMeta).toMatchObject({
      session_id: bgCreated.session.id,
      scope: "dlq_payload_inspect",
      dual_control_verified: true,
      expires_at: activated.session.expires_at,
    });

    // Hash-chain verification on org_immutable_audit_logs passes cleanly
    const chainCheck = await verifyImmutableAuditChain(env.DB, org.id, {
      auditChainKey: TEST_AUDIT_CHAIN_KEY,
    });
    expect(chainCheck.valid).toBe(true);

    // List break-glass sessions & revoke
    const listBgRes = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/break-glass?org_id=${org.id}`, {
        headers: { "cf-access-jwt-assertion": admin1Jwt },
      }),
      activeEnv,
      ctx,
    );
    expect(listBgRes.status).toBe(200);
    const listBgBody = (await listBgRes.json()) as {
      sessions: Array<{ id: string; status: string }>;
    };
    expect(
      listBgBody.sessions.some((s) => s.id === bgCreated.session.id && s.status === "active"),
    ).toBe(true);

    const revokeBgRes = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/break-glass/${bgCreated.session.id}/revoke`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": admin2Jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "Incident resolved" }),
      }),
      activeEnv,
      ctx,
    );
    expect(revokeBgRes.status).toBe(200);
    expect(((await revokeBgRes.json()) as { session: { status: string } }).session.status).toBe(
      "revoked",
    );

    // Verify platform_audit recorded all admin mutations
    const auditCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM platform_audit
       WHERE org_id = ?
         AND action IN (
           'v2.dlq.replay',
           'v2.tenant.throttle.apply',
           'v2.tenant.throttle.clear',
           'v2.break_glass.request',
           'v2.break_glass.dual_control_denied',
           'v2.break_glass.countersign',
           'v2.break_glass.revoke'
         )`,
    )
      .bind(org.id)
      .first<{ n: number }>();
    expect(auditCount?.n).toBe(7);
  });

  it("[HIGH-06], [MED-02], [MED-04], [LOW-01..03] enforces live surgical tenant throttle, 4-tier ABAC mint attenuation & live lease/actor verification, Merkle key pinning & prod/staging fail-closed & non-null R2 WORM, DPoP jti pruning, RFC 3986 htu normalization, and stale pending break-glass expiry", async () => {
    await seedPlatformAdmins();
    const fx = await setupTaskRoomFixture("N4-C Audit Remediation Suite", ["apps/api/src/**"]);
    const dpopKey = await generateDpopKeyPair();

    const edPairA = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pkcs8KeyA = bytesToBase64(
      new Uint8Array((await crypto.subtle.exportKey("pkcs8", edPairA.privateKey)) as ArrayBuffer),
    );
    const edPairB = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pkcs8KeyB = bytesToBase64(
      new Uint8Array((await crypto.subtle.exportKey("pkcs8", edPairB.privateKey)) as ArrayBuffer),
    );

    const activeEnv = n4cEnv({
      V9_ABAC_SIMULATOR_ENABLED: "1",
      MERKLE_SIGNING_KEY_PKCS8_B64: pkcs8KeyA,
    });

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM v9_abac_policies WHERE org_id = ?`).bind(fx.org.id).run();
      await env.DB.prepare(`DELETE FROM departments WHERE org_id = ?`)
        .bind(fx.org.id)
        .run()
        .catch(() => undefined);
      await env.DB.prepare(`DELETE FROM platform_rate_window WHERE bucket = ?`)
        .bind(`v9_admin_throttle:${fx.org.id}`)
        .run()
        .catch(() => undefined);
      await env.ARTIFACTS.delete(`audit-worm/${fx.org.id}/sth-1.json`).catch(() => undefined);
    });

    // -------------------------------------------------------------------------
    // 1. [LOW-02] RFC 3986 §6.2.2.2 unreserved percent-encoding normalization
    // -------------------------------------------------------------------------
    expect(
      normalizeDpopHtu(
        "https://api.kumiro.test/orgs/%6Frg_1/%7Eagent/%41%5a%61%7a%30%39%2d%2e%5f%7e/keep%2fslash?x=1#frag",
      ),
    ).toBe("https://api.kumiro.test/orgs/org_1/~agent/AZaz09-._~/keep%2Fslash");

    // -------------------------------------------------------------------------
    // 2. [LOW-01] Opportunistic pruning of expired v9_dpop_jti_replays rows
    // -------------------------------------------------------------------------
    const staleJtiHash = await sha256Hex(`${fx.org.id}:expired_jti_seed`);
    await env.DB.prepare(
      `INSERT INTO v9_dpop_jti_replays (jti_hash, org_id, expires_at)
       VALUES (?, ?, ?)`,
    )
      .bind(staleJtiHash, fx.org.id, new Date(Date.now() - 60_000).toISOString())
      .run();

    const pruneProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      headerJwk: { ...dpopKey.publicJwk },
      htm: "POST",
      htu: "https://api.kumiro.test/orgs/%6Frg_1/~check",
    });
    const pruneVerify = await verifyDpopProofJwt({
      dpopJwt: pruneProof,
      expectedMethod: "POST",
      expectedUrl: "https://api.kumiro.test/orgs/org_1/%7Echeck?query=strip",
      db: env.DB,
      orgId: fx.org.id,
    });
    expect(pruneVerify.ok).toBe(true);

    const remainingExpired = await env.DB.prepare(
      `SELECT jti_hash FROM v9_dpop_jti_replays WHERE jti_hash = ?`,
    )
      .bind(staleJtiHash)
      .first<{ jti_hash: string }>();
    expect(remainingExpired).toBeNull();

    // -------------------------------------------------------------------------
    // 3. [HIGH-06] Part 1: Live surgical tenant throttle enforcement + cache clear
    // -------------------------------------------------------------------------
    const setThrottleRes = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/tenants/${fx.org.id}/throttle`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": admin1Jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          max_rpm: 2,
          ttl_minutes: 10,
          reason: "Surgical noisy neighbor cap test",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(setThrottleRes.status).toBe(200);

    const tenantUrl = `https://api.kumiro.test/orgs/${fx.org.id}/audit/merkle/checkpoints`;
    const req1 = await worker.fetch(
      new Request(tenantUrl, { headers: { authorization: `Bearer ${fx.ownerToken}` } }),
      activeEnv,
      ctx,
    );
    expect(req1.status).toBe(200);

    const req2 = await worker.fetch(
      new Request(tenantUrl, { headers: { authorization: `Bearer ${fx.ownerToken}` } }),
      activeEnv,
      ctx,
    );
    expect(req2.status).toBe(200);

    const req3 = await worker.fetch(
      new Request(tenantUrl, { headers: { authorization: `Bearer ${fx.ownerToken}` } }),
      activeEnv,
      ctx,
    );
    expect(req3.status).toBe(429);
    expect(req3.headers.get("retry-after")).toBe("60");
    expect(((await req3.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");

    // Clearing throttle immediately invalidates isolate cache and unblocks traffic
    const clearRes = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/tenants/${fx.org.id}/throttle`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": admin1Jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          clear: true,
          reason: "Tenant traffic normalized",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(clearRes.status).toBe(200);

    const req4 = await worker.fetch(
      new Request(tenantUrl, { headers: { authorization: `Bearer ${fx.ownerToken}` } }),
      activeEnv,
      ctx,
    );
    expect(req4.status).toBe(200);

    // -------------------------------------------------------------------------
    // 4. [MED-02] Mint-time 4-Tier ABAC attenuation (department hierarchy + wildcards + conditions + ESCALATE_HITL)
    //    AND verification-time live TaskDO lease & employee/membership/task checks
    // -------------------------------------------------------------------------
    const parentDeptId = `dept_${"1".repeat(32)}`;
    const childDeptId = `dept_${"2".repeat(32)}`;
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO departments (id, org_id, name, parent_department_id, created_at)
         VALUES (?, ?, 'Parent Eng', NULL, ?)`,
      ).bind(parentDeptId, fx.org.id, nowIso),
      env.DB.prepare(
        `INSERT INTO departments (id, org_id, name, parent_department_id, created_at)
         VALUES (?, ?, 'Child Platform', ?, ?)`,
      ).bind(childDeptId, fx.org.id, parentDeptId, nowIso),
      env.DB.prepare(`UPDATE rooms SET department_id = ? WHERE org_id = ? AND id = ?`).bind(
        childDeptId,
        fx.org.id,
        fx.room.id,
      ),
      // Ancestor department FORBID using wildcard action 'artifact.*' AND non-empty conditions_json
      env.DB.prepare(
        `INSERT INTO v9_abac_policies (
           id, org_id, scope_tier, department_id, name, effect, enforcement_mode,
           actions_json, conditions_json, priority, created_by, created_at, updated_at
         ) VALUES (?, ?, 'department', ?, 'Parent Dept Block Artifact Writes', 'FORBID', 'ENFORCE',
                   '["artifact.*"]', '{"actor_type":"employee"}', 10, ?, ?, ?)`,
      ).bind(
        `v9ap_${"3".repeat(32)}`,
        fx.org.id,
        parentDeptId,
        fx.org.createdByUserId,
        nowIso,
        nowIso,
      ),
      // Room ESCALATE_HITL on task.accept (unapproved at mint time -> must be stripped!)
      env.DB.prepare(
        `INSERT INTO v9_abac_policies (
           id, org_id, scope_tier, room_id, name, effect, enforcement_mode,
           actions_json, conditions_json, priority, created_by, created_at, updated_at
         ) VALUES (?, ?, 'room', ?, 'Escalate Task Accept', 'ESCALATE_HITL', 'ENFORCE',
                   '["task.accept"]', '{}', 20, ?, ?, ?)`,
      ).bind(
        `v9ap_${"4".repeat(32)}`,
        fx.org.id,
        fx.room.id,
        fx.org.createdByUserId,
        nowIso,
        nowIso,
      ),
    ]);

    const mintUrl = `https://api.kumiro.test/orgs/${fx.org.id}/rooms/${fx.room.id}/tasks/${fx.taskId}/ephemeral-token`;
    const verifyUrl = `${mintUrl}/verify`;

    const abacMintRes = await worker.fetch(
      new Request(mintUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fx.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          employee_id: fx.agent.id,
          ttl_seconds: 300,
          dpop_jkt: dpopKey.jkt,
          scopes: ["room.read", "room.message.send", "artifact.modify", "task.accept"],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(abacMintRes.status).toBe(201);
    const abacMinted = (await abacMintRes.json()) as {
      token: string;
      attenuated_scopes: string[];
      lease_globs: string[];
    };
    // Both 'artifact.modify' (ancestor dept wildcard+condition FORBID) and 'task.accept' (unapproved ESCALATE_HITL) stripped!
    expect(abacMinted.attenuated_scopes).toEqual(["room.read", "room.message.send"]);
    expect(abacMinted.lease_globs).toEqual(["apps/api/src/**"]);

    // Verify repo_path succeeds while TaskDO lease is active
    const preReleaseProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      headerJwk: { ...dpopKey.publicJwk },
      htm: "POST",
      htu: verifyUrl,
      accessToken: abacMinted.token,
    });
    const preReleaseRes = await worker.fetch(
      new Request(verifyUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${abacMinted.token}`,
          dpop: preReleaseProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scope: "room.message.send",
          repo_path: "apps/api/src/index.ts",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(preReleaseRes.status).toBe(200);

    // Release active lease in TaskDO -> live re-check immediately revokes path access (403 SCOPE_ATTENUATED_DENIED)!
    const listedLeases = await taskStub(fx.org.id).listLeases({
      orgId: fx.org.id,
      employeeId: fx.agent.id,
      roomId: fx.room.id,
      onlyMine: true,
    });
    expect(listedLeases.decision).toBe("ALLOW");
    expect(listedLeases.leases.length).toBeGreaterThan(0);
    for (const l of listedLeases.leases) {
      await taskStub(fx.org.id).releaseLease({
        orgId: fx.org.id,
        employeeId: fx.agent.id,
        leaseId: l.leaseId,
        idempotencyKey: `rel_${crypto.randomUUID().slice(0, 12)}`,
      });
    }

    const postReleaseProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      headerJwk: { ...dpopKey.publicJwk },
      htm: "POST",
      htu: verifyUrl,
      accessToken: abacMinted.token,
    });
    const postReleaseRes = await worker.fetch(
      new Request(verifyUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${abacMinted.token}`,
          dpop: postReleaseProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scope: "room.message.send",
          repo_path: "apps/api/src/index.ts",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(postReleaseRes.status).toBe(403);
    expect(((await postReleaseRes.json()) as { error: { code: string } }).error.code).toBe(
      "SCOPE_ATTENUATED_DENIED",
    );

    // Suspend employee in D1 -> even non-path read scope verification immediately denies with 403 SCOPE_ATTENUATED_DENIED!
    await env.DB.prepare(`UPDATE employees SET status = 'suspended' WHERE org_id = ? AND id = ?`)
      .bind(fx.org.id, fx.agent.id)
      .run();

    const suspendedProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      headerJwk: { ...dpopKey.publicJwk },
      htm: "POST",
      htu: verifyUrl,
      accessToken: abacMinted.token,
    });
    const suspendedRes = await worker.fetch(
      new Request(verifyUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${abacMinted.token}`,
          dpop: suspendedProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({ scope: "room.read" }),
      }),
      activeEnv,
      ctx,
    );
    expect(suspendedRes.status).toBe(403);
    expect(((await suspendedRes.json()) as { error: { code: string } }).error.code).toBe(
      "SCOPE_ATTENUATED_DENIED",
    );

    // -------------------------------------------------------------------------
    // 5. [MED-04] Merkle staging/prod fail-closed (503 MERKLE_SIGNING_KEY_UNCONFIGURED),
    //    pinned key substitution detection, and non-null R2 WORM enforcement
    // -------------------------------------------------------------------------
    for (const strictStage of ["production", "staging"]) {
      const unconfiguredProdEnv = n4cEnv({
        ENVIRONMENT: strictStage,
        MERKLE_SIGNING_KEY_PKCS8_B64: "",
      });
      const failClosedRes = await worker.fetch(
        new Request(`https://api.kumiro.test/orgs/${fx.org.id}/audit/merkle/checkpoint`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${fx.ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        }),
        unconfiguredProdEnv,
        ctx,
      );
      expect(failClosedRes.status).toBe(503);
      expect(((await failClosedRes.json()) as { error: { code: string } }).error.code).toBe(
        "MERKLE_SIGNING_KEY_UNCONFIGURED",
      );
    }

    // Create valid checkpoint signed by Key A (note: mint audit event already exists in org_immutable_audit_logs)
    const cpKeyARes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${fx.org.id}/audit/merkle/checkpoint`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fx.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      activeEnv,
      ctx,
    );
    expect(cpKeyARes.status).toBe(201);
    const cpKeyA = (await cpKeyARes.json()) as { checkpoint: { id: string; tree_size: number } };

    // Verify under rotated/different pinned Worker Key B -> detects D1 ed25519_pub_b64 mismatch against pinned key!
    const keyBMismatchEnv = n4cEnv({ MERKLE_SIGNING_KEY_PKCS8_B64: pkcs8KeyB });
    const proofKeyMismatch = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${fx.org.id}/audit/merkle/proof/1`, {
        headers: { authorization: `Bearer ${fx.ownerToken}` },
      }),
      keyBMismatchEnv,
      ctx,
    );
    expect(proofKeyMismatch.status).toBe(200);
    expect(((await proofKeyMismatch.json()) as { verified: boolean }).verified).toBe(false);

    const adminKeyMismatch = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/orgs/${fx.org.id}/merkle-verify`, {
        headers: { "cf-access-jwt-assertion": admin1Jwt },
      }),
      keyBMismatchEnv,
      ctx,
    );
    expect(adminKeyMismatch.status).toBe(200);
    const adminKeyMismatchBody = (await adminKeyMismatch.json()) as {
      verified: boolean;
      merkle_checkpoint: { sth_signature_valid: boolean };
    };
    expect(adminKeyMismatchBody.verified).toBe(false);
    expect(adminKeyMismatchBody.merkle_checkpoint.sth_signature_valid).toBe(false);

    // Nullifying r2_worm_key in D1 CANNOT bypass R2 WORM verification when ARTIFACTS bucket is bound!
    await env.DB.prepare(`UPDATE v9_audit_merkle_checkpoints SET r2_worm_key = NULL WHERE id = ?`)
      .bind(cpKeyA.checkpoint.id)
      .run();

    const adminNullWorm = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/orgs/${fx.org.id}/merkle-verify`, {
        headers: { "cf-access-jwt-assertion": admin1Jwt },
      }),
      activeEnv,
      ctx,
    );
    expect(adminNullWorm.status).toBe(200);
    const adminNullWormBody = (await adminNullWorm.json()) as {
      verified: boolean;
      merkle_checkpoint: { r2_worm_present: boolean; r2_worm_verified: boolean };
    };
    expect(adminNullWormBody.verified).toBe(false);
    expect(adminNullWormBody.merkle_checkpoint.r2_worm_present).toBe(false);
    expect(adminNullWormBody.merkle_checkpoint.r2_worm_verified).toBe(false);

    // -------------------------------------------------------------------------
    // 6. [LOW-03] Stale pending_countersign (>15 min) break-glass session expires automatically
    // -------------------------------------------------------------------------
    const staleBgId = `bgs_${"9".repeat(32)}`;
    const sixteenMinAgoIso = new Date(Date.now() - 16 * 60_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO v9_admin_break_glass_sessions (
         id, org_id, reason, scope, requested_by_admin, countersigned_by_admin,
         status, customer_audit_receipt_id, expires_at, created_at, activated_at
       ) VALUES (?, ?, 'Stale un-countersigned request test', 'metadata_inspect', ?, NULL, 'pending_countersign', NULL, NULL, ?, NULL)`,
    )
      .bind(staleBgId, fx.org.id, ADMIN1_EMAIL, sixteenMinAgoIso)
      .run();

    const lateCountersignRes = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/break-glass/${staleBgId}/countersign`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": admin2Jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      activeEnv,
      ctx,
    );
    expect(lateCountersignRes.status).toBe(409);
    expect(((await lateCountersignRes.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_SESSION_STATE",
    );

    const activeBg = await getActiveBreakGlassSession(env.DB, fx.org.id);
    expect(activeBg).toBeNull();

    const listStaleBg = await worker.fetch(
      new Request(`https://api.kumiro.test/admin/v2/break-glass?org_id=${fx.org.id}`, {
        headers: { "cf-access-jwt-assertion": admin1Jwt },
      }),
      activeEnv,
      ctx,
    );
    expect(listStaleBg.status).toBe(200);
    const listedStale = (
      (await listStaleBg.json()) as { sessions: Array<{ id: string; status: string }> }
    ).sessions.find((s) => s.id === staleBgId);
    expect(listedStale?.status).toBe("expired");
  });
});
