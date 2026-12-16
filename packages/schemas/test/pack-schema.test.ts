import { describe, expect, it } from "vitest";
import {
  createPackRegistry,
  loadPacksFromEntries,
  parsePackJson,
  safeValidatePackManifest,
  validatePackManifest,
} from "../src/index";
import { MAX_PACK_JSON_BYTES, utf8ByteLength } from "../src/pack-schema";
import { BUILTIN_PACKS } from "../../../packs/index";

interface NodeDirent {
  name: string;
  isDirectory(): boolean;
}

interface NodeFs {
  existsSync(path: string): boolean;
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  mkdtempSync(prefix: string): string;
  readdirSync(path: string, options: { withFileTypes: true }): NodeDirent[];
  readFileSync(path: string, encoding: "utf8"): string;
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  writeFileSync(path: string, data: string, encoding: "utf8"): void;
}

interface NodeOs {
  tmpdir(): string;
}

interface NodePath {
  join(...paths: string[]): string;
  resolve(...paths: string[]): string;
}

interface NodeProcessLike {
  cwd(): string;
  getBuiltinModule(id: string): unknown;
}

const nodeProcess = (globalThis as unknown as { process?: NodeProcessLike }).process;
if (!nodeProcess) {
  throw new Error("Node process global is required for filesystem pack tests.");
}

const fs = nodeProcess.getBuiltinModule("node:fs") as NodeFs;
const os = nodeProcess.getBuiltinModule("node:os") as NodeOs;
const path = nodeProcess.getBuiltinModule("node:path") as NodePath;

function findRepoRoot(): string {
  let current = nodeProcess?.cwd() ?? ".";
  for (let depth = 0; depth < 6; depth += 1) {
    if (fs.existsSync(path.join(current, "packs"))) {
      return current;
    }
    const parent = path.resolve(current, "..");
    if (parent === current) {
      break;
    }
    current = parent;
  }
  throw new Error("Could not locate repository root containing packs/.");
}

const REPO_ROOT = findRepoRoot();
const PACKS_DIR = path.join(REPO_ROOT, "packs");

const EXPECTED_BUILTIN_IDS = [
  "agency",
  "commerce",
  "creator",
  "dev",
  "education",
  "localization",
  "research",
  "support",
] as const;

