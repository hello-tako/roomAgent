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

    // Seed a real peer-room lease via its member before checking the aggregate.
    const peerRoom = fixture.rooms[1]!;
    const peer = fixture.employees.find((person) => peerRoom.member_ids.includes(person.id))!;
    const peerDetail = await SELF.fetch(`https://example.test/orgs/${orgId}/employees/${peer.id}`, {
      headers: humanHeaders,
    });
    const peerPerms = ((await peerDetail.json()) as { permissions: string[] }).permissions;
    const peerJoin = await SELF.fetch(
      `https://example.test/orgs/${orgId}/employees/${peer.id}/join-codes`,
      {
        method: "POST",
        headers: {
          ...humanHeaders,
          "content-type": "application/json",
          "x-idempotency-key": "m4_peer_room_code",
        },
        body: JSON.stringify({
          scopes: ["room.read", "task.read", "task.accept", "task.create"].filter((x) =>
            peerPerms.includes(x),
          ),
          ttl_seconds: 600,
        }),
      },
    );
    const peerCode = ((await peerJoin.json()) as { code: string }).code;
    const peerAuth = (
      await mcpCall(
        "room_join",
        {
          join_code: peerCode,
          display_name: peer.display_name,
          client: { name: "vitest", version: "1.0.0" },
        },
        {},
      )
    ).json.result!.structuredContent!;
    const peerHeaders = {
      authorization: "Bearer " + String(peerAuth.bearer),
      "x-employee-id": peer.id,
    };
    const peerTask = (
      await mcpCall(
        "task_create",
        {
          room_id: peerRoom.id,
          title: "Peer lease",
          objective: "Aggregate isolation",
          idempotency_key: "m4_peer_task",
        },
        peerHeaders,
      )
    ).json.result!.structuredContent!;
    const peerLease = (
      await mcpCall(
        "lease_acquire",
        {
          task_id: peerTask.task_id,
          repo: "acme/demoapp",
          paths: ["other/**"],
          ttl_s: 300,
          idempotency_key: "m4_peer_lease",
        },
        peerHeaders,
      )
    ).json.result!.structuredContent!;
    expect(peerLease.lease_id).toMatch(/^lse_/);
    const orgList = await SELF.fetch(`https://example.test/orgs/${orgId}/leases`, {
      headers: humanHeaders,
    });
    expect(
      ((await orgList.json()) as { leases: Array<{ lease_id: string }> }).leases.map(
        (l) => l.lease_id,
      ),
    ).toEqual(expect.arrayContaining([leaseId, peerLease.lease_id]));
    const unscopedRes = await SELF.fetch(`https://example.test/orgs/${orgId}/leases`, {
      headers: agentHeaders,
    });
    expect(unscopedRes.status).toBe(200);
    const available = (await unscopedRes.json()) as {
      leases: Array<{ lease_id: string; room_id: string }>;
    };
    expect(available.leases.map((l) => [l.lease_id, l.room_id])).toEqual([[leaseId, roomId]]);
  });
});
