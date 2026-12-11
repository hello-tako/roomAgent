import { describe, it, expect } from "vitest";
import { validateTaskPlan } from "../src/task-plan";
const n = (key: string, ...depends_on: string[]) => ({
  key,
  title: key,
  objective: "Implement",
  depends_on,
  suggested_paths: [],
});
describe("task plans", () => {
  it("sorts an unordered diamond", () => {
    const p = validateTaskPlan([n("d", "b", "c"), n("b", "a"), n("c", "a"), n("a")]);
    expect(p.ok && p.sorted.map((x) => x.key)).toEqual(["a", "b", "c", "d"]);
  });
  it("reports the cycle without unrelated nodes", () =>
    expect(validateTaskPlan([n("z", "a"), n("a", "b"), n("b", "a")])).toEqual({
      ok: false,
      reason: "DAG_CYCLE",
      keys: ["a", "b"],
    }));
  it("rejects duplicate and missing keys", () => {
    expect(validateTaskPlan([n("a"), n("a")]).ok).toBe(false);
    expect(validateTaskPlan([n("a", "x")]).ok).toBe(false);
  });
  it("rejects 51 nodes and depth 11, accepts 10", () => {
    expect(validateTaskPlan(Array.from({ length: 51 }, (_, i) => n(String(i)))).ok).toBe(false);
    const chain = Array.from({ length: 11 }, (_, i) => (i ? n(String(i), String(i - 1)) : n("0")));
    expect(validateTaskPlan(chain).ok).toBe(false);
    expect(validateTaskPlan(chain.slice(0, 10)).ok).toBe(true);
  });
});
