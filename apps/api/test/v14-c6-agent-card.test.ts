import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { agentCardProtocolFields } from "../src/events/protocol-version";
import worker from "../src/index";

const withVars = (vars: Record<string, string>) =>
  Object.create(
    env,
    Object.fromEntries(Object.entries(vars).map(([k, value]) => [k, { value, enumerable: true }])),
  ) as Env;

async function rootCard(vars: Record<string, string>) {
  const res = await worker.fetch(
    new Request("https://api.kumiro.test/.well-known/agent-card.json"),
    withVars({ V7_GATEWAY_ENABLED: "1", ...vars }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describe("V14 C6 agent card protocol fields", () => {
  it("helper is empty when flag off, advertises versions when on", () => {
    expect(agentCardProtocolFields({})).toEqual({});
    expect(agentCardProtocolFields({ KUMIRO_V14_PROTOCOL_NEGOTIATION: "1" })).toEqual({
      kumiroProtocol: { versions: [1], preferred: 1 },
    });
  });
  it("root card is unchanged with flag off", async () => {
    const card = await rootCard({ KUMIRO_V14_PROTOCOL_NEGOTIATION: "0" });
    expect(card.kumiroProtocol).toBeUndefined();
    expect(card.protocolVersion).toBe("1.0");
  });
  it("root card advertises kumiroProtocol with flag on", async () => {
    const card = await rootCard({ KUMIRO_V14_PROTOCOL_NEGOTIATION: "1" });
    expect(card.kumiroProtocol).toEqual({ versions: [1], preferred: 1 });
  });
});
