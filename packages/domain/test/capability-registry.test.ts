import { describe, expect, it } from "vitest";
import {
  CAPABILITY_REGISTRY,
  getCapability,
  supportsCapability,
} from "../src/capability-registry";

describe("capability registry", () => {
  it("registers the coding, video, and support reference capabilities", () => {
    expect(CAPABILITY_REGISTRY.map(({ id }) => id)).toEqual([
      "coding.execute",
      "video.render",
      "support.reply",
    ]);
    expect(getCapability("video.render")).toMatchObject({ version: 1, output: "artifact" });
    expect(supportsCapability("support.reply", 1)).toBe(true);
    expect(supportsCapability("support.reply", 2)).toBe(false);
    expect(supportsCapability("unknown.capability", 1)).toBe(false);
  });
});
