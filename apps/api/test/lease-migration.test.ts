import { createId } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { provisionLocalCompany } from "../src/product-fixture";

const MIGRATION_0018 = `UPDATE leases
SET repo = lower(trim(repo))
WHERE repo <> lower(trim(repo));`;

describe("migration 0018 lease repo normalization", () => {
  it("normalizes legacy repo slugs without changing case-sensitive file paths", async () => {
    const fixture = await provisionLocalCompany(env);
    const leaseId = createId("lse");
    const now = new Date().toISOString();
    const pathsJson = JSON.stringify(["src/CaseSensitive/File.ts"]);

    await env.DB.prepare(
      `INSERT INTO leases (
        id, org_id, room_id, task_id, employee_id, repo, paths_json, status,
        acquired_at, expires_at, released_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
    )
      .bind(
        leaseId,
        fixture.organization.id,
        createId("task"),
        fixture.employees[0]!.id,
        " Acme/DemoApp ",
        pathsJson,
        now,
        now,
      )
      .run();

    try {
      await env.DB.prepare(MIGRATION_0018).run();
      const row = await env.DB.prepare("SELECT repo, paths_json FROM leases WHERE id = ?")
        .bind(leaseId)
        .first<{ repo: string; paths_json: string }>();
      expect(row).toEqual({ repo: "acme/demoapp", paths_json: pathsJson });

      await env.DB.prepare(MIGRATION_0018).run();
      const replayed = await env.DB.prepare("SELECT repo, paths_json FROM leases WHERE id = ?")
        .bind(leaseId)
        .first<{ repo: string; paths_json: string }>();
      expect(replayed).toEqual({ repo: "acme/demoapp", paths_json: pathsJson });
    } finally {
      await env.DB.prepare("DELETE FROM leases WHERE id = ?").bind(leaseId).run();
    }
  });
});
