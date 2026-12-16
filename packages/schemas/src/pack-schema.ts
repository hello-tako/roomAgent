import { z } from "zod";

export const PACK_VIEW_MODES = [
  "board",
  "collab",
  "storyboard",
  "catalog",
  "citations",
  "inbox",
  "clients",
  "rubric",
  "localization",
  "custom",
] as const;

export type PackViewMode = (typeof PACK_VIEW_MODES)[number];

export const PACK_CATEGORIES = [
  "dev",
  "creator",
  "commerce",
  "research",
  "support",
  "agency",
  "education",
  "localization",
  "legal",
  "finance",
  "gamedev",
  "itops",
  "custom",
] as const;

export type PackCategory = (typeof PACK_CATEGORIES)[number];

export const roomTemplateSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}$/),
  default_name: z.string().trim().min(1).max(120),
  brief: z.string().trim().min(10).max(2000),
  default_view: z.enum(PACK_VIEW_MODES),
});

export const suggestedRoleSchema = z.object({
  role_id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,48}$/),
  label: z.string().trim().min(1).max(80),
  instructions: z.string().trim().min(5).max(2000),
  recommended_clients: z.array(z.string().trim().min(1)).min(1),
});

export const approvalGateSchema = z.object({
  step_id: z.string().trim().min(1),
  action_kind: z.string().trim().min(1),
  requires_human_approval: z.boolean(),
});

export const workflowStepSchema = z.object({
  id: z.string().trim().min(1),
  title: z.string().trim().min(1).max(120),
  owner_role: z.string().trim().min(1),
  output_kind: z.string().trim().min(1),
  sample_output: z.string().trim().min(1).max(4000),
});

export const industryPackSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    name: z.string().trim().min(1).max(80),
    category: z.enum(PACK_CATEGORIES),
    flag: z
      .string()
      .regex(/^[A-Z0-9_]+$/)
      .optional(),
    summary: z.string().trim().min(10).max(400),
    room_template: roomTemplateSchema,
    suggested_roles: z.array(suggestedRoleSchema).min(1).max(20),
    tools: z.array(z.string().trim().min(1).max(80)).min(1).max(30),
    approval_gates: z.array(approvalGateSchema).max(30),
    workflow_steps: z.array(workflowStepSchema).min(1).max(50),
    docs_md: z.string().trim().min(20).max(8000),
    starter_prompts: z.array(z.string().trim().min(5).max(1000)).min(1).max(20),
  })
  .superRefine((manifest, ctx) => {
    const stepIds = new Set<string>();
    const roleIds = new Set(manifest.suggested_roles.map((role) => role.role_id));

    for (let idx = 0; idx < manifest.workflow_steps.length; idx += 1) {
      const step = manifest.workflow_steps[idx]!;
      if (stepIds.has(step.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["workflow_steps", idx, "id"],
          message: `Duplicate workflow step id "${step.id}".`,
        });
      } else {
        stepIds.add(step.id);
      }

      if (manifest.suggested_roles.length > 0 && !roleIds.has(step.owner_role)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["workflow_steps", idx, "owner_role"],
          message: `Workflow step owner_role "${step.owner_role}" does not match any suggested_roles[*].role_id.`,
        });
      }
    }

    for (let idx = 0; idx < manifest.approval_gates.length; idx += 1) {
      const gate = manifest.approval_gates[idx]!;
      if (!stepIds.has(gate.step_id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["approval_gates", idx, "step_id"],
          message: `Approval gate step_id "${gate.step_id}" does not match any workflow_steps[*].id.`,
        });
      }
    }
  });

export type IndustryPackManifest = z.infer<typeof industryPackSchema>;

export function validatePackManifest(input: unknown): IndustryPackManifest {
  return industryPackSchema.parse(input);
}

export function safeValidatePackManifest(
  input: unknown,
): z.SafeParseReturnType<unknown, IndustryPackManifest> {
  return industryPackSchema.safeParse(input);
}

export const MAX_PACK_JSON_BYTES = 65_536;

interface Utf8Encoder {
  encode(input?: string): Uint8Array;
}

export function utf8ByteLength(value: string): number {
  const Encoder = (globalThis as { TextEncoder?: new () => Utf8Encoder }).TextEncoder;
  if (!Encoder) {
    throw new Error("TextEncoder is required.");
  }
  return new Encoder().encode(value).byteLength;
}

export function parsePackJson(rawJson: string): IndustryPackManifest {
  if (utf8ByteLength(rawJson) > MAX_PACK_JSON_BYTES) {
    throw new Error(`Pack JSON exceeds ${MAX_PACK_JSON_BYTES} byte limit.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid pack JSON: ${message}`, { cause: error });
  }
  return validatePackManifest(parsed);
}

export interface PackRegistry {
  list(): IndustryPackManifest[];
  get(id: string): IndustryPackManifest | null;
  register(manifest: unknown): IndustryPackManifest;
  registerFromJson(rawJson: string): IndustryPackManifest;
}

export function createPackRegistry(initial: readonly unknown[] = []): PackRegistry {
  const packs = new Map<string, IndustryPackManifest>();

  const register = (manifest: unknown): IndustryPackManifest => {
    const validated = validatePackManifest(manifest);
    if (packs.has(validated.id)) {
      throw new Error(`Duplicate pack id "${validated.id}".`);
    }
    packs.set(validated.id, validated);
    return validated;
  };

  const registerFromJson = (rawJson: string): IndustryPackManifest => {
    return register(parsePackJson(rawJson));
  };

  for (const item of initial) {
    register(item);
  }

  return {
    list(): IndustryPackManifest[] {
      return Array.from(packs.values());
    },
    get(id: string): IndustryPackManifest | null {
      return packs.get(id) ?? null;
    },
    register,
    registerFromJson,
  };
}

function unwrapModuleDefault(value: unknown): unknown {
  if (typeof value === "object" && value !== null && "default" in value && !("id" in value)) {
    return (value as { default: unknown }).default;
  }
  return value;
}

export function loadPacksFromEntries(
  entries: Iterable<readonly [string, string | unknown]>,
): IndustryPackManifest[] {
  const registry = createPackRegistry();

  for (const [source, rawValue] of entries) {
    try {
      if (typeof rawValue === "string") {
        registry.registerFromJson(rawValue);
      } else {
        registry.register(unwrapModuleDefault(rawValue));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to load pack from "${source}": ${message}`, { cause: error });
    }
  }

  return registry.list();
}
