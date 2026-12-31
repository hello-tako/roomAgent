/**
 * V14 P3: built-in task/DAG presets, behind KUMIRO_V14_TASK_TEMPLATES (default off).
 * Pure: expands a preset into DAG nodes the Lead can feed to validateDag.
 */
import type { DagNode } from "./task-dag";

export function taskTemplatesEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export interface TemplateNode extends DagNode {
  title: string;
  role: string;
}

interface Preset {
  nodes: ReadonlyArray<{ key: string; title: string; role: string; after?: string[] }>;
}

const PRESETS: Record<string, Preset> = {
  feature: {
    nodes: [
      { key: "plan", title: "Plan", role: "lead" },
      { key: "implement", title: "Implement", role: "builder", after: ["plan"] },
      { key: "test", title: "Write tests", role: "tester", after: ["plan"] },
      { key: "review", title: "Review", role: "reviewer", after: ["implement", "test"] },
    ],
  },
  bugfix: {
    nodes: [
      { key: "repro", title: "Reproduce", role: "tester" },
      { key: "fix", title: "Fix", role: "builder", after: ["repro"] },
      { key: "review", title: "Review", role: "reviewer", after: ["fix"] },
    ],
  },
  review: {
    nodes: [
      { key: "read", title: "Read changes", role: "reviewer" },
      { key: "report", title: "Report findings", role: "reviewer", after: ["read"] },
    ],
  },
};

export function listTaskTemplates(): string[] {
  return Object.keys(PRESETS).sort();
}

/** Returns null for an unknown template. Node ids are `${prefix}:${key}`. */
export function expandTaskTemplate(name: string, prefix: string): TemplateNode[] | null {
  const preset = Object.prototype.hasOwnProperty.call(PRESETS, name) ? PRESETS[name] : undefined;
  if (!preset) return null;
  const p = prefix.trim();
  if (!p) return null;
  return preset.nodes.map((n) => ({
    id: `${p}:${n.key}`,
    title: n.title,
    role: n.role,
    dependsOn: (n.after ?? []).map((a) => `${p}:${a}`),
  }));
}
