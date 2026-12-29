import { describe, expect, it } from "vitest";
import {
  agentMatchEnabled,
  bestAgent,
  rankAgents,
} from "../../../durable-objects/task/src/task-agent-match";

const cards = [
  {
    agentId: "a",
    capabilities: ["code", "Review"],
    tools: ["git"],
    activeTasks: 0,
    costPerTurn: 5,
  },
  { agentId: "b", capabilities: ["code"], tools: ["git", "shell"], activeTasks: 3 },
  { agentId: "c", capabilities: ["code", "docs"], available: false },
];

describe("task agent match (KUMIRO_V14_AGENT_MATCH)", () => {
  it("flag is on only for '1'", () => {
    expect(agentMatchEnabled(undefined)).toBe(false);
    expect(agentMatchEnabled("0")).toBe(false);
    expect(agentMatchEnabled("1")).toBe(true);
  });

  it("filters on required capabilities (case-insensitive) and tools", () => {
    expect(rankAgents(cards, { requiredCapabilities: ["review"] }).map((m) => m.agentId)).toEqual([
      "a",
    ]);
    expect(rankAgents(cards, { requiredTools: ["shell"] }).map((m) => m.agentId)).toEqual(["b"]);
  });

  it("skips unavailable, excluded and too-expensive agents", () => {
    expect(rankAgents(cards, { requiredCapabilities: ["docs"] })).toEqual([]);
    expect(bestAgent(cards, { excludeAgentIds: ["a"] })).toBe("b");
    expect(bestAgent(cards, { maxCostPerTurn: 2 })).toBe("b");
  });

  it("prefers idle agents and preferred capabilities, deterministic ties", () => {
    expect(bestAgent(cards, {})).toBe("a");
    expect(bestAgent(cards, { preferredCapabilities: ["code"] })).toBe("a");
    expect(rankAgents([{ agentId: "z" }, { agentId: "y" }], {}).map((m) => m.agentId)).toEqual([
      "y",
      "z",
    ]);
    expect(bestAgent([], {})).toBeNull();
  });
});
