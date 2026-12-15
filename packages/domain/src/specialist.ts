import { isId } from "./ids";

export type Scene = {
  heading: string;
  action: string;
  dialogue: { character: string; parenthetical?: string; line: string }[];
};
export type FileRef = { artifact_id: string; version: number };
export type DesignCard = {
  option: string;
  image: FileRef;
  attachments: FileRef[];
  figma_url?: string;
  comments: { image: FileRef; x: number; y: number; text: string }[];
};
export type CalendarPost = { channel: string; scheduled_at: string; body: string };

type Fields = Record<string, unknown>;
const fields = (v: unknown, keys: string[]): v is Fields =>
  !!v &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  Object.keys(v).every((k) => keys.includes(k));
const line = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length <= max && !!v.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v);

// Fountain's forced heading marker must be followed by a letter or number.
const sceneHeading = (v: unknown): v is string => line(v, 180) && /^[\p{L}\p{N}]/u.test(v);

function scene(v: unknown): v is Scene {
  return (
    fields(v, ["heading", "action", "dialogue"]) &&
    sceneHeading(v.heading) &&
    typeof v.action === "string" &&
    v.action.length <= 4000 &&
    line(v.action.replace(/\r?\n/g, " "), 4000) &&
    Array.isArray(v.dialogue) &&
    v.dialogue.length <= 128 &&
    v.dialogue.every(
      (d: unknown) =>
        fields(d, ["character", "parenthetical", "line"]) &&
        line(d.character, 80) &&
        (d.parenthetical === undefined || line(d.parenthetical, 240)) &&
        line(d.line, 2000),
    )
  );
}

function file(v: unknown): v is FileRef {
  return (
    fields(v, ["artifact_id", "version"]) &&
    typeof v.artifact_id === "string" &&
    isId(v.artifact_id, "art") &&
    typeof v.version === "number" &&
    Number.isInteger(v.version) &&
    v.version >= 1 &&
    v.version <= 1_000_000
  );
}

function figma(v: unknown): boolean {
  return (
    line(v, 2048) &&
    /^https:\/\/(?:www\.)?figma\.com\/(?:design|file|proto|board)\/[A-Za-z0-9_-]+(?:[/?#][^\s\\]*)?$/u.test(
      v,
    ) &&
    !/%(?:2f|22|27|3c|3e)|["'<>]/i.test(v) &&
    !/\/(?:\.|%2e){1,2}(?:[/?#]|$)/i.test(v)
  );
}

const coordinate = (v: unknown) => typeof v === "number" && v >= 0 && v <= 1;

function card(v: unknown): v is DesignCard {
  if (!fields(v, ["option", "image", "figma_url", "attachments", "comments"])) return false;
  const image = v.image;
  return (
    line(v.option, 240) &&
    file(image) &&
    (v.figma_url === undefined || figma(v.figma_url)) &&
    Array.isArray(v.attachments) &&
    v.attachments.length <= 8 &&
    v.attachments.every(file) &&
    Array.isArray(v.comments) &&
    v.comments.length <= 64 &&
    v.comments.every(
      (c: unknown) =>
        fields(c, ["image", "x", "y", "text"]) &&
        file(c.image) &&
        c.image.artifact_id === image.artifact_id &&
        c.image.version === image.version &&
        coordinate(c.x) &&
        coordinate(c.y) &&
        line(c.text, 1000),
    )
  );
}

function post(v: unknown): v is CalendarPost {
  if (
    !fields(v, ["channel", "scheduled_at", "body"]) ||
    typeof v.channel !== "string" ||
    !/^[a-z][a-z0-9_-]{0,47}$/.test(v.channel) ||
    typeof v.body !== "string" ||
    !v.body.trim() ||
    v.body.length > 16000 ||
    typeof v.scheduled_at !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(v.scheduled_at)
  )
    return false;
  const time = Date.parse(v.scheduled_at);
  return (
    Number.isFinite(time) &&
    new Date(time).toISOString() === v.scheduled_at.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")
  );
}

type Region = { id: string; text: string };
export function specialistRegions(type: string, regions: readonly Region[]) {
  if (!regions.length) return null;
  let values: unknown[];
  try {
    values = regions.map(({ text }) => JSON.parse(text));
  } catch {
    return null;
  }
  const withId = <T>(value: T, i: number) => ({ ...value, region_id: regions[i]!.id });
  if (type === "screenwriting" && values.every(scene))
    return { type, scenes: values.map(withId) } as const;
  if (type === "design" && values.every(card)) return { type, cards: values.map(withId) } as const;
  if (type === "content" && values.every(post)) return { type, posts: values.map(withId) } as const;
  return null;
}

function fountainText(text: string): string {
  // Escaping the star alone leaves a literal */ for comment scanners.
  return text.trim().replace(/[\\*_[\]]|(?<=\*)\//g, "\\$&");
}

export function fountain(title: string, scenes: Scene[]): string {
  const blocks = ["Title: " + fountainText(title.replace(/\s+/g, " "))];
  for (const s of scenes) {
    if (!sceneHeading(s.heading)) throw new Error("Invalid scene heading");
    const heading = fountainText(s.heading.toUpperCase());
    blocks.push(/^(INT|EXT|INT\.\/EXT|I\/E|EST)\. /u.test(heading) ? heading : `.${heading}`);
    for (const paragraph of s.action.split(/\r?\n/)) {
      if (paragraph.trim()) blocks.push(`!${fountainText(paragraph)}`);
    }
    for (const d of s.dialogue) {
      const cue = `@${fountainText(d.character.toUpperCase())}`;
      const direction = d.parenthetical ? `(${fountainText(d.parenthetical)})\n` : "";
      // Fountain treats a whole line in parentheses as a direction. Keep the
      // visible text intact while separating the opening bracket from column 1.
      const line = fountainText(d.line).replace(/^\(.*\)$/u, "\u200b$&");
      blocks.push(`${cue}\n${direction}${line}`);
    }
  }
  return blocks.join("\n\n") + "\n";
}
