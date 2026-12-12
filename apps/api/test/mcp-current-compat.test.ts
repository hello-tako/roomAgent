import { env } from "cloudflare:workers";
import { resolveHttpPrincipal } from "../src/http-principal";
import { fixtureWithSession } from "./task-plan-fixture";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { gateModernMcpRequest, MODERN_MCP_REVISION } from "../src/mcp-current-compat";

const versionKey = "io.modelcontextprotocol/protocolVersion";
const legacy = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const fixtureOrigin = "https://fixture.invalid";
function probe(version = MODERN_MCP_REVISION, method = "server/discover") {
  return {
    enabled: true,
    authorized: true,
    originAllowed: true,
    headers: new Headers({ "mcp-method": method, "mcp-protocol-version": version }),
    rpc: {
      jsonrpc: "2.0",
      id: "probe",
      method,
      params: {
        _meta: {
          [versionKey]: version,
          "io.modelcontextprotocol/clientInfo": { name: "kumiro-fixture", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
  };
}

describe("opt-in MCP wire-boundary probes (no external service)", () => {
  it.each([MODERN_MCP_REVISION, "2099-01-01"])(
    "answers an unsupported revision honestly: %s",
    async (version) => {
      const result = gateModernMcpRequest(probe(version))!;
      expect(result.status).toBe(400);
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(result.headers.get("location")).toBeNull();
      expect(await result.json()).toEqual({
        jsonrpc: "2.0",
        id: "probe",
        error: {
          code: -32022,
          message: "Unsupported protocol version",
          data: { requested: version, supported: legacy },
        },
      });
    },
  );
  it("leaves the default and genuine legacy handshake alone", () => {
    expect(gateModernMcpRequest({ ...probe(), enabled: false })).toBeNull();
    const request = probe(MODERN_MCP_REVISION, "initialize");
    expect(
      gateModernMcpRequest({
        ...request,
        rpc: { method: "initialize", params: { protocolVersion: MODERN_MCP_REVISION } },
      }),
    ).toBeNull();
    expect(
      gateModernMcpRequest({ ...probe("2025-11-25", "tools/list"), rpc: { method: "tools/list" } }),
    ).toBeNull();
  });
  it("never forwards inline modern calls or consults tool arguments, history, or auth headers", async () => {
    const p = probe(MODERN_MCP_REVISION, "tools/call");
    const params = {
      ...p.rpc.params,
      get arguments(): never {
        throw Error("must not inspect");
      },
    };
    const result = gateModernMcpRequest({
      ...p,
      rpc: { ...p.rpc, params },
      headers: {
        get(k) {
          if (!["mcp-method", "mcp-protocol-version"].includes(k)) throw Error("must not forward");
          return p.headers.get(k);
        },
      },
    })!;
    expect(result.status).toBe(400);
    expect(await result.text()).not.toContain("arguments");
  });
  it("denies unauthorized or disallowed origins before revealing any hints", async () => {
    for (const options of [{ authorized: false }, { originAllowed: false }]) {
      const response = gateModernMcpRequest({ ...probe(), ...options })!;
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("2025-");
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
  it("rejects mismatched header/body, malformed revision, or legacy-version modern framing", async () => {
    for (const [kind, expected] of [
      ["version", -32020],
      ["method", -32020],
      ["missing", -32020],
      ["invalid", -32602],
      ["framing", -32600],
    ] as const) {
      const p = probe(
        kind === "invalid"
          ? "not-a-version"
          : kind === "framing"
            ? "2025-11-25"
            : MODERN_MCP_REVISION,
      );
      if (kind === "missing") p.headers.delete("mcp-protocol-version");
      if (kind === "version") p.headers.set("mcp-protocol-version", "2025-11-25");
      if (kind === "method") p.headers.set("mcp-method", "tools/call");
      const resp = gateModernMcpRequest(p)!;
      expect(resp.status).toBe(400);
      expect(await resp.json()).toMatchObject({ error: { code: expected } });
    }
  });

  it("does not run a partially-framed modern call through the legacy path", async () => {
    const p = probe(MODERN_MCP_REVISION, "tools/call");
    p.headers.delete("mcp-protocol-version");
    const rpc = {
      ...p.rpc,
      params: { _meta: { "io.modelcontextprotocol/clientCapabilities": {} } },
    };
    const res = gateModernMcpRequest({ ...p, rpc })!;
    expect(await res.json()).toMatchObject({ error: { code: -32020 } });
  });

  it("probes every revision named in the negotiation hint against the real local Worker", async () => {
    const response = gateModernMcpRequest(probe())!;
    const hint = (await response.json()) as { error: { data: { supported: string[] } } };
    for (const version of hint.error.data.supported) {
      const handshake = {
        jsonrpc: "2.0",
        id: 17,
        method: "initialize",
        params: {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: "local-probe", version: "1" },
        },
      };
      const headers = new Headers({
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-method": "initialize",
        "mcp-protocol-version": version,
      });
      expect(gateModernMcpRequest({ ...probe(), headers, rpc: handshake })).toBeNull();
      const res = await SELF.fetch(fixtureOrigin + "/mcp", {
        method: "POST",
        redirect: "manual",
        headers,
        body: JSON.stringify(handshake),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        id: 17,
        result: { protocolVersion: version, capabilities: { tools: {} } },
      });
    }
  });
});

describe("experimental 2026-07-28 read-only wire profile", () => {
  const self = { orgId: "org_" + "a".repeat(32), employeeId: "emp_" + "b".repeat(32) };
  const request = (
    method: string,
    extra: Record<string, unknown> = {},
    version = MODERN_MCP_REVISION,
  ) => {
    const p = probe(version, method);
    p.headers.set("accept", "application/json, text/event-stream");
    p.headers.set("content-type", "application/json; charset=utf-8");
    if (typeof extra.name === "string") p.headers.set("mcp-name", extra.name);
    return {
      ...p,
      readOnlyIdentity: self,
      rpc: { ...p.rpc, params: { ...p.rpc.params, ...extra } },
    };
  };
  it("discovers a single tool; invokes it without a prior handshake using only caller-bound identity", async () => {
    const direct = gateModernMcpRequest(
      request("tools/call", { name: "kumiro_identity", arguments: {} }),
    )!;
    expect(direct.status).toBe(200);
    const ids = { org_id: self.orgId, employee_id: self.employeeId };
    expect(await direct.json()).toMatchObject({
      id: "probe",
      result: {
        resultType: "complete",
        isError: false,
        structuredContent: ids,
        content: [{ type: "text", text: JSON.stringify(ids) }],
      },
    });
    const discover = gateModernMcpRequest(request("server/discover"))!;
    expect(discover.headers.get("cache-control")).toBe("no-store");
    expect(await discover.json()).toMatchObject({
      result: {
        resultType: "complete",
        supportedVersions: [MODERN_MCP_REVISION, ...legacy],
        capabilities: { tools: {} },
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "kumiro-readonly" } },
      },
    });
    const list = await gateModernMcpRequest(request("tools/list"))!.json();
    expect(list).toMatchObject({
      result: {
        resultType: "complete",
        tools: [
          {
            name: "kumiro_identity",
            annotations: { readOnlyHint: true },
            inputSchema: { additionalProperties: false },
          },
        ],
      },
    });
    const unknown = await gateModernMcpRequest(request("tools/list", {}, "2100-01-01"))!.json();
    expect(unknown).toMatchObject({
      error: { code: -32022, data: { supported: [MODERN_MCP_REVISION, ...legacy] } },
    });
  });
  it("does not dispatch unsupported methods, mutations, or user-selected orgs or recipients", async () => {
    for (const m of ["resources/read", "subscriptions/listen", "initialize", "tasks/get"]) {
      const r = gateModernMcpRequest(request(m))!;
      expect(r.status).toBe(404);
      expect(await r.json()).toMatchObject({ error: { code: -32601 } });
    }
    for (const [name, args] of [
      ["room_say", {}],
      ["kumiro_identity", { org_id: self.orgId }],
      ["kumiro_identity", { url: "https://example.invalid" }],
    ] as const) {
      expect(
        await gateModernMcpRequest(request("tools/call", { name, arguments: args }))!.json(),
      ).toMatchObject({ error: { code: -32602 } });
    }
  });
  it("requires both media types, per-request client metadata, consistent tool headers and valid host identity", async () => {
    const bad = async (change: (p: ReturnType<typeof request>) => void, expected: number) => {
      const p = request("tools/call", { name: "kumiro_identity" });
      change(p);
      expect(gateModernMcpRequest(p)!.status).toBe(expected);
    };
    await bad((p) => {
      p.authorized = false;
    }, 403);
    await bad((p) => {
      p.originAllowed = false;
    }, 403);
    await bad((p) => {
      p.headers.set("accept", "application/json,text/event-stream;q=0");
    }, 406);
    await bad((p) => {
      p.headers.set("content-type", "text/plain");
    }, 415);
    await bad((p) => {
      p.headers.set("mcp-name", "room_say");
    }, 400);
    await bad((p) => {
      p.readOnlyIdentity = { ...self, employeeId: "not-an-employee-id" };
    }, 403);
    await bad((p) => {
      Reflect.deleteProperty(p.rpc.params._meta, "io.modelcontextprotocol/clientInfo");
    }, 400);
    await bad((p) => {
      Reflect.deleteProperty(p.rpc.params._meta, "io.modelcontextprotocol/clientCapabilities");
    }, 400);
  });
  it("keeps local verified sessions separate, checks revocation again, and returns no credentials", async () => {
    // This harness represents the host-owned routing layer. It resolves an actor on every
    // call through the real AgentDO; it never uses an identity named in JSON-RPC arguments.
    const f = await fixtureWithSession();
    const call = async (org: string) => {
      const actor = await resolveHttpPrincipal(
        env,
        org,
        f.agentHeaders.authorization,
        f.agentHeaders["x-employee-id"],
        "room.read",
      );
      const p = request("tools/call", { name: "kumiro_identity" });
      const authorized =
        actor.decision === "ALLOW" && actor.actorType === "employee" && !!actor.actorId;
      return gateModernMcpRequest({
        ...p,
        authorized,
        readOnlyIdentity: {
          orgId: org,
          employeeId: actor.actorId ?? "",
        },
      })!;
    };
    const good = await call(f.orgId);
    expect(good.status).toBe(200);
    const body = await good.text();
    expect(JSON.parse(body)).toMatchObject({
      result: { structuredContent: { org_id: f.orgId, employee_id: f.emp.id } },
    });
    expect(body).not.toContain(f.agentHeaders.authorization.slice(7));
    expect((await call("org_" + "f".repeat(32))).status).toBe(403);
    expect(await f.call("session_end", {})).toMatchObject({ ok: true });
    expect((await call(f.orgId)).status).toBe(403);
  });
});