describe("industry pack schema and registry", () => {
  it("loads and validates all 8 built-in packs/*/pack.json files from disk", () => {
    const packDirs = fs
      .readdirSync(PACKS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    expect(packDirs).toEqual([...EXPECTED_BUILTIN_IDS]);

    const entries = packDirs.map((dir) => {
      const packPath = path.join(PACKS_DIR, dir, "pack.json");
      return [packPath, fs.readFileSync(packPath, "utf8")] as const;
    });

    const loaded = loadPacksFromEntries(entries);
    expect(loaded).toHaveLength(8);

    const registry = createPackRegistry(loaded);
    expect(registry.list()).toHaveLength(8);

    for (const pack of loaded) {
      expect(pack.approval_gates.some((gate) => gate.requires_human_approval)).toBe(true);
    }

    const dev = registry.get("dev");
    expect(dev?.flag).toBe("W4_PACK_DEV_ENABLED");
    expect(dev?.room_template.default_view).toBe("board");
    expect(dev?.tools).toEqual(["github_pr", "file_lease", "ci_gate", "diff_review"]);
    expect(dev?.suggested_roles.some((r) => r.role_id === "engineer")).toBe(true);
    expect(dev?.suggested_roles.some((r) => r.role_id === "reviewer")).toBe(true);
    expect(dev?.approval_gates).toContainEqual({
      step_id: "merge_pr",
      action_kind: "merge_pull_request",
      requires_human_approval: true,
    });

    const creator = registry.get("creator");
    expect(creator?.flag).toBe("W4_PACK_CREATOR_ENABLED");
    expect(creator?.room_template.default_view).toBe("storyboard");
    expect(creator?.approval_gates).toContainEqual({
      step_id: "publish_cut",
      action_kind: "publish_external",
      requires_human_approval: true,
    });

    const commerce = registry.get("commerce");
    expect(commerce?.flag).toBe("W4_PACK_COMMERCE_ENABLED");
    expect(commerce?.room_template.default_view).toBe("catalog");
    expect(commerce?.approval_gates).toContainEqual({
      step_id: "publish_product",
      action_kind: "publish_external",
      requires_human_approval: true,
    });

    const research = registry.get("research");
    expect(research?.flag).toBe("W4_PACK_RESEARCH_ENABLED");
    expect(research?.room_template.default_view).toBe("citations");
    expect(research?.approval_gates).toContainEqual({
      step_id: "verify_sources",
      action_kind: "fact_verify",
      requires_human_approval: true,
    });

    const support = registry.get("support");
    expect(support?.flag).toBe("W4_PACK_SUPPORT_ENABLED");
    expect(support?.room_template.default_view).toBe("inbox");
    expect(support?.approval_gates.some((g) => g.requires_human_approval)).toBe(true);

    const agency = registry.get("agency");
    expect(agency?.flag).toBe("W4_PACK_AGENCY_ENABLED");
    expect(agency?.room_template.default_view).toBe("clients");
    expect(agency?.approval_gates).toContainEqual({
      step_id: "send_client_report",
      action_kind: "share_external",
      requires_human_approval: true,
    });

    const education = registry.get("education");
    expect(education?.flag).toBe("W4_PACK_EDUCATION_ENABLED");
    expect(education?.room_template.default_view).toBe("rubric");
    expect(education?.approval_gates).toContainEqual({
      step_id: "release_grade",
      action_kind: "publish_grade",
      requires_human_approval: true,
    });

    const localization = registry.get("localization");
    expect(localization?.flag).toBe("W4_PACK_LOCALIZATION_ENABLED");
    expect(localization?.room_template.default_view).toBe("localization");
  });

  it("matches the statically bundled BUILTIN_PACKS export", () => {
    expect(BUILTIN_PACKS).toHaveLength(8);
    const ids = BUILTIN_PACKS.map((pack) => pack.id).sort();
    expect(ids).toEqual([...EXPECTED_BUILTIN_IDS]);
  });

  it("loads a brand-new niche pack (legal) from a temporary directory via loadPacksFromEntries", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-company-pack-"));
    try {
      const legalDir = path.join(tempRoot, "legal");
      fs.mkdirSync(legalDir, { recursive: true });
      const legalManifest = {
        id: "legal",
        version: "1.0.0",
        name: "Contract Review Desk",
        category: "legal",
        flag: "W4_PACK_LEGAL_ENABLED",
        summary:
          "Triage incoming vendor agreements, extract fallback clauses against playbooks, and hold external redlines behind counsel approval.",
        room_template: {
          slug: "legal-contract-review",
          default_name: "Contract Redline Room",
          brief:
            "Compare counterparty drafts against approved clause playbooks, log risk deviations, and require human counsel approval before returning redlines.",
          default_view: "collab",
        },
        suggested_roles: [
          {
            role_id: "clause_analyst",
            label: "Clause Playbook Analyst",
            instructions:
              "Map indemnity, liability cap, and termination clauses against the approved fallback matrix.",
            recommended_clients: ["claude-code", "gemini-cli"],
          },
        ],
        tools: ["clause_diff", "playbook_matrix", "redline_export"],
        approval_gates: [
          {
            step_id: "send_redline",
            action_kind: "publish_external",
            requires_human_approval: true,
          },
        ],
        workflow_steps: [
          {
            id: "extract_clauses",
            title: "Extract Key Risk Clauses",
            owner_role: "clause_analyst",
            output_kind: "clause_table",
            sample_output:
              "Flagged uncapped IP indemnity in Section 9.2; proposed standard 12-month fee cap fallback.",
          },
          {
            id: "send_redline",
            title: "Human Counsel Sign-Off on Counterparty Redline",
            owner_role: "clause_analyst",
            output_kind: "redline_gate",
            sample_output:
              "Redline package ready. Awaiting human counsel sign-off on send_redline.",
          },
        ],
        docs_md:
          "# Contract Review Desk\n\nStructured clause comparison with mandatory human counsel sign-off on `send_redline`.",
        starter_prompts: [
          "Compare the vendor MSA liability section against our standard fallback playbook.",
        ],
      };

      const legalPath = path.join(legalDir, "pack.json");
      fs.writeFileSync(legalPath, JSON.stringify(legalManifest, null, 2), "utf8");

      const loaded = loadPacksFromEntries([[legalPath, fs.readFileSync(legalPath, "utf8")]]);
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.id).toBe("legal");
      expect(loaded[0]?.category).toBe("legal");

      const combined = createPackRegistry([...BUILTIN_PACKS, ...loaded]);
      expect(combined.list()).toHaveLength(9);
      expect(combined.get("legal")?.name).toBe("Contract Review Desk");
      expect(combined.get("missing-pack")).toBeNull();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("supports Vite-style module default entries and registerFromJson", () => {
    const devPack = BUILTIN_PACKS.find((pack) => pack.id === "dev");
    expect(devPack).toBeDefined();

    const loaded = loadPacksFromEntries([["./dev/pack.json", { default: devPack }]]);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.id).toBe("dev");

    const registry = createPackRegistry();
    const registered = registry.registerFromJson(JSON.stringify(devPack));
    expect(registered.id).toBe("dev");
    expect(() => registry.register(devPack)).toThrow(/Duplicate pack id "dev"/);
  });

  it("rejects malformed pack IDs, invalid JSON, and missing human approval gate constraints", () => {
    const basePack = validatePackManifest(BUILTIN_PACKS[0]);

    const badIdResult = safeValidatePackManifest({
      ...basePack,
      id: "INVALID_ID!",
    });
    expect(badIdResult.success).toBe(false);

    const shortIdResult = safeValidatePackManifest({
      ...basePack,
      id: "a",
    });
    expect(shortIdResult.success).toBe(false);

    const missingGatesResult = safeValidatePackManifest({
      ...basePack,
      approval_gates: undefined,
    });
    expect(missingGatesResult.success).toBe(false);

    const missingHumanFlagResult = safeValidatePackManifest({
      ...basePack,
      approval_gates: [
        {
          step_id: "publish_step",
          action_kind: "publish_external",
        },
      ],
    });
    expect(missingHumanFlagResult.success).toBe(false);

    const emptyStepIdResult = safeValidatePackManifest({
      ...basePack,
      approval_gates: [
        {
          step_id: "",
          action_kind: "publish_external",
          requires_human_approval: true,
        },
      ],
    });
    expect(emptyStepIdResult.success).toBe(false);

    expect(() => parsePackJson("{not-json")).toThrow(/Invalid pack JSON/);
    expect(() => loadPacksFromEntries([["bad/pack.json", "{not-json"]])).toThrow(
      /Failed to load pack from "bad\/pack\.json"/,
    );
  });

  it("enforces cross-field referential integrity on workflow_steps and approval_gates", () => {
    const basePack = validatePackManifest(BUILTIN_PACKS[0]);
    const firstStep = basePack.workflow_steps[0]!;

    // 1. Duplicate workflow_steps[*].id must fail at the duplicate index
    const dupStepResult = safeValidatePackManifest({
      ...basePack,
      workflow_steps: [
        ...basePack.workflow_steps,
        {
          ...firstStep,
          title: "Duplicate Step ID Entry",
        },
      ],
    });
    expect(dupStepResult.success).toBe(false);
    if (!dupStepResult.success) {
      expect(
        dupStepResult.error.issues.some(
          (issue) =>
            issue.path.join(".") === `workflow_steps.${basePack.workflow_steps.length}.id` &&
            /Duplicate workflow step id/.test(issue.message),
        ),
      ).toBe(true);
    }

    // 2. Dangling approval_gates[*].step_id must fail
    const danglingGateResult = safeValidatePackManifest({
      ...basePack,
      approval_gates: [
        ...basePack.approval_gates,
        {
          step_id: "typo_nonexistent_step",
          action_kind: "publish_external",
          requires_human_approval: true,
        },
      ],
    });
    expect(danglingGateResult.success).toBe(false);
    if (!danglingGateResult.success) {
      expect(
        danglingGateResult.error.issues.some(
          (issue) =>
            issue.path.join(".") === `approval_gates.${basePack.approval_gates.length}.step_id` &&
            /does not match any workflow_steps/.test(issue.message),
        ),
      ).toBe(true);
    }

    // 3. Unknown workflow_steps[*].owner_role must fail
    const unknownOwnerRoleResult = safeValidatePackManifest({
      ...basePack,
      workflow_steps: basePack.workflow_steps.map((step, idx) =>
        idx === 0 ? { ...step, owner_role: "ghost_unregistered_role" } : step,
      ),
    });
    expect(unknownOwnerRoleResult.success).toBe(false);
    if (!unknownOwnerRoleResult.success) {
      expect(
        unknownOwnerRoleResult.error.issues.some(
          (issue) =>
            issue.path.join(".") === "workflow_steps.0.owner_role" &&
            /does not match any suggested_roles/.test(issue.message),
        ),
      ).toBe(true);
    }
  });

  it("enforces MAX_PACK_JSON_BYTES using UTF-8 byte length rather than UTF-16 code units", () => {
    const basePack = validatePackManifest(BUILTIN_PACKS[0]);
    // Each '語' is 1 UTF-16 code unit (.length === 1) but 3 UTF-8 bytes.
    // 23,000 * 3 = 69,000 UTF-8 bytes (> 65,536), while rawJson.length is ~25,000 (< 65,536).
    const multibytePadding = "語".repeat(23_000);
    const multibyteRaw = JSON.stringify({
      ...basePack,
      extra_unparsed_note: multibytePadding,
    });
    expect(multibyteRaw.length).toBeLessThan(MAX_PACK_JSON_BYTES);
    expect(utf8ByteLength(multibyteRaw)).toBeGreaterThan(MAX_PACK_JSON_BYTES);
    expect(() => parsePackJson(multibyteRaw)).toThrow(/exceeds 65536 byte limit/);
  });

  it("keeps pack-schema.ts and packs/index.ts free of node:* imports", () => {
    const packSchemaSrc = fs.readFileSync(
      path.join(REPO_ROOT, "packages/schemas/src/pack-schema.ts"),
      "utf8",
    );
    const packsIndexSrc = fs.readFileSync(path.join(REPO_ROOT, "packs/index.ts"), "utf8");

    expect(packSchemaSrc).not.toMatch(/["']node:/);
    expect(packsIndexSrc).not.toMatch(/["']node:/);
  });
});
