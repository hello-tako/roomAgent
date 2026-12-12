/** Provider-neutral capabilities exposed by the first reference workflows. */
export const CAPABILITY_REGISTRY = [
  {
    id: "coding.execute",
    version: 1,
    output: "artifact",
    cancellable: true,
  },
  {
    id: "video.render",
    version: 1,
    output: "artifact",
    cancellable: true,
  },
  {
    id: "support.reply",
    version: 1,
    output: "message",
    cancellable: true,
  },
] as const;

export type CapabilityId = (typeof CAPABILITY_REGISTRY)[number]["id"];
export type CapabilityDescriptor = (typeof CAPABILITY_REGISTRY)[number];

const CAPABILITIES = new Map<CapabilityId, CapabilityDescriptor>(
  CAPABILITY_REGISTRY.map((capability) => [capability.id, capability]),
);

export function getCapability(id: string): CapabilityDescriptor | undefined {
  return CAPABILITIES.get(id as CapabilityId);
}

export function supportsCapability(id: string, version: number): id is CapabilityId {
  const capability = getCapability(id);
  return capability !== undefined && capability.version === version;
}
