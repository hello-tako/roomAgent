import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { purgeDeletedRooms } from "../src/room-lifecycle";
import { executeOrgDeletion } from "../src/w1-privacy";
import {
  escapeSrtText,
  parseCsvRecords,
  parseStrictCsvPriceCents,
  resolveAndValidateCitationUrl,
  validateCitationUrl,
} from "../src/w4-domain-packs";
import { registerW4PacksRoutes, type AppEnv } from "../src/w4-packs-engine";
import { createStudio, hire, openBrowserSession, organizationStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function createTestApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const header = c.req.header("x-request-id");
    const requestId =
      header && /^[A-Za-z0-9_-]{8,80}$/.test(header)
        ? header
        : `req_${crypto.randomUUID().replaceAll("-", "")}`;
    c.set("requestId", requestId);
    await next();
  });
  registerW4PacksRoutes(app);
  return app;
}

const ALL_W4_FLAGS_ON: Record<string, string> = {
  V7_GATEWAY_ENABLED: "0",
  W1_IMMUTABLE_AUDIT_ENABLED: "1",
  W4_PACKS_ENGINE_ENABLED: "1",
  W4_GALLERY_ENABLED: "1",
  W4_CUSTOM_PACKS_ENABLED: "1",
  W4_COMMERCE_APPROVAL_GATE_ENABLED: "1",
  W4_RESEARCH_CITATIONS_ENABLED: "1",
  W4_PACK_DEV_ENABLED: "1",
  W4_PACK_CREATOR_ENABLED: "1",
  W4_PACK_COMMERCE_ENABLED: "1",
  W4_PACK_RESEARCH_ENABLED: "1",
  W4_PACK_SUPPORT_ENABLED: "1",
  W4_PACK_AGENCY_ENABLED: "1",
  W4_PACK_EDUCATION_ENABLED: "1",
  W4_PACK_LOCALIZATION_ENABLED: "1",
};

function w4Env(overrides: Record<string, string | undefined> = {}): Env {
  const base = {
    ...env,
    ...ALL_W4_FLAGS_ON,
  } as Record<string, unknown>;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete base[k];
    } else {
      base[k] = v;
    }
  }
  return base as unknown as Env;
}

async function issueHumanToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) throw new Error("Missing human session token");
  return issued.token;
}

async function hireAuthorizedEmployee(
  store: Awaited<ReturnType<typeof createStudio>>["store"],
  org: Awaited<ReturnType<typeof createStudio>>["org"],
  displayName: string,
) {
  const emp = await hire(store, org.id, displayName);
  const stub = organizationStub(org.id);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  await stub.adoptEmployee({ ...owner, employeeId: emp.id });
  const empRole = await store.getRoleByCode(org.id, "employee");
  if (!empRole) throw new Error("Missing built-in employee role");
  await stub.assignRole({ ...owner, employeeId: emp.id, roleId: empRole.id });
  return emp;
}

async function apiJson<T = Record<string, unknown>>(
  app: Hono<AppEnv>,
  testEnv: Env,
  method: string,
  path: string,
  token: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; data: T; raw: Response }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    ...extraHeaders,
  };
  let bodyStr: string | undefined;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    bodyStr = JSON.stringify(body);
  }
  const req = new Request(`https://placeholder-api.test${path}`, {
    method,
    headers,
    body: bodyStr,
  });
  const res = await app.fetch(req, testEnv, ctx);
  const data = (await res.json()) as T;
  return { status: res.status, data, raw: res };
}

const CUSTOM_LEGAL_PACK = {
  id: "legal-contract-review",
  version: "1.0.0",
  name: "Legal Contract Review Room",
  category: "legal",
  summary:
    "Review commercial contracts for liability caps, data processing clauses, and human legal sign-off.",
  room_template: {
    slug: "legal-contract-review-room",
    default_name: "Legal Review Room",
    brief:
      "Upload draft agreements, extract risk clauses, redline deviations from playbook, and obtain counsel approval before execution.",
    default_view: "custom",
  },
  suggested_roles: [
    {
      role_id: "paralegal-analyst",
      label: "Contract Analyst",
      instructions:
        "Extract key obligations, indemnity caps, renewal terms, and deviations from standard policy.",
      recommended_clients: ["claude-code", "codex-cli"],
    },
  ],
  tools: ["clause_extractor", "redline_diff"],
  approval_gates: [
    {
      step_id: "counsel_signoff",
      action_kind: "legal_signoff",
      requires_human_approval: true,
    },
  ],
  workflow_steps: [
    {
      id: "extract_clauses",
      title: "Extract Key Contract Clauses",
      owner_role: "paralegal-analyst",
      output_kind: "clause_matrix",
      sample_output: "Extracted 14 clauses; flagged uncapped consequential damages in section 9.2.",
    },
    {
      id: "counsel_signoff",
      title: "Human Counsel Final Sign-Off",
      owner_role: "paralegal-analyst",
      output_kind: "approval_memo",
      sample_output: "Counsel approved amended MSA with 12-month fee liability cap.",
    },
  ],
  docs_md:
    "# Legal Contract Review Pack\n\nFollow playbook redlines and obtain human counsel sign-off.",
  starter_prompts: ["Review this MSA against our standard liability and IP indemnity playbook."],
};

