import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it, onTestFinished } from "vitest";
import { GitHubClient } from "../src/github-client";
import { registerGitHubMergeRoutes } from "../src/github-merge-route";
import worker from "../src/index";
import {
  computeRiskyApprovalPayloadDigest,
  computeWebAuthnTxDigest,
  ecdsaDerToP1363,
  ecdsaP1363ToDer,
  encodeBase64,
  encodeBase64Url,
  jcsCanonicalize,
  verifySignedPasskeyDeepLink,
} from "../src/v9-webauthn-stepup";
import { verifyImmutableAuditChain } from "../src/w1-audit-log";
import { hmacSha256Hex } from "../src/webhooks-route";
import {
  artifactStub,
  createStudio,
  hire,
  openBrowserSession,
  organizationStub,
  roomStub,
  taskStub,
} from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const CALLBACK_SECRET = "placeholder-n3-webauthn-callback-secret-32";
const AUDIT_KEY = "placeholder-n3-webauthn-audit-chain-key-32";
const REPO = "hello-tako/roomagent";
const HEAD_SHA_1 = "a".repeat(40);
const HEAD_SHA_2 = "e".repeat(40);
const MERGE_COMMIT_SHA = "b".repeat(40);

function withEnv(overrides: Record<string, unknown> = {}): Env {
  const descriptors: PropertyDescriptorMap = {};
  const merged: Record<string, unknown> = {
    WEBHOOK_ENCRYPTION_KEY: CALLBACK_SECRET,
    APPROVAL_CALLBACK_SECRET: CALLBACK_SECRET,
    AUDIT_CHAIN_KEY: AUDIT_KEY,
    V7_GATEWAY_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W2_RISKY_APPROVALS_ENABLED: "1",
    V9_WEBAUTHN_STEPUP_ENABLED: "1",
    ...overrides,
  };
  for (const [k, value] of Object.entries(merged)) {
    descriptors[k] = { value, enumerable: true, configurable: true };
  }
  return Object.create(env, descriptors) as Env;
}

function api(
  e: Env,
  path: string,
  options: {
    token?: string;
    employeeId?: string;
    method?: string;
    json?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const { token, employeeId, method = "GET", json, headers = {} } = options;
  return worker.fetch(
    new Request(`https://api.kumiro.test${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(employeeId ? { "x-employee-id": employeeId } : {}),
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    }),
    e,
    ctx,
  );
}

function extractCookieValue(res: Response, name: string): string {
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  for (const header of setCookies) {
    for (const part of header.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0 && part.slice(0, eq).trim() === name) {
        return part.slice(eq + 1).trim();
      }
    }
  }
  throw new Error(`Cookie ${name} not found`);
}

interface RealPasskeyHardware {
  credentialIdB64Url: string;
  publicKeySpkiB64: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

async function generateRealPasskey(): Promise<RealPasskeyHardware> {
  const keyPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const spkiBuffer = (await crypto.subtle.exportKey("spki", keyPair.publicKey)) as ArrayBuffer;
  const credBytes = new Uint8Array(24);
  crypto.getRandomValues(credBytes);
  return {
    credentialIdB64Url: encodeBase64Url(credBytes),
    publicKeySpkiB64: encodeBase64(new Uint8Array(spkiBuffer)),
    privateKey: keyPair.privateKey,
    publicKey: keyPair.publicKey,
  };
}

async function buildAuthenticatorAssertion(input: {
  privateKey: CryptoKey;
  rpId: string;
  challengeB64Url: string;
  type: "webauthn.create" | "webauthn.get";
  origin?: string;
  flags?: number;
  signCount?: number;
  signatureFormat?: "der" | "p1363";
  crossOrigin?: boolean;
}) {
  const rpIdBytes = new TextEncoder().encode(input.rpId);
  const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", rpIdBytes));
  const authData = new Uint8Array(37);
  authData.set(rpIdHash, 0);
  authData[32] = input.flags ?? 0x05; // UP (0x01) | UV (0x04)
  const view = new DataView(authData.buffer);
  view.setUint32(33, input.signCount ?? 1, false);

  const clientDataObj: Record<string, unknown> = {
    type: input.type,
    challenge: input.challengeB64Url,
    origin: input.origin ?? `https://console.${input.rpId}`,
  };
  if (input.crossOrigin !== undefined) {
    clientDataObj.crossOrigin = input.crossOrigin;
  }
  const clientDataBytes = new TextEncoder().encode(JSON.stringify(clientDataObj));
  const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));

  const signedPayload = new Uint8Array(authData.length + clientDataHash.length);
  signedPayload.set(authData, 0);
  signedPayload.set(clientDataHash, authData.length);

  const p1363Sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, input.privateKey, signedPayload),
  );
  const sigBytes =
    (input.signatureFormat ?? "der") === "der" ? ecdsaP1363ToDer(p1363Sig) : p1363Sig;

  return {
    authenticatorDataB64Url: encodeBase64Url(authData),
    clientDataJsonB64Url: encodeBase64Url(clientDataBytes),
    signatureB64Url: encodeBase64Url(sigBytes),
    rawP1363Signature: p1363Sig,
  };
}

function toPem(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64 = btoa(binary);
  const lines = base64.match(/.{1,64}/g)?.join("\n") ?? base64;
  return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`;
}

async function generatedGitHubPrivateKey(): Promise<string> {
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
  return toPem(
    new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer),
  );
}

async function createMergeArtifactFixture(name: string, headSha = HEAD_SHA_1) {
  const studio = await createStudio(name);
  const workerEmp = await hire(studio.store, studio.org.id, `${name} builder`);
  const employeeRole = await studio.store.getRoleByCode(studio.org.id, "employee");
  const submitterRole = await studio.store.createRole(studio.org.id, {
    code: `gh_sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
    name: "PR Submitter",
  });
  for (const permission of ["artifact.create", "artifact.modify", "artifact.read"]) {
    await studio.store.assignPermission(studio.org.id, submitterRole.id, permission);
  }
  const owner = {
    orgId: studio.org.id,
    actorType: "human" as const,
    actorId: studio.org.createdByUserId,
  };
  await organizationStub(studio.org.id).assignRole({
    ...owner,
    employeeId: workerEmp.id,
    roleId: employeeRole!.id,
  });
  await organizationStub(studio.org.id).assignRole({
    ...owner,
    employeeId: workerEmp.id,
    roleId: submitterRole.id,
  });

  const room = await studio.store.createRoom(studio.org.id, {
    name: `${name} room`,
    departmentId: null,
  });
  await studio.store.addRoomMember(studio.org.id, room.id, workerEmp.id);

  async function seedLinkedPrArtifact(prHeadSha: string, leaseGlob: string, changedFile: string) {
    const task = await taskStub(studio.org.id).execute({
      ...owner,
      idempotencyKey: `n3_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}_create`,
      command: "create",
      taskId: null,
      assigneeId: null,
      title: `${name} task`,
      objective: "Merge PR with hardware-backed WebAuthn passkey step-up.",
      roomId: room.id,
      dependsOn: [],
      completionPolicy: "NONE",
    });
    if (task.decision !== "ALLOW" || !task.taskId) throw new Error("Task create failed");

    const claim = await taskStub(studio.org.id).claim({
      orgId: studio.org.id,
      employeeId: workerEmp.id,
      taskId: task.taskId,
      idempotencyKey: `n3_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}_claim`,
    });
    if (claim.decision !== "ALLOW") throw new Error("Task claim failed");

    for (const cmd of ["ack", "start"] as const) {
      const res = await taskStub(studio.org.id).execute({
        orgId: studio.org.id,
        actorType: "employee",
        actorId: workerEmp.id,
        idempotencyKey: `n3_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}_${cmd}`,
        command: cmd,
        taskId: task.taskId,
        assigneeId: null,
        title: null,
        objective: null,
        roomId: null,
        dependsOn: [],
      });
      if (res.decision !== "ALLOW") throw new Error(`Task ${cmd} failed`);
    }

    const lease = await taskStub(studio.org.id).acquireLease({
      orgId: studio.org.id,
      employeeId: workerEmp.id,
      taskId: task.taskId,
      repo: REPO,
      paths: [leaseGlob],
      idempotencyKey: `n3_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}_lease`,
    });
    if (lease.decision !== "ALLOW") throw new Error("Lease failed");

    const submitted = await taskStub(studio.org.id).execute({
      orgId: studio.org.id,
      actorType: "employee",
      actorId: workerEmp.id,
      idempotencyKey: `n3_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}_submit`,
      command: "submit",
      taskId: task.taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    if (submitted.decision !== "ALLOW") throw new Error("Submit failed");

    const artifact = await artifactStub(studio.org.id).put({
      orgId: studio.org.id,
      actorType: "employee",
      actorId: workerEmp.id,
      idempotencyKey: `n3_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}_art`,
      roomId: room.id,
      taskId: task.taskId,
      artifactId: null,
      mediaType: "application/json",
      filename: "github-pr.json",
      checksum: null,
      bodyBase64: btoa(JSON.stringify({ kind: "github_pr", repo: REPO })),
    });
    if (artifact.decision !== "ALLOW" || !artifact.artifactId) {
      throw new Error("Artifact create failed");
    }

    const prNumber = ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 900_000_000) + 1;
    await env.DB.prepare(
      `INSERT INTO artifact_github_state
         (artifact_id, org_id, repo_full_name, pr_number, head_sha, ci_state, review_state, mergeable,
          lease_check, violation_paths_json, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 'unknown', 1, 'ok', '{"paths":[],"total":0}', ?)`,
    )
      .bind(artifact.artifactId, studio.org.id, REPO, prNumber, prHeadSha, new Date().toISOString())
      .run();

    return {
      artifactId: artifact.artifactId,
      taskId: task.taskId,
      prNumber,
      headSha: prHeadSha,
      changedFile,
    };
  }

  const installationId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  await env.DB.prepare(
    `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
     VALUES (?, ?, 'hello-tako', ?, NULL)`,
  )
    .bind(studio.org.id, installationId, new Date().toISOString())
    .run();
  await env.DB.prepare(
    `INSERT INTO org_repos (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
     VALUES (?, ?, ?, 'main', ?, ?)`,
  )
    .bind(studio.org.id, REPO, installationId, studio.org.createdByUserId, new Date().toISOString())
    .run();

  const firstPr = await seedLinkedPrArtifact(headSha, "src/first/**", "src/first/feature.ts");
  const secondPr = await seedLinkedPrArtifact(HEAD_SHA_2, "src/second/**", "src/second/feature.ts");
  const prHeads = new Map<number, { sha: string; file: string }>([
    [firstPr.prNumber, { sha: firstPr.headSha, file: firstPr.changedFile }],
    [secondPr.prNumber, { sha: secondPr.headSha, file: secondPr.changedFile }],
  ]);

  const issued = await organizationStub(studio.org.id).issueHumanSession({
    ...owner,
    ttlSeconds: 3600,
  });
  if (!issued.token) throw new Error("Missing owner session token");

  const mergeCalls: Array<{ url: string; body: string }> = [];
  const appId = String(10000000 + Math.floor(Math.random() * 89999999));
  const privateKey = await generatedGitHubPrivateKey();
  const ghToken = `ghs_test_${crypto.randomUUID()}`;
  let ciPending = false;

  const fetcher: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith(`/app/installations/${installationId}/access_tokens`)) {
      return Response.json({
        token: ghToken,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    for (const [prNum, prMeta] of prHeads.entries()) {
      if (url.endsWith(`/pulls/${prNum}/merge`) && method === "PUT") {
        mergeCalls.push({ url, body: typeof init?.body === "string" ? init.body : "" });
        return Response.json({ merged: true, sha: MERGE_COMMIT_SHA });
      }
      if (url.includes(`/pulls/${prNum}/files?`)) {
        return Response.json([{ filename: prMeta.file }]);
      }
      if (url.includes(`/pulls/${prNum}`)) {
        return Response.json({
          base: { ref: "main", repo: { full_name: REPO } },
          head: { sha: prMeta.sha, repo: { full_name: REPO, fork: false } },
          changed_files: 1,
          mergeable: true,
          merged: false,
          state: "open",
        });
      }
    }
    if (url.includes(`/branches/main/protection/required_status_checks`)) {
      return new Response("Not Found", { status: 404 });
    }
    if (url.includes(`/check-runs?`)) {
      return Response.json({
        total_count: 1,
        check_runs: [
          ciPending
            ? {
                id: 1,
                name: "ci",
                status: "in_progress",
                conclusion: null,
                started_at: new Date().toISOString(),
              }
            : {
                id: 1,
                name: "ci",
                status: "completed",
                conclusion: "success",
                started_at: new Date().toISOString(),
              },
        ],
      });
    }
    throw new Error(`Unexpected GitHub call: ${method} ${url}`);
  };

  const mergeApp = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
  mergeApp.use("*", async (c, next) => {
    c.set("requestId", "n3_merge_req_01");
    await next();
  });
  registerGitHubMergeRoutes(mergeApp, (ghEnv) => new GitHubClient(ghEnv, fetcher));

  onTestFinished(async () => {
    await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_receipts WHERE org_id = ?`)
      .bind(studio.org.id)
      .run();
    await env.DB.prepare(`DELETE FROM v9_webauthn_challenges WHERE org_id = ?`)
      .bind(studio.org.id)
      .run();
    await env.DB.prepare(`DELETE FROM v9_webauthn_credentials WHERE org_id = ?`)
      .bind(studio.org.id)
      .run();
    await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_policies WHERE org_id = ?`)
      .bind(studio.org.id)
      .run();
    await env.DB.prepare(`DELETE FROM w7_org_abuse_locks WHERE org_id = ?`)
      .bind(studio.org.id)
      .run();
  });

  return {
    studio,
    org: studio.org,
    orgId: studio.org.id,
    roomId: room.id,
    workerEmp,
    ownerToken: issued.token,
    firstPr,
    secondPr,
    mergeCalls,
    mergeApp,
    setCiPending: (pending: boolean) => {
      ciPending = pending;
    },
    githubEnvOverrides: {
      GITHUB_APP_ID: appId,
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: `${crypto.randomUUID()}${crypto.randomUUID()}`,
    },
  };
}

