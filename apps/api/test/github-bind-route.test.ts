import { env, exports } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { registerGitHubBindRoutes } from "../src/github-bind-route";
import { agentStub, organizationStub } from "./helpers";

// Takeover K5: room binding route behind KUMIRO_V14_GITHUB_APP (real D1).

type TestApp = Hono<{ Bindings: Env; Variables: { requestId: string } }>;

interface Company {
  organization: { id: string };
  human: { user_id: string; token: string };
  employees: Array<{ id: string; role: string }>;
  rooms: Array<{ id: string }>;
}

const AT = "2026-12-31T00:00:00.000Z";
const REPO = "octo/shared";

function testApp(flagOn: boolean): { app: TestApp; bindings: Env } {
  const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
  app.use("*", async (c, next) => {
    c.set("requestId", "github_bind_test_01");
    await next();
  });
  registerGitHubBindRoutes(app);
  const bindings = Object.assign(Object.create(env) as Env, {
    KUMIRO_V14_GITHUB_APP: flagOn ? "1" : undefined,
  });
  return { app, bindings };
}

async function provision(key: string): Promise<Company> {
  const response = await exports.default.fetch("https://company.local/local/product-fixture", {
    method: "POST",
    headers: { "x-idempotency-key": key },
  });
  expect(response.status).toBe(201);
  return response.json<Company>();
}

async function linkRepo(orgId: string, installationId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
       VALUES (?, ?, 'octo', ?, NULL)`,
    ).bind(orgId, installationId, AT),
    env.DB.prepare(
      `INSERT INTO org_repos (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
       VALUES (?, ?, ?, 'main', 'test', ?)`,
    ).bind(orgId, REPO, installationId, AT),
  ]);
}

async function call(
  app: TestApp,
  bindings: Env,
  path: string,
  token: string,
  method: "POST" | "DELETE",
  repo: string = REPO,
): Promise<Response> {
  return app.fetch(
    new Request(`https://company.local${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ repo_full_name: repo }),
    }),
    bindings,
  );
}

async function bindingCount(roomId: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM v14_github_room_bindings WHERE room = ? AND repo = ?",
  )
    .bind(roomId, REPO)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

describe("GitHub room binding route (KUMIRO_V14_GITHUB_APP)", () => {
  it("404s when the flag is off, binds idempotently, and unbinds", async () => {
    const company = await provision("github-bind-company-01");
    const orgId = company.organization.id;
    const roomId = company.rooms[0]!.id;
    await linkRepo(orgId, "940001");
    const path = `/orgs/${orgId}/rooms/${roomId}/github/repos`;

    const off = testApp(false);
    expect((await call(off.app, off.bindings, path, company.human.token, "POST")).status).toBe(404);
    expect(await bindingCount(roomId)).toBe(0);

    const on = testApp(true);
    const bound = await call(on.app, on.bindings, path, company.human.token, "POST", "Octo/Shared");
    expect(bound.status).toBe(201);
    expect(await bound.json()).toMatchObject({
      room_id: roomId,
      repo_full_name: REPO,
      bound: true,
    });

    const again = await call(on.app, on.bindings, path, company.human.token, "POST");
    expect(again.status).toBe(200);
    expect(await bindingCount(roomId)).toBe(1);

    const unbound = await call(on.app, on.bindings, path, company.human.token, "DELETE");
    expect(unbound.status).toBe(200);
    expect(await unbound.json()).toMatchObject({ bound: false });
    expect(await bindingCount(roomId)).toBe(0);

    expect((await call(on.app, on.bindings, path, company.human.token, "DELETE")).status).toBe(404);
  });

  it("409s for a repo not linked to the org and 404s for another org's room", async () => {
    const company = await provision("github-bind-company-02");
    const other = await provision("github-bind-company-03");
    const orgId = company.organization.id;
    const roomId = company.rooms[0]!.id;
    const on = testApp(true);

    const unlinked = await call(
      on.app,
      on.bindings,
      `/orgs/${orgId}/rooms/${roomId}/github/repos`,
      company.human.token,
      "POST",
    );
    expect(unlinked.status).toBe(409);
    expect(await bindingCount(roomId)).toBe(0);

    await linkRepo(orgId, "940002");
    const wrongOrgRoom = await call(
      on.app,
      on.bindings,
      `/orgs/${orgId}/rooms/${other.rooms[0]!.id}/github/repos`,
      company.human.token,
      "POST",
    );
    expect(wrongOrgRoom.status).toBe(404);
    expect(await bindingCount(other.rooms[0]!.id)).toBe(0);
  });

  it("forbids non-manager employees", async () => {
    const company = await provision("github-bind-company-04");
    const orgId = company.organization.id;
    const roomId = company.rooms[0]!.id;
    await linkRepo(orgId, "940003");
    const employee = company.employees.find((item) => item.role === "employee")!;
    const issued = await organizationStub(orgId).issueJoinCode({
      orgId,
      actorType: "human",
      actorId: company.human.user_id,
      employeeId: employee.id,
      scopes: ["room.read"],
      ttlSeconds: 600,
    });
    const session = await agentStub(orgId, employee.id).redeem({
      orgId,
      employeeId: employee.id,
      code: issued.code!,
    });
    expect(session.decision).toBe("ALLOW");

    const on = testApp(true);
    const response = await on.app.fetch(
      new Request(`https://company.local/orgs/${orgId}/rooms/${roomId}/github/repos`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          "x-employee-id": employee.id,
          "content-type": "application/json",
        },
        body: JSON.stringify({ repo_full_name: REPO }),
      }),
      on.bindings,
    );
    expect(response.status).toBe(403);
    expect(await bindingCount(roomId)).toBe(0);
  });
});
