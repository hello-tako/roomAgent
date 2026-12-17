import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { isDeployedWorktreeEnv } from "../src/v9-cloud-worktrees";
import {
  SandboxRuntimeUnconfiguredError,
  createSandboxAdapter,
  type CfSandboxBinding,
} from "../src/w2-sandbox-adapter";
import { createStudio, organizationStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function makeSandboxEnv(overrides: Record<string, unknown> = {}): Env {
  const base: Record<string, unknown> = {
    ...env,
    W2_CF_SANDBOX_ENABLED: "1",
    V9_STARTER_AGENT_ENABLED: "1",
    V9_CLOUD_WORKTREES_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
    OAUTH_ENABLED: "1",
    ACCESS_TEAM_DOMAIN: "",
    ACCESS_AUD: "",
    ...overrides,
  };
  return base as unknown as Env;
}

async function issueOwnerToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) throw new Error("Failed to issue owner token");
  return issued.token;
}

describe("T010: sandbox and worktree runtime fail-closed before paywall", () => {
  it("treats unset, blank, and non-local ENV values as deployed", () => {
    for (const deployed of [
      "prod-kumiro",
      "staging-kumiro",
      "production",
      "staging",
      "dark",
      "dev",
      "Dev",
      "",
      "   ",
    ]) {
      expect(isDeployedWorktreeEnv({ ENV: deployed } as unknown as Env), `ENV=${deployed}`).toBe(
        true,
      );
    }
    expect(isDeployedWorktreeEnv({} as Env)).toBe(true);
    expect(isDeployedWorktreeEnv({ ...env, ENV: undefined } as unknown as Env)).toBe(true);
    expect(isDeployedWorktreeEnv({ ...env, ENV: "" } as unknown as Env)).toBe(true);
    expect(
      isDeployedWorktreeEnv({
        ENV: "local",
        ENVIRONMENT: "production",
      } as unknown as Env),
    ).toBe(true);
    expect(
      isDeployedWorktreeEnv({
        TEST_MIGRATIONS: [],
        BOOTSTRAP_LOCAL_HARNESS: "vitest",
        STAGING_RUNTIME: "cloudflare",
      } as unknown as Env),
    ).toBe(true);

    for (const local of ["local", "test", "development", "vitest", "LOCAL"]) {
      expect(isDeployedWorktreeEnv({ ENV: local } as unknown as Env), `ENV=${local}`).toBe(false);
    }
    expect(isDeployedWorktreeEnv({ ENV: "local", ENVIRONMENT: "" } as unknown as Env)).toBe(false);
  });

  it("throws SandboxRuntimeUnconfiguredError in deployed env when CF_SANDBOX is missing or invalid", () => {
    for (const envCase of [
      { ENV: "prod-kumiro" },
      { ENV: "staging-kumiro" },
      { ENV: "" },
      {},
      { ENV: "prod-kumiro", CF_SANDBOX: {} },
    ]) {
      expect(() => createSandboxAdapter(envCase as unknown as Env)).toThrow(
        SandboxRuntimeUnconfiguredError,
      );
    }

    const binding: CfSandboxBinding = {
      exec: async () => ({ exitCode: 0, stdout: "ok" }),
    };
    expect(
      createSandboxAdapter({ ENV: "prod-kumiro", CF_SANDBOX: binding } as unknown as Env)
        .adapterName,
    ).toBe("cloudflare_sandbox");
  });

  it("returns 503 SANDBOX_RUNTIME_UNCONFIGURED before paywall for Free orgs and never executes mock commands", async () => {
    const { store, org } = await createStudio("T010 Sandbox FailClosed");
    const room = await store.createRoom(org.id, { name: "sandbox-room", departmentId: null });
    const token = await issueOwnerToken(org.id, org.createdByUserId);

    for (const deployedEnv of ["prod-kumiro", "staging-kumiro", "", "   ", undefined]) {
      const reqEnv = makeSandboxEnv({
        ENV: deployedEnv,
        CF_SANDBOX: undefined,
        CF_WORKTREE_CONTAINER: undefined,
      });

      // Default sandbox run
      const defaultRes = await worker.fetch(
        new Request(`https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/sandbox/runs`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ command: "echo hello" }),
        }),
        reqEnv,
        ctx,
      );
      expect(defaultRes.status, `default ENV=${String(deployedEnv)}`).toBe(503);
      const defaultBody = (await defaultRes.json()) as { error: { code: string } };
      expect(defaultBody.error.code).toBe("SANDBOX_RUNTIME_UNCONFIGURED");

      // cloud_worktree mode on Free-plan org must return 503 BEFORE 402 PLAN_UPGRADE_REQUIRED
      const worktreeModeRes = await worker.fetch(
        new Request(`https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/sandbox/runs`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ command: "npm test", backend: "cloud_worktree" }),
        }),
        reqEnv,
        ctx,
      );
      expect(worktreeModeRes.status, `cloud_worktree ENV=${String(deployedEnv)}`).toBe(503);
      const worktreeModeBody = (await worktreeModeRes.json()) as { error: { code: string } };
      expect(worktreeModeBody.error.code).toBe("SANDBOX_RUNTIME_UNCONFIGURED");

      // POST /worktrees on Free-plan org must return 503 WORKTREE_RUNTIME_UNCONFIGURED BEFORE 402
      const worktreeCreateRes = await worker.fetch(
        new Request(`https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/worktrees`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            repo_slug: "hello-tako/roomagent",
            branch_name: "feat/check-order",
            command: "echo hi",
          }),
        }),
        reqEnv,
        ctx,
      );
      expect(worktreeCreateRes.status, `POST /worktrees ENV=${String(deployedEnv)}`).toBe(503);
      const worktreeCreateBody = (await worktreeCreateRes.json()) as { error: { code: string } };
      expect(worktreeCreateBody.error.code).toBe("WORKTREE_RUNTIME_UNCONFIGURED");

      // POST /worktrees/:id/rerun on Free-plan org must also return 503 BEFORE 402
      const rerunRes = await worker.fetch(
        new Request(
          `https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/worktrees/wkt_${"0".repeat(32)}/rerun`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({}),
          },
        ),
        reqEnv,
        ctx,
      );
      expect(rerunRes.status, `POST /worktrees/:id/rerun ENV=${String(deployedEnv)}`).toBe(503);
      const rerunBody = (await rerunRes.json()) as { error: { code: string } };
      expect(rerunBody.error.code).toBe("WORKTREE_RUNTIME_UNCONFIGURED");
    }

    // Confirm zero mock sandbox or worktree runs were persisted
    const sandboxCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM sandbox_execution_runs WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, room.id)
      .first<{ cnt: number }>();
    expect(sandboxCount?.cnt ?? 0).toBe(0);

    const worktreeCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM v9_cloud_worktrees WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, room.id)
      .first<{ cnt: number }>();
    expect(worktreeCount?.cnt ?? 0).toBe(0);
  });

  it("allows CF_SANDBOX in deployed env (enforcing 402 only when configured) and preserves local mock env", async () => {
    const { store, org } = await createStudio("T010 Sandbox Configured");
    const room = await store.createRoom(org.id, { name: "sandbox-ok", departmentId: null });
    const token = await issueOwnerToken(org.id, org.createdByUserId);

    const executed: string[] = [];
    const binding: CfSandboxBinding = {
      exec: async (command) => {
        executed.push(command);
        return { exitCode: 0, stdout: `real:${command}` };
      },
    };
    const configuredProdEnv = makeSandboxEnv({
      ENV: "prod-kumiro",
      CF_SANDBOX: binding,
    });

    const okRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/sandbox/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: "pwd" }),
      }),
      configuredProdEnv,
      ctx,
    );
    expect(okRes.status).toBe(201);
    const okBody = (await okRes.json()) as { run: { adapter: string; stdout_excerpt: string } };
    expect(okBody.run.adapter).toBe("cloudflare_sandbox");
    expect(okBody.run.stdout_excerpt).toBe("real:pwd");
    expect(executed).toEqual(["pwd"]);

    // With CF_SANDBOX bound, Free org cloud_worktree hits 402 PLAN_UPGRADE_REQUIRED
    const paywallRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/sandbox/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: "pwd", backend: "cloud_worktree" }),
      }),
      configuredProdEnv,
      ctx,
    );
    expect(paywallRes.status).toBe(402);

    // Local ENV keeps mock runner working without CF_SANDBOX
    const localRes = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/sandbox/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: "pwd" }),
      }),
      makeSandboxEnv({ ENV: "local", CF_SANDBOX: undefined }),
      ctx,
    );
    expect(localRes.status).toBe(201);
    const localBody = (await localRes.json()) as { run: { adapter: string } };
    expect(localBody.run.adapter).toBe("mock");
  });
});
