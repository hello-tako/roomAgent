import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { provisionLocalCompany } from "../src/product-fixture";

interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
}

async function mcpCall(
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<{ status: number; json: RpcResponse }> {
  const response = await SELF.fetch("https://example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return { status: response.status, json: (await response.json()) as RpcResponse };
}

describe("M4 console leases endpoint", () => {
  it("lists active leases for a room and rejects unauthenticated requests", async () => {
    const fixture = await provisionLocalCompany(env);
    const orgId = fixture.organization.id;
    const roomId = fixture.rooms[0]!.id;
    const emp = fixture.employees.find(
      (candidate) =>
        fixture.rooms[0]!.member_ids.includes(candidate.id) &&
        !fixture.rooms[1]!.member_ids.includes(candidate.id),
    )!;
    const humanHeaders = { authorization: "Bearer " + fixture.human.token };

    const unauth = await SELF.fetch(`https://example.test/orgs/${orgId}/leases`);
    expect(unauth.status).toBe(401);

    const empDetailRes = await SELF.fetch(
      `https://example.test/orgs/${orgId}/employees/${emp.id}`,
      { headers: humanHeaders },
    );
    const empDetail = (await empDetailRes.json()) as { permissions: string[] };
    const scopes = [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "task.create",
    ].filter((s) => empDetail.permissions.includes(s));

    const joinRes = await SELF.fetch(
      `https://example.test/orgs/${orgId}/employees/${emp.id}/join-codes`,
      {
        method: "POST",
        headers: {
          ...humanHeaders,
          "content-type": "application/json",
          "x-idempotency-key": "m4_leases_join_01",
        },
        body: JSON.stringify({ scopes, ttl_seconds: 600 }),
      },
    );
    expect(joinRes.status).toBe(201);
    const { code } = (await joinRes.json()) as { code: string };

    const joinedRpc = await mcpCall(
      "room_join",
      {
        join_code: code,
        display_name: emp.display_name,
        client: { name: "vitest", version: "1.0.0" },
      },
      {},
    );
    const joined = joinedRpc.json.result?.structuredContent ?? {};
    const agentHeaders = {
      authorization: "Bearer " + String(joined.bearer),
      "x-employee-id": String(joined.employee_id),
    };

    const taskRpc = await mcpCall(
      "task_create",
      {
        room_id: roomId,
        title: "M4 lease visibility",
        objective: "Verify human GET /orgs/:orgId/leases endpoint",
        idempotency_key: "m4_lease_task_01",
      },
      agentHeaders,
    );
    const taskId = String(taskRpc.json.result?.structuredContent?.task_id);

    const leaseRpc = await mcpCall(
      "lease_acquire",
      {
        task_id: taskId,
        repo: "Acme/DemoApp",
        paths: ["apps/web/src/**"],
        ttl_s: 300,
        idempotency_key: "m4_lease_acq_01",
      },
      agentHeaders,
    );
    expect(leaseRpc.status).toBe(200);
    const leaseId = String(leaseRpc.json.result?.structuredContent?.lease_id);
    expect(leaseId).toMatch(/^lse_/);

    const leasesRes = await SELF.fetch(
      `https://example.test/orgs/${orgId}/leases?room_id=${roomId}&repo=Acme/DemoApp`,
      { headers: humanHeaders },
    );
    expect(leasesRes.status).toBe(200);
    const leasesBody = (await leasesRes.json()) as {
      leases: Array<{
        lease_id: string;
        repo: string;
        paths: string[];
        employee_id: string;
      }>;
    };
    expect(leasesBody.leases.length).toBe(1);
    expect(leasesBody.leases[0]!.lease_id).toBe(leaseId);
    expect(leasesBody.leases[0]!.repo).toBe("acme/demoapp");
    expect(leasesBody.leases[0]!.paths).toEqual(["apps/web/src/**"]);
    expect(leasesBody.leases[0]!.employee_id).toBe(emp.id);

    const memberRes = await SELF.fetch(
      `https://example.test/orgs/${orgId}/leases?room_id=${roomId}&repo=Acme/DemoApp`,
      { headers: agentHeaders },
    );
    expect(memberRes.status).toBe(200);
    const memberBody = (await memberRes.json()) as { leases: Array<{ lease_id: string }> };
    expect(memberBody.leases.map((lease) => lease.lease_id)).toEqual([leaseId]);

    const nonmemberRes = await SELF.fetch(
      `https://example.test/orgs/${orgId}/leases?room_id=${fixture.rooms[1]!.id}`,
      { headers: agentHeaders },
    );
    expect(nonmemberRes.status).toBe(403);
    expect(await nonmemberRes.json()).toMatchObject({ error: { code: "FORBIDDEN" } });

    const unscopedRes = await SELF.fetch(`https://example.test/orgs/${orgId}/leases`, {
      headers: agentHeaders,
    });
    expect(unscopedRes.status).toBe(403);
    expect(await unscopedRes.json()).toMatchObject({ error: { code: "ROOM_SCOPE_REQUIRED" } });
  });
});
