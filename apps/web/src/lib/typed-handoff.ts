import type { TaskDetailResponse } from "../api";
type Receipt = NonNullable<TaskDetailResponse["task"]["artifact_handoff"]>;
type Version = Pick<
  TaskDetailResponse["artifacts"][number],
  "id" | "canonical_version" | "sha256" | "github_ci_state" | "github_lease_check"
>;
export function currentHandoffArtifact(
  receipt: Receipt | null | undefined,
  artifacts: readonly Version[],
) {
  if (!receipt) return null;
  return (
    artifacts.find(
      (a) =>
        a.id === receipt.artifact_id &&
        a.canonical_version === receipt.version &&
        a.sha256 === receipt.sha256,
    ) ?? null
  );
}
export function handoffCanBeApproved(
  state: string,
  canApprove: boolean,
  receipt: Receipt | null | undefined,
  artifacts: readonly Version[],
) {
  const selected = currentHandoffArtifact(receipt, artifacts);
  return Boolean(
    canApprove &&
    state === "REVIEW" &&
    receipt?.approval === "pending" &&
    selected &&
    (receipt.kind === "file" ||
      (selected.github_ci_state === "success" && selected.github_lease_check === "ok")),
  );
}
