import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createStudio, organizationStub } from "./helpers";

describe("POST /auth/switch-workspace & /auth/logout (UX-02)", () => {
  it("issues a fresh org-scoped human session and HttpOnly cookie for another workspace owned by the same user, and denies foreign workspaces", async () => {
    const wsA = await createStudio("Workspace Alpha");
    const wsB = await createStudio("Workspace Beta");
    const foreign = await createStudio("Foreign Studio");

    const ownerStubA = organizationStub(wsA.org.id);
    const humanA = await ownerStubA.issueHumanSession({
      orgId: wsA.org.id,
      actorType: "human",
      actorId: wsA.org.createdByUserId,
      ttlSeconds: 3600,
    });
    if (humanA.decision !== "ALLOW" || !humanA.token) {
      throw new Error(`Failed to issue human session: ${humanA.reason}`);
    }

    // Make wsA's owner also the owner of wsB (simulating one human owning 2 workspaces)
    await env.DB.prepare(`UPDATE organizations SET created_by_user_id = ? WHERE id = ?`)
      .bind(wsA.org.createdByUserId, wsB.org.id)
      .run();

    // Switch from wsA -> wsB
    const switchRes = await exports.default.fetch("https://api.kumiro.test/auth/switch-workspace", {
      method: "POST",
      headers: {
        authorization: `Bearer ${humanA.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from_org_id: wsA.org.id,
        workspace_id: wsB.org.id,
      }),
    });
    expect(switchRes.status).toBe(200);
    const setCookie = switchRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("__Host-kumiro_session=");
    expect(setCookie).toContain("__Host-kumiro_csrf=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");

    const switched = (await switchRes.json()) as {
      workspace_id: string;
      token: string;
      expires_at: string;
    };
    expect(switched.workspace_id).toBe(wsB.org.id);
    expect(switched.token).toMatch(/^hum_[0-9a-f]{64}$/);
    expect(switched.token).not.toBe(humanA.token);

    // Newly issued token works immediately on wsB (no 401 logout!)
    const roomsRes = await exports.default.fetch(
      `https://api.kumiro.test/orgs/${wsB.org.id}/rooms`,
      {
        headers: { authorization: `Bearer ${switched.token}` },
      },
    );
    expect(roomsRes.status).toBe(200);

    // Old session from wsA is revoked immediately on switch-workspace (T019 family rotation)
    const oldRejected = await exports.default.fetch(
      "https://api.kumiro.test/auth/switch-workspace",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${humanA.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from_org_id: wsA.org.id,
          workspace_id: wsB.org.id,
        }),
      },
    );
    expect(oldRejected.status).toBe(401);

    // Switching to a foreign workspace must be denied with 403
    const denied = await exports.default.fetch("https://api.kumiro.test/auth/switch-workspace", {
      method: "POST",
      headers: {
        authorization: `Bearer ${switched.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from_org_id: wsB.org.id,
        workspace_id: foreign.org.id,
      }),
    });
    expect(denied.status).toBe(403);

    // Logout clears the HttpOnly cookie
    const logoutRes = await exports.default.fetch("https://api.kumiro.test/auth/logout", {
      method: "POST",
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
  });
});
