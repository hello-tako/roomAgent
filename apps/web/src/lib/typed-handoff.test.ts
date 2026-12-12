import { describe, it, expect } from "vitest";
import { currentHandoffArtifact, handoffCanBeApproved } from "./typed-handoff";
const ref = {
  artifact_id: "art_sample",
  version: 2,
  sha256: "b".repeat(64),
  kind: "file" as const,
  approval: "pending" as const,
};
const a = {
  id: ref.artifact_id,
  canonical_version: 2,
  sha256: ref.sha256,
  github_ci_state: null,
  github_lease_check: null,
};
describe("typed approval panel", () => {
  it("only approves the deliberately inspected version under the human gate", () => {
    expect(handoffCanBeApproved("REVIEW", true, ref, [a])).toBe(true);
    for (const changed of [
      { ...a, id: "art_other" },
      { ...a, canonical_version: 3 },
      { ...a, sha256: "c".repeat(64) },
    ])
      expect(currentHandoffArtifact(ref, [changed])).toBeNull();
    expect(handoffCanBeApproved("REVIEW", false, ref, [a])).toBe(false);
    expect(handoffCanBeApproved("COMPLETED", true, ref, [a])).toBe(false);
    expect(handoffCanBeApproved("REVIEW", true, { ...ref, kind: "github_pr" }, [a])).toBe(false);
  });
});