describe("Wave N3-A: FIDO2 / WebAuthn Passkeys & RFC 9470 Hardware-Backed Transaction Step-Up", () => {
  it("computes deterministic RFC 8785 JCS transaction digests and round-trips ASN.1 DER <-> IEEE P1363 ECDSA signatures", async () => {
    const jcs1 = jcsCanonicalize({
      user_id: "usr_1",
      target_id: "art_1",
      org_id: "org_1",
      payload_digest: "deadbeef",
      action_scope: "approve_merge",
    });
    const jcs2 = jcsCanonicalize({
      action_scope: "approve_merge",
      org_id: "org_1",
      payload_digest: "deadbeef",
      target_id: "art_1",
      user_id: "usr_1",
    });
    expect(jcs1).toBe(
      '{"action_scope":"approve_merge","org_id":"org_1","payload_digest":"deadbeef","target_id":"art_1","user_id":"usr_1"}',
    );
    expect(jcs1).toBe(jcs2);
    expect(jcsCanonicalize(-0)).toBe("0");

    const digest = await computeWebAuthnTxDigest({
      action_scope: "approve_merge",
      org_id: "org_1",
      payload_digest: "deadbeef",
      target_id: "art_1",
      user_id: "usr_1",
    });
    expect(digest).toMatch(/^[0-9a-f]{64}$/);

    // High-bit r (0xff...) requiring 33-byte 0x00 DER prefix + leading-zero s (<32-byte DER integer)
    const p1363Edge = new Uint8Array(64);
    p1363Edge[0] = 0xf3;
    p1363Edge[31] = 0x19;
    p1363Edge[32] = 0x00;
    p1363Edge[33] = 0x00;
    p1363Edge[34] = 0x42;
    p1363Edge[63] = 0x77;

    const derEdge = ecdsaP1363ToDer(p1363Edge);
    const parsedBack = ecdsaDerToP1363(derEdge);
    expect(parsedBack).not.toBeNull();
    expect(Array.from(parsedBack!)).toEqual(Array.from(p1363Edge));

    // Reject trailing bytes, negative integer, and all-zero integer
    const withTrailing = new Uint8Array(derEdge.length + 1);
    withTrailing.set(derEdge, 0);
    expect(ecdsaDerToP1363(withTrailing)).toBeNull();
    expect(
      ecdsaDerToP1363(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x00, 0x02, 0x01, 0x01])),
    ).toBeNull();
  });

  it("returns 404 FEATURE_DISABLED when V9_WEBAUTHN_STEPUP_ENABLED=0 and leaves existing merge & risky approvals unchanged", async () => {
    const fx = await createMergeArtifactFixture("N3 Flag Off Org");
    const offEnv = withEnv({
      V9_WEBAUTHN_STEPUP_ENABLED: "0",
      ...fx.githubEnvOverrides,
    });

    // Even if a policy row exists in D1, disabled flag must bypass step-up with 0 friction
    await env.DB.prepare(
      `INSERT INTO v9_webauthn_stepup_policies
         (org_id, require_for_merge, require_for_risky_approval, require_for_critical_spend_cents, rp_id, updated_by, updated_at)
       VALUES (?, 1, 1, 100, 'kumiro.dev', ?, ?)`,
    )
      .bind(fx.orgId, fx.org.createdByUserId, new Date().toISOString())
      .run();

    const webauthnRoutes: Array<[string, string]> = [
      ["POST", `/orgs/${fx.orgId}/security/webauthn/register/options`],
      ["POST", `/orgs/${fx.orgId}/security/webauthn/register/verify`],
      ["GET", `/orgs/${fx.orgId}/security/webauthn/credentials`],
      ["DELETE", `/orgs/${fx.orgId}/security/webauthn/credentials/wcred_${"a".repeat(32)}`],
      ["GET", `/orgs/${fx.orgId}/security/webauthn/policy`],
      ["PUT", `/orgs/${fx.orgId}/security/webauthn/policy`],
      ["POST", `/orgs/${fx.orgId}/security/webauthn/step-up/challenge`],
      ["POST", `/orgs/${fx.orgId}/security/webauthn/step-up/verify`],
    ];

    for (const [method, path] of webauthnRoutes) {
      const res = await api(offEnv, path, {
        method,
        token: fx.ownerToken,
        json: method === "POST" || method === "PUT" ? {} : undefined,
      });
      expect(res.status, `${method} ${path} must return 404 when flag is 0`).toBe(404);
      const errBody = (await res.json()) as { error?: { code?: string } };
      expect(errBody.error?.code).toBe("FEATURE_DISABLED");
    }

    // approve-merge succeeds without passkey receipt when flag is 0
    const mergeRes = await fx.mergeApp.fetch(
      new Request(
        `https://company.local/orgs/${fx.orgId}/artifacts/${fx.firstPr.artifactId}/approve-merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${fx.ownerToken}`,
            "content-type": "application/json",
            "x-idempotency-key": "n3_flag_off_merge_key_01",
          },
          body: JSON.stringify({ head_sha: fx.firstPr.headSha }),
        },
      ),
      offEnv,
    );
    expect(mergeRes.status).toBe(200);
    expect(fx.mergeCalls).toHaveLength(1);

    // risky-approvals decide and Slack callback succeed without passkey receipt when flag is 0
    const createApproval = await api(
      offEnv,
      `/orgs/${fx.orgId}/rooms/${fx.roomId}/risky-approvals`,
      {
        method: "POST",
        token: fx.ownerToken,
        json: { action_kind: "spend", target: "gpu-cluster", estimated_cost_cents: 10_000 },
      },
    );
    expect(createApproval.status).toBe(201);
    const createdId = ((await createApproval.json()) as { approval: { id: string } }).approval.id;

    const decideRes = await api(
      offEnv,
      `/orgs/${fx.orgId}/rooms/${fx.roomId}/risky-approvals/${createdId}/decide`,
      {
        method: "POST",
        token: fx.ownerToken,
        json: { decision: "approved" },
      },
    );
    expect(decideRes.status).toBe(200);
  });

  it("completes real ECDSA P-256 WebAuthn registration, enforces cookie+CSRF, blocks agent & abuse-locked callers, and manages credentials", async () => {
    const { store, org } = await createStudio("N3 Registration & Auth Org");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const orgDo = organizationStub(org.id);
    const ownerToken = (await orgDo.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;

    const empRole = await store.getRoleByCode(org.id, "employee");
    const agent = await hire(store, org.id, "N3 Agent");
    await orgDo.adoptEmployee({ ...owner, employeeId: agent.id });
    await orgDo.assignRole({ ...owner, employeeId: agent.id, roleId: empRole!.id });
    const room = await store.createRoom(org.id, { name: "N3 Auth Room", departmentId: null });
    await roomStub(org.id, room.id).join({ ...owner, roomId: room.id, employeeId: agent.id });
    const agentSession = await openBrowserSession(org, agent.id);

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_receipts WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_challenges WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_credentials WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_policies WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM w7_org_abuse_locks WHERE org_id = ?`).bind(org.id).run();
    });

    const onEnv = withEnv({ ENV: "test" });

    // Employee/agent actor must be rejected with 403 FORBIDDEN
    const agentAttempt = await api(onEnv, `/orgs/${org.id}/security/webauthn/register/options`, {
      method: "POST",
      token: agentSession.token,
      employeeId: agent.id,
      json: {},
    });
    expect(agentAttempt.status).toBe(403);
    expect(((await agentAttempt.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN",
    );

    // Abuse-locked org must be rejected with 403 ORG_ABUSE_LOCKED
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at, unlocked_at)
       VALUES (?, 1, 'abuse test', 'admin', ?, NULL)`,
    )
      .bind(org.id, new Date().toISOString())
      .run();
    const lockedAttempt = await api(onEnv, `/orgs/${org.id}/security/webauthn/register/options`, {
      method: "POST",
      token: ownerToken,
      json: {},
    });
    expect(lockedAttempt.status).toBe(403);
    expect(((await lockedAttempt.json()) as { error: { code: string } }).error.code).toBe(
      "ORG_ABUSE_LOCKED",
    );
    await env.DB.prepare(`DELETE FROM w7_org_abuse_locks WHERE org_id = ?`).bind(org.id).run();

    // Prevent lockout: cannot enable require_for_merge before registering an active credential
    const prematurePolicy = await api(onEnv, `/orgs/${org.id}/security/webauthn/policy`, {
      method: "PUT",
      token: ownerToken,
      json: { require_for_merge: true },
    });
    expect(prematurePolicy.status).toBe(409);
    expect(((await prematurePolicy.json()) as { error: { code: string } }).error.code).toBe(
      "WEBAUTHN_CREDENTIAL_REQUIRED",
    );

    // Establish __Host-kumiro_session cookie + CSRF
    const cookieLogin = await api(onEnv, `/orgs/${org.id}/human-sessions/cookie`, {
      method: "POST",
      token: ownerToken,
    });
    expect(cookieLogin.status).toBe(200);
    const { csrf_token: csrf } = (await cookieLogin.json()) as { csrf_token: string };
    const sessionCookie = extractCookieValue(cookieLogin, "__Host-kumiro_session");
    const cookieHeader = `__Host-kumiro_session=${sessionCookie}; __Host-kumiro_csrf=${csrf}`;

    // Cookie mutation without x-csrf-token must fail with 403 CSRF_INVALID
    const missingCsrf = await api(onEnv, `/orgs/${org.id}/security/webauthn/register/options`, {
      method: "POST",
      headers: { cookie: cookieHeader },
      json: {},
    });
    expect(missingCsrf.status).toBe(403);
    expect(((await missingCsrf.json()) as { error: { code: string } }).error.code).toBe(
      "CSRF_INVALID",
    );

    // 1. Register primary hardware passkey via __Host-kumiro_session cookie + CSRF
    const optRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/register/options`, {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": csrf },
      json: {},
    });
    expect(optRes.status).toBe(200);
    const optJson = (await optRes.json()) as {
      challenge_id: string;
      challenge_b64url: string;
      rp_id: string;
      user_id: string;
      expires_at: string;
      pub_key_cred_params: Array<{ type: string; alg: number }>;
    };
    expect(optJson.rp_id).toBe("kumiro.dev");
    expect(optJson.user_id).toBe(org.createdByUserId);
    expect(optJson.pub_key_cred_params).toEqual([
      { type: "public-key", alg: -7 },
      { type: "public-key", alg: -8 },
    ]);

    const hw1 = await generateRealPasskey();
    const regAssertion1 = await buildAuthenticatorAssertion({
      privateKey: hw1.privateKey,
      rpId: optJson.rp_id,
      challengeB64Url: optJson.challenge_b64url,
      type: "webauthn.create",
      origin: "https://console.kumiro.dev",
      flags: 0x05,
      signCount: 10,
      signatureFormat: "der",
    });

    const verifyRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/register/verify`, {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": csrf },
      json: {
        challenge_id: optJson.challenge_id,
        credential_id_b64url: hw1.credentialIdB64Url,
        public_key_spki_b64: hw1.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: regAssertion1.authenticatorDataB64Url,
        client_data_json_b64url: regAssertion1.clientDataJsonB64Url,
        signature_b64url: regAssertion1.signatureB64Url,
        transports: ["usb", "nfc"],
        label: "YubiKey 5C Bio",
      },
    });
    expect(verifyRes.status).toBe(201);
    const verified1 = (await verifyRes.json()) as {
      credential: {
        id: string;
        credential_id_b64url: string;
        sign_count: number;
        label: string;
        status: string;
        transports: string[];
      };
    };
    expect(verified1.credential).toMatchObject({
      credential_id_b64url: hw1.credentialIdB64Url,
      sign_count: 10,
      label: "YubiKey 5C Bio",
      status: "active",
      transports: ["usb", "nfc"],
    });

    // Replaying the consumed registration challenge fails with 401 WEBAUTHN_CHALLENGE_INVALID
    const replayReg = await api(onEnv, `/orgs/${org.id}/security/webauthn/register/verify`, {
      method: "POST",
      token: ownerToken,
      json: {
        challenge_id: optJson.challenge_id,
        credential_id_b64url: (await generateRealPasskey()).credentialIdB64Url,
        public_key_spki_b64: hw1.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: regAssertion1.authenticatorDataB64Url,
        client_data_json_b64url: regAssertion1.clientDataJsonB64Url,
        signature_b64url: regAssertion1.signatureB64Url,
      },
    });
    expect(replayReg.status).toBe(401);
    expect(((await replayReg.json()) as { error: { code: string } }).error.code).toBe(
      "WEBAUTHN_CHALLENGE_INVALID",
    );

    // 2. Register a second passkey via Bearer hum_ (testing http://localhost origin when rp_id=localhost)
    const setLocalPolicy = await api(onEnv, `/orgs/${org.id}/security/webauthn/policy`, {
      method: "PUT",
      token: ownerToken,
      json: { rp_id: "localhost", require_for_merge: true },
    });
    expect(setLocalPolicy.status).toBe(200);

    const optRes2 = await api(onEnv, `/orgs/${org.id}/security/webauthn/register/options`, {
      method: "POST",
      token: ownerToken,
    });
    expect(optRes2.status).toBe(200);
    const optJson2 = (await optRes2.json()) as {
      challenge_id: string;
      challenge_b64url: string;
      rp_id: string;
      exclude_credentials: Array<{ id: string }>;
    };
    expect(optJson2.rp_id).toBe("localhost");
    expect(optJson2.exclude_credentials.map((c) => c.id)).toContain(hw1.credentialIdB64Url);

    const hw2 = await generateRealPasskey();
    const regAssertion2 = await buildAuthenticatorAssertion({
      privateKey: hw2.privateKey,
      rpId: "localhost",
      challengeB64Url: optJson2.challenge_b64url,
      type: "webauthn.create",
      origin: "http://localhost:5173",
      flags: 0x05,
      signCount: 0,
      signatureFormat: "p1363",
    });

    const verifyRes2 = await api(onEnv, `/orgs/${org.id}/security/webauthn/register/verify`, {
      method: "POST",
      token: ownerToken,
      json: {
        challenge_id: optJson2.challenge_id,
        credential_id_b64url: hw2.credentialIdB64Url,
        public_key_spki_b64: hw2.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: regAssertion2.authenticatorDataB64Url,
        client_data_json_b64url: regAssertion2.clientDataJsonB64Url,
        signature_b64url: regAssertion2.signatureB64Url,
        transports: ["internal"],
        label: "Touch ID Dev Passkey",
      },
    });
    expect(verifyRes2.status).toBe(201);
    const cred2Id = ((await verifyRes2.json()) as { credential: { id: string } }).credential.id;

    // List credentials (both caller scope and ?all=1 admin scope) and revoke second credential
    const listRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/credentials?all=1`, {
      headers: { cookie: cookieHeader },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      credentials: Array<{ id: string; status: string }>;
    };
    expect(listed.credentials).toHaveLength(2);

    const delRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/credentials/${cred2Id}`, {
      method: "DELETE",
      headers: { cookie: cookieHeader, "x-csrf-token": csrf },
    });
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { credential: { status: string } }).credential.status).toBe(
      "revoked",
    );

    // Verify immutable audit log chain recorded registration, policy update, and revocation cleanly
    const chain = await verifyImmutableAuditChain(env.DB, org.id, { auditChainKey: AUDIT_KEY });
    expect(chain.valid).toBe(true);
    expect(chain.count).toBeGreaterThanOrEqual(4);
  });

  it("enforces RFC 9470 transaction-bound step-up on approve-merge (blocks missing receipt, SHA mutation, replay, clone, missing UV, wrong rpIdHash; succeeds with DER & P1363)", async () => {
    const fx = await createMergeArtifactFixture("N3 Merge Step-Up Org");
    const onEnv = withEnv({ ENV: "test", ...fx.githubEnvOverrides });

    // Register real P-256 hardware key with initial signCount = 5
    const regOptRes = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/register/options`, {
      method: "POST",
      token: fx.ownerToken,
    });
    const regOpt = (await regOptRes.json()) as {
      challenge_id: string;
      challenge_b64url: string;
      rp_id: string;
    };
    const passkey = await generateRealPasskey();
    const regAssertion = await buildAuthenticatorAssertion({
      privateKey: passkey.privateKey,
      rpId: regOpt.rp_id,
      challengeB64Url: regOpt.challenge_b64url,
      type: "webauthn.create",
      signCount: 5,
    });
    const regVerify = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/register/verify`, {
      method: "POST",
      token: fx.ownerToken,
      json: {
        challenge_id: regOpt.challenge_id,
        credential_id_b64url: passkey.credentialIdB64Url,
        public_key_spki_b64: passkey.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: regAssertion.authenticatorDataB64Url,
        client_data_json_b64url: regAssertion.clientDataJsonB64Url,
        signature_b64url: regAssertion.signatureB64Url,
      },
    });
    expect(regVerify.status).toBe(201);

    // Enable mandatory WebAuthn step-up for merge
    const policyRes = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/policy`, {
      method: "PUT",
      token: fx.ownerToken,
      json: { require_for_merge: true, rp_id: "kumiro.dev" },
    });
    expect(policyRes.status).toBe(200);

    const postApproveMerge = (opts: {
      artifactId?: string;
      headSha?: string;
      bodyReceipt?: string;
      headerReceipt?: string;
      cookieHeader?: string;
      csrf?: string;
    }) =>
      fx.mergeApp.fetch(
        new Request(
          `https://company.local/orgs/${fx.orgId}/artifacts/${opts.artifactId ?? fx.firstPr.artifactId}/approve-merge`,
          {
            method: "POST",
            headers: {
              ...(opts.cookieHeader
                ? {
                    cookie: opts.cookieHeader,
                    ...(opts.csrf ? { "x-csrf-token": opts.csrf } : {}),
                  }
                : { authorization: `Bearer ${fx.ownerToken}` }),
              "content-type": "application/json",
              "x-idempotency-key": `n3_merge_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
              ...(opts.headerReceipt ? { "x-kumiro-stepup-receipt": opts.headerReceipt } : {}),
            },
            body: JSON.stringify({
              head_sha: opts.headSha ?? fx.firstPr.headSha,
              ...(opts.bodyReceipt !== undefined ? { step_up_receipt: opts.bodyReceipt } : {}),
            }),
          },
        ),
        onEnv,
      );

    // 1. Blocks approve-merge without receipt -> 403 STEP_UP_WEBAUTHN_REQUIRED
    const noReceiptRes = await postApproveMerge({});
    expect(noReceiptRes.status).toBe(403);
    const noReceiptBody = (await noReceiptRes.json()) as {
      error: { code: string };
      step_up: { action_scope: string; target_id: string; tx_digest_sha256: string };
    };
    expect(noReceiptBody.error.code).toBe("STEP_UP_WEBAUTHN_REQUIRED");
    const expectedTxDigest = await computeWebAuthnTxDigest({
      action_scope: "approve_merge",
      org_id: fx.orgId,
      payload_digest: fx.firstPr.headSha.toLowerCase(),
      target_id: fx.firstPr.artifactId,
      user_id: fx.org.createdByUserId,
    });
    expect(noReceiptBody.step_up).toMatchObject({
      action_scope: "approve_merge",
      target_id: fx.firstPr.artifactId,
      tx_digest_sha256: expectedTxDigest,
    });
    expect(fx.mergeCalls).toHaveLength(0);

    // Helper to request a fresh step-up challenge for firstPr
    const issueMergeChallenge = async (
      artifactId = fx.firstPr.artifactId,
      sha = fx.firstPr.headSha,
    ) => {
      const res = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/step-up/challenge`, {
        method: "POST",
        token: fx.ownerToken,
        json: {
          action_scope: "approve_merge",
          target_id: artifactId,
          payload_digest: sha,
        },
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        challenge_id: string;
        challenge_b64url: string;
        rp_id: string;
        tx_digest_sha256: string;
        allow_credentials: Array<{ id: string }>;
      };
    };

    // 2. Blocks missing UV flag -> 401 WEBAUTHN_UV_REQUIRED
    const chNoUv = await issueMergeChallenge();
    expect(chNoUv.tx_digest_sha256).toBe(expectedTxDigest);
    expect(chNoUv.allow_credentials.map((c) => c.id)).toContain(passkey.credentialIdB64Url);
    const noUvAssertion = await buildAuthenticatorAssertion({
      privateKey: passkey.privateKey,
      rpId: chNoUv.rp_id,
      challengeB64Url: chNoUv.challenge_b64url,
      type: "webauthn.get",
      flags: 0x01, // UP=1, UV=0
      signCount: 6,
    });
    const noUvRes = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/step-up/verify`, {
      method: "POST",
      token: fx.ownerToken,
      json: {
        challenge_id: chNoUv.challenge_id,
        credential_id_b64url: passkey.credentialIdB64Url,
        authenticator_data_b64url: noUvAssertion.authenticatorDataB64Url,
        client_data_json_b64url: noUvAssertion.clientDataJsonB64Url,
        signature_b64url: noUvAssertion.signatureB64Url,
      },
    });
    expect(noUvRes.status).toBe(401);
    expect(((await noUvRes.json()) as { error: { code: string } }).error.code).toBe(
      "WEBAUTHN_UV_REQUIRED",
    );

    // Failed assertion validation must not burn the pending challenge; a corrected assertion
    // for the same transaction can still complete the ceremony exactly once.
    const correctedUvAssertion = await buildAuthenticatorAssertion({
      privateKey: passkey.privateKey,
      rpId: chNoUv.rp_id,
      challengeB64Url: chNoUv.challenge_b64url,
      type: "webauthn.get",
      flags: 0x05,
      signCount: 6,
    });
    const correctedUvRes = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/step-up/verify`, {
      method: "POST",
      token: fx.ownerToken,
      json: {
        challenge_id: chNoUv.challenge_id,
        credential_id_b64url: passkey.credentialIdB64Url,
        authenticator_data_b64url: correctedUvAssertion.authenticatorDataB64Url,
        client_data_json_b64url: correctedUvAssertion.clientDataJsonB64Url,
        signature_b64url: correctedUvAssertion.signatureB64Url,
      },
    });
    expect(correctedUvRes.status).toBe(200);

    // 3. Blocks wrong rpIdHash -> 401 WEBAUTHN_RP_ID_MISMATCH
    const chBadRp = await issueMergeChallenge();
    const badRpAssertion = await buildAuthenticatorAssertion({
      privateKey: passkey.privateKey,
      rpId: "phishing.attacker.example",
      challengeB64Url: chBadRp.challenge_b64url,
      type: "webauthn.get",
      origin: "https://console.kumiro.dev",
      flags: 0x05,
      signCount: 6,
    });
    const badRpRes = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/step-up/verify`, {
      method: "POST",
      token: fx.ownerToken,
      json: {
        challenge_id: chBadRp.challenge_id,
        credential_id_b64url: passkey.credentialIdB64Url,
        authenticator_data_b64url: badRpAssertion.authenticatorDataB64Url,
        client_data_json_b64url: badRpAssertion.clientDataJsonB64Url,
        signature_b64url: badRpAssertion.signatureB64Url,
      },
    });
    expect(badRpRes.status).toBe(401);
    expect(((await badRpRes.json()) as { error: { code: string } }).error.code).toBe(
      "WEBAUTHN_RP_ID_MISMATCH",
    );

    // 4. Blocks cloned authenticator (signCount = 5 <= stored 5) -> 401 WEBAUTHN_CLONE_DETECTED
    const chClone = await issueMergeChallenge();
    const cloneAssertion = await buildAuthenticatorAssertion({
      privateKey: passkey.privateKey,
      rpId: chClone.rp_id,
      challengeB64Url: chClone.challenge_b64url,
      type: "webauthn.get",
      flags: 0x05,
      signCount: 6, // regression / non-incremented counter!
    });
    const cloneRes = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/step-up/verify`, {
      method: "POST",
      token: fx.ownerToken,
      json: {
        challenge_id: chClone.challenge_id,
        credential_id_b64url: passkey.credentialIdB64Url,
        authenticator_data_b64url: cloneAssertion.authenticatorDataB64Url,
        client_data_json_b64url: cloneAssertion.clientDataJsonB64Url,
        signature_b64url: cloneAssertion.signatureB64Url,
      },
    });
    expect(cloneRes.status).toBe(401);
    expect(((await cloneRes.json()) as { error: { code: string } }).error.code).toBe(
      "WEBAUTHN_CLONE_DETECTED",
    );

    // 5. Mint valid hardware-signed step_up_receipt (ASN.1 DER ECDSA signature, signCount = 6)
    const chValid = await issueMergeChallenge();
    const validDerAssertion = await buildAuthenticatorAssertion({
      privateKey: passkey.privateKey,
      rpId: chValid.rp_id,
      challengeB64Url: chValid.challenge_b64url,
      type: "webauthn.get",
      flags: 0x05,
      signCount: 7,
      signatureFormat: "der",
    });
    const verifyValidRes = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/step-up/verify`, {
      method: "POST",
      token: fx.ownerToken,
      json: {
        challenge_id: chValid.challenge_id,
        credential_id_b64url: passkey.credentialIdB64Url,
        authenticator_data_b64url: validDerAssertion.authenticatorDataB64Url,
        client_data_json_b64url: validDerAssertion.clientDataJsonB64Url,
        signature_b64url: validDerAssertion.signatureB64Url,
      },
    });
    expect(verifyValidRes.status).toBe(200);
    const issuedReceipt = (await verifyValidRes.json()) as {
      step_up_receipt: string;
      receipt_id: string;
      tx_digest_sha256: string;
    };
    expect(issuedReceipt.step_up_receipt).toMatch(/^wsrt_[0-9a-f]{48}$/);
    expect(issuedReceipt.tx_digest_sha256).toBe(expectedTxDigest);

    // Ensure plaintext receipt token is NEVER stored in D1
    const storedReceipt = await env.DB.prepare(
      `SELECT receipt_token_sha256, status FROM v9_webauthn_stepup_receipts WHERE id = ?`,
    )
      .bind(issuedReceipt.receipt_id)
      .first<{ receipt_token_sha256: string; status: string }>();
    expect(storedReceipt?.status).toBe("issued");
    expect(storedReceipt?.receipt_token_sha256).not.toBe(issuedReceipt.step_up_receipt);
    expect(storedReceipt?.receipt_token_sha256).toMatch(/^[0-9a-f]{64}$/);

    // 6. RFC 9470 Transaction Binding Proof: mutating head_sha after signing fails with 403 STEP_UP_RECEIPT_INVALID!
    const mutatedShaRes = await postApproveMerge({
      headSha: "c".repeat(40),
      bodyReceipt: issuedReceipt.step_up_receipt,
    });
    expect(mutatedShaRes.status).toBe(403);
    expect(((await mutatedShaRes.json()) as { error: { code: string } }).error.code).toBe(
      "STEP_UP_RECEIPT_INVALID",
    );
    expect(fx.mergeCalls).toHaveLength(0);

    // Also mutating target artifactId (trying to use firstPr's receipt on secondPr) fails with 403 STEP_UP_RECEIPT_INVALID!
    const wrongTargetRes = await postApproveMerge({
      artifactId: fx.secondPr.artifactId,
      headSha: fx.firstPr.headSha,
      bodyReceipt: issuedReceipt.step_up_receipt,
    });
    expect(wrongTargetRes.status).toBe(403);
    expect(((await wrongTargetRes.json()) as { error: { code: string } }).error.code).toBe(
      "STEP_UP_RECEIPT_INVALID",
    );
    expect(fx.mergeCalls).toHaveLength(0);

    // 7. Exact bound (artifactId, head_sha) + valid step_up_receipt SUCCEEDS (200)!
    const goodMergeRes = await postApproveMerge({
      headSha: fx.firstPr.headSha,
      bodyReceipt: issuedReceipt.step_up_receipt,
    });
    expect(goodMergeRes.status).toBe(200);
    expect(await goodMergeRes.json()).toMatchObject({
      merged: true,
      task_completed: true,
      head_sha: fx.firstPr.headSha,
    });
    expect(fx.mergeCalls).toHaveLength(1);

    // 8. Replaying the redeemed receipt on a 2nd request is blocked with 403 STEP_UP_RECEIPT_INVALID!
    const replayMergeRes = await postApproveMerge({
      headSha: fx.firstPr.headSha,
      bodyReceipt: issuedReceipt.step_up_receipt,
    });
    expect(replayMergeRes.status).toBe(403);
    expect(((await replayMergeRes.json()) as { error: { code: string } }).error.code).toBe(
      "STEP_UP_RECEIPT_INVALID",
    );
    expect(fx.mergeCalls).toHaveLength(1);

    // 9. Test raw 64-byte IEEE P1363 ECDSA signature + __Host-kumiro_session cookie + x-kumiro-stepup-receipt header on secondPr!
    const cookieLogin = await api(onEnv, `/orgs/${fx.orgId}/human-sessions/cookie`, {
      method: "POST",
      token: fx.ownerToken,
    });
    const { csrf_token: csrf } = (await cookieLogin.json()) as { csrf_token: string };
    const sessionCookie = extractCookieValue(cookieLogin, "__Host-kumiro_session");
    const cookieHeader = `__Host-kumiro_session=${sessionCookie}; __Host-kumiro_csrf=${csrf}`;

    const chSecond = await issueMergeChallenge(fx.secondPr.artifactId, fx.secondPr.headSha);
    const p1363Assertion = await buildAuthenticatorAssertion({
      privateKey: passkey.privateKey,
      rpId: chSecond.rp_id,
      challengeB64Url: chSecond.challenge_b64url,
      type: "webauthn.get",
      flags: 0x05,
      signCount: 8,
      signatureFormat: "p1363", // raw 64-byte r||s
    });
    expect(p1363Assertion.rawP1363Signature).toHaveLength(64);

    const verifyP1363Res = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/step-up/verify`, {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": csrf },
      json: {
        challenge_id: chSecond.challenge_id,
        credential_id_b64url: passkey.credentialIdB64Url,
        authenticator_data_b64url: p1363Assertion.authenticatorDataB64Url,
        client_data_json_b64url: p1363Assertion.clientDataJsonB64Url,
        signature_b64url: p1363Assertion.signatureB64Url,
      },
    });
    expect(verifyP1363Res.status).toBe(200);
    const p1363Receipt = ((await verifyP1363Res.json()) as { step_up_receipt: string })
      .step_up_receipt;

    const cookieMergeRes = await postApproveMerge({
      artifactId: fx.secondPr.artifactId,
      headSha: fx.secondPr.headSha,
      headerReceipt: p1363Receipt,
      cookieHeader,
      csrf,
    });
    expect(cookieMergeRes.status).toBe(200);
    expect(fx.mergeCalls).toHaveLength(2);
  });

  it("enforces WebAuthn step-up on risky-approvals decide AND returns 202 + HMAC-signed passkey_deeplink_url on Slack/Telegram callbacks", async () => {
    const { store, org } = await createStudio("N3 Risky Approval Step-Up Org");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const orgDo = organizationStub(org.id);
    const ownerToken = (await orgDo.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;
    const room = await store.createRoom(org.id, { name: "N3 Ops Room", departmentId: null });

    const empRole = await store.getRoleByCode(org.id, "employee");
    const agent = await hire(store, org.id, "N3 Ops Agent");
    await orgDo.adoptEmployee({ ...owner, employeeId: agent.id });
    await orgDo.assignRole({ ...owner, employeeId: agent.id, roleId: empRole!.id });
    await roomStub(org.id, room.id).join({ ...owner, roomId: room.id, employeeId: agent.id });
    const agentSession = await openBrowserSession(org, agent.id);

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM risky_action_approvals WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_receipts WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_challenges WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_credentials WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_policies WHERE org_id = ?`)
        .bind(org.id)
        .run();
    });

    const onEnv = withEnv();

    // Register real ECDSA P-256 passkey for owner
    const regOpt = (await (
      await api(onEnv, `/orgs/${org.id}/security/webauthn/register/options`, {
        method: "POST",
        token: ownerToken,
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };

    const passkey = await generateRealPasskey();
    const regAss = await buildAuthenticatorAssertion({
      privateKey: passkey.privateKey,
      rpId: regOpt.rp_id,
      challengeB64Url: regOpt.challenge_b64url,
      type: "webauthn.create",
      signCount: 1,
    });
    const regRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/register/verify`, {
      method: "POST",
      token: ownerToken,
      json: {
        challenge_id: regOpt.challenge_id,
        credential_id_b64url: passkey.credentialIdB64Url,
        public_key_spki_b64: passkey.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: regAss.authenticatorDataB64Url,
        client_data_json_b64url: regAss.clientDataJsonB64Url,
        signature_b64url: regAss.signatureB64Url,
      },
    });
    expect(regRes.status).toBe(201);

    // 1. Spend-threshold policy (require_for_risky_approval: false, require_for_critical_spend_cents: 5000):
    //    Low spend (200 cents) approves directly; critical spend (8000 cents) requires passkey!
    const spendPolicyRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/policy`, {
      method: "PUT",
      token: ownerToken,
      json: {
        require_for_risky_approval: false,
        require_for_critical_spend_cents: 5000,
      },
    });
    expect(spendPolicyRes.status).toBe(200);

    const lowSpendCreate = await api(onEnv, `/orgs/${org.id}/rooms/${room.id}/risky-approvals`, {
      method: "POST",
      token: agentSession.token,
      employeeId: agent.id,
      json: { action_kind: "spend", target: "search-api", estimated_cost_cents: 200 },
    });
    const lowSpendId = ((await lowSpendCreate.json()) as { approval: { id: string } }).approval.id;
    const lowSpendDecide = await api(
      onEnv,
      `/orgs/${org.id}/rooms/${room.id}/risky-approvals/${lowSpendId}/decide`,
      {
        method: "POST",
        token: ownerToken,
        json: { decision: "approved" },
      },
    );
    expect(lowSpendDecide.status).toBe(200);

    // 2. Now enable require_for_risky_approval: true so ALL risky approvals require passkey
    const strictPolicyRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/policy`, {
      method: "PUT",
      token: ownerToken,
      json: {
        require_for_risky_approval: true,
        require_for_critical_spend_cents: 5000,
      },
    });
    expect(strictPolicyRes.status).toBe(200);

    const riskyCreateRes = await api(onEnv, `/orgs/${org.id}/rooms/${room.id}/risky-approvals`, {
      method: "POST",
      token: agentSession.token,
      employeeId: agent.id,
      json: {
        action_kind: "delete",
        target: "prod-analytics-snapshot",
        estimated_cost_cents: 7500,
        payload: { bucket: "analytics-archive", confirm: true },
        channel: "slack",
      },
    });
    expect(riskyCreateRes.status).toBe(201);
    const approvalId = ((await riskyCreateRes.json()) as { approval: { id: string } }).approval.id;

    const storedApproval = await env.DB.prepare(
      `SELECT action_kind, target, payload_json, status FROM risky_action_approvals WHERE id = ?`,
    )
      .bind(approvalId)
      .first<{ action_kind: string; target: string; payload_json: string; status: string }>();
    expect(storedApproval?.status).toBe("pending");

    const expectedPayloadDigest = await computeRiskyApprovalPayloadDigest(
      storedApproval!.action_kind,
      storedApproval!.target,
      storedApproval!.payload_json,
      "approved",
    );
    const expectedTxDigest = await computeWebAuthnTxDigest({
      action_scope: "risky_approval",
      org_id: org.id,
      payload_digest: expectedPayloadDigest,
      target_id: approvalId,
      user_id: org.createdByUserId,
    });

    // 3. Direct /decide without receipt -> 403 STEP_UP_WEBAUTHN_REQUIRED with challenge hint
    const decideBlocked = await api(
      onEnv,
      `/orgs/${org.id}/rooms/${room.id}/risky-approvals/${approvalId}/decide`,
      {
        method: "POST",
        token: ownerToken,
        json: { decision: "approved", decision_note: "Trying without hardware key" },
      },
    );
    expect(decideBlocked.status).toBe(403);
    const decideBlockedJson = (await decideBlocked.json()) as {
      error: { code: string };
      step_up: {
        action_scope: string;
        target_id: string;
        payload_digest: string;
        tx_digest_sha256: string;
      };
    };
    expect(decideBlockedJson.error.code).toBe("STEP_UP_WEBAUTHN_REQUIRED");
    expect(decideBlockedJson.step_up).toEqual({
      action_scope: "risky_approval",
      target_id: approvalId,
      payload_digest: expectedPayloadDigest,
      tx_digest_sha256: expectedTxDigest,
    });

    // 4. Signed Slack callback without step_up_receipt -> 202 STEP_UP_WEBAUTHN_REQUIRED + HMAC passkey_deeplink_url!
    const sendSignedCallback = async (
      channel: "slack" | "telegram",
      payload: Record<string, unknown>,
    ) => {
      const rawBody = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await hmacSha256Hex(CALLBACK_SECRET, `${ts}.${rawBody}`);
      return worker.fetch(
        new Request(`https://api.kumiro.test/v1/approvals/callbacks/${channel}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-kumiro-callback-timestamp": ts,
            "x-kumiro-callback-signature": `sha256=${sig}`,
          },
          body: rawBody,
        }),
        onEnv,
        ctx,
      );
    };

    const slackCbRes = await sendSignedCallback("slack", {
      org_id: org.id,
      approval_id: approvalId,
      decider_user_id: org.createdByUserId,
      decision: "approved",
      decision_note: "Clicked Approve in Slack",
    });
    expect(slackCbRes.status).toBe(202);
    const slackCbJson = (await slackCbRes.json()) as {
      ok: boolean;
      step_up_required: boolean;
      code: string;
      approval_id: string;
      tx_digest_sha256: string;
      passkey_deeplink_url: string;
    };
    expect(slackCbJson).toMatchObject({
      ok: false,
      step_up_required: true,
      code: "STEP_UP_WEBAUTHN_REQUIRED",
      approval_id: approvalId,
      tx_digest_sha256: expectedTxDigest,
    });
    expect(
      slackCbJson.passkey_deeplink_url.startsWith(
        `https://console.kumiro.dev/app/runtime?tab=cost&approval_id=${approvalId}`,
      ),
    ).toBe(true);

    // Cryptographically verify HMAC signature on passkey_deeplink_url
    const deepLinkValid = await verifySignedPasskeyDeepLink(
      CALLBACK_SECRET,
      slackCbJson.passkey_deeplink_url,
      {
        orgId: org.id,
        roomId: room.id,
        approvalId,
        deciderUserId: org.createdByUserId,
      },
    );
    expect(deepLinkValid).toBe(true);
    const tamperedDeepLinkValid = await verifySignedPasskeyDeepLink(
      CALLBACK_SECRET,
      `${slackCbJson.passkey_deeplink_url.slice(0, -4)}dead`,
      {
        orgId: org.id,
        roomId: room.id,
        approvalId,
        deciderUserId: org.createdByUserId,
      },
    );
    expect(tamperedDeepLinkValid).toBe(false);

    // Confirm risky_action_approvals row is STILL pending in D1!
    const stillPending = await env.DB.prepare(
      `SELECT status, decided_by FROM risky_action_approvals WHERE id = ?`,
    )
      .bind(approvalId)
      .first<{ status: string; decided_by: string | null }>();
    expect(stillPending).toEqual({ status: "pending", decided_by: null });

    // Telegram callback with forged/invalid step_up_receipt -> 403 STEP_UP_RECEIPT_INVALID & remains pending
    const badTelegramCb = await sendSignedCallback("telegram", {
      org_id: org.id,
      approval_id: approvalId,
      decider_user_id: org.createdByUserId,
      decision: "approved",
      step_up_receipt: `wsrt_${"f".repeat(48)}`,
    });
    expect(badTelegramCb.status).toBe(403);
    expect(((await badTelegramCb.json()) as { error: { code: string } }).error.code).toBe(
      "STEP_UP_RECEIPT_INVALID",
    );

    // 5. Complete hardware WebAuthn ceremony in Console and approve via /decide!
    const chRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/step-up/challenge`, {
      method: "POST",
      token: ownerToken,
      json: {
        action_scope: "risky_approval",
        target_id: approvalId,
        payload_digest: expectedPayloadDigest,
      },
    });
    expect(chRes.status).toBe(200);
    const chJson = (await chRes.json()) as {
      challenge_id: string;
      challenge_b64url: string;
      rp_id: string;
      tx_digest_sha256: string;
    };
    expect(chJson.tx_digest_sha256).toBe(expectedTxDigest);

    const stepUpAss = await buildAuthenticatorAssertion({
      privateKey: passkey.privateKey,
      rpId: chJson.rp_id,
      challengeB64Url: chJson.challenge_b64url,
      type: "webauthn.get",
      signCount: 2,
      signatureFormat: "der",
    });

    const stepUpVerifyRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/step-up/verify`, {
      method: "POST",
      token: ownerToken,
      json: {
        challenge_id: chJson.challenge_id,
        credential_id_b64url: passkey.credentialIdB64Url,
        authenticator_data_b64url: stepUpAss.authenticatorDataB64Url,
        client_data_json_b64url: stepUpAss.clientDataJsonB64Url,
        signature_b64url: stepUpAss.signatureB64Url,
      },
    });
    expect(stepUpVerifyRes.status).toBe(200);
    const { step_up_receipt: receipt } = (await stepUpVerifyRes.json()) as {
      step_up_receipt: string;
    };

    const finalDecideRes = await api(
      onEnv,
      `/orgs/${org.id}/rooms/${room.id}/risky-approvals/${approvalId}/decide`,
      {
        method: "POST",
        token: ownerToken,
        json: {
          decision: "approved",
          decision_note: "Verified with YubiKey Passkey",
          step_up_receipt: receipt,
        },
      },
    );
    expect(finalDecideRes.status).toBe(200);
    const finalDecideJson = (await finalDecideRes.json()) as {
      approval: { id: string; status: string; decided_by: string };
    };
    expect(finalDecideJson.approval).toMatchObject({
      id: approvalId,
      status: "approved",
      decided_by: org.createdByUserId,
    });
  });

  it("verifies Ed25519 (alg = -8) SPKI passkeys, blocks cross-origin/phishing origins and expired receipts, and completes Slack callback with valid receipt", async () => {
    const { store, org } = await createStudio("N3 Ed25519 & Origin Guard Org");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const orgDo = organizationStub(org.id);
    const ownerToken = (await orgDo.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;
    const room = await store.createRoom(org.id, { name: "N3 Ed25519 Room", departmentId: null });

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM risky_action_approvals WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_receipts WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_challenges WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_credentials WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_policies WHERE org_id = ?`)
        .bind(org.id)
        .run();
    });

    const onEnv = withEnv();

    const edPair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const edSpkiB64 = encodeBase64(
      new Uint8Array((await crypto.subtle.exportKey("spki", edPair.publicKey)) as ArrayBuffer),
    );
    const edCredBytes = new Uint8Array(24);
    crypto.getRandomValues(edCredBytes);
    const edCredId = encodeBase64Url(edCredBytes);

    const buildEdAssertion = async (opts: {
      rpId: string;
      challengeB64Url: string;
      type: "webauthn.create" | "webauthn.get";
      origin: string;
      signCount: number;
      crossOrigin?: boolean;
    }) => {
      const rpHash = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(opts.rpId)),
      );
      const authData = new Uint8Array(37);
      authData.set(rpHash, 0);
      authData[32] = 0x05;
      new DataView(authData.buffer).setUint32(33, opts.signCount, false);
      const clientObj: Record<string, unknown> = {
        type: opts.type,
        challenge: opts.challengeB64Url,
        origin: opts.origin,
      };
      if (opts.crossOrigin !== undefined) clientObj.crossOrigin = opts.crossOrigin;
      const clientBytes = new TextEncoder().encode(JSON.stringify(clientObj));
      const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientBytes));
      const signed = new Uint8Array(authData.length + clientHash.length);
      signed.set(authData, 0);
      signed.set(clientHash, authData.length);
      const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", edPair.privateKey, signed));
      return {
        authenticator_data_b64url: encodeBase64Url(authData),
        client_data_json_b64url: encodeBase64Url(clientBytes),
        signature_b64url: encodeBase64Url(sig),
      };
    };

    // Phishing lookalike origin (https://evil-kumiro.dev) must fail registration with 401 WEBAUTHN_ORIGIN_MISMATCH
    const phishOpt = (await (
      await api(onEnv, `/orgs/${org.id}/security/webauthn/register/options`, {
        method: "POST",
        token: ownerToken,
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const phishAss = await buildEdAssertion({
      rpId: phishOpt.rp_id,
      challengeB64Url: phishOpt.challenge_b64url,
      type: "webauthn.create",
      origin: "https://evil-kumiro.dev",
      signCount: 1,
    });
    const phishRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/register/verify`, {
      method: "POST",
      token: ownerToken,
      json: {
        challenge_id: phishOpt.challenge_id,
        credential_id_b64url: edCredId,
        public_key_spki_b64: edSpkiB64,
        alg: -8,
        ...phishAss,
      },
    });
    expect(phishRes.status).toBe(401);
    expect(((await phishRes.json()) as { error: { code: string } }).error.code).toBe(
      "WEBAUTHN_ORIGIN_MISMATCH",
    );

    // Register real Ed25519 (alg = -8) passkey on https://console.kumiro.dev
    const regOpt = (await (
      await api(onEnv, `/orgs/${org.id}/security/webauthn/register/options`, {
        method: "POST",
        token: ownerToken,
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const regAss = await buildEdAssertion({
      rpId: regOpt.rp_id,
      challengeB64Url: regOpt.challenge_b64url,
      type: "webauthn.create",
      origin: "https://console.kumiro.dev",
      signCount: 1,
    });
    const regRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/register/verify`, {
      method: "POST",
      token: ownerToken,
      json: {
        challenge_id: regOpt.challenge_id,
        credential_id_b64url: edCredId,
        public_key_spki_b64: edSpkiB64,
        alg: -8,
        ...regAss,
        label: "Ed25519 Security Key",
      },
    });
    expect(regRes.status).toBe(201);

    await api(onEnv, `/orgs/${org.id}/security/webauthn/policy`, {
      method: "PUT",
      token: ownerToken,
      json: { require_for_risky_approval: true },
    });

    const createRisky = await api(onEnv, `/orgs/${org.id}/rooms/${room.id}/risky-approvals`, {
      method: "POST",
      token: ownerToken,
      json: { action_kind: "external_send", target: "slack:#secops", estimated_cost_cents: 0 },
    });
    const approvalId = ((await createRisky.json()) as { approval: { id: string } }).approval.id;
    const row = await env.DB.prepare(
      `SELECT action_kind, target, payload_json FROM risky_action_approvals WHERE id = ?`,
    )
      .bind(approvalId)
      .first<{ action_kind: string; target: string; payload_json: string }>();
    const payloadDigest = await computeRiskyApprovalPayloadDigest(
      row!.action_kind,
      row!.target,
      row!.payload_json,
      "approved",
    );

    // Cross-origin iframe assertion (crossOrigin: true) is rejected with 401 WEBAUTHN_ORIGIN_MISMATCH
    const chCross = (await (
      await api(onEnv, `/orgs/${org.id}/security/webauthn/step-up/challenge`, {
        method: "POST",
        token: ownerToken,
        json: {
          action_scope: "risky_approval",
          target_id: approvalId,
          payload_digest: payloadDigest,
        },
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const crossAss = await buildEdAssertion({
      rpId: chCross.rp_id,
      challengeB64Url: chCross.challenge_b64url,
      type: "webauthn.get",
      origin: "https://console.kumiro.dev",
      signCount: 2,
      crossOrigin: true,
    });
    const crossRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/step-up/verify`, {
      method: "POST",
      token: ownerToken,
      json: {
        challenge_id: chCross.challenge_id,
        credential_id_b64url: edCredId,
        ...crossAss,
      },
    });
    expect(crossRes.status).toBe(401);
    expect(((await crossRes.json()) as { error: { code: string } }).error.code).toBe(
      "WEBAUTHN_ORIGIN_MISMATCH",
    );

    // Mint expired receipt -> rejected with 403 STEP_UP_RECEIPT_INVALID
    const chExp = (await (
      await api(onEnv, `/orgs/${org.id}/security/webauthn/step-up/challenge`, {
        method: "POST",
        token: ownerToken,
        json: {
          action_scope: "risky_approval",
          target_id: approvalId,
          payload_digest: payloadDigest,
        },
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const expAss = await buildEdAssertion({
      rpId: chExp.rp_id,
      challengeB64Url: chExp.challenge_b64url,
      type: "webauthn.get",
      origin: "https://console.kumiro.dev",
      signCount: 2,
    });
    const expVerify = await api(onEnv, `/orgs/${org.id}/security/webauthn/step-up/verify`, {
      method: "POST",
      token: ownerToken,
      json: {
        challenge_id: chExp.challenge_id,
        credential_id_b64url: edCredId,
        ...expAss,
      },
    });
    expect(expVerify.status).toBe(200);
    const expReceipt = (await expVerify.json()) as { step_up_receipt: string; receipt_id: string };
    await env.DB.prepare(`UPDATE v9_webauthn_stepup_receipts SET expires_at = ? WHERE id = ?`)
      .bind("2020-01-01T00:00:00.000Z", expReceipt.receipt_id)
      .run();

    const expiredDecide = await api(
      onEnv,
      `/orgs/${org.id}/rooms/${room.id}/risky-approvals/${approvalId}/decide`,
      {
        method: "POST",
        token: ownerToken,
        json: { decision: "approved", step_up_receipt: expReceipt.step_up_receipt },
      },
    );
    expect(expiredDecide.status).toBe(403);
    expect(((await expiredDecide.json()) as { error: { code: string } }).error.code).toBe(
      "STEP_UP_RECEIPT_INVALID",
    );

    // Mint fresh Ed25519 receipt (signCount = 3) and redeem directly via signed Slack callback!
    const chValid = (await (
      await api(onEnv, `/orgs/${org.id}/security/webauthn/step-up/challenge`, {
        method: "POST",
        token: ownerToken,
        json: {
          action_scope: "risky_approval",
          target_id: approvalId,
          payload_digest: payloadDigest,
        },
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const validAss = await buildEdAssertion({
      rpId: chValid.rp_id,
      challengeB64Url: chValid.challenge_b64url,
      type: "webauthn.get",
      origin: "https://console.kumiro.dev",
      signCount: 3,
    });
    const validVerify = await api(onEnv, `/orgs/${org.id}/security/webauthn/step-up/verify`, {
      method: "POST",
      token: ownerToken,
      json: {
        challenge_id: chValid.challenge_id,
        credential_id_b64url: edCredId,
        ...validAss,
      },
    });
    expect(validVerify.status).toBe(200);
    const freshReceipt = ((await validVerify.json()) as { step_up_receipt: string })
      .step_up_receipt;

    const cbBody = JSON.stringify({
      org_id: org.id,
      approval_id: approvalId,
      decider_user_id: org.createdByUserId,
      decision: "approved",
      step_up_receipt: freshReceipt,
    });
    const cbTs = String(Math.floor(Date.now() / 1000));
    const cbSig = await hmacSha256Hex(CALLBACK_SECRET, `${cbTs}.${cbBody}`);
    const slackApproveRes = await worker.fetch(
      new Request("https://api.kumiro.test/v1/approvals/callbacks/slack", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-kumiro-callback-timestamp": cbTs,
          "x-kumiro-callback-signature": `sha256=${cbSig}`,
        },
        body: cbBody,
      }),
      onEnv,
      ctx,
    );
    expect(slackApproveRes.status).toBe(200);
    expect(
      ((await slackApproveRes.json()) as { ok: boolean; approval: { status: string } }).approval
        .status,
    ).toBe("approved");
  });

  it("rejects unsigned register/verify (400), allows cross-org same credential_id_b64url, reactivates revoked credential for same user, and enforces strict rp_id & unconfigured policy consistency", async () => {
    const studioA = await createStudio("N3 Fix-A Org A");
    const studioB = await createStudio("N3 Fix-A Org B");
    const orgA = studioA.org;
    const orgB = studioB.org;
    const ownerA = { orgId: orgA.id, actorType: "human" as const, actorId: orgA.createdByUserId };
    const ownerB = { orgId: orgB.id, actorType: "human" as const, actorId: orgB.createdByUserId };
    const tokenA = (
      await organizationStub(orgA.id).issueHumanSession({ ...ownerA, ttlSeconds: 3600 })
    ).token!;
    const tokenB = (
      await organizationStub(orgB.id).issueHumanSession({ ...ownerB, ttlSeconds: 3600 })
    ).token!;

    const secondHuman = await studioA.store.createHumanUser({ displayName: "Org A Second Member" });
    await organizationStub(orgA.id).upsertHumanMember({
      ...ownerA,
      targetUserId: secondHuman.id,
      role: "member",
    });
    const secondTokenA = (
      await organizationStub(orgA.id).issueHumanSession({
        ...ownerA,
        actorId: secondHuman.id,
        ttlSeconds: 3600,
      })
    ).token!;

    onTestFinished(async () => {
      for (const id of [orgA.id, orgB.id]) {
        await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_receipts WHERE org_id = ?`)
          .bind(id)
          .run();
        await env.DB.prepare(`DELETE FROM v9_webauthn_challenges WHERE org_id = ?`).bind(id).run();
        await env.DB.prepare(`DELETE FROM v9_webauthn_credentials WHERE org_id = ?`).bind(id).run();
        await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_policies WHERE org_id = ?`)
          .bind(id)
          .run();
      }
    });

    const onEnv = withEnv();

    // 1. Unconfigured GET /policy matches runtime enforcement (configured: false, require_for_critical_spend_cents: 0)
    const unconfiguredRes = await api(onEnv, `/orgs/${orgA.id}/security/webauthn/policy`, {
      token: tokenA,
    });
    expect(unconfiguredRes.status).toBe(200);
    expect(await unconfiguredRes.json()).toMatchObject({
      policy: {
        org_id: orgA.id,
        configured: false,
        require_for_merge: false,
        require_for_risky_approval: false,
        require_for_critical_spend_cents: 0,
      },
    });

    // Lockout guard blocks enabling require_for_critical_spend_cents > 0 without an active passkey
    const spendLockoutRes = await api(onEnv, `/orgs/${orgA.id}/security/webauthn/policy`, {
      method: "PUT",
      token: tokenA,
      json: { require_for_critical_spend_cents: 5000 },
    });
    expect(spendLockoutRes.status).toBe(409);
    expect(((await spendLockoutRes.json()) as { error: { code: string } }).error.code).toBe(
      "WEBAUTHN_CREDENTIAL_REQUIRED",
    );

    // 2. Unsigned register/verify MUST be rejected with 400 WEBAUTHN_PROOF_OF_POSSESSION_REQUIRED
    const optUnsigned = (await (
      await api(onEnv, `/orgs/${orgA.id}/security/webauthn/register/options`, {
        method: "POST",
        token: tokenA,
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const sharedKey = await generateRealPasskey();
    const unsignedAss = await buildAuthenticatorAssertion({
      privateKey: sharedKey.privateKey,
      rpId: optUnsigned.rp_id,
      challengeB64Url: optUnsigned.challenge_b64url,
      type: "webauthn.create",
      signCount: 1,
    });
    const unsignedVerify = await api(onEnv, `/orgs/${orgA.id}/security/webauthn/register/verify`, {
      method: "POST",
      token: tokenA,
      json: {
        challenge_id: optUnsigned.challenge_id,
        credential_id_b64url: sharedKey.credentialIdB64Url,
        public_key_spki_b64: sharedKey.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: unsignedAss.authenticatorDataB64Url,
        client_data_json_b64url: unsignedAss.clientDataJsonB64Url,
        // signature_b64url intentionally omitted!
      },
    });
    expect(unsignedVerify.status).toBe(400);
    expect(((await unsignedVerify.json()) as { error: { code: string } }).error.code).toBe(
      "WEBAUTHN_PROOF_OF_POSSESSION_REQUIRED",
    );

    // 3. Register sharedKey in Org A with valid proof-of-possession signature
    const regA1 = await api(onEnv, `/orgs/${orgA.id}/security/webauthn/register/verify`, {
      method: "POST",
      token: tokenA,
      json: {
        challenge_id: optUnsigned.challenge_id,
        credential_id_b64url: sharedKey.credentialIdB64Url,
        public_key_spki_b64: sharedKey.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: unsignedAss.authenticatorDataB64Url,
        client_data_json_b64url: unsignedAss.clientDataJsonB64Url,
        signature_b64url: unsignedAss.signatureB64Url,
        label: "Org A Hardware Key",
      },
    });
    expect(regA1.status).toBe(201);
    const credRowIdA = ((await regA1.json()) as { credential: { id: string } }).credential.id;

    // 4. Register the EXACT SAME credential_id_b64url in Org B -> succeeds (201) with zero cross-tenant leak!
    const optB = (await (
      await api(onEnv, `/orgs/${orgB.id}/security/webauthn/register/options`, {
        method: "POST",
        token: tokenB,
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const assB = await buildAuthenticatorAssertion({
      privateKey: sharedKey.privateKey,
      rpId: optB.rp_id,
      challengeB64Url: optB.challenge_b64url,
      type: "webauthn.create",
      signCount: 2,
    });
    const regB = await api(onEnv, `/orgs/${orgB.id}/security/webauthn/register/verify`, {
      method: "POST",
      token: tokenB,
      json: {
        challenge_id: optB.challenge_id,
        credential_id_b64url: sharedKey.credentialIdB64Url,
        public_key_spki_b64: sharedKey.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: assB.authenticatorDataB64Url,
        client_data_json_b64url: assB.clientDataJsonB64Url,
        signature_b64url: assB.signatureB64Url,
        label: "Org B Hardware Key",
      },
    });
    expect(regB.status).toBe(201);

    // Duplicate while active in Org A -> 409 CREDENTIAL_ALREADY_REGISTERED
    const optDupA = (await (
      await api(onEnv, `/orgs/${orgA.id}/security/webauthn/register/options`, {
        method: "POST",
        token: tokenA,
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const assDupA = await buildAuthenticatorAssertion({
      privateKey: sharedKey.privateKey,
      rpId: optDupA.rp_id,
      challengeB64Url: optDupA.challenge_b64url,
      type: "webauthn.create",
      signCount: 3,
    });
    const dupResA = await api(onEnv, `/orgs/${orgA.id}/security/webauthn/register/verify`, {
      method: "POST",
      token: tokenA,
      json: {
        challenge_id: optDupA.challenge_id,
        credential_id_b64url: sharedKey.credentialIdB64Url,
        public_key_spki_b64: sharedKey.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: assDupA.authenticatorDataB64Url,
        client_data_json_b64url: assDupA.clientDataJsonB64Url,
        signature_b64url: assDupA.signatureB64Url,
      },
    });
    expect(dupResA.status).toBe(409);
    expect(((await dupResA.json()) as { error: { code: string } }).error.code).toBe(
      "CREDENTIAL_ALREADY_REGISTERED",
    );

    // 5. Revoke in Org A -> another user in Org A gets 409, while SAME user re-registering reactivates (201)!
    const revokeRes = await api(
      onEnv,
      `/orgs/${orgA.id}/security/webauthn/credentials/${credRowIdA}`,
      {
        method: "DELETE",
        token: tokenA,
      },
    );
    expect(revokeRes.status).toBe(200);

    const optOtherUser = (await (
      await api(onEnv, `/orgs/${orgA.id}/security/webauthn/register/options`, {
        method: "POST",
        token: secondTokenA,
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const assOtherUser = await buildAuthenticatorAssertion({
      privateKey: sharedKey.privateKey,
      rpId: optOtherUser.rp_id,
      challengeB64Url: optOtherUser.challenge_b64url,
      type: "webauthn.create",
      signCount: 4,
    });
    const takeoverRes = await api(onEnv, `/orgs/${orgA.id}/security/webauthn/register/verify`, {
      method: "POST",
      token: secondTokenA,
      json: {
        challenge_id: optOtherUser.challenge_id,
        credential_id_b64url: sharedKey.credentialIdB64Url,
        public_key_spki_b64: sharedKey.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: assOtherUser.authenticatorDataB64Url,
        client_data_json_b64url: assOtherUser.clientDataJsonB64Url,
        signature_b64url: assOtherUser.signatureB64Url,
      },
    });
    expect(takeoverRes.status).toBe(409);

    const optReactivate = (await (
      await api(onEnv, `/orgs/${orgA.id}/security/webauthn/register/options`, {
        method: "POST",
        token: tokenA,
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const assReactivate = await buildAuthenticatorAssertion({
      privateKey: sharedKey.privateKey,
      rpId: optReactivate.rp_id,
      challengeB64Url: optReactivate.challenge_b64url,
      type: "webauthn.create",
      signCount: 12,
    });
    const reactivateRes = await api(onEnv, `/orgs/${orgA.id}/security/webauthn/register/verify`, {
      method: "POST",
      token: tokenA,
      json: {
        challenge_id: optReactivate.challenge_id,
        credential_id_b64url: sharedKey.credentialIdB64Url,
        public_key_spki_b64: sharedKey.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: assReactivate.authenticatorDataB64Url,
        client_data_json_b64url: assReactivate.clientDataJsonB64Url,
        signature_b64url: assReactivate.signatureB64Url,
        label: "Reactivated Org A Key",
      },
    });
    expect(reactivateRes.status).toBe(201);
    expect(await reactivateRes.json()).toMatchObject({
      credential: {
        id: credRowIdA,
        status: "active",
        revoked_at: null,
        sign_count: 12,
        label: "Reactivated Org A Key",
      },
    });

    // step-up/verify also accepts the wcred_... row id
    const chById = (await (
      await api(onEnv, `/orgs/${orgA.id}/security/webauthn/step-up/challenge`, {
        method: "POST",
        token: tokenA,
        json: { action_scope: "approve_merge", target_id: "art_test", payload_digest: HEAD_SHA_1 },
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const assById = await buildAuthenticatorAssertion({
      privateKey: sharedKey.privateKey,
      rpId: chById.rp_id,
      challengeB64Url: chById.challenge_b64url,
      type: "webauthn.get",
      signCount: 13,
    });
    const verifyById = await api(onEnv, `/orgs/${orgA.id}/security/webauthn/step-up/verify`, {
      method: "POST",
      token: tokenA,
      json: {
        challenge_id: chById.challenge_id,
        credential_id: credRowIdA,
        authenticator_data_b64url: assById.authenticatorDataB64Url,
        client_data_json_b64url: assById.clientDataJsonB64Url,
        signature_b64url: assById.signatureB64Url,
      },
    });
    expect(verifyById.status).toBe(200);

    // 6. Strict rp_id validation rejects IP literals ("127.0.0.1"), arbitrary domains ("evil.com"), single-label hosts, and prod "localhost" with 400 INVALID_RP_ID
    for (const badRpId of ["127.0.0.1", "evil.com", "evil-kumiro.dev", "intranet", "co.uk"]) {
      const badRpRes = await api(onEnv, `/orgs/${orgA.id}/security/webauthn/policy`, {
        method: "PUT",
        token: tokenA,
        json: { rp_id: badRpId },
      });
      expect(badRpRes.status, `rp_id=${badRpId} must return 400`).toBe(400);
      expect(((await badRpRes.json()) as { error: { code: string } }).error.code).toBe(
        "INVALID_RP_ID",
      );
    }

    const prodLocalhostRes = await api(
      withEnv({
        ENV: "prod-kumiro",
        OAUTH_ENABLED: "1",
        ACCESS_TEAM_DOMAIN: "",
        ACCESS_AUD: "",
      }),
      `/orgs/${orgA.id}/security/webauthn/policy`,
      {
        method: "PUT",
        token: tokenA,
        json: { rp_id: "localhost" },
      },
    );
    expect(prodLocalhostRes.status).toBe(400);
    expect(((await prodLocalhostRes.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_RP_ID",
    );

    const subdomainRpRes = await api(onEnv, `/orgs/${orgA.id}/security/webauthn/policy`, {
      method: "PUT",
      token: tokenA,
      json: { rp_id: "console.kumiro.dev", require_for_merge: true },
    });
    expect(subdomainRpRes.status).toBe(200);
    expect(await subdomainRpRes.json()).toMatchObject({
      policy: {
        configured: true,
        rp_id: "console.kumiro.dev",
        effective_rp_id: "console.kumiro.dev",
      },
    });
  });

  it("does not burn single-use step_up_receipt on transient CI_PENDING or APPROVAL_REQUIRED, blocks employee direct merge when V7_GATEWAY_ENABLED=0, and gates V7 room_approvals merge decisions", async () => {
    const fx = await createMergeArtifactFixture("N3 Fix-A Merge Bypass & Receipt Burn Org");
    const onEnv = withEnv(fx.githubEnvOverrides);
    const owner = {
      orgId: fx.orgId,
      actorType: "human" as const,
      actorId: fx.org.createdByUserId,
    };

    // Hire a separate employee approver with artifact.approve permission
    const approverEmp = await hire(fx.studio.store, fx.orgId, "N3 Merge Bot Approver");
    const empRole = await fx.studio.store.getRoleByCode(fx.orgId, "employee");
    const mergeBotRole = await fx.studio.store.createRole(fx.orgId, {
      code: `gh_mrg_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
      name: "GitHub Merge Approver Bot",
    });
    await fx.studio.store.assignPermission(fx.orgId, mergeBotRole.id, "artifact.approve");
    await organizationStub(fx.orgId).adoptEmployee({ ...owner, employeeId: approverEmp.id });
    await organizationStub(fx.orgId).adoptRole({ ...owner, roleId: mergeBotRole.id });
    await organizationStub(fx.orgId).assignRole({
      ...owner,
      employeeId: approverEmp.id,
      roleId: empRole!.id,
    });
    await organizationStub(fx.orgId).assignRole({
      ...owner,
      employeeId: approverEmp.id,
      roleId: mergeBotRole.id,
    });
    await fx.studio.store.addRoomMember(fx.orgId, fx.roomId, approverEmp.id);
    const approverEmpSession = await openBrowserSession(fx.org, approverEmp.id, [
      "artifact.approve",
    ]);

    // Register real passkey for owner and enable require_for_merge = true
    const regOpt = (await (
      await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/register/options`, {
        method: "POST",
        token: fx.ownerToken,
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const ownerKey = await generateRealPasskey();
    const regAss = await buildAuthenticatorAssertion({
      privateKey: ownerKey.privateKey,
      rpId: regOpt.rp_id,
      challengeB64Url: regOpt.challenge_b64url,
      type: "webauthn.create",
      signCount: 1,
    });
    const regRes = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/register/verify`, {
      method: "POST",
      token: fx.ownerToken,
      json: {
        challenge_id: regOpt.challenge_id,
        credential_id_b64url: ownerKey.credentialIdB64Url,
        public_key_spki_b64: ownerKey.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: regAss.authenticatorDataB64Url,
        client_data_json_b64url: regAss.clientDataJsonB64Url,
        signature_b64url: regAss.signatureB64Url,
      },
    });
    expect(regRes.status).toBe(201);

    const polRes = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/policy`, {
      method: "PUT",
      token: fx.ownerToken,
      json: { require_for_merge: true },
    });
    expect(polRes.status).toBe(200);

    let nextSignCount = 2;
    const mintOwnerMergeReceipt = async (artifactId: string, headSha: string) => {
      const ch = (await (
        await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/step-up/challenge`, {
          method: "POST",
          token: fx.ownerToken,
          json: { action_scope: "approve_merge", target_id: artifactId, payload_digest: headSha },
        })
      ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
      const ass = await buildAuthenticatorAssertion({
        privateKey: ownerKey.privateKey,
        rpId: ch.rp_id,
        challengeB64Url: ch.challenge_b64url,
        type: "webauthn.get",
        signCount: nextSignCount++,
      });
      const ver = await api(onEnv, `/orgs/${fx.orgId}/security/webauthn/step-up/verify`, {
        method: "POST",
        token: fx.ownerToken,
        json: {
          challenge_id: ch.challenge_id,
          credential_id_b64url: ownerKey.credentialIdB64Url,
          authenticator_data_b64url: ass.authenticatorDataB64Url,
          client_data_json_b64url: ass.clientDataJsonB64Url,
          signature_b64url: ass.signatureB64Url,
        },
      });
      expect(ver.status).toBe(200);
      return (await ver.json()) as { step_up_receipt: string; receipt_id: string };
    };

    // 1. Oversized streaming body without Content-Length (> 2048 bytes) rejected cleanly with 400 INVALID_INPUT
    const oversizedPayload = JSON.stringify({
      head_sha: fx.firstPr.headSha,
      step_up_receipt: "x".repeat(3000),
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(oversizedPayload));
        controller.close();
      },
    });
    const oversizedRes = await fx.mergeApp.fetch(
      new Request(
        `https://company.local/orgs/${fx.orgId}/artifacts/${fx.firstPr.artifactId}/approve-merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${fx.ownerToken}`,
            "content-type": "application/json",
            "x-idempotency-key": "n3_oversized_body_key_01",
          },
          body: stream,
          duplex: "half",
        } as RequestInit,
      ),
      onEnv,
    );
    expect(oversizedRes.status).toBe(400);

    // 2. Transient CI_PENDING must NOT burn the single-use step_up_receipt!
    const firstPrReceipt = await mintOwnerMergeReceipt(fx.firstPr.artifactId, fx.firstPr.headSha);
    fx.setCiPending(true);

    const pendingCiRes = await fx.mergeApp.fetch(
      new Request(
        `https://company.local/orgs/${fx.orgId}/artifacts/${fx.firstPr.artifactId}/approve-merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${fx.ownerToken}`,
            "content-type": "application/json",
            "x-idempotency-key": "n3_ci_pending_merge_01",
          },
          body: JSON.stringify({
            head_sha: fx.firstPr.headSha,
            step_up_receipt: firstPrReceipt.step_up_receipt,
          }),
        },
      ),
      onEnv,
    );
    expect(pendingCiRes.status).toBe(409);
    expect(await pendingCiRes.json()).toMatchObject({
      error: { code: "MERGE_BLOCKED", reasons: ["CI_PENDING"] },
    });

    const receiptAfterPendingCi = await env.DB.prepare(
      `SELECT status FROM v9_webauthn_stepup_receipts WHERE id = ?`,
    )
      .bind(firstPrReceipt.receipt_id)
      .first<{ status: string }>();
    expect(receiptAfterPendingCi?.status).toBe("issued");

    // Once CI turns green, retrying with the EXACT SAME single-use receipt succeeds!
    fx.setCiPending(false);
    const retryAfterCiPassRes = await fx.mergeApp.fetch(
      new Request(
        `https://company.local/orgs/${fx.orgId}/artifacts/${fx.firstPr.artifactId}/approve-merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${fx.ownerToken}`,
            "content-type": "application/json",
            "x-idempotency-key": "n3_ci_passed_merge_02",
          },
          body: JSON.stringify({
            head_sha: fx.firstPr.headSha,
            step_up_receipt: firstPrReceipt.step_up_receipt,
          }),
        },
      ),
      onEnv,
    );
    expect(retryAfterCiPassRes.status).toBe(200);
    expect(fx.mergeCalls).toHaveLength(1);
    const receiptAfterSuccess = await env.DB.prepare(
      `SELECT status FROM v9_webauthn_stepup_receipts WHERE id = ?`,
    )
      .bind(firstPrReceipt.receipt_id)
      .first<{ status: string }>();
    expect(receiptAfterSuccess?.status).toBe("redeemed");

    // 3. Employee direct merge blocked (403 STEP_UP_WEBAUTHN_REQUIRED) when V7_GATEWAY_ENABLED="0" and require_for_merge = 1
    const v6OnlyEnv = withEnv({
      ...fx.githubEnvOverrides,
      V7_GATEWAY_ENABLED: "0",
    });
    const empDirectBlocked = await fx.mergeApp.fetch(
      new Request(
        `https://company.local/orgs/${fx.orgId}/artifacts/${fx.secondPr.artifactId}/approve-merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${approverEmpSession.token}`,
            "x-employee-id": approverEmp.id,
            "content-type": "application/json",
            "x-idempotency-key": "n3_emp_v6_direct_blocked",
          },
          body: JSON.stringify({ head_sha: fx.secondPr.headSha }),
        },
      ),
      v6OnlyEnv,
    );
    expect(empDirectBlocked.status).toBe(403);
    expect(((await empDirectBlocked.json()) as { error: { code: string } }).error.code).toBe(
      "STEP_UP_WEBAUTHN_REQUIRED",
    );
    expect(fx.mergeCalls).toHaveLength(1);

    // 4. First-stage APPROVAL_REQUIRED in a V7 managed room also preserves a human's single-use receipt!
    const delegateHuman = await fx.studio.store.createHumanUser({ displayName: "Room Approver" });
    await organizationStub(fx.orgId).upsertHumanMember({
      ...owner,
      targetUserId: delegateHuman.id,
      role: "member",
    });
    const addApproverRoleRes = await api(
      onEnv,
      `/orgs/${fx.orgId}/rooms/${fx.roomId}/ops/roles/${delegateHuman.id}`,
      {
        method: "PUT",
        token: fx.ownerToken,
        json: { role: "approver" },
      },
    );
    expect(addApproverRoleRes.status).toBe(200);

    const secondPrReceipt = await mintOwnerMergeReceipt(
      fx.secondPr.artifactId,
      fx.secondPr.headSha,
    );
    const humanFirstStage = await fx.mergeApp.fetch(
      new Request(
        `https://company.local/orgs/${fx.orgId}/artifacts/${fx.secondPr.artifactId}/approve-merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${fx.ownerToken}`,
            "content-type": "application/json",
            "x-idempotency-key": "n3_human_stage1_approval_req",
          },
          body: JSON.stringify({
            head_sha: fx.secondPr.headSha,
            step_up_receipt: secondPrReceipt.step_up_receipt,
          }),
        },
      ),
      onEnv,
    );
    expect(humanFirstStage.status).toBe(409);
    expect(await humanFirstStage.json()).toMatchObject({
      error: { code: "MERGE_BLOCKED", reasons: ["APPROVAL_REQUIRED"] },
    });
    const receiptAfterApprovalRequired = await env.DB.prepare(
      `SELECT status FROM v9_webauthn_stepup_receipts WHERE id = ?`,
    )
      .bind(secondPrReceipt.receipt_id)
      .first<{ status: string }>();
    expect(receiptAfterApprovalRequired?.status).toBe("issued");

    // 5. V7 employee merge creates room_approvals row, and POST .../ops/approvals/:id/decision enforces WebAuthn step_up_receipt!
    const empStage1 = await fx.mergeApp.fetch(
      new Request(
        `https://company.local/orgs/${fx.orgId}/artifacts/${fx.secondPr.artifactId}/approve-merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${approverEmpSession.token}`,
            "x-employee-id": approverEmp.id,
            "content-type": "application/json",
            "x-idempotency-key": "n3_emp_v7_stage1",
          },
          body: JSON.stringify({ head_sha: fx.secondPr.headSha }),
        },
      ),
      onEnv,
    );
    expect(empStage1.status).toBe(409);
    expect(await empStage1.json()).toMatchObject({
      error: { code: "MERGE_BLOCKED", reasons: ["APPROVAL_REQUIRED"] },
    });

    const listApprovalsRes = await api(
      onEnv,
      `/orgs/${fx.orgId}/rooms/${fx.roomId}/ops/approvals`,
      { token: fx.ownerToken },
    );
    expect(listApprovalsRes.status).toBe(200);
    const listedApprovals = (
      (await listApprovalsRes.json()) as {
        approvals: Array<{ id: string; actor_id: string; action: string; status: string }>;
      }
    ).approvals;
    const empMergeApproval = listedApprovals.find(
      (a) => a.actor_id === approverEmp.id && a.action === "merge" && a.status === "pending",
    );
    expect(empMergeApproval).toBeDefined();

    // Owner deciding ops/approvals/:id/decision without step_up_receipt -> 403 STEP_UP_WEBAUTHN_REQUIRED!
    const decisionWithoutReceipt = await api(
      onEnv,
      `/orgs/${fx.orgId}/rooms/${fx.roomId}/ops/approvals/${empMergeApproval!.id}/decision`,
      {
        method: "POST",
        token: fx.ownerToken,
        json: { decision: "approve" },
      },
    );
    expect(decisionWithoutReceipt.status).toBe(403);
    const decisionDeniedBody = (await decisionWithoutReceipt.json()) as {
      error: { code: string };
      step_up: {
        action_scope: string;
        target_id: string;
        payload_digest: string;
        tx_digest_sha256: string;
      };
    };
    expect(decisionDeniedBody.error.code).toBe("STEP_UP_WEBAUTHN_REQUIRED");
    expect(decisionDeniedBody.step_up).toMatchObject({
      action_scope: "approve_merge",
      target_id: fx.secondPr.artifactId,
      payload_digest: fx.secondPr.headSha.toLowerCase(),
    });

    // Owner approves ops/approvals/:id/decision using the unburned secondPrReceipt -> 200!
    const decisionWithReceipt = await api(
      onEnv,
      `/orgs/${fx.orgId}/rooms/${fx.roomId}/ops/approvals/${empMergeApproval!.id}/decision`,
      {
        method: "POST",
        token: fx.ownerToken,
        json: {
          decision: "approve",
          step_up_receipt: secondPrReceipt.step_up_receipt,
        },
      },
    );
    expect(decisionWithReceipt.status).toBe(200);
    expect(await decisionWithReceipt.json()).toEqual({
      id: empMergeApproval!.id,
      status: "approved",
    });

    // Now employee retries approve-merge -> consumes WebAuthn-verified room_approvals grant and merges!
    const empStage2 = await fx.mergeApp.fetch(
      new Request(
        `https://company.local/orgs/${fx.orgId}/artifacts/${fx.secondPr.artifactId}/approve-merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${approverEmpSession.token}`,
            "x-employee-id": approverEmp.id,
            "content-type": "application/json",
            "x-idempotency-key": "n3_emp_v7_stage2",
          },
          body: JSON.stringify({ head_sha: fx.secondPr.headSha }),
        },
      ),
      onEnv,
    );
    expect(empStage2.status).toBe(200);
    expect(fx.mergeCalls).toHaveLength(2);
  });

  it("enforces WebAuthn step-up on risky-approvals with action_kind='merge' when require_for_merge=1 even if require_for_risky_approval=0", async () => {
    const { store, org } = await createStudio("N3 Fix-A Risky Merge Policy Org");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const orgDo = organizationStub(org.id);
    const ownerToken = (await orgDo.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;
    const room = await store.createRoom(org.id, {
      name: "N3 Risky Merge Room",
      departmentId: null,
    });

    const empRole = await store.getRoleByCode(org.id, "employee");
    const agent = await hire(store, org.id, "N3 Merge Requester Agent");
    await orgDo.adoptEmployee({ ...owner, employeeId: agent.id });
    await orgDo.assignRole({ ...owner, employeeId: agent.id, roleId: empRole!.id });
    await roomStub(org.id, room.id).join({ ...owner, roomId: room.id, employeeId: agent.id });
    const agentSession = await openBrowserSession(org, agent.id);

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM risky_action_approvals WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_receipts WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_challenges WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_credentials WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v9_webauthn_stepup_policies WHERE org_id = ?`)
        .bind(org.id)
        .run();
    });

    const onEnv = withEnv();

    // Register passkey & configure require_for_merge: true, require_for_risky_approval: false, require_for_critical_spend_cents: 0
    const regOpt = (await (
      await api(onEnv, `/orgs/${org.id}/security/webauthn/register/options`, {
        method: "POST",
        token: ownerToken,
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const passkey = await generateRealPasskey();
    const regAss = await buildAuthenticatorAssertion({
      privateKey: passkey.privateKey,
      rpId: regOpt.rp_id,
      challengeB64Url: regOpt.challenge_b64url,
      type: "webauthn.create",
      signCount: 1,
    });
    const regRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/register/verify`, {
      method: "POST",
      token: ownerToken,
      json: {
        challenge_id: regOpt.challenge_id,
        credential_id_b64url: passkey.credentialIdB64Url,
        public_key_spki_b64: passkey.publicKeySpkiB64,
        alg: -7,
        authenticator_data_b64url: regAss.authenticatorDataB64Url,
        client_data_json_b64url: regAss.clientDataJsonB64Url,
        signature_b64url: regAss.signatureB64Url,
      },
    });
    expect(regRes.status).toBe(201);

    const polRes = await api(onEnv, `/orgs/${org.id}/security/webauthn/policy`, {
      method: "PUT",
      token: ownerToken,
      json: {
        require_for_merge: true,
        require_for_risky_approval: false,
        require_for_critical_spend_cents: 0,
      },
    });
    expect(polRes.status).toBe(200);

    // Non-merge risky approval approves without step-up
    const extCreate = await api(onEnv, `/orgs/${org.id}/rooms/${room.id}/risky-approvals`, {
      method: "POST",
      token: agentSession.token,
      employeeId: agent.id,
      json: { action_kind: "external_send", target: "slack:#general", estimated_cost_cents: 0 },
    });
    const extId = ((await extCreate.json()) as { approval: { id: string } }).approval.id;
    const extDecide = await api(
      onEnv,
      `/orgs/${org.id}/rooms/${room.id}/risky-approvals/${extId}/decide`,
      {
        method: "POST",
        token: ownerToken,
        json: { decision: "approved" },
      },
    );
    expect(extDecide.status).toBe(200);

    // Merge risky approval MUST require WebAuthn step-up because require_for_merge = 1!
    const mergeRiskyCreate = await api(onEnv, `/orgs/${org.id}/rooms/${room.id}/risky-approvals`, {
      method: "POST",
      token: agentSession.token,
      employeeId: agent.id,
      json: {
        action_kind: "merge",
        target: "hello-tako/roomagent#42",
        payload: { head_sha: HEAD_SHA_1 },
        estimated_cost_cents: 0,
      },
    });
    expect(mergeRiskyCreate.status).toBe(201);
    const mergeApprovalId = ((await mergeRiskyCreate.json()) as { approval: { id: string } })
      .approval.id;

    const blockedDecide = await api(
      onEnv,
      `/orgs/${org.id}/rooms/${room.id}/risky-approvals/${mergeApprovalId}/decide`,
      {
        method: "POST",
        token: ownerToken,
        json: { decision: "approved" },
      },
    );
    expect(blockedDecide.status).toBe(403);
    const blockedJson = (await blockedDecide.json()) as {
      error: { code: string };
      step_up: { payload_digest: string; tx_digest_sha256: string };
    };
    expect(blockedJson.error.code).toBe("STEP_UP_WEBAUTHN_REQUIRED");

    const ch = (await (
      await api(onEnv, `/orgs/${org.id}/security/webauthn/step-up/challenge`, {
        method: "POST",
        token: ownerToken,
        json: {
          action_scope: "risky_approval",
          target_id: mergeApprovalId,
          payload_digest: blockedJson.step_up.payload_digest,
        },
      })
    ).json()) as { challenge_id: string; challenge_b64url: string; rp_id: string };
    const ass = await buildAuthenticatorAssertion({
      privateKey: passkey.privateKey,
      rpId: ch.rp_id,
      challengeB64Url: ch.challenge_b64url,
      type: "webauthn.get",
      signCount: 2,
    });
    const ver = await api(onEnv, `/orgs/${org.id}/security/webauthn/step-up/verify`, {
      method: "POST",
      token: ownerToken,
      json: {
        challenge_id: ch.challenge_id,
        credential_id_b64url: passkey.credentialIdB64Url,
        authenticator_data_b64url: ass.authenticatorDataB64Url,
        client_data_json_b64url: ass.clientDataJsonB64Url,
        signature_b64url: ass.signatureB64Url,
      },
    });
    expect(ver.status).toBe(200);
    const { step_up_receipt: receipt } = (await ver.json()) as { step_up_receipt: string };

    const approvedDecide = await api(
      onEnv,
      `/orgs/${org.id}/rooms/${room.id}/risky-approvals/${mergeApprovalId}/decide`,
      {
        method: "POST",
        token: ownerToken,
        json: { decision: "approved", step_up_receipt: receipt },
      },
    );
    expect(approvedDecide.status).toBe(200);
    expect(
      ((await approvedDecide.json()) as { approval: { status: string } }).approval.status,
    ).toBe("approved");
  });
});
