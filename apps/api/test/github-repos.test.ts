import { env, exports } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { GitHubClient } from "../src/github-client";
import { registerControlPlaneRoutes } from "../src/control-plane";
import { agentStub, organizationStub } from "./helpers";

const APP_ID = "31415926";
type TestApp = Hono<{ Bindings: Env; Variables: { requestId: string } }>;

interface Company {
  organization: { id: string; name: string };
  human: { user_id: string; token: string };
  employees: Array<{ id: string; display_name: string; role: string }>;
}

interface ErrorBody {
  error: { code: string };
}

function toPem(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  const base64 = btoa(binary);
  const lines = base64.match(/.{1,64}/g)?.join("\n") ?? base64;
  return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`;
}

async function generatedPrivateKey(): Promise<string> {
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

function testApp(
  fetcher: typeof fetch,
  configured = true,
): {
  app: TestApp;
  bindings: Env;
} {
  const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
  app.use("*", async (c, next) => {
    c.set("requestId", "github_repo_test_01");
    await next();
  });
  registerControlPlaneRoutes(app, (githubEnv) => new GitHubClient(githubEnv, fetcher));
  const bindings = Object.assign(Object.create(env) as Env, {
    GITHUB_APP_ID: configured ? APP_ID : undefined,
    GITHUB_APP_PRIVATE_KEY: configured ? "not-used-by-mock-client" : undefined,
    GITHUB_WEBHOOK_SECRET: configured ? "runtime-generated-test-secret" : undefined,
  });
  return { app, bindings };
}

async function callApp(
  app: TestApp,
  bindings: Env,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return app.fetch(new Request(`https://company.local${path}`, init), bindings);
}

async function provision(key: string): Promise<Company> {
  const response = await exports.default.fetch("https://company.local/local/product-fixture", {
    method: "POST",
    headers: { "x-idempotency-key": key },
  });
  expect(response.status).toBe(201);
  return response.json<Company>();
}

function ownerHeaders(token: string, idempotencyKey?: string): Headers {
  const headers = new Headers({ authorization: `Bearer ${token}` });
  if (idempotencyKey) {
    headers.set("x-idempotency-key", idempotencyKey);
  }
  return headers;
}

async function errorCode(response: Response): Promise<string> {
  return (await response.json<ErrorBody>()).error.code;
}

async function addInstallation(orgId: string, installationId: string, revokedAt: string | null) {
  await env.DB.prepare(
    `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
     VALUES (?, ?, 'hello-tako', ?, ?)`,
  )
    .bind(orgId, installationId, new Date().toISOString(), revokedAt)
    .run();
}

