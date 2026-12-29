import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const REQUIRED_KEYS = [
  "protocolVersion",
  "name",
  "description",
  "url",
  "agentCardUrlTemplate",
  "version",
  "provider",
  "capabilities",
  "defaultInputModes",
  "defaultOutputModes",
  "authentication",
  "skills",
];

async function rootCard() {
  const testEnv = Object.create(env, {
    V7_GATEWAY_ENABLED: { value: "1", enumerable: true },
  }) as Env;
  const res = await worker.fetch(
    new Request("https://api.kumiro.test/.well-known/agent-card.json"),
    testEnv,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describe("V14 C9 root agent card fixture", () => {
  it("exposes the documented required keys with expected types", async () => {
    const card = await rootCard();
    for (const key of REQUIRED_KEYS) expect(card, key).toHaveProperty(key);
    expect(card.protocolVersion).toBe("1.0");
    expect(Array.isArray(card.skills)).toBe(true);
    expect(Array.isArray(card.defaultInputModes)).toBe(true);
    expect(Array.isArray(card.defaultOutputModes)).toBe(true);
    expect(String(card.url)).toContain("{orgId}");
    expect(String(card.agentCardUrlTemplate)).toContain("{employeeId}");
  });
  it("contains no tenant ids or secrets", async () => {
    const text = JSON.stringify(await rootCard());
    expect(text).not.toMatch(/sk_|secret|token/i);
  });
});
