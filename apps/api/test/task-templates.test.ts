import { describe, expect, it } from "vitest";
import {
  expandTaskTemplate,
  listTaskTemplates,
  taskTemplatesEnabled,
} from "../../../durable-objects/task/src/task-templates";
import { validateDag } from "../../../durable-objects/task/src/task-dag";

describe("task templates (KUMIRO_V14_TASK_TEMPLATES)", () => {
  it("flag on only for '1'", () => {
    expect(taskTemplatesEnabled(undefined)).toBe(false);
    expect(taskTemplatesEnabled("0")).toBe(false);
    expect(taskTemplatesEnabled("1")).toBe(true);
  });
  it("every preset expands to a valid DAG", () => {
    for (const name of listTaskTemplates()) {
      const nodes = expandTaskTemplate(name, "t1");
      expect(nodes).not.toBeNull();
      expect(validateDag(nodes!).ok).toBe(true);
    }
  });
  it("prefixes ids and wires dependencies", () => {
    const nodes = expandTaskTemplate("bugfix", "x")!;
    expect(nodes.map((n) => n.id)).toEqual(["x:repro", "x:fix", "x:review"]);
    expect(nodes[1]?.dependsOn).toEqual(["x:repro"]);
  });
  it("rejects unknown names, prototype keys and empty prefix", () => {
    expect(expandTaskTemplate("nope", "x")).toBeNull();
    expect(expandTaskTemplate("constructor", "x")).toBeNull();
    expect(expandTaskTemplate("feature", " ")).toBeNull();
  });
});
