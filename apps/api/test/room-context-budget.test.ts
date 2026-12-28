import { describe, expect, it } from "vitest";
import {
  applyContextBudget,
  clampBudget,
  estimateTokens,
  isContextBudgetEnabled,
  CONTEXT_BUDGET_DEFAULT_TOKENS,
  CONTEXT_BUDGET_MIN_TOKENS,
  CONTEXT_BUDGET_MAX_TOKENS,
} from "../../../durable-objects/room/src/room-context-budget";

const msg = (seq: number, body: string) => ({ seq, actorId: "a", body });

describe("room-context-budget", () => {
  it("flag defaults off", () => {
    expect(isContextBudgetEnabled(undefined)).toBe(false);
    expect(isContextBudgetEnabled("0")).toBe(false);
    expect(isContextBudgetEnabled("1")).toBe(true);
  });
  it("clamps budget", () => {
    expect(clampBudget(undefined)).toBe(CONTEXT_BUDGET_DEFAULT_TOKENS);
    expect(clampBudget(NaN)).toBe(CONTEXT_BUDGET_DEFAULT_TOKENS);
    expect(clampBudget(1)).toBe(CONTEXT_BUDGET_MIN_TOKENS);
    expect(clampBudget(1e9)).toBe(CONTEXT_BUDGET_MAX_TOKENS);
  });
  it("keeps everything when under budget", () => {
    const r = applyContextBudget({ messages: [msg(1, "hi"), msg(2, "yo")] });
    expect(r.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(r.droppedCount).toBe(0);
  });
  it("drops oldest first and stays within budget", () => {
    const messages = Array.from({ length: 50 }, (_, i) => msg(i + 1, "x".repeat(200)));
    const r = applyContextBudget({ messages, budgetTokens: 500 });
    expect(r.messages.at(-1)?.seq).toBe(50);
    expect(r.droppedCount).toBe(50 - r.messages.length);
    expect(r.droppedCount).toBeGreaterThan(0);
    expect(r.usedTokens).toBeLessThanOrEqual(500);
    const seqs = r.messages.map((m) => m.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });
  it("reserves summary, capped at half budget", () => {
    const r = applyContextBudget({
      summary: "s".repeat(10000),
      messages: [msg(1, "hello")],
      budgetTokens: 400,
    });
    expect(estimateTokens(r.summary)).toBeLessThanOrEqual(200);
    expect(r.messages.length).toBe(1);
  });
  it("always keeps newest message, truncated if oversized", () => {
    const r = applyContextBudget({ messages: [msg(1, "y".repeat(100000))], budgetTokens: 300 });
    expect(r.messages).toHaveLength(1);
    expect(r.usedTokens).toBeLessThanOrEqual(300);
    expect(r.messages[0]!.body.length).toBeLessThan(100000);
  });
});

import { buildWakeContextPayload as _buildWakeContextPayload } from "../../../durable-objects/room/src/room-context-budget";

describe("buildWakeContextPayload", () => {
  it("maps to snake_case wire shape and respects budget", () => {
    const messages = Array.from({ length: 50 }, (_, i) => ({
      seq: i + 1,
      actorId: "a",
      body: "x".repeat(400),
    }));
    const out = _buildWakeContextPayload({ messages, budgetTokens: 1000 });
    expect(out.budget_tokens).toBe(1000);
    expect(out.dropped_count).toBeGreaterThan(0);
    expect(out.messages.at(-1)?.seq).toBe(50);
  });
});
