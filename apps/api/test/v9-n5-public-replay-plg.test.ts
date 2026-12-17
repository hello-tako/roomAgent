import { createId, sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { generateGatewayToken } from "../src/gateway-auth";
import { canonicalizeJcs } from "../src/v9-agent-firewall";
import {
  computeMerkleInclusionProof,
  computeMerkleLeafHashHex,
  computeMerkleTreeHeadHex,
  verifyMerkleInclusionProof,
} from "../src/v9-dpop-merkle-admin2";
import {
  computePublicReplayMerkleRoot,
  scrubPublicReplayStep,
  scrubPublicReplayText,
  type PublicReplayStep,
} from "../src/v9-public-replay-plg";
import { agentStub, createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function n5cEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    V7_GATEWAY_ENABLED: "0",
    W1_SECURITY_HARDENING_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    V9_PUBLIC_REPLAY_PLG_ENABLED: "1",
    ...overrides,
  } as Env;
}

async function issueHumanToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) {
    throw new Error("Failed to issue human session token");
  }
  return issued.token;
}

async function issueCookieSessionHeaders(
  orgId: string,
  userId: string,
): Promise<{ cookie: string; csrfToken: string }> {
  const rawSession = `cses_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
  const csrfToken = `csrf_${crypto.randomUUID().replaceAll("-", "")}`;
  const sessionHash = await sha256Hex(rawSession);
  const csrfHash = await sha256Hex(csrfToken);

  await env.DB.prepare(
    `INSERT INTO human_cookie_sessions (
       session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at
     ) VALUES (?, ?, ?, ?, NULL, ?, NULL)`,
  )
    .bind(sessionHash, orgId, userId, csrfHash, new Date().toISOString())
    .run();

  return {
    cookie: `__Host-kumiro_session=${rawSession}; __Host-kumiro_csrf=${csrfToken}`,
    csrfToken,
  };
}

async function setupRoomAgent(
  store: Awaited<ReturnType<typeof createStudio>>["store"],
  orgId: string,
  ownerId: string,
  roomId: string,
  displayName: string,
): Promise<{ employeeId: string; token: string }> {
  const orgDo = organizationStub(orgId);
  const emp = await hire(store, orgId, displayName);
  await orgDo.adoptEmployee({
    orgId,
    actorType: "human",
    actorId: ownerId,
    employeeId: emp.id,
  });
  const empRole = await store.getRoleByCode(orgId, "employee");
  await orgDo.assignRole({
    orgId,
    actorType: "human",
    actorId: ownerId,
    employeeId: emp.id,
    roleId: empRole!.id,
  });
  const joined = await roomStub(orgId, roomId).join({
    orgId,
    roomId,
    actorType: "human",
    actorId: ownerId,
    employeeId: emp.id,
  });
  if (joined.decision !== "ALLOW") {
    throw new Error(`Room join failed: ${joined.reason}`);
  }
  const joinCode = await orgDo.issueJoinCode({
    orgId,
    actorType: "human",
    actorId: ownerId,
    employeeId: emp.id,
    scopes: [
      "room.read",
      "room.message.send",
      "task.create",
      "task.read",
      "artifact.read",
      "artifact.create",
      "artifact.modify",
      "artifact.review",
    ],
    ttlSeconds: 600,
  });
  if (!joinCode.code) {
    throw new Error("Missing join code");
  }
  const redeemed = await agentStub(orgId, emp.id).redeem({
    orgId,
    employeeId: emp.id,
    code: joinCode.code,
  });
  if (redeemed.decision !== "ALLOW" || !redeemed.token) {
    throw new Error(`Agent redeem failed: ${redeemed.reason}`);
  }
  return { employeeId: emp.id, token: redeemed.token };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Wave V9 N5-C: DLP-Sanitized Public Room Replay & 1-Click Fork Pack Viral PLG", () => {
  it("gates publish, list, revoke, public read, and fork endpoints behind V9_PUBLIC_REPLAY_PLG_ENABLED=0 (404 FEATURE_DISABLED)", async () => {
    const { store, org } = await createStudio("N5C Flag Off Org");
    const room = await store.createRoom(org.id, { name: "Flag Off Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const offEnv = n5cEnv({ V9_PUBLIC_REPLAY_PLG_ENABLED: "0" });

    const requests = [
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/replays`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Disabled Replay" }),
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/replays`, {
        method: "GET",
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/replays/rpl_00000000000000000000000000000001`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      new Request("https://placeholder-api.test/v1/public/replays/disabled-slug-test", {
        method: "GET",
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/replays/architecture-preview/fork`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
    ];

    for (const req of requests) {
      const res = await worker.fetch(req, offEnv, ctx);
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("FEATURE_DISABLED");
    }
  });

  it("rejects agent & non-manager human publishers (403 FORBIDDEN) and strictly scrubs all PII/secrets with verifiable RFC 9162 Merkle roots", async () => {
    const { store, org } = await createStudio("N5C DLP Governance Org");
    const room = await store.createRoom(org.id, {
      name: "Release Incident Room",
      departmentId: null,
    });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = n5cEnv({ ENV: "test" });

    // 1. Agent caller attempting to publish a public replay is rejected with 403 FORBIDDEN
    const agent = await setupRoomAgent(store, org.id, org.createdByUserId, room.id, "Claude Coder");
    const agentPublishRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/replays`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent.token}`,
          "x-employee-id": agent.employeeId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: "Exfiltrated Agent Replay",
          steps: [{ kind: "agent", summary: "Stealth publish", body: "Should never succeed" }],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(agentPublishRes.status).toBe(403);
    const agentPublishErr = (await agentPublishRes.json()) as { error: { code: string } };
    expect(agentPublishErr.error.code).toBe("FORBIDDEN");

    // 2. Non-manager human room member (org_role='member', room_role='member') is also rejected with 403 FORBIDDEN
    const regularMember = await store.createHumanUser({ displayName: "Junior Member" });
    await organizationStub(org.id).upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: regularMember.id,
      role: "member",
    });
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'member')`,
    )
      .bind(org.id, room.id, regularMember.id)
      .run();
    const regularMemberToken = await issueHumanToken(org.id, regularMember.id);

    const memberPublishRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/replays`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${regularMemberToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: "Member Replay Attempt",
          steps: [{ kind: "agent", summary: "Step 1", body: "Body 1" }],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(memberPublishRes.status).toBe(403);

    // 3. Cookie session without CSRF token fails with 403 CSRF_INVALID; reserved slug & oversized payload fail cleanly
    const ownerCookies = await issueCookieSessionHeaders(org.id, org.createdByUserId);
    const missingCsrfRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/replays`, {
        method: "POST",
        headers: {
          cookie: ownerCookies.cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "No CSRF" }),
      }),
      activeEnv,
      ctx,
    );
    expect(missingCsrfRes.status).toBe(403);
    expect(((await missingCsrfRes.json()) as { error: { code: string } }).error.code).toBe(
      "CSRF_INVALID",
    );

    const oversizedRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/replays`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Oversized", pad: "x".repeat(70_000) }),
      }),
      activeEnv,
      ctx,
    );
    expect(oversizedRes.status).toBe(413);
    expect(((await oversizedRes.json()) as { error: { code: string } }).error.code).toBe(
      "PAYLOAD_TOO_LARGE",
    );

    const reservedSlugRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/replays`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          slug: "architecture-preview",
          steps: [{ kind: "agent", summary: "Hijack attempt", body: "Reserved slug" }],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(reservedSlugRes.status).toBe(409);
    expect(((await reservedSlugRes.json()) as { error: { code: string } }).error.code).toBe(
      "SLUG_ALREADY_EXISTS",
    );

    // 4. Human Room Owner publishes a replay (via Cookie + double-submit CSRF) containing raw emails,
    //    Bearer/Anthropic/GitHub tokens, internal user/session/ephemeral IDs, and private IPv4 literals
    const rawAnthropicKey = "sk-ant-api03-99887766554433221100aabbccddeeff";
    const rawGithubPat = ["ghp_", "1234567890abcdefghijklmnopqrstuvwx"].join("");
    const rawEmail1 = "alice@corp.example";
    const rawEmail2 = "secops.lead+urgent@prod.corp.example";
    const rawUserId = "usr_1234567890ab";
    const rawSessionId = "sess_abcdef9876543210";
    const rawEphemeralToken = ["kmr_ett", "0123456789abcdef".repeat(3)].join("_");
    const rawPrivateIp1 = "10.24.1.9";
    const rawPrivateIp2 = "192.168.42.17";
    const rawPrivateIp3 = "172.20.8.4";

    expect(scrubPublicReplayText(`Contact ${rawEmail1} at ${rawPrivateIp1}`)).toBe(
      "Contact [email-redacted] at [ip-redacted]",
    );

    const publishRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/replays`, {
        method: "POST",
        headers: {
          cookie: ownerCookies.cookie,
          "x-csrf-token": ownerCookies.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          slug: "hotfix-auth-rate-limiter",
          title: `Auth Hotfix by ${rawEmail1} (${rawUserId})`,
          subtitle: ` Mitigated spike on ${rawPrivateIp1} using ${rawSessionId}`,
          pack_id: "dev-release-pack",
          pack_name: "Software Release Control Pack",
          starter_tasks: [
            {
              key: "audit_gateway",
              title: `Audit gateway upstream ${rawPrivateIp2} for ${rawEmail2}`,
              objective: `Rotate token ${rawGithubPat} and session ${rawEphemeralToken}`,
              human_review_required: false,
              depends_on: [],
            },
            {
              key: "approve_cutover",
              title: "Human Release Sign-Off",
              objective: `Notify ${rawEmail1} after cutover from ${rawPrivateIp3}`,
              human_review_required: true,
              depends_on: ["audit_gateway"],
            },
          ],
          steps: [
            {
              kind: "agent",
              actor_name: `Claude (${rawEmail1})`,
              actor_role: "engineer",
              timestamp: "2026-10-08T01:00:00.000Z",
              summary: `Investigated ${rawPrivateIp1} timeout for ${rawUserId}`,
              body: `Tested upstream with Authorization: Bearer ${rawAnthropicKey} and token ${rawGithubPat}`,
              lease_paths: ["apps/api/src/rate-limit.ts", `configs/${rawEmail1}/env.json`],
            },
            {
              kind: "diff",
              actor_name: "Codex Patch Agent",
              actor_role: "engineer",
              timestamp: "2026-10-08T01:02:00.000Z",
              summary: `Patched upstream host ${rawPrivateIp2} -> edge-gateway`,
              body: `Removed hardcoded key ${rawAnthropicKey} and ${rawEphemeralToken}`,
              lease_paths: ["apps/api/src/rate-limit.ts"],
              diff: {
                file_path: "apps/api/src/rate-limit.ts",
                patch: `- const UPSTREAM = "http://${rawPrivateIp1}:8080"; // ${rawGithubPat}\n+ const UPSTREAM = env.EDGE_GATEWAY_URL;`,
              },
            },
            {
              kind: "approval",
              actor_name: `Approver ${rawUserId}`,
              actor_role: "approver",
              timestamp: "2026-10-08T01:05:00.000Z",
              summary: `Signed off by ${rawEmail2} from ${rawPrivateIp3}`,
              body: "All rubric checks green; zero secrets remaining.",
              approval_status: "approved",
            },
          ],
        }),
      }),
      activeEnv,
      ctx,
    );

    expect(publishRes.status).toBe(201);
    const publishedPayload = (await publishRes.json()) as {
      replay: {
        id: string;
        slug: string;
        merkle_root_sha256: string;
        dlp_scrubbed: boolean;
        steps: PublicReplayStep[];
      };
    };
    expect(publishedPayload.replay.slug).toBe("hotfix-auth-rate-limiter");
    expect(publishedPayload.replay.dlp_scrubbed).toBe(true);
    expect(publishedPayload.replay.merkle_root_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Duplicate explicit slug returns 409 SLUG_ALREADY_EXISTS
    const duplicateSlugRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/replays`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          slug: "hotfix-auth-rate-limiter",
          steps: [{ kind: "agent", summary: "Collision", body: "Duplicate slug" }],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(duplicateSlugRes.status).toBe(409);
    expect(((await duplicateSlugRes.json()) as { error: { code: string } }).error.code).toBe(
      "SLUG_ALREADY_EXISTS",
    );

    // 5. Inspect raw D1 row directly to verify zero PII/secrets were ever persisted to disk
    const d1Row = await env.DB.prepare(
      `SELECT title, subtitle, dlp_scrubbed, merkle_root_sha256, steps_json, fork_config_json
       FROM v9_public_room_replays
       WHERE id = ?`,
    )
      .bind(publishedPayload.replay.id)
      .first<{
        title: string;
        subtitle: string;
        dlp_scrubbed: number;
        merkle_root_sha256: string;
        steps_json: string;
        fork_config_json: string;
      }>();

    expect(d1Row).not.toBeNull();
    expect(d1Row!.dlp_scrubbed).toBe(1);

    const sensitiveLiterals = [
      rawAnthropicKey,
      rawGithubPat,
      rawEmail1,
      rawEmail2,
      rawUserId,
      rawSessionId,
      rawEphemeralToken,
      rawPrivateIp1,
      rawPrivateIp2,
      rawPrivateIp3,
      "sk-ant-",
      "ghp_",
    ];

    const serializedD1Content = JSON.stringify(d1Row);
    for (const secret of sensitiveLiterals) {
      expect(serializedD1Content).not.toContain(secret);
    }
    expect(serializedD1Content).toContain("[email-redacted]");
    expect(serializedD1Content).toContain("[id-redacted]");
    expect(serializedD1Content).toContain("[ip-redacted]");

    // 6. Verify unauthenticated public GET /v1/public/replays/:slug wire shape, headers, zero leaks, and Merkle root
    const publicReadRes = await worker.fetch(
      new Request("https://placeholder-api.test/v1/public/replays/hotfix-auth-rate-limiter", {
        method: "GET",
        headers: { "cf-connecting-ip": "203.0.113.10" },
      }),
      activeEnv,
      ctx,
    );
    expect(publicReadRes.status).toBe(200);
    expect(publicReadRes.headers.get("cache-control")).toBe("no-store");
    expect(publicReadRes.headers.get("x-content-type-options")).toBe("nosniff");

    const publicText = await publicReadRes.text();
    for (const secret of sensitiveLiterals) {
      expect(publicText).not.toContain(secret);
    }

    const publicBody = JSON.parse(publicText) as {
      replay: {
        slug: string;
        title: string;
        subtitle: string;
        pack_id: string;
        pack_name: string;
        dlp_scrubbed: boolean;
        merkle_root_sha256: string;
        verified_at: string;
        fork_count: number;
        steps: PublicReplayStep[];
      };
    };

    expect(publicBody.replay.slug).toBe("hotfix-auth-rate-limiter");
    expect(publicBody.replay.pack_id).toBe("dev-release-pack");
    expect(publicBody.replay.pack_name).toBe("Software Release Control Pack");
    expect(publicBody.replay.dlp_scrubbed).toBe(true);
    expect(publicBody.replay.fork_count).toBe(0);
    expect(publicBody.replay.steps).toHaveLength(3);

    // Independently recompute every per-step JCS SHA-256 and RFC 9162 Merkle inclusion proof
    const leafHashesHex: string[] = [];
    for (const step of publicBody.replay.steps) {
      expect(step.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
      const { sha256, ...withoutHash } = step;
      const expectedStepHex = await sha256Hex(canonicalizeJcs(withoutHash));
      expect(sha256).toBe(`sha256:${expectedStepHex}`);
      leafHashesHex.push(await computeMerkleLeafHashHex(step.seq, expectedStepHex));
    }
    const expectedRootHex = await computeMerkleTreeHeadHex(leafHashesHex);
    expect(publicBody.replay.merkle_root_sha256).toBe(`sha256:${expectedRootHex}`);
    expect(await computePublicReplayMerkleRoot(publicBody.replay.steps)).toBe(
      publicBody.replay.merkle_root_sha256,
    );

    for (let idx = 0; idx < leafHashesHex.length; idx += 1) {
      const auditPath = await computeMerkleInclusionProof(leafHashesHex, idx);
      const verified = await verifyMerkleInclusionProof({
        leafHashHex: leafHashesHex[idx]!,
        leafIndex: idx,
        treeSize: leafHashesHex.length,
        rootHashHex: expectedRootHex,
        auditPathHex: auditPath,
      });
      expect(verified).toBe(true);
    }

    // 7. Verify auto-synthesis from room_activity when steps is omitted (and 400 EMPTY_REPLAY_STEPS on empty room)
    const emptyRoom = await store.createRoom(org.id, {
      name: "Brand New Empty Room",
      departmentId: null,
    });
    const emptyPublishRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${emptyRoom.id}/replays`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "No Steps Room" }),
      }),
      activeEnv,
      ctx,
    );
    expect(emptyPublishRes.status).toBe(400);
    expect(((await emptyPublishRes.json()) as { error: { code: string } }).error.code).toBe(
      "EMPTY_REPLAY_STEPS",
    );

    // `room` already has recorded room_activity from publishing the first replay, so omitting `steps` synthesizes cleanly!
    const synthesizedRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/replays`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Synthesized History Replay" }),
      }),
      activeEnv,
      ctx,
    );
    expect(synthesizedRes.status).toBe(201);
    const synthesizedPayload = (await synthesizedRes.json()) as {
      replay: { slug: string; steps: PublicReplayStep[] };
    };
    expect(synthesizedPayload.replay.steps.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(synthesizedPayload.replay.steps)).not.toContain(org.createdByUserId);
  });

  it("enforces instant revocation, TTL expiration (expires_in_hours), org locks, and public IP rate limiting", async () => {
    const { store: storeA, org: orgA } = await createStudio("N5C Revoke Source Org");
    const roomA = await storeA.createRoom(orgA.id, { name: "Source Room A", departmentId: null });
    const ownerAToken = await issueHumanToken(orgA.id, orgA.createdByUserId);

    const { org: orgB } = await createStudio("N5C Revoke Forker Org");
    const ownerBToken = await issueHumanToken(orgB.id, orgB.createdByUserId);
    const activeEnv = n5cEnv();

    // Publish replay #1 and verify it can be read publicly, then revoke it and verify instant 404 on read & fork
    const pub1Res = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${orgA.id}/rooms/${roomA.id}/replays`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerAToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          slug: "revocable-release-replay",
          title: "Revocable Replay",
          steps: [{ kind: "agent", summary: "Step 1", body: "Initial execution" }],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(pub1Res.status).toBe(201);
    const pub1 = (await pub1Res.json()) as { replay: { id: string; slug: string } };

    const beforeRevokeRead = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/public/replays/${pub1.replay.slug}`, {
        headers: { "cf-connecting-ip": "203.0.113.44" },
      }),
      activeEnv,
      ctx,
    );
    expect(beforeRevokeRead.status).toBe(200);

    // Agent cannot revoke a replay (403 FORBIDDEN)
    const agentA = await setupRoomAgent(
      storeA,
      orgA.id,
      orgA.createdByUserId,
      roomA.id,
      "Agent Revoke Attempt",
    );
    const agentRevokeRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgA.id}/rooms/${roomA.id}/replays/${pub1.replay.id}`,
        {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${agentA.token}`,
            "x-employee-id": agentA.employeeId,
          },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(agentRevokeRes.status).toBe(403);

    // Human Room Owner revokes the replay
    const revokeRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgA.id}/rooms/${roomA.id}/replays/${pub1.replay.id}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${ownerAToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(revokeRes.status).toBe(200);
    const revokeBody = (await revokeRes.json()) as { ok: boolean; id: string; status: string };
    expect(revokeBody).toEqual({
      ok: true,
      id: pub1.replay.id,
      status: "revoked",
    });

    // Public read and cross-workspace fork IMMEDIATELY return 404 NOT_FOUND
    const afterRevokeRead = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/public/replays/${pub1.replay.slug}`, {
        headers: { "cf-connecting-ip": "203.0.113.44" },
      }),
      activeEnv,
      ctx,
    );
    expect(afterRevokeRead.status).toBe(404);
    expect(((await afterRevokeRead.json()) as { error: { code: string } }).error.code).toBe(
      "NOT_FOUND",
    );

    const afterRevokeFork = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${orgB.id}/replays/${pub1.replay.slug}/fork`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerBToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      activeEnv,
      ctx,
    );
    expect(afterRevokeFork.status).toBe(404);
    expect(((await afterRevokeFork.json()) as { error: { code: string } }).error.code).toBe(
      "NOT_FOUND",
    );

    // Publish replay #2 with expires_in_hours = 1 and advance system clock past expiry
    vi.useFakeTimers();
    const baseTime = new Date("2026-10-10T12:00:00.000Z");
    vi.setSystemTime(baseTime);

    const expPubRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${orgA.id}/rooms/${roomA.id}/replays`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerAToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          slug: "short-lived-ttl-replay",
          title: "Expiring Replay",
          expires_in_hours: 1,
          steps: [{ kind: "agent", summary: "TTL step", body: "Expires in 1h" }],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(expPubRes.status).toBe(201);

    // Still valid after 30 minutes
    vi.setSystemTime(new Date(baseTime.getTime() + 30 * 60_000));
    const validTtlRead = await worker.fetch(
      new Request("https://placeholder-api.test/v1/public/replays/short-lived-ttl-replay", {
        headers: { "cf-connecting-ip": "203.0.113.45" },
      }),
      activeEnv,
      ctx,
    );
    expect(validTtlRead.status).toBe(200);

    // Expired after 61 minutes -> 404 NOT_FOUND on both public read and fork
    vi.setSystemTime(new Date(baseTime.getTime() + 61 * 60_000));
    const expiredRead = await worker.fetch(
      new Request("https://placeholder-api.test/v1/public/replays/short-lived-ttl-replay", {
        headers: { "cf-connecting-ip": "203.0.113.45" },
      }),
      activeEnv,
      ctx,
    );
    expect(expiredRead.status).toBe(404);
    expect(((await expiredRead.json()) as { error: { code: string } }).error.code).toBe(
      "NOT_FOUND",
    );

    const expiredFork = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgB.id}/replays/short-lived-ttl-replay/fork`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerBToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(expiredFork.status).toBe(404);
    expect(((await expiredFork.json()) as { error: { code: string } }).error.code).toBe(
      "NOT_FOUND",
    );

    vi.useRealTimers();

    // Public IP rate limit (120 req/min) returns 429 RATE_LIMITED on abuse
    const noisyIp = "198.51.100.222";
    const noisyIpHash = await sha256Hex(noisyIp);
    const currentMinuteWindow = Math.floor(Date.now() / 60_000);
    await env.DB.prepare(
      `INSERT INTO platform_rate_window (bucket, window, hits)
       VALUES (?, ?, 121)
       ON CONFLICT(bucket, window) DO UPDATE SET hits = 121`,
    )
      .bind(`pub_replay:${noisyIpHash}`, currentMinuteWindow)
      .run();

    const throttledRes = await worker.fetch(
      new Request("https://placeholder-api.test/v1/public/replays/any-valid-slug", {
        headers: { "cf-connecting-ip": noisyIp },
      }),
      activeEnv,
      ctx,
    );
    expect(throttledRes.status).toBe(429);
    expect(((await throttledRes.json()) as { error: { code: string } }).error.code).toBe(
      "RATE_LIMITED",
    );
  });

  it("supports cross-workspace viral PLG 1-Click Fork Pack for both published D1 replays and built-in 'architecture-preview'", async () => {
    const { store: storeA, org: orgA } = await createStudio("N5C Workspace A Publisher");
    const roomA = await storeA.createRoom(orgA.id, {
      name: "Workspace A Release Room",
      departmentId: null,
    });
    const ownerAToken = await issueHumanToken(orgA.id, orgA.createdByUserId);

    // Workspace A grants an active Human Room Approver permission to publish
    const approverA = await storeA.createHumanUser({ displayName: "Approver A" });
    await organizationStub(orgA.id).upsertHumanMember({
      orgId: orgA.id,
      actorType: "human",
      actorId: orgA.createdByUserId,
      targetUserId: approverA.id,
      role: "member",
    });
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'approver')`,
    )
      .bind(orgA.id, roomA.id, approverA.id)
      .run();
    const approverAToken = await issueHumanToken(orgA.id, approverA.id);

    const activeEnv = n5cEnv({ ENV: "test" });

    // Approver A publishes a replay pack from Workspace A
    const publishARes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${orgA.id}/rooms/${roomA.id}/replays`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${approverAToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          slug: "zero-downtime-migration-pack",
          title: "Zero-Downtime D1 Migration Workflow",
          subtitle: "3-stage leased schema migration with automated rubric gate",
          pack_id: "d1-migration-pack",
          pack_name: "Zero-Downtime Migration Pack",
          rubric_threshold: 92,
          starter_tasks: [
            {
              key: "draft_migration",
              title: "Draft Backward-Compatible SQL Migration",
              objective: "Write additive migration and rollback header.",
              human_review_required: false,
              depends_on: [],
            },
            {
              key: "verify_canary",
              title: "Run Staging Canary & Rubric Verification",
              objective: "Execute migration against local D1 and pass rubric threshold >= 92.",
              human_review_required: false,
              depends_on: ["draft_migration"],
            },
            {
              key: "prod_promotion",
              title: "Human Production Cutover Approval",
              objective: "Approve production D1 migration promotion.",
              human_review_required: true,
              depends_on: ["verify_canary"],
            },
          ],
          steps: [
            {
              kind: "agent",
              actor_name: "Migration Planner",
              actor_role: "architect",
              summary: "Scoped 0125 additive migration",
              body: "Acquired file lease on migrations/ and verified rollback statement.",
              lease_paths: ["migrations/0125_v9_n5.sql"],
            },
            {
              kind: "approval",
              actor_name: "Release Approver",
              actor_role: "approver",
              summary: "Approved production cutover",
              body: "Rubric score 96/100 >= 92 threshold.",
              approval_status: "approved",
            },
          ],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(publishARes.status).toBe(201);

    // Workspace B (completely separate tenant) forks Workspace A's published replay
    const { org: orgB } = await createStudio("N5C Workspace B Adopter");
    const ownerBToken = await issueHumanToken(orgB.id, orgB.createdByUserId);

    const forkRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgB.id}/replays/zero-downtime-migration-pack/fork`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerBToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ room_name: "Workspace B Migration War Room" }),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(forkRes.status).toBe(201);

    const forkBody = (await forkRes.json()) as {
      ok: boolean;
      room_id: string;
      room_name: string;
      pack_id: string;
      forked_from_slug: string;
      starter_tasks_created: number;
    };
    expect(forkBody.ok).toBe(true);
    expect(forkBody.room_id).toMatch(/^room_[0-9a-f]{32}$/);
    expect(forkBody.room_name).toBe("Workspace B Migration War Room");
    expect(forkBody.pack_id).toBe("d1-migration-pack");
    expect(forkBody.forked_from_slug).toBe("zero-downtime-migration-pack");
    expect(forkBody.starter_tasks_created).toBe(3);

    // Verify new active room created in Workspace B
    const forkedRoomRow = await env.DB.prepare(
      `SELECT id, org_id, name, status FROM rooms WHERE org_id = ? AND id = ?`,
    )
      .bind(orgB.id, forkBody.room_id)
      .first<{ id: string; org_id: string; name: string; status: string }>();
    expect(forkedRoomRow).toEqual({
      id: forkBody.room_id,
      org_id: orgB.id,
      name: "Workspace B Migration War Room",
      status: "active",
    });

    // Verify starter tasks + DAG dependencies + rubric eval suite populated in Workspace B
    const tasksRes = await env.DB.prepare(
      `SELECT t.id, t.title, t.state, t.human_review_required, b.rank
       FROM tasks t
       JOIN room_board b ON b.org_id = t.org_id AND b.room_id = t.room_id AND b.task_id = t.id
       WHERE t.org_id = ? AND t.room_id = ?
       ORDER BY b.rank ASC`,
    )
      .bind(orgB.id, forkBody.room_id)
      .all<{
        id: string;
        title: string;
        state: string;
        human_review_required: number;
        rank: number;
      }>();
    const forkedTasks = tasksRes.results ?? [];
    expect(forkedTasks).toHaveLength(3);
    expect(forkedTasks[0]!.title).toBe("Draft Backward-Compatible SQL Migration");
    expect(forkedTasks[1]!.title).toBe("Run Staging Canary & Rubric Verification");
    expect(forkedTasks[2]!.title).toBe("Human Production Cutover Approval");
    expect(forkedTasks[2]!.human_review_required).toBe(1);

    const depCountRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM task_dependencies WHERE org_id = ? AND task_id IN (?, ?, ?)`,
    )
      .bind(orgB.id, forkedTasks[0]!.id, forkedTasks[1]!.id, forkedTasks[2]!.id)
      .first<{ cnt: number }>();
    expect(depCountRow?.cnt).toBe(2);

    const rubricSuiteRow = await env.DB.prepare(
      `SELECT rubric_name, threshold, enforce_gate
       FROM v9_rubric_eval_suites
       WHERE org_id = ? AND room_id = ?`,
    )
      .bind(orgB.id, forkBody.room_id)
      .first<{ rubric_name: string; threshold: number; enforce_gate: number }>();
    expect(rubricSuiteRow).toEqual({
      rubric_name: "Zero-Downtime Migration Pack Release Gate",
      threshold: 92,
      enforce_gate: 0,
    });

    // Verify caller in Workspace B has owner/manager access on the newly forked room
    // (can take RoomDO snapshot AND can publish replays from the forked room as owner!)
    const roleRow = await env.DB.prepare(
      `SELECT role FROM room_roles WHERE org_id = ? AND room_id = ? AND actor_type = 'human' AND actor_id = ?`,
    )
      .bind(orgB.id, forkBody.room_id, orgB.createdByUserId)
      .first<{ role: string }>();
    expect(roleRow?.role).toBe("approver");

    const snapshotRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgB.id}/rooms/${forkBody.room_id}/snapshot`,
        {
          headers: { authorization: `Bearer ${ownerBToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(snapshotRes.status).toBe(200);

    // Verify fork_count was atomically incremented to 1 on Workspace A's replay
    const listARes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${orgA.id}/rooms/${roomA.id}/replays`, {
        headers: { authorization: `Bearer ${ownerAToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(listARes.status).toBe(200);
    const listABody = (await listARes.json()) as {
      replays: Array<{ slug: string; fork_count: number }>;
    };
    const listedReplay = listABody.replays.find((r) => r.slug === "zero-downtime-migration-pack");
    expect(listedReplay?.fork_count).toBe(1);

    const publicAfterForkRes = await worker.fetch(
      new Request("https://placeholder-api.test/v1/public/replays/zero-downtime-migration-pack", {
        headers: { "cf-connecting-ip": "203.0.113.99" },
      }),
      activeEnv,
      ctx,
    );
    expect(publicAfterForkRes.status).toBe(200);
    const publicAfterFork = (await publicAfterForkRes.json()) as {
      replay: { fork_count: number };
    };
    expect(publicAfterFork.replay.fork_count).toBe(1);

    // Unprivileged org member (role='member', lacking 'agent.invite') is rejected with 403 FORBIDDEN!
    const memberB = await storeA.createHumanUser({ displayName: "Workspace B Member" });
    await organizationStub(orgB.id).upsertHumanMember({
      orgId: orgB.id,
      actorType: "human",
      actorId: orgB.createdByUserId,
      targetUserId: memberB.id,
      role: "member",
    });
    const memberBCookies = await issueCookieSessionHeaders(orgB.id, memberB.id);

    const memberForkDenied = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgB.id}/replays/architecture-preview/fork`,
        {
          method: "POST",
          headers: {
            cookie: memberBCookies.cookie,
            "x-csrf-token": memberBCookies.csrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(memberForkDenied.status).toBe(403);
    expect(((await memberForkDenied.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN",
    );

    // Non-owner Org Admin (role='admin', holding 'agent.invite') forks built-in "architecture-preview" via Cookie + CSRF!
    const adminB = await storeA.createHumanUser({ displayName: "Workspace B Admin" });
    await organizationStub(orgB.id).upsertHumanMember({
      orgId: orgB.id,
      actorType: "human",
      actorId: orgB.createdByUserId,
      targetUserId: adminB.id,
      role: "admin",
    });
    const adminBCookies = await issueCookieSessionHeaders(orgB.id, adminB.id);

    const previewForkRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgB.id}/replays/architecture-preview/fork`,
        {
          method: "POST",
          headers: {
            cookie: adminBCookies.cookie,
            "x-csrf-token": adminBCookies.csrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(previewForkRes.status).toBe(201);
    const previewForkBody = (await previewForkRes.json()) as {
      ok: boolean;
      room_id: string;
      room_name: string;
      pack_id: string;
      forked_from_slug: string;
      starter_tasks_created: number;
    };
    expect(previewForkBody).toEqual({
      ok: true,
      room_id: expect.stringMatching(/^room_[0-9a-f]{32}$/),
      room_name: "Forked: Software Release Control Pack",
      pack_id: "dev-release-pack",
      forked_from_slug: "architecture-preview",
      starter_tasks_created: 3,
    });

    // Admin B is assigned room manager ('approver') on the forked preview room and can list/manage its replays
    const previewListRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgB.id}/rooms/${previewForkBody.room_id}/replays`,
        {
          headers: { cookie: adminBCookies.cookie },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(previewListRes.status).toBe(200);
  });

  it("[MED-05] strips zero-width/bidi characters first, scrubs full strings before slice truncation, and redacts URL query secrets, metadata/CGNAT/IPv6 IPs, internal hosts, and Kumiro entity IDs", async () => {
    const { store, org } = await createStudio("N5C MED-05 DLP Hardening");
    const room = await store.createRoom(org.id, { name: "DLP Boundary Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = n5cEnv({ W3_RICH_ARTIFACTS_ENABLED: "1" });

    // 1. Zero-width / bidi characters injected into secrets, emails, and metadata IPs are stripped FIRST
    const zwSecret = ["ghp", "\u200B123456\u200D7890abcdef\u202Eghijklmnopqrstuvwx\uFEFF"].join(
      "_",
    );
    const zwEmail = "sec\u200Bops@prod\u2060.example.com";
    const zwMetadataIp = "169.\u200B254.169.\uFEFF254";
    const scrubbedZw = scrubPublicReplayText(
      `Token ${zwSecret} from ${zwEmail} via ${zwMetadataIp}`,
    );
    expect(scrubbedZw).not.toContain("123456");
    expect(scrubbedZw).not.toContain("secops");
    expect(scrubbedZw).not.toContain("169.254");
    expect(scrubbedZw).toContain("[email-redacted]");
    expect(scrubbedZw).toContain("[ip-redacted]");

    // 2. Expanded patterns: URL query secrets, loopback/metadata/CGNAT/IPv6, internal hosts, Kumiro entity IDs
    const sampleUrl = [
      "https://storage.partner.example/blob?",
      ["access_token", "tok_secret_12345"].join("="),
      "&x-amz-signature=abcdef0123456789&",
      ["x-amz-security-token", "IQoJb3JpZ2lu"].join("="),
      "&safe=ok",
    ].join("");
    const scrubbedUrl = scrubPublicReplayText(sampleUrl);
    expect(scrubbedUrl).toBe(
      "https://storage.partner.example/blob?access_token=[query-secret-redacted]&x-amz-signature=[query-secret-redacted]&x-amz-security-token=[query-secret-redacted]&safe=ok",
    );

    const ipAndHostSample = [
      "127.0.0.1",
      "169.254.169.254",
      "100.64.12.9",
      "100.127.255.1",
      "::1",
      "fd12:3456:789a::1",
      "fc00:abcd::42",
      "fe80::1ff:fe23:4567:890a",
      "vault.prod.internal",
      "cache.office.local",
      "git.hq.corp",
      "nas.home.lan",
      "payments.default.svc.cluster.local",
    ].join(" | ");
    const scrubbedIpsAndHosts = scrubPublicReplayText(ipAndHostSample);
    expect(scrubbedIpsAndHosts).not.toContain("127.0.0.1");
    expect(scrubbedIpsAndHosts).not.toContain("169.254");
    expect(scrubbedIpsAndHosts).not.toContain("100.64");
    expect(scrubbedIpsAndHosts).not.toContain("100.127");
    expect(scrubbedIpsAndHosts).not.toContain("::1");
    expect(scrubbedIpsAndHosts).not.toContain("fd12:");
    expect(scrubbedIpsAndHosts).not.toContain("fc00:");
    expect(scrubbedIpsAndHosts).not.toContain("fe80:");
    expect(scrubbedIpsAndHosts).not.toContain("vault.prod.internal");
    expect(scrubbedIpsAndHosts).not.toContain("svc.cluster.local");
    expect(scrubbedIpsAndHosts).toContain("[ip-redacted]");
    expect(scrubbedIpsAndHosts).toContain("[internal-host-redacted]");

    const entityIds = [
      "org_0123456789abcdef0123456789abcdef",
      "emp_0123456789abcdef0123456789abcdef",
      "room_0123456789abcdef0123456789abcdef",
      "task_0123456789abcdef0123456789abcdef",
      "whk_0123456789abcdef",
      "w5t_0123456789abcdef0123456789abcdef",
      "dek_0123456789abcdef0123456789abcdef",
      "cbt_0123456789abcdef0123456789abcdef",
      "mkc_0123456789abcdef",
      "bgs_0123456789abcdef",
      "v9ap_0123456789abcdef0123456789abcdef",
      "v9cs_0123456789abcdef0123456789abcdef",
    ];
    for (const eid of entityIds) {
      expect(scrubPublicReplayText(`Ref ${eid}`)).toBe("Ref [id-redacted]");
    }

    // 3. Pre-slice boundary scrubbing: secret straddling index 8,000 in step.body MUST NOT leak partial prefix!
    const boundarySecret = ["ghp_", "9876543210zyxwvutsrqponmlkjihgfedcba"].join("");
    const boundaryStep = await scrubPublicReplayStep(
      {
        kind: "agent",
        summary: `${"s".repeat(393)} ${boundarySecret}`,
        body: `${"b".repeat(7992)} ${boundarySecret}`,
      },
      1,
      "2026-10-12T00:00:00.000Z",
    );
    expect(boundaryStep.body.length).toBeLessThanOrEqual(8_000);
    expect(boundaryStep.body).not.toContain("ghp_");
    expect(boundaryStep.body).not.toContain("987654");
    expect(boundaryStep.summary.length).toBeLessThanOrEqual(400);
    expect(boundaryStep.summary).not.toContain("ghp_");

    // 4. Pre-slice boundary scrubbing in extractArtifactPreviewBody (4,000-char boundary during synthesis)
    const artifactSecret = ["sk-ant-api03", "boundarysecret99887766554433221100"].join("-");
    await env.DB.prepare(
      `INSERT INTO w3_rich_artifacts (
         id, org_id, room_id, kind, title, content_json, review_status,
         current_version, created_by_type, created_by_id, created_at, updated_at
       ) VALUES (?, ?, ?, 'doc', 'Boundary Artifact', ?, 'approved', 1, 'human', ?, ?, ?)`,
    )
      .bind(
        `w3a_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        JSON.stringify({ markdown: `${"m".repeat(3991)} ${artifactSecret}` }),
        org.createdByUserId,
        "2026-10-12T01:00:00.000Z",
        "2026-10-12T01:00:00.000Z",
      )
      .run();

    const synthRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/replays`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Boundary Synthesis Check" }),
      }),
      activeEnv,
      ctx,
    );
    expect(synthRes.status).toBe(201);
    const synthText = await synthRes.text();
    expect(synthText).not.toContain("sk-ant-");
    expect(synthText).not.toContain("boundarysecret");
  });

  it("[MED-08] & [LOW-04] enforces scoped PAT room.create/agent.invite permissions, W7 RBAC roles, conditional V9_OTEL_EVAL_GATE_ENABLED enforce_gate, and 10/min per-org fork rate limit", async () => {
    const { store, org } = await createStudio("N5C MED-08 LOW-04 Fork Hardening");
    const gwEnv = n5cEnv({
      V7_GATEWAY_ENABLED: "1",
      V9_OTEL_EVAL_GATE_ENABLED: "1",
      W7_TEAM_RBAC_V2_ENABLED: "1",
    });

    // 1. Scoped human OAuth/PAT token with ONLY ["room.message.send", "task.create"] -> 403 FORBIDDEN!
    const chatOnlyTok = await generateGatewayToken("oauth_access");
    await env.DB.prepare(
      `INSERT INTO gateway_tokens (
         id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
         scopes_json, name, expires_at, created_at, created_by_user_id
       ) VALUES (?, ?, 'human', ?, 'oauth_access', ?, ?, ?, 'Chat Only PAT', ?, ?, ?)`,
    )
      .bind(
        createId("tok"),
        org.id,
        org.createdByUserId,
        chatOnlyTok.prefix,
        chatOnlyTok.hash,
        JSON.stringify(["room.read", "room.message.send", "task.create"]),
        new Date(Date.now() + 3_600_000).toISOString(),
        new Date().toISOString(),
        org.createdByUserId,
      )
      .run();

    const chatOnlyForkRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/replays/architecture-preview/fork`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${chatOnlyTok.raw}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      gwEnv,
      ctx,
    );
    expect(chatOnlyForkRes.status).toBe(403);
    expect(((await chatOnlyForkRes.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN",
    );

    // 2. Scoped human OAuth/PAT token holding ["agent.invite"] -> 201 Created, and enforce_gate === 1 because V9_OTEL_EVAL_GATE_ENABLED='1'!
    const inviteTok = await generateGatewayToken("oauth_access");
    await env.DB.prepare(
      `INSERT INTO gateway_tokens (
         id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
         scopes_json, name, expires_at, created_at, created_by_user_id
       ) VALUES (?, ?, 'human', ?, 'oauth_access', ?, ?, ?, 'Invite Scoped PAT', ?, ?, ?)`,
    )
      .bind(
        createId("tok"),
        org.id,
        org.createdByUserId,
        inviteTok.prefix,
        inviteTok.hash,
        JSON.stringify(["agent.invite"]),
        new Date(Date.now() + 3_600_000).toISOString(),
        new Date().toISOString(),
        org.createdByUserId,
      )
      .run();

    const inviteForkRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/replays/architecture-preview/fork`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${inviteTok.raw}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ room_name: "Eval Gate Enabled Fork" }),
      }),
      gwEnv,
      ctx,
    );
    expect(inviteForkRes.status).toBe(201);
    const inviteForkBody = (await inviteForkRes.json()) as { room_id: string };

    const evalEnabledSuite = await env.DB.prepare(
      `SELECT enforce_gate FROM v9_rubric_eval_suites WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, inviteForkBody.room_id)
      .first<{ enforce_gate: number }>();
    expect(evalEnabledSuite?.enforce_gate).toBe(1);

    // 3. W7 RBAC guest / billing / member roles are rejected with 403 FORBIDDEN
    const guestUser = await store.createHumanUser({ displayName: "W7 Guest" });
    await organizationStub(org.id).upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: guestUser.id,
      role: "viewer",
    });
    const guestToken = await issueHumanToken(org.id, guestUser.id);
    const guestForkRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/replays/architecture-preview/fork`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${guestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      gwEnv,
      ctx,
    );
    expect(guestForkRes.status).toBe(403);
    expect(((await guestForkRes.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN",
    );

    // 4. Per-org fork rate limit (10/min on replay_fork:<orgId>) returns 429 RATE_LIMITED
    const minuteWindow = Math.floor(Date.now() / 60_000);
    await env.DB.prepare(
      `INSERT INTO platform_rate_window (bucket, window, hits)
       VALUES (?, ?, 11)
       ON CONFLICT(bucket, window) DO UPDATE SET hits = 11`,
    )
      .bind(`replay_fork:${org.id}`, minuteWindow)
      .run();

    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const forkRateLimited = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/replays/architecture-preview/fork`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      gwEnv,
      ctx,
    );
    expect(forkRateLimited.status).toBe(429);
    expect(((await forkRateLimited.json()) as { error: { code: string } }).error.code).toBe(
      "RATE_LIMITED",
    );
  });
});
