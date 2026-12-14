import { describe, expect, it } from "vitest";
import { fountain, specialistRegions, type Scene } from "../src/specialist";

const speech = { character: "placeholder-Lan", line: "Tôi ở đây." };
const scene: Scene = {
  heading: "int. placeholder-studio - night",
  action: "A light blinks.",
  dialogue: [speech],
};
const region = (value: unknown, id = "placeholder-first") => ({ id, text: JSON.stringify(value) });

describe("screenwriting regions and Fountain export", () => {
  it("preserves the approved region shape, order and legacy single-line output", () => {
    const next = { heading: "placeholder-cutaway", action: "Silence.", dialogue: [] };
    const parsed = specialistRegions("screenwriting", [
      region(scene),
      region(next, "placeholder-second"),
    ]);
    expect(parsed).toStrictEqual({
      type: "screenwriting",
      scenes: [
        { ...scene, region_id: "placeholder-first" },
        { ...next, region_id: "placeholder-second" },
      ],
    });
    if (parsed?.type !== "screenwriting") throw new Error("Expected scenes");
    expect(fountain(" placeholder-title\n  draft ", parsed.scenes)).toBe(
      "Title: placeholder-title draft\n\nINT. PLACEHOLDER-STUDIO - NIGHT\n\n!A light blinks.\n\n" +
        "@PLACEHOLDER-LAN\nTôi ở đây.\n\n.PLACEHOLDER-CUTAWAY\n\n!Silence.\n",
    );
  });

  it.each([".X", "...X", "…X", "(X)", "*X", "—X", "_X", " X", " .X", "\u0301X"])(
    "rejects an unsafe second heading %j in both validation and direct export",
    (heading) => {
      const next = { ...scene, heading };
      expect(
        specialistRegions("screenwriting", [region(scene), region(next, "placeholder-second")]),
      ).toBeNull();
      expect(() => fountain("placeholder-title", [scene, next])).toThrow("Invalid scene heading");
    },
  );

  it.each(["Đêm bên sông", "東京", "𠀀城", "42nd Street", "٣ مساء", "Ⅳ — Dawn"])(
    "exports %j as a distinct forced heading after dialogue",
    (heading) => {
      const parsed = specialistRegions("screenwriting", [
        region(scene),
        region({ ...scene, heading }, "placeholder-second"),
      ]);
      if (parsed?.type !== "screenwriting") throw new Error("Expected scenes");
      expect(fountain("placeholder-title", parsed.scenes)).toContain(
        `Tôi ở đây.\n\n.${heading.toUpperCase()}\n\n!A light blinks.`,
      );
    },
  );

  it("separates parenthesized speech from a real direction", () => {
    const dialogue = [{ ...speech, parenthetical: "quietly", line: " (placeholder-line) " }];
    expect(fountain("placeholder-title", [{ ...scene, dialogue }])).toContain(
      "(quietly)\n\u200b(placeholder-line)\n",
    );
  });

  it("forces each action paragraph and places an optional parenthetical under its cue", () => {
    const extended = {
      ...scene,
      action: " A light blinks.\r\n\r\n EXT. PLACEHOLDER-ROAD\n@placeholder-cue ",
      dialogue: [{ ...speech, parenthetical: " quietly " }, speech],
    };
    const parsed = specialistRegions("screenwriting", [region(extended)]);
    expect(parsed).toStrictEqual({
      type: "screenwriting",
      scenes: [{ ...extended, region_id: "placeholder-first" }],
    });
    if (parsed?.type !== "screenwriting") throw new Error("Expected scenes");
    expect(fountain("placeholder-title", parsed.scenes)).toBe(
      "Title: placeholder-title\n\nINT. PLACEHOLDER-STUDIO - NIGHT\n\n" +
        "!A light blinks.\n\n!EXT. PLACEHOLDER-ROAD\n\n!@placeholder-cue\n\n" +
        "@PLACEHOLDER-LAN\n(quietly)\nTôi ở đây.\n\n@PLACEHOLDER-LAN\nTôi ở đây.\n",
    );
  });

  it("escapes literal markup and existing backslashes in every user field", () => {
    const text = String.raw`/* */ [[ ]] * _ ** \*`;
    const escaped = String.raw`/\* \*\/ \[\[ \]\] \* \_ \*\* \\\*`;
    const script = fountain(text, [
      {
        heading: `INT./EXT. ${text}`,
        action: `${text}\n\n${text}`,
        dialogue: [{ character: text, parenthetical: text, line: text }],
      },
    ]);
    expect(script).toBe(
      `Title: ${escaped}\n\nINT./EXT. ${escaped}\n\n!${escaped}\n\n!${escaped}\n\n` +
        `@${escaped}\n(${escaped})\n${escaped}\n`,
    );
  });

  it("keeps scene text visible when a comment or note spans multiple scenes", () => {
    const regions = [
      region({ ...scene, action: "/* [[" }),
      region(scene, "placeholder-middle"),
      region({ ...scene, dialogue: [{ ...speech, line: "]] */" }] }, "placeholder-end"),
    ];
    const parsed = specialistRegions("screenwriting", regions);
    if (parsed?.type !== "screenwriting") throw new Error("Expected scenes");
    const script = fountain("placeholder-title", parsed.scenes);
    expect(script).not.toMatch(/\/\*|\*\/|\[\[|\]\]/);
    expect(script).toContain(
      "INT. PLACEHOLDER-STUDIO - NIGHT\n\n!A light blinks.\n\n@PLACEHOLDER-LAN\nTôi ở đây.",
    );
  });

  it.each(["\n \r\n", "a\rb", "a\tb", "a\u2028b", "a\u2029b", "a".repeat(3999) + "\nb"])(
    "rejects blank, invalid or oversized action (case %#)",
    (action) => {
      expect(specialistRegions("screenwriting", [region({ ...scene, action })])).toBeNull();
    },
  );

  it.each([
    { parenthetical: " " },
    { parenthetical: null },
    { parenthetical: "a".repeat(241) },
    { parenthetical: "quietly\n@placeholder-cue" },
    { character: "placeholder-Lan\n@placeholder-cue" },
    { line: "Stop.\n\nEXT. PLACEHOLDER-ROAD" },
    { extra: true },
  ])("keeps dialogue fields strict and single-line (case %#)", (change) => {
    const dialogue = [{ ...speech, ...change }];
    expect(specialistRegions("screenwriting", [region({ ...scene, dialogue })])).toBeNull();
  });
});

describe("design region Figma links", () => {
  const card = {
    option: "placeholder-option",
    image: { artifact_id: `art_${"0".repeat(32)}`, version: 1 },
    attachments: [],
    comments: [],
  };
  const base = "https://www.figma.com/design/placeholder-river";
  const parse = (figma_url: string) =>
    specialistRegions("design", [region({ ...card, figma_url })]);

  it("preserves the approved design shape and normal path, query and fragment", () => {
    const figma_url = `${base}/placeholder-poster?node-id=1%3A2#placeholder-frame`;
    expect(parse(figma_url)).toStrictEqual({
      type: "design",
      cards: [{ ...card, figma_url, region_id: "placeholder-first" }],
    });
  });

  it.each(["%2f", "%2F", '"', "'", "<", ">", "%22", "%27", "%3C", "%3e"])(
    "rejects %s anywhere in the path, query or fragment",
    (marker) => {
      for (const prefix of ["/placeholder-", "?node-id=", "#placeholder-"]) {
        expect(parse(`${base}${prefix}${marker}1`)).toBeNull();
      }
    },
  );
});
