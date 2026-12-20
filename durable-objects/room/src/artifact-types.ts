import { specialistRegions } from "@ai-company/domain";

export const artifactTypes = ["document", "screenwriting", "design", "content"] as const;
export type ArtifactType = (typeof artifactTypes)[number];

// Specialized codecs can validate a complete, ordered draft here. Size, shape and
// stable identity checks are enforced independently by the collaboration layer.
export function validArtifactRegions(
  type: ArtifactType,
  regions: readonly { id: string; text: string }[],
): boolean {
  return type === "document" ? regions.length > 0 : specialistRegions(type, regions) !== null;
}
