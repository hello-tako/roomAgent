import { describe, expect, it } from "vitest";
import { mentionsEmployee, resolveRoomMentions } from "../src/mention";

const members = [
  { id: "placeholder-short", displayName: "Placeholder" },
  { id: "placeholder-long", displayName: "Placeholder Agent" },
  { id: "placeholder-other", displayName: "Placeholder.QA" },
];

describe("room mention resolution", () => {
  it("uses complete longest names, composer handles, explicit input and IDs once", () => {
    expect(
      resolveRoomMentions(
        "(@placeholder AGENT), @placeholder-agent @PLACEHOLDER.QA! @placeholder-long",
        members,
        ["Placeholder.QA", "placeholder-foreign"],
      ),
    ).toEqual(["placeholder-other", "placeholder-long"]);
    expect(mentionsEmployee("@placeholder-agent", "placeholder-long", "Placeholder Agent")).toBe(
      true,
    );
  });

  it("distinguishes no address from an unknown, ambiguous or reserved address", () => {
    expect(resolveRoomMentions("placeholder@example.test `@placeholder`", members)).toBeNull();
    for (const text of [
      "@placeholder-unknown",
      "@placeholder.other",
      "@placeholderé",
      "@placeholder_agent",
      "@placeholder-agent",
    ]) {
      expect(
        resolveRoomMentions(text, [
          ...members,
          { id: "placeholder-duplicate", displayName: "placeholder-agent" },
        ]),
      ).toEqual([]);
    }
    expect(
      resolveRoomMentions("@ALL @Here", [{ id: "placeholder-reserved", displayName: "all" }]),
    ).toEqual(["@all", "@here"]);
    expect(resolveRoomMentions("placeholder-text", members, ["placeholder-foreign"])).toEqual([]);
  });

  it("skips email and inline, fenced and unfinished code without swallowing surrounding prose", () => {
    const text = [
      "placeholder@example.test `@placeholder`",
      "```ts",
      "@placeholder-agent",
      "```",
      "@placeholder.QA",
      "~~~",
      "@placeholder",
      "~~~",
      "```",
      "@placeholder",
    ].join("\n");
    expect(resolveRoomMentions(text, members)).toEqual(["placeholder-other"]);
    expect(
      mentionsEmployee("```\n@placeholder-agent\n```", "placeholder-long", "Placeholder Agent"),
    ).toBe(false);
  });
});
