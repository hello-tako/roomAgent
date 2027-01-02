import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { bindRepoToRoom, listBoundRoomsForEvent } from "../src/github-bind-store";
import { provisionLocalCompany } from "../src/product-fixture";

// Takeover K3: GitHub fan-out resolves rooms through the org's own repo link and installation (real D1).

const ON = { DB: env.DB, KUMIRO_V14_GITHUB_APP: "1" };
const AT = "2026-12-31T00:00:00.000Z";
const REPO = "octo/shared";

async function linkRepo(orgId: string, installationId: string, revoked = false): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
       VALUES (?, ?, 'octo', ?, ?)`,
    ).bind(orgId, installationId, AT, revoked ? AT : null),
    env.DB.prepare(
      `INSERT INTO org_repos (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
       VALUES (?, ?, ?, 'main', 'test', ?)`,
    ).bind(orgId, REPO, installationId, AT),
  ]);
}

async function company() {
  const fixture = await provisionLocalCompany(env);
  return { orgId: fixture.organization.id, roomIds: fixture.rooms.map((r) => r.id) };
}

describe("GitHub room bindings are tenant-scoped (KUMIRO_V14_GITHUB_APP)", () => {
  it("only returns rooms whose org linked the repo under the event's installation", async () => {
    const owner = await company();
    const other = await company();
    await linkRepo(owner.orgId, "910001");
    expect(await bindRepoToRoom(ON, owner.roomIds[0]!, "Octo/Shared", 1)).toBe(REPO);
    // The other org binds the same repo without owning it: it must never receive events.
    expect(await bindRepoToRoom(ON, other.roomIds[0]!, REPO, 2)).toBe(REPO);

    expect(await listBoundRoomsForEvent(ON, "Octo/Shared", "910001")).toEqual([
      { orgId: owner.orgId, roomId: owner.roomIds[0] },
    ]);
    expect(await listBoundRoomsForEvent(ON, REPO, "910002")).toEqual([]);

    // Once the other org links the repo under its own installation, each installation reaches only its org.
    await linkRepo(other.orgId, "910002");
    expect(await listBoundRoomsForEvent(ON, REPO, "910002")).toEqual([
      { orgId: other.orgId, roomId: other.roomIds[0] },
    ]);
    expect(await listBoundRoomsForEvent(ON, REPO, "910001")).toEqual([
      { orgId: owner.orgId, roomId: owner.roomIds[0] },
    ]);
  });

  it("skips revoked installations, archived rooms and suspended orgs", async () => {
    const revoked = await company();
    await linkRepo(revoked.orgId, "920001", true);
    await bindRepoToRoom(ON, revoked.roomIds[0]!, REPO, 1);
    expect(await listBoundRoomsForEvent(ON, REPO, "920001")).toEqual([]);

    const archived = await company();
    await linkRepo(archived.orgId, "920002");
    await bindRepoToRoom(ON, archived.roomIds[0]!, REPO, 1);
    await bindRepoToRoom(ON, archived.roomIds[1]!, REPO, 1);
    await env.DB.prepare("UPDATE rooms SET status = 'archived' WHERE id = ?")
      .bind(archived.roomIds[0])
      .run();
    expect(await listBoundRoomsForEvent(ON, REPO, "920002")).toEqual([
      { orgId: archived.orgId, roomId: archived.roomIds[1] },
    ]);

    await env.DB.prepare("UPDATE organizations SET status = 'suspended' WHERE id = ?")
      .bind(archived.orgId)
      .run();
    expect(await listBoundRoomsForEvent(ON, REPO, "920002")).toEqual([]);
  });

  it("returns nothing when the flag is off or the installation id is malformed", async () => {
    const owner = await company();
    await linkRepo(owner.orgId, "930001");
    await bindRepoToRoom(ON, owner.roomIds[0]!, REPO, 1);
    expect(await listBoundRoomsForEvent({ DB: env.DB }, REPO, "930001")).toEqual([]);
    expect(await listBoundRoomsForEvent(ON, REPO, "930001 OR 1=1")).toEqual([]);
    expect(await listBoundRoomsForEvent(ON, REPO, "")).toEqual([]);
  });
});
