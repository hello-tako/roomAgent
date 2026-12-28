import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { protocolHeaderRejection } from "../src/events/protocol-version";

describe("V14 C6 protocol header gate", () => {
  it("pure: flag off never rejects", () => {
    expect(protocolHeaderRejection({}, "9")).toBeNull();
  });
  it("pure: flag on rejects only unsupported offers", () => {
    const on = { KUMIRO_V14_PROTOCOL_NEGOTIATION: "1" };
    expect(protocolHeaderRejection(on, "9")).toEqual({ supported: [1] });
    expect(protocolHeaderRejection(on, "v1,9")).toBeNull();
    expect(protocolHeaderRejection(on, undefined)).toBeNull();
  });
  it("a2a route rejects unsupported version when flag on, ignores when off", async () => {
    const req = () =>
      new Request("https://example.test/orgs/org_x/a2a", {
        method: "POST",
        headers: { "content-type": "application/json", "x-kumiro-protocol": "9" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: {} }),
      });
    const on = Object.create(env, {
      KUMIRO_V14_PROTOCOL_NEGOTIATION: { value: "1", enumerable: true },
    }) as Env;
    const rejected = await worker.fetch(req(), on);
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain("Unsupported Kumiro protocol version");
    const off = await worker.fetch(req(), env as Env);
    expect(await off.text()).not.toContain("Unsupported Kumiro protocol version");
  });
});