describe("GitHub repository control-plane routes", () => {
  it("verifies same-org active installations against GitHub and audits link/unlink", async () => {
    const company = await provision("github-repo-company-01");
    const other = await provision("github-repo-company-02");
    const installationId = `${Date.now()}101`;
    const otherInstallationId = `${Date.now()}102`;
    const revokedInstallationId = `${Date.now()}103`;
    await addInstallation(company.organization.id, installationId, null);
    await addInstallation(other.organization.id, otherInstallationId, null);
    await addInstallation(company.organization.id, revokedInstallationId, new Date().toISOString());

    const privateKey = await generatedPrivateKey();
    const calls: string[] = [];
    const token = `ghs_test_${crypto.randomUUID()}`;
    const fetcher: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith(`/app/installations/${installationId}/access_tokens`)) {
        return Response.json({ token, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      }
      if (url.endsWith(`/app/installations/${otherInstallationId}/access_tokens`)) {
        return Response.json({ token, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      }
      if (url.endsWith(`/app/installations/${revokedInstallationId}/access_tokens`)) {
        return Response.json({ token, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      }
      return Response.json({ full_name: "hello-tako/roomAgent", default_branch: "main" });
    };
    const { app, bindings } = testApp(fetcher);
    bindings.GITHUB_APP_PRIVATE_KEY = privateKey;
    const root = `/orgs/${company.organization.id}/github/repos`;

    const crossOrg = await callApp(app, bindings, root, {
      method: "POST",
      headers: ownerHeaders(company.human.token, "github-repo-cross-01"),
      body: JSON.stringify({
        installation_id: otherInstallationId,
        repo_full_name: "hello-tako/roomAgent",
      }),
    });
    expect(crossOrg.status).toBe(404);
    expect(await errorCode(crossOrg)).toBe("GITHUB_INSTALLATION_NOT_AVAILABLE");
    expect(calls).toHaveLength(0);

    const revoked = await callApp(app, bindings, root, {
      method: "POST",
      headers: ownerHeaders(company.human.token, "github-repo-revoked1"),
      body: JSON.stringify({
        installation_id: revokedInstallationId,
        repo_full_name: "hello-tako/roomAgent",
      }),
    });
    expect(revoked.status).toBe(404);
    expect(calls).toHaveLength(0);

    const linked = await callApp(app, bindings, root, {
      method: "POST",
      headers: new Headers({
        ...Object.fromEntries(ownerHeaders(company.human.token, "github-repo-link-0001")),
        "content-type": "application/json",
      }),
      body: JSON.stringify({
        installation_id: installationId,
        repo_full_name: "Hello-Tako/RoomAgent",
      }),
    });
    expect(linked.status).toBe(201);
    expect(await linked.json()).toMatchObject({
      repo_full_name: "hello-tako/roomagent",
      installation_id: installationId,
      default_branch: "main",
      linked_by: company.human.user_id,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain(`/app/installations/${installationId}/access_tokens`);
    expect(calls[1]).toBe("GET https://api.github.com/repos/hello-tako/roomagent");

    const repoList = await callApp(app, bindings, root, {
      headers: ownerHeaders(company.human.token),
    });
    expect(repoList.status).toBe(200);
    expect(await repoList.json()).toMatchObject({
      repositories: [
        {
          repo_full_name: "hello-tako/roomagent",
          installation_id: installationId,
          default_branch: "main",
          installation_revoked: 0,
        },
      ],
    });

    const unlinked = await callApp(app, bindings, root, {
      method: "DELETE",
      headers: new Headers({
        ...Object.fromEntries(ownerHeaders(company.human.token, "github-repo-unlink-01")),
        "content-type": "application/json",
      }),
      body: JSON.stringify({ repo_full_name: "hello-tako/roomAgent" }),
    });
    expect(unlinked.status).toBe(200);
    expect(await unlinked.json()).toMatchObject({ unlinked: true });

    const audit = await callApp(app, bindings, `/orgs/${company.organization.id}/audit?limit=50`, {
      headers: ownerHeaders(company.human.token),
    });
    expect(audit.status).toBe(200);
    const auditBody = await audit.json<{
      github_repo_actions: Array<{ action: string; repo_full_name: string }>;
    }>();
    expect(auditBody.github_repo_actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "repo.unlinked",
          repo_full_name: "hello-tako/roomagent",
        }),
        expect.objectContaining({
          action: "repo.linked",
          repo_full_name: "hello-tako/roomagent",
        }),
      ]),
    );
    const remaining = await env.DB.prepare(`SELECT COUNT(*) AS n FROM org_repos WHERE org_id = ?`)
      .bind(company.organization.id)
      .first<{ n: number }>();
    expect(remaining?.n).toBe(0);
  });

  it("requires manager access for repository management", async () => {
    const company = await provision("github-repo-company-03");
    const employee = company.employees.find((item) => item.role === "employee");
    if (!employee) {
      throw new Error("The fixture employee was not created.");
    }
    const orgId = company.organization.id;
    const issued = await organizationStub(orgId).issueJoinCode({
      orgId,
      actorType: "human",
      actorId: company.human.user_id,
      employeeId: employee.id,
      scopes: ["room.read"],
      ttlSeconds: 600,
    });
    expect(issued.decision).toBe("ALLOW");
    if (!issued.code) {
      throw new Error("The employee join code was not issued.");
    }
    const session = await agentStub(orgId, employee.id).redeem({
      orgId,
      employeeId: employee.id,
      code: issued.code,
    });
    expect(session.decision).toBe("ALLOW");
    if (!session.token) {
      throw new Error("The employee session was not created.");
    }
    const { app, bindings } = testApp(async () => {
      throw new Error("GitHub API must not be called for a non-manager.");
    });
    const response = await callApp(app, bindings, `/orgs/${company.organization.id}/github/repos`, {
      headers: new Headers({
        authorization: `Bearer ${session.token}`,
        "x-employee-id": employee.id,
      }),
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("FORBIDDEN");
  });

  it("returns GITHUB_NOT_CONFIGURED before attempting an API request", async () => {
    const company = await provision("github-repo-company-04");
    const { app, bindings } = testApp(async () => {
      throw new Error("Unconfigured GitHub must not make a request.");
    }, false);
    const response = await callApp(app, bindings, `/orgs/${company.organization.id}/github/repos`, {
      method: "POST",
      headers: new Headers({
        ...Object.fromEntries(ownerHeaders(company.human.token, "github-repo-noconfig")),
        "content-type": "application/json",
      }),
      body: JSON.stringify({
        installation_id: "123456789",
        repo_full_name: "hello-tako/roomAgent",
      }),
    });
    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe("GITHUB_NOT_CONFIGURED");
  });
});
