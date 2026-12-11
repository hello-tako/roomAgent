import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { expect } from "vitest";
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

export async function fixtureWithSession() {
  const fixture = await provisionLocalCompany(env);
  const orgId = fixture.organization.id;
  const roomId = fixture.rooms[0]!.id;
  const emp = fixture.employees.find(
    (candidate) =>
      fixture.rooms[0]!.member_ids.includes(candidate.id) &&
      !fixture.rooms[1]!.member_ids.includes(candidate.id),
  )!;
  const humanHeaders = { authorization: "Bearer " + fixture.human.token };

  const empDetailRes = await SELF.fetch(`https://example.test/orgs/${orgId}/employees/${emp.id}`, {
    headers: humanHeaders,
  });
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

  return {
    fixture,
    orgId,
    roomId,
    emp,
    agentHeaders,
    humanHeaders,
    call: async (name: string, args: Record<string, unknown>) =>
      (await mcpCall(name, args, agentHeaders)).json.result?.structuredContent ?? {},
  };
}