describe("Wave W4 Industry Packs Engine & Domain Operations", () => {
  it("gates all pack engine and domain routes behind W4_PACKS_ENGINE_ENABLED and per-pack flags (404 FEATURE_DISABLED)", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W4 Flag Gate Org");
    const room = await store.createRoom(org.id, { name: "W4 Gate Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);

    const offEngineEnv = w4Env({ W4_PACKS_ENGINE_ENABLED: "0" });
    const engineBlockedPaths: Array<[string, string, unknown?]> = [
      ["GET", `/orgs/${org.id}/packs`],
      ["GET", `/orgs/${org.id}/packs/dev`],
      ["POST", `/orgs/${org.id}/packs/custom`, CUSTOM_LEGAL_PACK],
      ["POST", `/orgs/${org.id}/packs/dev/install`, { room_id: room.id }],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/packs`],
      [
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/packs/pins_${"a".repeat(32)}/steps/plan_and_lease/run`,
        {},
      ],
      ["POST", `/orgs/${org.id}/rooms/${room.id}/packs/steps/psrn_${"a".repeat(32)}/approve`, {}],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/pack-ops/creator/storyboards`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/pack-ops/commerce/products`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/pack-ops/research/sources`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/pack-ops/support/tickets`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/pack-ops/agency/clients`],
      ["GET", `/orgs/${org.id}/rooms/${room.id}/pack-ops/education/rubrics`],
    ];

    for (const [method, path, body] of engineBlockedPaths) {
      const res = await apiJson<{ error: { code: string } }>(
        app,
        offEngineEnv,
        method,
        path,
        ownerToken,
        body,
      );
      expect(res.status).toBe(404);
      expect(res.data.error.code).toBe("FEATURE_DISABLED");
    }

    // Individual pack flags off -> 404 FEATURE_DISABLED on install and domain ops
    const offCreatorEnv = w4Env({ W4_PACK_CREATOR_ENABLED: "0" });
    const creatorInstall = await apiJson<{ error: { code: string } }>(
      app,
      offCreatorEnv,
      "POST",
      `/orgs/${org.id}/packs/creator/install`,
      ownerToken,
      { room_id: room.id },
    );
    expect(creatorInstall.status).toBe(404);
    expect(creatorInstall.data.error.code).toBe("FEATURE_DISABLED");

    const creatorOp = await apiJson<{ error: { code: string } }>(
      app,
      offCreatorEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/pack-ops/creator/storyboards`,
      ownerToken,
      { title: "Scene 1", scene_no: 1 },
    );
    expect(creatorOp.status).toBe(404);
    expect(creatorOp.data.error.code).toBe("FEATURE_DISABLED");

    const offCommerceEnv = w4Env({ W4_PACK_COMMERCE_ENABLED: "0" });
    const commerceOp = await apiJson<{ error: { code: string } }>(
      app,
      offCommerceEnv,
      "GET",
      `/orgs/${org.id}/rooms/${room.id}/pack-ops/commerce/products`,
      ownerToken,
    );
    expect(commerceOp.status).toBe(404);
    expect(commerceOp.data.error.code).toBe("FEATURE_DISABLED");

    const offCustomEnv = w4Env({ W4_CUSTOM_PACKS_ENABLED: "0" });
    const customUpload = await apiJson<{ error: { code: string } }>(
      app,
      offCustomEnv,
      "POST",
      `/orgs/${org.id}/packs/custom`,
      ownerToken,
      CUSTOM_LEGAL_PACK,
    );
    expect(customUpload.status).toBe(404);
    expect(customUpload.data.error.code).toBe("FEATURE_DISABLED");
  });

  it("installs all 8 built-in packs, scaffolds tasks in D1, runs agent steps, and requires human approval on gated steps", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W4 All 8 Packs Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const agentEmp = await hireAuthorizedEmployee(store, org, "Pack Runner Bot");
    const agentSession = await openBrowserSession(org, agentEmp.id);
    const activeEnv = w4Env();

    const listRes = await apiJson<{
      ok: boolean;
      packs: Array<{ id: string; enabled: boolean; source: string }>;
    }>(app, activeEnv, "GET", `/orgs/${org.id}/packs`, ownerToken);
    expect(listRes.status).toBe(200);
    expect(listRes.data.packs.map((p) => p.id)).toEqual([
      "dev",
      "creator",
      "commerce",
      "research",
      "support",
      "agency",
      "education",
      "localization",
    ]);
    expect(listRes.data.packs.every((p) => p.enabled && p.source === "builtin")).toBe(true);

    const detailRes = await apiJson<{ ok: boolean; pack: { id: string; docs_md: string } }>(
      app,
      activeEnv,
      "GET",
      `/orgs/${org.id}/packs/dev`,
      ownerToken,
    );
    expect(detailRes.status).toBe(200);
    expect(detailRes.data.pack.docs_md).toContain("Software Engineering");

    const missingRes = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "GET",
      `/orgs/${org.id}/packs/nonexistent-pack`,
      ownerToken,
    );
    expect(missingRes.status).toBe(404);
    expect(missingRes.data.error.code).toBe("PACK_NOT_FOUND");

    const packCases = [
      { id: "dev", openStep: "plan_and_lease", gatedStep: "merge_pr" },
      { id: "creator", openStep: "draft_script", gatedStep: "publish_cut" },
      { id: "commerce", openStep: "import_catalog_csv", gatedStep: "publish_product" },
      { id: "research", openStep: "collect_sources", gatedStep: "verify_sources" },
      { id: "support", openStep: "triage_and_start_sla", gatedStep: "send_reply" },
      { id: "agency", openStep: "verify_workspace_isolation", gatedStep: "send_client_report" },
      { id: "education", openStep: "author_lesson", gatedStep: "release_grade" },
      { id: "localization", openStep: "sync_glossary", gatedStep: "approve_locale_release" },
    ] as const;

    for (const tc of packCases) {
      const installRes = await apiJson<{
        ok: boolean;
        installation: { id: string; pack_id: string; room_id: string };
        room: { id: string; name: string };
        scaffolded_tasks: Array<{ id: string; step_id: string }>;
      }>(app, activeEnv, "POST", `/orgs/${org.id}/packs/${tc.id}/install`, ownerToken, {});
      expect(installRes.status).toBe(201);
      expect(installRes.data.installation.pack_id).toBe(tc.id);
      const roomId = installRes.data.room.id;
      expect(roomId).toMatch(/^room_[0-9a-f]{32}$/);
      expect(installRes.data.scaffolded_tasks.length).toBeGreaterThanOrEqual(3);

      // Add agent to the newly created room so it can execute workflow steps.
      await store.addRoomMember(org.id, roomId, agentEmp.id);

      const openRun = await apiJson<{
        ok: boolean;
        step_run: { id: string; status: string; agent_id: string };
      }>(
        app,
        activeEnv,
        "POST",
        `/orgs/${org.id}/rooms/${roomId}/packs/${installRes.data.installation.id}/steps/${tc.openStep}/run`,
        agentSession.token,
        { input: { note: `placeholder-run-${tc.id}` } },
        { "x-employee-id": agentEmp.id },
      );
      expect(openRun.status).toBe(201);
      expect(openRun.data.step_run.status).toBe("completed");
      expect(openRun.data.step_run.agent_id).toBe(agentEmp.id);

      const gatedRun = await apiJson<{
        ok: boolean;
        step_run: { id: string; status: string };
      }>(
        app,
        activeEnv,
        "POST",
        `/orgs/${org.id}/rooms/${roomId}/packs/${installRes.data.installation.id}/steps/${tc.gatedStep}/run`,
        agentSession.token,
        {},
        { "x-employee-id": agentEmp.id },
      );
      expect(gatedRun.status).toBe(201);
      expect(gatedRun.data.step_run.status).toBe("pending_approval");

      // Employee cannot approve its own gated step
      const empApprove = await apiJson<{ error: { code: string } }>(
        app,
        activeEnv,
        "POST",
        `/orgs/${org.id}/rooms/${roomId}/packs/steps/${gatedRun.data.step_run.id}/approve`,
        agentSession.token,
        {},
        { "x-employee-id": agentEmp.id },
      );
      expect(empApprove.status).toBe(403);
      expect(empApprove.data.error.code).toBe("FORBIDDEN");

      // Human owner approves gated step
      const humanApprove = await apiJson<{
        ok: boolean;
        step_run: { id: string; status: string; completed_at: string | null };
      }>(
        app,
        activeEnv,
        "POST",
        `/orgs/${org.id}/rooms/${roomId}/packs/steps/${gatedRun.data.step_run.id}/approve`,
        ownerToken,
        {},
      );
      expect(humanApprove.status).toBe(200);
      expect(humanApprove.data.step_run.status).toBe("completed");
      expect(humanApprove.data.step_run.completed_at).toBeTruthy();

      // Re-approving completed step returns 409 INVALID_STATE
      const doubleApprove = await apiJson<{ error: { code: string } }>(
        app,
        activeEnv,
        "POST",
        `/orgs/${org.id}/rooms/${roomId}/packs/steps/${gatedRun.data.step_run.id}/approve`,
        ownerToken,
        {},
      );
      expect(doubleApprove.status).toBe(409);
      expect(doubleApprove.data.error.code).toBe("INVALID_STATE");

      const roomPacks = await apiJson<{
        ok: boolean;
        installations: unknown[];
        step_runs: unknown[];
      }>(app, activeEnv, "GET", `/orgs/${org.id}/rooms/${roomId}/packs`, ownerToken);
      expect(roomPacks.status).toBe(200);
      expect(roomPacks.data.installations).toHaveLength(1);
      expect(roomPacks.data.step_runs).toHaveLength(2);
    }
  });

  it("supports file-only custom pack registration via JSON, blocks reserved built-in IDs, and installs/runs custom steps", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W4 Custom Pack Org");
    const room = await store.createRoom(org.id, { name: "Legal Intake Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = w4Env();

    const reservedRes = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/packs/custom`,
      ownerToken,
      { ...CUSTOM_LEGAL_PACK, id: "dev" },
    );
    expect(reservedRes.status).toBe(409);
    expect(reservedRes.data.error.code).toBe("PACK_ID_RESERVED");

    const uploadRes = await apiJson<{
      ok: boolean;
      pack: { id: string; source: string; enabled: boolean };
    }>(app, activeEnv, "POST", `/orgs/${org.id}/packs/custom`, ownerToken, {
      manifest_json: JSON.stringify(CUSTOM_LEGAL_PACK),
    });
    expect(uploadRes.status).toBe(201);
    expect(uploadRes.data.pack.id).toBe("legal-contract-review");
    expect(uploadRes.data.pack.source).toBe("custom_file");
    expect(uploadRes.data.pack.enabled).toBe(true);

    const listRes = await apiJson<{ ok: boolean; packs: Array<{ id: string; source: string }> }>(
      app,
      activeEnv,
      "GET",
      `/orgs/${org.id}/packs`,
      ownerToken,
    );
    expect(listRes.status).toBe(200);
    expect(
      listRes.data.packs.some(
        (p) => p.id === "legal-contract-review" && p.source === "custom_file",
      ),
    ).toBe(true);

    const installRes = await apiJson<{
      ok: boolean;
      installation: { id: string; pack_source: string };
      room: { id: string };
    }>(app, activeEnv, "POST", `/orgs/${org.id}/packs/legal-contract-review/install`, ownerToken, {
      room_id: room.id,
    });
    expect(installRes.status).toBe(201);
    expect(installRes.data.installation.pack_source).toBe("custom_file");
    expect(installRes.data.room.id).toBe(room.id);

    const runStep = await apiJson<{ ok: boolean; step_run: { id: string; status: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/packs/${installRes.data.installation.id}/steps/extract_clauses/run`,
      ownerToken,
      {},
    );
    expect(runStep.status).toBe(201);
    expect(runStep.data.step_run.status).toBe("completed");
  });

  it("enforces domain invariants across Creator, Commerce, Research, Support, Agency, Education, and cross-org isolation", async () => {
    const app = createTestApp();
    const { store, org: orgA } = await createStudio("W4 Domain Org A");
    const { store: storeB, org: orgB } = await createStudio("W4 Domain Org B");

    const roomA = await store.createRoom(orgA.id, {
      name: "Domain Ops Room A",
      departmentId: null,
    });
    const otherRoomA = await store.createRoom(orgA.id, {
      name: "Isolated Room A2",
      departmentId: null,
    });
    const roomB = await storeB.createRoom(orgB.id, {
      name: "Domain Ops Room B",
      departmentId: null,
    });

    const ownerTokenA = await issueHumanToken(orgA.id, orgA.createdByUserId);
    const ownerTokenB = await issueHumanToken(orgB.id, orgB.createdByUserId);
    const empA = await hireAuthorizedEmployee(store, orgA, "Domain Agent A");
    await store.addRoomMember(orgA.id, roomA.id, empA.id);
    const agentSessionA = await openBrowserSession(orgA, empA.id);

    const activeEnv = w4Env();

    // --- 1. CREATOR: storyboard transitions, human approval, SRT export escaping, assets ---
    const sb1 = await apiJson<{ ok: boolean; storyboard: { id: string; status: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/creator/storyboards`,
      agentSessionA.token,
      {
        title: "Hook",
        scene_no: 1,
        speaker: "Host <Lead>",
        dialogue: "Welcome to <script>alert(1)</script> studio!",
        duration_sec: 5,
      },
      { "x-employee-id": empA.id },
    );
    expect(sb1.status).toBe(201);
    expect(sb1.data.storyboard.status).toBe("draft");

    const factCheck = await apiJson<{ ok: boolean; storyboard: { status: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/creator/storyboards/${sb1.data.storyboard.id}/transition`,
      agentSessionA.token,
      { to_status: "fact_checked" },
      { "x-employee-id": empA.id },
    );
    expect(factCheck.status).toBe(200);
    expect(factCheck.data.storyboard.status).toBe("fact_checked");

    const empApproveSb = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/creator/storyboards/${sb1.data.storyboard.id}/transition`,
      agentSessionA.token,
      { to_status: "approved" },
      { "x-employee-id": empA.id },
    );
    expect(empApproveSb.status).toBe(403);

    const humanApproveSb = await apiJson<{ ok: boolean; storyboard: { status: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/creator/storyboards/${sb1.data.storyboard.id}/transition`,
      ownerTokenA,
      { to_status: "approved" },
    );
    expect(humanApproveSb.status).toBe(200);
    expect(humanApproveSb.data.storyboard.status).toBe("approved");

    const srtRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/creator/storyboards/export.srt`,
        { headers: { authorization: `Bearer ${ownerTokenA}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(srtRes.status).toBe(200);
    const srtText = await srtRes.text();
    expect(srtText).toContain("00:00:00,000 --> 00:00:05,000");
    expect(srtText).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(srtText).not.toContain("<script>");

    const assetRes = await apiJson<{ ok: boolean }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/creator/assets`,
      ownerTokenA,
      {
        asset_type: "font",
        title: "Inter Sans",
        license_name: "SIL OFL 1.1",
        license_url: "https://scripts.sil.org/OFL",
        asset_uri: "r2://assets/inter.woff2",
      },
    );
    expect(assetRes.status).toBe(201);

    // --- 2. COMMERCE: CSV import, mandatory human approval (even with gate flag OFF), publish, formula-safe CSV export ---
    const csvImport = await apiJson<{
      ok: boolean;
      imported_count: number;
      products: Array<{ id: string; sku: string; publish_status: string }>;
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/commerce/products/import-csv`,
      agentSessionA.token,
      {
        csv: [
          "sku,title,description,price_cents,currency",
          "SKU-001,=CMD|'/C calc'!A0,+SUM(1;2) promo,2999,USD",
          "SKU-002,@EVIL_FORMULA,-10% discount item,1500,USD",
        ].join("\n"),
        locale: "en",
        publish_channel: "shopify",
      },
      { "x-employee-id": empA.id },
    );
    expect(csvImport.status).toBe(201);
    expect(csvImport.data.imported_count).toBe(2);
    const prodId = csvImport.data.products[0]!.id;

    // Even when W4_COMMERCE_APPROVAL_GATE_ENABLED="0", unapproved publish MUST fail with 409 APPROVAL_REQUIRED
    const gateOffEnv = w4Env({ W4_COMMERCE_APPROVAL_GATE_ENABLED: "0" });
    const unapprovedPub = await apiJson<{ error: { code: string } }>(
      app,
      gateOffEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/commerce/products/${prodId}/publish`,
      ownerTokenA,
      {},
    );
    expect(unapprovedPub.status).toBe(409);
    expect(unapprovedPub.data.error.code).toBe("APPROVAL_REQUIRED");

    const reqApproval = await apiJson<{ ok: boolean; product: { publish_status: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/commerce/products/${prodId}/request-approval`,
      agentSessionA.token,
      {},
      { "x-employee-id": empA.id },
    );
    expect(reqApproval.status).toBe(200);
    expect(reqApproval.data.product.publish_status).toBe("pending_approval");

    const empApproveProd = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/commerce/products/${prodId}/approve`,
      agentSessionA.token,
      {},
      { "x-employee-id": empA.id },
    );
    expect(empApproveProd.status).toBe(403);

    const humanApproveProd = await apiJson<{ ok: boolean; product: { publish_status: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/commerce/products/${prodId}/approve`,
      ownerTokenA,
      {},
    );
    expect(humanApproveProd.status).toBe(200);
    expect(humanApproveProd.data.product.publish_status).toBe("approved");

    const publishOk = await apiJson<{ ok: boolean; product: { publish_status: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/commerce/products/${prodId}/publish`,
      ownerTokenA,
      {},
    );
    expect(publishOk.status).toBe(200);
    expect(publishOk.data.product.publish_status).toBe("published");

    const csvExportRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/commerce/products/export.csv?channel=shopify`,
        { headers: { authorization: `Bearer ${ownerTokenA}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(csvExportRes.status).toBe(200);
    const csvExportText = await csvExportRes.text();
    expect(csvExportText).toContain("\"'=CMD");
    expect(csvExportText).toContain("\"'+SUM");
    expect(csvExportText).toContain('"\'@EVIL_FORMULA"');
    expect(csvExportText).toContain('"\'-10% discount item"');

    // --- 3. RESEARCH: bad/private citation URL rejected 400, unverified report rejected 409, verified + TOC OK ---
    for (const badUrl of [
      "http://127.0.0.1:8080/internal",
      "https://localhost/admin",
      "http://169.254.169.254/latest/meta-data",
      "ftp://example.com/file.pdf",
      "javascript:alert(1)",
    ]) {
      const badSrc = await apiJson<{ error: { code: string } }>(
        app,
        activeEnv,
        "POST",
        `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/research/sources`,
        ownerTokenA,
        { claim_id: "claim-1", title: "Bad Source", source_url: badUrl },
      );
      expect(badSrc.status).toBe(400);
      expect(badSrc.data.error.code).toBe("INVALID_CITATION_URL");
    }

    const goodSrc = await apiJson<{
      ok: boolean;
      source: { id: string; verification_status: string };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/research/sources`,
      agentSessionA.token,
      {
        claim_id: "claim-1",
        title: "Cloudflare Workers Limits",
        source_url: "https://developers.cloudflare.com/workers/platform/limits/",
        excerpt: "Workers CPU time limits.",
      },
      { "x-employee-id": empA.id },
    );
    expect(goodSrc.status).toBe(201);
    expect(goodSrc.data.source.verification_status).toBe("unverified");

    const unverifiedReport = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/research/reports`,
      ownerTokenA,
      {
        title: "Unverified Report",
        body_md: "# Overview\nTest body",
        source_ids: [goodSrc.data.source.id],
      },
    );
    expect(unverifiedReport.status).toBe(409);
    expect(unverifiedReport.data.error.code).toBe("CITATIONS_REQUIRED");

    const empVerify = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/research/sources/${goodSrc.data.source.id}/verify`,
      agentSessionA.token,
      { status: "verified" },
      { "x-employee-id": empA.id },
    );
    expect(empVerify.status).toBe(403);

    const humanVerify = await apiJson<{ ok: boolean; source: { verification_status: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/research/sources/${goodSrc.data.source.id}/verify`,
      ownerTokenA,
      { status: "verified" },
    );
    expect(humanVerify.status).toBe(200);
    expect(humanVerify.data.source.verification_status).toBe("verified");

    const verifiedReport = await apiJson<{
      ok: boolean;
      report: { citation_count: number; toc: Array<{ level: number; text: string }> };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/research/reports`,
      ownerTokenA,
      {
        title: "Edge Compute Benchmarks",
        body_md: "# Executive Summary\nContent.\n## Methodology\nDetails.",
        source_ids: [goodSrc.data.source.id],
      },
    );
    expect(verifiedReport.status).toBe(201);
    expect(verifiedReport.data.report.citation_count).toBe(1);
    expect(verifiedReport.data.report.toc).toEqual([
      { level: 1, text: "Executive Summary", slug: "executive-summary" },
      { level: 2, text: "Methodology", slug: "methodology" },
    ]);

    // --- 4. SUPPORT: SLA tracking + human approval ---
    const ticketRes = await apiJson<{
      ok: boolean;
      ticket: { id: string; sla_breached: number; approval_status: string };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/support/tickets`,
      ownerTokenA,
      {
        channel: "email",
        requester_ref: "customer@kumiro.example",
        subject: "Invoice question",
        sla_due_at: "2020-01-01T00:00:00.000Z",
      },
    );
    expect(ticketRes.status).toBe(201);
    expect(ticketRes.data.ticket.sla_breached).toBe(1);

    const draftRes = await apiJson<{ ok: boolean; ticket: { draft_reply: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/support/tickets/${ticketRes.data.ticket.id}/draft`,
      agentSessionA.token,
      { draft_reply: "Hello, your invoice is attached." },
      { "x-employee-id": empA.id },
    );
    expect(draftRes.status).toBe(200);

    const empApproveTicket = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/support/tickets/${ticketRes.data.ticket.id}/approve`,
      agentSessionA.token,
      {},
      { "x-employee-id": empA.id },
    );
    expect(empApproveTicket.status).toBe(403);

    const approveTicket = await apiJson<{
      ok: boolean;
      ticket: { approval_status: string; final_reply: string };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/support/tickets/${ticketRes.data.ticket.id}/approve`,
      ownerTokenA,
      {},
    );
    expect(approveTicket.status).toBe(200);
    expect(approveTicket.data.ticket.approval_status).toBe("approved");
    expect(approveTicket.data.ticket.final_reply).toBe("Hello, your invoice is attached.");

    // --- 5. AGENCY: isolated client workspace room + redacted share ref ---
    const clientRes = await apiJson<{
      ok: boolean;
      client: {
        workspace_room_id: string;
        report_share_ref: string;
        report_share_token?: string;
      };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/agency/clients`,
      ownerTokenA,
      { client_name: "Acme North" },
    );
    expect(clientRes.status).toBe(201);
    expect(clientRes.data.client.workspace_room_id).toMatch(/^room_[0-9a-f]{32}$/);
    expect(clientRes.data.client.workspace_room_id).not.toBe(roomA.id);
    expect(clientRes.data.client.report_share_ref).toMatch(/^shr_\*{4}[0-9a-f]{6}$/);
    expect(clientRes.data.client.report_share_token).toBeUndefined();

    // --- 6. EDUCATION: rubric max_score cap + human review ---
    const rubricRes = await apiJson<{ ok: boolean; rubric: { id: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/education/rubrics`,
      ownerTokenA,
      {
        title: "Midterm Essay",
        max_score: 100,
        criteria: [{ name: "Clarity", points: 100 }],
      },
    );
    expect(rubricRes.status).toBe(201);

    const overScoreRes = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/education/submissions`,
      agentSessionA.token,
      {
        rubric_id: rubricRes.data.rubric.id,
        learner_ref: "student@kumiro.example",
        submission_text: "Essay response.",
        draft_score: 105,
      },
      { "x-employee-id": empA.id },
    );
    expect(overScoreRes.status).toBe(400);
    expect(overScoreRes.data.error.code).toBe("SCORE_EXCEEDS_MAX");

    const subRes = await apiJson<{
      ok: boolean;
      submission: { id: string; review_status: string };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/education/submissions`,
      agentSessionA.token,
      {
        rubric_id: rubricRes.data.rubric.id,
        learner_ref: "student@kumiro.example",
        submission_text: "Well-structured essay response.",
        draft_score: 92,
        draft_feedback: "Strong thesis.",
      },
      { "x-employee-id": empA.id },
    );
    expect(subRes.status).toBe(201);

    const reviewRes = await apiJson<{ ok: boolean; submission: { review_status: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/education/submissions/${subRes.data.submission.id}/review`,
      ownerTokenA,
      { decision: "approved" },
    );
    expect(reviewRes.status).toBe(200);
    expect(reviewRes.data.submission.review_status).toBe("approved");

    // --- 7. CROSS-ORG & CROSS-ROOM ISOLATION (404) ---
    const crossOrgInstall = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgB.id}/packs/dev/install`,
      ownerTokenB,
      { room_id: roomA.id },
    );
    expect(crossOrgInstall.status).toBe(404);

    const crossOrgRoomRead = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "GET",
      `/orgs/${orgB.id}/rooms/${roomA.id}/pack-ops/commerce/products`,
      ownerTokenB,
    );
    expect(crossOrgRoomRead.status).toBe(404);

    const crossOrgTokenRead = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "GET",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/commerce/products`,
      ownerTokenB,
    );
    expect(crossOrgTokenRead.status).toBe(401);

    // Cross-room citation in same org must be rejected
    const crossRoomCitation = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${otherRoomA.id}/pack-ops/research/reports`,
      ownerTokenA,
      {
        title: "Cross-room hijack",
        body_md: "# Hijack\nAttempt",
        source_ids: [goodSrc.data.source.id],
      },
    );
    expect(crossRoomCitation.status).toBe(409);
    expect(crossRoomCitation.data.error.code).toBe("CITATIONS_REQUIRED");

    // Cross-room product access returns 404
    const crossRoomProduct = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${otherRoomA.id}/pack-ops/commerce/products/${prodId}/approve`,
      ownerTokenA,
      {},
    );
    expect(crossRoomProduct.status).toBe(404);

    // Org A token cannot access Org B's org/room
    const wrongRoomForOrgB = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "GET",
      `/orgs/${orgB.id}/rooms/${roomB.id}/pack-ops/creator/storyboards`,
      ownerTokenA,
    );
    expect(wrongRoomForOrgB.status).toBe(401);

    // Org A token on Org A path with Org B's room returns 404
    const crossOrgRoomForOrgA = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "GET",
      `/orgs/${orgA.id}/rooms/${roomB.id}/pack-ops/creator/storyboards`,
      ownerTokenA,
    );
    expect(crossOrgRoomForOrgA.status).toBe(404);

    // --- 8. REVIEWER SECURITY & EDGE REGRESSION INVARIANTS (HIGH-1/HIGH-2/MED-4..MED-8) ---
    // HIGH-1: Unjoined employee cannot install a pack into another room in same org
    const unjoinedEmpInstall = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/packs/dev/install`,
      agentSessionA.token,
      { room_id: otherRoomA.id },
      { "x-employee-id": empA.id },
    );
    expect(unjoinedEmpInstall.status).toBe(403);

    // MED-7: Employee cannot create a brand-new room via pack install
    const empCreateRoomInstall = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/packs/dev/install`,
      agentSessionA.token,
      { room_name: "Agent Sneaky Room" },
      { "x-employee-id": empA.id },
    );
    expect(empCreateRoomInstall.status).toBe(403);

    // HIGH-2: Agency clients provisioned in roomA are NOT listed from isolated room `otherRoomA`
    const otherRoomClientsRes = await apiJson<{
      ok: boolean;
      clients: Array<{ client_name: string }>;
    }>(
      app,
      activeEnv,
      "GET",
      `/orgs/${orgA.id}/rooms/${otherRoomA.id}/pack-ops/agency/clients`,
      ownerTokenA,
    );
    expect(otherRoomClientsRes.status).toBe(200);
    expect(otherRoomClientsRes.data.clients).toEqual([]);

    // MED-7: Duplicate agency client slug returns 409 CLIENT_SLUG_TAKEN (never 500)
    const dupClient = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/agency/clients`,
      ownerTokenA,
      { client_name: "Acme North Duplicate", client_slug: "acme-north" },
    );
    expect(dupClient.status).toBe(409);
    expect(dupClient.data.error.code).toBe("CLIENT_SLUG_TAKEN");

    // MED-4: Org viewer granted room_roles='approver' is blocked by workflow.approve scope
    const viewerUser = await store.createHumanUser({ displayName: "Org Viewer" });
    await organizationStub(orgA.id).upsertHumanMember({
      orgId: orgA.id,
      actorType: "human",
      actorId: orgA.createdByUserId,
      targetUserId: viewerUser.id,
      role: "viewer",
    });
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'approver')`,
    )
      .bind(orgA.id, roomA.id, viewerUser.id)
      .run();
    const viewerToken = await issueHumanToken(orgA.id, viewerUser.id);
    const viewerApprove = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/commerce/products/${prodId}/approve`,
      viewerToken,
      {},
    );
    expect(viewerApprove.status).toBe(403);

    // MED-4: Plain human member cannot verify research citations
    const plainMember = await store.createHumanUser({ displayName: "Plain Member" });
    await organizationStub(orgA.id).upsertHumanMember({
      orgId: orgA.id,
      actorType: "human",
      actorId: orgA.createdByUserId,
      targetUserId: plainMember.id,
      role: "member",
    });
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'member')`,
    )
      .bind(orgA.id, roomA.id, plainMember.id)
      .run();
    const plainMemberToken = await issueHumanToken(orgA.id, plainMember.id);
    const memberVerify = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/research/sources/${goodSrc.data.source.id}/verify`,
      plainMemberToken,
      { status: "verified" },
    );
    expect(memberVerify.status).toBe(403);

    // MED-6: Caller output cannot overwrite awaiting_human_approval=true on gated pack steps
    const installCom = await apiJson<{ ok: boolean; installation: { id: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/packs/commerce/install`,
      ownerTokenA,
      { room_id: roomA.id },
    );
    expect(installCom.status).toBe(201);
    const tamperedStep = await apiJson<{
      ok: boolean;
      step_run: { status: string; output: { awaiting_human_approval: boolean } };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/packs/${installCom.data.installation.id}/steps/publish_product/run`,
      ownerTokenA,
      { output: { awaiting_human_approval: false } },
    );
    expect(tamperedStep.status).toBe(201);
    expect(tamperedStep.data.step_run.status).toBe("pending_approval");
    expect(tamperedStep.data.step_run.output.awaiting_human_approval).toBe(true);

    // HIGH-3a & MED-8: Single product create OK, empty CSV price -> 400, unsafe image_url -> 400
    const singleProd = await apiJson<{
      ok: boolean;
      product: { sku: string; publish_status: string };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/commerce/products`,
      ownerTokenA,
      { sku: "SINGLE-1", title: "Single Item", price_cents: 1500 },
    );
    expect(singleProd.status).toBe(201);
    expect(singleProd.data.product.publish_status).toBe("draft");

    const emptyPriceCsv = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/commerce/products/import-csv`,
      ownerTokenA,
      { csv: "sku,title,price_cents\nSKU-EMPTY,Missing Price," },
    );
    expect(emptyPriceCsv.status).toBe(400);

    const badImgCsv = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${orgA.id}/rooms/${roomA.id}/pack-ops/commerce/products/import-csv`,
      ownerTokenA,
      { csv: "sku,title,price_cents,image_url\nSKU-XSS,Bad Image,1000,javascript:alert(1)" },
    );
    expect(badImgCsv.status).toBe(400);
  });

  it("[H-01] blocks slashless/private/IPv6-mapped SSRF URLs across Research, Commerce, and Creator while persisting normalized URLs", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W4 H01 SSRF Audit Org");
    const room = await store.createRoom(org.id, { name: "SSRF Guard Room", departmentId: null });
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = w4Env();

    const ssrfPayloads = [
      "http:127.0.0.1",
      "http:/127.0.0.1",
      "http:///127.0.0.1",
      "http://127.0.0.1",
      "http://127.0.0.1:8080/api",
      "http://10.0.0.5/secret",
      "http://172.16.0.1/internal",
      "http://192.168.1.10/router",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/loopback",
      "http://[fc00::1]/ula",
      "http://[fe80::1]/link-local",
      "http://[::ffff:127.0.0.1]/mapped",
      "http://[::ffff:7f00:1]/mapped-hex",
      "https://internal.local/admin",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://localhost/health",
      "https://user:pass@example.com/resource",
    ];

    for (const badUrl of ssrfPayloads) {
      expect(validateCitationUrl(badUrl).ok).toBe(false);

      const resSrc = await apiJson<{ error: { code: string } }>(
        app,
        activeEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/pack-ops/research/sources`,
        ownerAuth,
        { claim_id: "ssrf-check", title: "Blocked Citation", source_url: badUrl },
      );
      expect(resSrc.status).toBe(400);
      expect(resSrc.data.error.code).toBe("INVALID_CITATION_URL");

      const comProd = await apiJson<{ error: { code: string } }>(
        app,
        activeEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/pack-ops/commerce/products`,
        ownerAuth,
        { sku: "SKU-SSRF", title: "Blocked Product", price_cents: 1000, image_url: badUrl },
      );
      expect(comProd.status).toBe(400);

      const comCsv = await apiJson<{ error: { code: string } }>(
        app,
        activeEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/pack-ops/commerce/products/import-csv`,
        ownerAuth,
        { csv: `sku,title,price_cents,image_url\nSKU-CSV-SSRF,Blocked CSV,1000,${badUrl}` },
      );
      expect(comCsv.status).toBe(400);

      const creAsset = await apiJson<{ error: { code: string } }>(
        app,
        activeEnv,
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/pack-ops/creator/assets`,
        ownerAuth,
        {
          asset_type: "image",
          title: "Blocked Asset",
          license_name: "CC-BY-4.0",
          license_url: badUrl,
          asset_uri: "r2://assets/blocked.png",
        },
      );
      expect(creAsset.status).toBe(400);
    }

    // DNS-rebinding helper rejects domains resolving to private IPs and accepts public IPs
    const privateDnsFetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ Answer: [{ type: 1, data: "127.0.0.1" }] }), {
        status: 200,
        headers: { "content-type": "application/dns-json" },
      });
    const publicDnsFetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }), {
        status: 200,
        headers: { "content-type": "application/dns-json" },
      });
    expect(
      (await resolveAndValidateCitationUrl("https://rebind.kumiro.example/doc", privateDnsFetcher))
        .ok,
    ).toBe(false);
    expect(
      await resolveAndValidateCitationUrl("HTTP://EXAMPLE.COM/Docs/Guide", publicDnsFetcher),
    ).toEqual({ ok: true, url: "http://example.com/Docs/Guide" });

    // Valid public URLs are accepted and persisted in normalized URL form across all 4 endpoints
    const srcCreated = await apiJson<{ ok: boolean; source: { source_url: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/pack-ops/research/sources`,
      ownerAuth,
      {
        claim_id: "norm-1",
        title: "Normalized Source",
        source_url: "HTTPS://EXAMPLE.COM:443/Path/To/Paper?ref=1",
      },
    );
    expect(srcCreated.status).toBe(201);
    expect(srcCreated.data.source.source_url).toBe("https://example.com/Path/To/Paper?ref=1");

    const prodCreated = await apiJson<{ ok: boolean; product: { image_url: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/pack-ops/commerce/products`,
      ownerAuth,
      {
        sku: "NORM-PROD-1",
        title: "Normalized Product",
        price_cents: 2500,
        image_url: "HTTP://CDN.EXAMPLE.COM:80/images/hero.png",
      },
    );
    expect(prodCreated.status).toBe(201);
    expect(prodCreated.data.product.image_url).toBe("http://cdn.example.com/images/hero.png");

    const csvCreated = await apiJson<{
      ok: boolean;
      products: Array<{ sku: string; image_url: string }>;
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/pack-ops/commerce/products/import-csv`,
      ownerAuth,
      {
        csv: "sku,title,price,image_url\nNORM-CSV-1,CSV Normalized,19.99,HTTPS://ASSETS.EXAMPLE.COM/catalog/item.webp",
      },
    );
    expect(csvCreated.status).toBe(201);
    const csvProd = csvCreated.data.products.find((p) => p.sku === "NORM-CSV-1");
    expect(csvProd?.image_url).toBe("https://assets.example.com/catalog/item.webp");

    const assetCreated = await apiJson<{ ok: boolean; asset: { license_url: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/pack-ops/creator/assets`,
      ownerAuth,
      {
        asset_type: "font",
        title: "Normalized Font",
        license_name: "OFL",
        license_url: "HTTPS://SCRIPTS.SIL.ORG/OFL",
        asset_uri: "r2://assets/ofl.woff2",
      },
    );
    expect(assetCreated.status).toBe(201);
    expect(assetCreated.data.asset.license_url).toBe("https://scripts.sil.org/OFL");
  });

  it("[H-09] preserves 100% Shopify & TikTok Shop CSV round-trip fidelity, multi-locale rows, unquoted inch quotes, and strict price parsing", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W4 H09 CSV Roundtrip Org");
    const sourceRoom = await store.createRoom(org.id, {
      name: "Catalog Source Room",
      departmentId: null,
    });
    const shopifyImportRoom = await store.createRoom(org.id, {
      name: "Shopify Roundtrip Room",
      departmentId: null,
    });
    const tiktokImportRoom = await store.createRoom(org.id, {
      name: "TikTok Roundtrip Room",
      departmentId: null,
    });
    const externalCsvRoom = await store.createRoom(org.id, {
      name: "External Aliases Room",
      departmentId: null,
    });
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = w4Env();

    // Direct parser checks for unquoted mid-field quotes and strict integer/decimal prices
    const rawUnquotedInchRows = parseCsvRecords(
      [
        "sku,title,description,price,locale,publish_channel,currency,image_url",
        'SKU-SLEEVE-15,15" Laptop Sleeve,Fits 15" pro notebooks,29.99,en,shopify,USD,https://cdn.example.com/sleeve-en.png',
        'SKU-SLEEVE-15,Túi chống sốc 15",Vải dày cho máy 15",750000,vi,tiktok_shop,VND,https://cdn.example.com/sleeve-vi.png',
        'SKU-SLEEVE-15,15" スリーブケース,15" ノート対応,4500.5,ja,custom,JPY,https://cdn.example.com/sleeve-ja.png',
      ].join("\n"),
    );
    expect(rawUnquotedInchRows).toHaveLength(4);
    expect(rawUnquotedInchRows[1]?.[1]).toBe('15" Laptop Sleeve');
    expect(parseStrictCsvPriceCents("29.99", "decimal")).toBe(2999);
    expect(parseStrictCsvPriceCents("19.9", "decimal")).toBe(1990);
    expect(parseStrictCsvPriceCents("0x10", "cents")).toBeNull();
    expect(parseStrictCsvPriceCents("12.345", "decimal")).toBeNull();
    expect(parseStrictCsvPriceCents("-5.00", "decimal")).toBeNull();

    // Reject malformed price tokens via HTTP 400 INVALID_CSV
    for (const badPrice of ["0x10", "12.345", "-5.00", "NaN", "1e4"]) {
      const badPriceRes = await apiJson<{ error: { code: string } }>(
        app,
        activeEnv,
        "POST",
        `/orgs/${org.id}/rooms/${sourceRoom.id}/pack-ops/commerce/products/import-csv`,
        ownerAuth,
        { csv: `sku,title,price\nSKU-BAD,Bad Price,${badPrice}` },
      );
      expect(badPriceRes.status).toBe(400);
      expect(badPriceRes.data.error.code).toBe("INVALID_CSV");
    }

    // Import multi-locale (en/vi/ja) catalog with unquoted 15" inch marks in titles & descriptions
    const seedCsv = [
      "sku,title,description,price,locale,publish_channel,currency,image_url",
      'SKU-SLEEVE-15,15" Laptop Sleeve,Fits 15" pro notebooks,29.99,en,shopify,USD,https://cdn.example.com/sleeve-en.png',
      'SKU-SLEEVE-15,Túi chống sốc 15",Vải dày cho máy 15",7500.00,vi,tiktok_shop,VND,https://cdn.example.com/sleeve-vi.png',
      'SKU-SLEEVE-15,15" スリーブケース,15" ノート対応,4500.5,ja,custom,JPY,https://cdn.example.com/sleeve-ja.png',
      'SKU-STAND-27,27" Monitor Stand,Heavy duty 27" riser,89.95,en,shopify,USD,https://cdn.example.com/stand-en.png',
    ].join("\n");

    const seedRes = await apiJson<{
      ok: boolean;
      imported_count: number;
      products: Array<{
        sku: string;
        title: string;
        description: string;
        price_cents: number;
        currency: string;
        image_url: string | null;
        locale: string;
        publish_channel: string;
      }>;
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${sourceRoom.id}/pack-ops/commerce/products/import-csv`,
      ownerAuth,
      { csv: seedCsv },
    );
    expect(seedRes.status).toBe(201);
    expect(seedRes.data.imported_count).toBe(4);
    expect(seedRes.data.products).toHaveLength(4);

    const normalizeCatalog = (
      items: Array<{
        sku: string;
        title: string;
        description: string;
        price_cents: number;
        currency: string;
        image_url: string | null;
        locale: string;
        publish_channel: string;
      }>,
    ) =>
      [...items]
        .map((p) => ({
          sku: p.sku,
          title: p.title,
          description: p.description,
          price_cents: p.price_cents,
          currency: p.currency,
          image_url: p.image_url,
          locale: p.locale,
          publish_channel: p.publish_channel,
        }))
        .sort((a, b) => `${a.sku}:${a.locale}`.localeCompare(`${b.sku}:${b.locale}`));

    const expectedCatalog = normalizeCatalog(seedRes.data.products);

    // 1. Export Shopify CSV and import directly back into shopifyImportRoom
    const shopifyExportRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${sourceRoom.id}/pack-ops/commerce/products/export.csv?channel=shopify`,
        { headers: { authorization: `Bearer ${ownerAuth}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(shopifyExportRes.status).toBe(200);
    const shopifyCsv = await shopifyExportRes.text();

    const shopifyReimport = await apiJson<{
      ok: boolean;
      imported_count: number;
      products: typeof seedRes.data.products;
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${shopifyImportRoom.id}/pack-ops/commerce/products/import-csv`,
      ownerAuth,
      { csv: shopifyCsv },
    );
    expect(shopifyReimport.status).toBe(201);
    expect(shopifyReimport.data.imported_count).toBe(4);
    expect(normalizeCatalog(shopifyReimport.data.products)).toEqual(expectedCatalog);

    // 2. Export TikTok Shop CSV and import directly back into tiktokImportRoom
    const tiktokExportRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${sourceRoom.id}/pack-ops/commerce/products/export.csv?channel=tiktok_shop`,
        { headers: { authorization: `Bearer ${ownerAuth}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(tiktokExportRes.status).toBe(200);
    const tiktokCsv = await tiktokExportRes.text();

    const tiktokReimport = await apiJson<{
      ok: boolean;
      imported_count: number;
      products: typeof seedRes.data.products;
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${tiktokImportRoom.id}/pack-ops/commerce/products/import-csv`,
      ownerAuth,
      { csv: tiktokCsv },
    );
    expect(tiktokReimport.status).toBe(201);
    expect(tiktokReimport.data.imported_count).toBe(4);
    expect(normalizeCatalog(tiktokReimport.data.products)).toEqual(expectedCatalog);

    // 3. External TikTok Shop & Shopify header auto-detection when Publish Channel / Locale columns are omitted
    const extTiktok = await apiJson<{
      ok: boolean;
      products: Array<{ sku: string; publish_channel: string; locale: string }>;
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${externalCsvRoom.id}/pack-ops/commerce/products/import-csv`,
      ownerAuth,
      {
        csv: "SKU,Product Name,Description,Price,Currency,Image URL\nEXT-TT-1,Ring Light,Studio LED,34.50,USD,https://cdn.example.com/light.png",
        default_locale: "vi",
      },
    );
    expect(extTiktok.status).toBe(201);
    expect(extTiktok.data.products[0]).toMatchObject({
      sku: "EXT-TT-1",
      publish_channel: "tiktok_shop",
      locale: "vi",
    });
  });

  it("[M-05] & [M-06] resets rejected Support drafts to pending for inline approval and collapses whitespace-only lines in Creator SRT", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W4 M05 M06 Org");
    const room = await store.createRoom(org.id, { name: "Support & SRT Room", departmentId: null });
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const emp = await hireAuthorizedEmployee(store, org, "Support Triage Bot");
    await store.addRoomMember(org.id, room.id, emp.id);
    const empSession = await openBrowserSession(org, emp.id);
    const activeEnv = w4Env();

    // [M-05] Create ticket -> reject -> approve fails 409 -> revise via /draft -> resets to pending -> /approve with inline final_reply succeeds
    const createdTicket = await apiJson<{
      ok: boolean;
      ticket: { id: string; approval_status: string };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/pack-ops/support/tickets`,
      ownerAuth,
      {
        channel: "slack",
        requester_ref: "vip@kumiro.example",
        subject: "Refund status inquiry",
        draft_reply: "Initial draft needing revision.",
      },
    );
    expect(createdTicket.status).toBe(201);
    const ticketId = createdTicket.data.ticket.id;

    const rejectedTicket = await apiJson<{
      ok: boolean;
      ticket: { approval_status: string; approved_by: string | null };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/pack-ops/support/tickets/${ticketId}/reject`,
      ownerAuth,
      {},
    );
    expect(rejectedTicket.status).toBe(200);
    expect(rejectedTicket.data.ticket.approval_status).toBe("rejected");
    expect(rejectedTicket.data.ticket.approved_by).toBe(org.createdByUserId);

    const blockedApprove = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/pack-ops/support/tickets/${ticketId}/approve`,
      ownerAuth,
      { final_reply: "Should not approve while rejected" },
    );
    expect(blockedApprove.status).toBe(409);
    expect(blockedApprove.data.error.code).toBe("INVALID_STATE");

    const revisedDraft = await apiJson<{
      ok: boolean;
      ticket: { approval_status: string; approved_by: string | null; draft_reply: string };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/pack-ops/support/tickets/${ticketId}/draft`,
      empSession.token,
      { draft_reply: "Revised polite refund timeline response." },
      { "x-employee-id": emp.id },
    );
    expect(revisedDraft.status).toBe(200);
    expect(revisedDraft.data.ticket.approval_status).toBe("pending");
    expect(revisedDraft.data.ticket.approved_by).toBeNull();
    expect(revisedDraft.data.ticket.draft_reply).toBe("Revised polite refund timeline response.");

    const approvedTicket = await apiJson<{
      ok: boolean;
      ticket: { approval_status: string; final_reply: string; approved_by: string };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/pack-ops/support/tickets/${ticketId}/approve`,
      ownerAuth,
      { final_reply: "Final human-edited refund confirmation sent." },
    );
    expect(approvedTicket.status).toBe(200);
    expect(approvedTicket.data.ticket.approval_status).toBe("approved");
    expect(approvedTicket.data.ticket.final_reply).toBe(
      "Final human-edited refund confirmation sent.",
    );
    expect(approvedTicket.data.ticket.approved_by).toBe(org.createdByUserId);

    // [M-06] escapeSrtText collapses \n   \n and \r\n\t\r\n so whitespace-only lines never split an SRT cue
    expect(escapeSrtText("Intro line\n   \nSecond line\r\n\t \r\n\nThird line")).toBe(
      "Intro line\nSecond line\nThird line",
    );

    const sbScene = await apiJson<{ ok: boolean }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/pack-ops/creator/storyboards`,
      ownerAuth,
      {
        title: "Whitespace Cue Scene",
        scene_no: 1,
        speaker: "Narrator",
        dialogue: "First line\n   \nSecond line\r\n\t\r\nThird line",
        duration_sec: 6,
      },
    );
    expect(sbScene.status).toBe(201);

    const srtRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/pack-ops/creator/storyboards/export.srt`,
        { headers: { authorization: `Bearer ${ownerAuth}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(srtRes.status).toBe(200);
    const srtBody = await srtRes.text();
    expect(srtBody.trim().split(/\n\n+/)).toHaveLength(1);
    expect(srtBody).toContain("Narrator: First line\nSecond line\nThird line");
    expect(srtBody).not.toMatch(/\n[ \t]+\n/);
  });

  it("[H-07.2] & [M-08] enforces Agency room quota, non-admin hub listing with hub_room_id & report-preview, engine RBAC/idempotency/kill-switch/notes, and room/org deletion cleanup", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W4 Agency & Lifecycle Org");
    const hubRoom = await store.createRoom(org.id, { name: "Agency Hub Room", departmentId: null });
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = w4Env();

    // Non-admin human operators A and B in hubRoom
    const operatorA = await store.createHumanUser({ displayName: "Agency Operator A" });
    const operatorB = await store.createHumanUser({ displayName: "Agency Operator B" });
    for (const user of [operatorA, operatorB]) {
      await organizationStub(org.id).upsertHumanMember({
        orgId: org.id,
        actorType: "human",
        actorId: org.createdByUserId,
        targetUserId: user.id,
        role: "member",
      });
      await env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'human', ?, 'member')`,
      )
        .bind(org.id, hubRoom.id, user.id)
        .run();
    }
    const operatorAAuth = await issueHumanToken(org.id, operatorA.id);
    const operatorBAuth = await issueHumanToken(org.id, operatorB.id);

    // [M-08] Non-admin operator A provisions an Agency client from hubRoom and lists it back with hub_room_id
    const createdClient = await apiJson<{
      ok: boolean;
      client: {
        id: string;
        hub_room_id: string | null;
        workspace_room_id: string;
        has_report_share: boolean;
        report_share_ref: string;
      };
      report_view_code: string;
      report_share_url: string;
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${hubRoom.id}/pack-ops/agency/clients`,
      operatorAAuth,
      {
        client_name: " Horizon Retail ",
        content_calendar: [{ week: 1, deliverable: "Launch Reel" }],
      },
    );
    expect(createdClient.status).toBe(201);
    expect(createdClient.data.client.hub_room_id).toBe(hubRoom.id);
    expect(createdClient.data.client.has_report_share).toBe(true);
    expect(createdClient.data.report_view_code).toMatch(/^shr_[0-9a-f]{32}$/);
    expect(createdClient.data.report_share_url).toContain("/report-preview?code=");

    const operatorAList = await apiJson<{
      ok: boolean;
      clients: Array<{ id: string; hub_room_id: string | null; has_report_share: boolean }>;
    }>(
      app,
      activeEnv,
      "GET",
      `/orgs/${org.id}/rooms/${hubRoom.id}/pack-ops/agency/clients`,
      operatorAAuth,
    );
    expect(operatorAList.status).toBe(200);
    expect(operatorAList.data.clients).toHaveLength(1);
    expect(operatorAList.data.clients[0]).toMatchObject({
      id: createdClient.data.client.id,
      hub_room_id: hubRoom.id,
      has_report_share: true,
    });

    // Unassigned non-admin operator B in hubRoom cannot see operator A's isolated client
    const operatorBList = await apiJson<{ ok: boolean; clients: unknown[] }>(
      app,
      activeEnv,
      "GET",
      `/orgs/${org.id}/rooms/${hubRoom.id}/pack-ops/agency/clients`,
      operatorBAuth,
    );
    expect(operatorBList.status).toBe(200);
    expect(operatorBList.data.clients).toEqual([]);

    // One-time report_view_code unlocks read-only report-preview; wrong code returns 403
    const validPreview = await app.fetch(
      new Request(`https://placeholder-api.test${createdClient.data.report_share_url}`),
      activeEnv,
      ctx,
    );
    expect(validPreview.status).toBe(200);
    const previewData = (await validPreview.json()) as {
      ok: boolean;
      report_preview: { client_id: string; hub_room_id: string };
    };
    expect(previewData.report_preview.client_id).toBe(createdClient.data.client.id);
    expect(previewData.report_preview.hub_room_id).toBe(hubRoom.id);

    const wrongPreview = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${hubRoom.id}/pack-ops/agency/clients/${createdClient.data.client.id}/report-preview?code=shr_00000000000000000000000000000000`,
      ),
      activeEnv,
      ctx,
    );
    expect(wrongPreview.status).toBe(403);

    // [H-07.2] Free plan (canonical limit=3 active rooms, M1 T013 / 0131) allows 3rd room and blocks 4th with 402 PLAN_LIMIT_REACHED
    const billingOnEnv = w4Env({ BILLING_ENABLED: "1" });
    const thirdClient = await apiJson<{ client: { id: string } }>(
      app,
      billingOnEnv,
      "POST",
      `/orgs/${org.id}/rooms/${hubRoom.id}/pack-ops/agency/clients`,
      ownerAuth,
      { client_name: "Third Allowed Client" },
    );
    expect(thirdClient.status).toBe(201);
    const overQuotaClient = await apiJson<{ error: { code: string; resource: string } }>(
      app,
      billingOnEnv,
      "POST",
      `/orgs/${org.id}/rooms/${hubRoom.id}/pack-ops/agency/clients`,
      ownerAuth,
      { client_name: "Over Quota Client" },
    );
    expect(overQuotaClient.status).toBe(402);
    expect(overQuotaClient.data.error.code).toBe("PLAN_LIMIT_REACHED");
    expect(overQuotaClient.data.error.resource).toBe("rooms");

    // Custom pack overwrite RBAC: operatorA creates custom pack; operatorB blocked 403; operatorA & owner succeed
    const customUploadA = await apiJson<{ ok: boolean }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/packs/custom`,
      operatorAAuth,
      CUSTOM_LEGAL_PACK,
    );
    expect(customUploadA.status).toBe(201);

    const hijackOverwriteB = await apiJson<{ error: { code: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/packs/custom`,
      operatorBAuth,
      { ...CUSTOM_LEGAL_PACK, version: "1.1.0" },
    );
    expect(hijackOverwriteB.status).toBe(403);
    expect(hijackOverwriteB.data.error.code).toBe("FORBIDDEN");

    const authorUpdateA = await apiJson<{ ok: boolean; pack: { version: string } }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/packs/custom`,
      operatorAAuth,
      { ...CUSTOM_LEGAL_PACK, version: "1.1.0" },
    );
    expect(authorUpdateA.status).toBe(201);
    expect(authorUpdateA.data.pack.version).toBe("1.1.0");

    // Idempotent pack install into hubRoom returns 200 deduplicated=true without duplicating tasks
    const firstInstall = await apiJson<{
      ok: boolean;
      installation: { id: string };
      scaffolded_tasks: unknown[];
    }>(app, activeEnv, "POST", `/orgs/${org.id}/packs/legal-contract-review/install`, ownerAuth, {
      room_id: hubRoom.id,
    });
    expect(firstInstall.status).toBe(201);
    expect(firstInstall.data.scaffolded_tasks).toHaveLength(2);

    const secondInstall = await apiJson<{
      ok: boolean;
      deduplicated: boolean;
      installation: { id: string };
      scaffolded_tasks: unknown[];
    }>(app, activeEnv, "POST", `/orgs/${org.id}/packs/legal-contract-review/install`, ownerAuth, {
      room_id: hubRoom.id,
    });
    expect(secondInstall.status).toBe(200);
    expect(secondInstall.data.deduplicated).toBe(true);
    expect(secondInstall.data.installation.id).toBe(firstInstall.data.installation.id);
    expect(secondInstall.data.scaffolded_tasks).toEqual([]);

    // Step kill-switch recheck: disabling W4_CUSTOM_PACKS_ENABLED blocks step execution with 404 FEATURE_DISABLED
    const killSwitchStep = await apiJson<{ error: { code: string } }>(
      app,
      w4Env({ W4_CUSTOM_PACKS_ENABLED: "0" }),
      "POST",
      `/orgs/${org.id}/rooms/${hubRoom.id}/packs/${firstInstall.data.installation.id}/steps/extract_clauses/run`,
      ownerAuth,
      {},
    );
    expect(killSwitchStep.status).toBe(404);
    expect(killSwitchStep.data.error.code).toBe("FEATURE_DISABLED");

    // Step approval_note persistence (and stripping spoofed caller approval fields)
    const gatedCustomStep = await apiJson<{
      ok: boolean;
      step_run: { id: string; status: string; output: Record<string, unknown> };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${hubRoom.id}/packs/${firstInstall.data.installation.id}/steps/counsel_signoff/run`,
      ownerAuth,
      { output: { approval_note: "spoofed-note", approved_by: "spoofed-user" } },
    );
    expect(gatedCustomStep.status).toBe(201);
    expect(gatedCustomStep.data.step_run.status).toBe("pending_approval");
    expect(gatedCustomStep.data.step_run.output.approval_note).toBeUndefined();

    const approvedCustomStep = await apiJson<{
      ok: boolean;
      step_run: { status: string; output: { approval_note: string; approved_by: string } };
    }>(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${hubRoom.id}/packs/steps/${gatedCustomStep.data.step_run.id}/approve`,
      ownerAuth,
      { note: "Counsel verified liability cap at 12 months." },
    );
    expect(approvedCustomStep.status).toBe(200);
    expect(approvedCustomStep.data.step_run.status).toBe("completed");
    expect(approvedCustomStep.data.step_run.output.approval_note).toBe(
      "Counsel verified liability cap at 12 months.",
    );
    expect(approvedCustomStep.data.step_run.output.approved_by).toBe(org.createdByUserId);

    // Seed domain data in client workspace room, archive & purge it via purgeDeletedRooms
    const clientWsId = createdClient.data.client.workspace_room_id;
    await apiJson(app, activeEnv, "POST", `/orgs/${org.id}/packs/commerce/install`, ownerAuth, {
      room_id: clientWsId,
    });
    await apiJson(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${clientWsId}/pack-ops/commerce/products`,
      ownerAuth,
      { sku: "PURGE-SKU-1", title: "Purge Test Item", price_cents: 900 },
    );

    const nowMs = Date.now();
    const expiredDeletedAtMs = nowMs - 31 * 86_400_000;
    await env.DB.prepare(`UPDATE rooms SET status = 'archived', deleted_at_ms = ? WHERE id = ?`)
      .bind(expiredDeletedAtMs, clientWsId)
      .run();

    const purgedCount = await purgeDeletedRooms(w4Env({ V7_GATEWAY_ENABLED: "1" }), nowMs);
    expect(purgedCount).toBeGreaterThanOrEqual(1);

    const purgedRoomRow = await env.DB.prepare(`SELECT id FROM rooms WHERE id = ?`)
      .bind(clientWsId)
      .first();
    expect(purgedRoomRow).toBeNull();
    const purgedAgencyRow = await env.DB.prepare(
      `SELECT id FROM w4_agency_clients WHERE workspace_room_id = ?`,
    )
      .bind(clientWsId)
      .first();
    expect(purgedAgencyRow).toBeNull();

    // executeOrgDeletion cleans up all remaining W4 tables (custom packs, installations, step runs, agency clients, domain rows)
    await apiJson(
      app,
      activeEnv,
      "POST",
      `/orgs/${org.id}/rooms/${hubRoom.id}/pack-ops/agency/clients`,
      ownerAuth,
      { client_name: "Org Deletion Client" },
    );
    const reqIso = new Date(nowMs).toISOString();
    const schedIso = new Date(nowMs + 7 * 86_400_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO org_privacy_policies (
         org_id, message_retention_days, audit_retention_days,
         deletion_requested_at, deletion_scheduled_for, deletion_cancelled_at,
         requested_by_user_id, updated_at
       ) VALUES (?, 365, 365, ?, ?, NULL, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         deletion_requested_at = excluded.deletion_requested_at,
         deletion_scheduled_for = excluded.deletion_scheduled_for,
         deletion_cancelled_at = NULL,
         updated_at = excluded.updated_at`,
    )
      .bind(org.id, reqIso, schedIso, org.createdByUserId, reqIso)
      .run();

    const orgDelResult = await executeOrgDeletion(env.DB, org.id, nowMs + 8 * 86_400_000, env);
    expect(orgDelResult.ok).toBe(true);

    for (const w4Table of [
      "w4_pack_step_runs",
      "w4_pack_installations",
      "w4_custom_pack_manifests",
      "w4_agency_clients",
      "w4_commerce_products",
    ]) {
      const remaining = await env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM ${w4Table} WHERE org_id = ?`,
      )
        .bind(org.id)
        .first<{ cnt: number }>();
      expect(Number(remaining?.cnt ?? 0)).toBe(0);
    }
  });
});
