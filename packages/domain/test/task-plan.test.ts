import { describe, it, expect } from "vitest";
import { validateTaskPlan, isHandoffRef, artifactExpectations } from "../src/task-plan";
const n = (key: string, ...depends_on: string[]) => ({
  key,
  title: key,
  objective: "Implement",
  depends_on,
  suggested_paths: [],
});
describe("task plans", () => {
  it("validates explicit role labels and exact artifact references without granting authority", () => {
    expect(
      validateTaskPlan([
        { ...n("media"), work_kind: "media" },
        { ...n("support", "media"), work_kind: "support" },
      ]).ok,
    ).toBe(true);
    expect(validateTaskPlan([{ ...n("x"), work_kind: "admin" as "support" }]).ok).toBe(false);
    expect(artifactExpectations.support).toBe("support_draft_only");
    const h = { artifact_id: "art_" + "1".repeat(32), version: 1, sha256: "a".repeat(64) };
    expect(isHandoffRef(h)).toBe(true);
    for (const bad of [
      { ...h, version: 0 },
      { ...h, sha256: "invalid" },
      { ...h, artifact_id: "actor" },
    ])
      expect(isHandoffRef(bad)).toBe(false);
  });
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
