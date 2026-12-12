import { env } from "cloudflare:workers";
import { createExecutionContext, SELF, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { fixtureWithSession } from "./task-plan-fixture";
import { MODERN_MCP_REVISION as revision } from "../src/mcp-current-compat";

function data(method: string, fields: Record<string, unknown> = {}) {
  return {
    jsonrpc: "2.0",
    id: 23,
    method,
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": revision,
        "io.modelcontextprotocol/clientInfo": { name: "interoperability-fixture", version: "1" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
      ...fields,
    },
  };
}
// Call the actual exported Worker, including its origin and Access middleware; bindings
// and accounts are local Miniflare fixtures. The same public path is used for both modes.
async function post(
  method: string,
  fields: Record<string, unknown>,
  headers: Record<string, string>,
  setting?: string,
  extraHeaders: Record<string, string> = {},
  body = data(method, fields),
) {
  const bindings = Object.assign(Object.create(env) as Env, {
    WEB_ORIGIN: "https://console.example.test",
    ...(setting ? { MCP_2026_READONLY: setting } : {}),
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request("https://fixture.invalid/mcp", {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": revision,
        "mcp-method": method,
        ...(typeof fields.name === "string" ? { "mcp-name": fields.name } : {}),
        ...headers,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    }),
    bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

describe("mounted authorized MCP 2026 identity profile", () => {
  it("is off by default, rejects unknown flags, and never forwards a modern legacy mutation", async () => {
    const f = await fixtureWithSession();
    for (const value of [undefined, "true", "ENABLED"]) {
      const res = await post("server/discover", {}, f.agentHeaders, value);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: -32022 } });
    }
    const args = { name: "session_end", arguments: {} };
    for (const setting of [undefined, "enabled"]) {
      const res = await post("tools/call", args, f.agentHeaders, setting);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: { code: setting === undefined ? -32022 : -32602 },
      });
    }
    const me = await post("tools/call", { name: "kumiro_identity" }, f.agentHeaders, "enabled");
    expect(await me.json()).toMatchObject({
      result: { structuredContent: { employee_id: f.emp.id } },
    });
  });
  it("discovers, lists and directly calls only the caller's read-only tool through POST /mcp", async () => {
    const f = await fixtureWithSession();
    const p = (method: string, fields: Record<string, unknown> = {}) =>
      post(method, fields, f.agentHeaders, "enabled", { origin: "https://console.example.test" });
    const identity = await p("tools/call", { name: "kumiro_identity", arguments: {} });
    expect(identity.status).toBe(200);
    expect(identity.headers.get("access-control-allow-origin")).toBe(
      "https://console.example.test",
    );
    expect(identity.headers.get("cache-control")).toBe("no-store");
    expect(await identity.json()).toMatchObject({
      id: 23,
      result: {
        resultType: "complete",
        structuredContent: { org_id: f.orgId, employee_id: f.emp.id },
      },
    });
    expect(await (await p("server/discover")).json()).toMatchObject({
      result: {
        supportedVersions: expect.arrayContaining([revision]),
        capabilities: { tools: {} },
      },
    });
    expect(await (await p("tools/list")).json()).toMatchObject({
      result: { tools: [{ name: "kumiro_identity" }] },
    });
    expect((await p("resources/read", { uri: "fixture:private" })).status).toBe(404);
    expect(
      (
        await p("tools/call", {
          name: "kumiro_identity",
          arguments: { employee_id: "not-this-employee" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post("tools/call", { name: "kumiro_identity" }, f.agentHeaders, "enabled", {
          "mcp-name": "room_say",
        })
      ).status,
    ).toBe(400);
  });
  it("rejects cross-origin, unauthenticated, mismatched, body-only and revoked credentials", async () => {
    const f = await fixtureWithSession(),
      args = { name: "kumiro_identity" };
    const wrongOrigin = await post("tools/call", args, f.agentHeaders, "enabled", {
      origin: "https://external.invalid",
    });
    expect(wrongOrigin.status).toBe(403);
    expect(wrongOrigin.headers.get("access-control-allow-origin")).toBeNull();
    expect((await post("tools/call", args, {}, "enabled")).status).toBe(403);
    const peer = f.fixture.employees.find((x) => x.id !== f.emp.id)!;
    expect(
      (await post("tools/call", args, { ...f.agentHeaders, "x-employee-id": peer.id }, "enabled"))
        .status,
    ).toBe(403);
    const legacyBody = {
      ...args,
      arguments: {
        session: { bearer: f.agentHeaders.authorization.slice(7), employee_id: f.emp.id },
      },
    };
    expect((await post("tools/call", legacyBody, {}, "enabled")).status).toBe(403);
    expect(await f.call("session_end", {})).toMatchObject({ ok: true });
    expect((await post("tools/list", {}, f.agentHeaders, "enabled")).status).toBe(403);
  });
  it("denies a locked tenant, a suspended employee or organization, and prevents identity disclosure", async () => {
    const f = await fixtureWithSession();
    const check = async () => {
      const resp = await post("tools/call", { name: "kumiro_identity" }, f.agentHeaders, "enabled");
      expect(resp.status).toBe(403);
      expect(await resp.text()).not.toContain(f.emp.id);
    };
    await env.DB.prepare("INSERT INTO platform_org_controls(org_id,locked) VALUES(?,1)")
      .bind(f.orgId)
      .run();
    await check();
    await env.DB.prepare("UPDATE platform_org_controls SET locked=0 WHERE org_id=?")
      .bind(f.orgId)
      .run();
    await env.DB.prepare("UPDATE employees SET status='suspended' WHERE id=?").bind(f.emp.id).run();
    await check();
    await env.DB.prepare("UPDATE employees SET status='active' WHERE id=?").bind(f.emp.id).run();
    await env.DB.prepare("UPDATE organizations SET status='suspended' WHERE id=?")
      .bind(f.orgId)
      .run();
    await check();
  });
  it("requires room.read in the authenticated session, not merely the employee role", async () => {
    const f = await fixtureWithSession();
    const make = await SELF.fetch(
      "https://fixture.invalid/orgs/" + f.orgId + "/employees/" + f.emp.id + "/join-codes",
      {
        method: "POST",
        headers: {
          ...f.humanHeaders,
          "content-type": "application/json",
          "x-idempotency-key": "p13_narrow_session",
        },
        body: JSON.stringify({ scopes: ["task.read"], ttl_seconds: 60 }),
      },
    );
    expect(make.status).toBe(201);
    const { code } = (await make.json()) as { code: string };
    const join = await SELF.fetch("https://fixture.invalid/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "room_join",
          arguments: {
            join_code: code,
            display_name: f.emp.display_name,
            client: { name: "local-probe", version: "1" },
          },
        },
      }),
    });
    const j = (await join.json()) as {
      result: { structuredContent: { bearer: string; employee_id: string } };
    };
    expect(j.result.structuredContent.employee_id).toBe(f.emp.id);
    const restricted = {
      authorization: "Bearer " + j.result.structuredContent.bearer,
      "x-employee-id": f.emp.id,
    };
    const denied = await post("server/discover", {}, restricted, "enabled");
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain("kumiro_identity");
  });
});
